/** What one sync of a local copy does, and what it leaves alone. */

import { until } from './helpers.ts';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, afterEach, before, beforeEach, test } from 'node:test';
import type { ConflictAnswer } from '@openartifactsai/protocol';
import { wholeFiles } from './whole-files.ts';
import { FakeHost } from './fake-host.ts';
import { Computer } from './replica-rig.ts';

let host: FakeHost;
let pc: Computer;

before(async () => {
  host = await new FakeHost().start();
  pc = new Computer(host);
  pc.hub.start();
});
after(() => {
  pc.close();
  host.close();
});
beforeEach(() => {
  host.requests.length = 0;
  pc.steps = [];
});
afterEach(() => {
  host.onRequest = null;
  pc.onStep = null;
  host.limits = { maxBodyBytes: 50 << 20, maxFileBytes: 20 << 20 };
});

const sha = (text: string): string => createHash('sha256').update(text).digest('hex');
const routes = (): string[] => host.requests.map((r) => `${r.method} ${r.route}`);

test('a newly published artifact is a local copy; on a site that takes no Docs and Sheets from a computer, they are not', async () => {
  const id = await pc.publish('Fresh', { 'a.txt': 'one' });
  assert.equal(pc.record(id).remote?.mode, 'local');
  assert.equal(pc.status(id).state, 'synced');
  assert.equal(pc.status(id).localRefusal, null);
  for (const type of ['docs', 'sheets', 'written']) {
    const other = await pc.publish(type, { 'a.txt': 'one' }, type);
    assert.equal(pc.record(other).remote?.mode, undefined);
    assert.equal(pc.status(other).mode, 'live');
    assert.equal(pc.status(other).localRefusal, 'site');
    await pc.hub.unpublish(pc.record(other));
  }
  await until(() => host.streamCount === 0);
  // The first sync learns the site's numbers; from then on one question is all it takes to know that nothing is new.
  assert.equal((await pc.sync(id)).status.state, 'synced');
  host.requests.length = 0;
  const again = await pc.sync(id);
  assert.deepEqual([again.sent, again.received, again.merged], [[], [], []]);
  assert.deepEqual(routes(), ['GET changes']);
});

test('what changed here goes in one request that is taken whole, each file by who changed it', async () => {
  const id = await pc.publish('Sends', { 'a.txt': 'one', 'b.txt': 'one', 'c.txt': 'one' });
  await pc.sync(id);
  host.requests.length = 0;
  host.writes.length = 0;
  pc.write(id, 'a.txt', 'two');
  pc.write(id, 'b.txt', null);
  pc.write(id, 'new/d.txt', 'new');
  pc.copies.edited(id, ['a.txt']);
  const done = await pc.sync(id);
  assert.deepEqual(done.sent, ['a.txt', 'b.txt', 'new/d.txt']);
  assert.equal(done.status.state, 'synced');
  assert.equal(done.status.changes, 0);
  assert.deepEqual([host.text(id, 'a.txt'), host.text(id, 'b.txt'), host.text(id, 'new/d.txt')], ['two', null, 'new']);
  assert.equal(host.count('files', 'POST'), 1);
  assert.equal(host.count('files', 'GET'), 0);
  assert.deepEqual(host.writes.map((w) => [w.path, w.by, w.if_match]), [['a.txt', 'person', sha('one')], ['b.txt', 'agent', sha('one')], ['new/d.txt', 'agent', null]]);
  // Its own change is not news to it.
  host.requests.length = 0;
  await pc.sync(id);
  assert.deepEqual(routes(), ['GET changes']);
  // A person's edit counts once: the same file changed by the agent afterwards is the agent's.
  host.writes.length = 0;
  pc.write(id, 'a.txt', 'three');
  await pc.sync(id);
  assert.deepEqual(host.writes.map((w) => w.by), ['agent']);
});

