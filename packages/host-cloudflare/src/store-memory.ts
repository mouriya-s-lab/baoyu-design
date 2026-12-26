/**
 * Whether a joined doc or workbook fits in the memory of an artifact's object. An isolate has 128 MB for everything:
 * the code and the Sheets engine at rest (about 30 MB), and the files, the parsed edits and the engine's cells while a
 * push is put in place. Past that the platform stops the object, and the computer would send the same files again. So
 * what a push takes is estimated from the files themselves first, and one that takes too much is refused.
 *
 * What a workbook takes follows its cells and not its bytes: 1 MB of log is 4,000 edits of one cell each or 100,000
 * cells written at once. The numbers here were measured on the engine and in workerd, and lean to the high side.
 */
import { Buffer } from 'node:buffer';
import type { LinkWrite } from '@openartifactsai/protocol';

/** What one push may take. */
export const STORE_MEMORY_BYTES = 80_000_000;

/** A byte of a file: its text in the request, decoded and parsed. */
const PER_BYTE = 10;
/** A character of a tab as it is stored: a doc in memory is a list of characters, held as it was and as it becomes. */
const PER_TAB_CHARACTER = 160;
const PER_OPERATION = 1400;
const PER_CELL = 450;
const PER_FORMULA = 1400;
const PER_FORMATTED_CELL = 450;
const PER_ROW = 120;

const EDITS = 'sheet/edits.jsonl';
const TAB = /^doc\/tabs\/[^/]+\.json$/;

type Json = Record<string, unknown>;
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const record = (value: unknown): Json => (typeof value === 'object' && value !== null ? (value as Json) : {});
const number = (value: unknown): number => (typeof value === 'number' && value > 0 ? value : 0);

/** How many rows or columns runs name: `{base, first, count}`, or `{base, runs: [[first, count], …]}`. */
const linesOf = (runs: unknown): number =>
  list(runs).reduce<number>((sum, run) => sum + number(record(run).count) + list(record(run).runs).reduce<number>((all, pair) => all + number(list(pair)[1]), 0), 0);

/** What the engine takes for a log's edits. A line that does not read counts for nothing: the type server refuses the log. */
function logMemory(log: Buffer): number {
  let memory = 0;
  const sheets = new Map<unknown, { rows: number; columns: number; formatted: number }>();
  for (let from = 0; from < log.length && memory <= STORE_MEMORY_BYTES; ) {
    const end = log.indexOf(10, from);
    const line = log.toString('utf8', from, end < 0 ? log.length : end);
    from = end < 0 ? log.length : end + 1;
    let ops: unknown[];
    try {
      ops = list(record(JSON.parse(line)).ops);
    } catch {
      continue;
    }
    for (const value of ops) {
      const op = record(value);
      memory += PER_OPERATION;
      let sheet = sheets.get(op.sheetId);
      if (!sheet) sheets.set(op.sheetId, (sheet = { rows: 0, columns: 0, formatted: 0 }));
      if (op.kind === 'insertRows') {
        const rows = number(record(op.rows).count);
        sheet.rows += rows;
        memory += rows * PER_ROW;
      } else if (op.kind === 'insertColumns') {
        sheet.columns += number(record(op.columns).count);
      } else if (op.kind === 'setCells') {
        for (const cell of list(op.cells)) memory += record(record(cell).input).kind === 'formula' ? PER_FORMULA : PER_CELL;
        // In a grid a formula is an object, and an empty list is a place where no cell is set.
        for (const row of list(record(op.grid).inputs))
          for (const input of list(row)) if (!Array.isArray(input)) memory += typeof input === 'object' && input !== null ? PER_FORMULA : PER_CELL;
      } else if (op.kind === 'setCellFormats') {
        for (const format of list(op.formats)) sheet.formatted += linesOf(record(format).rows) * linesOf(record(format).columns);
      }
    }
  }
  // A cell formatted again takes no more: a sheet has at most the cells of its rows and columns.
  for (const { rows, columns, formatted } of sheets.values()) memory += Math.min(formatted, rows * columns) * PER_FORMATTED_CELL;
  return memory;
}

/** Why the files of a doc or a workbook that a computer joined take more memory than there is, or null. */
export function storeTooLarge(writes: readonly LinkWrite[]): string | null {
  const held = writes.filter((write): write is LinkWrite & { content: string } => write.content !== null);
  let memory = held.reduce((sum, { content }) => sum + Buffer.byteLength(content, 'base64') * PER_BYTE, 0);
  for (const { path, content } of held) {
    if (memory > STORE_MEMORY_BYTES) break;
    if (path === EDITS) memory += logMemory(Buffer.from(content, 'base64'));
    else if (TAB.test(path)) memory += Buffer.from(content, 'base64').toString('utf8').length * PER_TAB_CHARACTER;
  }
  if (memory <= STORE_MEMORY_BYTES) return null;
  const what = held.some(({ path }) => path === EDITS) ? 'workbook' : 'doc';
  return `This ${what} is too large for this site: putting it in place takes more memory than the site has for one artifact.`;
}
