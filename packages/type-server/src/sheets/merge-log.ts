/**
 * Joins two edit logs of one workbook that share a start: the site's log stays as it is, and this computer's own new
 * edits are made again after it.
 *
 * Three pictures of the workbook tell what each side did: at the last edit both logs have (`was`), as this computer
 * has it (`here`), and as the site has it (`there`). A thing both sides set is a conflict when the three values differ;
 * what one side set back to what it was is no change. Around this computer's edits stand at most two more: one before
 * them, which puts back what they were made on (a row the site deleted, which they write in) and one after them, which
 * sets what the site had where it is kept, and deletes again what stays deleted.
 *
 * An edit left out keeps its place in the log with an operation that changes nothing: joined again, it is known by its
 * op id, and a page that held this computer's log hears of a later revision and loads the workbook again.
 */
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { movedIn } from '@openartifactsai/docs-core';
import type { ConflictKind, StoreConflict } from '@openartifactsai/protocol';
import {
  a1,
  type CellControl,
  type CellFormat,
  type CellToSet,
  columnLetters,
  describeEngine,
  type Engine,
  type EngineSession,
  type EngineSheetContents,
  type EngineWorkbookContents,
  type IdRun,
  type Input,
  type Op,
  type SheetId,
  type SheetSettings,
  usFormulaText,
} from '@openartifactsai/sheets-core';
import {
  Axis,
  BY_FIELD,
  cornersId,
  type CellsSet,
  extentsOf,
  foldRecords,
  formatOf,
  type Leaves,
  leavesOf,
  LineSet,
  opSetting,
  PLAIN,
  recordKey,
  recordsOf,
  type RecordSet,
  runOf,
  runsOf,
  sheetsOf,
  type SheetTouches,
  type Touches,
  touchesOf,
  viewShownBy,
} from './merge-ops.ts';
import type { StoredEdit } from './store.ts';

type Side = 'mine' | 'site';
type AxisName = 'rows' | 'columns';

/** A conflict as it is found: its label is worked out once the joined workbook stands. */
export interface Asked {
  path: string;
  kind: ConflictKind;
  label: () => string;
  fields?: string[];
  offers?: StoreConflict['offers'];
  words?: StoreConflict['words'];
}
/** The answer to a conflict; `mine` meanwhile, for one that has none. */
export type Ask = (asked: Asked) => Side;

export interface JoinedLog {
  /** The edits after the site's. */
  added: StoredEdit[];
  /** This computer's revisions → those of the joined log. */
  revisionOf: (revision: number) => number;
}

/** What a sheet's settings are where nothing sets them. */
const PLAIN_SETTINGS: Record<string, unknown> = { lastFrozenRow: null, lastFrozenColumn: null, areGridlinesHidden: false, interactive: null, isHidden: false };
/** Changes nothing: takes away a view no workbook has. */
const NOTHING: Op = { kind: 'setViews', views: [{ viewId: 'left_out_of_a_join', view: null }] };
const LONGEST_NAME = 100;

const same = isDeepStrictEqual;
const digest = (value: unknown): string => createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 32);
const opsOf = (edits: readonly StoredEdit[]): Op[] => edits.flatMap(({ ops }) => ops as unknown as Op[]);

/** What tells an edit apart in both logs: its op id, else all it holds but its place. */
export const identityOf = ({ v, ops, opId, by, at }: StoredEdit): string => opId ?? `sync_${digest([v, ops, by, at])}`;

/** The first version of the format the operations are written in: what a page that hears them wants told. */
export function versionOf(engine: Engine, ops: readonly Op[]): number {
  const { newest } = describeEngine(engine);
  const session = engine.session();
  try {
    for (let v = 1; v <= newest; v++) {
      const { refusal } = session.answer({ kind: 'replay', edit: { v, base: 0, ops } });
      if (!['formatVersionDoesNotFitOperations', 'unknownFormatVersion', 'formatVersionNoLongerTaken'].includes(String(refusal))) return v;
    }
    return newest;
  } finally {
    session.free();
  }
}

/** Joins the logs from their common start on; `null` when one of them does not apply to its end. */
export function joinLogs(common: number, mine: readonly StoredEdit[], site: readonly StoredEdit[], engine: Engine, ask: Ask): JoinedLog | null {
  const join = new LogJoin(common, mine, site, engine, ask);
  try {
    return join.run();
  } finally {
    join.free();
  }
}

/**
 * This computer's workbook in place of the site's, for logs that cannot be joined: the site's log only grows, so what
 * its workbook holds goes, and this computer's edits are made again from the first. `null` when the engine refuses that.
 */
export function logReplaced(mine: readonly StoredEdit[], site: readonly StoredEdit[], engine: Engine): JoinedLog | null {
  const [near, far] = [mine.map(({ ops }) => JSON.stringify(ops).slice(1)), site.slice(site.length - mine.length).map(({ ops }) => JSON.stringify(ops))];
  // Done before, when the answer to it was not heard.
  if (mine.length && site.length >= mine.length && mine.every((edit, k) => far[k]!.endsWith(near[k]!) && site[site.length - mine.length + k]!.at === edit.at))
    return { added: [], revisionOf: (revision) => site.length - mine.length + revision };
  const session = engine.session();
  try {
    const isMade = (ops: readonly Op[]): boolean => !ops.length || session.answer({ kind: 'apply', ops }).kind === 'applied';
    const theirs = opsOf(site);
    if (!isMade(theirs)) return null;
    const names = new Map<SheetId, unknown>();
    const deleted = new Set<SheetId>();
    for (const op of theirs) {
      for (const { kind, sheetId, value } of recordsOf(op)) if (kind === 'name') names.set(sheetId!, value);
      if (op.kind === 'undeleteSheet') deleted.delete(op.sheetId);
      else if (op.kind === 'deleteSheet') {
        if (op.removedAs === undefined) deleted.add(op.sheetId);
        else names.delete(op.sheetId);
      }
    }
    const out: Op[] = [...deleted].map((sheetId) => ({ kind: 'undeleteSheet', sheetId }));
    for (const [sheetId, name] of names) out.push({ kind: 'deleteSheet', sheetId, removedAs: String(name) });
    if (!isMade(out)) return null;
    const book = session.answer({ kind: 'readWorkbook' }) as unknown as EngineWorkbookContents;
    const rest: Op[] = [];
    if (book.namedRanges?.length) rest.push({ kind: 'setNamedRanges', namedRanges: book.namedRanges.map(({ namedRangeId }) => ({ namedRangeId, namedRange: null })) });
    if (book.views?.length) rest.push({ kind: 'setViews', views: book.views.map(({ viewId }) => ({ viewId, view: null })) });
    if (book.timeZone !== undefined) rest.push({ kind: 'setTimeZone', timeZone: null });
    if (book.locale !== undefined) rest.push({ kind: 'setLocale', locale: describeEngine(engine).localeOfANewWorkbook });
    if (!isMade(rest) || !isMade(opsOf(mine))) return null;

    const held = new Set(site.map(identityOf));
    const again = (edit: StoredEdit): string | undefined => {
      let id = identityOf(edit);
      if (!held.has(id)) return edit.opId;
      while (held.has(id)) id = `sync_${digest(['again', id])}`;
      return id;
    };
    const cleared = [...out, ...rest];
    const added = mine.map((edit, k): StoredEdit => {
      const ops = (k === 0 ? [...cleared, ...(edit.ops as unknown as Op[])] : edit.ops) as unknown as StoredEdit['ops'];
      const opId = again(edit);
      const revision = site.length + k + 1;
      return { revision, v: k === 0 ? versionOf(engine, ops as unknown as Op[]) : edit.v, base: revision - 1, ops, ...(opId !== undefined ? { opId } : {}), by: edit.by, at: edit.at };
    });
    const last = site.at(-1);
    if (!mine.length && last && cleared.length) added.push({ revision: site.length + 1, v: versionOf(engine, cleared), base: site.length, ops: cleared as unknown as StoredEdit['ops'], opId: `sync_${digest([site.length, cleared])}`, by: last.by, at: last.at });
    return { added, revisionOf: (revision) => site.length + revision };
  } finally {
    session.free();
  }
}

/** A sheet as it stands, without its cells but those asked for. */
interface SheetPicture {
  contents: Omit<EngineSheetContents, 'cells'>;
  rows: Axis;
  columns: Axis;
  cells: Map<string, Input>;
}

/** The workbook as an engine session has it. */
class Picture {
  /** The sheets that are not deleted, in their order. */
  readonly sheets = new Map<SheetId, SheetPicture>();

  constructor(session: EngineSession, cellsOf: (sheetId: SheetId) => readonly CellsSet[]) {
    const { sheets } = session.answer({ kind: 'readWorkbook' }) as unknown as EngineWorkbookContents;
    for (const { cells, ...contents } of sheets as EngineSheetContents[]) {
      const wanted = cellsOf(contents.sheetId);
      const held = new Map<string, Input>();
      if (wanted.length) for (const { r, c, input } of cells) if (wanted.some((set) => set.get(r)?.has(c))) held.set(`${r} ${c}`, input);
      this.sheets.set(contents.sheetId, { contents, rows: new Axis(contents.rows), columns: new Axis(contents.columns), cells: held });
    }
  }

  get order(): SheetId[] {
    return [...this.sheets.keys()];
  }

  has(sheetId: SheetId): boolean {
    return this.sheets.has(sheetId);
  }

  isShown(sheetId: SheetId): boolean {
    return this.sheets.get(sheetId)?.contents.isHidden === undefined && this.has(sheetId);
  }

  get shown(): SheetId[] {
    return this.order.filter((id) => this.isShown(id));
  }

  input(sheetId: SheetId, r: string, c: string): Input | null {
    return this.sheets.get(sheetId)?.cells.get(`${r} ${c}`) ?? null;
  }

  /** The text of a cell's formula, with its references where they stand here. */
  formula(sheetId: SheetId, input: Input | null): string | null {
    if (input?.kind !== 'formula') return null;
    return usFormulaText(input.formula, sheetId, (id) => {
      const sheet = this.sheets.get(id);
      const place = (axis: Axis, line: string): number | undefined => (axis.position(line) < 0 ? undefined : axis.position(line));
      return sheet && { name: sheet.contents.name, rowIndex: (r) => place(sheet.rows, r), columnIndex: (c) => place(sheet.columns, c) };
    });
  }
}

/** What each side has, for a conflict to say; nothing where there is no text to say it with. */
function wordsOf([base, mine, site]: readonly (string | null)[]): Pick<Asked, 'words'> {
  const words = Object.entries({ base, mine, site }).filter(([, text]) => typeof text === 'string');
  return words.length ? { words: Object.fromEntries(words) } : {};
}

interface Restore {
  ops: Op[];
  /** The conflict it answers; none for a change of the site's that this computer's edits took back unseen. */
  asked: Asked;
}

class LogJoin {
  private readonly engine: Engine;
  private readonly ask: Ask;
  private readonly common: number;
  private readonly mine: readonly StoredEdit[];
  private readonly site: readonly StoredEdit[];
  /** This computer's edits the site does not have, and the site's that this computer does not. */
  private readonly left: StoredEdit[];
  private readonly siteOnly: StoredEdit[];
  /** Of this computer's edits after the start: the site's revision of each it has. */
  private readonly sent: (number | undefined)[];
  private readonly sessions: EngineSession[] = [];

