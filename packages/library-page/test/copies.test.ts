/** Local copies of published artifacts on the library page (copies.ts, the store's part of it and the settings' choices). */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { ArtifactView, ReplicaMode, ReplicaStatus } from '@openartifactsai/protocol';
import type { CopyApi, PageApi } from '../src/api.ts';
import { copyEventOf, copyMarkOf, each, everyChoices, isLocalCopy, linkOf, syncEnded } from '../src/copies.ts';
import { fallbackTranslate as t } from '../src/i18n.ts';
import { pageView } from '../src/library/shape.ts';
import { RouteError, type PageArtifact } from '../src/library/routes.ts';
import { createPageStore, type PageHost } from '../src/store.ts';

const status = (id: string, over: Partial<ReplicaStatus> = {}): ReplicaStatus => ({
  id,
  site: 'team',
  siteName: 'Team site',
  url: `https://team.example/a/${id}`,
  mode: 'local',
  localRefusal: null,
  state: 'synced',
  changes: 0,
  incoming: false,
  syncedAt: '2026-12-25T10:00:00.000Z',
  conflicts: [],
  error: null,
  policy: 'auto',
  ...over,
});

const artifact = (id: string, mode?: ReplicaMode): PageArtifact =>
  pageView({ id, title: id.toUpperCase(), type: 'slides', view_url: `http://127.0.0.1:4800/a/${id}`, ...(mode ? { remote: { name: 'team', host: 'https://team.example', url: `https://team.example/a/${id}`, syncedAt: null, ...(mode === 'local' ? { mode } : {}) } } : {}) } as Partial<ArtifactView>, '');

describe('a published artifact in the list', () => {
  it('says how this computer works with it; one without a mode is live', () => {
    assert.deepEqual(artifact('a', 'local').published, { site: 'team', url: 'https://team.example/a/a', mode: 'local' });
    assert.equal(artifact('b', 'live').published?.mode, 'live');
    assert.equal(artifact('c').published, undefined);
    assert.deepEqual([artifact('a', 'local'), artifact('b', 'live'), artifact('c')].map(isLocalCopy), [true, false, false]);
  });

  it("gives other people the site's address, not this computer's", () => {
    assert.equal(linkOf(artifact('a', 'local')), 'https://team.example/a/a');
    assert.equal(linkOf(artifact('c')), 'http://127.0.0.1:4800/a/c');
  });
});

describe("a card's mark", () => {
  const kind = (over: Partial<ReplicaStatus>) => copyMarkOf(status('a', over), t)?.kind ?? null;

  it('is there for changes not sent and for what the person has to do, and for nothing else', () => {
    assert.equal(kind({}), null);
    assert.equal(kind({ state: 'behind', incoming: true }), null);
    assert.equal(kind({ state: 'offline' }), null);
    assert.equal(kind({ state: 'changed', changes: 2 }), 'waiting');
    assert.equal(kind({ state: 'offline', changes: 2 }), 'waiting');
    assert.equal(kind({ state: 'conflict', changes: 1 }), 'problem');
    assert.equal(kind({ state: 'signed_out' }), 'problem');
    assert.equal(kind({ state: 'failed', error: { code: 'too_large', message: 'Too large.' } as ReplicaStatus['error'] }), 'problem');
    assert.equal(kind({ mode: 'live', state: 'changed', changes: 2 }), null);
    assert.equal(copyMarkOf(undefined, t), null);
  });

  it('says what waits and where', () => {
    assert.equal(copyMarkOf(status('a', { state: 'changed', changes: 1 }), t)?.text, '1 change not on Team site yet');
    assert.equal(copyMarkOf(status('a', { state: 'changed', changes: 3 }), t)?.text, '3 changes not on Team site yet');
  });
});

describe('the end of a sync', () => {
  it('names one copy, and counts several', () => {
    assert.deepEqual(syncEnded([{ title: 'Deck', status: status('a') }], t), { text: '“Deck” is synced.', kind: 'info' });
    assert.deepEqual(syncEnded([{ title: 'Deck', status: status('a') }, { title: 'Board', status: status('b') }], t), { text: '2 local copies synced.', kind: 'info' });
    assert.equal(syncEnded([{ title: 'Deck', status: status('a', { state: 'conflict' }) }], t).text, '“Deck” changed here and on its site. Open it to choose what to keep.');
    assert.deepEqual(syncEnded([{ title: 'Deck', error: 'No answer.' }], t), { text: '“Deck” did not sync: No answer.', kind: 'error' });
  });

  it('says of several what is left to do', () => {
    const ends = [
      { title: 'Deck', status: status('a') },
      { title: 'Board', status: status('b', { state: 'conflict' }) },
      { title: 'Plan', status: status('c', { state: 'offline' }) },
    ];
    assert.deepEqual(syncEnded(ends, t), {
      text: 'Synced 1 of 3. “Board” changed here and on its site. Open it to choose what to keep. “Plan” did not sync: Team site can’t be reached. It tries again by itself.',
      kind: 'error',
    });
  });
});

