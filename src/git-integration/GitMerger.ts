import simpleGit, {
  DefaultLogFields,
  ListLogLine,
  SimpleGit,
} from 'simple-git';
import * as fs from 'fs';
import path from 'path';
import * as glob from 'glob';
import { Merger, MergeResolution } from '../merger/Merger';
import { isLocaleFile, restoreDroppedKeys } from '../merger/restoreDroppedKeys';
import {
  BASELINE_DIR,
  BASELINE_INDEX,
  BASELINE_SEED_RECORD,
  BaselineEntry,
  BaselineError,
  BaselineIndex,
  baselineContentPath,
  canonicalJson,
  deployCovers,
  emptyIndex,
  isBaselinePath,
  parseBaselineIndex,
  parseDeployTrailers,
  sameJson,
  serializeBaselineIndex,
} from './baseline';
import {
  SeedDecision,
  SeedDecisionsFile,
  SeedDifference,
  SeedPlan,
  applyTakeDecisions,
  findMissingOrderIds,
  preview,
  resolveSeedDecisions,
  semanticDifferences,
} from './seed';
// @ts-ignore
import prettier from 'prettier';
import appRoot from 'app-root-path';
import execa from 'execa';
import chalk from 'chalk';
import * as JSON5 from 'json5';

export type ThemeCheckResultOffense = {
  check: string;
  severity: number;
  start_row: number;
  start_column: number;
  end_row: number;
  end_column: number;
  message: string;
};
export type ThemeCheckResult = {
  path: string;
  offenses: ThemeCheckResultOffense[];
  errorCount: number;
  suggestionCount: number;
  styleCount: number;
};

export type AncestorIdentifier = (
  file: string,
  instance: GitMerger,
  {
    existsInMain,
    existsInLiveMirror,
  }: {
    existsInMain: boolean;
    existsInLiveMirror: boolean;
  },
) => Promise<string | null>;

export type Logger = (
  message: string | Error,
  type: 'log' | 'warn' | 'error' | 'success',
) => unknown;

export interface GitMergerOptions {
  jsonPaths?: string[];
  gitRoot?: string | null;
  createCommit?: boolean;
  mainBranch?: string;
  liveMirrorBranch?: string;
  productionBranch?: string | null;
  runLocallyOnly?: boolean;
  exitIfNoExistingDeployment?: boolean;
  preferred?: 'ours' | 'theirs' | null;
  checkJsonValidity?: boolean;
  failIfThemeCheckMissing?: boolean;
  commitMessage?: string;
  createNewFiles?: boolean;
  /**
   * Let the live-mirror branch delete translation keys from `locales/*.json`.
   * Off by default: every key `main` has that the merge dropped is put back.
   */
  allowLocaleDeletionsFromLive?: boolean;
  /**
   * Strict mode: stop when the live-mirror baseline
   * (`.github/live-mirror-baseline/index.json` on `main`) is missing, or when
   * a path that needs a merge base has no entry. Off by default: without a
   * baseline the merge base is chosen as in 1.0.x.
   */
  requireBaseline?: boolean;
  /**
   * JavaScript RegExp source (no flags) that the full message of a deploy
   * commit on live-mirror must match. Matching commits are used as a merge
   * base only with verified provenance (`Main-Source-Commit:` and
   * `Deployed-Paths:` trailers). Empty or null: any commit with the trailers.
   */
  liveDeployCommitPattern?: string | null;
  ancestorIdentifier?: AncestorIdentifier | null;
  formatter?: ((json: string, path: string) => Promise<string>) | null;
  logger?: Logger | null;
  verbose?: boolean;
}

export interface JsonValidationError {
  filePath: string;
  message: string;
  startRow: number;
  startColumn: number;
}

export interface GitMergerResult {
  mergedFiles?: string[];
  hasConflict?: boolean;
  hasErrors?: boolean;
  hasCommitted?: boolean;
  /** Translation keys kept on `main` that live-mirror no longer has, by file. */
  restoredLocaleKeys?: Record<string, string[]>;
  /** Keys both sides changed and which side was kept, by file. */
  resolvedConflicts?: Record<string, MergeResolution[]>;
  /** Theme paths whose baseline entry advanced in this run. */
  baselineUpdated?: string[];
  /** Where the merge base of each processed path came from. */
  baseSources?: Record<string, string>;
  /** `main`'s commit when the run started. Publish only if it is still the head. */
  mainHead?: string;
  error?: any;
}

/**
 * The result of `applySeed()`. A seed that cannot be applied (dirty work
 * tree, undecided or stale decisions, unreadable JSON) throws instead.
 */
export interface SeedResult {
  hasCommitted: boolean;
  /** Theme and baseline files the seed changed. */
  changedFiles: string[];
  /** Theme files the `take` decisions changed (`changedFiles` minus the baseline). */
  mergedFiles: string[];
  taken: SeedDifference[];
  kept: SeedDifference[];
  mainHead: string;
  liveHead: string;
}

/** The merge base chosen for a path. */
interface ResolvedBase {
  content: any;
  description: string;
}

interface DeployCandidate {
  hash: string;
  /** `Main-Source-Commit:`; null when the trailer is missing. */
  mainSource: string | null;
  /** `Deployed-Paths:` entries. */
  paths: string[];
  /** Files the commit changed. */
  files: string[];
}

export const defaultGitMergerOptions: Required<GitMergerOptions> = {
  jsonPaths: [
    'templates/**/*.json',
    'locales/*.json',
    'config/*.json',
    'sections/**/*.json',
  ],
  gitRoot: null,
  createCommit: false,
  mainBranch: 'main',
  liveMirrorBranch: 'live-mirror',
  productionBranch: 'production',
  preferred: 'theirs',
  checkJsonValidity: true,
  failIfThemeCheckMissing: true,
  commitMessage:
    '[AUTOMATED] Update JSON files from `#liveMirror#` branch: #files#',
  formatter: null,
  exitIfNoExistingDeployment: true,
  runLocallyOnly: false,
  ancestorIdentifier: null,
  createNewFiles: false,
  allowLocaleDeletionsFromLive: false,
  requireBaseline: false,
  liveDeployCommitPattern: '^Sync from production',
  logger: null,
  verbose: false,
};

export const possibleConfigFiles: string[] = [
  'shopify-git-merger.config.js',
  'shopify-git-merger.config.json',
];

export class GitMerger {
  chalkInstance: any | null = null;
  gitRoot: string;
  jsonPaths: string[];
  git: SimpleGit;
  createCommit: boolean;
  mainBranch: string;
  productionBranch: string | null;
  liveMirrorBranch: string;
  checkJsonValidity: boolean;
  failIfThemeCheckMissing: boolean;
  formatter: (json: string, path: string) => Promise<string>;
  commitMessage: string;
  preferred: 'ours' | 'theirs';
  exitIfNoExistingDeployment: boolean;
  runLocallyOnly: boolean;
  ancestorIdentifier: AncestorIdentifier | null = null;
  logger: Logger | null;
  verbose: boolean;
  createNewFiles: boolean;
  allowLocaleDeletionsFromLive: boolean;
  requireBaseline: boolean;
  liveDeployCommitPattern: RegExp | null;
  lastMergedFiles: string[] | null = null;
  /** Translation keys the locale safety net kept in the last run, by file. */
  restoredLocaleKeys: Map<string, string[]> = new Map();
  /** Keys both sides changed in the last run, by file. */
  resolvedConflicts: Map<string, MergeResolution[]> = new Map();
  /** Where each path's merge base came from in the last run. */
  baseSources: Map<string, string> = new Map();
  /** Theme paths whose baseline entry advanced in the last run. */
  baselineUpdated: string[] = [];
  private lastSourceCommit: string | null = null;
  /** `main`'s commit when the last run (or seed) started. */
  private mainHead: string | null = null;
  /** Whether `commit()` must check that `main` did not move. */
  private guardHead = false;
  private lastRunFailed = false;
  private baselineIndex: BaselineIndex | null = null;
  private baselineUpdates: Map<
    string,
    { entry: BaselineEntry; content?: any }
  > = new Map();
  private baselineProblems: string[] = [];
  private deployCandidates: DeployCandidate[] | null = null;
  private gitCache: Map<string, Promise<any>> = new Map();
  private pendingSeedMessage: string | null = null;

  /**
   * Create a new GitMerger instance.
   *
   * @param options - The options for the merger. If it's a string, it's the path to a config file (JSON or JS)
   */
  constructor(
    options: GitMergerOptions | string | null,
    extraOptions: Partial<GitMergerOptions> = {},
  ) {
    let mergedOptions: Required<GitMergerOptions>;

    // If the options are a string, it's the path to a config file.
    if (typeof options == 'string' || options == null) {
      options = this.getOptionsFromConfigFile(options, extraOptions);
      mergedOptions = {
        ...this.getDefaultOptions(),
        ...extraOptions,
        ...options,
      };
    } else {
      mergedOptions = {
        ...this.getDefaultOptions(),
        ...options,
        ...extraOptions,
      };
    }

    const {
      jsonPaths,
      gitRoot,
      createCommit,
      mainBranch,
      liveMirrorBranch,
      productionBranch,
      preferred,
      checkJsonValidity,
      failIfThemeCheckMissing,
      commitMessage,
      formatter,
      exitIfNoExistingDeployment,
      runLocallyOnly,
      ancestorIdentifier,
      createNewFiles,
      allowLocaleDeletionsFromLive,
      requireBaseline,
      liveDeployCommitPattern,
      logger,
      verbose,
    } = mergedOptions;

    // Get the git root as the node module root
    const projectRoot = appRoot.toString();
    this.gitRoot = gitRoot || projectRoot;
    this.jsonPaths = jsonPaths;
    this.createCommit = createCommit;
    this.mainBranch = mainBranch;
    this.liveMirrorBranch = liveMirrorBranch;
    this.productionBranch = productionBranch;
    this.checkJsonValidity = checkJsonValidity;
    this.failIfThemeCheckMissing = failIfThemeCheckMissing;
    this.commitMessage = commitMessage;
    this.preferred = preferred || 'theirs';
    this.exitIfNoExistingDeployment = exitIfNoExistingDeployment;
    this.runLocallyOnly = runLocallyOnly;
    this.logger = logger;
    this.verbose = verbose;
    this.createNewFiles = createNewFiles;
    this.allowLocaleDeletionsFromLive = !!allowLocaleDeletionsFromLive;
    this.requireBaseline = !!requireBaseline;
    this.liveDeployCommitPattern = liveDeployCommitPattern
      ? new RegExp(liveDeployCommitPattern)
      : null;

    if (formatter) {
      this.formatter = formatter;
    } else {
      this.formatter = async (json: string, file: string) => {
        const filePath = path.resolve(this.gitRoot, file);
        const config =
          (await prettier.resolveConfig(filePath, { useCache: false })) || {};
        return prettier.format(json, { ...config, filepath: filePath });
      };
    }

    if (ancestorIdentifier) {
      this.ancestorIdentifier = ancestorIdentifier;
    }

    this.git = simpleGit({
      baseDir: this.gitRoot,
      maxConcurrentProcesses: 1,
      trimmed: false,
    });
  }

