/**
 * The local copies of published artifacts: which there are, how each stands, and when each syncs ({@link Replicas}). What
 * a sync does is `sync.ts`; what a site has that is new, `site.ts`; what is kept between syncs, `store.ts`.
 *
 * A copy is watched like a live artifact's folder (the system's file events, two catch-ups after the watch starts, a
 * rescan), but only to know that something changed here and since when it is quiet: none of it asks the site anything.
 * With `sharing.sync: "auto"` a sync starts when what changed here has been quiet for a while, the owning agent's turn
 * ends or the last page closes; when the person opens the artifact and its site has something new; every
 * `sharing.syncEvery` minutes; and after a start for what was not sent before. One that fails is tried again later and
 * later while something waits to be sent; one that ends in a conflict waits for the answers.
 */

import { watch, type FSWatcher } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { sep } from 'node:path';
import {
  ANNOTATION_DIR,
  HISTORY_ACTIONS,
  OpenArtifactsError,
  artifactUrl,
  linkSynced,
  sharingOf,
  type ArtifactRecord,
  type ArtifactRemote,
  type ConflictAnswer,
  type LocalRefusal,
  type OpenArtifactsSettings,
  type RemoteErrorCode,
  type ReplicaMode,
  type ReplicaSide,
  type ReplicaState,
  type ReplicaStatus,
  type ReplicaSyncResult,
  type ReplicaVersionText,
  type WakeRequestItem,
  type WakeThread,
} from '@openartifactsai/protocol';
import { readZip } from '@openartifactsai/server-sdk/zip';
import type { Inbox } from '../inbox.ts';
import { FolderEtags, etagNow, etagOf } from '../link-files.ts';
import type { LinkHub, LocalCopies, SiteNews } from '../link.ts';
import { inside, writeFileAtomic } from '../paths.ts';
import { remoteErrorCode } from '../remote.ts';
import { sessionKeyOf, type ArtifactStore } from '../store.ts';
import type { TypeInfo } from '../types.ts';
import { UNOWNED_KEY } from '../wake.ts';
import { ABOUT_PATH } from './about.ts';
import { conflictNames, conflictNote, conflictsAt, isConflictNote, readVersion, shownConflicts, wordsIn } from './conflicts.ts';
import { isLocalCopy } from './mode.ts';
import { pullArtifact, type PullOptions } from './pull.ts';
import { partOf } from './parts.ts';
import { SiteWatch, type Asked } from './site.ts';
import { hasServerStore, pathsOf, type StoreActions } from './stores.ts';
import { ReplicaStore, newCopyState, whenFree, type CopyState, type KeptAnswer, type KeptConflict } from './store.ts';
import { HalfWritten, NotTaken, SyncStopped, carriedIn, changedHere, keptOf, syncCopy, unfinished, type SyncDone, type SyncedCopy } from './sync.ts';
import type { MergeFiles, Replicas, SyncReason } from './types.ts';

type Published = ArtifactRecord & { remote: ArtifactRemote };

/** How long the service waits for what, ms. */
export interface ReplicaTimes {
  /** After the last change here (`OPEN_ARTIFACTS_SYNC_QUIET_MS`). */
  quiet: number;
  /** After the owning agent's turn ended, after the last page closed, after a start. */
  turn: number;
  closed: number;
  start: number;
  /**
   * A site is asked at most once in this long because an artifact was opened; one opened sooner has it asked when that
   * time is over.
   */
  opened: number;
  /** Syncs that start this close to each other share one question to their site. */
  share: number;
  /** Between the tries of a sync that failed; the last one is repeated. */
  retry: readonly number[];
  /** Between the tries while a file here is half written, and for how long that is no failure yet. */
  half: number;
  halfLong: number;
  /** An artifact that was made live for a while goes back this long after its last page closed and its last change (`OPEN_ARTIFACTS_LIVE_IDLE_MS`). */
  liveIdle: number;
  /** How often the clock is looked at for `sharing.syncEvery` and {@link liveIdle}, and what a minute of it is. */
  tick: number;
  minute: number;
  /** How long an older site's events are waited for, and how long it is taken to stay one. */
  eventsIdle: number;
  hello: number;
  /** Between two scans of a folder nothing was heard of (`OPEN_ARTIFACTS_LINK_RESCAN_MS`). */
  rescan: number;
}

const envMs = (name: string, fallback: number): number => {
  const value = Number(process.env[name]);
  return process.env[name] && Number.isFinite(value) && value >= 0 ? value : fallback;
};

const MINUTE = 60_000;
export const replicaTimes = (): ReplicaTimes => ({
  quiet: envMs('OPEN_ARTIFACTS_SYNC_QUIET_MS', 2 * MINUTE),
  turn: 2_000,
  closed: 5_000,
  start: 10_000,
  opened: 15_000,
  share: 2_000,
  retry: [30_000, MINUTE, 2 * MINUTE, 5 * MINUTE, 15 * MINUTE, 30 * MINUTE],
  half: 10_000,
  halfLong: MINUTE,
  liveIdle: envMs('OPEN_ARTIFACTS_LIVE_IDLE_MS', 30 * MINUTE),
  tick: 20_000,
  minute: MINUTE,
  eventsIdle: 1_500,
  hello: 10 * MINUTE,
  rescan: envMs('OPEN_ARTIFACTS_LINK_RESCAN_MS', 30_000),
});

export interface ReplicaOptions {
  hub: LinkHub;
  store: ArtifactStore;
  inbox: Pick<Inbox, 'append' | 'peek' | 'takeWhere'>;
  settings: () => OpenArtifactsSettings;
  merge: MergeFiles;
  /** Joins and writes the files of a doc or a workbook, on the artifact's type server. */
  stores: StoreActions;
  /** The artifact's type here, `null` when it is not installed. */
  typeOf: (record: ArtifactRecord) => TypeInfo | null;
  /**
   * Runs one of the history's reserved actions (`HISTORY_ACTIONS.start`, `HISTORY_ACTIONS.record`) on the artifact's
   * type server, so what a sync brings can be undone. A type that keeps no history throws `unknown_action` or
   * `unsupported`.
   */
  history?: (record: ArtifactRecord, action: string, args: Record<string, unknown>) => Promise<unknown>;
  /** What {@link ReplicaService.pull} needs of the daemon: its types, and where a new artifact goes. */
  pull?: Pick<PullOptions, 'types' | 'place' | 'workspace'>;
  /** What the person calls the site; default: its host name. */
  siteName?: (remote: string) => string | null;
  log: (line: string) => void;
  kept?: ReplicaStore;
  times?: Partial<ReplicaTimes>;
  /** `false`: no file events of the system, only the looks ({@link ReplicaTimes.rescan}). */
  watch?: boolean;
  /** Called between two steps of a sync, with the step's name (tests stop the daemon there). */
  step?: (name: string) => void | Promise<void>;
}

