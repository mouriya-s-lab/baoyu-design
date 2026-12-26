/**
 * A fake daemon for testing an adapter (`@openartifactsai/harness-kit/testing`): it speaks the Harness API over a real
 * WebSocket on an ephemeral port, in this process, with no dependencies. It writes `daemon.json` in a home of its own,
 * so `createHarness({ harness, home: fake.home, autoStart: false })` finds it as it finds the real daemon.
 *
 *   const fake = await startFakeDaemon();
 *   const harness = await createHarness({ harness: 'my-app', home: fake.home, autoStart: false, wake: … });
 *   await harness.attach({ session: 's1', workspace: '/w' });
 *   assert.equal((await fake.wake({ session: 's1', … })).status, 'resumed');   // the adapter's `wake` answered
 *   fake.setArtifact({ id: 'a1', title: 'Deck', … });
 *   fake.emit({ type: 'artifacts/changed', id: 'a1' });               // `on('artifact')` reports it
 *   fake.drop();                                                      // the adapter reconnects and attaches again
 *   await fake.close();
 *
 * What it answers: `hello` (negotiating `protocols`; `features` as the real daemon lists them, `HARNESS_FEATURES`),
 * `skill.get` (the protocol's skill template, rendered for the adapter's caps), `commands.list` (one entry per
 * {@link FakeDaemonOptions.types}), `session.attach` (with what {@link FakeDaemon.queueInbox} queued),
 * `session.status`, `session.detach`, `session.rename`, `tools.list`, `tools.call`, `agent.wrote`, `artifact.open`,
 * `inbox.take`, `inbox.return` (back in front of the session's queue), `subscribe`, `embed.origins` ({@link FakeDaemonOptions.origins}), `shell.command` (kept in
 * {@link FakeDaemon.shellCommands}; a view this fake did not open is `not_found`), `view.context` (from
 * {@link FakeDaemon.setContext}), `view.open` (an artifact of {@link FakeDaemon.setArtifact}, by
 * `open-artifacts://artifact/<id>` or the fake's own `/a/<id>`; any other address is `invalid_argument`; an adapter with
 * `caps.open.embed: 'view'` gets a ticket that `shell.command` then takes), `runtime.status`, `runtime.update`; any other method is `methodNotFound` unless `handle` answers it. The Library API answers
 * `GET artifact?id=` from {@link FakeDaemon.setArtifact}, `POST artifacts.thumbnail?id=` (kept in
 * {@link FakeDaemon.thumbnails}), and health. {@link FakeDaemon.open} with `view` set plays a top-level view; then
 * {@link FakeDaemon.shellEvent} sends the adapter what its Shell said. {@link FakeDaemon.startSession} sends
 * `session.start`, as the daemon does when the person picks the app for an artifact no session owns, and
 * {@link FakeDaemon.sessionModels} sends `session.models` (the answer as the adapter gave it: the fake does not cut it down as the daemon does). `Harness.daemon.restart()` is refused against a
 * fake (`invalid_argument`): its `daemon.json` names this very process.
 *
 * {@link FakeDaemon.sample} plays the daemon's side of a page's model round: it sends `sample.create`, collects the
 * adapter's `sample.delta` notifications for it, and `cancel()` sends `sample.cancel`:
 *
 *   const round = fake.sample({ turns: [{ role: 'user', content: 'Hi' }] });
 *   const result = await round.result;   // what the adapter's `sample.run` resolved with
 *   round.deltas;                        // the `sample.delta` texts, in order
 *
 * With {@link FakeDaemonOptions.host} it plays the daemon of an app that carries Open Artifacts, and
 * {@link FakeDaemon.installRequest} an agent that needs a template the person decides about:
 *
 *   const fake = await startFakeDaemon({ host: { harness: 'my-app', ...declaration } });
 *   const ask = await fake.installRequest({ entry: 'report@my-app' });   // `host.onInstallRequest` is called
 *   assert.equal(await ask.answer, 'install');                           // what the app said
 *
 * {@link FakeDaemon.media} plays the daemon's side of a media call: it sends `media.create` with a folder of its own
 * (`put.dir`, or with `files: 'url'` only one-time addresses it serves itself), collects `media.progress`, and
 * `cancel()` sends `media.cancel`; `files` reads back what the adapter handed over:
 *
 *   const call = fake.media({ kind: 'image', request: { kind: 'image', prompt: 'A red kite' } });
 *   const result = await call.result;    // the adapter's answer (each file's path, in put.dir or by name)
 *   call.files();                        // the files it handed over: [{ path, bytes }]
 */

import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, readFileSync, readdirSync, existsSync, statSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  HARNESS_FEATURES,
  HARNESS_PATH,
  HARNESS_SUBPROTOCOL,
  LIBRARY_ROUTES,
  PROTOCOL_MAX,
  PROTOCOL_MIN,
  SKILL_ARGUMENT_HINT,
  SKILL_COMMAND,
  TOOL_DEFINITIONS,
  WAKE_SOURCE_KIND,
  artifactUrl,
  renderSkillBody,
  rpcErrorCode,
  skillDescription,
  skillTypesSection,
  type ArtifactDetail,
  type AttachParams,
  type CommandEntry,
  type SkillParams,
  type SkillResult,
  type SkillTypeLine,
  type DaemonToAdapter,
  type EmbedOriginsResult,
  type HarnessEvent,
  type HarnessSampleCreateParams,
  type HarnessMediaCreateParams,
  type HarnessMediaCreateResult,
  type HarnessMediaProgress,
  type MediaKind,
  type HarnessMcpCallToolParams,
  type PageMcpToolResult,
  type HarnessSampleCreateResult,
  type HarnessSampleDelta,
  type HostToShell,
  type InstallAnswer,
  type InstallAnswered,
  type InstallRequest,
  type ShellEventParams,
  type ShellToHost,
  type ViewContextResult,
  type HelloParams,
  type HostOpenParams,
  type InboxMessage,
  type RuntimeSource,
  type RuntimeStatus,
  type RuntimeUpdateResult,
  type SessionModelsResult,
  type SessionStartParams,
  type SessionStartResult,
  type ToolCallResult,
  type ToolDefinition,
  type WakeDeliverParams,
  type WakeDeliverResult,
} from '@openartifactsai/protocol';
import { declareHost, type HostDeclaration } from './host.ts';
import { acceptWebSocket, type WebSocketConnection } from './testing-ws.ts';

