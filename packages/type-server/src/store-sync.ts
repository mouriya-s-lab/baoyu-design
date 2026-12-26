/**
 * The two reserved actions of a sync on the files only this server writes ({@link STORE_ACTIONS}): joining two versions
 * of them, and putting the joined files in the artifact's folder as its one writer. A doc and a workbook go the same
 * way; each names what it does itself ({@link StoreSync}).
 */
import { createHash, randomUUID } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { type ConflictAnswer, STORE_ACTIONS, type StoreApplyRequest, type StoreApplyResult, type StoreFileMap, type StoreMergeRequest, type StoreMergeResult, type StoreWrite } from '@openartifactsai/protocol';
import { WorkspaceDirectory } from '@openartifactsai/protocol/workspace-files';
import { AgentError } from '@openartifactsai/sheets-core';
import type { DocHost } from './docs/host.ts';
import { isOwnFile as isDocsOwnFile, mergeDocFiles } from './docs/merge.ts';
import { DOC_DIR, DocStore, docDirOf, LOCKED_WORDS, MANIFEST_FILE, type Manifest, StoreError } from './docs/store.ts';
import { checkDoc } from './docs/type.ts';
import { HttpError } from './http.ts';
import { isOwnFile as isSheetsOwnFile, mergeSheetFiles } from './sheets/merge.ts';
import { EDITS_FILE, META_FILE, readMeta, SHEET_DIR, SheetStore } from './sheets/store.ts';
import { checkSheet } from './sheets/type.ts';
import type { StoreFiles, StoreMerge } from './store-merge.ts';
import type { CheckFinding } from './types.ts';

export const isStoreAction = (name: string): boolean => name === STORE_ACTIONS.merge || name === STORE_ACTIONS.apply;

export interface StoreTarget {
  /** What the artifact's type keeps. */
  store: 'doc' | 'workbook';
  /** The artifact folder. */
  root: string;
  /** The open doc or workbook, when its pages are to hear of the change. */
  doc?: DocHost | undefined;
  sheet?: SheetStore | undefined;
  workspace?: WorkspaceDirectory | undefined;
  /** This server is the folder's only writer (a host's own storage). */
  hosted?: boolean;
  log?: (line: string) => void;
}

/** Files by path in the store's folder; `null` deletes one. */
type FilesIn<T> = ReadonlyMap<string, T>;

/** What a store does of a sync itself. */
interface StoreSync {
  dir: string;
  /** A file of one copy alone, by its path in the artifact. */
  isOwnFile: (path: string) => boolean;
  merge: (base: StoreFiles, mine: StoreFiles, site: StoreFiles, answers: readonly ConflictAnswer[]) => StoreMerge;
  /** What is wrong with the files, which are all of them unless `checked` names those it reads. */
  check: (files: FilesIn<string>) => CheckFinding[];
  checked?: readonly string[];
  /** The store that is open here, or one for this call. */
  open: (target: StoreTarget, workspace: WorkspaceDirectory) => OpenStore;
}

interface OpenStore {
  /** Runs `fn` as the folder's one writer, once what another process wrote was read. */
  exclusive: <T>(fn: () => T) => T;
  /** Writes the files and tells the pages, or throws why it cannot, with nothing written. */
  apply: (files: FilesIn<Uint8Array | null>, by: StoreApplyRequest['by'], home: boolean) => void;
  close: () => void;
}

const notValid = (why: string): HttpError => new HttpError(422, 'invalid_store', why);

const DOC: StoreSync = {
  dir: DOC_DIR,
  isOwnFile: isDocsOwnFile,
  merge: mergeDocFiles,
  check: checkDoc,
  open({ root, doc, hosted }, workspace) {
    let store: DocStore;
    try {
      store = doc?.store ?? DocStore.open(docDirOf(root), workspace, { lock: hosted ? 'process' : 'file' });
    } catch (error) {
      if (error instanceof StoreError && error.code === 'NOT_A_DOC') throw new HttpError(404, 'not_a_doc', `${root} holds no doc.`);
      throw error;
    }
    return {
      exclusive: (fn) => store.exclusive(fn),
      apply(files, by, home) {
        const manifest = files.get(MANIFEST_FILE);
        const after = manifest ? (JSON.parse(Buffer.from(manifest).toString('utf8')) as Manifest) : store.manifest;
        // A change that takes the lock off is its owner's to make.
        if (store.manifest.locked && after.locked && !home) throw new HttpError(423, 'locked', LOCKED_WORDS);
        const id = randomUUID();
        try {
          (doc ?? store).apply(files, by.agent ? { by: 'agent', user: by.id, sess: 'sync', call: id } : { by: 'human', user: by.id, sess: `sync-${id}` });
        } catch (error) {
          if (error instanceof StoreError && error.code === 'DOC_TOO_LARGE') throw new HttpError(413, 'too_large', error.message);
          throw error;
        }
      },
      close: () => undefined,
    };
  },
};

