/**
 * What this computer keeps of each local copy's last sync: `<OPEN_ARTIFACTS_HOME>/replicas/<artifact id>/`.
 *
 * - `base/<sha256>`: the contents both sides last agreed on, by their hash: what a merge compares both sides with. Which
 *   path has which is the record's (`remote.base`). Contents of `_blobs/` are not kept, being named by content already.
 * - `state.json` ({@link CopyState}): the conflicts that wait and their answers, what a request under way sends, and what
 *   the site said that is not joined yet.
 *
 * Every file is written whole or not at all (folders 700, files 600). A content is checked against its name whenever it is
 * read: one that is damaged or missing is `null`, and the sync then takes that path's base as unknown.
 */

import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { ARTIFACT_ID, type ConflictChoice, type ConflictKind, type ReplicaConflict } from '@openartifactsai/protocol';
import { etagOf } from '../link-files.ts';
import { openArtifactsHome, writeFileAtomic, writeJson } from '../paths.ts';
import type { ConflictWords } from './types.ts';

/** A conflict that waits, with the version of the path each side had when it was found. */
export interface KeptConflict extends ReplicaConflict {
  etags: { base: string | null; local: string | null; site: string | null };
  words?: ConflictWords;
}

/** An answer that is not used yet, with the versions the person saw when giving it. */
export interface KeptAnswer {
  path: string;
  use: ConflictChoice;
  local: string | null;
  site: string | null;
}

/** A file on its way to the site, as etags; `null`: no file. */
export interface SendingFile {
  /** The version here it was made from. */
  local: string | null;
  /** What the site had. */
  site: string | null;
  /** What is sent, last; before it what an earlier request put there that ended in the middle. */
  sent: Array<string | null>;
}

/** `state.json`. */
export interface CopyState {
  /** The title both sides last agreed on; absent before the first sync. */
  title?: string;
  /** A title of this computer's the site takes no rename for: not offered to it again. */
  titleRefused?: string;
  /** A page's capabilities as its owner set them on the site, not joined with the ones here yet. */
  siteCapabilities?: Record<string, unknown>;
  /**
   * The site is read at the next sync whatever its change numbers say: `news` when it said something changed, `unsure`
   * when it may have (nothing was compared yet, or its numbers started over).
   */
  look?: 'news' | 'unsure';
  /** Paths a person changed on the artifact's page here since the last sync, and when. */
  people: Record<string, string>;
  /** Paths the owner's agent changed on the site since the last sync: no person's edits when they come here. */
  agents: string[];
  conflicts: KeptConflict[];
  answers: KeptAnswer[];
  /** The conflicts' paths the artifact's session was told of. */
  told: string[];
  /**
   * What a request that may be under way sends, by path. A site that has the sent file holds everything the one here had.
   * One that has only some of the files stopped in the middle of the request.
   */
  sending: Record<string, SendingFile>;
  /**
   * The files a sync writes into the folder, with what it writes (`null`: it deletes), until the sync is recorded: what
   * people changed on the site is still known as theirs when another sync ends the job.
   */
  coming: Record<string, string | null>;
  /** The ones of {@link coming} it has written: both sides had that content, whatever is done to the file since. */
  written: string[];
}

export const newCopyState = (): CopyState => ({ people: {}, agents: [], conflicts: [], answers: [], told: [], sending: {}, coming: {}, written: [] });

const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const strings = (value: unknown): string[] => (Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : []);
const etagOrNull = (value: unknown): string | null => (typeof value === 'string' && HASH.test(value) ? value : null);
const HASH = /^[0-9a-f]{64}$/;
const CHOICES: readonly unknown[] = ['mine', 'site', 'both'];
const KINDS: readonly unknown[] = ['changed', 'deleted-here', 'deleted-there'];

function conflictOf(value: unknown): KeptConflict | null {
  if (!isObject(value) || typeof value.path !== 'string' || !value.path || !KINDS.includes(value.kind)) return null;
  const files = isObject(value.files) ? value.files : {};
  const etags = isObject(value.etags) ? value.etags : {};
  const file = (name: string): string | null => (typeof files[name] === 'string' ? (files[name] as string) : null);
  const words = isObject(value.words) ? value.words : null;
  const said = (side: 'base' | 'local' | 'site'): ConflictWords => (typeof words?.[side] === 'string' ? { [side]: words[side] } : {});
  const offers = strings(value.offers).filter((offer): offer is ConflictChoice => CHOICES.includes(offer));
  return {
    path: value.path,
    kind: value.kind as ConflictKind,
    ...(typeof value.label === 'string' ? { label: value.label } : {}),
    ...(Array.isArray(value.fields) ? { fields: strings(value.fields) } : {}),
    offers: offers.length ? offers : ['mine', 'site'],
    files: { base: file('base'), local: file('local'), site: file('site') },
    etags: { base: etagOrNull(etags.base), local: etagOrNull(etags.local), site: etagOrNull(etags.site) },
    ...(words ? { words: { ...said('base'), ...said('local'), ...said('site') } } : {}),
  };
}

