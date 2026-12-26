import { TEST_HOME, tempDir } from './helpers.ts';
import assert from 'node:assert/strict';
import { homedir } from 'node:os';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, test } from 'node:test';
import { isSharedHome } from '@openartifactsai/harness-kit/legacy';
import { OpenArtifactsError, type EmbeddingHost, type ReplicaStatus } from '@openartifactsai/protocol';
import { agentInstallMarketplaces, bringsCode, embeddingHost, isHostMarketplace } from '../src/embedding-host.ts';
import { personOnlyRefusal } from '../src/agent-session.ts';
import { InstallRequests, type InstallRequestsOptions } from '../src/install-requests.ts';
import { files, homeRootProblem } from '../src/paths.ts';
import { marketplaceNotice, oursOnly, personDecides, personStep, placeName } from '../src/person-step.ts';
import { localCopyNote, syncFix } from '../src/replica-text.ts';
import { loadSettings } from '../src/settings.ts';
import { starterFiles } from '../src/template-files.ts';
import { TypeRegistry } from '../src/types.ts';

/** The app that carries Open Artifacts in this home (`host.json`): folders, marketplaces, and what the registry offers. */

const folders = { OPEN_ARTIFACTS_USER_TYPES: process.env.OPEN_ARTIFACTS_USER_TYPES!, OPEN_ARTIFACTS_HOME_WORKSPACE: process.env.OPEN_ARTIFACTS_HOME_WORKSPACE! };
const installed = process.env.OPEN_ARTIFACTS_INSTALLED_TYPES!;

function setHost(more: Partial<EmbeddingHost> | string | null): void {
  if (more === null) rmSync(files.host(), { force: true });
  else writeFileSync(files.host(), typeof more === 'string' ? more : JSON.stringify({ schema: 1, harness: 'my-app', title: 'My App', ...more }));
  embeddingHost({ fresh: true });
}

function type(root: string, id: string, manifest: Record<string, unknown>, extra: Record<string, string> = {}): void {
  for (const [path, text] of Object.entries({ 'artifact-type.json': JSON.stringify({ name: id, ...manifest }), ...extra })) {
    mkdirSync(join(root, id, path, '..'), { recursive: true });
    writeFileSync(join(root, id, path), text);
  }
}

afterEach(() => {
  setHost(null);
  Object.assign(process.env, folders);
  rmSync(files.settings(), { force: true });
  for (const root of [installed, folders.OPEN_ARTIFACTS_USER_TYPES]) {
    rmSync(root, { recursive: true, force: true });
    mkdirSync(root, { recursive: true });
  }
});

describe('settings in the home of an app that carries Open Artifacts', () => {
  test('its own folders stand in for the shared ones, unless one was set', () => {
    delete process.env.OPEN_ARTIFACTS_USER_TYPES;
    delete process.env.OPEN_ARTIFACTS_HOME_WORKSPACE;
    setHost({});
    assert.equal(loadSettings().typeRoots.user, join(TEST_HOME, 'artifact-types'));
    assert.equal(loadSettings().homeWorkspace, join(TEST_HOME, 'workspace'));
    writeFileSync(files.settings(), JSON.stringify({ homeWorkspace: '/elsewhere' }));
    assert.equal(loadSettings().homeWorkspace, '/elsewhere');
  });

  test('artifacts may be in its workspace folder, and nowhere else in the home', () => {
    const inside = join(TEST_HOME, 'workspace', 'deck');
    assert.match(homeRootProblem(inside) ?? '', /inside the Open Artifacts folder/);
    setHost({});
    assert.equal(homeRootProblem(inside), null);
    for (const at of [TEST_HOME, join(TEST_HOME, 'workspace'), join(TEST_HOME, 'types'), join(TEST_HOME, 'workspace', '..', 'logs')]) assert.ok(homeRootProblem(at), at);
  });

  test('its marketplaces come first and are not the person’s; added ones follow, or are not read at all', () => {
    const own = tempDir('my-app-market-');
    const saved = { team: { source: { source: 'github', repo: 'team/templates' } }, 'my-app': { source: { source: 'github', repo: 'other/one' } } };
    writeFileSync(files.settings(), JSON.stringify({ marketplaces: saved }));
    const names = () => Object.keys(loadSettings().marketplaces ?? {});
    setHost({ marketplaces: { default: [{ name: 'my-app', source: own, agentInstall: true }, { name: 'open-artifacts' }] } });
    assert.deepEqual(names(), ['my-app', 'open-artifacts', 'team']);
    assert.deepEqual(loadSettings().marketplaces!['my-app']!.source, { source: 'directory', path: own });
    assert.deepEqual(agentInstallMarketplaces(), ['my-app']);
    assert.equal(isHostMarketplace('my-app'), true);
    assert.equal(isHostMarketplace('team'), false);
    setHost({ marketplaces: { default: [], userAdded: false } });
    assert.deepEqual(names(), []);
    assert.deepEqual(loadSettings().allowedMarketplaces, []);
    setHost(null);
    assert.deepEqual(agentInstallMarketplaces(), ['open-artifacts']);
  });

  test('a file that does not read stops everything on the home', () => {
    for (const [text, said] of [['{', /not valid JSON/], ['{"schema":1,"harness":"my-app","type":{}}', /type is not a known field/], [JSON.stringify({ schema: 1, harness: 'my-app', marketplaces: { default: [{ name: 'a', source: './here' }] } }), /absolute folder/]] as const) {
      assert.throws(() => setHost(text), (error: { code?: string; message: string }) => error.code === 'invalid_host' && said.test(error.message));
    }
  });

  test('the person’s own home is known by either of its names', () => {
    for (const home of ['~/.agents/open-artifacts', join(homedir(), '.agents', 'open-artifact')]) assert.equal(isSharedHome(home), true);
    assert.equal(isSharedHome(TEST_HOME), false);
  });
});

