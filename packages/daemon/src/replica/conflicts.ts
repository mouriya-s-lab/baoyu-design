/**
 * A local copy's conflicts: the three versions of each file under `_agent/conflicts/<path>/` (`base`, `local`, `site`),
 * for an agent to read, how many small ones are shown as one, and what the artifact's session is told of them. `_agent/`
 * never travels.
 */

import { isUtf8 } from 'node:buffer';
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, rmdirSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { REPLICA_TEXT_BYTES, artifactUrl, type ArtifactRecord, type ConflictChoice, type ConflictKind, type ReplicaConflict, type ReplicaSide, type ReplicaVersionText } from '@openartifactsai/protocol';
import { inside, writeFileAtomic } from '../paths.ts';
import { FileParts, SHEET_LOG, fileOf, partOf } from './parts.ts';
import { whenFree, type KeptConflict } from './store.ts';

const DIR = '_agent/conflicts';
const SIDES = ['base', 'local', 'site'] as const;

/** Why a path both sides changed differs, by who still has it. */
export const kindOf = (local: unknown, site: unknown): ConflictKind => (local === undefined || local === null ? 'deleted-here' : site === undefined || site === null ? 'deleted-there' : 'changed');

/** What a conflict about a whole file can be answered with, first what keeps the file where one side deleted it. */
export const offersOf = (kind: ConflictKind): ConflictChoice[] => (kind === 'deleted-here' ? ['site', 'mine'] : ['mine', 'site']);

export type Versions = Record<(typeof SIDES)[number], Uint8Array | null>;

/** Makes `dir` under `root`, moving aside a file that stands where a folder is needed (one kept while it was `live`). */
function makeRoom(root: string, dir: string): void {
  let at = root;
  for (const part of dir.split('/')) {
    at = join(at, part);
    let file = false;
    try {
      file = !statSync(at).isDirectory();
    } catch {
      /* not there */
    }
    if (!file) continue;
    let aside = `${at}.kept`;
    for (let n = 2; existsSync(aside); n++) aside = `${at}.kept-${n}`;
    whenFree(() => renameSync(at, aside));
  }
  mkdirSync(inside(root, dir), { recursive: true });
}

/** Writes the three versions of `path` and answers where each is; a side without one has no file. */
export function writeVersions(root: string, path: string, versions: Versions): ReplicaConflict['files'] {
  const dir = `${DIR}/${path}`;
  makeRoom(root, dir);
  const files: ReplicaConflict['files'] = { base: null, local: null, site: null };
  for (const side of SIDES) {
    const rel = `${dir}/${side}`;
    const bytes = versions[side];
    if (bytes) {
      whenFree(() => writeFileAtomic(inside(root, rel), bytes));
      files[side] = rel;
    } else whenFree(() => rmSync(inside(root, rel), { force: true }));
  }
  return files;
}

/** One of those files as text, or what `words` makes of it; `null` when it is not there. */
export function readVersion(root: string, file: string, words?: (bytes: Uint8Array) => string | null): ReplicaVersionText | null {
  let bytes: Buffer;
  try {
    bytes = readFileSync(inside(root, file));
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return null;
    throw error;
  }
  const text = words ? words(bytes) : bytes.length <= REPLICA_TEXT_BYTES && isUtf8(bytes) && !bytes.includes(0) ? bytes.toString('utf8') : null;
  const size = words ? Buffer.byteLength(text ?? '') : bytes.length;
  return { text: size <= REPLICA_TEXT_BYTES ? text : null, bytes: size };
}

/** Removes the versions of a conflict that is settled, and the folders they leave empty. */
export function removeVersions(root: string, path: string): void {
  try {
    const dir = inside(root, `${DIR}/${path}`);
    for (const side of SIDES) rmSync(join(dir, side), { force: true });
    const top = inside(root, DIR);
    for (let at = dir; at.startsWith(top); at = dirname(at)) {
      if (readdirSync(at).length) break;
      rmdirSync(at);
    }
  } catch {
    /* gone already, or held by a program: they are only copies */
  }
}

// ---- many small ones as one ----------------------------------------------------------------------------------------

