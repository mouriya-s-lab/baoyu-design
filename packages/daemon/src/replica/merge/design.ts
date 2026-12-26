/**
 * A design canvas: `project/canvas.json` and one `.dc.html` file per artboard.
 *
 * An artboard is its file and its entry in `boards` (place, size, title, page): a side that moved it changed it. Notes
 * live in the index alone, in their stacking order. A page one side deleted stays while anything is left on it.
 */

import { EARLIEST, HIGHEST, ONE, alike, conflictsOf, joinValue, mapOf, type Shape } from './fields.ts';
import { copyMark, pageTitle, titleInHtml } from './html.ts';
import { compareText, decode, isObject, own, ownObject, ownText, parseObject, same, withKeys, type JsonObject } from './json.ts';
import { presentIn, putBack } from './order.ts';
import { askedAbout, decideItem, everyWay, SIDES, writeIndented, type Plan, type Side } from './plan.ts';
import { withRecords } from './records.ts';
import { INSTALLED, joinInstalled } from './systems.ts';

const CANVAS_PATH = 'project/canvas.json';
const PROJECT_DIR = 'project/';
const BOARD_END = '.dc.html';

/** The gap the editor leaves beside a copy. */
const COPY_GAP = 80;

/** The key of an artboard's file in `boards`. */
const boardKey = (path: string): string | undefined =>
  path.startsWith(PROJECT_DIR) && path.endsWith(BOARD_END) && !path.startsWith(`${PROJECT_DIR}ds/`) ? path.slice(PROJECT_DIR.length) : undefined;

const boardPath = (key: string): string => PROJECT_DIR + key;
const entryOf = (canvas: unknown, key: string): unknown => own(ownObject(canvas, 'boards'), key);
const orderOf = (canvas: unknown): string[] => {
  const order = own(canvas, 'order');
  return Array.isArray(order) ? [...new Set(order.filter((key): key is string => typeof key === 'string'))] : [];
};

function canvasShape(present: (key: string) => boolean): Shape {
  return {
    is: 'object',
    map: true,
    fields: {
      v: HIGHEST,
      createdOnFiles: EARLIEST,
      // One choice: how the canvas opens, and on what.
      launch: ONE,
      pages: { is: 'list', key: 'id' },
      boards: mapOf(),
      order: { is: 'ids', present },
      notes: mapOf(undefined, { ordered: true }),
      designSystems: INSTALLED,
    },
  };
}

/** The canvas once an artboard is deleted, as the editor deletes it. */
function without(canvas: JsonObject, key: string): JsonObject {
  const changes: JsonObject = { order: orderOf(canvas).filter((other) => other !== key) };
  if (entryOf(canvas, key) !== undefined) changes.boards = withKeys(ownObject(canvas, 'boards'), { [key]: undefined });
  if (own(canvas, 'cover') === key) changes.cover = undefined;
  if (own(ownObject(canvas, 'launch'), 'file') === key) changes.launch = { view: 'canvas' };
  return withKeys(canvas, changes);
}

/** The canvas of a side that deleted artboards which stay after all: their entries are back, as they were. */
function withBack(canvas: JsonObject, base: JsonObject, keys: readonly string[]): JsonObject {
  if (keys.length === 0) return canvas;
  const boards = keys.filter((key) => entryOf(canvas, key) === undefined && entryOf(base, key) !== undefined);
  const changes: JsonObject = {
    boards: withKeys(ownObject(canvas, 'boards'), Object.fromEntries(boards.map((key) => [key, entryOf(base, key)]))),
    order: putBack(orderOf(canvas), orderOf(base), boards),
  };
  if (keys.includes(ownText(base, 'cover') ?? '') && own(canvas, 'cover') === undefined) changes.cover = base.cover;
  return withKeys(canvas, changes);
}

const pagesOf = (canvas: unknown): string[] => {
  const pages = own(canvas, 'pages');
  return Array.isArray(pages) ? pages.flatMap((page) => ownText(page, 'id') ?? []) : [];
};

/** The pages something of a canvas is on. */
function pagesInUse(canvas: unknown): Set<string> {
  return new Set(['boards', 'notes'].flatMap((map) => Object.values(ownObject(canvas, map)).flatMap((entry) => ownText(entry, 'page') ?? [])));
}

/** The canvas with the pages of the base it deleted, and that are in use all the same. */
function withPages(canvas: JsonObject, base: JsonObject | undefined, used: ReadonlySet<string>): JsonObject {
  const here = pagesOf(canvas);
  const lost = pagesOf(base).filter((id) => used.has(id) && !here.includes(id));
  if (lost.length === 0) return canvas;
  const [list, before] = [canvas, base].map((each) => own(each, 'pages')).map((pages): unknown[] => (Array.isArray(pages) ? pages : []));
  return withKeys(canvas, { pages: putBack(list!, before!, lost, (page) => ownText(page, 'id')) });
}

