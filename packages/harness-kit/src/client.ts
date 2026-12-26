/**
 * A Harness API connection (`/__harness`, JSON-RPC 2.0 over a WebSocket): it says hello, answers the daemon's calls,
 * and when the daemon goes away it reconnects with backoff and attaches its sessions again.
 *
 * Uses the global `WebSocket` (Node ≥ 22, Electron's Node).
 */

import {
  HARNESS_PATH,
  HARNESS_SUBPROTOCOL,
  LEGACY_HARNESS_SUBPROTOCOL,
  OpenArtifactsError,
  PendingCalls,
  PROTOCOL_MAX,
  PROTOCOL_MIN,
  RPC_ERRORS,
  type AdapterCaps,
  type AdapterToDaemon,
  type AdapterToDaemonNotifications,
  type AttachParams,
  type DaemonCallHandlers,
  type DaemonState,
  type DaemonToAdapter,
  type DaemonToAdapterNotifications,
  type HarnessEvent,
  type HelloParams,
  type HelloResult,
  type RpcRequest,
  type RpcResponse,
  type SessionParams,
  type SessionStatus,
  type ToolCallResult,
  type ToolDefinition,
  rpcErrorCode,
} from '@openartifactsai/protocol';
import { ensureDaemon, openArtifactsHome, readDaemon, type EnsureDaemonOptions } from './daemon.ts';
import { servesHost } from './host.ts';
import { envValue } from './legacy.ts';

/**
 * Connection state reported to {@link HarnessClientOptions.onState}: `disconnected` when the connection dropped (the
 * client reconnects by itself), `stopped` when the host stopped the daemon on purpose ({@link HarnessClient.halt}: no
 * reconnecting until it asks again).
 */
export type HarnessConnectionState = 'connected' | 'disconnected' | 'stopped';

/**
 * What a handler returns to send no answer at all (a `sample.create` round the daemon cancelled: the daemon has stopped
 * waiting for it, and an answer would only be noise).
 */
export const NO_REPLY: unique symbol = Symbol('open-artifacts.no-reply');

/** Handlers for the daemon's calls, as {@link HarnessClientOptions.handlers} takes them: each may answer {@link NO_REPLY}. */
export type ClientCallHandlers = {
  [M in keyof DaemonToAdapter]?: (params: DaemonToAdapter[M]['params']) => Promise<DaemonToAdapter[M]['result'] | typeof NO_REPLY> | DaemonToAdapter[M]['result'] | typeof NO_REPLY;
};

/** What else `hello` says besides the harness, its caps and the token. `protocols` defaults to what this kit speaks. */
export type HelloExtras = Omit<HelloParams, 'harness' | 'token' | 'caps'>;

/** Options of {@link HarnessClient}. */
export interface HarnessClientOptions {
  /** The harness name said in `hello`. */
  harness: string;
  caps?: AdapterCaps;
  /** More of `hello`: `kit`, `profile`, `runtime`, `protocols`. */
  hello?: HelloExtras;
  /**
   * Answers the daemon's calls (`wake.deliver`, `host.open`, `shell.event`, `sample.create`). A handler that throws an
   * `OpenArtifactsError` answers its `code` in `error.data`; any other throw answers a bare server error.
   */
  handlers?: DaemonCallHandlers | ClientCallHandlers;
  /** Takes events; when set, the client subscribes after connecting. */
  onEvent?: (event: HarnessEvent) => void;
  /** Takes the daemon's other notifications (`sample.cancel`); `event` goes to {@link onEvent}. */
  onNotification?: <N extends Exclude<keyof DaemonToAdapterNotifications, 'event'>>(method: N, params: DaemonToAdapterNotifications[N]) => void;
  onState?: (state: HarnessConnectionState) => void;
  /**
   * Called with what `session.attach` answered when the client attached a session again after a reconnect (its
   * `inbox` holds what waited for the session meanwhile).
   */
  onReattach?: (params: AttachParams, result: AdapterToDaemon['session.attach']['result']) => void | Promise<void>;
  /** Start the daemon when none runs (default `true`). */
  autoStart?: boolean;
  /** Passed to {@link ensureDaemon} (and its `home` to {@link readDaemon}). */
  daemon?: EnsureDaemonOptions;
  /**
   * Delay before reconnecting, ms: `minMs` after a drop, doubling after each failed try up to `maxMs`. Default 2 s
   * each, a steady retry.
   */
  reconnect?: { minMs?: number; maxMs?: number };
  /** Diagnostic log. */
  log?: (line: string) => void;
}