/** A conflict as people see it, and the ones it stands for: itself, or the cells of a range. */
export interface ShownConflict {
  conflict: ReplicaConflict;
  of: KeptConflict[];
}

/** Cells of a sheet are shown one by one up to this many, and as the ranges they fill from there on: a paste makes hundreds. */
const CELLS_APART = 12;
const LOG = `${SHEET_LOG}#`;
/** `Budget!C7`, as a conflict in one cell is labelled. */
const CELL = /^(.*!)([A-Z]+)(\d+)$/s;

interface Cell {
  row: number;
  column: number;
  conflict: KeptConflict;
}
interface Block {
  top: number;
  bottom: number;
  left: number;
  right: number;
  cells: Cell[];
}

const columnOf = (letters: string): number => [...letters].reduce((n, letter) => n * 26 + letter.charCodeAt(0) - 64, 0);
const plain = ({ etags: _etags, words: _words, ...conflict }: KeptConflict): ReplicaConflict => conflict;

/** Cells as the rectangles they fill: the cells side by side in a row, and the rows below that are as wide. */
function blocksOf(cells: readonly Cell[]): Block[] {
  const done: Block[] = [];
  let open: Block[] = [];
  const rows = new Map<number, Cell[]>();
  for (const cell of cells) {
    const inRow = rows.get(cell.row);
    if (inRow) inRow.push(cell);
    else rows.set(cell.row, [cell]);
  }
  for (const [row, inRow] of [...rows].sort(([a], [b]) => a - b)) {
    const next: Block[] = [];
    for (const cell of inRow.sort((a, b) => a.column - b.column)) {
      const last = next.at(-1);
      if (last && last.right + 1 === cell.column) {
        last.right++;
        last.cells.push(cell);
      } else next.push({ top: row, bottom: row, left: cell.column, right: cell.column, cells: [cell] });
    }
    const above = open;
    open = next.map((block) => {
      const over = above.find((one) => one.bottom + 1 === row && one.left === block.left && one.right === block.right);
      if (!over) return block;
      over.bottom = row;
      over.cells.push(...block.cells);
      return over;
    });
    done.push(...above.filter((one) => !open.includes(one)));
  }
  return [...done, ...open];
}

/** The conflicts to show. Each range has a path of its own, which an answer names like any other ({@link conflictsAt}). */
export function shownConflicts(conflicts: readonly KeptConflict[]): ShownConflict[] {
  const sheets = new Map<string, Cell[]>();
  for (const conflict of conflicts) {
    const at = conflict.path.startsWith(LOG) && conflict.path.split('/').length === 4 ? CELL.exec(conflict.label ?? '') : null;
    if (!at) continue;
    const key = JSON.stringify([conflict.path.slice(LOG.length).split('/')[0], at[1], conflict.kind, conflict.fields, conflict.offers]);
    const cell = { row: Number(at[3]), column: columnOf(at[2]!), conflict };
    const inSheet = sheets.get(key);
    if (inSheet) inSheet.push(cell);
    else sheets.set(key, [cell]);
  }
  const ranges = new Map<KeptConflict, Block>();
  for (const cells of sheets.values()) if (cells.length > CELLS_APART) for (const block of blocksOf(cells)) if (block.cells.length > 1) for (const { conflict } of block.cells) ranges.set(conflict, block);
  const shown = new Set<Block>();
  return conflicts.flatMap((conflict): ShownConflict[] => {
    const block = ranges.get(conflict);
    if (!block) return [{ conflict: plain(conflict), of: [conflict] }];
    if (shown.has(block)) return [];
    shown.add(block);
    const [first, last] = [block.cells[0]!.conflict, block.cells.at(-1)!.conflict];
    const [[sheet, top, left], [, bottom, right]] = [first, last].map(({ path }) => path.slice(LOG.length).split('/')) as [string[], string[]];
    return [{
      conflict: { ...plain(conflict), path: `${LOG}${sheet}/cells/${top}..${bottom}/${left}..${right}`, label: `${first.label}:${CELL.exec(last.label!)!.slice(2).join('')}` },
      of: block.cells.map((cell) => cell.conflict),
    }];
  });
}

