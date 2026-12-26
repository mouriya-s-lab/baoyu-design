/**
 * Joins two versions of a doc's folder (`doc/`) that were edited apart since they were the same. Each tab's words are
 * joined by {@link mergeTab}; here are the files around them: the manifest with its tabs, dropdown lists and drawings,
 * deleted tabs, and the names of the doc's people.
 *
 * Pure: it reads and writes no file. What belongs to one copy alone ({@link isOwnFile}: the writing sessions, the lock,
 * the versions each side records) is not part of a join.
 */
import type { ConflictAnswer } from '@openartifactsai/protocol';
import { type DiskDoc, type DocState, docFromDisk, docToDisk, joinFields, mergeTab, sameValue } from '@openartifactsai/docs-core';
import { bytesOf, FilesJoin, isRecord, jsonOf, sameBytes, type StoreFiles, type StoreMerge } from '../store-merge.ts';
import { DELETED_DIR, type DeletedTab, DOC_DIR, type EnumOption, isDocFormat, type Manifest, MANIFEST_FILE, orderBetween, SESSIONS_FILE, type Tab, TABS_DIR, WRITE_LOCK_FILE } from './store.ts';

const MANIFEST = `${DOC_DIR}/${MANIFEST_FILE}`;
const TABS = `${DOC_DIR}/${TABS_DIR}/`;
const BIN = `${TABS}${DELETED_DIR}/`;
const PEOPLE = `${DOC_DIR}/.people.json`;
const OWN = new Set([`${DOC_DIR}/${SESSIONS_FILE}`, `${DOC_DIR}/${WRITE_LOCK_FILE}`]);

/** A file of one copy alone: never compared, sent or joined. */
export const isOwnFile = (path: string): boolean => OWN.has(path) || path.startsWith(`${DOC_DIR}/history/`);

const manifestOf = (files: StoreFiles): Manifest | null => {
  const value = jsonOf(files.get(MANIFEST));
  return value && isDocFormat(value.format) && isRecord(value.tabs) ? (value as unknown as Manifest) : null;
};

export function mergeDocFiles(base: StoreFiles, mine: StoreFiles, site: StoreFiles, answers: readonly ConflictAnswer[] = []): StoreMerge {
  return new DocJoin(base, mine, site, answers).run();
}

class DocJoin extends FilesJoin {
  run(): StoreMerge {
    const [was, here, there] = [manifestOf(this.base), manifestOf(this.mine), manifestOf(this.site)];
    // No manifest both sides had: nothing tells which tabs are new and which were deleted.
    if (was && here && there) this.joinDoc(was, here, there);
    else for (const path of this.paths()) if (path === MANIFEST || path.startsWith(TABS)) this.whole(path);
    for (const path of this.paths()) {
      if (path === MANIFEST || path.startsWith(TABS)) continue;
      if (path === PEOPLE) this.joinPeople();
      else this.whole(path);
    }
    return this.joined();
  }

  private paths(): string[] {
    return [...new Set([...this.site.keys(), ...this.mine.keys()])].filter((path) => !isOwnFile(path)).sort();
  }

  /** What the doc's people go by: the site's name for one both sides renamed. */
  private joinPeople(): void {
    const [was, here, there] = [this.base, this.mine, this.site].map((files) => jsonOf(files.get(PEOPLE)));
    if (!here || !there) return this.whole(PEOPLE);
    const joined = joinFields(was ?? {}, here, there, () => 'site');
    this.put(PEOPLE, sameValue(joined, there) ? this.site.get(PEOPLE)! : sameValue(joined, here) ? this.mine.get(PEOPLE)! : bytesOf(joined));
  }

  // ---- the manifest and the tabs ----

