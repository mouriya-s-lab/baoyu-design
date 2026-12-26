/**
 * Marketplaces on this computer: `open-artifacts marketplace add | list | update | remove`, `types search`,
 * `types install <slug>@<marketplace>`, and the `marketplaces*` routes of the home page's Templates.
 *
 * A marketplace is an index file (`marketplace.json`, protocol `marketplace.ts`) in a GitHub repository, at an
 * `https://` address, or in a folder of this computer. Its entries are folders beside it, folders of another GitHub
 * repository, or packed types at an address. `marketplace.lock.json` beside the index, when there is one, lists each
 * entry's manifest fields and files (with their sha256): a list then takes one read, and an install fetches exactly the
 * files it lists and checks each. Without a lock each entry's `artifact-type.json` is read.
 *
 * GitHub is read through its API and raw files, never as a whole repository's archive: the commit a branch or tag
 * names now (`GET {api}/repos/<o>/<r>/commits/<ref>`), the files at that commit (`{raw}/<o>/<r>/<commit>/<path>`), and,
 * for an entry without a lock, the list of files (`GET {api}/repos/<o>/<r>/git/trees/<commit>?recursive=1`).
 * `OPEN_ARTIFACTS_GITHUB_API` and `OPEN_ARTIFACTS_GITHUB_RAW` move both (tests point them at this computer).
 *
 * Everything a marketplace sends is someone else's: fetched over `https://` only (plain `http://` only from this
 * computer), without cookies or credentials, with limits on size and time; its words are cut and kept as plain text.
 * What was read is kept under `<OPEN_ARTIFACTS_HOME>/marketplaces/<name>/` (its entries, its state, the pictures the
 * gallery asked for), so the gallery and quickstart read it without the network. The daemon reads nothing on a timer:
 * only when the person adds, updates or opens a marketplace, searches it, installs from it, or opens Templates while the
 * official one's list is old (the page asks for it).
 *
 * Adding a marketplace does not trust it: an entry becomes a package (a zip of its files, the folder named by its slug)
 * and goes through the same preview, checks and confirm as any `types install`.
 */

import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import {
  BUILTIN_TYPE_IDS,
  LIBRARY_ROUTES,
  MARKETPLACE_ALT_DIR,
  MARKETPLACE_ERROR_REASONS,
  MARKETPLACE_FILE,
  MARKETPLACE_LIMITS,
  MARKETPLACE_LOCK_FILE,
  MARKETPLACE_NAME,
  OFFICIAL_MARKETPLACE,
  OpenArtifactsError,
  PREVIEW_EXTENSIONS,
  TYPE_ID,
  TYPE_PACKAGE_LIMITS,
  adoptLegacyManifest,
  catalogLine,
  entryKey,
  exactMatch,
  freeMarketplaceName,
  galleryOf,
  inputsOf,
  isLoopbackHostName,
  isTemplateManifest,
  marketplaceInstallSource,
  marketplaceSourceText,
  networkOrigins,
  normalizeIntent,
  packagePathProblem,
  parseEntryKey,
  parseMarketplaceSource,
  readStaticDeclaration,
  startPromptsOf,
  templateBases,
  templateI18nOf,
  textWidth,
  type ArtifactTypeManifest,
  type GalleryEntry,
  type InstalledTypeEntry,
  type ManifestAuthor,
  type ManifestI18n,
  type MarketplaceAddPreview,
  type MarketplaceAddResponse,
  type MarketplaceEntriesResponse,
  type MarketplaceEntryRef,
  type MarketplaceErrorCode,
  type MarketplaceErrorReason,
  type MarketplaceIndex,
  type MarketplaceLock,
  type MarketplaceLockEntry,
  type MarketplaceLockFile,
  type MarketplaceSearchResponse,
  type MarketplaceSetting,
  type MarketplaceSource,
  type MarketplacesResponse,
  type MarketplaceView,
  type OpenArtifactsSettings,
  type QuickstartCandidate,
  type TypeScope,
  githubTypeSourceText,
  type GithubTypeSource,
  hostRefusal,
  hostTemplate,
  hostTitle,
  type HostRefusal,
} from '@openartifactsai/protocol';
import { checkTypePackage, type CheckedTypePackage } from '@openartifactsai/server-sdk/type-package';
import { unpackZipFile, zipBytes } from '@openartifactsai/server-sdk/zip';
import { agentInstallMarketplaces, bringsCode, currentHost, isHostMarketplace, sameSourceOnly } from './embedding-host.ts';
import { expandHome, files, readJson, writeFileAtomic, writeJson } from './paths.ts';
import { marketplaceNotice, oursOnly, personStep } from './person-step.ts';
import { loadSettings, saveSettings } from './settings.ts';
import { packageFolderEntries } from './type-authoring.ts';
import { listingDigest, packageDigest } from './type-changes.ts';
import { PACKAGE_DOWNLOAD_MAX, fetchTypePackage, installedIndex, siteTypeStanding } from './type-packages.ts';

// ---- where GitHub is, limits ----------------------------------------------------------------------------------------

/** GitHub's API, or `OPEN_ARTIFACTS_GITHUB_API`. */
export const githubApi = (): string => (process.env.OPEN_ARTIFACTS_GITHUB_API || 'https://api.github.com').replace(/\/+$/, '');
/** GitHub's raw files, or `OPEN_ARTIFACTS_GITHUB_RAW`. */
export const githubRaw = (): string => (process.env.OPEN_ARTIFACTS_GITHUB_RAW || 'https://raw.githubusercontent.com').replace(/\/+$/, '');

/** How long one request to a marketplace may take, the body included, ms. */
export const MARKETPLACE_FETCH_MS = 30_000;
/** An entry's `artifact-type.json`, at most. */
const MANIFEST_BYTES = 256 * 1024;
/** An entry's `index.html`, read (never run) for the capabilities its declaration names. */
const PAGE_BYTES = 4 * 1024 * 1024;
/** GitHub's list of a commit's files (for an entry without a lock). */
const TREE_BYTES = 16 * 1024 * 1024;
const MAX_REDIRECTS = 5;
/** Files of an entry fetched at once. */
const FETCHES_AT_ONCE = 4;
/** The date every file of a package made from an entry carries: the same files make the same bytes. */
const PACKED_AT = new Date(Date.UTC(2020, 0, 1));
/** At most this many entries in quickstart's `available`. */
export const AVAILABLE_MAX = 3;
/** How long the cached list of a marketplace agents install from stands before an on-demand lookup reads it again. */
export const DIRECT_STALE_MS = 24 * 60 * 60_000;
/** How old that list must be before an explicit type lookup miss refreshes it. */
export const DIRECT_MISS_REFRESH_MS = 5 * 60_000;
/** Cooldown after a failed read of it so offline calls do not stall repeatedly. */
export const DIRECT_RETRY_MS = 60_000;
/** Width budget for quickstart's lines of templates that could be installed (`official_templates`). */
export const DIRECT_CATALOG_BUDGET = 2400;

/** What quickstart says beside official `available` entries. */
export const OFFICIAL_AVAILABLE_NOTE =
  'These official marketplace templates are not installed yet. To install and use one automatically, call Artifact {action: "quickstart", type: "<entry>"} or Artifact {action: "publish", type_url: "open-artifacts://type/<entry>", title}. Otherwise choose from catalog.';

// ---- someone else's words -------------------------------------------------------------------------------------------

// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g;

/** Someone else's words as plain text: no control or direction characters, spaces collapsed, cut to `max`. */
export function plain(value: unknown, max: number): string {
  if (typeof value !== 'string') return '';
  const text = value.replace(CONTROL, ' ').replace(/\s+/g, ' ').trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/** An `https://` address (no user or password), or null. */
function httpsUrl(value: unknown, max = 500): string | null {
  if (typeof value !== 'string' || value.length > max) return null;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password ? url.href : null;
  } catch {
    return null;
  }
}

function authorOf(value: unknown): ManifestAuthor | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const v = value as Record<string, unknown>;
  const name = plain(v.name, 80);
  if (!name) return null;
  const url = httpsUrl(v.url);
  return { name, ...(url ? { url } : {}) };
}

const sha256 = (bytes: Uint8Array | string): string => createHash('sha256').update(bytes).digest('hex');
const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const encodePath = (path: string): string => path.split('/').map(encodeURIComponent).join('/');

/** A marketplace's failure: its stable code beside the words ({@link MarketplaceErrorCode}). */
function failure(code: MarketplaceErrorCode, message: string, fix?: string | null): OpenArtifactsError {
  return new OpenArtifactsError(code, message, { ...(fix ? { fix } : {}), status: code === 'not_found' ? 404 : code === 'conflict' ? 409 : code === 'unreachable' || code === 'timeout' ? 502 : 400 });
}

/** A file larger than it may be (or than its lock lists): an `invalid` failure that says so. */
function tooLarge(message: string): OpenArtifactsError {
  return Object.assign(failure('invalid', message), { tooLarge: true });
}

/** A `not_found` that says which thing is not there ({@link MarketplaceErrorReason}): the index, or the source itself. */
function missing(reason: MarketplaceErrorReason, message: string, fix?: string): OpenArtifactsError {
  return Object.assign(failure('not_found', message, fix), { reason });
}

/** The {@link MarketplaceErrorReason} an error carries (what the routes send beside its code), or null. */
export function marketplaceReason(error: unknown): MarketplaceErrorReason | null {
  const reason = (error as { reason?: unknown } | null)?.reason;
  return (MARKETPLACE_ERROR_REASONS as readonly unknown[]).includes(reason) ? (reason as MarketplaceErrorReason) : null;
}

/** The {@link MarketplaceErrorCode} of any error. */
function codeOf(error: unknown): MarketplaceErrorCode {
  const code = (error as { code?: unknown })?.code;
  if (code === 'unreachable' || code === 'timeout' || code === 'not_found' || code === 'invalid' || code === 'conflict') return code;
  if (code === 'download_failed') return 'unreachable';
  if (code === 'too_large' || code === 'bad_archive' || code === 'invalid_argument' || code === 'checksum_mismatch') return 'invalid';
  return 'error';
}

const messageOf = (error: unknown): string => String((error as Error)?.message ?? error);

// ---- fetching -------------------------------------------------------------------------------------------------------

function allowedUrl(address: string): URL {
  let url: URL;
  try {
    url = new URL(address);
  } catch {
    throw new OpenArtifactsError('invalid_argument', `${address} is not an address.`);
  }
  if (url.username || url.password) throw new OpenArtifactsError('invalid_argument', `${address} carries a user name or password: a marketplace is read without credentials.`);
  if (url.protocol === 'https:') return url;
  if (url.protocol === 'http:' && isLoopbackHostName(url.hostname)) return url;
  throw new OpenArtifactsError('invalid_argument', `${address}: a marketplace is read over https:// (plain http:// only from this computer).`);
}

/**
 * The bytes at `address`, or null when it answers 404 or 410: `https:` only (plain `http:` only to this computer),
 * redirects followed only to the same scheme (and the same origin, where the app that carries Open Artifacts keeps
 * marketplaces to one source: {@link sameSourceOnly}), no cookies or credentials, at most `maxBytes`, and
 * {@link MARKETPLACE_FETCH_MS} for all of it.
 */
export async function fetchLimited(address: string, o: { maxBytes: number; accept?: string; timeoutMs?: number }): Promise<Buffer | null> {
  const timeoutMs = o.timeoutMs ?? MARKETPLACE_FETCH_MS;
  const signal = AbortSignal.timeout(timeoutMs);
  let url = allowedUrl(address);
  const scheme = url.protocol;
  try {
    for (let hop = 0; ; hop++) {
      const response = await fetch(url.href, { redirect: 'manual', credentials: 'omit', signal, headers: { accept: o.accept ?? '*/*' } });
      if (response.status >= 300 && response.status < 400) {
        void response.body?.cancel().catch(() => undefined);
        const location = response.headers.get('location');
        if (!location || hop >= MAX_REDIRECTS) throw failure('unreachable', `${address} answered with a redirect (${response.status}) that is not followed.`);
        const next = allowedUrl(new URL(location, url).href);
        if (next.origin !== url.origin && sameSourceOnly()) throw failure('unreachable', `${address} redirects to ${next.origin}, which ${hostTitle(currentHost()!)} does not follow.`);
        if (next.protocol !== scheme) throw failure('unreachable', `${address} redirects to ${next.protocol}//: a marketplace is read with the scheme it was asked for.`);
        url = next;
        continue;
      }
      if (response.status === 404 || response.status === 410) {
        void response.body?.cancel().catch(() => undefined);
        return null;
      }
      if (!response.ok) {
        void response.body?.cancel().catch(() => undefined);
        const limited = response.status === 403 || response.status === 429;
        throw Object.assign(failure('unreachable', `${address} answered ${response.status}${limited ? ' (GitHub limits how often a computer may ask without signing in: try again later)' : ''}.`), { httpStatus: response.status });
      }
      const declared = Number(response.headers.get('content-length'));
      if (Number.isFinite(declared) && declared > o.maxBytes) {
        void response.body?.cancel().catch(() => undefined);
        throw tooLarge(`${address} is ${declared} bytes, more than ${o.maxBytes}.`);
      }
      if (!response.body) return Buffer.alloc(0);
      const reader = response.body.getReader();
      const chunks: Uint8Array[] = [];
      let size = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > o.maxBytes) {
          void reader.cancel().catch(() => undefined);
          throw tooLarge(`${address} sent more than ${o.maxBytes} bytes.`);
        }
        chunks.push(value);
      }
      return Buffer.concat(chunks);
    }
  } catch (error) {
    if (error instanceof OpenArtifactsError) throw error;
    const name = (error as Error)?.name;
    if (name === 'TimeoutError' || name === 'AbortError') throw failure('timeout', `${address} did not answer within ${timeoutMs / 1000} s.`);
    throw failure('unreachable', `${address} could not be reached (${(error as Error)?.cause ? String(((error as Error).cause as Error)?.message ?? (error as Error).cause) : messageOf(error)}).`);
  }
}

