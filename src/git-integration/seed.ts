import { createHash } from 'crypto';

/**
 * Seeding the live-mirror baseline: list every semantic difference between
 * `main` and live, have a person decide each one (keep main's work, or take
 * live's change), then record the baseline as live's current content.
 */

export type SeedChange = 'changed' | 'only-on-main' | 'only-on-live';
export type SeedDecision = 'keep' | 'take';

export interface SeedDifference {
  file: string;
  /** Key path inside the file; empty for the whole file. */
  key: string[];
  /** `key` joined with dots, or `<file>` for the whole file. */
  keyPath: string;
  change: SeedChange;
  /** Main's value; `undefined` when main does not have it. */
  main?: any;
  /** Live's value; `undefined` when live does not have it. */
  live?: any;
  /** Identifies the difference and both values, so a decision cannot go stale. */
  fingerprint: string;
}

export interface SeedFile {
  file: string;
  onMain: boolean;
  onLive: boolean;
}

export interface SeedPlan {
  mainHead: string;
  liveHead: string;
  files: SeedFile[];
  differences: SeedDifference[];
}

export interface SeedDecisionItem {
  file: string;
  keyPath: string;
  change: SeedChange;
  main?: any;
  live?: any;
  fingerprint: string;
  decision: SeedDecision | null;
}

/** A reviewed decisions file, as written by `seedDecisionsTemplate`. */
export interface SeedDecisionsFile {
  version: 1;
  main: string;
  live: string;
  decisions: SeedDecisionItem[];
}

const isPlainObject = (value: any): value is Record<string, any> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const has = (object: Record<string, any>, name: string): boolean =>
  Object.prototype.hasOwnProperty.call(object, name);

const clone = (value: any): any =>
  value === undefined ? undefined : JSON.parse(JSON.stringify(value));

const fingerprint = (
  file: string,
  keys: string[],
  change: SeedChange,
  main: any,
  live: any,
): string =>
  createHash('sha256')
    .update(JSON.stringify([file, keys, change, main ?? null, live ?? null]))
    .digest('hex')
    .slice(0, 16);

const difference = (
  file: string,
  keys: string[],
  change: SeedChange,
  main: any,
  live: any,
): SeedDifference => ({
  file,
  key: keys,
  keyPath: keys.length ? keys.join('.') : '<file>',
  change,
  ...(main !== undefined ? { main } : {}),
  ...(live !== undefined ? { live } : {}),
  fingerprint: fingerprint(file, keys, change, main, live),
});

const describe = (file: string, keyPath: string, id: string): string =>
  file + ': ' + keyPath + ' (#' + id + ')';

/**
 * The semantic differences between main's and live's version of a file: key
 * by key, recursing into objects both sides have. Arrays are compared as
 * whole values. Key order alone is not a difference.
 */
export function semanticDifferences(
  file: string,
  main: { exists: boolean; content: any },
  live: { exists: boolean; content: any },
): SeedDifference[] {
  if (!main.exists && !live.exists) return [];
  if (!live.exists) {
    return [difference(file, [], 'only-on-main', main.content, undefined)];
  }
  if (!main.exists) {
    return [difference(file, [], 'only-on-live', undefined, live.content)];
  }

  const out: SeedDifference[] = [];
  const walk = (a: any, b: any, keys: string[]) => {
    if (JSON.stringify(a) === JSON.stringify(b)) return;
    if (isPlainObject(a) && isPlainObject(b)) {
      for (const k of Object.keys(a)) {
        if (!has(b, k)) {
          out.push(
            difference(file, keys.concat(k), 'only-on-main', a[k], undefined),
          );
        } else {
          walk(a[k], b[k], keys.concat(k));
        }
      }
      for (const k of Object.keys(b)) {
        if (!has(a, k)) {
          out.push(
            difference(file, keys.concat(k), 'only-on-live', undefined, b[k]),
          );
        }
      }
      return;
    }
    out.push(difference(file, keys, 'changed', a, b));
  };
  walk(main.content, live.content, []);
  return out;
}

/** A reviewed-decisions file with every decision still open. */
export function seedDecisionsTemplate(plan: SeedPlan): SeedDecisionsFile {
  return {
    version: 1,
    main: plan.mainHead,
    live: plan.liveHead,
    decisions: plan.differences.map((d) => ({
      file: d.file,
      keyPath: d.keyPath,
      change: d.change,
      ...(d.main !== undefined ? { main: d.main } : {}),
      ...(d.live !== undefined ? { live: d.live } : {}),
      fingerprint: d.fingerprint,
      decision: null,
    })),
  };
}

export const preview = (value: any, max = 100): string => {
  if (value === undefined) return '(missing)';
  const text = JSON.stringify(value);
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
};

const changeLabel: Record<SeedChange, string> = {
  changed: 'changed',
  'only-on-main': 'only on main',
  'only-on-live': 'only on live',
};