/** Makes a joined index fit the artboards there are. */
function repaired(canvas: JsonObject, files: ReadonlySet<string>): JsonObject {
  const boards = Object.fromEntries(Object.entries(ownObject(canvas, 'boards')).filter(([key]) => files.has(key)));
  const listed = orderOf(canvas).filter((key) => Object.hasOwn(boards, key));
  const changes: JsonObject = { boards, order: [...listed, ...Object.keys(boards).filter((key) => !listed.includes(key)).sort(compareText)] };
  const cover = own(canvas, 'cover');
  if (typeof cover === 'string' && !Object.hasOwn(boards, cover)) changes.cover = undefined;
  const launch = own(canvas, 'launch');
  const file = ownText(launch, 'file');
  const page = ownText(launch, 'page');
  if (file !== undefined && !Object.hasOwn(boards, file)) changes.launch = { view: 'canvas' };
  else if (page !== undefined && !pagesOf(canvas).includes(page)) changes.launch = withKeys(launch as JsonObject, { page: undefined });
  return withKeys(canvas, changes);
}

/** A free file name beside an artboard's, named as the editor names a copy. */
function copyKey(key: string, taken: ReadonlySet<string>): { key: string; n: number } {
  const stem = key.slice(0, -BOARD_END.length);
  for (let n = 2; ; n++) {
    const made = `${stem}-${n}${BOARD_END}`;
    if (!taken.has(made)) return { key: made, n };
  }
}

