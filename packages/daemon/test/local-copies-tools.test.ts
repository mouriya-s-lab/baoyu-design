/**
 * The tools and local copies of published artifacts, with a stand-in for the service that syncs them
 * (`local-copies-fake.ts`): the exact results of `Artifact {action: "sync"}` an agent acts on, the changes of mode, what
 * the other results say of the two addresses, and that reads and writes of a copy stay on this computer.
 */

import { tempDir } from './helpers.ts';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { join } from 'node:path';
import { after, before, beforeEach, test } from 'node:test';
import { artifactUrl, type DaemonState, type ReplicaConflict, type ToolCallResult } from '@openartifactsai/protocol';
import { api, readDaemon } from '../src/client.ts';
import { startDaemon, type Daemon } from '../src/daemon.ts';
import { conflictAnswersOf, syncText } from '../src/replica-text.ts';
import { CONFLICT, FakeReplicas, GONE, SITE, SITE_HOST, publishedCopy, siteUrl } from './local-copies-fake.ts';

let daemon: Daemon;
let state: DaemonState;
let typeServer: Server;
const replicas = new FakeReplicas();
/** Actions the type's server on this computer ran, and those that went to the site. */
let here: string[] = [];
let there: string[] = [];

const caller = { harness: 'dsh', session: 'copies-tools', workspace: tempDir('open-artifacts-ws-') };
const tool = (name: string, args: Record<string, unknown>): Promise<ToolCallResult> => api<ToolCallResult>(state, 'tools.call', { name, arguments: args, caller });
const sync = (id: string, args: Record<string, unknown> = {}): Promise<ToolCallResult> => tool('Artifact', { action: 'sync', url: artifactUrl(id), ...args });
const localUrl = (id: string): string => `${daemon.origin}/a/${id}`;

before(async () => {
  typeServer = createServer((req, res) => {
    req.resume();
    const { pathname } = new URL(req.url ?? '/', 'http://x');
    const action = /\/__open-artifacts\/actions\/(.+)$/.exec(pathname)?.[1];
    if (action) here.push(decodeURIComponent(action));
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(pathname.endsWith('/actions') ? { actions: [{ name: 'check', title: 'Check', effect: 'read' }] } : { ok: true, threads: [], docs: [] }));
  });
  const port = await new Promise<number>((done) => typeServer.listen(0, '127.0.0.1', () => done((typeServer.address() as { port: number }).port)));
  const dir = join(process.env.OPEN_ARTIFACTS_USER_TYPES!, 'card');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'artifact-type.json'), JSON.stringify({ name: 'card', description: 'The card test type.', entry: { url: `http://127.0.0.1:${port}/card/{id}`, actions: true } }));
  daemon = await startDaemon({ port: 0, quiet: true, shellDir: tempDir('open-artifacts-shell-'), homeDir: tempDir('open-artifacts-no-home-'), replicas });
  replicas.store = daemon.store;
  state = (await readDaemon())!;
  daemon.link.call = (async (_record: unknown, action: string) => {
    there.push(action);
    return { threads: [] };
  }) as typeof daemon.link.call;
});

beforeEach(() => {
  replicas.reset();
  here = [];
  there = [];
});

after(() => {
  daemon.close();
  typeServer.close();
});

// ---- sync ----------------------------------------------------------------------------------------------------------