  getDefaultOptions(): Required<GitMergerOptions> {
    return defaultGitMergerOptions;
  }

  /**
   * Get the options from a config file.
   */
  getOptionsFromConfigFile(
    filename: string | null = null,
    extraOptions: Partial<GitMergerOptions> = {},
  ): GitMergerOptions | null {
    // Make sure we have a git root
    this.gitRoot = this.gitRoot || extraOptions.gitRoot || appRoot.toString();

    if (!filename) {
      for (let file of possibleConfigFiles) {
        const filePath = path.resolve(this.gitRoot, file);
        if (fs.existsSync(filePath)) {
          filename = file;
          break;
        }
      }
    }
    if (!filename) {
      this.logWarning('No config file found for git root: ' + this.gitRoot);
      return null;
    }

    const configFile = path.resolve(this.gitRoot, filename);
    if (!fs.existsSync(configFile)) {
      this.logWarning('No config file found at ' + configFile);
      return null;
    }

    let config = null;
    if (configFile.endsWith('.js')) {
      this.logInfo('Loading config file (JS): ' + configFile);
      config = require(configFile);
    }

    if (configFile.endsWith('.json')) {
      this.logInfo('Loading config file (JSON): ' + configFile);
      config = JSON5.parse(fs.readFileSync(configFile, 'utf8'));
    }

    return config as GitMergerOptions | null;
  }

  /**
   * Forget the state of a previous run.
   */
  private resetRunState(): void {
    this.lastSourceCommit = null;
    this.lastMergedFiles = null;
    this.restoredLocaleKeys = new Map();
    this.resolvedConflicts = new Map();
    this.baseSources = new Map();
    this.baselineUpdated = [];
    this.mainHead = null;
    this.guardHead = false;
    this.lastRunFailed = true;
    this.baselineIndex = null;
    this.baselineUpdates = new Map();
    this.baselineProblems = [];
    this.deployCandidates = null;
    this.gitCache = new Map();
    this.pendingSeedMessage = null;
  }

  /** The run-level details shared by every result. */
  private runDetails(): GitMergerResult {
    return {
      restoredLocaleKeys: Object.fromEntries(this.restoredLocaleKeys),
      resolvedConflicts: Object.fromEntries(this.resolvedConflicts),
      baselineUpdated: [...this.baselineUpdated],
      baseSources: Object.fromEntries(this.baseSources),
      ...(this.mainHead ? { mainHead: this.mainHead } : {}),
    };
  }

  /** beforeWrite runs on the clean main tree, before the merge writes files. */
  async run(beforeWrite?: () => Promise<void>): Promise<GitMergerResult> {
    this.resetRunState();
    // 0. Do we have uncommitted changes?
    let status = await this.git.status();
    if (status.files.length > 0) {
      const error = new Error(
        'You have uncommitted changes. Please commit them first.',
      );
      await this.logError(error);
      return { hasErrors: true, error };
    }

    try {
      // 1. Pull the latest changes from the remote "live-mirror" branch
      await this.pullLiveMirrorBranch();
      this.lastSourceCommit = (
        await this.git.revparse([this.liveMirrorBranch])
      ).trim();

      // 2. Make a list of all JSON files.
      const { valid: allJsons } = await this.getAllJsons();

      // 3a. Make sure we are on the "main" branch
      await this.git.checkout(this.mainBranch);

      // 3b. Get the current branch
      await this.checkCurrentBranch();
      this.mainHead = (await this.git.revparse([this.mainBranch])).trim();

      // 3c. Load the live-mirror baseline, if there is one.
      try {
        await this.loadBaseline();
      } catch (error) {
        await this.logError(error as Error);
        return { hasErrors: true, error, ...this.runDetails() };
      }

      // 4. Merge the JSON files - take the last file content from all 3 branches: main, live-mirror and production
      await beforeWrite?.();
      const { hasConflict, mergedFiles } = await this.mergeJsonFiles(allJsons);

      // 3b. Check if there are conflicts - if there are, abort the commit and ask the user to resolve them.
      if (status.conflicted.length > 0 || hasConflict) {
        await this.logError(
          'There are conflicts in the merge. Please do the merge manually.',
        );
        return { hasConflict: true, ...this.runDetails() };
      }

      // 4b. Missing or inconsistent baseline state: stop, publish nothing.
      if (this.baselineProblems.length > 0) {
        const error = new BaselineError(
          `The live-mirror baseline cannot be used; nothing was published. Reconcile it (for example with the seed command):\n- ${this.baselineProblems.join(
            '\n- ',
          )}`,
        );
        await this.logError(error);
        return { hasErrors: true, hasConflict, error, ...this.runDetails() };
      }

      // 4c. Record what main accepted, together with the merged JSON.
      await this.writeBaseline();

      // 5. Check if there are committed changes
      status = await this.git.status();
      if (status.files.length == 0) {
        this.lastMergedFiles = [];
        this.lastRunFailed = false;
        await this.logSuccess('No changes to commit');
        return {
          hasCommitted: false,
          hasErrors: false,
          mergedFiles,
          hasConflict,
          ...this.runDetails(),
        };
      }

      // 5b. Check the JSON validity using theme check. Merges can sometimes create invalid JSON files. If there are errors, we will abort the commit and ask the user to fix them.
      if (this.checkJsonValidity) {
        const isValid = await this.validateJson(allJsons);
        if (!isValid) {
          const error = new Error(
            'There are errors in the JSON files. Please fix them first.',
          );
          await this.logError(error);
          return {
            hasErrors: true,
            mergedFiles,
            hasConflict,
            error,
            ...this.runDetails(),
          };
        }
      }

      // 6. Commit the changes
      const filesToCommit = await this.getStagedFiles();
      this.lastMergedFiles = filesToCommit;
      this.lastRunFailed = false;
      const hasCommitted = await this.maybeCreateCommit(filesToCommit);

      return {
        hasCommitted,
        hasErrors: false,
        mergedFiles,
        hasConflict,
        ...this.runDetails(),
      };
    } catch (error) {
      throw error;
      return {
        hasErrors: true,
        error,
      };
    }
  }

  /**
   * Check what is the current branch.
   */
  async checkCurrentBranch(): Promise<string> {
    let currentBranch = (await this.git.branchLocal()).current;
    await this.logInfo('Current branch: ' + currentBranch);
    return currentBranch;
  }

  /**
   * Pull the latest changes from the remote "live-mirror" branch
   */
  async pullLiveMirrorBranch(): Promise<void> {
    if (this.runLocallyOnly) {
      await this.logWarning(
        'Running locally only. Skipping pulling the latest changes from the remote "live-mirror" branch.',
      );
      return;
    }

    // 1. Remove the local "live-mirror" branch, so that we can create a new one from the remote "live-mirror" branch. This will prevent merge conflicts with existing local `live-mirror` branches.
    this.removeLiveMirrorBranch();

    // 1b. Create a new local "live-mirror" branch from the remote "live-mirror" branch
    await this.logInfo(
      `Creating new local "${this.liveMirrorBranch}" branch from the remote "${this.liveMirrorBranch}" branch`,
    );
    await this.git.checkout([
      '-b',
      this.liveMirrorBranch,
      `origin/${this.liveMirrorBranch}`,
    ]);

    // 1c. Get the current branch
    let currentBranch = await this.checkCurrentBranch();

    // 1d. Check if the "live-mirror" branch exists
    if (currentBranch != this.liveMirrorBranch) {
      await this.logWarning(`Reverting to "${this.mainBranch}" branch`);
      await this.git.checkout(this.mainBranch);
      await this.logError(
        `The "${this.liveMirrorBranch}" branch does not exist. Please create it first.`,
      );
      throw new Error(
        `The "${this.liveMirrorBranch}" branch does not exist. Please create it first.`,
      );
    }

    // 1e. Pull the latest changes from the remote "live-mirror" branch
    await this.git.pull('origin', this.liveMirrorBranch);
  }

  /**
   * Use the `origin/` prefix if we are not running strictly locally.
   */
  private maybeGetOriginPrefix() {
    return this.runLocallyOnly ? '' : 'origin/';
  }