/** An index that cannot be read says nothing of its artboards: every file by itself. The index that stands fits them. */
function joinApart(plan: Plan): void {
  const files = new Map<string, string>();
  for (const path of plan.under(PROJECT_DIR)) {
    const key = boardKey(path);
    if (key === undefined) continue;
    plan.joinFile(path, () => key.slice(0, -BOARD_END.length));
    if (plan.result(path)) files.set(key, decode(plan.result(path)) ?? '');
  }
  plan.joinFile(CANVAS_PATH);
  const canvas = parseObject(plan.result(CANVAS_PATH));
  if (!canvas) return;
  // An artboard the index does not know stands to the right of the others, in the size it was made for.
  const boards = withKeys(ownObject(canvas, 'boards'), {});
  const numberIn = (entry: unknown, field: string): number => (typeof own(entry, field) === 'number' ? (own(entry, field) as number) : 0);
  for (const [key, html] of files) {
    if (Object.hasOwn(boards, key)) continue;
    const [, w = '1280', h = '800'] = /"\$preview"\s*:\s*\{\s*"width"\s*:\s*(\d+)\s*,\s*"height"\s*:\s*(\d+)/.exec(html) ?? [];
    const x = Math.max(0, ...Object.values(boards).map((entry) => numberIn(entry, 'x') + numberIn(entry, 'w') + COPY_GAP));
    boards[key] = { x, y: 0, w: Number(w), h: Number(h), title: key.slice(0, -BOARD_END.length) };
  }
  const [mine, site] = SIDES.map((side) => parseObject(plan.tree(side).get(CANVAS_PATH)));
  plan.putDocument(CANVAS_PATH, repaired(withKeys(canvas, { boards }), new Set(files.keys())), { mine, site }, canvasShape(() => true), writeIndented);
}

export function joinDesign(plan: Plan): void {
  const [base, mine, site] = [plan.base, plan.mine, plan.site].map((tree) => parseObject(tree.get(CANVAS_PATH)));
  if (!mine || !site) return joinApart(plan);
  const canvases = { base, mine, site };
  const installed = { field: 'designSystems', key: 'namespace', by: joinInstalled(plan, canvases) };

  const known = plan.under(PROJECT_DIR).flatMap((path) => boardKey(path) ?? []);
  const taken = new Set([...known, ...SIDES.flatMap((side) => Object.keys(ownObject(canvases[side], 'boards')))]);
  /** Artboards whose file one answer decides, with their entries. */
  const decided = new Map<string, Side>();
  const copies: { key: string; copy: string; n: number; title: string }[] = [];
  const has = (side: Side | 'base', key: string): boolean =>
    (side === 'base' ? plan.base : plan.tree(side)).has(boardPath(key)) && (entryOf(canvases[side], key) !== undefined || entryOf(base, key) === undefined);
  for (const key of known) {
    const path = boardPath(key);
    const titleOn = (side: Side): string | undefined => {
      const html = decode(plan.tree(side).get(path)) ?? '';
      return ownText(entryOf(canvases[side], key), 'title') ?? pageTitle(html) ?? titleInHtml(html);
    };
    const label = (): string => titleOn('mine') || titleOn('site') || key.slice(0, -BOARD_END.length);
    const names = (canvas: unknown): boolean => own(canvas, 'cover') === key || own(ownObject(canvas, 'launch'), 'file') === key;
    const decision = decideItem(plan, {
      head: path,
      was: has('base', key) || entryOf(base, key) !== undefined,
      has: (side) => has(side, key),
      touched: (side) => plan.changed(side, path) || !same(entryOf(canvases[side], key), entryOf(base, key)) || (names(canvases[side]) && !names(base)),
      label,
    });
    if (decision !== 'join') {
      decided.set(key, decision);
      plan.take(path, decision);
      continue;
    }
    const version = plan.decide(path, label, true);
    if (plan.contested(path)) decided.set(key, version === 'site' ? 'site' : 'mine');
    plan.take(path, version === 'both' ? 'mine' : version);
    if (version === 'both') {
      const { key: copy, n } = copyKey(key, taken);
      taken.add(copy);
      copies.push({ key, copy, n, title: titleOn('site') || key.slice(0, -BOARD_END.length) });
    }
  }

  /** The artboards there are: one whose file or entry went is not there. */
  const there = new Set(known.filter((key) => plan.result(boardPath(key)) !== undefined && (!decided.has(key) || has(decided.get(key)!, key))));
  const listed = presentIn(orderOf(base), orderOf(mine), orderOf(site));
  const settledBy = (path: string): Side | undefined => {
    if (path.startsWith('boards.')) return [...decided].find(([key]) => path === `boards.${key}` || path.startsWith(`boards.${key}.`))?.[1];
    return path.startsWith('designSystems.') ? installed.by.get(path.split('.')[1]!) : undefined;
  };
  /** The index's three versions and its shape, once it is settled which artboards there are. */
  const indexWith = (boards: ReadonlySet<string>): { three: [JsonObject | undefined, JsonObject, JsonObject]; shape: Shape } => {
    const shape = canvasShape((key) => boards.has(key) || (!known.includes(key) && listed(key)));
    const prepared = (canvas: JsonObject, side: Side | 'base'): JsonObject => {
      const back = side === 'base' ? [] : [...boards].filter((key) => (has('base', key) || entryOf(base, key) !== undefined) && !has(side, key));
      const gone = known.filter((key) => !boards.has(key) && has(side, key));
      return withRecords(gone.reduce(without, withBack(canvas, base ?? {}, back)), side, installed, canvases);
    };
    const [start, here, theirs] = [base ? prepared(base, 'base') : undefined, prepared(mine, 'mine'), prepared(site, 'site')];
    // Joined once to see which pages are in use, then with those pages back on the side that deleted them.
    const used = pagesInUse(joinValue(start, here, theirs, shape, '', { conflicts: [], use: 'mine', decided: settledBy }));
    return { three: [start, withPages(here, base, used), withPages(theirs, base, used)], shape };
  };
  const { three, shape } = indexWith(there);
  const asked = askedAbout(plan, known, boardPath);
  const value = plan.joinFields(CANVAS_PATH, ...three, {
    shape,
    label: ownText(mine, 'title') ?? ownText(site, 'title'),
    decided: settledBy,
    also: everyWay(asked).flatMap((stay) => {
      const index = indexWith(new Set([...there].filter((key) => !asked.includes(key)).concat([...stay])));
      return conflictsOf(...index.three, index.shape, settledBy);
    }),
  });

  const whole = (side: Side): boolean => alike(value, canvases[side], shape) && known.every((key) => there.has(key) === has(side, key));
  let joined = copies.length === 0 && SIDES.some(whole) ? value : repaired(value, there);
  for (const { key, copy, n, title } of copies) {
    const entry = { ...(isObject(entryOf(site, key)) ? (entryOf(site, key) as JsonObject) : ownObject(ownObject(joined, 'boards'), key)) };
    delete entry.locked;
    const [x, w] = [own(entry, 'x'), own(entry, 'w')];
    const order = orderOf(joined);
    const at = order.indexOf(key) + 1;
    joined = withKeys(joined, {
      boards: withKeys(ownObject(joined, 'boards'), {
        [copy]: { ...entry, ...(typeof x === 'number' && typeof w === 'number' ? { x: x + w + COPY_GAP } : {}), title: title + copyMark(n) },
      }),
      order: at === 0 ? [...order, copy] : [...order.slice(0, at), copy, ...order.slice(at)],
    });
    plan.put(boardPath(copy), plan.site.get(boardPath(key)));
  }
  plan.putDocument(CANVAS_PATH, joined, canvases, shape, writeIndented);
}