/** Catch-ups after a watch starts, ms: the system arms it in the background, and says nothing of a write until then. */
const ARM_MS = [300, 1_500];
const DEBOUNCE_MS = 200;
/** Syncs nobody waits for. */
const BY_ITSELF: ReadonlySet<SyncReason> = new Set(['opened', 'turn', 'closed', 'quiet', 'timer', 'restart']);
/** Syncs at once. */
const SLOTS = 4;
/** Between two words on the same copy's status, ms. */
const STATUS_MS = 250;
/** Between two saves of when a person last changed the same path, ms. */
const PEOPLE_SAVE_MS = 60_000;

type Timer = ReturnType<typeof setTimeout>;

/** One local copy, in memory. */
interface Copy extends SyncedCopy {
  watcher: FSWatcher | null;
  arming: Timer[];
  rescan: Timer | undefined;
  debounce: Timer | undefined;
  /** What differs from the last sync, and the folder it was read from: another one starts the quiet time over. */
  changed: string[];
  seen: string | null;
  /** The title and capabilities it was compared with. */
  about: string;
  /** The next sync by itself: once it is quiet, at a moment that is not moved by changes, or after a failure. */
  quiet: Timer | undefined;
  soon: { timer: Timer; due: number } | undefined;
  retry: Timer | undefined;
  attempt: number;
  /** The site takes nothing of it until something changes ({@link NotTaken}). */
  notTaken: boolean;
  /** Since when a file here is half written ({@link HalfWritten}): what waits is this computer's to mend. */
  halfSince: number | null;
  running: Promise<SyncDone> | null;
  queued: Promise<SyncDone> | null;
  error: { code: RemoteErrorCode; message: string } | null;
  lastSyncAt: string | null;
  /** The site's answer its last sync went by: one that somebody asks for after it does not take the same again. */
  went: Promise<Asked> | undefined;
}

const message = (error: unknown): string => (error as Error)?.message ?? String(error);
/** The conflicts with no answer yet. */
function unanswered(copy: SyncedCopy): KeptConflict[] {
  const answered = new Set(copy.state.answers.map((answer) => answer.path));
  return copy.state.conflicts.filter((conflict) => !answered.has(conflict.path));
}
const mendFirst = (code: RemoteErrorCode): string => (code === 'unreachable' ? 'Try again once the site is reachable.' : code === 'signed_out' ? 'Sign in to the site again, then try again.' : 'Try again once that is mended.');
const aboutOf = (record: ArtifactRecord): string => JSON.stringify([record.title, record.capabilities ?? null]);

export class ReplicaService implements Replicas, LocalCopies {
  private readonly o: ReplicaOptions;
  private readonly hub: LinkHub;
  private readonly store: ArtifactStore;
  private readonly kept: ReplicaStore;
  private readonly times: ReplicaTimes;
  private readonly site: SiteWatch;
  private readonly copies = new Map<string, Copy>();
  private readonly listeners = new Set<(status: ReplicaStatus) => void>();
  private readonly said = new Map<string, { text: string; at: number; timer?: Timer }>();
  /** Artifacts with a page open here, and when the last page of the others closed. */
  private readonly open = new Set<string>();
  private readonly leftAt = new Map<string, number>();
  /** Artifacts changing their mode: they are not synced by anything else meanwhile. */
  private readonly changing = new Map<string, Promise<ReplicaStatus>>();
  /** Artifacts opened while their site had just been asked, by site: {@link askLater}. */
  private readonly later = new Map<string, Set<string>>();
  /** When each site was last asked because of `sharing.syncEvery`. */
  private readonly checkedAt = new Map<string, number>();
  private readonly startedAt = Date.now();
  private ticking: Timer | undefined;
  private slots = SLOTS;
  private readonly waiting: Array<() => void> = [];
  private started = false;
  private closed = false;
  private readonly changedInStore = (record: ArtifactRecord & { removed?: boolean }): void => this.recordChanged(record);

  constructor(options: ReplicaOptions) {
    this.o = options;
    this.hub = options.hub;
    this.store = options.store;
    this.kept = options.kept ?? new ReplicaStore();
    this.times = { ...replicaTimes(), ...options.times };
    this.site = new SiteWatch({
      hub: this.hub,
      store: this.store,
      unsure: (id) => this.look(id, 'unsure'),
      step: async (name) => this.o.step?.(name),
      eventsIdleMs: this.times.eventsIdle,
      helloMs: this.times.hello,
      closed: () => this.closed,
    });
    this.hub.useCopies(this);
  }

  // ---- the copies there are ------------------------------------------------------------------------------------------

  /** Starts watching every copy; what was not sent before goes a little later. The hub calls it when it starts. */
  start(): void {
    if (this.started || this.closed) return;
    this.started = true;
    this.store.on('changed', this.changedInStore);
    const records = this.store.list();
    const here = new Set(records.filter((record) => isLocalCopy(record)).map((record) => record.id));
    // A daemon stopped between taking an artifact off its site, or making it live, and forgetting what was kept of it.
    for (const id of this.kept.ids()) if (!here.has(id)) this.drop(id);
    for (const id of here) {
      this.track(id);
      if (this.waits(this.copies.get(id))) this.syncSoon(id, this.times.start);
    }
    this.ticking = setInterval(() => this.tick(), this.times.tick);
    this.ticking.unref?.();
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.store.off('changed', this.changedInStore);
    clearInterval(this.ticking);
    for (const id of [...this.copies.keys()]) this.untrack(id);
    for (const { timer } of this.said.values()) clearTimeout(timer);
    this.listeners.clear();
    for (const next of this.waiting.splice(0)) next();
  }

  isLocal(record: Pick<ArtifactRecord, 'remote'> | null | undefined): boolean {
    return isLocalCopy(record);
  }

  /** Docs and Sheets need a site that takes them; every other type can be a local copy of any site. By what it last said. */
  refusal(record: ArtifactRecord): LocalRefusal | null {
    if (!record.remote || !hasServerStore(this.o.typeOf(record))) return null;
    return this.hub.offersStores(record.remote.name) ? null : 'site';
  }

