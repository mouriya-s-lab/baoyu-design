/**
 * What must hold of every merge, tried with random edits on both sides of each type. A failure names its seed:
 * `MERGE_SEED=<seed> node --test …` runs that one alone, `MERGE_RUNS=<n>` runs more.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { stripUsageBlock } from '../../design-system-core/src/generate.ts';
import type { ConflictAnswer } from '@openartifactsai/protocol';
import type { FileTree, MergeConflict } from '../src/replica/types.ts';
import { KINDS, design, slides, whiteboard, type Kind } from './replica-merge-edits.ts';
import { Chance, converges, edit, json, merge, named, sameTree, text, type Json, type Sides, type Tree } from './replica-merge-kit.ts';

const RUNS = Number(process.env.MERGE_RUNS ?? 300);
const ONLY = process.env.MERGE_SEED;

interface Run extends Sides {
  /** What each side did, for the message of a failure. */
  did: string;
}

function run(kind: Kind, seed: number): Run {
  const chance = new Chance(seed);
  const base = kind.base(chance);
  const names = Object.keys(kind.edits);
  const side = (): [Tree, string] => {
    const files = new Map(base);
    const done = Array.from({ length: 1 + chance.below(5) }, () => chance.pick(names));
    for (const name of done) kind.edits[name]!(files, chance);
    kind.save?.(files);
    return [files, done.join(', ')];
  };
  const [[local, here], [site, there]] = [side(), side()];
  return { type: kind.type, base, local, site, did: `here: ${here}; there: ${there}` };
}

// ---- nothing is lost -------------------------------------------------------------------------------------------------

/** Lists of things told apart by a key: each thing by itself, and their order on its own. */
const KEYS = ['id', 'name', 'namespace', 'emoji'];

