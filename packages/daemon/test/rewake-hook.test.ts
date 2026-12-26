/**
 * A comment wakes an idle session of the Claude desktop app. Claude Code starts a plugin's monitor only in its terminal, so
 * the plugin's background `Stop` hook (`asyncRewake`) waits there instead, and ends with exit code 2 once a message waits:
 * Claude Code then starts a turn, whose `UserPromptSubmit` hook hands the message over.
 *
 * The commands are the ones in `plugins/claude-code/hooks/hooks.json`, run from source against an in-process daemon in a
 * temporary OPEN_ARTIFACTS_HOME; the test stands in for Claude Code.
 *
 *  (a) A request from the page: the hook ends with 2 and names the artifact, and the next hook has the request.
 *  (b) In the terminal, in `claude -p`, and in a session without artifacts, the hook ends at once with 0.
 *  (c) The next `Stop` starts another: the one before it ends with 0, and only the new one wakes.
 *  (d) The daemon restarts while the hook waits: a request sent after that still wakes the session.
 *  (e) The app is killed: its hook ends too.
 *  (f) The page hears whether the session is woken: while the hook waits, and in the terminal while the plugin's monitor
 *      (`monitors/monitors.json`) runs; not before, nor once they are gone.
 *  (g) A script the agent runs calls the command line and reads only the answer it asked for: what came for the session
 *      meanwhile is not taken with it. It keeps the turn going, or wakes the session once that ended.
 *  (h) The command line still hands over what waits where nothing else does (a session without hooks), and to a call
 *      that asks for comments.
 *  (i) So does a tool call of the session itself, `ShowArtifact` in what Claude Code gives its model.
 */

import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import { createServer as createNetServer, type AddressInfo } from 'node:net';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { api, readDaemon } from '@openartifactsai/harness-kit';
import type { DaemonState } from '@openartifactsai/protocol';
import { startDaemon, type Daemon } from '../src/daemon.ts';
import { tempDir, TEST_HOME } from './helpers.ts';

const T = { timeout: 60_000 };
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const CLI = path.join(REPO, 'packages', 'daemon', 'src', 'bin', 'open-artifacts.ts');
const { hooks } = JSON.parse(fs.readFileSync(path.join(REPO, 'plugins', 'claude-code', 'hooks', 'hooks.json'), 'utf8')) as {
  hooks: Record<string, Array<{ hooks: Array<{ asyncRewake?: boolean; args: string[] }> }>>;
};

/** The arguments after the launcher of the plugin's hooks of an event: the background ones, or the others. */
const commands = (event: string, background: boolean): string[][] =>
  hooks[event]
    .flatMap((entry) => entry.hooks)
    .filter((hook) => !!hook.asyncRewake === background)
    .map((hook) => hook.args.slice(1));

async function until(check: () => boolean | Promise<boolean>, timeoutMs = 15_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return Boolean(await check());
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createNetServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo;
      server.close(() => resolve(port));
    });
  });
}

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
};