/** Delay before reconnecting a dropped connection, ms, unless {@link HarnessClientOptions.reconnect} says otherwise. */
const RECONNECT_MS = 2000;

/**
 * The same after a refusal only the app can lift, where each try starts a daemon and stops it again: a runtime too old
 * for the home's `host.json` (`unsupported`), or a `host.json` that does not read (`invalid_host`).
 */
const REFUSED_MS = 60_000;

/** A session's key in the client: its id when it has one, else its workspace (as the daemon keys sessions). */
function keyOf(params: SessionParams): string {
  return params.session ? `s:${params.session}` : `w:${params.workspace ?? ''}`;
}

/**
 * A Harness API connection. It reconnects when dropped, and says hello and attaches the sessions again.
 */
export class HarnessClient {
  readonly harness: string;
  /** The daemon this client talks to, once connected. */
  state: DaemonState | null = null;
  /** What the last `hello` answered (`features` is `[]` from a daemon that does not say). */
  hello: HelloResult | null = null;

  private readonly options: HarnessClientOptions;
  private readonly pending = new PendingCalls<string>();
  private readonly attached = new Map<string, AttachParams>();
  private nextId = 1;
  private closed = false;
  private subscribed: boolean;
  private ready: Promise<HelloResult> | null = null;
  private ws: WebSocket | null = null;
  private retry: ReturnType<typeof setTimeout> | undefined;
  private failures = 0;
  /** The last try was refused as {@link REFUSED_MS} says. */
  private refused = false;
  /** While above 0 (a daemon restart), the client does not reconnect by itself. */
  private holding = 0;
  /** The host stopped the daemon ({@link halt}): nothing connects, so nothing starts it, until {@link resume}. */
  private halted = false;

  constructor(options: HarnessClientOptions) {
    this.options = options;
    this.harness = options.harness;
    this.subscribed = !!options.onEvent;
  }

  /** Whether the connection is up and said hello. */
  get connected(): boolean {
    return !!this.hello && this.ws?.readyState === WebSocket.OPEN;
  }

  /** The daemon's features (see `HarnessFeature`), as the last `hello` answered them. */
  get features(): readonly string[] {
    return this.hello?.features ?? [];
  }

  /** Whether the host stopped the daemon ({@link halt}) and has not asked for it again ({@link resume}). */
  get stopped(): boolean {
    return this.halted;
  }

  /**
   * Connects (once); later calls share the same attempt. While {@link stopped} it fails (`disconnected`) without
   * starting the daemon: {@link resume} first.
   */
  connect(): Promise<HelloResult> {
    if (this.closed) return Promise.reject(new OpenArtifactsError('disconnected', 'The open-artifacts client is closed.'));
    if (this.halted) {
      return Promise.reject(new OpenArtifactsError('disconnected', 'The open-artifacts daemon was stopped by this app.', { fix: 'Start it again (harness.daemon.start()).' }));
    }
    if (this.ready) return this.ready;
    this.refused = false;
    this.ready = this.open().catch((error: unknown) => {
      this.ready = null;
      this.refused = this.options.autoStart !== false && ['unsupported', 'invalid_host'].includes((error as { code?: string })?.code ?? '');
      throw error;
    });
    return this.ready;
  }

