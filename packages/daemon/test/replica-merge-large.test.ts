/** Large artifacts are joined well within the time a person waits. */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { bytes, edit, json, merge, tree, written, type Json, type Sides, type Tree } from './replica-merge-kit.ts';

/** The time a join takes: the best of three, so another program on the computer does not count. */
function timed(sides: Sides): number {
  const times = [0, 1, 2].map(() => {
    const start = performance.now();
    merge(sides);
    return performance.now() - start;
  });
  return Math.min(...times);
}

test('a deck of 300 slides, every tenth written, ten moved, added and deleted on each side', () => {
  const ids = Array.from({ length: 300 }, (_, index) => `s${index}`);
  const slide = (id: string): string => `project/slides/${id}.html`;
  const html = (words: string): string => `<section class="slide"><h1>${words}</h1>${'<p>Some words on the slide.</p>'.repeat(200)}</section>\n`;
  const deck = { v: 4, title: 'Long', order: ids, sections: Object.fromEntries(ids.filter((_, index) => index % 10 === 0).map((id) => [`k${id}`, { description: id, start: id }])), faces: {}, designSystems: [], attachments: {} };
  const base = tree({ 'project/deck.json': deck, ...Object.fromEntries(ids.map((id) => [slide(id), html(id)])) });
  const side = (name: string, from: number): Tree => {
    const changes: Record<string, unknown> = {};
    const order = [...ids];
    for (let index = from; index < 300; index += 10) changes[slide(ids[index]!)] = html(`${name} ${index}`);
    for (let index = 0; index < 10; index++) {
      const [gone, moves] = [ids[index * 20 + from + 1]!, ids[index * 20 + from + 2]!];
      changes[slide(gone)] = null;
      order.splice(order.indexOf(gone), 1);
      order.splice(order.indexOf(moves), 1);
      order.splice(index * 7, 0, moves, `${name}${index}`);
      changes[slide(`${name}${index}`)] = html(name);
    }
    changes['project/deck.json'] = (value: Json) => void (value.order = order);
    return edit(base, changes);
  };
  const sides: Sides = { type: 'slides', base, local: side('mine', 3), site: side('site', 6) };
  const { files, conflicts } = merge(sides);
  assert.deepEqual(conflicts, []);
  assert.equal(json(files, 'project/deck.json').order.length, 300);
  const took = timed(sides);
  assert.ok(took < 1000, `${took.toFixed(0)} ms`);
});

test('a board of 5,000 elements, 500 changed and 100 raised, added and deleted on each side', () => {
  const ids = Array.from({ length: 5000 }, (_, index) => `e${index}`);
  const file = (id: string): string => `db/elements/${id}.json`;
  const note = (words: string): Json => ({ type: 'note', x: 0, y: 0, w: 200, h: 200, text: `${words}\nsome words to join`, color: 'yellow' });
  const base = tree({ 'db/board/meta.json': { v: 1, title: 'Large', order: ids }, ...Object.fromEntries(ids.map((id, index) => [file(id), index % 10 === 9 ? { type: 'arrow', from: ids[index - 1], to: ids[index - 2] } : note(id)])) });
  const side = (name: string, from: number): Tree => {
    const out = new Map(base);
    const [gone, raised, added] = [new Set<string>(), [] as string[], [] as string[]];
    // Both sides write the words of every tenth element, each in its own way.
    for (let index = 5; index < 5000; index += 10) out.set(file(ids[index]!), bytes(written(file(''), { ...note(ids[index]!), text: from === 0 ? `${name} ${ids[index]}\nsome words to join` : `${ids[index]}\nsome words to join ${name}` })));
    for (let index = 0; index < 100; index++) {
      gone.add(ids[index * 50 + from]!);
      out.delete(file(ids[index * 50 + from]!));
      raised.push(ids[index * 50 + from + 1]!);
      added.push(`${name}${index}`);
      out.set(file(`${name}${index}`), bytes(written(file(''), note(name))));
    }
    out.set('db/board/meta.json', bytes(written('db/', { v: 1, title: 'Large', order: [...ids.filter((id) => !gone.has(id) && !raised.includes(id)), ...raised, ...added] })));
    return out;
  };
  const sides: Sides = { type: 'whiteboard', base, local: side('mine', 0), site: side('site', 10) };
  const { files, conflicts, merged } = merge(sides);
  assert.deepEqual(conflicts, []);
  assert.equal(json(files, 'db/board/meta.json').order.length, 5000);
  assert.equal(merged.length, 501, 'every text written on both sides, and the order');
  const took = timed(sides);
  assert.ok(took < 1000, `${took.toFixed(0)} ms`);
});

test('a board where 500 elements are deleted on one side and moved on the other: every one is asked about', () => {
  const ids = Array.from({ length: 5000 }, (_, index) => `e${index}`);
  const file = (id: string): string => `db/elements/${id}.json`;
  const base = tree({ 'db/board/meta.json': { v: 1, title: 'Large', order: ids }, ...Object.fromEntries(ids.map((id, index) => [file(id), index % 10 === 9 ? { type: 'arrow', from: ids[index - 1], to: ids[index - 2] } : { type: 'note', x: 0, y: 0, w: 9, h: 9, text: id }])) });
  const asked = ids.filter((_, index) => index % 10 === 8);
  const gone = new Set([...asked, ...ids.filter((_, index) => index % 10 === 9)]);
  const local = edit(base, { ...Object.fromEntries([...gone].map((id) => [file(id), null])), 'db/board/meta.json': (meta: Json) => void (meta.order = ids.filter((id) => !gone.has(id))) });
  const site = edit(base, Object.fromEntries(asked.map((id) => [file(id), (note: Json) => void (note.x = 5)])));
  const sides: Sides = { type: 'whiteboard', base, local, site };
  assert.equal(merge(sides).conflicts.length, 500);
  const took = timed(sides);
  assert.ok(took < 1000, `${took.toFixed(0)} ms`);
});
