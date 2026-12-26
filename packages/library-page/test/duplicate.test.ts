/** Duplicate on an artifact's menu, in the store: the copy listed and offered, one at a time, and what went wrong said. */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { PageApi } from '../src/api.ts';
import { translator } from '../src/i18n.ts';
import type { PageArtifact } from '../src/library/routes.ts';
import { createPageStore, type PageHost } from '../src/store.ts';

const art = (id: string, over: Partial<PageArtifact> = {}): PageArtifact => ({
  id,
  root: `/work/${id}`,
  type: 'design',
  typeTitle: 'Design',
  sessionId: '',
  ownerStatus: null,
  title: `Artifact ${id}`,
  openedAt: '2026-12-01T00:00:00Z',
  createdAt: '2026-12-01T00:00:00Z',
  updatedAt: '2026-12-01T00:00:00Z',
  pinned: false,
  shared: false,
  thumbnail: null,
  openable: true,
  viewUrl: `http://127.0.0.1:1/a/${id}`,
  ...over,
});

/** A store over a library in memory; `duplicate` is the route a test gives it (none: a host that cannot copy). */
function setup(duplicate?: (id: string, library: PageArtifact[]) => Promise<PageArtifact>) {
  const library = [art('art_1', { title: 'Plan', folderId: 'fld_a000000000' })];
  const opened: string[] = [];
  const api: PageApi = {
    list: async () => ({ artifacts: [...library], types: [] }),
    open: async (id) => ({ url: `/a/${id}`, sessionId: '', title: '' }),
    preview: async () => null,
    update: async (id) => library.find((a) => a.id === id)!,
    remove: async () => ({ trash: '', path: '' }),
    restore: async () => library[0]!,
    ...(duplicate ? { duplicate: (id: string) => duplicate(id, library) } : {}),
    saveThumbnail: async () => null,
    thumbnailUrl: () => '',
    events: () => null,
  };
  const host: PageHost = {
    canCreate: () => true,
    create: () => {},
    away: () => false,
    pendingWindow: () => null,
    show: async (answer) => {
      opened.push(answer.url);
      return { sessionGone: false };
    },
    copy: async () => {},
    visible: () => true,
  };
  return { store: createPageStore({ api, host, t: translator(undefined), eventDelayMs: 0 }), library, opened };
}

describe('duplicating an artifact from its card', () => {
  it('lists the copy, stays on the list, and offers to open the copy', async () => {
    const { store, opened } = setup(async (id, library) => {
      const copy = art('art_2', { title: 'Copy of Plan', folderId: library.find((a) => a.id === id)!.folderId! });
      library.push(copy);
      return copy;
    });
    await store.getState().reload();
    await store.getState().duplicate(store.getState().artifacts[0]!);
    assert.deepEqual(store.getState().artifacts.map((a) => [a.id, a.folderId]), [['art_1', 'fld_a000000000'], ['art_2', 'fld_a000000000']]);
    const { toast } = store.getState();
    assert.deepEqual([toast?.kind, toast?.message, toast?.copy?.id], ['info', 'Duplicated as “Copy of Plan”.', 'art_2']);
    assert.deepEqual(opened, []);
    await store.getState().open(toast!.copy!);
    assert.deepEqual(opened, ['/a/art_2']);
  });

  it('a list asked for before the copy was made is read again', async () => {
    const { store, library } = setup(async (_, all) => {
      const copy = art('art_2');
      all.push(copy);
      return copy;
    });
    await store.getState().reload();
    const { duplicate, reload } = store.getState();
    const original = library[0]!;
    // It answers with the list as it is now, without the copy.
    void reload();
    await duplicate(original);
    assert.deepEqual(store.getState().artifacts.map((a) => a.id), ['art_1', 'art_2']);
  });

  it('a second Duplicate while the first runs makes no second copy; one after it does', async () => {
    let made = 0;
    let finish = () => {};
    const { store, library } = setup(async () => {
      made++;
      await new Promise<void>((resolve) => (finish = resolve));
      return art(`art_copy${made}`);
    });
    const original = library[0]!;
    const first = store.getState().duplicate(original);
    await store.getState().duplicate(original);
    assert.equal(made, 1);
    finish();
    await first;
    const next = store.getState().duplicate(original);
    finish();
    await next;
    assert.equal(made, 2);
  });

  it('a copy that takes a while says so, then that it is made', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    let finish = () => {};
    const { store, library } = setup(async () => {
      await new Promise<void>((resolve) => (finish = resolve));
      return art('art_2', { title: 'Copy of Plan' });
    });
    const run = store.getState().duplicate(library[0]!);
    assert.equal(store.getState().toast, null, 'nothing yet: most copies are quick');
    t.mock.timers.tick(600);
    assert.equal(store.getState().toast?.message, 'Duplicating “Plan”…');
    finish();
    await run;
    assert.equal(store.getState().toast?.message, 'Duplicated as “Copy of Plan”.');
  });

  it("a failure says the daemon's words, and the artifact can be duplicated again", async () => {
    let tries = 0;
    const { store, library } = setup(async () => {
      if (tries++ === 0) throw new Error('No space left on the disk.');
      return art('art_2');
    });
    await store.getState().duplicate(library[0]!);
    assert.deepEqual([store.getState().toast?.kind, store.getState().toast?.message], ['error', 'That did not work: No space left on the disk.']);
    await store.getState().duplicate(library[0]!);
    assert.equal(store.getState().toast?.copy?.id, 'art_2');
  });

  it('without the host’s route nothing happens', async () => {
    const { store, library } = setup();
    await store.getState().duplicate(library[0]!);
    assert.equal(store.getState().toast, null);
  });
});