test('what changed on the site comes home, with a version of the folder before and after it, and nothing is sent', async () => {
  const id = await pc.publish('Receives', { 'a.txt': 'one', 'b.txt': 'one', 'comments.json': '[]' });
  await pc.sync(id);
  host.edit(id, 'a.txt', 'site');
  host.edit(id, 'b.txt', null);
  host.edit(id, 'comments.json', '[1]');
  host.requests.length = 0;
  pc.versions.length = 0;
  const { updatedAt } = pc.record(id);
  const done = await pc.sync(id);
  assert.deepEqual(done.received, ['a.txt', 'b.txt', 'comments.json']);
  assert.deepEqual([pc.read(id, 'a.txt'), pc.read(id, 'b.txt')], ['site', null]);
  assert.equal(host.count('files', 'POST'), 0);
  assert.equal(host.count('files', 'GET'), 2);
  assert.deepEqual(pc.versions, [
    { id, author: 'Agent', files: { 'a.txt': 'one', 'b.txt': 'one' } },
    { id, author: new URL(host.url).host, files: { 'a.txt': 'site', 'b.txt': null } },
  ]);
  // The agent is told of what people changed there, and of comments by their wake.
  assert.deepEqual(Object.keys(pc.record(id).userEdits ?? {}).sort(), ['a.txt', 'b.txt']);
  assert.equal(pc.record(id).updatedAt, updatedAt);
  // What an agent wrote there is not a person's edit.
  host.edit(id, 'c.txt', 'agent', 'agent:x');
  await pc.sync(id);
  assert.deepEqual(Object.keys(pc.record(id).userEdits ?? {}).sort(), ['a.txt', 'b.txt']);
  assert.equal(pc.read(id, 'c.txt'), 'agent');
});

test('both sides changed different files: both have both', async () => {
  const id = await pc.publish('Both', { 'a.txt': 'one', 'b.txt': 'one' });
  await pc.sync(id);
  pc.write(id, 'a.txt', 'here');
  host.edit(id, 'b.txt', 'there');
  const done = await pc.sync(id);
  assert.deepEqual([done.sent, done.received, done.status.state], [['a.txt'], ['b.txt'], 'synced']);
  assert.deepEqual([host.text(id, 'a.txt'), pc.read(id, 'b.txt')], ['here', 'there']);
});

test('a push refused because the site changed meanwhile is merged again', async () => {
  const id = await pc.publish('Refused', { 'a.txt': 'one', 'b.txt': 'one' });
  await pc.sync(id);
  pc.write(id, 'a.txt', 'here');
  pc.write(id, 'b.txt', 'here');
  let times = 0;
  host.onRequest = ({ method, route }) => {
    if (route !== 'files' || method !== 'POST' || times++) return;
    host.edit(id, 'b.txt', 'here');
    host.edit(id, 'c.txt', 'there');
  };
  const before = host.refusals;
  const done = await pc.sync(id);
  assert.equal(host.refusals, before + 1);
  assert.equal(done.status.state, 'synced');
  assert.deepEqual([host.text(id, 'a.txt'), pc.read(id, 'c.txt')], ['here', 'there']);
  assert.deepEqual(done.sent, ['a.txt']);
  // One that is refused every time is given up, with everything still here.
  pc.write(id, 'a.txt', 'again');
  host.onRequest = ({ method, route }) => {
    if (route === 'files' && method === 'POST') host.edit(id, 'a.txt', 'again', 'user:u_kim'), host.artifacts.get(id)!.files.set('a.txt', Buffer.from(`${times++}`));
  };
  const lost = await pc.sync(id);
  assert.notEqual(lost.status.state, 'synced');
  assert.equal(pc.read(id, 'a.txt'), 'again');
});

