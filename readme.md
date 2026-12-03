# JSON Merger and formatter for Shopify

## JSON Merger

The library handles merging JSON objects and arrays.

```bash
npm install --save @smartimpact-it/json-merge-shopify
```

```javascript
import { Merger } from '@smartimpact-it/json-merge-shopify';
const merger = new Merger({
  ancestor,
  ours,
  theirs,
  preferred,
  filename,
});
const merged = merger.merge();
```

## JSON formatter

This formats JSON files to be Shopify compatible.

```javascript
import { formatJson } from '@smartimpact-it/json-merge-shopify';
const formatted = formatJson(json);
```

## Git Branch Merger

This `GitMerger` functionality is intended to workaround Shopify's limitations for the Git integration.

To use it, you will need 2 or 3 branches:

- `main` branch: this is the branch that you will be merging into
- `live-mirror` branch: this is the branch that you will be merging from; this branch needs to be connected to Shopify (i.e. the `live` branch). We never write to this branch, we only read from it. Only Shopify should be writing to this branch.
- `production` branch (optional): this is the branch that you be deploying from. It will not be connected directly to Shopify's git integration, but with a Github Action you can deploy this branch to Shopify.

To use it, import the `GitMerger` class. It has the following options:

- `gitRoot`: the root of the git repository
- `createCommit`: whether or not to create a commit with the changes
- `mainBranch`: the name of the main branch (default: `main`)
- `liveMirrorBranch`: the name of the live mirror branch (default: `live-mirror`)
- `productionBranch`: the name of the production branch (default: `production`)
- `commitMessage`: the commit message to use (default: `[AUTOMATED] Update JSON files from ``#liveMirror#`` branch: #files#`). When Shopify commit messages provide a shop and editor, the merger appends attribution to the body; every sync commit ends with a `Shopify-Source-Commit` footer for subsequent runs.
- `preferred`: the preferred strategy for the merger (default: `theirs`)
- `jsonPaths`: the paths to the JSON files to merge (default: `['templates/**/*.json', 'locales/*.json', 'config/*.json', 'sections/**/*.json']`)
- `exitIfNoExistingDeployment` (default: `true`): whether or not to exit if there is no commit on the `production` branch
- `checkJsonValidity` (default: `true`): whether or not to check the validity of the JSON files using `shopify theme check`
- `allowLocaleDeletionsFromLive` (default: `false`): whether the `live-mirror` branch may delete translation keys from `locales/*.json`. See [Locale safety net](#locale-safety-net).
- `requireBaseline` (default: `false`): strict mode. Stop, and publish nothing, when the live-mirror baseline is missing or a path that needs a merge base has no entry. See [Merge base: the live-mirror baseline](#merge-base-the-live-mirror-baseline).
- `liveDeployCommitPattern` (default: `'^Sync from production'`): a JavaScript regular expression (source string, no flags) that the full message of a deploy commit on `live-mirror` must match to be used as a merge base. Such a commit must also carry provenance trailers. `''` or `null`: any commit with the trailers.

### Merge base: the live-mirror baseline

The merge base of a path is the last version of the live theme that `main` accepted for that path. Before 1.1.0 the
base was the newest of the last sync commit on `main` and the last deploy. A sync commit already contains `main`'s
undeployed work, so the next sync saw that work as deleted or edited on live and reverted it.

From 1.1.0 the accepted versions are stored in the theme repository, under `.github/live-mirror-baseline/`:

- `index.json` maps each theme path to `{ "source": "<live-mirror sha>", "state": "accepted" | "absent" }`;
- `<path>` holds the accepted live content (data only, two-space indentation, key order kept).

The folder is never merged as theme JSON. Exclude it from Prettier and lint runs (`.prettierignore`), and keep it out
of theme deploys (Shopify ignores `.github/`).

**Base selection**, per path (logged for every path, and returned as `baseSources`):

1. the `ancestorIdentifier` hook, when set;
2. the newest **deploy** on `live-mirror` that changed the path after the baseline entry's source (by ancestry, not
   date), when it is **verified**;
3. the accepted content the baseline holds;
4. no accepted version (no entry, or `absent`): the newest verified deploy that wrote the path.

When none applies, or when the newest deploy after the accepted version **cannot be verified** (no trailers, a file
transformed at deploy time, a path not listed), the base is unknown: strict mode stops, and otherwise the 1.0.x base
is used for that path, with a warning. A deploy is a commit whose message matches `liveDeployCommitPattern`, so a
repository whose deploys do not yet write the trailers below falls back to the 1.0.x base after each deploy (or stops,
in strict mode) instead of silently using a stale baseline. Deploys that do not go through `live-mirror` commits (for
example `shopify theme push` from CI) look like merchant edits and cannot be detected: do not seed such a repository
until its deploys write provenance.

A deploy commit is verified for a path when its message matches `liveDeployCommitPattern`, and its last paragraph
holds both trailers below, and the commit named by `Main-Source-Commit` is an ancestor of `main` whose blob for the
path equals the deploy's blob (byte for byte, so files transformed at deploy time are not used).

```
Sync from production: Merge pull request #42

Main-Source-Commit: <full sha of the main commit deployed>
Deployed-Paths: templates/index.json, locales/en.default.json
Deployed-Paths: sections/
```

`Deployed-Paths` may repeat; values are separated by commas or spaces, may continue on lines starting with a space,
and an entry ending in `/` covers a folder.

**Acceptance.** A run updates the entry of a path whenever live's content differs from the stored one (deploys
included), or the path had no accepted version, even if `main`'s file does not change: the run then makes a
baseline-only commit. Paths without a live change keep their entry and source. An identical rerun writes nothing. The baseline is written and staged together with the merged
JSON, and only when the whole merge succeeded: a conflict or a baseline problem publishes neither. A file on `live`
that exists but does not parse stops the run instead of counting as absent.