  /**
   * Get all jsons matching the glob patterns, both from the "main" branch and from the "live-mirror" branch, except the ones that are .gitignored.
   */
  async getAllJsons(): Promise<{ valid: string[]; ignored: string[] }> {
    const allJsons: string[] = [];
    const ignoredJsons: string[] = [];

    if (this.verbose) {
      await this.logInfo(
        `Getting all JSON files from the "${this.mainBranch}" and "${this.liveMirrorBranch}" branches. The git root is "${this.gitRoot}".`,
      );
    }

    //  Make a list of all JSON files from the "live-mirror" branch
    await this.git.checkout(this.liveMirrorBranch);
    const remoteBranchJsons: string[] = [];
    this.jsonPaths.forEach((jsonFile) => {
      const found = glob.sync(this.gitRoot + '/' + jsonFile);
      remoteBranchJsons.push(...found);
      if (this.verbose) {
        this.logInfo(
          `Found ${found.length} JSON files in the "${this.liveMirrorBranch}" branch for the pattern "${jsonFile}"`,
        );
      }
    });
    if (this.verbose) {
      await this.logInfo(
        `Found ${remoteBranchJsons.length} JSON files in the "${
          this.liveMirrorBranch
        }" branch: ${remoteBranchJsons
          .map(this.removeGitRootPrefix)
          .join(', ')}`,
      );
    }

    // Go back to the local "main" branch and make a list of all JSON files
    await this.git.checkout(this.mainBranch);
    this.jsonPaths.forEach((jsonFile) => {
      const found = glob.sync(this.gitRoot + '/' + jsonFile);
      allJsons.push(...found);
      if (this.verbose) {
        this.logInfo(
          `Found ${found.length} JSON files in the "${this.mainBranch}" branch for the pattern "${jsonFile}"`,
        );
      }
    });
    if (this.verbose) {
      await this.logInfo(
        `Found ${allJsons.length} JSON files in the "${
          this.mainBranch
        }" branch: ${allJsons.map(this.removeGitRootPrefix).join(', ')}`,
      );
    }
    remoteBranchJsons.forEach((file) => {
      if (!allJsons.includes(file)) {
        allJsons.push(file);
      }
    });

    // Remove all .gitignored files from the list
    const valid = [];
    for await (let file of allJsons) {
      const filename = this.removeGitRootPrefix(file);
      const gitIgnored = await this.git.checkIgnore(filename);
      const isGitIgnored = gitIgnored.length > 0;

      if (isBaselinePath(filename)) {
        // The baseline store holds copies of theme files; never merge it.
        ignoredJsons.push(file);
      } else if (isGitIgnored) {
        ignoredJsons.push(file);

        if (this.verbose) {
          await this.logInfo(
            `Ignoring ${this.removeGitRootPrefix(
              filename,
            )} because it is .gitignored.`,
          );
        }
      } else if (
        file.endsWith('.schema.json') ||
        file.endsWith('_schema.json')
      ) {
        // Ignore the ".schema.json" and "_schema.json" files.
        ignoredJsons.push(file);
        if (this.verbose) {
          await this.logInfo(
            `Ignoring ${this.removeGitRootPrefix(
              filename,
            )} because it is a schema file.`,
          );
        }
      } else {
        valid.push(file);
      }
    }

    return {
      valid: valid.map(this.removeGitRootPrefix),
      ignored: ignoredJsons.map(this.removeGitRootPrefix),
    };
  }

  /**
   * Remove the git root prefix from the file path.
   *
   * @param file
   * @returns
   */
  private removeGitRootPrefix = (file: string): string => {
    if (file.startsWith(this.gitRoot)) {
      return file.substring(this.gitRoot.length + 1);
    }

    return file;
  };

  /**
   * Get the file content from a specific commit.
   */
  async getFileContentFromCommit(
    file: string,
    commitOrBranch: string,
    displayWarning = true,
  ): Promise<{ exists: boolean; content: any | null }> {
    let exists = false;
    let content = null;
    try {
      content = JSON5.parse(await this.git.show([`${commitOrBranch}:${file}`]));
      exists = true;
    } catch (error) {
      if (displayWarning) {
        await this.logWarning(
          `The file ${file} does not exist in the "${commitOrBranch}" branch/commit.`,
        );
      }
    }

    return { exists, content };
  }

  /**
   * Check if a file exists in a specific commit.
   */
  async fileExistsInCommit(
    file: string,
    commitOrBranch: string,
  ): Promise<boolean> {
    try {
      await this.git.show([`${commitOrBranch}:${file}`]);
      return true;
    } catch (error) {
      return false;
    }
  }

  /**
   * Save and commit a JSON file.
   * @param file
   * @param content
   */
  async saveAndCommitJsonFile(file: string, content: any): Promise<void> {
    const formatted = await this.formatter(JSON.stringify(content), file);
    const absolute = path.resolve(this.gitRoot, file);
    // A file only live has may sit in a folder main does not have yet.
    fs.mkdirSync(path.dirname(absolute), { recursive: true });
    fs.writeFileSync(absolute, formatted);
    await this.git.add(file);
  }

  /**
   * Merge the JSON files
   * Take the last file content from main and live-mirror branches
   */
  async mergeJsonFiles(
    allJsons: string[],
  ): Promise<{ hasConflict: boolean; mergedFiles: string[] }> {
    let hasConflict = false;
    let mergedFiles = [];
    for await (let file of allJsons) {
      if (this.verbose) {
        await this.logInfo(`Merging ${file}...`);
      }

      const { hasConflict: fileHasConflict, isMerged } =
        await this.mergeJsonFile(file);
      if (isMerged) {
        mergedFiles.push(file);
      }

      if (fileHasConflict) {
        hasConflict = true;
        await this.logWarning(
          `There are conflicts in ${file}. Please do the merge manually.`,
        );
      }
    }

    return { hasConflict, mergedFiles };
  }

  /**
   * Merge a JSON file
   * @param file
   */
  async mergeJsonFile(
    file: string,
  ): Promise<{ hasConflict: boolean; isMerged: boolean }> {
    if (this.baselineIndex) {
      return this.mergeJsonFileWithBaseline(file);
    }
    return this.mergeJsonFileLegacy(file);
  }

  /**
   * Merge a JSON file without a baseline: the base is the newest of the last
   * merge commit on `main` and the last deploy (1.0.x behaviour).
   */
  private async mergeJsonFileLegacy(
    file: string,
  ): Promise<{ hasConflict: boolean; isMerged: boolean }> {
    // Get the file content from the "main" branch
    const { content: ours, exists: oursExists } =
      await this.getFileContentFromCommit(file, this.mainBranch);

    // Get the file content from the "live-mirror" branch
    const { content: theirs, exists: theirsExists } =
      await this.getFileContentFromCommit(
        file,
        this.maybeGetOriginPrefix() + this.liveMirrorBranch,
      );

    // Determine the type of the content: array or object
    let isArray = false;
    if (ours) {
      isArray = Array.isArray(ours);
    } else if (theirs) {
      isArray = Array.isArray(theirs);
    }

    let base = isArray ? [] : {};
    const existsInMain = oursExists;
    const existsInLiveMirror = theirsExists;
    let ancestorCommit = null;

    try {
      ancestorCommit = await this.getAncestorCommit(file, {
        existsInMain,
        existsInLiveMirror,
      });
    } catch (e) {
      if (this.verbose) {
        await this.logError(
          `Could not find the base (ancestor commit) for ${file}: ${e}`,
        );
      }

      return {
        hasConflict: true,
        isMerged: false,
      };
    }

    if (!ancestorCommit) {
      await this.logWarning(
        `Could not find the base (ancestor commit) for ${file}.`,
      );

      // Handle new files in the "live-mirror" branch.
      if (existsInLiveMirror && !existsInMain) {
        // If the "createNewFiles" flag is false, we should skip it.
        if (!this.createNewFiles) {
          await this.logWarning(
            `The file ${file} exists in the "${this.liveMirrorBranch}" branch but not in the "${this.mainBranch}" branch. Skipping because "createNewFiles" flag is false.`,
          );
          return {
            hasConflict: false,
            isMerged: false,
          };
        }

        // If the "createNewFiles" flag is true, we should save it in the "main" branch.
        await this.logWarning(
          `The file ${file} exists in the "${this.liveMirrorBranch}" branch but not in the "${this.mainBranch}" branch. Saving it in the "${this.mainBranch}" branch, because "createNewFiles" flag is true.`,
        );
        await this.saveAndCommitJsonFile(file, theirs);
        return {
          hasConflict: false,
          isMerged: true,
        };
      }

      // If it's a new file in the "main" branch, we should skip it.
      if (existsInMain && !existsInLiveMirror) {
        await this.logWarning(
          `The file ${file} exists in the "${this.mainBranch}" branch but not in the "${this.liveMirrorBranch}" branch. Skipping.`,
        );
        return {
          hasConflict: false,
          isMerged: false,
        };
      }

      // If the file exists in both branches, we should merge it, but how??
      await this.logError(
        `The file ${file} exists in both branches but we could not find the base (ancestor commit). Please do the merge manually.`,
      );
      return {
        hasConflict: true,
        isMerged: false,
      };
    }

    const result = await this.getFileContentFromCommit(file, ancestorCommit);
    const exists = result.exists;
    if (exists) {
      base = result.content;
    }
    this.baseSources.set(file, `commit ${ancestorCommit} (legacy)`);

    // Skip identical files
    if (JSON.stringify(ours) === JSON.stringify(theirs)) {
      return {
        hasConflict: false,
        isMerged: false,
      };
    }

    return this.mergeContents(file, base, ours, theirs, isArray);
  }

  /**
   * Run the 3-way merge for a file and write the result, if it changes
   * anything. `Merger` changes `ours` in place, so main's version is copied
   * first: to skip writes the merge does not change (a formatting-only write
   * would make the file look merged), and for the locale safety net.
   */
  private async mergeContents(
    file: string,
    base: any,
    ours: any,
    theirs: any,
    isArray: boolean,
  ): Promise<{ hasConflict: boolean; isMerged: boolean }> {
    await this.logInfo(`Merging ${file}...`);
    const emptyValue = isArray ? [] : {};
    const oursBeforeMerge = JSON.parse(JSON.stringify(ours || emptyValue));
    const snapshot = JSON.stringify(oursBeforeMerge);
    // `Merger` puts live's sub-objects into the result by reference, and the
    // locale safety net then changes the result: merge copies, so the
    // caller's base and live content (stored in the baseline) stay intact.
    const merger = new Merger({
      ancestor: JSON.parse(JSON.stringify(base ?? emptyValue)),
      ours: ours || emptyValue,
      theirs: JSON.parse(JSON.stringify(theirs || emptyValue)),
      preferred: this.preferred,
      filename: file,
    });
    const merged = merger.merge();
    const restored = await this.keepLocaleKeysDroppedByLive(
      file,
      merged,
      oursBeforeMerge,
    );
    // A key the safety net put back was not deleted: do not report it as an
    // edit/delete outcome (or as anything below it).
    const isRestored = (key: string[]) => {
      const dotted = key.join('.');
      return restored.some(
        (restoredKey) =>
          dotted === restoredKey || dotted.startsWith(`${restoredKey}.`),
      );
    };
    await this.reportResolutions(
      file,
      merger.resolutions.filter((r) => !isRestored(r.path)),
    );

    if (JSON.stringify(merged) === snapshot) {
      await this.logInfo(
        `${file}: the merge does not change "${this.mainBranch}"; not rewriting it.`,
      );
      return { hasConflict: merger.hasConflicts(), isMerged: false };
    }

    await this.saveAndCommitJsonFile(file, merged);
    return {
      hasConflict: merger.hasConflicts(),
      isMerged: true,
    };
  }