test('sync says what was sent, received, joined and handed over, and gives both addresses', async () => {
  const id = publishedCopy(daemon.store, 'Plan', { type: 'card' });
  replicas.next.set(id, { sent: ['a.html', 'b.html'], received: ['c.html'], merged: ['deck.json'], delivered: 1 });
  const result = await sync(id);
  assert.equal(result.error, undefined, JSON.stringify(result.error));
  assert.equal(result.summary, "Sent 2 files to Work, brought 1 file from there and joined both sides' changes in 1 file. 1 comment or request from Work was handed to the artifact's agent.");
  assert.deepEqual([result.sent, result.received, result.merged, result.delivered], [['a.html', 'b.html'], ['c.html'], ['deck.json'], 1]);
  assert.equal(result.view_url, localUrl(id));
  const cloud = result.cloud as Record<string, unknown>;
  assert.deepEqual([cloud.view_url, cloud.host, cloud.mode, cloud.state, cloud.changes], [siteUrl(id), SITE_HOST, 'local', 'synced', 0]);
  assert.equal(result.conflicts, undefined);
  assert.deepEqual(replicas.syncs, [{ id, reason: 'asked' }]);

  const again = await sync(id);
  assert.equal(again.summary, 'This computer and Work hold the same files.');
  assert.equal(again.sent, undefined, 'nothing empty');
});

test('sync lists each conflict with its versions and the answers it takes, and says how to go on', async () => {
  const id = publishedCopy(daemon.store, 'Both', { type: 'card' });
  const fields = { path: 'deck.json', kind: 'changed' as const, fields: ['title', 'slides.2.notes'], offers: ['mine', 'site', 'both'] as ('mine' | 'site' | 'both')[], files: { base: null, local: '_agent/conflicts/deck.json/local', site: '_agent/conflicts/deck.json/site' } };
  replicas.next.set(id, { then: { state: 'conflict', changes: 3, conflicts: [CONFLICT, GONE, fields] } });
  const result = await sync(id);
  assert.equal(result.error, undefined);
  assert.equal(result.summary, 'Nothing was sent to Work: 3 files changed on both sides in a way that cannot be joined without a choice.');
  assert.equal(result.root, daemon.store.require(id).root);
  assert.deepEqual(result.conflicts, [
    { path: 'slides/title.html', label: 'Title', kind: 'changed', what: 'changed here and on Work', files: CONFLICT.files, offers: ['mine', 'site'] },
    { path: 'my notes.txt', kind: 'deleted-here', what: 'deleted here, changed on Work', files: GONE.files, offers: ['site', 'mine'] },
    { path: 'deck.json', kind: 'changed', what: 'changed here and on Work', fields: ['title', 'slides.2.notes'], files: fields.files, offers: ['mine', 'site', 'both'] },
  ]);
  assert.equal(
    result.next,
    'For each conflict read its files (paths under root): base is the version both sides last had, local the one here, site the one there; null means that side has no such file. ' +
      'When both changes fit together, write the joined file at the conflict\'s path and answer it with "mine". When choosing would drop what a person wrote, ask the person which to keep. ' +
      `Then call Artifact {action: "sync", url: "${artifactUrl(id)}", answers: [{path, use}]} with an answer for every conflict; nothing is sent before. The path "all" answers every one that is left. The artifact can be edited meanwhile.`,
  );
  assert.match(String((result.cloud as { note: string }).note), /Its sync waits for an answer to 3 conflicts: Artifact \{action: "sync", url\} lists them\./);

  // Meanwhile writes say that they stay here.
  const wrote = await tool('Artifact', { action: 'publish', url: artifactUrl(id), files: { 'index.html': 'joined' } });
  assert.ok((wrote.notes as string[]).includes("Not sent to Work: the artifact's sync waits for answers. Artifact {action: \"sync\", url} lists its conflicts."), JSON.stringify(wrote.notes));

  const answers = [{ path: 'slides/title.html', use: 'mine' }, { path: 'my notes.txt', use: 'site' }, { path: 'deck.json', use: 'both' }];
  replicas.next.set(id, { sent: ['slides/title.html'], then: {} });
  const settled = await sync(id, { answers });
  assert.equal(settled.summary, 'Sent 1 file to Work.');
  assert.deepEqual(replicas.syncs.at(-1), { id, reason: 'asked', answers });
});

