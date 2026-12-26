// End-to-end test of an app that carries Open Artifacts as part of its own product (`host` of createHarness), in Chrome:
// the example app (examples/host-app) with its own page, its own home, the templates it ships with, and a daemon the
// kit starts from source. Nothing reaches the network. A person opens the app's page: its Templates lists what the app
// ships, the preinstalled one is ready, the one on a type the app leaves out says why, and no button installs it. They
// ask the agent for something it needs a template for; the app's own dialog asks; they click Install; the agent goes on
// by itself and the doc opens beside the chat, live. They say no to another one and are not asked again. They fill in
// a template's form with a file, and the doc opens. They install a third one with a click. Then the same app with
// another word (a new title, one built-in type more) starts again: the kit replaces the running daemon, which goes by
// it, and what the person uninstalled stays away; of a marketplace whose templates are kept elsewhere nothing is fetched. Last, `embedLibrary({ view: 'templates' })`: only our Templates view
// in the app's frame, no library, no tabs, no way to add a marketplace, and no "Official" anywhere.
//
// OA_E2E_SHOTS=<folder> saves screenshots (host-app-1-start.png …).
//
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { buildSync } from 'esbuild';
import { readDaemon, stopDaemon } from '@openartifactsai/harness-kit';
import { startApp } from '../examples/host-app/app.mjs';
import { declaration } from '../examples/host-app/declaration.mjs';
import { findChrome, launch, screenshots } from './lib/browser.mjs';
import { clickOn } from './lib/host-page.mjs';
import { browserOff, removeTmp, repoRoot, tmpDir } from './lib/target.mjs';

const T = { timeout: 90000 };
const shots = screenshots();
const skip = browserOff || !findChrome() ? 'no browser (E2E_BROWSER=0 or no Chrome)' : fs.existsSync(path.join(repoRoot, 'dist', 'daemon', 'shell', 'index.html')) ? false : 'the Shell is not built (npm run build)';

/** The card of a template in the app's page, by its name; a button in it, by its text. */
const card = name => `[...document.querySelectorAll('#templates li')].find(li => li.querySelector('strong').textContent === ${JSON.stringify(name)})`;
const button = (name, text) => `[...(${card(name)}?.querySelectorAll('button') ?? [])].find(b => b.textContent === ${JSON.stringify(text)})`;
const chat = "document.getElementById('chat').textContent";

