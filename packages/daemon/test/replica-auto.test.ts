/** When a local copy syncs by itself, and that it asks its site for nothing the rest of the time. */

import { until } from './helpers.ts';
import assert from 'node:assert/strict';
import { after, afterEach, before, beforeEach, test } from 'node:test';
import type { ReplicaStatus } from '@openartifactsai/protocol';
import { FakeHost } from './fake-host.ts';
import { Computer, type ComputerOptions } from './replica-rig.ts';

let host: FakeHost;
let pc: Computer;

before(async () => {
  host = await new FakeHost().start();
});
after(() => host.close());
beforeEach(() => host.setOffline(false));
afterEach(() => {
  pc.close();
  host.onRequest = null;
});

const pause = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));
const routes = (): string[] => host.requests.map((r) => r.route);
const pushes = (): number => host.count('files', 'POST');

/** A computer with one copy that is up to date, and no request counted yet. */
async function computer(options: ComputerOptions = {}): Promise<string> {
  pc = new Computer(host, options);
  pc.hub.start();
  const id = await pc.publish('Copy', { 'a.txt': 'one' });
  await pc.sync(id);
  await pause(30);
  host.requests.length = 0;
  return id;
}

test('an idle copy asks for nothing, whatever runs meanwhile, and no event stream is open for it', async () => {
  const id = await computer({ times: { quiet: 30, turn: 10, closed: 10, start: 20, tick: 15, rescan: 20 } });
  const unopened = host.connects.length;
  await pause(500);
  pc.copies.turnEnded(id);
  pc.copies.pages(id, true);
  pc.copies.pages(id, false);
  pc.write(id, 'a.txt', 'one');
  await pause(150);
  // Where a request of the site stands is told with the next sync, not by one of its own.
  pc.hub.requestState('dev', id, { id: 'ask_1', kind: 'request', state: 'done' });
  pc.copies.turnEnded(id);
  pc.copies.pages(id, false);
  await pause(150);
  pc.restart();
  await pause(300);
  assert.deepEqual(routes(), []);
  assert.equal(host.connects.length, unopened);
  assert.equal(pc.copies.busy(), false);
});

test('a change here goes once it has been quiet for a while', async () => {
  const id = await computer({ times: { quiet: 800, rescan: 20 } });
  for (let n = 0; n < 6; n++) {
    pc.write(id, 'a.txt', `draft ${n}`);
    await pause(200);
  }
  assert.deepEqual(routes(), []);
  assert.deepEqual([pc.status(id).state, pc.status(id).changes, pc.copies.busy()], ['changed', 1, true]);
  await until(() => pc.status(id).state === 'synced' && pushes() === 1);
  assert.equal(host.text(id, 'a.txt'), 'draft 5');
  assert.equal(pc.copies.busy(), false);
  // Put back as it was before that time is over: nothing to send.
  host.requests.length = 0;
  pc.write(id, 'a.txt', 'other');
  await until(() => pc.status(id).state === 'changed');
  pc.write(id, 'a.txt', 'draft 5');
  await pause(1_100);
  assert.deepEqual(routes(), []);
});

test('it goes sooner when the agent’s turn ends, or the last page closes', async () => {
  const id = await computer({ times: { turn: 60, closed: 60 } });
  pc.write(id, 'a.txt', 'two');
  pc.copies.wrote(id);
  pc.copies.turnEnded(id);
  await until(() => host.text(id, 'a.txt') === 'two');
  pc.write(id, 'a.txt', 'three');
  pc.copies.edited(id, ['a.txt']);
  pc.copies.pages(id, true);
  await pause(200);
  assert.equal(host.text(id, 'a.txt'), 'two');
  pc.copies.pages(id, false);
  await until(() => host.text(id, 'a.txt') === 'three');
  assert.equal(host.writes.at(-1)?.by, 'person');
});

test('opening artifacts asks their site what is new once in a while, for all of them, and brings what is', async () => {
  const id = await computer({ times: { opened: 60_000, closed: 10 } });
  const other = await pc.publish('Other', { 'a.txt': 'one' });
  const third = await pc.publish('Third', { 'a.txt': 'one' });
  for (const one of [other, third]) await pc.sync(one);
  // Thumbnails that show a page for a moment.
  const show = async (): Promise<void> => {
    for (const one of [id, third, id]) {
      pc.copies.opened(one);
      pc.copies.pages(one, true);
      pc.copies.pages(one, false);
      await pause(20);
    }
    await pause(150);
  };
  host.requests.length = 0;
  pc.copies.signedIn('dev');
  await show();
  assert.deepEqual(routes(), ['changes']);
  host.edit(other, 'a.txt', 'there');
  host.requests.length = 0;
  pc.copies.signedIn('dev');
  await show();
  await until(() => pc.status(other).incoming);
  // It heard of the change by an event too, and says so.
  assert.deepEqual(routes(), ['changes', 'ack']);
  // What it said of another one is known when that is opened: its sync asks for the files alone.
  pc.copies.opened(other);
  await until(() => pc.status(other).state === 'synced' && pc.read(other, 'a.txt') === 'there');
  assert.equal(host.count('changes'), 1);
  assert.deepEqual([...new Set(host.requests.map((r) => r.id).filter(Boolean))], [other]);
  // Asked anew after that time.
  const later = pc.copies as unknown as { times: { opened: number } };
  later.times.opened = 0;
  host.edit(id, 'a.txt', 'there');
  pc.copies.opened(id);
  await until(() => pc.read(id, 'a.txt') === 'there');
  assert.equal(pc.read(third, 'a.txt'), 'one');
});

