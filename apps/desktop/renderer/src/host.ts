import { RouteError, type PageApi, type PageHost, type SettingsApi, type SettingsCall, type StartRequest } from '@openartifactsai/library-page';
import { errorInfo } from '../../src/errors.ts';
import type { DesktopStart } from '../../src/contracts.ts';
import type { Reply } from '../../src/types.ts';
import type { Translate } from './words.ts';
// The home page's `PageApi` and `PageHost` over the preload's bridge (`window.desktop`). The page never reaches the
// daemon itself: every call goes to the main process, which answers it with the daemon's token. Opening an artifact
// opens its tab; making one goes through the main process too, which opens its tab once it is made.
import { BUILTIN_START } from '@openartifactsai/protocol';

const bridge = () => window.desktop;

/**
 * A bridge answer's value, or a throw with its words and its code (the daemon's, which the page reads), what a move
 * would change when the daemon said (`preview`, with `move_preview_required`), and which thing was not there (`reason`).
 */
async function unwrap<T>(answer: Promise<Reply<T>>): Promise<T> {
  const out = await answer;
  if (out?.ok === true) return out.value;
  throw new RouteError(out?.error || 'no answer', out?.code, out ? { preview: out.preview, reason: out.reason } : undefined);
}

/** What the page's store reads as a preview "address": only the artifact's id; the page itself stays in the main process. */
const PREVIEW = 'oa-preview:';

/** The app's words for a type's name (`typeName`), for the types the shared page has no word of its own for. */
let typeWords: ((id: string, title: string) => string) | null = null;
export const setTypeWords = (words: (id: string, title: string) => string) => {
  typeWords = words;
};

export const pageApi: PageApi = {
  async list() {
    const value = await unwrap(bridge().library.list());
    // A type the page has no word for (the Page type) is shown with the app's word for it, not the daemon's title.
    if (!typeWords || !Array.isArray(value?.types)) return value;
    return { ...value, types: value.types.map((type) => ({ ...type, title: typeWords!(type.id, type.title) })) };
  },
  async open(id) {
    const opened = await bridge().open(id);
    if (!opened?.ok) throw new Error(opened?.error || 'could not open it');
    // Shown already (its tab): nothing for the host to show, no session of this app's.
    return { url: '', sessionId: '', title: '' };
  },
  preview: async (id) => `${PREVIEW}${id}`,
  update: (id, patch) => unwrap(bridge().library.update(id, patch)),
  remove: (id) => unwrap(bridge().library.remove(id)),
  restore: (trash) => unwrap(bridge().library.restore(trash)),
  duplicate: (id) => unwrap(bridge().library.duplicate(id)),
  importLink: (link) => unwrap(bridge().library.importLink(link)),
  designDefault: async (id, on) => void (await unwrap(bridge().library.designDefault(id, on))),
  copies: {
    status: (id) => unwrap(bridge().library.copies.status(id)),
    sync: (id) => unwrap(bridge().library.copies.sync(id)),
    mode: (id, mode) => unwrap(bridge().library.copies.mode(id, mode)),
  },
  saveThumbnail: (id, version, jpeg) => unwrap(bridge().library.saveThumbnail(id, version, new Uint8Array(jpeg))),
  thumbnailUrl: (id, version) => `oa-thumbnail://artifact/${encodeURIComponent(id)}?fit=1&v=${encodeURIComponent(version ?? '')}`,
  // A type's own icon (a template's tile), through the same scheme (`thumbnails.ts`).
  typeIconUrl: (id) => `oa-thumbnail://type/${encodeURIComponent(id)}`,
  events(onEvent, onError) {
    // Every change reloads the list and the folders (`folders/changed` too): the sidebar's pinned folders follow. A
    // folder's send moving on (`folders/progress`) and a copy that stands otherwise with its site (`artifacts/sync`) go
    // with their data, which the page reads instead.
    return bridge().library.onEvent((event) => (event?.type === 'disconnected' ? onError() : onEvent(event)));
  },
  // The library's folders, through the main process too; a refusal is thrown with the daemon's code (`unwrap`).
  folders: {
    list: () => unwrap(bridge().library.folders.list()),
    create: (name, parentId, options) => unwrap(bridge().library.folders.create(name, parentId, options)),
    update: (id, patch, etag) => unwrap(bridge().library.folders.update(id, patch, etag)),
    async remove(id, options) {
      await unwrap(bridge().library.folders.remove(id, options));
    },
    async move(what, to, from, options) {
      await unwrap(bridge().library.folders.move(what, to, from, options));
    },
    // A folder's suggestions and sharing: the main process takes only `FOLDER_ROUTES`.
    call<T>(route: string, init?: SettingsCall) {
      return unwrap(bridge().library.folders.call(route, init)) as Promise<T>;
    },
  },
};

