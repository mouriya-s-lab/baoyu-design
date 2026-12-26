import { TEST_HOME, tempDir } from './helpers.ts';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { dirname, join } from 'node:path';
import { after, afterEach, before, beforeEach, describe, test } from 'node:test';
import type { EmbeddingHost, OpenArtifactsSettings } from '@openartifactsai/protocol';
import { embeddingHost } from '../src/embedding-host.ts';
import { marketplaceBuild } from '../src/marketplace-build.ts';
import { fetchLimited, Marketplaces } from '../src/marketplaces.ts';
import { files } from '../src/paths.ts';
import { loadSettings } from '../src/settings.ts';
import { Statistics } from '../src/statistics.ts';
import { packType } from '../src/type-packages.ts';
import { TypeRegistry } from '../src/types.ts';

/**
 * `marketplaces.sameSourceOnly` of an app that carries Open Artifacts: whatever a marketplace lists, only its own origin
 * is asked, for its list, its pictures and its packages. Two servers of this computer stand for the marketplace and for
 * everywhere else (another repository on GitHub too); what counts is that the second hears nothing.
 */

/** A folder served at its paths; `moved` answers a path with a redirect. Remembers what it was asked. */
class Site {
  readonly root = tempDir('open-artifacts-one-source-');
  readonly asked: string[] = [];
  readonly moved = new Map<string, string>();
  private server!: Server;
  origin = '';

