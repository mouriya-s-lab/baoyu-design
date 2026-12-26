/** Live, local, and copies made from an artifact's address on its site. */

import { tempDir, until } from './helpers.ts';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { after, afterEach, before, beforeEach, test } from 'node:test';
import { DEFAULT_SETTINGS, type OpenArtifactsError } from '@openartifactsai/protocol';
import { fromContent } from '../src/artifact-titles.ts';
import { DataRefresher } from '../src/data-refresh.ts';
import { TypeRegistry } from '../src/types.ts';
import { FakeHost } from './fake-host.ts';
import { Computer, type ComputerOptions } from './replica-rig.ts';

let host: FakeHost;
let computers: Computer[] = [];

before(async () => {
  host = await new FakeHost().start();
  host.pages = true;
});
after(() => host.close());
beforeEach(() => host.setOffline(false));
afterEach(() => {
  for (const pc of computers) pc.close();
  computers = [];
  host.onRequest = null;
  host.sync = true;
  host.changesPage = 100;
});

const pause = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));
let made = 0;
const newId = (): string => `art_onsite${String(++made).padStart(10, '0')}`;

function computer(options: ComputerOptions = {}): Computer {
  const library = tempDir('oa-replica-library-');
  let places = 0;
  const pc = new Computer(host, {
    pull: { types: new TypeRegistry(() => DEFAULT_SETTINGS, { installedDir: null }), workspace: () => null, place: () => join(library, `copy-${++places}`) },
    ...options,
  });
  computers.push(pc);
  pc.hub.start();
  return pc;
}

const refused = (code: string, fix?: RegExp) => (error: unknown): boolean => {
  const e = error as OpenArtifactsError;
  assert.equal(e.code, code, e.message);
  if (fix) assert.match(e.fix ?? '', fix);
  return true;
};

test('made live, a copy goes up as it changes; made local again, it waits', async () => {
  const pc = computer();
  const id = await pc.publish('Both ways', { 'a.txt': 'one' });
  pc.write(id, 'a.txt', 'two');
  const live = await pc.copies.setMode(id, 'live');
  assert.deepEqual([live.mode, live.state, live.returnsToLocal, live.localRefusal], ['live', 'synced', undefined, null]);
  assert.equal(host.text(id, 'a.txt'), 'two');
  assert.deepEqual([pc.record(id).remote?.mode, pc.record(id).remote?.change, existsSync(pc.kept(id))], ['live', undefined, false]);
  await until(() => host.streamCount === 1);
  pc.write(id, 'a.txt', 'three');
  pc.hub.wrote(pc.record(id));
  await until(() => host.text(id, 'a.txt') === 'three', 8_000);
  host.edit(id, 'b.txt', 'there');
  await until(() => pc.read(id, 'b.txt') === 'there', 8_000);

  const local = await pc.copies.setMode(id, 'local');
  assert.deepEqual([local.mode, local.state], ['local', 'synced']);
  assert.ok(existsSync(pc.kept(id)));
  await until(() => host.streamCount === 0);
  host.edit(id, 'a.txt', 'more there');
  pc.write(id, 'b.txt', 'more here');
  pc.hub.wrote(pc.record(id));
  await until(() => pc.status(id).state === 'changed');
  await pause(200);
  assert.deepEqual([host.text(id, 'b.txt'), pc.read(id, 'a.txt')], ['there', 'three']);
  const done = await pc.sync(id);
  assert.deepEqual([done.sent, done.received, done.status.state], [['b.txt'], ['a.txt'], 'synced']);
  // The mode it has already is no change.
  host.requests.length = 0;
  assert.equal((await pc.copies.setMode(id, 'local')).mode, 'local');
  assert.deepEqual(host.requests, []);
});

