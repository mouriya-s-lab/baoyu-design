/**
 * The library page the daemon serves as its home page, at `/` and at `/_open-artifacts/home/library/`:
 * `@openartifactsai/library-page` (the page the DSH plugin and Open Artifacts Desktop show) over the daemon's own Library
 * API, with its settings view on the daemon's settings routes and in the address (`#settings/<section>`). An agent app
 * that shows MCP Apps (Antigravity's sidebar and side pane) frames it in the `ShowArtifact` view.
 *
 * The page speaks the home page's host protocol with the app that frames it (`HomeToHost`, harness-kit's
 * `embedLibrary`): it says `home_hello`, takes `host_hello` from an origin a connected adapter declared (any while none
 * declared one), answers `home_ready`, lists only what the hello's `library` asks for, and then sends `open_artifact`
 * for the artifact a card opens, after `open_session` when one of the app's own sessions made it and the app opens
 * sessions. Unframed, or without a host that shows artifacts, it opens the artifact's Shell in its own place.
 *
 * Nothing here touches the DOM when imported, so the tests run it in Node.
 */
import type { ChangelogReader, PageApi, PageHost, PageUpdates, SettingsApi, SettingsCall, StartRequest, StartTo, UpdateState, UpdateWord } from '@openartifactsai/library-page';
import { handOverChoices, opensAppsHere } from '@openartifactsai/library-page/hand-over';
import {
  artifactList,
  deleteAnswer,
  FOLDER_ROUTES,
  folderList,
  folderRouteOf,
  importedView,
  isNewer,
  openAnswer,
  pageView,
  RouteError,
  SETTINGS_ROUTES,
  settingsRouteOf,
  startedCreateBody,
  startFileRoute,
  startFileUploads,
  thumbnailStamp,
  type ChangelogAnswer,
  type PageFolder,
  type SettingsRoute,
} from '@openartifactsai/library-page/library';
import {
  builtinStartOf,
  LIBRARY_ROUTES,
  REPLICA_ROUTES,
  adoptLegacyEnvelope,
  hostToShellOf,
  isShellMessage,
  shellPath,
  type ArtifactView,
  type FolderView,
  type HarnessesResponse,
  type HomeToHost,
  type HostCaps,
  type HostLibraryFilter,
  type ReplicaStatus,
  type ReplicaSyncResult,
  type RuntimeStatus,
  type SessionModelsResult,
  type StartSessionResult,
  type TypeView,
} from '@openartifactsai/protocol';
import { listenLibraryStream, type LibraryStreamOptions } from '../../lib/api.ts';
import type { MessageKey } from '../../lib/i18n.ts';
import { chosenLanguage } from '../../lib/language.ts';
import { syncFolderAddress, type FolderAddress, type FolderStore } from '../folder-address.ts';
import { forHost } from '../model.ts';
import type { StartNote } from '../start-note.ts';

/** A Library API route's address on the daemon's own origin. */
export const routeUrl = (name: string, query?: Record<string, string>): string =>
  `/api/open-artifacts.${name}${query ? `?${new URLSearchParams(query)}` : ''}`;

/**
 * One Library API call: its JSON answer, or a throw with the host's words and its error code (a `RouteError`), with
 * the error body's `preview` when it has one (`move_preview_required`, from a site's library or this computer's) and
 * its `reason` (`marketplaces.add`'s `no_index`, `no_source`).
 */
export async function libraryCall<T>(fetcher: typeof fetch, name: string, init?: { query?: Record<string, string>; body?: unknown }): Promise<T> {
  const response = await fetcher(routeUrl(name, init?.query), {
    cache: 'no-store',
    ...(init?.body !== undefined
      ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(init.body) }
      : {}),
  });
  const out = (await response.json().catch(() => ({}))) as T & { message?: unknown; code?: unknown };
  if (!response.ok) {
    const { preview, reason } = out as { preview?: unknown; reason?: unknown };
    throw new RouteError(typeof out.message === 'string' && out.message ? out.message : `HTTP ${response.status}`, typeof out.code === 'string' ? out.code : undefined, { preview, status: response.status, reason });
  }
  return out;
}

/**
 * The page's routes, over the daemon's Library API (same-origin writes need no token). `app`: the app that frames the
 * page now; the list is the artifacts its hello asks for, and its harness's sessions are the ones the page can open.
 * `stream`: where its events come from (the stream the daemon's pages share, by default; tests pass fakes).
 */