/** The human-readable report: file by file, key by key, with values. */
export function formatSeedPlan(plan: SeedPlan, valueWidth = 140): string {
  const files = new Set(plan.differences.map((d) => d.file)).size;
  const lines: string[] = [
    `main ${plan.mainHead.slice(0, 12)} vs live ${plan.liveHead.slice(
      0,
      12,
    )}: ${plan.differences.length} difference(s) in ${files} of ${
      plan.files.length
    } file(s)`,
  ];
  let file = '';
  plan.differences.forEach((d, index) => {
    if (d.file !== file) {
      file = d.file;
      lines.push('', file);
    }
    lines.push(
      `  [${index + 1}] ${d.keyPath} (${changeLabel[d.change]}) #${
        d.fingerprint
      }`,
      `      main: ${preview(d.main, valueWidth)}`,
      `      live: ${preview(d.live, valueWidth)}`,
    );
  });
  return lines.join('\n');
}

/**
 * Match decisions to the plan. Every difference needs a `keep` or `take`
 * decision, and every decision must match a current difference.
 */
export function resolveSeedDecisions(
  plan: SeedPlan,
  decisions: SeedDecisionsFile,
): Map<string, SeedDecision> {
  if (
    !decisions ||
    decisions.version !== 1 ||
    !Array.isArray(decisions.decisions)
  ) {
    throw new Error(
      'The seed decisions file is not a version 1 decisions file.',
    );
  }

  const byFingerprint = new Map<string, SeedDecision>();
  const problems: string[] = [];
  const reported = new Set<string>();
  const current = new Set(plan.differences.map((d) => d.fingerprint));
  for (const item of decisions.decisions) {
    const label = describe(item.file, item.keyPath, item.fingerprint);
    if (!current.has(item.fingerprint)) {
      problems.push(
        `stale decision for ${label}: main or live changed since it was written`,
      );
      continue;
    }
    if (item.decision !== 'keep' && item.decision !== 'take') {
      problems.push(`no decision for ${label}; use "keep" or "take"`);
      reported.add(item.fingerprint);
      continue;
    }
    byFingerprint.set(item.fingerprint, item.decision);
  }
  for (const d of plan.differences) {
    if (!byFingerprint.has(d.fingerprint) && !reported.has(d.fingerprint)) {
      problems.push(
        `no decision for ${describe(d.file, d.keyPath, d.fingerprint)}`,
      );
    }
  }
  if (problems.length) {
    throw new Error(
      `The seed decisions do not match main and live:\n- ${problems.join(
        '\n- ',
      )}`,
    );
  }
  return byFingerprint;
}

/**
 * Apply `take` decisions for one file to main's content. Returns the new
 * content, or `undefined` when the file should not exist.
 */
export function applyTakeDecisions(
  mainContent: any,
  liveContent: any,
  taken: SeedDifference[],
): any {
  let content = clone(mainContent);

  for (const d of taken) {
    if (d.key.length === 0) {
      content = clone(d.live);
      continue;
    }

    const parentKeys = d.key.slice(0, -1);
    const last = d.key[d.key.length - 1];
    let parent = content;
    let liveParent = liveContent;
    for (const k of parentKeys) {
      parent = parent?.[k];
      liveParent = liveParent?.[k];
    }
    if (!isPlainObject(parent)) {
      throw new Error(`Cannot apply the decision for ${d.file}: ${d.keyPath}.`);
    }

    if (d.change === 'only-on-main') {
      delete parent[last];
    } else if (has(parent, last)) {
      parent[last] = clone(d.live);
    } else {
      insertKey(parent, last, clone(d.live), liveParent);
    }
  }
  return content;
}

/**
 * IDs listed in an `order` / `block_order` array whose section / block is
 * missing from the sibling `sections` / `blocks` object, anywhere in the
 * content. Seed decisions are made key by key, so they can separate the two.
 */
export function findMissingOrderIds(content: any): string[] {
  const issues: string[] = [];
  const lists = { order: 'sections', block_order: 'blocks' } as const;
  const walk = (node: any, keys: string[]) => {
    if (Array.isArray(node)) {
      node.forEach((item, i) => walk(item, keys.concat(String(i))));
      return;
    }
    if (!isPlainObject(node)) return;
    for (const [list, collection] of Object.entries(lists)) {
      const ids = node[list];
      const entries = node[collection];
      if (!Array.isArray(ids) || !isPlainObject(entries)) continue;
      const missing = ids.filter(
        (id) => typeof id !== 'string' || !has(entries, id),
      );
      if (missing.length > 0) {
        issues.push(
          `${keys.concat(list).join('.')} lists ${missing
            .map((id) => JSON.stringify(id))
            .join(', ')}, which ${keys.concat(collection).join('.')} lacks`,
        );
      }
    }
    for (const [k, v] of Object.entries(node)) walk(v, keys.concat(k));
  };
  walk(content, []);
  return issues;
}

/** Insert a key after the nearest key that precedes it in `reference`. */
function insertKey(
  target: Record<string, any>,
  name: string,
  value: any,
  reference: any,
): void {
  const referenceKeys = isPlainObject(reference) ? Object.keys(reference) : [];
  const keys = Object.keys(target);
  let insertAt = keys.length;
  const index = referenceKeys.indexOf(name);
  if (index >= 0) {
    insertAt = 0;
    for (let i = index - 1; i >= 0; i--) {
      const position = keys.indexOf(referenceKeys[i]);
      if (position >= 0) {
        insertAt = position + 1;
        break;
      }
    }
  }
  keys.splice(insertAt, 0, name);
  const values: Record<string, any> = { ...target, [name]: value };
  for (const k of Object.keys(target)) delete target[k];
  for (const k of keys) target[k] = values[k];
}
