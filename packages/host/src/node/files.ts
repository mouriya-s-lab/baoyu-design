/**
 * An artifact's files by archive path over its folder on disk: what `link.manifest`, `link.files` and the Link
 * routes' {@link ArtifactFiles} read and write.
 *
 * - The manifest lists exactly what an export zip would hold (`archiveEntries`), each with a SHA-256 etag. Etags are
 *   cached by file, size and modification time, so a manifest of an unchanged folder reads no file again once those
 *   times are settled (`keptHashHolds`: a file written moments ago is read again).
 * - A write checks its own `if_match`, then lands atomically (a temp file beside it, then a rename). The host's type
 *   server sees it as an outside change, like an edit made in a local editor, and picks it up.
 * - An `atomic` request writes all of its files or none (`writeTogether`). It may hold files of a doc or a workbook
 *   (`doc/`, `sheet/`) that a computer joined with what the site has: the artifact's type server, the one writer of
 *   those, puts them in place in the same turn ({@link TurnStore}).
 * - Refused, for the whole request before anything is written: paths under `doc/` and `sheet/` in any other request, or
 *   of a type that keeps none, or that each copy keeps for itself; `.artifact.json`, `history/` (each server's own
 *   version history: `linkSynced` in the protocol), `_agent/`, paths an archive leaves out, paths that climb out of the
 *   folder or through a symbolic link, and content past the path's size limit (`importFileLimit`, as an import).
 */

import { createHash, randomBytes } from 'node:crypto';
import { createReadStream, lstatSync, mkdirSync, renameSync, rmSync, unlinkSync } from 'node:fs';
import { lstat, mkdir, readFile, readdir, realpath, rename, rm, stat, unlink, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { keptHashHolds, serverWrittenPath, type KeptFileHash, type LinkFile, type LinkWrite, type LinkWriteResult, type OpenArtifactsErrorCode, type StoreApplyRequest, type StoreApplyResult } from '@openartifactsai/protocol';
import type { ArtifactTurn, TurnStore } from '@openartifactsai/type-server';
// The archive rules alone, not the type server's entry: this module is also bundled into a Worker (the Cloudflare room).
import { archiveEntries, archiveKeeps, importFileLimit } from '@openartifactsai/type-server/archive';
import { httpError } from '../core/http.ts';
import type { ArtifactFiles } from '../core/link/services.ts';
import type { ArtifactFolders } from './artifact-folders.ts';

/** How many file etags are remembered before the cache starts over. */
const MAX_CACHED = 100_000;
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

interface Cached extends KeptFileHash {
  etag: string;
}

/** One write of a request that passed its checks. */
interface Planned {
  write: LinkWrite;
  file: string;
  /** Null: the file is deleted, or is the type server's to write. */
  bytes: Buffer | null;
  /** A folder of nothing but files the same request deletes is in its place: it goes first. */
  clears?: true;
  /** The type server puts it in place (`doc/`, `sheet/`). */
  inStore?: true;
}

/** Runs a task while nothing else in this process writes the artifact's files. */
type InTurn = <T>(task: (turn?: ArtifactTurn) => Promise<T>) => Promise<T>;

const HOST_WRITES = 'is written only by the host (doc/ and sheet/)';

const sha256 = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');

async function hashFile(file: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk as Buffer);
  return hash.digest('hex');
}

/** Whether `inner` is `outer` or inside it. */
const within = (outer: string, inner: string): boolean => {
  const rel = relative(outer, inner);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
};

/** What says a file is as it was, or null when it is not there. */
const stampOf = (file: string): string | null => {
  try {
    const info = lstatSync(file);
    return `${info.ino}:${info.size}:${info.mtimeMs}`;
  } catch {
    return null;
  }
};

