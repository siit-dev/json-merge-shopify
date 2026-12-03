'use strict';

// End-to-end runs in throwaway git repositories: slow on loaded CI runners.
jest.setTimeout(60_000);

import * as fs from 'fs';
import * as path from 'path';
import GitMerger, { GitMergerOptions } from '../src/git-integration/GitMerger';
import {
  BASELINE_INDEX,
  parseBaselineIndex,
  parseDeployTrailers,
} from '../src/git-integration/baseline';
import { seedDecisionsTemplate } from '../src/git-integration/seed';
import { TestRepo, localOptions } from './utils/test-repo';
import { BASELINE, commitBaseline, page } from './utils/baseline-fixtures';

// Tests 4-7 of the live-mirror sync plan.

const PAGE = 'templates/page.json';
const SHOPIFY = 'Update from Shopify for theme test/live-mirror';

let repo: TestRepo;
let logs: string[];
afterEach(() => repo?.remove());

const options = (extra: Partial<GitMergerOptions> = {}): GitMergerOptions => {
  logs = [];
  return {
    ...localOptions,
    gitRoot: repo.root,
    logger: (message) => {
      logs.push(String(message));
    },
    ...extra,
  };
};

const deployedTheme = (files: Record<string, any>) => {
  repo = new TestRepo();
  repo.commit('main', files, 'Theme');
  repo.git('branch', 'production', 'main');
  repo.git('branch', 'live-mirror', 'main');
  return commitBaseline(repo, Object.keys(files));
};

const index = (ref = 'main') =>
  parseBaselineIndex(repo.raw(BASELINE_INDEX, ref));

/** Deploy main's current bytes of `files` to live-mirror. */
const deploy = (
  files: string[],
  message: (mainSource: string) => string,
  transform?: (file: string, raw: string) => string,
) => {
  const mainSource = repo.head('main');
  const contents: Record<string, string> = {};
  for (const file of files) {
    const raw = repo.raw(file, 'main');
    contents[file] = transform ? transform(file, raw) : raw;
  }
  return repo.commit('live-mirror', contents, message(mainSource));
};

const provenance = (paths: string) => (mainSource: string) =>
  `Sync from production: Merge pull request #1\n\nMain-Source-Commit: ${mainSource}\nDeployed-Paths: ${paths}`;

describe('4. a verified deploy newer than the baseline is the base', () => {
  const setup = () => {
    deployedTheme({ [PAGE]: page({ x: 'X0', y: 'Y0' }) });
    repo.commit('main', { [PAGE]: page({ x: 'X1', y: 'Y0' }) }, 'x = X1');
  };
  const afterDeploy = async () => {
    // Main re-edits the deployed key, and the merchant edits another one.
    repo.commit('main', { [PAGE]: page({ x: 'X2', y: 'Y0' }) }, 'x = X2');
    repo.commit('live-mirror', { [PAGE]: page({ x: 'X1', y: 'Y3' }) }, SHOPIFY);
    const result = await new GitMerger(options()).run();
    expect(result.hasErrors).toBe(false);
    return result;
  };

  it('keeps main re-editing a deployed key', async () => {
    setup();
    const deployCommit = deploy([PAGE], provenance(PAGE));
    const result = await afterDeploy();

    expect(result.baseSources?.[PAGE]).toContain(
      `verified deploy ${deployCommit}`,
    );
    expect(repo.read(PAGE, 'main').sections.main.settings).toEqual({
      x: 'X2',
      y: 'Y3',
    });
  });

  it.each([
    [
      'without provenance trailers',
      () => deploy([PAGE], () => 'Sync from production: deploy'),
    ],
    [
      'when the deployed file was transformed',
      () =>
        deploy([PAGE], provenance(PAGE), (_file, raw) =>
          raw.replace('"X1"', '"X1 (transformed)"'),
        ),
    ],
    [
      'when the path is not listed',
      () => deploy([PAGE], provenance('templates/other.json')),
    ],
    [
      'when the subject does not match liveDeployCommitPattern',
      () =>
        deploy([PAGE], (mainSource) =>
          provenance(PAGE)(mainSource).replace(
            'Sync from production',
            'Manual push',
          ),
        ),
    ],
  ])('does not use a deploy %s', async (_label, makeDeploy) => {
    setup();
    makeDeploy();
    const result = await afterDeploy();

    expect(result.baseSources?.[PAGE]).toMatch(/^baseline: live /);
    // With the older baseline as the base, both sides changed x.
    expect(result.resolvedConflicts?.[PAGE]?.[0]).toMatchObject({
      path: ['sections', 'main', 'settings', 'x'],
      kind: 'conflict',
      resolution: 'theirs',
    });
    // E: the conflict resolved by `preferred` is listed in the commit body.
    expect(repo.message()).toContain(
      'Conflicts resolved by preferred: theirs (changed on both sides):\n' +
        `- ${PAGE}: sections.main.settings.x: main "X2", live `,
    );
  });

  it('does not use a deploy whose main commit is not on main', async () => {
    setup();
    repo.git('checkout', '-q', '-b', 'side', 'main');
    repo.git('checkout', '-q', 'main');
    const side = repo.commit('side', { 'file.txt': 'side' }, 'Side work');
    deploy(
      [PAGE],
      () =>
        `Sync from production: x\n\nMain-Source-Commit: ${side}\nDeployed-Paths: ${PAGE}`,
    );
    const result = await afterDeploy();
    expect(result.baseSources?.[PAGE]).toMatch(/^baseline: live /);
  });
});

