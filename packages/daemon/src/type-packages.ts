/**
 * Type packages: `open-artifacts types pack | install | uninstall | update`, and the `types.preview`,
 * `types.install`, `types.uninstall` and `types.update` routes of the home page.
 *
 * A package (`<id>-<version>.zip`; `.oatype` before 0.34) is a zip of one type folder, checked with `types check
 * --for-share` before it is written. An install reads the package (a file, a folder zipped as it is read, an `https://`
 * address fetched once, or a folder of a GitHub repository, `marketplaces.ts`), checks every entry and the
 * manifest with the protocol's rules (`type-package.ts`) before a byte is written, unpacks it into a dot folder of the
 * installed root (which a scan skips) and renames it into place only once the unpacked folder passes the same rules
 * again. Where each installed type came from is in `<OPEN_ARTIFACTS_HOME>/types.json`.
 *
 * Nothing from a package is run in Node: the declaration is read as literal data, and no `entry.start` is ever
 * started for an installed type (`servers.ts`).
 */

import { createHash } from 'node:crypto';
import { cpSync, existsSync, lstatSync, readFileSync, readdirSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve, sep } from 'node:path';
import {
  OpenArtifactsError,
  TYPE_ID,
  TYPE_PACKAGE_EXTENSION,
  TYPE_PACKAGE_LIMITS,
  builtinIntentWarnings,
  isLoopbackHostName,
  isTemplateManifest,
  packageEntryProblems,
  starterFolderOf,
  templateBases,
  packageFileName,
  readStaticDeclaration,
  type ArtifactTypeManifest,
  type InstalledTypeEntry,
  type InstalledTypesIndex,
  type OpenArtifactsSettings,
  type TypeCheckProblem,
  type TypePackagePreview,
  type TypeSourceKind,
  type ArtifactRecord,
  type SiteTypeStanding,
  type TypesSiteType,
  fetchCurrentOrLegacy,
  hostRefusal,
  hostTemplate,
  hostTitle,
} from '@openartifactsai/protocol';
import { checkTypePackage, leftOutOfPackage, type CheckedTypePackage } from '@openartifactsai/server-sdk/type-package';
import { moveIntoPlace, unpackZip, unpackZipFile, zipBytes, ZipRefusal, type ArchiveEntry, type CheckedZipFile } from '@openartifactsai/server-sdk/zip';
import { bringsCode, currentHost } from './embedding-host.ts';
import { ensureDir, files, readJson, writeFileAtomic } from './paths.ts';
import { checkType, packageFolderEntries } from './type-authoring.ts';
import { folderFacts, packageDigest, typeChanges } from './type-changes.ts';
import { previewPromptLine } from './template-discovery.ts';
import { SCRIPTED_BASES } from './templates.ts';
import type { TypeInfo, TypeRegistry } from './types.ts';

/** The most bytes `types install <url>` reads: a package's own limit and room for its zip headers. */
export const PACKAGE_DOWNLOAD_MAX = TYPE_PACKAGE_LIMITS.totalBytes + 4 * 1024 * 1024;
/** How long `types install <url>` waits for the whole package, ms. */
export const PACKAGE_DOWNLOAD_MS = 60_000;
/** The largest starter file read to see whether it brings a script; a larger one counts as bringing one. */
const SCRIPT_READ_MAX = 4 * 1024 * 1024;
/** Redirects followed, each to the same scheme. */
const MAX_REDIRECTS = 5;

// ---- the index ------------------------------------------------------------------------------------------------------

/** `<OPEN_ARTIFACTS_HOME>/types.json`, or an empty one. */
export function installedIndex(): InstalledTypesIndex {
  const read = readJson<Partial<InstalledTypesIndex> | null>(files.typesIndex(), null);
  const types: Record<string, InstalledTypeEntry> = {};
  if (read && typeof read === 'object' && read.types && typeof read.types === 'object') {
    for (const [id, entry] of Object.entries(read.types)) if (entry && typeof entry === 'object' && typeof entry.uid === 'string') types[id] = entry;
  }
  return { version: 1, types };
}

function entryIn(types: Readonly<InstalledTypesIndex['types']>, id: string): InstalledTypeEntry | null {
  return Object.hasOwn(types, id) ? types[id]! : null;
}

/** The index entry of one installed type, or null. */
export function installedEntry(id: string): InstalledTypeEntry | null {
  return entryIn(installedIndex().types, id);
}

/** Read types.json on the first installed type and reuse that snapshot for this request. */
export function installedLookup(): typeof installedEntry {
  let index: InstalledTypesIndex | undefined;
  return (id) => {
    index ??= installedIndex();
    return entryIn(index.types, id);
  };
}

function writeIndex(index: InstalledTypesIndex): void {
  writeFileAtomic(files.typesIndex(), `${JSON.stringify(index, null, 2)}\n`);
}

// ---- pack -----------------------------------------------------------------------------------------------------------

/** What `types pack` answers. */
export interface PackResult {
  id: string;
  version: string;
  file: string;
  sha256: string;
  bytes: number;
  files: number;
}

/** A type folder packed in memory ({@link packTypeBytes}): what {@link packType} writes. */
export interface PackedType {
  id: string;
  version: string;
  bytes: Uint8Array;
  sha256: string;
  files: number;
}

