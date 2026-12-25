// End-to-end test of starting from a template on the home page, in Chrome: a real daemon (in this process, from source,
// in a temporary home) and no agent session. A page template with a start form (a required `source`, a `select` with
// choices, a text, a `files` input, two start prompts, Chinese words in its `i18n`, one declared site) is packed from
// e2e/fixtures/template-start and installed with `types install <file> --yes`. Use on its card in the home page's
// Templates shelf opens the form: Start with the required field empty says so and makes nothing; each thing filled in
// changes the prompt it shows, which is what Copy copies; with files dropped on it, Start makes the artifact (a page
// owned by nobody, the template and its restriction recorded) with the files in its sources/ and that same prompt
// waiting in the unowned inbox as its first request. The artifact's page shows the request
// beside it with Copy, which copies the prompt that has an agent adopt it; a connected app that starts sessions is
// offered, and its new session's first words are the request. The page says it runs restricted and to which site; Lift
// restriction asks first, and the daemon refuses it from an agent. The card's menu names the template, and "Save as
// template…" makes a template from the artifact and says to check it next. A second template, on Docs and Page, leaves the
// base to the agent with its first start prompt.
//
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { promisify } from 'node:util';
import { after, before, describe, it } from 'node:test';
import { createHarness } from '@openartifactsai/harness-kit';
import { findChrome, launch } from './lib/browser.mjs';
import { until } from './lib/http.mjs';
import { browserOff, removeTmp, repoRoot, tmpDir } from './lib/target.mjs';

const T = { timeout: 90000 };
const CLI = path.join(repoRoot, 'packages', 'daemon', 'src', 'bin', 'open-artifacts.ts');
const FIXTURE = path.join(repoRoot, 'e2e', 'fixtures', 'template-start', 'talk-brief');
const DECLARED = 'https://declared.invalid';
/** The Ask pane's card with the first request, once the page is up. */
const CARD = "document.querySelector('[data-testid=start-request-card]')";
/** Use on the template's card in the home page's Templates shelf (an installed type of this computer: `local:<id>`). */
const USE = '[data-testid=home-templates] [data-gallery-card="local:talk-brief"] [data-testid=template-use]';
/** A button (or menu item) by its visible text or its aria-label. */
const buttonNamed = name =>
  `[...document.querySelectorAll('button, [role="menuitem"]')].find(b => b.getAttribute('aria-label') === ${JSON.stringify(name)} || b.textContent.trim() === ${JSON.stringify(name)})`;
/** Sets a `<select>` (an expression) to `value`, as the person picking it does. */
const pickIn = (select, value) =>
  `(() => { const el = ${select}; Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(el, ${JSON.stringify(value)}); el.dispatchEvent(new Event('change', { bubbles: true })); })()`;
/** Drops files (name → text) on the element `selector`, as a drag from the desktop does. */
const dropFiles = (selector, files) => `(() => {
  const zone = document.querySelector(${JSON.stringify(selector)});
  const data = new DataTransfer();
  for (const [name, text] of ${JSON.stringify(Object.entries(files))}) data.items.add(new File([text], name, { type: 'text/plain' }));
  zone.dispatchEvent(new DragEvent('dragover', { dataTransfer: data, bubbles: true, cancelable: true }));
  zone.dispatchEvent(new DragEvent('drop', { dataTransfer: data, bubbles: true, cancelable: true }));
  return true;
})()`;

function skip() {
  if (browserOff || !findChrome()) return 'no browser (E2E_BROWSER=0 or no Chrome)';
  for (const ui of ['shell', 'home', 'home/library']) {
    if (!fs.existsSync(path.join(repoRoot, 'dist', 'daemon', ui, 'index.html'))) return `the ${ui} page is not built (npm run build)`;
  }
  return false;
}

/** A TCP port nobody listens on now. */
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

