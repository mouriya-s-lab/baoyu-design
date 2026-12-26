import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import {
  HARNESS_FEATURES,
  HARNESS_PATH,
  HARNESS_SUBPROTOCOL,
  PROTOCOL_MAX,
  RPC_ERRORS,
  TOOL_DEFINITIONS,
  WAKE_SOURCE_KIND,
  artifactUrl,
  renderSkillBody,
  type WakeDeliverParams,
  type WakeSource,
} from '@openartifactsai/protocol';
import { HarnessClient, createHarness, readDaemon, type ArtifactReport, type Harness, type HarnessOptions } from '../src/index.ts';
import { hostDigest, hostProblem, servesHost } from '../src/host.ts';
import { startFakeDaemon, type FakeDaemon } from '../src/testing.ts';

const open: Array<{ close(): unknown }> = [];
after(async () => {
  for (const item of open.reverse()) await item.close();
});

async function fake(options: Parameters<typeof startFakeDaemon>[0] = {}): Promise<FakeDaemon> {
  const daemon = await startFakeDaemon(options);
  open.push(daemon);
  return daemon;
}

async function harness(daemon: FakeDaemon, options: Partial<HarnessOptions> = {}): Promise<Harness> {
  const made = await createHarness({ harness: 'test-app', home: daemon.home, autoStart: false, reconnect: { minMs: 20, maxMs: 100 }, ...options });
  open.unshift(made);
  return made;
}

async function until<T>(check: () => T, timeoutMs = 3000): Promise<NonNullable<T>> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = check();
    if (value) return value as NonNullable<T>;
    if (Date.now() > deadline) throw new Error('timed out waiting');
    await new Promise((done) => setTimeout(done, 10));
  }
}

const source = (artifactId: string): WakeSource => ({
  kind: WAKE_SOURCE_KIND,
  artifactId,
  url: artifactUrl(artifactId),
  title: 'Deck',
  root: '/tmp/deck',
  viewUrl: 'http://127.0.0.1/a/' + artifactId,
  threads: [],
  requests: [],
  summary: 'A comment',
  reason: 'comment',
  from: { kind: 'owner' },
});

// ---- the fake daemon itself ----

test('fake daemon: writes daemon.json, answers health and hello over a real WebSocket, records calls', async () => {
  const daemon = await fake({ features: ['hello.profile'] });
  assert.ok(existsSync(join(daemon.home, 'daemon.json')));
  const state = await readDaemon(daemon.home);
  assert.equal(state?.url, daemon.url);
  assert.equal(state?.token, daemon.token);

  const ws = new WebSocket(`${daemon.url.replace(/^http/, 'ws')}${HARNESS_PATH}`, [HARNESS_SUBPROTOCOL]);
  await new Promise<void>((done, fail) => {
    ws.addEventListener('open', () => done(), { once: true });
    ws.addEventListener('error', () => fail(new Error('no connection')), { once: true });
  });
  assert.equal(ws.protocol, HARNESS_SUBPROTOCOL);
  const answers: Array<{ id: number; result?: unknown; error?: { code: number } }> = [];
  ws.addEventListener('message', (event) => answers.push(JSON.parse(String(event.data))));
  const call = async (id: number, method: string, params: unknown) => {
    ws.send(JSON.stringify({ jsonrpc: '2.0', id, method, params }));
    return until(() => answers.find((a) => a.id === id));
  };
  assert.equal((await call(1, 'hello', { harness: 'x', token: 'wrong' })).error?.code, RPC_ERRORS.server);
  assert.equal((await call(2, 'hello', { harness: 'x', token: daemon.token, protocols: { min: 50, max: 60 } })).error?.code, RPC_ERRORS.server);
  const hello = (await call(3, 'hello', { harness: 'x', token: daemon.token })).result as { protocol: number; features: string[] };
  assert.equal(hello.protocol, 1);
  assert.deepEqual(hello.features, ['hello.profile']);
  assert.equal((await call(4, 'no.such.method', {})).error?.code, RPC_ERRORS.methodNotFound);
  assert.deepEqual(
    daemon.calls.map((c) => c.method),
    ['hello', 'hello', 'hello', 'no.such.method'],
  );
  assert.equal((await daemon.waitFor('no.such.method')).connection, 1);
  ws.close();
});

