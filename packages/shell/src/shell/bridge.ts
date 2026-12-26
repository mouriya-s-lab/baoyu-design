/**
 * The Shell's two postMessage protocols (`@openartifactsai/protocol`'s
 * `shell.ts`):
 *
 * - **chrome**, with the page in the `open-artifacts-shell` frame: `chrome_hello` on
 *   every load (with what the Shell draws: save state, page actions,
 *   export formats, the share notice), `chrome_report` back, `chrome_cmd`
 *   from the bar's buttons, `chrome_exports` for a v1 page's Export page,
 *   `chrome_export` for what became of an `export_format`, `chrome_rename`
 *   for whether a `rename` was saved,
 *   `files_changed` (the frame reloads unless the page answers
 *   `files_changed_ok` within a second), and `clipboard_write` /
 *   `clipboard_data` / `clipboard_done` (`clipboard.ts`);
 * - `frame_denied` from the page's server, when it refused the frame: the
 *   Shell asks for the page's address again once (`actions.ts`);
 * - **capability broker**, also with the page: `cap_want`/`cap` from the
 *   page's `window.openartifacts`, run by `broker.ts` against the page's
 *   backend and answered with `cap_grant`/`cap_r`/`cap_ack`/`cap_ev`;
 * - **host**, with the app that embeds the Shell: `shell_hello` to `*` on
 *   load, `host_hello` back, then `shell_ready`, `new_session`,
 *   `open_session`, `close`, `comment_summon`, `place`, `open_external`,
 *   `saved_file`, `saved` (the page's save state, after `shell_ready` and
 *   on each change) and `sidebar` (the page's `host_sidebar`, for a host that
 *   told its sidebar) to the host's origin; the host may send `goto` with a
 *   place, and `host_hello` again when its theme or sidebar changes. `host_hello` is
 *   taken only from an origin a connected adapter declared
 *   (`caps.open.origins`, read from `/api/open-artifacts.embed` each time; a
 *   failed read keeps the last list read, and only the last hello counts);
 *   while no adapter declared any, any parent is taken as before but gets no
 *   prompt or comment text, links or saved files (`toHostMessage`). A Shell
 *   opened as a top-level view (`?oa_view=<ticket>`, no parent) speaks the
 *   same protocol through the daemon instead (`view-channel.ts`);
 * - **portal**, one way: a site's artifact tells the listed portal that frames it which artifact it shows
 *   (`shell_hello`, to that origin only), and hears nothing from it;
 * - **embed**, with a page artifact that shows this Shell inside one of its elements (`open_artifacts_embed=1`, framed,
 *   no view ticket): its `embed_input` goes on to the page frame, and the page frame's `embed_size` and `embed_emit`
 *   back to its origin (`embed-relay.ts`). The page's offer of a board port goes nowhere then. A site's Shell opens it
 *   only to a parent on its own origin (the site's Shell that draws it over a page), greets it there, and takes from
 *   its `host_hello` the theme alone;
 * - **embed overlays**, on a site: the page frame's inner shell names the artifacts its page shows in its elements
 *   (`embed_frame`, `embed_place`, `embed_drop`), and the Shell frames their Shells over the page itself, speaking the
 *   embed protocol with each on its own origin and passing what they say back as `embed_event` (`embed-overlay.ts`).
 *
 * The page and the host may be older than the rename (a type server on an older SDK, a host page on an older
 * `harness-kit`): what goes to them carries the envelope under both keys, and what comes with `openArtifact` only is
 * read as `openArtifacts` (`legacy-wire.ts`).
 */

import { copyShellLink, frameDenied } from './actions.ts';
import { closeTargetMenu, onAgentTarget, targetOffer, waitingOf } from './agent-target.ts';
import {
  BOARD_PAGE_FRAGMENT,
  DESIGN_PLACE_FRAGMENT,
  DOC_FRAGMENT,
  ELEMENT_FRAGMENT,
  FILM_PLACE_FRAGMENT,
  GROUP_FRAGMENT,
  HOST_PROTOCOL,
  SLIDE_FRAGMENT,
  pinHostTheme,
  pageEmbedOf,
} from '@openartifactsai/protocol';
import type {
  AgentTargetOffer,
  AgentWaiting,
  ChromeCommand,
  ChromeExportItem,
  ChromeExportState,
  ChromeRenameState,
  HostTheme,
  PageToShell,
  ShellToHost,
  ShellToPage,
} from '@openartifactsai/protocol';
import { CHROME_DRAWS, CHROME_READY_TIMEOUT_MS, adoptLegacyEnvelope, hostToShellOf, isShellMessage, withLegacyEnvelope } from '@openartifactsai/protocol';
import { toast } from '@openartifactsai/ui';
import { mayComment, roleOf } from '../lib/cloud.ts';
import { hostsForHellos } from '../lib/host-origins.ts';
import { t } from '../lib/i18n.ts';
import { portalTargets } from '../lib/portal.ts';
import { call as brokerCall, setSavedFileListener, want as brokerWant, type PagePost } from './broker.ts';
import { browserClipboard, createClipboardRelay } from './clipboard.ts';
import { createEmbedOverlays } from './embed-overlay.ts';
import { createOverlayView } from './embed-overlay-view.ts';
import { createEmbedRelay, embedChannelOpen, isBoardCard, parentOnOwnOrigin, type EmbedRelay } from './embed-relay.ts';
import {
  FRAME_READY_FALLBACK_MS, RENAME_TIMEOUT_MS, actionOf, browserAddress, designShownFragment, exportRequestId, frameDeniedReason,
  hostOf, hostVerdict, inlineView, normalizeReport, readyOnLoad, renameAnswer, sheetPageFragment, showsComments,
  savedMessage, shownTitle, toHostMessage, unansweredRename, type ExportEntry, type HostInfo,
} from './model.ts';
import { pageBehindDialog } from './page-inert.ts';
import { acceptsAnchor, gotoCommand, placeOf } from './place.ts';
import { onDevices } from './device-shell.ts';
import { onSamplePermission } from './sample-permission.ts';
import { onSampleCall } from './site-sample.ts';
import { onMediaCall } from './site-media.ts';
import { useShell } from './store.ts';
import { onTranslateStatus, onTranslateText, resetTranslation, startProbing } from './translate.ts';
import { startViewChannel, viewSend } from './view-channel.ts';

