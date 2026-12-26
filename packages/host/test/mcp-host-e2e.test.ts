/**
 * Remote MCP end to end on a real Node host (`startHost`, with the embedded type server and the installed
 * `artifact-types`): the OAuth code flow over HTTP with a configured client, then a generic MCP client
 * (`HttpMcpClient`, the type server's connector client) creating a whiteboard, writing and reading its files, reading
 * its comments through the type server's reserved action, and hearing a page's wake once.
 *
 * The editors are fakes (as in the Link end-to-end test).
 */

import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { HttpMcpClient } from '@openartifactsai/type-server';
import { History } from '../../type-server/src/history.ts';
import { parseConfig } from '../src/core/config.ts';
import { parseMcpConfig } from '../src/core/mcp/config.ts';
import { startHost, type RunningHost } from '../src/node/host.ts';

const REDIRECT = 'http://127.0.0.1:9/callback';

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const port = (server.address() as { port: number }).port;
  await new Promise<void>((done) => server.close(() => done()));
  return port;
}

const textOf = (result: { content: unknown[] }): Record<string, unknown> => JSON.parse((result.content[0] as { text: string }).text) as Record<string, unknown>;

describe('remote MCP on a Node host, end to end', () => {
  let dir: string;
  let host: RunningHost;
  let app: string;
  let cookie: string;
  let ownerId: string;
  let access: string;
  let client: HttpMcpClient;

  before(async () => {
    dir = await mkdtemp(join(tmpdir(), 'open-artifacts-host-mcp-e2e-'));
    const assets = join(dir, 'assets');
    for (const type of ['whiteboard']) {
      await mkdir(join(assets, 'editors', type), { recursive: true });
      await writeFile(join(assets, 'editors', type, 'index.html'), '<!doctype html><html><head></head><body></body></html>');
    }
    await mkdir(join(assets, 'shell'), { recursive: true });
    await writeFile(join(assets, 'shell', 'index.html'), '<!doctype html><script>window.boot=/*__OPEN_ARTIFACTS_BOOT__*/null;</script>');
    await writeFile(join(assets, 'support.js'), '/* runtime */');
    const uiDir = join(dir, 'ui');
    await mkdir(join(uiDir, 'shell'), { recursive: true });
    await mkdir(join(uiDir, 'home'), { recursive: true });
    const port = await freePort();
    // The app answers only on its own host: the origin is the address the test's requests use.
    app = `http://127.0.0.1:${port}`;
    const config = parseConfig({ OA_APP_ORIGIN: app, OA_CONTENT_ORIGIN: `http://{id}.content.localhost:${port}`, OA_SIGNING_KEYS: 'e'.repeat(40), OA_OWNER_KEY: 'owner-key-for-the-mcp-e2e-0123456789' });
    host = await startHost({
      config,
      env: { dataDir: join(dir, 'data'), port, bind: '127.0.0.1', assetsDir: assets },
      uiDir,
      log: () => undefined,
      mcp: { config: parseMcpConfig({ OA_OAUTH_CLIENTS: JSON.stringify([{ client_id: 'e2e', client_name: 'E2E client', redirect_uris: [REDIRECT] }]) }, config) },
    });
    const ada = await host.catalog.createUser({ name: 'Ada', email: 'ada@example.com', emailVerified: true });
    ownerId = ada.id;
    cookie = `oa_session=${(await host.catalog.createSession({ userId: ada.id, ttlMs: 3600_000 })).token}`;
  });

  after(async () => {
    await client?.close();
    await host?.stop();
    await rm(dir, { recursive: true, force: true });
  });

  it('discovers OAuth from the 401 and gets a token through the consent page', async () => {
    const refused = await fetch(`${app}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }) });
    assert.equal(refused.status, 401);
    const metadataUrl = /resource_metadata="([^"]+)"/.exec(refused.headers.get('www-authenticate') ?? '')![1]!;
    const resource = (await (await fetch(metadataUrl.replace('localhost', '127.0.0.1'))).json()) as { authorization_servers: string[]; resource: string };
    const server = (await (await fetch(`${resource.authorization_servers[0]!.replace('localhost', '127.0.0.1')}/.well-known/oauth-authorization-server`)).json()) as { authorization_endpoint: string; token_endpoint: string };

    const verifier = randomBytes(32).toString('base64url');
    const challenge = createHash('sha256').update(verifier).digest('base64url');
    const params = { response_type: 'code', client_id: 'e2e', redirect_uri: REDIRECT, code_challenge: challenge, code_challenge_method: 'S256', state: 's1', resource: resource.resource };
    const local = (url: string): string => url.replace('localhost', '127.0.0.1');
    const page = await fetch(`${local(server.authorization_endpoint)}?${new URLSearchParams(params)}`, { headers: { cookie }, redirect: 'manual' });
    assert.equal(page.status, 200);
    assert.match(await page.text(), /E2E client/);
    const origin = resource.authorization_servers[0]!;
    const approved = await fetch(local(server.authorization_endpoint), {
      method: 'POST',
      headers: { cookie, origin, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ ...params, decision: 'approve' }),
      redirect: 'manual',
    });
    const location = new URL(approved.headers.get('location')!);
    assert.equal(location.searchParams.get('state'), 's1');
    const token = await fetch(local(server.token_endpoint), {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'authorization_code', code: location.searchParams.get('code')!, client_id: 'e2e', redirect_uri: REDIRECT, code_verifier: verifier }),
    });
    assert.equal(token.status, 200);
    access = ((await token.json()) as { access_token: string }).access_token;
    client = new HttpMcpClient('open-artifacts', { url: `${app}/mcp`, headers: { authorization: `Bearer ${access}` } });
  });

  it('lists the tools and the installed types', async () => {
    const tools = (await client.listTools()).map((t) => t.name).sort();
    assert.deepEqual(tools, ['Artifact', 'ArtifactComments', 'ArtifactData', 'ShowArtifact']);
    const types = textOf(await client.callTool('Artifact', { action: 'list', scope: 'types' }));
    const ids = (types.types as Array<{ id: string }>).map((t) => t.id);
    assert.ok(ids.includes('whiteboard'), ids.join(','));
    assert.ok(ids.includes('docs'));
  });

  it('creates a whiteboard, writes and reads its files, reads its comments, and hears a wake once', async () => {
    const created = textOf(await client.callTool('Artifact', { action: 'publish', type_url: 'open-artifacts://type/whiteboard', title: 'Retro' }));
    assert.ok(!created.error, JSON.stringify(created));
    const url = String(created.url);
    const id = url.replace('open-artifacts://artifact/', '');
    assert.match(String(created.instructions), /whiteboard/i);
    const row = await host.catalog.getArtifact(id);
    assert.equal(row?.ownerUser, ownerId);
    const marker = JSON.parse(await readFile(join(host.rooms.rootOf(id), '.artifact.json'), 'utf8')) as { type: string; id: string };
    assert.deepEqual([marker.type, marker.id], ['whiteboard', id]);

    const summary = textOf(await client.callTool('Artifact', { action: 'read', url }));
    const files = (summary.files as Array<{ path: string; sha256: string }>).map((f) => f.path);
    assert.ok(files.some((p) => p.startsWith('db/board/')), files.join(','));
    assert.ok((summary.actions as Array<{ name: string }>).some((a) => a.name === 'check'));

    const notes = 'Went well: shipping.';
    const before = (await host.catalog.getArtifact(id))!.change!;
    const written = textOf(await client.callTool('Artifact', { action: 'publish', url, files: { 'notes.md': notes } }));
    assert.ok(!written.error, JSON.stringify(written));
    const read = textOf(await client.callTool('Artifact', { action: 'read', url, path: 'notes.md' }));
    assert.equal(read.content, notes);
    const stale = textOf(await client.callTool('Artifact', { action: 'publish', url, files: { 'notes.md': 'x' }, if_match: { 'notes.md': '0'.repeat(64) } }));
    assert.equal((stale.error as { code: string }).code, 'conflict');
    // A computer that syncs from time to time finds it by the number the write gave.
    assert.ok((await host.catalog.getArtifact(id))!.change! > before);

    const comments = textOf(await client.callTool('ArtifactComments', { action: 'read', url }));
    assert.ok(!comments.error, JSON.stringify(comments));
    assert.ok(Array.isArray(comments.threads));

    await host.rooms.typeApi.wake(id, { requests: [{ id: 'req-1', text: 'Group the sticky notes by theme' }] });
    const woke = await client.callTool('Artifact', { action: 'read', url });
    const messages = woke.content.slice(1).map((c) => ('text' in c ? c.text : ''));
    assert.equal(messages.length, 1);
    assert.match(messages[0]!, /Group the sticky notes by theme/);
    const again = await client.callTool('Artifact', { action: 'read', url });
    assert.equal(again.content.length, 1);
    assert.ok(!(await host.catalog.listOutbox(ownerId)).some((r) => r.kind === 'wake'), 'the Link would not get it again');
  });

  // With no page open, an MCP publish never became a version, the history had no MCP action, and read ignored `at`
  // and answered the files as they are now (#190).
  it('keeps each MCP publish as a version, lists the versions and reads a file as a version left it', async () => {
    const created = textOf(await client.callTool('Artifact', { action: 'publish', type_url: 'open-artifacts://type/design', title: 'Approval' }));
    assert.ok(!created.error, JSON.stringify(created));
    const url = String(created.url);
    const root = host.rooms.rootOf(url.replace('open-artifacts://artifact/', ''));
    const approved = '<!doctype html><p>The approved board</p>\n';
    const later = '<!doctype html><p>Edited after the approval</p>\n';
    const sha = (text: string): string => createHash('sha256').update(text).digest('hex');

    assert.ok(!textOf(await client.callTool('Artifact', { action: 'publish', url, files: { 'project/Board.html': approved } })).error);
    const first = textOf(await client.callTool('Artifact', { action: 'history', url }));
    assert.ok(!first.error, JSON.stringify(first));
    const firstVersions = first.versions as Array<{ n: number; author: { kind: string; name: string }; files: Array<{ path: string; op: string }>; open?: boolean; current?: boolean }>;
    const published = firstVersions[0]!;
    assert.equal(published.author.kind, 'agent');
    assert.equal(published.author.name, 'E2E client');
    assert.deepEqual(published.files, [{ path: 'project/Board.html', op: 'added' }]);
    assert.equal(published.current, true);
    assert.equal(published.open, true, 'the newest version may still take its author\'s next writes');
    assert.equal(firstVersions.at(-1)!.author.kind, 'system', 'the files as created come first, as the original');

    // A person approves it (a note on a version closes it), then the agent writes again.
    new History(root).setNote(published.n, 'Approved');
    assert.ok(!textOf(await client.callTool('Artifact', { action: 'publish', url, files: { 'project/Board.html': later } })).error);
    const listed = textOf(await client.callTool('Artifact', { action: 'history', url }));
    const versions = listed.versions as Array<{ n: number; note?: string; open?: boolean }>;
    assert.ok(versions[0]!.n > published.n, JSON.stringify(versions));
    assert.equal(versions.find((v) => v.n === published.n)?.note, 'Approved');
    assert.equal(versions.find((v) => v.n === published.n)?.open, undefined);

    const atApproval = textOf(await client.callTool('Artifact', { action: 'read', url, path: 'project/Board.html', at: published.n }));
    assert.ok(!atApproval.error, JSON.stringify(atApproval));
    assert.equal(atApproval.content, approved);
    assert.equal(atApproval.sha256, sha(approved));
    assert.equal(atApproval.at, published.n);
    const now = textOf(await client.callTool('Artifact', { action: 'read', url, path: 'project/Board.html' }));
    assert.equal(now.content, later);

    const several = textOf(await client.callTool('Artifact', { action: 'read', url, paths: ['project/Board.html', 'project/Gone.html'], at: published.n }));
    const files = several.files as Array<{ path: string; sha256: string | null; content?: string }>;
    assert.equal(files[0]!.content, approved);
    assert.equal(files[1]!.sha256, null);

    const listing = textOf(await client.callTool('Artifact', { action: 'read', url, at: published.n }));
    assert.ok((listing.files as Array<{ path: string; sha256: string }>).some((f) => f.path === 'project/Board.html' && f.sha256 === sha(approved)), JSON.stringify(listing));

    const missing = textOf(await client.callTool('Artifact', { action: 'read', url, path: 'project/Board.html', at: 999 }));
    assert.equal((missing.error as { code: string }).code, 'not_found');
    const bad = textOf(await client.callTool('Artifact', { action: 'read', url, path: 'project/Board.html', at: 'latest' }));
    assert.equal((bad.error as { code: string }).code, 'invalid_argument');
  });

  // A snapshot showed the page as it is now: edits made after an approval showed in the pictures of it (#191).
  it('serves a snapshot address of a version as that version left the files, and the live page as it is', async () => {
    const created = textOf(await client.callTool('Artifact', { action: 'publish', type_url: 'open-artifacts://type/design', title: 'Approved boards' }));
    const url = String(created.url);
    const root = host.rooms.rootOf(url.replace('open-artifacts://artifact/', ''));
    const approved = '<!doctype html><p>Approved</p>\n';
    const later = '<!doctype html><p>Changed after the approval</p>\n';
    const sha = (text: string): string => createHash('sha256').update(text).digest('hex');
    assert.ok(!textOf(await client.callTool('Artifact', { action: 'publish', url, files: { 'project/Board.html': approved } })).error);
    const n = (textOf(await client.callTool('Artifact', { action: 'history', url })).versions as Array<{ n: number }>)[0]!.n;
    new History(root).setNote(n, 'Approved');
    assert.ok(!textOf(await client.callTool('Artifact', { action: 'publish', url, files: { 'project/Board.html': later, 'project/Extra.html': later } })).error);

    /** A page's file listing, asked on its content host. */
    const listing = (page: string): Promise<{ status: number; files: Record<string, { sha256: string }> }> =>
      new Promise((done, fail) => {
        const target = new URL('_api/files', page);
        const req = request({ host: '127.0.0.1', port: Number(new URL(app).port), path: target.pathname, headers: { host: target.host } }, (res) => {
          let body = '';
          res.on('data', (chunk) => (body += chunk));
          res.on('end', () => done({ status: res.statusCode ?? 0, files: res.statusCode === 200 ? (JSON.parse(body) as { files: Record<string, { sha256: string }> }).files : {} }));
        });
        req.on('error', fail);
        req.end();
      });

    const then = textOf(await client.callTool('Artifact', { action: 'call', url, name: 'snapshot', args: { at: n } }));
    assert.ok(!then.error, JSON.stringify(then));
    assert.equal(then.version, n);
    const atApproval = await listing(String(then.page_url));
    assert.equal(atApproval.status, 200);
    assert.equal(atApproval.files['project/Board.html']?.sha256, sha(approved));
    assert.equal(atApproval.files['project/Extra.html'], undefined, 'a file added later is not there');
    // The live artifact is untouched by the copy: a snapshot now shows the later files, and so does the folder.
    const now = textOf(await client.callTool('Artifact', { action: 'call', url, name: 'snapshot' }));
    const current = await listing(String(now.page_url));
    assert.equal(current.files['project/Board.html']?.sha256, sha(later));
    assert.ok(current.files['project/Extra.html']);
    assert.equal(await readFile(join(root, 'project', 'Board.html'), 'utf8'), later);
    // The version's address again, after the live page: still the version (the same copy).
    assert.equal((await listing(String(then.page_url))).files['project/Board.html']?.sha256, sha(approved));
    const gone = textOf(await client.callTool('Artifact', { action: 'call', url, name: 'snapshot', args: { at: 9999 } }));
    assert.equal((gone.error as { code: string }).code, 'not_found');
  });

  it('says a doc keeps its versions its own way', async () => {
    const created = textOf(await client.callTool('Artifact', { action: 'publish', type_url: 'open-artifacts://type/docs', title: 'Notes' }));
    const url = String(created.url);
    const listed = textOf(await client.callTool('Artifact', { action: 'history', url }));
    assert.equal((listed.error as { code: string }).code, 'unsupported');
    assert.match(String((listed.error as { fix?: string }).fix), /kind: "history"/);
    const read = textOf(await client.callTool('Artifact', { action: 'read', url, at: 1 }));
    assert.equal((read.error as { code: string }).code, 'unsupported');
    const snapshot = textOf(await client.callTool('Artifact', { action: 'call', url, name: 'snapshot', args: { at: 1 } }));
    assert.equal((snapshot.error as { code: string }).code, 'unsupported');
    assert.match(String((snapshot.error as { fix?: string }).fix), /kind: "history"/);
  });
});
