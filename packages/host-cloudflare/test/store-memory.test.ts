/** Which joined docs and workbooks an artifact's object takes (`src/store-memory.ts`): by what they hold, not by their bytes. */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { LinkWrite } from '@openartifactsai/protocol';
import { storeTooLarge } from '../src/store-memory.ts';

const file = (path: string, text: string): LinkWrite => ({ path, if_match: null, content: Buffer.from(text).toString('base64') });
const log = (...edits: unknown[][]): LinkWrite => file('sheet/edits.jsonl', edits.map((ops, i) => `${JSON.stringify({ revision: i + 1, v: 46, base: i, ops, by: 'agent', at: '2026-12-26T00:00:00.000Z' })}\n`).join(''));
const sheetId = 's1';
const lines = (count: number) => ({ base: 'b', first: 0, count });
const sheet = (rows: number, columns: number) => [
  { kind: 'insertSheet', sheetId, name: 'Sheet1', after: null },
  { kind: 'insertRows', sheetId, after: null, rows: lines(rows) },
  { kind: 'insertColumns', sheetId, after: null, columns: lines(columns) },
];
const grid = (rows: number, columns: number, input: unknown) => ({ kind: 'setCells', sheetId, grid: { rows: [{ base: 'b', runs: [[0, rows]] }], columns: [{ base: 'b', runs: [[0, columns]] }], inputs: Array.from({ length: rows }, () => Array(columns).fill(input)) } });
const typed = (n: number) => ({ kind: 'setCells', sheetId, cells: [{ r: `b.${n % 1000}`, c: `b.${n % 20}`, input: { kind: 'text', value: `typed ${n}` } }] });
const bold = (rows: unknown, columns = 20) => ({ kind: 'setCellFormats', sheetId, formats: [{ rows, columns: [lines(columns)], format: { font: { bold: true } } }] });
const size = ({ content }: LinkWrite): number => Buffer.byteLength(content!, 'base64');

describe('the memory a joined store takes', () => {
  it('a workbook is measured by its cells: a dense log is refused, a longer one of single edits is taken', () => {
    const dense = log(sheet(10_000, 20), [grid(10_000, 20, 5)]);
    const long = log(sheet(1000, 20), ...Array.from({ length: 12_000 }, (_, n) => [typed(n)]));
    assert.ok(size(long) > 3 * size(dense));
    assert.match(storeTooLarge([dense])!, /workbook is too large/);
    assert.equal(storeTooLarge([long]), null);
    assert.equal(storeTooLarge([log(sheet(4000, 20), [grid(4000, 20, 5)])]), null);
  });

  it('formulas take more than values, and places where no cell is set take nothing', () => {
    assert.equal(storeTooLarge([log(sheet(4000, 20), [grid(4000, 20, 'a')])]), null);
    assert.match(storeTooLarge([log(sheet(4000, 20), [grid(4000, 20, { f: 0 })])])!, /workbook/);
    assert.equal(storeTooLarge([log(sheet(10_000, 20), [grid(10_000, 20, [])])]), null);
    assert.match(storeTooLarge([log(sheet(4000, 20), Array.from({ length: 4 }, () => ({ kind: 'setCells', sheetId, cells: Array.from({ length: 15_000 }, (_, n) => ({ r: `b.${n}`, c: 'b.0', input: { kind: 'formula', formula: {} } })) })))])!, /workbook/);
  });

  it('a short edit that reaches many cells or rows counts for all of them, and the same cells once', () => {
    assert.match(storeTooLarge([log(sheet(20_000, 20), [bold([lines(20_000)])])])!, /workbook/);
    assert.match(storeTooLarge([log(sheet(20_000, 20), [bold([{ base: 'b', runs: [[0, 9000], [9500, 9000]] }])])])!, /workbook/);
    assert.equal(storeTooLarge([log(sheet(1000, 20), ...Array.from({ length: 200 }, () => [bold([lines(1000)])]))]), null);
    assert.match(storeTooLarge([log(sheet(1_000_000, 20))])!, /workbook/);
  });

  it('a file past what the room reads is refused unread, and one that does not read is left to the type server', () => {
    assert.match(storeTooLarge([file('sheet/edits.jsonl', ' '.repeat(9_000_000))])!, /workbook/);
    for (const text of ['', 'no JSON\n', '{"ops":7}\n', '[]\nnull\n', '{"ops":[null,7,{"kind":"setCells","cells":[null],"grid":{"inputs":[7]}},{"kind":"insertRows"},{"kind":"setCellFormats","formats":[null]}]}']) assert.equal(storeTooLarge([file('sheet/edits.jsonl', text)]), null, text);
  });

  it('a doc is measured by the characters of the tabs that arrive, together', () => {
    const tab = (id: string, text: string) => file(`doc/tabs/${id}.json`, JSON.stringify({ rev: 1, blocks: [text] }));
    assert.equal(storeTooLarge([tab('a', 'word '.repeat(50_000))]), null);
    // Three bytes each: as many characters, and as much memory.
    assert.equal(storeTooLarge([tab('a', '\u5b57'.repeat(250_000))]), null);
    assert.match(storeTooLarge([tab('a', 'word '.repeat(50_000)), tab('b', 'word '.repeat(50_000))])!, /doc is too large/);
    assert.equal(storeTooLarge([{ path: 'doc/tabs/a.json', if_match: 'x', content: null }, file('doc/doc.json', '{}')]), null);
  });
});
