// End-to-end test that the site hub (one Durable Object a site) hibernates while people stay connected, on the product
// Worker under `wrangler dev` with `OA_DEBUG_STATS=1`: the hub's own counters, and which instance of the object they
// come from (`hub.instance`), are read from `/__open-artifacts/stats`. Another instance after a quiet minute means the
// platform let the object go; the same one means something kept it in memory, which is billed for every second.
//
// (a) A real daemon, linked by an admin's token, and nothing else, for 60 s: the hub hibernates, the computer is still
//     online in the instance that comes after, and a request sent then reaches the session, once.
// (b) The same with the artifact's page and the library open in Chrome, whose events come over a socket too: after
//     the quiet minute a new title shows in both.
//
// (b) needs Chrome. Skipped (with the reason) when deploy/cloudflare has no node_modules, or before `npm run build`.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import { buildWorkers, d1, freePort, sqlValue, startWrangler, tokenHash, wranglerMissing } from './lib/cloudflare.mjs';
import { findChrome, launch } from './lib/browser.mjs';
import { until } from './lib/http.mjs';
import { browserOff, removeTmp, repoRoot, tmpDir } from './lib/target.mjs';

const T = { timeout: 300000 };
const CLI = path.join(repoRoot, 'packages', 'daemon', 'src', 'bin', 'open-artifacts.ts');
/** How long everyone stays connected with nothing happening, ms (the platform hibernates an object after about 10 s). */
const QUIET_MS = 30_000;
const sleep = ms => new Promise(r => setTimeout(r, ms));

function skip() {
  const missing = wranglerMissing();
  if (missing) return missing;
  const absent = ['dist/daemon/shell/index.html', 'dist/daemon/home/index.html', 'dist/server/support.js'].filter(f => !fs.existsSync(path.join(repoRoot, f)));
  return absent.length ? `the host's pages are not built (npm run build): no ${absent.join(', ')}` : false;
}

describe('cloudflare: the site hub hibernates with people connected', { skip: skip() }, () => {
  const s = {};
  const hub = async () => (await (await fetch(`${s.app}/__open-artifacts/stats`)).json()).hub;
  const as = (route, init = {}) => fetch(`${s.app}${route}`, { ...init, headers: { cookie: `oa_session=${s.user.token}`, origin: s.app, ...(init.body ? { 'content-type': 'application/json' } : {}), ...(init.headers ?? {}) } });

  before(async () => {
    buildWorkers();
    const port = await freePort();
    s.app = `http://localhost:${port}`;
    s.state = tmpDir('cloudflare-hub');
    s.server = await startWrangler({
      port,
      state: s.state,
      vars: { OA_APP_ORIGIN: s.app, OA_CONTENT_ORIGIN: `http://{id}.content.localhost:${port}`, OA_SIGNING_KEYS: randomBytes(32).toString('hex'), OA_OWNER_KEY: `owner-${randomBytes(12).toString('hex')}`, OA_DEBUG_STATS: '1' },
      ready: async origin => (await fetch(`${origin}/__open-artifacts/health`)).status === 200,
    });
    s.user = { id: `usr_e2e${randomBytes(6).toString('hex')}`, token: randomBytes(32).toString('base64url') };
    const now = new Date().toISOString();
    const later = new Date(Date.now() + 86400_000).toISOString();
    d1(s.state, `INSERT INTO users (id, name, email, email_verified, site_role, created_at) VALUES (${[s.user.id, 'Hu', 'hu@example.com', 1, 'admin', now].map(sqlValue).join(', ')}); INSERT INTO sessions (id_hash, user_id, created_at, seen_at, expires_at) VALUES (${[tokenHash(s.user.token), s.user.id, now, now, later].map(sqlValue).join(', ')});`);
    const minted = await (await as('/api/open-artifacts.admin.link-tokens', { method: 'POST', body: JSON.stringify({ user: 'hu@example.com', label: 'laptop' }) })).json();
    assert.ok(minted.token, JSON.stringify(minted));
    s.agent = await daemon({ OPEN_ARTIFACTS_REMOTE: s.app, OPEN_ARTIFACTS_REMOTE_TOKEN: minted.token, OPEN_ARTIFACTS_PUBLISH: 'auto' });
    const made = await s.agent.tool('Artifact', { action: 'publish', type_url: 'open-artifacts://type/whiteboard', title: 'Board' });
    s.board = /art_[0-9a-z]+/.exec(made.url)[0];
    assert.ok(await until(() => d1(s.state, 'SELECT id FROM artifacts').length === 1, 60000, 1000), `the board was not published\n${s.agent.log().slice(-1500)}`);
    // Its first live artifact: the computer connects.
    assert.ok(await until(async () => (await hub()).links >= 1, 30000, 500), `the daemon did not connect\n${s.agent.log().slice(-1500)}`);
  }, T);
  after(async () => {
    await s.browser?.close();
    await s.agent?.stop();
    await s.server?.stop();
    removeTmp();
  });

  /** Leaves everything as it is for {@link QUIET_MS}; the hub's word before and after. */
  const quiet = async () => {
    const was = await hub();
    await sleep(QUIET_MS);
    const now = await hub();
    console.log(`hub: ${was.links} computer(s), ${was.sockets} socket(s), ${was.streams} stream(s); after ${QUIET_MS / 1000} s quiet: ${now.instance === was.instance ? 'the same instance' : 'a new instance'}`);
    return { was, now };
  };

  /** Asks the agent from the site; the request must reach the session once. */
  const asked = async text => {
    await s.agent.messages();
    const sent = await as('/api/open-artifacts.artifacts.ask', { method: 'POST', body: JSON.stringify({ id: s.board, text }) });
    assert.equal(sent.status, 200, await sent.clone().text());
    const seen = [];
    assert.ok(await until(async () => (seen.push(...(await s.agent.messages())), seen.some(m => m.includes(text))), 20000, 300), `the request did not reach the session: ${JSON.stringify(seen)}\n${s.agent.log().slice(-1500)}`);
    await sleep(1500);
    seen.push(...(await s.agent.messages()));
    assert.equal(seen.filter(m => m.includes(text)).length, 1, 'the request came twice');
  };
  const agentState = async () => (await (await as(`/api/open-artifacts.artifacts.boot?id=${s.board}`)).json()).cloud.agent.state;

  it('(a) with one computer linked; it stays online, and a request sent after that reaches it', T, async () => {
    await sleep(5000); // the first sync and the room's own close
    const { was, now } = await quiet();
    assert.deepEqual([was.links, was.sockets, was.streams], [1, 1, 0], 'the computer is on a socket');
    assert.notEqual(now.instance, was.instance, 'the hub stayed in memory for a minute in which nothing happened');
    assert.deepEqual([now.links, now.sockets], [1, 1], 'the computer is still connected');
    assert.equal(await agentState(), 'online');
    await asked('Please make it blue');
  });

  it('(b) with the artifact and the library open in a browser; both still hear what changes', { ...T, skip: browserOff || !findChrome() ? 'no browser (E2E_BROWSER=0 or no Chrome)' : false }, async () => {
    s.browser = await launch();
    const open = async (route, text) => {
      const page = await s.browser.load('about:blank', { ready: 'true', settle: 0 });
      await page.cdp('Network.setCookie', { name: 'oa_session', value: s.user.token, url: s.app, httpOnly: true });
      await page.cdp('Page.navigate', { url: `${s.app}${route}` });
      assert.ok(await page.waitFor(`document.body?.innerText.includes(${JSON.stringify(text)})`, 30000), `${route} did not show ${text}`);
      return page;
    };
    const library = await open('/', 'Board');
    const shell = await open(`/a/${s.board}`, 'Board');
    assert.ok(await until(async () => (await hub()).sockets >= 2, 15000, 500), `no page opened a socket: ${JSON.stringify(await hub())}`);
    await sleep(5000);
    const { was, now } = await quiet();
    assert.deepEqual([was.links, was.streams], [1, 0], 'nobody is on a stream');
    assert.notEqual(now.instance, was.instance, 'the hub stayed in memory for a minute in which nothing happened');
    assert.equal(now.sockets, was.sockets, 'everyone is still connected');
    const renamed = await as('/api/open-artifacts.artifacts.update', { method: 'POST', body: JSON.stringify({ id: s.board, title: 'Renamed while asleep' }) });
    assert.equal(renamed.status, 200, await renamed.clone().text());
    assert.ok(await library.waitFor("document.body.innerText.includes('Renamed while asleep')", 20000), 'the library did not hear it');
    assert.ok(await shell.waitFor("document.body.innerText.includes('Renamed while asleep') || document.title.includes('Renamed while asleep')", 20000), 'the artifact page did not hear it');
    await asked('And now green');
  });
});

