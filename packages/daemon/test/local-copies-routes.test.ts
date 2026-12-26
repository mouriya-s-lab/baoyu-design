/**
 * The daemon's surface of local copies (`REPLICA_ROUTES`, `REPLICA_EVENT`), with a stand-in for the service that syncs
 * them (`local-copies-fake.ts`):
 *
 * - `artifacts.sync` (read and write), `artifacts.sync.mode`, `artifacts.sync.version` and `artifacts.pull`: what they answer and refuse, and the
 *   guard of the daemon's writes;
 * - the address and the page of a published artifact: this computer's in local mode, the site's in live mode;
 * - what the service is told: an artifact opened, a session's first work on one, a turn's end, pages opened and closed;
 * - shares: how a live share stands, stopping it syncs first and is refused while a conflict waits;
 * - `sharing.sync` and `sharing.syncEvery`: the sites' route, the command line, and a project's settings file.
 */

import { tempDir, until } from './helpers.ts';
import { runTestCli } from './cli-helper.ts';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, request, type ClientRequest, type Server } from 'node:http';
import { dirname, join } from 'node:path';
import { after, before, beforeEach, test } from 'node:test';
import {
  LIBRARY_ROUTES,
  REPLICA_EVENT,
  REPLICA_ROUTES,
  REPLICA_TEXT_BYTES,
  SHARES_ROUTES,
  SITES_ROUTES,
  artifactUrl,
  sharingOf,
  type ArtifactView,
  type DaemonState,
  type LibraryEvent,
  type ReplicaStatus,
  type ReplicaSyncResult,
  type SharesView,
  type ShellBoot,
  type SitesView,
} from '@openartifactsai/protocol';
import { api, readDaemon } from '../src/client.ts';
import { startDaemon, type Daemon } from '../src/daemon.ts';
import { files } from '../src/paths.ts';
import { loadSettings, projectSettingsOf } from '../src/settings.ts';
import { CONFLICT, FakeReplicas, GONE, SITE, SITE_HOST, publishHere, publishedCopy, siteUrl } from './local-copies-fake.ts';

let daemon: Daemon;
let state: DaemonState;
let typeServer: Server;
const replicas = new FakeReplicas();

type Answer<T> = T & { code?: string; message?: string; fix?: string };

const call = <T>(name: string, body?: unknown, query?: Record<string, string>): Promise<Answer<T>> => api<Answer<T>>(state, name, body, query ? { query } : {});

/** A daemon call as another client makes it: no token unless `headers` has it. */
async function raw(name: string, init: { method?: string; body?: unknown; headers?: Record<string, string>; query?: string } = {}): Promise<{ status: number; body: Record<string, unknown> }> {
  const answer = await fetch(new URL(`/api/open-artifacts.${name}${init.query ?? ''}`, state.url), {
    method: init.method ?? (init.body === undefined ? 'GET' : 'POST'),
    headers: { ...(init.body === undefined ? {} : { 'Content-Type': 'application/json' }), ...init.headers },
    ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
  });
  return { status: answer.status, body: (await answer.json()) as Record<string, unknown> };
}

const saved = (): Record<string, any> => (existsSync(files.settings()) ? JSON.parse(readFileSync(files.settings(), 'utf8')) : {});
const log = (): string => readFileSync(join(files.logs(), 'daemon.log'), 'utf8');

/** `card`: a type at an address of its own. `named`: one whose server the daemon runs, with an event stream for its page. */
async function testTypes(): Promise<void> {
  typeServer = createServer((req, res) => {
    if (req.url?.includes('/__open-artifacts/')) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      return void res.end('{"code":"not_found","message":"no such route"}');
    }
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end('<!doctype html><title>Card</title>');
  });
  const port = await new Promise<number>((done) => typeServer.listen(0, '127.0.0.1', () => done((typeServer.address() as { port: number }).port)));
  const dir = join(process.env.OPEN_ARTIFACTS_USER_TYPES!, 'card');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'artifact-type.json'), JSON.stringify({ name: 'card', description: 'The card test type.', entry: { url: `http://127.0.0.1:${port}/card/{id}/index.html` } }));
  const named = join(process.env.OPEN_ARTIFACTS_USER_TYPES!, 'named');
  mkdirSync(named, { recursive: true });
  writeFileSync(join(named, 'server.mjs'), NAMED_SERVER);
  writeFileSync(join(named, 'artifact-type.json'), JSON.stringify({ name: 'named', description: 'A test type with a server.', entry: { start: { command: 'node', args: ['server.mjs'] }, open: true } }));
}