  private was!: Picture;
  private here!: Picture;
  private there!: Picture;
  /** The joined workbook, once it stands: for the labels of what was asked. */
  private joined: Picture | null = null;
  private isAsked = false;
  private near!: Touches;
  private far!: Touches;
  /** Every other thing either side set: as it was, here and there. */
  private wasSet!: Map<string, unknown>;
  private hereSet!: Map<string, unknown>;
  private thereSet!: Map<string, unknown>;
  /** The dropdowns and views each side's edits give to cells, or show. */
  private usedHere!: ReadonlySet<string>;
  private usedThere!: ReadonlySet<string>;
  /** Things joined with what they belong to. */
  private readonly together = new Set<string>();
  /** The views shown on sheets this computer's edits are left out of, and on sheets brought back. */
  private readonly viewsOfTheSite = new Set<string>();
  private readonly viewsRevived = new Set<string>();
  /** Things that cannot be put back for the edits that change them, which are left out. */
  private readonly notPutBack = new Set<string>();
  /** Dropdowns to take from the cells that have them, and away. */
  private readonly takenAway: { key: string; asked: Asked }[] = [];
  /** The session that has the site's log, and becomes the joined workbook. */
  private session!: EngineSession;

  /** Sheets this computer's edits are left out of, those its deletion or hiding of is, and the moves left out. */
  private readonly dropped = new Set<SheetId>();
  /** Sheets this computer deleted in the end: of its edits to them only that one is made. */
  private readonly deleting = new Map<SheetId, Op>();
  private readonly kept = new Set<SheetId>();
  private readonly leftMoves = { rows: new Map<SheetId, LineSet | 'all'>(), columns: new Map<SheetId, LineSet | 'all'>() };
  private leftSheetMoves: ReadonlySet<SheetId> | 'all' = new Set();
  /** Sheets brought back whole: what this computer has there stands. */
  private readonly revived = new Set<SheetId>();
  /** Sheets the site's workbook knows, deleted ones among them. */
  private known = new Set<SheetId>();

  /** What stands before this computer's edits: what the session has already, and what else they were made on. */
  private readonly ready: Op[] = [];
  private readonly before: Op[] = [];
  private readonly restores: Restore[] = [];
  private readonly cells = new Map<SheetId, CellToSet[]>();
  /** Lines this computer's edits only pass through. */
  private readonly closes: { sheetId: SheetId; axis: AxisName; back: LineSet; lines: LineSet }[] = [];
  private readonly after: Op[] = [];

  constructor(common: number, mine: readonly StoredEdit[], site: readonly StoredEdit[], engine: Engine, ask: Ask) {
    this.engine = engine;
    this.ask = (asked) => {
      this.isAsked = true;
      return ask(asked);
    };
    this.common = common;
    this.mine = mine;
    this.site = site;
    const own = mine.slice(common);
    // An edit keeps its time wherever a sync puts it: another one that was given the same op id is no copy of it.
    const same = (edit: StoredEdit): string => `${identityOf(edit)} ${edit.at}`;
    const theirs = new Map(site.slice(common).map((edit) => [same(edit), edit.revision]));
    this.sent = own.map((edit) => theirs.get(same(edit)));
    this.left = own.filter((_, k) => this.sent[k] === undefined);
    const ids = new Set(own.map(same));
    this.siteOnly = site.slice(common).filter((edit) => !ids.has(same(edit)));
  }

  free(): void {
    for (const session of this.sessions) session.free();
  }

  run(): JoinedLog | null {
    // Nothing new here, or nothing new there: the one side's edits stand as they are.
    if (!this.left.length || !this.siteOnly.length) return this.written([], this.left.map(({ ops }) => ops as unknown as Op[]), []);
    if (!this.look()) return null;
    this.joinSheets();
    this.joinShownSheets();
    if (this.revived.size) this.there = this.pictureOf(this.session);
    for (const sheetId of this.revived) for (const { placement } of this.there.sheets.get(sheetId)?.contents.placements ?? []) this.viewsRevived.add(viewShownBy(placement)!);
    // A deleted sheet that can come back holds its charts too.
    for (const [key, value] of this.thereSet) if (key.startsWith('placement|') && value && this.dropped.has(this.recordOf(key).sheetId!)) this.viewsOfTheSite.add(viewShownBy(value)!);
    this.joinCharts();
    this.joinDropdowns();
    for (const sheetId of this.shared()) {
      if (this.dropped.has(sheetId) || !this.here.has(sheetId) || !this.there.has(sheetId)) continue;
      for (const axis of ['rows', 'columns'] as const) {
        this.joinLines(sheetId, axis);
        if (!this.revived.has(sheetId)) this.joinOrder(sheetId, axis);
      }
      if (this.revived.has(sheetId)) continue;
      this.joinCells(sheetId);
      this.joinFormats(sheetId);
      this.joinSizes(sheetId, 'rows');
      this.joinSizes(sheetId, 'columns');
    }
    this.joinSheetOrder();
    this.joinRecords();
    this.joinInteractives();
    return this.build();
  }

  // ---- the two sides ----

  private open(ops: readonly Op[]): EngineSession | null {
    const session = this.engine.session();
    this.sessions.push(session);
    return !ops.length || this.make(session, ops) ? session : null;
  }

  private make(session: EngineSession, ops: readonly Op[]): boolean {
    return session.answer({ kind: 'apply', ops }).kind === 'applied';
  }

  private pictureOf(session: EngineSession): Picture {
    return new Picture(session, (id) => [this.near.sheets.get(id)?.cells, this.far.sheets.get(id)?.cells].filter((cells) => cells !== undefined));
  }

  /** The sheets both sides changed something of. */
  private shared(): SheetId[] {
    return [...this.near.sheets.keys()].filter((id) => this.far.sheets.has(id));
  }

  private look(): boolean {
    const [near, far] = [opsOf(this.left), opsOf(this.siteOnly)];
    const theirs = new Set(far.flatMap(sheetsOf));
    const both = new Set(near.flatMap(sheetsOf).filter((id) => theirs.has(id)));
    this.near = touchesOf(near, (id) => both.has(id));
    this.far = touchesOf(far, (id) => both.has(id));

    const start = opsOf(this.mine.slice(0, this.common));
    // What both logs have: the start, and this computer's edits up to the last the site has.
    const lastSent = this.sent.findLastIndex((revision) => revision !== undefined);
    const middle = opsOf(this.mine.slice(this.common, this.common + lastSent + 1));
    const here = this.open([...start, ...middle]);
    if (!here) return false;
    this.was = this.pictureOf(here);
    if (!this.make(here, near)) return false;
    this.here = this.pictureOf(here);
    const siteRest = opsOf(this.site.slice(this.common));
    const there = this.open([...start, ...siteRest]);
    if (!there) return false;
    this.session = there;
    this.there = this.pictureOf(there);

    this.usedHere = new Set(near.flatMap(needsOf));
    this.usedThere = new Set(far.flatMap(needsOf));
    const wanted = (key: string): boolean => [this.near.records, this.far.records, this.usedHere, this.usedThere].some((keys) => keys.has(key));
    const started = foldRecords(start, undefined, wanted);
    this.wasSet = foldRecords(middle, started, wanted);
    this.hereSet = foldRecords(near, this.wasSet, wanted);
    this.thereSet = foldRecords(siteRest, started, wanted);
    for (const op of [...start, ...siteRest]) {
      if (op.kind === 'insertSheet') this.known.add(op.sheetId);
      else if (op.kind === 'deleteSheet' && op.removedAs !== undefined) this.known.delete(op.sheetId);
    }
    return true;
  }

  private recordOf(key: string): RecordSet {
    const [kind, sheetId, id] = key.split('|') as [RecordSet['kind'], string, string];
    return { kind, sheetId: sheetId || null, id, value: null };
  }

  /** Before this computer's edits, a thing the site took away stands as they were made on it. */
  private putBack(key: string): void {
    const set = this.recordOf(key);
    const value = this.wasSet.get(key);
    const back = (axis: AxisName): LineSet => this.closes.find((close) => close.sheetId === set.sheetId && close.axis === axis)?.back ?? new LineSet();
    this.before.push(opSetting({ ...set, value: this.onLines(set, value, this.was, (axis) => this.axisOf(this.there, set.sheetId!, axis).set.union(back(axis))) ?? value }));
  }

  /** A group as it can be set again: it ends on lines that are there. `null` when none is. */
  private onLines({ kind, sheetId, id }: RecordSet, value: unknown, held: Picture, live: (axis: AxisName) => LineSet): unknown {
    if (!value || (kind !== 'rowGroup' && kind !== 'columnGroup')) return value;
    const [axis, groups] = kind === 'rowGroup' ? (['rows', 'rowGroups'] as const) : (['columns', 'columnGroups'] as const);
    const ends = held.sheets.get(sheetId!)?.contents[groups]?.find(({ groupId }) => groupId === id)?.ends ?? (value as { ends?: { first: string; last: string } }).ends;
    if (!ends) return value;
    const order = this.axisOf(held, sheetId!, axis);
    const places = [ends.first, ends.last].map((line) => order.position(line));
    const lines = places.includes(-1) ? [] : order.stretches(order.between(Math.min(...places), Math.max(...places)).and(live(axis)));
    return lines.length ? { ...(value as Fields), ends: { first: lines[0]!.first, last: lines.at(-1)!.last } } : null;
  }

  // ---- sheets ----

  private sheetPath(sheetId: SheetId, rest = ''): string {
    return `${sheetId}${rest && `/${rest}`}`;
  }

  private nameOf(sheetId: SheetId): string {
    for (const picture of [this.joined, this.here, this.there, this.was]) {
      const name = picture?.sheets.get(sheetId)?.contents.name;
      if (name !== undefined) return name;
    }
    return sheetId;
  }

  private joinSheets(): void {
    // Two new workbooks, each with the blank sheet its page starts one with: the site's is enough.
    if (this.common === 0) for (const sheetId of this.blankSheets()) this.dropped.add(sheetId);
    // Moved here and deleted there: a place among the sheets is nothing written.
    for (const sheetId of this.near.movedSheets) if (!this.near.sheets.has(sheetId) && !this.there.has(sheetId)) this.dropped.add(sheetId);
    for (const sheetId of this.shared()) {
      const [was, here, there] = [this.was, this.here, this.there].map((picture) => picture.has(sheetId));
      if (here && there) {
        // Brought back on both sides: once.
        if (!was) this.before.push({ kind: 'deleteSheet', sheetId });
      } else if (!here && !there) this.dropped.add(sheetId);
      else if (here) {
        if (!was) continue;
        const asked: Asked = { path: this.sheetPath(sheetId), kind: 'deleted-there', label: () => this.nameOf(sheetId) };
        if (!this.near.sheets.get(sheetId)!.isChanged || this.ask(asked) === 'site') this.dropped.add(sheetId);
        else if (!this.revive(sheetId)) {
          this.ask({ ...asked, offers: ['site'] });
          this.dropped.add(sheetId);
        }
      } else if (!was) this.dropped.add(sheetId);
      else if (this.far.sheets.get(sheetId)!.isChanged && this.ask({ path: this.sheetPath(sheetId), kind: 'deleted-here', label: () => this.nameOf(sheetId) }) === 'site') this.dropped.add(sheetId);
      else {
        const deletion = opsOf(this.left).findLast((op) => op.kind === 'deleteSheet' && op.sheetId === sheetId);
        if (deletion) this.deleting.set(sheetId, deletion);
      }
    }
  }

