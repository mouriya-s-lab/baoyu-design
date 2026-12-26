/**
 * Link: the daemon's side of keeping published artifacts in step with cloud hosts.
 *
 * A published artifact keeps its folder: it becomes the working copy, and the host is the authority. The agent keeps
 * writing files there with its own tools; {@link LinkHub} watches the folder (and rescans after a tool wrote, on a
 * timer and when the host says files changed) and settles each path by comparing three etags: the working copy's,
 * the host's (`link.manifest`) and `base`, the last version both agreed on for that path (`ArtifactRecord.remote.base`):
 *
 * - only the working copy changed: pushed with `if_match` = the base etag (`null` for a new file);
 * - only the host changed: pulled into the working copy (atomically) and recorded as the person's edit, so the
 *   agent's next `Artifact read` lists it in `changed_files`;
 * - both changed (or a push is refused): the host's version goes to the path, the working copy's is kept under
 *   `_agent/conflicts/<path>`, and the owning session is told in its next tool result.
 *
 * Deletions follow the same rules. Only the paths `linkSynced` allows travel (no `.artifact.json`, no `history/`, nothing
 * the export zip leaves out), and `doc/` and `sheet/` (of a live artifact written only by the host's server) are pulled
 * as a read-only mirror, never pushed: what was written there on this computer (its page while the host was away) is
 * kept under `_agent/conflicts/` before the host's version replaces it. When the host cannot be reached the writes stay
 * in the working copy and the sync is retried with back-off.
 *
 * An artifact nobody changes costs its host nothing: a change in the folder and the rescan timer compare the folder with
 * `base` here first ({@link LinkHub.changedHere}), and the host is asked for its manifest only when something differs,
 * when it says that files changed, after its event stream was away, and every {@link SITE_CHECK_MS} in case an event was
 * missed. While the stream is down (a network that passes none) every rescan asks, as nothing else would tell.
 *
 * A pulled path counts as a person's edit (`changed_files`) when a `files` event named it, or when nothing explains
 * it otherwise: not when the agent's own forwarded call wrote it (a `link.call` is not echoed as an event), and never
 * for `comments.json` or the pictures of annotated comments under `_comments/` (comments reach the agent as wakes).
 *
 * Each remote has one event stream (`link.events`): `wake` goes to the wake router as a page's wake does (after a sync
 * when it names a picture of marks, so the file is in the working copy when the agent opens it), `files`
 * starts a sync, `artifact` renames or unlinks, `data-refresh` asks for a dashboard's live data to be run again here
 * (`data-refresh.ts` holds that rule). Each event is acknowledged once handled.
 *
 * All of this is for an artifact that is `live`. One this computer works on as a local copy (`ArtifactRemote.mode`) is
 * the business of {@link LocalCopies}: nothing here watches, rescans or asks for it, and a remote's stream is open only
 * while one of its artifacts is live. Without them ({@link LinkHub.useCopies}) every published artifact is live.
 */

import { agentMay } from './agent-session.ts';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, watch, type FSWatcher } from 'node:fs';
import { dirname, extname, sep } from 'node:path';
import {
  ANNOTATION_DIR,
  OpenArtifactsError,
  artifactUrl,
  linkSynced,
  serverWrittenPath,
  type ArtifactRecord,
  type ArtifactRemote,
  type CloudPublishMode,
  type CloudSettings,
  type LinkDeviceStart,
  type LinkEvent,
  type LinkHello,
  type LocalRefusal,
  type ReplicaMode,
  LINK_ROUTES,
  LINK_SHARE_SCOPE,
  type ShareRequest,
  type ShareView,
  type LinkAgentState,
  type LinkRequestState,
  type LinkUser,
  type WakeItemIds,
  wakeItemsOf,
  type LinkWrite,
  type OpenArtifactsSettings,
  type RemoteErrorCode,
  type WakeRequestItem,
  type WakeSender,
  type WakeThread,
  type LinkSiteType,
  type SiteTypeVisibility,
  SITE_TYPE_VISIBILITIES,
  TYPE_ID,
  siteTypePageOf,
  siteTypePagePath,
  type TypesPublishResponse,
  type TypesUnpublishResponse,
  TYPE_PUBLISHER_HEADER,
  headerOrLegacy,
  SITE_DISABLED,
  WEB_SHARE_DISABLED,
  sharingOf,
} from '@openartifactsai/protocol';
import { WorkspaceDirectory } from '@openartifactsai/protocol/workspace-files';
import { contentTitle } from './artifact-titles.ts';
import type { Inbox } from './inbox.ts';
import { FolderEtags, etagNow, etagOf } from './link-files.ts';
import { inside, writeFileAtomic } from './paths.ts';
import { tokenHash, type CloudPreset } from './preset.ts';
import {
  LinkClient,
  REMOTE_NAME,
  RemotesFile,
  checkHost,
  decodedHeader,
  insecureOrigin,
  insecureWarning,
  linkDevice,
  linkToken,
  parseLinkEvent,
  pollDeviceToken,
  remoteErrorCode,
  remoteNameFor,
  signedInAs,
  tokenFields,
  type StoredRemote,
} from './remote.ts';
import { sameJson } from './replica/about.ts';
import { isLocalCopy } from './replica/mode.ts';
import { sessionKeyOf, userEditsAfter, type ArtifactStore } from './store.ts';
import { fetchTypePackageAnswer } from './type-packages.ts';
import { PAGE_NO_SITE, typePublishRefusal, type TypeInfo } from './types.ts';
import type { PackedType } from './type-packages.ts';
import { UNOWNED_KEY, type WakeItem, type WakeResult } from './wake.ts';

/**
 * Actions that always run on the working copy, published or not: `check`, and the ones the host refuses because they
 * need this computer's disk or browser (`upload`, `snapshot`, `share`, Docs `duplicate`). Docs `import` is not here: it
 * writes `doc/`, which a live artifact's sync never pushes, so the host's refusal is passed on rather than losing the
 * import. A local copy runs every action here.
 */
const LOCAL_ACTIONS = new Set(['check', 'upload', 'snapshot', 'share', 'duplicate']);
/**
 * Rendering actions of a type that run on the working copy even when its store is the server's (decision 26: the host
 * never runs a browser): read-only, they draw or write files on this computer with its own headless Chrome and tools.
 * A sync brings the host's latest first ({@link LinkHub.freshen}). `snapshot` is local for every type
 * ({@link LOCAL_ACTIONS}); Motion stills are the type server's `stills` command on the folder, not an action.
 */
const LOCAL_RENDERS: Readonly<Record<string, ReadonlySet<string>>> = { docs: new Set(['export']) };
/** Actions forwarded to the host for a published artifact, whatever its type. */
const FORWARDED_ACTIONS = new Set(['context', 'asking', 'summary']);
/** Stores whose files only their server writes: every action of such a live artifact (but {@link LOCAL_ACTIONS}) is forwarded. */
const SERVER_STORES = new Set(['doc', 'workbook']);
/**
 * Syncs soon after an artifact's watch starts, ms after it. The OS arms a new watch in the background (FSEvents on
 * macOS): a write made in that moment is never reported, and without these it would wait for the rescan timer.
 */
const ARM_SYNC_MS: readonly number[] = [300, 1_500];
/** How long a host that says nothing is taken to have nothing new, ms: then its manifest is read anyway. */
const SITE_CHECK_MS = 10 * 60_000;
/** Largest batch of pushes in one `link.files` request, bytes before base64. */
const PUSH_BATCH_BYTES = 4 << 20;
/** Event ids remembered per remote, so a redelivered event is acknowledged but not handled twice. */
const HANDLED_KEEP = 2000;
/** How long request states gather before a site is told of them in one call, ms. */
const REPORT_DELAY_MS = 150;
/** Most request states in one `link.requests` call, and most kept for a remote that cannot be reached. */
const REPORT_BATCH = 200;
const REPORTS_KEEP = 1000;
/** How many times in a row telling a site may fail before what was kept for it is dropped. */
const REPORT_TRIES = 8;
/** How long a remote's answer to what it keeps of what this daemon says ({@link SiteKeeps}) is trusted, ms. */
const KEEPS_MS = 10 * 60_000;
/** How long changes of who can be woken gather before the sites are told, ms: a turn that ends often starts another. */
const AGENTS_DELAY_MS = 400;
/** How often it is worked out again with no change heard of, ms: a turn that was cut short runs out without a word. */
const AGENTS_RECHECK_MS = 60_000;
/** Most artifacts in one `link.agents` call. */
const AGENTS_BATCH = 200;

/** What a remote keeps of what this daemon says, by its `hello`: `link.requests`, `link.agents`, `skip` in `link.ack`. */
interface SiteKeeps {
  requests: boolean;
  agents: boolean;
  sync: boolean;
}

/** What a remote was told of who has its artifacts, and the call that says what changed since. */
interface AgentsSaid {
  /** The last word on each artifact the remote took ({@link agentWord}), by artifact id. */
  said: Map<string, string>;
  timer?: ReturnType<typeof setTimeout>;
  /** When `timer` fires, ms since the epoch. */
  due: number;
  busy: boolean;
  tries: number;
}

/** One string for a {@link LinkAgentState}, but its artifact: equal when it says the same. */
const agentWord = (agent: Omit<LinkAgentState, 'artifact'>): string => JSON.stringify([agent.name, agent.wakesIdle, agent.unowned === true, agent.opens === true, agent.newIn ?? null]);

/** The requests and threads of a wake event that carry an id, as {@link wakeItemsOf} reads them. */
function wakeIdsOf(event: Extract<LinkEvent, { type: 'wake' }>): WakeItemIds {
  const withId = (list: unknown): Array<{ id: string }> => (Array.isArray(list) ? list.filter((item): item is { id: string } => !!item && typeof item === 'object' && typeof (item as { id?: unknown }).id === 'string') : []);
  return { requests: withId(event.requests), threads: withId(event.threads) };
}
/** How long a path the agent wrote through `link.call` waits to be pulled as the agent's own, ms. */
const AGENT_PATH_MS = 60_000;
/** After a forwarded call, how long pulled paths no person's event names count as the agent's, ms. */
const AGENT_CALL_MS = 3000;
/** Pulled, but never a person's edit of the content. */
const NOT_AN_EDIT = new Set(['comments.json']);

/** The comments (`comments.json`) and their pictures (`_comments/`): they reach the agent as wakes, never as edits. */
const notAnEdit = (path: string): boolean => NOT_AN_EDIT.has(path) || path.startsWith(`${ANNOTATION_DIR}/`);

/** Whether a thread (as a wake carries it) has a message with a picture of marks. */
const threadHasPicture = (thread: unknown): boolean => {
  const messages = thread && typeof thread === 'object' ? (thread as WakeThread).messages : undefined;
  return Array.isArray(messages) && messages.some((m) => !!m && typeof m === 'object' && !!m.annotation && typeof m.annotation === 'object' && !!m.annotation.picture);
};

/**
 * Whether a wake from the site names a picture of marks (`_comments/<message id>/marked.png`): the agent is told to open
 * it in the working copy, so the working copy must have it before the agent hears of it.
 */
export function wakeNamesPicture(threads: readonly unknown[], requests: readonly unknown[]): boolean {
  return threads.some(threadHasPicture) || requests.some((r) => !!r && typeof r === 'object' && threadHasPicture((r as WakeRequestItem).comment));
}

const envMs = (name: string, fallback: number): number => {
  const value = Number(process.env[name]);
  return process.env[name] && Number.isFinite(value) && value >= 0 ? value : fallback;
};

/**
 * Whether a server-written path ({@link serverWrittenPath}) holds what a person or an agent wrote: a doc's manifest and
 * tabs, a workbook's log and what goes with it. Not the bookkeeping their server writes by itself when it opens them
 * (writing sessions, names of people, versions).
 */
const storeContent = (path: string): boolean => serverWrittenPath(path) && !path.startsWith('doc/history/') && !path.split('/').some((part) => part.startsWith('.'));

const message = (error: unknown): string => (error as Error)?.message ?? String(error);

/** A wake event's sender, when it is a well-formed non-owner (the owner sends with no `from`), else undefined. */
export function wakeSenderOf(value: unknown): WakeSender | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const { name, role } = value as { name?: unknown; role?: unknown };
  if (typeof name !== 'string' || !name.trim()) return undefined;
  if (role !== 'editor' && role !== 'commenter' && role !== 'viewer') return undefined;
  return { name: name.trim().slice(0, 80), role };
}

/** A path under `_agent/conflicts/` that is not taken yet. */
function conflictFile(root: string, path: string): string {
  const first = inside(root, `_agent/conflicts/${path}`);
  if (!existsSync(first)) return first;
  const ext = extname(first);
  const stem = first.slice(0, first.length - ext.length);
  for (let n = 2; ; n++) {
    const next = `${stem}.${n}${ext}`;
    if (!existsSync(next)) return next;
  }
}

/** What the CLI's `remote add` gets back to show the person. */
export interface SignInStart {
  name: string;
  host: string;
  user_code: string;
  verification_uri: string;
  verification_uri_complete: string;
  expires_in: number;
  /** Whether the approval page was opened in the browser. */
  opened: boolean;
  /** Said when the host is reached over plain http beyond this computer ({@link insecureWarning}). */
  warning?: string;
}

/** A device sign-in under way. */
interface SignInFlow {
  host: string;
  start: LinkDeviceStart;
  /** When the code runs out (ms). */
  expiresAt: number;
  abort: AbortController;
  done: Promise<LinkUser>;
  outcome: { user: LinkUser } | { error: OpenArtifactsError } | null;
}

/** The sync state of one published artifact (in memory). */
interface SyncState {
  watcher: FSWatcher | null;
  debounce: ReturnType<typeof setTimeout> | undefined;
  /** The debounced pass asks the host whatever the folder holds (not only when it differs from `base`). */
  ask: boolean;
  /** When the host's manifest was last read (ms), 0 before the first time. */
  askedAt: number;
  rescan: ReturnType<typeof setInterval> | undefined;
  /** The catch-up syncs after the watch starts ({@link ARM_SYNC_MS}). */
  arming: ReturnType<typeof setTimeout>[];
  retry: ReturnType<typeof setTimeout> | undefined;
  running: Promise<void> | null;
  again: boolean;
  attempt: number;
  /** Paths of the working copy not on the host yet. */
  pending: string[];
  lastError: string | null;
  /** {@link lastError} as a stable code. */
  lastCode: RemoteErrorCode | null;
  lastSyncAt: string | null;
  /** Paths the agent wrote on the host (an event by the agent, or its own `link.call`), until they are pulled: path -> until when (ms). */
  agentPaths: Map<string, number>;
  /** Paths a person's `files` event named, until they are pulled. */
  personPaths: Set<string>;
  /** Until when (ms) pulled paths no person's event names are the agent's (after a forwarded write). */
  agentUntil: number;
  /** The working copy's etags, each file read again only when it may have changed. */
  etags: FolderEtags;
}

/** The event stream of one remote. */
interface EventStream {
  abort: AbortController;
  connected: boolean;
  /** It was connected and went down since: the next connection asks what changed meanwhile. */
  away: boolean;
  attempt: number;
  lastError: string | null;
  /** {@link lastError} as a stable code. */
  lastCode: RemoteErrorCode | null;
}

/** What a status or a tool result says while a host cannot be reached. */
export function queuedNote(host: string): string {
  return `${host} cannot be reached now. Edits made in the folder are kept and queued on this computer, and they sync when it is back (open-artifacts remote status lists what is pending). Actions that run on the host (ArtifactData, ArtifactComments, a Docs or Sheets call) wait until then.`;
}

