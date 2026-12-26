/** Lists in an index whose records each stand for files: an installed design system, a saved layout. */

import { isObject, own, ownText, type JsonObject } from './json.ts';
import { putBack } from './order.ts';
import type { Side } from './plan.ts';

/** The records of a list by their key (an older index may keep them as an object). */
export function recordsIn(index: unknown, field: string, key: string): Map<string, unknown> {
  const held = own(index, field);
  const list = Array.isArray(held) ? held : isObject(held) ? Object.values(held) : [];
  return new Map(
    list.flatMap((record): [string, unknown][] => {
      const id = ownText(record, key);
      return id ? [[id, record]] : [];
    }),
  );
}

/** What is decided of the records of a list: the side whose files (or whose removal of them) stand. */
export interface DecidedRecords {
  field: string;
  key: string;
  by: ReadonlyMap<string, Side>;
}

/**
 * An index as `side` has it once some records are decided: one the other side's version brings back is there again, as
 * it was at the base, and one that goes is gone from the side that still had it.
 */
export function withRecords(index: JsonObject, side: Side | 'base', decided: DecidedRecords, versions: Readonly<Record<Side | 'base', unknown>>): JsonObject {
  const { field, key, by } = decided;
  const list = own(index, field);
  if (by.size === 0 || (list !== undefined && !Array.isArray(list))) return index;
  const before = own(versions.base, field);
  let next = [...((list as unknown[] | undefined) ?? [])];
  const back: string[] = [];
  for (const [id, stands] of by) {
    if (recordsIn(versions[stands], field, key).has(id)) back.push(id);
    else if (side !== stands) next = next.filter((record) => ownText(record, key) !== id);
  }
  next = putBack(next, Array.isArray(before) ? before : [], back, (record) => ownText(record, key));
  return list === undefined && next.length === 0 ? index : { ...index, [field]: next };
}
