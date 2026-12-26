/**
 * The page's state: the library list, what the person filters by, what is selected (an open menu or dialog), the
 * notice at the foot of the page, and the live updates that keep the list current. One store per mounted plugin
 * (`createPageStore`), handed to the components through {@link StoreProvider}.
 *
 * Everything that needs the app (opening a session, starting one, the clipboard, taking a thumbnail) comes in as
 * {@link PageHost}, so the store runs, and is tested, without a host.
 */
import { createContext, createElement, useContext, type ReactNode } from 'react';
import { useStore as useZustand } from 'zustand';
import { createStore, type StoreApi } from 'zustand/vanilla';
import {
  FOLDER_DESCRIPTION_MAX,
  FOLDER_LIMITS,
  folderDescription,
  folderName,
  type FolderFollow,
  type FolderLimits,
  type FolderMovePreview,
  type FolderShareProgress,
  type FolderShareStatus,
  type ReplicaMode,
  type ReplicaStatus,
  type SessionModelsResult,
  type StartValues,
  type StatisticsView,
} from '@openartifactsai/protocol';
import type { HandOverChoices } from './hand-over.ts';
import { lastStartForm, readLastStarts, saveLastStart, type LastStart } from './last-start.ts';
import type { StartChoice, StartTo } from './start-target.ts';
import { artifactActs, folderActs } from './access.ts';
import type { PageApi, PendingWindow } from './api.ts';
import { copyEventOf, each, isLocalCopy, linkOf, syncEnded, type CopyEnd } from './copies.ts';
import { NO_FILTERS, projectName, siteLabel, type Filters } from './filters.ts';
import { newerProgress } from './folder-sharing.ts';
import { createFailure, deleteFailure, folderHolds, folderIndex, folderLabel, moveFailure, NAME_PROBLEMS, placeOf, refusalOf, refusalWords, renameFailure, type MoveSubject } from './folders.ts';
import type { Translate } from './i18n.ts';
import { importFailure, sharedLinkIn } from './import-link.ts';
import { templateFlow, type GalleryCard } from './gallery/logic.ts';
import { carryStartForm, needsStartForm, sameStartForm, startFormProblems, startFormView, startRequestOf, type StartFormState, type StartFormView } from './start-form.ts';
import { errorCode, type ImportedArtifact, type OpenAnswer, type PageArtifact, type PageFolder, type TypeTile } from './library/routes.ts';
import { sendMove } from './move.ts';

/** Where the list stands. */
export type LoadStatus = 'loading' | 'ready' | 'error';
/** Cards or rows. */
export type Layout = 'grid' | 'list';

/** A notice at the foot of the page: a link copied, a delete with its undo, or what went wrong. */
export interface Toast {
  id: number;
  message: string;
  kind: 'info' | 'error';
  /** The trash entry Undo puts back. */
  undo?: string;
  /** A finished import left the library on screen. Open and Retry act on the existing copy. */
  imported?: PageArtifact;
  retryMove?: () => Promise<void>;
  /** The copy Duplicate just made, which Open opens. */
  copy?: PageArtifact;
}

/** The dialog open over the page, for one artifact. */
export interface DialogState {
  kind: 'rename' | 'delete';
  id: string;
}

/**
 * The dialog that imports an artifact from its link: the link as typed, why the last try failed, and once a copy that
 * left something out is made, the copy and what it left out.
 */
export interface ImportDialogState {
  link: string;
  /** The page's words for the last failure, while the dialog stayed open; '' before any. */
  error: string;
  /**
   * The copy made, while the dialog says what it left out (the daemon's sentences) before the person opens it: on the
   * daemon's own page opening goes to the copy's page, where no notice would be seen. Left out until then.
   */
  done?: { artifact: PageArtifact; notes: readonly string[] };
}

/**
 * A folder dialog open over the page: a new folder (in `parentId`, named `name` to start with; with `then`, what to
 * move into it once made), a rename, a delete (`full`: it holds something, so what it holds moves up a level), or
 * Move to for an artifact or a folder.
 */
export type FolderDialogState =
  | { kind: 'new'; parentId: string | null; name?: string; then?: MoveSubject }
  | { kind: 'rename'; id: string }
  | { kind: 'delete'; id: string; full?: boolean }
  | { kind: 'move'; what: MoveSubject }
  /** This computer's library: the folder's sharing, one card per site. */
  | { kind: 'share'; id: string }
  /** This computer's library: the folder's description. */
  | { kind: 'describe'; id: string };

/** A folder's share progress event (`folders/progress`), read with care: null for any other event. */
export function folderProgressOf(event: unknown): { id: string; site: string; progress: FolderShareProgress } | null {
  if (!event || typeof event !== 'object') return null;
  const e = event as { type?: unknown; id?: unknown; site?: unknown; progress?: unknown };
  if (e.type !== 'folders/progress' || typeof e.id !== 'string' || typeof e.site !== 'string' || !e.progress || typeof e.progress !== 'object') return null;
  const p = e.progress as Partial<FolderShareProgress>;
  if (typeof p.phase !== 'string') return null;
  return {
    id: e.id,
    site: e.site,
    progress: {
      phase: p.phase,
      artifacts_done: typeof p.artifacts_done === 'number' ? p.artifacts_done : 0,
      artifacts_total: typeof p.artifacts_total === 'number' ? p.artifacts_total : 0,
      current: typeof p.current === 'string' ? p.current : null,
      error: typeof p.error === 'string' ? p.error : null,
      code: typeof p.code === 'string' ? p.code : null,
      failures: Array.isArray(p.failures) ? p.failures : [],
      at: typeof p.at === 'string' ? p.at : new Date().toISOString(),
    },
  };
}

/**
 * A move that waits for the person to agree to who it lets in or shuts out (a site's library answered
 * `move_preview_required`): what moves, where to, where from, its name, the preview, and whether the preview changed
 * while they decided (`stale`, the library answered `move_preview_stale`). `busy` while the confirmed move is sent.
 */
export interface MoveConfirmState {
  what: MoveSubject;
  to: string | null;
  from: string | null;
  title: string;
  preview: FolderMovePreview;
  stale: boolean;
  busy: boolean;
  /** The move was quiet (its place is on screen): so is the confirmed one. */
  quiet: boolean;
  /** An import that already created its copy, waiting to file it before opening it. */
  imported?: ImportedCopy;
}

interface ImportedCopy {
  artifact: PageArtifact;
  notes: readonly string[];
  source: 'link' | 'zip';
  /** The folder at the start of the import. */
  folder: PageFolder | null;
  retry?: boolean;
}

