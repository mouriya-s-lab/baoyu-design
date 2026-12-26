/** How two sides of a film are joined. */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { edit, joined, json, merge, named, tree, type Json, type Sides } from './replica-merge-kit.ts';

const mod = (name: string): string => `db/modules/${name}.json`;
const SCENES = mod('scenes.json');
const source = (text: string, kind = 'js'): Json => ({ kind, text });
const list = (value: Json): Json => source(`${JSON.stringify(value, null, 2)}\n`, 'json');
const scenes = (change: (film: Json) => void) => (doc: Json) => {
  const film = JSON.parse(doc.text);
  change(film);
  return list(film);
};
const film = (files: ReadonlyMap<string, Uint8Array>): Json => JSON.parse(json(files, SCENES).text);

const base = tree({
  'db/film/meta.json': { v: 1, title: 'Bakery', updatedAt: 10 },
  'db/film/script.json': { code: 'window.CUT = kit.scenes();' },
  [SCENES]: list({ v: 1, fps: 30, width: 1920, scenes: [{ id: 'oven', name: 'Oven', dur: 5 }, { id: 'order', name: 'Order', dur: 4 }, { id: 'end', name: 'End', dur: 2 }] }),
  [mod('scene-oven.js')]: source('oven'),
  [mod('scene-order.js')]: source('order'),
  [mod('scene-end.js')]: source('end'),
  [mod('shared.js')]: source('shared'),
  [mod('data.js~1')]: source('part one'),
  [mod('data.js~2')]: source('part two'),
});
const sides = (local: Record<string, unknown>, site: Record<string, unknown>): Sides => ({ type: 'motion', base, local: edit(base, local), site: edit(base, site) });

test('two source files, one changed on each side', () => {
  const files = joined(sides({ [mod('scene-oven.js')]: source('mine') }, { [mod('shared.js')]: source('site') }));
  assert.deepEqual([json(files, mod('scene-oven.js')).text, json(files, mod('shared.js')).text], ['mine', 'site']);
});

test('one source file changed on both sides is a conflict: its text is one field', () => {
  const changed = sides({ [mod('shared.js')]: source('mine') }, { [mod('shared.js')]: source('site') });
  assert.deepEqual(merge(changed).conflicts, [{ path: mod('shared.js'), kind: 'changed', label: 'shared.js', fields: ['text'], offers: ['mine', 'site'] }]);
});

test('the scene list is joined as a list: lengths, names, new scenes', () => {
  const files = joined(
    sides(
      { [SCENES]: scenes((f) => void ((f.scenes[0].dur = 7), f.scenes.splice(1, 0, { id: 'mine', name: 'Mine', dur: 1 }))), [mod('scene-mine.js')]: source('m') },
      { [SCENES]: scenes((f) => void ((f.scenes[0].name = 'The oven'), (f.fps = 60), f.scenes.pop())), [mod('scene-end.js')]: null },
    ),
  );
  assert.deepEqual(film(files), { v: 1, fps: 60, width: 1920, scenes: [{ id: 'oven', name: 'The oven', dur: 7 }, { id: 'mine', name: 'Mine', dur: 1 }, { id: 'order', name: 'Order', dur: 4 }] });
  assert.ok(json(files, SCENES).text.startsWith('{\n  "v": 1'), 'laid out as it was');
  assert.equal(files.has(mod('scene-end.js')), false);
});

test('a scene\'s length changed on both sides is a conflict that names the scene', () => {
  const changed = sides({ [SCENES]: scenes((f) => void (f.scenes[1].dur = 6)) }, { [SCENES]: scenes((f) => void (f.scenes[1].dur = 8)) });
  assert.deepEqual(named(merge(changed).conflicts), [`changed ${SCENES} [scenes.order.dur]`]);
  assert.equal(film(merge(changed, [{ path: SCENES, use: 'site' }]).files).scenes[1].dur, 8);
});

test('a scene deleted here and rewritten there: its record follows the answer for its file', () => {
  const changed = sides({ [SCENES]: scenes((f) => void f.scenes.splice(1, 1)), [mod('scene-order.js')]: null }, { [mod('scene-order.js')]: source('better') });
  assert.deepEqual(merge(changed).conflicts, [{ path: mod('scene-order.js'), kind: 'deleted-here', label: 'Order', offers: ['site', 'mine'] }]);
  const kept = merge(changed, [{ path: mod('scene-order.js'), use: 'site' }]).files;
  assert.deepEqual(film(kept).scenes.map((scene: Json) => scene.id), ['oven', 'order', 'end']);
  assert.equal(json(kept, mod('scene-order.js')).text, 'better');
  const gone = merge(changed, [{ path: mod('scene-order.js'), use: 'mine' }]).files;
  assert.deepEqual(film(gone).scenes.map((scene: Json) => scene.id), ['oven', 'end']);
  assert.equal(gone.has(mod('scene-order.js')), false);
});

test('a file kept in parts comes from one side, never from both', () => {
  const changed = sides({ [mod('data.js~1')]: source('mine') }, { [mod('data.js~2')]: null, [mod('data.js~3')]: source('site') });
  assert.equal(merge(changed).conflicts.length, 1);
  const { files } = merge(changed, [{ path: merge(changed).conflicts[0]!.path, use: 'site' }]);
  assert.deepEqual([...files.keys()].filter((file) => file.includes('data.js')), [mod('data.js~1'), mod('data.js~3')]);
  assert.equal(json(files, mod('data.js~1')).text, 'part one');
});

test('another version of the film comes and goes as one, and its mark with the last one', () => {
  const version = { 'db/versions/vnight.json': { v: 1, name: 'Night', n: 2 }, 'db/version-modules/vnight.shared.js.json': { ...source('v'), of: 'vnight' }, 'db/film/versions.json': { v: 1 } };
  const start = edit(base, version);
  const gone = Object.fromEntries(Object.keys(version).map((file) => [file, null]));
  const changed = { type: 'motion', base: start, local: edit(start, gone), site: edit(start, { 'db/version-modules/vnight.shared.js.json': source('better') }) };
  assert.deepEqual(merge(changed).conflicts, [{ path: 'db/versions/vnight.json', kind: 'deleted-here', label: 'Night', offers: ['site', 'mine'] }]);
  assert.deepEqual([...merge(changed, [{ path: 'db/versions/vnight.json', use: 'site' }]).files.keys()], [...start.keys()].sort());
  const files = joined({ type: 'motion', base: start, local: edit(start, gone), site: edit(start, { 'db/versions/vday.json': { v: 1, name: 'Day', n: 3 } }) });
  assert.deepEqual([...files.keys()].filter((file) => file.includes('version')), ['db/film/versions.json', 'db/versions/vday.json'], 'a version is left, so the mark is');
});

test('when the film was last changed never conflicts', () => {
  const at = (updatedAt: number, more: Json = {}) => ({ 'db/film/meta.json': { v: 1, title: 'Bakery', updatedAt, ...more } });
  assert.deepEqual(json(joined(sides(at(20, { title: 'Bread' }), at(30))), 'db/film/meta.json'), { v: 1, title: 'Bread', updatedAt: 30 });
});