/** Why a path may not be written by a Link, or null when it may. `stores`: the type server says it of the files it writes. */
export function linkWriteRefusal(path: string, stores = false): string | null {
  if (!path || path.length > 1024) return 'is empty or too long';
  if (path.includes('\\') || path.includes('\0') || path.startsWith('/')) return 'is not a relative path with forward slashes';
  const steps = path.split('/');
  if (steps.some((step) => step === '' || step === '.' || step === '..')) return 'climbs out of the folder or has empty steps';
  // Folded, for file systems that ignore case.
  const folded = path.toLowerCase();
  if (serverWrittenPath(folded) && !(stores && serverWrittenPath(path))) return HOST_WRITES;
  if (folded === '.artifact.json') return 'is the artifact manifest, which a sync never changes';
  if (folded === '_agent' || folded.startsWith('_agent/')) return 'is the local agent channel';
  if (folded === 'history' || folded.startsWith('history/')) return "is the host's own version history, which a sync never changes";
  if (!archiveKeeps(path)) return 'is not a path an artifact archive carries';
  return null;
}

const isBase64 = (text: string): boolean => text.length % 4 === 0 && BASE64.test(text);

/** Has the type server put its files in place; what it refuses them for is this request's answer. */
function applyTo(store: TurnStore, request: StoreApplyRequest): StoreApplyResult {
  try {
    return store.apply(request);
  } catch (error) {
    const { status, code, message } = error as { status?: unknown; code?: unknown; message: string };
    if (typeof status !== 'number' || typeof code !== 'string') throw error;
    // The folder holds no doc or workbook that reads. To the computer a 404 says that the artifact is gone.
    if (status === 404) throw httpError('invalid_store', message, { status: 422 });
    throw httpError(code as OpenArtifactsErrorCode, message, { status });
  }
}

/**
 * The files of artifacts kept at `rootOf(id)`. `afterWrite` hears the paths each write request changed (a page
 * artifact's frame core is told of them: `FrameCore.noteChanges`, as a watcher would on a computer).
 *
 * `exclusive` runs a task in the artifact's turn among everything else that writes its files here: its pages' edits, and
 * other instances of this. Without it only the requests made to this one are kept apart.
 *
 * `folders` brings a folder here that is kept elsewhere. A write is answered once it is safe there: the computer that
 * pushed it takes the answer as what the site has, and would pull an older file over its own if the write were lost.
 *
 * `storeTooLarge` says why the joined files of a doc or a workbook in a request are more than this host can take, or null.
 */