const WORKBOOK: StoreSync = {
  dir: SHEET_DIR,
  isOwnFile: isSheetsOwnFile,
  merge: mergeSheetFiles,
  check: checkSheet,
  checked: [META_FILE, EDITS_FILE],
  open({ root, sheet, hosted, log }, workspace) {
    // A store makes the workbook its folder lacks.
    if (!sheet && !readMeta(join(root, SHEET_DIR), workspace)) throw new HttpError(404, 'not_a_sheet', `${root} holds no workbook.`);
    const store = sheet ?? new SheetStore({ root, watch: hosted ? 'events' : 'poll', ...(log ? { log } : {}) });
    return {
      exclusive: (fn) => store.turn(fn),
      // Who made an edit is in the log already.
      apply(files, _by, home) {
        try {
          store.apply(files, { home });
        } catch (error) {
          if (error instanceof AgentError && error.code === 'logNotTaken') throw notValid(error.message);
          throw error;
        }
      },
      close: () => {
        if (!sheet) store.close();
      },
    };
  },
};

const STORES = { doc: DOC, workbook: WORKBOOK };

type Json = Record<string, unknown>;
const isRecord = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value);
const invalid = (message: string): HttpError => new HttpError(400, 'invalid_argument', message);
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;
const etagOf = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');

/** A path of the store's folder, forward slashes, with no way out of it. */
function pathIn({ dir, isOwnFile }: StoreSync, value: unknown): string {
  const parts = typeof value === 'string' && !value.includes('\\') && !value.includes('\0') ? value.split('/') : [];
  if (parts.length < 2 || parts[0] !== dir || parts.some((part) => !part || part === '.' || part === '..')) throw invalid(`${String(value)} is not a path in ${dir}/.`);
  if (isOwnFile(parts.join('/'))) throw invalid(`${String(value)} belongs to one copy alone.`);
  return parts.join('/');
}
function bytesOf(value: unknown, path: string): Uint8Array {
  if (typeof value !== 'string' || !BASE64.test(value)) throw invalid(`${path}: the content is base64.`);
  return Buffer.from(value, 'base64');
}

function filesOf(store: StoreSync, value: unknown, name: string): StoreFiles {
  if (!isRecord(value)) throw invalid(`${name} is an object of paths and base64 contents.`);
  const files = new Map<string, Uint8Array>();
  // A copy may send all it has: what belongs to it alone is left out here.
  for (const [path, content] of Object.entries(value)) if (!store.isOwnFile(path)) files.set(pathIn(store, path), bytesOf(content, path));
  return files;
}

export async function runStoreAction(name: string, target: StoreTarget, args: Json): Promise<Json> {
  const store = STORES[target.store];
  if (name === STORE_ACTIONS.merge) return { ...merge(store, args as Partial<StoreMergeRequest>) };
  return { ...applyStore(target, args as Partial<StoreApplyRequest>) };
}

/** Whether `path` of an artifact is one of its doc's or workbook's files that a sync sends. */
export const storeTakes = (kind: StoreTarget['store'], path: string): boolean => path.startsWith(`${STORES[kind].dir}/`) && !STORES[kind].isOwnFile(path.toLowerCase());

/** {@link STORE_ACTIONS}.apply, done when this returns. */
export const applyStore = (target: StoreTarget, request: Partial<StoreApplyRequest>): StoreApplyResult => apply(STORES[target.store], target, request);

