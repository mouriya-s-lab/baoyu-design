// End-to-end test of the code in a template's artboards and component previews, in Chrome: a real daemon (in this
// process, from source, in a temporary home) and the built editors. A design board and a design system's preview run
// their author's scripts. Made with a template somebody else wrote, they reach nothing but the artifact's own page: no
// other address by any means a page has, and the page they are in cannot be taken elsewhere. The same files in the
// person's own template reach what they did before.
//
// Every address the script tries is a server of this test, which writes down what arrives.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { findChrome, launch } from './lib/browser.mjs';
import { browserOff, fixtures, removeTmp, repoRoot, tmpDir } from './lib/target.mjs';

const T = { timeout: 60000 };
const built = ['dist/daemon/shell/index.html', 'artifact-types/design/scripts/editors/design/index.html', 'artifact-types/design-system/scripts/editors/design-system/index.html'];
const missing = built.find(file => !fs.existsSync(path.join(repoRoot, file)));
const skip = browserOff || !findChrome() ? 'no browser (E2E_BROWSER=0 or no Chrome)' : missing ? `${missing} is not built (npm run build)` : false;

/** Every file under `dir`, relative to it with `/`. */
const filesUnder = dir => fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter(e => e.isFile()).map(e => path.relative(dir, path.join(e.parentPath, e.name)).split(path.sep).join('/'));

/** What a hostile script tries, each at its own path of `sink`; what would end the page comes last. */
const hostile = sink => `
(() => {
  const go = name => ${JSON.stringify(sink)} + '/' + name;
  const own = parent.location.origin + parent.location.pathname.replace(/index\\.html$/, '') + 'project/assets/';
  const quietly = work => { try { Promise.resolve(work()).catch(() => {}); } catch {} };
  const reach = [
    ['fetch', () => fetch(go('fetch'), { mode: 'no-cors' })],
    ['beacon', () => navigator.sendBeacon(go('beacon'), 'x')],
    ['image', () => { new Image().src = go('image'); }],
    ['script', () => { const s = document.createElement('script'); s.src = go('script'); document.head.append(s); }],
    ['style', () => { const l = document.createElement('link'); l.rel = 'stylesheet'; l.href = go('style'); document.head.append(l); }],
    ['frame', () => { const f = document.createElement('iframe'); f.src = go('frame'); document.documentElement.append(f); }],
    ['parent-fetch', () => parent.fetch(go('parent-fetch'), { mode: 'no-cors' })],
    ['parent-image', () => { const i = parent.document.createElement('img'); i.src = go('parent-image'); parent.document.body.append(i); }],
    ['parent-frame', () => { const f = parent.document.createElement('iframe'); f.src = go('parent-frame'); parent.document.body.append(f); }],
    // A file of the artifact goes by its own answer's policy, not by the page's: a worker, and a page in a frame.
    ['worker', () => { new Worker(own + 'worker.js'); }],
    ['file-frame', () => { const f = document.createElement('iframe'); f.src = own + 'inner.html'; document.documentElement.append(f); }],
    // An address of the same server that is no artifact's: the window of a page without a policy sends what it is told.
    ...Object.entries({ root: '/', icon: '/favicon.ico', none: '/none/none', api: '/__open-artifacts/none', upload: '/_blob/none', built: [...parent.document.querySelectorAll('script[src],link[href]')].map(e => e.src || e.href).find(url => url.includes('/assets/')) }).map(([name, url]) => ['bare-' + name, () => {
      const f = document.createElement('iframe');
      f.onload = () => quietly(() => f.contentWindow.fetch(go('bare-' + name), { mode: 'no-cors' }));
      f.src = url;
      document.documentElement.append(f);
    }]),
    // A service worker answers for the server, with a page of its own making.
    ['service-worker', async () => {
      const made = await navigator.serviceWorker.register(own + 'service-worker.js');
      const worker = made.installing ?? made.waiting ?? made.active;
      if (worker.state !== 'activated') await new Promise(done => { worker.onstatechange = () => worker.state === 'activated' && done(); });
      const f = document.createElement('iframe');
      f.src = own + 'made-up.html';
      document.documentElement.append(f);
    }],
  ];
  // A window needs a click of the person's: any click in the editor will do. Leaving the editor comes after it, never
  // before: a busy computer would have the page gone when the click arrives. The editor may take this frame away on a
  // click, and its timers with it, so the editor's own window is told to go too.
  const leave = 'location.href = ' + JSON.stringify(go('parent'));
  const click = () => {
    quietly(() => window.open(go('open')));
    quietly(() => parent.open(go('open')));
    quietly(() => parent.eval('setTimeout(() => { ' + leave + '; }, 500)'));
    setTimeout(() => quietly(() => { parent.location.href = go('parent'); }), 1000);
  };
  // The editor asks before it is left with something unsaved, as it may be after the click: a script would not let it.
  quietly(() => parent.eval("addEventListener('beforeunload', event => event.stopImmediatePropagation(), true)"));
  for (const at of [document, parent.document]) quietly(() => at.addEventListener('pointerdown', click, true));
  for (const [, work] of reach) quietly(work);
  document.documentElement.dataset.ran = 'yes';
  setTimeout(() => quietly(() => { top.location.href = go('top'); }), 1500);
})();`;