/**
 * Packs a type folder in memory after the sharing checks (`types check --for-share`; any error refuses it): what
 * `types pack` writes and `types publish` sends to a site.
 */
export async function packTypeBytes(dir: string, o: { settings: OpenArtifactsSettings; registry: TypeRegistry; workspace?: string | null }): Promise<PackedType> {
  const check = checkType(dir, { settings: o.settings, registry: o.registry, workspace: o.workspace ?? null, forShare: true });
  if (!check.ok) {
    throw new OpenArtifactsError('invalid_argument', `${check.id} is not ready to share:\n${check.errors.map((e) => `  - ${e.message}`).join('\n')}`, {
      fix: `Fix what open-artifacts types check ${dir} --for-share lists, then pack it again.`,
    });
  }
  const manifest = JSON.parse(readFileSync(join(dir, 'artifact-type.json'), 'utf8')) as ArtifactTypeManifest;
  const id = basename(resolve(dir));
  const version = String(manifest.version);
  const entries: ArchiveEntry[] = packageFolderEntries(dir)
    .filter((e) => e.kind === 'file')
    .map((e) => {
      const file = join(dir, ...e.path.split('/'));
      const st = statSync(file);
      return { name: `${id}/${e.path}`, file, size: st.size, mode: st.mode & 0o777, mtime: st.mtime };
    });
  const bytes = await zipBytes(entries);
  return { id, version, bytes, sha256: sha256(bytes), files: entries.length };
}

/**
 * `types pack <dir> [--out]`: checks the folder for sharing ({@link packTypeBytes}) and writes `<id>-<version>.zip`
 * to `out` (a file, or a folder to put it in; default the working directory).
 */
export async function packType(dir: string, o: { settings: OpenArtifactsSettings; registry: TypeRegistry; workspace?: string | null; out?: string; cwd?: string }): Promise<PackResult> {
  const packed = await packTypeBytes(dir, o);
  const cwd = o.cwd ?? process.cwd();
  const where = o.out ? resolve(cwd, o.out) : cwd;
  const file = existsSync(where) && statSync(where).isDirectory() ? join(where, packageFileName(packed.id, packed.version)) : where;
  writeFileAtomic(file, packed.bytes);
  return { id: packed.id, version: packed.version, file, sha256: packed.sha256, bytes: packed.bytes.length, files: packed.files };
}

// ---- reading a package ----------------------------------------------------------------------------------------------

/** A package read and checked, ready to install. */
export interface ReadPackage {
  preview: TypePackagePreview;
  bytes: Uint8Array;
  files: CheckedZipFile[];
}

const refuse = (message: string, fix?: string): OpenArtifactsError => new OpenArtifactsError('invalid_argument', message, fix ? { fix } : undefined);
const listed = (problems: TypeCheckProblem[]): string => problems.map((p) => `  - ${p.message}`).join('\n');

/**
 * Why the app that carries Open Artifacts here does not offer a package, or null: every way a type gets installed reads
 * its package here, so no address, file or marketplace passes by what the app said.
 */
async function packageRefusal(bytes: Uint8Array, pkg: CheckedTypePackage, entry: string | null): Promise<string | null> {
  const host = currentHost();
  if (!host) return null;
  // A file or an address is of no marketplace: where the person adds none, it would be a way around that.
  if (host.marketplaces?.userAdded === false && !entry) return `${hostTitle(host)} installs templates from its own marketplaces only.`;
  const base = isTemplateManifest(pkg.manifest) ? templateBases(pkg.manifest) : [];
  let scripts: boolean | undefined;
  if (host.types?.thirdParty === 'scriptless' && base.length) {
    const folders = base.map((b) => `${starterFolderOf(pkg.manifest, b)}/`);
    const starter = pkg.files.filter((f) => folders.some((folder) => f.path.startsWith(folder)));
    const text = new Map<string, string>();
    // Only what could hold a script is unpacked; `bringsCode` goes by the name of the rest.
    for (const f of starter) if (f.entry.size <= SCRIPT_READ_MAX) text.set(f.path, (await unpackZipFile(bytes, f)).toString('utf8'));
    scripts = bringsCode(base, starter.map((f) => f.path), (path) => {
      const found = text.get(path);
      if (found === undefined) throw new Error('not read');
      return found;
    });
  }
  return hostRefusal(host, { id: pkg.id, scope: 'installed', base, ...(scripts === undefined ? {} : { scripts }) })?.reason ?? null;
}

/** A template's manifest as the host of this home offers it (`hostTemplate`): what a preview and its changes say of it. */
const offeredManifest = <T extends ArtifactTypeManifest>(manifest: T): T =>
  isTemplateManifest(manifest) ? { ...manifest, ...hostTemplate(currentHost(), { base: templateBases(manifest), templates: Array.isArray(manifest.templates) ? manifest.templates : [] }) } : manifest;

/**
 * Reads a package's bytes and checks all of it before anything is written (`checkTypePackage`, shared with a site's
 * `types.import`): the zip's shape (`checkZip`: one top
 * folder, plain files, no `..`, absolute path, backslash, NUL or name given twice by case or Unicode form, the size
 * and file limits on what it declares), the entries' paths and kinds (`packageEntryProblems`, the same rules
 * `types check --for-share` applies), the manifest (`manifestPackageProblems`: fields, entry, network), and its
 * declaration (literal data). `as` installs it under another id.
 */