test('live for a while: it is a local copy again some time after the last page closed and the last change', async () => {
  const pc = computer({ times: { liveIdle: 700, tick: 20 } });
  const id = await pc.publish('For a while', { 'a.txt': 'one' });
  const other = await pc.publish('For good', { 'a.txt': 'one' });
  pc.copies.pages(id, true);
  const status = await pc.copies.setMode(id, 'live', { returnsToLocal: true });
  assert.equal(status.returnsToLocal, true);
  assert.equal(pc.record(id).remote?.returnsToLocal, true);
  await pc.copies.setMode(other, 'live');
  await pause(1_000);
  assert.equal(pc.status(id).mode, 'live');
  pc.copies.pages(id, false);
  const from = Date.now();
  await until(() => pc.status(id).mode === 'local', 8_000);
  assert.ok(Date.now() - from >= 650);
  await until(() => pc.status(id).state === 'synced');
  assert.equal(pc.record(id).remote?.returnsToLocal, undefined);
  assert.equal(pc.status(other).mode, 'live');
  // Chosen for good while it is live for a while.
  await pc.copies.setMode(id, 'live', { returnsToLocal: true });
  assert.equal((await pc.copies.setMode(id, 'live', { returnsToLocal: false })).returnsToLocal, undefined);
});

test('a copy that cannot sync keeps its mode, and says why', async () => {
  const pc = computer();
  const id = await pc.publish('Stays', { 'a.txt': 'one' });
  await assert.rejects(pc.copies.setMode('art_nothing0000', 'live'), refused('not_found'));
  await assert.rejects(pc.copies.setMode(pc.create('Never', { 'a.txt': '1' }).id, 'live'), refused('not_found'));
  await assert.rejects(pc.copies.setMode(id, 'other' as never), refused('invalid_argument'));
  pc.write(id, 'a.txt', 'here');
  host.edit(id, 'a.txt', 'there');
  await assert.rejects(pc.copies.setMode(id, 'live'), refused('conflict', /open-artifacts sync /));
  assert.deepEqual([pc.status(id).mode, pc.status(id).state], ['local', 'conflict']);
  await pc.sync(id, { answers: [{ path: 'a.txt', use: 'site' }] });
  host.setOffline(true);
  await assert.rejects(pc.copies.setMode(id, 'live'), refused('connect_failed'));
  assert.equal(pc.status(id).mode, 'local');
  host.setOffline(false);
  await pc.copies.setMode(id, 'live');
  host.setOffline(true);
  await assert.rejects(pc.copies.setMode(id, 'local'), refused('connect_failed'));
  assert.equal(pc.status(id).mode, 'live');
  host.setOffline(false);
  const doc = await pc.publish('Doc', { 'a.txt': 'one' }, 'docs');
  assert.deepEqual([pc.status(doc).mode, pc.status(doc).localRefusal], ['live', 'type']);
  await assert.rejects(pc.copies.setMode(doc, 'local'), refused('unsupported'));
  await assert.rejects(pc.copies.sync(doc, { answers: [{ path: 'a.txt', use: 'mine' }] }), refused('invalid_argument'));
});

test('one published before there were local copies stays live, and becomes one when that is asked for', async () => {
  const pc = computer();
  const id = await pc.publish('Before', { 'a.txt': 'one', '_blobs/x.bin': 'blob' });
  const { mode: _mode, change: _change, seen: _seen, ...remote } = pc.record(id).remote!;
  pc.close();
  pc.start();
  pc.store.update(id, { remote });
  pc.hub.start();
  await until(() => host.streamCount === 1);
  assert.equal(pc.status(id).mode, 'live');
  assert.equal(existsSync(pc.kept(id)), false);
  await pc.copies.setMode(id, 'local');
  // The picture is named by its content: it is not kept twice.
  assert.equal(readdirSync(join(pc.kept(id), 'base')).length, 1);
  pc.write(id, 'a.txt', 'two');
  assert.deepEqual((await pc.sync(id)).sent, ['a.txt']);
});

