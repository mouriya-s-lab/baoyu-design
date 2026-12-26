/**
 * What a snapshot carries beyond the artifact folder's own files (`web-share-files.ts`), and how a copy of it is made
 * into an artifact again (`share-copy.ts`).
 *
 * - **Flattened.** An artifact of a type with a page of its own (`isSiteKindType`: frame-host runs the type's
 *   `index.html`; a custom type, not a page type) shared to a service that does not show that type but shows pages goes
 *   as a `page`: the type's `index.html` and `artifact-type/` go beside the artifact's own files, and win over the
 *   artifact's own at those paths (frame-host never served those to its page). Its database (`db/`) and its uploads
 *   (`_blobs/`, at `_blob/<id>`) go as for any artifact. The page is the type's as it is at the upload: the share does
 *   not follow the type's updates until it is updated again, and on the service it has only what the service gives
 *   every page (its own data, read-only, and its viewer), never the sites the type may reach.
 * - **Where it came from.** `_artifact.json` ({@link WEB_SHARE_ORIGIN_PATH}): the artifact's marker without its id, in a
 *   revision that has something to say: one flattened from a type, or one made with a template the person did not
 *   leave out. Nothing else changes, so a share with nothing to say has the files it always had.
 * - **Copy back.** A copy of a flattened share is that type's artifact again where a type of its uid is here (the
 *   type's files left out of it), else a page that keeps them and says which type it was and where to get it.
 */

import { createHash } from 'node:crypto';
import { lstatSync, readdirSync, readFileSync, type Dirent } from 'node:fs';
import { join } from 'node:path';
import {
  WEB_SHARE_ORIGIN_PATH,
  archiveIncludes,
  keptHashHolds,
  readStaticDeclaration,
  webSharePathKey,
  webSharePathProblem,
  type ArtifactFlattenedFrom,
  type ArtifactRecord,
  type ArtifactTemplateRef,
  type WebShareFlattened,
  type WebShareOrigin,
} from '@openartifactsai/protocol';
import { markerSourceOf, typeMismatch } from './type-packages.ts';
import { hereFirst, isSiteKindType, type TypeInfo, type TypeRegistry } from './types.ts';
import { isSharedPicture, listSharedFiles, type HashCache, type SharedFile, type SharedListing } from './web-share-files.ts';

/** The type a flattened share's page is made from. */
export type FlattenType = Pick<TypeInfo, 'id' | 'uid' | 'scope' | 'dir' | 'version' | 'network' | 'title' | 'runtime' | 'openArtifacts'>;

/** How one revision goes up: the manifest's type and release, flattened from a type or not, and what it says of where it came from. */
export interface SnapshotPlan {
  type: string;
  release: string | null;
  /** The type whose page goes with it, when it is flattened. */
  flatten: FlattenType | null;
  /** `_artifact.json`, or `null` when there is nothing to say. */
  origin: WebShareOrigin | null;
}

/** A revision's files with what the plan adds: the type's files and the artifact's own they replace. */
export interface SnapshotListing extends SharedListing {
  /** The type's files in it, and their bytes. */
  typeFiles: number;
  typeBytes: number;
  /** The artifact's own files at the type's paths (`index.html`, `artifact-type/`), left out. */
  shadowed: number;
}

/** The two hash caches of one artifact's listing: its folder's, and its type folder's. */
export interface SnapshotCaches {
  own: HashCache;
  type: HashCache;
}

/** Paths a type with a page of its own serves itself, never the artifact's (frame-host's `typePath`, but `SKILL.md`). */
export function typePagePath(path: string): boolean {
  const low = path.toLowerCase();
  return low === 'index.html' || low === 'artifact-type' || low.startsWith('artifact-type/');
}

/**
 * The type an artifact is flattened from when it goes to a service that shows `types`: its type, when the service
 * does not show it but shows pages, and the type is one with a page of its own that is the one it was made with.
 */