  private async open(): Promise<HelloResult> {
    const daemon = this.options.daemon ?? {};
    const state = this.options.autoStart === false ? await readDaemon(daemon.home ?? envValue(daemon.env, 'OPEN_ARTIFACTS_HOME')) : await ensureDaemon(daemon);
    if (!state) throw new OpenArtifactsError('no_daemon', 'No open-artifacts daemon is running.');
    if (this.options.autoStart === false && !servesHost(state, openArtifactsHome(daemon.home ?? envValue(daemon.env, 'OPEN_ARTIFACTS_HOME')))) {
      throw new OpenArtifactsError('unsupported', 'The running open-artifacts daemon does not go by this home\'s host.json as it is now.', { fix: 'Restart it: Harness.daemon.restart(), or open-artifacts daemon restart.' });
    }
    this.state = state;
    // The older subprotocol too, second: a daemon from before the rename accepts only that one; a current one picks the first.
    const ws = new WebSocket(`${state.url.replace(/^http/, 'ws')}${HARNESS_PATH}`, [HARNESS_SUBPROTOCOL, LEGACY_HARNESS_SUBPROTOCOL]);
    this.ws = ws;
    await new Promise<void>((resolveOpen, rejectOpen) => {
      ws.addEventListener('open', () => resolveOpen(), { once: true });
      ws.addEventListener('error', () => rejectOpen(new OpenArtifactsError('connect_failed', 'Could not connect to the open-artifacts daemon.')), { once: true });
    });
    ws.addEventListener('message', (event) => void this.onMessage(String(event.data), ws));
    ws.addEventListener('close', () => this.onClose(ws));
    let hello: HelloResult;
    try {
      const params: HelloParams = {
        harness: this.harness,
        caps: this.options.caps ?? {},
        token: state.token,
        protocols: { min: PROTOCOL_MIN, max: PROTOCOL_MAX },
        ...this.options.hello,
      };
      const answer = await this.call('hello', params);
      hello = { ...answer, features: Array.isArray(answer?.features) ? answer.features : [] };
    } catch (error) {
      // A refused hello (a bad token, no common protocol) leaves nothing to keep open; the close retries later.
      try {
        ws.close();
      } catch {
        /* already closed */
      }
      throw error;
    }
    this.hello = hello;
    this.failures = 0;
    this.options.onState?.('connected');
    if (this.subscribed) await this.call('subscribe', { on: true });
    // A reconnect attaches the sessions again.
    for (const params of [...this.attached.values()]) {
      const result = await this.call('session.attach', params).catch((error: Error) => {
        this.options.log?.(`open-artifacts attach ${params.session ?? params.workspace}: ${error.message}`);
        return null;
      });
      // Not awaited: handing over what waited may start turns, and the connection is ready before that.
      const onReattach = this.options.onReattach;
      if (result && onReattach) {
        void Promise.resolve()
          .then(() => onReattach(params, result))
          .catch((error: Error) => this.options.log?.(`open-artifacts reattach: ${error.message}`));
      }
    }
    return hello;
  }

  private onClose(ws: WebSocket): void {
    if (this.ws !== ws) return;
    this.pending.rejectAll(() => new OpenArtifactsError('disconnected', 'The open-artifacts daemon went away.'));
    const wasUp = !!this.hello;
    this.ready = null;
    this.ws = null;
    this.hello = null;
    if (wasUp) this.options.onState?.(this.halted ? 'stopped' : 'disconnected');
    this.reconnect();
  }

  /**
   * Tries to connect again later, and keeps trying with backoff until it is connected or closed. The client does this
   * by itself after a drop; call it after a first {@link connect} failed to keep trying in the background.
   */
  reconnect(): void {
    if (this.closed || this.halted || this.holding > 0 || this.retry !== undefined || this.connected) return;
    const min = this.options.reconnect?.minMs ?? RECONNECT_MS;
    const max = Math.max(min, this.options.reconnect?.maxMs ?? RECONNECT_MS);
    const delay = Math.max(this.refused ? REFUSED_MS : 0, Math.min(max, min * 2 ** Math.min(this.failures, 16)));
    this.retry = setTimeout(() => {
      this.retry = undefined;
      if (this.closed || this.halted || this.holding > 0 || this.connected) return;
      this.connect().catch((error: unknown) => {
        this.failures++;
        this.options.log?.(`open-artifacts reconnect: ${(error as Error).message}`);
        // A socket that opened and then closed has scheduled the next try already.
        this.reconnect();
      });
    }, delay);
    (this.retry as { unref?: () => void }).unref?.();
  }