test('taking it off the site right after a sync asks once more, so a change made there since still comes home', async () => {
  const pc = computer({ times: { share: 2_000 } });
  const id = await pc.publish('Leaves', { 'a.txt': 'one' });
  host.edit(id, 'b.txt', 'there');
  pc.write(id, 'a.txt', 'two');
  assert.equal((await pc.sync(id, { reason: 'asked' })).status.state, 'synced');
  // Within the time in which copies share one answer of the site.
  host.edit(id, 'c.txt', 'a moment ago');
  host.requests.length = 0;
  const next = await pc.hub.unpublish(pc.record(id));
  assert.equal(next.remote, null);
  assert.equal(host.count('changes'), 1);
  assert.equal(host.requests.at(-1)!.route, 'unpublish');
  assert.deepEqual([pc.read(id, 'a.txt'), pc.read(id, 'b.txt'), pc.read(id, 'c.txt')], ['two', 'there', 'a moment ago']);
  assert.equal(existsSync(pc.kept(id)), false);
  assert.equal(pc.copies.status(id), null);
  await assert.rejects(pc.copies.sync(id), refused('not_found'));
  assert.deepEqual([pc.copies.busy(), pc.hub.busy()], [false, false]);
});

test('taken out of the library here, nothing is kept or asked of it any more', async () => {
  const pc = computer({ times: { quiet: 20 } });
  const id = await pc.publish('Deleted', { 'a.txt': 'one' });
  await pc.sync(id);
  await pause(50);
  pc.store.remove(id);
  assert.equal(existsSync(pc.kept(id)), false);
  host.requests.length = 0;
  await pause(100);
  assert.deepEqual(host.requests, []);
});

test('what two computers do to one artifact reaches both', async () => {
  const one = computer();
  const id = await one.publish('Shared', { 'index.html': '<title>Shared</title>', 'a.txt': '1', 'b.txt': '1' }, 'page');
  await one.sync(id);
  const two = computer();
  two.here();
  assert.deepEqual(await two.copies.pull(`${host.url}/a/${id}`), { id, created: true });
  assert.deepEqual([two.read(id, 'a.txt'), two.status(id).mode, two.status(id).state], ['1', 'local', 'synced']);
  two.write(id, 'a.txt', '2');
  one.write(id, 'b.txt', '2');
  await one.sync(id);
  await two.sync(id);
  await one.sync(id);
  for (const pc of [one, two]) assert.deepEqual([pc.read(id, 'a.txt'), pc.read(id, 'b.txt'), pc.status(id).state], ['2', '2', 'synced']);
  // Both change one file: the second to sync is asked, and its answer reaches the first.
  one.write(id, 'a.txt', 'one');
  two.write(id, 'a.txt', 'two');
  assert.equal((await one.sync(id)).status.state, 'synced');
  assert.equal((await two.sync(id)).status.state, 'conflict');
  assert.equal((await two.sync(id, { answers: [{ path: 'a.txt', use: 'mine' }] })).status.state, 'synced');
  await one.sync(id);
  assert.deepEqual([one.read(id, 'a.txt'), one.status(id).state], ['two', 'synced']);
  // Requests and comments are for the computer whose session has it: here the first asks.
  host.emit({ type: 'wake', artifact: id, threads: [{ id: 'c1', messages: [] } as never] });
  assert.equal((await one.sync(id)).delivered, 1);
  assert.equal((await two.sync(id)).delivered, 0);
  assert.deepEqual([one.wakes.length, two.wakes.length], [1, 0]);
});

