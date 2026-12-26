/**
 * What the parts of syncing a local copy say to each other: the merge (`merge/`, no I/O), the service that keeps copies
 * and syncs them ({@link Replicas}), and the daemon's routes, tools and command line, which only call the service.
 */

import type {
  ArtifactRecord,
  ConflictAnswer,
  ConflictKind,
  ConflictChoice,
  LocalRefusal,
  ReplicaMode,
  ReplicaSide,
  ReplicaStatus,
  ReplicaSyncResult,
  ReplicaVersionText,
} from '@openartifactsai/protocol';

// ---- the merge -----------------------------------------------------------------------------------------------------

/** One side's files: path → bytes. Only paths a sync carries (`linkSynced`), without `_blobs/`; `doc/` and `sheet/` are joined apart (`stores.ts`). */
export type FileTree = ReadonlyMap<string, Uint8Array>;

/** The artifact's stores as the merge knows them: how a path is joined goes by its type's own format. */
export interface MergeInput {
  /** The artifact's type id (`slides`, `whiteboard`…), or `page`; an installed type's own id is joined by the general rules. */
  type: string;
  /** The contents both sides last agreed on. A path missing here was made since, on either side. */
  base: FileTree;
  /** This computer's files now, and the site's files now. */
  local: FileTree;
  site: FileTree;
  /** Answers to conflicts an earlier merge of these same inputs found. */
  answers?: readonly ConflictAnswer[];
}

/** A conflict as the merge finds it; the service adds where the three versions were written. */
export type ConflictWords = { base?: string; local?: string; site?: string };

export interface MergeConflict {
  path: string;
  kind: ConflictKind;
  label?: string;
  fields?: string[];
  offers: ConflictChoice[];
  /** What a side has there, in words, where its file does not say it. */
  words?: ConflictWords;
}

export interface MergeOutput {
  /**
   * The joined files: what both sides hold once the sync is done. With conflicts left it is what could be joined, with
   * this computer's version at each conflict; nothing of it may be written or sent then.
   */
  files: Map<string, Uint8Array>;
  /** Paths whose content is neither side's: both sides' changes are in it. */
  merged: string[];
  /** Conflicts without an answer. Empty: the merge is complete. */
  conflicts: MergeConflict[];
}

/**
 * Joins both sides' changes. Pure and deterministic. For all inputs without conflicts, with `M = merge(B, L, S).files`:
 * `merge(B, L, M)` and `merge(B, M, S)` give `M` again (a sync cut off half way can be repeated), and swapping `L` and
 * `S` gives the same content but for documented tie-breaks (order of two inserts at one place, a renumbered comment).
 * A change of either side is in `files` or in `conflicts`: never in neither.
 */
export type MergeFiles = (input: MergeInput) => MergeOutput;

// ---- the service ---------------------------------------------------------------------------------------------------

/** Why a sync starts: it decides whether one that found nothing is worth another request. */
export type SyncReason = 'asked' | 'opened' | 'turn' | 'closed' | 'quiet' | 'timer' | 'publish' | 'mode' | 'restart';

/** What the daemon tells the service, and asks of it. Every method takes a published artifact's id. */
export interface Replicas {
  /** Whether the artifact is worked on here (`mode: "local"`): its address, tools and comments are this computer's. */
  isLocal(record: Pick<ArtifactRecord, 'remote'> | null | undefined): boolean;
  /** Its status, or `null` when it is not published. Asks the site nothing. */
  status(id: string): ReplicaStatus | null;
  /** Why it cannot be `local`, or `null`. */
  refusal(record: ArtifactRecord): LocalRefusal | null;
  /**
   * Syncs now, joining a sync under way; `answers` settles conflicts first ({@link ConflictAnswer}). Resolves with what was done also when the
   * sync ends in a conflict or fails (`result.status`); throws only for a wrong request (`not_found`, an answer to a
   * path that is no conflict: `invalid_argument`).
   */
  sync(id: string, options?: { reason?: SyncReason; answers?: ConflictAnswer[] }): Promise<ReplicaSyncResult>;
  /** One side of a conflict as text, `null` when that conflict is gone or that side has no file. */
  version(id: string, path: string, side: ReplicaSide): ReplicaVersionText | null;
  /** Changes the mode ({@link ReplicaStatus}); throws `unsupported`, or `conflict` while one waits. */
  setMode(id: string, mode: ReplicaMode, options?: { returnsToLocal?: boolean }): Promise<ReplicaStatus>;
  /** A copy here of one of the person's own artifacts on a connected site, by its link. `created: false`: it was here. */
  pull(link: string): Promise<{ id: string; created: boolean }>;

  // What happened, for `sharing.sync: "auto"`. Each returns at once; a sync it starts runs in the background.
  /** The person opened its page, or an agent's session came to it: ask the site whether anything is new. */
  opened(id: string): void;
  /** A person changed these files on a page here: they are sent as the person's, not the agent's. */
  edited(id: string, paths: readonly string[]): void;
  /** Its owner's agent ended a turn. */
  turnEnded(id: string): void;
  /** The last of its pages closed, or (`open: true`) one is open again. */
  pages(id: string, open: boolean): void;
  /** A change of the status of any artifact (at most a few a second each). */
  onStatus(listener: (status: ReplicaStatus) => void): () => void;
  /** Whether something still has to be sent by itself (the daemon stays up for it). */
  busy(): boolean;
  close(): void;
}