export function flattensFor(record: Pick<ArtifactRecord, 'id' | 'title' | 'type' | 'typeUid'>, type: FlattenType | null, types: readonly string[]): FlattenType | null {
  if (types.includes(record.type) || !types.includes('page')) return null;
  return flattenable(record, type);
}

/** `type`, when an artifact of it can be flattened: a type with a page of its own, the one the artifact was made with. */
export function flattenable(record: Pick<ArtifactRecord, 'id' | 'title' | 'type' | 'typeUid'>, type: FlattenType | null): FlattenType | null {
  if (!type || type.id !== record.type || !isSiteKindType(type) || typeMismatch(record, type)) return null;
  return type;
}

/** The capabilities a type's page declares (read as literal data, never run); `{}` without a declaration or a readable one. */
export function declaredCapabilities(dir: string): Record<string, unknown> {
  try {
    return readStaticDeclaration(readFileSync(join(dir, 'index.html'), 'utf8'))?.capabilities ?? {};
  } catch {
    return {};
  }
}

/** The template the artifact was made with, when it has one. */
const templateOf = (record: Pick<ArtifactRecord, 'template'>): ArtifactTemplateRef | null => record.template ?? null;

/**
 * How `record` goes up. `flatten`: the type it is flattened from ({@link flattensFor}, or for an update, the one its
 * share was flattened from), else `null`. `type`: its type here, for its uid's source. `template`: whether the share
 * names the template it was made with.
 */
export function snapshotPlan(record: Pick<ArtifactRecord, 'type' | 'typeRelease' | 'typeUid' | 'template'>, o: { type: FlattenType | null; flatten: FlattenType | null; template: boolean }): SnapshotPlan {
  const template = o.template ? templateOf(record) : null;
  if (o.flatten) {
    const type = o.flatten;
    const capabilities = declaredCapabilities(type.dir);
    const flattenedFrom: ArtifactFlattenedFrom = { type: type.id, uid: type.uid, source: markerSourceOf(type), release: type.version, ...(type.network.length ? { network: [...type.network] } : {}) };
    const origin: WebShareOrigin = {
      type: 'page',
      release: null,
      ...(Object.keys(capabilities).length ? { capabilities } : {}),
      flattenedFrom,
      ...(template ? { template } : {}),
    };
    return { type: 'page', release: null, flatten: type, origin };
  }
  const release = record.typeRelease ?? null;
  if (!template) return { type: record.type, release, flatten: null, origin: null };
  const origin: WebShareOrigin = {
    type: record.type,
    release,
    ...(record.typeUid ? { typeUid: record.typeUid, ...(o.type && o.type.uid === record.typeUid ? { typeSource: markerSourceOf(o.type) } : {}) } : {}),
    template,
  };
  return { type: record.type, release, flatten: null, origin };
}

const sha256Of = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');

/** `_artifact.json` as a file of the revision. */
export function originFile(origin: WebShareOrigin): SharedFile {
  const data = Buffer.from(`${JSON.stringify(origin, null, 2)}\n`);
  return { path: WEB_SHARE_ORIGIN_PATH, size: data.byteLength, sha256: sha256Of(data), file: '', data };
}

/**
 * The type's files a flattened page goes with: its `index.html` and everything under `artifact-type/`, at those paths;
 * no dot file, nothing an export leaves out, no link (not followed, as the archive does not follow them). `cache` keeps
 * each file's sha256 by size and time (`keptHashHolds`); paths no longer there are dropped from it.
 */