export function daemonApi(
  fetcher: typeof fetch = (...args) => fetch(...args),
  app: () => Pick<LibraryHostApp, 'harness' | 'library'> | null = () => null,
  stream: Pick<LibraryStreamOptions, 'shared' | 'EventSource'> = {},
): PageApi {
  const get = <T>(name: string, query?: Record<string, string>) => libraryCall<T>(fetcher, name, query ? { query } : undefined);
  const post = <T>(name: string, body: unknown) => libraryCall<T>(fetcher, name, { body });
  // No app, or one of no harness: no session is the page's to open.
  const harness = () => app()?.harness ?? '';
  const shape = (a: ArtifactView) => pageView(a, harness());
  const view = async (id: string) => shape(await get<ArtifactView>(LIBRARY_ROUTES.artifact, { id }));
  return {
    async list() {
      const [list, types] = await Promise.all([
        get<{ artifacts?: ArtifactView[] }>(LIBRARY_ROUTES.artifacts),
        get<{ types?: TypeView[] }>(LIBRARY_ROUTES.types),
      ]);
      return artifactList({ artifacts: forHost(list.artifacts ?? [], app()?.library) }, types, harness());
    },
    async open(id) {
      // The page shows it itself (its host, or its own place): the daemon's host.open would open it a second time.
      const opened = await post<{ view_url?: string }>(LIBRARY_ROUTES.open, { id, host: false });
      return openAnswer(opened, await view(id));
    },
    preview: async (id) => (await post<{ page_url?: string }>(LIBRARY_ROUTES.preview, { id })).page_url ?? null,
    update: async (id, patch) => shape(await post<ArtifactView>(LIBRARY_ROUTES.update, { id, ...patch })),
    remove: async (id) => deleteAnswer(await post<{ deleted?: string; folderKept?: string }>(LIBRARY_ROUTES.delete, { id }), id),
    restore: async (trash) => shape(await post<ArtifactView>(LIBRARY_ROUTES.restore, { id: trash })),
    duplicate: async (id) => shape(await post<ArtifactView>(LIBRARY_ROUTES.duplicate, { id })),
    designDefault: async (id, on) => void (await post(LIBRARY_ROUTES.designSystemsDefault, { id, level: 'you', on })),
    copies: {
      status: (id) => get<ReplicaStatus>(REPLICA_ROUTES.status, { id }),
      sync: (id) => post<ReplicaSyncResult>(REPLICA_ROUTES.sync, { id }),
      mode: (id, mode) => post<ReplicaStatus>(REPLICA_ROUTES.mode, { id, mode }),
    },
    // The daemon downloads the share, or the claude.ai artifact, into a new artifact where new ones go (`artifacts.import`
    // with a `url`); its `notes` say what the copy left out.
    importLink: async (link) => importedView(await post<ArtifactView & { notes?: unknown }>(LIBRARY_ROUTES.import, { url: link }), harness()),
    async saveThumbnail(id, version, jpeg) {
      const response = await fetcher(routeUrl(LIBRARY_ROUTES.thumbnail, { id, v: version }), {
        method: 'POST',
        headers: { 'content-type': 'image/jpeg' },
        body: jpeg as Uint8Array<ArrayBuffer>,
      });
      const out = (await response.json().catch(() => ({}))) as { thumbnail?: string };
      return response.ok ? (thumbnailStamp(out.thumbnail) ?? version) : null;
    },
    thumbnailUrl: (id, version, scheme) => routeUrl(LIBRARY_ROUTES.thumbnail, { id, v: version, ...(scheme ? { scheme } : {}) }),
    // A type's own icon (`type.icon`): a template's tile shows it.
    typeIconUrl: (id) => routeUrl('type.icon', { id }),
    // The library's folders (`folders*`): a refusal throws a RouteError with the daemon's code.
    folders: {
      list: async () => folderList(await get<{ folders?: FolderView[]; limits?: never }>(LIBRARY_ROUTES.folders)),
      create: async (name, parentId, options) => folderOf(await post<{ folder?: FolderView }>(LIBRARY_ROUTES.foldersCreate, { name, parentId, ...(options ?? {}) })),
      update: async (id, patch, etag) => folderOf(await post<{ folder?: FolderView }>(LIBRARY_ROUTES.foldersUpdate, { id, ...patch, ...(etag ? { etag } : {}) })),
      async remove(id, options) {
        await post(LIBRARY_ROUTES.foldersDelete, { id, ...(options?.etag ? { etag: options.etag } : {}), ...(options?.contents ? { contents: options.contents } : {}) });
      },
      async move(what, to, from, options) {
        await post(LIBRARY_ROUTES.foldersMove, {
          kind: what.kind,
          id: what.id,
          to,
          ...(from !== undefined ? { from } : {}),
          ...(options?.confirm !== undefined ? { confirm: options.confirm } : {}),
          ...(options?.publish !== undefined ? { publish: options.publish } : {}),
        });
      },
      // A folder's suggestions and sharing (`FOLDER_ROUTES`), each with the method the table gives it.
      call<T>(route: Parameters<NonNullable<NonNullable<PageApi['folders']>['call']>>[0], init?: SettingsCall): Promise<T> {
        if (!folderRouteOf(route)) return Promise.reject(new Error(`not a folder route: ${String(route)}`));
        return libraryCall<T>(fetcher, route, {
          ...(init?.query ? { query: init.query } : {}),
          ...(FOLDER_ROUTES[route] === 'POST' ? { body: init?.body ?? {} } : {}),
        });
      },
    },
    events(onEvent, onError) {
      // The stream the Shell pages of this daemon share (one connection for all its pages, of the browser's six).
      // Each event's data goes with it (a folder's share progress is read from it); one that is not JSON, and the
      // stream opening again after a break, go as nothing: the page reads its list again.
      return listenLibraryStream(
        (data) => {
          let event: unknown;
          try {
            event = data ? JSON.parse(data) : undefined;
          } catch {
            event = undefined;
          }
          onEvent(event);
        },
        { ...stream, onError },
      );
    },
  };
}

