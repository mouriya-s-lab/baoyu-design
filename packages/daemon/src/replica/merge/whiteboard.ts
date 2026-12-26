/**
 * A board: one document per element (`db/elements/<id>.json`) with its paint beside it (`db/paint/<id>~<key>.json`), the
 * drawing order in `db/board/meta.json`, the pages, and the state of the board's tools.
 *
 * Elements are joined field by field, and their words as the editor joins two people's words. An arrow needs what it
 * holds on to: a new arrow to an element the other side deleted is a change of that element.
 */

import { holdsAll, joinElementText, joinOfflineText } from '@openartifactsai/whiteboard-core/offline-merge';
import { EARLIEST, EITHER, HIGHEST, LATEST, ONE, conflictsOf, mapOf, timeOf, type Shape } from './fields.ts';
import { compareText, own, ownText, parseObject, same, sameBytes, withKeys, type JsonObject } from './json.ts';
import { titleInHtml } from './html.ts';
import { presentIn, putBack } from './order.ts';
import { askedAbout, decideItem, everyWay, otherSide, SIDES, writeCompact, type Plan, type Side } from './plan.ts';

const ELEMENTS = 'db/elements/';
const PAINT = 'db/paint/';
const META = 'db/board/meta.json';
const PAGES = 'db/board/pages.json';
const INKS = 'db/board/inks.json';

/** The state of the board's tools, kept whole: the timer, snapping, the look new items take, a meeting's layout. */
const TOOL_STATE = new Set(['db/board/timer.json', 'db/board/grid.json', 'db/board/style.json', 'db/board/layout.json']);
/** What an agent is working on: it ends by itself. */
const CLAIM = /^db\/board\/claim-[^/]+\.json$/;

/** Fields worked out from the others when the element is stored: whose wording the agent's is, what was painted over. */
const DERIVED = ['words', 'edits'] as const;

// ---- words -----------------------------------------------------------------------------------------------------------

/** One step of {@link joinWords}: `undefined` when joining the result again would change it. */
function joinedOnce(theirs: string, mine: string, base: string): string | undefined {
  const joined = joinOfflineText(theirs, mine, [base]);
  if (joinOfflineText(joined, mine, [base]) === joined && joinOfflineText(theirs, joined, [base]) === joined) return joined;
  // Both changed the same words, and one of the two already holds both lines.
  return holdsAll(theirs, mine) ? theirs : holdsAll(mine, theirs) ? mine : undefined;
}

/** Whether an element can hold a text (joined with nothing, one that is too long is not given back). */
const holds = (text: string): boolean => joinElementText(text, '', []) === text;

/**
 * Two people's words for one text, joined as the editor does when one of them comes back online: different words are
 * all kept, and where both changed the same words both lines are, the site's first. `undefined` when they cannot be
 * joined for good (too long together, or joined another way the next time).
 */
export function joinWords(theirs: string, mine: string, base: string): string | undefined {
  const joined = joinedOnce(theirs, mine, base) ?? joinOfflineText(theirs, mine, [base]);
  if (!holds(joined)) return undefined;
  const again = (a: string, b: string): boolean => (a === b ? a : joinedOnce(a, b, base)) === joined;
  return again(joined, mine) && again(theirs, joined) ? joined : undefined;
}

const WORDS: Shape = {
  is: 'joined',
  join: (base, mine, site) => (typeof mine === 'string' && typeof site === 'string' ? joinWords(site, mine, typeof base === 'string' ? base : '') : undefined),
};

/** Types whose text the editor joins; another type's text is one field. */
const JOINED_TYPES = new Set(['note', 'shape', 'text']);

function elementShape(type: string | undefined): Shape {
  const derived = Object.fromEntries(DERIVED.map((key) => [key, EITHER]));
  return {
    is: 'object',
    fields: {
      ...derived,
      ...(type !== undefined && JOINED_TYPES.has(type) ? { text: WORDS } : {}),
      // A timer on the board: when it ends is its state, not its content.
      ...(type === 'timer' ? { endsAt: LATEST, remainingMs: LATEST } : {}),
      cols: mapOf(),
      rows: mapOf(),
      paint: mapOf(ONE),
      brushed: mapOf(ONE),
      recolored: mapOf(ONE),
    },
  };
}

const PAINT_SHAPE: Shape = { is: 'object', map: true, fields: { brushed: mapOf(ONE), recolored: mapOf(ONE) } };
const META_SHAPE = (present: (id: string) => boolean): Shape => ({
  is: 'object',
  map: true,
  fields: { v: HIGHEST, createdOnFiles: EARLIEST, order: { is: 'ids', present }, pinnedStyle: EITHER },
});
const PAGES_SHAPE: Shape = { is: 'object', map: true, fields: { pages: mapOf() } };
const INKS_SHAPE: Shape = { is: 'object', map: true, fields: { colors: mapOf(HIGHEST) } };

// ---- elements --------------------------------------------------------------------------------------------------------

const elementPath = (id: string): string => `${ELEMENTS}${id}.json`;

const orderOf = (meta: unknown): string[] => {
  const order = own(meta, 'order');
  return Array.isArray(order) ? order.filter((id): id is string => typeof id === 'string') : [];
};