const NAMED_SERVER = `
import { createServer } from 'node:http';
const json = (res, status, body) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
const server = createServer((req, res) => {
  const { pathname } = new URL(req.url, 'http://x');
  if (pathname === '/__open-artifacts/health') return json(res, 200, { openArtifacts: 1 });
  if (pathname === '/__open-artifacts/open') {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => json(res, 200, { url: '/editor/' + JSON.parse(raw).id + '/', page_url: '/editor/' + JSON.parse(raw).id + '/' }));
    return;
  }
  if (pathname.endsWith('/events')) return void res.writeHead(200, { 'content-type': 'text/event-stream' }).write(': open\\n\\n');
  return json(res, 404, { code: 'not_found', message: 'no such route' });
});
server.listen(0, '127.0.0.1', () => console.log(JSON.stringify({ openArtifacts: 'ready', url: 'http://127.0.0.1:' + server.address().port + '/', localNames: true })));
process.once('SIGTERM', () => process.exit(0));
`;

before(async () => {
  await testTypes();
  daemon = await startDaemon({ port: 0, quiet: true, shellDir: tempDir('open-artifacts-shell-'), homeDir: tempDir('open-artifacts-no-home-'), replicas });
  replicas.store = daemon.store;
  state = (await readDaemon())!;
});

beforeEach(() => replicas.reset());

after(() => {
  daemon.close();
  typeServer.close();
});

// ---- the routes ----------------------------------------------------------------------------------------------------

test('artifacts.sync: a read answers the status without a sync, a write syncs with the answers given', async () => {
  const id = publishedCopy(daemon.store, 'Plan');
  replicas.given.set(id, { state: 'changed', changes: 2 });
  const status = await call<ReplicaStatus>(REPLICA_ROUTES.status, undefined, { id });
  assert.equal(status.state, 'changed');
  assert.equal(status.changes, 2);
  assert.equal(status.url, siteUrl(id));
  assert.deepEqual(replicas.syncs, [], 'a read syncs nothing');

  replicas.next.set(id, { sent: ['index.html'], then: {} });
  const result = await call<ReplicaSyncResult>(REPLICA_ROUTES.sync, { id });
  assert.deepEqual(result.sent, ['index.html']);
  assert.equal(result.status.state, 'synced');
  assert.deepEqual(replicas.syncs, [{ id, reason: 'asked' }]);

  await call(REPLICA_ROUTES.sync, { url: artifactUrl(id), answers: [{ path: 'a.html', use: 'mine' }] });
  assert.deepEqual(replicas.syncs[1], { id, reason: 'asked', answers: [{ path: 'a.html', use: 'mine' }] });
  assert.match(log(), new RegExp(`audit: answered a\\.html with mine in the sync of ${id} with ${SITE}`));
});

test('artifacts.sync: an artifact that is not published has none, and a wrong answer is refused before anything syncs', async () => {
  const plain = daemon.store.create({ type: 'page', title: 'Here only', root: tempDir() }).id;
  assert.equal((await raw(REPLICA_ROUTES.status, { query: `?id=${plain}` })).status, 404);
  assert.equal((await call(REPLICA_ROUTES.status, undefined, { id: plain })).code, 'not_found');
  assert.equal((await call(REPLICA_ROUTES.sync, { id: plain })).code, 'not_found');
  assert.equal((await call(REPLICA_ROUTES.sync, { id: 'art_none' })).code, 'not_found');
  const id = publishedCopy(daemon.store, 'Answers');
  for (const answers of ['mine', [{ path: 'a' }], [{ use: 'mine' }], [{ path: 'a', use: 'theirs' }], [{ path: 'a', use: 'mine' }, { path: 'a', use: 'site' }]]) {
    const refused = await call(REPLICA_ROUTES.sync, { id, answers });
    assert.equal(refused.code, 'invalid_argument', JSON.stringify(answers));
    assert.match(refused.fix ?? '', /"mine" \| "site" \| "both"/);
  }
  assert.deepEqual(replicas.syncs, []);
});