/** What `remote status` shows of one remote. */
export interface RemoteStatus {
  name: string;
  host: string;
  user: LinkUser | null;
  signedIn: boolean;
  connected: boolean;
  reachable: boolean;
  lastEventId: string | null;
  lastError: string | null;
  /** {@link lastError} as a stable code, `null` with it: what the Shell acts on (the text is for people). */
  code: RemoteErrorCode | null;
  /** Signed in and not connected, as nothing published there is live: it is asked only when a local copy syncs. */
  idle?: boolean;
  /** While the host cannot be reached: says plainly that edits are queued on this computer ({@link queuedNote}). */
  note?: string;
  /** The remote used when none is named (`sharing.defaultSite`, the older `cloud.default`, or the only one); absent when it is not. */
  default?: boolean;
  /** Added by an install-time preset (`OPEN_ARTIFACTS_REMOTE`, `preset.json`). */
  preset?: boolean;
  /** Reached over plain http beyond this computer: not encrypted. */
  insecure?: boolean;
  /**
   * A preset remote that is not signed in: the approval the person opens to sign this computer in (no browser is
   * opened for them). Absent while none is under way.
   */
  approval?: RemoteApproval;
  artifacts: RemoteArtifactStatus[];
}

/** A device sign-in waiting for the person, as {@link RemoteStatus.approval}. */
export interface RemoteApproval {
  user_code: string;
  verification_uri: string;
  verification_uri_complete: string;
  /** When the code runs out (ISO). */
  expires_at: string;
}

/** Automatic publishing as a whole, beside the remotes in `GET remotes` and `remote status`. */
export interface CloudStatus {
  /** The default remote's name, or `null` when there is none to use. */
  default: string | null;
  publish: CloudPublishMode;
  /** Artifacts waiting to be published by themselves (being published, or retried after a failure). */
  pending: AutoPublishStatus[];
}

/** One artifact automatic publishing has not got onto its site yet. */
export interface AutoPublishStatus {
  id: string;
  url: string;
  title: string;
  /** The remote it goes to, `null` when there is none. */
  remote: string | null;
  attempts: number;
  lastError: string | null;
  code: RemoteErrorCode | null;
  /** When it is tried again (ISO), while a retry waits. */
  nextAt: string | null;
}

/** The state of one artifact automatic publishing works on (in memory). */
interface AutoState {
  timer: ReturnType<typeof setTimeout> | undefined;
  running: Promise<void> | null;
  attempts: number;
  lastError: string | null;
  lastCode: RemoteErrorCode | null;
  nextAt: number | null;
  /** The agent was told about a failure (once). */
  told: boolean;
}

/** One published artifact in {@link RemoteStatus}: where it is, when it last synced, what waits, and why it failed. */
export interface RemoteArtifactStatus {
  id: string;
  url: string;
  title: string;
  view_url: string;
  syncedAt: string | null;
  lastSyncAt: string | null;
  pending: string[];
  lastError: string | null;
  /** {@link lastError} as a stable code, `null` with it. */
  code: RemoteErrorCode | null;
  /** Worked on here as a local copy: a sync takes `pending`, nothing pushes it at once (`replica/`). */
  mode?: 'local';
}

/** What an event of its site says of a local copy ({@link LocalCopies.heard}). */
export interface SiteNews {
  /** Files that changed there. */
  paths?: string[];
  /** The owner's agent changed them, not a person. */
  byAgent?: boolean;
  /** A page's capabilities, as its owner set them there. */
  capabilities?: Record<string, unknown>;
  /** The open stream said it, not a sync that is under way. */
  streamed: boolean;
}

/**
 * What the hub leaves to the local copies (`replica/service.ts`), and tells them. Every method takes a published
 * artifact's id or record.
 */
export interface LocalCopies {
  start(): void;
  close(): void;
  busy(): boolean;
  /** Why the published artifact cannot be a local copy, or `null`; its site is asked where that depends on it. */
  refusalNow(record: ArtifactRecord): Promise<LocalRefusal | null>;
  /** It was just published as a local copy under `title`; `zip`, which the site took, has what both sides agree on. */
  seed(record: ArtifactRecord, remote: ArtifactRemote, title: string, zip: Uint8Array): Promise<void>;
  /** Starts watching it. */
  track(id: string): void;
  /** It is no local copy any more: nothing is kept of its syncs. */
  forget(id: string): void;
  /** Syncs now; a failure is kept with its status. */
  syncNow(id: string): Promise<void>;
  /** Syncs so that the site's version is here, before the artifact leaves the site; throws when it cannot. */
  bringHome(record: ArtifactRecord): Promise<void>;
  /** A tool wrote into its folder. */
  wrote(id: string): void;
  /** What waits here, and why the last sync failed. */
  standing(id: string): Pick<RemoteArtifactStatus, 'lastSyncAt' | 'pending' | 'lastError' | 'code'>;
  /** The site `name` takes this computer's token (again). */
  signedIn(name: string): void;
  /** Its site says that it changed there. */
  heard(record: ArtifactRecord, news: SiteNews): void;
  /** A wake is about to be handed over: brings home what it names first. */
  beforeWake(record: ArtifactRecord, wake: { threads: readonly WakeThread[]; requests: readonly WakeRequestItem[] }, streamed: boolean): Promise<void>;
}

/** Options of {@link LinkHub}. */
export interface LinkHubOptions {
  store: ArtifactStore;
  inbox: Inbox;
  settings: () => OpenArtifactsSettings;
  /** Routes a comment thread or page request to the artifact's owner, as the Type API's wake does. */
  wake: (id: string, item: WakeItem) => Promise<WakeResult>;
  /** Keeps a request the person only prepared for the owner's next turn, as the Type API's staged wake does. */
  stage?: (id: string, request: WakeRequestItem) => WakeResult;
  /**
   * The items are about to be routed, and came from the remote `name`: whoever follows requests remembers it, and
   * tells that site where they stand ({@link LinkHub.requestState}).
   */
  fromSite?: (id: string, items: WakeItemIds, name: string) => void;
  /** Where everything the remote `name` sent stands now: said again when its stream connects (a restart, a site that was away). */
  sentFrom?: (name: string) => Array<{ artifactId: string } & Pick<LinkRequestState, 'id' | 'kind' | 'state'>>;
  /**
   * Who has a published artifact here and whether a message starts a turn there now: said to its site, whose pages
   * cannot tell a session that listens from one that was closed. Call {@link LinkHub.agentsChanged} when it may differ.
   */
  agentOf?: (record: ArtifactRecord) => Promise<Omit<LinkAgentState, 'artifact'>>;
  /**
   * The owner asked on the site `name` for the artifact's session, or with `fresh` an app with a new one, to be opened on
   * this computer, as {@link agentOf} said it can.
   */
  openAgent?: (record: ArtifactRecord, fresh: boolean, name: string) => Promise<void>;
  /** The artifact's folder as a zip, from its type server's archive. */
  archive: (record: ArtifactRecord) => Promise<Uint8Array>;
  /** Opens the sign-in page in this computer's browser; `null` never does. */
  browse: ((url: string) => boolean) | null;
  log: (line: string) => void;
  version: string;
  fetch?: typeof fetch;
  /**
   * Saves the person's change to the default site or to automatic publishing and makes it the settings in effect. The
   * daemon writes it to `sharing.defaultSite` and `sharing.autoShare` (`null` clears the default).
   */
  saveCloud?: (patch: { [K in keyof CloudSettings]?: CloudSettings[K] | null }) => void;
  /**
   * Where artifacts are published by themselves: the default site when it is a remote this computer is connected to
   * (`sites.ts`), else `null`. Unset: {@link LinkHub.defaultRemote}.
   */
  autoSite?: () => string | null;
  /** Plain http is allowed for any host (`OPEN_ARTIFACTS_REMOTE_INSECURE_HTTP=1`). */
  insecureHttp?: () => boolean;
  /** An automatic publish of the artifact failed (what {@link LinkHub.autoState} answers changed): its Share panel is told. */
  autoChanged?: (id: string) => void;
  /** Live data of published dashboards (`data-refresh.ts`): told of publishes, unpublishes and refresh requests. */
  data?: LinkDataHooks;
  /**
   * Why an artifact cannot go to a site at all (its type has no site support yet: a `page`), or `null`. Such an
   * artifact is never published, by hand or by itself.
   */
  localOnly?: (record: ArtifactRecord) => string | null;
  /**
   * Whether the artifact is a page (the built-in `page` type): it goes only to a site whose `hello` says
   * `features.pages`, and its declared capabilities travel by `link.capabilities` and the `artifact` event.
   */
  needsPages?: (record: ArtifactRecord) => boolean;
  /**
   * The artifact's type when it is a custom type a site runs once it is published there (`isSiteKindType`), else
   * null: such an artifact goes only to a site whose catalog has its type (the same uid). Automatic publishing leaves
   * it alone: its type goes to a site by the person's hand.
   */
  siteType?: (record: ArtifactRecord) => TypeInfo | null;
  /** Packs a type folder for a site (`packTypeBytes`: the `--for-share` checks first). */
  packType?: (type: TypeInfo, workspace: string | null) => Promise<PackedType>;
}

/** Why a site takes no published types: older, or its app and pages share one domain. */
const TYPES_NO_SITE = 'This site keeps no published types (it is older than this Open Artifacts, or it serves everything on one domain).';

/** How long `types.sites` waits for each site's list, ms (`OPEN_ARTIFACTS_SITE_TYPES_MS`: tests set a short one). */
const siteTypesMs = (): number => ((v) => (Number.isFinite(v) && v > 0 ? v : 5000))(Number(process.env.OPEN_ARTIFACTS_SITE_TYPES_MS));
/** The most types read from one site's list. */
const SITE_TYPES_MAX = 500;

/** One type a site listed, as read here ({@link siteTypeListed}), with its page on that site. */
export type SiteTypeListed = LinkSiteType & { page: string };

/** One remote's answer to {@link LinkHub.siteTypeLists}. */
export interface SiteTypeList {
  remote: string;
  host: string;
  types: SiteTypeListed[];
  error: string | null;
  code: 'unreachable' | 'timeout' | 'signed_out' | 'unsupported' | 'refused' | 'error' | null;
}

/** Someone else's words on one line: no control or direction characters, at most `max` characters. */
const plainText = (text: string, max: number): string => text.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g, ' ').slice(0, max);

/**
 * One entry of a site's `link.types.list`, read defensively (it is the site's, and its strings its publishers'): null
 * when its id is not a type id or its uid, name or version is missing. Strings are cut to a length a card can show;
 * the page address is made here from the remote's own address (`<origin>/t/<id>`), never taken from the site.
 */
export function siteTypeListed(value: unknown, host: string): SiteTypeListed | null {
  if (!value || typeof value !== 'object') return null;
  const v = value as Record<string, unknown>;
  const str = (x: unknown, max: number): string => (typeof x === 'string' ? plainText(x, max) : '');
  const strings = (x: unknown): string[] => (Array.isArray(x) ? x.filter((s): s is string => typeof s === 'string').slice(0, 50).map((s) => plainText(s, 200)) : []);
  if (typeof v.id !== 'string' || !TYPE_ID.test(v.id) || typeof v.uid !== 'string' || !v.uid || typeof v.name !== 'string' || typeof v.version !== 'string') return null;
  let origin: string;
  try {
    origin = new URL(host).origin;
  } catch {
    return null;
  }
  const page = origin + siteTypePagePath(v.id);
  if (!siteTypePageOf(page)) return null;
  const publisher = v.publisher && typeof v.publisher === 'object' ? (v.publisher as Record<string, unknown>) : {};
  return {
    id: v.id,
    uid: str(v.uid, 128),
    name: str(v.name, 200) || v.id,
    version: str(v.version, 64),
    description: str(v.description, 2000),
    visibility: (SITE_TYPE_VISIBILITIES as readonly unknown[]).includes(v.visibility) ? (v.visibility as SiteTypeVisibility) : 'private',
    publisher: { id: str(publisher.id, 100), name: typeof publisher.name === 'string' ? plainText(publisher.name, 200) : null },
    mine: v.mine === true,
    unpublished: v.unpublished === true,
    sha256: /^[0-9a-f]{64}$/.test(String(v.sha256)) ? String(v.sha256) : '',
    bytes: typeof v.bytes === 'number' && Number.isFinite(v.bytes) ? v.bytes : 0,
    capabilities: strings(v.capabilities),
    network: strings(v.network),
    createdAt: str(v.createdAt, 40),
    updatedAt: str(v.updatedAt, 40),
    page,
  };
}

/** {@link LinkHubOptions.data}. */
export interface LinkDataHooks {
  /** An artifact was published (by a person, an agent or by itself). */
  published(id: string): void;
  /** A page on the host asked for its live data to be refreshed (`queries`: dataset ids, else all). */
  requested(id: string, queries?: string[]): void;
  /** An artifact is no longer published (unpublished here, or removed on the host). */
  unpublished(record: ArtifactRecord): void;
}

/** A page record's declared capabilities, `{}` when it declares none. */
function capabilitiesOfRecord(record: ArtifactRecord): Record<string, unknown> {
  return record.capabilities && typeof record.capabilities === 'object' ? record.capabilities : {};
}