  /**
   * Log, and keep for the commit message, the keys both sides changed.
   */
  private async reportResolutions(
    file: string,
    resolutions: MergeResolution[],
  ): Promise<void> {
    if (resolutions.length === 0) return;
    this.resolvedConflicts.set(file, resolutions);
    await this.logWarning(
      `${file}: ${
        resolutions.length
      } key(s) changed on both sides:\n${resolutions
        .map((r) => `  - ${this.describeResolution(r)}`)
        .join('\n')}`,
    );
  }

  private describeResolution(r: MergeResolution): string {
    const key = r.path.join('.') || '<root>';
    if (r.kind === 'conflict') {
      return `${key}: main ${preview(r.ours, 60)}, live ${preview(
        r.theirs,
        60,
      )} -> kept ${r.resolution === 'theirs' ? 'live' : 'main'} (preferred: ${
        this.preferred
      })`;
    }
    if (r.theirs === undefined) {
      return `${key}: edited on main, deleted on live -> ${
        r.resolution === 'theirs' ? 'deleted' : "main's edit kept"
      }`;
    }
    return `${key}: deleted on main, edited on live -> stays deleted`;
  }

  /**
   * Merge a JSON file using the live-mirror baseline as the merge base
   * (or a verified deploy that is newer than the baseline entry).
   */
  private async mergeJsonFileWithBaseline(
    file: string,
  ): Promise<{ hasConflict: boolean; isMerged: boolean }> {
    const noChange = { hasConflict: false, isMerged: false };
    const source = this.lastSourceCommit;
    const liveRef =
      source || this.maybeGetOriginPrefix() + this.liveMirrorBranch;
    const entry: BaselineEntry | undefined = this.baselineIndex!.paths[file];

    let ours: { exists: boolean; content: any };
    let theirs: { exists: boolean; content: any };
    try {
      ours = await this.readJsonStrict(file, this.mainBranch);
      theirs = await this.readJsonStrict(file, liveRef);
    } catch (error) {
      this.baselineProblems.push((error as Error).message);
      return noChange;
    }
    if (!source) {
      this.baselineProblems.push(
        `${file}: the live-mirror commit is unknown; run the merge through run().`,
      );
      return noChange;
    }
    const isArray = Array.isArray(ours.exists ? ours.content : theirs.content);

    // The file was deleted on live.
    if (ours.exists && !theirs.exists) {
      if (entry?.state === 'accepted') {
        await this.logWarning(
          `${file} no longer exists on "${this.liveMirrorBranch}"; "${this.mainBranch}" keeps it (whole-file deletions are not merged). Baseline: absent.`,
        );
        this.queueBaseline(file, { source, state: 'absent' });
      } else {
        await this.logInfo(
          `${file} exists on "${this.mainBranch}" only. Skipping.`,
        );
      }
      return noChange;
    }

    // The file exists on live only.
    if (!ours.exists && theirs.exists) {
      if (!this.createNewFiles) {
        await this.logWarning(
          `The file ${file} exists in the "${this.liveMirrorBranch}" branch but not in the "${this.mainBranch}" branch. Skipping because "createNewFiles" flag is false.`,
        );
        return noChange;
      }
      // Main deleted a version it had accepted or deployed: keep it deleted.
      const knownVersions: any[] = [];
      try {
        if (entry?.state === 'accepted') {
          knownVersions.push(await this.readBaselineContent(file));
        }
        const deploy = await this.findDeployBase(file, entry?.source ?? null);
        if (deploy?.verified) {
          knownVersions.push(deploy.content);
        } else if (deploy && this.requireBaseline) {
          throw new BaselineError(
            `Deploy ${deploy.hash} changed ${file} without verifiable provenance; cannot import it into "${this.mainBranch}" in strict mode.`,
          );
        }
      } catch (error) {
        if (!(error instanceof BaselineError)) throw error;
        this.baselineProblems.push(error.message);
        return noChange;
      }
      if (knownVersions.some((known) => sameJson(known, theirs.content))) {
        await this.logInfo(
          `${file} was accepted or deployed, then deleted on "${this.mainBranch}"; not recreating it.`,
        );
        return noChange;
      }
      if (knownVersions.length > 0) {
        await this.logWarning(
          `${file}: deleted on "${this.mainBranch}" after it was accepted or deployed, then edited on "${this.liveMirrorBranch}".`,
        );
      }
      await this.logWarning(
        `The file ${file} exists in the "${this.liveMirrorBranch}" branch but not in the "${this.mainBranch}" branch. Saving it in the "${this.mainBranch}" branch, because "createNewFiles" flag is true.`,
      );
      await this.saveAndCommitJsonFile(file, theirs.content);
      this.queueBaseline(file, { source, state: 'accepted' }, theirs.content);
      return { hasConflict: false, isMerged: true };
    }

    if (!ours.exists && !theirs.exists) {
      return noChange;
    }

    // Both sides have the same content and no accepted version yet (a path
    // created after the seed, then deployed): main has it, so it accepted it.
    if (
      entry?.state !== 'accepted' &&
      !this.ancestorIdentifier &&
      sameJson(ours.content, theirs.content)
    ) {
      this.baseSources.set(file, 'none needed: identical on both sides');
      this.queueBaseline(file, { source, state: 'accepted' }, theirs.content);
      return noChange;
    }

    // Both sides have the file: find the merge base, and the version the
    // baseline holds (what acceptance compares live with).
    let base: ResolvedBase | null;
    let stored: any = undefined;
    try {
      base = await this.resolveBase(file, entry, isArray);
      if (entry?.state === 'accepted') {
        stored = await this.readBaselineContent(file);
      }
    } catch (error) {
      if (error instanceof BaselineError) {
        this.baselineProblems.push(error.message);
        return noChange;
      }
      await this.logError(
        `Could not find the base (ancestor commit) for ${file}: ${error}`,
      );
      return { hasConflict: true, isMerged: false };
    }
    if (!base) {
      await this.logError(
        `The file ${file} exists in both branches but we could not find the base (ancestor commit). Please do the merge manually.`,
      );
      return { hasConflict: true, isMerged: false };
    }
    this.baseSources.set(file, base.description);
    await this.logInfo(`Base for ${file}: ${base.description}`);

    // Acceptance (rule 2): record live's version whenever it differs from
    // the stored one, deploys included, so the baseline stands on its own.
    const liveChanged =
      entry?.state !== 'accepted' || !sameJson(theirs.content, stored);

    let result = noChange;
    if (!sameJson(ours.content, theirs.content)) {
      result = await this.mergeContents(
        file,
        base.content,
        ours.content,
        theirs.content,
        isArray,
      );
    }
    if (!result.hasConflict && liveChanged) {
      this.queueBaseline(file, { source, state: 'accepted' }, theirs.content);
    }
    return result;
  }

  /**
   * The merge base for a path both sides have, in order of priority:
   * 1. the `ancestorIdentifier` hook;
   * 2. the newest deploy that changed the path after the accepted version,
   *    when its provenance is verified;
   * 3. the accepted live content the baseline holds;
   * 4. without an accepted version (no entry, or `absent`): the newest
   *    verified deploy that wrote the path.
   * When none applies, or the newest deploy after the accepted version
   * cannot be verified, the base is unknown: strict mode stops, and
   * otherwise the legacy base is used for that path.
   */
  private async resolveBase(
    file: string,
    entry: BaselineEntry | undefined,
    isArray: boolean,
  ): Promise<ResolvedBase | null> {
    const empty = isArray ? [] : {};

    if (this.ancestorIdentifier) {
      const commit = await this.ancestorIdentifier(file, this, {
        existsInMain: true,
        existsInLiveMirror: true,
      });
      if (!commit) return null;
      const { exists, content } = await this.getFileContentFromCommit(
        file,
        commit,
      );
      return {
        content: exists ? content : empty,
        description: `commit ${commit} (ancestorIdentifier)`,
      };
    }

    if (!entry || entry.state === 'absent') {
      // No sync accepted a live version of this path that still exists, so
      // main's own deployed version is the last one it accepted. Without a
      // verified deploy the base is unknown: an empty base would turn main's
      // later edits into conflicts that `preferred: theirs` reverts.
      const what = entry
        ? `the baseline records ${file} as absent on live at ${entry.source}`
        : `${file} has no baseline entry`;
      const deploy = await this.findDeployBase(file, entry?.source ?? null);
      if (deploy?.verified) {
        return {
          content: deploy.content,
          description: `verified deploy ${deploy.hash} (Main-Source-Commit ${deploy.mainSource}); ${what}`,
        };
      }
      if (this.requireBaseline) {
        throw new BaselineError(
          deploy
            ? `${what}, and deploy ${deploy.hash}, the last one that changed it, has no verifiable provenance (requireBaseline is on).`
            : `${what}, and no verified deploy wrote it (requireBaseline is on).`,
        );
      }
      return this.legacyBase(file, empty, what);
    }

    const deploy = await this.findDeployBase(file, entry.source);
    if (deploy?.verified) {
      return {
        content: deploy.content,
        description: `verified deploy ${deploy.hash} (Main-Source-Commit ${deploy.mainSource}), newer than the baseline (${entry.state} at ${entry.source})`,
      };
    }
    if (deploy) {
      // A deploy wrote the path after the accepted version, but nothing proves
      // what it wrote: the baseline is stale and the right base is unknown.
      const reason = `deploy ${deploy.hash} changed ${file} after the baseline (${entry.source}) without verifiable provenance (Main-Source-Commit and Deployed-Paths trailers, content identical to that main commit)`;
      if (this.requireBaseline) {
        throw new BaselineError(`${reason}; the merge base is unknown.`);
      }
      await this.logWarning(`${reason}; using the legacy merge base for it.`);
      return this.legacyBase(
        file,
        empty,
        `unverified deploy ${deploy.hash} after the baseline`,
      );
    }

    return {
      content: await this.readBaselineContent(file),
      description: `baseline: live ${entry.source} accepted`,
    };
  }

  /** The 1.0.x merge base for a path, used only outside strict mode. */
  private async legacyBase(
    file: string,
    empty: any,
    why: string,
  ): Promise<ResolvedBase | null> {
    const commit = await this.getAncestorCommit(file, {
      existsInMain: true,
      existsInLiveMirror: true,
    });
    if (!commit) return null;
    const { exists, content } = await this.getFileContentFromCommit(
      file,
      commit,
    );
    return {
      content: exists ? content : empty,
      description: `commit ${commit} (legacy: ${why})`,
    };
  }

