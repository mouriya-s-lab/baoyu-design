/**
 * The design systems a deck or a canvas has installed: a copy of each one's files under `project/ds/<folder>/`, and a
 * record in the index. A copy is worked out from the system it came from, so of two later copies the newer one stands,
 * whole. A copy one side removed and the other changed is asked about once, not once a file.
 */

import { HIGHEST, LATEST, joinValue, timeOf, type Shape } from './fields.ts';
import { own, ownText, same } from './json.ts';
import { decideItem, SIDES, type Plan, type Side } from './plan.ts';
import { recordsIn } from './records.ts';

const DS_DIR = 'project/ds/';

const recordsOf = (index: unknown): Map<string, unknown> => recordsIn(index, 'designSystems', 'namespace');

const RECORD: Shape = { is: 'object', map: true, fields: { copiedAt: LATEST, v: HIGHEST } };

/** How an index's `designSystems` are joined: two later copies of one system as the newer copy's record. */
export const INSTALLED: Shape = {
  is: 'list',
  key: 'namespace',
  anyOrder: true,
  item: {
    is: 'joined',
    join: (base, mine, site) => {
      const [was, here, there] = [base, mine, site].map((record) => timeOf(own(record, 'copiedAt')));
      if (here !== there && here !== was && there !== was) return here! > there! ? mine : site;
      const join = { conflicts: [], use: 'mine' as const };
      const value = joinValue(base, mine, site, RECORD, '', join);
      return join.conflicts.length === 0 ? value : undefined;
    },
  },
};

/** Joins the installed copies' files. Gives, by folder, the side that decides a copy one of them removed. */
export function joinInstalled(plan: Plan, indexes: { base: unknown; mine: unknown; site: unknown }): Map<string, Side> {
  const decided = new Map<string, Side>();
  const records = { base: recordsOf(indexes.base), mine: recordsOf(indexes.mine), site: recordsOf(indexes.site) };
  const folders = new Map<string, string[]>();
  for (const path of plan.under(DS_DIR)) {
    const name = path.slice(DS_DIR.length).split('/', 1)[0]!;
    if (path.length > DS_DIR.length + name.length + 1) folders.set(name, [...(folders.get(name) ?? []), path]);
  }
  for (const [name, paths] of folders) {
    const record = (side: Side): unknown => records[side].get(name);
    const changed = (side: Side): string | undefined => paths.find((path) => plan.changed(side, path));
    const title = (): string | undefined => SIDES.map((side) => ownText(record(side), 'title')).find((text) => text) ?? name;
    const has = (side: Side): boolean => record(side) !== undefined;
    const holder: Side = has('mine') ? 'mine' : 'site';
    const decision = decideItem(plan, {
      head: changed(holder) ?? paths[0]!,
      was: records.base.has(name) || paths.some((path) => plan.base.has(path)),
      has,
      touched: (side) => changed(side) !== undefined || !same(record(side), records.base.get(name)),
      label: title,
    });
    if (decision !== 'join') {
      decided.set(name, decision);
      for (const path of paths) plan.take(path, decision);
      continue;
    }
    const [was, here, there] = [records.base.get(name), record('mine'), record('site')].map((entry) => timeOf(own(entry, 'copiedAt')));
    const newer: Side | undefined = here !== was && there !== was && here !== there ? (here! > there! ? 'mine' : 'site') : undefined;
    for (const path of paths) {
      if (newer) plan.take(path, newer);
      else plan.joinFile(path, title);
    }
  }
  return decided;
}