  private blankSheets(): SheetId[] {
    if (!this.there.sheets.size) return [];
    const blank = new Set<SheetId>();
    for (const op of opsOf(this.left)) {
      if (op.kind === 'insertSheet') blank.add(op.sheetId);
      else if (op.kind !== 'insertRows' && op.kind !== 'insertColumns') for (const id of sheetsOf(op)) blank.delete(id);
    }
    return [...blank];
  }

  /** Brings back a sheet the site deleted, as it was then; false when the engine cannot. */
  private revive(sheetId: SheetId): boolean {
    if (this.revived.has(sheetId)) return true;
    const ops: Op[] | null = this.known.has(sheetId) ? [{ kind: 'undeleteSheet', sheetId }] : this.madeAgain(sheetId);
    if (!ops || !this.make(this.session, ops)) return false;
    this.dropped.delete(sheetId);
    this.ready.push(...ops);
    this.known.add(sheetId);
    this.revived.add(sheetId);
    return true;
  }

  /** The operations that make a sheet removed for good again: the engine works them out, as for going back to the revision before. */
  private madeAgain(sheetId: SheetId): Op[] | null {
    const removes = (op: Op): boolean => op.kind === 'deleteSheet' && op.sheetId === sheetId && op.removedAs !== undefined;
    const at = this.site.findLastIndex(({ ops }) => (ops as unknown as Op[]).some(removes));
    if (at < 0) return null;
    const ops = this.site[at]!.ops as unknown as Op[];
    const k = ops.findLastIndex(removes);
    const edits = this.site.slice(0, at).map(({ v, base, ops: made }) => ({ v, base, ops: made as unknown as Op[] }));
    if (k > 0) edits.push({ v: versionOf(this.engine, ops.slice(0, k)), base: edits.length, ops: ops.slice(0, k) });
    edits.push({ v: versionOf(this.engine, [ops[k]!]), base: edits.length, ops: [ops[k]!] });
    const session = this.engine.session();
    try {
      const answer = session.answer({ kind: 'editsThatRestore', revision: edits.length - 1, edits });
      if (answer.kind !== 'editsThatTakeBack') return null;
      return (answer.edits as { ops: Op[] }[]).flatMap((edit) => edit.ops).map((op) => (op.kind === 'insertSheet' ? { ...op, after: this.standingBefore(op.after) } : op));
    } finally {
      session.free();
    }
  }

  /** The sheet to stand after: the one named, else the nearest before it that is there. */
  private standingBefore(after: SheetId | null, moved: readonly SheetId[] = []): SheetId | null {
    if (after === null || this.known.has(after)) return after;
    for (const order of [this.was.order, this.here.order]) {
      const at = order.indexOf(after);
      if (at >= 0) return order.slice(0, at).findLast((id) => this.known.has(id) && !moved.includes(id)) ?? null;
    }
    return null;
  }

  /** Each side left a sheet shown, and together they leave none. */
  private joinShownSheets(): void {
    const { was, here, there, dropped } = this;
    const isHidden = (sheetId: SheetId): boolean =>
      this.near.records.get(recordKey({ kind: 'settings', sheetId, id: '' }))?.fields?.has('isHidden') && !dropped.has(sheetId) && here.has(sheetId) ? !here.isShown(sheetId) : !there.isShown(sheetId);
    const isGone = (sheetId: SheetId): boolean => was.has(sheetId) && !here.has(sheetId) && !dropped.has(sheetId);
    const stands =
      there.order.some((id) => !isGone(id) && !isHidden(id)) || here.shown.some((id) => !there.has(id) && !dropped.has(id) && (!was.has(id) || this.revived.has(id)));
    if (stands || !there.shown.length || !here.shown.length) return;
    const asked: Asked = { path: 'sheets', kind: 'changed', label: () => [...here.shown, ...there.shown].map((id) => this.nameOf(id)).join(', '), fields: ['isHidden'] };
    let isBack = false;
    if (this.ask(asked) === 'mine')
      for (const sheetId of here.shown) isBack = there.has(sheetId) || this.revive(sheetId) || isBack;
    if (!isBack) {
      this.ask({ ...asked, offers: ['site'] });
      for (const id of there.shown) this.kept.add(id);
      return;
    }
    for (const sheetId of here.shown) if (there.has(sheetId)) this.restores.push({ asked, ops: [{ kind: 'setSheetSettings', sheets: [{ sheetId, settings: { isHidden: false } }] }] });
  }

  private joinSheetOrder(): void {
    if (!this.near.movedSheets.size || !this.far.movedSheets.size) return;
    const common = this.was.order.filter((id) => this.here.has(id) && this.there.has(id));
    const inOrder = (picture: Picture): SheetId[] => picture.order.filter((id) => common.includes(id));
    const [was, here, there] = [common, inOrder(this.here), inOrder(this.there)];
    if (same(here, was)) this.leftSheetMoves = 'all';
    else if (!same(there, was) && !same(here, there)) {
      const both = [...this.near.movedSheets].filter((id) => this.far.movedSheets.has(id));
      const asked: Asked = { path: 'sheets/order', kind: 'changed', label: () => both.map((id) => this.nameOf(id)).join(', '), fields: ['order'] };
      if (both.length && this.ask(asked) === 'site') this.leftSheetMoves = new Set(both);
    }
  }

  // ---- rows and columns ----

  private axisOf(picture: Picture | null, sheetId: SheetId, axis: AxisName): Axis {
    return picture?.sheets.get(sheetId)?.[axis] ?? new Axis();
  }

  /** `Budget!C7`, `Budget!B2:C9`, `Budget!5:7`: where the lines are now, or were last. */
  private address(sheetId: SheetId, rows?: readonly [string, string], columns?: readonly [string, string]): string {
    const name = this.nameOf(sheetId);
    for (const picture of [this.joined, this.here, this.there, this.was]) {
      const places = (axis: AxisName, ends: readonly [string, string] | undefined) => ends?.map((id) => this.axisOf(picture, sheetId, axis).position(id)).sort((a, b) => a - b);
      const [r, c] = [places('rows', rows), places('columns', columns)];
      if (r?.includes(-1) || c?.includes(-1) || (!r && !c)) continue;
      if (r && c) return `${name}!${r[0] === r[1] && c[0] === c[1] ? a1(r[0]!, c[0]!) : `${a1(r[0]!, c[0]!)}:${a1(r[1]!, c[1]!)}`}`;
      return `${name}!${r ? `${r[0]! + 1}:${r[1]! + 1}` : `${columnLetters(c![0]!)}:${columnLetters(c![1]!)}`}`;
    }
    return name;
  }

  private linesPath(sheetId: SheetId, axis: AxisName, first: string, last: string): string {
    return this.sheetPath(sheetId, `${axis}/${first === last ? first : `${first}..${last}`}`);
  }

  private linesOp(kind: 'delete' | 'undelete', sheetId: SheetId, axis: AxisName, lines: LineSet): Op {
    return axis === 'rows' ? { kind: `${kind}Rows`, sheetId, rows: lines.runs() } : { kind: `${kind}Columns`, sheetId, columns: lines.runs() };
  }

  /** Of lines the other side deleted, those a side wrote in: a cell filled, or a look, a size or a thing all of whose lines they are. */
  private writtenIn(side: Side, sheetId: SheetId, axis: AxisName, gone: LineSet): LineSet {
    const [touches, now, order] = side === 'mine' ? [this.near, this.hereSet, this.axisOf(this.here, sheetId, axis)] : [this.far, this.thereSet, this.axisOf(this.there, sheetId, axis)];
    const dead = gone.and(order.set);
    if (dead.isEmpty) return dead;
    const sheet = touches.sheets.get(sheetId)!;
    const [ids, runs] = [new Set<string>(), [] as IdRun[]];
    for (const [r, row] of sheet.cells)
      for (const [c, isEmptied] of row) {
        const line = axis === 'rows' ? r : c;
        if (!isEmptied && !ids.has(line) && dead.has(line)) ids.add(line);
      }
    const take = (lines: LineSet): void => {
      const live = lines.and(order.set);
      if (!live.isEmpty && live.minus(dead).isEmpty) runs.push(...live.runs());
    };
    for (const block of sheet.formats) take(LineSet.of(block[axis]));
    for (const run of axis === 'rows' ? sheet.heightsGiven : sheet.widthsGiven) take(LineSet.of([run]));
    for (const [key, { set }] of touches.records) {
      const value = now.get(key);
      const on = set.kind === 'namedRange' ? (value as { cells?: { sheetId: string } } | null)?.cells?.sheetId : set.sheetId;
      if (on !== sheetId || !value || same(value, this.wasSet.get(key))) continue;
      for (const extent of extentsOf(set.kind, value)) {
        const places = extent[axis]?.map((id) => order.position(id));
        if (places && !places.includes(-1)) take(order.between(Math.min(...places), Math.max(...places)));
      }
    }
    return LineSet.ofIds(ids).union(LineSet.of(runs));
  }

  private joinLines(sheetId: SheetId, axis: AxisName): void {
    const [was, here, there] = [this.was, this.here, this.there].map((picture) => this.axisOf(picture, sheetId, axis)) as [Axis, Axis, Axis];
    const near = this.near.sheets.get(sheetId)!;
    const label = (lines: readonly [string, string]) => () => (axis === 'rows' ? this.address(sheetId, lines) : this.address(sheetId, undefined, lines));

    // Deleted there: this computer's edits find the lines they name, and lines nothing was written in go again.
    const goneThere = was.set.minus(there.set);
    let stays = new LineSet();
    const written = this.writtenIn('mine', sheetId, axis, goneThere);
    for (const { first, last, lines } of here.stretches(written)) {
      const asked: Asked = { path: this.linesPath(sheetId, axis, first, last), kind: 'deleted-there', label: label([first, last]) };
      if (this.revived.has(sheetId) || this.ask(asked) === 'mine') stays = stays.union(lines);
    }
    const named = LineSet.of(axis === 'rows' ? near.namedRows : near.namedColumns);
    const back = goneThere.and(named).union(written);
    if (!back.isEmpty) this.before.push(this.linesOp('undelete', sheetId, axis, back));
    this.closes.push({ sheetId, axis, back, lines: back.minus(stays) });

    // Brought back there: this computer's edits find them deleted, and what they leave deleted comes back.
    const backThere = there.set.minus(was.set).and(named);
    if (!backThere.isEmpty) {
      this.before.push(this.linesOp('delete', sheetId, axis, backThere));
      const lost = backThere.minus(here.set);
      if (!lost.isEmpty) this.restores.push({ asked: this.plainly(sheetId, axis), ops: [this.linesOp('undelete', sheetId, axis, lost)] });
    }
    if (this.revived.has(sheetId)) return;

    // Deleted here, and written in there.
    const goneHere = was.set.minus(here.set).and(there.set);
    for (const { first, last, lines } of there.stretches(this.writtenIn('site', sheetId, axis, goneHere))) {
      const asked: Asked = { path: this.linesPath(sheetId, axis, first, last), kind: 'deleted-here', label: label([first, last]) };
      if (this.ask(asked) !== 'site') continue;
      this.restores.push({ asked, ops: [this.linesOp('undelete', sheetId, axis, lines)] });
      for (const [r, row] of near.cells) for (const c of row.keys()) if (lines.has(axis === 'rows' ? r : c)) this.putCell(sheetId, r, c);
    }
  }

