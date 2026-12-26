/**
 * What the operations of an edit log set, for joining two logs (merge-log.ts): the lines (rows and columns) they name,
 * the cells, formats and sizes they give, and every other thing by its key. Nothing here asks the engine.
 */
import type { CellFormat, CellGrid, ColumnId, GridLines, IdRun, Op, RangeCorners, RowId, RunsOfABase, SheetId } from '@openartifactsai/sheets-core';

// ---- rows and columns ----

/** `row_x.12` → its base and number. */
export function lineOf(id: string): { base: string; n: number } {
  const dot = id.lastIndexOf('.');
  return { base: id.slice(0, dot), n: Number(id.slice(dot + 1)) };
}
export const runOf = (id: string): IdRun => {
  const { base, n } = lineOf(id);
  return { base, first: n, count: 1 };
};
export const idsOf = ({ base, first, count }: IdRun): string[] => Array.from({ length: count }, (_, k) => `${base}.${first + k}`);

/** Runs of ids, however an operation writes them. */
export const runsOf = (written: readonly (IdRun | RunsOfABase | GridLines)[]): IdRun[] =>
  written.flatMap((run) => ('runs' in run ? run.runs.map(([first, count]) => ({ base: run.base, first, count })) : [run]));

/** Rows or columns by id: of each base, ranges `[first, end)` rising and apart. */
export class LineSet {
  private readonly bases = new Map<string, [number, number][]>();

  static of(runs: Iterable<IdRun>): LineSet {
    const set = new LineSet();
    for (const { base, first, count } of runs) set.ranges(base).push([first, first + count]);
    for (const [base, ranges] of set.bases) {
      const apart: [number, number][] = [];
      for (const [first, end] of ranges.sort((a, b) => a[0] - b[0])) {
        const last = apart.at(-1);
        if (last && first <= last[1]) last[1] = Math.max(last[1], end);
        else apart.push([first, end]);
      }
      set.bases.set(base, apart);
    }
    return set;
  }

  static ofIds(ids: Iterable<string>): LineSet {
    return LineSet.of([...ids].map(runOf));
  }

  private ranges(base: string): [number, number][] {
    let ranges = this.bases.get(base);
    if (!ranges) this.bases.set(base, (ranges = []));
    return ranges;
  }

  get isEmpty(): boolean {
    return [...this.bases.values()].every((ranges) => !ranges.length);
  }

  has(id: string): boolean {
    const { base, n } = lineOf(id);
    const ranges = this.bases.get(base);
    if (!ranges) return false;
    let [low, high] = [0, ranges.length - 1];
    while (low <= high) {
      const middle = (low + high) >> 1;
      const [first, end] = ranges[middle]!;
      if (n < first) high = middle - 1;
      else if (n >= end) low = middle + 1;
      else return true;
    }
    return false;
  }

  runs(): IdRun[] {
    return [...this.bases].flatMap(([base, ranges]) => ranges.map(([first, end]) => ({ base, first, count: end - first })));
  }

  ids(): string[] {
    return this.runs().flatMap(idsOf);
  }

  union(other: LineSet): LineSet {
    return LineSet.of([...this.runs(), ...other.runs()]);
  }

  and(other: LineSet): LineSet {
    return this.overlay(other, true);
  }

  minus(other: LineSet): LineSet {
    return this.overlay(other, false);
  }

  /** The parts of this set inside the other, or outside it. */
  private overlay(other: LineSet, inside: boolean): LineSet {
    const out: IdRun[] = [];
    for (const [base, ranges] of this.bases) {
      const theirs = other.bases.get(base) ?? [];
      let k = 0;
      for (const [first, end] of ranges) {
        while (k < theirs.length && theirs[k]![1] <= first) k++;
        let at = first;
        for (let j = k; j < theirs.length && theirs[j]![0] < end; j++) {
          const [from, to] = [Math.max(first, theirs[j]![0]), Math.min(end, theirs[j]![1])];
          if (!inside && from > at) out.push({ base, first: at, count: from - at });
          if (inside) out.push({ base, first: from, count: to - from });
          at = to;
        }
        if (!inside && at < end) out.push({ base, first: at, count: end - at });
      }
    }
    return LineSet.of(out);
  }
}