/**
 * The settings view's way to the daemon's settings routes: through the main process too, which takes only the
 * view's own routes (not the runtime's update, which this app runs itself) and calls them with the daemon's token. A
 * refusal or a failure is thrown with the daemon's words.
 */
export const settingsApi: SettingsApi = {
  call<T>(route: string, init?: SettingsCall) {
    return unwrap(bridge().library.settings(route, init)) as Promise<T>;
  },
};

/** The home page's two groups of type tiles, as the new-artifact dialog has them. */
export const tileGroups = (t: Translate) => [
  { id: 'blank', title: t('group.blank'), types: BUILTIN_START.blank },
  // Every other type (one a person made too) is made empty, for an agent: the last group takes them.
  { id: 'agent', title: t('group.agent'), types: BUILTIN_START.agent },
];

/**
 * Makes an artifact of `type` (blank or empty, as the main process decides) and opens its tab; filed in the library
 * folder `into` when given (the folder the home page shows).
 */
export const createArtifact = (type: string, title = '', into: string | null = null, start?: DesktopStart) => unwrap(bridge().library.create(type, title, into, start));

/** A start form's request as the bridge takes it: each file's bytes read here, the page's `File`s staying here. */
async function desktopStart(start: StartRequest): Promise<DesktopStart> {
  const files = await Promise.all((start.files ?? []).map(async (file) => ({ name: file.name, bytes: new Uint8Array(await file.arrayBuffer()) })));
  return {
    ...(start.base ? { base: start.base } : {}),
    ...(start.prompt ? { prompt: start.prompt } : {}),
    values: { ...(start.values ?? {}) },
    ...(files.length ? { files } : {}),
  };
}

/**
 * The page's host. `openDialog(into)`: the new-artifact dialog, for the folder the page shows (null: the top level);
 * `failed(message)`: says a create did not work; `visible()`: thumbnails may be taken now. It has no `folderLink`: no
 * address of this app opens a folder for anyone else.
 */
export function pageHost({ openDialog, failed, visible }: { openDialog(into: string | null): void; failed(message: string): void; visible(): boolean }): PageHost {
  let storage: Storage | null = null;
  try {
    storage = window.localStorage;
  } catch {
    // Storage refused: the layout choice lasts the run.
  }
  return {
    canCreate: () => true,
    // Made on a folder's page, the artifact is filed in that folder (`into`) as it is made.
    create(type, into = null, start) {
      if (type === undefined) return openDialog(into);
      // From its start form: made with the form's request, its files written into it (`failed`: those that were not).
      (start ? desktopStart(start).then((asked) => createArtifact(type.id, '', into, asked)) : createArtifact(type.id, '', into))
        .then((made) => {
          if (made.failed?.length) failed(`Not added to ${made.title || type.title}: ${made.failed.join('; ')}`);
        })
        .catch((error: unknown) => failed(errorInfo(error).message));
    },
    away: () => false,
    pendingWindow: () => null,
    show: async () => ({ sessionGone: false }),
    copy: async (text) => {
      await unwrap(bridge().library.copy(text));
    },
    capture: (url, type) => {
      if (!url.startsWith(PREVIEW)) return Promise.reject(new Error('not a preview'));
      return unwrap(bridge().library.capture(url.slice(PREVIEW.length), type));
    },
    visible: () => visible() && document.visibilityState === 'visible',
    storage,
  };
}