test('artifacts.sync.mode: turned live from a local copy it returns by itself; refusals keep their status', async () => {
  const id = publishedCopy(daemon.store, 'Modes');
  let status = await call<ReplicaStatus>(REPLICA_ROUTES.mode, { id, mode: 'live' });
  assert.equal(status.mode, 'live');
  assert.equal(status.returnsToLocal, true);
  assert.deepEqual(replicas.modes, [{ id, mode: 'live', options: { returnsToLocal: true } }]);
  const view = await call<ArtifactView>(LIBRARY_ROUTES.artifact, undefined, { id });
  assert.equal(view.remote?.mode, 'live');
  assert.equal(view.remote?.returnsToLocal, true);
  assert.equal('base' in view.remote!, false, 'the bookkeeping stays in the daemon');
  status = await call<ReplicaStatus>(REPLICA_ROUTES.mode, { id, mode: 'local' });
  assert.equal(status.mode, 'local');
  assert.deepEqual(replicas.modes[1], { id, mode: 'local' });
  assert.match(log(), new RegExp(`audit: ${id} is edited on ${SITE} now[^]*audit: ${id} is edited on this computer now`));

  // Live since it was published: asked again, it does not become a copy by itself later.
  const old = publishedCopy(daemon.store, 'Always live', { mode: 'live' });
  await call(REPLICA_ROUTES.mode, { id: old, mode: 'live' });
  assert.deepEqual(replicas.modes[2], { id: old, mode: 'live' });

  replicas.refuses = 'site';
  const token = { Authorization: `Bearer ${state.token}` };
  const unsupported = await raw(REPLICA_ROUTES.mode, { body: { id: old, mode: 'local' }, headers: token });
  assert.deepEqual([unsupported.status, unsupported.body.code], [400, 'unsupported']);
  replicas.given.set(id, { state: 'conflict', conflicts: [CONFLICT] });
  const conflict = await raw(REPLICA_ROUTES.mode, { body: { id, mode: 'live' }, headers: token });
  assert.deepEqual([conflict.status, conflict.body.code], [409, 'conflict']);
  assert.equal((await call(REPLICA_ROUTES.mode, { id, mode: 'cached' })).code, 'invalid_argument');
  assert.equal((await raw(REPLICA_ROUTES.mode, { query: `?id=${id}` })).status, 405);
});

test('artifacts.sync.version: the text of one version of a waiting conflict, and of nothing else', async () => {
  const id = publishedCopy(daemon.store, 'Compared');
  const { root } = daemon.store.require(id);
  const version = (path: string, side: string) => raw(REPLICA_ROUTES.version, { query: `?${new URLSearchParams({ id, path, side })}` });
  replicas.given.set(id, { state: 'conflict', conflicts: [CONFLICT, GONE] });
  const put = (file: string, content: string | Buffer): void => {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), content);
  };
  put(CONFLICT.files.local!, '<section>Mine, 我的</section>');
  put(CONFLICT.files.site!, Buffer.from([0xff, 0xfe, 0x00]));
  put(GONE.files.site!, 'x'.repeat(REPLICA_TEXT_BYTES + 1));
  assert.deepEqual(await version(CONFLICT.path, 'local'), { status: 200, body: { text: '<section>Mine, 我的</section>', bytes: Buffer.byteLength('<section>Mine, 我的</section>') } });
  assert.deepEqual((await version(CONFLICT.path, 'site')).body, { text: null, bytes: 3 });
  assert.deepEqual((await version(GONE.path, 'site')).body, { text: null, bytes: REPLICA_TEXT_BYTES + 1 });
  // A side without the file, a file that is not there, another file of the artifact, a side there is not.
  put('project/secret.txt', 'not a conflict');
  for (const [path, side, status] of [[GONE.path, 'local', 404], [CONFLICT.path, 'base', 404], ['project/secret.txt', 'local', 404], ['../secret.txt', 'local', 404], [CONFLICT.path, 'files', 400]] as const) assert.equal((await version(path, side)).status, status, `${path} ${side}`);
  replicas.given.delete(id);
  assert.equal((await version(CONFLICT.path, 'local')).status, 404);
});

