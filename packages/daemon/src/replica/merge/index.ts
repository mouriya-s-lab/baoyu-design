/**
 * Joins the changes two sides made to one artifact's files since they last agreed: this computer's (`local`, `mine`
 * here) and the site's. No I/O, no clock, no chance: the same inputs give the same output.
 *
 * Three rules hold for everything:
 *
 * - What only one side changed is that side's, deletions too, byte for byte.
 * - What both changed is joined as far as the type's own format allows, and the joined files always fit together: an
 *   index names every file it should and no other. What cannot be joined is a conflict that names the file and, in a
 *   JSON document, the fields.
 * - Joining the result with either side again gives the result.
 *
 * Swapping the sides gives the same content but for three ties, where the site goes first or keeps what it has: the
 * lines of two edits of the same words on a board, a comment number two new threads took, and this computer's version
 * where a conflict has no answer yet. Two inserts at one place are ordered by their ids, the same way on both sides.
 */

import type { MergeFiles, MergeOutput, FileTree } from '../types.ts';
import { joinComments } from './comments.ts';
import { joinData } from './data.ts';
import { joinDesign } from './design.ts';
import { joinDesignSystem } from './design-system.ts';
import { sameBytes } from './json.ts';
import { joinMotion } from './motion.ts';
import { Plan } from './plan.ts';
import { joinSlides } from './slides.ts';
import { joinWhiteboard } from './whiteboard.ts';

/** How the files of each built-in type are joined; a type that is not here (a page, an installed type) by the general rules alone. */
const TYPES: Readonly<Record<string, (plan: Plan) => void>> = {
  slides: joinSlides,
  design: joinDesign,
  'design-system': joinDesignSystem,
  whiteboard: joinWhiteboard,
  motion: joinMotion,
  data: joinData,
};

/** A document of the artifact's database, whatever the type. */
const DATABASE = /^db\/.+\.json$/;

const sameTree = (a: FileTree, b: FileTree): boolean => a.size === b.size && [...a].every(([path, bytes]) => sameBytes(bytes, b.get(path)));
const whole = (tree: FileTree): MergeOutput => ({ files: new Map(tree), merged: [], conflicts: [] });

export const mergeFiles: MergeFiles = (input) => {
  if (sameTree(input.local, input.site) || sameTree(input.site, input.base)) return whole(input.local);
  if (sameTree(input.local, input.base)) return whole(input.site);
  const plan = new Plan(input);
  joinComments(plan);
  if (Object.hasOwn(TYPES, input.type)) TYPES[input.type]!(plan);
  for (const path of plan.left()) {
    if (DATABASE.test(path)) plan.joinDocument(path);
    else plan.joinFile(path);
  }
  return plan.output();
};