test('a conflict sends nothing and touches no file until it is answered; other artifacts go on', async () => {
  const id = await pc.publish('Conflict', { 'a.txt': 'one', 'b.txt': 'one', 'c.txt': 'one' });
  const other = await pc.publish('Other', { 'a.txt': 'one' });
  await pc.sync(id);
  pc.write(id, 'a.txt', 'here');
  pc.write(id, 'b.txt', 'here');
  pc.write(id, 'c.txt', null);
  host.edit(id, 'a.txt', 'there');
  host.edit(id, 'c.txt', 'there');
  const told = pc.messages().length;
  host.requests.length = 0;
  const { status } = await pc.sync(id);
  assert.equal(status.state, 'conflict');
  assert.deepEqual(status.conflicts.map((c) => [c.path, c.kind, c.offers]), [['a.txt', 'changed', ['mine', 'site']], ['c.txt', 'deleted-here', ['site', 'mine']]]);
  assert.deepEqual(status.conflicts[1]!.files, { base: '_agent/conflicts/c.txt/base', local: null, site: '_agent/conflicts/c.txt/site' });
  assert.deepEqual(['base', 'local', 'site'].map((side) => pc.read(id, `_agent/conflicts/a.txt/${side}`)), ['one', 'here', 'there']);
  assert.equal(host.count('files', 'POST'), 0);
  assert.deepEqual([pc.read(id, 'a.txt'), pc.read(id, 'b.txt'), pc.read(id, 'c.txt'), host.text(id, 'b.txt')], ['here', 'here', null, 'one']);
  // Told once for the same conflicts, over a restart too; a new one is told by itself.
  assert.equal(pc.messages().length, told + 1);
  await pc.sync(id);
  pc.restart();
  assert.equal(pc.status(id).state, 'conflict');
  await pc.sync(id);
  assert.equal(pc.messages().length, told + 1);
  assert.match(pc.messages().at(-1)!, /a\.txt; c\.txt, deleted here and changed there/);
  host.edit(id, 'b.txt', 'there');
  await pc.sync(id);
  assert.equal(pc.messages().length, told + 2);
  assert.match(pc.messages().at(-1)!, /cannot be joined by themselves: b\.txt\./);
  // Another artifact syncs on.
  pc.write(other, 'a.txt', 'two');
  assert.equal((await pc.sync(other)).status.state, 'synced');
  // Answers to some: kept, and the others still wait.
  assert.equal((await pc.sync(id, { answers: [{ path: 'a.txt', use: 'site' }] })).status.conflicts.map((c) => c.path).join(), 'b.txt,c.txt');
  assert.equal(pc.read(id, 'a.txt'), 'here');
  await assert.rejects(pc.sync(id, { answers: [{ path: 'nope.txt', use: 'mine' }] }), { code: 'invalid_argument' });
  await assert.rejects(pc.sync(id, { answers: [{ path: 'b.txt', use: 'both' }] }), { code: 'invalid_argument' });
  const done = await pc.sync(id, { answers: [{ path: 'b.txt', use: 'mine' }, { path: 'c.txt', use: 'site' }] });
  assert.equal(done.status.state, 'synced');
  assert.deepEqual(done.status.conflicts, []);
  // What a session was told and has not read yet has nothing to ask the person any more.
  assert.equal(pc.messages().length, told);
  for (const [path, text] of [['a.txt', 'there'], ['b.txt', 'here'], ['c.txt', 'there']] as const) {
    assert.equal(pc.read(id, path), text);
    assert.equal(host.text(id, path), text);
  }
  assert.equal(existsSync(join(pc.record(id).root, '_agent', 'conflicts')), false);
});

test('an answer to a version that changed since is asked for again', async () => {
  const id = await pc.publish('Stale', { 'a.txt': 'one' });
  await pc.sync(id);
  pc.write(id, 'a.txt', 'here');
  host.edit(id, 'a.txt', 'there');
  await pc.sync(id);
  host.edit(id, 'a.txt', 'later');
  const done = await pc.sync(id, { answers: [{ path: 'a.txt', use: 'mine' }] });
  assert.equal(done.status.state, 'conflict');
  assert.equal(host.text(id, 'a.txt'), 'later');
  assert.equal(pc.read(id, '_agent/conflicts/a.txt/site'), 'later');
  // The same text written on both sides settles it without an answer.
  pc.write(id, 'a.txt', 'later');
  assert.equal((await pc.sync(id)).status.state, 'synced');
});

