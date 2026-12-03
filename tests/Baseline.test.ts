'use strict';

import * as fs from 'fs';
import * as path from 'path';
import GitMerger, { GitMergerOptions } from '../src/git-integration/GitMerger';
import {
  BASELINE_INDEX,
  BaselineError,
  baselineContentPath,
  parseDeployTrailers,
} from '../src/git-integration/baseline';
import { SeedError } from '../src/git-integration/seed';
import { main as cli } from '../src/cli';
import { localOptions, TestRepo } from './utils/test-repo';

// Tests 1-7 of the live-mirror sync plan: the merge base is the last live
// version `main` accepted (the baseline), or a newer verified deploy.

const INDEX = 'templates/index.json';
const PAGE = 'templates/page.json';
const LOCALE = 'locales/en.default.json';

const shopify = (editor = 'Alice') =>
  `Update from Shopify for theme test/live-mirror\n\nCommitted from shop: Test Shop\nChanged by: ${editor}`;

let repo: TestRepo;
afterEach(() => repo?.remove());

const merger = (options: Partial<GitMergerOptions> = {}) =>
  new GitMerger({
    ...localOptions,
    gitRoot: repo.root,
    requireBaseline: true,
    ...options,
  });

const sync = (options: Partial<GitMergerOptions> = {}) => merger(options).run();

/** Seed the baseline from the current live-mirror, taking nothing. */
const seed = async (files: Record<string, any> = {}) => {
  const result = await merger().seed({
    decisions: { liveCommit: repo.head('live-mirror'), files },
  });
  expect(result.hasErrors).toBe(false);
  expect(result.applied).toBe(true);
  return result;
};

/** A repository where main and live-mirror start equal. */
const start = (files: Record<string, any>) => {
  repo = new TestRepo();
  repo.commit('main', files, 'Theme');
  repo.git('branch', 'live-mirror', 'main');
};

const template = (settings: Record<string, any>, extraSections = {}) => ({
  sections: {
    hero: { type: 'hero', settings },
    ...extraSections,
  },
  order: ['hero', ...Object.keys(extraSections)],
});

describe('consecutive syncs with undeployed work on main', () => {
  it('keeps an undeployed key while live edits arrive (test 1)', async () => {
    start({ [INDEX]: template({ a: 'A0', b: 'B0' }) });
    await seed();

    // Undeployed developer work: a new setting.
    repo.commit(
      'main',
      { [INDEX]: template({ a: 'A0', b: 'B0', k: 'K' }) },
      'Add K',
    );

    // Sync 1 changes the same file: the merchant edits A.
    repo.commit(
      'live-mirror',
      { [INDEX]: template({ a: 'A1', b: 'B0' }) },
      shopify(),
    );
    const first = await sync();
    expect(first.hasErrors).toBe(false);
    expect(first.hasCommitted).toBe(true);
    expect(repo.read(INDEX, 'main').sections.hero.settings).toEqual({
      a: 'A1',
      b: 'B0',
      k: 'K',
    });

    // Sync 2: the merchant edits B. The legacy base (sync 1's commit) lost K here.
    repo.commit(
      'live-mirror',
      { [INDEX]: template({ a: 'A1', b: 'B1' }) },
      shopify(),
    );
    const second = await sync();
    expect(second.hasErrors).toBe(false);
    expect(repo.read(INDEX, 'main').sections.hero.settings).toEqual({
      a: 'A1',
      b: 'B1',
      k: 'K',
    });
  });

  it('keeps undeployed value changes and template settings (test 2)', async () => {
    start({
      [INDEX]: template({ heading: 'Old', size: 10 }),
      [PAGE]: template({ classes: '' }),
    });
    await seed();

    repo.commit(
      'main',
      {
        [INDEX]: template({ heading: 'New heading', size: 10 }),
        [PAGE]: template({ classes: 'btn-broken-border' }),
      },
      'DAR1-29',
    );

    // Sync 1 rewrites both files (live edits other values), sync 2 follows.
    repo.commit(
      'live-mirror',
      {
        [INDEX]: template({ heading: 'Old', size: 12 }),
        [PAGE]: template({ classes: '', color: 'red' }),
      },
      shopify(),
    );
    expect((await sync()).hasErrors).toBe(false);
    repo.commit(
      'live-mirror',
      {
        [INDEX]: template({ heading: 'Old', size: 14 }),
        [PAGE]: template({ classes: '', color: 'blue' }),
      },
      shopify(),
    );
    expect((await sync()).hasErrors).toBe(false);

    expect(repo.read(INDEX, 'main').sections.hero.settings).toEqual({
      heading: 'New heading',
      size: 14,
    });
    expect(repo.read(PAGE, 'main').sections.hero.settings).toEqual({
      classes: 'btn-broken-border',
      color: 'blue',
    });
  });

  it('removes a section live added then removed, and keeps main-only work (test 3)', async () => {
    start({ [PAGE]: template({ text: 'T' }) });
    await seed();

    repo.commit(
      'main',
      { [PAGE]: template({ text: 'T', dev: true }) },
      'Undeployed work',
    );

    const faq = { faq: { type: 'faq', settings: { heading: 'FAQ' } } };
    repo.commit(
      'live-mirror',
      { [PAGE]: template({ text: 'T' }, faq) },
      shopify(),
    );
    await sync();
    expect(repo.read(PAGE, 'main').order).toEqual(['hero', 'faq']);

    repo.commit('live-mirror', { [PAGE]: template({ text: 'T' }) }, shopify());
    await sync();

    const page = repo.read(PAGE, 'main');
    expect(page.sections.faq).toBeUndefined();
    expect(page.order).toEqual(['hero']);
    expect(page.sections.hero.settings).toEqual({ text: 'T', dev: true });
  });
});