export function typePageFiles(dir: string, cache: HashCache): SharedFile[] {
  const found: SharedFile[] = [];
  const seen = new Set<string>();
  const add = (path: string, full: string): void => {
    if (webSharePathProblem(path) || seen.has(webSharePathKey(path))) return;
    let stat;
    try {
      stat = lstatSync(full);
    } catch {
      return;
    }
    if (!stat.isFile()) return;
    let sha256: string;
    const known = cache.get(path);
    if (keptHashHolds(known, stat.size, stat.mtimeMs)) sha256 = known!.sha256;
    else {
      const readAt = Date.now();
      let bytes: Buffer;
      try {
        bytes = readFileSync(full);
      } catch {
        return;
      }
      sha256 = sha256Of(bytes);
      cache.set(path, { size: bytes.length, mtimeMs: stat.mtimeMs, readAt, sha256 });
    }
    seen.add(webSharePathKey(path));
    found.push({ path, size: cache.get(path)?.size ?? stat.size, sha256, file: full });
  };
  add('index.html', join(dir, 'index.html'));
  const walk = (folder: string, rel: string): void => {
    let entries: Dirent[];
    try {
      entries = readdirSync(folder, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
      const path = `${rel}/${entry.name}`;
      if (entry.name.startsWith('.') || !archiveIncludes(path)) continue;
      if (entry.isDirectory()) walk(join(folder, entry.name), path);
      else if (entry.isFile()) add(path, join(folder, entry.name));
    }
  };
  walk(join(dir, 'artifact-type'), 'artifact-type');
  const kept = new Set(found.map((f) => f.path));
  for (const path of [...cache.keys()]) if (!kept.has(path)) cache.delete(path);
  return found;
}

const byPath = (a: SharedFile, b: SharedFile): number => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);

const ORIGIN_KEY = webSharePathKey(WEB_SHARE_ORIGIN_PATH);

/** Paths of a revision that are the client's, never a file of the folder. */
const clientsOwn = (path: string): boolean => webSharePathKey(path) === ORIGIN_KEY || isSharedPicture(webSharePathKey(path));

/**
 * The files of one revision of the folder at `root` as `plan` sends them: the folder's own (`listSharedFiles`, but a
 * file of its own named `_artifact.json` or `_pictures/<key>.png`, which are the client's: counted as hidden), and when
 * it says so the type's page (replacing the folder's own `index.html` and `artifact-type/`) and `_artifact.json`, and
 * the `pictures` made for it (`web-share-pictures.ts`), sorted by path. With nothing to add, the folder's own listing
 * as it is.
 */
export function snapshotListing(root: string, plan: SnapshotPlan, caches: SnapshotCaches, pictures: readonly SharedFile[] = []): SnapshotListing {
  const listed = listSharedFiles(root, caches.own);
  const kept = listed.files.filter((f) => !clientsOwn(f.path));
  const own = kept.length < listed.files.length ? { ...listed, files: kept, leftOut: { ...listed.leftOut, hidden: listed.leftOut.hidden + listed.files.length - kept.length } } : listed;
  if (!plan.flatten && !plan.origin && !pictures.length) return { ...own, bytes: own.files.reduce((sum, f) => sum + f.size, 0), typeFiles: 0, typeBytes: 0, shadowed: 0 };
  let shadowed = 0;
  const added: SharedFile[] = [];
  if (plan.flatten) added.push(...typePageFiles(plan.flatten.dir, caches.type));
  if (plan.origin) added.push(originFile(plan.origin));
  const taken = new Set(added.map((f) => webSharePathKey(f.path)));
  const files = own.files.filter((f) => {
    const replaced = taken.has(webSharePathKey(f.path)) || (!!plan.flatten && typePagePath(f.path));
    if (replaced) shadowed++;
    return !replaced;
  });
  const all = [...files, ...added, ...pictures].sort(byPath);
  const typeFiles = plan.flatten ? added.filter((f) => f.path !== WEB_SHARE_ORIGIN_PATH) : [];
  return {
    files: all,
    bytes: all.reduce((sum, f) => sum + f.size, 0),
    leftOut: own.leftOut,
    typeFiles: typeFiles.length,
    typeBytes: typeFiles.reduce((sum, f) => sum + f.size, 0),
    shadowed: plan.flatten ? shadowed : 0,
  };
}