test('a file saved here while a sync runs is not written over: it goes with the same sync', async () => {
  const id = await pc.publish('During', { 'a.txt': 'one', 'b.txt': 'one', 'c.txt': 'one' });
  await pc.sync(id);
  pc.write(id, 'a.txt', 'here');
  host.edit(id, 'b.txt', 'there');
  host.edit(id, 'c.txt', 'there');
  let times = 0;
  pc.onStep = (name) => {
    if (name !== 'wrote b.txt' || times++) return;
    pc.write(id, 'a.txt', 'here, later');
    pc.write(id, 'd.txt', 'new');
  };
  const done = await pc.sync(id);
  assert.equal(done.status.state, 'changed', 'what was saved after its turn waits for the next sync');
  pc.onStep = null;
  await pc.sync(id);
  assert.deepEqual([host.text(id, 'a.txt'), host.text(id, 'd.txt'), pc.read(id, 'c.txt')], ['here, later', 'new', 'there']);
  // Saved just before its turn to be written: the sync starts over.
  host.edit(id, 'b.txt', 'site');
  times = 0;
  pc.onStep = (name) => void (name === 'coming' && !times++ && pc.write(id, 'b.txt', 'mine'));
  const clash = await pc.sync(id);
  assert.equal(clash.status.state, 'conflict');
  assert.equal(pc.read(id, 'b.txt'), 'mine');
  assert.equal(pc.read(id, '_agent/conflicts/b.txt/site'), 'site');
});

test('files under _blobs/ are kept from both sides; one deleted goes unless a file still names it', async () => {
  const id = await pc.publish('Blobs', { 'a.txt': 'used.png', '_blobs/used.png': 'u', '_blobs/old.png': 'o', '_blobs/gone.png': 'g' });
  await pc.sync(id);
  pc.write(id, '_blobs/here.png', 'h');
  pc.write(id, '_blobs/old.png', null);
  pc.write(id, '_blobs/used.png', null);
  host.edit(id, '_blobs/there.png', 't');
  host.edit(id, '_blobs/gone.png', null);
  const done = await pc.sync(id);
  assert.equal(done.status.state, 'synced');
  for (const path of ['_blobs/here.png', '_blobs/there.png', '_blobs/used.png']) {
    assert.ok(pc.read(id, path), path);
    assert.equal(host.text(id, path), pc.read(id, path));
  }
  for (const path of ['_blobs/old.png', '_blobs/gone.png']) assert.deepEqual([pc.read(id, path), host.text(id, path)], [null, null], path);
  // Their contents are not kept a second time.
  const kept = readdirSync(join(pc.kept(id), 'base'));
  assert.deepEqual(kept, [sha('used.png')]);
});

test('a title changed on one side is the other’s too; changed on both it is a conflict, answered like a file', async () => {
  const id = await pc.publish('Name', { 'a.txt': 'one' });
  await pc.sync(id);
  pc.store.update(id, { title: 'Named here' });
  assert.equal((await pc.sync(id)).status.state, 'synced');
  assert.equal(host.artifacts.get(id)!.title, 'Named here');
  Object.assign(host.artifacts.get(id)!, { title: 'Named there' });
  host.edit(id, 'a.txt', 'two');
  await pc.sync(id);
  assert.equal(pc.record(id).title, 'Named there');
  pc.store.update(id, { title: 'Mine' });
  Object.assign(host.artifacts.get(id)!, { title: 'Theirs' });
  host.edit(id, 'a.txt', 'three');
  const { status } = await pc.sync(id);
  assert.deepEqual(status.conflicts.map((c) => [c.path, c.label, c.fields]), [['.artifact.json', 'Title', ['title']]]);
  assert.equal(pc.read(id, 'a.txt'), 'two');
  assert.equal((await pc.sync(id, { answers: [{ path: '.artifact.json', use: 'mine' }] })).status.state, 'synced');
  assert.deepEqual([host.artifacts.get(id)!.title, pc.record(id).title, pc.read(id, 'a.txt')], ['Mine', 'Mine', 'three']);
});

