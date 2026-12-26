/** Many conflicts of a workbook as the ranges they fill, and what an answer's path names. */

import './helpers.ts';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { conflictNames, conflictsAt, joinByHand, shownConflicts } from '../src/replica/conflicts.ts';
import type { KeptConflict } from '../src/replica/store.ts';

const letters = (n: number): string => (n > 26 ? letters(Math.floor((n - 1) / 26)) : '') + String.fromCharCode(65 + ((n - 1) % 26));
const cell = (row: number, column: number, over: Partial<KeptConflict> = {}, sheet = 's1', name = 'Costs'): KeptConflict => ({
  path: `sheet/edits.jsonl#${sheet}/r${row}/c${column}`, kind: 'changed', label: `${name}!${letters(column)}${row}`, fields: ['value'], offers: ['mine', 'site'],
  files: { base: null, local: 'l', site: 's' }, etags: { base: null, local: '1', site: '2' }, ...over,
} as KeptConflict);
const range = (top: number, bottom: number, left: number, right: number, sheet = 's1', name = 'Costs'): KeptConflict[] =>
  Array.from({ length: bottom - top + 1 }, (_, r) => Array.from({ length: right - left + 1 }, (_, c) => cell(top + r, left + c, {}, sheet, name))).flat();
const labels = (conflicts: readonly KeptConflict[]): (string | undefined)[] => shownConflicts(conflicts).map(({ conflict }) => conflict.label);

test('a few cells are shown one by one, many as the rectangles they fill', () => {
  assert.deepEqual(labels(range(1, 3, 1, 4)).length, 12);
  // Two pastes, one past column Z, a cell of its own, and one of another sheet with few.
  const all = [...range(1, 5, 1, 3), ...range(9, 10, 26, 28), cell(20, 2), cell(1, 1, {}, 's2', 'Plan')];
  assert.deepEqual(labels(all), ['Costs!A1:C5', 'Costs!Z9:AB10', 'Costs!B20', 'Plan!A1']);
  assert.deepEqual(shownConflicts(all).map(({ of }) => of.length), [15, 6, 1, 1]);
  // Rows that are not as wide are ranges of their own, and a hole splits one; every cell is in exactly one.
  const uneven = [...range(1, 4, 1, 3), ...range(5, 6, 1, 2), ...range(7, 7, 1, 1), ...range(7, 7, 3, 4)];
  assert.deepEqual(labels(uneven), ['Costs!A1:C4', 'Costs!A5:B6', 'Costs!A7', 'Costs!C7:D7']);
  assert.equal(shownConflicts(uneven).flatMap(({ of }) => of).length, new Set(uneven).size);
});

test('cells with other answers, and what is no cell, are not put into a range', () => {
  const only = cell(2, 2, { offers: ['mine'] });
  const doc: KeptConflict = { ...cell(1, 1), path: 'doc/tabs/t1.json#b1', label: 'Costs!A1' };
  const table: KeptConflict = { ...cell(1, 1), path: 'sheet/edits.jsonl#s1/table/t1', label: 'Costs' };
  const all = [doc, ...range(4, 8, 1, 3), only, table];
  assert.deepEqual(labels(all), ['Costs!A1', 'Costs!A4:C8', 'Costs!B2', 'Costs']);
});

test('an answer names one conflict, a range, a file or all of them', () => {
  const all = [cell(20, 2), ...range(1, 5, 1, 3), { ...cell(1, 1), path: 'slides/1.html', label: 'Prices' }, { ...cell(1, 1), path: 'doc/doc.json#name', label: 'Plan' }];
  const at = (path: string): [number, number] => {
    const { of, reach } = conflictsAt(path, all);
    return [of.length, reach];
  };
  const shown = shownConflicts(all)[1]!.conflict;
  assert.match(shown.path, /^sheet\/edits\.jsonl#s1\/cells\/r1\.\.r5\/c1\.\.c3$/);
  assert.deepEqual([at('slides/1.html'), at(all[0]!.path), at(shown.path), at('sheet/edits.jsonl'), at('doc/doc.json'), at('all')], [[1, 0], [1, 0], [15, 1], [16, 2], [1, 2], [18, 3]]);
  assert.deepEqual(at('sheet/edits.jsonl#s1/cells/r1..r9/c1..c3')[0], 0);
  assert.deepEqual(at('nothing.html')[0], 0);
});

test('a sentence names the first few, and says how each kind is joined by hand', () => {
  const some = range(1, 1, 1, 8);
  assert.equal(conflictNames(some), 'Costs!A1, Costs!B1, Costs!C1, Costs!D1, Costs!E1 and 3 more');
  assert.match(joinByHand([{ ...cell(1, 1), path: 'notes.md' }]), /^write the joined file/);
  assert.match(joinByHand(some), /^make the joined words or cells with the type's own actions/);
  assert.match(joinByHand([...some, { ...cell(1, 1), path: 'notes.md' }]), /^write the joined file at the conflict's path, or for a path with "#" make/);
});
