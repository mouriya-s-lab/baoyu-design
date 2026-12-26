/**
 * Joins two versions of a workbook's folder (`sheet/`) that were edited apart since they were the same. The edit log is
 * joined by {@link joinLogs}: the site's log, then this computer's own new edits made again on it. Here are the files
 * around it: the title, the names given to versions, the charts' code, the records of connected tables, the refreshes
 * that brought none, and the files people chose to import.
 *
 * Pure apart from the engine, which only works on the versions given: it reads and writes no file. What belongs to one
 * copy alone ({@link isOwnFile}: the lock) is not part of a join.
 */
import type { ConflictAnswer } from '@openartifactsai/protocol';
import { joinFields, sameValue } from '@openartifactsai/docs-core';
import { type Engine, engineOf, isObject } from '@openartifactsai/sheets-core';
import { sheetsEngine } from '@openartifactsai/wasm-sheets/node';
import { bytesOf, FilesJoin, jsonOf, sameBytes, type StoreFiles, type StoreMerge } from '../store-merge.ts';
import { IMPORTS_DIR } from './files.ts';
import { type Asked, joinLogs, logReplaced } from './merge-log.ts';
import { EDITS_FILE, META_FILE, parseEdits, SHEET_DIR, type StoredEdit, VERSION_NAMES_FILE, WRITE_LOCK_FILE } from './store.ts';
import { REFRESHES_FILE, TABLES_DIR } from './tables.ts';
import { WIDGETS_DIR } from './widgets.ts';

const LOG = `${SHEET_DIR}/${EDITS_FILE}`;
const META = `${SHEET_DIR}/${META_FILE}`;
const VERSION_NAMES = `${SHEET_DIR}/${VERSION_NAMES_FILE}`;
const REFRESHES = `${SHEET_DIR}/${REFRESHES_FILE}`;
const WIDGETS = `${SHEET_DIR}/${WIDGETS_DIR}/`;
const KEPT = [`${SHEET_DIR}/${TABLES_DIR}/`, `${SHEET_DIR}/${IMPORTS_DIR}/`];

/** A file of one copy alone: never compared, sent or joined. */
export const isOwnFile = (path: string): boolean => path === `${SHEET_DIR}/${WRITE_LOCK_FILE}`;

export function mergeSheetFiles(base: StoreFiles, mine: StoreFiles, site: StoreFiles, answers: readonly ConflictAnswer[] = [], engine: Engine = engineOf(sheetsEngine())): StoreMerge {
  return new SheetJoin(base, mine, site, answers, engine).run();
}

/** A log as it is read: its whole edits, and whether something in it is none. */
interface Log {
  edits: StoredEdit[];
  bytes: Uint8Array;
  isDamaged: boolean;
}

/** Reads a log as the store does: a last line without its newline is an edit when it is whole, else it is cut off. */
function logOf(bytes: Uint8Array | undefined): Log {
  const text = bytes ? Buffer.from(bytes).toString('utf8') : '';
  const last = text.slice(text.lastIndexOf('\n') + 1);
  let whole = text;
  if (last) {
    try {
      JSON.parse(last);
      whole = `${text}\n`;
    } catch {
      whole = text.slice(0, text.length - last.length);
    }
  }
  const { edits, damaged } = parseEdits(whole);
  return { edits, bytes: whole === text && bytes ? bytes : new TextEncoder().encode(whole), isDamaged: damaged !== null };
}

/** How many edits both logs start with. */
function commonStart(a: readonly StoredEdit[], b: readonly StoredEdit[]): number {
  const isSame = (one: StoredEdit, other: StoredEdit | undefined): boolean => !!other && one.at === other.at && one.opId === other.opId && one.by === other.by && one.v === other.v && JSON.stringify(one.ops) === JSON.stringify(other.ops);
  const at = a.findIndex((edit, k) => !isSame(edit, b[k]));
  return at < 0 ? a.length : at;
}

const linesOf = (bytes: Uint8Array | undefined): string[] => (bytes ? Buffer.from(bytes).toString('utf8').split('\n').filter((line) => line.trim()) : []);

class SheetJoin extends FilesJoin {
  private readonly engine: Engine;
  /** The conflicts of the log whose label is worked out at the end. */
  private readonly labels = new Map<string, () => string>();