Without `.github/live-mirror-baseline/index.json` on `main` (and with `requireBaseline` off), nothing changes:
the 1.0.x base is used and no baseline is written. Create the baseline with the seed command.

**Commit guard.** With a baseline, `commit()` refuses to commit when `main` moved since `run()` started, or when the
run did not complete. `run()` returns `mainHead`, the commit it started from, so a caller can also check the remote
before pushing.

### Seeding the baseline

Seeding is an audited, one-time step per repository (`npx json-merge-shopify seed`, or `planSeed()` /
`applySeed()`). It lists every semantic difference between `main` and live, file by file and key by key, with both
values. A person decides each one: `keep` (main's work) or `take` (live's change). The seed then applies the `take`
decisions to `main`, records the baseline as live's current content for every path, writes the decisions to
`seed.json` in the baseline folder, and commits everything in one commit.

```bash
npx json-merge-shopify seed --plan seed-decisions.json   # report + decisions file to review
npx json-merge-shopify seed --decisions seed-decisions.json
npx json-merge-shopify seed --interactive                # decide in the terminal
```

Common flags: `--config <file>`, `--git-root <dir>`, `--main-branch <name>`, `--live-mirror-branch <name>`,
`--json-paths <glob,glob>`, `--local` (use the local `live-mirror` branch), `--no-commit` (stage only); they win over a
config file. Every difference needs a decision. A decision written against other values (live or `main` moved) is
refused, and so are decisions that would leave an `order` / `block_order` ID without its section or block. The seed
needs a clean work tree: keep the decisions file outside the repository, or commit it first.

### Commit message

Besides the configured title (`#files#` lists theme files only, or `baseline only (...)` for a baseline-only commit),
the body lists the translation keys kept by the locale safety net, the keys changed on both sides and which side
`preferred` kept, edit/delete outcomes, the paths whose baseline advanced, Shopify attribution, and always the
`Shopify-Source-Commit: <live-mirror sha>` trailer.

### Locale safety net

Shopify never needs to delete a translation key from a storefront locale file, but a merge can drop one: when the
merge base already contains a key that `main` added and the theme has not deployed yet, the key looks deleted on
`live-mirror`. A missing key then fails Theme Check (`TranslationKeyExists`) wherever the theme uses it.

So, by default, after merging each `locales/*.json` file the merger puts back every key `main` has that the merge
result dropped, recursively. It is a final pass over the merge result, independent of the merge base:

- `live-mirror` can still add keys and change values;
- `main` can still delete keys;
- templates, sections and `config` files are not affected: a merchant can still delete a section or a block.

The keys put back are listed in the log, in the commit message body and in the `restoredLocaleKeys` field of the
`run()` result. Set `allowLocaleDeletionsFromLive: true` to accept deletions from `live-mirror` instead.

Limits: a key `main` deleted but has not deployed yet can still come back from `live-mirror`, because additions
from `live-mirror` are allowed. The safety net does not stop value changes either; a correct merge base does.

When a merged Shopify commit contains `Committed from shop:` and an editor line (`Changed by:`, or the older `Theme last edited by:`), the automated commit keeps its configured title and appends `Committed from shop: <shop>` and `Theme edited by: <editors>` to the body. Editors are deduplicated per shop. A `Shopify-Source-Commit` footer, written on every sync commit, records the source branch position so later runs only consider new Shopify commits. The first run uses the time of the most recent `[AUTOMATED]` commit as a best-effort boundary.

```javascript title="path/to/json-merger.js"
const { GitMerger } = require('@smartimpact-it/json-merge-shopify');
const path = require('path');
const gitRoot = path.resolve(__dirname, '../../../'); // The root of the git repository

(async () => {
  const createCommit =
    process.argv.includes('--commit') || process.env.COMMIT_CHANGES == 'true';

  // Initialize the merger
  const merger = new GitMerger({
    gitRoot,
    createCommit,
  });

  // Run the merge
  await merger.run();
})();
```

### Config file

You can also use a config file to specify the options. The config file can be a JSON file (`shopify-git-merger.config.json`) or a JS file (`shopify-git-merger.config.js`) that exports an object with the options.

Then pass the path to the config file to the `GitMerger` constructor.