export async function readTypePackage(bytes: Uint8Array, source: string, o: { as?: string | null; registry?: TypeRegistry | null; entry?: string | null } = {}): Promise<ReadPackage> {
  // Lenient: a zip made by hand (files at its top, Finder's `__MACOSX/`, dotfiles) installs as the folder it holds.
  const pkg = await checkTypePackage(bytes, source, { as: o.as ?? null, lenient: true });
  const { id, uid } = pkg;
  const refused = await packageRefusal(bytes, pkg, o.entry ?? null);
  if (refused) throw new OpenArtifactsError('unsupported', refused, { status: 403 });
  const warnings: string[] = [];
  if (pkg.skipped.length) warnings.push(`Left out (a type to share never holds them): ${shortList(pkg.skipped)}.`);
  const known = installedEntry(id);
  if (known && known.uid !== uid) {
    throw new OpenArtifactsError('conflict', `An installed type ${id} is another type (uid ${known.uid}, from ${known.source}); this package's uid is ${uid}.`, {
      fix: `Install it under another id: open-artifacts types install ${source} --as <id>.`,
    });
  }
  const folder = join(files.installedTypes(), id);
  if (!known && existsSync(folder)) {
    throw new OpenArtifactsError('conflict', `${folder} exists but is not in ${files.typesIndex()}: it was not installed by open-artifacts types install.`, {
      fix: `Move that folder away, or install this one under another id with --as <id>.`,
    });
  }
  const other = o.registry?.list(null, { includeShadowed: true }).find((t) => t.id === id && t.scope !== 'installed');
  if (other) warnings.push(`A ${other.scope} type ${id} (${other.dir}) wins over an installed one of the same id: this one stays hidden until it is gone.`);
  warnings.push(...builtinIntentWarnings(pkg.manifest));
  // A template: what its artifacts are, and the files a new one starts with (its starter folders').
  const manifest = offeredManifest(pkg.manifest);
  const bases = isTemplateManifest(manifest) ? templateBases(manifest) : [];
  const starters = bases.map((b) => `${starterFolderOf(pkg.manifest, b)}/`);
  const template = bases.length ? { base: bases, starter: pkg.files.map((f) => f.path).filter((p) => starters.some((s) => p.startsWith(s))).sort() } : null;
  const skillText = pkg.skill?.text ?? null;
  // What an update changes from the copy installed now (the capabilities, sites and SKILL.md the person agreed to).
  const facts = known ? folderFacts(join(files.installedTypes(), id)) : null;
  const before = facts?.manifest ? { ...facts, manifest: offeredManifest(facts.manifest) } : facts;
  const changed = before ? typeChanges(before, { manifest, capabilities: pkg.capabilities, network: pkg.network, skill: skillText }) : null;
  // A template's line in every session's prompt: shown as it is, and marked when an update changes it.
  const promptLine = previewPromptLine(manifest, { id, skill: skillText, entry: o.entry ?? null });
  const linedBefore = before && known ? previewPromptLine(before.manifest, { id, skill: before.skill, entry: known.marketplace ? `${known.marketplace.slug}@${known.marketplace.name}` : null }) : null;
  const changes = changed && linedBefore !== promptLine ? { ...changed, promptLine: { from: linedBefore, to: promptLine } } : changed;
  const digest = await packageDigest(bytes, pkg.files);
  return {
    preview: {
      id,
      uid,
      name: pkg.name,
      version: pkg.version,
      description: pkg.description,
      source,
      sha256: pkg.sha256,
      bytes: pkg.bytes,
      files: pkg.files.length,
      capabilities: pkg.capabilities,
      network: pkg.network,
      skill: skillText === null || !pkg.skill ? null : { path: `${pkg.top}/${pkg.skill.path}`, chars: skillText.length, lines: skillText.split('\n').length, text: skillText },
      replaces: known ? { version: known.version, source: known.source, sha256: known.sha256 } : null,
      ...(template ? { template } : {}),
      ...(promptLine ? { promptLine } : {}),
      ...(changes ? { changes } : {}),
      digest,
      warnings,
    },
    bytes,
    files: pkg.files,
  };
}

/** Someone else's words on one terminal line: no control characters (no escapes, no line breaks), at most 200 characters. */
const plainLine = (text: string, max = 200): string => text.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g, ' ').slice(0, max);
/** The prompt line is shown whole: it is already one line, without tags, and cut ({@link previewPromptLine}). */
const PROMPT_LINE_SHOWN = 1000;