test('an artifact made on the site is brought here by its address, whatever follows it', async () => {
  const pc = computer();
  const id = newId();
  host.add({ id, type: 'page', title: 'On the site', files: { 'index.html': '<title>On the site</title>', 'pics/a.txt': 'x', '_blobs/b.bin': 'blob' } });
  pc.here();
  assert.deepEqual(await pc.copies.pull(` ${host.url}/a/${id}/?from=mail#top `), { id, created: true });
  const record = pc.record(id);
  assert.deepEqual([record.title, record.type, record.owner, record.remote?.mode, record.remote?.url], ['On the site', 'page', null, 'local', `${host.url}/a/${id}`]);
  assert.deepEqual([pc.read(id, 'pics/a.txt'), pc.read(id, '_blobs/b.bin')], ['x', 'blob']);
  assert.equal(readdirSync(join(pc.kept(id), 'base')).length, 2);
  // Nothing to send or to bring.
  host.requests.length = 0;
  assert.deepEqual((await pc.sync(id)).sent, []);
  assert.equal(host.count('files'), 0);
  pc.write(id, 'pics/a.txt', 'y');
  assert.deepEqual((await pc.sync(id)).sent, ['pics/a.txt']);
  assert.equal(host.text(id, 'pics/a.txt'), 'y');
  // Asked for again, it is the one that is here, as it is.
  pc.write(id, 'pics/a.txt', 'not sent');
  host.requests.length = 0;
  assert.deepEqual(await pc.copies.pull(`${host.url}/a/${id}`), { id, created: false });
  assert.deepEqual(host.requests, []);
  assert.equal(pc.read(id, 'pics/a.txt'), 'not sent');
});

test('the site changing it while it is brought here gives the later one, whole', async () => {
  const pc = computer();
  const id = newId();
  host.add({ id, type: 'page', title: 'Moves', files: { 'index.html': '<title>Moves</title>', 'a.txt': 'one' } });
  let left = 1;
  host.onRequest = ({ route }) => {
    if (route === 'export' && left-- > 0) host.edit(id, 'a.txt', 'two');
  };
  pc.here();
  assert.equal((await pc.copies.pull(`${host.url}/a/${id}`)).created, true);
  host.onRequest = null;
  await pc.sync(id);
  assert.deepEqual([pc.read(id, 'a.txt'), pc.status(id).state], ['two', 'synced']);
});

test('what cannot be brought here says why and what to do, and writes over nothing', async () => {
  const pc = computer();
  pc.here();
  const url = (id: string): string => `${host.url}/a/${id}`;
  for (const link of ['', 'art_0123456789', `${host.url}/s/abc`, `${host.url}/a/../a`, `ftp://x/a/${newId()}`, null as never]) await assert.rejects(pc.copies.pull(link), refused('invalid_argument', /\/a\/<id>/), String(link));
  await assert.rejects(pc.copies.pull(`https://elsewhere.example/a/${newId()}`), refused('not_found', /open-artifacts site add https:\/\/elsewhere\.example/));
  await assert.rejects(pc.copies.pull(url(newId())), refused('not_found', /copy link/));

  // One that is here and not of that site.
  const mine = pc.create('Mine', { 'index.html': 'mine' }, 'page');
  host.add({ id: mine.id, type: 'page', title: 'Theirs', files: { 'index.html': 'theirs' } });
  await assert.rejects(pc.copies.pull(url(mine.id)), refused('conflict'));
  assert.deepEqual([pc.read(mine.id, 'index.html'), pc.record(mine.id).remote ?? null], ['mine', null]);
  // Deleted here, its folder still in the trash.
  pc.store.remove(mine.id);
  const trashed = pc.store.trashed(mine.id);
  assert.ok(trashed);
  await assert.rejects(pc.copies.pull(url(mine.id)), refused('conflict', /Restore it/));
  // Its folder gone too, nothing is written over.
  rmSync(trashed.root, { recursive: true, force: true });
  assert.equal((await pc.copies.pull(url(mine.id))).created, true);
  assert.equal(pc.read(mine.id, 'index.html'), 'theirs');

  const strange = newId();
  host.add({ id: strange, type: 'board-game', title: 'Strange', files: { 'a.txt': 'x' } });
  await assert.rejects(pc.copies.pull(url(strange)), refused('type_missing', new RegExp(`types install ${host.url}/t/board-game`)));
  assert.equal(pc.store.get(strange) ?? null, null);

  const known = newId();
  host.add({ id: known, type: 'page', title: 'Away', files: { 'index.html': 'x' } });
  host.setOffline(true);
  await assert.rejects(pc.copies.pull(url(known)));
  host.setOffline(false);
  assert.equal(pc.store.get(known) ?? null, null);
  host.revokeRefreshTokens();
  await assert.rejects(pc.copies.pull(url(known)));
  assert.equal(pc.store.get(known) ?? null, null);
});

