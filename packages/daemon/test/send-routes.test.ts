/**
 * Sending an artifact to another service through a running daemon: the Library API's `send.*` calls and the agent's
 * `Artifact call send`, with the real providers against fakes of the services on this computer (nothing here reaches
 * WeChat, Feishu or Google). Who may do what: a target is set up, tested and signed in to by the person alone, whatever
 * agents are allowed; a send is allowed them as sharing is; another site's page gets none of it; a sign-in's callback
 * works once and for its own `state` only. And no key, code or token is in any answer, event or line of the log.
 */

import { tempDir, until } from './helpers.ts';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import type { Server } from 'node:http';
import { dirname, join } from 'node:path';
import { after, before, beforeEach, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  LIBRARY_ROUTES,
  SEND_LIBRARY_ROUTES as S,
  type DaemonState,
  type SendFactsResponse,
  type SendListResponse,
  type SendRun,
  type SendTestResult,
  type SendUploadResponse,
  type ToolCallResult,
} from '@openartifactsai/protocol';
import { startFakeSendServices, type FakeSendServices } from '../../../e2e/lib/fake-send-services.mjs';
import { api, readDaemon } from '../src/client.ts';
import { startDaemon, type Daemon } from '../src/daemon.ts';
import { files } from '../src/paths.ts';
import { PNG, startLetterType } from './send-letter-type.ts';

const FIXTURE = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'send-program.mjs');
const PROGRAM_KEY = 'program-key-0123456789-TAIL';

let daemon: Daemon;
let state: DaemonState;
let typeServer: Server;
let services: FakeSendServices;
/** The type's `export` calls. */
const exported: Record<string, unknown>[] = [];
const workspace = tempDir('open-artifacts-send-ws-');
const caller = { harness: 'dsh', session: 'send-1', workspace };
/** Every answer of the daemon and every event it told the pages, as text. */
const heard: string[] = [];
const stop = new AbortController();
let letter = '';

before(async () => {
  services = await startFakeSendServices();
  Object.assign(process.env, services.env);
  typeServer = await startLetterType(exported);
  daemon = await startDaemon({ port: 0, quiet: true, shellDir: tempDir('open-artifacts-shell-'), homeDir: tempDir('open-artifacts-no-home-') });
  state = (await readDaemon())!;
  letter = make('letter');
  const events = await fetch(`${state.url}/api/open-artifacts.events`, { headers: { authorization: `Bearer ${state.token}` }, signal: stop.signal });
  void (async () => {
    try {
      const decoder = new TextDecoder();
      for await (const chunk of events.body as unknown as AsyncIterable<Uint8Array>) heard.push(decoder.decode(chunk, { stream: true }));
    } catch {
      /* stopped */
    }
  })();
});

beforeEach(() => allow('protected'));

after(async () => {
  stop.abort();
  daemon.close();
  typeServer.close();
  await services.close();
});

let made = 0;
function make(type: string): string {
  const root = join(workspace, `${type}-${++made}`);
  mkdirSync(root, { recursive: true });
  return daemon.store.create({ root, type, owner: caller, title: 'Kept title' }).id;
}

const allow = async (value: 'protected' | 'sharing' | 'full'): Promise<void> => assert.equal((await call(LIBRARY_ROUTES.setAgentAccess, { value })).status, 200);

/** Who calls: the person's command line, an agent's, the home page, a page of another site, a stranger's process. */
const WHO = {
  person: (): Record<string, string> => ({ 'content-type': 'application/json', authorization: `Bearer ${state.token}`, 'x-open-artifacts-client': 'cli' }),
  agent: (): Record<string, string> => ({ ...WHO.person(), 'x-open-artifacts-agent': 'codex%20session%20s1' }),
  page: (): Record<string, string> => ({ 'content-type': 'application/json', origin: new URL(state.url).origin, 'sec-fetch-site': 'same-origin' }),
  otherSite: (): Record<string, string> => ({ 'content-type': 'application/json', origin: 'https://elsewhere.invalid', 'sec-fetch-site': 'cross-site' }),
  nobody: (): Record<string, string> => ({ 'content-type': 'application/json' }),
};

interface Answer<T> {
  status: number;
  body: T;
  headers: Headers;
}

