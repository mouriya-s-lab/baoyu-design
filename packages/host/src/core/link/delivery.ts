/**
 * Sending a person's outbox rows to one connected computer, whichever way it is connected: the server-sent-event
 * stream of `link.events` (`routes.ts`), or a WebSocket where the platform serves one (Cloudflare's hub).
 *
 * Rows go in order after the connection's cursor, each `wake` claimed first (`claimOutbox`), and again on every new
 * connection until this computer acknowledged or passed over them, or another one acted on them (`Catalog.ackOutbox`).
 */

import type { LinkEvent } from '@openartifactsai/protocol';
import type { Catalog } from '../catalog/catalog.ts';
import type { OutboxRecord } from '../types.ts';
import { linkEventOf, outboxRowStale } from './outbox.ts';

/** Rows read at a time. */
const PAGE = 100;

/**
 * The row id a new connection starts after: `?after=`, else `Last-Event-ID`, else 0. With a message never sent behind
 * it (a site before `outbox.seq` handed its id out again) it starts before that one: rows sent and not acknowledged in
 * between go again, as on any reconnect.
 */
export async function linkCursorOf(request: Request, catalog: Pick<Catalog, 'firstUnsentOutbox'>, userId: string, computer?: string): Promise<number> {
  const text = (new URL(request.url).searchParams.get('after') ?? request.headers.get('last-event-id') ?? '').trim();
  const cursor = /^\d{1,15}$/.test(text) ? Number(text) : 0;
  const unsent = cursor > 0 ? await catalog.firstUnsentOutbox(userId, cursor, computer) : undefined;
  return unsent !== undefined ? unsent - 1 : cursor;
}

export interface LinkDeliveryOptions {
  catalog: Pick<Catalog, 'listUnsentOutbox' | 'listOutbox' | 'claimOutbox' | 'markOutboxDelivered'>;
  userId: string;
  /** The computer connected: its agent token's id. It is sent only what it has not had. */
  computer?: string;
  /** The row id to start after ({@link linkCursorOf}). */
  cursor: number;
  /** Sends one event; false when the connection is gone. */
  send(event: LinkEvent): boolean;
  log(line: string): void;
  /** The time, to tell a row that came too late (default: the clock). */
  now?(): Date;
  /** Asked before each run: false stops it (the connection may no longer have the person's events). */
  allowed?(): Promise<boolean>;
  /** A run is over: every row up to `cursor` was sent or was not this connection's to send. */
  settled?(cursor: number): void;
}

export class LinkDelivery {
  readonly #options: LinkDeliveryOptions;
  #cursor: number;
  #closed = false;
  #queue: Promise<void> = Promise.resolve();

  constructor(options: LinkDeliveryOptions) {
    this.#options = options;
    this.#cursor = options.cursor;
  }

  /** The connection ended: nothing more is claimed or sent. */
  close(): void {
    this.#closed = true;
  }

  /**
   * Sends every row after the cursor, a page at a time, and first any row behind it that was never sent: a wake an MCP
   * call took and gave back is there. Runs go one after another; settles when this one did.
   */
  pump(): Promise<void> {
    const { catalog, userId, computer, allowed, settled, log } = this.#options;
    this.#queue = this.#queue
      .then(async () => {
        if (this.#closed || (allowed && !(await allowed()))) return;
        if (this.#cursor > 0 && !this.#closed) await this.#deliver(await catalog.listUnsentOutbox(userId, this.#cursor, PAGE, computer), false);
        while (!this.#closed) {
          const rows = await catalog.listOutbox(userId, this.#cursor, PAGE, computer);
          await this.#deliver(rows, true);
          if (rows.length < PAGE) break;
        }
        if (!this.#closed) settled?.(this.#cursor);
      })
      .catch((error: unknown) => log(`link events: ${error instanceof Error ? error.message : String(error)}`));
    return this.#queue;
  }

  /** Sends rows in order; the cursor moves past them only when `advance`. */
  async #deliver(rows: readonly OutboxRecord[], advance: boolean): Promise<void> {
    const { catalog, userId, send, now } = this.#options;
    const sent: number[] = [];
    for (const row of rows) {
      if (this.#closed) break;
      if (advance) this.#cursor = row.id;
      const event = linkEventOf(row);
      if (!event) continue;
      // Done with, though nobody has it: it is not looked at again.
      if (outboxRowStale(row, now?.() ?? new Date())) {
        sent.push(row.id);
        continue;
      }
      // A wake goes to a Link or to an MCP call, never both: take it first (the same atomic claim).
      if (row.kind === 'wake' && !(await catalog.claimOutbox(row.id, userId, 'link'))) continue;
      if (send(event)) sent.push(row.id);
    }
    await catalog.markOutboxDelivered(sent);
  }
}
