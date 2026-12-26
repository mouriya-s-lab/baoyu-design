/**
 * The comments (`comments.json`, and the pictures of `_comments/<message id>/`): both sides' threads, messages and
 * reactions, and never a conflict.
 *
 * What was added on either side is there. An edit is the later one's. What one side deleted goes, unless the other side
 * added to it since. A thread resolved here and answered there later is open again, as when both happen in one place.
 * Two new threads that took the same number keep the site's for the site's thread: this computer's takes the next one.
 */

import { compareText, either, emptyObject, isObject, own, ownText, parseObject, same, type JsonObject } from './json.ts';
import { timeOf } from './fields.ts';
import { writeIndented, type Plan } from './plan.ts';

export const COMMENTS_FILE = 'comments.json';
export const COMMENT_PICTURES = '_comments/';

interface CommentsFile {
  next: number;
  threads: Map<string, JsonObject>;
}

const listOf = (value: unknown, key: string): JsonObject[] => {
  const list = own(value, key);
  return Array.isArray(list) ? list.filter((item): item is JsonObject => ownText(item, 'id') !== undefined) : [];
};
const messagesOf = (thread: JsonObject | undefined): JsonObject[] => listOf(thread, 'messages');
const byId = (list: readonly JsonObject[]): Map<string, JsonObject> => new Map(list.map((item) => [item.id as string, item]));
const numberOf = (thread: JsonObject): number | undefined => (Number.isSafeInteger(thread.n) && (thread.n as number) > 0 ? (thread.n as number) : undefined);
const inTime = (key: string) => (a: JsonObject, b: JsonObject) =>
  compareText(String(a[key] ?? ''), String(b[key] ?? '')) || compareText(a.id as string, b.id as string);

/** The threads of a file; ones without a number take theirs as every reader of the file gives them. */
function read(file: JsonObject | undefined): CommentsFile {
  const threads = listOf(file, 'threads');
  const taken = new Set<number>();
  const unnumbered: JsonObject[] = [];
  const numbered = threads.map((thread) => {
    const n = numberOf(thread);
    if (n !== undefined && !taken.has(n)) {
      taken.add(n);
      return thread;
    }
    const copy = { ...thread };
    unnumbered.push(copy);
    return copy;
  });
  const next = own(file, 'next');
  const given = Number.isSafeInteger(next) ? (next as number) : 1;
  let free = Math.max(given, 1, ...[...taken].map((n) => n + 1));
  for (const thread of unnumbered.map((each, index) => ({ each, index })).sort((a, b) => compareText(String(a.each.createdAt ?? ''), String(b.each.createdAt ?? '')) || a.index - b.index)) thread.each.n = free++;
  return { next: free, threads: byId(numbered) };
}

/** The later of two versions by the given times; two of one time: the same one on every computer. */
function laterOf<T>(mine: T, site: T, mineTime: unknown, siteTime: unknown): T {
  const [a, b] = [timeOf(mineTime), timeOf(siteTime)];
  if (a !== b) return a > b ? mine : site;
  return either(mine, site) as T;
}

/** A value only one side changed is that side's; one both did is `both`'s to say. */
function joined(base: unknown, mine: unknown, site: unknown, both: () => unknown): unknown {
  if (same(mine, site) || same(site, base)) return mine;
  return same(mine, base) ? site : both();
}

const reactionKey = (reaction: unknown): string => {
  const author = own(reaction, 'author');
  return JSON.stringify([own(reaction, 'emoji') ?? '', own(author, 'kind') ?? '', own(author, 'name') ?? '']);
};

function joinReactions(base: unknown, mine: unknown, site: unknown): unknown[] | undefined {
  const maps = [base, mine, site].map((list) => new Map(Array.isArray(list) ? list.map((reaction) => [reactionKey(reaction), reaction as unknown]) : []));
  const [b, m, s] = maps as [Map<string, unknown>, Map<string, unknown>, Map<string, unknown>];
  const out = new Map<string, unknown>();
  for (const key of new Set([...b.keys(), ...m.keys(), ...s.keys()])) {
    if (b.has(key) && !(m.has(key) && s.has(key))) continue;
    const [x, y] = [m.get(key), s.get(key)];
    out.set(key, x === undefined || y === undefined ? (x ?? y) : laterOf(y, x, own(x, 'at'), own(y, 'at')));
  }
  if (out.size === 0) return Array.isArray(mine) && Array.isArray(site) ? [] : undefined;
  // Those of the base stand first, in its order; then the new ones as they came.
  const added = [...out].filter(([key]) => !b.has(key)).sort(([x, a], [y, c]) => compareText(String(own(a, 'at') ?? ''), String(own(c, 'at') ?? '')) || compareText(x, y));
  return [...[...b.keys()].filter((key) => out.has(key)).map((key) => out.get(key)), ...added.map(([, reaction]) => reaction)];
}

/** Joins the fields `skip` does not name; `both` settles one both sides changed. */
function joinRest(base: JsonObject | undefined, mine: JsonObject, site: JsonObject, skip: ReadonlySet<string>, both: (key: string) => unknown): JsonObject {
  const out = emptyObject();
  for (const key of new Set([...Object.keys(mine), ...Object.keys(site)])) {
    if (skip.has(key)) continue;
    const value = joined(own(base, key), own(mine, key), own(site, key), () => both(key));
    if (value !== undefined) out[key] = value;
  }
  return out;
}