/** The `saved` message the host last got (JSON), so it hears only changes; `null` after a new `host_hello`. */
let lastSaved: string | null = null;
/** The page's frame, while mounted. */
let frame: HTMLIFrameElement | null = null;
/** The page's origin: chrome messages go only there. */
let pageOrigin = location.origin;
// An async editor can attach its message listener after the iframe's load event.
let helloOnFirstReport = false;
/** The frame's current document fired `load`. */
let loaded = false;
/** The frame's current document sent a `chrome_report` (it can come before `load`). */
let hasReport = false;
/** Shows a page that never reported, a moment after its `load`. */
let readyTimer: ReturnType<typeof setTimeout> | undefined;
/** Shows a page that reported `ready: false` and never followed up ({@link CHROME_READY_TIMEOUT_MS}). */
let coverTimer: ReturnType<typeof setTimeout> | undefined;
/** The frame's current document has been shown: a later `ready: false` no longer covers it. */
let shown = false;
/**
 * The Shell reloaded the frame and its next `load` has not come: the old document is still there (it may report once
 * more as it unloads, flushing its edits), so reports are left for the new one's answer to `chrome_hello`.
 */
let leaving = false;
/** Export requests waiting for `chrome_exports`, by id. */
const exportsWaiting = new Map<string, (items: ChromeExportItem[]) => void>();
let exportSeq = 0;
/** `export_format` requests in flight, by request id: what the toast names, and whether it prints. */
const formatsWaiting = new Map<string, { label: string; prints: boolean }>();
/** `rename` requests waiting for `chrome_rename`, by request id. */
const renamesWaiting = new Map<string, (state: ChromeRenameState) => void>();
/** The declared-host list for each `host_hello`, in order (`lib/host-origins.ts`). */
const helloHosts = hostsForHellos();
/** The page's last reported place, for a host that says hello later or asks for an unknown one. */
let place: string | null = null;
/** Pending reload after `files_changed`, cleared by `files_changed_ok`. */
let filesTimer: ReturnType<typeof setTimeout> | null = null;

/** Writes the clipboard for the page, where this browser can. */
const clipboardEnv = browserClipboard();
const clipboard = clipboardEnv
  ? createClipboardRelay(clipboardEnv, (id, error) => toPage({ openArtifacts: 'clipboard_done', id, ...(error === undefined ? {} : { error }) }))
  : null;

/** The Shell runs inside another window. */
export const embedded = window.parent !== window;
/**
 * This Shell holds a view ticket (or its key): its host is the adapter, through the daemon, even inside a frame (a
 * host page whose origin cannot be declared, such as a `file://` app, frames the ticketed `embed_url`). The parent
 * frame is then no host: it is neither greeted nor heard.
 */
let viaView = false;
/** The embed channel, while it is open (`embed-relay.ts`). */
let embedRelay: EmbedRelay | null = null;
/** The page last said the part it was opened at is not there. */
let partMissing = false;
/**
 * A site's Shell shown as an embed: the theme of the Shell that draws it (its `host_hello`). That Shell is no host: it
 * gives a look and the input, nothing more.
 */
let embedTheme: HostTheme | null = null;
/** The layer the embeds are drawn in, while mounted (on a site). */
let embedLayer: HTMLElement | null = null;

/** On a site: the artifacts the page shows in its elements, drawn over the page frame (`embed-overlay.ts`). */
const overlays = createEmbedOverlays({
  origin: location.origin,
  ownId: () => useShell.getState().boot?.id ?? null,
  nested: () => embedRelay !== null,
  toPage: (message) => toPage(message),
  active: () => {
    const state = useShell.getState();
    return state.pageReady && !pageBehindDialog(state);
  },
});

function clearReadyTimers(): void {
  clearTimeout(readyTimer);
  clearTimeout(coverTimer);
  readyTimer = coverTimer = undefined;
}

/** A new document is coming into the frame: forget the old one's report and, unless `cover` is false, cover it. */
function beginNavigation(cover = true): void {
  clearReadyTimers();
  resetTranslation();
  // The embeds were the old document's.
  overlays.dropAll();
  // And so was the button the menu was opened from.
  closeTargetMenu();
  hasReport = loaded = shown = leaving = false;
  if (cover) useShell.getState().setFrameLoading();
  else useShell.getState().setReport({});
}

/** Shows the frame's document: the cover goes, and stays gone until a new document comes. */
function showPage(): void {
  clearReadyTimers();
  shown = true;
  leaving = false;
  useShell.getState().setPageReady(true);
}

/** The page's frame, for what the Shell draws over it. */
export const frameElement = (): HTMLIFrameElement | null => frame;

/** The page frame's size on screen, CSS pixels; `null` without a frame. */
export function frameSize(): { width: number; height: number } | null {
  return frame ? { width: frame.clientWidth, height: frame.clientHeight } : null;
}

