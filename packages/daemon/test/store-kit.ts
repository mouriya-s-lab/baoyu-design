/**
 * Docs and Sheets for the tests of local copies: made and edited through what writes them (`packages/type-server`), in
 * the folder of a computer or, with `FakeHost.onSite`, of the site.
 */

import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { blockText, docFromDisk, type DocState } from '@openartifactsai/docs-core';
import { ownStorePath, serverWrittenPath } from '@openartifactsai/protocol';
import { a1, engineOf, type Json, type JsonObject } from '@openartifactsai/sheets-core';
import { sheetsEngine } from '@openartifactsai/wasm-sheets/node';
import { runDocAction } from '../../type-server/src/docs/actions.ts';
import { birth } from '../../type-server/src/docs/calls.ts';
import { docDirOf } from '../../type-server/src/docs/store.ts';
import { readEdits, SHEET_DIR, SheetStore } from '../../type-server/src/sheets/store.ts';
import type { FakeHost } from './fake-host.ts';
import type { Computer } from './replica-rig.ts';

const owner = { id: 'owner', name: 'Ada' };

export const newDoc = (root: string, name: string, markdown: string): void => assert.equal(birth(docDirOf(root), { name, doc: { markdown } }, owner).status, 200);

const json = (root: string, path: string): JsonObject => JSON.parse(readFileSync(join(root, 'doc', path), 'utf8')) as JsonObject;
export const firstTab = (root: string): string => Object.keys(json(root, 'doc.json').tabs as JsonObject)[0]!;
const tabOf = (root: string): DocState => docFromDisk(json(root, `tabs/${firstTab(root)}.json`) as unknown as Parameters<typeof docFromDisk>[0]);

/** The names of its tabs. */
export const tabsOf = (root: string): string[] => Object.values(json(root, 'doc.json').tabs as Record<string, { name: string }>).map((tab) => tab.name);
/** The words of each block of the first tab. */
export const paragraphs = (root: string): string[] => tabOf(root).blocks.map(blockText);

async function ops(root: string, list: JsonObject[]): Promise<void> {
  const { status, body } = await runDocAction('update', { call: { ref: { object: 'node', id: firstTab(root) }, payload: { ops: list } } } as never, { root, owner });
  assert.deepEqual([status, (body as { ok?: boolean }).ok], [200, true], JSON.stringify(body));
}
const markdown = (content: string): JsonObject => ({ as: 'markdown', from: { kind: 'inline', content } });
export const addParagraph = (root: string, text: string): Promise<void> => ops(root, [{ op: 'insert', target: { kind: 'root' }, side: 'end', with: markdown(text) }]);
/** Puts `to` in the place of the words `from`. */
export const reword = (root: string, from: string, to: string): Promise<void> => ops(root, [{ op: 'replace', target: { kind: 'find', text: from }, source: { text: to } }]);

export const drop = (root: string, index: number): Promise<void> => ops(root, [{ op: 'delete', force: true, target: { kind: 'blocks', ids: [tabOf(root).blocks[index]!.id] } }]);
export const renameDoc = async (root: string, name: string): Promise<void> => {
  const { status, body } = await runDocAction('update', { call: { ref: { object: 'project', id: json(root, 'doc.json').id }, payload: { name } } } as never, { root, owner });
  assert.deepEqual([status, (body as { ok?: boolean }).ok], [200, true], JSON.stringify(body));
};

/** Runs `change` with the folder's workbook open, as an agent's command does. */
export function inSheet<T>(root: string, change: (store: SheetStore) => T, title?: string): T {
  const store = new SheetStore({ root, log: () => {}, ...(title ? { title } : {}) });
  try {
    return change(store);
  } finally {
    store.close();
  }
}
export const writeCells = (root: string, topLeft: string, rows: Json[][], title?: string): void =>
  inSheet(root, (store) => void store.agentUpdate({ kind: 'applyEdits', base: store.revision, edits: [{ kind: 'writeCells', sheet: 'Sheet1', topLeft, rows }] }), title);

/** The cells of the first sheet by address, read from the log's first edit on. */
export function cells(root: string): Record<string, unknown> {
  type Run = { base: string; first: number; count: number };
  const { edits, damaged } = readEdits(join(root, SHEET_DIR));
  assert.equal(damaged, null);
  const session = engineOf(sheetsEngine()).session();
  try {
    for (const edit of edits) assert.equal(session.answer({ kind: 'apply', ops: edit.ops }).kind, 'applied');
    const [sheet] = (session.answer({ kind: 'readWorkbook' }) as unknown as { sheets: { rows: Run[]; columns: Run[]; cells: { r: string; c: string; input: { value?: unknown } }[] }[] }).sheets;
    const at = (runs: Run[], id: string): number => runs.flatMap(({ base, first, count }) => Array.from({ length: count }, (_, k) => `${base}.${first + k}`)).indexOf(id);
    return Object.fromEntries(sheet!.cells.map(({ r, c, input }) => [a1(at(sheet!.rows, r), at(sheet!.columns, c)), 'value' in input ? input.value : 'formula'] as const).sort(([a], [b]) => (a < b ? -1 : 1)));
  } finally {
    session.free();
  }
}

/** A doc that is published, and what both sides last had. */
export async function publishDoc(pc: Computer): Promise<string> {
  const record = pc.create('Plan', {}, 'docs');
  newDoc(record.root, 'Plan', '# Plan\n\nHire two people.\n\nStart in May.');
  await pc.hub.publish(record, 'dev');
  assert.equal((await pc.sync(record.id)).status.state, 'synced');
  return record.id;
}

export const BUDGET = { A1: 'Item', A2: 'Rent', A3: 'Food', B1: 'Cost', B2: 1200, B3: 300 };
/** The same for a workbook, with the cells of {@link BUDGET}. */
export async function publishSheet(pc: Computer): Promise<string> {
  const record = pc.create('Budget', {}, 'sheets');
  writeCells(record.root, 'A1', [['Item', 'Cost'], ['Rent', 1200], ['Food', 300]], 'Budget');
  await pc.hub.publish(record, 'dev');
  assert.equal((await pc.sync(record.id)).status.state, 'synced');
  return record.id;
}

/** What a sync carries of the doc or the workbook is the same on both sides. */
export function sameStore(pc: Computer, host: FakeHost, id: string): void {
  const { root } = pc.record(id);
  const isCarried = (path: string): boolean => serverWrittenPath(path) && !ownStorePath(path);
  const here = readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name).slice(root.length + 1).replaceAll('\\', '/'))
    .filter(isCarried);
  assert.ok(here.length > 1);
  const there = [...host.artifacts.get(id)!.files].filter(([path]) => isCarried(path));
  assert.deepEqual(new Map(here.map((path) => [path, readFileSync(join(root, path), 'utf8')])), new Map(there.map(([path, bytes]) => [path, bytes.toString('utf8')])));
}
