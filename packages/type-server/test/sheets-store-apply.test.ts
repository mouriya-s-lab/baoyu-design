/**
 * A sync's joined files put in a workbook's folder by the server that holds it: all of them or none, as the workbook's
 * one writer. The pages open on either side hear of it and write on.
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, beforeEach, test } from 'node:test';
import { type ConflictAnswer, linkSynced, STORE_ACTIONS, type StoreApplyRequest, type StoreFileMap, type StoreMergeResult, type StoreWrite } from '@openartifactsai/protocol';
import { a1, engineOf, type Json, type JsonObject, type SheetFrame, type SyncState } from '@openartifactsai/sheets-core';
import { STOCK_CHART_PROGRAMS } from '@openartifactsai/sheets-core/stock-charts';
import { sheetsEngine } from '@openartifactsai/wasm-sheets/node';
import type { HttpError } from '../src/http.ts';
import { isOwnFile } from '../src/sheets/merge.ts';
import { EDITS_FILE, readEdits, SHEET_DIR, SheetStore, type StoredEdit, type Viewer, WRITE_LOCK_FILE } from '../src/sheets/store.ts';
import { runStoreAction } from '../src/store-sync.ts';

const LOG = `${SHEET_DIR}/${EDITS_FILE}`;
const ada: Viewer = { id: 'owner', name: 'Ada', canEdit: true, isOwner: true };
const closing: (() => void)[] = [];
after(() => {
  for (const close of closing.reverse()) close();
});
const folder = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'open-artifacts-sheet-apply-'));
  closing.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const storeIn = (root: string): SheetStore => {
  const store = new SheetStore({ root, title: 'Budget', log: () => {}, sendToAgent: () => true });
  closing.push(() => store.close());
  return store;
};

let typed = 0;

/** A page: the engine as a browser runs it, which hears the stream and saves what is typed. */
class Page {
  readonly frames: SheetFrame[] = [];
  /** What the store answered to each edit sent. */
  readonly answers: Json[] = [];
  /** The page is offline: it hears nothing, and what is typed waits. */
  isOffline = false;
  private readonly session = engineOf(sheetsEngine()).session();
  private readonly store: SheetStore;
  private isCalling = false;

  constructor(store: SheetStore) {
    this.store = store;
    closing.push(store.open(ada, (frame) => this.hear(frame)));
    closing.push(() => this.session.free());
  }
  private hear(frame: SheetFrame): void {
    this.frames.push(frame);
    if (frame.phase === 'snapshot') this.go(this.session.answer({ kind: 'receiveServerRevision', revision: frame.revision }));
    if (frame.phase === 'edit') this.go(this.session.answer({ kind: 'receiveStreamedEdit', revision: frame.revision, applied: { node: frame.actor, v: frame.v, base: frame.base, ops: frame.ops } }));
  }
  /** Does what the engine asks next: loads the workbook, or saves an edit. */
  private go(answer: unknown): void {
    let state = answer as SyncState;
    assert.ok('nextStep' in state, JSON.stringify(answer));
    if (this.isCalling || this.isOffline) return;
    this.isCalling = true;
    while (state.nextStep) {
      const step = state.nextStep;
      assert.notEqual(step.kind, 'stop', JSON.stringify(step));
      if (step.kind === 'fetchLoadPage') {
        const page = this.store.read({ kind: 'load' }, ada) as unknown as { revision: number; v: number; ops: Json[] };
        const { lines } = this.session.answer({ kind: 'linesOfLoad', ops: page.ops });
        state = this.session.answer({ kind: 'receiveLinesOfLoad', from: 0, revision: page.revision, v: page.v, lines, next: null }) as unknown as SyncState;
      } else if (step.kind === 'sendEdit') {
        const saved = this.store.send({ ...step.recordedEdit, opId: step.opId } as never, ada);
        this.answers.push(saved as unknown as Json);
        state = this.session.answer({ kind: 'receiveSendOutcome', opId: step.opId, outcome: saved.kind === 'saved' ? { kind: 'saved', revision: saved.revision } : { kind: 'refused' } }) as unknown as SyncState;
      }
    }
    this.isCalling = false;
  }
  /** Types into a cell, by its row and column from 0 when the sheet was made. */
  type(row: number, column: number, text: string): void {
    const answer = this.session.answer({ kind: 'queueEdit', opId: `typed-${++typed}`, newIdCode: `page${1000 + typed}`, edit: { kind: 'enter', ...cellAt(this.store, row, column), entry: { kind: 'text', text } } });
    assert.equal(answer.kind, 'editQueued', JSON.stringify(answer));
    this.go(answer.syncState);
  }
  /** The connection is back: what waits is sent with the revision it was made on. */
  online(): void {
    this.isOffline = false;
    this.go(this.session.answer({ kind: 'receiveServerRevision', revision: this.store.revision }));
  }
  get cells(): Record<string, unknown> {
    return cellsOf(this.session.answer({ kind: 'readWorkbook' }));
  }
}

