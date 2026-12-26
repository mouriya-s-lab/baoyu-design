/**
 * An artifact published to a site, as this computer works with it.
 *
 * - `live`: the site has the editable page. The daemon keeps an event stream open, brings changes home as they happen
 *   and pushes the folder's changes at once; the artifact's address here leads to the site.
 * - `local`: this computer has a whole copy, edited here like an artifact that is not published. The daemon asks the
 *   site for nothing while the copy is only being worked on. A sync joins both sides: it reads what changed there,
 *   merges it with what changed here since the last sync (three ways: the last synced contents, here, there), and sends
 *   the result back in one write that goes through whole or not at all.
 *
 * What both sides changed in a way that cannot be joined is a conflict. The artifact's sync then waits, with nothing
 * sent, until each conflict has an answer; the copy stays editable and other artifacts sync on.
 *
 * The daemon answers these over its own API ({@link REPLICA_ROUTES}); `Artifact {action: "sync"}` and
 * `open-artifacts sync` give the same views.
 */

import type { RemoteErrorCode } from './library.ts';

/** How this computer works with a published artifact. */
export type ReplicaMode = 'live' | 'local';

/** Which version a conflict takes: this computer's, the site's, or both (each kept as an item of its own). */
export type ConflictChoice = 'mine' | 'site' | 'both';

/**
 * Why a path could not be joined: both sides changed it (`changed`), it was deleted here and changed there
 * (`deleted-here`), or changed here and deleted there (`deleted-there`).
 */
export type ConflictKind = 'changed' | 'deleted-here' | 'deleted-there';

/** One thing both sides changed. */
export interface ReplicaConflict {
  /**
   * The file, relative to the artifact folder, and after `#` the part of it where a doc or a workbook has the conflict
   * (`doc/tabs/<tab>.json#<block>`, `sheet/edits.jsonl#<sheet>/<row>/<column>`; `<first>..<last>` for a range of cells).
   * An answer names the whole of it.
   */
  path: string;
  kind: ConflictKind;
  /** What the person calls it (a slide's or a board's title, "Title"), one line; absent when only the path is known. */
  label?: string;
  /** For a JSON document: the fields both sides gave different values, as dotted paths (`boards.Main.dc.html.x`). */
  fields?: string[];
  /** The answers it takes, the safest first. `both` only where a second item can stand beside the first. */
  offers: ConflictChoice[];
  /**
   * The three versions as files, relative to the artifact folder (`_agent/conflicts/<path>/base`, `local`, `site`), for
   * an agent to read and join by hand; `null` where that side has no such file. A path with a part has those of its file.
   */
  files: { base: string | null; local: string | null; site: string | null };
}

/**
 * Where the copy stands: `synced` (nothing waits here, nothing newer is known there), `changed` (something here is not
 * on the site), `behind` (the site has something newer, nothing here waits), `syncing`, `conflict` (waits for answers),
 * `offline` (the site did not answer the last time), `signed_out` (sign in again), `failed` (any other refusal).
 */
export type ReplicaState = 'synced' | 'changed' | 'behind' | 'syncing' | 'conflict' | 'offline' | 'signed_out' | 'failed';

/**
 * Why an artifact stays `live`: its site is too old for local copies of its type (`site`: Docs and Sheets need
 * `hello.features.stores`), or its type keeps its contents on the site (`type`, which only an older daemon says).
 */
export type LocalRefusal = 'type' | 'site';

/** A published artifact's copy on this computer. */
export interface ReplicaStatus {
  id: string;
  /** The site: its name in this computer's settings, the name a person reads, and the artifact's address there. */
  site: string;
  siteName: string;
  url: string;
  mode: ReplicaMode;
  /** Only for `mode: "live"`: why it cannot be `local`, or `null` when it can. */
  localRefusal: LocalRefusal | null;
  /** `live` was turned on from `local` and goes back by itself once the artifact's pages were closed for a while. */
  returnsToLocal?: true;
  state: ReplicaState;
  /** How many files here are not on the site yet. */
  changes: number;
  /** The site is known to have changes that are not here. */
  incoming: boolean;
  /** When both sides last matched, ISO; `null` before the first time. */
  syncedAt: string | null;
  conflicts: ReplicaConflict[];
  /** Why the last sync failed, in English, with its code; `null` when it did not. */
  error: { code: RemoteErrorCode; message: string } | null;
  /** `sharing.sync`: whether syncs start by themselves. */
  policy: 'auto' | 'manual';
}

/** What a sync did. Paths are relative to the artifact folder. */
export interface ReplicaSyncResult {
  status: ReplicaStatus;
  /** Files the site took from here, files brought home, and files where both sides' changes were joined. */
  sent: string[];
  received: string[];
  merged: string[];
  /** Comments and requests the site had for the artifact's agent, handed over. */
  delivered: number;
}

/** An answer to a conflict, or to many at once. */
export interface ConflictAnswer {
  /** A conflict's path; a file's, for every conflict in it; or `all`, for every one left. The ones that do not take `use` stay. */
  path: string;
  use: ConflictChoice;
}

/** The version of a conflict to read: the last synced one, this computer's, or the site's. */
export type ReplicaSide = 'base' | 'local' | 'site';

/** One version of a conflict's file, to read in a page. */
export interface ReplicaVersionText {
  /** `null` when it is not text (UTF-8), or longer than {@link REPLICA_TEXT_BYTES}. */
  text: string | null;
  /** The file's size. */
  bytes: number;
}

/** The longest version of a conflict a page is given as text, bytes. */
export const REPLICA_TEXT_BYTES = 256 * 1024;

/** The daemon's routes, after `/api/open-artifacts.`. All take `?id=` or `{id}`; writes are the person's or their agent's. */
export const REPLICA_ROUTES = {
  /** `GET ?id=` → {@link ReplicaStatus}; 404 `not_found` for an artifact that is not published. Asks the site nothing. */
  status: 'artifacts.sync',
  /** `POST {id, answers?}` → {@link ReplicaSyncResult}: syncs now, first applying the {@link ConflictAnswer}s given. */
  sync: 'artifacts.sync',
  /**
   * `POST {id, mode}` → {@link ReplicaStatus}. To `live` it syncs first and is refused (409 `conflict`) while a conflict
   * waits; to `local` it brings the site's version home first. 400 `unsupported` with why when it cannot be `local`.
   */
  mode: 'artifacts.sync.mode',
  /**
   * `GET ?id=&path=&side=base|local|site` → {@link ReplicaVersionText}: one version of a waiting conflict (its
   * {@link ReplicaConflict.files}; for a part of a file, the words or cells it is about), for the page to show side by
   * side. 404 `not_found` when that conflict is gone or that side has no file.
   */
  version: 'artifacts.sync.version',
  /** `POST {link}` → `{id, url, created}`: a copy here of one of the person's own artifacts on a connected site. */
  pull: 'artifacts.pull',
} as const;

/** The daemon's event when a {@link ReplicaStatus} changed: `{type, id, status}` on the library's and the page's events. */
export const REPLICA_EVENT = 'artifacts/sync';

/** `sharing.syncEvery`: 0 is off; else minutes between checks of a site in the background. */
export const SYNC_EVERY_MIN = 5;
export const SYNC_EVERY_MAX = 1440;
