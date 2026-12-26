/**
 * Gives a room's artifact a new change number (`Catalog.noteChange`) when files of it that travel changed and nothing
 * else says so in the catalog. A linked computer that syncs from time to time finds changes by that number alone: one
 * that leaves none is never seen by it.
 *
 * Every write in the room goes through its file system, which tells of each one as it commits (`fs/watch.ts`). What was
 * written waits here for a number:
 *
 * - A page's edit is reported by the engines (`TypeApiLike.touch`), and that report's number covers all that was
 *   written until then ({@link RoomChanges.reported}).
 * - Files a Link push or an agent wrote get their number from the Worker that asked for it ({@link RoomChanges.pushed}).
 *   Only when it gave none, a number is given here.
 * - The rest (comments, uploads, documents, workbooks, what an action writes) gets one here: a little later, so that the
 *   reports come first, and seldom while the writes go on. Never one per write.
 *
 * That something waits is also kept in the object's storage, written together with the file, and an alarm is set: when
 * the object ends before the number is given, the next instance gives it, at the alarm or when it is asked for something.
 */

import { linkSynced, ownStorePath } from '@openartifactsai/protocol';
import { onCommitted } from './fs/watch.ts';

/** How long after a write its number is given, ms: a page's grouped reports (a second) come first. */
const SETTLE_MS = 1_500;
/** The least time between two numbers given here, ms. */
const REST_MS = 5_000;
/** The longest wait before trying again when the catalog did not answer, ms. */
const LONGEST_RETRY_MS = 60_000;
/** When the alarm goes off after the first write that waits, ms: long after the timer. */
const ALARM_MS = 60_000;
/** The key in the room's own table: something waits for a number. */
const WAITING_KEY = 'change-waits';

export interface RoomChangesOptions {
  /** Gives the artifact a number; with `since` (ISO) only when it got none at or after that time. */
  note(id: string, options?: { since?: string }): Promise<unknown>;
  /** The room's own table. */
  meta: { get(key: string): string | null; set(key: string, value: string | null): void };
  /** The object's alarm, where the platform has one. */
  alarm?: { set(at: number): Promise<unknown>; clear(): Promise<unknown> };
  log(line: string): void;
  settleMs?: number;
  restMs?: number;
}

/** What was written and has no number yet. */
interface Waiting {
  /** The files, by path in the artifact. */
  paths: Set<string>;
  /** What an instance that ended left: which files it was about is not known. */
  left: boolean;
  /** When a caller that gives the number itself last wrote, ms; 0 for never. */
  pushedAt: number;
}

const nothing = (): Waiting => ({ paths: new Set(), left: false, pushedAt: 0 });
const unnumbered = (waiting: Waiting): boolean => waiting.left || waiting.paths.size > 0;

export class RoomChanges {
  readonly #o: RoomChangesOptions;
  #waiting: Waiting;
  /** Whether the storage says that something waits. */
  #kept: boolean;
  #id: string | null = null;
  #timer: ReturnType<typeof setTimeout> | null = null;
  /** Reports under way ({@link reported}): their numbers are not given yet. */
  readonly #reports = new Set<Promise<unknown>>();
  /** When the last number was given here, ms. */
  #last = 0;
  #failures = 0;
  #giving: Promise<void> | null = null;

  constructor(options: RoomChangesOptions) {
    this.#o = options;
    this.#kept = options.meta.get(WAITING_KEY) !== null;
    this.#waiting = { ...nothing(), left: this.#kept };
  }