test('fake daemon: serves artifact?id= from setArtifact, with the token', async () => {
  const daemon = await fake();
  daemon.setArtifact({ id: 'a1', title: 'Deck' });
  const ok = await fetch(`${daemon.url}/api/open-artifacts.artifact?id=a1`, { headers: { Authorization: `Bearer ${daemon.token}` } });
  assert.equal(ok.status, 200);
  assert.equal(((await ok.json()) as { title: string }).title, 'Deck');
  assert.equal((await fetch(`${daemon.url}/api/open-artifacts.artifact?id=a1`)).status, 401);
  daemon.removeArtifact('a1');
  assert.equal((await fetch(`${daemon.url}/api/open-artifacts.artifact?id=a1`, { headers: { Authorization: `Bearer ${daemon.token}` } })).status, 404);
});

// ---- createHarness ----

test('createHarness: hello says the kit, the protocols, the caps the callbacks imply, and a profile without nudge', async () => {
  const daemon = await fake();
  const h = await harness(daemon, {
    agentName: 'Bot',
    commands: ['artifact'],
    rules: 'Be brief.',
    policy: { offer: 'asked' },
    profile: { markers: ['TEST_APP'], nudge: { command: 'x', args: [] } } as HarnessOptions['profile'],
    embed: { origins: ['app://test'] },
    wake: () => 'resumed',
    open: () => true,
  });
  assert.equal(h.connected, true);
  const hello = daemon.hellos[0]!;
  assert.equal(hello.harness, 'test-app');
  assert.deepEqual(hello.protocols, { min: 1, max: PROTOCOL_MAX });
  assert.equal(hello.kit?.name, '@openartifactsai/harness-kit');
  assert.match(hello.kit?.version ?? '', /^\d+\.\d+\.\d+/);
  assert.deepEqual(hello.caps, { agentName: 'Bot', wake: {}, open: { embed: 'frame', origins: ['app://test'], remote: 'ask' }, commands: { names: ['artifact'] } });
  assert.equal(hello.profile?.agentName, 'Bot');
  assert.deepEqual(hello.profile?.markers, ['TEST_APP']);
  assert.equal(hello.profile?.rules, 'Be brief.');
  assert.equal((hello.profile as Record<string, unknown>).nudge, undefined);
});

test('createHarness: without callbacks it claims neither wake nor open', async () => {
  const daemon = await fake();
  await harness(daemon, { caps: { wake: { resume: true }, open: true, tools: 'native' } });
  assert.deepEqual(daemon.hellos[0]!.caps, { tools: 'native' });
});

test('reconnect: a dropped connection comes back and attaches every session again', async () => {
  const daemon = await fake();
  const states: string[] = [];
  const h = await harness(daemon);
  h.on('state', (state) => states.push(state));
  await h.attach({ session: 's1', workspace: '/w', title: 'One' });
  await h.attach({ session: 's2', workspace: '/w' });
  await h.status('s1', 'running');
  await h.detach('s2');
  daemon.drop();
  await until(() => daemon.calls.some((c) => c.method === 'session.attach' && c.connection === 2));
  const reattached = daemon.calls.filter((c) => c.method === 'session.attach' && c.connection === 2).map((c) => c.params);
  assert.deepEqual(reattached, [{ session: 's1', workspace: '/w', title: 'One', status: 'running' }]);
  assert.equal(daemon.hellos.length, 2);
  assert.ok(h.connected);
  assert.deepEqual(states, ['disconnected', 'connected']);
});

test('reconnect: the first connect may fail; the harness keeps trying until a daemon is there', async () => {
  const home = mkdtempSync(join(tmpdir(), 'oa-kit-home-'));
  const h = await createHarness({ harness: 'late-app', home, autoStart: false, reconnect: { minMs: 20, maxMs: 40 } });
  open.unshift(h);
  assert.equal(h.connected, false);
  const daemon = await fake({ home });
  await until(() => h.connected);
  assert.equal(daemon.hellos[0]!.harness, 'late-app');
});

test('inbox: what waited is handed to wake on attach; what wake did not take comes back from attach', async () => {
  const daemon = await fake();
  const woken: WakeDeliverParams[] = [];
  const h = await harness(daemon, {
    wake: (params) => {
      woken.push(params);
      return params.text.includes('refuse') ? 'failed' : 'resumed';
    },
  });
  daemon.queueInbox('s1', { text: 'Make it blue', source: source('a1'), artifact: artifactUrl('a1'), artifactId: 'a1' });
  daemon.queueInbox('s1', { text: 'please refuse', source: source('a2') });
  daemon.queueInbox('s1', { kind: 'note', text: 'Just a note' });
  const { key, inbox } = await h.attach({ session: 's1', workspace: '/w' });
  assert.equal(key, 'test-app:s1');
  assert.deepEqual(
    woken.map((w) => [w.session, w.workspace, w.artifactId, w.text]),
    [
      ['s1', '/w', 'a1', 'Make it blue'],
      ['s1', '/w', 'a2', 'please refuse'],
    ],
  );
  assert.deepEqual(
    inbox.map((m) => m.text),
    ['please refuse', 'Just a note'],
  );
});