describe('what the registry offers', () => {
  const registry = () => new TypeRegistry(loadSettings);
  const find = (id: string) => registry().get(id)!;

  test('a built-in type left out is listed with the reason, and not enabled', () => {
    setHost({ types: { builtins: ['docs', 'design'] } });
    assert.equal(find('docs').enabled, true);
    assert.equal(find('page').enabled, false);
    assert.equal(find('page').blocked?.reason, 'My App does not offer page artifacts.');
  });

  test('a template keeps the bases offered, and still finds the starter its manifest names', () => {
    const templates = [{ id: 'web', prompt: 'A page.', base: 'page' }, { id: 'text', prompt: 'A text.', base: 'docs' }, { id: 'any', prompt: 'Any.' }];
    type(installed, 'brief', { base: ['page', 'docs'], templates }, { 'starter/docs/doc.md': '# Brief\n', 'starter/page/index.html': '<p>' });
    setHost({ types: { builtins: ['docs'] } });
    const brief = find('brief');
    assert.deepEqual([brief.enabled, brief.blocked, brief.base], [true, null, ['docs']]);
    assert.deepEqual(brief.templates.map((t) => t.id), ['text', 'any'], 'and no start prompt that makes another');
    assert.deepEqual(starterFiles(brief, 'docs').files, ['doc.md']);
    setHost({ types: { builtins: ['slides'] } });
    assert.deepEqual([find('brief').enabled, find('brief').blocked?.code, find('brief').base], [false, 'base', ['page', 'docs']]);
    setHost({ types: { builtins: ['docs', 'page'] } });
    assert.deepEqual([find('brief').base, find('brief').templates.length], [['page', 'docs'], 3]);
  });

  test('a type of the person’s own that is not offered does not hide the built-in one of its id', () => {
    type(folders.OPEN_ARTIFACTS_USER_TYPES, 'docs', {}, { 'index.html': '<p>mine</p>' });
    assert.equal(find('docs').scope, 'user');
    setHost({ types: { local: false } });
    assert.deepEqual([find('docs').scope, find('docs').enabled], ['builtin', true]);
    const all = registry().list(null, { includeShadowed: true }).filter((t) => t.id === 'docs');
    assert.deepEqual(all.map((t) => [t.scope, t.blocked?.code ?? null, t.shadowedBy]), [['user', 'local', 'builtin'], ['builtin', null, null]]);
  });

  test('templates only, and only those without code', () => {
    type(installed, 'widget', {}, { 'index.html': '<p>hi</p>' });
    type(installed, 'plain', { base: 'docs' }, { 'starter/doc.md': '# Plain\n' });
    type(installed, 'coded', { base: 'docs' }, { 'starter/doc.md': 'Hi <script>1</script>\n' });
    setHost({ types: { thirdParty: 'templates' } });
    assert.deepEqual(['widget', 'plain', 'coded'].map((id) => find(id).blocked?.code ?? null), ['custom-type', null, null]);
    setHost({ types: { thirdParty: 'scriptless' } });
    assert.deepEqual(['widget', 'plain', 'coded'].map((id) => find(id).blocked?.code ?? null), ['custom-type', null, 'scripts']);
  });
});

