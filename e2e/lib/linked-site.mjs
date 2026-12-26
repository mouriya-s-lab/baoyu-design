// A site and the computers linked to it, for the suites about what travels between them: the real Node host, or the
// product Worker under `wrangler dev`, behind a relay that counts the Link requests, can be cut (the site is "away" while
// the host goes on) and can lose an answer; and real daemons of their own homes and ports. Import after `./browser.mjs`' `useBrowserPool()` when the suite uses Chrome.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { buildWorkers, startWrangler } from './cloudflare.mjs';
import { freePort, startNode } from './docs-rig.mjs';
import { clickOn } from './host-page.mjs';
import { until } from './http.mjs';
import { repoRoot } from './target.mjs';

const MAIN = path.join(repoRoot, 'packages', 'host', 'src', 'node', 'main.ts');
const CLI = path.join(repoRoot, 'packages', 'daemon', 'src', 'bin', 'open-artifacts.ts');
const IGNORE = [/favicon\.ico/, /fonts\.g/];

/**
 * A TCP relay on `port` in front of `target`, both on 127.0.0.1. `requests` lists the Link routes asked through it
 * (`manifest`, `files`, `events`…), oldest first; `streams()` counts the event streams open now. `cut()` closes every
 * connection and refuses new ones; `mend()` ends that. `loseAnswer(route)`: the next request of that route reaches the
 * site and is done there, and its connection ends before the answer comes back; resolves when that has happened.
 */
async function startRelay(port, target) {
  const requests = [];
  const sockets = new Set();
  const streams = new Set();
  let away = false;
  let losing = null;
  const server = net.createServer(client => {
    if (away) return client.destroy();
    const upstream = net.connect(target, '127.0.0.1');
    for (const socket of [client, upstream]) {
      sockets.add(socket);
      socket.on('error', () => undefined);
      socket.on('close', () => {
        sockets.delete(socket);
        streams.delete(client);
        client.destroy();
        upstream.destroy();
      });
    }
    client.on('data', chunk => {
      for (const [, route] of chunk.toString('latin1').matchAll(/(?:^|\r\n|\n)?(?:GET|POST|PUT|DELETE) \/api\/open-artifacts\.link\.(\w+)[^\r\n]* HTTP\/1\.1\r\n/g)) {
        requests.push(route);
        if (route === 'events') streams.add(client);
        if (losing?.route !== route) continue;
        const { lost } = losing;
        losing = null;
        upstream.unpipe(client);
        upstream.once('data', () => {
          client.destroy();
          lost();
        });
        upstream.resume();
      }
    });
    client.pipe(upstream);
    upstream.pipe(client);
  });
  await new Promise(resolve => server.listen(port, '127.0.0.1', resolve));
  return {
    requests,
    streams: () => streams.size,
    loseAnswer: route => new Promise(lost => (losing = { route, lost })),
    cut() {
      away = true;
      for (const socket of sockets) socket.destroy();
    },
    mend() {
      away = false;
    },
    close: () => {
      for (const socket of sockets) socket.destroy();
      return new Promise(resolve => server.close(resolve));
    },
  };
}

const signingIn = (app, address) => async browser => {
  const home = await browser.load(address(), { ready: "document.getElementById('key')?.value.length > 0", ignore: IGNORE });
  await clickOn(home, "document.querySelector('form[action=\"/auth/owner-key\"] button[type=submit]')", 'Sign in');
  assert.ok(await home.waitFor(`location.href === ${JSON.stringify(`${app}/`)}`, 20000), 'the owner did not sign in');
  await home.close();
};

/** Starts the product Worker under `wrangler dev` with its state in `root`, behind the relay; as {@link startSite}. */
export async function startWorkerSite({ root, vars = {} }) {
  buildWorkers();
  const [port, behind] = [await freePort(), await freePort()];
  const app = `http://localhost:${port}`;
  const key = `owner-${randomBytes(12).toString('hex')}`;
  const relay = await startRelay(port, behind);
  const worker = await startWrangler({
    port: behind,
    state: path.join(root, 'site'),
    vars: { OA_APP_ORIGIN: app, OA_CONTENT_ORIGIN: `http://{id}.content.localhost:${port}`, OA_SIGNING_KEYS: randomBytes(32).toString('hex'), OA_OWNER_KEY: key, ...vars },
    ready: async origin => (await fetch(`${origin}/__open-artifacts/health`)).status === 200,
  });
  return {
    app,
    relay,
    log: worker.log,
    signIn: signingIn(app, () => `${app}/auth/sign-in#key=${key}`),
    async stop() {
      await relay.close();
      await worker.stop();
    },
  };
}

