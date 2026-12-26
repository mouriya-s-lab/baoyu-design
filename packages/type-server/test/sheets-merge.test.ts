/**
 * A workbook edited in two copies and joined: what each side did is there, in a log the engine reads from its first
 * edit, and what only a person can settle is a conflict that takes either answer.
 */
import assert from 'node:assert/strict';
import { after, describe, test } from 'node:test';
import { a1, type EngineSession, type EngineSheetContents, type EngineWorkbookContents, engineOf, type Input, type Op } from '@openartifactsai/sheets-core';
import { sheetsEngine } from '@openartifactsai/wasm-sheets/node';
import type { ConflictAnswer, ConflictChoice, StoreConflict } from '@openartifactsai/protocol';
import { isOwnFile, mergeSheetFiles } from '../src/sheets/merge.ts';
import { Axis } from '../src/sheets/merge-ops.ts';
import { versionOf } from '../src/sheets/merge-log.ts';
import { parseEdits, type StoredEdit } from '../src/sheets/store.ts';
import type { StoreMerge } from '../src/store-merge.ts';

const engine = engineOf(sheetsEngine());
const sessions: EngineSession[] = [];
const opened = (): EngineSession => {
  const session = engine.session();
  sessions.push(session);
  return session;
};
after(() => {
  for (const session of sessions) session.free();
});

const LOG = 'sheet/edits.jsonl';
const S = 'sht_aaaaaaaa.1';
const T = 'sht_aaaaaaaa.2';
const r = (n: number, code = 'aaaaaaaa'): string => `row_${code}.${n}`;
const c = (n: number, code = 'aaaaaaaa'): string => `col_${code}.${n}`;
const rows = (first: number, count = 1, code = 'aaaaaaaa') => ({ base: `row_${code}`, first, count });
const columns = (first: number, count = 1, code = 'aaaaaaaa') => ({ base: `col_${code}`, first, count });
const input = (value: string | number | null): Input | null => (value === null ? null : typeof value === 'number' ? { kind: 'number', value } : { kind: 'text', value });
const set = (row: string, column: string, value: string | number | null, sheetId = S): Op => ({ kind: 'setCells', sheetId, cells: [{ r: row, c: column, input: input(value) }] });
/** A cell of the sheet Notes. */
const note = (row: number, column: number, value: string): Op => set(r(row, 'dddddddd'), c(column, 'dddddddd'), value, T);
const bold = (row: number, column: number, isBold = true): Op => ({ kind: 'setCellFormats', sheetId: S, formats: [{ rows: [rows(row)], columns: [columns(column)], format: { font: { bold: isBold } } }] });
const corners = (top: number, left: number, bottom: number, right: number) => ({ topLeft: { r: r(top), c: c(left) }, bottomRight: { r: r(bottom), c: c(right) } });

let clock = Date.parse('2026-01-01T00:00:00Z');
let given = 0;

/** One copy of a workbook: its log, and a session that has it. */
class Copy {
  readonly edits: StoredEdit[] = [];
  readonly by: string;
  readonly files = new Map<string, Uint8Array>();
  private readonly session = opened();

  constructor(by = 'owner', from: readonly StoredEdit[] = []) {
    this.by = by;
    for (const edit of from) this.take(edit);
  }
  private take(edit: StoredEdit): void {
    const answer = this.session.answer({ kind: 'apply', ops: edit.ops });
    assert.equal(answer.kind, 'applied', JSON.stringify([answer, edit.ops]));
    this.edits.push(edit);
  }
  /** Makes one edit of these operations. */
  edit(...ops: Op[]): this {
    const revision = this.edits.length + 1;
    this.take({ revision, v: versionOf(engine, ops), base: revision - 1, ops: ops as unknown as StoredEdit['ops'], opId: `op-${++given}`, by: this.by, at: new Date((clock += 1000)).toISOString() });
    return this;
  }
  file(path: string, value: unknown): this {
    this.files.set(`sheet/${path}`, new TextEncoder().encode(typeof value === 'string' ? value : `${JSON.stringify(value, null, 2)}\n`));
    return this;
  }
  copy(by: string): Copy {
    const copy = new Copy(by, this.edits);
    for (const [path, bytes] of this.files) copy.files.set(path, bytes);
    return copy;
  }
  get all(): Map<string, Uint8Array> {
    const files = new Map(this.files);
    if (this.edits.length) files.set(LOG, new TextEncoder().encode(this.edits.map((edit) => `${JSON.stringify(edit)}\n`).join('')));
    return files;
  }
}

/** A sheet named Budget of ten rows and five columns, with three filled rows, and an empty one after it. */
function budget(): Copy {
  const book = new Copy();
  book.edit({ kind: 'insertSheet', sheetId: S, name: 'Budget', after: null }, { kind: 'insertRows', sheetId: S, after: null, rows: rows(1, 10) }, { kind: 'insertColumns', sheetId: S, after: null, columns: columns(1, 5) });
  book.edit(set(r(1), c(1), 'Item'), set(r(1), c(2), 'Cost'), set(r(2), c(1), 'Rent'), set(r(2), c(2), 1200), set(r(3), c(1), 'Food'), set(r(3), c(2), 300));
  book.edit({ kind: 'insertSheet', sheetId: T, name: 'Notes', after: S }, { kind: 'insertRows', sheetId: T, after: null, rows: rows(1, 10, 'dddddddd') }, { kind: 'insertColumns', sheetId: T, after: null, columns: columns(1, 5, 'dddddddd') });
  return book.file('sheet.json', { id: 'w1', createdAt: '2026-01-01T00:00:00.000Z', title: 'Budget' });
}
const sides = (base = budget()): { base: Copy; mine: Copy; site: Copy } => ({ base, mine: base.copy('ada'), site: base.copy('ben') });
const merge = ({ base, mine, site }: ReturnType<typeof sides>, answers: ConflictAnswer[] = []): StoreMerge => mergeSheetFiles(base.all, mine.all, site.all, answers, engine);
const answered = (conflicts: readonly StoreConflict[], use: ConflictChoice | 'first' | 'last'): ConflictAnswer[] => conflicts.map(({ path, offers }) => ({ path, use: use === 'first' ? offers[0]! : use === 'last' ? offers.at(-1)! : use }) as ConflictAnswer);

interface Read {
  edits: StoredEdit[];
  book: EngineWorkbookContents;
  names: string[];
  sheet: (id: string) => EngineSheetContents;
  /** The filled cells of a sheet by address, as typed; a reference by the address it reads. */
  cells: (id?: string) => Record<string, unknown>;
}

/** Reads a log from its first edit, each made in the version of the format it says it is in. */
function read(files: ReadonlyMap<string, Uint8Array>): Read {
  const { edits, damaged } = parseEdits(new TextDecoder().decode(files.get(LOG)));
  assert.equal(damaged, null);
  const session = opened();
  for (const { revision, v, base, ops } of edits) {
    assert.equal(base, revision - 1);
    const answer = session.answer({ kind: 'replay', edit: { v, base, ops } });
    assert.ok(!('refusal' in answer), JSON.stringify([revision, v, answer, ops]));
  }
  const book = session.answer({ kind: 'readWorkbook' }) as unknown as EngineWorkbookContents;
  const sheets = book.sheets as EngineSheetContents[];
  const axes = new Map(sheets.map((one) => [one.sheetId, { rows: new Axis(one.rows), columns: new Axis(one.columns) }]));
  const sheet = (id: string): EngineSheetContents => {
    const found = sheets.find(({ sheetId }) => sheetId === id);
    assert.ok(found, `no sheet ${id}`);
    return found;
  };
  const place = (id: string, at: { r: string; c: string }): string => {
    const axis = axes.get(id);
    const [row, column] = [axis?.rows.position(at.r) ?? -1, axis?.columns.position(at.c) ?? -1];
    return row < 0 || column < 0 ? '#REF!' : a1(row, column);
  };
  const shown = (value: Input): unknown => {
    if (value.kind !== 'formula') return 'value' in value ? value.value : value;
    const { textBetweenReferences, references } = value.formula;
    return textBetweenReferences.map((text, k) => text + (references[k]?.kind === 'cell' ? place(references[k].sheetId, references[k].cell) : '')).join('');
  };
  const cells = (id = S): Record<string, unknown> => Object.fromEntries(sheet(id).cells.map((cell) => [place(id, cell), shown(cell.input)] as const).sort(([a], [b]) => (a < b ? -1 : 1)));
  return { edits, book, names: sheets.map(({ name }) => name), sheet, cells };
}

/** The conflicts by the part they name, each with what the two answers leave. */
const told = ({ conflicts }: StoreMerge): string[] => conflicts.map(({ path, kind, label, fields, offers }) => [path.slice(path.indexOf('#') + 1).replaceAll('_aaaaaaaa', ''), kind, label, ...(fields ? [fields.join()] : []), offers.join('/')].join(' | '));

describe('one side', () => {
  test('nothing changed, or one side changed: that side’s files as they are', () => {
    const three = sides();
    for (const [mine, site, taken] of [[three.base, three.base, three.base], [three.mine.edit(set(r(4), c(1), 'Taxi')), three.base, three.mine], [three.base, three.site.edit(set(r(5), c(1), 'Gym')), three.site]] as const) {
      const joined = mergeSheetFiles(three.base.all, mine.all, site.all, [], engine);
      assert.deepEqual([joined.conflicts, joined.merged], [[], []]);
      assert.deepEqual(joined.files, taken.all);
    }
  });

  test('the lock is one copy’s own', () => {
    assert.equal(isOwnFile('sheet/.write.lock'), true);
    assert.equal(isOwnFile(LOG), false);
  });
});