test('one opened right after its site was asked is looked at once more, a little later, in one question for all of them', async () => {
  const id = await computer({ times: { opened: 300 } });
  const other = await pc.publish('Other', { 'a.txt': 'one' });
  for (const one of [id, other]) await pc.sync(one);
  host.edit(id, 'a.txt', 'there');
  host.edit(other, 'a.txt', 'there');
  host.requests.length = 0;
  for (const one of [id, other, id]) pc.copies.opened(one);
  await pause(60);
  assert.equal(host.count('changes'), 0);
  await until(() => [id, other].every((one) => pc.read(one, 'a.txt') === 'there'));
  await pause(400);
  assert.equal(host.count('changes'), 1);
});

test('a sync somebody asks for never goes by an answer the copy went by before; other copies share it', async () => {
  const id = await computer({ times: { share: 60_000 } });
  const other = await pc.publish('Other', { 'a.txt': 'one' });
  await pc.sync(other);
  await pc.sync(id);
  host.requests.length = 0;
  host.edit(id, 'a.txt', 'there');
  assert.deepEqual((await pc.sync(id)).received, ['a.txt']);
  assert.equal(host.count('changes'), 1);
  await pc.sync(other);
  assert.equal(host.count('changes'), 1);
});

test('an older site does not say what changed: a copy that is opened is compared with it once in a while', async () => {
  const id = await computer({ times: { opened: 60_000, eventsIdle: 40 } });
  host.sync = false;
  try {
    pc.copies.signedIn('dev');
    pc.hub.forgetHello('dev');
    host.edit(id, 'a.txt', 'there');
    const syncedAt = pc.copies as unknown as { copies: Map<string, { lastSyncAt: string | null }> };
    syncedAt.copies.get(id)!.lastSyncAt = null;
    pc.copies.opened(id);
    await until(() => pc.read(id, 'a.txt') === 'there');
    await until(() => pc.status(id).state === 'synced');
    host.requests.length = 0;
    for (let n = 0; n < 4; n++) pc.copies.opened(id);
    await pause(200);
    assert.deepEqual(routes(), []);
  } finally {
    host.sync = true;
  }
});

test('every so many minutes, when that is set: one question for all copies of a site', async () => {
  const id = await computer({ sharing: { sync: 'auto', syncEvery: 5 }, times: { minute: 40, tick: 10, share: 40 } });
  for (const title of ['B', 'C']) await pc.sync(await pc.publish(title, { 'a.txt': 'one' }));
  await pause(30);
  host.requests.length = 0;
  const from = Date.now();
  await until(() => host.count('changes') >= 3);
  assert.ok(Date.now() - from >= 300, 'three questions take more than one period');
  assert.deepEqual([...new Set(routes())], ['changes']);
  host.edit(id, 'a.txt', 'there');
  await until(() => pc.read(id, 'a.txt') === 'there');
});

test('what was not sent before a stop goes a little after the start', async () => {
  const id = await computer({ times: { start: 60 } });
  pc.write(id, 'a.txt', 'two');
  pc.restart();
  assert.equal(host.text(id, 'a.txt'), 'one');
  await until(() => host.text(id, 'a.txt') === 'two');
});

test('a site that is away is tried again later and later, and at once when it answers another copy', async () => {
  const id = await computer({ times: { quiet: 20, retry: [60, 120, 3_600_000] } });
  const other = await pc.publish('Other', { 'a.txt': 'one' });
  await pc.sync(other);
  pc.steps = [];
  host.setOffline(true);
  pc.write(id, 'a.txt', 'two');
  pc.copies.wrote(id);
  await until(() => pc.status(id).state === 'offline');
  assert.equal(pc.status(id).error?.code, 'unreachable');
  assert.equal(pc.copies.busy(), true);
  // The first try, and one after each wait that ran out.
  await until(() => pc.steps.filter((step) => step === 'hashed').length === 3);
  await pause(300);
  assert.equal(pc.steps.filter((step) => step === 'hashed').length, 3);
  host.setOffline(false);
  await pc.sync(other);
  await until(() => host.text(id, 'a.txt') === 'two');
  await until(() => pc.status(id).error === null);
});

