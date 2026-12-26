/**
 * Local copies on two computers of one person, and the real Node host (`packages/host`), over real HTTP. What holds here
 * holds for a site that says what changed (`features.sync`) and for one that does not.
 */

import { tempDir, until } from './helpers.ts';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { DEFAULT_SETTINGS, type ShellBoot } from '@openartifactsai/protocol';
import type { UserRecord } from '../../host/src/core/types.ts';
import { mergeFiles } from '../src/replica/merge/index.ts';
import { linkDevice, linkToken } from '../src/remote.ts';
import { TypeRegistry } from '../src/types.ts';
import { call, startRealHost, type RealHost } from './real-host.ts';
import { Computer } from './replica-rig.ts';

process.env.OPEN_ARTIFACTS_LINK_RETRY_MS = '100';

let real: RealHost;
let ada: UserRecord;
let cookie: string;
let one: Computer;
let two: Computer;
let board = '';
let page = '';

/** A computer Ada approved on the site. */
async function computer(): Promise<Computer> {
  const start = await linkDevice(real.app, { client: { name: 'test' } });
  assert.equal((await real.decide(cookie, start.user_code)).status, 200);
  const answer = await linkToken(real.app, { grant_type: 'device_code', device_code: start.device_code });
  assert.ok('token' in answer, JSON.stringify(answer));
  const library = tempDir('oa-replica-library-');
  const pc = new Computer(
    { url: real.app, connect: () => answer.token as ReturnType<Computer['host']['connect']> },
    { merge: mergeFiles, pull: { types: new TypeRegistry(() => DEFAULT_SETTINGS, { installedDir: null }), workspace: () => null, place: () => join(library, 'copy') } },
  );
  pc.hub.start();
  return pc;
}

/** A request of the artifact's page on the site. */
async function onPage<T>(route: string, body?: unknown): Promise<T> {
  const answer = await call(real.port, body === undefined ? 'GET' : 'POST', `${page}_api/${route}`, body === undefined ? {} : { 'content-type': 'application/json' }, body === undefined ? undefined : JSON.stringify(body));
  assert.equal(answer.status, 200, answer.body);
  return JSON.parse(answer.body) as T;
}

const note = (text: string): string => JSON.stringify({ type: 'note', x: 0, y: 0, text, color: 'blue' });
const onSite = async (id: string): Promise<string | undefined> => (await onPage<{ data: { text?: string } | null }>(`db/get?path=elements/${id}`)).data?.text;
const edit = (id: string, text: string): Promise<unknown> => onPage('db/write', { client: 'tab', writes: [{ op: 'set', path: `elements/${id}`, data: JSON.parse(note(text)) }] });

before(async () => {
  real = await startRealHost();
  ({ user: ada, cookie } = await real.person('Ada', 'ada@example.com'));
  one = await computer();
  two = await computer();
});
after(async () => {
  one?.close();
  two?.close();
  await real?.stop();
});

test('what each side changed is on both after a sync, and the site keeps no stream for a copy', async () => {
  board = await one.publish('Board', { 'db/elements/a.json': note('A'), 'db/elements/b.json': note('B') }, 'whiteboard');
  const boot = await call(real.port, 'GET', `${real.app}/api/open-artifacts.artifacts.boot?id=${board}`, { cookie });
  page = (JSON.parse(boot.body) as ShellBoot).pageUrl!;
  assert.ok(page, boot.body);
  assert.equal(await onSite('a'), 'A');
  one.write(board, 'db/elements/a.json', note('A here'));
  one.write(board, 'db/elements/c.json', note('C'));
  await edit('b', 'B there');
  const done = await one.sync(board);
  assert.deepEqual([done.status.state, done.status.error, done.sent], ['synced', null, ['db/elements/a.json', 'db/elements/c.json']]);
  // The site also made what a board has besides its elements when its page opened.
  assert.deepEqual(done.received.filter((path) => path.startsWith('db/elements/')), ['db/elements/b.json']);
  assert.match(one.read(board, 'db/elements/b.json')!, /B there/);
  assert.deepEqual([await onSite('a'), await onSite('b'), await onSite('c')], ['A here', 'B there', 'C']);
  await until(() => !real.host.link.presence.online(ada.id), 5_000);
  // Nothing new: nothing goes or comes.
  const again = await one.sync(board);
  assert.deepEqual([again.sent, again.received, again.status.state], [[], [], 'synced']);
});

test('a second computer works on a copy of its own; what both changed is asked and answered', async () => {
  two.here();
  assert.deepEqual(await two.copies.pull(`${real.app}/a/${board}`), { id: board, created: true });
  assert.match(two.read(board, 'db/elements/c.json')!, /"C"/);
  one.write(board, 'db/elements/a.json', note('A of one'));
  one.write(board, 'db/elements/c.json', null);
  two.write(board, 'db/elements/c.json', note('C of two'));
  two.write(board, 'db/elements/d.json', note('D'));
  assert.equal((await one.sync(board)).status.state, 'synced');
  const { status, sent } = await two.sync(board);
  assert.deepEqual([status.state, sent, status.conflicts.map((conflict) => [conflict.path, conflict.kind])], ['conflict', [], [['db/elements/c.json', 'deleted-there']]]);
  assert.equal(await onSite('d'), undefined);
  assert.equal((await two.sync(board, { answers: [{ path: 'db/elements/c.json', use: 'mine' }] })).status.state, 'synced');
  assert.equal((await one.sync(board)).status.state, 'synced');
  const texts = { a: 'A of one', b: 'B there', c: 'C of two', d: 'D' };
  for (const [id, text] of Object.entries(texts)) {
    assert.equal(await onSite(id), text);
    for (const pc of [one, two]) assert.equal(JSON.parse(pc.read(board, `db/elements/${id}.json`)!).text, text);
  }
});

test('a comment sent to the agent on the site comes with the next sync, once', async () => {
  const { thread } = await onPage<{ thread: { id: string } }>('comments/create', { input: { anchor: '{"element":"a"}', label: 'Note', text: 'Make it blue' } });
  await onPage('comments/send', { threadId: thread.id });
  const { delivered, status } = await one.sync(board);
  assert.deepEqual([delivered, status.error], [1, null]);
  assert.deepEqual(one.wakes.map((wake) => [wake.id, wake.requests.map((request) => request.comment?.id)]), [[board, [thread.id]]]);
  assert.match(one.read(board, 'comments.json') ?? '', /Make it blue/);
  assert.equal((await one.sync(board)).delivered, 0);
  assert.equal(one.wakes.length, 1);
});
