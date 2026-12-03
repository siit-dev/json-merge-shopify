/**
 * The live-mirror baseline: for each theme JSON path, the last version of the
 * live theme that `main` accepted. It is the merge base of the next sync.
 *
 * Layout, inside the theme repository:
 *
 *     .github/live-mirror-baseline/index.json   path -> { source, state }
 *     .github/live-mirror-baseline/<path>       accepted live content
 *
 * `source` is the live-mirror commit the accepted content was read from.
 * `state` is `accepted` (the content file holds live's version) or `absent`
 * (`main` accepted that the path does not exist on live).
 *
 * Content is stored, not blob ids, because blob ids do not survive a
 * recreated live-mirror branch.
 */

export const BASELINE_DIR = '.github/live-mirror-baseline';
export const BASELINE_INDEX = `${BASELINE_DIR}/index.json`;
export const BASELINE_SEED_RECORD = `${BASELINE_DIR}/seed.json`;
export const BASELINE_VERSION = 1;

export type BaselineState = 'accepted' | 'absent';

export interface BaselineEntry {
  source: string;
  state: BaselineState;
}

export interface BaselineIndex {
  version: typeof BASELINE_VERSION;
  paths: Record<string, BaselineEntry>;
}

/** The baseline is missing, unreadable or inconsistent: stop and reconcile. */
export class BaselineError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BaselineError';
  }
}

const SHA = /^[0-9a-f]{40}([0-9a-f]{24})?$/;

/** Whether a repository path belongs to the baseline store itself. */
export const isBaselinePath = (file: string): boolean =>
  file.replace(/\\/g, '/').startsWith(`${BASELINE_DIR}/`);

/** Where the accepted content of a theme path is stored. */
export const baselineContentPath = (file: string): string =>
  `${BASELINE_DIR}/${file}`;

/**
 * The stored form of JSON content: data only (no comments), two-space
 * indentation, a final newline. Key order is kept, because the merger
 * compares values with `JSON.stringify`.
 */
export const canonicalJson = (value: any): string =>
  JSON.stringify(value, null, 2) + '\n';

/** Whether two JSON values serialize identically. */
export const sameJson = (a: any, b: any): boolean =>
  JSON.stringify(a) === JSON.stringify(b);

const isValidThemePath = (file: string): boolean =>
  file.length > 0 &&
  !file.startsWith('/') &&
  !file.includes('\\') &&
  !file
    .split('/')
    .some((part) => part === '' || part === '.' || part === '..') &&
  !isBaselinePath(file) &&
  file.endsWith('.json');

export const emptyIndex = (): BaselineIndex => ({
  version: BASELINE_VERSION,
  paths: {},
});

/** Parse and validate `index.json`. Throws `BaselineError` when corrupt. */
export function parseBaselineIndex(text: string): BaselineIndex {
  let data: any;
  try {
    data = JSON.parse(text);
  } catch (error) {
    throw new BaselineError(`${BASELINE_INDEX} is not valid JSON: ${error}`);
  }

  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new BaselineError(`${BASELINE_INDEX} must hold a JSON object.`);
  }
  if (data.version !== BASELINE_VERSION) {
    throw new BaselineError(
      `${BASELINE_INDEX} has version ${JSON.stringify(
        data.version,
      )}; this library reads version ${BASELINE_VERSION}.`,
    );
  }
  if (
    !data.paths ||
    typeof data.paths !== 'object' ||
    Array.isArray(data.paths)
  ) {
    throw new BaselineError(`${BASELINE_INDEX} must have a "paths" object.`);
  }

  const paths: Record<string, BaselineEntry> = {};
  for (const [file, entry] of Object.entries<any>(data.paths)) {
    if (!isValidThemePath(file)) {
      throw new BaselineError(
        `${BASELINE_INDEX} lists an invalid path: ${JSON.stringify(file)}.`,
      );
    }
    if (
      !entry ||
      typeof entry !== 'object' ||
      typeof entry.source !== 'string' ||
      !SHA.test(entry.source) ||
      (entry.state !== 'accepted' && entry.state !== 'absent')
    ) {
      throw new BaselineError(
        `${BASELINE_INDEX} has an invalid entry for ${file}: ${JSON.stringify(
          entry,
        )}.`,
      );
    }
    paths[file] = { source: entry.source, state: entry.state };
  }

  return { version: BASELINE_VERSION, paths };
}

/** Serialize `index.json` with sorted paths, so diffs stay small. */
export function serializeBaselineIndex(index: BaselineIndex): string {
  const paths: Record<string, BaselineEntry> = {};
  for (const file of Object.keys(index.paths).sort()) {
    const { source, state } = index.paths[file];
    paths[file] = { source, state };
  }
  return canonicalJson({ version: BASELINE_VERSION, paths });
}

/**
 * Deploy provenance, read from the trailers of a deploy commit on
 * live-mirror:
 *
 *     Main-Source-Commit: <sha of the main commit the deploy carried>
 *     Deployed-Paths: templates/index.json, locales/en.default.json
 *     Deployed-Paths: sections/
 *
 * `Deployed-Paths` may repeat; values are separated by commas or whitespace,
 * and continuation lines (starting with whitespace) are allowed. A value
 * ending in `/` covers every path below that folder.
 */
export interface DeployProvenance {
  mainSource: string | null;
  paths: string[];
}

export function parseDeployTrailers(message: string): DeployProvenance {
  const paragraphs = message
    .replace(/\r\n/g, '\n')
    .trim()
    .split(/\n\s*\n/);
  const trailerBlock = paragraphs[paragraphs.length - 1] || '';

  const trailers: Array<[string, string]> = [];
  for (const line of trailerBlock.split('\n')) {
    const match = line.match(/^([A-Za-z0-9-]+):\s*(.*)$/);
    if (match) {
      trailers.push([match[1].toLowerCase(), match[2].trim()]);
    } else if (/^\s+\S/.test(line) && trailers.length > 0) {
      trailers[trailers.length - 1][1] += ' ' + line.trim();
    }
  }

  let mainSource: string | null = null;
  const paths: string[] = [];
  for (const [key, value] of trailers) {
    if (key === 'main-source-commit' && SHA.test(value)) {
      mainSource = value;
    }
    if (key === 'deployed-paths') {
      paths.push(...value.split(/[\s,]+/).filter(Boolean));
    }
  }

  return { mainSource, paths };
}

/** Whether a `Deployed-Paths` list covers a theme path. */
export const deployCovers = (deployed: string[], file: string): boolean =>
  deployed.some((entry) =>
    entry.endsWith('/') ? file.startsWith(entry) : entry === file,
  );