/** A `state.json` as read, whatever is in it; `null` when it is no state at all. */
function stateOf(value: unknown): CopyState | null {
  if (!isObject(value)) return null;
  const sending: CopyState['sending'] = {};
  if (isObject(value.sending)) {
    for (const [path, one] of Object.entries(value.sending)) if (isObject(one) && Array.isArray(one.sent) && one.sent.length) sending[path] = { local: etagOrNull(one.local), site: etagOrNull(one.site), sent: one.sent.map(etagOrNull) };
  }
  const coming = isObject(value.coming) ? Object.fromEntries(Object.entries(value.coming).map(([path, etag]) => [path, etagOrNull(etag)])) : {};
  const people = isObject(value.people) ? Object.fromEntries(Object.entries(value.people).filter((e): e is [string, string] => typeof e[1] === 'string')) : {};
  return {
    ...(typeof value.title === 'string' ? { title: value.title } : {}),
    ...(typeof value.titleRefused === 'string' ? { titleRefused: value.titleRefused } : {}),
    ...(isObject(value.siteCapabilities) ? { siteCapabilities: value.siteCapabilities } : {}),
    ...(value.look === 'news' || value.look === 'unsure' ? { look: value.look } : {}),
    people,
    agents: strings(value.agents),
    conflicts: (Array.isArray(value.conflicts) ? value.conflicts : []).map(conflictOf).filter((c): c is KeptConflict => !!c),
    answers: (Array.isArray(value.answers) ? value.answers : [])
      .filter((a): a is Record<string, unknown> => isObject(a) && typeof a.path === 'string' && CHOICES.includes(a.use))
      .map((a) => ({ path: a.path as string, use: a.use as ConflictChoice, local: etagOrNull(a.local), site: etagOrNull(a.site) })),
    told: strings(value.told),
    sending,
    coming,
    written: strings(value.written).filter((path) => path in coming),
  };
}

/** Codes Windows answers while another program (an indexer, a virus scanner) has the file open for a moment. */
const HELD = new Set(['EPERM', 'EACCES', 'EBUSY']);
const waiting = new Int32Array(new SharedArrayBuffer(4));

/** Does `write`, again a few times on Windows while another program holds the file. */
export function whenFree<T>(write: () => T): T {
  for (let attempt = 0; ; attempt++) {
    try {
      return write();
    } catch (error) {
      if (process.platform !== 'win32' || attempt >= 6 || !HELD.has((error as NodeJS.ErrnoException)?.code ?? '')) throw error;
      Atomics.wait(waiting, 0, 0, 15 * (attempt + 1));
    }
  }
}

function privateDir(dir: string): void {
  if (existsSync(dir)) return;
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  // The process's umask can only take away; one that took the owner's own bits would leave a folder nobody can use.
  if (process.platform !== 'win32') chmodSync(dir, 0o700);
}

/** The kept part of every local copy. */
export class ReplicaStore {
  private readonly home: string;

  constructor(home = join(openArtifactsHome(), 'replicas')) {
    this.home = home;
  }

  /** The folder of one copy. */
  dirOf(id: string): string {
    if (!ARTIFACT_ID.test(id)) throw new TypeError(`Not an artifact id: ${id}`);
    return join(this.home, id);
  }

  private contentOf(id: string, etag: string): string {
    if (!HASH.test(etag)) throw new TypeError(`Not an etag: ${etag}`);
    return join(this.dirOf(id), 'base', etag);
  }

  /** The ids something is kept of. */
  ids(): string[] {
    try {
      return readdirSync(this.home).filter((name) => ARTIFACT_ID.test(name));
    } catch {
      return [];
    }
  }

  /** The copy's state; one that is missing or damaged is a new one that is `unsure` of the site. */
  read(id: string): CopyState {
    try {
      const state = stateOf(JSON.parse(readFileSync(join(this.dirOf(id), 'state.json'), 'utf8')));
      if (state) return state;
    } catch {
      /* missing or damaged */
    }
    return { ...newCopyState(), look: 'unsure' };
  }

  write(id: string, state: CopyState): void {
    privateDir(this.home);
    privateDir(this.dirOf(id));
    whenFree(() => writeJson(join(this.dirOf(id), 'state.json'), { version: 1, ...state }, 0o600));
  }

  /** Keeps a content and answers its etag. One that is there already is left when it is whole. */
  put(id: string, bytes: Uint8Array, etag = etagOf(bytes)): string {
    const file = this.contentOf(id, etag);
    if (this.get(id, etag)) return etag;
    privateDir(this.home);
    privateDir(this.dirOf(id));
    privateDir(join(this.dirOf(id), 'base'));
    whenFree(() => writeFileAtomic(file, bytes, 0o600));
    return etag;
  }

  /** Whether a content is kept, by its file alone: whole or not {@link get} tells. */
  has(id: string, etag: string): boolean {
    return existsSync(this.contentOf(id, etag));
  }

  /** A kept content, `null` when it is missing or its bytes are no longer the ones it is named for. */
  get(id: string, etag: string): Uint8Array | null {
    let bytes: Uint8Array;
    try {
      bytes = readFileSync(this.contentOf(id, etag));
    } catch {
      return null;
    }
    return etagOf(bytes) === etag ? bytes : null;
  }

  /** Removes every content but the ones named, and what an interrupted write left. */
  collect(id: string, keep: ReadonlySet<string>): void {
    const dir = join(this.dirOf(id), 'base');
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      return;
    }
    for (const name of names) {
      if (keep.has(name)) continue;
      try {
        rmSync(join(dir, name), { force: true });
      } catch {
        /* held by another program: the next sync tries again */
      }
    }
    try {
      for (const name of readdirSync(this.dirOf(id))) if (name.endsWith('.tmp')) rmSync(join(this.dirOf(id), name), { force: true });
    } catch {
      /* the next sync tries again */
    }
  }

  /** Forgets a copy whole. */
  remove(id: string): void {
    rmSync(this.dirOf(id), { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
}