test('inbox: on a re-attach after a reconnect, waiting messages go to wake too', async () => {
  const daemon = await fake();
  const woken: string[] = [];
  const h = await harness(daemon, { wake: (params) => (woken.push(params.text), 'delivered') });
  await h.attach({ session: 's1', workspace: '/w' });
  daemon.drop();
  daemon.queueInbox('s1', { text: 'While you were away', source: source('a1') });
  await until(() => woken.length === 1);
  assert.deepEqual(woken, ['While you were away']);
});

test('inbox: what wake did not take on a re-attach goes back to the daemon, ahead of what came since', async () => {
  const daemon = await fake();
  const woken: string[] = [];
  const h = await harness(daemon, { wake: (params) => (woken.push(params.text), params.text.includes('refuse') ? 'failed' : 'delivered') });
  await h.attach({ session: 's1', workspace: '/w' });
  daemon.drop();
  daemon.queueInbox('s1', { text: 'Taken while away', source: source('a1') });
  daemon.queueInbox('s1', { text: 'A collaborator: please refuse', source: source('a1') });
  daemon.queueInbox('s1', { kind: 'note', text: 'Just a note' });
  const returned = (await daemon.waitFor('inbox.return')).params as { session: string; workspace: string; messages: Array<{ text: string }> };
  assert.deepEqual(woken, ['Taken while away', 'A collaborator: please refuse']);
  assert.deepEqual(
    { session: returned.session, workspace: returned.workspace, texts: returned.messages.map((m) => m.text) },
    { session: 's1', workspace: '/w', texts: ['A collaborator: please refuse', 'Just a note'] },
  );
  // The daemon has them now, not the kit: a call goes as it is, and the inbox answers them first.
  daemon.queueInbox('s1', { kind: 'note', text: 'Came later' });
  const result = await h.call('Artifact', { action: 'list' }, { session: 's1', workspace: '/w' });
  assert.equal(result.messages, undefined);
  assert.deepEqual(
    (await h.attach({ session: 's1', workspace: '/w' })).inbox.map((m) => m.text),
    ['A collaborator: please refuse', 'Just a note', 'Came later'],
  );
});

test('inbox: from a daemon without inbox.return, the kit adds what it holds to the session’s next call, or answers a wait with it', async () => {
  const daemon = await fake({ features: HARNESS_FEATURES.filter((f) => f !== 'inbox.return'), onToolCall: () => ({ content: [], messages: ['From the daemon'] }) });
  const h = await harness(daemon, { wake: () => 'failed' });
  await h.attach({ session: 's1', workspace: '/w' });
  daemon.drop();
  daemon.queueInbox('s1', { text: 'Held one', source: source('a1') });
  daemon.queueInbox('s1', { text: 'Held two', source: source('a1') });
  await until(() => daemon.calls.filter((c) => c.method === 'session.attach').length === 2);
  await new Promise((done) => setTimeout(done, 50));
  assert.equal(daemon.calls.some((c) => c.method === 'inbox.return'), false);
  // Another session's call is not given them.
  assert.deepEqual((await h.call('Artifact', { action: 'list' }, { session: 's2', workspace: '/w' })).messages, ['From the daemon']);
  assert.deepEqual((await h.call('Artifact', { action: 'list' }, { session: 's1', workspace: '/w' })).messages, ['Held one', 'Held two', 'From the daemon']);
  assert.deepEqual((await h.call('Artifact', { action: 'list' }, { session: 's1', workspace: '/w' })).messages, ['From the daemon']);
  daemon.drop();
  daemon.queueInbox('s1', { text: 'Held three', source: source('a1') });
  await until(() => daemon.calls.filter((c) => c.method === 'session.attach').length === 3);
  await new Promise((done) => setTimeout(done, 50));
  const before = daemon.calls.filter((c) => c.method === 'tools.call').length;
  assert.deepEqual(await h.call('ArtifactComments', { action: 'wait' }, { session: 's1', workspace: '/w' }), { messages: ['Held three'] });
  assert.equal(daemon.calls.filter((c) => c.method === 'tools.call').length, before, 'answered without waiting on the daemon');
});