describe('starting from a template on the home page', { skip: skip() }, () => {
  const ctx = {};
  /** A real click in the middle of the element `selector` of the top page, once it has stopped moving. */
  const clickOn = async (page, selector) => {
    const box = await page.evaluate(`(async () => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return null;
      el.scrollIntoView({ block: 'center' });
      const frame = () => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
      let last = null;
      for (let i = 0; i < 20; i++) {
        await frame();
        const r = el.getBoundingClientRect();
        const now = { x: r.x + r.width / 2, y: r.y + r.height / 2 };
        if (last && last.x === now.x && last.y === now.y) return now;
        last = now;
      }
      return last;
    })()`);
    assert.ok(box, `nothing matches ${selector}`);
    await page.click(box.x, box.y);
  };
  /** `open-artifacts …` from source in the person's terminal (no agent session's variables): JSON out when it is JSON. */
  const cli = async (args) => {
    try {
      const { stdout } = await promisify(execFile)(process.execPath, [CLI, ...args], { cwd: ctx.tmp, env: ctx.personEnv, timeout: 60000 });
      return { code: 0, json: JSON.parse(stdout) };
    } catch (e) {
      return { code: e.code, stderr: String(e.stderr ?? '') };
    }
  };
  /** The home page (the library page) once its type tiles are drawn. */
  const loadHome = () => ctx.browser.load(`${ctx.daemon.origin}/`, { ready: "!!document.querySelector('.oa-tile[data-type]')", ignore: [/favicon\.ico/] });
  /** What waits in the unowned inbox for `id`. */
  const waitingFor = (id) => ctx.daemon.inbox.peek('unowned').filter((m) => m.artifactId === id);
  /** The artifact's page, the site the template declared being one it may reach (the page's own requests to it fail). */
  const IGNORE = [/favicon\.ico/, /Content Security Policy|Refused to connect|ERR_NAME_NOT_RESOLVED/i];

  before(async () => {
    const tmp = (ctx.tmp = tmpDir('template-start'));
    ctx.home = path.join(tmp, 'home');
    ctx.workspace = path.join(tmp, 'home-workspace');
    ctx.userTypes = path.join(tmp, 'types');
    fs.mkdirSync(ctx.home, { recursive: true });
    fs.writeFileSync(path.join(ctx.home, 'settings.json'), JSON.stringify({ homeWorkspace: ctx.workspace }));
    for (const name of ['OPEN_ARTIFACTS_EXTRA_TYPES', 'OPEN_ARTIFACTS_SHELL_DIR', 'OPEN_ARTIFACTS_HOME_DIR', 'OPEN_ARTIFACTS_REMOTE', 'OPEN_ARTIFACTS_REMOTE_TOKEN', 'OPEN_ARTIFACTS_HARNESS', 'OPEN_ARTIFACTS_SESSION', 'OPEN_ARTIFACTS_TRUST_PROJECTS']) delete process.env[name];
    const port = await freePort();
    Object.assign(process.env, {
      OPEN_ARTIFACTS_HOME: ctx.home,
      OPEN_ARTIFACTS_USER_TYPES: ctx.userTypes,
      OPEN_ARTIFACTS_INSTALLED_TYPES: path.join(tmp, 'installed-types'),
      OPEN_ARTIFACTS_TYPE_SERVER_HOME: path.join(tmp, 'servers'),
      OPEN_ARTIFACTS_PORT: String(port),
    });
    // The person's terminal: none of an agent app's session variables (installing a type is theirs to do).
    const { agentVariables } = await import('../packages/daemon/src/agent-session.ts');
    ctx.personEnv = { ...process.env, OPEN_ARTIFACTS_BROWSER: 'none' };
    for (const name of [...agentVariables([path.join(repoRoot, 'packages', 'daemon', 'harnesses')]).keys(), 'NODE_TEST_CONTEXT', 'NODE_OPTIONS']) delete ctx.personEnv[name];
    const { startDaemon } = await import('../packages/daemon/src/daemon.ts');
    ctx.daemon = await startDaemon({ port, idleMs: 0, quiet: true, browse: null });
    ctx.browser = await launch({ width: 1200, height: 860 });
  });

  after(async () => {
    await ctx.app?.close();
    await ctx.browser?.close();
    await ctx.daemon?.close();
    removeTmp();
  });

  it('types install --yes installs the template packed from its folder', T, async () => {
    const packed = await cli(['types', 'pack', FIXTURE, '--out', path.join(ctx.tmp, 'talk-brief.zip')]);
    assert.equal(packed.code, 0, packed.stderr);
    const installed = await cli(['types', 'install', packed.json.file, '--yes']);
    assert.equal(installed.code, 0, installed.stderr);
    assert.equal(installed.json.id, 'talk-brief');
  });

  it("Use on its card in the Templates shelf opens the start form; Start with the required field empty says so and makes nothing", T, async () => {
    const page = await loadHome();
    try {
      assert.deepEqual(page.problems, []);
      const before = ctx.daemon.store.list().length;
      assert.ok(await page.waitFor(`!!document.querySelector('${USE}')`, 10000), 'no Use for the template on the Templates shelf');
      await clickOn(page, USE);
      assert.ok(await page.waitFor("!!document.querySelector('[data-testid=start-dialog] form.oa-start')", 10000), 'the start form did not open');
      // The type's words, as text: its name, its inputs' labels, the choices (the values stay the type's), two start prompts.
      const form = await page.evaluate(`(() => {
        const d = document.querySelector('[data-testid=start-dialog]');
        return {
          name: d.querySelector('h2').textContent,
          labels: [...d.querySelectorAll('.oa-start-field .oa-field-label')].map(l => l.textContent),
          options: [...d.querySelectorAll('[data-input=length] option')].map(o => o.value + '=' + o.textContent),
          length: d.querySelector('[data-input=length]').value,
          material: d.querySelector('[data-input=material]').getBoundingClientRect().height,
          under: [...d.querySelectorAll('[data-testid=start-more] .oa-field-label')].map(l => l.textContent),
          more: d.querySelector('[data-testid=start-more]').open + ' ' + d.querySelector('[data-testid=start-more-now]').textContent,
          prompts: [...d.querySelectorAll('[data-testid=start-prompts] option')].map(o => o.textContent),
          html: d.querySelectorAll('.oa-start-body script, .oa-start-body img').length,
          command: d.querySelector('[data-testid=start-command-text]').textContent,
          closed: !d.querySelector('[data-testid=start-prompt]').open,
          buttons: [...d.querySelectorAll('.oa-start-go > .oa-btn')].map(b => b.dataset.testid),
        };
      })()`);
      assert.equal(form.name, 'Talk brief');
      assert.match(form.command, /talk-brief/, 'the line for any conversation names the template');
      assert.equal(form.closed, true, 'the whole prompt waits behind its line');
      assert.deepEqual(form.buttons, ['start-submit'], 'one button goes on');
      assert.deepEqual(form.labels, ['What the talk is about (required)', 'What to make', 'Language', 'Anything else', 'Time slot', 'Audience', 'More files']);
      assert.deepEqual(form.under, ['Time slot', 'Audience', 'More files'], 'what has a default, or may stay empty, waits under More options');
      assert.equal(form.more, 'false Time slot: 20 · Audience · More files', 'closed, it says what it is set to');
      assert.deepEqual(form.options, ['=Auto', '10=10', '20=20', '45=45'], 'not required: Auto can be picked');
      assert.equal(form.length, '20', 'the default');
      assert.ok(form.material >= 58, `the box for the material does not open at two lines: ${form.material}`);
      assert.deepEqual(form.prompts, ['Auto', 'A brief for the talk', 'Just the outline']);
      assert.equal(form.html, 0);
      await clickOn(page, '[data-testid=start-submit]');
      assert.ok(await page.waitFor("!!document.querySelector('[data-field=material] .oa-field-error')", 5000), 'the empty required field is not said');
      assert.equal(await page.evaluate("document.activeElement?.dataset.input"), 'material', 'the keyboard goes to it');
      assert.equal(await page.evaluate("document.querySelectorAll('.oa-start .oa-field-error').length"), 1, 'only the required field is kept back');
      assert.equal(await page.evaluate("location.pathname"), '/');
      assert.equal(ctx.daemon.store.list().length, before, 'nothing was made');
      assert.deepEqual(page.problems, []);
    } finally {
      await page.close();
    }
  });

  it("in Chinese, the form shows the type's Chinese words; the choices keep their values", T, async () => {
    const zh = await launch({ width: 1200, height: 860, args: ['--lang=zh-CN', '--accept-lang=zh-CN'] });
    try {
      const page = await zh.load(`${ctx.daemon.origin}/`, { ready: `!!document.querySelector('${USE}')`, ignore: [/favicon\.ico/] });
      await clickOn(page, USE);
      assert.ok(await page.waitFor("!!document.querySelector('[data-testid=start-dialog] form.oa-start')", 10000), 'the start form did not open');
      const form = await page.evaluate(`(() => {
        const d = document.querySelector('[data-testid=start-dialog]');
        return {
          name: d.querySelector('h2').textContent,
          about: d.querySelector('.oa-start-about').textContent,
          labels: [...d.querySelectorAll('.oa-start-field .oa-field-label')].map(l => l.textContent),
          placeholder: d.querySelector('[data-input=material]').placeholder,
          options: [...d.querySelectorAll('[data-input=length] option')].slice(1).map(o => o.value + '=' + o.textContent),
          prompts: [...d.querySelectorAll('[data-testid=start-prompts] option')].map(o => o.textContent),
          prompt: d.querySelector('[data-testid=start-prompt-text]').textContent,
        };
      })()`);
      assert.equal(form.name, '分享简报');
      assert.equal(form.about, '给出材料，得到一页分享简报。');
      assert.equal(form.labels[0].startsWith('分享讲什么'), true, form.labels[0]);
      assert.deepEqual(form.labels.slice(1), ['做什么', '语言', '还有什么要求', '时长', '听众', '更多文件']);
      assert.equal(form.placeholder, '粘贴笔记或网址，或者拖进文件');
      assert.deepEqual(form.options, ['10=10 分钟', '20=20 分钟', '45=45 分钟']);
      assert.deepEqual(form.prompts, ['自动', '写一页分享简报', '只要提纲']);
      // The prompt is in the person's language too, omitting Auto choices, with the values the template's instructions know beside their names.
      assert.equal(
        form.prompt,
        [
          '请用 Open Artifacts 模板「分享简报」（open-artifacts://type/talk-brief）。',
          '',
          '- 语言：整份作品和回复都用我平时和你交流的语言，不要按这段提示词或素材的语言来；拿不准就问我',
          '- 时长：20 分钟 (20)',
          '- 还没给，请先问我：分享讲什么',
        ].join('\n'),
      );
      assert.deepEqual(page.problems, []);
      await page.close();
    } finally {
      await zh.close();
    }
  });

  it('filled in, with files dropped on it, it makes the artifact: the files in its sources/, the prompt it showed waiting as the first request', T, async () => {
    const page = await loadHome();
    try {
      await clickOn(page, USE);
      assert.ok(await page.waitFor("!!document.querySelector('[data-testid=start-dialog] form.oa-start')", 10000));
      await page.evaluate("navigator.clipboard.writeText = async (value) => { window.copied = value; }");
      const prompt = () => page.evaluate("document.querySelector('[data-testid=start-prompt-text]').textContent");
      const seen = new Set([await prompt()]);
      /** The prompt shown is another one after each thing filled in. */
      const changed = async (what) => {
        const now = await prompt();
        assert.ok(!seen.has(now), `${what} did not change the prompt:\n${now}`);
        seen.add(now);
      };
      await page.evaluate(pickIn("document.querySelector('[data-testid=start-prompts]')", 'outline'));
      await changed('the start prompt');
      await page.evaluate(pickIn("document.querySelector('[data-testid=start-language]')", 'ja'));
      await changed('the language');
      await clickOn(page, 'textarea[data-testid=start-note]');
      await page.type('Keep it to one screen');
      await changed('the extra words');
      await clickOn(page, '[data-testid=start-more] > summary');
      assert.ok(await page.waitFor("document.querySelector('[data-testid=start-more]').open", 5000), 'More options did not open');
      await page.evaluate(pickIn("document.querySelector('[data-input=length]')", '45'));
      await changed('a choice');
      await clickOn(page, 'textarea[data-input=material]');
      await page.type('Moving our builds to a shared cache');
      await changed('the material');
      await clickOn(page, 'input[data-input=audience]');
      await page.type('platform engineers');
      await changed('a text');
      assert.equal(await page.evaluate(dropFiles('[data-testid=start-drop-material]', { 'talk-notes.md': '# Notes\nCache hits went from 40% to 90%.\n' })), true);
      assert.equal(await page.evaluate(dropFiles('[data-testid=start-drop-notes]', { 'outline.md': '1. Why\n2. How\n', 'talk-notes.md': 'second copy\n' })), true);
      assert.ok(await page.waitFor("document.querySelectorAll('.oa-start-files li').length === 3", 5000), 'the dropped files are not listed');
      await changed('the files');
      assert.match(await page.evaluate("document.querySelector('[data-testid=start-prompt-hint]').textContent"), /^Copying leaves the files behind/);
      // The line for any conversation follows the form too, and says that it leaves the files behind.
      const command = await page.evaluate("document.querySelector('[data-testid=start-command-text]').textContent");
      assert.ok(command.includes('Moving our builds to a shared cache') && command.includes('platform engineers'), command);
      assert.ok(await page.evaluate("!!document.querySelector('[data-testid=start-command-files]')"), 'nothing says that the files stay behind');
      await clickOn(page, '[data-testid=start-command-copy]');
      assert.ok(await page.waitFor('!!window.copied', 5000), 'the line was not copied');
      assert.equal(await page.evaluate('window.copied'), command);
      await page.evaluate('window.copied = null');
      await clickOn(page, '[data-testid=start-prompt] > summary');
      assert.ok(await page.waitFor("document.querySelector('[data-testid=start-prompt]').open", 5000), 'the prompt did not open');
      const shown = (ctx.shown = await prompt());
      // Copy copies what is shown, and Start, below, sends the same.
      await clickOn(page, '[data-testid=start-dialog] [data-testid=template-prompt-copy]');
      assert.ok(await page.waitFor('!!window.copied', 5000), 'nothing was copied');
      assert.equal(await page.evaluate('window.copied'), shown);
      await clickOn(page, '[data-testid=start-submit]');
      assert.ok(await page.waitFor("location.pathname.startsWith('/a/')", 30000), `not on the artifact's page: ${await page.evaluate("location.href + ' ' + (document.querySelector('[role=alert]')?.textContent ?? '')")}`);
      const id = (ctx.id = await page.evaluate("location.pathname.split('/')[2]"));
      const record = ctx.daemon.store.require(id);
      assert.equal(record.type, 'page');
      assert.equal(record.template.slug, 'talk-brief');
      assert.equal(record.owner, null);
      assert.deepEqual(record.restricted, { by: 'template', network: [DECLARED], capabilities: [] });
      ctx.root = record.root;
      // The files went into the artifact, each under the name the request gives it.
      assert.ok(await until(() => fs.existsSync(path.join(record.root, 'sources', 'talk-notes (2).md')), 10000), 'the files are not in sources/');
      assert.equal(fs.readFileSync(path.join(record.root, 'sources', 'talk-notes.md'), 'utf8'), '# Notes\nCache hits went from 40% to 90%.\n');
      assert.equal(fs.readFileSync(path.join(record.root, 'sources', 'outline.md'), 'utf8'), '1. Why\n2. How\n');
      assert.equal(fs.readFileSync(path.join(record.root, 'sources', 'talk-notes (2).md'), 'utf8'), 'second copy\n');
      // The request: the prompt the form showed, word for word, the files by path.
      const waiting = waitingFor(id);
      assert.equal(waiting.length, 1, JSON.stringify(waiting));
      const text = (ctx.request = waiting[0].source.requests[0].text);
      assert.equal(text, ctx.shown);
      assert.equal(
        text,
        [
          'Use the Open Artifacts template “Talk brief” (open-artifacts://type/talk-brief).',
          '',
          '- What to make: Just the outline [outline]',
          '- What the talk is about: Moving our builds to a shared cache, sources/talk-notes.md',
          '- Language: 日本語, for the entire artifact and your reply',
          '- Time slot: 45',
          '- Audience: platform engineers',
          '- More files: sources/outline.md, sources/talk-notes (2).md',
          '- Also: Keep it to one screen',
          '',
          'The files are in the artifact’s sources/ folder, or attached to this message.',
        ].join('\n'),
      );
      // What only the agent of this artifact needs is beside it: it is made already, and the start's own words.
      assert.match(waiting[0].source.requests[0].note, /^The artifact is made already[^\n]*\n[^\n]*"outline"[^\n]*: Write the outline of a 45-minute talk on \(What the talk is about, above\), for platform engineers\.$/);
      assert.deepEqual(page.problems.filter((p) => !IGNORE.some((re) => re.test(p))), []);
    } finally {
      await page.close();
    }
  });

  it("its page shows the request beside it, with Copy for the prompt that has an agent adopt it, and says it runs restricted", T, async () => {
    const page = await ctx.browser.load(`${ctx.daemon.origin}/a/${ctx.id}`, { ready: `!!${CARD}`, ignore: IGNORE });
    try {
      assert.equal(await page.evaluate(`${CARD}.querySelector('[data-testid=start-request]').textContent`), ctx.request);
      assert.equal(await page.evaluate(`${CARD}.dataset.waiting`), 'true');
      await page.evaluate("Object.defineProperty(navigator, 'clipboard', { value: { async writeText(text) { window.copied = text; } } })");
      await clickOn(page, '[data-testid=start-request-copy]');
      assert.ok(await page.waitFor('typeof window.copied === "string"', 5000), 'nothing was copied');
      const copied = await page.evaluate('window.copied');
      assert.match(copied, new RegExp(`^Take over artifact open-artifacts://artifact/${ctx.id} .*call Artifact \\{action: "adopt"`));
      assert.equal(copied.includes('Moving our builds'), false, 'adopting hands the agent the request: it is not in the prompt twice');
      // Restricted, and to which site.
      assert.match(await page.evaluate("document.querySelector('[data-testid=restricted-notice]').textContent"), /Runs restricted: .*declared\.invalid/);
      assert.equal(await page.evaluate("!!document.querySelector('[data-testid=restricted-lift]')"), true);
      // Its details name the template.
      await clickOn(page, 'button[aria-label="Artifact options"]');
      assert.ok(await page.waitFor("document.querySelector('[data-testid=made-with-template]')?.textContent === 'Made with the template Talk brief'", 5000), 'the menu does not name the template');
      await page.press('Escape');
      assert.deepEqual(page.problems.filter((p) => !IGNORE.some((re) => re.test(p))), []);
    } finally {
      await page.close();
    }
  });

  it("a connected app that starts sessions is offered, and its new session's first words are the request", T, async () => {
    const starts = [];
    ctx.app = await createHarness({
      harness: 'e2e-template-starter',
      profile: { title: 'Starter App' },
      caps: { tools: 'native' },
      autoStart: false,
      startSession: (request) => {
        starts.push(request);
        return { session: 'from-template', workspace: ctx.workspace };
      },
    });
    const SESSION = "document.querySelector('aside [data-testid=assign-session]')";
    const page = await ctx.browser.load(`${ctx.daemon.origin}/a/${ctx.id}`, { ready: `!!${CARD} && !!${SESSION}`, ignore: IGNORE });
    try {
      const option = await page.evaluate(`[...${SESSION}.options].find(o => o.textContent === 'New session in Starter App')?.value`);
      assert.match(option ?? '', /^app:/, await page.evaluate(`[...${SESSION}.options].map(o => o.textContent).join('|')`));
      await page.evaluate(pickIn(SESSION, option));
      await clickOn(page, '[data-testid=assign-button]');
      assert.ok(await until(() => starts.length === 1, 10000), 'the app was not asked to start a session');
      assert.ok(starts[0].text.startsWith(`${ctx.request}\n\n`), `the first words are not the request: ${starts[0].text.slice(0, 200)}`);
      assert.match(starts[0].text, /Take over artifact open-artifacts:\/\/artifact\/.*call Artifact \{action: "adopt"/s);
      assert.equal(starts[0].artifact.id, ctx.id);
      // The session has it, the request no longer waits, and the card says it went.
      assert.ok(await until(() => ctx.daemon.store.require(ctx.id).owner?.session === 'from-template', 10000), JSON.stringify(ctx.daemon.store.require(ctx.id).owner));
      assert.equal(waitingFor(ctx.id).length, 0);
      assert.equal(ctx.daemon.requests.of(ctx.id).find((r) => r.id.startsWith('start_'))?.state, 'taken');
      assert.ok(await page.waitFor(`!!${CARD} && ${CARD}.dataset.waiting === undefined && !document.querySelector('[data-testid=start-request-copy]')`, 10000), 'the card does not say it went');
      assert.deepEqual(page.problems.filter((p) => !IGNORE.some((re) => re.test(p))), []);
    } finally {
      await page.close();
    }
  });

  it('Lift restriction asks first, then the page runs as a page of your own; the daemon refuses it from an agent', T, async () => {
    // Not from inside an agent's session.
    const refused = await fetch(`${ctx.daemon.origin}/api/open-artifacts.artifacts.unrestrict`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: ctx.daemon.origin, 'X-Open-Artifacts-Agent': 'e2e' },
      body: JSON.stringify({ id: ctx.id }),
    });
    assert.equal(refused.status, 403);
    assert.ok(ctx.daemon.store.require(ctx.id).restricted, 'still restricted');
    const open = () => ctx.browser.load(`${ctx.daemon.origin}/a/${ctx.id}`, { ready: "!!document.querySelector('[data-testid=restricted-lift]')", ignore: IGNORE });
    const other = await open();
    const page = await open();
    try {
      const frame = `document.querySelector('iframe[name="open-artifacts-shell"]')`;
      const views = [page, other];
      const addresses = await Promise.all(views.map((view) => view.evaluate(`${frame}.src`)));
      await clickOn(page, '[data-testid=restricted-lift]');
      const dialog = "document.querySelector('[role=dialog], [role=alertdialog]')";
      assert.ok(await page.waitFor(`!!${dialog} && ${dialog}.textContent.includes('Lift it only if you trust the template Talk brief')`, 5000), 'it did not ask first');
      // Cancel keeps it.
      const cancel = await page.evaluate(`(() => { const b = [...${dialog}.querySelectorAll('button')].find(b => b.textContent.trim() === 'Cancel'); const r = b.getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; })()`);
      await page.click(...cancel);
      // Asked of the top page only: the artifact's frame never has the dialog, and a press while it fades hits its scrim.
      assert.ok(await page.waitFor(`window === top && !${dialog}`, 5000));
      assert.ok(ctx.daemon.store.require(ctx.id).restricted, 'Cancel lifted it');
      await clickOn(page, '[data-testid=restricted-lift]');
      assert.ok(await page.waitFor(`!!${buttonNamed('Lift restriction')}`, 5000));
      // The dialog does not take a press in its first moments (a press meant for what was there before).
      await new Promise((done) => setTimeout(done, 600));
      const confirm = await page.evaluate(`(() => { const b = ${buttonNamed('Lift restriction')}; const r = b.getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; })()`);
      await page.click(...confirm);
      assert.ok(await until(() => ctx.daemon.store.require(ctx.id).restricted == null, 10000), 'the restriction was not lifted');
      // The other tab learns of the change only from the library event. Both must load the new mount.
      for (const [i, view] of views.entries()) {
        assert.ok(await view.waitFor(`window === top && !document.querySelector('[data-testid=restricted-notice]') && ${frame}?.src && ${frame}.src !== ${JSON.stringify(addresses[i])}`, 15000), 'the page did not reopen at its new address');
        assert.ok(await view.waitFor("document.querySelector('#brief h1')?.textContent === 'Talk brief'", 10000), 'the brief did not reopen');
        assert.deepEqual(view.problems.filter((p) => !IGNORE.some((re) => re.test(p))), []);
      }
    } finally {
      await page.close();
      await other.close();
    }
  });

  it('its card names the template; "Save as template…" makes a template from it and says to check it next', T, async () => {
    const page = await loadHome();
    try {
      const card = `[data-artifact="${ctx.id}"]`;
      assert.ok(await page.waitFor(`!!document.querySelector('${card}')`, 10000), 'no card for the artifact');
      await clickOn(page, `${card} .oa-act[aria-haspopup=menu]`);
      assert.ok(await page.waitFor("!!document.querySelector('[data-testid=card-save-template]')", 5000), 'the menu has no Save as template');
      assert.equal(await page.evaluate("document.querySelector('[data-testid=card-template]').textContent"), 'Made with the template Talk brief');
      await clickOn(page, '[data-testid=card-save-template]');
      const DIALOG = "document.querySelector('[data-testid=save-template-dialog]')";
      assert.ok(await page.waitFor(`!!${DIALOG}`, 5000), 'the dialog did not open');
      // The id and the name, as the person types them.
      await clickOn(page, '[data-testid=save-template-id]');
      await page.press('a', { meta: true, commands: ['selectAll'] });
      await page.type('cache-talk');
      await clickOn(page, '[data-testid=save-template-name]');
      await page.press('a', { meta: true, commands: ['selectAll'] });
      await page.type('Cache talk');
      assert.equal(await page.evaluate("document.querySelector('[data-testid=save-template-id]').value"), 'cache-talk');
      await clickOn(page, '[data-testid=save-template-submit]');
      assert.ok(await page.waitFor("!!document.querySelector('[data-testid=save-template-done]')", 15000), `not made: ${await page.evaluate(`${DIALOG}?.textContent`)}`);
      const done = await page.evaluate("document.querySelector('[data-testid=save-template-done]').textContent");
      const dir = path.join(ctx.userTypes, 'cache-talk');
      assert.ok(done.includes(dir), done);
      // The next step: check it.
      assert.equal(await page.evaluate(`${DIALOG}.querySelector('code').textContent`), 'open-artifacts types check cache-talk --for-share');
      const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'artifact-type.json'), 'utf8'));
      assert.equal(manifest.name, 'Cache talk');
      assert.equal(manifest.base, 'page');
      assert.ok(fs.existsSync(path.join(dir, 'starter', 'index.html')), 'the page is its starter');
      assert.ok(fs.existsSync(path.join(dir, 'SKILL.md')));
      assert.deepEqual(page.problems, []);
    } finally {
      await page.close();
    }
  });

  it('a start prompt that names no base, beside one that does, leaves it to the agent: the form and its prompt say so, and Start tells the agent how to change it', T, async () => {
    const packed = await cli(['types', 'pack', path.join(path.dirname(FIXTURE), 'open-brief'), '--out', path.join(ctx.tmp, 'open-brief.zip')]);
    assert.equal(packed.code, 0, packed.stderr);
    const installed = await cli(['types', 'install', packed.json.file, '--yes']);
    assert.equal(installed.code, 0, installed.stderr);
    const use = USE.replace('talk-brief', 'open-brief');
    const page = await loadHome();
    try {
      assert.ok(await page.waitFor(`!!document.querySelector('${use}')`, 10000), 'no Use for the template on the Templates shelf');
      await clickOn(page, use);
      assert.ok(await page.waitFor("!!document.querySelector('[data-testid=start-dialog] form.oa-start')", 10000), 'the start form did not open');
      const form = () => page.evaluate(`(() => {
        const base = document.querySelector('[data-testid=start-base]');
        return {
          more: document.querySelector('[data-testid=start-more-now]').textContent,
          base: base.value,
          bases: [...base.options].map(o => o.value + '=' + o.textContent),
          line: document.querySelector('[data-testid=start-prompt-text]').textContent.split('\\n').find(l => l.startsWith('- Make it as')),
        };
      })()`);
      const LEFT = '- Make it as: you decide, once you have read the template’s instructions and the material: Docs (base: docs) / Page (free HTML pages) (base: page)';
      const docs = 'docs=Docs';
      const web = 'page=Page (free HTML pages)';
      assert.deepEqual(await form(), { more: 'Make it as: Agent decides', base: '', bases: ['=Agent decides', docs, web], line: LEFT });
      // The start prompt that names a base picks it, and leaves nothing to decide; back to the first, it is open again.
      const PROMPTS = "document.querySelector('[data-testid=start-prompts]')";
      await page.evaluate(pickIn(PROMPTS, 'web'));
      assert.ok(await page.waitFor("document.querySelector('[data-testid=start-base]').value === 'page'", 5000), 'the start prompt did not pick its base');
      assert.deepEqual(await form(), { more: 'Make it as: Page (free HTML pages)', base: 'page', bases: [docs, web], line: '- Make it as: Page (free HTML pages) (base: page)' });
      await page.evaluate(pickIn(PROMPTS, 'auto'));
      assert.ok(await page.waitFor("document.querySelector('[data-testid=start-base]').value === ''", 5000), 'the base is not left open again');
      // The person may still pick one under it, or take that back.
      const BASE = "document.querySelector('[data-testid=start-base]')";
      await page.evaluate(pickIn(BASE, 'docs'));
      assert.ok(await page.waitFor("document.querySelector('[data-testid=start-more-now]').textContent === 'Make it as: Docs'", 5000), 'the base picked is not said');
      assert.equal((await form()).line, '- Make it as: Docs (base: docs)');
      await page.evaluate(pickIn(BASE, ''));
      assert.ok(await page.waitFor("document.querySelector('[data-testid=start-more-now]').textContent === 'Make it as: Agent decides'", 5000), 'it is not left open again');
      await clickOn(page, 'textarea[data-input=material]');
      await page.type('https://example.com/moving');
      await clickOn(page, '[data-testid=start-submit]');
      assert.ok(await page.waitFor("location.pathname.startsWith('/a/')", 30000), `not on the artifact's page: ${await page.evaluate('location.href')}`);
      const id = await page.evaluate("location.pathname.split('/')[2]");
      assert.equal(ctx.daemon.store.require(id).type, 'docs', "the template's first base, until the agent has read the material");
      const request = waitingFor(id)[0].source.requests[0];
      assert.ok(request.text.includes(LEFT), request.text);
      assert.match(request.note, /^The person left it to you what to make this as\. .*base: "page", title\}/);
      assert.deepEqual(page.problems.filter((p) => !IGNORE.some((re) => re.test(p))), []);
    } finally {
      await page.close();
    }
  });

  it('Claude Desktop picked: Start opens its link with the message filled in, and the artifact’s page waits for Return there', { ...T, skip: process.platform === 'win32' }, async () => {
    const opened = path.join(ctx.tmp, 'opened.txt');
    const opener = path.join(ctx.tmp, 'opener.sh');
    fs.writeFileSync(opener, '#!/bin/sh\nprintf "%s\\n" "$1" >> "$(dirname "$0")/opened.txt"\n', { mode: 0o755 });
    const before = process.env.OPEN_ARTIFACTS_APP_LINKS;
    process.env.OPEN_ARTIFACTS_APP_LINKS = opener;
    const page = await loadHome();
    try {
      await page.evaluate("localStorage.setItem('open-artifacts.start-target', 'copy')");
      await clickOn(page, USE);
      assert.ok(await page.waitFor("!!document.querySelector('[data-testid=start-target]')", 10000), 'the start form did not open');
      // The one used last is the one it is on; the apps that can be opened are in the menu.
      assert.equal(await page.evaluate("document.querySelector('[data-testid=start-target]').dataset.target"), 'copy');
      await clickOn(page, '[data-testid=start-target]');
      assert.ok(await page.waitFor("!!document.querySelector('[data-testid=start-target-option][data-target=\"link:claude-code:desktop\"]')", 10000), 'Claude Desktop is not in the menu');
      assert.deepEqual(await page.evaluate("[...document.querySelectorAll('[data-testid=start-target-option]')].map(o => o.dataset.target).filter(id => !id.startsWith('app:'))"), ['link:claude-code:desktop', 'link:claude-code:terminal', 'link:codex:desktop', 'copy']);
      // The apps' folder here is empty, so the menu and the line under the picker say what Claude Desktop lacks. It is no refusal.
      assert.match(await page.evaluate("document.querySelector('[data-testid=start-target-option][data-target=\"link:claude-code:desktop\"]').innerText"), /Needs the plugin first/);
      if (process.env.OA_E2E_SHOTS) await page.screenshot(path.join(process.env.OA_E2E_SHOTS, 'target-no-plugin-menu.png'));
      await clickOn(page, '[data-testid=start-target-option][data-target="link:claude-code:desktop"]');
      assert.match(await page.evaluate("document.querySelector('[data-testid=start-target-note]').textContent"), /^Claude Desktop doesn’t seem to have the Open Artifacts plugin/);
      assert.match(await page.evaluate("document.querySelector('[data-testid=start-add-plugin]').href"), /#quick-start$/);
      if (process.env.OA_E2E_SHOTS) await page.screenshot(path.join(process.env.OA_E2E_SHOTS, 'target-no-plugin.png'));
      assert.equal(await page.evaluate("document.querySelector('[data-testid=start-submit]').textContent"), 'Start');
      await clickOn(page, 'textarea[data-input=material]');
      await page.type('Tides & the moon: 100% of them');
      await clickOn(page, '[data-testid=start-submit]');
      assert.ok(await page.waitFor("location.pathname.startsWith('/a/')", 30000), `not on the artifact's page: ${await page.evaluate('location.href')}`);
      const id = await page.evaluate("location.pathname.split('/')[2]");
      assert.ok(await until(() => fs.existsSync(opened), 10000), 'nothing was opened');
      const urls = fs.readFileSync(opened, 'utf8').trim().split('\n');
      assert.equal(urls.length, 1, urls.join('\n'));
      assert.match(urls[0], /^claude:\/\/code\/new\?q=/);
      const said = decodeURIComponent(urls[0].slice(urls[0].indexOf('=') + 1));
      assert.match(said, /^Open Artifacts · /);
      assert.ok(said.includes(id), said);
      // The person's words wait with the artifact, whatever the link could carry.
      assert.ok(waitingFor(id)[0].source.requests[0].text.includes('Tides & the moon: 100% of them'));
      assert.equal(ctx.daemon.store.require(id).handedTo?.title, 'Claude Desktop');
      // The page says whom it waits for and what to do there, in place of the words for a page with no session.
      assert.ok(await page.waitFor("!!document.querySelector('[data-testid=handed-to]')", 10000), 'the page does not say who it waits for');
      assert.match(await page.evaluate("document.querySelector('[data-testid=handed-to]').innerText"), /Claude Desktop/);
      for (const button of ['handed-to-again', 'handed-to-other', 'handed-to-copy']) assert.ok(await page.evaluate(`!!document.querySelector('[data-testid=${button}]')`), `no ${button}`);
      await clickOn(page, '[data-testid=handed-to-again]');
      assert.ok(await until(() => fs.readFileSync(opened, 'utf8').trim().split('\n').length === 2, 10000), 'Open again opened nothing');
      // The first line names the artifact, which has its page's title by now: the words for the agent are the same.
      const words = url => decodeURIComponent(url.slice(url.indexOf('=') + 1)).split('\n').slice(1).join('\n');
      assert.equal(words(fs.readFileSync(opened, 'utf8').trim().split('\n')[1]), words(urls[0]), 'other words the second time');
      assert.equal(waitingFor(id).length, 1, 'the request is queued twice');
      assert.deepEqual(page.problems.filter((p) => !IGNORE.some((re) => re.test(p))), []);
      assert.equal(await page.evaluate("localStorage.getItem('open-artifacts.start-target')"), 'link:claude-code:desktop', 'the next form does not open on it');
      if (process.env.OA_E2E_SHOTS) await page.screenshot(path.join(process.env.OA_E2E_SHOTS, 'handed-to.png'));
    } finally {
      process.env.OPEN_ARTIFACTS_APP_LINKS = before;
      await page.evaluate("localStorage.removeItem('open-artifacts.start-target')").catch(() => {});
      await page.close();
    }
  });

  it('template attribution can be turned off in More options, is remembered across templates and reloads, and stays in sync with Settings → Types', T, async () => {
    const openUse = USE.replace('talk-brief', 'open-brief');
    const typesState = async () => (await (await fetch(`${ctx.daemon.origin}/api/open-artifacts.types`, { headers: { Authorization: `Bearer ${ctx.daemon.token}` } })).json()).templateAttribution;
    const page = await loadHome();
    try {
      assert.equal(await typesState(), true);
      await clickOn(page, USE);
      assert.ok(await page.waitFor("!!document.querySelector('[data-testid=start-dialog] form.oa-start')", 10000));
      await clickOn(page, '[data-testid=start-more] > summary');
      assert.ok(await page.waitFor("document.querySelector('[data-testid=start-attribution]')?.checked === true", 5000), 'checked by default');
      await clickOn(page, '[data-testid=start-attribution]');
      assert.ok(await page.waitFor("document.querySelector('[data-testid=start-attribution]')?.checked === false", 5000));
      assert.ok(await until(async () => (await typesState()) === false, 5000), 'persisted to daemon settings');
      assert.equal(await page.evaluate("localStorage.getItem('open-artifacts.template-prompt.attribution')"), 'false');
      assert.match(await page.evaluate("document.querySelector('[data-testid=start-prompt-text]').textContent"), /- Template attribution: Do not include template attribution or repository links in metadata/);
      // Closing More options shows the off state in the collapsed summary.
      await clickOn(page, '[data-testid=start-more] > summary');
      assert.match(await page.evaluate("document.querySelector('[data-testid=start-more-now]').textContent"), /No template attribution/);
    } finally {
      await page.close();
    }
    // Reloading in a fresh page remembers the off choice for another template and in Settings → Types.
    const page2 = await loadHome();
    try {
      assert.ok(await page2.waitFor(`!!document.querySelector('${openUse}')`, 10000));
      await clickOn(page2, openUse);
      assert.ok(await page2.waitFor("!!document.querySelector('[data-testid=start-dialog] form.oa-start')", 10000));
      assert.match(await page2.evaluate("document.querySelector('[data-testid=start-more-now]').textContent"), /No template attribution/);
      await clickOn(page2, '[data-testid=start-more] > summary');
      assert.equal(await page2.evaluate("document.querySelector('[data-testid=start-attribution]').checked"), false, 'still off on another template');
      await page2.evaluate("document.querySelector('[data-testid=start-dialog] .oa-dialog-close, [data-testid=start-dialog] button[aria-label=\"Close\"]')?.click()");
      // Settings → Types shows the switch off; turning it back on persists and restores the default.
      await page2.evaluate("location.hash = '#settings/types'");
      assert.ok(await page2.waitFor("document.querySelector('[data-testid=template-attribution-switch]')?.getAttribute('aria-checked') === 'false'", 10000));
      await clickOn(page2, '[data-testid=template-attribution-switch]');
      assert.ok(await page2.waitFor("document.querySelector('[data-testid=template-attribution-switch]')?.getAttribute('aria-checked') === 'true'", 5000));
      assert.ok(await until(async () => (await typesState()) === true, 5000), 're-enabled in daemon settings');
      assert.deepEqual(page2.problems.filter((p) => !IGNORE.some((re) => re.test(p))), []);
    } finally {
      await fetch(`${ctx.daemon.origin}/api/open-artifacts.config.set`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ctx.daemon.token}` },
        body: JSON.stringify({ key: 'templateAttribution', value: null }),
      }).catch(() => {});
      await page2.close();
    }
  });
});
