/**
 * The Link outbox: what a user's linked agent is told, kept in the catalog's `outbox` until it acknowledges it.
 *
 * - `wake` rows are written by the rooms (`typeApi.wake`: comments and requests from a page) and by the Library's
 *   Ask (`artifacts.ask`).
 * - `data-refresh` rows are written by the rooms too ({@link queueDataRefresh}): someone on a published dashboard's
 *   page asked for its live data to be run again on the owner's computer. Like a wake, the row waits until a daemon
 *   acknowledges it, so a request made while none is online is honoured once one returns.
 * - `agent-session` rows are written by the Library ({@link queueAgentSession}): the owner asked for the artifact's
 *   session, or a new one, to be opened on their computer. Only for a computer connected now; one that waited too long
 *   is not sent ({@link outboxRowStale}).
 * - `files` and `artifact` rows are written here, by {@link startLinkFeed}: a person's edit through a page
 *   (`artifact-touched`) and a rename, trash or restore (`artifact-changed`) of an artifact whose owner has a Link
 *   token. A change a linked computer sent that says which one it is (`from`) is news for the owner's other computers,
 *   and written only when there are any; one that does not (an older version's, author `agent`) is not sent on.
 *
 * What one computer acts on (`wake`, `data-refresh`, `agent-session`) is done for all once one acknowledged it. `files`
 * and `artifact` are news for each computer (`Catalog.ackOutbox`).
 *
 * {@link linkEventOf} turns a row into the {@link LinkEvent} the `link.events` stream sends.
 */

import {
  AGENT_SESSION_EVENT, AGENT_SESSION_MAX_AGE_MS, DATA_REFRESH_EVENT, annotationPicturePath, isAnnotationMessageId, wakeItemsOf, wakeSourceThread,
  type ArtifactRequest, type ArtifactRole, type LinkEvent, type TypeApiPresence, type TypeApiWakeRequest, type TypeApiWakeResult,
  type WakeRequestItem, type WakeSender, type WakeSourceThread, type WakeThread,
} from '@openartifactsai/protocol';
import { offerWake } from '../plugins/hooks.ts';
import { artifactRef, type Plugins } from '../plugins/registry.ts';
import { httpError } from '../http.ts';
import type { Catalog } from '../catalog/catalog.ts';
import type { HostEvents } from '../events.ts';
import type { ArtifactRow, OutboxRecord } from '../types.ts';
import { LINK_SCOPE } from './services.ts';

/** The author the Link's own changes carry (`files` pushes, imports, unpublish): never echoed to the Link. */
export const LINK_AUTHOR = 'agent';

const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);

/** An outbox row as the event the Link stream sends, or null for a kind this version does not send. */
export function linkEventOf(row: OutboxRecord): LinkEvent | null {
  const id = String(row.id);
  const payload = isRecord(row.payload) ? row.payload : {};
  switch (row.kind) {
    case 'wake': {
      const from = isRecord(payload.from) && typeof payload.from.name === 'string' && typeof payload.from.role === 'string' ? { name: payload.from.name, role: payload.from.role as ArtifactRole } : undefined;
      return {
        id,
        type: 'wake',
        artifact: row.artifactId,
        ...(Array.isArray(payload.threads) ? { threads: payload.threads as WakeThread[] } : {}),
        ...(Array.isArray(payload.requests) ? { requests: payload.requests as Array<Omit<WakeRequestItem, 'id'> & { id?: string }> } : {}),
        ...(from ? { from } : {}),
        ...(payload.stage === true ? { stage: true as const } : {}),
      };
    }
    case 'files':
      return {
        id,
        type: 'files',
        artifact: row.artifactId,
        author: typeof payload.author === 'string' ? payload.author : '',
        paths: Array.isArray(payload.paths) ? payload.paths.filter((p): p is string => typeof p === 'string') : [],
        ...(typeof payload.title === 'string' ? { title: payload.title } : {}),
      };
    case 'artifact':
      return {
        id,
        type: 'artifact',
        artifact: row.artifactId,
        ...(typeof payload.title === 'string' ? { title: payload.title } : {}),
        ...(payload.removed === true ? { removed: true } : {}),
        ...(isRecord(payload.capabilities) ? { capabilities: payload.capabilities } : {}),
      };
    case DATA_REFRESH_EVENT: {
      const from = isRecord(payload.from) && typeof payload.from.name === 'string' && typeof payload.from.role === 'string' ? { name: payload.from.name, role: payload.from.role as ArtifactRole } : undefined;
      const queries = Array.isArray(payload.queries) ? payload.queries.filter((q): q is string => typeof q === 'string') : [];
      return { id, type: 'data-refresh', artifact: row.artifactId, ...(queries.length ? { queries } : {}), ...(from ? { from } : {}) };
    }
    case AGENT_SESSION_EVENT:
      return { id, type: 'agent-session', artifact: row.artifactId, ...(payload.fresh === true ? { fresh: true as const } : {}) };
    default:
      return null;
  }
}

