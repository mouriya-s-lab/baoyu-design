/**
 * Gives an artifact a new change number (`Catalog.noteChange`) whenever files of it that travel changed and nothing else
 * said so in the catalog. A linked computer that syncs from time to time finds changes by that number alone: one that
 * leaves none is never seen by it.
 *
 * A page's edits, a Link push and an agent's publish reach the catalog on their own (`typeApi.touch`,
 * `Catalog.touchWritten`). Comments, uploads, documents, workbooks and what an action writes do not, and the type server
 * and the frame core write plain files without telling who did. So the folders are looked at, as `artifact-folders.ts`
 * does to save them: soon after a request, a message or an action that may have written, and every few seconds while an
 * artifact is open.
 *
 * - A look compares each file's size, time and inode with the look before. The number is given after the look, so what
 *   is written meanwhile is found by the next one. What a doc or workbook keeps for this copy alone is no news.
 * - What the catalog is told of anyway is noted first ({@link ChangeWatch.told}), so it does not count twice.
 * - Without an earlier look (the artifact was just opened, or this host just started) the newest time of its files and
 *   folders is compared with when the artifact got its last number.
 * - The artifacts looked at are listed in `<dataDir>/watched-artifacts.txt` until the host stops in good order: after a
 *   crash, what was written just before it is found at the next start.
 */

import { lstatSync, type Stats } from 'node:fs';
import { appendFile, lstat, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ARTIFACT_ID, linkSynced, ownStorePath } from '@openartifactsai/protocol';
import type { Catalog } from '../core/catalog/catalog.ts';

/** How long after a hint a folder is looked at, ms: a page's grouped reports (a second) come first. */
const SETTLE_MS = 1_500;
/** How often an open artifact is looked at anyway, ms. */
const LOOK_MS = 10_000;
/** A look rests this many times as long as the last one of the folder took: a large folder on a slow disk costs a twentieth of the time at most. */
const REST = 20;
/** How many folders are looked at together. */
const AT_ONCE = 4;
/** How many files of one folder are asked for together. */
const FILES_AT_ONCE = 32;
/** The longest a look waits to be tried again after the catalog did not answer, ms. */
const LONGEST_RETRY_MS = 60_000;

export interface ChangeWatchOptions {
  catalog: Pick<Catalog, 'noteChange'>;
  dataDir: string;
  /** The artifact's folder on this computer, whether it is there or not. */
  rootOf(id: string): string;
  /** The artifacts open now. */
  open(): Promise<Iterable<string>>;
  /** Whether a folder's own time says when an entry of it came or went: not where folders are fetched again. */
  folderTimes?: boolean;
  log?: (line: string) => void;
  /** The catalog's clock. */
  now?: () => Date;
  settleMs?: number;
  lookMs?: number;
}

export interface ChangeWatch {
  /** A page of the artifact asks for something: its folder is looked at now, unless that was done since it was opened. */
  opening(id: string): void;
  /** Something may have written in the artifact's folder: it is looked at soon. */
  changed(id: string): void;
  /** `paths` were written and the caller gives the artifact a number for them now. When it cannot, it says so with {@link failed}. */
  told(id: string, paths: readonly string[]): void;
  /** `paths` were written by a request whose answer gives the number. If that never comes, a look does. */
  wrote(id: string, paths: readonly string[]): void;
  /** A number that {@link told} promised was not given. */
  failed(id: string): void;
  /** Looks once more at everything that may have changed, `open` included, and ends. After whatever writes has stopped. */
  stop(open: Iterable<string>): Promise<void>;
}

/** Whether another computer hears of a change of this file. */
const isNews = (path: string): boolean => linkSynced(path) && !ownStorePath(path);

/** What each file of a folder was at a look: path → its stamp. */
type Files = Map<string, string>;

const stampOf = (info: Stats): string => `${info.size}:${info.mtimeMs}:${info.ino}`;

