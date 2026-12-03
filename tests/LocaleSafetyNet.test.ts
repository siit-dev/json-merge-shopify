'use strict';

// End-to-end runs in throwaway git repositories: slow on loaded CI runners.
jest.setTimeout(60_000);

import GitMerger from '../src/git-integration/GitMerger';
import { localOptions, TestRepo } from './utils/test-repo';

// Test 11 of the live-mirror sync plan: live never deletes a translation key.

const LOCALE = 'locales/en.default.json';
const TEMPLATE = 'templates/page.json';

let repo: TestRepo;
afterEach(() => repo?.remove());

/**
 * The shape of dardart's f5c7aa6: the previous sync commit on `main` already
 * holds main's undeployed work, and it is newer than any deploy, so the
 * (legacy) base equals `main` for both files.
 */
const buildSyncCommitAsBase = () => {
  repo = new TestRepo();
  const locale0 = {
    general: { title: 'Shop' },
    products: { facets: { filter: 'Filter', count: '{{ count }}' } },
    sections: { collections: { title: 'Collections' } },
  };
  const template0 = {
    sections: {
      main: { type: 'main-page', settings: {} },
      faq: { type: 'faq', settings: { heading: 'FAQ' } },
    },
    order: ['main', 'faq'],
  };
  repo.commit('main', { [LOCALE]: locale0, [TEMPLATE]: template0 }, 'Theme');
  repo.git('branch', 'live-mirror', 'main');

  // Undeployed developer work: two new keys, one of them nested.
  const localeMain = JSON.parse(JSON.stringify(locale0));
  localeMain.products.facets.active_filters_count_wrapped = '({{ count }})';
  localeMain.sections.collections.no_collections = 'No collections';
  repo.commit('main', { [LOCALE]: localeMain }, 'Add filter copy');

  // A sync commit that rewrote both files (formatting only) becomes the base.
  repo.commit(
    'main',
    {
      [LOCALE]: JSON.stringify(localeMain),
      [TEMPLATE]: JSON.stringify(template0),
    },
    '[AUTOMATED] Update JSON files from `live-mirror` branch',
  );

  // The merchant edits a value and adds a key; the FAQ section is removed.
  const localeLive = JSON.parse(JSON.stringify(locale0));
  localeLive.products.facets.count = 'Apply ({{ count }})';
  localeLive.general.new_live = 'New on live';
  const templateLive = {
    sections: { main: { type: 'main-page', settings: {} } },
    order: ['main'],
  };
  repo.commit(
    'live-mirror',
    { [LOCALE]: localeLive, [TEMPLATE]: templateLive },
    'Update from Shopify for theme test/live-mirror',
  );
};

it('keeps keys live-mirror dropped when the base equals main, and still takes live changes', async () => {
  buildSyncCommitAsBase();

  const merger = new GitMerger({ ...localOptions, gitRoot: repo.root });
  const result = await merger.run();
  expect(result.hasErrors).toBe(false);
  expect(result.hasConflict).toBe(false);
  expect(result.hasCommitted).toBe(true);

  const locale = repo.read(LOCALE, 'main');
  // Main's keys stay, nested ones too.
  expect(locale.products.facets.active_filters_count_wrapped).toBe(
    '({{ count }})',
  );
  expect(locale.sections.collections.no_collections).toBe('No collections');
  // Live's value change and live's new key arrive.
  expect(locale.products.facets.count).toBe('Apply ({{ count }})');
  expect(locale.general.new_live).toBe('New on live');
  // A restored key keeps its place next to its siblings.
  expect(Object.keys(locale.products.facets)).toEqual([
    'filter',
    'count',
    'active_filters_count_wrapped',
  ]);

  expect(result.restoredLocaleKeys).toEqual({
    [LOCALE]: [
      'products.facets.active_filters_count_wrapped',
      'sections.collections.no_collections',
    ],
  });

  // The kept keys are listed in the commit body.
  const message = repo.message();
  expect(message).toContain(
    'Kept translation keys that live-mirror no longer has (allowLocaleDeletionsFromLive is off):\n' +
      `- ${LOCALE}: products.facets.active_filters_count_wrapped\n` +
      `- ${LOCALE}: sections.collections.no_collections`,
  );

  // The same deletion in a template is still applied (the FAQ case).
  const template = repo.read(TEMPLATE, 'main');
  expect(template.sections.faq).toBeUndefined();
  expect(template.order).toEqual(['main']);
});

it('applies deletions from live-mirror with allowLocaleDeletionsFromLive', async () => {
  buildSyncCommitAsBase();

  const merger = new GitMerger({
    ...localOptions,
    gitRoot: repo.root,
    allowLocaleDeletionsFromLive: true,
  });
  const result = await merger.run();
  expect(result.hasErrors).toBe(false);
  expect(result.hasCommitted).toBe(true);

  const locale = repo.read(LOCALE, 'main');
  expect(locale.products.facets.active_filters_count_wrapped).toBeUndefined();
  expect(locale.sections.collections.no_collections).toBeUndefined();
  expect(locale.products.facets.count).toBe('Apply ({{ count }})');
  expect(result.restoredLocaleKeys).toEqual({});
  expect(repo.message()).not.toContain('Kept translation keys');
});

it('keeps a key main deleted deleted, and takes a key live added', async () => {
  repo = new TestRepo();
  const locale0 = { general: { title: 'Shop', old: 'Old copy' } };
  repo.commit('main', { [LOCALE]: locale0 }, 'Theme');
  // The last deploy is the base.
  repo.git('branch', 'production', 'main');
  repo.git('branch', 'live-mirror', 'main');

  repo.commit('main', { [LOCALE]: { general: { title: 'Shop' } } }, 'Drop old');
  repo.commit(
    'live-mirror',
    { [LOCALE]: { general: { title: 'Shop', old: 'Old copy', added: 'A' } } },
    'Update from Shopify for theme test/live-mirror',
  );

  const merger = new GitMerger({ ...localOptions, gitRoot: repo.root });
  const result = await merger.run();
  expect(result.hasErrors).toBe(false);
  expect(result.hasCommitted).toBe(true);

  expect(repo.read(LOCALE, 'main')).toEqual({
    general: { title: 'Shop', added: 'A' },
  });
  expect(result.restoredLocaleKeys).toEqual({});
});
