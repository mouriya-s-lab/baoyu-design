/** How two sides of a board are joined. */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { edit, joined, json, merge, named, tree, type Json, type Sides } from './replica-merge-kit.ts';

const META = 'db/board/meta.json';
const element = (id: string): string => `db/elements/${id}.json`;
const note = (words: string, more: Json = {}): Json => ({ type: 'note', x: 0, y: 0, w: 200, h: 200, text: words, color: 'yellow', ...more });

const base = tree({
  [META]: { v: 1, title: 'Retro', order: ['n1', 'n2', 'a1', 's1'] },
  [element('n1')]: note('Ship the thing\nThen rest'),
  [element('n2')]: note('Fix the build'),
  [element('a1')]: { type: 'arrow', from: 'n1', to: 'n2', label: 'then' },
  [element('s1')]: { type: 'shape', shape: 'cloud', x: 9, y: 9, w: 50, h: 50, text: '' },
  'db/paint/s1~ada.json': { brushed: { a: [1, 2] }, recolored: {} },
});
const sides = (local: Record<string, unknown>, site: Record<string, unknown>): Sides => ({ type: 'whiteboard', base, local: edit(base, local), site: edit(base, site) });
const without = (id: string, more: Record<string, unknown> = {}) => ({ [element(id)]: null, [META]: (meta: Json) => void (meta.order = meta.order.filter((each: string) => each !== id)), ...more });

test('a sticky moved here and recolored there', () => {
  const files = joined(sides({ [element('n1')]: (n: Json) => void (n.x = 40) }, { [element('n1')]: (n: Json) => void (n.color = 'pink') }));
  assert.deepEqual(json(files, element('n1')), note('Ship the thing\nThen rest', { x: 40, color: 'pink' }));
});

test('a sticky moved on both sides is a conflict named by its words', () => {
  const changed = sides({ [element('n1')]: (n: Json) => void (n.x = 40) }, { [element('n1')]: (n: Json) => void (n.x = 60) });
  assert.deepEqual(merge(changed).conflicts, [{ path: element('n1'), kind: 'changed', label: 'Ship the thing Then rest', fields: ['x'], offers: ['mine', 'site'] }]);
});

test('two edits of one sticky\'s words are joined as the editor joins them', () => {
  const files = joined(sides({ [element('n1')]: (n: Json) => void (n.text = 'Ship the thing\nThen rest well') }, { [element('n1')]: (n: Json) => void (n.text = 'Ship the big thing\nThen rest') }));
  assert.equal(json(files, element('n1')).text, 'Ship the big thing\nThen rest well');
  const same = joined(sides({ [element('n2')]: (n: Json) => void (n.text = 'Fix the tests') }, { [element('n2')]: (n: Json) => void (n.text = 'Fix the docs') }));
  assert.match(json(same, element('n2')).text, /docs[^]*tests/, 'the same words changed twice: both lines, the site\'s first');
});

test('elements added on both sides stand in the drawing order; what is worked out never conflicts', () => {
  const add = (id: string, words: Json) => ({ [element(id)]: note(id), [META]: (meta: Json) => void meta.order.push(id), [element('n1')]: (n: Json) => void (n.words = words) });
  const files = joined(sides(add('zz', { a: 1 }), add('bb', { b: 1 })));
  assert.deepEqual(json(files, META).order, ['n1', 'n2', 'a1', 's1', 'bb', 'zz']);
});

test('an element deleted here and changed there is a conflict; its paint and its place follow the answer', () => {
  const changed = sides({ ...without('s1'), 'db/paint/s1~ada.json': null }, { 'db/paint/s1~ada.json': { brushed: { a: [1, 2], b: [3] }, recolored: {} } });
  assert.deepEqual(named(merge(changed).conflicts), [`deleted-here ${element('s1')}`]);
  const kept = merge(changed, [{ path: element('s1'), use: 'site' }]).files;
  assert.deepEqual(json(kept, META).order, ['n1', 'n2', 'a1', 's1']);
  assert.deepEqual(json(kept, 'db/paint/s1~ada.json').brushed, { a: [1, 2], b: [3] });
  const gone = merge(changed, [{ path: element('s1'), use: 'mine' }]).files;
  assert.deepEqual([...gone.keys()].filter((file) => file.includes('s1')), []);
  assert.deepEqual(json(gone, META).order, ['n1', 'n2', 'a1']);
});

test('a new arrow to an element the other side deleted: deleting it takes the arrow too, keeping it keeps both', () => {
  const changed = sides(
    { [element('a2')]: { type: 'arrow', from: 's1', to: 'n2' }, [META]: (meta: Json) => void meta.order.push('a2') },
    { ...without('s1'), 'db/paint/s1~ada.json': null },
  );
  assert.deepEqual(named(merge(changed).conflicts), [`deleted-there ${element('s1')}`]);
  const gone = merge(changed, [{ path: element('s1'), use: 'site' }]).files;
  assert.equal(gone.has(element('a2')), false);
  assert.deepEqual(json(gone, META).order, ['n1', 'n2', 'a1']);
  assert.deepEqual(json(merge(changed, [{ path: element('s1'), use: 'mine' }]).files, META).order, ['n1', 'n2', 'a1', 's1', 'a2']);
});

test('a board\'s tools never conflict: the timer, a claim, the colors last used', () => {
  const files = joined(
    sides(
      { 'db/board/timer.json': { endsAt: 5 }, 'db/board/claim-x.json': { at: 1 }, 'db/board/inks.json': { colors: { '#f00': 1, '#0f0': 5 } } },
      { 'db/board/timer.json': { endsAt: 9 }, 'db/board/claim-x.json': { at: 2 }, 'db/board/inks.json': { colors: { '#f00': 3 } } },
    ),
  );
  assert.deepEqual(json(files, 'db/board/inks.json').colors, { '#f00': 3, '#0f0': 5 });
  assert.deepEqual(json(files, 'db/board/claim-x.json'), { at: 2 });
});

test('pages made on both sides are both there', () => {
  const page = (id: string, at: number) => ({ 'db/board/pages.json': { pages: { [id]: { name: id, at } } } });
  assert.deepEqual(Object.keys(json(joined(sides(page('p1', 1), page('p2', 2))), 'db/board/pages.json').pages).sort(), ['p1', 'p2']);
});
