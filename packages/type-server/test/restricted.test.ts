/**
 * An artifact made with a template the person did not write (the daemon's `restricted`): the type server asks the
 * daemon at each open and holds everything it serves of it to `restrictedEditorCsp`, the page, its files and its
 * uploads alike, until the person lifts the restriction. A browser's side of it: `e2e/template-boards.test.mjs`.
 */

import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { restrictedEditorCsp, SHELL_PARAMS } from '@openartifactsai/protocol';
import { createTypeServer, type TypeApiLike, type TypeServer } from '../src/index.ts';

describe('restricted artifacts (made with somebody else’s template)', () => {
  let dir: string;
  let server: TypeServer;
  let answer: () => { restricted?: { network: string[]; capabilities: string[] } | null } = () => ({});
  const daemon = {
    artifact: async () => answer(),
    wake: async () => ({ status: 'queued', via: 'inbox' }),
    presence: async () => ({ presence: 'none', canSend: false, canSendSession: false, busy: false, agentName: 'Agent' }),
    touch: async () => ({}),
  } as unknown as TypeApiLike;
  const restricted = { network: ['https://cdn.example.com'], capabilities: [] };
  const policy = async (page: string, path: string): Promise<string> => {
    const res = await fetch(new URL(path, page));
    assert.equal(res.status, 200, `${path}: ${await res.text()}`);
    return res.headers.get('content-security-policy') ?? '';
  };
  const EDITOR = `index.html?${SHELL_PARAMS.shell}=http://127.0.0.1:1`;

  before(async () => {
    dir = await mkdtemp(join(tmpdir(), 'open-artifacts-restricted-'));
    const assets = join(dir, 'assets');
    for (const type of ['design', 'design-system', 'whiteboard']) {
      await mkdir(join(assets, 'editors', type), { recursive: true });
      await writeFile(join(assets, 'editors', type, 'index.html'), `<!doctype html><title>${type}</title>`);
      await mkdir(join(dir, type, 'project'), { recursive: true });
      await writeFile(join(dir, type, 'project', 'worker.js'), '1');
      await writeFile(join(dir, type, 'project', 'inner.html'), '<p>');
    }
    const libraries = [{ name: 'react', version: '18.3.1' }, { name: 'react-dom', version: '18.3.1; img-src *' }, { name: 'other', version: '1.0.0' }];
    await writeFile(join(dir, 'design-system', 'project', 'design-system.json'), JSON.stringify({ v: 3, libraries }));
    for (const folder of ['shell/assets', 'editors/design/assets']) {
      await mkdir(join(assets, folder), { recursive: true });
      await writeFile(join(assets, folder, 'built.js'), '1');
    }
    await writeFile(join(assets, 'shell/index.html'), '<script>window.boot = /*__OPEN_ARTIFACTS_BOOT__*/null;</script>');
    await writeFile(join(assets, 'support.js'), '/* runtime */');
    server = createTypeServer({ assetsDir: assets, secret: 'test-secret', idleMs: 0, downloadsDir: join(dir, 'downloads'), daemon });
    await server.listen();
  });

  after(async () => {
    await server.stop();
    await rm(dir, { recursive: true, force: true });
  });

  const open = (type: 'design' | 'design-system' | 'whiteboard', id = `art_${type.replace('-', '')}`) => server.open({ id, root: join(dir, type), type, title: type });

  it('the page, the Shell around it and every file carry the policy, beside one of their own', async () => {
    answer = () => ({ restricted });
    const { url } = await open('design');
    const held = restrictedEditorCsp(restricted.network);
    assert.match(held, /connect-src [^;]*https:\/\/cdn\.example\.com/);
    for (const path of ['index.html', EDITOR, 'project/worker.js', 'project/inner.html', '_api/session']) assert.ok((await policy(url, path)).endsWith(held), path);
    assert.match(await policy(url, EDITOR), /^object-src 'none', sandbox /, 'two policies: a browser goes by both');
    assert.match(await policy(url, 'project/inner.html'), /^sandbox allow-scripts allow-popups, /);
  });

  it('nothing on the server’s own addresses is a page to frame for its window', async () => {
    answer = () => ({ restricted });
    const { url } = await open('design');
    const at = async (path: string): Promise<[number, string | null]> => {
      const res = await fetch(new URL(path, url));
      await res.arrayBuffer();
      return [res.status, res.headers.get('content-security-policy')];
    };
    const none = "default-src 'none'; sandbox";
    assert.deepEqual(await at('/'), [200, none]);
    for (const path of ['/favicon.ico', '/none/none', '/design/none/project/x', '/_blob/none', '/_open-artifacts/editors/design/assets/none.js']) assert.deepEqual(await at(path), [404, none], path);
    const [status, policy] = await at('/__open-artifacts/none');
    assert.ok(status >= 400 && policy?.includes(none), `${status} ${policy}`);
    // A worker's script goes by its own policy, so a built file is refused a frame and nothing else.
    assert.deepEqual(await at('/_open-artifacts/editors/design/assets/built.js'), [200, "frame-ancestors 'none'"]);
    assert.deepEqual(await at('/_open-artifacts/shell/assets/built.js'), [200, "frame-ancestors 'none'"]);
  });

  it('no file of it registers as a service worker, which would answer with pages of its own', async () => {
    const register = async (url: string): Promise<number> => (await fetch(new URL('project/worker.js', url), { headers: { 'service-worker': 'script' } })).status;
    answer = () => ({ restricted });
    assert.equal(await register((await open('design', 'art_worker')).url), 403);
    answer = () => ({ restricted: null });
    assert.equal(await register((await open('design', 'art_worker')).url), 200);
  });

  it('a design system’s page may load the React its previews name, at an exact version', async () => {
    answer = () => ({ restricted });
    const { url } = await open('design-system');
    const script = /script-src ([^;]*)/.exec(await policy(url, EDITOR))?.[1] ?? '';
    assert.deepEqual(script.split(' ').filter((source) => source.includes('jsdelivr')), ['https://cdn.jsdelivr.net/npm/react@18.3.1/umd/react.production.min.js']);
  });

  it('lifted, it serves as before; and a type without such scripts is never held', async () => {
    answer = () => ({ restricted });
    const { url } = await open('design');
    answer = () => ({ restricted: null });
    await open('design');
    assert.equal(await policy(url, EDITOR), "object-src 'none'");
    answer = () => ({ restricted });
    assert.equal(await policy((await open('whiteboard')).url, EDITOR), "object-src 'none'");
  });

  it('held until the daemon has answered once; kept as it was when a later call fails', async () => {
    const fails = () => { throw Object.assign(new Error('busy'), { code: 'unavailable' }); };
    answer = fails;
    const { url } = await open('design', 'art_unknown');
    assert.match(await policy(url, EDITOR), /sandbox allow-scripts/);
    answer = () => ({});
    await open('design', 'art_unknown');
    answer = fails;
    await open('design', 'art_unknown');
    assert.equal(await policy(url, EDITOR), "object-src 'none'");
    // Opened by the CLI, with no record at the daemon: the person's own folder.
    answer = () => { throw Object.assign(new Error('none'), { code: 'not_found' }); };
    assert.equal(await policy((await open('design', 'art_nobody')).url, EDITOR), "object-src 'none'");
  });
});
