/**
 * What a site has that is new for the local copies here, asked once for all of them.
 *
 * A site whose `hello` says `features.sync` answers `link.changes`: the artifacts that changed since the cursor it gave
 * last, and the events this computer has not had. What it says is written into each record before the cursor is saved,
 * so a daemon stopped in between asks for it again and misses nothing. An older site has neither: its events are read
 * from `link.events`, opened until it says nothing more for a moment, and whether a copy changed there only its manifest
 * tells.
 */

import type { ArtifactRecord, ArtifactRemote, LinkChange, LinkEvent, OpenArtifactsError } from '@openartifactsai/protocol';
import type { LinkHub } from '../link.ts';
import { parseLinkEvent, type SseMessage } from '../remote.ts';
import type { ArtifactStore } from '../store.ts';
import { isLocalCopy } from './mode.ts';

/** What asking a site gave. */
export interface Asked {
  /** The site counts changes: a copy whose record has not heard of a later one has nothing new there. */
  numbers: boolean;
  /** Requests and threads handed over, by artifact, until a sync of it takes the count. */
  delivered: Map<string, number>;
}

export interface SiteOptions {
  hub: LinkHub;
  store: ArtifactStore;
  /** Whatever the numbers say, the copy is compared with the site at its next sync. */
  unsure(id: string): void;
  /** Called between two steps (tests stop the daemon there). */
  step(name: string): Promise<void>;
  /** How long an older site's events are waited for after the last one, ms. */
  eventsIdleMs: number;
  /** How long an older site is taken to stay one, ms. */
  helloMs: number;
  closed(): boolean;
}

/** Rounds of one asking, against a site that never says it is done. */
const ROUNDS = 200;

const isEvent = (event: unknown): event is LinkEvent => {
  const e = event as { id?: unknown; type?: unknown; artifact?: unknown } | null;
  return !!e && typeof e === 'object' && typeof e.id === 'string' && !!e.id && typeof e.type === 'string' && typeof e.artifact === 'string';
};

export class SiteWatch {
  private readonly o: SiteOptions;
  private readonly asks = new Map<string, { at: number; asked: Promise<Asked>; done: boolean }>();

  constructor(options: SiteOptions) {
    this.o = options;
  }

  /** Whether the site `name` answered within the last `ms`, or is being asked. */
  askedWithin(name: string, ms: number): boolean {
    const last = this.asks.get(name);
    return !!last && (!last.done || Date.now() - last.at < ms);
  }

  /** Asks the site what is new, or takes the answer to the same question of at most `shareMs` ago. */
  ask(name: string, shareMs: number): Promise<Asked> {
    if (this.askedWithin(name, shareMs)) return this.asks.get(name)!.asked;
    const entry = { at: Date.now(), done: false, asked: this.askNow(name) };
    entry.asked.catch(() => undefined).finally(() => Object.assign(entry, { done: true, at: Date.now() }));
    this.asks.set(name, entry);
    return entry.asked;
  }

  /** In how many ms the last answer of the site is `ms` old, 0 when it is already or there is none. */
  freshFor(name: string, ms: number): number {
    const last = this.asks.get(name);
    return last ? Math.max(0, last.done ? last.at + ms - Date.now() : ms) : 0;
  }

  /** The answer {@link ask} would share now. */
  lastAsked(name: string): Promise<Asked> | undefined {
    return this.asks.get(name)?.asked;
  }

  /** The site is asked anew the next time. */
  forget(name: string): void {
    this.asks.delete(name);
  }

  private async askNow(name: string): Promise<Asked> {
    const { hub } = this.o;
    if (hub.remotes.get(name)?.changesCursor === undefined && !(await this.counts(name))) return this.readEvents(name);
    try {
      return await this.readChanges(name);
    } catch (error) {
      // The route is gone: the site went back to an older version. What it offers is asked again.
      if ((error as OpenArtifactsError).status !== 404) throw error;
      hub.remotes.patch(name, { changesCursor: undefined });
      hub.forgetHello(name);
      if (await this.counts(name)) throw error;
      return this.readEvents(name);
    }
  }