  private joinOrder(sheetId: SheetId, axis: AxisName): void {
    const moved = (touches: Touches): LineSet => {
      const sheet = touches.sheets.get(sheetId)!;
      return LineSet.of(axis === 'rows' ? sheet.movedRows : sheet.movedColumns);
    };
    const [near, far] = [moved(this.near), moved(this.far)];
    if (near.isEmpty || far.isEmpty) return;
    const axes = [this.was, this.here, this.there].map((picture) => this.axisOf(picture, sheetId, axis)) as [Axis, Axis, Axis];
    const common = axes[0].set.and(axes[1].set).and(axes[2].set);
    const [was, here, there] = axes.map((one) => one.inOrder(common)) as [string[], string[], string[]];
    if (same(here, was)) this.leftMoves[axis].set(sheetId, 'all');
    else if (!same(there, was) && !same(here, there)) {
      const both = near.and(far).and(common);
      const ends = axes[1].stretches(both);
      if (!ends.length) return;
      const lines = [ends[0]!.first, ends.at(-1)!.last] as const;
      const asked: Asked = { path: this.sheetPath(sheetId, axis), kind: 'changed', label: () => (axis === 'rows' ? this.address(sheetId, lines) : this.address(sheetId, undefined, lines)), fields: ['order'] };
      if (this.ask(asked) === 'site') this.leftMoves[axis].set(sheetId, both);
    }
  }

  // ---- cells, formats and sizes ----

  private cellPath(sheetId: SheetId, r: string, c: string): string {
    return this.sheetPath(sheetId, `${r}/${c}`);
  }

  /** At the end, a cell holds what the site had. */
  private putCell(sheetId: SheetId, r: string, c: string): void {
    const cells = this.cells.get(sheetId) ?? [];
    this.cells.set(sheetId, cells);
    if (!cells.some((cell) => cell.r === r && cell.c === c)) cells.push({ r, c, input: this.there.input(sheetId, r, c) });
  }

  private isLive(picture: Picture, sheetId: SheetId, r: string, c: string): boolean {
    return this.axisOf(picture, sheetId, 'rows').position(r) >= 0 && this.axisOf(picture, sheetId, 'columns').position(c) >= 0;
  }

  private joinCells(sheetId: SheetId): void {
    const [near, far] = [this.near.sheets.get(sheetId)!.cells, this.far.sheets.get(sheetId)!.cells];
    const both: { r: string; c: string }[] = [];
    for (const [r, row] of near) for (const c of row.keys()) if (far.get(r)?.has(c) && this.isLive(this.here, sheetId, r, c) && this.isLive(this.there, sheetId, r, c)) both.push({ r, c });
    for (const { r, c } of both) {
      const [was, here, there] = [this.was, this.here, this.there].map((picture) => picture.input(sheetId, r, c));
      if (same(there, was) || same(here, there)) continue;
      const words = () => wordsOf([this.was.formula(sheetId, was), this.here.formula(sheetId, here), this.there.formula(sheetId, there)]);
      if (same(here, was) || this.ask({ path: this.cellPath(sheetId, r, c), kind: 'changed', label: () => this.address(sheetId, [r, r], [c, c]), fields: ['value'], ...words() }) === 'site') this.putCell(sheetId, r, c);
    }
  }

  private joinFormats(sheetId: SheetId): void {
    const [near, far] = [this.near.sheets.get(sheetId)!.formats, this.far.sheets.get(sheetId)!.formats];
    if (!near.length || !far.length) return;
    const pictures = [this.was, this.here, this.there].map((picture) => picture.sheets.get(sheetId)?.contents.cellFormats ?? []);
    const pieces = (axis: AxisName): IdRun[] => {
      const lines = LineSet.of(near.flatMap((block) => block[axis]))
        .and(LineSet.of(far.flatMap((block) => block[axis])))
        .and(this.axisOf(this.here, sheetId, axis).set)
        .and(this.axisOf(this.there, sheetId, axis).set);
      return cut(lines, [near, far, ...pictures].flatMap((blocks) => blocks.flatMap((block) => block[axis])));
    };
    // Every piece of rows by every piece of columns is formatted as one: a rectangle no block cuts.
    const [rows, columns] = [pieces('rows'), pieces('columns')];
    if (!rows.length || !columns.length) return;
    const paint = (blocks: readonly { rows: IdRun[]; columns: IdRun[]; leaves: Leaves }[]): (Leaves | undefined)[] => {
      const out = new Array<Leaves | undefined>(rows.length * columns.length);
      for (const block of blocks) {
        const [inRows, inColumns] = [LineSet.of(block.rows), LineSet.of(block.columns)];
        const across = columns.flatMap((run, j) => (inColumns.has(`${run.base}.${run.first}`) ? [j] : []));
        if (across.length)
          for (const [i, run] of rows.entries()) if (inRows.has(`${run.base}.${run.first}`)) for (const j of across) out[i * columns.length + j] = { ...out[i * columns.length + j], ...block.leaves };
      }
      return out;
    };
    const [setHere, setThere] = [paint(near), paint(far)];
    const [was, here, there] = pictures.map((blocks) => paint(blocks.map((block) => ({ ...block, leaves: leavesOf(block.format as CellFormat) }))));
    const clashes: string[][] = [];
    const quiet: Leaves[] = [];
    for (let k = 0; k < rows.length * columns.length; k++) {
      const [mine, theirs] = [setHere[k], setThere[k]];
      clashes.push([]);
      quiet.push({});
      if (!mine || !theirs) continue;
      for (const leaf of Object.keys(mine)) {
        if (!(leaf in theirs)) continue;
        const [b, m, s] = [was, here, there].map((painted) => painted![k]?.[leaf] ?? PLAIN[leaf]);
        // A dropdown goes to its cells, or not, with the answer about the dropdown.
        if (same(s, b) || same(m, s) || this.isJoinedDropdown(sheetId, s)) continue;
        if (same(m, b)) quiet[k]![leaf] = s;
        else clashes[k]!.push(leaf);
      }
      clashes[k]!.sort();
    }
    const put = (asked: Asked, k: number, leaves: Leaves): void => {
      const [row, column] = [rows[Math.floor(k / columns.length)]!, columns[k % columns.length]!];
      this.restores.push({ asked, ops: [{ kind: 'setCellFormats', sheetId, formats: [{ rows: [row], columns: [column], format: formatOf(leaves) }] }] });
    };
    for (const { top, bottom, left, right, leaves } of rectangles(rows, columns, clashes)) {
      const [r, c] = [spanOf(rows[top]!, rows[bottom]!), spanOf(columns[left]!, columns[right]!)];
      const part = ([first, last]: readonly [string, string]): string => (first === last ? first : `${first}..${last}`);
      const asked: Asked = { path: this.sheetPath(sheetId, `${part(r)}/${part(c)}`), kind: 'changed', label: () => this.address(sheetId, r, c), fields: leaves };
      if (this.ask(asked) === 'site')
        for (let i = top; i <= bottom; i++)
          for (let j = left; j <= right; j++) {
            const k = i * columns.length + j;
            put(asked, k, Object.fromEntries(leaves.map((leaf) => [leaf, there![k]?.[leaf] ?? PLAIN[leaf]])));
          }
    }
    for (const [k, leaves] of quiet.entries()) if (Object.keys(leaves).length) put(this.plainly(sheetId, 'formats'), k, leaves);
  }

  /** A change of the site's set again after this computer's edits took it back: asked about only when it cannot be. */
  private plainly(sheetId: SheetId | null, what: string): Asked {
    return { path: sheetId ? this.sheetPath(sheetId, what) : what, kind: 'changed', label: () => (sheetId ? this.nameOf(sheetId) : what) };
  }

  private joinSizes(sheetId: SheetId, axis: AxisName): void {
    const sizes = (touches: Touches): IdRun[] => touches.sheets.get(sheetId)![axis === 'rows' ? 'heights' : 'widths'];
    const [near, far] = [sizes(this.near), sizes(this.far)];
    if (!near.length || !far.length) return;
    const held = [this.was, this.here, this.there].map((picture) => {
      const contents = picture.sheets.get(sheetId)?.contents;
      return axis === 'rows' ? (contents?.rowHeights ?? []).map(({ rows: run, heightInPixels: size }) => ({ run, size })) : (contents?.columnWidths ?? []).map(({ columns: run, widthInPixels: size }) => ({ run, size }));
    });
    const lines = LineSet.of(near).and(LineSet.of(far)).and(this.axisOf(this.here, sheetId, axis).set).and(this.axisOf(this.there, sheetId, axis).set);
    const pieces = cut(lines, [...near, ...far, ...held.flatMap((all) => all.map(({ run }) => run))]);
    const put = (asked: Asked, run: IdRun, size: number | null): void => {
      this.restores.push({ asked, ops: [axis === 'rows' ? { kind: 'setRowHeights', sheetId, heights: [{ rows: run, heightInPixels: size }] } : { kind: 'setColumnWidths', sheetId, widths: [{ columns: run, widthInPixels: size }] }] });
    };
    const clashes: string[][] = [];
    const theirs: (number | null)[] = [];
    for (const run of pieces) {
      const [b, m, s] = held.map((all) => all.find(({ run: { base, first, count } }) => base === run.base && first <= run.first && run.first < first + count)?.size ?? null) as [number | null, number | null, number | null];
      theirs.push(s);
      const isClash = s !== b && m !== s;
      if (isClash && m === b) put(this.plainly(sheetId, axis), run, s);
      clashes.push(isClash && m !== b ? ['size'] : []);
    }
    for (const { top, bottom } of rectangles(pieces, [{ base: '', first: 0, count: 1 }], clashes)) {
      const [first, last] = spanOf(pieces[top]!, pieces[bottom]!);
      const asked: Asked = {
        path: this.linesPath(sheetId, axis, first, last),
        kind: 'changed',
        label: () => (axis === 'rows' ? this.address(sheetId, [first, last]) : this.address(sheetId, undefined, [first, last])),
        fields: [axis === 'rows' ? 'height' : 'width'],
      };
      if (this.ask(asked) === 'site') for (let i = top; i <= bottom; i++) put(asked, pieces[i]!, theirs[i]!);
    }
  }

  // ---- charts and dropdowns ----

  private keysOf(kind: RecordSet['kind']): string[] {
    const keys = [this.near.records.keys(), this.far.records.keys(), this.usedHere, this.usedThere].flatMap((all) => [...all]);
    return [...new Set(keys)].filter((key) => key.startsWith(`${kind}|`));
  }

  private valuesOf(key: string): [unknown, unknown, unknown] {
    return [this.wasSet.get(key) ?? null, this.hereSet.get(key) ?? null, this.thereSet.get(key) ?? null];
  }

  /** Whether both sides still have the sheet, and this computer's edits to it are made. */
  private isJoined(sheetId: SheetId): boolean {
    return this.here.has(sheetId) && this.there.has(sheetId) && !this.dropped.has(sheetId) && !this.revived.has(sheetId);
  }

