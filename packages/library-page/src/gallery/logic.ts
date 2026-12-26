/**
 * The gallery's data: the daemon's marketplace answers read defensively, made into cards with the connected sites'
 * types and the person's own, in the page's language where a type has its words in it, and what the view filters them
 * by (a search, a source tab, a category). Also the home page's shelf of templates (the installed ones used last first,
 * then the official ones not installed). Pure (no DOM, no fetch), so it runs under `node --test`.
 *
 * Everything a publisher wrote (a marketplace's title, an entry's name, summary, description, tags, author, their
 * translations) stays text, cut to a length here: the view never draws it as HTML or Markdown. Pictures are only ever
 * the daemon's `marketplaces.image` routes, never an address a publisher wrote.
 */

import {
  BUILTIN_TYPE_IDS,
  GALLERY_CATEGORIES,
  i18nFor,
  inputsOf,
  MARKETPLACE_ERROR_REASONS,
  MARKETPLACE_NAME,
  parseEntryKey,
  parseMarketplaceInstallSource,
  SITE_TYPE_STANDINGS,
  startPromptsOf,
  templateI18nOf,
  type ArtifactTypeManifest,
  type GalleryEntry,
  type ManifestAuthor,
  type ManifestI18n,
  type ManifestInput,
  type ManifestTemplate,
  type MarketplaceAddPreview,
  type MarketplaceErrorCode,
  type MarketplaceErrorReason,
  type MarketplaceSource,
  type MarketplaceView,
  type SiteTypeStanding,
  type TypeScope,
  type TypesSite,
  type TypePackagePreview,
  type TypesSiteType,
  type TypeView,
} from '@openartifactsai/protocol';
import { errorCode, errorReason, type PageArtifact, type TypeTile } from '../library/routes.ts';
import { needsStartForm, startFormView, type StartFormView } from '../start-form.ts';

/** How long each publisher-written field may be on a card or in the details (longer is cut, with an ellipsis). */
export const GALLERY_TEXT_LIMITS = Object.freeze({ name: 80, summary: 200, description: 1000, tag: 40, tags: 12, author: 120, title: 120, note: 500 });

/** The most pictures an entry shows (a marketplace's limit is 6 previews, then the icon). */
const IMAGES_MAX = 7;
/** The most languages of an entry's words kept. */
const LANGUAGES_MAX = 20;

const str = (value: unknown): value is string => typeof value === 'string';
const record = (value: unknown): Record<string, unknown> | null => (value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null);
const SCOPES: readonly TypeScope[] = ['project', 'user', 'extra', 'installed', 'builtin'];
const CODES: readonly MarketplaceErrorCode[] = ['unreachable', 'timeout', 'not_found', 'invalid', 'conflict', 'error'];

