/**
 * Seeding the live-mirror baseline: a reviewed, one-time record of which
 * differences between `main` and live-mirror are `main`'s own work (keep) and
 * which are live changes `main` should take. After a seed, the baseline holds
 * live's current content for every path, and later syncs merge against it.
 *
 * Differences are listed per file, by JSON Pointer (RFC 6901). Objects are
 * compared key by key; arrays and other values are compared as a whole. A
 * file that exists on one side only is one difference at the pointer "".
 *
 * Decisions file:
 *
 *     {
 *       "liveCommit": "<the live-mirror commit the review was made against>",
 *       "files": {
 *         "templates/index.json": "keep",
 *         "locales/en.default.json": {
 *           "/products/facets/view_x_products": "keep",
 *           "/general/new_key": "take"
 *         }
 *       }
 *     }
 *
 * A file-level value covers every difference in the file. A pointer covers
 * every difference at or below it; the longest matching pointer wins. Every
 * difference must be covered, and every decision must cover a difference, so
 * a stale or mistyped review fails instead of guessing.
 */

export type SeedDecision = 'keep' | 'take';

export interface SeedDifference {
  file: string;
  /** JSON Pointer of the differing value; "" for the whole file. */
  pointer: string;
  mainExists: boolean;
  liveExists: boolean;
  main: any;
  live: any;
}

export interface SeedDecisions {
  liveCommit: string;
  files: Record<string, SeedDecision | Record<string, SeedDecision>>;
}

export interface ResolvedSeedDecision extends SeedDifference {
  decision: SeedDecision;
}

/** The decisions file is invalid, stale or incomplete. */
export class SeedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SeedError';
  }
}

const isPlainObject = (value: any): value is Record<string, any> =>
  !!value && typeof value === 'object' && !Array.isArray(value);