/** The folder a `folders.create` or `folders.update` answers, in the page's shape. */
function folderOf(answer: { folder?: FolderView }): PageFolder {
  const folder = folderList({ folders: answer.folder ? [answer.folder] : [] }).folders[0];
  if (!folder) throw new RouteError('The daemon answered no folder.');
  return folder;
}

/**
 * The settings view's routes, over the daemon's Library API on the page's own origin: each with the method the table
 * gives it (a POST always sends a JSON body), and nothing outside the table. `onRuntimeStatus` hears the status
 * `runtime.status` and `runtime.check` answer (`checked: true` for `runtime.check`), so the page's update offer stays
 * in step with Settings → About.
 */
export function daemonSettings(
  fetcher: typeof fetch = (...args) => fetch(...args),
  onRuntimeStatus?: (status: RuntimeStatus, checked: boolean) => void,
  reload: () => void = () => location.reload(),
): SettingsApi {
  return {
    // The daemon writes its `language` setting on the pages it serves: keep it there and load the page again.
    language: {
      current: chosenLanguage(),
      async choose(language) {
        await libraryCall(fetcher, LIBRARY_ROUTES.configSet, { body: { key: 'language', value: language } });
        reload();
      },
    },
    async call<T>(route: SettingsRoute, init?: SettingsCall): Promise<T> {
      // The type keeps the view to the table; this keeps a caller that got around it there too.
      if (!settingsRouteOf(route)) throw new Error(`not a settings route: ${String(route)}`);
      const answer = await libraryCall<T>(fetcher, route, {
        ...(init?.query ? { query: init.query } : {}),
        ...(SETTINGS_ROUTES[route] === 'POST' ? { body: init?.body ?? {} } : {}),
      });
      if ((route === 'runtime.status' || route === 'runtime.check' || route === 'runtime.policy') && answer && typeof answer === 'object') {
        onRuntimeStatus?.(answer as unknown as RuntimeStatus, route === 'runtime.check');
      }
      return answer;
    },
    // The gallery's pictures load from this daemon's own origin: the route itself is the `<img>`'s address.
    imageUrl: (route) => `/api/open-artifacts.${route}`,
  };
}

/** The page's release notes reader, over `GET /api/open-artifacts.runtime.changelog` (null when an older daemon has none). */
export function daemonChangelog(fetcher: typeof fetch = (...args) => fetch(...args)): ChangelogReader {
  return async (upcoming) => {
    try {
      const response = await fetcher(routeUrl(LIBRARY_ROUTES.runtimeChangelog, upcoming ? { upcoming: '1' } : undefined), { cache: 'no-store' });
      if (!response.ok) return null;
      const body = (await response.json()) as Partial<ChangelogAnswer>;
      return typeof body.version === 'string' && Array.isArray(body.releases)
        ? { version: body.version, releases: body.releases, upcoming: Array.isArray(body.upcoming) ? body.upcoming : [] }
        : null;
    } catch {
      return null;
    }
  };
}

/** The app that frames the page, once it said `host_hello`. */
export interface LibraryHostApp {
  origin: string;
  caps: HostCaps;
  /** The harness the app belongs to ('' when it named none): its sessions are the ones the page opens. */
  harness: string;
  /** Only these artifacts (null: all of them). */
  library: HostLibraryFilter | null;
  theme: 'light' | 'dark' | null;
}

/** What {@link libraryHost} needs from the browser; replaceable in tests. */
export interface LibraryHostEnv {
  fetcher?: typeof fetch;
  /** The app that frames the page now (null: none said hello). */
  app(): LibraryHostApp | null;
  /** Sends the app a message, to its origin. */
  toApp(message: HomeToHost, origin: string): void;
  /** Goes to an address in the page's own place (unframed, or the app does not show artifacts). */
  navigate(url: string): void;
  /** The library's tab is about to navigate to this artifact. */
  opening?(id: string, from?: string): void;
  /** Says a failure where the person sees it. */
  failed(message: string): void;
  /** Says something that went well there. */
  said?(message: string): void;
  /** Leaves how a start went (null: nothing to say) for the artifact's page, which takes this one's place. */
  leave?(id: string, note: StartNote | null): void;
  /** The words of how a start went, which the artifact's page uses too (lib/i18n.ts). */
  words?(key: MessageKey, params?: Record<string, string>): string;
  /** The system this browser runs on, as Node names it; null when it cannot be told. */
  platform?(): string | null;
  copy(text: string): Promise<void>;
  visible(): boolean;
  storage: Pick<Storage, 'getItem' | 'setItem'> | null;
  /** A new artifact's title: "Untitled <type>" in the page's language. */
  untitled(typeTitle: string): string;
  /** An artifact's type title, from the page's list ('' when it is not there). */
  typeOf(id: string): string;
  /** The page's own address without a hash (`<daemon>/`), for a folder's link (`#folder/<id>`); none: no Copy link. */
  home?: string;
}

