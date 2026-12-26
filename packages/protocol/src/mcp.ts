/**
 * The transport-neutral part of Open Artifacts' MCP servers: protocol versions, the JSON-RPC shapes and one function,
 * {@link serveMcp}, that answers one message. The daemon's `/mcp` (loopback, the daemon token) and the cloud host's
 * `/mcp` (OAuth) both use it, each with its own tools and its own idea of who calls.
 *
 * It lives here rather than in the daemon because the host may not import the daemon; it has no Node imports.
 *
 * Revisions: this speaks the `initialize` era of MCP (2024-11-05 to 2025-11-25). A client that names another
 * revision is told the versions it can use, so a client that also speaks the earlier era falls back to `initialize`.
 * An endpoint that sets {@link McpEndpoint.modern} also serves revision 2026-07-28 (`mcp-modern.ts`) to a request
 * that names it in `_meta`, and with {@link McpEndpoint.events} the Events extension (`mcp-events.ts`).
 */

import { RPC_ERRORS } from './harness.ts';
import { currentMcpUiUri } from './legacy-wire.ts';
import {
  MCP_EVENTS_EXTENSION,
  MCP_EVENTS_ERRORS,
  McpEventsError,
  eventsRequest,
  webhookSubscribeRequest,
  webhookUnsubscribeRequest,
  type McpEventType,
  type McpEventsPollResult,
  type McpEventsRequest,
  type McpWebhookSubscribeRequest,
  type McpWebhookSubscribeResult,
  type McpWebhookUnsubscribeRequest,
} from './mcp-events.ts';
import { MCP_META, MCP_MODERN_ERRORS, MCP_MODERN_VERSIONS, clientCapabilitiesOf, requestEra } from './mcp-modern.ts';
import type { ToolCallResult, ToolDefinition } from './tools.ts';

/** The revision answered when a client names none it shares with us. */
export const MCP_PROTOCOL = '2025-06-18';

/** Revisions understood, newest first. */
export const MCP_PROTOCOL_VERSIONS: readonly string[] = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];

/** The HTTP header a client sends its revision in after `initialize` (Streamable HTTP). */
export const MCP_PROTOCOL_HEADER = 'mcp-protocol-version';

/** The revision a client is assumed to speak when it sends no {@link MCP_PROTOCOL_HEADER}. */
export const MCP_DEFAULT_HTTP_PROTOCOL = '2025-03-26';

/** Whether `version` is one of {@link MCP_PROTOCOL_VERSIONS}. */
export function isSupportedProtocol(version: unknown): version is string {
  return typeof version === 'string' && MCP_PROTOCOL_VERSIONS.includes(version);
}

/** The revision `initialize` answers: the client's when we speak it, else {@link MCP_PROTOCOL}. */
export function negotiateProtocol(requested: unknown): string {
  return isSupportedProtocol(requested) ? requested : MCP_PROTOCOL;
}

/** `_meta` fields an MCP client may pass to name its session. */
export interface McpMeta {
  harness?: string;
  sessionId?: string;
  threadId?: string;
  conversationId?: string;
  /** Trae's name for it. */
  chatSessionId?: string;
  workspace?: string;
}

/** A JSON-RPC message from an MCP client. */
export interface McpMessage {
  jsonrpc?: '2.0';
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown> & {
    _meta?: McpMeta;
    name?: string;
    arguments?: Record<string, unknown>;
    protocolVersion?: string;
    capabilities?: unknown;
    uri?: string;
  };
}