describe('5. acceptance', () => {
  it('advances without a theme change, and an identical rerun writes nothing', async () => {
    deployedTheme({ [PAGE]: page({ a: 'A0' }) });
    // Main made the same edit as the merchant.
    repo.commit('main', { [PAGE]: page({ a: 'A1' }) }, 'a = A1');
    const pageBytes = repo.raw(PAGE, 'main');
    const live = repo.commit(
      'live-mirror',
      { [PAGE]: page({ a: 'A1' }) },
      SHOPIFY,
    );

    const first = await new GitMerger(options()).run();
    expect(first.hasCommitted).toBe(true);
    expect(first.mergedFiles).toEqual([]);
    expect(first.baselineUpdated).toEqual([PAGE]);
    // A metadata-only commit: the theme file is untouched (not even reformatted).
    expect(repo.changedFiles().sort()).toEqual(
      [BASELINE_INDEX, `${BASELINE}/${PAGE}`].sort(),
    );
    expect(repo.raw(PAGE, 'main')).toBe(pageBytes);
    expect(index().paths[PAGE]).toEqual({ source: live, state: 'accepted' });
    expect(repo.message()).toContain(
      `[AUTOMATED] Update JSON files from \`live-mirror\` branch: baseline only (${PAGE})`,
    );
    expect(repo.message()).toContain(`Shopify-Source-Commit: ${live}`);

    const head = repo.head();
    const second = await new GitMerger(options()).run();
    expect(second.hasCommitted).toBe(false);
    expect(second.baselineUpdated).toEqual([]);
    expect(repo.head()).toBe(head);
  });

  it('keeps an older source for a skipped path, and a later deploy still wins for it', async () => {
    const A = 'templates/a.json';
    const B = 'templates/b.json';
    const seed = deployedTheme({ [A]: page({ v: 0 }), [B]: page({ v: 0 }) });
    const seededSource = index().paths[A].source;
    expect(seed).toBeTruthy();

    repo.commit('main', { [A]: page({ v: 1 }), [B]: page({ v: 1 }) }, 'v = 1');
    const deployCommit = deploy([A, B], provenance('templates/'));
    const live1 = repo.commit(
      'live-mirror',
      { [B]: page({ v: 1, merchant: 'yes' }) },
      SHOPIFY,
    );

    const first = await new GitMerger(options()).run();
    expect(first.hasErrors).toBe(false);
    expect(first.baseSources?.[A]).toContain(`verified deploy ${deployCommit}`);
    expect(first.baselineUpdated).toEqual([B]);
    expect(index().paths[A].source).toBe(seededSource);
    expect(index().paths[B].source).toBe(live1);

    // Main re-edits A (undeployed); the merchant edits B again.
    repo.commit('main', { [A]: page({ v: 2 }) }, 'v = 2');
    repo.commit(
      'live-mirror',
      { [B]: page({ v: 1, merchant: 'again' }) },
      SHOPIFY,
    );
    const second = await new GitMerger(options()).run();
    expect(second.hasErrors).toBe(false);
    // A's source is older than the deploy, so the deploy is its base...
    expect(second.baseSources?.[A]).toContain(
      `verified deploy ${deployCommit}`,
    );
    // ...while B's newer accepted version wins over the deploy.
    expect(second.baseSources?.[B]).toBe(`baseline: live ${live1} accepted`);
    expect(repo.read(A, 'main').sections.main.settings).toEqual({ v: 2 });
    expect(repo.read(B, 'main').sections.main.settings).toEqual({
      v: 1,
      merchant: 'again',
    });
  });
});