/**
 * Shows an artifact: in the app that frames the page when it shows artifacts, else its Shell in the page's place.
 * `message`: what such an app puts into its conversation with it.
 */
function showArtifact(env: LibraryHostEnv, artifact: { id: string; title: string; type: string }, from?: string, share = false, message = ''): void {
  const app = env.app();
  if (app?.caps.artifacts) {
    env.toApp(
      { openArtifacts: 'open_artifact', url: `open-artifacts://artifact/${artifact.id}`, id: artifact.id, title: artifact.title, type: artifact.type, ...(message ? { message } : {}) },
      app.origin,
    );
  } else {
    if (!app) env.opening?.(artifact.id, from);
    // Keep the browser's own origin (which may be a forwarded port), and only the panel the card asked for.
    env.navigate(shellPath(artifact.id) + (share ? '?panel=share' : ''));
  }
}

/**
 * The page's {@link PageHost}. A type tile makes an artifact of that type here, as the home page's New does: one its
 * editor starts blank opens ready to edit, any other opens empty, where its page says how to hand it to an agent.
 */
export function libraryHost(env: LibraryHostEnv): PageHost {
  const fetcher = env.fetcher ?? ((...args: Parameters<typeof fetch>) => fetch(...args));
  return {
    canCreate: () => true,
    // Made on a folder's page, the artifact is filed in that folder as it is made.
    create(type, into, start, to) {
      if (!type) return;
      // From a type's start form: made with what was filled in, its files written into it, then shown.
      if (start) return createStarted(fetcher, env, type, into, start, to);
      const blank = builtinStartOf(type.id) === 'blank';
      void libraryCall<Partial<ArtifactView>>(fetcher, LIBRARY_ROUTES.create, {
        body: { type: type.id, title: env.untitled(type.title), ...(blank ? { blank: true } : {}), ...(into ? { folderId: into } : {}) },
      }).then(
        (made) => {
          if (typeof made.id === 'string') showArtifact(env, { id: made.id, title: made.title || type.title, type: made.typeTitle || type.title }, into ?? undefined);
        },
        (error: unknown) => env.failed(error instanceof Error ? error.message : String(error)),
      );
    },
    targets: {
      async choices() {
        const info = await libraryCall<Partial<HarnessesResponse>>(fetcher, LIBRARY_ROUTES.harnesses, {});
        const listed = { ...info, harnesses: info.harnesses ?? [], adapters: info.adapters ?? [], sessions: info.sessions ?? [] };
        return handOverChoices(listed, opensAppsHere(info.platform, env.platform?.() ?? null));
      },
      async models(adapter) {
        const listed = await libraryCall<Partial<SessionModelsResult>>(fetcher, LIBRARY_ROUTES.sessionModels, { query: { adapter } }).catch(() => ({}) as Partial<SessionModelsResult>);
        return { models: Array.isArray(listed.models) ? listed.models : [], ...(listed.default ? { default: listed.default } : {}) };
      },
      here: () => takesMessages(env),
    },
    away: () => false,
    pendingWindow: () => null,
    async show(answer, _pending, from) {
      const app = env.app();
      // One of the app's own sessions made it: the app shows that session first (the artifact then opens beside it).
      if (answer.sessionId && app?.caps.sessions) env.toApp({ openArtifacts: 'open_session', session: answer.sessionId, harness: app.harness }, app.origin);
      const id = /\/a\/([^/?#]+)/.exec(answer.url)?.[1];
      if (id) {
        const artifact = decodeURIComponent(id);
        const share = new URL(answer.url, 'http://localhost').searchParams.get('panel') === 'share';
        showArtifact(env, { id: artifact, title: answer.title, type: env.typeOf(artifact) }, from, share);
      } else env.navigate(answer.url);
      return { sessionGone: false };
    },
    copy: (text) => env.copy(text),
    visible: () => env.visible(),
    storage: env.storage,
    ...(env.home ? { folderLink: (id: string) => `${env.home}${hashOfFolder(id)}` } : {}),
  };
}

/** The app that frames the page shows artifacts beside a conversation, and puts what the person starts into it. */
function takesMessages(env: LibraryHostEnv): boolean {
  const caps = env.app()?.caps;
  return !!caps?.artifacts && !!caps.message;
}

/** What `artifacts.create` answers for a start: the artifact, its files' names, and the words that have an agent adopt it. */
type StartedArtifact = Partial<ArtifactView> & { files?: unknown; prompt?: unknown };

/**
 * Makes an artifact from a type's start form (`artifacts.create` with its start), writes the files the person added
 * into it (`artifacts.source`, under the names the create answered), hands it to the one picked (`to`), and shows it.
 * It fails only when no artifact was made. Anything later that did not work (a file, the hand-over) is said on the
 * artifact's page, where its request waits and can be handed to anyone: starting over would make a second one.
 *
 * `here` hands nothing over: the words that have an agent adopt the artifact go into the conversation beside the page,
 * with the artifact shown there, once its files are in it.
 */
async function createStarted(fetcher: typeof fetch, env: LibraryHostEnv, type: { id: string; title: string }, into: string | null | undefined, start: StartRequest, to?: StartTo): Promise<void> {
  const made = await libraryCall<StartedArtifact>(fetcher, LIBRARY_ROUTES.create, { body: startedCreateBody(type.id, env.untitled(type.title), into, start) });
  if (typeof made.id !== 'string') throw new Error('The library answered no artifact.');
  // Copied before the files are written: a browser takes a copy only shortly after the click.
  const copied = to?.kind === 'copy' ? await handStarted(fetcher, env, made, to) : null;
  const missing: string[] = [];
  for (const { file, name } of startFileUploads(start.files ?? [], made.files)) {
    const response = await fetcher(startFileRoute(made.id, name), { method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: file }).catch(() => null);
    if (!response?.ok) missing.push(`${file.name}${response ? `: ${((await response.json().catch(() => ({}))) as { message?: string }).message ?? `HTTP ${response.status}`}` : ''}`);
  }
  const here = to?.kind === 'here' && typeof made.prompt === 'string' ? made.prompt : '';
  const handed = copied ?? (to && to.kind !== 'copy' && to.kind !== 'here' ? await handStarted(fetcher, env, made, to) : null);
  const notes = [...(missing.length ? [{ message: `Not added to ${made.title || type.title}: ${missing.join('; ')}`, failed: true }] : []), ...(handed ? [handed] : [])];
  const note: StartNote | null = notes.length || here ? { message: notes.map((n) => n.message).join(' '), failed: notes.some((n) => n.failed), ...(here ? { here: true } : {}) } : null;
  // An app that shows the artifact itself leaves this page on screen, which says it; else the artifact's page does. The
  // view beside a conversation shows it in this page's place.
  if (env.leave && (here || !env.app()?.caps.artifacts)) env.leave(made.id, note);
  else if (note) (note.failed || !env.said ? env.failed : env.said)(note.message);
  showArtifact(env, { id: made.id, title: made.title || type.title, type: made.typeTitle || type.title }, into ?? undefined, false, here);
}

/**
 * Hands a started artifact to `to`, and answers what to say of it. No message goes with it: its request already waits
 * in it, and the daemon gives a new session (or an app it opens) the words that have it adopt the artifact.
 */
async function handStarted(fetcher: typeof fetch, env: LibraryHostEnv, made: StartedArtifact, to: Exclude<StartTo, { kind: 'here' }>): Promise<StartNote | null> {
  const say = (key: MessageKey, params: Record<string, string> = {}): string => env.words?.(key, params) ?? Object.values(params).join(': ');
  if (to.kind === 'copy') {
    const prompt = typeof made.prompt === 'string' ? made.prompt : '';
    const done = !!prompt && (await env.copy(prompt).then(
      () => true,
      () => false,
    ));
    return { message: say(done ? 'promptCopied' : 'startNotCopied'), failed: !done };
  }
  try {
    if (to.kind === 'session') {
      await libraryCall(fetcher, LIBRARY_ROUTES.assign, { body: { id: made.id, session: to.key } });
      return { message: say('assigned', { session: to.label }), failed: false };
    }
    const on = to.kind === 'app' && to.model ? { model: to.model, ...(to.effort ? { effort: to.effort } : {}) } : {};
    const out = await libraryCall<Partial<StartSessionResult>>(fetcher, LIBRARY_ROUTES.start, { body: { id: made.id, adapter: to.adapter, ...on } });
    return { message: say(out.opened ? 'openedApp' : out.session ? 'startedSession' : 'startedSessionAdopts', { app: to.label }), failed: false };
  } catch (error) {
    const key: MessageKey = to.kind === 'session' ? 'couldNotAssign' : to.kind === 'link' ? 'couldNotOpenApp' : 'couldNotStart';
    return { message: say(key, { app: to.label, error: error instanceof Error ? error.message : String(error) }), failed: true };
  }
}

/** Takes a `host_hello` from the frame's parent: the app, or null when the message is none. */
export function appOf(received: unknown, origin: string): LibraryHostApp | null {
  // A host on an older harness-kit says `openArtifact` only.
  const message = adoptLegacyEnvelope(received);
  if (!isShellMessage(message) || message.openArtifacts !== 'host_hello') return null;
  const hello = hostToShellOf(message);
  if (!hello || hello.openArtifacts !== 'host_hello') return null;
  return { origin, caps: hello.caps, harness: hello.harness ?? '', library: hello.library ?? null, theme: hello.theme?.scheme ?? null };
}

/** The daemon's runtime update, as the shared page's update panel and version dialog draw it. */
export interface RuntimeUpdateView {
  status: RuntimeStatus | null;
  phase: UpdateState['phase'];
  to: string;
  pending: boolean;
  error: string;
  dismissed: string;
  checking?: boolean;
  restarting?: boolean;
  savingPolicy?: boolean;
  closedPending?: string;
}

const NO_STATE: UpdateState = { updates: [], phase: 'idle', to: '', restart: false, failure: null, dismissed: '' };
const RUNTIME_CHECK_INTERVAL_MS = 24 * 60 * 60_000;

/**
 * Whether opening the library page should ask the daemon to check npm now: policy allows it, and either `force` is set
 * (first entry into the page) or the last check is missing or older than a day.
 */
export function runtimeCheckDue(status: RuntimeStatus, now = Date.now(), options?: { force?: boolean }): boolean {
  const policy = status.policy.update;
  if (policy === 'off' || policy === 'bundled') return false;
  if (options?.force) return true;
  if (!status.check) return true;
  const at = Date.parse(status.check.at);
  return !Number.isFinite(at) || now - at >= RUNTIME_CHECK_INTERVAL_MS || at > now;
}

/** What stays dismissed after reading `status`: an explicit `runtime.check` or a different version unfolds the offer. */
export function dismissedAfterStatus(dismissed: string, status: RuntimeStatus, checked: boolean): string {
  const available = status.check?.available ?? '';
  if (!available) return dismissed;
  if (checked || available !== dismissed) return '';
  return dismissed;
}

/** The panel's state for a runtime update view (an offer only while checks are the daemon's to make). */
export function updateStateOf(view: RuntimeUpdateView): UpdateState {
  const { status } = view;
  const available = status?.check?.available ?? '';
  const running = status?.running ?? '';
  const policy = status?.policy;
  const policyMode = policy?.update;
  const pendingVersion = status?.pending && (!running || isNewer(status.pending, running)) ? status.pending : null;
  const offered = !pendingVersion && !!available && policyMode !== 'off' && policyMode !== 'bundled' && (!running || isNewer(available, running));
  const pendingDone = view.phase === 'idle' && !!pendingVersion && pendingVersion !== (view.closedPending ?? '');
  const policyEditable = Boolean(policy && policy.source !== 'machine' && !(policy.source === 'adapter' && policy.update === 'bundled'));
  const base = {
    checking: Boolean(view.checking),
    checkedAt: status?.check?.at ?? null,
    checkError: status?.check?.error ?? null,
    pending: pendingVersion,
    restarting: Boolean(view.restarting),
    policy: policy ? { mode: policy.update, source: policy.source, editable: policyEditable, saving: Boolean(view.savingPolicy) } : null,
    canCheck: Boolean(status && policyMode !== 'off' && policyMode !== 'bundled'),
  };
  if (pendingDone) {
    return {
      ...base,
      updates: [],
      phase: 'done',
      to: pendingVersion!,
      restart: true,
      failure: null,
      dismissed: view.dismissed,
    };
  }
  return {
    ...base,
    updates: offered ? [{ name: 'Open Artifacts', version: running, latest: available }] : [],
    phase: view.phase,
    to: view.to,
    restart: view.pending || Boolean(pendingVersion),
    failure: view.phase === 'failed' ? { plugin: 'Open Artifacts', message: view.error, left: 'kept' } : null,
    dismissed: view.dismissed,
  };
}

/** The update panel's words, from the home page's. */
const UPDATE_KEYS: Record<UpdateWord, string> = {
  available: 'updateAvailable',
  current: 'updateCurrent',
  update: 'updateNow',
  'update.one': 'updateNow',
  later: 'updateLater',
  busy: 'updateBusy',
  done: 'updateDone',
  'done.session': 'updateDoneCurrent',
  'done.restart': 'updateDonePending',
  failed: 'updateFailed',
  'failed.kept': 'updateFailedKept',
  'failed.unknown': 'updateFailedKept',
  retry: 'updateRetry',
  close: 'updateClose',
  show: 'updateShow',
  restart: 'versionRestartNow',
};

/** The runtime update as {@link PageUpdates}: the store and actions are the home page's (RuntimeUpdate.tsx). */
export function runtimeUpdates(options: {
  get(): RuntimeUpdateView;
  subscribe(listener: () => void): () => void;
  start(): void;
  later(): void;
  close(): void;
  reopen(): void;
  check?(): void | Promise<void>;
  setPolicy?(mode: 'auto' | 'prompt' | 'bundled'): void | Promise<void>;
  restart?(): void | Promise<void>;
  words(key: string, params?: Record<string, string>): string;
}): PageUpdates {
  let last: RuntimeUpdateView | null = null;
  let state = NO_STATE;
  return {
    getSnapshot() {
      const view = options.get();
      if (view !== last) {
        last = view;
        const next = updateStateOf(view);
        state = JSON.stringify(next) === JSON.stringify(state) ? state : next;
      }
      return state;
    },
    subscribe: options.subscribe,
    start: options.start,
    later: options.later,
    close: options.close,
    reopen: options.reopen,
    ...(options.check ? { check: options.check } : {}),
    ...(options.setPolicy ? { setPolicy: options.setPolicy } : {}),
    ...(options.restart ? { restart: options.restart } : {}),
    t: (key, params) => options.words(UPDATE_KEYS[key], params),
  };
}

/**
 * The settings section an address's hash names: `#settings/<id>` that section, `#settings` the first one (`''`), and
 * `#models` (where the Shell's AI models panel links, on a cloud host the home page's Models tab) Settings → Models;
 * null for any other hash: the library.
 */
export function settingsOfHash(hash: string): string | null {
  const name = hash.replace(/^#/, '');
  if (name === 'models') return 'models';
  if (name === 'settings' || name === 'settings/') return '';
  if (!name.startsWith('settings/')) return null;
  try {
    return decodeURIComponent(name.slice('settings/'.length));
  } catch {
    return '';
  }
}

/** The hash for a settings section (`''`: the first one); none for the library. */
export const hashOfSettings = (section: string | null): string =>
  section === null ? '' : section ? `#settings/${section.split('/').map(encodeURIComponent).join('/')}` : '#settings';

/**
 * The gallery (the Templates view) an address's hash names: `#templates` the view (`''`), `#templates/<card>` with
 * that card's details open (`<slug>@<marketplace>`, what a link to an entry names); `#gallery` and `#gallery/<card>`,
 * its first name, the same. Null for any other hash.
 */
export function galleryOfHash(hash: string): string | null {
  const name = hash.replace(/^#/, '');
  const prefix = ['templates', 'gallery'].find((p) => name === p || name.startsWith(`${p}/`));
  if (prefix === undefined) return null;
  const card = name.slice(prefix.length + 1);
  try {
    return decodeURIComponent(card);
  } catch {
    return '';
  }
}

/** Whether the page's address asks for the Templates view alone (`?view=templates`, `embedLibrary`'s `view`). */
export const templatesOnly = (search: string): boolean => new URLSearchParams(search).get('view') === 'templates';

/** The hash for the gallery (`''`: no card open), always `#templates`; none for the library. */
export const hashOfGallery = (card: string | null): string => (card === null ? '' : card ? `#templates/${encodeURIComponent(card)}` : '#templates');

/** A hash of the page's own views (the settings, the gallery), not the library's. */
const isViewHash = (hash: string): boolean => settingsOfHash(hash) !== null || galleryOfHash(hash) !== null;

/** The page's address as {@link syncSettingsHash} reads and writes it (the browser's: {@link browserAddress}). */
export interface SettingsAddress {
  /** The hash now, `#…` or `''`. */
  hash(): string;
  /** Whether this history entry is one the page added to show the settings (Back returns to the library). */
  pushed(): boolean;
  /** Adds a history entry at `hash`, marked as the page's own. */
  push(hash: string): void;
  /** Changes this entry's hash (`''`: none), keeping its mark. */
  replace(hash: string): void;
  back(): void;
  /** Calls `changed` when the address moves without the page (Back, Forward, a typed or linked hash); returns a stop. */
  listen(changed: () => void): () => void;
}

/** The views of the page's store {@link syncSettingsHash} keeps in step. */
interface ViewState {
  settings: string | null;
  /** The gallery (a store that has one): `''`, or the card whose details are open; null when not on screen. */
  gallery?: string | null;
}

/** The part of the page's store {@link syncSettingsHash} keeps in step (`@openartifactsai/library-page`'s). */
export interface SettingsStore {
  getState(): ViewState & { openSettings(section?: string): void; closeSettings(): void; openGallery?(card?: string): void; closeGallery?(): void };
  subscribe(listener: (state: ViewState, previous: ViewState) => void): () => void;
}

/** The hash the store's views want: the settings', the gallery's, or null for the library. */
const hashOfView = (state: ViewState): string | null =>
  state.settings !== null ? hashOfSettings(state.settings) : state.gallery !== undefined && state.gallery !== null ? hashOfGallery(state.gallery) : null;

/**
 * Keeps the settings view and the gallery and the address in step, both ways: `#settings/<id>` (and `#models`) opens
 * that section, `#templates` the gallery and `#templates/<card>` that card's details (`#gallery…` too, written as
 * `#templates…`); the view's section (or the open card)
 * shows in the hash, and opening either from the library adds a history entry, so the browser's Back returns to the
 * library. Moving between them stays in that entry. Closing them goes back over that entry (or, on an address that
 * opened them, drops the hash). Works at any path: only the hash changes. Returns a stop.
 */
export function syncSettingsHash(store: SettingsStore, address: SettingsAddress): () => void {
  // Gone back over the view's entry: the address is the browser's to change until it says so.
  let goingBack = false;
  const toAddress = () => {
    if (goingBack) return;
    const next = hashOfView(store.getState());
    const hash = address.hash() === '#' ? '' : address.hash();
    const shown = isViewHash(hash);
    if (next === null) {
      if (!shown) return;
      if (address.pushed()) {
        goingBack = true;
        address.back();
      } else address.replace('');
      return;
    }
    if (next === hash) return;
    if (!shown) address.push(next);
    else address.replace(next);
  };
  const fromAddress = () => {
    const hash = address.hash();
    const asked = settingsOfHash(hash);
    const card = galleryOfHash(hash);
    const state = store.getState();
    if (asked !== null) {
      if (asked !== state.settings) state.openSettings(asked || undefined);
    } else if (card !== null && state.openGallery) {
      if (card !== state.gallery) state.openGallery(card || undefined);
    } else {
      if (state.settings !== null) state.closeSettings();
      if (state.gallery !== undefined && state.gallery !== null) state.closeGallery?.();
    }
  };
  const unsubscribe = store.subscribe((state, previous) => {
    if (state.settings !== previous.settings || state.gallery !== previous.gallery) toAddress();
  });
  const unlisten = address.listen(() => {
    if (goingBack) {
      // Back where the settings were opened: the store says what is on screen now (the person may have opened them again).
      goingBack = false;
      toAddress();
    } else fromAddress();
  });
  fromAddress();
  return () => {
    unsubscribe();
    unlisten();
  };
}

/** The history state that marks an entry the page added for the settings. */
const PUSHED = 'openArtifactsSettings';

/** The browser's address as {@link SettingsAddress}: the hash of `location`, entries in `history`. */
export function browserAddress(win: Pick<Window, 'location' | 'history' | 'addEventListener' | 'removeEventListener'>): SettingsAddress {
  const at = (hash: string) => `${win.location.pathname}${win.location.search}${hash}`;
  return {
    hash: () => win.location.hash,
    pushed: () => (win.history.state as Record<string, unknown> | null)?.[PUSHED] === true,
    push: (hash) => win.history.pushState({ [PUSHED]: true }, '', at(hash)),
    replace: (hash) => win.history.replaceState(win.history.state, '', at(hash)),
    back: () => win.history.back(),
    listen: (changed) => {
      // A hash change by a link or a typed address fires both; a second call finds nothing to do.
      win.addEventListener('popstate', changed);
      win.addEventListener('hashchange', changed);
      return () => {
        win.removeEventListener('popstate', changed);
        win.removeEventListener('hashchange', changed);
      };
    },
  };
}

/** The folder an address's hash names (`#folder/<id>`); null for any other hash: the top level of the library. */
export function folderOfHash(hash: string): string | null {
  const name = hash.replace(/^#/, '');
  if (!name.startsWith('folder/')) return null;
  try {
    return decodeURIComponent(name.slice('folder/'.length)) || null;
  } catch {
    return null;
  }
}

/** The hash for a folder's page; none for the top level. */
export const hashOfFolder = (id: string | null): string => (id === null ? '' : `#folder/${encodeURIComponent(id)}`);

export type { FolderStore };

/** The daemon's page's address as a {@link FolderAddress}: `#folder/<id>`; the settings' and the gallery's hashes are not the library's. */
export function hashFolderAddress(address: SettingsAddress): FolderAddress {
  return {
    read: () => {
      const hash = address.hash() === '#' ? '' : address.hash();
      return isViewHash(hash) ? undefined : folderOfHash(hash);
    },
    push: (folder) => address.push(hashOfFolder(folder)),
    replace: (folder) => address.replace(hashOfFolder(folder)),
    listen: (changed) => address.listen(changed),
  };
}

/**
 * Keeps the folder on screen and the hash in step, both ways ({@link syncFolderAddress}): `#folder/<id>` opens that
 * folder's page, and opening a folder (or going back to the top level) adds a history entry, so the browser's Back
 * returns to where the person was. A folder that is gone gives way to its parent in the same entry. The settings'
 * hashes are {@link syncSettingsHash}'s: left alone here. Returns a stop.
 */
export function syncFolderHash(store: FolderStore, address: SettingsAddress): () => void {
  return syncFolderAddress(store, hashFolderAddress(address));
}
