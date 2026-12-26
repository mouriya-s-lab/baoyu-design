/**
 * A deck: `project/deck.json` and one `project/slides/<id>.html` per slide.
 *
 * A slide's file is joined as a whole. The index is joined by field, its `order` as a list, and always fits the slides
 * the join leaves: a slide that goes takes its place, its cover, its timings and its attachments with it, and the
 * outline section it began goes on from the next slide, as when a person deletes it in the editor.
 */

import { EARLIEST, HIGHEST, IDS, ONE, UNDER_WAY, alike, conflictsOf, mapOf, type Shape } from './fields.ts';
import { compareText, decode, emptyObject, encode, isObject, own, ownObject, ownText, parseObject, same, withKeys, type JsonObject } from './json.ts';
import { markTitle, renameSection, titleInHtml } from './html.ts';
import { presentIn, putBack } from './order.ts';
import { askedAbout, decideItem, everyWay, otherSide, SIDES, type Plan, type Side } from './plan.ts';
import { recordsIn, withRecords, type DecidedRecords } from './records.ts';
import { INSTALLED, joinInstalled } from './systems.ts';

const DECK_PATH = 'project/deck.json';
const SLIDES_DIR = 'project/slides/';
const LAYOUTS_DIR = 'project/layouts/';
const ID = /^[A-Za-z0-9_-]{1,64}$/;
const MAX_ID = 64;

/** The keys in the order the editor writes them; any other key follows. */
const KEY_ORDER = ['v', 'createdOnFiles', 'lists', 'format', 'title', 'size', 'cover', 'order', 'sections', 'faces', 'guides', 'moves', 'layouts', 'importing', 'designSystems', 'attachments', 'style'];

const slidePath = (id: string): string => `${SLIDES_DIR}${id}.html`;

/** The id a file under `dir` stands for. */
function idIn(dir: string, path: string): string | undefined {
  if (!path.startsWith(dir) || !path.endsWith('.html')) return undefined;
  const id = path.slice(dir.length, -5);
  return ID.test(id) ? id : undefined;
}

const orderOf = (deck: unknown): string[] => {
  const order = own(deck, 'order');
  return Array.isArray(order) ? [...new Set(order.filter((id): id is string => typeof id === 'string'))] : [];
};

/** Whether a key of `moves` (`<slide>`, or `<from>><to>`) names a slide. */
const movesNames = (key: string, id: string): boolean => key.split(/-?>/).includes(id);

/** What the index says of one slide alone: its attachments and its timings. */
function entriesOf(deck: unknown, id: string): JsonObject {
  const out: JsonObject = { ...(own(ownObject(deck, 'attachments'), id) === undefined ? {} : { attachments: own(ownObject(deck, 'attachments'), id) }) };
  for (const [key, value] of Object.entries(ownObject(deck, 'moves'))) if (movesNames(key, id)) out[`moves.${key}`] = value;
  return out;
}

// ---- sections --------------------------------------------------------------------------------------------------------

/** Where a section is: it begins at a slide, or, without slides, it sits before one (`null`: at the end). */
type Place = { start: string } | { before: string | null };

const PLACE: Shape = {
  is: 'joined',
  // One slide begins one section: the other of two that begin there sits before it, and that is the same place.
  join: (_base, mine, site) => {
    const [here, there] = [mine, site].map((place) => ownText(place, 'start') ?? ownText(place, 'before'));
    if (here === undefined || here !== there) return undefined;
    return own(mine, 'start') === undefined ? mine : site;
  },
};

const SECTIONS: Shape = mapOf({ is: 'object', map: true, fields: { place: PLACE, seq: HIGHEST } });

/** The deck with each section's place as one field. */
function opened(deck: JsonObject): JsonObject {
  const sections = own(deck, 'sections');
  if (!isObject(sections)) return deck;
  const out = emptyObject();
  for (const [key, section] of Object.entries(sections)) {
    if (!isObject(section)) out[key] = section;
    else {
      const { start, before, ...rest } = section;
      const place: Place | undefined = typeof start === 'string' ? { start } : before === undefined ? undefined : { before: typeof before === 'string' ? before : null };
      out[key] = place ? { ...rest, place } : rest;
    }
  }
  return withKeys(deck, { sections: out });
}