  /** {@link refusal}, with the site asked first where it matters and was not a moment ago. */
  async refusalNow(record: ArtifactRecord): Promise<LocalRefusal | null> {
    if (record.remote && hasServerStore(this.o.typeOf(record))) await this.hub.takesStores(record.remote.name, this.times.opened);
    return this.refusal(record);
  }

  /** Every write of a record comes by here: an artifact taken out of the library, put back, or changed by another part. */
  private recordChanged(record: ArtifactRecord & { removed?: boolean }): void {
    if (this.closed) return;
    if (record.removed) {
      this.forget(record.id);
      if (record.remote) this.hub.dropIdleStream(record.remote.name);
    } else if (isLocalCopy(record)) {
      if (!this.copies.has(record.id) && !this.changing.has(record.id)) this.track(record.id);
      else {
        const copy = this.copies.get(record.id);
        // Renamed here, or its page's capabilities changed: no file says so.
        if (copy && copy.about !== aboutOf(record)) this.scanSoon(copy, 50);
        this.say(record.id);
      }
    } else if (record.remote) this.say(record.id);
  }

  track(id: string): void {
    if (this.closed || this.copies.has(id)) return;
    const record = this.store.get(id);
    if (!isLocalCopy(record)) return;
    const copy: Copy = {
      id, state: this.kept.read(id), etags: new FolderEtags(), watcher: null, arming: [], rescan: undefined, debounce: undefined, changed: [], seen: null, about: '',
      quiet: undefined, soon: undefined, retry: undefined, attempt: 0, notTaken: false, halfSince: null, running: null, queued: null, error: null, lastSyncAt: null, went: undefined,
    };
    this.copies.set(id, copy);
    // What a daemon stopped right after a sync left of the one before.
    if (!copy.state.conflicts.length && !unfinished(copy.state)) this.kept.collect(id, keptOf(record!, this.o.typeOf(record!)));
    if (this.o.watch !== false) this.watchFolder(copy, record!.root);
    if (this.times.rescan > 0) {
      copy.rescan = setInterval(() => this.scan(copy), this.times.rescan);
      copy.rescan.unref?.();
    }
    this.scan(copy);
  }

  private watchFolder(copy: Copy, root: string): void {
    const { isCarried } = this.pathsOf(copy.id);
    try {
      copy.watcher = watch(root, { recursive: true, persistent: false }, (_event, name) => {
        const rel = String(name ?? '').split(sep).join('/');
        // `.artifact.json` never travels as a file, but a page's capabilities in it do.
        if (rel && !isCarried(rel) && rel !== ABOUT_PATH) return;
        this.scanSoon(copy, DEBOUNCE_MS);
      });
      copy.watcher.on('error', () => {
        copy.watcher?.close();
        copy.watcher = null;
      });
      copy.arming = ARM_MS.map((ms) => this.after(ms, () => this.scan(copy)));
    } catch (error) {
      this.o.log(`sync: cannot watch ${root}: ${message(error)} (it is looked at from time to time)`);
    }
  }

  private pathsOf(id: string): ReturnType<typeof pathsOf> {
    const record = this.store.get(id);
    return pathsOf(record ? this.o.typeOf(record) : null);
  }

  private untrack(id: string): void {
    const copy = this.copies.get(id);
    if (!copy) return;
    this.copies.delete(id);
    copy.watcher?.close();
    clearInterval(copy.rescan);
    for (const timer of [...copy.arming, copy.debounce]) clearTimeout(timer);
    this.clearTimers(copy);
  }

  forget(id: string): void {
    this.untrack(id);
    this.drop(id);
  }

  private drop(id: string): void {
    try {
      this.kept.remove(id);
    } catch (error) {
      this.o.log(`sync: ${id}: what was kept of its syncs could not be removed: ${message(error)}`);
    }
  }

  private after(ms: number, run: () => void): Timer {
    const timer = setTimeout(() => {
      if (!this.closed) run();
    }, ms);
    timer.unref?.();
    return timer;
  }

  /** The copy's record, while it is one and `copy` is still what watches it. */
  private recordOf(copy: Copy): Published | null {
    const record = this.store.get(copy.id);
    return !this.closed && this.copies.get(copy.id) === copy && isLocalCopy(record) ? (record as Published) : null;
  }

  private save(copy: Copy): void {
    this.kept.write(copy.id, copy.state);
  }

  // ---- what changed here ---------------------------------------------------------------------------------------------

  private scanSoon(copy: Copy, ms: number): void {
    clearTimeout(copy.debounce);
    copy.debounce = this.after(ms, () => this.scan(copy));
  }

  wrote(id: string): void {
    const copy = this.copies.get(id);
    if (copy) this.scanSoon(copy, 50);
  }

  edited(id: string, paths: readonly string[]): void {
    const copy = this.copies.get(id);
    if (!copy) return;
    const now = Date.now();
    const { isCarried } = this.pathsOf(id);
    let news = false;
    for (const path of paths) {
      if (typeof path !== 'string' || !isCarried(path)) continue;
      const last = Date.parse(copy.state.people[path] ?? '');
      copy.state.people[path] = new Date(now).toISOString();
      news ||= !(now - last < PEOPLE_SAVE_MS);
    }
    // Saved for the sync after a restart: at worst a person's change then goes as the agent's.
    if (news && !copy.running) this.save(copy);
    this.scanSoon(copy, DEBOUNCE_MS);
  }

  /** Compares the folder with the last sync, on this computer alone, and starts the quiet time over when it changed. */
  private scan(copy: Copy): void {
    const record = this.recordOf(copy);
    if (!record || copy.running) return;
    let local: Map<string, string>;
    try {
      local = carriedIn(copy.etags, record.root, this.pathsOf(copy.id));
    } catch {
      return this.scanSoon(copy, 1_000);
    }
    copy.about = aboutOf(record);
    copy.changed = changedHere(record, this.o.typeOf(record), copy.state, local);
    const seen = etagOf(Buffer.from(JSON.stringify([[...local].sort(([a], [b]) => (a < b ? -1 : 1)), copy.changed.includes(ABOUT_PATH) ? [record.title, record.capabilities] : null])));
    const moved = copy.seen !== null && copy.seen !== seen;
    copy.seen = seen;
    if (moved && (copy.halfSince !== null || copy.notTaken)) {
      clearTimeout(copy.retry);
      copy.retry = undefined;
      copy.attempt = 0;
    }
    if (!copy.changed.length) {
      clearTimeout(copy.quiet);
      copy.quiet = undefined;
    } else if (moved || !(copy.quiet || copy.soon || copy.retry)) this.syncWhenQuiet(copy);
    this.say(copy.id);
  }