/** A sheet's rows or columns in their order. */
export class Axis {
  readonly runs: readonly IdRun[];
  readonly set: LineSet;
  readonly length: number;
  /** Of each base, its runs with the position each starts at, by first number. */
  private readonly places = new Map<string, { first: number; count: number; at: number }[]>();

  constructor(runs: readonly IdRun[] = []) {
    this.runs = runs;
    this.set = LineSet.of(runs);
    let at = 0;
    for (const { base, first, count } of runs) {
      const list = this.places.get(base);
      if (list) list.push({ first, count, at });
      else this.places.set(base, [{ first, count, at }]);
      at += count;
    }
    for (const list of this.places.values()) list.sort((a, b) => a.first - b.first);
    this.length = at;
  }

  /** The line's place from 0, or -1 when it is not there. */
  position(id: string): number {
    const { base, n } = lineOf(id);
    const list = this.places.get(base);
    if (!list) return -1;
    let [low, high] = [0, list.length - 1];
    while (low <= high) {
      const middle = (low + high) >> 1;
      const { first, count, at } = list[middle]!;
      if (n < first) high = middle - 1;
      else if (n >= first + count) low = middle + 1;
      else return at + n - first;
    }
    return -1;
  }

  /** The lines from one position to another, both in. */
  between(from: number, to: number): LineSet {
    const out: IdRun[] = [];
    let at = 0;
    for (const { base, first, count } of this.runs) {
      const [low, high] = [Math.max(from, at), Math.min(to, at + count - 1)];
      if (low <= high) out.push({ base, first: first + low - at, count: high - low + 1 });
      at += count;
      if (at > to) break;
    }
    return LineSet.of(out);
  }

  /** The first and the last place of these lines, `null` when none is here. */
  spanOf(lines: LineSet): [number, number] | null {
    const all = this.stretches(lines);
    return all.length ? [this.position(all[0]!.first), this.position(all.at(-1)!.last)] : null;
  }

  /** Lines of this axis as stretches that stand together: the first and the last line of each, in order. */
  stretches(lines: LineSet): { first: string; last: string; lines: LineSet }[] {
    const places = lines.runs().flatMap((run) => this.pieces(run)).sort((a, b) => a.at - b.at);
    const out: { first: string; last: string; runs: IdRun[]; end: number }[] = [];
    for (const { run, at } of places) {
      const [first, last] = [`${run.base}.${run.first}`, `${run.base}.${run.first + run.count - 1}`];
      const open = out.at(-1);
      if (open && open.end === at) {
        open.last = last;
        open.runs.push(run);
        open.end = at + run.count;
      } else out.push({ first, last, runs: [run], end: at + run.count });
    }
    return out.map(({ first, last, runs }) => ({ first, last, lines: LineSet.of(runs) }));
  }

  /** A run of ids cut where this axis cuts it, each piece with its position. */
  private pieces(run: IdRun): { run: IdRun; at: number }[] {
    return (this.places.get(run.base) ?? []).flatMap(({ first, count, at }) => {
      const [low, high] = [Math.max(first, run.first), Math.min(first + count, run.first + run.count)];
      return low < high ? [{ run: { base: run.base, first: low, count: high - low }, at: at + low - first }] : [];
    });
  }

  /** These lines in this axis's order, as ids. */
  inOrder(lines: LineSet): string[] {
    return lines.runs().flatMap((run) => this.pieces(run)).sort((a, b) => a.at - b.at).flatMap(({ run }) => idsOf(run));
  }
}

// ---- formats ----

export type Leaves = Record<string, unknown>;

/** What a format's property is where nothing sets it. */
export const PLAIN: Leaves = {
  numberFormat: { pattern: 'General' },
  defaultValue: { kind: 'none' },
  valueLimits: { minimum: null, maximum: null },
  'alignment.horizontal': 'general',
  'alignment.vertical': 'top',
  'alignment.wrap': false,
  fillColor: { kind: 'none' },
  cellControl: { kind: 'none' },
  'border.top': { kind: 'none' },
  'border.bottom': { kind: 'none' },
  'border.left': { kind: 'none' },
  'border.right': { kind: 'none' },
  'font.bold': false,
  'font.italic': false,
  'font.underline': 'none',
  'font.strikethrough': false,
  'font.color': { kind: 'none' },
  'font.size': 10,
};
const NESTED = new Set(['alignment', 'border', 'font']);