function closed(deck: JsonObject): JsonObject {
  const sections = own(deck, 'sections');
  if (!isObject(sections)) return deck;
  const out = emptyObject();
  for (const [key, section] of Object.entries(sections)) {
    if (!isObject(section)) {
      out[key] = section;
      continue;
    }
    const { place, seq, description, ...rest } = section;
    out[key] = {
      ...(description === undefined ? {} : { description }),
      ...(isObject(place) ? place : {}),
      // Only a section without slides is told from its neighbours by a number.
      ...(seq === undefined || ownText(place, 'start') !== undefined ? {} : { seq }),
      ...rest,
    };
  }
  return withKeys(deck, { sections: out });
}

const placeOf = (section: unknown): JsonObject | undefined => (isObject(own(section, 'place')) ? (own(section, 'place') as JsonObject) : undefined);

// ---- slides that go, and come back -----------------------------------------------------------------------------------

/**
 * The deck (opened) once a slide is deleted, as the editor deletes it. Where its section begins from then on is as in
 * `other`, the deck of the side that deleted it, when that is a slide of this one.
 */
function without(deck: JsonObject, id: string, other?: JsonObject): JsonObject {
  const order = orderOf(deck);
  const at = order.indexOf(id);
  const next = at < 0 ? null : (order[at + 1] ?? null);
  const changes: JsonObject = { order: order.filter((other) => other !== id) };
  if (own(deck, 'cover') === id) changes.cover = undefined;
  const sections = ownObject(deck, 'sections');
  const starts = new Set(Object.values(sections).map((section) => ownText(placeOf(section), 'start')));
  if (Object.values(sections).some((section) => Object.values(placeOf(section) ?? {}).includes(id))) {
    const out = emptyObject();
    let taken = false;
    for (const [key, section] of Object.entries(sections)) {
      const place = placeOf(section);
      const moved = Object.values(place ?? {}).includes(id) ? placeOf(own(ownObject(other, 'sections'), key)) : undefined;
      if (moved && Object.values(moved).every((slide) => slide !== id && (slide === null || order.includes(slide as string)))) out[key] = { ...(own(moved, 'start') === undefined ? { seq: 0 } : {}), ...(section as JsonObject), place: moved };
      else if (own(place, 'before') === id) out[key] = { ...(section as JsonObject), place: { before: next } };
      else if (own(place, 'start') !== id) out[key] = section;
      else if (!taken && next !== null && !starts.has(next)) {
        out[key] = { ...(section as JsonObject), place: { start: next } };
        taken = true;
      } else if (ownText(section, 'description')) out[key] = { seq: 0, ...(section as JsonObject), place: { before: next } };
    }
    changes.sections = out;
  }
  const moves = Object.entries(ownObject(deck, 'moves'));
  if (moves.some(([key]) => movesNames(key, id))) changes.moves = Object.fromEntries(moves.filter(([key]) => !movesNames(key, id)));
  if (own(ownObject(deck, 'attachments'), id) !== undefined) changes.attachments = withKeys(ownObject(deck, 'attachments'), { [id]: undefined });
  return withKeys(deck, changes);
}

/**
 * The deck of a side that deleted slides which stay after all: what the index said of them is back, and what only
 * changed because they went (a cover, where a section begins) is as it was.
 */
function withBack(deck: JsonObject, base: JsonObject, ids: readonly string[]): JsonObject {
  if (ids.length === 0) return deck;
  const deleted = ids.reduce((index, id) => without(index, id), base);
  const changes: JsonObject = { order: putBack(orderOf(deck), orderOf(base), ids) };
  if (ids.includes(ownText(base, 'cover') ?? '') && own(deck, 'cover') === undefined) changes.cover = base.cover;
  const sections = withKeys(ownObject(deck, 'sections'), {});
  for (const [key, was] of Object.entries(ownObject(base, 'sections'))) {
    if (same(own(sections, key), own(ownObject(deleted, 'sections'), key))) sections[key] = was;
  }
  if (Object.keys(sections).length > 0) changes.sections = sections;
  for (const map of ['moves', 'attachments']) {
    const was = Object.entries(ownObject(base, map)).filter(([key]) => ids.some((id) => (map === 'moves' ? movesNames(key, id) : key === id)));
    if (was.length > 0) changes[map] = { ...Object.fromEntries(was), ...ownObject(deck, map) };
  }
  return withKeys(deck, changes);
}

