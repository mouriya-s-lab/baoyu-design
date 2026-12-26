/**
 * The site hub's event sockets (`hub.ts`) on the WebSocket Hibernation API: a linked computer's `link.events` and a
 * browser's Library events, each also served as a server-sent-event stream by `hub.ts` for a client that does not know
 * the socket or whose network does not pass one.
 *
 * A stream needs the object running for as long as it is open, so one computer that stays linked kept the hub in memory
 * (and billed) around the clock. A socket accepted with `ctx.acceptWebSocket` does not: while nothing happens the
 * platform lets the object go and keeps the sockets, and runs its constructor again on the next event.
 *
 * What must outlive that is with the socket, in its attachment ({@link HubSocketAttachment}), or in the hub's SQLite:
 *
 * - A computer's socket: its user, its token's id and the outbox row it is at. Each outbox event of its user runs a
 *   delivery from there (`LinkDelivery`, the same as the stream's), which first checks that the token still stands (a
 *   stream was checked once and did not live for weeks) and closes with {@link EVENT_SOCKET_REVOKED} when it does not.
 *   A delivery cut short by the object's end is marked in the attachment, and the next instance runs it again: a wake
 *   that was claimed and not sent is not acknowledged, so it goes then.
 * - A browser's socket: whom it is for. The artifacts it knows (an event about one it lost goes as `removed`) are more
 *   than an attachment holds, so they are one row of {@link HUB_STREAMS_TABLE}. It is closed after
 *   {@link LIBRARY_SOCKET_MAX_MS}, at the next event: the page connects again with the cookies it has then.
 *
 * Presence: a person's computer is connected while one of their sockets is. That is read from the platform's list, so
 * a new instance knows it without anyone connecting again, and no page sees the agent come back when the hub wakes.
 * The client sends `ping` every 25 s; the platform answers `pong` without waking the object and keeps when it last
 * did. A socket silent for {@link SOCKET_SILENT_MS} (a laptop closed, a network gone) counts as gone when someone asks.
 */

import { EVENT_SOCKET_PING, EVENT_SOCKET_PING_MS, EVENT_SOCKET_PONG, EVENT_SOCKET_REVOKED } from '@openartifactsai/protocol';
import { LibraryFeed, LinkDelivery, type AccessCache, type Catalog, type HostEvents, type LibraryAudience } from '@openartifactsai/host';
import type { WebSocketPairFactory, WorkersWebSocket } from './bridge/ws.ts';
import type { HubSql } from './hub-rooms.ts';
import { MAX_ATTACHMENT_BYTES, RESUME_FAILED_CODE, type HibernatableWebSocket, type HibernationState } from './sockets.ts';

/** The hub's table of what each browser socket knows: its id, and the artifact ids as JSON. */
export const HUB_STREAMS_TABLE = 'oa_hub_streams';
/** The most of those ids one socket keeps, bytes of JSON (the platform's limit is 2 MB a row); past it the browser gets a stream. */
export const MAX_KNOWN_BYTES = 1_000_000;
/** How long a computer's socket may be silent before it counts as gone, ms: three pings missed. */
export const SOCKET_SILENT_MS = 3 * EVENT_SOCKET_PING_MS + 5_000;
/** How long a browser's socket stands on the cookies it was opened with, ms. */
export const LIBRARY_SOCKET_MAX_MS = 60 * 60_000;

/** The hub object's state, as far as its sockets go. */
export interface HubSocketState extends HibernationState {
  setWebSocketAutoResponse?(pair: unknown): void;
  getWebSocketAutoResponseTimestamp?(ws: unknown): Date | null;
  waitUntil?(work: Promise<unknown>): void;
}

interface LinkAttachment {
  v: 1;
  kind: 'link';
  user: string;
  /** The agent token's id. */
  token: string;
  /** The outbox row id it is at. */
  cursor: number;
  /** When it was accepted, ms. */
  at: number;
  /** A delivery is under way. */
  busy?: true;
}

interface LibraryAttachment {
  v: 1;
  kind: 'library';
  /** Its row of {@link HUB_STREAMS_TABLE}. */
  id: string;
  audience: LibraryAudience;
  at: number;
}

export type HubSocketAttachment = LinkAttachment | LibraryAttachment;

export interface HubSocketsOptions {
  state: HubSocketState;
  sql: HubSql | null;
  events: HostEvents;
  catalog: () => Promise<Catalog>;
  access: () => Promise<AccessCache>;
  now: () => number;
  log: (line: string) => void;
  /** Runs `change`, and tells whoever asked when it changed whether `user` is online (`before`: whether they were, when known). */
  flipping: (user: string, change: () => void, before?: boolean) => void;
  pair?: WebSocketPairFactory;
  upgraded?: (client: unknown) => Response;
}

const defaultPair: WebSocketPairFactory = () => {
  const Pair = (globalThis as unknown as { WebSocketPair: new () => Record<string, unknown> }).WebSocketPair;
  const made = Object.values(new Pair());
  return [made[0], made[1] as WorkersWebSocket];
};

