/**
 * One sync of a local copy, in steps that can each be the last one:
 *
 * 1. hash the folder; 2. ask the site what is new ({@link SyncOptions.ask}); 3. done when nothing is, on either side;
 * 4. read its manifest and what it has that is not here; 5. join both sides in memory; 6. what cannot be joined is kept as
 * conflicts and the sync ends there, nothing sent and no file of the folder touched; 7. keep a version of the folder as
 * it is, when the site changed something; 8. send what the site lacks, in one request that goes through whole or not at
 * all; 9. write what the folder lacks, each file only while it is still the one that was joined; 10. keep what both sides
 * have now: the contents, then the record, then the state.
 *
 * What makes a stop between any two steps harmless: until 10 the record and the kept contents say what both sides last
 * agreed on, so the next sync joins the same three sides again, and a side that has the joined files already joins to
 * the same files. Two cases need more, and {@link CopyState.sending}, saved before a request is sent, is for both. It says
 * which version here each file was made from and what the site had, with the contents of the two kept.
 *
 * - A request may go through without this computer hearing of it, and a file of it may be edited here before the next
 *   sync: that file then has a second edit on top of one the site has too. Where the site turns out to have the sent
 *   file, the version it was made from is what the next edit is compared with. The same goes for a file written here in 9
 *   and edited before 10: {@link CopyState.written} says that both sides had it.
 * - The site may stop in the middle of a request, with some of its files in place. Those files belong with the ones that
 *   are not: taken by themselves for changes of the site, a copy one of them is would be made a second time. So the join
 *   is done again from what the site had before, with the same answers, and gives the same files; those that are not
 *   there yet are sent.
 */