  private joinDoc(was: Manifest, here: Manifest, there: Manifest): void {
    const { tabs: _tabs, deleted: _deleted, enums: _enums, visuals: _visuals, head: _head, updated: _updated, ...rest } = was;
    const own = (manifest: Manifest) => {
      const { tabs: _t, deleted: _d, enums: _e, visuals: _v, head: _h, updated: _u, ...fields } = manifest;
      return fields;
    };
    const fields = joinFields(rest, own(here), own(there), (path) => this.decide({ path: `${MANIFEST}#${path}`, kind: 'changed', label: here.name, fields: [path] })) as Omit<Manifest, 'tabs' | 'enums' | 'head' | 'updated'>;
    const { tabs, deleted } = this.joinTabs(was, here, there);
    const enums = this.joinById('enums', was.enums, here.enums, there.enums, (list) => list.name, (id, list, ours, theirs) => ({
      ...list,
      options: [ours.options, theirs.options].some((options) => sameValue(options, was.enums?.[id]?.options)) ? list.options : this.joinOptions(id, was.enums?.[id]?.options ?? [], ours.options, theirs.options),
    }));
    const visuals = this.joinById('visuals', was.visuals, here.visuals, there.visuals, (drawing) => drawing.description ?? '', (_id, drawing, ours, theirs) => ({ ...drawing, pub: Math.max(ours.pub, theirs.pub) }), ['pub']);
    const joined: Manifest = {
      ...fields,
      updated: here.updated > there.updated ? here.updated : there.updated,
      head: Math.max(here.head, there.head),
      tabs,
      enums,
      ...(Object.keys(visuals).length || there.visuals || here.visuals ? { visuals } : {}),
      ...(Object.keys(deleted).length ? { deleted } : {}),
    };
    // `head` counts the writes of the whole doc: a doc that is neither side's gets the next one.
    const isDocOf = (files: StoreFiles, manifest: Manifest): boolean => {
      const plain = (one: Manifest) => ({ ...one, updated: '', head: 0 });
      const ofTabs = (paths: Iterable<string>) => [...paths].filter((path) => path.startsWith(TABS)).length;
      return (
        sameValue(plain(joined), plain(manifest)) &&
        ofTabs(files.keys()) === ofTabs(this.files.keys()) &&
        [...this.files].every(([path, bytes]) => !path.startsWith(TABS) || sameBytes(bytes, files.get(path)))
      );
    };
    if (isDocOf(this.site, there)) this.put(MANIFEST, this.site.get(MANIFEST)!);
    else if (isDocOf(this.mine, here) && here.head > there.head) this.put(MANIFEST, this.mine.get(MANIFEST)!);
    else this.put(MANIFEST, bytesOf({ ...joined, head: joined.head + 1 }));
  }

  /** Records by id, joined field by field; `settle` finishes one both sides changed, `quiet` fields are its to settle. */
  private joinById<T extends object>(
    kind: string,
    was: Record<string, T> | undefined,
    here: Record<string, T> | undefined,
    there: Record<string, T> | undefined,
    label: (value: T) => string,
    settle: (id: string, joined: T, mine: T, site: T) => T,
    quiet: string[] = [],
  ): Record<string, T> {
    const out: Record<string, T> = {};
    for (const id of new Set([...Object.keys(there ?? {}), ...Object.keys(here ?? {})])) {
      const [had, ours, theirs] = [was?.[id], here?.[id], there?.[id]];
      const path = `${MANIFEST}#${kind}/${id}`;
      let value: T | undefined;
      if (sameValue(ours, theirs) || sameValue(had, ours)) value = theirs;
      else if (sameValue(had, theirs)) value = ours;
      else if (!ours || !theirs) value = this.decide({ path, kind: ours ? 'deleted-there' : 'deleted-here', label: label((ours ?? theirs)!) }) === 'mine' ? ours : theirs;
      else {
        const joined = joinFields(had, ours, theirs, (field) => (quiet.includes(field) || field === 'options' ? 'site' : this.decide({ path, kind: 'changed', label: label(ours), fields: [field] }))) as T;
        value = settle(id, joined, ours, theirs);
      }
      if (value !== undefined) out[id] = value;
    }
    return out;
  }

