/**
 * The site hub's event sockets (`hub-sockets.ts`) across a hibernation: the object's memory is discarded while its
 * sockets stay open, and the next event runs its constructor again.
 *
 * The object's state is a fake of the platform's: `acceptWebSocket` keeps the socket with its tags, `getWebSockets`
 * lists those still open, a socket keeps its attachment (structured-cloned, at most 16 KiB), and the time the platform
 * last answered a `ping` is set by the test. A hibernation is a new {@link SiteHub} on the same state and storage.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Catalog, type HostConfig } from '@openartifactsai/host';
import { EVENT_SOCKET_REVOKED } from '@openartifactsai/protocol';
import { d1Driver, ensureMigrated } from '../src/d1.ts';
import { EVENTS_PATH, LINK_EVENTS_PATH, SiteHub, type HubStorage } from '../src/hub.ts';
import { HUB_STREAMS_TABLE, LIBRARY_SOCKET_MAX_MS, SOCKET_SILENT_MS } from '../src/hub-sockets.ts';
import { fakeD1 } from './d1-fake.ts';
import { testStorage } from './sqlite.ts';

const KEYS = ['s'.repeat(40)];
const ORIGIN = 'http://localhost:8787';
const config: HostConfig = {
  appOrigin: ORIGIN,
  contentOrigin: 'http://{id}.content.localhost:8787',
  signingKeys: KEYS,
  auth: [{ kind: 'owner-key' }],
  owners: [],
  signup: 'invite',
  linkMaxRole: 'editor',
  publicAccess: true,
};

/** The server end of a pair, as the platform's hibernatable WebSocket. */
class FakeSocket {
  sent: Array<Record<string, any>> = [];
  closed: { code: number; reason: string } | null = null;
  readyState = 1;
  tags: string[] = [];
  ponged: Date | null = null;
  attachment: unknown = null;
  serializeAttachment(value: unknown): void {
    if (this.closed) throw new Error('closed');
    if (Buffer.byteLength(JSON.stringify(value)) > 16_384) throw new Error('attachment over 16 KiB');
    this.attachment = structuredClone(value);
  }
  deserializeAttachment(): unknown {
    return structuredClone(this.attachment);
  }
  send(message: string): void {
    if (this.closed) throw new Error('closed');
    this.sent.push(JSON.parse(message));
  }
  close(code = 1000, reason = ''): void {
    this.closed ??= { code, reason };
    this.readyState = 2;
  }
}

async function site() {
  const driver = d1Driver(fakeD1());
  await ensureMigrated(driver, {});
  const catalog = new Catalog(driver, { signingKeys: KEYS });
  const ada = await catalog.createUser({ name: 'Ada' });
  const bob = await catalog.createUser({ name: 'Bob' });
  const board = await catalog.createArtifact({ type: 'whiteboard', title: 'Retro', ownerUser: ada.id });
  const bobs = await catalog.createArtifact({ type: 'whiteboard', title: 'Bob only', ownerUser: bob.id });
  const sql = testStorage().sql;
  const storage: HubStorage = { sql, getAlarm: async () => null, setAlarm: async () => undefined };
  const sockets: FakeSocket[] = [];
  const state = {
    acceptWebSocket(ws: unknown, tags: string[] = []) {
      assert.ok(tags.every((tag) => tag.length <= 256));
      (ws as FakeSocket).tags = tags;
      sockets.push(ws as FakeSocket);
    },
    getWebSockets: (tag?: string) => sockets.filter((ws) => ws.readyState !== 3 && (!tag || ws.tags.includes(tag))),
    getWebSocketAutoResponseTimestamp: (ws: unknown) => (ws as FakeSocket).ponged,
  };
  const clock = { ahead: 0 };
  const told: string[] = [];
  /** An instance of the hub: the first, or the one the platform makes when something wakes it. */
  const wake = () =>
    new SiteHub({
      config,
      catalog: async () => catalog,
      log: (line) => assert.fail(line),
      storage,
      sockets: state,
      clock: () => Date.now() + clock.ahead,
      pair: () => [{}, new FakeSocket()] as never,
      upgraded: () => new Response(null, { status: 204, headers: { 'x-upgraded': '1' } }),
      notifyRoom: async (room) => void told.push(room),
    });
  const open = async (hub: SiteHub, path: string, headers: Record<string, string>): Promise<FakeSocket> => {
    const before = sockets.length;
    const answer = await hub.fetch(new Request(`${ORIGIN}${path}`, { headers: { upgrade: 'websocket', ...headers } }));
    assert.equal(answer.headers.get('x-upgraded'), '1', `HTTP ${answer.status}: ${await answer.text()}`);
    return sockets[before]!;
  };
  const token = (userId: string) => catalog.issueAgentToken({ userId, label: 'laptop', scopes: ['link'], accessTtlMs: 3600_000, refreshTtlMs: 86400_000 });
  const cookie = async (userId: string) => `oa_session=${(await catalog.createSession({ userId, ttlMs: 3_600_000 })).token}`;
  /** The other side went away, and the platform tells the instance that is there. */
  const leave = (hub: SiteHub, ws: FakeSocket): void => {
    ws.readyState = 3;
    hub.socketClosed(ws);
  };
  const link = async (hub: SiteHub, accessToken: string, after = '') => open(hub, `${LINK_EVENTS_PATH}${after && `?after=${after}`}`, { authorization: `Bearer ${accessToken}` });
  const wakeRow = (id: string, user: string, text: string) => catalog.appendOutbox({ artifactId: id, toUser: user, kind: 'wake', payload: { requests: [{ text }] } });
  return { catalog, ada, bob, board, bobs, clock, told, wake, open, token, cookie, leave, link, wakeRow, sql };
}