/** A JSON-RPC answer. */
export interface McpReply {
  jsonrpc: '2.0';
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

/** A JSON-RPC error answer with no request to name (a body that was not JSON-RPC at all). */
export function mcpError(code: number, message: string, id: string | number | null = null, data?: unknown): McpReply {
  return { jsonrpc: '2.0', id, error: { code, message, ...(data === undefined ? {} : { data }) } };
}

/** Whether and how a tool's result goes in `structuredContent` ({@link toolCallContent}). */
export type StructuredResult = boolean | 'app' | 'app-content';

/**
 * A tool result as `tools/call` answers it: the result as JSON text, then each waiting message as its own text. A
 * result's `_meta` is for the client and its cards alone: it is the answer's `_meta`, not part of the text.
 * `structuredContent` has the waiting messages too: a client may give its model that alone (Claude Code 2.1.358).
 * `'app'` is for a tool only cards call: the result is in `structuredContent` alone. `'app-content'` is the same for a
 * client that may drop `structuredContent`: the result is in `content` too, its picture (`image`, a data URL) as an
 * image block. The cards read either (`toolData`, mcp-card.ts).
 */
export function toolCallContent(result: ToolCallResult | null | undefined, structured: StructuredResult = false): Record<string, unknown> {
  const isError = !!result?.error && Object.keys(result).filter((k) => k !== 'messages').length === 1;
  const { messages, _meta, ...rest } = result ?? {};
  // An app-only tool can return a large picture. Keep it out of the text transcript.
  if (structured === 'app' && !isError) return { content: [], isError, structuredContent: rest };
  if (structured === 'app-content' && !isError) {
    const { image, ...said } = rest as Record<string, unknown>;
    const [, mimeType, data] = (typeof image === 'string' && /^data:(image\/[\w.+-]+);base64,(.+)$/.exec(image)) || [];
    const content = data ? [{ type: 'text', text: JSON.stringify(said) }, { type: 'image', data, mimeType }] : [{ type: 'text', text: JSON.stringify(rest) }];
    return { content, isError, structuredContent: rest };
  }
  const content = [{ type: 'text', text: JSON.stringify(rest, null, 2) }];
  for (const text of messages ?? []) content.push({ type: 'text', text });
  return { content, isError, ...(structured && !isError ? { structuredContent: messages?.length ? { ...rest, messages } : rest } : {}), ...(_meta && typeof _meta === 'object' ? { _meta } : {}) };
}

/** Where MCP `tools/list` puts each tool's action kinds (`ToolDefinition.actions`): MCP has no field of its own for them. */
export const MCP_ACTIONS_META = 'open-artifacts/actions';

/** Where MCP `tools/list` puts the actions that leave this computer for a remote type (`ToolDefinition.remoteActions`). */
export const MCP_REMOTE_ACTIONS_META = 'open-artifacts/remote-actions';

/**
 * A tool definition as MCP lists it: its `actions` and `remoteActions` move under `_meta`, so a strict client sees
 * only MCP's fields.
 */
export function mcpTool(tool: ToolDefinition | Record<string, unknown>): Record<string, unknown> {
  const { actions, remoteActions, ...rest } = tool as Record<string, unknown>;
  if (!actions && !remoteActions) return rest;
  const meta = rest._meta && typeof rest._meta === 'object' ? (rest._meta as Record<string, unknown>) : {};
  return { ...rest, _meta: { ...meta, ...(actions ? { [MCP_ACTIONS_META]: actions } : {}), ...(remoteActions ? { [MCP_REMOTE_ACTIONS_META]: remoteActions } : {}) } };
}

/** What {@link serveMcp} needs from a server. */
export interface McpEndpoint {
  /** The server's version, for `serverInfo`. */
  version: string;
  /** Whether this message's client shows MCP Apps, from its `initialize` capabilities or the transport. */
  apps(method: string, capabilities: unknown): boolean;
  instructions(apps: boolean): string;
  tools(apps: boolean): Array<ToolDefinition | Record<string, unknown>>;
  call(name: string, args: Record<string, unknown>, meta: McpMeta): Promise<ToolCallResult>;
  /** Tools whose result also goes in `structuredContent` (an MCP App reads it). */
  structured?(name: string): StructuredResult;
  /** The server's resources (MCP Apps' views); none when absent. */
  resources?: {
    list(): unknown[];
    read(uri: string): unknown | null;
  };
  /**
   * Serves revision 2026-07-28 as well: a request that names it in `_meta` is answered by that revision (its version
   * and capabilities on each request, `server/discover`, `resultType`). Off: every request is answered as before.
   */
  modern?: boolean;
  /** The Events extension (needs {@link modern}); absent: `events/*` is not found. */
  events?: {
    list(): McpEventType[];
    /** One poll; throws {@link McpEventsError}. `meta` is the request's `_meta`. */
    poll(request: McpEventsRequest, meta: McpMeta & Record<string, unknown>): Promise<McpEventsPollResult> | McpEventsPollResult;
    /**
     * Webhook delivery: one `events/subscribe` (a new subscription or a refresh of one); throws
     * {@link McpEventsError}. Absent: `events/subscribe` and `events/unsubscribe` are Unsupported.
     */
    subscribe?(request: McpWebhookSubscribeRequest, meta: McpMeta & Record<string, unknown>): Promise<McpWebhookSubscribeResult>;
    /** One `events/unsubscribe`; throws {@link McpEventsError} (NotFound for no such subscription). */
    unsubscribe?(request: McpWebhookUnsubscribeRequest, meta: McpMeta & Record<string, unknown>): Promise<void>;
  };
}

/** One JSON-RPC message → its answer (`null` for a notification). */
export async function serveMcp(message: McpMessage, endpoint: McpEndpoint): Promise<McpReply | null> {
  const { id, method, params } = message ?? {};
  if (endpoint.modern && method !== 'initialize') {
    const era = requestEra(message, MCP_PROTOCOL_VERSIONS);
    if (era.era === 'modern') return serveModern(message, endpoint, era);
  }
  const reply = (result: unknown): McpReply | null => (id === undefined ? null : { jsonrpc: '2.0', id, result });
  const fail = (code: number, text: string): McpReply | null => (id === undefined ? null : mcpError(code, text, id));
  switch (method) {
    case 'initialize': {
      const apps = endpoint.apps(method, params?.capabilities);
      return reply({
        protocolVersion: negotiateProtocol(params?.protocolVersion),
        capabilities: { tools: { listChanged: false }, ...(apps && endpoint.resources ? { resources: {} } : {}) },
        serverInfo: { name: 'open-artifacts', version: endpoint.version },
        instructions: endpoint.instructions(apps),
      });
    }
    case 'notifications/initialized':
    case 'notifications/cancelled':
      return null;
    case 'ping':
      return reply({});
    case 'tools/list':
      return reply({ tools: endpoint.tools(endpoint.apps(method, undefined)).map(mcpTool) });
    case 'resources/list':
      return reply({ resources: endpoint.resources?.list() ?? [] });
    case 'resources/templates/list':
      return reply({ resourceTemplates: [] });
    case 'resources/read': {
      // A client that kept a tool's view from before the rename asks for `ui://open-artifact/…`: the same resource.
      const contents = typeof params?.uri === 'string' ? (endpoint.resources?.read(currentMcpUiUri(params.uri)) ?? null) : null;
      if (!contents) return fail(RPC_ERRORS.invalidParams, `No resource ${String(params?.uri)}.`);
      // Under the address it was asked for, which the client matches its answer by.
      return reply({ contents: [{ ...contents, uri: params!.uri }] });
    }
    case 'tools/call': {
      const name = String(params?.name ?? '');
      const result = await endpoint.call(name, params?.arguments ?? {}, params?._meta ?? {});
      return reply(toolCallContent(result, endpoint.structured?.(name)));
    }
    default:
      if (id === undefined) return null;
      return fail(RPC_ERRORS.methodNotFound, `Method not found: ${method}`);
  }
}

/**
 * One request of revision 2026-07-28 → its answer. Its client capabilities are its own (`_meta`), never an earlier
 * request's; every result says `resultType` and the server's name, and the results the revision lets a client keep a
 * while (`server/discover`, the lists, `resources/read`) say for how long: not at all (`ttlMs: 0`), since what is listed
 * depends on the caller's folder and app, and only for this caller (`private`).
 */
async function serveModern(message: McpMessage, endpoint: McpEndpoint, era: { version: string; supported: boolean }): Promise<McpReply | null> {
  const { id, method, params } = message;
  const fail = (code: number, text: string, data?: unknown): McpReply | null => (id === undefined ? null : mcpError(code, text, id, data));
  if (!era.supported) return fail(MCP_MODERN_ERRORS.unsupportedVersion, 'Unsupported protocol version', { supported: [...MCP_MODERN_VERSIONS], requested: era.version });
  const complete = (result: Record<string, unknown>, cacheable = false): McpReply | null => {
    if (id === undefined) return null;
    const meta = result._meta && typeof result._meta === 'object' ? (result._meta as Record<string, unknown>) : {};
    return {
      jsonrpc: '2.0',
      id,
      result: {
        ...result,
        resultType: 'complete',
        ...(cacheable ? { ttlMs: 0, cacheScope: 'private' } : {}),
        _meta: { ...meta, [MCP_META.serverInfo]: { name: 'open-artifacts', version: endpoint.version } },
      },
    };
  };
  const capabilities = clientCapabilitiesOf(message);
  const apps = (): boolean => endpoint.apps(method ?? '', capabilities);
  const meta = (params?._meta ?? {}) as McpMeta & Record<string, unknown>;
  switch (method) {
    case 'server/discover': {
      const shows = apps();
      return complete(
        {
          supportedVersions: [...MCP_MODERN_VERSIONS],
          capabilities: {
            tools: {},
            ...(shows && endpoint.resources ? { resources: {} } : {}),
            ...(endpoint.events ? { extensions: { [MCP_EVENTS_EXTENSION]: {} } } : {}),
          },
          instructions: endpoint.instructions(shows),
        },
        true,
      );
    }
    case 'ping':
      return complete({});
    case 'tools/list':
      return complete({ tools: endpoint.tools(apps()).map(mcpTool) }, true);
    case 'resources/list':
      return complete({ resources: endpoint.resources?.list() ?? [] }, true);
    case 'resources/templates/list':
      return complete({ resourceTemplates: [] }, true);
    case 'resources/read': {
      const contents = typeof params?.uri === 'string' ? (endpoint.resources?.read(currentMcpUiUri(params.uri)) ?? null) : null;
      if (!contents) return fail(RPC_ERRORS.invalidParams, `No resource ${String(params?.uri)}.`);
      return complete({ contents: [{ ...contents, uri: params!.uri }] }, true);
    }
    case 'tools/call': {
      const name = String(params?.name ?? '');
      const result = await endpoint.call(name, params?.arguments ?? {}, meta);
      return complete(toolCallContent(result, endpoint.structured?.(name)));
    }
    case 'events/list':
      if (!endpoint.events) break;
      return complete({ events: endpoint.events.list() });
    case 'events/poll': {
      if (!endpoint.events) break;
      try {
        const request = eventsRequest(params, endpoint.events.list(), 'poll');
        return complete({ ...(await endpoint.events.poll(request, meta)) });
      } catch (error) {
        if (error instanceof McpEventsError) return fail(error.code, error.message, error.data);
        throw error;
      }
    }
    case 'events/stream':
      // The transport answers it with a stream of its own; here (in a batch, say) it cannot be.
      if (!endpoint.events) break;
      return fail(MCP_EVENTS_ERRORS.unsupported, 'events/stream needs a request of its own.', { feature: 'deliveryMode', value: 'push' });
    case 'events/subscribe':
    case 'events/unsubscribe': {
      const events = endpoint.events;
      if (!events) break;
      if (!events.subscribe || !events.unsubscribe) return fail(MCP_EVENTS_ERRORS.unsupported, 'Webhook delivery is not offered.', { feature: 'deliveryMode', value: 'webhook' });
      try {
        if (method === 'events/subscribe') return complete({ ...(await events.subscribe(webhookSubscribeRequest(params, events.list()), meta)) });
        await events.unsubscribe(webhookUnsubscribeRequest(params, events.list()), meta);
        return complete({});
      } catch (error) {
        if (error instanceof McpEventsError) return fail(error.code, error.message, error.data);
        throw error;
      }
    }
    default:
      if (method?.startsWith('notifications/') || id === undefined) return null;
  }
  return fail(RPC_ERRORS.methodNotFound, `Method not found: ${method}`);
}