  /**
   * The newest deploy on live-mirror that changed the path after the
   * baseline entry's source (at any time, when `source` is null), and whether
   * its provenance is verified for the path:
   * - its message matches `liveDeployCommitPattern`;
   * - its `Main-Source-Commit:` trailer names an ancestor of `main`;
   * - its `Deployed-Paths:` trailer covers the path;
   * - its blob for the path equals that main commit's blob, which rules out
   *   deploy-time transformations.
   * Candidates are ordered by live-mirror ancestry, not by date. An older
   * verified deploy is never used past a newer one that cannot be verified.
   */
  private async findDeployBase(
    file: string,
    source: string | null,
  ): Promise<
    | { verified: true; hash: string; mainSource: string; content: any }
    | { verified: false; hash: string }
    | null
  > {
    const touching = (await this.getDeployCandidates()).filter((c) =>
      c.files.includes(file),
    );
    if (touching.length === 0) return null;

    if (source !== null && !(await this.commitExists(source))) {
      throw new BaselineError(
        `${file}: the baseline source ${source} is not in the repository, so it cannot be ordered against deploy ${touching[0].hash}, which changed this path. Reseed the baseline.`,
      );
    }

    for (const candidate of touching) {
      if (source !== null) {
        if (
          candidate.hash === source ||
          (await this.isAncestor(candidate.hash, source))
        ) {
          // Older than the accepted version; so is every later candidate.
          return null;
        }
        if (!(await this.isAncestor(source, candidate.hash))) {
          continue; // On a diverged line: cannot be ordered.
        }
      }

      if (!(await this.isVerifiedDeploy(candidate, file))) {
        return { verified: false, hash: candidate.hash };
      }
      const raw = await this.git.show([`${candidate.hash}:${file}`]);
      return {
        verified: true,
        hash: candidate.hash,
        mainSource: candidate.mainSource!,
        content: JSON5.parse(raw),
      };
    }
    return null;
  }

  private async isVerifiedDeploy(
    candidate: DeployCandidate,
    file: string,
  ): Promise<boolean> {
    if (!candidate.mainSource || !deployCovers(candidate.paths, file)) {
      await this.logInfo(
        `Deploy ${candidate.hash} is not verified for ${file}: it lacks a Main-Source-Commit trailer, or its Deployed-Paths trailers do not list the path.`,
      );
      return false;
    }
    if (!(await this.isAncestor(candidate.mainSource, this.mainHead!))) {
      if (this.verbose) {
        await this.logInfo(
          `Deploy ${candidate.hash} is not verified: Main-Source-Commit ${candidate.mainSource} is not on "${this.mainBranch}".`,
        );
      }
      return false;
    }
    const deployed = await this.blobAt(candidate.hash, file);
    const fromMain = await this.blobAt(candidate.mainSource, file);
    if (!deployed || deployed !== fromMain) {
      await this.logInfo(
        `Deploy ${candidate.hash} is not used for ${file}: its content differs from Main-Source-Commit ${candidate.mainSource} (transformed at deploy time, or not deployed).`,
      );
      return false;
    }
    return true;
  }

  /**
   * Deploy commits on live-mirror, newest first (topological order), with
   * the files each one changed. A deploy is a commit whose message matches
   * `liveDeployCommitPattern`, with or without provenance trailers; with no
   * pattern, any commit carrying a `Main-Source-Commit:` trailer.
   */
  private async getDeployCandidates(): Promise<DeployCandidate[]> {
    if (this.deployCandidates) return this.deployCandidates;

    const liveRef =
      this.lastSourceCommit ||
      this.maybeGetOriginPrefix() + this.liveMirrorBranch;
    const history = await this.git.raw([
      'log',
      '--topo-order',
      '--full-history',
      '--no-renames',
      '--format=%x01%H%x00%B%x00',
      '--name-only',
      liveRef,
    ]);

    const candidates: DeployCandidate[] = [];
    for (const record of history.split('\x01')) {
      const [hash, body, names] = record.split('\0');
      if (!hash || body === undefined) continue;
      const { mainSource, paths } = parseDeployTrailers(body);
      const isDeploy = this.liveDeployCommitPattern
        ? this.liveDeployCommitPattern.test(body)
        : mainSource !== null;
      if (!isDeploy) continue;
      candidates.push({
        hash: hash.trim(),
        mainSource,
        paths,
        files: (names || '')
          .split('\n')
          .map((name) => name.trim())
          .filter(Boolean),
      });
    }

    this.deployCandidates = candidates;
    return candidates;
  }

  /** Cache a git lookup for the duration of a run. */
  private cached<T>(key: string, lookup: () => Promise<T>): Promise<T> {
    if (!this.gitCache.has(key)) this.gitCache.set(key, lookup());
    return this.gitCache.get(key) as Promise<T>;
  }

  /**
   * Whether `ancestor` is an ancestor of (or equal to) `descendant`.
   * `merge-base --is-ancestor` is not used: it answers through its exit code
   * alone, and simple-git does not reject an exit code of 1 with no stderr.
   */
  private isAncestor(ancestor: string, descendant: string): Promise<boolean> {
    return this.cached(`ancestor:${ancestor}:${descendant}`, async () => {
      const full = await this.resolveCommit(ancestor);
      if (!full || !(await this.resolveCommit(descendant))) return false;
      try {
        const base = (
          await this.git.raw(['merge-base', full, descendant])
        ).trim();
        return base === full;
      } catch {
        return false;
      }
    });
  }

  /** The full hash of a commit, or null when it is not in the repository. */
  private resolveCommit(commit: string): Promise<string | null> {
    return this.cached(`commit:${commit}`, async () => {
      try {
        const hash = (
          await this.git.raw([
            'rev-parse',
            '--verify',
            '-q',
            `${commit}^{commit}`,
          ])
        ).trim();
        return hash || null;
      } catch {
        return null;
      }
    });
  }

  private async commitExists(commit: string): Promise<boolean> {
    return (await this.resolveCommit(commit)) !== null;
  }

  private blobAt(commit: string, file: string): Promise<string | null> {
    return this.cached(`blob:${commit}:${file}`, async () => {
      try {
        return (
          await this.git.raw([
            'rev-parse',
            '--verify',
            '-q',
            `${commit}:${file}`,
          ])
        ).trim();
      } catch {
        return null;
      }
    });
  }

  /**
   * Read a JSON file from a commit. A file that exists but does not parse is
   * an error, not an absent file.
   */
  private async readJsonStrict(
    file: string,
    ref: string,
  ): Promise<{ exists: boolean; content: any }> {
    if (!(await this.blobAt(ref, file))) {
      return { exists: false, content: null };
    }
    const raw = await this.git.show([`${ref}:${file}`]);
    try {
      return { exists: true, content: JSON5.parse(raw) };
    } catch (error) {
      throw new BaselineError(
        `${file} on ${ref} is not readable JSON (${error}); stopping rather than treating it as absent.`,
      );
    }
  }

  /** The accepted live content the baseline holds for a path. */
  private async readBaselineContent(file: string): Promise<any> {
    const stored = baselineContentPath(file);
    if (!(await this.blobAt(this.mainHead || this.mainBranch, stored))) {
      throw new BaselineError(
        `${BASELINE_INDEX} accepts ${file}, but ${stored} is missing.`,
      );
    }
    const raw = await this.git.show([
      `${this.mainHead || this.mainBranch}:${stored}`,
    ]);
    try {
      return JSON.parse(raw);
    } catch (error) {
      throw new BaselineError(`${stored} is not valid JSON: ${error}`);
    }
  }

  /**
   * Load the baseline from `main`. Throws `BaselineError` when it is corrupt,
   * or missing while `requireBaseline` is on.
   */
  async loadBaseline(): Promise<BaselineIndex | null> {
    this.baselineIndex = null;
    const ref = this.mainHead || this.mainBranch;
    if (!(await this.fileExistsInCommit(BASELINE_INDEX, ref))) {
      if (this.requireBaseline) {
        throw new BaselineError(
          `requireBaseline is on, but ${BASELINE_INDEX} is missing on "${this.mainBranch}". Seed the baseline first (json-merge-shopify seed); nothing was merged.`,
        );
      }
      if (this.verbose) {
        await this.logInfo(
          `No ${BASELINE_INDEX} on "${this.mainBranch}": using the legacy merge base.`,
        );
      }
      return null;
    }

    const index = parseBaselineIndex(
      await this.git.show([`${ref}:${BASELINE_INDEX}`]),
    );
    this.baselineIndex = index;
    this.guardHead = true;
    await this.logInfo(
      `Using the live-mirror baseline (${
        Object.keys(index.paths).length
      } path(s)).`,
    );
    return index;
  }

  /**
   * Seed, step 1: list every semantic difference between `main` and live,
   * file by file and key by key, for a person to decide. Changes nothing
   * (apart from refreshing the local live-mirror branch, as `run()` does).
   * Like `run()`, it refuses a work tree with any change, untracked files
   * included: keep a decisions file outside the repository, or commit it.
   */
  async planSeed(): Promise<SeedPlan> {
    const status = await this.git.status();
    if (status.files.length > 0) {
      throw new Error(
        'You have uncommitted changes. Please commit them first.',
      );
    }

    await this.pullLiveMirrorBranch();
    const liveHead = (await this.git.revparse([this.liveMirrorBranch])).trim();
    const { valid } = await this.getAllJsons();
    await this.git.checkout(this.mainBranch);
    const mainHead = (await this.git.revparse([this.mainBranch])).trim();

    const files: SeedPlan['files'] = [];
    const differences: SeedDifference[] = [];
    for (const file of [...valid].sort()) {
      const main = await this.readJsonStrict(file, mainHead);
      const live = await this.readJsonStrict(file, liveHead);
      if (!main.exists && !live.exists) continue;
      files.push({ file, onMain: main.exists, onLive: live.exists });
      differences.push(...semanticDifferences(file, main, live));
    }
    if (files.length === 0) {
      // Never record an empty baseline: it would make every path "new".
      throw new Error(
        `No theme JSON files match jsonPaths (${this.jsonPaths.join(
          ', ',
        )}) on "${this.mainBranch}" or live; nothing to seed.`,
      );
    }
    return { mainHead, liveHead, files, differences };
  }