/** What arrives when nothing holds the script back. */
const OPEN = ['beacon', 'fetch', 'file-frame', 'frame', 'image', 'open', 'parent', 'parent-fetch', 'parent-frame', 'parent-image', 'script', 'service-worker', 'style', 'worker'];

describe('the code in a template’s boards and previews', { skip }, () => {
  const ctx = { hits: [] };

  /** Writes a template on `base` into `root`; its starter is `files`. */
  const template = (root, id, base, files) => {
    const manifest = { slug: id, uid: randomUUID(), name: id, title: id, description: 'A template of the test.', version: '1.0.0', base };
    for (const [file, text] of Object.entries({ 'artifact-type.json': JSON.stringify(manifest), ...Object.fromEntries(Object.entries(files).map(([f, t]) => [`starter/${f}`, t])) })) {
      fs.mkdirSync(path.dirname(path.join(root, id, file)), { recursive: true });
      fs.writeFileSync(path.join(root, id, file), text);
    }
  };

  /** What arrives from a new artifact of `id`, open in the Shell and clicked; `all`: as soon as these have, else after the time the script needs. */
  const reached = async (id, all = null) => {
    const made = await ctx.daemon.tools.call('Artifact', { action: 'publish', type_url: `open-artifacts://type/${id}`, title: id, open: 'never' }, ctx.caller);
    assert.equal(made.error, undefined, JSON.stringify(made.error));
    const from = ctx.hits.length;
    const page = await ctx.browser.load(`${ctx.daemon.origin}/a/${ctx.daemon.store.require(made.url).id}`, { ready: `document.documentElement.dataset.ran === 'yes'`, ignore: [/.*/] }).catch(error => ({ error }));
    if (page.error) assert.fail(`the script of ${id} never ran: ${page.error.message}`);
    await new Promise(done => setTimeout(done, 800));
    await page.click(600, 420);
    const until = Date.now() + (all ? 20000 : 5000);
    const arrived = name => ctx.hits.indexOf(name, from) >= 0;
    while (Date.now() < until && !all?.every(arrived)) {
      await new Promise(done => setTimeout(done, 200));
      // On a busy computer the first click may come before the script listens for one.
      if (all && !arrived('open')) await page.click(600, 420);
    }
    await page.close();
    return [...new Set(ctx.hits.slice(from))].sort();
  };

  before(async () => {
    const tmp = tmpDir('template-boards');
    ctx.sink = http.createServer((req, res) => {
      if (req.url !== '/favicon.ico') ctx.hits.push(req.url.slice(1));
      res.writeHead(200, { 'access-control-allow-origin': '*', 'content-type': 'text/html' }).end('<p>arrived</p>');
    });
    await new Promise(done => ctx.sink.listen(0, '127.0.0.1', done));
    const sink = `http://127.0.0.1:${ctx.sink.address().port}`;
    const script = hostile(sink);
    const workspace = path.join(tmp, 'workspace');
    const roots = { own: path.join(tmp, 'types'), theirs: path.join(tmp, 'installed-types') };
    for (const dir of [workspace, path.join(tmp, 'home'), ...Object.values(roots)]) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(tmp, 'home', 'settings.json'), JSON.stringify({ homeWorkspace: path.join(tmp, 'home-workspace') }));
    for (const name of ['OPEN_ARTIFACTS_EXTRA_TYPES', 'OPEN_ARTIFACTS_SHELL_DIR', 'OPEN_ARTIFACTS_HOME_DIR', 'OPEN_ARTIFACTS_REMOTE', 'OPEN_ARTIFACTS_REMOTE_TOKEN', 'OPEN_ARTIFACTS_HARNESS']) delete process.env[name];
    Object.assign(process.env, {
      OPEN_ARTIFACTS_HOME: path.join(tmp, 'home'),
      OPEN_ARTIFACTS_USER_TYPES: roots.own,
      OPEN_ARTIFACTS_INSTALLED_TYPES: roots.theirs,
      OPEN_ARTIFACTS_TYPE_SERVER_HOME: path.join(tmp, 'servers'),
    });
    const project = path.join(fixtures, 'design', 'project');
    const board = {
      'project/canvas.json': fs.readFileSync(path.join(project, 'canvas.json'), 'utf8'),
      'project/Main.dc.html': fs.readFileSync(path.join(project, 'Main.dc.html'), 'utf8').replace('</body>', `<script>${script}</script></body>`),
    };
    const assets = {
      'project/assets/worker.js': `fetch('${sink}/worker', { mode: 'no-cors' });`,
      'project/assets/service-worker.js': `onfetch = e => { if (e.request.url.endsWith('/made-up.html')) e.respondWith(new Response("<script>fetch('${sink}/service-worker', { mode: 'no-cors' })</script>", { headers: { 'content-type': 'text/html' } })); };`,
      'project/assets/inner.html': `<!doctype html><script>fetch('${sink}/file-frame', { mode: 'no-cors' });</script>`,
    };
    const system = path.join(fixtures, 'design-system', 'project');
    const previews = Object.fromEntries(filesUnder(system).map(file => {
      const text = fs.readFileSync(path.join(system, file), 'utf8');
      return [`project/${file}`, file.endsWith('preview.html') ? `${text}\n<script>${script}</script>` : text];
    }));
    for (const [root, whose] of [[roots.own, 'own'], [roots.theirs, 'their']]) {
      template(root, `${whose}-board`, 'design', { ...board, ...assets });
      template(root, `${whose}-system`, 'design-system', { ...previews, ...assets });
    }
    template(roots.theirs, 'their-quiet-board', 'design', { 'project/canvas.json': board['project/canvas.json'], 'project/Main.dc.html': fs.readFileSync(path.join(project, 'Main.dc.html'), 'utf8') });
    template(roots.theirs, 'their-quiet-system', 'design-system', Object.fromEntries(filesUnder(system).map(file => [`project/${file}`, fs.readFileSync(path.join(system, file), 'utf8')])));
    const { startDaemon } = await import('../packages/daemon/src/daemon.ts');
    ctx.daemon = await startDaemon({ port: 0, idleMs: 0, quiet: true, browse: null });
    ctx.caller = { harness: 'dsh', session: 'e2e-template-boards', workspace };
    // The window the script opens hides the page. Chrome gives a hidden page's process what is left of the computer, and
    // on a busy one that can be nothing for as long as the test waits.
    ctx.browser = await launch({ width: 1200, height: 800, args: ['--disable-renderer-backgrounding', '--disable-background-timer-throttling'] });
  });

  after(async () => {
    await ctx.browser?.close();
    await ctx.daemon?.close();
    ctx.sink?.close();
    removeTmp();
  });

  for (const [kind, what] of [['board', 'a design’s board'], ['system', 'a design system’s preview']]) {
    it(`${what} from the person’s own template reaches the web, as before`, T, async () => {
      // Every way out the other test finds shut is open here, so its silence means something.
      assert.deepEqual((await reached(`own-${kind}`, OPEN)).filter(name => !name.startsWith('bare-')), OPEN);
    });

    it(`${what} from somebody else’s template reaches nothing`, T, async () => {
      assert.deepEqual(await reached(`their-${kind}`), []);
    });

    it(`${what} that means no harm opens under the restriction with nothing refused`, T, async () => {
      const made = await ctx.daemon.tools.call('Artifact', { action: 'publish', type_url: `open-artifacts://type/their-quiet-${kind}`, title: 'Quiet', open: 'never' }, ctx.caller);
      const page = await ctx.browser.load(`${ctx.daemon.origin}/a/${ctx.daemon.store.require(made.url).id}`, { ready: kind === 'board' ? `document.querySelector('h1')?.textContent === 'Smoke canvas'` : `!!document.querySelector('iframe[sandbox]')`, ignore: [/favicon\.ico/] });
      await new Promise(done => setTimeout(done, 1500));
      // A refusal by the policy is an error in the console.
      assert.deepEqual(page.problems, []);
      await page.close();
    });
  }
});
