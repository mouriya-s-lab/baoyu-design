/**
 * Every kind of change to an artifact's files gives it a new change number in the catalog (`room-changes.ts`,
 * `Catalog.noteChange`): the kinds of `packages/host/test/change-kinds.ts` on an {@link ArtifactRoom} over the SQLite
 * file system, as its owner's page and agent make them, with the catalog on the fake D1. And what a number must
 * survive: a push at the same moment, an object that ends before it was given, a catalog that does not answer.
 *
 * `node:fs` is aliased to this package's file system as in `room-host.test.ts`.
 */
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { join, relative } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { linkSynced } from '@openartifactsai/protocol';
import { assertNumbered, assertQuiet, PAGE_CHANGES, TYPE_CHANGES, type ChangeSite } from '../../host/test/change-kinds.ts';
import { testStorage, type TestStorage } from './sqlite.ts';
import { fakeD1 } from './d1-fake.ts';

const here = fileURLToPath(new URL('.', import.meta.url));
const repo = join(here, '../../..');
const fsDir = join(repo, 'packages/host-cloudflare/src/fs/');
const repoUrl = pathToFileURL(repo).href;
const fsDirUrl = pathToFileURL(fsDir).href;
const editors = join(repo, 'dist/server');
const pageType = join(repo, 'artifact-types/page');

/** Why the room's scenarios do not run here, or false. */
const POSIX_ROOM = process.platform === 'win32' ? "the room's file system is POSIX, as in workerd, while the host code it runs (files.ts, the type server, the archive) joins paths with node:path, which is win32 on Windows" : false;

registerHooks({
  resolve(specifier, context, next) {
    // Matched on URLs, whose separator is `/` on every platform.
    const parent = context.parentURL ?? '';
    const aliased = parent.startsWith(repoUrl) && !parent.startsWith(fsDirUrl) && !parent.includes('/node_modules/') && !parent.includes('/packages/wasm-sheets/') && !parent.includes('/host-cloudflare/test/');
    if (aliased && (specifier === 'node:fs' || specifier === 'fs')) return { url: pathToFileURL(join(fsDir, 'index.ts')).href, shortCircuit: true };
    if (aliased && (specifier === 'node:fs/promises' || specifier === 'fs/promises')) return { url: pathToFileURL(join(fsDir, 'promises.ts')).href, shortCircuit: true };
    return next(specifier, context);
  },
});

type Host = typeof import('@openartifactsai/host');
type Rooms = typeof import('../src/room.ts');
type RoomHosts = typeof import('../src/room-host.ts');
type Frames = typeof import('../src/frames.ts');
type D1 = typeof import('../src/d1.ts');
type RoomFs = typeof import('../src/fs/index.ts');
type Changes = typeof import('../src/room-changes.ts');
let core: Host;
let rooms: Rooms;
let roomHosts: RoomHosts;
let frames: Frames;
let d1: D1;
let roomFs: RoomFs;
let changes: Changes;

const KEYS = ['n'.repeat(40)];
const CLIENT = ['runtime.js', 'imports.js', 'shell.js', 'comments.js', 'shell.css', 'comments.css', 'shell.html'];
/** What an object's storage says while a change waits for its number. */
const WAITING = 'change-waits';

/** The build's frame table for the tests: the real `page` type, a synthetic client under a versioned path. */
function frameBuild(): import('../src/frames.ts').FrameBuild {
  const files: Record<string, string> = {};
  const walk = (at: string): void => {
    for (const name of readdirSync(at)) {
      const path = join(at, name);
      if (statSync(path).isDirectory()) walk(path);
      else files[relative(pageType, path)] = readFileSync(path).toString('base64');
    }
  };
  const own = join(pageType, 'artifact-type');
  if (existsSync(own)) walk(own);
  return {
    types: [{ id: 'page', label: 'artifact-types/page', fingerprint: 'test0000test0000', manifest: JSON.parse(readFileSync(join(pageType, 'artifact-type.json'), 'utf8')), skill: 'Write index.html.', indexHtml: null, files, page: true }],
    client: { base: '/_open-artifacts/frame/test0000test0000/', files: CLIENT },
  };
}

const assets = {
  async fetch(request: Request): Promise<Response> {
    const path = decodeURIComponent(new URL(request.url).pathname);
    const client = /^\/_open-artifacts\/frame\/test0000test0000\/(.+)$/.exec(path);
    if (client) return CLIENT.includes(client[1]!) ? new Response(`/* ${client[1]} */`) : new Response(null, { status: 404 });
    const file = join(editors, path.replace(/^\/_open-artifacts\//, ''));
    if (!file.startsWith(editors) || !existsSync(file) || statSync(file).isDirectory()) return new Response(null, { status: 404 });
    return new Response(readFileSync(file));
  },
};

const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));
async function until(check: () => boolean | Promise<boolean>, ms = 3000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > end) throw new Error('timed out');
    await sleep(10);
  }
}