test('an artifact whose files hold its title gets it with them', async () => {
  const id = await pc.publish('Deck', { 'project/deck.json': '{"title":"Deck"}' }, 'slides');
  await pc.sync(id);
  host.edit(id, 'project/deck.json', '{"title":"Deck two"}');
  host.artifacts.get(id)!.title = 'Deck two';
  await pc.sync(id);
  assert.equal(pc.record(id).title, 'Deck two');
  pc.write(id, 'project/deck.json', '{"title":"Deck three"}');
  pc.store.update(id, { title: 'Deck three' });
  host.requests.length = 0;
  assert.equal((await pc.sync(id)).status.state, 'synced');
  assert.equal(host.artifacts.get(id)!.title, 'Deck three');
  assert.equal(host.count('rename'), 0);
});

test('a page’s capabilities travel both ways', async () => {
  host.pages = true;
  const root = pc.create('Page', { 'index.html': '<title>Page</title>' }, 'page');
  pc.store.setCapabilities(root.id, { db: {} });
  await pc.hub.publish(pc.record(root.id), 'dev');
  const { id } = root;
  await pc.sync(id);
  assert.equal(host.count('capabilities'), 0);
  pc.store.setCapabilities(id, { db: {}, chat: {} });
  assert.deepEqual((await pc.sync(id)).sent, ['.artifact.json']);
  assert.deepEqual(host.capabilityLog.at(-1), { id, capabilities: { db: {}, chat: {} } });
  host.emit({ type: 'artifact', artifact: id, capabilities: { files: {} } });
  await pc.sync(id);
  assert.deepEqual(pc.record(id).capabilities, { files: {} });
  assert.equal((await pc.sync(id)).status.state, 'synced');
});

test('comments and requests are handed over once with a sync, their pictures here before; others’ events are left to them', async () => {
  const id = await pc.publish('Comments', { 'a.txt': 'one' });
  await pc.sync(id);
  host.artifacts.get(id)!.files.set('_comments/c1.png', Buffer.from('picture'));
  const thread = { id: 'c1', messages: [{ text: 'Look', annotation: { picture: '_comments/c1.png' } }] };
  let there: string | null = null;
  const real = pc.wakes.push.bind(pc.wakes);
  pc.wakes.push = (...items) => {
    there = pc.read(id, '_comments/c1.png');
    return real(...items);
  };
  const event = host.emit({ type: 'wake', artifact: id, threads: [thread as never], requests: [{ id: 'r1', kind: 'request', text: 'Do it' } as never] });
  const elsewhere = host.emit({ type: 'wake', artifact: 'art_0000000000', requests: [{ id: 'r2', kind: 'request', text: 'Not here' } as never] });
  const done = await pc.sync(id);
  assert.equal(done.delivered, 2);
  assert.equal(there, 'picture');
  assert.equal(pc.wakes.filter((wake) => wake.id === id).length, 2);
  assert.ok(host.acked.has(event.id));
  assert.ok(!host.acked.has(elsewhere.id) && host.skipped.get(pc.name)?.has(elsewhere.id));
  assert.equal((await pc.sync(id)).delivered, 0);
  assert.equal(pc.wakes.filter((wake) => wake.id === id).length, 2);
});

test('an acknowledgement the site did not take is sent again, and nothing is handed over twice', async () => {
  const id = await pc.publish('Ack', { 'a.txt': 'one' });
  await pc.sync(id);
  host.failAck = true;
  host.emit({ type: 'wake', artifact: id, requests: [{ id: 'r3', kind: 'request', text: 'Once' } as never] });
  await pc.sync(id);
  pc.restart();
  await pc.sync(id);
  host.failAck = false;
  await pc.sync(id);
  assert.equal(pc.wakes.filter((wake) => wake.id === id).length, 1);
  assert.equal(pc.hub.remotes.get('dev')?.handledEvents, undefined);
});