  async start(): Promise<void> {
    this.server = createServer((req, res) => {
      const path = decodeURIComponent(new URL(req.url!, 'http://x').pathname);
      this.asked.push(path);
      const to = this.moved.get(path);
      if (to) return void res.writeHead(302, { Location: to }).end();
      // GitHub's answers for the one repository there is: its commit, and the list of its files at it.
      if (path.startsWith('/api/repos/some/repo/commits/')) return void res.end(COMMIT);
      if (path === `/api/repos/some/repo/git/trees/${COMMIT}`) {
        const root = join(this.root, 'raw', 'some', 'repo', COMMIT);
        const tree = readdirSync(root, { recursive: true, encoding: 'utf8' }).map((p) => ({ path: p.replaceAll('\\', '/'), stat: statSync(join(root, p)) }));
        return void res.end(JSON.stringify({ tree: tree.map((f) => ({ path: f.path, type: f.stat.isFile() ? 'blob' : 'tree', mode: '100644', size: f.stat.size })) }));
      }
      const file = join(this.root, ...path.split('/').filter(Boolean));
      if (!existsSync(file) || !statSync(file).isFile()) return void res.writeHead(404).end();
      res.end(readFileSync(file));
    });
    // A connection kept by fetch between two tests stays good, however slow the computer is.
    this.server.keepAliveTimeout = 120_000;
    await new Promise<void>((done) => this.server.listen(0, '127.0.0.1', done));
    this.origin = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  close(): void {
    this.server.close();
  }
}

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64');
const COMMIT = 'a'.repeat(40);
const own = new Site();
const other = new Site();
const github = { api: process.env.OPEN_ARTIFACTS_GITHUB_API, raw: process.env.OPEN_ARTIFACTS_GITHUB_RAW };

function template(dir: string, slug: string): string {
  for (const [path, text] of Object.entries({
    'artifact-type.json': JSON.stringify({ slug, uid: randomUUID(), name: `Kit ${slug}`, description: `Makes ${slug}.`, version: '1.0.0', skill: 'SKILL.md', base: 'docs', starter: 'starter', intents: [slug], gallery: { preview: ['preview/card.png'] } }),
    'SKILL.md': `---\nname: ${slug}\ndescription: Makes ${slug}.\n---\n\n# ${slug}\n\nWrite it.\n`,
    'starter/doc.md': `# ${slug}\n`,
    'preview/card.png': PNG,
  })) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  return dir;
}

function setHost(marketplaces: EmbeddingHost['marketplaces'] | null): void {
  if (!marketplaces) rmSync(files.host(), { force: true });
  else writeFileSync(files.host(), JSON.stringify({ schema: 1, harness: 'my-app', title: 'My App', marketplaces }));
  embeddingHost({ fresh: true });
}

const settings = (): OpenArtifactsSettings => ({ ...loadSettings(), marketplaces: { shop: { source: { source: 'url', url: `${own.origin}/marketplace.json` } } } });
const shop = (): Marketplaces => new Marketplaces({ settings });
const forget = (): void => rmSync(files.marketplaces(), { recursive: true, force: true });
const why = async (work: Promise<unknown>): Promise<string> => work.then(() => 'done', (error: Error & { code?: string }) => `${error.code}: ${error.message}`);

before(async () => {
  await Promise.all([own.start(), other.start()]);
  process.env.OPEN_ARTIFACTS_GITHUB_API = `${other.origin}/api`;
  process.env.OPEN_ARTIFACTS_GITHUB_RAW = `${other.origin}/raw`;
  template(join(own.root, 'types', 'inside'), 'inside');
  // Another repository's folder, as GitHub's raw files answer it, and a package at an address.
  template(join(other.root, 'raw', 'some', 'repo', COMMIT, 'far'), 'far');
  const packed = join(other.root, 'packed.zip');
  const registry = new TypeRegistry(loadSettings);
  await packType(template(join(tempDir(), 'packed'), 'packed'), { settings: loadSettings(), registry, out: packed });
  registry.close();
  const sha256 = createHash('sha256').update(readFileSync(packed)).digest('hex');
  writeFileSync(join(own.root, 'marketplace.json'), JSON.stringify({ schema: 1, name: 'shop', entries: [{ source: './types/inside' }, { source: 'github:some/repo/far' }, { package: `${other.origin}/packed.zip`, sha256 }] }));
});
after(() => {
  own.close();
  other.close();
  for (const [name, value] of [['OPEN_ARTIFACTS_GITHUB_API', github.api], ['OPEN_ARTIFACTS_GITHUB_RAW', github.raw]] as const) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});
beforeEach(() => {
  forget();
  own.moved.clear();
  own.asked.length = other.asked.length = 0;
});
afterEach(() => setHost(null));

describe('a marketplace without a lock', () => {
  const slugs = async (): Promise<string[]> => (await shop().entries('shop', false)).entries.map((e) => e.slug);

  test('elsewhere its list is read from wherever its entries are; kept to one source, nothing else is asked', async () => {
    assert.ok((await slugs()).includes('far'));
    assert.ok(other.asked.length > 0, 'reading a list alone asks another site, which is what the app may rule out');
    forget();
    other.asked.length = 0;
    setHost({ sameSourceOnly: true });
    const read = await shop().entries('shop', false);
    assert.deepEqual(read.entries.map((e) => [e.slug, e.blocked]), [['inside', undefined]]);
    assert.equal(read.notes!.filter((n) => /not in the marketplace's own folder, so My App does not read it/.test(n)).length, 2, JSON.stringify(read.notes));
    assert.deepEqual(other.asked, []);
  });

  test('a list kept from before the app said so gives nothing of elsewhere', async () => {
    assert.ok((await slugs()).includes('far'));
    other.asked.length = 0;
    setHost({ sameSourceOnly: true });
    const far = (await shop().entries('shop', false)).entries.find((e) => e.slug === 'far')!;
    assert.match(far.blocked!, /My App takes from a marketplace only what is in its own folder/);
    assert.match(await why(shop().image('shop', 'far', 'preview/card.png')), /^unsupported: My App takes/);
    assert.match(await why(shop().entryPackage('far@shop')), /^unsupported: My App takes/);
    assert.deepEqual(other.asked, []);
  });
});

describe('a marketplace with a lock', () => {
  const lock = (): string => join(own.root, 'marketplace.lock.json');
  before(async () => {
    const registry = new TypeRegistry(loadSettings);
    await marketplaceBuild(own.root, { settings: loadSettings(), registry, check: false });
    registry.close();
  });
  after(() => rmSync(lock(), { force: true }));

  test('what is elsewhere is listed with the reason, and never fetched: no picture, no package, no quickstart', async () => {
    assert.ok(existsSync(lock()));
    setHost({ sameSourceOnly: true });
    const list = await shop().entries('shop', false);
    assert.equal(list.marketplace.error, null);
    const all = new Map(list.entries.map((e) => [e.slug, e.blocked ?? null]));
    assert.deepEqual([...all.keys()], ['inside', 'far', 'packed']);
    assert.equal(all.get('inside'), null);
    for (const slug of ['far', 'packed']) {
      assert.match(all.get(slug)!, new RegExp(`${slug} is kept somewhere else`));
      assert.match(await why(shop().image('shop', slug, 'preview/card.png')), /^unsupported: /);
      for (const fresh of [false, true]) assert.match(await why(shop().entryPackage(`${slug}@shop`, { fresh })), /^unsupported: /);
      assert.deepEqual(shop().available(slug, new Set()), []);
    }
    assert.equal((await shop().image('shop', 'inside', 'preview/card.png')).type, 'image/png');
    assert.equal((await shop().entryPackage('inside@shop')).verified, true);
    assert.deepEqual(other.asked, []);
  });

  test('its own files may move within its origin, and are not followed out of it', async () => {
    setHost({ sameSourceOnly: true });
    await shop().refresh('shop');
    writeFileSync(join(own.root, 'card.png'), PNG);
    writeFileSync(join(other.root, 'card.png'), PNG);
    own.moved.set('/types/inside/preview/card.png', `${other.origin}/card.png`);
    const said = /^unreachable: .* redirects to http:\/\/127\.0\.0\.1:\d+, which My App does not follow/;
    assert.match(await why(shop().image('shop', 'inside', 'preview/card.png')), said);
    assert.match(await why(shop().entryPackage('inside@shop')), said);
    own.moved.set('/marketplace.json', `${other.origin}/marketplace.json`);
    assert.match(await why(shop().refresh('shop')), said);
    // Out and back in again is out.
    other.moved.set('/back', `${own.origin}/card.png`);
    own.moved.set('/round', `${other.origin}/back`);
    assert.match(await why(fetchLimited(`${own.origin}/round`, { maxBytes: 1000 })), said);
    assert.deepEqual(other.asked, []);
    own.moved.set('/types/inside/preview/card.png', '/card.png');
    assert.equal((await shop().image('shop', 'inside', 'preview/card.png')).type, 'image/png');
  });
});

test('no entry reaches another origin through a path', async () => {
  const index = join(own.root, 'marketplace.json');
  const first = readFileSync(index, 'utf8');
  const host = new URL(other.origin).host;
  const paths = [`//${host}/x`, `.//${host}/x`, `/\\${host}/x`, `${other.origin}/x`, `types/../..//${host}/x`, `%2f%2f${host}/x`, 'GitHub:some/repo/far', ' github:some/repo/far'];
  writeFileSync(index, JSON.stringify({ schema: 1, name: 'shop', entries: paths.map((source) => ({ source })) }));
  try {
    setHost({ sameSourceOnly: true });
    assert.deepEqual((await shop().entries('shop', true)).entries, []);
    assert.deepEqual(other.asked, []);
  } finally {
    writeFileSync(index, first);
  }
});

test('the website is not asked for install counts', async () => {
  let asked = 0;
  const counts = new Statistics({
    settings: () => ({}),
    version: '1.0.0',
    log: () => undefined,
    env: () => ({ OPEN_ARTIFACTS_STATISTICS_ENDPOINT: other.origin }),
    fetcher: async () => {
      asked++;
      return new Response('{}');
    },
  });
  counts.told('home');
  setHost({ sameSourceOnly: true });
  assert.equal(await counts.installs(), null);
  assert.equal(asked, 0);
  setHost(null);
  await counts.installs();
  assert.equal(asked, 1);
  counts.close();
  rmSync(join(TEST_HOME, 'statistics'), { recursive: true, force: true });
});
