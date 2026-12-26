/**
 * A template's starter folder on disk: which bases take one, and its files by the package's path rules. Apart from
 * `templates.ts` so that `types check` (`template-check.ts`) reads it without the rest.
 */

import { lstatSync, readdirSync, realpathSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { starterFolderOf } from '@openartifactsai/protocol';
import type { TypeInfo } from './types.ts';

/**
 * The bases whose starter is copied in as files: their artifacts are folders of files an agent writes (a deck's and a
 * canvas's `project/`, a design system's, a page's `index.html`). `docs` keeps its doc in a store its server writes:
 * its starter is one Markdown file, which `docsStarter` (templates.ts) hands to the docs type's `create`. The other bases
 * (sheets, whiteboard, data, motion) take no starter: their templates work through their `SKILL.md` alone.
 */
export const FILE_STARTER_BASES: readonly string[] = Object.freeze(['slides', 'design', 'design-system', 'page']);

/** Every base whose starter a new artifact gets: {@link FILE_STARTER_BASES} and `docs` (one Markdown file). */
export const STARTER_BASES: readonly string[] = Object.freeze([...FILE_STARTER_BASES, 'docs']);

/**
 * The files of a template's starter for `base`, relative to that folder with `/`: by the package's path rules (no dot
 * file or folder, no link followed, nothing outside the type folder). Empty when it has no such folder.
 */
export function starterFiles(type: Pick<TypeInfo, 'dir' | 'declaredBase' | 'starter'>, base: string): { dir: string; files: string[] } {
  const dir = join(type.dir, ...starterFolderOf({ base: type.declaredBase, ...(type.starter ? { starter: type.starter } : {}) }, base).split('/'));
  const files: string[] = [];
  try {
    // The starter folder itself must be a real folder inside the type folder (not a link that leads elsewhere).
    if (!lstatSync(dir).isDirectory()) return { dir, files };
    const real = realpathSync(dir);
    const top = realpathSync(type.dir);
    if (real !== top && !real.startsWith(`${top}${sep}`)) return { dir, files };
  } catch {
    return { dir, files };
  }
  const walk = (folder: string): void => {
    for (const name of readdirSync(folder).sort()) {
      if (name.startsWith('.')) continue;
      const full = join(folder, name);
      const st = lstatSync(full);
      if (st.isDirectory()) walk(full);
      else if (st.isFile()) files.push(relative(dir, full).split(sep).join('/'));
    }
  };
  walk(dir);
  return { dir, files };
}