  constructor(base: StoreFiles, mine: StoreFiles, site: StoreFiles, answers: readonly ConflictAnswer[], engine: Engine) {
    super(base, mine, site, answers);
    this.engine = engine;
  }

  run(): StoreMerge {
    this.joinMeta();
    const revisionOf = this.joinLog();
    for (const path of [...new Set([...this.site.keys(), ...this.mine.keys()])].filter((one) => !isOwnFile(one)).sort()) {
      if (path === META || path === LOG) continue;
      if (path === VERSION_NAMES) this.joinVersionNames(revisionOf);
      else if (path === REFRESHES) this.joinRefreshes();
      else if (path.startsWith(WIDGETS)) this.joinWidget(path);
      else if (KEPT.some((dir) => path.startsWith(dir)) && !(this.mine.has(path) && this.site.has(path))) this.files.set(path, (this.site.get(path) ?? this.mine.get(path))!);
      else this.whole(path);
    }
    for (const [path, label] of this.labels) {
      const conflict = this.conflicts.get(path);
      if (conflict) conflict.label = label();
    }
    return this.joined();
  }

  /** A JSON file whose value is one side's keeps that side's bytes. */
  private putJson(path: string, value: Record<string, unknown>, mine: unknown, site: unknown): void {
    this.put(path, sameValue(value, site) ? this.site.get(path)! : sameValue(value, mine) ? this.mine.get(path)! : bytesOf(value));
  }

  private get title(): string {
    const title = jsonOf(this.mine.get(META))?.title ?? jsonOf(this.site.get(META))?.title;
    return typeof title === 'string' ? title : '';
  }

  private joinMeta(): void {
    const [was, here, there] = [this.base, this.mine, this.site].map((files) => jsonOf(files.get(META)));
    if (!here || !there) return this.whole(META);
    // The workbook is the site's: its id, and when it was made.
    const joined = joinFields(was ?? {}, here, there, (field) => (field === 'id' || field === 'createdAt' ? 'site' : this.decide({ path: `${META}#${field}`, kind: 'changed', label: this.title, fields: [field] })));
    this.putJson(META, joined as Record<string, unknown>, here, there);
  }

  // ---- the log ----

  /** Joins the logs, and answers which revision of the joined log each of this computer's is. */
  private joinLog(): (revision: number) => number {
    const [mine, site] = [this.mine.get(LOG), this.site.get(LOG)];
    if (sameBytes(mine, site)) {
      if (site) this.files.set(LOG, site);
      return (revision) => revision;
    }
    const [was, here, there] = [logOf(this.base.get(LOG)), logOf(mine), logOf(site)];
    const common = commonStart(here.edits, there.edits);
    // The log of the last sync opens both, or nothing tells what each side did since. A base that knows of no log and
    // no workbook tells nothing either: only a start both share does.
    const isKnown = this.base.has(LOG) || this.base.has(META) || common > 0 || !here.edits.length || !there.edits.length;
    if (!here.isDamaged && !there.isDamaged && isKnown && common >= was.edits.length && commonStart(was.edits, here.edits) === was.edits.length) {
      if (Buffer.compare(there.bytes, here.bytes.subarray(0, there.bytes.length)) === 0) {
        this.put(LOG, here.bytes);
        return (revision) => revision;
      }
      const joined = joinLogs(common, here.edits, there.edits, this.engine, ({ path, label, ...asked }: Asked) => {
        this.labels.set(`${LOG}#${path}`, label);
        return this.decide({ ...asked, path: `${LOG}#${path}` });
      });
      if (joined) {
        this.putLog(there, joined.added);
        return joined.revisionOf;
      }
    }
    return this.wholeLog(here, there);
  }

  /** The site's log, and more edits after it. */
  private putLog(site: Log, added: readonly StoredEdit[]): void {
    const lines = Buffer.concat([site.bytes, ...added.map((edit) => Buffer.from(`${JSON.stringify(edit)}\n`))]);
    const same = [this.site.get(LOG), this.mine.get(LOG)].find((bytes) => sameBytes(bytes, lines));
    this.put(LOG, same ?? new Uint8Array(lines));
  }