  private async onMessage(text: string, ws: WebSocket): Promise<void> {
    let message: RpcRequest & Partial<RpcResponse>;
    try {
      message = JSON.parse(text);
    } catch {
      return;
    }
    // A response to one of our calls.
    if (message.id !== undefined && !message.method) {
      const id = String(message.id);
      if (!this.pending.has(id)) return;
      if (message.error) {
        const data = message.error.data ?? {};
        this.pending.reject(id, new OpenArtifactsError(data.code ?? String(message.error.code), message.error.message, data.fix ? { fix: data.fix } : {}));
      } else this.pending.resolve(id, message.result);
      return;
    }
    if (message.method === 'event') {
      try {
        this.options.onEvent?.(message.params as HarnessEvent);
      } catch (error) {
        this.options.log?.(`open-artifacts event: ${(error as Error)?.message ?? error}`);
      }
      return;
    }
    if (message.id === undefined) {
      if (typeof message.method !== 'string') return;
      try {
        (this.options.onNotification as ((method: string, params: unknown) => void) | undefined)?.(message.method, message.params ?? {});
      } catch (error) {
        this.options.log?.(`open-artifacts ${message.method}: ${(error as Error)?.message ?? error}`);
      }
      return;
    }
    // The answer goes back on the connection the call came on: never to a daemon connected since.
    const reply = (answer: RpcResponse): void => {
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(answer));
    };
    const handler = this.options.handlers?.[message.method as keyof DaemonToAdapter] as ((params: unknown) => unknown) | undefined;
    if (!handler) {
      reply({ jsonrpc: '2.0', id: message.id, error: { code: RPC_ERRORS.methodNotFound, message: `No handler for ${message.method}` } });
      return;
    }
    try {
      const result = await handler(message.params ?? {});
      if (result === NO_REPLY) return;
      reply({ jsonrpc: '2.0', id: message.id, result: result ?? null });
    } catch (error) {
      if (error instanceof OpenArtifactsError) {
        reply({ jsonrpc: '2.0', id: message.id, error: { code: rpcErrorCode(error.code), message: error.message, data: error.toJSON() } });
      } else reply({ jsonrpc: '2.0', id: message.id, error: { code: RPC_ERRORS.server, message: (error as Error)?.message ?? String(error) } });
    }
  }

  private send(message: RpcRequest | RpcResponse): void {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(message));
  }

  /**
   * Sends the daemon a notification on the current connection (`sample.delta`). Returns whether it went out: not while
   * disconnected, and nothing is kept for later.
   */
  notify<N extends keyof AdapterToDaemonNotifications>(method: N, params: AdapterToDaemonNotifications[N]): boolean {
    if (!this.connected) return false;
    this.send({ jsonrpc: '2.0', method, params });
    return true;
  }

  /** Calls a daemon method on the current connection (without connecting). */
  private call<M extends keyof AdapterToDaemon>(method: M, params: AdapterToDaemon[M]['params']): Promise<AdapterToDaemon[M]['result']> {
    const id = `a${this.nextId++}`;
    if (this.ws?.readyState !== WebSocket.OPEN) return Promise.reject(new OpenArtifactsError('disconnected', 'Not connected to the open-artifacts daemon.'));
    // No deadline: the call waits for its answer or for the connection to drop.
    const answer = this.pending.wait(id) as Promise<AdapterToDaemon[M]['result']>;
    try {
      this.send({ jsonrpc: '2.0', id, method, params });
    } catch (error) {
      this.pending.reject(id, error);
    }
    return answer;
  }

  /** Connects if needed, then calls a daemon method. */
  async request<M extends keyof AdapterToDaemon>(method: M, params: AdapterToDaemon[M]['params']): Promise<AdapterToDaemon[M]['result']> {
    await this.connect();
    return this.call(method, params);
  }

  /** Turns events on or off; a reconnect keeps the choice. */
  async subscribe(on: boolean): Promise<void> {
    this.subscribed = on;
    if (this.connected) await this.call('subscribe', { on });
  }

  /** Attaches a session; a reconnect attaches it again. Returns what waited in its inbox. */
  attach(params: AttachParams): Promise<AdapterToDaemon['session.attach']['result']> {
    this.attached.set(keyOf(params), params);
    return this.request('session.attach', params);
  }

  /** The session's agent is `running` or `idle` now; a reconnect attaches it with this status. */
  status(params: SessionParams & { status: SessionStatus }): Promise<{ ok: true }> {
    const key = keyOf(params);
    const attached = this.attached.get(key);
    if (attached) this.attached.set(key, { ...attached, status: params.status });
    return this.request('session.status', params);
  }

  /** Renames a session; a reconnect attaches it with this title. */
  rename(params: SessionParams & { title: string }): Promise<{ ok: true }> {
    const key = keyOf(params);
    const attached = this.attached.get(key);
    if (attached) this.attached.set(key, { ...attached, title: params.title });
    return this.request('session.rename', params);
  }

  /** Detaches a session. */
  detach(params: SessionParams): Promise<{ ok: true }> {
    this.attached.delete(keyOf(params));
    return this.request('session.detach', params);
  }

  /** The tool definitions. */
  async tools(): Promise<ToolDefinition[]> {
    return (await this.request('tools.list', {})).tools;
  }

  /** Calls a tool as `caller`. */
  callTool(name: string, args: Record<string, unknown>, caller?: SessionParams): Promise<ToolCallResult> {
    return this.request('tools.call', { name, arguments: args, ...(caller ? { caller } : {}) });
  }

  /**
   * Runs `work` (which stops the daemon and starts another) without reconnecting meanwhile, so the client does not race
   * it to start a daemon; then drops the old connection and connects to the daemon running now, attaching the sessions
   * again. When `work` fails the client goes back to reconnecting by itself.
   */
  async across<T>(work: () => Promise<T>): Promise<{ result: T; hello: HelloResult }> {
    if (this.closed) throw new OpenArtifactsError('disconnected', 'The open-artifacts client is closed.');
    // Asked for a daemon again: a stopped client connects once the work is done.
    this.halted = false;
    this.holding++;
    clearTimeout(this.retry);
    this.retry = undefined;
    let result: T;
    try {
      result = await work();
      // The old daemon is gone: its socket is done with, whether or not its close was seen yet.
      const ws = this.ws;
      if (ws) {
        try {
          ws.close();
        } catch {
          /* already closed */
        }
        this.onClose(ws);
      }
    } catch (error) {
      this.holding--;
      this.reconnect();
      throw error;
    }
    this.holding--;
    this.failures = 0;
    try {
      return { result, hello: await this.connect() };
    } catch (error) {
      this.reconnect();
      throw error;
    }
  }

  /**
   * Runs `work` (which stops the daemon) and stays off afterwards: no reconnecting, and no call connects (so none starts
   * a daemon), until {@link resume}, {@link across} or a closed client. The connection's end is reported as `stopped`
   * (also when it was already down). A connection attempt under way is waited for first, so it cannot start a daemon
   * after `work`. When `work` fails the client goes back to reconnecting by itself.
   */
  async halt<T>(work: () => Promise<T>): Promise<T> {
    if (this.closed) throw new OpenArtifactsError('disconnected', 'The open-artifacts client is closed.');
    const was = this.halted;
    this.halted = true;
    clearTimeout(this.retry);
    this.retry = undefined;
    await this.ready?.catch(() => undefined);
    const up = !!this.hello;
    let result: T;
    try {
      result = await work();
    } catch (error) {
      this.halted = was;
      this.reconnect();
      throw error;
    }
    const ws = this.ws;
    if (ws) {
      try {
        ws.close();
      } catch {
        /* already closed */
      }
      this.onClose(ws);
    }
    // Down before (reconnecting, or never connected): nothing reported the end, so it is said here.
    if (!up && !was) this.options.onState?.('stopped');
    return result;
  }

  /** Ends {@link halt}: calls may connect (and start the daemon) again. Connects nothing by itself. */
  resume(): void {
    this.halted = false;
  }

  /** Closes the connection for good. */
  close(): void {
    this.closed = true;
    clearTimeout(this.retry);
    this.retry = undefined;
    try {
      this.ws?.close();
    } catch {
      /* already closed */
    }
  }
}