/** A format's properties one by one: `font.bold`, `border.top`, `fillColor`. */
export function leavesOf(format: CellFormat): Leaves {
  const out: Leaves = {};
  for (const [name, value] of Object.entries(format)) {
    if (value === undefined) continue;
    if (NESTED.has(name)) for (const [part, inner] of Object.entries(value as Leaves)) out[`${name}.${part}`] = inner;
    else out[name] = value;
  }
  return out;
}
export function formatOf(leaves: Leaves): CellFormat {
  const out: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(leaves)) {
    const [part, inner] = name.split('.') as [string, string | undefined];
    if (inner === undefined) out[part] = value;
    else out[part] = { ...(out[part] as Leaves | undefined), [inner]: value };
  }
  return out as CellFormat;
}

// ---- everything an operation sets that is not a cell, a format or a size ----

export type RecordKind =
  | 'name'
  | 'settings'
  | 'rowGroup'
  | 'columnGroup'
  | 'conditionalFormat'
  | 'dropdown'
  | 'view'
  | 'placement'
  | 'cellTable'
  | 'namedView'
  | 'protection'
  | 'namedRange'
  | 'connectedTable'
  | 'connectedColumn'
  | 'snapshot'
  | 'merge'
  | 'timeZone'
  | 'locale';

type Fields = Record<string, unknown>;

/** One thing an operation sets: whole (`null` takes it away), or only the fields written. */
export interface RecordSet {
  kind: RecordKind;
  /** `null` for what is the workbook's. */
  sheetId: SheetId | null;
  id: string;
  value: unknown;
}

/** Set field by field: a value there already keeps the fields not written. */
export const BY_FIELD: ReadonlySet<RecordKind> = new Set<RecordKind>(['settings', 'rowGroup', 'columnGroup', 'conditionalFormat']);

export const recordKey = ({ kind, sheetId, id }: Pick<RecordSet, 'kind' | 'sheetId' | 'id'>): string => `${kind}|${sheetId ?? ''}|${id}`;

export const cornersId = ({ topLeft, bottomRight }: RangeCorners): string => `${topLeft.r},${topLeft.c},${bottomRight.r},${bottomRight.c}`;

