// End-to-end test of a published artifact while its site is idle or away, in Chrome: the real Node host behind a relay
// that counts Link requests and can be cut (`lib/linked-site.mjs`), and a real daemon the owner links.
//
//  (a) A published board nobody touches costs the site no Link request, though the daemon looks at its folder many
//      times; a note written on the site still comes home, and one written in the folder still goes there.
//  (b) A live doc whose words were typed on this computer's page while the site was away: the site's version comes back
//      when it does (only the site writes it), what was typed is kept in the folder, and the session is told.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { findChrome, launch, useBrowserPool } from './lib/browser.mjs';
useBrowserPool();
import { until } from './lib/http.mjs';
import { startComputer, startSite } from './lib/linked-site.mjs';
import { inFramedPage, writeNote } from './lib/host-page.mjs';
import { browserOff, removeTmp, repoRoot, tmpDir } from './lib/target.mjs';

const T = { timeout: 180000 };
const sample = (...at) => path.join(repoRoot, 'test-artifacts', ...at);
const IGNORE = [/favicon\.ico/, /fonts\.g/, /Failed to load resource/, /ERR_/];
const sleep = ms => new Promise(r => setTimeout(r, ms));

function skip() {
  if (browserOff || !findChrome()) return 'no browser (E2E_BROWSER=0 or no Chrome)';
  const built = ['dist/daemon/shell/index.html', 'dist/daemon/home/index.html', 'dist/server/editors/whiteboard/index.html', 'dist/server/editors/docs/index.html', 'dist/server/support.js', 'artifact-types/docs/scripts/cli.mjs'];
  const missing = built.filter(f => !fs.existsSync(path.join(repoRoot, f)));
  return missing.length ? `not built (npm run build): no ${missing.join(', ')}` : false;
}

describe('a published artifact while its site is idle or away', { skip: skip() }, () => {
  const ctx = {};

  before(async () => {
    const root = tmpDir('host-offline');
    ctx.site = await startSite({ root });
    // The folder is looked at every 250 ms (30 s as shipped): a minute here is two hours there.
    ctx.computer = await startComputer({ root, env: { OPEN_ARTIFACTS_LINK_RESCAN_MS: '250' } });
    ctx.owner = await launch({ width: 1280, height: 860 });
    await ctx.site.signIn(ctx.owner);
    await ctx.computer.link(ctx.site, ctx.owner);
  });

  after(async () => {
    await ctx.owner?.close();
    await ctx.computer?.stop();
    await ctx.site?.stop();
    removeTmp();
  });

  it('an idle live board asks the site nothing; a change on either side still travels', T, async () => {
    const { computer, site } = ctx;
    const { id, folder } = await computer.adopt(sample('whiteboard', 'elements'), 'whiteboard', 'idle-board');
    await computer.ok(['publish', folder]);
    // Live: its event stream stays open. What a local copy asks is in `host-local-copies.test.mjs`.
    await computer.ok(['sync', id, '--live']);
    const quiet = async () => {
      const had = site.relay.requests.length;
      await sleep(3000);
      return site.relay.requests.slice(had);
    };
    assert.ok(await until(async () => !(await quiet()).length, 20000), 'the first sync did not settle');
    const had = site.relay.requests.length;
    await sleep(8000);
    assert.deepEqual(site.relay.requests.slice(had), [], 'Link requests while nothing happened (32 looks at the folder)');

    const page = await ctx.owner.load(`${site.app}/a/${id}`, { ready: "location.hostname.endsWith('.content.localhost') && document.querySelector('#wb-e1')", ignore: IGNORE });
    await writeNote(page, 'from-site', 'Written on the site');
    const note = name => path.join(folder, 'db', 'elements', `${name}.json`);
    assert.ok(await until(() => fs.existsSync(note('from-site')), 20000), `the site's note did not come home\n${computer.log().slice(-1500)}`);
    fs.writeFileSync(note('from-here'), JSON.stringify({ type: 'note', x: 40, y: 40, w: 220, h: 120, text: 'Written on the computer', color: 'yellow' }));
    assert.ok(await until(() => inFramedPage(page, "document.querySelector('#wb-from-here')?.textContent.includes('Written on the computer') || null"), 20000), 'the computer’s note did not show on the site');
    await page.close();
  });

  it('words typed in a live doc on this computer while its site was away are kept, and the session is told', T, async () => {
    const { computer, site } = ctx;
    const { id, folder } = await computer.adopt(sample('docs', 'review'), 'docs', 'away-doc');
    await computer.ok(['publish', folder]);
    // Live: only the site writes it. In a local copy the words typed here are joined with the site's.
    await computer.ok(['sync', id, '--live']);
    const [tab] = fs.readdirSync(path.join(folder, 'doc', 'tabs'));
    const file = path.join(folder, 'doc', 'tabs', tab);
    const siteText = fs.readFileSync(file, 'utf8');
    await sleep(1000);

    site.relay.cut();
    assert.ok(await until(async () => JSON.parse(await computer.ok(['remote', 'status', '--json'])).remotes?.[0]?.reachable === false, 20000), 'the daemon still reaches the site');
    const page = await ctx.owner.load(`${computer.url}/a/${id}`, { ready: "document.querySelector('iframe')", ignore: IGNORE });
    const framed = async expression => (await page.evaluateAll(expression).catch(() => [])).find(v => v !== undefined && v !== null);
    let at;
    assert.ok(await until(async () => (at = await framed("(() => { const r = document.querySelector('.doc-text p')?.getBoundingClientRect(); return r?.width ? [r.x + 40, r.y + r.height / 2] : undefined; })()")), 30000), 'the doc did not show here');
    const frame = await page.evaluate("(() => { const r = document.querySelector('iframe').getBoundingClientRect(); return [r.x, r.y]; })()");
    await page.click(frame[0] + at[0], frame[1] + at[1]);
    await page.cdp('Input.insertText', { text: 'Typedoffline' });
    assert.ok(await until(() => fs.readFileSync(file, 'utf8').includes('Typedoffline'), 20000), 'the page did not save in the folder');
    await page.close();

    site.relay.mend();
    const kept = path.join(folder, '_agent', 'conflicts', 'doc', 'tabs', tab);
    assert.ok(await until(() => fs.existsSync(kept), 60000), `nothing kept\n${computer.log().slice(-1500)}`);
    assert.ok(await until(() => fs.readFileSync(file, 'utf8') === siteText, 20000), 'the site’s version is not back');
    assert.match(fs.readFileSync(kept, 'utf8'), /Typedoffline/);
    const waited = await computer.cli(['wait', '--timeout', '15000']);
    assert.equal(waited.code, 0, waited.stdout + waited.stderr);
    assert.match(waited.stdout, /that edit is not on the site/);
    assert.match(waited.stdout, new RegExp(`doc/tabs/${tab.replace('.', '\\.')}`));
  });
});