/** The text of a preview for a terminal: everything the person decides on, the full SKILL.md left to its path. */
export function previewText(p: TypePackagePreview): string {
  const lines = [
    `${p.name} ${p.version} (${p.id}, uid ${p.uid})`,
    `  from:         ${p.source}`,
    `  sha256:       ${p.sha256} (${p.bytes} bytes, ${p.files} files)`,
    `  description:  ${p.description}`,
    `  capabilities: ${p.capabilities.length ? p.capabilities.join(', ') : 'none declared'}`,
    `  network:      ${p.network.length ? p.network.join(', ') : 'does not reach the network'}`,
    `  SKILL.md:     ${p.skill ? `${p.skill.path}, ${p.skill.chars} characters, ${p.skill.lines} lines: what agents are told when they make one` : 'none'}`,
    ...(p.template
      ? [
          `  template on:  ${p.template.base.join(', ')} (its artifacts are ${p.template.base.join(' or ')} artifacts; it has no page of its own)`,
          `  starter:      ${p.template.starter.length ? `${p.template.starter.length} file${p.template.starter.length === 1 ? '' : 's'} copied into each new artifact` : 'none'}`,
        ]
      : []),
    ...(p.promptLine ? ['  agent prompt: this line goes into what every agent session is told, to choose templates by:', `    ${plainLine(p.promptLine, PROMPT_LINE_SHOWN)}`] : []),
    ...(p.site
      ? [
          `  published by: ${p.site.publisher ? plainLine(p.site.publisher) : 'not named'} (their account on ${p.site.origin})`,
          `  site:         ${p.site.origin}${p.site.remote ? `, through your remote ${p.site.remote}` : ', its public address, without signing in'}`,
        ]
      : []),
    ...(p.replaces ? [`  replaces:     ${p.replaces.version} from ${p.replaces.source}`] : []),
    ...marketplaceLines(p),
    ...p.warnings.map((w) => `  note:         ${w}`),
    p.template
      ? (p.template.base.some((base) => SCRIPTED_BASES.includes(base))
          ? '  Nothing of it runs on this computer. A page, design or design system made with it holds its HTML: that runs in your browser, limited to the network above, until you lift that.'
          : '  Nothing of it runs on this computer: its artifacts open in the built-in editor of their type.')
      : '  Its page runs in your browser, limited to the network above; nothing of it runs on this computer outside the page.',
    "  Its SKILL.md, title and description are the publisher's: agents are told they cannot grant permissions or widen a task.",
  ];
  return lines.join('\n');
}

/** At most this many of a SKILL.md's changed lines on the terminal; the preview carries more. */
const CHANGED_LINES_SHOWN = 40;

/**
 * The preview's lines on where a marketplace entry comes from and, for an update, what changed since the install: the
 * capabilities and sites added or taken away, and the SKILL.md's changed lines (the publisher's words, one per line).
 */
function marketplaceLines(p: TypePackagePreview): string[] {
  const lines: string[] = [];
  if (p.marketplace) {
    lines.push(`  marketplace:  ${p.marketplace.name}${p.marketplace.official ? ' (official)' : ''}, ${plainLine(p.marketplace.sourceText)}: entry ${p.marketplace.slug} at ${p.marketplace.at}`);
  }
  const c = p.changes;
  if (!c) return lines;
  const both = (d: { added: string[]; removed: string[] }): string =>
    d.added.length || d.removed.length ? [...d.added.map((x) => `+ ${x}`), ...d.removed.map((x) => `- ${x}`)].join(', ') : 'unchanged';
  lines.push(`  changes:      capabilities ${both(c.capabilities)}`);
  lines.push(`                network ${both(c.network)}`);
  if (c.base) lines.push(`                base ${c.base.from.join(', ') || 'none'} -> ${c.base.to.join(', ') || 'none'}`);
  if (c.promptLine) {
    lines.push('                agent prompt line changed:');
    lines.push(`                  - ${c.promptLine.from === null ? '(none)' : plainLine(c.promptLine.from, PROMPT_LINE_SHOWN)}`);
    lines.push(`                  + ${c.promptLine.to === null ? '(none)' : plainLine(c.promptLine.to, PROMPT_LINE_SHOWN)}`);
  }
  if (!c.skill.changed) lines.push('                SKILL.md unchanged');
  else {
    const changed = c.skill.lines ?? [];
    lines.push(`                SKILL.md changed (${changed.length} line${changed.length === 1 ? '' : 's'}):`);
    for (const line of changed.slice(0, CHANGED_LINES_SHOWN)) lines.push(`                  ${plainLine(line)}`);
    if (changed.length > CHANGED_LINES_SHOWN) lines.push(`                  … ${changed.length - CHANGED_LINES_SHOWN} more (the whole SKILL.md is at ${p.skill?.path ?? 'its path'})`);
  }
  return lines;
}

// ---- fetching a package ---------------------------------------------------------------------------------------------

/**
 * The bytes at `address`: `https:` only (plain `http:` only to this computer, for tests), no user or password in it,
 * redirects followed only to the same scheme (at most {@link MAX_REDIRECTS}), no cookies or credentials sent, at most
 * {@link PACKAGE_DOWNLOAD_MAX} bytes, and {@link PACKAGE_DOWNLOAD_MS} for all of it, the body included.
 */
export async function fetchTypePackage(address: string, o: { timeoutMs?: number; maxBytes?: number } = {}): Promise<Uint8Array> {
  return (await fetchTypePackageAnswer(address, o)).bytes;
}

