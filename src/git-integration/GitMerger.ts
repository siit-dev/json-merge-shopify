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
  ResolvedSeedDecision,
  SeedDecisions,
  SeedDifference,
  SeedError,
  applyTakes,
  diffFile,
  formatSeedReport,
  parseSeedDecisions,
  resolveSeedDecisions,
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
   * Stop instead of falling back to the legacy base selection when `main`
   * has no merge baseline, or when a file on both branches has no baseline
   * entry and no verified deploy. Seed the baseline before turning it on.
   */
  requireBaseline?: boolean;
  /**
   * Which live-mirror commits are deploys. A deploy is used as a merge base
   * only when its message also carries `Main-Source-Commit:` and
   * `Deployed-Paths:` trailers that check out.
   */
  liveDeployCommitPattern?: string;
  ancestorIdentifier?: AncestorIdentifier | null;
  formatter?: ((json: string, path: string) => Promise<string>) | null;
  logger?: Logger | null;
  verbose?: boolean;
}

export interface GitMergerResult {
  mergedFiles?: string[];
  hasConflict?: boolean;
  hasErrors?: boolean;
  hasCommitted?: boolean;
  /** Translation keys kept on `main` that live-mirror no longer has, by file. */
  restoredLocaleKeys?: Record<string, string[]>;
  /** Conflicts the preferred side settled, by file. */
  resolvedConflicts?: Record<string, MergeResolution[]>;
  /** Paths whose accepted live version the run recorded in the baseline. */
  baselinePaths?: string[];
  error?: any;
}

export interface SeedOptions {
  /** A reviewed decisions file. Without one, the seed only reports. */
  decisionsFile?: string | null;
  /** The decisions themselves, instead of a file. */
  decisions?: SeedDecisions | null;
}

export interface SeedResult extends GitMergerResult {
  /** Whether decisions were applied and the baseline written. */
  applied: boolean;
  /** The differences between `main` and live-mirror, for a reviewer. */
  report: string;
  differences: SeedDifference[];
}

/** Where a file's merge base came from. */
interface MergeBase {
  exists: boolean;
  content: any;
  label: string;
}

interface DeployCandidate {
  sha: string;
  mainSource: string;
  paths: string[];
}

