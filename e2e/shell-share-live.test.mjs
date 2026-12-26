// The Share panel and a site that offers both ways of sharing, in Chrome: a real daemon (in this process, from source,
// in a temporary home) whose official site is a fake share service (`lib/fake-share-server.mjs`) whose discovery
// document names a fake Link host (`packages/daemon/test/fake-host.ts`, on another origin) as its live API, as the
// official site keeps its live artifacts on another origin; a second fake share service is a third site.
//
//  (a) Three sites, nothing shared: the default site's card is open; this network's is one row that says a page cannot
//      be shared on the network (it stays open for a type that can); the third is one row.
//  (b) The two-way card: the choice between "The version I update" and "Live" with a line each; signed in for
//      snapshots only, picking Live says signing in for live is a second approval at the live origin; signed in there.
//      The home page's Settings → Sharing then has one account line per way (different people).
//  (c) Sharing live on a site whose links work only for people signed in (`guests: false`): the confirmation says so;
//      general access "link" reads "Anyone signed in with the link", and the line beside Copy link says people must
//      sign in. Copy link copies the viewer invitation, from the closed card's row and from the open card's footer.
//  (d) `scope_missing` from changing access: "Sign in again to manage access from here", whose button signs in again.
//      General access is picked with the mouse each time, also while the Shell's tab is behind the sign-in page.
//  (e) A snapshot turned live: one confirmation from `ShareFacts.convert`, then one live card with the earlier link,
//      which leads there; and back into the version I update, after its own confirmation.
//  (f) `upgrade_required` on sharing live with a plan that has none: the sentence and Upgrade (never a raw error).
//  (g) The plan ended: a live share's card says the site keeps it read-only, with Upgrade and "Turn back into a
//      snapshot", which turns it back.
//  (h) The same panel in Chinese.
//  (i) A design canvas shared live, one screen playing (#212): the card's ⋯ has a QR code and Copy preview link, both
//      the viewer invitation at the screen's preview; Copy link stays the invitation alone, and so is the QR code of
//      another role. The site is at a loopback address here, which no phone can open: there the card has no QR code.
//
// With OA_E2E_SHOTS=<folder>, screenshots of the panel go there.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { findChrome, launch, screenshots } from './lib/browser.mjs';
import { startFakeShareServer } from './lib/fake-share-server.mjs';
import { byText, clickOn } from './lib/host-page.mjs';
import { until } from './lib/http.mjs';
import { browserOff, copyFixture, removeTmp, repoRoot, tmpDir } from './lib/target.mjs';

const T = { timeout: 120000 };
// A refusal the panel says in its own words (`upgrade_required`, `scope_missing`) is still a 403 in the console.
const IGNORE = [/favicon\.ico/, /\/device\?code=/, /\/account$/, /status of 40[0-9]/, /Failed to load resource/, /^HTTP 403: .*\/api\/open-artifacts\.shares\.(start|settings)$/];
const SHARE_BUTTON = `header button[aria-label="Share"], header button[aria-label="分享"]`;
const shots = screenshots();
const J = JSON.stringify;
const q = selector => `document.querySelector(${J(selector)})`;
const inCard = (site, selector = '') => `[data-share-card="${site}"] ${selector}`.trim();
const LIVE_CAPS = { access: ['restricted', 'link', 'public'], roles: ['viewer', 'commenter', 'editor'], people: ['email'] };

