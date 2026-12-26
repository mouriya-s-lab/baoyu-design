/**
 * Joining a list of ids both sides changed: slides, artboards, a board's drawing order, the keys of an object.
 *
 * The ids neither side moved are the frame: the longest run of ids that stand in the same order in all three lists.
 * Every other id stands in one gap of the frame, on each side, and its gap is joined as any value is: the side that
 * changed it decides. Ids that came to one gap from both sides keep each side's own order; between a run of one side
 * and a run of the other the one whose first id sorts first goes first, so both sides get the same list.
 *
 * An id both sides moved to different gaps is contested: only a person can say where it goes.
 */

import { compareText } from './json.ts';

/** Who decides a contested place: a side, or neither (`settle`: the place nearer the start). */
export type OrderChoice = 'mine' | 'site' | 'settle';

export interface JoinedOrder {
  ids: string[];
  /** Both sides moved the same ids to different places. */
  contested: boolean;
}

const sameList = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && a.every((id, index) => id === b[index]);

/**
 * The longest run of `ids` (in the base's order) that is also in order on both sides, given each side's ranks. Of two
 * as long, the one that keeps the earlier ids, or the `later` ones.
 */
function frameOf(ids: readonly string[], mine: ReadonlyMap<string, number>, site: ReadonlyMap<string, number>, later: boolean): Set<string> {
  // Neighbours in all three lists stay together: a list with few changes is a few blocks, however long it is.
  const blocks: { from: number; to: number; mine: number; site: number }[] = [];
  ids.forEach((id, index) => {
    const [m, s] = [mine.get(id)!, site.get(id)!];
    const last = blocks[blocks.length - 1];
    if (last && m === last.mine + index - last.from && s === last.site + index - last.from) last.to = index + 1;
    else blocks.push({ from: index, to: index + 1, mine: m, site: s });
  });
  const best: number[] = [];
  const before: number[] = [];
  let end = -1;
  blocks.forEach((block, at) => {
    let most = 0;
    let previous = -1;
    for (let i = 0; i < at; i++) {
      const other = blocks[i]!;
      if ((best[i]! > most || (later && best[i] === most)) && other.mine < block.mine && other.site < block.site) [most, previous] = [best[i]!, i];
    }
    best.push(most + block.to - block.from);
    before.push(previous);
    if (end < 0 || best[at]! > best[end]! || (later && best[at] === best[end])) end = at;
  });
  const frame = new Set<string>();
  for (let at = end; at >= 0; at = before[at]!) for (let i = blocks[at]!.from; i < blocks[at]!.to; i++) frame.add(ids[i]!);
  return frame;
}

/** Each id's rank among the ids of `common`. */
function ranks(list: readonly string[], common: ReadonlySet<string>): Map<string, number> {
  const out = new Map<string, number>();
  for (const id of list) if (common.has(id)) out.set(id, out.size);
  return out;
}

/** The gap of the frame each id outside it stands in: how many of the frame's ids come before it. */
function gapsOf(list: readonly string[], frame: ReadonlySet<string>): Map<string, number> {
  const out = new Map<string, number>();
  let gap = 0;
  for (const id of list) {
    if (frame.has(id)) gap += 1;
    else out.set(id, gap);
  }
  return out;
}

/** Two runs that came to one gap, with the ids both have as fixed points. */
function weave(mine: string[], site: string[], choice: OrderChoice): JoinedOrder {
  const [inMine, inSite] = [new Set(mine), new Set(site)];
  const mineCommon = mine.filter((id) => inSite.has(id));
  const siteCommon = site.filter((id) => inMine.has(id));
  const contested = !sameList(mineCommon, siteCommon);
  if (contested) {
    const first = mineCommon.findIndex((id, index) => id !== siteCommon[index]);
    const useMine = choice === 'settle' ? compareText(mineCommon[first]!, siteCommon[first]!) < 0 : choice === 'mine';
    if (useMine) site = site.filter((id) => !inMine.has(id));
    else mine = mine.filter((id) => !inSite.has(id));
  }
  const fixed = new Set(contested ? [] : mineCommon);
  const ids: string[] = [];
  let at = 0;
  let from = 0;
  for (const stop of [...(contested ? [] : mineCommon), undefined]) {
    const a: string[] = [];
    const b: string[] = [];
    for (; at < mine.length && !fixed.has(mine[at]!); at++) a.push(mine[at]!);
    for (; from < site.length && !fixed.has(site[from]!); from++) b.push(site[from]!);
    const mineFirst = a.length === 0 || b.length === 0 || compareText(a[0]!, b[0]!) < 0;
    ids.push(...(mineFirst ? a : b), ...(mineFirst ? b : a));
    if (stop !== undefined) {
      ids.push(stop);
      at += 1;
      from += 1;
    }
  }
  return { ids, contested };
}