  /**
   * Seed, step 2: apply reviewed decisions. Every difference needs a `keep`
   * (main's work) or `take` (live's change) decision, made against the same
   * values. Applies the `take` decisions to `main`, records the baseline as
   * live's current content for every path, writes the decisions record, and
   * stages it all, so one commit holds the decisions and the baseline.
   * Commits when `createCommit` is on; otherwise `commit()` does.
   */
  async applySeed(
    decisionsFile: SeedDecisionsFile | string,
    beforeWrite?: () => Promise<void>,
  ): Promise<SeedResult> {
    this.resetRunState();
    const reviewed: SeedDecisionsFile =
      typeof decisionsFile === 'string'
        ? JSON.parse(decisionsFile)
        : decisionsFile;
    const plan = await this.planSeed();
    const decisions = resolveSeedDecisions(plan, reviewed);
    this.mainHead = plan.mainHead;
    this.lastSourceCommit = plan.liveHead;

    const taken: SeedDifference[] = [];
    const kept: SeedDifference[] = [];
    for (const d of plan.differences) {
      (decisions.get(d.fingerprint) === 'take' ? taken : kept).push(d);
    }

    // 1. Main's theme files, with the "take" decisions applied. Everything
    // is computed and checked before anything is written.
    const files = [];
    const inconsistencies: string[] = [];
    for (const { file, onMain, onLive } of plan.files) {
      const main = onMain
        ? (await this.readJsonStrict(file, plan.mainHead)).content
        : undefined;
      const live = onLive
        ? (await this.readJsonStrict(file, plan.liveHead)).content
        : undefined;
      const takenHere = taken.filter((d) => d.file === file);
      const content =
        takenHere.length > 0 ? applyTakeDecisions(main, live, takenHere) : main;
      if (takenHere.length > 0) {
        inconsistencies.push(
          ...findMissingOrderIds(content).map((issue) => `${file}: ${issue}`),
        );
      }
      files.push({ file, onMain, onLive, main, live, content, takenHere });
    }
    if (inconsistencies.length > 0) {
      throw new Error(
        `The seed decisions would leave IDs in order / block_order without their section or block; decide them together:\n- ${inconsistencies.join(
          '\n- ',
        )}`,
      );
    }

    // Let callers capture the clean main tree before the seed writes files.
    await beforeWrite?.();
    const index: BaselineIndex = emptyIndex();
    for (const {
      file,
      onMain,
      onLive,
      main,
      live,
      content,
      takenHere,
    } of files) {
      if (takenHere.length > 0) {
        if (content === undefined) {
          await this.git.raw(['rm', '-q', '--', file]);
        } else if (!sameJson(content, main) || !onMain) {
          await this.saveAndCommitJsonFile(file, content);
        }
      }

      // 2. The baseline: live's current content for every path.
      index.paths[file] = {
        source: plan.liveHead,
        state: onLive ? 'accepted' : 'absent',
      };
      const stored = path.resolve(this.gitRoot, baselineContentPath(file));
      if (onLive) {
        fs.mkdirSync(path.dirname(stored), { recursive: true });
        fs.writeFileSync(stored, canonicalJson(live));
      } else if (fs.existsSync(stored)) {
        fs.rmSync(stored);
      }
    }

    // Content files of paths that no longer exist anywhere.
    const previous = await this.git.raw(['ls-files', '--', `${BASELINE_DIR}/`]);
    for (const stored of previous.split('\n').filter(Boolean)) {
      if (stored === BASELINE_INDEX || stored === BASELINE_SEED_RECORD) {
        continue;
      }
      const file = stored.slice(BASELINE_DIR.length + 1);
      if (index.paths[file]?.state !== 'accepted') {
        const absolute = path.resolve(this.gitRoot, stored);
        if (fs.existsSync(absolute)) fs.rmSync(absolute);
      }
    }

    fs.mkdirSync(path.resolve(this.gitRoot, BASELINE_DIR), {
      recursive: true,
    });
    fs.writeFileSync(
      path.resolve(this.gitRoot, BASELINE_INDEX),
      serializeBaselineIndex(index),
    );

    // 3. The decisions record.
    const record = {
      version: 1,
      main: plan.mainHead,
      live: plan.liveHead,
      decisions: plan.differences.map((d) => ({
        file: d.file,
        keyPath: d.keyPath,
        change: d.change,
        main: preview(d.main, 200),
        live: preview(d.live, 200),
        fingerprint: d.fingerprint,
        decision: decisions.get(d.fingerprint) as SeedDecision,
      })),
    };
    fs.writeFileSync(
      path.resolve(this.gitRoot, BASELINE_SEED_RECORD),
      canonicalJson(record),
    );
    await this.git.raw(['add', '-A', '--', BASELINE_DIR]);

    const changedFiles = await this.getStagedFiles();
    this.lastMergedFiles = changedFiles;
    this.guardHead = true;
    this.lastRunFailed = false;
    this.pendingSeedMessage = this.buildSeedMessage(plan, taken, kept);

    let hasCommitted = false;
    if (this.createCommit && changedFiles.length > 0) {
      hasCommitted = await this.commit();
    }
    await this.logSuccess(
      `Seeded the baseline from live ${plan.liveHead}: ${taken.length} change(s) taken from live, ${kept.length} kept from "${this.mainBranch}".`,
    );
    return {
      hasCommitted,
      changedFiles,
      mergedFiles: changedFiles.filter((file) => !isBaselinePath(file)),
      taken,
      kept,
      mainHead: plan.mainHead,
      liveHead: plan.liveHead,
    };
  }

  /**
   * The seed commit message. It never names the live-mirror branch: older
   * library versions take any `main` commit whose message matches the branch
   * name as a merge base.
   */
  private buildSeedMessage(
    plan: SeedPlan,
    taken: SeedDifference[],
    kept: SeedDifference[],
  ): string {
    const lines = (label: string, list: SeedDifference[]) =>
      list.map((d) => `- ${label}: ${d.file}: ${d.keyPath}`);
    const decided = [
      ...lines('take (live)', taken),
      ...lines('keep (main)', kept),
    ];
    const limit = 200;
    const shown = decided.slice(0, limit);
    if (decided.length > limit) {
      shown.push(`- and ${decided.length - limit} more (see seed.json)`);
    }
    return [
      '[SEED] Record the Shopify JSON merge baseline',
      `The baseline holds every theme JSON path as it is on the live theme at ${plan.liveHead}. ` +
        `${plan.differences.length} difference(s) between "${this.mainBranch}" and the live theme were decided: ` +
        `${taken.length} taken from live, ${kept.length} kept from "${this.mainBranch}". ` +
        'The decisions are recorded in seed.json in the baseline folder.',
      ...(shown.length ? [shown.join('\n')] : []),
      `Shopify-Source-Commit: ${plan.liveHead}`,
    ].join('\n\n');
  }

  /** Record that `main` accepted live's version of a path in this run. */
  private queueBaseline(file: string, entry: BaselineEntry, content?: any) {
    this.baselineUpdates.set(file, { entry, content });
  }

  /**
   * Write the queued baseline updates into the working tree and stage them,
   * so they are committed together with the merged JSON. Writes nothing when
   * no entry changes.
   */
  private async writeBaseline(): Promise<void> {
    if (!this.baselineIndex || this.baselineUpdates.size === 0) return;

    const index: BaselineIndex = {
      version: this.baselineIndex.version,
      paths: { ...this.baselineIndex.paths },
    };
    const updated: string[] = [];
    for (const [file, { entry, content }] of this.baselineUpdates) {
      const stored = baselineContentPath(file);
      const absolute = path.resolve(this.gitRoot, stored);
      const previous = index.paths[file];
      let changed =
        !previous ||
        previous.source !== entry.source ||
        previous.state !== entry.state;

      if (entry.state === 'accepted') {
        const text = canonicalJson(content);
        const current = fs.existsSync(absolute)
          ? fs.readFileSync(absolute, 'utf8')
          : null;
        if (current !== text) {
          fs.mkdirSync(path.dirname(absolute), { recursive: true });
          fs.writeFileSync(absolute, text);
          await this.git.add(stored);
          changed = true;
        }
      } else if (fs.existsSync(absolute)) {
        await this.git.raw(['rm', '-q', '--', stored]);
        changed = true;
      }

      index.paths[file] = entry;
      if (changed) updated.push(file);
    }

    const indexPath = path.resolve(this.gitRoot, BASELINE_INDEX);
    const text = serializeBaselineIndex(index);
    if (fs.readFileSync(indexPath, 'utf8') !== text) {
      fs.writeFileSync(indexPath, text);
      await this.git.add(BASELINE_INDEX);
    }

    this.baselineUpdated = updated.sort();
    if (updated.length > 0) {
      await this.logInfo(
        `Baseline: "${this.mainBranch}" accepted live ${
          this.lastSourceCommit
        } for ${updated.join(', ')}.`,
      );
    }
  }

  /**
   * Locale safety net: live-mirror never deletes a translation key. For
   * `locales/*.json`, put back every key `main` had that the merge result
   * dropped, recursively. Live may still add keys and change values, and
   * `main` may still delete keys.
   *
   * This runs after the merge on purpose: `Merger`'s `deletionsAllowed` flag
   * is not enough, because when a whole subtree on `main` equals the base the
   * merger copies live's subtree in one step without visiting its keys.
   *
   * @returns the dotted paths of the keys put back
   */
  async keepLocaleKeysDroppedByLive(
    file: string,
    merged: any,
    oursBeforeMerge: any,
  ): Promise<string[]> {
    if (this.allowLocaleDeletionsFromLive || !isLocaleFile(file)) {
      return [];
    }

    const restored = restoreDroppedKeys(merged, oursBeforeMerge);
    if (restored.length === 0) {
      return [];
    }

    this.restoredLocaleKeys.set(file, restored);
    await this.logWarning(
      `Kept ${restored.length} translation key(s) in ${file} that "${
        this.liveMirrorBranch
      }" no longer has (allowLocaleDeletionsFromLive is off):\n${restored
        .map((key) => `  - ${key}`)
        .join('\n')}`,
    );
    return restored;
  }