test('a site that is away is asked by nothing that only opens an artifact more than once in a while', async () => {
  const id = await computer({ times: { opened: 300 } });
  host.setOffline(true);
  pc.copies.opened(id);
  await pause(100);
  assert.equal(pc.status(id).state, 'synced');
  host.setOffline(false);
  pc.copies.opened(id);
  await pause(60);
  assert.deepEqual(routes(), []);
});

test('signed out: nothing is tried, and signing in again sends what waits', async () => {
  const id = await computer({ times: { quiet: 20, retry: [30], turn: 20 } });
  host.revokeRefreshTokens();
  pc.write(id, 'a.txt', 'two');
  pc.copies.wrote(id);
  await until(() => pc.status(id).state === 'signed_out');
  host.requests.length = 0;
  pc.copies.turnEnded(id);
  await pause(200);
  assert.deepEqual(routes(), []);
  await pc.hub.signIn('dev', host.url);
  host.lastDevice()!.state = 'approved';
  await pc.hub.signInResult('dev', 5000);
  await until(() => host.text(id, 'a.txt') === 'two');
  assert.equal(pc.status(id).state, 'synced');
});

test('a conflict is not tried again by itself; its answers finish it', async () => {
  const id = await computer({ times: { quiet: 20, turn: 10, closed: 10, retry: [20], tick: 10, minute: 1, opened: 0 }, sharing: { sync: 'auto' } });
  pc.write(id, 'a.txt', 'here');
  host.edit(id, 'a.txt', 'there');
  pc.copies.wrote(id);
  await until(() => pc.status(id).state === 'conflict');
  await pause(30);
  host.requests.length = 0;
  pc.write(id, 'b.txt', 'more');
  pc.copies.wrote(id);
  pc.copies.turnEnded(id);
  pc.copies.pages(id, false);
  await pause(250);
  assert.deepEqual(routes(), []);
  assert.equal(pc.copies.busy(), false);
  assert.equal((await pc.sync(id, { answers: [{ path: 'a.txt', use: 'mine' }] })).status.state, 'synced');
  assert.deepEqual([host.text(id, 'a.txt'), host.text(id, 'b.txt')], ['here', 'more']);
});

test('answers given just before a stop are carried out after the start', async () => {
  const id = await computer({ times: { start: 30 } });
  pc.write(id, 'a.txt', 'here');
  host.edit(id, 'a.txt', 'there');
  await pc.sync(id);
  const stopped = pc.stopAfter(0);
  void pc.sync(id, { answers: [{ path: 'a.txt', use: 'mine' }] });
  await stopped;
  pc.restart();
  await until(() => host.text(id, 'a.txt') === 'here');
  await until(() => pc.status(id).state === 'synced');
});

test('manual: nothing goes or comes by itself, and a sync asked for does both', async () => {
  const id = await computer({ sharing: { sync: 'manual', syncEvery: 5 }, times: { quiet: 10, turn: 10, closed: 10, start: 10, tick: 10, minute: 1, retry: [10], opened: 0, rescan: 20 } });
  pc.write(id, 'a.txt', 'two');
  host.edit(id, 'b.txt', 'there');
  host.requests.length = 0;
  pc.copies.opened(id);
  pc.copies.turnEnded(id);
  pc.copies.pages(id, false);
  await pause(200);
  pc.restart();
  await pause(200);
  assert.deepEqual(routes(), []);
  assert.deepEqual([pc.status(id).state, pc.status(id).policy, pc.copies.busy()], ['changed', 'manual', false]);
  assert.equal((await pc.sync(id)).status.state, 'synced');
  assert.deepEqual([host.text(id, 'a.txt'), pc.read(id, 'b.txt')], ['two', 'there']);
  // Turned on again: what waited goes by itself.
  pc.write(id, 'a.txt', 'three');
  pc.settings = { ...pc.settings, sharing: { sync: 'auto' } };
  await until(() => host.text(id, 'a.txt') === 'three');
});

test('syncs that start together share one question; one that starts during another runs once more after it', async () => {
  const id = await computer({ times: { share: 500 } });
  const others = [await pc.publish('B', { 'a.txt': 'one' }), await pc.publish('C', { 'a.txt': 'one' })];
  for (const other of others) await pc.sync(other);
  await pause(550);
  host.requests.length = 0;
  for (const one of [id, ...others]) pc.write(one, 'a.txt', 'two');
  await Promise.all([id, ...others].map((one) => pc.sync(one)));
  assert.equal(host.count('changes'), 1);
  assert.equal(pushes(), 3);
  let calls = 0;
  pc.onStep = (name) => void (name === 'manifest' && !calls++ && pc.write(id, 'late.txt', 'late'));
  pc.write(id, 'a.txt', 'three');
  const first = pc.sync(id);
  const [, second, third] = await Promise.all([first, pc.sync(id), pc.sync(id)]);
  assert.deepEqual(second, third);
  assert.deepEqual([host.text(id, 'a.txt'), host.text(id, 'late.txt')], ['three', 'late']);
});