test('one whose files only its site writes is brought here live', async () => {
  const pc = computer();
  const id = newId();
  host.add({ id, type: 'docs', title: 'A doc', files: { 'doc/doc.json': '{}' } });
  pc.here();
  assert.equal((await pc.copies.pull(`${host.url}/a/${id}`)).created, true);
  assert.deepEqual([pc.status(id).mode, pc.status(id).localRefusal], ['live', 'type']);
  assert.equal(existsSync(pc.kept(id)), false);
  await until(() => host.streamCount === 1);
});

test('an older site: both directions, conflicts and comments work, without change numbers', async () => {
  host.sync = false;
  const pc = computer({ times: { eventsIdle: 60 } });
  const id = await pc.publish('Older', { 'a.txt': 'one', 'b.txt': 'one' });
  await pc.sync(id);
  assert.equal(pc.record(id).remote?.change, undefined);
  pc.write(id, 'a.txt', 'two');
  host.edit(id, 'b.txt', 'two');
  host.writes.length = 0;
  const done = await pc.sync(id);
  assert.deepEqual([done.sent, done.received, done.status.state], [['a.txt'], ['b.txt'], 'synced']);
  assert.deepEqual(host.writes.map((write) => write.by), [undefined]);
  assert.equal(host.streamCount, 0);
  host.emit({ type: 'wake', artifact: id, threads: [{ id: 'c1', messages: [] } as never] });
  assert.equal((await pc.sync(id)).delivered, 1);
  assert.equal((await pc.sync(id)).delivered, 0);
  await until(() => host.streamCount === 0);
  pc.write(id, 'a.txt', 'here');
  host.edit(id, 'a.txt', 'there');
  assert.equal((await pc.sync(id)).status.state, 'conflict');
  assert.equal(host.text(id, 'a.txt'), 'there');
  assert.equal((await pc.sync(id, { answers: [{ path: 'a.txt', use: 'mine' }] })).status.state, 'synced');
  assert.equal(host.text(id, 'a.txt'), 'here');
  // The site is updated: the numbers are taken up at the first sync that hears of them.
  host.sync = true;
  pc.hub.forgetHello('dev');
  host.edit(id, 'b.txt', 'new site');
  await pc.sync(id);
  assert.equal(pc.read(id, 'b.txt'), 'new site');
  assert.equal(typeof pc.record(id).remote?.change, 'number');
  // And put back to the older one.
  host.sync = false;
  host.edit(id, 'b.txt', 'old site');
  await pause(5);
  pc.copies.signedIn('dev');
  await pc.sync(id);
  assert.deepEqual([pc.read(id, 'b.txt'), pc.status(id).error], ['old site', null]);
});