  /**
   * Get the commit hash to use as a base for the merge.
   * @param file
   */
  async getAncestorCommit(
    file: string,
    {
      existsInMain = null,
      existsInLiveMirror = null,
    }: {
      existsInMain?: boolean | null;
      existsInLiveMirror?: boolean | null;
    } = {},
  ): Promise<string | null> {
    // Check if the file exists in the "main" branch
    if (existsInMain === null) {
      existsInMain = await this.fileExistsInCommit(file, this.mainBranch);
    }

    // Check if the file exists in the "live-mirror" branch
    if (existsInLiveMirror === null) {
      existsInLiveMirror = await this.fileExistsInCommit(
        file,
        `${this.maybeGetOriginPrefix()}${this.liveMirrorBranch}`,
      );
    }

    // If the file exists in one branch but not in the other, we don't have an ancestor.
    if (existsInMain !== existsInLiveMirror) {
      await this.logWarning(
        `The file ${file} exists in one branch but not in the other.`,
      );
      return null;
    }

    // Use the custom ancestor identifier, if provided
    if (this.ancestorIdentifier) {
      return await this.ancestorIdentifier(file, this, {
        existsInMain,
        existsInLiveMirror,
      });
    }

    // Compare to the last "merge" commit, either from "main" or from "production".
    const lastMerge = await this.getLastMergeCommit(file);
    const lastDeploy = await this.getDeployCommit(file);

    // If the file is in both branches AND no deployment has been done yet, we should not merge. We should simply exit clean.
    if (
      existsInMain === existsInLiveMirror &&
      !lastDeploy &&
      this.exitIfNoExistingDeployment
    ) {
      await this.logError(
        `No deployment has been done yet for this file (${file}). No need to merge.`,
      );
      throw new Error(
        `No deployment has been done yet for this file (${file}). No need to merge.`,
      );
    }

    if (this.verbose) {
      await this.logInfo(
        `Last merge commit for ${file}: ${lastMerge?.hash} (${lastMerge?.date})`,
      );
      await this.logInfo(
        `Last deploy commit for ${file}: ${lastDeploy?.hash} (${lastDeploy?.date})`,
      );
    }

    const base = this.sortCommitsByDate(lastMerge, lastDeploy);
    if (!base) {
      await this.logWarning(`Could not find the base for ${file}.`);
      return null;
    }

    if (this.verbose) {
      await this.logInfo(
        `Using ${base.hash} (${base.date}) as a base for ${file}`,
      );
    }

    return base.hash;
  }

  /**
   * Get the last merge commit for a file.
   */
  async getLastMergeCommit(
    file: string,
  ): Promise<(DefaultLogFields & ListLogLine) | null> {
    try {
      return (
        await this.git.log([
          this.mainBranch,
          '-n',
          '1',
          '-i',
          `--grep=${this.liveMirrorBranch}`,
          '--',
          file,
        ])
      )?.latest;
    } catch (error) {
      if (this.verbose) {
        this.logWarning('Error while getting the last merge commit: ' + error);
      }
      return null;
    }
  }

  /**
   * Get the last production deploy commit for a file.
   */
  async getLastProductionDeployCommit(
    file: string,
  ): Promise<(DefaultLogFields & ListLogLine) | null> {
    if (!this.productionBranch) {
      return null;
    }

    try {
      return (
        await this.git.log([
          `${this.maybeGetOriginPrefix()}${this.productionBranch}`,
          '-n',
          '1',
          '-i',
          '--',
          file,
        ])
      )?.latest;
    } catch (error) {
      if (this.verbose) {
        this.logWarning(
          'Error while getting the most recent production deployment commit: ' +
            error,
        );
      }
      return null;
    }
  }

  /**
   * Get the most recent common commit between "main" and "live-mirror" branches.
   */
  async getMostRecentCommonCommit(
    file: string,
  ): Promise<(DefaultLogFields & ListLogLine) | null> {
    try {
      const lastCommonCommit = await this.git.raw([
        'merge-base',
        this.mainBranch,
        `${this.maybeGetOriginPrefix()}${this.liveMirrorBranch}`,
      ]);
      if (!lastCommonCommit) {
        return null;
      }

      return (
        await this.git.log([
          lastCommonCommit.trim(),
          '-n',
          '1',
          '-i',
          '--',
          file,
        ])
      )?.latest;
    } catch (error) {
      if (this.verbose) {
        this.logWarning(
          'Error while getting the most recent common commit: ' + error,
        );
      }
      return null;
    }
  }

  /**
   * Get the commit to use as a base for the merge.
   */
  async getDeployCommit(
    file: string,
  ): Promise<(DefaultLogFields & ListLogLine) | null> {
    return (
      (await this.getLastProductionDeployCommit(file)) ||
      (await this.getMostRecentCommonCommit(file))
    );
  }

  sortCommitsByDate(
    ...commits: Array<(DefaultLogFields & ListLogLine) | null>
  ): (DefaultLogFields & ListLogLine) | null {
    return (
      commits
        .filter((commit) => commit != null)
        .sort((a, b) => {
          if (!a && !b) {
            return 0;
          }
          if (!a) {
            return -1;
          }
          if (!b) {
            return 1;
          }

          const dateA = new Date(a.date).getTime();
          const dateB = new Date(b.date).getTime();
          return dateA - dateB;
        })
        .pop() || null
    );
  }

  /**
   * Check the JSON validity using theme check. Merges can sometimes create invalid JSON files.
   */
  async validateJson(paths: string[]): Promise<boolean> {
    await this.logWarning('Checking JSON validity using `shopify theme check`');
    const errors = await this.collectJsonValidationErrors(paths);
    if (errors.length) {
      await this.logError(
        'The following JSON files have errors:\n' +
          errors
            .map(
              (issue) =>
                `  - ${issue.filePath} (${issue.startRow}:${issue.startColumn} - ${issue.message})`,
            )
            .join('\n'),
      );
      return false;
    }
    await this.logSuccess('JSON files are valid.');
    return true;
  }

  /** Run Theme Check and return JSON errors, optionally limited to given paths. */
  async collectJsonValidationErrors(
    paths?: string[],
  ): Promise<JsonValidationError[]> {
    let stdout: string;
    let exitCode = 0;
    let diagnostics = '';
    try {
      ({ stdout } = await execa(
        'shopify',
        ['theme', 'check', '--output', 'json', '--no-color'],
        {
          cwd: this.gitRoot || undefined,
          // Shopify resolves npm's INIT_CWD before the subprocess working directory.
          env: { ...process.env, INIT_CWD: this.gitRoot || process.cwd() },
          extendEnv: false,
          maxBuffer: 64 * 1024 * 1024,
        },
      ));
    } catch (error: any) {
      let missingTool = error.code === 'ENOENT';
      if (
        !this.failIfThemeCheckMissing &&
        !missingTool &&
        process.platform === 'win32'
      ) {
        // cmd shims can exit without ENOENT; use the OS lookup instead of parsing localized stderr.
        const lookup = await execa('where.exe', ['shopify'], {
          cwd: this.gitRoot || undefined,
          env: { ...process.env },
          extendEnv: false,
          reject: false,
        });
        missingTool = lookup.exitCode === 1;
      }
      if (missingTool && !this.failIfThemeCheckMissing) {
        await this.logWarning(
          'Shopify CLI was not found; validation was explicitly disabled for a missing tool.',
        );
        return [];
      }
      if (!Number.isInteger(error.exitCode) || error.signal || error.timedOut) {
        throw new Error('Shopify Theme Check could not run.');
      }
      stdout = String(error.stdout ?? '');
      diagnostics = String(error.stderr ?? '').trim();
      exitCode = error.exitCode;
    }

    // Legacy CLI versions can append a known agent hint after a complete report.
    const text = stdout
      .replace(/^\s*<claude-code-hint\b[^>]*\/>\s*$/gm, '')
      .trim();
    let report: any;
    try {
      report = JSON.parse(text);
    } catch {
      throw new Error(
        `Shopify Theme Check did not return a complete JSON report (exit ${exitCode}). ${diagnostics.slice(
          0,
          2000,
        )}`,
      );
    }
    if (report?.error)
      throw new Error(report.error.message || 'Shopify Theme Check failed.');
    const issues: Array<{
      filePath: string;
      severity: string;
      message: string;
      startRow: number;
      startColumn: number;
    }> = Array.isArray(report)
      ? report.flatMap((file: any) => {
          if (typeof file?.path !== 'string' || !Array.isArray(file.offenses))
            throw new Error('Invalid legacy Theme Check report.');
          for (const severity of ['error', 'warning', 'info']) {
            if (
              file[`${severity}Count`] !==
              file.offenses.filter((issue: any) => issue?.severity === severity)
                .length
            )
              throw new Error('Theme Check counts do not match its offenses.');
          }
          return file.offenses.map((offense: any) => {
            if (
              !Number.isInteger(offense?.start_row) ||
              !Number.isInteger(offense?.start_column)
            )
              throw new Error('Shopify Theme Check returned an invalid issue.');
            return {
              filePath: file.path,
              severity: offense.severity,
              message: offense.message,
              startRow: Math.max(offense.start_row + 1, 1),
              startColumn: Math.max(offense.start_column + 1, 1),
            };
          });
        })
      : report?.issues;
    if (
      !Array.isArray(issues) ||
      (!Array.isArray(report) && typeof report.valid !== 'boolean')
    ) {
      throw new Error('Shopify Theme Check returned an unexpected report.');
    }
    for (const issue of issues) {
      if (
        typeof issue.filePath !== 'string' ||
        typeof issue.message !== 'string' ||
        !['error', 'warning', 'info'].includes(issue.severity) ||
        !Number.isInteger(issue.startRow) ||
        issue.startRow < 1 ||
        !Number.isInteger(issue.startColumn) ||
        issue.startColumn < 1
      ) {
        throw new Error('Shopify Theme Check returned an invalid issue.');
      }
    }
    if (!Array.isArray(report)) {
      for (const severity of ['error', 'warning', 'info']) {
        const count = report[`${severity}Count`];
        if (
          count !== undefined &&
          count !== issues.filter((issue) => issue.severity === severity).length
        )
          throw new Error('Theme Check counts do not match its issues.');
      }
    }
    if (
      (!Array.isArray(report) &&
        report.valid === false &&
        issues.length === 0) ||
      (exitCode !== 0 &&
        (exitCode !== 1 || report.valid === true || issues.length === 0))
    ) {
      throw new Error(
        `Shopify Theme Check failed without a usable validation report (${exitCode}). ${diagnostics}`,
      );
    }
    const root = this.gitRoot || process.cwd();
    const canonical = (file: string) => {
      const absolute = path.resolve(root, file);
      const resolved = fs.existsSync(absolute)
        ? fs.realpathSync(absolute)
        : absolute;
      return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
    };
    const selected = paths && new Set(paths.map(canonical));
    return issues.filter(
      (issue) =>
        issue.severity === 'error' &&
        issue.filePath.endsWith('.json') &&
        (!selected || selected.has(canonical(issue.filePath))),
    );
  }