  // ---- when it syncs by itself ---------------------------------------------------------------------------------------

  private auto(): boolean {
    return sharingOf(this.o.settings()).sync !== 'manual';
  }

  /** Whether a conflict of the copy has no answer yet: nothing of it is sent until then. */
  private asks(copy: Copy): boolean {
    return unanswered(copy).length > 0;
  }

  /** Whether something of the copy is still to be sent, or a sync of it was cut off. */
  private waits(copy: Copy | undefined): boolean {
    return !!copy && (copy.changed.length > 0 || copy.state.conflicts.length > 0 || unfinished(copy.state));
  }

  private clearTimers(copy: Copy): void {
    clearTimeout(copy.quiet);
    clearTimeout(copy.soon?.timer);
    clearTimeout(copy.retry);
    copy.quiet = copy.retry = undefined;
    copy.soon = undefined;
  }

  private syncWhenQuiet(copy: Copy): void {
    clearTimeout(copy.quiet);
    copy.quiet = this.after(this.times.quiet, () => {
      copy.quiet = undefined;
      this.syncByItself(copy, 'quiet');
    });
  }

  /** Syncs in `ms`, or sooner when that is planned already. */
  private syncSoon(id: string, ms: number, reason: SyncReason = 'restart'): void {
    const copy = this.copies.get(id);
    const due = Date.now() + ms;
    if (!copy || (copy.soon && copy.soon.due <= due)) return;
    clearTimeout(copy.soon?.timer);
    copy.soon = {
      due,
      timer: this.after(ms, () => {
        copy.soon = undefined;
        this.syncByItself(copy, reason);
      }),
    };
  }

  /** A sync nobody asked for: only when there is something to send, no answer is waited for, and no later try is planned. */
  private syncByItself(copy: Copy, reason: SyncReason): void {
    if (!this.recordOf(copy) || !this.auto() || this.asks(copy) || this.changing.has(copy.id)) return;
    if (!copy.running) this.scan(copy);
    if (copy.retry && reason !== 'timer') return;
    if (this.waits(copy)) this.syncInBackground(copy.id, reason);
  }

  private syncInBackground(id: string, reason: SyncReason): void {
    this.sync(id, { reason }).catch((error: unknown) => {
      if (!this.closed) this.o.log(`sync: ${id}: ${message(error)}`);
    });
  }

  opened(id: string): void {
    const record = this.store.get(id);
    if (!isLocalCopy(record) || !this.auto() || this.changing.has(id)) return;
    if (!this.signedInTo(record as Published)) return;
    const { name } = record!.remote!;
    const wait = this.site.freshFor(name, this.times.opened);
    if (wait > 0) this.askLater(name, wait, id);
    void this.askForNews(name, this.times.opened, [id]);
  }

  /** What the site says of a moment ago may be old already: it is asked once more when it may be, for all that were opened meanwhile. */
  private askLater(name: string, ms: number, id: string): void {
    const planned = this.later.get(name);
    if (planned) return void planned.add(id);
    const ids = new Set([id]);
    this.later.set(name, ids);
    this.after(ms, () => {
      this.later.delete(name);
      if (this.auto() && this.hub.remotes.get(name)?.refreshToken) void this.askForNews(name, this.times.share, [...ids]);
    });
  }

  /** Asks the site what is new and syncs those of `ids` that have something, there or here. */
  private async askForNews(name: string, shareMs: number, ids: readonly string[]): Promise<void> {
    const known = this.site.askedWithin(name, shareMs);
    try {
      const { numbers } = await this.site.ask(name, shareMs);
      if (this.closed) return;
      if (!known) {
        this.siteAnswers(name);
        void this.hub.reportHeld(name);
      }
      for (const id of ids) {
        const copy = this.copies.get(id);
        const record = copy && this.recordOf(copy);
        if (!copy || !record || this.asks(copy)) continue;
        if (!copy.running) this.scan(copy);
        // An older site says nothing of what changed: a copy that was compared with it a moment ago is not again.
        const unsure = !numbers && !(Date.now() - Date.parse(copy.lastSyncAt ?? '') < shareMs);
        if (unsure || this.incoming(copy, record) || copy.state.look || this.waits(copy)) this.syncInBackground(id, 'opened');
      }
    } catch (error) {
      if (!this.closed && !known) this.o.log(`sync: ${name} did not say what is new: ${message(error)}`);
    }
  }

  turnEnded(id: string): void {
    const copy = this.copies.get(id);
    if (copy && this.auto()) this.syncSoon(id, this.times.turn, 'turn');
  }

  pages(id: string, open: boolean): void {
    if (open) {
      this.open.add(id);
      return;
    }
    this.open.delete(id);
    this.leftAt.set(id, Date.now());
    const copy = this.copies.get(id);
    if (copy && this.auto()) this.syncSoon(id, this.times.closed, 'closed');
  }

  /** The clock: `sharing.syncEvery`, artifacts that are live only for a while, and copies a change of the settings woke. */
  private tick(): void {
    const auto = this.auto();
    const every = sharingOf(this.o.settings()).syncEvery * this.times.minute;
    const now = Date.now();
    const sites = new Map<string, string[]>();
    for (const copy of this.copies.values()) {
      const record = this.recordOf(copy);
      if (!record) continue;
      if (auto && copy.changed.length && !this.asks(copy) && !copy.running && !copy.quiet && !copy.soon && !copy.retry && this.signedInTo(record)) this.syncWhenQuiet(copy);
      sites.set(record.remote.name, [...(sites.get(record.remote.name) ?? []), copy.id]);
    }
    if (auto && every > 0) {
      for (const [name, ids] of sites) {
        const last = this.checkedAt.get(name) ?? this.startedAt;
        if (now - last < every || !this.hub.remotes.get(name)?.refreshToken) continue;
        this.checkedAt.set(name, now);
        void this.askForNews(name, this.times.share, ids);
      }
    }
    for (const record of this.store.list()) {
      const { remote } = record;
      if (!remote?.returnsToLocal || isLocalCopy(record) || this.open.has(record.id) || this.changing.has(record.id)) continue;
      const last = Math.max(this.startedAt, this.leftAt.get(record.id) ?? 0, ...[remote.syncedAt, record.updatedAt, record.lastUserEditAt].map((at) => Date.parse(at ?? '') || 0));
      if (now - last < this.times.liveIdle) continue;
      // Tried again after as long, when its site is away.
      this.leftAt.set(record.id, now);
      this.setMode(record.id, 'local').catch((error: unknown) => this.o.log(`sync: ${record.id} stays live for now: ${message(error)}`));
    }
  }