test('sync says what each side has in a place of a doc or a workbook, lists the first of many, and how to answer the rest', async () => {
  const id = publishedCopy(daemon.store, 'Budget', { type: 'card' });
  const conflicts = Array.from({ length: 60 }, (_, k): ReplicaConflict => ({ path: `doc/tabs/t1.json#b${k}`, kind: k ? 'changed' : 'deleted-here', label: `Line ${k}`, offers: ['mine', 'site'], files: { base: null, local: '_agent/conflicts/doc/tabs/t1.json/local', site: '_agent/conflicts/doc/tabs/t1.json/site' } }));
  replicas.next.set(id, { then: { state: 'conflict', changes: 1, conflicts } });
  replicas.words.set('doc/tabs/t1.json#b0 local', '').set('doc/tabs/t1.json#b0 site', 'word '.repeat(200)).set('doc/tabs/t1.json#b1 local', null).set('doc/tabs/t1.json#b1 site', 'Hire four.');
  const result = await sync(id);
  assert.match(String(result.summary), /^Nothing was sent to Work: 60 places changed on both sides/);
  const listed = result.conflicts as { path: string; here?: string | null; there?: string | null }[];
  assert.deepEqual([listed.length, result.more_conflicts], [40, 20]);
  assert.deepEqual([listed[0]!.here, listed[0]!.there?.length, listed[1]!.here, listed[1]!.there], ['', 400, null, 'Hire four.']);
  assert.match(String(result.next), /A path with "#" is one place in a doc or a workbook[^]*with the type's own actions[^]*The path "all" answers every one that is left, and the path of a file every one in it\./);
  assert.ok(JSON.stringify(result).length < 20_000);
  replicas.next.set(id, { sent: ['doc/doc.json'], then: {} });
  assert.match(String((await sync(id, { answers: [{ path: 'all', use: 'site' }] })).summary), /^Sent 1 file/);
  assert.deepEqual(replicas.syncs.at(-1)!.answers, [{ path: 'all', use: 'site' }]);
});

test('sync refuses what it cannot do, with what to do instead', async () => {
  const plain = daemon.store.create({ type: 'card', title: 'Here only', root: tempDir() }).id;
  const none = (await sync(plain)).error as { code: string; message: string; fix: string };
  assert.equal(none.code, 'invalid_argument');
  assert.equal(none.message, 'This artifact is not published to a site: it is only on this computer, and there is nothing to sync.');
  assert.match(none.fix, /panel: "share"/);
  const id = publishedCopy(daemon.store, 'Refusals', { type: 'card' });
  assert.equal(((await sync(id, { mode: 'cached' })).error as { code: string }).code, 'invalid_argument');
  assert.equal(((await sync(id, { answers: [{ path: 'a', use: 'ours' }] })).error as { code: string }).code, 'invalid_argument');
  assert.deepEqual(replicas.syncs, []);
});

test('sync that fails says why, that nothing is lost, and who can help', async () => {
  const id = publishedCopy(daemon.store, 'Failing', { type: 'card' });
  const failing = async (then: Parameters<FakeReplicas['set']>[1]): Promise<{ summary: unknown; error: unknown }> => {
    replicas.next.set(id, { then });
    const { summary, error } = await sync(id);
    return { summary, error };
  };
  let answer = await failing({ state: 'offline', changes: 2, error: { code: 'unreachable', message: 'connect ECONNREFUSED' } });
  assert.equal(answer.summary, 'Work did not answer. 2 changed files stay on this computer until a sync sends them.');
  assert.deepEqual(answer.error, { code: 'unreachable', message: answer.summary, fix: 'Go on working on the copy here: it syncs by itself once the site answers.' });
  answer = await failing({ state: 'signed_out', changes: 0, error: { code: 'signed_out', message: 'signed out' } });
  assert.equal(answer.summary, 'This computer is signed out of Work. Nothing here waits to be sent.');
  assert.deepEqual(answer.error, { code: 'signed_out', message: answer.summary, fix: `Ask the person to sign in again: open-artifacts site login ${SITE}. Nothing here is lost meanwhile.` });
  answer = await failing({ state: 'failed', changes: 1, error: { code: 'too_large', message: 'The artifact is larger than the site takes' } });
  assert.equal(answer.summary, 'The sync with Work failed: The artifact is larger than the site takes. 1 changed file stays on this computer until a sync sends it.');
  assert.deepEqual(answer.error, { code: 'too_large', message: answer.summary, fix: 'Nothing here is lost. Tell the person why it failed; do not sync again until that has changed.' });
});

test('sync {mode} turns the artifact live or local, answers first, and keeps the mode while a conflict waits', async () => {
  const id = publishedCopy(daemon.store, 'Modes', { type: 'card' });
  const live = await sync(id, { mode: 'live' });
  assert.equal(live.summary, 'It is edited on Work now: view_url is its page there, and changes go both ways as they happen. It becomes a copy on this computer again by itself, some time after its pages closed.');
  assert.equal(live.view_url, siteUrl(id));
  assert.deepEqual(replicas.modes, [{ id, mode: 'live', options: { returnsToLocal: true } }]);
  assert.deepEqual(replicas.syncs, [], 'a change of mode syncs by itself');
  assert.equal((await sync(id)).summary, 'It is edited on Work: changes go both ways as they happen, so there is nothing to sync.');

  replicas.syncs = [];
  const local = await sync(id, { mode: 'local' });
  assert.equal(local.summary, 'It is worked on here now: view_url opens the copy on this computer, which syncs with Work from time to time.');
  assert.equal(local.view_url, localUrl(id));

  // The mode it has already: a sync as any other.
  assert.equal((await sync(id, { mode: 'local' })).summary, 'This computer and Work hold the same files.');
  assert.equal(replicas.modes.length, 2);

  replicas.given.set(id, { state: 'conflict', conflicts: [CONFLICT] });
  const kept = await sync(id, { mode: 'live' });
  assert.equal(kept.error, undefined, JSON.stringify(kept.error));
  assert.equal(kept.summary, 'Nothing was sent to Work: 1 file changed on both sides in a way that cannot be joined without a choice. It is still worked on here: the change waits for the sync to go through.');
  assert.equal((kept.conflicts as unknown[]).length, 1);
  assert.equal(daemon.store.require(id).remote?.mode, 'local');

  replicas.modes = [];
  replicas.next.set(id, { sent: ['slides/title.html'], then: {} });
  const both = await sync(id, { mode: 'live', answers: [{ path: 'slides/title.html', use: 'mine' }] });
  assert.match(String(both.summary), /^Sent 1 file to Work\. It is edited on Work now:/);
  assert.equal(replicas.modes.length, 1);

  // A site that takes no Docs from a computer.
  replicas.refuses = 'site';
  const doc = publishedCopy(daemon.store, 'A doc', { type: 'card', mode: 'live' });
  assert.deepEqual((await sync(doc, { mode: 'local' })).error, { code: 'unsupported', message: 'The site is too old for a copy here.' });
});

// ---- the other results ---------------------------------------------------------------------------------------------

test('read and share of a local copy name its address here, and the site\'s for other people', async () => {
  const id = publishedCopy(daemon.store, 'Addresses', { type: 'card' });
  replicas.given.set(id, { state: 'changed', changes: 1 });
  const read = await tool('Artifact', { action: 'read', url: artifactUrl(id) });
  assert.equal(read.view_url, localUrl(id));
  assert.deepEqual(read.cloud, {
    remote: SITE,
    host: SITE_HOST,
    view_url: siteUrl(id),
    syncedAt: '2026-12-20T10:00:00.000Z',
    state: 'changed',
    changes: 1,
    mode: 'local',
    note: `view_url is the copy on this computer, where you and the person work; what changes there is on ${SITE_HOST} after the next sync. It syncs by itself: after your turn, when its pages close, and when it is opened again. To give someone a link, use cloud.view_url, its address on ${SITE_HOST}.`,
  });
  const share = await tool('Artifact', { action: 'share', url: artifactUrl(id) });
  assert.deepEqual([share.view_url, (share.cloud as { view_url: string }).view_url], [localUrl(id), siteUrl(id)]);
  assert.match(String(share.note), /^Published to https:\/\/artifacts\.example\.com: people open it at cloud\.view_url/);
  replicas.given.set(id, { policy: 'manual' });
  const manual = await tool('Artifact', { action: 'read', url: artifactUrl(id) });
  assert.match(String((manual.cloud as { note: string }).note), /The person syncs it when they want to, or you with Artifact \{action: "sync", url\} when they ask\./);

  const live = publishedCopy(daemon.store, 'Live', { type: 'card', mode: 'live' });
  const there = await tool('Artifact', { action: 'read', url: artifactUrl(live) });
  assert.equal(there.view_url, siteUrl(live));
  assert.equal((there.cloud as { mode?: string }).mode, undefined);
});

test('comments and actions of a local copy run here; those of an artifact edited on its site run there', async () => {
  const id = publishedCopy(daemon.store, 'Here', { type: 'card' });
  const live = publishedCopy(daemon.store, 'There', { type: 'card', mode: 'live' });
  assert.equal((await tool('ArtifactComments', { action: 'read', url: artifactUrl(id) })).error, undefined);
  assert.ok(here.some((name) => name.startsWith('open-artifacts.comments.')), JSON.stringify(here));
  assert.equal(there.length, 0, JSON.stringify(there));
  here = [];
  await tool('ArtifactComments', { action: 'read', url: artifactUrl(live) });
  assert.ok(there.some((name) => name.startsWith('open-artifacts.comments.')), JSON.stringify(there));
  assert.deepEqual(here.filter((name) => name.startsWith('open-artifacts.comments.')), []);
});

test('a copy written offline is a copy written: no note about a site that does not answer', async () => {
  const id = publishedCopy(daemon.store, 'Offline', { type: 'card' });
  const offlineNote = daemon.link.offlineNote;
  daemon.link.offlineNote = () => 'queued on this computer';
  try {
    const wrote = await tool('Artifact', { action: 'publish', url: artifactUrl(id), files: { 'index.html': 'new' } });
    assert.equal(wrote.error, undefined, JSON.stringify(wrote.error));
    assert.equal(wrote.view_url, localUrl(id));
    assert.doesNotMatch(JSON.stringify(wrote.notes ?? []), /queued/);
    const live = publishedCopy(daemon.store, 'Offline live', { type: 'card', mode: 'live' });
    assert.match(JSON.stringify((await tool('Artifact', { action: 'publish', url: artifactUrl(live), files: { 'index.html': 'new' } })).notes), /queued on this computer/);
  } finally {
    daemon.link.offlineNote = offlineNote;
  }
});

// ---- the words -----------------------------------------------------------------------------------------------------

test('the answers of a request: none when left out, each path once', () => {
  assert.deepEqual(conflictAnswersOf(undefined), []);
  assert.deepEqual(conflictAnswersOf([{ path: 'a', use: 'both', extra: 1 }]), [{ path: 'a', use: 'both' }]);
  assert.throws(() => conflictAnswersOf({ path: 'a', use: 'mine' }), /answers is a list/);
  assert.throws(() => conflictAnswersOf([{ path: 'a', use: 'mine' }, { path: 'a', use: 'mine' }]), /a has two answers/);
});

test('what a sync did, in words: one thing, and comments beside no files', () => {
  const id = publishedCopy(daemon.store, 'Words');
  const result = { status: replicas.status(id)!, sent: [], received: ['a'], merged: [], delivered: 0 };
  assert.equal(syncText(result), 'Brought 1 file from Work.');
  assert.equal(syncText({ ...result, received: [], delivered: 2 }), "This computer and Work hold the same files. 2 comments and requests from Work were handed to the artifact's agent.");
});