function place(base: readonly string[], mine: readonly string[], site: readonly string[], choice: OrderChoice): JoinedOrder {
  if (sameList(mine, site) || sameList(site, base)) return { ids: [...mine], contested: false };
  if (sameList(mine, base)) return { ids: [...site], contested: false };
  // Two neighbours that changed places: either of them moved. What is contested one way may not be the other.
  const joined = placeAround(base, mine, site, choice, false);
  if (!joined.contested) return joined;
  const again = placeAround(base, mine, site, choice, true);
  return again.contested ? joined : again;
}

function placeAround(base: readonly string[], mine: readonly string[], site: readonly string[], choice: OrderChoice, later: boolean): JoinedOrder {
  const [inMine, inSite] = [new Set(mine), new Set(site)];
  const shared = base.filter((id) => inMine.has(id) && inSite.has(id));
  const common = new Set(shared);
  const frame = frameOf(shared, ranks(mine, common), ranks(site, common), later);
  const [was, here, there] = [gapsOf(base, frame), gapsOf(mine, frame), gapsOf(site, frame)];
  const gaps = Array.from({ length: frame.size + 1 }, (): { mine: string[]; site: string[] } => ({ mine: [], site: [] }));
  let contested = false;
  /** Which side's place an id takes. */
  const placeOf = (id: string): 'mine' | 'site' | 'both' => {
    const [b, m, s] = [was.get(id), here.get(id), there.get(id)];
    if (s === undefined) return 'mine';
    if (m === undefined) return 'site';
    if (m === s) return 'both';
    if (m === b) return 'site';
    if (s === b) return 'mine';
    contested = true;
    return choice === 'settle' ? (m < s ? 'mine' : 'site') : choice;
  };
  for (const [id, gap] of here) if (placeOf(id) !== 'site') gaps[gap]!.mine.push(id);
  for (const [id, gap] of there) if (placeOf(id) !== 'mine') gaps[gap]!.site.push(id);
  const ids: string[] = [];
  const frameIds = shared.filter((id) => frame.has(id));
  gaps.forEach((gap, index) => {
    const woven = gap.site.length === 0 ? { ids: gap.mine, contested: false } : gap.mine.length === 0 ? { ids: gap.site, contested: false } : weave(gap.mine, gap.site, choice);
    contested ||= woven.contested;
    ids.push(...woven.ids);
    if (index < frameIds.length) ids.push(frameIds[index]!);
  });
  return { ids, contested };
}

/**
 * Joins a list of ids. `present` says which ids the joined list has (the caller knows what was removed); one that no
 * list places is left out. Joining the result with either side again gives the result: a list for which that does not
 * hold is contested.
 */
export function joinOrder(
  base: readonly string[],
  mine: readonly string[],
  site: readonly string[],
  present: (id: string) => boolean,
  choice: OrderChoice = 'mine',
): JoinedOrder {
  const [b, m, s] = [base, mine, site].map((list) => [...new Set(list)].filter(present)) as [string[], string[], string[]];
  const joined = place(b, m, s, choice);
  if (joined.contested) return joined;
  let ids = joined.ids;
  for (let turn = 0; turn < 4; turn++) {
    const [onMine, onSite] = [place(b, m, ids, choice), place(b, ids, s, choice)];
    if (onMine.contested || onSite.contested) break;
    if (sameList(onMine.ids, ids) && sameList(onSite.ids, ids)) return { ids, contested: false };
    ids = place(b, onMine.ids, onSite.ids, choice).ids;
  }
  return { ids: joined.ids, contested: true };
}

/** The ids a plain list has once joined: what both have, and what one side added. */
export function presentIn(base: readonly string[], mine: readonly string[], site: readonly string[]): (id: string) => boolean {
  const [b, m, s] = [new Set(base), new Set(mine), new Set(site)];
  return (id) => (m.has(id) && s.has(id)) || ((m.has(id) || s.has(id)) && !b.has(id));
}

/** A side's list with items it took out back in it: each after the one it came after at the base. */
export function putBack<T>(list: readonly T[], base: readonly T[], ids: readonly string[], idOf: (item: T) => string | undefined = String): T[] {
  const out = [...list];
  const listed = out.map(idOf);
  const back = new Set(ids.filter((id) => !listed.includes(id)));
  let before = -1;
  for (const item of back.size === 0 ? [] : base) {
    const id = idOf(item);
    if (id !== undefined && back.has(id)) {
      out.splice(before + 1, 0, item);
      listed.splice(before + 1, 0, id);
    }
    const at = listed.indexOf(id);
    if (at >= 0) before = at;
  }
  return out;
}