```javascript
import { GitMerger } from '@smartimpact-it/json-merge-shopify';
const gitRoot = path.resolve(__dirname, '../../../'); // The root of the git repository
const merger = new GitMerger('shopify-git-merger.config.json', {
  gitRoot,
});
```

Or you can pass `null` as the first argument and the `GitMerger` will look for the config file in the root of the git repository.

```javascript
import { GitMerger } from '@smartimpact-it/json-merge-shopify';
const gitRoot = path.resolve(__dirname, '../../../'); // The root of the git repository
const merger = new GitMerger(null, {
  gitRoot,
});
```

### Github Workflows

You will need 2 workflows:

- on the `live-mirror` branch - to check if JSON files have been modified by Shopify and then trigger the second workflow
- on the `main` branch - to merge the JSON changes from the `live-mirror` branch

```yaml title=".github/workflows/check-json-changes.yml"
name: Check modified JSON files

concurrency:
  group: live-mirror
  cancel-in-progress: false

on:
  push:
    branches:
      - live-mirror
  workflow_dispatch:

env:
  NODE_VERSION: 18
  NPM_VERSION: 9

jobs:
  check-json:
    name: Check if JSON files have been modified
    runs-on: ubuntu-latest
    if: contains(toJSON(github.event.head_commit.message), 'Update from Shopify')
    steps:
      - uses: actions/checkout@v3
        with:
          fetch-depth: 2 # Needed to get the previous commits

      - name: Get changed files
        id: changed-files
        uses: tj-actions/changed-files@v35.9.2
        with:
          files: |
            templates/**/*.json
            sections/**/*.json
            locales/**/*.json
            config/*.json

      - name: Trigger merge if necessary
        if: steps.changed-files.outputs.any_changed == 'true'
        uses: actions/github-script@v6
        with:
          script: |
            # Check if there is any production deployment
            # Remove this if you don't want to check for a production deployment
            const lastRun = await github.rest.actions.listWorkflowRuns({
              owner: context.repo.owner,
              repo: context.repo.repo,
              workflow_id: 'production.yml',
              branch: 'production',
              status: 'success',
              per_page: 1,
            });
            if (lastRun.data.total_count === 0) {
              console.log('No successful production runs found');
              return;
            }

            # Trigger the merge workflow
            await github.rest.actions.createWorkflowDispatch({
              owner: context.repo.owner,
              repo: context.repo.repo,
              workflow_id: 'merge-live-mirror-json.yml',
              ref: 'main',
              inputs: {
                merge: 'true',
              },
            });
```

```yaml title=".github/workflows/merge-json-changes.yml"
name: Merge JSON files

concurrency:
  group: main
  cancel-in-progress: true

on:
  workflow_dispatch:

env:
  NODE_VERSION: 18
  NPM_VERSION: 9
  COMMIT_CHANGES: true

jobs:
  merge-json:
    name: Merge JSON files
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v3
        with:
          fetch-depth: 0

      - uses: actions/setup-node@v3
        with:
          node-version: 18

      - uses: ruby/setup-ruby@v1
        with:
          ruby-version: 3.3
          bundler: 'latest'

      - name: Get npm cache directory
        id: npm-cache-dir
        shell: bash
        run: echo "dir=$(npm config get cache)" >> $GITHUB_OUTPUT

      - name: Load NPM packages from cache
        id: npm-cache
        uses: actions/cache@v3
        with:
          path: |
            ${{ steps.npm-cache-dir.outputs.dir }}
            **/node_modules
          key: ${{ runner.os }}-node-${{ env.NODE_VERSION }}-${{ hashFiles('**/package-lock.json') }}
          restore-keys: |
            ${{ runner.os }}-node-${{ env.NODE_VERSION }}-
            ${{ runner.os }}-node-

      - name: Upgrade NPM to the correct version
        shell: bash
        env:
          NPM_VERSION: ${{ env.NPM_VERSION }}
        run: npm i -g npm@$NPM_VERSION

      - name: Install Shopify CLI
        run: npm install -g @shopify/cli @shopify/theme

      - name: Install node modules
        if: steps.npm-cache.outputs.cache-hit != 'true'
        run: npm install

      - name: Run the merge process
        uses: mathiasvr/command-output@v2.0.0
        id: merge-json
        env:
          COMMIT_CHANGES: ${{ env.COMMIT_CHANGES }}
        with:
          run: |
            git config user.name github-actions
            git config user.email github-actions@github.com
            git status
            node path/to/json-merger.js --commit
            git status

      - name: Push the changes, if there are any
        if: success()
        run: |
          git status | grep 'Your branch is ahead' && git push && echo 'Pushed changes' || echo "No changes to push"
```

### Github Action

You can also use the [`siit-dev/merge-json-shopify-branches` pre-built Github Action](https://github.com/siit-dev/merge-json-shopify-branches).

## Shopify CLI compatibility

Version 1.0.42 accepts the complete legacy (CLI 3.94.3/4.9.5) and flat
(CLI 5.0.1) Theme Check JSON reports. Matching JSON-file errors block merging;
unrelated theme issues retain the existing policy. Malformed reports and tool
failures throw instead of being treated as successful validation. No CLI is
installed automatically.