  private async counts(name: string): Promise<boolean> {
    return (await this.o.hub.hello(name, this.o.helloMs)).features?.sync === 1;
  }

  private copiesOf(name: string): Array<ArtifactRecord & { remote: ArtifactRemote }> {
    return this.o.store.list().filter((record): record is ArtifactRecord & { remote: ArtifactRemote } => isLocalCopy(record) && record.remote!.name === name);
  }

  private async readChanges(name: string): Promise<Asked> {
    const { hub, step } = this.o;
    const out: Asked = { numbers: true, delivered: new Map() };
    for (let round = 0; round < ROUNDS; round++) {
      const remote = hub.remotes.get(name);
      if (!remote || this.o.closed()) return out;
      const news = await hub.client(name).changes(remote.changesCursor, remote.lastEventId);
      await step('asked');
      // Nothing to count from (the first time), or the site's numbers are not the ones the records have.
      if (remote.changesCursor === undefined || news.reset) for (const record of this.copiesOf(name)) this.o.unsure(record.id);
      if (news.reset) this.startOver(name);
      for (const change of Array.isArray(news.artifacts) ? news.artifacts : []) this.changed(name, change);
      await step('seen');
      // An open stream brings the events by itself.
      let events = false;
      if (!hub.streamOpen(name)) {
        const { delivered, acked } = await hub.handleEvents(name, (Array.isArray(news.events) ? news.events : []).filter(isEvent));
        for (const [id, count] of delivered) out.delivered.set(id, (out.delivered.get(id) ?? 0) + count);
        events = acked && news.moreEvents === true && news.events.length > 0;
      }
      await step('events');
      hub.remotes.patch(name, { changesCursor: String(news.cursor) });
      await step('cursor');
      if (!news.more && !events) break;
    }
    return out;
  }

  /** The site counts anew: the numbers in the records say nothing any more. */
  private startOver(name: string): void {
    for (const { id, remote, updatedAt } of this.copiesOf(name)) {
      const { change: _change, seen: _seen, ...rest } = remote;
      this.o.store.update(id, { remote: rest, updatedAt });
    }
  }

  /** The site's change number of one artifact, kept with its record when it is a copy here. */
  private changed(name: string, change: LinkChange): void {
    const { store, hub } = this.o;
    const record = store.get(change?.id);
    if (!record || !isLocalCopy(record) || record.remote!.name !== name) return;
    const remote = record.remote!;
    if (change.removed) return hub.removedThere({ ...record, remote });
    if (typeof change.change !== 'number' || change.change <= Math.max(remote.seen ?? 0, remote.change ?? 0)) return;
    store.update(record.id, { remote: { ...remote, seen: change.change }, updatedAt: record.updatedAt });
  }

  /** An older site: its events from one connection, until it says nothing for a moment. */
  private async readEvents(name: string): Promise<Asked> {
    const { hub, step, eventsIdleMs } = this.o;
    const out: Asked = { numbers: false, delivered: new Map() };
    if (hub.streamOpen(name)) return out;
    const abort = new AbortController();
    try {
      const events = (await hub.client(name).events(hub.remotes.get(name)?.lastEventId ?? null, abort.signal))[Symbol.asyncIterator]();
      for (let round = 0; round < ROUNDS * 50 && !this.o.closed(); round++) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const quiet = new Promise<null>((done) => (timer = setTimeout(done, eventsIdleMs, null)));
        const next: Promise<IteratorResult<SseMessage> | null> = events.next();
        next.catch(() => undefined);
        const got = await Promise.race([next, quiet]).finally(() => clearTimeout(timer));
        if (!got || got.done) break;
        const event = parseLinkEvent(got.value);
        if (!event) continue;
        const delivered = await hub.handleEvent(name, event, false);
        if (delivered) out.delivered.set(event.artifact, (out.delivered.get(event.artifact) ?? 0) + delivered);
      }
    } finally {
      abort.abort();
    }
    await step('events');
    return out;
  }
}