test('artifacts.pull: the copy with its address here; a link of nothing is refused as the service says', async () => {
  const id = publishedCopy(daemon.store, 'Elsewhere');
  const made = await call<{ id: string; url: string; view_url: string; created: boolean }>(REPLICA_ROUTES.pull, { link: ` ${siteUrl(id)} ` });
  assert.deepEqual(made, { id, url: artifactUrl(id), view_url: `${daemon.origin}/a/${id}`, created: false });
  assert.deepEqual(replicas.pulled, [siteUrl(id)]);
  const none = await call(REPLICA_ROUTES.pull, { link: `${SITE_HOST}/a/art_none` });
  assert.equal(none.code, 'not_found');
  assert.match(none.fix ?? '', /site add/);
  assert.equal((await call(REPLICA_ROUTES.pull, {})).code, 'invalid_argument');
});

test('the writes are guarded as every write of the daemon is: another origin or a page without the token is refused', async () => {
  const id = publishedCopy(daemon.store, 'Guarded');
  for (const [name, body] of [[REPLICA_ROUTES.sync, { id }], [REPLICA_ROUTES.mode, { id, mode: 'live' }], [REPLICA_ROUTES.pull, { link: siteUrl(id) }]] as const) {
    for (const headers of [{ Origin: 'https://evil.example' }, { Origin: 'null' }]) {
      const refused = await raw(name, { body, headers });
      assert.deepEqual([refused.status, refused.body.code], [403, 'not_granted'], `${name} ${JSON.stringify(headers)}`);
    }
  }
  assert.deepEqual([replicas.syncs, replicas.modes, replicas.pulled], [[], [], []]);
});

test('a change of a status goes out on the event stream of the library and the Shells', async () => {
  const id = publishedCopy(daemon.store, 'Told');
  const events: LibraryEvent[] = [];
  const stream = request(new URL(`/api/open-artifacts.${LIBRARY_ROUTES.events}`, state.url), { headers: { Accept: 'text/event-stream' } });
  stream.on('response', (res) => {
    let text = '';
    res.on('data', (chunk) => {
      text += chunk;
      for (let end = text.indexOf('\n\n'); end >= 0; end = text.indexOf('\n\n')) {
        const data = /^data: (.*)$/m.exec(text.slice(0, end))?.[1];
        text = text.slice(end + 2);
        if (data) events.push(JSON.parse(data) as LibraryEvent);
      }
    });
  });
  stream.on('error', () => undefined);
  stream.end();
  try {
    await until(() => (daemon as unknown as { eventClients: { size: number } }).eventClients.size > 0);
    replicas.set(id, { state: 'behind', incoming: true });
    const event = await until(() => events.find((e) => e.type === REPLICA_EVENT));
    assert.ok(event.type === REPLICA_EVENT);
    assert.equal(event.id, id);
    assert.equal(event.status.state, 'behind');
    assert.equal(event.status.incoming, true);
  } finally {
    stream.destroy();
  }
});

// ---- where it opens ------------------------------------------------------------------------------------------------

