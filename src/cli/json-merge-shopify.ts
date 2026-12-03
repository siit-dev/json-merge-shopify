#!/usr/bin/env node
/**
 * json-merge-shopify seed: record the live-mirror baseline after a person has
 * decided every difference between `main` and the live theme.
 *
 *   json-merge-shopify seed                      print the differences
 *   json-merge-shopify seed --plan <file>        also write a decisions file
 *                                                (every decision null) to review
 *   json-merge-shopify seed --decisions <file>   apply a reviewed decisions file
 *   json-merge-shopify seed --interactive        decide in the terminal
 *
 * Options: --config <file>, --git-root <dir>, --main-branch <name>,
 * --live-mirror-branch <name>, --json-paths <glob,glob>, --local (use the
 * local live-mirror branch, do not fetch), --no-commit (stage only),
 * --write-decisions <file> (with --interactive: keep the decisions).
 */
import * as fs from 'fs';
import * as path from 'path';
import * as readline from 'readline';
import { GitMerger, GitMergerOptions } from '../git-integration/GitMerger';
import {
  SeedDecision,
  SeedDecisionsFile,
  SeedPlan,
  formatSeedPlan,
  preview,
  seedDecisionsTemplate,
} from '../git-integration/seed';

interface CliArguments {
  command: string | null;
  flags: Record<string, string | true>;
}

const VALUE_FLAGS = new Set([
  'config',
  'git-root',
  'main-branch',
  'live-mirror-branch',
  'json-paths',
  'plan',
  'decisions',
  'write-decisions',
]);

export function parseArguments(argv: string[]): CliArguments {
  const flags: Record<string, string | true> = {};
  let command: string | null = null;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith('--')) {
      if (command) throw new Error(`Unexpected argument: ${arg}`);
      command = arg;
      continue;
    }
    const [name, inline] = arg.slice(2).split(/=(.*)/s, 2);
    if (VALUE_FLAGS.has(name)) {
      const value = inline ?? argv[++i];
      if (value === undefined) throw new Error(`--${name} needs a value`);
      flags[name] = value;
    } else if (
      ['interactive', 'local', 'no-commit', 'verbose', 'help'].includes(name)
    ) {
      flags[name] = true;
    } else {
      throw new Error(`Unknown option: --${name}`);
    }
  }
  return { command, flags };
}

const usage = `Usage: json-merge-shopify seed [--plan <file> | --decisions <file> | --interactive]
  [--config <file>] [--git-root <dir>] [--main-branch <name>]
  [--live-mirror-branch <name>] [--json-paths <glob,glob>] [--local]
  [--no-commit] [--write-decisions <file>]`;

function createMerger(flags: CliArguments['flags']): GitMerger {
  const gitRoot = path.resolve(String(flags['git-root'] || process.cwd()));
  const overrides: Partial<GitMergerOptions> = {
    gitRoot,
    createCommit: !flags['no-commit'],
    verbose: !!flags.verbose,
  };
  if (flags['main-branch']) overrides.mainBranch = String(flags['main-branch']);
  if (flags['live-mirror-branch'])
    overrides.liveMirrorBranch = String(flags['live-mirror-branch']);
  if (flags['json-paths'])
    overrides.jsonPaths = String(flags['json-paths']).split(',');
  if (flags.local) overrides.runLocallyOnly = true;

  const merger = flags.config
    ? new GitMerger(String(flags.config), overrides)
    : new GitMerger(null, overrides);

  // A config file takes precedence over constructor overrides, so apply the
  // command line again: flags win over the config file.
  if (flags['git-root'] && path.resolve(merger.gitRoot) !== gitRoot) {
    throw new Error(
      `--git-root ${gitRoot} conflicts with gitRoot ${merger.gitRoot} in the config file.`,
    );
  }
  merger.createCommit = !flags['no-commit'];
  if (flags.verbose) merger.verbose = true;
  if (overrides.mainBranch) merger.mainBranch = overrides.mainBranch;
  if (overrides.liveMirrorBranch)
    merger.liveMirrorBranch = overrides.liveMirrorBranch;
  if (overrides.jsonPaths) merger.jsonPaths = overrides.jsonPaths;
  if (flags.local) merger.runLocallyOnly = true;
  return merger;
}

