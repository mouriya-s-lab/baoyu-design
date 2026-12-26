/**
 * The join of two versions of a tab under random edits, made with the operations the page and the agents make: whatever
 * the two sides did, what each wrote is there, what was deleted stays gone, and every conflict takes either answer.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { applyOps, type Block, type DocState, docToDisk, isAtom, isText, newBlock, Refusal, type Session, settleFootnotes, shapeProblems, subtreeIds, walk } from '../src/index.ts';
import { mergeTab, type MergeSide } from '../src/merge.ts';

type Json = Record<string, unknown>;
type Random = () => number;

const seeded = (seed: number): Random => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const WORDS = 'lorem ipsum dolor sit amet 文档 离线 编辑 replay merge table 😀 word'.split(' ');
const START = `# Offline docs

The first paragraph of the doc, with **bold** and some words.[^1]

- one item
- two items
- three items

| Name | Value |
| --- | --- |
| alpha | 1 |
| beta | 2 |

> A quote to keep.

The last paragraph, long enough to be split in several places by several people.

[^1]: A note.`;

const startDoc = (): DocState =>
  applyOps({ rev: 1, blocks: [newBlock('paragraph', 'b.0')] }, [{ op: 'insert', target: { kind: 'root' }, side: 'end', source: { markdown: START } }], { sess: 'base', next: 1 }, {}).doc;

function randomOps(doc: DocState, random: Random): { ops: Json[]; suggest?: true } | null {
  const pick = <T>(list: readonly T[]): T => list[Math.floor(random() * list.length)]!;
  const text = () => Array.from({ length: 1 + Math.floor(random() * 3) }, () => pick(WORDS)).join(' ');
  const all = [...walk(doc.blocks)];
  const texts = all.filter(({ block }) => isText(block));
  const filled = texts.filter(({ block }) => block.inline!.length);
  const ofType = (type: Block['type']) => all.filter(({ block }) => block.type === type).map(({ block }) => block);
  const blocks = (...ids: string[]) => ({ kind: 'blocks', ids });
  const chars = (block: Block, most: number): Json => {
    const from = Math.floor(random() * block.inline!.length);
    const to = Math.min(block.inline!.length - 1, from + Math.floor(random() * most));
    return { kind: 'chars', range: [block.inline![from]!.id, block.inline![to]!.id] };
  };
  const kind = random() * 100;
  const some = filled.length ? pick(filled).block : null;
  if (kind < 38) return some && { ops: [{ op: 'insert', target: chars(some, 1), side: random() < 0.85 ? 'after' : 'before', source: { text: text() } }] };
  if (kind < 50) return some && { ops: [{ op: 'delete', target: chars(some, 8) }] };
  if (kind < 54) return some && { suggest: true, ops: [random() < 0.5 ? { op: 'delete', target: chars(some, 8) } : { op: 'insert', target: chars(some, 1), side: 'after', source: { text: text() } }] };
  if (kind < 63) return some && { ops: [{ op: 'split', target: chars(some, 1), side: 'after' }] };
  if (kind < 69) {
    const { block, siblings, index } = pick(texts);
    const next = siblings[index + 1];
    return next && isText(next) ? { ops: [{ op: 'join', target: blocks(block.id, next.id) }] } : null;
  }
  if (kind < 76) return some && { ops: [{ op: 'format', target: chars(some, 12), [random() < 0.7 ? 'add' : 'remove']: [{ type: pick(['bold', 'italic', 'strike']) }] }] };
  if (kind < 80) return { ops: [{ op: 'set', target: blocks(pick(texts).block.id), attrs: { style: pick(['heading1', 'heading2', null]) } }] };
  if (kind < 84) return { ops: [{ op: 'move', target: blocks(pick(doc.blocks).id), to: { target: blocks(pick(doc.blocks).id), side: pick(['before', 'after']) } }] };
  if (kind < 87) return doc.blocks.length < 4 ? null : { ops: [{ op: 'delete', target: blocks(pick(doc.blocks).id) }] };
  if (kind < 90) return { ops: [{ op: 'wrap', target: blocks(pick(all).block.id), in: { type: pick(['blockquote', 'list', 'orderedList']) } }] };
  if (kind < 92) {
    const around = [...ofType('blockquote'), ...ofType('list')];
    return around.length ? { ops: [{ op: 'unwrap', target: blocks(pick(around).id) }] } : null;
  }
  if (kind < 95) {
    const items = [...ofType('listItem'), ...ofType('tableRow')];
    return items.length ? { ops: [random() < 0.4 ? { op: 'delete', target: blocks(pick(items).id) } : { op: 'move', target: blocks(pick(items).id), to: { target: blocks(pick(items).id), side: 'after' } }] } : null;
  }
  if (kind < 95.4) {
    // Two cells of a row made one, as the page does it: the first is wider, and has the words of both.
    const row = pick([null, ...ofType('tableRow')]);
    if (!row || row.children!.length < 2) return null;
    const [cell, next] = row.children!;
    return { ops: [...next!.children!.map((block) => ({ op: 'move', target: blocks(block.id), to: { target: blocks(cell!.children!.at(-1)!.id), side: 'after' } })), { op: 'set', target: blocks(cell!.id), attrs: { colspan: 2 } }, { op: 'delete', target: blocks(next!.id) }] };
  }
  if (kind < 97) {
    // A column: a cell after the same one of each row.
    const tables = ofType('table').filter((table) => new Set(table.children!.map((row) => row.children!.length)).size === 1);
    if (!tables.length) return null;
    const rows = pick(tables).children!;
    const at = Math.floor(random() * rows[0]!.children!.length);
    return random() < 0.4
      ? { ops: rows.map((row) => ({ op: 'delete', target: blocks(row.children![at]!.id) })) }
      : { ops: rows.map((row) => ({ op: 'insert', target: blocks(row.children![at]!.id), side: 'after', source: { json: [{ type: 'cell', content: [{ type: 'paragraph', content: [{ type: 'text', text: pick(WORDS) }] }] }] } })) };
  }
  const markdown = pick([`## ${text()}\n\n${text()}`, `- ${text()}\n- ${text()}`, `| a | b |\n| --- | --- |\n| ${text()} | ${text()} |`, `> ${text()}`, `${text()}[^1]\n\n[^1]: ${text()}`]);
  return { ops: [{ op: 'insert', target: blocks(pick(doc.blocks).id), side: 'after', source: { markdown } }] };
}

const done: Record<string, number> = {};
let again = 0;
/** `count` random edits that took, by the session `sess`. */
function edited(from: DocState, sess: string, count: number, random: Random): DocState {
  const session: Session = { sess, next: 0 };
  let doc = from;
  for (let made = 0, tries = 0; made < count && tries < count * 8; tries++) {
    const next = randomOps(doc, random);
    if (!next) continue;
    try {
      const suggest = next.suggest ? { suggest: { id: `${sess}-s${tries}`, info: { by: sess, at: '2026-01-01T00:00:00.000Z' } } } : {};
      const result = applyOps(doc, next.ops, session, suggest);
      // The model takes some steps only a schema turns down: a side always has a doc the page can show.
      if (!result.changed || shapeProblems(result.doc.blocks).length) continue;
      doc = result.doc;
      made++;
      const name = `${next.suggest ? 'suggest ' : ''}${next.ops.some((op) => (op.attrs as Json | undefined)?.colspan) ? 'merge cells' : String(next.ops[0]!.op)}`;
      done[name] = (done[name] ?? 0) + 1;
    } catch (error) {
      if (!(error instanceof Refusal)) throw error;
    }
  }
  // As the server leaves a doc: no footnote number inside a note.
  settleFootnotes(doc.blocks);
  return doc;
}