/** Registers the page's frame (or `null` when it unmounts) and the origin it is served from. */
export function attachFrame(element: HTMLIFrameElement | null, origin: string): void {
  if (frame === element && origin === pageOrigin) return;
  clearReadyTimers();
  leaving = false;
  frame = element;
  pageOrigin = origin;
  if (element) beginNavigation();
  else {
    resetTranslation();
    overlays.dropAll();
  }
}

/**
 * Registers the layer over the page frame that a site's Shell draws embeds in (`Stage.tsx`), or `null` when it
 * unmounts: every embed goes with it.
 */
export function attachEmbedLayer(element: HTMLElement | null): void {
  if (element === embedLayer) return;
  embedLayer = element;
  overlays.setView(element
    ? createOverlayView({
        layer: element,
        contentFrame: () => frame,
        onScroll: (key, dx, dy) => overlays.scrolled(key, dx, dy),
        onResize: () => overlays.relayout(),
      })
    : null);
}

/**
 * The frame loaded. A later `load` is a new document (the page navigated or reloaded itself): cover it again and say
 * hello, which the new document answers with its whole report (what it sent before this `load` cannot be told from
 * the old document's, so it waits for that answer). A report can come before the first `load`; a page that sent none
 * shows on `load` ({@link readyOnLoad}) or a moment after it. A page that shows on `load` never reports, so its new
 * documents show at once, without a cover between.
 */
export function frameLoaded(): void {
  if (!frame) return;
  const store = useShell.getState();
  const showsOnLoad = readyOnLoad(store.boot?.pageKind ?? null);
  if (loaded) beginNavigation(!showsOnLoad);
  loaded = true;
  leaving = false;
  formatsWaiting.clear();
  clipboard?.clear();
  helloOnFirstReport = true;
  sendChromeHello();
  // An embedded artifact's new document gets the input the embedding page gave.
  embedRelay?.pageLoaded();
  // A new document says nothing about a place that is there, so whoever was told it was missing hears it is back.
  if (partMissing) passPart({ openArtifacts: 'embed_part', found: true });
  if (hasReport) return;
  const showUnreportedPage = (): void => {
    store.setReport({});
    showPage();
  };
  if (showsOnLoad) showUnreportedPage();
  else readyTimer = setTimeout(showUnreportedPage, FRAME_READY_FALLBACK_MS);
}

function sendChromeHello(): void {
  const boot = useShell.getState().boot;
  const standaloneDesign = boot?.type === 'design' && boot.typeServer;
  const host = useShell.getState().host;
  const theme = host?.theme ?? embedTheme;
  const sidebar = host?.sidebar ?? null;
  const { agentTarget, agentWaiting } = agentWords();
  toPage({
    openArtifacts: 'chrome_hello',
    draws: CHROME_DRAWS.filter(draw => draw !== 'actions' || !standaloneDesign),
    ...(clipboard ? { clipboard: true } : {}),
    ...(theme ? { theme } : {}),
    ...(sidebar !== null ? { sidebar } : {}),
    ...(agentTarget ? { agentTarget } : {}),
    ...(agentWaiting ? { agentWaiting } : {}),
  });
}

/** What the page's buttons say where the person chooses which session gets their comments; not in an embed. */
const agentTargetOffer = (): AgentTargetOffer | null => (embedRelay || onBoardCard() ? null : targetOffer(useShell.getState()));

/** What `chrome_hello` says of the agent: the choice, or on a site only what comments wait for. */
function agentWords(): { agentTarget: AgentTargetOffer | null; agentWaiting: AgentWaiting | null } {
  const agentTarget = agentTargetOffer();
  return { agentTarget, agentWaiting: agentTarget || embedRelay || onBoardCard() ? null : waitingOf(useShell.getState()) };
}

/** Sends a chrome message to the page. */
export function toPage(message: ShellToPage): void {
  frame?.contentWindow?.postMessage(withLegacyEnvelope(message), pageOrigin);
}

/** Sends a broker answer to the page (with transferables). */
const toPageCap: PagePost = (message, transfer) => {
  frame?.contentWindow?.postMessage(withLegacyEnvelope(message), { targetOrigin: pageOrigin, ...(transfer ? { transfer } : {}) });
};

/** Sends a `chrome_cmd` to the page. */
export function command(cmd: ChromeCommand): void {
  toPage({ openArtifacts: 'chrome_cmd', ...cmd });
}

/** The page's export items, or none after two seconds (or when it reported no exports). */
export function requestExports(): Promise<ChromeExportItem[]> {
  return new Promise((resolve) => {
    if (!useShell.getState().report.exports) return resolve([]);
    const id = `x${++exportSeq}`;
    exportsWaiting.set(id, resolve);
    command({ cmd: 'exports', id });
    setTimeout(() => {
      if (exportsWaiting.delete(id)) resolve([]);
    }, 2000);
  });
}

/** Runs a page action, when the page declares it and it is enabled. */
export function runAction(id: string): void {
  const action = actionOf(useShell.getState().report, id);
  if (action && !action.disabled) command({ cmd: 'action', id });
}

/** Exports one of the page's formats; the page answers with `chrome_export`. */
export function exportFormat(entry: ExportEntry): void {
  if (entry.disabled) return;
  const request = exportRequestId();
  formatsWaiting.set(request, { label: entry.label, prints: entry.prints });
  // A page that never answers leaves nothing behind.
  setTimeout(() => formatsWaiting.delete(request), 15 * 60_000);
  command({ cmd: 'export_format', request, format: entry.format, ...(entry.variant ? { variant: entry.variant } : {}) });
}