/** Makes a joined index fit the slides there are. `was` is the order the lost places are looked up in. */
function repaired(deck: JsonObject, slides: ReadonlySet<string>, was: readonly string[]): JsonObject {
  const listed = orderOf(deck).filter((id) => slides.has(id));
  const order = [...listed, ...[...slides].filter((id) => !listed.includes(id)).sort(compareText)];
  const changes: JsonObject = { order };
  const cover = own(deck, 'cover');
  if (typeof cover === 'string' && !slides.has(cover)) changes.cover = undefined;
  const nextAfter = (id: string): string | null => was.slice(was.indexOf(id) + 1).find((other) => was.includes(id) && slides.has(other)) ?? null;
  const starts = new Set<string>();
  const sections = ownObject(deck, 'sections');
  const out = emptyObject();
  for (const key of Object.keys(sections)) out[key] = sections[key];
  for (const key of Object.keys(sections).sort(compareText)) {
    const section = sections[key];
    const place = placeOf(section);
    const [start, before] = [ownText(place, 'start'), ownText(place, 'before')];
    if (start !== undefined) {
      const at = slides.has(start) ? start : nextAfter(start);
      if (at !== null && !starts.has(at)) {
        starts.add(at);
        if (at !== start) out[key] = { ...(section as JsonObject), place: { start: at } };
      } else out[key] = { seq: 0, ...(section as JsonObject), place: { before: at } };
    } else if (before !== undefined && !slides.has(before)) out[key] = { ...(section as JsonObject), place: { before: nextAfter(before) } };
  }
  if (Object.keys(out).length > 0) changes.sections = out;
  return withKeys(deck, changes);
}

// ---- copies ----------------------------------------------------------------------------------------------------------

/** An id for the copy of a slide: the slide's own with the first free number. */
function copyId(id: string, taken: ReadonlySet<string>): { id: string; n: number } {
  for (let n = 2; ; n++) {
    const end = `-${n}`;
    const made = id.slice(0, MAX_ID - end.length) + end;
    if (!taken.has(made)) return { id: made, n };
  }
}

/** The index with a copy right after its slide, and what `from` (the copy's side) says of the slide said of it too. */
function withCopy(deck: JsonObject, from: JsonObject, id: string, copy: string): JsonObject {
  const order = orderOf(deck);
  const at = order.indexOf(id);
  const changes: JsonObject = { order: at < 0 ? [...order, copy] : [...order.slice(0, at + 1), copy, ...order.slice(at + 1)] };
  const attached = own(ownObject(from, 'attachments'), id);
  if (attached !== undefined) changes.attachments = withKeys(ownObject(deck, 'attachments'), { [copy]: attached });
  const moves = Object.entries(ownObject(from, 'moves')).filter(([key]) => key === id || key.startsWith(`${id}>`) || key.startsWith(`${id}->`));
  if (moves.length > 0) changes.moves = withKeys(ownObject(deck, 'moves'), Object.fromEntries(moves.map(([key, value]) => [copy + key.slice(id.length), value])));
  return withKeys(deck, changes);
}

// ---- the deck --------------------------------------------------------------------------------------------------------

const FACES: Shape = mapOf({ is: 'object', map: true, fields: { files: { is: 'list', key: 'src' }, installed: { is: 'list', key: 'src' } } });

function deckShape(present: (id: string) => boolean): Shape {
  return {
    is: 'object',
    map: true,
    fields: {
      v: HIGHEST,
      createdOnFiles: EARLIEST,
      format: { is: 'object', map: true, fields: { v: HIGHEST, shared: IDS } },
      order: { is: 'ids', present },
      sections: SECTIONS,
      faces: FACES,
      moves: mapOf(ONE),
      layouts: { is: 'list', key: 'id', anyOrder: true },
      importing: UNDER_WAY,
      designSystems: INSTALLED,
      attachments: mapOf(ONE),
      style: { is: 'object', map: true },
    },
  };
}