describe('the log', () => {
  test('both sides’ edits are in it: the site’s as they are, this computer’s numbered on after them', () => {
    const three = sides();
    three.mine.edit(set(r(4), c(1), 'Taxi')).edit(set(r(4), c(2), 40));
    three.site.edit({ kind: 'insertRows', sheetId: S, after: r(1), rows: rows(1, 2, 'bbbbbbbb') }, set(r(1, 'bbbbbbbb'), c(1), 'Gym'));
    const joined = merge(three);
    assert.deepEqual([joined.conflicts, joined.merged], [[], [LOG]]);
    const { edits, cells } = read(joined.files);
    assert.deepEqual(edits.slice(0, 4), three.site.edits);
    assert.deepEqual(edits.slice(4), three.mine.edits.slice(3).map((edit, k) => ({ ...edit, revision: 5 + k, base: 4 + k })));
    assert.deepEqual(cells(), { A1: 'Item', A2: 'Gym', A4: 'Rent', A5: 'Food', A6: 'Taxi', B1: 'Cost', B4: 1200, B5: 300, B6: 40 });
  });

  test('one cell set to two values is asked about by its address in the joined workbook, and takes either answer', () => {
    const three = sides();
    three.mine.edit(set(r(2), c(2), 1300));
    three.site.edit(set(r(2), c(2), 1250), { kind: 'insertRows', sheetId: S, after: null, rows: rows(1, 1, 'bbbbbbbb') });
    const joined = merge(three);
    assert.deepEqual(told(joined), ['sht.1/row.2/col.2 | changed | Budget!B3 | value | mine/site']);
    const mine = merge(three, answered(joined.conflicts, 'mine'));
    assert.deepEqual([mine.conflicts, read(mine.files).cells().B3, read(mine.files).edits.length], [[], 1300, 5]);
    const site = merge(three, answered(joined.conflicts, 'site'));
    assert.deepEqual([site.conflicts, read(site.files).cells().B3, read(site.files).edits.length], [[], 1250, 6]);
    assert.deepEqual(read(site.files).edits.at(-1)!.ops, [set(r(2), c(2), 1250)]);
  });

  test('the same value on both sides, or one side’s set back to what it was, is no conflict', () => {
    const three = sides();
    three.mine.edit(set(r(2), c(2), 9), set(r(3), c(2), 5)).edit(set(r(3), c(2), 300));
    three.site.edit(set(r(2), c(2), 9), set(r(3), c(2), 310));
    const joined = merge(three);
    assert.deepEqual(joined.conflicts, []);
    assert.deepEqual([read(joined.files).cells().B2, read(joined.files).cells().B3], [9, 310]);
  });

  test('looks are joined property by property', () => {
    const three = sides();
    three.mine.edit(bold(2, 1), { kind: 'setCellFormats', sheetId: S, formats: [{ rows: [rows(1, 4)], columns: [columns(1, 2)], format: { font: { size: 14 }, alignment: { wrap: true } } }] });
    three.site.edit({ kind: 'setCellFormats', sheetId: S, formats: [{ rows: [rows(2, 2)], columns: [columns(2, 3)], format: { font: { size: 20, italic: true } } }] });
    const joined = merge(three);
    assert.deepEqual(told(joined), ['sht.1/row.2..row.3/col.2 | changed | Budget!B2:B3 | font.size | mine/site']);
    const sizeAt = (files: ReadonlyMap<string, Uint8Array>, row: number, column: number): unknown => {
      let found: unknown;
      for (const block of read(files).sheet(S).cellFormats ?? []) {
        const inside = (runs: readonly { first: number; count: number }[], n: number): boolean => runs.some(({ first, count }) => n >= first && n < first + count);
        if (inside(block.rows, row) && inside(block.columns, column)) found = { ...(found as object), ...block.format.font };
      }
      return found;
    };
    const [mine, site] = (['mine', 'site'] as const).map((use) => merge(three, answered(joined.conflicts, use)));
    assert.deepEqual([sizeAt(mine!.files, 2, 2), sizeAt(mine!.files, 1, 1), sizeAt(mine!.files, 2, 4)], [{ size: 14, italic: true }, { size: 14 }, { size: 20, italic: true }]);
    assert.deepEqual([sizeAt(site!.files, 2, 2), sizeAt(site!.files, 1, 1), sizeAt(site!.files, 2, 1)], [{ size: 20, italic: true }, { size: 14 }, { size: 14, bold: true }]);
  });

  test('rows the site deleted and this computer wrote in are asked about', () => {
    const three = sides();
    three.mine.edit(set(r(2), c(2), 1300), set(r(5), c(1), null)).edit(set(r(2), c(3), 'monthly'));
    three.site.edit({ kind: 'deleteRows', sheetId: S, rows: [rows(2), rows(5)] });
    const joined = merge(three);
    assert.deepEqual(told(joined), ['sht.1/rows/row.2 | deleted-there | Budget!2:2 | mine/site']);
    assert.deepEqual(read(merge(three, answered(joined.conflicts, 'mine')).files).cells(), { A1: 'Item', A2: 'Rent', A3: 'Food', B1: 'Cost', B2: 1300, B3: 300, C2: 'monthly' });
    assert.deepEqual(read(merge(three, answered(joined.conflicts, 'site')).files).cells(), { A1: 'Item', A2: 'Food', B1: 'Cost', B2: 300 });
  });

  test('columns this computer deleted and the site wrote in are asked about, the site’s words first', () => {
    const three = sides();
    three.mine.edit(set(r(2), c(2), 1), { kind: 'deleteColumns', sheetId: S, columns: [columns(2, 2)] });
    three.site.edit(set(r(2), c(2), 1250), set(r(3), c(3), 'weekly'));
    const joined = merge(three);
    assert.deepEqual(told(joined), ['sht.1/columns/col.2..col.3 | deleted-here | Budget!B:C | site/mine']);
    assert.deepEqual(read(merge(three, answered(joined.conflicts, 'site')).files).cells(), { A1: 'Item', A2: 'Rent', A3: 'Food', B1: 'Cost', B2: 1250, B3: 300, C3: 'weekly' });
    assert.deepEqual(read(merge(three, answered(joined.conflicts, 'mine')).files).cells(), { A1: 'Item', A2: 'Rent', A3: 'Food' });
  });

  test('a sheet deleted on one side and written in on the other is asked about, kept deleted or removed for good', () => {
    for (const removed of [{}, { removedAs: 'Notes' }]) {
      const there = sides();
      there.mine.edit(note(1, 1, 'Call the bank')).edit(set(r(4), c(1), 'Taxi'));
      there.site.edit(note(2, 1, 'Seen')).edit({ kind: 'deleteSheet', sheetId: T, ...removed });
      const joined = merge(there);
      assert.deepEqual(told(joined), ['sht.2 | deleted-there | Notes | mine/site']);
      const mine = read(merge(there, answered(joined.conflicts, 'mine')).files);
      assert.deepEqual([mine.names, mine.cells(T), mine.cells().A4], [['Budget', 'Notes'], { A1: 'Call the bank', A2: 'Seen' }, 'Taxi']);
      const site = read(merge(there, answered(joined.conflicts, 'site')).files);
      assert.deepEqual([site.names, site.cells().A4], [['Budget'], 'Taxi']);

      const here = sides();
      here.mine.edit(note(1, 1, 'Mine')).edit({ kind: 'deleteSheet', sheetId: T, ...removed });
      here.site.edit(note(2, 1, 'Seen'));
      const gone = merge(here);
      assert.deepEqual(told(gone), ['sht.2 | deleted-here | Notes | site/mine']);
      assert.deepEqual(read(merge(here, answered(gone.conflicts, 'mine')).files).names, ['Budget']);
      assert.deepEqual(read(merge(here, answered(gone.conflicts, 'site')).files).cells(T), { A2: 'Seen' });
    }
  });

  test('a sheet only deleted goes, and one deleted on both sides goes once', () => {
    const one = sides();
    one.mine.edit({ kind: 'deleteSheet', sheetId: T });
    one.site.edit(set(r(4), c(1), 'Taxi'));
    assert.deepEqual([merge(one).conflicts, read(merge(one).files).names], [[], ['Budget']]);
    const both = sides();
    both.mine.edit({ kind: 'deleteSheet', sheetId: T });
    both.site.edit({ kind: 'deleteSheet', sheetId: T, removedAs: 'Notes' });
    assert.deepEqual([merge(both).conflicts, read(merge(both).files).names], [[], ['Budget']]);
  });

  test('each side deleting another sheet leaves one shown, asked which', () => {
    const three = sides();
    three.mine.edit({ kind: 'deleteSheet', sheetId: T });
    three.site.edit({ kind: 'deleteSheet', sheetId: S });
    const joined = merge(three);
    assert.deepEqual(told(joined), ['sheets | changed | Budget, Notes | isHidden | mine/site']);
    assert.deepEqual(read(merge(three, answered(joined.conflicts, 'mine')).files).names, ['Budget']);
    assert.deepEqual(read(merge(three, answered(joined.conflicts, 'site')).files).names, ['Notes']);
  });

  test('sizes, settings, names and named ranges are each asked about when both set them', () => {
    const named = (name: string, bottom: number): Op => ({ kind: 'setNamedRanges', namedRanges: [{ namedRangeId: 'nr1', namedRange: { name, cells: { kind: 'range', sheetId: S, ...corners(2, 2, bottom, 2) } } }] });
    const base = budget().edit(named('costs', 3));
    const three = sides(base);
    const settings = (value: object): Op => ({ kind: 'setSheetSettings', sheets: [{ sheetId: S, settings: value }] });
    three.mine.edit({ kind: 'setColumnWidths', sheetId: S, widths: [{ columns: columns(1, 3), widthInPixels: 200 }] }, { kind: 'setSheetNames', names: [{ sheetId: S, name: 'Home' }] }, settings({ lastFrozenRow: r(1), areGridlinesHidden: true }), named('costs', 4));
    three.site.edit({ kind: 'setColumnWidths', sheetId: S, widths: [{ columns: columns(2, 3), widthInPixels: 90 }] }, { kind: 'setSheetNames', names: [{ sheetId: S, name: 'Site' }] }, settings({ lastFrozenRow: r(2), lastFrozenColumn: c(1) }), named('costs', 5));
    const joined = merge(three);
    assert.deepEqual(told(joined).sort(), [
      'namedRange/nr1 | changed | costs | namedRange | mine/site',
      'sht.1/columns/col.2..col.3 | changed | Home!B:C | width | mine/site',
      'sht.1/name | changed | Home | name | mine/site',
      'sht.1/settings | changed | Home | lastFrozenRow | mine/site',
    ]);
    const [mine, site] = (['mine', 'site'] as const).map((use) => read(merge(three, answered(joined.conflicts, use)).files));
    const state = ({ book, sheet }: Read): unknown => {
      const { name, columnWidths, lastFrozenRow, lastFrozenColumn, areGridlinesHidden } = sheet(S) as unknown as Record<string, unknown>;
      return { name, columnWidths: (columnWidths as { columns: { first: number; count: number }; widthInPixels: number }[]).flatMap(({ columns: { first, count }, widthInPixels }) => Array.from({ length: count }, (_, k) => [first + k, widthInPixels])), lastFrozenRow, lastFrozenColumn, areGridlinesHidden, bottom: (book.namedRanges![0]!.namedRange.cells as { bottomRight: { r: string } }).bottomRight.r };
    };
    assert.deepEqual(state(mine!), { name: 'Home', columnWidths: [[1, 200], [2, 200], [3, 200], [4, 90]], lastFrozenRow: r(1), lastFrozenColumn: c(1), areGridlinesHidden: true, bottom: r(4) });
    assert.deepEqual(state(site!), { name: 'Site', columnWidths: [[1, 200], [2, 90], [3, 90], [4, 90]], lastFrozenRow: r(2), lastFrozenColumn: c(1), areGridlinesHidden: true, bottom: r(5) });
  });

  test('sheets added on both sides under one name: this computer’s gets a number', () => {
    const three = sides();
    const add = (code: string): Op[] => [{ kind: 'insertSheet', sheetId: `sht_${code}.1`, name: 'May', after: T }, { kind: 'insertRows', sheetId: `sht_${code}.1`, after: null, rows: rows(1, 3, code) }, { kind: 'insertColumns', sheetId: `sht_${code}.1`, after: null, columns: columns(1, 3, code) }];
    three.mine.edit(...add('cccccccc'));
    three.site.edit(...add('bbbbbbbb'));
    const joined = merge(three);
    assert.deepEqual(joined.conflicts, []);
    assert.deepEqual(read(joined.files).names.sort(), ['Budget', 'May', 'May (2)', 'Notes']);
    assert.equal(read(joined.files).sheet('sht_bbbbbbbb.1').name, 'May');
  });

  test('rows moved to two places are asked about; one side’s move stands', () => {
    const move = (row: number, after: string | null): Op => ({ kind: 'moveRows', sheetId: S, moves: [{ rows: [rows(row)], after }] });
    const one = sides();
    one.mine.edit(move(2, r(5)));
    one.site.edit(set(r(3), c(2), 310));
    assert.deepEqual([merge(one).conflicts, read(merge(one).files).cells().A5], [[], 'Rent']);
    const three = sides();
    three.mine.edit(move(2, r(5)));
    three.site.edit(move(2, r(8)));
    const joined = merge(three);
    assert.deepEqual(told(joined), ['sht.1/rows | changed | Budget!5:5 | order | mine/site']);
    assert.equal(read(merge(three, answered(joined.conflicts, 'mine')).files).cells().A5, 'Rent');
    assert.equal(read(merge(three, answered(joined.conflicts, 'site')).files).cells().A8, 'Rent');
  });

  test('what one side changed and took back leaves the other side’s: an order, a size, a look, a row brought back', () => {
    const move = (row: number, after: string): Op => ({ kind: 'moveRows', sheetId: S, moves: [{ rows: [rows(row)], after }] });
    // Food goes after a row this computer then deletes, which the site moved to the end.
    const order = sides();
    order.mine.edit(move(3, r(5))).edit({ kind: 'deleteRows', sheetId: S, rows: [rows(5)] });
    order.site.edit(move(5, r(10)));
    assert.deepEqual([merge(order).conflicts, read(merge(order).files).cells().A4], [[], 'Food']);

    const width = (widthInPixels: number | null): Op => ({ kind: 'setColumnWidths', sheetId: S, widths: [{ columns: columns(2), widthInPixels }] });
    const size = sides();
    size.mine.edit(width(200)).edit(width(null));
    size.site.edit(width(90));
    assert.deepEqual([merge(size).conflicts, read(merge(size).files).sheet(S).columnWidths], [[], [{ columns: columns(2), widthInPixels: 90 }]]);

    const look = sides();
    look.mine.edit(bold(2, 1)).edit(bold(2, 1, false));
    look.site.edit(bold(2, 1));
    assert.deepEqual([merge(look).conflicts, read(merge(look).files).sheet(S).cellFormats], [[], [{ rows: [rows(2)], columns: [columns(1)], format: { font: { bold: true } } }]]);

    const row = (kind: 'deleteRows' | 'undeleteRows'): Op => ({ kind, sheetId: S, rows: [rows(2)] });
    const back = sides(budget().edit(row('deleteRows')));
    back.mine.edit(row('undeleteRows')).edit(row('deleteRows'));
    back.site.edit(row('undeleteRows'));
    assert.deepEqual([merge(back).conflicts, read(merge(back).files).cells().A2], [[], 'Rent']);
  });

  test('ranges merged over each other, and a cell filled under a merge, are asked about', () => {
    const three = sides();
    three.mine.edit({ kind: 'mergeCells', sheetId: S, ranges: [corners(5, 1, 6, 2)] }, set(r(8), c(2), 'mine'));
    three.site.edit({ kind: 'mergeCells', sheetId: S, ranges: [corners(6, 2, 7, 3), corners(8, 1, 8, 3)] });
    const joined = merge(three);
    assert.deepEqual(told(joined).sort(), ['sht.1/merge/row.5,col.1,row.6,col.2 | changed | Budget!A5:B6 | merge | mine/site', 'sht.1/merge/row.8,col.1,row.8,col.3 | changed | Budget!A8:C8 | merge | mine/site']);
    const merges = (files: ReadonlyMap<string, Uint8Array>): string[] => (read(files).sheet(S).mergedRanges ?? []).map(({ range: { topLeft } }) => `${topLeft.r}/${topLeft.c}`.replaceAll('_aaaaaaaa', ''));
    const [mine, site] = (['mine', 'site'] as const).map((use) => merge(three, answered(joined.conflicts, use)).files);
    assert.deepEqual([merges(mine!), read(mine!).cells().B8], [['row.5/col.1'], 'mine']);
    assert.deepEqual([merges(site!), read(site!).cells().B8], [['row.6/col.2', 'row.8/col.1'], undefined]);
  });

  const list = (id: string, optionId: string | null): Op => ({ kind: 'setDropdowns', sheetId: S, dropdowns: [{ dropdownId: id, options: optionId === null ? null : [{ optionId, label: 'Paid', color: { kind: 'none' } }] }] });

  test('an edit the engine refuses after the site’s is a conflict that can only be left out, and keeps its place', () => {
    const three = sides();
    three.mine.edit(set(r(6), c(3), 'x'), list('d1', 'o1')).edit(set(r(4), c(1), 'Taxi'));
    three.site.edit(list('d2', 'o1'));
    const joined = merge(three);
    const path = `edit/${three.mine.edits.at(-2)!.opId}`;
    assert.deepEqual(told(joined), [`${path} | changed | Budget!C6 | site`]);
    const site = read(merge(three, answered(joined.conflicts, 'site')).files);
    assert.deepEqual([site.cells().C6, site.cells().A4, site.edits.map(({ opId }) => opId).slice(-2)], [undefined, 'Taxi', three.mine.edits.slice(-2).map(({ opId }) => opId)]);
    assert.equal(merge(three, [{ path: joined.conflicts[0]!.path, use: 'mine' }]).conflicts.length, 1);
  });

  test('a dropdown deleted on one side and given to cells on the other is one question', () => {
    const give = (dropdownId: string): Op => ({ kind: 'setCellFormats', sheetId: S, formats: [{ rows: [rows(2)], columns: [columns(3)], format: { cellControl: { kind: 'dropdown', dropdownId } } }] });
    for (const deletes of ['mine', 'site'] as const) {
      const three = sides(budget().edit(list('d1', 'o1')));
      const gives = deletes === 'mine' ? 'site' : 'mine';
      three[deletes].edit(set(r(6), c(3), 'x'), list('d1', null));
      // Also from a row that is deleted after, where no one sees it.
      three[gives].edit(give('d1'), { ...give('d1'), formats: [{ rows: [rows(3)], columns: [columns(3)], format: { cellControl: { kind: 'dropdown', dropdownId: 'd1' } } }] } as Op).edit({ kind: 'deleteRows', sheetId: S, rows: [rows(3)] });
      const joined = merge(three);
      assert.deepEqual(told(joined), [`sht.1/dropdown/d1 | deleted-${deletes === 'mine' ? 'here' : 'there'} | Budget!C2 | ${deletes === 'mine' ? 'site/mine' : 'mine/site'}`]);
      const held = (use: ConflictChoice): unknown => {
        const { sheet, cells } = read(merge(three, answered(joined.conflicts, use)).files);
        const controls = (sheet(S).cellFormats ?? []).map(({ format: { cellControl } }) => cellControl?.kind);
        return [(sheet(S).dropdowns ?? []).map(({ dropdownId }) => dropdownId), controls.includes('dropdown'), cells().C5];
      };
      assert.deepEqual([held(deletes), held(gives)], [[[], false, 'x'], [['d1'], true, 'x']]);
    }
  });

  test('a chart deleted on one side and moved on the other is one question, for its view and its place', () => {
    const place = (row: number | null): Op => ({ kind: 'setPlacements', sheetId: S, placements: [{ placementId: 'p1', placement: row === null ? null : { shows: { kind: 'view', viewId: 'v1' }, topLeft: { r: r(row), c: c(5) }, widthInPixels: 300, heightInPixels: 200 } }] });
    const view = (name: string | null): Op => ({ kind: 'setViews', views: [{ viewId: 'v1', view: name === null ? null : { name, elements: [] } }] });
    for (const deletes of ['mine', 'site'] as const) {
      const three = sides(budget().edit(view('Costs'), place(2)));
      const moves = deletes === 'mine' ? 'site' : 'mine';
      three[deletes].edit(place(null), view(null));
      three[moves].edit(place(6));
      const joined = merge(three);
      assert.deepEqual(told(joined), [`view/v1 | deleted-${deletes === 'mine' ? 'here' : 'there'} | Costs | ${deletes === 'mine' ? 'site/mine' : 'mine/site'}`]);
      const at = (use: ConflictChoice): unknown => (read(merge(three, answered(joined.conflicts, use)).files).sheet(S).placements ?? []).map(({ placement }) => placement.topLeft.r);
      assert.deepEqual([at(deletes), at(moves)], [[], [r(6)]]);
    }
  });

  test('an interactive view shown in place of a sheet the other side filled is asked about', () => {
    const show: Op[] = [
      { kind: 'setViews', views: [{ viewId: 'v1', view: { name: 'Form', elements: [{ kind: 'interactive', elementId: 'e1', embed: { ref: 'node/w1', caption: '' }, inputs: [], writes: [] }] } }] },
      { kind: 'setSheetSettings', sheets: [{ sheetId: T, settings: { interactive: 'v1' } }] },
    ];
    for (const shows of ['mine', 'site'] as const) {
      const three = sides();
      three[shows].edit(...show);
      three[shows === 'mine' ? 'site' : 'mine'].edit(note(1, 1, 'Call the bank'));
      const joined = merge(three);
      assert.deepEqual(told(joined), ['sht.2/settings | changed | Notes | interactive | mine/site']);
      const taken = (use: ConflictChoice): unknown => {
        const { sheet, cells } = read(merge(three, answered(joined.conflicts, use)).files);
        return [sheet(T).interactive ?? null, cells(T)];
      };
      assert.deepEqual(taken(shows === 'mine' ? 'site' : 'mine'), [null, { A1: 'Call the bank' }]);
      assert.deepEqual(taken(shows), ['v1', shows === 'mine' ? { A1: 'Call the bank' } : {}]);
    }
  });
});