/** Whether a row came too late to do: an app the owner asked to open minutes ago must not open now. */
export const outboxRowStale = (row: Pick<OutboxRecord, 'kind' | 'createdAt'>, now: Date): boolean => row.kind === AGENT_SESSION_EVENT && now.getTime() - Date.parse(row.createdAt) > AGENT_SESSION_MAX_AGE_MS;

/**
 * Asks the owner's computer to open the session that has the artifact, or with `fresh` an app with a new one (an
 * `agent-session` row, which `link.events` sends as {@link LinkEvent}): only what the computer said it can open, and only
 * while it is `online`. The caller checked that the owner asks, and wakes their stream (`outbox`).
 */
export async function queueAgentSession(catalog: Catalog, artifact: Pick<ArtifactRow, 'id' | 'ownerUser'>, fresh: boolean, online: boolean): Promise<void> {
  if (!online) throw httpError('conflict', 'Your computer is not connected now.', { status: 409, fix: 'Open the session on that computer.' });
  const said = await catalog.agentOf(artifact.id);
  if (!said || (fresh ? !said.newIn : !said.opens)) throw httpError('conflict', fresh ? 'Your computer cannot open an app with a new session.' : 'Your computer cannot open that session.', { status: 409, fix: 'Open the app on that computer.' });
  await catalog.appendOutbox({ artifactId: artifact.id, toUser: artifact.ownerUser, kind: AGENT_SESSION_EVENT, payload: fresh ? { fresh: true } : {} });
}

/**
 * A wake's outbox payload from what a page's type server sent (`typeApi.wake`): its threads and requests, who sent it
 * when not the owner (`from`), and whether the person only prepared it (`stage`).
 */
export function wakePayloadOf(body: Omit<TypeApiWakeRequest, 'id'>, from: WakeSender | undefined): Record<string, unknown> {
  return {
    ...(body.threads ? { threads: body.threads } : {}),
    ...(body.requests ? { requests: body.requests } : {}),
    ...(from ? { from } : {}),
    ...(body.stage === true ? { stage: true } : {}),
  };
}

/** The same outbox row has the same id in a plugin notification and an MCP feedback event. */
export const feedbackEventIdOf = (row: Pick<OutboxRecord, 'id'>): string => `fb_${row.id}`;

/** The newest user message in each thread, including comments sent as requests by built-in editors. */
function queuedComments(body: Omit<TypeApiWakeRequest, 'id'>): WakeSourceThread[] {
  const threads = new Map<string, WakeSourceThread>();
  const add = (thread: WakeThread) => {
    if (threads.has(thread.id)) return;
    const item = wakeSourceThread(thread);
    // A site exposes only the marked picture under the artifact, never a path on the host.
    if (item.annotation?.picture !== undefined) {
      const { picture, ...marks } = item.annotation;
      const messageId = typeof picture === 'string' && picture.split('/')[1];
      if (!isAnnotationMessageId(messageId) || picture !== annotationPicturePath(messageId)) {
        item.annotation = marks;
        delete item.picture;
      }
    }
    threads.set(thread.id, item);
  };
  for (const thread of body.threads ?? []) add(thread);
  for (const request of body.requests ?? []) if (request.comment) add(request.comment);
  return [...threads.values()];
}

/**
 * Both room hosts check the sender, offer direct delivery, then queue whatever remains. Only the successful insert
 * can announce comments. A plugin listening for that event has no say in who takes the row.
 */
export async function deliverPageWake(
  catalog: Catalog,
  plugins: Plugins | undefined,
  artifact: ArtifactRow,
  body: Omit<TypeApiWakeRequest, 'id'>,
  now: () => Date,
  notify: (userId: string) => void | Promise<void>,
): Promise<TypeApiWakeResult> {
  const from = body.requests?.find((r) => r.from)?.from ?? body.threads?.find((t) => t.from)?.from;
  if (from && (from.role !== 'editor' || !artifact.settings.editorsCanAskAgent)) throw httpError('not_granted', 'The owner does not let editors ask their agent.', { status: 403 });
  const owner = artifact.ownerUser;
  // A runner may decline a comment that a listener wants. Read the owner at most once across both hooks.
  let lookup: ReturnType<Catalog['getUser']> | undefined;
  const getOwner = () => (lookup ??= catalog.getUser(owner));
  if (await offerWake(plugins, getOwner, artifact, body, now)) return { status: 'delivered', via: 'live' };
  const row = await catalog.appendOutbox({ artifactId: artifact.id, toUser: owner, kind: 'wake', payload: wakePayloadOf(body, from) });
  if (!body.stage && plugins?.listens('agent.comments_queued')) {
    const threads = queuedComments(body);
    if (threads.length) {
      // The name is optional. A failed lookup must not turn a queued send into a retry.
      const name = from ? from.name : (await getOwner().catch(() => undefined))?.name;
      plugins.emit('agent.comments_queued', {
        eventId: feedbackEventIdOf(row),
        at: row.createdAt,
        artifact: artifactRef(artifact),
        owner,
        from: { role: from ? 'editor' : 'owner', ...(name ? { name } : {}) },
        threads,
      });
    }
  }
  await notify(owner);
  const ids = wakeRequestIds(body);
  return { status: 'inbox', via: 'link', ...(ids.length ? { ids } : {}) };
}