function writeDeck(deck: JsonObject): string {
  const plain = closed(deck);
  const out = emptyObject();
  for (const key of [...KEY_ORDER, ...Object.keys(plain).filter((other) => !KEY_ORDER.includes(other))]) if (plain[key] !== undefined) out[key] = plain[key];
  // U+FFFD is written as an escape, as the editor does: a real one marks damage.
  return `${JSON.stringify(out, null, 2).replaceAll('\uFFFD', '\\ufffd')}\n`;
}

/** The title of a slide, on the side that has one. */
const titleOf = (plan: Plan, id: string): string => SIDES.map((side) => titleInHtml(decode(plan.tree(side).get(slidePath(id))) ?? '')).find((title) => title) ?? id;

/** An index that cannot be read says nothing of its slides: every file by itself. The index that stands fits them. */
function joinApart(plan: Plan): void {
  const slides = new Set<string>();
  for (const path of plan.under(SLIDES_DIR)) {
    const id = idIn(SLIDES_DIR, path);
    plan.joinFile(path, () => (id === undefined ? undefined : titleOf(plan, id)));
    if (id !== undefined && plan.result(path)) slides.add(id);
  }
  plan.joinFile(DECK_PATH);
  const deck = parseObject(plan.result(DECK_PATH));
  if (!deck) return;
  const gone = orderOf(deck).filter((id) => !slides.has(id));
  const [mine, site] = SIDES.map((side) => parseObject(plan.tree(side).get(DECK_PATH))).map((each) => each && opened(each));
  plan.putDocument(DECK_PATH, repaired(gone.reduce((index, id) => without(index, id), opened(deck)), slides, orderOf(deck)), { mine, site }, deckShape(() => true), writeDeck);
}