  /**
   * A chart is a view and the places that show it. One side deleting it while the other changed either is one question,
   * and what is kept or goes is both.
   */
  private joinCharts(): void {
    const places = new Map<string, string[]>();
    for (const key of this.keysOf('placement'))
      for (const viewId of new Set(this.valuesOf(key).map(viewShownBy)))
        if (viewId !== undefined && this.isJoined(this.recordOf(key).sheetId!)) places.set(viewId, [...(places.get(viewId) ?? []), key]);
    for (const key of this.keysOf('view')) {
      const set = this.recordOf(key);
      const [was, here, there] = this.valuesOf(key);
      if (this.viewsRevived.has(set.id)) {
        // It came back with its sheet: this computer's edits may delete it, and change it.
        this.together.add(key);
        if (here === null) this.takeFromSheets(set.id, this.revived);
        continue;
      }
      // Deleted on both sides: this computer's edits before its deletion find it there.
      if (was !== null && here === null && there === null && this.usedHere.has(key)) this.putBack(key);
      if (was === null || (here === null) === (there === null) || this.viewsOfTheSite.has(set.id)) continue;
      const all = [key, ...(places.get(set.id) ?? [])];
      const [records, used, k] = here === null ? [this.far.records, this.usedThere, 2] : [this.near.records, this.usedHere, 1];
      if (!used.has(key) && !all.some((one) => records.has(one))) continue;
      for (const one of all) this.together.add(one);
      const held = all.map((one) => ({ one, before: this.valuesOf(one)[0], value: this.valuesOf(one)[k] })).filter(({ value }) => value !== null);
      const isChanged = held.some(({ before, value }) => !same(before, value));
      const asked: Asked = { path: this.recordPath(set), kind: here === null ? 'deleted-here' : 'deleted-there', label: () => this.recordLabel(set, here ?? there) };
      const put = (one: string, value: unknown): void => void this.restores.push({ asked, ops: [opSetting({ ...this.recordOf(one), value })] });
      if (here === null) {
        // This computer's edits delete the view, which nothing may show then.
        for (const { one, before } of held) if (one !== key && before === null) this.before.push(opSetting(this.recordOf(one)));
        this.takeFromSheets(set.id, this.deleting.keys());
        if (isChanged && this.ask(asked) === 'site') for (const { one, value } of held) put(one, value);
        continue;
      }
      this.putBack(key);
      const isShownBack = [...this.hereSet].some(([one, value]) => one.startsWith('placement|') && viewShownBy(value) === set.id && this.revived.has(this.recordOf(one).sheetId!));
      const stays = isShownBack || (isChanged && this.ask(asked) === 'mine');
      for (const { one, value } of held) put(one, stays ? value : null);
    }
  }

  /** Before this computer's edits delete a view, nothing on these sheets shows it. */
  private takeFromSheets(viewId: string, sheets: Iterable<SheetId>): void {
    for (const sheetId of sheets)
      for (const { placementId, placement } of this.there.sheets.get(sheetId)?.contents.placements ?? [])
        if (viewShownBy(placement) === viewId) this.before.push(opSetting({ kind: 'placement', sheetId, id: placementId, value: null }));
  }

  /** A dropdown one side deleted, and the other changed or gave to cells. */
  private joinDropdowns(): void {
    for (const key of this.keysOf('dropdown')) {
      const set = this.recordOf(key);
      const sheetId = set.sheetId!;
      const [was, here, there] = this.valuesOf(key);
      if (this.revived.has(sheetId) && here === null) this.ready.push(...this.takenFromCells(set));
      if (was !== null && there === null && this.usedHere.has(key) && (this.revived.has(sheetId) || (here === null && this.isJoined(sheetId)))) this.putBack(key);
      if (was === null || (here === null) === (there === null) || !this.isJoined(sheetId)) continue;
      const [records, used, picture] = here === null ? [this.far.records, this.usedThere, this.there] : [this.near.records, this.usedHere, this.here];
      if (!used.has(key) && !records.has(key)) continue;
      this.together.add(key);
      const cells = used.has(key) ? this.cellsWith(picture, set) : [];
      const [first] = cells;
      const asked: Asked = {
        path: this.recordPath(set),
        kind: here === null ? 'deleted-here' : 'deleted-there',
        label: () => (first ? this.address(sheetId, spanOf(first.rows[0]!, first.rows[0]!), spanOf(first.columns[0]!, first.columns[0]!)) : this.nameOf(sheetId)),
      };
      const isChanged = cells.length > 0 || !same(here ?? there, was);
      if (here === null) {
        this.ready.push(...this.takenFromCells(set));
        if (!isChanged || this.ask(asked) !== 'site') continue;
        this.restores.push({ asked, ops: [opSetting({ ...set, value: there })] });
        if (cells.length) this.restores.push({ asked, ops: [controlled(sheetId, cells, { kind: 'dropdown', dropdownId: set.id })] });
        continue;
      }
      this.putBack(key);
      if (!isChanged || this.ask(asked) !== 'mine') this.takenAway.push({ key, asked });
    }
  }

  private isJoinedDropdown(sheetId: SheetId, control: unknown): boolean {
    const id = (control as { dropdownId?: string } | null | undefined)?.dropdownId;
    return id !== undefined && this.together.has(recordKey({ kind: 'dropdown', sheetId, id }));
  }

  /** The cells that have a dropdown. */
  private cellsWith(picture: Picture, { sheetId, id }: RecordSet): CellsOf[] {
    const formats = picture.sheets.get(sheetId!)?.contents.cellFormats ?? [];
    return formats.filter(({ format: { cellControl: control } }) => control?.kind === 'dropdown' && control.dropdownId === id).map(({ rows, columns }) => ({ rows, columns }));
  }

  /** Takes a dropdown from every cell of the session's workbook that has it, those of deleted lines too: only then can it go. */
  private takenFromCells(set: RecordSet): Op[] {
    const { session } = this;
    const sheetId = set.sheetId!;
    const given = [...opsOf(this.site), ...opsOf(this.left)].flatMap((op) =>
      op.kind === 'setCellFormats' && op.sheetId === sheetId ? op.formats.filter(({ format: { cellControl: control } }) => control?.kind === 'dropdown' && control.dropdownId === set.id) : [],
    );
    const standing = this.pictureOf(session);
    const opened: { axis: AxisName; lines: LineSet }[] = [];
    for (const axis of ['rows', 'columns'] as const)
      for (const run of LineSet.of(given.flatMap((block) => runsOf(block[axis]))).minus(this.axisOf(standing, sheetId, axis).set).runs()) {
        const lines = LineSet.of([run]);
        if (this.make(session, [this.linesOp('undelete', sheetId, axis, lines)])) opened.push({ axis, lines });
      }
    const cells = this.cellsWith(opened.length ? this.pictureOf(session) : standing, set);
    const lines = (kind: 'delete' | 'undelete'): Op[] => opened.map((one) => this.linesOp(kind, sheetId, one.axis, one.lines));
    const rest = [...(cells.length ? [controlled(sheetId, cells, { kind: 'none' })] : []), ...lines('delete')];
    this.make(session, rest);
    return cells.length ? [...lines('undelete'), ...rest] : [];
  }

  // ---- everything else ----

  private joinRecords(): void {
    for (const [key, near] of this.near.records) {
      const { kind, sheetId, id } = near.set;
      if (sheetId !== null && (this.dropped.has(sheetId) || !this.here.has(sheetId) || !this.there.has(sheetId))) continue;
      const far = this.far.records.get(key);
      if (!far || this.together.has(key)) continue;
      const [was, here, there] = [this.wasSet, this.hereSet, this.thereSet].map((set) => set.get(key) ?? null);
      const put = (asked: Asked, value: unknown): void => void this.restores.push({ asked, ops: [opSetting({ kind, sheetId, id, value })] });
      if (kind === 'merge') {
        // Merged or not: this computer's edits find it as it was.
        if (!was !== !there) this.before.push(opSetting({ kind, sheetId, id, value: was }));
        if (!was === !here && !was !== !there) put(this.plainly(sheetId, 'merge'), there);
        continue;
      }
      // Taken away there: a change of some of its fields finds the rest of it.
      if (there === null && was !== null && BY_FIELD.has(kind) && kind !== 'settings') this.putBack(key);
      if (sheetId !== null && this.revived.has(sheetId)) continue;
      if (same(there, was) || same(here, there)) continue;
      const what = `${kind}${id && `/${id}`}`;
      if (kind === 'settings' || (BY_FIELD.has(kind) && here && there)) {
        this.joinFields(near, far.fields, [was, here, there] as [Fields | null, Fields | null, Fields | null], put);
        continue;
      }
      if (kind === 'snapshot' && here && there) {
        // Two refreshes of one table: the later one's records.
        const at = (value: unknown): number => (value as { fetchedAtInSecondsSince1970: number }).fetchedAtInSecondsSince1970;
        if (at(there) > at(here)) put(this.plainly(sheetId, what), there);
        continue;
      }
      const asked: Asked = {
        path: this.recordPath(near.set),
        kind: there === null ? 'deleted-there' : here === null ? 'deleted-here' : 'changed',
        label: () => this.recordLabel(near.set, here ?? there),
        ...(there !== null && here !== null ? { fields: [kind] } : {}),
        ...wordsOf([was, here, there].map((value) => (typeof value === 'string' ? value : null))),
      };
      if (same(here, was)) put(this.plainly(sheetId, what), there ?? (kind === 'locale' ? describeEngine(this.engine).localeOfANewWorkbook : null));
      else if (this.ask(asked) === 'site') put(asked, there ?? (kind === 'locale' ? describeEngine(this.engine).localeOfANewWorkbook : null));
    }
  }

  private joinFields({ set, fields }: { set: RecordSet; fields: Set<string> | null }, theirs: Set<string> | null, [was, here, there]: [Fields | null, Fields | null, Fields | null], put: (asked: Asked, value: unknown) => void): void {
    const plain = set.kind === 'settings' ? PLAIN_SETTINGS : {};
    const all = [here, there].flatMap((value) => Object.keys(value ?? {}));
    const quiet: Fields = {};
    const clashes: Fields = {};
    for (const field of new Set(all)) {
      if ((fields && !fields.has(field)) || (theirs && !theirs.has(field))) continue;
      const [b, m, s] = [was, here, there].map((value) => value?.[field] ?? plain[field]);
      if (same(s, b) || same(m, s)) continue;
      if (same(m, b)) quiet[field] = s;
      else clashes[field] = s;
    }
    const plainly = this.plainly(set.sheetId, set.kind);
    // One field at a time: a setting that cannot be put back keeps no other from it.
    for (const [field, value] of Object.entries(quiet)) put(plainly, { [field]: value });
    if (!Object.keys(clashes).length) return;
    const asked: Asked = { path: this.recordPath(set), kind: 'changed', label: () => this.recordLabel(set, here), fields: Object.keys(clashes).sort() };
    if (this.ask(asked) === 'site') for (const [field, value] of Object.entries(clashes)) put(asked, { [field]: value });
  }