  /** Listens to the artifact's folder, until the answer is called. */
  watch(id: string, root: string): () => void {
    this.#id = id;
    if (!this.#kept && this.#o.meta.get(WAITING_KEY) !== null) {
      // Left by an instance that ended after this one was made.
      this.#kept = true;
      this.#waiting.left = true;
    }
    if (this.#kept) this.#schedule();
    return onCommitted(root, (paths) => {
      // What a doc or workbook keeps for this copy alone is no news to another.
      const travel = paths.filter((path) => linkSynced(path) && !ownStorePath(path));
      if (travel.length === 0) return;
      for (const path of travel) this.#waiting.paths.add(path);
      this.#wait();
    });
  }

  /** Runs `report`, which gives the artifact a number for all that was written until now. When it fails, that waits again. */
  async reported<T>(report: () => Promise<T>): Promise<T> {
    const covered = this.#take();
    const reporting = report();
    this.#reports.add(reporting);
    try {
      return await reporting;
    } catch (error) {
      this.#putBack(covered);
      throw error;
    } finally {
      this.#reports.delete(reporting);
    }
  }

  /** `paths` were just written for a caller that gives the number itself, once it hears that they are. */
  pushed(paths: readonly string[]): void {
    for (const path of paths) this.#waiting.paths.delete(path);
    this.#waiting.pushedAt = Date.now();
    this.#wait();
  }

  /** All that was written until now has its number after this: the reports under way are waited for, and what waits here gets one. */
  async flush(): Promise<void> {
    while (this.#giving || this.#reports.size > 0) await Promise.allSettled([this.#giving, ...this.#reports]);
    if (unnumbered(this.#waiting)) await this.#give();
  }

  /** The object's alarm: the instance that should have given the number may have ended. */
  async alarm(id: string | null): Promise<void> {
    this.#id ??= id;
    while (this.#giving) await this.#giving;
    if (this.#kept && this.#id) await this.#give();
    if (this.#kept) this.#setAlarm();
  }

  /** Gives no more numbers until {@link watch} is called again. That something waits stays in the storage. */
  stop(): void {
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = null;
    this.#id = null;
  }

  /** The artifact is gone from this object, and its storage with it. */
  drop(): void {
    this.stop();
    this.#waiting = nothing();
    this.#kept = false;
    this.#clearAlarm();
  }

  #take(): Waiting {
    const waiting = this.#waiting;
    this.#waiting = nothing();
    return waiting;
  }

  #putBack(waiting: Waiting): void {
    for (const path of waiting.paths) this.#waiting.paths.add(path);
    this.#waiting.left ||= waiting.left;
    this.#waiting.pushedAt = Math.max(this.#waiting.pushedAt, waiting.pushedAt);
    if (unnumbered(this.#waiting) || this.#waiting.pushedAt > 0) this.#wait();
  }

  /** Something waits. The first time it is written down, in the same turn as the file: the storage keeps both or none. */
  #wait(): void {
    if (!this.#kept) {
      this.#kept = true;
      this.#o.meta.set(WAITING_KEY, '1');
      this.#setAlarm();
    }
    this.#schedule();
  }

  /** Nothing waits any more, and every number is given. */
  #rest(): void {
    if (!this.#kept) return;
    this.#kept = false;
    this.#o.meta.set(WAITING_KEY, null);
    this.#clearAlarm();
  }

  #setAlarm(): void {
    this.#o.alarm?.set(Date.now() + ALARM_MS).catch((error: unknown) => this.#o.log(`setting the alarm of a change failed: ${messageOf(error)}`));
  }

  #clearAlarm(): void {
    this.#o.alarm?.clear().catch((error: unknown) => this.#o.log(`clearing the alarm of a change failed: ${messageOf(error)}`));
  }

  #schedule(): void {
    if (this.#timer || !this.#id) return;
    const settle = this.#o.settleMs ?? SETTLE_MS;
    const after = this.#failures > 0 ? Math.min(LONGEST_RETRY_MS, settle * 2 ** this.#failures) : Math.max(settle, this.#last + (this.#o.restMs ?? REST_MS) - Date.now());
    this.#timer = setTimeout(() => {
      this.#timer = null;
      void this.#give();
    }, after);
  }

  /** Gives what waits its number. Never throws: a failure waits again. */
  #give(): Promise<void> {
    this.#giving ??= this.#giveNow().finally(() => {
      this.#giving = null;
      if (this.#id && (unnumbered(this.#waiting) || this.#waiting.pushedAt > 0 || this.#reports.size > 0)) this.#schedule();
      else if (this.#id) this.#rest();
    });
    return this.#giving;
  }

  async #giveNow(): Promise<void> {
    const id = this.#id;
    const waiting = this.#take();
    if (!id) return;
    try {
      if (unnumbered(waiting)) await this.#o.note(id);
      else if (waiting.pushedAt > 0) await this.#o.note(id, { since: new Date(waiting.pushedAt).toISOString() });
      else return;
      this.#last = Date.now();
      this.#failures = 0;
    } catch (error) {
      this.#failures++;
      if (this.#id === id) this.#putBack(waiting);
      this.#o.log(`giving a change its number failed: ${messageOf(error)}`);
    }
  }
}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));
