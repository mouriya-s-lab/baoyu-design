/**
 * A dashboard: its title, filters and look in `db/dash/`, one document per source in `db/datasets/`, the page's own
 * files in `db/files/` (`{text, edit}`), drafts waiting to be published in `db/drafts/`, and saved rows in `db/data/`.
 */

import { EITHER, HIGHEST, LATEST, ONE, mapOf, timeOf, type Shape } from './fields.ts';
import { compareText, decode, own, ownText, parseObject } from './json.ts';
import { decideItem, SIDES, type Plan, type Side } from './plan.ts';

const DRAFTS = 'db/drafts/';
const DATASETS = 'db/datasets/';
const FILES = 'db/files/';
/** What the owner's live queries last answered. */
const LIVE = /^db\/data\/live(\.json$|\/)/;
/** What the page reports of one person's visits. */
const REPORTS = /^db\/data\/users\/[^/]+\/(check|runs|page|history-[^/]+)\.json$/;

/** Where the data comes from is one choice: its address, its format and its name belong together. */
const DATASET: Shape = { is: 'object', fields: { source: ONE, request: ONE, loader: ONE, updated: LATEST } };
/** `edit` says who wrote the text last. */
const FILE: Shape = { is: 'object', fields: { edit: LATEST } };
const DRAFT: Shape = {
  is: 'object',
  fields: { v: HIGHEST, at: LATEST, changed: LATEST, bytes: HIGHEST, base: EITHER, editors: mapOf(ONE), agent: EITHER, held: EITHER, left: EITHER, saved: EITHER },
};

const nameOf = (path: string): string => path.slice(path.lastIndexOf('/') + 1, -5);

export function joinData(plan: Plan): void {
  for (const path of plan.under(DRAFTS)) {
    if (path.slice(DRAFTS.length).includes('/') || !path.endsWith('.json')) continue;
    joinDraft(plan, path);
  }
  for (const path of plan.under(DRAFTS)) plan.joinFile(path, () => nameOf(path));
  for (const path of plan.under(DATASETS)) {
    const title = SIDES.map((side) => ownText(parseObject(plan.tree(side).get(path)), 'title')).find((text) => text);
    plan.joinDocument(path, { shape: DATASET, label: title ?? nameOf(path) });
  }
  for (const path of plan.under(FILES)) plan.joinDocument(path, { shape: FILE, label: nameOf(path) });
  for (const path of plan.under('db/data/')) if (LIVE.test(path) || REPORTS.test(path)) plan.settleFile(path, later);
}

/** The later of two reports, by the time in it. */
function later(mine: Uint8Array, site: Uint8Array): Uint8Array {
  const [a, b] = [mine, site].map((bytes) => {
    const value = parseObject(bytes);
    return Math.max(timeOf(value), timeOf(own(value, 'failed')));
  }) as [number, number];
  if (a !== b) return a > b ? mine : site;
  return compareText(decode(mine) ?? '', decode(site) ?? '') >= 0 ? mine : site;
}

/** A draft: its record and the documents it holds. Published or discarded on one side and changed on the other is asked about once. */
function joinDraft(plan: Plan, head: string): void {
  const members = plan.under(`${head.slice(0, -5)}/`);
  const decision = decideItem(plan, {
    head,
    was: [head, ...members].some((path) => plan.base.has(path)),
    has: (side: Side) => plan.tree(side).has(head),
    touched: (side: Side) => !plan.base.has(head) || members.some((path) => plan.changed(side, path)),
    label: () => nameOf(head),
  });
  if (decision !== 'join') for (const path of [head, ...members]) plan.take(path, decision);
  else plan.joinDocument(head, { shape: DRAFT });
}
