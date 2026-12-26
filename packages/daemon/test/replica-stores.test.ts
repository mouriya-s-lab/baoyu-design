/**
 * Docs and Sheets as local copies: both sides' changes are joined and written by what writes them on each side, here the
 * real one run in this process. A type server of its own is in `replica-type-server.test.ts`.
 */

import { tempDir, until } from './helpers.ts';
import assert from 'node:assert/strict';
import { existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { after, afterEach, before, test } from 'node:test';
import { ownStorePath, serverWrittenPath, type ReplicaConflict } from '@openartifactsai/protocol';
import { TypeRegistry } from '../src/types.ts';
import { FakeHost } from './fake-host.ts';
import { Computer, type ComputerOptions } from './replica-rig.ts';
import { BUDGET, addParagraph, cells, drop, inSheet, newDoc, paragraphs, publishDoc, publishSheet, renameDoc, reword, sameStore, writeCells } from './store-kit.ts';

let host: FakeHost;
const open: Computer[] = [];

before(async () => {
  host = await new FakeHost().start();
  host.stores = true;
});
afterEach(() => {
  for (const pc of open.splice(0)) pc.close();
  host.onRequest = null;
  host.stores = true;
  host.setOffline(false);
  host.limits = { maxBodyBytes: 50 << 20, maxFileBytes: 20 << 20 };
});
after(() => host.close());

const computer = (options: ComputerOptions = {}): Computer => {
  const library = tempDir('oa-replica-library-');
  let copies = 0;
  const pc: Computer = new Computer(host, { pull: { types: new TypeRegistry(() => pc.settings, { installedDir: null }), workspace: () => null, place: () => join(library, `copy-${++copies}`) }, ...options });
  open.push(pc);
  pc.hub.start();
  return pc;
};
const rootOf = (pc: Computer, id: string): string => pc.record(id).root;

const doc = (pc: Computer): Promise<string> => publishDoc(pc);
const sheet = (pc: Computer): Promise<string> => publishSheet(pc);
const same = (pc: Computer, id: string): void => sameStore(pc, host, id);

test('a Doc and a Sheet are local copies when they are published, and each side’s changes reach the other', async () => {
  const pc = computer();
  for (const id of [await doc(pc), await sheet(pc)]) {
    assert.deepEqual([pc.status(id).mode, pc.status(id).localRefusal, pc.record(id).remote?.mode], ['local', null, 'local']);
    // What belongs to one copy alone was never compared: it is no change here.
    assert.equal(pc.status(id).changes, 0);
    same(pc, id);
  }
  const [aDoc, aSheet] = [await doc(pc), await sheet(pc)];
  host.writes.length = 0;
  pc.storeCalls.length = 0;
  await addParagraph(rootOf(pc, aDoc), 'Written here.');
  writeCells(rootOf(pc, aSheet), 'A4', [['Tea', 20]]);
  for (const id of [aDoc, aSheet]) {
    const { status, sent } = await pc.sync(id);
    assert.deepEqual([status.state, status.error], ['synced', null]);
    assert.ok(sent.length && sent.every((path) => serverWrittenPath(path) && !ownStorePath(path)), sent.join());
    same(pc, id);
  }
  // One side changed, so there was nothing to join; the site wrote them.
  assert.deepEqual(pc.storeCalls, []);
  assert.deepEqual(host.writes.filter(({ path }) => ownStorePath(path)), []);

  await host.onSite(aDoc, (root) => addParagraph(root, 'Written there.'));
  await host.onSite(aSheet, (root) => writeCells(root, 'A5', [['Milk', 5]]));
  for (const id of [aDoc, aSheet]) {
    const { status, received, sent } = await pc.sync(id);
    assert.deepEqual([status.state, sent], ['synced', []]);
    assert.ok(received.length);
    same(pc, id);
  }
  assert.deepEqual(pc.storeCalls, ['apply', 'apply']);
  assert.deepEqual(paragraphs(rootOf(pc, aDoc)), ['Plan', 'Hire two people.', 'Start in May.', 'Written here.', 'Written there.']);
  assert.deepEqual(cells(rootOf(pc, aSheet)), { ...BUDGET, A4: 'Tea', B4: 20, A5: 'Milk', B5: 5 });
});

test('both sides changed: joined, and the same on both; the person’s changes there are told, no version of the folder is made', async () => {
  const pc = computer();
  const [aDoc, aSheet] = [await doc(pc), await sheet(pc)];
  await addParagraph(rootOf(pc, aDoc), 'Written here.');
  await host.onSite(aDoc, (root) => addParagraph(root, 'Written there.'));
  writeCells(rootOf(pc, aSheet), 'A4', [['Tea', 20]]);
  await host.onSite(aSheet, (root) => writeCells(root, 'B2', [[1300]]));
  pc.storeCalls.length = 0;
  pc.versions.length = 0;
  for (const id of [aDoc, aSheet]) {
    const { status, merged } = await pc.sync(id);
    assert.deepEqual([status.state, status.error, status.conflicts], ['synced', null, []]);
    assert.ok(merged.length, id);
    same(pc, id);
  }
  assert.deepEqual(pc.storeCalls, ['merge', 'apply', 'merge', 'apply']);
  assert.deepEqual(paragraphs(rootOf(pc, aDoc)).slice(3).sort(), ['Written here.', 'Written there.']);
  assert.deepEqual(cells(rootOf(pc, aSheet)), { ...BUDGET, A4: 'Tea', B4: 20, B2: 1300 });
  // The doc and the workbook record what came themselves.
  assert.deepEqual(pc.versions, []);
  assert.deepEqual(Object.keys(pc.record(aSheet).userEdits ?? {}), ['sheet/edits.jsonl']);
  assert.ok(Object.keys(pc.record(aDoc).userEdits ?? {}).every((path) => path.startsWith('doc/tabs/') || path === 'doc/doc.json'), Object.keys(pc.record(aDoc).userEdits ?? {}).join());
});

test('what cannot be joined in a doc is asked in words, and every answer stands on both sides', async () => {
  const pc = computer();
  for (const use of ['mine', 'site'] as const) {
    const id = await doc(pc);
    await drop(rootOf(pc, id), 1);
    await renameDoc(rootOf(pc, id), 'Plan of here');
    await host.onSite(id, async (root) => {
      await reword(root, 'two', 'four');
      await renameDoc(root, 'Plan of there');
    });
    await addParagraph(rootOf(pc, id), 'More here.');
    const { status, sent } = await pc.sync(id);
    assert.deepEqual([status.state, sent, status.conflicts.map(({ kind, label, fields, offers }) => [kind, label, fields, offers])], ['conflict', [], [
      ['changed', 'Plan of here', ['name'], ['mine', 'site']],
      ['deleted-here', 'Hire four people.', undefined, ['site', 'mine']],
    ]]);
    const [name, words] = status.conflicts as [ReplicaConflict, ReplicaConflict];
    assert.equal(name.path, 'doc/doc.json#name');
    assert.match(words.path, /^doc\/tabs\/[^#]+\.json#./);
    assert.match(words.files.site!, /^_agent\/conflicts\/doc\/tabs\/[^#]+\.json\/site$/);
    // Nothing was sent or written, and the words of each side can be compared.
    assert.deepEqual(paragraphs(rootOf(pc, id)), ['Plan', 'Start in May.', 'More here.']);
    const texts = (path: string): unknown[] => (['base', 'local', 'site'] as const).map((side) => pc.copies.version(id, path, side)?.text);
    assert.deepEqual([texts(name.path), texts(words.path)], [['Plan', 'Plan of here', 'Plan of there'], ['Hire two people.', '', 'Hire four people.']]);
    assert.match(pc.messages().at(-1)!, /doc\/doc\.json#name \("Plan of here"\)[^]*the type's own actions[^]*"all"/);
    // Writing on elsewhere in the same tab leaves the answer as good as it was, on either side.
    await addParagraph(rootOf(pc, id), 'And more.');
    await host.onSite(id, (root) => reword(root, 'May', 'June'));
    const done = await pc.sync(id, { answers: [{ path: words.path, use }, { path: name.path, use }] });
    assert.deepEqual([done.status.state, done.status.conflicts], ['synced', []]);
    assert.deepEqual(paragraphs(rootOf(pc, id)), ['Plan', ...(use === 'site' ? ['Hire four people.'] : []), 'Start in June.', 'More here.', 'And more.']);
    const called = use === 'site' ? 'Plan of there' : 'Plan of here';
    assert.deepEqual([pc.record(id).title, host.artifacts.get(id)!.title], [called, called]);
    same(pc, id);
    assert.equal(existsSync(join(rootOf(pc, id), '_agent', 'conflicts')), false);
  }
});

test('an answer to words that changed since is asked for again', async () => {
  const pc = computer();
  const id = await doc(pc);
  await drop(rootOf(pc, id), 1);
  await host.onSite(id, (root) => reword(root, 'two', 'four'));
  const [conflict] = (await pc.sync(id)).status.conflicts;
  await host.onSite(id, (root) => reword(root, 'four', 'five'));
  const again = await pc.sync(id, { answers: [{ path: conflict!.path, use: 'mine' }] });
  assert.equal(again.status.state, 'conflict');
  assert.equal(pc.copies.version(id, conflict!.path, 'site')?.text, 'Hire five people.');
  assert.equal((await pc.sync(id, { answers: [{ path: conflict!.path, use: 'mine' }] })).status.state, 'synced');
  assert.deepEqual(paragraphs(rootOf(pc, id)), ['Plan', 'Start in May.']);
  same(pc, id);
});

const grid = (rows: number, columns: number, value: (row: number, column: number) => number): number[][] => Array.from({ length: rows }, (_, row) => Array.from({ length: columns }, (__, column) => value(row, column)));

test('a formula and a sheet’s name are said as each side has them, over a restart too', async () => {
  const pc = computer();
  const id = await sheet(pc);
  const rename = (root: string, name: string): void => inSheet(root, (store) => void store.agentUpdate({ kind: 'applyEdits', base: store.revision, edits: [{ kind: 'renameSheet', sheet: 'Sheet1', name }] }));
  writeCells(rootOf(pc, id), 'B4', [['=SUM(B2:B3)']]);
  rename(rootOf(pc, id), 'Costs');
  await host.onSite(id, (root) => {
    // A row more above it there: its formula reads other rows than the same one here.
    inSheet(root, (store) => void store.agentUpdate({ kind: 'applyEdits', base: store.revision, edits: [{ kind: 'insertRows', sheet: 'Sheet1', besideRow: 1, side: 'below', count: 1 }] }));
    writeCells(root, 'B5', [['=B3*12']]);
    rename(root, 'Yearly');
  });
  const { status } = await pc.sync(id);
  assert.equal(status.state, 'conflict');
  assert.ok(status.conflicts.every((conflict) => !('words' in conflict)));
  pc.restart();
  const said = Object.fromEntries(pc.status(id).conflicts.map(({ path, fields }) => [fields!.join(), (['base', 'local', 'site'] as const).map((side) => pc.copies.version(id, path, side)?.text)]));
  assert.deepEqual(said, { value: ['', '=SUM(B2:B3)', '=B3*12'], name: ['Sheet1', 'Costs', 'Yearly'] });
});

test('a pasted range that both sides wrote is a few conflicts to look at, answered by range, by file or all at once', async () => {
  const pc = computer();
  const make = async (): Promise<{ id: string; conflicts: ReplicaConflict[] }> => {
    const id = await sheet(pc);
    writeCells(rootOf(pc, id), 'D2', grid(60, 5, (row, column) => row * 10 + column));
    writeCells(rootOf(pc, id), 'A2', [['House']]);
    await host.onSite(id, (root) => {
      writeCells(root, 'D2', grid(60, 5, (row, column) => 1000 + row * 10 + column));
      writeCells(root, 'A2', [['Flat']]);
    });
    const { status } = await pc.sync(id);
    assert.equal(status.state, 'conflict');
    return { id, conflicts: status.conflicts };
  };
  const { id, conflicts } = await make();
  assert.deepEqual(conflicts.map((conflict) => conflict.label).sort(), ['Sheet1!A2', 'Sheet1!D2:H61']);
  const range = conflicts.find((conflict) => conflict.label === 'Sheet1!D2:H61')!;
  const one = conflicts.find((conflict) => conflict !== range)!;
  assert.match(pc.copies.version(id, range.path, 'local')!.text!, /^D2: 0\nE2: 1\n/);
  assert.match(pc.copies.version(id, range.path, 'site')!.text!, /^D2: 1000\n[^]*\nH61: 1594$/);
  assert.ok(pc.messages().at(-1)!.length < 2_000);
  // The range is answered first, the other one stays.
  const left = await pc.sync(id, { answers: [{ path: range.path, use: 'site' }] });
  assert.deepEqual([left.status.state, left.status.conflicts.map((conflict) => conflict.path)], ['conflict', [one.path]]);
  assert.equal((await pc.sync(id, { answers: [{ path: one.path, use: 'mine' }] })).status.state, 'synced');
  const now = cells(rootOf(pc, id));
  assert.deepEqual([now.A2, now.D2, now.H61], ['House', 1000, 1594]);
  same(pc, id);

  // All with one choice, but for one that has its own.
  const all = await make();
  const its = all.conflicts.find((conflict) => conflict.label === 'Sheet1!A2')!;
  assert.equal((await pc.sync(all.id, { answers: [{ path: 'all', use: 'mine' }, { path: its.path, use: 'site' }] })).status.state, 'synced');
  assert.deepEqual([cells(rootOf(pc, all.id)).A2, cells(rootOf(pc, all.id)).D2], ['Flat', 0]);
  const byFile = await make();
  assert.equal((await pc.sync(byFile.id, { answers: [{ path: 'sheet/edits.jsonl', use: 'site' }] })).status.state, 'synced');
  assert.deepEqual([cells(rootOf(pc, byFile.id)).A2, cells(rootOf(pc, byFile.id)).D2], ['Flat', 1000]);
  await assert.rejects(pc.sync(byFile.id, { answers: [{ path: 'all', use: 'mine' }] }), { code: 'invalid_argument' });
});

test('what both sides last had is lost: a doc’s tabs that differ are asked about whole, a workbook’s log still tells', async () => {
  const pc = computer();
  const lose = (id: string): void => rmSync(join(pc.kept(id), 'base'), { recursive: true });
  for (const use of ['mine', 'site'] as const) {
    const id = await doc(pc);
    await reword(rootOf(pc, id), 'two', 'three');
    await host.onSite(id, (root) => reword(root, 'May', 'June'));
    lose(id);
    const { status, sent, received } = await pc.sync(id);
    assert.deepEqual([status.state, sent, received], ['conflict', [], []], JSON.stringify(status.error));
    assert.ok(status.conflicts.some(({ path }) => /^doc\/tabs\/[^#]+$/.test(path)), JSON.stringify(status.conflicts));
    const done = await pc.sync(id, { answers: [{ path: 'all', use }] });
    assert.deepEqual([done.status.state, done.status.error], ['synced', null]);
    assert.deepEqual(paragraphs(rootOf(pc, id)), use === 'mine' ? ['Plan', 'Hire three people.', 'Start in May.'] : ['Plan', 'Hire two people.', 'Start in June.']);
    same(pc, id);
  }
  const id = await sheet(pc);
  writeCells(rootOf(pc, id), 'B2', [[1]]);
  await host.onSite(id, (root) => writeCells(root, 'B3', [[2]]));
  lose(id);
  assert.deepEqual([(await pc.sync(id)).status.state, cells(rootOf(pc, id))], ['synced', { ...BUDGET, B2: 1, B3: 2 }]);
  same(pc, id);
});

test('the site takes no doc or workbook: why, in words, and it waits for a change here or there', async () => {
  const pc = computer({ times: { retry: [20, 3_600_000], quiet: 30 } });
  const id = await sheet(pc);
  const before = cells(rootOf(pc, id));
  writeCells(rootOf(pc, id), 'A9', [['Wide']]);
  const answers: Array<[number, string, RegExp]> = [
    [422, 'invalid_store', /^\S+ did not take the workbook, as it would not be whole there: Row 7 has no sheet\. Nothing was sent/],
    [423, 'locked', /^The workbook is locked, so \S+ takes no changes to it\. Unlock it there or here, then sync again\./],
    [413, 'too_large', /^The workbook is larger than \S+ takes\./],
  ];
  for (const [status, code, words] of answers) {
    host.refuseFiles = { status, code, message: 'Row 7 has no sheet.' };
    const done = await pc.sync(id);
    assert.deepEqual([done.status.state, done.status.error?.code], ['failed', code === 'too_large' ? 'too_large' : 'refused']);
    assert.match(done.status.error!.message, words);
    host.requests.length = 0;
    // The first wait is 20 ms for anything else.
    await new Promise((resolve) => setTimeout(resolve, 120));
    assert.equal(host.requests.length, 0, code);
  }
  assert.deepEqual(cells(rootOf(pc, id)), { ...before, A9: 'Wide' });
  host.refuseFiles = null;
  // A change here is what may mend it.
  writeCells(rootOf(pc, id), 'A9', [['Slim']]);
  pc.copies.edited(id, ['sheet/edits.jsonl']);
  await until(() => pc.status(id).state === 'synced');
  same(pc, id);
});

test('the site stops taking Docs and Sheets: the copy stays with its changes and says why, and goes on once it does again', async () => {
  const pc = computer();
  const id = await doc(pc);
  await addParagraph(rootOf(pc, id), 'Written here.');
  host.stores = false;
  pc.restart();
  // It said before that it takes them: the request it refuses is what tells.
  const told = await pc.sync(id);
  assert.deepEqual([told.status.mode, told.status.state, told.status.changes > 0], ['local', 'failed', true]);
  assert.match(told.status.error!.message, /^\S+ does not take Docs and Sheets that are edited on a computer: it needs an update\. The copy stays here with your changes/);
  assert.equal(paragraphs(rootOf(pc, id)).at(-1), 'Written here.');
  // Neither becomes the other by itself, and nothing new there is taken over what is here.
  await host.onSite(id, (root) => addParagraph(root, 'Written there.'));
  assert.equal((await pc.sync(id)).status.state, 'failed');
  assert.equal(paragraphs(rootOf(pc, id)).at(-1), 'Written here.');
  host.stores = true;
  pc.restart();
  pc.hub.forgetHello('dev');
  assert.equal((await pc.sync(id)).status.state, 'synced');
  assert.deepEqual(paragraphs(rootOf(pc, id)).slice(3).sort(), ['Written here.', 'Written there.']);
  same(pc, id);
});

test('a site that is updated: its Docs stay live until the person wants one here', async () => {
  const pc = computer();
  host.stores = false;
  const id = await (async () => {
    const record = pc.create('Plan', {}, 'docs');
    newDoc(record.root, 'Plan', '# Plan\n\nHire two people.');
    await pc.hub.publish(record, 'dev');
    return record.id;
  })();
  assert.deepEqual([pc.status(id).mode, pc.status(id).localRefusal], ['live', 'site']);
  await assert.rejects(pc.copies.setMode(id, 'local'), (error: Error) => /stays live: \S+ needs an update before Docs and Sheets can be edited on this computer\.$/.test(error.message));
  host.stores = true;
  await pc.hub.hello('dev', 0);
  assert.deepEqual([pc.status(id).mode, pc.status(id).localRefusal], ['live', null]);
  assert.equal((await pc.copies.setMode(id, 'local')).mode, 'local');
  await addParagraph(rootOf(pc, id), 'Written here.');
  await host.onSite(id, (root) => addParagraph(root, 'Written there.'));
  assert.equal((await pc.sync(id)).status.state, 'synced');
  same(pc, id);
});

test('live and back: what changed on either side meanwhile is there, and nothing is asked twice', async () => {
  const pc = computer();
  for (const make of [doc, sheet]) {
    const id = await make(pc);
    const add = (root: string, text: string): Promise<void> | void => (make === doc ? addParagraph(root, text) : writeCells(root, text === 'One' ? 'A6' : text === 'Two' ? 'A7' : 'A8', [[text]]));
    await add(rootOf(pc, id), 'One');
    assert.equal((await pc.copies.setMode(id, 'live')).mode, 'live');
    same(pc, id);
    await host.onSite(id, (root) => add(root, 'Two'));
    assert.equal((await pc.copies.setMode(id, 'local')).mode, 'local');
    await add(rootOf(pc, id), 'Three');
    assert.deepEqual((await pc.sync(id)).status.conflicts, []);
    same(pc, id);
    const now = make === doc ? paragraphs(rootOf(pc, id)) : Object.values(cells(rootOf(pc, id)));
    for (const text of ['One', 'Two', 'Three']) assert.equal(now.filter((one) => one === text).length, 1, text);
  }
});

test('a copy on a second computer, and what the two write meets on the site', async () => {
  const one = computer();
  const [aDoc, aSheet] = [await doc(one), await sheet(one)];
  const two = computer();
  for (const id of [aDoc, aSheet]) {
    two.here();
    assert.deepEqual(await two.copies.pull(`${host.url}/a/${id}`), { id, created: true });
    assert.deepEqual([two.status(id).mode, two.status(id).state, two.status(id).changes], ['local', 'synced', 0]);
  }
  await addParagraph(rootOf(one, aDoc), 'From one.');
  await addParagraph(rootOf(two, aDoc), 'From two.');
  writeCells(rootOf(one, aSheet), 'A6', [['One']]);
  writeCells(rootOf(two, aSheet), 'B6', [['Two']]);
  inSheet(rootOf(two, aSheet), (store) => assert.ok(store.revision > 0));
  for (const pc of [one, two, one]) for (const id of [aDoc, aSheet]) assert.deepEqual([(await pc.sync(id)).status.state, pc.status(id).error], ['synced', null]);
  for (const pc of [one, two]) {
    assert.deepEqual(paragraphs(rootOf(pc, aDoc)).slice(3).sort(), ['From one.', 'From two.']);
    assert.deepEqual([cells(rootOf(pc, aSheet)).A6, cells(rootOf(pc, aSheet)).B6], ['One', 'Two']);
    for (const id of [aDoc, aSheet]) same(pc, id);
  }
});

test('written here between the join and its way home: joined again, nothing lost', async () => {
  const pc = computer();
  for (const make of [doc, sheet]) {
    const id = await make(pc);
    const add = (root: string, text: string, row: number): Promise<void> | void => (make === doc ? addParagraph(root, text) : writeCells(root, `A${row}`, [[text]]));
    await add(rootOf(pc, id), 'Here', 6);
    await host.onSite(id, (root) => add(root, 'There', 7));
    let late = 0;
    pc.onStep = async (name) => {
      if (name === 'coming' && !late++) await add(rootOf(pc, id), 'Late', 8);
    };
    const { status } = await pc.sync(id);
    pc.onStep = null;
    assert.deepEqual([status.state, status.conflicts, late > 0], ['synced', [], true]);
    same(pc, id);
    const now = make === doc ? paragraphs(rootOf(pc, id)) : Object.values(cells(rootOf(pc, id)));
    for (const text of ['Here', 'There', 'Late']) assert.equal(now.filter((one) => one === text).length, 1, text);
  }
});