const ask = (rl: readline.Interface, question: string): Promise<string> =>
  new Promise((resolve) => rl.question(question, resolve));

async function decideInteractively(plan: SeedPlan): Promise<SeedDecisionsFile> {
  if (!process.stdin.isTTY) {
    throw new Error(
      '--interactive needs a terminal; use --plan and --decisions instead.',
    );
  }
  const decisions = seedDecisionsTemplate(plan);
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
  });
  try {
    const fileChoice = new Map<string, SeedDecision>();
    for (let i = 0; i < plan.differences.length; i++) {
      const d = plan.differences[i];
      const preset = fileChoice.get(d.file);
      if (preset) {
        decisions.decisions[i].decision = preset;
        continue;
      }
      console.log(
        `\n[${i + 1}/${plan.differences.length}] ${d.file}: ${d.keyPath} (${
          d.change
        })`,
      );
      console.log(`  main: ${preview(d.main, 400)}`);
      console.log(`  live: ${preview(d.live, 400)}`);
      for (;;) {
        const answer = (
          await ask(
            rl,
            '  k = keep main, t = take live, K / T = same for the rest of this file, q = quit: ',
          )
        ).trim();
        if (answer === 'q') throw new Error('Seed cancelled; nothing changed.');
        const decision: SeedDecision | null =
          answer.toLowerCase() === 'k'
            ? 'keep'
            : answer.toLowerCase() === 't'
            ? 'take'
            : null;
        if (!decision) continue;
        decisions.decisions[i].decision = decision;
        if (answer === 'K' || answer === 'T') fileChoice.set(d.file, decision);
        break;
      }
    }
  } finally {
    rl.close();
  }
  return decisions;
}

export async function main(argv: string[]): Promise<number> {
  const { command, flags } = parseArguments(argv);
  if (flags.help || command !== 'seed') {
    console.log(usage);
    return flags.help ? 0 : 1;
  }

  const merger = createMerger(flags);

  if (flags.decisions) {
    const decisions = JSON.parse(
      fs.readFileSync(String(flags.decisions), 'utf8'),
    ) as SeedDecisionsFile;
    const result = await merger.applySeed(decisions);
    console.log(
      `${result.hasCommitted ? 'Committed' : 'Staged'} the seed: ${
        result.taken.length
      } change(s) taken from live, ${result.kept.length} kept from main, ${
        result.changedFiles.length
      } file(s) changed.`,
    );
    return 0;
  }

  const plan = await merger.planSeed();
  console.log(formatSeedPlan(plan));

  if (flags.plan) {
    fs.writeFileSync(
      String(flags.plan),
      JSON.stringify(seedDecisionsTemplate(plan), null, 2) + '\n',
    );
    console.log(
      `\nWrote ${flags.plan}. Set every "decision" to "keep" (main's work) or "take" (live's change), have it reviewed, then run: json-merge-shopify seed --decisions ${flags.plan}\n` +
        'The seed needs a clean work tree: keep the decisions file outside the repository, or commit it first.',
    );
    return 0;
  }

  if (flags.interactive) {
    const decisions = await decideInteractively(plan);
    if (flags['write-decisions']) {
      fs.writeFileSync(
        String(flags['write-decisions']),
        JSON.stringify(decisions, null, 2) + '\n',
      );
    }
    const result = await merger.applySeed(decisions);
    console.log(
      `${result.hasCommitted ? 'Committed' : 'Staged'} the seed: ${
        result.taken.length
      } taken, ${result.kept.length} kept.`,
    );
    return 0;
  }

  console.log(
    '\nNothing changed. Use --plan <file> to write a decisions file, or --interactive.',
  );
  return 0;
}

if (require.main === module) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (error) => {
      console.error(error instanceof Error ? error.message : error);
      process.exit(1);
    },
  );
}