/**
 * Renames the artifact through its page (one that keeps its own title) and says whether the page saved the new title.
 * A page that does not answer in time counts as having saved it when the title it reports by then is the new one.
 */
export function renameInPage(title: string): Promise<ChromeRenameState> {
  const request = exportRequestId();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      if (renamesWaiting.delete(request)) resolve(unansweredRename(useShell.getState().report.title, title));
    }, RENAME_TIMEOUT_MS);
    renamesWaiting.set(request, (state) => {
      clearTimeout(timer);
      resolve(state);
    });
    command({ cmd: 'rename', title, request });
  });
}

/** `chrome_rename`: settles the rename it answers. */
function renameState(request: unknown, state: unknown): void {
  if (typeof request !== 'string') return;
  const settle = renamesWaiting.get(request);
  if (!settle) return;
  renamesWaiting.delete(request);
  settle(renameAnswer(state));
}

const EXPORT_FAILURE: Partial<Record<ChromeExportState, 'exportBusy' | 'exportUnsupported' | 'exportFailed'>> = {
  busy: 'exportBusy',
  unsupported: 'exportUnsupported',
  failed: 'exportFailed',
};

/** `chrome_export`: forgets finished requests and says why one did not run. */
function exportState(request: unknown, state: unknown, reason: unknown): void {
  if (typeof request !== 'string') return;
  const waiting = formatsWaiting.get(request);
  if (waiting === undefined) return;
  if (state === 'started') return;
  formatsWaiting.delete(request);
  const failed = EXPORT_FAILURE[state as ChromeExportState];
  if (!failed) return; // done; declined is the person's own choice
  // Printing has one way to fail that matters to the person: the page was not ready for paper.
  const key = waiting.prints && failed !== 'exportBusy' ? 'printNotReady' : failed;
  const detail = typeof reason === 'string' && reason.trim() ? reason.trim().slice(0, 200) : '';
  toast.add({ title: t(key, { label: waiting.label }), ...(detail ? { description: detail } : {}) });
}

/** Reloads the page's frame. */
export function reloadPage(): void {
  if (!frame) return;
  beginNavigation();
  leaving = true;
  // The page can stay (its unload was held back, or the reload failed): the cover still goes at the cap.
  coverTimer = setTimeout(showPage, CHROME_READY_TIMEOUT_MS);
  try {
    frame.contentWindow?.location.reload();
  } catch {
    // A cross-origin frame: setting the same address loads it again.
    const src = frame.src;
    frame.src = src;
  }
}

/** The artifact's files changed on disk: tell the page, and reload it unless it says it applied them. */
export function filesChanged(paths: string[]): void {
  if (!frame) return;
  toPage({ openArtifacts: 'files_changed', paths });
  if (filesTimer) clearTimeout(filesTimer);
  filesTimer = setTimeout(() => {
    filesTimer = null;
    reloadPage();
  }, 1000);
}

/**
 * Sends a host message to the host (its origin, or the daemon's view channel), with the artifact's URL, as much of it
 * as the host may have (`toHostMessage`). False when nothing was sent: no host, or not for this one.
 */
export function toHost(message: ShellToHost): boolean {
  const { host, boot } = useShell.getState();
  if (!host || !boot) return false;
  const out = toHostMessage(host, message);
  if (!out) return false;
  if (host.via === 'view') viewSend({ artifact: boot.url, ...out });
  else window.parent.postMessage(withLegacyEnvelope({ artifact: boot.url, ...out }), host.origin);
  return true;
}

