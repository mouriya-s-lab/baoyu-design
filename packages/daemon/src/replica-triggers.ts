/**
 * What happens to published artifacts, told to the service that syncs their local copies (`replica/types.ts`): the
 * person or an agent's session came to one, a turn that worked on one ended, its last page closed. The service decides
 * what a sync is worth; this only finds out.
 *
 * Pages: a page of an artifact keeps an event stream or a WebSocket to its type's server. On the daemon's port
 * (`<label>.type.localhost`, `<id>.frame.localhost`) those pass through here, so the artifact's page is open while one
 * of them is. A page that reaches its server another way (`OPEN_ARTIFACTS_EDITOR_ADDRESSES=ports`) is open while its
 * server asks for the artifact's presence, which it does every few seconds until the last page leaves. A static entry
 * has neither: it is open for a while after its last request.
 */

import { artifactHostOf, typeHostOf } from '@openartifactsai/protocol/local-names';
import type { ArtifactRecord, SessionRef } from '@openartifactsai/protocol';
import type { Replicas } from './replica/types.ts';
import { sessionKeyOf } from './store.ts';

/** How long one sign of a page without a stream of its own counts, ms: a few of its server's presence reads. */
const SEEN_MS = 10_000;
/** How long after its last call a session that never says when its turns end counts as coming to an artifact anew, ms. */
const WORK_MS = 10 * 60_000;
/** Sessions whose work is remembered; the ones longest silent go first. */
const SESSIONS_KEPT = 200;

export interface ReplicaTriggersOptions {
  replicas: () => Pick<Replicas, 'opened' | 'turnEnded' | 'pages'>;
  store: { get(id: string): ArtifactRecord | null | undefined; list(): ArtifactRecord[] };
  now?: () => number;
}

/** Where a type's server gives an artifact's page: the server's label, and the folder of the page's address. */
interface PagePlace {
  label: string;
  dir: string;
}

export class ReplicaTriggers {
  private readonly o: ReplicaTriggersOptions;
  private readonly now: () => number;
  /** The address by name each opened artifact's page was given. */
  private readonly places = new Map<string, PagePlace>();
  /** Open streams, by artifact. */
  private readonly streams = new Map<string, number>();
  /** Artifacts with a page known only by signs of it, and until when the last one counts. */
  private readonly signs = new Map<string, number>();
  /** Artifacts the service was told have a page open. */
  private readonly told = new Set<string>();
  /** What each session worked on since its last turn ended, and when it last did. */
  private readonly work = new Map<string, Map<string, number>>();
  private timer: ReturnType<typeof setInterval> | undefined;

  constructor(options: ReplicaTriggersOptions) {
    this.o = options;
    this.now = options.now ?? Date.now;
  }

  private published(id: string): boolean {
    return !!this.o.store.get(id)?.remote;
  }

  /** The person opened the artifact's page, or an agent's session came to it. */
  opened(id: string): void {
    if (this.published(id)) this.o.replicas().opened(id);
  }

  // ---- sessions ----------------------------------------------------------------------------------------------------

  /** A session works on the artifact: the first time in a turn, it came to it. */
  worked(session: SessionRef | string | null | undefined, id: string): void {
    const key = typeof session === 'string' ? session : sessionKeyOf(session);
    if (!key) return this.opened(id);
    const now = this.now();
    const known = this.work.get(key) ?? new Map<string, number>();
    const last = known.get(id);
    known.set(id, now);
    // Last again in the order the oldest are dropped from.
    this.work.delete(key);
    this.work.set(key, known);
    if (this.work.size > SESSIONS_KEPT) this.work.delete(this.work.keys().next().value!);
    if (last === undefined || now - last > WORK_MS) this.opened(id);
  }

  /** A turn of the session with these inbox keys ended: what it owns or worked on may have to be sent. */
  turnEnded(keys: readonly (string | null | undefined)[]): void {
    const session = new Set(keys.filter((key): key is string => !!key));
    if (!session.size) return;
    const ids = new Set<string>();
    for (const key of session) {
      for (const id of this.work.get(key)?.keys() ?? []) if (this.published(id)) ids.add(id);
      this.work.delete(key);
    }
    for (const record of this.o.store.list()) {
      if (!record.remote) continue;
      const owner = sessionKeyOf(record.owner);
      if (owner && session.has(owner)) ids.add(record.id);
    }
    for (const id of ids) this.o.replicas().turnEnded(id);
  }

  // ---- pages -------------------------------------------------------------------------------------------------------

  /** The artifact's page was given this address. */
  pageAt(id: string, page: string): void {
    let url: URL;
    try {
      url = new URL(page);
    } catch {
      return;
    }
    const label = typeHostOf(url.host)?.label;
    const dir = url.pathname.slice(0, url.pathname.lastIndexOf('/') + 1);
    // A page at the root of its server's address could be any artifact's: only signs tell of it.
    if (label && dir !== '/') this.places.set(id, { label, dir });
    else this.places.delete(id);
  }

  /** The artifact whose page asks for `path` on the name `host`, or `null`. */
  private artifactAt(host: string | undefined, path: string | undefined): string | null {
    const frame = artifactHostOf(host)?.id;
    if (frame) return frame;
    const label = typeHostOf(host)?.label;
    if (!label || !path) return null;
    for (const [id, place] of this.places) if (place.label === label && path.startsWith(place.dir)) return id;
    return null;
  }

  /** A page's stream on a name of the daemon's port opened; the function to call once it ended, or `null` for another. */
  stream(host: string | undefined, path: string | undefined): (() => void) | null {
    const id = this.artifactAt(host, path);
    if (!id) return null;
    this.streams.set(id, (this.streams.get(id) ?? 0) + 1);
    this.settle(id);
    let ended = false;
    return () => {
      if (ended) return;
      ended = true;
      const left = (this.streams.get(id) ?? 1) - 1;
      if (left > 0) this.streams.set(id, left);
      else this.streams.delete(id);
      this.settle(id);
    };
  }

  /** A sign that a page of the artifact is open, for `ms`. Not needed where its streams come through here. */
  seen(id: string, ms = SEEN_MS): void {
    if (this.places.has(id)) return;
    this.signs.set(id, this.now() + ms);
    this.settle(id);
    if (!this.timer) {
      this.timer = setInterval(() => this.tick(), 2_000);
      this.timer.unref?.();
    }
  }

  /** Signs that ran out: those pages closed. */
  tick(): void {
    const now = this.now();
    for (const [id, until] of this.signs) {
      if (until > now) continue;
      this.signs.delete(id);
      this.settle(id);
    }
    if (!this.signs.size) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  isOpen(id: string): boolean {
    return this.streams.has(id) || this.signs.has(id);
  }

  /**
   * Tells the service when a published artifact's first page opened or its last one closed. Also for an artifact whose
   * record changed: one published while its page is open.
   */
  settle(id: string): void {
    const open = this.isOpen(id) && this.published(id);
    if (open === this.told.has(id)) return;
    if (open) this.told.add(id);
    else this.told.delete(id);
    if (this.published(id)) this.o.replicas().pages(id, open);
  }

  /** The artifact left the library. */
  removed(id: string): void {
    this.places.delete(id);
    this.signs.delete(id);
    this.told.delete(id);
    for (const known of this.work.values()) known.delete(id);
  }

  close(): void {
    clearInterval(this.timer);
    this.timer = undefined;
    this.signs.clear();
    this.told.clear();
  }
}
