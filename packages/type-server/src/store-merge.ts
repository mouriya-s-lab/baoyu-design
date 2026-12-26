/**
 * Joining two versions of the files only this server writes, edited apart since they were the same: what the join of a
 * doc's folder (docs/merge.ts) and of a workbook's (sheets/merge.ts) share.
 */
import type { ConflictAnswer, StoreConflict } from '@openartifactsai/protocol';

/** Path (relative to the artifact, `doc/…`) → bytes. */
export type StoreFiles = ReadonlyMap<string, Uint8Array>;

export interface StoreMerge {
  /** The joined files; while conflicts are left, with this computer's version at each. */
  files: Map<string, Uint8Array>;
  /** Paths whose content is neither side's. */
  merged: string[];
  /** Those with no answer. */
  conflicts: StoreConflict[];
}

/** Which of the two versions stands. */
export type JoinSide = 'mine' | 'site';

type Json = Record<string, unknown>;
export const isRecord = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value);
export const sameBytes = (a: Uint8Array | undefined, b: Uint8Array | undefined): boolean => a === b || (!!a && !!b && a.length === b.length && Buffer.compare(a, b) === 0);

export function jsonOf(bytes: Uint8Array | undefined): Json | null {
  if (!bytes) return null;
  try {
    const value: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    return isRecord(value) ? value : null;
  } catch {
    return null;
  }
}

/** The bytes the stores write a value as. */
export const bytesOf = (value: unknown): Uint8Array => new TextEncoder().encode(`${JSON.stringify(value, null, 2)}\n`);

/** The files of a join as they come, and its conflicts. */
export class FilesJoin {
  protected readonly base: StoreFiles;
  protected readonly mine: StoreFiles;
  protected readonly site: StoreFiles;
  protected readonly answers: Map<string, JoinSide>;
  protected readonly files = new Map<string, Uint8Array>();
  protected readonly merged: string[] = [];
  protected readonly conflicts = new Map<string, StoreConflict>();

  constructor(base: StoreFiles, mine: StoreFiles, site: StoreFiles, answers: readonly ConflictAnswer[]) {
    this.base = base;
    this.mine = mine;
    this.site = site;
    this.answers = new Map(answers.flatMap(({ path, use }) => (use === 'both' ? [] : [[path, use] as const])));
  }

  protected joined(): StoreMerge {
    return { files: this.files, merged: this.merged, conflicts: [...this.conflicts.values()] };
  }

  /** The conflict's answer, when it takes it; without one it is noted, and this computer's version stands meanwhile. */
  protected decide(conflict: Omit<StoreConflict, 'offers'> & Partial<Pick<StoreConflict, 'offers'>>): JoinSide {
    // The answer that keeps what someone wrote stands first.
    const offers = conflict.offers ?? (conflict.kind === 'deleted-here' ? ['site', 'mine'] : ['mine', 'site']);
    const answer = this.answers.get(conflict.path);
    if (answer && offers.includes(answer)) return answer;
    const noted = this.conflicts.get(conflict.path);
    if (!noted) this.conflicts.set(conflict.path, { ...conflict, offers });
    else {
      if (noted.fields || conflict.fields) noted.fields = [...new Set([...(noted.fields ?? []), ...(conflict.fields ?? [])])];
      if (conflict.offers) noted.offers = conflict.offers;
    }
    return 'mine';
  }

  protected put(path: string, bytes: Uint8Array): void {
    this.files.set(path, bytes);
    if (!sameBytes(bytes, this.mine.get(path)) && !sameBytes(bytes, this.site.get(path))) this.merged.push(path);
  }

  /** A file taken from one side: the one that changed it. */
  protected whole(path: string): void {
    const [was, here, there] = [this.base.get(path), this.mine.get(path), this.site.get(path)];
    let taken = there;
    if (!sameBytes(here, there) && !sameBytes(was, here)) {
      if (sameBytes(was, there)) taken = here;
      else taken = this.decide({ path, kind: here ? (there ? 'changed' : was ? 'deleted-there' : 'changed') : 'deleted-here' }) === 'mine' ? here : there;
    }
    if (taken) this.files.set(path, taken);
  }
}