const cellAt = (store: SheetStore, row: number, column: number): { sheetId: string; cell: { r: string; c: string } } => {
  const ops = readEdits(join(store.root, SHEET_DIR)).edits[0]!.ops as JsonObject[];
  const made = (kind: string, runs: string) => ops.find((op) => op.kind === kind)![runs] as { base: string };
  return { sheetId: ops.find((op) => op.kind === 'insertSheet')!.sheetId as string, cell: { r: `${made('insertRows', 'rows').base}.${row}`, c: `${made('insertColumns', 'columns').base}.${column}` } };
};

/** The typed cells of the first sheet, by address. */
function cellsOf(answer: unknown): Record<string, unknown> {
  const [sheet] = (answer as { sheets: { rows: Run[]; columns: Run[]; cells: { r: string; c: string; input: { value?: unknown } }[] }[] }).sheets;
  type Run = { base: string; first: number; count: number };
  const at = (runs: Run[], id: string): number => runs.flatMap(({ base, first, count }) => Array.from({ length: count }, (_, k) => `${base}.${first + k}`)).indexOf(id);
  return Object.fromEntries(sheet!.cells.map(({ r, c, input }) => [a1(at(sheet!.rows, r), at(sheet!.columns, c)), 'value' in input ? input.value : 'formula'] as const).sort(([a], [b]) => (a < b ? -1 : 1)));
}

/** The cells of a folder's workbook, its log read from the first edit. */
function cellsIn(root: string): Record<string, unknown> {
  const { edits, damaged } = readEdits(join(root, SHEET_DIR));
  assert.equal(damaged, null);
  const session = engineOf(sheetsEngine()).session();
  try {
    for (const { ops } of edits) assert.equal(session.answer({ kind: 'apply', ops }).kind, 'applied');
    return cellsOf(session.answer({ kind: 'readWorkbook' }));
  } finally {
    session.free();
  }
}

