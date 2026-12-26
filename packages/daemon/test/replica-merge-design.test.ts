/** How two sides of a design canvas are joined. */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { edit, joined, json, merge, named, text, tree, type Json, type Sides } from './replica-merge-kit.ts';

const CANVAS = 'project/canvas.json';
const board = (key: string): string => `project/${key}.dc.html`;
const html = (words: string): string => `<!doctype html><html><head></head><body><x-dc><div>${words}</div></x-dc></body></html>\n`;
const place = (x: number, more: Json = {}): Json => ({ x, y: 0, w: 800, h: 600, ...more });

const base = tree({
  [CANVAS]: {
    v: 3,
    title: 'App',
    launch: { view: 'canvas' },
    pages: [{ id: 'p1', name: 'Screens' }, { id: 'p2', name: 'Ideas' }],
    boards: { 'Home.dc.html': place(0, { title: 'Home', page: 'p1' }), 'Cart.dc.html': place(900, { title: 'Cart', page: 'p1' }), 'Pay.dc.html': place(1800, { title: 'Pay', page: 'p1' }) },
    order: ['Home.dc.html', 'Cart.dc.html', 'Pay.dc.html'],
    notes: { n1: { x: 0, y: 700, w: 200, h: 100, text: 'One' }, n2: { x: 300, y: 700, w: 200, h: 100, text: 'Two' } },
    designSystems: [],
  },
  [board('Home')]: html('home'),
  [board('Cart')]: html('cart'),
  [board('Pay')]: html('pay'),
});
const sides = (local: Record<string, unknown>, site: Record<string, unknown>): Sides => ({ type: 'design', base, local: edit(base, local), site: edit(base, site) });
const canvas = (change: (canvas: Json) => void) => ({ [CANVAS]: change });

test('an artboard moved here and retitled there', () => {
  const files = joined(sides(canvas((c) => void (c.boards['Home.dc.html'].x = 50)), canvas((c) => void (c.boards['Home.dc.html'].title = 'Start'))));
  assert.deepEqual(json(files, CANVAS).boards['Home.dc.html'], place(50, { title: 'Start', page: 'p1' }));
});

test('an artboard moved on both sides is a conflict that names the field', () => {
  const changed = sides(canvas((c) => void (c.boards['Home.dc.html'].x = 50)), canvas((c) => void (c.boards['Home.dc.html'].x = 70)));
  assert.deepEqual(named(merge(changed).conflicts), [`changed ${CANVAS} [boards.Home.dc.html.x]`]);
});

test('artboards and notes added on both sides are all there', () => {
  const add = (key: string, note: string) => ({
    ...canvas((c) => void ((c.boards[`${key}.dc.html`] = place(3000)), c.order.push(`${key}.dc.html`), (c.notes[note] = { x: 0, y: 0, w: 1, h: 1, text: note }))),
    [board(key)]: html(key),
  });
  const files = joined(sides(add('Mine', 'n3'), add('Site', 'n4')));
  assert.deepEqual(json(files, CANVAS).order.slice(3), ['Mine.dc.html', 'Site.dc.html']);
  assert.deepEqual(Object.keys(json(files, CANVAS).notes), ['n1', 'n2', 'n3', 'n4']);
});

test('a note brought to the front keeps its place among the notes', () => {
  const files = joined(sides(canvas((c) => void (c.notes = { n2: c.notes.n2, n1: c.notes.n1 })), canvas((c) => void (c.notes.n1.text = 'One!'))));
  assert.deepEqual(Object.entries(json(files, CANVAS).notes).map(([id, note]: [string, any]) => [id, note.text]), [['n2', 'Two'], ['n1', 'One!']]);
});

test('"both" adds the site\'s artboard beside this computer\'s, right after it in the order, marked and unlocked', () => {
  const changed = sides({ [board('Cart')]: html('mine') }, { [board('Cart')]: html('site'), ...canvas((c) => void (c.boards['Cart.dc.html'].locked = true)) });
  assert.deepEqual(merge(changed).conflicts, [{ path: board('Cart'), kind: 'changed', label: 'Cart', offers: ['both', 'mine', 'site'] }]);
  const { files } = merge(changed, [{ path: board('Cart'), use: 'both' }]);
  assert.match(text(files, board('Cart'))!, /mine/);
  assert.match(text(files, board('Cart-2'))!, /site/);
  assert.deepEqual(json(files, CANVAS).order, ['Home.dc.html', 'Cart.dc.html', 'Cart-2.dc.html', 'Pay.dc.html']);
  assert.deepEqual(json(files, CANVAS).boards['Cart-2.dc.html'], place(1780, { title: 'Cart (2)', page: 'p1' }));
});

test('an artboard deleted here and moved there is a conflict; both answers leave a whole canvas', () => {
  const changed = sides(
    { [board('Cart')]: null, ...canvas((c) => void (delete c.boards['Cart.dc.html'], c.order.splice(1, 1))) },
    canvas((c) => void (c.boards['Cart.dc.html'].y = 40)),
  );
  assert.deepEqual(merge(changed).conflicts, [{ path: board('Cart'), kind: 'deleted-here', label: 'Cart', offers: ['site', 'mine'] }]);
  const kept = merge(changed, [{ path: board('Cart'), use: 'site' }]).files;
  assert.deepEqual(json(kept, CANVAS).order, ['Home.dc.html', 'Cart.dc.html', 'Pay.dc.html']);
  assert.equal(json(kept, CANVAS).boards['Cart.dc.html'].y, 40);
  assert.ok(kept.has(board('Cart')));
  const gone = merge(changed, [{ path: board('Cart'), use: 'mine' }]).files;
  assert.deepEqual(json(gone, CANVAS).order, ['Home.dc.html', 'Pay.dc.html']);
  assert.equal(gone.has(board('Cart')), false);
});

test('a page deleted here stays while the other side put something on it', () => {
  const files = joined(sides(canvas((c) => void c.pages.pop()), canvas((c) => void (c.notes.n1.page = 'p2'))));
  assert.deepEqual(json(files, CANVAS).pages.map((page: Json) => page.id), ['p1', 'p2']);
});

test('how the canvas opens is one choice', () => {
  const changed = sides(canvas((c) => void (c.launch = { view: 'present' })), canvas((c) => void (c.launch = { view: 'canvas', page: 'p2' })));
  assert.deepEqual(named(merge(changed).conflicts), [`changed ${CANVAS} [launch]`]);
});

test('a design system copied into the canvas on both sides: the newer copy, whole', () => {
  const copy = (at: string, token: string) => ({
    ...canvas((c) => void c.designSystems.push({ namespace: 'Tide', title: 'Tide', copiedAt: at })),
    'project/ds/Tide/tokens.css': `:root { --a: ${token} }`,
    [`project/ds/Tide/${token}.md`]: token,
  });
  const files = joined(sides(copy('2026-05-01T00:00:00Z', 'old'), copy('2026-05-02T00:00:00Z', 'new')));
  assert.deepEqual([...files.keys()].filter((file) => file.includes('/ds/')), ['project/ds/Tide/new.md', 'project/ds/Tide/tokens.css']);
  assert.equal(json(files, CANVAS).designSystems[0].copiedAt, '2026-05-02T00:00:00Z');
});