describe('a join made again', () => {
  test('the site has the joined log and its answer was not heard: with and without more edits here, nothing is there twice', () => {
    const three = sides();
    three.mine.edit(set(r(2), c(2), 1300)).edit(set(r(4), c(1), 'Taxi'));
    three.site.edit(set(r(2), c(2), 1250)).edit(set(r(5), c(1), 'Gym'));
    const conflicts = merge(three).conflicts;
    const joined = merge(three, answered(conflicts, 'site'));
    const site = new Copy('ben', read(joined.files).edits);
    for (const [path, bytes] of joined.files) if (path !== LOG) site.files.set(path, bytes);
    const again = merge({ ...three, site });
    assert.deepEqual([again.conflicts, again.files.get(LOG)], [[], joined.files.get(LOG)]);
    three.mine.edit(set(r(6), c(1), 'Books'));
    site.edit(set(r(7), c(1), 'Tea'));
    const more = merge({ ...three, site });
    assert.deepEqual(more.conflicts, []);
    const { cells, edits } = read(more.files);
    assert.deepEqual([cells().B2, cells().A4, cells().A5, cells().A6, cells().A7], [1250, 'Taxi', 'Gym', 'Books', 'Tea']);
    assert.equal(new Set(edits.map(({ opId }) => opId)).size, edits.length);
  });

  test('two edits that were given the same op id are two edits', () => {
    const three = sides();
    three.mine.edit(set(r(4), c(1), 'Taxi'));
    three.site.edit(set(r(5), c(1), 'Gym'));
    three.site.edits.push({ ...three.site.edits.pop()!, opId: three.mine.edits.at(-1)!.opId! });
    const { cells } = read(merge(three).files);
    assert.deepEqual([cells().A4, cells().A5], ['Taxi', 'Gym']);
  });

  test('the same three versions give the same bytes', () => {
    const three = sides();
    three.mine.edit(set(r(2), c(2), 1300), { kind: 'deleteRows', sheetId: S, rows: [rows(3)] });
    three.site.edit(set(r(2), c(2), 1250), set(r(3), c(2), 310));
    const { conflicts } = merge(three);
    assert.equal(conflicts.length, 2);
    for (const use of ['mine', 'site'] as const) assert.deepEqual(merge(three, answered(conflicts, use)), merge(three, answered(conflicts, use)));
  });

  test('both sides starting new workbooks', () => {
    const start = (code: string, by: string, value: string): Copy => {
      const sheetId = `sht_${code}.1`;
      return new Copy(by).edit({ kind: 'insertSheet', sheetId, name: 'Sheet1', after: null }, { kind: 'insertRows', sheetId, after: null, rows: rows(1, 5, code) }, { kind: 'insertColumns', sheetId, after: null, columns: columns(1, 5, code) }).edit(set(r(1, code), c(1, code), value, sheetId));
    };
    const empty = new Copy().file('sheet.json', { id: 'w', createdAt: 'x', title: 'New' });
    const joined = mergeSheetFiles(empty.all, start('bbbbbbbb', 'ada', 'mine').all, start('cccccccc', 'ben', 'site').all, [], engine);
    assert.deepEqual(joined.conflicts, []);
    assert.deepEqual(read(joined.files).names.sort(), ['Sheet1', 'Sheet1 (2)']);
  });
});