describe('6. strict mode, corrupt baselines and the seed', () => {
  const expectNothingPublished = (head: string) => {
    expect(repo.head()).toBe(head);
    expect(repo.git('diff', '--cached', '--name-only', '--', BASELINE)).toBe(
      '',
    );
  };

  it('stops without a baseline in strict mode', async () => {
    repo = new TestRepo();
    repo.commit('main', { [PAGE]: page({ a: 'A0' }) }, 'Theme');
    repo.commit('live-mirror', { [PAGE]: page({ a: 'A1' }) }, SHOPIFY);
    const head = repo.head();

    const result = await new GitMerger(
      options({ requireBaseline: true }),
    ).run();
    expect(result.hasErrors).toBe(true);
    expect(String(result.error)).toContain('requireBaseline is on');
    expectNothingPublished(head);
    expect(repo.git('status', '--porcelain')).toBe('');
  });

  it('stops when a path has no entry in strict mode', async () => {
    const OTHER = 'templates/other.json';
    deployedTheme({ [PAGE]: page({ a: 'A0' }) });
    repo.commit('main', { [OTHER]: page({ o: 1 }) }, 'Other');
    repo.commit(
      'live-mirror',
      { [OTHER]: page({ o: 2 }), [PAGE]: page({ a: 'A1' }) },
      SHOPIFY,
    );
    const head = repo.head();

    const merger = new GitMerger(options({ requireBaseline: true }));
    const result = await merger.run();
    expect(result.hasErrors).toBe(true);
    expect(String(result.error)).toContain(`${OTHER} has no baseline entry`);
    expectNothingPublished(head);
    await expect(merger.commit()).rejects.toThrow('did not complete');
  });

  it.each([
    ['an index that is not JSON', { [BASELINE_INDEX]: '{ not json' }],
    ['an accepted entry without content', { [`${BASELINE}/${PAGE}`]: null }],
    [
      'an entry with an invalid source',
      {
        [BASELINE_INDEX]: JSON.stringify({
          version: 1,
          paths: { [PAGE]: { source: 'abc', state: 'accepted' } },
        }),
      },
    ],
  ])('stops on %s', async (_label, corruption) => {
    deployedTheme({ [PAGE]: page({ a: 'A0' }) });
    repo.commit('main', corruption, 'Corrupt the baseline');
    repo.commit('live-mirror', { [PAGE]: page({ a: 'A1' }) }, SHOPIFY);
    const head = repo.head();

    const result = await new GitMerger(options()).run();
    expect(result.hasErrors).toBe(true);
    expect(result.error?.name).toBe('BaselineError');
    expectNothingPublished(head);
  });

  it('merges a path created after the seed from its verified deploy, in strict mode', async () => {
    const NEW = 'templates/new.json';
    deployedTheme({ [PAGE]: page({ a: 'A0' }) });
    const mainSource = repo.commit(
      'main',
      { [NEW]: page({ n: 1, m: 'M' }) },
      'New template',
    );
    const deployCommit = deploy([NEW], provenance(NEW));
    repo.commit('main', { [NEW]: page({ n: 1, m: 'M2' }) }, 'Main edits it');
    const live = repo.commit(
      'live-mirror',
      { [NEW]: page({ n: 2, m: 'M' }) },
      SHOPIFY,
    );

    const result = await new GitMerger(
      options({ requireBaseline: true }),
    ).run();
    expect(result.hasErrors).toBe(false);
    expect(result.baseSources?.[NEW]).toBe(
      `verified deploy ${deployCommit} (Main-Source-Commit ${mainSource}); no baseline entry yet`,
    );
    expect(repo.read(NEW, 'main').sections.main.settings).toEqual({
      n: 2,
      m: 'M2',
    });
    expect(index().paths[NEW]).toEqual({ source: live, state: 'accepted' });
  });

  it('records a path created after the seed when both sides have the same content', async () => {
    const NEW = 'templates/new.json';
    deployedTheme({ [PAGE]: page({ a: 'A0' }) });
    repo.commit('main', { [NEW]: page({ n: 1 }) }, 'New template');
    deploy([NEW], () => 'Sync from production: no provenance');

    const result = await new GitMerger(
      options({ requireBaseline: true }),
    ).run();
    expect(result.hasErrors).toBe(false);
    expect(result.baselineUpdated).toEqual([NEW]);
    expect(repo.changedFiles().sort()).toEqual(
      [BASELINE_INDEX, `${BASELINE}/${NEW}`].sort(),
    );
  });

  it('records the decisions and the baseline in one commit', async () => {
    const LOCALE = 'locales/en.default.json';
    repo = new TestRepo();
    repo.commit(
      'main',
      {
        [PAGE]: page({ heading: 'Page' }),
        [LOCALE]: { general: { title: 'Shop' } },
      },
      'Theme',
    );
    repo.git('branch', 'live-mirror', 'main');
    // Main work that was never deployed, and merchant edits.
    repo.commit(
      'main',
      { [LOCALE]: { general: { title: 'Shop', cta: 'Buy' } } },
      'Add cta',
    );
    const faq = { faq: { type: 'faq', settings: {} } };
    const live = repo.commit(
      'live-mirror',
      {
        [PAGE]: page({ heading: 'Live heading' }, faq),
        [LOCALE]: { general: { title: 'Shop' } },
      },
      SHOPIFY,
    );
    const mainBefore = repo.head();

    const merger = new GitMerger(options());
    const plan = await merger.planSeed();
    expect(
      plan.differences.map((d) => `${d.file}: ${d.keyPath} (${d.change})`),
    ).toEqual([
      `${LOCALE}: general.cta (only-on-main)`,
      `${PAGE}: sections.main.settings.heading (changed)`,
      `${PAGE}: sections.faq (only-on-live)`,
      `${PAGE}: order (changed)`,
    ]);

    // Undecided and stale decisions are refused.
    const decisions = seedDecisionsTemplate(plan);
    await expect(merger.applySeed(decisions)).rejects.toThrow(
      'no decision for',
    );
    const choose = (keyPath: string) =>
      keyPath === 'general.cta' || keyPath === 'sections.faq' ? 'keep' : 'take';
    for (const item of decisions.decisions)
      item.decision = choose(item.keyPath);
    const stale = JSON.parse(JSON.stringify(decisions));
    stale.decisions[1].fingerprint = '0'.repeat(16);
    await expect(merger.applySeed(stale)).rejects.toThrow('stale decision');
    expect(repo.head()).toBe(mainBefore);

    // A decisions file read as text is accepted as well.
    const result = await merger.applySeed(JSON.stringify(decisions));
    expect(result.hasCommitted).toBe(true);
    expect(result.mergedFiles).toEqual([PAGE]);
    expect(result.mainHead).toBe(mainBefore);
    expect(result.liveHead).toBe(live);
    expect(repo.git('rev-parse', 'HEAD^').trim()).toBe(mainBefore);

    // One commit: the decisions applied to main, the baseline, the record.
    expect(repo.changedFiles().sort()).toEqual(
      [
        PAGE,
        BASELINE_INDEX,
        `${BASELINE}/${LOCALE}`,
        `${BASELINE}/${PAGE}`,
        `${BASELINE}/seed.json`,
      ].sort(),
    );
    const merged = repo.read(PAGE, 'main');
    expect(merged.sections.main.settings.heading).toBe('Live heading');
    expect(merged.sections.faq).toBeUndefined();
    expect(repo.read(LOCALE, 'main').general.cta).toBe('Buy');
    expect(index().paths).toEqual({
      [LOCALE]: { source: live, state: 'accepted' },
      [PAGE]: { source: live, state: 'accepted' },
    });
    expect(repo.read(`${BASELINE}/${PAGE}`, 'main')).toEqual(
      repo.read(PAGE, 'live-mirror'),
    );
    const record = repo.read(`${BASELINE}/seed.json`, 'main');
    expect(
      record.decisions.map((d: any) => `${d.keyPath}=${d.decision}`),
    ).toEqual([
      'general.cta=keep',
      'sections.main.settings.heading=take',
      'sections.faq=keep',
      'order=take',
    ]);

    const message = repo.message();
    expect(message).toContain('[SEED] Record the Shopify JSON merge baseline');
    expect(message).toContain(`- keep (main): ${PAGE}: sections.faq`);
    expect(message).toContain(`Shopify-Source-Commit: ${live}`);
    // Older library versions use any main commit naming the branch as a base.
    expect(message).not.toMatch(/live-mirror/i);

    // Kept work survives the next sync, and nothing is rewritten.
    const sync = await new GitMerger(options({ requireBaseline: true })).run();
    expect(sync.hasErrors).toBe(false);
    expect(sync.hasCommitted).toBe(false);
  });
});

