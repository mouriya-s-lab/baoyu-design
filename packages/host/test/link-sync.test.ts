/**
 * The Link for a computer that keeps its own copies and asks from time to time (`hello.features.sync`): change numbers
 * in the catalog, `link.changes`, which events each computer has had, `link.files` with `atomic` and `by`, and copies on
 * `link.agents`.
 */

import assert from 'node:assert/strict';
import { readFile, readdir, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { LINK_API_PREFIX, type LinkChanges, type LinkEvent, type LinkFilesResult, type LinkManifest } from '@openartifactsai/protocol';
import { LINK_CHANGES_MAX, LINK_CHANGES_MAX_EVENTS } from '../src/core/link/changes.ts';
import type { AppCtx } from '../src/core/app/index.ts';
import { cloudAgent } from '../src/core/app/views.ts';
import { createArtifactFiles } from '../src/node/files.ts';
import { ownerPresence } from '../src/core/link/owner-agent.ts';
import type { ArtifactRow, UserRecord } from '../src/core/types.ts';
import { b64, EventReader, makeLinkHost, until, type LinkHost } from './link-fixture.ts';

const DAY = 24 * 3600_000;

const changes = async (host: LinkHost, token: string, query: { since?: string; after?: string } = {}): Promise<LinkChanges> => {
  const response = await host.fetch(`${LINK_API_PREFIX}changes?${new URLSearchParams(query)}`, { token });
  assert.equal(response.status, 200);
  return (await response.json()) as LinkChanges;
};
const manifest = async (host: LinkHost, token: string, id: string): Promise<LinkManifest> => (await (await host.fetch(`${LINK_API_PREFIX}manifest?id=${id}`, { token })).json()) as LinkManifest;
const push = async (host: LinkHost, token: string, body: Record<string, unknown>): Promise<LinkFilesResult> => {
  const response = await host.call('files', token, body);
  const text = await response.text();
  assert.equal(response.status, 200, text);
  return JSON.parse(text) as LinkFilesResult;
};
const numberOf = async (host: LinkHost, id: string): Promise<number> => (await host.catalog.getArtifact(id))!.change!;
const open = async (host: LinkHost, token: string, after?: string): Promise<{ reader: EventReader; end(): Promise<void> }> => {
  const abort = new AbortController();
  const reader = new EventReader(await host.fetch(`${LINK_API_PREFIX}events${after ? `?after=${after}` : ''}`, { token, signal: abort.signal }));
  return {
    reader,
    async end() {
      await reader.cancel();
      abort.abort();
    },
  };
};
/** An event of `kind` in the person's outbox, as the host writes it. */
const tell = async (host: LinkHost, artifact: ArtifactRow, kind: string, payload: unknown = {}): Promise<string> => {
  const row = await host.catalog.appendOutbox({ artifactId: artifact.id, toUser: artifact.ownerUser, kind, payload });
  host.events.emit('outbox', { userId: artifact.ownerUser });
  return String(row.id);
};
const ids = (events: LinkEvent[]): string[] => events.map((event) => event.id);

/** A person with two linked computers and an artifact. */
async function twoComputers(host: LinkHost): Promise<{ ada: UserRecord; one: string; two: string; oneId: string; twoId: string; art: ArtifactRow }> {
  const { user: ada } = await host.person('Ada');
  const one = await host.token(ada);
  const two = await host.token(ada);
  return { ada, one: one.access, two: two.access, oneId: one.id, twoId: two.id, art: await host.artifact(ada) };
}

test('change numbers: every catalog write that a manifest or a title may show gives a new one, from one counter', async (t) => {
  const host = await makeLinkHost();
  t.after(() => host.close());
  const { catalog } = host;
  const { user: ada } = await host.person('Ada');
  const a = await host.artifact(ada);
  const b = await host.artifact(ada);
  assert.ok(b.change! > a.change!, 'one counter for the site');
  let last = b.change!;
  const gives = async (what: string, id: string, act: () => Promise<unknown>): Promise<void> => {
    await act();
    const now = await numberOf(host, id);
    assert.ok(now > last, `${what}: ${now} after ${last}`);
    last = now;
    assert.equal((await catalog.changeCounter()).last, now, what);
  };
  await gives('touchArtifact', a.id, () => catalog.touchArtifact(a.id));
  await gives('touchContent, the same title', a.id, async () => catalog.touchContent((await catalog.getArtifact(a.id))!, async () => 'Board'));
  await gives('touchContent, no title', b.id, async () => catalog.touchContent((await catalog.getArtifact(b.id))!, async () => undefined));
  await gives('touchContent, a new title', a.id, async () => catalog.touchContent((await catalog.getArtifact(a.id))!, async () => 'New name'));
  await gives('touchContent while a rename is under way', a.id, async () => {
    const row = (await catalog.getArtifact(a.id))!;
    await catalog.renameArtifact(row, 'Renamed', async () => {
      const before = await numberOf(host, a.id);
      await catalog.touchContent((await catalog.getArtifact(a.id))!, async () => 'Renamed');
      assert.ok((await numberOf(host, a.id)) > before);
      return { title: 'Renamed' };
    });
  });
  assert.equal((await catalog.getArtifact(a.id))!.title, 'Renamed');
  await gives('a title a page proposes', a.id, async () => catalog.touchContent((await catalog.getArtifact(a.id))!, async () => undefined, { title: 'Proposed', proposed: true }));
  await gives('trash', a.id, () => catalog.trashArtifact(a.id));
  await gives('restore', a.id, () => catalog.restoreArtifact(a.id));
  await gives('noteChange', b.id, () => catalog.noteChange(b.id));
  // Only when it got none since a time: what an earlier number covers already counts once.
  const at = host.ctx.now().toISOString();
  assert.equal(await catalog.noteChange(b.id, { since: at }), false);
  assert.equal(await numberOf(host, b.id), last);
  host.advance(1000);
  await gives('noteChange, nothing since', b.id, async () => assert.equal(await catalog.noteChange(b.id, { since: host.ctx.now().toISOString() }), true));
  assert.equal(await catalog.noteChange('art_none'), false);
  assert.equal((await catalog.changeCounter()).last, last, 'no number is taken for nothing');
  // What a manifest does not show gives none.
  await catalog.setArtifactSettings(b.id, { viewersCanExport: false });
  assert.equal(await numberOf(host, b.id), last);
});

test('change numbers: writes at once get numbers of their own', async (t) => {
  const host = await makeLinkHost();
  t.after(() => host.close());
  const { user: ada } = await host.person('Ada');
  const rows = await Promise.all(Array.from({ length: 8 }, () => host.artifact(ada)));
  await Promise.all([...rows, ...rows].map((row) => host.catalog.touchArtifact(row.id)));
  const numbers = await Promise.all(rows.map((row) => numberOf(host, row.id)));
  assert.equal(new Set(numbers).size, rows.length);
});

test('link.changes: a cursor first, then the artifacts of the person changed since, from the catalog alone', async (t) => {
  const host = await makeLinkHost();
  t.after(() => host.close());
  const { user: ada } = await host.person('Ada');
  const { user: bob } = await host.person('Bob');
  const token = (await host.token(ada)).access;
  const a = await host.artifact(ada, undefined, { title: 'A' });
  const b = await host.artifact(ada, undefined, { title: 'B' });
  const c = await host.artifact(ada, undefined, { title: 'C' });
  const theirs = await host.artifact(bob);
  assert.deepEqual(((await (await host.fetch(`${LINK_API_PREFIX}hello`, { token })).json()) as { features: Record<string, unknown> }).features.sync, 1);

  // No room, type server, object or folder is asked for anything.
  for (const service of [host.services.files, host.services.titles, host.services.presence] as unknown as Array<Record<string, unknown>>) {
    for (const name of Object.keys(service)) if (typeof service[name] === 'function') service[name] = () => assert.fail(`${name} was called`);
  }
  for (const name of ['action', 'archive', 'contentTitle', 'importArchive', 'removeArtifact', 'refreshAccess'] as const) (host.services as unknown as Record<string, unknown>)[name] = () => assert.fail(`${name} was called`);

  const first = await changes(host, token);
  assert.deepEqual(first, { cursor: String(theirs.change), artifacts: [], events: [] });
  assert.deepEqual(await changes(host, token, { since: first.cursor }), first, 'nothing new');

  await host.catalog.touchArtifact(theirs.id);
  await host.catalog.touchArtifact(b.id);
  await host.catalog.touchArtifact(a.id);
  await host.catalog.touchArtifact(b.id);
  const second = await changes(host, token, { since: first.cursor });
  assert.deepEqual(second.artifacts, [
    { id: a.id, change: await numberOf(host, a.id), title: 'A' },
    { id: b.id, change: await numberOf(host, b.id), title: 'B' },
  ], 'each once, by number, none of anybody else');
  assert.equal(second.cursor, String(await numberOf(host, b.id)));
  assert.equal(second.more, undefined);

  // Gone in every way it can go.
  await host.catalog.trashArtifact(a.id);
  await host.catalog.deleteArtifact(b.id);
  await host.catalog.setArtifactOwner(c.id, bob.id);
  const third = await changes(host, token, { since: second.cursor });
  assert.deepEqual(third.artifacts.map(({ change: _, ...rest }) => rest), [
    { id: a.id, title: 'A', removed: true },
    { id: b.id, title: 'B', removed: true },
    { id: c.id, title: 'C', removed: true },
  ]);
  assert.ok(third.artifacts.every((row, index, all) => index === 0 || row.change > all[index - 1]!.change));
  // The new owner hears of it as of any other; back again, it is no removal.
  const bobs = await changes(host, (await host.token(bob)).access, { since: second.cursor });
  assert.deepEqual(bobs.artifacts.map(({ id, removed }) => ({ id, removed })), [{ id: c.id, removed: undefined }]);
  await host.catalog.setArtifactOwner(c.id, ada.id);
  await host.catalog.restoreArtifact(a.id);
  assert.deepEqual((await changes(host, token, { since: third.cursor })).artifacts.map(({ id, removed }) => ({ id, removed })), [
    { id: c.id, removed: undefined },
    { id: a.id, removed: undefined },
  ]);
  assert.deepEqual((await changes(host, token, { since: second.cursor })).artifacts.map(({ id, removed }) => ({ id, removed })), [
    { id: b.id, removed: true },
    { id: c.id, removed: undefined },
    { id: a.id, removed: undefined },
  ]);
});

test('link.changes: a cursor that is not this site\'s answers reset', async (t) => {
  const host = await makeLinkHost();
  t.after(() => host.close());
  const { user: ada } = await host.person('Ada');
  const token = (await host.token(ada)).access;
  const art = await host.artifact(ada);
  const { last } = await host.catalog.changeCounter();
  for (const since of [String(last + 1), 'x', '-1', '1.5', '9'.repeat(30)]) {
    assert.deepEqual(await changes(host, token, { since }), { cursor: String(last), artifacts: [], reset: true, events: [] }, since);
  }
  assert.equal((await changes(host, token, { since: '0' })).artifacts.length, 1, '0 is before everything');

  // A removal is told for a long time; a computer away for longer than that takes everything as possibly changed.
  await host.catalog.deleteArtifact(art.id);
  const gone = await host.catalog.changeCounter();
  host.advance(100 * DAY);
  await host.catalog.purgeNews();
  assert.equal((await changes(host, (await host.token(ada)).access, { since: String(last) })).artifacts[0]?.removed, true);
  host.advance(100 * DAY);
  const late = (await host.token(ada)).access;
  await host.catalog.purgeNews();
  assert.equal((await changes(host, late, { since: String(last) })).reset, true);
  assert.equal((await changes(host, late, { since: String(gone.last) })).reset, undefined, 'one that heard of it goes on');
});

test('link.changes: pages of artifacts and of events', async (t) => {
  const host = await makeLinkHost();
  t.after(() => host.close());
  const { user: ada } = await host.person('Ada');
  const token = (await host.token(ada)).access;
  const { catalog } = host;
  const count = LINK_CHANGES_MAX + 3;
  const made: string[] = [];
  for (let index = 0; index < count; index++) made.push((await catalog.createArtifact({ type: 'whiteboard', title: `N${index}`, ownerUser: ada.id })).id);
  const first = await changes(host, token, { since: '0' });
  assert.equal(first.artifacts.length, LINK_CHANGES_MAX);
  assert.equal(first.more, true);
  assert.equal(first.cursor, String(first.artifacts.at(-1)!.change));
  // One of the first page changes meanwhile: named again.
  await catalog.touchArtifact(made[0]!);
  const second = await changes(host, token, { since: first.cursor });
  assert.deepEqual(second.artifacts.map(({ id }) => id), [...made.slice(LINK_CHANGES_MAX), made[0]]);
  assert.equal(second.more, undefined);
  assert.equal(second.cursor, String((await catalog.changeCounter()).last));

  const art = (await catalog.getArtifact(made[0]!))!;
  const sent: string[] = [];
  for (let index = 0; index < LINK_CHANGES_MAX_EVENTS + 5; index++) sent.push(String((await catalog.appendOutbox({ artifactId: art.id, toUser: ada.id, kind: 'files', payload: { author: 'Bob', paths: [`f${index}`] } })).id));
  const page = await changes(host, token);
  assert.deepEqual(ids(page.events), sent.slice(0, LINK_CHANGES_MAX_EVENTS));
  assert.equal(page.moreEvents, true);
  const rest = await changes(host, token, { after: page.events.at(-1)!.id });
  assert.deepEqual(ids(rest.events), sent.slice(LINK_CHANGES_MAX_EVENTS));
  assert.equal(rest.moreEvents, undefined);
});

test('events per computer: news goes to each, what one acts on is done for all', async (t) => {
  const host = await makeLinkHost();
  t.after(() => host.close());
  const { one, two, art } = await twoComputers(host);
  const news = [await tell(host, art, 'files', { author: 'Bob', paths: ['a.html'] }), await tell(host, art, 'artifact', { title: 'Named' })];
  const acts = [await tell(host, art, 'wake', { requests: [{ id: 'r1', text: 'Do it' }] }), await tell(host, art, 'data-refresh', {})];

  assert.deepEqual(ids((await changes(host, one)).events), [...news, ...acts]);
  assert.deepEqual(ids((await changes(host, two)).events), [...news, ...acts], 'until one acknowledges, both are told');
  assert.equal((await host.call('ack', one, { ids: [...news, ...acts], follows: true })).status, 200);
  assert.deepEqual(ids((await changes(host, one)).events), []);
  assert.deepEqual(ids((await changes(host, two)).events), news, 'the news is still news here');

  // The streams follow the same rules, `after` or not.
  const first = await open(host, one);
  await first.reader.none();
  const second = await open(host, two);
  assert.deepEqual([(await second.reader.next()).id, (await second.reader.next()).id], news);
  await second.reader.none();
  await second.end();
  const again = await open(host, two, news[0]);
  assert.equal((await again.reader.next()).id, news[1]);
  await again.reader.none();
  // Live: both hear new news, and one a computer has had is not sent to it again.
  const live = await tell(host, art, 'files', { author: 'Bob', paths: ['b.html'] });
  assert.equal((await first.reader.next()).id, live);
  assert.equal((await again.reader.next()).id, live);
  await host.call('ack', two, { ids: [...news, live] });
  await again.end();
  const after = await open(host, two);
  await after.reader.none();
  await after.end();
  await first.end();
  assert.deepEqual(ids((await changes(host, one)).events), [live], 'one computer\'s word is not another\'s');
});

test('events per computer: skip passes over them here alone, a wake too', async (t) => {
  const host = await makeLinkHost();
  t.after(() => host.close());
  const { ada, one, two, art } = await twoComputers(host);
  const news = await tell(host, art, 'files', { author: 'Bob', paths: ['a.html'] });
  const wake = await tell(host, art, 'wake', { requests: [{ id: 'r1', text: 'Do it' }] });
  await changes(host, one);
  assert.equal((await host.call('ack', one, { ids: [], skip: [news, wake] })).status, 200);
  assert.deepEqual(ids((await changes(host, one)).events), []);
  assert.deepEqual(ids((await changes(host, two)).events), [news, wake]);
  assert.deepEqual((await host.catalog.requestsOf(art.id)).map(({ state }) => state), ['waiting'], 'the request still waits');
  await host.call('ack', two, { ids: [news, wake], follows: true });
  assert.deepEqual(ids((await changes(host, two)).events), []);
  // Bad ids are refused, and another person's are left alone.
  for (const skip of ['x', ['x'], [0]]) assert.equal((await host.call('ack', one, { ids: [], skip })).status, 400);
  const { user: bob } = await host.person('Bob');
  const bobs = await tell(host, await host.artifact(bob), 'files', { author: 'Ada', paths: ['a'] });
  await host.call('ack', one, { ids: [], skip: [bobs] });
  assert.deepEqual((await host.catalog.driver.all('SELECT token_id FROM outbox_seen WHERE outbox_id = ?', [Number(bobs)])), []);
  assert.equal((await host.catalog.listOutbox(ada.id)).length, 1, 'the news waits for a computer still to come');
});

test('events per computer: an older version\'s acknowledgement counts for itself, and a computer keeps its place across a refresh', async (t) => {
  const host = await makeLinkHost();
  t.after(() => host.close());
  const { user: ada } = await host.person('Ada');
  const old = await host.token(ada);
  const other = (await host.token(ada)).access;
  const art = await host.artifact(ada);
  const news = await tell(host, art, 'files', { author: 'Bob', paths: ['a.html'] });
  const wake = await tell(host, art, 'wake', { threads: [{ id: 't1' }] });
  await host.call('ack', old.access, { ids: [news, wake] });
  assert.deepEqual(ids((await changes(host, other)).events), [news]);
  const refreshed = await host.catalog.rotateAgentToken(old.refresh, 3600_000);
  assert.equal(refreshed?.token.id, old.id);
  assert.deepEqual(ids((await changes(host, refreshed!.accessToken)).events), []);
});

test('events per computer: one linked later is not told old news another one had, but what waits', async (t) => {
  const host = await makeLinkHost();
  t.after(() => host.close());
  const { user: ada } = await host.person('Ada');
  const art = await host.artifact(ada);
  const one = (await host.token(ada)).access;
  const had = await tell(host, art, 'files', { author: 'Bob', paths: ['a.html'] });
  assert.deepEqual(ids((await changes(host, one)).events), [had]);
  const waiting = await tell(host, art, 'artifact', { title: 'Named' });
  const wake = await tell(host, art, 'wake', { threads: [{ id: 't1' }] });
  host.advance(1000);
  const late = (await host.token(ada)).access;
  assert.deepEqual(ids((await changes(host, late)).events), [waiting, wake]);
});

test('events: a person who took a session over is told within a minute or not at all, by changes too', async (t) => {
  const host = await makeLinkHost();
  t.after(() => host.close());
  const { one, two, art } = await twoComputers(host);
  const row = await tell(host, art, 'agent-session', { action: 'take' });
  host.advance(61_000);
  assert.deepEqual(ids((await changes(host, one)).events), []);
  assert.equal((await host.catalog.listOutbox(art.ownerUser)).some(({ id }) => String(id) === row), false, 'done for every computer');
  assert.deepEqual(ids((await changes(host, two)).events), []);
});

test('events: a wake handed out by changes is no MCP call\'s, and one an MCP call took is not handed out', async (t) => {
  const host = await makeLinkHost();
  t.after(() => host.close());
  const { ada, one, art } = await twoComputers(host);
  const mine = Number(await tell(host, art, 'wake', { threads: [{ id: 't1' }] }));
  const theirs = Number(await tell(host, art, 'wake', { threads: [{ id: 't2' }] }));
  assert.equal(await host.catalog.claimOutbox(theirs, ada.id, 'mcp'), true);
  assert.deepEqual(ids((await changes(host, one)).events), [String(mine)]);
  assert.equal(await host.catalog.claimOutbox(mine, ada.id, 'mcp'), false);
});

test('news nobody comes for goes after 30 days, a wake stays', async (t) => {
  const host = await makeLinkHost();
  t.after(() => host.close());
  const { ada, art, one } = await twoComputers(host);
  await tell(host, art, 'files', { author: 'Bob', paths: ['a.html'] });
  await tell(host, art, 'artifact', { title: 'Named' });
  const wake = await tell(host, art, 'wake', { threads: [{ id: 't1' }] });
  await host.call('ack', one, { ids: [], skip: [wake] });
  host.advance(29 * DAY);
  assert.equal(await host.catalog.purgeNews(), 0);
  const recent = await tell(host, art, 'files', { author: 'Bob', paths: ['b.html'] });
  host.advance(2 * DAY);
  assert.equal(await host.catalog.purgeNews(), 2);
  assert.deepEqual((await host.catalog.listOutbox(ada.id)).map(({ id }) => String(id)), [wake, recent]);
  assert.equal((await host.catalog.driver.all('SELECT * FROM outbox_seen')).length, 1, 'passed over stays passed over while the wake waits');
  await host.catalog.ackOutbox(ada.id, [Number(wake)]);
  await host.catalog.purgeNews();
  assert.equal((await host.catalog.driver.all('SELECT * FROM outbox_seen')).length, 0);
});

test('files: atomic writes everything or nothing, and says which number it gave', async (t) => {
  const host = await makeLinkHost();
  t.after(() => host.close());
  const { user: ada } = await host.person('Ada');
  const token = (await host.token(ada)).access;
  const art = await host.artifact(ada, { 'a.html': 'a', 'b.html': 'b', 'db/x.json': '{}' });
  const root = join(host.dataDir, 'artifacts', art.id);
  const before = await manifest(host, token, art.id);
  assert.equal(before.change, art.change);
  const etag = (path: string): string => before.files[path]!.etag;

  // One is not what it was: nothing is written, and the answer says what is there of each.
  const refused = await push(host, token, {
    id: art.id,
    atomic: true,
    writes: [
      { path: 'a.html', content: b64('a2'), if_match: etag('a.html') },
      { path: 'b.html', content: b64('b2'), if_match: 'other' },
      { path: 'new.html', content: b64('new'), if_match: null },
      { path: 'db/x.json', content: null, if_match: etag('db/x.json') },
    ],
  });
  assert.equal(refused.refused, true);
  assert.equal(refused.change, undefined);
  assert.deepEqual(refused.results.filter((result) => 'conflict' in result), [{ path: 'b.html', conflict: true, etag: etag('b.html') }]);
  assert.deepEqual((await manifest(host, token, art.id)).files, before.files);
  assert.equal(await numberOf(host, art.id), before.change, 'no number for nothing');
  assert.deepEqual((await readdir(root)).sort(), ['a.html', 'b.html', 'db'], 'nothing is left behind');

  const done = await push(host, token, {
    id: art.id,
    atomic: true,
    writes: [
      { path: 'a.html', content: b64('a2'), if_match: etag('a.html') },
      { path: 'deep/new.html', content: b64('new'), if_match: null },
      { path: 'db/x.json', content: null, if_match: etag('db/x.json') },
    ],
  });
  assert.equal(done.refused, undefined);
  const now = await manifest(host, token, art.id);
  assert.deepEqual(done.change, { from: before.change, to: now.change });
  assert.deepEqual(done.results, [{ path: 'a.html', etag: now.files['a.html']!.etag }, { path: 'deep/new.html', etag: now.files['deep/new.html']!.etag }, { path: 'db/x.json', etag: null }]);
  assert.equal(await readFile(join(root, 'a.html'), 'utf8'), 'a2');
  assert.deepEqual(Object.keys(now.files).sort(), ['a.html', 'b.html', 'deep/new.html']);

  // A file that is there where none may be, and one that is gone.
  for (const write of [{ path: 'b.html', content: b64('x'), if_match: null }, { path: 'gone.html', content: b64('x'), if_match: 'e' }]) {
    assert.equal((await push(host, token, { id: art.id, atomic: true, writes: [write] })).refused, true, write.path);
  }
  // A path that no push may write refuses the request before anything is written.
  assert.equal((await host.call('files', token, { id: art.id, atomic: true, writes: [{ path: 'a.html', content: b64('a3') }, { path: 'doc/doc.json', content: b64('{}') }] })).status, 400);
  assert.equal(await readFile(join(root, 'a.html'), 'utf8'), 'a2');
  assert.equal((await host.call('files', token, { id: art.id, atomic: 'yes', writes: [] })).status, 400);
  assert.equal((await host.call('files', token, { id: art.id, writes: [{ path: 'a.html', content: b64('a3'), by: 'me' }] })).status, 400);
});

test('files: a file becomes a folder and a folder a file in one atomic request', async (t) => {
  const host = await makeLinkHost();
  t.after(() => host.close());
  const { user: ada } = await host.person('Ada');
  const token = (await host.token(ada)).access;
  const art = await host.artifact(ada, { 'x': 'file', 'y/one.html': '1', 'y/two.html': '2' });
  const { files } = await manifest(host, token, art.id);
  const swapped = await push(host, token, {
    id: art.id,
    atomic: true,
    writes: [
      { path: 'x', content: null, if_match: files.x!.etag },
      { path: 'x/in.html', content: b64('in'), if_match: null },
      { path: 'y/one.html', content: null, if_match: files['y/one.html']!.etag },
      { path: 'y/two.html', content: null, if_match: files['y/two.html']!.etag },
      { path: 'y', content: b64('now a file'), if_match: null },
    ],
  });
  assert.equal(swapped.refused, undefined);
  assert.deepEqual(Object.keys((await manifest(host, token, art.id)).files).sort(), ['x/in.html', 'y']);
  // A folder that holds more than was deleted stays, and so does everything else.
  const more = await host.artifact(ada, { 'a.html': 'a', 'y/one.html': '1', 'y/kept.html': 'k' });
  const listed = (await manifest(host, token, more.id)).files;
  const response = await host.call('files', token, {
    id: more.id,
    atomic: true,
    writes: [
      { path: 'a.html', content: b64('a2'), if_match: listed['a.html']!.etag },
      { path: 'y/one.html', content: null, if_match: listed['y/one.html']!.etag },
      { path: 'y', content: b64('no'), if_match: null },
    ],
  });
  assert.ok(response.status >= 400 || ((await response.json()) as LinkFilesResult).refused, String(response.status));
  assert.deepEqual((await manifest(host, token, more.id)).files, listed);
});

test('files: of atomic requests that ask for the same file at once, one is written', async (t) => {
  const host = await makeLinkHost();
  t.after(() => host.close());
  const { user: ada } = await host.person('Ada');
  const token = (await host.token(ada)).access;
  const art = await host.artifact(ada, { 'a.html': 'a', 'b.html': 'b' });
  const { files } = await manifest(host, token, art.id);
  const answers = await Promise.all(
    Array.from({ length: 6 }, (_, index) =>
      push(host, token, { id: art.id, atomic: true, writes: ['a.html', 'b.html'].map((path) => ({ path, content: b64(`${path} by ${index}`), if_match: files[path]!.etag })) }),
    ),
  );
  const won = answers.flatMap((answer, index) => (answer.refused ? [] : [index]));
  assert.equal(won.length, 1);
  const root = join(host.dataDir, 'artifacts', art.id);
  for (const path of ['a.html', 'b.html']) assert.equal(await readFile(join(root, path), 'utf8'), `${path} by ${won[0]}`);
});

test('files: a page that saves while an atomic request is written loses nothing', async (t) => {
  const host = await makeLinkHost();
  t.after(() => host.close());
  const { user: ada } = await host.person('Ada');
  const art = await host.artifact(ada, { 'a.html': 'a', 'b.html': 'b' });
  const root = join(host.dataDir, 'artifacts', art.id);
  // The artifact's turns, as the type server keeps them for its pages' saves.
  let last: Promise<unknown> = Promise.resolve();
  const inTurn = <T>(task: () => Promise<T>): Promise<T> => {
    const next = last.then(task);
    last = next.catch(() => undefined);
    return next;
  };
  const files = createArtifactFiles(() => root, { exclusive: (_id, task) => inTurn(task) });
  const seen = { refused: 0, written: 0 };
  for (let round = 0; round < 40; round++) {
    const { 'a.html': a, 'b.html': b } = await files.manifest(art.id);
    const request = files.write(art.id, [
      { path: 'a.html', content: b64(`push ${round}`), if_match: a!.etag },
      { path: 'b.html', content: b64(`push ${round}`), if_match: b!.etag },
    ], 'agent', { atomic: true });
    // As a page saves: beside the file, then in its place.
    await new Promise((done) => setTimeout(done, round % 5));
    await inTurn(async () => {
      await writeFile(join(root, 'b.html.1.tmp'), `page ${round}`);
      await rename(join(root, 'b.html.1.tmp'), join(root, 'b.html'));
    });
    const refused = (await request).some((result) => 'conflict' in result);
    seen[refused ? 'refused' : 'written']++;
    assert.equal(await readFile(join(root, 'b.html'), 'utf8'), `page ${round}`, `round ${round}: what the page saved is there`);
    if (refused) assert.notEqual(await readFile(join(root, 'a.html'), 'utf8'), `push ${round}`, `round ${round}: a refused request wrote nothing`);
    else assert.equal(await readFile(join(root, 'a.html'), 'utf8'), `push ${round}`);
  }
  assert.equal(seen.refused + seen.written, 40);
});

test('files: a change that came between leaves `from` out', async (t) => {
  const host = await makeLinkHost();
  t.after(() => host.close());
  const { user: ada } = await host.person('Ada');
  const token = (await host.token(ada)).access;
  const art = await host.artifact(ada, { 'a.html': 'a' });
  const write = host.services.files.write.bind(host.services.files);
  host.services.files.write = async (...args) => {
    const results = await write(...args);
    // A comment got its number between this push's read of the row and its own.
    await host.catalog.noteChange(art.id);
    return results;
  };
  const answer = await push(host, token, { id: art.id, atomic: true, writes: [{ path: 'a.html', content: b64('a2') }] });
  assert.deepEqual(answer.change, { to: await numberOf(host, art.id) });
  host.services.files.write = write;
  const { change } = await push(host, token, { id: art.id, atomic: true, writes: [{ path: 'a.html', content: b64('a3') }] });
  assert.deepEqual(change, { from: answer.change!.to, to: await numberOf(host, art.id) });
});

test('files: each change is told to the person\'s other computers as whose it is, never back', async (t) => {
  const host = await makeLinkHost();
  t.after(() => host.close());
  const { ada, one, two, twoId, art } = await twoComputers(host);
  await push(host, one, { id: art.id, atomic: true, writes: [{ path: 'p.html', content: b64('p'), by: 'person' }, { path: 'a.html', content: b64('a'), by: 'agent' }, { path: 'n.html', content: b64('n') }] });
  await until(async () => (await host.catalog.listOutbox(ada.id)).length === 2);
  assert.deepEqual((await changes(host, two)).events.map(({ id: _, ...event }) => event), [
    { type: 'files', artifact: art.id, author: 'owner', paths: ['p.html'] },
    { type: 'files', artifact: art.id, author: 'agent', paths: ['a.html', 'n.html'] },
  ]);
  assert.deepEqual((await changes(host, one)).events, [], 'the sender hears nothing');
  const stream = await open(host, one);
  await push(host, one, { id: art.id, writes: [{ path: 'p.html', content: b64('p2'), by: 'person' }] });
  await until(async () => (await host.catalog.listOutbox(ada.id)).length === 3);
  await stream.reader.none();
  await stream.end();

  // An older version's push says nothing of who: told to nobody, as before.
  await push(host, one, { id: art.id, writes: [{ path: 'p.html', content: b64('p3') }] });
  // And with no other computer there is nobody to tell.
  await host.catalog.revokeAgentToken(twoId);
  await push(host, one, { id: art.id, atomic: true, writes: [{ path: 'p.html', content: b64('p4'), by: 'person' }] });
  await new Promise((done) => setTimeout(done, 50));
  assert.equal((await host.catalog.listOutbox(ada.id)).length, 3);
  assert.deepEqual(host.logs, []);
});

test('agents: a computer that keeps a copy is shown with when it last synced, while it is away', async (t) => {
  const host = await makeLinkHost();
  t.after(() => host.close());
  const { one, art } = await twoComputers(host);
  const presence = async (online: boolean) => ownerPresence(host.catalog, (await host.catalog.getArtifact(art.id))!, online, host.ctx.now());
  const agent = { artifact: art.id, name: 'Codex', wakesIdle: true };
  await host.call('agents', one, { agents: [{ ...agent, copy: true }] });
  const at = host.ctx.now().toISOString();
  assert.equal((await presence(false)).syncedAt, at);
  assert.equal((await presence(false)).presence, 'offline');
  // The Shell around the page hears it too.
  assert.deepEqual(await cloudAgent(host.ctx as unknown as AppCtx, art, true), { state: 'offline', name: 'Codex', syncedAt: at });
  assert.equal((await presence(true)).syncedAt, undefined, 'connected, it is simply there');
  assert.deepEqual(host.heard['agent-changed'].at(-1), { userId: art.ownerUser, artifacts: [art.id] });
  // The next sync says the same of the agent, and the pages still hear the new time.
  const heard = host.heard['agent-changed'].length;
  host.advance(5 * 60_000);
  await host.call('agents', one, { agents: [{ ...agent, copy: true }] });
  assert.equal((await presence(false)).syncedAt, host.ctx.now().toISOString());
  assert.equal(host.heard['agent-changed'].length, heard + 1);
  // Live again.
  await host.call('agents', one, { agents: [agent] });
  assert.equal((await presence(false)).syncedAt, undefined);
  assert.equal((await host.call('agents', one, { agents: [{ ...agent, copy: 'yes' }] })).status, 400);
});
