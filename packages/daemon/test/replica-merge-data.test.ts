/** How two sides of a dashboard are joined. */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { edit, joined, json, merge, named, tree, type Json, type Sides } from './replica-merge-kit.ts';

const base = tree({
  'db/dash/meta.json': { title: 'Sales', lang: 'en' },
  'db/dash/params.json': { params: { region: { label: 'Region', default: 'all' } } },
  'db/datasets/orders.json': { title: 'Orders', source: { kind: 'csv', url: 'a.csv' }, updated: { at: 1, by: 'Ada' } },
  'db/files/app.js.json': { text: 'draw();', edit: { by: 'Ada', byAt: 1 } },
  'db/files/index.html.json': { text: '<main></main>' },
  'db/drafts/d1.json': { kind: 'edit', by: 'Ada', at: 5, base: 'r1', editors: { ada: 1 } },
  'db/drafts/d1/files/app.js.json': { text: 'draw(2);' },
  'db/data/live.json': { at: '2026-01-01T00:00:00Z' },
  'db/data/team/plan.json': { rows: { r1: { owner: 'Ada', done: false } } },
});
const sides = (local: Record<string, unknown>, site: Record<string, unknown>): Sides => ({ type: 'data', base, local: edit(base, local), site: edit(base, site) });

test('a dataset renamed here and refreshed there', () => {
  const files = joined(
    sides(
      { 'db/datasets/orders.json': (d: Json) => void ((d.title = 'All orders'), (d.updated = { at: 3, by: 'Bo' })) },
      { 'db/datasets/orders.json': (d: Json) => void (d.updated = { at: 9, by: 'Cy' }) },
    ),
  );
  assert.deepEqual(json(files, 'db/datasets/orders.json'), { title: 'All orders', source: { kind: 'csv', url: 'a.csv' }, updated: { at: 9, by: 'Cy' } });
});

test('where the data comes from is one choice', () => {
  const change = (more: Json) => ({ 'db/datasets/orders.json': (d: Json) => void Object.assign(d.source, more) });
  assert.deepEqual(merge(sides(change({ url: 'b.csv' }), change({ kind: 'json' }))).conflicts, [
    { path: 'db/datasets/orders.json', kind: 'changed', label: 'Orders', fields: ['source'], offers: ['mine', 'site'] },
  ]);
});

test('a file\'s text is one field; who edited it last never conflicts', () => {
  const write = (text: string, at: number) => ({ 'db/files/app.js.json': { text, edit: { by: 'X', byAt: at } } });
  assert.deepEqual(named(merge(sides(write('mine', 2), write('site', 3))).conflicts), ['changed db/files/app.js.json [text]']);
  assert.equal(json(joined(sides(write('same', 2), write('same', 3))), 'db/files/app.js.json').edit.byAt, 3);
});

test('a draft published here and still written there is one conflict', () => {
  const changed = sides({ 'db/drafts/d1.json': null, 'db/drafts/d1/files/app.js.json': null }, { 'db/drafts/d1/files/app.js.json': { text: 'draw(3);' } });
  assert.deepEqual(named(merge(changed).conflicts), ['deleted-here db/drafts/d1.json']);
  const { files } = merge(changed, [{ path: 'db/drafts/d1.json', use: 'site' }]);
  assert.equal(json(files, 'db/drafts/d1/files/app.js.json').text, 'draw(3);');
  assert.equal([...merge(changed, [{ path: 'db/drafts/d1.json', use: 'mine' }]).files.keys()].some((file) => file.includes('drafts')), false);
});

test('two people in one draft: its record never conflicts', () => {
  const by = (id: string, at: number) => ({ 'db/drafts/d1.json': (d: Json) => void ((d.at = at), (d.editors[id] = at)), [`db/drafts/d1/files/${id}.css.json`]: { text: id } });
  assert.deepEqual(json(joined(sides(by('bo', 7), by('cy', 8))), 'db/drafts/d1.json'), { kind: 'edit', by: 'Ada', at: 8, base: 'r1', editors: { ada: 1, bo: 7, cy: 8 } });
});

test('what a live query answered last, and what the page reports of a visit: the later one', () => {
  const at = (time: string, rows: number) => ({ 'db/data/live.json': { at: time, rows }, 'db/data/users/u1/check.json': { at: time } });
  const files = joined(sides(at('2026-02-01T00:00:00Z', 1), at('2026-03-01T00:00:00Z', 2)));
  assert.deepEqual(json(files, 'db/data/live.json'), { at: '2026-03-01T00:00:00Z', rows: 2 });
});

test('saved rows are joined by field', () => {
  const row = (change: (row: Json) => void) => ({ 'db/data/team/plan.json': (doc: Json) => void change(doc.rows.r1) });
  assert.deepEqual(json(joined(sides(row((r) => void (r.owner = 'Bo')), row((r) => void (r.done = true)))), 'db/data/team/plan.json').rows.r1, { owner: 'Bo', done: true });
});