const tagOf = (user: string): string => `u:${user.slice(0, 250)}`;
const LIBRARY_TAG = 'library';
/** `WebSocket.OPEN`: one whose close is under way is not listed. */
const OPEN = 1;

function attachmentOf(ws: HibernatableWebSocket): HubSocketAttachment | null {
  const value = ws.deserializeAttachment?.() as HubSocketAttachment | null | undefined;
  return value && value.v === 1 && (value.kind === 'link' || value.kind === 'library') ? value : null;
}

export class HubSockets {
  readonly #o: HubSocketsOptions;
  readonly #deliveries = new Map<HibernatableWebSocket, LinkDelivery>();
  readonly #feeds = new Map<HibernatableWebSocket, LibraryFeed>();
  /** Sockets that ended: the platform may still list one while its close is handled. */
  readonly #gone = new WeakSet<object>();

  /** Takes over the sockets the platform kept, so that the first event a new instance hears reaches them. */
  constructor(options: HubSocketsOptions) {
    this.#o = options;
    const { state, sql, events } = options;
    const Pair = (globalThis as unknown as { WebSocketRequestResponsePair?: new (request: string, response: string) => unknown }).WebSocketRequestResponsePair;
    if (Pair) state.setWebSocketAutoResponse?.(new Pair(EVENT_SOCKET_PING, EVENT_SOCKET_PONG));
    sql?.exec(`CREATE TABLE IF NOT EXISTS ${HUB_STREAMS_TABLE} (id TEXT PRIMARY KEY, known TEXT NOT NULL) WITHOUT ROWID`);
    const kept = new Map((sql?.exec<{ id: string; known: string }>(`SELECT id, known FROM ${HUB_STREAMS_TABLE}`).toArray() ?? []).map((row) => [row.id, row.known]));
    for (const ws of this.#list()) {
      const attachment = attachmentOf(ws);
      if (attachment?.kind === 'library') {
        const known = kept.get(attachment.id);
        kept.delete(attachment.id);
        if (known !== undefined) {
          this.#feed(ws, attachment, new Set(JSON.parse(known) as string[]));
          continue;
        }
      } else if (attachment) {
        if (attachment.busy) this.#pump(ws);
        continue;
      }
      // Of another shape (an older version's): its client connects again at once.
      this.#end(ws, RESUME_FAILED_CODE, 'connect again');
    }
    // Rows of sockets that ended with an instance that was not told (a deploy).
    for (const id of kept.keys()) this.#forget(id);
    events.on('outbox', ({ userId }) => {
      for (const ws of this.#of(userId)) this.#pump(ws);
    });
  }

  #list(tag?: string): HibernatableWebSocket[] {
    return (this.#o.state.getWebSockets!(tag) as HibernatableWebSocket[]).filter((ws) => !this.#gone.has(ws) && (ws.readyState ?? OPEN) === OPEN);
  }

  /** The sockets of `user`'s computers. */
  #of(user: string): HibernatableWebSocket[] {
    return this.#list(tagOf(user));
  }

  /** Whether one of `user`'s computers is connected. */
  online(user: string): boolean {
    return this.#of(user).length > 0;
  }