/** {@link WebShareFacts.flattened} of a plan and its listing. */
export function flattenedFacts(plan: SnapshotPlan, listing: SnapshotListing): WebShareFlattened | undefined {
  const type = plan.flatten;
  if (!type) return undefined;
  return {
    type: type.id,
    title: type.title,
    files: listing.typeFiles,
    bytes: listing.typeBytes,
    shadowed: listing.shadowed,
    capabilities: Object.keys(plan.origin?.capabilities ?? {}),
    network: [...type.network],
  };
}

// ---- a copy of a share, made into an artifact again -----------------------------------------------------------------

/**
 * The type a copy of a flattened share becomes again here, by {@link ArtifactFlattenedFrom}: its id, or none. `off`:
 * the type is here but turned off in settings, so the copy is not its artifact (as if it were not here).
 */
export type CopyTypeFinder = (from: ArtifactFlattenedFrom) => { id: string; off?: true } | null;

/**
 * Finds the type a copy of a flattened share is that type's artifact again with, as an import finds a type
 * (`readArtifactArchive`): one of the uid (the one of the same id first), or, for a type with no uid, the one of its
 * id; only a type with a page of its own. One turned off in settings is answered `off`.
 */
export function copyTypeFinder(registry: Pick<TypeRegistry, 'list'>, workspace: string | null): CopyTypeFinder {
  return (from) => {
    const visible = hereFirst(registry.list(workspace));
    const type = from.uid ? (visible.find((t) => t.id === from.type && t.uid === from.uid) ?? visible.find((t) => t.uid === from.uid)) : visible.find((t) => t.id === from.type);
    if (!type || !isSiteKindType(type)) return null;
    return type.enabled === false ? { id: type.id, off: true } : { id: type.id };
  };
}

/**
 * The capabilities a page copied from a flattened share keeps of its type's: what works on a copied page and asks the
 * person for nothing. A model (`sample`), connectors (`mcp`) and other sites (`network`) are left out: the page came
 * from the web.
 */
export const COPIED_PAGE_CAPABILITIES: readonly string[] = ['db', 'artifact', 'assets', 'downloads', 'comments', 'user', 'room', 'permissions', 'embed'];

/** How a copy is made: its marker, which of the share's folder paths it keeps, what it says, and the type it is again. */
export interface CopyPlan {
  marker: Record<string, unknown>;
  keep: (folder: string) => boolean;
  notes: string[];
  /** The type it is that type's artifact again with, when it was flattened and that type is here. */
  restored: string | null;
}

/** Someone else's words, safe in a sentence. */
const said = (text: unknown): string => String(text ?? '').replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g, ' ').trim().slice(0, 200);

