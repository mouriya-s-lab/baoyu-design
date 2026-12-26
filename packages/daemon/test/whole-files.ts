/**
 * A merge that joins nothing inside a file: a file one side changed is that side's, one both changed is a conflict. For
 * the tests of what a sync does with files whose contents do not matter.
 */

import { kindOf, offersOf } from '../src/replica/conflicts.ts';
import type { FileTree, MergeConflict, MergeFiles } from '../src/replica/types.ts';

const same = (a: Uint8Array | undefined, b: Uint8Array | undefined): boolean => (a && b ? a.byteLength === b.byteLength && Buffer.compare(a, b) === 0 : a === b);

export const wholeFiles: MergeFiles = ({ base, local, site, answers }) => {
  const files = new Map<string, Uint8Array>();
  const conflicts: MergeConflict[] = [];
  const take = (path: string, from: FileTree): void => {
    const bytes = from.get(path);
    if (bytes) files.set(path, bytes);
  };
  for (const path of [...new Set([...local.keys(), ...site.keys()])].sort()) {
    const [b, l, s] = [base.get(path), local.get(path), site.get(path)];
    if (same(l, s) || same(s, b)) take(path, local);
    else if (same(l, b)) take(path, site);
    else {
      const use = answers?.find((answer) => answer.path === path)?.use;
      take(path, use === 'site' ? site : local);
      const kind = kindOf(l, s);
      if (use !== 'site' && use !== 'mine') conflicts.push({ path, kind, offers: offersOf(kind) });
    }
  }
  return { files, merged: [], conflicts };
};
