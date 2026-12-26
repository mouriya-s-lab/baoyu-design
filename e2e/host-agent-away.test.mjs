// End-to-end test of a comment whose agent session was closed (Claude Desktop quit, or updated itself), in Chrome.
//
// The real host on a free port and a real daemon (`open-artifacts daemon run`, its own home and port) that the owner
// links by approving its code in Chrome. A Claude Code session of the daemon makes two boards; one is published. What
// the session runs to be woken is the long poll its background `Stop` hook makes (`session.idle`): open, it listens;
// closed, it does not. Claude Desktop is "opened" by a script of this test, which writes down the address
// (OPEN_ARTIFACTS_APP_LINKS).
//
//  (a) On the site, nothing of the session listens: the comment's card does not say it waits for the agent, it says that
//      Claude is not listening, and has a button for its session and one for a new session. Each opens the right
//      address on the owner's computer. When the session listens again the open page says so with no reload, and back.
//      The Ask pane has the same two buttons. The new session that takes the board over gets the comment.
//  (b) On this computer's own page the same comment has Open its session and Hand to another session (the menu).
//
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { findChrome, launch, screenshots, useBrowserPool } from './lib/browser.mjs';
useBrowserPool();
import { freePort } from './lib/docs-rig.mjs';
import { clickOn, COMMENTS_BUTTON, COMPOSER_TEXTAREA } from './lib/host-page.mjs';
import { until } from './lib/http.mjs';
import { browserOff, removeTmp, repoRoot, tmpDir } from './lib/target.mjs';

const T = { timeout: 180000 };
const MAIN = path.join(repoRoot, 'packages', 'host', 'src', 'node', 'main.ts');
const CLI = path.join(repoRoot, 'packages', 'daemon', 'src', 'bin', 'open-artifacts.ts');
const SAMPLE = path.join(repoRoot, 'test-artifacts', 'whiteboard', 'elements');
const IGNORE = [/favicon\.ico/, /fonts\.g/];
const shot = screenshots();
const sleep = ms => new Promise(r => setTimeout(r, ms));

function skip() {
  if (process.platform === 'win32') return 'the app opener is a script';
  if (browserOff || !findChrome()) return 'no browser (E2E_BROWSER=0 or no Chrome)';
  const built = ['dist/daemon/shell/index.html', 'dist/daemon/home/index.html', 'dist/server/editors/whiteboard/index.html', 'dist/server/support.js', 'artifact-types/whiteboard/scripts/cli.mjs'];
  const missing = built.filter(f => !fs.existsSync(path.join(repoRoot, f)));
  return missing.length ? `not built (npm run build): no ${missing.join(', ')}` : false;
}

/** Every shown element of the framed page that fits, its comment cards' shadow roots included. */
const deep = selector => `(() => {
  const found = [];
  const look = root => {
    found.push(...root.querySelectorAll(${JSON.stringify(selector)}));
    for (const el of root.querySelectorAll('*')) if (el.shadowRoot) look(el.shadowRoot);
  };
  if (window !== top) look(document);
  return found.filter(el => el.getClientRects().length);
})()`;
const WAITING = '[data-agent-target-waiting]';
const goOn = kind => `[data-agent-go-on="${kind}"]`;

async function stop(child) {
  if (!child || child.exitCode !== null) return;
  const exited = new Promise(resolve => child.once('exit', resolve));
  child.kill('SIGTERM');
  await Promise.race([exited, sleep(5000)]);
  if (child.exitCode === null) child.kill('SIGKILL');
}