/** What the store holds. */
export interface PageState {
  status: LoadStatus;
  artifacts: PageArtifact[];
  /** The types a new session can make one of. */
  types: TypeTile[];
  /** The type whose start form is open (`begin`), or null. */
  starting: TypeTile | null;
  /**
   * What the start form opens with, when something was filled in already (a template's form before its install, whose
   * installed type asks otherwise: the values that still apply); null: the form's own defaults.
   */
  startFill: StartFormState | null;
  /**
   * The template card the start form came from (its Use, or its install), for its picture and marks in a narrow page;
   * null for a tile's form.
   */
  startCard: GalleryCard | null;
  /** Who the start form is to hand the artifact to, picked before it opened (in the template's form before its install); null: not yet. */
  startChoice: StartChoice | null;
  /** What each template was started with last, by its id: who took it, and the choices made (last-start.ts). */
  lastStarts: ReadonlyMap<string, LastStart>;
  /** Who a start form can hand the artifact to ({@link PageHost.targets}), and where the choice is kept; null: this host only makes it. */
  startTargets: StartTargets | null;
  /**
   * A template's Use under way, while its dialog is open ({@link PageActions.startTemplate}): `start`, the dialog that
   * installs an official template and starts it; `confirm`, what a third party's would install, to confirm first.
   */
  templateUse: TemplateUse | null;
  /**
   * Counts the installs the template dialogs made, and the changes of the types and of the templates' install counts the
   * library told of (`types/changed`): the gallery and the home page's row read their cards again.
   */
  templateChanges: number;
  /**
   * The anonymous statistics as last read (statistics.tsx): null before that, and where there are none to read (an
   * older daemon, a site's page).
   */
  statistics: StatisticsView | null;
  /** Their one-time notice is on the home page, until the person answers it or the page is loaded again. */
  statisticsNotice: boolean;
  error: string;
  /** The artifact being opened. */
  opening: string | null;
  toast: Toast | null;
  filters: Filters;
  query: string;
  layout: Layout;
  /** The artifact whose actions menu is open. */
  menuFor: string | null;
  dialog: DialogState | null;
  /** The import-from-a-link dialog, while it is open. */
  importDialog: ImportDialogState | null;
  /** A copy from a link is being made, or an imported artifact is being filed. */
  importing: boolean;
  /** The library's events are coming in. */
  live: boolean;
  /** Counts the host's asks to put the keyboard in the search box ({@link PageActions.focusSearch}); 0 before any. */
  searchFocus: number;
  /**
   * The settings section on screen, by id; null: the library. `''` until the page names the first section (an
   * {@link PageActions.openSettings} without one).
   */
  settings: string | null;
  /**
   * The gallery on screen (the page's Gallery tab, in place of the library, as the settings are): `''` the gallery,
   * a card's key (`<slug>@<marketplace>`) the gallery with that card's details open; null: not on screen. The settings
   * and the gallery are never both on screen.
   */
  gallery: string | null;
  /** A link asked to install the entry whose details open: the details open as for any card, and nothing installs until the person clicks Install there. */
  galleryInstall: boolean;
  /** Counts the library's events, 0 before any: the settings sections read their routes again when it moves. */
  changes: number;
  /** The library's folders (none without the host's `PageApi.folders`, or while they could not be read). */
  folders: PageFolder[];
  limits: FolderLimits;
  /** The folders have been read at least once. */
  foldersRead: boolean;
  /** The folder on screen, by id; null: the library's top level. */
  folder: string | null;
  /** The folder dialog, while one is open. */
  folderDialog: FolderDialogState | null;
  /** What a move just did, for a screen reader (`role=status`); '' when there is nothing to say. */
  said: string;
  /** The host has a link to a folder ({@link PageHost.folderLink}): its menu offers Copy link. */
  folderLinks: boolean;
  /** The host shares folders ({@link PageHost.shareFolder}): a folder that can be shared offers Share. */
  folderShare: boolean;
  /** The move waiting for the person to agree to what it changes, while its dialog is open. */
  moveConfirm: MoveConfirmState | null;
  /**
   * This computer's library: the folder routes of a folder's suggestions and sharing are there (the host's
   * `FolderApi.call`). A site's library has none of them.
   */
  localFolders: boolean;
  /** Where each folder's sends stand, by folder and site: from the daemon's answers and its `folders/progress` events. */
  shareProgress: Record<string, Record<string, FolderShareProgress>>;
  /** Sends asked from the page and under way, by `<folder id> <site>`. */
  sending: Record<string, true>;
  /**
   * Where the copies of published artifacts stand, by artifact ({@link PageApi.copies}): each local copy's, read once
   * and then kept by the daemon's events, and a live one's once its menu asked ({@link PageActions.readCopy}).
   */
  copies: Record<string, ReplicaStatus>;
  /** What the person asked of them here is under way: a sync of some, or another way of working, by artifact. */
  copyBusy: Record<string, true>;
}

/** What the store does. */
export interface PageActions {
  reload(): Promise<void>;
  setFilters(patch: Partial<Filters>): void;
  clearFilters(): void;
  setQuery(query: string): void;
  /** Shows the search box and puts the keyboard in it: for a host's own search entry (the page draws it at once). */
  focusSearch(): void;
  setLayout(layout: Layout): void;
  setMenuFor(id: string | null): void;
  openDialog(dialog: DialogState): void;
  closeDialog(): void;
  showToast(message: string, kind?: Toast['kind'], undo?: string): void;
  dismissToast(): void;
  /** Opens an artifact's page in its session's Browser; `panel` opens one of the Shell's panels on it (`share`). */
  open(artifact: PageArtifact, panel?: 'share'): Promise<void>;
  /** Opens an artifact at the Shell's share panel. */
  share(artifact: PageArtifact): Promise<void>;
  /**
   * A new session: empty, or one to make an artifact of a type (the host's {@link PageHost.create}); `start`: what the
   * type's start form was filled in with ({@link StartRequest}).
   */
  create(typeId?: string, start?: StartRequest): void;
  /**
   * Makes the artifact from a filled-in start form and hands it to whom the person picked (`to`,
   * {@link PageHost.targets}). Answers the words of what went wrong, for the form to show, and '' once it is made: what
   * became of the hand-over is then the host's to say. A host without `targets` makes it as {@link create} does.
   */
  start(typeId: string, start: StartRequest, to?: StartTo): Promise<string>;
  /**
   * What a type's tile or gallery card does: a type that asks for something at its start ({@link needsStartForm})
   * opens its start form (`starting`), with `fill` when something was filled in already; any other makes the artifact
   * at once ({@link create}).
   */
  begin(typeId: string, fill?: StartFormState): void;
  /** Closes the start form without making anything. */
  endStart(): void;
  /**
   * A template card's Use ({@link templateFlow}): one on this computer starts ({@link begin}); an official one not
   * installed opens the dialog that installs it and starts; a third party's not installed opens what it would install,
   * to confirm first; one whose id is another type's here opens its details. `marketTitle`: its marketplace's title.
   */
  startTemplate(card: GalleryCard, o?: { marketTitle?: string | null }): void;
  /** Use again: an installed card's form with the choices it was started with last, and nothing written in. Otherwise as {@link startTemplate}. */
  startAgain(card: GalleryCard): void;
  /** Remembers what `id`'s form was sent with, for {@link startAgain}. */
  rememberStart(id: string, last: LastStart): void;
  /** Closes the template's dialog. */
  endTemplate(): void;
  /**
   * After a template's install: the library is read again until it lists the type, then it starts. `filled`: what its
   * form was filled in with before the install, and the prompt it showed (`request`); when the installed type's form
   * asks the same, the artifact is made with exactly that at once, else its own form opens with the values that still
   * apply, handed to the same one (`choice`). Without it, as {@link begin}. `card`: the template's card, which its form
   * shows ({@link PageState.startCard}). Answers as {@link start}.
   */
  startInstalled(id: string, filled?: { view: StartFormView; state: StartFormState; request: string; to?: StartTo; choice?: StartChoice }, card?: GalleryCard): Promise<string>;
  /** A template dialog installed something: the cards read how they stand again. */
  templatesChanged(): void;
  /** The anonymous statistics were read, or changed: the notice opens when the person was not told yet. */
  setStatistics(view: StatisticsView | null): void;
  closeStatisticsNotice(): void;
  pin(artifact: PageArtifact, pinned: boolean): Promise<void>;
  /** Reads where a published artifact's copy stands, unless the page knows. */
  readCopy(artifact: PageArtifact): Promise<void>;
  /** Syncs these local copies with their sites now, and says how it ended. */
  syncCopies(artifacts: readonly PageArtifact[]): Promise<void>;
  /** Works on a published artifact here (`local`) or on its site (`live`) from now on. */
  workOn(artifact: PageArtifact, mode: ReplicaMode): Promise<void>;
  /** Makes a design system the person's own default, or (`on: false`) stops it being theirs ({@link PageApi.designDefault}). */
  setDesignDefault(artifact: PageArtifact, on: boolean): Promise<void>;
  rename(artifact: PageArtifact, title: string): Promise<void>;
  copyLink(artifact: PageArtifact): Promise<void>;
  /** Copies an artifact ({@link PageApi.duplicate}): the list then shows the copy, and a notice offers to open it. */
  duplicate(artifact: PageArtifact): Promise<void>;
  remove(artifact: PageArtifact): Promise<void>;
  undo(trash: string): Promise<void>;
  /** Follow the library's events; the returned function stops. */
  watchEvents(): () => void;
  /** Take the thumbnails the list lacks while the page is on screen; the returned function stops. */
  watchThumbnails(): () => void;
  /** Shows the settings view at a section (by id); without one, at the first. */
  openSettings(section?: string): void;
  /** Back to the library. */
  closeSettings(): void;
  /**
   * Shows the gallery; with `entry` (a card's key) that card's details, and with `install` noted as asked by a link
   * (installing is still the person's click there). The settings give way.
   */
  openGallery(entry?: string, o?: { install?: boolean }): void;
  /** Back to the library. */
  closeGallery(): void;
  /**
   * Opens the import-from-a-link dialog: with the link being copied while a copy runs, else with `link` (a link pasted
   * or dropped on the page), else empty. Needs the host's `PageApi.importLink`.
   */
  openImport(link?: string): void;
  setImportLink(link: string): void;
  /** Closes the dialog; a copy under way goes on, and says how it went in a notice. */
  closeImport(): void;
  /** Makes a copy, files it, and opens it unless the dialog was closed or it has notes to show first. */
  importLink(): Promise<void>;
  /** The site uploaded a zip. File the new artifact in the folder where the upload started, then open it. */
  finishUpload(artifact: PageArtifact, folder: PageFolder | null): Promise<void>;
  /** Opens the copy the dialog says is made (its `done`) as a card opens it, and closes the dialog. */
  openImported(): Promise<void>;
  /** Shows a folder's page (null: the top level). A search and the menus go. */
  openFolder(id: string | null): void;
  openFolderDialog(dialog: FolderDialogState): void;
  closeFolderDialog(): void;
  /**
   * Makes a folder in `parentId`, and with `then` moves that into it. Answers the words of what went wrong (for the
   * dialog to show), or null when it is made: the list then shows it (the search and the filters go) and a notice says so.
   */
  createFolder(name: string, parentId: string | null, then?: MoveSubject): Promise<string | null>;
  /** Renames a folder; answers what went wrong, or null (a name that does not change is done). */
  renameFolder(folder: PageFolder, name: string): Promise<string | null>;
  pinFolder(folder: PageFolder, pinned: boolean): Promise<void>;
  /**
   * Deletes a folder; what it holds moves to its parent. A folder that took something in meanwhile asks again (the
   * dialog's `full`). The folder on screen, when it was this one, gives way to its parent.
   */
  removeFolder(folder: PageFolder): Promise<void>;
  /**
   * Moves an artifact or a folder to a folder, or to the top level: the page shows it there at once, and back where it
   * was when the daemon refuses, with a notice saying why. A place it cannot go says why and moves nothing; where it
   * is already, nothing. Done: `quiet` (the place is on screen) says so to a screen reader only, else in a notice too.
   */
  move(what: MoveSubject, to: string | null, options?: { quiet?: boolean }): Promise<boolean>;
  /**
   * Sends the move waiting in {@link PageState.moveConfirm} again with the preview's digest. Done: the dialog closes.
   * The preview changed meanwhile: the dialog stays with the new one, saying so. Refused otherwise: the dialog closes
   * and a notice says why. `publish` (this computer's library): what joins a shared folder goes up now.
   */
  confirmMove(publish?: boolean): Promise<void>;
  /** Puts the waiting move away: nothing moves. */
  cancelMove(): Promise<void>;
  /** Takes a folder's share status (a sharing route's answer): the folder as it is now, and where its sends stand. */
  takeShareStatus(status: FolderShareStatus): void;
  /** Sets a folder's description ('' clears it); answers what went wrong, or null when it is saved. */
  describeFolder(folder: PageFolder, text: string): Promise<string | null>;
  /** Makes an artifact directly in the folder its home page, or (null) leaves it without one. */
  setFolderHome(folder: PageFolder, artifact: PageArtifact | null): Promise<void>;
  /** What the folder does with its source's new artifacts. */
  setFolderFollow(folder: PageFolder, follow: FolderFollow): Promise<void>;
  /** The design system new designs and decks in the folder start from, or (null) none of its own. */
  setFolderDesignSystem(folder: PageFolder, system: PageArtifact | null): Promise<void>;
  /** Leaves an artifact out of a folder's share on a site, or (`exclude: false`) puts it back, from the next send. */
  setExcluded(folder: PageFolder, site: string, artifact: PageArtifact, exclude: boolean): Promise<void>;
  /** Sends what waits of a folder's share on a site (`folders.share` with `update`). */
  sendFolder(folder: PageFolder, site: string): Promise<void>;
  /** Copies a link (a folder's shared link) and says so. */
  copyUrl(url: string): Promise<void>;
  /**
   * Copies a template's prompt (gallery/template-prompt.ts) and says what to do with it; `installed: false` (a template
   * not on this computer yet) says to install it first. Answers whether it was copied.
   */
  copyPrompt(prompt: string, installed?: boolean): Promise<boolean>;
  /** Makes a folder of one project (its source), filing the project's artifacts in no folder there, and opens it. */
  folderFromProject(project: string): Promise<void>;
  copyFolderLink(folder: PageFolder): Promise<void>;
  /** Opens the host's share dialog for a folder ({@link PageHost.shareFolder}). */
  shareFolder(folder: PageFolder): void;
}