const short = (sha: string | null | undefined): string =>
  sha ? sha.slice(0, 8) : 'unknown';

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
  liveDeployCommitPattern: '^Sync from production:',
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
  liveDeployCommitPattern: string;
  lastMergedFiles: string[] | null = null;
  /** Translation keys the locale safety net kept in the last run, by file. */
  restoredLocaleKeys: Map<string, string[]> = new Map();
  /** Conflicts the preferred side settled in the last run, by file. */
  resolvedConflicts: Map<string, MergeResolution[]> = new Map();
  /** Where each file's merge base came from in the last run. */
  baseSources: Map<string, string> = new Map();
  private lastSourceCommit: string | null = null;
  private lastOperation: 'merge' | 'seed' = 'merge';
  private seedSummary: string | null = null;
  /** The baseline read from `main` at the start of the run; null without one. */
  private baselineIndex: BaselineIndex | null = null;
  private baselineContents: Map<string, any> = new Map();
  private baselineUpdates: Map<
    string,
    { entry: BaselineEntry; content: any | null }
  > = new Map();
  private lastBaselinePaths: string[] = [];
  private deployCandidates: DeployCandidate[] | null = null;
  private ancestry: Map<string, boolean> = new Map();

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
    this.liveDeployCommitPattern =
      liveDeployCommitPattern ||
      defaultGitMergerOptions.liveDeployCommitPattern;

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

  /** Forget everything the previous `run()` or `seed()` learned. */
  private resetRunState(operation: 'merge' | 'seed'): void {
    this.lastSourceCommit = null;
    this.lastOperation = operation;
    this.seedSummary = null;
    this.restoredLocaleKeys = new Map();
    this.resolvedConflicts = new Map();
    this.baseSources = new Map();
    this.baselineIndex = null;
    this.baselineContents = new Map();
    this.baselineUpdates = new Map();
    this.lastBaselinePaths = [];
    this.deployCandidates = null;
    this.ancestry = new Map();
  }

  async run(): Promise<GitMergerResult> {
    this.resetRunState('merge');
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

      // 3c. Read the merge baseline and, before any file is written, stop if
      // it is corrupt or (with requireBaseline) incomplete.
      await this.prepareBaseline(allJsons);

      // 4. Merge the JSON files - take the last file content from all 3 branches: main, live-mirror and production
      const { hasConflict, mergedFiles } = await this.mergeJsonFiles(allJsons);

      // 3b. Check if there are conflicts - if there are, abort the commit and ask the user to resolve them.
      if (status.conflicted.length > 0 || hasConflict) {
        await this.logError(
          'There are conflicts in the merge. Please do the merge manually.',
        );
        return { hasConflict: true };
      }

      // 4b. Record what main accepted from live, with the merged JSON.
      this.lastBaselinePaths = await this.writeBaselineUpdates();

      // 5. Check if there are committed changes
      status = await this.git.status();
      if (status.files.length == 0) {
        this.lastMergedFiles = [];
        await this.logSuccess('No changes to commit');
        return {
          hasCommitted: false,
          hasErrors: false,
          mergedFiles,
          hasConflict,
          restoredLocaleKeys: Object.fromEntries(this.restoredLocaleKeys),
          resolvedConflicts: Object.fromEntries(this.resolvedConflicts),
          baselinePaths: this.lastBaselinePaths,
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
          return { hasErrors: true, mergedFiles, hasConflict, error };
        }
      }

      // 6. Commit the changes
      const filesToCommit = await this.getStagedFiles();
      this.lastMergedFiles = filesToCommit;
      const hasCommitted = await this.maybeCreateCommit(filesToCommit);

      return {
        hasCommitted,
        hasErrors: false,
        mergedFiles,
        hasConflict,
        restoredLocaleKeys: Object.fromEntries(this.restoredLocaleKeys),
        resolvedConflicts: Object.fromEntries(this.resolvedConflicts),
        baselinePaths: this.lastBaselinePaths,
      };
    } catch (error) {
      if (error instanceof BaselineError) {
        await this.logError(error.message);
        return { hasErrors: true, error };
      }
      throw error;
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

      if (isGitIgnored) {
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
    const target = path.resolve(this.gitRoot, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, formatted);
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
    // Get the file content from the "main" branch
    const { content: ours, exists: oursExists } =
      await this.getFileContentFromCommit(file, this.mainBranch);

    // Get the file content from the "live-mirror" branch
    const { content: theirs, exists: theirsExists } =
      await this.getFileContentFromCommit(
        file,
        this.maybeGetOriginPrefix() + this.liveMirrorBranch,
      );
    // `Merger` shares live's objects with the result and later passes can
    // change them, so keep an untouched copy for the baseline.
    const theirsSnapshot = theirsExists
      ? JSON.parse(JSON.stringify(theirs))
      : undefined;

    // Determine the type of the content: array or object
    let isArray = false;
    if (ours) {
      isArray = Array.isArray(ours);
    } else if (theirs) {
      isArray = Array.isArray(theirs);
    }

    // With a merge baseline, the base is the last live version `main`
    // accepted, or a newer verified deploy: never a commit on `main`.
    const baselineBase = await this.getBaselineBase(file);
    if (baselineBase) {
      return this.mergeWithBaseline(file, baselineBase, {
        ours,
        oursExists,
        theirs,
        theirsExists,
        theirsSnapshot,
        isArray,
      });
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
        await this.recordAcceptance(file, true, theirsSnapshot);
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
    this.baseSources.set(file, `${short(ancestorCommit)} (legacy base)`);

    // A repository with a baseline records live's version even when this
    // path fell back to the legacy base, so the next run has an entry.
    await this.recordAcceptance(file, true, theirsSnapshot);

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
   * Merge one file against a base from the merge baseline (or a verified
   * deploy), and record live's version as accepted.
   */
  private async mergeWithBaseline(
    file: string,
    base: MergeBase,
    {
      ours,
      oursExists,
      theirs,
      theirsExists,
      theirsSnapshot,
      isArray,
    }: {
      ours: any;
      oursExists: boolean;
      theirs: any;
      theirsExists: boolean;
      theirsSnapshot: any;
      isArray: boolean;
    },
  ): Promise<{ hasConflict: boolean; isMerged: boolean }> {
    this.baseSources.set(file, base.label);
    if (this.verbose) {
      await this.logInfo(`Using ${base.label} as the base for ${file}`);
    }

    if (!oursExists && !theirsExists) {
      return { hasConflict: false, isMerged: false };
    }

    if (!oursExists) {
      if (base.exists) {
        // `main` deleted a file it had accepted from live: the deletion
        // stands, as a deleted key would.
        await this.logWarning(
          `${file} was deleted on "${this.mainBranch}" and still exists on "${this.liveMirrorBranch}": keeping the deletion.`,
        );
        await this.recordAcceptance(file, true, theirsSnapshot);
        return { hasConflict: false, isMerged: false };
      }
      if (!this.createNewFiles) {
        await this.logWarning(
          `The file ${file} exists in the "${this.liveMirrorBranch}" branch but not in the "${this.mainBranch}" branch. Skipping because "createNewFiles" flag is false.`,
        );
        return { hasConflict: false, isMerged: false };
      }
      await this.saveAndCommitJsonFile(file, theirs);
      await this.recordAcceptance(file, true, theirsSnapshot);
      return { hasConflict: false, isMerged: true };
    }

    if (!theirsExists) {
      // `main`'s own new file, or one live deleted: `main` keeps it, and its
      // baseline entry stays as it is.
      await this.logWarning(
        `The file ${file} exists in the "${this.mainBranch}" branch but not in the "${this.liveMirrorBranch}" branch. Skipping.`,
      );
      return { hasConflict: false, isMerged: false };
    }

    await this.recordAcceptance(file, true, theirsSnapshot);
    if (JSON.stringify(ours) === JSON.stringify(theirs)) {
      return { hasConflict: false, isMerged: false };
    }

    const emptyValue = isArray ? [] : {};
    return this.mergeContents(
      file,
      base.exists ? base.content : emptyValue,
      ours,
      theirs,
      isArray,
    );
  }

  /**
   * The 3-way merge of one file, shared by both base selections. The file is
   * written only when the merge changes `main`'s content: rewriting an
   * unchanged file would only reformat it, and a formatting-only commit used
   * to become the next sync's base.
   */
  private async mergeContents(
    file: string,
    base: any,
    ours: any,
    theirs: any,
    isArray: boolean,
  ): Promise<{ hasConflict: boolean; isMerged: boolean }> {
    // `Merger` changes `ours` in place, so keep a copy of main's version for
    // the locale safety net and for the no-change check.
    await this.logInfo(`Merging ${file}...`);
    const emptyValue = isArray ? [] : {};
    const oursBeforeMerge = JSON.parse(JSON.stringify(ours || emptyValue));
    const merger = new Merger({
      ancestor: base,
      ours: ours || emptyValue,
      theirs: theirs || emptyValue,
      preferred: this.preferred,
      filename: file,
    });
    const merged = merger.merge();
    const restored = await this.keepLocaleKeysDroppedByLive(
      file,
      merged,
      oursBeforeMerge,
    );

    const resolutions = merger.resolutions.filter(
      (resolution) => !restored.includes(resolution.path),
    );
    if (resolutions.length > 0) {
      this.resolvedConflicts.set(file, resolutions);
      await this.logWarning(
        `${resolutions.length} conflict(s) in ${file} settled by "preferred: ${
          this.preferred
        }":\n${resolutions
          .map((r) => `  - ${r.path} (${r.kind}; took ${r.taken})`)
          .join('\n')}`,
      );
    }

    if (JSON.stringify(merged) === JSON.stringify(oursBeforeMerge)) {
      if (this.verbose) {
        await this.logInfo(
          `${file}: the merge changes nothing on "${this.mainBranch}".`,
        );
      }
      return { hasConflict: merger.hasConflicts(), isMerged: false };
    }

    await this.saveAndCommitJsonFile(file, merged);
    return {
      hasConflict: merger.hasConflicts(),
      isMerged: true,
    };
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

  /** The live-mirror ref the run reads live's files from. */
  private liveRef(): string {
    return `${this.maybeGetOriginPrefix()}${this.liveMirrorBranch}`;
  }

  /** Run git and return its exit code: simple-git only fails on stderr. */
  private async gitCommand(
    args: string[],
  ): Promise<{ exitCode: number; stdout: string }> {
    const result = await execa('git', args, {
      cwd: this.gitRoot,
      reject: false,
      maxBuffer: 64 * 1024 * 1024,
    });
    return { exitCode: result.exitCode ?? 1, stdout: result.stdout };
  }

  /** Whether `ancestor` is an ancestor of (or the same commit as) `descendant`. */
  private async isAncestor(
    ancestor: string,
    descendant: string,
  ): Promise<boolean> {
    const key = `${ancestor}..${descendant}`;
    if (!this.ancestry.has(key)) {
      const { exitCode } = await this.gitCommand([
        'merge-base',
        '--is-ancestor',
        ancestor,
        descendant,
      ]);
      this.ancestry.set(key, exitCode === 0);
    }
    return this.ancestry.get(key)!;
  }

  /** The blob id of a file at a commit, or null when it does not exist. */
  private async blobOf(ref: string, file: string): Promise<string | null> {
    const { exitCode, stdout } = await this.gitCommand([
      'rev-parse',
      '--verify',
      '--quiet',
      `${ref}:${file}`,
    ]);
    return exitCode === 0 && stdout.trim() ? stdout.trim() : null;
  }

  /**
   * Read the merge baseline from `main`. Returns null when `main` has none,
   * and throws `BaselineError` when it is unreadable.
   */
  private async readBaselineIndex(): Promise<BaselineIndex | null> {
    const exists = await this.gitCommand([
      'cat-file',
      '-e',
      `${this.mainBranch}:${BASELINE_INDEX}`,
    ]);
    if (exists.exitCode !== 0) return null;
    const { exitCode, stdout } = await this.gitCommand([
      'show',
      `${this.mainBranch}:${BASELINE_INDEX}`,
    ]);
    if (exitCode !== 0) {
      throw new BaselineError(
        `Could not read ${BASELINE_INDEX} from "${this.mainBranch}".`,
      );
    }
    return parseBaselineIndex(stdout);
  }

  /** The accepted live content of a path, as stored in the baseline. */
  private async readBaselineContent(file: string): Promise<any> {
    if (this.baselineContents.has(file)) {
      return this.baselineContents.get(file);
    }
    const location = baselineContentPath(file);
    const { exitCode, stdout } = await this.gitCommand([
      'show',
      `${this.mainBranch}:${location}`,
    ]);
    if (exitCode !== 0) {
      throw new BaselineError(
        `${file} is accepted in ${BASELINE_INDEX}, but ${location} is missing from "${this.mainBranch}". Re-seed the baseline.`,
      );
    }
    let content: any;
    try {
      content = JSON.parse(stdout);
    } catch (error) {
      throw new BaselineError(
        `${location} on "${this.mainBranch}" is not valid JSON (${error}). Re-seed the baseline.`,
      );
    }
    this.baselineContents.set(file, content);
    return content;
  }

  /**
   * Read the baseline and check it before any file is merged: a corrupt
   * baseline always stops the run, and with requireBaseline so does a
   * missing one, or a file on both branches without an entry or a verified
   * deploy.
   */
  private async prepareBaseline(allJsons: string[]): Promise<void> {
    this.baselineIndex = await this.readBaselineIndex();
    if (!this.baselineIndex) {
      if (this.requireBaseline) {
        throw new BaselineError(
          `requireBaseline is on, but "${this.mainBranch}" has no ${BASELINE_INDEX}. Seed the baseline first (\`json-merge-shopify seed\`), then turn requireBaseline on.`,
        );
      }
      if (this.verbose) {
        await this.logInfo(
          `"${this.mainBranch}" has no merge baseline (${BASELINE_INDEX}): using the legacy base selection.`,
        );
      }
      return;
    }

    const missing: string[] = [];
    for (const file of allJsons) {
      const entry = this.baselineIndex.paths[file];
      if (entry?.state === 'accepted') {
        // Throws when the stored content is missing or corrupt.
        await this.readBaselineContent(file);
        continue;
      }
      if (entry || !this.requireBaseline || this.ancestorIdentifier) continue;
      const inMain = await this.fileExistsInCommit(file, this.mainBranch);
      const inLive = await this.fileExistsInCommit(file, this.liveRef());
      if (inMain && inLive && !(await this.findVerifiedDeploy(file))) {
        missing.push(file);
      }
    }
    if (missing.length > 0) {
      throw new BaselineError(
        `requireBaseline is on, but these files exist on "${
          this.mainBranch
        }" and "${
          this.liveMirrorBranch
        }" without a baseline entry or a verified deploy:\n${missing
          .map((file) => `  - ${file}`)
          .join(
            '\n',
          )}\nSeed them (\`json-merge-shopify seed\`), or turn requireBaseline off.`,
      );
    }
  }

  /**
   * The merge base of a file from the baseline store: the newest verified
   * deploy that is newer than the accepted version, else the accepted
   * version itself. Null when the legacy base selection applies.
   */
  async getBaselineBase(file: string): Promise<MergeBase | null> {
    if (!this.baselineIndex || this.ancestorIdentifier) return null;
    const entry = this.baselineIndex.paths[file];
    const deploy = await this.findVerifiedDeploy(file, entry);
    if (deploy) return deploy;
    if (!entry) return null;
    if (entry.state === 'absent') {
      return {
        exists: false,
        content: undefined,
        label: `the baseline (absent on live at ${short(entry.source)})`,
      };
    }
    return {
      exists: true,
      content: await this.readBaselineContent(file),
      label: `the baseline (live at ${short(entry.source)})`,
    };
  }

  /**
   * Deploy commits on live-mirror, newest first, whose subject matches
   * liveDeployCommitPattern and whose trailers name a `main` commit that
   * `main` contains and the paths the deploy wrote.
   */
  private async getDeployCandidates(): Promise<DeployCandidate[]> {
    if (this.deployCandidates) return this.deployCandidates;

    let pattern: RegExp;
    try {
      pattern = new RegExp(this.liveDeployCommitPattern);
    } catch (error) {
      throw new BaselineError(
        `liveDeployCommitPattern is not a valid regular expression: ${error}`,
      );
    }

    const { exitCode, stdout } = await this.gitCommand([
      'log',
      '--first-parent',
      '-n',
      '1000',
      '--format=%H%x00%B%x00%x00',
      this.liveRef(),
    ]);
    const candidates: DeployCandidate[] = [];
    if (exitCode === 0) {
      for (const record of stdout.split('\0\0')) {
        const separator = record.indexOf('\0');
        if (separator < 0) continue;
        const sha = record.slice(0, separator).trim();
        const message = record.slice(separator + 1);
        if (!sha || !pattern.test(message.split('\n')[0])) continue;
        const { mainSource, paths } = parseDeployTrailers(message);
        if (!mainSource || paths.length === 0) continue;
        if (!(await this.isAncestor(mainSource, this.mainBranch))) continue;
        candidates.push({ sha, mainSource, paths });
      }
    }
    this.deployCandidates = candidates;
    return candidates;
  }

  /**
   * The newest deploy that wrote this file exactly as the `main` commit it
   * carried has it, and that is newer than the path's accepted version.
   */
  private async findVerifiedDeploy(
    file: string,
    entry?: BaselineEntry,
  ): Promise<MergeBase | null> {
    for (const deploy of await this.getDeployCandidates()) {
      if (!deployCovers(deploy.paths, file)) continue;
      if (entry) {
        // Newest first: once a deploy is not newer than the accepted
        // version, no older one is either.
        if (deploy.sha === entry.source) return null;
        if (!(await this.isAncestor(entry.source, deploy.sha))) return null;
      }
      const deployed = await this.blobOf(deploy.sha, file);
      if (
        !deployed ||
        deployed !== (await this.blobOf(deploy.mainSource, file))
      ) {
        if (this.verbose) {
          await this.logInfo(
            `Deploy ${short(
              deploy.sha,
            )} lists ${file}, but its copy differs from "${
              this.mainBranch
            }" ${short(deploy.mainSource)}: not used as a base.`,
          );
        }
        continue;
      }
      const { content } = await this.getFileContentFromCommit(
        file,
        deploy.sha,
        false,
      );
      return {
        exists: true,
        content,
        label: `the verified deploy ${short(deploy.sha)} (${
          this.mainBranch
        } ${short(deploy.mainSource)})`,
      };
    }
    return null;
  }

  /**
   * Remember that `main` has now processed live's current version of a file.
   * Only repositories with a baseline record anything.
   */
  private async recordAcceptance(
    file: string,
    liveExists: boolean,
    liveContent: any,
  ): Promise<void> {
    if (!this.baselineIndex || !this.lastSourceCommit) return;
    const entry = this.baselineIndex.paths[file];
    if (entry) {
      if (entry.state === 'absent' && !liveExists) return;
      if (
        entry.state === 'accepted' &&
        liveExists &&
        sameJson(await this.readBaselineContent(file), liveContent)
      ) {
        return;
      }
    }
    this.baselineUpdates.set(file, {
      entry: {
        source: this.lastSourceCommit,
        state: liveExists ? 'accepted' : 'absent',
      },
      content: liveExists ? liveContent : null,
    });
  }

  /** Write the run's baseline updates and stage them. */
  private async writeBaselineUpdates(): Promise<string[]> {
    if (!this.baselineIndex || this.baselineUpdates.size === 0) return [];

    const index: BaselineIndex = {
      version: this.baselineIndex.version,
      paths: { ...this.baselineIndex.paths },
    };
    for (const [file, { entry, content }] of this.baselineUpdates) {
      index.paths[file] = entry;
      this.writeBaselineContent(
        file,
        entry.state === 'accepted' ? content : null,
      );
    }
    this.writeBaselineFile(BASELINE_INDEX, serializeBaselineIndex(index));
    await this.git.raw(['add', '--all', '--', BASELINE_DIR]);
    this.baselineIndex = index;
    return [...this.baselineUpdates.keys()].sort();
  }

  private writeBaselineContent(file: string, content: any | null): void {
    const location = baselineContentPath(file);
    if (content === null) {
      fs.rmSync(path.resolve(this.gitRoot, location), { force: true });
      return;
    }
    this.writeBaselineFile(location, canonicalJson(content));
  }

  private writeBaselineFile(location: string, text: string): void {
    const target = path.resolve(this.gitRoot, location);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, text);
  }

  /**
   * Seed the merge baseline. Without decisions, only report the differences
   * between `main` and live-mirror. With reviewed decisions, apply the "take"
   * decisions to `main`, record live's current content as accepted for every
   * path, and stage both (committing too when createCommit is on).
   */
  async seed(options: SeedOptions = {}): Promise<SeedResult> {
    this.resetRunState('seed');
    const status = await this.git.status();
    if (status.files.length > 0) {
      const error = new Error(
        'You have uncommitted changes. Please commit them first.',
      );
      await this.logError(error);
      return {
        applied: false,
        report: '',
        differences: [],
        hasErrors: true,
        error,
      };
    }

    let report = '';
    let differences: SeedDifference[] = [];
    try {
      await this.pullLiveMirrorBranch();
      this.lastSourceCommit = (
        await this.git.revparse([this.liveMirrorBranch])
      ).trim();
      const { valid: allJsons } = await this.getAllJsons();
      await this.git.checkout(this.mainBranch);
      await this.checkCurrentBranch();
      const mainCommit = (await this.git.revparse([this.mainBranch])).trim();

      const files: Array<{
        file: string;
        main: { exists: boolean; content: any };
        live: { exists: boolean; content: any };
      }> = [];
      for (const file of allJsons) {
        const main = await this.getFileContentFromCommit(
          file,
          this.mainBranch,
          false,
        );
        const live = await this.getFileContentFromCommit(
          file,
          this.liveRef(),
          false,
        );
        files.push({ file, main, live });
        differences.push(...diffFile(file, main, live));
      }
      report = formatSeedReport(differences, {
        mainCommit,
        liveCommit: this.lastSourceCommit,
      });
      await this.logInfo(report);

      let decisions = options.decisions || null;
      if (!decisions && options.decisionsFile) {
        decisions = parseSeedDecisions(
          fs.readFileSync(options.decisionsFile, 'utf8'),
        );
      }
      if (!decisions) {
        this.lastMergedFiles = [];
        return {
          applied: false,
          report,
          differences,
          mergedFiles: [],
          hasConflict: false,
          hasErrors: false,
        };
      }

      const resolved = resolveSeedDecisions(
        differences,
        decisions,
        this.lastSourceCommit,
      );

      // Apply what the review takes from live.
      const mergedFiles: string[] = [];
      for (const { file, main } of files) {
        const takes = resolved.filter(
          (r) => r.file === file && r.decision === 'take',
        );
        if (takes.length === 0) continue;
        const result = applyTakes(main, takes);
        if (result.exists) {
          await this.saveAndCommitJsonFile(file, result.content);
          mergedFiles.push(file);
        }
      }

      // Record live's current content as accepted for every path.
      fs.rmSync(path.resolve(this.gitRoot, BASELINE_DIR), {
        recursive: true,
        force: true,
      });
      const index = emptyIndex();
      for (const { file, live } of files) {
        index.paths[file] = {
          source: this.lastSourceCommit,
          state: live.exists ? 'accepted' : 'absent',
        };
        if (live.exists) this.writeBaselineContent(file, live.content);
      }
      this.writeBaselineFile(BASELINE_INDEX, serializeBaselineIndex(index));
      await this.git.raw(['add', '--all', '--', BASELINE_DIR]);
      this.baselineIndex = index;
      this.lastBaselinePaths = Object.keys(index.paths).sort();
      this.seedSummary = this.describeSeed(resolved, index);

      const staged = await this.getStagedFiles();
      this.lastMergedFiles = staged;
      let hasCommitted = false;
      if (this.createCommit) {
        if (this.checkJsonValidity && !(await this.validateJson(allJsons))) {
          const error = new Error(
            'There are errors in the JSON files. Please fix them first.',
          );
          await this.logError(error);
          return {
            applied: true,
            report,
            differences,
            mergedFiles,
            hasErrors: true,
            error,
          };
        }
        hasCommitted = await this.maybeCreateCommit(staged);
      }

      return {
        applied: true,
        report,
        differences,
        mergedFiles,
        hasCommitted,
        hasConflict: false,
        hasErrors: false,
        baselinePaths: this.lastBaselinePaths,
      };
    } catch (error) {
      if (error instanceof SeedError || error instanceof BaselineError) {
        await this.logError(error.message);
        return { applied: false, report, differences, hasErrors: true, error };
      }
      throw error;
    }
  }

  /** The commit message of a seed. */
  private describeSeed(
    resolved: ResolvedSeedDecision[],
    index: BaselineIndex,
  ): string {
    const taken = resolved.filter((r) => r.decision === 'take');
    const kept = resolved.length - taken.length;
    const lines = [
      `[AUTOMATED] Seed the merge baseline from \`${
        this.liveMirrorBranch
      }\` (${short(this.lastSourceCommit)})`,
      '',
      `Recorded ${this.liveMirrorBranch} ${
        this.lastSourceCommit
      } as the accepted version of ${Object.keys(index.paths).length} path(s).`,
      `Reviewed ${resolved.length} difference(s): took ${taken.length} from ${this.liveMirrorBranch}, kept ${kept} from ${this.mainBranch}.`,
    ];
    if (taken.length > 0) {
      lines.push('', `Taken from ${this.liveMirrorBranch}:`);
      const limit = 200;
      for (const t of taken.slice(0, limit)) {
        lines.push(`- ${t.file}: ${t.pointer || '(whole file)'}`);
      }
      if (taken.length > limit) {
        lines.push(`- and ${taken.length - limit} more (see the run log)`);
      }
    }
    return lines.join('\n');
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
        return true;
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
    const selected = new Set(paths.map(canonical));
    const errors = issues.filter(
      (issue) =>
        issue.severity === 'error' &&
        issue.filePath.endsWith('.json') &&
        selected.has(canonical(issue.filePath)),
    );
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

  /**
   * Create a commit for the files merged in the previous `run()` call.
   * Useful when `createCommit` was set to `false` and you want to perform
   * additional steps before committing.
   */
  async commit(): Promise<boolean> {
    if (!Array.isArray(this.lastMergedFiles)) {
      throw new Error(
        'No merged files found. Please run the merger first (via `run()`).',
      );
    }

    const message = await this.buildCommitMessage(this.lastMergedFiles);
    await this.logSuccess('Committing the changes');
    await this.git.commit(message);
    return true;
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

  /** Describe the conflicts the preferred side settled, for the commit. */
  private describeResolutions(files: string[]): string {
    const lines: string[] = [];
    for (const [file, resolutions] of this.resolvedConflicts) {
      if (!files.includes(file)) continue;
      for (const r of resolutions) {
        const side =
          r.taken === 'theirs' ? this.liveMirrorBranch : this.mainBranch;
        const kind =
          r.kind === 'both-changed'
            ? 'both sides changed it'
            : 'changed on one side, deleted on the other';
        lines.push(`- ${file}: ${r.path} (${kind}; kept ${side}'s)`);
      }
    }
    if (lines.length === 0) return '';

    const limit = 200;
    const shown = lines.slice(0, limit);
    if (lines.length > limit) {
      shown.push(`- and ${lines.length - limit} more (see the run log)`);
    }
    return `Conflicts settled by "preferred: ${this.preferred}":\n${shown.join(
      '\n',
    )}`;
  }

  /** Describe the paths whose accepted live version the run recorded. */
  private describeBaselineUpdates(): string {
    if (this.lastBaselinePaths.length === 0) return '';
    const limit = 50;
    const shown = this.lastBaselinePaths.slice(0, limit);
    const more =
      this.lastBaselinePaths.length > limit
        ? `, and ${this.lastBaselinePaths.length - limit} more`
        : '';
    return `Merge baseline: recorded ${this.liveMirrorBranch} ${short(
      this.lastSourceCommit,
    )} as accepted for ${shown.join(', ')}${more}.`;
  }

  private async buildCommitMessage(stagedFiles: string[]): Promise<string> {
    // The baseline store is bookkeeping: list theme files only.
    const themeFiles = stagedFiles.filter((file) => !isBaselinePath(file));
    let message: string;
    if (this.lastOperation === 'seed' && this.seedSummary) {
      message = this.seedSummary;
    } else {
      message = this.commitMessage
        .replace('#liveMirror#', this.liveMirrorBranch)
        .replace(
          '#files#',
          themeFiles.length > 0 ? themeFiles.join(', ') : 'merge baseline only',
        );
      const sections = [
        this.describeRestoredLocaleKeys(themeFiles),
        this.describeResolutions(themeFiles),
        this.describeBaselineUpdates(),
      ].filter(Boolean);
      if (sections.length > 0) {
        message = `${message.trimEnd()}\n\n${sections.join('\n\n')}`;
      }
    }

    if (!this.lastSourceCommit) return message;

    // Every sync names the live-mirror commit it merged, with or without
    // editor attribution.
    const attribution =
      themeFiles.length > 0
        ? await this.readShopifyAttribution(themeFiles)
        : null;
    if (attribution) message = `${message.trimEnd()}\n\n${attribution}`;
    return `${message.trimEnd()}\n\nShopify-Source-Commit: ${
      this.lastSourceCommit
    }`;
  }

  /**
   * The Shopify editors of the live-mirror commits merged since the previous
   * sync, as "Committed from shop" / "Theme edited by" lines, or null.
   */
  private async readShopifyAttribution(
    mergedFiles: string[],
  ): Promise<string | null> {
    if (!this.lastSourceCommit) return null;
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
          return null;
        }
        if (!(await this.isAncestor(marker[1], this.lastSourceCommit))) {
          await this.logWarning(
            'Shopify source commit is no longer reachable; omitting attribution.',
          );
          return null;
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
        // Shopify has written both forms.
        const editor = body
          .match(/^(?:Theme last edited by|Changed by): ([^\r\n]+)\r?$/m)?.[1]
          .trim();
        if (!shop || !editor) continue;
        if (!editorsByShop.has(shop)) editorsByShop.set(shop, new Set());
        editorsByShop.get(shop)!.add(editor);
      }

      if (editorsByShop.size === 0) return null;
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
      return null;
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