/** Opens an address outside the Shell: the declared host opens it by its own rules, else a new browser tab. */
export function openExternal(url: string): void {
  if (/^https?:\/\//i.test(url) && toHost({ openArtifacts: 'open_external', url })) return;
  window.open(url, '_blank', 'noopener');
}

/**
 * "Open in browser": the host opens the Shell's address, at the place the page shows, in the computer's browser
 * (`caps.browser`); without such a host, a new browser tab.
 */
export function openInBrowser(): void {
  const url = browserAddress(location.href, place);
  if (toHost({ openArtifacts: 'open_browser', url })) return;
  window.open(url, '_blank', 'noopener');
}

/** Follows the host's colour scheme and accent: the Shell's root, and the page through `chrome_hello`. */
function applyTheme(host: HostInfo): void {
  pinHostTheme(document.documentElement, host.theme);
}

/** A `host_hello` was taken: the Shell answers `shell_ready` and its place. */
function acceptHost(host: HostInfo): void {
  const store = useShell.getState();
  const before = store.host;
  store.setHost(host);
  applyTheme(host);
  if (host.theme || host.sidebar !== (before?.sidebar ?? null)) sendChromeHello();
  const boot = store.boot;
  if (!boot) return;
  const ready: ShellToHost = { openArtifacts: 'shell_ready', artifact: boot.url };
  if (host.via === 'view') viewSend(ready);
  else window.parent.postMessage(withLegacyEnvelope(ready), host.origin);
  tellPlace();
  lastSaved = null;
  tellSaved();
}

/** Tells the host the page's save state, when it changed since the host last heard it. */
function tellSaved(): void {
  const message = savedMessage(useShell.getState().report);
  const text = JSON.stringify(message);
  if (text === lastSaved) return;
  if (toHost(message)) lastSaved = text;
}

/** A host's `goto`: the page shows that place, or the Shell says where it is. */
function hostGoto(hash: unknown): void {
  const boot = useShell.getState().boot;
  if (!boot || typeof hash !== 'string') return;
  const cmd = gotoCommand(boot.type, hash);
  if (cmd) command(cmd);
  else tellPlace();
}

function tellPlace(): void {
  const boot = useShell.getState().boot;
  if (boot && place !== null) toHost({ openArtifacts: 'place', artifact: boot.url, hash: place });
}

function onPageMessage(message: PageToShell, event: MessageEvent): void {
  const store = useShell.getState();
  const reported = store.boot ? placeOf(store.boot.type, message) : null;
  if (reported !== null) {
    place = reported;
    tellPlace();
  }
  switch (message.openArtifacts) {
    case 'request_comment_mode':
      if (mayComment(roleOf(store.boot)) && showsComments(store.report) && typeof message.on === 'boolean') {
        const anchor = message.on && typeof message.anchor === 'string' ? message.anchor : undefined;
        command({ cmd: 'comments_mode', on: message.on, ...(anchor ? { anchor } : {}) });
      }
      break;
    case 'copy_slide_link':
      if (store.boot?.type === 'slides' && typeof message.hash === 'string' && SLIDE_FRAGMENT.test(message.hash)) {
        void copyShellLink(message.hash);
      }
      break;
    case 'copy_element_link':
      if (store.boot?.type === 'whiteboard' && typeof message.id === 'string' && ELEMENT_FRAGMENT.test('#element=' + message.id)) {
        void copyShellLink('#element=' + message.id);
      }
      break;
    case 'copy_group_link':
      if (store.boot?.type === 'whiteboard' && typeof message.group === 'string' && GROUP_FRAGMENT.test('#group=' + message.group)) {
        void copyShellLink('#group=' + message.group);
      }
      break;
    case 'copy_board_page_link':
      if (store.boot?.type === 'whiteboard' && typeof message.page === 'string' && BOARD_PAGE_FRAGMENT.test('#page-' + message.page)) {
        void copyShellLink('#page-' + message.page);
      } else if (store.boot?.type === 'design' && typeof message.page === 'string' && message.page.length > 0 && message.page.length <= 200) {
        // A design page's id is any text: the link carries it encoded (the canvas reads `#page-<id>`).
        void copyShellLink('#page-' + encodeURIComponent(message.page));
      }
      break;
    case 'copy_design_place_link':
      if (store.boot?.type === 'design' && typeof message.hash === 'string' && DESIGN_PLACE_FRAGMENT.test(message.hash)) {
        void copyShellLink(message.hash);
      }
      break;
    case 'copy_dashboard_link':
      if (store.boot?.type === 'data' && typeof message.hash === 'string' && acceptsAnchor('data', message.hash)) {
        void copyShellLink(message.hash);
      }
      break;
    case 'copy_moment_link':
      if (store.boot?.type === 'motion' && typeof message.hash === 'string' && FILM_PLACE_FRAGMENT.test(message.hash)) {
        void copyShellLink(message.hash);
      }
      break;
    case 'host_sidebar':
      if (store.host?.sidebar !== null && store.host?.sidebar !== undefined && typeof message.show === 'boolean') {
        toHost({ openArtifacts: 'sidebar', show: message.show });
      }
      break;
    case 'film_place':
      // Retain the selected version and watch mode across reloads. The arrival frame is transient.
      if (reported !== null && location.hash !== reported && (reported || FILM_PLACE_FRAGMENT.test(location.hash))) {
        history.replaceState(history.state, '', location.pathname + location.search + reported);
      }
      break;
    case 'copy_sheet_link':
      if (store.boot?.type === 'sheets' && typeof message.page === 'string') {
        void copyShellLink('#' + new URLSearchParams({ page: message.page }).toString());
      }
      break;
    case 'sheet_page':
      if (store.boot?.type !== 'sheets') break;
      if (message.page !== null && typeof message.page !== 'string') break;
      {
        const hash = message.page ? '#' + new URLSearchParams({ page: message.page }).toString() : '';
        if (location.hash !== hash) history.replaceState(history.state, '', location.pathname + location.search + hash);
      }
      break;
    case 'design_page':
      if (store.boot?.type === 'design' && (message.page === null || typeof message.page === 'string')) {
        const hash = designShownFragment(message.page, message.hash);
        if (location.hash !== hash) history.replaceState(history.state, '', location.pathname + location.search + hash);
      }
      break;
    case 'doc_place':
      if (store.boot?.type === 'docs' && typeof message.hash === 'string' && DOC_FRAGMENT.test(message.hash)) {
        const url = new URL(location.href);
        url.searchParams.delete('tab');
        url.hash = message.hash;
        if (url.href !== location.href) history.replaceState(history.state, '', url);
      }
      break;
    case 'page_anchor':
      // The view a page shows by its fragment: the address follows, so a reload or a copied link opens it again.
      if ((store.boot?.type === 'page' || store.boot?.type === 'data') && typeof message.hash === 'string'
        && (message.hash === '' || acceptsAnchor(store.boot.type, message.hash)) && location.hash !== message.hash) {
        if (message.hash !== '' || acceptsAnchor(store.boot.type, location.hash)) history.replaceState(history.state, '', location.pathname + location.search + message.hash);
      }
      break;
    case 'current_slide': {
      if (store.boot?.type !== 'slides' || typeof message.hash !== 'string' || !SLIDE_FRAGMENT.test(message.hash)) break;
      const card = onBoardCard() && !embedRelay;
      // The inline fragment stays on the address, so a reload shows the inline view again. A card is one at any slide.
      if (location.hash !== message.hash && (card || !inlineView(store.boot, location.href, embedded))) {
        history.replaceState(history.state, '', message.hash);
      }
      if (card) window.parent.postMessage({ openArtifacts: 'embed_turn', hash: message.hash }, '*');
      break;
    }
    case 'cap_want':
      void brokerWant(message, pageOrigin, toPageCap);
      break;
    case 'cap':
      void brokerCall(message, event, toPageCap);
      break;
    case 'clipboard_write':
      clipboard?.start(message.id, message.types);
      break;
    case 'clipboard_data':
      clipboard?.data(message.id, message.items, message.error);
      break;
    case 'agent_target':
      onAgentTarget(message, toPage, agentTargetOffer() !== null, Object.values(agentWords()).some(Boolean));
      break;
    case 'files_changed_ok':
      if (filesTimer) clearTimeout(filesTimer);
      filesTimer = null;
      break;
    case 'frame_denied': {
      // From the frame's own window and origin only (checked in onMessage): the refusal page of its server.
      const reason = frameDeniedReason(message);
      if (reason) frameDenied(reason);
      break;
    }
    case 'chrome_report':
      // From the document the Shell is reloading away from: the new one answers the next `chrome_hello`.
      if (leaving) break;
      if (message.report && typeof message.report === 'object') {
        clearTimeout(readyTimer);
        readyTimer = undefined;
        hasReport = true;
        store.setReport(normalizeReport(message.report));
        // The page draws itself: the cover goes, unless it asks for a moment more before it is first shown
        // (`ready: false`, capped at CHROME_READY_TIMEOUT_MS).
        if (message.report.ready !== false || shown) showPage();
        else {
          store.setPageReady(false);
          coverTimer ??= setTimeout(showPage, CHROME_READY_TIMEOUT_MS);
        }
        if (helloOnFirstReport) {
          helloOnFirstReport = false;
          sendChromeHello();
        }
      }
      break;
    case 'chrome_export':
      exportState(message.request, message.state, message.reason);
      break;
    case 'chrome_rename':
      renameState(message.request, message.state);
      break;
    case 'translate_status':
      if (message.status && typeof message.status === 'object') onTranslateStatus(message.status, message.fresh === true);
      break;
    case 'translate_text':
      onTranslateText(message.id, message.texts);
      break;
    case 'devices':
      void onDevices(message, toPage);
      break;
    case 'sample_permission': {
      const id = message.id;
      void onSamplePermission(message.op, id, (state) => toPage({ openArtifacts: 'sample_permission_r', id, state }));
      break;
    }
    case 'sample_call':
      // A site's page: its inner shell hands this window the call, which only it can make with the viewer's key.
      onSampleCall(message, toPage);
      break;
    case 'media_call':
      // As sample: media is made in this window (the viewer's key, or the site's own source); the inner shell stores it.
      onMediaCall(message, toPage);
      break;
    case 'embed_size': {
      // An embedded page's height, for the page that embeds it or the canvas or slide that shows it as a live card.
      const said = pageEmbedOf(message);
      if (embedRelay) embedRelay.fromPage(message);
      else if (said && onBoardCard()) window.parent.postMessage(said, '*');
      break;
    }
    case 'embed_emit':
      // An embedded page's messages, for the page that embeds it (nothing outside an embed).
      embedRelay?.fromPage(message);
      break;
    case 'embed_part':
      passPart(message);
      break;
    case 'embed_escape':
      if (onBoardCard()) window.parent.postMessage({ openArtifacts: 'embed_escape' }, '*');
      break;
    case 'embed_frame':
    case 'embed_place':
    case 'embed_drop':
      // On a site, an artifact the page shows in one of its elements, which the Shell draws over it; never what a
      // document the Shell is reloading away from says as it goes (its embeds went with it).
      if (store.boot?.cloud && !leaving) overlays.fromPage(message);
      break;
    case 'chrome_exports': {
      const done = exportsWaiting.get(message.id);
      exportsWaiting.delete(message.id);
      const items = Array.isArray(message.items) ? message.items.filter((item) => item && typeof item.label === 'string') : [];
      done?.(items);
      break;
    }
    default:
      break;
  }
}

/**
 * The page's word on the part it was opened at: to the page that embeds the Shell, or to the canvas that shows it as a
 * live card.
 */
function passPart(message: unknown): void {
  const said = pageEmbedOf(message);
  if (said?.openArtifacts !== 'embed_part') return;
  partMissing = !said.found;
  if (embedRelay) return void embedRelay.fromPage(said);
  if (onBoardCard()) window.parent.postMessage(said, '*');
}

/** Whether a board shows this Shell in place of a link card. */
function onBoardCard(): boolean {
  const { barHidden, boot } = useShell.getState();
  return embedded && !viaView && barHidden && isBoardCard(location.href, location.ancestorOrigins?.[0], boot?.cloud?.portals);
}

/**
 * A whiteboard that shows this Shell in place of a link card (a framed Shell without its bar) hears the page's
 * offer of a private port, the same offer an embed on the board makes, so the person can connect the page to the
 * board. Whether the board answers on that port is the board's to decide.
 */
function relayBoardPort(event: MessageEvent): boolean {
  const data: unknown = event.data;
  if (typeof data !== 'object' || data === null || (data as { boardEmbed?: unknown }).boardEmbed !== 'port') return false;
  const port = event.ports[0];
  if (!frame || event.source !== frame.contentWindow || port === undefined) return true;
  // Only a board's own card hears it, never a page artifact that embeds this Shell.
  if (!onBoardCard() || embedRelay) {
    port.close();
    return true;
  }
  const want = (data as { want?: unknown }).want === true;
  window.parent.postMessage({ boardEmbed: 'port', ...(want ? { want: true } : {}) }, '*', [port]);
  return true;
}

/**
 * A site's Shell shown as an embed hears the site's Shell that draws it: the page's input (`embed_input`, on to the
 * page frame) and that Shell's theme (`host_hello`: the root and the page follow it, as a host's). It is no host: no
 * `shell_ready`, nothing of the host protocol.
 */
function fromEmbeddingShell(message: { openArtifacts: string }, origin: string): void {
  if (message.openArtifacts === 'embed_input') {
    embedRelay?.input(message, origin);
    return;
  }
  const hello = hostToShellOf(message);
  if (hello?.openArtifacts !== 'host_hello' || !hello.theme) return;
  const changed = hello.theme.scheme !== embedTheme?.scheme || hello.theme.accent !== embedTheme?.accent;
  embedTheme = hello.theme;
  pinHostTheme(document.documentElement, hello.theme);
  if (changed) sendChromeHello();
}

function onMessage(event: MessageEvent): void {
  if (relayBoardPort(event)) return;
  const message: unknown = adoptLegacyEnvelope(event.data);
  if (!isShellMessage(message)) return;
  if (frame && event.source === frame.contentWindow) {
    if (event.origin === pageOrigin) onPageMessage(message as PageToShell, event);
    return;
  }
  // The Shell of an artifact the page shows, drawn over it (on a site): heard only on this origin.
  if (overlays.fromOverlay(event.source, event.origin, message)) return;
  if (event.source !== window.parent || !embedded || viaView) return;
  if (useShell.getState().boot?.cloud) {
    // A trusted portal can display a site artifact and hears which one (`tellPortal`). It is never a host adapter.
    // Only the site's own Shell that shows this one as an embed is heard, and only for the input and its theme.
    if (embedRelay && event.origin === location.origin) fromEmbeddingShell(message, event.origin);
    return;
  }
  if (message.openArtifacts === 'embed_input') {
    embedRelay?.input(message, event.origin);
    return;
  }
  if (message.openArtifacts === 'goto') {
    const host = useShell.getState().host;
    if (!host || host.via !== 'frame' || event.origin !== host.origin) return;
    hostGoto(message.hash);
    return;
  }
  if (message.openArtifacts !== 'host_hello') return;
  const origin = event.origin;
  // Only from an origin a connected adapter declared; while none declared any, as before but without texts.
  void helloHosts().then(({ hosts, latest }) => {
    // A later hello's answer stands: this older one must not undo its theme or its verdict.
    if (!latest) return;
    const verdict = hostVerdict(origin, hosts);
    if (verdict === 'refused') {
      // Taken earlier while no list could be read: it gets nothing more.
      if (useShell.getState().host?.origin === origin) useShell.getState().setHost(null);
      return;
    }
    const host = hostOf(message, origin, verdict === 'declared');
    if (host) acceptHost(host);
  });
}

/** A command from the adapter of this top-level view (through the daemon): its host, declared by its connection. */
function onViewCommand(message: unknown): void {
  if (!isShellMessage(message)) return;
  if (message.openArtifacts === 'goto') {
    if (useShell.getState().host?.via === 'view') hostGoto(message.hash);
    return;
  }
  const host = hostOf(message, 'view', true, 'view');
  if (host) acceptHost(host);
}

/**
 * Shown as a live card, this window has nothing of its own to press: the keyboard it is given goes to the page, once the
 * page shows.
 */
export function passFocus(): void {
  if (!onBoardCard()) return;
  // Not while the focus is still on its way here, or the page is marked as having it without getting it.
  setTimeout(() => {
    const { activeElement } = document;
    if (!frame || !document.hasFocus() || (activeElement !== document.body && activeElement !== frame)) return;
    // The frame may still be marked from the last time the page had the keyboard: focusing it again would do nothing.
    frame.blur();
    frame.focus({ preventScroll: true });
  });
}

/**
 * A press in the page's frame is no event in this window: when the window
 * loses focus to the frame, the open menus and panels close.
 */
function onBlur(): void {
  setTimeout(() => {
    const active = document.activeElement;
    // Also a press in an embed drawn over the page (on a site).
    if ((frame && active === frame) || (active instanceof HTMLIFrameElement && embedLayer?.contains(active))) useShell.getState().closePopups();
  });
}

/** The page says leaving now loses work: the browser asks before the Shell unloads. */
function onBeforeUnload(event: BeforeUnloadEvent): void {
  if (!useShell.getState().report.leaveLosesWork) return;
  event.preventDefault();
  event.returnValue = '';
}

/** Tells the portal that frames a site's artifact which one it shows: on load, and when its title changes. */
function tellPortal(): () => void {
  const { boot } = useShell.getState();
  const portals = embedded ? boot?.cloud?.portals : undefined;
  if (!boot || !portals) return () => {};
  // Not every browser has `ancestorOrigins`.
  const targets = portalTargets(portals, location.ancestorOrigins?.[0]);
  let told: string | null = null;
  const tell = (): void => {
    const title = shownTitle(useShell.getState());
    if (title === told) return;
    told = title;
    const hello: ShellToHost = { openArtifacts: 'shell_hello', version: boot.version, protocol: HOST_PROTOCOL, artifact: boot.url, id: boot.id, title, type: boot.type };
    for (const origin of targets) window.parent.postMessage(hello, origin);
  };
  tell();
  return useShell.subscribe(tell);
}

/** Starts both protocols. Call once the boot is known; returns a function that stops them. */
export function startBridge(): () => void {
  const followPage = (): void => {
    if (useShell.getState().boot?.type === 'docs' && location.hash) command({ cmd: 'goto_doc', hash: location.hash });
    if (useShell.getState().boot?.type === 'sheets') {
      const page = new URLSearchParams(sheetPageFragment(location.hash).slice(1)).get('page');
      if (page) command({ cmd: 'goto_sheet', page });
    }
    if (useShell.getState().boot?.type === 'slides' && SLIDE_FRAGMENT.test(location.hash)) command({ cmd: 'goto_slide', hash: location.hash });
    if (useShell.getState().boot?.type === 'whiteboard' && ELEMENT_FRAGMENT.test(location.hash)) command({ cmd: 'goto_element', id: location.hash.slice('#element='.length) });
    if (useShell.getState().boot?.type === 'whiteboard' && GROUP_FRAGMENT.test(location.hash)) command({ cmd: 'goto_group', group: location.hash.slice('#group='.length) });
    if (useShell.getState().boot?.type === 'whiteboard' && BOARD_PAGE_FRAGMENT.test(location.hash)) command({ cmd: 'goto_board_page', page: location.hash.slice('#page-'.length) });
    if (acceptsAnchor(useShell.getState().boot?.type, location.hash)) command({ cmd: 'goto_anchor', hash: location.hash });
    if (useShell.getState().boot?.type === 'motion' && FILM_PLACE_FRAGMENT.test(location.hash)) command({ cmd: 'goto_moment', hash: location.hash });
    if (useShell.getState().boot?.type === 'design') {
      const cmd = gotoCommand('design', location.hash);
      if (cmd) command(cmd);
    }
  };
  window.addEventListener('hashchange', followPage);
  window.addEventListener('message', onMessage);
  window.addEventListener('blur', onBlur);
  window.addEventListener('focus', passFocus);
  window.addEventListener('beforeunload', onBeforeUnload);
  const boot = useShell.getState().boot;
  const hello: ShellToHost | null = boot && !boot.cloud
    ? { openArtifacts: 'shell_hello', version: boot.version, protocol: HOST_PROTOCOL, artifact: boot.url, id: boot.id, title: boot.title, type: boot.type }
    : null;
  // A view the adapter opened (top-level, or framed by a host that cannot be declared): the same protocol through the
  // daemon. A local Shell without a view channel greets its parent when framed. Site artifacts use neither channel.
  const stopView = boot && hello ? startViewChannel(boot.id, { onCommand: onViewCommand, onOpen: () => viewSend(hello) }) : null;
  viaView = stopView !== null;
  // Open before the hello goes: the embedding page answers it with its input. A site's Shell opens it only to the
  // site's own Shell (the parent on this origin) that draws it over a page.
  const cloud = !!boot?.cloud;
  embedRelay = embedChannelOpen(location.href, embedded, viaView, cloud, cloud && embedded && parentOnOwnOrigin(window))
    ? createEmbedRelay({
        toParent: (message, origin) => window.parent.postMessage(withLegacyEnvelope(message), origin),
        toPage,
      })
    : null;
  if (embedded && hello && !viaView) window.parent.postMessage(withLegacyEnvelope(hello), '*');
  // A site's embed greets that Shell, on this origin only (never `*`): it answers with the theme and the input.
  if (boot?.cloud && embedRelay) {
    const greeting: ShellToHost = { openArtifacts: 'shell_hello', version: boot.version, protocol: HOST_PROTOCOL, artifact: boot.url, id: boot.id, title: boot.title, type: boot.type };
    window.parent.postMessage(withLegacyEnvelope(greeting), location.origin);
  }
  const stopPortal = tellPortal();
  // Exports the page's server saved: the declared host hears where.
  setSavedFileListener((path) => void toHost({ openArtifacts: 'saved_file', path }));
  // Asks the page what language it is in, for the bar's Translate.
  const stopProbing = startProbing(() => loaded && !!frame?.contentWindow);
  // The page's save state: the host hears each change (a page that loads again starts with none).
  lastSaved = null;
  const stopSaved = useShell.subscribe((state, previous) => {
    if (state.report.saved !== previous.report.saved || state.report.leaveLosesWork !== previous.report.leaveLosesWork) tellSaved();
  });
  // An embed drawn over the page settles anew once the page shows, and once a dialog of the Shell's leaves it.
  const stopActive = useShell.subscribe((state, previous) => {
    if (state.pageReady !== previous.pageReady || pageBehindDialog(state) !== pageBehindDialog(previous)) overlays.relayout();
  });
  // Who has the artifact, for the page's button that hands it on: said again as it changes.
  let offered = JSON.stringify(agentWords());
  const tellOffer = (): void => {
    const now = JSON.stringify(agentWords());
    if (now === offered) return;
    offered = now;
    sendChromeHello();
  };
  const stopOffer = useShell.subscribe((state, previous) => {
    if (state.artifact === previous.artifact && state.boot === previous.boot && state.host === previous.host) return;
    tellOffer();
  });
  // Words with a time in them ("Synced … 5 minutes ago") read differently as it passes.
  const offerClock = setInterval(tellOffer, 60_000);
  return () => {
    clearInterval(offerClock);
    stopOffer();
    stopSaved();
    stopActive();
    stopProbing();
    stopPortal();
    stopView?.();
    viaView = false;
    embedRelay = null;
    embedTheme = null;
    overlays.dropAll();
    setSavedFileListener(null);
    window.removeEventListener('hashchange', followPage);
    window.removeEventListener('message', onMessage);
    window.removeEventListener('blur', onBlur);
    window.removeEventListener('focus', passFocus);
    window.removeEventListener('beforeunload', onBeforeUnload);
  };
}