export function joinSlides(plan: Plan): void {
  const [base, mine, site] = [plan.base, plan.mine, plan.site].map((tree) => parseObject(tree.get(DECK_PATH)));
  if (!mine || !site) return joinApart(plan);
  const decks = { base, mine, site };
  const records: DecidedRecords[] = [
    { field: 'designSystems', key: 'namespace', by: joinInstalled(plan, decks) },
    { field: 'layouts', key: 'id', by: joinLayouts(plan, decks) },
  ];

  const known = new Set(plan.under(SLIDES_DIR).flatMap((path) => idIn(SLIDES_DIR, path) ?? []));
  /** Slides whose file one answer decides, with what the index says of them. */
  const decided = new Map<string, Side>();
  const copies: { id: string; copy: string; n: number }[] = [];
  const taken = new Set(known);
  // When each side deleted what the other left, a deck without slides is what neither wants.
  const has = (side: Side | 'base', id: string): boolean => (side === 'base' ? plan.base : plan.tree(side)).has(slidePath(id));
  const none = ![...known].some((id) => SIDES.every((side) => has(side, id)) || (!has('base', id) && !orderOf(base).includes(id) && SIDES.some((side) => has(side, id))));
  for (const id of [...known].sort(compareText)) {
    const path = slidePath(id);
    const label = (): string => titleOf(plan, id);
    const decision = decideItem(plan, {
      head: path,
      was: has('base', id) || orderOf(base).includes(id),
      has: (side) => has(side, id),
      touched: (side) =>
        none ||
        plan.changed(side, path) || !same(entriesOf(decks[side], id), entriesOf(base, id)) || (own(decks[side], 'cover') === id && own(base, 'cover') !== id),
      label,
    });
    if (decision !== 'join') {
      decided.set(id, decision);
      plan.take(path, decision);
      continue;
    }
    const version = plan.decide(path, label, true);
    if (plan.contested(path)) decided.set(id, version === 'site' ? 'site' : 'mine');
    plan.take(path, version === 'both' ? 'mine' : version);
    if (version === 'both') {
      const { id: copy, n } = copyId(id, taken);
      taken.add(copy);
      copies.push({ id, copy, n });
    }
  }

  const slides = new Set([...known].filter((id) => plan.result(slidePath(id)) !== undefined));
  const listed = presentIn(orderOf(base), orderOf(mine), orderOf(site));
  const versions = { mine: opened(mine), site: opened(site) };
  const start = opened(base ?? {});
  /** The index's three versions and its shape, once it is settled which slides there are. */
  const indexWith = (there: ReadonlySet<string>): { decks: [JsonObject | undefined, JsonObject, JsonObject]; shape: Shape } => {
    const prepared = (deck: JsonObject, side: Side | 'base'): JsonObject => {
      const back = side === 'base' ? [] : [...there].filter((id) => orderOf(base).includes(id) && !has(side, id));
      const gone = [...known].filter((id) => !there.has(id) && has(side, id));
      return records.reduce((index, each) => withRecords(index, side, each, decks), gone.reduce((index, id) => without(index, id, side === 'base' ? undefined : versions[otherSide(side)]), withBack(deck, start, back)));
    };
    return {
      decks: [base ? prepared(start, 'base') : undefined, prepared(versions.mine, 'mine'), prepared(versions.site, 'site')],
      shape: deckShape((id) => there.has(id) || (!known.has(id) && listed(id))),
    };
  };
  const settledBy = (path: string): Side | undefined => {
    const [map, key = ''] = [path.split('.', 1)[0]!, path.slice(path.indexOf('.') + 1)];
    if (map === 'attachments') return decided.get(key);
    if (map === 'moves') return [...decided].find(([id]) => movesNames(key, id))?.[1];
    return records.find(({ field }) => field === map)?.by.get(key.split('.', 1)[0]!);
  };
  const { decks: three, shape } = indexWith(slides);
  const asked = askedAbout(plan, [...known], slidePath);
  const value = plan.joinFields(DECK_PATH, ...three, {
    shape,
    label: ownText(mine, 'title') ?? ownText(site, 'title'),
    decided: settledBy,
    named: (path) => path.replace(/^(sections\..*)\.place$/, '$1.start'),
    also: everyWay(asked).flatMap((stay) => {
      const index = indexWith(new Set([...slides].filter((id) => !asked.includes(id)).concat([...stay])));
      return conflictsOf(...index.decks, index.shape, settledBy);
    }),
  });
  const whole = (side: Side): boolean => alike(value, versions[side], shape) && [...known].every((id) => slides.has(id) === has(side, id));
  let joined = copies.length === 0 && SIDES.some(whole) ? value : repaired(value, slides, orderOf(base));
  for (const { id, copy, n } of copies) {
    joined = withCopy(joined, site, id, copy);
    const html = decode(plan.site.get(slidePath(id)));
    plan.put(slidePath(copy), html === undefined ? plan.site.get(slidePath(id)) : encode(markTitle(renameSection(html, id, copy), n)));
  }
  plan.putDocument(DECK_PATH, joined, versions, shape, writeDeck);
}

/** The saved layouts: a file each, named by a record in the index. */
function joinLayouts(plan: Plan, decks: Readonly<Record<Side | 'base', unknown>>): Map<string, Side> {
  const by = new Map<string, Side>();
  const records = { base: recordsIn(decks.base, 'layouts', 'id'), mine: recordsIn(decks.mine, 'layouts', 'id'), site: recordsIn(decks.site, 'layouts', 'id') };
  for (const path of plan.under(LAYOUTS_DIR)) {
    const id = idIn(LAYOUTS_DIR, path);
    if (id === undefined) continue;
    const label = (): string => SIDES.map((side) => ownText(records[side].get(id), 'name')).find((text) => text) ?? id;
    const decision = decideItem(plan, {
      head: path,
      was: plan.base.has(path) || records.base.has(id),
      has: (side) => plan.tree(side).has(path),
      touched: (side) => plan.changed(side, path) || !same(records[side].get(id), records.base.get(id)),
      label,
    });
    const version = decision === 'join' ? (plan.decide(path, label) as Side) : decision;
    if (decision !== 'join' || plan.contested(path)) by.set(id, version);
    plan.take(path, version);
  }
  return by;
}