/** A real daemon on a free port with its own home; answers `{ log(), tool(name, args), messages(), stop() }`. */
async function daemon(extra) {
  const home = tmpDir('cf-hub-home');
  const workspace = tmpDir('cf-hub-agent');
  const port = await freePort();
  const env = { ...process.env, OPEN_ARTIFACTS_HOME: home, OPEN_ARTIFACTS_BROWSER: 'none', OPEN_ARTIFACTS_IDLE_MS: '0', OPEN_ARTIFACTS_HARNESS: 'cli', OPEN_ARTIFACTS_SESSION: 'e2e-hub', ...extra };
  for (const name of ['OPEN_ARTIFACTS_LINK_RESCAN_MS', 'OPEN_ARTIFACTS_LINK_RETRY_MS', 'OPEN_ARTIFACTS_REMOTE_NAME', 'OPEN_ARTIFACTS_PLUGIN_REMOTE']) delete env[name];
  const child = spawn(process.execPath, [CLI, 'daemon', 'run', '--port', String(port)], { env, cwd: workspace, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = '';
  child.stdout.on('data', chunk => (log += chunk));
  child.stderr.on('data', chunk => (log += chunk));
  const file = path.join(home, 'daemon.json');
  assert.ok(await until(() => fs.existsSync(file), 30000), `the daemon did not start:\n${log}`);
  const state = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.ok(await until(async () => (await fetch(`${state.url}/__open-artifacts/health`).catch(() => null))?.ok, 15000), 'the daemon does not answer');
  const tool = async (name, args) =>
    (await fetch(`${state.url}/api/open-artifacts.tools.call`, {
      method: 'POST',
      headers: { authorization: `Bearer ${state.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ name, arguments: args, caller: { harness: 'cli', session: 'e2e-hub', workspace } }),
    })).json();
  return {
    log: () => log,
    tool,
    messages: async () => (await tool('Artifact', { action: 'list' })).messages ?? [],
    async stop() {
      if (child.exitCode !== null) return;
      const exited = new Promise(resolve => child.once('exit', resolve));
      child.kill('SIGTERM');
      await Promise.race([exited, sleep(5000)]);
      if (child.exitCode === null) child.kill('SIGKILL');
    },
  };
}