/** Starts the Node host with its data in `root`, behind the relay. `signIn(browser)` signs the owner in. */
export async function startSite({ root, env: more = {} }) {
  const [port, behind] = [await freePort(), await freePort()];
  const app = `http://localhost:${port}`;
  const env = { ...process.env, OA_DATA_DIR: path.join(root, 'site'), OA_PORT: String(behind), OA_BIND: '127.0.0.1', OA_APP_ORIGIN: app, OA_CONTENT_ORIGIN: `http://{id}.content.localhost:${port}`, ...more };
  for (const name of ['OA_OWNER_KEY', 'OA_SIGNING_KEYS']) if (!(name in more)) delete env[name];
  const relay = await startRelay(port, behind);
  const host = startNode([MAIN, 'serve'], env);
  const address = () => /(http:\/\/\S+\/auth\/sign-in#key=\S+)/.exec(host.log)?.[1];
  assert.ok(await until(address, 30000), `the host printed no sign-in address:\n${host.log}`);
  return {
    app,
    relay,
    log: () => host.log,
    signIn: signingIn(app, address),
    async stop() {
      await host.end();
      await relay.close();
    },
  };
}

/**
 * A computer: a daemon from source with its home and workspace in `root`. `cli(args)` runs the command line there as a
 * session of `harness`; `link(site, browser)` links it by the owner's Approve in that browser. `restart()` starts the
 * daemon again, after it was asked to end or, with `{ killed: true }`, was killed in the middle of what it did.
 */
export async function startComputer({ root, harness = 'cli', session = 'e2e-agent', env: more = {} }) {
  const home = path.join(root, 'home');
  const workspace = path.join(root, 'work');
  for (const dir of [home, workspace]) fs.mkdirSync(dir, { recursive: true });
  const env = { ...process.env, OPEN_ARTIFACTS_HOME: home, OPEN_ARTIFACTS_BROWSER: 'none', OPEN_ARTIFACTS_IDLE_MS: '0', OPEN_ARTIFACTS_HARNESS: harness, OPEN_ARTIFACTS_SESSION: session, ...more };
  for (const name of ['OPEN_ARTIFACTS_EXTRA_TYPES', 'OPEN_ARTIFACTS_BUILTIN_TYPES', 'OPEN_ARTIFACTS_SHELL_DIR', 'OPEN_ARTIFACTS_HOME_DIR', 'OPEN_ARTIFACTS_REMOTE', 'OPEN_ARTIFACTS_REMOTE_TOKEN']) if (!(name in more)) delete env[name];
  const port = await freePort();
  let daemon = null;
  const begin = async () => {
    fs.rmSync(path.join(home, 'daemon.json'), { force: true });
    daemon = startNode([CLI, 'daemon', 'run', '--port', String(port)], env, workspace);
    assert.ok(await until(() => fs.existsSync(path.join(home, 'daemon.json')), 30000), `the daemon did not start:\n${daemon.log}`);
  };
  await begin();
  const cli = (args, onStderr) =>
    new Promise(resolve => {
      const child = spawn(process.execPath, [CLI, ...args], { env, cwd: workspace, stdio: ['ignore', 'pipe', 'pipe'] });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', chunk => (stdout += chunk));
      child.stderr.on('data', chunk => {
        stderr += chunk;
        onStderr?.(stderr);
      });
      const timer = setTimeout(() => child.kill(), 90000);
      child.on('close', code => {
        clearTimeout(timer);
        resolve({ code, stdout, stderr });
      });
    });
  const ok = async args => {
    const ran = await cli(args);
    assert.equal(ran.code, 0, `open-artifacts ${args.join(' ')}: ${ran.stdout}${ran.stderr}`);
    return ran.stdout;
  };
  return {
    home,
    workspace,
    url: `http://127.0.0.1:${port}`,
    log: () => daemon.log,
    cli,
    ok,
    /** A tool call by the session; its answer. */
    tool: async (name, args) => JSON.parse(await ok([name, JSON.stringify(args)])),
    /** What the daemon says of an artifact: its folder is `root`. */
    async view(id) {
      const { token } = JSON.parse(fs.readFileSync(path.join(home, 'daemon.json'), 'utf8'));
      return (await fetch(`http://127.0.0.1:${port}/api/open-artifacts.artifact?id=${id}`, { headers: { authorization: `Bearer ${token}` } })).json();
    },
    async link(site, browser, name = 'cloud') {
      let approval = null;
      const linking = cli(['remote', 'add', name, site.app], said => (approval ??= /^Open(?:ed)? (\S+) in (?:your|a) browser/m.exec(said)?.[1] ?? null));
      assert.ok(await until(() => approval, 20000), 'remote add printed no address');
      const approve = await browser.load(approval, { ready: "document.querySelector('button[name=decision][value=approve]')", ignore: IGNORE });
      await clickOn(approve, "document.querySelector('button[name=decision][value=approve]')", 'Approve');
      const linked = await linking;
      assert.equal(linked.code, 0, linked.stderr);
      await approve.close();
    },
    /** Makes the folder `from` (a sample) an artifact of `type`, in the workspace as `name`; its id and folder. */
    async adopt(from, type, name) {
      const folder = path.join(workspace, name);
      fs.cpSync(from, folder, { recursive: true, filter: src => !/[\\/](_agent|history)([\\/]|$)/.test(src.slice(from.length)) });
      const said = await ok(['artifact', JSON.stringify({ action: 'adopt', folder, type_url: `open-artifacts://type/${type}` })]);
      const id = /art_[0-9a-z]+/.exec(JSON.parse(said).url)?.[0];
      assert.ok(id, said);
      return { id, folder };
    },
    async restart({ killed = false } = {}) {
      if (killed) {
        const exited = new Promise(resolve => daemon.once('exit', resolve));
        daemon.kill('SIGKILL');
        await exited;
      } else await daemon.end();
      await begin();
    },
    stop: () => daemon.end(),
  };
}