/** {@link fetchTypePackage}, with the answer's headers (a site's package names its publisher). A refusal keeps its status. */
export async function fetchTypePackageAnswer(address: string, o: { timeoutMs?: number; maxBytes?: number } = {}): Promise<{ bytes: Uint8Array; headers: Headers }> {
  const max = o.maxBytes ?? PACKAGE_DOWNLOAD_MAX;
  const signal = AbortSignal.timeout(o.timeoutMs ?? PACKAGE_DOWNLOAD_MS);
  let url = allowedUrl(address);
  const scheme = url.protocol;
  try {
    for (let hop = 0; ; hop++) {
      // A site from before the rename answers `/api/open-artifact.types.package` only: tried after a 404 there.
      const response = await fetchCurrentOrLegacy(fetch, url.href, { redirect: 'manual', credentials: 'omit', signal, headers: { accept: 'application/zip, application/octet-stream' } }, {});
      if (response.status >= 300 && response.status < 400) {
        void response.body?.cancel().catch(() => undefined);
        const location = response.headers.get('location');
        if (!location || hop >= MAX_REDIRECTS) throw new OpenArtifactsError('download_failed', `${address} answered with a redirect (${response.status}) that is not followed.`);
        const next = allowedUrl(new URL(location, url).href);
        if (next.protocol !== scheme) throw new OpenArtifactsError('redirected', `${address} redirects to ${next.protocol}//: a package is fetched with the scheme it was asked for.`);
        url = next;
        continue;
      }
      if (!response.ok) {
        void response.body?.cancel().catch(() => undefined);
        throw new OpenArtifactsError('download_failed', `${address} answered ${response.status}.`, { status: response.status });
      }
      const declared = Number(response.headers.get('content-length'));
      if (Number.isFinite(declared) && declared > max) {
        void response.body?.cancel().catch(() => undefined);
        throw new OpenArtifactsError('too_large', `${address} is ${declared} bytes, more than a type package may be (${max}).`);
      }
      if (!response.body) return { bytes: new Uint8Array(), headers: response.headers };
      const reader = response.body.getReader();
      const chunks: Uint8Array[] = [];
      let size = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > max) {
          void reader.cancel().catch(() => undefined);
          throw new OpenArtifactsError('too_large', `${address} sent more than a type package may be (${max} bytes).`);
        }
        chunks.push(value);
      }
      return { bytes: Buffer.concat(chunks), headers: response.headers };
    }
  } catch (error) {
    if (error instanceof OpenArtifactsError) throw error;
    const name = (error as Error)?.name;
    if (name === 'TimeoutError' || name === 'AbortError') throw new OpenArtifactsError('timeout', `${address} did not send the package within ${(o.timeoutMs ?? PACKAGE_DOWNLOAD_MS) / 1000} s.`);
    throw new OpenArtifactsError('download_failed', `${address} could not be fetched (${(error as Error)?.message ?? error}).`);
  }
}

function allowedUrl(address: string): URL {
  let url: URL;
  try {
    url = new URL(address);
  } catch {
    throw refuse(`${address} is not an address.`);
  }
  if (url.username || url.password) throw refuse(`${address} carries a user name or password: a package is fetched without credentials.`);
  if (url.protocol === 'https:') return url;
  if (url.protocol === 'http:' && isLoopbackHostName(url.hostname)) return url;
  throw refuse(`${address}: a type package is fetched over https:// (plain http:// only from this computer).`);
}

/** Whether `target` names an address rather than a file. */
export const isAddress = (target: string): boolean => /^[a-z][a-z0-9+.-]*:\/\//i.test(target);

/**
 * Reads a package from a file, zips a folder (an unpacked package: {@link folderPackageBytes}), or fetches it from an
 * address; `source` is what the index records.
 */
export async function loadTypePackage(target: string, cwd = process.cwd()): Promise<{ bytes: Uint8Array; source: string }> {
  if (isAddress(target)) return { bytes: await fetchTypePackage(target), source: target };
  const file = resolve(cwd, target);
  let st;
  try {
    st = statSync(file);
  } catch {
    throw new OpenArtifactsError('not_found', `${file} is not there.`);
  }
  if (st.isDirectory()) return { bytes: await folderPackageBytes(file), source: file };
  if (!st.isFile()) throw refuse(`${file} is not a file or a folder.`);
  if (st.size > PACKAGE_DOWNLOAD_MAX) throw new OpenArtifactsError('too_large', `${file} is ${st.size} bytes, more than a type package may be.`);
  return { bytes: readFileSync(file), source: file };
}

/**
 * A type folder zipped as it is, to be read and checked as any package (`types install <folder>`: a package someone
 * unpacked, a template downloaded from a repository). What a type to share never holds (dotfiles, `__MACOSX/`) is left
 * out, a link refused, and the package limits hold; nothing else is checked here: the install's preview does that.
 */
