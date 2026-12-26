/**
 * Joined docs and workbooks pushed to a Node site (`store-pushes.ts`): real rooms, their type server and the Link
 * routes, with pages over HTTP. And what a write that fails halfway leaves.
 */

import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { createServer, request, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Duplex } from 'node:stream';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { LINK_API_PREFIX, STORE_ACTIONS } from '@openartifactsai/protocol';
import { runStoreAction } from '../../type-server/src/store-sync.ts';
import { Catalog } from '../src/core/catalog/catalog.ts';
import { HostEvents, type HostEventMap } from '../src/core/events.ts';
import { Router } from '../src/core/http.ts';
import { linkApiRoutes } from '../src/core/link/routes.ts';
import type { ArtifactRow, HostConfig, UserRecord } from '../src/core/types.ts';
import { dispatchByHost } from '../src/node/content.ts';
import { createArtifactFiles } from '../src/node/files.ts';
import { createLinkPresence, nodeLinkServices } from '../src/node/link.ts';
import { createRooms, type HostRooms } from '../src/node/rooms.ts';
import { openSqlite } from '../src/node/sqlite.ts';
import { b64, DOC, joined, pair, STORE_PUSHES, type PushHost, type PushSite } from './store-pushes.ts';

const KEYS = ['s'.repeat(40)];