/** One call the fake daemon took from an adapter. */
export interface FakeCall {
  method: string;
  params: unknown;
  /** The connection it came on (1 for the first, 2 after one reconnect, …). */
  connection: number;
}

/** An error the adapter answered a call with: its message, and `error.data`'s `code` (`error` when it said none). */
export interface FakeCallError extends Error {
  code: string;
  /** The JSON-RPC `error.code`. */
  rpcCode?: number;
  data?: { code?: string; message?: string; fix?: string };
}

/** One `sample.create` round the fake sent ({@link FakeDaemon.sample}). */
export interface FakeSampleRound {
  /** The round's id (`sample.delta` and `sample.cancel` name it). */
  readonly id: string;
  /** The params sent. */
  readonly params: HarnessSampleCreateParams;
  /** The texts of the adapter's `sample.delta`s for this round, in order. */
  readonly deltas: string[];
  /**
   * The adapter's answer. Rejects with a {@link FakeCallError} when it answered an error, and with code `cancelled` as
   * soon as {@link cancel} is called (an answer that still arrives counts in {@link answers}, not here).
   */
  readonly result: Promise<HarnessSampleCreateResult>;
  /** How many answers (result or error) the adapter sent for this round: 0 or 1, also after a cancel. */
  readonly answers: number;
  /** Sends `sample.cancel` for this round. */
  cancel(): void;
}

/** One `media.create` call the fake sent ({@link FakeDaemon.media}). */
export interface FakeMediaCall {
  readonly id: string;
  readonly params: HarnessMediaCreateParams;
  /** The adapter's `media.progress`es for this call, in order. */
  readonly progress: HarnessMediaProgress[];
  /** The adapter's answer; rejects with a {@link FakeCallError} on a refusal, and with code `cancelled` after {@link cancel}. */
  readonly result: Promise<HarnessMediaCreateResult>;
  /** The call's folder (what `put.dir` named, or where the fake keeps what was put). */
  readonly dir: string;
  /** The files in the call's folder now (the adapter's, by name), with their bytes. */
  files(): Array<{ path: string; bytes: Buffer }>;
  /** Sends `media.cancel` for this call. */
  cancel(): void;
}

/** One `mcp.callTool` the fake sent ({@link FakeDaemon.mcpCall}). */
export interface FakeMcpCall {
  readonly params: HarnessMcpCallToolParams;
  /** The adapter's answer; rejects with a {@link FakeCallError} on a refusal, and with code `cancelled` after {@link cancel}. */
  readonly result: Promise<PageMcpToolResult>;
  /** Sends `mcp.cancel` for this call. */
  cancel(): void;
}

/** Options of {@link startFakeDaemon}. */
export interface FakeDaemonOptions {
  /** The home to write `daemon.json` in (default: a new temporary folder, removed by `close`). */
  home?: string;
  /** The token adapters must say (default: random). */
  token?: string;
  /** The version `hello` answers (default `0.0.0-fake`). */
  version?: string;
  /** The protocol versions it speaks (default this kit's). */
  protocols?: { min: number; max: number };
  /** The features `hello` answers (default the real daemon's, `HARNESS_FEATURES`; `[]` plays an older daemon). */
  features?: string[];
  /** The installed types `skill.get` lists and `commands.list` gives an entry each (default one, `slides`). */
  types?: SkillTypeLine[];
  /** Answers `skill.get` (default: the protocol's template rendered for the adapter's caps and the params). */
  onSkill?: (params: SkillParams) => SkillResult | Promise<SkillResult>;
  /** Answers `commands.list` (default: `/<command> <type> ` per {@link FakeDaemonOptions.types}). */
  onCommands?: (params: { command?: string; locale?: string }) => { commands: CommandEntry[] } | Promise<{ commands: CommandEntry[] }>;
  /** What `tools.list` answers (default the definitions this kit carries). */
  tools?: ToolDefinition[];
  /** Answers `tools.call` (default `{ content: [{ type: 'text', text: 'ok' }] }`). */
  onToolCall?: (name: string, args: Record<string, unknown>) => ToolCallResult | Promise<ToolCallResult>;
  /** Answers any method first; return `undefined` to leave it to the fake. Throw to answer an error. */
  handle?: (method: string, params: unknown) => unknown;
  /** What `embed.origins` answers (default the fake's own origin, as the daemon's). */
  origins?: EmbedOriginsResult;
  /**
   * What `runtime.status` answers, over a default built from what adapters said in `hello`'s `runtime` (each a
   * `registered` runtime; the running one is the fake's version). List `hello.runtime` / `runtime.update` in `features`
   * to have adapters use it.
   */
  runtimeStatus?: Partial<RuntimeStatus>;
  /**
   * The home belongs to this app, which carries Open Artifacts: `host.json` is written as `createHarness({ host })` would,
   * and `daemon.json` names it, so an adapter with the same `harness` and `host` connects.
   */
  host?: HostDeclaration & { harness: string };
  /** What `install.answer` answers (default: `installed` with the entry's name as the type, or `declined`). */
  onInstallAnswer?: (request: InstallRequest, answer: InstallAnswer) => InstallAnswered | Promise<InstallAnswered>;
  /** Answers `runtime.update` (default: nothing to update). */
  onRuntimeUpdate?: (version: string | undefined) => RuntimeUpdateResult | Promise<RuntimeUpdateResult>;
}