/** The element's words, else what kind of thing it is. */
function elementLabel(element: JsonObject | undefined): string | undefined {
  for (const key of ['text', 'label', 'title', 'name', 'alt']) {
    const text = ownText(element, key)?.trim();
    if (text) return text;
  }
  const html = ownText(element, 'html');
  return (html && titleInHtml(html)) || ownText(element, 'type');
}

/** The elements an element cannot do without: what an arrow joins, the table a sticker is a vote in. */
function needs(element: JsonObject | undefined): string[] {
  const cell = own(element, 'cell');
  return [own(element, 'from'), own(element, 'to'), Array.isArray(cell) ? cell[0] : undefined].filter((id): id is string => typeof id === 'string');
}

const withoutDerived = (element: JsonObject | undefined): JsonObject | undefined => element && withKeys(element, Object.fromEntries(DERIVED.map((key) => [key, undefined])));

export function joinWhiteboard(plan: Plan): void {
  const ids = plan.under(ELEMENTS).flatMap((path) => (path.endsWith('.json') && !path.slice(ELEMENTS.length).includes('/') ? [path.slice(ELEMENTS.length, -5)] : []));
  const elements = { base: new Map<string, JsonObject | undefined>(), mine: new Map<string, JsonObject | undefined>(), site: new Map<string, JsonObject | undefined>() };
  const read = (side: Side | 'base', id: string): JsonObject | undefined => {
    if (!elements[side].has(id)) elements[side].set(id, parseObject((side === 'base' ? plan.base : plan.tree(side)).get(elementPath(id))));
    return elements[side].get(id);
  };
  const paint = new Map<string, string[]>();
  for (const path of plan.under(PAINT)) {
    const id = path.slice(PAINT.length, path.lastIndexOf('~'));
    paint.set(id, [...(paint.get(id) ?? []), path]);
  }
  const before = new Set(orderOf(parseObject(plan.base.get(META))));
  const was = (id: string): boolean => plan.base.has(elementPath(id)) || before.has(id);
  const deleted = (side: Side, id: string): boolean => was(id) && !plan.tree(side).has(elementPath(id));

  /** Elements a side made something new for, that the other side deleted. */
  const needed: Record<Side, Set<string>> = { mine: new Set(), site: new Set() };
  if (ids.some((id) => deleted('mine', id) || deleted('site', id))) {
    for (const side of SIDES) {
      for (const id of ids) {
        const path = elementPath(id);
        if (!plan.tree(side).has(path) || !plan.changed(side, path) || deleted(otherSide(side), id)) continue;
        for (const end of needs(read(side, id))) if (deleted(otherSide(side), end)) needed[side].add(end);
      }
    }
  }

  const decisions = new Map<string, Side | 'join'>();
  for (const id of ids) {
    const path = elementPath(id);
    decisions.set(
      id,
      decideItem(plan, {
        head: path,
        was: was(id),
        has: (side) => plan.tree(side).has(path),
        touched: (side) =>
          needed[side].has(id) ||
          (paint.get(id) ?? []).some((other) => plan.changed(side, other) && plan.tree(side).has(other)) ||
          (plan.changed(side, path) && !same(withoutDerived(read(side, id)), withoutDerived(read('base', id)))),
        label: () => SIDES.map((side) => elementLabel(read(side, id))).find((text) => text),
      }),
    );
  }
  // An arrow kept by an answer keeps what it holds on to.
  const queue = ids.filter((id) => decisions.get(id) !== 'join' && plan.tree(decisions.get(id) as Side).has(elementPath(id)));
  for (let id = queue.pop(); id !== undefined; id = queue.pop()) {
    const side = decisions.get(id) as Side;
    for (const end of needs(read(side, id))) {
      const other = decisions.get(end);
      if (other === undefined || other === 'join' || other === side || !plan.tree(side).has(elementPath(end))) continue;
      decisions.set(end, side);
      queue.push(end);
    }
  }

  for (const id of ids) {
    const path = elementPath(id);
    const decision = decisions.get(id)!;
    if (decision !== 'join') {
      for (const each of [path, ...(paint.get(id) ?? [])]) plan.take(each, decision);
      continue;
    }
    const element = read('mine', id) ?? read('site', id);
    plan.joinDocument(path, { shape: elementShape(ownText(element, 'type')), label: elementLabel(element) });
    for (const each of paint.get(id) ?? []) plan.joinDocument(each, { shape: PAINT_SHAPE, label: elementLabel(element) });
  }
  dropOrphans(plan, ids, paint, deleted);

  const onBoard = new Set(ids.filter((id) => plan.result(elementPath(id)) !== undefined));
  // What comes and goes with an element that is asked about: what it holds on to, and what holds on to it.
  const asked = askedAbout(plan, ids, elementPath);
  const holding: Record<Side, Map<string, string[]>> = { mine: new Map(), site: new Map() };
  for (const side of asked.length > 0 ? SIDES : []) {
    for (const id of ids) {
      if (!plan.tree(side).has(elementPath(id)) || plan.tree(otherSide(side)).has(elementPath(id))) continue;
      for (const end of needs(read(side, id))) holding[side].set(end, [...(holding[side].get(end) ?? []), id]);
    }
  }
  const along = (id: string): string[] => {
    const side = plan.mine.has(elementPath(id)) ? 'mine' : 'site';
    const out = new Set([id]);
    for (const each of out) for (const other of [...needs(read(side, each)).filter((end) => deleted(otherSide(side), end)), ...(holding[side].get(each) ?? [])]) out.add(other);
    return [...out];
  };
  const groups = new Map(asked.map((id) => [id, along(id)]));
  const moving = new Set([...groups.values()].flat());
  joinMeta(plan, new Set(ids), onBoard, everyWay(asked).map((stay) => new Set([...[...onBoard].filter((id) => !moving.has(id)), ...[...stay].flatMap((id) => groups.get(id)!)])));
  for (const path of plan.under('db/board/')) {
    if (TOOL_STATE.has(path)) plan.settleFile(path);
    else if (CLAIM.test(path)) joinClaim(plan, path);
  }
  plan.joinDocument(PAGES, { shape: PAGES_SHAPE });
  plan.joinDocument(INKS, { shape: INKS_SHAPE });
}

