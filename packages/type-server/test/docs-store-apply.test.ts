/**
 * A sync's joined files put in a doc's folder by the server that holds it: all of them or none, as the doc's one
 * writer, with a version per changed tab, and the open pages hear of it and write on.
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, beforeEach, test } from 'node:test';
import type { Viewer } from '@openartifactsai/runtime/capabilities';
import type { DocCallRequest, DocFrame } from '@openartifactsai/runtime/doc-api';
import { blockText } from '@openartifactsai/docs-core';
import { linkSynced, STORE_ACTIONS, type StoreApplyRequest, type StoreFileMap, type StoreMergeResult, type StoreWrite } from '@openartifactsai/protocol';
import { runDocAction } from '../src/docs/actions.ts';
import { birth } from '../src/docs/calls.ts';
import { DocHost } from '../src/docs/host.ts';
import { isOwnFile } from '../src/docs/merge.ts';
import { docDirOf } from '../src/docs/store.ts';
import type { HttpError } from '../src/http.ts';
import { runStoreAction } from '../src/store-sync.ts';

type Json = Record<string, unknown>;
const owner = { id: 'owner', name: 'Ada' };
const viewer: Viewer = { id: 'owner', name: 'Ada', role: 'owner' };
const dirs: string[] = [];
after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});
const folder = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'open-artifacts-store-apply-'));
  dirs.push(dir);
  return dir;
};

let site: string;
let home: string;
let base: StoreFileMap;
let tab: string;
let page: DocHost;
let frames: DocFrame[];

const filesOf = (root: string): StoreFileMap =>
  Object.fromEntries(
    readdirSync(docDirOf(root), { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => `doc/${join(entry.parentPath, entry.name).slice(docDirOf(root).length + 1).replaceAll('\\', '/')}`)
      .filter((path) => linkSynced(path) && !isOwnFile(path))
      .map((path) => [path, readFileSync(join(root, path)).toString('base64')]),
  );
const etag = (content: string | undefined): string | null => (content === undefined ? null : createHash('sha256').update(Buffer.from(content, 'base64')).digest('hex'));
/** What turns `from` into `to`. */
const writesFrom = (from: StoreFileMap, to: StoreFileMap): StoreWrite[] =>
  [...new Set([...Object.keys(from), ...Object.keys(to)])].filter((path) => from[path] !== to[path]).map((path) => ({ path, if_match: etag(from[path]), content: to[path] ?? null }));
const by = { id: 'owner', name: 'Ada', agent: true as const };
const apply = (root: string, request: Partial<StoreApplyRequest>, doc?: DocHost): Promise<Json> => runStoreAction(STORE_ACTIONS.apply, { store: 'doc', root, doc }, { by, ...request });
const join3 = async (): Promise<StoreMergeResult> =>
  (await runStoreAction(STORE_ACTIONS.merge, { store: 'doc', root: home }, { base, mine: filesOf(home), site: filesOf(site) })) as unknown as StoreMergeResult;

const append = (root: string, text: string) =>
  runDocAction('update', { call: { ref: { object: 'node', id: tab }, payload: { ops: [{ op: 'insert', target: { kind: 'root' }, side: 'end', with: { as: 'markdown', from: { kind: 'inline', content: text } } }] } } }, { root, owner, ...(root === site ? { host: page } : {}) });
const textOf = (root: string): string => JSON.stringify(JSON.parse(readFileSync(join(root, 'doc', 'tabs', `${tab}.json`), 'utf8')));

beforeEach(async () => {
  site = folder();
  assert.equal(birth(docDirOf(site), { name: 'Plan', doc: { markdown: '# Plan\n\nHire two people.' } }, owner).status, 200);
  home = folder();
  cpSync(docDirOf(site), docDirOf(home), { recursive: true });
  base = filesOf(site);
  frames = [];
  page = new DocHost({ root: site, owner, emit: (frame) => frames.push(frame), log: () => {} });
  tab = page.project().files[0]!.id;
  page.read(tab, viewer);
});

