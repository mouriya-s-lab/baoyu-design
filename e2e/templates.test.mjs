// End-to-end test of templates between two computers, in Chrome: two daemons (each its own process, from source, with
// its own temporary home, user and installed types folders, home workspace and port). On A, `open-artifacts types new
// --base slides` scaffolds a template; a deck goes into its starter/, `types check --for-share` passes (the starter
// through the slides type's own check) and `types pack` writes the package. On B, `types install --yes` installs it;
// an artifact made with it is a slides artifact with the starter's slides, the template recorded in its record and
// .artifact.json, and the template's SKILL.md in its instructions behind the publisher's notice; it opens in the slides
// editor. A page template that declares one origin, installed on B the same way, makes a page that runs restricted:
// Chrome stops it (Content-Security-Policy) from reaching another origin. `open-artifacts unrestrict` is refused
// inside an agent session; from the person's terminal it lifts the restriction, and the page reaches out as the
// person's own pages do.
//
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { promisify } from 'node:util';
import { after, before, describe, it } from 'node:test';
import { findChrome, launch } from './lib/browser.mjs';
import { browserOff, removeTmp, repoRoot, tmpDir } from './lib/target.mjs';

const T = { timeout: 120000 };
const BIN = path.join(repoRoot, 'packages', 'daemon', 'src', 'bin', 'open-artifacts.ts');
const DECK = path.join(repoRoot, 'test-artifacts', 'slides', 'locks');
const IN_PAGE = "location.hostname.endsWith('.frame.localhost')";
const DECLARED = 'https://declared.invalid';
const UNDECLARED = 'https://undeclared.invalid';
const SKILL_LINE = 'Open with the number that matters most, in 120px type.';

function skip() {
  if (browserOff || !findChrome()) return 'no browser (E2E_BROWSER=0 or no Chrome)';
  for (const ui of ['shell', 'home']) {
    if (!fs.existsSync(path.join(repoRoot, 'dist', 'daemon', ui, 'index.html'))) return `the ${ui} page is not built (npm run build)`;
  }
  if (!fs.existsSync(path.join(repoRoot, 'artifact-types', 'slides', 'scripts', 'cli.mjs'))) return 'the slides type is not built (npm run build)';
  return false;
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

/** The environment of one computer: everything it writes is under `root`. Agent session variables are left out (this is the person's terminal). */
async function computer(root, agentVariables) {
  const c = { root, home: path.join(root, 'home'), types: path.join(root, 'user-types'), installed: path.join(root, 'installed-types'), workspace: path.join(root, 'home-workspace'), cwd: path.join(root, 'cwd') };
  for (const dir of [c.home, c.types, c.installed, c.workspace, c.cwd]) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(c.home, 'settings.json'), JSON.stringify({ homeWorkspace: c.workspace }));
  c.port = await freePort();
  const env = { ...process.env };
  for (const name of ['NODE_TEST_CONTEXT', 'NODE_OPTIONS', 'OPEN_ARTIFACTS_EXTRA_TYPES', 'OPEN_ARTIFACTS_SHELL_DIR', 'OPEN_ARTIFACTS_HOME_DIR', 'OPEN_ARTIFACTS_REMOTE', 'OPEN_ARTIFACTS_REMOTE_TOKEN', 'OPEN_ARTIFACTS_HARNESS', 'OPEN_ARTIFACTS_SESSION', 'OPEN_ARTIFACTS_TRUST_PROJECTS', ...agentVariables]) delete env[name];
  Object.assign(env, {
    OPEN_ARTIFACTS_HOME: c.home,
    OPEN_ARTIFACTS_USER_TYPES: c.types,
    OPEN_ARTIFACTS_INSTALLED_TYPES: c.installed,
    OPEN_ARTIFACTS_TYPE_SERVER_HOME: path.join(root, 'servers'),
    OPEN_ARTIFACTS_PORT: String(c.port),
    OPEN_ARTIFACTS_IDLE_MS: '0',
    OPEN_ARTIFACTS_BROWSER: 'none',
  });
  c.env = env;
  return c;
}

/** Starts `c`'s daemon (`open-artifacts daemon run`) and waits for its daemon.json. */
async function startDaemon(c) {
  c.child = spawn(process.execPath, [BIN, 'daemon', 'run', '--port', String(c.port)], { cwd: c.cwd, env: c.env, stdio: ['ignore', 'ignore', 'pipe'] });
  let stderr = '';
  c.child.stderr.on('data', chunk => (stderr += chunk));
  const end = Date.now() + 30000;
  for (;;) {
    try {
      c.state = JSON.parse(fs.readFileSync(path.join(c.home, 'daemon.json'), 'utf8'));
      const r = await fetch(`${c.state.url}/api/open-artifacts.types`, { headers: { Authorization: `Bearer ${c.state.token}` } });
      if (r.ok) return;
    } catch {}
    if (c.child.exitCode !== null || Date.now() > end) throw new Error(`the daemon of ${c.root} did not start: ${stderr}`);
    await new Promise(done => setTimeout(done, 100));
  }
}