test('a change larger than one request goes in parts, what names the pictures last and whole; too much is said, not cut', async () => {
  const id = await pc.publish('Large', { 'a.txt': 'one' });
  await pc.sync(id);
  host.limits = { maxBodyBytes: 40_000, maxFileBytes: 20_000 };
  pc.hub.forgetHello('dev');
  pc.write(id, 'a.txt', 'two');
  for (const n of [1, 2, 3, 4]) pc.write(id, `_blobs/${n}.bin`, Buffer.alloc(18_000, n));
  host.writes.length = 0;
  const done = await pc.sync(id);
  assert.equal(done.status.state, 'synced', done.status.error?.message);
  assert.ok(host.count('files', 'POST') > 1);
  assert.equal(host.writes.at(-1)?.path, 'a.txt');
  assert.equal(done.sent.length, 5);
  for (const n of [1, 2, 3]) pc.write(id, `t${n}.txt`, 'x'.repeat(15_000));
  const together = await pc.sync(id);
  assert.deepEqual([together.status.state, together.status.error?.code], ['failed', 'too_large']);
  assert.equal(host.text(id, 't1.txt'), null);
  for (const n of [1, 2, 3]) pc.write(id, `t${n}.txt`, n === 1 ? 'y'.repeat(20_001) : null);
  const one = await pc.sync(id);
  assert.match(one.status.error?.message ?? '', /t1\.txt/);
  pc.hub.forgetHello('dev');
});

test('its folder gone or emptied deletes nothing on the site', async () => {
  const id = await pc.publish('Emptied', { 'a.txt': 'one', 'b.txt': 'one' });
  await pc.sync(id);
  pc.write(id, 'a.txt', null);
  pc.write(id, 'b.txt', null);
  const emptied = await pc.sync(id);
  assert.equal(emptied.status.state, 'failed');
  assert.equal(host.text(id, 'a.txt'), 'one');
  rmSync(pc.record(id).root, { recursive: true });
  assert.equal((await pc.sync(id)).status.state, 'failed');
  assert.equal(host.text(id, 'b.txt'), 'one');
});

test('what was kept is lost or damaged: one side’s change still goes, both sides’ is a conflict and never a silent choice', async () => {
  const id = await pc.publish('Damaged', { 'a.txt': 'one', 'b.txt': 'one b', 'c.txt': 'one c' });
  await pc.sync(id);
  const base = join(pc.kept(id), 'base');
  writeFileSync(join(base, sha('one')), 'not it');
  rmSync(join(base, sha('one b')));
  writeFileSync(join(pc.kept(id), 'state.json'), '{"conflicts": [{');
  pc.restart();
  pc.write(id, 'a.txt', 'here');
  host.edit(id, 'a.txt', 'there');
  pc.write(id, 'b.txt', 'here');
  host.edit(id, 'c.txt', 'there');
  const { status } = await pc.sync(id);
  assert.deepEqual(status.conflicts.map((c) => [c.path, c.files.base]), [['a.txt', null]]);
  assert.equal(host.text(id, 'a.txt'), 'there');
  assert.equal((await pc.sync(id, { answers: [{ path: 'a.txt', use: 'mine' }] })).status.state, 'synced');
  assert.deepEqual([host.text(id, 'a.txt'), host.text(id, 'b.txt'), pc.read(id, 'c.txt')], ['here', 'here', 'there']);
  // The whole folder gone: it is made again.
  rmSync(pc.kept(id), { recursive: true });
  pc.restart();
  pc.write(id, 'a.txt', 'more');
  assert.equal((await pc.sync(id)).status.state, 'synced');
  assert.deepEqual(readdirSync(base).sort(), [sha('here'), sha('more'), sha('there')].sort());
  if (process.platform !== 'win32') {
    assert.equal(statSync(pc.kept(id)).mode & 0o777, 0o700);
    assert.equal(statSync(join(pc.kept(id), 'state.json')).mode & 0o777, 0o600);
    assert.equal(statSync(join(base, sha('here'))).mode & 0o777, 0o600);
  }
});

test('a push that does not say what it came after: what the site has by then is read, not guessed', async () => {
  const id = await pc.publish('From', { 'a.txt': 'one', 'b.txt': 'one' });
  await pc.sync(id);
  host.hidesFrom = true;
  try {
    pc.write(id, 'a.txt', 'two');
    pc.onStep = (name) => {
      if (name !== 'sending') return;
      pc.onStep = null;
      host.edit(id, 'b.txt', 'there');
    };
    const { status } = await pc.sync(id);
    assert.deepEqual([pc.read(id, 'b.txt'), host.text(id, 'a.txt'), status.state, status.incoming], ['there', 'two', 'synced', false]);
    assert.equal(pc.record(id).remote!.change, host.artifacts.get(id)!.change);
  } finally {
    host.hidesFrom = false;
  }
});