export function recordsOf(op: Op): RecordSet[] {
  const each = <T>(kind: RecordKind, sheetId: SheetId | null, items: readonly T[], id: (item: T) => string, value: (item: T) => unknown): RecordSet[] =>
    items.map((item) => ({ kind, sheetId, id: id(item), value: value(item) }));
  switch (op.kind) {
    case 'insertSheet':
      return [{ kind: 'name', sheetId: op.sheetId, id: '', value: op.name }];
    case 'setSheetNames':
      return op.names.map(({ sheetId, name }) => ({ kind: 'name', sheetId, id: '', value: name }));
    case 'setSheetSettings':
      return op.sheets.map(({ sheetId, settings }) => ({ kind: 'settings', sheetId, id: '', value: settings }));
    case 'setRowGroups':
      return each('rowGroup', op.sheetId, op.groups, (g) => g.groupId, (g) => g.group);
    case 'setColumnGroups':
      return each('columnGroup', op.sheetId, op.groups, (g) => g.groupId, (g) => g.group);
    case 'setConditionalFormats':
      return each('conditionalFormat', op.sheetId, op.conditionalFormats, (c) => c.conditionalFormatId, (c) => c.conditionalFormat);
    case 'setDropdowns':
      return each('dropdown', op.sheetId, op.dropdowns, (d) => d.dropdownId, ({ dropdownId: _id, ...dropdown }) => (dropdown.options === null ? null : dropdown));
    case 'setViews':
      return each('view', null, op.views, (v) => v.viewId, (v) => v.view);
    case 'setPlacements':
      return each('placement', op.sheetId, op.placements, (p) => p.placementId, (p) => p.placement);
    case 'setCellTables':
      return each('cellTable', op.sheetId, op.cellTables, (t) => t.cellTableId, (t) => t.cellTable);
    case 'setNamedViews':
      return each('namedView', op.sheetId, op.namedViews, (v) => v.namedViewId, (v) => v.namedView);
    case 'setProtections':
      return each('protection', op.sheetId, op.protections, (p) => p.protectionId, (p) => p.protection);
    case 'setNamedRanges':
      return each('namedRange', null, op.namedRanges, (r) => r.namedRangeId, (r) => r.namedRange);
    case 'setConnectedTables':
      return op.tables.map(({ sheetId, connectedTable }) => ({ kind: 'connectedTable', sheetId, id: '', value: connectedTable }));
    case 'setColumnsOfConnectedTable':
      return each('connectedColumn', op.sheetId, op.columns, (c) => c.c, (c) => c.column);
    case 'setSnapshots':
      return op.snapshots.map(({ sheetId, snapshot }) => ({ kind: 'snapshot', sheetId, id: '', value: snapshot }));
    case 'mergeCells':
      return each('merge', op.sheetId, op.ranges, cornersId, (range) => range);
    case 'unmergeCells':
      return each('merge', op.sheetId, op.ranges, cornersId, () => null);
    case 'setTimeZone':
      return [{ kind: 'timeZone', sheetId: null, id: '', value: op.timeZone }];
    case 'setLocale':
      return [{ kind: 'locale', sheetId: null, id: '', value: op.locale }];
    default:
      // The seed random numbers are drawn from is nobody's words: the last one stands. A time zone is adopted only
      // where there is none.
      return [];
  }
}

/** The operation that sets a record so. */
export function opSetting({ kind, sheetId, id, value }: RecordSet): Op {
  const sheet = sheetId ?? '';
  switch (kind) {
    case 'name':
      return { kind: 'setSheetNames', names: [{ sheetId: sheet, name: value as string }] };
    case 'settings':
      return { kind: 'setSheetSettings', sheets: [{ sheetId: sheet, settings: value as Fields }] };
    case 'rowGroup':
      return { kind: 'setRowGroups', sheetId: sheet, groups: [{ groupId: id, group: value as null }] };
    case 'columnGroup':
      return { kind: 'setColumnGroups', sheetId: sheet, groups: [{ groupId: id, group: value as null }] };
    case 'conditionalFormat':
      return { kind: 'setConditionalFormats', sheetId: sheet, conditionalFormats: [{ conditionalFormatId: id, conditionalFormat: value as null }] };
    case 'dropdown':
      return { kind: 'setDropdowns', sheetId: sheet, dropdowns: [{ dropdownId: id, ...((value ?? { options: null }) as { options: null }) }] };
    case 'view':
      return { kind: 'setViews', views: [{ viewId: id, view: value as null }] };
    case 'placement':
      return { kind: 'setPlacements', sheetId: sheet, placements: [{ placementId: id, placement: value as null }] };
    case 'cellTable':
      return { kind: 'setCellTables', sheetId: sheet, cellTables: [{ cellTableId: id, cellTable: value as null }] };
    case 'namedView':
      return { kind: 'setNamedViews', sheetId: sheet, namedViews: [{ namedViewId: id, namedView: value as null }] };
    case 'protection':
      return { kind: 'setProtections', sheetId: sheet, protections: [{ protectionId: id, protection: value as null }] };
    case 'namedRange':
      return { kind: 'setNamedRanges', namedRanges: [{ namedRangeId: id, namedRange: value as null }] };
    case 'connectedTable':
      return { kind: 'setConnectedTables', tables: [{ sheetId: sheet, connectedTable: value as null }] };
    case 'connectedColumn':
      return { kind: 'setColumnsOfConnectedTable', sheetId: sheet, columns: [{ c: id, column: value as null }] };
    case 'snapshot':
      return { kind: 'setSnapshots', snapshots: [{ sheetId: sheet, snapshot: value as null }] };
    case 'merge': {
      const [r, c, r2, c2] = id.split(',') as [string, string, string, string];
      return { kind: value ? 'mergeCells' : 'unmergeCells', sheetId: sheet, ranges: [{ topLeft: { r, c }, bottomRight: { r: r2, c: c2 } }] };
    }
    case 'timeZone':
      return { kind: 'setTimeZone', timeZone: (value ?? null) as string | null };
    case 'locale':
      return { kind: 'setLocale', locale: value as string };
  }
}

