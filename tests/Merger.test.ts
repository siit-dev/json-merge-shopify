'use strict';

import Merger from '../src/merger/Merger';
import { getFixtures, writeFixture } from './utils/get-fixtures';

it('merges objects correctly (settings_data.json)', () => {
  const { base, ours, theirs, expected } = getFixtures('merger/object');

  const merger = new Merger({
    ancestor: base,
    ours,
    theirs,
    preferred: 'theirs',
    filename: 'settings_data.json',
  });
  const result = merger.merge();
  const hasConflict = merger.hasConflicts();

  expect(result).toEqual(expected);
  expect(hasConflict).toBe(false);
});

it('merges objects correctly (object-2)', () => {
  const { base, ours, theirs, expected } = getFixtures('merger/object-2');

  const merger = new Merger({
    ancestor: base,
    ours,
    theirs,
    preferred: 'theirs',
    filename: 'index.json',
  });
  const result = merger.merge();
  const hasConflict = merger.hasConflicts();

  expect(result).toEqual(expected);
  expect(hasConflict).toBe(false);
});

it('merges arrays correctly (ours)', () => {
  const { base, ours, theirs, expected } = getFixtures(
    'merger/array',
    'expected-ours.json',
  );
  const merger = new Merger({
    ancestor: base,
    ours,
    theirs,
    preferred: 'ours',
    filename: 'settings_schema.json',
  });
  const result = merger.merge();
  const hasConflict = merger.hasConflicts();
  writeFixture(result, 'merger/array', 'result-ours.json');

  expect(result).toEqual(expected);
  expect(hasConflict).toBe(false);
});

it('merges arrays correctly (theirs)', () => {
  const { base, ours, theirs, expected } = getFixtures(
    'merger/array',
    'expected-theirs.json',
  );
  const merger = new Merger({
    ancestor: base,
    ours,
    theirs,
    preferred: 'theirs',
    filename: 'settings_schema.json',
  });
  const result = merger.merge();
  const hasConflict = merger.hasConflicts();
  writeFixture(result, 'merger/array', 'result-theirs.json');

  expect(result).toEqual(expected);
  expect(hasConflict).toBe(false);
});

// Test 8 of the live-mirror sync plan: `order` / `block_order` must not keep
// IDs of sections or blocks that are missing from the final result.
describe('order and block_order cleanup', () => {
  const serialize = (value: any) => JSON.parse(JSON.stringify(value));

  it('removes two adjacent missing section IDs', () => {
    const section = (heading: string) => ({
      type: 'text',
      settings: { heading },
    });
    const ancestor = {
      sections: { a: section('A'), d: section('D') },
      order: ['a', 'd'],
    };
    // Main's order references two adjacent sections it does not have.
    const ours = {
      sections: { a: section('A'), d: section('D') },
      order: ['d', 'x', 'y', 'a'],
    };
    const theirs = {
      sections: { a: section('A'), d: section('D'), e: section('E') },
      order: ['a', 'd', 'e'],
    };

    const result = serialize(
      new Merger({ ancestor, ours, theirs, preferred: 'theirs' }).merge(),
    );
    expect(result.order).not.toContain('x');
    expect(result.order).not.toContain('y');
    expect(result.order).toEqual(['a', 'd', 'e']);
  });

  it('removes blocks the merge set to undefined from block_order', () => {
    const block = (text: string) => ({ type: 'text', settings: { text } });
    const ancestor = {
      sections: {
        s: {
          type: 'main',
          blocks: {
            b1: block('1'),
            b2: block('2'),
            b3: block('3'),
            b4: block('4'),
          },
          block_order: ['b1', 'b2', 'b3', 'b4'],
        },
      },
      order: ['s'],
    };
    // Main edits b2 and b3 and reorders the blocks.
    const ours = serialize(ancestor);
    ours.sections.s.blocks.b2.settings.text = '2 (main)';
    ours.sections.s.blocks.b3.settings.text = '3 (main)';
    ours.sections.s.block_order = ['b4', 'b1', 'b2', 'b3'];
    // Live deletes the b2 and b3 blocks but still lists them, in a new order.
    const theirs = serialize(ancestor);
    delete theirs.sections.s.blocks.b2;
    delete theirs.sections.s.blocks.b3;
    theirs.sections.s.block_order = ['b2', 'b3', 'b1', 'b4'];

    const merged = new Merger({
      ancestor,
      ours,
      theirs,
      preferred: 'theirs',
    }).merge();
    const result = serialize(merged);
    expect(Object.keys(result.sections.s.blocks)).toEqual(['b1', 'b4']);
    expect(result.sections.s.block_order).toEqual(['b1', 'b4']);
  });

  it('checks block_order against the final blocks, whatever the key order', () => {
    const block = (text: string) => ({ type: 'text', settings: { text } });
    // `block_order` comes before `blocks`, so it is merged first.
    const ancestor = {
      sections: {
        s: {
          type: 'main',
          block_order: ['b1', 'b2'],
          blocks: { b1: block('1'), b2: block('2') },
        },
      },
      order: ['s'],
    };
    const ours = serialize(ancestor);
    ours.sections.s.block_order = ['b2', 'b1'];
    // Live adds two adjacent blocks.
    const theirs = serialize(ancestor);
    theirs.sections.s.blocks.n1 = block('new 1');
    theirs.sections.s.blocks.n2 = block('new 2');
    theirs.sections.s.block_order = ['b1', 'n1', 'n2', 'b2'];

    const result = serialize(
      new Merger({ ancestor, ours, theirs, preferred: 'theirs' }).merge(),
    );
    expect(Object.keys(result.sections.s.blocks)).toEqual([
      'b1',
      'b2',
      'n1',
      'n2',
    ]);
    expect(result.sections.s.block_order).toEqual(
      expect.arrayContaining(['b1', 'b2', 'n1', 'n2']),
    );
    expect(result.sections.s.block_order).toHaveLength(4);
  });
});