describe('a joined store pushed to a Node site', () => {
  let dir: string;
  let front: Server;
  let port: number;
  let catalog: Catalog;
  let rooms: HostRooms;
  let ada: UserRecord;
  let stop: () => void;
  let link: Router;
  let token: string;
  let host: PushHost;
  let config: HostConfig;
  const touched: HostEventMap['artifact-touched'][] = [];
  const upgraded = new Set<Duplex>();
  const logged: string[] = [];

  const send = (row: ArtifactRow, method: string, path: string, body?: unknown, headers: Record<string, string> = {}): ReturnType<typeof request> => {
    const req = request({ host: '127.0.0.1', port, method, path, headers: { host: `${row.id.replace('_', '-')}.content.localhost:${port}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...headers } });
    req.end(body === undefined ? undefined : JSON.stringify(body));
    return req;
  };
  const call = (row: ArtifactRow, path: string, body: unknown): Promise<{ status: number; body: Record<string, unknown> }> =>
    new Promise((done, fail) => {
      send(row, 'POST', path, body)
        .on('error', fail)
        .on('response', (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (chunk: Buffer) => chunks.push(chunk));
          res.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf8');
            let parsed: Record<string, unknown> = { text };
            try {
              parsed = JSON.parse(text) as Record<string, unknown>;
            } catch {}
            done({ status: res.statusCode ?? 0, body: parsed });
          });
        });
    });

  const make = async (type: string, files: Record<string, string>): Promise<PushSite> => {
    const row = await catalog.createArtifact({ type, title: 'Plan', ownerUser: ada.id });
    const root = rooms.rootOf(row.id);
    await mkdir(root, { recursive: true });
    for (const [path, content] of Object.entries(files)) {
      await mkdir(dirname(join(root, path)), { recursive: true });
      await writeFile(join(root, path), Buffer.from(content, 'base64'));
    }
    const page = new URL((await rooms.pageFor(row, { kind: 'user', id: ada.id, name: ada.name, siteRole: ada.siteRole }, 'owner')).pageUrl).pathname;
    const api = async (route: string, body?: unknown): Promise<Response> =>
      link.handle(new Request(`${config.appOrigin}${LINK_API_PREFIX}${route}`, { method: body ? 'POST' : 'GET', headers: { authorization: `Bearer ${token}`, ...(body ? { 'content-type': 'application/json' } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) }), { config, catalog, now: () => new Date(), log: (line) => void logged.push(line) });
    return {
      id: row.id,
      page: (route, body = {}) => call(row, route.startsWith('/') ? route : `${page}${route}`, body),
      connect: () =>
        new Promise((done, fail) => {
          send(row, 'GET', `${page}_api/events?client=listening`, undefined, { origin: config.appOrigin, connection: 'Upgrade', upgrade: 'websocket', 'sec-websocket-key': 'bGlzdGVuaW5nLXBhZ2UtMQ==', 'sec-websocket-version': '13' })
            .on('error', fail)
            .on('response', (res) => fail(new Error(`no socket: ${res.statusCode}`)))
            .on('upgrade', (_res, socket) => {
              const chunks: Buffer[] = [];
              socket.on('data', (chunk: Buffer) => chunks.push(chunk));
              done(() => Buffer.concat(chunks).toString('latin1'));
            });
        }),
      async link(route, body) {
        const answer = await api(route, { id: row.id, ...body });
        return { status: answer.status, body: (await answer.json()) as Record<string, unknown> };
      },
      async files() {
        const { files: list } = (await (await api(`manifest?id=${row.id}`)).json()) as { files: Record<string, unknown> };
        const read = async (path: string): Promise<[string, string]> => [path, Buffer.from(await (await api(`files?id=${row.id}&path=${encodeURIComponent(path)}`)).arrayBuffer()).toString('base64')];
        return Object.fromEntries(await Promise.all(Object.keys(list).sort().map(read)));
      },
      async row() {
        const { title, change } = (await catalog.getArtifact(row.id))!;
        return { title, change: change! };
      },
      touched: () => touched.filter(({ id }) => id === row.id),
    };
  };

  before(async () => {
    dir = await mkdtemp(join(tmpdir(), 'open-artifacts-link-stores-'));
    const assets = join(dir, 'assets');
    await mkdir(join(assets, 'shell'), { recursive: true });
    await writeFile(join(assets, 'shell', 'index.html'), '<!doctype html><script>window.boot=/*__OPEN_ARTIFACTS_BOOT__*/null;</script>');
    let route: ReturnType<typeof dispatchByHost> | null = null;
    front = createServer((req, res) => (route ? route.request(req, res) : res.writeHead(503).end()));
    front.on('upgrade', (req, socket, head) => {
      upgraded.add(socket);
      socket.on('close', () => upgraded.delete(socket));
      route?.upgrade(req, socket, head);
    });
    await new Promise<void>((done) => front.listen(0, '127.0.0.1', done));
    ({ port } = front.address() as AddressInfo);
    config = { appOrigin: `http://localhost:${port}`, contentOrigin: `http://{id}.content.localhost:${port}`, signingKeys: KEYS, auth: [{ kind: 'owner-key' }], owners: [], signup: 'invite', linkMaxRole: 'editor', publicAccess: true };
    catalog = await Catalog.open(openSqlite(':memory:'), { signingKeys: KEYS });
    ada = await catalog.createUser({ name: 'Ada', email: 'ada@example.com', emailVerified: true });
    const issued = await catalog.issueAgentToken({ userId: ada.id, label: 'Laptop', scopes: ['link'], accessTtlMs: 3600_000 });
    token = issued.accessToken;

    const events = new HostEvents();
    events.on('artifact-touched', (payload) => void touched.push(payload));
    const presence = createLinkPresence({ onChange: () => undefined });
    rooms = await createRooms({ config, catalog, dataDir: join(dir, 'data'), assetsDir: assets, events, linkPresence: presence, changeWatch: { settleMs: 60, lookMs: 150 }, log: (line) => void logged.push(line) });
    route = dispatchByHost({ rooms, app: (_req, res) => res.writeHead(404).end('app') });
    const services = nodeLinkServices({ rooms, catalog, events, presence, archive: async () => new Response(null, { status: 404 }), version: '0.0.0-test' });
    ({ stop } = services);
    link = linkApiRoutes(new Router(), services);
    host = {
      make,
      merge: async (store, args) => (await runStoreAction(STORE_ACTIONS.merge, { store, root: dir }, { ...args })) as never,
      computer: { id: issued.token.id, label: 'Laptop' },
      owner: 'Ada',
      tooLargeLog: 64 * 1024 * 1024,
    };
  });

  after(async () => {
    stop?.();
    for (const socket of upgraded) socket.destroy();
    front.closeAllConnections();
    await new Promise<void>((done) => front.close(() => done()));
    await rooms.stop();
    await rm(dir, { recursive: true, force: true });
  });

  for (const { what, run } of STORE_PUSHES) it(what, () => run(host));

  it('a write that fails once the doc is in place fails the request, and the computer sends the rest again', async () => {
    const both = await pair(host, DOC);
    const { site } = both;
    await DOC.write(both.home, 'Written at home');
    const { writes } = await joined(host, DOC, both);
    const root = rooms.rootOf(site.id);
    const wrote: string[][] = [];
    const files = createArtifactFiles(() => root, {
      afterWrite: (_id, paths) => void wrote.push(paths),
      exclusive: (id, task) =>
        rooms.exclusive(id, (turn) =>
          task({
            async store(at) {
              const store = (await turn.store(at))!;
              return {
                ...store,
                apply(asked) {
                  const answer = store.apply(asked);
                  mkdirSync(join(root, 'notes.txt', 'in the way'), { recursive: true });
                  return answer;
                },
              };
            },
          }),
        ),
    });
    const notes = { path: 'notes.txt', content: b64('notes'), if_match: null };
    await assert.rejects(files.write(site.id, [notes, ...(writes as never[])], 'link', { atomic: true }));
    assert.deepEqual(wrote, [writes.map(({ path }) => path)], 'what is there is told');
    const now = await site.files();
    for (const { path, content } of writes) assert.equal(now[path], content ?? undefined);
    assert.deepEqual((await readdir(root)).filter((name) => name.startsWith('.tmp-')), []);
    await rm(join(root, 'notes.txt'), { recursive: true });

    // The daemon joins again: nothing of the doc is left to send.
    assert.deepEqual((await joined(host, DOC, both)).writes, []);
    assert.equal((await site.link('files', { atomic: true, writes: [notes] })).status, 200);
    assert.equal((await site.files())['notes.txt'], notes.content);
  });

  it('a request that is cut off writes nothing', async () => {
    const both = await pair(host, DOC);
    await DOC.write(both.home, 'Written at home');
    const { writes } = await joined(host, DOC, both);
    const before = await both.site.files();
    const text = JSON.stringify({ id: both.site.id, atomic: true, writes });
    const cut = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(Buffer.from(text.slice(0, -20)));
      },
      pull: (controller) => controller.error(new Error('the connection is gone')),
    });
    const init = { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: cut, duplex: 'half' } as RequestInit;
    const answer = await link.handle(new Request(`${config.appOrigin}${LINK_API_PREFIX}files`, init), { config, catalog, now: () => new Date(), log: () => undefined });
    assert.ok(answer.status >= 400, String(answer.status));
    assert.deepEqual(await both.site.files(), before);
  });
});