async function call<T = any>(name: string, given?: unknown, who: keyof typeof WHO = 'person', more: Record<string, string> = {}): Promise<Answer<T>> {
  const [route, query] = name.split('?');
  const headers: Record<string, string> = { ...WHO[who](), ...more };
  const response = await fetch(`${state.url}/api/open-artifacts.${route}${query ? `?${query}` : ''}`, {
    redirect: 'manual',
    ...(given === undefined ? { headers } : { method: 'POST', headers, body: given instanceof Uint8Array ? new Uint8Array(given) : JSON.stringify(given) }),
  });
  const text = await response.text();
  heard.push(text);
  let body: unknown = text;
  try {
    body = JSON.parse(text);
  } catch {
    /* a page, a picture */
  }
  return { status: response.status, body: body as T, headers: response.headers };
}

/** A tool call of the agent's. */
async function tool(args: Record<string, unknown>): Promise<ToolCallResult> {
  const answer = await api<ToolCallResult>(state, 'tools.call', { name: 'Artifact', arguments: args, caller });
  heard.push(JSON.stringify(answer));
  return answer;
}
const urlOf = (id: string): string => `open-artifacts://artifact/${id}`;
const askSend = (args: Record<string, unknown>, id = letter): Promise<ToolCallResult> => tool({ action: 'call', url: urlOf(id), name: 'send', args });

const wechat = (over: Record<string, unknown> = {}) => ({
  name: 'mp',
  target: { provider: 'wechat', label: 'Our account', settings: { appId: services.wechat.appId, apiBase: services.wechat.origin }, secrets: { appSecret: services.wechat.appSecret } },
  ...over,
});
const google = () => ({ name: 'gdocs', target: { provider: 'google', settings: { clientId: services.google.clientId }, secrets: { clientSecret: services.google.clientSecret } } });
const program = (settings: Record<string, string> = {}, name = 'blog') => ({ name, target: { command: [process.execPath, FIXTURE], settings, secrets: { key: PROGRAM_KEY } } });

async function ended(id: string): Promise<SendRun> {
  return until(async () => {
    const { body } = await call<SendRun>(`${S.sendRun}?id=${id}`);
    return body.state === 'running' ? null : body;
  }, 15_000);
}
async function send(request: Record<string, unknown>, who: keyof typeof WHO = 'person'): Promise<SendRun> {
  const started = await call<SendRun>(S.sendStart, { artifact: letter, ...request }, who);
  assert.equal(started.status, 200, JSON.stringify(started.body));
  return ended(started.body.id);
}