/** The lines a record lies on: from a line to another on each axis it has ends on. */
export interface Extent {
  rows?: [RowId, RowId];
  columns?: [ColumnId, ColumnId];
}
export function extentsOf(kind: RecordKind, value: unknown): Extent[] {
  if (value === null || typeof value !== 'object') return [];
  const of = (range: RangeCorners): Extent => ({ rows: [range.topLeft.r, range.bottomRight.r], columns: [range.topLeft.c, range.bottomRight.c] });
  const it = value as never as {
    ends?: { first: string; last: string };
    ranges?: RangeCorners[];
    topLeft?: { r: string; c: string };
    headerRows?: { firstRow: string; lastRow: string };
    footerRows?: { lastRow: string } | null;
    firstColumn?: string;
    lastColumn?: string;
    cells?: { kind: string; topLeft?: { r: string; c: string }; bottomRight?: { r: string; c: string }; left?: string; right?: string; top?: string; bottom?: string };
    protects?: { range?: { kind: string; topLeft?: { r: string; c: string }; bottomRight?: { r: string; c: string }; first?: string; last?: string } };
  };
  switch (kind) {
    case 'rowGroup':
      return it.ends ? [{ rows: [it.ends.first, it.ends.last] }] : [];
    case 'columnGroup':
      return it.ends ? [{ columns: [it.ends.first, it.ends.last] }] : [];
    case 'conditionalFormat':
      return (it.ranges ?? []).map(of);
    case 'merge':
      return [of(value as RangeCorners)];
    case 'placement':
      return it.topLeft ? [{ rows: [it.topLeft.r, it.topLeft.r], columns: [it.topLeft.c, it.topLeft.c] }] : [];
    case 'cellTable':
      return it.headerRows ? [{ rows: [it.headerRows.firstRow, it.footerRows?.lastRow ?? it.headerRows.lastRow], columns: [it.firstColumn!, it.lastColumn!] }] : [];
    case 'namedRange': {
      const cells = it.cells!;
      if (cells.kind === 'range') return [of(cells as RangeCorners)];
      return cells.kind === 'columns' ? [{ columns: [cells.left!, cells.right!] }] : [{ rows: [cells.top!, cells.bottom!] }];
    }
    case 'protection': {
      const range = it.protects?.range;
      if (!range) return [];
      if (range.kind === 'cells') return [of(range as RangeCorners)];
      return range.kind === 'wholeRows' ? [{ rows: [range.first!, range.last!] }] : [{ columns: [range.first!, range.last!] }];
    }
    default:
      return [];
  }
}

/** Whether a value is a placement that shows the view. */
export const viewShownBy = (placement: unknown): string | undefined => (placement as { shows?: { viewId: string } } | null | undefined)?.shows?.viewId;

/**
 * The things the operations set, in turn, as they stand after them: from `start`, only the keys wanted, and every view
 * and place that shows one, since a sheet removed for good takes along the views only it showed.
 */
export function foldRecords(ops: Iterable<Op>, start: ReadonlyMap<string, unknown> = new Map(), wanted: (key: string) => boolean = () => true): Map<string, unknown> {
  const out = new Map(start);
  const zone = recordKey({ kind: 'timeZone', sheetId: null, id: '' });
  for (const op of ops) {
    if (op.kind === 'adoptTimeZone' && wanted(zone) && !out.get(zone)) out.set(zone, op.timeZone);
    if (op.kind === 'deleteSheet' && op.removedAs !== undefined) {
      const places = [...out].filter(([key, value]) => key.startsWith('placement|') && value);
      const on = (key: string): boolean => key.startsWith(`placement|${op.sheetId}|`);
      const elsewhere = new Set(places.filter(([key]) => !on(key)).map(([, value]) => viewShownBy(value)));
      for (const [key, value] of places) {
        if (!on(key)) continue;
        out.set(key, null);
        const view = viewShownBy(value)!;
        if (!elsewhere.has(view)) out.set(recordKey({ kind: 'view', sheetId: null, id: view }), null);
      }
    }
    for (const set of recordsOf(op)) {
      const key = recordKey(set);
      if (!wanted(key) && set.kind !== 'view' && set.kind !== 'placement') continue;
      const before = out.get(key);
      out.set(key, set.value !== null && BY_FIELD.has(set.kind) && before ? { ...(before as Fields), ...(set.value as Fields) } : set.value);
    }
  }
  return out;
}

