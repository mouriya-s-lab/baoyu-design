/**
 * Joined docs and workbooks pushed to a Cloudflare site (`packages/host/test/store-pushes.ts`): the Worker's Link routes
 * and the room calls over an {@link ArtifactRoom} on the SQLite file system, with the catalog on the fake D1.
 *
 * `node:fs` is aliased to this package's file system as in `room-host.test.ts`.
 */
import assert from 'node:assert/strict';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { LINK_API_PREFIX, STORE_ACTIONS } from '@openartifactsai/protocol';
import { b64, DOC, pair, push, STORE_PUSHES, textOf, untouched, WORKBOOK, writesFrom, type PushHost, type PushSite } from '../../host/test/store-pushes.ts';
import { fakeD1 } from './d1-fake.ts';
import { testStorage } from './sqlite.ts';

const repo = join(fileURLToPath(new URL('.', import.meta.url)), '../../..');
const fsDir = join(repo, 'packages/host-cloudflare/src/fs/');
const repoUrl = pathToFileURL(repo).href;
const fsDirUrl = pathToFileURL(fsDir).href;
const editors = join(repo, 'dist/server');

const POSIX_ROOM = process.platform === 'win32' ? "the room's file system is POSIX, as in workerd, while the host code it runs joins paths with node:path, which is win32 on Windows" : false;

registerHooks({
  resolve(specifier, context, next) {
    const parent = context.parentURL ?? '';
    const aliased = parent.startsWith(repoUrl) && !parent.startsWith(fsDirUrl) && !parent.includes('/node_modules/') && !parent.includes('/packages/wasm-sheets/') && !parent.includes('/host-cloudflare/test/');
    if (aliased && (specifier === 'node:fs' || specifier === 'fs')) return { url: pathToFileURL(join(fsDir, 'index.ts')).href, shortCircuit: true };
    if (aliased && (specifier === 'node:fs/promises' || specifier === 'fs/promises')) return { url: pathToFileURL(join(fsDir, 'promises.ts')).href, shortCircuit: true };
    return next(specifier, context);
  },
});

type Room = InstanceType<(typeof import('../src/room.ts'))['ArtifactRoom']>;
const KEYS = ['p'.repeat(40)];