describe('an app that carries Open Artifacts', { skip }, () => {
  const data = tmpDir('host-app');
  const home = path.join(data, 'open-artifacts');
  const workspace = path.join(data, 'chat');
  const kept = { ...process.env };
  let app;
  let browser;
  let page;
  /** The app's page with our Templates view in a frame. */
  let own;
  /** Where GitHub and any other site would be asked. */
  let elsewhere;

  before(async () => {
    fs.mkdirSync(workspace, { recursive: true });
    for (const name of ['OPEN_ARTIFACTS_HOME', 'OPEN_ARTIFACTS_USER_TYPES', 'OPEN_ARTIFACTS_INSTALLED_TYPES', 'OPEN_ARTIFACTS_HOME_WORKSPACE', 'NODE_TEST_CONTEXT']) delete process.env[name];
    Object.assign(process.env, {
      OPEN_ARTIFACTS_DAEMON_BIN: path.join(repoRoot, 'packages', 'daemon', 'src', 'bin', 'open-artifacts.ts'),
      OPEN_ARTIFACTS_PORT: '0',
      OPEN_ARTIFACTS_BROWSER: 'none',
      OPEN_ARTIFACTS_GITHUB_API: 'http://127.0.0.1:9',
      OPEN_ARTIFACTS_GITHUB_RAW: 'http://127.0.0.1:9',
      OPEN_ARTIFACTS_REGISTRY: 'http://127.0.0.1:9/',
      OPEN_ARTIFACTS_STATISTICS: 'off',
    });
    app = await startApp({ home, workspace, runtime: undefined });
    browser = await launch();
    page = await browser.load(app.url, { ready: `!!${button('Meeting brief', 'Use')}` });
  }, T);
  after(async () => {
    await browser?.close();
    own?.closeAllConnections();
    own?.close();
    elsewhere?.close();
    await app?.close();
    await stopDaemon({ home });
    for (const name of Object.keys(process.env)) if (!(name in kept)) delete process.env[name];
    Object.assign(process.env, kept);
    removeTmp();
  });

  /** The frame beside the chat shows the doc, with this heading in it. */
  const docShows = heading => until(async () => (await page.evaluateFrames(`document.body?.innerText.includes(${JSON.stringify(heading)})`)).values.includes(true), `a doc with ${heading}`);
  async function until(look, what, ms = 20000) {
    for (const end = Date.now() + ms; Date.now() < end; await new Promise(done => setTimeout(done, 100))) if (await look()) return;
    throw new Error(`timed out waiting for ${what}; the chat: ${await page.evaluate(chat)}`);
  }

  it('lists what the app ships: one ready, one it leaves out with the reason, none official', T, async () => {
    const rows = await page.evaluate("[...document.querySelectorAll('#templates li')].map(li => [li.querySelector('strong').textContent, li.querySelector('p').textContent, li.querySelector('button')?.textContent ?? null])");
    assert.deepEqual(rows.map(([name, , action]) => [name, action]), [['Meeting brief', 'Use'], ['Status report', 'Install'], ['Sprint review', 'Install'], ['Landing page', null]]);
    assert.match(rows[3][1], /My App does not offer/);
    assert.ok(!/official|Open Artifacts/i.test(await page.evaluate('document.body.innerText')));
    await shots(page, 'host-app-1-start.png');
  });

  it('asks in the app when the agent needs a template; Install, and the agent goes on by itself', T, async () => {
    await page.evaluate("document.querySelector('#say input').value = 'make status-report@my-app: Week 30'");
    await clickOn(page, "document.querySelector('#say button')", 'Send');
    assert.ok(await page.waitFor("document.getElementById('ask').open", 15000), 'the app asks');
    assert.match(await page.evaluate("document.getElementById('ask').innerText"), /Install “Status report”\?/);
    await shots(page, 'host-app-2-ask.png');
    await clickOn(page, "document.getElementById('ask-yes')", 'Install');
    await docShows('Stuck');
    assert.equal(await page.evaluate("document.getElementById('ask').open"), false);
    assert.match(await page.evaluate(chat), /installed as the type status-report[\s\S]*Made “Week 30”/);
    await shots(page, 'host-app-3-made.png');
  });

  it('a no is told to the agent, and it is not asked again at once', T, async () => {
    await app.calls.say({ text: 'make sprint-review@my-app: Sprint 12' });
    assert.ok(await page.waitFor("document.getElementById('ask').open", 15000), 'the app asks');
    await clickOn(page, "document.getElementById('ask-no')", 'Not now');
    await until(async () => /I will leave it/.test(await page.evaluate(chat)), 'the agent leaves it');
    await app.calls.say({ text: 'make sprint-review@my-app: Sprint 12' });
    assert.equal((await app.oa.templates.requests()).length, 0);
  });

  it('starts one from the app’s own form, and installs one with a click', T, async () => {
    await clickOn(page, button('Meeting brief', 'Use'), 'Use');
    assert.ok(await page.waitFor("!!document.querySelector('form.start [name=topic]')", 10000), 'the form');
    await page.evaluate("(() => { const f = document.querySelector('form.start'); f.topic.value = 'Q3 pricing'; const d = new DataTransfer(); d.items.add(new File(['notes'], 'notes.txt', { type: 'text/plain' })); f.notes.files = d.files; })()");
    await clickOn(page, "document.querySelector('form.start button')", 'Start');
    await docShows('Who decides');
    await clickOn(page, button('Sprint review', 'Install'), 'Install');
    assert.ok(await page.waitFor(`!!${button('Sprint review', 'Use')}`, 15000), 'installed');
  });

  it('shows our Templates view alone in a frame of the app, when it wants no page of its own', T, async () => {
    const embed = buildSync({ stdin: { contents: "export { embedLibrary } from '@openartifactsai/harness-kit/embed';", resolveDir: repoRoot, loader: 'js' }, bundle: true, format: 'iife', globalName: 'kit', write: false }).outputFiles[0].text;
    const { url } = await readDaemon(home);
    own = http.createServer((_req, res) => res.writeHead(200, { 'Content-Type': 'text/html' }).end(`<!doctype html><iframe id="f" style="width:1200px;height:800px"></iframe><script>${embed}</script><script>window.said = []; window.lib = kit.embedLibrary(document.getElementById('f'), { url: ${JSON.stringify(url)}, view: 'templates', harness: 'my-app', onReady: () => said.push('ready') });</script>`));
    await new Promise(done => own.listen(0, '127.0.0.1', done));
    const framed = await browser.load(`http://127.0.0.1:${own.address().port}/`, { ready: "said.includes('ready')" });
    const inPage = async expression => (await framed.evaluateFrames(`document.querySelector('[data-testid=template-card]') ? (${expression}) : undefined`)).values.find(v => v !== undefined);
    for (const end = Date.now() + 10000; Date.now() < end && (await inPage('true')) !== true; ) await new Promise(done => setTimeout(done, 100));
    const seen = await inPage("({ names: [...document.querySelectorAll('.oa-gcard-name')].map(e => e.textContent), tabs: document.querySelectorAll('[role=tab]').length, heading: !!document.querySelector('.oa-heading'), add: !!document.querySelector('[data-testid=market-add-open],[data-testid=gallery-add-market],[data-testid=gallery-install-file]'), remove: !!document.querySelector('[data-testid=market-remove]'), make: !!document.querySelector('[data-testid=gallery-make-own]'), third: !!document.querySelector('.oa-gthird'), text: document.body.innerText })");
    assert.deepEqual([...seen.names].sort(), ['Landing page', 'Meeting brief', 'Sprint review', 'Status report']);
    assert.deepEqual([seen.heading, seen.add, seen.remove, seen.make, seen.third], [false, false, false, false, false]);
    assert.ok(!seen.text.includes(repoRoot), 'no folder of the app is shown');
    assert.ok(!/\bOfficial\b/.test(seen.text), seen.text);
    assert.match(seen.text, /Not available/);
    await shots(framed, 'host-app-4-templates-view.png');
  });

  it('goes by a new word at the next start; what the person took away stays away', T, async () => {
    const before = await readDaemon(home);
    await app.oa.templates.uninstall('meeting-brief');
    await app.close();
    // One marketplace more, whose templates are all kept somewhere else, in an app that keeps marketplaces to their own.
    const heard = [];
    elsewhere = http.createServer((req, res) => (heard.push(req.url), res.writeHead(404).end()));
    await new Promise(done => elsewhere.listen(0, '127.0.0.1', done));
    const other = `http://127.0.0.1:${elsewhere.address().port}`;
    Object.assign(process.env, { OPEN_ARTIFACTS_GITHUB_API: other, OPEN_ARTIFACTS_GITHUB_RAW: other });
    const far = path.join(data, 'far');
    fs.mkdirSync(far);
    fs.writeFileSync(path.join(far, 'marketplace.json'), JSON.stringify({ schema: 1, name: 'far', entries: [{ source: 'github:some/repo/poster' }, { package: `${other}/poster.zip`, sha256: '0'.repeat(64) }] }));
    const marketplaces = { ...declaration.marketplaces, default: [...declaration.marketplaces.default, { name: 'far', source: far }], sameSourceOnly: true };
    app = await startApp({ home, workspace, runtime: undefined, host: { ...declaration, title: 'My App 2', types: { ...declaration.types, builtins: ['docs', 'slides', 'page'] }, marketplaces } });
    const now = await readDaemon(home);
    assert.notEqual(now.pid, before.pid, 'the daemon was replaced');
    const state = await app.calls.state();
    const by = name => state.templates.find(t => t.name === name);
    assert.equal(by('Landing page').blocked, null);
    assert.equal(by('Meeting brief').installed, null);
    assert.equal(state.types.length, 3);
    assert.deepEqual(await app.oa.templates.entries('far', { refresh: true }), []);
    assert.deepEqual(heard, [], 'reading its list asked nobody else');
  });
});