test('wake: the callback answers the daemon; a slow or throwing one answers failed', async () => {
  const daemon = await fake();
  let mode: 'ok' | 'session' | 'slow' | 'throw' = 'ok';
  await harness(daemon, {
    wakeTimeoutMs: 50,
    wake: () => {
      if (mode === 'slow') return new Promise(() => undefined);
      if (mode === 'throw') throw new Error('boom');
      if (mode === 'session') return { status: 'resumed', session: 's9' };
      return 'drafted';
    },
  });
  assert.deepEqual(await daemon.wake({ session: 's1', text: 'hi' }), { status: 'drafted' });
  mode = 'session';
  assert.deepEqual(await daemon.wake({ session: 's1', text: 'hi' }), { status: 'resumed', session: 's9' });
  mode = 'slow';
  assert.deepEqual(await daemon.wake({ session: 's1', text: 'hi' }), { status: 'failed' });
  mode = 'throw';
  assert.deepEqual(await daemon.wake({ session: 's1', text: 'hi' }), { status: 'failed' });
});

test('wake: held goes to a daemon with wake.held as is, and as failed to one without it', async () => {
  const current = await fake();
  await harness(current, { wake: () => 'held' });
  assert.deepEqual(await current.wake({ session: 's1', text: 'hi' }), { status: 'held' });

  const older = await fake({ features: [] });
  await harness(older, { wake: () => 'held' });
  assert.deepEqual(await older.wake({ session: 's1', text: 'hi' }), { status: 'failed' }, 'an older daemon would not know held');
});

test('wake: what wake held on a re-attach goes back to the inbox', async () => {
  const daemon = await fake();
  const seen: string[] = [];
  const h = await harness(daemon, { wake: (params) => (seen.push(params.text), 'held') });
  await h.attach({ session: 's1', workspace: '/w' });
  daemon.drop();
  daemon.queueInbox('s1', { text: 'Held while away', source: source('a1') });
  const returned = (await daemon.waitFor('inbox.return')).params as { messages: Array<{ text: string }> };
  assert.deepEqual(seen, ['Held while away']);
  assert.deepEqual(returned.messages.map((m) => m.text), ['Held while away']);
});

test('open: host.open goes to the open callback', async () => {
  const daemon = await fake();
  const asked: unknown[] = [];
  await harness(daemon, { open: (request) => (asked.push(request), request.title !== 'no') });
  assert.deepEqual(await daemon.open({ url: artifactUrl('a1'), session: 's1', title: 'Deck', view: 'v1', embed_url: 'http://x/embed' }), { opened: true });
  assert.deepEqual(asked[0], { session: 's1', url: artifactUrl('a1'), viewUrl: `${daemon.url}/a/a1`, embedUrl: 'http://x/embed', view: 'v1', title: 'Deck' });
  assert.deepEqual(await daemon.open({ url: artifactUrl('a1'), title: 'no' }), { opened: false });
});

test('startSession: hello declares caps.sessions.start, and session.start goes to the callback', async () => {
  const daemon = await fake();
  const asked: Array<{ text: string; artifact: { id: string; url: string; title: string; type: string; root: string } }> = [];
  let answer: { session?: string; workspace?: string } | false | void = { session: 's-new', workspace: 'w-new' };
  await harness(daemon, {
    startSession: (request) => {
      asked.push(request);
      if (request.text === 'throw') throw new Error('the app is busy');
      return answer;
    },
  });
  assert.deepEqual(daemon.hellos[0]!.caps, { sessions: { start: true } });
  assert.deepEqual(daemon.hellos[0]!.profile?.caps, { sessions: { start: true } });
  assert.ok(HARNESS_FEATURES.includes('session.start'));

  const artifact = { id: 'a7', url: artifactUrl('a7'), title: 'Deck', type: 'slides', root: join(daemon.home, 'deck') };
  assert.deepEqual(await daemon.startSession({ text: 'Make a deck', artifact }), { started: true, session: 's-new', workspace: 'w-new' });
  assert.deepEqual(asked[0], { text: 'Make a deck', artifact });
  // No id known at once: started, and the session takes the artifact over itself.
  answer = undefined;
  assert.deepEqual(await daemon.startSession(), { started: true });
  assert.equal(asked[1]!.artifact.id, 'a1', 'the fake fills the artifact in');
  assert.match(asked[1]!.text, /open-artifacts:\/\/artifact\/a1/);
  answer = { session: '' };
  assert.deepEqual(await daemon.startSession(), { started: true }, 'an empty id is left out');
  // Not started: the callback said false, or threw.
  answer = false;
  assert.deepEqual(await daemon.startSession(), { started: false });
  assert.deepEqual(await daemon.startSession({ text: 'throw' }), { started: false });
});