const NO_KEYS: ReadonlySet<string> = new Set(['reactions']);

function joinMessage(base: JsonObject | undefined, mine: JsonObject, site: JsonObject): JsonObject {
  if (same(mine, site) || same(site, base)) return mine;
  if (same(mine, base)) return site;
  // An edit is one whole: the words, whom they ask and what is drawn go together.
  const edited = laterOf(mine, site, mine.editedAt, site.editedAt);
  const out = joinRest(base, mine, site, NO_KEYS, (key) => own(edited, key));
  const reactions = joinReactions(own(base, 'reactions'), own(mine, 'reactions'), own(site, 'reactions'));
  return reactions === undefined ? out : { ...out, reactions };
}

/** Whether a side added something to a message since the base: other words, or a reaction. */
function addedToMessage(base: JsonObject, now: JsonObject): boolean {
  const reactions = own(base, 'reactions');
  const known = new Set((Array.isArray(reactions) ? reactions : []).map(reactionKey));
  const here = own(now, 'reactions');
  return !same({ ...base, reactions: null }, { ...now, reactions: null }) || (Array.isArray(here) && here.some((reaction) => !known.has(reactionKey(reaction))));
}

/** Whether a side added something to a thread since the base: a message, an edit, a reaction, a new place. */
function addedToThread(base: JsonObject, now: JsonObject): boolean {
  const before = byId(messagesOf(base));
  if (messagesOf(now).some((message) => !before.has(message.id as string) || addedToMessage(before.get(message.id as string)!, message))) return true;
  return PLACE.some((key) => !same(own(base, key), own(now, key)));
}

/** Where a thread is: these change together, when it is moved. */
const PLACE = ['anchor', 'label', 'detail', 'location'] as const;
const STATUS = ['status', 'resolvedAt', 'resolvedBy'] as const;
const OF_THREAD: ReadonlySet<string> = new Set(['id', 'n', 'createdAt', 'updatedAt', 'messages', ...PLACE, ...STATUS]);

const pick = (thread: JsonObject, keys: readonly string[]): JsonObject => Object.fromEntries(keys.flatMap((key) => (own(thread, key) === undefined ? [] : [[key, thread[key]]])));

/** The later status. A person's message written after the other side resolved the thread opens it again. */
function joinStatus(base: JsonObject | undefined, mine: JsonObject, site: JsonObject): JsonObject {
  const [here, there] = [pick(mine, STATUS), pick(site, STATUS)];
  const value = joined(base && pick(base, STATUS), here, there, () => laterOf(here, there, own(here, 'resolvedAt') ?? mine.updatedAt, own(there, 'resolvedAt') ?? site.updatedAt)) as JsonObject;
  if (value.status !== 'resolved' || here.status === there.status) return value;
  const open = value === here ? site : mine;
  const known = byId(messagesOf(base));
  const answered = messagesOf(open).some((message) => !known.has(message.id as string) && own(message.author, 'kind') !== 'agent' && timeOf(message.at) > timeOf(value.resolvedAt));
  return answered ? { status: 'open' } : value;
}

/** Joins two versions of one thread; `undefined`: nothing is left of it. */
function joinThread(was: JsonObject | undefined, here: JsonObject, site: JsonObject): JsonObject | undefined {
  // The site's number is the one people there already use: two threads that differ in nothing else are the same.
  const numbered = (thread: JsonObject): JsonObject => ({ ...thread, n: site.n });
  const [base, mine] = [was && numbered(was), numbered(here)];
  if (same(mine, site) || same(site, base)) return mine;
  if (same(mine, base)) return site;
  const [b, m, s] = [byId(messagesOf(base)), byId(messagesOf(mine)), byId(messagesOf(site))];
  const messages: JsonObject[] = [];
  const added: JsonObject[] = [];
  for (const id of new Set([...b.keys(), ...m.keys(), ...s.keys()])) {
    const [before, ours, theirs] = [b.get(id), m.get(id), s.get(id)];
    const left = ours ?? theirs;
    if (ours && theirs) (before ? messages : added).push(joinMessage(before, ours, theirs));
    else if (!before) added.push(left!);
    else if (left && addedToMessage(before, left)) messages.push(left);
  }
  messages.push(...added.sort(inTime('at')));
  if (messages.length === 0) return undefined;
  const later = laterOf(mine, site, mine.updatedAt, site.updatedAt);
  const rest = joinRest(base, mine, site, OF_THREAD, (key) => laterOf(own(mine, key), own(site, key), stateTime(own(mine, key)) ?? mine.updatedAt, stateTime(own(site, key)) ?? site.updatedAt));
  return {
    id: mine.id,
    n: site.n,
    ...(joined(base && pick(base, PLACE), pick(mine, PLACE), pick(site, PLACE), () => pick(later, PLACE)) as JsonObject),
    ...joinStatus(base, mine, site),
    ...rest,
    createdAt: timeOf(mine.createdAt) <= timeOf(site.createdAt) ? mine.createdAt : site.createdAt,
    updatedAt: laterOf(mine.updatedAt, site.updatedAt, mine.updatedAt, site.updatedAt),
    messages,
  };
}

