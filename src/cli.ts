#!/usr/bin/env node
import path from 'path';
import { GitMerger, GitMergerOptions } from './git-integration/GitMerger';

const usage = `Usage: json-merge-shopify seed [options]

Seed the live-mirror merge baseline (.github/live-mirror-baseline/).

Without --decisions, list the differences between main and live-mirror, path
by path and key by key, and change nothing. Review them, write a decisions
file, then run again with --decisions to apply the "take" decisions to main
and record live-mirror's current content as the accepted baseline.

Decisions file:
  {
    "liveCommit": "<the live-mirror commit you reviewed>",
    "files": {
      "templates/index.json": "keep",
      "locales/en.default.json": { "/products/facets/count": "take" }
    }
  }
"keep" keeps main's value, "take" takes live-mirror's. A file-level value
covers every difference in the file; a JSON Pointer covers every difference
at or below it. Every difference needs a decision.

Options:
  --decisions <file>  The reviewed decisions file
  --root <dir>        The theme repository (default: the current folder)
  --config <file>     A shopify-git-merger config file
  --main <branch>     The main branch (default: main)
  --live <branch>     The live-mirror branch (default: live-mirror)
  --local             Use the local live-mirror branch; do not pull it
  --commit            Commit the seed (otherwise it is only staged)
  --no-validate       Skip the Theme Check validation before committing
  -h, --help          Show this help
`;

export async function main(argv: string[]): Promise<number> {
  const [command, ...args] = argv;
  if (!command || command === '-h' || command === '--help') {
    console.log(usage);
    return command ? 0 : 1;
  }
  if (command !== 'seed') {
    console.error(`Unknown command: ${command}\n\n${usage}`);
    return 1;
  }

  const options: Partial<GitMergerOptions> = {};
  let decisionsFile: string | null = null;
  let configFile: string | null = null;
  let root = process.cwd();
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    const value = () => {
      const next = args[++i];
      if (next === undefined) throw new Error(`${arg} needs a value.`);
      return next;
    };
    switch (arg) {
      case '-h':
      case '--help':
        console.log(usage);
        return 0;
      case '--decisions':
        decisionsFile = value();
        break;
      case '--root':
        root = path.resolve(value());
        break;
      case '--config':
        configFile = value();
        break;
      case '--main':
        options.mainBranch = value();
        break;
      case '--live':
        options.liveMirrorBranch = value();
        break;
      case '--local':
        options.runLocallyOnly = true;
        break;
      case '--commit':
        options.createCommit = true;
        break;
      case '--no-validate':
        options.checkJsonValidity = false;
        break;
      default:
        console.error(`Unknown option: ${arg}\n\n${usage}`);
        return 1;
    }
  }

  options.gitRoot = root;
  if (options.createCommit === undefined) options.createCommit = false;
  const merger = new GitMerger(configFile, options);
  const result = await merger.seed({
    decisionsFile: decisionsFile ? path.resolve(decisionsFile) : null,
  });

  if (result.hasErrors) {
    console.error(result.error?.message || String(result.error));
    return 1;
  }
  if (!result.applied) {
    console.log(
      '\nNothing was changed. Review the differences above, write a decisions file and run again with --decisions.',
    );
    return 0;
  }
  console.log(
    result.hasCommitted
      ? '\nThe seed is committed.'
      : '\nThe seed is staged. Review it, then commit it (or run again with --commit).',
  );
  return 0;
}

if (require.main === module) {
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (error) => {
      console.error(error instanceof Error ? error.message : error);
      process.exitCode = 1;
    },
  );
}