test('the site takes the joined doc: its open page hears of it and writes on, and both folders end the same', async () => {
  const session = page.session('page-a', viewer);
  const shown = structuredClone(page.store.doc(tab));
  assert.equal((await append(home, 'Written at home.')).body.ok, true);
  assert.equal((await append(site, 'Written on the site.')).body.ok, true);
  const joined = await join3();
  assert.deepEqual(joined.conflicts, []);
  frames.length = 0;
  const writes = writesFrom(filesOf(site), joined.files);
  assert.deepEqual(await apply(site, { files: writes }, page), { applied: true, files: writes.map(({ path, content }) => ({ path, etag: etag(content ?? undefined) })) });
  assert.match(textOf(site), /Written on the site\..*Written at home\./);
  const told = frames.find((frame) => frame.kind === 'tab');
  assert.ok(told && told.kind === 'tab' && told.tab === tab);

  // A person at the page, who still has the tab as it was before, types into its first paragraph.
  const first = shown.blocks[1]!.inline!.at(-1)!.id;
  const member = {
    verb: 'update',
    ref: { object: 'node', id: page.project().files[0]!.content.id },
    payload: { ifRev: shown.rev, ops: [{ op: 'insert', target: { kind: 'chars', range: [first, first] }, ids: { from: `${session.sess}.${session.next}`, count: 5 }, with: { as: 'text', from: { kind: 'inline', content: ' Soon' } } }] },
  };
  const typed = page.call({ client: 'page-a', sess: session.sess, opId: 'k1', member } as unknown as DocCallRequest, 'page-a', viewer);
  assert.equal(typed.verdict, 'allow', JSON.stringify(typed));
  assert.deepEqual(page.store.doc(tab).blocks.map(blockText), ['Plan', 'Hire two people. Soon', 'Written on the site.', 'Written at home.']);

  // Home takes the same files, and the two hold the same bytes.
  await apply(home, { files: writesFrom(filesOf(home), joined.files), home: true });
  assert.deepEqual(filesOf(home), joined.files);
});

test('what came is a version of its own on each side', async () => {
  await append(home, 'Written at home.');
  const before = page.history(tab).versions.length;
  const joined = await join3();
  await apply(site, { files: writesFrom(filesOf(site), joined.files) }, page);
  const { versions } = page.history(tab);
  assert.ok(versions.length > before, JSON.stringify(versions));
});

test('a file that changed since is refused, and then nothing is written', async () => {
  await append(home, 'Written at home.');
  const joined = await join3();
  const writes = writesFrom(filesOf(site), joined.files);
  await append(site, 'Meanwhile.');
  const now = filesOf(site);
  assert.deepEqual(await apply(site, { files: writes }, page), { refused: writes.map(({ path }) => ({ path, etag: etag(now[path]) })) });
  assert.deepEqual(filesOf(site), now);
});

test('a result that is no doc, a locked doc and a path outside are refused, and nothing is written', async () => {
  const now = filesOf(site);
  const path = `doc/tabs/${tab}.json`;
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64');
  const refusal = (request: Partial<StoreApplyRequest>) => apply(site, request, page).then(() => assert.fail('it was taken'), (error: HttpError) => [error.status, error.code]);
  assert.deepEqual(await refusal({ files: [{ path, if_match: etag(now[path]), content: encode({ rev: 9, blocks: [] }) }] }), [422, 'invalid_store']);
  assert.deepEqual(await refusal({ files: [{ path: 'doc/doc.json', if_match: etag(now['doc/doc.json']), content: encode({}) }] }), [422, 'invalid_store']);
  for (const bad of ['doc/../x.json', 'project/a.json', 'doc/.sessions.json', 'doc/history/a/1.json', 'doc//a'])
    assert.deepEqual(await refusal({ files: [{ path: bad, if_match: null, content: '' }] }), [400, 'invalid_argument'], bad);
  assert.deepEqual(filesOf(site), now);

  await append(home, 'Written at home.');
  page.store.lock({ id: 'owner', name: 'Ada' });
  const joined = await join3();
  assert.deepEqual(await refusal({ files: writesFrom(filesOf(site), joined.files) }), [423, 'locked']);
  // The lock is no reason to keep the site's own doc from coming home.
  assert.equal((await apply(home, { files: writesFrom(filesOf(home), joined.files), home: true })).applied, true);
});

test('agents writing on both sides give no id twice', async () => {
  for (const text of ['One.', 'Two.']) for (const root of [home, site]) assert.equal((await append(root, `${text} ${root === home ? 'Home' : 'Site'}`)).body.ok, true);
  const joined = await join3();
  assert.deepEqual(joined.conflicts, []);
  await apply(site, { files: writesFrom(filesOf(site), joined.files) }, page);
  await apply(home, { files: writesFrom(filesOf(home), joined.files), home: true });
  base = joined.files;
  for (const root of [home, site]) assert.equal((await append(root, 'Three.')).body.ok, true);
  const again = await join3();
  assert.deepEqual(again.conflicts, []);
  await apply(site, { files: writesFrom(filesOf(site), again.files) }, page);
  assert.equal(page.store.doc(tab).blocks.length, 2 + 4 + 2);
  // Each copy goes on with the session it has.
  const sessionIn = (root: string) => (JSON.parse(readFileSync(join(docDirOf(root), '.sessions.json'), 'utf8')) as Json).cli;
  const before = [sessionIn(home), sessionIn(site)];
  assert.notEqual(before[0], before[1]);
  for (const root of [home, site]) assert.equal((await append(root, 'Four.')).body.ok, true);
  assert.deepEqual([sessionIn(home), sessionIn(site)], before);
});