describe('7. nothing is published unless the run completes', () => {
  const OTHER = 'templates/other.json';

  it('publishes neither theme JSON nor baseline on a conflict', async () => {
    deployedTheme({ [PAGE]: page({ a: 'A0' }) });
    // A path without an entry whose legacy base cannot be found.
    repo.commit('main', { [OTHER]: page({ o: 1 }) }, 'Other on main');
    repo.commit(
      'live-mirror',
      { [OTHER]: page({ o: 2 }), [PAGE]: page({ a: 'A1' }) },
      SHOPIFY,
    );
    const head = repo.head();
    const indexBytes = repo.raw(BASELINE_INDEX);

    const merger = new GitMerger(
      options({ exitIfNoExistingDeployment: true, productionBranch: null }),
    );
    const result = await merger.run();
    expect(result.hasConflict).toBe(true);
    expect(repo.head()).toBe(head);
    expect(repo.raw(BASELINE_INDEX)).toBe(indexBytes);
    expect(repo.git('status', '--porcelain', '--', BASELINE)).toBe('');
    await expect(merger.commit()).rejects.toThrow('did not complete');
  });

  it('publishes nothing when the run is interrupted', async () => {
    deployedTheme({ [PAGE]: page({ a: 'A0' }), [OTHER]: page({ o: 0 }) });
    repo.commit(
      'live-mirror',
      { [PAGE]: page({ a: 'A1' }), [OTHER]: page({ o: 1 }) },
      SHOPIFY,
    );
    const head = repo.head();
    const indexBytes = repo.raw(BASELINE_INDEX);

    let calls = 0;
    const merger = new GitMerger(
      options({
        formatter: async (json: string) => {
          if (++calls === 2) throw new Error('cancelled');
          return json;
        },
      }),
    );
    await expect(merger.run()).rejects.toThrow('cancelled');
    expect(repo.head()).toBe(head);
    expect(repo.raw(BASELINE_INDEX)).toBe(indexBytes);
    await expect(merger.commit()).rejects.toThrow('did not complete');
  });

  it('publishes nothing when a post-merge step fails before the commit', async () => {
    deployedTheme({ [PAGE]: page({ a: 'A0' }) });
    repo.commit('live-mirror', { [PAGE]: page({ a: 'A1' }) }, SHOPIFY);
    const head = repo.head();

    const result = await new GitMerger(options({ createCommit: false })).run();
    expect(result.hasErrors).toBe(false);
    // Theme JSON and baseline are staged together...
    expect(
      repo.git('diff', '--cached', '--name-only').trim().split('\n').sort(),
    ).toEqual([PAGE, BASELINE_INDEX, `${BASELINE}/${PAGE}`].sort());
    // ...and the hook fails, so the caller never calls commit().
    expect(repo.head()).toBe(head);
    // A new run refuses to start on top of the unpublished state.
    const retry = await new GitMerger(options()).run();
    expect(retry.hasErrors).toBe(true);
    expect(repo.head()).toBe(head);
  });

  it('refuses to commit when main moved after the merge (head check)', async () => {
    deployedTheme({ [PAGE]: page({ a: 'A0' }) });
    repo.commit('live-mirror', { [PAGE]: page({ a: 'A1' }) }, SHOPIFY);

    const merger = new GitMerger(options({ createCommit: false }));
    const result = await merger.run();
    expect(result.mainHead).toBe(repo.head());

    // Someone else's commit lands on main (without touching our work tree).
    const tree = repo.git('rev-parse', 'HEAD^{tree}').trim();
    const moved = repo
      .git('commit-tree', tree, '-p', 'HEAD', '-m', 'Concurrent commit')
      .trim();
    repo.git('update-ref', 'refs/heads/main', moved);

    await expect(merger.commit()).rejects.toThrow('moved');
    expect(repo.head()).toBe(moved);
  });
});