test('host: install.request goes to onInstallRequest, whose answer goes back; without the callback nothing is asked', async () => {
  const declared = { title: 'My App', types: { builtins: ['docs'] }, marketplaces: { default: [{ name: 'my-app', source: '/templates' }] } };
  const daemon = await fake({ host: { harness: 'test-app', ...declared }, onInstallAnswer: (request, answer) => (request.name === 'Broken' && answer === 'install' ? { state: 'failed', code: 'unavailable', message: 'no network' } : answer === 'install' ? { state: 'installed', type: 'report' } : { state: 'declined' }) });
  const asked: string[] = [];
  const h = await harness(daemon, {
    host: {
      ...declared,
      onInstallRequest: ({ name }) => {
        asked.push(name);
        if (name === 'Throws') throw new Error('the window is closed');
        return name === 'Yes' || name === 'Broken' ? 'install' : name === 'No' ? 'decline' : undefined;
      },
    },
  });
  assert.equal(daemon.hellos[0]!.caps?.installs, true);
  // Answered at once by the app's own rule.
  assert.equal(await (await daemon.installRequest({ name: 'Yes' })).answer, 'install');
  assert.equal(await (await daemon.installRequest({ name: 'No' })).answer, 'decline');
  assert.deepEqual(await h.templates.requests(), []);
  // Nothing given back: it waits until the app says so, and the outcome is the app's to show.
  const later = await daemon.installRequest({ name: 'Later' });
  await daemon.installRequest({ name: 'Throws', id: 'ins_throws' });
  assert.deepEqual((await h.templates.requests()).map((r) => r.name), ['Later', 'Throws']);
  // Sent again on this connection (another session needs it too): the app shows it already.
  await daemon.installRequest({ name: 'Later', id: later.request.id });
  assert.deepEqual(await h.templates.answer(later.request.id, 'install'), { state: 'installed', type: 'report' });
  assert.deepEqual(await h.templates.answer('ins_throws', 'decline'), { state: 'declined' });
  // A failed install leaves the request waiting.
  await (await daemon.installRequest({ name: 'Broken' })).answer;
  assert.deepEqual((await h.templates.requests()).map((r) => r.name), ['Broken']);
  assert.deepEqual(asked, ['Yes', 'No', 'Later', 'Throws', 'Broken']);

  const quiet = await fake({ host: { harness: 'test-app', ...declared } });
  const none = await harness(quiet, { host: declared });
  assert.equal(quiet.hellos[0]!.caps?.installs, undefined);
  await assert.rejects(quiet.installRequest(), (error: Error & { rpcCode?: number }) => error.rpcCode === RPC_ERRORS.methodNotFound);
  assert.deepEqual(await none.templates.requests(), [], 'no agent waits for an app that asks nobody');
  assert.equal(quiet.calls.filter((c) => c.method === 'install.requests').length, 0);
});

test('host: a daemon in this process that goes by other limits is refused, not used without them', async () => {
  const daemon = await fake({ host: { harness: 'test-app', title: 'My App' } });
  const h = await createHarness({ harness: 'test-app', home: daemon.home, host: { title: 'My App', types: { builtins: ['docs'] } }, log: () => undefined });
  try {
    await assert.rejects(h.ready(), (error: Error & { code?: string }) => error.code === 'unsupported' && /in this process/.test(error.message));
  } finally {
    h.close();
  }
  assert.equal(daemon.hellos.length, 0);
});

