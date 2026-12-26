/**
 * A film: its source files as documents (`db/modules/<name>.json` holds `{kind, text}`), the scenes in the module
 * `scenes.json`, its assets and its other versions.
 *
 * A source file's text is one field, but for `scenes.json`: that one is the film's index, so its scenes are joined as a
 * list. A file too long for one document is kept in parts (`<name>~1`…): the parts come from one side, never from both.
 */

import { HIGHEST, LATEST, conflictsOf, type Shape } from './fields.ts';
import { compareText, ownText, parseObject, same, sameBytes, type JsonObject } from './json.ts';
import { decideItem, everyWay, otherSide, SIDES, writeCompact, type Plan, type Side } from './plan.ts';
import { recordsIn, withRecords } from './records.ts';

const MODULES = 'db/modules/';
const VERSION_MODULES = 'db/version-modules/';
const VERSIONS = 'db/versions/';
const VERSION_EDITS = 'db/version-edits/';
/** Set while the film has other versions. */
const VERSIONS_MARK = 'db/film/versions.json';
const SCENES = `${MODULES}scenes.json.json`;

const SCENES_SHAPE: Shape = { is: 'object', map: true, fields: { v: HIGHEST, scenes: { is: 'list', key: 'id' } } };
/** `n` is the version's place among the others. */
const VERSION_SHAPE: Shape = { is: 'object', fields: { v: HIGHEST, n: HIGHEST } };
const META_SHAPE: Shape = { is: 'object', fields: { v: HIGHEST, updatedAt: LATEST } };

/** The module a document is, or is a part of. */
const moduleOf = (path: string, dir: string): string => path.slice(dir.length, -5).replace(/~[1-9][0-9]?$/, '');
const isPart = (path: string): boolean => /~[1-9][0-9]?\.json$/.test(path);

/** The film's scene list as a side has it, when it can be read. */
const scenesIn = (bytes: Uint8Array | undefined): JsonObject | undefined => {
  const text = ownText(parseObject(bytes), 'text');
  return text === undefined ? undefined : parseObject(text);
};

export function joinMotion(plan: Plan): void {
  const modules = groups(plan, MODULES);
  joinScenes(plan, modules);
  for (const [name, paths] of modules) joinModule(plan, paths, name);
  joinVersions(plan);
  plan.joinDocument('db/film/meta.json', { shape: META_SHAPE });
  // A cover is one choice, and so is an asset: the upload, its kind and its size belong together.
  for (const path of ['db/film/cover.json', ...plan.under('db/assets/')]) plan.joinFile(path, () => path.slice(path.lastIndexOf('/') + 1, -5));
}

/** The documents of each module under a folder. */
function groups(plan: Plan, dir: string): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const path of plan.under(dir)) if (path.endsWith('.json')) out.set(moduleOf(path, dir), [...(out.get(moduleOf(path, dir)) ?? []), path]);
  return out;
}

/** Joins a source file: its document, or all its parts at once. */
function joinModule(plan: Plan, paths: readonly string[], name: string): void {
  if (!paths.some(isPart)) {
    for (const path of paths) plan.joinDocument(path, { label: name });
    return;
  }
  const like = (a: Plan['base'], b: Plan['base']): boolean => paths.every((path) => sameBytes(a.get(path), b.get(path)));
  const any = (tree: Plan['base']): boolean => paths.some((path) => tree.has(path));
  let from: Side = 'mine';
  if (like(plan.mine, plan.base)) from = 'site';
  else if (!like(plan.site, plan.base) && !like(plan.mine, plan.site)) {
    const kind = !any(plan.mine) ? 'deleted-here' : !any(plan.site) ? 'deleted-there' : 'changed';
    from = plan.ask({ path: paths.find((path) => plan.contested(path)) ?? paths[0]!, kind, label: name, ...(kind === 'changed' ? { fields: ['text'] } : {}) }) as Side;
  }
  for (const path of paths) plan.take(path, from);
}

