/**
 * My App against a real daemon, in a temporary home, without a browser: what `page/page.mjs` calls, called. The whole
 * way in Chrome is `e2e/host-app.test.mjs`.
 *
 * Run: node --test examples/host-app/host-app.test.mjs
 */
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { stopDaemon } from '@openartifactsai/harness-kit';
import { startApp } from './app.mjs';

const repo = fileURLToPath(new URL('../..', import.meta.url));
const data = realpathSync(mkdtempSync(join(tmpdir(), 'my-app-')));
const home = join(data, 'open-artifacts');
const workspace = join(data, 'chat');
const kept = { ...process.env };
let app;

async function until(look, what) {
  for (const end = Date.now() + 15_000; Date.now() < end; await new Promise((done) => setTimeout(done, 50))) {
    const value = await look();
    if (value) return value;
  }
  throw new Error(`never: ${what}\n${app?.agent.transcript.map((line) => `${line.role}: ${line.text}`).join('\n')}`);
}

before(async () => {
  mkdirSync(workspace, { recursive: true });
  // The daemon from this repository's sources, on its own port, and no way to the network: what follows works offline.
  Object.assign(process.env, {
    OPEN_ARTIFACTS_DAEMON_BIN: join(repo, 'packages', 'daemon', 'src', 'bin', 'open-artifacts.ts'),
    OPEN_ARTIFACTS_PORT: '0',
    OPEN_ARTIFACTS_BROWSER: 'none',
    OPEN_ARTIFACTS_GITHUB_API: 'http://127.0.0.1:9',
    OPEN_ARTIFACTS_GITHUB_RAW: 'http://127.0.0.1:9',
    OPEN_ARTIFACTS_REGISTRY: 'http://127.0.0.1:9/',
    OPEN_ARTIFACTS_STATISTICS: 'off',
  });
  // The test runner's own folders for types: the app's home has its own.
  for (const name of ['OPEN_ARTIFACTS_HOME', 'OPEN_ARTIFACTS_USER_TYPES', 'OPEN_ARTIFACTS_INSTALLED_TYPES', 'OPEN_ARTIFACTS_HOME_WORKSPACE', 'NODE_TEST_CONTEXT']) delete process.env[name];
  app = await startApp({ home, workspace, runtime: undefined });
});
after(async () => {
  await app?.close();
  await stopDaemon({ home });
  for (const name of Object.keys(process.env)) if (!(name in kept)) delete process.env[name];
  Object.assign(process.env, kept);
  rmSync(data, { recursive: true, force: true });
});

describe('an app that carries Open Artifacts', () => {
  it('has its own templates from the first start, offline, and only what it declared', async () => {
    const state = await until(async () => {
      const now = await app.calls.state();
      return now.templates.find((t) => t.entry === 'meeting-brief@my-app')?.installed && now;
    }, 'the preinstalled template');
    assert.deepEqual(state.templates.map((t) => [t.entry, t.installed !== null, t.blocked !== null]), [
      ['meeting-brief@my-app', true, false],
      ['status-report@my-app', false, false],
      ['sprint-review@my-app', false, false],
      ['landing-page@my-app', false, true],
    ]);
    assert.match(state.templates[3].blocked, /My App does not offer/);
    assert.equal(state.types.length, 2, state.types.join(', '));
    assert.ok(existsSync(join(home, 'types', 'meeting-brief', 'artifact-type.json')));
  });

  it('asks the person for a template the agent needs, and the agent goes on once it is installed', async () => {
    await app.calls.say({ text: 'make status-report@my-app: Week 30' });
    const [request] = await until(async () => (await app.calls.state()).requests.length && (await app.calls.state()).requests, 'the request');
    assert.equal(request.name, 'Status report');
    assert.deepEqual(await app.calls.answer({ id: request.id, answer: 'install' }), { state: 'installed', type: 'status-report' });
    const { shown, requests } = await until(async () => {
      const now = await app.calls.state();
      return now.shown && now;
    }, 'the artifact');
    assert.equal(shown.title, 'Week 30');
    assert.equal(requests.length, 0);
    const told = app.agent.transcript.map((line) => line.text).join('\n');
    assert.ok(!/home page|own terminal|open-artifacts types/.test(told), told);
  });

  it('starts one from its own form, with the person’s file', async () => {
    const { url } = await app.calls.create({ template: 'meeting-brief', title: 'Pricing', values: { topic: 'Q3 pricing' }, files: { notes: [{ name: 'notes.txt', size: 5, base64: Buffer.from('notes').toString('base64') }] } });
    const { root } = await app.agent.runTool('Artifact', { action: 'adopt', url });
    assert.ok(root.startsWith(join(home, 'workspace')), root);
    assert.equal(readFileSync(join(root, 'sources', 'notes.txt'), 'utf8'), 'notes');
    assert.match(app.agent.transcript.findLast((line) => line.role === 'user').text, /Take over artifact/);
  });

  it('keeps its page to itself', async () => {
    assert.equal((await fetch(`${app.url}state`, { method: 'POST' })).status, 403);
    assert.equal((await fetch(app.url)).status, 200);
  });
});