test('a person sets an account up from the page, tests it, and sends a letter to its drafts', async () => {
  const set = await call<SendListResponse>(S.sendSet, { ...wechat(), add: true }, 'page');
  assert.equal(set.status, 200, JSON.stringify(set.body));
  const view = set.body.targets.find((target) => target.name === 'mp')!;
  assert.deepEqual([view.label, view.ready, view.secrets.appSecret!.hint], ['Our account', true, services.wechat.appSecret.slice(-4)]);
  assert.equal((await call(S.sendSet, { ...wechat(), add: true }, 'page')).status, 409, 'the name is taken');
  assert.deepEqual((await call<SendTestResult>(S.sendTest, { name: 'mp' }, 'page')).body, { ok: true });

  const facts = await call<SendFactsResponse>(`${S.sendFacts}?artifact=${letter}`, undefined, 'page');
  assert.deepEqual([facts.body.facts.title, facts.body.targets.map((target) => target.name), facts.body.last], ['A letter', ['mp'], {}]);

  const upload = await call<SendUploadResponse>(S.sendUpload, PNG, 'page', { 'content-type': 'image/png' });
  assert.match(upload.body.ref, /^upload\//);
  const picture = await call(`${S.sendPicture}?artifact=${letter}&ref=${encodeURIComponent(upload.body.ref)}`, undefined, 'page');
  assert.deepEqual([picture.status, picture.headers.get('content-type'), picture.headers.get('x-content-type-options'), picture.headers.get('cross-origin-resource-policy')], [200, 'image/png', 'nosniff', 'same-origin']);

  const run = await send({ to: 'mp', fields: { cover: upload.body.ref } }, 'page');
  assert.equal(run.state, 'done', JSON.stringify(run.error));
  assert.equal(run.result!.state, 'draft');
  assert.equal([...services.wechat.drafts.values()][0]!.title, 'A letter');
  const again = await call<SendFactsResponse>(`${S.sendFacts}?artifact=${letter}`, undefined, 'page');
  assert.equal(again.body.last.mp!.title, 'A letter');
  assert.ok(existsSync(join(files.sendRecords(), `${letter}.json`)));
});

test('setting targets up is refused to an agent at every access level, and nothing changes', async () => {
  await call(S.sendSet, wechat());
  const before = readFileSync(files.send(), 'utf8');
  for (const agentAccess of ['protected', 'sharing', 'full'] as const) {
    await allow(agentAccess);
    for (const [route, body] of [
      [S.sendSet, program()],
      [S.sendRemove, { name: 'mp' }],
      [S.sendTest, { name: 'mp' }],
      [S.sendTest, { target: wechat().target }],
      [S.sendSignIn, { name: 'mp' }],
      [S.sendSignOut, { name: 'mp' }],
    ] as const) {
      const answer = await call(route, body, 'agent');
      assert.deepEqual([answer.status, answer.body.code], [403, 'not_granted'], `${route} at ${agentAccess}`);
      assert.match(answer.body.message, /for the person to decide/);
    }
  }
  assert.equal(readFileSync(files.send(), 'utf8'), before);
});

test('a send is allowed an agent as sharing is; reading what there is always', async () => {
  await call(S.sendSet, program());
  for (const [agentAccess, status] of [['protected', 403], ['sharing', 200], ['full', 200]] as const) {
    await allow(agentAccess);
    assert.equal((await call(S.sendList, undefined, 'agent')).status, 200);
    assert.equal((await call(`${S.sendFacts}?artifact=${letter}`, undefined, 'agent')).status, 200);
    assert.equal((await call(S.sendUpload, PNG, 'agent', { 'content-type': 'image/png' })).status, status);
    const folder = tempDir('open-artifacts-send-out-');
    await call(S.sendSet, program({ folder }));
    const started = await call(S.sendStart, { artifact: letter, to: 'blog' }, 'agent');
    assert.equal(started.status, status, agentAccess);
    if (status === 200) assert.equal((await ended(started.body.id)).state, 'done');
    else assert.equal((await call(S.sendCancel, { id: 'x' }, 'agent')).status, 403);
  }
});

test("another site's page, and a process without the token, get none of it", async () => {
  await call(S.sendSet, wechat());
  for (const route of [S.sendList, `${S.sendFacts}?artifact=${letter}`, `${S.sendPicture}?artifact=${letter}&ref=blob/${'a'.repeat(32)}`, `${S.sendRun}?id=x`]) {
    assert.equal((await call(route, undefined, 'otherSite')).status, 403, route);
  }
  for (const route of [S.sendSet, S.sendRemove, S.sendTest, S.sendSignIn, S.sendSignOut, S.sendStart, S.sendCancel, S.sendUpload]) {
    assert.equal((await call(route, { name: 'mp' }, 'otherSite')).status, 403, route);
    assert.equal((await call(route, { name: 'mp' }, 'nobody')).status, 403, route);
    assert.equal((await call(route)).status, 405, `${route} is no read`);
  }
  // A form of another site can carry plain text or a picture's bytes only with its own origin.
  assert.equal((await call(S.sendUpload, PNG, 'otherSite', { 'content-type': 'image/png' })).status, 403);
  assert.equal((await call(S.sendList, {}, 'page')).status, 405, 'a list is no write');
  assert.equal((await call<SendListResponse>(S.sendList)).body.targets.some((target) => target.name === 'mp'), true);
});

test('signing in: the callback works once, for its own state, as a page that repeats nothing', async () => {
  const listed = await call<SendListResponse>(S.sendSet, google(), 'page');
  const view = listed.body.targets.find((target) => target.name === 'gdocs')!;
  assert.deepEqual([view.ready, view.signIn!.state, view.signIn!.callback], [false, 'out', `http://127.0.0.1:${new URL(state.url).port}/api/open-artifacts.${S.sendCallback}`]);
  const { body: signIn } = await call<{ url: string }>(S.sendSignIn, { name: 'gdocs' }, 'page');
  assert.ok(signIn.url.startsWith(`${services.google.origin}/`));
  heard.pop();

  // Another state, none at all, one with a refusal: nobody is signed in, and the real one still works.
  for (const query of ['code=abc&state=made-up', 'code=abc', '', 'error=access_denied&state=made-up', 'code=<script>&state=<script>']) {
    const page = await call<string>(`${S.sendCallback}?${query}`, undefined, 'otherSite');
    assert.equal(page.status, 400, query);
    assert.match(String(page.headers.get('content-type')), /^text\/html/);
    assert.doesNotMatch(page.body, /<script|made-up|abc/);
  }
  assert.equal((await call(S.sendCallback, {})).status, 405, 'it is no write');

  // As the browser does it: the service's page sends it back to the daemon's own address.
  const grant = await fetch(signIn.url, { redirect: 'manual' });
  const back = new URL(grant.headers.get('location')!);
  assert.equal(back.origin, `http://127.0.0.1:${new URL(state.url).port}`);
  const code = back.searchParams.get('code')!;
  const come = (): Promise<Answer<string>> => call<string>(`${S.sendCallback}${back.search}`, undefined, 'otherSite', { 'accept-language': 'zh-CN' });
  const done = await come();
  assert.equal(done.status, 200);
  assert.match(done.body, /已登录/);
  assert.deepEqual([done.headers.get('cache-control'), done.headers.get('referrer-policy')], ['no-store', 'no-referrer']);
  assert.match(String(done.headers.get('content-security-policy')), /default-src 'none'.*frame-ancestors 'none'/);
  assert.equal((await come()).status, 400, 'its state works once');
  const now = (await call<SendListResponse>(S.sendList)).body.targets.find((target) => target.name === 'gdocs')!;
  assert.deepEqual([now.ready, now.signIn!.state, now.signIn!.account], [true, 'in', 'someone@example.com']);

  const run = await send({ to: 'gdocs' });
  assert.deepEqual([run.state, run.result?.state], ['done', 'created'], JSON.stringify(run.error));
  assert.equal([...services.google.files.values()][0]!.name, 'A letter');
  const out = await call<SendListResponse>(S.sendSignOut, { name: 'gdocs' }, 'page');
  assert.equal(out.body.targets.find((target) => target.name === 'gdocs')!.signIn!.state, 'out');
  const said = heard.join('\n') + readFileSync(join(files.logs(), 'daemon.log'), 'utf8');
  for (const secret of [code, back.searchParams.get('state')!]) assert.equal(said.includes(secret), false);
});

test('what is asked wrong is said as the send says it, with a status', async () => {
  await call(S.sendSet, program());
  for (const [request, status, code] of [
    [{ artifact: letter, to: 'nowhere' }, 404, 'not_found'],
    [{ artifact: make('mute'), to: 'blog' }, 409, 'unsupported'],
    [{ artifact: 'art_000000000000', to: 'blog' }, 404, 'not_found'],
    [{ to: 'blog' }, 404, 'not_found'],
  ] as const) {
    const answer = await call(S.sendStart, request);
    assert.deepEqual([answer.status, answer.body.code], [status, code], JSON.stringify(answer.body));
  }
  // A page asks of every artifact whether it can be sent: with `probe`, "no" is an answer and not a refused request.
  const mute = make('mute');
  const asked = `${S.sendFacts}?artifact=${mute}`;
  assert.deepEqual([(await call(asked, undefined, 'page')).status, (await call(asked, undefined, 'page')).body.code], [409, 'unsupported']);
  const no = await call(`${asked}&probe=1`, undefined, 'page');
  assert.deepEqual([no.status, Object.keys(no.body), typeof no.body.unsupported], [200, ['unsupported'], 'string']);
  assert.equal((await call<SendFactsResponse>(`${S.sendFacts}?artifact=${letter}&probe=1`, undefined, 'page')).body.facts.title, 'A letter');
  assert.equal((await call(`${S.sendFacts}?artifact=art_000000000000&probe=1`, undefined, 'page')).status, 404);
  // What is wrong with what goes along is the run's.
  assert.equal((await send({ to: 'blog', fields: { unknown: 'x' } })).error!.code, 'invalid_request');
  assert.equal((await call(`${S.sendRun}?id=nope`)).status, 404);
  assert.equal((await call(S.sendCancel, { id: 'nope' })).status, 404);
  assert.equal((await call(S.sendUpload, Buffer.from('not a picture'), 'page', { 'content-type': 'image/png' })).status, 400);
  assert.equal((await call(S.sendUpload, Buffer.alloc((10 << 20) + 1), 'page', { 'content-type': 'image/png' })).status, 413);
});

test('a picture by its path is taken from the command line, never from a page', async () => {
  const folder = tempDir('open-artifacts-send-out-');
  const dump = join(folder, 'given.json');
  await call(S.sendSet, program({ folder, dump }));
  const cover = join(tempDir('open-artifacts-cover-'), 'cover.png');
  writeFileSync(cover, PNG);
  assert.equal((await send({ to: 'blog', fields: { cover } })).state, 'done');
  const { request, files: there } = JSON.parse(readFileSync(dump, 'utf8'));
  assert.equal(there[request.fields.cover], true);
  assert.equal((await send({ to: 'blog', fields: { cover } }, 'page')).error!.code, 'invalid_request');
  assert.equal((await send({ to: 'blog', fields: { cover: 'cover.png' } })).error!.code, 'invalid_request');
});

test('the agent’s action: where it can go; refused until the person allows it; then sent, or a task', async () => {
  const folder = tempDir('open-artifacts-send-out-');
  await call(S.sendSet, program({ folder, digest: 'x' }));
  const reaches = async (): Promise<unknown> => (await api<{ tools: Array<{ name: string; annotations: { openWorldHint: boolean } }> }>(state, 'tools')).tools.find((one) => one.name === 'Artifact')!.annotations.openWorldHint;
  assert.equal(await reaches(), false);
  const read = await tool({ action: 'read', url: urlOf(letter) });
  assert.equal(JSON.stringify(read).includes('Not this one'), false, 'a type’s own action of that name is not listed');

  const where = await askSend({});
  assert.equal(where.error, undefined, JSON.stringify(where.error));
  const blog = (where.targets as Array<Record<string, any>>).find((target) => target.to === 'blog')!;
  assert.deepEqual([where.title, blog.ready, blog.fields.map((field: { name: string }) => field.name)], ['A letter', true, ['section', 'digest', 'cover', 'draft']]);
  assert.match(String(where.note), /Only the person sends it/);
  assert.match(String(where.note), /Allow sharing or Full access in Settings → Access & limits → Agent permissions/);

  const before = exported.length;
  const refused = await askSend({ to: 'blog' });
  assert.equal(refused.error!.code, 'not_granted');
  assert.match(refused.error!.fix!, /action: "open", url, panel: "export"/);
  assert.equal(exported.length, before, 'nothing was even converted');

  await allow('sharing');
  assert.equal(await reaches(), true, 'an app’s approval check is told that a call may leave this computer');
  const sent = await askSend({ to: 'blog', title: 'Hello' });
  assert.equal(sent.error, undefined, JSON.stringify(sent.error));
  assert.deepEqual([sent.to, sent.state], ['blog', 'updated'], 'it was sent there before');
  assert.deepEqual(sent.notes, ['Left out: video.']);
  const again = await askSend({});
  assert.equal((again.targets as Array<Record<string, any>>).find((target) => target.to === 'blog')!.last.title, 'Hello');

  const wrong = await askSend({ to: 'nowhere' });
  assert.equal(wrong.error!.code, 'not_found');
  const mute = await askSend({ to: 'blog' }, make('mute'));
  assert.equal(mute.error!.code, 'unsupported');
  assert.match(JSON.stringify(await askSend({ to: 'blog', fields: { cover: 'here.png' } })), /absolute path/);
});

test('what was sent is kept while the artifact is in the trash, and goes with a target that is removed', async () => {
  await call(S.sendSet, program({ folder: tempDir('open-artifacts-send-out-') }));
  const id = make('letter');
  const started = await call<SendRun>(S.sendStart, { artifact: id, to: 'blog' });
  assert.equal((await ended(started.body.id)).state, 'done');
  const record = join(files.sendRecords(), `${id}.json`);
  assert.ok(existsSync(record));
  assert.equal((await call('artifacts.delete', { id })).status, 200);
  assert.ok(existsSync(record), 'it can come back from the trash');
  daemon.send.prune();
  assert.ok(existsSync(record));
  assert.equal((await call(S.sendRemove, { name: 'blog' }, 'page')).status, 200);
  assert.equal(existsSync(record), false);
});

test('no key, password or token is in an answer, an event or the log; every change is audited', async () => {
  await call(S.sendSet, program({ fixture: 'echo-key' }));
  const run = await send({ to: 'blog' });
  assert.equal(run.state, 'failed');
  await call(S.sendTest, { target: { ...wechat().target, secrets: { appSecret: 'wrong-secret-0123456789' } } });
  const log = readFileSync(join(files.logs(), 'daemon.log'), 'utf8');
  const said = heard.join('\n');
  for (const secret of [services.wechat.appSecret, services.google.clientSecret, PROGRAM_KEY, 'wrong-secret-0123456789', ...services.wechat.tokens(), ...services.google.tokens()]) {
    assert.equal(said.includes(secret), false, 'in an answer or an event');
    assert.equal(log.includes(secret), false, 'in the log');
  }
  for (const line of [/audit: .*mp.*asked by .*the Shell.*send\.set/, /audit: sending art_\w+ to mp, asked by/, /audit: signing in to the send target gdocs/, /audit: tested the send target mp \(it works\)/, /audit: removed the send target blog/]) assert.match(log, line);
  assert.match(said, /"send\/(progress|changed)/);
});
