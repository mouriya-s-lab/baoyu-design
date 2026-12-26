/** How two sides of a slide deck are joined. */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { edit, joined, json, merge, named, text, tree, type Json, type Sides } from './replica-merge-kit.ts';

const DECK = 'project/deck.json';
const slide = (id: string): string => `project/slides/${id}.html`;
const html = (title: string, body = ''): string => `<section class="slide"><h1>${title}</h1>${body}</section>\n`;

const base = tree({
  [DECK]: {
    v: 4,
    title: 'Ferry',
    cover: 'a',
    order: ['a', 'b', 'c', 'd'],
    sections: { intro: { start: 'a' }, body: { description: 'The middle', start: 'c' } },
    faces: {},
    moves: { b: 'fade' },
    designSystems: [],
    attachments: { b: ['plan.pdf'] },
  },
  'project/deck.css': '.slide {}\n',
  [slide('a')]: html('Alpha'),
  [slide('b')]: html('Beta'),
  [slide('c')]: html('Gamma'),
  [slide('d')]: html('Delta'),
});
const sides = (local: Record<string, unknown>, site: Record<string, unknown>): Sides => ({ type: 'slides', base, local: edit(base, local), site: edit(base, site) });
const deck = (change: (deck: Json) => void) => ({ [DECK]: change });
const order = (...ids: string[]) => deck((index) => void (index.order = ids));

test('slides added, moved and deleted on both sides', () => {
  const files = joined(
    sides(
      { ...deck((index) => void (index.order = ['a', 'x', 'b', 'c', 'd'])), [slide('x')]: html('New here') },
      { ...deck((index) => void (index.order = ['a', 'c', 'b', 'y'])), [slide('d')]: null, [slide('y')]: html('New there') },
    ),
  );
  assert.deepEqual(json(files, DECK).order, ['a', 'c', 'x', 'b', 'y'], 'x and c both came between a and b');
  assert.equal(files.has(slide('d')), false);
});

test('two slides inserted at one place stand in the same order whichever side is which', () => {
  const [mine, site] = [{ ...order('a', 'y', 'b', 'c', 'd'), [slide('y')]: html('Y') }, { ...order('a', 'x', 'b', 'c', 'd'), [slide('x')]: html('X') }];
  assert.deepEqual(json(joined(sides(mine, site)), DECK).order, ['a', 'x', 'y', 'b', 'c', 'd']);
  assert.deepEqual(json(joined(sides(site, mine)), DECK).order, ['a', 'x', 'y', 'b', 'c', 'd']);
});

test('a slide both sides moved to different places is a conflict on the order', () => {
  const changed = sides(order('b', 'c', 'd', 'a'), order('b', 'a', 'c', 'd'));
  assert.deepEqual(named(merge(changed).conflicts), [`changed ${DECK} [order]`]);
  assert.deepEqual(json(merge(changed, [{ path: DECK, use: 'site' }]).files, DECK).order, ['b', 'a', 'c', 'd']);
});

test('the title and another field changed on two sides are both kept; the same field is a conflict', () => {
  const files = joined(sides(deck((index) => void (index.title = 'Mine')), deck((index) => void (index.cover = 'c'))));
  assert.deepEqual([json(files, DECK).title, json(files, DECK).cover], ['Mine', 'c']);
  const changed = sides(deck((index) => void (index.title = 'Mine')), deck((index) => void (index.title = 'Site')));
  assert.deepEqual(merge(changed).conflicts, [{ path: DECK, kind: 'changed', label: 'Mine', fields: ['title'], offers: ['mine', 'site'] }]);
});

test('a slide both sides changed is a conflict named by its title', () => {
  const changed = sides({ [slide('b')]: html('Beta', '<p>mine</p>') }, { [slide('b')]: html('Beta', '<p>site</p>') });
  assert.deepEqual(merge(changed).conflicts, [{ path: slide('b'), kind: 'changed', label: 'Beta', offers: ['both', 'mine', 'site'] }]);
});