export function createArtifactFiles(
  rootOf: (artifactId: string) => string,
  options: {
    afterWrite?: (artifactId: string, paths: string[]) => void;
    exclusive?: <T>(artifactId: string, task: (turn?: ArtifactTurn) => Promise<T>) => Promise<T>;
    folders?: Pick<ArtifactFolders, 'ready' | 'saved' | 'listing'>;
    storeTooLarge?: (writes: readonly LinkWrite[]) => string | null;
  } = {},
): ArtifactFiles & { clearCache(): void } {
  const cache = new Map<string, Cached>();
  const queues = new Map<string, Promise<unknown>>();

  /** The etag of a file whose size and mtime are known, from the cache when they still match. */
  const etagOf = async (file: string, size: number, mtimeMs: number): Promise<string> => {
    const hit = cache.get(file);
    if (keptHashHolds(hit, size, mtimeMs)) return hit!.etag;
    const readAt = Date.now();
    const etag = await hashFile(file);
    if (cache.size >= MAX_CACHED) cache.clear();
    cache.set(file, { size, mtimeMs, readAt, etag });
    return etag;
  };

  /** The artifact's folder, real path; `not_found` when there is none. */
  const folderOf = async (artifactId: string): Promise<string> => {
    const root = rootOf(artifactId);
    await options.folders?.ready(artifactId);
    try {
      if ((await stat(root)).isDirectory()) return await realpath(root);
    } catch {
      /* answered below */
    }
    throw httpError('not_found', `Artifact ${artifactId} has no folder on this host.`, { status: 404 });
  };

  /** The current etag of a path in a folder (no symbolic links followed), or null when there is no file. */
  const currentEtag = async (file: string): Promise<string | null> => {
    try {
      const info = await lstat(file);
      if (!info.isFile()) return null;
      return await etagOf(file, info.size, info.mtimeMs);
    } catch {
      return null;
    }
  };

  /** Whether every file in the folder `dir` is one of `files`. */
  const holdsOnly = async (dir: string, files: ReadonlySet<string>): Promise<boolean> => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const at = join(dir, entry.name);
      if (!(entry.isDirectory() ? await holdsOnly(at, files) : files.has(at))) return false;
    }
    return true;
  };

  /**
   * Checks that `file`'s nearest existing parent is inside `root` (no symbolic link leads out) and `file` is no link.
   * `deleted`: the files the same request takes away together with this write; a folder of only those may be replaced.
   */
  const assertContained = async (root: string, path: string, deleted?: ReadonlySet<string>): Promise<{ file: string; clears?: true }> => {
    const file = resolve(root, ...path.split('/'));
    if (!within(root, file) || file === root) throw httpError('invalid_argument', `${path} climbs out of the artifact folder.`);
    let parent = dirname(file);
    for (;;) {
      try {
        const real = await realpath(parent);
        if (!within(root, real)) throw httpError('invalid_argument', `${path} leads out of the artifact folder through a link.`);
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        // Up to the folder and no further: a folder that is gone (or a root written another way) ends at the top.
        const up = dirname(parent);
        if (parent === root || up === parent) break;
        parent = up;
      }
    }
    try {
      const info = await lstat(file);
      if (info.isSymbolicLink()) throw httpError('invalid_argument', `${path} is a symbolic link on the host.`);
      if (info.isDirectory()) {
        if (deleted && (await holdsOnly(file, deleted))) return { file, clears: true };
        throw httpError('invalid_argument', `${path} is a folder on the host.`);
      }
    } catch (error) {
      // ENOTDIR: a file where the path needs a folder.
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT' && (error as NodeJS.ErrnoException).code !== 'ENOTDIR') throw error;
    }
    return { file };
  };

  /**
   * Applies `planned` as one change: every `if_match` holds and all of it is written, or nothing is. `placed` hears the
   * paths that changed, also when it fails, and `tell` that they are all in place.
   *
   * All new contents are written aside first, in the artifact's folder. The files are then checked and put in place in
   * one go, in the artifact's turn (`inTurn`): a page's edit is either seen by the check or comes after all of it, and
   * then checks for itself what it is written on. The files of a doc or a workbook go first, by its own server (`by`
   * says whose they are): it may refuse them, and then nothing is written. What remains possible: the process dies, or
   * the disk refuses a rename, between two of those writes. Then the first files are in place and the rest are not. The
   * computer gets no answer, finds the files it had sent when it reads the manifest again, and sends the rest.
   */
  const writeTogether = async (root: string, planned: readonly Planned[], by: StoreApplyRequest['by'], placed: (path: string) => void, tell: () => void, inTurn: InTurn): Promise<LinkWriteResult[]> => {
    const aside = new Map<Planned, string>();
    const stored = planned.filter(({ inStore }) => inStore).map(({ write }) => write);
    /** Checks and places. A document or a comment is written in one step, whoever's turn it is: hence the second look. */
    const place = async (turn?: ArtifactTurn): Promise<LinkWriteResult[]> => {
      const store = stored.length ? await turn?.store(root) : null;
      for (const { path } of stored) if (!store?.takes(path)) throw httpError('invalid_argument', `${path} ${HOST_WRITES}.`);
      for (;;) {
        const before = planned.map(({ file }) => stampOf(file));
        const etags: Array<string | null> = [];
        for (const { file } of planned) etags.push(await currentEtag(file));
        // Written while it was read here: look again.
        if (planned.some(({ file }, i) => stampOf(file) !== before[i])) continue;
        if (planned.some(({ write }, i) => write.if_match !== undefined && write.if_match !== etags[i])) {
          return planned.map(({ write }, i): LinkWriteResult => (write.if_match !== undefined && write.if_match !== etags[i] ? { path: write.path, conflict: true, etag: etags[i]! } : { path: write.path, etag: etags[i]! }));
        }
        // Nothing below waits for anything.
        try {
          const applied = new Map<string, string | null>();
          if (store) {
            const answer = applyTo(store, { files: stored.map(({ path, if_match, content }) => ({ path, if_match: if_match!, content })), by });
            if ('refused' in answer) {
              const refused = new Map(answer.refused.map(({ path, etag }) => [path, etag]));
              return planned.map(({ write: { path } }, i): LinkWriteResult => (refused.has(path) ? { path, conflict: true, etag: refused.get(path)! } : { path, etag: etags[i]! }));
            }
            for (const { path, etag } of answer.files) {
              applied.set(path, etag);
              placed(path);
            }
          }
          for (const [i, { write, file, bytes, inStore }] of planned.entries()) {
            if (inStore || bytes !== null || etags[i] === null) continue;
            unlinkSync(file);
            placed(write.path);
          }
          return planned.map((item): LinkWriteResult => {
            const { write, file, bytes, clears, inStore } = item;
            cache.delete(file);
            if (inStore) return { path: write.path, etag: applied.get(write.path) ?? null };
            if (bytes === null) return { path: write.path, etag: null };
            if (clears) rmSync(file, { recursive: true });
            mkdirSync(dirname(file), { recursive: true });
            renameSync(aside.get(item)!, file);
            aside.delete(item);
            placed(write.path);
            return { path: write.path, etag: sha256(bytes) };
          });
        } finally {
          tell();
        }
      }
    };
    try {
      for (const item of planned) {
        if (item.bytes === null) continue;
        const temp = join(root, `.tmp-${randomBytes(6).toString('hex')}`);
        aside.set(item, temp);
        await writeFile(temp, item.bytes);
      }
      return await inTurn(place);
    } finally {
      for (const temp of aside.values()) await rm(temp, { force: true });
    }
  };

  /** Applies each of `planned` on its own: one whose `if_match` does not hold is left out. `placed` hears the paths written. */
  const writeEach = async (planned: readonly Planned[], placed: (path: string) => void): Promise<LinkWriteResult[]> => {
    const results: LinkWriteResult[] = [];
    for (const { write, file, bytes } of planned) {
      const current = await currentEtag(file);
      if (write.if_match !== undefined && write.if_match !== current) {
        results.push({ path: write.path, conflict: true, etag: current });
        continue;
      }
      if (bytes === null) {
        if (current !== null) await unlink(file);
        cache.delete(file);
        placed(write.path);
        results.push({ path: write.path, etag: null });
        continue;
      }
      await mkdir(dirname(file), { recursive: true });
      const temp = join(dirname(file), `.tmp-${randomBytes(6).toString('hex')}`);
      const readAt = Date.now();
      try {
        await writeFile(temp, bytes);
        await rename(temp, file);
      } catch (error) {
        await rm(temp, { force: true });
        throw error;
      }
      placed(write.path);
      const etag = sha256(bytes);
      try {
        const info = await lstat(file);
        if (cache.size >= MAX_CACHED) cache.clear();
        cache.set(file, { size: info.size, mtimeMs: info.mtimeMs, readAt, etag });
      } catch {
        /* the cache fills on the next manifest */
      }
      results.push({ path: write.path, etag });
    }
    return results;
  };

  /** Runs one artifact's writes one request at a time. */
  const serialized = <T>(artifactId: string, work: () => Promise<T>): Promise<T> => {
    const previous = queues.get(artifactId) ?? Promise.resolve();
    const next = previous.then(work, work);
    const settled = next.then(
      () => undefined,
      () => undefined,
    );
    queues.set(artifactId, settled);
    void settled.then(() => {
      if (queues.get(artifactId) === settled) queues.delete(artifactId);
    });
    return next;
  };

  return {
    async manifest(artifactId) {
      const listed = await options.folders?.listing(artifactId);
      if (listed) return Object.fromEntries([...listed].filter(([path]) => archiveKeeps(path)).map(([path, { sha256: etag, size }]) => [path, { etag, size }]));
      const root = await folderOf(artifactId);
      const files: Record<string, LinkFile> = {};
      for (const entry of await archiveEntries(root)) {
        const path = entry.name.slice(entry.name.indexOf('/') + 1);
        try {
          files[path] = { etag: await etagOf(entry.file, entry.size, entry.mtime.getTime()), size: entry.size };
        } catch {
          // Removed between the listing and the hash.
        }
      }
      return files;
    },

    async read(artifactId, path) {
      if (linkReadRefusal(path)) return null;
      const root = await folderOf(artifactId);
      const file = resolve(root, ...path.split('/'));
      if (!within(root, file)) return null;
      try {
        const info = await lstat(file);
        if (!info.isFile()) return null;
        const real = await realpath(file);
        if (!within(root, real)) return null;
        const readAt = Date.now();
        const bytes = await readFile(file);
        const etag = sha256(bytes);
        if (cache.size >= MAX_CACHED) cache.clear();
        cache.set(file, { size: info.size, mtimeMs: info.mtimeMs, readAt, etag });
        return { bytes, etag };
      } catch {
        return null;
      }
    },

    write(artifactId, writes, author, { atomic = false, by = { id: author, name: author, agent: true as const } } = {}) {
      return serialized(artifactId, async () => {
        const root = await folderOf(artifactId);
        // Check everything first: a refused path fails the whole request.
        const planned: Planned[] = [];
        const seen = new Set<string>();
        const deleted = atomic ? new Set(writes.filter((write) => write.content === null).map((write) => resolve(root, ...write.path.split('/')))) : undefined;
        for (const write of writes) {
          const refusal = linkWriteRefusal(write.path, atomic);
          if (refusal) throw httpError('invalid_argument', `${write.path} ${refusal}.`);
          if (seen.has(write.path)) throw httpError('invalid_argument', `${write.path} is written twice in one request.`);
          seen.add(write.path);
          const inStore = serverWrittenPath(write.path);
          if (inStore && write.if_match === undefined) throw httpError('invalid_argument', `${write.path} needs an if_match: what it was joined with.`);
          if (write.content !== null) {
            if (!isBase64(write.content)) throw httpError('invalid_argument', `The content of ${write.path} is not base64.`);
            const size = Buffer.byteLength(write.content, 'base64');
            const limit = importFileLimit(write.path);
            if (size > limit) throw httpError('too_large', `${write.path} is ${size} bytes; the limit for it is ${limit}.`);
          }
          // The type server decodes what it writes: a large workbook is not held here too.
          const bytes = write.content === null || inStore ? null : Buffer.from(write.content, 'base64');
          planned.push({ write, ...(await assertContained(root, write.path, deleted)), bytes, ...(inStore ? { inStore } : {}) });
        }
        const stored = planned.filter(({ inStore }) => inStore).map(({ write }) => write);
        const tooLarge = stored.length ? options.storeTooLarge?.(stored) : null;
        if (tooLarge) throw httpError('too_large', tooLarge);

        const changed: string[] = [];
        let told = 0;
        const tell = (): void => {
          if (changed.length > told) options.afterWrite?.(artifactId, changed.slice(told));
          told = changed.length;
        };
        let results: LinkWriteResult[];
        try {
          const inTurn: InTurn = (task) => (options.exclusive ? options.exclusive(artifactId, task) : task());
          const placed = (path: string): void => void changed.push(path);
          results = atomic ? await writeTogether(root, planned, by, placed, tell, inTurn) : await inTurn(() => writeEach(planned, placed));
        } finally {
          // Also of a request that failed on the way: what it wrote is there.
          tell();
        }
        if (changed.length) await options.folders?.saved(artifactId);
        return results;
      });
    },

    clearCache() {
      cache.clear();
    },
  };
}

/** Why a path may not be read by a Link (it is not an archive path), or null. */
function linkReadRefusal(path: string): string | null {
  if (!path || path.length > 1024 || path.includes('\\') || path.includes('\0') || path.startsWith('/')) return 'bad path';
  if (path.split('/').some((step) => step === '' || step === '.' || step === '..')) return 'bad path';
  return archiveKeeps(path) ? null : 'not an archive path';
}