  /** Two logs that cannot be joined: one workbook or the other, whole. This computer's is made again after the site's edits. */
  private wholeLog(here: Log, there: Log): (revision: number) => number {
    const again = there.isDamaged ? null : logReplaced(here.edits, there.edits, this.engine);
    const canStand = again !== null || (there.isDamaged && !here.isDamaged);
    const side = this.decide({ path: LOG, kind: 'changed', label: this.title, ...(canStand ? {} : { offers: ['site' as const] }) });
    if (side === 'site') {
      if (this.site.has(LOG)) this.files.set(LOG, this.site.get(LOG)!);
    } else if (this.conflicts.has(LOG) || !again) {
      if (this.mine.has(LOG)) this.put(LOG, here.bytes);
    } else {
      this.putLog(there, again.added);
      return again.revisionOf;
    }
    return (revision) => revision;
  }

  /** The names given to versions: this computer's follow their edits to where the joined log has them. */
  private joinVersionNames(revisionOf: (revision: number) => number): void {
    const [was, here, there] = [this.base, this.mine, this.site].map((files) => jsonOf(files.get(VERSION_NAMES)));
    const moved = Object.fromEntries(Object.entries(here ?? {}).map(([revision, name]) => [String(revisionOf(Number(revision))), name]));
    const joined = joinFields(was ?? {}, moved, there ?? {}, (revision) =>
      this.decide({ path: `${VERSION_NAMES}#${revision}`, kind: revision in moved ? (there && revision in there ? 'changed' : 'deleted-there') : 'deleted-here', label: String(moved[revision] ?? there?.[revision] ?? ''), fields: [revision] }),
    ) as Record<string, unknown>;
    if (!there && !Object.keys(joined).length) return;
    this.putJson(VERSION_NAMES, joined, here, there);
  }

  // ---- the files by id ----

  /** Refreshes that brought no records: every line of both, in the order they were made. */
  private joinRefreshes(): void {
    const [here, there] = [linesOf(this.mine.get(REFRESHES)), linesOf(this.site.get(REFRESHES))];
    const more = here.filter((line) => !there.includes(line));
    if (!more.length) return void this.files.set(REFRESHES, this.site.get(REFRESHES)!);
    if (there.every((line) => here.includes(line))) return void this.files.set(REFRESHES, this.mine.get(REFRESHES)!);
    const at = (line: string): string => {
      try {
        const outcome: unknown = JSON.parse(line);
        return isObject(outcome) && typeof outcome.at === 'string' ? outcome.at : '';
      } catch {
        return '';
      }
    };
    const lines = [...there, ...more].sort((a, b) => (at(a) < at(b) ? -1 : at(a) > at(b) ? 1 : 0));
    this.put(REFRESHES, new TextEncoder().encode(lines.map((line) => `${line}\n`).join('')));
  }

  /** A chart's code. Published code goes by its number, so a chart both sides published gets one neither has. */
  private joinWidget(path: string): void {
    const [was, mine, site] = [this.base.get(path), this.mine.get(path), this.site.get(path)];
    if (!mine || !site) return void this.files.set(path, (mine ?? site)!);
    const [here, there] = [jsonOf(mine), jsonOf(site)];
    if (sameBytes(mine, site) || sameBytes(was, mine) || sameBytes(was, site) || !here || !there) return this.whole(path);
    if (sameValue([here.code, here.published], [there.code, there.published])) return this.put(path, Number(here.pub) > Number(there.pub) ? mine : site);
    const side = this.decide({ path, kind: 'changed', label: this.captionOf(String(here.id)) || this.title, fields: ['code'] });
    const chosen = side === 'mine' ? here : there;
    const pub = chosen.published === null ? chosen.pub : Math.max(Number(here.pub), Number(there.pub)) + 1;
    this.putJson(path, { ...chosen, pub }, here, there);
  }

  /** What a chart is captioned, as the last edit that sets it has it. */
  private captionOf(widget: string): string {
    const ref = `node/${widget}`;
    const edits = [this.mine, this.site].flatMap((files) => logOf(files.get(LOG)).edits.toReversed());
    for (const op of edits.flatMap(({ ops }) => ops)) {
      if (!isObject(op) || op.kind !== 'setViews') continue;
      for (const { view } of op.views as { view: { name: string; elements: { embed: { ref: string; caption: string } }[] } | null }[]) {
        const element = view?.elements.find(({ embed }) => embed.ref === ref);
        if (element) return element.embed.caption || view!.name;
      }
    }
    return '';
  }
}