/** A running fake daemon. */
export interface FakeDaemon {
  /** Its address, `http://127.0.0.1:<port>`. */
  readonly url: string;
  /** The home its `daemon.json` is in. */
  readonly home: string;
  readonly token: string;
  /** Every call adapters made, in order. */
  readonly calls: FakeCall[];
  /** The params of every `hello`. */
  readonly hellos: HelloParams[];
  /** The sessions attached now, by key (`<harness>:<session>`, else `<harness>:w:<workspace>`). */
  readonly sessions: Map<string, AttachParams>;
  /** Whether an adapter is connected and said hello. */
  readonly connected: boolean;
  /** Sends `wake.deliver` to the connected adapter; answers what it answered (`{ status }` objects included). */
  wake(params: Partial<WakeDeliverParams> & { text: string }): Promise<WakeDeliverResult>;
  /** Sends `host.open` to the connected adapter. */
  open(params: Partial<HostOpenParams> & { url: string }): Promise<{ opened: boolean }>;
  /**
   * Sends `session.start` to the connected adapter, as the daemon does when the person picks the app for an artifact
   * no session owns (missing params get defaults: artifact `a1`, a `slides` deck named `Untitled`, and a first message
   * that names it). `model` and `effort` go as given, as what the person picked. Answers what the adapter answered:
   * `{ started, session?, workspace? }`.
   */
  startSession(params?: { text?: string; artifact?: Partial<SessionStartParams['artifact']>; model?: string; effort?: string }): Promise<SessionStartResult>;
  /**
   * Sends `session.models` to the connected adapter, as the daemon does when the person is about to pick the app.
   * Answers what the adapter answered, as it is: the daemon would drop what is malformed before showing it.
   */
  sessionModels(): Promise<SessionModelsResult>;
  /**
   * Sends `sample.create` to the connected adapter (missing params get defaults: a fresh `id`, artifact `a1`, an empty
   * system prompt, one user turn, tier `default`, 16000 output tokens). `onDelta` sees each `sample.delta` text.
   */
  sample(params?: Partial<HarnessSampleCreateParams>, options?: { onDelta?: (text: string) => void }): FakeSampleRound;
  /** Every `sample.delta` adapters sent, in order (also those of rounds the fake does not know). */
  readonly sampleDeltas: HarnessSampleDelta[];
  /**
   * Sends `media.create` to the connected adapter. Missing params get defaults: a fresh `id`, artifact `a1`, no options.
   * `inputs` are files on this computer (`{name, path, mime}`): handed by path and by a one-time address. `files:
   * 'url'` hands the adapter no folder (`put.url` only) and no input paths, as for an adapter on another computer.
   */
  media(params: { kind: MediaKind; request: HarnessMediaCreateParams['request'] } & Partial<Omit<HarnessMediaCreateParams, 'inputs' | 'put'>> & { inputs?: Array<{ name: string; path: string; mime: string }> }, options?: { files?: 'path' | 'url' }): FakeMediaCall;
  /** Every `media.progress` adapters sent, in order. */
  readonly mediaProgress: HarnessMediaProgress[];
  /**
   * Sends `mcp.callTool` to the connected adapter, as the daemon does for a page's allowed call of `host:<server>`
   * (missing params get defaults: a fresh `id`, artifact `a1`, no arguments). List the servers with
   * `request('mcp.listTools', {})`.
   */
  mcpCall(params: Partial<HarnessMcpCallToolParams> & { server: string; tool: string }): FakeMcpCall;
  /**
   * Sends `install.request` to the connected adapter, as the daemon does when an agent needs a template the person
   * decides about. Missing fields get defaults: a fresh `id`, the entry `report@my-app`, a `docs` template. It waits in
   * `install.requests` until the adapter answers it with other than `failed`; `answer` resolves with what it said.
   */
  installRequest(request?: Partial<InstallRequest>): Promise<{ request: InstallRequest; answer: Promise<InstallAnswer> }>;
  /** Sends any call to the connected adapter. */
  request<M extends keyof DaemonToAdapter>(method: M, params: DaemonToAdapter[M]['params']): Promise<DaemonToAdapter[M]['result']>;
  /** Sends an event to adapters that subscribed. */
  emit(event: HarnessEvent): void;
  /** Queues a message for a session; its next `session.attach` (or `inbox.take`) returns it. */
  queueInbox(session: string, message: Partial<InboxMessage> & { text: string }): void;
  /** What `artifact?id=` answers for this id (missing fields get defaults). */
  setArtifact(artifact: Partial<ArtifactDetail> & { id: string }): ArtifactDetail;
  /** `artifact?id=` answers `not_found` for this id again. */
  removeArtifact(id: string): void;
  /** Resolves with the next call of `method` (or a past one not waited for yet). */
  waitFor(method: string, timeoutMs?: number): Promise<FakeCall>;
  /** The `shell.command`s adapters sent, in order. */
  readonly shellCommands: Array<{ view: string; command: HostToShell }>;
  /** The thumbnails saved, by artifact id (JPEG bytes). */
  readonly thumbnails: Map<string, Uint8Array>;
  /** What `view.context` answers for this artifact id (default `{ at: null, context: null, changed: false }`). */
  setContext(id: string, context: Partial<ViewContextResult>): void;
  /** Sends `shell.event` (what the Shell of top-level view `view` said) to the connected adapter. */
  shellEvent(view: string, event: ShellToHost & { artifact?: string }, session?: string | null): Promise<{ ok: true }>;
  /** Tells subscribed adapters a runtime update exists (`runtime/update`; `installed`: already downloaded). */
  runtimeUpdate(available: string, installed?: boolean): void;
  /** Drops the connection, as a daemon that went away; the server keeps listening. */
  drop(): void;
  /** Stops the server (and removes the home it made). */
  close(): Promise<void>;
}