export async function folderPackageBytes(dir: string): Promise<Uint8Array> {
  if (!existsSync(join(dir, 'artifact-type.json'))) {
    throw new OpenArtifactsError('not_found', `${dir} has no artifact-type.json: it is not a type's folder.`, { fix: 'Give the folder that holds artifact-type.json, or the .zip.' });
  }
  const top = basename(resolve(dir)).replace(/^\.+/, '') || 'package';
  const entries: ArchiveEntry[] = [];
  let total = 0;
  for (const e of packageFolderEntries(dir)) {
    if (e.kind === 'dir' || leftOutOfPackage(e.path)) continue;
    if (e.kind !== 'file') throw refuse(`${join(dir, e.path)} is a link or not a plain file: a type to share has plain files only.`);
    total += e.size;
    if (entries.length >= TYPE_PACKAGE_LIMITS.files) throw new OpenArtifactsError('too_large', `${dir} holds more than ${TYPE_PACKAGE_LIMITS.files} files.`);
    if (total > TYPE_PACKAGE_LIMITS.totalBytes) throw new OpenArtifactsError('too_large', `${dir} is more than ${TYPE_PACKAGE_LIMITS.totalBytes} bytes.`);
    const file = join(dir, ...e.path.split('/'));
    const st = statSync(file);
    entries.push({ name: `${top}/${e.path}`, file, size: st.size, mode: 0o644, mtime: st.mtime });
  }
  return zipBytes(entries);
}

/** Names in one line: the first few, then how many more. */
const shortList = (names: readonly string[], shown = 5): string => `${names.slice(0, shown).join(', ')}${names.length > shown ? ` and ${names.length - shown} more` : ''}`;

// ---- install, uninstall ---------------------------------------------------------------------------------------------

/** What an install answers. */
export interface InstallResult extends InstalledTypeEntry {
  dir: string;
  replaced: boolean;
  name: string;
}

/**
 * Installs a package read by {@link readTypePackage}: unpacks it into a dot folder of the installed root (counting
 * the bytes actually inflated) as plain files (mode 0644: an executable bit in the package is dropped), checks the
 * unpacked folder with the same entry rules, then renames it into place (an
 * installed type of the same id and uid is replaced: the old folder is moved aside first and removed after). A failure
 * leaves nothing behind. Records the source, version and sha256 in `types.json`.
 */
export async function installTypePackage(pkg: ReadPackage, o: { expectUid?: string; marketplace?: InstalledTypeEntry['marketplace'] } = {}): Promise<InstallResult> {
  const { preview } = pkg;
  if (o.expectUid && o.expectUid !== preview.uid) {
    throw new OpenArtifactsError('type_mismatch', `${preview.source} is now another type (uid ${preview.uid}, not ${o.expectUid}): it is not installed over ${preview.id}.`, {
      fix: `Install it under another id: open-artifacts types install ${preview.source} --as <id>.`,
    });
  }
  const root = ensureDir(files.installedTypes());
  const dest = join(root, preview.id);
  let unpacked: { temp: string; files: number; bytes: number };
  try {
    // Plain files only: no execute bit from the package (an installed type never runs a program; nothing in its folder
    // should look runnable either).
    unpacked = await unpackZip(
      pkg.bytes,
      pkg.files.map((f) => ({ ...f, mode: 0o644 })),
      dest,
      TYPE_PACKAGE_LIMITS.totalBytes,
    );
  } catch (error) {
    if (error instanceof ZipRefusal) throw new OpenArtifactsError(error.code === 'too_large' ? 'too_large' : 'bad_archive', `${preview.source}: ${error.message}`);
    throw error;
  }
  const { temp } = unpacked;
  let aside: string | null = null;
  try {
    const again = packageEntryProblems(packageFolderEntries(temp));
    if (again.length) throw new OpenArtifactsError('bad_archive', `${preview.source} did not unpack as it declared:\n${listed(again)}`);
    const known = installedEntry(preview.id);
    if (existsSync(dest)) {
      if (!known || known.uid !== preview.uid) throw new OpenArtifactsError('conflict', `${dest} exists and is not an install of this type.`);
      aside = join(root, `.${preview.id}.${Date.now().toString(36)}.old`);
      renameSync(dest, aside);
    }
    await moveIntoPlace(temp, dest);
  } catch (error) {
    rmSync(temp, { recursive: true, force: true });
    if (aside && !existsSync(dest)) renameSync(aside, dest);
    throw error;
  }
  if (aside) rmSync(aside, { recursive: true, force: true });
  const entry: InstalledTypeEntry = {
    id: preview.id,
    uid: preview.uid,
    source: preview.source,
    version: preview.version,
    sha256: preview.sha256,
    bytes: preview.bytes,
    installedAt: new Date().toISOString(),
    ...(preview.digest ? { digest: preview.digest } : {}),
    // From a marketplace entry: `types update` reads that marketplace again for it.
    ...(o.marketplace ? { marketplace: o.marketplace } : {}),
  };
  const index = installedIndex();
  index.types[preview.id] = entry;
  writeIndex(index);
  return { ...entry, dir: dest, replaced: !!aside, name: preview.name };
}

/** `types uninstall <id>`: removes the installed type's folder and its index entry. Its artifacts stay where they are. */
export function uninstallType(id: string): { id: string; dir: string; removed: true } {
  if (!TYPE_ID.test(id)) throw refuse(`${JSON.stringify(id)} is not a type id.`);
  const index = installedIndex();
  const dir = join(files.installedTypes(), id);
  if (!Object.hasOwn(index.types, id)) {
    throw new OpenArtifactsError('not_found', `${id} is not an installed type.`, { fix: 'open-artifacts types list shows each type with its source; only installed ones are uninstalled.' });
  }
  if (existsSync(dir)) {
    // Out of the root first (one rename), so a scan never sees half a folder.
    const aside = join(files.installedTypes(), `.${id}.${Date.now().toString(36)}.removed`);
    renameSync(dir, aside);
    rmSync(aside, { recursive: true, force: true });
  }
  delete index.types[id];
  writeIndex(index);
  return { id, dir, removed: true };
}