describe('a comment wakes an idle session of the Claude desktop app', () => {
  const children: number[] = [];
  let workspace = '';
  let port = 0;
  let daemon: Daemon | null = null;
  let state: DaemonState | null = null;
  let hookEnv: NodeJS.ProcessEnv = {};

  const start = async () => {
    daemon = await startDaemon({ port, quiet: true });
    assert.ok(
      await until(async () => {
        state = await readDaemon(TEST_HOME);
        return Boolean(state);
      }, 15_000),
      'the daemon did not start',
    );
  };

  const stop = async () => {
    if (!daemon) return;
    const closing = daemon;
    daemon = null;
    state = null;
    const closed = new Promise<void>((resolve) => {
      if (!closing.server.listening) return resolve();
      closing.server.once('close', () => resolve());
    });
    closing.close();
    await Promise.all([closed, closing.drained()]);
  };

  /** Runs a hook as Claude Code does: its input on stdin. `ended` resolves with its exit code and output. */
  const run = (args: string[], session: string, entrypoint = 'claude-desktop', env: NodeJS.ProcessEnv = {}) => {
    const child: ChildProcess = spawn(process.execPath, [CLI, ...args], {
      env: { ...hookEnv, CLAUDE_CODE_ENTRYPOINT: entrypoint, ...env },
      cwd: workspace,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    if (child.pid) children.push(child.pid);
    const out = { stdout: '', stderr: '' };
    child.stdout?.on('data', (chunk) => (out.stdout += String(chunk)));
    child.stderr?.on('data', (chunk) => (out.stderr += String(chunk)));
    child.stdin!.end(JSON.stringify({ session_id: session, cwd: workspace, hook_event_name: args[1] }));
    return {
      child,
      stdout: () => out.stdout,
      ended: new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) =>
        child.once('close', (code) => resolve({ code, ...out })),
      ),
    };
  };

  const [handOver] = commands('UserPromptSubmit', false);
  const [stopHook] = commands('Stop', false);
  const [wake] = commands('Stop', true);

  /** How often the daemon said a background hook of the session waits. */
  const waits = (session: string): number => {
    const logPath = path.join(TEST_HOME, 'logs', 'daemon.log');
    if (!fs.existsSync(logPath)) return 0;
    return fs.readFileSync(logPath, 'utf8').split(`idle claude-code:${session}: a background hook waits`).length - 1;
  };

  /** The end of a turn: both `Stop` hooks at once, as Claude Code runs them. Resolves once the background one waits. */
  const endTurn = async (session: string) => {
    const beforeWaits = waits(session);
    const background = run(wake, session);
    assert.equal((await run(stopHook, session).ended).stdout, '');
    assert.ok(await until(() => waits(session) > beforeWaits || background.child.exitCode !== null, 15_000), 'the hook did not start to wait');
    return background;
  };

  /** Whether the artifact's page is told that its session is woken (`TypeApiPresence.wakesIdle`). */
  const wakes = async (id: string): Promise<boolean | undefined> => {
    const res = await fetch(`${state!.url}/api/open-artifacts.type.presence?id=${id}`, { headers: { Authorization: `Bearer ${daemon!.typeToken('note')}` } });
    return ((await res.json()) as { wakesIdle?: boolean }).wakesIdle;
  };

  const ask = (id: string, text: string) => api<{ via: string; nudged: boolean }>(state!, 'artifacts.ask', { id, text });

  const urlOf = (id: string): string => `open-artifacts://artifact/${id}`;

  /** What a command line call prints in the session's shell (`open-artifacts artifact '{…}'`), as a script there reads it. */
  const command = async (session: string, name: string, args: Record<string, unknown>) => {
    const env = { OPEN_ARTIFACTS_HARNESS: 'claude-code', CLAUDE_CODE_SESSION_ID: session };
    return JSON.parse((await run([name, JSON.stringify(args)], session, 'claude-desktop', env).ended).stdout) as { messages?: string[] };
  };

  const publish = async (session: string, title: string): Promise<string> => {
    const result = await api<{ url?: string; error?: unknown }>(state!, 'tools.call', {
      name: 'Artifact',
      arguments: { action: 'publish', type_url: 'open-artifacts://type/note', title, open: 'never' },
      caller: { harness: 'claude-code', session, workspace },
    });
    assert.match(String(result.url), /^open-artifacts:\/\/artifact\/art_/, JSON.stringify(result.error));
    return result.url!.split('/').pop()!;
  };

  before(async () => {
    workspace = tempDir('rewake-ws-');
    const type = path.join(process.env.OPEN_ARTIFACTS_USER_TYPES!, 'note');
    fs.mkdirSync(type, { recursive: true });
    fs.writeFileSync(path.join(type, 'artifact-type.json'), JSON.stringify({ schema: 1, id: 'note', title: 'Note', server: { kind: 'static', entry: 'index.html' } }));
    fs.writeFileSync(path.join(type, 'index.html'), '<!doctype html><title>Note</title>');
    fs.writeFileSync(path.join(type, 'SKILL.md'), '---\nname: note\ndescription: A note.\n---\nWrite index.html.\n');
    port = await freePort();
    hookEnv = { ...process.env, OPEN_ARTIFACTS_HOME: TEST_HOME, OPEN_ARTIFACTS_APP_HOME: TEST_HOME };
    for (const name of ['CLAUDE_CODE_SESSION_ID', 'OPEN_ARTIFACTS_SESSION', 'OPEN_ARTIFACTS_HARNESS', 'ORCA_PANE_KEY']) {
      delete hookEnv[name];
    }
    await start();
  }, T);

  after(async () => {
    for (const pid of children) {
      if (alive(pid)) {
        try {
          process.kill(pid, 'SIGKILL');
        } catch {
          /* already gone */
        }
      }
    }
    await stop();
  });

  it('(a) a request ends the waiting hook with exit code 2, and the turn it starts has the request', T, async () => {
    const id = await publish('desk-a', 'Trends');
    const hook = await endTurn('desk-a');
    const sent = await ask(id, 'Make the third figure hopeful');
    assert.deepEqual([sent.via, sent.nudged], ['inbox', true]);
    const { code, stdout, stderr } = await hook.ended;
    assert.equal(code, 2);
    assert.equal(stdout, '');
    assert.match(stderr, new RegExp(`^Open Artifacts: The person sent comments or requests from the artifact "Trends"\\. .*open-artifacts://artifact/${id}`));
    assert.doesNotMatch(stderr, /hopeful/, 'the notice says nothing a page wrote but the title');
    const turn = JSON.parse((await run(handOver, 'desk-a').ended).stdout) as {
      hookSpecificOutput: { hookEventName: string; additionalContext: string };
    };
    assert.equal(turn.hookSpecificOutput.hookEventName, 'UserPromptSubmit');
    assert.match(turn.hookSpecificOutput.additionalContext, /Make the third figure hopeful/);
  });

  it('(b) in the terminal, in claude -p and without artifacts the hook ends at once', T, async () => {
    await publish('desk-b', 'Quiet');
    const ends = await Promise.all([run(wake, 'desk-b', 'cli').ended, run(wake, 'desk-b', 'sdk-cli').ended, run(wake, 'desk-none').ended]);
    assert.deepEqual(ends, Array(3).fill({ code: 0, stdout: '', stderr: '' }));
  });

  it('(c) the hook of the next turn replaces the one that waits', T, async () => {
    const id = await publish('desk-c', 'Twice');
    const first = await endTurn('desk-c');
    const second = await endTurn('desk-c');
    assert.deepEqual(await first.ended, { code: 0, stdout: '', stderr: '' });
    await ask(id, 'Again');
    assert.equal((await second.ended).code, 2);
  });

  it('(d) a daemon that restarts while the hook waits still wakes the session', T, async () => {
    const id = await publish('desk-d', 'Restart');
    const hook = await endTurn('desk-d');
    const beforeWaits = waits('desk-d');
    await stop();
    await start();
    assert.ok(await until(() => waits('desk-d') > beforeWaits, 20_000), 'the hook did not wait again');
    await ask(id, 'After the restart');
    assert.equal((await hook.ended).code, 2);
  });

  it('(e) the hook ends with the app that started it', T, async () => {
    await publish('desk-e', 'Closed');
    const beforeWaits = waits('desk-e');
    const app = spawn(
      process.execPath,
      [
        '-e',
        `const c = require('node:child_process').spawn(process.execPath, process.argv.slice(1), { stdio: ['pipe', 'ignore', 'ignore'] }); c.stdin.end(JSON.stringify({ session_id: 'desk-e' })); console.log(c.pid); setInterval(() => {}, 1000);`,
        CLI,
        ...wake,
      ],
      { env: { ...hookEnv, CLAUDE_CODE_ENTRYPOINT: 'claude-desktop' }, cwd: workspace, stdio: ['ignore', 'pipe', 'inherit'] },
    );
    if (app.pid) children.push(app.pid);
    const pid = Number(await new Promise<string>((resolve) => app.stdout!.once('data', (chunk) => resolve(String(chunk)))));
    children.push(pid);
    assert.ok(await until(() => waits('desk-e') > beforeWaits, 15_000), 'the hook did not start to wait');
    app.kill('SIGKILL');
    assert.ok(await until(() => !alive(pid), 15_000), 'the hook outlived the app');
  });

  it('(f) the page is told whether the session is woken', T, async () => {
    const desk = await publish('desk-f', 'In the app');
    assert.equal(await wakes(desk), false, 'nothing of the session listens yet');
    const hook = await endTurn('desk-f');
    assert.equal(await wakes(desk), true);
    hook.child.kill('SIGKILL');
    assert.ok(await until(async () => !(await wakes(desk)), 15_000), 'a hook that is gone still counts');

    const term = await publish('term-f', 'In the terminal');
    assert.equal(await wakes(term), false);
    const [monitor] = JSON.parse(fs.readFileSync(path.join(REPO, 'plugins', 'claude-code', 'monitors', 'monitors.json'), 'utf8')) as Array<{ command: string }>;
    const watch = run(monitor!.command.split('open-artifacts.mjs" ')[1]!.split(' '), 'term-f', 'cli', { CLAUDE_CODE_SESSION_ID: 'term-f' });
    assert.ok(await until(async () => (await wakes(term)) === true, 15_000), 'the monitor does not count');
    await ask(term, 'Bigger');
    assert.ok(await until(() => watch.stdout().includes('In the terminal'), 15_000), 'the monitor said nothing');
    watch.child.kill('SIGKILL');
    assert.ok(await until(async () => !(await wakes(term)), 15_000), 'a monitor that is gone still counts');
  });

  it('(g) a script that uses the command line takes nothing from the session', T, async () => {
    const id = await publish('desk-g', 'Report');
    const idle = await endTurn('desk-g');
    await ask(id, 'Redraw the chart');
    assert.equal((await idle.ended).code, 2);
    assert.match((await run(handOver, 'desk-g').ended).stdout, /Redraw the chart/);

    // The agent redraws it with a script; the person sends two more meanwhile.
    await ask(id, 'Name the source');
    await ask(id, 'And date it');
    assert.equal((await command('desk-g', 'artifact', { action: 'read', url: urlOf(id) })).messages, undefined);
    assert.equal((await command('desk-g', 'comments', { action: 'reply', url: urlOf(id) })).messages, undefined, 'nor does a call that fails');
    const goesOn = JSON.parse((await run(stopHook, 'desk-g').ended).stdout) as { decision: string; reason: string };
    assert.equal(goesOn.decision, 'block');
    assert.match(goesOn.reason, /Name the source[\s\S]*And date it/);

    // One sent as the turn ends, while a script of it still runs in the background.
    const next = await endTurn('desk-g');
    await ask(id, 'Then print it');
    await command('desk-g', 'artifact', { action: 'read', url: urlOf(id) });
    assert.equal((await next.ended).code, 2);
    assert.match((await run(handOver, 'desk-g').ended).stdout, /Then print it/);
  });

  it('(h) the command line hands over what waits to a session without hooks, and to a call that asks for comments', T, async () => {
    const plain = await publish('skill-h', 'Only the skill');
    await ask(plain, 'Shorter');
    assert.match((await command('skill-h', 'artifact', { action: 'read', url: urlOf(plain) })).messages!.join(), /Shorter/);

    const id = await publish('desk-h', 'Asked for');
    await run(handOver, 'desk-h').ended;
    await ask(id, 'Longer');
    assert.match((await command('desk-h', 'comments', { action: 'read', url: urlOf(id) })).messages!.join(), /Longer/);
    assert.equal((await run(stopHook, 'desk-h').ended).stdout, '', 'handed over twice');
  });

  it('(i) a tool call of the session itself hands over what waits, ShowArtifact where the model reads it', T, async () => {
    const id = await publish('desk-i', 'Shown');
    await run(handOver, 'desk-i').ended;
    await ask(id, 'Wider');
    const res = await fetch(`${state!.url}/mcp`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${state!.token}`,
        'Content-Type': 'application/json',
        'X-Open-Artifacts-UI': '1',
        'X-Open-Artifacts-Harness': 'claude-code',
        'X-Open-Artifacts-Session': 'desk-i',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'ShowArtifact', arguments: { url: urlOf(id) } } }),
    });
    const { result } = (await res.json()) as { result: { content: Array<{ text: string }>; structuredContent: { url: string; messages: string[] } } };
    assert.equal(result.structuredContent.url, urlOf(id));
    // Claude Code gives its model `structuredContent` alone.
    assert.match(result.structuredContent.messages.join(), /Wider/);
    assert.match(result.content.map((block) => block.text).join(), /Wider/);
    assert.equal((await run(stopHook, 'desk-i').ended).stdout, '', 'handed over twice');
  });
});