describe('where the person does something', () => {
  const said = (): string[] => [
    personStep('templates', 'install it', 'Install it from Templates on the home page.'),
    personDecides('Adding a marketplace is', 'marketplaces', 'use Templates on the home page'),
    placeName('settings', 'Settings → Sharing'),
    String(oursOnly('open-artifacts types install x')),
  ];

  test('ours without a host; with one, the place it names, or that it has none: never our page or a terminal', () => {
    assert.deepEqual(said(), ['Install it from Templates on the home page.', 'Adding a marketplace is for the person to decide: they use Templates on the home page.', 'Settings → Sharing', 'open-artifacts types install x']);
    setHost({ places: { templates: 'the Templates page of My App' } });
    assert.deepEqual(said(), ['The person can install it in the Templates page of My App.', 'Adding a marketplace is for the person to decide. My App has no place for the person to do it.', 'My App', 'null']);
  });

  test('a refusal to an agent names neither our settings nor a command', () => {
    const settings = loadSettings();
    const refusal = (): string => personOnlyRefusal('type-install', { harness: 'my-app', variable: 'MY_APP_SESSION' } as never, { settings, command: 'open-artifacts types install x' })!;
    assert.match(refusal(), /Settings → Access & limits/);
    setHost({ places: { templates: 'the Templates page of My App' } });
    assert.match(refusal(), /The person can do it in the Templates page of My App\./);
    assert.doesNotMatch(refusal(), /Settings →|terminal|home page|open-artifacts types/);
  });

  test('a copy signed out of its site names no command either', () => {
    const status: ReplicaStatus = {
      id: 'art_1', site: 'team', siteName: 'Team', url: 'https://team.example/a/art_1', mode: 'local', localRefusal: null, state: 'signed_out',
      changes: 0, incoming: false, syncedAt: null, conflicts: [], error: null, policy: 'auto',
    };
    const said = (): string => `${syncFix(status)} ${localCopyNote(status, 'team.example')}`;
    assert.equal(said().match(/open-artifacts site login team\./g)?.length, 2);
    setHost({ places: { sharing: 'Account > Sites' } });
    assert.match(said(), /^The person can sign in to Team again in Account > Sites\. Nothing here is lost/);
    assert.match(said(), /signed out of team\.example\. The person can sign in again in Account > Sites\.$/);
    assert.doesNotMatch(said(), /open-artifacts site/);
  });
  test('the note beside marketplaces names those an agent installs from', () => {
    assert.match(marketplaceNotice(), /official/i);
    setHost({ marketplaces: { default: [{ name: 'my-app', source: '/a', agentInstall: true }, { name: 'more', source: '/b' }] } });
    assert.match(marketplaceNotice(), /Templates of my-app install automatically/);
    assert.doesNotMatch(marketplaceNotice(), /official|more/);
    setHost({ marketplaces: { default: [] } });
    assert.match(marketplaceNotice(), /only when the person says so/);
  });
});

describe('install requests kept on disk', () => {
  const template = { entry: 'brief@my-app', name: 'Brief', summary: '', base: ['docs'], marketplace: 'my-app', official: false };
  const session = { harness: 'my-app', session: 'chat-1', workspace: '/w' };
  const requests = (more: Partial<InstallRequestsOptions> = {}) => {
    const told: string[] = [];
    const made = new InstallRequests({ send: () => true, takes: () => true, install: async () => 'brief', installed: () => null, known: () => true, tell: (_session, message) => told.push(message.text), log: () => undefined, ...more });
    return { made, told };
  };
  afterEach(() => rmSync(files.installRequests(), { force: true }));

  test('one whose marketplace the app has left out is not asked again', () => {
    requests().made.ask(template as never, session);
    assert.equal(requests().made.list().length, 1, 'kept over a restart');
    assert.deepEqual(requests({ known: () => false }).made.list(), []);
  });

  test('one its marketplace does not have any more ends, and the sessions hear why; any other failure waits', async () => {
    let code = 'unavailable';
    const { made, told } = requests({ install: async () => { throw new OpenArtifactsError(code, 'no'); } });
    const id = made.ask(template as never, session)!.request.id;
    assert.equal((await made.answer(id, 'install')).state, 'failed');
    assert.deepEqual([made.list().length, told.length], [1, 0]);
    code = 'not_found';
    assert.equal((await made.answer(id, 'install')).state, 'failed');
    assert.equal(made.list().length, 0);
    assert.match(told[0]!, /does not have this template any more/);
    // That was not the person's no: it may be asked for again.
    assert.equal(made.ask(template as never, session)!.declined, undefined);
  });
});

test('code is found where it hides, and an unknown file counts as code', () => {
  const at = (path: string, text = '', base = ['slides']) => bringsCode(base, [path], () => text);
  assert.equal(at('a.json', '{"text":"plain words"}'), false);
  assert.equal(at('photo.png'), false);
  assert.equal(at('a.json', String.raw`{"html":"\u003cscript\u003e1\u003c/script\u003e"}`), true);
  assert.equal(at('a.json', String.raw`{"html":"<img src=x\nonerror=go()>"}`), true);
  assert.equal(at('a.svg', '<svg onload="go()"/>'), true);
  assert.equal(at('run.mjs'), true);
  assert.equal(at('thing.bin'), true);
  assert.equal(at('a.md', '', ['page']), true);
  // As a browser reads markup, not as people write it.
  for (const markup of [
    '<svg/onload=go()>',
    '<img src="x"onerror=go()>',
    '<svg:script xmlns:svg="http://www.w3.org/2000/svg">go()</svg:script>',
    '<a href="javascript&colon;go()">',
    '<a href="java&#115;cript:go()">',
    '<a href="java&Tab;script:go()">',
    '<a href="java\nscript:go()">',
    '<!ENTITY s "&#60;script>go()&#60;/script>">',
    '<?xml-stylesheet type="text/xsl" href="a.xml"?>',
  ]) assert.equal(at('a.svg', markup), true, markup);
  assert.equal(at('a.json', String.raw`{"html":"<img src=x \u006fnerror=go()>"}`), true);
  assert.equal(at('a.json', '{ not json'), true);
  assert.equal(at('a.svg', Buffer.from('<script>', 'utf16le').toString('utf8')), true);
  assert.equal(at('a.md', 'Turn it on = off. R&amp;D &#8212; an online store, java and script.'), false);
});