  /** A dropdown list's options, by their names. */
  private joinOptions(id: string, was: EnumOption[], here: EnumOption[], there: EnumOption[]): EnumOption[] {
    const byName = (options: EnumOption[]) => Object.fromEntries(options.map((option) => [option.name, option]));
    const joined = joinFields(byName(was), byName(here), byName(there), (path) => this.decide({ path: `${MANIFEST}#enums/${id}`, kind: 'changed', fields: [`options.${path}`] })) as Record<string, EnumOption>;
    return Object.values(joined).sort((a, b) => a.order - b.order);
  }

  private tabOf(files: StoreFiles, id: string): { doc: DocState; bytes: Uint8Array } | null {
    const bytes = files.get(`${TABS}${id}.json`) ?? files.get(`${BIN}${id}.json`);
    const disk = jsonOf(bytes);
    return bytes && disk && Array.isArray(disk.blocks) ? { doc: docFromDisk(disk as unknown as DiskDoc), bytes } : null;
  }

  private joinTabs(was: Manifest, here: Manifest, there: Manifest): { tabs: Record<string, Tab>; deleted: Record<string, DeletedTab> } {
    const tabs: Record<string, Tab> = {};
    const deleted: Record<string, DeletedTab> = {};
    /** Whether a side changed a tab since: its words, its name or its place. */
    const changed = (files: StoreFiles, manifest: Manifest, id: string): boolean => {
      const [before, now] = [this.tabOf(this.base, id), this.tabOf(files, id)];
      return !sameValue(was.tabs[id], manifest.tabs[id]) || !before || !now || !sameValue(docToDisk(before.doc), docToDisk(now.doc));
    };
    const ids = new Set([...Object.keys(there.tabs), ...Object.keys(here.tabs)]);
    const kept = new Map<string, boolean>();
    for (const id of ids) {
      const [ours, theirs] = [here.tabs[id], there.tabs[id]];
      let keep = true;
      if (was.tabs[id] && !(ours && theirs)) {
        const [files, manifest] = ours ? [this.mine, here] : [this.site, there];
        keep = changed(files, manifest, id) && (this.decide({ path: `${TABS}${id}.json`, kind: ours ? 'deleted-there' : 'deleted-here', label: (ours ?? theirs)!.name }) === 'mine') === !!ours;
      }
      kept.set(id, keep);
    }
    if (![...kept.values()].some(Boolean)) {
      // Each side deleted what the other left: one side's tabs stay.
      const side = this.decide({ path: `${MANIFEST}#tabs`, kind: 'changed', label: here.name, fields: ['tabs'] }) === 'mine' ? here : there;
      for (const id of Object.keys(side.tabs)) kept.set(id, true);
    }
    for (const id of new Set([...ids, ...Object.keys(there.deleted ?? {}), ...Object.keys(here.deleted ?? {})])) {
      if (kept.get(id)) {
        const [ours, theirs] = [here.tabs[id], there.tabs[id]];
        tabs[id] = !ours || !theirs
          ? { ...(ours ?? theirs)! }
          : { ...(joinFields(was.tabs[id], ours, theirs, (field) =>
              // A new tab whose key an earlier join moved on, to stand after the site's.
              field === 'order' && !was.tabs[id] ? 'site' : this.decide({ path: `${MANIFEST}#tabs/${id}`, kind: 'changed', label: ours.name, fields: [field] }),
            ) as Tab) };
      } else {
        const record = here.deleted?.[id] ?? there.deleted?.[id];
        if (record) deleted[id] = { ...record };
      }
    }
    this.settleTree(tabs, there);
    this.settleOrder(tabs, was, there);
    for (const id of this.contentIds()) this.joinContent(id, id in tabs, id in here.tabs, id in there.tabs);
    return { tabs, deleted };
  }

  /** Every tab with a content file on either side: open ones and deleted ones. */
  private contentIds(): string[] {
    const ids = new Set<string>();
    for (const path of [...this.site.keys(), ...this.mine.keys()]) {
      const name = path.startsWith(BIN) ? path.slice(BIN.length) : path.startsWith(TABS) ? path.slice(TABS.length) : '';
      if (name.endsWith('.json') && !name.includes('/')) ids.add(name.slice(0, -'.json'.length));
      else if (name) this.whole(path);
    }
    return [...ids].sort();
  }