test('host: a host.json left in the shared home counts for nothing: the daemon there does not read one', () => {
  const home = mkdtempSync(join(tmpdir(), 'open-artifacts-shared-'));
  const at = join(home, '.agents', 'open-artifacts');
  mkdirSync(at, { recursive: true });
  writeFileSync(join(at, 'host.json'), '{ not json');
  const before = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
  try {
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    assert.equal(hostDigest(at), null);
    assert.equal(servesHost({}, at), true);
    assert.equal(hostProblem(at), null);
  } finally {
    for (const [name, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
  assert.ok(hostDigest(at), 'any other home');
});

test('startSession: without the callback the cap is not claimed and session.start is an unknown method', async () => {
  const daemon = await fake();
  await harness(daemon, { caps: { sessions: { start: true }, tools: 'native' } });
  assert.deepEqual(daemon.hellos[0]!.caps, { tools: 'native' });
  await assert.rejects(daemon.startSession(), (error: Error & { rpcCode?: number }) => error.rpcCode === RPC_ERRORS.methodNotFound);
});

test('sessionModels: hello declares caps.sessions.models next to start, session.models goes to the callback, and startSession gets the pick', async () => {
  const daemon = await fake();
  const listed = { models: [{ id: 'opus', label: 'Opus', group: 'Anthropic', efforts: [{ id: 'high', label: 'High' }], defaultEffort: 'high' }], default: { model: 'opus', effort: 'high' } };
  let models: unknown = listed;
  const asked: Array<{ text: string; model?: string; effort?: string }> = [];
  const logged: string[] = [];
  await harness(daemon, {
    log: (line) => void logged.push(line),
    startSession: ({ text, artifact: _artifact, ...picked }) => {
      asked.push({ text, ...picked });
      return { session: 's-new' };
    },
    sessionModels: () => {
      if (models === 'throw') throw new Error('the model list is loading');
      return models as never;
    },
  });
  assert.deepEqual(daemon.hellos[0]!.caps, { sessions: { start: true, models: true } });
  assert.deepEqual(daemon.hellos[0]!.profile?.caps, { sessions: { start: true, models: true } });
  assert.ok(HARNESS_FEATURES.includes('session.models'));

  assert.deepEqual(await daemon.sessionModels(), listed);
  // A throw, or an answer with no list of models, is no models: the person starts on the app's default.
  models = 'throw';
  assert.deepEqual(await daemon.sessionModels(), { models: [] });
  assert.ok(logged.some((line) => /session\.models: the model list is loading/.test(line)), logged.join('\n'));
  models = undefined;
  assert.deepEqual(await daemon.sessionModels(), { models: [] });
  models = { models: 'opus' };
  assert.deepEqual(await daemon.sessionModels(), { models: [] });

  // What the person picked reaches startSession; nothing picked (or an empty id) adds no key, and an effort alone is dropped.
  assert.deepEqual(await daemon.startSession({ text: 'Both', model: 'opus', effort: 'high' }), { started: true, session: 's-new' });
  await daemon.startSession({ text: 'Model' , model: 'opus' });
  await daemon.startSession({ text: 'Neither' });
  await daemon.startSession({ text: 'Empty', model: '', effort: '' });
  await daemon.startSession({ text: 'Effort alone', effort: 'high' });
  assert.deepEqual(asked, [{ text: 'Both', model: 'opus', effort: 'high' }, { text: 'Model', model: 'opus' }, { text: 'Neither' }, { text: 'Empty' }, { text: 'Effort alone' }]);
});

test('sessionModels: without startSession it is ignored: no cap, and session.models is an unknown method', async () => {
  const daemon = await fake();
  await harness(daemon, { sessionModels: () => ({ models: [{ id: 'opus', label: 'Opus' }] }), caps: { sessions: { start: true, models: true }, tools: 'native' } });
  assert.deepEqual(daemon.hellos[0]!.caps, { tools: 'native' });
  await assert.rejects(daemon.sessionModels(), (error: Error & { rpcCode?: number }) => error.rpcCode === RPC_ERRORS.methodNotFound);
  await assert.rejects(daemon.startSession(), (error: Error & { rpcCode?: number }) => error.rpcCode === RPC_ERRORS.methodNotFound);

  // startSession alone claims start only (also when options.caps says models), and session.models is not answered.
  const other = await fake();
  await harness(other, { startSession: () => undefined, caps: { sessions: { start: true, models: true } } });
  assert.deepEqual(other.hellos[0]!.caps, { sessions: { start: true } });
  await assert.rejects(other.sessionModels(), (error: Error & { rpcCode?: number }) => error.rpcCode === RPC_ERRORS.methodNotFound);
});

test('tools: the daemon’s when connected, the bundled definitions when not', async () => {
  const mine = [{ name: 'Artifact', description: 'mine', inputSchema: { type: 'object' as const, properties: {} } }];
  const daemon = await fake({ tools: mine as never });
  const h = await harness(daemon);
  assert.deepEqual(await h.tools(), mine);
  const home = mkdtempSync(join(tmpdir(), 'oa-kit-home-'));
  const offline = await createHarness({ harness: 'offline-app', home, autoStart: false, reconnect: { minMs: 5000 } });
  open.unshift(offline);
  const tools = await offline.tools();
  assert.deepEqual(
    tools.map((t) => t.name),
    TOOL_DEFINITIONS.map((t) => t.name),
  );
  assert.notEqual(tools[0], TOOL_DEFINITIONS[0], 'a copy, not the shared definitions');
});

test('call, wrote, open: go to the daemon with the caller', async () => {
  const daemon = await fake({ onToolCall: (name, args) => ({ content: [{ type: 'text', text: `${name}:${JSON.stringify(args)}` }] }) });
  const h = await harness(daemon);
  const result = await h.call('Artifact', { action: 'list' }, { session: 's1' });
  assert.deepEqual(result.content, [{ type: 'text', text: 'Artifact:{"action":"list"}' }]);
  assert.deepEqual((await daemon.waitFor('tools.call')).params, { name: 'Artifact', arguments: { action: 'list' }, caller: { session: 's1' } });
  await h.wrote(['/w/a.html'], { session: 's1' });
  assert.deepEqual((await daemon.waitFor('agent.wrote')).params, { paths: ['/w/a.html'], caller: { session: 's1' } });
  assert.equal((await h.open(artifactUrl('a1'), { session: 's1' })).view_url, `${daemon.url}/a/a1`);
});

test('owns: a call about an open-artifacts:// link', async () => {
  const daemon = await fake();
  const h = await harness(daemon);
  assert.equal(h.owns({ action: 'publish', type_url: 'open-artifacts://type/slides' }), true);
  assert.equal(h.owns({ action: 'read', url: ' open-artifacts://artifact/a1' }), true);
  assert.equal(h.owns({ action: 'read', url: 'https://claude.ai/artifact/x' }), false);
  // A link as written before the rename, still in a transcript.
  assert.equal(h.owns({ action: 'read', url: 'open-artifact://artifact/a1' }), true);
  assert.equal(h.owns({ action: 'publish', type_url: 'open-artifact://type/slides' }), true);
  assert.equal(h.owns({ action: 'list' }), false);
  assert.equal(h.owns(null), false);
});

test('viewUrl: the local Shell page, also when published (publicUrl is the site); null when unknown', async () => {
  const daemon = await fake();
  const h = await harness(daemon);
  daemon.setArtifact({ id: 'art_aaaaaaaaa1' });
  daemon.setArtifact({ id: 'art_aaaaaaaaa2', remote: { url: 'https://site.example/art_aaaaaaaaa2' } as never });
  assert.equal(await h.viewUrl(artifactUrl('art_aaaaaaaaa1')), `${daemon.url}/a/art_aaaaaaaaa1`);
  assert.equal(await h.viewUrl(artifactUrl('art_aaaaaaaaa2')), `${daemon.url}/a/art_aaaaaaaaa2`);
  assert.equal(await h.publicUrl(artifactUrl('art_aaaaaaaaa2')), 'https://site.example/art_aaaaaaaaa2');
  assert.equal(await h.publicUrl(artifactUrl('art_aaaaaaaaa1')), null);
  assert.equal(await h.viewUrl(artifactUrl('art_nopenopeno')), null);
});

test("on('artifact'): created, updated and removed, with the owning session of this harness", async () => {
  const daemon = await fake();
  const h = await harness(daemon);
  const reports: ArtifactReport[] = [];
  const stop = h.on('artifact', (report) => reports.push(report));
  await daemon.waitFor('subscribe');
  daemon.setArtifact({
    id: 'a1',
    title: 'Deck',
    type: 'slides',
    thumbnail: 'v7',
    owner: { harness: 'test-app', session: 's1', workspace: '/w', live: true, status: 'idle' },
  });
  daemon.setArtifact({ id: 'old', title: 'Old', createdAt: '2020-01-01T00:00:00.000Z', owner: { harness: 'other-app', session: 'x', workspace: '/w', live: true, status: 'idle' } });

  daemon.emit({ type: 'artifacts/changed', id: 'a1', author: 'agent', paths: ['index.html'] });
  await until(() => reports.length === 1);
  assert.equal(reports[0]!.change, 'created');
  assert.equal(reports[0]!.session, 's1');
  assert.equal(reports[0]!.workspace, '/w');
  assert.equal(reports[0]!.author, 'agent');
  assert.deepEqual(reports[0]!.paths, ['index.html']);
  assert.equal(reports[0]!.artifact.url, artifactUrl('a1'));
  assert.equal(reports[0]!.artifact.viewUrl, `${daemon.url}/a/a1`);
  assert.equal(reports[0]!.artifact.thumbnail, `${daemon.url}/api/open-artifacts.artifacts.thumbnail?id=a1&v=v7`);

  daemon.emit({ type: 'artifacts/changed', id: 'a1' });
  await until(() => reports.length === 2);
  assert.equal(reports[1]!.change, 'updated');

  daemon.emit({ type: 'artifacts/changed', id: 'old' });
  await until(() => reports.length === 3);
  assert.equal(reports[2]!.change, 'updated', 'made before the kit followed: not a creation');
  assert.equal(reports[2]!.session, null, 'not one of this harness’s sessions');

  daemon.removeArtifact('a1');
  daemon.emit({ type: 'artifacts/changed', id: 'a1', removed: true });
  await until(() => reports.length === 4);
  assert.equal(reports[3]!.change, 'removed');
  assert.equal(reports[3]!.artifact.title, 'Deck');
  assert.equal(reports[3]!.artifact.viewUrl, null);

  stop();
  await until(() => daemon.calls.some((c) => c.method === 'subscribe' && (c.params as { on: boolean }).on === false));
});

test("on('event'): every event the daemon sends", async () => {
  const daemon = await fake();
  const h = await harness(daemon);
  const events: unknown[] = [];
  h.on('event', (event) => events.push(event));
  await daemon.waitFor('subscribe');
  daemon.emit({ type: 'types/changed' } as never);
  await until(() => events.length === 1);
  assert.deepEqual(events, [{ type: 'types/changed' }]);
});

test('HarnessClient: the low-level connection sends protocols and normalizes features', async () => {
  const daemon = await fake();
  const client = new HarnessClient({ harness: 'raw-app', autoStart: false, daemon: { home: daemon.home } });
  open.unshift(client);
  const hello = await client.connect();
  assert.deepEqual(hello.features, [...HARNESS_FEATURES], 'the fake lists what the real daemon lists');
  assert.deepEqual(daemon.hellos[0]!.protocols, { min: 1, max: PROTOCOL_MAX });
  assert.ok(JSON.parse(readFileSync(join(daemon.home, 'daemon.json'), 'utf8')).token);
});

test('fake daemon: a daemon that lists no features is played with features: []', async () => {
  const daemon = await fake({ features: [] });
  const client = new HarnessClient({ harness: 'old-app', autoStart: false, daemon: { home: daemon.home } });
  open.unshift(client);
  assert.deepEqual((await client.connect()).features, []);
});

test('fake daemon: skill.get renders the protocol template for the caps; commands.list gives an entry per type', async () => {
  const daemon = await fake({ types: [{ id: 'slides', title: 'Slides', description: 'Decks.' }, { id: 'docs', title: 'Docs' }] });
  const h = await harness(daemon, { agentName: 'Example', caps: { tools: 'native', commands: { names: ['artifact'], menu: true } } });
  const dir = mkdtempSync(join(tmpdir(), 'oa-kit-skill-'));
  const installed = await h.installSkill({ dir, form: 'entry' });
  assert.equal(installed.source, 'daemon');
  const text = readFileSync(join(dir, 'artifact', 'SKILL.md'), 'utf8');
  assert.ok(text.includes(renderSkillBody({ command: 'artifact', agentName: 'Example', tools: 'native' }, 'entry')), 'the body is the protocol template for these caps');
  assert.match(text, /- `docs`: Docs\n- `slides`: Slides\. Decks\./);
  assert.deepEqual(
    (await h.commands()).map((c) => c.text),
    ['/artifact docs ', '/artifact slides '],
  );
  const skill = (await h.client.request('skill.get', { command: 'other' })) as { name: string; etag: string };
  assert.equal(skill.name, 'other');
  assert.ok(skill.etag);
});

test('fake daemon: skill.get and commands.list are overridable by the test', async () => {
  const daemon = await fake({
    onSkill: (params) => ({ name: params.command ?? 'x', description: 'd', argumentHint: 'h', body: '# Mine\n', version: '1', etag: 'e1' }),
    onCommands: () => ({ commands: [{ text: '/x mine ', type: 'mine', title: 'Mine', description: '' }] }),
  });
  const h = await harness(daemon);
  assert.equal(((await h.client.request('skill.get', { command: 'x' })) as { body: string }).body, '# Mine\n');
  assert.deepEqual((await h.commands()).map((c) => c.type), ['mine']);
});

test('runtime: status and update go to the daemon; without the feature they are unsupported', async () => {
  const asked: Array<string | undefined> = [];
  const daemon = await fake({
    version: '1.2.0',
    runtimeStatus: { pin: '^1' },
    onRuntimeUpdate: (version) => (asked.push(version), { installed: version ?? '1.3.0', pending: true, message: 'Installed.' }),
  });
  const h = await harness(daemon, { runtime: { dir: '/opt/oa', version: '1.2.0' } });
  const status = await h.runtime.status();
  assert.equal(status.running, '1.2.0');
  assert.equal(status.pin, '^1');
  assert.deepEqual(status.runtimes.map((r) => r.dir), ['/opt/oa']);
  assert.deepEqual(await h.runtime.update(), { installed: '1.3.0', pending: true, message: 'Installed.' });
  assert.equal((await h.runtime.update('1.4.0')).installed, '1.4.0');
  assert.deepEqual(asked, [undefined, '1.4.0']);

  const old = await fake({ features: [] });
  const h2 = await harness(old);
  await assert.rejects(h2.runtime.status(), (error: { code?: string }) => error.code === 'unsupported');
  await assert.rejects(h2.runtime.update(), (error: { code?: string }) => error.code === 'unsupported');
  assert.ok(!old.calls.some((c) => c.method.startsWith('runtime.')));
});
