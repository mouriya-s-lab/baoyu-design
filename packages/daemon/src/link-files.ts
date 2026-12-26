/**
 * The files of an artifact folder that a sync with a site carries, with their etags (SHA-256 of the bytes): what the
 * live sync (`link.ts`) and the local copies (`replica/`) compare with what they last synced.
 */

import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, statSync, type Dirent } from 'node:fs';
import { join } from 'node:path';
import { keptHashHolds, linkSynced, type KeptFileHash } from '@openartifactsai/protocol';
import { inside } from './paths.ts';

/** A file's etag, as every site gives it. */
export const etagOf = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');

/** The etag of one path under `root` now, `null` when it is not there. */
export function etagNow(root: string, path: string): string | null {
  try {
    return etagOf(readFileSync(inside(root, path)));
  } catch {
    return null;
  }
}

const absent = (error: unknown): boolean => ['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException)?.code ?? '');

/** The etags of one folder, each kept by its file's size and time (`keptHashHolds`). */
export class FolderEtags {
  private readonly kept = new Map<string, KeptFileHash & { etag: string }>();

  /**
   * The folder's paths that travel ({@link linkSynced}) with their etags; a file is read again when it may have changed.
   * One that cannot be read is left out as one that is gone, or with `strict` is an error: a file another program holds
   * open (Windows) is no deletion.
   */
  scan(root: string, strict = false): Map<string, string> {
    const out = new Map<string, string>();
    const walk = (dir: string, rel: string): void => {
      let entries: Dirent[];
      try {
        entries = readdirSync(dir, { withFileTypes: true });
      } catch (error) {
        if (strict && !absent(error)) throw error;
        return;
      }
      for (const entry of entries) {
        const path = rel ? `${rel}/${entry.name}` : entry.name;
        if (!linkSynced(path)) continue;
        const file = join(dir, entry.name);
        if (entry.isDirectory()) walk(file, path);
        else if (entry.isFile()) {
          try {
            const stat = statSync(file);
            const known = this.kept.get(path);
            if (keptHashHolds(known, stat.size, stat.mtimeMs)) out.set(path, known!.etag);
            else {
              const readAt = Date.now();
              const etag = etagOf(readFileSync(file));
              this.kept.set(path, { size: stat.size, mtimeMs: stat.mtimeMs, readAt, etag });
              out.set(path, etag);
            }
          } catch (error) {
            if (strict && !absent(error)) throw error;
            // Gone meanwhile.
          }
        }
      }
    };
    walk(root, '');
    for (const path of this.kept.keys()) if (!out.has(path)) this.kept.delete(path);
    return out;
  }

  /** The path was written: its file is read at the next scan. */
  forget(path: string): void {
    this.kept.delete(path);
  }
}