describe('deploy trailers', () => {
  it('parses repeated, comma or space separated and continued Deployed-Paths', () => {
    const sha = 'a'.repeat(40);
    expect(
      parseDeployTrailers(
        `Sync from production: x\n\nbody\n\nMain-Source-Commit: ${sha}\nDeployed-Paths: a.json, b.json\n c.json\nDeployed-Paths: sections/`,
      ),
    ).toEqual({
      mainSource: sha,
      paths: ['a.json', 'b.json', 'c.json', 'sections/'],
    });
    // Only the last paragraph holds trailers.
    expect(
      parseDeployTrailers(
        `Sync\n\nMain-Source-Commit: ${sha}\n\nSigned-off-by: x`,
      ),
    ).toEqual({ mainSource: null, paths: [] });
  });
});

it('ignores the baseline folder when listing theme JSON files', async () => {
  deployedTheme({ [PAGE]: page({ a: 'A0' }) });
  const merger = new GitMerger(options({ jsonPaths: ['**/*.json'] }));
  const { valid } = await merger.getAllJsons();
  expect(valid).toEqual([PAGE]);
  expect(fs.existsSync(path.join(repo.root, BASELINE_INDEX))).toBe(true);
});

describe('checks ported from the parallel 1.1.0 draft', () => {
  const LOCALE = 'locales/en.default.json';

  it('omits attribution when the previous source marker is not an ancestor of live', async () => {
    repo = new TestRepo();
    repo.commit('main', { [PAGE]: page({ a: 0 }) }, 'Theme');
    // A Shopify commit on another line (for example a recreated live-mirror).
    const elsewhere = repo.commit(
      'old-live',
      { [PAGE]: page({ a: 'old' }) },
      'Update from Shopify\n\nCommitted from shop: Shop\nChanged by: Eve',
    );
    const live = repo.commit(
      'live-mirror',
      { [PAGE]: page({ a: 1 }) },
      'Update from Shopify\n\nCommitted from shop: Shop\nChanged by: Ada',
    );
    repo.commit(
      'main',
      { 'file.txt': 'previous sync' },
      `[AUTOMATED] previous\n\nShopify-Source-Commit: ${elsewhere}`,
    );
    fs.writeFileSync(
      path.join(repo.root, PAGE),
      JSON.stringify(page({ a: 1 })),
    );
    repo.git('add', PAGE);

    const merger = new GitMerger(
      options({ commitMessage: '[AUTOMATED] sync' }),
    );
    merger.lastMergedFiles = [PAGE];
    (merger as any).lastSourceCommit = live;
    await merger.commit();

    expect(repo.message().trim()).toBe(
      `[AUTOMATED] sync\n\nShopify-Source-Commit: ${live}`,
    );
    expect(logs).toContain(
      'Shopify source commit is no longer reachable; omitting attribution.',
    );
  });

  it('does not report a key the locale safety net put back as deleted', async () => {
    repo = new TestRepo();
    repo.commit(
      'main',
      { [LOCALE]: { general: { k: 'old', t: 'T' } } },
      'Theme',
    );
    repo.git('branch', 'production', 'main');
    repo.git('branch', 'live-mirror', 'main');
    repo.commit(
      'main',
      { [LOCALE]: { general: { k: 'new', t: 'T' } } },
      'Edit k',
    );
    repo.commit('live-mirror', { [LOCALE]: { general: { t: 'T2' } } }, SHOPIFY);

    const result = await new GitMerger(options()).run();
    expect(result.hasErrors).toBe(false);
    expect(repo.read(LOCALE, 'main')).toEqual({
      general: { k: 'new', t: 'T2' },
    });
    expect(result.restoredLocaleKeys).toEqual({ [LOCALE]: ['general.k'] });
    expect(result.resolvedConflicts?.[LOCALE]).toBeUndefined();
    expect(repo.message()).not.toContain('deleted on live');
  });

  it('creates missing folders when the seed takes a file only live has', async () => {
    const ACCOUNT = 'templates/customers/account.json';
    repo = new TestRepo();
    repo.commit('main', { [PAGE]: page({ a: 0 }) }, 'Theme');
    repo.commit('live-mirror', { [ACCOUNT]: page({ c: 1 }) }, SHOPIFY);

    const merger = new GitMerger(options());
    const plan = await merger.planSeed();
    expect(plan.differences.map((d) => `${d.file}: ${d.keyPath}`)).toEqual([
      `${ACCOUNT}: <file>`,
    ]);
    const decisions = seedDecisionsTemplate(plan);
    decisions.decisions[0].decision = 'take';
    const result = await merger.applySeed(decisions);

    expect(result.mergedFiles).toEqual([ACCOUNT]);
    expect(repo.read(ACCOUNT, 'main')).toEqual(page({ c: 1 }));
    expect(index().paths[ACCOUNT].state).toBe('accepted');
  });
});