/** Every field of an artifact by itself (`file#field.field`); a file that is no JSON, as one field. */
function fieldsOf(files: FileTree): Map<string, string> {
  const out = new Map<string, string>();
  const walk = (value: unknown, at: string): void => {
    if (Array.isArray(value)) {
      if (/#(layouts|designSystems|threads)$/.test(at) && value.length === 0) return;
      const key = KEYS.find((each) => value.length > 0 && value.every((item) => typeof item?.[each] === 'string'));
      if (key) for (const item of value) walk(item, `${at}.${item[key]}`);
      else if (/[#.](order|groups)$/.test(at)) for (const id of value) out.set(`${at}.${id}`, 'listed');
      else out.set(at, JSON.stringify(value));
    } else if (value !== null && typeof value === 'object') for (const [key, each] of Object.entries(value)) walk(each, at.endsWith('#') ? at + key : `${at}.${key}`);
    else out.set(at, JSON.stringify(value) ?? '');
  };
  for (const file of files.keys()) {
    if (!file.endsWith('.json')) out.set(`${file}#`, stripUsageBlock(text(files, file)!).trimEnd());
    else if (file.endsWith('/scenes.json.json') && file.includes('/modules/')) walk(JSON.parse(json(files, file).text), `${file}#`);
    else walk(json(files, file), `${file}#`);
  }
  return out;
}

/** Whether a conflict speaks of a field: it names it, or the file of the thing the field is about. */
function spokenOf(conflicts: readonly MergeConflict[], place: string): boolean {
  const [file, field] = [place.slice(0, place.indexOf('#')), place.slice(place.indexOf('#') + 1)];
  return conflicts.some(({ path, fields }) => {
    if (path === file) return !fields || fields.some((name) => name === '' || name === field || field.startsWith(`${name}.`) || name.startsWith(`${field}.`));
    // A design system comes and goes whole: one of its files stands for it.
    const system = /^project\/ds\/([^/]+)\//.exec(path)?.[1];
    if (system) return place.includes(`/ds/${system}/`) || field.startsWith(`designSystems.${system}`);
    const id = path.replace(/^.*\/(scene-)?/, '').replace(/(\.js)?\.json$|\.html$/, '');
    return id !== '' && `${file}#.${field}.`.replaceAll('/', '.').includes(id.replace(/\.dc$/, ''));
  });
}

/** Text joined as the editor joins it: every word a side wrote is there. */
const words = (value: string | undefined, before: string | undefined): string[] => (value ? JSON.parse(value) : '').split(/\s+/).filter((word: string) => !(before ? (JSON.parse(before) as string) : '').split(/\s+/).includes(word));

/** The ends of an arrow, or the arrows of an element, for a field of it or its place in the order. */
function holdsOnTo(files: FileTree, place: string): string[] {
  const id = /^db\/elements\/([^#]+)\.json#/.exec(place)?.[1] ?? /^db\/board\/meta\.json#order\.(.+)$/.exec(place)?.[1];
  const element = json(files, `db/elements/${id}.json`);
  const arrows = [...files.keys()].filter((file) => file.startsWith('db/elements/') && [json(files, file).from, json(files, file).to].includes(id));
  return [...[element?.from, element?.to].filter((end) => typeof end === 'string'), ...arrows.map((file) => file.slice('db/elements/'.length, -5))];
}

function lost(kind: Kind, { base, local, site }: Sides, files: FileTree, conflicts: readonly MergeConflict[]): string[] {
  const [was, mine, theirs, now] = [base, local, site, files].map(fieldsOf) as [Map<string, string>, Map<string, string>, Map<string, string>, Map<string, string>];
  const out: string[] = [];
  for (const [side, other, name] of [[mine, theirs, 'here'], [theirs, mine, 'there']] as const) {
    for (const place of new Set([...was.keys(), ...side.keys()])) {
      const [before, value, result] = [was.get(place), side.get(place), now.get(place)];
      if (value === before || value === result || kind.generated?.test(place) || (kind.settled?.test(place) && (result === other.get(place) || kind.type === 'whiteboard')) || spokenOf(conflicts, place)) continue;
      if (place.startsWith('comments.json#') || place.startsWith('_comments/')) continue; // `lostComments` looks at these.
      if (kind.type === 'whiteboard' && place.endsWith('#text') && words(value, before).every((word) => words(result, undefined).includes(word))) continue;
      // Where a section begins follows the slides: at one the other side deleted, or that begins another, it moves on.
      if (kind.type === 'slides' && /#sections\..*\.(start|before|seq)$/.test(place)) continue;
      // Pages stay while they are in use.
      if (kind.type === 'design' && value === undefined && result === other.get(place) && /#pages\./.test(place)) continue;
      // A cover, or how a canvas opens, on something the other side deleted, and that is asked.
      if (/#(cover|launch\..+)$/.test(place) && conflicts.some(({ path }) => [value, was.get(place), side.get(place.replace('view', 'file'))].some((id) => id && path.includes(JSON.parse(id))))) continue;
      // An arrow goes with the element it holds on to, and that is asked.
      if (kind.type === 'whiteboard' && [local, site].flatMap((files) => holdsOnTo(files, place)).some((id) => conflicts.some(({ path }) => path === `db/elements/${id}.json`))) continue;
      // An alias of a color the other side deleted is written out.
      if (kind.type === 'design-system' && /^"\{.+\}"$/.test(value ?? '') && now.has(`${place}.light`) && !now.has(`project/tokens.json#color.tokens.${value!.slice(2, -2)}.usage`)) continue;
      out.push(`${name}: ${place} was ${before}, is ${value} there and ${result} once joined`);
    }
  }
  return out;
}

/** What the joined files say that no side says. */
function madeUp(kind: Kind, { local, site }: Sides, files: FileTree): string[] {
  const [mine, theirs] = [fieldsOf(local), fieldsOf(site)];
  // Joined words, where a section begins once its slide went, a color written out, a thread's next number.
  const worked = /^db\/elements\/.*#text$|#sections\.[^.]+\.(start|before|seq)$|#color\.tokens\..*\.value\b|^comments\.json#(next$|threads\.[^.]+\.n$)/;
  return [...fieldsOf(files)].filter(([place, value]) => value !== mine.get(place) && value !== theirs.get(place) && !worked.test(place) && !kind.generated?.test(place)).map(([place, value]) => `${place} is ${value}`);
}

/** The lists of an artifact whose order a person chose, by the field a conflict names them with. */
function ordersOf(files: FileTree): Map<string, string[]> {
  const out = new Map<string, string[]>();
  const ids = (list: any): string[] => (Array.isArray(list) ? list.map((item) => (typeof item === 'string' ? item : item.id)) : Object.keys(list ?? {}));
  const add = (file: string, field: string, read: (value: any) => any): void => void (files.has(file) && out.set(`${file}#${field}`, ids(read(json(files, file)))));
  for (const file of ['project/deck.json', 'project/canvas.json', 'db/board/meta.json']) add(file, 'order', (value) => value.order);
  add('project/canvas.json', 'notes', (value) => value.notes);
  add('project/canvas.json', 'pages', (value) => value.pages);
  add('project/design-system.json', 'groups', (value) => value.groups);
  add('db/modules/scenes.json.json', 'scenes', (value) => JSON.parse(value.text).scenes);
  return out;
}

/** Orders only one side changed, that are not as that side has them. */
function moved({ base, local, site }: Sides, files: FileTree, conflicts: readonly MergeConflict[]): string[] {
  const [was, mine, theirs, now] = [base, local, site, files].map(ordersOf) as [Map<string, string[]>, Map<string, string[]>, Map<string, string[]>, Map<string, string[]>];
  const among = (list: readonly string[], others: readonly string[]): string => list.filter((id) => others.includes(id)).join();
  return [...now].flatMap(([list, result]) => {
    if (spokenOf(conflicts.filter(({ kind }) => kind === 'changed'), list)) return [];
    const still = (side: string[]): boolean => among(side, was.get(list)!) === among(was.get(list)!, side);
    return [[mine, theirs], [theirs, mine]].flatMap(([side, other]) =>
      still(other!.get(list)!) && among(result, side!.get(list)!) !== among(side!.get(list)!, result) ? [`${list}: ${side!.get(list)!.join()} came out as ${result.join()}`] : [],
    );
  });
}

/** What was said in the comments since the base, and is not in the joined file: a message, an edit, a reaction. */
function lostComments({ base, local, site }: Sides, files: FileTree): string[] {
  const read = (from: FileTree): Map<string, any> => new Map((json(from, 'comments.json')?.threads ?? []).flatMap((thread: Json) => thread.messages.map((message: Json) => [message.id, message])));
  const [was, mine, theirs, now] = [read(base), read(local), read(site), read(files)];
  const out: string[] = [];
  for (const [side, other] of [[mine, theirs], [theirs, mine]] as const) {
    for (const [id, message] of side) {
      const before = was.get(id);
      const kept = now.get(id);
      const edited = before?.text !== message.text;
      if (!before && !kept) out.push(`message ${id}`);
      else if (before && edited && !kept) out.push(`the edit of ${id}, deleted there`);
      else if (before && edited && kept.text !== message.text && !(other.get(id)?.editedAt >= message.editedAt)) out.push(`the edit of ${id}`);
      for (const { emoji } of message.reactions ?? []) if (!before?.reactions?.some((each: Json) => each.emoji === emoji) && !kept?.reactions?.some((each: Json) => each.emoji === emoji)) out.push(`the reaction ${emoji} to ${id}`);
    }
  }
  return out;
}

// ---- the two ways round ----------------------------------------------------------------------------------------------

const MIRRORED: Record<string, string> = { changed: 'changed', 'deleted-here': 'deleted-there', 'deleted-there': 'deleted-here' };

/** A tree with what the tie-breaks decide left out: the lines of a text joined on a board, the numbers of threads. */
function unordered(files: FileTree): Record<string, unknown> {
  const plain = (file: string): unknown => {
    if (!file.endsWith('.json')) return text(files, file);
    const value = json(files, file);
    if (file.startsWith('db/elements/') && typeof value.text === 'string') return { ...value, text: value.text.split(/\s+/).sort() };
    return file === 'comments.json' ? { ...value, threads: value.threads.map(({ n: _n, ...thread }: Json) => thread) } : value;
  };
  return Object.fromEntries([...files.keys()].sort().map((file) => [file, plain(file)]));
}

const seeds = ONLY === undefined ? Array.from({ length: RUNS }, (_, index) => index + 1) : [Number(ONLY)];

for (const kind of KINDS) {
  const name = kind === KINDS.at(-1) ? 'a page with comments' : kind.type;

  test(`${name}: random edits on both sides`, () => {
    let clean = 0;
    for (const seed of seeds) {
      const sides = run(kind, seed);
      try {
        for (const files of [sides.base, sides.local, sides.site]) assert.deepEqual(kind.problems(files), [], 'the edits themselves leave a whole artifact');
        check(kind, sides, seed);
        if (merge(sides).conflicts.length === 0) clean += 1;
      } catch (error) {
        throw new Error(`MERGE_SEED=${seed}, ${sides.did}`, { cause: error });
      }
    }
    if (ONLY === undefined) assert.ok(clean > RUNS / 5, `enough runs have no conflict (${clean} of ${RUNS})`);
  });

  test(`${name}: files of the base are not known`, () => {
    for (const seed of seeds) {
      const all = run(kind, seed);
      const chance = new Chance(seed + 1e6);
      const missing = [...all.base.keys()].filter(() => chance.below(3) === 0);
      const sides = { ...all, base: new Map([...all.base].filter(([file]) => !missing.includes(file))) };
      try {
        const { files, conflicts } = merge(sides);
        assert.deepEqual(kind.problems(files), [], 'the result is whole');
        // What was deleted from a file that is not known may be back: that costs nothing.
        assert.deepEqual(lost(kind, all, files, conflicts).filter((each) => !each.includes(', is undefined')), [], 'nothing is lost without a word');
        const answers = conflicts.map(({ path, offers }) => ({ path, use: chance.pick(offers) }));
        assert.deepEqual(kind.problems(merge(sides, answers).files).filter((problem) => !problem.includes('at least one')), [], `answered ${JSON.stringify(answers)}`);
        if (conflicts.length === 0) converges(sides, files);
      } catch (error) {
        throw new Error(`MERGE_SEED=${seed}, ${all.did}; not known: ${missing.join(', ')}`, { cause: error });
      }
    }
  });
}

for (const [kind, index] of [[slides, 'project/deck.json'], [design, 'project/canvas.json'], [whiteboard, 'db/board/meta.json']] as const) {
  test(`${kind.type}: one side's index is damaged`, () => {
    let fitted = 0;
    for (const seed of seeds) {
      const all = run(kind, seed);
      const damaged = seed % 2 === 0 ? 'local' : 'site';
      const sides = { ...all, [damaged]: edit(all[damaged], { [index]: '{"v":' }) };
      try {
        for (const use of ['mine', 'site'] as const) {
          const answers = merge(sides).conflicts.map(({ path }) => ({ path, use: path === index ? (damaged === 'local' ? 'site' : 'mine') : use }) satisfies ConflictAnswer);
          const { files, conflicts } = merge(sides, answers);
          assert.deepEqual(named(conflicts), []);
          // The other side did not change it: then the damaged one is what this side has, as any file it changed.
          if (text(files, index) === '{"v":') continue;
          fitted += 1;
          assert.deepEqual(kind.problems(files).filter((problem) => !problem.startsWith('nothing is page') && !/design systems|layouts/.test(problem)), [], JSON.stringify(answers));
        }
      } catch (error) {
        throw new Error(`MERGE_SEED=${seed}, ${all.did}`, { cause: error });
      }
    }
    if (ONLY === undefined) assert.ok(fitted > RUNS, `the other side's index stands in enough runs (${fitted} of ${2 * RUNS})`);
  });
}

function check(kind: Kind, sides: Sides, seed: number): void {
  const output = merge(sides);
  assert.deepEqual(merge(sides), output, 'the same inputs give the same output');
  assert.deepEqual(kind.problems(output.files), [], 'the result is whole');
  assert.deepEqual(lost(kind, sides, output.files, output.conflicts), [], 'nothing is lost without a word');
  assert.deepEqual(madeUp(kind, sides, output.files), [], 'nothing is made up');
  assert.deepEqual(moved(sides, output.files, output.conflicts), [], 'an order only one side changed is that side\'s');
  assert.deepEqual(lostComments(sides, output.files), [], 'nothing said is lost');
  assert.equal(output.conflicts.some(({ path }) => path === 'comments.json'), false);
  for (const same of [sides.base, sides.local, sides.site, output.files]) sameTree(merge({ ...sides, base: sides.base, local: same, site: same }).files, same, 'two equal sides are joined already');

  const swapped = merge({ ...sides, local: sides.site, site: sides.local });
  const mirrored = (conflicts: readonly MergeConflict[]): string[] => named(conflicts.map((conflict) => ({ ...conflict, kind: MIRRORED[conflict.kind] as MergeConflict['kind'] })));
  // With more than three deletions asked about, a conflict on the order may show only once they are answered.
  const many = output.conflicts.filter((conflict) => conflict.kind !== 'changed').length > 3;
  if (!many) assert.deepEqual(mirrored(swapped.conflicts), named(output.conflicts), 'the other way round the conflicts are the same');
  if (output.conflicts.length === 0) {
    converges(sides, output.files);
    assert.deepEqual(unordered(swapped.files), unordered(output.files), 'the other way round the files say the same');
    return;
  }

  // Any answers leave nothing to ask, and a whole artifact.
  const chance = new Chance(seed);
  let answers: ConflictAnswer[] = [];
  for (const use of ['mine', 'site', undefined] as const) {
    answers = output.conflicts.map(({ path, offers }) => ({ path, use: use ?? chance.pick(offers) }));
    let answered = merge(sides, answers);
    if (many) answered = merge(sides, [...answers, ...answered.conflicts.map(({ path }) => ({ path, use: 'mine' as const }))]);
    const said = `answered ${JSON.stringify(answers)}`;
    assert.deepEqual(named(answered.conflicts), [], said);
    // Answers may delete the last scene of a film: that is what was asked for.
    assert.deepEqual(kind.problems(answered.files).filter((problem) => use !== undefined || !problem.includes('at least one')), [], said);
    assert.deepEqual(lostComments(sides, answered.files), [], said);
    if (use === 'mine') sameTree(answered.files, output.files, 'without an answer, this computer\'s version stands in');
  }
}