  /** A sheet one side shows an interactive view in, in place of its cells, and the other filled cells in. */
  private joinInteractives(): void {
    const shownIn = (records: ReadonlyMap<string, unknown>, sheetId: SheetId): unknown => (records.get(recordKey({ kind: 'settings', sheetId, id: '' })) as Fields | null | undefined)?.interactive ?? null;
    for (const sheetId of this.shared()) {
      if (this.dropped.has(sheetId) || !this.here.has(sheetId) || !this.there.has(sheetId) || shownIn(this.wasSet, sheetId) !== null) continue;
      const [here, there] = [shownIn(this.hereSet, sheetId), shownIn(this.thereSet, sheetId)];
      if ((here === null) === (there === null)) continue;
      const [other, picture] = here === null ? [this.near, this.here] : [this.far, this.there];
      const filled = [...other.sheets.get(sheetId)!.cells].flatMap(([r, row]) => [...row.keys()].map((c) => [r, c] as const)).filter(([r, c]) => picture.input(sheetId, r, c) !== null && !same(picture.input(sheetId, r, c), this.was.input(sheetId, r, c)));
      if (!filled.length) continue;
      const asked: Asked = { path: this.sheetPath(sheetId, 'settings'), kind: 'changed', label: () => this.nameOf(sheetId), fields: ['interactive'] };
      const side = this.ask(asked);
      if (side === (here === null ? 'mine' : 'site')) this.restores.push({ asked, ops: [{ kind: 'setSheetSettings', sheets: [{ sheetId, settings: { interactive: null } }] }] });
      else if (here === null) for (const [r, c] of filled) this.putCell(sheetId, r, c);
    }
  }

  private recordPath({ kind, sheetId, id }: RecordSet): string {
    const what = `${kind}${id && `/${id}`}`;
    return sheetId === null ? what : this.sheetPath(sheetId, what);
  }

  private recordLabel({ kind, sheetId, id }: RecordSet, value: unknown): string {
    if (kind === 'timeZone') return 'Time zone';
    if (kind === 'locale') return 'Locale';
    const name = (value as { name?: unknown } | null)?.name;
    if (sheetId === null) return typeof name === 'string' ? name : id;
    if (kind === 'connectedColumn') return this.address(sheetId, undefined, [id, id]);
    if (kind === 'namedView' && typeof name === 'string') return `${this.nameOf(sheetId)}: ${name}`;
    const [extent] = extentsOf(kind, value);
    return extent ? this.address(sheetId, extent.rows, extent.columns) : this.nameOf(sheetId);
  }

  // ---- the joined log ----

  /** An operation without what is left out of the join; `null` when nothing of it is left. */
  private adapted(op: Op): Op | null {
    const isOut = (sheetId: SheetId): boolean => this.dropped.has(sheetId) || this.deleting.has(sheetId);
    if ('sheetId' in op && isOut(op.sheetId) && this.deleting.get(op.sheetId) !== op) {
      // The views of a sheet that goes are deleted beside it: nothing shows them then.
      const gone = op.kind === 'setPlacements' && this.deleting.has(op.sheetId) ? op.placements.filter(({ placement }) => placement === null) : [];
      return gone.length ? { ...(op as Extract<Op, { kind: 'setPlacements' }>), placements: gone } : null;
    }
    const list = <T>(items: T[], stays: (item: T) => boolean): T[] | null => {
      const left = items.filter(stays);
      return left.length === items.length ? items : left.length ? left : null;
    };
    switch (op.kind) {
      case 'insertSheet': {
        const after = this.standingBefore(op.after);
        this.known.add(op.sheetId);
        return after === op.after ? op : { ...op, after };
      }
      case 'deleteSheet':
        if (this.kept.has(op.sheetId)) return null;
        if (op.removedAs !== undefined) this.known.delete(op.sheetId);
        return op;
      case 'setViews': {
        // Charts of a sheet that is the site's stay as the site has them.
        const views = list(op.views, ({ viewId }) => !this.viewsOfTheSite.has(viewId));
        return views && (views === op.views ? op : { ...op, views });
      }
      case 'setRowGroups':
      case 'setColumnGroups': {
        const kind = op.kind === 'setRowGroups' ? 'rowGroup' : 'columnGroup';
        const groups = list(op.groups, ({ groupId }) => !this.notPutBack.has(recordKey({ kind, sheetId: op.sheetId, id: groupId })));
        return groups && (groups === op.groups ? op : { ...op, groups });
      }
      case 'setConditionalFormats': {
        const conditionalFormats = list(op.conditionalFormats, ({ conditionalFormatId: id }) => !this.notPutBack.has(recordKey({ kind: 'conditionalFormat', sheetId: op.sheetId, id })));
        return conditionalFormats && (conditionalFormats === op.conditionalFormats ? op : { ...op, conditionalFormats });
      }
      case 'setSheetNames': {
        const names = list(op.names, ({ sheetId }) => !isOut(sheetId));
        return names && (names === op.names ? op : { ...op, names });
      }
      case 'setConnectedTables': {
        const tables = list(op.tables, ({ sheetId }) => !isOut(sheetId));
        return tables && (tables === op.tables ? op : { ...op, tables });
      }
      case 'setSnapshots': {
        const snapshots = list(op.snapshots, ({ sheetId }) => !isOut(sheetId));
        return snapshots && (snapshots === op.snapshots ? op : { ...op, snapshots });
      }
      case 'setSheetSettings': {
        if (!op.sheets.some(({ sheetId, settings }) => isOut(sheetId) || (settings.isHidden && this.kept.has(sheetId)))) return op;
        const sheets = op.sheets.flatMap(({ sheetId, settings }) => {
          if (isOut(sheetId)) return [];
          const { isHidden, ...rest } = settings;
          const stays: SheetSettings = isHidden && this.kept.has(sheetId) ? rest : settings;
          return Object.keys(stays).length ? [{ sheetId, settings: stays }] : [];
        });
        return sheets.length ? { ...op, sheets } : null;
      }
      case 'moveSheets': {
        const { leftSheetMoves } = this;
        if (leftSheetMoves === 'all') return null;
        const moved = op.moves.flatMap(({ sheetIds }) => sheetIds);
        // Two that stood after sheets no longer there may come to one place: they go there together.
        const moves = new Map<SheetId | null, SheetId[]>();
        for (const move of op.moves) {
          const sheetIds = move.sheetIds.filter((id) => !isOut(id) && !leftSheetMoves.has(id));
          const after = this.standingBefore(move.after, moved);
          if (sheetIds.length) moves.set(after, [...(moves.get(after) ?? []), ...sheetIds]);
        }
        const made = [...moves].map(([after, sheetIds]) => ({ sheetIds, after }));
        return same(made, op.moves) ? op : made.length ? { ...op, moves: made } : null;
      }
      case 'moveRows':
      case 'moveColumns':
      case 'reorderRows': {
        const out = this.leftMoves[op.kind === 'moveColumns' ? 'columns' : 'rows'].get(op.sheetId);
        if (!out) return op;
        if (out === 'all') return null;
        if (op.kind === 'reorderRows') return op.rows.ids.some(({ base, runs }) => !LineSet.of(runs.map(([first, count]) => ({ base, first, count }))).and(out).isEmpty) ? null : op;
        const outside = (runs: readonly IdRun[]): IdRun[] => runs.flatMap((run) => LineSet.of([run]).minus(out).runs());
        if (op.kind === 'moveRows') {
          const moves = op.moves.map(({ rows, after }) => ({ rows: outside(rows), after })).filter(({ rows }) => rows.length);
          return moves.length ? { ...op, moves } : null;
        }
        const moves = op.moves.map(({ columns, after }) => ({ columns: outside(columns), after })).filter(({ columns }) => columns.length);
        return moves.length ? { ...op, moves } : null;
      }
      default:
        return op;
    }
  }

  private build(): JoinedLog {
    const { session } = this;
    const before = [...this.ready, ...this.before.filter((op) => this.make(session, [op]) || this.isNotPutBack(op))];
    const edits = this.left.map(({ ops }) => {
      const made = (ops as unknown as Op[]).map((op) => this.adapted(op));
      return made.includes(null) || made.some((op, k) => op !== (ops as unknown as Op[])[k]) ? made.filter((op) => op !== null) : (ops as unknown as Op[]);
    });
    const isRefused = new Set<number>();
    if (!this.make(session, edits.flat()))
      for (const [k, ops] of edits.entries()) {
        if (!ops.length || this.make(session, ops)) continue;
        isRefused.add(k);
        this.ask({ path: `edit/${identityOf(this.left[k]!)}`, kind: 'changed', label: () => this.editLabel(ops), offers: ['site'] });
      }

    this.restore();
    let standing = this.pictureOf(session);
    this.restoreCells(standing);
    for (const { key, asked } of this.takenAway) {
      const set = this.recordOf(key);
      this.after.push(...this.takenFromCells(set));
      if (!this.put(opSetting(set))) this.ask({ ...asked, offers: ['mine'] });
    }
    if (this.settleOrder(standing)) standing = this.pictureOf(session);
    const made = this.after.length;
    this.joinMerges(standing);
    this.joinShapes(standing);
    this.closeLines(standing);
    this.settleNames(standing);
    this.dropLooseViews(standing);
    if (this.isAsked) this.joined = this.after.length === made ? standing : this.pictureOf(session);
    return this.written(before, edits.map((ops, k) => (isRefused.has(k) ? [] : ops)), this.after);
  }

  /** What cannot be put back is left out of this computer's edits, and is a conflict where they changed it. */
  private isNotPutBack(op: Op): false {
    for (const set of recordsOf(op)) {
      const key = recordKey(set);
      if (set.value === null || !BY_FIELD.has(set.kind)) continue;
      this.notPutBack.add(key);
      const [was, here] = this.valuesOf(key);
      if (here !== null && !same(here, was)) this.ask({ path: this.recordPath(set), kind: 'deleted-there', label: () => this.recordLabel(set, here), offers: ['site'] });
    }
    return false;
  }

  /** More operations after this computer's edits; false when the engine refuses them. */
  private put(...ops: Op[]): boolean {
    if (!this.make(this.session, ops)) return false;
    this.after.push(...ops);
    return true;
  }

  /** Puts back what the site had. What cannot be put back is this computer's, and is said to be. */
  private restore(): void {
    // Lines and things come before what stands on them; what is taken away goes last.
    const rank = ({ ops: [op] }: Restore): number => (/^undelete/.test(op!.kind) ? 0 : op!.kind === 'setCellFormats' ? 2 : recordsOf(op!).some(({ value }) => value === null) ? (op!.kind === 'setViews' ? 4 : 3) : 1);
    const restores = [...this.restores].sort((a, b) => rank(a) - rank(b));
    const run = (some: readonly Restore[]): void => {
      const all = gathered(some.flatMap(({ ops }) => ops));
      if (!all.length) return;
      if (this.make(this.session, all)) this.after.push(...all);
      else for (const { ops, asked } of some) for (const op of ops) if (!this.put(op)) this.ask({ ...asked, offers: ['mine'] });
    };
    run(restores.filter((one) => rank(one) === 0));
    const rest = restores.filter((one) => rank(one) > 0);
    if (!rest.length) return;
    const standing = this.pictureOf(this.session);
    run(rest.map(({ ops, asked }) => ({ ops: ops.map((op) => this.fitted(op, standing)).filter((op) => op !== null), asked })));
  }

  /** What an operation sets on lines that are there. */
  private fitted(op: Op, standing: Picture): Op | null {
    const live = (sheetId: SheetId) => (axis: AxisName) => this.axisOf(standing, sheetId, axis).set;
    if (op.kind === 'setCellFormats') {
      const on = live(op.sheetId);
      const formats = op.formats
        .map((block) => ({ ...block, rows: LineSet.of(runsOf(block.rows)).and(on('rows')).runs(), columns: LineSet.of(block.columns).and(on('columns')).runs() }))
        .filter(({ rows, columns }) => rows.length && columns.length);
      return formats.length ? { ...op, formats } : null;
    }
    if (op.kind !== 'setRowGroups' && op.kind !== 'setColumnGroups') return op;
    const [set] = recordsOf(op) as [RecordSet];
    const value = this.onLines(set, set.value, this.there, live(op.sheetId));
    return value === null && set.value !== null ? null : opSetting({ ...set, value });
  }