import { existsSync, mkdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { basename, dirname } from 'node:path';
import {
  ANNOTATION_DIR,
  OpenArtifactsError,
  artifactUrl,
  linkSynced,
  parseTitleFrom,
  serverWrittenPath,
  titleInFile,
  type ArtifactRecord,
  type ArtifactRemote,
  type ConflictAnswer,
  type LinkFilesResult,
  type LinkManifest,
  type LinkWrite,
} from '@openartifactsai/protocol';
import { etagNow, etagOf, type FolderEtags } from '../link-files.ts';
import type { LinkHub } from '../link.ts';
import { inside, writeFileAtomic } from '../paths.ts';
import type { LinkClient } from '../remote.ts';
import { userEditsAfter, type ArtifactStore } from '../store.ts';
import type { TypeInfo } from '../types.ts';
import { ABOUT_PATH, aboutText, joinAbout, sameJson, type About, type Capabilities } from './about.ts';
import { kindOf, offersOf, removeVersions, writeVersions, type Versions } from './conflicts.ts';
import { isLocalCopy } from './mode.ts';
import type { Asked } from './site.ts';
import { whenFree, type CopyState, type KeptConflict, type ReplicaStore, type SendingFile } from './store.ts';
import type { MergeConflict, MergeFiles } from './types.ts';

type Published = ArtifactRecord & { remote: ArtifactRemote };

/** The artifact is no local copy any more, or the daemon stops: the sync ends without a word. */
export class SyncStopped extends Error {}

/** Files here hold half of what a program is writing: nothing was sent, and the sync is for later. */
export class HalfWritten extends OpenArtifactsError {
  constructor(paths: readonly string[]) {
    super('error', `${paths.join(', ')}: not valid JSON, as when a program stopped half way through writing it. Nothing of the artifact is sent until ${paths.length > 1 ? 'they are' : 'it is'} whole again.`);
  }
}

/** What a sync works on. `state` is the copy's own object: changed here, and saved with {@link SyncOptions.kept}. */
export interface SyncedCopy {
  readonly id: string;
  state: CopyState;
  readonly etags: FolderEtags;
}

/** What a sync did so far. */
export interface SyncDone {
  sent: Set<string>;
  received: Set<string>;
  merged: Set<string>;
  delivered: number;
}

export interface SyncOptions {
  hub: LinkHub;
  store: ArtifactStore;
  kept: ReplicaStore;
  merge: MergeFiles;
  typeOf: (record: ArtifactRecord) => TypeInfo | null;
  /** Asks the site what is new, shared with the syncs that start at the same time. */
  ask: (name: string) => Promise<Asked>;
  /**
   * Records `paths` as they are here in the artifact's history: `here` before the site's versions go into them, `site`
   * once they did.
   */
  keepVersion: (record: ArtifactRecord, paths: string[], whose: 'here' | 'site') => Promise<void>;
  /** The copy has these conflicts, saved: its session is told of the ones it was not told of. */
  conflicted: (record: ArtifactRecord, copy: SyncedCopy) => void;
  /** Called between two steps (tests stop the daemon there). */
  step: (name: string) => Promise<void>;
  closed: () => boolean;
  log: (line: string) => void;
}

/** Times a request may be refused, or a folder change under the sync, before it is given up. */
const REFUSALS = 3;
const RESTARTS = 5;
/** Times a sync goes on at once because something else changed on the site while it ran. */
const NEWS = 2;
/** How often a file that is no JSON is read again before the sync is left for later, and how long after each time, ms. */
const REREADS = 4;
const REREAD_MS = 200;
/** Files downloaded at once. */
const DOWNLOADS = 4;
/** Bytes of one request of an older site's, and of one that only carries `_blobs/`. */
const BATCH_BYTES = 4 << 20;
/** The room a request's JSON leaves under the site's limit. */
const ENVELOPE_BYTES = 4096;
/** Until when a site's limits are taken as it said them, ms. */
const LIMITS_MS = 60 * 60_000;

const BLOBS = '_blobs/';
const isBlob = (path: string): boolean => path.startsWith(BLOBS);
/** Written by the site alone, for every other path both sides count. */
const isTheirs = (path: string): boolean => serverWrittenPath(path);
/** Comments and their pictures reach the agent as requests, never as a person's edits. */
const isComment = (path: string): boolean => path === 'comments.json' || path.startsWith(`${ANNOTATION_DIR}/`);

type Etags = ReadonlyMap<string, string>;
const at = (etags: Etags, path: string): string | null => etags.get(path) ?? null;
/** What both sides last agreed on, of the paths a sync carries: a site's answer to a publish names others too. */
const baseOf = (remote: ArtifactRemote): Map<string, string> => new Map(Object.entries(remote.base).filter(([path]) => linkSynced(path)));

/** A page's capabilities as its record has them; `undefined` for a type that has none. */
export function capabilitiesHere(record: ArtifactRecord, type: TypeInfo | null): Capabilities | undefined {
  if (type?.scope !== 'builtin' || type.id !== 'page') return undefined;
  return record.capabilities && typeof record.capabilities === 'object' ? record.capabilities : {};
}

/** The paths of a copy that differ from what both sides last agreed on; {@link ABOUT_PATH} when its title or capabilities do. */
export function changedHere(record: Published, type: TypeInfo | null, state: CopyState, local: Etags): string[] {
  const base = baseOf(record.remote);
  const out: string[] = [];
  for (const path of new Set([...local.keys(), ...base.keys()])) if (!isTheirs(path) && at(local, path) !== at(base, path)) out.push(path);
  const capabilities = capabilitiesHere(record, type);
  const renamed = state.title !== undefined && record.title !== state.title && record.title !== state.titleRefused;
  if (renamed || (capabilities && record.remote.capabilities && !sameJson(capabilities, record.remote.capabilities))) out.push(ABOUT_PATH);
  return out.sort();
}

/** The contents a copy with nothing unfinished keeps, by etag. */
export const keptOf = (record: ArtifactRecord): Set<string> => new Set([...baseOf(record.remote!)].filter(([path]) => !isBlob(path) && !isTheirs(path)).map(([, etag]) => etag));

/** A folder or a site that keeps changing: the sync is given up and tried again later. */
const unsettled = (what: string): OpenArtifactsError => new OpenArtifactsError('error', `${what} kept changing while it synced. It is tried again.`);

export async function syncCopy(copy: SyncedCopy, o: SyncOptions, done: SyncDone): Promise<void> {
  const { id } = copy;

  /** The record now; the sync ends when the artifact is no copy any more. */
  const current = (): Published => {
    const record = o.store.get(id);
    if (o.closed() || !isLocalCopy(record)) throw new SyncStopped();
    return record as Published;
  };
  const step = async (name: string): Promise<void> => {
    await o.step(name);
    current();
  };
  const save = (): void => o.kept.write(id, copy.state);

  let news = 0;
  for (let restarts = 0; ; restarts++) {
    if (restarts > RESTARTS + news) throw unsettled('The artifact');
    // 1. The folder.
    folder(current(), copy);
    await step('hashed');
    // 2. The site.
    const { name } = current().remote;
    const asked = await o.ask(name);
    done.delivered += asked.delivered.get(id) ?? 0;
    asked.delivered.delete(id);
    // Hashed with the record it is compared with: what the site sent may have brought a picture home, in both.
    const since = new Date().toISOString();
    const record = current();
    const local = folder(record, copy);
    // 3. Nothing new on either side.
    const { remote } = record;
    const { state } = copy;
    const settled = !state.look && !state.siteCapabilities && !state.conflicts.length && !unfinished(state);
    if (asked.numbers && remote.change !== undefined && (remote.seen ?? 0) <= remote.change && settled && !changedHere(record, o.typeOf(record), state, local).length) {
      o.store.update(id, { remote: { ...remote, syncedAt: new Date().toISOString() }, updatedAt: record.updatedAt });
      await o.hub.reportHeld(name);
      return;
    }
    const ended = await exchange(copy, o, done, { local, base: baseOf(remote), since, numbers: asked.numbers, current, step, save });
    if (ended === 'folder') continue;
    if (ended === 'news' && news++ < NEWS) continue;
    await o.hub.reportHeld(name);
    if (ended !== 'conflict') await o.hub.sayCopies(name, [id]);
    await step('said');
    return;
  }
}

/** Whether a sync of the copy was cut off after it said what it sends or writes. */
export const unfinished = (state: CopyState): boolean => Object.keys(state.sending).length > 0 || Object.keys(state.coming).length > 0;

/** The folder's etags; an error when it is gone, or was emptied: that is no deletion of every file there. */
function folder(record: Published, copy: SyncedCopy): Map<string, string> {
  let there = false;
  try {
    there = statSync(record.root).isDirectory();
  } catch {
    /* not there */
  }
  if (!there) throw new OpenArtifactsError('error', `Its folder ${record.root} is not there. Put it back, or take the artifact off this computer.`);
  const local = copy.etags.scan(record.root, true);
  const counts = (path: string): boolean => !isBlob(path) && !isTheirs(path);
  if ([...baseOf(record.remote).keys()].some(counts) && ![...local.keys()].some(counts)) {
    throw new OpenArtifactsError('error', `Its folder ${record.root} has none of its files any more: nothing was deleted on the site. Put them back, or take the artifact off this computer.`);
  }
  return local;
}

interface Exchange {
  /** The folder's etags, what both sides last agreed on, and when the two were read. */
  local: Map<string, string>;
  base: Map<string, string>;
  since: string;
  numbers: boolean;
  current: () => Published;
  step: (name: string) => Promise<void>;
  save: () => void;
}

/** A side changed under the sync: `folder` starts it over, `site` reads the site again. */
class Moved extends Error {
  readonly side: 'folder' | 'site';

  constructor(side: 'folder' | 'site') {
    super(`the ${side} changed`);
    this.side = side;
  }
}

/** How steps 4 to 10 end. `folder`: it changed meanwhile, start over from step 1. `news`: so did the site, after the sync. */
type Ended = 'done' | 'conflict' | 'folder' | 'news';

async function exchange(copy: SyncedCopy, o: SyncOptions, done: SyncDone, x: Exchange): Promise<Ended> {
  for (let refusals = 0; ; ) {
    try {
      return await exchangeOnce(copy, o, done, x);
    } catch (error) {
      if (!(error instanceof Moved)) throw error;
      if (error.side === 'folder') return 'folder';
      if (++refusals > REFUSALS) throw unsettled('The artifact on the site');
    }
  }
}

async function exchangeOnce(copy: SyncedCopy, o: SyncOptions, done: SyncDone, x: Exchange): Promise<Ended> {
  const { id } = copy;
  const { state } = copy;
  const { local, base, current, step, save } = x;
  const agents = new Set(state.agents);
  const { root, remote } = current();
  const client = o.hub.client(remote.name);

  // 4. What the site has.
  const manifest = await manifestOf(client, id, o, current);
  await step('manifest');
  const there = new Map<string, string>();
  for (const [path, file] of Object.entries(manifest.files ?? {})) if (linkSynced(path) && typeof file?.etag === 'string') there.set(path, file.etag);
  /** What it had before a request it did not finish: what is joined. Only what is sent is compared with `there`. */
  const site = await agreed(copy, o, x, there);

  const all = [...new Set([...local.keys(), ...site.keys(), ...base.keys()])].sort();
  const joined = all.filter((path) => !isBlob(path) && !isTheirs(path));
  const contents = new Contents(id, root, client, o.kept, { local, site, base });
  await untilWhole(root, joined.filter((path) => at(local, path) !== at(site, path) && at(local, path) !== at(base, path)), contents, { local, base });
  const siteChanged = (path: string): boolean => at(site, path) !== at(base, path);
  const localChanged = (path: string): boolean => at(local, path) !== at(base, path);

  // 5. Joined, with the answers given to the versions there are still.
  const record = current();
  const type = o.typeOf(record);
  const answers: ConflictAnswer[] = state.answers
    .filter((a) => a.path !== ABOUT_PATH && (a.use === 'both' || (a.use === 'mine' ? a.site === at(site, a.path) : a.local === at(local, a.path))))
    .map(({ path, use }) => ({ path, use }));
  const conflicts: MergeConflict[] = [];
  const merges: string[] = [];
  /** The files both sides hold in the end, with the contents of the ones neither side has. */
  const next = new Map<string, string>();
  const take = (path: string, from: Etags): void => {
    const etag = at(from, path);
    if (etag) next.set(path, etag);
    else next.delete(path);
  };
  if (!joined.some(siteChanged)) for (const path of joined) take(path, local);
  else if (!joined.some(localChanged)) for (const path of joined) take(path, site);
  else {
    await contents.load(joined);
    await step('downloaded');
    // Both sides changed it from something that is not known any more. The merge would take a path without a base for a
    // new one, so it is not told of the change at all: where the sides differ a person decides, whatever the files hold,
    // and the version that stands is the one all three have.
    const lost = new Map<string, Etags>();
    for (const path of joined) {
      if (!base.has(path) || contents.has(base.get(path)!)) continue;
      const use = answers.find((answer) => answer.path === path)?.use;
      lost.set(path, use === 'site' ? site : local);
      if (at(local, path) === at(site, path) || use === 'site' || use === 'mine') continue;
      const kind = kindOf(at(local, path), at(site, path));
      conflicts.push({ path, kind, offers: offersOf(kind) });
    }
    const tree = (etags: Etags): Map<string, Uint8Array> => {
      const files = new Map<string, Uint8Array>();
      for (const path of joined) {
        const etag = at(lost.get(path) ?? etags, path);
        if (etag) files.set(path, contents.get(etag));
      }
      return files;
    };
    const merged = o.merge({ type: record.type, base: tree(base), local: tree(local), site: tree(site), answers: answers.filter((answer) => !lost.has(answer.path)) });
    for (const [path, bytes] of merged.files) {
      if (!linkSynced(path) || isBlob(path) || isTheirs(path)) throw new OpenArtifactsError('error', `The merge of ${artifactUrl(id)} made ${path}, which no sync carries.`);
      next.set(path, contents.add(bytes));
    }
    conflicts.push(...merged.conflicts.filter((conflict) => !conflicts.some((one) => one.path === conflict.path)));
    merges.push(...merged.merged);
  }
  const blobs = all.filter(isBlob);
  // A blob one side deleted stays while a joined file names it: they are read for that.
  if (blobs.some((path) => at(base, path) && !(at(local, path) && at(site, path)))) await contents.load(joined);
  joinBlobs(blobs, { base, local, site }, next, answers, conflicts, (blob) => contents.names(next, blob));
  // The site's own files come home as they are, whatever is here.
  for (const path of all) if (isTheirs(path)) take(path, site);

  const about = aboutBoth(record, type, state, manifest);
  const aboutAnswer = state.answers.find((a) => a.path === ABOUT_PATH && (a.use === 'mine' ? a.site === etagOf(aboutText(about.site)) : a.local === etagOf(aboutText(about.local))))?.use;
  const joinedAbout = joinAbout(about.base, about.local, about.site, aboutAnswer);
  if (about.fromContent) {
    // Its files hold its title: what they say now it is called, once they are joined.
    const title = titleIn(type, next, contents);
    if (title) joinedAbout.about.title = title;
  }
  if (joinedAbout.conflict) conflicts.push(joinedAbout.conflict);

  // 6. What cannot be joined waits.
  if (conflicts.length) {
    await keepConflicts(copy, o, root, conflicts, { base, local, site }, contents, about);
    await step('conflicts');
    return 'conflict';
  }
  for (const path of merges) done.merged.add(path);

  const home = [...new Set([...next.keys(), ...local.keys()])].filter((path) => at(next, path) !== at(local, path)).sort();
  const writes = [...new Set([...next.keys(), ...there.keys()])].filter((path) => !isTheirs(path) && at(next, path) !== at(there, path)).sort();
  /** The files whose contents are kept, or written here: all in memory from here on. */
  const whole = [...next.keys()].filter((path) => !isBlob(path) && (home.includes(path) || (!isTheirs(path) && (base.get(path) !== next.get(path) || !o.kept.has(id, next.get(path)!)))));
  await contents.load(whole.filter((path) => !contents.has(next.get(path)!)), next);
  await step('ready');

  // 7. A version of the folder as it is, then the pictures and films it will name: they are harmless by themselves.
  const replaced = home.filter((path) => !isBlob(path) && !isTheirs(path) && !isComment(path));
  if (home.length) {
    if (replaced.length) await o.keepVersion(record, replaced, 'here');
    await step('versioned');
    for (const path of home) {
      const etag = at(next, path);
      if (!isBlob(path) || !etag) continue;
      put(root, path, await contents.download(path, etag), local, copy.etags);
      done.received.add(path);
      await step(`blob ${path}`);
    }
  }

  // 8. Everything the site lacks, whole or not at all.
  let through = manifest.change;
  let seen = Math.max(current().remote.seen ?? 0, manifest.change ?? 0);
  let siteTitle = manifest.title;
  const took = (answer: LinkFilesResult): void => {
    if (typeof answer.title === 'string' && answer.title) siteTitle = answer.title;
    if (!answer.change) return;
    seen = Math.max(seen, answer.change.to);
    if (through !== undefined && answer.change.from === through) through = answer.change.to;
  };
  const taken = (paths: readonly string[]): void => {
    for (const path of paths) if (!done.merged.has(path)) done.sent.add(path);
  };
  if (writes.length) await send(copy, o, x, { client, contents, next, site: there, before: site, writes, took, taken });
  const goal = joinedAbout.about;
  if (goal.title !== siteTitle && !about.fromContent && goal.title !== state.titleRefused) {
    try {
      siteTitle = (await client.rename({ id, title: goal.title, expectedTitle: siteTitle })).title || goal.title;
      goal.title = siteTitle;
      done.sent.add(ABOUT_PATH);
    } catch (error) {
      const { code, status } = error as OpenArtifactsError;
      if (code === 'conflict' || status === 409) throw new Moved('site');
      if (code !== 'not_found' && status !== 404) throw error;
      // An older site renames only on its own pages.
      state.titleRefused = goal.title;
    }
  }
  if (goal.capabilities && !sameJson(goal.capabilities, about.site.capabilities)) {
    await client.setCapabilities(id, goal.capabilities);
    done.sent.add(ABOUT_PATH);
  }
  await step('sent');

  // 9. What the folder lacks. The contents both sides will have are kept first, and which files come: a daemon stopped
  // here still knows whose edits they are, and which of them it wrote.
  for (const path of whole) if (!isTheirs(path)) o.kept.put(id, contents.get(next.get(path)!), next.get(path)!);
  await step('contents');
  const files = home.filter((path) => !(isBlob(path) && next.has(path)));
  if (files.length) {
    state.coming = { ...state.coming, ...Object.fromEntries(files.map((path) => [path, at(next, path)])) };
    save();
    await step('coming');
  }
  for (const path of files) {
    if (etagNow(root, path) !== at(local, path)) throw new Moved('folder');
    const etag = at(next, path);
    if (etag) put(root, path, contents.get(etag), local, copy.etags);
    else {
      whenFree(() => rmSync(inside(root, path), { force: true }));
      copy.etags.forget(path);
      local.delete(path);
    }
    state.written.push(path);
    save();
    await step(`wrote ${path}`);
  }
  if (replaced.length) await o.keepVersion(record, replaced, 'site');

  // 10. Both sides hold the same: the record says so, then the state forgets how it came to be.
  const fresh = current();
  const came = [...new Set([...Object.keys(state.coming), ...files])];
  for (const path of came) if (!done.merged.has(path)) done.received.add(path);
  const people = came.filter((path) => !isComment(path) && !isBlob(path) && !isTheirs(path) && !agents.has(path));
  const now = new Date().toISOString();
  const patch: Partial<ArtifactRecord> = { updatedAt: fresh.updatedAt };
  patch.remote = { ...fresh.remote, base: Object.fromEntries([...next].sort(([a], [b]) => (a < b ? -1 : 1))), syncedAt: now };
  // The site may have begun to count anew while this ran: its numbers are read again with the next manifest.
  if (through === undefined || (record.remote.change !== undefined && fresh.remote.change === undefined)) {
    delete patch.remote.change;
    delete patch.remote.seen;
  } else Object.assign(patch.remote, { change: through, seen: Math.max(seen, fresh.remote.seen ?? 0) });
  if (goal.capabilities) patch.remote.capabilities = goal.capabilities;
  if (people.length) {
    patch.lastUserEditAt = now;
    patch.userEdits = userEditsAfter(fresh, people, now);
  }
  if (fresh.title === record.title && goal.title !== fresh.title) patch.title = goal.title;
  if (goal.capabilities && !sameJson(goal.capabilities, about.local.capabilities)) o.store.setCapabilities(id, Object.keys(goal.capabilities).length ? goal.capabilities : null);
  o.store.update(id, patch);
  // The page's own title may be another one than the artifact's: not taken for a new name when it is read here.
  if (patch.title || home.length) {
    const named = o.hub.localName(id);
    if ('manualTitleSource' in named) o.store.update(id, { ...named, updatedAt: fresh.updatedAt });
  }
  await step('record');
  // Before the state forgets which they were.
  for (const { path } of state.conflicts) removeVersions(root, path);
  // What the page sent while this ran is not in it.
  state.people = Object.fromEntries(Object.entries(state.people).filter(([, when]) => when >= x.since));
  state.agents = state.agents.filter((path) => !agents.has(path));
  Object.assign(state, { title: about.fromContent ? goal.title : siteTitle, conflicts: [], answers: [], told: [], sending: {}, coming: {}, written: [] } satisfies Partial<CopyState>);
  if (state.titleRefused !== undefined && state.titleRefused !== goal.title) delete state.titleRefused;
  delete state.siteCapabilities;
  delete state.look;
  save();
  await step('state');
  o.kept.collect(id, keptOf(o.store.require(id)));
  await step('collected');
  // Something else changed there between its manifest and what was sent: read it too.
  return through !== undefined && seen > through ? 'news' : 'done';
}

/** Whether the bytes are a JSON document. */
function isJson(bytes: Uint8Array): boolean {
  try {
    JSON.parse(Buffer.from(bytes).toString('utf8').replace(/^\uFEFF/, ''));
    return true;
  } catch {
    return false;
  }
}

/**
 * Waits a moment for `.json` files changed here to be whole: a script may be in the middle of writing one, and the merge
 * takes what one side changed as it is. Nothing of a sync goes without them, as its files belong together. One that was
 * no JSON before it changed either is not meant to be.
 */
async function untilWhole(root: string, changed: readonly string[], contents: Contents, { local, base }: { local: Etags; base: Etags }): Promise<void> {
  const half = changed.filter((path) => {
    const [now, before] = [at(local, path), at(base, path)];
    if (!path.endsWith('.json') || !now || isJson(contents.get(now))) return false;
    const was = before && contents.last(before);
    return !was || isJson(was);
  });
  if (!half.length) return;
  for (let n = 0; n < REREADS; n++) {
    await new Promise((done) => setTimeout(done, REREAD_MS));
    if (half.some((path) => etagNow(root, path) !== at(local, path))) throw new Moved('folder');
  }
  throw new HalfWritten(half);
}

/** The site's manifest. One that is not there any more is looked for once in its catalog before the artifact is let go. */
async function manifestOf(client: LinkClient, id: string, o: SyncOptions, current: () => Published): Promise<LinkManifest> {
  try {
    return await client.manifest(id);
  } catch (error) {
    if ((error as OpenArtifactsError).status !== 404) throw error;
    if ((await client.artifacts()).some((artifact) => artifact.id === id)) throw error;
    o.hub.removedThere(current());
    throw new SyncStopped();
  }
}

/**
 * After a sync that was cut off: what each file is compared with now, in the record before the state forgets it. A file
 * that was written here is the same on both sides then. One that was sent, and is on the site, was made from the version
 * that was here at that time, so that version is the one to compare with.
 *
 * Gives the site as it is joined: `there`, or with a request of which only some files are in place, what it had before.
 * The state remembers that one until all of it is there.
 */
async function agreed(copy: SyncedCopy, o: SyncOptions, { local, base, current, step, save }: Exchange, there: Etags): Promise<Map<string, string>> {
  const { state, id } = copy;
  const site = new Map(there);
  if (!unfinished(state)) return site;
  const files = Object.entries(state.sending);
  const landed = ([path, { site: before, sent }]: [string, SendingFile]): boolean => at(there, path) !== before && sent.includes(at(there, path));
  const behind = ([path, { site: before, sent }]: [string, SendingFile]): boolean => at(there, path) !== sent.at(-1) && (at(there, path) === before || sent.includes(at(there, path)));
  const known = ([path, { site: before }]: [string, SendingFile]): boolean => before === null || before === at(local, path) || o.kept.has(id, before);
  // Once something was written here, the site had everything.
  if (!state.written.length && files.some(behind) && files.some(landed) && files.filter(landed).every(known)) {
    for (const [path, { site: before }] of files.filter(landed)) set(site, path, before);
    return site;
  }
  for (const [path, { local: from, sent }] of files) {
    if (!state.written.includes(path) && at(there, path) === sent.at(-1) && at(base, path) !== sent.at(-1)) set(base, path, from);
  }
  for (const path of state.written) set(base, path, state.coming[path] ?? null);
  const record = current();
  o.store.update(id, { remote: { ...record.remote, base: Object.fromEntries(base) }, updatedAt: record.updatedAt });
  await step('agreed');
  state.sending = {};
  state.written = [];
  state.look ??= 'unsure';
  save();
  await step('agreed-state');
  return new Map(there);
}

const set = (etags: Map<string, string>, path: string, etag: string | null): void => {
  if (etag) etags.set(path, etag);
  else etags.delete(path);
};

/** The contents a sync works with, by etag: from the folder, the last sync's, or the site. */
class Contents {
  private readonly bytes = new Map<string, Uint8Array>();
  private readonly id: string;
  private readonly root: string;
  private readonly client: LinkClient;
  private readonly kept: ReplicaStore;
  private readonly sides: { local: Etags; site: Etags; base: Etags };

  constructor(id: string, root: string, client: LinkClient, kept: ReplicaStore, sides: { local: Etags; site: Etags; base: Etags }) {
    this.id = id;
    this.root = root;
    this.client = client;
    this.kept = kept;
    this.sides = sides;
  }

  add(bytes: Uint8Array): string {
    const etag = etagOf(bytes);
    if (!this.bytes.has(etag)) this.bytes.set(etag, bytes);
    return etag;
  }

  has(etag: string): boolean {
    return this.bytes.has(etag);
  }

  /** Whether {@link get} has it: a content of the site is there only once it was loaded. */
  known(etag: string): boolean {
    return this.bytes.has(etag) || [...this.sides.local.values()].includes(etag) || this.kept.has(this.id, etag);
  }

  /** A content of the last sync, `null` when it is not kept any more. */
  last(etag: string): Uint8Array | null {
    return this.bytes.get(etag) ?? this.kept.get(this.id, etag);
  }

  /** A content of the folder, the last sync or one loaded before. */
  get(etag: string): Uint8Array {
    const have = this.bytes.get(etag);
    if (have) return have;
    for (const [path, local] of this.sides.local) if (local === etag) return this.here(path, etag);
    const kept = this.kept.get(this.id, etag);
    if (!kept) throw new OpenArtifactsError('error', `A content of ${artifactUrl(this.id)} is not here: ${etag}.`);
    this.bytes.set(etag, kept);
    return kept;
  }

  /** The folder's file as step 1 found it; changed since, the sync starts over. */
  private here(path: string, etag: string): Uint8Array {
    let bytes: Uint8Array;
    try {
      bytes = readFileSync(inside(this.root, path));
    } catch {
      throw new Moved('folder');
    }
    if (etagOf(bytes) !== etag) throw new Moved('folder');
    if (!isBlob(path)) this.bytes.set(etag, bytes);
    return bytes;
  }

  /**
   * Brings the three sides of `paths` together, or with `only` that one's: its etags are of the folder, the last sync or
   * the site. What the last sync kept may be missing.
   */
  async load(paths: readonly string[], only?: Etags): Promise<void> {
    const of = (etags: Etags): Etags => (only ? new Map([...only].filter(([path, etag]) => at(etags, path) === etag)) : etags);
    const [local, site, base] = [of(this.sides.local), of(this.sides.site), of(this.sides.base)];
    for (const path of paths) {
      const here = at(local, path);
      if (here && !this.bytes.has(here)) this.here(path, here);
    }
    for (const path of paths) {
      const etag = at(base, path);
      if (!etag || this.bytes.has(etag)) continue;
      const kept = this.kept.get(this.id, etag);
      if (kept) this.bytes.set(etag, kept);
    }
    // What the site had before a request it did not finish is not there any more, but kept.
    for (const path of paths) {
      const etag = at(site, path);
      if (!etag || isBlob(path) || this.bytes.has(etag)) continue;
      const kept = this.kept.get(this.id, etag);
      if (kept) this.bytes.set(etag, kept);
    }
    const wanted = [...new Map(paths.filter((path) => at(site, path) && !this.bytes.has(at(site, path)!)).map((path) => [at(site, path), path])).values()];
    await Promise.all(Array.from({ length: Math.min(DOWNLOADS, wanted.length) }, async () => {
      for (let path = wanted.shift(); path !== undefined; path = wanted.shift()) this.bytes.set(at(site, path)!, await this.download(path, at(site, path)!));
    }));
  }

  /** One file of the site, as its manifest named it; another one since, the manifest is read again. */
  async download(path: string, etag: string): Promise<Uint8Array> {
    const got = await this.client.readFile(this.id, path);
    if (!got || etagOf(got.bytes) !== etag) throw new Moved('site');
    return got.bytes;
  }

  /** Whether one of the joined files names the blob: one that is still used is not deleted. */
  names(next: Etags, blob: string): boolean {
    const name = basename(blob);
    for (const [path, etag] of next) if (!isBlob(path) && !isTheirs(path) && Buffer.from(this.bytes.get(etag) ?? this.get(etag)).includes(name)) return true;
    return false;
  }
}

/**
 * `_blobs/`: named by content, so nothing in them is joined. Both sides' new ones are kept, and one a side deleted goes
 * when the other side did not change it and no joined file names it.
 */
function joinBlobs(
  paths: readonly string[],
  { base, local, site }: { base: Etags; local: Etags; site: Etags },
  next: Map<string, string>,
  answers: readonly ConflictAnswer[],
  conflicts: MergeConflict[],
  named: (path: string) => boolean,
): void {
  const deleted: string[] = [];
  for (const path of paths) {
    const [b, l, s] = [at(base, path), at(local, path), at(site, path)];
    if (l === s) {
      if (l) next.set(path, l);
    } else if (l && s && l !== b && s !== b) {
      const use = answers.find((answer) => answer.path === path)?.use;
      next.set(path, use === 'site' ? s : l);
      if (!use) conflicts.push({ path, kind: 'changed', offers: ['mine', 'site'] });
    } else {
      const kept = l === b ? s : s === b ? l : (l ?? s);
      if (kept) next.set(path, kept);
      else deleted.push(path);
    }
  }
  for (const path of deleted) if (named(path)) next.set(path, (at(local, path) ?? at(site, path))!);
}

/** Both sides' title and capabilities. `fromContent`: its files hold its title, on both sides. */
function aboutBoth(record: Published, type: TypeInfo | null, state: CopyState, manifest: LinkManifest): { base: Partial<About>; local: About; site: About; fromContent: boolean } {
  const here = capabilitiesHere(record, type);
  const agreed = record.remote.capabilities;
  const fromContent = type?.scope === 'builtin' && type.id !== 'page' && !!type.titleFrom;
  const siteTitle = manifest.title || record.title;
  return {
    base: { ...(state.title !== undefined ? { title: state.title } : {}), ...(here && agreed ? { capabilities: agreed } : {}) },
    local: { title: fromContent || record.title === state.titleRefused ? siteTitle : record.title, ...(here ? { capabilities: here } : {}) },
    site: { title: siteTitle, ...(here ? { capabilities: state.siteCapabilities ?? agreed ?? here } : {}) },
    fromContent,
  };
}

/** The title the joined files hold. */
function titleIn(type: TypeInfo | null, next: Etags, contents: Contents): string | undefined {
  const from = type?.titleFrom ? parseTitleFrom(type.titleFrom) : null;
  const etag = from ? at(next, from.file) : null;
  if (!from || !etag) return undefined;
  try {
    return titleInFile(from.file, Buffer.from(contents.get(etag)).toString('utf8'), from.pointer)?.slice(0, 200);
  } catch (error) {
    if (error instanceof Moved) throw error;
    return undefined;
  }
}

/** Step 6: the three versions of each conflict beside the folder's own files, and the conflicts in the state. */
async function keepConflicts(
  copy: SyncedCopy,
  o: SyncOptions,
  root: string,
  conflicts: readonly MergeConflict[],
  { base, local, site }: { base: Etags; local: Etags; site: Etags },
  contents: Contents,
  about: { base: Partial<About>; local: About; site: About },
): Promise<void> {
  const { state } = copy;
  const kept: KeptConflict[] = [];
  for (const conflict of conflicts) {
    const { path } = conflict;
    const side = async (etags: Etags): Promise<Uint8Array | null> => {
      const etag = at(etags, path);
      if (!etag || contents.has(etag)) return etag ? contents.get(etag) : null;
      return etags === site ? contents.download(path, etag) : etags === local ? contents.get(etag) : null;
    };
    const versions: Versions = path === ABOUT_PATH
      ? { base: Object.keys(about.base).length ? aboutText(about.base) : null, local: aboutText(about.local), site: aboutText(about.site) }
      : { base: await side(base), local: await side(local), site: await side(site) };
    const etag = (bytes: Uint8Array | null): string | null => (bytes ? etagOf(bytes) : null);
    kept.push({ ...conflict, files: writeVersions(root, path, versions), etags: { base: etag(versions.base), local: etag(versions.local), site: etag(versions.site) } });
  }
  for (const { path } of state.conflicts) if (!kept.some((conflict) => conflict.path === path)) removeVersions(root, path);
  state.conflicts = kept;
  // An answer to versions that are gone counts no more; one to another conflict waits for the rest.
  state.answers = state.answers.filter((answer) => !kept.some((conflict) => conflict.path === answer.path));
  state.told = state.told.filter((path) => kept.some((conflict) => conflict.path === path));
  o.kept.write(copy.id, state);
  o.conflicted(o.store.require(copy.id), copy);
}

/** Writes one file of the folder, whole. */
function put(root: string, path: string, bytes: Uint8Array, local: Map<string, string>, etags: FolderEtags): void {
  const file = inside(root, path);
  if (!existsSync(dirname(file))) mkdirSync(dirname(file), { recursive: true });
  whenFree(() => writeFileAtomic(file, bytes));
  etags.forget(path);
  local.set(path, etagOf(bytes));
}

/** Step 8. A site that has something else meanwhile is {@link Moved}. */
async function send(
  copy: SyncedCopy,
  o: SyncOptions,
  { local, numbers, step, save, current }: Exchange,
  s: { client: LinkClient; contents: Contents; next: Etags; site: Map<string, string>; before: Etags; writes: readonly string[]; took: (answer: LinkFilesResult) => void; taken: (paths: readonly string[]) => void },
): Promise<void> {
  const { id, state } = copy;
  const { client, contents, next, site, before, writes } = s;
  const { limits } = await o.hub.hello(current().remote.name, LIMITS_MS);
  const maxBody = limits?.maxBodyBytes > 0 ? limits.maxBodyBytes : 50 << 20;
  const maxFile = limits?.maxFileBytes > 0 ? limits.maxFileBytes : maxBody;
  const tooLarge = (what: string): OpenArtifactsError => new OpenArtifactsError('too_large', `${what} than ${client.host} takes. Nothing of the change was sent.`, { status: 413 });

  const sized = (path: string): number => {
    const etag = at(next, path);
    if (!etag) return 0;
    if (!isBlob(path)) return contents.get(etag).byteLength;
    try {
      return statSync(inside(current().root, path)).size;
    } catch {
      throw new Moved('folder');
    }
  };
  const sizes = new Map(writes.map((path) => [path, sized(path)]));
  for (const [path, size] of sizes) if (size > maxFile) throw tooLarge(`${path} is larger`);
  /** A write's share of the request: base64, and what JSON adds. */
  const weight = (path: string): number => Math.ceil(sizes.get(path)! / 3) * 4 + Buffer.byteLength(JSON.stringify(path)) + 160;
  const weigh = (paths: readonly string[]): number => paths.reduce((sum, path) => sum + weight(path), ENVELOPE_BYTES);
  const writeOf = (path: string): LinkWrite => {
    const etag = at(next, path);
    return {
      path,
      content: etag ? Buffer.from(contents.get(etag)).toString('base64') : null,
      if_match: at(site, path),
      ...(numbers ? { by: state.people[path] ? ('person' as const) : ('agent' as const) } : {}),
    };
  };
  const batches = (paths: readonly string[]): string[][] => {
    const out: string[][] = [];
    let room = 0;
    for (const path of paths) {
      if (!out.length || weight(path) > room) {
        out.push([]);
        room = Math.min(BATCH_BYTES, maxBody - ENVELOPE_BYTES);
      }
      out.at(-1)!.push(path);
      room -= weight(path);
    }
    return out;
  };
  /** Sent in requests of their own, each file for itself; what the site refuses because it has another one is Moved. */
  const sendEach = async (paths: readonly string[], what: string): Promise<void> => {
    for (const batch of batches(paths)) {
      if (weigh(batch) > maxBody) throw tooLarge(`${batch[0]} is larger`);
      const answer = await client.writeFiles(id, batch.map(writeOf));
      s.took(answer);
      await step(what);
      for (const result of answer.results ?? []) {
        if (result.etag) site.set(result.path, result.etag);
        else site.delete(result.path);
      }
      const taken = (answer.results ?? []).filter((result) => result.etag === at(next, result.path));
      s.taken(taken.map((result) => result.path));
      if (taken.length < batch.length) throw new Moved('site');
    }
  };

  // Said before anything goes out: what each file was made from, should no answer come back. With the files of a request
  // that ended in the middle, and are there already: they are still of one piece with these.
  const touched = writes.filter((path) => !isBlob(path));
  const earlier = state.sending;
  const remember = async (): Promise<void> => {
    const sending: CopyState['sending'] = {};
    for (const path of new Set([...Object.keys(earlier), ...touched])) {
      const etag = at(next, path);
      const inPlace = at(site, path) !== at(before, path);
      if (!touched.includes(path) && !inPlace) continue;
      sending[path] = { local: at(local, path), site: at(before, path), sent: inPlace && at(site, path) !== etag ? [at(site, path), etag] : [etag] };
      for (const one of [at(local, path), at(before, path)]) if (one && !o.kept.has(id, one) && contents.known(one)) o.kept.put(id, contents.get(one), one);
    }
    await step('kept');
    state.sending = sending;
    save();
    await step('sending');
  };

  if (!numbers) {
    await remember();
    return sendEach([...writes.filter(isBlob), ...touched], 'answered');
  }
  let rest = writes;
  if (weigh(rest) > maxBody) {
    const blobs = writes.filter((path) => isBlob(path) && at(next, path));
    await sendEach(blobs, 'blobs');
    rest = writes.filter((path) => !blobs.includes(path));
    if (weigh(rest) > maxBody) throw tooLarge('Its changes are larger together');
    if (!rest.length) return;
  }
  await remember();
  const answer = await client.writeFiles(id, rest.map(writeOf), true);
  await step('answered');
  if (answer.refused || (answer.results ?? []).some((result) => 'conflict' in result && result.conflict)) {
    // Nothing was written: nothing is on its way but what an earlier one left there.
    state.sending = earlier;
    save();
    throw new Moved('site');
  }
  s.took(answer);
  s.taken(rest);
}
