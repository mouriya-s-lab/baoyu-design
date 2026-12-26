/**
 * Templates and marketplaces for an app with pages of its own (`Harness.templates`): browse, look at one, install it,
 * draw its start form, make an artifact from it, and answer the requests agents make for one.
 *
 * What is here is a contract: fields and functions are only ever added. It goes over the daemon's Library API, whose
 * routes are not one, so an app calls these and not the routes. Every call is the person's own act in the app: nothing
 * here belongs in a tool an agent can call. The checks (what the app offers, the package's checksums) are the daemon's.
 */

import {
  LIBRARY_ROUTES,
  OpenArtifactsError,
  START_FILE_LIMITS,
  initialStartForm,
  parseEntryKey,
  selectStartPrompt,
  startFormFiles,
  startFormProblems,
  startFormView,
  startPromptText,
  startPromptWords,
  startRequestOf,
  typeUrl,
  type DaemonState,
  type GalleryEntry,
  type InstallAnswer,
  type InstallAnswered,
  type InstallRequest,
  type MarketplaceAddPreview,
  type MarketplaceEntriesResponse,
  type MarketplaceSearchResponse,
  type MarketplaceView,
  type MarketplacesResponse,
  type OpenArtifactsErrorCode,
  type PromptLanguage,
  type StartFormFile,
  type StartFormSource,
  type StartFormState,
  type StartFormView,
  type TypePackagePreview,
  type TypeView,
  type TypesResponse,
} from '@openartifactsai/protocol';
import { api } from './daemon.ts';

/** A file the person added on a start form: `bytes` go into the artifact's `sources/` under `name`. */
export interface TemplateFile extends StartFormFile {
  bytes: Uint8Array;
}

/** A start form as an app draws it ({@link HarnessTemplates.form}). */
export interface TemplateForm {
  /** The installed type's id, or the entry's `<slug>@<marketplace>` while it is not installed. */
  template: string;
  installed: boolean;
  /** Its words, fields, start prompts and bases, in the language asked for. The publisher's words: show them as text. */
  view: StartFormView;
  /** The form as it opens: change it as the person fills it in (`selectStartPrompt`, `startFormProblems`). */
  state: StartFormState<TemplateFile>;
}

/** What {@link HarnessTemplates.create} makes. */
export interface TemplateCreate {
  /** An installed template's (or type's) id. */
  template: string;
  /** The form as the person filled it in. Left out: as it opens. */
  state?: Partial<StartFormState<TemplateFile>>;
  title?: string;
  /** Where its folder goes (absolute). Left out: in the home's own workspace. */
  folder?: string;
  /** The language of the words around what the person filled in (`en`, `zh-CN`). Default English. */
  language?: string;
}

/** An artifact {@link HarnessTemplates.create} made, which no session owns yet. */
export interface TemplateCreated {
  id: string;
  /** `open-artifacts://artifact/<id>`. */
  url: string;
  title: string;
  viewUrl: string;
  /** What to start an agent session with: the session takes the artifact over and is given the person's request. */
  prompt: string;
  /** The request itself, as the person filled it in. */
  request: string;
}

/** An installed template or type, as {@link HarnessTemplates.install} and {@link HarnessTemplates.update} leave it. */
export interface TemplateInstalled {
  id: string;
  name: string;
  version: string;
  /** It was there already, as it is. */
  unchanged?: boolean;
}