/** The ids of the requests a wake carries, in order: what `typeApi.wake` answers as `ids`. */
export function wakeRequestIds(body: Omit<TypeApiWakeRequest, 'id'>): string[] {
  return wakeItemsOf({ source: { requests: (body.requests ?? []).filter((r): r is typeof r & { id: string } => typeof r.id === 'string') } }).filter((item) => item.kind === 'request').map((item) => item.id);
}

/**
 * The part of an artifact's presence that says where its requests stand: the site's record of them, by id, and how
 * many wait (`typeApi.presence`).
 */
export async function requestsPresence(catalog: Pick<Catalog, 'requestsOf'>, artifactId: string): Promise<Pick<TypeApiPresence, 'requests' | 'waiting'>> {
  const requests: ArtifactRequest[] = await catalog.requestsOf(artifactId);
  return { requests, waiting: requests.filter((r) => r.state === 'waiting').length };
}

/** Who asks for a refresh, as a page's viewer is known. */
export interface DataRefreshAsker {
  name: string;
  role: ArtifactRole;
}

/**
 * Queues a published dashboard's live-data refresh for its owner's Link (a `data-refresh` row, which `link.events`
 * sends as {@link LinkEvent} `data-refresh`): the owner may always ask, an editor only while the owner lets editors ask
 * their agent (`editorsCanAskAgent`, read live), a commenter or viewer never. The host calls no connector. Returns the
 * owner's user id, for the caller to wake the stream (`outbox`) and say whether their Link is online.
 */
export async function queueDataRefresh(catalog: Catalog, artifactId: string, asker: DataRefreshAsker, queries?: readonly string[]): Promise<string> {
  const artifact = await catalog.getArtifact(artifactId);
  if (!artifact || artifact.trashedAt !== null) throw httpError('not_found', `No artifact ${artifactId}.`);
  if (artifact.type !== 'data') throw httpError('invalid_argument', 'Only a Data dashboard has live data to refresh.');
  if (asker.role !== 'owner' && !(asker.role === 'editor' && artifact.settings.editorsCanAskAgent))
    throw httpError('not_granted', 'Only the owner (or an editor the owner lets ask their agent) can refresh the live data.', { status: 403 });
  const asked = (queries ?? []).filter((q) => typeof q === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(q)).slice(0, 200);
  await catalog.appendOutbox({
    artifactId,
    toUser: artifact.ownerUser,
    kind: DATA_REFRESH_EVENT,
    payload: { ...(asked.length ? { queries: asked } : {}), ...(asker.role === 'owner' ? {} : { from: { name: asker.name, role: asker.role } }) },
  });
  return artifact.ownerUser;
}

/** The author of what a person did on a computer of theirs, sent over Link: they own the artifact. */
export const LINK_PERSON = 'owner';

/** Whether a user has an unrevoked Link token (only then are their artifacts' changes queued for a Link). */
async function isLinked(catalog: Catalog, userId: string): Promise<boolean> {
  return (await catalog.listAgentTokens(userId)).some((token) => token.revokedAt === null && token.scopes.includes(LINK_SCOPE));
}

/**
 * Queues `files` and `artifact` rows for the owners' Links as artifacts change (see the module comment); returns what
 * stops it. Each change is handled in the order heard.
 */
export function startLinkFeed(input: { catalog: Catalog; events: HostEvents; log?: (line: string) => void }): () => void {
  const { catalog, events } = input;
  const log = input.log ?? (() => undefined);
  let queue = Promise.resolve();
  const enqueue = (work: () => Promise<void>): void => {
    queue = queue.then(work).catch((error: unknown) => log(`link outbox: ${error instanceof Error ? error.message : String(error)}`));
  };
  const append = async (artifactId: string, kind: 'files' | 'artifact', from: string | undefined, payload: (artifact: { title: string; trashedAt: string | null }) => unknown): Promise<void> => {
    const artifact = await catalog.getArtifact(artifactId);
    if (!artifact || !(await (from === undefined ? isLinked(catalog, artifact.ownerUser) : catalog.hasOtherComputer(artifact.ownerUser, from, LINK_SCOPE)))) return;
    await catalog.appendOutbox({ artifactId, toUser: artifact.ownerUser, kind, payload: payload(artifact), ...(from === undefined ? {} : { from }) });
    events.emit('outbox', { userId: artifact.ownerUser });
  };
  const offTouched = events.on('artifact-touched', ({ id, author, paths, title, from }) => {
    if ((author === LINK_AUTHOR && from === undefined) || paths.length === 0) return;
    enqueue(() => append(id, 'files', from, () => ({ author, paths, ...(title ? { title } : {}) })));
  });
  const offChanged = events.on('artifact-changed', ({ id, author, capabilities, from }) => {
    if (author === LINK_AUTHOR && from === undefined) return;
    enqueue(() => append(id, 'artifact', from, (artifact) => (artifact.trashedAt !== null ? { removed: true } : { title: artifact.title, ...(capabilities ? { capabilities } : {}) })));
  });
  return () => {
    offTouched();
    offChanged();
  };
}