/** The store's whole shape. */
export type PageStore = PageState & PageActions;

/**
 * A template's start form, filled in (`components/StartDialog.tsx`): the base to make it as, the start prompt picked
 * (a `templates[].id`), the values of its inputs, the files the person added, and the prompt the form showed (`request`,
 * start-prompt.ts), which is the artifact's first request word for word. The host makes the artifact with them
 * (`artifacts.create`'s `base` and `start`); a host that cannot ignores what it cannot pass on.
 */
export interface StartRequest {
  base?: string;
  prompt?: string;
  values?: StartValues;
  files?: File[];
  request?: string;
}

/** Who a start form can hand the new artifact to, as it asks the host. */
export interface StartTargets {
  /** The open sessions and the apps there are now. */
  choices(): Promise<HandOverChoices>;
  /** The models a new session of an app runs on, for one that lists them (`apps[].models`), by its `adapter`. */
  models(adapter: string): Promise<SessionModelsResult>;
  /**
   * The page is shown in a conversation that takes the work itself (a side panel whose host says so): the form asks for
   * no one, and `create` gets `{kind: 'here'}`. Asked as the form draws: the host may say so after the page loaded.
   */
  here?(): boolean;
  /** Where the one picked last is kept between visits. */
  storage: PageHost['storage'];
}

/** A template's Use under way ({@link PageState.templateUse}): the card, the dialog, and its marketplace's title. */
export interface TemplateUse {
  card: GalleryCard;
  step: 'start' | 'confirm';
  marketTitle: string | null;
}

/** What the store needs from the app. */
export interface PageHost {
  /** The app can start a session from here. */
  canCreate(): boolean;
  /**
   * Starts a session: empty, or one to make an artifact of `type`. `into`: the library folder the page shows, where
   * the new artifact belongs (a host that makes the artifact itself files it there; one that cannot, ignores it).
   * From a start form (`start`), a host that says no failure of its own answers a promise, whose failure the page says.
   */
  create(type?: { id: string; title: string }, into?: string | null, start?: StartRequest, to?: StartTo): void | Promise<void>;
  /**
   * Who a start form can hand the new artifact to. With it, the form asks, and `create` with a `start` takes the answer
   * (`to`), hands the artifact over once it is made and filled, and says how that went: its promise fails only when no
   * artifact was made. Without it, the form only makes the artifact.
   */
  targets?: Omit<StartTargets, 'storage'>;
  /** A folder's link, for its Copy link; none (or null) where the host has none. */
  folderLink?(id: string): string | null;
  /**
   * Shows the host's own dialog that shares a folder (a site's library). With it, a folder the person may share (its
   * `can` has `share`) or one already shared offers Share in its menu and on its page; without it, neither shows.
   */
  shareFolder?(folder: PageFolder): void;
  /** The app is open on another device. */
  away(): boolean;
  /** A window opened now, for an address that comes later. */
  pendingWindow(): PendingWindow | null;
  /** Shows the artifact. `from` names the folder being browsed, including when a search finds a work inside a subfolder. */
  show(answer: OpenAnswer, pending: PendingWindow | null, from?: string): Promise<{ sessionGone: boolean }>;
  copy(text: string): Promise<void>;
  /** Takes a thumbnail of a page; undefined where the app cannot (no desktop Browser). */
  capture?: (url: string, type: string, signal: AbortSignal) => Promise<Uint8Array>;
  /** The page is on screen (a hidden window draws nothing to take a picture of). */
  visible(): boolean;
  /** Where the layout choice is kept between visits. */
  storage?: Pick<Storage, 'getItem' | 'setItem'> | null;
}

/** What {@link createPageStore} takes. */
export interface PageStoreOptions {
  api: PageApi;
  host: PageHost;
  t: Translate;
  /** How long the list waits after a library event before it reloads, ms. */
  eventDelayMs?: number;
}

const LAYOUT_KEY = 'open-artifacts.view';

/** A URL with one search parameter set; the URL as it is when it does not parse. */
function withParam(url: string, name: string, value: string): string {
  try {
    // A site's own page opens a root-relative path. Keep it relative, including its query and place.
    const path = url.startsWith('/') && !url.startsWith('//');
    const at = path ? new URL(url, 'https://library.invalid') : new URL(url);
    at.searchParams.set(name, value);
    return path ? at.pathname + at.search + at.hash : at.href;
  } catch {
    return url;
  }
}