  /** How many sockets are open: computers', and browsers'. */
  counts(): { links: number; libraries: number } {
    const libraries = this.#list(LIBRARY_TAG).length;
    return { links: this.#list().length - libraries, libraries };
  }

  /** Lets go of `user`'s sockets that have been silent too long. */
  reap(user: string): void {
    const { state, now } = this.#o;
    for (const ws of this.#of(user)) {
      const heard = Math.max(attachmentOf(ws)?.at ?? 0, state.getWebSocketAutoResponseTimestamp?.(ws)?.getTime() ?? 0);
      if (now() - heard > SOCKET_SILENT_MS) this.#end(ws, RESUME_FAILED_CODE, 'silent');
    }
  }

  /** Opens a computer's socket (the request was authenticated): its rows after `cursor` follow. */
  openLink(user: string, token: string, cursor: number): Response {
    return this.#accept({ v: 1, kind: 'link', user, token, cursor, at: this.#o.now() }, tagOf(user), (ws) => {
      this.#pump(ws);
    });
  }

  /** Opens a browser's socket, or null when what it must carry does not fit. */
  openLibrary(audience: LibraryAudience, known: Set<string>): Response | null {
    const attachment: LibraryAttachment = { v: 1, kind: 'library', id: crypto.randomUUID(), audience, at: this.#o.now() };
    const ids = JSON.stringify([...known]);
    if (JSON.stringify(attachment).length > MAX_ATTACHMENT_BYTES || ids.length > MAX_KNOWN_BYTES) return null;
    this.#o.sql?.exec(`INSERT INTO ${HUB_STREAMS_TABLE} (id, known) VALUES (?, ?)`, attachment.id, ids);
    return this.#accept(attachment, LIBRARY_TAG, (ws) => this.#feed(ws, attachment, known));
  }

  #accept(attachment: HubSocketAttachment, tag: string, start: (ws: HibernatableWebSocket) => void): Response {
    const [client, server] = (this.#o.pair ?? defaultPair)();
    const ws = server as HibernatableWebSocket;
    const accept = (): void => {
      this.#o.state.acceptWebSocket!(ws, [tag]);
      ws.serializeAttachment!(attachment);
    };
    if (attachment.kind === 'link') this.#o.flipping(attachment.user, accept);
    else accept();
    start(ws);
    return this.#o.upgraded ? this.#o.upgraded(client) : new Response(null, { status: 101, webSocket: client } as ResponseInit);
  }

  /** The platform says a socket closed or failed. */
  closed(ws: unknown): void {
    this.#end(ws as HibernatableWebSocket);
  }

  /** Lets go of a socket, closing it with `code` when the hub ends it. */
  #end(ws: HibernatableWebSocket, code?: number, reason?: string): void {
    if (this.#gone.has(ws)) return;
    const attachment = attachmentOf(ws);
    const end = (): void => {
      this.#gone.add(ws);
      this.#deliveries.get(ws)?.close();
      this.#deliveries.delete(ws);
      this.#feeds.get(ws)?.close();
      this.#feeds.delete(ws);
      if (code === undefined) return;
      try {
        ws.close(code, reason);
      } catch {
        // already closing
      }
    };
    // Online until now, by this socket: the platform may have stopped listing it already.
    if (attachment?.kind === 'link') this.#o.flipping(attachment.user, end, true);
    else end();
    if (attachment?.kind === 'library') this.#forget(attachment.id);
  }

  #forget(id: string): void {
    this.#o.sql?.exec(`DELETE FROM ${HUB_STREAMS_TABLE} WHERE id = ?`, id);
  }

  #send(ws: HibernatableWebSocket, value: unknown): boolean {
    try {
      ws.send(JSON.stringify(value));
      return true;
    } catch {
      this.#end(ws);
      return false;
    }
  }

  /** Keeps the object up until `work` is done. */
  #working(work: Promise<unknown>): void {
    this.#o.state.waitUntil?.(work);
  }

  /** Sends a computer the rows it has not had. */
  #pump(ws: HibernatableWebSocket): void {
    const { catalog, log } = this.#o;
    let delivery = this.#deliveries.get(ws);
    if (!delivery) {
      const attachment = attachmentOf(ws);
      if (attachment?.kind !== 'link') return;
      const { user, token } = attachment;
      const keep = (patch: { cursor?: number; busy?: true }): void => {
        const { busy: _, ...now } = attachmentOf(ws) as LinkAttachment;
        ws.serializeAttachment!({ ...now, ...patch });
      };
      delivery = new LinkDelivery({
        catalog: {
          listUnsentOutbox: async (...args) => (await catalog()).listUnsentOutbox(...args),
          listOutbox: async (...args) => (await catalog()).listOutbox(...args),
          claimOutbox: async (...args) => (await catalog()).claimOutbox(...args),
          markOutboxDelivered: async (...args) => (await catalog()).markOutboxDelivered(...args),
        },
        userId: user,
        computer: token,
        cursor: attachment.cursor,
        log,
        send: (event) => this.#send(ws, event),
        allowed: async () => {
          keep({ busy: true });
          const from = await catalog();
          const [held, person] = await Promise.all([from.getAgentToken(token), from.getUser(user)]);
          if (held && held.revokedAt === null && person && person.disabledAt === null) return true;
          this.#end(ws, EVENT_SOCKET_REVOKED, 'the token was revoked');
          return false;
        },
        settled: (cursor) => keep({ cursor }),
      });
      this.#deliveries.set(ws, delivery);
    }
    this.#working(delivery.pump());
  }

  /** Tells a browser what happens to the artifacts it may see. */
  #feed(ws: HibernatableWebSocket, attachment: LibraryAttachment, known: Set<string>): void {
    const { access, catalog, events, log, now, sql } = this.#o;
    const feed = new LibraryFeed(
      { events, log, access: { role: async (...args) => (await access()).role(...args) }, catalog: { getArtifacts: async (ids) => (await catalog()).getArtifacts(ids) } },
      {
        audience: attachment.audience,
        known,
        send: (event) => {
          if (this.#send(ws, event) && now() - attachment.at > LIBRARY_SOCKET_MAX_MS) this.#end(ws, RESUME_FAILED_CODE, 'connect again');
        },
        learned: () => void sql?.exec(`UPDATE ${HUB_STREAMS_TABLE} SET known = ? WHERE id = ?`, JSON.stringify([...known]), attachment.id),
        working: (work) => this.#working(work),
      },
    );
    this.#feeds.set(ws, feed);
  }
}