async function until(check: () => boolean, what: string, ms = 3000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error(`Not within ${ms} ms: ${what}`);
    await new Promise((done) => setTimeout(done, 10));
  }
}
const quiet = (): Promise<void> => new Promise((done) => setTimeout(done, 80));

test('a linked computer is sent what waits, and after the hub slept what comes, each once', async () => {
  const { ada, board, wake, token, link, wakeRow, told } = await site();
  const { accessToken } = await token(ada.id);
  await wakeRow(board.id, ada.id, 'before');
  const first = wake();
  first.online(ada.id, board.id);
  const ws = await link(first, accessToken);
  await until(() => ws.sent.length === 1, 'the waiting wake');
  assert.equal(ws.sent[0]!.requests[0].text, 'before');
  assert.match(ws.sent[0]!.id, /^\d+$/);
  assert.deepEqual(told, [board.id], 'the room hears that the computer came');
  await quiet();

  const second = wake();
  assert.equal(second.isOnline(ada.id), true, 'the computer is still connected');
  await wakeRow(board.id, ada.id, 'after');
  second.emit('outbox', { userId: ada.id });
  await until(() => ws.sent.length === 2, 'the wake after the sleep');
  assert.equal(ws.sent[1]!.requests[0].text, 'after');
  second.emit('outbox', { userId: ada.id });
  await quiet();
  assert.equal(ws.sent.length, 2, 'nothing is sent twice');
  assert.deepEqual(told, [board.id], 'no page sees the computer come again');
  assert.equal(second.stats().links, 1);
});

test("a person's edit becomes an event for their computer in an instance that was just made", async () => {
  const { ada, board, wake, token, link } = await site();
  const { accessToken } = await token(ada.id);
  const ws = await link(wake(), accessToken);
  const hub = wake();
  await hub.feedReady();
  hub.emit('artifact-touched', { id: board.id, author: 'owner', paths: ['db/edited'] });
  await until(() => ws.sent.length === 1, 'the edit');
  assert.deepEqual([ws.sent[0]!.type, ws.sent[0]!.paths], ['files', ['db/edited']]);
});

test('two computers, one on a socket and one on a stream, each hear a wake; one an MCP call took goes to neither', async () => {
  const { catalog, ada, board, wake, token, link, wakeRow } = await site();
  const { accessToken } = await token(ada.id);
  const hub = wake();
  const ws = await link(hub, accessToken);
  const stream = await hub.fetch(new Request(`${ORIGIN}${LINK_EVENTS_PATH}`, { headers: { authorization: `Bearer ${accessToken}` } }));
  const reader = stream.body!.getReader();
  let text = '';
  const reading = (async () => {
    for (;;) {
      const step = await reader.read();
      if (step.done) return;
      text += new TextDecoder().decode(step.value);
    }
  })();
  assert.equal(hub.stats().links, 2);
  const taken = await wakeRow(board.id, ada.id, 'taken by MCP');
  assert.equal(await catalog.claimOutbox(taken.id, ada.id, 'mcp'), true);
  await wakeRow(board.id, ada.id, 'for both');
  hub.emit('outbox', { userId: ada.id });
  try {
    await until(() => ws.sent.length === 1 && /for both/.test(text), 'the wake on both');
    await quiet();
    assert.equal(ws.sent.length, 1);
    assert.doesNotMatch(text, /taken by MCP/);
  } finally {
    await reader.cancel();
    await reading;
  }
});

