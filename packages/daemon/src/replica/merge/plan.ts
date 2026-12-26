/**
 * One merge as it is worked out: the three trees, the answers, the joined files and the conflicts found so far. Each
 * type's join (`slides.ts`, `design.ts`…) takes the paths it knows; `index.ts` joins the rest by the general rules.
 */

import type { ConflictChoice } from '@openartifactsai/protocol';
import type { FileTree, MergeConflict, MergeInput, MergeOutput } from '../types.ts';
import { alike, fieldNames, joinValue, type FieldJoin, type Shape } from './fields.ts';
import { compareText, eitherBytes, encode, isObject, parseObject, sameBytes, type JsonObject } from './json.ts';

export type Side = 'mine' | 'site';
export const SIDES: readonly Side[] = ['mine', 'site'];
export const otherSide = (side: Side): Side => (side === 'mine' ? 'site' : 'mine');

/** What decides a file or an item both sides may have changed: one side's version, both joined, or both kept. */
export type Decision = Side | 'join' | 'both';

/** A conflict's offers, the safest first: both versions, then the one that keeps something over the one that deletes it. */
const EDIT_OFFERS: readonly ConflictChoice[] = ['mine', 'site'];
const COPY_OFFERS: readonly ConflictChoice[] = ['both', 'mine', 'site'];
const DELETED_OFFERS: Readonly<Record<'deleted-here' | 'deleted-there', readonly ConflictChoice[]>> = {
  'deleted-here': ['site', 'mine'],
  'deleted-there': ['mine', 'site'],
};

/** A one-line label of at most 80 characters, or none. */
export function labelOf(text: string | undefined): string | undefined {
  const line = text?.replace(/\s+/g, ' ').trim();
  if (!line) return undefined;
  const chars = [...line];
  return chars.length > 80 ? `${chars.slice(0, 79).join('').trimEnd()}…` : line;
}

/** How a JSON document is written: its type's own way. */
export type WriteJson = (value: JsonObject) => string;
/** A database document (`db/**`), as the page's store writes it. */
export const writeCompact: WriteJson = (value) => `${JSON.stringify(value)}\n`;
/** An index a person or an agent also reads. */
export const writeIndented: WriteJson = (value) => `${JSON.stringify(value, null, 2)}\n`;

export interface DocumentRules {
  shape?: Shape;
  write?: WriteJson;
  label?: string | undefined;
  /** Decides fields already covered by another conflict (see {@link FieldJoin}). */
  decided?: FieldJoin['decided'];
  /** What a field is called in the file, where the join has it under another name. */
  named?: (path: string) => string;
  /** Fields in conflict only for another answer to another conflict (see {@link everyWay}). */
  also?: readonly string[] | undefined;
}

export class Plan {
  readonly type: string;
  readonly base: FileTree;
  readonly mine: FileTree;
  readonly site: FileTree;
  /** Every path of the three trees, sorted. */
  readonly paths: readonly string[];
  private readonly out = new Map<string, Uint8Array>();
  private readonly settled = new Set<string>();
  private readonly conflicts = new Map<string, MergeConflict>();
  private readonly asked = new Set<string>();
  private readonly answers: ReadonlyMap<string, ConflictChoice>;

  constructor(input: MergeInput) {
    this.type = input.type;
    this.base = input.base;
    this.mine = input.local;
    this.site = input.site;
    this.paths = [...new Set([...input.base.keys(), ...input.local.keys(), ...input.site.keys()])].sort(compareText);
    this.answers = new Map((input.answers ?? []).map(({ path, use }) => [path, use]));
  }

  tree(side: Side): FileTree {
    return side === 'mine' ? this.mine : this.site;
  }

  /** Whether a side added, changed or deleted a file since the base. */
  changed(side: Side, path: string): boolean {
    return !sameBytes(this.base.get(path), this.tree(side).get(path));
  }

  /** Whether both sides changed a file, differently. */
  contested(path: string): boolean {
    return this.changed('mine', path) && this.changed('site', path) && !sameBytes(this.mine.get(path), this.site.get(path));
  }

  /** The paths under a folder, and not settled yet. */
  under(prefix: string): string[] {
    return this.paths.filter((path) => path.startsWith(prefix) && !this.settled.has(path));
  }