test('a local copy opens here; an artifact edited on its site opens there', async () => {
  const here = publishedCopy(daemon.store, 'Here', { type: 'card' });
  const there = publishedCopy(daemon.store, 'There', { type: 'card', mode: 'live' });
  const before = publishedCopy(daemon.store, 'Before there was a choice', { type: 'card' });
  publishHere(daemon.store, before, null);
  assert.equal(daemon.viewUrl(here), `${daemon.origin}/a/${here}`);
  assert.equal(daemon.viewUrl(there), siteUrl(there));
  assert.equal(daemon.viewUrl(before), siteUrl(before));
  // The address to give other people stays in the view.
  assert.equal((await call<ArtifactView>(LIBRARY_ROUTES.artifact, undefined, { id: here })).remote?.url, siteUrl(here));

  const reachable = daemon.link.reachable;
  daemon.link.reachable = () => true;
  try {
    const page = (id: string): Promise<Response> => fetch(new URL(`/a/${id}`, state.url), { redirect: 'manual' });
    const local = await page(here);
    await local.arrayBuffer();
    assert.notEqual(local.status, 302, 'the copy is edited here');
    for (const id of [there, before]) {
      const live = await page(id);
      assert.deepEqual([live.status, live.headers.get('location')], [302, siteUrl(id)]);
    }
  } finally {
    daemon.link.reachable = reachable;
  }
});

// ---- what the service is told --------------------------------------------------------------------------------------

test('the service hears of an artifact the Shell boots, and of one a session works on, once a turn', async () => {
  const id = publishedCopy(daemon.store, 'Opened', { type: 'card' });
  const plain = daemon.store.create({ type: 'card', title: 'Not published', root: tempDir() }).id;
  await call(LIBRARY_ROUTES.boot, undefined, { id });
  await call(LIBRARY_ROUTES.boot, undefined, { id: plain });
  assert.deepEqual(replicas.calls.filter((c) => c.startsWith('opened')), [`opened ${id}`]);

  replicas.calls = [];
  const caller = { harness: 'dsh', session: 'copies-1', workspace: tempDir('open-artifacts-ws-') };
  const tool = (args: Record<string, unknown>): Promise<Record<string, unknown>> => api(state, 'tools.call', { name: 'Artifact', arguments: args, caller });
  await tool({ action: 'read', url: artifactUrl(id) });
  await tool({ action: 'read', url: artifactUrl(id) });
  await tool({ action: 'read', url: artifactUrl(plain) });
  assert.deepEqual(replicas.calls, [`opened ${id}`]);

  // Its turn ends (the app's Stop hook): what it worked on may have to be sent. The next turn comes to it anew.
  replicas.calls = [];
  await api(state, 'hook', { event: 'Stop', harness: caller.harness, session: caller.session, workspace: caller.workspace });
  assert.deepEqual(replicas.calls, [`turnEnded ${id}`]);
  replicas.calls = [];
  await api(state, 'hook', { event: 'Stop', harness: caller.harness, session: caller.session, workspace: caller.workspace });
  assert.deepEqual(replicas.calls, [], 'a turn that did not touch it');
  await tool({ action: 'read', url: artifactUrl(id) });
  assert.deepEqual(replicas.calls, [`opened ${id}`]);
});

test('a turn of the session that owns an artifact counts, also without a tool call', async () => {
  const owner = { harness: 'dsh', session: 'copies-owner', workspace: tempDir('open-artifacts-ws-') };
  const id = publishedCopy(daemon.store, 'Owned', { owner });
  await api(state, 'hook', { event: 'Stop', harness: owner.harness, session: owner.session, workspace: owner.workspace });
  assert.deepEqual(replicas.calls, [`turnEnded ${id}`]);
});

test('the service hears when the first page of an artifact opens and the last one closes', async () => {
  const id = publishedCopy(daemon.store, 'Pages', { type: 'named' });
  const boot = await call<ShellBoot>(LIBRARY_ROUTES.boot, undefined, { id });
  const page = new URL(boot.page!);
  assert.match(page.host, /^named\.type\.localhost:/);
  /** A page's event stream, on the page's own name. */
  const open = (): ClientRequest => {
    const stream = request({ host: '127.0.0.1', port: daemon.port, path: `${page.pathname}events`, headers: { Host: page.host, Accept: 'text/event-stream' } });
    stream.on('error', () => undefined);
    stream.end();
    return stream;
  };
  replicas.calls = [];
  const first = open();
  await until(() => replicas.calls.includes(`pages ${id} open`));
  const second = open();
  await new Promise((done) => second.on('response', done));
  first.destroy();
  await new Promise((done) => setTimeout(done, 100));
  assert.deepEqual(replicas.calls, [`pages ${id} open`], 'one page is still open');
  second.destroy();
  await until(() => replicas.calls.includes(`pages ${id} closed`));
  assert.deepEqual(replicas.calls, [`pages ${id} open`, `pages ${id} closed`]);
});

