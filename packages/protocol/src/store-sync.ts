/**
 * How a sync of a local copy (replica.ts) handles the files only a type server writes: a doc's `doc/` and a workbook's
 * `sheet/`. The type server of the copy joins both sides' versions (`merge`, which writes nothing), and the type server
 * that holds a folder puts the result in it (`apply`): the site's when changes are sent, this computer's when they come
 * home. Both are reserved actions, run by the daemon and by the host itself: never an agent's `call`, nor a page's.
 */

import type { ConflictAnswer, ConflictChoice, ConflictKind } from './replica.ts';

export const STORE_ACTIONS = {
  /** {@link StoreMergeRequest} → {@link StoreMergeResult}. */
  merge: 'open-artifacts.store.merge',
  /** {@link StoreApplyRequest} → {@link StoreApplyResult}. */
  apply: 'open-artifacts.store.apply',
} as const;

/** Files by path (relative to the artifact, `doc/…` or `sheet/…`), as base64. */
export type StoreFileMap = Record<string, string>;

/**
 * The three versions of a store's files. Files of one copy alone (a doc's writing sessions and its versions) may be
 * left out: they are never joined.
 */
export interface StoreMergeRequest {
  /** What both sides last agreed on, as far as it is known. */
  base: StoreFileMap;
  mine: StoreFileMap;
  site: StoreFileMap;
  answers?: ConflictAnswer[];
}

/** A conflict inside a store. */
export interface StoreConflict {
  /**
   * The file, and after `#` the part of it: `doc/tabs/<tab>.json#<block>`, `doc/doc.json#tabs/<tab>`,
   * `sheet/edits.jsonl#<sheet>/<row>/<column>`. An answer names the whole of it.
   */
  path: string;
  kind: ConflictKind;
  label?: string;
  fields?: string[];
  offers: ConflictChoice[];
  /**
   * What a side has there, in words, where its files say it by ids only: a formula, a sheet's name. A side that is not
   * named has none here.
   */
  words?: { base?: string; mine?: string; site?: string };
}

export interface StoreMergeResult {
  /** The joined files; while conflicts are left, with this computer's version at each. */
  files: StoreFileMap;
  /** Paths whose content is neither side's. */
  merged: string[];
  /** Those with no answer. */
  conflicts: StoreConflict[];
}

/** One file to put in a store's folder. */
export interface StoreWrite {
  path: string;
  /** Its etag now (SHA-256 of the bytes, hex); `null`: there is no such file. */
  if_match: string | null;
  /** Base64; `null` deletes the file. */
  content: string | null;
}

export interface StoreApplyRequest {
  files: StoreWrite[];
  /** Who the versions this makes are by. */
  by: { id: string; name: string; agent?: true };
  /** The files come home from the site, which took them already: a lock on the doc does not keep them out. */
  home?: true;
}

/**
 * `refused`: files that are no longer what `if_match` says, with the etag they have; nothing was written then. A result
 * that is no valid store is refused as a whole too, with HTTP 422 and why.
 */
export type StoreApplyResult = { applied: true; files: { path: string; etag: string | null }[] } | { refused: { path: string; etag: string | null }[] };