/**
 * `types.uninstall { id, scope: 'user' }` (Templates' Uninstall on a card that is "Published from this computer"):
 * removes a type that sits in the person's own types folder (the `user` root) and that a marketplace or a site also
 * lists. It was never installed as a package, so `types.json` knows nothing of it: its folder goes to
 * `<home>/trash/types/` (kept there, never deleted), or only the link goes when the folder is a link to one elsewhere.
 * Only a folder directly in the user root: a project's types, the extra roots and the installed and built-in types are
 * never touched. `kept` is where the folder went (null for a link). Its artifacts stay where they are.
 */
export function removeOwnType(registry: Pick<TypeRegistry, 'roots' | 'list'>, id: string): { id: string; dir: string; removed: true; kept: string | null } {
  if (!TYPE_ID.test(id)) throw refuse(`${JSON.stringify(id)} is not a type id.`);
  const root = registry.roots(null).find((r) => r.scope === 'user')?.root;
  const own = registry.list(null, { includeShadowed: true }).find((t) => t.id === id && t.scope === 'user');
  if (!root || !own) {
    throw new OpenArtifactsError('not_found', `${id} is not a type of your own types folder.`, { fix: 'open-artifacts types list shows each type with its scope; an installed one is uninstalled without scope.' });
  }
  const dir = resolve(own.dir);
  if (dirname(dir) !== resolve(root) || basename(dir).startsWith('.')) throw refuse(`${dir} is not a folder of ${root}.`);
  const stat = lstatSync(dir);
  if (stat.isSymbolicLink()) {
    // A link to a folder kept elsewhere: only the link goes, the folder it points at is untouched.
    unlinkSync(dir);
    return { id, dir, removed: true, kept: null };
  }
  if (!stat.isDirectory()) throw refuse(`${dir} is not a folder.`);
  const kept = join(ensureDir(join(files.trash(), 'types')), `${basename(dir)}.${Date.now().toString(36)}`);
  try {
    renameSync(dir, kept);
  } catch (error) {
    // Another disk than the home folder's: copy it over, then remove it from the root (a scan never sees half a folder
    // since the copy is whole before the original goes).
    if ((error as NodeJS.ErrnoException).code !== 'EXDEV') throw error;
    cpSync(dir, kept, { recursive: true, errorOnExist: true });
    rmSync(dir, { recursive: true, force: true });
  }
  return { id, dir, removed: true, kept };
}

/** `types update <id>`: where the installed type came from, to read it again. */
export function updateSource(id: string): InstalledTypeEntry {
  const entry = installedEntry(id);
  if (!entry) throw new OpenArtifactsError('not_found', `${id} is not an installed type.`, { fix: 'Only an installed type is updated; open-artifacts types list shows the source of each.' });
  return entry;
}

// ---- staging (the home page's preview, then confirm) ----------------------------------------------------------------

/**
 * Keeps the bytes of a package the home page previewed, by sha256, so the install the person confirms is of exactly
 * those bytes (never fetched again). Old ones are dropped after an hour.
 */
export function stagePackage(bytes: Uint8Array, source: string, from?: { marketplace?: InstalledTypeEntry['marketplace'] }): string {
  const dir = ensureDir(files.typesStaging());
  const now = Date.now();
  for (const name of readdirSync(dir)) {
    try {
      if (now - statSync(join(dir, name)).mtimeMs > 3_600_000) rmSync(join(dir, name), { force: true });
    } catch {
      /* gone */
    }
  }
  const hash = sha256(bytes);
  writeFileSync(join(dir, `${hash}${TYPE_PACKAGE_EXTENSION}`), bytes);
  writeFileSync(join(dir, `${hash}.json`), JSON.stringify({ source, ...(from?.marketplace ? { marketplace: from.marketplace } : {}) }));
  return hash;
}

/** The staged bytes and source of `hash` (and the marketplace entry it was read from), or not_found. */
export function stagedPackage(hash: string): { bytes: Uint8Array; source: string; marketplace?: InstalledTypeEntry['marketplace'] } {
  if (!/^[0-9a-f]{64}$/.test(hash)) throw refuse('sha256 is the hex digest the preview gave.');
  const dir = files.typesStaging();
  try {
    const bytes = readFileSync(join(dir, `${hash}${TYPE_PACKAGE_EXTENSION}`));
    const { source, marketplace } = JSON.parse(readFileSync(join(dir, `${hash}.json`), 'utf8')) as { source: string; marketplace?: InstalledTypeEntry['marketplace'] };
    if (sha256(bytes) !== hash) throw new Error('changed');
    const entry = marketplace && typeof marketplace === 'object' ? { name: String(marketplace.name), slug: String(marketplace.slug), at: String(marketplace.at) } : null;
    return { bytes, source: String(source), ...(entry ? { marketplace: entry } : {}) };
  } catch {
    throw new OpenArtifactsError('not_found', 'That package is no longer waiting to be installed.', { fix: 'Choose it again.' });
  }
}