const escapeToken = (token: string): string =>
  token.replace(/~/g, '~0').replace(/\//g, '~1');

const unescapeToken = (token: string): string =>
  token.replace(/~1/g, '/').replace(/~0/g, '~');

export const pointerTokens = (pointer: string): string[] =>
  pointer === '' ? [] : pointer.slice(1).split('/').map(unescapeToken);

/** The differences between main's and live's version of one file. */
export function diffFile(
  file: string,
  main: { exists: boolean; content: any },
  live: { exists: boolean; content: any },
): SeedDifference[] {
  if (!main.exists && !live.exists) return [];
  if (!main.exists || !live.exists) {
    return [
      {
        file,
        pointer: '',
        mainExists: main.exists,
        liveExists: live.exists,
        main: main.exists ? main.content : undefined,
        live: live.exists ? live.content : undefined,
      },
    ];
  }

  const differences: SeedDifference[] = [];
  const walk = (a: any, b: any, pointer: string) => {
    if (isPlainObject(a) && isPlainObject(b)) {
      const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
      for (const key of keys) {
        const child = `${pointer}/${escapeToken(key)}`;
        const inA = Object.prototype.hasOwnProperty.call(a, key);
        const inB = Object.prototype.hasOwnProperty.call(b, key);
        if (inA && inB) {
          walk(a[key], b[key], child);
        } else {
          differences.push({
            file,
            pointer: child,
            mainExists: inA,
            liveExists: inB,
            main: inA ? a[key] : undefined,
            live: inB ? b[key] : undefined,
          });
        }
      }
      return;
    }
    if (JSON.stringify(a) !== JSON.stringify(b)) {
      differences.push({
        file,
        pointer,
        mainExists: true,
        liveExists: true,
        main: a,
        live: b,
      });
    }
  };
  walk(main.content, live.content, '');
  return differences;
}

const show = (exists: boolean, value: any): string => {
  if (!exists) return '<missing>';
  const text = JSON.stringify(value);
  return text.length > 120 ? `${text.slice(0, 117)}...` : text;
};

/** A human-readable report of the differences, grouped by file. */
export function formatSeedReport(
  differences: SeedDifference[],
  context: { mainCommit: string | null; liveCommit: string | null },
): string {
  const lines: string[] = [
    `Differences between main (${
      context.mainCommit || 'unknown'
    }) and live-mirror (${context.liveCommit || 'unknown'}): ${
      differences.length
    } in ${new Set(differences.map((d) => d.file)).size} file(s).`,
  ];
  const byFile = new Map<string, SeedDifference[]>();
  for (const difference of differences) {
    if (!byFile.has(difference.file)) byFile.set(difference.file, []);
    byFile.get(difference.file)!.push(difference);
  }
  for (const [file, list] of byFile) {
    lines.push('', `${file}: ${list.length} difference(s)`);
    for (const d of list) {
      lines.push(
        `  ${d.pointer || '(whole file)'}: main ${show(
          d.mainExists,
          d.main,
        )} | live ${show(d.liveExists, d.live)}`,
      );
    }
  }
  if (differences.length === 0) {
    lines.push('', 'main and live-mirror hold the same JSON.');
  }
  lines.push(
    '',
    'To seed, write a decisions file ("keep" = main\'s value, "take" = live\'s value) and run the seed with it:',
    JSON.stringify(
      {
        liveCommit: context.liveCommit,
        files: Object.fromEntries(
          [...byFile.keys()].map((file) => [
            file,
            'keep | take | { "<pointer>": "keep | take" }',
          ]),
        ),
      },
      null,
      2,
    ),
  );
  return lines.join('\n');
}

/** Parse and shape-check a decisions file. */
export function parseSeedDecisions(text: string): SeedDecisions {
  let data: any;
  try {
    data = JSON.parse(text);
  } catch (error) {
    throw new SeedError(`The decisions file is not valid JSON: ${error}`);
  }
  if (!isPlainObject(data)) {
    throw new SeedError('The decisions file must hold a JSON object.');
  }
  if (
    typeof data.liveCommit !== 'string' ||
    !/^[0-9a-f]{7,64}$/.test(data.liveCommit)
  ) {
    throw new SeedError(
      'The decisions file needs "liveCommit": the live-mirror commit the review was made against.',
    );
  }
  if (!isPlainObject(data.files)) {
    throw new SeedError('The decisions file needs a "files" object.');
  }
  const isDecision = (value: any): value is SeedDecision =>
    value === 'keep' || value === 'take';
  for (const [file, value] of Object.entries<any>(data.files)) {
    if (isDecision(value)) continue;
    if (!isPlainObject(value)) {
      throw new SeedError(
        `Decision for ${file} must be "keep", "take" or an object of pointers.`,
      );
    }
    for (const [pointer, decision] of Object.entries<any>(value)) {
      if (pointer !== '' && !pointer.startsWith('/')) {
        throw new SeedError(
          `${file}: ${JSON.stringify(
            pointer,
          )} is not a JSON Pointer (it must start with "/").`,
        );
      }
      if (!isDecision(decision)) {
        throw new SeedError(
          `${file} ${pointer}: the decision must be "keep" or "take", not ${JSON.stringify(
            decision,
          )}.`,
        );
      }
    }
  }
  return { liveCommit: data.liveCommit, files: data.files };
}

const covers = (decisionPointer: string, pointer: string): boolean =>
  decisionPointer === '' ||
  pointer === decisionPointer ||
  pointer.startsWith(`${decisionPointer}/`);

/**
 * Match every difference to exactly one decision. Throws when the review is
 * for another live-mirror commit, leaves a difference undecided, or holds a
 * decision that matches no difference.
 */
export function resolveSeedDecisions(
  differences: SeedDifference[],
  decisions: SeedDecisions,
  liveCommit: string,
): ResolvedSeedDecision[] {
  if (!liveCommit.startsWith(decisions.liveCommit)) {
    throw new SeedError(
      `The decisions were reviewed against live-mirror ${decisions.liveCommit}, but live-mirror is now at ${liveCommit}. Review the new differences and update the decisions file.`,
    );
  }

  const problems: string[] = [];
  const used = new Set<string>();
  const resolved: ResolvedSeedDecision[] = [];
  for (const difference of differences) {
    const value = decisions.files[difference.file];
    let decision: SeedDecision | null = null;
    if (value === 'keep' || value === 'take') {
      decision = value;
      used.add(`${difference.file}\u0000*`);
    } else if (value) {
      let best: string | null = null;
      for (const pointer of Object.keys(value)) {
        if (covers(pointer, difference.pointer)) {
          if (best === null || pointer.length > best.length) best = pointer;
        }
      }
      if (best !== null) {
        decision = value[best];
        used.add(`${difference.file}\u0000${best}`);
      }
    }
    if (!decision) {
      problems.push(
        `no decision for ${difference.file} ${
          difference.pointer || '(whole file)'
        }`,
      );
      continue;
    }
    if (
      decision === 'take' &&
      !difference.liveExists &&
      difference.pointer === ''
    ) {
      problems.push(
        `${difference.file}: "take" would delete the file, which the seed does not do; delete it in a normal commit or decide "keep"`,
      );
      continue;
    }
    resolved.push({ ...difference, decision });
  }

  for (const [file, value] of Object.entries(decisions.files)) {
    if (value === 'keep' || value === 'take') {
      if (!used.has(`${file}\u0000*`))
        problems.push(`${file} has a decision but no differences`);
      continue;
    }
    for (const pointer of Object.keys(value)) {
      if (!used.has(`${file}\u0000${pointer}`)) {
        problems.push(
          `${file} ${pointer || '(whole file)'} matches no difference`,
        );
      }
    }
  }

  if (problems.length > 0) {
    throw new SeedError(
      `The decisions file does not match the differences:\n${problems
        .map((problem) => `  - ${problem}`)
        .join('\n')}`,
    );
  }
  return resolved;
}

/**
 * Apply the "take" decisions of one file to main's content and return the
 * result (a copy). `undefined` means the file does not exist.
 */
export function applyTakes(
  main: { exists: boolean; content: any },
  takes: ResolvedSeedDecision[],
): { exists: boolean; content: any } {
  let exists = main.exists;
  let content = main.exists
    ? JSON.parse(JSON.stringify(main.content))
    : undefined;
  for (const take of takes) {
    if (take.decision !== 'take') continue;
    if (take.pointer === '') {
      exists = take.liveExists;
      content = take.liveExists
        ? JSON.parse(JSON.stringify(take.live))
        : undefined;
      continue;
    }
    const tokens = pointerTokens(take.pointer);
    let parent = content;
    for (const token of tokens.slice(0, -1)) {
      if (!isPlainObject(parent[token])) parent[token] = {};
      parent = parent[token];
    }
    const last = tokens[tokens.length - 1];
    if (take.liveExists) {
      parent[last] = JSON.parse(JSON.stringify(take.live));
    } else {
      delete parent[last];
    }
  }
  return { exists, content };
}