/** Where to get the type a copied page was made with, as a sentence's end. */
function installHint(from: ArtifactFlattenedFrom): string {
  const source = from.source && from.source !== 'local' && from.source !== 'builtin' ? said(from.source) : null;
  const back = `then import the link again to have it as a ${said(from.type)} artifact`;
  if (source && /^https?:\/\//i.test(source)) return `Install that type (open-artifacts types install ${source}), ${back}.`;
  if (source) return `Install that type's package (${source}) with open-artifacts types install, ${back}.`;
  return `Get that type from whoever shared it (its .zip, or the GitHub repository it is in) and install it, ${back}.`;
}

/**
 * How a copy of a share is made from its manifest's type and release and its `_artifact.json` (`origin`, `null` when
 * it has none). `_artifact.json` itself is never kept, nor the pictures made for the revision. With no origin, the
 * marker names the manifest's type and release, as always. Flattened from a type (a `page` whose origin names
 * `flattenedFrom`): with that type here and on (`find`), the copy is its artifact again, without the type's
 * `index.html` and `artifact-type/`; else a page that keeps them, the capabilities it may keep
 * ({@link COPIED_PAGE_CAPABILITIES}), and notes on which type it was and where to get it (or, when it is here but
 * turned off, how to turn it on).
 */
export function copyPlan(manifest: { type: string; type_release?: string | null }, origin: WebShareOrigin | null, find?: CopyTypeFinder): CopyPlan {
  const release = typeof manifest.type_release === 'string' && manifest.type_release ? manifest.type_release : null;
  const base = { type: manifest.type, ...(release ? { release } : {}) };
  const artifacts = (folder: string): boolean => folder !== WEB_SHARE_ORIGIN_PATH && !isSharedPicture(folder);
  if (!origin) return { marker: base, keep: artifacts, notes: [], restored: null };
  const template = origin.template ? { template: origin.template } : {};
  const from = manifest.type === 'page' ? origin.flattenedFrom : undefined;
  if (!from) {
    // The share's own type: its uid and where it came from, when the share names them for that type.
    const uid = origin.type === manifest.type && origin.typeUid ? { typeUid: origin.typeUid, ...(origin.typeSource ? { typeSource: origin.typeSource } : {}) } : {};
    return { marker: { ...base, ...uid, ...template }, keep: artifacts, notes: [], restored: null };
  }
  const found = find?.(from) ?? null;
  if (found && !found.off) {
    return {
      marker: { type: found.id, ...(from.release ? { release: from.release } : {}), ...(from.uid ? { typeUid: from.uid, ...(from.source ? { typeSource: from.source } : {}) } : {}), ...template },
      keep: (folder) => artifacts(folder) && !typePagePath(folder),
      notes: [],
      restored: found.id,
    };
  }
  const asked = Object.keys(origin.capabilities ?? {});
  const capabilities = Object.fromEntries(Object.entries(origin.capabilities ?? {}).filter(([name]) => COPIED_PAGE_CAPABILITIES.includes(name)));
  const dropped = asked.filter((name) => !COPIED_PAGE_CAPABILITIES.includes(name)).map(said);
  const network = (from.network ?? []).map(said);
  const which = `It was an artifact of the type ${said(from.type)}${from.uid ? ` (uid ${said(from.uid)})` : ''}`;
  const notes = [
    found
      ? `${which}, which is turned off on this computer: the copy is a page, with that type's page as it was when it was shared. Turn the type on (open-artifacts types enable ${found.id}, or Settings → Types), then import the link again to have it as a ${said(from.type)} artifact.`
      : `${which}, which this computer does not have: the copy is a page, with that type's page as it was when it was shared. ${installHint(from)}`,
    ...(dropped.length ? [`Its type's page asked for ${dropped.join(', ')}, which a copied page does not get.`] : []),
    ...(network.length ? [`Its type's page may reach ${network.join(', ')}; the copied page reaches none of them.`] : []),
  ];
  return {
    marker: { type: 'page', ...(Object.keys(capabilities).length ? { capabilities } : {}), flattenedFrom: from, ...template },
    keep: artifacts,
    notes,
    restored: null,
  };
}

/**
 * After an import adds a folder (which writes the marker anew, with the fields the record has): puts back what the
 * imported marker said of where the artifact came from and the record does not keep, `flattenedFrom` and `template`.
 * `marker` is the imported `.artifact.json` as read; `current` the new one. Answers the marker to write, or `null`
 * when nothing is missing.
 */
export function keptOrigin(marker: Record<string, unknown>, current: Record<string, unknown>): Record<string, unknown> | null {
  const missing: Record<string, unknown> = {};
  for (const key of ['flattenedFrom', 'template'] as const) {
    const value = marker[key];
    if (value && typeof value === 'object' && !Array.isArray(value) && current[key] === undefined) missing[key] = value;
  }
  // A page's: flattened from a type only while it is a page.
  if (current.type !== 'page') delete missing.flattenedFrom;
  return Object.keys(missing).length ? { ...current, ...missing } : null;
}