const assets = {
  async fetch(request: Request): Promise<Response> {
    const file = join(editors, decodeURIComponent(new URL(request.url).pathname).replace(/^\/_open-artifacts\//, ''));
    if (!file.startsWith(editors) || !existsSync(file) || statSync(file).isDirectory()) return new Response(null, { status: 404 });
    return new Response(readFileSync(file));
  },
};

describe('a joined store pushed to a Cloudflare site', { skip: POSIX_ROOM }, () => {
  let host: PushHost;
  let roomOf: (id: string) => Room;
  const live = new Map<string, Room>();

  before(async () => {
    const core = await import('@openartifactsai/host');
    const rooms = await import('../src/room.ts');
    const roomHosts = await import('../src/room-host.ts');
    const calls = await import('../src/room-calls.ts');
    const agents = await import('../src/agents.ts');
    const d1 = await import('../src/d1.ts');
    const { runStoreAction } = await import('../../type-server/src/store-sync.ts');
    const config: import('@openartifactsai/host').HostConfig = {
      appOrigin: 'http://localhost:8787',
      contentOrigin: 'http://{id}.content.localhost:8787',
      signingKeys: KEYS,
      auth: [{ kind: 'owner-key' }],
      owners: [],
      signup: 'invite',
      linkMaxRole: 'editor',
      publicAccess: true,
    };
    const driver = d1.d1Driver(fakeD1());
    await d1.ensureMigrated(driver, {});
    const catalog = new core.Catalog(driver, { signingKeys: KEYS });
    const ada = await catalog.createUser({ name: 'Ada', email: 'ada@example.com', emailVerified: true });
    const issued = await catalog.issueAgentToken({ userId: ada.id, label: 'Laptop', scopes: ['link'], accessTtlMs: 3600_000 });
    const events = new core.HostEvents();
    const touched: Array<{ id: string } & Record<string, unknown>> = [];
    events.on('artifact-touched', (payload) => void touched.push(payload));
    roomOf = (id) => live.get(id)!;

    const site = {
      build: { version: '0.0.0-test', types: [] },
      // As the Worker reaches an artifact's object: a request, with nothing shared but its bytes.
      room: (id: string) =>
        new calls.RoomClient({ fetch: async (request) => calls.handleRoomCall(roomOf(id), { refresh: async () => ({ dropped: 0 }) }, new Request(request.url, { method: request.method, headers: request.headers, ...(request.body ? { body: await request.arrayBuffer() } : {}) })) }, id),
      removeArtifact: async () => undefined,
      hub: { stream: async () => new Response(null, { status: 404 }) },
    };
    const dispatch = agents.linkDispatch(site);
    const ctx = { config, catalog, now: () => new Date(), log: () => undefined, events } as unknown as import('@openartifactsai/host').AppCtx;

    const make = async (type: string, files: Record<string, string>): Promise<PushSite> => {
      const row = await catalog.createArtifact({ type, title: 'Plan', ownerUser: ada.id });
      let room: Room | null = null;
      const sent: string[] = [];
      const product = roomHosts.createProductRoomHost({
        config,
        catalog,
        hub: { emit: async (name, payload) => void events.emit(name as 'artifact-touched', payload as never), online: async () => false },
        rootOf: (id) => room!.rootOf(id),
      });
      room = new rooms.ArtifactRoom({ storage: testStorage(), id: { toString: () => row.id, name: row.id } }, { ASSETS: assets }, {
        host: product.host,
        pair: () => [{ client: true }, { accept() {}, send: (message: string) => void sent.push(String(message)), close() {}, addEventListener() {} }] as never,
        upgraded: () => new Response(null, { status: 204, headers: { 'x-upgraded': '1' } }),
        log: () => undefined,
        changes: { settleMs: 40, restMs: 80 },
      });
      live.set(row.id, room);
      await room.seed(row.id, Object.fromEntries(Object.entries(files).map(([path, content]) => [path, new Uint8Array(Buffer.from(content, 'base64'))])));
      const token = await core.signPageToken(core.pageTokenClaims({ artifact: row.id, principal: { kind: 'user', id: ada.id, name: ada.name, siteRole: ada.siteRole }, role: 'owner', grantsVersion: row.grantsVersion, epoch: await catalog.siteEpoch(), now: new Date() }), KEYS);
      const origin = core.contentOriginOf(config, row.id);
      const page = `/${type}/${encodeURIComponent(token)}/`;
      const api = (route: string, body?: unknown): Promise<Response> =>
        dispatch(new Request(`${config.appOrigin}${LINK_API_PREFIX}${route}`, { method: body ? 'POST' : 'GET', headers: { authorization: `Bearer ${issued.accessToken}`, ...(body ? { 'content-type': 'application/json' } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) }), ctx);
      return {
        id: row.id,
        async page(route, body = {}) {
          const answer = await room!.fetch(new Request(`${origin}${route.startsWith('/') ? route : `${page}${route}`}`, { method: 'POST', headers: { [rooms.ARTIFACT_HEADER]: row.id, 'content-type': 'application/json' }, body: JSON.stringify(body) }));
          const text = await answer.text();
          let parsed: Record<string, unknown> = { text };
          try {
            parsed = JSON.parse(text) as Record<string, unknown>;
          } catch {}
          return { status: answer.status, body: parsed };
        },
        async connect() {
          const answer = await room!.fetch(new Request(`${origin}${page}_api/events?client=listening`, { headers: { [rooms.ARTIFACT_HEADER]: row.id, upgrade: 'websocket', connection: 'Upgrade', 'sec-websocket-version': '13' } }));
          assert.equal(answer.headers.get('x-upgraded'), '1', `HTTP ${answer.status}`);
          return () => sent.join('\n');
        },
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
    host = {
      make,
      merge: async (store, args) => (await runStoreAction(STORE_ACTIONS.merge, { store, root: '/' }, { ...args })) as never,
      computer: { id: issued.token.id, label: 'Laptop' },
      owner: 'Ada',
      tooLargeLog: 16 * 1024 * 1024,
    };
  });

  after(async () => {
    for (const room of live.values()) await room.destroy().catch(() => undefined);
  });

  for (const { what, run } of STORE_PUSHES) it(what, () => run(host));

  it('workbook: cells that take more memory than the room has are refused, and fewer of them arrive', async () => {
    const { site, base } = await pair(host, WORKBOOK);
    const path = 'sheet/edits.jsonl';
    const load = (await site.page('_api/sheet/read', { kind: 'load' })).body;
    const op = (kind: string) => load.ops.find((one: { kind: string }) => one.kind === kind);
    const [rows, columns] = [op('insertRows').rows, op('insertColumns').columns];
    const runs = ({ base: id, first, count }: { base: string; first: number; count: number }) => [{ base: id, runs: [[first, count]] }];
    // Every cell of the sheet, `times` over.
    const filled = (times: number): string =>
      b64(
        textOf(base[path]!) +
          Array.from({ length: times }, (_, time) => {
            const inputs = Array.from({ length: rows.count }, (_row, r) => Array.from({ length: columns.count }, (_column, c) => r + c + time));
            return `${JSON.stringify({ revision: load.revision + time + 1, v: load.v, base: load.revision + time, ops: [{ kind: 'setCells', sheetId: op('insertSheet').sheetId, grid: { rows: runs(rows), columns: runs(columns), inputs } }], by: 'agent', at: '2026-12-26T00:00:00.000Z' })}\n`;
          }).join(''),
      );
    const large = filled(8);
    assert.ok(large.length < 2 ** 21, `${large.length}`);
    await untouched(site, async () => {
      const { status, body } = await push(site, writesFrom(base, { ...base, [path]: large }));
      assert.deepEqual([status, body.code], [413, 'too_large'], JSON.stringify(body));
      assert.match(body.message, /workbook is too large for this site/);
    });
    const { status, body } = await push(site, writesFrom(base, { ...base, [path]: filled(1) }));
    assert.deepEqual([status, body.refused], [200, undefined], JSON.stringify(body));
    await WORKBOOK.type_(site, 'Typed after');
  });

  it('doc: a tab that takes more memory than the room has is refused', async () => {
    const { site, base } = await pair(host, DOC);
    const path = DOC.main(base);
    const disk = JSON.parse(textOf(base[path]!));
    const large = b64(JSON.stringify({ ...disk, rev: disk.rev + 1, more: 'word '.repeat(120_000) }));
    await untouched(site, async () => {
      const { status, body } = await push(site, writesFrom(base, { ...base, [path]: large }));
      assert.deepEqual([status, body.code], [413, 'too_large'], JSON.stringify(body));
      assert.match(body.message, /doc is too large for this site/);
    });
    await DOC.type_(site, 'Typed after');
  });
});