function merge(store: StoreSync, request: Partial<StoreMergeRequest>): StoreMergeResult {
  const [base, mine, site] = [filesOf(store, request.base, 'base'), filesOf(store, request.mine, 'mine'), filesOf(store, request.site, 'site')];
  const { files, merged, conflicts } = store.merge(base, mine, site, request.answers ?? []);
  const encoded: StoreFileMap = {};
  for (const [path, bytes] of files) encoded[path] = Buffer.from(bytes).toString('base64');
  return { files: encoded, merged, conflicts };
}

/** The files a sync carries, as they are on disk: the ones the store checks, and `more`. */
function filesOn(store: StoreSync, root: string, workspace: WorkspaceDirectory, more: ReadonlySet<string>): Map<string, Uint8Array> {
  const files = new Map<string, Uint8Array>();
  const visit = (dir: string): void => {
    for (const entry of readdirSync(workspace.resolve(join(root, dir)), { withFileTypes: true })) {
      const path = `${dir}/${entry.name}`;
      if (store.isOwnFile(path) || entry.name.endsWith('.tmp')) continue;
      if (entry.isDirectory()) visit(path);
      else if (entry.isFile() && (more.has(path) || !store.checked || store.checked.includes(nameIn(store, path)))) files.set(path, readFileSync(workspace.resolve(join(root, path))));
    }
  };
  visit(store.dir);
  return files;
}

const nameIn = ({ dir }: StoreSync, path: string): string => path.slice(dir.length + 1);

/** The errors a check finds in the files. */
function faultsOf(store: StoreSync, files: ReadonlyMap<string, Uint8Array>): string[] {
  const read = [...files].map(([path, bytes]) => [nameIn(store, path), bytes] as const).filter(([name]) => !store.checked || store.checked.includes(name));
  const findings = store.check(new Map(read.map(([name, bytes]) => [name, Buffer.from(bytes).toString('utf8')])));
  return findings.filter(({ level }) => level === 'error').map(({ file, message }) => `${file}: ${message}`);
}

function writesOf(store: StoreSync, value: unknown): StoreWrite[] {
  if (!Array.isArray(value) || !value.length) throw invalid('files is a list of {path, if_match, content}.');
  const seen = new Set<string>();
  return value.map((entry: unknown) => {
    if (!isRecord(entry)) throw invalid('files is a list of {path, if_match, content}.');
    const path = pathIn(store, entry.path);
    if (seen.has(path)) throw invalid(`${path} is in the list twice.`);
    seen.add(path);
    if (entry.if_match !== null && typeof entry.if_match !== 'string') throw invalid(`${path}: if_match is an etag, or null.`);
    if (entry.content !== null) bytesOf(entry.content, path);
    return { path, if_match: entry.if_match, content: entry.content as string | null };
  });
}

function apply(store: StoreSync, target: StoreTarget, request: Partial<StoreApplyRequest>): StoreApplyResult {
  const writes = writesOf(store, request.files);
  const by = request.by;
  if (!isRecord(by) || typeof by.id !== 'string' || !by.id || typeof by.name !== 'string') throw invalid('by is who made the changes: {id, name}.');
  const workspace = target.workspace ?? new WorkspaceDirectory(target.root);
  const files = new Map(writes.map(({ path, content }) => [path, content === null ? null : Buffer.from(content, 'base64')]));
  const open = store.open(target, workspace);
  try {
    return open.exclusive((): StoreApplyResult => {
      const now = filesOn(store, target.root, workspace, new Set(files.keys()));
      const etag = (path: string): string | null => {
        const bytes = now.get(path);
        return bytes ? etagOf(bytes) : null;
      };
      const moved = writes.filter((write) => etag(write.path) !== write.if_match);
      if (moved.length) return { refused: moved.map(({ path }) => ({ path, etag: etag(path) })) };

      const next = new Map(now);
      for (const [path, bytes] of files) {
        if (bytes) next.set(path, bytes);
        else next.delete(path);
      }
      // A fault that was there before is no reason to refuse the rest.
      const faults = faultsOf(store, next);
      const known = faults.length ? faultsOf(store, now) : [];
      const fault = faults.find((found) => !known.includes(found));
      if (fault) throw notValid(fault);
      open.apply(new Map([...files].map(([path, bytes]) => [nameIn(store, path), bytes])), by, request.home === true);
      return { applied: true, files: [...files].map(([path, bytes]) => ({ path, etag: bytes ? etagOf(bytes) : null })) };
    });
  } finally {
    open.close();
  }
}