test('more news than one answer holds, and a site whose numbers started over', async () => {
  // By hand: else those with a message sync by themselves.
  const pc = computer({ sharing: { sync: 'manual' }, times: { share: 0 } });
  const ids = [];
  for (const title of ['A', 'B', 'C', 'D', 'E']) ids.push(await pc.publish(title, { 'a.txt': 'one' }));
  for (const id of ids) await pc.sync(id);
  host.changesPage = 2;
  for (const id of ids) host.edit(id, 'a.txt', 'two');
  for (const id of ids) host.emit({ type: 'wake', artifact: id, threads: [{ id: 'c1', messages: [] } as never] });
  await pc.sync(ids[0]!);
  for (const id of ids.slice(1)) assert.equal(pc.status(id).incoming, true, id);
  assert.deepEqual(pc.wakes.map((wake) => wake.id).sort(), [...ids].sort());
  for (const id of ids) await pc.sync(id);
  for (const id of ids) assert.deepEqual([pc.read(id, 'a.txt'), pc.status(id).state], ['two', 'synced']);
  // Restored from a backup: every number is another one, and each copy is compared with it once.
  host.epoch = 'b';
  host.changeNumber = 0;
  for (const artifact of host.artifacts.values()) artifact.change = 0;
  host.artifacts.get(ids[1]!)!.files.set('a.txt', Buffer.from('from the backup'));
  await pc.sync(ids[0]!);
  assert.deepEqual((await pc.sync(ids[1]!)).received, ['a.txt']);
  assert.equal(pc.read(ids[1]!, 'a.txt'), 'from the backup');
  host.requests.length = 0;
  await pc.sync(ids[1]!);
  assert.equal(host.count('manifest'), 0);
});

test('a type that reads its files only once is told to read them again, when some came', async () => {
  const types: NonNullable<ComputerOptions['types']> = {};
  const pc = computer({ types });
  const id = await pc.publish('Reread', { 'a.txt': 'one' });
  host.edit(id, 'a.txt', 'two');
  await pc.sync(id);
  assert.deepEqual(pc.reopened, []);
  // Its type was updated to one whose server keeps the files.
  types.card = { id: 'card', scope: 'installed', store: 'doc' };
  pc.write(id, 'a.txt', 'three');
  await pc.sync(id);
  assert.deepEqual(pc.reopened, []);
  host.edit(id, 'a.txt', 'four');
  await pc.sync(id);
  assert.deepEqual([pc.reopened, pc.read(id, 'a.txt')], [[id], 'four']);
});

test('its name follows the files here while it is a copy, and the site while it is live', async () => {
  const pc = computer();
  const id = await pc.publish('Name', { 'a.txt': 'one' });
  assert.deepEqual(fromContent(pc.record(id), 'New name'), { title: 'New name', manualTitleSource: undefined });
  await pc.copies.setMode(id, 'live');
  assert.deepEqual(fromContent(pc.record(id), 'New name'), {});
  await assert.rejects(pc.hub.rename({ ...pc.record(id), remote: { ...pc.record(id).remote!, mode: 'local' } }, 'x'));
});

test('a copy’s dashboard refreshed by the clock waits for its next sync; asked for, or live, it goes at once', async () => {
  const pc = computer();
  const query = JSON.stringify({ title: 'Sales', source: { kind: 'call', connector: 'shop', tool: 'sales', args: {} } });
  const id = await pc.publish('Numbers', { 'db/datasets/sales.json': query }, 'data');
  await pc.sync(id);
  pc.store.update(id, { dataPublish: true });
  const synced: string[] = [];
  let runs = 0;
  const data = new DataRefresher({
    store: pc.store,
    settings: () => pc.settings,
    run: async (record) => {
      pc.write(record.id, 'db/data/live.json', JSON.stringify({ at: `run ${++runs}` }));
      return { at: new Date().toISOString(), refreshed: ['sales'], failed: [] };
    },
    sync: async (one) => void synced.push(one),
    owner: () => 'Ada',
    log: () => undefined,
  });
  await data.refresh(id, { reason: 'timer' });
  assert.deepEqual([runs, synced], [1, []]);
  assert.deepEqual((await pc.sync(id)).sent, ['db/data/live.json']);
  assert.equal(host.text(id, 'db/data/live.json'), '{"at":"run 1"}');
  await data.refresh(id);
  assert.deepEqual(synced, [id]);
  await pc.copies.setMode(id, 'live');
  await data.refresh(id, { reason: 'timer' });
  assert.deepEqual(synced, [id, id]);
});