const parseJson = (bytes: Buffer, where: string): unknown => {
  try {
    return JSON.parse(bytes.toString('utf8')) as unknown;
  } catch (error) {
    throw failure('invalid', `${where} is not JSON (${messageOf(error)}).`);
  }
};

// ---- places: where a marketplace's files are ------------------------------------------------------------------------

/** One file a place lists: its path under the folder asked for, its size, and whether it is a plain file. */
interface Listed {
  path: string;
  size: number;
  kind: 'file' | 'other';
}

/** Where a marketplace's (or an entry's) files are: read one, list a folder's. */
export interface Place {
  /** The commit it is read at (GitHub), or null. */
  commit: string | null;
  /** A file under its root, or null when it is not there. */
  read(path: string, maxBytes: number): Promise<Buffer | null>;
  /** The files under `folder` (`''`: its root), paths relative to it; null when the place cannot list (an address). */
  list(folder: string): Promise<Listed[] | null>;
  /** Where `path` is, in messages. */
  where(path: string): string;
}

const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

/** The commit `ref` names now in a GitHub repository (its default branch's head without one). */
export async function githubCommit(repo: string, ref: string | undefined): Promise<string> {
  if (!REPO.test(repo)) throw failure('invalid', `${repo} is not a GitHub repository (owner/name).`);
  const named = ref || 'HEAD';
  const bytes = await fetchLimited(`${githubApi()}/repos/${repo}/commits/${encodePath(named)}`, { maxBytes: 4096, accept: 'application/vnd.github.sha' }).catch((error: unknown) => {
    // GitHub answers 422 for a ref the repository does not have, and 409 for a repository with no commit yet.
    const status = (error as { httpStatus?: unknown })?.httpStatus;
    if (status === 422) throw missing('no_source', `GitHub's ${repo} has no ${named}.`);
    if (status === 409) throw missing('no_index', `GitHub's ${repo} is empty: it has no ${MARKETPLACE_FILE}.`);
    throw error;
  });
  if (bytes === null) throw missing('no_source', `GitHub has no ${repo}${ref ? ` at ${ref}` : ''} (or it is private: a marketplace is read without signing in).`);
  const commit = bytes.toString('utf8').trim().toLowerCase();
  if (!/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(commit)) throw failure('invalid', `GitHub did not answer a commit for ${repo} at ${named}.`);
  return commit;
}

/** A GitHub repository's files at `commit`, under `root` (a folder of it, or the whole repository). */
export function githubPlace(repo: string, commit: string, root?: string): Place {
  const base = root ? `${root.replace(/^\/+|\/+$/g, '')}/` : '';
  let tree: Promise<Array<{ path: string; type: string; mode: string; size: number }>> | null = null;
  const fetchTree = async (): Promise<Array<{ path: string; type: string; mode: string; size: number }>> => {
    const where = `the files of ${repo} at ${commit.slice(0, 12)}`;
    const bytes = await fetchLimited(`${githubApi()}/repos/${repo}/git/trees/${commit}?recursive=1`, { maxBytes: TREE_BYTES, accept: 'application/vnd.github+json' });
    if (bytes === null) throw failure('not_found', `GitHub has no list of ${where}.`);
    const body = parseJson(bytes, where);
    if (!isObject(body) || !Array.isArray(body.tree)) throw failure('invalid', `GitHub's list of ${where} is not a tree.`);
    if (body.truncated === true) {
      throw failure('invalid', `${repo} has too many files for GitHub to list at once.`, 'Its publisher adds marketplace.lock.json (open-artifacts marketplace build): then each entry lists its own files.');
    }
    return body.tree.filter(isObject).map((t) => ({ path: String(t.path ?? ''), type: String(t.type ?? ''), mode: String(t.mode ?? ''), size: Number(t.size ?? 0) || 0 }));
  };
  return {
    commit,
    read: (path, maxBytes) => fetchLimited(`${githubRaw()}/${repo}/${commit}/${encodePath(base + path)}`, { maxBytes }),
    list: async (folder) => {
      tree ??= fetchTree();
      const prefix = `${base}${folder ? `${folder.replace(/\/+$/, '')}/` : ''}`;
      return (await tree)
        .filter((t) => t.path.startsWith(prefix) && t.type !== 'tree')
        .map((t) => ({ path: t.path.slice(prefix.length), size: t.size, kind: t.type === 'blob' && t.mode !== '120000' ? ('file' as const) : ('other' as const) }));
    },
    where: (path) => `${repo}/${base}${path} at ${commit.slice(0, 12)}`,
  };
}

/** The path of `rel` inside `root`, or null when it would leave it (a `..`, or a link that leads out). */
function insideFolder(root: string, rel: string): string | null {
  const full = resolve(root, ...rel.split('/').filter(Boolean));
  const back = relative(root, full);
  if (back === '..' || back.startsWith(`..${sep}`) || isAbsolute(back)) return null;
  try {
    const real = realpathSync(full);
    const realRoot = realpathSync(root);
    const r = relative(realRoot, real);
    if (r === '..' || r.startsWith(`..${sep}`) || isAbsolute(r)) return null;
  } catch {
    // Not there: the read says so.
  }
  return full;
}

/** A folder of this computer. A link in it is not followed: it is listed as one, and refused when read. */
export function directoryPlace(root: string): Place {
  return {
    commit: null,
    read: async (path, maxBytes) => {
      const file = insideFolder(root, path);
      if (!file) return null;
      let st;
      try {
        st = lstatSync(file);
      } catch {
        return null;
      }
      if (st.isSymbolicLink()) throw failure('invalid', `${file} is a link: a marketplace's files are plain files.`);
      if (!st.isFile()) return null;
      if (st.size > maxBytes) throw tooLarge(`${file} is ${st.size} bytes, more than ${maxBytes}.`);
      return readFileSync(file);
    },
    list: async (folder) => {
      const dir = insideFolder(root, folder);
      if (!dir || !existsSync(dir) || !statSync(dir).isDirectory()) return null;
      return packageFolderEntries(dir)
        .filter((e) => e.kind !== 'dir')
        .map((e) => ({ path: e.path, size: e.size, kind: e.kind === 'file' ? ('file' as const) : ('other' as const) }));
    },
    where: (path) => join(root, ...path.split('/').filter(Boolean)),
  };
}

/** The folder of an index at an address: files are read relative to it; it cannot be listed. */
function urlPlace(indexUrl: string): Place {
  return {
    commit: null,
    read: (path, maxBytes) => fetchLimited(new URL(encodePath(path), indexUrl).href, { maxBytes }),
    list: async () => null,
    where: (path) => new URL(encodePath(path), indexUrl).href,
  };
}

/** A place under a folder of another. */
function subPlace(place: Place, folder: string): Place {
  const pre = folder ? `${folder.replace(/\/+$/, '')}/` : '';
  return {
    commit: place.commit,
    read: (path, maxBytes) => place.read(pre + path, maxBytes),
    list: (sub) => place.list(pre + sub),
    where: (path) => place.where(pre + path),
  };
}

// ---- the index and the lock -----------------------------------------------------------------------------------------

/** Where an entry is: a folder of the marketplace, a folder of another GitHub repository, or a package at an address. */
export type EntryWhere =
  | { kind: 'folder'; folder: string }
  | { kind: 'github'; repo: string; path: string; ref?: string }
  | { kind: 'package'; url: string; sha256: string };

/** An index's entry as written, checked, or null. */
function entryRefOf(raw: unknown): MarketplaceEntryRef | null {
  if (!isObject(raw)) return null;
  if (typeof raw.package === 'string') {
    if (typeof raw.sha256 !== 'string' || !/^[0-9a-f]{64}$/i.test(raw.sha256)) return null;
    return { package: raw.package, sha256: raw.sha256.toLowerCase() };
  }
  if (typeof raw.source === 'string' && raw.source.trim() && raw.source.length <= 500) {
    return { source: raw.source.trim(), ...(typeof raw.ref === 'string' && raw.ref.trim() ? { ref: raw.ref.trim().slice(0, 200) } : {}) };
  }
  return null;
}

