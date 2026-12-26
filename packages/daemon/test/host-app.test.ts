import { TEST_HOME, tempDir, until } from './helpers.ts';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { createHarness, declareHost, type Harness, type HostOptions } from '@openartifactsai/harness-kit';
import type { InstallAnswer, InstallRequest, WakeDeliverParams } from '@openartifactsai/protocol';
import { startDaemon, type Daemon } from '../src/daemon.ts';
import { files } from '../src/paths.ts';

/**
 * An app that carries Open Artifacts, over a real daemon: what it declares reaches every way in (list, create, import,
 * open, install), its marketplaces are there and never official, `preinstall` installs once, an agent's need for a
 * template is put to the person by the app and the session is told, and `Harness.templates` does all of it without a
 * page of ours.
 */

const workspace = tempDir('open-artifacts-host-ws-');
const shop = tempDir('open-artifacts-host-shop-');
const auto = tempDir('open-artifacts-host-auto-');
const agent = { session: 'chat-1', workspace };

function write(root: string, all: Record<string, string>): void {
  for (const [path, text] of Object.entries(all)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
}

/** A template (or, without `base`, a type with a page of its own) in the marketplace folder `root`. */
function template(root: string, id: string, base: string[] | null, more: Record<string, unknown> = {}, extra: Record<string, string> = {}): void {
  write(join(root, 'types', id), {
    'artifact-type.json': JSON.stringify({ slug: id, uid: randomUUID(), name: `Kit ${id}`, title: `Kit ${id}`, description: `Makes ${id}.`, version: '1.0.0', skill: 'SKILL.md', intents: [id], ...(base ? { base } : { entry: 'index.html' }), ...more }),
    'SKILL.md': `---\nname: ${id}\ndescription: Makes ${id}.\n---\n\n# Kit ${id}\n\nUse big numbers.\n`,
    ...(base ? {} : { 'index.html': '<!doctype html><p>own page</p>' }),
    ...extra,
  });
}
const market = (root: string, name: string, ids: string[]): void => write(root, { 'marketplace.json': JSON.stringify({ schema: 1, name, title: `${name} templates`, entries: ids.map((id) => ({ source: `./types/${id}` })) }) });

const asked: InstallRequest[] = [];
const wakes: WakeDeliverParams[] = [];
let answerWith: (request: InstallRequest) => InstallAnswer | void = () => undefined;
const host = (): HostOptions => ({
  title: 'My App',
  types: { builtins: ['docs', 'slides'], thirdParty: 'templates', local: false },
  marketplaces: { default: [{ name: 'my-shop', source: shop }, { name: 'my-kits', source: auto, agentInstall: true }], userAdded: false },
  preinstall: ['brief@my-shop'],
  places: { templates: 'the Templates page of My App' },
  onInstallRequest: (request) => {
    asked.push(request);
    return answerWith(request);
  },
});

let daemon: Daemon;
let app: Harness;

before(async () => {
  template(shop, 'brief', ['docs'], { inputs: [{ id: 'topic', type: 'text', label: 'Topic', required: true }, { id: 'notes', type: 'files', label: 'Notes' }] });
  template(shop, 'both', ['page', 'docs'], { templates: [{ id: 'web', name: 'A page', prompt: 'Make a page.', base: 'page' }, { id: 'text', name: 'A text', prompt: 'Write a text.', base: 'docs' }, { id: 'any', name: 'Any', prompt: 'Make it.' }] }, { 'starter/docs/doc.md': '# Both\n', 'starter/page/index.html': '<!doctype html><p>page</p>' });
  template(shop, 'grows', ['docs']);
  template(shop, 'pager', ['page']);
  template(shop, 'widget', null);
  template(shop, 'report', ['docs']);
  template(shop, 'later', ['docs']);
  market(shop, 'my-shop', ['brief', 'both', 'grows', 'pager', 'widget', 'report', 'later']);
  template(auto, 'pitch', ['slides']);
  template(auto, 'poster', ['slides', 'page']);
  market(auto, 'my-kits', ['pitch', 'poster']);
  const { onInstallRequest: _asked, ...declaration } = host();
  declareHost(TEST_HOME, 'my-app', declaration);
  daemon = await startDaemon({ port: 0 });
  app = await createHarness({
    harness: 'my-app',
    home: TEST_HOME,
    autoStart: false,
    host: host(),
    wake: (params) => {
      wakes.push(params);
      return 'resumed';
    },
  });
  await app.ready();
  await app.attach(agent);
});
after(async () => {
  app?.close();
  await daemon?.close();
});

describe('what an app may declare', () => {
  const refused = (home: string | undefined, harness: string, said: object, why: RegExp): void => assert.throws(() => declareHost(home, harness, said), (error: Error & { code?: string }) => error.code === 'invalid_host' && why.test(error.message));

  test('only in a home of its own, and only what reads', () => {
    refused(undefined, 'my-app', {}, /home of the app's own/);
    refused(join(homedir(), '.agents', 'open-artifacts'), 'my-app', {}, /agent apps share/);
    refused(TEST_HOME, 'other-app', {}, /belongs to my-app/);
    refused(tempDir(), 'my-app', { types: { builtin: ['docs'] } }, /types\.builtin is not a known field/);
    refused(tempDir(), 'my-app', { limits: 1 }, /limits is not a known field/);
    refused(tempDir(), 'my-app', { marketplaces: { default: [{ name: 'open-artifacts', source: 'someone/else' }] } }, /official marketplace's name/);
  });

  test('a daemon that runs with an earlier word is not used', async () => {
    const at = files.host();
    const now = readFileSync(at, 'utf8');
    writeFileSync(at, now.replace('"My App"', '"My App 2"'));
    const lines: string[] = [];
    const late = await createHarness({ harness: 'my-app', home: TEST_HOME, autoStart: false, log: (line) => lines.push(line), reconnect: { minMs: 60_000 } });
    try {
      await assert.rejects(late.ready(), /host\.json/);
    } finally {
      late.close();
      writeFileSync(at, now);
    }
  });
});

describe('the app\'s marketplaces and types', () => {
  test('its marketplaces are there, fixed and never official; no other is added', async () => {
    const { marketplaces, mayAdd } = await app.templates.marketplaces();
    assert.deepEqual(marketplaces.map((m) => [m.name, m.official, m.fixed]), [['my-shop', false, true], ['my-kits', false, true]]);
    assert.equal(mayAdd, false);
    await assert.rejects(app.templates.addMarketplace(tempDir()), /My App does not let marketplaces be added/);
    await assert.rejects(app.templates.removeMarketplace('my-shop'), /My App/);
  });

  test('preinstalled at the start, once: one the person takes away stays away', async () => {
    const id = async (): Promise<string[]> => (await app.templates.installed()).filter((t) => t.scope === 'installed').map((t) => t.id);
    await until(async () => (await id()).includes('brief'));
    const kept = JSON.parse(readFileSync(files.preinstalled(), 'utf8')) as { entries: Record<string, string> };
    assert.ok(kept.entries['brief@my-shop']);
    await app.templates.uninstall('brief');
    await (daemon as unknown as { preinstall(): Promise<void> }).preinstall();
    assert.ok(!(await id()).includes('brief'));
    assert.equal((await app.templates.install('brief@my-shop')).id, 'brief');
    assert.equal((await app.templates.install('brief@my-shop')).unchanged, true);
  });

  test('a preinstalled template follows the app\'s folder, and one that could not be read comes later', async () => {
    const preinstall = (): Promise<void> => (daemon as unknown as { preinstall(): Promise<void> }).preinstall();
    const brief = async (): Promise<string | undefined> => (await app.templates.installed()).find((t) => t.id === 'brief')?.version ?? undefined;
    const manifest = join(shop, 'types', 'brief', 'artifact-type.json');
    const first = readFileSync(manifest, 'utf8');
    assert.equal(await brief(), '1.0.0');
    // The next version of the app brings a newer one.
    writeFileSync(manifest, first.replace('"version":"1.0.0"', '"version":"1.1.0"'));
    await preinstall();
    assert.equal(await brief(), '1.1.0');

    await app.templates.uninstall('brief');
    writeFileSync(files.preinstalled(), '{}');
    renameSync(shop, `${shop}-away`);
    try {
      await preinstall();
      assert.equal(await brief(), undefined);
    } finally {
      renameSync(`${shop}-away`, shop);
    }
    await preinstall();
    assert.equal(await brief(), '1.1.0');
  });

  test('what it does not offer says why, wherever it is asked for', async () => {
    const entries = new Map((await app.templates.entries('my-shop')).map((e) => [e.slug, e]));
    assert.equal(entries.get('report')!.blocked, undefined);
    assert.equal(entries.get('both')!.blocked, undefined, 'one base it offers is enough');
    assert.match(entries.get('pager')!.blocked!, /page artifacts, which My App does not offer/);
    assert.match(entries.get('widget')!.blocked!, /templates only/);
    await assert.rejects(app.templates.install('widget@my-shop'), /templates only/);
    await assert.rejects(app.templates.install('pager@my-shop'), /does not offer/);
    const page = (await app.templates.installed()).find((t) => t.id === 'page')!;
    assert.equal(page.enabled, false);
    assert.match(page.blocked!, /My App does not offer page artifacts/);
    const made = await app.call('Artifact', { action: 'publish', type_url: 'open-artifacts://type/page', title: 'No' }, agent);
    assert.match(made.error!.message, /My App does not offer page artifacts/);
    const listed = await app.call('Artifact', { action: 'list', scope: 'types' }, agent);
    assert.ok(!JSON.stringify(listed).includes('home page'), JSON.stringify(listed));
  });

  test('a template keeps only the bases it offers, the same at every way in', async () => {
    const prompts = (list: readonly { id: string }[] | undefined) => (list ?? []).map((t) => t.id);
    const listed = (await app.templates.entries('my-shop')).find((e) => e.slug === 'both')!;
    const found = (await app.templates.search('both')).entries.find((e) => e.slug === 'both')!;
    for (const entry of [listed, found]) assert.deepEqual([entry.base, prompts(entry.templates), entry.blocked], [['docs'], ['text', 'any'], undefined]);
    const before = await app.templates.form('both@my-shop');
    assert.deepEqual([before.view.bases, prompts(before.view.prompts)], [['docs'], ['text', 'any']]);
    const preview = await app.templates.preview('both@my-shop');
    assert.deepEqual(preview.template, { base: ['docs'], starter: ['starter/docs/doc.md'] });
    assert.ok(!/\bpage\b/i.test(preview.promptLine ?? ''), preview.promptLine);

    // What an agent is offered of one it may install by itself, by its name and in the catalog.
    const named = await app.call('Artifact', { action: 'quickstart', intent: 'poster' }, agent);
    const shown = (named.available as Array<{ entry: string; base: string[] }>).find((e) => e.entry === 'poster@my-kits')!;
    assert.deepEqual(shown.base, ['slides'], JSON.stringify(named));

    await app.templates.install('both@my-shop');
    const here = (await app.templates.installed()).find((t) => t.id === 'both')!;
    assert.deepEqual([here.enabled, here.base, prompts(here.templates)], [true, ['docs'], ['text', 'any']]);
    assert.deepEqual((await app.templates.form('both')).view.bases, ['docs']);
    const type = await app.call('Artifact', { action: 'quickstart', type: 'both' }, agent);
    assert.ok(!JSON.stringify(type).includes('Make a page.'), JSON.stringify(type));
    const no = await app.call('Artifact', { action: 'publish', type_url: 'open-artifacts://type/both', base: 'page', title: 'No' }, agent);
    assert.match(no.error!.message, /both makes docs artifacts, not page/);
    // Left out, it is the first one offered, not the first the manifest names; and its starter is still found.
    const made = await app.call('Artifact', { action: 'publish', type_url: 'open-artifacts://type/both', title: 'Yes' }, agent);
    assert.equal(made.error, undefined, JSON.stringify(made));
    const { artifacts } = (await app.call('Artifact', { action: 'list' }, agent)) as unknown as { artifacts: Array<{ title: string; type: string }> };
    assert.equal(artifacts.find((a) => a.title === 'Yes')!.type, 'docs');
  });

  test('its files are asked again: a lock that names other bases, and an update that changes them', async () => {
    const no = /makes page artifacts, which My App does not offer/;
    const lock = join(shop, 'marketplace.lock.json');
    const manifest = (id: string) => join(shop, 'types', id, 'artifact-type.json');
    const read = (id: string) => JSON.parse(readFileSync(manifest(id), 'utf8')) as Record<string, unknown>;
    writeFileSync(lock, JSON.stringify({ schema: 1, name: 'my-shop', entries: [{ ref: { source: './types/pager' }, slug: 'pager', uid: read('pager').uid, name: 'Kit pager', version: '1.0.0', description: 'Makes pager.', base: ['docs', 'page'], intents: ['pager'] }] }));
    try {
      const listed = (await app.templates.entries('my-shop', { refresh: true })).find((e) => e.slug === 'pager')!;
      assert.deepEqual([listed.base, listed.blocked], [['docs'], undefined], 'the lock is believed for the list');
      await assert.rejects(app.templates.preview('pager@my-shop'), no);
      await assert.rejects(app.templates.install('pager@my-shop'), no);
      assert.ok(!existsSync(join(files.installedTypes(), 'pager')));
    } finally {
      rmSync(lock);
      await app.templates.entries('my-shop', { refresh: true });
    }

    await app.templates.install('grows@my-shop');
    const first = read('grows');
    const next = (version: string, base: string[]): void => writeFileSync(manifest('grows'), JSON.stringify({ ...first, version, base }));
    const here = async () => {
      const { version, enabled, base } = (await app.templates.installed()).find((t) => t.id === 'grows')!;
      return [version, enabled, base];
    };
    // One base more is no reason to stop its updates, and nothing the person is told of.
    next('2.0.0', ['page', 'docs']);
    const preview = await app.templates.previewUpdate('grows');
    assert.deepEqual([preview.version, preview.template?.base, preview.changes?.base, preview.changes?.promptLine], ['2.0.0', ['docs'], undefined, undefined]);
    await app.templates.update('grows');
    assert.deepEqual(await here(), ['2.0.0', true, ['docs']]);
    next('3.0.0', ['page']);
    await assert.rejects(app.templates.previewUpdate('grows'), no);
    await assert.rejects(app.templates.update('grows'), no);
    assert.deepEqual(await here(), ['2.0.0', true, ['docs']], 'what is installed stays as it is');
  });

  test('an artifact made before stays in the library, and says why it does not open', async () => {
    const folder = join(workspace, 'old-page');
    write(folder, { '.artifact.json': JSON.stringify({ type: 'page' }), 'index.html': '<p>old</p>' });
    const adopted = await app.call('Artifact', { action: 'adopt', folder }, agent);
    assert.match(adopted.error!.message, /My App does not offer page artifacts/);
  });
});

describe('an agent that needs a template', () => {
  test('installs by itself from a marketplace the app lets it, and from no other', async () => {
    const made = await app.call('Artifact', { action: 'publish', type_url: 'open-artifacts://type/pitch@my-kits', title: 'Pitch' }, agent);
    assert.equal(made.error, undefined, JSON.stringify(made.error));
    assert.equal(asked.length, 0);
    assert.ok(existsSync(join(files.installedTypes(), 'pitch')));
  });

  test('else the app asks the person; on yes it is installed and the session is told', async () => {
    const wanted = { action: 'publish', type_url: 'open-artifacts://type/report@my-shop', title: 'Report' };
    // The project has a type of that uid and one of the next test's id. The app does not use them: they are not here.
    const own = join(workspace, '.agents', 'artifact-types');
    cpSync(join(shop, 'types', 'report'), join(own, 'mine'), { recursive: true });
    write(own, { 'report/artifact-type.json': JSON.stringify({ slug: 'report', uid: randomUUID(), name: 'Mine', base: 'docs' }) });
    const first = await app.call('Artifact', wanted, agent);
    assert.match(first.error!.message, /report@my-shop is not installed here\. My App is asking the person/);
    assert.ok(!/home page|terminal/.test(JSON.stringify(first.error)), JSON.stringify(first.error));
    await until(() => asked.length === 1);
    assert.deepEqual([asked[0]!.entry, asked[0]!.name, asked[0]!.official, asked[0]!.sessions], ['report@my-shop', 'Kit report', false, [agent]]);
    // Asked again (the agent tried once more): the same request, not a second one.
    await app.call('Artifact', wanted, agent);
    assert.equal((await app.templates.requests()).length, 1);
    wakes.length = 0;
    assert.deepEqual(await app.templates.answer(asked[0]!.id, 'install'), { state: 'installed', type: 'report' });
    const wake = await until(() => wakes[0]);
    assert.match(wake.text, /installed as the type report/);
    assert.deepEqual([wake.session, wake.source.reason, wake.source.task?.ok], ['chat-1', 'task', true]);
    assert.deepEqual(await app.templates.requests(), []);
    const made = await app.call('Artifact', wanted, agent);
    assert.equal(made.error, undefined, JSON.stringify(made.error));
  });

  test('a no is told once and not asked again at once', async () => {
    asked.length = 0;
    wakes.length = 0;
    answerWith = () => 'decline';
    const wanted = { action: 'publish', type_url: 'open-artifacts://type/later@my-shop', title: 'Later' };
    await app.call('Artifact', wanted, agent);
    const wake = await until(() => wakes[0]);
    assert.match(wake.text, /said no/);
    const again = await app.call('Artifact', wanted, agent);
    assert.match(again.error!.message, /later@my-shop/);
    assert.equal(asked.length, 1);
  });

  test('the person installing it in the app\'s own page is a yes too', async () => {
    asked.length = 0;
    wakes.length = 0;
    answerWith = () => undefined;
    await app.call('Artifact', { action: 'publish', type_url: 'open-artifacts://type/later@my-shop', title: 'Later' }, { session: 'chat-2', workspace });
    await until(() => asked.length === 1);
    await app.templates.install('later@my-shop');
    assert.deepEqual(await app.templates.requests(), []);
  });
});

describe('a start form in the app\'s own page', () => {
  test('its fields, what is missing, and the artifact with the person\'s request and files', async () => {
    const form = await app.templates.form('brief@my-shop');
    assert.equal(form.installed, true);
    assert.deepEqual(form.view.fields.map((f) => f.id), ['topic', 'notes']);
    await assert.rejects(app.templates.create({ template: 'brief', title: 'Empty' }), /topic \(needed\)/);
    const made = await app.templates.create({ template: 'brief', title: 'Tides', state: { values: { topic: 'Tides' }, files: { notes: [{ name: 'a.txt', size: 3, bytes: Buffer.from('sea') }] }, note: 'Short.' } });
    assert.match(made.request, /Topic: Tides/);
    assert.match(made.request, /Short\./);
    assert.match(made.prompt, /open-artifacts:\/\/artifact\//);
    const url = await app.viewUrl(made.url);
    assert.ok(url?.startsWith(daemon.origin), String(url));
    const adopted = await app.call('Artifact', { action: 'adopt', url: made.url }, agent);
    assert.equal(readFileSync(join(String(adopted.root), 'sources', 'a.txt'), 'utf8'), 'sea');
  });
});