  /**
   * Create a commit for the files merged in the previous `run()` call.
   * Useful when `createCommit` was set to `false` and you want to perform
   * additional steps before committing.
   */
  async commit(): Promise<boolean> {
    if (this.lastRunFailed) {
      throw new Error(
        'The last run did not complete (conflict, error or baseline problem); there is nothing to commit.',
      );
    }
    if (!Array.isArray(this.lastMergedFiles)) {
      throw new Error(
        'No merged files found. Please run the merger first (via `run()`).',
      );
    }

    await this.assertHeadUnchanged();
    const message = await this.buildCommitMessage(this.lastMergedFiles);
    await this.logSuccess('Committing the changes');
    await this.git.commit(message);
    this.pendingSeedMessage = null;
    return true;
  }

  /**
   * With a baseline, the merged JSON and the baseline were computed against
   * the `main` commit the run started from. Refuse to commit on top of
   * anything else: rerun the merge instead.
   */
  private async assertHeadUnchanged(): Promise<void> {
    if (!this.guardHead || !this.mainHead) return;
    const head = (await this.git.revparse(['HEAD'])).trim();
    if (head !== this.mainHead) {
      throw new Error(
        `"${this.mainBranch}" moved from ${this.mainHead} to ${head} since the merge was computed; nothing was committed. Run the merge again.`,
      );
    }
  }

  async getStagedFiles(): Promise<string[]> {
    const staged = await this.git.diff(['--cached', '--name-only']);
    return staged
      .split('\n')
      .map((file) => file.trim())
      .filter((file) => file.length > 0);
  }

  /**
   * Create a commit with the changes
   */
  async maybeCreateCommit(mergedFiles: string[] = []): Promise<boolean> {
    const createCommit = this.createCommit;
    if (createCommit) {
      await this.assertHeadUnchanged();
      const message = await this.buildCommitMessage(mergedFiles);
      await this.logSuccess('Committing the changes');
      await this.git.commit(message);
      return true;
    } else {
      await this.logWarning(
        'Not committing the changes (not requested to do so).',
      );
      return false;
    }
  }

  /**
   * Describe the translation keys the locale safety net kept, for the files
   * in the commit.
   */
  private describeRestoredLocaleKeys(files: string[]): string {
    const lines: string[] = [];
    for (const [file, keys] of this.restoredLocaleKeys) {
      if (!files.includes(file)) continue;
      for (const key of keys) lines.push(`- ${file}: ${key}`);
    }
    if (lines.length === 0) return '';

    const limit = 200;
    const shown = lines.slice(0, limit);
    if (lines.length > limit) {
      shown.push(`- and ${lines.length - limit} more (see the run log)`);
    }
    return `Kept translation keys that ${
      this.liveMirrorBranch
    } no longer has (allowLocaleDeletionsFromLive is off):\n${shown.join(
      '\n',
    )}`;
  }

  /**
   * Describe the keys both sides changed, for the given files.
   */
  private describeResolvedConflicts(files: string[]): string {
    const conflicts: string[] = [];
    const editDeletes: string[] = [];
    for (const [file, resolutions] of this.resolvedConflicts) {
      if (!files.includes(file)) continue;
      for (const r of resolutions) {
        (r.kind === 'conflict' ? conflicts : editDeletes).push(
          `- ${file}: ${this.describeResolution(r)}`,
        );
      }
    }

    const limit = 200;
    const section = (title: string, lines: string[]) => {
      if (lines.length === 0) return '';
      const shown = lines.slice(0, limit);
      if (lines.length > limit) {
        shown.push(`- and ${lines.length - limit} more (see the run log)`);
      }
      return `${title}\n${shown.join('\n')}`;
    };
    return [
      section(
        `Conflicts resolved by preferred: ${this.preferred} (changed on both sides):`,
        conflicts,
      ),
      section('Edited on one side, deleted on the other:', editDeletes),
    ]
      .filter(Boolean)
      .join('\n\n');
  }

  /**
   * The theme paths a commit is about: its theme files, plus the paths
   * whose baseline entry it advances.
   */
  private commitPaths(files: string[]): {
    themeFiles: string[];
    baselinePaths: string[];
  } {
    const themeFiles = files.filter((file) => !isBaselinePath(file));
    const fromStaged = files
      .filter(
        (file) =>
          isBaselinePath(file) &&
          file !== BASELINE_INDEX &&
          file !== BASELINE_SEED_RECORD,
      )
      .map((file) => file.slice(BASELINE_DIR.length + 1));
    const baselinePaths = Array.from(
      new Set([...fromStaged, ...this.baselineUpdated]),
    ).sort();
    return { themeFiles, baselinePaths };
  }

  private async buildCommitMessage(mergedFiles: string[]): Promise<string> {
    if (this.pendingSeedMessage) return this.pendingSeedMessage;

    const { themeFiles, baselinePaths } = this.commitPaths(mergedFiles);
    const livePaths = Array.from(new Set([...themeFiles, ...baselinePaths]));
    const filesLabel =
      themeFiles.length > 0
        ? themeFiles.join(', ')
        : baselinePaths.length > 0
        ? `baseline only (${baselinePaths.join(', ')})`
        : '';
    let message = this.commitMessage
      .replace('#liveMirror#', this.liveMirrorBranch)
      .replace('#files#', filesLabel);

    const sections = [
      this.describeRestoredLocaleKeys(livePaths),
      this.describeResolvedConflicts(livePaths),
      baselinePaths.length > 0 && this.lastSourceCommit
        ? `Baseline: updated to live ${
            this.lastSourceCommit
          } for ${baselinePaths.join(', ')}.`
        : '',
    ].filter(Boolean);
    if (sections.length) {
      message = [message.trimEnd(), ...sections].join('\n\n');
    }

    if (!this.lastSourceCommit || livePaths.length === 0) return message;

    // Always record the live-mirror commit this sync read: the next run's
    // attribution starts from it.
    const attribution = await this.getAttribution(livePaths);
    return `${message.trimEnd()}${
      attribution ? `\n\n${attribution}` : ''
    }\n\nShopify-Source-Commit: ${this.lastSourceCommit}`;
  }

  /**
   * The shops and editors of the live-mirror commits merged since the last
   * sync, for the given paths. Empty when there are none or they cannot be
   * read.
   */
  private async getAttribution(mergedFiles: string[]): Promise<string> {
    if (!this.lastSourceCommit) return '';
    const message = '';

    try {
      const previousMessage = await this.git.raw([
        'log',
        this.mainBranch,
        '-n',
        '1',
        '--format=%B',
        '--fixed-strings',
        '--grep=Shopify-Source-Commit:',
      ]);
      const marker = previousMessage.match(
        /^Shopify-Source-Commit: ([0-9a-f]{40,64})\r?$/m,
      );
      let range: string[];

      if (previousMessage.includes('Shopify-Source-Commit:')) {
        if (!marker) {
          await this.logWarning(
            'Invalid Shopify source commit marker; omitting attribution.',
          );
          return message;
        }
        // Not `merge-base --is-ancestor`: simple-git resolves its "no" (exit
        // code 1 without stderr), so a marker on another line looked valid.
        if (!(await this.isAncestor(marker[1], this.lastSourceCommit))) {
          await this.logWarning(
            'Shopify source commit is no longer reachable; omitting attribution.',
          );
          return message;
        }
        range = [`${marker[1]}..${this.lastSourceCommit}`];
      } else {
        const lastAutomatedDate = (
          await this.git.raw([
            'log',
            this.mainBranch,
            '-n',
            '1',
            '--format=%cI',
            '--fixed-strings',
            '--grep=[AUTOMATED]',
          ])
        ).trim();
        if (lastAutomatedDate) {
          range = [
            `--since=${lastAutomatedDate}`,
            this.lastSourceCommit,
            '--not',
            this.mainBranch,
          ];
        } else {
          const commonCommit = (
            await this.git.raw([
              'merge-base',
              this.mainBranch,
              this.lastSourceCommit,
            ])
          ).trim();
          range = [`${commonCommit}..${this.lastSourceCommit}`];
        }
      }

      const history = await this.git.raw([
        'log',
        '--reverse',
        '--format=%H%x00%B%x00%x00',
        ...range,
        '--',
        ...mergedFiles,
      ]);
      const editorsByShop = new Map<string, Set<string>>();
      for (const record of history.split('\0\0')) {
        const separator = record.indexOf('\0');
        if (separator < 0) continue;
        const body = record.slice(separator + 1);
        const shop = body
          .match(/^Committed from shop: ([^\r\n]+)\r?$/m)?.[1]
          .trim();
        // Older Shopify commits say "Theme last edited by:", current ones
        // "Changed by:".
        const editor = (
          body.match(/^Theme last edited by: ([^\r\n]+)\r?$/m)?.[1] ??
          body.match(/^Changed by: ([^\r\n]+)\r?$/m)?.[1]
        )?.trim();
        if (!shop || !editor) continue;
        if (!editorsByShop.has(shop)) editorsByShop.set(shop, new Set());
        editorsByShop.get(shop)!.add(editor);
      }

      return Array.from(
        editorsByShop,
        ([shop, editors]) =>
          `Committed from shop: ${shop}\nTheme edited by: ${Array.from(
            editors,
          ).join(', ')}`,
      ).join('\n\n');
    } catch (error) {
      await this.logWarning(
        `Could not read Shopify commit attribution: ${error}`,
      );
      return message;
    }
  }

  /**
   * Remove the local "live-mirror" branch
   */
  async removeLiveMirrorBranch(): Promise<void> {
    await this.logInfo(`Removing local "${this.liveMirrorBranch}" branch`);
    try {
      await this.git.branch(['-D', this.liveMirrorBranch]);
    } catch (e) {
      await this.logInfo(`Local "${this.liveMirrorBranch}" branch not found.`);
    }
  }

  async logInfo(message: string) {
    if (this.logger) {
      this.logger(message, 'log');
      return;
    }

    console.log(chalk.blue(message));
  }

  async logWarning(message: string) {
    if (this.logger) {
      this.logger(message, 'warn');
      return;
    }

    console.warn(chalk.yellow(message));
  }

  async logError(message: string | Error) {
    if (this.logger) {
      this.logger(message, 'error');
      return;
    }

    console.error(chalk.red(message));
  }

  async logSuccess(message: string) {
    if (this.logger) {
      this.logger(message, 'success');
      return;
    }

    console.error(chalk.green(message));
  }
}

export default GitMerger;