test('the stream is open only while an artifact of the site is live; a request through it reaches a copy after a sync', async () => {
  const id = await computer({ times: { rescan: 0 } });
  const live = await pc.publish('Live', { 'a.txt': 'one' }, 'docs');
  await until(() => host.streamCount === 1);
  host.artifacts.get(id)!.files.set('comments.json', Buffer.from('[{"id":"c1"}]'));
  let had: string | null = null;
  const real = pc.wakes.push.bind(pc.wakes);
  pc.wakes.push = (...items) => {
    had = pc.read(id, 'comments.json');
    return real(...items);
  };
  host.emit({ type: 'wake', artifact: id, threads: [{ id: 'c1', messages: [] } as never] });
  await until(() => pc.wakes.some((wake) => wake.id === id));
  assert.equal(had, '[{"id":"c1"}]');
  // A change there is known at once, and waits for the next sync.
  host.edit(id, 'a.txt', 'there');
  await until(() => pc.status(id).incoming);
  assert.deepEqual([pc.status(id).state, pc.read(id, 'a.txt')], ['behind', 'one']);
  await pc.hub.unpublish(pc.record(live));
  await until(() => host.streamCount === 0);
  await pc.sync(id);
  assert.equal(pc.read(id, 'a.txt'), 'there');
});

test('whoever listens hears how a copy stands, each time it changes and not more', async () => {
  const id = await computer();
  const heard: ReplicaStatus[] = [];
  const stop = pc.copies.onStatus((status) => void heard.push(status));
  pc.write(id, 'a.txt', 'two');
  pc.copies.wrote(id);
  await until(() => heard.at(-1)?.state === 'changed');
  await pc.sync(id);
  await until(() => heard.at(-1)?.state === 'synced');
  const said = heard.length;
  await pc.sync(id);
  await pause(600);
  assert.ok(heard.length - said <= 1, 'only when it synced last is another');
  stop();
});

test('a change is noticed by the system’s file events, or the look after they were set up', async () => {
  const id = await computer({ watch: true, times: { quiet: 100 } });
  pc.write(id, 'deep/er/b.txt', 'two');
  await until(() => host.text(id, 'deep/er/b.txt') === 'two', 8_000);
});

test('a new name given here is a change like one of a file, and needs no look at the folder', async () => {
  const id = await computer({ times: { quiet: 60 } });
  pc.store.update(id, { title: 'Renamed here' });
  await until(() => host.artifacts.get(id)!.title === 'Renamed here');
  await until(() => pc.status(id).state === 'synced');
});

test('a file that stays half written is tried a few times before that is an error; mended, it goes by itself', async () => {
  const id = await computer({ times: { quiet: 30, half: 30, halfLong: 1_500, retry: [3_600_000] } });
  pc.write(id, 'data.json', '{"half');
  pc.copies.wrote(id);
  await until(() => host.count('manifest') > 0);
  assert.deepEqual([pc.status(id).error, pc.status(id).changes], [null, 1]);
  await until(() => pc.status(id).state === 'failed', 8_000);
  assert.ok(host.count('manifest') >= 2, 'tried more than once');
  assert.equal(pushes(), 0);
  pc.write(id, 'data.json', '{"half": false}');
  pc.copies.wrote(id);
  await until(() => host.text(id, 'data.json') === '{"half": false}');
  await until(() => pc.status(id).state === 'synced');
});

test('a comment is here with the message about it, also when the site numbers the change later', async () => {
  const id = await computer({ times: { opened: 60_000 } });
  const other = await pc.publish('Commented', { 'a.txt': 'one' });
  await pc.sync(id);
  await pc.sync(other);
  host.requests.length = 0;
  for (const one of [id, other]) {
    host.artifacts.get(one)!.files.set('comments.json', Buffer.from('{"threads": ["c1"]}'));
    host.emit({ type: 'wake', artifact: one, threads: [{ id: 'c1', messages: [] } as never] });
  }
  // The one that syncs, and by itself the other its site spoke of.
  await pc.sync(id);
  assert.equal(pc.read(id, 'comments.json'), '{"threads": ["c1"]}');
  await until(() => pc.read(other, 'comments.json') === '{"threads": ["c1"]}');
  await until(() => pc.status(other).state === 'synced');
  assert.deepEqual([host.count('manifest'), pushes(), pc.wakes.length], [2, 0, 2]);
});
