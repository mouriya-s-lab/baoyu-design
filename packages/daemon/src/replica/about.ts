/**
 * What an artifact is called and what its page may use, joined between a local copy and its site. No file a sync carries
 * holds them: the title travels by `link.rename` and the manifest, a page's capabilities by `link.capabilities` and the
 * `artifact` event. Where both sides changed one, they are one conflict, under the name of the file that holds them in
 * an archive ({@link ABOUT_PATH}).
 */

import type { ConflictAnswer } from '@openartifactsai/protocol';
import type { MergeConflict } from './types.ts';

/** The path that conflict is answered by. */
export const ABOUT_PATH = '.artifact.json';

export type Capabilities = Record<string, unknown>;

/** One side's title and capabilities; `capabilities` is absent for a type that has none. */
export interface About {
  title: string;
  capabilities?: Capabilities;
}

/** Whether two JSON values are the same, keys in any order. */
export function sameJson(a: unknown, b: unknown): boolean {
  const norm = (v: unknown): unknown =>
    Array.isArray(v) ? v.map(norm) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, norm((v as Record<string, unknown>)[k])])) : v;
  return JSON.stringify(norm(a)) === JSON.stringify(norm(b));
}

export const aboutText = (about: Partial<About>): Uint8Array => Buffer.from(`${JSON.stringify(about, null, 2)}\n`);

/**
 * Joins them. `base`: what both sides last agreed on, a field left out where that is not known. Where both sides changed
 * a field, `answer` decides, or it is the conflict and this computer's stands in `about` meanwhile.
 */
export function joinAbout(base: Partial<About>, local: About, site: About, answer?: ConflictAnswer['use']): { about: About; conflict: MergeConflict | null } {
  const fields: string[] = [];
  const pick = <T>(name: string, b: T | undefined, l: T, s: T): T => {
    if (sameJson(l, s) || (b !== undefined && sameJson(s, b))) return l;
    if (b !== undefined && sameJson(l, b)) return s;
    if (answer !== 'mine' && answer !== 'site') fields.push(name);
    return answer === 'site' ? s : l;
  };
  const title = pick('title', base.title, local.title, site.title);
  const capabilities = local.capabilities && site.capabilities ? pick('capabilities', base.capabilities, local.capabilities, site.capabilities) : local.capabilities;
  return {
    about: { title, ...(capabilities ? { capabilities } : {}) },
    conflict: fields.length ? { path: ABOUT_PATH, kind: 'changed', label: fields.length > 1 ? 'Title and capabilities' : fields[0] === 'title' ? 'Title' : 'Capabilities', fields, offers: ['mine', 'site'] } : null,
  };
}