  private joinContent(id: string, open: boolean, openHere: boolean, openThere: boolean): void {
    const path = `${open ? TABS : BIN}${id}.json`;
    const [was, here, there] = [this.tabOf(this.base, id), this.tabOf(this.mine, id), this.tabOf(this.site, id)];
    if (!here || !there) {
      // Of a deleted tab's file that one side does not have, the other's is it.
      const only = here ?? there;
      if (only) this.put(path, only.bytes);
      else for (const file of [`${TABS}${id}.json`, `${BIN}${id}.json`]) this.whole(file);
      return;
    }
    // A tab deleted on one side and written in on the other was asked about as a whole: its words are the writer's.
    if (openHere !== openThere) {
      const writer = openHere ? here : there;
      const other = openHere ? there : here;
      const result = was ? mergeTab(was.doc, writer.doc, other.doc) : { doc: writer.doc, conflicts: [] };
      const joined = result.conflicts.length ? writer.doc : result.doc;
      this.put(path, sameValue(docToDisk(joined), docToDisk(writer.doc)) ? writer.bytes : bytesOf(docToDisk(joined)));
      return;
    }
    const prefix = `${TABS}${id}.json`;
    const answers = new Map([...this.answers].flatMap(([key, use]) => (key === prefix ? [['', use] as const] : key.startsWith(`${prefix}#`) ? [[key.slice(prefix.length + 1), use] as const] : [])));
    const result = mergeTab(was?.doc ?? null, here.doc, there.doc, answers);
    for (const { id: block, ...conflict } of result.conflicts) this.decide({ ...conflict, path: block ? `${prefix}#${block}` : prefix });
    const disk = docToDisk(result.doc);
    this.put(path, sameValue(disk, docToDisk(there.doc)) ? there.bytes : sameValue(disk, docToDisk(here.doc)) ? here.bytes : bytesOf(disk));
  }

  /** Tabs under tabs that are gone come up a level; a circle the two sides' moves make is undone, the site's stays. */
  private settleTree(tabs: Record<string, Tab>, there: Manifest): void {
    for (const tab of Object.values(tabs)) if (tab.subtabOf !== undefined && !tabs[tab.subtabOf]) delete tab.subtabOf;
    for (const [id, tab] of Object.entries(tabs)) {
      const seen = new Set([id]);
      for (let at = tab.subtabOf; at !== undefined; at = tabs[at]?.subtabOf) {
        if (!seen.has(at)) {
          seen.add(at);
          continue;
        }
        const back = there.tabs[id]?.subtabOf;
        if (back !== undefined && back !== tab.subtabOf && tabs[back]) tab.subtabOf = back;
        else delete tab.subtabOf;
        break;
      }
    }
    // What the site had may close another circle with a move from here: then the tab stands at the top.
    for (const [id, tab] of Object.entries(tabs)) {
      const seen = new Set([id]);
      for (let at = tab.subtabOf; at !== undefined && tab.subtabOf !== undefined; at = tabs[at]?.subtabOf) {
        if (seen.has(at)) delete tab.subtabOf;
        seen.add(at);
      }
    }
  }

  /** Two tabs with one sort key (both added last, one on each side): this computer's comes next. */
  private settleOrder(tabs: Record<string, Tab>, was: Manifest, there: Manifest): void {
    const taken = new Map<string, string>();
    const standing = Object.keys(tabs).sort((a, b) => Number(!(a in there.tabs)) - Number(!(b in there.tabs)) || Number(!(a in was.tabs)) - Number(!(b in was.tabs)));
    for (const id of standing) {
      const tab = tabs[id]!;
      if (taken.has(tab.order)) {
        const next = [...taken.keys(), ...Object.values(tabs).map((other) => other.order)].filter((order) => order > tab.order).sort()[0];
        tab.order = orderBetween(tab.order, next);
      }
      taken.set(tab.order, id);
    }
  }
}