  signedIn(name: string): void {
    this.site.forget(name);
    this.siteAnswers(name);
    for (const copy of this.copies.values()) if (this.store.get(copy.id)?.remote?.name === name) this.say(copy.id);
  }

  /** The site can be reached: the copies that waited for it go now. */
  private siteAnswers(name: string): void {
    for (const copy of this.copies.values()) {
      if (copy.running || (copy.error?.code !== 'unreachable' && copy.error?.code !== 'signed_out')) continue;
      if (this.store.get(copy.id)?.remote?.name !== name) continue;
      clearTimeout(copy.retry);
      copy.retry = undefined;
      copy.attempt = 0;
      this.syncSoon(copy.id, 0, 'timer');
    }
  }

  private signedInTo(record: Published): boolean {
    return !!this.hub.remotes.get(record.remote.name)?.refreshToken;
  }

  busy(): boolean {
    if (this.changing.size) return true;
    for (const copy of this.copies.values()) {
      if (copy.running) return true;
      if (!copy.changed.length || this.asks(copy) || !this.auto()) continue;
      const record = this.recordOf(copy);
      if (record && this.signedInTo(record)) return true;
    }
    return false;
  }

  // ---- a sync --------------------------------------------------------------------------------------------------------

  async sync(id: string, options: { reason?: SyncReason; answers?: ConflictAnswer[] } = {}): Promise<ReplicaSyncResult> {
    const record = this.published(id);
    const answers = options.answers ?? [];
    if (!isLocalCopy(record)) {
      if (answers.length) throw new OpenArtifactsError('invalid_argument', `${artifactUrl(id)} has no conflicts: it is edited on its site.`);
      await this.hub.syncNow(id);
      return { status: this.requireStatus(id), sent: [], received: [], merged: [], delivered: 0 };
    }
    this.track(id);
    const copy = this.copies.get(id);
    if (!copy) throw new OpenArtifactsError('error', 'The daemon is stopping.');
    if (answers.length) {
      // Checked at once, and again when it is their turn: a sync under way may settle or change the conflicts.
      this.answersTo(copy, answers);
      while (copy.running) await copy.running.catch(() => undefined);
      const given = this.answersTo(copy, answers);
      copy.state.answers = [...copy.state.answers.filter((answer) => !given.has(answer.path)), ...given.values()];
      this.save(copy);
    }
    let done: SyncDone;
    if (!copy.running) done = await this.run(copy, options.reason);
    else {
      // It has read the folder already: what is new since goes with one more, for everyone who asks meanwhile.
      copy.queued ??= copy.running.then(() => {
        copy.queued = null;
        return copy.running ?? this.run(copy, options.reason);
      });
      done = await copy.queued;
    }
    return {
      status: this.requireStatus(id),
      sent: [...done.sent].sort(),
      received: [...done.received].sort(),
      merged: [...done.merged].sort(),
      delivered: done.delivered,
    };
  }

  /** The answer to each conflict the given ones name, by its path: where two name the same one, the more exact counts. */
  private answersTo(copy: Copy, answers: readonly ConflictAnswer[]): Map<string, KeptAnswer> {
    const named = answers.map(({ path, use }) => {
      const left = conflictsAt(path, unanswered(copy));
      return { path, use, ...(left.of.length ? left : conflictsAt(path, copy.state.conflicts)) };
    });
    const given = new Map<string, KeptAnswer>();
    for (const { path, use, of } of named.sort((a, b) => a.reach - b.reach)) {
      if (!of.length) throw new OpenArtifactsError('invalid_argument', `${JSON.stringify(path)} is no conflict of ${artifactUrl(copy.id)}.`, { fix: 'The conflicts and the answers each takes are in the artifact\'s sync status.' });
      const takes = of.filter((conflict) => conflict.offers.includes(use));
      if (!takes.length) throw new OpenArtifactsError('invalid_argument', `${path}: use is ${[...new Set(of.flatMap((conflict) => conflict.offers))].join(', ')}.`);
      for (const { path: one, etags } of takes) if (!given.has(one)) given.set(one, { path: one, use, local: etags.local, site: etags.site });
    }
    return given;
  }

  version(id: string, path: string, side: ReplicaSide): ReplicaVersionText | null {
    const copy = this.copies.get(id);
    const record = this.store.get(id);
    const shown = copy && shownConflicts(unanswered(copy)).find((one) => one.conflict.path === path);
    const file = shown?.conflict.files[side];
    if (!record || !shown || !file) return null;
    return readVersion(this.store.authorizedRoot(record), file, partOf(shown.of[0]!.path) === null ? undefined : (bytes) => wordsIn(shown, side, bytes));
  }

  /** One sync, never two of a copy at once. It ends well also when the sync does not: how it ended is the status. */
  private run(copy: Copy, reason?: SyncReason): Promise<SyncDone> {
    const done: SyncDone = { sent: new Set(), received: new Set(), merged: new Set(), delivered: 0 };
    copy.running = (async () => {
      this.clearTimers(copy);
      this.say(copy.id);
      await this.slot();
      try {
        const name = this.store.get(copy.id)?.remote?.name;
        if (name && !this.hub.remotes.get(name)?.refreshToken) throw new OpenArtifactsError('unauthorized', `not signed in to ${name}`, { status: 401 });
        await syncCopy(copy, this.syncOptions(copy, reason), done);
        copy.error = null;
        copy.attempt = 0;
        copy.notTaken = false;
        copy.halfSince = null;
        copy.lastSyncAt = new Date().toISOString();
        if (name) this.siteAnswers(name);
      } catch (error) {
        if (error instanceof SyncStopped || this.closed) return done;
        if (error instanceof HalfWritten) {
          if (copy.halfSince === null) copy.error = null;
          copy.halfSince ??= Date.now();
          // Whoever waits for this sync hears of it at once.
          if (BY_ITSELF.has(reason ?? 'asked') && Date.now() - copy.halfSince < this.times.halfLong) return done;
        } else copy.halfSince = null;
        copy.error = { code: remoteErrorCode(error), message: message(error) };
        copy.notTaken = error instanceof NotTaken;
        this.o.log(`sync: ${copy.id} failed: ${copy.error.message}`);
      } finally {
        this.freeSlot();
      }
      return done;
    })().finally(() => {
      copy.running = null;
      if (this.closed || this.copies.get(copy.id) !== copy) return;
      this.scan(copy);
      if (copy.error || copy.halfSince !== null) this.tryAgain(copy);
    });
    return copy.running;
  }