// ---- the sheets and lines of an operation ----

/** Every sheet an operation changes something of. */
export function sheetsOf(op: Op): SheetId[] {
  switch (op.kind) {
    case 'setSheetNames':
      return op.names.map(({ sheetId }) => sheetId);
    case 'setSheetSettings':
      return op.sheets.map(({ sheetId }) => sheetId);
    case 'setConnectedTables':
      return op.tables.map(({ sheetId }) => sheetId);
    case 'setSnapshots':
      return op.snapshots.map(({ sheetId }) => sheetId);
    case 'moveSheets':
      return op.moves.flatMap(({ sheetIds }) => sheetIds);
    default:
      return 'sheetId' in op ? [op.sheetId] : [];
  }
}

/** The cells one side set in a sheet: whether each was emptied, as it stands last. */
export type CellsSet = Map<RowId, Map<ColumnId, boolean>>;

export interface FormatBlock {
  rows: IdRun[];
  columns: IdRun[];
  leaves: Leaves;
}

/** What one side's edits set in one sheet. */
export interface SheetTouches {
  cells: CellsSet;
  formats: FormatBlock[];
  widths: IdRun[];
  heights: IdRun[];
  /** Sizes given, not taken back to the default. */
  widthsGiven: IdRun[];
  heightsGiven: IdRun[];
  movedRows: IdRun[];
  movedColumns: IdRun[];
  /** The lines the engine wants there when these operations are made. */
  namedRows: IdRun[];
  namedColumns: IdRun[];
  /** Whether an operation changes the sheet itself: anything but its place among the sheets and its deletion. */
  isChanged: boolean;
}

export interface Touches {
  sheets: Map<SheetId, SheetTouches>;
  /** Every record set, by its key: the fields written, `null` for the whole of it. */
  records: Map<string, { set: RecordSet; fields: Set<string> | null }>;
  movedSheets: Set<SheetId>;
}

const nothingTouched = (): SheetTouches => ({
  cells: new Map(),
  formats: [],
  widths: [],
  heights: [],
  widthsGiven: [],
  heightsGiven: [],
  movedRows: [],
  movedColumns: [],
  namedRows: [],
  namedColumns: [],
  isChanged: false,
});

function eachCell(op: Extract<Op, { kind: 'setCells' }>, take: (r: RowId, c: ColumnId, isEmptied: boolean) => void): void {
  if ('cells' in op) {
    for (const { r, c, input } of op.cells) take(r, c, input === null);
    return;
  }
  const { rows, columns, inputs } = op.grid as CellGrid;
  const [across, down] = [runsOf(columns).flatMap(idsOf), runsOf(rows).flatMap(idsOf)];
  for (const [i, slots] of inputs.entries()) for (const [j, slot] of slots.entries()) if (!(Array.isArray(slot) && !slot.length)) take(down[i]!, across[j]!, slot === null);
}