describe('verified deploys', () => {
  /** Commit a deploy of `mainSource` onto live-mirror. */
  const deploy = (
    files: Record<string, any>,
    mainSource: string,
    paths: string[],
    subject = 'Sync from production: Merge main into production',
  ) =>
    repo.commit(
      'live-mirror',
      files,
      `${subject}\n\nMain-Source-Commit: ${mainSource}\nDeployed-Paths: ${paths.join(
        ', ',
      )}`,
    );

  it('uses a newer verified deploy as the base (test 4)', async () => {
    start({ [INDEX]: template({ d: 'D0', e: 'E0' }) });
    await seed();

    const deployed = template({ d: 'D1', e: 'E0' });
    const source = repo.commit('main', { [INDEX]: deployed }, 'Change D');
    deploy({ [INDEX]: deployed }, source, [INDEX]);

    // After the deploy, main changes D again and live edits E.
    repo.commit(
      'main',
      { [INDEX]: template({ d: 'D2', e: 'E0' }) },
      'Change D again',
    );
    repo.commit(
      'live-mirror',
      { [INDEX]: template({ d: 'D1', e: 'E1' }) },
      shopify(),
    );

    const run = merger();
    const result = await run.run();
    expect(result.hasErrors).toBe(false);
    expect(run.baseSources.get(INDEX)).toMatch(/verified deploy/);
    expect(repo.read(INDEX, 'main').sections.hero.settings).toEqual({
      d: 'D2',
      e: 'E1',
    });
  });

  it('ignores a deploy whose copy differs from main, or that has no trailers', async () => {
    start({ [INDEX]: template({ d: 'D0' }), [PAGE]: template({ p: 'P0' }) });
    await seed();

    const source = repo.commit(
      'main',
      { [INDEX]: template({ d: 'D1' }), [PAGE]: template({ p: 'P1' }) },
      'Change D and P',
    );
    // A transformed copy of the index template, and a deploy without trailers.
    deploy({ [INDEX]: template({ d: 'D1-transformed' }) }, source, [INDEX]);
    repo.commit(
      'live-mirror',
      { [PAGE]: template({ p: 'P1' }) },
      'Sync from production: no provenance',
    );

    const run = merger();
    await run.run();
    expect(run.baseSources.get(INDEX)).toMatch(/the baseline/);
    expect(run.baseSources.get(PAGE)).toMatch(/the baseline/);
  });

  it('keeps an older source for unchanged paths, so a later deploy still wins for them', async () => {
    start({
      [INDEX]: template({ x: 'X0' }),
      [PAGE]: template({ p: 'P0', q: 'Q0' }),
    });
    await seed();
    const seededAt = repo.head('live-mirror');

    // Only the index template changes on live: the page keeps its seeded source.
    repo.commit('live-mirror', { [INDEX]: template({ x: 'X1' }) }, shopify());
    await sync();
    const index = repo.read(BASELINE_INDEX, 'main');
    expect(index.paths[PAGE].source).toBe(seededAt);
    expect(index.paths[INDEX].source).toBe(repo.head('live-mirror'));

    // Deploy the page, then main and live both move on.
    const deployed = template({ p: 'P1', q: 'Q0' });
    const source = repo.commit('main', { [PAGE]: deployed }, 'Change P');
    deploy({ [PAGE]: deployed }, source, ['templates/']);
    repo.commit(
      'main',
      { [PAGE]: template({ p: 'P2', q: 'Q0' }) },
      'Change P again',
    );
    repo.commit(
      'live-mirror',
      { [PAGE]: template({ p: 'P1', q: 'Q1' }) },
      shopify(),
    );

    expect((await sync()).hasErrors).toBe(false);
    expect(repo.read(PAGE, 'main').sections.hero.settings).toEqual({
      p: 'P2',
      q: 'Q1',
    });
  });

  it('parses deploy trailers', () => {
    expect(
      parseDeployTrailers(
        `Sync from production: x\n\nbody\n\nMain-Source-Commit: ${'a'.repeat(
          40,
        )}\nDeployed-Paths: templates/index.json,\n  locales/\nDeployed-Paths: config/settings_data.json`,
      ),
    ).toEqual({
      mainSource: 'a'.repeat(40),
      paths: ['templates/index.json', 'locales/', 'config/settings_data.json'],
    });
    expect(parseDeployTrailers('Sync from production: x')).toEqual({
      mainSource: null,
      paths: [],
    });
  });
});