function skip() {
  if (browserOff || !findChrome()) return 'no browser (E2E_BROWSER=0 or no Chrome)';
  return fs.existsSync(path.join(repoRoot, 'dist', 'daemon', 'shell', 'index.html')) ? false : 'the Shell is not built (npm run build)';
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

/** A picture of the Share panel alone, its whole height (it scrolls inside when taller than the window); put back after. */
async function panelShot(page, name) {
  if (!shots.dir) return;
  const UNCLIP = `[document.querySelector('[data-share-pop]'), ...document.querySelectorAll('[data-share-body]')]`;
  await page.evaluate(`${UNCLIP}.forEach(e => e && (e.dataset.shotMax = e.style.maxHeight, e.style.maxHeight = 'none'))`);
  try {
    await new Promise(done => setTimeout(done, 150));
    const rect = await page.evaluate(`(() => { const r = document.querySelector('[data-share-pop]').getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height }; })()`);
    const { data } = await page.cdp('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true, clip: { x: rect.x - 8, y: rect.y - 8, width: rect.width + 16, height: rect.height + 16, scale: 1 } });
    fs.mkdirSync(shots.dir, { recursive: true });
    fs.writeFileSync(path.join(shots.dir, name), Buffer.from(data, 'base64'));
  } finally {
    await page.evaluate(`${UNCLIP}.forEach(e => e && (e.style.maxHeight = e.dataset.shotMax ?? '', delete e.dataset.shotMax))`);
  }
}

describe('the Share panel and a site with both ways of sharing', { skip: skip() }, () => {
  const ctx = {};

  /** A call to the daemon as the command line makes it; its JSON (a failure's too). */
  const call = async (name, body, query) => {
    const res = await fetch(`${ctx.daemon.origin}/api/open-artifacts.${name}${query ? `?${new URLSearchParams(query)}` : ''}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { authorization: `Bearer ${ctx.daemon.token}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return res.json();
  };
  const ok = async (name, body, query) => {
    const out = await call(name, body, query);
    assert.equal(out.code, undefined, `${name}: ${JSON.stringify(out)}`);
    return out;
  };
  const make = async title => {
    const caller = { harness: 'e2e-share-live', session: 's1', workspace: ctx.workspace };
    const made = await ctx.daemon.tools.call('Artifact', { action: 'publish', type_url: 'open-artifacts://type/page', title, open: 'never' }, caller);
    assert.equal(made.error, undefined, JSON.stringify(made.error));
    await ctx.daemon.tools.call('Artifact', { action: 'publish', url: made.url, files: { 'index.html': `<!doctype html><title>${title}</title><p>${title}</p>` } }, caller);
    return ctx.daemon.store.require(made.url);
  };
  /** Waits for the device approval `server` holds (a share service), then approves it. */
  const approveService = async server => {
    const deadline = Date.now() + 10000;
    while (!server.devices().some(d => d.state === 'pending')) {
      assert.ok(Date.now() < deadline, 'no sign-in waits at the share service');
      await new Promise(done => setTimeout(done, 50));
    }
    assert.ok(server.approve());
  };
  /** Waits for the Link host's device approval, then approves it. */
  const approveHost = async () => {
    const deadline = Date.now() + 10000;
    while (ctx.host.lastDevice()?.state !== 'pending') {
      assert.ok(Date.now() < deadline, 'no sign-in waits at the Link host');
      await new Promise(done => setTimeout(done, 50));
    }
    ctx.host.lastDevice().state = 'approved';
  };
  /** The artifact's Shell with its Share panel open, once the cards show. */
  const openPanel = async (artifact, browser = ctx.browser) => {
    const page = await browser.load(`${ctx.daemon.origin}/a/${artifact.id}`, { ready: `!!document.querySelector(${J(SHARE_BUTTON)})`, ignore: IGNORE });
    await page.evaluate(`document.querySelector(${J(SHARE_BUTTON)}).click()`);
    assert.ok(await page.waitFor(`!!document.querySelector('[data-share-targets] [data-share-card="official"]')`, 15000), await body(page));
    return page;
  };
  const body = page => page.evaluate('document.body.innerText');
  const text = (page, selector) => page.evaluate(`${q(selector)}?.textContent ?? null`);
  const click = (page, selector) => page.evaluate(`${q(selector)}.click()`);
  const shared = (page, site) => page.evaluate(`${q(inCard(site))}?.dataset.shared ?? null`);
  /** Opens a card by its row, as a person does (every card starts closed): one not shared yet that can be shared goes straight to its confirmation. */
  const openCardOf = async (page, site) => {
    if ((await page.evaluate(`${q(inCard(site))}.dataset.open`)) !== 'true') await click(page, `[data-share-card-toggle="${site}"]`);
    assert.ok(await page.waitFor(`${q(inCard(site))}.dataset.open === 'true'`, 4000), await body(page));
  };
  /** General access on the official site's card, picked from its menu as a person does. */
  const pickAccess = async (page, label, beforeClick) => {
    // Opened with the mouse, as a person does; also while the Shell's tab is behind the site's sign-in page.
    const trigger = q(inCard('official', 'button[aria-label="General access"]'));
    assert.ok(await page.waitFor(`!!${trigger}`, 10000), `no General access: ${await body(page)}`);
    await clickOn(page, trigger, 'General access');
    assert.ok(await page.waitFor(`!!${byText(label)}`, 5000), `no ${label} in the menu: ${await body(page)}`);
    await new Promise(done => setTimeout(done, 250));
    await beforeClick?.();
    await clickOn(page, byText(label), label);
  };

  before(async () => {
    const tmp = tmpDir('shell-share-live');
    ctx.tmp = tmp;
    ctx.home = path.join(tmp, 'home');
    ctx.workspace = path.join(tmp, 'workspace');
    fs.mkdirSync(ctx.home, { recursive: true });
    fs.mkdirSync(ctx.workspace, { recursive: true });
    fs.writeFileSync(path.join(ctx.home, 'settings.json'), JSON.stringify({ homeWorkspace: path.join(tmp, 'home-workspace') }));
    const { FakeHost } = await import('../packages/daemon/test/fake-host.ts');
    // The live artifacts' origin: lets this computer change sharing (`share`), links only for people signed in.
    ctx.host = await new FakeHost().start();
    ctx.host.share = true;
    ctx.host.guests = false;
    ctx.host.pages = true;
    ctx.service = await startFakeShareServer({
      user: { id: 'u_pat', name: 'Pat' },
      discovery: origin => ({
        open_artifacts: 1,
        site: { name: 'Open Artifacts', account_url: `${origin}/account` },
        snapshot: { protocol: 1, api: `${origin}/api/v1`, access: ['link'], roles: ['viewer'], copy: true },
        live: { protocol: 1, api: `${ctx.host.url}/api/open-artifacts.link.`, ...LIVE_CAPS },
      }),
    });
    ctx.team = await startFakeShareServer({
      user: { id: 'u_robin', name: 'Robin' },
      discovery: origin => ({ open_artifacts: 1, site: { name: 'Team Share' }, snapshot: { protocol: 1, api: `${origin}/api/v1`, access: ['link'], roles: ['viewer'], copy: true } }),
    });
    for (const name of ['OPEN_ARTIFACTS_EXTRA_TYPES', 'OPEN_ARTIFACTS_SHELL_DIR', 'OPEN_ARTIFACTS_HOME_DIR', 'OPEN_ARTIFACTS_REMOTE', 'OPEN_ARTIFACTS_REMOTE_TOKEN', 'OPEN_ARTIFACTS_HARNESS', 'OPEN_ARTIFACTS_SESSION', 'OPEN_ARTIFACTS_TRUST_PROJECTS', 'OPEN_ARTIFACTS_OFFICIAL_SITE', 'OPEN_ARTIFACTS_DEFAULT_SITE']) delete process.env[name];
    const port = await freePort();
    Object.assign(process.env, {
      OPEN_ARTIFACTS_HOME: ctx.home,
      OPEN_ARTIFACTS_USER_TYPES: path.join(tmp, 'types'),
      OPEN_ARTIFACTS_INSTALLED_TYPES: path.join(tmp, 'installed-types'),
      OPEN_ARTIFACTS_TYPE_SERVER_HOME: path.join(tmp, 'servers'),
      OPEN_ARTIFACTS_PORT: String(port),
      OPEN_ARTIFACTS_OFFICIAL_SITE_URL: ctx.service.origin,
    });
    const { startDaemon } = await import('../packages/daemon/src/daemon.ts');
    ctx.daemon = await startDaemon({ port, idleMs: 0, quiet: true, browse: null, harnessCli: async () => [] });
    // A third site, added and signed in as the command line does.
    const started = await ok('sites.add', { url: ctx.team.origin, name: 'team', browse: false });
    await approveService(ctx.team);
    let done;
    do done = await ok('sites.add.wait', { site: started.site, ms: 5000 });
    while (done.status === 'pending');
    ctx.liveDeck = await make('Harbour board');
    ctx.turned = await make('Ferry times');
    ctx.paid = await make('Pier log');
    ctx.browser = await launch({ width: 1280, height: 1000 });
  });

  after(async () => {
    await ctx.page?.close().catch(() => undefined);
    await ctx.browser?.close();
    await ctx.zh?.close();
    await ctx.daemon?.close();
    ctx.host?.close();
    await ctx.service?.close();
    await ctx.team?.close();
    removeTmp(ctx.tmp);
  });

  /** The page in front again: Chrome all but stops the timers of a tab behind another, and the panel asks on one. */
  const shown = async page => {
    await page.cdp('Page.bringToFront');
    return page;
  };

  it('three sites, nothing shared: every card is one row until it is opened', T, async () => {
    const page = await openPanel(ctx.liveDeck);
    try {
      assert.deepEqual(await page.evaluate(`[...document.querySelectorAll('[data-share-targets] > [data-share-card]')].map(c => [c.dataset.shareCard, c.dataset.open])`), [
        ['local', 'false'],
        ['official', 'false'],
        ['team', 'false'],
      ]);
      // A page cannot be shared on the network: one row that says why, no Share.
      assert.equal(await text(page, inCard('local', '[data-share-summary]')), 'Can’t be shared on the network yet: Page stays on this computer');
      assert.equal(await page.evaluate(`!!${q('[data-share-begin="local"]')}`), false);
      // The third: its name, its state, Share; nothing else until it is opened.
      assert.match(await text(page, inCard('team')), /Team Share/);
      assert.ok(await page.evaluate(`!!${q(inCard('team', '[data-share-begin="team"]'))}`), 'a Share button on the row');
      assert.equal(await page.evaluate(`!!${q(inCard('team', '[data-share-card-body]'))}`), false);
      // The official site's card, not shared: its own name read afresh, its state in the row, no access, role or Copy link.
      assert.equal(await text(page, inCard('official', '[data-share-name]')), 'Open Artifacts');
      assert.equal(await page.evaluate(`!!${q(inCard('official', '[data-share-card-body]'))}`), false);
      assert.equal(await page.evaluate(`document.querySelectorAll(${J(`${inCard('official', '[data-share-role]')}, ${inCard('official', '[data-share-copy]')}`)}).length`), 0);
      // Opened and closed by the person: kept while the panel is open (across its polls). The third is signed in, so
      // opening it is the one step: its confirmation is there, with no Share… to press first; closing takes it away.
      await click(page, '[data-share-card-toggle="team"]');
      assert.ok(await page.waitFor(`${q(inCard('team'))}.dataset.open === 'true'`, 4000));
      assert.ok(await page.waitFor(`!!${q(inCard('team', '[data-share-confirm="snapshot"]'))}`, 15000), await body(page));
      assert.equal(await page.evaluate(`!!${q(inCard('team', '[data-share-start]'))}`), false);
      await new Promise(done => setTimeout(done, 4500));
      assert.equal(await page.evaluate(`${q(inCard('team'))}.dataset.open`), 'true');
      assert.equal(await page.evaluate(`!!${q(inCard('team', '[data-share-confirm]'))}`), true, 'the confirmation stays across the panel’s polls');
      await click(page, '[data-share-card-toggle="team"]');
      assert.ok(await page.waitFor(`${q(inCard('team'))}.dataset.open === 'false'`, 4000));
      // Opened again, then Cancel: the way back is one sentence and Share… (it does not ask again by itself).
      await click(page, '[data-share-card-toggle="team"]');
      assert.ok(await page.waitFor(`!!${q(inCard('team', '[data-share-confirm]'))}`, 15000), await body(page));
      await page.evaluate(`[...document.querySelectorAll(${J(inCard('team', '[data-share-confirm] button'))})].find(b => b.textContent.trim() === 'Cancel').click()`);
      assert.ok(await page.waitFor(`!!${q(inCard('team', '[data-share-start="team"]'))}`, 4000), await body(page));
      assert.equal(await page.evaluate(`!!${q(inCard('team', '[data-share-confirm]'))}`), false);
      await click(page, '[data-share-card-toggle="team"]');
      assert.ok(await page.waitFor(`${q(inCard('team'))}.dataset.open === 'false'`, 4000));
      await panelShot(page, 'calm-three-sites.png');
      assert.deepEqual(page.problems, []);
    } finally {
      await page.close();
    }
  });

  it('the two-way card: both ways with a line each; live is a second approval at its own origin', T, async () => {
    const page = await openPanel(ctx.liveDeck);
    ctx.page = page;
    await openCardOf(page, 'official');
    assert.ok(await page.waitFor(`!!${q(inCard('official', '[data-share-sync-choice]'))}`, 10000), await body(page));
    assert.deepEqual(await page.evaluate(`[...document.querySelectorAll(${J(inCard('official', '[data-share-sync-option]'))})].map(o => o.innerText.split('\\n'))`), [
      ['The version I update', 'You send a version, people see that version'],
      ['Live', 'People comment and edit together on the site; your computer keeps a copy that syncs with it'],
    ]);
    // Signed in for snapshots first, from the card.
    await click(page, '[data-share-signin="official"]');
    await approveService(ctx.service);
    // Signed in from the open card: its confirmation, with no Share… to press first.
    assert.ok(await page.waitFor(`!!${q('[data-share-confirm="snapshot"]')}`, 15000), await body(page));
    assert.equal(await page.evaluate(`!!${q('[data-share-start="official"]')}`), false);
    // Live: a second approval, at the live origin (the snapshot's confirmation goes with the pick).
    await click(page, '[data-share-sync-option="live"]');
    assert.ok(await page.waitFor(`!${q('[data-share-confirm]')}`, 4000), 'the other way’s confirmation is gone');
    const host = new URL(ctx.host.url).host;
    assert.ok(await page.waitFor(`${q(inCard('official', '[data-share-signin-second="true"]'))}?.textContent.includes(${J(host)})`, 5000), await body(page));
    await panelShot(page, 'two-way-unshared-second-approval.png');
    await click(page, '[data-share-signin="official"]');
    assert.ok(await page.waitFor(`${q('[data-share-code="official"] .font-medium')}?.textContent.includes(${J(ctx.host.url)})`, 10000), await text(page, '[data-share-code="official"]'));
    await approveHost();
    // Signed in for live too: its confirmation, at once.
    assert.ok(await page.waitFor(`!!${q('[data-share-confirm="live"]')}`, 15000), await body(page));
    assert.equal(await page.evaluate(`!!${q('[data-share-start="official"]')}`), false);
    await panelShot(page, 'two-way-unshared.png');
    // Signed in for each way, as different people there: on the card's settings page (its gear), and Back returns to
    // the card with its confirmation.
    await clickOn(page, q('[data-share-card-settings="official"]'), 'the settings gear');
    assert.ok(await page.waitFor(`${q('[data-share-account="official"]')}?.textContent.includes('Pat') && ${q('[data-share-account="official"]')}?.textContent.includes('Kim')`, 10000), await text(page, '[data-share-account="official"]'));
    await panelShot(page, 'two-way-settings.png');
    await clickOn(page, q('[data-share-settings-back]'), 'Back');
    assert.ok(await page.waitFor(`!${q('[data-share-card-settings-page]')} && !!${q('[data-share-confirm="live"]')}`, 8000), await body(page));
  });

  it('Settings → Sharing on the home page: one account line per way, as they are different people', T, async () => {
    const home = await ctx.browser.load(`${ctx.daemon.origin}/#settings/sharing`, {
      ready: "!!document.querySelector('[data-testid=sharing-settings][data-state=ready] .oa-set-site[data-site=official]')",
      ignore: IGNORE,
    });
    try {
      const lines = `[...document.querySelectorAll('.oa-set-site[data-site=official] [data-site-account]')].map(e => e.textContent)`;
      assert.ok(await home.waitFor(`${lines}.length === 2`, 10000), await home.evaluate('document.body.innerText'));
      const [snapshot, live] = await home.evaluate(lines);
      assert.equal(snapshot, 'The version I update: signed in as Pat');
      assert.match(live, /^Live: signed in as Kim/);
      // Signed in both ways: no second sign-in to offer.
      assert.equal(await home.evaluate(`!!document.querySelector('.oa-set-site[data-site=official] [data-site-second-signin]')`), false);
      if (shots.dir) {
        const { data } = await home.cdp('Page.captureScreenshot', { format: 'png' });
        fs.mkdirSync(shots.dir, { recursive: true });
        fs.writeFileSync(path.join(shots.dir, 'home-two-accounts.png'), Buffer.from(data, 'base64'));
      }
    } finally {
      await home.close();
      await ctx.page.cdp('Page.bringToFront');
    }
  });

  it('shares live where only people signed in can open it: “Anyone signed in with the link”', T, async () => {
    const page = await shown(ctx.page);
    assert.equal(await page.evaluate(`${q('[data-share-sync-option="live"]')}.getAttribute('aria-checked')`), 'true');
    assert.ok(await page.waitFor(`!!${q('[data-share-confirm="live"]')}`, 15000), await body(page));
    assert.match(await text(page, '[data-share-confirm-signed-in]'), /Only people signed in to Open Artifacts can open it with the link/);
    await click(page, '[data-share-confirm-ok]');
    assert.ok(await page.waitFor(`${q(inCard('official'))}?.dataset.shared === 'live'`, 30000), await body(page));
    assert.ok(ctx.host.artifacts.has(ctx.liveDeck.id));
    // Its access is changed from here: anyone signed in with the link.
    assert.ok(await page.waitFor(`!!${q(inCard('official', '[aria-label="General access"]'))}`, 15000), await body(page));
    await pickAccess(page, 'Anyone signed in with the link');
    assert.ok(await page.waitFor(`${q(inCard('official', '[data-share-access]'))}?.dataset.shareAccess === 'link'`, 15000), await body(page));
    assert.equal(ctx.host.sharing.get(ctx.liveDeck.id)?.access, 'link');
    assert.match(await text(page, inCard('official', '[data-share-access]')), /^Anyone signed in with the link/);
    // One Copy link under general access, for the role picked beside it (Can view to start with); the line beside it
    // says who the link lets in, and that they must sign in first.
    assert.equal(await page.evaluate(`${q(inCard('official', '[data-share-role]'))}?.dataset.shareRole`), 'viewer');
    assert.equal(await page.evaluate(`${q(inCard('official', '[data-share-copy]'))}?.dataset.shareCopyRole`), 'viewer');
    assert.match(await text(page, inCard('official', '[data-share-copy-line]')), /^People with this link can view/);
    assert.match(await text(page, inCard('official', '[data-share-copy-line]')), /People must sign in to Open Artifacts to open the link\.$/);
    await panelShot(page, 'two-way-shared-live.png');
    const viewer = ctx.host.sharing.get(ctx.liveDeck.id).links.viewer;
    assert.equal(viewer.on, true);
    await page.evaluate(`Object.defineProperty(navigator.clipboard, 'writeText', { configurable: true, value: async text => { window.copied = text } })`);
    // Closed, the card's row has Copy link; open, its footer has it (and the row's goes).
    const rowCopy = `[...${q(inCard('official'))}.querySelectorAll('button')].find(el => el.textContent.trim() === 'Copy link' && !el.closest('[data-share-card-body]'))`;
    const footerCopy = q(inCard('official', '[data-share-copy-button] button'));
    const toggle = '[data-share-card-toggle="official"]';
    for (const open of [false, true]) {
      const copy = open ? footerCopy : rowCopy;
      await click(page, toggle);
      assert.ok(await page.waitFor(`${q(inCard('official'))}.dataset.open === '${open}' && !!(${copy})`, 6000));
      if (open) assert.equal(await page.evaluate(`!!(${rowCopy})`), false, 'the row has no Copy link while the card is open');
      await page.evaluate(`window.copied = ''; (${copy}).click()`);
      assert.ok(await page.waitFor('!!window.copied', 5000));
      assert.ok((await page.evaluate('window.copied')) === ctx.host.url + '/s/' + viewer.token, 'only the viewer invitation');
    }
  });

  it('scope_missing: “Sign in again to manage access from here”, and its button signs in again', T, async () => {
    const page = await shown(ctx.page);
    const scopes = new Map(ctx.host.scopes);
    const before = ctx.host.shareChanges.length;
    // The site takes the scope away while the menu is open (once the daemon reads that, the menu would go).
    await pickAccess(page, 'Restricted', () => {
      for (const key of ctx.host.scopes.keys()) ctx.host.scopes.set(key, ['link']);
    });
    assert.ok(await page.waitFor(`${q('[data-share-error="official"]')}?.dataset.shareErrorAction === 'reconnect'`, 15000), await body(page));
    assert.equal(ctx.host.shareChanges.length, before, 'nothing changed on the site');
    assert.match(await text(page, '[data-share-error="official"]'), /^Sign in again to manage access from here\./);
    await panelShot(page, 'scope-missing.png');
    for (const [key, value] of scopes) ctx.host.scopes.set(key, value);
    await click(page, '[data-share-signin-again="official"]');
    assert.ok(await page.waitFor(`!!${q('[data-share-code="official"]')}`, 10000), await body(page));
    await approveHost();
    assert.ok(await page.waitFor(`!${q('[data-share-code="official"]')} && !${q('[data-share-error="official"]')}`, 15000), await body(page));
    // Its access changes from here again.
    await pickAccess(page, 'Restricted');
    assert.ok(await page.waitFor(`${q(inCard('official', '[data-share-access]'))}?.dataset.shareAccess === 'restricted'`, 15000), await body(page));
    // The page stays open: opened now, this computer would go to the artifact's web address on the site.
    assert.deepEqual(page.problems, []);
  });

  it('a snapshot turned live: one confirmation, then one live card with the earlier link; and back', T, async () => {
    await ok('shares.start', { id: ctx.turned.id, site: 'official', sync: 'snapshot' });
    const snapshotUrl = ctx.daemon.store.require(ctx.turned.id).share.url;
    const page = await openPanel(ctx.turned);
    try {
      assert.ok(await page.waitFor(`${q(inCard('official'))}?.dataset.shared === 'snapshot'`, 10000), await body(page));
      // A shared card is one row too: its state is in the row (and on the Share button), the rest when it is opened.
      assert.equal(await page.evaluate(`${q(inCard('official'))}.dataset.open`), 'false');
      assert.equal(await page.evaluate(`!!${q(inCard('official', '[data-share-card-body]'))}`), false);
      await openCardOf(page, 'official');
      await click(page, '[data-share-sync-option="live"]');
      assert.ok(await page.waitFor(`!!${q('[data-share-convert="live"]')}`, 15000), await body(page));
      const lines = await page.evaluate(`[...document.querySelectorAll('[data-share-convert-lines] li')].map(l => l.textContent)`);
      assert.deepEqual(lines, [
        'It is published to Open Artifacts. This folder stays, as a copy that syncs with it.',
        `The link people have now, ${snapshotUrl}, will lead to the live artifact. Its automatic updates stop.`,
        'People need to sign in to Open Artifacts to open it.',
      ]);
      await panelShot(page, 'convert-to-live.png');
      await click(page, '[data-share-convert-ok="live"]');
      assert.ok(await page.waitFor(`${q(inCard('official'))}?.dataset.shared === 'live'`, 30000), await body(page));
      // One card: live, with the earlier link that leads to it, to copy.
      assert.equal(await page.evaluate(`document.querySelectorAll('[data-share-card="official"]').length`), 1);
      assert.ok(await page.waitFor(`${q('[data-share-redirected]')}?.dataset.shareRedirected === ${J(snapshotUrl)}`, 10000), await body(page));
      assert.match(await text(page, '[data-share-redirected]'), /The earlier link leads here/);
      assert.equal(ctx.service.shares.get(ctx.daemon.store.require(ctx.turned.id).share.id)?.live_url, ctx.daemon.store.require(ctx.turned.id).remote.url);
      assert.equal(await page.evaluate(`!!${q('[data-share-warnings="official"]')}`), false);
      await panelShot(page, 'converted-live.png');

      // Back into the version I update.
      await click(page, '[data-share-sync-option="snapshot"]');
      assert.ok(await page.waitFor(`!!${q('[data-share-convert="snapshot"]')}`, 15000), await body(page));
      assert.deepEqual(await page.evaluate(`[...document.querySelectorAll('[data-share-convert-lines] li')].map(l => l.textContent)`), [
        'The latest is brought from Open Artifacts first.',
        `It is sent as a new version of ${snapshotUrl}, which stops leading to the live artifact.`,
        'The live artifact is taken off Open Artifacts: its comments there, its comment and edit links, and the people it was shared with go with it.',
      ]);
      await panelShot(page, 'convert-to-snapshot.png');
      await click(page, '[data-share-convert-ok="snapshot"]');
      assert.ok(await page.waitFor(`${q(inCard('official'))}?.dataset.shared === 'snapshot'`, 30000), await body(page));
      assert.equal(ctx.daemon.store.require(ctx.turned.id).remote, null);
      assert.equal(ctx.host.artifacts.has(ctx.turned.id), false);
      assert.ok(await page.waitFor(`${q(inCard('official'))}?.dataset.shareAddress === ${J(snapshotUrl)}`, 10000), await body(page));
      assert.deepEqual(page.problems, []);
    } finally {
      await page.close();
    }
  });

  it('a failure turning it live says where it stopped, and the card stays as it is', T, async () => {
    const page = await openPanel(ctx.turned);
    try {
      assert.ok(await page.waitFor(`${q(inCard('official'))}?.dataset.shared === 'snapshot'`, 10000), await body(page));
      await openCardOf(page, 'official');
      // The service is older for one request: the live share stands, said as a warning, not an error.
      const shareId = ctx.daemon.store.require(ctx.turned.id).share.id;
      ctx.service.failNext('PATCH', new RegExp(`/api/v1/shares/${shareId}$`), { status: 400, code: 'invalid_request', message: 'Unknown field: live_url.' });
      await click(page, '[data-share-sync-option="live"]');
      assert.ok(await page.waitFor(`!!${q('[data-share-convert="live"]')}`, 15000), await body(page));
      await click(page, '[data-share-convert-ok="live"]');
      assert.ok(await page.waitFor(`!!${q('[data-share-warnings="official"]')}`, 30000), await body(page));
      // The page's own sentence for the warning's code (`warningDetails`).
      assert.equal(await text(page, '[data-share-warnings="official"]'), 'Done, with one thing left: The site’s share service cannot point the old link to the live artifact: the live share stands, and the old link still opens the snapshot.');
      assert.equal(await page.evaluate(`!!${q('[data-share-error="official"]')}`), false);
      assert.equal(await shared(page, 'official'), 'live');
      // Back, with the latest not to be had from the site: it stops before anything changed, and says so.
      ctx.host.setOffline(true);
      await click(page, '[data-share-sync-option="snapshot"]');
      assert.ok(await page.waitFor(`!!${q('[data-share-convert="snapshot"]')}`, 15000), await body(page));
      await click(page, '[data-share-convert-ok="snapshot"]');
      assert.ok(await page.waitFor(`!!${q('[data-share-error="official"]')}`, 30000), await body(page));
      ctx.host.setOffline(false);
      // Where it stopped, in the page's words (the refusal's `current`), and the daemon's sentence.
      assert.match(await text(page, '[data-share-error="official"]'), /^It stopped at reading the latest from the site: .*Nothing was changed/);
      assert.equal(await shared(page, 'official'), 'live');
      // The same again, once the site answers: done.
      await click(page, '[data-share-sync-option="snapshot"]');
      assert.ok(await page.waitFor(`!!${q('[data-share-convert="snapshot"]')}`, 15000), await body(page));
      await click(page, '[data-share-convert-ok="snapshot"]');
      assert.ok(await page.waitFor(`${q(inCard('official'))}?.dataset.shared === 'snapshot'`, 30000), await body(page));
    } finally {
      await page.close();
    }
  });

  it('a canvas shared live, one screen playing: a QR code and a preview link of that screen', T, async () => {
    const root = path.join(ctx.workspace, 'checkout');
    fs.mkdirSync(root, { recursive: true });
    copyFixture('design', root);
    const file = path.join(root, 'project', 'canvas.json');
    const canvas = JSON.parse(fs.readFileSync(file, 'utf8'));
    canvas.boards['Main.dc.html'].is_interactive = true;
    fs.writeFileSync(file, J(canvas));
    const made = await ctx.daemon.tools.call('Artifact', { action: 'adopt', folder: root, type_url: 'open-artifacts://type/design' }, { harness: 'e2e-share-live', session: 's1', workspace: ctx.workspace });
    assert.equal(made.error, undefined, J(made.error));
    const { id } = ctx.daemon.store.require(made.url);
    // The site as a phone reaches it: the panel hears its links at a public name while `window.publicSite` is set.
    const published = `(() => {
      const fetched = window.fetch;
      window.publicSite = true;
      window.fetch = async (input, init) => {
        const response = await fetched(input, init);
        if (!window.publicSite || !/\\/api\\/open-artifacts\\.shares\\b/.test(String(input?.url ?? input)) || !response.ok) return response;
        return new Response((await response.text()).replaceAll(${J(`${ctx.host.url}/s/`)}, 'https://live.example/s/'), { status: 200, headers: { 'content-type': 'application/json' } });
      };
    })()`;
    // Opened before it is shared: afterwards this computer goes to its web address on the site.
    const page = await ctx.browser.load(`${ctx.daemon.origin}/a/${id}#play-main`, { ready: `!!document.querySelector(${J(SHARE_BUTTON)})`, ignore: IGNORE, beforeLoad: published });
    try {
      assert.ok(await page.waitFor(`!!${q('[data-play-control="back"]')}`, 20000), 'the address plays the screen');
      await ok('shares.start', { id, site: 'official', sync: 'live', access: 'link', role: 'viewer' });
      const links = Object.fromEntries(Object.entries(ctx.host.sharing.get(id).links).map(([role, link]) => [role, `https://live.example/s/${link.token}`]));
      await page.evaluate(`document.querySelector(${J(SHARE_BUTTON)}).click()`);
      assert.ok(await page.waitFor(`${q(inCard('official'))}?.dataset.shared === 'live'`, 15000), await body(page));
      await openCardOf(page, 'official');
      await page.evaluate(`Object.defineProperty(navigator.clipboard, 'writeText', { configurable: true, value: async text => { window.copied = text } })`);
      const items = `[...document.querySelectorAll('[data-share-menu] [data-share-item]')].map(e => e.dataset.shareItem)`;
      const more = async () => {
        await clickOn(page, q(inCard('official', '[data-share-copy-more]')), 'More');
        assert.ok(await page.waitFor(`${items}.length > 0`), await body(page));
        return page.evaluate(items);
      };
      // Asked of the Shell alone: `waitFor` takes any frame's answer, and the editor's frame never has these.
      const gone = async (selector, what, ms = 5000) => assert.ok(await until(() => page.evaluate(`!${q(selector)}`), ms), what);
      const pick = async key => {
        await clickOn(page, q(`[data-share-menu] [data-share-item=${key}]`), key);
        await gone('[data-share-menu]', `the menu stays after ${key}`);
      };
      const copied = async (what, address) => assert.ok(await page.waitFor(`window.copied === ${J(address)}`, 5000), `${what}: ${await page.evaluate('window.copied')}`);
      assert.ok(await page.waitFor(`${q(inCard('official', '[data-share-role]'))}?.dataset.shareRole === 'viewer'`, 15000), await body(page));
      const offered = await more();
      assert.ok(offered.includes('qr') && offered.includes('preview'), `a QR code and a preview link: ${offered}`);
      await pick('preview');
      await copied('Copy preview link', `${links.viewer}#preview-main`);
      await more();
      await pick('qr');
      const code = role => `${q(`[data-share-qr=${role}] svg`)}?.dataset.shareQrCode`;
      assert.ok(await page.waitFor(`${code('viewer')} === ${J(`${links.viewer}#preview-main`)}`), `the QR code opens the preview: ${await page.evaluate(code('viewer'))}`);
      await panelShot(page, 'live-card-qr.png');
      await clickOn(page, q(inCard('official', '[data-share-copy-button] button')), 'Copy link');
      await copied('Copy link', links.viewer);
      // Another role's code is what Copy link copies for it: the invitation alone.
      await ok('shares.settings', { id, site: 'official', sharing: { links: { commenter: true } } });
      await clickOn(page, q(inCard('official', '[data-share-role]')), 'the role picker');
      await pick('commenter');
      assert.ok(await page.waitFor(`${code('commenter')} === ${J(links.commenter)}`, 10000), `a commenter's QR code: ${await page.evaluate(code('commenter'))}`);
      assert.equal((await more()).includes('preview'), false, 'no preview link for a commenter');
      await page.press('Escape');
      await gone('[data-share-menu]', 'Escape closes the menu');
      // At its real address, on this computer alone, there is nothing for a phone to open.
      await page.evaluate('window.publicSite = false');
      await gone('[data-share-qr]', 'no QR code of an address only this computer has', 15000);
      assert.equal((await more()).includes('qr'), false);
      assert.deepEqual(page.problems, []);
    } finally {
      await page.close();
    }
  });

  it('upgrade_required on sharing live with a plan without it: the sentence and Upgrade', T, async () => {
    const page = await openPanel(ctx.paid);
    try {
      // Signed in for both ways, it opens on live: its confirmation is the first thing the card shows.
      await openCardOf(page, 'official');
      assert.ok(await page.waitFor(`!!${q('[data-share-confirm="live"]')}`, 15000), await body(page));
      assert.equal(await page.evaluate(`!!${q('[data-share-start="official"]')}`), false);
      // Picking the other way takes this confirmation away and brings that way's, and back.
      await click(page, '[data-share-sync-option="snapshot"]');
      assert.ok(await page.waitFor(`!!${q('[data-share-confirm="snapshot"]')} && !${q('[data-share-confirm="live"]')}`, 15000), await body(page));
      await click(page, '[data-share-sync-option="live"]');
      assert.ok(await page.waitFor(`!!${q('[data-share-confirm="live"]')} && !${q('[data-share-confirm="snapshot"]')}`, 15000), await body(page));
      // The plan changes while the confirmation is open.
      const upgrade = { url: `${ctx.service.origin}/upgrade`, live: true };
      ctx.host.capabilities = { live: null, upgrade };
      await ok('sites', undefined, { fresh: '1' });
      await click(page, '[data-share-confirm-ok]');
      assert.ok(await page.waitFor(`${q('[data-share-error="official"]')}?.dataset.shareErrorAction === 'upgrade'`, 15000), await body(page));
      assert.match(await text(page, '[data-share-error="official"]'), /^Sharing live on Open Artifacts needs another plan\. Upgrade$/);
      assert.equal(await page.evaluate(`${q('[data-share-upgrade="error"]')}.href`), upgrade.url);
      assert.equal(ctx.host.artifacts.has(ctx.paid.id), false);
      // Live is greyed now, with why and Upgrade.
      assert.ok(await page.waitFor(`${q('[data-share-sync-option="live"]')}?.dataset.shareStanding === 'upgrade'`, 10000), await body(page));
      await panelShot(page, 'upgrade-required.png');
      assert.deepEqual(page.problems, []);
    } finally {
      await page.close();
    }
  });

  it('the plan ended: the site keeps a live share read-only; Upgrade, or turn it back into a snapshot', T, async () => {
    // The Shell opened before it was shared live (opened now, it would go to the site); its panel asks again every few seconds.
    const page = await shown(ctx.page);
    try {
      assert.ok(await page.waitFor(`!!${q('[data-share-locked-notice="upgrade_required"]')}`, 15000), await body(page));
      assert.match(await text(page, '[data-share-locked-notice]'), /^Open Artifacts keeps it read-only/);
      assert.match(await text(page, '[data-share-locked-message]'), /keeps it read-only/);
      assert.ok(await page.evaluate(`!!${q('[data-share-locked-upgrade="official"]')}`), 'Upgrade');
      await panelShot(page, 'locked-notice.png');
      await click(page, '[data-share-locked-back="official"]');
      assert.ok(await page.waitFor(`!!${q('[data-share-convert="snapshot"]')}`, 15000), await body(page));
      // It never was a snapshot: a new link.
      assert.match(await text(page, '[data-share-convert-lines]'), /at a new link/);
      await click(page, '[data-share-convert-ok="snapshot"]');
      assert.ok(await page.waitFor(`${q(inCard('official'))}?.dataset.shared === 'snapshot'`, 30000), await body(page));
      assert.equal(await page.evaluate(`!!${q('[data-share-locked-notice]')}`), false);
      assert.equal(ctx.host.artifacts.has(ctx.liveDeck.id), false);
      assert.deepEqual(page.problems, []);
    } finally {
      await page.close();
      ctx.page = null;
    }
  });

  it('in Chinese: the two ways, the locked line and the conversion', T, async () => {
    // Live again on the site: the panel in Chinese.
    ctx.host.capabilities = null;
    await ok('sites', undefined, { fresh: '1' });
    const other = await make('Quay notes');
    ctx.zh = await launch({ width: 1280, height: 1000, args: ['--lang=zh-CN', '--accept-lang=zh-CN'] });
    let page = await openPanel(other, ctx.zh);
    try {
      assert.equal(await page.evaluate('navigator.language'), 'zh-CN');
      await openCardOf(page, 'official');
      assert.ok(await page.waitFor(`!!${q(inCard('official', '[data-share-sync-choice]'))}`, 10000), await body(page));
      assert.deepEqual(await page.evaluate(`[...document.querySelectorAll('[data-share-sync-option] .font-medium')].map(e => e.textContent)`), ['我更新的版本', '实时']);
      await panelShot(page, 'zh-two-way-unshared.png');
    } finally {
      await page.close();
    }
    await ok('shares.start', { id: other.id, site: 'official', sync: 'snapshot' });
    page = await openPanel(other, ctx.zh);
    try {
      await openCardOf(page, 'official');
      await click(page, '[data-share-sync-option="live"]');
      assert.ok(await page.waitFor(`!!${q('[data-share-convert="live"]')}`, 15000), await body(page));
      assert.equal(await text(page, '[data-share-convert="live"] .font-medium'), '改为实时？');
      await panelShot(page, 'zh-convert-to-live.png');
      assert.deepEqual(page.problems, []);
    } finally {
      await page.close();
    }
  });
});