/** When the agent's state of a thread last changed. */
function stateTime(state: unknown): number | undefined {
  if (!isObject(state)) return undefined;
  const time = Math.max(...['sentAt', 'deliveredAt', 'repliedAt', 'unaskedAt'].map((key) => timeOf(own(state, key))));
  return Number.isFinite(time) ? time : undefined;
}

const THREAD_KEYS = ['id', 'n', 'anchor', 'label', 'detail', 'location', 'status', 'resolvedAt', 'resolvedBy', 'agent', 'delivery', 'createdAt', 'updatedAt'];

/** A thread with its keys in one order, its messages last. */
function ordered(thread: JsonObject): JsonObject {
  const { messages, ...rest } = thread;
  const out: JsonObject = {};
  for (const key of [...THREAD_KEYS, ...Object.keys(rest).filter((other) => !THREAD_KEYS.includes(other)).sort(compareText)]) if (rest[key] !== undefined) out[key] = rest[key];
  return { ...out, messages };
}

export function joinComments(plan: Plan): void {
  if (plan.contested(COMMENTS_FILE)) joinCommentsFile(plan);
  else plan.joinFile(COMMENTS_FILE);
  joinPictures(plan);
}

function joinCommentsFile(plan: Plan): void {
  const files = [plan.base, plan.mine, plan.site].map((tree) => parseObject(tree.get(COMMENTS_FILE)));
  const [mineFile, siteFile] = [files[1], files[2]];
  // A file nobody can read holds no comments to keep: the other side's stands.
  const damaged = (tree: Plan['mine'], file: JsonObject | undefined): boolean => tree.has(COMMENTS_FILE) && !file;
  if (damaged(plan.mine, mineFile) || damaged(plan.site, siteFile)) return plan.take(COMMENTS_FILE, damaged(plan.site, siteFile) && !damaged(plan.mine, mineFile) ? 'mine' : 'site');
  const [base, mine, site] = files.map(read) as [CommentsFile, CommentsFile, CommentsFile];
  const threads: JsonObject[] = [];
  const added: JsonObject[] = [];
  for (const id of new Set([...base.threads.keys(), ...mine.threads.keys(), ...site.threads.keys()])) {
    const [was, here, there] = [base.threads.get(id), mine.threads.get(id), site.threads.get(id)];
    if (here && there) {
      const thread = joinThread(was, here, there);
      if (thread) (was ? threads : added).push(thread);
    } else if (!was) added.push((here ?? there)!);
    else if ((here ?? there) && addedToThread(was, (here ?? there)!)) threads.push((here ?? there)!);
  }
  added.sort(inTime('createdAt'));
  const taken = new Set([...threads, ...added].filter((thread) => site.threads.has(thread.id as string) || base.threads.has(thread.id as string)).map((thread) => thread.n));
  let next = Math.max(base.next, mine.next, site.next);
  const numbered = added.map((thread) => {
    if (site.threads.has(thread.id as string)) return thread;
    if (!taken.has(thread.n)) {
      taken.add(thread.n);
      return thread;
    }
    return { ...thread, n: next++ };
  });
  const all = [...threads, ...numbered].map(ordered);
  if (all.length === 0 && (!mineFile || !siteFile)) return plan.put(COMMENTS_FILE, undefined);
  const extra = joinRest(files[0], mineFile ?? {}, siteFile ?? {}, new Set(['version', 'next', 'threads']), (key) => either(own(mineFile, key), own(siteFile, key)));
  plan.putDocument(COMMENTS_FILE, { version: 1, next, threads: all, ...extra }, { mine: mineFile, site: siteFile }, { is: 'object' }, writeIndented);
}

/** A picture stays with its message: one whose message is gone goes too. */
function joinPictures(plan: Plan): void {
  const messages = (tree: { get(path: string): Uint8Array | undefined }): Map<string, JsonObject> => byId(listOf(parseObject(tree.get(COMMENTS_FILE)), 'threads').flatMap(messagesOf));
  const paths = plan.under(COMMENT_PICTURES);
  if (paths.length === 0) return;
  const [base, mine, site, result] = [messages(plan.base), messages(plan.mine), messages(plan.site), messages({ get: (path) => plan.result(path) })];
  for (const path of paths) {
    const id = path.slice(COMMENT_PICTURES.length).split('/', 1)[0]!;
    const [here, there, kept] = [mine.get(id), site.get(id), result.get(id)];
    if (!kept) {
      // Of no message at all: a file like any other.
      if (base.has(id) || here || there) plan.put(path, undefined);
      else plan.settleFile(path);
    } else if (!here || !there) plan.take(path, here ? 'mine' : 'site');
    else if (!plan.contested(path)) plan.joinFile(path);
    else plan.take(path, same(own(kept, 'annotation'), own(here, 'annotation')) && !same(own(kept, 'annotation'), own(there, 'annotation')) ? 'mine' : 'site');
  }
}