const itemsOf = (doc: DocState): Map<string, string> => new Map([...walk(doc.blocks)].flatMap(({ block }) => (block.inline ?? []).map((item) => [item.id, block.id] as const)));
const parentsOf = (doc: DocState): Map<string, string | undefined> => new Map([...walk(doc.blocks)].flatMap(({ block, parent }) => [[block.id, parent?.id] as const, ...(block.inline ?? []).map((item) => [item.id, block.id] as const)]));

function check(seed: number, count: number): { conflicts: number; whole: boolean } {
  const random = seeded(seed);
  const base = startDoc();
  const mine = edited(base, 'm', count, random);
  const site = edited(base, 's', count, random);
  const { doc, conflicts } = mergeTab(base, mine, site);
  const named = new Set(conflicts.map(({ id }) => id));
  const whole = named.has('');
  const where = `seed ${seed}, ${count} edits`;
  const [had, has] = [itemsOf(base), itemsOf(doc)];
  const numbers = new Set([mine, site].flatMap(({ blocks }) => [...walk(blocks)].flatMap(({ block }) => (block.inline ?? []).filter((item) => isAtom(item) && item.atom === 'footnote').map(({ id }) => id))));
  const known = new Set([...shapeProblems(mine.blocks), ...shapeProblems(site.blocks)].map(({ message }) => message));
  assert.deepEqual(shapeProblems(doc.blocks).filter(({ message }) => !known.has(message)), [], where);
  const ids = doc.blocks.flatMap(subtreeIds);
  assert.equal(new Set(ids).size, ids.length, `${where}: an id twice`);
  if (!whole) {
    const order = new Map([...has.keys()].map((id, index) => [id, index]));
    for (const [name, side] of [['mine', mine], ['site', site]] as const) {
      const parents = parentsOf(side);
      const asked = (id: string): boolean => {
        for (let at: string | undefined = id; at !== undefined; at = parents.get(at)) if (named.has(at)) return true;
        return false;
      };
      const items = [...itemsOf(side)].filter(([id]) => !had.has(id));
      items.forEach(([id, block], index) => {
        // A footnote's number in words that came to stand in a note goes, as it does whenever a doc is written.
        assert.ok(has.has(id) || asked(id) || numbers.has(id), `${where}: ${id} of ${name} is lost`);
        // Words typed in one go stand together.
        const [before, own] = items[index - 1] ?? [];
        const [a, b] = [before === undefined ? undefined : order.get(before), order.get(id)];
        const adjacent = before !== undefined && Number(before.split('.')[1]) === Number(id.split('.')[1]) - 1;
        if (own === block && adjacent && a !== undefined && b !== undefined && [...parents.keys()].indexOf(id) - [...parents.keys()].indexOf(before) === 1) assert.equal(b, a + 1, `${where}: ${before} and ${id} of ${name} are apart`);
      });
    }
    for (const id of had.keys()) if (has.has(id) && !conflicts.length) assert.ok(itemsOf(mine).has(id) && itemsOf(site).has(id), `${where}: ${id} was deleted and is back`);
    if (!conflicts.length) assert.deepEqual([...itemsOf(mergeTab(base, site, mine).doc).keys()].sort(), [...has.keys()].sort(), `${where}: the sides swapped`);
  }
  for (const use of ['mine', 'site'] as MergeSide[]) {
    const answers = new Map([...named].map((id) => [id, use]));
    let answered = mergeTab(base, mine, site, answers);
    if (answered.conflicts.length) {
      // What an answer brings back may not fit what else changed: that is asked once more.
      again++;
      for (const { id } of answered.conflicts) answers.set(id, use);
      answered = mergeTab(base, mine, site, answers);
    }
    assert.deepEqual(answered.conflicts, [], `${where}: answered ${use}`);
    const got = itemsOf(answered.doc);
    for (const id of itemsOf(use === 'mine' ? mine : site).keys()) assert.ok(had.has(id) || got.has(id) || numbers.has(id), `${where}: ${id} is lost though ${use} was chosen`);
  }
  assert.deepEqual(docToDisk(mergeTab(base, mine, site).doc), docToDisk(doc), `${where}: not the same twice`);
  return { conflicts: conflicts.length, whole };
}

for (const [count, runs] of [[5, 150], [20, 60], [60, 25]] as const) {
  test(`${runs} tabs with ${count} random edits on each side`, (t) => {
    let whole = 0;
    again = 0;
    let quiet = 0;
    const first = Number(process.env.OA_MERGE_SEED ?? 1);
    const tabs = Number(process.env.OA_MERGE_RUNS ?? runs);
    for (let seed = first; seed < first + tabs; seed++) {
      const result = check(seed, count);
      if (result.whole) whole++;
      if (!result.conflicts) quiet++;
    }
    t.diagnostic(`${quiet} joined without a question, ${whole} asked about the whole tab, ${again} answers led to one more question`);
    assert.ok(again <= Math.ceil((tabs * 2) / 50), `${again} answers led to one more question`);
  });
}
test('the random edits take in every operation', () => {
  for (const name of ['insert', 'delete', 'split', 'join', 'format', 'set', 'move', 'wrap', 'unwrap', 'merge cells', 'suggest insert', 'suggest delete']) assert.ok((done[name] ?? 0) > 5, `${name}: ${done[name] ?? 0}`);
});