  private tryAgain(copy: Copy): void {
    clearTimeout(copy.quiet);
    copy.quiet = undefined;
    // Signing in again tries it; so does whoever asks.
    if (copy.error?.code === 'signed_out' || this.asks(copy) || !this.waits(copy)) return;
    const { retry } = this.times;
    if (copy.notTaken) copy.attempt = retry.length - 1;
    const wait = copy.error ? (retry[Math.min(copy.attempt++, retry.length - 1)] ?? 30 * MINUTE) : this.times.half;
    copy.retry = this.after(wait, () => {
      copy.retry = undefined;
      this.syncByItself(copy, 'timer');
    });
  }

  private syncOptions(copy: Copy, reason: SyncReason = 'asked'): Parameters<typeof syncCopy>[1] {
    const known = BY_ITSELF.has(reason) ? undefined : copy.went;
    return {
      hub: this.hub,
      store: this.store,
      kept: this.kept,
      merge: this.o.merge,
      stores: this.o.stores,
      typeOf: this.o.typeOf,
      // One for an artifact that was opened takes the answer that said it has something new.
      ask: (name) => {
        if (known && this.site.lastAsked(name) === known) this.site.forget(name);
        return (copy.went = this.site.ask(name, reason === 'opened' ? this.times.opened : this.times.share));
      },
      keepVersion: (record, paths, whose) => this.keepVersion(record, paths, whose),
      conflicted: (record, copy) => this.tellConflicts(record, copy),
      settled: (record) => void this.o.inbox.takeWhere(this.sessionOf(record), (item) => item.artifactId === record.id && isConflictNote(item.text ?? '', record.id)),
      step: async (name) => this.o.step?.(name),
      closed: () => this.closed,
      siteName: (remote) => this.nameOf(remote),
      log: this.o.log,
    };
  }

  /** A version of `paths` as they are in the folder, in the artifact's own history: before, and after, the site's go in. */
  private async keepVersion(record: ArtifactRecord, paths: string[], whose: 'here' | 'site'): Promise<void> {
    const { history } = this.o;
    if (!history) return;
    try {
      if (whose === 'here') await history(record, HISTORY_ACTIONS.start, {});
      await history(record, HISTORY_ACTIONS.record, { paths, author: whose === 'here' ? { id: 'agent', name: 'Agent' } : { id: 'site', name: this.nameOf(record.remote!) } });
    } catch (error) {
      const { code } = error as OpenArtifactsError;
      if (code !== 'unknown_action' && code !== 'unsupported') this.o.log(`sync: ${record.id}: no version was kept ${whose === 'here' ? 'before' : 'of'} the site's changes: ${message(error)}`);
    }
  }

  private nameOf(remote: ArtifactRemote): string {
    return this.o.siteName?.(remote.name) || hostName(remote.host);
  }

  private async slot(): Promise<void> {
    if (this.slots > 0) this.slots--;
    else await new Promise<void>((next) => this.waiting.push(next));
  }

  private freeSlot(): void {
    const next = this.waiting.shift();
    if (next) next();
    else this.slots++;
  }

  private sessionOf(record: ArtifactRecord): string {
    return (record.owner && sessionKeyOf(record.owner)) || UNOWNED_KEY;
  }

  /** Tells the artifact's session of the conflicts it was not told of. */
  private tellConflicts(record: ArtifactRecord, copy: SyncedCopy): void {
    const told = new Set(copy.state.told);
    const fresh = copy.state.conflicts.filter((conflict) => !told.has(conflict.path));
    if (!fresh.length) return;
    const text = conflictNote(record, record.remote?.host ?? 'its site', shownConflicts(fresh).map((shown) => shown.conflict));
    const key = this.sessionOf(record);
    // Told already, by a daemon that was stopped before it could note that.
    if (!this.o.inbox.peek(key).some((item) => item.text === text)) this.o.inbox.append(key, { kind: 'link', artifact: artifactUrl(record.id), artifactId: record.id, text });
    copy.state.told = copy.state.conflicts.map((conflict) => conflict.path);
    this.kept.write(copy.id, copy.state);
  }

  async syncNow(id: string): Promise<void> {
    if (isLocalCopy(this.store.get(id))) await this.sync(id).catch((error: unknown) => this.o.log(`sync: ${id}: ${message(error)}`));
  }

  async bringHome(record: ArtifactRecord): Promise<void> {
    const { status } = await this.sync(record.id);
    if (status.conflicts.length) {
      throw new OpenArtifactsError('conflict', `Both sides changed ${conflictNames(status.conflicts)}: choose which to keep first.`, { status: 409, fix: `open-artifacts sync ${record.id} lists the conflicts and takes the answers.` });
    }
    if (status.error) throw new OpenArtifactsError('connect_failed', `Could not bring the site's version home first: ${status.error.message}`, { fix: mendFirst(status.error.code) });
  }

  // ---- what its site says --------------------------------------------------------------------------------------------

  private look(id: string, look: NonNullable<CopyState['look']>): void {
    const copy = this.copies.get(id);
    const state = copy?.state ?? this.kept.read(id);
    if (state.look === look || state.look === 'news') return;
    state.look = look;
    this.kept.write(id, state);
    this.say(id);
  }

  heard(record: ArtifactRecord, news: SiteNews): void {
    this.track(record.id);
    const copy = this.copies.get(record.id);
    if (!copy) return;
    const paths = news.paths ?? [];
    const agents = new Set(copy.state.agents);
    for (const path of paths) {
      if (news.byAgent) agents.add(path);
      else agents.delete(path);
    }
    copy.state.agents = [...agents].slice(-500);
    if (news.capabilities) copy.state.siteCapabilities = news.capabilities;
    // During a sync its change number says it, or the manifest that is read next.
    if (news.streamed) copy.state.look = 'news';
    this.save(copy);
    this.say(copy.id);
  }