/** What these operations set; the cells only of the sheets asked for. */
export function touchesOf(ops: Iterable<Op>, cellsOf: (sheetId: SheetId) => boolean): Touches {
  const out: Touches = { sheets: new Map(), records: new Map(), movedSheets: new Set() };
  const sheet = (id: SheetId): SheetTouches => {
    let touches = out.sheets.get(id);
    if (!touches) out.sheets.set(id, (touches = nothingTouched()));
    return touches;
  };
  for (const op of ops) {
    if (op.kind === 'moveSheets') for (const id of sheetsOf(op)) out.movedSheets.add(id);
    else for (const id of sheetsOf(op)) if (op.kind !== 'deleteSheet' && op.kind !== 'undeleteSheet') sheet(id).isChanged = true;
    for (const set of recordsOf(op)) {
      const key = recordKey(set);
      const had = out.records.get(key);
      const fields = set.value !== null && BY_FIELD.has(set.kind) && (!had || had.fields) ? new Set([...(had?.fields ?? []), ...Object.keys(set.value as Fields)]) : null;
      out.records.set(key, { set, fields });
    }
    switch (op.kind) {
      case 'deleteSheet':
      case 'undeleteSheet':
        sheet(op.sheetId);
        break;
      case 'setCells': {
        if (!cellsOf(op.sheetId)) break;
        const touches = sheet(op.sheetId);
        const [rows, columns] = [new Set<string>(), new Set<string>()];
        eachCell(op, (r, c, isEmptied) => {
          let row = touches.cells.get(r);
          if (!row) touches.cells.set(r, (row = new Map()));
          row.set(c, isEmptied);
          rows.add(r);
          columns.add(c);
        });
        touches.namedRows.push(...LineSet.ofIds(rows).runs());
        touches.namedColumns.push(...LineSet.ofIds(columns).runs());
        break;
      }
      case 'setCellFormats':
        for (const { rows: written, columns, format } of op.formats) {
          const touches = sheet(op.sheetId);
          const rows = runsOf(written);
          touches.formats.push({ rows, columns, leaves: leavesOf(format) });
          touches.namedRows.push(...rows);
          touches.namedColumns.push(...columns);
        }
        break;
      case 'setColumnWidths':
        for (const { columns, widthInPixels } of op.widths) {
          const touches = sheet(op.sheetId);
          touches.widths.push(columns);
          if (widthInPixels !== null) touches.widthsGiven.push(columns);
          touches.namedColumns.push(columns);
        }
        break;
      case 'setRowHeights':
        for (const { rows, heightInPixels } of op.heights) {
          const touches = sheet(op.sheetId);
          touches.heights.push(rows);
          if (heightInPixels !== null) touches.heightsGiven.push(rows);
          touches.namedRows.push(rows);
        }
        break;
      case 'deleteRows':
      case 'undeleteRows':
        sheet(op.sheetId).namedRows.push(...runsOf(op.rows));
        break;
      case 'deleteColumns':
      case 'undeleteColumns':
        sheet(op.sheetId).namedColumns.push(...op.columns);
        break;
      case 'moveRows':
        for (const { rows } of op.moves) {
          sheet(op.sheetId).movedRows.push(...rows);
          sheet(op.sheetId).namedRows.push(...rows);
        }
        break;
      case 'reorderRows': {
        const rows = runsOf(op.rows.ids);
        sheet(op.sheetId).movedRows.push(...rows);
        sheet(op.sheetId).namedRows.push(...rows);
        sheet(op.sheetId).namedColumns.push(...op.sortedBy.map(({ c }) => runOf(c)));
        break;
      }
      case 'moveColumns':
        for (const { columns } of op.moves) {
          sheet(op.sheetId).movedColumns.push(...columns);
          sheet(op.sheetId).namedColumns.push(...columns);
        }
        break;
      case 'setRowGroups':
        for (const { group } of op.groups) if (group?.ends) sheet(op.sheetId).namedRows.push(runOf(group.ends.first), runOf(group.ends.last));
        break;
      case 'setColumnGroups':
        for (const { group } of op.groups) if (group?.ends) sheet(op.sheetId).namedColumns.push(runOf(group.ends.first), runOf(group.ends.last));
        break;
      case 'setSheetSettings':
        for (const { sheetId, settings } of op.sheets) {
          if (settings.lastFrozenRow) sheet(sheetId).namedRows.push(runOf(settings.lastFrozenRow));
          if (settings.lastFrozenColumn) sheet(sheetId).namedColumns.push(runOf(settings.lastFrozenColumn));
        }
        break;
      case 'setColumnsOfConnectedTable':
        for (const { c } of op.columns) sheet(op.sheetId).namedColumns.push(runOf(c));
        break;
      default:
        break;
    }
  }
  return out;
}