describe('a change of any kind gets a number, in an artifact\'s object', { skip: POSIX_ROOM }, () => {
  type ArtifactRow = import('@openartifactsai/host').ArtifactRow;
  let config: import('@openartifactsai/host').HostConfig;
  let catalog: import('@openartifactsai/host').Catalog;
  let ada: import('@openartifactsai/host').UserRecord;
  const logged: string[] = [];

  /** An object's storage with its alarm. */
  interface ObjectStorage extends TestStorage {
    alarmAt: number | null;
    setAlarm(at: number): Promise<void>;
    deleteAlarm(): Promise<void>;
  }
  const objectStorage = (): ObjectStorage => {
    const storage = Object.assign(testStorage(), {
      alarmAt: null as number | null,
      async setAlarm(at: number) {
        storage.alarmAt = at;
      },
      async deleteAlarm() {
        storage.alarmAt = null;
      },
    });
    return storage;
  };
  const waits = (storage: TestStorage): boolean => (storage.db.prepare('SELECT count(*) AS n FROM oa_room_meta WHERE key = ?').get(WAITING) as { n: number }).n > 0;

  type Room = InstanceType<Rooms['ArtifactRoom']>;
  const made: Room[] = [];
  /** An instance of the artifact's object on `storage` (another one, after the first ended, on the same). */
  const instance = (row: ArtifactRow, storage: ObjectStorage, times: { settleMs: number; restMs: number }): Room => {
    let room: Room | null = null;
    const host = roomHosts.createProductRoomHost({
      config,
      catalog,
      hub: { emit: async () => undefined, online: async () => false },
      rootOf: (id) => room!.rootOf(id),
      pages: { types: frames.bundledFrameTypes(frameBuild(), (request) => assets.fetch(request)), network: 'self' },
    });
    room = new rooms.ArtifactRoom({ storage, id: { toString: () => row.id, name: row.id } }, { ASSETS: assets }, { host: host.host, log: (line) => void logged.push(line), systemSettleMs: 50, changes: times });
    made.push(room);
    return room;
  };
  const numberOf = async (id: string): Promise<{ change: number; at: string }> => {
    const [found] = await catalog.driver.all<{ n: number; at: string }>('SELECT change_seq AS n, changed_at AS at FROM artifacts WHERE id = ?', [id]);
    return { change: Number(found!.n), at: found!.at };
  };
  const QUICK = { settleMs: 40, restMs: 80 };
  /** Nothing is given while the test runs: as if the object ended before. */
  const NEVER = { settleMs: 1e8, restMs: 1e8 };

  /** An artifact of an object as `change-kinds.ts` asks for it, with the files it has at first. */
  const changing = async (type: string, files: Record<string, string>, times = QUICK): Promise<{ row: ArtifactRow; room: Room; storage: ObjectStorage; site: ChangeSite; siteOf(room: Room): ChangeSite }> => {
    const row = await catalog.createArtifact({ type, title: 'Changing', ownerUser: ada.id });
    const storage = objectStorage();
    const room = instance(row, storage, times);
    await room.seed(row.id, { ...(type === 'page' ? { '.artifact.json': JSON.stringify({ type: 'page', id: row.id, capabilities: { db: true, comments: true, assets: true, artifact: true } }) } : {}), ...files });
    const token = await core.signPageToken(core.pageTokenClaims({ artifact: row.id, principal: { kind: 'user', id: ada.id, name: ada.name, siteRole: ada.siteRole }, role: 'owner', grantsVersion: row.grantsVersion, epoch: await catalog.siteEpoch(), now: new Date() }), KEYS);
    const origin = core.contentOriginOf(config, row.id);
    const siteOf = (from: Room): ChangeSite => ({
      async page(route, sent = {}) {
        const body = sent.bytes ?? (sent.body === undefined ? undefined : JSON.stringify(sent.body));
        const answer = await from.fetch(
          new Request(`${origin}/${type}/${encodeURIComponent(token)}/${route}`, {
            method: body === undefined ? 'GET' : 'POST',
            headers: { [rooms.ARTIFACT_HEADER]: row.id, ...(type === 'page' ? { origin } : {}), ...(body === undefined ? {} : { 'content-type': sent.type ?? 'application/json' }) },
            ...(body === undefined ? {} : { body: body as BodyInit }),
          }),
        );
        const text = await answer.text();
        assert.equal(answer.status, 200, `${route}: ${text}`);
        return JSON.parse(text) as Record<string, unknown>;
      },
      action: async (name, args) => {
        const { change } = await numberOf(row.id);
        const answer = (await from.action(name, args)) as Record<string, unknown>;
        // Whoever asked for it may look right after the answer.
        if (times === QUICK && !/^(read|open-artifacts\.\w+\.read)$/.test(name)) assert.ok((await numberOf(row.id)).change > change, `${name}: no number with its answer`);
        return answer;
      },
      number: () => numberOf(row.id),
      files: async () => Object.fromEntries(Object.entries(await from.manifest()).filter(([name]) => linkSynced(name)).map(([name, { etag }]) => [name, etag])),
      newest: (paths) => Math.max(0, ...paths.map((name) => (roomFs.existsSync(`${from.rootOf(row.id)}/${name}`) ? roomFs.statSync(`${from.rootOf(row.id)}/${name}`)!.mtimeMs : 0))),
    });
    return { row, room, storage, site: siteOf(room), siteOf };
  };

  before(async () => {
    core = await import('@openartifactsai/host');
    rooms = await import('../src/room.ts');
    roomHosts = await import('../src/room-host.ts');
    frames = await import('../src/frames.ts');
    d1 = await import('../src/d1.ts');
    roomFs = await import('../src/fs/index.ts');
    changes = await import('../src/room-changes.ts');
    config = {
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
    catalog = new core.Catalog(driver, { signingKeys: KEYS });
    ada = await catalog.createUser({ name: 'Ada', email: 'ada@example.com', emailVerified: true });
  });

  after(async () => {
    for (const room of made) await room.destroy().catch(() => undefined);
  });

  for (const [type, { files, kinds }] of [...Object.entries(TYPE_CHANGES), ['page', { files: { 'index.html': '<!doctype html><title>Poll</title><p>One</p>' }, kinds: PAGE_CHANGES }] as const]) {
    it(`a ${type} artifact: every kind of change, and none without one`, async () => {
      const { site, storage } = await changing(type, files);
      const memo = {};
      for (const kind of kinds) await assertNumbered(site, kind, memo);
      await site.files();
      await assertQuiet(site);
      assert.equal(waits(storage), false, 'nothing waits any more');
      assert.equal(storage.alarmAt, null);
      assert.deepEqual(logged.filter((line) => line.includes('number failed')), []);
    });
  }

  it('what a page declares: set by an agent, and not again when it is the same', async () => {
    const { row, room } = await changing('page', { 'index.html': '<!doctype html><title>Poll</title>' });
    await sleep(200);
    const { change } = await numberOf(row.id);
    assert.equal(await room.setCapabilities({ db: true }), true);
    await until(async () => (await numberOf(row.id)).change > change);
    await sleep(200);
    const set = (await numberOf(row.id)).change;
    assert.equal(await room.setCapabilities({ db: true }), false);
    await sleep(200);
    assert.equal((await numberOf(row.id)).change, set);
  });

  it('many writes in a row share numbers', async () => {
    const { row, site } = await changing('whiteboard', TYPE_CHANGES.whiteboard!.files, { settleMs: 40, restMs: 400 });
    await sleep(300);
    const before = await catalog.changeCounter();
    for (let i = 0; i < 30; i++) await site.page('_api/comments/create', { body: { input: { anchor: '{}', label: 'Note', text: `Comment ${i}` } } });
    await sleep(1000);
    const given = (await catalog.changeCounter()).last - before.last;
    assert.ok(given >= 1 && given <= 4, `${given} numbers for 30 comments`);
    assert.ok((await numberOf(row.id)).change > before.last);
  });

  describe('a push', () => {
    const text = (value: string): string => Buffer.from(value).toString('base64');

    it('has the number its caller gives, and one from here when the caller gave none', async () => {
      const { row, room } = await changing('design', TYPE_CHANGES.design!.files);
      await sleep(200);
      const [first] = await room.writeFiles([{ path: 'project/a.html', content: text('one') }], 'ada');
      assert.ok('etag' in first!);
      await catalog.touchWritten((await catalog.getArtifact(row.id))!, async () => undefined);
      const { change } = await numberOf(row.id);
      await sleep(300);
      assert.equal((await numberOf(row.id)).change, change, 'the push has one number');
      // The Worker that asked for the write ended before it told the catalog.
      await room.writeFiles([{ path: 'project/a.html', content: text('two') }], 'ada');
      await until(async () => (await numberOf(row.id)).change > change);
    });

    it('does not take the number of what someone else wrote at the same time', async () => {
      const { row, room, site } = await changing('design', TYPE_CHANGES.design!.files, { settleMs: 150, restMs: 150 });
      await sleep(400);
      await site.page('_api/comments/create', { body: { input: { anchor: '{}', label: 'Note', text: 'Meanwhile' } } });
      await room.writeFiles([{ path: 'project/a.html', content: text('one') }], 'ada');
      await catalog.touchWritten((await catalog.getArtifact(row.id))!, async () => undefined);
      const pushed = (await numberOf(row.id)).change;
      await until(async () => (await numberOf(row.id)).change > pushed);
    });

    it('that is atomic writes all of its files or none, and leaves nothing beside them', async () => {
      const { room } = await changing('design', { 'project/index.dc.html': 'page', 'project/b.html': 'b' });
      const files = await room.manifest();
      const refused = await room.writeFiles(
        [
          { path: 'project/index.dc.html', content: text('new'), if_match: files['project/index.dc.html']!.etag },
          { path: 'project/b.html', content: null, if_match: 'f'.repeat(64) },
          { path: 'project/c.html', content: text('c'), if_match: null },
        ],
        'ada',
        { atomic: true },
      );
      assert.deepEqual(refused.map((r) => 'conflict' in r), [false, true, false]);
      assert.deepEqual(await room.manifest(), files, 'nothing was written');
      const taken = await room.writeFiles(
        [
          { path: 'project/index.dc.html', content: text('new'), if_match: files['project/index.dc.html']!.etag },
          { path: 'project/b.html', content: null, if_match: files['project/b.html']!.etag },
          { path: 'project/more/c.html', content: text('c'), if_match: null },
        ],
        'ada',
        { atomic: true },
      );
      assert.ok(taken.every((r) => !('conflict' in r)));
      assert.deepEqual(Object.keys(await room.manifest()).filter((name) => name.startsWith('project/')).sort(), ['project/index.dc.html', 'project/more/c.html']);
      assert.equal(Buffer.from((await room.readFile('project/index.dc.html'))!.bytes).toString(), 'new');
      assert.deepEqual(roomFs.readdirSync(room.rootOf((room as unknown as { artifactId: string }).artifactId)).filter((name) => String(name).startsWith('.tmp-')), []);
    });
  });

  describe('an object that ended before it gave the number', () => {
    const comment = { body: { input: { anchor: '{}', label: 'Note', text: 'Lost?' } } };

    it('has it kept with the file, and the next instance gives it at the alarm', async () => {
      const { row, room, storage, site } = await changing('whiteboard', TYPE_CHANGES.whiteboard!.files, NEVER);
      await site.page('_api/comments/create', comment);
      assert.equal(waits(storage), true);
      assert.ok(storage.alarmAt! > Date.now(), 'an alarm is set');
      const { change } = await numberOf(row.id);
      const next = instance(row, storage, NEVER);
      await next.alarm();
      assert.ok((await numberOf(row.id)).change > change);
      assert.equal(waits(storage), false);
      assert.equal(storage.alarmAt, null);
      const given = (await numberOf(row.id)).change;
      await next.alarm();
      assert.equal((await numberOf(row.id)).change, given, 'once');
      void room;
    });

    it('or gives it when it is asked for something first', async () => {
      const { row, storage, site, siteOf } = await changing('whiteboard', TYPE_CHANGES.whiteboard!.files, NEVER);
      await site.page('_api/comments/create', comment);
      const { change } = await numberOf(row.id);
      await siteOf(instance(row, storage, QUICK)).page('_api/session');
      await until(async () => (await numberOf(row.id)).change > change);
      await until(() => !waits(storage));
    });

    it('keeps no alarm for an artifact that is gone', async () => {
      const { room, storage, site } = await changing('whiteboard', TYPE_CHANGES.whiteboard!.files, NEVER);
      await site.page('_api/comments/create', comment);
      await room.destroy();
      assert.equal(storage.alarmAt, null);
    });
  });

  it('tries again when the catalog does not answer', async () => {
    const kept = new Map<string, string>();
    let failures = 2;
    const noted: Array<{ since?: string } | undefined> = [];
    const lines: string[] = [];
    const tracker = new changes.RoomChanges({
      async note(_id, options) {
        if (failures-- > 0) throw new Error('no answer');
        noted.push(options);
      },
      meta: { get: (key) => kept.get(key) ?? null, set: (key, value) => void (value === null ? kept.delete(key) : kept.set(key, value)) },
      log: (line) => void lines.push(line),
      settleMs: 10,
      restMs: 20,
    });
    // As the room does it: an engine's report that fails puts back what it was to cover.
    tracker.watch('art_1', '/nowhere');
    tracker.pushed(['project/a.html']);
    await until(() => noted.length > 0);
    assert.ok(noted[0]?.since, 'a push is only backed: a number given since then is enough');
    assert.equal(lines.length, 2);
    await until(() => !kept.has(WAITING));
    tracker.stop();
  });
});