/** Answers every conflict left at once, where a conflict's path stands. */
export const EVERY_CONFLICT = 'all';

/** The conflicts an answer's path names, and how exactly it does (0: that very one). */
export function conflictsAt(path: string, conflicts: readonly KeptConflict[]): { of: KeptConflict[]; reach: number } {
  const exact = conflicts.filter((conflict) => conflict.path === path);
  if (exact.length) return { of: exact, reach: 0 };
  if (path === EVERY_CONFLICT) return { of: [...conflicts], reach: 3 };
  const range = shownConflicts(conflicts).find((shown) => shown.conflict.path === path);
  if (range) return { of: range.of, reach: 1 };
  return { of: conflicts.filter((conflict) => partOf(conflict.path) !== null && fileOf(conflict.path) === path), reach: 2 };
}

/** What a side has of a doc's or a workbook's conflict, in words; `null` when there are none, `''` when it has nothing there. */
export function wordsIn({ of }: ShownConflict, side: ReplicaSide, bytes: Uint8Array): string | null {
  const file = new FileParts(fileOf(of[0]!.path), bytes);
  const words = of.map(({ path, words: said }) => {
    if (said?.[side] !== undefined) return said[side];
    const version = file.version(partOf(path)!);
    return version ? version.text : '';
  });
  if (of.length === 1) return words[0]!;
  return words.map((text, k) => `${CELL.exec(of[k]!.label!)!.slice(2).join('')}: ${text ?? '…'}`).join('\n');
}

// ---- what is said of them ------------------------------------------------------------------------------------------

/** How many conflicts a sentence names. */
const NAMED = 5;

/** The conflicts in a sentence: the first few by name, the rest by number. */
export function conflictNames(conflicts: readonly ReplicaConflict[], name: (conflict: ReplicaConflict) => string = (conflict) => (partOf(conflict.path) !== null && conflict.label) || conflict.path, parted = ', '): string {
  const names = conflicts.slice(0, NAMED).map(name);
  return `${names.join(parted)}${conflicts.length > NAMED ? ` and ${conflicts.length - NAMED} more` : ''}`;
}

/** What an agent does to join a conflict by hand: the files of a doc or a workbook are not its to write. */
export const joinByHand = (conflicts: readonly ReplicaConflict[]): string => {
  const parts = conflicts.filter((conflict) => partOf(conflict.path) !== null).length;
  const inFiles = "write the joined file at the conflict's path";
  const inStore = "make the joined words or cells with the type's own actions, as you write any other (its files are never written directly)";
  return !parts ? inFiles : parts === conflicts.length ? inStore : `${inFiles}, or for a path with "#" ${inStore}`;
};

const bothChanged = (id: string): string => `(${artifactUrl(id)}) was changed both on this computer and on `;
/** Whether a message is a {@link conflictNote} of this artifact. */
export const isConflictNote = (text: string, id: string): boolean => text.startsWith('[Open Artifacts] ') && text.includes(bothChanged(id));

/** What the session is told of new conflicts. */
export function conflictNote(record: ArtifactRecord, host: string, conflicts: readonly ReplicaConflict[]): string {
  const what = conflictNames(conflicts, (c) => `${c.path}${c.label ? ` ("${c.label}")` : ''}${c.fields?.length ? ` [${c.fields.join(', ')}]` : ''}${c.kind === 'deleted-here' ? ', deleted here and changed there' : c.kind === 'deleted-there' ? ', changed here and deleted there' : ''}`, '; ');
  return (
    `[Open Artifacts] "${record.title}" ${bothChanged(record.id)}${host}, in ways that cannot be joined by themselves: ${what}. ` +
    `Nothing was sent and the folder is as you left it; its sync waits for an answer to each. The three versions of each file are under ${record.root}/${DIR}/<path>/ (base, local, site). ` +
    `Tell the person and ask which to keep, or join them yourself (${joinByHand(conflicts)}) and answer "mine": Artifact {action: "sync", url, answers: [{path, use: "mine" | "site" | "both"}]} (each conflict lists what it offers; the path "all" answers every one left).`
  );
}
