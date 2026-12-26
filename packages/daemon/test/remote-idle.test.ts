/**
 * What a published artifact costs its site while nobody changes it: nothing. The folder is compared here with what was
 * last synced; the site is asked when the folder differs, when the site says so, after its event stream was away, and
 * once in a while. And an edit made here in a store only the site's server writes (`doc/`, `sheet/`) while the site was
 * away is kept before the site's version replaces it.
 */

import { tempDir, until } from './helpers.ts';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, beforeEach, mock, test } from 'node:test';
import { DEFAULT_SETTINGS, type ArtifactRecord } from '@openartifactsai/protocol';
import { archiveEntries, writeZip } from '../../type-server/src/archive.ts';
import { Inbox } from '../src/inbox.ts';
import { LinkHub } from '../src/link.ts';
import { ArtifactStore, sessionKeyOf } from '../src/store.ts';
import type { WakeResult } from '../src/wake.ts';
import { FakeHost } from './fake-host.ts';

process.env.OPEN_ARTIFACTS_LINK_RETRY_MS = '40';
process.env.OPEN_ARTIFACTS_LINK_RESCAN_MS = '50';

const owner = { harness: 'dsh', session: 'idle-1', workspace: tempDir('open-artifacts-ws-') };
const inbox = new Inbox();
const store = new ArtifactStore();
let host: FakeHost;
let hub: LinkHub;
/** The artifacts whose manifest was asked for, in order. */
let manifests: string[] = [];

before(async () => {
  host = await new FakeHost().start();
  hub = new LinkHub({
    store,
    inbox,
    settings: () => DEFAULT_SETTINGS,
    wake: async (): Promise<WakeResult> => ({ via: 'inbox' }),
    archive: async (record) => {
      const chunks: Buffer[] = [];
      await writeZip(await archiveEntries(record.root), async (chunk) => void chunks.push(Buffer.from(chunk)));
      return Buffer.concat(chunks);
    },
    browse: null,
    log: () => undefined,
    version: '0.0.0-test',
  });
  await hub.signIn('dev', host.url);
  host.lastDevice()!.state = 'approved';
  await hub.signInResult('dev', 5000);
  await until(() => host.streamCount === 1, 5000);
  const client = hub.client('dev');
  const real = client.manifest.bind(client);
  mock.method(client, 'manifest', (id: string) => {
    manifests.push(id);
    return real(id);
  });
});

after(() => {
  mock.restoreAll();
  hub.close();
  host.close();
});

beforeEach(() => {
  delete process.env.OPEN_ARTIFACTS_LINK_SITE_CHECK_MS;
});

const asked = (id: string): number => manifests.filter((one) => one === id).length;
const pause = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));
const local = (record: ArtifactRecord, path: string): string | null => (existsSync(join(record.root, path)) ? readFileSync(join(record.root, path), 'utf8') : null);

/** Published with `files`, its watch settled (the catch-up passes after it starts are over). */
async function published(title: string, files: Record<string, string>): Promise<ArtifactRecord> {
  const root = join(tempDir('open-artifacts-idle-'), 'work');
  mkdirSync(root, { recursive: true });
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(root, path, '..'), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  const record = store.create({ type: 'card', title, root, owner });
  const next = await hub.publish(record, 'dev');
  await pause(1_800);
  return next;
}

test('an idle artifact is not asked about; a change here, a word from the site, and time each ask once', async () => {
  const record = await published('Idle', { 'a.txt': 'one' });
  let before = asked(record.id);
  await pause(600);
  assert.equal(asked(record.id), before, 'a dozen rescans of an unchanged folder ask the site nothing');

  // Touched, but the same: still nothing to ask.
  writeFileSync(join(record.root, 'a.txt'), 'one');
  await pause(500);
  assert.equal(asked(record.id), before, 'a file saved with the same bytes');

  writeFileSync(join(record.root, 'a.txt'), 'two');
  await until(() => host.text(record.id, 'a.txt') === 'two', 5000);
  before = asked(record.id);
  host.edit(record.id, 'a.txt', 'three');
  await until(() => local(record, 'a.txt') === 'three', 5000);
  await pause(300);
  assert.ok(asked(record.id) > before);

  // A change no event told of is found by the check that runs once in a while.
  before = asked(record.id);
  host.artifacts.get(record.id)!.files.set('a.txt', Buffer.from('four'));
  await pause(300);
  assert.equal(asked(record.id), before);
  process.env.OPEN_ARTIFACTS_LINK_SITE_CHECK_MS = '100';
  await until(() => local(record, 'a.txt') === 'four', 5000);
});

test('what changed on the site while the event stream was away is brought home when it is back', async () => {
  const record = await published('Away', { 'a.txt': 'one' });
  host.artifacts.get(record.id)!.files.set('a.txt', Buffer.from('changed, and no event left'));
  await pause(300);
  assert.equal(local(record, 'a.txt'), 'one');
  host.dropStreams();
  await until(() => local(record, 'a.txt') === 'changed, and no event left', 5000);
});

test('a doc edited here while its site was away is kept, and its owner is told, before the site’s version is back', async () => {
  const record = await published('Doc', { 'doc/doc.json': '{"name":"Doc"}', 'doc/tabs/t1.json': '{"rev":1}', 'doc/.sessions.json': '{}', 'doc/history/t1/index.json': '{}' });
  const key = sessionKeyOf(owner)!;
  inbox.take(key);
  host.setOffline(true);
  await until(() => !hub.reachable('dev'), 5000);
  // What a doc's page writes: the tab, and its server's own bookkeeping.
  writeFileSync(join(record.root, 'doc/tabs/t1.json'), '{"rev":2,"mine":true}');
  writeFileSync(join(record.root, 'doc/.sessions.json'), '{"s1":3}');
  writeFileSync(join(record.root, 'doc/history/t1/index.json'), '{"next":2}');
  await pause(200);
  host.setOffline(false);
  await until(() => local(record, 'doc/tabs/t1.json') === '{"rev":1}', 8000);
  assert.equal(local(record, '_agent/conflicts/doc/tabs/t1.json'), '{"rev":2,"mine":true}');
  assert.equal(existsSync(join(record.root, '_agent/conflicts/doc/.sessions.json')), false, 'bookkeeping is not an edit');
  assert.equal(existsSync(join(record.root, '_agent/conflicts/doc/history')), false);
  assert.equal(host.text(record.id, 'doc/tabs/t1.json'), '{"rev":1}', 'never pushed');
  const told = await until(() => inbox.peek(key).find((m) => m.artifactId === record.id && m.text.includes('doc/tabs/t1.json')), 5000);
  assert.match(told!.text, /not on the site/);
  // Said once, and the folder settles.
  await pause(400);
  assert.equal(inbox.peek(key).filter((m) => m.artifactId === record.id).length, 1);
});