describe('acceptance', () => {
  it('advances without a theme change, and an identical rerun writes nothing (test 5)', async () => {
    start({ [INDEX]: template({ x: 'X0' }) });
    await seed();

    // main already made the same change that live now makes.
    repo.commit('main', { [INDEX]: template({ x: 'X1' }) }, 'Same change');
    repo.commit('live-mirror', { [INDEX]: template({ x: 'X1' }) }, shopify());
    const before = repo.head();
    const result = await sync();
    expect(result.hasCommitted).toBe(true);
    expect(result.mergedFiles).toEqual([]);
    expect(result.baselinePaths).toEqual([INDEX]);
    expect(
      repo
        .changedFiles()
        .every((file) => file.startsWith('.github/live-mirror-baseline/')),
    ).toBe(true);
    expect(repo.message()).toContain('merge baseline only');
    expect(repo.read(BASELINE_INDEX, 'main').paths[INDEX].source).toBe(
      repo.head('live-mirror'),
    );
    expect(repo.read(baselineContentPath(INDEX), 'main')).toEqual(
      template({ x: 'X1' }),
    );
    expect(repo.head()).not.toBe(before);

    const after = repo.head();
    const rerun = await sync();
    expect(rerun.hasCommitted).toBe(false);
    expect(repo.head()).toBe(after);
  });

  it('records nothing for a repository without a baseline', async () => {
    start({ [INDEX]: template({ x: 'X0' }) });
    repo.commit('live-mirror', { [INDEX]: template({ x: 'X1' }) }, shopify());
    const result = await sync({ requireBaseline: false });
    expect(result.hasErrors).toBe(false);
    expect(repo.exists(BASELINE_INDEX)).toBe(false);
  });

  it('writes nothing when the merge leaves main unchanged', async () => {
    start({ [INDEX]: template({ x: 'X0' }) });
    // A file with another formatting than the formatter's.
    repo.commit(
      'main',
      { [INDEX]: JSON.stringify(template({ x: 'X0', dev: 1 })) },
      'Compact',
    );
    repo.commit('live-mirror', { [PAGE]: template({ p: 'P' }) }, shopify());
    const raw = repo.raw(INDEX, 'main');
    await sync({ requireBaseline: false, createNewFiles: true });
    expect(repo.raw(INDEX, 'main')).toBe(raw);
  });
});