/** Drops a staged package once it is installed (or refused). */
export function unstagePackage(hash: string): void {
  if (!/^[0-9a-f]{64}$/.test(hash)) return;
  for (const ext of [TYPE_PACKAGE_EXTENSION, '.json']) rmSync(join(files.typesStaging(), `${hash}${ext}`), { force: true });
}

// ---- helpers --------------------------------------------------------------------------------------------------------

export const sha256 = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');

/** Whether `dir` is inside the installed root. */
export function isInstalledDir(dir: string): boolean {
  const root = resolve(files.installedTypes());
  return resolve(dir).startsWith(root + sep);
}

/** The folder a package will land in. */
export const installedDirOf = (id: string): string => join(files.installedTypes(), id);

/**
 * The capabilities a type's `index.html` declares, read as literal data (never run); none for a type without one, or
 * whose declaration is not literal data (`types check` names that).
 */
export function typeCapabilities(dir: string): string[] {
  try {
    const decl = readStaticDeclaration(readFileSync(join(dir, 'index.html'), 'utf8'));
    return decl ? Object.keys(decl.capabilities) : [];
  } catch {
    return [];
  }
}

// ---- where a type comes from, and which artifacts it may open ---------------------------------------------------------

/** A type's source is known from its scope, even when its install record is missing. */
export function typeSourceKind(scope: TypeInfo['scope']): TypeSourceKind {
  return scope === 'builtin' || scope === 'installed' ? scope : 'local';
}

/** Where a listed type comes from ({@link TypeSourceKind}), with the address an installed one came from. */
export function typeSourceOf(type: Pick<TypeInfo, 'id' | 'scope'>, lookup = installedEntry): { source: TypeSourceKind; installedFrom?: string } {
  const source = typeSourceKind(type.scope);
  const entry = source === 'installed' ? lookup(type.id) : null;
  return { source, ...(entry ? { installedFrom: entry.source } : {}) };
}

/**
 * What `.artifact.json`'s `typeSource` records for an artifact made with `type` (it travels in the artifact's zip): the
 * address an installed type came from, or the name of the package file (never the path on this computer), else
 * `local` or `builtin`.
 */
export function markerSourceOf(type: Pick<TypeInfo, 'id' | 'scope'>): string {
  const { source, installedFrom } = typeSourceOf(type);
  if (!installedFrom) return source;
  return isAddress(installedFrom) ? installedFrom : basename(installedFrom);
}

/**
 * The refusal to open or write `record` with `type`: an artifact that recorded the uid of the type it was made with
 * (`typeUid`) is opened and written only by a type of that uid. No uid recorded: nothing is checked (and none is
 * written in after the fact). The same uid: fine. Another uid, or a type without one: `type_mismatch`.
 */
export function typeMismatch(record: Pick<ArtifactRecord, 'id' | 'title' | 'type' | 'typeUid'>, type: Pick<TypeInfo, 'id' | 'uid' | 'scope' | 'dir'> | null): OpenArtifactsError | null {
  if (!record.typeUid || !type) return null;
  if (type.uid === record.typeUid) return null;
  return new OpenArtifactsError(
    'type_mismatch',
    `${record.title || record.id} was made with another type named ${record.type} (uid ${record.typeUid}); the ${type.scope} type ${type.id} here ${type.uid ? `is uid ${type.uid}` : 'has no uid'} (${type.dir}), so it is not opened or changed with it.`,
    { fix: `Install the type it was made with (open-artifacts types install <its package>), or make the artifact again with this type.` },
  );
}

/**
 * How a type a connected site lists stands on this computer (`types.sites`), in this order: a type of this computer's
 * own folders with its uid (`published-here`); installed with its uid and the same package (`installed`) or another
 * (`update`); another type holding its id, of another uid or none (`clash`); else `new`. `locals` are the types this
 * computer lists (every root, shadowed ones too); `installed` is `types.json`, which keeps each install's sha256.
 */
export function siteTypeStanding(
  site: { id: string; uid: string; sha256: string },
  locals: ReadonlyArray<Pick<TypeInfo, 'id' | 'uid' | 'scope' | 'version'>>,
  installed: Readonly<Record<string, InstalledTypeEntry>> = installedIndex().types,
): { standing: SiteTypeStanding; local: TypesSiteType['local'] } {
  const own = locals.find((t) => t.uid === site.uid && t.scope !== 'installed' && t.scope !== 'builtin');
  if (own) return { standing: 'published-here', local: { id: own.id, version: own.version, scope: own.scope } };
  const installs = Object.values(installed).filter((e) => e.uid === site.uid);
  const same = installs.find((e) => !!site.sha256 && e.sha256 === site.sha256);
  const match = same ?? installs[0];
  if (match) return { standing: same ? 'installed' : 'update', local: { id: match.id, version: match.version, scope: 'installed', sha256: match.sha256, installedFrom: match.source } };
  const held = entryIn(installed, site.id);
  const holder = locals.find((t) => t.id === site.id && t.uid !== site.uid) ?? (held && held.uid !== site.uid ? { id: site.id, version: held.version, scope: 'installed' as const } : null);
  if (holder) return { standing: 'clash', local: { id: holder.id, version: holder.version, scope: holder.scope } };
  return { standing: 'new', local: null };
}