/** The entry as one line, in messages. */
export const refText = (ref: MarketplaceEntryRef): string => ('package' in ref ? ref.package : `${ref.source}${ref.ref ? `#${ref.ref}` : ''}`);
const sameRef = (a: MarketplaceEntryRef, b: MarketplaceEntryRef): boolean => JSON.stringify(entryRefOf(a)) === JSON.stringify(entryRefOf(b));

/** Whether an entry's files are not in the marketplace's own folder: another repository's, or a package at an address. */
const isElsewhere = (ref: MarketplaceEntryRef): boolean => 'package' in ref || ref.source.startsWith('github:');

/** Where `ref` is ({@link EntryWhere}), or why it cannot be read. */
export function entryWhere(ref: MarketplaceEntryRef): EntryWhere {
  if ('package' in ref) {
    allowedUrl(ref.package);
    return { kind: 'package', url: ref.package, sha256: ref.sha256 };
  }
  if (ref.source.startsWith('github:')) {
    const parsed = parseMarketplaceSource(ref.source);
    if (!parsed || parsed.source !== 'github' || !parsed.path) throw failure('invalid', `${ref.source} is not a folder of a GitHub repository (github:owner/repo/path/to/type).`);
    const pinned = ref.ref ?? parsed.ref;
    return { kind: 'github', repo: parsed.repo, path: parsed.path, ...(pinned ? { ref: pinned } : {}) };
  }
  const folder = ref.source.replace(/^\.\/+/, '').replace(/\/+$/, '');
  const bad = folder ? packagePathProblem(folder) : 'nothing';
  if (bad) throw failure('invalid', `${ref.source} is not a folder inside the marketplace (it has ${bad}).`);
  return { kind: 'folder', folder };
}

/** `marketplace.json` read and checked: its name, its words cut, its entries (each checked; what is not an entry is left out). */
export function parseIndex(bytes: Buffer, where: string): { index: MarketplaceIndex; notes: string[] } {
  const raw = parseJson(bytes, where);
  if (!isObject(raw)) throw failure('invalid', `${where} is not a JSON object.`);
  if (raw.schema !== 1) throw failure('invalid', `${where} is not a marketplace index this runtime reads ("schema": 1).`);
  const name = typeof raw.name === 'string' ? raw.name : '';
  if (!MARKETPLACE_NAME.test(name)) throw failure('invalid', `${where}: "name" must be lower-case letters, digits and "-" (at most 40), not ${JSON.stringify(raw.name)}.`);
  if (!Array.isArray(raw.entries)) throw failure('invalid', `${where} has no "entries" list.`);
  if (raw.entries.length > MARKETPLACE_LIMITS.entries) throw failure('invalid', `${where} lists ${raw.entries.length} entries: a marketplace has at most ${MARKETPLACE_LIMITS.entries}.`);
  const notes: string[] = [];
  const entries: MarketplaceEntryRef[] = [];
  raw.entries.forEach((item, i) => {
    const ref = entryRefOf(item);
    if (ref) entries.push(ref);
    else notes.push(`entries[${i}] is not an entry ({ "source": "./folder" } or { "package": "https://…", "sha256": "…" }): left out.`);
  });
  const title = plain(raw.title, MARKETPLACE_LIMITS.title);
  const description = plain(raw.description, MARKETPLACE_LIMITS.description);
  const owner = authorOf(raw.owner);
  return { index: { schema: 1, name, ...(title ? { title } : {}), ...(description ? { description } : {}), ...(owner ? { owner } : {}), entries }, notes };
}

/** An entry's files as a lock lists them, checked; null when any is not a file a package may hold. */
function lockFilesOf(raw: unknown): MarketplaceLockFile[] | null {
  if (!Array.isArray(raw) || raw.length > TYPE_PACKAGE_LIMITS.files) return null;
  const out: MarketplaceLockFile[] = [];
  for (const f of raw) {
    if (!isObject(f) || typeof f.path !== 'string' || packagePathProblem(f.path)) return null;
    const size = Number(f.size);
    if (!Number.isInteger(size) || size < 0 || size > TYPE_PACKAGE_LIMITS.fileBytes) return null;
    if (typeof f.sha256 !== 'string' || !/^[0-9a-f]{64}$/i.test(f.sha256)) return null;
    out.push({ path: f.path, size, sha256: f.sha256.toLowerCase() });
  }
  return out;
}

/**
 * One entry as a card shows it, from its manifest (`raw`, anyone's JSON: every field checked, words cut), the
 * capabilities its page declares, and its files when they are known (`paths`; `files` and `digest` for the lock).
 * The same shape whether a lock said it or the entry's folder did ({@link MarketplaceLockEntry}).
 */
export function lockEntryOf(
  ref: MarketplaceEntryRef,
  raw: unknown,
  o: { capabilities: readonly string[]; paths: readonly string[] | null; files?: MarketplaceLockFile[]; digest?: string },
): MarketplaceLockEntry {
  if (!isObject(raw)) throw failure('invalid', 'Its artifact-type.json is not a JSON object.');
  const m = adoptLegacyManifest(raw as ArtifactTypeManifest & Record<string, unknown>);
  const slug = typeof m.slug === 'string' ? m.slug : '';
  if (!TYPE_ID.test(slug)) throw failure('invalid', `Its "slug" ${JSON.stringify(m.slug)} is not a type id.`);
  const uid = typeof m.uid === 'string' ? m.uid.trim() : '';
  if (!uid || uid.length > 100) throw failure('invalid', `${slug} has no "uid".`);
  const name = plain(m.name, MARKETPLACE_LIMITS.title);
  const version = plain(m.version, 40);
  if (!name || !version) throw failure('invalid', `${slug} has no "name" or "version".`);
  const has = (path: string): boolean => !packagePathProblem(path) && (o.paths === null || o.paths.includes(path));
  const g = galleryOf(m);
  const iconFile = typeof m.icon === 'object' && m.icon && typeof m.icon.file === 'string' ? m.icon.file : null;
  const icon = iconFile && has(iconFile) ? iconFile : o.paths?.includes('icon.svg') ? 'icon.svg' : null;
  const license = plain(m.license, 60);
  const homepage = httpsUrl(m.homepage);
  const author = authorOf(m.author);
  const when = plain(m.when, MARKETPLACE_LIMITS.description);
  const i18n = templateI18nOf(m);
  return {
    ref,
    slug,
    uid,
    name,
    version,
    description: plain(m.description, MARKETPLACE_LIMITS.description),
    base: isTemplateManifest(m) ? templateBases(m) : null,
    intents: (Array.isArray(m.intents) ? m.intents : []).map((i) => plain(i, 80)).filter(Boolean).slice(0, 20),
    ...(when ? { when } : {}),
    gallery: {
      ...(g.title ? { title: g.title } : {}),
      ...(g.summary ? { summary: g.summary } : {}),
      ...(g.category ? { category: g.category } : {}),
      tags: g.tags,
      preview: g.preview.filter((p) => has(p) && PREVIEW_EXTENSIONS.some((ext) => p.toLowerCase().endsWith(ext))),
      needs: g.needs,
      related: g.related,
      ...(g.series ? { series: g.series } : {}),
    },
    ...(author ? { author } : {}),
    ...(license ? { license } : {}),
    ...(homepage ? { homepage } : {}),
    icon,
    inputs: inputsOf(m),
    templates: startPromptsOf(m),
    capabilities: [...new Set(o.capabilities.filter((c) => typeof c === 'string' && c.length <= 80))].slice(0, 50),
    network: networkOrigins(m),
    ...(Object.keys(i18n).length ? { i18n } : {}),
    ...(o.files ? { files: o.files } : {}),
    ...(o.digest ? { digest: o.digest } : {}),
  };
}

/** One entry of a lock read back: checked as if its manifest said it (a lock is anyone's file too). */
function lockedEntryOf(raw: unknown): MarketplaceLockEntry | null {
  if (!isObject(raw)) return null;
  const ref = entryRefOf(raw.ref);
  if (!ref) return null;
  const listed = raw.files === undefined ? undefined : lockFilesOf(raw.files);
  if (listed === null) return null;
  const digest = typeof raw.digest === 'string' && /^[0-9a-f]{64}$/i.test(raw.digest) ? raw.digest.toLowerCase() : undefined;
  if (listed && digest && listingDigest(listed) !== digest) return null;
  const icon = typeof raw.icon === 'string' ? raw.icon : null;
  const manifest = {
    slug: raw.slug,
    uid: raw.uid,
    name: raw.name,
    version: raw.version,
    description: raw.description,
    ...(Array.isArray(raw.base) ? { base: raw.base } : {}),
    intents: raw.intents,
    when: raw.when,
    gallery: raw.gallery,
    author: raw.author,
    license: raw.license,
    homepage: raw.homepage,
    ...(icon ? { icon: { file: icon } } : {}),
    inputs: raw.inputs,
    templates: raw.templates,
    i18n: raw.i18n,
    openArtifacts: { network: raw.network },
  };
  try {
    return lockEntryOf(ref, manifest, {
      capabilities: Array.isArray(raw.capabilities) ? raw.capabilities.filter((c): c is string => typeof c === 'string') : [],
      paths: listed ? listed.map((f) => f.path) : null,
      ...(listed ? { files: listed } : {}),
      ...(digest ? { digest } : {}),
    });
  } catch {
    return null;
  }
}

/** `marketplace.lock.json` read and checked against its index's name; entries that do not check are left out (noted). */
export function parseLock(bytes: Buffer, name: string, where: string): { lock: MarketplaceLock; notes: string[] } {
  const raw = parseJson(bytes, where);
  if (!isObject(raw) || raw.schema !== 1 || !Array.isArray(raw.entries)) throw failure('invalid', `${where} is not a marketplace lock ("schema": 1, "entries").`);
  if (raw.name !== name) throw failure('invalid', `${where} is the lock of ${JSON.stringify(raw.name)}, not of ${name}.`);
  const notes: string[] = [];
  const entries: MarketplaceLockEntry[] = [];
  raw.entries.slice(0, MARKETPLACE_LIMITS.entries).forEach((item, i) => {
    const entry = lockedEntryOf(item);
    if (entry) entries.push(entry);
    else notes.push(`${where}: entries[${i}] does not check (a field, a file or its digest): read from its folder instead.`);
  });
  return { lock: { schema: 1, name, entries }, notes };
}

/** The capabilities an `index.html` declares, read as literal data (never run); none without a declaration. */
export function declaredCapabilities(html: Buffer | null): string[] {
  if (!html) return [];
  try {
    const decl = readStaticDeclaration(html.toString('utf8'));
    return decl ? Object.keys(decl.capabilities) : [];
  } catch {
    return [];
  }
}

// ---- packages -------------------------------------------------------------------------------------------------------

/** A package entry fetched (as `types install <address>` fetches one) and checked against the sha256 its index gives. */
export async function loadPackageEntry(where: Extract<EntryWhere, { kind: 'package' }>): Promise<{ bytes: Uint8Array; pkg: CheckedTypePackage }> {
  const bytes = await fetchTypePackage(where.url, { maxBytes: PACKAGE_DOWNLOAD_MAX });
  const got = sha256(bytes);
  if (got !== where.sha256) throw new OpenArtifactsError('checksum_mismatch', `${where.url} is not the package its marketplace lists: its sha256 is ${got}, not ${where.sha256}.`);
  return { bytes, pkg: await checkTypePackage(bytes, where.url) };
}

/** A package's files as a place. */
function packagePlace(bytes: Uint8Array, pkg: CheckedTypePackage, label: string): Place {
  return {
    commit: null,
    read: async (path, maxBytes) => {
      const item = pkg.files.find((f) => f.path === path);
      if (!item) return null;
      if (item.entry.size > maxBytes) throw tooLarge(`${path} of ${label} is ${item.entry.size} bytes, more than ${maxBytes}.`);
      return unpackZipFile(bytes, item);
    },
    list: async () => pkg.files.map((f) => ({ path: f.path, size: f.entry.size, kind: 'file' as const })),
    where: (path) => `${label}: ${path}`,
  };
}

// ---- the cache ------------------------------------------------------------------------------------------------------

/**
 * One entry as kept: the lock's fields, where it is in the marketplace (a folder of it, when it is one), and, for one
 * read without a lock, how many plain files its listing had and their total size (GitHub's list of files, a folder of
 * this computer, its package). A cache written before `listed` was kept has none: {@link entryFiles} is then null.
 */
export interface CachedEntry extends MarketplaceLockEntry {
  folder?: string;
  listed?: { count: number; bytes: number };
}

/** The files a listing has (plain files only), counted and summed; undefined for none or no listing. */
function listedOf(items: ReadonlyArray<{ size: number; kind?: 'file' | 'other' }> | null): CachedEntry['listed'] {
  const plainFiles = (items ?? []).filter((f) => f.kind !== 'other');
  if (!plainFiles.length) return undefined;
  return { count: plainFiles.length, bytes: plainFiles.reduce((n, f) => n + (Number.isFinite(f.size) && f.size > 0 ? f.size : 0), 0) };
}

/**
 * {@link GalleryEntry.files} of a kept entry: its lock's files (each with its size), else what its listing had when it
 * was read, else null (a cache from before, a lock entry without files, an index at an address without a lock). Read
 * as someone else's data: a kept file is not trusted to have the right shape.
 */
export function entryFiles(entry: Pick<CachedEntry, 'files' | 'listed'>): GalleryEntry['files'] {
  if (Array.isArray(entry.files) && entry.files.length) {
    let bytes = 0;
    for (const f of entry.files) {
      const size = Number((f as { size?: unknown })?.size);
      if (!Number.isInteger(size) || size < 0) return null;
      bytes += size;
    }
    return { count: entry.files.length, bytes };
  }
  const listed = entry.listed;
  if (!isObject(listed)) return null;
  const count = Number(listed.count);
  const bytes = Number(listed.bytes);
  return Number.isInteger(count) && count > 0 && Number.isInteger(bytes) && bytes >= 0 ? { count, bytes } : null;
}

/** A marketplace as last read: its index's words, the commit or digest, its entries. */
export interface CachedRead {
  name: string;
  /** {@link marketplaceSourceText} of the source it was read from: a cache of another source is not this one's. */
  sourceText: string;
  title: string | null;
  description: string | null;
  owner: ManifestAuthor | null;
  /** The commit (GitHub) or the first 12 hex of the index's (and lock's) sha256. */
  at: string;
  readAt: string;
  /** Read from its lock. */
  locked: boolean;
  entries: CachedEntry[];
  /** Entries left out, and why. */
  notes: string[];
}

/** The state of a marketplace's last read: when, and its failure if it failed. */
interface CachedState {
  sourceText: string;
  readAt: string;
  error: string | null;
  code: MarketplaceErrorCode | null;
}

const cacheDir = (name: string): string => join(files.marketplaces(), name);
const readFile = (name: string): string => join(cacheDir(name), 'read.json');
const stateFile = (name: string): string => join(cacheDir(name), 'state.json');
const imagesDir = (name: string): string => join(cacheDir(name), 'images');

/** What `name` was last read as from `source`, or null (never read, or read from another source). */
export function cachedRead(name: string, source: MarketplaceSource): CachedRead | null {
  if (!MARKETPLACE_NAME.test(name)) return null;
  const read = readJson<CachedRead | null>(readFile(name), null);
  if (!read || typeof read !== 'object' || read.sourceText !== marketplaceSourceText(source) || !Array.isArray(read.entries)) return null;
  return read;
}

function cachedState(name: string, source: MarketplaceSource): CachedState | null {
  const state = readJson<CachedState | null>(stateFile(name), null);
  return state && state.sourceText === marketplaceSourceText(source) ? state : null;
}

// ---- reading a marketplace ------------------------------------------------------------------------------------------

/** A marketplace's index, lock and files, read now. */
export interface FetchedMarketplace {
  index: MarketplaceIndex;
  lock: MarketplaceLock | null;
  place: Place;
  at: string;
  notes: string[];
}

/** The place of a marketplace's source, and where its index is looked for. */
async function placeOf(source: MarketplaceSource): Promise<{ place: Place; indexAt: string[] }> {
  if (source.source === 'github') {
    const commit = await githubCommit(source.repo, source.ref);
    return { place: githubPlace(source.repo, commit, source.path), indexAt: ['', `${MARKETPLACE_ALT_DIR}/`] };
  }
  if (source.source === 'directory') {
    const root = resolve(expandHome(source.path));
    if (!existsSync(root) || !statSync(root).isDirectory()) throw missing('no_source', `${root} is not a folder.`);
    return { place: directoryPlace(root), indexAt: ['', `${MARKETPLACE_ALT_DIR}/`] };
  }
  allowedUrl(source.url);
  return { place: urlPlace(source.url), indexAt: [] };
}

/** Reads a marketplace's index and its lock now ({@link FetchedMarketplace}). */
export async function fetchMarketplace(source: MarketplaceSource): Promise<FetchedMarketplace> {
  const { place, indexAt } = await placeOf(source);
  let indexBytes: Buffer | null = null;
  let lockBytes: Buffer | null = null;
  let where = '';
  if (source.source === 'url') {
    where = source.url;
    indexBytes = await fetchLimited(source.url, { maxBytes: MARKETPLACE_LIMITS.indexBytes, accept: 'application/json' });
    if (indexBytes !== null) lockBytes = await place.read(MARKETPLACE_LOCK_FILE, MARKETPLACE_LIMITS.indexBytes);
  } else {
    for (const dir of indexAt) {
      indexBytes = await place.read(`${dir}${MARKETPLACE_FILE}`, MARKETPLACE_LIMITS.indexBytes);
      if (indexBytes === null) continue;
      where = place.where(`${dir}${MARKETPLACE_FILE}`);
      lockBytes = await place.read(`${dir}${MARKETPLACE_LOCK_FILE}`, MARKETPLACE_LIMITS.indexBytes);
      break;
    }
  }
  if (indexBytes === null) {
    throw missing('no_index', `${marketplaceSourceText(source)} has no ${MARKETPLACE_FILE}${source.source === 'url' ? '' : ` (nor ${MARKETPLACE_ALT_DIR}/${MARKETPLACE_FILE})`}.`);
  }
  const { index, notes } = parseIndex(indexBytes, where);
  let lock: MarketplaceLock | null = null;
  if (lockBytes !== null) {
    try {
      const read = parseLock(lockBytes, index.name, where.replace(MARKETPLACE_FILE, MARKETPLACE_LOCK_FILE));
      lock = read.lock;
      notes.push(...read.notes);
    } catch (error) {
      notes.push(`${messageOf(error)} Its entries are read one by one.`);
    }
  }
  const at = place.commit ?? sha256(Buffer.concat([indexBytes, lockBytes ?? Buffer.alloc(0)])).slice(0, 12);
  return { index, lock, place, at, notes };
}

/** One entry read from where it is (no lock, or the lock does not list it). */
async function readEntry(ref: MarketplaceEntryRef, place: Place): Promise<CachedEntry> {
  const where = entryWhere(ref);
  if (where.kind === 'package') {
    const { bytes, pkg } = await loadPackageEntry(where);
    const entry = lockEntryOf(ref, pkg.manifest, { capabilities: pkg.capabilities, paths: pkg.files.map((f) => f.path), digest: await packageDigest(bytes, pkg.files) });
    const sizes = listedOf(pkg.files.map((f) => ({ size: f.entry.size })));
    return sizes ? { ...entry, listed: sizes } : entry;
  }
  const at = where.kind === 'github' ? githubPlace(where.repo, await githubCommit(where.repo, where.ref), where.path) : subPlace(place, where.folder);
  const manifest = await at.read('artifact-type.json', MANIFEST_BYTES);
  if (manifest === null) throw failure('not_found', `${at.where('artifact-type.json')} is not there.`);
  const listed = await at.list('');
  const entry: CachedEntry = lockEntryOf(ref, parseJson(manifest, at.where('artifact-type.json')), {
    capabilities: declaredCapabilities(await at.read('index.html', PAGE_BYTES)),
    paths: listed ? listed.filter((f) => f.kind === 'file').map((f) => f.path) : null,
  });
  // The sizes its listing gave (GitHub's list of files has them; a folder of this computer is read for them).
  const sizes = listedOf(listed);
  return { ...entry, ...(where.kind === 'folder' ? { folder: where.folder } : {}), ...(sizes ? { listed: sizes } : {}) };
}

/**
 * All the entries of a fetched marketplace: from its lock where it lists them, else read one by one (failures noted).
 * Where a marketplace is kept to its own folder ({@link sameSourceOnly}), one that is elsewhere is not read to be listed:
 * its lock's words list it with the reason ({@link entryBlocked}), and without them there is only a note.
 */
async function entriesOf(fetched: FetchedMarketplace): Promise<{ entries: CachedEntry[]; notes: string[]; locked: boolean }> {
  const notes = [...fetched.notes];
  const entries: CachedEntry[] = [];
  let fromLock = 0;
  for (const ref of fetched.index.entries) {
    const locked = fetched.lock?.entries.find((e) => sameRef(e.ref, ref));
    try {
      if (locked) {
        const where = entryWhere(ref);
        entries.push(where.kind === 'folder' ? { ...locked, ref, folder: where.folder } : { ...locked, ref });
        fromLock++;
      } else if (isElsewhere(ref) && sameSourceOnly()) {
        notes.push(`${refText(ref)}: not in the marketplace's own folder, so ${hostTitle(currentHost()!)} does not read it; left out.`);
      } else entries.push(await readEntry(ref, fetched.place));
    } catch (error) {
      notes.push(`${refText(ref)}: ${messageOf(error)}`);
    }
  }
  // One slug, one entry: `<slug>@<marketplace>` names one thing.
  const seen = new Set<string>();
  const unique = entries.filter((e) => {
    if (seen.has(e.slug)) {
      notes.push(`${refText(e.ref)}: another entry is ${e.slug} already; left out.`);
      return false;
    }
    if (BUILTIN_TYPE_IDS.includes(e.slug)) {
      notes.push(`${refText(e.ref)}: ${e.slug} is a built-in type's id; left out.`);
      return false;
    }
    seen.add(e.slug);
    return true;
  });
  return { entries: unique, notes, locked: fetched.index.entries.length > 0 && fromLock === fetched.index.entries.length };
}

// ---- settings -------------------------------------------------------------------------------------------------------

/** A stored setting, when it is one (a source of a kind this runtime reads). */
function settingOf(value: unknown): MarketplaceSetting | null {
  if (!isObject(value) || !isObject(value.source)) return null;
  const s = value.source;
  let source: MarketplaceSource | null = null;
  if (s.source === 'github' && typeof s.repo === 'string' && REPO.test(s.repo)) {
    source = { source: 'github', repo: s.repo, ...(typeof s.path === 'string' && s.path ? { path: s.path } : {}), ...(typeof s.ref === 'string' && s.ref ? { ref: s.ref } : {}) };
  } else if (s.source === 'url' && typeof s.url === 'string') source = { source: 'url', url: s.url };
  else if (s.source === 'directory' && typeof s.path === 'string' && s.path) source = { source: 'directory', path: s.path };
  if (!source) return null;
  return { source, ...(typeof value.addedAt === 'string' ? { addedAt: value.addedAt } : {}) };
}

/** The marketplaces `settings` names, each with its setting (those whose setting is not one are left out). */
export function configuredMarketplaces(settings: Pick<OpenArtifactsSettings, 'marketplaces'>): Array<{ name: string; setting: MarketplaceSetting }> {
  const all = isObject(settings.marketplaces) ? settings.marketplaces : {};
  const out: Array<{ name: string; setting: MarketplaceSetting }> = [];
  for (const [name, value] of Object.entries(all)) {
    const setting = MARKETPLACE_NAME.test(name) ? settingOf(value) : null;
    if (setting) out.push({ name, setting });
  }
  return out;
}

/**
 * Whether `source` may be used here: always, unless `allowedMarketplaces` is set; then only a source it names as
 * {@link marketplaceSourceText} writes it (a GitHub one with or without its `#ref`).
 */
export function marketplaceAllowed(settings: Pick<OpenArtifactsSettings, 'allowedMarketplaces'>, source: MarketplaceSource): boolean {
  const list = settings.allowedMarketplaces;
  if (!Array.isArray(list)) return true;
  const text = marketplaceSourceText(source);
  const bare = source.source === 'github' ? marketplaceSourceText({ ...source, ref: undefined } as MarketplaceSource) : text;
  return list.some((item) => typeof item === 'string' && (item.trim() === text || item.trim() === bare));
}

/**
 * Whether `given` is the marketplace added as `added`: the same source, or, for GitHub, the same repository (whatever
 * its letters' case) and folder given without a branch or tag, as a repository's address is copied from the browser
 * (the official one is added at `#main`).
 */
export function sameMarketplace(added: MarketplaceSource, given: MarketplaceSource): boolean {
  if (marketplaceSourceText(added) === marketplaceSourceText(given)) return true;
  if (added.source !== 'github' || given.source !== 'github') return false;
  const ref = (s: { ref?: string }) => s.ref ?? '';
  return added.repo.toLowerCase() === given.repo.toLowerCase() && (added.path ?? '') === (given.path ?? '') && (!given.ref || ref(added) === ref(given));
}

/** The official marketplace: its name and its repository's folder ({@link OFFICIAL_MARKETPLACE}), whatever the ref. */
export function isOfficial(name: string, source: MarketplaceSource): boolean {
  const official = OFFICIAL_MARKETPLACE.source as Extract<MarketplaceSource, { source: 'github' }>;
  return name === OFFICIAL_MARKETPLACE.name && source.source === 'github' && source.repo.toLowerCase() === official.repo && (source.path ?? '') === (official.path ?? '');
}

/** Whether the genuine official marketplace is configured in `settings` and allowed by `allowedMarketplaces`. */
export function officialMarketplaceAllowed(settings: Pick<OpenArtifactsSettings, 'marketplaces' | 'allowedMarketplaces'>): boolean {
  const found = configuredMarketplaces(settings).find((m) => m.name === OFFICIAL_MARKETPLACE.name);
  return !!found && isOfficial(found.name, found.setting.source) && marketplaceAllowed(settings, found.setting.source);
}

/** `marketplaces` of the settings without the host's own ({@link isHostMarketplace}): what `settings.json` keeps. */
const withoutHost = (marketplaces: unknown): Record<string, MarketplaceSetting> =>
  isObject(marketplaces) ? (Object.fromEntries(Object.entries(marketplaces).filter(([name]) => !isHostMarketplace(name))) as Record<string, MarketplaceSetting>) : {};

/** A name a marketplace may be added under ({@link MARKETPLACE_NAME}), or why not. */
function nameToAdd(name: string): string {
  if (!MARKETPLACE_NAME.test(name)) throw new OpenArtifactsError('invalid_argument', `${JSON.stringify(name)} cannot name a marketplace: lower-case letters, digits and "-", at most 40.`);
  return name;
}

/**
 * Who has `name` already, for `source` to be added under it: another marketplace added here (its source, as
 * {@link marketplaceSourceText} writes it), or the official marketplace (its name is its own, added here or not); null
 * when it is free.
 */
function nameHolder(name: string, source: MarketplaceSource, configured: ReadonlyArray<{ name: string; setting: MarketplaceSetting }>): { by: string; official: boolean } | null {
  if (name === OFFICIAL_MARKETPLACE.name && !isOfficial(name, source)) return { by: marketplaceSourceText(OFFICIAL_MARKETPLACE.source), official: true };
  const taken = configured.find((m) => m.name === name);
  return taken ? { by: marketplaceSourceText(taken.setting.source), official: false } : null;
}

/** A name to suggest when `name` is taken ({@link freeMarketplaceName}): never one added here or the official one. */
export function freeName(name: string, source: MarketplaceSource, configured: ReadonlyArray<{ name: string }>): string {
  return freeMarketplaceName(name, source, configured.map((m) => m.name));
}

// ---- quickstart ------------------------------------------------------------------------------------------------------

/** One entry quickstart names when the intent names it exactly and no installed type (`available`). */
export interface AvailableEntry {
  entry: string;
  name: string;
  summary: string;
  base: string[] | null;
  marketplace: string;
  official: boolean;
  /** An agent may install it by itself ({@link Marketplaces.installsDirectly}); else the person decides. */
  direct: boolean;
}

/** {@link Marketplaces.lookup}: an entry, or why `<slug>@<name>` names none here. */
export type EntryLookup =
  | { found: 'entry'; uid: string; entry: AvailableEntry; official: boolean; blocked?: HostRefusal }
  | { found: 'none' | 'unread'; official: boolean }
  | { found: 'no-marketplace' };

/** {@link Marketplaces.resolveDirect}: what a lookup in the marketplaces an agent installs from found for a missing type. */
export type DirectTypeLookup =
  | { kind: 'disabled' }
  | { kind: 'unreachable'; marketplace: string; error: string | null }
  | { kind: 'exact'; slug: string; marketplace: string; uid: string; entry: AvailableEntry }
  | { kind: 'candidates'; entries: AvailableEntry[]; tied?: boolean };

/** {@link Marketplaces.directQuickstart}: matches and one line per template that could be installed, for quickstart. */
export interface DirectQuickstartResult {
  available: AvailableEntry[];
  catalog: string[];
  more: number;
  official: boolean;
  /** The entry of the first line, to name as an example. */
  first: string | null;
}

/** One entry of a marketplace an agent installs from. */
interface DirectEntry {
  entry: CachedEntry;
  marketplace: string;
  official: boolean;
}

interface DirectRead {
  name: string;
  official: boolean;
  read: CachedRead;
  entries: CachedEntry[];
}

/**
 * Why the host of this home does not offer an entry, by what its index says of it. Whether a template brings code shows
 * in its files, which are read when it is installed: here only what its bases or its files' names tell.
 */
function entryBlocked(e: Pick<CachedEntry, 'ref' | 'slug' | 'base' | 'files'>): HostRefusal | null {
  const base = e.base ?? [];
  return hostRefusal(currentHost(), { id: e.slug, scope: 'installed', base, elsewhere: isElsewhere(e.ref), scripts: bringsCode(base, (e.files ?? []).map((f) => f.path).filter((p) => p.startsWith('starter')), () => '') });
}

/** An entry as the host of this home offers it: what every list, search and answer shows of it. */
const asOffered = (e: CachedEntry): CachedEntry => hostTemplate(currentHost(), e);

/**
 * Entries as an agent reads them: `direct` is said only where it says something `official` does not, and only when true
 * (an app's own marketplace an agent installs from).
 */
export function entriesShown(entries: readonly AvailableEntry[]): Array<Omit<AvailableEntry, 'direct'> & { direct?: true }> {
  const said = entries.some((e) => e.direct && !e.official);
  return entries.map(({ direct, ...entry }) => ({ ...entry, ...(said && direct ? { direct: true as const } : {}) }));
}

/** What an agent does with entries it does not install by itself: install on request, have the app ask the person, or tell them. */
export type InstallWay = 'install' | 'ask' | 'tell';

/**
 * quickstart's fields for entries it found (none: nothing): `available`, the installation guidance,
 * and the notice that their words are their publishers'. Those an agent may install by itself (`direct`) are
 * installed when used; the others go the `way` of this computer.
 */
export function availableFields(available: readonly AvailableEntry[], way: InstallWay = 'tell'): { available?: ReturnType<typeof entriesShown>; available_note?: string; marketplace_notice?: string } {
  if (!available.length) return {};
  const direct = available.filter((e) => e.direct);
  const official = direct.every((e) => e.official);
  const intro = 'The request names these marketplace entries, which are not installed here.';
  const auto = `${official ? 'Official entries (official: true)' : 'Entries with direct: true'} install and start automatically when passed as type to quickstart or type_url to publish. `;
  const one = !direct.length ? 'one' : official ? 'a non-official entry' : 'another entry';
  let note: string;
  if (direct.length === available.length) note = official ? OFFICIAL_AVAILABLE_NOTE : OFFICIAL_AVAILABLE_NOTE.replace('official ', '');
  else {
    const rest =
      way === 'install'
        ? `Install ${one} only if the person explicitly requests that installation (open-artifacts types install <entry>).`
        : way === 'ask'
          ? `To use ${one}, pass its entry as type_url to publish: the app then asks the person whether to install it.`
          : personStep(
              'templates',
              direct.length ? 'install the others' : 'install one',
              `${direct.length ? `For ${one}` : 'To use one'}, ask the person to install it from Templates on the home page (or with open-artifacts types install <entry> in their own terminal); you cannot install it.`,
            );
    note = `${intro} ${direct.length ? auto : ''}${rest} Otherwise choose from catalog.`;
  }
  return { available: entriesShown(available), available_note: note, marketplace_notice: marketplaceNotice() };
}

// ---- the marketplaces of this computer ------------------------------------------------------------------------------

/** A type of this computer, as standing is decided against it ({@link siteTypeStanding}). */
type LocalType = { id: string; uid: string | null; scope: TypeScope; version: string | null };

/** An entry fetched and made into a package: what `types.preview { entry }` previews and stages. */
export interface EntryPackage {
  bytes: Uint8Array;
  /** `<marketplace>:<slug>@<at>` ({@link marketplaceInstallSource}). */
  source: string;
  marketplace: NonNullable<InstalledTypeEntry['marketplace']>;
  sourceText: string;
  official: boolean;
  uid: string;
  /**
   * The files are the ones the marketplace lists for the entry, checked: a folder's against its lock (each file's size
   * and sha256, the whole against the digest), a package against the sha256 its index gives. False for a folder read
   * without a lock (it lists none). A mismatch never gets here: it is a `checksum_mismatch`.
   */
  verified: boolean;
}

/** What {@link Marketplaces} is made with. */
export interface MarketplacesOptions {
  /** Reads the settings in effect (default: from disk). */
  settings?: () => OpenArtifactsSettings;
  /** Called once the settings were written. */
  changed?: () => void;
  /** The types of this computer, for how each entry stands here. */
  locals?: () => LocalType[];
  /** How often each official template was installed (`statistics.ts`): `kept` as last read, `read` asking when it is time. */
  installs?: { kept(): Record<string, number> | null; read(): Promise<Record<string, number> | null> };
}

/** The marketplaces of this computer (see the module comment). */
export class Marketplaces {
  private readonly reading = new Map<string, Promise<CachedRead>>();

  private readonly o: MarketplacesOptions;

  constructor(o: MarketplacesOptions = {}) {
    this.o = o;
  }

  private settings(): OpenArtifactsSettings {
    return this.o.settings?.() ?? loadSettings();
  }

  /** `name`'s setting, refused when it is not added here or not allowed. */
  private setting(name: string): MarketplaceSetting {
    const found = configuredMarketplaces(this.settings()).find((m) => m.name === name);
    if (!found) throw failure('not_found', `No marketplace ${name} here.`, oursOnly('open-artifacts marketplace list shows them; open-artifacts marketplace add <source> adds one.'));
    if (!marketplaceAllowed(this.settings(), found.setting.source)) {
      throw new OpenArtifactsError('not_granted', `This computer's settings allow only the marketplaces in allowedMarketplaces: ${name} (${marketplaceSourceText(found.setting.source)}) is not one.`, { status: 403 });
    }
    return found.setting;
  }

  /** One marketplace as the gallery lists it. */
  view(name: string, setting: MarketplaceSetting): MarketplaceView {
    const read = cachedRead(name, setting.source);
    const state = cachedState(name, setting.source);
    const allowed = marketplaceAllowed(this.settings(), setting.source);
    return {
      name,
      title: read?.title ?? null,
      description: read?.description ?? null,
      owner: read?.owner ?? null,
      source: setting.source,
      sourceText: marketplaceSourceText(setting.source),
      official: isOfficial(name, setting.source),
      at: read?.at ?? null,
      readAt: state?.readAt ?? read?.readAt ?? null,
      entries: read ? read.entries.length : null,
      error: !allowed ? "This computer's settings allow only the marketplaces in allowedMarketplaces: this one is not read." : (state?.error ?? null),
      code: !allowed ? 'error' : (state?.code ?? null),
      ...(isHostMarketplace(name) ? { fixed: true as const } : {}),
    };
  }

  /** `GET marketplaces`. */
  list(): MarketplacesResponse {
    return { marketplaces: configuredMarketplaces(this.settings()).map(({ name, setting }) => this.view(name, setting)), ...(currentHost()?.marketplaces?.userAdded === false ? { mayAdd: false as const } : {}), ...(currentHost()?.types?.local === false ? { mayMake: false as const } : {}), notice: marketplaceNotice() };
  }

  /**
   * Reads `name` now and keeps what it read. A failure is kept as its state (the entries read before stay) and thrown.
   * Two reads of one marketplace at once share one.
   */
  async refresh(name: string, fetched?: FetchedMarketplace): Promise<CachedRead> {
    const setting = this.setting(name);
    const running = this.reading.get(name);
    if (running) return running;
    const work = this.read(name, setting.source, fetched).finally(() => this.reading.delete(name));
    this.reading.set(name, work);
    return work;
  }

  /** Reads `name` (or keeps `fetched`, what `add` read of it a moment ago) and keeps it. */
  private async read(name: string, source: MarketplaceSource, already?: FetchedMarketplace): Promise<CachedRead> {
    const sourceText = marketplaceSourceText(source);
    const readAt = new Date().toISOString();
    try {
      const fetched = already ?? (await fetchMarketplace(source));
      const { entries, notes, locked } = await entriesOf(fetched);
      const read: CachedRead = {
        name,
        sourceText,
        title: fetched.index.title ?? null,
        description: fetched.index.description ?? null,
        owner: fetched.index.owner ?? null,
        at: fetched.at,
        readAt,
        locked,
        entries,
        notes: notes.map((n) => plain(n, 400)).slice(0, 100),
      };
      writeJson(readFile(name), read);
      writeJson(stateFile(name), { sourceText, readAt, error: null, code: null } satisfies CachedState);
      return read;
    } catch (error) {
      writeJson(stateFile(name), { sourceText, readAt, error: plain(messageOf(error), 500), code: codeOf(error) } satisfies CachedState);
      throw error;
    }
  }

  /** What `name` was read as last, or a read now when it never was. */
  private async current(name: string): Promise<CachedRead> {
    return cachedRead(name, this.setting(name).source) ?? (await this.refresh(name));
  }

  /**
   * `marketplace add <source> [--as <name>]`: reads it (it must have an index), names it (`as`, else its index's name),
   * and adds it to the settings. A source added already is read again; a name another source has is a conflict; the
   * official name is the official marketplace's only; `allowedMarketplaces` decides what may be added.
   */
  async add(input: string, o: { as?: string | null } = {}): Promise<MarketplaceAddResponse> {
    const { source, settings, configured, same } = this.toAdd(input);
    if (same && o.as && o.as !== same.name) {
      throw failure('conflict', `${marketplaceSourceText(source)} is added already, as ${same.name}.`, oursOnly(`Remove it first (open-artifacts marketplace remove ${same.name}) to add it under another name.`));
    }
    if (same) return this.answer(same.name, await this.refresh(same.name));
    const fetched = await fetchMarketplace(source);
    const name = nameToAdd(o.as || fetched.index.name);
    const holder = nameHolder(name, source, configured);
    if (holder?.official) {
      throw failure('conflict', `${OFFICIAL_MARKETPLACE.name} is the official marketplace's name: ${marketplaceSourceText(source)} is not it.`, oursOnly(`Add it under another name: open-artifacts marketplace add ${input} --as <name>.`));
    }
    if (holder) {
      throw failure('conflict', `A marketplace named ${name} is added already (${holder.by}).`, oursOnly(`Add this one under another name: open-artifacts marketplace add ${input} --as <name>.`));
    }
    // The host's own are not the person's settings: they come from its file, whatever order they were added in.
    const all = withoutHost(settings.marketplaces);
    saveSettings({ marketplaces: { ...all, [name]: { source, addedAt: new Date().toISOString() } } });
    this.o.changed?.();
    rmSync(cacheDir(name), { recursive: true, force: true });
    return this.answer(name, await this.refresh(name, fetched));
  }

  /**
   * `marketplaces.add { source, as?, preview: true }`: reads it now as {@link add} would, and answers what adding it
   * would add ({@link MarketplaceAddPreview}), writing nothing (no setting, no cache, no picture). Refused as an add is
   * (the source's form, `allowedMarketplaces`), and fails as a read does (its index or its source not there, unreachable,
   * not an index). A source added already answers `added`, its name here; a name another source has (or the official
   * name, for any other source) answers `nameTaken` with a free name to suggest, instead of the conflict an add is.
   */
  async preview(input: string, o: { as?: string | null } = {}): Promise<MarketplaceAddPreview & { notes?: string[] }> {
    const { source, configured, same } = this.toAdd(input);
    const fetched = await fetchMarketplace(source);
    let name: string;
    let nameTaken: MarketplaceAddPreview['nameTaken'] = null;
    if (same) name = same.name;
    else {
      name = nameToAdd(o.as || fetched.index.name);
      const holder = nameHolder(name, source, configured);
      if (holder) nameTaken = { by: holder.by, suggestion: freeName(name, source, configured) };
    }
    const { entries, notes } = await entriesOf(fetched);
    const locals = this.o.locals?.() ?? [];
    const installed = installedIndex().types;
    const marketplace: MarketplaceView = {
      name,
      title: fetched.index.title ?? null,
      description: fetched.index.description ?? null,
      owner: fetched.index.owner ?? null,
      source,
      sourceText: marketplaceSourceText(source),
      official: isOfficial(name, source),
      at: fetched.at,
      readAt: new Date().toISOString(),
      entries: entries.length,
      error: null,
      code: null,
    };
    const clean = notes.map((n) => plain(n, 400)).slice(0, 100);
    return {
      preview: true,
      name,
      marketplace,
      // Pictures are served from what was kept of a marketplace added here: none yet.
      entries: entries.map((e) => ({ ...this.galleryEntry(name, e, locals, installed), preview: [], icon: null })),
      added: same ? same.name : null,
      nameTaken,
      ...(clean.length ? { notes: clean } : {}),
    };
  }

  /**
   * What `add` and `preview` start from: the source given, read ({@link parseMarketplaceSource}; a folder absolute, an
   * address one a marketplace may be read at), and refused when `allowedMarketplaces` does not name it; with the
   * settings, the marketplaces added here, and the one of the same source, if any.
   */
  private toAdd(input: string): { source: MarketplaceSource; settings: OpenArtifactsSettings; configured: Array<{ name: string; setting: MarketplaceSetting }>; same: { name: string; setting: MarketplaceSetting } | undefined } {
    const source = parseMarketplaceSource(input);
    if (!source) {
      throw new OpenArtifactsError('invalid_argument', `${JSON.stringify(input)} is not a marketplace: give owner/repo[/path][#ref], an https:// address of its marketplace.json, or a folder.`);
    }
    if (source.source === 'directory') {
      const path = expandHome(source.path);
      if (!isAbsolute(path)) throw new OpenArtifactsError('invalid_argument', `${source.path}: a folder is given as an absolute path.`);
      source.path = resolve(path);
    }
    if (source.source === 'url') allowedUrl(source.url);
    const settings = this.settings();
    const host = currentHost();
    if (host?.marketplaces?.userAdded === false && !marketplaceAllowed(settings, source)) {
      throw new OpenArtifactsError('not_granted', `${hostTitle(host)} does not let marketplaces be added.`, { status: 403, fix: 'Use the templates it offers.' });
    }
    if (!marketplaceAllowed(settings, source)) {
      const allowed = (settings.allowedMarketplaces ?? []).join(', ') || 'none';
      throw new OpenArtifactsError('not_granted', `This computer's settings allow only the marketplaces in allowedMarketplaces (${allowed}): ${marketplaceSourceText(source)} is not one.`, {
        status: 403,
        fix: "Ask whoever manages this computer's settings.json to add it to allowedMarketplaces.",
      });
    }
    const configured = configuredMarketplaces(settings);
    const same = configured.find((m) => sameMarketplace(m.setting.source, source));
    return { source, settings, configured, same };
  }

  private answer(name: string, read: CachedRead): MarketplaceAddResponse & { notes?: string[] } {
    const setting = this.setting(name);
    return { marketplace: this.view(name, setting), entries: read.entries.length, ...(read.notes.length ? { notes: read.notes } : {}) };
  }

  /** `marketplace remove <name>`: out of the settings, its cache gone. The types installed from it stay (named in the answer). */
  remove(name: string): { removed: string; installed: string[] } {
    const settings = this.settings();
    if (isHostMarketplace(name)) throw new OpenArtifactsError('not_granted', `The marketplace ${name} comes with ${hostTitle(currentHost()!)}: it is not removed here.`, { status: 403 });
    const all = withoutHost(settings.marketplaces);
    if (!Object.hasOwn(all, name)) throw failure('not_found', `No marketplace ${name} here.`, oursOnly('open-artifacts marketplace list shows them.'));
    delete all[name];
    saveSettings({ marketplaces: all });
    this.o.changed?.();
    rmSync(cacheDir(name), { recursive: true, force: true });
    const installed = Object.values(installedIndex().types)
      .filter((e) => e.marketplace?.name === name)
      .map((e) => e.id);
    return { removed: name, installed };
  }

  /**
   * `marketplace update [name]`: reads it (or every one) again. Installed types do not change. One that fails is said
   * in its view (and, for one named, thrown).
   */
  async update(name?: string | null): Promise<MarketplaceAddResponse | MarketplacesResponse> {
    if (name) return this.answer(name, await this.refresh(name));
    const settings = this.settings();
    for (const m of configuredMarketplaces(settings)) {
      if (!marketplaceAllowed(settings, m.setting.source)) continue;
      await this.refresh(m.name).catch(() => undefined);
    }
    return this.list();
  }

  /** How an entry stands here, by its digest (or a package's sha256), as a connected site's types do. */
  private standing(entry: CachedEntry, locals: readonly LocalType[], installed: Readonly<Record<string, InstalledTypeEntry>>): Pick<GalleryEntry, 'standing' | 'local'> {
    const packageSha = 'package' in entry.ref ? entry.ref.sha256 : '';
    const byDigest = !!entry.digest;
    const index = byDigest ? Object.fromEntries(Object.entries(installed).map(([id, e]) => [id, { ...e, sha256: e.digest ?? '' }])) : installed;
    // Read without a lock, an entry has no digest: the copy installed from it stands as installed while the versions agree.
    const same = !byDigest && !packageSha ? Object.values(installed).find((e) => e.uid === entry.uid && e.version === entry.version) : undefined;
    const { standing, local } = siteTypeStanding({ id: entry.slug, uid: entry.uid, sha256: entry.digest ?? (packageSha || same?.sha256 || '') }, locals, index);
    return { standing, local: local ? { id: local.id, version: local.version, scope: local.scope, ...(local.installedFrom ? { installedFrom: local.installedFrom } : {}) } : null };
  }

  /**
   * Whether a type was installed from the official marketplace. Its name is its own (`nameHolder`), so it still is once
   * the person removed the marketplace; one of that name written into the settings by hand, with another source, is not.
   */
  officialInstall(from: InstalledTypeEntry['marketplace'] | undefined): boolean {
    if (from?.name !== OFFICIAL_MARKETPLACE.name) return false;
    const setting = configuredMarketplaces(this.settings()).find((m) => m.name === from.name)?.setting;
    return !setting || isOfficial(from.name, setting.source);
  }

  /**
   * The marketplaces an agent may install a template from when the work asks for one, first come first: the official
   * one, or those the host of this home names (`agentInstallMarketplaces`), as configured and allowed here.
   */
  private direct(): Array<{ name: string; setting: MarketplaceSetting }> {
    const settings = this.settings();
    const configured = configuredMarketplaces(settings);
    return agentInstallMarketplaces()
      .map((name) => configured.find((m) => m.name === name))
      .filter((m): m is { name: string; setting: MarketplaceSetting } => !!m && marketplaceAllowed(settings, m.setting.source) && (m.name !== OFFICIAL_MARKETPLACE.name || isOfficial(m.name, m.setting.source)));
  }

  /** Whether an agent may install from the marketplace `name` by itself ({@link direct}). */
  installsDirectly(name: string): boolean {
    return this.direct().some((m) => m.name === name);
  }

  /**
   * Reads one of {@link direct}'s indexes when it has to be: never read yet, older than {@link DIRECT_STALE_MS}, or (with
   * `miss: true`) older than {@link DIRECT_MISS_REFRESH_MS}. After a failure it waits {@link DIRECT_RETRY_MS}, and what
   * was read before stands in.
   */
  private async ensureRead({ name, setting }: { name: string; setting: MarketplaceSetting }, miss: boolean): Promise<CachedRead | null> {
    const cached = cachedRead(name, setting.source);
    const state = cachedState(name, setting.source);
    const now = Date.now();
    const stateAt = state?.readAt ? Date.parse(state.readAt) : NaN;
    if (state?.error && Number.isFinite(stateAt) && now - stateAt < DIRECT_RETRY_MS) return cached;
    const readAt = cached?.readAt ? Date.parse(cached.readAt) : NaN;
    const age = Number.isFinite(readAt) ? now - readAt : Infinity;
    if (cached && age < DIRECT_STALE_MS && !(miss && age >= DIRECT_MISS_REFRESH_MS)) return cached;
    try {
      return await this.refresh(name);
    } catch {
      return cached;
    }
  }

  /** What {@link direct}'s marketplaces hold that the host of this home offers; one that was never read is left out. */
  private async directReads(marketplaces: ReadonlyArray<{ name: string; setting: MarketplaceSetting }>, miss: boolean): Promise<DirectRead[]> {
    const reads = await Promise.all(marketplaces.map(async (m) => ({ m, read: await this.ensureRead(m, miss) })));
    return reads.flatMap(({ m, read }) => (read ? [{ name: m.name, official: isOfficial(m.name, m.setting.source), read, entries: read.entries.filter((e) => !entryBlocked(e)).map(asOffered) }] : []));
  }

  /**
   * Looks up a missing `typeId` (bare `<id>` or `<slug>@<marketplace>`) in the marketplaces an agent installs from,
   * reading or refreshing them when needed. An exact match returns `kind: "exact"` (the first marketplace that has one);
   * a tie or keyword match returns `kind: "candidates"`.
   */
  async resolveDirect(typeId: string): Promise<DirectTypeLookup> {
    const parsed = parseEntryKey(typeId);
    const from = this.direct().filter((m) => !parsed || m.name === parsed.marketplace);
    if (!from.length) return { kind: 'disabled' };
    const reads = await this.directReads(from, false);
    if (!reads.length) return { kind: 'unreachable', marketplace: from[0]!.name, error: cachedState(from[0]!.name, from[0]!.setting.source)?.error ?? null };
    const hit = matchDirectType(reads, typeId, parsed?.slug ?? null);
    if (hit.kind === 'exact') return hit;
    const again = await this.directReads(from, true);
    return again.some((a, i) => a.read !== reads[i]?.read) ? matchDirectType(again, typeId, parsed?.slug ?? null) : hit;
  }

  /**
   * The templates an agent could install for an open-ended `quickstart` that are not here yet: high-precision
   * keyword and name matches in `available`, and one line each in `catalog`. `official`: every one is the official
   * marketplace's.
   */
  async directQuickstart(intent: string, here: ReadonlySet<string>): Promise<DirectQuickstartResult> {
    const items = (await this.directReads(this.direct(), false)).flatMap((r) => r.entries.filter((e) => !here.has(e.uid)).map((entry): DirectEntry => ({ entry, marketplace: r.name, official: r.official })));
    if (!items.length) return { available: [], catalog: [], more: 0, official: true, first: null };
    const matched = intent.trim() ? searchDirectForIntent(items, intent, AVAILABLE_MAX) : [];
    const { lines, more } = directCatalogLines(items, matched.map(directKey));
    return { available: matched.map(directAvailableOf), catalog: lines, more, official: items.every((i) => i.official), first: directKey(matched[0] ?? items[0]!) };
  }

  private galleryEntry(name: string, entry: CachedEntry, locals: readonly LocalType[], installed: Readonly<Record<string, InstalledTypeEntry>>, installs: Record<string, number> | null = null): GalleryEntry {
    const image = (path: string): string => `${LIBRARY_ROUTES.marketplacesImage}?name=${encodeURIComponent(name)}&slug=${encodeURIComponent(entry.slug)}&path=${encodeURIComponent(path)}`;
    const g = entry.gallery;
    const blocked = entryBlocked(entry);
    const { base, templates } = asOffered(entry);
    return {
      key: entryKey(entry.slug, name),
      marketplace: name,
      slug: entry.slug,
      uid: entry.uid,
      name: entry.name,
      version: entry.version,
      description: entry.description,
      title: g.title ?? null,
      summary: g.summary ?? null,
      category: g.category ?? null,
      tags: g.tags,
      needs: g.needs,
      related: g.related,
      series: g.series ?? null,
      base,
      author: entry.author ?? null,
      license: entry.license ?? null,
      homepage: entry.homepage ?? null,
      inputs: entry.inputs,
      templates,
      capabilities: entry.capabilities,
      network: entry.network,
      files: entryFiles(entry),
      preview: g.preview.map(image),
      icon: entry.icon ? image(entry.icon) : null,
      ...(entry.i18n ? { i18n: entry.i18n } : {}),
      ...this.standing(entry, locals, installed),
      installs: installs && Object.hasOwn(installs, entry.slug) ? installs[entry.slug]! : null,
      ...(blocked ? { blocked: blocked.reason } : {}),
    };
  }

  /** `GET marketplaces.entries?name=[&refresh=1]`: what was read last (read now when never, or `refresh`). */
  async entries(name: string, refresh: boolean): Promise<MarketplaceEntriesResponse & { notes?: string[] }> {
    const setting = this.setting(name);
    // Asked for beside the reading of the marketplace, and never waited for long (`Statistics.installs`).
    const counting = isOfficial(name, setting.source) ? this.o.installs?.read().catch(() => null) : null;
    let read = cachedRead(name, setting.source);
    if (refresh || !read) {
      try {
        read = await this.refresh(name);
      } catch {
        // Its view says why; the entries read before (if any) are still listed.
      }
    }
    const installs = (await counting) ?? null;
    const locals = this.o.locals?.() ?? [];
    const installed = installedIndex().types;
    return {
      marketplace: this.view(name, setting),
      entries: read ? read.entries.map((e) => this.galleryEntry(name, e, locals, installed, installs)) : [],
      notice: marketplaceNotice(),
      ...(read?.notes.length ? { notes: read.notes } : {}),
    };
  }

  /** Every marketplace that may be used here, with what it was last read as (null: never read). */
  private reads(): Array<{ name: string; setting: MarketplaceSetting; read: CachedRead | null }> {
    const settings = this.settings();
    return configuredMarketplaces(settings)
      .filter((m) => marketplaceAllowed(settings, m.setting.source))
      .map((m) => ({ ...m, read: cachedRead(m.name, m.setting.source) }));
  }

  /**
   * `GET marketplaces.search?q=` and `types search`: the entries of every marketplace, as last read, that match `q`
   * (every word somewhere in its slug, name, title, summary, description, tags, category or intents), best first.
   * No network: a marketplace never read is named in `unread`.
   */
  search(q: string): MarketplaceSearchResponse {
    const locals = this.o.locals?.() ?? [];
    const installed = installedIndex().types;
    const want = q.trim().toLowerCase();
    const terms = want.split(/\s+/).filter(Boolean);
    const unread: string[] = [];
    const installs = this.o.installs?.kept() ?? null;
    const found: Array<{ score: number; official: boolean; entry: GalleryEntry }> = [];
    for (const { name, setting, read } of this.reads()) {
      if (!read) {
        unread.push(name);
        continue;
      }
      for (const e of read.entries) {
        const score = searchScore(e, want, terms);
        if (want && score === 0) continue;
        const official = isOfficial(name, setting.source);
        found.push({ score, official, entry: this.galleryEntry(name, e, locals, installed, official ? installs : null) });
      }
    }
    found.sort((a, b) => b.score - a.score || Number(b.official) - Number(a.official) || a.entry.key.localeCompare(b.entry.key));
    return { entries: found.map((f) => f.entry), unread, notice: marketplaceNotice() };
  }

  /**
   * quickstart's `available`: when the intent names no installed type, the entries of the marketplaces as last read
   * (never the network) that it names exactly, as quickstart matches an installed type (`exactMatch`: the entry's slug,
   * its `<slug>@<marketplace>`, its title or one of its intents, whole). Slugs and entry keys precede titles and
   * intents, the official marketplace first on a tie. At most {@link AVAILABLE_MAX}. Nothing is searched. An
   * entry whose uid is a type here already is left out.
   */
  available(intent: string, here: ReadonlySet<string>): AvailableEntry[] {
    const listed: Array<QuickstartCandidate & { item: AvailableEntry }> = [];
    for (const { name, setting, read } of this.reads()) {
      if (!read) continue;
      const official = isOfficial(name, setting.source);
      const direct = this.installsDirectly(name);
      for (const e of read.entries) {
        if (here.has(e.uid) || entryBlocked(e)) continue;
        const entry = entryKey(e.slug, name);
        const item = { entry, name: e.name, summary: e.gallery.summary || e.description, base: asOffered(e).base, marketplace: name, official, direct };
        listed.push({ id: e.slug, entry, title: e.gallery.title || e.name, intents: e.intents, source: 'installed', item });
      }
    }
    // `weekly@team` and `weekly-team` normalize alike. Keep the spelling the person gave ahead of other matches.
    const spelling = intent.normalize('NFKC').trim().toLowerCase();
    const literal = (t: QuickstartCandidate) => Number(spelling === t.id.toLowerCase() || spelling === t.entry?.toLowerCase());
    const { hits } = exactMatch(intent, listed, (a, b) => literal(b) - literal(a) || Number(b.item.direct) - Number(a.item.direct) || a.item.entry.localeCompare(b.item.entry));
    return hits.slice(0, AVAILABLE_MAX).map((hit) => hit.item);
  }

  /**
   * What `<slug>@<name>` names here, from what the marketplaces were last read as (never the network): the entry (with
   * its uid), or why there is none: no marketplace of that name may be used here, it was never read, or it lists no such
   * slug. A type_url that names a template's entry (a prompt copied from its card) is resolved with it (`tools.ts`).
   */
  lookup(slug: string, name: string): EntryLookup {
    const found = this.reads().find((m) => m.name === name);
    if (!found) return { found: 'no-marketplace' };
    if (!found.read) return { found: 'unread', official: isOfficial(name, found.setting.source) };
    const official = isOfficial(name, found.setting.source);
    const e = found.read.entries.find((item) => item.slug === slug);
    if (!e) return { found: 'none', official };
    const blocked = entryBlocked(e);
    return { found: 'entry', uid: e.uid, official, ...(blocked ? { blocked } : {}), entry: { entry: entryKey(e.slug, name), name: e.name, summary: e.gallery.summary || e.description, base: asOffered(e).base, marketplace: name, official, direct: this.installsDirectly(name) } };
  }

  /**
   * The files of an entry, wherever they are: the marketplace's own folder, another repository, or its package. The one
   * way to them, for its pictures and its package alike, so the app's {@link sameSourceOnly} is asked here.
   */
  private async entryPlace(name: string, read: CachedRead, entry: CachedEntry): Promise<{ place: Place; packaged?: { bytes: Uint8Array; pkg: CheckedTypePackage } }> {
    if (isElsewhere(entry.ref) && sameSourceOnly()) throw new OpenArtifactsError('unsupported', entryBlocked(entry)!.reason, { status: 403 });
    const where = entryWhere(entry.ref);
    if (where.kind === 'package') {
      const loaded = await loadPackageEntry(where);
      return { place: packagePlace(loaded.bytes, loaded.pkg, where.url), packaged: loaded };
    }
    // Another repository's folder: at the commit its ref names now (a tag, or a commit, keeps it where it was).
    if (where.kind === 'github') return { place: githubPlace(where.repo, await githubCommit(where.repo, where.ref), where.path) };
    // A folder of the marketplace itself: at the commit it was read at, so the files are the ones its lock lists.
    const source = this.setting(name).source;
    if (source.source === 'github') return { place: subPlace(githubPlace(source.repo, read.at, source.path), where.folder) };
    if (source.source === 'directory') return { place: subPlace(directoryPlace(resolve(expandHome(source.path))), where.folder) };
    return { place: subPlace(urlPlace(source.url), where.folder) };
  }

  /**
   * An entry made into a package, for `types.preview { entry }` (then `types.install`, as any package): a folder's
   * files fetched one by one (each checked against the size and sha256 its lock lists, and the whole against its
   * digest) and zipped under its slug; a package fetched and checked against its sha256. `fresh` reads the marketplace
   * again first (an update); otherwise what it was last read as (what the gallery showed).
   */
  async entryPackage(key: string, o: { fresh?: boolean } = {}): Promise<EntryPackage> {
    const parsed = parseEntryKey(key);
    if (!parsed) throw new OpenArtifactsError('invalid_argument', `${JSON.stringify(key)} is not an entry: <slug>@<marketplace>, as open-artifacts types search lists them.`);
    const { slug, marketplace: name } = parsed;
    const setting = this.setting(name);
    const read = o.fresh ? await this.refresh(name) : await this.current(name);
    const entry = read.entries.find((e) => e.slug === slug);
    if (!entry) {
      throw failure('not_found', `${name} has no entry ${slug}${o.fresh ? '' : ' (as last read)'}.`, oursOnly(`open-artifacts types search ${slug} lists what the marketplaces have; open-artifacts marketplace update ${name} reads it again.`));
    }
    const { place, packaged } = await this.entryPlace(name, read, entry);
    let bytes: Uint8Array;
    let digest: string;
    let verified: boolean;
    if (packaged) {
      bytes = packaged.bytes;
      digest = entry.digest ?? (await packageDigest(packaged.bytes, packaged.pkg.files));
      // Its bytes are the ones whose sha256 the index lists (`loadPackageEntry` refuses any other).
      verified = true;
    } else {
      const made = await packEntry(place, entry);
      bytes = made.bytes;
      digest = made.digest;
      // `packEntry` refused files that are not the ones the lock lists; without a lock there was nothing to check.
      verified = !!entry.digest || (Array.isArray(entry.files) && entry.files.length > 0);
    }
    const source = setting.source;
    const at = source.source === 'github' ? read.at : 'package' in entry.ref ? entry.ref.sha256.slice(0, 12) : digest.slice(0, 12);
    return {
      bytes,
      source: marketplaceInstallSource(name, slug, at),
      marketplace: { name, slug, at },
      sourceText: marketplaceSourceText(source),
      official: isOfficial(name, source),
      uid: entry.uid,
      verified,
    };
  }

  /**
   * `GET marketplaces.image?name=&slug=&path=`: one of an entry's pictures (a preview or its icon, nothing else of it),
   * fetched once and kept: at most {@link MARKETPLACE_LIMITS.imageBytes}, a PNG, JPEG, WebP, GIF or SVG by its name and
   * by its first bytes, checked against its sha256 when the lock lists it.
   */
  async image(name: string, slug: string, path: string): Promise<{ type: string; bytes: Buffer }> {
    const setting = this.setting(name);
    const read = cachedRead(name, setting.source);
    const entry = read?.entries.find((e) => e.slug === slug);
    if (!read || !entry || !(entry.gallery.preview.includes(path) || entry.icon === path)) throw failure('not_found', `${name} lists no picture ${path} for ${slug}.`);
    const type = imageTypeOf(path);
    if (!type) throw failure('invalid', `${path} is not a picture (.png, .jpg, .webp, .gif or .svg).`);
    const key = sha256(`${read.at}\0${entry.digest ?? entry.version}\0${slug}\0${path}`);
    const cached = join(imagesDir(name), `${key}.bin`);
    if (existsSync(cached)) return { type, bytes: readFileSync(cached) };
    const { place } = await this.entryPlace(name, read, entry);
    const bytes = await place.read(path, MARKETPLACE_LIMITS.imageBytes);
    if (bytes === null) throw failure('not_found', `${place.where(path)} is not there.`);
    const listed = entry.files?.find((f) => f.path === path);
    if (listed && sha256(bytes) !== listed.sha256) throw new OpenArtifactsError('checksum_mismatch', `${place.where(path)} is not the picture its marketplace's lock lists.`);
    if (!looksLike(type, bytes)) throw failure('invalid', `${place.where(path)} is not the ${type} its name says.`);
    writeFileAtomic(cached, bytes);
    return { type, bytes };
  }
}

/** Localized names/titles of an entry from its `i18n` map. */
function localizedNames(i18n: ManifestI18n | undefined): string[] {
  if (!i18n) return [];
  const out: string[] = [];
  for (const loc of Object.values(i18n)) {
    if (loc?.name) out.push(loc.name);
    if (loc?.title) out.push(loc.title);
    if (loc?.gallery?.title) out.push(loc.gallery.title);
  }
  return out;
}

/** All searchable localized strings of an entry from its `i18n` map. */
function localizedText(i18n: ManifestI18n | undefined): string {
  if (!i18n) return '';
  const parts: string[] = [];
  for (const loc of Object.values(i18n)) {
    if (!loc) continue;
    for (const s of [loc.name, loc.title, loc.summary, loc.description, loc.gallery?.title, loc.gallery?.summary, ...(loc.gallery?.tags ?? [])]) {
      if (s) parts.push(s);
    }
  }
  return parts.join(' ');
}

const directKey = (i: DirectEntry): string => entryKey(i.entry.slug, i.marketplace);

const directAvailableOf = (i: DirectEntry): AvailableEntry => ({
  entry: directKey(i),
  name: i.entry.name,
  summary: i.entry.gallery.summary || i.entry.description,
  base: i.entry.base,
  marketplace: i.marketplace,
  official: i.official,
  direct: true,
});

/** Matches `typeId` (a bare id, or `explicitSlug` of `<slug>@<marketplace>`) against what an agent may install. */
function matchDirectType(reads: readonly DirectRead[], typeId: string, explicitSlug: string | null): DirectTypeLookup {
  const items = reads.flatMap((r) => r.entries.map((entry): DirectEntry => ({ entry, marketplace: r.name, official: r.official })));
  const exact = (i: DirectEntry): DirectTypeLookup => ({ kind: 'exact', slug: i.entry.slug, marketplace: i.marketplace, uid: i.entry.uid, entry: directAvailableOf(i) });
  const near = (query: string): AvailableEntry[] => searchDirectEntries(items, query, AVAILABLE_MAX).map(directAvailableOf);
  if (explicitSlug) {
    const hit = items.find((i) => i.entry.slug.toLowerCase() === explicitSlug.toLowerCase());
    return hit ? exact(hit) : { kind: 'candidates', entries: near(explicitSlug) };
  }
  // The first marketplace that has an exact match has it: a host lists its own in the order it wants.
  for (const r of reads) {
    const listed: Array<QuickstartCandidate & { raw: DirectEntry }> = items
      .filter((i) => i.marketplace === r.name)
      .map((raw) => ({ id: raw.entry.slug, entry: directKey(raw), title: raw.entry.gallery.title || raw.entry.name, intents: [...raw.entry.intents, ...localizedNames(raw.entry.i18n)], source: 'installed', raw }));
    const found = exactMatch(typeId, listed);
    if (found.pick) return exact(found.pick.raw);
    if (found.best.length > 1) return { kind: 'candidates', entries: found.best.slice(0, AVAILABLE_MAX).map((h) => directAvailableOf(h.raw)), tied: true };
  }
  return { kind: 'candidates', entries: near(typeId) };
}

/** Keyword search over what an agent may install, for a partial or misspelled type id (e.g. `podcast` -> `podcast-digest`). */
function searchDirectEntries(items: readonly DirectEntry[], query: string, limit: number): DirectEntry[] {
  const clean = normalizeIntent(query);
  if (!clean) return [];
  const terms = clean.split(' ').filter(Boolean);
  const scored = items.map((item) => ({ score: searchScore(item.entry, clean, terms), item })).filter((s) => s.score > 0);
  scored.sort((a, b) => b.score - a.score || a.item.entry.slug.localeCompare(b.item.entry.slug));
  return scored.slice(0, limit).map((s) => s.item);
}

const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;

/**
 * High-precision matching of an open-ended `intent` (which may include URLs or extra words like
 * `translate https://... Translate into: Simplified Chinese`) against what an agent could install.
 * Only matches on an entry's slug, name, title, intents or localized names/titles so ordinary prompts are not spammed.
 */
function searchDirectForIntent(items: readonly DirectEntry[], intent: string, limit: number): DirectEntry[] {
  const stripped = intent.replace(/https?:\/\/\S+/gi, ' ').trim();
  const normalized = normalizeIntent(stripped);
  if (!normalized) return [];
  const tokens = normalized.split(' ').filter(Boolean);
  const first = tokens[0] ?? '';
  const padded = ` ${normalized} `;
  const scored: Array<{ score: number; item: DirectEntry }> = [];
  for (const item of items) {
    const e = item.entry;
    let score = 0;
    const slug = normalizeIntent(e.slug);
    const ids: Array<[string, number]> = [
      [slug, 20],
      [normalizeIntent(e.name), 12],
      [normalizeIntent(e.gallery.title ?? ''), 12],
      ...e.intents.map((i): [string, number] => [normalizeIntent(i), 14]),
      ...localizedNames(e.i18n).map((n): [string, number] => [normalizeIntent(n), 14]),
    ];
    if (first && (first === slug || e.intents.some((i) => normalizeIntent(i) === first) || localizedNames(e.i18n).some((n) => normalizeIntent(n) === first))) {
      score += 30;
    }
    for (const [phrase, weight] of ids) {
      if (!phrase) continue;
      if (CJK.test(phrase)) {
        if (phrase.length >= 2 && normalized.includes(phrase)) score = Math.max(score, weight);
      } else if (phrase.length >= 3 && padded.includes(` ${phrase} `)) {
        score = Math.max(score, weight);
      }
    }
    if (score > 0) scored.push({ score, item });
  }
  scored.sort((a, b) => b.score - a.score || a.item.entry.slug.localeCompare(b.item.entry.slug));
  return scored.slice(0, limit).map((s) => s.item);
}

/** One line for each template that could be installed, prioritized matches first, capped by width budget. */
function directCatalogLines(items: readonly DirectEntry[], prioritized: readonly string[], budget = DIRECT_CATALOG_BUDGET): { lines: string[]; more: number } {
  const rank = new Map(prioritized.map((key, i) => [key, i]));
  const ordered = [...items].sort((a, b) => (rank.get(directKey(a)) ?? rank.size) - (rank.get(directKey(b)) ?? rank.size) || a.entry.slug.localeCompare(b.entry.slug));
  const summaryOf = ({ entry: e, marketplace }: DirectEntry) => ({
    id: entryKey(e.slug, marketplace),
    title: e.gallery.title || e.name,
    when: e.when ?? e.gallery.summary ?? null,
    description: e.description,
    source: 'installed' as const,
    ...(e.base?.length ? { base: e.base } : {}),
  });
  let used = 0;
  const lines: string[] = [];
  for (const e of ordered) {
    const short = catalogLine(summaryOf(e), true);
    if (used + textWidth(short) > budget) break;
    used += textWidth(short);
    lines.push(short);
  }
  for (let i = 0; i < lines.length; i++) {
    const full = catalogLine(summaryOf(ordered[i]!));
    const extra = textWidth(full) - textWidth(lines[i]!);
    if (used + extra > budget) break;
    used += extra;
    lines[i] = full;
  }
  return { lines, more: ordered.length - lines.length };
}

/** How well an entry matches a search: 0 when a word is nowhere in it. */
function searchScore(e: CachedEntry, want: string, terms: readonly string[]): number {
  if (!want) return 1;
  const fields: Array<[string, number]> = [
    [e.slug, 4],
    [e.name, 4],
    [e.gallery.title ?? '', 3],
    [e.intents.join(' '), 3],
    [localizedText(e.i18n), 3],
    [e.gallery.tags.join(' '), 2],
    [e.gallery.category ?? '', 2],
    [e.gallery.summary ?? '', 1],
    [e.description, 1],
    [e.when ?? '', 1],
  ];
  let score = 0;
  for (const term of terms) {
    let hit = 0;
    for (const [text, weight] of fields) if (text.toLowerCase().includes(term)) hit += weight;
    if (!hit) return 0;
    score += hit;
  }
  if (e.slug.toLowerCase() === want || e.name.toLowerCase() === want) score += 20;
  return score;
}

/** The picture type of a path, by its extension, or null. */
function imageTypeOf(path: string): string | null {
  const ext = path.toLowerCase().slice(path.lastIndexOf('.'));
  return ({ '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif', '.svg': 'image/svg+xml' } as Record<string, string>)[ext] ?? null;
}

/** Whether the first bytes are of `type` (a file named .png that is HTML is not served as a picture). */
function looksLike(type: string, b: Buffer): boolean {
  const at = (offset: number, ...bytes: number[]): boolean => bytes.every((x, i) => b[offset + i] === x);
  switch (type) {
    case 'image/png':
      return at(0, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a);
    case 'image/jpeg':
      return at(0, 0xff, 0xd8, 0xff);
    case 'image/gif':
      return at(0, 0x47, 0x49, 0x46, 0x38);
    case 'image/webp':
      return at(0, 0x52, 0x49, 0x46, 0x46) && at(8, 0x57, 0x45, 0x42, 0x50);
    case 'image/svg+xml': {
      const head = b.subarray(0, 4096).toString('utf8').replace(/^\uFEFF/, '').trimStart();
      return head.startsWith('<') && /<svg[\s>]/i.test(b.toString('utf8'));
    }
    default:
      return false;
  }
}

/**
 * Fetches an entry's files from `place` and zips them under its slug: the lock's list (each file's size and sha256
 * checked, then the whole against its digest), or, without one, what the place lists (a link refused). The limits of a
 * package hold before anything is fetched.
 */
async function packEntry(place: Place, entry: CachedEntry): Promise<{ bytes: Uint8Array; digest: string }> {
  let list: Array<{ path: string; size: number; sha256?: string }>;
  if (entry.files) list = entry.files;
  else {
    const listed = await place.list('');
    if (listed === null) {
      throw failure('invalid', `${entry.slug}'s files cannot be listed at an address without a lock.`, "Its publisher adds marketplace.lock.json beside the marketplace's index (open-artifacts marketplace build).");
    }
    const link = listed.find((f) => f.kind !== 'file');
    if (link) throw failure('invalid', `${place.where(link.path)} is a link or not a plain file: a type to share has plain files only.`);
    list = listed;
  }
  return packFiles(place, entry.slug, list, entry.digest);
}

/**
 * A type that is a folder of a GitHub repository ({@link GithubTypeSource}: `types install owner/repo[/path]`),
 * zipped as a package at the commit its ref names now (the default branch's head without one). The files a type to
 * share never holds (dotfiles and dot folders such as `.github/`) are left out and listed in `skipped`; a link is
 * refused. A folder with no `artifact-type.json` but a marketplace index is refused as `is_marketplace`, with the
 * source to add as a marketplace in `current.marketplace`.
 */
export async function githubTypePackage(source: GithubTypeSource): Promise<{ bytes: Uint8Array; source: string; commit: string; skipped: string[] }> {
  const named = `${source.repo}${source.path ? `/${source.path}` : ''}`;
  const commit = await githubCommit(source.repo, source.ref).catch((error: unknown) => {
    const reason = marketplaceReason(error);
    if (reason === 'no_source') {
      throw new OpenArtifactsError('not_found', `GitHub has no ${source.repo}${source.ref ? ` at ${source.ref}` : ''}, or it is private: a repository is read without signing in.`, {
        status: 404,
        fix: 'Check the address. A private template is exported as a .zip and installed from that file.',
      });
    }
    if (reason === 'no_index') throw new OpenArtifactsError('not_found', `GitHub's ${source.repo} is empty.`, { status: 404 });
    throw error;
  });
  const place = githubPlace(source.repo, commit, source.path);
  const manifest = await place.read('artifact-type.json', MANIFEST_BYTES);
  if (manifest === null) {
    const index = (await place.read(MARKETPLACE_FILE, MARKETPLACE_LIMITS.indexBytes)) ?? (await place.read(`${MARKETPLACE_ALT_DIR}/${MARKETPLACE_FILE}`, MARKETPLACE_LIMITS.indexBytes));
    if (index !== null) {
      const as = marketplaceSourceText({ source: 'github', repo: source.repo, ...(source.path ? { path: source.path } : {}), ...(source.ref ? { ref: source.ref } : {}) });
      throw new OpenArtifactsError('is_marketplace', `${named} is a marketplace (it has ${MARKETPLACE_FILE}), not one template: add it as a marketplace, then install its templates from it.`, {
        status: 400,
        current: { marketplace: as },
        fix: personStep('marketplaces', `add ${as}`, `open-artifacts marketplace add ${as}, or Add marketplace in the home page's Templates.`),
      });
    }
    throw new OpenArtifactsError('not_found', `${place.where('artifact-type.json')} is not there: ${named} is not a template or a type.`, {
      status: 404,
      fix: 'Give the folder that holds its artifact-type.json: owner/repo/path/to/it.',
    });
  }
  const manifestJson = parseJson(manifest, place.where('artifact-type.json'));
  const slug = isObject(manifestJson) && typeof manifestJson.slug === 'string' && TYPE_ID.test(manifestJson.slug) ? manifestJson.slug : 'package';
  const listed = (await place.list('')) ?? [];
  const skipped = listed.filter((f) => f.path.split('/').some((step) => step.startsWith('.'))).map((f) => f.path);
  const kept = listed.filter((f) => !skipped.includes(f.path));
  const link = kept.find((f) => f.kind !== 'file');
  if (link) throw failure('invalid', `${place.where(link.path)} is a link or not a plain file: a type to share has plain files only.`);
  const { bytes } = await packFiles(place, slug, kept);
  return { bytes, source: githubTypeSourceText(source), commit, skipped };
}

/**
 * Fetches `list` from `place` and zips it under `slug`: each file's size and sha256 checked when the list gives them,
 * then the whole against `digest` when given. The limits of a package hold before anything is fetched.
 */
async function packFiles(place: Place, slug: string, list: Array<{ path: string; size: number; sha256?: string }>, expected?: string): Promise<{ bytes: Uint8Array; digest: string }> {
  const entry = { slug, digest: expected };
  if (!list.length) throw failure('invalid', `${entry.slug} has no files.`);
  if (list.length > TYPE_PACKAGE_LIMITS.files) throw failure('invalid', `${entry.slug} has ${list.length} files: a type to share has at most ${TYPE_PACKAGE_LIMITS.files}.`);
  const total = list.reduce((n, f) => n + f.size, 0);
  if (total > TYPE_PACKAGE_LIMITS.totalBytes) throw failure('invalid', `${entry.slug} is ${total} bytes: a type to share is at most ${TYPE_PACKAGE_LIMITS.totalBytes}.`);
  const got: Array<{ path: string; data: Buffer }> = new Array(list.length);
  let next = 0;
  let sum = 0;
  const worker = async (): Promise<void> => {
    for (;;) {
      const i = next++;
      if (i >= list.length) return;
      const f = list[i]!;
      const bad = packagePathProblem(f.path);
      if (bad) throw failure('invalid', `${f.path}: a type to share has no path with ${bad}.`);
      const mismatch = (): OpenArtifactsError =>
        new OpenArtifactsError('checksum_mismatch', `${place.where(f.path)} is not the file its marketplace's lock lists (size or sha256): nothing was installed.`, {
          fix: 'Its publisher runs open-artifacts marketplace build again; then open-artifacts marketplace update reads the new lock.',
        });
      // A file larger than its lock lists is not read past that: it is not the file.
      const data = await place.read(f.path, f.sha256 ? f.size : TYPE_PACKAGE_LIMITS.fileBytes).catch((error: unknown) => {
        throw f.sha256 && (error as { tooLarge?: boolean }).tooLarge ? mismatch() : error;
      });
      if (data === null) throw failure('not_found', `${place.where(f.path)} is not there.`);
      if (f.sha256 && (data.length !== f.size || sha256(data) !== f.sha256)) throw mismatch();
      sum += data.length;
      if (sum > TYPE_PACKAGE_LIMITS.totalBytes) throw failure('invalid', `${entry.slug} is more than ${TYPE_PACKAGE_LIMITS.totalBytes} bytes: a type to share is at most that.`);
      got[i] = { path: f.path, data };
    }
  };
  await Promise.all(Array.from({ length: Math.min(FETCHES_AT_ONCE, list.length) }, worker));
  const digest = listingDigest(got.map((f) => ({ path: f.path, sha256: sha256(f.data) })));
  if (entry.digest && entry.digest !== digest) {
    throw new OpenArtifactsError('checksum_mismatch', `${entry.slug}'s files are not the ones its marketplace's lock lists (their digest differs): nothing was installed.`, {
      fix: 'Its publisher runs open-artifacts marketplace build again; then open-artifacts marketplace update reads the new lock.',
    });
  }
  const bytes = await zipBytes(got.map((f) => ({ name: `${entry.slug}/${f.path}`, file: '', data: f.data, size: f.data.length, mode: 0o644, mtime: PACKED_AT })));
  return { bytes, digest };
}