describe('a comment whose agent session was closed', { skip: skip() }, () => {
  const ctx = { log: '', daemonLog: '' };
  const session = randomUUID();

  const framed = (page, expression) => page.evaluateAll(expression).then(values => values.find(v => v !== undefined && v !== null));
  const shows = (page, selector, ms = 15000) => page.waitFor(`${deep(selector)}.length > 0`, ms);
  const gone = (page, selector, ms = 15000) => until(async () => !(await framed(page, `${deep(selector)}.length || null`)), ms);
  const text = (page, selector) => framed(page, `${deep(selector)}[0]?.textContent`);
  /** Clicks, with the real mouse, what `selector` finds in the framed page once it holds still. */
  const press = async (page, selector, what = selector) => {
    let at = null;
    const still = async () => {
      const was = at;
      at = await framed(page, `(() => { const el = ${deep(selector)}[0]; if (!el) return null; const r = el.getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; })()`);
      return at && was && at[0] === was[0] && at[1] === was[1];
    };
    assert.ok(await until(still, 10000, 80), `nothing to press: ${what}`);
    const frame = await page.evaluate("(() => { const r = document.querySelector('iframe').getBoundingClientRect(); return [r.left, r.top]; })()");
    await page.click(frame[0] + at[0], frame[1] + at[1]);
  };
  const addresses = () => (fs.existsSync(ctx.opened) ? fs.readFileSync(ctx.opened, 'utf8').trim().split('\n').filter(Boolean) : []);
  const openedNext = async (had, what) => {
    assert.ok(await until(() => addresses().length > had, 15000), `${what}: nothing was opened\n${ctx.daemonLog.slice(-1500)}`);
    assert.equal(addresses().length, had + 1, `${what}: opened more than once`);
    return addresses()[had];
  };

  /** What the session's background `Stop` hook does while its app runs it; the answer ends it. */
  const listen = () => {
    const { url, token } = JSON.parse(fs.readFileSync(path.join(ctx.home, 'daemon.json'), 'utf8'));
    const app = new AbortController();
    const waiting = fetch(`${url}/api/open-artifacts.session.idle`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({ harness: 'claude-code', session, timeoutMs: 120000 }),
      signal: app.signal,
    }).catch(() => null);
    return async () => {
      app.abort();
      await waiting;
    };
  };

  /** Runs the command line as the Claude Code session `as`, or, with `null`, as the person in a terminal of their own. */
  const cli = (args, { as = session, onStderr } = {}) =>
    new Promise(resolve => {
      const child = spawn(process.execPath, [CLI, ...args], { env: { ...ctx.env, ...(as ? { OPEN_ARTIFACTS_SESSION: as } : { OPEN_ARTIFACTS_HARNESS: 'cli', OPEN_ARTIFACTS_SESSION: 'person' }) }, cwd: ctx.workspace, stdio: ['ignore', 'pipe', 'pipe'] });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', chunk => (stdout += chunk));
      child.stderr.on('data', chunk => {
        stderr += chunk;
        onStderr?.(stderr);
      });
      const timer = setTimeout(() => child.kill(), 60000);
      child.on('close', code => {
        clearTimeout(timer);
        resolve({ code, stdout, stderr });
      });
    });

  /** A board of the session, from the sample. */
  const board = async title => {
    const folder = path.join(ctx.workspace, title.toLowerCase().replace(/\W+/g, '-'));
    fs.cpSync(SAMPLE, folder, { recursive: true, filter: src => !/[\\/](_agent|history)([\\/]|$)/.test(src.slice(SAMPLE.length)) });
    const meta = path.join(folder, 'db', 'board', 'meta.json');
    fs.writeFileSync(meta, JSON.stringify({ ...JSON.parse(fs.readFileSync(meta, 'utf8')), title }));
    const adopted = await cli(['artifact', JSON.stringify({ action: 'adopt', folder, type_url: 'open-artifacts://type/whiteboard' })]);
    assert.equal(adopted.code, 0, adopted.stdout + adopted.stderr);
    return { id: /art_[0-9a-z]+/.exec(JSON.parse(adopted.stdout).url)[0], folder };
  };

  /** Posts a comment on the middle of the open board, sent to the agent, and leaves its card open. */
  const comment = async (page, words) => {
    assert.ok(await page.waitFor(`${COMMENTS_BUTTON} && !${COMMENTS_BUTTON}.disabled`, 30000), 'no comments button');
    assert.ok(await page.waitFor("window !== top && document.querySelector('#wb-e1')", 30000), 'the board did not draw');
    await clickOn(page, COMMENTS_BUTTON, 'Comment or mark');
    assert.ok(await page.waitFor(`${COMMENTS_BUTTON}.getAttribute('aria-pressed') === 'true'`, 10000), 'no comment mode');
    await page.click(...(await page.evaluate("(() => { const r = document.querySelector('iframe').getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2]; })()")));
    assert.ok(await page.waitFor(COMPOSER_TEXTAREA, 15000), 'no comment composer');
    await page.type(words);
    const BOX = '[data-comment-card] [role=checkbox]';
    assert.ok(await shows(page, BOX), 'no "Send to <agent>" box');
    if ((await framed(page, `${deep(BOX)}[0]?.getAttribute('aria-checked')`)) !== 'true') await press(page, BOX, 'Send to <agent>');
    await press(page, '[data-comment-card] button[data-cds-part=send]:not(:disabled)', 'Send');
    // Its card stays open; if the page closed it, its pin opens it again.
    if (!(await shows(page, WAITING, 8000))) await press(page, '[data-comment-pin], [data-comment-marker]', 'the comment’s pin');
  };

  before(async () => {
    const tmp = tmpDir('host-agent-away');
    ctx.home = path.join(tmp, 'home');
    ctx.workspace = path.join(tmp, 'work');
    ctx.opened = path.join(tmp, 'opened.txt');
    for (const dir of [ctx.home, ctx.workspace]) fs.mkdirSync(dir, { recursive: true });
    const opener = path.join(tmp, 'opener.sh');
    fs.writeFileSync(opener, `#!/bin/sh\nprintf '%s\\n' "$1" >> "${ctx.opened}"\n`, { mode: 0o755 });

    const port = await freePort();
    ctx.app = `http://localhost:${port}`;
    const hostEnv = { ...process.env, OA_DATA_DIR: path.join(tmp, 'data'), OA_PORT: String(port), OA_BIND: '127.0.0.1', OA_APP_ORIGIN: ctx.app, OA_CONTENT_ORIGIN: `http://{id}.content.localhost:${port}` };
    for (const name of ['OA_OWNER_KEY', 'OA_SIGNING_KEYS']) delete hostEnv[name];
    ctx.host = spawn(process.execPath, [MAIN, 'serve'], { env: hostEnv, stdio: ['ignore', 'pipe', 'pipe'] });
    ctx.host.stdout.on('data', chunk => (ctx.log += chunk));
    ctx.host.stderr.on('data', chunk => (ctx.log += chunk));

    ctx.port = await freePort();
    ctx.env = {
      ...process.env,
      OPEN_ARTIFACTS_HOME: ctx.home,
      OPEN_ARTIFACTS_BROWSER: 'none',
      OPEN_ARTIFACTS_IDLE_MS: '0',
      OPEN_ARTIFACTS_HARNESS: 'claude-code',
      OPEN_ARTIFACTS_SESSION: session,
      OPEN_ARTIFACTS_APP_LINKS: opener,
      CLAUDE_CONFIG_DIR: path.join(tmp, 'claude'),
    };
    for (const name of ['OPEN_ARTIFACTS_EXTRA_TYPES', 'OPEN_ARTIFACTS_BUILTIN_TYPES', 'OPEN_ARTIFACTS_SHELL_DIR', 'OPEN_ARTIFACTS_HOME_DIR', 'OPEN_ARTIFACTS_REMOTE', 'OPEN_ARTIFACTS_REMOTE_TOKEN']) delete ctx.env[name];
    ctx.daemon = spawn(process.execPath, [CLI, 'daemon', 'run', '--port', String(ctx.port)], { env: ctx.env, cwd: ctx.workspace, stdio: ['ignore', 'pipe', 'pipe'] });
    ctx.daemon.stdout.on('data', chunk => (ctx.daemonLog += chunk));
    ctx.daemon.stderr.on('data', chunk => (ctx.daemonLog += chunk));
    ctx.kill = () => [ctx.host, ctx.daemon].forEach(child => child?.exitCode === null && child.kill('SIGKILL'));
    process.on('exit', ctx.kill);

    const signIn = () => /(http:\/\/\S+\/auth\/sign-in#key=\S+)/.exec(ctx.log)?.[1];
    assert.ok(await until(signIn, 30000), `the host printed no sign-in address:\n${ctx.log}`);
    assert.ok(await until(() => fs.existsSync(path.join(ctx.home, 'daemon.json')), 30000), `the daemon did not start:\n${ctx.daemonLog}`);
    ctx.owner = await launch({ width: 1280, height: 860 });
    const home = await ctx.owner.load(signIn(), { ready: "document.getElementById('key')?.value.length > 0", ignore: IGNORE });
    await clickOn(home, "document.querySelector('form[action=\"/auth/owner-key\"] button[type=submit]')", 'Sign in');
    assert.ok(await home.waitFor(`location.href === ${JSON.stringify(`${ctx.app}/`)}`, 20000), 'the owner did not sign in');
    await home.close();
    let approval = null;
    let ended = null;
    const linking = cli(['remote', 'add', 'cloud', ctx.app], { as: null, onStderr: said => (approval ??= /^Open(?:ed)? (\S+) in (?:your|a) browser/m.exec(said)?.[1] ?? null) }).then(out => (ended = out));
    await until(() => approval || ended, 20000);
    assert.ok(approval, `remote add printed no address: ${JSON.stringify(ended)}`);
    const approve = await ctx.owner.load(approval, { ready: "document.querySelector('button[name=decision][value=approve]')", ignore: IGNORE });
    await clickOn(approve, "document.querySelector('button[name=decision][value=approve]')", 'Approve');
    assert.equal((await linking).code, 0);
    await approve.close();
  });

  after(async () => {
    await ctx.owner?.close();
    await Promise.all([stop(ctx.daemon), stop(ctx.host)]);
    if (ctx.kill) process.off('exit', ctx.kill);
    removeTmp();
  });

  it('on the site: says Claude is not listening, opens its session or a new one on the computer, and follows it live', T, async () => {
    const { id, folder } = await board('Closed session board');
    const published = await cli(['publish', folder], { as: null });
    assert.equal(published.code, 0, published.stderr);
    // Edited on the site from here on: what follows is about changes that travel at once.
    const live = await cli(['sync', id, '--live'], { as: null });
    assert.equal(live.code, 0, live.stdout + live.stderr);
    const page = await ctx.owner.load(`${ctx.app}/a/${id}`, { ready: "location.hostname.endsWith('.content.localhost') && document.getElementById('root')?.childElementCount > 0", ignore: IGNORE });
    await comment(page, 'Which chapter is this?');
    assert.ok(await shows(page, WAITING), 'the card does not say what the comment waits for');
    assert.match(await text(page, WAITING), /Claude isn’t listening now/);
    await shot(page, 'site-1-not-listening.png');

    // Its session, then a new one: on the owner's computer, addresses this computer made itself.
    await press(page, goOn('session'), 'Open its session on your computer');
    assert.equal(await openedNext(0, 'its session'), `claude://resume?session=${session}`);
    await press(page, goOn('fresh'), 'New session in Claude Desktop');
    const fresh = new URL(await openedNext(1, 'a new session'));
    assert.equal(`${fresh.protocol}//${fresh.host}${fresh.pathname}`, 'claude://code/new');
    assert.match(fresh.searchParams.get('q'), new RegExp(id));

    // The session listens again, and is closed again: the open page follows both.
    const loaded = await framed(page, `${deep(WAITING)}.length ? performance.timeOrigin : null`);
    const close = listen();
    assert.ok(await gone(page, WAITING), 'the page still says that nothing listens');
    const card = () => text(page, '[data-comment-card]');
    assert.ok(await until(async () => /Waiting for the agent/.test((await card()) ?? ''), 5000), `the card, while the session listens: ${await card()}`);
    assert.match(await card(), /@Claude/, 'the comment does not name the agent that has the board');
    await shot(page, 'site-2-listening.png');
    await close();
    assert.ok(await shows(page, WAITING), 'the page did not hear that the session was closed');
    assert.equal(await framed(page, `${deep(WAITING)}.length ? performance.timeOrigin : null`), loaded, 'the page was loaded again');

    // The Ask pane has the same two ways.
    const ASK = `[...document.querySelectorAll('header button')].find(b => /^Ask/.test(b.getAttribute('aria-label') || b.textContent.trim()))`;
    assert.match(await page.evaluate(`${ASK}?.textContent`), /Ask Claude/, 'the Shell names the computer, not the agent');
    await clickOn(page, ASK, 'Ask');
    const way = kind => `document.querySelector('[data-testid=go-on-there] [data-go-on=${kind}]')`;
    assert.ok(await page.waitFor(`${way('session')} && ${way('fresh')}`, 10000), 'the Ask pane has no way to go on');
    await shot(page, 'site-3-ask.png');
    await clickOn(page, way('session'), 'Open its session, in the Ask pane');
    assert.equal(await openedNext(2, 'its session, from the Ask pane'), `claude://resume?session=${session}`);
    assert.deepEqual(page.problems, []);
    await page.close();

    // The new session does what its filled-in message says: it takes the board over, and has the comment.
    const taken = await cli(['artifact', JSON.stringify({ action: 'adopt', url: `open-artifacts://artifact/${id}`, take_over: true })], { as: randomUUID() });
    assert.equal(taken.code, 0, taken.stdout + taken.stderr);
    assert.match(taken.stdout, /Which chapter is this\?/);
  });

  it('on this computer: says the same, opens the session, and offers another one', T, async () => {
    const { id } = await board('Local board');
    const page = await ctx.owner.load(`http://127.0.0.1:${ctx.port}/a/${id}`, { ready: "document.querySelector('iframe')", ignore: IGNORE });
    await comment(page, 'And this one?');
    assert.ok(await shows(page, WAITING), 'the card does not say what the comment waits for');
    assert.match(await text(page, WAITING), /Claude isn’t listening now/);
    await shot(page, 'local-1-not-listening.png');
    const had = addresses().length;
    await press(page, goOn('session'), 'Open its session');
    assert.equal(await openedNext(had, 'its session'), `claude://resume?session=${session}`);
    await press(page, goOn('other'), 'Hand to another session');
    assert.ok(await page.waitFor("!!document.querySelector('[data-testid=agent-target-menu]')", 10000), 'the menu did not open');
    assert.ok(await page.waitFor(`[...document.querySelectorAll('[data-testid=agent-target-menu] [data-target^="app:"]')].some(el => el.textContent.includes('Claude Desktop'))`, 10000), 'no new session in Claude Desktop in the menu');
    await shot(page, 'local-2-menu.png');
    await page.press('Escape');
    assert.deepEqual(page.problems, []);
    await page.close();
  });
});
