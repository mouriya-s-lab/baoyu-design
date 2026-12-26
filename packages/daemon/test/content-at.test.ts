/**
 * An artifact's `contentAt` (the Library's "last changed" and the thumbnail's version) follows its content files only:
 * the page-to-agent channel (`_agent/`), the uploads (`_blobs/`) and the version history (`history/`) are not content,
 * so opening or previewing an artifact does not make it newer.
 */

import { tempDir } from './helpers.ts';
import assert from 'node:assert/strict';
import { mkdirSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { files } from '../src/paths.ts';
import { readDaemon } from '../src/client.ts';
import { startDaemon, type Daemon } from '../src/daemon.ts';

let daemon: Daemon;
before(async () => {
  daemon = await startDaemon({ port: 0, quiet: true, shellDir: tempDir('open-artifacts-shell-'), homeDir: tempDir('open-artifacts-no-home-') });
});
after(() => daemon.close());

/** Writes `rel` under `root` with the given modification time. */
function write(root: string, rel: string, at: string): void {
  const full = join(root, rel);
  mkdirSync(join(full, '..'), { recursive: true });
  writeFileSync(full, 'x');
  const when = new Date(at);
  utimesSync(full, when, when);
}

/** The artifact's `contentAt`, read afresh (the daemon keeps a stamp for 5 s). */
function contentAt(id: string): string | null {
  daemon['contentStamps'].clear();
  return daemon.artifactView(daemon.store.require(id)).contentAt;
}

test('contentAt: _agent/, _blobs/ and history/ do not count, a content file does', () => {
  const root = tempDir('open-artifacts-content-at-');
  write(root, 'index.html', '2026-01-01T00:00:00.000Z');
  const made = daemon.store.create({ root, type: 'page', typeSource: 'builtin', owner: null, title: 'Stamps' });
  assert.equal(contentAt(made.id), '2026-01-01T00:00:00.000Z');

  write(root, '_agent/requests/one.json', '2026-02-01T00:00:00.000Z');
  assert.equal(contentAt(made.id), '2026-01-01T00:00:00.000Z', 'a file under _agent/ is not content');
  write(root, 'history/2026-03-01/index.html', '2026-03-01T00:00:00.000Z');
  assert.equal(contentAt(made.id), '2026-01-01T00:00:00.000Z', 'a file under history/ is not content');
  write(root, '_blobs/ab/abcdef', '2026-04-01T00:00:00.000Z');
  assert.equal(contentAt(made.id), '2026-01-01T00:00:00.000Z', 'a file under _blobs/ is not content');
  write(root, '.artifact.json', '2026-04-15T00:00:00.000Z');
  assert.equal(contentAt(made.id), '2026-01-01T00:00:00.000Z', 'a dot file is not content');

  write(root, 'assets/chart.json', '2026-05-01T00:00:00.000Z');
  assert.equal(contentAt(made.id), '2026-05-01T00:00:00.000Z', 'a content file in a folder counts');
  write(root, 'index.html', '2026-06-01T00:00:00.000Z');
  assert.equal(contentAt(made.id), '2026-06-01T00:00:00.000Z', 'the content file changed');
});

test('design thumbnails taken from the canvas are refreshed once without editing the artifact', async () => {
  const root = tempDir('open-artifacts-design-thumb-');
  const made = daemon.store.create({ root, type: 'design', typeSource: 'builtin', owner: null, title: 'Design' });
  const stamp = daemon.artifactView(made).updatedAt;
  mkdirSync(files.thumbnails(), { recursive: true });
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
  writeFileSync(join(files.thumbnails(), `${made.id}.jpg`), jpeg);
  writeFileSync(join(files.thumbnails(), `${made.id}.json`), JSON.stringify({ v: stamp }));
  assert.equal(daemon.artifactView(made).thumbnail, null);
  const state = (await readDaemon())!;
  const url = `/api/open-artifacts.artifacts.thumbnail?id=${made.id}&v=${encodeURIComponent(stamp)}`;
  const saved = await fetch(state.url + url, {
    method: 'POST', headers: { Authorization: `Bearer ${state.token}`, 'Content-Type': 'image/jpeg' }, body: jpeg,
  });
  assert.equal(saved.status, 200);
  assert.equal(daemon.artifactView(made).thumbnail, url);
});

test('thumbnail: artifactView exposes the thumbnail API URL and GET serves the saved JPEG', async () => {
  const root = tempDir('open-artifacts-thumb-');
  write(root, 'index.html', '2026-06-01T00:00:00.000Z');
  const made = daemon.store.create({ root, type: 'page', typeSource: 'builtin', owner: null, title: 'Thumb' });
  assert.equal(daemon.artifactView(made).thumbnail, null);

  const state = (await readDaemon())!;
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
  const stamp = '2026-06-01T00:00:00.000Z';
  const save = await fetch(
    `${state.url}/api/open-artifacts.artifacts.thumbnail?id=${encodeURIComponent(made.id)}&v=${encodeURIComponent(stamp)}`,
    {
      method: 'POST',
      headers: { Authorization: `Bearer ${state.token}`, 'Content-Type': 'image/jpeg' },
      body: jpeg,
    },
  );
  assert.equal(save.status, 200);
  const view = daemon.artifactView(made);
  assert.equal(
    view.thumbnail,
    `/api/open-artifacts.artifacts.thumbnail?id=${encodeURIComponent(made.id)}&v=${encodeURIComponent(stamp)}`,
  );

  const fetched = await fetch(`${state.url}${view.thumbnail}`);
  assert.equal(fetched.status, 200);
  assert.equal(fetched.headers.get('content-type'), 'image/jpeg');
  assert.deepEqual(Buffer.from(await fetched.arrayBuffer()), jpeg);
});

test('thumbnail pick: the chosen picture is served in place of the captured one until it is removed', async () => {
  const root = tempDir('open-artifacts-thumb-pick-');
  write(root, 'index.html', '2026-06-01T00:00:00.000Z');
  const made = daemon.store.create({ root, type: 'page', typeSource: 'builtin', owner: null, title: 'Pick' });
  const state = (await readDaemon())!;
  const api = (route: string) => `${state.url}/api/open-artifacts.${route}?id=${encodeURIComponent(made.id)}`;

  const captured = Buffer.from([0xff, 0xd8, 0x01, 0xff, 0xd9]);
  const stamp = '2026-06-01T00:00:00.000Z';
  await fetch(`${api('artifacts.thumbnail')}&v=${encodeURIComponent(stamp)}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${state.token}`, 'Content-Type': 'image/jpeg' },
    body: captured,
  });
  const auto = daemon.artifactView(made);
  assert.equal(auto.thumbnailPicked, undefined);

  const chosen = Buffer.from([0xff, 0xd8, 0x02, 0x02, 0xff, 0xd9]);
  const dataUrl = (bytes: Buffer, type = 'image/jpeg') => `data:${type};base64,${bytes.toString('base64')}`;
  const pickAs = (picture: string | null, headers: Record<string, string> = { Authorization: `Bearer ${state.token}` }) =>
    fetch(`${state.url}/api/open-artifacts.artifacts.thumbnail.pick`, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: made.id, picture }),
    });
  // The Shell sends it from the daemon's own origin, as JSON, without the token.
  const pick = await pickAs(dataUrl(chosen), { Origin: state.url });
  assert.equal(pick.status, 200);
  const picked = (await pick.json()) as { thumbnail: string; thumbnailPicked?: boolean };
  assert.equal(picked.thumbnailPicked, true);
  assert.notEqual(picked.thumbnail, auto.thumbnail, 'a new address, so the cached captured picture is not shown');
  assert.deepEqual(Buffer.from(await (await fetch(`${state.url}${picked.thumbnail}`)).arrayBuffer()), chosen);
  assert.deepEqual(Buffer.from(daemon['sharePreview'](made)!), chosen, 'a share carries the chosen picture');

  const again = (await (await pickAs(dataUrl(chosen))).json()) as { thumbnail: string };
  assert.notEqual(again.thumbnail, picked.thumbnail, 'choosing again gives a new address');

  assert.equal((await pickAs(dataUrl(Buffer.from([0x89, 0x50, 0x4e, 0x47]), 'image/png'))).status, 400, 'a PNG is refused');
  assert.equal((await pickAs(dataUrl(Buffer.from([0x89, 0x50, 0x4e, 0x47])))).status, 400, 'bytes that are not a JPEG are refused');
  assert.equal((await pickAs(dataUrl(chosen), { Origin: 'http://elsewhere.test' })).status, 403, 'another origin may not choose it');

  const removed = (await (await pickAs(null)).json()) as { thumbnail: string; thumbnailPicked?: boolean };
  assert.equal(removed.thumbnailPicked, undefined);
  assert.equal(removed.thumbnail, auto.thumbnail, 'back to the captured picture');
  assert.deepEqual(Buffer.from(await (await fetch(`${state.url}${removed.thumbnail}`)).arrayBuffer()), captured);
});

