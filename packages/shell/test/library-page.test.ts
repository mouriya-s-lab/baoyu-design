/**
 * The library page the daemon serves at `/` and `/_open-artifacts/home/library/` (src/home/library/): the shared
 * `@openartifactsai/library-page` over the daemon's Library API, the host protocol with the app that frames it, the
 * runtime update panel, the settings view in the address, and the tokens its CSS reads.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { PAGE_CSS, UPDATE_CSS } from '@openartifactsai/library-page/styles';
import type { HomeToHost, RuntimeStatus } from '@openartifactsai/protocol';
import type { StartTo } from '@openartifactsai/library-page';
import { noteOpening, openingFolder, takeOpening } from '../src/home/folder-address.ts';
import { leaveStartNote, takeStartNote } from '../src/home/start-note.ts';
import {
  appOf,
  browserAddress,
  daemonApi,
  daemonChangelog,
  daemonSettings,
  dismissedAfterStatus,
  folderOfHash,
  galleryOfHash,
  hashOfFolder,
  hashOfGallery,
  hashOfSettings,
  libraryHost,
  runtimeCheckDue,
  runtimeUpdates,
  settingsOfHash,
  syncFolderHash,
  syncSettingsHash,
  updateStateOf,
  type FolderStore,
  type LibraryHostApp,
  type LibraryHostEnv,
  type RuntimeUpdateView,
  type SettingsStore,
} from '../src/home/library/page.ts';
import { PAGE_TOKENS, TOKEN_CSS } from '../src/home/library/tokens.ts';

type Call = { url: string; init?: RequestInit };

/** A fake fetch answering from a table by route, recording the requests. */
function fakeFetch(answers: Record<string, unknown>) {
  const calls: Call[] = [];
  const fetcher = (async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    const route = url.split('?')[0]!.replace('/api/open-artifacts.', '');
    const body = answers[route];
    return body === undefined
      ? new Response(JSON.stringify({ message: `no ${route}` }), { status: 404 })
      : new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  return { fetcher, calls };
}

const bodyOf = (call: Call) => JSON.parse(String(call.init?.body)) as Record<string, unknown>;
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
/** Waits (a few turns of the event loop at most) for what a host does after several calls. */
async function until(done: () => boolean): Promise<void> {
  for (let i = 0; i < 50 && !done(); i++) await settle();
  assert.ok(done(), 'timed out');
}

function hostEnv(fetcher: typeof fetch, app: LibraryHostApp | null) {
  const sent: Array<{ message: HomeToHost; origin: string }> = [];
  const went: string[] = [];
  const failures: string[] = [];
  const env: LibraryHostEnv = {
    fetcher,
    app: () => app,
    toApp: (message, origin) => sent.push({ message, origin }),
    navigate: (url) => went.push(url),
    failed: (message) => failures.push(message),
    copy: async () => {},
    visible: () => true,
    storage: null,
    untitled: (type) => `Untitled ${type}`,
    typeOf: (id) => (id === 'art_1' ? 'Slides' : ''),
  };
  return { env, sent, went, failures };
}

const APP: LibraryHostApp = { origin: 'https://app.example', caps: { artifacts: true }, harness: '', library: null, theme: 'dark' };

/** An artifact of the Library API, owned by a session of `harness` (none: by nobody). */
const artifact = (id: string, harness?: string, workspace = '/work/a') =>
  ({
    id,
    title: id,
    type: 'slides',
    root: `/home/me/Open Artifacts/${id}`,
    createdAt: '2026-12-01T00:00:00Z',
    owner: harness ? { harness, session: `${harness}-session`, workspace, live: true } : null,
  }) as never;

describe('library page: daemon API', () => {
  it('lists artifacts and types from the Library API with no-store GETs', async () => {
    const { fetcher, calls } = fakeFetch({ artifacts: { artifacts: [] }, types: { types: [] } });
    const list = await daemonApi(fetcher).list();
    assert.deepEqual(list.artifacts, []);
    assert.deepEqual(calls.map((c) => c.url).sort(), ['/api/open-artifacts.artifacts', '/api/open-artifacts.types']);
    for (const call of calls) {
      assert.equal(call.init?.method, undefined);
      assert.equal(call.init?.cache, 'no-store');
    }
  });

  it('reads, syncs and changes the copy of a published artifact over its own routes', async () => {
    const { fetcher, calls } = fakeFetch({ 'artifacts.sync': { id: 'art_1', status: { id: 'art_1' } }, 'artifacts.sync.mode': { id: 'art_1' } });
    const { copies } = daemonApi(fetcher);
    await copies!.status('art_1');
    await copies!.sync('art_1');
    await copies!.mode('art_1', 'live');
    assert.deepEqual(
      calls.map((c) => [c.url, c.init?.method, c.init?.body]),
      [
        ['/api/open-artifacts.artifacts.sync?id=art_1', undefined, undefined],
        ['/api/open-artifacts.artifacts.sync', 'POST', '{"id":"art_1"}'],
        ['/api/open-artifacts.artifacts.sync.mode', 'POST', '{"id":"art_1","mode":"live"}'],
      ],
    );
  });

  it('opens without the daemon showing it a second time, and says the daemon’s failure', async () => {
    const { fetcher, calls } = fakeFetch({ 'artifacts.open': { view_url: 'http://127.0.0.1:4800/a/art_1' } });
    await assert.rejects(daemonApi(fetcher).open('art_1'), /no artifact/);
    const open = calls.find((c) => c.url === '/api/open-artifacts.artifacts.open')!;
    assert.equal(open.init?.method, 'POST');
    assert.deepEqual(bodyOf(open), { id: 'art_1', host: false });
  });

  it("lists only what the framing app's hello asks for, and its own sessions' artifacts with their session", async () => {
    const answers = {
      artifacts: { artifacts: [artifact('mine', 'dsh'), artifact('theirs', 'claude-code'), artifact('nobody'), artifact('elsewhere', 'dsh', '/work/b')] },
      types: { types: [] },
      artifact: artifact('mine', 'dsh'),
      'artifacts.open': { view_url: 'http://127.0.0.1:4800/a/mine' },
    };
    const { fetcher } = fakeFetch(answers);
    let app: LibraryHostApp | null = null;
    const api = daemonApi(fetcher, () => app);
    // No app: the whole library, and no session is the page's to open.
    const all = await api.list();
    assert.deepEqual(all.artifacts.map((a) => a.id), ['mine', 'theirs', 'nobody', 'elsewhere']);
    assert.ok(all.artifacts.every((a) => a.sessionId === ''));
    // The app's harness only; the filter read at each list, so a hello that lands later counts at the next.
    app = { ...APP, caps: { sessions: true }, harness: 'dsh', library: { harness: 'dsh' } };
    const its = await api.list();
    assert.deepEqual(its.artifacts.map((a) => [a.id, a.sessionId]), [['mine', 'dsh-session'], ['elsewhere', 'dsh-session']]);
    // And its workspace, with forHost's rules (the owner session works under it).
    app = { ...app, library: { harness: 'dsh', workspace: '/work/a' } };
    assert.deepEqual((await api.list()).artifacts.map((a) => a.id), ['mine']);
    // An artifact read on its own has the app's session too (what open answers with).
    assert.equal((await api.open('mine')).sessionId, 'dsh-session');
    // A filter without a harness: every harness's in the workspace, but only the app's own sessions open.
    app = { ...APP, harness: 'dsh', library: { workspace: '/work/a' } };
    assert.deepEqual((await api.list()).artifacts.map((a) => [a.id, a.sessionId]), [['mine', 'dsh-session'], ['theirs', '']]);
  });

  it('duplicates: POSTs the id to artifacts.duplicate, and answers with the copy in the page shape', async () => {
    const { fetcher, calls } = fakeFetch({ 'artifacts.duplicate': artifact('copy_1') });
    const made = await daemonApi(fetcher).duplicate!('art_1');
    assert.equal(made.id, 'copy_1');
    assert.equal(made.type, 'slides');
    assert.deepEqual(calls.map((c) => [c.url, c.init?.method]), [['/api/open-artifacts.artifacts.duplicate', 'POST']]);
    assert.deepEqual(bodyOf(calls[0]!), { id: 'art_1' });
  });

  it('imports from a link: POSTs the url to artifacts.import, and answers with the copy in the page shape', async () => {
    const { fetcher, calls } = fakeFetch({ 'artifacts.import': { ...(artifact('copy_1') as object), files: 3, bytes: 120, copied_from: 'https://openartifacts.net/a/x' } });
    const made = await daemonApi(fetcher).importLink!('https://openartifacts.net/a/abcdefghij0123456789/copy');
    assert.equal(made.id, 'copy_1');
    assert.equal(made.type, 'slides');
    assert.equal(made.sessionId, '');
    assert.deepEqual(
      calls.map((c) => [c.url, c.init?.method]),
      [['/api/open-artifacts.artifacts.import', 'POST']],
    );
    assert.deepEqual(bodyOf(calls[0]!), { url: 'https://openartifacts.net/a/abcdefghij0123456789/copy' });
    assert.equal('notes' in made, false, 'a copy that left nothing out has no notes');
  });

  it("imports a claude.ai canvas: the daemon's notes come with the copy", async () => {
    const link = 'https://claude.ai/artifact/Dzm1D2F2hB1Eg4wwGtfua2#page-dcb81aee8d83';
    const note = 'An upload the canvas names is no longer on claude.ai, so the copy shows it missing: /_blob/gone_1.';
    const { fetcher, calls } = fakeFetch({
      'artifacts.import': { ...(artifact('canvas_1') as object), type: 'design', files: 4, bytes: 900, copied_from: 'https://claude.ai/artifact/Dzm1D2F2hB1Eg4wwGtfua2', notes: [note] },
    });
    const made = await daemonApi(fetcher).importLink!(link);
    assert.equal(made.id, 'canvas_1');
    assert.equal(made.type, 'design');
    assert.deepEqual(made.notes, [note]);
    assert.deepEqual(bodyOf(calls[0]!), { url: link });
  });

  it("throws the daemon's error code beside its words", async () => {
    const fetcher = (async () =>
      new Response(JSON.stringify({ code: 'copy_not_allowed', message: 'The owner does not allow copies.', fix: 'Ask the owner.' }), {
        status: 403,
        headers: { 'content-type': 'application/json' },
      })) as typeof fetch;
    await assert.rejects(daemonApi(fetcher).importLink!('https://openartifacts.net/a/abcdefghij0123456789'), {
      name: 'RouteError',
      code: 'copy_not_allowed',
      message: 'The owner does not allow copies.',
    });
    // An answer that is not JSON: the status, and no code.
    const bare = (async () => new Response('down', { status: 502 })) as typeof fetch;
    await assert.rejects(daemonApi(bare).importLink!('https://openartifacts.net/a/abcdefghij0123456789'), { message: 'HTTP 502', code: undefined });
  });

  it('addresses thumbnails by id and version', () => {
    assert.equal(daemonApi(fakeFetch({}).fetcher).thumbnailUrl('art_1', '7'), '/api/open-artifacts.artifacts.thumbnail?id=art_1&v=7');
  });

  it('reads runtime.changelog with and without upcoming, and returns null when an older daemon lacks the route', async () => {
    const { fetcher, calls } = fakeFetch({
      'runtime.changelog': { version: '0.23.0', releases: [{ version: '0.23.0', date: '2026-12-04', summary: ['Rename.'], sections: [] }], upcoming: [] },
    });
    const read = daemonChangelog(fetcher);
    const installed = await read(false);
    assert.equal(installed?.version, '0.23.0');
    assert.equal(installed?.releases.length, 1);
    await read(true);
    assert.deepEqual(
      calls.map((c) => c.url),
      ['/api/open-artifacts.runtime.changelog', '/api/open-artifacts.runtime.changelog?upcoming=1'],
    );
    assert.equal(await daemonChangelog(fakeFetch({}).fetcher)(false), null);
  });

  it("calls the settings routes with the table's methods: a read's query in the address, a write's JSON body", async () => {
    const { fetcher, calls } = fakeFetch({
      'models.catalog': { models: [] },
      'types.enable': { ok: true },
      'runtime.status': { running: '0.25.0' },
      'runtime.check': { running: '0.25.0', check: { at: '2026-12-07T00:00:00Z', available: '0.25.1' } },
      'runtime.policy': { running: '0.25.0', policy: { update: 'auto', source: 'settings' } },
    });
    const seen: Array<[unknown, boolean]> = [];
    const settings = daemonSettings(fetcher, (status, checked) => seen.push([status, checked]));
    assert.deepEqual(await settings.call('models.catalog', { query: { provider: 'work', refresh: '1' } }), { models: [] });
    await settings.call('types.enable', { body: { id: 'chart' } });
    await settings.call('runtime.status');
    // A write without a body still sends one: the daemon reads JSON from every POST.
    await settings.call('runtime.check');
    await settings.call('runtime.policy', { body: { policy: 'auto' } });
    assert.deepEqual(
      calls.map((c) => [c.url, c.init?.method ?? 'GET']),
      [
        ['/api/open-artifacts.models.catalog?provider=work&refresh=1', 'GET'],
        ['/api/open-artifacts.types.enable', 'POST'],
        ['/api/open-artifacts.runtime.status', 'GET'],
        ['/api/open-artifacts.runtime.check', 'POST'],
        ['/api/open-artifacts.runtime.policy', 'POST'],
      ],
    );
    assert.equal(calls[0]?.init?.cache, 'no-store');
    assert.deepEqual(bodyOf(calls[1]!), { id: 'chart' });
    assert.deepEqual(bodyOf(calls[3]!), {});
    assert.deepEqual(bodyOf(calls[4]!), { policy: 'auto' });
    assert.deepEqual(seen, [
      [{ running: '0.25.0' }, false],
      [{ running: '0.25.0', check: { at: '2026-12-07T00:00:00Z', available: '0.25.1' } }, true],
      [{ running: '0.25.0', policy: { update: 'auto', source: 'settings' } }, false],
    ]);
  });

  it('keeps the chosen language as the computer’s setting, then loads the page again in it', async () => {
    const { fetcher, calls } = fakeFetch({ 'config.set': { ok: true } });
    let loads = 0;
    const settings = daemonSettings(fetcher, undefined, () => void loads++);
    assert.equal(settings.language!.current, null);
    await settings.language!.choose('zh-CN');
    await settings.language!.choose(null);
    assert.deepEqual(calls.map((c) => c.url), ['/api/open-artifacts.config.set', '/api/open-artifacts.config.set']);
    assert.deepEqual(calls.map(bodyOf), [{ key: 'language', value: 'zh-CN' }, { key: 'language', value: null }]);
    assert.equal(loads, 2);
    // A choice that was not kept leaves the page as it is, with the reason.
    await assert.rejects(daemonSettings(fakeFetch({}).fetcher, undefined, () => void loads++).language!.choose('pt-BR'), { message: 'no config.set' });
    assert.equal(loads, 2);
  });

  it("loads the gallery's pictures from the daemon's own origin: the route is the picture's address", () => {
    const settings = daemonSettings(fakeFetch({}).fetcher);
    assert.equal(settings.imageUrl!('marketplaces.image?name=team&slug=deck&path=preview%2F1.webp'), '/api/open-artifacts.marketplaces.image?name=team&slug=deck&path=preview%2F1.webp');
  });

  it("throws a marketplace failure's reason beside its code, for the add dialog to tell them apart", async () => {
    const fetcher = (async () => new Response(JSON.stringify({ code: 'not_found', message: 'GitHub has no jim/x.', reason: 'no_source' }), { status: 404 })) as unknown as typeof fetch;
    await assert.rejects(daemonSettings(fetcher).call('marketplaces.add', { body: { source: 'jim/x', preview: true } }), (error: Error & { code?: string; reason?: string }) => error.code === 'not_found' && error.reason === 'no_source' && error.message === 'GitHub has no jim/x.');
  });

  it("throws the daemon's words, and calls no route outside the table", async () => {
    const { fetcher, calls } = fakeFetch({});
    const settings = daemonSettings(fetcher);
    await assert.rejects(settings.call('models.list'), { message: 'no models.list' });
    await assert.rejects(settings.call('artifacts.delete' as never, { body: { id: 'a' } }), /not a settings route/);
    assert.deepEqual(calls.map((c) => c.url), ['/api/open-artifacts.models.list']);
  });
});

describe('library page: host', () => {
  it('makes an artifact from a type tile: a blank one for a type whose editor starts blank', async () => {
    const { fetcher, calls } = fakeFetch({ 'artifacts.create': { id: 'art_9', title: 'Untitled Slides', typeTitle: 'Slides' } });
    const { env, sent, went } = hostEnv(fetcher, APP);
    libraryHost(env).create({ id: 'slides', title: 'Slides' } as never);
    await settle();
    assert.deepEqual(bodyOf(calls[0]!), { type: 'slides', title: 'Untitled Slides', blank: true });
    assert.deepEqual(sent, [
      {
        message: { openArtifacts: 'open_artifact', url: 'open-artifacts://artifact/art_9', id: 'art_9', title: 'Untitled Slides', type: 'Slides' },
        origin: APP.origin,
      },
    ]);
    assert.deepEqual(went, []);
  });

  it('makes an empty one for an agent-made type, and opens its Shell in place without an app that shows artifacts', async () => {
    const { fetcher, calls } = fakeFetch({ 'artifacts.create': { id: 'art_8', title: 'Untitled Data', typeTitle: 'Data' } });
    const { env, sent, went } = hostEnv(fetcher, null);
    libraryHost(env).create({ id: 'data', title: 'Data' } as never);
    await settle();
    assert.deepEqual(bodyOf(calls[0]!), { type: 'data', title: 'Untitled Data' });
    assert.deepEqual(sent, []);
    assert.deepEqual(went, ['/a/art_8']);
  });

  it("makes one from a type's start form: the start with the files' names, then each file's bytes under the name answered", async () => {
    const { fetcher, calls } = fakeFetch({
      'artifacts.create': { id: 'art_7', title: 'Untitled Talk', typeTitle: 'Slides', files: ['sources/notes.md', 'sources/notes (2).md'] },
      'artifacts.source': { path: 'sources/notes.md', size: 3 },
    });
    const { env, went, failures } = hostEnv(fetcher, null);
    const files = [new File(['one'], 'notes.md'), new File(['two'], 'notes.md')];
    libraryHost(env).create({ id: 'talk-kit', title: 'Talk' }, 'fld_aaaaaaaaaa', { base: 'slides', prompt: 'talk', values: { topic: 'Rust' }, files });
    await until(() => went.length > 0);
    assert.deepEqual(bodyOf(calls[0]!), { type: 'talk-kit', title: 'Untitled Talk', folderId: 'fld_aaaaaaaaaa', base: 'slides', start: { prompt: 'talk', values: { topic: 'Rust' }, files: ['notes.md', 'notes.md'] } });
    assert.deepEqual(calls.slice(1).map((c) => [c.url, c.init?.method, (c.init?.headers as Record<string, string>)['content-type']]), [
      ['/api/open-artifacts.artifacts.source?id=art_7&name=notes.md', 'POST', 'application/octet-stream'],
      ['/api/open-artifacts.artifacts.source?id=art_7&name=notes+%282%29.md', 'POST', 'application/octet-stream'],
    ]);
    assert.equal(calls[2]!.init?.body, files[1]);
    assert.deepEqual(went, ['/a/art_7'], 'shown once its files are in');
    assert.deepEqual(failures, []);
  });

  it("says a start form's file that did not go in, and still shows the artifact", async () => {
    const { fetcher } = fakeFetch({ 'artifacts.create': { id: 'art_6', title: 'Untitled Talk', files: ['sources/big.bin'] } });
    const { env, went, failures } = hostEnv(fetcher, null);
    libraryHost(env).create({ id: 'talk-kit', title: 'Talk' }, null, { values: {}, files: [new File(['x'], 'big.bin')] });
    await until(() => went.length > 0);
    assert.deepEqual(failures, ['Not added to Untitled Talk: big.bin: no artifacts.source']);
    assert.deepEqual(went, ['/a/art_6']);
  });

  describe('a start form handed to someone', () => {
    const MADE = { id: 'art_5', title: 'Untitled Talk', typeTitle: 'Slides', files: ['sources/notes.md'], prompt: 'Adopt art_5.' };
    const FILE = () => new File(['one'], 'notes.md');
    /** The host in a tab of its own: what it leaves for the artifact's page, says and copies. */
    const tab = (fetcher: typeof fetch, app: LibraryHostApp | null = null) => {
      const host = hostEnv(fetcher, app);
      const left: unknown[][] = [];
      const said: string[] = [];
      const copies: string[] = [];
      Object.assign(host.env, {
        leave: (...args: unknown[]) => left.push(args),
        said: (message: string) => said.push(message),
        copy: async (text: string) => void copies.push(text),
        words: (key: string, params?: Record<string, string>) => [key, ...Object.values(params ?? {})].join(' '),
      });
      const start = (to?: StartTo) => Promise.resolve(libraryHost(host.env).create({ id: 'talk-kit', title: 'Talk' }, null, { values: {}, files: [FILE()] }, to));
      return { ...host, left, said, copies, start };
    };
    const routes = (calls: Call[]) => calls.map((c) => c.url.replace('/api/open-artifacts.', '').replace(/\?.*/, ''));

    it('starts it in an app once its files are in, with the model picked and no message of its own', async () => {
      const { fetcher, calls } = fakeFetch({ 'artifacts.create': MADE, 'artifacts.source': {}, 'artifacts.start': { started: true, session: 's1', artifact: MADE } });
      const { start, left, went } = tab(fetcher);
      await start({ kind: 'app', adapter: 'profile:antigravity', label: 'Antigravity', model: 'm1', effort: 'high' });
      assert.deepEqual(routes(calls), ['artifacts.create', 'artifacts.source', 'artifacts.start']);
      assert.deepEqual(bodyOf(calls[2]!), { id: 'art_5', adapter: 'profile:antigravity', model: 'm1', effort: 'high' });
      assert.deepEqual(left, [['art_5', { message: 'startedSession Antigravity', failed: false }]]);
      assert.deepEqual(went, ['/a/art_5']);
    });

    it('gives it to a session that is open, and says when an app was opened for the person to send', async () => {
      const assigned = fakeFetch({ 'artifacts.create': MADE, 'artifacts.source': {}, 'artifacts.assign': { artifact: MADE } });
      const one = tab(assigned.fetcher);
      await one.start({ kind: 'session', key: 'claude-code:s1', label: 'Claude Code · Talk' });
      assert.deepEqual(bodyOf(assigned.calls[2]!), { id: 'art_5', session: 'claude-code:s1' });
      assert.deepEqual(one.left, [['art_5', { message: 'assigned Claude Code · Talk', failed: false }]]);
      const opened = fakeFetch({ 'artifacts.create': MADE, 'artifacts.source': {}, 'artifacts.start': { started: false, opened: true, artifact: MADE } });
      const two = tab(opened.fetcher);
      await two.start({ kind: 'link', adapter: 'link:codex:codex', label: 'Codex' });
      assert.deepEqual(bodyOf(opened.calls[2]!), { id: 'art_5', adapter: 'link:codex:codex' });
      assert.deepEqual(two.left, [['art_5', { message: 'openedApp Codex', failed: false }]]);
    });

    it('copies the words that have an agent adopt it, before the files are written', async () => {
      const { fetcher, calls } = fakeFetch({ 'artifacts.create': MADE, 'artifacts.source': {} });
      const { env, start, left, copies } = tab(fetcher);
      const copy = env.copy;
      env.copy = async (text) => {
        assert.deepEqual(routes(calls), ['artifacts.create']);
        await copy(text);
      };
      await start({ kind: 'copy' });
      assert.deepEqual(copies, ['Adopt art_5.']);
      assert.deepEqual(routes(calls), ['artifacts.create', 'artifacts.source']);
      assert.deepEqual(left, [['art_5', { message: 'promptCopied', failed: false }]]);
      const refused = tab(fetcher);
      refused.env.copy = async () => Promise.reject(new Error('no clipboard'));
      await refused.start({ kind: 'copy' });
      assert.deepEqual(refused.left, [['art_5', { message: 'startNotCopied', failed: true }]]);
    });

    it('goes to the artifact when the hand-over or a file did not work, and leaves its page to say so: it is not made twice', async () => {
      const { fetcher, calls } = fakeFetch({ 'artifacts.create': MADE });
      const { start, left, went, failures } = tab(fetcher);
      await start({ kind: 'link', adapter: 'link:codex:codex', label: 'Codex' });
      assert.deepEqual(routes(calls), ['artifacts.create', 'artifacts.source', 'artifacts.start']);
      assert.deepEqual(left, [['art_5', { message: 'Not added to Untitled Talk: notes.md: no artifacts.source couldNotOpenApp Codex no artifacts.start', failed: true }]]);
      assert.deepEqual([went, failures], [['/a/art_5'], []]);
    });

    it('says it on this page while an app shows the artifact beside it, and leaves nothing without anyone picked', async () => {
      const { fetcher } = fakeFetch({ 'artifacts.create': MADE, 'artifacts.source': {}, 'artifacts.start': { started: true, artifact: MADE } });
      const beside = tab(fetcher, APP);
      await beside.start({ kind: 'app', adapter: 'ad_1', label: 'Pi' });
      assert.deepEqual([beside.said, beside.left, beside.sent.length], [['startedSessionAdopts Pi'], [], 1]);
      const alone = tab(fetcher);
      await alone.start();
      assert.deepEqual(alone.left, [['art_5', null]], 'nothing of an earlier start stays');
    });

    it('beside a conversation, puts the words that have its agent adopt it there with the artifact, once its files are in', async () => {
      const { fetcher, calls } = fakeFetch({ 'artifacts.create': MADE, 'artifacts.source': {} });
      const panel = tab(fetcher, { ...APP, caps: { artifacts: true, message: true } });
      assert.equal(libraryHost(panel.env).targets!.here!(), true);
      await panel.start({ kind: 'here' });
      assert.deepEqual(routes(calls), ['artifacts.create', 'artifacts.source']);
      assert.deepEqual(panel.sent.map((s) => s.message), [
        { openArtifacts: 'open_artifact', url: 'open-artifacts://artifact/art_5', id: 'art_5', title: 'Untitled Talk', type: 'Slides', message: 'Adopt art_5.' },
      ]);
      // The panel shows the artifact in this page's place: its own page says how it went.
      assert.deepEqual([panel.left, panel.said, panel.copies], [[['art_5', { message: '', failed: false, here: true }]], [], []]);
      const short = tab(fakeFetch({ 'artifacts.create': MADE }).fetcher, { ...APP, caps: { artifacts: true, message: true } });
      await short.start({ kind: 'here' });
      assert.deepEqual(short.left, [['art_5', { message: 'Not added to Untitled Talk: notes.md: no artifacts.source', failed: true, here: true }]]);
      // An app that shows artifacts but takes no messages, and no app at all: the picker stays.
      for (const app of [APP, { ...APP, caps: { message: true } }, null]) assert.equal(libraryHost(tab(fetcher, app).env).targets!.here!(), false);
    });

    it('fails, showing nothing, when no artifact was made', async () => {
      const { fetcher } = fakeFetch({});
      const { start, went, left, failures } = tab(fetcher);
      await assert.rejects(start({ kind: 'copy' }), /no artifacts.create/);
      assert.deepEqual([went, left, failures], [[], [], []]);
    });

    it('lists who there is, without the apps that would open on another computer, and an app\'s models', async () => {
      const info = {
        harnesses: [],
        adapters: [],
        sessions: [],
        platform: 'darwin',
        starters: [
          { id: 'link:codex:codex', harness: 'codex', title: 'Codex', mode: 'link' },
          { id: 'profile:antigravity', harness: 'antigravity', title: 'Antigravity', models: true },
        ],
      };
      const { fetcher, calls } = fakeFetch({ harnesses: info, 'harnesses.models': { models: [{ id: 'm1', label: 'M1' }], default: { model: 'm1' } } });
      const { env } = hostEnv(fetcher, null);
      const names = async () => {
        const choices = await libraryHost(env).targets!.choices();
        return [choices.apps.map((a) => a.label), choices.links.map((a) => a.label)];
      };
      assert.deepEqual(await names(), [['Antigravity'], ['Codex']]);
      env.platform = () => 'darwin';
      assert.deepEqual(await names(), [['Antigravity'], ['Codex']]);
      env.platform = () => 'win32';
      assert.deepEqual(await names(), [['Antigravity'], []]);
      assert.deepEqual(await libraryHost(env).targets!.models('profile:antigravity'), { models: [{ id: 'm1', label: 'M1' }], default: { model: 'm1' } });
      assert.equal(calls.at(-1)!.url, '/api/open-artifacts.harnesses.models?adapter=profile%3Aantigravity');
      assert.deepEqual(await libraryHost(hostEnv(fakeFetch({}).fetcher, null).env).targets!.models('x'), { models: [] });
    });
  });

  it('leaves how a start went for the page of that artifact, once and for a minute', () => {
    let raw: string | null = null;
    const win = { sessionStorage: { getItem: () => raw, setItem: (_: string, value: string) => void (raw = value), removeItem: () => void (raw = null) } } as unknown as Window;
    const note = { message: 'Copied', failed: false };
    leaveStartNote(win, 'art_1', note, 1000);
    assert.deepEqual(takeStartNote(win, 'art_1', 2000), note);
    assert.equal(takeStartNote(win, 'art_1', 2000), null, 'said once');
    leaveStartNote(win, 'art_1', note, 1000);
    assert.equal(takeStartNote(win, 'art_2', 2000), null, "another artifact's");
    leaveStartNote(win, 'art_1', note, 1000);
    assert.equal(takeStartNote(win, 'art_1', 62_000), null, 'an old one');
    leaveStartNote(win, 'art_1', { message: '', failed: false, here: true }, 1000);
    assert.deepEqual(takeStartNote(win, 'art_1', 2000), { message: '', failed: false, here: true }, 'started in the conversation beside it');
    leaveStartNote(win, 'art_1', note, 1000);
    leaveStartNote(win, 'art_1', null);
    assert.equal(raw, null);
    raw = 'not json';
    assert.equal(takeStartNote(win, 'art_1'), null);
  });

  it('says a failed create where the person sees it', async () => {
    const { fetcher } = fakeFetch({});
    const { env, failures, sent } = hostEnv(fetcher, APP);
    libraryHost(env).create({ id: 'docs', title: 'Docs' } as never);
    await settle();
    assert.deepEqual(failures, ['no artifacts.create']);
    assert.deepEqual(sent, []);
  });

  it('keeps just the Share request in the local Shell address and records the entrance separately', async () => {
    const { env, went } = hostEnv(fakeFetch({}).fetcher, null);
    const openings: unknown[][] = [];
    env.opening = (...args) => openings.push(args);
    const url = 'http://127.0.0.1:4800/a/art_1?panel=share&toolbar=0#id';
    await libraryHost(env).show({ url, title: 'Deck', sessionId: '' }, null, 'fld_aaaaaaaaaa');
    assert.deepEqual(went, ['/a/art_1?panel=share']);
    assert.deepEqual(openings, [['art_1', 'fld_aaaaaaaaaa']]);
  });

  it('remembers the folder on this history entry over reload, never for a different or later opening', () => {
    const folder = 'fld_aaaaaaaaaa';
    let raw: string | null = null;
    const win = {
      sessionStorage: {
        getItem: () => raw,
        setItem: (_: string, value: string) => { raw = value; },
        removeItem: () => { raw = null; },
      },
      history: { state: null as unknown, replaceState(state: unknown) { this.state = state; } },
    } as unknown as Window;
    noteOpening(win, 'art_1', folder);
    takeOpening(win, 'art_1');
    assert.equal(raw, null);
    takeOpening(win, 'art_1');
    assert.equal(openingFolder(win.history, 'art_1'), folder);
    assert.equal(openingFolder(win.history, 'art_2'), null);
    win.history.replaceState(null, '');
    takeOpening(win, 'art_1');
    assert.equal(openingFolder(win.history, 'art_1'), null);
    noteOpening(win, 'art_1', folder);
    takeOpening(win, 'art_2');
    assert.equal(raw, null);
    assert.equal(win.history.state, null);
    for (raw of ['bad', JSON.stringify({ artifact: 'art_1', folder, time: 0 }), JSON.stringify({ artifact: 'art_1', folder: '../other', time: Date.now() })]) {
      takeOpening(win, 'art_1');
      assert.equal(win.history.state, null);
      assert.equal(raw, null);
    }
  });

  it('shows an opened card in the app, with its type from the list', async () => {
    const { env, sent } = hostEnv(fakeFetch({}).fetcher, APP);
    const out = await libraryHost(env).show({ url: 'http://127.0.0.1:4800/a/art_1', title: 'Deck' } as never, null as never);
    assert.deepEqual(out, { sessionGone: false });
    assert.deepEqual(sent[0]!.message, { openArtifacts: 'open_artifact', url: 'open-artifacts://artifact/art_1', id: 'art_1', title: 'Deck', type: 'Slides' });
  });

  it("opens one of the app's own sessions in the app first, then shows the artifact beside it", async () => {
    const app: LibraryHostApp = { ...APP, caps: { sessions: true, artifacts: true }, harness: 'dsh' };
    const { env, sent, went } = hostEnv(fakeFetch({}).fetcher, app);
    const out = await libraryHost(env).show({ url: 'http://127.0.0.1:4800/a/art_1', title: 'Deck', sessionId: 'dsh-session' }, null);
    assert.deepEqual(out, { sessionGone: false });
    assert.deepEqual(
      sent.map((s) => [s.message, s.origin]),
      [
        [{ openArtifacts: 'open_session', session: 'dsh-session', harness: 'dsh' }, app.origin],
        [{ openArtifacts: 'open_artifact', url: 'open-artifacts://artifact/art_1', id: 'art_1', title: 'Deck', type: 'Slides' }, app.origin],
      ],
    );
    assert.deepEqual(went, []);
  });

  it('opens no session without an app that opens sessions, or for an artifact of no session of its', async () => {
    const opened = { url: 'http://127.0.0.1:4800/a/art_1', title: 'Deck', sessionId: 'dsh-session' };
    // The app shows artifacts but does not open sessions: as with no session.
    const shows = hostEnv(fakeFetch({}).fetcher, { ...APP, harness: 'dsh' });
    await libraryHost(shows.env).show(opened, null);
    assert.deepEqual(shows.sent.map((s) => s.message.openArtifacts), ['open_artifact']);
    // Unframed: the Shell in the page's place.
    const alone = hostEnv(fakeFetch({}).fetcher, null);
    await libraryHost(alone.env).show(opened, null);
    assert.deepEqual(alone.sent, []);
    assert.deepEqual(alone.went, ['/a/art_1']);
    // No session of the app's made it.
    const other = hostEnv(fakeFetch({}).fetcher, { ...APP, caps: { sessions: true }, harness: 'dsh' });
    await libraryHost(other.env).show({ ...opened, sessionId: '' }, null);
    assert.deepEqual(other.sent, []);
    assert.deepEqual(other.went, ['/a/art_1']);
  });

  it('takes host_hello only, with its caps, harness, library filter and theme', () => {
    assert.deepEqual(appOf({ openArtifacts: 'host_hello', protocol: 1, caps: { artifacts: true }, theme: { scheme: 'dark' } }, 'https://app.example'), {
      origin: 'https://app.example',
      caps: { artifacts: true },
      harness: '',
      library: null,
      theme: 'dark',
    });
    assert.deepEqual(
      appOf(
        { openArtifacts: 'host_hello', protocol: 1, caps: { sessions: true }, harness: 'dsh', library: { harness: 'dsh', workspace: '/work/a', other: 1 } },
        'https://app.example',
      ),
      { origin: 'https://app.example', caps: { sessions: true }, harness: 'dsh', library: { harness: 'dsh', workspace: '/work/a' }, theme: null },
    );
    assert.equal(appOf({ openArtifacts: 'home_ready' }, 'https://app.example'), null);
    // An app on an older harness-kit keys its hello `openArtifact` only.
    assert.deepEqual(appOf({ openArtifacts: 'host_hello', protocol: 1, caps: { artifacts: true, message: true } }, 'https://app.example')?.caps, { artifacts: true, message: true });
    assert.deepEqual(appOf({ openArtifact: 'host_hello', protocol: 1, caps: { artifacts: true } }, 'https://app.example')?.caps, { artifacts: true });
    assert.equal(appOf('host_hello', 'https://app.example'), null);
  });
});

describe('library page: runtime update', () => {
  const status = (over: Partial<RuntimeStatus>): RuntimeStatus =>
    ({ running: '0.19.0', policy: { update: 'auto', source: 'default' }, check: { at: '', available: '0.20.0' }, pending: null, ...over }) as RuntimeStatus;
  const view = (over: Partial<RuntimeUpdateView>): RuntimeUpdateView => ({
    status: status({}),
    phase: 'idle',
    to: '',
    pending: false,
    error: '',
    dismissed: '',
    ...over,
  });

  it('offers a newer runtime while updates are the daemon’s to make', () => {
    assert.deepEqual(updateStateOf(view({})).updates, [{ name: 'Open Artifacts', version: '0.19.0', latest: '0.20.0' }]);
    assert.deepEqual(updateStateOf(view({ status: status({ policy: { update: 'off', source: 'machine' } }) })).updates, []);
    assert.deepEqual(updateStateOf(view({ status: status({ policy: { update: 'bundled', source: 'adapter' } as never }) })).updates, []);
    assert.deepEqual(updateStateOf(view({ status: status({ check: { at: '', available: '0.18.0' } }) })).updates, []);
    assert.deepEqual(updateStateOf(view({ status: null })).updates, []);
  });

  it('says a failure, a pending switch from status, and exposes check/policy metadata', () => {
    const failed = updateStateOf(view({ phase: 'failed', error: 'offline' }));
    assert.deepEqual(failed.failure, { plugin: 'Open Artifacts', message: 'offline', left: 'kept' });
    assert.equal(updateStateOf(view({ pending: true })).restart, true);
    // A newer runtime already downloaded (e.g. by auto or CLI) surfaces as ready to restart unless closed.
    const pending = updateStateOf(view({ status: status({ pending: '0.20.0' }) }));
    assert.equal(pending.phase, 'done');
    assert.equal(pending.to, '0.20.0');
    assert.equal(pending.restart, true);
    assert.equal(pending.pending, '0.20.0');
    assert.deepEqual(pending.updates, []);
    const closed = updateStateOf(view({ status: status({ pending: '0.20.0' }), closedPending: '0.20.0' }));
    assert.equal(closed.phase, 'idle');
    assert.equal(closed.pending, '0.20.0');
    // Policy metadata & checking flags.
    const checking = updateStateOf(view({ checking: true, restarting: true, savingPolicy: true }));
    assert.equal(checking.checking, true);
    assert.equal(checking.restarting, true);
    assert.equal(checking.canCheck, true);
    assert.deepEqual(checking.policy, { mode: 'auto', source: 'default', editable: true, saving: true });
    assert.equal(updateStateOf(view({ status: status({ policy: { update: 'off', source: 'machine' } }) })).policy?.editable, false);
    assert.equal(updateStateOf(view({ status: status({ policy: { update: 'bundled', source: 'adapter' } as never }) })).policy?.editable, false);
    assert.equal(updateStateOf(view({ status: status({ policy: { update: 'bundled', source: 'settings' } as never }) })).policy?.editable, true);
  });

  it('keeps the same snapshot while the view does not change what it draws, and words from the home page', () => {
    let current = view({});
    const updates = runtimeUpdates({
      get: () => current,
      subscribe: () => () => {},
      start() {},
      later() {},
      close() {},
      reopen() {},
      words: (key) => `home:${key}`,
    });
    const first = updates.getSnapshot();
    current = { ...current };
    assert.equal(updates.getSnapshot(), first);
    current = view({ phase: 'running', to: '0.20.0' });
    assert.notEqual(updates.getSnapshot(), first);
    assert.equal(updates.t('later'), 'home:updateLater');
    assert.equal(updates.t('done.restart'), 'home:updateDonePending');
    assert.equal(updates.t('restart'), 'home:versionRestartNow');
  });

  it('asks for a check on first entry or when older than a day, and unfolds a dismissed offer on an explicit check', () => {
    const now = Date.parse('2026-12-07T12:00:00Z');
    assert.equal(runtimeCheckDue(status({ check: null }), now), true);
    assert.equal(runtimeCheckDue(status({ check: { at: '2026-12-07T00:00:00Z', available: null } }), now), false);
    // First entry (`force: true`) checks once even within the 24-hour window, while respecting off/bundled.
    assert.equal(runtimeCheckDue(status({ check: { at: '2026-12-07T00:00:00Z', available: null } }), now, { force: true }), true);
    assert.equal(runtimeCheckDue(status({ policy: { update: 'prompt', source: 'default' }, check: { at: '2026-12-07T00:00:00Z', available: null } }), now, { force: true }), true);
    assert.equal(runtimeCheckDue(status({ policy: { update: 'off', source: 'machine' }, check: null }), now, { force: true }), false);
    assert.equal(runtimeCheckDue(status({ policy: { update: 'bundled', source: 'settings' } as never, check: null }), now, { force: true }), false);
    assert.equal(runtimeCheckDue(status({ check: { at: '2026-12-06T12:00:00Z', available: null } }), now), true);
    assert.equal(runtimeCheckDue(status({ policy: { update: 'off', source: 'machine' }, check: null }), now), false);
    assert.equal(runtimeCheckDue(status({ policy: { update: 'bundled', source: 'adapter' } as never, check: null }), now), false);

    const offered = status({ running: '0.25.0', check: { at: '2026-12-07T01:33:12Z', available: '0.25.1' } });
    // A passive status read keeps a folded offer of the same version folded, but unfolds for another version.
    assert.equal(dismissedAfterStatus('0.25.1', offered, false), '0.25.1');
    assert.equal(dismissedAfterStatus('0.25.0', offered, false), '');
    // An explicit Check for updates unfolds even the version that was folded earlier.
    assert.equal(dismissedAfterStatus('0.25.1', offered, true), '');
    assert.equal(dismissedAfterStatus('0.25.1', status({ check: { at: '2026-12-07T01:33:12Z', available: null } }), true), '0.25.1');
  });
});

describe('library page: settings in the address', () => {
  /** The page's store, as far as the settings go; `normalize` stands for the view naming its first section. */
  function fakeStore(first = 'models') {
    let state = { settings: null as string | null };
    const listeners = new Set<(next: typeof state, previous: typeof state) => void>();
    const set = (settings: string | null) => {
      const previous = state;
      state = { settings };
      for (const listener of listeners) listener(state, previous);
    };
    const store: SettingsStore = {
      getState: () => ({ settings: state.settings, openSettings: (section?: string) => set(section ?? ''), closeSettings: () => set(null) }),
      subscribe: (listener) => (listeners.add(listener), () => listeners.delete(listener)),
    };
    return { store, normalize: () => state.settings === '' && set(first), settings: () => state.settings };
  }

  /** A browser history of one page: entries (hash and mark), Back as an event that comes later, like the browser's. */
  function fakeHistory(hash = '') {
    const entries = [{ hash, pushed: false }];
    let index = 0;
    let changed: (() => void) | null = null;
    const log: string[] = [];
    let pendingBack = false;
    return {
      log,
      entries: () => entries.map((e) => e.hash),
      at: () => entries[index]!.hash,
      address: {
        hash: () => entries[index]!.hash,
        pushed: () => entries[index]!.pushed,
        push: (next: string) => {
          entries.splice(index + 1, entries.length, { hash: next, pushed: true });
          index += 1;
          log.push(`push ${next}`);
        },
        replace: (next: string) => {
          entries[index] = { ...entries[index]!, hash: next };
          log.push(`replace ${next}`);
        },
        back: () => {
          log.push('back');
          pendingBack = true;
        },
        listen: (on: () => void) => ((changed = on), () => (changed = null)),
      },
      /** The browser's Back (or the page's, once it lands): popstate and hashchange. */
      goBack() {
        pendingBack = false;
        index -= 1;
        changed?.();
        changed?.();
      },
      settleBack() {
        if (pendingBack) this.goBack();
      },
      /** A hash typed or linked: a new entry, then the events. */
      type(next: string) {
        entries.splice(index + 1, entries.length, { hash: next, pushed: false });
        index += 1;
        changed?.();
        changed?.();
      },
    };
  }

  it('reads #settings/<id>, #settings and the old #models; anything else is the library', () => {
    assert.equal(settingsOfHash('#settings/types'), 'types');
    assert.equal(settingsOfHash('#settings/a%20b'), 'a b');
    assert.equal(settingsOfHash('#settings'), '');
    assert.equal(settingsOfHash('#settings/'), '');
    assert.equal(settingsOfHash('#settings/%E0%A4%A'), '');
    assert.equal(settingsOfHash('#models'), 'models');
    for (const hash of ['', '#', '#types', '#trash', '#settingsx']) assert.equal(settingsOfHash(hash), null, hash);
    assert.equal(hashOfSettings(null), '');
    assert.equal(hashOfSettings(''), '#settings');
    assert.equal(hashOfSettings('a b'), '#settings/a%20b');
    assert.equal(hashOfSettings('send/google'), '#settings/send/google');
    for (const id of ['models', 'access', 'a b', 'x/y']) assert.equal(settingsOfHash(hashOfSettings(id)), id);
  });

  it('opens on the section an address names; #models lands on Models and the address says #settings/models', () => {
    for (const [hash, section, address] of [
      ['#settings/types', 'types', '#settings/types'],
      ['#models', 'models', '#settings/models'],
      ['', null, ''],
    ] as const) {
      const page = fakeStore();
      const browser = fakeHistory(hash);
      syncSettingsHash(page.store, browser.address);
      assert.equal(page.settings(), section, hash);
      assert.equal(browser.at(), address, hash);
      assert.deepEqual(browser.entries().length, 1, 'no entry added for an address that opened them');
    }
  });

  it('from the library: an entry for the settings, sections in that entry, Back (the page’s) returns to the library', () => {
    const page = fakeStore();
    const browser = fakeHistory();
    syncSettingsHash(page.store, browser.address);
    page.store.getState().openSettings();
    page.normalize();
    assert.deepEqual(browser.entries(), ['', '#settings/models']);
    page.store.getState().openSettings('access');
    page.store.getState().openSettings('types');
    assert.deepEqual(browser.entries(), ['', '#settings/types'], 'switching sections adds no entry');
    page.store.getState().closeSettings();
    assert.equal(browser.log.at(-1), 'back');
    browser.settleBack();
    assert.equal(browser.at(), '');
    assert.equal(page.settings(), null);
  });

  it("the browser's Back and Forward move the settings", () => {
    const page = fakeStore();
    const browser = fakeHistory();
    syncSettingsHash(page.store, browser.address);
    page.store.getState().openSettings('usage');
    browser.goBack();
    assert.equal(page.settings(), null);
    assert.equal(browser.log.filter((line) => line === 'back').length, 0, 'the page did not go back a second time');
    browser.type('#settings/access');
    assert.equal(page.settings(), 'access');
    browser.type('#models');
    assert.equal(page.settings(), 'models');
    assert.equal(browser.at(), '#settings/models');
  });

  it('closing on an address that opened them drops the hash; an unrelated hash is left alone', () => {
    const page = fakeStore();
    const browser = fakeHistory('#models');
    syncSettingsHash(page.store, browser.address);
    page.store.getState().closeSettings();
    assert.equal(browser.at(), '');
    assert.equal(browser.entries().length, 1);

    const other = fakeStore();
    const elsewhere = fakeHistory('#top');
    syncSettingsHash(other.store, elsewhere.address);
    assert.equal(other.settings(), null);
    assert.equal(elsewhere.at(), '#top');
    other.store.getState().openSettings('access');
    assert.deepEqual(elsewhere.entries(), ['#top', '#settings/access']);
  });

  it('opened again before the Back lands: the settings stay, in a new entry', () => {
    const page = fakeStore();
    const browser = fakeHistory();
    syncSettingsHash(page.store, browser.address);
    page.store.getState().openSettings('types');
    page.store.getState().closeSettings();
    page.store.getState().openSettings('access');
    browser.settleBack();
    assert.equal(page.settings(), 'access');
    assert.deepEqual(browser.entries(), ['', '#settings/access']);
  });

  it('stops', () => {
    const page = fakeStore();
    const browser = fakeHistory();
    const stop = syncSettingsHash(page.store, browser.address);
    stop();
    page.store.getState().openSettings('types');
    assert.deepEqual(browser.entries(), ['']);
  });

  /** The page's store with its gallery too. */
  function fakeGalleryStore() {
    let state = { settings: null as string | null, gallery: null as string | null };
    const listeners = new Set<(next: typeof state, previous: typeof state) => void>();
    const set = (next: Partial<typeof state>) => {
      const previous = state;
      state = { ...state, ...next };
      for (const listener of listeners) listener(state, previous);
    };
    const store: SettingsStore = {
      getState: () => ({
        ...state,
        openSettings: (section?: string) => set({ settings: section ?? '', gallery: null }),
        closeSettings: () => set({ settings: null }),
        openGallery: (card?: string) => set({ gallery: card ?? '', settings: null }),
        closeGallery: () => set({ gallery: null }),
      }),
      subscribe: (listener) => (listeners.add(listener), () => listeners.delete(listener)),
    };
    return { store, state: () => state };
  }

  it('reads #templates and #templates/<card>, and the first name #gallery; anything else is not the gallery', () => {
    for (const p of ['templates', 'gallery']) {
      assert.equal(galleryOfHash(`#${p}`), '');
      assert.equal(galleryOfHash(`#${p}/`), '');
      assert.equal(galleryOfHash(`#${p}/translate%40team`), 'translate@team');
      assert.equal(galleryOfHash(`#${p}/translate@team`), 'translate@team');
      assert.equal(galleryOfHash(`#${p}/%E0%A4%A`), '');
    }
    for (const hash of ['', '#', '#settings', '#galleryx', '#templatesx', '#folder/f1']) assert.equal(galleryOfHash(hash), null, hash);
    assert.equal(hashOfGallery(null), '');
    assert.equal(hashOfGallery(''), '#templates');
    assert.equal(hashOfGallery('translate@team'), '#templates/translate%40team');
    assert.equal(folderOfHash('#templates/translate%40team'), null);
  });

  it('the gallery: an entry from the library, its cards in that entry, Back returns to the library', () => {
    const page = fakeGalleryStore();
    const browser = fakeHistory();
    syncSettingsHash(page.store, browser.address);
    page.store.getState().openGallery!();
    assert.deepEqual(browser.entries(), ['', '#templates']);
    page.store.getState().openGallery!('translate@team');
    assert.deepEqual(browser.entries(), ['', '#templates/translate%40team'], 'a card’s details add no entry');
    page.store.getState().openSettings('types');
    assert.deepEqual(browser.entries(), ['', '#settings/types'], 'nor does moving to the settings');
    page.store.getState().openGallery!();
    page.store.getState().closeGallery!();
    assert.equal(browser.log.at(-1), 'back');
    browser.settleBack();
    assert.deepEqual([browser.at(), page.state().gallery, page.state().settings], ['', null, null]);
  });

  it('an address that names a card opens the gallery at it; the browser moves between the gallery and the settings', () => {
    const page = fakeGalleryStore();
    const browser = fakeHistory('#gallery/deck%40open-artifacts');
    syncSettingsHash(page.store, browser.address);
    assert.equal(page.state().gallery, 'deck@open-artifacts');
    assert.equal(browser.entries().length, 1);
    assert.equal(browser.at(), '#templates/deck%40open-artifacts', 'its first name is written as #templates');
    browser.type('#settings/types');
    assert.deepEqual([page.state().settings, page.state().gallery], ['types', null]);
    browser.goBack();
    assert.deepEqual([page.state().settings, page.state().gallery], [null, 'deck@open-artifacts']);
    browser.type('#folder/f1');
    assert.deepEqual([page.state().settings, page.state().gallery], [null, null]);
    // A store without a gallery (a host that has none) leaves #templates as the library.
    const plain = fakeStore();
    syncSettingsHash(plain.store, fakeHistory('#templates').address);
    assert.equal(plain.settings(), null);
  });

  it("the browser's address: the hash at the page's own path, the page's entries marked", () => {
    const calls: unknown[][] = [];
    const listeners = new Map<string, unknown>();
    let state: unknown = { other: 1 };
    const win = {
      location: { pathname: '/_open-artifacts/home/library/', search: '?x=1', hash: '#settings/types' },
      history: {
        get state() {
          return state;
        },
        pushState: (next: unknown, _: string, url: string) => (calls.push(['push', next, url]), (state = next)),
        replaceState: (next: unknown, _: string, url: string) => (calls.push(['replace', next, url]), (state = next)),
        back: () => calls.push(['back']),
      },
      addEventListener: (name: string, fn: unknown) => listeners.set(name, fn),
      removeEventListener: (name: string) => listeners.delete(name),
    } as unknown as Window;
    const address = browserAddress(win);
    assert.equal(address.hash(), '#settings/types');
    assert.equal(address.pushed(), false);
    address.push('#settings/models');
    assert.equal(address.pushed(), true);
    address.replace('');
    assert.deepEqual(calls, [
      ['push', { openArtifactsSettings: true }, '/_open-artifacts/home/library/?x=1#settings/models'],
      ['replace', { openArtifactsSettings: true }, '/_open-artifacts/home/library/?x=1'],
    ]);
    const stop = address.listen(() => {});
    assert.deepEqual([...listeners.keys()].sort(), ['hashchange', 'popstate']);
    stop();
    assert.equal(listeners.size, 0);
  });
});

describe('library page: tokens', () => {
  const read = (css: string) => new Set([...css.matchAll(/var\((--oa-page-[a-z0-9-]+)/g)].map((m) => m[1]!));

  it('declares every token the page reads, light and dark, and none it does not', () => {
    const used = read(PAGE_CSS + UPDATE_CSS);
    assert.ok(used.size > 0);
    const declared = new Set(Object.keys(PAGE_TOKENS));
    assert.deepEqual([...used].filter((name) => !declared.has(name)), [], 'tokens the page reads that are not declared');
    assert.deepEqual([...declared].filter((name) => !used.has(name)), [], 'tokens declared that the page never reads');
    for (const [name, [light, dark]] of Object.entries(PAGE_TOKENS)) {
      assert.ok(TOKEN_CSS.includes(`${name}:${light}`), name);
      assert.ok(TOKEN_CSS.includes(`${name}:${dark}`), name);
    }
    assert.match(TOKEN_CSS, /:root\[data-theme=dark\]\{color-scheme:dark;/);
  });
});

describe('library page: folders', () => {
  const FOLDER = { id: 'fld_aaaaaaaaaa', name: 'Design', parentId: null, path: [], createdAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-01T00:00:00Z', pinned: false, etag: '2', shared: false, can: ['move'] };

  it('reads the folders and their limits, and writes through the folders routes with POSTs', async () => {
    const { fetcher, calls } = fakeFetch({
      folders: { folders: [FOLDER], limits: { depth: 8, folders: 1000, children: 1000, name: 200 } },
      'folders.create': { folder: FOLDER },
      'folders.update': { folder: { ...FOLDER, name: 'Plans' } },
      'folders.delete': { moved: { artifacts: 1, folders: 0 } },
      'folders.move': { kind: 'artifact', id: 'art_1', folderId: FOLDER.id },
    });
    const folders = daemonApi(fetcher).folders!;
    assert.deepEqual((await folders.list()).folders.map((f) => f.name), ['Design']);
    assert.equal(calls[0]!.url, '/api/open-artifacts.folders');
    assert.equal((await folders.create('Design', null)).id, FOLDER.id);
    assert.deepEqual(bodyOf(calls[1]!), { name: 'Design', parentId: null });
    assert.equal((await folders.update(FOLDER.id, { name: 'Plans' }, '2')).name, 'Plans');
    assert.deepEqual(bodyOf(calls[2]!), { id: FOLDER.id, name: 'Plans', etag: '2' });
    await folders.remove(FOLDER.id, { etag: '2', contents: 'up' });
    assert.deepEqual(bodyOf(calls[3]!), { id: FOLDER.id, etag: '2', contents: 'up' });
    await folders.move({ kind: 'artifact', id: 'art_1' }, FOLDER.id, null);
    assert.deepEqual(bodyOf(calls[4]!), { kind: 'artifact', id: 'art_1', to: FOLDER.id, from: null });
    for (const call of calls.slice(1)) assert.equal(call.init?.method, 'POST');
  });

  it("sends a new folder's source, a move's digest and publish, and a folder's sharing routes with their method", async () => {
    const { fetcher, calls } = fakeFetch({
      'folders.create': { folder: { ...FOLDER, source: { kind: 'project', project: '/p' }, follow: 'suggest' } },
      'folders.move': {},
      'folders.share.status': { folder: FOLDER, progress: {} },
      'folders.share': { folder: FOLDER, progress: {} },
    });
    const folders = daemonApi(fetcher).folders!;
    const made = await folders.create('p', null, { source: { kind: 'project', project: '/p' }, follow: 'suggest' });
    assert.deepEqual(made.source, { kind: 'project', project: '/p' });
    assert.deepEqual(bodyOf(calls[0]!), { name: 'p', parentId: null, source: { kind: 'project', project: '/p' }, follow: 'suggest' });
    await folders.move({ kind: 'artifact', id: 'art_1' }, FOLDER.id, undefined, { confirm: 'd1', publish: false });
    assert.deepEqual(bodyOf(calls[1]!), { kind: 'artifact', id: 'art_1', to: FOLDER.id, confirm: 'd1', publish: false });
    await folders.call!('folders.share.status', { query: { id: FOLDER.id } });
    assert.equal(calls[2]!.url, `/api/open-artifacts.folders.share.status?id=${FOLDER.id}`);
    assert.equal(calls[2]!.init?.method, undefined);
    await folders.call!('folders.share', { body: { id: FOLDER.id, site: 'a' } });
    assert.equal(calls[3]!.init?.method, 'POST');
    await assert.rejects(folders.call!('folders.delete' as never), /not a folder route/);
  });

  it("throws a move's preview from this computer's library with its code", async () => {
    const preview = { gains: { people: 0, link: false }, loses: { people: 0, link: false }, from: null, to: 'Design', digest: 'd1', sites: [{ site: 'a', name: 'A', url: '' }] };
    const fetcher = (async () => new Response(JSON.stringify({ code: 'move_preview_required', message: 'confirm', preview }), { status: 409 })) as unknown as typeof fetch;
    await assert.rejects(daemonApi(fetcher).folders!.move({ kind: 'artifact', id: 'a' }, 'b'), (error: Error & { code?: string; preview?: unknown }) => error.code === 'move_preview_required' && (error.preview as { digest: string }).digest === 'd1');
  });

  it("throws the daemon's folder code beside its words", async () => {
    const fetcher = (async () => new Response(JSON.stringify({ code: 'folder_cycle', message: 'not into itself' }), { status: 409 })) as unknown as typeof fetch;
    await assert.rejects(daemonApi(fetcher).folders!.move({ kind: 'folder', id: 'a' }, 'b'), (error: Error & { code?: string }) => error.code === 'folder_cycle' && error.message === 'not into itself');
  });

  it("files a new artifact in the folder on screen, and gives a folder's link with a home address only", async () => {
    const { fetcher, calls } = fakeFetch({ 'artifacts.create': { id: 'art_9', title: 'Untitled Data', typeTitle: 'Data' } });
    const { env } = hostEnv(fetcher, null);
    libraryHost(env).create({ id: 'data', title: 'Data' }, FOLDER.id);
    await settle();
    assert.deepEqual(bodyOf(calls[0]!), { type: 'data', title: 'Untitled Data', folderId: FOLDER.id });
    assert.equal(libraryHost(env).folderLink, undefined);
    assert.equal(libraryHost({ ...env, home: 'http://127.0.0.1:4800/' }).folderLink!(FOLDER.id), `http://127.0.0.1:4800/#folder/${FOLDER.id}`);
  });

  it('reads #folder/<id>; anything else is the top level', () => {
    assert.equal(folderOfHash('#folder/fld_aaaaaaaaaa'), 'fld_aaaaaaaaaa');
    assert.equal(folderOfHash('#folder/'), null);
    assert.equal(folderOfHash('#settings/types'), null);
    assert.equal(hashOfFolder(null), '');
    assert.equal(hashOfFolder('a b'), '#folder/a%20b');
  });

  /** The page's store, as far as the folder goes, and a browser history of one page. */
  function fixture(hash = '', settings: string | null = null) {
    let state = { folder: null as string | null };
    const listeners = new Set<(next: typeof state, previous: typeof state) => void>();
    let folders = [{ id: 'f1' }, { id: 'f2' }];
    const store: FolderStore = {
      getState: () => ({
        folder: state.folder,
        settings,
        folders,
        openFolder: (folder: string | null) => {
          const previous = state;
          state = { folder };
          for (const listener of listeners) listener(state, previous);
        },
      }),
      subscribe: (listener) => (listeners.add(listener), () => listeners.delete(listener)),
    };
    const entries = [hash];
    let index = 0;
    let changed: (() => void) | null = null;
    const log: string[] = [];
    const address = {
      hash: () => entries[index]!,
      pushed: () => index > 0,
      push: (next: string) => {
        entries.splice(index + 1, entries.length, next);
        index += 1;
        log.push(`push ${next}`);
      },
      replace: (next: string) => {
        entries[index] = next;
        log.push(`replace ${next}`);
      },
      back: () => {
        index -= 1;
        changed?.();
      },
      listen: (on: () => void) => ((changed = on), () => (changed = null)),
    };
    return { store, address, log, folder: () => state.folder, drop: (id: string) => (folders = folders.filter((f) => f.id !== id)) };
  }

  it('opens on the folder an address names; opening folders adds entries, and Back goes back up', () => {
    const { store, address, log, folder } = fixture('#folder/f1');
    const stop = syncFolderHash(store, address);
    assert.equal(folder(), 'f1');
    store.getState().openFolder('f2');
    store.getState().openFolder(null);
    assert.deepEqual(log, ['push #folder/f2', 'push ']);
    address.back();
    assert.equal(folder(), 'f2');
    address.back();
    assert.equal(folder(), 'f1');
    assert.equal(log.length, 2);
    stop();
  });

  it('a folder gone from the list gives way in the same entry; the settings hashes are left alone', () => {
    const one = fixture('#folder/f2');
    syncFolderHash(one.store, one.address);
    one.drop('f2');
    one.store.getState().openFolder('f1');
    assert.deepEqual(one.log, ['replace #folder/f1']);
    const two = fixture('#settings/types', 'types');
    syncFolderHash(two.store, two.address);
    two.store.getState().openFolder('f1');
    assert.equal(two.folder(), 'f1');
    assert.deepEqual(two.log, []);
  });
});
