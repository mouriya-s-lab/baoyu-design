/**
 * The files of a local copy's conflicts: the three versions of each path under `_agent/conflicts/<path>/` (`base`,
 * `local`, `site`), for an agent to read, and what the artifact's session is told of them. `_agent/` never travels.
 */

import { existsSync, mkdirSync, readdirSync, renameSync, rmSync, rmdirSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { artifactUrl, type ArtifactRecord, type ConflictChoice, type ConflictKind, type ReplicaConflict } from '@openartifactsai/protocol';
import { inside, writeFileAtomic } from '../paths.ts';
import { whenFree } from './store.ts';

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

/** What the session is told of new conflicts. */
export function conflictNote(record: ArtifactRecord, host: string, conflicts: readonly ReplicaConflict[]): string {
  const what = conflicts.map((c) => `${c.path}${c.label ? ` ("${c.label}")` : ''}${c.fields?.length ? ` [${c.fields.join(', ')}]` : ''}${c.kind === 'deleted-here' ? ', deleted here and changed there' : c.kind === 'deleted-there' ? ', changed here and deleted there' : ''}`).join('; ');
  return (
    `[Open Artifacts] "${record.title}" (${artifactUrl(record.id)}) was changed both on this computer and on ${host}, in ways that cannot be joined by themselves: ${what}. ` +
    `Nothing was sent and the folder is as you left it; its sync waits for an answer to each. The three versions of each are under ${record.root}/${DIR}/<path>/ (base, local, site). ` +
    `Tell the person and ask which to keep, or join them yourself in the folder's own file and answer "mine": Artifact {action: "sync", url, answers: [{path, use: "mine" | "site" | "both"}]} (each conflict lists what it offers).`
  );
}
