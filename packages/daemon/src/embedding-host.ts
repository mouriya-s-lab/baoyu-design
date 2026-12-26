/**
 * The embedding host of this home (`<home>/host.json`, `packages/protocol/src/embedding-host.ts`): what the app that
 * carries Open Artifacts offers in its product. The daemon, the command line and the agent tools all go by it, through
 * `loadSettings` (folders, marketplaces) and the type registry (what is offered).
 *
 * A process keeps the file it read first; the daemon reads it again when it starts. The kit restarts the daemon when
 * the app's description changed, so one daemon never applies half of an old and half of a new one.
 */

import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { isSharedHome } from '@openartifactsai/harness-kit/legacy';
import {
  EMBEDDING_HOST_DIRS,
  hostMarketplaces,
  marketplaceSourceText,
  OFFICIAL_MARKETPLACE,
  OpenArtifactsError,
  parseMarketplaceSource,
  readEmbeddingHost,
  type EmbeddingHost,
  type MarketplaceSetting,
  type MarketplaceSource,
  type OpenArtifactsSettings,
} from '@openartifactsai/protocol';
import { expandHome, files, openArtifactsHome } from './paths.ts';

/** The host in effect, and the sha256 of the file it was read from (`DaemonState.host`). */
export interface LoadedHost {
  host: EmbeddingHost;
  digest: string;
}

const loaded = new Map<string, LoadedHost | null>();

/**
 * The host of this home, or null. Throws (`invalid_host`) for a file that does not read: limits nobody can read are not
 * "no limits". The person's shared home never has a host: a file left there is not read ({@link hostWarning}).
 */
export function embeddingHost(o: { fresh?: boolean } = {}): LoadedHost | null {
  const file = files.host();
  const known = loaded.get(file);
  if (known !== undefined && !o.fresh) return known;
  const value = isSharedHome(openArtifactsHome()) ? null : readHostFile(file);
  loaded.set(file, value);
  return value;
}

/** The host alone ({@link embeddingHost}), as most callers want it. */
export const currentHost = (): EmbeddingHost | null => embeddingHost()?.host ?? null;

/** What the daemon's log says of a `host.json` that is not read. */
export function hostWarning(): string | null {
  return isSharedHome(openArtifactsHome()) && existsSync(files.host())
    ? `${files.host()} is not read: this is the person's own Open Artifacts folder, and an app that carries Open Artifacts needs a folder of its own.`
    : null;
}