export function createChangeWatch(options: ChangeWatchOptions): ChangeWatch {
  const { catalog, dataDir, rootOf } = options;
  const log = options.log ?? (() => undefined);
  const now = options.now ?? (() => new Date());
  const settleMs = options.settleMs ?? SETTLE_MS;
  const lookMs = options.lookMs ?? LOOK_MS;
  const listFile = join(dataDir, 'watched-artifacts.txt');
  /** What the host before this one was watching when it ended, while it is looked at. */
  const leftFile = join(dataDir, 'watched-artifacts.last.txt');

  /** What the open artifacts' files were at their last look. */
  const known = new Map<string, Files>();
  /** The last write of each artifact whose request gives the number itself, ms. */
  const pushed = new Map<string, number>();
  /** Something may have written in these, and they were not looked at since. */
  const hinted = new Set<string>();
  /**
   * These get a number whatever a look says: one was not given, or something may have been written before the first look
   * and a number given since for something else, whose time hides it.
   */
  const doubted = new Set<string>();
  const timers = new Map<string, NodeJS.Timeout>();
  const running = new Map<string, Promise<void>>();
  /** Asked for again while a look at it ran. */
  const again = new Set<string>();
  /** When each may be looked at in a round again, and how often in a row its number was not taken. */
  const restUntil = new Map<string, number>();
  const failures = new Map<string, number>();
  const listed = new Set<string>();
  let openIds = new Set<string>();
  let awake = true;
  let stopping = false;

  /** Every file of a folder that travels, or null when there is no folder. An upload seen before is not asked for again: its name is its content. */
  const scan = async (root: string, before: Files | undefined): Promise<{ files: Files; newest: number } | null> => {
    const files: Files = new Map();
    let newest = 0;
    const paths: string[] = [];
    const walk = async (rel: string): Promise<void> => {
      const entries = await readdir(rel ? join(root, rel) : root, { withFileTypes: true });
      // Not the artifact's own folder: what does not travel comes and goes in it.
      if (rel && !before && options.folderTimes) newest = Math.max(newest, (await lstat(join(root, rel))).mtimeMs);
      for (const entry of entries) {
        const path = rel ? `${rel}/${entry.name}` : entry.name;
        if (entry.isDirectory()) {
          // By a file in it: some folders do not travel (`history/`, `_agent/`).
          if (isNews(`${path}/x`)) await walk(path).catch(gone);
        } else if (entry.isFile() && isNews(path)) {
          const seen = path.startsWith('_blobs/') ? before?.get(path) : undefined;
          if (seen !== undefined) files.set(path, seen);
          else paths.push(path);
        }
      }
    };
    try {
      await walk('');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
    const work = async (): Promise<void> => {
      for (let path = paths.pop(); path !== undefined; path = paths.pop()) {
        const info = await lstat(join(root, path)).catch(gone);
        if (!info) continue;
        files.set(path, stampOf(info));
        if (info.mtimeMs > newest) newest = info.mtimeMs;
      }
    };
    await Promise.all(Array.from({ length: Math.min(FILES_AT_ONCE, paths.length) }, work));
    return { files, newest };
  };

  /** What a host that did not stop in good order left, put aside before this one lists its own. */
  const left = (async (): Promise<string[]> => {
    const texts = await Promise.all([leftFile, listFile].map((file) => readFile(file, 'utf8').catch(() => '')));
    const ids = [...new Set(texts.join('\n').split('\n').filter((line) => ARTIFACT_ID.test(line)))];
    if (ids.length > 0) await writeFile(leftFile, `${ids.join('\n')}\n`);
    await rm(listFile, { force: true });
    return ids;
  })().catch((error: unknown) => {
    log(`artifact changes: ${messageOf(error)}`);
    return [];
  });

  /** The artifact is among those to look at after a crash. */
  const list = async (id: string): Promise<void> => {
    if (listed.has(id)) return;
    listed.add(id);
    await left;
    await appendFile(listFile, `${id}\n`).catch((error: unknown) => log(`artifact changes: ${messageOf(error)}`));
  };

  const lookNow = async (id: string): Promise<void> => {
    const started = Date.now();
    const before = known.get(id);
    const writtenAt = pushed.get(id);
    pushed.delete(id);
    hinted.delete(id);
    const doubt = doubted.delete(id);
    const found = await scan(rootOf(id), before);
    if (!found) {
      known.delete(id);
      return;
    }
    // Before the number is given: what is written from here on differs from this at the next look.
    if (openIds.has(id)) known.set(id, found.files);
    else known.delete(id);
    try {
      if (doubt || (before && differ(before, found.files))) await catalog.noteChange(id);
      else {
        const since = Math.max(before ? 0 : found.newest, writtenAt ?? 0);
        if (since > 0) await catalog.noteChange(id, { since: new Date(Math.ceil(since)).toISOString() });
      }
      failures.delete(id);
    } catch (error) {
      failed(id);
      throw error;
    } finally {
      if (openIds.has(id)) restUntil.set(id, Date.now() + (Date.now() - started) * REST);
    }
  };

  /** One look at a folder at a time; one asked for meanwhile follows. */
  const look = (id: string): Promise<void> => {
    const one = running.get(id);
    if (one) {
      again.add(id);
      return one;
    }
    const next = lookNow(id)
      .catch((error: unknown) => {
        log(`artifact changes: ${id}: ${messageOf(error)}`);
        const count = (failures.get(id) ?? 0) + 1;
        failures.set(id, count);
        schedule(id, Math.min(LONGEST_RETRY_MS, settleMs * 2 ** count));
      })
      .finally(() => {
        running.delete(id);
        if (again.delete(id)) schedule(id);
      });
    running.set(id, next);
    return next;
  };

  const schedule = (id: string, after = Math.max(settleMs, (restUntil.get(id) ?? 0) - Date.now())): void => {
    if (stopping || timers.has(id)) return;
    const timer = setTimeout(() => {
      timers.delete(id);
      void look(id);
    }, after);
    timer.unref();
    timers.set(id, timer);
  };

  const together = async (ids: Iterable<string>): Promise<void> => {
    const queue = [...new Set(ids)];
    const work = async (): Promise<void> => {
      for (let id = queue.shift(); id !== undefined; id = queue.shift()) await look(id);
    };
    await Promise.all(Array.from({ length: Math.min(AT_ONCE, queue.length) }, work));
  };

  let round: Promise<void> | null = null;
  const lookAround = async (): Promise<void> => {
    if (!awake && openIds.size === 0) return;
    awake = false;
    const were = openIds;
    openIds = new Set(await options.open());
    for (const id of openIds) await list(id);
    // One that was closed is looked at a last time.
    await together([...openIds, ...were].filter((id) => !timers.has(id) && (!openIds.has(id) || (restUntil.get(id) ?? 0) <= Date.now())));
    for (const id of were) if (!openIds.has(id)) restUntil.delete(id);
  };
  const interval = setInterval(() => {
    if (round || stopping) return;
    round = lookAround()
      .catch((error: unknown) => log(`artifact changes: ${messageOf(error)}`))
      .finally(() => {
        round = null;
      });
  }, lookMs);
  interval.unref();

  const recovered = left.then(async (ids) => {
    if (ids.length === 0) return;
    await together(ids);
    if (!ids.some((id) => failures.has(id))) await rm(leftFile, { force: true });
  });
  recovered.catch((error: unknown) => log(`artifact changes: ${messageOf(error)}`));

  const failed = (id: string): void => {
    doubted.add(id);
    schedule(id);
  };

  const soon = (id: string): void => {
    awake = true;
    void list(id);
    schedule(id);
  };

  const told = (id: string, paths: readonly string[]): void => {
    const files = known.get(id);
    if (!files) return;
    for (const path of paths) {
      if (!isNews(path)) continue;
      const info = lstatSync(join(rootOf(id), path), { throwIfNoEntry: false });
      if (info?.isFile()) files.set(path, stampOf(info));
      else files.delete(path);
    }
  };

  return {
    opening(id) {
      awake = true;
      if (openIds.has(id)) return;
      openIds.add(id);
      void list(id);
      void look(id);
    },
    changed(id) {
      hinted.add(id);
      soon(id);
    },
    told,
    wrote(id, paths) {
      if (known.has(id)) told(id, paths);
      else if (hinted.has(id)) doubted.add(id);
      pushed.set(id, now().getTime());
      soon(id);
    },
    failed,
    async stop(open) {
      stopping = true;
      clearInterval(interval);
      const waiting = [...timers.keys()];
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
      await recovered.catch(() => undefined);
      await round;
      await Promise.all(running.values());
      await together([...waiting, ...openIds, ...open]);
      if (failures.size === 0) for (const file of [listFile, leftFile]) await rm(file, { force: true }).catch(() => undefined);
    },
  };
}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** A file that went while the folder was read. */
const gone = (error: unknown): undefined => {
  const { code } = error as NodeJS.ErrnoException;
  if (code === 'ENOENT' || code === 'ENOTDIR') return undefined;
  throw error;
};

/** Whether a file came, went or is another one. */
function differ(before: Files, after: Files): boolean {
  if (before.size !== after.size) return true;
  for (const [path, stamp] of after) if (before.get(path) !== stamp) return true;
  return false;
}