test('news goes to each computer but the one it came from, and what one of them acknowledges or skips is gone for that one alone', async () => {
  const { catalog, ada, board, wake, token, link, wakeRow } = await site();
  const one = await token(ada.id);
  const two = await token(ada.id);
  const hub = wake();
  await hub.feedReady();
  const first = await link(hub, one.accessToken);
  const second = await link(hub, two.accessToken);
  hub.emit('artifact-touched', { id: board.id, author: 'owner', paths: ['db/by-one'], from: one.token.id });
  await until(() => second.sent.length === 1, 'the edit of the first computer at the second');
  assert.deepEqual([second.sent[0]!.type, second.sent[0]!.paths], ['files', ['db/by-one']]);
  hub.emit('artifact-touched', { id: board.id, author: 'owner', paths: ['db/by-page'] });
  await until(() => first.sent.length === 1 && second.sent.length === 2, 'the edit of a page at both');
  assert.deepEqual(first.sent[0]!.paths, ['db/by-page']);
  const wakeId = (await wakeRow(board.id, ada.id, 'for one of them')).id;
  hub.emit('outbox', { userId: ada.id });
  await until(() => first.sent.length === 2 && second.sent.length === 3, 'the wake at both');

  // The first has them all; the second does not have the artifact.
  await catalog.ackOutbox(ada.id, first.sent.map((e) => Number(e.id)), { computer: one.token.id });
  const again = async (accessToken: string): Promise<Array<{ type: string }>> => {
    const ws = await link(hub, accessToken);
    await quiet();
    return ws.sent as Array<{ type: string }>;
  };
  assert.deepEqual(await again(one.accessToken), []);
  assert.deepEqual((await again(two.accessToken)).map((e) => e.type), ['files', 'files'], 'its own news still waits; the wake is taken for all');
  await catalog.ackOutbox(ada.id, [], { computer: two.token.id, skip: second.sent.map((e) => Number(e.id)) });
  assert.deepEqual(await again(two.accessToken), []);
  assert.ok(wakeId > 0);
});

test('a wake claimed by an instance that ended before it was sent goes out with the next instance', async () => {
  const { catalog, ada, board, wake, token, link, wakeRow } = await site();
  const { accessToken } = await token(ada.id);
  const ws = await link(wake(), accessToken);
  await quiet();
  const row = await wakeRow(board.id, ada.id, 'cut short');
  assert.equal(await catalog.claimOutbox(row.id, ada.id, 'link'), true);
  ws.attachment = { ...(ws.attachment as object), busy: true };
  wake();
  await until(() => ws.sent.length === 1, 'the wake');
  assert.equal(ws.sent[0]!.requests[0].text, 'cut short');
  await until(() => !(ws.attachment as { busy?: boolean }).busy, 'the delivery to be over');
});

test('a computer whose token was revoked hears nothing more, and counts as gone', async () => {
  const { catalog, ada, board, wake, token, link, wakeRow, told } = await site();
  const issued = await token(ada.id);
  const first = wake();
  first.online(ada.id, board.id);
  const ws = await link(first, issued.accessToken);
  await quiet();
  await catalog.revokeAgentToken(issued.token.id);
  await wakeRow(board.id, ada.id, 'not for it');
  const second = wake();
  second.emit('outbox', { userId: ada.id });
  await until(() => ws.closed !== null, 'the close');
  assert.equal(ws.closed!.code, EVENT_SOCKET_REVOKED);
  assert.deepEqual(ws.sent, []);
  assert.equal(second.isOnline(ada.id), false);
  assert.deepEqual(told, [board.id, board.id], 'the room hears it come and go');
});

test('a computer that leaves, or falls silent, is offline, and the rooms that asked hear it', async () => {
  const { ada, board, wake, token, link, leave, told, clock } = await site();
  const { accessToken } = await token(ada.id);
  const one = await link(wake(), accessToken);
  const two = await link(wake(), accessToken);
  await quiet();
  wake().online(ada.id, board.id);
  leave(wake(), one);
  assert.deepEqual(told, [], 'the other computer is still there');
  clock.ahead = SOCKET_SILENT_MS - 5_000;
  two.ponged = new Date(Date.now() + clock.ahead);
  clock.ahead *= 1.5;
  assert.equal(wake().online(ada.id), true, 'it answered lately');
  clock.ahead *= 2;
  const hub = wake();
  assert.equal(hub.online(ada.id), false);
  assert.ok(two.closed);
  assert.deepEqual(told, [board.id]);
  // The platform's own word that it closed changes nothing more.
  leave(hub, two);
  assert.deepEqual(told, [board.id]);
});