// ---- shares --------------------------------------------------------------------------------------------------------

test('the share of a local copy stands as its sync does', async () => {
  const id = publishedCopy(daemon.store, 'Shared');
  replicas.given.set(id, { state: 'changed', changes: 3, syncedAt: '2026-12-21T08:00:00.000Z' });
  const card = async (): Promise<SharesView['sites'][number]> => {
    const view = await call<SharesView>(SHARES_ROUTES.get, undefined, { id });
    return [...view.sites, ...((view as { lingering?: SharesView['sites'] }).lingering ?? [])].find((c) => c.target?.sync === 'live' && c.site.id !== 'local')!;
  };
  let live = await card();
  assert.equal(live.target!.url, siteUrl(id));
  assert.equal(live.target!.pending, 3);
  assert.equal(live.target!.synced_at, '2026-12-21T08:00:00.000Z');
  assert.equal(live.target!.state, 'on');
  assert.equal(live.live!.pending.length, 3);
  assert.equal(live.live!.syncedAt, '2026-12-21T08:00:00.000Z');
  replicas.given.set(id, { state: 'conflict', changes: 1, conflicts: [CONFLICT] });
  live = await card();
  assert.equal(live.target!.state, 'failed');
  assert.deepEqual(live.target!.error, { code: 'conflict', message: 'Its sync waits for a choice: a file changed both here and on Work.' });
  replicas.given.set(id, { state: 'offline', changes: 1, error: { code: 'unreachable', message: 'Work did not answer.' } });
  live = await card();
  assert.deepEqual(live.target!.error, { code: 'unreachable', message: 'Work did not answer.' });
});

test('remote status: a local copy waits for its next sync, or for a choice', async () => {
  const id = publishedCopy(daemon.store, 'Listed');
  const status = daemon.link.status;
  const base = { id, url: artifactUrl(id), title: 'Listed', view_url: siteUrl(id), syncedAt: null, lastSyncAt: null, pending: [], lastError: null, code: null };
  daemon.link.status = () => [{ name: SITE, host: SITE_HOST, user: null, signedIn: true, connected: true, reachable: true, lastEventId: null, lastError: null, code: null, artifacts: [base] }];
  const text = async (): Promise<string> => (await runTestCli(['remote', 'status'])).stdout.split('\n')[2]!;
  try {
    assert.equal(await text(), '    in sync (2026-12-20T10:00:00.000Z)');
    replicas.given.set(id, { state: 'changed', changes: 2 });
    assert.equal(await text(), '    2 changes waiting for the next sync');
    replicas.given.set(id, { state: 'conflict', changes: 1, conflicts: [CONFLICT] });
    assert.equal(await text(), `    Its sync waits for a choice: a file changed both here and on Work. open-artifacts sync ${id} lists what to choose`);
    replicas.given.set(id, { state: 'offline', changes: 1, error: { code: 'unreachable', message: 'no answer' } });
    assert.equal(await text(), '    sync failed (unreachable): no answer; 1 change waiting for the next sync');
  } finally {
    daemon.link.status = status;
  }
});