test('"both" keeps this computer\'s slide and adds the site\'s right after it, marked', () => {
  const changed = sides({ [slide('b')]: html('Beta', '<p>mine</p>') }, { [slide('b')]: html('Beta', '<p>site</p>').replace('<section', '<section id="b"'), ...deck((index) => void (index.attachments.b = ['site.pdf'])) });
  const { files, conflicts } = merge(changed, [{ path: slide('b'), use: 'both' }]);
  assert.deepEqual(conflicts, []);
  const index = json(files, DECK);
  assert.deepEqual(index.order, ['a', 'b', 'b-2', 'c', 'd']);
  assert.match(text(files, slide('b'))!, /mine/);
  assert.match(text(files, slide('b-2'))!, /^<section id="b-2".*Beta \(2\)<\/h1><p>site/, 'the copy goes by its own id');
  assert.deepEqual(index.attachments, { b: ['site.pdf'], 'b-2': ['site.pdf'] });
  assert.equal(index.moves['b-2'], 'fade');
});

test('a slide deleted here and edited there: keeping it puts it back in its place with what refers to it', () => {
  const changed = sides(
    { [slide('b')]: null, ...deck((index) => void ((index.order = ['c', 'a', 'd']), (index.moves = {}), (index.attachments = {}))) },
    { [slide('b')]: html('Beta', '<p>site</p>') },
  );
  assert.deepEqual(merge(changed).conflicts, [{ path: slide('b'), kind: 'deleted-here', label: 'Beta', offers: ['site', 'mine'] }]);
  const kept = merge(changed, [{ path: slide('b'), use: 'site' }]).files;
  assert.deepEqual(json(kept, DECK).attachments, { b: ['plan.pdf'] });
  assert.deepEqual(json(kept, DECK).moves, { b: 'fade' });
  assert.ok(json(kept, DECK).order.includes('b'));
  const deleted = merge(changed, [{ path: slide('b'), use: 'mine' }]).files;
  assert.equal(deleted.has(slide('b')), false);
  assert.deepEqual(json(deleted, DECK).order, ['c', 'a', 'd']);
  assert.deepEqual(json(deleted, DECK).attachments, {});
});

test('until it is answered, a deleted slide stays deleted and the index names no missing file', () => {
  const { files } = merge(sides({ [slide('c')]: null, ...deck((index) => void ((index.order = ['a', 'b', 'd']), (index.sections.body.start = 'd'))) }, { [slide('c')]: html('Gamma!') }));
  assert.deepEqual(json(files, DECK).order, ['a', 'b', 'd']);
  assert.equal(json(files, DECK).sections.body.start, 'd');
});

test('a section that begins at a deleted slide goes on from the next', () => {
  const files = joined(sides({ [slide('c')]: null, ...deck((index) => void ((index.order = ['a', 'b', 'd']), (index.sections.body.start = 'd'))) }, deck((index) => void (index.sections.body.description = 'New words'))));
  assert.deepEqual(json(files, DECK).sections.body, { description: 'New words', start: 'd' });
});

test('the index is written as the editor writes it', () => {
  const files = joined(sides(deck((index) => void (index.title = 'Mine')), deck((index) => void (index.attachments.a = ['x']))));
  const said = text(files, DECK)!;
  assert.ok(said.startsWith('{\n  "v": 4,\n  "title": "Mine",\n  "cover": "a",\n  "order": [\n'));
  assert.ok(said.endsWith('}\n'));
});

test('versions and import marks never conflict', () => {
  const files = joined(sides(deck((index) => void ((index.v = 5), (index.title = 'M'))), deck((index) => void ((index.v = 6), (index.createdOnFiles = { v: 1, at: '2026-01-01T00:00:00Z' })))));
  assert.equal(json(files, DECK).v, 6);
});
