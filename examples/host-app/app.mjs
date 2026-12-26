/**
 * My App: an agent app that carries Open Artifacts as part of its own product. One chat with a scripted agent, a
 * Templates list and the artifact beside it, all in the app's own page; no page of Open Artifacts but the artifact's.
 *
 * The page is served on loopback here so that the example runs anywhere. An Electron app has the same calls behind its
 * IPC: every one of them is a method of `oa.templates`, and the page needs none of the daemon's addresses or token.
 */
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { build } from 'esbuild';
import { createHarness } from '@openartifactsai/harness-kit';
import { ScriptedAgent } from '../harness-node/agent.mjs';
import { callerOf, hostRuntime } from '../harness-node/harness.mjs';
import { registerTools } from '../harness-node/tools.mjs';
import { wakeHandler } from '../harness-node/wakes.mjs';
import { declaration } from './declaration.mjs';

const BODY_MAX = 32 << 20;
const pageFile = (name) => new URL(`./page/${name}`, import.meta.url);

/**
 * Starts the app. `home` is Open Artifacts' folder in the app's own data (never the one the person's other agent apps
 * share), `workspace` the chat's folder. Answers its page's address and what a test looks at.
 */
export async function startApp({ home, workspace, runtime = hostRuntime(), port = 0, say = () => undefined, ...options }) {
  const agent = new ScriptedAgent({ id: 'chat-1', workspace, title: 'My App chat', print: say });
  /** What the agent was making when it had to wait for the person: it goes on from there when a wake arrives. */
  let waiting = null;
  /** The artifact beside the chat: `{ url, title, viewUrl }`. */
  let shown = null;

  const oa = await createHarness({
    harness: 'my-app',
    agentName: 'My App',
    home,
    ...(runtime ? { runtime } : {}),
    caps: { wake: { resume: true }, tools: 'native', library: 'own' },
    host: {
      ...declaration,
      // An agent needs a template that is not here. The page shows what waits (`oa.templates.requests()`), and the
      // person's click answers it; an app with a rule of its own could return 'install' or 'decline' at once.
      onInstallRequest: (request) => say(`asks to install ${request.entry}`),
    },
    wake: wakeHandler(new Map([[agent.id, agent]]), { onWake: () => void goOn() }),
    log: (line) => say(`[kit] ${line}`),
    ...options,
  });
  await oa.ready();
  await oa.attach({ ...callerOf(agent), title: agent.title, status: 'idle' });
  await registerTools(oa, agent);

  async function show(url, title) {
    shown = { url, title, viewUrl: await oa.viewUrl(url) };
  }

  /** One turn of the scripted agent: makes `title` from `type`. */
  async function make(type, title) {
    const made = await agent.runTool('Artifact', { action: 'publish', type_url: `open-artifacts://type/${type}`, title });
    if (!made.error) {
      waiting = null;
      agent.add('assistant', `Made “${made.title ?? title}”.`);
      return show(made.url, title);
    }
    // A request to the person is out: the turn ends here, and the answer comes as a message (`wake`).
    waiting = made.current?.install_request ? { type, title } : null;
    agent.add('assistant', waiting ? `I need the template ${type}. Please say whether to install it.` : made.error.message);
  }

  /** A message came for the session: what waited for the person goes on. */
  async function goOn() {
    const { type, title } = waiting ?? {};
    waiting = null;
    if (!type) return;
    if (/said no/.test(agent.transcript.at(-1)?.text ?? '')) agent.add('assistant', 'All right, I will leave it.');
    else await make(type, title);
  }

  /** The app's own calls, one per thing its page does. */
  const calls = {
    /** What the page draws. */
    async state() {
      const [{ marketplaces }, requests, installed] = await Promise.all([oa.templates.marketplaces(), oa.templates.requests(), oa.templates.installed()]);
      const entries = (await Promise.all(marketplaces.map((m) => oa.templates.entries(m.name)))).flat();
      return {
        transcript: agent.transcript,
        shown,
        requests: requests.map(({ id, name, summary, marketplace }) => ({ id, name, summary, marketplace })),
        templates: entries.map((e) => ({ entry: e.key, name: e.name, summary: e.summary, installed: e.local?.id ?? null, blocked: e.blocked ?? null })),
        types: installed.filter((t) => t.enabled && t.source === 'builtin').map((t) => t.title),
      };
    },
    install: ({ entry }) => oa.templates.install(entry),
    answer: ({ id, answer }) => oa.templates.answer(id, answer === 'install' ? 'install' : 'decline'),
    form: ({ template }) => oa.templates.form(template),
    /** The start form, filled in: the artifact is made, and the agent gets the person's request. */
    async create({ template, title, values, files = {} }) {
      const added = Object.entries(files).map(([field, list]) => [field, list.map((f) => ({ name: f.name, size: f.size, bytes: Buffer.from(f.base64, 'base64') }))]);
      const { state } = await oa.templates.form(template);
      const made = await oa.templates.create({ template, title, state: { ...state, values: { ...state.values, ...values }, files: Object.fromEntries(added) } });
      agent.add('user', made.prompt);
      // The session takes the artifact over: the comments on it wake this chat.
      await agent.runTool('Artifact', { action: 'adopt', url: made.url });
      await show(made.url, made.title);
      return { url: made.url };
    },
    /** The person writes to the agent: `make <template>: <title>` is all this one understands. */
    async say({ text }) {
      agent.add('user', String(text));
      const [, type, title] = /^make ([\w@-]+):\s*(.+)$/i.exec(String(text)) ?? [];
      if (type) await make(type, title);
      else agent.add('assistant', 'Write “make status-report@my-app: Week 30”.');
    },
  };

  const token = randomBytes(24).toString('base64url');
  const script = (await build({ entryPoints: [pageFile('page.mjs').pathname.replace(/^\/([A-Za-z]:)/, '$1')], bundle: true, format: 'esm', target: 'es2022', write: false, logLevel: 'silent' })).outputFiles[0].text;
  const server = createServer(async (req, res) => {
    const send = (status, type, body) => void res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' }).end(body);
    // This page is this app's: another site must neither reach it by a name of its own nor call it.
    if (req.headers.host !== `127.0.0.1:${server.address().port}`) return send(403, 'text/plain', 'no');
    if (req.method === 'GET' && req.url === '/') return send(200, 'text/html; charset=utf-8', readFileSync(pageFile('index.html'), 'utf8').replace('{{token}}', token));
    if (req.method === 'GET' && req.url === '/page.js') return send(200, 'text/javascript; charset=utf-8', script);
    const given = Buffer.from(String(req.headers['x-my-app'] ?? ''));
    if (given.length !== token.length || !timingSafeEqual(given, Buffer.from(token))) return send(403, 'text/plain', 'no');
    const call = Object.hasOwn(calls, req.url.slice(1)) ? calls[req.url.slice(1)] : null;
    if (req.method !== 'POST' || !call) return send(404, 'text/plain', 'no');
    try {
      const chunks = [];
      let size = 0;
      for await (const chunk of req) {
        if ((size += chunk.length) > BODY_MAX) throw new Error('Too large.');
        chunks.push(chunk);
      }
      send(200, 'application/json', JSON.stringify((await call(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'))) ?? {}));
    } catch (error) {
      send(400, 'application/json', JSON.stringify({ error: error.message }));
    }
  });
  await new Promise((done, fail) => server.once('error', fail).listen(port, '127.0.0.1', done));

  return {
    url: `http://127.0.0.1:${server.address().port}/`,
    oa,
    agent,
    calls,
    async close() {
      server.closeAllConnections();
      await new Promise((done) => server.close(done));
      await oa.detach(callerOf(agent)).catch(() => undefined);
      oa.close();
    },
  };
}