test('a duplicate has the thumbnails of its original: the captured one, as current as it was, and the chosen one', async () => {
  const parent = tempDir('open-artifacts-thumb-copy-');
  const root = join(parent, 'work');
  write(root, 'index.html', '2026-06-01T00:00:00.000Z');
  const made = daemon.store.create({ root, type: 'page', typeSource: 'builtin', owner: null, title: 'Cover' });
  const state = (await readDaemon())!;
  const call = (route: string, body: unknown) =>
    fetch(`${state.url}/api/open-artifacts.${route}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${state.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  type Copy = { id: string; contentAt: string; thumbnail: string | null; thumbnailPicked?: boolean };
  const duplicate = async () => {
    const answer = await call('artifacts.duplicate', { id: made.id });
    assert.equal(answer.status, 201);
    return (await answer.json()) as Copy;
  };
  const stampOf = (copy: Copy) => new URL(copy.thumbnail!, state.url).searchParams.get('v');
  const picture = async (copy: Copy) => Buffer.from(await (await fetch(`${state.url}${copy.thumbnail}`)).arrayBuffer());

  assert.equal((await duplicate()).thumbnail, null, 'none to take over');

  const captured = Buffer.from([0xff, 0xd8, 0x03, 0xff, 0xd9]);
  const stamp = '2026-06-01T00:00:00.000Z';
  const saved = await fetch(`${state.url}/api/open-artifacts.artifacts.thumbnail?id=${encodeURIComponent(made.id)}&v=${encodeURIComponent(stamp)}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${state.token}`, 'Content-Type': 'image/jpeg' },
    body: captured,
  });
  assert.equal(saved.status, 200);
  const copy = await duplicate();
  assert.deepEqual(await picture(copy), captured);
  assert.equal(stampOf(copy), copy.contentAt, 'current for the copy: no page takes it again');

  // The original changed after its picture was taken: the copy shows the same picture, to be taken again.
  write(root, 'index.html', '2026-06-02T00:00:00.000Z');
  daemon['contentStamps'].clear();
  const stale = await duplicate();
  assert.deepEqual(await picture(stale), captured);
  assert.notEqual(stampOf(stale), stale.contentAt);

  const chosen = Buffer.from([0xff, 0xd8, 0x04, 0x04, 0xff, 0xd9]);
  assert.equal((await call('artifacts.thumbnail.pick', { id: made.id, picture: `data:image/jpeg;base64,${chosen.toString('base64')}` })).status, 200);
  const picked = await duplicate();
  assert.equal(picked.thumbnailPicked, true);
  assert.deepEqual(await picture(picked), chosen);
  // The copy's picture is its own.
  await call('artifacts.thumbnail.pick', { id: picked.id, picture: null });
  assert.equal(daemon.artifactView(daemon.store.require(made.id)).thumbnailPicked, true);
});

test('thumbnail view: the view size is checked before any picture is taken', async () => {
  const root = tempDir('open-artifacts-thumb-view-');
  write(root, 'index.html', '2026-06-01T00:00:00.000Z');
  const made = daemon.store.create({ root, type: 'page', typeSource: 'builtin', owner: null, title: 'View' });
  const state = (await readDaemon())!;
  const answer = await fetch(`${state.url}/api/open-artifacts.artifacts.thumbnail.view`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${state.token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: made.id, width: 10, height: 10 }),
  });
  assert.equal(answer.status, 400);
  const got = await fetch(`${state.url}/api/open-artifacts.artifacts.thumbnail.view?id=${encodeURIComponent(made.id)}`);
  assert.equal(got.status, 405);
});