/** Templates and marketplaces, for the app's own pages (`Harness.templates`). Fields and functions are only ever added. */
export interface HarnessTemplates {
  /** The marketplaces of this home. `mayAdd: false`: the app does not let more be added. */
  marketplaces(): Promise<MarketplacesResponse>;
  /** What adding one would add, read now and kept nowhere. */
  previewMarketplace(source: string, options?: { as?: string }): Promise<MarketplaceAddPreview>;
  /** Adds one: `owner/repo[/path][#ref]`, an `https://` address or an absolute folder. */
  addMarketplace(source: string, options?: { as?: string }): Promise<MarketplaceView>;
  /** Reads one again, or all of them. Nothing reads them by itself but opening a list that was never read. */
  refreshMarketplaces(name?: string): Promise<void>;
  /** Removes one the person added. What was installed from it stays. */
  removeMarketplace(name: string): Promise<void>;
  /** What one marketplace has, as last read. An entry with `blocked` is one the app does not offer, and why. */
  entries(marketplace: string, options?: { refresh?: boolean }): Promise<GalleryEntry[]>;
  /** The entries of every marketplace that match, as last read; `unread`: the marketplaces not read yet. */
  search(query: string): Promise<{ entries: GalleryEntry[]; unread: string[] }>;
  /** One of an entry's pictures (`entry.preview[i]`, `entry.icon`), fetched and kept by the daemon. */
  picture(address: string): Promise<{ type: string; dataUrl: string }>;
  /** Fetches and checks an entry's package without installing it: what it is, what it may do, its files and checksum. */
  preview(entry: string): Promise<TypePackagePreview>;
  /**
   * Installs `<slug>@<marketplace>` without any page of ours. `sha256` (of a {@link preview}) makes it exactly the
   * package the person was shown; without it, the package read now. `as`: another id, when that one is taken.
   */
  install(entry: string, options?: { sha256?: string; as?: string }): Promise<TemplateInstalled>;
  /** What is installed or built in here, with `blocked` where the app does not offer it. */
  installed(): Promise<TypeView[]>;
  /** What an update of an installed one would change. */
  previewUpdate(id: string): Promise<TypePackagePreview>;
  /** Updates an installed one to what its marketplace has (`sha256`: exactly the previewed one). */
  update(id: string, options?: { sha256?: string }): Promise<TemplateInstalled>;
  /** Removes an installed one. Artifacts made with it stay and open. */
  uninstall(id: string): Promise<void>;
  /** The start form of an installed template (its id) or of an entry (`<slug>@<marketplace>`). `unsupported` for one the app does not offer. */
  form(template: string, options?: { language?: string }): Promise<TemplateForm>;
  /** Makes an artifact from an installed template and the filled-in form; `prompt` starts the agent session that works on it. */
  create(request: TemplateCreate): Promise<TemplateCreated>;
  /** Templates agents asked for that the person has not answered about. Always none without `host.onInstallRequest`. */
  requests(): Promise<InstallRequest[]>;
  /** The person's answer; the sessions that waited are told. A failed install leaves the request waiting. */
  answer(id: string, answer: InstallAnswer): Promise<InstallAnswered>;
}

/** What {@link harnessTemplates} needs of the connection. */
export interface TemplatesConnection {
  state(): Promise<DaemonState>;
  requests(): Promise<InstallRequest[]>;
  answer(id: string, answer: InstallAnswer): Promise<InstallAnswered>;
}