  /** The paths no join took yet. */
  left(): string[] {
    return this.paths.filter((path) => !this.settled.has(path));
  }

  /** Sets a file of the result; `undefined`: it has none there. */
  put(path: string, bytes: Uint8Array | undefined): void {
    this.settled.add(path);
    if (bytes) this.out.set(path, bytes);
    else this.out.delete(path);
  }

  take(path: string, side: Side): void {
    this.put(path, this.tree(side).get(path));
  }

  /** A file of the result as it stands so far. */
  result(path: string): Uint8Array | undefined {
    return this.out.get(path);
  }

  /** The result's paths so far. */
  results(): IterableIterator<string> {
    return this.out.keys();
  }

  /**
   * Names a conflict and gives its answer. Without one the conflict is reported, and this computer's version stands in
   * for it. An answer the conflict does not offer is no answer.
   */
  ask(conflict: Omit<MergeConflict, 'offers'>, copyable = false): ConflictChoice {
    const offers = conflict.kind !== 'changed' ? DELETED_OFFERS[conflict.kind] : copyable ? COPY_OFFERS : EDIT_OFFERS;
    const answer = this.answers.get(conflict.path);
    this.asked.add(conflict.path);
    if (answer && offers.includes(answer)) return answer;
    const { path, kind, label, fields } = conflict;
    this.conflicts.set(path, { path, kind, ...(label ? { label } : {}), ...(fields?.length ? { fields } : {}), offers: [...offers] });
    return 'mine';
  }

  /** The side whose value stands where the fields of a file are in conflict. */
  use(path: string): Side {
    return this.answers.get(path) === 'site' ? 'site' : 'mine';
  }

  /** Whether a path is in conflict, answered or not. */
  disputed(path: string): boolean {
    return this.asked.has(path);
  }

  /** Which side's version of a file stands, by the rule for whole files: nothing in it is joined. */
  decide(path: string, label?: () => string | undefined, copyable = false): Side | 'both' {
    const [mine, site] = [this.mine.get(path), this.site.get(path)];
    if (sameBytes(mine, site) || !this.changed('site', path)) return 'mine';
    if (!this.changed('mine', path)) return 'site';
    const kind = !mine ? 'deleted-here' : !site ? 'deleted-there' : 'changed';
    const title = labelOf(label?.());
    return this.ask({ path, kind, ...(title ? { label: title } : {}) }, copyable && kind === 'changed');
  }

  /** Joins a file as a whole. */
  joinFile(path: string, label?: () => string | undefined): void {
    this.take(path, this.decide(path, label) as Side);
  }

  /** Joins a file by keeping one of the two versions, never asking: what is worked out from the rest, or a tool's state. */
  settleFile(path: string, pick: (mine: Uint8Array, site: Uint8Array) => Uint8Array = eitherBytes): void {
    const [mine, site] = [this.mine.get(path), this.site.get(path)];
    if (sameBytes(mine, site) || !this.changed('site', path)) this.put(path, mine);
    else if (!this.changed('mine', path)) this.put(path, site);
    else this.put(path, mine && site ? pick(mine, site) : (mine ?? site));
  }

  /** The three versions of a JSON file, when both sides hold one that can be joined by field. */
  documents(path: string, shape: Shape): { base: JsonObject | undefined; mine: JsonObject; site: JsonObject } | undefined {
    const [mine, site] = [parseObject(this.mine.get(path)), parseObject(this.site.get(path))];
    if (!mine || !site) return undefined;
    const base = parseObject(this.base.get(path));
    // Without a base, two versions are two things, unless the document is a map of things.
    if (!base && !(shape.is === 'object' && shape.map)) return undefined;
    return { base, mine, site };
  }

  /** Joins a JSON file by field; one that cannot be read, or that one side deleted, as a whole. */
  joinDocument(path: string, rules: DocumentRules = {}): void {
    const shape = rules.shape ?? { is: 'object' };
    const versions = this.contested(path) ? this.documents(path, shape) : undefined;
    if (!versions) return this.joinFile(path, () => rules.label);
    const value = this.joinFields(path, versions.base, versions.mine, versions.site, { ...rules, shape });
    this.putDocument(path, value, versions, shape, rules.write ?? writeCompact);
  }