describe('logs that cannot be joined', () => {
  const restored = (): ReturnType<typeof sides> => {
    const three = sides();
    three.mine.edit(set(r(4), c(1), 'Taxi'));
    three.site.edits.splice(2, 1);
    three.site.edits.push({ ...three.site.edits[1]!, revision: 3, base: 2, opId: 'other', ops: [set(r(5), c(1), 'Gym')] as unknown as StoredEdit['ops'] });
    return three;
  };

  test('a site log that is not the one of the last sync and more: the whole workbook is one side’s', () => {
    const three = restored();
    const joined = merge(three);
    assert.deepEqual(joined.conflicts.map(({ path, label, offers }) => [path, label, offers]), [[LOG, 'Budget', ['mine', 'site']]]);
    assert.deepEqual(joined.files.get(LOG), three.mine.all.get(LOG));
    assert.deepEqual(merge(three, [{ path: LOG, use: 'site' }]).files.get(LOG), three.site.all.get(LOG));
    const mine = read(merge(three, [{ path: LOG, use: 'mine' }]).files);
    assert.deepEqual([mine.names, mine.cells(), mine.edits.slice(0, 3)], [['Budget', 'Notes'], { A1: 'Item', A2: 'Rent', A3: 'Food', A4: 'Taxi', B1: 'Cost', B2: 1200, B3: 300 }, three.site.edits]);
  });

  test('a damaged line, and a last line cut short', () => {
    const three = sides();
    three.mine.edit(set(r(4), c(1), 'Taxi'));
    const site = three.site.edit(set(r(5), c(1), 'Gym')).all;
    const text = new TextDecoder().decode(site.get(LOG));
    const damaged = new Map(site).set(LOG, new TextEncoder().encode(text.replace('"revision":2', '"revision":7')));
    const joined = mergeSheetFiles(three.base.all, three.mine.all, damaged, [], engine);
    assert.deepEqual(joined.conflicts.map(({ path }) => path), [LOG]);
    assert.deepEqual(read(mergeSheetFiles(three.base.all, three.mine.all, damaged, [{ path: LOG, use: 'mine' }], engine).files).cells().A4, 'Taxi');
    const cut = new Map(site).set(LOG, new TextEncoder().encode(`${text}{"revision":5,"v":`));
    const whole = mergeSheetFiles(three.base.all, three.mine.all, cut, [], engine);
    assert.deepEqual([whole.conflicts, read(whole.files).cells().A4, read(whole.files).cells().A5], [[], 'Taxi', 'Gym']);
  });
});