test('a handshake without a working Link token is refused, and a page of another site gets no Library socket', async () => {
  const { ada, wake, cookie, sql } = await site();
  const hub = wake();
  const ask = async (path: string, headers: Record<string, string>) => (await hub.fetch(new Request(`${ORIGIN}${path}`, { headers: { upgrade: 'websocket', ...headers } }))).status;
  const session = await cookie(ada.id);
  assert.equal(await ask(LINK_EVENTS_PATH, {}), 401);
  assert.equal(await ask(LINK_EVENTS_PATH, { cookie: session, origin: ORIGIN }), 401);
  assert.equal(await ask(LINK_EVENTS_PATH, { authorization: 'Bearer nope' }), 401);
  for (const origin of ['http://evil.example', 'http://art-x.content.localhost:8787', 'null', '']) {
    assert.equal(await ask(EVENTS_PATH, { cookie: session, ...(origin ? { origin } : {}) }), 403, `Origin: ${origin || 'absent'}`);
  }
  assert.equal(hub.stats().sockets, 0);
  assert.equal(sql.exec(`SELECT id FROM ${HUB_STREAMS_TABLE}`).toArray().length, 0);
});

test('a page hears of the artifacts it may see after the hub slept, and that it lost one; its record goes with it', async () => {
  const { catalog, ada, bob, board, bobs, wake, open, cookie, leave, sql } = await site();
  const shared = await catalog.createArtifact({ type: 'whiteboard', title: 'Shared', ownerUser: ada.id, generalAccess: 'public' });
  const adas = await open(wake(), EVENTS_PATH, { cookie: await cookie(ada.id), origin: ORIGIN });
  const bobsPage = await open(wake(), EVENTS_PATH, { cookie: await cookie(bob.id), origin: ORIGIN });

  let hub = wake();
  hub.emit('artifact-touched', { id: board.id, author: 'owner', paths: ['db/x'] });
  hub.emit('artifact-changed', { id: shared.id });
  hub.emit('folders-changed', { id: 'fld_x' });
  await until(() => adas.sent.length === 3 && bobsPage.sent.length === 2, 'the events');
  assert.deepEqual(adas.sent.find((event) => event.id === board.id), { type: 'artifacts/changed', id: board.id, author: 'owner', paths: ['db/x'] });
  assert.ok(!bobsPage.sent.some((event) => event.id === board.id), "Bob does not hear of Ada's artifact");

  // Bob learned of the shared artifact in that instance; a later one tells him he lost it, once.
  await catalog.setGeneralAccess(shared.id, 'restricted');
  hub = wake();
  hub.emit('access-changed', { id: shared.id });
  await until(() => bobsPage.sent.length === 3, 'the loss');
  assert.deepEqual(bobsPage.sent[2], { type: 'artifacts/changed', id: shared.id, removed: true });
  hub = wake();
  hub.emit('access-changed', { id: shared.id });
  hub.emit('artifact-changed', { id: bobs.id });
  await until(() => bobsPage.sent.length === 4, "Bob's own artifact");
  assert.equal(bobsPage.sent[3]!.id, bobs.id);

  leave(hub, bobsPage);
  assert.equal(sql.exec(`SELECT id FROM ${HUB_STREAMS_TABLE}`).toArray().length, 1);
  // Closed by a deploy: no instance was told. The next one clears its record.
  adas.readyState = 3;
  assert.equal(wake().stats().sockets, 0);
  assert.equal(sql.exec(`SELECT id FROM ${HUB_STREAMS_TABLE}`).toArray().length, 0);
});

test('a page that has listened for an hour is asked to connect again with the cookies it has then', async () => {
  const { ada, board, wake, open, cookie, clock } = await site();
  const page = await open(wake(), EVENTS_PATH, { cookie: await cookie(ada.id), origin: ORIGIN });
  clock.ahead = LIBRARY_SOCKET_MAX_MS - 60_000;
  wake().emit('artifact-changed', { id: board.id });
  await until(() => page.sent.length === 1, 'the event');
  assert.equal(page.closed, null);
  clock.ahead = LIBRARY_SOCKET_MAX_MS + 60_000;
  wake().emit('artifact-changed', { id: board.id });
  await until(() => page.closed !== null, 'the close');
  assert.equal(page.sent.length, 2, 'the event itself still went');
});