  /** The joined value of a document's three versions; its conflicts are reported under `path`. */
  joinFields(path: string, base: JsonObject | undefined, mine: JsonObject, site: JsonObject, rules: DocumentRules): JsonObject {
    const join: FieldJoin = { conflicts: [], use: this.use(path), ...(rules.decided ? { decided: rules.decided } : {}) };
    const value = joinValue(base, mine, site, rules.shape ?? { is: 'object' }, '', join);
    const fields = fieldNames([...join.conflicts, ...(rules.also ?? [])].map((field) => rules.named?.(field) ?? field));
    if (fields.length > 0) {
      const label = labelOf(rules.label);
      this.ask({ path, kind: 'changed', ...(label ? { label } : {}), fields });
    }
    return isObject(value) ? value : mine;
  }

  /** Writes a joined document; one that says what a side's says is that side's file, byte for byte. */
  putDocument(path: string, value: JsonObject, versions: { mine?: JsonObject | undefined; site?: JsonObject | undefined }, shape: Shape, write: WriteJson): void {
    const like = SIDES.filter((side) => versions[side] !== undefined && alike(value, versions[side], shape)).map((side) => this.tree(side).get(path));
    const [first, second] = like;
    if (first && second) this.put(path, eitherBytes(first, second));
    else this.put(path, first ?? second ?? encode(write(value)));
  }

  output(): MergeOutput {
    const files = new Map([...this.out].sort(([a], [b]) => compareText(a, b)));
    const merged = [...files].filter(([path, bytes]) => !sameBytes(bytes, this.mine.get(path)) && !sameBytes(bytes, this.site.get(path))).map(([path]) => path);
    const conflicts = [...this.conflicts.values()].sort((a, b) => compareText(a.path, b.path));
    return { files, merged, conflicts };
  }
}

/**
 * Something an artifact is made of, that comes and goes as one: a slide, an artboard, an element with its paint, a
 * scene. `head` is the file that stands for it in a conflict.
 */
export interface Item {
  head: string;
  /** Whether it was there at the base: its file, or, when that is not known, whatever else speaks of it. */
  was: boolean;
  /** Whether a side has it. */
  has: (side: Side) => boolean;
  /** Whether a side changed something of it, or made something new that needs it. */
  touched: (side: Side) => boolean;
  label?: () => string | undefined;
}

/**
 * Deletion against edit, for a whole item. A side that deleted it decides, unless the other changed it: that is asked.
 * `join`: both sides have it, or it is new.
 */
export function decideItem(plan: Plan, item: Item): Side | 'join' {
  if (!item.was) return 'join';
  const [here, there] = [item.has('mine'), item.has('site')];
  if (here === there) return 'join';
  const [deleted, holder]: [Side, Side] = here ? ['site', 'mine'] : ['mine', 'site'];
  if (!item.touched(holder)) return deleted;
  const label = labelOf(item.label?.());
  return plan.ask({ path: item.head, kind: here ? 'deleted-there' : 'deleted-here', ...(label ? { label } : {}) }) as Side;
}

/** The items one side deleted that are asked about, by the file that stands for each. */
export function askedAbout(plan: Plan, items: readonly string[], pathOf: (id: string) => string): string[] {
  return items.filter((id) => plan.disputed(pathOf(id)) && SIDES.some((side) => !plan.tree(side).has(pathOf(id))));
}

/** Up to this many items asked about, an index is looked at for every set of answers. */
const EVERY_WAY = 3;

/**
 * The sets of items that may stay, of those asked about; none when nothing is. An index is looked at for each, so that
 * one round of answers settles everything. With many asked about, all staying and all going stand for the rest.
 */
export function everyWay(asked: readonly string[]): ReadonlySet<string>[] {
  if (asked.length === 0) return [];
  const all = 2 ** asked.length;
  const ways = asked.length <= EVERY_WAY ? Array.from({ length: all }, (_, way) => way) : [0, all - 1];
  return ways.map((way) => new Set(asked.filter((_, index) => Math.floor(way / 2 ** index) % 2 === 1)));
}