describe('the files beside the log', () => {
  test('version names follow their edits, and one name given two ways is asked about', () => {
    const base = budget().file('version-names.json', { 2: 'Start' });
    const three = sides(base);
    three.mine.edit(set(r(4), c(1), 'Taxi')).file('version-names.json', { 2: 'Begin', 4: 'With taxi' });
    three.site.edit(set(r(5), c(1), 'Gym')).file('version-names.json', { 2: 'Origin', 4: 'With gym' });
    const joined = merge(three);
    assert.deepEqual(joined.conflicts.map(({ path, label }) => [path, label]), [['sheet/version-names.json#2', 'Begin']]);
    const names = (answers: ConflictAnswer[]): unknown => JSON.parse(new TextDecoder().decode(merge(three, answers).files.get('sheet/version-names.json')));
    assert.deepEqual(names(answered(joined.conflicts, 'mine')), { 2: 'Begin', 4: 'With gym', 5: 'With taxi' });
    assert.deepEqual(names(answered(joined.conflicts, 'site')), { 2: 'Origin', 4: 'With gym', 5: 'With taxi' });
  });

  test('the title is asked about, and a chart’s code changed on both sides', () => {
    const widget = (code: string, pub: number) => ({ id: 'w1', code, pub, published: code, errors: [], at: '2026-01-01T00:00:00.000Z' });
    const base = budget().file('widgets/w1.json', widget('a', 1));
    const three = sides(base);
    three.mine.file('sheet.json', { id: 'w1', createdAt: '2026-01-01T00:00:00.000Z', title: 'Home' }).file('widgets/w1.json', widget('b', 2)).file('widgets/w2.json', widget('n', 1));
    three.site.file('sheet.json', { id: 'w1', createdAt: '2026-01-01T00:00:00.000Z', title: 'House' }).file('widgets/w1.json', widget('c', 2)).file(`tables/${'0'.repeat(32)}.jsonl.gz`, 'site');
    const joined = merge(three);
    assert.deepEqual(joined.conflicts.map(({ path, label, fields }) => [path, label, fields]), [['sheet/sheet.json#title', 'Home', ['title']], ['sheet/widgets/w1.json', 'Home', ['code']]]);
    assert.ok(joined.files.has('sheet/widgets/w2.json') && joined.files.has(`sheet/tables/${'0'.repeat(32)}.jsonl.gz`));
    const site = merge(three, answered(joined.conflicts, 'site'));
    const json = (path: string): { title: string; code: string; pub: number } => JSON.parse(new TextDecoder().decode(site.files.get(path)));
    assert.deepEqual([json('sheet/sheet.json').title, json('sheet/widgets/w1.json').code, json('sheet/widgets/w1.json').pub], ['House', 'c', 3]);
  });

  test('refreshes that brought no records are all there, in the order they were made', () => {
    const line = (at: string): string => `${JSON.stringify({ sheetId: S, callDigest: 'd', why: 'x', at })}\n`;
    const three = sides(budget().file('refreshes.jsonl', line('1')));
    three.mine.file('refreshes.jsonl', line('1') + line('3'));
    three.site.file('refreshes.jsonl', line('1') + line('2') + line('4'));
    const joined = merge(three);
    assert.equal(new TextDecoder().decode(joined.files.get('sheet/refreshes.jsonl')), ['1', '2', '3', '4'].map(line).join(''));
    assert.deepEqual(joined.merged, ['sheet/refreshes.jsonl']);
  });
});

// ---- random edits on both sides ----

type Random = () => number;
/** The same numbers for the same seed, on every computer. */
function randomFrom(seed: number): Random {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), state | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** What a workbook holds by id, for comparing: nothing here asks the join. */
interface Held {
  sheets: string[];
  names: Map<string, string>;
  rows: Map<string, Axis>;
  columns: Map<string, Axis>;
  /** `<sheet> <row> <column>` → what is typed there. */
  cells: Map<string, string>;
  /** `<sheet> <row> <column> <property>` → its value. */
  looks: Map<string, string>;
  sizes: Map<string, number>;
  /** `<sheet>/<kind>/<id>`, as a conflict names it → groups, merged ranges, dropdowns, tables, settings and the like. */
  things: Map<string, string>;
  /** The ids and merged ranges the last operation on which gave them: one of these not shown has no line left to stand on. */
  given: Set<string>;
}
/** The ids of things, and the corners of merged ranges, that an operation gives or takes away. */
function givenBy(op: Op): [string, boolean][] {
  if (op.kind === 'mergeCells' || op.kind === 'unmergeCells') return op.ranges.map(({ topLeft, bottomRight }) => [`${topLeft.r},${topLeft.c},${bottomRight.r},${bottomRight.c}`, op.kind === 'mergeCells']);
  return Object.values(op)
    .filter((list): list is Record<string, unknown>[] => Array.isArray(list))
    .flat()
    .flatMap((item): [string, boolean][] => {
      const id = Object.entries(item ?? {}).find(([name, value]) => name.endsWith('Id') && typeof value === 'string')?.[1] as string | undefined;
      return id ? [[id, !Object.values(item).includes(null)]] : [];
    });
}
const idsIn = (axis: Axis | undefined): string[] => (axis ? axis.inOrder(axis.set) : []);