function isRecordValue(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/** How long after a create the first automatic publish is tried, ms (the tool's answer goes out first). */
const AUTO_FIRST_MS = 200;

/** Whether a remote's host is the origin `origin` (scheme, host and port). */
function sameOrigin(host: string, origin: string): boolean {
  try {
    return new URL(host).origin === new URL(origin).origin;
  } catch {
    return false;
  }
}

/** An action asked of the site of an artifact that is worked on here. */
const notOnSite = (record: ArtifactRecord): OpenArtifactsError =>
  new OpenArtifactsError('invalid_argument', `${artifactUrl(record.id)} is worked on as a local copy: its actions run on this computer, and a sync takes what they change to the site.`);

/** Links the daemon to its cloud remotes. */
export class LinkHub {
  readonly remotes = new RemotesFile();
  private readonly o: LinkHubOptions;
  private readonly clients = new Map<string, LinkClient>();
  private readonly streams = new Map<string, EventStream>();
  private readonly flows = new Map<string, SignInFlow>();
  private readonly syncs = new Map<string, SyncState>();
  private readonly handled = new Map<string, Set<string>>();
  private readonly autos = new Map<string, AutoState>();
  /** Preset remotes waiting for the person's approval, whose link the agent was told about (once per remote). */
  private readonly approvalsTold = new Set<string>();
  /** Preset remotes whose approval is being started (one device code at a time). */
  private readonly approvalsStarting = new Set<string>();
  /** Why the preset could not be applied, for `remote status` (no secret in it). */
  presetProblem: string | null = null;
  private presetRetry: ReturnType<typeof setTimeout> | undefined;
  private closed = false;
  /** Where requests stand that a site is yet to be told, by remote, then by artifact and item: the latest of each. */
  private readonly reports = new Map<string, Map<string, LinkRequestState>>();
  private readonly reportTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly reporting = new Set<string>();
  private readonly reportTries = new Map<string, number>();
  /** What a remote keeps of what this daemon says (its `hello`), and until when that answer is kept. */
  private readonly keeps = new Map<string, SiteKeeps & { until: number }>();
  /** Who has the published artifacts, as each connected remote was told. */
  private readonly agents = new Map<string, AgentsSaid>();
  /** Each remote's last `link.hello` (in memory, read again when stale or after a sign-in): what it offers this token. */
  private readonly hellos = new Map<string, { hello: LinkHello; at: number }>();
  /** One `link.hello` at a time per remote. */
  private readonly helloReads = new Map<string, Promise<LinkHello>>();
  /** The artifacts worked on here as local copies; `null`: every published artifact is live. */
  private copies: LocalCopies | null = null;
  /** The mode a published artifact starts in where both are possible. `live`: the event streams stay open too, as without local copies. */
  newMode: ReplicaMode = 'local';

  constructor(options: LinkHubOptions) {
    this.o = options;
  }

  /** Leaves the local copies to `copies`, before {@link start}: from then on new artifacts are published as ones. */
  useCopies(copies: LocalCopies): void {
    this.copies = copies;
  }

  /**
   * The mode an artifact published there starts in. A computer that signed in with a preset's token was set up with
   * nobody at it: what it makes is opened on the site, so it is live there.
   */
  private startMode(name: string): ReplicaMode {
    const remote = this.remotes.get(name);
    return remote?.presetToken && !remote.approved ? 'live' : this.newMode;
  }

  /** Whether the artifact is a local copy: nothing here syncs it. */
  private isCopy(record: Pick<ArtifactRecord, 'remote'> | null | undefined): boolean {
    return !!this.copies && isLocalCopy(record);
  }

  /** Whether the remote's event stream has something to say: one of its artifacts is live, or a new one would be. */
  private wantsStream(name: string): boolean {
    return !this.copies || this.newMode === 'live' || this.o.store.list().some((record) => record.remote?.name === name && !isLocalCopy(record));
  }

  /** Whether the remote's events come by its stream now. */
  streamOpen(name: string): boolean {
    return this.streams.get(name)?.connected === true;
  }

  /** Closes the remote's event stream when none of its artifacts is live any more. */
  dropIdleStream(name: string): void {
    const stream = this.streams.get(name);
    if (!stream || this.wantsStream(name)) return;
    stream.abort.abort();
    this.streams.delete(name);
  }

  private get retryMs(): number {
    return envMs('OPEN_ARTIFACTS_LINK_RETRY_MS', 1000);
  }

  /** How often the folders are compared with what was last synced, ms. */
  private get rescanMs(): number {
    return envMs('OPEN_ARTIFACTS_LINK_RESCAN_MS', 30_000);
  }

  private get siteCheckMs(): number {
    return envMs('OPEN_ARTIFACTS_LINK_SITE_CHECK_MS', SITE_CHECK_MS);
  }

  /** Back-off after `attempt` failures, with jitter: 1, 2, 4 ... times the base, at most 60 times it. */
  private backoff(attempt: number): number {
    const base = this.retryMs;
    const wait = Math.min(base * 2 ** attempt, base * 60);
    return Math.round(wait * (0.7 + Math.random() * 0.6));
  }

  /**
   * Connects the remotes and starts syncing what is published (nothing happens without a remote), after applying the
   * install-time `preset` (a remote to add, a token to sign in with); artifacts waiting to be published by themselves
   * are tried again.
   */
  start(preset: CloudPreset = {}): void {
    for (const [name, remote] of Object.entries(this.remotes.list())) if (remote.refreshToken) this.connect(name);
    for (const record of this.o.store.list()) {
      if (this.isCopy(record)) continue;
      if (record.remote) this.track(record.id);
      else if (record.autoPublish === 'pending') this.scheduleAuto(record.id, AUTO_FIRST_MS);
    }
    this.copies?.start();
    void this.applyPreset(preset, 0);
  }

  close(): void {
    this.closed = true;
    clearTimeout(this.presetRetry);
    for (const flow of this.flows.values()) flow.abort.abort();
    for (const stream of this.streams.values()) stream.abort.abort();
    for (const id of [...this.syncs.keys()]) this.untrack(id);
    for (const state of this.autos.values()) clearTimeout(state.timer);
    this.autos.clear();
    for (const timer of this.reportTimers.values()) clearTimeout(timer);
    this.reportTimers.clear();
    for (const state of this.agents.values()) clearTimeout(state.timer);
    this.agents.clear();
    this.copies?.close();
  }

  // ---- where requests from a site stand ------------------------------------------------------------------------------

  /** What the remote keeps of what this daemon says (`hello.features`); asked once in ten minutes. */
  private async keepsOf(name: string): Promise<SiteKeeps> {
    const known = this.keeps.get(name);
    if (known && known.until > Date.now()) return known;
    const { features } = await this.hello(name, 0);
    const keeps = { requests: features?.requests === 1, agents: features?.agents === 1, sync: features?.sync === 1, until: Date.now() + KEEPS_MS };
    this.keeps.set(name, keeps);
    return keeps;
  }

  /**
   * A request or comment thread the remote `name` sent here changed state: the site is told, so its pages show it.
   * The latest state of each is kept until the site has it; a site that cannot be reached is tried again, a few
   * times, and a site that keeps no such record is told nothing.
   */
  requestState(name: string, artifactId: string, item: Pick<LinkRequestState, 'id' | 'kind' | 'state'>): void {
    if (this.closed || !this.remotes.get(name)) return;
    let pending = this.reports.get(name);
    if (!pending) this.reports.set(name, (pending = new Map()));
    const key = `${artifactId}|${item.kind}:${item.id}`;
    pending.delete(key);
    pending.set(key, { artifact: artifactId, id: item.id, kind: item.kind, state: item.state });
    if (pending.size > REPORTS_KEEP) pending.delete(pending.keys().next().value!);
    // One of a local copy is said at its next sync ({@link reportHeld}), unless a stream is open anyway.
    if (this.streamOpen(name) || !this.isCopy(this.o.store.get(artifactId))) this.reportSoon(name, REPORT_DELAY_MS);
  }

  /** Whether the remote is yet to be told where requests of its local copies stand. */
  hasReports(name: string): boolean {
    return !!this.reports.get(name)?.size;
  }

  /** Tells the remote what waited for a sync; what it does not take waits for the next one. */
  async reportHeld(name: string): Promise<void> {
    if (this.hasReports(name)) await this.report(name);
  }

  private reportSoon(name: string, ms: number): void {
    if (this.closed || this.reportTimers.has(name)) return;
    const timer = setTimeout(() => {
      this.reportTimers.delete(name);
      void this.report(name);
    }, ms);
    timer.unref?.();
    this.reportTimers.set(name, timer);
  }

  /** Sends what {@link requestState} kept for the remote, one call at a time so the states arrive in order. */
  private async report(name: string): Promise<void> {
    const pending = this.reports.get(name);
    if (!pending?.size || this.closed) return;
    if (this.reporting.has(name)) return this.reportSoon(name, REPORT_DELAY_MS);
    this.reporting.add(name);
    const batch = [...pending.entries()].slice(0, REPORT_BATCH);
    try {
      if (!this.remotes.get(name) || !(await this.keepsOf(name)).requests) {
        pending.clear();
        return;
      }
      await this.client(name).requests(batch.map(([, state]) => state));
      // One that changed again while this was on its way stays, for the next call.
      for (const [key, state] of batch) if (pending.get(key) === state) pending.delete(key);
      this.reportTries.delete(name);
    } catch (error) {
      if (!this.wantsStream(name)) return;
      const tries = (this.reportTries.get(name) ?? 0) + 1;
      if (tries > REPORT_TRIES) {
        this.o.log(`link: ${name}: could not say where ${pending.size} request(s) stand: ${message(error)}`);
        pending.clear();
        this.reportTries.delete(name);
        return;
      }
      this.reportTries.set(name, tries);
      this.reporting.delete(name);
      return this.reportSoon(name, this.backoff(tries));
    } finally {
      this.reporting.delete(name);
    }
    if (pending.size) this.reportSoon(name, 0);
  }

  // ---- who gets what a site's pages send -----------------------------------------------------------------------------

  /**
   * Who has a published artifact, or whether its session can be woken, may have changed: each connected site is told
   * of what did, soon. One that is not connected is told of everything when it is ({@link runStream}).
   */
  agentsChanged(): void {
    if (!this.o.agentOf) return;
    for (const name of this.agents.keys()) this.sayAgentsSoon(name, AGENTS_DELAY_MS);
  }

  private sayAgentsSoon(name: string, ms: number): void {
    const state = this.agents.get(name);
    const due = Date.now() + ms;
    if (!state || this.closed || (state.timer && state.due <= due)) return;
    clearTimeout(state.timer);
    state.due = due;
    state.timer = setTimeout(() => {
      state.timer = undefined;
      void this.sayAgents(name, state);
    }, ms);
    state.timer.unref?.();
  }

  /** The remote's stream connected (again): it is told of every artifact published there, whatever it heard before. */
  private agentsConnected(name: string): AgentsSaid | null {
    if (!this.o.agentOf || this.closed) return null;
    clearTimeout(this.agents.get(name)?.timer);
    const state: AgentsSaid = { said: new Map(), due: 0, busy: false, tries: 0 };
    this.agents.set(name, state);
    this.sayAgentsSoon(name, 0);
    return state;
  }

  /** The stream `state` was made for ended: nothing is said until it is back, and the site shows the computer as away. */
  private agentsGone(name: string, state: AgentsSaid): void {
    clearTimeout(state.timer);
    if (this.agents.get(name) === state) this.agents.delete(name);
  }

  /** Tells the remote what changed since `state.said`, one call at a time. */
  private async sayAgents(name: string, state: AgentsSaid): Promise<void> {
    const current = (): boolean => !this.closed && this.agents.get(name) === state;
    if (state.busy) return this.sayAgentsSoon(name, AGENTS_DELAY_MS);
    state.busy = true;
    try {
      if (!(await this.keepsOf(name)).agents) return;
      for (;;) {
        if (!current()) return;
        const published = this.o.store.list().filter((record) => record.remote?.name === name && !this.isCopy(record));
        const ids = new Set(published.map((record) => record.id));
        // Unpublished: published again it is new to the site, which is told of it then.
        for (const id of state.said.keys()) if (!ids.has(id)) state.said.delete(id);
        const news: Array<{ agent: LinkAgentState; word: string }> = [];
        for (const record of published) {
          const agent = await this.o.agentOf!(record);
          const word = agentWord(agent);
          if (state.said.get(record.id) !== word) news.push({ agent: { artifact: record.id, ...agent }, word });
          if (news.length === AGENTS_BATCH) break;
        }
        if (!news.length) return this.sayAgentsSoon(name, AGENTS_RECHECK_MS);
        await this.client(name).agents(news.map((item) => item.agent));
        for (const { agent, word } of news) state.said.set(agent.artifact, word);
        state.tries = 0;
      }
    } catch (error) {
      if (!current()) return;
      if (++state.tries === REPORT_TRIES) this.o.log(`link: ${name}: could not say which agents can be woken: ${message(error)}`);
      this.sayAgentsSoon(name, Math.min(this.backoff(state.tries), AGENTS_RECHECK_MS));
    } finally {
      state.busy = false;
    }
  }

  /** Tells the remote who has these local copies here, just synced; a site that keeps no such record is told nothing. */
  async sayCopies(name: string, ids: string[]): Promise<void> {
    if (!this.o.agentOf || this.closed) return;
    try {
      const keeps = await this.keepsOf(name);
      if (!keeps.agents || !keeps.sync) return;
      const agents: LinkAgentState[] = [];
      for (const id of ids) {
        const record = this.o.store.get(id);
        if (record?.remote?.name === name && this.isCopy(record)) agents.push({ artifact: id, ...(await this.o.agentOf(record)), copy: true });
      }
      if (agents.length) await this.client(name).agents(agents);
    } catch (error) {
      this.o.log(`link: ${name}: could not say that ${ids.join(', ')} synced: ${message(error)}`);
    }
  }

  // ---- the default remote and presets --------------------------------------------------------------------------------

  /**
   * The remote used when none is named: the default site (`sharing.defaultSite`, or the older `cloud.default`) while it
   * is a remote that is not turned off, else the only remote that is not turned off, else `null`.
   */
  defaultRemote(): string | null {
    const sharing = sharingOf(this.o.settings());
    const names = Object.keys(this.remotes.list()).filter((name) => sharing.sites[name]?.enabled !== false);
    const chosen = sharing.defaultSite;
    if (chosen && names.includes(chosen)) return chosen;
    return names.length === 1 ? names[0]! : null;
  }

  /** Whether new artifacts are published by themselves (`sharing.autoShare`, or the older `cloud.publish`). */
  autoMode(): boolean {
    return sharingOf(this.o.settings()).autoShare === 'auto';
  }

  /** Where an artifact is published by itself: {@link LinkHubOptions.autoSite}, else the default remote. */
  private autoRemote(): string | null {
    return this.o.autoSite ? this.o.autoSite() : this.defaultRemote();
  }

  /**
   * Makes a remote the default the first time one is added, while no site is the default (a person's later choice is
   * never replaced): a site already chosen, the official one among them, stays.
   */
  private firstDefault(name: string): void {
    const sharing = sharingOf(this.o.settings());
    const chosen = sharing.defaultSite;
    if (chosen && (this.remotes.get(chosen) || sharing.sites[chosen])) return;
    this.o.saveCloud?.({ default: name });
  }

  /**
   * Applies the install-time preset (`preset.ts`): adds the preset remote once (as the default when none is chosen),
   * signs in with the preset token when it is not signed in, else starts the approval the person opens (no browser).
   * A host that cannot be reached is asked again with back-off. The token is never logged.
   */
  async applyPreset(preset: CloudPreset, attempt: number): Promise<void> {
    if (attempt === 0 && preset.warning) this.o.log(`link: preset: warning: ${preset.warning}`);
    if (!preset.remote || this.closed) return;
    let host: string;
    try {
      host = checkHost(preset.remote, { insecureHttp: preset.insecureHttp === true || this.o.insecureHttp?.() === true });
    } catch (error) {
      this.presetProblem = `OPEN_ARTIFACTS_REMOTE: ${message(error)}`;
      this.o.log(`link: preset: ${this.presetProblem}`);
      return;
    }
    let name = Object.entries(this.remotes.list()).find(([, remote]) => remote.host === host)?.[0];
    if (!name) {
      // Removed by the person after a preset added it: their change stands.
      if (this.remotes.presetAdded(host)) return;
      const taken = Object.keys(this.remotes.list());
      name = preset.name && REMOTE_NAME.test(preset.name) && !taken.includes(preset.name) ? preset.name : remoteNameFor(host, taken);
      this.remotes.addPreset(name, { host, user: null, accessToken: null, refreshToken: null, expiresAt: null, lastEventId: null, addedAt: new Date().toISOString(), preset: true });
      this.o.log(`link: added the preset remote ${name} (${host})${insecureOrigin(host) ? ` over plain http: ${insecureWarning(host)}` : ''}`);
      this.firstDefault(name);
    }
    const stored = this.remotes.get(name)!;
    if (stored.refreshToken) return;
    if (preset.token && stored.presetToken !== tokenHash(preset.token)) {
      let answer: Awaited<ReturnType<typeof linkToken>>;
      try {
        answer = await linkToken(host, { grant_type: 'refresh_token', refresh_token: preset.token }, this.o.fetch);
      } catch (error) {
        // Not reached (or it failed on its side): the token was not used up, so it is tried again later.
        this.presetProblem = `could not sign in to ${name} with the preset token: ${message(error)}`;
        this.o.log(`link: preset: ${this.presetProblem}`);
        if (!this.closed) {
          this.presetRetry = setTimeout(() => void this.applyPreset(preset, attempt + 1), this.backoff(attempt));
          this.presetRetry.unref?.();
        }
        return;
      }
      if (this.closed) return;
      this.remotes.patch(name, { presetToken: tokenHash(preset.token) });
      if ('token' in answer) {
        this.remotes.patch(name, { ...signedInAs(this.remotes.get(name), answer.token.user), ...tokenFields(answer.token) });
        this.presetProblem = null;
        this.o.log(`link: signed in to ${name} (${host}) with the preset token as ${answer.token.user.name || answer.token.user.id}`);
        this.connect(name);
        this.signedIn(name);
        return;
      }
      this.presetProblem = `the preset token for ${name} was refused (${answer.refused.error}): approve this computer instead`;
      this.o.log(`link: preset: ${this.presetProblem}`);
    }
    await this.ensureApproval(name);
  }

  /**
   * For a preset remote that is not signed in: a device sign-in under way whose link the person opens (`remote status`,
   * the Share panel, the agent's next tool result). Nothing is opened in a browser. Started again once a code ran out.
   */
  async ensureApproval(name: string): Promise<void> {
    const stored = this.remotes.get(name);
    if (!stored?.preset || stored.refreshToken || this.closed) return;
    const flow = this.flows.get(name);
    if ((flow && !flow.outcome && flow.expiresAt > Date.now()) || this.approvalsStarting.has(name)) return;
    this.approvalsStarting.add(name);
    try {
      await this.signIn(name, stored.host, { browse: false, insecureHttp: true });
    } catch (error) {
      if (!this.closed) this.o.log(`link: ${name}: could not start the approval: ${message(error)}`);
    } finally {
      this.approvalsStarting.delete(name);
    }
  }

  /** A remote got signed in: what waits to be published by itself goes now. */
  private signedIn(name: string): void {
    for (const record of this.o.store.list()) if (record.autoPublish === 'pending' && !record.remote) this.scheduleAuto(record.id, 0, true);
    this.approvalsTold.delete(name);
    this.copies?.signedIn(name);
  }

  /**
   * One-time notes for the agent's next tool result (any session): a preset site waiting for the person to approve
   * this computer, with the link to give them. Each is said once per daemon run.
   */
  notices(): string[] {
    const out: string[] = [];
    for (const [name, remote] of Object.entries(this.remotes.list())) {
      if (!remote.preset || remote.refreshToken || this.approvalsTold.has(name)) continue;
      const flow = this.flows.get(name);
      if (!flow || flow.outcome || flow.expiresAt <= Date.now()) {
        void this.ensureApproval(name);
        continue;
      }
      this.approvalsTold.add(name);
      out.push(
        `[Open Artifacts] This computer is set up to publish artifacts to ${remote.host} (${name}), but it is not signed in there yet. ` +
          `Ask the person to open ${flow.start.verification_uri_complete} and approve the code ${flow.start.user_code}; until then artifacts stay on this computer.`,
      );
    }
    return out;
  }

  /** Changes the cloud settings a person chose (`remote default`, `remote auto`, the Share panel). */
  setCloud(patch: { default?: string | null; publish?: CloudPublishMode }): CloudStatus {
    if (patch.default !== undefined && patch.default !== null && !this.remotes.get(patch.default)) {
      throw new OpenArtifactsError('not_found', `No remote ${patch.default}.`, { fix: 'open-artifacts remote list shows the remotes.' });
    }
    if (patch.publish !== undefined && patch.publish !== 'auto' && patch.publish !== 'manual') throw new OpenArtifactsError('invalid_argument', 'publish is "auto" or "manual".');
    // The only remote is the default whatever the setting says (`defaultRemote`): clearing could not hold, so it is
    // refused with what does what the person wants instead. With several, clearing holds: publish then asks which one,
    // and automatic publishing has nowhere to go until one is chosen (`remote status` says so).
    const names = Object.keys(this.remotes.list());
    if (patch.default === null && names.length === 1) {
      throw new OpenArtifactsError('invalid_argument', `${names[0]} is the only remote, so it is always the default: publishing without --remote uses it.`, {
        fix: `To stop new artifacts going there by themselves: open-artifacts remote auto off. To stop using the site: open-artifacts remote remove ${names[0]}.`,
      });
    }
    const was = this.autoMode();
    this.o.saveCloud?.({ ...(patch.default !== undefined ? { default: patch.default } : {}), ...(patch.publish ? { publish: patch.publish } : {}) });
    if (patch.publish) this.o.log(`link: publishing new artifacts ${patch.publish === 'auto' ? 'automatically' : 'by hand only'}`);
    if (!was && this.autoMode()) for (const record of this.o.store.list()) if (record.autoPublish === 'pending' && !record.remote) this.scheduleAuto(record.id, 0, true);
    if (was && !this.autoMode()) {
      for (const state of this.autos.values()) clearTimeout(state.timer);
      this.autos.clear();
    }
    return this.cloudStatus();
  }

  /** {@link CloudStatus}. */
  cloudStatus(): CloudStatus {
    const name = this.defaultRemote();
    const target = this.autoRemote();
    const pending = this.o.store
      .list()
      .filter((record) => record.autoPublish === 'pending' && !record.remote)
      .map((record) => {
        const state = this.autos.get(record.id);
        return {
          id: record.id,
          url: artifactUrl(record.id),
          title: record.title,
          remote: target,
          attempts: state?.attempts ?? 0,
          lastError: state?.lastError ?? null,
          code: state?.lastError ? (state.lastCode ?? 'error') : null,
          nextAt: state?.nextAt ? new Date(state.nextAt).toISOString() : null,
        };
      });
    return { default: name, publish: this.autoMode() ? 'auto' : 'manual', pending };
  }

  // ---- publishing by itself -------------------------------------------------------------------------------------------

  /**
   * A new artifact was made (an agent's create, the home page, adopt of a folder). With automatic publishing on, it is
   * marked to be published and the publish starts in the background; `true` then (the tool says so). Never throws.
   */
  created(record: ArtifactRecord): boolean {
    if (!this.autoMode() || !sharingOf(this.o.settings()).enabled || record.remote || record.autoPublish || this.o.localOnly?.(record) || this.o.siteType?.(record)) return false;
    try {
      this.o.store.update(record.id, { autoPublish: 'pending', updatedAt: record.updatedAt });
    } catch {
      return false;
    }
    this.scheduleAuto(record.id, AUTO_FIRST_MS);
    return true;
  }

  /** Waits to be published by itself (the tool result's note). */
  autoPending(record: ArtifactRecord): boolean {
    return record.autoPublish === 'pending' && !record.remote && this.autoMode();
  }

  /**
   * Where an artifact waiting to be published by itself stands, for the Share panel: the remote it goes to (`null`:
   * none to go to), and the last failure, if the last try failed. `null` when it is not waiting.
   */
  autoState(record: ArtifactRecord): { remote: string | null; lastError: string | null; code: string | null } | null {
    if (!this.autoPending(record)) return null;
    const state = this.autos.get(record.id);
    return { remote: this.autoRemote(), lastError: state?.lastError ?? null, code: state?.lastError ? (state.lastCode ?? 'error') : null };
  }

  /** Where an artifact waiting to be published goes, for the tool's note: the default remote's host, or `null`. */
  autoTarget(): string | null {
    const name = this.autoRemote();
    return name ? (this.remotes.get(name)?.host ?? null) : null;
  }

  private scheduleAuto(id: string, delay: number, reset = false): void {
    if (this.closed) return;
    let state = this.autos.get(id);
    if (!state) this.autos.set(id, (state = { timer: undefined, running: null, attempts: 0, lastError: null, lastCode: null, nextAt: null, told: false }));
    if (reset) state.attempts = 0;
    if (state.running) return;
    clearTimeout(state.timer);
    state.nextAt = Date.now() + delay;
    state.timer = setTimeout(() => void this.autoPublish(id), delay);
    state.timer.unref?.();
  }

  /** One automatic publish of an artifact; a failure is kept, told to the agent once, and tried again with back-off. */
  private async autoPublish(id: string): Promise<void> {
    const state = this.autos.get(id);
    if (!state || state.running || this.closed) return;
    const record = this.o.store.get(id);
    if (!record || record.remote || record.autoPublish !== 'pending' || !this.autoMode() || this.o.localOnly?.(record) || this.o.siteType?.(record)) {
      this.autos.delete(id);
      return;
    }
    state.nextAt = null;
    state.running = (async () => {
      const name = this.autoRemote();
      try {
        if (!name) throw new OpenArtifactsError('not_found', 'There is no site to publish to.', { fix: 'Add one: open-artifacts remote add <name> <https://host>, or choose the default with open-artifacts remote default <name>.' });
        await this.publish(record, name);
        this.o.store.update(id, { autoPublish: null, updatedAt: this.o.store.get(id)?.updatedAt ?? record.updatedAt });
        this.o.log(`link: published ${id} to ${name} by itself`);
        this.autos.delete(id);
      } catch (error) {
        state.attempts++;
        state.lastError = message(error);
        state.lastCode = remoteErrorCode(error);
        this.o.log(`link: publishing ${id} by itself failed (attempt ${state.attempts}): ${state.lastError}`);
        const fresh = this.o.store.get(id);
        if (fresh && !state.told) {
          state.told = true;
          const where = name ? (this.remotes.get(name)?.host ?? name) : 'the cloud';
          this.tell(
            fresh,
            `[Open Artifacts] "${fresh.title}" (${artifactUrl(id)}) could not be published to ${where} yet: ${state.lastError} It stays on this computer (view_url is the local address) and is tried again by itself; open-artifacts remote status shows how it stands. Nothing for you to do unless the person asks.`,
          );
        }
        // A site that does not run this artifact (a page on an older site) refuses it every time: no retry until the
        // daemon starts again (the site may be updated by then).
        // Nor while sharing to the web, or that site, is turned off: the person turns it on again, and the next start
        // (or the next sign-in) tries it.
        const code = (error as OpenArtifactsError).code;
        if (code === 'unsupported' || code === WEB_SHARE_DISABLED || code === SITE_DISABLED) {
          // Kept without a timer, so the failure can still be shown; a later start or sign-in tries again.
          state.nextAt = null;
          this.o.autoChanged?.(id);
          return;
        }
        this.o.autoChanged?.(id);
        if (!this.closed && this.autos.get(id) === state) {
          const wait = this.backoff(state.attempts - 1);
          state.nextAt = Date.now() + wait;
          state.timer = setTimeout(() => void this.autoPublish(id), wait);
          state.timer.unref?.();
        }
      }
    })().finally(() => {
      state.running = null;
    });
    await state.running;
  }

  /** The client of a remote; throws `not_found` when there is no such remote. */
  client(name: string): LinkClient {
    if (!this.remotes.get(name)) throw new OpenArtifactsError('not_found', `No remote ${name}.`, { fix: 'open-artifacts remote list shows the remotes; open-artifacts remote add <name> <https://host> adds one.' });
    let client = this.clients.get(name);
    if (!client) this.clients.set(name, (client = new LinkClient({ name, remotes: this.remotes, ...(this.o.fetch ? { fetch: this.o.fetch } : {}) })));
    return client;
  }

  /** Whether the remote answered its last call (true until a call fails to reach it). */
  reachable(name: string): boolean {
    return !this.clients.get(name)?.offline;
  }

  /** While the artifact's host cannot be reached: a note that edits are queued on this computer ({@link queuedNote}). */
  offlineNote(record: ArtifactRecord): string | null {
    return record.remote && !this.isCopy(record) && !this.reachable(record.remote.name) ? queuedNote(record.remote.host) : null;
  }

  /** Whether something is still to be pushed (the daemon then stays up). */
  busy(): boolean {
    for (const state of this.syncs.values()) if (state.pending.length || state.running) return true;
    return this.copies?.busy() === true;
  }

  // ---- signing in ----------------------------------------------------------------------------------------------------

  /**
   * Starts a device sign-in for remote `name` at `host`; the daemon polls in the background. The approval page opens in
   * this computer's browser unless `browse` is false (the Shell shows the link itself).
   */
  async signIn(name: string, rawHost: unknown, options: { browse?: boolean; insecureHttp?: boolean } = {}): Promise<SignInStart> {
    if (!REMOTE_NAME.test(name)) throw new OpenArtifactsError('invalid_argument', 'A remote name is letters, digits, - and _ (at most 32), like work.');
    const host = checkHost(rawHost, { insecureHttp: options.insecureHttp === true || this.o.insecureHttp?.() === true });
    const have = this.remotes.get(name);
    if (have && have.host !== host) throw new OpenArtifactsError('conflict', `The remote ${name} is ${have.host}.`, { fix: `Remove it first (open-artifacts remote remove ${name}), or choose another name.` });
    this.flows.get(name)?.abort.abort();
    const start = await linkDevice(host, { client: { name: 'Open Artifacts daemon', harness: 'open-artifacts', version: this.o.version } }, this.o.fetch);
    // Closed while the host answered: nothing polls after the daemon stops.
    if (this.closed) throw new OpenArtifactsError('timeout', 'The daemon is stopping.');
    const abort = new AbortController();
    const flow: SignInFlow = { host, start, expiresAt: Date.now() + start.expires_in * 1000, abort, outcome: null, done: Promise.resolve({ id: '', name: '' }) };
    flow.done = pollDeviceToken(host, start, { signal: abort.signal, ...(this.o.fetch ? { fetch: this.o.fetch } : {}) }).then(
      (token) => {
        // Cancelled while the approving answer was on its way: nothing is kept.
        if (abort.signal.aborted) {
          flow.outcome = { error: new OpenArtifactsError('timeout', 'The sign-in was given up.') };
          throw flow.outcome.error;
        }
        const existing = this.remotes.get(name);
        const remote: StoredRemote = {
          ...(existing?.host === host ? existing : {}),
          host,
          lastEventId: existing?.host === host ? existing.lastEventId : null,
          addedAt: existing?.addedAt ?? new Date().toISOString(),
          ...signedInAs(existing?.host === host ? existing : null, token.user),
          ...tokenFields(token),
          approved: true,
        };
        this.remotes.set(name, remote);
        // A new token: what it may do (its scopes) is read again.
        this.hellos.delete(name);
        this.o.log(`link: signed in to ${name} (${host}) as ${token.user.name || token.user.id}`);
        const client = this.clients.get(name);
        if (client) {
          client.offline = false;
          client.lastError = null;
          client.lastCode = null;
        }
        this.connect(name);
        this.firstDefault(name);
        this.signedIn(name);
        flow.outcome = { user: token.user };
        return token.user;
      },
      (error: unknown) => {
        const failure = error instanceof OpenArtifactsError ? error : new OpenArtifactsError('error', message(error));
        flow.outcome = { error: failure };
        throw failure;
      },
    );
    flow.done.catch(() => undefined);
    this.flows.set(name, flow);
    const opened = options.browse !== false && this.o.browse ? this.o.browse(start.verification_uri_complete) : false;
    return {
      name,
      host,
      user_code: start.user_code,
      verification_uri: start.verification_uri,
      verification_uri_complete: start.verification_uri_complete,
      expires_in: start.expires_in,
      opened,
      ...(insecureOrigin(host) ? { warning: insecureWarning(host) } : {}),
    };
  }

  /** Waits up to `ms` for a sign-in: `done` with the user, or `pending`; a refusal or a code that ran out is thrown. */
  async signInResult(name: string, ms: number): Promise<{ status: 'done'; user: LinkUser } | { status: 'pending' }> {
    const flow = this.flows.get(name);
    if (!flow) throw new OpenArtifactsError('not_found', `No sign-in to ${name} is under way.`, { fix: `open-artifacts remote add ${name} <https://host>` });
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([flow.done.catch(() => undefined), new Promise((done) => (timer = setTimeout(done, ms)))]);
    } finally {
      clearTimeout(timer);
    }
    if (!flow.outcome) return { status: 'pending' };
    if (this.flows.get(name) === flow) this.flows.delete(name);
    if ('error' in flow.outcome) throw flow.outcome.error;
    return { status: 'done', user: flow.outcome.user };
  }

  /**
   * Stops a sign-in under way (the person cancelled it): the daemon stops polling and keeps nothing. `cancelled` is
   * false when none was under way (it ended, or never started). A remote already signed in is left as it is.
   */
  cancelSignIn(name: string): { name: string; cancelled: boolean } {
    const flow = this.flows.get(name);
    if (!flow) return { name, cancelled: false };
    this.flows.delete(name);
    flow.abort.abort();
    return { name, cancelled: !flow.outcome };
  }

  /**
   * Forgets a remote. Artifacts published there are refused unless `force`, which leaves them local only. When automatic
   * publishing was on and no site is left to take it (the removed one was the default and no other is), it is turned
   * off, saved as the person's choice (so a preset's `auto` does not turn it back on), and `autoPublishOff` says so:
   * otherwise the next site connected would start receiving every new artifact without anyone deciding it.
   */
  removeRemote(name: string, force: boolean): { removed: string; unlinked: string[]; autoPublishOff?: true; default?: string | null } {
    if (!this.remotes.get(name)) throw new OpenArtifactsError('not_found', `No remote ${name}.`);
    const published = this.o.store.list().filter((record) => record.remote?.name === name);
    if (published.length && !force) {
      throw new OpenArtifactsError('conflict', `${published.length} artifact${published.length === 1 ? ' is' : 's are'} published to ${name}: ${published.map((r) => r.id).join(', ')}.`, {
        fix: `Unpublish ${published.length === 1 ? 'it' : 'them'} first (open-artifacts unpublish <id>), or pass --force to keep ${published.length === 1 ? 'it' : 'them'} local only.`,
      });
    }
    for (const record of published) {
      this.untrack(record.id);
      this.o.store.update(record.id, { remote: null, updatedAt: record.updatedAt });
      this.copies?.forget(record.id);
    }
    this.flows.get(name)?.abort.abort();
    this.flows.delete(name);
    this.streams.get(name)?.abort.abort();
    this.streams.delete(name);
    this.clients.delete(name);
    this.handled.delete(name);
    this.approvalsTold.delete(name);
    this.hellos.delete(name);
    this.remotes.remove(name);
    if (sharingOf(this.o.settings()).defaultSite === name) this.o.saveCloud?.({ default: null });
    const left = this.defaultRemote();
    if (this.autoMode() && !left) {
      this.setCloud({ publish: 'manual' });
      return { removed: name, unlinked: published.map((r) => r.id), autoPublishOff: true, default: null };
    }
    return { removed: name, unlinked: published.map((r) => r.id), default: left };
  }

  /** The remotes, without their tokens, and what each syncs. */
  status(): RemoteStatus[] {
    const records = this.o.store.list();
    const chosen = this.defaultRemote();
    return Object.entries(this.remotes.list()).map(([name, remote]) => {
      const client = this.clients.get(name);
      const stream = this.streams.get(name);
      // The stream's failure first, then the last call's, then a remote with no tokens.
      const failure: [string, RemoteErrorCode] | null = stream?.lastError
        ? [stream.lastError, stream.lastCode ?? 'error']
        : client?.lastError
          ? [client.lastError, client.lastCode ?? 'error']
          : remote.refreshToken
            ? null
            : [`not signed in to ${name}`, 'signed_out'];
      return {
        name,
        host: remote.host,
        user: remote.user,
        signedIn: !!remote.refreshToken,
        connected: !!stream?.connected,
        reachable: !client?.offline,
        lastEventId: remote.lastEventId,
        lastError: failure?.[0] ?? null,
        code: failure?.[1] ?? null,
        ...(client?.offline ? { note: queuedNote(remote.host) } : {}),
        ...(remote.refreshToken && !stream && !this.wantsStream(name) ? { idle: true } : {}),
        ...(name === chosen ? { default: true } : {}),
        ...(remote.preset ? { preset: true } : {}),
        ...(insecureOrigin(remote.host) ? { insecure: true } : {}),
        ...this.approvalOf(name, remote),
        artifacts: records
          .filter((record) => record.remote?.name === name)
          .map((record) => this.artifactStatusOf(record, record.remote!)),
      };
    });
  }

  /** A preset remote's approval under way, as {@link RemoteStatus.approval}; one is started when none is. */
  private approvalOf(name: string, remote: StoredRemote): { approval?: RemoteApproval } {
    if (!remote.preset || remote.refreshToken) return {};
    const flow = this.flows.get(name);
    if (!flow || flow.outcome || flow.expiresAt <= Date.now()) {
      void this.ensureApproval(name);
      return {};
    }
    return {
      approval: {
        user_code: flow.start.user_code,
        verification_uri: flow.start.verification_uri,
        verification_uri_complete: flow.start.verification_uri_complete,
        expires_at: new Date(flow.expiresAt).toISOString(),
      },
    };
  }

  // ---- publishing ----------------------------------------------------------------------------------------------------

  /** Whether the person lets the agent publish to `name` (`sharing.sites.<name>.agentMayPublish`, or the older `remotes.<name>.agentMayPublish`). */
  agentMayPublish(name: string): boolean {
    return agentMay('publish', name, this.o.settings());
  }

  /**
   * Why nothing new may go to the remote `name` now, or `null`: this computer shares nothing to the web
   * (`sharing.enabled: false`), or the site is turned off (`sharing.sites.<name>.enabled: false`). What is published
   * there already keeps syncing, and can be taken off.
   */
  publishRefusal(name: string): OpenArtifactsError | null {
    const sharing = sharingOf(this.o.settings());
    if (!sharing.enabled) {
      return new OpenArtifactsError(WEB_SHARE_DISABLED, 'Sharing to the web is turned off on this computer (sharing.enabled is false).', {
        status: 403,
        fix: 'The person turns it on: open-artifacts config set sharing.enabled true.',
      });
    }
    if (sharing.sites[name]?.enabled === false) {
      return new OpenArtifactsError(SITE_DISABLED, `The site ${name} is turned off on this computer.`, {
        status: 403,
        fix: `The person turns it on in the settings (Sharing), or runs open-artifacts site enable ${name}.`,
      });
    }
    return null;
  }

  /**
   * Forgets this computer's sign-in to the remote `name` (its tokens; the site cannot be told, Link has no revoke): the
   * remote stays, and so does what is published there, which waits to sync until the next sign-in. `false` when it was
   * not signed in.
   */
  signOut(name: string): boolean {
    const stored = this.remotes.get(name);
    if (!stored) throw new OpenArtifactsError('not_found', `No remote ${name}.`);
    this.cancelSignIn(name);
    this.streams.get(name)?.abort.abort();
    this.streams.delete(name);
    this.clients.delete(name);
    this.hellos.delete(name);
    if (!stored.refreshToken && !stored.accessToken) return false;
    this.remotes.patch(name, { accessToken: null, refreshToken: null, expiresAt: null, user: null, changesCursor: undefined, handledEvents: undefined });
    this.o.log(`link: signed out of ${name} (${stored.host})`);
    return true;
  }

  /** A device sign-in to `name` waiting for the person's approval, or `null`. */
  pendingSignIn(name: string): { user_code: string; verification_uri: string; verification_uri_complete: string; expires_at: string } | null {
    const flow = this.flows.get(name);
    if (!flow || flow.outcome || flow.expiresAt <= Date.now()) return null;
    return {
      user_code: flow.start.user_code,
      verification_uri: flow.start.verification_uri,
      verification_uri_complete: flow.start.verification_uri_complete,
      expires_at: new Date(flow.expiresAt).toISOString(),
    };
  }

  /** What the remote says this account has (`capabilities` in `link.hello`; `null` when it says nothing). */
  async helloCapabilities(name: string): Promise<unknown> {
    const hello = (await this.hello(name, 0)) as unknown as { capabilities?: unknown };
    return hello && typeof hello === 'object' && 'capabilities' in hello ? (hello.capabilities ?? null) : null;
  }

  /**
   * The name the site gives itself in its last `link.hello` (`site.name`, which a host may send), cut to one line of
   * at most 80 characters; `null` when none was read or it gives none.
   */
  helloSiteName(name: string): string | null {
    const site = (this.hellos.get(name)?.hello as { site?: { name?: unknown } } | undefined)?.site;
    const raw = typeof site?.name === 'string' ? plainText(site.name, 80).trim() : '';
    return raw || null;
  }

  /**
   * The remote's `link.hello`, read again when it is older than `maxAgeMs` (one read at a time); kept in memory, but for
   * whether it takes Docs and Sheets, which is kept with the remote.
   */
  hello(name: string, maxAgeMs = 5 * 60_000, timeoutMs?: number): Promise<LinkHello> {
    const kept = this.hellos.get(name);
    if (kept && Date.now() - kept.at < maxAgeMs) return Promise.resolve(kept.hello);
    let reading = this.helloReads.get(name);
    if (!reading) {
      const client = this.client(name);
      reading = client
        .json<LinkHello>(LINK_ROUTES.hello, timeoutMs ? { timeoutMs } : {})
        .then((hello) => {
          const remote = this.remotes.get(name);
          if (remote) this.hellos.set(name, { hello, at: Date.now() });
          const stores = hello.features?.stores === 1;
          if (remote && stores !== (remote.stores === true)) this.remotes.patch(name, { stores: stores ? true : undefined });
          return hello;
        })
        .finally(() => this.helloReads.delete(name));
      this.helloReads.set(name, reading);
    }
    return reading;
  }

  /**
   * What this computer may do about sharing on the remote, as its last `link.hello` says (`null` when none was read):
   * whether the site has `link.share` (`features.share`), and whether this computer's token has the `share` scope.
   */
  shareAccess(name: string): { offered: boolean; scoped: boolean } | null {
    const kept = this.hellos.get(name)?.hello;
    if (!kept) return null;
    // A host from before `scopes` was said: `link` only.
    const scopes = Array.isArray(kept.scopes) ? kept.scopes : ['link'];
    return { offered: kept.features?.share === 1, scoped: scopes.includes(LINK_SHARE_SCOPE) };
  }

  /** Whether the remote's site takes Docs and Sheets from the local copies here (`features.stores`), as it said last. */
  offersStores(name: string): boolean {
    const kept = this.hellos.get(name)?.hello;
    return kept ? kept.features?.stores === 1 : this.remotes.get(name)?.stores === true;
  }

  /** The same, asked again when it said so longer than `maxAgeMs` ago. */
  async takesStores(name: string, maxAgeMs: number): Promise<boolean> {
    return (await this.hello(name, maxAgeMs)).features?.stores === 1;
  }

  /** Forgets the remote's last `link.hello` (a refusal said this computer's token is not what it said). */
  forgetHello(name: string): void {
    this.hellos.delete(name);
  }

  /** `GET link.share`: the published artifact's sharing on its site. */
  shareView(record: ArtifactRecord, timeoutMs?: number): Promise<ShareView> {
    if (!record.remote) throw new OpenArtifactsError('not_found', `${artifactUrl(record.id)} is not published to a site.`);
    return this.client(record.remote.name).shareView(record.id, timeoutMs ? { timeoutMs } : {});
  }

  /** `POST link.share`: changes the published artifact's sharing on its site; the site's refusals as it said them. */
  changeShare(record: ArtifactRecord, change: Omit<ShareRequest, 'id'>): Promise<ShareView> {
    if (!record.remote) throw new OpenArtifactsError('not_found', `${artifactUrl(record.id)} is not published to a site.`);
    return this.client(record.remote.name).changeShare({ ...change, id: record.id });
  }

  /**
   * Whether the remote's site takes library folders from this computer (`hello.features.folders`) and its token may
   * change them (the `share` scope), from the last `hello` kept; `null` when none is kept.
   */
  folderAccess(name: string): { offered: boolean; scoped: boolean } | null {
    const kept = this.hellos.get(name)?.hello;
    if (!kept) return null;
    const scopes = Array.isArray(kept.scopes) ? kept.scopes : ['link'];
    return { offered: kept.features?.folders === 1, scoped: scopes.includes(LINK_SHARE_SCOPE) };
  }

  /** The Link client of a remote, for the folders shared there from this computer (`folder-shares.ts` in the daemon). */
  foldersClient(name: string): Pick<LinkClient, 'putFolder' | 'stopFolder' | 'folderShareView' | 'changeFolderShare'> {
    const client = this.client(name);
    if (!client.signedIn()) throw new OpenArtifactsError('unauthorized', `This computer is not signed in to ${name}.`, { status: 401, fix: `open-artifacts site login ${name}` });
    return client;
  }

  /** How one published artifact syncs, as {@link status} lists it, or `null` when it is not published. */
  artifactStatus(id: string): RemoteArtifactStatus | null {
    const record = this.o.store.get(id);
    return record?.remote ? this.artifactStatusOf(record, record.remote) : null;
  }

  private artifactStatusOf(record: ArtifactRecord, remote: ArtifactRemote): RemoteArtifactStatus {
    const state = this.syncs.get(record.id);
    return {
      id: record.id,
      url: artifactUrl(record.id),
      title: record.title,
      view_url: remote.url,
      syncedAt: remote.syncedAt,
      ...(this.copies && isLocalCopy(record)
        ? { ...this.copies.standing(record.id), mode: 'local' as const }
        : { lastSyncAt: state?.lastSyncAt ?? null, pending: state?.pending ?? [], lastError: state?.lastError ?? null, code: state?.lastError ? (state.lastCode ?? 'error') : null }),
    };
  }

  /**
   * Publishes an artifact to a remote: its zip goes to `link.import` under its own id, and the record remembers where
   * it went (`remote`), with `base` from what the host took. The working copy syncs from then on: at once as a live one,
   * or from time to time as a local copy, which is what it becomes unless it cannot be one ({@link LocalCopies}).
   */
  async publish(record: ArtifactRecord, name: string, o: { withType?: boolean; partOfFolder?: boolean } = {}): Promise<ArtifactRecord> {
    const localOnly = this.o.localOnly?.(record);
    if (localOnly) throw new OpenArtifactsError('unsupported', localOnly, { fix: 'Keep it on this computer for now; open it here with Artifact {action: "open"}.' });
    if (record.remote) {
      if (record.remote.name === name) return record;
      throw new OpenArtifactsError('conflict', `${artifactUrl(record.id)} is published to ${record.remote.name} already.`, { fix: 'Unpublish it first (open-artifacts unpublish <id>).' });
    }
    const refused = this.publishRefusal(name);
    if (refused) throw refused;
    const client = this.client(name);
    if (!client.signedIn()) throw new OpenArtifactsError('unauthorized', `not signed in to ${name}`, { fix: `Sign in again: open-artifacts remote add ${name} ${client.host}` });
    const page = this.o.needsPages?.(record) === true;
    // A site that does not run pages (older, or single-origin) would refuse the type: say why here instead.
    if (page && (await client.hello()).features?.pages !== 1) {
      throw new OpenArtifactsError('unsupported', PAGE_NO_SITE, { fix: `Keep it on this computer for now; it can go to ${client.host} once that site is updated.` });
    }
    // A custom type: the site's catalog must have it (the same uid); `withType` publishes it there first.
    const custom = this.o.siteType?.(record) ?? null;
    let typeError: OpenArtifactsError | null = null;
    if (custom) {
      if ((await client.hello()).features?.types !== 1) {
        throw new OpenArtifactsError('unsupported', `${TYPES_NO_SITE} An artifact of the type ${custom.id} stays on this computer.`, { fix: `Keep it on this computer for now; it can go to ${client.host} once that site takes published types.` });
      }
      const uid = record.typeUid ?? custom.uid;
      if (custom.uid && record.typeUid && record.typeUid !== custom.uid) {
        throw new OpenArtifactsError('type_mismatch', `${artifactUrl(record.id)} was made with another type ${custom.id} (uid ${record.typeUid}) than the one on this computer (uid ${custom.uid}).`);
      }
      if (o.withType) typeError = await this.withType(client, custom, uid, name, record.owner?.workspace ?? null);
    }
    const zip = await this.o.archive(record);
    let imported;
    try {
      imported = await client.import(zip, {
        id: record.id, type: record.type, title: record.title,
        ...(record.manualTitleSource !== undefined ? { manualTitle: '1' } : {}),
        ...(o.partOfFolder ? {} : { useDefaultFolder: '1' }),
      });
    } catch (error) {
      const code = (error as OpenArtifactsError).code;
      if (custom && typeError && (code === 'type_missing' || code === 'not_granted' || code === 'type_mismatch')) throw typeError;
      if (custom && (code === 'type_missing' || (code === 'not_granted' && /unpublished/.test((error as Error).message)))) {
        throw new OpenArtifactsError(code, `${(error as Error).message} The artifact was not published.`, {
          fix: `Publish the type first: open-artifacts types publish ${custom.id} --remote ${name}; or publish both at once: open-artifacts publish ${record.id} --remote ${name} --with-type.`,
        });
      }
      if (code === 'type_missing' || code === 'type_mismatch') throw error;
      if ((error as OpenArtifactsError).code === 'conflict' || (error as OpenArtifactsError).status === 409) {
        // An artifact this person unpublished there (in their trash) is replaced: what is left is one still published
        // (from another computer) or someone else's.
        throw new OpenArtifactsError('conflict', `${client.host} already has an artifact with the id ${record.id} that is still published there or is not yours: it could not be published there.`, {
          fix: 'If it is this artifact published from another computer, unpublish it there first (one you unpublished is replaced when you publish it again); otherwise publish a copy (Duplicate) instead.',
        });
      }
      throw error;
    }
    const base = Object.fromEntries(Object.entries(imported.files ?? {}).map(([path, file]) => [path, file.etag]));
    const remote: ArtifactRemote = { name, host: client.host, url: imported.url || `${client.host}/a/${record.id}`, base, syncedAt: new Date().toISOString() };
    // A page's capabilities are in its `.artifact.json`, which the zip carries: the host took them as they are.
    if (page) remote.capabilities = capabilitiesOfRecord(record);
    // The host titles it from its content (a doc's name) when the content has a title: the record follows.
    const hostTitle = typeof imported.title === 'string' ? imported.title.trim().slice(0, 200) : '';
    // It is on the site by now, whatever comes: one that does not say whether it takes it has it live.
    if (this.copies && this.startMode(name) === 'local' && (await this.copies.refusalNow({ ...record, remote }).catch(() => 'site')) === null) {
      remote.mode = 'local';
      // Without them a sync takes the contents both sides agree on as unknown: a conflict at worst.
      await this.copies.seed(record, remote, hostTitle || record.title, zip).catch((error: unknown) => this.o.log(`link: ${record.id}: could not keep what was published: ${message(error)}`));
    }
    const next = this.o.store.update(record.id, { remote, updatedAt: record.updatedAt, ...(hostTitle && hostTitle !== record.title ? { title: hostTitle } : {}) });
    this.o.log(`link: published ${record.id} to ${name} (${remote.url})`);
    this.track(record.id);
    // New to the site, even when it was published there a moment ago.
    this.agents.get(name)?.said.delete(record.id);
    if (this.isCopy(next)) void this.sayCopies(name, [record.id]);
    else {
      this.agentsChanged();
      if (!this.streams.has(name)) this.connect(name);
    }
    this.o.data?.published(record.id);
    return next;
  }

  /**
   * `publish --with-type`: the type goes to the site first, unless the site has it already (the same uid, listed, and
   * the same version or someone else's). A new one is published with `link` visibility: it is not listed to the
   * site's members, and the artifact runs it. Answers the refusal of the type's publish when there was one (the
   * artifact's import is still tried: a site may have the type where this person cannot list it), else null.
   */
  private async withType(client: LinkClient, type: TypeInfo, uid: string | null, name: string, workspace: string | null): Promise<OpenArtifactsError | null> {
    const listed = (await client.typesList()).types.find((t) => t.id === type.id);
    if (listed && listed.uid === uid && !listed.unpublished && (listed.version === type.version || !listed.mine)) return null;
    try {
      await this.publishType(type, name, listed ? undefined : 'link', workspace);
      return null;
    } catch (error) {
      if (error instanceof OpenArtifactsError && (error.code === 'not_granted' || error.code === 'conflict')) return error;
      throw error;
    }
  }

  /**
   * `open-artifacts types publish`: a type of this computer packed (the `--for-share` checks) and sent to a site's
   * catalog (`link.types.import`). `visibility` is for a new type (default `private`) or to change it.
   */
  async publishType(type: TypeInfo, name: string, visibility?: SiteTypeVisibility, workspace: string | null = null): Promise<TypesPublishResponse> {
    const refusal = typePublishRefusal(type);
    if (refusal) throw new OpenArtifactsError('invalid_argument', refusal);
    if (!this.o.packType) throw new OpenArtifactsError('unsupported', 'This daemon cannot pack types.');
    const client = this.client(name);
    if (!client.signedIn()) throw new OpenArtifactsError('unauthorized', `not signed in to ${name}`, { fix: `Sign in again: open-artifacts remote add ${name} ${client.host}` });
    if ((await client.hello()).features?.types !== 1) throw new OpenArtifactsError('unsupported', TYPES_NO_SITE, { fix: `Keep the type on this computer; ${client.host} takes it once that site is updated.` });
    const packed = await this.o.packType(type, workspace);
    const result = await client.typesImport(packed.bytes, visibility);
    this.o.log(`link: published the type ${type.id} ${result.type.version} to ${name} (${result.change}, visibility ${result.type.visibility}, sha256 ${result.type.sha256})`);
    return { ...result, remote: name, host: client.host };
  }

  /**
   * `types install https://<site>/t/<id>`: the type's package from that site. Through the remote of that exact origin
   * when this computer is signed in to one (the Link's `types.archive`, as that person), else from the site's public
   * address without credentials (a `link` type on a site that allows public access). Refusals say what to do; a 404 is
   * "no such type, or not shared with you" (the site answers both the same).
   */
  async siteTypePackage(origin: string, id: string, maxBytes: number): Promise<{ bytes: Uint8Array; publisher: string | null; remote: string | null }> {
    const name = Object.entries(this.remotes.list()).find(([, remote]) => sameOrigin(remote.host, origin) && !!remote.refreshToken)?.[0] ?? null;
    const shared = `There is no type ${id} on ${origin}, or it is not shared with you.`;
    if (name) {
      try {
        const got = await this.client(name).typesArchive(id, maxBytes);
        return { ...got, remote: name };
      } catch (error) {
        const status = (error as OpenArtifactsError).status;
        if (status === 404) throw new OpenArtifactsError('not_found', shared, { status, fix: `Check the address, or ask its publisher to share it with you (visibility site or link).` });
        if (status === 403) throw new OpenArtifactsError('not_granted', `${origin} does not let you download ${id}.`, { status, fix: 'Ask a site admin or the type\'s publisher.' });
        throw error;
      }
    }
    const address = `${origin}/api/open-artifacts.types.package?${new URLSearchParams({ id })}`;
    const signIn = `open-artifacts remote add <name> ${origin}`;
    try {
      const got = await fetchTypePackageAnswer(address, { maxBytes });
      // A site from before the rename names the publisher in `x-open-artifact-type-publisher`.
      return { bytes: got.bytes, publisher: decodedHeader(headerOrLegacy(got.headers, TYPE_PUBLISHER_HEADER)), remote: null };
    } catch (error) {
      const status = (error as OpenArtifactsError).status;
      if (status === 401) throw new OpenArtifactsError('unauthorized', `${origin} asks you to sign in to download ${id}.`, { status, fix: `Sign in to that site from this computer (${signIn}), then install again.` });
      if (status === 403) throw new OpenArtifactsError('not_granted', `${origin} does not let you download ${id}.`, { status, fix: 'Ask a site admin or the type\'s publisher.' });
      if (status === 404) throw new OpenArtifactsError('not_found', shared, { status, fix: `If it is shared with you, sign in to that site from this computer (${signIn}) and install again.` });
      throw error;
    }
  }

  /**
   * The home page's `types.sites`: the types each remote lists to this person (`link.types.list`), asked of every remote
   * at once, each within `timeoutMs`. Each answers on its own: a remote this computer is not signed in to, one that
   * cannot be reached, is older (no `types.list`), refuses or is too slow is its own entry with the reason in plain
   * words and no types. What a site sends is read defensively ({@link siteTypeListed}); delisted types are left out.
   * `only`: that one remote (the home page's Retry of one site).
   */
  async siteTypeLists(o: { only?: string | null; timeoutMs?: number } = {}): Promise<SiteTypeList[]> {
    const timeoutMs = o.timeoutMs ?? siteTypesMs();
    return Promise.all(
      Object.entries(this.remotes.list())
        .filter(([name]) => !o.only || name === o.only)
        .map(async ([name, remote]): Promise<SiteTypeList> => {
        const entry = (types: SiteTypeListed[], error: string | null, code: SiteTypeList['code']): SiteTypeList => ({ remote: name, host: remote.host, types, error, code });
        if (!remote.refreshToken) return entry([], `This computer is not signed in to ${remote.host}: open-artifacts remote add ${name} ${remote.host} signs in again.`, 'signed_out');
        const abort = new AbortController();
        let timer: ReturnType<typeof setTimeout> | undefined;
        const late = new Promise<'late'>((done) => {
          timer = setTimeout(() => {
            abort.abort();
            done('late');
          }, timeoutMs);
        });
        try {
          // The request's own limit is a little longer: this one decides. The losing promise is caught, not thrown.
          const asked = this.client(name).typesList({ signal: abort.signal, timeoutMs: timeoutMs + 1000 });
          asked.catch(() => undefined);
          const got = await Promise.race([asked, late]);
          if (got === 'late') return entry([], `${remote.host} did not answer within ${Math.round(timeoutMs / 1000)} seconds. Try again later.`, 'timeout');
          const listed = Array.isArray((got as { types?: unknown } | null)?.types) ? (got as { types: unknown[] }).types : [];
          const types: SiteTypeListed[] = [];
          for (const value of listed.slice(0, SITE_TYPES_MAX)) {
            const type = siteTypeListed(value, remote.host);
            if (type && !type.unpublished) types.push(type);
          }
          return entry(types, null, null);
        } catch (error) {
          if (abort.signal.aborted) return entry([], `${remote.host} did not answer within ${Math.round(timeoutMs / 1000)} seconds. Try again later.`, 'timeout');
          const e = error as OpenArtifactsError;
          if (e?.status === 404 || e?.code === 'not_found' || e?.code === 'unsupported') return entry([], `${remote.host}: ${TYPES_NO_SITE}`, 'unsupported');
          const code = remoteErrorCode(error);
          if (code === 'unreachable') return entry([], `${remote.host} cannot be reached now. Try again later.`, 'unreachable');
          if (code === 'signed_out') return entry([], `This computer is not signed in to ${remote.host} any more: open-artifacts remote add ${name} ${remote.host} signs in again.`, 'signed_out');
          return entry([], `${remote.host} did not list its types: ${plainText(e?.message ?? String(error), 300)}`, code === 'refused' ? 'refused' : 'error');
        } finally {
          clearTimeout(timer);
        }
      }),
    );
  }

  /** `open-artifacts types unpublish`: delisted on the site while artifacts use it, else removed. */
  async unpublishType(id: string, name: string): Promise<TypesUnpublishResponse> {
    const client = this.client(name);
    if (!client.signedIn()) throw new OpenArtifactsError('unauthorized', `not signed in to ${name}`, { fix: `Sign in again: open-artifacts remote add ${name} ${client.host}` });
    if ((await client.hello()).features?.types !== 1) throw new OpenArtifactsError('unsupported', TYPES_NO_SITE);
    const result = await client.typesUnpublish(id);
    this.o.log(`link: unpublished the type ${id} from ${name} (${result.removed ? 'removed' : `delisted: ${result.artifacts} artifact(s) use it`})`);
    return { ...result, remote: name, host: client.host };
  }

  /** Once local again, a page's HTML may still have the name that the site's library name superseded. */
  localName(id: string): Pick<ArtifactRecord, 'manualTitleSource'> {
    const record = this.o.store.require(id);
    const from = this.o.needsPages?.(record) ? 'index.html' : this.o.siteType?.(record)?.titleFrom;
    if (!from) return {};
    try {
      const name = contentTitle(new WorkspaceDirectory(this.o.store.authorizedRoot(record)), from);
      return { manualTitleSource: name === record.title ? undefined : name ?? null };
    } catch {
      // The folder may have gone away. Still detach the local record when the site removes its copy.
      return {};
    }
  }

  /** Takes an artifact off its host: a last sync brings the host's version home, then the record is local only. */
  async unpublish(record: ArtifactRecord): Promise<ArtifactRecord> {
    if (!record.remote) throw new OpenArtifactsError('invalid_argument', `${artifactUrl(record.id)} is not published.`);
    const client = this.client(record.remote.name);
    if (this.isCopy(record)) await this.copies!.bringHome(record);
    else await this.syncNow(record.id);
    const state = this.syncs.get(record.id);
    if (state?.lastError) throw new OpenArtifactsError('connect_failed', `Could not bring the host's version home first: ${state.lastError}`, { fix: 'Try again once the host is reachable.' });
    await client.unpublish(record.id);
    this.untrack(record.id);
    this.o.log(`link: unpublished ${record.id} from ${record.remote.name}`);
    // The person took it off: automatic publishing never puts it back.
    const next = this.o.store.update(record.id, { remote: null, autoPublish: 'off', updatedAt: record.updatedAt, ...this.localName(record.id) });
    this.copies?.forget(record.id);
    this.dropIdleStream(record.remote.name);
    this.o.data?.unpublished(next);
    return next;
  }

  // ---- forwarding ----------------------------------------------------------------------------------------------------

  /** Whether an action on this artifact runs on the host instead of the local type server. */
  forwards(record: ArtifactRecord, type: TypeInfo | null, action: string): boolean {
    if (!record.remote || this.isCopy(record) || LOCAL_ACTIONS.has(action) || this.renders(record, type, action)) return false;
    if (action.startsWith('open-artifacts.comments.') || action.startsWith('open-artifacts.db.')) return true;
    if (FORWARDED_ACTIONS.has(action)) return true;
    return !!type?.store && SERVER_STORES.has(type.store);
  }

  /** Whether an action on a published artifact renders its working copy here (`snapshot`, Docs `export`). */
  renders(record: ArtifactRecord, type: TypeInfo | null, action: string): boolean {
    return !!record.remote && !this.isCopy(record) && (action === 'snapshot' || (!!type && LOCAL_RENDERS[type.id]?.has(action) === true));
  }

  /**
   * Brings a published artifact's working copy up to date before it is rendered here: a sync now (or the one under
   * way). `note` is null when it is current; else it says what is drawn is the working copy as it is, which may miss
   * the latest changes made on the host (unreachable, signed out, a failed sync). `reload`: the type's store is its
   * server's (Docs, Sheets), which the local type server keeps in memory: it must be reopened to read the pull.
   */
  async freshen(record: ArtifactRecord, type: TypeInfo | null): Promise<{ note: string | null; reload: boolean }> {
    const remote = record.remote;
    if (!remote || this.isCopy(record)) return { note: null, reload: false };
    if (!this.syncs.has(record.id)) this.track(record.id);
    await this.syncNow(record.id);
    // A server store (doc/, sheet/) is read once by the local type server: it reads the pulled files anew.
    const reload = !!type?.store && SERVER_STORES.has(type.store);
    const failed = this.syncs.get(record.id)?.lastError ?? (this.reachable(remote.name) ? null : `${remote.host} is not reachable`);
    if (!failed) return { note: null, reload };
    const note = `Rendered the working copy on this computer as it is: it could not be brought up to date with ${remote.host} (${failed}), so changes made there since the last sync may be missing.`;
    return { note, reload };
  }

  /** The site is authoritative even when the rename starts on this computer. No offline, local-only success. */
  async rename(record: ArtifactRecord, title: string): Promise<void> {
    const { id, remote } = record;
    if (!remote) throw new OpenArtifactsError('invalid_argument', 'This artifact is not published.');
    if (this.isCopy(record)) throw notOnSite(record);
    if (!this.syncs.has(id)) this.track(id);
    const client = this.client(remote.name);
    const result = await client.rename({ id, title, expectedTitle: record.title }).catch((error: unknown) => {
      if (error instanceof OpenArtifactsError && error.code === 'not_found') {
        throw new OpenArtifactsError('unsupported', 'The site could not find the artifact or does not support renaming it over Link. Open the site to rename it.');
      }
      throw error;
    });
    if (!result?.title || typeof result.title !== 'string') throw new OpenArtifactsError('server_failed', 'The site did not confirm the new name.');
    // A running pass may already have read a manifest with the old title. Request another pass to pull the
    // acknowledged name and any changed files, even on hosts that do not echo this computer's own writes.
    const current = this.o.store.require(id);
    if (current.remote?.name !== remote.name) throw new OpenArtifactsError('conflict', 'The artifact changed sites while it was being renamed.');
    if (current.title === record.title) this.o.store.update(id, { title: result.title });
    await this.syncNow(id);
  }

  /**
   * Runs an action on the host (`link.call`). A db write first pushes what waits, so it sees the agent's files. A write
   * comes home at once (the host does not echo the Link's own changes as events): the paths it names, and what else the
   * sync right after it pulls without a person's event, are the agent's own, not people's edits.
   */
  async call(record: ArtifactRecord, action: string, args: Record<string, unknown>, effect: 'read' | 'write' = 'write'): Promise<unknown> {
    const remote = record.remote;
    if (!remote) throw new OpenArtifactsError('invalid_argument', `${artifactUrl(record.id)} is not published.`);
    if (this.isCopy(record)) throw notOnSite(record);
    if (action.startsWith('open-artifacts.db.')) await this.syncNow(record.id).catch(() => undefined);
    let out: unknown;
    try {
      out = await this.client(remote.name).call(record.id, action, this.inlineFiles(action, args));
    } catch (error) {
      if ((error as OpenArtifactsError).code !== 'connect_failed') throw error;
      throw new OpenArtifactsError('connect_failed', `${(error as Error).message}. ${queuedNote(remote.host)}`, { fix: 'Try the action again later; meanwhile edit the files in the folder, which sync when the host is back.' });
    }
    const state = this.syncs.get(record.id);
    if (effect === 'write' && state) {
      const until = Date.now() + AGENT_PATH_MS;
      const written = action === 'open-artifacts.db.write' ? (out as { writes?: Array<{ path?: unknown }> } | null)?.writes : undefined;
      for (const write of Array.isArray(written) ? written : []) if (typeof write?.path === 'string' && write.path) state.agentPaths.set(`db/${write.path}.json`, until);
      state.agentUntil = Date.now() + AGENT_CALL_MS;
      await this.syncNow(record.id).catch(() => undefined);
    }
    return out;
  }

  /** A db write's `file_path` (a file on this computer) becomes its `data`: the host cannot read this computer's files. */
  private inlineFiles(action: string, args: Record<string, unknown>): Record<string, unknown> {
    if (action !== 'open-artifacts.db.write' || !Array.isArray(args.writes)) return args;
    const writes = (args.writes as Array<Record<string, unknown>>).map((write) => {
      if (typeof write?.file_path !== 'string' || !write.file_path) return write;
      let data: unknown;
      try {
        data = JSON.parse(readFileSync(write.file_path, 'utf8'));
      } catch (error) {
        throw new OpenArtifactsError('invalid_argument', `file_path ${write.file_path}: ${message(error)}`);
      }
      const { file_path: _file, ...rest } = write;
      return { ...rest, data };
    });
    return { ...args, writes };
  }

  // ---- the working copy ----------------------------------------------------------------------------------------------

  /** A tool wrote into the artifact's folder: sync soon. */
  wrote(record: ArtifactRecord): void {
    if (this.isCopy(record)) this.copies!.wrote(record.id);
    else if (record.remote && this.syncs.has(record.id)) this.schedule(record.id, 50, false);
    else if (!record.remote && record.autoPublish === 'pending' && this.autoMode()) {
      // Written before its automatic publish went through: try now, unless a retry after a failure already waits.
      const state = this.autos.get(record.id);
      if (!state || (!state.running && !state.lastError)) this.scheduleAuto(record.id, 0);
    }
  }

  /** Starts watching and syncing a published artifact. */
  track(id: string): void {
    if (this.isCopy(this.o.store.get(id))) return this.copies!.track(id);
    if (this.closed || this.syncs.has(id)) {
      this.schedule(id, 0);
      return;
    }
    const record = this.o.store.get(id);
    if (!record?.remote) return;
    const state: SyncState = {
      watcher: null,
      debounce: undefined,
      ask: false,
      askedAt: 0,
      rescan: undefined,
      arming: [],
      retry: undefined,
      running: null,
      again: false,
      attempt: 0,
      pending: [],
      lastError: null,
      lastCode: null,
      lastSyncAt: null,
      agentPaths: new Map(),
      personPaths: new Set(),
      agentUntil: 0,
      etags: new FolderEtags(),
    };
    this.syncs.set(id, state);
    try {
      state.watcher = watch(record.root, { recursive: true, persistent: false }, (_event, name) => {
        const rel = String(name ?? '').split(sep).join('/');
        // `.artifact.json` never travels as a file, but a page's capabilities in it do (`link.capabilities`).
        if (rel && !linkSynced(rel) && rel !== '.artifact.json') return;
        this.schedule(id, 200, false);
      });
      state.watcher.on('error', () => {
        state.watcher?.close();
        state.watcher = null;
      });
      state.arming = ARM_SYNC_MS.map((ms) => {
        const timer = setTimeout(() => this.syncs.get(id) === state && this.schedule(id, 0, false), ms);
        timer.unref?.();
        return timer;
      });
    } catch (error) {
      this.o.log(`link: cannot watch ${record.root}: ${message(error)} (the rescan timer still syncs it)`);
    }
    if (this.rescanMs > 0) {
      state.rescan = setInterval(() => this.schedule(id, 0, false), this.rescanMs);
      state.rescan.unref?.();
    }
    this.schedule(id, 0);
  }

  /** Stops syncing an artifact by itself: it left its site, or is a local copy now. */
  untrack(id: string): void {
    const state = this.syncs.get(id);
    if (!state) return;
    this.syncs.delete(id);
    state.watcher?.close();
    clearTimeout(state.debounce);
    clearTimeout(state.retry);
    clearInterval(state.rescan);
    for (const timer of state.arming) clearTimeout(timer);
  }

  /**
   * Syncs after `delay` ms, joining a pass that waits. `ask: false`: something may have changed in the folder, so the
   * host is asked only when the folder does differ from what was last synced, or when it is time to ask it anyway.
   */
  private schedule(id: string, delay: number, ask = true): void {
    const state = this.syncs.get(id);
    // The retry scans the whole working copy, including changes that arrive while it waits.
    if (!state || this.closed || state.retry) return;
    state.ask ||= ask;
    clearTimeout(state.debounce);
    state.debounce = setTimeout(() => {
      const wanted = state.ask;
      state.ask = false;
      if (wanted || state.running || this.siteDue(id, state) || this.changedHere(id, state)) void this.syncNow(id).catch(() => undefined);
    }, delay);
    state.debounce.unref?.();
  }

  /** Whether the host is asked though nothing says that anything changed: no stream would tell, or it was long ago. */
  private siteDue(id: string, state: SyncState): boolean {
    const name = this.o.store.get(id)?.remote?.name;
    return !name || !this.streams.get(name)?.connected || Date.now() - state.askedAt >= this.siteCheckMs;
  }

  /** Whether the working copy differs from what was last synced: a file, or a page's declared capabilities. */
  private changedHere(id: string, state: SyncState): boolean {
    const record = this.o.store.get(id);
    if (!record?.remote) return false;
    const base = record.remote.base;
    const local = state.etags.scan(record.root);
    if (local.size !== Object.keys(base).length) return true;
    for (const [path, etag] of local) if (base[path] !== etag) return true;
    return this.o.needsPages?.(record) === true && !(record.remote.capabilities && sameJson(capabilitiesOfRecord(record), record.remote.capabilities));
  }

  /** Site notifications also wait for a pending retry, which reads the latest manifest. */
  private async syncFromSite(id: string): Promise<void> {
    if (!this.syncs.has(id)) this.track(id);
    if (!this.syncs.get(id)?.retry) await this.syncNow(id);
  }

  /** Syncs now, joining a pass under way and repeating it on success. Failures are kept for the next retry. */
  syncNow(id: string): Promise<void> {
    const state = this.syncs.get(id);
    if (!state) return this.isCopy(this.o.store.get(id)) ? this.copies!.syncNow(id) : Promise.resolve();
    if (state.running) {
      state.again = true;
      return state.running;
    }
    clearTimeout(state.retry);
    state.retry = undefined;
    state.running = (async () => {
      do {
        state.again = false;
        try {
          await this.reconcile(id, state);
          state.lastError = null;
          state.lastCode = null;
          state.attempt = 0;
          state.lastSyncAt = new Date().toISOString();
        } catch (error) {
          state.lastError = message(error);
          state.lastCode = remoteErrorCode(error);
          this.o.log(`link: sync of ${id} failed: ${state.lastError}`);
          // A change during the failed pass can already be debounced or have asked for another pass.
          clearTimeout(state.debounce);
          if ((error as OpenArtifactsError).code !== 'unauthorized' && this.syncs.get(id) === state && !this.closed) {
            const wait = this.backoff(state.attempt++);
            state.retry = setTimeout(() => void this.syncNow(id), wait);
            state.retry.unref?.();
          }
          break;
        }
      } while (state.again && this.syncs.get(id) === state);
    })().finally(() => {
      state.running = null;
    });
    return state.running;
  }

  /** One sync pass: the three-way comparison described at the top of this file. */
  private async reconcile(id: string, state: SyncState): Promise<void> {
    const record = this.o.store.get(id);
    if (!record?.remote) return;
    // Closing or unpublishing can retire this pass while the host is answering.
    const current = () => this.syncs.get(id) === state;
    const remote = record.remote;
    const root = record.root;
    const client = this.client(remote.name);
    const base: Record<string, string> = { ...remote.base };
    const local = state.etags.scan(root);
    const pushable = (path: string): boolean => !serverWrittenPath(path);
    /** Written here since the last sync, in a store only the host's server writes: kept before the host's replaces it. */
    const ownStoreEdits = new Set<string>();
    state.pending = [...new Set([...local.keys(), ...Object.keys(base)])].filter((p) => pushable(p) && (local.get(p) ?? null) !== (base[p] ?? null)).sort();

    await this.pushCapabilities(record, client, state);
    if (!current()) return;
    const manifest = await client.manifest(id);
    if (!current()) return;
    state.askedAt = Date.now();
    const host = new Map<string, string>();
    for (const [path, file] of Object.entries(manifest.files ?? {})) {
      if (linkSynced(path) && file && typeof file.etag === 'string') host.set(path, file.etag);
    }

    const pushes: LinkWrite[] = [];
    const pulls: string[] = [];
    const conflicts = new Set<string>();
    let baseChanged = false;
    const setBase = (path: string, etag: string | null): void => {
      if ((base[path] ?? null) === etag) return;
      if (etag === null) delete base[path];
      else base[path] = etag;
      baseChanged = true;
    };
    for (const path of [...new Set([...local.keys(), ...host.keys(), ...Object.keys(base)])].sort()) {
      const l = local.get(path) ?? null;
      const h = host.get(path) ?? null;
      const b = base[path] ?? null;
      if (l === h) {
        setBase(path, h);
        continue;
      }
      if (!pushable(path)) {
        // The host's server writes these: the working copy mirrors it.
        if (h !== b || l !== b) pulls.push(path);
        if (l !== null && l !== b && storeContent(path)) ownStoreEdits.add(path);
        continue;
      }
      const localChanged = l !== b;
      const hostChanged = h !== b;
      if (localChanged && !hostChanged) pushes.push({ path, content: null, if_match: b });
      else if (!localChanged && hostChanged) pulls.push(path);
      else conflicts.add(path);
    }

    // Pushes, read now (what is sent is what base records), in batches.
    let batch: LinkWrite[] = [];
    let batchBytes = 0;
    /** The title the host answered a push with (the push renamed the artifact); newer than the manifest's. */
    let pushedTitle: string | undefined;
    const flush = async (): Promise<void> => {
      if (!batch.length) return;
      const sent = batch;
      batch = [];
      batchBytes = 0;
      const answer = await client.writeFiles(id, sent);
      if (typeof answer.title === 'string' && answer.title) pushedTitle = answer.title;
      for (const result of answer.results ?? []) {
        if ('conflict' in result && result.conflict) conflicts.add(result.path);
        else setBase(result.path, result.etag);
      }
    };

    const edited = new Set<string>();
    const kept: string[] = [];
    /** Of `kept`, the ones written in a store the host's server writes ({@link ownStoreEdits}). */
    const keptStore: string[] = [];
    /** Keeps the working copy's version under `_agent/conflicts/`, when it has one. */
    const keep = (path: string, into: string[] = kept): void => {
      const file = inside(root, path);
      if (!existsSync(file)) return;
      const copy = conflictFile(root, path);
      mkdirSync(dirname(copy), { recursive: true });
      writeFileAtomic(copy, readFileSync(file));
      into.push(path);
    };

    // Record each completed transfer even when a later file fails. Otherwise the next local edit can
    // conflict with our own upload and the agent misses edits already downloaded from the site.
    const recordProgress = (complete: boolean): void => {
      if (!current()) return;
      state.pending = state.pending.filter((p) => (base[p] ?? null) !== (local.get(p) ?? null) && !edited.has(p));
      const fresh = this.o.store.get(id);
      if (!fresh?.remote || fresh.remote.name !== remote.name) return; // unpublished meanwhile
      const patch: Partial<ArtifactRecord> = { updatedAt: fresh.updatedAt };
      if (baseChanged || (complete && !fresh.remote.syncedAt)) {
        patch.remote = { ...fresh.remote, base, syncedAt: complete ? new Date().toISOString() : fresh.remote.syncedAt };
      }
      const hostTitle = pushedTitle ?? manifest.title;
      if (complete && hostTitle && hostTitle !== fresh.title && fresh.title === record.title) patch.title = hostTitle.slice(0, 200);
      const now = Date.now();
      const agentCall = now < state.agentUntil;
      const people = [...edited].filter((path) => !notAnEdit(path) && (state.personPaths.has(path) || (!state.agentPaths.has(path) && !agentCall)));
      for (const path of edited) {
        state.agentPaths.delete(path);
        state.personPaths.delete(path);
      }
      for (const [path, until] of state.agentPaths) if (until < now) state.agentPaths.delete(path);
      if (people.length) {
        const at = new Date().toISOString();
        patch.lastUserEditAt = at;
        patch.userEdits = userEditsAfter(fresh, people, at);
      }
      if (Object.keys(patch).length > 1) this.o.store.update(id, patch);
      if (edited.size) this.o.log(`link: ${id}: pulled ${edited.size} file(s) from ${remote.name}`);
      const paths = [...conflicts].filter((path) => edited.has(path));
      if (paths.length) {
        const hasCopies = kept.some((path) => edited.has(path));
        this.tell(
          fresh,
          `[Open Artifacts] People changed ${paths.length === 1 ? 'a file' : `${paths.length} files`} of "${fresh.title}" (${artifactUrl(id)}) on ${remote.host} that you changed too: ${paths.join(', ')}. ` +
            `Their version is now in the folder${hasCopies ? `; yours is kept under ${root}/_agent/conflicts/` : ''}. Read ${paths.length === 1 ? 'it' : 'them'} again (Artifact {action: "read", url, paths}) and re-apply your change.`,
        );
      }
      const stores = keptStore.filter((path) => edited.has(path));
      if (stores.length) {
        this.o.log(`link: ${id}: kept what was written here in ${stores.join(', ')} under _agent/conflicts/ before the version of ${remote.name} replaced it`);
        this.tell(
          fresh,
          `[Open Artifacts] "${fresh.title}" (${artifactUrl(id)}) was edited on this computer while ${remote.host} was away, and that edit is not on the site: the site keeps ${stores[0]!.startsWith('sheet/') ? 'a workbook' : 'a doc'} itself, so its version is back in the folder. ` +
            `What was written here is kept under ${root}/_agent/conflicts/ (${stores.join(', ')}). Tell the person, and with their yes make the same edit again with Artifact {action: "call"}; never copy these files back.`,
        );
      }
    };

    let complete = false;
    try {
      for (const write of pushes) {
        let content: string | null = null;
        try {
          const bytes = readFileSync(inside(root, write.path));
          content = bytes.toString('base64');
          batchBytes += bytes.length;
        } catch {
          content = null;
        }
        batch.push({ path: write.path, content, if_match: write.if_match ?? null });
        if (batchBytes >= PUSH_BATCH_BYTES) {
          await flush();
          if (!current()) return;
        }
      }
      await flush();
      if (!current()) return;

      for (const path of [...pulls, ...conflicts]) {
        const got = host.has(path) || conflicts.has(path) ? await client.readFile(id, path) : null;
        if (!current()) return;
        // Check after the download so an edit made during the request is also kept.
        if (conflicts.has(path) || (pushable(path) && etagNow(root, path) !== (local.get(path) ?? null))) {
          conflicts.add(path);
          keep(path);
        } else if (ownStoreEdits.has(path) || (storeContent(path) && etagNow(root, path) !== (local.get(path) ?? null))) {
          keep(path, keptStore);
        }
        const file = inside(root, path);
        if (got) {
          mkdirSync(dirname(file), { recursive: true });
          writeFileAtomic(file, got.bytes);
          setBase(path, etagOf(got.bytes));
        } else {
          rmSync(file, { force: true });
          setBase(path, null);
        }
        state.etags.forget(path);
        edited.add(path);
      }
      complete = true;
    } finally {
      recordProgress(complete);
    }
  }

  /**
   * Sends a page's declared capabilities to its host when they differ from the last agreed ones
   * (`ArtifactRemote.capabilities`): an agent changed them here. The host does not echo a Link write back.
   */
  private async pushCapabilities(record: ArtifactRecord, client: LinkClient, state: SyncState): Promise<void> {
    if (!record.remote || this.o.needsPages?.(record) !== true) return;
    const mine = capabilitiesOfRecord(record);
    if (record.remote.capabilities && sameJson(mine, record.remote.capabilities)) return;
    await client.setCapabilities(record.id, mine);
    if (this.syncs.get(record.id) !== state) return;
    const fresh = this.o.store.get(record.id);
    if (fresh?.remote && fresh.remote.name === record.remote.name) {
      this.o.store.update(record.id, { remote: { ...fresh.remote, capabilities: mine }, updatedAt: fresh.updatedAt });
    }
  }

  /** A message for the artifact's owning session, given with its next tool result. */
  private tell(record: ArtifactRecord, text: string): void {
    // The owner as the store has it now: a session may have taken the artifact while this sync was awaited.
    const owner = this.o.store.get(record.id)?.owner ?? record.owner;
    const key = (owner && sessionKeyOf(owner)) || UNOWNED_KEY;
    this.o.inbox.append(key, { kind: 'link', artifact: artifactUrl(record.id), artifactId: record.id, text });
  }

  // ---- events --------------------------------------------------------------------------------------------------------

  /**
   * Opens (or keeps) the remote's event stream (`LinkClient.events`: a WebSocket where the site takes one), while one of
   * its artifacts is live.
   */
  connect(name: string): void {
    if (this.closed || !this.wantsStream(name)) return;
    const have = this.streams.get(name);
    if (have && !have.abort.signal.aborted) return;
    const stream: EventStream = { abort: new AbortController(), connected: false, away: false, attempt: 0, lastError: null, lastCode: null };
    this.streams.set(name, stream);
    void this.runStream(name, stream);
  }

  private async runStream(name: string, stream: EventStream): Promise<void> {
    const signal = stream.abort.signal;
    while (!signal.aborted && !this.closed) {
      let told: AgentsSaid | null = null;
      try {
        const client = this.client(name);
        if (!client.signedIn()) {
          stream.lastError = `not signed in to ${name}`;
          stream.lastCode = 'signed_out';
          break;
        }
        const events = await client.events(this.remotes.get(name)?.lastEventId ?? null, signal);
        // A site that came back may be a newer one: what it offers is asked again. And it is told where what it sent
        // stands now: a change it could not be told of while it was away, or before this daemon restarted, is not lost
        // (the site changes nothing for a state it has already).
        this.keeps.delete(name);
        told = this.agentsConnected(name);
        for (const item of this.o.sentFrom?.(name) ?? []) this.requestState(name, item.artifactId, item);
        const wasAway = stream.away;
        stream.connected = true;
        stream.away = false;
        stream.attempt = 0;
        stream.lastError = null;
        stream.lastCode = null;
        for (const [id, state] of this.syncs) {
          if (this.o.store.get(id)?.remote?.name !== name) continue;
          // Reconnecting can resolve a connection or sign-in failure, but a local write may still be blocked.
          if (state.lastCode === 'unreachable' || state.lastCode === 'signed_out') void this.syncNow(id);
          // What changed on the site while the stream was away may have no event left (another computer took it).
          else if (wasAway) this.schedule(id, 0);
        }
        for await (const sse of events) {
          const event = parseLinkEvent(sse);
          if (event) await this.handleEvent(name, event);
          else this.o.log(`link: ${name}: an event that is not a Link event: ${sse.data.slice(0, 200)}`);
        }
        stream.lastError = 'the host closed the event stream';
        stream.lastCode = 'unreachable';
      } catch (error) {
        if (signal.aborted) break;
        stream.lastError = message(error);
        stream.lastCode = remoteErrorCode(error);
        this.o.log(`link: ${name}: events: ${stream.lastError}`);
        if ((error as OpenArtifactsError).code === 'unauthorized' || (error as OpenArtifactsError).code === 'not_found') break;
      } finally {
        if (told) this.agentsGone(name, told);
      }
      if (stream.connected) stream.away = true;
      stream.connected = false;
      if (signal.aborted || this.closed) break;
      const wait = this.backoff(stream.attempt++);
      await new Promise<void>((done) => {
        const timer = setTimeout(done, wait);
        signal.addEventListener(
          'abort',
          () => {
            clearTimeout(timer);
            done();
          },
          { once: true },
        );
      });
    }
    stream.connected = false;
    if (this.streams.get(name) === stream && (signal.aborted || this.closed)) this.streams.delete(name);
  }

  /** The events handled already; those a restart left without an acknowledgement among them. */
  private handledOf(name: string): Set<string> {
    let seen = this.handled.get(name);
    if (!seen) this.handled.set(name, (seen = new Set(this.remotes.get(name)?.handledEvents ?? [])));
    return seen;
  }

  /**
   * Does what an event asks, once. `skip`: its artifact is not published from here and the site keeps events for each
   * computer, so the event stays for the person's others. Where it does not, a wake that went nowhere here is said to
   * have failed.
   */
  private async takeEvent(name: string, event: LinkEvent, streamed: boolean): Promise<{ skip: boolean; delivered: number }> {
    const here = this.o.store.get(event.artifact)?.remote?.name === name;
    const skip = !here && (await this.keepsOf(name).then((keeps) => keeps.sync, () => false));
    const seen = this.handledOf(name);
    if (seen.has(event.id)) return { skip, delivered: 0 };
    seen.add(event.id);
    if (seen.size > HANDLED_KEEP) seen.delete(seen.values().next().value!);
    let applied = false;
    try {
      applied = await this.apply(name, event, streamed);
    } catch (error) {
      this.o.log(`link: ${name}: event ${event.id} (${event.type}): ${message(error)}`);
    }
    const items = event.type === 'wake' ? wakeItemsOf({ source: wakeIdsOf(event) }) : [];
    if (!applied && !skip) for (const item of items) this.requestState(name, event.artifact, { ...item, state: 'failed' });
    return { skip, delivered: applied ? items.length : 0 };
  }

  /**
   * Handles an event once (a redelivered one is only acknowledged), then acknowledges it. A wake is acknowledged as
   * followed when the site keeps where requests stand: from then on this daemon says so ({@link requestState}), and
   * says at once of one that went nowhere here that it failed. `streamed`: false for one read during a sync. Answers how
   * many requests and threads were handed over.
   */
  async handleEvent(name: string, event: LinkEvent, streamed = true): Promise<number> {
    const { skip, delivered } = await this.takeEvent(name, event, streamed);
    const follows = !skip && event.type === 'wake' && (await this.keepsOf(name).then((keeps) => keeps.requests, () => false));
    try {
      await (skip ? this.client(name).ack([], false, [event.id]) : this.client(name).ack([event.id], follows));
      this.remotes.patch(name, { lastEventId: event.id });
    } catch (error) {
      this.o.log(`link: ${name}: ack of ${event.id} failed: ${message(error)}`);
    }
    return delivered;
  }

  /**
   * Handles the events `link.changes` gave, as {@link handleEvent} does, and acknowledges them in one call. `delivered`:
   * how many requests and threads were handed over, by artifact. `acked`: false when the site did not take the
   * acknowledgement; it gives them again, and none is handled twice, a restart in between included.
   */
  async handleEvents(name: string, events: LinkEvent[]): Promise<{ delivered: Map<string, number>; acked: boolean }> {
    const delivered = new Map<string, number>();
    const ids: string[] = [];
    const skipped: string[] = [];
    const wakes: string[] = [];
    for (const event of events) {
      const done = await this.takeEvent(name, event, false);
      (done.skip ? skipped : ids).push(event.id);
      if (done.delivered) delivered.set(event.artifact, (delivered.get(event.artifact) ?? 0) + done.delivered);
      if (event.type !== 'wake' || done.skip) continue;
      wakes.push(event.id);
      this.remotes.patch(name, { handledEvents: wakes });
    }
    if (!events.length) return { delivered, acked: true };
    const follows = wakes.length > 0 && (await this.keepsOf(name).then((keeps) => keeps.requests, () => false));
    try {
      await this.client(name).ack(ids, follows, skipped);
    } catch (error) {
      this.o.log(`link: ${name}: ack of ${events.length} event(s) failed: ${message(error)}`);
      return { delivered, acked: false };
    }
    this.remotes.patch(name, { lastEventId: events.at(-1)!.id, handledEvents: undefined });
    return { delivered, acked: true };
  }

  /** Does what the event asks; false when its artifact is not published from here (nothing was done). */
  private async apply(name: string, event: LinkEvent, streamed: boolean): Promise<boolean> {
    const record = this.o.store.get(event.artifact);
    if (!record || record.remote?.name !== name) {
      this.o.log(`link: ${name}: event ${event.id} (${event.type}) for ${event.artifact}, which is not published from here: acknowledged`);
      return false;
    }
    await this.applyTo(record as ArtifactRecord & { remote: ArtifactRemote }, name, event, streamed);
    return true;
  }

  /** The site has the artifact no more (its trash, a delete, another owner): it is an ordinary one here, as its folder is. */
  removedThere(record: ArtifactRecord & { remote: ArtifactRemote }): void {
    const { name, host } = record.remote;
    const copy = this.isCopy(record);
    this.untrack(record.id);
    const local = this.o.store.update(record.id, { remote: null, autoPublish: 'off', updatedAt: record.updatedAt, ...this.localName(record.id) });
    this.copies?.forget(record.id);
    this.o.data?.unpublished(local);
    this.o.log(`link: ${record.id} was removed from ${name}: local only now`);
    this.tell(
      record,
      `[Open Artifacts] "${record.title}" (${artifactUrl(record.id)}) was removed from ${host}: it is a local artifact again, its folder ${record.root} ` +
        (copy ? 'as it is, with what was changed here since the last sync.' : 'as it was at the last sync. Its view_url is local again.'),
    );
    this.dropIdleStream(name);
  }

  private async applyTo(record: ArtifactRecord & { remote: ArtifactRemote }, name: string, event: LinkEvent, streamed: boolean): Promise<void> {
    const copies = this.isCopy(record) ? this.copies : null;
    switch (event.type) {
      case 'wake': {
        const threads = Array.isArray(event.threads) ? event.threads.filter((t): t is WakeThread => !!t && typeof t === 'object' && !!t.id) : [];
        const requests = Array.isArray(event.requests) ? event.requests.filter((r) => !!r && typeof r === 'object' && typeof r.text === 'string') : [];
        // Who sent it, when not the owner (an editor the owner lets ask): named in the agent's message. Only the
        // event's own `from`, checked, is taken; one on an item is dropped.
        const from = wakeSenderOf(event.from);
        const by = <T extends { from?: unknown }>(item: T): Omit<T, 'from'> & { from?: WakeSender } => {
          const { from: _ignored, ...rest } = item;
          return from ? { ...rest, from } : rest;
        };
        const named = requests.map((r) => by({ ...r, id: r.id ?? `req_${Date.now().toString(36)}${randomBytes(3).toString('hex')}` }) as WakeRequestItem);
        // The site sent them: it is told where they stand from here on.
        this.o.fromSite?.(record.id, { threads, requests: named }, name);
        // A comment with marks names its picture in the working copy, where the next sync would bring it: bring it
        // now, so the file is there when the agent opens it. A sync that fails is retried as ever; the wake goes on.
        if (copies) await copies.beforeWake(record, { threads, requests: named }, streamed);
        else if (wakeNamesPicture(threads, named)) {
          if (!this.syncs.get(record.id)) this.track(record.id);
          await this.syncNow(record.id).catch(() => undefined);
        }
        // Prepared for later by the person: kept for the owner's next turn, no session is woken for it.
        const stage = event.stage === true ? this.o.stage : undefined;
        const waits = [...threads.map((thread) => this.o.wake(record.id, { thread: by(thread) })), ...named.map((request) => (stage ? stage(record.id, request) : this.o.wake(record.id, { request })))];
        await Promise.all(waits);
        return;
      }
      case 'files': {
        const byAgent = /^agent\b/.test(String(event.author ?? ''));
        if (copies) return copies.heard(record, { paths: (event.paths ?? []).filter((path) => typeof path === 'string'), byAgent, streamed });
        const state = this.syncs.get(record.id);
        if (state) for (const path of event.paths ?? []) byAgent ? state.agentPaths.set(path, Date.now() + AGENT_PATH_MS) : state.personPaths.add(path);
        // Pull the current manifest. A replayed event can name a title superseded since it was sent.
        await this.syncFromSite(record.id);
        return;
      }
      case 'artifact': {
        if (event.removed) return this.removedThere(record);
        if (copies) return copies.heard(record, { ...(isRecordValue(event.capabilities) && this.o.needsPages?.(record) === true ? { capabilities: event.capabilities } : {}), streamed });
        if (event.title && event.title !== record.title) await this.syncFromSite(record.id);
        // The owner changed a page's capabilities on the host (its MCP): they come home, and are the agreed ones.
        if (isRecordValue(event.capabilities) && this.o.needsPages?.(record) === true) {
          const caps = event.capabilities;
          const fresh = this.o.store.setCapabilities(record.id, Object.keys(caps).length ? caps : null);
          if (fresh.remote) this.o.store.update(record.id, { remote: { ...fresh.remote, capabilities: caps }, updatedAt: fresh.updatedAt });
          this.o.log(`link: ${record.id}: capabilities set on ${name}`);
        }
        return;
      }
      case 'data-refresh': {
        // Not awaited: the queries may take a while, and the stream's other events should not wait for them.
        const queries = Array.isArray(event.queries) ? event.queries.filter((q): q is string => typeof q === 'string' && q.length > 0).slice(0, 200) : [];
        this.o.data?.requested(record.id, queries.length ? queries : undefined);
        return;
      }
      case 'agent-session': {
        // Not awaited: an app may take seconds to open.
        void this.o.openAgent?.(record, event.fresh === true, name).catch((error: unknown) => this.o.log(`link: ${name}: ${record.id}: could not open its session: ${message(error)}`));
        return;
      }
    }
  }

  /** The name of the account an artifact is published under (the remote's signed-in person), or `''`. */
  ownerName(record: ArtifactRecord): string {
    return (record.remote && this.remotes.get(record.remote.name)?.user?.name) || '';
  }
}
