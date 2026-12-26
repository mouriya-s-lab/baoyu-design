/**
 * What is new for a computer that keeps its own copies and asks from time to time (`link.changes`): which of the
 * person's artifacts changed since the cursor it was given last, and the messages it has not had.
 *
 * Read from the catalog alone, in a fixed number of queries however many artifacts the person has. No artifact's room,
 * object or folder is opened for it; the computer then asks for the manifests of the artifacts named here.
 */

import type { LinkChange, LinkChanges, LinkEvent } from '@openartifactsai/protocol';
import type { Catalog } from '../catalog/catalog.ts';
import type { OutboxRecord } from '../types.ts';
import { linkEventOf, outboxRowStale } from './outbox.ts';

/** Most artifacts of one answer. */
export const LINK_CHANGES_MAX = 500;
/** Most events of one answer. */
export const LINK_CHANGES_MAX_EVENTS = 200;

export interface LinkChangesQuery {
  /** The person. */
  userId: string;
  /** Their computer: its agent token's id. */
  computer: string;
  /** The cursor it was given last, as sent; null when it has none. */
  since: string | null;
  /** The last event id it handled, as sent; null when none. */
  after: string | null;
  now: Date;
}

const numberOf = (text: string | null): number | null => (text !== null && /^\d{1,15}$/.test(text.trim()) ? Number(text) : null);

/**
 * The messages for one computer after `after`, as events, and whether there are more. Each is claimed like one a stream
 * sends, so a `wake` handed out here is no MCP call's.
 */
async function eventsFor(catalog: Catalog, query: LinkChangesQuery): Promise<{ events: LinkEvent[]; more: boolean }> {
  const { userId, computer, now } = query;
  const after = numberOf(query.after) ?? 0;
  const [behind, rows] = await Promise.all([
    // A message an MCP call gave back is behind the last one this computer handled.
    after > 0 ? catalog.listUnsentOutbox(userId, after, LINK_CHANGES_MAX_EVENTS, computer) : Promise.resolve([]),
    catalog.listOutbox(userId, after, LINK_CHANGES_MAX_EVENTS + 1, computer),
  ]);
  const page = [...behind, ...rows].slice(0, LINK_CHANGES_MAX_EVENTS);
  const stale = page.filter((row) => outboxRowStale(row, now));
  // Too late for any computer.
  if (stale.length) await catalog.ackOutbox(userId, stale.map((row) => row.id), { follows: true, computer });
  const known = page.flatMap((row: OutboxRecord) => {
    const event = stale.includes(row) ? null : linkEventOf(row);
    return event ? [{ row, event }] : [];
  });
  // One a computer was sent before is no MCP call's any more: only the others are claimed.
  const fresh = known.filter(({ row }) => row.deliveredAt === null).map(({ row }) => row.id);
  const claimed = new Set(await catalog.claimOutboxForLink(fresh, userId));
  return {
    events: known.filter(({ row }) => row.deliveredAt !== null || claimed.has(row.id)).map(({ event }) => event),
    more: behind.length + rows.length > LINK_CHANGES_MAX_EVENTS,
  };
}

export async function linkChangesOf(catalog: Catalog, query: LinkChangesQuery): Promise<LinkChanges> {
  const asked = query.since === null || query.since.trim() === '' ? undefined : numberOf(query.since);
  // The counter before the artifacts: what gets a number in between is then named now or the next time, never neither.
  const [{ last, forgotten }, { events, more: moreEvents }] = await Promise.all([catalog.changeCounter(), eventsFor(catalog, query)]);
  const answer = (cursor: number, rest: Partial<LinkChanges> = {}): LinkChanges => ({ cursor: String(cursor), artifacts: [], ...rest, events, ...(moreEvents ? { moreEvents: true as const } : {}) });
  if (asked === undefined) return answer(last);
  // Not a cursor of this site as it is now, or one from before removals it no longer names.
  if (asked === null || asked > last || asked < forgotten) return answer(last, { reset: true });
  if (asked === last) return answer(last);
  const rows = await catalog.listChanges(query.userId, asked, LINK_CHANGES_MAX + 1);
  const more = rows.length > LINK_CHANGES_MAX;
  const page = more ? rows.slice(0, LINK_CHANGES_MAX) : rows;
  const artifacts = page.map((row): LinkChange => ({ id: row.id, change: row.change, title: row.title, ...(row.removed ? { removed: true as const } : {}) }));
  return answer(more ? page.at(-1)!.change : Math.max(last, page.at(-1)?.change ?? 0), { artifacts, ...(more ? { more: true as const } : {}) });
}