test('unpublishing a local copy syncs it first, and is refused while a conflict waits or the site does not answer', async () => {
  const id = publishedCopy(daemon.store, 'Leaving');
  const unpublished: string[] = [];
  const unpublish = daemon.link.unpublish;
  daemon.link.unpublish = async (record) => {
    unpublished.push(record.id);
    return daemon.store.update(record.id, { remote: null });
  };
  try {
    replicas.given.set(id, { state: 'conflict', conflicts: [CONFLICT, GONE] });
    const waits = await raw('artifacts.unpublish', { body: { id }, headers: { Authorization: `Bearer ${state.token}` } });
    assert.deepEqual([waits.status, waits.body.code], [409, 'conflict']);
    assert.equal(waits.body.message, '2 files of the artifact changed both here and on Work, and its sync waits for a choice.');
    assert.equal(waits.body.fix, `Choose first, then try again: open-artifacts sync ${id} lists what to choose.`);
    assert.deepEqual(replicas.syncs, [{ id, reason: 'asked' }]);
    replicas.given.set(id, { state: 'offline', changes: 1 });
    const offline = await call('artifacts.unpublish', { id });
    assert.equal(offline.code, 'connect_failed');
    assert.match(offline.message ?? '', /^Could not bring the latest version from Work first\. Work did not answer\. 1 changed file stays on this computer until a sync sends it\./);
    assert.deepEqual(unpublished, []);
    replicas.given.delete(id);
    const done = await call<{ view_url: string }>('artifacts.unpublish', { id });
    assert.equal(done.view_url, `${daemon.origin}/a/${id}`);
    assert.deepEqual(unpublished, [id]);
    // An artifact edited on its site: its own last sync is the link's, as before.
    const live = publishedCopy(daemon.store, 'Leaving live', { mode: 'live' });
    replicas.syncs = [];
    await call('artifacts.unpublish', { id: live });
    assert.deepEqual([replicas.syncs, unpublished], [[], [id, live]]);
  } finally {
    daemon.link.unpublish = unpublish;
  }
});

// ---- settings ------------------------------------------------------------------------------------------------------

test('sharing.sync and sharing.syncEvery: the sites\' route and config set them; a project\'s settings file cannot', async () => {
  let view = await call<SitesView>(SITES_ROUTES.list);
  assert.deepEqual([view.sync, view.syncEvery], ['auto', 0]);
  view = await call<SitesView>(SITES_ROUTES.settings, { sync: 'manual', syncEvery: 30 });
  assert.deepEqual([view.sync, view.syncEvery], ['manual', 30]);
  assert.deepEqual([saved().sharing.sync, saved().sharing.syncEvery], ['manual', 30]);
  assert.match(log(), /audit: .*local copies sync only when asked, sites checked every 30 minutes/);
  for (const body of [{ sync: 'sometimes' }, { syncEvery: 4 }, { syncEvery: 1441 }, { syncEvery: 7.5 }, { syncEvery: 'often' }, { sync: 'auto', site: 'local' }]) {
    assert.equal((await call(SITES_ROUTES.settings, body)).code, 'invalid_argument', JSON.stringify(body));
  }
  assert.deepEqual([saved().sharing.sync, saved().sharing.syncEvery], ['manual', 30]);

  const cli = (args: string[]): ReturnType<typeof runTestCli> => runTestCli(['config', ...args]);
  assert.equal((await cli(['get', 'sharing.sync'])).stdout.trim(), 'manual');
  assert.equal((await cli(['set', 'sharing.syncEvery', '0'])).code, 0);
  assert.equal(sharingOf(loadSettings()).syncEvery, 0);
  assert.equal((await cli(['set', 'sharing.syncEvery', '1440'])).code, 0);
  assert.equal(sharingOf(loadSettings()).syncEvery, 1440);
  const refused = await cli(['set', 'sharing.syncEvery', '3']);
  assert.equal(refused.code, 1);
  assert.match(refused.stderr, /0 \(off\), or 5 to 1440 minutes/);
  assert.equal((await cli(['set', 'sharing.sync', 'never'])).code, 1);
  assert.equal((await cli(['set', 'sharing.sync', 'manual', '--project'])).code, 1, 'it is the person\'s, not a project\'s');
  assert.equal((await cli(['unset', 'sharing.sync'])).code, 0);
  assert.equal((await cli(['unset', 'sharing.syncEvery'])).code, 0);
  assert.deepEqual([sharingOf(loadSettings()).sync, sharingOf(loadSettings()).syncEvery], ['auto', 0]);
  assert.ok(projectSettingsOf({ sharing: { sync: 'manual', syncEvery: 5 } }).ignored.includes('sharing'));
});
