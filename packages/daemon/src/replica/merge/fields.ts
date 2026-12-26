/**
 * Joining a JSON document by field. A {@link Shape} says how each part of a type's document is joined; what no shape
 * names is joined by its own form: an object field by field, anything else (a list too) as one field.
 *
 * One rule holds everywhere: what only one side changed is taken from it. A shape only says what happens when both did.
 */

import { compareText, either, emptyObject, isObject, own, same, type JsonObject } from './json.ts';
import { joinOrder, presentIn } from './order.ts';

export type Shape =
  /** An object, joined key by key. */
  | {
      is: 'object';
      fields?: Readonly<Record<string, Shape>>;
      /** The shape of every key `fields` does not name. */
      each?: Shape;
      /** Its keys name things (boards, notes, sections): two such objects made on both sides are joined, not one against the other. */
      map?: boolean;
      /** The order of its keys means something. */
      ordered?: boolean;
    }
  /** A list of ids, each once. */
  | { is: 'ids'; present?: (id: string) => boolean }
  /** A list of objects told apart by one of their fields. */
  | { is: 'list'; key: string; item?: Shape; /** No one chose the order: it is never a conflict. */ anyOrder?: boolean }
  /** One field, whatever it holds. */
  | { is: 'one' }
  /** Never a conflict: `pick` says which of two values stands (one of the two, the same whichever comes first). */
  | { is: 'settled'; pick: (mine: unknown, site: unknown) => unknown; /** Taken out on one side: it is gone. */ goes?: boolean }
  /** Joined by `join`; `undefined`: it cannot be, a conflict. */
  | { is: 'joined'; join: (base: unknown, mine: unknown, site: unknown) => unknown };

export const ONE: Shape = { is: 'one' };
export const IDS: Shape = { is: 'ids' };
const FIELDS: Shape = { is: 'object' };

/** An object whose keys name things of one shape. */
export const mapOf = (each?: Shape, more: { ordered?: boolean } = {}): Shape => ({ is: 'object', map: true, ...(each ? { each } : {}), ...more });

const numberOf = (value: unknown): number => (typeof value === 'number' && Number.isFinite(value) ? value : Number.NEGATIVE_INFINITY);
const picked = (a: unknown, b: unknown, order: number): unknown => (order === 0 ? either(a, b) : order > 0 ? a : b);

/** A version or a counter: the highest. */
export const HIGHEST: Shape = { is: 'settled', pick: (a, b) => picked(a, b, numberOf(a) - numberOf(b) || 0) };

/** The time a value is, or says it was written (`at`, `updatedAt`…), as a number; none: the oldest there is. */
export function timeOf(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string') {
    const time = Date.parse(value);
    return Number.isNaN(time) ? Number.NEGATIVE_INFINITY : time;
  }
  if (!isObject(value)) return Number.NEGATIVE_INFINITY;
  return Math.max(...['at', 'updatedAt', 'changed', 'byAt', 'until', 'endsAt'].map((key) => timeOf(own(value, key))));
}

const byTime = (a: unknown, b: unknown): number => {
  const [x, y] = [timeOf(a), timeOf(b)];
  return x === y ? 0 : x > y ? 1 : -1;
};

/** A time, or a record that says when it was written: the latest. */
export const LATEST: Shape = { is: 'settled', pick: (a, b) => picked(a, b, byTime(a, b)) };
/** When something began: the earliest. */
export const EARLIEST: Shape = { is: 'settled', pick: (a, b) => picked(a, b, -byTime(a, b)) };
/** A value worked out from others, or the state of a tool: one of the two. */
export const EITHER: Shape = { is: 'settled', pick: either };
/** What is under way (an import, a claim): over once one side has ended it. */
export const UNDER_WAY: Shape = { is: 'settled', pick: (a, b) => picked(a, b, byTime(a, b)), goes: true };

const shapeOfKey = (shape: Shape, key: string): Shape =>
  shape.is === 'object' ? ((shape.fields && Object.hasOwn(shape.fields, key) ? shape.fields[key] : shape.each) ?? FIELDS) : FIELDS;