/** Takes out what holds on to an element that went by an answer: an arrow with an end missing is not on the board. */
function dropOrphans(plan: Plan, ids: readonly string[], paint: ReadonlyMap<string, readonly string[]>, deleted: (side: Side, id: string) => boolean): void {
  const gone = new Set(ids.filter((id) => plan.result(elementPath(id)) === undefined && SIDES.some((side) => deleted(side, id))));
  if (gone.size === 0) return;
  for (let again = true; again; ) {
    again = false;
    for (const id of ids) {
      const path = elementPath(id);
      const bytes = plan.result(path);
      if (!bytes || gone.has(id)) continue;
      const lost = needs(parseObject(bytes)).filter((end) => gone.has(end));
      // One that already hung loose on the side that deleted its end is that side's own.
      const loose = SIDES.some((side) => sameBytes(plan.tree(side).get(path), bytes) && lost.every((end) => !plan.tree(side).has(elementPath(end))));
      if (lost.length === 0 || loose) continue;
      for (const each of [path, ...(paint.get(id) ?? [])]) plan.put(each, undefined);
      gone.add(id);
      again = true;
    }
  }
}

/** The board's title and drawing order; the order fits the elements there are. `ways`: the elements there may be, whatever is answered. */
function joinMeta(plan: Plan, known: ReadonlySet<string>, onBoard: ReadonlySet<string>, ways: readonly ReadonlySet<string>[]): void {
  const [base, mine, site] = [plan.base, plan.mine, plan.site].map((tree) => parseObject(tree.get(META)));
  if (!mine || !site) {
    // One that cannot be read says nothing of the order: the one that stands fits the elements.
    plan.joinFile(META);
    const meta = parseObject(plan.result(META));
    const order = orderOf(meta).filter((id) => !known.has(id) || onBoard.has(id));
    const next = [...order, ...[...onBoard].filter((id) => !order.includes(id)).sort(compareText)];
    return meta && plan.putDocument(META, withKeys(meta, { order: next }), { mine, site }, { is: 'object' }, writeCompact);
  }
  const listed = presentIn(orderOf(base), orderOf(mine), orderOf(site));
  /** The document's three versions and its shape, once it is settled which elements there are. */
  const metaWith = (there: ReadonlySet<string>): { three: [JsonObject | undefined, JsonObject, JsonObject]; shape: Shape } => {
    const fits = (value: JsonObject, side?: Side): JsonObject => {
      const order = orderOf(value);
      // An element an answer keeps is back in the order of the side that deleted it.
      const back = side ? orderOf(base).filter((id) => there.has(id) && !plan.tree(side).has(elementPath(id))) : [];
      const next = putBack(order, orderOf(base), back).filter((id) => !known.has(id) || there.has(id));
      return same(next, order) ? value : withKeys(value, { order: next });
    };
    return { three: [base && fits(base), fits(mine, 'mine'), fits(site, 'site')], shape: META_SHAPE((id) => there.has(id) || (!known.has(id) && listed(id))) };
  };
  const { three, shape } = metaWith(onBoard);
  const value = plan.joinFields(META, ...three, {
    shape,
    label: ownText(mine, 'title') ?? ownText(site, 'title'),
    also: ways.flatMap((there) => {
      const meta = metaWith(there);
      return conflictsOf(...meta.three, meta.shape);
    }),
  });
  plan.putDocument(META, value, { mine, site }, shape, writeCompact);
}

/** An agent's claim: over once one side dropped it, else the one renewed last. */
function joinClaim(plan: Plan, path: string): void {
  if (!plan.contested(path)) return plan.joinFile(path);
  const [mine, site] = SIDES.map((side) => parseObject(plan.tree(side).get(path)));
  if (!mine || !site) return plan.put(path, undefined);
  if (timeOf(mine) === timeOf(site)) return plan.settleFile(path);
  plan.take(path, timeOf(mine) > timeOf(site) ? 'mine' : 'site');
}