/** The scenes: each its record in `scenes.json` and its module `scene-<id>.js`. Takes the modules it decides out of `modules`. */
function joinScenes(plan: Plan, modules: Map<string, string[]>): void {
  const lists = { base: scenesIn(plan.base.get(SCENES)), mine: scenesIn(plan.mine.get(SCENES)), site: scenesIn(plan.site.get(SCENES)) };
  if (!lists.mine || !lists.site) return;
  const records = { base: recordsIn(lists.base, 'scenes', 'id'), mine: recordsIn(lists.mine, 'scenes', 'id'), site: recordsIn(lists.site, 'scenes', 'id') };
  const by = new Map<string, Side>();
  const asked: string[] = [];
  const sources = [...modules].flatMap(([name, paths]) => (name.startsWith('scene-') && name.endsWith('.js') && paths.some((path) => plan.base.has(path)) ? [name.slice('scene-'.length, -3)] : []));
  const before = new Set([...records.base.keys(), ...sources.filter((id) => records.mine.has(id) || records.site.has(id))]);
  // When each side deleted what the other left, a film without scenes is what neither wants.
  const none = ![...records.mine.keys(), ...records.site.keys()].some((id) => !before.has(id) || (records.mine.has(id) && records.site.has(id)));
  for (const id of [...before].sort(compareText)) {
    const paths = modules.get(`scene-${id}.js`) ?? [];
    // Only listed, with no source: its record is all there is, and is joined with the list.
    if (paths.length === 0) continue;
    const written = (tree: Plan['base']): boolean => paths.some((path) => tree.has(path));
    const decision = decideItem(plan, {
      head: paths[0]!,
      was: true,
      // A scene is there while it is listed, and while the source it had is.
      has: (side) => records[side].has(id) && (written(plan.tree(side)) || !written(plan.base)),
      touched: (side) => none || paths.some((path) => plan.changed(side, path)) || !same(records[side].get(id), records.base.get(id)),
      label: () => SIDES.map((side) => ownText(records[side].get(id), 'name')).find((text) => text) ?? id,
    });
    if (decision === 'join') continue;
    by.set(id, decision);
    if (plan.disputed(paths[0]!)) asked.push(id);
    for (const path of paths) plan.take(path, decision);
    modules.delete(`scene-${id}.js`);
  }
  modules.delete('scenes.json');

  const rules = { label: 'scenes.json' };
  if (by.size === 0 && !plan.contested(SCENES)) return plan.joinDocument(SCENES, rules);
  const base = lists.base ?? {};
  const versions = { base, mine: lists.mine, site: lists.site };
  const listsWith = (stands: ReadonlyMap<string, Side>): [JsonObject, JsonObject, JsonObject] => {
    const decided = { field: 'scenes', key: 'id', by: stands };
    return [withRecords(versions.base, 'base', decided, versions), withRecords(versions.mine, 'mine', decided, versions), withRecords(versions.site, 'site', decided, versions)];
  };
  const settledBy = (path: string): Side | undefined => (path.startsWith('scenes.') ? by.get(path.split('.')[1]!) : undefined);
  const holder = (id: string): Side => (records.mine.has(id) ? 'mine' : 'site');
  const value = plan.joinFields(SCENES, ...listsWith(by), {
    ...rules,
    shape: SCENES_SHAPE,
    decided: settledBy,
    also: everyWay(asked).flatMap((stay) => {
      const stands = new Map([...by].map(([id, side]) => [id, !asked.includes(id) ? side : stay.has(id) ? holder(id) : otherSide(holder(id))]));
      return conflictsOf(...listsWith(stands), SCENES_SHAPE, settledBy);
    }),
  });
  const documents = { mine: parseObject(plan.mine.get(SCENES))!, site: parseObject(plan.site.get(SCENES))! };
  plan.putDocument(SCENES, { ...documents.mine, text: sceneText(value, documents, lists) }, documents, { is: 'object' }, writeCompact);
}

/** The text of a joined scene list: a side's own when it says the same, else laid out as the sides' are. */
function sceneText(value: JsonObject, documents: Readonly<Record<Side, JsonObject>>, lists: Readonly<Record<Side, JsonObject | undefined>>): string {
  const texts = SIDES.map((side) => ownText(documents[side], 'text')!);
  const like = texts.filter((_, index) => same(value, lists[SIDES[index]!]));
  if (like.length > 0) return like.sort(compareText)[0]!;
  const text = JSON.stringify(value, null, texts.some((each) => each.trim().includes('\n')) ? 2 : 0);
  return texts.some((each) => each.endsWith('\n')) ? `${text}\n` : text;
}

/** The film's other versions: what each is, its modules and its records of what was set by hand come and go as one. */
function joinVersions(plan: Plan): void {
  for (const head of plan.under(VERSIONS)) {
    if (!head.endsWith('.json')) continue;
    const id = head.slice(VERSIONS.length, -5);
    const members = [...plan.under(`${VERSION_MODULES}${id}.`), ...plan.under(`${VERSION_EDITS}${id}.`)];
    const decision = decideItem(plan, {
      head,
      was: [head, ...members].some((path) => plan.base.has(path)),
      has: (side) => plan.tree(side).has(head),
      touched: (side) => [head, ...members].some((path) => plan.changed(side, path)),
      label: () => SIDES.map((side) => ownText(parseObject(plan.tree(side).get(head)), 'name')).find((text) => text) ?? id,
    });
    if (decision !== 'join') for (const path of [head, ...members]) plan.take(path, decision);
    else plan.joinDocument(head, { shape: VERSION_SHAPE, label: id });
  }
  for (const [name, paths] of groups(plan, VERSION_MODULES)) joinModule(plan, paths, name);
  // The mark a film with other versions carries: there while one is left.
  if (!plan.paths.includes(VERSIONS_MARK)) return;
  const left = plan.paths.some((path) => path.startsWith(VERSIONS) && plan.result(path) !== undefined);
  if (left) plan.put(VERSIONS_MARK, plan.mine.get(VERSIONS_MARK) ?? plan.site.get(VERSIONS_MARK) ?? plan.base.get(VERSIONS_MARK));
  else if (plan.contested(VERSIONS_MARK) || plan.mine.has(VERSIONS_MARK) !== plan.site.has(VERSIONS_MARK)) plan.put(VERSIONS_MARK, undefined);
  else plan.joinFile(VERSIONS_MARK);
}