test('what is lost of the last sync is never taken for a file that was not there', async () => {
  const id = await pc.publish('Lost', { 'same.txt': '1', 'here.txt': '2', 'there.txt': '3', 'both.txt': '4', 'edited.txt': '5', 'kept.txt': '6' });
  await pc.sync(id);
  const base = join(pc.kept(id), 'base');
  for (const name of readdirSync(base)) rmSync(join(base, name));
  // The same change on both sides, a file deleted on one or on both and changed on the other, and one each side changed.
  for (const [path, here, there] of [['same.txt', 'x', 'x'], ['here.txt', null, 'there'], ['there.txt', 'here', null], ['both.txt', null, null], ['edited.txt', 'here', 'there']] as const) {
    pc.write(id, path, here);
    host.edit(id, path, there);
  }
  const { status } = await pc.sync(id);
  assert.deepEqual(status.conflicts.map((c) => [c.path, c.kind]), [['edited.txt', 'changed'], ['here.txt', 'deleted-here'], ['there.txt', 'deleted-there']]);
  assert.equal(pc.read(id, 'here.txt'), null);
  const answered = await pc.sync(id, { answers: [{ path: 'edited.txt', use: 'site' }, { path: 'here.txt', use: 'mine' }, { path: 'there.txt', use: 'mine' }] });
  assert.equal(answered.status.state, 'synced');
  for (const [path, text] of [['same.txt', 'x'], ['here.txt', null], ['there.txt', 'here'], ['both.txt', null], ['edited.txt', 'there'], ['kept.txt', '6']] as const) {
    assert.deepEqual([pc.read(id, path), host.text(id, path)], [text, text], path);
  }
});

test('answers can bring up another conflict: the ones given stay while their files do', async () => {
  // Two files that come back make it unclear in which order they go.
  const other = new Computer(host, {
    merge: (input) => {
      const out = wholeFiles(input);
      const back = ['a.txt', 'b.txt'].every((path) => input.base.has(path) && !input.local.has(path) && out.files.has(path));
      if (back && !out.conflicts.length && !input.answers?.some((answer) => answer.path === 'order.txt')) out.conflicts.push({ path: 'order.txt', kind: 'changed', fields: ['order'], offers: ['mine', 'site'] });
      return out;
    },
  });
  try {
    const id = await other.publish('Rounds', { 'a.txt': '1', 'b.txt': '1', 'order.txt': 'ab' });
    await other.sync(id);
    for (const path of ['a.txt', 'b.txt']) {
      other.write(id, path, null);
      host.edit(id, path, '2');
    }
    const asked = async (answers: ConflictAnswer[] = []): Promise<string[]> => (await other.sync(id, { answers })).status.conflicts.map((c) => c.path);
    assert.deepEqual(await asked(), ['a.txt', 'b.txt']);
    assert.deepEqual(await asked([{ path: 'a.txt', use: 'site' }]), ['b.txt']);
    assert.deepEqual(await asked([{ path: 'b.txt', use: 'site' }]), ['order.txt']);
    assert.equal(other.messages().filter((text) => text.includes(id)).length, 2);
    assert.deepEqual(readdirSync(join(other.record(id).root, '_agent', 'conflicts')), ['order.txt']);
    // One of the files changed since: what "deleted" was said about is another one, and that alone is asked again.
    other.write(id, 'a.txt', 'made again');
    assert.deepEqual(await asked([{ path: 'order.txt', use: 'mine' }]), ['a.txt']);
    assert.equal(host.text(id, 'a.txt'), '2');
    assert.deepEqual(await asked([{ path: 'a.txt', use: 'mine' }]), []);
    assert.deepEqual([host.text(id, 'a.txt'), other.read(id, 'b.txt'), other.status(id).state], ['made again', '2', 'synced']);
  } finally {
    other.close();
  }
});

