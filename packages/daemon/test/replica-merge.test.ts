/** The rules every artifact's files are joined by, on a page: an `index.html`, its files and its database. */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { bytes, edit, joined, json, merge, named, sameTree, text, tree, type Sides } from './replica-merge-kit.ts';

const base = tree({
  'index.html': '<title>Trip</title>\n',
  'style.css': 'body {}\n',
  'photo.png': new Uint8Array([137, 80, 78, 71, 0, 1]),
  'db/trip/plan.json': { title: 'Trip', days: { mon: 'Walk', tue: 'Rest' }, tags: ['a', 'b'] },
});
const sides = (local: Record<string, unknown>, site: Record<string, unknown>): Sides => ({ type: 'page', base, local: edit(base, local), site: edit(base, site) });

test('a file only one side changed, added or deleted is that side\'s, byte for byte', () => {
  const files = joined(sides({ 'style.css': 'p {}', 'notes.md': '# Mine' }, { 'index.html': '<title>Journey</title>', 'photo.png': null }));
  assert.equal(text(files, 'style.css'), 'p {}');
  assert.equal(text(files, 'notes.md'), '# Mine');
  assert.equal(text(files, 'index.html'), '<title>Journey</title>');
  assert.equal(files.has('photo.png'), false);
});

test('the same change on both sides is one change', () => {
  const both = { 'style.css': 'p {}', 'photo.png': null, 'new.js': '1;' };
  sameTree(joined(sides(both, both)), edit(base, both), 'both changes');
});

test('a file both sides changed is a conflict; this computer\'s version stands in for it, and an answer decides', () => {
  const changed = sides({ 'index.html': '<title>Mine</title>' }, { 'index.html': '<title>Site</title>', 'style.css': 'p {}' });
  const { files, conflicts } = merge(changed);
  assert.deepEqual(conflicts, [{ path: 'index.html', kind: 'changed', offers: ['mine', 'site'] }]);
  assert.equal(text(files, 'index.html'), '<title>Mine</title>');
  assert.equal(text(files, 'style.css'), 'p {}', 'the rest is joined');
  const answered = merge(changed, [{ path: 'index.html', use: 'site' }]);
  assert.deepEqual(answered.conflicts, []);
  assert.equal(text(answered.files, 'index.html'), '<title>Site</title>');
});

test('a file deleted on one side and changed on the other is a conflict: the edited version is offered first', () => {
  const changed = sides({ 'style.css': null, 'index.html': 'mine' }, { 'style.css': 'p {}', 'index.html': null });
  assert.deepEqual(merge(changed).conflicts, [
    { path: 'index.html', kind: 'deleted-there', offers: ['mine', 'site'] },
    { path: 'style.css', kind: 'deleted-here', offers: ['site', 'mine'] },
  ]);
  const { files } = merge(changed, [{ path: 'style.css', use: 'site' }, { path: 'index.html', use: 'site' }]);
  assert.equal(text(files, 'style.css'), 'p {}');
  assert.equal(files.has('index.html'), false);
});

test('a document of the database is joined by field, a list of plain values as one field', () => {
  const files = joined(
    sides(
      { 'db/trip/plan.json': (plan: any) => void ((plan.days.mon = 'Swim'), (plan.days.wed = 'Museum')) },
      { 'db/trip/plan.json': (plan: any) => void ((plan.title = 'Journey'), (plan.tags = ['c']), delete plan.days.tue) },
    ),
  );
  assert.equal(text(files, 'db/trip/plan.json'), '{"title":"Journey","days":{"mon":"Swim","wed":"Museum"},"tags":["c"]}\n');
});

test('a field both sides changed is a conflict that names it; the other fields are joined all the same', () => {
  const changed = sides(
    { 'db/trip/plan.json': (plan: any) => void ((plan.days.mon = 'Swim'), (plan.title = 'Mine'), (plan.tags = ['m'])) },
    { 'db/trip/plan.json': (plan: any) => void ((plan.days.mon = 'Sail'), (plan.days.tue = 'Read'), (plan.tags = ['s'])) },
  );
  assert.deepEqual(named(merge(changed).conflicts), ['changed db/trip/plan.json [days.mon, tags]']);
  const { files } = merge(changed, [{ path: 'db/trip/plan.json', use: 'site' }]);
  assert.deepEqual(json(files, 'db/trip/plan.json'), { title: 'Mine', days: { mon: 'Sail', tue: 'Read' }, tags: ['s'] });
});

test('a document that says what a side\'s says keeps that side\'s bytes', () => {
  const file = 'db/trip/plan.json';
  const loose = '{ "title": "Journey", "days": {"mon":"Walk","tue":"Rest"}, "tags": ["a","b"] }';
  const { files, merged } = merge({ type: 'page', base, local: edit(base, { [file]: written(base, file, '  ') }), site: edit(base, { [file]: loose }) });
  assert.equal(text(files, file), loose);
  assert.deepEqual(merged, []);
});

test('damaged JSON, and a document made on both sides, are whole files', () => {
  const changed = sides({ 'db/trip/plan.json': '{"title":', 'db/new.json': { a: 1 } }, { 'db/trip/plan.json': { title: 'Site' }, 'db/new.json': { b: 1 } });
  assert.deepEqual(named(merge(changed).conflicts), ['changed db/new.json', 'changed db/trip/plan.json']);
});

test('text that is not UTF-8 is a file like any other', () => {
  const broken = new Uint8Array([123, 255, 254, 125]);
  const files = joined(sides({ 'db/trip/plan.json': broken }, { 'style.css': 'p {}' }));
  assert.deepEqual(files.get('db/trip/plan.json'), broken);
});

test('a base that is not known makes every difference a conflict, never a silent choice', () => {
  const { conflicts } = merge({ type: 'page', base: new Map(), local: tree({ 'index.html': 'a', 'same.css': 'x' }), site: tree({ 'index.html': 'b', 'same.css': 'x' }) });
  assert.deepEqual(named(conflicts), ['changed index.html']);
});

test('an answer for a file that is not in conflict, or that the conflict does not offer, changes nothing', () => {
  const changed = sides({ 'index.html': 'mine' }, { 'index.html': 'site', 'style.css': 'p {}' });
  const output = merge(changed, [{ path: 'style.css', use: 'mine' }, { path: 'index.html', use: 'both' }, { path: 'no.txt', use: 'site' }]);
  assert.deepEqual(output, merge(changed));
});

test('keys such as __proto__ are data', () => {
  const file = 'db/trip/plan.json';
  const files = joined(sides({ [file]: '{"title":"Trip","days":{"mon":"Walk","tue":"Rest"},"tags":["a","b"],"__proto__":{"x":1}}' }, { [file]: (plan: any) => void (plan.title = 'T') }));
  assert.match(text(files, file)!, /"__proto__":\{"x":1\}/);
  assert.equal(({} as any).x, undefined);
});

/** A document of a tree laid out another way. */
function written(from: ReadonlyMap<string, Uint8Array>, file: string, space: string): Uint8Array {
  return bytes(JSON.stringify(json(from, file), null, space));
}