  /** Sets the cells that are the site's, where their row and column stand. */
  private restoreCells(standing: Picture): void {
    for (const [sheetId, all] of this.cells) {
      const cells = all.filter(({ r, c }) => this.isLive(standing, sheetId, r, c));
      if (!cells.length || this.put({ kind: 'setCells', sheetId, cells })) continue;
      for (const cell of cells)
        if (!this.put({ kind: 'setCells', sheetId, cells: [cell] })) this.ask({ path: this.cellPath(sheetId, cell.r, cell.c), kind: 'changed', label: () => this.address(sheetId, [cell.r, cell.r], [cell.c, cell.c]), fields: ['value'], offers: ['mine'] });
    }
  }

  /**
   * An order only one side changed is that side's, also where a move went after something the other side moved away.
   * True when more had to move.
   */
  private settleOrder(standing: Picture): boolean {
    const settle = (orders: readonly [string[], string[], string[]], now: string[], op: (moves: { ids: string[]; after: string | null }[]) => Op): boolean => {
      const [was, here, there] = orders;
      const wanted = same(here, was) ? there : same(there, was) || same(here, there) ? here : now;
      if (same(wanted, now)) return false;
      const moved = movedIn(now, wanted);
      const moves: { ids: string[]; after: string | null }[] = [];
      for (const [k, id] of wanted.entries()) {
        if (!moved.has(id)) continue;
        if (k && moved.has(wanted[k - 1]!)) moves.at(-1)!.ids.push(id);
        else moves.push({ ids: [id], after: wanted[k - 1] ?? null });
      }
      return this.put(op(moves));
    };
    let isMoved = false;
    if (this.near.movedSheets.size && this.far.movedSheets.size) {
      const pictures = [this.was, this.here, this.there] as const;
      const order = (picture: Picture): SheetId[] => picture.order.filter((id) => standing.has(id) && pictures.every((one) => one.has(id)));
      isMoved = settle([order(this.was), order(this.here), order(this.there)], order(standing), (moves) => ({ kind: 'moveSheets', moves: moves.map(({ ids, after }) => ({ sheetIds: ids, after })) }));
    }
    for (const sheetId of this.shared())
      for (const axis of ['rows', 'columns'] as const) {
        const [near, far] = [this.near, this.far].map((touches) => touches.sheets.get(sheetId)![axis === 'rows' ? 'movedRows' : 'movedColumns']);
        if (!near!.length || !far!.length || !standing.has(sheetId) || this.dropped.has(sheetId) || this.revived.has(sheetId)) continue;
        const axes = [this.was, this.here, this.there, standing].map((picture) => this.axisOf(picture, sheetId, axis)) as [Axis, Axis, Axis, Axis];
        const common = axes.reduce((lines, one) => lines.and(one.set), axes[0].set);
        const [was, here, there, now] = axes.map((one) => one.inOrder(common)) as [string[], string[], string[], string[]];
        const isPut = settle([was, here, there], now, (moves) =>
          axis === 'rows' ? { kind: 'moveRows', sheetId, moves: moves.map(({ ids, after }) => ({ rows: runsInOrder(ids), after })) } : { kind: 'moveColumns', sheetId, moves: moves.map(({ ids, after }) => ({ columns: runsInOrder(ids), after })) },
        );
        isMoved ||= isPut;
      }
    return isMoved;
  }

  /** The other side's merges over a cell a side filled, which no one would see again. */
  private joinMerges(standing: Picture): void {
    for (const sheetId of this.shared()) {
      const sheet = standing.sheets.get(sheetId);
      if (!sheet || this.dropped.has(sheetId)) continue;
      const [near, far] = [this.mergesOf(sheetId, 'mine', standing), this.mergesOf(sheetId, 'site', standing)];
      for (const mine of near)
        for (const theirs of far) {
          if (!meets(mine.box, theirs.box)) continue;
          const asked: Asked = { path: this.sheetPath(sheetId, `merge/${mine.id}`), kind: 'changed', label: () => this.address(sheetId, mine.rows, mine.columns), fields: ['merge'] };
          const out = this.ask(asked) === 'mine' ? theirs : mine;
          if (!out.isOut && this.put(opSetting({ kind: 'merge', sheetId, id: out.id, value: null }))) out.isOut = true;
        }
      this.showHidden(sheetId, sheet, far, 'mine');
      this.showHidden(sheetId, sheet, near, 'site');
    }
  }

  /** The ranges only one side merged, where they are. */
  private mergesOf(sheetId: SheetId, side: Side, standing: Picture): Merge[] {
    const [touches, now, other] = side === 'mine' ? [this.near, this.hereSet, this.thereSet] : [this.far, this.thereSet, this.hereSet];
    return [...touches.records].flatMap(([key, { set }]) => {
      if (set.kind !== 'merge' || set.sheetId !== sheetId || !now.get(key) || other.get(key) || this.wasSet.get(key)) return [];
      const box = this.boxOf(standing, side, set);
      const [r, c, r2, c2] = set.id.split(',') as [string, string, string, string];
      return box ? [{ id: set.id, rows: [r, r2] as const, columns: [c, c2] as const, box, isOut: false }] : [];
    });
  }

  /** Cells `side` filled under the other side's merges: seen again by taking the merge apart, or given up. */
  private showHidden(sheetId: SheetId, { rows, columns }: SheetPicture, merges: Merge[], side: Side): void {
    if (!merges.length) return;
    const [own, held] = side === 'mine' ? [this.near, this.here] : [this.far, this.there];
    const isRestored = new Set((side === 'mine' ? (this.cells.get(sheetId) ?? []) : []).map(({ r, c }) => `${r} ${c}`));
    const filled = [...own.sheets.get(sheetId)!.cells].flatMap(([r, row]) => {
      const at = rows.position(r);
      return at < 0 ? [] : [...row].flatMap(([c, isEmptied]) => (isEmptied ? [] : [{ r, c, at, across: columns.position(c) }]));
    });
    const isOwn = ({ r, c }: { r: string; c: string }): boolean =>
      !isRestored.has(`${r} ${c}`) && !same(held.input(sheetId, r, c), this.was.input(sheetId, r, c)) && !same(this.here.input(sheetId, r, c), this.there.input(sheetId, r, c));
    for (const merge of merges) {
      const { top, bottom, left, right } = merge.box;
      if (merge.isOut) continue;
      const hidden = filled.filter((cell) => cell.at >= top && cell.at <= bottom && cell.across >= left && cell.across <= right && (cell.at > top || cell.across > left) && isOwn(cell));
      if (!hidden.length) continue;
      const asked: Asked = { path: this.sheetPath(sheetId, `merge/${merge.id}`), kind: 'changed', label: () => this.address(sheetId, merge.rows, merge.columns), fields: ['merge'] };
      if (this.ask(asked) === side) {
        if (this.put(opSetting({ kind: 'merge', sheetId, id: merge.id, value: null }))) merge.isOut = true;
      } else if (side === 'mine') this.put({ kind: 'setCells', sheetId, cells: hidden.map(({ r, c }) => ({ r, c, input: this.there.input(sheetId, r, c) })) });
    }
  }

  /** Groups that cross and tables on the same cells, one of each side: only one of the two can be shown. */
  private joinShapes(standing: Picture): void {
    for (const [key, { set }] of this.near.records) {
      const { kind, sheetId } = set;
      if (sheetId === null || (kind !== 'rowGroup' && kind !== 'columnGroup' && kind !== 'cellTable')) continue;
      const mine = this.boxOf(standing, 'mine', set);
      if (!mine || same(this.hereSet.get(key), this.wasSet.get(key)) || this.dropped.has(sheetId)) continue;
      for (const [otherKey, { set: other }] of this.far.records) {
        if (other.kind !== kind || other.sheetId !== sheetId || otherKey === key || same(this.thereSet.get(otherKey), this.wasSet.get(otherKey))) continue;
        const theirs = this.boxOf(standing, 'site', other);
        if (!theirs || !meets(mine, theirs)) continue;
        if (kind !== 'cellTable' && (isWithin(mine, theirs) || isWithin(theirs, mine))) continue;
        const asked: Asked = { path: this.recordPath(set), kind: 'changed', label: () => this.recordLabel(set, this.hereSet.get(key)), fields: [kind] };
        const [out, outKey] = this.ask(asked) === 'mine' ? [other, otherKey] : [set, key];
        const value = this.onLines(out, this.wasSet.get(outKey) ?? null, this.was, (axis) => this.axisOf(standing, sheetId, axis).set);
        if (!this.put(opSetting({ ...out, value }))) this.put(opSetting({ ...out, value: null }));
      }
    }
  }

  /** Where a thing of one side lies now: that side knows it by lines that may be deleted since. */
  private boxOf(standing: Picture, side: Side, { kind, sheetId, id }: RecordSet): Box | null {
    const own = side === 'mine' ? this.here : this.there;
    const contents = own.sheets.get(sheetId!)?.contents;
    const live =
      kind === 'merge'
        ? contents?.mergedRanges?.filter(({ range }) => cornersId(range) === id).map(({ liveTopLeft, liveBottomRight }) => ({ topLeft: liveTopLeft, bottomRight: liveBottomRight }))[0]
        : kind === 'cellTable'
          ? contents?.cellTables?.find(({ cellTableId }) => cellTableId === id)?.liveCellTable
          : contents?.[kind === 'rowGroup' ? 'rowGroups' : 'columnGroups']?.find(({ groupId }) => groupId === id);
    const [extent] = extentsOf(kind, live ?? null);
    if (!extent) return null;
    const place = (axis: AxisName): [number, number] | null => {
      const ends = extent[axis];
      if (!ends) return [0, 0];
      const [lines, now] = [this.axisOf(own, sheetId!, axis), this.axisOf(standing, sheetId!, axis)];
      const places = ends.map((one) => lines.position(one));
      return places.includes(-1) ? null : now.spanOf(lines.between(Math.min(...places), Math.max(...places)).and(now.set));
    };
    const [rows, columns] = [place('rows'), place('columns')];
    return rows && columns && { top: rows[0], bottom: rows[1], left: columns[0], right: columns[1] };
  }

  /** Deletes again the lines this computer's edits only passed through; a sheet keeps a row and a column. */
  private closeLines(standing: Picture): void {
    const left = new Map<string, LineSet>();
    for (const { sheetId, axis, lines } of this.closes) {
      const live = this.axisOf(standing, sheetId, axis).set;
      const closing = lines.and(live);
      if (!closing.isEmpty) this.put(this.linesOp('delete', sheetId, axis, closing));
      left.set(`${sheetId} ${axis}`, live.minus(closing));
    }
    for (const [sheetId, sheet] of standing.sheets)
      for (const axis of ['rows', 'columns'] as const) {
        const [here, there] = [this.axisOf(this.here, sheetId, axis), this.axisOf(this.there, sheetId, axis)];
        if (!(left.get(`${sheetId} ${axis}`) ?? sheet[axis].set).isEmpty || !here.length || !there.length) continue;
        const asked: Asked = { path: this.sheetPath(sheetId, axis), kind: 'changed', label: () => this.nameOf(sheetId), fields: ['deleted'] };
        this.put(this.linesOp('undelete', sheetId, axis, (this.ask(asked) === 'mine' ? here : there).set));
      }
  }