function heldBy(session: EngineSession): Held {
  const { sheets, namedRanges, views } = session.answer({ kind: 'readWorkbook' }) as unknown as { sheets: EngineSheetContents[] } & Pick<EngineWorkbookContents, 'namedRanges' | 'views'>;
  const held: Held = { sheets: sheets.map(({ sheetId }) => sheetId), names: new Map(), rows: new Map(), columns: new Map(), cells: new Map(), looks: new Map(), sizes: new Map(), things: new Map(), given: new Set() };
  for (const sheet of sheets) {
    const id = sheet.sheetId;
    held.names.set(id, sheet.name);
    held.rows.set(id, new Axis(sheet.rows));
    held.columns.set(id, new Axis(sheet.columns));
    for (const cell of sheet.cells) held.cells.set(`${id} ${cell.r} ${cell.c}`, JSON.stringify(cell.input));
    const each = (runs: readonly { base: string; first: number; count: number }[]): string[] => runs.flatMap(({ base, first, count }) => Array.from({ length: count }, (_, k) => `${base}.${first + k}`));
    for (const block of sheet.cellFormats ?? [])
      for (const row of each(block.rows))
        for (const column of each(block.columns))
          for (const [part, value] of Object.entries(block.format.font ?? {})) held.looks.set(`${id} ${row} ${column} ${part}`, JSON.stringify(value));
    for (const { rows: run, heightInPixels } of sheet.rowHeights ?? []) for (const row of each([run])) held.sizes.set(`${id} ${row}`, heightInPixels);
    for (const { columns: run, widthInPixels } of sheet.columnWidths ?? []) for (const column of each([run])) held.sizes.set(`${id} ${column}`, widthInPixels);
    const thing = (key: string, value: unknown): void => void held.things.set(`${id}/${key}`, JSON.stringify(value));
    for (const { groupId, isCollapsed } of sheet.rowGroups ?? []) thing(`rowGroup/${groupId}`, isCollapsed);
    for (const { conditionalFormatId, ranges, priority } of sheet.conditionalFormats ?? []) {
      thing(`conditionalFormat/${conditionalFormatId}`, true);
      thing(`conditionalFormat/${conditionalFormatId}/ranges`, ranges);
      thing(`conditionalFormat/${conditionalFormatId}/priority`, priority);
    }
    for (const { dropdownId, options } of sheet.dropdowns ?? []) thing(`dropdown/${dropdownId}`, options);
    for (const { placementId, placement } of sheet.placements ?? []) thing(`placement/${placementId}`, placement);
    for (const { cellTableId, cellTable } of sheet.cellTables ?? []) thing(`cellTable/${cellTableId}`, cellTable);
    for (const { protectionId, protection } of sheet.protections ?? []) thing(`protection/${protectionId}`, protection.editors);
    for (const { range } of sheet.mergedRanges ?? []) thing(`merge/${range.topLeft.r},${range.topLeft.c},${range.bottomRight.r},${range.bottomRight.c}`, true);
    thing('settings/gridlines', sheet.areGridlinesHidden ?? false);
    thing('settings/hidden', sheet.isHidden ?? false);
  }
  for (const { namedRangeId, namedRange } of namedRanges ?? []) held.things.set(`namedRange/${namedRangeId}`, JSON.stringify(namedRange).replace(/("name":"range_\d)_\d+"/, '$1"'));
  for (const { viewId, view } of views ?? []) held.things.set(`view/${viewId}`, JSON.stringify(view));
  return held;
}

const versions = new Map<string, number>();
/** The version of the format the operations are in, asked once for each mix of kinds and fields. */
function versionFor(ops: Op[]): number {
  const key = [...new Set(JSON.stringify(ops).match(/"kind":"\w+"|"\w+":/g))].sort().join();
  if (!versions.has(key)) versions.set(key, versionOf(engine, ops));
  return versions.get(key)!;
}

/** Edits a workbook at random, as `count` edits of one to three operations each. */
function editedAtRandom(from: readonly StoredEdit[], by: string, count: number, random: Random, isRich = false): StoredEdit[] {
  const session = engine.session();
  assert.equal(session.answer({ kind: 'apply', ops: from.flatMap(({ ops }) => ops) }).kind, 'applied');
  const pick = <T>(items: readonly T[]): T | undefined => items[Math.floor(random() * items.length)];
  const upTo = (most: number): number => 1 + Math.floor(random() * most);
  const edits: StoredEdit[] = [];
  /** The sheets kept deleted, by id, with their names. */
  const goneSheets = new Map<string, string>();
  const goneLines = new Map<string, Set<string>>();
  let made = 0;
  const code = (): string => `${by}${String(++made).padStart(5, '0')}`.toLowerCase();
  const propose = (held: Held): Op[] => {
    /** A name no other sheet of this copy has: the engine takes no other from a person. */
    const name = [`Name ${upTo(6)}`].filter((one) => ![...held.names.values()].includes(one));
    const sheetId = pick(held.sheets)!;
    const [rowIds, columnIds] = [idsIn(held.rows.get(sheetId)), idsIn(held.columns.get(sheetId))];
    const [row, column] = [pick(rowIds)!, pick(columnIds)!];
    const one = (id: string) => ({ base: id.slice(0, id.lastIndexOf('.')), first: Number(id.slice(id.lastIndexOf('.') + 1)), count: 1 });
    const some = (ids: readonly string[]): string[] => {
      const at = Math.floor(random() * ids.length);
      return ids.slice(at, at + upTo(3));
    };
    const gone = (axis: string): string[] => [...(goneLines.get(`${sheetId} ${axis}`) ?? [])];
    if (isRich && random() < 0.45) {
      const range = (): { topLeft: { r: string; c: string }; bottomRight: { r: string; c: string } } => {
        const [top, left] = [Math.floor(random() * rowIds.length), Math.floor(random() * columnIds.length)];
        return { topLeft: { r: rowIds[top]!, c: columnIds[left]! }, bottomRight: { r: rowIds[Math.min(rowIds.length - 1, top + upTo(2))]!, c: columnIds[Math.min(columnIds.length - 1, left + upTo(2) - 1)]! } };
      };
      const own = (kind: string): string[] => [...held.things.keys()].filter((key) => key.startsWith(`${sheetId}/${kind}/`)).map((key) => key.split('/')[2]!);
      /** One there already, changed or taken away; or a new one. */
      const id = (kind: string, prefix: string): { id: string; isThere: boolean } => {
        const there = pick(own(kind));
        return there && random() < 0.7 ? { id: there, isThere: true } : { id: `${prefix}_${code()}.1`, isThere: false };
      };
      const color = { kind: 'rgb', hex: `#00000${upTo(9)}` } as const;
      switch (upTo(11)) {
        case 1: {
          const there = pick(own('merge'));
          const [top, left, bottom, right] = there?.split(',') ?? [];
          return [there && random() < 0.5 ? { kind: 'unmergeCells', sheetId, ranges: [{ topLeft: { r: top!, c: left! }, bottomRight: { r: bottom!, c: right! } }] } : { kind: 'mergeCells', sheetId, ranges: [range()] }];
        }
        case 2: {
          const { id: groupId, isThere } = id('rowGroup', 'rgr');
          const [first, last] = [range().topLeft.r, range().bottomRight.r];
          return [{ kind: 'setRowGroups', sheetId, groups: [{ groupId, group: isThere ? (random() < 0.3 ? null : { isCollapsed: random() < 0.5 }) : { ends: { first, last }, isCollapsed: false } }] }];
        }
        case 3: {
          const { id: conditionalFormatId, isThere } = id('conditionalFormat', 'cfm');
          const patch = [{ priority: upTo(5) }, { ranges: [range()] }, null][upTo(3) - 1]!;
          return [{ kind: 'setConditionalFormats', sheetId, conditionalFormats: [{ conditionalFormatId, conditionalFormat: isThere ? patch : { ranges: [range()], priority: 1, effect: { kind: 'formatWhere', allOf: [{ tested: { kind: 'theCellItself' }, condition: { kind: 'isBlank' } }], format: { fillColor: color } } } }] }];
        }
        case 4: {
          const { id: dropdownId, isThere } = id('dropdown', 'ddn');
          return [{ kind: 'setDropdowns', sheetId, dropdowns: [{ dropdownId, options: isThere && random() < 0.4 ? null : [{ optionId: `opt_${code()}.1`, label: `Option ${upTo(3)}`, color }] }] }];
        }
        case 5: {
          const dropdownId = pick(own('dropdown'));
          return dropdownId ? [{ kind: 'setCellFormats', sheetId, formats: [{ rows: [one(row)], columns: [one(column)], format: { cellControl: random() < 0.7 ? { kind: 'dropdown', dropdownId } : { kind: 'none' } } }] }] : [];
        }
        case 6: {
          const { id: placementId, isThere } = id('placement', 'plc');
          const viewId = isThere ? (JSON.parse(held.things.get(`${sheetId}/placement/${placementId}`)!) as { shows: { viewId: string } }).shows.viewId : `viw_${code()}.1`;
          const [view, placement] = [{ viewId, view: { name: `Chart ${upTo(9)}`, elements: [] } }, { shows: { kind: 'view' as const, viewId }, topLeft: { r: row, c: column }, widthInPixels: 100 * upTo(3), heightInPixels: 100 }];
          if (!isThere) return [{ kind: 'setViews', views: [view] }, { kind: 'setPlacements', sheetId, placements: [{ placementId, placement }] }];
          return random() < 0.35 ? [{ kind: 'setPlacements', sheetId, placements: [{ placementId, placement: null }] }, { kind: 'setViews', views: [{ viewId, view: null }] }] : random() < 0.5 ? [{ kind: 'setViews', views: [view] }] : [{ kind: 'setPlacements', sheetId, placements: [{ placementId, placement }] }];
        }
        case 7: {
          const { id: cellTableId, isThere } = id('cellTable', 'ctb');
          const { topLeft, bottomRight } = range();
          return [{ kind: 'setCellTables', sheetId, cellTables: [{ cellTableId, cellTable: isThere && random() < 0.5 ? null : { headerRows: { firstRow: topLeft.r, lastRow: topLeft.r }, firstColumn: topLeft.c, lastColumn: bottomRight.c, footerRows: null } }] }];
        }
        case 8: {
          const { id: protectionId, isThere } = id('protection', 'prt');
          return [{ kind: 'setProtections', sheetId, protections: [{ protectionId, protection: isThere && random() < 0.4 ? null : { protects: { kind: 'range', range: { kind: 'cells', ...range() } }, editors: [`u_${'a'.repeat(21)}${upTo(4)}`] } }] }];
        }
        case 9: {
          const there = pick([...held.things.keys()].filter((key) => key.startsWith('namedRange/')));
          const isThere = !!there && random() < 0.7;
          const called = `range_${upTo(5)}`;
          if ([...held.things].some(([key, value]) => key.startsWith('namedRange/') && key !== there && value.includes(`"${called}"`))) return [];
          return [{ kind: 'setNamedRanges', namedRanges: [{ namedRangeId: isThere ? there.split('/')[1]! : `nrg_${code()}.1`, namedRange: isThere && random() < 0.3 ? null : { name: called, cells: { kind: 'range', sheetId, ...range() } } }] }];
        }
        case 10:
          return [{ kind: 'setSheetSettings', sheets: [{ sheetId, settings: { areGridlinesHidden: random() < 0.5 } }] }];
        default:
          return held.sheets.filter((other) => held.things.get(`${other}/settings/hidden`) === 'false').length > 1 || random() < 0.5
            ? [{ kind: 'setSheetSettings', sheets: [{ sheetId, settings: { isHidden: held.things.get(`${sheetId}/settings/hidden`) === 'false' } }] }]
            : [];
      }
    }
    const at = random();
    if (at < 0.36) return [set(row, column, random() < 0.15 ? null : random() < 0.5 ? upTo(5) : `${by}${upTo(4)}`, sheetId)];
    if (at < 0.44) {
      const other = pick(held.sheets)!;
      const cell = { r: pick(idsIn(held.rows.get(other)))!, isRowAbsolute: false, c: pick(idsIn(held.columns.get(other)))!, isColumnAbsolute: false };
      return [{ kind: 'setCells', sheetId, cells: [{ r: row, c: column, input: { kind: 'formula', formula: { textBetweenReferences: ['=', '+1'], references: [{ kind: 'cell', sheetId: other, cell }] } } }] }];
    }
    if (at < 0.56) return [{ kind: 'setCellFormats', sheetId, formats: [{ rows: some(rowIds).map(one), columns: some(columnIds).map(one), format: { font: random() < 0.5 ? { bold: random() < 0.6 } : { size: 9 + upTo(3) } } }] }];
    if (at < 0.62) return [{ kind: 'setRowHeights', sheetId, heights: [{ rows: one(row), heightInPixels: random() < 0.2 ? null : 20 * upTo(3) }] }];
    if (at < 0.66) return [{ kind: 'setColumnWidths', sheetId, widths: [{ columns: one(column), widthInPixels: 50 * upTo(3) }] }];
    if (at < 0.72) return [{ kind: 'insertRows', sheetId, after: random() < 0.2 ? null : row, rows: { base: `row_${code()}`, first: 1, count: upTo(3) } }];
    if (at < 0.75) return [{ kind: 'insertColumns', sheetId, after: random() < 0.2 ? null : column, columns: { base: `col_${code()}`, first: 1, count: upTo(2) } }];
    if (at < 0.81) return [{ kind: 'deleteRows', sheetId, rows: some(rowIds).map(one) }];
    if (at < 0.84) return [{ kind: 'deleteColumns', sheetId, columns: some(columnIds).slice(0, 2).map(one) }];
    if (at < 0.86) return gone('rows').length ? [{ kind: 'undeleteRows', sheetId, rows: [one(pick(gone('rows'))!)] }] : [];
    if (at < 0.87) return gone('columns').length ? [{ kind: 'undeleteColumns', sheetId, columns: [one(pick(gone('columns'))!)] }] : [];
    if (at < 0.91) return [{ kind: 'moveRows', sheetId, moves: [{ rows: [one(row)], after: random() < 0.2 ? null : pick(rowIds)! }] }];
    if (at < 0.93) return [{ kind: 'moveColumns', sheetId, moves: [{ columns: [one(column)], after: random() < 0.2 ? null : pick(columnIds)! }] }];
    if (at < 0.945) return name.length ? [{ kind: 'setSheetNames', names: [{ sheetId, name: name[0]! }] }] : [];
    if (at < 0.96) {
      if (!name.length) return [];
      const next = `sht_${code()}.1`;
      return [{ kind: 'insertSheet', sheetId: next, name: name[0]!, after: sheetId }, { kind: 'insertRows', sheetId: next, after: null, rows: { base: `row_${code()}`, first: 1, count: 4 } }, { kind: 'insertColumns', sheetId: next, after: null, columns: { base: `col_${code()}`, first: 1, count: 3 } }];
    }
    if (at < 0.975) return [{ kind: 'moveSheets', moves: [{ sheetIds: [sheetId], after: random() < 0.4 ? null : pick(held.sheets)! }] }];
    if (at < 0.99) return held.sheets.length > 1 ? [{ kind: 'deleteSheet', sheetId, ...(random() < 0.5 ? { removedAs: held.names.get(sheetId)! } : {}) }] : [];
    const back = pick([...goneSheets].filter(([, called]) => ![...held.names.values()].includes(called)));
    return back ? [{ kind: 'undeleteSheet', sheetId: back[0] }] : [];
  };
  while (edits.length < count) {
    const ops: Op[] = [];
    for (let k = upTo(3); k > 0; k--)
      for (const op of propose(heldBy(session))) {
        // Two lines or sheets a side leaves none of would be no workbook of a person's.
        if (op.kind === 'deleteRows' && idsIn(heldBy(session).rows.get(op.sheetId)).length <= 3) continue;
        if (op.kind === 'deleteColumns' && idsIn(heldBy(session).columns.get(op.sheetId)).length <= 2) continue;
        const { names } = heldBy(session);
        if (session.answer({ kind: 'apply', ops: [op] }).kind !== 'applied') continue;
        ops.push(op);
        if (op.kind === 'deleteSheet' && op.removedAs === undefined) goneSheets.set(op.sheetId, names.get(op.sheetId)!);
        if (op.kind === 'undeleteSheet') goneSheets.delete(op.sheetId);
        if (op.kind === 'deleteRows' || op.kind === 'undeleteRows' || op.kind === 'deleteColumns' || op.kind === 'undeleteColumns') {
          const key = `${op.sheetId} ${'rows' in op ? 'rows' : 'columns'}`;
          const lines = goneLines.get(key) ?? new Set();
          goneLines.set(key, lines);
          for (const { base, first } of ('rows' in op ? op.rows : op.columns) as { base: string; first: number }[]) lines[op.kind.startsWith('un') ? 'delete' : 'add'](`${base}.${first}`);
        }
      }
    if (!ops.length) continue;
    const revision = from.length + edits.length + 1;
    edits.push({ revision, v: versionFor(ops), base: revision - 1, ops: ops as unknown as StoredEdit['ops'], opId: `${by}-${revision}`, by, at: new Date((clock += 1000)).toISOString() });
  }
  session.free();
  return [...from, ...edits];
}

describe('random edits on both sides', () => {
  const log = (edits: readonly StoredEdit[]): Map<string, Uint8Array> => new Map([[LOG, new TextEncoder().encode(edits.map((edit) => `${JSON.stringify(edit)}\n`).join(''))]]);
  /** What a log holds, each edit made in the version it says it is in. */
  const heldIn = (files: ReadonlyMap<string, Uint8Array>): Held => {
    const session = engine.session();
    const { edits, damaged } = parseEdits(new TextDecoder().decode(files.get(LOG)));
    assert.equal(damaged, null);
    for (const { v, base, ops } of edits) {
      const answer = session.answer({ kind: 'replay', edit: { v, base, ops } });
      assert.ok(!('refusal' in answer), JSON.stringify([v, answer, ops]));
    }
    const held = heldBy(session);
    for (const op of edits.flatMap(({ ops }) => ops as unknown as Op[])) for (const [id, isGiven] of givenBy(op)) held.given[isGiven ? 'add' : 'delete'](id);
    session.free();
    return held;
  };

  /** Joins where the engine refused an edit: a dropdown or a chart taken away on one side and used on the other. */
  let refused = 0;

  /** The joined workbook has what either side alone set, and nothing one side took away, but where a conflict says so. */
  function check(base: Held, sidesOf: { mine: Held; site: Held }, joined: Held, asked: readonly { path: string }[], isRich: boolean): void {
    const paths = asked.map(({ path }) => path.slice(path.indexOf('#') + 1));
    if (paths.some((path) => path.startsWith('edit/'))) {
      assert.ok(isRich, 'none of these edits is one the engine refuses after the others');
      refused++;
      return;
    }
    const { mine, site } = sidesOf;
    const names = [...joined.names.values()].map((name) => name.toLowerCase());
    assert.equal(new Set(names).size, names.length, 'no name twice');
    const inSpan = (part: string, line: string, sheet: string, axis: 'rows' | 'columns'): boolean => {
      const [first, last = first] = part.split('..') as [string, string?];
      return [mine, site, joined, base].some((held) => {
        const all = held[axis].get(sheet);
        const [from, to, at] = [first, last, line].map((id) => all?.position(id) ?? -1) as [number, number, number];
        return at >= 0 && from >= 0 && to >= 0 && at >= Math.min(from, to) && at <= Math.max(from, to);
      });
    };
    const isSheetAsked = (sheet: string): boolean => paths.includes(sheet) || paths.includes('sheets');
    const isLineAsked = (sheet: string, axis: 'rows' | 'columns', line: string): boolean => isSheetAsked(sheet) || paths.some((path) => path === `${sheet}/${axis}` || (path.startsWith(`${sheet}/${axis}/`) && inSpan(path.split('/')[2]!, line, sheet, axis)));
    const isCellAsked = (sheet: string, row: string, column: string): boolean =>
      isLineAsked(sheet, 'rows', row) || isLineAsked(sheet, 'columns', column) || paths.some((path) => path.startsWith(`${sheet}/row_`) && inSpan(path.split('/')[1]!, row, sheet, 'rows') && inSpan(path.split('/')[2]!, column, sheet, 'columns'));

    /** What one side alone put in another order stands so; both sides moving other lines gives an order of its own. */
    const inOrder = (of: (held: Held) => string[], isAsked: boolean, what: string): void => {
      const [was, here, there, now] = [base, mine, site, joined].map(of) as [string[], string[], string[], string[]];
      const common = was.filter((id) => here.includes(id) && there.includes(id) && now.includes(id));
      const [a, b, d, e] = [was, here, there, now].map((ids) => ids.filter((id) => common.includes(id)).join()) as [string, string, string, string];
      if (!isAsked && (a === b || a === d || b === d)) assert.equal(e, a === b ? d : b, `${what}: order (${[a, b, d].join(' | ')})`);
    };
    // A sheet brought back is one more both sides' moves are made around.
    inOrder(({ sheets }) => sheets, paths.some((path) => path.startsWith('sheets') || !path.includes('/')), 'sheets');

    const checkThings = (on: string, isLive: (line: string) => boolean): void => {
      const all = [base, mine, site, joined];
      for (const key of new Set(all.flatMap(({ things }) => [...things.keys()].filter((one) => one.startsWith(on))))) {
        const id = key.slice(on.length).split('/').slice(0, 2).join('/');
        const kind = id.split('/')[0]!;
        const inSheet = on.endsWith('/') && on !== 'view/' && on !== 'namedRange/' ? on : '';
        // A chart is asked about by its view; two of a kind on the same cells, one of each side, by one of them.
        if (paths.includes(inSheet ? `${inSheet}${id}` : key) || paths.includes(`${inSheet}settings`) || all.some(({ things }) => paths.some((path) => path.startsWith('view/') && things.get(key)?.includes(`"${path.slice(5)}"`)))) continue;
        if (inSheet && ['merge', 'rowGroup', 'cellTable'].includes(kind) && paths.some((path) => path.startsWith(`${on}${kind}/`) || path.startsWith(`${on}row_`))) continue;
        const [was, here, there, now] = all.map(({ things }) => things.get(key));
        // A thing goes with the lines it lies on, whichever side deleted them, and shows again on lines the other side put there.
        const lines = [was, here, there].flatMap((value) => [...`${key} ${value ?? ''}`.matchAll(/\b(row|col)_\w+\.\d+/g)].map(([line]) => line));
        if (lines.some((line) => !isLive(line)) || all.some(({ things, given }) => !things.has(key) && given.has(id.split('/')[1] ?? ''))) continue;
        if (here !== was && there !== was && here !== there) assert.fail(`${key}: both changed it and no conflict says so (${was}, ${here}, ${there})`);
        assert.equal(now, here === was ? there : here, `${key}: ${now}; was ${was}, here ${here}, there ${there}`);
      }
    };
    if (!paths.some((path) => !path.includes('/') || /\/(rows|columns)/.test(path)))
      for (const on of ['view/', 'namedRange/']) checkThings(on, (line) => [mine, site, joined].every(({ rows, columns }) => [...rows.values(), ...columns.values()].some((axis) => axis.set.has(line))));

    for (const sheet of new Set([...base.sheets, ...mine.sheets, ...site.sheets])) {
      if (isSheetAsked(sheet)) continue;
      const stands = base.sheets.includes(sheet) ? mine.sheets.includes(sheet) && site.sheets.includes(sheet) : true;
      assert.equal(joined.sheets.includes(sheet), stands, `sheet ${sheet}`);
      if (!stands) continue;
      const lineOf = { rows: new Set<string>(), columns: new Set<string>() };
      for (const axis of ['rows', 'columns'] as const) {
        const [was, here, there, now] = [base, mine, site, joined].map((held) => new Set(idsIn(held[axis].get(sheet)))) as [Set<string>, Set<string>, Set<string>, Set<string>];
        for (const line of new Set([...was, ...here, ...there])) {
          if (isLineAsked(sheet, axis, line)) continue;
          const isThere = was.has(line) ? here.has(line) && there.has(line) : here.has(line) || there.has(line);
          assert.equal(now.has(line), isThere, `${sheet} ${line}: was ${was.has(line)}, here ${here.has(line)}, there ${there.has(line)}`);
          if (isThere) lineOf[axis].add(line);
        }
        inOrder((held) => idsIn(held[axis].get(sheet)), paths.some((path) => path.startsWith(`${sheet}/${axis}`)), `${sheet} ${axis}`);
        assert.ok([...now].every((line) => was.has(line) || here.has(line) || there.has(line)), `${sheet}: lines from nowhere`);
      }
      const three = <T>(of: (held: Held) => T | undefined, isAsked: boolean, what: string): void => {
        if (isAsked) return;
        const [was, here, there, now] = [base, mine, site, joined].map(of);
        if (here !== was && there !== was && here !== there) assert.fail(`${what}: both changed it and no conflict says so (${String(was)}, ${String(here)}, ${String(there)})`);
        assert.equal(now, here === was ? there : here, `${what}: ${String(now)}; was ${String(was)}, here ${String(here)}, there ${String(there)}`);
      };
      // A name both sides gave, each to another sheet, is numbered on one of them.
      three((held) => held.names.get(sheet)?.replace(/ \(\d+\)$/, ''), paths.includes(`${sheet}/name`), `${sheet} name`);
      for (const row of lineOf.rows)
        for (const column of lineOf.columns) {
          const key = `${sheet} ${row} ${column}`;
          const isAsked = isCellAsked(sheet, row, column);
          // Of a merge over cells the other side filled, what is under it is one side's or the other's.
          const [here, there, now] = [mine, site, joined].map(({ cells }) => cells.get(key));
          const isUnderAMerge = paths.some((path) => path.startsWith(`${sheet}/merge/`)) && (now === here || now === there);
          three((held) => held.cells.get(key), isAsked || isUnderAMerge, key);
          for (const part of ['bold', 'size']) three((held) => held.looks.get(`${key} ${part}`), isAsked, `${key} ${part}`);
        }
      if (!paths.some((path) => path.startsWith(`${sheet}/rows/`) || path.startsWith(`${sheet}/columns/`))) checkThings(`${sheet}/`, (line) => lineOf.rows.has(line) || lineOf.columns.has(line));
      for (const axis of ['rows', 'columns'] as const) for (const line of lineOf[axis]) three((held) => held.sizes.get(`${sheet} ${line}`), isLineAsked(sheet, axis, line), `${sheet} ${line} size`);
    }
  }

  const contentsOf = ({ sheets, cells }: Held): unknown => [[...sheets].sort(), [...cells].sort(([a], [b]) => (a < b ? -1 : 1))];

  function run(seed: number, most: number, isRich = false): number {
    const random = randomFrom(seed);
    const count = (): number => 5 + Math.floor(random() * (most - 5));
    const start = budget().edits;
    const base = editedAtRandom(start, 'base', isRich ? 12 : 5, random, isRich);
    const [mine, site] = [editedAtRandom(base, 'mine', count(), random, isRich), editedAtRandom(base, 'site', count(), random, isRich)];
    const [was, here, there] = [base, mine, site].map((edits) => heldIn(log(edits))) as [Held, Held, Held];
    const joinOf = (one: readonly StoredEdit[], other: readonly StoredEdit[], answers: ConflictAnswer[] = []): StoreMerge => mergeSheetFiles(log(base), log(one), log(other), answers, engine);

    const joined = joinOf(mine, site);
    const held = heldIn(joined.files);
    check(was, { mine: here, site: there }, held, joined.conflicts, isRich);
    const turned = joinOf(site, mine);
    check(was, { mine: there, site: here }, heldIn(turned.files), turned.conflicts, isRich);
    // Rows both sides moved stand in another order the other way round, so what lies on them may meet or not.
    if (!isRich) assert.equal(turned.conflicts.length === 0, joined.conflicts.length === 0, JSON.stringify([joined.conflicts, turned.conflicts]));
    if (!joined.conflicts.length && !turned.conflicts.length) assert.deepEqual(contentsOf(heldIn(turned.files)), contentsOf(held));

    for (const use of ['first', 'last', 'mixed'] as const) {
      let answers = joined.conflicts.map(({ path, offers }) => ({ path, use: use === 'first' ? offers[0]! : use === 'last' ? offers.at(-1)! : offers[Math.floor(random() * offers.length)]! })) as ConflictAnswer[];
      // An answer can lead to another question: a sheet brought back has cells of its own to ask about.
      let settled = joinOf(mine, site, answers);
      for (let round = 0; settled.conflicts.length && round < 5; round++) {
        // One that could not be done is asked again, with what can be.
        const next = answered(settled.conflicts, use === 'last' ? 'last' : 'first');
        answers = [...answers.filter(({ path }) => !next.some((one) => one.path === path)), ...next];
        settled = joinOf(mine, site, answers);
      }
      assert.deepEqual(settled.conflicts, [], 'every conflict takes its answer');
      const now = heldIn(settled.files);
      check(was, { mine: here, site: there }, now, answers, isRich);
      // Joined again after the site took it: nothing more to do, and nothing asked again.
      const again = mergeSheetFiles(log(base), log(mine), settled.files, [], engine);
      assert.deepEqual([again.conflicts, again.files.get(LOG)], [[], settled.files.get(LOG)]);
    }
    return joined.conflicts.length;
  }

  test('every kind of operation, on both sides', () => {
    const [from, runs, most] = (process.env.OA_SHEETS_MERGE_RICH ?? '1,20,40').split(',').map(Number) as [number, number, number];
    const failed: string[] = [];
    for (let seed = from; seed < from + runs; seed++) {
      try {
        run(seed, seed % 2 ? 10 : most, true);
      } catch (error) {
        failed.push(`seed ${seed}: ${(error as Error).message.split('\n', 1)[0]!.slice(0, 400)}`);
      }
    }
    assert.deepEqual(failed, []);
    assert.ok(refused < runs * 2, `${refused} joins with a refused edit`);
  });

  test('nothing one side did is lost or comes back unasked, whichever side is which, and every conflict takes its answers', () => {
    const [from, runs, most] = (process.env.OA_SHEETS_MERGE_RUNS ?? '1,40,60').split(',').map(Number) as [number, number, number];
    const failed: string[] = [];
    let asked = 0;
    for (let seed = from; seed < from + runs; seed++) {
      try {
        // Few edits as often as many: they are the ones that leave nothing to ask.
        asked += run(seed, seed % 2 ? 10 : most) ? 1 : 0;
      } catch (error) {
        failed.push(`seed ${seed}: ${(error as Error).message.split('\n', 1)[0]!.slice(0, 400)}`);
      }
    }
    assert.deepEqual(failed, []);
    assert.ok(asked > 0 && asked < runs, `${asked} of ${runs} asked something`);
  });
});