test('a file caught half written is not sent, nor what belongs with it; whole again, everything goes', async () => {
  const id = await pc.publish('Half', { 'index.json': '{"files": []}', 'notes.json': 'never JSON', 'a.txt': 'one' });
  await pc.sync(id);
  pc.write(id, 'index.json', '{"files": ["b.t');
  pc.write(id, 'b.txt', 'new');
  host.edit(id, 'a.txt', 'there');
  const early = await pc.sync(id, { reason: 'quiet' });
  assert.deepEqual([early.sent, early.status.state, early.status.changes, early.status.error], [[], 'changed', 2, null]);
  // Who asks is told at once.
  const asked = await pc.sync(id, { reason: 'asked' });
  assert.deepEqual([asked.sent, asked.status.state, asked.status.error?.code], [[], 'failed', 'error']);
  assert.match(asked.status.error!.message, /^index\.json: not valid JSON/);
  assert.deepEqual([host.text(id, 'b.txt'), host.text(id, 'index.json')], [null, '{"files": []}']);
  await assert.rejects(pc.hub.unpublish(pc.record(id)), { code: 'connect_failed', fix: 'Try again once that is mended.' });
  // Finished while the sync waits for it, it goes with that one.
  const goes = pc.sync(id);
  setTimeout(() => pc.write(id, 'index.json', '\uFEFF{"files": ["b.txt"]}'), 250);
  const done = await goes;
  assert.deepEqual([done.sent, done.received, done.status.state, done.status.error], [['b.txt', 'index.json'], ['a.txt'], 'synced', null]);
  // One that is no JSON on purpose is a file like any other.
  pc.write(id, 'notes.json', 'still not');
  assert.deepEqual((await pc.sync(id)).sent, ['notes.json']);
});

test('removed on its site it is a plain local artifact, its unsent changes as they are, and its session is told', async () => {
  const id = await pc.publish('Removed', { 'a.txt': 'one' });
  await pc.sync(id);
  pc.write(id, 'a.txt', 'unsent');
  host.trash(id);
  const told = pc.messages().length;
  await assert.rejects(pc.sync(id), { code: 'not_found' });
  assert.equal(pc.record(id).remote, null);
  assert.equal(pc.read(id, 'a.txt'), 'unsent');
  assert.equal(pc.messages().length, told + 1);
  assert.equal(existsSync(pc.kept(id)), false);
  assert.equal(pc.copies.status(id), null);
});

test('unpublishing brings the site’s version home first, and a conflict keeps it published', async () => {
  const id = await pc.publish('Unpublished', { 'a.txt': 'one' });
  await pc.sync(id);
  host.edit(id, 'a.txt', 'there');
  pc.write(id, 'a.txt', 'here');
  await assert.rejects(pc.hub.unpublish(pc.record(id)), { code: 'conflict' });
  assert.ok(host.artifacts.has(id));
  await pc.sync(id, { answers: [{ path: 'a.txt', use: 'site' }] });
  host.edit(id, 'a.txt', 'last');
  await pc.hub.unpublish(pc.record(id));
  assert.equal(pc.read(id, 'a.txt'), 'last');
  assert.equal(existsSync(pc.kept(id)), false);
  assert.equal(pc.record(id).remote, null);
});

test('the site is told where a request it sent stands, at the next sync', async () => {
  const id = await pc.publish('Requests', { 'a.txt': 'one' });
  await pc.sync(id);
  host.emit({ type: 'wake', artifact: id, requests: [{ id: 'r9', kind: 'request', text: 'Do it' } as never] });
  await pc.sync(id);
  host.requestStates.length = 0;
  host.requests.length = 0;
  pc.hub.requestState('dev', id, { id: 'r9', kind: 'request', state: 'done' });
  await new Promise((done) => setTimeout(done, 400));
  assert.deepEqual(routes(), []);
  await pc.sync(id);
  await until(() => host.requestStates.length > 0);
  assert.deepEqual(host.requestStates.at(-1), { artifact: id, id: 'r9', kind: 'request', state: 'done' });
});