/** Whether two values say the same to a shape: the order of keys counts where it means something. */
export function alike(a: unknown, b: unknown, shape: Shape = FIELDS): boolean {
  if (a === b) return true;
  if (shape.is === 'list' && Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((item, index) => alike(item, b[index], shape.item));
  if (shape.is !== 'object' || !isObject(a) || !isObject(b)) return same(a, b);
  const keys = Object.keys(a);
  const others = Object.keys(b);
  if (keys.length !== others.length || (shape.ordered && keys.some((key, index) => key !== others[index]))) return false;
  return keys.every((key) => Object.hasOwn(b, key) && alike(a[key], b[key], shapeOfKey(shape, key)));
}

/** What a join gathers: the fields both sides changed differently, and who decides them. */
export interface FieldJoin {
  /** Dotted paths, in the order they were found. */
  conflicts: string[];
  /** Which side's value a field in conflict takes. */
  use: 'mine' | 'site';
  /** A side that already decides a field and all below it (its file is in conflict, and one answer settles both). */
  decided?: (path: string) => 'mine' | 'site' | undefined;
}

const dotted = (path: string, key: string): string => (path === '' ? key : `${path}.${key}`);

/** The objects of a list by their key, or `undefined` when one has none or two share one: such a list is one field. */
function listed(value: unknown, key: string): Map<string, JsonObject> | undefined {
  if (value === undefined) return new Map();
  if (!Array.isArray(value)) return undefined;
  const out = new Map<string, JsonObject>();
  for (const item of value) {
    const id = own(item, key);
    if (typeof id !== 'string' || id === '' || out.has(id)) return undefined;
    out.set(id, item as JsonObject);
  }
  return out;
}

/** The ids of a list, or `undefined` when it holds something else, or one twice. */
function idsOf(value: unknown): string[] | undefined {
  if (value === undefined) return [];
  if (!Array.isArray(value) || !value.every((id): id is string => typeof id === 'string')) return undefined;
  return new Set(value).size === value.length ? value : undefined;
}

/** Joins one value; `undefined` is "not there", on any side. */
export function joinValue(base: unknown, mine: unknown, site: unknown, shape: Shape, path: string, join: FieldJoin): unknown {
  const conflict = (): unknown => {
    const decided = join.decided?.(path);
    if (!decided) join.conflicts.push(path);
    return (decided ?? join.use) === 'mine' ? mine : site;
  };
  if (alike(mine, site, shape)) return mine;
  if (alike(mine, base, shape)) return site;
  if (alike(site, base, shape)) return mine;
  if (shape.is === 'settled') return mine === undefined || site === undefined ? (shape.goes ? undefined : (mine ?? site)) : shape.pick(mine, site);
  // Taken out on one side, changed on the other.
  if (mine === undefined || site === undefined) return conflict();
  switch (shape.is) {
    case 'one':
      return conflict();
    case 'joined': {
      const joined = shape.join(base, mine, site);
      return joined === undefined ? conflict() : joined;
    }
    case 'ids': {
      const [b, m, s] = [idsOf(base) ?? [], idsOf(mine), idsOf(site)];
      if (!m || !s) return conflict();
      const decided = join.decided?.(path);
      const { ids, contested } = joinOrder(b, m, s, shape.present ?? presentIn(b, m, s), decided ?? join.use);
      if (contested && !decided) join.conflicts.push(path);
      return ids;
    }
    case 'list': {
      const [b, m, s] = [listed(base, shape.key) ?? new Map<string, JsonObject>(), listed(mine, shape.key), listed(site, shape.key)];
      if (!m || !s) return conflict();
      const values = joinKeys(b, m, s, () => shape.item ?? FIELDS, path, join);
      const { ids, contested } = joinOrder([...b.keys()], [...m.keys()], [...s.keys()], (id) => values.has(id), shape.anyOrder ? 'settle' : join.use);
      if (contested && !shape.anyOrder) join.conflicts.push(path);
      return ids.map((id) => values.get(id));
    }
    default: {
      if (!isObject(mine) || !isObject(site) || (!isObject(base) && !shape.map)) return conflict();
      const [b, m, s] = [isObject(base) ? base : {}, mine, site];
      const at = (value: JsonObject): Map<string, unknown> => new Map(Object.entries(value));
      const values = joinKeys(at(b), at(m), at(s), (key) => shapeOfKey(shape, key), path, join);
      const { ids, contested } = joinOrder(Object.keys(b), Object.keys(m), Object.keys(s), (key) => values.has(key), shape.ordered ? join.use : 'settle');
      if (contested && shape.ordered) join.conflicts.push(path);
      const out = emptyObject();
      for (const key of ids) out[key] = values.get(key);
      return out;
    }
  }
}

/** The fields in conflict between three versions. */
export function conflictsOf(base: unknown, mine: unknown, site: unknown, shape: Shape, decided?: FieldJoin['decided']): string[] {
  const join: FieldJoin = { conflicts: [], use: 'mine', ...(decided ? { decided } : {}) };
  joinValue(base, mine, site, shape, '', join);
  return join.conflicts;
}

function joinKeys(
  base: ReadonlyMap<string, unknown>,
  mine: ReadonlyMap<string, unknown>,
  site: ReadonlyMap<string, unknown>,
  shapeOf: (key: string) => Shape,
  path: string,
  join: FieldJoin,
): Map<string, unknown> {
  const out = new Map<string, unknown>();
  for (const key of new Set([...base.keys(), ...mine.keys(), ...site.keys()])) {
    const value = joinValue(base.get(key), mine.get(key), site.get(key), shapeOf(key), dotted(path, key), join);
    if (value !== undefined) out.set(key, value);
  }
  return out;
}

/** The dotted paths of a conflict, each once and in one order on every computer. */
export const fieldNames = (paths: readonly string[]): string[] => [...new Set(paths)].sort(compareText);