describe('strict mode and the seed (test 6)', () => {
  it('stops without a baseline and publishes nothing', async () => {
    start({ [INDEX]: template({ x: 'X0' }) });
    repo.commit('live-mirror', { [INDEX]: template({ x: 'X1' }) }, shopify());
    const head = repo.head();
    const result = await sync();
    expect(result.hasErrors).toBe(true);
    expect(result.error).toBeInstanceOf(BaselineError);
    expect(repo.head()).toBe(head);
    expect(repo.git('status', '--porcelain').trim()).toBe('');
  });

  it('stops when a file on both branches has no entry', async () => {
    start({ [INDEX]: template({ x: 'X0' }) });
    await seed();
    repo.commit('main', { [PAGE]: template({ p: 'P' }) }, 'New page');
    repo.commit(
      'live-mirror',
      { [PAGE]: template({ p: 'P' }), [INDEX]: template({ x: 'X1' }) },
      shopify(),
    );
    const result = await sync();
    expect(result.hasErrors).toBe(true);
    expect(String(result.error)).toContain(PAGE);
    expect(repo.git('status', '--porcelain').trim()).toBe('');
    expect(repo.read(INDEX, 'main').sections.hero.settings.x).toBe('X0');
  });

  it('stops on a corrupt baseline even when it is not required', async () => {
    start({ [INDEX]: template({ x: 'X0' }) });
    await seed();
    repo.commit(
      'main',
      { [BASELINE_INDEX]: '{ "version": 1, "paths": 42 }' },
      'Break it',
    );
    repo.commit('live-mirror', { [INDEX]: template({ x: 'X1' }) }, shopify());
    const result = await sync({ requireBaseline: false });
    expect(result.hasErrors).toBe(true);
    expect(result.error).toBeInstanceOf(BaselineError);
  });

  it('reports differences without decisions, and changes nothing', async () => {
    start({ [INDEX]: template({ x: 'X0' }), [LOCALE]: { a: 'A' } });
    repo.commit(
      'main',
      { [INDEX]: template({ x: 'Xmain', dev: true }) },
      'Dev',
    );
    repo.commit('live-mirror', { [LOCALE]: { a: 'A', b: 'B' } }, shopify());
    const head = repo.head();
    const result = await merger().seed({ decisionsFile: null });
    expect(result.applied).toBe(false);
    expect(result.hasErrors).toBe(false);
    expect(
      result.differences.map((d) => `${d.file} ${d.pointer}`).sort(),
    ).toEqual([
      `${LOCALE} /b`,
      `${INDEX} /sections/hero/settings/dev`,
      `${INDEX} /sections/hero/settings/x`,
    ]);
    expect(result.report).toContain(`${INDEX}: 2 difference(s)`);
    expect(repo.head()).toBe(head);
    expect(repo.git('status', '--porcelain').trim()).toBe('');
  });

  it('applies decisions and records the baseline in one commit', async () => {
    start({ [INDEX]: template({ x: 'X0' }), [LOCALE]: { a: 'A' } });
    repo.commit(
      'main',
      { [INDEX]: template({ x: 'Xmain', dev: true }) },
      'Dev',
    );
    repo.commit(
      'live-mirror',
      { [LOCALE]: { a: 'A', b: 'B' }, [INDEX]: template({ x: 'Xlive' }) },
      shopify(),
    );
    const liveCommit = repo.head('live-mirror');
    const head = repo.head();
    const result = await merger().seed({
      decisions: {
        liveCommit: liveCommit.slice(0, 12),
        files: {
          [LOCALE]: 'take',
          [INDEX]: {
            '/sections/hero/settings': 'keep',
            '/sections/hero/settings/x': 'take',
          },
        },
      },
    });
    expect(result.hasErrors).toBe(false);
    expect(result.hasCommitted).toBe(true);
    expect(repo.git('rev-parse', 'main~1').trim()).toBe(head);
    expect(repo.read(LOCALE, 'main')).toEqual({ a: 'A', b: 'B' });
    expect(repo.read(INDEX, 'main').sections.hero.settings).toEqual({
      x: 'Xlive',
      dev: true,
    });
    expect(repo.read(BASELINE_INDEX, 'main').paths).toEqual({
      [INDEX]: { source: liveCommit, state: 'accepted' },
      [LOCALE]: { source: liveCommit, state: 'accepted' },
    });
    expect(repo.read(baselineContentPath(INDEX), 'main')).toEqual(
      template({ x: 'Xlive' }),
    );
    const message = repo.message();
    expect(message).toContain('Seed the merge baseline');
    expect(message).toContain(`${INDEX}: /sections/hero/settings/x`);
    expect(message).toContain(`Shopify-Source-Commit: ${liveCommit}`);
  });

  it('rejects incomplete, stale or mistyped decisions', async () => {
    start({ [INDEX]: template({ x: 'X0' }) });
    repo.commit(
      'live-mirror',
      { [INDEX]: template({ x: 'X1', y: 'Y' }) },
      shopify(),
    );
    const liveCommit = repo.head('live-mirror');

    const attempt = async (decisions: any) => {
      const result = await merger().seed({ decisions });
      expect(result.applied).toBe(false);
      expect(result.hasErrors).toBe(true);
      expect(result.error).toBeInstanceOf(SeedError);
      expect(repo.git('status', '--porcelain').trim()).toBe('');
      return String(result.error);
    };

    expect(
      await attempt({
        liveCommit,
        files: { [INDEX]: { '/sections/hero/settings/x': 'take' } },
      }),
    ).toContain(
      'no decision for templates/index.json /sections/hero/settings/y',
    );
    expect(
      await attempt({ liveCommit: 'abcdef1', files: { [INDEX]: 'keep' } }),
    ).toContain('live-mirror is now at');
    expect(
      await attempt({ liveCommit, files: { [INDEX]: 'keep', [PAGE]: 'take' } }),
    ).toContain('templates/page.json has a decision but no differences');
  });

  it('seeds through the command line', async () => {
    start({ [INDEX]: template({ x: 'X0' }) });
    repo.commit('live-mirror', { [INDEX]: template({ x: 'X1' }) }, shopify());
    const decisions = path.join(
      repo.root,
      '..',
      `decisions-${path.basename(repo.root)}.json`,
    );
    fs.writeFileSync(
      decisions,
      JSON.stringify({
        liveCommit: repo.head('live-mirror'),
        files: { [INDEX]: 'take' },
      }),
    );
    const log = jest.spyOn(console, 'log').mockImplementation(() => undefined);
    const warn = jest
      .spyOn(console, 'warn')
      .mockImplementation(() => undefined);
    const error = jest
      .spyOn(console, 'error')
      .mockImplementation(() => undefined);
    try {
      expect(
        await cli([
          'seed',
          '--root',
          repo.root,
          '--local',
          '--commit',
          '--no-validate',
          '--decisions',
          decisions,
        ]),
      ).toBe(0);
    } finally {
      log.mockRestore();
      warn.mockRestore();
      error.mockRestore();
      fs.rmSync(decisions, { force: true });
    }
    expect(repo.read(INDEX, 'main').sections.hero.settings.x).toBe('X1');
    expect(repo.exists(BASELINE_INDEX)).toBe(true);
  });
});