describe('each', () => {
  it('runs a few at a time and goes on past one that fails', async () => {
    let running = 0;
    let most = 0;
    const done: number[] = [];
    await each([1, 2, 3, 4, 5], 2, async (n) => {
      most = Math.max(most, ++running);
      await new Promise((resolve) => setImmediate(resolve));
      running--;
      if (n === 2) throw new Error('no');
      done.push(n);
    });
    assert.equal(most, 2);
    assert.deepEqual(done.sort(), [1, 3, 4, 5]);
  });
});

describe('how often sites are checked', () => {
  it('offers the usual times, and keeps one typed into the settings file', () => {
    assert.deepEqual(everyChoices(0, t).map((c) => c.value), ['0', '5', '15', '30', '60', '360', '1440']);
    assert.deepEqual(everyChoices(20, t)[3], { value: '20', label: 'Every 20 minutes' });
  });
});

describe('the store', () => {
  interface Setup {
    list: PageArtifact[];
    copies?: Partial<CopyApi>;
  }
  const open = ({ list, copies }: Setup) => {
    let tell: (event?: unknown) => void = () => {};
    let lose: () => void = () => {};
    const reads: string[] = [];
    const copied: string[] = [];
    const api = {
      list: async () => ({ artifacts: list, types: [] }),
      events: (onEvent: typeof tell, onError: () => void) => ((tell = onEvent), (lose = onError), () => {}),
      copies: { status: async (id: string) => (reads.push(id), status(id)), sync: async (id: string) => ({ status: status(id), sent: [], received: [], merged: [], delivered: 0 }), mode: async (id: string, mode: ReplicaMode) => status(id, { mode }), ...copies },
    } as unknown as PageApi;
    const store = createPageStore({ api, host: { away: () => false, copy: async (text: string) => void copied.push(text) } as unknown as PageHost, t, eventDelayMs: 0 });
    return { store, reads, copied, tell: (event?: unknown) => tell(event), lose: () => lose() };
  };
  const settled = async () => {
    for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
  };

  it('reads where the local copies stand once, and again when the events stopped for a while', async () => {
    const { store, reads, tell, lose } = open({ list: [artifact('a', 'local'), artifact('b', 'live'), artifact('c')] });
    store.getState().watchEvents();
    await store.getState().reload();
    await settled();
    assert.deepEqual(reads, ['a']);
    await store.getState().reload();
    await settled();
    assert.deepEqual(reads, ['a']);
    lose();
    tell();
    await store.getState().reload();
    await settled();
    assert.deepEqual(reads, ['a', 'a']);
  });

  it("follows the daemon's events without reading the list again, and an answer older than one is dropped", async () => {
    let answer: (status: ReplicaStatus) => void = () => {};
    const { store, tell } = open({ list: [artifact('a', 'local')], copies: { status: () => new Promise((resolve) => (answer = resolve)) } });
    store.getState().watchEvents();
    await store.getState().reload();
    const changes = store.getState().changes;
    tell({ type: 'artifacts/sync', id: 'a', status: status('a', { state: 'changed', changes: 4 }) });
    answer(status('a'));
    await settled();
    assert.equal(store.getState().copies.a?.changes, 4);
    assert.equal(store.getState().changes, changes);
    tell({ type: 'artifacts/sync', id: 'a', status: status('a', { mode: 'live' }) });
    assert.equal(store.getState().artifacts[0]?.published?.mode, 'live');
    assert.equal(copyEventOf({ type: 'artifacts/sync', id: 'a' }), null);
  });

  it('syncs the local copies asked for and says how it went', async () => {
    const asked: string[] = [];
    const list = [artifact('a', 'local'), artifact('b', 'live'), artifact('c', 'local')];
    const { store } = open({
      list,
      copies: {
        sync: async (id) => {
          asked.push(id);
          assert.equal(store.getState().copyBusy[id], true);
          return { status: status(id, id === 'c' ? { state: 'conflict' } : {}), sent: [], received: [], merged: [], delivered: 0 };
        },
      },
    });
    await store.getState().reload();
    await store.getState().syncCopies(list);
    assert.deepEqual(asked, ['a', 'c']);
    assert.deepEqual(store.getState().copyBusy, {});
    assert.equal(store.getState().copies.c?.state, 'conflict');
    assert.equal(store.getState().toast?.message, 'Synced 1 of 2. “C” changed here and on its site. Open it to choose what to keep.');
  });

  it('changes how an artifact is worked on, and says why when it cannot', async () => {
    const live = artifact('b', 'live');
    const { store } = open({ list: [live] });
    await store.getState().reload();
    await store.getState().workOn(live, 'local');
    assert.equal(store.getState().toast?.message, '“B” is a local copy now. It opens here and syncs with Team site.');
    const stuck = open({ list: [artifact('a', 'local')], copies: { mode: async () => Promise.reject(new RouteError('A conflict waits.', 'conflict')) } });
    await stuck.store.getState().reload();
    await stuck.store.getState().workOn(artifact('a', 'local'), 'live');
    assert.equal(stuck.store.getState().artifacts[0]?.published?.mode, 'local');
    assert.match(stuck.store.getState().toast?.message ?? '', /changed here and on its site/);
  });

  it("copies the site's link of a local copy", async () => {
    const local = artifact('a', 'local');
    const { store, copied } = open({ list: [local] });
    await store.getState().copyLink(local);
    assert.deepEqual(copied, ['https://team.example/a/a']);
  });
});