  /**
   * The agent is about to hear of comments: what they name has to be here. The pictures come at once, and the comments
   * by a sync, as the agent answers them in the folder's own. The site is read for them whatever its change number says:
   * a site may number what its pages wrote a moment after it sends the message. A message of the open stream waits for
   * that sync; one that came because a sync asked for it does not, as that may be the very sync that brings them.
   */
  async beforeWake(record: ArtifactRecord, wake: { threads: readonly WakeThread[]; requests: readonly WakeRequestItem[] }, streamed: boolean): Promise<void> {
    this.look(record.id, 'news');
    const copy = this.copies.get(record.id);
    if (this.auto() && streamed) await this.syncNow(record.id);
    else if (this.auto() && copy && !copy.running && !this.asks(copy) && !this.changing.has(copy.id)) this.syncInBackground(copy.id, 'opened');
    const threads = [...wake.threads, ...wake.requests.map((request) => request.comment).filter((thread): thread is WakeThread => !!thread && typeof thread === 'object')];
    const pictures = new Set<string>();
    for (const thread of threads) {
      for (const one of Array.isArray(thread.messages) ? thread.messages : []) {
        const picture = (one as { annotation?: { picture?: unknown } } | null)?.annotation?.picture;
        if (typeof picture === 'string' && picture.startsWith(`${ANNOTATION_DIR}/`) && linkSynced(picture)) pictures.add(picture);
      }
    }
    for (const path of pictures) await this.bring(record.id, path).catch((error: unknown) => this.o.log(`sync: ${record.id}: ${path} did not come: ${message(error)}`));
  }

  /** Brings one file of the site here that is not here: both sides have it from then on. */
  private async bring(id: string, path: string): Promise<void> {
    const before = this.store.get(id);
    if (!isLocalCopy(before) || etagNow(before!.root, path) !== null) return;
    const got = await this.hub.client(before!.remote!.name).readFile(id, path);
    const record = this.store.get(id);
    if (!got || this.closed || !isLocalCopy(record) || etagNow(record!.root, path) !== null) return;
    const etag = this.kept.put(id, got.bytes);
    whenFree(() => writeFileAtomic(inside(record!.root, path), got.bytes));
    this.store.update(id, { remote: { ...record!.remote!, base: { ...record!.remote!.base, [path]: etag } }, updatedAt: record!.updatedAt });
  }

  // ---- how a copy stands ---------------------------------------------------------------------------------------------

  private published(id: string): Published {
    const record = this.store.get(id);
    if (!record?.remote) throw new OpenArtifactsError('not_found', record ? `${artifactUrl(id)} is not published to a site.` : `No artifact ${JSON.stringify(id)}.`, { status: 404 });
    return record as Published;
  }

  private requireStatus(id: string): ReplicaStatus {
    const status = this.status(id);
    if (!status) throw new OpenArtifactsError('not_found', `${artifactUrl(id)} is not published to a site any more: its folder is as it was.`, { status: 404 });
    return status;
  }

  private incoming(copy: Copy, { remote }: Published): boolean {
    return copy.state.look === 'news' || !!copy.state.siteCapabilities || (remote.change !== undefined && (remote.seen ?? 0) > remote.change);
  }

  standing(id: string): { lastSyncAt: string | null; pending: string[]; lastError: string | null; code: RemoteErrorCode | null } {
    const copy = this.copies.get(id);
    return { lastSyncAt: copy?.lastSyncAt ?? null, pending: copy ? [...copy.changed] : [], lastError: copy?.error?.message ?? null, code: copy?.error?.code ?? null };
  }

  status(id: string): ReplicaStatus | null {
    const record = this.store.get(id) as Published | null;
    if (!record?.remote) return null;
    const { remote } = record;
    const copy = isLocalCopy(record) ? this.copies.get(id) : undefined;
    const live = isLocalCopy(record) ? null : this.hub.artifactStatus(id);
    const error = copy ? copy.error : live?.lastError ? { code: live.code ?? ('error' as const), message: live.lastError } : null;
    // An answer that could not be used yet, its site being away, is not asked for again.
    const conflicts = copy ? unanswered(copy) : [];
    const changes = copy ? copy.changed.length : (live?.pending.length ?? 0);
    const incoming = !!copy && this.incoming(copy, record);
    const signedOut = !this.signedInTo(record) || error?.code === 'signed_out';
    const state: ReplicaState = copy?.running || this.changing.has(id) ? 'syncing'
      : conflicts.length ? 'conflict'
      : signedOut ? 'signed_out'
      : error ? (error.code === 'unreachable' ? 'offline' : 'failed')
      : changes ? 'changed'
      : incoming ? 'behind'
      : 'synced';
    return {
      id,
      site: remote.name,
      siteName: this.nameOf(remote),
      url: remote.url,
      mode: remote.mode ?? 'live',
      localRefusal: isLocalCopy(record) ? null : this.refusal(record),
      ...(remote.returnsToLocal && !isLocalCopy(record) ? { returnsToLocal: true } : {}),
      state,
      changes,
      incoming,
      syncedAt: remote.syncedAt,
      conflicts: shownConflicts(conflicts).map((shown) => shown.conflict),
      error,
      policy: this.auto() ? 'auto' : 'manual',
    };
  }

