/**
 * What the service that syncs local copies is told (`replica-triggers.ts`), without a daemon: sessions' turns, and a
 * page's streams or the signs of one, for published artifacts only.
 */

import { tempDir } from './helpers.ts';
import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import type { ArtifactRecord } from '@openartifactsai/protocol';
import { ReplicaTriggers } from '../src/replica-triggers.ts';
import { ArtifactStore } from '../src/store.ts';
import { FakeReplicas, publishHere, publishedCopy } from './local-copies-fake.ts';

const store = new ArtifactStore();
const replicas = new FakeReplicas();
let clock = 0;
let triggers: ReplicaTriggers;

const MINUTE = 60_000;
const session = (name: string): NonNullable<ArtifactRecord['owner']> => ({ harness: 'dsh', session: name, workspace: tempDir() }) as NonNullable<ArtifactRecord['owner']>;

beforeEach(() => {
  replicas.reset();
  triggers?.close();
  clock = 0;
  triggers = new ReplicaTriggers({ replicas: () => replicas, store, now: () => clock });
});

test('a session comes to an artifact once a turn, and again after ten silent minutes', () => {
  const id = publishedCopy(store, 'Turns');
  const plain = store.create({ type: 'page', title: 'Not published', root: tempDir() }).id;
  triggers.worked('dsh:a', id);
  triggers.worked('dsh:a', id);
  triggers.worked('dsh:a', plain);
  triggers.worked('dsh:b', id);
  assert.deepEqual(replicas.calls, [`opened ${id}`, `opened ${id}`], 'each session once');
  replicas.calls = [];
  clock = 9 * MINUTE;
  triggers.worked('dsh:a', id);
  clock = 18 * MINUTE;
  triggers.worked('dsh:a', id);
  assert.deepEqual(replicas.calls, [], 'the silence is counted from the last call');
  clock = 29 * MINUTE;
  triggers.worked('dsh:a', id);
  assert.deepEqual(replicas.calls, [`opened ${id}`]);
});

test('a turn that ended names what the session worked on and what it owns, each once', () => {
  const owner = session('owner');
  const owned = publishedCopy(store, 'Owned', { owner });
  const worked = publishedCopy(store, 'Worked on');
  const other = publishedCopy(store, 'Someone else\'s', { owner: session('other') });
  const plain = store.create({ type: 'page', title: 'Owned, not published', root: tempDir(), owner }).id;
  triggers.worked(owner, worked);
  triggers.worked(owner, owned);
  triggers.worked(owner, plain);
  replicas.calls = [];
  triggers.turnEnded(['dsh:owner', null, undefined]);
  assert.deepEqual([...replicas.calls].sort(), [`turnEnded ${owned}`, `turnEnded ${worked}`].sort());
  assert.ok(!replicas.calls.includes(`turnEnded ${other}`));
  replicas.calls = [];
  triggers.turnEnded([]);
  assert.deepEqual(replicas.calls, []);
});

test('a page by name is open while one of its streams is; other addresses are nobody\'s page', () => {
  const id = publishedCopy(store, 'Streams');
  triggers.pageAt(id, `http://slides.type.localhost:4800/editor/${id}/index.html?shell=x`);
  assert.equal(triggers.stream('slides.type.localhost:4800', '/editor/art_other/events'), null);
  assert.equal(triggers.stream('whiteboard.type.localhost:4800', `/editor/${id}/events`), null);
  assert.equal(triggers.stream('127.0.0.1:4800', `/editor/${id}/events`), null);
  const first = triggers.stream('slides.type.localhost:4800', `/editor/${id}/events?client=1`)!;
  const second = triggers.stream('slides.type.localhost:4800', `/editor/${id}/events?client=2`)!;
  first();
  first();
  assert.deepEqual([replicas.calls, triggers.isOpen(id)], [[`pages ${id} open`], true]);
  // Its server's presence reads say nothing new, and do not hold it open.
  triggers.seen(id);
  second();
  assert.deepEqual([replicas.calls, triggers.isOpen(id)], [[`pages ${id} open`, `pages ${id} closed`], false]);
  // A frame's own name is its artifact's id.
  const frame = triggers.stream(`${id}.frame.localhost:4800`, '/events')!;
  assert.equal(triggers.isOpen(id), true);
  frame();
});

test('a page at a port of its own is open while signs of it come', () => {
  const id = publishedCopy(store, 'Signs');
  triggers.pageAt(id, `http://127.0.0.1:51000/editor/${id}/`);
  triggers.seen(id);
  clock = 5_000;
  triggers.seen(id);
  clock = 14_000;
  triggers.tick();
  assert.deepEqual(replicas.calls, [`pages ${id} open`]);
  clock = 15_001;
  triggers.tick();
  assert.deepEqual(replicas.calls, [`pages ${id} open`, `pages ${id} closed`]);
});

test('an artifact published while its page is open counts as open from then on; one deleted is forgotten', () => {
  const id = store.create({ type: 'page', title: 'Published later', root: tempDir() }).id;
  triggers.seen(id);
  assert.deepEqual(replicas.calls, []);
  publishHere(store, id);
  triggers.settle(id);
  assert.deepEqual(replicas.calls, [`pages ${id} open`]);
  // Taken off its site: the service has forgotten it.
  store.update(id, { remote: null });
  triggers.settle(id);
  assert.deepEqual(replicas.calls, [`pages ${id} open`]);
  publishHere(store, id);
  triggers.settle(id);
  triggers.removed(id);
  clock = 60_000;
  triggers.tick();
  assert.deepEqual(replicas.calls, [`pages ${id} open`, `pages ${id} open`]);
});
