/**
 * The part of a doc's or a workbook's file a conflict is about (`<file>#<part>`), read from the file alone: the daemon
 * has neither the Docs model nor the Sheets engine. Two things are asked of a part:
 *
 * - whether it changed, so an answer holds while somebody goes on writing elsewhere in the same tab or workbook. What
 *   this module cannot tell apart counts as changed: the person is asked once more, never taken at an old word;
 * - what it says, for the person who chooses: a paragraph's words, a cell's value.
 */

import { serverWrittenPath } from '@openartifactsai/protocol';
import { etagOf } from '../link-files.ts';

/** A workbook is the edits that made it, one after another. */
export const SHEET_LOG = 'sheet/edits.jsonl';

/** A conflict's path is a file's, but in a doc or a workbook: a file elsewhere may have a `#` in its name. */
export const partOf = (path: string): string | null => (serverWrittenPath(path) && path.includes('#') ? path.slice(path.indexOf('#') + 1) : null);
export const fileOf = (path: string): string => (partOf(path) === null ? path : path.slice(0, path.indexOf('#')));

/** A part as one side has it: `etag` changes when the part does; `text` is `null` where there are no words for it. */
export interface PartVersion {
  etag: string;
  text: string | null;
}

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value);
const listOf = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const digest = (value: unknown): string => etagOf(Buffer.from(JSON.stringify(value) ?? 'null'));

const parsed = (bytes: Uint8Array): unknown => {
  try {
    return JSON.parse(Buffer.from(bytes).toString('utf8'));
  } catch {
    return undefined;
  }
};

/** Reads the parts of one version of a file; what it parsed is kept for the next one. */
export class FileParts {
  private readonly path: string;
  private readonly bytes: Uint8Array;
  private json: unknown;
  /** The log's operations, the last one first. */
  private ops: Json[] | null = null;

  constructor(path: string, bytes: Uint8Array) {
    this.path = path;
    this.bytes = bytes;
  }

  /** `null`: this version of the file has no such part. */
  version(part: string): PartVersion | null {
    if (this.path === SHEET_LOG) return this.inLog(part);
    this.json ??= parsed(this.bytes);
    if (!isObject(this.json)) return { etag: etagOf(this.bytes), text: null };
    return this.path.startsWith('doc/tabs/') ? blockOf(this.json, part) : fieldOf(this.json, part);
  }

  /** A log says what a cell holds with the last edit that sets it, and anything else of a sheet with its last edit. */
  private inLog(part: string): PartVersion {
    this.ops ??= Buffer.from(this.bytes).toString('utf8').split('\n').flatMap((line) => {
      const edit = line ? parsed(Buffer.from(line)) : null;
      return isObject(edit) ? listOf(edit.ops).filter(isObject) : [];
    }).reverse();
    const [sheet = '', row = '', column = '', ...more] = part.split('/');
    const isCell = !more.length && LINE.test(row) && LINE.test(column);
    let value: unknown;
    let last: Json | null = null;
    for (const op of this.ops) {
      if (value !== undefined && last) break;
      if (isCell && op.kind === 'setCells') {
        if (op.sheetId === sheet) value ??= inputIn(op, row, column);
      } else if (op.sheetId === undefined || op.sheetId === sheet || !LINE.test(row)) last ??= op;
    }
    return { etag: digest([value, last]), text: isCell ? (value === undefined || value === NOTHING ? '' : wordsOf(value)) : null };
  }
}

/** A row's or a column's id: `<base>.<number>`. */
const LINE = /^[^.]+\.\d+$/;
/** What a cell that was emptied holds. */
const NOTHING = 'nothing';

/** What an operation sets a cell to; `undefined` when it does not. */
function inputIn(op: Json, row: string, column: string): unknown {
  if (Array.isArray(op.cells)) {
    const cell = op.cells.find((one) => isObject(one) && one.r === row && one.c === column) as Json | undefined;
    return cell && (cell.input ?? NOTHING);
  }
  const grid = isObject(op.grid) ? op.grid : {};
  const slots = listOf(listOf(grid.inputs)[placeIn(grid.rows, row)]);
  const at = placeIn(grid.columns, column);
  const slot = at < 0 ? undefined : slots[at];
  if (slot === undefined || (Array.isArray(slot) && !slot.length)) return undefined;
  return slot === null ? NOTHING : isObject(slot) ? slot : { value: slot };
}

/** Where a line stands in a grid's runs of numbers, -1 when it is not there. */
function placeIn(lines: unknown, id: string): number {
  const dot = id.lastIndexOf('.');
  const [base, n] = [id.slice(0, dot), Number(id.slice(dot + 1))];
  let place = 0;
  for (const line of listOf(lines)) {
    if (!isObject(line)) continue;
    for (const [first, count] of listOf(line.runs) as [number, number][]) {
      if (line.base === base && n >= first && n < first + count) return place + n - first;
      place += count;
    }
  }
  return -1;
}

/** A cell's input as it reads; a formula is kept by the ids of what it names, and has no words of its own here. */
function wordsOf(input: unknown): string | null {
  if (!isObject(input) || input.kind === 'formula') return null;
  if (['string', 'number', 'boolean'].includes(typeof input.value)) return String(input.value);
  if (typeof input.label === 'string') return input.label;
  const labels = [...listOf(input.options), ...listOf(input.users)].flatMap((one) => (isObject(one) && typeof one.label === 'string' ? [one.label] : []));
  if (labels.length) return labels.join(', ');
  return Array.isArray(input.paragraphs) ? input.paragraphs.map((one) => (isObject(one) ? runsOf(one.runs) : '')).join('\n') : null;
}

const runsOf = (runs: unknown): string => listOf(runs).map((run) => (isObject(run) && typeof run.text === 'string' ? run.text : '')).join('');

/** A block of a tab, with where it stands: a move is a change too. */
function blockOf(tab: Json, id: string): PartVersion | null {
  const find = (blocks: unknown[], parent: string): PartVersion | null => {
    for (const [k, block] of blocks.entries()) {
      if (!isObject(block)) continue;
      const before = blocks[k - 1];
      if (block.id === id) return { etag: digest([parent, isObject(before) ? before.id : null, block]), text: textOf(block) };
      const inside = find(listOf(block.children), String(block.id));
      if (inside) return inside;
    }
    return null;
  };
  return find(listOf(tab.blocks), '');
}

const textOf = (block: Json): string => (Array.isArray(block.children) ? block.children.map((child) => (isObject(child) ? textOf(child) : '')).join('\n') : runsOf(block.inline));

/** A field of a manifest: keys parted by `/`, and by `.` inside a field that is an object. */
function fieldOf(json: Json, part: string): PartVersion | null {
  let value: unknown = json;
  for (const key of part.split('/').flatMap((name, k) => (k ? [name] : name.split('.')))) {
    if (!isObject(value) || !Object.hasOwn(value, key)) return null;
    value = value[key];
  }
  return { etag: digest(value), text: isObject(value) || Array.isArray(value) ? JSON.stringify(value, null, 2) : String(value) };
}