function readHostFile(file: string): LoadedHost | null {
  let bytes: Buffer;
  try {
    bytes = readFileSync(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw invalid(file, [(error as Error).message]);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(bytes.toString('utf8'));
  } catch {
    throw invalid(file, ['It is not valid JSON.']);
  }
  const { host, problems } = readEmbeddingHost(raw);
  if (!host) throw invalid(file, problems);
  // Read here once, so a source no marketplace can have stops the start and not the first list.
  marketplacesOf(host);
  return { host, digest: createHash('sha256').update(bytes).digest('hex') };
}

const invalid = (file: string, problems: readonly string[]): OpenArtifactsError =>
  new OpenArtifactsError('invalid_host', `${file} cannot be used, so Open Artifacts does not start here:\n${problems.map((p) => `- ${p}`).join('\n')}`, {
    fix: 'The app that carries Open Artifacts writes this file: correct what it passes as host.',
  });

/** The host's own marketplaces as settings, in its order. */
function marketplacesOf(host: EmbeddingHost): Record<string, MarketplaceSetting> {
  const out: Record<string, MarketplaceSetting> = {};
  for (const m of hostMarketplaces(host)) {
    let source: MarketplaceSource | null = m.name === OFFICIAL_MARKETPLACE.name ? OFFICIAL_MARKETPLACE.source : parseMarketplaceSource(m.source!);
    if (source?.source === 'directory') {
      const path = expandHome(source.path);
      source = isAbsolute(path) ? { source: 'directory', path: resolve(path) } : null;
    }
    if (!source) throw invalid(files.host(), [`marketplaces.default: ${JSON.stringify(m.source)} is not owner/repo[/path][#ref], an https:// address or an absolute folder.`]);
    out[m.name] = { source };
  }
  return out;
}

/** Whether `name` is one of the host's own marketplaces: the person does not remove it, and it is not saved. */
export const isHostMarketplace = (name: string): boolean => {
  const host = currentHost();
  return !!host && hostMarketplaces(host).some((m) => m.name === name);
};

/**
 * Whether a marketplace here gives only what is in its own folder (`marketplaces.sameSourceOnly`): no entry kept
 * elsewhere is fetched, no redirect to another origin followed, and no other site asked for install counts.
 */
export const sameSourceOnly = (): boolean => currentHost()?.marketplaces?.sameSourceOnly === true;

/** The marketplaces whose templates an agent may install when the work asks for one, in order. */
export function agentInstallMarketplaces(): string[] {
  const host = currentHost();
  return host ? hostMarketplaces(host).filter((m) => m.agentInstall).map((m) => m.name) : [OFFICIAL_MARKETPLACE.name];
}

/**
 * `settings` as they are in the host's home: its own folders where the person set none, its marketplaces before the
 * person's, and only those when the person may not add any. `saved` is what `settings.json` holds.
 */
export function withHost(settings: OpenArtifactsSettings, saved: Partial<OpenArtifactsSettings>, env: NodeJS.ProcessEnv = process.env): OpenArtifactsSettings {
  const host = currentHost();
  if (!host) return settings;
  const home = openArtifactsHome();
  const out: OpenArtifactsSettings = { ...settings, typeRoots: { ...settings.typeRoots } };
  if (!saved.typeRoots?.user && !env.OPEN_ARTIFACTS_USER_TYPES) out.typeRoots.user = join(home, EMBEDDING_HOST_DIRS.userTypes);
  if (typeof saved.homeWorkspace !== 'string' && !env.OPEN_ARTIFACTS_HOME_WORKSPACE) out.homeWorkspace = join(home, EMBEDDING_HOST_DIRS.homeWorkspace);

  const own = marketplacesOf(host);
  const adds = host.marketplaces?.userAdded !== false;
  const added = adds && saved.marketplaces && typeof saved.marketplaces === 'object' ? Object.entries(saved.marketplaces).filter(([name]) => !Object.hasOwn(own, name)) : [];
  out.marketplaces = { ...own, ...Object.fromEntries(added) };
  const ownSources = Object.values(own).map((m) => marketplaceSourceText(m.source));
  if (!adds) out.allowedMarketplaces = ownSources;
  else if (Array.isArray(settings.allowedMarketplaces)) out.allowedMarketplaces = [...settings.allowedMarketplaces, ...ownSources];
  return out;
}

// ---- whether a template brings code ----------------------------------------------------------------------------------

/** Bases whose artifacts are code: a page is HTML that runs, a film is a program that draws it. */
const CODE_BASES: readonly string[] = ['page', 'motion'];
const CODE_FILE = /\.(?:[cm]?[jt]sx?|wasm)$/i;
const MARKUP_FILE = /\.(?:x?html?|svg|xml|json|md|mdx|txt|css)$/i;
/** An element that runs or frames something (also with an XML prefix), an event handler, a style sheet that is a program. */
const CODE_IN_MARKUP = /<(?:[\w.-]+:)?(?:script|iframe|frame|object|embed)\b|[\s"'/]on[a-z]+\s*=|<\?xml-stylesheet\b/i;
const CHARACTER_NAMES: Record<string, string> = { colon: ':', tab: '\t', newline: '\n', lt: '<', gt: '>', quot: '"', apos: "'", sol: '/', equals: '=', lpar: '(', rpar: ')', amp: '&' };

/** `text` with its character references written out, as a browser reads an attribute. */
const plainOf = (text: string): string =>
  text.replace(/&(?:#x([0-9a-f]+)|#([0-9]+)|([a-z]+));?/gi, (whole, hex: string | undefined, dec: string | undefined, name: string | undefined) => {
    if (name) return CHARACTER_NAMES[name.toLowerCase()] ?? whole;
    const code = hex ? Number.parseInt(hex, 16) : Number(dec);
    return code <= 0x10ffff ? String.fromCodePoint(code) : whole;
  });

/** The strings in a JSON text, keys too, without its escapes; null when it does not read. */
function stringsOf(json: string): string | null {
  const out: string[] = [];
  try {
    JSON.parse(json, (key, value: unknown) => {
      out.push(key);
      if (typeof value === 'string') out.push(value);
      return value;
    });
    return out.join('\n');
  } catch {
    return null;
  }
}

/** Whether a text file holds something a browser would run. One in another encoding (it has zero bytes) counts as yes. */
function runs(path: string, text: string): boolean {
  if (text.includes('\0')) return true;
  const markup = /\.json$/i.test(path) ? stringsOf(text) : text;
  if (markup === null) return true;
  const plain = plainOf(markup);
  // A browser drops white space and control characters inside an address's scheme.
  return CODE_IN_MARKUP.test(markup) || CODE_IN_MARKUP.test(plain) || /javascript:/i.test(plain.replace(/[\u0000-\u0020]+/g, ''));
}

/**
 * Whether a template's starter files bring code that would run, judged by its files alone and on the side of yes: a file
 * of an unknown kind counts, unless it is a picture, a font or other media.
 */
export function bringsCode(base: readonly string[], starter: readonly string[], read: (path: string) => string): boolean {
  if (base.some((id) => CODE_BASES.includes(id))) return true;
  return starter.some((path) => {
    if (CODE_FILE.test(path)) return true;
    if (/\.(?:png|jpe?g|gif|webp|avif|ico|woff2?|ttf|otf|mp3|wav|m4a|ogg|mp4|webm|mov|csv|tsv|parquet)$/i.test(path)) return false;
    if (!MARKUP_FILE.test(path)) return true;
    try {
      return runs(path, read(path));
    } catch {
      return true;
    }
  });
}

/** {@link bringsCode} for a template's folder; `starters` are its starter folders, relative to it. */
export function folderBringsCode(dir: string, base: readonly string[], starters: readonly string[]): boolean {
  const paths: string[] = [];
  for (const starter of starters) {
    try {
      for (const item of readdirSync(join(dir, starter), { recursive: true, withFileTypes: true })) {
        if (!item.isDirectory()) paths.push(relative(dir, join(item.parentPath, item.name)).split(sep).join('/'));
      }
    } catch {
      // It has no starter for this base.
    }
  }
  return bringsCode(base, [...new Set(paths)], (path) => readFileSync(join(dir, path), 'utf8'));
}