describe('commit messages (test 7)', () => {
  it('lists conflicts settled by the preferred side and always names the source commit', async () => {
    start({ [INDEX]: template({ title: 'Old' }) });
    await seed();
    repo.commit(
      'main',
      { [INDEX]: template({ title: 'Main title' }) },
      'Dev title',
    );
    repo.commit(
      'live-mirror',
      { [INDEX]: template({ title: 'Live title' }) },
      shopify('Bob'),
    );

    const result = await sync();
    expect(result.resolvedConflicts?.[INDEX]).toEqual([
      {
        path: 'sections.hero.settings.title',
        kind: 'both-changed',
        taken: 'theirs',
      },
    ]);
    const message = repo.message();
    expect(message).toContain('Conflicts settled by "preferred: theirs":');
    expect(message).toContain(
      `- ${INDEX}: sections.hero.settings.title (both sides changed it; kept live-mirror's)`,
    );
    expect(message).toContain(
      'Committed from shop: Test Shop\nTheme edited by: Bob',
    );
    expect(message).toContain(
      `Shopify-Source-Commit: ${repo.head('live-mirror')}`,
    );
  });

  it('keeps the locale safety net with a baseline', async () => {
    start({ [LOCALE]: { a: 'A', nested: { k: 'K' } } });
    await seed();
    // live deletes a key; the net keeps it and the next sync is stable.
    repo.commit(
      'live-mirror',
      { [LOCALE]: { a: 'A2', nested: {} } },
      shopify(),
    );
    await sync();
    expect(repo.read(LOCALE, 'main')).toEqual({ a: 'A2', nested: { k: 'K' } });
    repo.commit(
      'live-mirror',
      { [LOCALE]: { a: 'A3', nested: {} } },
      shopify(),
    );
    await sync();
    expect(repo.read(LOCALE, 'main')).toEqual({ a: 'A3', nested: { k: 'K' } });
  });
});
