/**
 * The files of a doc and of a workbook in the sync of a local copy. They are joined and put in the folder by the
 * artifact's own type server, which is their one writer: the daemon hands it both sides' files (`STORE_ACTIONS`).
 */

import {
  OpenArtifactsError,
  artifactUrl,
  linkSynced,
  ownStorePath,
  serverWrittenPath,
  type ArtifactRecord,
  type ConflictAnswer,
  type StoreApplyRequest,
  type StoreApplyResult,
  type StoreFileMap,
  type StoreMergeRequest,
  type StoreMergeResult,
  type StoreWrite,
} from '@openartifactsai/protocol';
import type { TypeInfo } from '../types.ts';
import type { FileTree, MergeOutput } from './types.ts';

/** Where a type's store has its files, by what its type declares (`openArtifacts.store`). */
const DIRS: Readonly<Record<string, string>> = { doc: 'doc/', workbook: 'sheet/' };

/** Which paths of a copy go which way. */
export interface CopyPaths {
  /** Written by the artifact's type server, and joined by it. */
  isStore: (path: string) => boolean;
  /** Written by the site alone: `doc/` and `sheet/` of a type that keeps no such store. */
  isTheirs: (path: string) => boolean;
  /** Compared, sent and fetched: every path a Link sync carries, but a store's files that belong to one copy alone. */
  isCarried: (path: string) => boolean;
}

const makePaths = (dir: string | undefined): CopyPaths => {
  const isStore = (path: string): boolean => dir !== undefined && path.startsWith(dir);
  return {
    isStore,
    isTheirs: (path) => serverWrittenPath(path) && !isStore(path),
    isCarried: (path) => linkSynced(path) && !(isStore(path) && ownStorePath(path)),
  };
};
const PLAIN = makePaths(undefined);
const PATHS = new Map(Object.entries(DIRS).map(([store, dir]) => [store, makePaths(dir)]));

export const pathsOf = (type: Pick<TypeInfo, 'store'> | null): CopyPaths => PATHS.get(type?.store ?? '') ?? PLAIN;

/** Whether only a type server writes the artifact's contents: its site has to take them from this computer. */
export const hasServerStore = (type: Pick<TypeInfo, 'store'> | null): boolean => pathsOf(type) !== PLAIN;

/**
 * How long the type server may take, ms. A workbook of 400,000 cells is joined in some 6 seconds here, and one of 100,000
 * in 2; the rest is for a slow or busy computer, and for a server that starts first.
 */
export const STORE_CALL_MS = 5 * 60_000;

/** Runs one of `STORE_ACTIONS` on the artifact's type server. */
export interface StoreActions {
  merge: (record: ArtifactRecord, request: StoreMergeRequest) => Promise<StoreMergeResult>;
  apply: (record: ArtifactRecord, request: StoreApplyRequest) => Promise<StoreApplyResult>;
}

const encoded = (files: FileTree): StoreFileMap => Object.fromEntries([...files].map(([path, bytes]) => [path, Buffer.from(bytes).toString('base64')]));

/** An installed type can bring a type server from before there were these actions. */
const known = <T>(call: Promise<T>, record: ArtifactRecord): Promise<T> =>
  call.catch((error: unknown) => {
    if ((error as OpenArtifactsError)?.code !== 'unknown_action') throw error;
    throw new OpenArtifactsError('unsupported', `The type ${record.type} is installed here in an older version, which cannot join what both sides changed. Update the type, then sync again.`, { status: 400 });
  });

/** Joins a store's files, which both sides changed. What differs and is not in `base` is asked about: nothing tells who changed it. */
export async function mergeStore(actions: StoreActions, record: ArtifactRecord, sides: { base: FileTree; local: FileTree; site: FileTree }, answers: readonly ConflictAnswer[]): Promise<MergeOutput> {
  const joined = await known(actions.merge(record, { base: encoded(sides.base), mine: encoded(sides.local), site: encoded(sides.site), answers: [...answers] }), record);
  return { files: new Map(Object.entries(joined.files).map(([path, content]) => [path, new Uint8Array(Buffer.from(content, 'base64'))])), merged: joined.merged, conflicts: joined.conflicts.map(({ words, ...conflict }) => (words ? { ...conflict, words: { base: words.base, local: words.mine, site: words.site } } : conflict)) };
}

/** Puts files that came from the site in the store's folder, all or none; false when one of them is not the one that was joined any more. */
export async function applyStore(actions: StoreActions, record: ArtifactRecord, files: StoreWrite[], site: string): Promise<boolean> {
  let answer: StoreApplyResult;
  try {
    answer = await known(actions.apply(record, { files, by: { id: 'site', name: site }, home: true }), record);
  } catch (error) {
    const { code } = error as OpenArtifactsError;
    if (code !== 'invalid_store' && code !== 'too_large') throw error;
    throw new OpenArtifactsError('invalid_store', `What ${site} has of ${artifactUrl(record.id)} could not be put in its folder here: ${(error as Error).message}`);
  }
  return !('refused' in answer);
}