/** One line of a publisher's words: control characters out, spaces folded, cut to `max`. */
export function plainText(value: unknown, max: number): string {
  if (!str(value)) return '';
  // eslint-disable-next-line no-control-regex
  const flat = value.replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, ' ').replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1).trimEnd()}…` : flat;
}

/** Several lines of a publisher's words (a description): line breaks kept, other control characters out, cut to `max`. */
export function plainBlock(value: unknown, max: number): string {
  if (!str(value)) return '';
  // eslint-disable-next-line no-control-regex
  const clean = value.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0009\u000b-\u001f\u007f]+/g, ' ').trim();
  return clean.length > max ? `${clean.slice(0, max - 1).trimEnd()}…` : clean;
}

const words = (value: unknown, max: number, count: number): string[] =>
  (Array.isArray(value) ? value : []).map((v) => plainText(v, max)).filter(Boolean).slice(0, count);

/** A `marketplaces.image?name=&slug=&path=` route of the daemon's: its query, or null for anything else. */
export function imageQuery(route: unknown): { name: string; slug: string; path: string } | null {
  if (!str(route) || !route.startsWith('marketplaces.image?') || route.length > 1000) return null;
  const params = new URLSearchParams(route.slice('marketplaces.image?'.length));
  const name = params.get('name') ?? '';
  const slug = params.get('slug') ?? '';
  const path = params.get('path') ?? '';
  if (!MARKETPLACE_NAME.test(name) || !slug || !path) return null;
  return { name, slug, path };
}

/** The route again, from its query: the one form {@link imageQuery} reads. */
export const imageRoute = (q: { name: string; slug: string; path: string }): string =>
  `marketplaces.image?${new URLSearchParams({ name: q.name, slug: q.slug, path: q.path })}`;

function authorOf(value: unknown): ManifestAuthor | null {
  const v = record(value);
  if (!v) return null;
  const name = plainText(v.name, GALLERY_TEXT_LIMITS.author);
  return name ? { name, ...(str(v.url) ? { url: plainText(v.url, 300) } : {}) } : null;
}

function sourceOf(value: unknown): MarketplaceSource | null {
  const v = record(value);
  if (!v) return null;
  if (v.source === 'github' && str(v.repo)) return { source: 'github', repo: v.repo, ...(str(v.path) ? { path: v.path } : {}), ...(str(v.ref) ? { ref: v.ref } : {}) };
  if (v.source === 'url' && str(v.url)) return { source: 'url', url: v.url };
  if (v.source === 'directory' && str(v.path)) return { source: 'directory', path: v.path };
  return null;
}

/** One marketplace of `marketplaces` (or an answer's `marketplace`), or null when it is malformed. */
export function marketplaceViewOf(value: unknown): MarketplaceView | null {
  const v = record(value);
  if (!v || !str(v.name) || !MARKETPLACE_NAME.test(v.name)) return null;
  const source = sourceOf(v.source);
  if (!source) return null;
  const error = str(v.error) && v.error ? plainBlock(v.error, GALLERY_TEXT_LIMITS.note) : null;
  return {
    name: v.name,
    title: plainText(v.title, GALLERY_TEXT_LIMITS.title) || null,
    description: plainBlock(v.description, GALLERY_TEXT_LIMITS.summary) || null,
    owner: authorOf(v.owner),
    source,
    sourceText: plainText(v.sourceText, 300),
    official: v.official === true,
    at: str(v.at) && v.at ? plainText(v.at, 80) : null,
    readAt: str(v.readAt) && v.readAt ? v.readAt : null,
    entries: typeof v.entries === 'number' && Number.isFinite(v.entries) ? v.entries : null,
    error,
    code: error ? ((CODES as readonly unknown[]).includes(v.code) ? (v.code as MarketplaceErrorCode) : 'error') : null,
    ...(v.fixed === true ? { fixed: true as const } : {}),
  };
}

/** `GET marketplaces`: the marketplaces, malformed ones left out. */
export function marketplacesOf(value: unknown): MarketplaceView[] {
  const list = record(value)?.marketplaces;
  return (Array.isArray(list) ? list : []).map(marketplaceViewOf).filter((m): m is MarketplaceView => m !== null);
}

/** Whether the person may add marketplaces here (`mayAdd: false` from an app that carries Open Artifacts: no). */
export const mayAddMarkets = (value: unknown): boolean => record(value)?.mayAdd !== false;

/** Whether the person's own templates have a place here (`mayMake: false` from such an app: no). */
export const mayMakeTemplates = (value: unknown): boolean => record(value)?.mayMake !== false;

const localOf = (value: unknown): GalleryEntry['local'] => {
  const v = record(value);
  if (!v || !str(v.id)) return null;
  return {
    id: v.id,
    version: str(v.version) ? v.version : null,
    scope: (SCOPES as readonly unknown[]).includes(v.scope) ? (v.scope as TypeScope) : 'user',
    ...(str(v.installedFrom) ? { installedFrom: v.installedFrom } : {}),
  };
};

/** The card's words of an `i18n` (`name`, `title`, `summary`, `description`, the gallery's), cut as the type's own. */
export function i18nOf(value: unknown): ManifestI18n | undefined {
  const v = record(value);
  if (!v) return undefined;
  const out: ManifestI18n = {};
  for (const [lang, raw] of Object.entries(v)) {
    if (Object.keys(out).length >= LANGUAGES_MAX) break;
    const w = record(raw);
    if (!w || !/^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8}){0,2}$/.test(lang)) continue;
    const g = record(w.gallery);
    const one: ManifestI18n[string] = {};
    const name = plainText(w.name, GALLERY_TEXT_LIMITS.name);
    const title = plainText(w.title, GALLERY_TEXT_LIMITS.title);
    const summary = plainText(w.summary, GALLERY_TEXT_LIMITS.summary);
    const description = plainBlock(w.description, GALLERY_TEXT_LIMITS.description);
    if (name) one.name = name;
    if (title) one.title = title;
    if (summary) one.summary = summary;
    if (description) one.description = description;
    if (g) {
      const gTitle = plainText(g.title, GALLERY_TEXT_LIMITS.title);
      const gSummary = plainText(g.summary, GALLERY_TEXT_LIMITS.summary);
      const tags = words(g.tags, GALLERY_TEXT_LIMITS.tag, GALLERY_TEXT_LIMITS.tags);
      const gallery = { ...(gTitle ? { title: gTitle } : {}), ...(gSummary ? { summary: gSummary } : {}), ...(tags.length ? { tags } : {}) };
      if (Object.keys(gallery).length) one.gallery = gallery;
    }
    if (Object.keys(one).length) out[lang] = one;
  }
  return Object.keys(out).length ? out : undefined;
}

/**
 * What an entry asks for at its start (`inputs`) and its start prompts (`templates`), as the protocol reads a manifest's
 * (`inputsOf`, `startPromptsOf`: well-formed ones only, cut to `TEMPLATE_LIMITS`), so the details and the form before
 * an install show what the installed type's own form will ask.
 */
export function startFieldsOf(value: { inputs?: unknown; templates?: unknown }): { inputs: ManifestInput[]; templates: ManifestTemplate[] } {
  const manifest = { inputs: Array.isArray(value.inputs) ? value.inputs : [], templates: Array.isArray(value.templates) ? value.templates : [] } as Pick<ArtifactTypeManifest, 'inputs' | 'templates'>;
  return { inputs: inputsOf(manifest), templates: startPromptsOf(manifest) };
}

/** An entry's {@link GalleryEntry.files}: a count of at least one and a size, both whole numbers; null otherwise (never 0). */
export function filesOf(value: unknown): GalleryEntry['files'] {
  const v = record(value);
  if (!v) return null;
  const { count, bytes } = v;
  if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 1) return null;
  if (typeof bytes !== 'number' || !Number.isSafeInteger(bytes) || bytes < 0) return null;
  return { count, bytes };
}

/**
 * The words of an entry's `i18n` for its card ({@link i18nOf}) and for its start form: its inputs' labels, placeholders,
 * help and choices' names, and its start prompts' names (`templateI18nOf`: only those of the inputs and prompts it has).
 */
function entryI18nOf(value: unknown, start: { inputs: ManifestInput[]; templates: ManifestTemplate[] }): ManifestI18n | undefined {
  const card = i18nOf(value);
  const raw = record(value);
  if (!raw || (!start.inputs.length && !start.templates.length)) return card;
  const form = templateI18nOf({ i18n: raw as ManifestI18n, ...start });
  const out: ManifestI18n = { ...(card ?? {}) };
  for (const [lang, words] of Object.entries(form)) {
    const one = { ...(words.inputs ? { inputs: words.inputs } : {}), ...(words.templates ? { templates: words.templates } : {}) };
    if (!Object.keys(one).length) continue;
    if (!out[lang] && Object.keys(out).length >= LANGUAGES_MAX) continue;
    out[lang] = { ...(out[lang] ?? {}), ...one };
  }
  return Object.keys(out).length ? out : undefined;
}

/** One entry of `marketplaces.entries` or `marketplaces.search`, or null when it is malformed. */
export function galleryEntryOf(value: unknown): GalleryEntry | null {
  const v = record(value);
  if (!v || !str(v.key) || !str(v.slug) || !str(v.marketplace) || !str(v.uid) || !str(v.version)) return null;
  const key = parseEntryKey(v.key);
  if (!key || key.slug !== v.slug || key.marketplace !== v.marketplace) return null;
  const images = (Array.isArray(v.preview) ? v.preview : []).filter((route): route is string => imageQuery(route) !== null).slice(0, IMAGES_MAX);
  const base = Array.isArray(v.base) ? v.base.filter(str).slice(0, 8) : null;
  const start = startFieldsOf(v);
  const i18n = entryI18nOf(v.i18n, start);
  return {
    key: v.key,
    marketplace: v.marketplace,
    slug: v.slug,
    uid: v.uid,
    name: plainText(v.name, GALLERY_TEXT_LIMITS.name) || v.slug,
    version: plainText(v.version, 40),
    description: plainBlock(v.description, GALLERY_TEXT_LIMITS.description),
    title: plainText(v.title, GALLERY_TEXT_LIMITS.title) || null,
    summary: plainText(v.summary, GALLERY_TEXT_LIMITS.summary) || null,
    category: plainText(v.category, 40) || null,
    tags: words(v.tags, GALLERY_TEXT_LIMITS.tag, GALLERY_TEXT_LIMITS.tags),
    needs: words(v.needs, GALLERY_TEXT_LIMITS.tag, GALLERY_TEXT_LIMITS.tags),
    related: words(v.related, 64, GALLERY_TEXT_LIMITS.tags),
    series: plainText(v.series, GALLERY_TEXT_LIMITS.tag) || null,
    base: base && base.length ? base : null,
    author: authorOf(v.author),
    license: plainText(v.license, 60) || null,
    homepage: plainText(v.homepage, 300) || null,
    // What it will ask at its start, before it is installed (once it is, the form reads the installed type's own).
    inputs: start.inputs,
    templates: start.templates,
    capabilities: words(v.capabilities, 80, 50),
    network: words(v.network, 200, 50),
    files: filesOf(v.files),
    preview: images,
    icon: imageQuery(v.icon) ? (v.icon as string) : null,
    ...(i18n ? { i18n } : {}),
    standing: (SITE_TYPE_STANDINGS as readonly unknown[]).includes(v.standing) ? (v.standing as SiteTypeStanding) : 'new',
    local: localOf(v.local),
    installs: typeof v.installs === 'number' && Number.isSafeInteger(v.installs) && v.installs >= 0 ? v.installs : null,
    ...(str(v.blocked) && v.blocked ? { blocked: plainText(v.blocked, GALLERY_TEXT_LIMITS.note) } : {}),
  };
}

/**
 * An entry as the start form reads a type (`startFormView` in `start-form.ts`), before it is installed: its slug, its
 * words (with their translations), its bases, its inputs and start prompts. Once it is installed, the form reads the
 * installed type's own tile instead.
 */
export function entryTile(entry: GalleryEntry): TypeTile {
  return {
    id: entry.slug,
    title: entry.name,
    description: entry.description,
    ...(entry.base ? { base: entry.base } : {}),
    inputs: entry.inputs,
    templates: entry.templates,
    ...(entry.summary ? { summary: entry.summary } : {}),
    ...(entry.i18n ? { i18n: entry.i18n } : {}),
  };
}

/** `GET marketplaces.entries`: the marketplace as it stands, its entries, and the notes of its last read. */
export function entriesAnswerOf(value: unknown): { marketplace: MarketplaceView | null; entries: GalleryEntry[]; notes: string[] } {
  const v = record(value) ?? {};
  return {
    marketplace: marketplaceViewOf(v.marketplace),
    entries: (Array.isArray(v.entries) ? v.entries : []).map(galleryEntryOf).filter((e): e is GalleryEntry => e !== null),
    notes: words(v.notes, GALLERY_TEXT_LIMITS.note, 20),
  };
}

/** `POST marketplaces.add` (and `marketplaces.update {name}`): the marketplace as now read, its count, its notes. */
export function addAnswerOf(value: unknown): { marketplace: MarketplaceView | null; entries: number; notes: string[] } {
  const v = record(value) ?? {};
  return {
    marketplace: marketplaceViewOf(v.marketplace),
    entries: typeof v.entries === 'number' && Number.isFinite(v.entries) ? v.entries : 0,
    notes: words(v.notes, GALLERY_TEXT_LIMITS.note, 20),
  };
}

/**
 * `POST marketplaces.add { source, as?, preview: true }` ({@link MarketplaceAddPreview}), read defensively, with the
 * notes of the read; null when it is not one (no `preview: true`, no name, no marketplace). Its entries are the ones of
 * the marketplace it names, without pictures (the daemon serves them only once it is added).
 */
export function addPreviewOf(value: unknown): (MarketplaceAddPreview & { notes: string[] }) | null {
  const v = record(value);
  if (!v || v.preview !== true || !str(v.name) || !MARKETPLACE_NAME.test(v.name)) return null;
  const name = v.name;
  const marketplace = marketplaceViewOf(v.marketplace);
  if (!marketplace || marketplace.name !== name) return null;
  const taken = record(v.nameTaken);
  const suggestion = taken && str(taken.suggestion) && MARKETPLACE_NAME.test(taken.suggestion) ? taken.suggestion : null;
  return {
    preview: true,
    name,
    marketplace,
    entries: (Array.isArray(v.entries) ? v.entries : [])
      .map(galleryEntryOf)
      .filter((e): e is GalleryEntry => e !== null && e.marketplace === name)
      .map((e) => ({ ...e, preview: [], icon: null })),
    added: str(v.added) && MARKETPLACE_NAME.test(v.added) ? v.added : null,
    nameTaken: taken && suggestion ? { by: plainText(taken.by, 300), suggestion } : null,
    notes: words(v.notes, GALLERY_TEXT_LIMITS.note, 20),
  };
}

/**
 * Why adding (or reading, for a preview) a marketplace failed, as the add dialog tells them apart: its index is not
 * there (`no_index`), the repository or folder is not there or is private (`no_source`), either of those when the host
 * did not pass the daemon's reason on (`not_found`), it could not be reached (`unreachable`) or did not answer in time
 * (`timeout`), it is not a marketplace index (`invalid`), this computer's settings do not allow it (`not_granted`), what
 * was typed is not a source or the name is not one (`bad_source`), a name or source conflict (`conflict`), or anything
 * else (`error`).
 */
export type MarketplaceAddFailure = MarketplaceErrorReason | 'not_found' | 'unreachable' | 'timeout' | 'invalid' | 'not_granted' | 'bad_source' | 'conflict' | 'error';

/** {@link MarketplaceAddFailure} of a failure (a `RouteError`, or any error with a string `code` and `reason`). */
export function addFailureOf(error: unknown): MarketplaceAddFailure {
  const code = errorCode(error);
  if (code === 'not_found') {
    const reason = errorReason(error);
    return (MARKETPLACE_ERROR_REASONS as readonly string[]).includes(reason) ? (reason as MarketplaceErrorReason) : 'not_found';
  }
  if (code === 'unreachable' || code === 'timeout' || code === 'invalid' || code === 'not_granted' || code === 'conflict') return code;
  if (code === 'invalid_argument') return 'bad_source';
  return 'error';
}

/** `POST marketplaces.remove`: the one removed, and the types installed from it (they stay). */
export function removeAnswerOf(value: unknown): { removed: string; installed: string[] } {
  const v = record(value) ?? {};
  return { removed: str(v.removed) ? v.removed : '', installed: words(v.installed, 64, 200) };
}

// ---- cards ----------------------------------------------------------------------------------------------------------

/** Where a card comes from: a marketplace, a connected site, or this computer only. */
export type GallerySource = { kind: 'marketplace'; name: string; official: boolean } | { kind: 'site'; remote: string; host: string } | { kind: 'local' };

/** One card of the gallery: a marketplace entry, a connected site's type, or a type of this computer's of neither. */
export interface GalleryCard {
  /** Unique among the cards: an entry's `<slug>@<marketplace>`, `site:<remote>/<id>`, `local:<id>`. */
  key: string;
  source: GallerySource;
  /** The slug (an entry), the id (a site's type, a local one). */
  id: string;
  uid: string | null;
  /** In the page's language where the type has its words in it, else its own. */
  name: string;
  /** The card's one line. */
  summary: string;
  description: string;
  /** Its own words, when the ones above are a translation: the search finds those too. */
  also: string[];
  /** Who published it (an entry's author, a site's publisher), or null. */
  publisher: string | null;
  /** A {@link GALLERY_CATEGORIES} id: an unknown or missing one is `other`. */
  category: string;
  tags: string[];
  /** A template's built-in types; null for a type with a page of its own. */
  base: string[] | null;
  /** `marketplaces.image` routes: the previews, else the icon. */
  images: string[];
  version: string | null;
  standing: SiteTypeStanding;
  /** The type of this computer it is matched with, as the daemon matched it. */
  local: { id: string; version: string | null; scope: TypeScope; installedFrom?: string } | null;
  capabilities: string[];
  network: string[];
  /**
   * What it asks for at its start, and its start prompts: an entry's as its marketplace lists them, a type's of this
   * computer as it has them; none for a site's type (a site does not list them).
   */
  inputs: ManifestInput[];
  templates: ManifestTemplate[];
  /** How many files it has and their size ({@link GalleryEntry.files}): an entry's when its marketplace says; else null. */
  files: { count: number; bytes: number } | null;
  /** How often it was installed ({@link GalleryEntry.installs}): an official template's, when it is known; else null. */
  installs: number | null;
  /** Why the app that carries Open Artifacts here does not offer it; absent when it does. */
  blocked?: string;
  entry?: GalleryEntry;
  site?: TypesSiteType;
  type?: TypeView;
}

const CATEGORY_IDS = new Set(GALLERY_CATEGORIES.map((c) => c.id));

/** A category as the gallery files it: a known id, else `other`. */
export const galleryCategoryOf = (category: unknown): string => (str(category) && CATEGORY_IDS.has(category) ? category : 'other');

/** The card's words in `lang` from a type's `i18n`, each falling back to its own. */
function wordsIn(
  i18n: ManifestI18n | undefined,
  lang: string,
  own: { name: string; title: string | null; summary: string | null; description: string; tags: string[] },
): { name: string; summary: string; description: string; tags: string[]; also: string[] } {
  const w = i18nFor(i18n, lang);
  const line = (...choices: Array<string | null | undefined>) => choices.find((c) => c && c.trim()) ?? '';
  const name = plainText(w.name, GALLERY_TEXT_LIMITS.name) || own.name;
  const summary = plainText(line(w.gallery?.summary, w.summary, w.gallery?.title, w.title, own.summary, own.title, own.description), GALLERY_TEXT_LIMITS.summary);
  const description = plainBlock(w.description, GALLERY_TEXT_LIMITS.description) || own.description;
  const tags = w.gallery?.tags?.length ? words(w.gallery.tags, GALLERY_TEXT_LIMITS.tag, GALLERY_TEXT_LIMITS.tags) : own.tags;
  const also = Object.keys(w).length ? [own.name, own.title ?? '', own.summary ?? '', own.description, ...own.tags].filter(Boolean) : [];
  return { name, summary, description, tags, also };
}

/** A marketplace entry's card, in `lang`. */
export function entryCard(entry: GalleryEntry, market?: Pick<MarketplaceView, 'official'>, lang = 'en'): GalleryCard {
  const said = wordsIn(entry.i18n, lang, { name: entry.name, title: entry.title, summary: entry.summary, description: entry.description, tags: entry.tags });
  return {
    key: entry.key,
    source: { kind: 'marketplace', name: entry.marketplace, official: market?.official === true },
    id: entry.slug,
    uid: entry.uid,
    ...said,
    publisher: entry.author?.name ?? null,
    category: galleryCategoryOf(entry.category),
    base: entry.base,
    images: entry.preview.length ? entry.preview : entry.icon ? [entry.icon] : [],
    version: entry.version,
    standing: entry.standing,
    local: entry.local,
    capabilities: entry.capabilities,
    network: entry.network,
    inputs: entry.inputs,
    templates: entry.templates,
    files: entry.files,
    installs: market?.official === true ? entry.installs : null,
    ...(entry.blocked ? { blocked: entry.blocked } : {}),
    entry,
  };
}

/** A connected site's type's card. Sites list no category, translations or pictures. */
export function siteCard(type: TypesSiteType, site: Pick<TypesSite, 'remote' | 'host'>): GalleryCard {
  return {
    key: `site:${site.remote}/${type.id}`,
    source: { kind: 'site', remote: site.remote, host: site.host },
    id: type.id,
    uid: type.uid,
    name: plainText(type.name, GALLERY_TEXT_LIMITS.name) || type.id,
    summary: plainText(type.description, GALLERY_TEXT_LIMITS.summary),
    description: plainBlock(type.description, GALLERY_TEXT_LIMITS.description),
    also: [],
    publisher: type.publisher.name ? plainText(type.publisher.name, GALLERY_TEXT_LIMITS.author) : null,
    category: 'other',
    tags: [],
    base: null,
    images: [],
    version: type.version,
    standing: type.standing,
    local: type.local ? { id: type.local.id, version: type.local.version, scope: type.local.scope, ...(type.local.installedFrom ? { installedFrom: type.local.installedFrom } : {}) } : null,
    capabilities: type.capabilities,
    network: type.network,
    inputs: [],
    templates: [],
    files: null,
    installs: null,
    site: type,
  };
}

/** A built-in type (by its scope or source, or by its id where the host sent neither). */
export const isBuiltin = (type: { id: string; scope?: string; source?: string }): boolean =>
  type.scope === 'builtin' || type.source === 'builtin' || (type.scope === undefined && type.source === undefined && BUILTIN_TYPE_IDS.includes(type.id));

/** A type of this computer's own (not built in), as a card of its own, in `lang`. */
export function localCard(type: TypeView, lang = 'en'): GalleryCard {
  const own = {
    name: plainText(type.title, GALLERY_TEXT_LIMITS.name) || type.id,
    title: plainText(type.gallery?.title, GALLERY_TEXT_LIMITS.title) || null,
    summary: plainText(type.summary ?? type.gallery?.summary, GALLERY_TEXT_LIMITS.summary) || null,
    description: plainBlock(type.description, GALLERY_TEXT_LIMITS.description),
    tags: words(type.gallery?.tags, GALLERY_TEXT_LIMITS.tag, GALLERY_TEXT_LIMITS.tags),
  };
  return {
    key: `local:${type.id}`,
    source: { kind: 'local' },
    id: type.id,
    uid: type.uid ?? null,
    ...wordsIn(i18nOf(type.i18n), lang, own),
    publisher: type.author?.name ? plainText(type.author.name, GALLERY_TEXT_LIMITS.author) : null,
    category: galleryCategoryOf(type.category ?? type.gallery?.category),
    base: type.base?.length ? type.base : null,
    images: [],
    version: type.version,
    standing: 'installed',
    local: { id: type.id, version: type.version, scope: type.scope, ...(type.installedFrom ? { installedFrom: type.installedFrom } : {}) },
    capabilities: type.capabilities ?? [],
    network: type.network ?? [],
    ...startFieldsOf(type),
    files: null,
    installs: null,
    ...(type.blocked ? { blocked: plainText(type.blocked, GALLERY_TEXT_LIMITS.note) } : {}),
    type,
  };
}

/**
 * Every card, in `lang`: each marketplace's entries (in the order the marketplaces are listed), each site's types,
 * then this computer's own types that none of them is (matched by uid, or by the id an entry or a site's type is
 * installed as). Built-in types are never cards. A type found twice (a project's shadowed copy) is one card.
 */
export function galleryCards(input: {
  markets: ReadonlyArray<{ view: Pick<MarketplaceView, 'official'>; entries: readonly GalleryEntry[] }>;
  sites: readonly TypesSite[];
  locals: readonly TypeView[];
  lang?: string;
}): GalleryCard[] {
  const lang = input.lang ?? 'en';
  const cards: GalleryCard[] = [];
  for (const market of input.markets) for (const entry of market.entries) cards.push(entryCard(entry, market.view, lang));
  for (const site of input.sites) for (const type of site.types) cards.push(siteCard(type, site));
  const same = cards.filter((c) => c.local && c.standing !== 'clash');
  const uids = new Set(same.map((c) => c.uid).filter(str));
  const ids = new Set(same.map((c) => c.local!.id));
  const seen = new Set<string>();
  for (const type of input.locals) {
    if (isBuiltin(type) || seen.has(type.id) || ids.has(type.id) || (type.uid && uids.has(type.uid))) continue;
    seen.add(type.id);
    cards.push(localCard(type, lang));
  }
  return cards;
}

// ---- what the view shows --------------------------------------------------------------------------------------------

/** A source tab: all, the installed ones, one marketplace (`market:<name>`), one connected site (`site:<remote>`). */
export type GalleryTab = 'all' | 'installed' | `market:${string}` | `site:${string}`;

/** On this computer: installed, an update waiting, published from here, or a type of its own. */
export const isInstalledCard = (card: Pick<GalleryCard, 'standing' | 'local'>): boolean =>
  card.local !== null && (card.standing === 'installed' || card.standing === 'update' || card.standing === 'published-here');

/** Whether a card is under a source tab. */
export function inTab(card: GalleryCard, tab: GalleryTab): boolean {
  if (tab === 'all') return true;
  if (tab === 'installed') return isInstalledCard(card);
  if (tab.startsWith('market:')) return card.source.kind === 'marketplace' && card.source.name === tab.slice('market:'.length);
  return card.source.kind === 'site' && card.source.remote === tab.slice('site:'.length);
}

/** Whether every word of `query` is in the card's name, line, description, tags, category, id, publisher or own words. */
export function matchesQuery(card: GalleryCard, query: string, categoryName: (id: string) => string = (id) => id): boolean {
  const asked = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (!asked.length) return true;
  const text = [card.name, card.summary, card.description, card.id, card.key, card.publisher ?? '', card.category, categoryName(card.category), ...card.tags, ...(card.base ?? []), ...card.also]
    .join('\n')
    .toLowerCase();
  return asked.every((word) => text.includes(word));
}

/** The cards a tab, a search and a category (`''`: any) leave. */
export function filterCards(cards: readonly GalleryCard[], o: { tab: GalleryTab; query: string; category: string; categoryName?: (id: string) => string }): GalleryCard[] {
  return cards.filter((card) => inTab(card, o.tab) && (!o.category || card.category === o.category) && matchesQuery(card, o.query, o.categoryName));
}

/**
 * One of Templates' source chips: the cards it shows (a {@link GalleryTab}), what it is, and how many cards that is.
 * `label` is a marketplace's title (else its name) or a site's name; '' for All, the official marketplace and
 * Installed, which the page names in its own words (the official one is **Official**, not its title).
 */
export interface SourceChip {
  id: GalleryTab;
  kind: 'all' | 'official' | 'installed' | 'market' | 'site';
  label: string;
  /** The cards it shows for the search, in every category: what clicking it shows (it starts at All categories). */
  count: number;
}

/**
 * The source chips, in their order: All, the official marketplace (when it is here), Installed, then each other
 * marketplace in the daemon's order and each connected site. Each counts its cards for `query`; the category does not
 * count, since a chip starts at All categories (each source has its own).
 */
export function sourceChips(
  cards: readonly GalleryCard[],
  o: {
    markets: ReadonlyArray<Pick<MarketplaceView, 'name' | 'title' | 'official'>>;
    sites: ReadonlyArray<Pick<TypesSite, 'remote'>>;
    query: string;
    categoryName?: (id: string) => string;
  },
): SourceChip[] {
  const count = (tab: GalleryTab): number => filterCards(cards, { tab, query: o.query, category: '', ...(o.categoryName ? { categoryName: o.categoryName } : {}) }).length;
  const official = o.markets.find((m) => m.official);
  const chips: SourceChip[] = [{ id: 'all', kind: 'all', label: '', count: count('all') }];
  if (official) chips.push({ id: `market:${official.name}`, kind: 'official', label: '', count: count(`market:${official.name}`) });
  chips.push({ id: 'installed', kind: 'installed', label: '', count: count('installed') });
  for (const m of o.markets) {
    if (m === official) continue;
    chips.push({ id: `market:${m.name}`, kind: 'market', label: plainText(m.title, GALLERY_TEXT_LIMITS.title) || m.name, count: count(`market:${m.name}`) });
  }
  for (const s of o.sites) chips.push({ id: `site:${s.remote}`, kind: 'site', label: plainText(s.remote, GALLERY_TEXT_LIMITS.title), count: count(`site:${s.remote}`) });
  return chips;
}

/** The categories some of `cards` are in, in the gallery's order (`other` last). */
export function categoriesOf(cards: readonly GalleryCard[]): string[] {
  const present = new Set(cards.map((c) => c.category));
  return GALLERY_CATEGORIES.map((c) => c.id).filter((id) => present.has(id));
}

/** A category's name in the page's language (Simplified Chinese for `zh*`, Korean for `ko*`, English otherwise). */
export function categoryName(id: string, lang: string): string {
  const known = GALLERY_CATEGORIES.find((c) => c.id === id);
  if (!known) return id;
  const asked = lang.toLowerCase();
  return asked.startsWith('zh') ? known.zh : /^ko\b/.test(asked) ? known.ko : known.en;
}

/**
 * What the card's button does here, by how it stands:
 * - `install`: not here yet;
 * - `update`: the type installed from this same source, updated in place (`types.update {id, sha256}`); `reinstall`:
 *   a newer version of the same type that came from elsewhere, installed from here under its id. The details say
 *   what either changes from the copy here;
 * - `install-as`: its id is another type's here: installed under another id;
 * - `none`: installed, or published from this computer.
 */
export function cardOffer(card: Pick<GalleryCard, 'standing' | 'local' | 'source' | 'id' | 'site' | 'blocked'>): 'install' | 'update' | 'reinstall' | 'install-as' | 'none' {
  if (card.blocked) return 'none';
  switch (card.standing) {
    case 'new':
      return 'install';
    case 'clash':
      return 'install-as';
    case 'update': {
      const from = card.local?.installedFrom;
      if (card.local?.scope !== 'installed' || !from) return 'reinstall';
      if (card.source.kind === 'marketplace') {
        const was = parseMarketplaceInstallSource(from);
        return was && was.marketplace === card.source.name && was.slug === card.id ? 'update' : 'reinstall';
      }
      if (card.source.kind === 'site') return card.site && from === card.site.page ? 'update' : 'reinstall';
      return 'update';
    }
    default:
      return 'none';
  }
}

/** What Uninstall does for a card: the type it takes (`types.uninstall {id}`), and whether it is a folder of the person's own. */
export interface Removal {
  id: string;
  /** Not an install but a folder in the person's own types folder (`types.uninstall {id, scope: 'user'}`): it goes to the trash. */
  folder: boolean;
}

/**
 * What Uninstall does for a card, or null when there is nothing to remove: not here, another type's id (a clash), or a
 * type that was not put here as a package and that no source lists (a project's, one made here). An installed type is
 * uninstalled by its id. A template of a marketplace that sits in the person's own types folder (`published-here`: put
 * there by hand) is removed from that folder, once asked, since the marketplace can install it again. A type a site
 * lists that the person published from here is theirs: nothing is removed.
 */
export function removalOf(card: Pick<GalleryCard, 'standing' | 'local' | 'source'>): Removal | null {
  const local = card.local;
  if (local === null || card.standing === 'clash') return null;
  if (local.scope === 'installed') return { id: local.id, folder: false };
  if (card.standing === 'published-here' && local.scope === 'user' && card.source.kind === 'marketplace') return { id: local.id, folder: true };
  return null;
}

/** What a card's `types.preview` is asked with: its entry, or a site's type's page; null for a type of this computer's. */
export function previewBody(card: Pick<GalleryCard, 'entry' | 'site'>, as?: string): { entry: string; as?: string } | { url: string; as?: string } | null {
  const named = as?.trim() ? { as: as.trim() } : {};
  if (card.entry) return { entry: card.entry.key, ...named };
  if (card.site) return { url: card.site.page, ...named };
  return null;
}

// ---- templates: the card, the home page's row, Use ------------------------------------------------------------------

/** What a template card says besides its name and its line ({@link templateCardView}). */
export interface TemplateCardView {
  /** An entry of the official marketplace: the only one marked Official. */
  official: boolean;
  /** The built-in types it is built on ("Based on …"); null for a type with a page of its own. */
  base: string[] | null;
  /**
   * Where a third party's comes from: its marketplace's title (else its name), or the connected site; null for the
   * official marketplace's and for a type of this computer's.
   */
  from: string | null;
  /**
   * How it stands here, when the card says so: installed, an update waiting, its id another type's here, published from
   * this computer, not offered by the app that carries Open Artifacts (`blocked`); null when it is not installed (the
   * card says nothing then).
   */
  state: 'blocked' | 'installed' | 'update' | 'clash' | 'published-here' | null;
}

/** A card's {@link TemplateCardView}; `marketTitle` names a marketplace by its title (as last read), when it has one. */
export function templateCardView(card: Pick<GalleryCard, 'source' | 'base' | 'standing' | 'local' | 'blocked'>, marketTitle?: (name: string) => string | null | undefined): TemplateCardView {
  const official = card.source.kind === 'marketplace' && card.source.official;
  const from =
    card.source.kind === 'marketplace'
      ? official
        ? null
        : plainText(marketTitle?.(card.source.name), GALLERY_TEXT_LIMITS.title) || card.source.name
      : card.source.kind === 'site'
        ? card.source.remote
        : null;
  const state = card.blocked
    ? 'blocked'
    : card.standing === 'update' || card.standing === 'clash' || card.standing === 'published-here' ? card.standing : isInstalledCard(card) ? 'installed' : null;
  return { official, base: card.base, from, state };
}

/**
 * What Use does with a card (its button, and the details' "Use this template"):
 * - `begin`: it is on this computer (installed, with an update waiting or not, or published from here): its start form,
 *   or the artifact at once (the store's `begin`);
 * - `install-start`: an entry of the official marketplace not installed yet: one dialog that installs it and starts;
 * - `confirm`: a third party's (another marketplace's entry, a connected site's type) not installed yet: what it would
 *   install, read from its files, for the person to confirm first;
 * - `details`: its id is another type's here: its details, where it installs under another id; or the app that carries
 *   Open Artifacts here does not offer it: its details, which say so.
 */
export type TemplateFlow = 'begin' | 'install-start' | 'confirm' | 'details';

/**
 * The card the Templates view opens for `at` (its address): the card of that key; for `local:<id>` (the home page's
 * shelf names an installed type so), the card that type is here, from whichever marketplace or site it came.
 */
export function cardAt<T extends Pick<GalleryCard, 'key' | 'local' | 'standing'>>(cards: readonly T[], at: string): T | undefined {
  const card = cards.find((c) => c.key === at);
  if (card || !at.startsWith('local:')) return card;
  const id = at.slice('local:'.length);
  return cards.find((c) => c.local?.id === id && c.standing !== 'clash');
}

/** {@link TemplateFlow} of a card. */
export function templateFlow(card: Pick<GalleryCard, 'standing' | 'local' | 'source' | 'entry' | 'site' | 'blocked'>): TemplateFlow {
  if (card.blocked || card.standing === 'clash') return 'details';
  if (isInstalledCard(card)) return 'begin';
  if (card.entry && card.source.kind === 'marketplace' && card.source.official) return 'install-start';
  if (card.entry || card.site) return 'confirm';
  return 'details';
}

/**
 * Whether clicking a card starts it, as Use does (its form, or a third party's confirmation). Else the click shows its
 * details: a page that cannot start one, an id that is another type's here, and an installed type with nothing to ask,
 * which Use would make an artifact of at once: that takes a button that says so.
 */
export function cardStarts(card: Pick<GalleryCard, 'standing' | 'local' | 'source' | 'entry' | 'site' | 'inputs' | 'templates' | 'blocked'>, tile: Pick<TypeTile, 'inputs' | 'templates'> | undefined, canCreate: boolean): boolean {
  if (!canCreate) return false;
  const flow = templateFlow(card);
  return flow === 'begin' ? needsStartForm(tile ?? card) : flow !== 'details';
}

/** How long the official marketplace's list stands before opening Templates reads it again. */
export const MARKET_STALE_MS = 24 * 60 * 60_000;
/** The same after a read that failed. */
export const MARKET_RETRY_MS = 60 * 60_000;

/** Whether opening Templates reads `view` again by itself: the official marketplace only, last read long enough ago. */
export function marketStale(view: MarketplaceView, now = Date.now()): boolean {
  if (!view.official || !view.readAt) return false;
  return now - Date.parse(view.readAt) >= (view.error ? MARKET_RETRY_MS : MARKET_STALE_MS);
}

/**
 * The cards of the home page's "Start from an official template": the official marketplace's entries as last read, in
 * its order (a read that failed since keeps them); null when the section is not shown: no official marketplace here, or
 * nothing listed.
 */
export function officialCards(
  markets: readonly MarketplaceView[] | null,
  read: { marketplace: MarketplaceView | null; entries: readonly GalleryEntry[] } | null,
  lang = 'en',
): GalleryCard[] | null {
  const official = markets?.find((m) => m.official);
  if (!official || !read) return null;
  const view = read.marketplace ?? official;
  if (view.name !== official.name || !view.official) return null;
  const cards = read.entries.filter((e) => e.marketplace === official.name).map((e) => entryCard(e, view, lang));
  return cards.length ? cards : null;
}

/**
 * The form a card starts with: its installed type's (`tile`, the library's, in all its words) when it has one, else
 * its entry's as its marketplace lists it, else what the card itself has (a site's type lists none).
 */
export function cardStartView(card: Pick<GalleryCard, 'id' | 'name' | 'summary' | 'description' | 'base' | 'inputs' | 'templates' | 'entry'>, tile: TypeTile | undefined, lang: string): StartFormView {
  if (tile) return startFormView(tile, lang);
  if (card.entry) return startFormView(entryTile(card.entry), lang);
  return startFormView(
    { id: card.id, title: card.name, description: card.description ?? '', ...(card.base ? { base: card.base } : {}), inputs: card.inputs, templates: card.templates, ...(card.summary ? { summary: card.summary } : {}) },
    lang,
  );
}

/** What a card's start form asks for, one chip each (the details' "You'll be asked"): its inputs' labels, in its order. */
export const askedOf = (view: StartFormView): Array<{ id: string; label: string; required: boolean }> =>
  view.fields.map((field) => ({ id: field.id, label: field.label, required: field.required === true }));

/** How many cards at least `min` px wide, `gap` px apart, one row `width` px wide holds: at least one. */
export function rowColumns(width: number, min = 240, gap = 20): number {
  if (!Number.isFinite(width) || width <= 0) return 1;
  return Math.max(1, Math.floor((width + gap) / (min + gap)));
}

/** A commit or digest, short: a full commit's first 7 characters, a long digest's first 12. */
export function shortAt(at: string): string {
  if (/^[0-9a-f]{40}$/i.test(at)) return at.slice(0, 7);
  return at.length > 12 ? at.slice(0, 12) : at;
}

/** What the confirmation before a third party's install says ({@link confirmFacts}): all of it from its files, read now. */
export interface ConfirmFacts {
  name: string;
  version: string;
  /**
   * Where it comes from: a marketplace (its title, else its name; its source; the commit it was read at, short), a
   * connected site (its origin and its publisher there), else the package's address.
   */
  from:
    | { kind: 'marketplace'; title: string; source: string; at: string; official: boolean }
    | { kind: 'site'; origin: string; publisher: string | null }
    | { kind: 'package'; source: string };
  /** Its license as its marketplace lists it; null without one. */
  license: string | null;
  /** The built-in types it is built on (its package's, else its card's); null for a type with a page of its own. */
  base: string[] | null;
  network: string[];
  capabilities: string[];
  /** How many files it has and their size, as fetched. */
  files: { count: number; bytes: number };
  /** The files are the ones its marketplace lists (true), it lists none (false); null for one from no marketplace. */
  verified: boolean | null;
  /** Its SKILL.md in full; null when it has none. */
  skill: string | null;
  /** Things worth knowing that do not stop the install. */
  warnings: string[];
}

/** {@link ConfirmFacts} of a `types.preview` answer, for `card` (its listed license) from a marketplace titled `marketTitle`. */
export function confirmFacts(preview: TypePackagePreview, card?: Pick<GalleryCard, 'entry' | 'base'>, marketTitle?: string | null): ConfirmFacts {
  const market = preview.marketplace;
  const from: ConfirmFacts['from'] = market
    ? { kind: 'marketplace', title: plainText(marketTitle, GALLERY_TEXT_LIMITS.title) || market.name, source: plainText(market.sourceText, 300), at: shortAt(plainText(market.at, 80)), official: market.official === true }
    : preview.site
      ? { kind: 'site', origin: plainText(preview.site.origin, 300), publisher: plainText(preview.site.publisher, GALLERY_TEXT_LIMITS.author) || null }
      : { kind: 'package', source: plainText(preview.source, 300) };
  const base = preview.template?.base.length ? preview.template.base : (card?.base ?? null);
  return {
    name: plainText(preview.name, GALLERY_TEXT_LIMITS.name) || preview.id,
    version: plainText(preview.version, 60),
    from,
    license: card?.entry?.license ?? null,
    base: base?.length ? base : null,
    network: words(preview.network, 200, 50),
    capabilities: words(preview.capabilities, 80, 50),
    files: { count: Number.isSafeInteger(preview.files) && preview.files > 0 ? preview.files : 0, bytes: Number.isSafeInteger(preview.bytes) && preview.bytes > 0 ? preview.bytes : 0 },
    verified: market ? market.verified === true : null,
    skill: preview.skill?.text ?? null,
    warnings: words(preview.warnings, GALLERY_TEXT_LIMITS.note, 10),
  };
}

// ---- the new tiles --------------------------------------------------------------------------------------------------

/**
 * When each type was last used to make an artifact, by tile id: the newest `createdAt` of the artifacts made with it
 * as a template (`template.slug`), or of it (a type with its own page).
 */
export function lastUsed(artifacts: readonly Pick<PageArtifact, 'type' | 'createdAt' | 'template'>[]): Map<string, number> {
  const out = new Map<string, number>();
  const note = (id: string, at: number) => {
    if (Number.isFinite(at) && at > (out.get(id) ?? -Infinity)) out.set(id, at);
  };
  for (const a of artifacts) {
    const at = Date.parse(a.createdAt);
    if (a.template?.slug) note(a.template.slug, at);
    note(a.type, at);
  }
  return out;
}

/** A card used before on this computer, and when (ms). */
export interface RecentTemplate {
  card: GalleryCard;
  id: string;
  used: number;
}

/** The installed cards an artifact was made with, the ones used last first, each installed type once, at most `max`. */
export function recentTemplates(cards: readonly GalleryCard[], artifacts: readonly Pick<PageArtifact, 'type' | 'createdAt' | 'template'>[], max: number): RecentTemplate[] {
  const used = lastUsed(artifacts);
  const out = new Map<string, RecentTemplate>();
  for (const card of cards) {
    const id = isInstalledCard(card) ? card.local!.id : '';
    const at = used.get(id);
    if (at !== undefined && !out.has(id)) out.set(id, { card, id, used: at });
  }
  return [...out.values()].sort((a, b) => b.used - a.used).slice(0, Math.max(0, max));
}

/**
 * The built-in types (as given: the new tiles, with the gallery), and the installed templates and the person's own
 * types, the ones used last first (then the rest in the order given), at most `room` of them (the home page's shelf
 * starts with them: {@link templateShelf}); `more` counts the ones left out.
 */
export function tileRow(tiles: readonly TypeTile[], artifacts: readonly Pick<PageArtifact, 'type' | 'createdAt' | 'template'>[], room: number): { builtin: TypeTile[]; own: TypeTile[]; more: number } {
  const builtin = tiles.filter((tile) => isBuiltin(tile));
  const used = lastUsed(artifacts);
  const own = tiles
    .filter((tile) => !isBuiltin(tile))
    .map((tile, at) => ({ tile, at, used: used.get(tile.id) ?? -Infinity }))
    .sort((a, b) => b.used - a.used || a.at - b.at)
    .map((x) => x.tile);
  const shown = own.slice(0, Math.max(0, room));
  return { builtin, own: shown, more: own.length - shown.length };
}

/** A tile's name in `lang` (a type's `i18n`), else its own title. */
export const tileTitle = (tile: Pick<TypeTile, 'title' | 'i18n'>, lang: string): string => plainText(i18nFor(tile.i18n, lang).name, GALLERY_TEXT_LIMITS.name) || tile.title;

/** A tile's one line in `lang`: its summary (the gallery's, else its own), else the start of its description. */
export function tileSummary(tile: Pick<TypeTile, 'summary' | 'gallery' | 'description' | 'i18n'>, lang: string): string {
  const w = i18nFor(tile.i18n, lang);
  const line = [w.gallery?.summary, w.summary, tile.gallery?.summary, tile.summary, w.description, tile.description].find((c) => typeof c === 'string' && c.trim());
  return plainText(line ?? '', GALLERY_TEXT_LIMITS.summary);
}

/** One template on the home page's shelf ({@link templateShelf}). */
export interface ShelfItem {
  /**
   * Unique on the shelf, and what the Templates view opens as its details: its official card's key, else
   * `local:<id>` (the view finds the card that type is, from whichever marketplace or site).
   */
  key: string;
  /** On this computer: an installed template, or a type of the person's own. Else an official one not installed yet. */
  installed: boolean;
  /** The installed type (its tile): what Use starts. Null for an official template not installed yet. */
  tile: TypeTile | null;
  /** Its card in the official marketplace, when it is one of its entries. */
  card: GalleryCard | null;
  name: string;
  /** Its one line. */
  summary: string;
  /** The built-in types it is built on; null for a type with a page of its own. */
  base: string[] | null;
  /** An entry of the official marketplace: marked Official. */
  official: boolean;
  /** How it stands here: installed, an update waiting, else null (not installed, or its id is another type's here). */
  state: 'installed' | 'update' | null;
}

/**
 * The home page's shelf of templates, in `lang`: first what is on this computer (the installed templates and the
 * person's own types, never a built-in one), the ones used last first ({@link tileRow}); then the official
 * marketplace's entries not installed here, in its order. An installed type that is an official entry is that entry's
 * card (its pictures, its Official mark, an update waiting) in the first part, never twice.
 */
export function templateShelf(
  tiles: readonly TypeTile[],
  artifacts: readonly Pick<PageArtifact, 'type' | 'createdAt' | 'template'>[],
  official: readonly GalleryCard[] | null,
  lang = 'en',
): { installed: ShelfItem[]; official: ShelfItem[] } {
  const cards = official ?? [];
  const used = new Set<string>();
  const installed = tileRow(tiles, artifacts, Infinity).own.map((tile): ShelfItem => {
    const card = cards.find((c) => c.local?.id === tile.id && isInstalledCard(c) && !used.has(c.key)) ?? null;
    if (card) used.add(card.key);
    return {
      key: card?.key ?? `local:${tile.id}`,
      installed: true,
      tile,
      card,
      name: card?.name || tileTitle(tile, lang),
      summary: card?.summary || tileSummary(tile, lang),
      base: tile.base?.length ? [...tile.base] : (card?.base ?? null),
      official: card !== null && card.source.kind === 'marketplace' && card.source.official,
      state: card?.standing === 'update' ? 'update' : 'installed',
    };
  });
  const rest = cards
    .filter((card) => !used.has(card.key))
    .map((card): ShelfItem => {
      const state = templateCardView(card).state;
      return {
        key: card.key,
        installed: false,
        tile: null,
        card,
        name: card.name,
        summary: card.summary,
        base: card.base,
        official: card.source.kind === 'marketplace' && card.source.official,
        state: state === 'installed' || state === 'update' ? state : null,
      };
    });
  return { installed, official: rest };
}