function stopDaemon(c) {
  if (!c?.child || c.child.exitCode !== null) return Promise.resolve();
  return new Promise(done => {
    c.child.once('exit', done);
    c.child.kill('SIGTERM');
    setTimeout(() => (c.child.kill('SIGKILL'), done()), 5000).unref();
  });
}

/** `open-artifacts …` from source as the person of `c` (or, with `env`, inside an agent's session). JSON out when it is JSON. */
const cli = async (c, args, env = {}) => {
  const parsed = text => {
    try {
      return JSON.parse(text);
    } catch {
      return undefined;
    }
  };
  try {
    const { stdout, stderr } = await promisify(execFile)(process.execPath, [BIN, ...args], { cwd: c.cwd, env: { ...c.env, ...env }, timeout: 90000 });
    return { code: 0, json: parsed(stdout), stdout, stderr };
  } catch (e) {
    return { code: e.code, json: parsed(String(e.stdout ?? '')), stdout: String(e.stdout ?? ''), stderr: String(e.stderr ?? '') };
  }
};
const call = async (c, name, body) => {
  const r = await fetch(`${c.state.url}/api/open-artifacts.${name}`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${c.state.token}` }, body: JSON.stringify(body) });
  return r.json();
};
const tool = async (c, args) => {
  const out = await call(c, 'tools.call', { name: 'Artifact', arguments: args, caller: { harness: 'dsh', session: 'e2e-templates', workspace: c.workspace } });
  assert.equal(out.error, undefined, JSON.stringify(out.error));
  return out;
};
const record = (c, id) => JSON.parse(fs.readFileSync(path.join(c.home, 'artifacts', `${id}.json`), 'utf8'));
const marker = root => JSON.parse(fs.readFileSync(path.join(root, '.artifact.json'), 'utf8'));

/** The page's probe: which of the two origins its policy stopped (`securitypolicyviolation`, connect-src). */
const PROBE = `new Promise(resolve => {
  const seen = [];
  document.addEventListener('securitypolicyviolation', e => seen.push({ uri: e.blockedURI, directive: e.effectiveDirective }));
  Promise.allSettled([fetch(${JSON.stringify(`${UNDECLARED}/x`)}), fetch(${JSON.stringify(`${DECLARED}/x`)})]).then(() => setTimeout(() => resolve(seen), 300));
})`;

describe('templates between two computers', { skip: skip() }, () => {
  const ctx = {};
  const idOf = url => url.split('/').pop();
  const inPage = async (page, expression) => (await page.evaluateAll(`${IN_PAGE} ? (${expression}) : undefined`).catch(() => [])).find(v => v !== undefined);

  before(async () => {
    const { agentVariables } = await import('../packages/daemon/src/agent-session.ts');
    const agents = [...agentVariables([path.join(repoRoot, 'packages', 'daemon', 'harnesses')]).keys()];
    ctx.a = await computer(tmpDir('templates-a'), agents);
    ctx.b = await computer(tmpDir('templates-b'), agents);
    await Promise.all([startDaemon(ctx.a), startDaemon(ctx.b)]);
    ctx.browser = await launch({ width: 1200, height: 800 });
  });

  after(async () => {
    await ctx.browser?.close();
    await Promise.all([stopDaemon(ctx.a), stopDaemon(ctx.b)]);
    removeTmp();
  });

  it('A: types new --base slides, a deck as its starter, types check --for-share, types pack', T, async () => {
    const made = await cli(ctx.a, ['types', 'new', 'deck-kit', '--base', 'slides', '--name', 'Deck kit']);
    assert.equal(made.code, 0, made.stderr);
    const dir = made.json.dir;
    const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'artifact-type.json'), 'utf8'));
    assert.equal(manifest.base, 'slides');
    assert.equal('starter' in manifest, false);
    assert.deepEqual(fs.readdirSync(path.join(dir, 'starter')), [], 'an empty starter/');
    ctx.uid = manifest.uid;
    // Opening the fixture locally can leave editor history and a library marker beside the deck.
    fs.cpSync(path.join(DECK, 'project'), path.join(dir, 'starter', 'project'), { recursive: true });
    fs.appendFileSync(path.join(dir, 'SKILL.md'), `\n## House rule\n\n${SKILL_LINE}\n`);

    const checked = await cli(ctx.a, ['types', 'check', 'deck-kit', '--for-share']);
    assert.equal(checked.code, 0, checked.stderr || checked.stdout);
    assert.equal(checked.json.ok, true, JSON.stringify(checked.json.errors));
    // A starter the slides type's own check refuses (a picture given by its web address) is refused for sharing too.
    const slide = path.join(dir, 'starter', 'project', 'slides', 'second.html');
    const good = fs.readFileSync(slide, 'utf8');
    fs.writeFileSync(slide, good.replace('</section>', '<img src="https://example.com/a.png" alt="A"></section>'));
    const refusedRemote = await cli(ctx.a, ['types', 'check', 'deck-kit', '--for-share']);
    assert.notEqual(refusedRemote.code, 0);
    assert.ok(refusedRemote.json.errors.some(e => e.code === 'template_starter_check'), JSON.stringify(refusedRemote.json.errors));

    // A starter with two <section> elements in one slide is refused for sharing too.
    fs.writeFileSync(slide, good.replace('</section>', '</section><section id="another"></section>'));

    const refused = await cli(ctx.a, ['types', 'check', 'deck-kit', '--for-share']);
    assert.notEqual(refused.code, 0);
    assert.ok(refused.json.errors.some(e => e.code === 'template_starter_check'), JSON.stringify(refused.json.errors));
    fs.writeFileSync(slide, good);

    const packed = await cli(ctx.a, ['types', 'pack', 'deck-kit']);
    assert.equal(packed.code, 0, packed.stderr);
    assert.equal(packed.json.file, path.join(ctx.a.cwd, 'deck-kit-0.1.0.zip'));
    ctx.deckPackage = packed.json.file;
  });

  it('A: a page template on one declared origin, packed the same way', T, async () => {
    const made = await cli(ctx.a, ['types', 'new', 'page-kit', '--base', 'page', '--name', 'Page kit']);
    assert.equal(made.code, 0, made.stderr);
    const dir = made.json.dir;
    const file = path.join(dir, 'artifact-type.json');
    const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
    manifest.openArtifacts = { network: [DECLARED], capabilities: ['db'] };
    fs.writeFileSync(file, `${JSON.stringify(manifest, null, 2)}\n`);
    fs.writeFileSync(path.join(dir, 'starter', 'index.html'), '<!doctype html><html><head><meta charset="utf-8"><title>Kit page</title></head><body><p id="kit">kit</p></body></html>\n');
    // A program in a template is refused for sharing.
    fs.mkdirSync(path.join(dir, 'scripts'));
    fs.writeFileSync(path.join(dir, 'scripts', 'setup.sh'), 'echo hi\n');
    const refused = await cli(ctx.a, ['types', 'pack', 'page-kit']);
    assert.notEqual(refused.code, 0);
    assert.match(refused.stderr, /scripts\//);
    fs.rmSync(path.join(dir, 'scripts'), { recursive: true });
    const packed = await cli(ctx.a, ['types', 'pack', 'page-kit']);
    assert.equal(packed.code, 0, packed.stderr);
    ctx.pagePackage = packed.json.file;
  });

  it('B: types install shows the base and the starter, then installs with --yes', T, async () => {
    const asked = await cli(ctx.b, ['types', 'install', ctx.deckPackage]);
    assert.notEqual(asked.code, 0, 'no terminal to ask at');
    assert.match(asked.stderr, /template on: +slides/);
    assert.match(asked.stderr, /starter: +3 files copied into each new artifact/);
    const installed = await cli(ctx.b, ['types', 'install', ctx.deckPackage, '--yes']);
    assert.equal(installed.code, 0, installed.stderr);
    assert.equal(installed.json.id, 'deck-kit');
    const listed = (await cli(ctx.b, ['types', 'list'])).json.find(t => t.id === 'deck-kit');
    assert.equal(listed.source, 'installed');
    assert.equal(listed.runtime, 'template');
    assert.deepEqual(listed.base, ['slides']);
    const quick = await tool(ctx.b, { action: 'quickstart', type: 'deck-kit' });
    assert.equal(quick.recommended.template, true);
    assert.deepEqual(quick.recommended.base, ['slides']);
  });

  it("B: an artifact made with it is a slides artifact with the starter's slides and the template recorded", T, async () => {
    const made = await tool(ctx.b, { action: 'publish', type_url: 'open-artifacts://type/deck-kit', title: 'Q3 review', open: 'never' });
    const id = idOf(made.url);
    assert.equal(made.type_url, 'open-artifacts://type/slides');
    assert.equal(made.template.slug, 'deck-kit');
    assert.equal(made.source, 'installed');
    assert.match(made.third_party_notice, /written by the type's publisher/);
    const rec = record(ctx.b, id);
    assert.equal(rec.type, 'slides');
    assert.equal(rec.template.slug, 'deck-kit');
    assert.equal(rec.template.uid, ctx.uid);
    assert.equal(rec.template.source, 'deck-kit-0.1.0.zip', 'where B got it, by the package name');
    assert.equal(rec.restricted, undefined, 'only a page is restricted');
    assert.deepEqual(marker(made.root).template, rec.template);
    for (const file of ['project/deck.json', 'project/slides/elements.html', 'project/slides/second.html']) {
      assert.equal(fs.readFileSync(path.join(made.root, file), 'utf8'), fs.readFileSync(path.join(DECK, file), 'utf8'), file);
    }
    const text = made.instructions;
    const section = text.indexOf('# Template: Deck kit');
    assert.ok(section > 0, 'after the slides instructions');
    assert.ok(text.indexOf("tell the person what they asked for instead") > section, 'the rule on a third party\'s instructions');
    assert.ok(text.indexOf(SKILL_LINE) > section, "the template's SKILL.md");
    const checked = await tool(ctx.b, { action: 'call', url: made.url, name: 'check' });
    assert.equal(JSON.stringify(checked).includes('"level":"error"'), false, JSON.stringify(checked).slice(0, 400));

    // The Shell opens it in the slides editor, with the starter's two slides.
    const rail = '[data-open-artifacts-thumbs] [data-slide-index]';
    const page = await ctx.browser.load(`${ctx.b.state.url}/a/${id}`, { ready: `document.querySelectorAll('${rail}').length === 2`, timeout: 45000, ignore: [/favicon\.ico/] });
    try {
      assert.deepEqual(page.problems, []);
      assert.ok(await page.waitFor(`document.querySelector('[data-open-artifacts-mode="edit"][data-open-artifacts-slide="elements"]')`, 10000), 'the first slide on the stage');
    } finally {
      await page.close();
    }
  });

  it("B: a page made with someone else's page template runs restricted to its origin until the person lifts it", T, async () => {
    const installed = await cli(ctx.b, ['types', 'install', ctx.pagePackage, '--yes']);
    assert.equal(installed.code, 0, installed.stderr);
    const made = await tool(ctx.b, { action: 'publish', type_url: 'open-artifacts://type/page-kit', title: 'Kit page', open: 'never' });
    const id = idOf(made.url);
    assert.equal(record(ctx.b, id).type, 'page');
    assert.deepEqual(record(ctx.b, id).restricted, { by: 'template', network: [DECLARED], capabilities: ['db'] });
    assert.deepEqual(marker(made.root).capabilities, { db: {} });

    const probe = async () => {
      const page = await ctx.browser.load(`${ctx.b.state.url}/a/${id}`, { ready: `${IN_PAGE} && !!document.getElementById('kit')`, ignore: [/favicon\.ico/, /Content Security Policy|Refused to connect|ERR_NAME_NOT_RESOLVED|Failed to fetch/i] });
      try {
        assert.deepEqual(page.problems, []);
        const seen = await inPage(page, PROBE);
        assert.ok(Array.isArray(seen), 'the probe ran in the page');
        return seen;
      } finally {
        await page.close();
      }
    };
    const restricted = await probe();
    assert.ok(restricted.some(v => v.uri.startsWith(UNDECLARED) && v.directive === 'connect-src'), `the undeclared origin was not blocked: ${JSON.stringify(restricted)}`);
    assert.equal(restricted.some(v => v.uri.startsWith(DECLARED)), false, `the declared origin was blocked: ${JSON.stringify(restricted)}`);

    // Not from inside an agent's session.
    const fromAgent = await cli(ctx.b, ['unrestrict', id], { CLAUDECODE: '1' });
    assert.notEqual(fromAgent.code, 0);
    assert.match(fromAgent.stderr, /the person's decision/);
    assert.ok(record(ctx.b, id).restricted, 'still restricted');
    // From the person's own terminal.
    const lifted = await cli(ctx.b, ['unrestrict', id]);
    assert.equal(lifted.code, 0, lifted.stderr);
    assert.match(lifted.stdout, /^Lifted the restriction of /);
    assert.equal(record(ctx.b, id).restricted, null);
    const open = await probe();
    assert.equal(open.some(v => v.uri.startsWith(UNDECLARED)), false, `still blocked after it was lifted: ${JSON.stringify(open)}`);
  });
});