  onStatus(listener: (status: ReplicaStatus) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Says the copy's status to whoever listens, when it is another one than was said last. */
  private say(id: string): void {
    if (this.closed || !this.listeners.size) return;
    let said = this.said.get(id);
    if (!said) this.said.set(id, (said = { text: '', at: 0 }));
    if (said.timer) return;
    const last = said;
    last.timer = this.after(Math.max(0, last.at + STATUS_MS - Date.now()), () => {
      last.timer = undefined;
      const status = this.status(id);
      if (!status) return void this.said.delete(id);
      const text = JSON.stringify(status);
      if (text === last.text) return;
      last.text = text;
      last.at = Date.now();
      for (const listener of this.listeners) listener(status);
    });
  }

  // ---- published, live, local, taken from a site ---------------------------------------------------------------------

  async seed(record: ArtifactRecord, remote: ArtifactRemote, title: string, zip: Uint8Array): Promise<void> {
    this.kept.remove(record.id);
    const keeps = this.keepsContent(record);
    const wanted = new Map(Object.entries(remote.base).filter(([path]) => keeps(path)));
    const files = readZip(zip, Number.MAX_SAFE_INTEGER);
    for (const [name, read] of files) {
      const path = name.split('/').slice(1).join('/');
      const etag = wanted.get(path);
      if (!etag) continue;
      const bytes = read();
      if (etagOf(bytes) !== etag) continue;
      this.kept.put(record.id, bytes, etag);
      wanted.delete(path);
    }
    // What the site changed as it took it.
    for (const [path, etag] of wanted) await this.keepFromSite(record.id, remote.name, path, etag);
    this.kept.write(record.id, { ...newCopyState(), title, look: 'unsure' });
  }

  /** The paths whose contents a sync joins, and needs the last ones of. */
  private keepsContent(record: ArtifactRecord): (path: string) => boolean {
    const { isCarried, isTheirs } = pathsOf(this.o.typeOf(record));
    return (path) => isCarried(path) && !path.startsWith('_blobs/') && !isTheirs(path);
  }

  private async keepFromSite(id: string, name: string, path: string, etag: string): Promise<boolean> {
    const got = await this.hub.client(name).readFile(id, path);
    if (!got || etagOf(got.bytes) !== etag) return false;
    this.kept.put(id, got.bytes, etag);
    return true;
  }

  async setMode(id: string, mode: ReplicaMode, options: { returnsToLocal?: boolean } = {}): Promise<ReplicaStatus> {
    if (mode !== 'live' && mode !== 'local') throw new OpenArtifactsError('invalid_argument', 'mode is live or local.');
    for (let other = this.changing.get(id); other; other = this.changing.get(id)) await other.catch(() => undefined);
    const record = this.published(id);
    if (isLocalCopy(record) === (mode === 'local')) {
      if (mode === 'live' && !!record.remote.returnsToLocal !== !!options.returnsToLocal && options.returnsToLocal !== undefined) {
        const { returnsToLocal: _was, ...remote } = record.remote;
        this.store.update(id, { remote: { ...remote, ...(options.returnsToLocal ? { returnsToLocal: true } : {}) }, updatedAt: record.updatedAt });
      }
      return this.requireStatus(id);
    }
    const change = mode === 'live' ? this.toLive(record, options.returnsToLocal === true) : this.toLocal(record);
    this.changing.set(id, change);
    this.say(id);
    try {
      await change;
    } finally {
      this.changing.delete(id);
      this.say(id);
    }
    return this.requireStatus(id);
  }

  private async toLive(record: Published, returnsToLocal: boolean): Promise<ReplicaStatus> {
    const { id } = record;
    const { status } = await this.sync(id, { reason: 'mode' });
    if (status.conflicts.length) throw new OpenArtifactsError('conflict', `Both sides changed ${conflictNames(status.conflicts)}: choose which to keep first.`, { status: 409, fix: `open-artifacts sync ${id} lists the conflicts and takes the answers.` });
    if (status.error) throw new OpenArtifactsError(status.error.code === 'signed_out' ? 'unauthorized' : 'connect_failed', `It could not sync, so it stays a local copy: ${status.error.message}`, { fix: mendFirst(status.error.code) });
    const fresh = this.published(id);
    const { change: _change, seen: _seen, returnsToLocal: _returns, ...remote } = fresh.remote;
    // The record first: what is kept of a copy that is none any more is removed at the next start.
    this.untrack(id);
    this.store.update(id, { remote: { ...remote, mode: 'live', ...(returnsToLocal ? { returnsToLocal: true } : {}) }, updatedAt: fresh.updatedAt });
    this.drop(id);
    this.leftAt.set(id, Date.now());
    this.hub.track(id);
    this.hub.connect(remote.name);
    this.hub.agentsChanged();
    this.o.log(`sync: ${id} is live on ${remote.name}`);
    return this.requireStatus(id);
  }

  private async toLocal(record: Published): Promise<ReplicaStatus> {
    const { id } = record;
    const { name } = record.remote;
    const failed = (why: string): OpenArtifactsError => new OpenArtifactsError('connect_failed', `The site's version could not be brought here, so it stays live: ${why}`, { fix: 'Try again once the site is reachable.' });
    const refusal = await this.refusalNow(record).catch((error: unknown) => {
      throw failed(message(error));
    });
    if (refusal) throw new OpenArtifactsError('unsupported', `${artifactUrl(id)} stays live: ${this.nameOf(record.remote)} needs an update before Docs and Sheets can be edited on this computer.`, { status: 400 });
    for (let attempt = 0; ; attempt++) {
      await this.hub.syncNow(id);
      const error = this.hub.artifactStatus(id)?.lastError;
      if (error) throw failed(error);
      if (await this.keepBase(this.published(id))) break;
      if (attempt >= 2) throw failed('it kept changing.');
    }
    const fresh = this.published(id);
    const { returnsToLocal: _returns, change: _change, seen: _seen, ...remote } = fresh.remote;
    this.hub.untrack(id);
    this.store.update(id, { remote: { ...remote, mode: 'local' }, updatedAt: fresh.updatedAt });
    this.track(id);
    this.hub.dropIdleStream(name);
    this.o.log(`sync: ${id} is a local copy of ${remote.url}`);
    void this.hub.sayCopies(name, [id]);
    return this.requireStatus(id);
  }

  /** Keeps the contents a live artifact last synced; false when the site or the folder moved on while they were read. */
  private async keepBase(record: Published): Promise<boolean> {
    const { id, root, remote } = record;
    this.kept.remove(id);
    const keeps = this.keepsContent(record);
    for (const [path, etag] of Object.entries(remote.base)) {
      if (!keeps(path)) continue;
      let bytes: Uint8Array | null = null;
      try {
        bytes = new Uint8Array(await readFile(inside(root, path)));
      } catch {
        /* changed here since: the site has it */
      }
      if (bytes && etagOf(bytes) === etag) this.kept.put(id, bytes, etag);
      else if (!(await this.keepFromSite(id, remote.name, path, etag))) return false;
    }
    const now = this.published(id);
    if (JSON.stringify(now.remote.base) !== JSON.stringify(remote.base)) return false;
    this.kept.write(id, { ...newCopyState(), title: now.title, look: 'unsure' });
    return true;
  }

  pull(link: string): Promise<{ id: string; created: boolean }> {
    if (!this.o.pull) return Promise.reject(new OpenArtifactsError('unsupported', 'This daemon takes no artifacts from a site.'));
    return pullArtifact(link, { ...this.o.pull, hub: this.hub, store: this.store, kept: this.kept, isLocal: async (record) => (await this.refusalNow(record)) === null, pathsOf: (record) => pathsOf(this.o.typeOf(record)), log: this.o.log });
  }
}

function hostName(host: string): string {
  try {
    return new URL(host).host;
  } catch {
    return host;
  }
}
