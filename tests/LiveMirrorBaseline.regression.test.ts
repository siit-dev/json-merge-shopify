'use strict';

// End-to-end runs in throwaway git repositories: slow on loaded CI runners.
jest.setTimeout(60_000);

import GitMerger from '../src/git-integration/GitMerger';
import { TestRepo } from './utils/test-repo';
import { commitBaseline, page, runOptions } from './utils/baseline-fixtures';

// Tests 1-3 of the live-mirror sync plan. They fail on 1.0.42: its base for
// the second sync is the first sync commit on `main`, which already holds
// main's undeployed work, so that work looks deleted or edited on live.

const PAGE = 'templates/page.json';
const LOCALE = 'locales/en.default.json';
const SHOPIFY = 'Update from Shopify for theme test/live-mirror';

let repo: TestRepo;
afterEach(() => repo?.remove());

/** A theme deployed once, with a seeded baseline. */
const deployedTheme = (files: Record<string, any>) => {
  repo = new TestRepo();
  repo.commit('main', files, 'Theme');
  repo.git('branch', 'production', 'main');
  repo.git('branch', 'live-mirror', 'main');
  commitBaseline(repo, Object.keys(files));
};

const sync = async () => {
  const result = await new GitMerger(runOptions(repo)).run();
  expect(result.hasErrors).toBe(false);
  expect(result.hasConflict).toBeFalsy();
  return result;
};

it('1. keeps an undeployed key across two syncs of the same file', async () => {
  deployedTheme({ [PAGE]: page({ a: 'A0', b: 'B0' }) });
  // Undeployed developer work.
  repo.commit('main', { [PAGE]: page({ a: 'A0', b: 'B0', k: 'K' }) }, 'Add k');

  // Sync 1 genuinely changes the file.
  repo.commit('live-mirror', { [PAGE]: page({ a: 'A1', b: 'B0' }) }, SHOPIFY);
  await sync();
  expect(repo.read(PAGE, 'main').sections.main.settings).toEqual({
    a: 'A1',
    b: 'B0',
    k: 'K',
  });

  // Sync 2 follows another live edit.
  repo.commit('live-mirror', { [PAGE]: page({ a: 'A1', b: 'B1' }) }, SHOPIFY);
  await sync();
  expect(repo.read(PAGE, 'main').sections.main.settings).toEqual({
    a: 'A1',
    b: 'B1',
    k: 'K',
  });
});

it('2. keeps an undeployed value change and an undeployed template setting', async () => {
  deployedTheme({
    [LOCALE]: { general: { title: 'Shop', cta: 'Buy' } },
    [PAGE]: page({ a: 'A0' }),
  });
  repo.commit(
    'main',
    {
      [LOCALE]: { general: { title: 'Shop', cta: 'Buy now' } },
      [PAGE]: page({ a: 'A0', css_class: 'btn-broken-border' }),
    },
    'Undeployed copy and class',
  );

  repo.commit(
    'live-mirror',
    {
      [LOCALE]: { general: { title: 'Shop 1', cta: 'Buy' } },
      [PAGE]: page({ a: 'A1' }),
    },
    SHOPIFY,
  );
  await sync();

  repo.commit(
    'live-mirror',
    {
      [LOCALE]: { general: { title: 'Shop 2', cta: 'Buy' } },
      [PAGE]: page({ a: 'A2' }),
    },
    SHOPIFY,
  );
  await sync();

  expect(repo.read(LOCALE, 'main')).toEqual({
    general: { title: 'Shop 2', cta: 'Buy now' },
  });
  expect(repo.read(PAGE, 'main').sections.main.settings).toEqual({
    a: 'A2',
    css_class: 'btn-broken-border',
  });
});

it('3. removes a section live added then removed, and keeps unrelated main work', async () => {
  deployedTheme({ [PAGE]: page({ heading: 'Page' }) });
  repo.commit(
    'main',
    { [PAGE]: page({ heading: 'Page', css_class: 'btn-broken-border' }) },
    'Undeployed class',
  );

  const faq = { faq: { type: 'faq', settings: { title: 'FAQ' } } };
  repo.commit(
    'live-mirror',
    { [PAGE]: page({ heading: 'Page' }, faq) },
    SHOPIFY,
  );
  await sync();
  expect(repo.read(PAGE, 'main').sections.faq).toBeDefined();

  repo.commit('live-mirror', { [PAGE]: page({ heading: 'Page' }) }, SHOPIFY);
  await sync();

  const result = repo.read(PAGE, 'main');
  expect(result.sections.faq).toBeUndefined();
  expect(result.order).toEqual(['main']);
  expect(result.sections.main.settings).toEqual({
    heading: 'Page',
    css_class: 'btn-broken-border',
  });
});