/** Starts a fake daemon on `127.0.0.1` at an ephemeral port. */
export async function startFakeDaemon(options: FakeDaemonOptions = {}): Promise<FakeDaemon> {
  const madeHome = !options.home;
  const home = options.home ?? mkdtempSync(join(tmpdir(), 'oa-fake-daemon-'));
  const token = options.token ?? randomBytes(16).toString('hex');
  const version = options.version ?? '0.0.0-fake';
  const speaks = options.protocols ?? { min: PROTOCOL_MIN, max: PROTOCOL_MAX };
  const calls: FakeCall[] = [];
  const hellos: HelloParams[] = [];
  const sessions = new Map<string, AttachParams>();
  const inboxes = new Map<string, InboxMessage[]>();
  const artifacts = new Map<string, ArtifactDetail>();
  const contexts = new Map<string, ViewContextResult>();
  const views = new Set<string>();
  const shellCommands: Array<{ view: string; command: HostToShell }> = [];
  const thumbnails = new Map<string, Uint8Array>();
  const waiters: Array<{ method: string; seen: number; done: (call: FakeCall) => void }> = [];
  const taken = new Map<string, number>();
  let connections = 0;
  let socket: WebSocketConnection | null = null;
  let harness = '';
  let said = false;
  let subscribed = false;
  let nextId = 1;
  const pending = new Map<string, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
  const sampleDeltas: HarnessSampleDelta[] = [];
  /** Rounds by their round id: who wants their deltas, and how many answers came. */
  const sampleRounds = new Map<string, { deltas: string[]; onDelta?: (text: string) => void; answers: number }>();
  /** JSON-RPC ids of `sample.create` calls → their round id, kept after a cancel so a late answer is counted. */
  const sampleCalls = new Map<string, string>();
  let nextRound = 1;
  const mediaProgress: HarnessMediaProgress[] = [];
  /** Templates that wait for the person, by request id. */
  const installs = new Map<string, { request: InstallRequest; done: (answer: InstallAnswer) => void }>();
  /** Media calls by id: their progress, and the one-time addresses of their files. */
  const mediaCalls = new Map<string, { progress: HarnessMediaProgress[] }>();
  const mediaLinks = new Map<string, { dir: string; inputs: Map<string, { path: string; mime: string }> }>();

  const keyOf = (params: { session?: string | null; workspace?: string | null }): string =>
    params.session ? `${harness}:${params.session}` : `${harness}:w:${params.workspace ?? ''}`;

  const record = (call: FakeCall): void => {
    calls.push(call);
    for (const waiter of [...waiters]) {
      if (waiter.method !== call.method) continue;
      waiters.splice(waiters.indexOf(waiter), 1);
      taken.set(call.method, calls.filter((c) => c.method === call.method).length);
      waiter.done(call);
    }
  };

  /** Throws a JSON-RPC error with the daemon's number for `code` (`rpcErrorCode`) and `data: { code, message }`. */
  const fail = (code: string, message: string): never => {
    throw Object.assign(new Error(message), { rpc: { code: rpcErrorCode(code), message, data: { code, message } } });
  };

  const types: SkillTypeLine[] = options.types ?? [{ id: 'slides', title: 'Slides', description: 'A slide deck.' }];
  /** The command the adapter's skill answers to: asked for, else the first of its caps, else `open-artifacts`. */
  const commandOf = (asked: unknown): string => (typeof asked === 'string' && asked ? asked : hellos.at(-1)?.caps?.commands?.names?.[0] ?? SKILL_COMMAND);

  /** `skill.get` as the daemon renders it (`harness-skill.ts`), from the adapter's caps and the params alone. */
  const skillOf = (params: SkillParams): SkillResult => {
    const caps = hellos.at(-1)?.caps ?? {};
    const form = params.form ?? 'full';
    if (form !== 'full' && form !== 'entry') fail('invalid_argument', 'form: "entry" or "full".');
    const agentName = params.agentName ?? caps.agentName;
    const tools = params.tools ?? caps.tools;
    const opens = params.opens ?? (caps.open ? 'host' : undefined);
    const o = {
      command: commandOf(params.command),
      ...(agentName ? { agentName } : {}),
      ...(tools ? { tools } : {}),
      ...(params.toolNames ? { toolNames: params.toolNames } : {}),
      ...(opens ? { opens } : {}),
    };
    const body = `${renderSkillBody(o, form)}\n\n${skillTypesSection(types)}`;
    const description = skillDescription(o);
    return { name: o.command, description, argumentHint: SKILL_ARGUMENT_HINT, body, version, etag: createHash('sha256').update(JSON.stringify([o.command, description, body])).digest('hex').slice(0, 16) };
  };

  const commandsOf = (params: { command?: string }): { commands: CommandEntry[] } => {
    const command = commandOf(params.command);
    return { commands: [...types].sort((a, b) => a.id.localeCompare(b.id)).map((t) => ({ text: `/${command} ${t.id} `, type: t.id, title: t.title, description: t.description ?? '' })) };
  };

  const answer = async (method: string, params: Record<string, unknown>): Promise<unknown> => {
    const own = options.handle?.(method, params);
    if (own !== undefined) return await own;
    if (method !== 'hello' && !said) fail('not_granted', 'Say hello first.');
    switch (method) {
      case 'hello': {
        const hello = params as unknown as HelloParams;
        if (hello.token !== token) fail('not_granted', 'Wrong token.');
        const asked = hello.protocols ?? { min: 1, max: 1 };
        const lo = Math.max(asked.min, speaks.min);
        const hi = Math.min(asked.max, speaks.max);
        if (lo > hi) fail('unsupported_protocol', 'No common protocol version.');
        hellos.push(hello);
        harness = hello.harness;
        said = true;
        return { protocol: hi, daemon: version, connection: `c${connections}`, features: [...(options.features ?? HARNESS_FEATURES)] };
      }
      case 'session.attach': {
        const attach = params as unknown as AttachParams;
        const key = keyOf(attach);
        sessions.set(key, attach);
        const inbox = inboxes.get(attach.session ?? '') ?? [];
        inboxes.delete(attach.session ?? '');
        return { key, inbox };
      }
      case 'session.status':
      case 'session.rename':
        return { ok: true };
      case 'session.detach':
        sessions.delete(keyOf(params as { session?: string }));
        return { ok: true };
      case 'tools.list':
        return { tools: options.tools ?? TOOL_DEFINITIONS };
      case 'tools.call': {
        const { name, arguments: args } = params as { name: string; arguments: Record<string, unknown> };
        return options.onToolCall ? await options.onToolCall(name, args ?? {}) : { content: [{ type: 'text', text: 'ok' }] };
      }
      case 'agent.wrote':
        return { ok: true };
      case 'artifact.open': {
        const id = String((params as { url?: string }).url ?? '').replace(/^open-artifacts:\/\/artifact\//, '');
        return { opened: false, view_url: `${server.url}/a/${id}` };
      }
      case 'inbox.take': {
        const session = String((params as { session?: string }).session ?? '');
        const messages = inboxes.get(session) ?? [];
        inboxes.delete(session);
        return { messages };
      }
      case 'inbox.return': {
        // Back in front of what came since, as the real daemon does.
        const session = String((params as { session?: string }).session ?? '');
        const back = (params as { messages?: InboxMessage[] }).messages ?? [];
        inboxes.set(session, [...back, ...(inboxes.get(session) ?? [])]);
        return { ok: true, returned: back.length };
      }
      case 'install.requests':
        return { requests: [...installs.values()].map((i) => i.request) };
      case 'install.answer': {
        const { id, answer } = params as { id: string; answer: InstallAnswer };
        const asked = installs.get(id) ?? fail('not_found', `No request ${id}.`);
        const said: InstallAnswered = (await options.onInstallAnswer?.(asked.request, answer)) ?? (answer === 'install' ? { state: 'installed', type: asked.request.entry.split('@')[0]! } : { state: 'declined' });
        if (said.state !== 'failed') installs.delete(id);
        asked.done(answer);
        return said;
      }
      case 'subscribe':
        subscribed = !!(params as { on?: boolean }).on;
        return { ok: true };
      case 'embed.origins':
        return options.origins ?? { origins: [server.url], entries: [{ origin: server.url, kind: 'daemon', remote: false }] };
      case 'shell.command': {
        const { view, command } = params as { view?: string; command?: HostToShell };
        if (!view || !views.has(view)) fail('not_found', 'No such view.');
        shellCommands.push({ view: view!, command: command! });
        return { ok: true };
      }
      case 'skill.get':
        return options.onSkill ? await options.onSkill(params as SkillParams) : skillOf(params as SkillParams);
      case 'commands.list':
        return options.onCommands ? await options.onCommands(params as { command?: string; locale?: string }) : commandsOf(params as { command?: string });
      case 'view.context': {
        const id = String((params as { url?: string }).url ?? '').replace(/^open-artifacts:\/\/artifact\//, '');
        return contexts.get(id) ?? { at: null, context: null, changed: false };
      }
      case 'view.open': {
        const url = String((params as { url?: unknown }).url ?? '');
        const match = /^open-artifacts:\/\/artifact\/([^/?#]+)$/.exec(url) ?? new RegExp(`^${server.url.replace(/[.]/g, '\\.')}/a/([^/?#]+)/?(?:[?#].*)?$`).exec(url);
        if (!match) return fail('invalid_argument', "url: one of this daemon's artifacts (open-artifacts://artifact/<id> or its /a/<id> address).");
        const found = artifacts.get(match[1]!);
        if (!found) return fail('not_found', `No artifact ${match[1]}.`);
        const viewUrl = `${server.url}/a/${found.id}`;
        const open = hellos.at(-1)?.caps?.open;
        if (!open || typeof open !== 'object' || open.embed !== 'view') return { url: found.url, view_url: found.view_url, title: found.title, embed_url: viewUrl };
        const view = randomBytes(12).toString('hex');
        views.add(view);
        return { url: found.url, view_url: found.view_url, title: found.title, view, embed_url: `${viewUrl}?oa_view=${view}` };
      }
      case 'runtime.status': {
        const runtimes: RuntimeSource[] = hellos
          .filter((h) => h.runtime?.dir && h.runtime.version)
          .map((h) => ({ source: 'registered', dir: h.runtime!.dir, version: h.runtime!.version, protocols: h.protocols ?? { min: 1, max: 1 }, harness: h.harness }));
        const status: RuntimeStatus = {
          running: version,
          selected: runtimes[0] ?? null,
          runtimes,
          missing: [],
          policy: { update: 'prompt', source: 'default' },
          pin: null,
          registry: 'https://registry.npmjs.org/',
          check: null,
          pending: null,
        };
        return { ...status, ...options.runtimeStatus };
      }
      case 'runtime.update': {
        const asked = (params as { version?: unknown }).version;
        const want = typeof asked === 'string' ? asked : undefined;
        return options.onRuntimeUpdate ? await options.onRuntimeUpdate(want) : { installed: null, pending: false, message: 'Nothing to update (fake daemon).' };
      }
      default:
        return fail('method_not_found', `No method ${method}.`);
    }
  };

  const onMessage = async (connection: WebSocketConnection, id: number, text: string): Promise<void> => {
    let message: { id?: string | number; method?: string; params?: Record<string, unknown>; result?: unknown; error?: { code?: number; message: string; data?: { code?: string; message?: string; fix?: string } } };
    try {
      message = JSON.parse(text);
    } catch {
      return;
    }
    if (!message.method) {
      const round = sampleCalls.get(String(message.id));
      if (round !== undefined) {
        const known = sampleRounds.get(round);
        if (known) known.answers++;
      }
      const waiting = pending.get(String(message.id));
      if (!waiting) return;
      pending.delete(String(message.id));
      if (message.error) {
        const data = message.error.data;
        waiting.reject(Object.assign(new Error(message.error.message), { code: data?.code ?? 'error', rpcCode: message.error.code, ...(data ? { data } : {}) }));
      } else waiting.resolve(message.result);
      return;
    }
    record({ method: message.method, params: message.params ?? {}, connection: id });
    if (message.method === 'media.progress' && message.id === undefined) {
      const progress = message.params as Partial<HarnessMediaProgress> | undefined;
      if (typeof progress?.id === 'string' && typeof progress.done === 'number') {
        const said: HarnessMediaProgress = { id: progress.id, done: progress.done, ...(typeof progress.total === 'number' ? { total: progress.total } : {}), ...(typeof progress.note === 'string' ? { note: progress.note } : {}) };
        mediaProgress.push(said);
        mediaCalls.get(progress.id)?.progress.push(said);
      }
      return;
    }
    if (message.method === 'sample.delta' && message.id === undefined) {
      const delta = message.params as Partial<HarnessSampleDelta> | undefined;
      if (typeof delta?.id === 'string' && typeof delta.text === 'string') {
        sampleDeltas.push({ id: delta.id, text: delta.text });
        const round = sampleRounds.get(delta.id);
        if (round) {
          round.deltas.push(delta.text);
          round.onDelta?.(delta.text);
        }
      }
      return;
    }
    try {
      const result = await answer(message.method, message.params ?? {});
      if (message.id !== undefined) connection.sendText(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: result ?? null }));
    } catch (error) {
      const rpc = (error as { rpc?: unknown }).rpc ?? { code: rpcErrorCode('error'), message: (error as Error)?.message ?? String(error) };
      if (message.id !== undefined) connection.sendText(JSON.stringify({ jsonrpc: '2.0', id: message.id, error: rpc }));
    }
  };

  const sendJson = (res: ServerResponse, status: number, body: unknown): void => {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(body));
  };

  const http: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (req.method === 'POST' && url.pathname === `/api/open-artifacts.${LIBRARY_ROUTES.thumbnail}` && req.headers.authorization === `Bearer ${token}`) {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        thumbnails.set(url.searchParams.get('id') ?? '', new Uint8Array(Buffer.concat(chunks)));
        sendJson(res, 200, { thumbnail: 'fake' });
      });
      return;
    }
    if (url.pathname.startsWith('/__media/')) {
      const [token = '', name = ''] = url.pathname.slice('/__media/'.length).split('/').map((part) => decodeURIComponent(part));
      const link = mediaLinks.get(token);
      if (!link || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(name)) {
        req.resume();
        return sendJson(res, 404, { code: 'not_found', message: 'No such file of a running media call.' });
      }
      if (req.method === 'PUT') {
        const chunks: Buffer[] = [];
        req.on('data', (chunk: Buffer) => chunks.push(chunk));
        req.on('end', () => {
          writeFileSync(join(link.dir, name), Buffer.concat(chunks));
          sendJson(res, 200, { ok: true, name });
        });
        return;
      }
      req.resume();
      const input = link.inputs.get(name);
      if (!input) return sendJson(res, 404, { code: 'not_found', message: `No input ${name}.` });
      res.writeHead(200, { 'Content-Type': input.mime });
      res.end(readFileSync(input.path));
      return;
    }
    req.resume();
    if (url.pathname === '/__open-artifacts/health') return sendJson(res, 200, { openArtifacts: 1, version, pid: process.pid });
    if (req.headers.authorization !== `Bearer ${token}`) return sendJson(res, 401, { code: 'not_granted', message: 'Token required.' });
    if (url.pathname === `/api/open-artifacts.${LIBRARY_ROUTES.harnesses}`) {
      // The one adapter it serves (a new connection replaces the old one), as the daemon lists connections.
      const adapters = socket && said && harness ? [{ id: `c${connections}`, harness, caps: hellos.at(-1)?.caps ?? {}, sessions: [...sessions.keys()], polling: false }] : [];
      return sendJson(res, 200, { harnesses: adapters.map((a) => ({ name: a.harness, title: a.harness, agentName: a.harness, connected: true, sessions: [] })), adapters, sessions: [] });
    }
    if (url.pathname === `/api/open-artifacts.${LIBRARY_ROUTES.artifact}`) {
      const found = artifacts.get(url.searchParams.get('id') ?? '');
      return found ? sendJson(res, 200, found) : sendJson(res, 404, { code: 'not_found', message: 'No such artifact.' });
    }
    return sendJson(res, 404, { code: 'not_found', message: `Not served by the fake daemon: ${url.pathname}` });
  });
  http.on('upgrade', (req, sock, head) => {
    if (new URL(req.url ?? '/', 'http://127.0.0.1').pathname !== HARNESS_PATH) {
      sock.end('HTTP/1.1 404 Not Found\r\n\r\n');
      return;
    }
    const connection = acceptWebSocket(req, sock, head, HARNESS_SUBPROTOCOL);
    if (!connection) return;
    // One adapter at a time: a new connection replaces the old one.
    socket?.close();
    const id = ++connections;
    socket = connection;
    said = false;
    subscribed = false;
    connection.handlers = {
      message: (text) => void onMessage(connection, id, text),
      close: () => {
        if (socket !== connection) return;
        socket = null;
        said = false;
        for (const waiting of pending.values()) waiting.reject(new Error('The adapter went away.'));
        pending.clear();
      },
    };
  });
  await new Promise<void>((done) => http.listen(0, '127.0.0.1', done));
  const server = { url: `http://127.0.0.1:${(http.address() as AddressInfo).port}` };
  mkdirSync(home, { recursive: true });
  const { harness: app, ...declaration } = options.host ?? { harness: '' };
  const host = options.host ? { host: declareHost(home, app, declaration) } : {};
  writeFileSync(join(home, 'daemon.json'), JSON.stringify({ url: server.url, port: Number(server.url.split(':')[2]), pid: process.pid, token, version, ...host }));

  /** Sends a call; `onId` learns its JSON-RPC id before it goes out. */
  const send = <M extends keyof DaemonToAdapter>(method: M, params: DaemonToAdapter[M]['params'], onId?: (id: string) => void): Promise<DaemonToAdapter[M]['result']> =>
    new Promise((resolveCall, rejectCall) => {
      if (!socket || !said) {
        rejectCall(Object.assign(new Error('No adapter is connected.'), { code: 'disconnected' }));
        return;
      }
      const id = `d${nextId++}`;
      onId?.(id);
      pending.set(id, { resolve: resolveCall as (value: unknown) => void, reject: rejectCall });
      socket.sendText(JSON.stringify({ jsonrpc: '2.0', id, method, params }));
    });
  const request = <M extends keyof DaemonToAdapter>(method: M, params: DaemonToAdapter[M]['params']): Promise<DaemonToAdapter[M]['result']> => send(method, params);

  const sample = (given: Partial<HarnessSampleCreateParams> = {}, opts: { onDelta?: (text: string) => void } = {}): FakeSampleRound => {
    const params: HarnessSampleCreateParams = {
      id: given.id ?? `r${nextRound++}`,
      artifactId: 'a1',
      artifact: 'Untitled',
      system: '',
      turns: [{ role: 'user', content: 'Hello' }],
      tier: 'default',
      maxOutputTokens: 16_000,
      ...given,
    };
    const state = { deltas: [] as string[], answers: 0, ...(opts.onDelta ? { onDelta: opts.onDelta } : {}) };
    sampleRounds.set(params.id, state);
    let rpcId = '';
    let cancelled: ((error: Error) => void) | null = null;
    const stopped = new Promise<never>((_, reject) => (cancelled = reject));
    stopped.catch(() => undefined);
    const answered = send('sample.create', params, (id) => {
      rpcId = id;
      sampleCalls.set(id, params.id);
    });
    const result = Promise.race([answered, stopped]);
    result.catch(() => undefined);
    return {
      id: params.id,
      params,
      deltas: state.deltas,
      result,
      get answers() {
        return state.answers;
      },
      cancel() {
        // The call stays known (its id), so an answer that still comes is counted, not lost.
        pending.delete(rpcId);
        if (socket && said) socket.sendText(JSON.stringify({ jsonrpc: '2.0', method: 'sample.cancel', params: { id: params.id } }));
        cancelled?.(Object.assign(new Error(`Round ${params.id} was cancelled.`), { code: 'cancelled' }));
      },
    };
  };

  const media: FakeDaemon['media'] = (given, opts = {}) => {
    const dir = mkdtempSync(join(home, 'media-'));
    const token = randomBytes(12).toString('hex');
    const inputs = given.inputs ?? [];
    mediaLinks.set(token, { dir, inputs: new Map(inputs.map((i) => [i.name, { path: i.path, mime: i.mime }])) });
    const base = `${server.url}/__media/${token}`;
    const byUrl = opts.files === 'url';
    const { inputs: _inputs, ...rest } = given;
    const params: HarnessMediaCreateParams = {
      id: given.id ?? `m${nextRound++}`,
      artifactId: 'a1',
      artifact: 'Untitled',
      options: {},
      ...rest,
      inputs: inputs.map((i) => ({ name: i.name, mime: i.mime, bytes: statSync(i.path).size, url: `${base}/${encodeURIComponent(i.name)}`, ...(byUrl ? {} : { path: i.path }) })),
      put: byUrl ? { url: base } : { dir, url: base },
    };
    const state = { progress: [] as HarnessMediaProgress[] };
    mediaCalls.set(params.id, state);
    let rpcId = '';
    let cancelled: ((error: Error) => void) | null = null;
    const stopped = new Promise<never>((_, reject) => (cancelled = reject));
    stopped.catch(() => undefined);
    const result = Promise.race([send('media.create', params, (id) => (rpcId = id)), stopped]);
    result.catch(() => undefined);
    return {
      id: params.id,
      params,
      progress: state.progress,
      result,
      dir,
      files: () => (existsSync(dir) ? readdirSync(dir).map((name) => ({ path: name, bytes: readFileSync(join(dir, name)) })) : []),
      cancel() {
        pending.delete(rpcId);
        if (socket && said) socket.sendText(JSON.stringify({ jsonrpc: '2.0', method: 'media.cancel', params: { id: params.id } }));
        cancelled?.(Object.assign(new Error(`Call ${params.id} was cancelled.`), { code: 'cancelled' }));
      },
    };
  };

  const mcpCall = (given: Partial<HarnessMcpCallToolParams> & { server: string; tool: string }): FakeMcpCall => {
    const params: HarnessMcpCallToolParams = { id: given.id ?? `m${nextRound++}`, artifactId: 'a1', arguments: {}, ...given };
    let rpcId = '';
    let cancelled: ((error: Error) => void) | null = null;
    const stopped = new Promise<never>((_, reject) => (cancelled = reject));
    stopped.catch(() => undefined);
    const result = Promise.race([send('mcp.callTool', params, (id) => (rpcId = id)), stopped]);
    result.catch(() => undefined);
    return {
      params,
      result,
      cancel() {
        pending.delete(rpcId);
        if (socket && said) socket.sendText(JSON.stringify({ jsonrpc: '2.0', method: 'mcp.cancel', params: { id: params.id } }));
        cancelled?.(Object.assign(new Error(`Call ${params.id} was cancelled.`), { code: 'cancelled' }));
      },
    };
  };

  return {
    url: server.url,
    home,
    token,
    calls,
    hellos,
    sessions,
    get connected() {
      return !!socket && said;
    },
    async wake(params) {
      const artifact = params.artifact ?? artifactUrl(params.artifactId ?? 'a1');
      const full: WakeDeliverParams = {
        session: params.session ?? null,
        workspace: params.workspace ?? null,
        artifact,
        artifactId: params.artifactId ?? artifact.replace(/^open-artifacts:\/\/artifact\//, ''),
        text: params.text,
        source: params.source ?? {
          kind: WAKE_SOURCE_KIND,
          artifactId: params.artifactId ?? artifact.replace(/^open-artifacts:\/\/artifact\//, ''),
          url: artifact,
          title: 'Untitled',
          root: '',
          viewUrl: `${server.url}/a/${params.artifactId ?? ''}`,
          threads: [],
          requests: [],
          summary: params.text.slice(0, 120),
          reason: 'comment',
          from: { kind: 'owner' },
        },
      };
      const result = (await request('wake.deliver', full)) as WakeDeliverResult | WakeDeliverResult['status'];
      return typeof result === 'string' ? { status: result } : result;
    },
    open(params) {
      const id = params.url.replace(/^open-artifacts:\/\/artifact\//, '');
      if (params.view) views.add(params.view);
      return request('host.open', { ...params, session: params.session ?? null, view_url: params.view_url ?? `${server.url}/a/${id}` });
    },
    startSession(params = {}) {
      const id = params.artifact?.id ?? 'a1';
      const url = params.artifact?.url ?? artifactUrl(id);
      const artifact: SessionStartParams['artifact'] = { id, url, title: 'Untitled', type: 'slides', root: join(home, 'artifacts', id), ...params.artifact };
      return request('session.start', { text: params.text ?? `Take over artifact ${url}.`, artifact, ...(params.model !== undefined ? { model: params.model } : {}), ...(params.effort !== undefined ? { effort: params.effort } : {}) });
    },
    sessionModels() {
      return request('session.models', {});
    },
    async installRequest(given = {}) {
      const entry = given.entry ?? 'report@my-app';
      const full: InstallRequest = {
        id: `ins_fake${nextRound++}`,
        entry,
        name: 'Report',
        summary: 'A report.',
        base: ['docs'],
        marketplace: entry.split('@')[1] ?? 'my-app',
        official: false,
        at: new Date().toISOString(),
        sessions: [],
        ...given,
      };
      const answer = new Promise<InstallAnswer>((done) => installs.set(full.id, { request: full, done }));
      await request('install.request', full);
      return { request: full, answer };
    },
    request,
    sample,
    sampleDeltas,
    media,
    mediaProgress,
    mcpCall,
    emit(event) {
      if (socket && said && subscribed) socket.sendText(JSON.stringify({ jsonrpc: '2.0', method: 'event', params: event }));
    },
    queueInbox(session, message) {
      const list = inboxes.get(session) ?? [];
      list.push({ kind: 'wake', at: new Date().toISOString(), ...message });
      inboxes.set(session, list);
    },
    setArtifact(artifact) {
      const now = new Date().toISOString();
      const detail: ArtifactDetail = {
        url: artifactUrl(artifact.id),
        title: 'Untitled',
        type: 'slides',
        typeTitle: 'Slides',
        typeMissing: false,
        root: join(home, 'artifacts', artifact.id),
        view_url: `${server.url}/a/${artifact.id}`,
        page_url: `${server.url}/a/${artifact.id}/page`,
        owner: null,
        pinned: false,
        createdAt: now,
        updatedAt: now,
        openedAt: null,
        contentAt: null,
        thumbnail: null,
        shared: false,
        open: false,
        bytes: 0,
        ...artifact,
      };
      artifacts.set(artifact.id, detail);
      return detail;
    },
    removeArtifact(id) {
      artifacts.delete(id);
    },
    shellCommands,
    thumbnails,
    setContext(id, context) {
      contexts.set(id, { at: null, context: null, changed: false, ...context });
    },
    shellEvent(view, event, session = null) {
      const params: ShellEventParams = { view, session, event } as ShellEventParams;
      return request('shell.event', params) as Promise<{ ok: true }>;
    },
    waitFor(method, timeoutMs = 5000) {
      const seen = taken.get(method) ?? 0;
      const past = calls.filter((c) => c.method === method);
      if (past.length > seen) {
        taken.set(method, seen + 1);
        return Promise.resolve(past[seen]!);
      }
      return new Promise((resolveWait, rejectWait) => {
        const timer = setTimeout(() => {
          waiters.splice(waiters.indexOf(waiter), 1);
          rejectWait(new Error(`No ${method} call within ${timeoutMs} ms.`));
        }, timeoutMs);
        const waiter = {
          method,
          seen,
          done: (call: FakeCall) => {
            clearTimeout(timer);
            resolveWait(call);
          },
        };
        waiters.push(waiter);
      });
    },
    runtimeUpdate(available, installed = false) {
      if (socket && said && subscribed) socket.sendText(JSON.stringify({ jsonrpc: '2.0', method: 'event', params: { type: 'runtime/update', current: version, available, installed } }));
    },
    drop() {
      socket?.close(1012);
    },
    async close() {
      socket?.close(1001);
      const closed = new Promise<void>((done) => http.close(() => done()));
      http.closeAllConnections?.();
      await closed;
      if (madeHome) rmSync(home, { recursive: true, force: true });
    },
  };
}
