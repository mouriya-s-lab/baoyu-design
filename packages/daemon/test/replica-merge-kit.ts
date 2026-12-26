/** What the merge's tests share: artifacts written as file trees, seeded chance, and the checks every merge must pass. */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ConflictAnswer } from '@openartifactsai/protocol';
import type { FileTree, MergeConflict, MergeOutput } from '../src/replica/types.ts';
import { mergeFiles } from '../src/replica/merge/index.ts';

export type Json = Record<string, any>;
export type Tree = Map<string, Uint8Array>;

const encoder = new TextEncoder();
const decoder = new TextDecoder();
export const bytes = (text: string): Uint8Array => encoder.encode(text);
export const text = (tree: FileTree, file: string): string | undefined => (tree.has(file) ? decoder.decode(tree.get(file)) : undefined);
export const json = (tree: FileTree, file: string): any => (tree.has(file) ? JSON.parse(text(tree, file)!) : undefined);
/** A JSON file as its type writes it: a database document on one line, an index indented. */
export const written = (file: string, value: unknown): string => (file.startsWith('db/') ? `${JSON.stringify(value)}\n` : `${JSON.stringify(value, null, 2)}\n`);

/** A tree from file contents: a string as it is, any other value as JSON. */
export function tree(files: Record<string, unknown>): Tree {
  return new Map(Object.entries(files).map(([file, value]) => [file, value instanceof Uint8Array ? value : bytes(typeof value === 'string' ? value : written(file, value))]));
}

/** A copy of a tree with some files changed: a function edits the JSON in place, `null` deletes. */
export function edit(from: FileTree, changes: Record<string, unknown>): Tree {
  const out = new Map(from);
  for (const [file, change] of Object.entries(changes)) {
    if (change === null) out.delete(file);
    else if (typeof change === 'function') {
      const value = json(from, file);
      out.set(file, bytes(written(file, (change as (value: Json) => unknown)(value) ?? value)));
    } else out.set(file, tree({ [file]: change }).get(file)!);
  }
  return out;
}

export interface Sides {
  type: string;
  base: FileTree;
  local: FileTree;
  site: FileTree;
}

export const merge = (sides: Sides, answers?: ConflictAnswer[]): MergeOutput => mergeFiles(answers ? { ...sides, answers } : sides);
/** `path: fields` of each conflict, for one plain comparison. */
export const named = (conflicts: readonly MergeConflict[]): string[] => conflicts.map(({ path: file, kind, fields }) => `${kind} ${file}${fields ? ` [${fields.join(', ')}]` : ''}`);

export function sameTree(a: FileTree, b: FileTree, what: string): void {
  const files = (each: FileTree): Record<string, string> => Object.fromEntries([...each].sort(([x], [y]) => (x < y ? -1 : 1)).map(([file, content]) => [file, Buffer.from(content).toString('latin1')]));
  assert.deepEqual(files(a), files(b), what);
}

/** Joins two sides that have no conflict, checks the promises of every merge, and gives the joined tree. */
export function joined(sides: Sides): FileTree {
  const output = merge(sides);
  assert.deepEqual(named(output.conflicts), [], 'no conflict');
  converges(sides, output.files);
  return output.files;
}

/** Joining a joined tree with either side again changes nothing. */
export function converges(sides: Sides, files: FileTree): void {
  for (const again of [{ ...sides, site: files }, { ...sides, local: files }]) {
    const output = merge(again);
    assert.deepEqual(named(output.conflicts), [], 'the joined tree joins with either side again');
    sameTree(output.files, files, 'and says the same');
  }
}

/** Seeded chance (mulberry32): one seed gives one run. */
export class Chance {
  private state: number;
  constructor(seed: number) {
    this.state = seed >>> 0;
  }
  next(): number {
    this.state = (this.state + 0x6d2b79f5) >>> 0;
    let t = this.state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  }
  below(count: number): number {
    return Math.floor(this.next() * count);
  }
  pick<T>(list: readonly T[]): T {
    return list[this.below(list.length)]!;
  }
  id(): string {
    return Array.from({ length: 6 }, () => '0123456789abcdefghijklmnopqrstuvwxyz'[this.below(36)]).join('');
  }
}

const SAMPLES = fileURLToPath(new URL('../../../test-artifacts/', import.meta.url));

/** A sample artifact of the repository as a tree. */
export function sample(folder: string): Tree {
  const root = path.join(SAMPLES, folder);
  const out: Tree = new Map();
  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name.startsWith('.') || entry.name === '_agent' || entry.name === '_blobs' || entry.name === 'history') continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      // Text alone, without what a checkout on Windows adds to its line ends.
      else out.set(path.relative(root, full).split(path.sep).join('/'), bytes(fs.readFileSync(full, 'utf8').replaceAll('\r\n', '\n')));
    }
  };
  walk(root);
  return out;
}