/** {@link HarnessTemplates} over a connection. */
export function harnessTemplates(connection: TemplatesConnection): HarnessTemplates {
  const R = LIBRARY_ROUTES;
  const call = async <T>(route: string, body?: unknown, query?: Record<string, string | undefined>): Promise<T> => checked<T>(await api(await connection.state(), route, body, query ? { query } : {}));
  const post = <T>(route: string, body: Record<string, unknown>): Promise<T> => call<T>(route, body);
  const entries = async (marketplace: string, refresh = false): Promise<GalleryEntry[]> => (await call<MarketplaceEntriesResponse>(R.marketplacesEntries, undefined, { name: marketplace, ...(refresh ? { refresh: '1' } : {}) })).entries;
  const installed = async (): Promise<TypeView[]> => (await call<TypesResponse>(R.types)).types.filter((type) => !type.shadowedBy);

  /** A form nobody could send is not given: the reason is, at once. */
  const offered = (blocked: string | undefined | null): void => {
    if (blocked) throw new OpenArtifactsError('unsupported', blocked);
  };
  /** What a form is drawn from: the installed type, or the marketplace's entry of it. */
  const sourceOf = async (template: string): Promise<{ source: StartFormSource; installed: boolean }> => {
    const types = await installed();
    const type = types.find((t) => t.id === template);
    if (type) {
      offered(type.blocked);
      return { source: { ...type, id: type.id }, installed: true };
    }
    const key = parseEntryKey(template);
    const entry = key && (await entries(key.marketplace)).find((e) => e.slug === key.slug);
    if (!entry) throw new OpenArtifactsError('not_found', `No template ${template}: neither installed here nor in a marketplace of this home.`);
    if (entry.local && (entry.standing === 'installed' || entry.standing === 'update')) {
      const same = types.find((t) => t.id === entry.local!.id);
      if (same) {
        offered(same.blocked);
        return { source: { ...same }, installed: true };
      }
    }
    offered(entry.blocked);
    return {
      source: {
        id: entry.key,
        title: entry.title ?? entry.name,
        description: entry.description,
        ...(entry.base ? { base: entry.base } : {}),
        inputs: entry.inputs,
        templates: entry.templates,
        ...(entry.summary ? { summary: entry.summary } : {}),
        ...(entry.i18n ? { i18n: entry.i18n } : {}),
      },
      installed: false,
    };
  };

  const installedFrom = (preview: TypePackagePreview): TemplateInstalled | null =>
    preview.replaces?.sha256 === preview.sha256 ? { id: preview.id, name: preview.name, version: preview.version, unchanged: true } : null;
  const put = async (route: string, body: Record<string, unknown>): Promise<TemplateInstalled> => {
    const done = await post<TemplateInstalled>(route, body);
    return { id: done.id, name: done.name, version: done.version };
  };

  return {
    marketplaces: () => call<MarketplacesResponse>(R.marketplaces),
    previewMarketplace: (source, options) => post<MarketplaceAddPreview>(R.marketplacesAdd, { source, ...(options?.as ? { as: options.as } : {}), preview: true }),
    addMarketplace: async (source, options) => (await post<{ marketplace: MarketplaceView }>(R.marketplacesAdd, { source, ...(options?.as ? { as: options.as } : {}) })).marketplace,
    async refreshMarketplaces(name) {
      await post(R.marketplacesUpdate, name ? { name } : {});
    },
    async removeMarketplace(name) {
      await post(R.marketplacesRemove, { name });
    },
    entries: (marketplace, options) => entries(marketplace, options?.refresh),
    async search(query) {
      const found = await call<MarketplaceSearchResponse>(R.marketplacesSearch, undefined, { q: query });
      return { entries: found.entries, unread: found.unread };
    },
    async picture(address) {
      // The daemon's own address for it, as an entry gives it; anything else is not a picture of an entry.
      const at = new URL(address, 'http://localhost/api/');
      if (!at.pathname.endsWith(`.${R.marketplacesImage}`) && !at.pathname.endsWith(`/${R.marketplacesImage}`)) throw new OpenArtifactsError('invalid_argument', 'picture takes an address from entry.preview or entry.icon.');
      const { type, dataUrl } = await call<{ type: string; dataUrl: string }>(R.marketplacesImage, undefined, { ...Object.fromEntries(at.searchParams), as: 'json' });
      return { type, dataUrl };
    },
    preview: (entry) => post<TypePackagePreview>(R.typesPreview, { entry }),
    async install(entry, options = {}) {
      const as = options.as ? { as: options.as } : {};
      if (options.sha256) return put(R.typesInstall, { sha256: options.sha256, ...as });
      const preview = await post<TypePackagePreview>(R.typesPreview, { entry, ...as });
      return installedFrom(preview) ?? put(R.typesInstall, { sha256: preview.sha256, ...as });
    },
    installed,
    previewUpdate: (id) => post<TypePackagePreview>(R.typesUpdate, { id }),
    async update(id, options = {}) {
      if (options.sha256) return put(R.typesUpdate, { id, sha256: options.sha256 });
      const preview = await post<TypePackagePreview>(R.typesUpdate, { id });
      return installedFrom(preview) ?? put(R.typesUpdate, { id, sha256: preview.sha256 });
    },
    async uninstall(id) {
      await post(R.typesUninstall, { id });
    },
    async form(template, options = {}) {
      const { source, installed: here } = await sourceOf(template);
      const view = startFormView(source, options.language ?? 'en');
      return { template: source.id, installed: here, view, state: initialStartForm<TemplateFile>(view) };
    },
    async create({ template, state: given, title, folder, language }) {
      const { source, installed: here } = await sourceOf(template);
      if (!here) throw new OpenArtifactsError('type_missing', `${template} is not installed.`, { fix: `Install it first: templates.install(${JSON.stringify(source.id)}).` });
      const view = startFormView(source, language ?? 'en');
      let state = initialStartForm<TemplateFile>(view);
      if (given?.prompt !== undefined) state = selectStartPrompt(view, state, given.prompt ?? '');
      state = { ...state, ...given, language: (given?.language ?? '') as PromptLanguage, values: { ...state.values, ...given?.values }, files: { ...given?.files } };
      const problems = Object.entries(startFormProblems(view, state));
      if (problems.length) {
        throw new OpenArtifactsError('invalid_argument', `The start form of ${source.id} is not filled in right: ${problems.map(([id, problem]) => `${id} (${problem.replace('start.', '')})`).join(', ')}.`, {
          current: { problems: Object.fromEntries(problems) },
          fix: `At most ${START_FILE_LIMITS.files} files of ${START_FILE_LIMITS.bytes / 1024 / 1024} MB each; startFormProblems(view, state) names what is missing.`,
        });
      }
      const request = startPromptText(startPromptWords(language), view, state, typeUrl(source.id));
      const { base, files, ...start } = startRequestOf(view, state, request);
      const made = await post<{ id: string; url: string; title: string; view_url: string; prompt?: string | null; files?: string[] }>(R.create, {
        type: source.id,
        ...(title ? { title } : {}),
        ...(folder ? { folder } : {}),
        ...(base ? { base } : {}),
        start: { ...start, ...(files?.length ? { files: files.map((file) => file.name) } : {}) },
      });
      const daemon = await connection.state();
      for (const [i, file] of startFormFiles(view, state).entries()) {
        const target = new URL(`/api/open-artifacts.${R.source}`, daemon.url);
        target.searchParams.set('id', made.id);
        target.searchParams.set('name', made.files?.[i] ?? file.name);
        const response = await fetch(target, { method: 'POST', headers: { Authorization: `Bearer ${daemon.token}`, 'Content-Type': 'application/octet-stream' }, body: new Blob([new Uint8Array(file.bytes)]) });
        checked(await response.json().catch(() => (response.ok ? {} : { code: 'error', message: `${file.name}: HTTP ${response.status}` })));
      }
      return { id: made.id, url: made.url, title: made.title, viewUrl: made.view_url, prompt: made.prompt ?? '', request };
    },
    requests: connection.requests,
    answer: connection.answer,
  };
}

/** The daemon's answer, or its error thrown: `{ code, message }` is how it says no. */
function checked<T>(answer: unknown): T {
  const body = answer as { code?: unknown; message?: unknown; fix?: unknown; current?: unknown } | null;
  if (body && typeof body === 'object' && typeof body.code === 'string' && typeof body.message === 'string') {
    throw new OpenArtifactsError(body.code as OpenArtifactsErrorCode, body.message, { ...(typeof body.fix === 'string' ? { fix: body.fix } : {}), ...(body.current !== undefined ? { current: body.current } : {}) });
  }
  return answer as T;
}