const filesOf = (root: string): StoreFileMap =>
  Object.fromEntries(
    readdirSync(join(root, SHEET_DIR), { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => `${SHEET_DIR}/${join(entry.parentPath, entry.name).slice(join(root, SHEET_DIR).length + 1).replaceAll('\\', '/')}`)
      .filter((path) => linkSynced(path) && !isOwnFile(path))
      .sort()
      .map((path) => [path, readFileSync(join(root, path)).toString('base64')]),
  );
const encode = (text: string): string => Buffer.from(text).toString('base64');
const etag = (content: string | undefined): string | null => (content === undefined ? null : createHash('sha256').update(Buffer.from(content, 'base64')).digest('hex'));
/** What turns `from` into `to`. */
const writesFrom = (from: StoreFileMap, to: StoreFileMap): StoreWrite[] =>
  [...new Set([...Object.keys(from), ...Object.keys(to)])].filter((path) => from[path] !== to[path]).map((path) => ({ path, if_match: etag(from[path]), content: to[path] ?? null }));
const by = { id: 'owner', name: 'Ada' };
type Answer = Record<string, unknown>;
const apply = (root: string, request: Partial<StoreApplyRequest>, sheet?: SheetStore): Promise<Answer> => runStoreAction(STORE_ACTIONS.apply, { store: 'workbook', root, sheet, log: () => {} }, { by, ...request });
const join3 = async (answers: ConflictAnswer[] = []): Promise<StoreMergeResult> =>
  (await runStoreAction(STORE_ACTIONS.merge, { store: 'workbook', root: home.root }, { base, mine: filesOf(home.root), site: filesOf(site.root), answers })) as unknown as StoreMergeResult;
const put = async (store: SheetStore, joined: StoreMergeResult, more: Partial<StoreApplyRequest> = {}): Promise<Answer> => {
  const files = writesFrom(filesOf(store.root), joined.files);
  return files.length ? apply(store.root, { files, ...more }, store) : { applied: true, files };
};
const toSite = (joined: StoreMergeResult): Promise<Answer> => put(site, joined);
const toHome = (joined: StoreMergeResult): Promise<Answer> => put(home, joined, { home: true });
const refusal = (root: string, request: Partial<StoreApplyRequest>, sheet?: SheetStore): Promise<unknown[]> =>
  apply(root, request, sheet).then(
    () => assert.fail('it was taken'),
    (error: HttpError) => [error.status, error.code],
  );
const write = (store: SheetStore, topLeft: string, ...rows: Json[][]): void => void store.agentUpdate({ kind: 'applyEdits', base: store.revision, edits: [{ kind: 'writeCells', sheet: 'Sheet1', topLeft, rows }] });

let site: SheetStore;
let home: SheetStore;
let base: StoreFileMap;

beforeEach(() => {
  const root = folder();
  site = storeIn(root);
  write(site, 'A1', ['Item', 'Cost'], ['Rent', 1200], ['Food', 300], ['Total', '=SUM(B2:B3)']);
  const copy = folder();
  cpSync(join(root, SHEET_DIR), join(copy, SHEET_DIR), { recursive: true });
  home = storeIn(copy);
  base = filesOf(root);
});

const BUDGET = { A1: 'Item', A2: 'Rent', A3: 'Food', A4: 'Total', B1: 'Cost', B2: 1200, B3: 300, B4: 'formula' };

test('the site takes the joined workbook: its open page hears each edit and writes on, and both folders end the same', async () => {
  const [there, here] = [new Page(site), new Page(home)];
  write(home, 'A6', ['Written at home']);
  write(site, 'A7', ['Written on the site']);
  // A page that lost its connection writes on the revision it has, on either side.
  for (const page of [there, here]) page.isOffline = true;
  there.type(2, 1, '310');
  here.type(1, 1, '1300');
  const joined = await join3();
  assert.deepEqual(joined.conflicts, []);
  for (const page of [there, here]) page.frames.length = 0;

  const writes = writesFrom(filesOf(site.root), joined.files);
  assert.deepEqual(await apply(site.root, { files: writes }, site), { applied: true, files: writes.map(({ path, content }) => ({ path, etag: etag(content ?? undefined) })) });
  assert.deepEqual(there.frames.map((frame) => frame.phase), ['edit']);
  assert.equal((await toHome(joined)).applied, true);
  assert.deepEqual(filesOf(home.root), joined.files);
  assert.deepEqual(filesOf(site.root), joined.files);
  // The site's edits come before its own, so a page here starts over.
  assert.deepEqual(here.frames.map((frame) => frame.phase), ['snapshot', 'clock']);

  for (const page of [there, here]) page.online();
  assert.deepEqual([there.answers, here.answers].map((answers) => answers.map((answer) => (answer as { kind: string }).kind)), [['saved'], ['saved']]);
  const both = { ...BUDGET, A6: 'Written at home', A7: 'Written on the site' };
  assert.deepEqual(there.cells, { ...both, B3: 310 });
  assert.deepEqual(here.cells, { ...both, B2: 1300 });
  base = joined.files;
  const again = await join3();
  await toSite(again);
  await toHome(again);
  for (const page of [there, here]) assert.deepEqual(page.cells, { ...both, B2: 1300, B3: 310 });
  for (const { root } of [site, home]) assert.deepEqual(cellsIn(root), { ...both, B2: 1300, B3: 310 });
});

test('a home that wrote nothing gets the site’s edits one by one', async () => {
  const here = new Page(home);
  write(site, 'A6', ['On the site']);
  write(site, 'A7', ['And more']);
  const joined = await join3();
  here.frames.length = 0;
  await toHome(joined);
  assert.deepEqual(here.frames.map((frame) => frame.phase), ['edit', 'edit']);
  assert.deepEqual(here.cells, { ...BUDGET, A6: 'On the site', A7: 'And more' });
});

test('a cell written on both sides is as the person says, in both folders and on both pages', async () => {
  for (const [use, food] of [['site', 320], ['mine', 310]] as const) {
    write(home, 'B3', [310]);
    write(site, 'B3', [320]);
    const [there, here] = [new Page(site), new Page(home)];
    const asked = await join3();
    assert.deepEqual(asked.conflicts.map(({ label, offers }) => [label, offers]), [['Sheet1!B3', ['mine', 'site']]]);
    const joined = await join3(asked.conflicts.map(({ path }) => ({ path, use })));
    assert.deepEqual(joined.conflicts, []);
    await toSite(joined);
    await toHome(joined);
    assert.deepEqual(filesOf(home.root), filesOf(site.root));
    for (const page of [there, here]) assert.equal(page.cells.B3, food);
    base = joined.files;
    write(home, 'B3', [300]);
    const back = await join3();
    await toSite(back);
    await toHome(back);
    base = back.files;
  }
});

test('the answer lost on its way: the next sync finds the edits there, with or without another one made here', async () => {
  for (const isMore of [false, true]) {
    const row = isMore ? 8 : 6;
    write(home, `A${row}`, ['Once']);
    write(site, `B${row}`, ['There']);
    const joined = await join3();
    await toSite(joined);
    // Nothing came back: what is known of the last sync, and the folder here, are as they were.
    if (isMore) write(home, `A${row + 1}`, ['Written since']);
    const again = await join3();
    assert.deepEqual(again.conflicts, []);
    if (!isMore) assert.deepEqual(again.files, joined.files);
    assert.equal(writesFrom(filesOf(site.root), again.files).length, Number(isMore));
    await toSite(again);
    await toHome(again);
    assert.deepEqual(filesOf(home.root), filesOf(site.root));
    const { edits } = readEdits(join(site.root, SHEET_DIR));
    assert.equal(edits.filter(({ ops }) => JSON.stringify(ops).includes('"Once"')).length, isMore ? 2 : 1);
    base = again.files;
  }
  assert.deepEqual(cellsIn(home.root), { ...BUDGET, A6: 'Once', B6: 'There', A8: 'Once', B8: 'There', A9: 'Written since' });
});

test('a write cut off is made up for by the next sync', async () => {
  home.setTitle('Budget 2027');
  write(home, 'A6', ['At home']);
  write(site, 'A7', ['On the site']);
  const joined = await join3();
  const lines = Buffer.from(joined.files[LOG]!, 'base64').toString('utf8').split('\n');

  // The site stopped before the log: the other files are there, and a file half written under another name.
  writeFileSync(join(site.root, SHEET_DIR, 'sheet.json'), Buffer.from(joined.files[`${SHEET_DIR}/sheet.json`]!, 'base64'));
  writeFileSync(join(site.root, SHEET_DIR, `${EDITS_FILE}.0123456789abcdef.tmp`), lines[0]!);
  const second = await join3();
  assert.deepEqual([second.conflicts, second.files], [[], joined.files]);

  // Another writer stopped within a line of the log: what a sync sends for the log it saw is refused, then taken.
  appendFileSync(join(site.root, LOG), '{"revision":');
  const third = await join3();
  assert.deepEqual([third.conflicts, third.files], [[], joined.files]);
  const refused = await toSite(third);
  assert.deepEqual((refused.refused as { path: string }[]).map(({ path }) => path), [LOG]);
  assert.equal((await toSite(await join3())).applied, true);

  // This computer stopped before its log as well.
  writeFileSync(join(home.root, SHEET_DIR, 'sheet.json'), Buffer.from(joined.files[`${SHEET_DIR}/sheet.json`]!, 'base64'));
  await toHome(await join3());
  assert.deepEqual(filesOf(home.root), joined.files);
  assert.equal(site.title, 'Budget 2027');
  rmSync(join(site.root, SHEET_DIR, `${EDITS_FILE}.0123456789abcdef.tmp`));
  assert.deepEqual(filesOf(site.root), joined.files);
});

test('a file that cannot be written keeps the log and the pages as they were', async () => {
  const [there, here] = [new Page(site), new Page(home)];
  home.widgets.create(STOCK_CHART_PROGRAMS.bar);
  site.widgets.create(STOCK_CHART_PROGRAMS.line);
  write(home, 'A6', ['At home']);
  write(site, 'A7', ['On the site']);
  const joined = await join3();
  for (const [store, page, isHome] of [[site, there, false], [home, here, true]] as const) {
    const widgets = join(store.root, SHEET_DIR, 'widgets');
    const kept = join(store.root, 'widgets');
    renameSync(widgets, kept);
    writeFileSync(widgets, 'no folder');
    const [log, revision, cells] = [filesOf(store.root)[LOG], store.revision, page.cells];
    const files = writesFrom(filesOf(store.root), joined.files).filter(({ path }) => path === LOG || (path.startsWith(`${SHEET_DIR}/widgets/`) && !existsSync(join(kept, path.split('/')[2]!))));
    assert.equal(files.length, 2);
    page.frames.length = 0;
    await assert.rejects(apply(store.root, { files, ...(isHome ? { home: true as const } : {}) }, store));
    assert.deepEqual([filesOf(store.root)[LOG], store.revision, page.cells, page.frames], [log, revision, cells, []]);
    rmSync(widgets);
    renameSync(kept, widgets);
    await put(store, joined, isHome ? { home: true } : {});
    assert.deepEqual([filesOf(store.root), page.cells], [joined.files, { ...BUDGET, A6: 'At home', A7: 'On the site' }]);
  }
});

test('a file that changed since is refused, and then nothing is written', async () => {
  write(home, 'A6', ['At home']);
  home.setTitle('Another');
  const joined = await join3();
  const writes = writesFrom(filesOf(site.root), joined.files);
  assert.equal(writes.length, 2);
  write(site, 'A7', ['Meanwhile']);
  const now = filesOf(site.root);
  const revision = site.revision;
  assert.deepEqual(await apply(site.root, { files: writes }, site), { refused: [{ path: LOG, etag: etag(now[LOG]) }] });
  assert.deepEqual([filesOf(site.root), site.revision, site.title], [now, revision, 'Budget']);
});

test('a result that is no workbook and a path outside are refused, and nothing is written', async () => {
  const there = new Page(site);
  const now = filesOf(site.root);
  const { edits } = readEdits(join(site.root, SHEET_DIR));
  const log = (all: Partial<StoredEdit>[]): string => encode(all.map((edit) => `${JSON.stringify(edit)}\n`).join(''));
  const next = { ...edits[1]!, revision: 3, base: 2, opId: 'next' };
  const good = { ...next, ops: [{ kind: 'setCells', ...{ sheetId: cellAt(site, 5, 0).sheetId }, cells: [{ ...cellAt(site, 5, 0).cell, input: { kind: 'text', value: 'Good' } }] }] as Json[] };
  const bad = { ...next, revision: 4, base: 3, ops: [{ kind: 'renameSheet', sheetId: 'sht_zzzzzzzz.9', name: 'Gone' }] as Json[] };
  const withLog = (content: string | null) => ({ files: [{ path: `${SHEET_DIR}/version-names.json`, if_match: null, content: encode('{"1":"First"}\n') }, { path: LOG, if_match: etag(now[LOG]), content }] });
  there.frames.length = 0;
  for (const [what, content] of Object.entries({
    'an edit the engine refuses, after one it takes': log([...edits, good, bad]),
    'an edit of a later format': log([...edits, { ...good, v: 9999 }]),
    'a line that is no edit': log([...edits, good, { ...good, revision: 9 }]),
    'a last line cut short': Buffer.from(`${Buffer.from(log(edits), 'base64').toString('utf8')}${JSON.stringify(good)}`).toString('base64'),
    'fewer edits': log(edits.slice(0, 1)),
    'another edit where one was': log([edits[0]!, { ...good, revision: 2, base: 1 }, good]),
    'no log': null,
  }))
    assert.deepEqual(await refusal(site.root, withLog(content), site), [422, 'invalid_store'], what);
  assert.deepEqual(await refusal(home.root, { ...withLog(log([...edits, good, bad])), home: true }, home), [422, 'invalid_store']);
  const meta = `${SHEET_DIR}/sheet.json`;
  for (const content of [null, encode('{}\n'), encode('no')]) assert.deepEqual(await refusal(site.root, { files: [{ path: meta, if_match: etag(now[meta]), content }] }, site), [422, 'invalid_store']);
  for (const path of ['sheet/../x.json', 'doc/doc.json', `sheet/${WRITE_LOCK_FILE}`, 'sheet//a', 'sheet', '/sheet/a'])
    assert.deepEqual(await refusal(site.root, { files: [{ path, if_match: null, content: '' }] }, site), [400, 'invalid_argument'], path);
  assert.deepEqual([filesOf(site.root), filesOf(home.root), site.revision, there.frames], [now, now, 2, []]);

  // The store is where it was: it takes the next edit, and the page hears it.
  write(site, 'A6', ['Next']);
  assert.deepEqual([site.revision, there.cells], [3, { ...BUDGET, A6: 'Next' }]);
});

test('a workbook that is not open is opened for the call alone, and a folder without one gets none', async () => {
  write(home, 'A6', ['At home']);
  write(site, 'A7', ['On the site']);
  const joined = await join3();
  for (const [store, isHome] of [[site, false], [home, true]] as const) {
    assert.equal((await apply(store.root, { files: writesFrom(filesOf(store.root), joined.files), ...(isHome ? { home: true as const } : {}) })).applied, true);
    assert.deepEqual(filesOf(store.root), joined.files);
    assert.equal(existsSync(join(store.root, SHEET_DIR, WRITE_LOCK_FILE)), false);
    // A server that has it open finds it as another process's work.
    assert.deepEqual(new Page(store).cells, { ...BUDGET, A6: 'At home', A7: 'On the site' });
  }
  const empty = folder();
  assert.deepEqual(await refusal(empty, { files: [{ path: LOG, if_match: null, content: '' }] }), [404, 'not_a_sheet']);
  assert.equal(existsSync(join(empty, SHEET_DIR)), false);
});

test('a chart’s new code, a refresh without records and the title are told with the edits', async () => {
  const widget = home.widgets.create(STOCK_CHART_PROGRAMS.bar);
  appendFileSync(join(home.root, SHEET_DIR, 'refreshes.jsonl'), `${JSON.stringify({ sheetId: 'sht_a.1', callDigest: 'd1', why: 'toolError', at: '2026-01-02T00:00:00.000Z' })}\n`);
  appendFileSync(join(site.root, SHEET_DIR, 'refreshes.jsonl'), `${JSON.stringify({ sheetId: 'sht_a.1', callDigest: 'd1', why: 'notAllowed', at: '2026-01-03T00:00:00.000Z' })}\n`);
  site.rescan();
  home.setTitle('Plan');
  write(home, 'A6', ['At home']);
  const there = new Page(site);
  const joined = await join3();
  there.frames.length = 0;
  await toSite(joined);
  await toHome(joined);
  site.rescan();
  assert.deepEqual(there.frames.map((frame) => (frame.phase === 'widget' ? [frame.id, frame.pub] : frame.phase === 'tableRefresh' ? [(frame.outcome as { why: string }).why] : frame.phase)), [[widget.id, 1], 'edit', ['toolError']]);
  assert.equal(site.title, 'Plan');
  assert.deepEqual(site.widgets.get(widget.id), widget);
  assert.deepEqual(filesOf(home.root), filesOf(site.root));
});

test('a log that cannot be read to its end is replaced by the other side’s, once a person says so', async () => {
  write(home, 'A6', ['At home']);
  write(site, 'A7', ['On the site']);
  const log = join(site.root, LOG);
  truncateSync(log, readFileSync(log, 'utf8').indexOf('\n') + 1);
  appendFileSync(log, 'not an edit\n');
  site.rescan();
  const there = new Page(site);
  const asked = await join3();
  assert.deepEqual(asked.conflicts.map(({ path }) => path), [LOG]);
  const joined = await join3([{ path: LOG, use: 'mine' }]);
  assert.equal((await toSite(joined)).applied, true);
  assert.deepEqual(filesOf(site.root), filesOf(home.root));
  assert.deepEqual(there.cells, { ...BUDGET, A6: 'At home' });
  write(site, 'A8', ['It takes edits again']);
  assert.equal(readEdits(join(site.root, SHEET_DIR)).damaged, null);
});

test('syncs one after another, some cut off, with pages open on both sides that write all the while', async () => {
  let state = 7;
  const pick = (count: number): number => (state = (state * 48271) % 0x7fffffff) % count;
  const pages = [new Page(home), new Page(site)];
  for (let round = 0; round < 12; round++) {
    for (const [side, store] of [home, site].entries()) {
      for (let k = pick(4); k > 0; k--) {
        const isLines = pick(4) === 0;
        if (isLines) store.agentUpdate({ kind: 'applyEdits', base: store.revision, edits: [{ kind: 'insertRows', sheet: 'Sheet1', besideRow: 5 + pick(6), side: 'below', count: 1 + pick(2) }] });
        else if (pick(2)) write(store, `${'CD'[side]}${1 + pick(12)}`, [`${round}.${k}`]);
        else pages[side]!.type(5 + pick(10), side, `${round}.${k} typed`);
      }
    }
    if (pick(2)) pages[pick(2)]!.isOffline = true;
    const joined = await join3();
    assert.deepEqual(joined.conflicts, []);
    await toSite(joined);
    if (pick(3) === 0) continue;
    await toHome(joined);
    assert.deepEqual(filesOf(home.root), filesOf(site.root));
    base = joined.files;
    for (const page of pages) if (page.isOffline) page.online();
  }
  for (const page of pages) page.online();
  const joined = await join3();
  await toSite(joined);
  await toHome(joined);
  assert.deepEqual(filesOf(home.root), filesOf(site.root));
  for (const page of pages) assert.deepEqual(page.cells, cellsIn(site.root));
});