  /** Takes away the views this computer's edits made for places that are left out. */
  private dropLooseViews(standing: Picture): void {
    const made = this.keysOf('view').filter((key) => this.near.records.has(key) && !this.wasSet.get(key) && !this.thereSet.get(key));
    if (!made.length) return;
    const shown = new Set([...standing.sheets.values()].flatMap(({ contents }) => [contents.interactive, ...(contents.placements ?? []).map(({ placement }) => viewShownBy(placement))]));
    const wasShown = new Set([...this.hereSet].flatMap(([key, value]) => (key.startsWith('placement|') ? [viewShownBy(value)] : [])));
    for (const key of made) {
      const set = this.recordOf(key);
      if (!shown.has(set.id) && (wasShown.has(set.id) || !this.hereSet.get(key))) this.make(this.session, [opSetting(set)]) && this.after.push(opSetting(set));
    }
  }

  /** Two things of one name, one from each side: this computer's gets a number. */
  private settleNames(standing: Picture): void {
    const numbered = (name: string, taken: ReadonlySet<string>, write: (stem: string, n: number) => string): string => {
      for (let n = 2; ; n++) {
        const suffix = write('', n);
        const next = write([...name].slice(0, LONGEST_NAME - suffix.length).join(''), n);
        if (!taken.has(next.toLowerCase())) return next;
      }
    };
    const settle = <T>(things: { id: T; name: string; isTheirs: boolean }[], write: (stem: string, n: number) => string, rename: (id: T, name: string) => Op): void => {
      const taken = new Set<string>();
      const named = things.map(({ name }) => name.toLowerCase());
      for (const { id, name, isTheirs } of [...things].sort((a, b) => Number(b.isTheirs) - Number(a.isTheirs))) {
        const key = name.toLowerCase();
        if (!taken.has(key)) taken.add(key);
        else if (!isTheirs) {
          const next = numbered(name, new Set([...taken, ...named]), write);
          if (this.put(rename(id, next))) taken.add(next.toLowerCase());
        }
      }
    };
    settle(
      [...standing.sheets].map(([id, { contents }]) => ({ id, name: contents.name, isTheirs: !this.revived.has(id) && this.there.sheets.get(id)?.contents.name === contents.name })),
      (stem, n) => `${stem} (${n})`,
      (sheetId, name) => ({ kind: 'setSheetNames', names: [{ sheetId, name }] }),
    );
    for (const kind of ['namedRange', 'namedView'] as const) {
      const near = [...this.near.records.values()].filter(({ set }) => set.kind === kind);
      if (!near.length) continue;
      const all = this.namedThings(kind);
      for (const sheetId of new Set(all.map(({ set }) => set.sheetId)))
        settle(
          all.filter(({ set }) => set.sheetId === sheetId).map(({ set, value, isTheirs }) => ({ id: { set, value }, name: value.name, isTheirs })),
          (stem, n) => (kind === 'namedRange' ? `${stem}_${n}` : `${stem} (${n})`),
          ({ set, value }, name) => opSetting({ ...set, value: { ...value, name } }),
        );
    }
  }

  /** The named ranges, or the named views, as the joined workbook has them. */
  private namedThings(kind: 'namedRange' | 'namedView'): { set: RecordSet; value: { name: string }; isTheirs: boolean }[] {
    const book = this.session.answer({ kind: 'readWorkbook' }) as unknown as EngineWorkbookContents;
    const things: RecordSet[] =
      kind === 'namedRange'
        ? (book.namedRanges ?? []).map(({ namedRangeId, namedRange }) => ({ kind, sheetId: null, id: namedRangeId, value: namedRange }))
        : (book.sheets as EngineSheetContents[]).flatMap(({ sheetId, namedViews }) => (namedViews ?? []).map(({ namedViewId, namedView }) => ({ kind, sheetId, id: namedViewId, value: namedView })));
    return things.map((set) => {
      const value = set.value as { name: string };
      const key = recordKey(set);
      const theirs = this.thereSet.get(key) as { name: string } | null | undefined;
      return { set, value, isTheirs: !this.near.records.has(key) || theirs?.name === value.name };
    });
  }

  private editLabel(ops: readonly Op[]): string {
    const [sheetId] = ops.flatMap(sheetsOf);
    if (sheetId === undefined) return ops[0]?.kind ?? '';
    const cells = touchesOf(ops, () => true).sheets.get(sheetId)?.cells;
    const [r, row] = [...(cells ?? [])][0] ?? [];
    const c = row && [...row.keys()][0];
    return r && c ? this.address(sheetId, [r, r], [c, c]) : this.nameOf(sheetId);
  }

  /** The edits to add to the site's log, numbered on from it. */
  private written(before: Op[], edits: Op[][], after: Op[]): JoinedLog {
    const added: StoredEdit[] = [];
    const add = (edit: Omit<StoredEdit, 'revision' | 'base'>): number => {
      const { v, ops, opId, by, at } = edit;
      const revision = this.site.length + added.length + 1;
      added.push({ revision, v, base: revision - 1, ops, ...(opId !== undefined ? { opId } : {}), by, at });
      return revision;
    };
    const extra = (ops: Op[], { by }: StoredEdit, at: string, what: string): void => {
      if (ops.length) add({ v: versionOf(this.engine, ops), ops: ops as unknown as StoredEdit['ops'], opId: `sync_${digest([what, this.site.length, ops])}`, by, at });
    };
    const revisions = new Map<number, number>();
    for (const [k, revision] of this.sent.entries()) if (revision !== undefined) revisions.set(this.common + k + 1, revision);
    if (this.left.length) extra(before, this.left[0]!, this.left[0]!.at, 'before');
    for (const [k, edit] of this.left.entries()) {
      const ops = (edits[k]!.length ? edits[k]! : [NOTHING]) as unknown as StoredEdit['ops'];
      revisions.set(edit.revision, add(ops === edit.ops ? edit : { ...edit, v: versionOf(this.engine, ops as unknown as Op[]), ops, opId: identityOf(edit) }));
    }
    if (this.left.length) {
      const last = this.left.at(-1)!;
      extra(after, last, [last.at, this.site.at(-1)?.at ?? ''].sort().at(-1)!, 'after');
    }
    return { added, revisionOf: (revision) => (revision <= this.common ? revision : (revisions.get(revision) ?? revision)) };
  }
}

type Fields = Record<string, unknown>;
interface CellsOf {
  rows: IdRun[];
  columns: IdRun[];
}
interface Box {
  top: number;
  bottom: number;
  left: number;
  right: number;
}
interface Merge {
  id: string;
  rows: readonly [string, string];
  columns: readonly [string, string];
  box: Box;
  isOut: boolean;
}

const meets = (a: Box, b: Box): boolean => a.top <= b.bottom && b.top <= a.bottom && a.left <= b.right && b.left <= a.right;
const isWithin = (a: Box, b: Box): boolean => a.top >= b.top && a.bottom <= b.bottom && a.left >= b.left && a.right <= b.right;

const controlled = (sheetId: SheetId, cells: readonly CellsOf[], cellControl: CellControl): Op => ({ kind: 'setCellFormats', sheetId, formats: cells.map((block) => ({ ...block, format: { cellControl } })) });

/** The keys of what an operation cannot be made without: a dropdown its cells use, a view it places. */
function needsOf(op: Op): string[] {
  const view = (id: string | null | undefined): string[] => (id ? [recordKey({ kind: 'view', sheetId: null, id })] : []);
  if (op.kind === 'setPlacements') return op.placements.flatMap(({ placement }) => view(placement?.shows.viewId));
  if (op.kind === 'setSheetSettings') return op.sheets.flatMap(({ settings }) => view(settings.interactive));
  if (op.kind !== 'setCellFormats') return [];
  return op.formats.flatMap(({ format: { cellControl: control } }) => (control?.kind === 'dropdown' ? [recordKey({ kind: 'dropdown', sheetId: op.sheetId, id: control.dropdownId })] : []));
}

/** Ids as runs, in the order they are given. */
function runsInOrder(ids: readonly string[]): IdRun[] {
  const runs: IdRun[] = [];
  for (const { base, first, count } of ids.map(runOf)) {
    const last = runs.at(-1);
    if (last?.base === base && last.first + last.count === first) last.count += count;
    else runs.push({ base, first, count });
  }
  return runs;
}

/** Looks and sizes set one after another in a sheet, as one operation. */
function gathered(ops: readonly Op[]): Op[] {
  const out: Op[] = [];
  for (const op of ops) {
    const last = out.at(-1);
    if (op.kind === 'setCellFormats' && last?.kind === op.kind && last.sheetId === op.sheetId) out[out.length - 1] = { ...op, formats: [...last.formats, ...op.formats] };
    else if (op.kind === 'setRowHeights' && last?.kind === op.kind && last.sheetId === op.sheetId) out[out.length - 1] = { ...op, heights: [...last.heights, ...op.heights] };
    else if (op.kind === 'setColumnWidths' && last?.kind === op.kind && last.sheetId === op.sheetId) out[out.length - 1] = { ...op, widths: [...last.widths, ...op.widths] };
    else out.push(op);
  }
  return out;
}

/** Lines cut wherever one of the runs starts or ends. */
function cut(lines: LineSet, by: readonly IdRun[]): IdRun[] {
  const marks = new Map<string, Set<number>>();
  for (const { base, first, count } of by) {
    const at = marks.get(base) ?? new Set();
    marks.set(base, at.add(first).add(first + count));
  }
  const sorted = new Map([...marks].map(([base, at]) => [base, [...at].sort((a, b) => a - b)]));
  return lines.runs().flatMap(({ base, first, count }) => {
    const inside = (sorted.get(base) ?? []).filter((n) => n > first && n < first + count);
    return [first, ...inside].map((from, k) => ({ base, first: from, count: (inside[k] ?? first + count) - from }));
  });
}

const spanOf = (from: IdRun, to: IdRun): [string, string] => [`${from.base}.${from.first}`, `${to.base}.${to.first + to.count - 1}`];

/** The fields of a grid of pieces gathered in rectangles of the same fields, over pieces whose ids follow each other. */
function rectangles(rows: readonly IdRun[], columns: readonly IdRun[], fields: readonly string[][]): { top: number; bottom: number; left: number; right: number; leaves: string[] }[] {
  const follows = (a: IdRun | undefined, b: IdRun): boolean => a?.base === b.base && a.first + a.count === b.first;
  const out: { top: number; bottom: number; left: number; right: number; leaves: string[]; key: string }[] = [];
  let open = new Map<string, (typeof out)[number]>();
  for (const [i, row] of rows.entries()) {
    const next: typeof open = new Map();
    for (let j = 0; j < columns.length; ) {
      const leaves = fields[i * columns.length + j]!;
      let to = j;
      while (to + 1 < columns.length && follows(columns[to], columns[to + 1]!) && same(fields[i * columns.length + to + 1], leaves)) to++;
      if (leaves.length) {
        const key = `${j} ${to} ${leaves.join()}`;
        const above = follows(rows[i - 1], row) ? open.get(key) : undefined;
        if (above) above.bottom = i;
        else out.push({ top: i, bottom: i, left: j, right: to, leaves, key });
        next.set(key, above ?? out.at(-1)!);
      }
      j = to + 1;
    }
    open = next;
  }
  return out;
}
