import { TestRepo, localOptions } from './test-repo';

// Kept free of imports from `src/` so the regression tests also run against
// older library versions (which ignore the baseline).
export const BASELINE = '.github/live-mirror-baseline';

/**
 * Commit a baseline on `main` that accepts live's current content (at
 * `liveRef`) for the given paths, as the seed command would.
 */
export function commitBaseline(
  repo: TestRepo,
  files: string[],
  liveRef = 'live-mirror',
): string {
  const source = repo.head(liveRef);
  const paths: Record<string, { source: string; state: string }> = {};
  const contents: Record<string, string> = {};
  for (const file of [...files].sort()) {
    if (repo.exists(file, liveRef)) {
      paths[file] = { source, state: 'accepted' };
      contents[`${BASELINE}/${file}`] =
        JSON.stringify(repo.read(file, liveRef), null, 2) + '\n';
    } else {
      paths[file] = { source, state: 'absent' };
    }
  }
  return repo.commit(
    'main',
    {
      [`${BASELINE}/index.json`]:
        JSON.stringify({ version: 1, paths }, null, 2) + '\n',
      ...contents,
    },
    'Record the merge baseline',
  );
}

/** Options for an end-to-end run in `repo`, untyped on purpose (see above). */
export const runOptions = (repo: TestRepo, extra: any = {}): any => ({
  ...localOptions,
  gitRoot: repo.root,
  ...extra,
});

export const page = (settings: Record<string, any>, extra: any = {}) => ({
  sections: { main: { type: 'main-page', settings }, ...extra },
  order: ['main', ...Object.keys(extra)],
});