function readLayout(storage: PageHost['storage']): Layout {
  try {
    return storage?.getItem(LAYOUT_KEY) === 'list' ? 'list' : 'grid';
  } catch {
    return 'grid';
  }
}

/** The page's store. */
export function createPageStore({ api, host, t, eventDelayMs = 300 }: PageStoreOptions): StoreApi<PageStore> {
  let toastId = 0;
  let loading: Promise<void> | null = null;
  /** Thumbnails tried in this run of the app, whether they worked or not: a page that gives no picture is not tried again and again. */
  const tried = new Set<string>();
  let watching: AbortController | null = null;
  let taking = false;
  /** The link being copied. */
  let copying = '';
  /** The artifacts being duplicated: another Duplicate of one waits until it is done. */
  const duplicating = new Set<string>();
  /** Only the latest reply for each card can change its title. */
  const renaming = new Map<string, symbol>();
  /** Names confirmed after the current list request began, kept until it answers. */
  const namedDuringLoad = new Map<string, string>();
  /** How many events told of each copy: an answer that set out before one came is older than it. */
  const copyEvents = new Map<string, number>();
  let copiesStale = false;
  /** The folders could not be read last time (the notice says so once, not on every reload). */
  let foldersFailed = false;
  let sayTimer: ReturnType<typeof setTimeout> | undefined;

  return createStore<PageStore>()((set, get) => {
    const patch = (id: string, change: Partial<PageArtifact>) =>
      set({ artifacts: get().artifacts.map((a) => (a.id === id ? { ...a, ...change } : a)) });
    const failed = (error: unknown) => get().showToast(t('action.failed', { message: (error as Error).message }), 'error');
    /** Whether the artifact's type is installed; says so when it is not. */
    const openable = (a: PageArtifact) => {
      if (a.openable) return true;
      get().showToast(t('open.typeMissing', { type: a.typeTitle || a.type }), 'error');
      return false;
    };

    const copyBusy = (artifacts: readonly PageArtifact[], on: boolean) => {
      const busy = { ...get().copyBusy };
      for (const { id } of artifacts) {
        if (on) busy[id] = true;
        else delete busy[id];
      }
      set({ copyBusy: busy });
    };
    const tellCopy = (status: ReplicaStatus) => set({ copies: { ...get().copies, [status.id]: status } });
    /** Reads one copy's status; an event that came meanwhile is newer than the answer. A failure leaves what is known. */
    const readStatus = async (id: string) => {
      const before = copyEvents.get(id);
      const status = await api.copies?.status(id).catch(() => null);
      if (status && copyEvents.get(id) === before) tellCopy(status);
    };
    /** After a list: the local copies the page does not know yet, all of them when events were missed; the gone ones forgotten. */
    const readCopies = async () => {
      if (!api.copies) return;
      const local = get().artifacts.filter(isLocalCopy);
      const published = new Set(get().artifacts.filter((a) => a.published).map((a) => a.id));
      const known = get().copies;
      if (Object.keys(known).some((id) => !published.has(id))) set({ copies: Object.fromEntries(Object.entries(known).filter(([id]) => published.has(id))) });
      const all = copiesStale;
      copiesStale = false;
      await each(local.filter((a) => all || !known[a.id]), 4, (a) => readStatus(a.id));
    };

    const patchFolder = (id: string, change: Partial<PageFolder>) =>
      set({ folders: get().folders.map((f) => (f.id === id ? { ...f, ...change } : f)) });
    /** Says what a move did to a screen reader, for a while. */
    const say = (said: string) => {
      clearTimeout(sayTimer);
      set({ said });
      sayTimer = setTimeout(() => set({ said: '' }), 7_000);
    };
    /**
     * The folder on screen is gone (deleted, or moved out of reach elsewhere): its nearest folder that is still there,
     * or the top level. A folder that never was in the list stays, and its page says there is nothing there.
     */
    const keepFolderOnScreen = (before: readonly PageFolder[]) => {
      const at = get().folder;
      const now = get().folders;
      if (at === null || now.some((f) => f.id === at) || !before.some((f) => f.id === at)) return;
      const old = new Map(before.map((f) => [f.id, f]));
      const seen = new Set<string>();
      let up = old.get(at)?.parentId ?? null;
      while (up !== null && !now.some((f) => f.id === up) && !seen.has(up)) {
        seen.add(up);
        up = old.get(up)?.parentId ?? null;
      }
      set({ folder: up !== null && now.some((f) => f.id === up) ? up : null });
    };

    /** Shows what moves at `folderId` (null: the top level). */
    const placeAt = (what: MoveSubject, folderId: string | null) =>
      what.kind === 'artifact'
        ? set({ artifacts: get().artifacts.map((a) => (a.id === what.id ? { ...a, folderId } : a)) })
        : set({ folders: get().folders.map((f) => (f.id === what.id ? { ...f, parentId: folderId } : f)) });
    /**
     * Sends a move, the page showing it done at once and back where it was when it fails. A site's library that wants
     * the person to agree first (or again, the preview having changed) opens the dialog that asks (`moveConfirm`).
     */
    const send = async (move: Pick<MoveConfirmState, 'what' | 'to' | 'from' | 'title' | 'quiet'>, confirm?: string, publish?: boolean): Promise<boolean> => {
      const folders = api.folders;
      if (!folders) return false;
      const { what, to, from, title, quiet } = move;
      const { limits } = get();
      const name = (id: string | null) => folderLabel(get().folders.find((f) => f.id === id), t);
      placeAt(what, to);
      const result = await sendMove(folders, move, confirm, publish);
      if (result.status !== 'moved') {
        placeAt(what, from);
        if (result.status === 'waiting') {
          set({ moveConfirm: { what, to, from, title, quiet, preview: result.preview, stale: confirm !== undefined, busy: false } });
          return false;
        }
        const { error } = result;
        const code = errorCode(error);
        set({ moveConfirm: null });
        get().showToast(moveFailure(error, t, title, limits), 'error');
        if (code === 'moved_elsewhere' || code === 'not_found') void get().reload();
        return false;
      }
      set({ moveConfirm: null });
      say(to === null ? t('folder.saidOut', { what: title, from: name(from) }) : t('folder.saidTo', { what: title, to: name(to) }));
      if (!quiet) get().showToast(to === null ? t('folder.movedOut', { from: name(from) }) : t('folder.movedTo', { to: name(to) }));
      return true;
    };

    /** Closing an import or leaving its folder should never make the result take over what is now on screen. */
    const here = (copy: ImportedCopy) => {
      const s = get();
      return (copy.folder?.id ?? null) === s.folder && s.settings === null && s.gallery === null && !s.dialog && !s.folderDialog &&
        !s.opening && (!s.moveConfirm || s.moveConfirm.imported === copy) && (copy.source === 'zip' || s.importDialog !== null);
    };

    /** The copy exists even if the move was declined or failed. Read its actual location after the last write. */
    const finishImport = async (copy: ImportedCopy, stopped = false, problem?: string) => {
      if (loading) await loading;
      await get().reload();
      const { folder, notes, source } = copy;
      const state = get();
      // Keep the busy confirmation over the import form until the final read, so the input never flashes back.
      const finished = { importing: false, ...(state.moveConfirm?.imported === copy ? { moveConfirm: null } : {}) };
      const listed = state.status === 'ready' ? state.artifacts.find((a) => a.id === copy.artifact.id) : undefined;
      const artifact = listed ?? copy.artifact;
      const title = artifact.title;
      const show = !stopped && !copy.retry && here(copy);
      if (show && notes.length && state.importDialog) {
        set({ ...finished, importDialog: { ...state.importDialog, done: { artifact, notes } } });
        return;
      }
      const words = source === 'zip' ? t('importLink.uploaded', { title })
        : notes.length ? t('importLink.doneNotesToast', { title, notes: notes.join(' ') }) : t('importLink.done', { title });
      if (show) {
        set({ ...finished, importDialog: null });
        await get().open(artifact);
        if (!get().toast) get().showToast(words);
        return;
      }
      const place = listed && state.folders.find((f) => f.id === artifact.folderId);
      const location = place ? t('importLink.inFolder', { folder: folderLabel(place, t) })
        : folder && listed && !artifact.folderId ? t('importLink.atTop') : '';
      const canRetry = stopped && folder && listed && !artifact.folderId &&
        state.folders.some((f) => f.id === folder.id && f.can.includes('add_artifact'));
      const retryMove = async () => {
        if (get().importing || get().moveConfirm || get().importDialog) return;
        set({ importing: true, toast: null });
        await fileImport({ ...copy, artifact, retry: true });
      };
      set({
        ...finished,
        importDialog: null,
        toast: {
          id: ++toastId,
          kind: problem ? 'error' : 'info',
          message: [words, location, problem].filter(Boolean).join(' '),
          imported: artifact,
          ...(canRetry ? { retryMove } : {}),
        },
      });
    };

    /** Only the move is retried. Keep `from: null` even after a preview so we cannot undo someone else's move. */
    const fileImport = async (copy: ImportedCopy, confirm?: string, publish?: boolean): Promise<void> => {
      const { folder, artifact } = copy;
      if (!folder) return finishImport(copy);
      if (!api.folders || !folder.can.includes('add_artifact')) return finishImport(copy, true, t('importLink.noAccess'));
      const move = { what: { kind: 'artifact' as const, id: artifact.id }, to: folder.id, from: null, title: artifact.title, quiet: true };
      const result = await sendMove(api.folders, move, confirm, publish);
      if (result.status === 'waiting') {
        // In the background, offer the move from the notice instead of opening a dialog over another task.
        if (confirm === undefined && (get().moveConfirm || (!here(copy) && !copy.retry))) return finishImport(copy, true, t('importLink.needsConfirmation'));
        set({ moveConfirm: { ...move, imported: copy, preview: result.preview, stale: confirm !== undefined, busy: false } });
        return;
      }
      if (result.status === 'failed') return finishImport(copy, true, moveFailure(result.error, t, artifact.title, get().limits));
      await finishImport(copy);
    };

    /** One of the folder routes of this computer's library (`FolderApi.call`). */
    const folderCall = <T>(route: Parameters<NonNullable<NonNullable<PageApi['folders']>['call']>>[0], init?: { query?: Record<string, string>; body?: unknown }): Promise<T> => {
      const call = api.folders?.call;
      if (!call) return Promise.reject(new Error('This library does not share folders.'));
      return call.call(api.folders, route, init) as Promise<T>;
    };
    /** A folder update (description, home page, follow): the folder as the daemon answers it, or a notice why not. */
    const updateFolder = async (folder: PageFolder, change: Parameters<NonNullable<PageApi['folders']>['update']>[1]): Promise<PageFolder | null> => {
      if (!api.folders) return null;
      try {
        const saved = await api.folders.update(folder.id, change);
        if (saved && saved.id) patchFolder(folder.id, saved);
        return saved;
      } catch (error) {
        failed(error);
        return null;
      }
    };

    const pump = () => {
      const capture = host.capture;
      if (taking || watching === null || capture === undefined) return;
      const signal = watching.signal;
      taking = true;
      void (async () => {
        try {
          for (;;) {
            if (signal.aborted || !host.visible()) return;
            const next = get().artifacts.find((a) => !a.picked && a.thumbnail !== a.updatedAt && a.openable && !tried.has(`${a.id}\u0000${a.updatedAt}`));
            if (next === undefined) return;
            tried.add(`${next.id}\u0000${next.updatedAt}`);
            try {
              const url = await api.preview(next.id);
              if (typeof url !== 'string') throw new Error('no address');
              const jpeg = await capture(url, next.type, signal);
              const saved = await api.saveThumbnail(next.id, next.updatedAt, jpeg);
              patch(next.id, { thumbnail: saved ?? next.updatedAt });
            } catch (error) {
              if (!signal.aborted) console.warn(`Open Artifacts page: no thumbnail for ${next.root}:`, error);
            }
          }
        } finally {
          taking = false;
        }
      })();
    };

    /** The folder a new artifact goes in: the one on screen, where the person may add to it (null: the top level). */
    const placeFor = (): string | null => {
      const at = api.folders ? get().folder : null;
      const here = at === null ? undefined : get().folders.find((f) => f.id === at);
      return here !== undefined && !here.can.includes('add_artifact') ? null : at;
    };
    const typeOf = (id: string) => ({ id, title: get().types.find((tile) => tile.id === id)?.title || id });

    return {
      status: 'loading',
      artifacts: [],
      types: [],
      error: '',
      opening: null,
      starting: null,
      startFill: null,
      startCard: null,
      startChoice: null,
      lastStarts: readLastStarts(host.storage),
      startTargets: host.targets ? { ...host.targets, storage: host.storage } : null,
      templateUse: null,
      templateChanges: 0,
      statistics: null,
      statisticsNotice: false,
      toast: null,
      filters: NO_FILTERS,
      query: '',
      layout: readLayout(host.storage),
      menuFor: null,
      dialog: null,
      importDialog: null,
      importing: false,
      live: false,
      searchFocus: 0,
      settings: null,
      gallery: null,
      galleryInstall: false,
      changes: 0,
      folders: [],
      limits: FOLDER_LIMITS,
      foldersRead: false,
      folder: null,
      folderDialog: null,
      said: '',
      folderLinks: typeof host.folderLink === 'function',
      folderShare: typeof host.shareFolder === 'function' || typeof api.folders?.call === 'function',
      moveConfirm: null,
      localFolders: typeof api.folders?.call === 'function',
      shareProgress: {},
      sending: {},
      copies: {},
      copyBusy: {},

      reload() {
        if (loading) return loading;
        if (get().artifacts.length === 0) set({ status: 'loading' });
        loading = (async () => {
          try {
            // The folders fail alone: the artifacts are listed without them, and a notice says so.
            const [{ artifacts: listed, types }, folders] = await Promise.all([
              api.list(),
              api.folders ? api.folders.list().catch((error: unknown) => error as Error) : null,
            ]);
            const artifacts = namedDuringLoad.size
              ? listed.map((a) => namedDuringLoad.has(a.id) ? { ...a, title: namedDuringLoad.get(a.id)! } : a)
              : listed;
            if (folders instanceof Error) {
              if (!foldersFailed) get().showToast(t('folder.loadFailed'), 'error');
              foldersFailed = true;
              set({ status: 'ready', artifacts, types, error: '', folders: [] });
            } else {
              foldersFailed = false;
              const before = get().folders;
              set({ status: 'ready', artifacts, types, error: '', ...(folders ? { folders: folders.folders, limits: folders.limits, foldersRead: true } : {}) });
              if (folders) keepFolderOnScreen(before);
            }
            pump();
            void readCopies();
          } catch (error) {
            set({ status: 'error', error: (error as Error).message });
          }
        })().finally(() => {
          namedDuringLoad.clear();
          loading = null;
        });
        return loading;
      },

      setFilters: (change) => set({ filters: { ...get().filters, ...change } }),
      clearFilters: () => set({ filters: { ...NO_FILTERS, sort: get().filters.sort } }),
      setQuery: (query) => set({ query }),
      focusSearch: () => set({ searchFocus: get().searchFocus + 1 }),
      setLayout(layout) {
        set({ layout });
        try {
          host.storage?.setItem(LAYOUT_KEY, layout);
        } catch {
          // Storage refused: the choice lasts this visit.
        }
      },
      setMenuFor: (menuFor) => set({ menuFor }),
      openDialog: (dialog) => set({ dialog, menuFor: null }),
      closeDialog: () => set({ dialog: null }),
      showToast: (message, kind = 'info', undo) => set({ toast: { id: ++toastId, message, kind, ...(undo ? { undo } : {}) } }),
      dismissToast: () => set({ toast: null }),

      async open(artifact, panel) {
        if (get().opening !== null || !openable(artifact)) return;
        // Keep the entrance, even when the result came from deeper in the tree. A whole-library search has none.
        const { folder, folders } = get();
        const from = folder && artifact.folderId && folderIndex(folders).subtree(folder).has(artifact.folderId) ? folder : undefined;
        // On another device the page opens in a window of its own: opened now, while the click counts, as starting
        // the page can take longer than a browser lets a page wait to open one.
        const away = host.away();
        const pending = away ? host.pendingWindow() : null;
        if (away && pending === null) return get().showToast(t('open.blocked'), 'error');
        set({ opening: artifact.id, toast: null });
        try {
          const opened = await api.open(artifact.id);
          const answer = panel ? { ...opened, url: withParam(opened.url, 'panel', panel) } : opened;
          const { sessionGone } = await host.show({ ...answer, sessionId: answer.sessionId || artifact.sessionId }, pending, from);
          set({ opening: null });
          // One of another harness (or of none) has no session of the host's to go back to: only a session gone is news.
          if (sessionGone && (answer.sessionId || artifact.sessionId)) get().showToast(t('open.noSession'));
          void get().reload();
        } catch (error) {
          pending?.close();
          set({ opening: null });
          get().showToast(t('open.failed', { message: (error as Error).message }), 'error');
        }
      },

      share: (artifact) => get().open(artifact, 'share'),

      begin(typeId, fill) {
        const tile = get().types.find((t) => t.id === typeId);
        if (tile && needsStartForm(tile)) set({ starting: tile, startFill: fill ?? null, startCard: null, startChoice: null });
        else get().create(typeId);
      },

      endStart: () => set({ starting: null, startFill: null, startCard: null, startChoice: null }),

      startTemplate(card, o) {
        const flow = templateFlow(card);
        if (flow === 'details') return get().openGallery(card.key);
        if (flow === 'begin') {
          const id = card.local!.id;
          // Installed a moment ago, before the library listed it: it is read again first.
          if (get().types.some((tile) => tile.id === id)) {
            get().begin(id);
            if (get().starting?.id === id) set({ startCard: card });
          } else void get().startInstalled(id, undefined, card);
          return;
        }
        set({ templateUse: { card, step: flow === 'install-start' ? 'start' : 'confirm', marketTitle: o?.marketTitle ?? null }, menuFor: null });
      },

      startAgain(card) {
        const tile = card.local && get().types.find((one) => one.id === card.local!.id);
        const last = tile && get().lastStarts.get(tile.id);
        if (!tile || !last || !needsStartForm(tile)) return get().startTemplate(card);
        set({
          starting: tile,
          startFill: lastStartForm(startFormView(tile, t('time.locale')), last),
          startCard: card,
          startChoice: last.target ? { target: last.target, models: {}, again: true } : null,
          menuFor: null,
        });
      },

      rememberStart: (id, last) => set({ lastStarts: saveLastStart(host.storage, get().lastStarts, id, last) }),

      endTemplate: () => set({ templateUse: null }),

      templatesChanged: () => set({ templateChanges: get().templateChanges + 1 }),
      // Told meanwhile (this page said so itself): the notice stays until it is answered. Off: there is nothing to tell.
      setStatistics: (view) => set({ statistics: view, statisticsNotice: view?.reason === 'notice' || (get().statisticsNotice && view?.on === true) }),
      closeStatisticsNotice: () => set({ statisticsNotice: false }),

      async startInstalled(id, filled, card) {
        // A read under way may have started before the install: the next one lists it.
        let tile: TypeTile | undefined;
        for (let tries = 0; tries < 3 && !tile; tries++) {
          await get().reload();
          tile = get().types.find((t) => t.id === id);
        }
        if (!tile && filled) return get().start(id, startRequestOf(filled.view, filled.state, filled.request), filled.to);
        if (!tile || !filled) {
          if (tile) get().begin(id);
          else get().create(id);
          if (card && get().starting?.id === id) set({ startCard: card });
          return '';
        }
        const view = startFormView(tile, t('time.locale'));
        const state = carryStartForm(filled.view, filled.state, view);
        // The form the person filled in is the installed type's: made with it now. Else its own form, as filled in as it can be.
        if (sameStartForm(filled.view, view) && Object.keys(startFormProblems(view, state)).length === 0) return get().start(id, startRequestOf(view, state, filled.request), filled.to);
        // In place of the dialog it was filled in in, in one step: the keyboard goes from one form to the other.
        set({ starting: tile, startFill: state, startCard: card ?? null, startChoice: filled.choice ?? null, templateUse: null });
        return '';
      },

      async start(typeId, start, to) {
        if (!host.targets) {
          get().create(typeId, start);
          return '';
        }
        if (!host.canCreate()) return '';
        try {
          await host.create(typeOf(typeId), placeFor(), start, to);
          return '';
        } catch (error) {
          return error instanceof Error ? error.message : String(error);
        }
      },

      create(typeId, start) {
        if (!host.canCreate()) return;
        const into = placeFor();
        if (typeId === undefined) return into === null ? host.create() : host.create(undefined, into);
        const type = typeOf(typeId);
        if (start) void host.create(type, into, start)?.catch(failed);
        else if (into === null) host.create(type);
        else host.create(type, into);
      },

      async pin(artifact, pinned) {
        if (!openable(artifact)) return;
        patch(artifact.id, { pinned });
        try {
          await api.update(artifact.id, { pinned });
        } catch (error) {
          patch(artifact.id, { pinned: artifact.pinned });
          failed(error);
        }
      },

      async readCopy(artifact) {
        if (artifact.published && !get().copies[artifact.id]) await readStatus(artifact.id);
      },

      async syncCopies(artifacts) {
        const { copies } = api;
        const asked = artifacts.filter((a) => isLocalCopy(a) && !get().copyBusy[a.id]);
        if (!copies || !asked.length) return;
        copyBusy(asked, true);
        const ends: CopyEnd[] = [];
        await each(asked, 3, async (artifact) => {
          try {
            const { status } = await copies.sync(artifact.id);
            tellCopy(status);
            ends.push({ title: artifact.title, status });
          } catch (error) {
            ends.push({ title: artifact.title, error: (error as Error).message });
          } finally {
            copyBusy([artifact], false);
          }
        });
        const { text, kind } = syncEnded(ends, t);
        get().showToast(text, kind);
      },

      async workOn(artifact, mode) {
        const { copies } = api;
        if (!copies || !artifact.published || get().copyBusy[artifact.id]) return;
        copyBusy([artifact], true);
        try {
          const status = await copies.mode(artifact.id, mode);
          tellCopy(status);
          patch(artifact.id, { published: { ...artifact.published, mode: status.mode } });
          get().showToast(t(status.mode === 'local' ? 'copy.nowLocal' : 'copy.nowLive', { title: artifact.title, site: status.siteName }));
          // Its address on this computer goes with the way it is worked on.
          await get().reload();
        } catch (error) {
          if ((error as { code?: string }).code === 'conflict') get().showToast(t('copy.needsAnswer', { title: artifact.title }), 'error');
          else failed(error);
        } finally {
          copyBusy([artifact], false);
        }
      },

      async setDesignDefault(artifact, on) {
        const designDefault = api.designDefault;
        if (!designDefault) return;
        const before = get().artifacts;
        // One default a person: the one before stops being theirs.
        set({
          artifacts: before.map((a) => {
            const mine = a.id === artifact.id ? on : on ? false : !!a.designDefault?.you;
            if (mine === !!a.designDefault?.you) return a;
            const { designDefault: _, ...rest } = a;
            const next = { ...(mine ? { you: true } : {}), ...(a.designDefault?.site ? { site: true } : {}) };
            return next.you || next.site ? { ...rest, designDefault: next } : rest;
          }),
        });
        try {
          await designDefault.call(api, artifact.id, on);
          get().showToast(t(on ? 'designDefault.made' : 'designDefault.removed', { title: artifact.title }));
        } catch (error) {
          set({ artifacts: before });
          failed(error);
        }
      },

      async rename(artifact, title) {
        const next = title.trim();
        if (!next || !artifactActs(artifact).rename || !openable(artifact)) return;
        // An explicit Save can bring the artifact's own name in line with the one already on the card.
        // Keep showing the saved name until the host has also checked the document's lock.
        const { id } = artifact;
        const attempt = Symbol();
        renaming.set(id, attempt);
        try {
          const saved = await api.update(id, { title: next });
          if (renaming.get(id) !== attempt || saved?.id !== id) return;
          if (loading) namedDuringLoad.set(id, saved.title);
          patch(id, { title: saved.title });
        } catch (error) {
          if (renaming.get(id) !== attempt) return;
          if (artifact.type === 'docs' && (error as { status?: number } | null)?.status === 423) get().showToast(t('rename.locked'), 'error');
          else failed(error);
        } finally {
          if (renaming.get(id) === attempt) renaming.delete(id);
        }
      },

      async copyLink(artifact) {
        if (!openable(artifact)) return;
        // From another device there is no link to copy: the Shell's address is this computer's loopback.
        if (host.away()) return get().showToast(t('toast.copyRemote'));
        try {
          await host.copy(linkOf(artifact));
          get().showToast(t('toast.copied'));
        } catch (error) {
          failed(error);
        }
      },

      async duplicate(artifact) {
        const { id, title } = artifact;
        if (typeof api.duplicate !== 'function' || duplicating.has(id)) return;
        duplicating.add(id);
        // Large files, or a type's server that has to start first, take a while: say that it is under way.
        const slow = setTimeout(() => get().showToast(t('toast.duplicating', { title })), 600);
        try {
          const copy = await api.duplicate(id);
          clearTimeout(slow);
          // A list asked for before the copy was made may lack it.
          if (loading) await loading;
          await get().reload();
          set({ toast: { id: ++toastId, kind: 'info', message: t('toast.duplicated', { title: copy.title }), copy } });
        } catch (error) {
          failed(error);
        } finally {
          clearTimeout(slow);
          duplicating.delete(id);
        }
      },

      async remove(artifact) {
        if (!artifactActs(artifact).delete) return;
        try {
          const { trash, path } = await api.remove(artifact.id);
          set({ artifacts: get().artifacts.filter((a) => a.id !== artifact.id), dialog: null });
          get().showToast(t(path ? 'toast.removed' : 'toast.deleted', { title: artifact.title }), 'info', trash);
        } catch (error) {
          failed(error);
        }
      },

      async undo(trash) {
        set({ toast: null });
        try {
          await api.restore(trash);
          await get().reload();
        } catch (error) {
          failed(error);
        }
      },

      watchEvents() {
        let timer: ReturnType<typeof setTimeout> | undefined;
        // The types changed, or the templates' install counts did: the templates' cards are read again with the list.
        let types = false;
        const stop = api.events(
          (event) => {
            // A send of a folder moved on: its progress, not a reload (the folder changes come as `folders/changed`).
            const sent = folderProgressOf(event);
            if (sent) {
              const all = get().shareProgress;
              set({ shareProgress: { ...all, [sent.id]: { ...(all[sent.id] ?? {}), [sent.site]: sent.progress } }, ...(get().live ? {} : { live: true }) });
              return;
            }
            // A copy stands otherwise with its site: its mark, not a reload (what changed in it comes as `artifacts/changed`).
            const copy = copyEventOf(event);
            if (copy) {
              copyEvents.set(copy.id, (copyEvents.get(copy.id) ?? 0) + 1);
              const known = get().artifacts.find((a) => a.id === copy.id)?.published;
              if (known && known.mode !== copy.mode) patch(copy.id, { published: { ...known, mode: copy.mode } });
              set({ copies: { ...get().copies, [copy.id]: copy }, ...(get().live ? {} : { live: true }) });
              return;
            }
            // A send to another service moved on: nothing the page shows (a sign-in or a target tells `send/changed`).
            if ((event as { type?: unknown } | null | undefined)?.type === 'send/progress') return;
            set({ changes: get().changes + 1, ...(get().live ? {} : { live: true }) });
            types ||= (event as { type?: unknown } | null | undefined)?.type === 'types/changed';
            clearTimeout(timer);
            timer = setTimeout(() => {
              if (types) get().templatesChanged();
              types = false;
              void get().reload();
            }, eventDelayMs);
          },
          () => {
            // What it says while it is away is missed: the copies are read again with the next list.
            copiesStale = true;
            set({ live: false });
          },
        );
        return () => {
          clearTimeout(timer);
          stop?.();
          set({ live: false });
        };
      },

      openSettings: (section) => set({ settings: section ?? '', gallery: null, galleryInstall: false, menuFor: null, dialog: null, importDialog: null }),
      closeSettings: () => set({ settings: null }),
      openGallery: (entry, o) => set({ gallery: entry ?? '', galleryInstall: !!(entry && o?.install), settings: null, menuFor: null, dialog: null, importDialog: null, templateUse: null, starting: null, startFill: null, startCard: null, startChoice: null }),
      closeGallery: () => set({ gallery: null, galleryInstall: false }),

      openImport(link) {
        if (typeof api.importLink !== 'function') return;
        // While a copy runs the dialog shows that one, its input off: another link waits until it is done. A dialog
        // that said a copy was made starts again.
        set({ importDialog: { link: get().importing ? copying : (link ?? ''), error: '' }, menuFor: null, dialog: null });
      },
      setImportLink(link) {
        // A new link is a new import: the failure and a copy made before are put away.
        if (get().importDialog !== null) set({ importDialog: { link, error: '' } });
      },
      closeImport: () => set({ importDialog: null }),

      async importLink() {
        const link = sharedLinkIn(get().importDialog?.link);
        if (get().importing || link === null || typeof api.importLink !== 'function' || get().importDialog?.done) return;
        const folder = get().folders.find((f) => f.id === get().folder) ?? null;
        copying = link;
        set({ importing: true, importDialog: { ...get().importDialog!, error: '' } });
        let made: ImportedArtifact;
        try {
          made = await api.importLink(link);
        } catch (error) {
          const words = importFailure(error, t, link);
          const open = get().importDialog;
          set({ importing: false, ...(open !== null ? { importDialog: { ...open, error: words } } : {}) });
          if (open === null) get().showToast(words, 'error');
          return;
        }
        const { notes = [], ...artifact } = made;
        await fileImport({ source: 'link', folder, artifact, notes });
      },

      async finishUpload(artifact, folder) {
        set({ importing: true });
        await fileImport({ source: 'zip', folder, artifact, notes: [] });
      },

      async openImported() {
        const done = get().importDialog?.done;
        if (done === undefined) return;
        set({ importDialog: null });
        await get().open(get().artifacts.find((a) => a.id === done.artifact.id) ?? done.artifact);
      },

      openFolder(id) {
        if (id === get().folder) return;
        set({ folder: id, query: '', menuFor: null, dialog: null, folderDialog: null });
      },
      openFolderDialog: (folderDialog) => set({ folderDialog, menuFor: null, dialog: null }),
      closeFolderDialog: () => set({ folderDialog: null }),

      async createFolder(raw, parentId, then) {
        const folders = api.folders;
        if (!folders) return null;
        const checked = folderName(raw);
        if ('problem' in checked) return t(NAME_PROBLEMS[checked.problem], { max: String(get().limits.name) });
        let made: PageFolder;
        try {
          made = await folders.create(checked.name, parentId);
        } catch (error) {
          return createFailure(error, t, get().limits);
        }
        // The new folder shows where it was made: the search and the filters that could hide it go.
        set({
          folders: [...get().folders.filter((f) => f.id !== made.id), made],
          folderDialog: null,
          query: '',
          filters: { ...NO_FILTERS, sort: get().filters.sort },
        });
        get().showToast(t('folder.created', { name: folderLabel(made, t) }));
        if (then) await get().move(then, made.id, { quiet: true });
        return null;
      },

      async renameFolder(folder, raw) {
        const folders = api.folders;
        if (!folders) return null;
        const checked = folderName(raw);
        if ('problem' in checked) return t(NAME_PROBLEMS[checked.problem], { max: String(get().limits.name) });
        if (checked.name === folder.name) {
          set({ folderDialog: null });
          return null;
        }
        try {
          const saved = await folders.update(folder.id, { name: checked.name }, folder.etag);
          patchFolder(folder.id, saved && saved.id ? saved : { name: checked.name });
        } catch (error) {
          if (errorCode(error) === 'folder_stale') void get().reload();
          return renameFailure(error, t, folderLabel(folder, t));
        }
        set({ folderDialog: null });
        get().showToast(t('folder.renamed', { name: checked.name }));
        return null;
      },

      async pinFolder(folder, pinned) {
        if (!api.folders) return;
        patchFolder(folder.id, { pinned });
        try {
          const saved = await api.folders.update(folder.id, { pinned });
          if (saved && saved.id) patchFolder(folder.id, saved);
        } catch (error) {
          patchFolder(folder.id, { pinned: folder.pinned });
          failed(error);
        }
      },

      async removeFolder(folder) {
        const folders = api.folders;
        if (!folders) return;
        const { artifacts } = get();
        const full = folderHolds(folder.id, get().folders, artifacts);
        const parent = folderIndex(get().folders).parentOf(folder.id);
        try {
          await folders.remove(folder.id, { etag: folder.etag, ...(full ? { contents: 'up' as const } : {}) });
        } catch (error) {
          // Something went into it meanwhile: ask again, saying where what it holds goes.
          if (errorCode(error) === 'folder_not_empty') return set({ folderDialog: { kind: 'delete', id: folder.id, full: true } });
          set({ folderDialog: null });
          if (errorCode(error) === 'folder_shared') {
            void get().reload();
            return get().showToast(t('fs.deleteShared', { name: folderLabel(folder, t) }), 'error');
          }
          if (errorCode(error) === 'folder_stale') void get().reload();
          return get().showToast(deleteFailure(error, t, folderLabel(folder, t)), 'error');
        }
        // What it held is in its parent now.
        set({
          folderDialog: null,
          folders: get().folders.filter((f) => f.id !== folder.id).map((f) => (f.parentId === folder.id ? { ...f, parentId: parent } : f)),
          artifacts: get().artifacts.map((a) => (a.folderId === folder.id ? { ...a, folderId: parent } : a)),
          ...(get().folder === folder.id ? { folder: parent } : {}),
        });
        get().showToast(t('folder.deleted', { name: folderLabel(folder, t) }));
        void get().reload();
      },

      async move(what, to, options) {
        const folders = api.folders;
        if (!folders) return false;
        const { artifacts, limits } = get();
        const before = get().folders;
        // What the person may not move (a site's role or `can`) is not offered; asked anyway, nothing moves.
        const artifact = what.kind === 'artifact' ? artifacts.find((a) => a.id === what.id) : undefined;
        const folder = what.kind === 'folder' ? before.find((f) => f.id === what.id) : undefined;
        if ((artifact && !artifactActs(artifact).move) || (folder && !folder.can.includes('move'))) return false;
        const from = placeOf(what, before, artifacts);
        const refusal = refusalOf(what, to, before, artifacts, limits);
        if (refusal === 'here') return false;
        if (refusal !== null) {
          get().showToast(refusalWords(refusal, t, limits, to === null), 'error');
          return false;
        }
        const title = what.kind === 'artifact' ? (artifact?.title ?? '') : folderLabel(folder, t);
        return send({ what, to, from, title, quiet: options?.quiet === true });
      },

      async confirmMove(publish) {
        const waiting = get().moveConfirm;
        if (waiting === null || waiting.busy) return;
        set({ moveConfirm: { ...waiting, busy: true } });
        if (waiting.imported) return fileImport(waiting.imported, waiting.preview.digest, publish);
        await send(waiting, waiting.preview.digest, publish);
      },
      async cancelMove() {
        const waiting = get().moveConfirm;
        if (!waiting || waiting.busy) return;
        set({ moveConfirm: null, ...(waiting.imported ? { importDialog: null } : {}) });
        if (waiting.imported) await finishImport(waiting.imported, true);
      },

      shareFolder(folder) {
        if (!folderActs(folder, { share: get().folderShare, links: false }).share) return;
        // A site's library shows the host's own dialog; this computer's shows the folder's sharing on the page.
        if (typeof host.shareFolder === 'function') host.shareFolder(folder);
        else if (get().localFolders) set({ folderDialog: { kind: 'share', id: folder.id }, menuFor: null, dialog: null });
      },

      takeShareStatus(status) {
        const folder = status?.folder;
        if (!folder || typeof folder.id !== 'string') return;
        patchFolder(folder.id, folder);
        const before = get().shareProgress[folder.id] ?? {};
        const merged: Record<string, FolderShareProgress> = { ...before };
        for (const [site, progress] of Object.entries(status.progress ?? {})) {
          const kept = newerProgress(before[site], progress);
          if (kept) merged[site] = kept;
        }
        set({ shareProgress: { ...get().shareProgress, [folder.id]: merged } });
      },

      async describeFolder(folder, text) {
        if (!api.folders) return null;
        const checked = folderDescription(text);
        if ('problem' in checked) return checked.problem === 'too_long' ? t('fs.describeLong', { max: String(FOLDER_DESCRIPTION_MAX) }) : t('fs.describeChars');
        if (checked.description === (folder.description ?? '')) {
          set({ folderDialog: null });
          return null;
        }
        try {
          const saved = await api.folders.update(folder.id, { description: checked.description });
          patchFolder(folder.id, saved && saved.id ? saved : { description: checked.description });
        } catch (error) {
          return t('action.failed', { message: (error as Error).message });
        }
        set({ folderDialog: null });
        get().showToast(t('fs.described'));
        return null;
      },

      async setFolderHome(folder, artifact) {
        const saved = await updateFolder(folder, { home: artifact ? artifact.id : null });
        if (!saved) return;
        get().showToast(artifact ? t('fs.homeSet', { title: artifact.title, folder: folderLabel(folder, t) }) : t('fs.homeUnset', { folder: folderLabel(folder, t) }));
      },

      async setFolderDesignSystem(folder, system) {
        const own = folder.designSystem && folder.designSystem.from === folder.id ? folder.designSystem.id : null;
        if ((system?.id ?? null) === own) return;
        const saved = await updateFolder(folder, { designSystem: system?.id ?? null });
        if (!saved) return;
        const name = folderLabel(folder, t);
        get().showToast(system ? t('folder.designSystemSet', { name, title: system.title }) : t('folder.designSystemCleared', { name }));
        // The folders inside it may start from another one now.
        void get().reload();
      },

      async setFolderFollow(folder, follow) {
        if (folder.follow === follow) return;
        const saved = await updateFolder(folder, { follow });
        if (saved) get().showToast(t('fs.followSet', { name: folderLabel(folder, t), what: t(`fs.follow.${follow}`) }));
      },

      async setExcluded(folder, site, artifact, exclude) {
        try {
          const status = await folderCall<FolderShareStatus>('folders.share.exclude', { body: { id: folder.id, site, [exclude ? 'exclude' : 'include']: [artifact.id] } });
          get().takeShareStatus(status);
          const words = { title: artifact.title, folder: folderLabel(folder, t), site: siteLabel(t, site) };
          get().showToast(exclude ? t('fs.excludedDone', words) : t('fs.includedDone', words));
        } catch (error) {
          failed(error);
        }
      },

      async sendFolder(folder, site) {
        const key = `${folder.id} ${site}`;
        if (get().sending[key]) return;
        set({ sending: { ...get().sending, [key]: true } });
        try {
          const status = await folderCall<FolderShareStatus>('folders.share', { body: { id: folder.id, site, update: true } });
          get().takeShareStatus(status);
          get().showToast(t('fs.sent', { site: siteLabel(t, site) }));
        } catch (error) {
          get().showToast(t('fs.failed', { error: (error as Error).message }), 'error');
        } finally {
          const { [key]: _done, ...rest } = get().sending;
          set({ sending: rest });
        }
      },

      async folderFromProject(project) {
        const folders = api.folders;
        if (!folders || !get().localFolders) return;
        const checked = folderName(projectName(project));
        const name = 'problem' in checked ? t('folder.untitled') : checked.name;
        let made: PageFolder;
        try {
          made = await folders.create(name, null, { source: { kind: 'project', project }, follow: 'suggest' });
        } catch (error) {
          get().showToast(t('fs.fromProjectFailed', { project: projectName(project), message: (error as Error).message }), 'error');
          return;
        }
        // The project's filter goes with it: the folder's page lists what it holds.
        set({ folders: [...get().folders.filter((f) => f.id !== made.id), made], filters: { ...NO_FILTERS, sort: get().filters.sort }, query: '' });
        await get().reload();
        get().openFolder(made.id);
        get().showToast(t('fs.fromProjectDone', { project: projectName(project), name: folderLabel(made, t) }));
      },

      async copyPrompt(prompt, installed = true) {
        try {
          await host.copy(prompt);
          get().showToast(t(installed ? 'template.promptCopied' : 'template.promptCopiedNotHere'));
          return true;
        } catch (error) {
          failed(error);
          return false;
        }
      },

      async copyUrl(url) {
        try {
          await host.copy(url);
          get().showToast(t('toast.copied'));
        } catch (error) {
          failed(error);
        }
      },

      async copyFolderLink(folder) {
        const link = host.folderLink?.(folder.id);
        if (!link) return;
        try {
          await host.copy(link);
          get().showToast(t('toast.copied'));
        } catch (error) {
          failed(error);
        }
      },

      watchThumbnails() {
        const controller = new AbortController();
        watching = controller;
        pump();
        return () => {
          controller.abort(new Error('the page closed'));
          if (watching === controller) watching = null;
        };
      },
    };
  });
}

const StoreContext = createContext<StoreApi<PageStore> | null>(null);

/** Hands a page store to the components below. */
export function StoreProvider({ store, children }: { store: StoreApi<PageStore>; children: ReactNode }) {
  return createElement(StoreContext.Provider, { value: store }, children);
}

/** A slice of the page store. */
export function usePage<T>(select: (state: PageStore) => T): T {
  const store = useContext(StoreContext);
  if (store === null) throw new Error('usePage needs a StoreProvider');
  return useZustand(store, select);
}
