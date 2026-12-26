/**
 * The `open-artifacts` daemon: one per user (per `OPEN_ARTIFACTS_HOME`). On one loopback port it
 * serves the Shell (`/a/<id>`), the home page (`/`), their built assets
 * (`/_open-artifacts/shell/*`, `/_open-artifacts/home/*`), static entries on per-artifact origins
 * (`<id>.frame.localhost:<port>`), the Library API (`/api/open-artifacts.*`), the Type
 * API (`/api/open-artifacts.type.*`), the HTTP polling API, MCP (`POST /mcp`) and the
 * Harness API (WebSocket `/__harness`); and it starts the type servers that
 * serve every other page.
 */

import { randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { appendFileSync, copyFileSync, createReadStream, existsSync, mkdirSync, openSync, readFileSync, readdirSync, rmSync, statSync, watch, writeFileSync, writeSync, closeSync, type Dirent, type FSWatcher } from 'node:fs';
import { cp } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { userInfo } from 'node:os';
import { basename, dirname, extname, isAbsolute, join, resolve, sep } from 'node:path';
import { WorkspaceDirectory, readSharingState } from '@openartifactsai/protocol/workspace-files';
import { staleLockReason } from './daemon-lock.ts';
import { Readable, type Duplex } from 'node:stream';
import { fileURLToPath } from 'node:url';
import {
  DATA_REFRESH_ACTION,
  DESIGN_SYSTEM_ERRORS,
  DESIGN_SYSTEM_TYPE,
  type DesignSystemDefaultRequest,
  type DesignSystemDefaultResponse,
  PREVIEW_ACTION,
  HARNESS_PATH,
  HARNESS_SUBPROTOCOL,
  LEGACY_HARNESS_SUBPROTOCOL,
  LEGACY_SHELL_PARAMS,
  adoptLegacyRequest,
  currentArtifactsUrl,
  withLegacyMarker,
  LIBRARY_ROUTES,
  MCP_MODERN_ERRORS,
  MCP_PROTOCOL_VERSIONS,
  McpEventsError,
  eventsRequest,
  mcpError,
  modernHeaderMismatch,
  modernHttpStatus,
  requestEra,
  WEB_SHARE_ROUTES,
  SITES_ROUTES,
  SHARES_ROUTES,
  LOCAL_SITE,
  SHARE_ROLES_WIDEST_FIRST,
  OpenArtifactsError,
  LINK_AGENT_NAME_MAX,
  type LinkAgentState,
  LINK_STARTER_PREFIX,
  PROFILE_STARTER_PREFIX,
  SHELL_FRAME_NAME,
  SHELL_PARAMS,
  TYPE_API_ROUTES,
  ARTIFACT_INFO_MAX_LINKS,
  findArtifacts,
  mayFindArtifacts,
  RESTRICTED_FRAME_SANDBOX,
  TYPE_SERVER_ROUTES,
  artifactIdOf,
  installedTypeCsp,
  restrictedTypeNotice,
  artifactUrl,
  askRequestText,
  attachmentLines,
  ASK_ATTACHMENT_BYTES,
  START_FILE_LIMITS,
  startFilePath,
  errorBody,
  PWA_MANIFEST_PATH,
  PWA_SW_CSP,
  PWA_SW_PATH,
  serviceWorkerScript,
  webAppManifest,
  shellComputer,
  shellPath,
  taskMessage,
  type ArtifactDetail,
  type ArtifactRecord,
  type HandedTo,
  type TypeApiArtifactInfo,
  type TypeApiArtifactSearchRequest,
  type TypeApiArtifactInfoRequest,
  type TypeApiArtifactPictureRequest,
  type TypeApiSystemSource,
  type TypeApiSystemSourceRequest,
  type ArtifactView,
  type AddArtifactRequest,
  type AssignArtifactRequest,
  type AssignArtifactResult,
  type OpenSessionRequest,
  type OpenSessionResult,
  type StartSessionRequest,
  type StartSessionResult,
  type TypeServerRestartRequest,
  type TypeServerRestartResult,
  type TypeServersResponse,
  type AskRequest,
  type BlankArtifactRequest,
  type CreateArtifactRequest,
  type CreateFolderRequest,
  type DeleteFolderRequest,
  type FolderResponse,
  type FoldersResponse,
  type MoveToFolderRequest,
  type MoveToFolderResult,
  type UpdateFolderRequest,
  FOLDER_ERRORS,
  FOLDER_LIMITS,
  type RelocateArtifactRequest,
  type DaemonHealth,
  type DataRefreshResult,
  type DaemonState,
  type InboxMessage,
  type LibraryEvent,
  type OpenArtifactsSettings,
  type ResolvedEntry,
  type SessionRef,
  type ShareRequest,
  type ShareView,
  type ShellBoot,
  type TypeApiArtifact,
  type TypeApiEvent,
  type TypeApiPresence,
  type TypeApiTask,
  type TypeApiWakeRequest,
  type TypeApiWakeResult,
  type TypesProject,
  type TypesResponse,
  type TypesSitesResponse,
  type TypeScope,
  type WakePayload,
  THIRD_PARTY_NOTICE,
  type ConfigSetRequest,
  type LibraryAccessStatus,
  type DesktopSettings,
  type EmbedResponse,
  type TypeView,
  type ThumbnailPickRequest,
  type ThumbnailViewRequest,
  type UpdateArtifactRequest,
  type WakeRequestItem,
  type WakeStatus,
  type WakeThread,
  type TypePackagePreview,
  type SiteTypeVisibility,
  SITE_TYPE_VISIBILITIES,
  siteTypePageOf,
  siteTypePagePath,
  SAMPLE_LIBRARY_ROUTES,
  DEVICE_CONSENT_UNITS,
  type DeviceConsentUnit,
  MEDIA_LIBRARY_ROUTES,
  SEND_LIBRARY_ROUTES,
  type SendErrorCode,
  type SendLibraryEvent,
  type SendNowhere,
  type SendRequest,
  parseProviderRef,
  type SampleLibraryEvent,
  type PageMcpLibraryEvent,
  REPLICA_EVENT,
  REPLICA_ROUTES,
  STORE_ACTIONS,
  type ReplicaMode,
  type ReplicaState,
  type ReplicaStatus,
  type ReplicaVersionText,
  type RecentSessionInfo,
  declaredMcpServers,
  type TypeApiSampleRequest,
  type TypeApiMediaRequest,
  type MediaStreamEvent,
  type MediaArtifactRequest,
  isMediaKind,
  MEDIA_KINDS,
  isMediaErrorCode,
  pageMediaRequestProblem,
  MEDIA_BLOB_REF,
  type TypeApiSampleToolRequest,
  SAMPLE_ROUND_TIMEOUT_MS,
  SESSION_START_TIMEOUT_MS,
  type SessionModelsResult,
  type SessionStartResult,
  type AdapterSampleCaps,
  TAKE_OVER_OTHER_HOME,
  readWebShareOrigin,
  webShareAccountUrl,
  packageFileName,
  parseGithubTypeSource,
  type GithubTypeSource,
  type InstalledDirectTemplate,
  hostRefusal,
  hostTitle,
  parseEntryKey,
} from '@openartifactsai/protocol';
import { archiveEntries, sendArchive as sendFolderArchive, zipBytes } from '@openartifactsai/server-sdk/zip';
import { DATA_TYPE, DataRefresher } from './data-refresh.ts';
import { HarnessHub, SESSION_MODEL_TEXT_MAX, systemBrowse, systemLaunchDesktop, type PollParams } from './harness.ts';
import { embedOrigins, remoteOf, type ViewSink } from './harness-embed.ts';
import { IdleWaits } from './idle-wait.ts';
import { Inbox } from './inbox.ts';
import { linkedArtifacts, linkedRecord } from './linked-artifacts.ts';
import { RequestLedger } from './requests.ts';
import { LinkHub, type RemoteArtifactStatus } from './link.ts';
import { WebShareHub } from './web-share.ts';
import { copyTypeFinder, keptOrigin } from './web-share-flatten.ts';
import { sharePictures } from './web-share-pictures.ts';
import { SiteRegistry } from './sites.ts';
import { Shares } from './shares.ts';
import { bridgeSession, callerFromRequest, handleMcp, uiFromRequest, type McpMessage, type McpReply } from './mcp.ts';
import { McpEventsHub } from './mcp-events.ts';
import type { PreviewRequest } from './mcp-preview.ts';
import { nudgeableSession, nudgeReady, nudgeSession } from './nudge.ts';
import { antigravitySubagent, sessionModelInfo } from './session-info.ts';
import { harnessProfile, sessionInfoOf, startOf } from './harness-profiles.ts';
import { profileSessionModels, profileStarterHarness, profileStarters, startProfileSession } from './session-starter.ts';
import { AppLinks, linkMessage, type OfferedLink } from './app-links.ts';
import { SessionOpener } from './session-open.ts';
import { HostStarters, hostStarterOf } from './host-starters.ts';
import { openPageInOrca } from './orca-open.ts';
import { OrcaKindProbe, orcaPaneKey } from './orca-cli.ts';
import { OrcaWaker, type OrcaWakerOptions } from './orca-wake.ts';
import { HOME_HARNESS, Ownership, ownerGoneMs } from './ownership.ts';
import { Statistics } from './statistics.ts';
import { ensureDir, expandHome, files, homeResolution, inside, openArtifactsHome, readJson, realInside, writeJson } from './paths.ts';
import { ACTION_CALL_MS, TypeServers } from './servers.ts';
import { proxyRequest, proxyUpgrade, type ProxyTarget } from './local-proxy.ts';
import { OwnerAccess, type OwnerOptions } from './owner-access.ts';
import { artifactHostOf, localTypeOrigin, loopbackHostPort, retargetLocalName, typeHostOf } from '@openartifactsai/protocol/local-names';
import { badModeVariable, nodeChildren } from './node-children.ts';
import { readPreset, type CloudPreset } from './preset.ts';
import { ReleaseGuard, releaseView, writeMarkerRelease } from './release-guard.ts';
import { ARTIFACT_IMPORT_LIMITS, readArtifactArchive, unpackArtifactArchive, type ReadArchive } from './artifact-import.ts';
import { motionSourceArchive } from './motion-source.ts';
import { fetchLinkedCopy } from './import-link.ts';
import {
  PACKAGE_DOWNLOAD_MAX,
  fetchTypePackage,
  installTypePackage,
  isAddress,
  loadTypePackage,
  readTypePackage,
  stagePackage,
  stagedPackage,
  typeCapabilities,
  typeMismatch,
  typeSourceOf,
  removeOwnType,
  uninstallType,
  unstagePackage,
  updateSource,
  packTypeBytes,
  installedIndex,
  installedLookup,
  siteTypeStanding,
} from './type-packages.ts';
import { currentHost, embeddingHost, hostWarning } from './embedding-host.ts';
import { InstallRequests } from './install-requests.ts';
import { githubTypePackage, marketplaceReason, Marketplaces } from './marketplaces.ts';
import { oursOnly, personDecides, personStep, productName } from './person-step.ts';
import { RuntimeManager } from './runtime.ts';
import { CardPictures, cardAddress, pictureSize } from './card-pictures.ts';
import { daemonChangelog } from './changelog.ts';
import { remoteArchiveBytes, remoteErrorBody } from './remote-archive.ts';
import { ownRuntime } from './client.ts';
import { APP_PID_VARIABLE, startDaemonProcess } from '@openartifactsai/harness-kit';
import { pidOf, whenProcessGone } from '@openartifactsai/server-sdk/child';
import { configSet, syncEveryOf, SYNC_EVERY_WORDS } from './config.ts';
import { ReplicaService } from './replica/service.ts';
import { STORE_CALL_MS } from './replica/stores.ts';
import { mergeFiles } from './replica/merge/index.ts';
import { ReplicaTriggers } from './replica-triggers.ts';
import { conflictAnswersOf } from './replica-text.ts';
import type { Replicas } from './replica/types.ts';
import { agentMay, type PersonAct } from './agent-session.ts';
import { loadSettings, saveSettings, saveSharingSettings, type SharingPatch } from './settings.ts';
import { ArtifactStore, sessionKeyOf, userEditsAfter, type StoreChange } from './store.ts';
import { FolderShares, checkedSource } from './folder-shares.ts';
import { FolderStore } from './folders.ts';
import { DesignDefaults } from './design-defaults.ts';
import { ModelService, SAMPLE_BODY_LIMIT, type SampleArtifact } from './models/service.ts';
import { MediaService } from './media/service.ts';
import { SendFailure, type SendProvider } from './send/provider.ts';
import { PICTURE_MAX_BYTES } from './send/files.ts';
import { sendProviders } from './send/providers/index.ts';
import { SendService } from './send/service.ts';
import { SIGN_IN_PAGE_CSP, signInPage } from './send/signin.ts';
import { MediaLinks } from './media/links.ts';
import { MediaConsent } from './media/consent.ts';
import { MediaFailure } from './media/command.ts';
import type { MediaFetchOptions } from './media/tool-fetch.ts';
import { provenanceOf, recordProvenance } from './media/provenance.ts';
import { PageMcpService, routePageMcp, type McpArtifact } from './page-mcp.ts';
import { HarnessSources } from './models/harness-sources.ts';
import { McpSampling } from './models/mcp-sampling.ts';
import type { CliSource } from './models/cli/index.ts';
import { ArtifactTitles } from './artifact-titles.ts';
import { Tools, type ShareAccess } from './tools.ts';
import { BUILTIN_TYPE_IDS, TypeRegistry, isBuiltinPage, isHere, isPageType, isSiteKindType, isTemplateType, siteRefusal, typeLocation, type ListedType, type TypeInfo } from './types.ts';
import { saveStartFile, stageStartRequest, startFilesOf, startedTakeOverPrompt, takeStartRequest, waitingStartRequest } from './start-request.ts';
import { startPromptBaseOf, startRequestFor, templateViewFields, typeViewTemplateFields } from './templates.ts';
import { PageMetaCache, type PageMeta, type PageThumbnail } from './page-meta.ts';
import { checkType, newType, setProjectTrusted, setTypeEnabled, typeFromPage, typeFromSaved } from './type-authoring.ts';
import { basesOf, newTemplate, templateFromArtifact, templateFromSkill } from './template-authoring.ts';
import { WakeRouter, type WakeItem, type WakeResult } from './wake.ts';
import { askAttachments, markAskAttachmentsSent, saveAskAttachment } from './ask-attachments.ts';
import { acceptWebSocket, type WebSocketConnection } from '@openartifactsai/server-sdk/ws';
import { findChrome, snapshotPage, snapshotPageAndRead } from '@openartifactsai/server-sdk/snapshot';
import { areaScript, captureRecipe } from '@openartifactsai/library-page/library';
import pkg from '../package.json' with { type: 'json' };

/** How long `GET harnesses` waits for the apps' records to name the sessions it lists, ms: later titles show next time. */
const SESSION_TITLES_WAIT_MS = 400;

/** How long a dashboard's live-data refresh may take on its type server, ms (every live query, one by one). */
const DATA_REFRESH_MS = 15 * 60_000;

const here = dirname(fileURLToPath(import.meta.url));

/**
 * The daemon's version (its package version). Imported, not read from disk,
 * so a bundled daemon (the DSH plugin's vendor/open-artifacts.mjs) keeps its own version.
 */
export const VERSION: string = (pkg as { version?: string }).version ?? '0.0.0';

/**
 * Where the built Shell or home app lives: `$OPEN_ARTIFACTS_SHELL_DIR` / `$OPEN_ARTIFACTS_HOME_DIR`,
 * else `<repo>/dist/daemon/<name>` resolved from this module's location.
 */
export function defaultUiDir(name: 'shell' | 'home'): string {
  const fromEnv = name === 'shell' ? process.env.OPEN_ARTIFACTS_SHELL_DIR : process.env.OPEN_ARTIFACTS_HOME_DIR;
  return fromEnv ? resolve(fromEnv) : resolve(here, '..', '..', '..', 'dist', 'daemon', name);
}

/** The placeholder in the Shell's `index.html` that the boot object replaces. */
export const BOOT_PLACEHOLDER = '/*__OPEN_ARTIFACTS_BOOT__*/null';

/** Base paths of the built apps (their Vite `base`). */
export const UI_PATHS = { shell: '/_open-artifacts/shell/', home: '/_open-artifacts/home/' } as const;

/**
 * The library page (the shared `@openartifactsai/library-page`, built with the home page into its `library/` folder):
 * the home page at `/` too, and what `ShowArtifact` with no `url` shows, in an agent app's sidebar or side pane.
 */
export const LIBRARY_PATH = `${UI_PATHS.home}library/`;

/** How long a `preinstall` entry that could not be read waits for the next try, ms. */
const PREINSTALL_RETRY_MS = 5 * 60_000;
/** The longest a call that needs a template waits for `preinstall` to end. */
const PREINSTALL_WAIT_MS = 10_000;
const PAGE_IDLE_MS = Number(process.env.OPEN_ARTIFACTS_PAGE_IDLE_MS ?? 15 * 60_000);
/** How long a long action may run before its end is no longer delivered. */
const TASK_TTL_MS = 24 * 60 * 60_000;
/** After an agent's write action answers, page writes within this long are still the agent's. */
const ACTING_GRACE_MS = Number(process.env.OPEN_ARTIFACTS_ACTING_GRACE_MS ?? 3_000);
/** `open: "after_first_write"`: how often to look for the content, how long to let it settle, and when to give up. */
const OPEN_POLL_MS = 1_000;
const OPEN_SETTLE_MS = 1_500;
const OPEN_GIVE_UP_MS = 30 * 60_000;
/**
 * The Shell's page (`GET /a/<id>`) starts opening the artifact's page and answers at once; its boot request
 * (`artifacts.boot`) takes that open's result when it settled no longer than this ago.
 */
const BOOT_REUSE_MS = 10_000;

/** A long action the agent started: its end goes to the caller. */
interface StartedTask {
  artifactId: string;
  action: string;
  caller: SessionRef;
  write: boolean;
  at: number;
}

/** Why a card has no preview, when trying again would not help: by the error's code, what the card is told. */
const CARD_PREVIEW_ERRORS: Readonly<Record<string, string>> = {
  no_browser: 'The preview needs Chrome, Chromium or Edge on this computer.',
  no_page: 'The artifact has no such page.',
  not_found: 'The artifact is no longer in the library.',
  unsupported: 'This kind of artifact has no preview here.',
};

/** Whether a file under an artifact's root is content (not a marker, agent state, a blob or the version history). */
function isContentPath(rel: string): boolean {
  const parts = rel.split('/');
  return !!rel && !parts.some((part) => part.startsWith('.')) && parts[0] !== '_agent' && parts[0] !== '_blobs' && parts[0] !== 'history';
}

/** Whether the folder holds any content file (looks a few levels deep). */
function hasContent(root: string, rel = '', depth = 0): boolean {
  if (depth > 4) return false;
  let entries: Dirent[];
  try {
    entries = readdirSync(join(root, rel), { withFileTypes: true });
  } catch {
    return false;
  }
  for (const entry of entries.slice(0, 500)) {
    const path = rel ? `${rel}/${entry.name}` : entry.name;
    if (!isContentPath(path)) continue;
    if (entry.isFile()) return true;
    if (entry.isDirectory() && hasContent(root, path, depth + 1)) return true;
  }
  return false;
}

/**
 * The content files under the folder as `path size mtime` lines, looking as deep and as wide as {@link hasContent}:
 * what was there before a first write (a template's starter), so that only a change to it counts as one.
 */
function contentPrint(root: string): string {
  const lines: string[] = [];
  const walk = (rel: string, depth: number): void => {
    if (depth > 4 || lines.length >= 2000) return;
    let entries: Dirent[];
    try {
      entries = readdirSync(join(root, rel), { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries.slice(0, 500)) {
      const path = rel ? `${rel}/${entry.name}` : entry.name;
      if (!isContentPath(path)) continue;
      if (entry.isDirectory()) walk(path, depth + 1);
      else if (entry.isFile()) {
        try {
          const st = statSync(join(root, path));
          lines.push(`${path} ${st.size} ${st.mtimeMs}`);
        } catch {
          // gone meanwhile
        }
      }
    }
  };
  walk('', 0);
  return lines.sort().join('\n');
}

const CONTENT_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json',
  '.map': 'application/json',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.pdf': 'application/pdf',
  '.wasm': 'application/wasm',
  '.msg': 'application/vnd.ms-outlook',
  '.glb': 'model/gltf-binary',
  '.fbx': 'model/x-fbx',
  '.stl': 'model/stl',
  '.usdz': 'model/vnd.usdz+zip',
  '.3mf': 'model/3mf',
};

/** A static entry's own origin: `http://<artifact id>.frame.localhost:<port>`. */

/** `GET /api/open-artifacts.type.icon?id=`: a type's icon, for the home page (not the Type API, despite its prefix). */
const TYPE_ICON_ROUTE = 'type.icon';

const contentType = (file: string): string => CONTENT_TYPES[extname(file).toLowerCase()] ?? 'application/octet-stream';

function sendJson(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(text),
    ...headers,
  });
  res.end(text);
}

function sendHtml(res: ServerResponse, html: string, contentSecurityPolicy: string | null = null): void {
  res
    .writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      ...(contentSecurityPolicy ? { 'Content-Security-Policy': contentSecurityPolicy } : {}),
    })
    .end(html);
}

/** A static type of an untrusted root (installed, or a project not trusted yet): its page is framed by the Shell. */
/** What an agent is told of `types.install`, `types.update` and `types.uninstall` ({@link personDecides}). */
const TYPE_CHANGES = 'Installing, updating and uninstalling a type are';
const TYPE_CHANGES_HOW = 'run open-artifacts types install | update | uninstall in their own terminal, or use the Types tab of the home page';

const restrictedStatic = (type: { trusted: boolean; entry: { kind: string } | null } | null | undefined): boolean => !!type && !type.trusted && type.entry?.kind === 'static';

function readBody(req: IncomingMessage, limit = 4 << 20): Promise<Buffer> {
  return new Promise((resolveBody, rejectBody) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > limit) {
        rejectBody(new OpenArtifactsError('too_large', 'The request body is too large.', { status: 413 }));
        req.destroy();
      } else chunks.push(chunk);
    });
    req.on('end', () => resolveBody(Buffer.concat(chunks)));
    req.on('error', rejectBody);
  });
}

/** A chosen thumbnail's bytes from its `data:image/jpeg;base64,` URL (at most 4 MiB), or `null` for none. */
function jpegOf(picture: unknown): Buffer | null {
  if (picture === null || picture === undefined || picture === '') return null;
  const prefix = 'data:image/jpeg;base64,';
  const image = typeof picture === 'string' && picture.startsWith(prefix) ? Buffer.from(picture.slice(prefix.length), 'base64') : null;
  if (!image || image.length < 4 || image[0] !== 0xff || image[1] !== 0xd8) throw new OpenArtifactsError('invalid_argument', 'picture: a JPEG as a data:image/jpeg;base64, URL, or null.');
  if (image.length > 4 << 20) throw new OpenArtifactsError('invalid_argument', 'picture: at most 4 MiB.', { status: 413 });
  return image;
}

async function readJsonBody<T = Record<string, unknown>>(req: IncomingMessage, limit?: number): Promise<Partial<T>> {
  const buffer = await readBody(req, limit);
  if (!buffer.length) return {};
  try {
    const parsed = JSON.parse(buffer.toString('utf8')) as unknown;
    return parsed && typeof parsed === 'object' ? (parsed as Partial<T>) : {};
  } catch {
    throw new OpenArtifactsError('invalid_argument', 'The body is not JSON.');
  }
}

/** The Chrome pictures of artifacts are taken with; refused without one. */
function pictureChrome(): string {
  const chrome = findChrome();
  if (!chrome) throw new OpenArtifactsError('unsupported', 'No Chrome on this computer to take the picture with.', { fix: 'Install Google Chrome, or set OPEN_ARTIFACTS_CHROME.' });
  return chrome;
}

/** The first language the browser asks for, as a `{lang}` placeholder takes it. */
const langOf = (req: IncomingMessage | undefined): string | undefined =>
  String(req?.headers['accept-language'] ?? '').split(',')[0]!.split(';')[0]!.trim() || undefined;

const isLoopback = (address: string | undefined): boolean => address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1';

const escapeHtml = (text: string): string =>
  text.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

/** JSON safe to put inside a `<script>`. */
const scriptJson = (value: unknown): string => JSON.stringify(value).replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');

function safeUserName(): string {
  try {
    return userInfo().username || 'You';
  } catch {
    return 'You';
  }
}

/** The HTTP status of a send's failure; 400 for what is wrong with the request itself. */
const SEND_STATUS: Partial<Record<SendErrorCode, number>> = {
  not_found: 404,
  not_granted: 403,
  unsupported: 409,
  busy: 409,
  previous_gone: 409,
  remote_changed: 409,
  too_large: 413,
  rate_limited: 429,
  upstream_error: 502,
  uncertain: 502,
  timeout: 504,
};

/** HTTP status of a failure. */
function statusOf(error: unknown): number {
  if (error instanceof OpenArtifactsError && error.status) return error.status;
  const { code } = errorBody(error);
  switch (code) {
    case 'not_found':
    case 'unknown_session':
      return 404;
    case 'unauthorized':
      return 401;
    case 'not_granted':
      return 403;
    case 'unsupported':
    case 'conflict':
    // Library folders (FOLDER_ERRORS): the request is sound, the library's state refuses it. A bad name is a 400.
    case 'folder_limit':
    case 'folder_full':
    case 'folder_depth_limit':
    case 'folder_cycle':
    case 'folder_closed':
    case 'folder_not_empty':
    case 'folder_stale':
    case 'moved_elsewhere':
      return 409;
    case 'too_large':
      return 413;
    case 'rate_limited':
      return 429;
    case 'server_failed':
      return 502;
    default:
      return 400;
  }
}

function listenOn(server: Server, port: number, host: string): Promise<number> {
  return new Promise((resolveListen, rejectListen) => {
    const onError = (error: Error): void => {
      server.off('listening', onListening);
      rejectListen(error);
    };
    const onListening = (): void => {
      server.off('error', onError);
      const address = server.address();
      resolveListen(typeof address === 'object' && address ? address.port : port);
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, host);
  });
}

/**
 * The prompt that hands an empty artifact to an agent. What goes in it comes from the person: a request written before
 * the prompt (the Shell's "What should it be?", `artifacts.create`'s `prompt`), else its title. With neither, the agent
 * asks them what it should be, rather than stopping with nothing to build from. It ends with
 * {@link TAKE_OVER_OTHER_HOME}: an agent on another home (a development app's own) stops rather than adopt the folder.
 */
export function takeOverPrompt(record: Pick<ArtifactRecord, 'id' | 'title' | 'root'>, typeTitle: string): string {
  const url = artifactUrl(record.id);
  return `Take over artifact ${url} (${typeTitle} "${record.title}", folder ${record.root}): call Artifact {action: "adopt", url: "${url}"} for the type's instructions, then build it as they say. What goes in it is what this message asks for; if neither this message nor the title says, ask the person in one short question what it should be, and build it once they answer. ${TAKE_OVER_OTHER_HOME}`;
}

/**
 * What a session is told when the person hands it an artifact from its page: {@link takeOverPrompt} for an empty one;
 * for one that is written, to adopt it, which also gives it what the person sent from the page, and to read it before
 * changing it (the words of the Shell's own take-over prompt).
 */
export function handOverPrompt(record: Pick<ArtifactRecord, 'id' | 'title' | 'root'>, typeTitle: string, empty: boolean): string {
  if (empty) return takeOverPrompt(record, typeTitle);
  const url = artifactUrl(record.id);
  return `Take over artifact ${url} (${typeTitle} "${record.title}", folder ${record.root}): call Artifact {action: "adopt", url: "${url}"} for the type's instructions and the messages sent from its page, then read it before you change it. ${TAKE_OVER_OTHER_HOME}`;
}

/**
 * Said after {@link handOverPrompt} when the person picked the new session in a comment's send box (`artifacts.start`
 * with `release`): the comment is posted right after, so a session that adopts the artifact and finds nothing yet
 * looks again rather than end.
 */
const COMMENT_FOLLOWS = 'The person is sending you a comment from its page: adopting hands it to you, or it comes to this session right after. Act on it.';

/** The Shell used when the built one is missing: the artifact page, framed full-screen. */
const FALLBACK_SHELL = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Open Artifacts</title>
<style>
  html, body { margin: 0; height: 100%; background: #fff; color: #222; font: 14px/1.5 system-ui, sans-serif; }
  iframe { display: block; border: 0; width: 100%; height: 100%; }
  .note { max-width: 640px; margin: 64px auto; padding: 0 24px; }
  pre { white-space: pre-wrap; background: #f4f4f4; padding: 12px; border-radius: 6px; }
  @media (prefers-color-scheme: dark) { html, body { background: #161616; color: #ddd; } pre { background: #222; } }
</style>
<script>window.__OPEN_ARTIFACTS_BOOT__ = ${BOOT_PLACEHOLDER};</script>
</head>
<body>
<script>
(() => {
  const boot = window.__OPEN_ARTIFACTS_BOOT__;
  document.title = boot.title;
  if (boot.page) {
    const at = new URL(boot.page, location.href);
    at.searchParams.set(${JSON.stringify(SHELL_PARAMS.shell)}, location.origin);
    at.searchParams.set(${JSON.stringify(SHELL_PARAMS.id)}, boot.id);
    // Under their names before the rename too: a page that bundles an older runtime finds its Shell by them.
    at.searchParams.set(${JSON.stringify(LEGACY_SHELL_PARAMS.shell)}, location.origin);
    at.searchParams.set(${JSON.stringify(LEGACY_SHELL_PARAMS.id)}, boot.id);
    const frame = document.createElement('iframe');
    frame.name = ${JSON.stringify(SHELL_FRAME_NAME)};
    const restricted = boot.pageKind === 'static' && Boolean(boot.sandbox);
    // A restricted static type's page (installed, or a project not trusted yet): no popups, no top navigation, and no
    // microphone, camera or screen to record.
    frame.allow = restricted ? 'clipboard-read; clipboard-write; fullscreen' : 'clipboard-read; clipboard-write; fullscreen; screen-wake-lock; microphone; camera; display-capture';
    if (restricted) frame.setAttribute('sandbox', boot.sandbox);
    frame.src = at.href;
    document.body.append(frame);
    return;
  }
  const note = document.createElement('div');
  note.className = 'note';
  const h = document.createElement('h1');
  h.textContent = boot.title;
  note.append(h);
  const p = document.createElement('p');
  p.textContent = boot.empty ? 'Nothing is written yet. Hand it to an agent with this prompt:' : (boot.problem || 'The page could not be opened.');
  note.append(p);
  if (boot.prompt) {
    const pre = document.createElement('pre');
    pre.textContent = boot.prompt;
    note.append(pre);
  }
  document.body.append(note);
})();
</script>
</body>
</html>
`;

/** Options of {@link Daemon}. */
export interface DaemonOptions {
  /** Port to listen on; `0` picks one. Default: settings `serverPort` (the next free one when taken). */
  port?: number;
  /** Exit after this long with nothing connected, ms; `0` never. Default `$OPEN_ARTIFACTS_IDLE_MS`, else 30 min. */
  idleMs?: number;
  /**
   * The process of the app this daemon ends with: once it is gone, the daemon closes. `null`: none. Default
   * `$OPEN_ARTIFACTS_APP_PID`, which the kit sets for a host with `daemon.endWithApp`.
   */
  appPid?: number | null;
  /** No log lines on stderr. */
  quiet?: boolean;
  /** The built Shell (`index.html` and assets). Default {@link defaultUiDir}`('shell')`. */
  shellDir?: string;
  /** The built home page. Default {@link defaultUiDir}`('home')`. */
  homeDir?: string;
  /** The built-in type root; `null` turns it off. Default: the repository's `artifact-types/`. */
  builtinTypesDir?: string | null;
  /** Require workspaces for local artifact creation and adoption. */
  workspaceFoldersOnly?: boolean;
  /**
   * Opens a page in this computer's browser, for harnesses whose profile says `open: "browser"`; `null` never does.
   * Default {@link systemBrowse}.
   */
  browse?: ((url: string) => boolean) | null;
  /**
   * Starts the Open Artifacts Desktop app with an `open-artifacts://artifact/<id>` link (`openInDesktop` on, the app not
   * connected): true when it was started. `null` never does. Default {@link systemLaunchDesktop}.
   */
  launchDesktop?: ((url: string) => Promise<boolean>) | null;
  /**
   * Shows an agent's page in the Orca workspace that holds the session's folder (`workspace`), when the browser step
   * did not open it (no screen here, or `$OPEN_ARTIFACTS_BROWSER` `orca`): true when it was shown. `null` never does.
   * Default {@link openPageInOrca}.
   */
  openInOrca?: ((workspace: string, url: string) => Promise<boolean>) | null;
  /** How long a closed `sample` consent dialog keeps an artifact from asking again, ms (tests). Default 30 s. */
  sampleConsentCooldownMs?: number;
  /** How a media source that binds a tool fetches its files at `https` addresses (tests point a name at this computer). */
  mediaToolFetch?: MediaFetchOptions;
  /** The services artifacts can be sent to (tests). Default: `send/providers/`. */
  sendProviders?: readonly SendProvider[];
  /** The bounds of an MCP event stream's heartbeat, ms (tests). Default `EVENT_HEARTBEAT` (`mcp-events.ts`). */
  mcpEventsHeartbeat?: { minMs: number; maxMs: number; defaultMs: number };
  /** The agent apps' command lines that can answer pages' model calls (tests). Default: the profiles' `generate`. */
  harnessCli?: () => Promise<CliSource[]>;
  /** The agents of the apps that host several (Paseo, Orca) the daemon can start a session of (default: the real ones). */
  hostStarters?: HostStarters;
  /** The apps the daemon can open with a message filled in (default: the profiles' links, this computer's apps). */
  appLinks?: AppLinks;
  /** Opens an existing owner session or activates its app on this computer (default: the profiles' `openSession`). */
  sessionOpener?: SessionOpener;
  /**
   * Waking idle agents in Orca terminals (`orca-wake.ts`), over the real Orca, screen and clock (tests): Orca's command
   * line and how it runs, whether this computer has a screen, timers and timings.
   */
  orcaWake?: Pick<OrcaWakerOptions, 'program' | 'run' | 'env' | 'screen' | 'now' | 'setTimer' | 'clearTimer' | 'timing'>;
  /** Wakes an idle session by its harness profile's `nudge` (tests). Default {@link nudgeSession}. */
  nudge?: (target: SessionRef, payload: WakePayload) => void;
  /** The service that syncs local copies of published artifacts (tests). */
  replicas?: Replicas;
}

/** A resolved artifact page. */
interface OpenPage {
  kind: ResolvedEntry['kind'];
  /** What the Shell frames (absolute). */
  page: string;
  page_url: string;
  lastUsed: number;
}

/** What opening an artifact's page for the Shell came to. */
interface ShellOpen {
  page: Omit<OpenPage, 'lastUsed'> | null;
  /** Why it could not open. */
  problem: string | null;
}

/** An open for the Shell: in flight, or settled at `at`; `taken` once a boot request has had it. */
interface ShellOpening {
  /** The Shell origin the open was for (the page registers it with its server). */
  shell: string | undefined;
  done: Promise<ShellOpen>;
  at: number | null;
  taken: boolean;
}

interface TypeEventClient {
  res: ServerResponse;
  typeId: string;
  ids: Set<string>;
}

/** Who reads a Library event stream as a session's monitor: the session it was started with, else what finds it. */
interface SessionMonitor {
  harness: string;
  session: string | null;
  pids: number[];
  workspace: string | null;
}

/** The monitor an event stream's request names (`monitor=<harness>`, see `watchWakes` in the CLI); none for a page's. */
function monitorOf(query: URLSearchParams): SessionMonitor | null {
  const harness = query.get('monitor');
  if (!harness) return null;
  const pids = (query.get('pids') ?? '').split(',').map(Number).filter((pid) => Number.isInteger(pid) && pid > 1);
  return { harness, session: query.get('session') || null, pids: pids.slice(0, 16), workspace: query.get('workspace') || null };
}

/** The inbox keys a session's hooks and calls take from: its own, and its workspace's (messages sent before its id was known). */
function turnKeysOf(session: SessionRef): Array<string | null> {
  return [sessionKeyOf(session), sessionKeyOf({ harness: session.harness, session: null, workspace: session.workspace })];
}

/** The daemon. Emits `exit` when it closes itself (idle, or the app it ends with has quit). */
export class Daemon extends EventEmitter<{ exit: [] }> {
  /** The listening port, once started. */
  port = 0;
  /** Bearer token of the Library and Harness APIs and MCP. */
  readonly token = randomBytes(24).toString('base64url');
  settings: OpenArtifactsSettings;
  private readonly ownerAccess: OwnerAccess;
  /** Only the authenticated HTTPS handlers mark requests. A header cannot opt a caller in. */
  private readonly ownerRequests = new WeakSet<IncomingMessage>();
  /** Install-time cloud presets (environment, `preset.json`), read once at construction. */
  private readonly preset: CloudPreset;
  readonly types: TypeRegistry;
  /** The marketplaces the gallery lists types from (`marketplaces.ts`): read only when asked, kept for later. */
  readonly marketplaces: Marketplaces;
  /** Anonymous statistics (`statistics.ts`): what is counted here and what is sent of it, once the person was told. */
  readonly statistics: Statistics;
  readonly store: ArtifactStore;
  /** The library's folders (`folders.json`): how the person organizes the library. */
  readonly folders: FolderStore;
  /** The default design system: a folder's, else the person's own (`design-defaults.ts`). */
  readonly designDefaults: DesignDefaults;
  readonly inbox: Inbox;
  /** Idle sessions whose own background hook waits for messages (`session.idle`). */
  private readonly idleWaits: IdleWaits;
  /** MCP clients' event streams and polls, and the logs of what they took (`mcp-events.ts`). */
  readonly mcpEvents: McpEventsHub;
  /** Where what pages sent to the agent stands, by request (`requests.ts`). */
  readonly requests: RequestLedger;
  /** The session keys whose harness runs a hook when the agent stops: the daemon hears those sessions' turns end. */
  /** Sessions that have run a `Stop` hook, by key: their turns end there, not when an artifact's page goes quiet. */
  private readonly stopHooks = new Set<string>();
  /** Sessions that have run a hook of a turn (`UserPromptSubmit`, `Stop`), by key: those hooks hand them what waits. */
  private readonly turnHooks = new Set<string>();
  /** Antigravity conversations checked against `GetConversation` for `parentConversationId` (subagents do not register as owners). */
  private readonly antigravitySubagents = new Map<string, boolean>();
  /** Whether the caller supplied a custom `nudge` callback (tests). */
  private readonly customNudge: boolean;
  /** Short-lived cache of `nudgeReady(harness)` so listing many artifacts checks an app's hub/command at most every 2 s. */
  private readonly nudgeChecks = new Map<string, { at: number; ok: boolean }>();
  /** In-flight automatic installs of official marketplace templates, keyed by slug. */
  private readonly entryInstalling = new Map<string, Promise<InstalledDirectTemplate & { alreadyInstalled?: boolean }>>();
  /** Templates agents need that the person decides about, in an app that carries Open Artifacts. */
  private readonly installRequests: InstallRequests;
  /** When {@link preinstall} last ran with something left to do; `Infinity`: nothing is left. */
  private preinstallAt = Infinity;
  private preinstalling: Promise<void> | null = null;
  readonly wake: WakeRouter;
  readonly servers: TypeServers;
  readonly tools: Tools;
  readonly harnesses: HarnessHub;
  private readonly workspaceFoldersOnly: boolean;
  /** Cloud remotes and the sync of what is published to them. */
  readonly link: LinkHub;
  /** The local copies of published artifacts and their sync (`replica/`). */
  readonly replicas: Replicas;
  /** What tells that service of opened artifacts, ended turns and closed pages. */
  private readonly replicaTriggers: ReplicaTriggers;
  private readonly titles: ArtifactTitles;
  /** Sharing artifacts to the web (the share service): the person's, never an agent tool's. */
  readonly webShare: WebShareHub;
  /** The sites artifacts are shared to: this network, the official site and the ones the person added (`sites.ts`). */
  readonly sites: SiteRegistry;
  /** An artifact's shares on those sites (`shares.ts`). */
  readonly shares: Shares;
  /** Library folders shared to sites, their sources and suggestions (`folder-shares.ts`). */
  readonly folderShares: FolderShares;
  /** Live data of published dashboards: the snapshots this computer takes for their hosts. */
  readonly data: DataRefresher;
  /** The runtimes on this computer and updates (`runtime.ts`). */
  readonly runtime: RuntimeManager;
  /** Pages' `sample` calls: the model gateway, consent, `models.json`, `grants.json` and usage (`models/`). */
  readonly models: ModelService;
  /** An artifact's `media` action (speech, transcripts, pictures, music, sound effects, video) and the `media.*` routes (`media/`). */
  readonly media: MediaService;
  readonly send: SendService;
  /** One-time file addresses of `media.create` calls (`/__media/…`). */
  readonly mediaLinks: MediaLinks;
  /** The pages live cards are pictured in (`/__card/…`). */
  private readonly cardPictures = new CardPictures(() => this.origin);
  /** The person's consent to pages' and editors' media calls (`grant/ask` with `cap: 'media'`). */
  readonly mediaConsent: MediaConsent;
  /** Connectors (`connectors.json`), for type servers and for pages' `use("mcp")` (page-mcp.ts). */
  readonly pageMcp: PageMcpService;
  /** The agent apps that can answer pages' `sample` calls (adapter, MCP sampling, command line). */
  readonly harnessSources: HarnessSources;
  /** MCP clients that declared `sampling`, and their streams (`GET /mcp`). */
  readonly mcpSampling = new McpSampling();
  /** The agents of Paseo and Orca that can start a session for an artifact (`host:<host>:<agent>`, host-starters.ts). */
  readonly hostStarters: HostStarters;
  readonly appLinks: AppLinks;
  readonly sessionOpener: SessionOpener;
  /** Wakes idle agents in Orca terminals by typing a line, where no Orca plugin does (`orca-wake.ts`). */
  readonly orcaWaker: OrcaWaker;
  /** Which Orca the sessions' Orca terminals belong to: a server, seen from a paired desktop, or the app here. */
  readonly orcaKind: OrcaKindProbe;
  /** Tool calls running now (a runtime switch waits for none). */
  private toolCalls = 0;
  readonly shellDir: string;
  readonly homeDir: string;
  readonly server: Server;

  private readonly wantPort: number;
  private readonly idleMs: number;
  private readonly appPid: number | null;
  private stopAppWatch: (() => void) | undefined;
  private readonly quiet: boolean;
  private readonly logFile: string;
  private readonly eventClients = new Set<ServerResponse>();
  /** The Library event streams a session's own monitor or channel bridge reads (`open-artifacts watch`, `mcp --channel`). */
  private readonly monitors = new Map<ServerResponse, SessionMonitor>();
  /** Artifacts whose Shell page this daemon served or booted since it started (see {@link shellShowing}). */
  private readonly shellsServed = new Set<string>();
  private readonly typeEventClients = new Set<TypeEventClient>();
  private readonly typeTokens = new Map<string, string>();
  /** Requests that came in under a path from before the rename (`adoptLegacyRequest`). */
  private readonly legacyRequests = new WeakSet<IncomingMessage>();
  private readonly tokenTypes = new Map<string, string>();
  private readonly pages = new Map<string, OpenPage>();
  /** Opens for the Shell by artifact id: one in flight per artifact, kept {@link BOOT_REUSE_MS} once settled. */
  private readonly shellOpens = new Map<string, ShellOpening>();
  private readonly watchers = new Map<string, { watcher: FSWatcher; stop: () => void }>();
  private readonly contentStamps = new Map<string, { at: number; value: string; stamp: string }>();
  /** What page artifacts say of themselves in their head (description, thumbnails). */
  readonly pageMeta = new PageMetaCache();
  /** Long actions the agent started, by `<type>:<task>`. */
  private readonly tasks = new Map<string, StartedTask>();
  /** Ends that came before their start was known (a quick task), by `<type>:<task>`. */
  private readonly earlyEnds = new Map<string, { body: TypeApiTask; at: number }>();
  /** Write actions of the agent running on an artifact, and until when their page writes count as the agent's. */
  private readonly acting = new Map<string, { running: number; until: number }>();
  /** Pages waiting for the agent's first write, by artifact id: stops the wait. */
  private readonly pendingOpens = new Map<string, () => void>();
  private readonly changelog: ReturnType<typeof daemonChangelog>;
  private hosts = new Set<string>();
  private lastActivity = Date.now();
  private timer: ReturnType<typeof setInterval> | undefined;
  private closed = false;

  constructor(options: DaemonOptions = {}) {
    super();
    ensureDir(openArtifactsHome(), 0o700);
    ensureDir(files.logs());
    this.preset = readPreset();
    // Read again for each daemon: a limit that does not read stops the start (`embedding-host.ts`).
    const host = embeddingHost({ fresh: true });
    this.settings = loadSettings(this.preset);
    this.wantPort = options.port ?? this.settings.serverPort;
    this.idleMs = options.idleMs ?? Number(process.env.OPEN_ARTIFACTS_IDLE_MS ?? 30 * 60_000);
    this.appPid = options.appPid !== undefined ? options.appPid : pidOf(process.env[APP_PID_VARIABLE]);
    this.quiet = options.quiet ?? false;
    this.shellDir = resolve(options.shellDir ?? defaultUiDir('shell'));
    this.homeDir = resolve(options.homeDir ?? defaultUiDir('home'));
    this.logFile = files.daemonLog();
    const log = (line: string): void => this.log(line);
    if (host) log(`this home belongs to ${hostTitle(host.host)} (${host.host.harness}): ${files.host()}, sha256 ${host.digest}`);
    const unread = hostWarning();
    if (unread) log(unread);
    this.types = new TypeRegistry(() => this.settings, options.builtinTypesDir !== undefined ? { builtinDir: options.builtinTypesDir } : {});
    this.statistics = new Statistics({
      settings: () => loadSettings(this.preset),
      version: VERSION,
      log,
      // The home page reads the marketplaces' entries again: their cards show the counts.
      changed: () => !this.closed && this.broadcast({ type: 'types/changed' }),
    });
    this.marketplaces = new Marketplaces({
      // Read from the file each time: an `allowedMarketplaces` written there by hand is in effect at once.
      settings: () => loadSettings(this.preset),
      changed: () => (this.settings = loadSettings(this.preset)),
      locals: () => this.localTypes(),
      installs: { kept: () => this.statistics.kept(), read: () => this.statistics.installs() },
    });
    this.workspaceFoldersOnly = options.workspaceFoldersOnly === true;
    this.store = new ArtifactStore(this.workspaceFoldersOnly);
    this.folders = new FolderStore(this.store);
    this.designDefaults = new DesignDefaults(this.store, this.folders);
    this.harnessSources = new HarnessSources({
      // The hub is made below; it is there before any call asks.
      adapters: () =>
        (this.harnesses?.samplers() ?? []).map((conn) => ({
          harness: conn.harness!,
          ...(typeof conn.caps.agentName === 'string' && conn.caps.agentName ? { agentName: conn.caps.agentName } : {}),
          caps: conn.caps.sample as AdapterSampleCaps,
          round: (params, onDelta, signal) => this.harnesses.sampleRound(conn, params, { onDelta, signal, timeoutMs: SAMPLE_ROUND_TIMEOUT_MS }),
        })),
      mcp: () => this.mcpSampling.samplers(),
      ...(options.harnessCli ? { cli: options.harnessCli } : {}),
    });
    this.hostStarters = options.hostStarters ?? new HostStarters({ log });
    this.appLinks = options.appLinks ?? new AppLinks({ log });
    this.sessionOpener = options.sessionOpener ?? new SessionOpener({ log });
    this.models = new ModelService({
      harnesses: this.harnessSources,
      emit: (event) => this.libraryEvent(event),
      shellShowing: (id) => this.shellShowing(id),
      // The local Shell, also for a published artifact: the permission is this computer's.
      shellUrl: (id) => `${this.origin}/a/${id}`,
      log,
      ...(options.sampleConsentCooldownMs !== undefined ? { consentCooldownMs: options.sampleConsentCooldownMs } : {}),
    });
    this.mediaLinks = new MediaLinks(() => this.origin);
    this.media = new MediaService({
      // One usage log for models and media: media records carry their kind.
      usage: this.models.usage,
      usageChanged: (artifactId) => this.libraryEvent({ type: 'media/used', artifactId }),
      log,
      // The hub is made below; it is there before any call asks.
      adapters: () =>
        (this.harnesses?.mediaMakers() ?? []).map((conn) => ({
          harness: conn.harness!,
          title: (typeof conn.caps.agentName === 'string' && conn.caps.agentName) || this.harnesses.titleOf(conn.harness!) || conn.harness!,
          caps: conn.caps.media ?? {},
          create: (params, onProgress, signal, timeoutMs) => this.harnesses.mediaCreate(conn, params, { onProgress, signal, timeoutMs }),
        })),
      titleOf: (harness) => this.harnesses?.titleOf(harness) ?? harness,
      artifactSource: (id, kind) => this.models.grants.mediaSource(id, kind),
      artifactOf: (id) => {
        const record = this.store.get(id);
        if (!record) return undefined;
        return { title: record.title, ...(record.owner?.harness ? { owner: { harness: record.owner.harness, session: record.owner.session ?? null, workspace: record.owner.workspace ?? null } } : {}) };
      },
      links: this.mediaLinks,
      // A media call that answered `{task, pending: true}` ends as a task of the artifact's type.
      taskEnded: (typeId, body) => this.taskEnded(typeId, body),
      // Settings shows, for each kind, the types whose manifest says they use it.
      typesUsing: () => this.types.list().filter((t) => t.enabled && t.media?.length).map((t) => ({ id: t.id, name: t.name, media: t.media ?? [] })),
      // A source that binds a tool of a connector calls it through the one place connectors run (made below).
      tools: {
        problem: (server, mode) => this.pageMcp.boundProblem(server, mode),
        tools: (server, artifact) => this.pageMcp.boundTools(server, artifact),
        call: (server, tool, args, options) => this.pageMcp.boundCall(server, tool, args, options),
        servers: (only) => this.pageMcp.boundServers(only),
      },
      ...(options.mediaToolFetch ? { toolFetch: options.mediaToolFetch } : {}),
    });
    this.send = new SendService({
      providers: options.sendProviders ?? sendProviders,
      source: (id) => this.tools.sendSource(id),
      known: (id) => !!this.store.get(id) || !!this.store.trashed(id),
      port: () => this.port,
      emit: (event) => this.libraryEvent(event),
      log,
      taskEnded: (typeId, body) => this.taskEnded(typeId, body),
    });
    // What was sent of an artifact outlives its move to the trash, and goes once it is in neither place.
    this.send.prune();
    this.mediaConsent = new MediaConsent({
      grants: this.models.grants,
      emit: (event) => this.libraryEvent(event),
      shellShowing: (id) => this.shellShowing(id),
      shellUrl: (id) => `${this.origin}/a/${id}`,
      log,
    });
    this.pageMcp = new PageMcpService({
      grants: this.models.grants,
      emit: (event) => this.libraryEvent(event),
      shellShowing: (id) => this.shellShowing(id),
      shellUrl: (id) => `${this.origin}/a/${id}`,
      // The hub is made below; it is there before any call asks.
      hosts: () =>
        (this.harnesses?.mcpProxies() ?? []).map((conn) => ({
          harness: conn.harness!,
          title: this.harnesses.agentNameOf(conn.harness),
          key: conn.id,
          listTools: (params) => conn.call('mcp.listTools', params, { timeoutMs: 15_000 }),
          callTool: (params, signal) => this.harnesses.mcpCall(conn, params, signal),
        })),
      log,
      // "Don't allow" on a confirmation cools down as a closed model dialog does.
      ...(options.sampleConsentCooldownMs !== undefined ? { confirmCooldownMs: options.sampleConsentCooldownMs } : {}),
    });
    // Where what pages sent stands, by request: told of every message that comes to wait or is taken, here and by
    // the router's live delivery, and of every turn's end; read by the pages (`presenceOf`, `request/state`).
    this.requests = new RequestLedger({
      goneMs: ownerGoneMs,
      changed: (artifactId, entry) => {
        this.broadcast({
          type: 'request/state',
          artifactId,
          id: entry.id,
          kind: entry.kind,
          state: entry.state,
          at: entry.at,
          ...(entry.text ? { text: entry.text, ...(entry.images?.length ? { images: entry.images } : {}) } : {}),
          ...(entry.reply ? { reply: entry.reply, ...(entry.repliedAt ? { repliedAt: entry.repliedAt } : {}) } : {}),
        });
        // One a site sent here: its pages read where it stands from the site, which is told.
        if (entry.origin) this.link?.requestState(entry.origin, artifactId, entry);
      },
    });
    // A session took page requests that waited for it (or an adapter put them back): their pages show it.
    this.inbox = new Inbox({
      queued: (key, messages) => {
        this.requests.waiting(messages);
        this.wake?.follow(key, messages);
        this.idleWaits.queued(key);
      },
      taken: (key, messages) => {
        this.requests.taken(messages, key);
        this.wakesMoved(key, messages, 'taken');
      },
      returned: (key, messages) => {
        this.requests.waiting(messages);
        this.wakesMoved(key, messages, 'inbox');
        this.wake?.follow(key, messages);
        this.idleWaits.queued(key);
      },
    });
    this.idleWaits = new IdleWaits({ waits: (key) => this.inbox.count(key) > 0, changed: () => this.listeningChanged() });
    // What the ledger says waits and no inbox holds went nowhere while the daemon was down.
    this.requests.reconcile(this.inbox.all());
    this.mcpEvents = new McpEventsHub({
      inbox: this.inbox,
      ownerOf: (id) => this.store.get(id)?.owner ?? null,
      logLine: log,
      ...(options.mcpEventsHeartbeat ? { heartbeat: options.mcpEventsHeartbeat } : {}),
      changed: () => this.listeningChanged(),
    });
    const orcaCli = options.orcaWake ?? {};
    this.orcaKind = new OrcaKindProbe({
      ...(orcaCli.program ? { program: orcaCli.program } : {}),
      ...(orcaCli.run ? { run: orcaCli.run } : {}),
      ...(orcaCli.env ? { env: orcaCli.env } : {}),
      ...(orcaCli.now ? { now: orcaCli.now } : {}),
      log,
    });
    this.orcaWaker = new OrcaWaker({
      ...orcaCli,
      settings: () => this.settings.orca,
      server: () => this.orcaKind.known() === 'server',
      // The hub is made below; it is there before any wake.
      paneOf: (target) => this.harnesses?.orcaPaneOf(target) ?? null,
      workspaceOf: (target) => this.harnesses?.workspaceOf(target) ?? target.workspace,
      waiting: (target) => {
        const key = sessionKeyOf(target);
        return key ? this.inbox.count(key) : 0;
      },
      log,
    });
    this.customNudge = !!options.nudge;
    const nudge = options.nudge ?? ((target: SessionRef, payload: WakePayload) => void nudgeSession(target, payload.artifact, { log }));
    this.wake = new WakeRouter({
      store: this.store,
      inbox: this.inbox,
      live: () => this.harnesses,
      requests: this.requests,
      viewUrl: (id) => this.viewUrl(id),
      log,
      emit: (event) => this.broadcast(event),
      // A session in an Orca terminal, where nothing else starts its turn: a line typed there does, instead of its
      // profile's nudge (Codex's `codex queue` included), as the Orca plugin does where it runs.
      nudge: (target, payload) => {
        // A background hook of the session waits for this message and starts the turn itself (`session.idle`).
        if (this.idleWaits.has(sessionKeyOf(target))) return true;
        if (this.orcaWaker.claims(target)) {
          this.orcaWaker.add(target, payload);
          return true;
        }
        const ok = this.wakesSession(target);
        nudge(target, payload);
        return ok;
      },
      delivered: (session, artifactId) => this.harnesses?.touch(session, artifactId, 'wake'),
      commented: () => this.statistics.commented(),
    });
    this.servers = new TypeServers({ daemonUrl: () => this.origin, tokenFor: (typeId) => this.typeToken(typeId), log, changed: () => this.harnesses?.embed.originsChanged() });
    const browse = options.browse === undefined ? systemBrowse : options.browse;
    this.browse = browse;
    this.link = new LinkHub({
      store: this.store,
      inbox: this.inbox,
      settings: () => this.settings,
      wake: (id, item) => this.queuePageWake(id, item),
      stage: (id, request) => this.wake.stage(id, request),
      fromSite: (id, items, name) => this.requests.from(id, items, name),
      sentFrom: (name) => this.requests.sentFrom(name),
      agentOf: (record) => this.agentForSite(record),
      openAgent: (record, fresh, name) => this.openForSite(record, fresh, name),
      archive: (record) => this.archiveBytes(record),
      browse,
      log,
      version: VERSION,
      // Written to the new keys (`sharing.defaultSite`, `sharing.autoShare`); the older `cloud` keys stay as they are.
      saveCloud: (patch) => {
        this.saveSharing({
          ...(patch.default !== undefined ? { defaultSite: patch.default || '' } : {}),
          ...(patch.publish ? { autoShare: patch.publish } : patch.publish === null ? { autoShare: null } : {}),
        });
      },
      autoSite: () => this.sites.autoSite(),
      insecureHttp: () => this.preset.insecureHttp === true,
      // A failed automatic publish: the artifact's Share panel reads its card again (`ShareSiteView.autoShare`).
      autoChanged: (id) => this.broadcast({ type: 'artifacts/changed', id }),
      localOnly: (record) => siteRefusal(this.types.get(record.type, record.owner?.workspace ?? undefined)),
      needsPages: (record) => isBuiltinPage(this.types.get(record.type, record.owner?.workspace ?? undefined)),
      siteType: (record) => {
        const type = this.types.get(record.type, record.owner?.workspace ?? undefined);
        return type && isSiteKindType(type) ? type : null;
      },
      packType: (type, workspace) => packTypeBytes(type.dir, { settings: this.settings, registry: this.types, workspace: workspace ?? this.settings.homeWorkspace }),
      data: {
        published: (id) => this.data.published(id),
        requested: (id, queries) => void this.data.refresh(id, { ...(queries ? { queries } : {}), reason: 'asked from the host' }),
        unpublished: (record) => void this.data.unpublished(record),
      },
    });
    this.replicas =
      options.replicas ??
      new ReplicaService({
        hub: this.link,
        store: this.store,
        inbox: this.inbox,
        settings: () => this.settings,
        merge: mergeFiles,
        typeOf: (record) => this.typeOf(record),
        history: (record, action, args) => {
          const type = this.typeOf(record);
          if (!type?.entry || type.entry.kind === 'static' || !type.entry.actions || typeLocation(type).remote) throw new OpenArtifactsError('unsupported', `${record.type} keeps no version history here.`);
          return this.servers.call(type, 'POST', `${TYPE_SERVER_ROUTES.actions}${encodeURIComponent(action)}`, { id: record.id, root: this.store.authorizedRoot(record), args }, undefined, ACTION_CALL_MS);
        },
        stores: {
          merge: (record, request) => this.storeAction(record, STORE_ACTIONS.merge, request),
          apply: (record, request) => this.storeAction(record, STORE_ACTIONS.apply, request),
        },
        pull: {
          types: this.types,
          workspace: () => this.settings.homeWorkspace ?? null,
          place: (title) => {
            const base = this.tools.resolveFolder(undefined, { harness: 'home', session: null, workspace: this.settings.homeWorkspace ?? null }, title);
            let dest = base;
            for (let n = 2; existsSync(dest); n++) dest = `${base}-${n}`;
            return dest;
          },
        },
        siteName: (remote) => {
          const site = this.sites.get(this.sites.siteIdOfRemote(remote));
          return site ? this.sites.view(site).name : null;
        },
        log,
      });
    // Only the Shells and the library page follow it: an adapter's session is told of a conflict by the service.
    this.replicas.onStatus((status) => this.libraryEvent({ type: REPLICA_EVENT, id: status.id, status }));
    this.replicaTriggers = new ReplicaTriggers({ replicas: () => this.replicas, store: this.store });
    this.webShare = new WebShareHub({
      store: this.store,
      settings: () => this.settings,
      version: VERSION,
      browse,
      log,
      emit: (event) => this.libraryEvent(event),
      preview: (record) => this.sharePreview(record),
      pictures: (record) => sharePictures(record, { store: this.store, servers: this.servers, typeOf: (r) => this.typeOf(r), openPage: (r) => this.openPage(r), log }),
      defaultEndpoint: () => this.sites.defaultSnapshotEndpoint(),
      refusal: (endpoint) => this.sites.endpointRefusal(endpoint),
      shareEnded: (id, share) => this.folderShares?.shareEnded(id, share),
      shareBack: (id, share, folders) => this.folderShares?.shareBack(id, share, folders),
      // A type with a page of its own goes to a service that does not show it as a page made with its type's page.
      typeOf: (record) => this.typeOf(record),
      ...(Number(process.env.OPEN_ARTIFACTS_SHARE_AUTO_MS) > 0 ? { autoDelayMs: Number(process.env.OPEN_ARTIFACTS_SHARE_AUTO_MS) } : {}),
      ...(Number(process.env.OPEN_ARTIFACTS_SHARE_AUTO_MIN_MS) >= 0 && process.env.OPEN_ARTIFACTS_SHARE_AUTO_MIN_MS ? { autoMinIntervalMs: Number(process.env.OPEN_ARTIFACTS_SHARE_AUTO_MIN_MS) } : {}),
    });
    this.data = new DataRefresher({
      store: this.store,
      settings: () => this.settings,
      run: async (record, args) => {
        const type = this.typeOf(record);
        if (!type) throw new OpenArtifactsError('not_found', `The type ${record.type} is not installed.`);
        return this.servers.call<DataRefreshResult>(type, 'POST', `${TYPE_SERVER_ROUTES.actions}${encodeURIComponent(DATA_REFRESH_ACTION)}`, { id: record.id, root: this.store.authorizedRoot(record), args }, undefined, DATA_REFRESH_MS);
      },
      sync: async (id) => void (await (this.replicas.isLocal(this.store.get(id)) ? this.replicas.sync(id, { reason: 'asked' }) : this.link.syncNow(id))),
      owner: (record) => this.link.ownerName(record),
      log,
    });
    this.sites = new SiteRegistry({
      settings: () => this.settings,
      store: this.store,
      link: this.link,
      webShare: this.webShare,
      preset: () => this.preset,
      save: (patch) => this.saveSharing(patch),
      sharedOnLan: (record) => this.lanState(record)?.shared === true,
      log,
    });
    this.shares = new Shares({
      store: this.store,
      sites: this.sites,
      link: this.link,
      replicas: this.replicas,
      webShare: this.webShare,
      local: (record) => this.shareOf(record),
      localRefusal: (record) => {
        const type = this.typeOf(record);
        const entry = type?.entry;
        return type && entry && entry.kind !== 'static' && entry.share ? null : `${type?.title ?? record.type} pages cannot be shared on the network.`;
      },
      lanState: (record) => this.lanState(record),
      dataStatus: (id) => this.data.status(id),
      confirmData: async (id, on) => void (await this.data.confirm(id, on)),
      customType: (record) => {
        const type = this.types.get(record.type, record.owner?.workspace ?? undefined);
        return !!type && isSiteKindType(type);
      },
      changed: (id) => this.broadcast({ type: 'artifacts/changed', id }),
      foldersOf: (record, site) => this.folderShares.foldersOf(record, site),
      excludeEverywhere: (id, site) => this.folderShares.excludeEverywhere(id, site),
      log,
    });
    this.folderShares = new FolderShares({
      store: this.store,
      folders: this.folders,
      sites: this.sites,
      webShare: this.webShare,
      link: this.link,
      changed: (ids) => {
        for (const id of ids) {
          this.shares.accessChanged(id);
          this.broadcast({ type: 'artifacts/changed', id });
        }
      },
      emit: (event) => this.libraryEvent(event),
      log,
      ...(Number(process.env.OPEN_ARTIFACTS_SHARE_AUTO_MS) > 0 ? { autoDelayMs: Number(process.env.OPEN_ARTIFACTS_SHARE_AUTO_MS) } : {}),
    });
    this.folders.extend = (view, record, all, artifacts) => this.folderShares.extendView(view, record, all, artifacts);
    this.titles = new ArtifactTitles({ store: this.store, servers: this.servers, link: this.link, typeOf: (record) => this.typeOf(record), log });
    this.tools = new Tools({
      types: this.types,
      store: this.store,
      inbox: this.inbox,
      harnesses: () => this.harnesses,
      settings: () => this.settings,
      workspaceFoldersOnly: this.workspaceFoldersOnly,
      viewUrl: (id) => this.viewUrl(id),
      libraryFolder: (id) => this.folders.get(id) !== null,
      folderPathOf: (id) => this.folders.pathOf(this.store.get(id)?.folderId),
      libraryFolders: () => {
        const all = this.folders.list();
        const nodes = this.folders.artifactNodes();
        return all.map((record) => {
          const view = this.folders.view(record, all, nodes);
          const system = view.designSystem ? { design_system: { url: artifactUrl(view.designSystem.id), title: view.designSystem.title, from: view.designSystem.from } } : {};
          return { id: record.id, name: record.name, path: this.folders.pathOf(record.id)?.path ?? record.name, parent: view.parentId, shared: view.shared, ...system };
        });
      },
      designDefault: (folderId) => this.designDefaults.for(folderId),
      // As `folders.move` from an agent's session: never previewed, never sent (what joins a shared folder waits).
      moveToFolder: (id, to, from) => {
        const before = this.folders.liveId(this.store.get(id)?.folderId);
        const { moved } = this.folders.moveArtifact(id, to, from);
        this.folderShares.personChanged([before, to], { agent: true });
        return { moved };
      },
      created: (record) => this.folderShares.created(record),
      made: ({ caller, type, template }) => {
        // An entry of the official marketplace may be a type with a page of its own, not a template on another type.
        const from = (template ?? type).scope === 'installed' ? installedIndex().types[(template ?? type).id]?.marketplace : undefined;
        const official = from && this.marketplaces.officialInstall(from) ? from.slug : null;
        this.statistics.created({
          type: type.id,
          builtin: type.scope === 'builtin',
          agent: caller.harness === HOME_HARNESS ? null : caller.harness,
          ...(template || official ? { template: official } : {}),
        });
      },
      descriptionOf: (record) => this.pageMetaOf(record)?.description ?? null,
      // quickstart's `available`: what the marketplaces were last read as, never the network.
      available: (intent) => this.marketplaces.available(intent, new Set(this.localTypes().map((t) => t.uid).filter((u): u is string => !!u))),
      // A type_url naming a template's entry (`<slug>@<marketplace>`): the same, never the network.
      entry: (slug, marketplace) => this.marketplaces.lookup(slug, marketplace),
      // On-demand lookup and automatic install of missing templates, from the marketplaces an agent installs from.
      resolveDirect: async (typeId) => {
        // The app's own templates are on their way: the first call after a start waits for them, not for a network that is
        // not there.
        await Promise.race([this.preinstalling, new Promise((done) => setTimeout(done, PREINSTALL_WAIT_MS).unref())]);
        return this.marketplaces.resolveDirect(typeId);
      },
      installDirect: (entry, caller) => this.installEntry(entry, { by: sessionKeyOf(caller) ?? caller.harness, workspace: caller.workspace, agent: true }),
      requestInstall: (entry, caller) => this.installRequests.ask(entry, caller),
      asksInstall: (caller) => this.installRequests.asks(caller),
      directQuickstart: (intent) => this.marketplaces.directQuickstart(intent, new Set(this.localTypes().map((t) => t.uid).filter((u): u is string => !!u))),
      // The library page, or the home page when this build has none.
      homeUrl: () => `${this.origin}${existsSync(join(this.homeDir, 'library', 'index.html')) ? LIBRARY_PATH : '/'}`,
      openPage: (record) => this.openPage(record),
      reopenPage: (record) => this.reopenPage(record),
      reach: (type) => this.servers.reach(type),
      typeAction: (type, record, name, args, timeoutMs = ACTION_CALL_MS) =>
        this.servers.call(type, 'POST', `${TYPE_SERVER_ROUTES.actions}${encodeURIComponent(name)}`, { id: record.id, root: this.store.authorizedRoot(record), args }, undefined, timeoutMs),
      typeActions: (type, options) => this.servers.actions(type, options),
      shareOf: (record) => this.shareOf(record),
      networkSharing: async (id, on, role) => {
        if (on) await this.shares.start({ id, site: LOCAL_SITE, role });
        else await this.shares.stop({ id, site: LOCAL_SITE });
      },
      log,
      taskStarted: ({ record, type, task, action, effect, caller }) => this.taskStarted(type.id, task, { artifactId: record.id, action, caller, write: effect === 'write', at: Date.now() }),
      media: this.media,
      send: this.send,
      agentActing: (id, phase) => this.agentActing(id, phase),
      openAfterFirstWrite: (record, caller) => this.openAfterFirstWrite(record, caller),
      cancelOpenAfterFirstWrite: (id) => this.pendingOpens.get(id)?.(),
      link: this.link,
      ownership: new Ownership({
        store: this.store,
        hub: () => this.harnesses ?? null,
        log,
        // Its writer took an artifact nobody owned, or one whose owner was gone (what waited for that owner has moved
        // to this one's inbox already): what was sent from it goes with this call's result, or, for a write an adapter
        // saw, to the session now.
        claimed: (id, owner, seen) => {
          this.wake.handOff(id, owner, 'wrote');
          if (seen) this.wake.deliverWaiting(id, owner).catch((error: unknown) => log(`wake ${id}: delivering what waited failed: ${(error as Error)?.message ?? error}`));
        },
      }),
      touched: (caller, id) => {
        this.harnesses?.touch(caller, id);
        this.replicaTriggers.worked(caller, id);
      },
      replicas: this.replicas,
      setReplicaMode: (id, mode) => this.setReplicaMode(id, mode),
      replyRequest: (id, threadId, text, opts) => this.requests.reply(id, threadId, text, opts)?.id ?? null,
      handOff: (id, owner, how) => this.wake.handOff(id, owner, how),
      importShared: async (source, how) => {
        const copy = await fetchLinkedCopy(source, { findType: copyTypeFinder(this.types, how.workspace) });
        const title = copy.title;
        const done = await this.importArchive(copy.archive, {
          label: copy.label,
          copyOf: copy.copyOf,
          workspace: how.workspace,
          where: (read) => how.dest(title || read.top),
          adopt: (root) => how.adopt(root, title || undefined),
          asked: how.asked,
        });
        return { record: done.record, files: copy.files, bytes: copy.bytes, copiedFrom: copy.copiedFrom, notes: copy.notes };
      },
    });
    this.guardToolCalls();
    this.runtime = new RuntimeManager({
      version: VERSION,
      own: ownRuntime(),
      log,
      // Not to an adapter that said `bundled`: it updates its own runtime.
      broadcast: (event, skip) => {
        for (const conn of this.harnesses?.connections ?? []) if (conn.authed && conn.subscribed && !(conn.harness && skip.has(conn.harness))) conn.notify('event', event);
      },
      idle: () => this.idleForSwitch(),
      connected: () => [...new Set([...this.harnesses.connections].filter((c) => c.authed && c.harness).map((c) => c.harness!))],
      switchTo: (candidate, env) => {
        this.close(`leaving for runtime ${candidate.version}`);
        // A daemon inside an Electron process (Node children in threads) leaves the new runtime to the app that started
        // this one: its harness reconnects and the kit starts the newest. Spawning its executable here would start the
        // app, not a daemon.
        const choice = nodeChildren();
        if (choice.mode === 'threads' && process.versions.electron) this.log(`runtime: leaving for ${candidate.version}; the app that started this daemon starts it (${choice.detail})`);
        else startDaemonProcess(candidate.bin, { env });
        this.emit('exit');
      },
      ...(process.env.OPEN_ARTIFACTS_RUNTIME_CHECK_DELAY_MS ? { checkDelayMs: Number(process.env.OPEN_ARTIFACTS_RUNTIME_CHECK_DELAY_MS) } : {}),
    });
    this.changelog = daemonChangelog({
      version: VERSION,
      available: () => {
        const status = this.runtime.status();
        const policy = status.policy.update;
        return { version: policy === 'off' || policy === 'bundled' ? null : (status.check?.available ?? null), registry: status.registry };
      },
    });
    this.installRequests = new InstallRequests({
      takes: () => {
        const app = currentHost()?.harness;
        return !!app && harnessProfile(app).caps?.installs === true;
      },
      send: (request) => this.harnesses.askInstall(request),
      install: async (entry) => (await this.installEntry(entry, { by: 'the person, for an agent', workspace: null })).id,
      installed: (entry) => this.installedFrom(entry),
      known: (entry) => Object.hasOwn(this.settings.marketplaces ?? {}, parseEntryKey(entry)?.marketplace ?? ''),
      tell: (session, message) => this.wake.send(session, message),
      log,
    });
    this.harnesses = new HarnessHub({
      installs: this.installRequests,
      runtime: this.runtime,
      token: this.token,
      version: VERSION,
      tools: this.tools,
      inbox: this.inbox,
      pollTook: (key, messages) => this.requests.taken(messages, key),
      turnEnded: (session) => {
        this.requests.turnEnded(turnKeysOf(session));
        this.replicaTriggers.turnEnded(turnKeysOf(session));
      },
      log,
      browse,
      openInDesktop: () => this.settings.openInDesktop === true,
      launchDesktop: options.launchDesktop === undefined ? systemLaunchDesktop : options.launchDesktop,
      openInOrca: options.openInOrca === undefined ? (workspace, url) => openPageInOrca({ workspace, viewUrl: url }, { log }) : options.openInOrca,
      orcaServer: async (ref) => {
        const folder = this.harnesses?.workspaceOf(ref) ?? ref.workspace;
        return (await this.orcaKind.read(folder && isAbsolute(folder) && existsSync(folder) ? folder : undefined)) === 'server';
      },
      openArtifacts: async (url, caller) => {
        const result = await this.tools.call('Artifact', { action: 'open', url }, caller);
        if (result.error) throw new OpenArtifactsError(result.error.code, result.error.message);
        return { opened: !!result.opened, ...(typeof result.view_url === 'string' ? { view_url: result.view_url } : {}) };
      },
    });
    this.harnesses.on('changed', () => this.broadcast({ type: 'harness/changed' }));
    // A session's title, model or effort was read anew: the Shell and the pages show it.
    this.harnesses.on('info', () => this.broadcast({ type: 'harness/changed' }));
    // An app that connected with `caps.sample` stays listed once it goes (unavailable, "not connected").
    this.harnesses.on('changed', () => void this.harnessSources.all());
    // An adapter that lent `host:` connectors went away: its tool list is not kept.
    this.harnesses.on('changed', () => this.pageMcp.hostsChanged());
    this.configureEmbedding();
    this.store.on('changed', (record: StoreChange) => {
      if (record.removed) {
        this.closePage(record);
        this.replicaTriggers.removed(record.id);
        // A deleted artifact's permissions go with it (grants.json); one put back asks again.
        if (this.models.forget(record.id)) this.log(`sample: forgot the model permissions of the deleted artifact ${record.id}`);
        this.pageMcp.forget(record.id);
        this.mediaConsent.dropArtifact(record.id);
        this.requests.forget(record.id);
        this.webShare.removed(record.id);
        this.shares.removed(record.id);
        this.folderShares.trashed(record.id);
      } else {
        this.webShare?.recordChanged(record);
        this.replicaTriggers.settle(record.id);
      }
      this.broadcast({ type: 'artifacts/changed', id: record.id, ...(record.removed ? { removed: true } : {}) });
    });
    this.folders.on('changed', () => this.broadcast({ type: 'folders/changed' }));
    this.types.on('changed', () => {
      this.servers.typesChanged(
        (id, old) =>
          this.types.scanRoot({ root: old.root, scope: old.scope, trusted: old.trusted, ...(old.scope === 'installed' ? { deny: BUILTIN_TYPE_IDS } : {}) }).find((t) => t.id === id) ?? null,
      );
      this.broadcast({ type: 'types/changed' });
      this.harnesses.embed.originsChanged();
    });
    this.ownerAccess = new OwnerAccess({
      request: (req, res) => {
        this.ownerRequests.add(req);
        return this.onRequest(req, res);
      },
      page: (req, res) => {
        this.ownerRequests.add(req);
        return this.namedRequest(req, res);
      },
      upgrade: (req, socket, head) => {
        this.ownerRequests.add(req);
        return this.namedUpgrade(req, socket, head);
      },
      log,
    });
    this.server = createServer((req, res) => {
      this.onRequest(req, res).catch((error: unknown) => {
        this.log(`request ${req.method} ${req.url} failed: ${(error as Error)?.stack ?? error}`);
        if (!res.headersSent) sendJson(res, 500, { code: 'error', message: 'internal error' });
        else res.destroy();
      });
    });
    this.server.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => this.onUpgrade(req, socket, head));
  }

  /** Appends a line to the daemon log (and stderr with `OPEN_ARTIFACTS_LOG_STDERR=1`). */
  log(line: string): void {
    const text = `[${new Date().toISOString()}] ${line}\n`;
    try {
      appendFileSync(this.logFile, text);
    } catch {
      /* nowhere to log */
    }
    if (!this.quiet && process.env.OPEN_ARTIFACTS_LOG_STDERR === '1') process.stderr.write(text);
  }

  /** The daemon's base URL. */
  get origin(): string {
    return `http://127.0.0.1:${this.port}`;
  }

  /**
   * The Shell address of an artifact, where it is worked on: on its site once it is published, or here while this
   * computer keeps a local copy of it. The address to give other people is always the site's (`record.remote.url`).
   */
  viewUrl(id: string, req?: IncomingMessage): string {
    const origin = req && this.ownerRequests.has(req) ? this.ownerAccess.origin : this.origin;
    return this.siteOf(this.store.get(id))?.url ?? `${origin}/a/${id}`;
  }

  /** Where a published artifact is edited on its site; `null` for one that is not published, or worked on here. */
  private siteOf(record: ArtifactRecord | null | undefined): NonNullable<ArtifactRecord['remote']> | null {
    return record?.remote && !this.replicas.isLocal(record) ? record.remote : null;
  }

  /** One published artifact in `remotes`: a local copy stands as its own sync does, not as the link's. */
  private copyStanding(artifact: RemoteArtifactStatus): RemoteArtifactStatus & { mode?: 'local'; state?: ReplicaState } {
    const record = this.store.get(artifact.id);
    if (!record || !this.replicas.isLocal(record)) return artifact;
    const { code, ...standing } = this.shares.syncState(record);
    const state = this.replicas.status(record.id)?.state;
    return { ...artifact, ...standing, code: code as RemoteArtifactStatus['code'], mode: 'local', ...(state ? { state } : {}) };
  }

  /** Changes how a published artifact is worked on. One turned `live` from a local copy becomes one again by itself. */
  private setReplicaMode(id: string, mode: ReplicaMode): Promise<ReplicaStatus> {
    return this.replicas.setMode(id, mode, mode === 'live' && this.replicas.isLocal(this.store.get(id)) ? { returnsToLocal: true } : undefined);
  }

  /** Embedding and view context (`harness-embed.ts`, `harness-view.ts`): where their answers come from. */
  private configureEmbedding(): void {
    this.harnesses.embed.setOrigins(() =>
      embedOrigins({
        daemon: this.origin,
        port: this.port,
        // Every installed, enabled type (any workspace's are not known here: the global and built-in ones).
        types: this.types.list().filter((t) => t.enabled).map((t) => ({ id: t.id, entry: t.entry })),
        running: this.servers.running(),
      }),
    );
    // A view loads the local Shell, also for an artifact edited on its site.
    this.harnesses.embed.setShellUrl((id) => `${this.origin}/a/${id}`);
    // An artifact of a remote type: host.open says where its page comes from, for the host to decide.
    // `view.open`: only this daemon's own artifacts, by its own addresses.
    this.harnesses.embed.setArtifacts({
      hosts: () => this.hosts,
      artifact: (id) => {
        const record = this.store.get(id);
        return record ? { title: record.title, view_url: this.viewUrl(id) } : null;
      },
    });
    this.harnesses.embed.setRemoteOf((id) => {
      const record = this.store.get(id);
      return record ? remoteOf(this.typeOf(record), this.pages.get(id)?.page) : null;
    });
    this.harnesses.contexts.configure({
      record: (url) => this.store.require(url),
      // The agent's way to the type's `context` action: its host for an artifact edited there, else its server.
      context: async (view) => {
        const record = this.store.require(view.id);
        const type = this.typeOf(record);
        if (!type?.entry || type.entry.kind === 'static' || !type.entry.actions) return null;
        if (this.siteOf(record) && this.link.forwards(record, type, 'context')) return this.link.call(record, 'context', {}, 'read');
        const actions = await this.servers.actions(type, { start: true });
        if (!actions?.some((a) => a.name === 'context')) return null;
        await this.openPage(record);
        return this.servers.call(type, 'POST', `${TYPE_SERVER_ROUTES.actions}context`, { id: record.id, root: this.store.authorizedRoot(record), args: {} }, undefined, ACTION_CALL_MS);
      },
    });
  }

  /**
   * `GET /api/open-artifacts.view?view=&id=[&key=]`: the Shell of a top-level view claims its ticket (or comes back with
   * its key) and gets the host's commands as an event stream, the first event (`view`) carrying its key (where no
   * WebSocket opens: {@link viewSocket} is the same claim). `POST {view,
   * key, event}`: what the Shell says to its host, on to the adapter. Only pages of this origin.
   */
  private async viewChannel(req: IncomingMessage, res: ServerResponse, url: URL, get: boolean): Promise<void> {
    const site = req.headers['sec-fetch-site'];
    if (!this.originOk(req) || (site !== undefined && site !== 'same-origin')) throw new OpenArtifactsError('not_granted', 'Only the Shell of this daemon opens a view.', { status: 403 });
    if (!get) {
      const body = await readJsonBody<{ view?: unknown; key?: unknown; event?: unknown }>(req);
      return sendJson(res, 200, this.harnesses.embed.event(String(body.view ?? ''), String(body.key ?? ''), body.event));
    }
    const id = artifactIdOf(String(url.searchParams.get('id') ?? ''));
    const view = String(url.searchParams.get('view') ?? '');
    // Commands the claim hands over at once wait for the stream's head.
    let started = false;
    const early: string[] = [];
    const write = (chunk: string): void => {
      if (started) res.write(chunk);
      else early.push(chunk);
    };
    const sink: ViewSink = {
      send: (command) => write(`event: command\ndata: ${JSON.stringify(command)}\n\n`),
      end: () => res.end(),
    };
    // Throws not_found (an unknown, used or expired ticket, another artifact's, a wrong key) before the stream starts.
    const claimed = this.harnesses.embed.claim(view, id ?? '', url.searchParams.get('key') || null, sink);
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
    res.write(`event: view\ndata: ${JSON.stringify({ view, key: claimed.key, session: claimed.session })}\n\n`);
    started = true;
    for (const chunk of early.splice(0)) res.write(chunk);
    const ping = setInterval(() => res.write(': ping\n\n'), 25_000);
    ping.unref?.();
    res.on('close', () => {
      clearInterval(ping);
      this.harnesses.embed.detach(view, sink);
    });
  }

  /**
   * Queues a thread or request a type's page sent (through its type server, or a hosted page through the Link). An app
   * shows a request's `userText` as the person's own message, so only a type whose code is trusted here and runs here
   * may say what they typed; another type's request still reaches the agent, with what was selected, but not as their
   * words.
   */
  private queuePageWake(id: string, item: WakeItem): Promise<WakeResult> {
    if (!('request' in item) || item.request.userText === undefined) return this.wake.queue(id, item);
    const record = this.store.get(id);
    const type = record ? this.typeOf(record) : null;
    if (type && type.trusted && !typeLocation(type).remote) return this.wake.queue(id, item);
    const { userText: _dropped, ...request } = item.request;
    return this.wake.queue(id, { request });
  }

  private typeOf(record: ArtifactRecord): ListedType | null {
    return this.types.get(record.type, record.owner?.workspace ?? undefined);
  }

  private agentNameOf(record: ArtifactRecord): string {
    return this.harnesses.agentNameOf(record.owner?.harness);
  }

  /** Listens, takes the lock and writes `daemon.json`. */
  async start(): Promise<this> {
    ensureDir(openArtifactsHome());
    // One daemon per OPEN_ARTIFACTS_HOME: the lock holds this process's pid.
    const lock = files.lock();
    try {
      const fd = openSync(lock, 'wx', 0o600);
      writeSync(fd, String(process.pid));
      closeSync(fd);
    } catch {
      const other = Number(readFileSync(lock, 'utf8'));
      // A live process with that id is not enough: the id may now belong to another program (see `daemon-lock.ts`).
      const stale = await staleLockReason(other, lock, files.daemon());
      if (stale === null) throw new OpenArtifactsError('conflict', `Another open-artifacts daemon (pid ${other}) runs for ${openArtifactsHome()}.`);
      writeFileSync(lock, String(process.pid), { mode: 0o600 });
      if (other !== process.pid) this.log(`took over the lock left by pid ${other}: ${stale}`);
    }
    let port = this.wantPort;
    for (let i = 0; ; i++) {
      try {
        this.port = await listenOn(this.server, port, '127.0.0.1');
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EADDRINUSE' || i >= 20 || port === 0) {
          rmSync(lock, { force: true });
          throw error;
        }
        port += 1;
      }
    }
    this.hosts = new Set([`127.0.0.1:${this.port}`, `localhost:${this.port}`, `[::1]:${this.port}`]);
    const state: DaemonState = { url: this.origin, port: this.port, pid: process.pid, token: this.token, version: VERSION, startedAt: new Date().toISOString(), ...((host) => (host ? { host: host.digest } : {}))(embeddingHost()) };
    if (!this.workspaceFoldersOnly) await this.ownerAccess.restore();
    writeJson(files.daemon(), state, 0o600);
    this.timer = setInterval(() => this.tick(), 30_000);
    this.timer.unref?.();
    this.log(`daemon ${VERSION} listening at ${this.origin} (home ${openArtifactsHome()})`);
    if (this.appPid) {
      const app = this.appPid;
      this.log(`this daemon ends with the app that started it (pid ${app})`);
      this.stopAppWatch = whenProcessGone(app, () => {
        this.close(`the app that started it, pid ${app}, has quit`);
        this.emit('exit');
      });
    }
    // The home from before 0.23: moved here, or kept where it is (and why).
    const homeNote = homeResolution().note;
    if (homeNote) this.log(homeNote);
    const badChildren = badModeVariable();
    if (badChildren) this.log(badChildren);
    try {
      this.runtime.start();
    } catch (error) {
      this.log(`runtime: registering this runtime failed: ${(error as Error)?.message ?? error}`);
    }
    this.runPreinstall();
    this.titles.recover();
    // Links handed out before a restart keep working: open what is shared again.
    void this.remountShared();
    // Published artifacts sync again, and each remote's events come in (nothing without a remote).
    this.link.start(this.preset);
    this.webShare.start();
    this.data.start();
    this.statistics.start();
    return this;
  }

  /** The library and startup use the same checked sharing record as the editor. */
  private lanState(record: ArtifactRecord): { on: boolean; shared: boolean } | null {
    try {
      const state = readSharingState(new WorkspaceDirectory(this.store.authorizedRoot(record)));
      if (!state) return null;
      if (state.lan !== true) return { on: false, shared: false };
      // SharingFile.read defaults a missing switch to on. Even with every link off, remount the listener.
      const links = state.links as Record<string, { token?: unknown; on?: boolean }> | undefined;
      const closed = SHARE_ROLES_WIDEST_FIRST.every((role) => {
        const link = links?.[role];
        return link?.on === false && typeof link.token === 'string' && link.token.length >= 16;
      });
      return { on: true, shared: !closed };
    } catch {
      return null;
    }
  }

  private async remountShared(): Promise<void> {
    for (const record of this.store.list()) {
      if (!this.lanState(record)?.on) continue;
      try {
        await this.openPage(record);
      } catch (error) {
        this.log(`sharing: could not open ${record.id} again: ${(error as Error)?.message ?? error}`);
      }
    }
  }

  /** A long action answered `{task, pending: true}`: remembers who gets its end. */
  private taskStarted(typeId: string, task: string, started: StartedTask): void {
    const key = `${typeId}:${task}`;
    this.tasks.set(key, started);
    if (started.write) this.agentActing(started.artifactId, 'start');
    const early = this.earlyEnds.get(key);
    if (early) {
      this.earlyEnds.delete(key);
      this.taskEnded(typeId, early.body);
    }
  }

  /** A long action ended: its result goes to the caller that started it, live or into its inbox. */
  private taskEnded(typeId: string, body: TypeApiTask): void {
    const key = `${typeId}:${body.task}`;
    const started = this.tasks.get(key);
    if (!started) {
      // The end may come before the action's answer reached Tools: keep it a while.
      this.earlyEnds.set(key, { body, at: Date.now() });
      return;
    }
    this.tasks.delete(key);
    if (started.write) this.agentActing(started.artifactId, 'end');
    const record = this.store.get(started.artifactId);
    if (!record) return;
    const message = taskMessage(
      record,
      { task: body.task, action: started.action, ...(body.error !== undefined && body.error !== null ? { error: body.error } : { result: body.result ?? null }) },
      { viewUrl: this.viewUrl(record.id) },
    );
    void this.wake
      .send(started.caller, { artifact: artifactUrl(record.id), artifactId: record.id, text: message.text, source: message.source })
      .catch((error: unknown) => this.log(`task ${body.task} of ${record.id}: delivery failed: ${(error as Error)?.message ?? error}`));
  }

  /** The agent's write action on an artifact starts or answers. */
  private agentActing(id: string, phase: 'start' | 'end'): void {
    const now = Date.now();
    const entry = this.acting.get(id) ?? { running: 0, until: 0 };
    if (phase === 'start') entry.running += 1;
    else {
      entry.running = Math.max(0, entry.running - 1);
      entry.until = now + ACTING_GRACE_MS;
    }
    this.acting.set(id, entry);
  }

  /**
   * Every tool call (MCP, the Harness API, the Library API) goes through the release check (`release-guard.ts`) and is
   * counted while it runs, so a runtime switch never cuts one off.
   */
  private guardToolCalls(): void {
    const call = this.tools.call.bind(this.tools);
    const guard = new ReleaseGuard({
      record: (urlOrId) => {
        try {
          return this.store.require(urlOrId);
        } catch {
          return null;
        }
      },
      typeVersion: (record) => this.typeOf(record)?.version ?? null,
      setRelease: (record, release) => {
        this.store.update(record.id, { typeRelease: release, updatedAt: record.updatedAt });
        writeMarkerRelease(record, release);
      },
      typeMismatch: (record) => {
        const refusal = typeMismatch(record, this.typeOf(record));
        return refusal ? { code: refusal.code, message: refusal.message, ...(refusal.fix ? { fix: refusal.fix } : {}) } : null;
      },
    });
    this.tools.call = async (name, args, caller, options) => {
      this.toolCalls += 1;
      this.statistics.used();
      try {
        return await guard.call(name, args, caller, options ? (n, a, c) => call(n, a, c, options) : call);
      } finally {
        this.toolCalls -= 1;
      }
    };
  }

  /** Nothing a runtime switch would cut off: no open page, no tool call, long action, send or agent write running. */
  private idleForSwitch(): boolean {
    if (this.closed || this.pages.size > 0 || this.toolCalls > 0 || this.tasks.size > 0 || this.send.busy()) return false;
    for (const entry of this.acting.values()) if (entry.running > 0) return false;
    return !this.link.busy() && !this.replicas.busy();
  }

  /** Whether page writes on the artifact now come from the agent's action. */
  private isAgentActing(id: string): boolean {
    const entry = this.acting.get(id);
    return !!entry && (entry.running > 0 || Date.now() < entry.until);
  }

  /**
   * `open: "after_first_write"`: once a content file appears under the root
   * and has settled, shows the page in the caller's app. `false` when that
   * app cannot show pages. What the folder already holds (a template's
   * starter, copied before this is asked) is not a first write: then the page
   * opens once that content changes.
   */
  private openAfterFirstWrite(record: ArtifactRecord, caller: SessionRef): boolean {
    if (!this.harnesses.canShow(caller)) return false;
    this.pendingOpens.get(record.id)?.();
    const id = record.id;
    const started = Date.now();
    const before = contentPrint(record.root);
    let settle: ReturnType<typeof setTimeout> | undefined;
    const poll = setInterval(() => {
      const now = this.store.get(id);
      if (!now || this.closed || Date.now() - started > OPEN_GIVE_UP_MS) return stop();
      if (settle || !hasContent(now.root) || (before && contentPrint(now.root) === before)) return;
      settle = setTimeout(() => {
        stop();
        void this.openFor(id, caller);
      }, OPEN_SETTLE_MS);
      settle.unref?.();
    }, OPEN_POLL_MS);
    poll.unref?.();
    const stop = (): void => {
      clearInterval(poll);
      clearTimeout(settle);
      if (this.pendingOpens.get(id) === stop) this.pendingOpens.delete(id);
    };
    this.pendingOpens.set(id, stop);
    return true;
  }

  /** Opens the page and asks the caller's app to show it. */
  private async openFor(id: string, caller: SessionRef): Promise<void> {
    const record = this.store.get(id);
    if (!record) return;
    try {
      await this.openPage(record);
      const shown = await this.harnesses.show(caller, { url: artifactUrl(id), view_url: this.viewUrl(id), title: record.title });
      this.log(`opened ${id} after the first write${shown === 'browser' ? ' in the browser' : shown === 'desktop' ? ' in Open Artifacts Desktop' : shown === 'orca' ? ' in Orca' : shown ? '' : ': the app did not show it'}`);
    } catch (error) {
      this.log(`opening ${id} after the first write failed: ${(error as Error)?.message ?? error}`);
    }
  }

  private tick(): void {
    const now = Date.now();
    if (now - this.preinstallAt > PREINSTALL_RETRY_MS) this.runPreinstall();
    for (const [key, task] of this.tasks) {
      if (now - task.at > TASK_TTL_MS) {
        this.tasks.delete(key);
        if (task.write) this.agentActing(task.artifactId, 'end');
      }
    }
    for (const [key, early] of this.earlyEnds) if (now - early.at > 60_000) this.earlyEnds.delete(key);
    for (const [id, entry] of this.acting) if (!entry.running && now > entry.until) this.acting.delete(id);
    for (const [id, page] of this.pages) {
      if (Date.now() - page.lastUsed > PAGE_IDLE_MS) {
        this.pages.delete(id);
        this.unwatch(id);
      }
    }
    // Update checks as the policy says, and the switch to a newer runtime once idle.
    this.runtime.tick(now);
    if (this.closed) return;
    if (!this.idleMs || this.ownerAccess.origin) return;
    const busy = this.harnesses.connections.size > 0 || this.mcpSampling.busy() || this.pages.size > 0 || this.eventClients.size > 0 || this.typeEventClients.size > 0 || this.link.busy() || this.replicas.busy() || this.webShare.busy() || this.send.busy();
    if (busy) this.lastActivity = Date.now();
    else if (Date.now() - this.lastActivity > this.idleMs) {
      this.close('idle');
      this.emit('exit');
    }
  }

  /**
   * After {@link close}: resolves once the type servers in this process's worker threads have ended (bounded), so the
   * process can exit without cutting their clean-up short. At once when they are child processes.
   */
  drained(): Promise<void> {
    return this.servers.drained();
  }

  /**
   * Stops everything, removes `daemon.json` and the lock, and says so in the log with `reason` (a signal's name,
   * `idle`, …): the log's last word of this daemon, but for the lines of type servers still ending.
   */
  close(reason = 'closed'): void {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.timer);
    this.stopAppWatch?.();
    this.statistics.close();
    this.runtime.close();
    this.orcaWaker.stop();
    this.idleWaits.close();
    this.servers.closeAll();
    for (const id of [...this.watchers.keys()]) this.unwatch(id);
    for (const stop of [...this.pendingOpens.values()]) stop();
    this.replicaTriggers.close();
    this.replicas.close();
    this.link.close();
    this.webShare.close();
    this.folderShares.close();
    this.data.close();
    for (const client of this.typeEventClients) client.res.end();
    this.harnesses.close();
    this.mcpSampling.close();
    this.mcpEvents.closeAll();
    this.models.close();
    this.media.close();
    this.send.close();
    void this.pageMcp.close();
    for (const res of this.eventClients) res.end();
    this.types.close();
    this.ownerAccess.close();
    this.server.close();
    this.server.closeAllConnections?.();
    const state = readJson<DaemonState | null>(files.daemon(), null);
    if (state?.pid === process.pid) rmSync(files.daemon(), { force: true });
    try {
      if (Number(readFileSync(files.lock(), 'utf8')) === process.pid) rmSync(files.lock(), { force: true });
    } catch {
      /* no lock */
    }
    this.log(`daemon ${VERSION} stopped (${reason})`);
  }

  /**
   * One `wake/state` per artifact whose wakes its owner session just took from its inbox (`taken`), or an adapter put
   * back there with `inbox.return` (`inbox`): the Ask pane of its page shows whether what the person sent still waits.
   * Another session's inbox (the end of a long action it started, say) says nothing about the owner's.
   */
  private wakesMoved(key: string, messages: InboxMessage[], via: 'taken' | 'inbox'): void {
    const ids = new Set(messages.filter((m) => m.kind === 'wake' && m.artifactId).map((m) => m.artifactId!));
    // The session took them: its turn answers them.
    if (via === 'taken') for (const artifactId of ids) this.harnesses?.touch(key, artifactId, 'wake');
    for (const artifactId of ids) {
      if (sessionKeyOf(this.store.get(artifactId)?.owner) !== key) continue;
      this.broadcast({ type: 'wake/state', artifactId, via });
    }
  }

  /**
   * Sends an event to the Library event streams only: the Shells and the home page, not adapters or type servers. A
   * page's model use (`grant/ask`, `grant/answered`, `sample/used`) goes this way: the question is the person's to
   * answer, so it is not handed to the agent apps. So is where an upload to the share service stands (`webshare/*`), or
   * a send to another service (`send/*`), and how a published artifact's local copy stands (`artifacts/sync`).
   */
  libraryEvent(event: SampleLibraryEvent | PageMcpLibraryEvent | SendLibraryEvent | Extract<LibraryEvent, { type: 'media/used' | 'webshare/progress' | 'webshare/account' | 'folders/progress' | typeof REPLICA_EVENT }>): void {
    const line = `data: ${JSON.stringify(event)}\n\n`;
    for (const res of this.eventClients) res.write(line);
  }

  /**
   * Whether a Shell may be showing an artifact, so that a consent dialog can open there: a Library event stream is open
   * (every Shell and the home page share one per browser, so it says nothing of which artifact), and this daemon served
   * or booted the artifact's Shell page since it started. Without either, nothing can show the dialog, and the call's
   * stream gets an `ask` line with the Shell's address. A Shell closed since still counts: then the dialog waits for
   * the next one, as it would in a background tab.
   */
  shellShowing(id: string): boolean {
    return this.eventClients.size > 0 && this.shellsServed.has(id);
  }

  /** Sends an event to the Library event streams, subscribed adapters and type servers. */
  broadcast(event: LibraryEvent): void {
    // A file of a shared artifact changed: its automatic update, when it has them, waits for the folder to go quiet.
    if (event.type === 'artifacts/changed' && event.paths?.length) this.webShare?.touched(event.id);
    const line = `data: ${JSON.stringify(event)}\n\n`;
    for (const res of this.eventClients) res.write(line);
    this.harnesses?.broadcast(event);
    if (this.typeEventClients.size) this.typeEvent(event);
    // Who has a published artifact, or whether that session works, may be another now: its site is told.
    if (event.type === 'harness/changed' || event.type === 'artifacts/changed') this.link?.agentsChanged();
  }

  // ---- requests ----------------------------------------------------------------------------------------------------

  /**
   * Our own names, the artifacts' (`<id>.frame.localhost`) and the type servers' (`<label>.type.localhost`), on any
   * port: a forward may give the daemon another one on the person's computer (`ssh -L 4801:127.0.0.1:4800`). A page
   * elsewhere cannot make a browser send one of these names here (DNS rebinding names its own host: a 421).
   */
  private hostAllowed(req: IncomingMessage): boolean {
    const host = String(req.headers.host ?? '');
    return this.hosts.has(host) || loopbackHostPort(host) !== null || artifactHostOf(host) !== null || typeHostOf(host) !== null;
  }

  /** The artifact id of an artifact's own host (a static entry, or a frame type's page origin), or `null`. */
  private frameIdOf(host: string | undefined): string | null {
    return artifactHostOf(host)?.id ?? null;
  }

  /**
   * The port in the Host a browser reached the daemon by (`''` for the default one), when it names this computer
   * literally; else the daemon's own. Behind a forward it is the person's side of it, which their pages must use.
   */
  private portOf(req: IncomingMessage | undefined): string {
    return loopbackHostPort(req?.headers.host) ?? String(this.port);
  }

  /**
   * Whether pages of type servers that answer by name get addresses on the daemon's port (`<label>.type.localhost`),
   * so one forwarded port reaches them all. `OPEN_ARTIFACTS_EDITOR_ADDRESSES=ports` keeps each server's own port.
   */
  private get editorsByName(): boolean {
    return process.env.OPEN_ARTIFACTS_EDITOR_ADDRESSES !== 'ports';
  }

  /**
   * Where a request on a type server's name goes: the server whose label it is (`<label>.type.localhost`), or the
   * server of the artifact's type (`<id>.frame.localhost`, a frame type's page origin); `static` for a static entry,
   * which the daemon answers itself; `null` when no server answers that name.
   */
  private async namedTarget(host: string | undefined): Promise<ProxyTarget | 'static' | null> {
    const typeHost = typeHostOf(host);
    let at: URL | null = null;
    if (typeHost) at = await this.servers.byLabel(typeHost.label);
    else {
      const id = this.frameIdOf(host);
      const record = id ? this.store.get(id) : null;
      const type = record ? this.typeOf(record) : null;
      if (!record || !type?.entry) return null;
      if (type.entry.kind === 'static') return 'static';
      if (typeMismatch(record, type)) return null;
      at = await this.servers.named(type);
    }
    return at ? { host: at.hostname.replace(/^\[|\]$/g, ''), port: Number(at.port) } : null;
  }

  /**
   * A request on an artifact's or a type server's name: a static entry, or passed to the type's server as it came.
   * Never one of the daemon's own routes.
   */
  private async namedRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    // Static entries and the type servers' pages are for this computer only.
    if (!isLoopback(req.socket.remoteAddress) && !this.ownerRequests.has(req)) return this.notFound(req, res);
    const target = await this.namedTarget(req.headers.host);
    if (target === 'static') return this.staticEntry(req, res, this.frameIdOf(req.headers.host)!, new URL(req.url ?? '/', 'http://local'));
    if (!target) return this.notFound(req, res);
    // The page's event stream: the page is open until it ends.
    if (req.method === 'GET' && /\btext\/event-stream\b/.test(String(req.headers.accept ?? ''))) {
      const ended = this.replicaTriggers.stream(req.headers.host, req.url);
      if (ended) res.on('close', ended);
    }
    proxyRequest(req, res, target);
  }

  /** A WebSocket on an artifact's or a type server's name: passed to the type's server ({@link namedRequest}). */
  private async namedUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): Promise<void> {
    const target = isLoopback(req.socket.remoteAddress) || this.ownerRequests.has(req) ? await this.namedTarget(req.headers.host).catch(() => null) : null;
    if (!target || target === 'static') {
      socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
      return;
    }
    const ended = this.replicaTriggers.stream(req.headers.host, req.url);
    if (ended) socket.on('close', ended);
    proxyUpgrade(req, socket, head, target);
  }

  /** A static entry's origin. */
  frameOrigin(id: string): string {
    return `http://${id}.frame.localhost:${this.port}`;
  }

  private originOk(req: IncomingMessage): boolean {
    const origin = req.headers.origin;
    if (origin === undefined) return true;
    try {
      return new URL(origin).host === req.headers.host;
    } catch {
      return false;
    }
  }

  /**
   * A write from the home page or Shell (same origin, JSON) or a process with the token. An image for the Ask pane
   * (`artifacts.attach`) and a start form's file (`artifacts.source`) are their bytes (`application/octet-stream`), a
   * send form's picture (`send.upload`) its own image type: like JSON, types no cross-site form can send.
   */
  private writeAllowed(req: IncomingMessage, name?: string): boolean {
    if (this.hasToken(req)) return true;
    if (!isLoopback(req.socket.remoteAddress) && !this.ownerRequests.has(req)) return false;
    const type = String(req.headers['content-type'] ?? '');
    const typeOk = type.startsWith('application/json') || ((name === LIBRARY_ROUTES.attach || name === LIBRARY_ROUTES.source) && type.startsWith('application/octet-stream')) ||
      (name === LIBRARY_ROUTES.sendUpload && /^(image\/(png|jpeg|webp|gif)|application\/octet-stream)\b/.test(type));
    return req.headers.origin !== undefined && this.originOk(req) && typeOk;
  }

  /**
   * Starts a session of an app with the command its profile names (`start`), for `artifacts.start`: what an adapter's
   * `session.start` would answer, or the error the person can act on (the app is not running, the command failed).
   */
  private async startByProfile(harness: string, app: string, request: { text: string; model?: string; title?: string }): Promise<{ harness: string; result: SessionStartResult }> {
    const out = await startProfileSession(harness, request, { log: (line) => this.log(line) });
    if (out.started) return { harness, result: { started: true, ...(out.session ? { session: out.session } : {}) } };
    if (out.reason === 'invalid_model') {
      throw new OpenArtifactsError('invalid_argument', `${request.model} is not a model ${app} offers here.`, {
        fix: `Pick a model ${LIBRARY_ROUTES.sessionModels}?adapter=${PROFILE_STARTER_PREFIX}${harness} lists, or leave it out: the session then runs on the app's default.`,
      });
    }
    if (out.reason === 'unavailable') {
      throw new OpenArtifactsError('unavailable', `${app} cannot start a session now: ${out.message}.`, { fix: `Open ${app} and try again.`, status: 502 });
    }
    throw new OpenArtifactsError('unavailable', `${app} could not start a session: ${out.message}`, {
      fix: 'Look in the app: a session that did start takes the artifact over by itself. Otherwise try again.',
      status: 502,
    });
  }

  /**
   * Starts a session of an agent of an app that hosts several (`host:<host>:<agent>`), for `artifacts.start`, in the
   * project the artifact was made for when that folder is there, else in the artifact's own folder. The host does not
   * say the new session's id: the session takes the artifact over itself, as its first message says.
   */
  private async startByHost(id: string, harness: string, app: string, record: ArtifactRecord, request: { text: string; model?: string; effort?: string }): Promise<{ harness: string; result: SessionStartResult }> {
    const project = record.project && statSync(record.project, { throwIfNoEntry: false })?.isDirectory() ? record.project : null;
    const out = await this.hostStarters.start(id, { ...request, cwd: project ?? record.root, title: record.title });
    if (out.started) return { harness, result: { started: true } };
    if (out.reason === 'invalid_model') {
      throw new OpenArtifactsError('invalid_argument', `${app}: ${out.message}.`, {
        fix: `Pick a model ${LIBRARY_ROUTES.sessionModels}?adapter=${id} lists, and one of its efforts, or leave both out: the session then runs on the app's default.`,
      });
    }
    if (out.reason === 'unavailable') {
      throw new OpenArtifactsError('unavailable', `${app} cannot start a session now: ${out.message}.`, { fix: `Open ${app.split(' · ')[0]} and try again.`, status: 502 });
    }
    throw new OpenArtifactsError('unavailable', `${app} could not start a session: ${out.message}`, {
      fix: 'Look in the app: a session that did start takes the artifact over by itself. Otherwise try again.',
      status: 502,
    });
  }

  /**
   * Whether an app opened here comes up in front of the person who makes this request: not for one signed in from
   * another device, nor behind a forward that gives the daemon another port. (A forward that keeps the port looks the
   * same from here: the page leaves these apps out when its browser is on another system.)
   */
  private opensAppsFor(req: IncomingMessage): boolean {
    return !this.ownerRequests.has(req) && isLoopback(req.socket.remoteAddress) && this.hosts.has(req.headers.host ?? '');
  }

  /**
   * Opens an app with the message that hands it the artifact filled in (`link:<harness>:<link>`), for
   * `artifacts.start`: the person sends it there. So nothing here changes hands yet. The artifact keeps its owner (or
   * none), and a start form's request stays in the inbox until a session adopts the artifact, as its message says. The
   * record says which app was opened, so the page can wait for it and offer another way meanwhile. With `release` the
   * artifact leaves its owner once the app is open ({@link released}), so what the person sends next waits for the new
   * session.
   */
  private async startByLink(req: IncomingMessage, record: ArtifactRecord, id: string, body: Partial<StartSessionRequest>, none: () => OpenArtifactsError): Promise<StartSessionResult> {
    // Checked again here, not only where the apps are listed: a page elsewhere must not open one on this screen.
    const link = this.opensAppsFor(req) ? await this.appLinks.find(id) : null;
    if (!link) throw none();
    if (body.model || body.effort) {
      throw new OpenArtifactsError('invalid_argument', `${link.title} is opened by a link, which does not take a model.`, { fix: 'Leave model and effort out: the person picks them in the app.' });
    }
    const next = await this.openWithPrompt(record, link, {
      typed: body.text === undefined || body.text === null ? '' : askRequestText(body.text),
      attachments: askAttachments(record.root, body.attachments),
      release: body.release === true,
      by: this.askedBy(req, LIBRARY_ROUTES.start),
      req,
    });
    return { artifact: this.artifactView(next, req), started: false, opened: true };
  }

  /** Opens `link` with what hands `record` to a new session filled in; returns the record, which now waits for it. */
  private async openWithPrompt(
    record: ArtifactRecord,
    link: OfferedLink,
    options: { typed?: string; attachments?: ReturnType<typeof askAttachments>; release?: boolean; by: string; req?: IncomingMessage },
  ): Promise<ArtifactRecord> {
    const { typed = '', attachments = [], release = false, by } = options;
    const id = `${LINK_STARTER_PREFIX}${link.harness}:${link.id}`;
    const view = this.artifactView(record, options.req);
    const waits = !record.owner && !!waitingStartRequest(this.inbox, record.id);
    const prompt = waits ? startedTakeOverPrompt(record, view.typeTitle) : handOverPrompt(record, view.typeTitle, this.bootOf(record).empty);
    const takeOver = release ? `${prompt} ${COMMENT_FOLLOWS}` : prompt;
    const had = sessionKeyOf(record.owner);
    const text = linkMessage({ type: view.template?.name ?? view.typeTitle, title: record.title }, [
      typed,
      attachments.length ? attachmentLines(attachments).join('\n') : null,
      typed.includes(view.url) ? null : takeOver,
    ]);
    const max = AppLinks.maxChars(link);
    if (text.length > max) {
      throw new OpenArtifactsError('too_large', `${link.title} takes at most ${max} characters in a link, and this message has ${text.length}.`, { fix: 'Copy the prompt from the artifact\'s page and paste it into the app.', status: 413 });
    }
    if (!(await this.appLinks.open(link, text))) {
      throw new OpenArtifactsError('unavailable', `${link.title} could not be opened.`, { fix: 'Copy the prompt from the artifact\'s page and paste it into the app.', status: 502 });
    }
    markAskAttachmentsSent(attachments);
    this.log(`audit: opened ${link.title} (${id}) with the prompt for ${record.id} filled in, asked by ${by}`);
    // Meanwhile a session may have taken it: then nobody is waited for.
    const now = this.store.require(record.id);
    const handedTo: HandedTo = { id, title: link.title, at: new Date().toISOString() };
    return release ? this.released(now, had, handedTo) : now.owner ? now : this.store.update(record.id, { handedTo: { ...handedTo, ...(now.handedTo?.from ? { from: now.handedTo.from } : {}) }, updatedAt: now.updatedAt });
  }

  /**
   * What a published artifact's site is told of its agent (`link.agents`): its name, whether what is sent starts a turn,
   * and, when it does not, what this computer can open for the person to go on. No more of the session than that.
   */
  private async agentForSite(record: ArtifactRecord): Promise<Omit<LinkAgentState, 'artifact'>> {
    const line = (text: string): string => text.replace(/\s+/g, ' ').trim().slice(0, LINK_AGENT_NAME_MAX).trim();
    const { owner } = record;
    const said = { name: line(this.agentNameOf(record)) || 'Agent', wakesIdle: !!owner && this.wakesOwner(owner), ...(owner ? {} : { unowned: true }) };
    if (said.wakesIdle) return said;
    const [opens, fresh] = await Promise.all([owner ? this.sessionOpener.warm(owner) : null, this.newSessionLink(record)]);
    return { ...said, ...(opens === 'session' ? { opens: true } : {}), ...(fresh && line(fresh.title) ? { newIn: line(fresh.title) } : {}) };
  }

  /** The app a new session for `record` opens in when the person does not pick one: the one its session is in, else the one it was handed to. */
  private async newSessionLink(record: ArtifactRecord): Promise<OfferedLink | null> {
    if (record.owner) return this.appLinks.first(record.owner.harness);
    const handed = record.handedTo?.id;
    return (handed ? await this.appLinks.find(handed) : null) ?? this.appLinks.first(null, new Set(this.harnesses.info().sessions.map((s) => s.harness)));
  }

  /**
   * The owner pressed a button on the artifact's page on the site `name`: opens the session that has it in its app, or
   * an app with a new one, whose message they send there. Which app and which session is decided here, from this
   * computer's own records and the apps' profiles; the site says only which of the two. The artifact keeps its session
   * until the new one takes it over, which hands that one what waits.
   */
  private async openForSite(record: ArtifactRecord, fresh: boolean, name: string): Promise<void> {
    const by = `the owner on the site ${name}`;
    if (fresh) {
      const link = await this.newSessionLink(record);
      if (!link) throw new OpenArtifactsError('unavailable', 'no app here opens with a new session.');
      await this.openWithPrompt(record, link, { by });
      return;
    }
    if (!record.owner) throw new OpenArtifactsError('conflict', 'no session has it.');
    const out = await this.sessionOpener.open(record.owner);
    if (!out.opened) throw new OpenArtifactsError('unavailable', out.reason);
    this.log(`audit: opened ${out.mode} for ${record.id} (${sessionKeyOf(record.owner) ?? record.owner.harness}), asked by ${by}`);
  }

  /**
   * The artifact leaves the session `had` for one that has not come yet: no session owns it, what waited for `had`
   * follows into the unowned inbox (the store's `owner` event), and `had` does not take it back by writing it
   * (ownership.ts). Unchanged when another session took it meanwhile.
   */
  private released(now: ArtifactRecord, had: string | null, handedTo: HandedTo): ArtifactRecord {
    const owner = sessionKeyOf(now.owner);
    if (owner && owner !== had) return now;
    const from = had ?? now.handedTo?.from;
    const next = this.store.update(now.id, { owner: null, handedTo: { ...handedTo, ...(from ? { from } : {}) }, updatedAt: now.updatedAt });
    if (owner) this.log(`owner of ${now.id}: ${owner} -> nobody (the person handed it to ${handedTo.title})`);
    return next;
  }

  /**
   * Who asked for a publishing or site change, for the daemon's log (`audit:` lines): a page of this daemon's origin
   * (the Shell or the home page, in this computer's browser), or a process holding the daemon token, which says what it
   * is with `X-Open-Artifacts-Client` (`cli`) and, inside an agent's session, `X-Open-Artifacts-Agent`. Those headers are
   * the caller's word: a process that leaves them out is logged as one that did not say what it is.
   */
  private askedBy(req: IncomingMessage, route: string): string {
    const header = (name: string): string => {
      const value = req.headers[name];
      if (typeof value !== 'string' || !value) return '';
      try {
        return decodeURIComponent(value).replace(/[^\x20-\x7e]/g, '?').slice(0, 200);
      } catch {
        return '?';
      }
    };
    if (this.ownerRequests.has(req)) return `the owner over HTTPS, route ${route}`;
    if (!this.hasToken(req)) return `a page of this daemon in this computer's browser (the Shell), route ${route}`;
    const agent = header('x-open-artifacts-agent');
    const who = header('x-open-artifacts-client') === 'cli' ? 'the open-artifacts command line' : 'a process holding the daemon token that did not say what it is';
    return `${who}${agent ? ` inside the agent session ${agent}` : ''}, route ${route}`;
  }

  /** Apply the same delegation as the CLI without dropping the session from audit messages. */
  private agentDenied(req: IncomingMessage, act: PersonAct, site?: string): boolean {
    return !!req.headers['x-open-artifacts-agent'] && !agentMay(act, site, loadSettings(this.preset));
  }

  private hasToken(req: IncomingMessage): boolean {
    return String(req.headers.authorization ?? '') === `Bearer ${this.token}`;
  }

  private async onRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    // An idle session that waits for messages, again and again, is no use of the daemon: it may still end.
    if (!req.url?.startsWith('/api/open-artifacts.session.idle')) this.lastActivity = Date.now();
    if (!this.ownerRequests.has(req) && !this.hostAllowed(req)) {
      req.resume();
      res.writeHead(421, { 'Content-Type': 'text/plain; charset=utf-8' }).end('Misdirected request');
      return;
    }
    // An artifact's or a type server's name: its page, never one of the daemon's routes (nor renamed like them).
    if (this.frameIdOf(req.headers.host) !== null || typeHostOf(req.headers.host)) return this.namedRequest(req, res);
    // A peer from before the rename (an adapter, a CLI, a page) uses `/api/open-artifact.*`, `/__open-artifact/*` and
    // `X-Open-Artifact-*`: the same routes.
    if (adoptLegacyRequest(req)) this.legacyRequests.add(req);
    const url = new URL(req.url ?? '/', 'http://local');
    const p = url.pathname;
    // The daemon is for this computer; shared pages are the type servers'.
    if (!isLoopback(req.socket.remoteAddress) && !this.ownerRequests.has(req)) return this.notFound(req, res);
    if (p === '/__open-artifacts/health') {
      const health: DaemonHealth = { openArtifacts: 1, version: VERSION, nodeChildren: nodeChildren() };
      // `openArtifact` too: a `harness-kit` from before the rename finds a running daemon by it.
      return sendJson(res, 200, withLegacyMarker(health));
    }
    // A `media.create` call's one-time file addresses (an adapter whose files are not on this computer's disk).
    if (this.mediaLinks.handle(req, res, p)) return;
    if (this.cardPictures.handle(req, res, p)) return;
    if (p === '/favicon.ico') {
      req.resume();
      res.writeHead(204).end();
      return;
    }
    if (p === PWA_MANIFEST_PATH) {
      req.resume();
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.writeHead(405, { Allow: 'GET, HEAD', 'Cache-Control': 'no-store' }).end();
        return;
      }
      const body = JSON.stringify(webAppManifest());
      res.writeHead(200, {
        'Content-Type': 'application/manifest+json; charset=utf-8',
        'Cache-Control': this.ownerRequests.has(req) ? 'no-store' : 'no-cache',
        'X-Content-Type-Options': 'nosniff',
        'Content-Length': Buffer.byteLength(body),
      }).end(req.method === 'HEAD' ? undefined : body);
      return;
    }
    if (p === PWA_SW_PATH) {
      req.resume();
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.writeHead(405, { Allow: 'GET, HEAD', 'Cache-Control': 'no-store' }).end();
        return;
      }
      const body = serviceWorkerScript(VERSION, { local: true });
      res.writeHead(200, {
        'Content-Type': 'text/javascript; charset=utf-8',
        'Cache-Control': 'no-cache',
        'Service-Worker-Allowed': '/',
        'Content-Security-Policy': PWA_SW_CSP,
        'X-Content-Type-Options': 'nosniff',
        'Content-Length': Buffer.byteLength(body),
      }).end(req.method === 'HEAD' ? undefined : body);
      return;
    }
    if (p === '/' || p === '/index.html') return this.homePage(req, res);
    // The old home page's address (a bookmark, a link from before): the library at `/` now.
    if (p === UI_PATHS.home || p === `${UI_PATHS.home}index.html`) {
      req.resume();
      res.writeHead(302, { Location: `/${url.search}`, 'Cache-Control': 'no-store' }).end();
      return;
    }
    if (p.startsWith(UI_PATHS.shell)) return this.staticUnder(req, res, this.shellDir, p.slice(UI_PATHS.shell.length));
    // The library page at its own address is the home page: it too carries the chosen language.
    if (p === LIBRARY_PATH || p === `${LIBRARY_PATH}index.html`) return this.homePage(req, res);
    if (p.startsWith(UI_PATHS.home)) return this.staticUnder(req, res, this.homeDir, p.slice(UI_PATHS.home.length));
    const shell = /^\/a\/(art_[0-9a-z]+)\/?$/.exec(p);
    if (shell) return this.shellPage(req, res, shell[1]!);
    if (p.startsWith('/api/open-artifacts.')) return this.api(req, res, p.slice('/api/open-artifacts.'.length), url);
    if (p === '/mcp') return this.mcp(req, res);
    return this.notFound(req, res);
  }

  private notFound(req: IncomingMessage, res: ServerResponse): void {
    req.resume();
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Security-Policy': "default-src 'none'; sandbox" }).end('Not found');
  }

  /** A file under `dir` (no path escapes, no dot files), for GET and HEAD. */
  private staticUnder(req: IncomingMessage, res: ServerResponse, dir: string, rel: string): void {
    req.resume();
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { Allow: 'GET, HEAD' }).end();
      return;
    }
    let decoded: string;
    try {
      decoded = decodeURIComponent(rel);
    } catch {
      return this.notFound(req, res);
    }
    const parts = decoded.split('/').filter(Boolean);
    if (!parts.length || decoded.includes('\0') || parts.some((part) => part.startsWith('.'))) return this.notFound(req, res);
    let file: string;
    try {
      file = inside(dir, parts.join('/'));
    } catch {
      return this.notFound(req, res);
    }
    this.sendFile(req, res, file, file.includes(`${sep}assets${sep}`) ? 'public, max-age=31536000, immutable' : 'no-cache');
  }

  private sendFile(req: IncomingMessage, res: ServerResponse, file: string, cache: string): void {
    let stat;
    try {
      stat = statSync(file);
      if (stat.isDirectory()) {
        file = join(file, 'index.html');
        stat = statSync(file);
      }
    } catch {
      return this.notFound(req, res);
    }
    if (!stat.isFile()) return this.notFound(req, res);
    const etag = `W/"${stat.size.toString(36)}-${Math.floor(stat.mtimeMs).toString(36)}"`;
    const headers = { ETag: etag, 'Cache-Control': this.ownerRequests.has(req) ? 'no-store' : cache, 'X-Content-Type-Options': 'nosniff', 'Content-Type': contentType(file) };
    if (req.headers['if-none-match'] === etag) {
      res.writeHead(304, headers).end();
      return;
    }
    res.writeHead(200, { ...headers, 'Content-Length': stat.size });
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    createReadStream(file)
      .on('error', () => res.destroy())
      .pipe(res);
  }

  /** A page of the Shell or the library with the person's `language` setting on `<html>`; with none, as built. */
  private inChosenLanguage(html: string): string {
    const { language } = loadSettings(this.preset);
    return language ? html.replace(/<html\b([^>]*)>/i, `<html$1 data-ui-language="${language}">`) : html;
  }

  /** `GET /`: the library page (the same as at `LIBRARY_PATH`), or a plain list when it is not built. */
  private homePage(req: IncomingMessage, res: ServerResponse): void {
    req.resume();
    try {
      sendHtml(res, this.inChosenLanguage(readFileSync(join(this.homeDir, 'library', 'index.html'), 'utf8')));
      return;
    } catch {
      /* not built: the plain list */
    }
    const rows = this.store
      .list()
      .map((record) => {
        const type = this.typeOf(record);
        return `<li><a href="/a/${encodeURIComponent(record.id)}">${escapeHtml(record.title)}</a> <span>${escapeHtml(type?.title ?? record.type)}</span></li>`;
      })
      .join('\n');
    sendHtml(
      res,
      `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Open Artifacts</title>
<style>body{font:14px/1.6 system-ui,sans-serif;max-width:720px;margin:48px auto;padding:0 24px;color:#222}span{color:#888;margin-left:8px}@media (prefers-color-scheme:dark){body{background:#161616;color:#ddd}a{color:#8ab4f8}}</style>
</head>
<body>
<h1>Open Artifacts</h1>
${rows ? `<ul>\n${rows}\n</ul>` : '<p>No artifacts yet. Ask an agent to make one with the Artifact tool.</p>'}
</body>
</html>
`,
    );
  }

  /** What the Shell's boot says before the page is opened: everything but `page`, `pageUrl`, `pageKind` and `problem`. */
  private bootOf(record: ArtifactRecord): ShellBoot {
    const type = this.typeOf(record);
    // Made but not written yet: none of the type's marker files is there.
    const empty = !!type?.detect.length && !type.detect.some((rel) => existsSync(join(record.root, rel)));
    const typeTitle = type?.title ?? record.type;
    // Started from its type's start form, and no session has it yet: the page shows the request that waits, and its
    // prompt has an agent adopt the artifact, which hands it that request (start-request.ts).
    const start = record.owner ? null : waitingStartRequest(this.inbox, record.id);
    return {
      id: record.id,
      url: artifactUrl(record.id),
      title: record.title,
      type: record.type,
      typeTitle,
      root: record.root,
      page: null,
      pageUrl: null,
      pageKind: null,
      problem: null,
      empty,
      prompt: start ? startedTakeOverPrompt(record, typeTitle) : empty ? takeOverPrompt(record, typeTitle) : null,
      ...(start ? { startRequest: start.text } : {}),
      owner: record.owner ? { harness: record.owner.harness, key: sessionKeyOf(record.owner) } : null,
      agentName: this.agentNameOf(record),
      userName: safeUserName(),
      version: VERSION,
      // Written by a newer type release: the page opens view-only and the Shell says how to update.
      ...releaseView(record, type?.version ?? null),
      // A restricted static type's page is framed by the Shell itself: the Shell sandboxes it (frame-host does that
      // for a frame type's page, inside its own page).
      ...(restrictedStatic(type) ? { sandbox: RESTRICTED_FRAME_SANDBOX } : {}),
      // The models panel is named for connectors too once the page declares one or has a connector permission.
      ...(declaredMcpServers(record.capabilities ?? null).length || Object.keys(this.models.grants.read().artifacts?.[record.id]?.mcp ?? {}).length ? { connectors: true } : {}),
      // A browser on another device reaches the daemon as the owner too (a forwarded port, a proxy): the Shell tells
      // from this whether a file saved in this computer's Downloads folder would be out of the person's reach.
      computer: shellComputer(process.platform, process.env),
      // The Share panel offers "Anyone with the link" (the share service): this daemon can (`webshare.*`).
      webShare: true,
    };
  }

  /**
   * Opens the artifact's page for the Shell, as the browser at `req` reaches the daemon. An open in flight is joined,
   * never started twice. With `reuse`, one that settled less than {@link BOOT_REUSE_MS} ago is taken too, once: the
   * boot request that follows the page that started it (so a failure is not kept past that pair, and a reload retries).
   */
  private openForShell(record: ArtifactRecord, req: IncomingMessage | undefined, reuse: boolean): Promise<ShellOpen> {
    const shell = req && this.ownerRequests.has(req) ? this.ownerAccess.origin : req?.headers.host ? `http://${req.headers.host}` : undefined;
    const context = { lang: langOf(req), ...(shell ? { shell } : {}) };
    // The server registers the Shell that asked (its broker's origin, where a stale address goes back to): an open
    // for a Shell on another origin (another port of a forward) is its own.
    const have = this.shellOpens.get(record.id);
    if (have && have.shell === context.shell && have.at === null) {
      if (reuse) have.taken = true;
      return have.done;
    }
    if (have && have.shell === context.shell && reuse && !have.taken && Date.now() - have.at! < BOOT_REUSE_MS) {
      this.shellOpens.delete(record.id);
      return have.done;
    }
    const opening: ShellOpening = {
      shell: context.shell,
      at: null,
      taken: false,
      done: this.openPage(record, context).then(
        (page): ShellOpen => ({ page, problem: null }),
        (error: unknown): ShellOpen => ({ page: null, problem: (error as Error)?.message ?? String(error) }),
      ),
    };
    this.shellOpens.set(record.id, opening);
    void opening.done.then(() => {
      opening.at = Date.now();
      const forget = (): void => {
        if (this.shellOpens.get(record.id) === opening) this.shellOpens.delete(record.id);
      };
      // A boot request already had it; else it waits a moment for the one that follows its page.
      if (opening.taken) forget();
      else setTimeout(forget, BOOT_REUSE_MS).unref();
    });
    return opening.done;
  }

  /**
   * The finished boot object of the Shell for one artifact (never `pending`): waits for its page to open.
   * With `reuse`, takes the open the Shell's page started a moment ago ({@link openForShell}).
   */
  async shellBoot(record: ArtifactRecord, req?: IncomingMessage, options: { reuse?: boolean } = {}): Promise<ShellBoot> {
    const boot = this.bootOf(record);
    if (boot.empty) return boot;
    const opened = await this.openForShell(record, req, options.reuse ?? false);
    // Addresses by name are on the port this browser reached the daemon by.
    if (req && this.ownerRequests.has(req) && opened.page) {
      const page = await this.ownerAccess.address(opened.page.page);
      const pageUrl = await this.ownerAccess.address(opened.page.page_url);
      return { ...boot, page, pageUrl, pageKind: opened.page.kind, problem: null };
    }
    const port = this.portOf(req);
    const here = (address: string | undefined): string | null => (address ? retargetLocalName(address, port) : null);
    return { ...boot, page: here(opened.page?.page), pageUrl: here(opened.page?.page_url), pageKind: opened.page?.kind ?? null, problem: opened.problem };
  }

  /**
   * `GET /a/<id>`: the Shell's `index.html` with the boot object in place, at once. The page starts opening here
   * (a type server may take a while to start) and the boot says `pending`: the Shell asks `artifacts.boot` for the
   * finished one. An empty artifact has nothing to open; the fallback page (no built Shell) waits for the page.
   */
  private async shellPage(req: IncomingMessage, res: ServerResponse, id: string): Promise<void> {
    req.resume();
    const found = this.store.get(id);
    if (!found) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' }).end(`No artifact ${id}.`);
      return;
    }
    // An artifact edited on its host has one editable page, not two. Offline, the working copy shows here. One with a
    // local copy is edited here.
    const site = this.siteOf(found);
    if (site && this.link.reachable(site.name)) {
      res.writeHead(302, { Location: site.url, 'Cache-Control': 'no-store' }).end();
      return;
    }
    const record = this.touchOpened(found);
    this.shellsServed.add(record.id);
    this.statistics.used();
    let template: string | null = null;
    try {
      template = readFileSync(join(this.shellDir, 'index.html'), 'utf8');
    } catch {
      /* not built: the fallback */
    }
    let boot: ShellBoot;
    if (template === null) boot = await this.shellBoot(record, req);
    else {
      boot = this.bootOf(record);
      if (!boot.empty) {
        void this.openForShell(record, req, false);
        boot = { ...boot, pending: true };
      }
    }
    // A restricted static type's page stays on a page origin of this daemon: frame-src holds every navigation of the
    // Shell's frame, the page's own too (CSP host sources cannot spell an id with '_': any page origin on this port).
    // So does the editor of an artifact whose boards came from a template the person did not write: the type server
    // holds what it loads (`restrictedEditorCsp`), and a script there can still send the editor's own frame elsewhere.
    const port = this.portOf(req);
    const type = this.typeOf(record);
    const policy = restrictedStatic(type)
      ? this.ownerRequests.has(req) ? `frame-src ${new URL(await this.ownerAccess.address(this.frameOrigin(id))).origin}` : `frame-src http://*.frame.localhost${port ? `:${port}` : ''}`
      : record.restricted && type?.entry?.kind === 'server' && type.runtime !== 'frame'
        ? `frame-src ${this.ownerRequests.has(req) ? new URL(await this.ownerAccess.address(localTypeOrigin(type.id, String(this.port)))).origin : this.editorsByName ? localTypeOrigin(type.id, port) : 'http://127.0.0.1:*'}`
        : null;
    sendHtml(res, this.inChosenLanguage(template ?? FALLBACK_SHELL).replace(BOOT_PLACEHOLDER, () => scriptJson(boot)), policy);
  }

  // ---- library helpers ---------------------------------------------------------------------------------------------

  /** Opened in the Shell or from a list: when (the record's `updatedAt` stays). */
  private touchOpened(record: ArtifactRecord): ArtifactRecord {
    this.replicaTriggers.opened(record.id);
    try {
      return this.store.update(record.id, { openedAt: new Date().toISOString(), updatedAt: record.updatedAt });
    } catch {
      return record;
    }
  }

  /** The newest change in the artifact's folder; a bounded walk, kept for 5 s. */
  private contentAt(record: ArtifactRecord): string {
    return this.contentStamp(record).value;
  }

  /**
   * The same walk's answers: `value`, the time of the newest change, and `stamp`, which a removed file changes too (a
   * card compares it to tell whether its preview is still the artifact's). A walk serves the next `maxAgeMs`; a card
   * asks for one of its own (0), so that a change just made is not answered as none.
   */
  private contentStamp(record: ArtifactRecord, maxAgeMs = 5000): { value: string; stamp: string } {
    const now = Date.now();
    const have = this.contentStamps.get(record.root);
    if (have && now - have.at < maxAgeMs) return have;
    let newest = 0;
    let seen = 0;
    let files = 0;
    let bytes = 0;
    const walk = (dir: string, rel: string, depth: number): void => {
      let entries;
      try {
        entries = readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (seen++ > 4000) return;
        const path = rel ? `${rel}/${entry.name}` : entry.name;
        // Bookkeeping (markers, agent state, blobs, history) is not content, nor are exports and dependencies.
        if (!isContentPath(path) || entry.name === 'node_modules' || entry.name === 'exports') continue;
        const full = join(dir, entry.name);
        if (entry.isDirectory()) {
          if (depth < 5) walk(full, path, depth + 1);
        } else {
          try {
            const file = statSync(full);
            newest = Math.max(newest, file.mtimeMs);
            files++;
            bytes += file.size;
          } catch {
            /* gone meanwhile */
          }
        }
      }
    };
    walk(record.root, '', 0);
    const value = newest ? new Date(Math.floor(newest)).toISOString() : record.updatedAt;
    const found = { at: now, value, stamp: [Math.floor(newest), files, bytes].map((n) => n.toString(36)).join('-') };
    this.contentStamps.set(record.root, found);
    return found;
  }

  /** The folder's size (a bounded walk: a huge folder reads as at least this much). */
  private folderBytes(root: string): number {
    let bytes = 0;
    let seen = 0;
    const walk = (dir: string, depth: number): void => {
      let entries;
      try {
        entries = readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (seen++ > 20000) return;
        const full = join(dir, entry.name);
        if (entry.isDirectory()) {
          if (depth < 8 && entry.name !== 'node_modules') walk(full, depth + 1);
        } else if (entry.isFile()) {
          try {
            bytes += statSync(full).size;
          } catch {
            /* gone meanwhile */
          }
        }
      }
    };
    walk(root, 0);
    return bytes;
  }

  /** A copy of the artifact beside it: its content, not its bookkeeping (dot files, history, exports). */
  /**
   * Adds the artifact in `folder` (its `.artifact.json` or a type's marker files say which type), owned by no session,
   * as Artifact {action:"adopt"} does: its record, or null when the folder is missing or holds no artifact of a known
   * type. Other failures throw. `title`: its title, rather than the one its content or folder name gives.
   */
  private async adoptFolder(folder: string, title?: string): Promise<ArtifactRecord | null> {
    const result = await this.tools.call('Artifact', { action: 'adopt', folder, ...(title ? { title } : {}) }, {});
    if (result.error) {
      if (result.error.code === 'not_found' || result.error.code === 'invalid_argument') return null;
      throw new OpenArtifactsError(result.error.code, result.error.message);
    }
    const id = artifactIdOf(String(result.url ?? ''));
    return id ? this.store.update(id, { owner: null, createdBy: null }) : null;
  }

  /**
   * Starts an empty artifact blank: opening its page has its type server write the type's starting files (what the
   * server's open does when the marker file is missing). One that is not empty is left as it is (one made with a
   * template whose starter was copied, too). Throws `unsupported` when the type wrote none (a type without a server, or
   * whose server writes no starting files).
   */
  private async startBlank(record: ArtifactRecord, req?: IncomingMessage): Promise<ArtifactRecord> {
    if (!this.bootOf(record).empty) return record;
    await this.openPage(record, { lang: langOf(req) });
    if (this.bootOf(record).empty) {
      const title = this.typeOf(record)?.title ?? record.type;
      throw new OpenArtifactsError('unsupported', `${title} writes no starting files: an agent writes this artifact.`);
    }
    this.contentStamps.delete(record.root);
    this.broadcast({ type: 'artifacts/changed', id: record.id });
    return this.store.get(record.id) ?? record;
  }

  /** A folder a Library call names (absolute or `~/...`), resolved; it must exist and be a folder. */
  private folderArg(value: unknown): string {
    const given = typeof value === 'string' ? value.trim() : '';
    if (!given || (!isAbsolute(given) && !given.startsWith('~'))) throw new OpenArtifactsError('invalid_argument', 'folder: an absolute path (or ~/...).');
    const root = resolve(expandHome(given));
    let dir = false;
    try {
      dir = statSync(root).isDirectory();
    } catch {
      /* missing */
    }
    if (!dir) throw new OpenArtifactsError('not_found', `No folder ${root}.`);
    return root;
  }

  private async duplicate(record: ArtifactRecord, name?: string): Promise<ArtifactRecord> {
    const source = this.store.authorizedRoot(record);
    const blocked = this.typeOf(record)?.blocked;
    if (blocked) throw new OpenArtifactsError('unsupported', blocked.reason);
    const workspace = record.workspaceDirectory;
    const inherited = {
      type: record.type, typeSource: record.typeSource, typeRelease: record.typeRelease, typeUid: record.typeUid ?? null, owner: record.owner,
      project: record.project ?? null,
      // The copy was made with the same template, and a restricted page's copy is as restricted as it.
      ...(record.template ? { template: record.template } : {}),
      ...(record.restricted ? { restricted: record.restricted } : {}),
      // The copy is filed where the original is.
      folderId: this.folders.liveId(record.folderId),
      ...(workspace ? { workspaceDirectory: workspace } : {}),
    };
    if (record.type === 'docs') {
      const type = this.typeOf(record);
      if (!type) throw new OpenArtifactsError('unsupported', 'The Docs type is unavailable.');
      if (workspace) await this.openPage(record);
      const copy = await this.servers.call<{ root: string; name: string }>(type, 'POST', TYPE_SERVER_ROUTES.actions + 'duplicate',
        { root: source, id: record.id, args: { name: name ?? (record.title.slice(0, 249) + ' (copy)') } }, undefined, ACTION_CALL_MS);
      return this.withThumbnailOf(record, this.store.create({ ...inherited, root: copy.root, title: copy.name }));
    }
    // In a workspace-confined daemon the copy stays in the same workspace (next to the original, or inside it when the
    // original is the workspace itself), and nothing is copied through a link that leads out of the original.
    const directory = workspace ? new WorkspaceDirectory(workspace.root, workspace) : undefined;
    const parent = directory?.root === source ? source : dirname(source);
    const base = basename(source) || 'work';
    const target = (name: string) => directory?.resolve(join(parent, name), false) ?? join(parent, name);
    let root = target(`${base}-copy`);
    // `_agent/` is this computer's agent channel (snapshots): never part of the artifact, so not of its copy.
    const skip = (name: string): boolean => name.startsWith('.') || name === 'history' || name === 'exports' || name === 'node_modules' || name === '_agent';
    const children = readdirSync(source).filter((name) => !skip(name));
    for (let n = 2; ; n++) {
      try {
        mkdirSync(root);
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        root = target(`${base}-copy-${n}`);
      }
    }
    const files = directory ? new WorkspaceDirectory(source) : undefined;
    // `cp`, not `cpSync`: on Windows, `cpSync` before Node 24.15 fails on a folder whose path holds characters outside
    // ASCII, and artifacts live under the user's folder, whose name often does.
    for (const name of children) {
      await cp(join(source, name), join(root, name), {
        recursive: true, errorOnExist: false,
        ...(files ? { dereference: true, filter: (path: string) => { files.resolve(path); return true; } } : {}),
      });
    }
    return this.withThumbnailOf(record, this.store.create({ ...inherited, root, title: `Copy of ${record.title}`.slice(0, 200) }));
  }

  /**
   * Gives a new copy the original's pictures, so its card shows one at once: the one the person chose, and the captured
   * one (as current for the copy as it was for the original, so a page that takes pictures knows whether to take it
   * again). A copy without them is as good.
   */
  private withThumbnailOf(record: ArtifactRecord, copy: ArtifactRecord): ArtifactRecord {
    try {
      if (this.pickedAt(record.id) !== null) this.pickThumbnail(copy.id, readFileSync(this.pickedFile(record.id)));
      const v = this.thumbnailOf(record);
      if (v && existsSync(this.thumbnailFile(record.id))) {
        copyFileSync(this.thumbnailFile(record.id), this.thumbnailFile(copy.id));
        const meta = readJson<Record<string, unknown>>(join(files.thumbnails(), `${record.id}.json`), {});
        writeJson(join(files.thumbnails(), `${copy.id}.json`), { ...meta, v: v === this.contentAt(record) ? this.contentAt(copy) : v });
      }
    } catch (error) {
      this.log(`no thumbnail for ${copy.id}, the copy of ${record.id}: ${(error as Error)?.message ?? error}`);
    }
    return copy;
  }

  private thumbnailFile(id: string): string {
    return join(files.thumbnails(), `${id}.jpg`);
  }

  /** The thumbnail the person chose (Edit details), kept apart from the captured one, which goes on being taken. */
  private pickedFile(id: string): string {
    return join(files.thumbnails(), `${id}.picked.jpg`);
  }

  /** When the person chose the thumbnail, or `null` when they did not (or went back to the captured one). */
  private pickedAt(id: string): string | null {
    const at = readJson<{ at?: string } | null>(join(files.thumbnails(), `${id}.picked.json`), null)?.at ?? null;
    return at && existsSync(this.pickedFile(id)) ? at : null;
  }

  /** Sets the chosen thumbnail, or with `null` removes it. */
  private pickThumbnail(id: string, image: Buffer | null): void {
    const meta = join(files.thumbnails(), `${id}.picked.json`);
    if (!image) {
      rmSync(meta, { force: true });
      rmSync(this.pickedFile(id), { force: true });
      return;
    }
    ensureDir(files.thumbnails());
    writeFileSync(this.pickedFile(id), image);
    // A new address each time (`v=`), even within one millisecond: the thumbnail's answer is cached for good.
    const before = this.pickedAt(id);
    let at = new Date().toISOString();
    if (at === before) at = new Date(Date.parse(at) + 1).toISOString();
    writeJson(meta, { at });
  }

  /**
   * The picture sent with a share as its preview: the thumbnail the person chose, else the captured one when it is
   * current (taken at the folder's newest change), else `null` (nothing is drawn for it; the share goes without one).
   * The hub sends it with the type its bytes have, and only when it is at most 1 MiB.
   */
  private sharePreview(record: ArtifactRecord): Uint8Array | null {
    const picked = this.pickedAt(record.id) !== null;
    const declared = picked ? null : this.pageMetaOf(record)?.thumbnail;
    if (declared) {
      try {
        return readFileSync(declared.file);
      } catch {
        return null;
      }
    }
    if (!picked) {
      const v = this.thumbnailOf(record);
      if (!v || v !== this.contentAt(record)) return null;
    }
    try {
      return readFileSync(picked ? this.pickedFile(record.id) : this.thumbnailFile(record.id));
    } catch {
      return null;
    }
  }

  /** The content stamp a thumbnail was taken at, or `null`. */
  private thumbnailOf(record: ArtifactRecord): string | null {
    const meta = readJson<{ v?: string; fitted?: boolean } | null>(join(files.thumbnails(), `${record.id}.json`), null);
    // Older design captures cropped the zoomed-out canvas. Let the library retake them once.
    if (record.type === 'design' && !meta?.fitted) return null;
    return meta?.v ?? null;
  }

  /** What a page artifact's head says of it; null for an artifact of another type. */
  pageMetaOf(record: ArtifactRecord): PageMeta | null {
    return isPageType(this.typeOf(record)) ? this.pageMeta.of(record.root) : null;
  }

  /**
   * The picture a page names for its card (`<link rel="artifact-thumbnail">`), when the person has not chosen one:
   * it stands in for the captured one, which is then not taken. `dark`: the one for the dark scheme, else the other.
   */
  private declaredThumbnail(record: ArtifactRecord, dark = false): PageThumbnail | null {
    if (this.pickedAt(record.id) !== null) return null;
    const meta = this.pageMetaOf(record);
    return (dark ? meta?.thumbnailDark : null) ?? meta?.thumbnail ?? null;
  }

  /**
   * The thumbnail's Library API address, or `null` when none exists: the chosen one's carries when it was chosen as
   * `v=`, the one a page names the content stamp (so hosts see it is current), the captured one's the content stamp it
   * was taken at.
   */
  private thumbnailUrlOf(record: ArtifactRecord): string | null {
    const id = record.id;
    const picked = this.pickedAt(id);
    const declared = picked === null && this.declaredThumbnail(record) !== null;
    const v = picked ?? (declared ? this.contentAt(record) : this.thumbnailOf(record));
    if (!v || (picked === null && !declared && !existsSync(this.thumbnailFile(id)))) return null;
    return `/api/open-artifacts.${LIBRARY_ROUTES.thumbnail}?id=${encodeURIComponent(id)}&v=${encodeURIComponent(v)}`;
  }

  /**
   * A local type server can render its page under a short-lived read-only credential. `since` is the stamp of the
   * preview a card shows: while the artifact's content is still that, the answer is `{ unchanged: true }` and no browser
   * starts. `comments` asks for no picture but how many open comment threads and requests not taken yet there are; `open`
   * for none either, but the person pressed Open in browser in a host that does not open this computer's pages. The
   * errors a card tells apart are {@link CARD_PREVIEW_ERRORS}; any other is `unavailable`, worth a retry.
   */
  private async cardPreview({ url, page, since, comments, open }: PreviewRequest, caller: SessionRef): Promise<Record<string, unknown>> {
    try {
      const record = this.store.require(url);
      if (open !== undefined) {
        // ChatGPT's connector is for ChatGPT anywhere: its person may not be at this computer.
        const opened = caller.harness !== 'chatgpt' && !!this.browse?.(this.viewUrl(record.id) + open);
        this.log(`open ${url}: ${opened ? 'in the browser' : 'not opened'}, asked from its card`);
        return { opened };
      }
      const type = this.typeOf(record);
      if (url !== artifactUrl(record.id) || !type || (type.scope !== 'builtin' && type.runtime !== 'frame') || typeLocation(type).remote) {
        throw new OpenArtifactsError('unsupported', 'No local preview for this artifact.');
      }
      if (comments) {
        const threads = await this.tools.openThreads(record);
        return threads === null ? {} : { comments: threads + this.requests.waitingCount(record.id) };
      }
      if (since && this.contentStamp(record, 0).stamp === since) return { unchanged: true, stamp: since };
      const take = this.viewPictures.then(async () => {
        await this.openPage(record);
        // Read before the picture: a change while it is taken makes the next check take another.
        const { stamp } = this.contentStamp(record, 0);
        const shown = await this.servers.call<Record<string, unknown>>(type, 'POST', `${TYPE_SERVER_ROUTES.actions}${PREVIEW_ACTION}`,
          { id: record.id, root: this.store.authorizedRoot(record), args: { page } }, undefined, 32_000);
        return { ...shown, stamp };
      });
      this.viewPictures = take.catch(() => undefined);
      return await take;
    } catch (error) {
      this.log(`Card preview: ${(error as Error)?.message ?? error}`);
      const code = String((error as { code?: unknown })?.code);
      const message = CARD_PREVIEW_ERRORS[code];
      return { error: message ? { code, message } : { code: 'unavailable', message: 'No preview available. Open the artifact in your browser.' } };
    }
  }

  /** Opens a page in this computer's browser ({@link DaemonOptions.browse}). */
  private readonly browse: ((url: string) => boolean) | null;

  /** One picture at a time for card previews and Take screenshot: each is a headless Chrome of its own. */
  private viewPictures: Promise<unknown> = Promise.resolve();

  /**
   * A PNG of the artifact's page at the person's view size, showing `hash`'s place ({@link ThumbnailViewRequest}): the
   * part that is the artifact, by its type's capture recipe, else the editor without the page host's bar around it.
   */
  private async viewPicture(record: ArtifactRecord, request: Partial<ThumbnailViewRequest>, lang: string | undefined): Promise<Buffer> {
    const width = Math.round(Number(request.width));
    const height = Math.round(Number(request.height));
    if (!(width >= 320 && width <= 3840 && height >= 240 && height <= 2160)) {
      throw new OpenArtifactsError('invalid_argument', 'width and height: the view in CSS pixels, 320 to 3840 wide and 240 to 2160 high.');
    }
    const hash = typeof request.hash === 'string' && request.hash.startsWith('#') ? request.hash.slice(0, 2000) : '';
    const chrome = pictureChrome();
    const page = await this.openPage(record, { lang });
    const at = new URL(page.page_url);
    at.hash = hash;
    const { find } = captureRecipe(record.type);
    // No recipe: the frame the page host draws the editor in (on the page itself, not one inside the editor).
    const area = areaScript(find === 'null' ? `document === window.document ? document.querySelector('iframe') : null` : find);
    const take = this.viewPictures.then(() => snapshotPage(chrome, { url: at.href, width, height, area, stay: !!record.restricted && this.typeOf(record)?.runtime !== 'frame' }));
    this.viewPictures = take.catch(() => undefined);
    return take;
  }

  /** A PNG of the artifact `request.link` names, as a card on `asker` shows it (card-pictures.ts). */
  private async linkedPicture(asker: ArtifactRecord, request: Partial<TypeApiArtifactPictureRequest>, gone: AbortSignal): Promise<Buffer> {
    const link = typeof request.link === 'string' && request.link.length <= 4096 ? request.link : '';
    const record = linkedRecord(link, this.store.list());
    if (!record || record.id === asker.id) throw new OpenArtifactsError('not_found', 'The link names no other artifact on this computer.');
    const size = pictureSize(request);
    // Its page is on its host, where the browser that takes the picture is not signed in.
    const site = this.siteOf(record);
    if (site && this.link.reachable(site.name)) throw new OpenArtifactsError('unsupported', 'A published artifact is not pictured on this computer.');
    const chrome = pictureChrome();
    return this.cardPictures.take(cardAddress(record, link), size, (page) => snapshotPageAndRead(chrome, page), gone);
  }

  /** Whether `session` is an Antigravity subagent conversation (`metadata.parentConversationId` is set), cached once resolved. */
  private async isAntigravitySubagent(session: string): Promise<boolean> {
    const cached = this.antigravitySubagents.get(session);
    if (cached !== undefined) return cached;
    const subagent = await antigravitySubagent(session);
    if (subagent === null) return false;
    if (this.antigravitySubagents.size >= 500) this.antigravitySubagents.clear();
    this.antigravitySubagents.set(session, subagent);
    return subagent;
  }

  /** The unattached sessions an artifact can be handed to: those seen lately that a nudge reaches, and those whose hook waits. */
  private recentSessions(): RecentSessionInfo[] {
    return this.harnesses.recentSessions((harness) => nudgeReady(harness), Date.now(), (key) => this.idleWaits.has(key));
  }

  /** Whether a turn can be started in an unattached `target` session now (its own idle wait, Orca terminal or profile `nudge`). */
  private wakesSession(target: SessionRef | null | undefined): boolean {
    if (!target) return false;
    if (this.idleWaits.has(sessionKeyOf(target))) return true;
    if (this.orcaWaker.claims(target)) return true;
    if (this.customNudge) return !!target.session;
    if (!nudgeableSession(target.session)) return false;
    const now = Date.now();
    const cached = this.nudgeChecks.get(target.harness);
    if (cached && now - cached.at < 2_000) return cached.ok;
    const ok = nudgeReady(target.harness);
    this.nudgeChecks.set(target.harness, { at: now, ok });
    return ok;
  }

  /** One of `STORE_ACTIONS` on the type server that writes the artifact's doc or workbook here. */
  private storeAction<T>(record: ArtifactRecord, action: string, args: unknown): Promise<T> {
    const type = this.typeOf(record);
    if (!type?.entry || type.entry.kind === 'static' || typeLocation(type).remote) throw new OpenArtifactsError('unsupported', `Nothing on this computer can write a ${record.type} artifact.`);
    return this.servers.call<T>(type, 'POST', `${TYPE_SERVER_ROUTES.actions}${encodeURIComponent(action)}`, { id: record.id, root: this.store.authorizedRoot(record), args }, undefined, STORE_CALL_MS);
  }

  /** How a published artifact's copy here stands; `not_found` for one that is not published. */
  private replicaStatusOf(record: ArtifactRecord): ReplicaStatus {
    const status = this.replicas.status(record.id);
    if (!status) throw new OpenArtifactsError('not_found', `${artifactUrl(record.id)} is not published to a site: it is only on this computer.`);
    return status;
  }

  /** One version of a file whose sync waits for an answer. Only a conflict's own files are read, by the path it has. */
  private conflictVersion(record: ArtifactRecord, path: string, side: string): ReplicaVersionText {
    if (side !== 'base' && side !== 'local' && side !== 'site') throw new OpenArtifactsError('invalid_argument', 'side: base, local or site.');
    this.replicaStatusOf(record);
    const version = this.replicas.version(record.id, path, side);
    if (!version) throw new OpenArtifactsError('not_found', `No ${side} version of ${path || 'that file'} waits for an answer.`, { status: 404 });
    return version;
  }

  /** One artifact as lists show it. */
  artifactView(record: ArtifactRecord, req?: IncomingMessage, options?: { sessionInfo?: boolean; openable?: 'session' | 'app' | null }): ArtifactView {
    const type = this.typeOf(record);
    const meta = isPageType(type) ? this.pageMeta.of(record.root) : null;
    const live = this.harnesses.statusOf(record.owner);
    const wakes = !live.live && this.wakesSession(record.owner);
    const shares = this.shares.summaries(record);
    // The owner session as its app shows it: read for an open artifact's views (including empty Shells), only what is known for the lists.
    const info = options?.sessionInfo || this.pages.has(record.id) ? this.harnesses.infos.get(record.owner) : this.harnesses.infos.peek(record.owner);
    const openable = req && this.opensAppsFor(req) && record.owner ? (options?.openable !== undefined ? options.openable : this.sessionOpener.peek(record.owner)) : null;
    return {
      id: record.id,
      url: artifactUrl(record.id),
      title: record.title,
      type: record.type,
      typeTitle: type?.title ?? record.type,
      typeMissing: !type,
      root: record.root,
      // Moved or renamed outside Open Artifacts (or deleted): the record still names the old place.
      folderMissing: !existsSync(record.root),
      project: record.project ?? null,
      folderId: this.folders.liveId(record.folderId),
      view_url: this.viewUrl(record.id, req),
      page_url: req && this.ownerRequests.has(req) ? this.viewUrl(record.id, req) : this.pages.get(record.id)?.page_url ?? this.viewUrl(record.id),
      owner: record.owner
        ? {
            harness: record.owner.harness,
            session: record.owner.session,
            workspace: record.owner.workspace,
            ...live,
            agentName: this.harnesses.agentNameOf(record.owner.harness),
            ...(info.title ? { sessionTitle: info.title } : {}),
            ...(info.model ? { model: info.model } : {}),
            ...(info.effort ? { effort: info.effort } : {}),
            working: this.harnesses.workingOn(record.owner, record.id),
            ...(wakes ? { wakes: true } : {}),
            ...(this.wakesOwner(record.owner) ? {} : { wakesIdle: false as const }),
            ...(openable ? { openable } : {}),
          }
        : null,
      ...(record.handedTo && !record.owner ? { handedTo: record.handedTo } : {}),
      pinned: !!record.pinnedAt,
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
      openedAt: record.openedAt ?? null,
      contentAt: this.contentAt(record),
      thumbnail: this.thumbnailUrlOf(record),
      ...(this.pickedAt(record.id) !== null ? { thumbnailPicked: true } : {}),
      ...(meta?.thumbnailDark && this.pickedAt(record.id) === null ? { thumbnailDark: true } : {}),
      ...(meta?.description ? { description: meta.description } : {}),
      shared: shares.some((target) => target.site === LOCAL_SITE && target.shared),
      shares,
      open: this.pages.has(record.id),
      remote: record.remote
        ? {
            name: record.remote.name,
            host: record.remote.host,
            url: record.remote.url,
            syncedAt: record.remote.syncedAt,
            ...(record.remote.mode ? { mode: record.remote.mode } : {}),
            ...(record.remote.returnsToLocal ? { returnsToLocal: true as const } : {}),
          }
        : null,
      // Where a reader opens it: its own link (also when it was shared through a shared folder).
      webShare: record.share
        ? { url: record.share.url, endpoint: record.share.endpoint, updated_at: record.share.updated_at, auto: record.share.auto, allow_copy: record.share.allow_copy }
        : null,
      ...releaseView(record, type?.version ?? null),
      ...(this.requests.has(record.id) ? { requests: this.requests.of(record.id) } : {}),
      ...(record.type === DESIGN_SYSTEM_TYPE && this.designDefaults.chosen() === record.id ? { designDefault: { you: true } } : {}),
      ...templateViewFields(this.types, record),
    };
  }

  private typeView(type: ListedType, lookup = installedLookup()): TypeView {
    return {
      id: type.id,
      title: type.title,
      description: type.description,
      scope: type.scope,
      root: type.root,
      runtime: type.runtime,
      entry: type.entry?.kind ?? null,
      server: this.servers.status(type.id),
      runnable: type.runnable,
      enabled: type.enabled,
      ...(type.blocked ? { blocked: type.blocked.reason } : {}),
      shadowedBy: type.shadowedBy,
      version: type.version,
      problems: type.problems,
      icon: !!type.icon,
      ...typeLocation(type),
      ...(type.uid ? { uid: type.uid } : {}),
      dir: type.dir,
      ...(type.scope === 'project' ? { trusted: type.trusted } : {}),
      ...typeSourceOf(type, lookup),
      capabilities: type.runtime === 'frame' || type.runtime === 'static' ? typeCapabilities(type.dir) : [],
      network: type.network,
      // A type of an untrusted root (installed, or a project not trusted yet): who wrote its text.
      ...((notice) => (notice ? { notice } : {}))(restrictedTypeNotice(type)),
      ...typeViewTemplateFields(type),
    };
  }

  /** The project types of the folders this computer knows, but `skip` (whose types the answer lists already). */
  private projectTypes(skip?: string): TypesProject[] {
    const known = [...this.harnesses.workspaces(), ...(this.settings.trustedProjects ?? []), this.settings.homeWorkspace, ...this.typeProjects];
    const folders = new Set(known.map((d) => resolve(d)));
    const out: TypesProject[] = [];
    for (const dir of folders) {
      if (skip && resolve(skip) === dir) continue;
      const root = this.types.roots(dir).find((r) => r.scope === 'project');
      if (!root || !existsSync(root.root)) continue;
      const types = this.types.list(dir, { includeShadowed: true }).filter((t) => t.scope === 'project');
      if (types.length) out.push({ dir, root: root.root, trusted: root.trusted, types: types.map((t) => this.typeView(t)) });
    }
    return out;
  }

  /** Projects a type was made in since the daemon started (`types new|from --scope project`): the home page lists them. */
  private readonly typeProjects = new Set<string>();

  /**
   * Why a `types.*` call is refused, or null. These change what this computer runs, so they come only from the CLI (the
   * token) or this daemon's own Shell and home page: a call that carries any other `Origin` (an artifact's page on
   * `*.frame.localhost`, a type server's page on its own port, another site) is refused even with the token, and so is
   * a browser's cross-site request. An agent needs full access for `types.enable`, `types.disable` and `types.trust`.
   * `X-Open-Artifacts-Agent` is the caller's word, as in {@link askedBy}.
   */
  private typesRefusal(req: IncomingMessage, name: string): string | null {
    const from = this.originRefusal(req, name);
    if (from) return from;
    const personOnly: string[] = [LIBRARY_ROUTES.typesEnable, LIBRARY_ROUTES.typesDisable, LIBRARY_ROUTES.typesTrust];
    if (personOnly.includes(name) && this.agentDenied(req, 'type-enable')) {
      return personDecides('Turning a type on or off and trusting a project are', 'settings', 'run it in their own terminal, or use the Types tab of the home page');
    }
    if (name === LIBRARY_ROUTES.typesAttribution && this.agentDenied(req, 'config-set')) {
      return personDecides('Changing template attribution is', 'settings', 'use Settings → Types or More options on the home page, or run open-artifacts config set templateAttribution in their own terminal');
    }
    const sites: string[] = [LIBRARY_ROUTES.typesPublish, LIBRARY_ROUTES.typesUnpublish];
    if (sites.includes(name) && this.agentDenied(req, 'type-publish')) {
      return personDecides('Publishing a type to a site and taking it off are', 'sharing', 'run open-artifacts types publish | unpublish in their own terminal');
    }
    // `types.install` is checked in `typesCall` once the staged package is read, because entries of the marketplaces an
    // agent installs from may be installed by its session while any other package is person-only unless full access is set.
    const installs: string[] = [LIBRARY_ROUTES.typesUninstall, LIBRARY_ROUTES.typesUpdate];
    if (installs.includes(name) && this.agentDenied(req, 'type-install')) {
      return personDecides(TYPE_CHANGES, 'templates', TYPE_CHANGES_HOW);
    }
    return null;
  }

  /**
   * Why a call that only the command line or this daemon's own pages may make is refused, or null: it carries another
   * `Origin` (an artifact's page, a type server's page, another site), or is a browser's cross-site request.
   */
  private originRefusal(req: IncomingMessage, name: string): string | null {
    const origin = req.headers.origin;
    if (origin !== undefined && !this.ownOrigin(origin, req)) return `${name} comes from the open-artifacts command line or this daemon's own page, not from ${origin}.`;
    const site = req.headers['sec-fetch-site'];
    if (site !== undefined && site !== 'same-origin' && site !== 'none') return `${name} comes from the open-artifacts command line or this daemon's own page, not from another site.`;
    return null;
  }

  /**
   * An origin of this daemon's own pages (the Shell, the home page): `http://<one of its hosts>`, or, behind a forward
   * that gives the daemon another port, `http://<the request's own host>` when that names this computer literally (a
   * page on another port of it is still another origin).
   */
  private ownOrigin(origin: string, req: IncomingMessage): boolean {
    if (this.ownerRequests.has(req)) return origin === this.ownerAccess.origin;
    try {
      const u = new URL(origin);
      if (u.protocol !== 'http:' || `${u.protocol}//${u.host}` !== origin) return false;
      return this.hosts.has(u.host) || (u.host === req.headers.host && loopbackHostPort(u.host) !== null);
    } catch {
      return false;
    }
  }

  /** `types.new`, `types.check`, `types.from`, `types.enable`, `types.disable`, `types.trust` (all `POST`). */
  /** A docs artifact's doc as Markdown, through the docs type's own export; null when it cannot be read. */
  private async docMarkdown(record: ArtifactRecord): Promise<string | null> {
    const type = this.typeOf(record);
    if (!type) return null;
    try {
      await this.openPage(record);
      const out = await this.servers.call<{ markdown?: unknown }>(type, 'POST', `${TYPE_SERVER_ROUTES.actions}export`, { id: record.id, root: this.store.authorizedRoot(record), args: { format: 'markdown' } }, undefined, ACTION_CALL_MS);
      return typeof out?.markdown === 'string' ? out.markdown : null;
    } catch (error) {
      this.log(`types from ${record.id} --as-template: the doc was not exported (${(error as Error).message})`);
      return null;
    }
  }

  private async typesCall(req: IncomingMessage, res: ServerResponse, name: string, get: boolean): Promise<void> {
    if (get) throw new OpenArtifactsError('invalid_argument', `${name} is a POST.`, { status: 405 });
    const refusal = this.typesRefusal(req, name);
    if (refusal) {
      req.resume();
      return sendJson(res, 403, { code: 'not_granted', message: refusal });
    }
    if (name === LIBRARY_ROUTES.typesPreview || name === LIBRARY_ROUTES.import) return this.packageCall(req, res, name);
    const body = await readJsonBody<Record<string, unknown>>(req);
    const workspace = typeof body.workspace === 'string' && isAbsolute(body.workspace) ? resolve(body.workspace) : null;
    const project = typeof body.project === 'string' && body.project ? body.project : null;
    if (project !== null && !isAbsolute(project)) throw new OpenArtifactsError('invalid_argument', 'project: the project folder, as an absolute path.');
    const o = { settings: this.settings, registry: this.types, workspace: workspace ?? (body.scope === 'project' ? project : null) ?? this.settings.homeWorkspace };
    const changed = (): void => this.typesChanged();
    const R = LIBRARY_ROUTES;
    if (name === R.typesNew || name === R.typesFrom) {
      const host = currentHost();
      // A template from an artifact is on that artifact's type unless it says another.
      const made = body.asTemplate === true && !body.base ? this.store.require(body.artifact).type : null;
      const from = made && BUILTIN_TYPE_IDS.includes(made) ? made : body.base;
      const refused = host && hostRefusal(host, { id: String(body.id ?? 'new'), scope: 'user', base: from ? basesOf(from) : [] });
      if (refused) throw new OpenArtifactsError('unsupported', refused.reason, { status: 403 });
    }
    switch (name) {
      case R.typesNew: {
        // With base: a template on built-in types (template-authoring.ts), not a type with a page of its own.
        const asTemplate = body.base !== undefined && body.base !== null && body.base !== '';
        const made = asTemplate
          ? newTemplate({ id: body.id, scope: body.scope, name: body.name, project, base: body.base }, o)
          : newType({ id: body.id, scope: body.scope, template: body.template, name: body.name, project }, o);
        this.log(`audit: made the type ${made.id} (${made.scope}, ${asTemplate ? `a template on ${String(body.base)}` : String(body.template ?? 'page')}) at ${made.dir}, asked by ${this.askedBy(req, name)}`);
        if (made.scope === 'project' && project) this.typeProjects.add(resolve(project));
        changed();
        return sendJson(res, 200, made);
      }
      case R.typesFrom: {
        if (body.skill !== undefined) {
          // An agent skill's folder by path, made into a template: the command line's only, as a saved page's.
          if (!this.hasToken(req)) throw new OpenArtifactsError('not_granted', `${R.typesFrom} with a skill folder is for the command line: open-artifacts types from-skill <folder> --base <type> --id <id>.`, { status: 403 });
          if (typeof body.skill !== 'string' || !isAbsolute(body.skill)) throw new OpenArtifactsError('invalid_argument', 'skill: the skill\'s folder, as an absolute path.');
          const made = templateFromSkill(body.skill, { id: body.id, scope: body.scope, name: body.name, project, base: body.base }, o);
          this.log(`audit: made the template ${made.id} from the skill ${made.source} at ${made.dir}, asked by ${this.askedBy(req, name)}`);
          if (made.scope === 'project' && project) this.typeProjects.add(resolve(project));
          changed();
          return sendJson(res, 200, made);
        }
        if (body.asTemplate === true) {
          const record = this.store.require(body.artifact);
          // A doc's starter is its Markdown, exported by the docs type itself (its server holds the doc).
          const markdown = record.type === 'docs' ? await this.docMarkdown(record) : null;
          const made = templateFromArtifact(record, this.typeOf(record), { id: body.id, scope: body.scope, name: body.name, project, base: body.base }, o, markdown);
          this.log(`audit: made the template ${made.id} from ${record.id} at ${made.dir}, asked by ${this.askedBy(req, name)}`);
          if (made.scope === 'project' && project) this.typeProjects.add(resolve(project));
          changed();
          return sendJson(res, 200, made);
        }
        if (body.path !== undefined) {
          // A folder or file by path: the command line's (it holds the token), never a page's, this daemon's included.
          if (!this.hasToken(req)) throw new OpenArtifactsError('not_granted', `${R.typesFrom} with a path is for the command line: open-artifacts types from <path> --id <id>.`, { status: 403 });
          if (typeof body.path !== 'string' || !isAbsolute(body.path)) throw new OpenArtifactsError('invalid_argument', 'path: the saved page (a folder or an .html file), as an absolute path.');
          const made = typeFromSaved(body.path, { id: body.id, scope: body.scope, name: body.name, project }, o);
          this.log(`audit: made the type ${made.id} from the saved page ${made.source} at ${made.dir}, asked by ${this.askedBy(req, name)}`);
          if (made.scope === 'project' && project) this.typeProjects.add(resolve(project));
          changed();
          return sendJson(res, 200, made);
        }
        const record = this.store.require(body.artifact);
        const made = typeFromPage(record, this.typeOf(record), { id: body.id, scope: body.scope, name: body.name, project }, o);
        this.log(`audit: made the type ${made.id} from ${record.id} at ${made.dir}, asked by ${this.askedBy(req, name)}`);
        if (made.scope === 'project' && project) this.typeProjects.add(resolve(project));
        changed();
        return sendJson(res, 200, made);
      }
      case R.typesPack: {
        // One of the person's own types zipped for them to share (the home page's Export): by id only, as a check.
        const id = String(body.id ?? '');
        // A project's type: `project`, its folder (the home page lists each known project's types), and `scope`.
        const workspace = typeof body.project === 'string' && body.project.trim() ? body.project.trim() : (o.workspace ?? undefined);
        const scope = body.scope === 'user' || body.scope === 'project' ? body.scope : null;
        const type = this.types.list(workspace, { includeShadowed: scope !== null }).find((t) => t.id === id && (!scope || t.scope === scope));
        if (!type) throw new OpenArtifactsError('not_found', `No type ${id}.`, { fix: 'open-artifacts types list shows them.' });
        if (type.scope !== 'user' && type.scope !== 'project') {
          const from = type.scope === 'installed' ? typeSourceOf(type).installedFrom : undefined;
          const what = type.scope === 'builtin' ? 'a built-in type' : type.scope === 'installed' ? `installed${from ? ` from ${from}` : ''}` : `a type of ${type.dir}`;
          throw new OpenArtifactsError('unsupported', `${id} is ${what}: only your own types (your types folder's, a project's) are exported.`, {
            fix: type.scope === 'installed' ? 'Get it where it was installed from.' : undefined,
          });
        }
        const check = checkType(type.dir, { ...o, forShare: true });
        if (!check.ok) {
          throw new OpenArtifactsError('check_failed', `${id} is not ready to share:\n${check.errors.map((e) => `  - ${e.message}`).join('\n')}`, {
            status: 422,
            current: { check },
            fix: `Fix what open-artifacts types check ${id} --for-share lists (your agent can), then export it again.`,
          });
        }
        const packed = await packTypeBytes(type.dir, o);
        this.log(`audit: exported the type ${packed.id} ${packed.version} (${type.scope}, sha256 ${packed.sha256}) from ${type.dir}, asked by ${this.askedBy(req, name)}`);
        const bytes = Buffer.from(packed.bytes);
        const fileName = packageFileName(packed.id, packed.version);
        // `as: "json"`: for a page, whose host passes JSON answers only: the zip in base64, with its name.
        if (body.as === 'json') return sendJson(res, 200, { name: fileName, sha256: packed.sha256, bytes: bytes.length, files: packed.files, data: bytes.toString('base64') });
        res.writeHead(200, {
          'Content-Type': 'application/zip',
          'Content-Length': bytes.length,
          'Content-Disposition': `attachment; filename="${fileName}"`,
          'X-Open-Artifacts-Sha256': packed.sha256,
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
        });
        res.end(bytes);
        return;
      }
      case R.typesCheck: {
        // By id only: a page of this daemon has no business reading folders by path.
        const id = String(body.id ?? '');
        const type = this.types.list(o.workspace ?? undefined).find((t) => t.id === id);
        if (!type) throw new OpenArtifactsError('not_found', `No type ${id}.`);
        return sendJson(res, 200, checkType(type.dir, { ...o, forShare: body.forShare === true }));
      }
      case R.typesEnable:
      case R.typesDisable: {
        const enabled = name === R.typesEnable;
        const blocked = enabled ? this.types.get(String(body.id ?? ''), o.workspace)?.blocked : undefined;
        if (blocked) throw new OpenArtifactsError('unsupported', blocked.reason, { status: 403 });
        const out = setTypeEnabled(body.id, enabled);
        this.log(`audit: turned the type ${String(body.id)} ${enabled ? 'on' : 'off'}, asked by ${this.askedBy(req, name)}`);
        changed();
        return sendJson(res, 200, out);
      }
      case R.typesTrust: {
        const trusted = body.trusted !== false;
        const out = setProjectTrusted(body.dir, trusted);
        this.log(`audit: ${trusted ? 'trusted' : 'stopped trusting'} the project ${String(body.dir)}, asked by ${this.askedBy(req, name)}`);
        changed();
        return sendJson(res, 200, out);
      }
      case R.typesAttribution: {
        if (typeof body.enabled !== 'boolean') throw new OpenArtifactsError('invalid_argument', 'enabled: true or false.');
        saveSettings({ templateAttribution: body.enabled });
        this.log(`audit: turned template attribution ${body.enabled ? 'on' : 'off'}, asked by ${this.askedBy(req, name)}`);
        changed();
        return sendJson(res, 200, { ok: true, templateAttribution: body.enabled });
      }
      case R.typesInstall:
      case R.typesUpdate: {
        const id = typeof body.id === 'string' ? body.id : null;
        if (name === R.typesUpdate && !id) throw new OpenArtifactsError('invalid_argument', 'id: the installed type to update.');
        // types.update {id} without sha256: a preview of what its recorded source holds now.
        if (name === R.typesUpdate && typeof body.sha256 !== 'string') {
          const recorded = updateSource(id!);
          // A type installed from a marketplace: that marketplace read again (not what was kept of it), then the entry.
          if (recorded.marketplace) return sendJson(res, 200, await this.entryPreview(`${recorded.marketplace.slug}@${recorded.marketplace.name}`, id, { fresh: true }));
          // A type installed from a site's type page is read again from there, as it was installed.
          const fromSite = await this.sitePackage(recorded.source);
          if (fromSite) return sendJson(res, 200, await this.stagedPreview(fromSite.bytes, fromSite.source, id, fromSite.site));
          // A folder of a GitHub repository: its ref (the default branch without one) read again at its newest commit.
          const github = parseGithubTypeSource(recorded.source);
          if (github) return sendJson(res, 200, await this.githubPreview(github, id));
          const loaded = await loadTypePackage(recorded.source);
          return sendJson(res, 200, await this.stagedPreview(loaded.bytes, loaded.source, id));
        }
        const hash = String(body.sha256 ?? '');
        if (name === R.typesInstall && this.agentDenied(req, 'type-install')) {
          let direct = false;
          try {
            direct = this.marketplaces.installsDirectly(stagedPackage(hash).marketplace?.name ?? '');
          } catch {
            // Not staged: refused below as any other.
          }
          if (!direct) {
            throw new OpenArtifactsError(
              'not_granted',
              personDecides(TYPE_CHANGES, 'templates', TYPE_CHANGES_HOW),
              { status: 403 },
            );
          }
        }
        const staged = stagedPackage(hash);
        const as = name === R.typesUpdate ? id : typeof body.as === 'string' && body.as ? body.as : null;
        const expectUid = name === R.typesUpdate ? updateSource(id!).uid : undefined;
        const pkg = await readTypePackage(staged.bytes, staged.source, { as, registry: this.types, entry: staged.marketplace ? `${staged.marketplace.slug}@${staged.marketplace.name}` : null });
        if (name === R.typesUpdate && pkg.preview.id !== id) throw new OpenArtifactsError('invalid_argument', `That package installs ${pkg.preview.id}, not ${id}.`);
        // Its folder is about to be replaced: the server working in it ends first (the next open starts the new one).
        await this.servers.release(pkg.preview.id);
        const had = Object.values(installedIndex().types).some((t) => t.uid === pkg.preview.uid);
        const installed = await installTypePackage(pkg, { ...(expectUid ? { expectUid } : {}), ...(staged.marketplace ? { marketplace: staged.marketplace } : {}) });
        unstagePackage(hash);
        this.log(`audit: ${name === R.typesUpdate ? 'updated' : installed.replaced ? 'installed again' : 'installed'} the type ${installed.id} ${installed.version} (uid ${installed.uid}, sha256 ${installed.sha256}) from ${installed.source} at ${installed.dir}, asked by ${this.askedBy(req, name)}`);
        changed();
        // A template of the official marketplace that was not here yet adds one to its public count (statistics.ts).
        // `counted`: what the person was shown before they confirmed it, which an agent's session cannot say for them.
        if (name === R.typesInstall && !had && this.marketplaces.officialInstall(staged.marketplace)) {
          const said = typeof body.counted === 'boolean' && !(body.counted && req.headers['x-open-artifacts-agent']) ? body.counted : undefined;
          this.statistics.installed(staged.marketplace!.slug, installed.version, said);
        }
        return sendJson(res, 200, installed);
      }
      case R.typesPublish:
      case R.typesUnpublish: {
        const id = typeof body.id === 'string' ? body.id : '';
        if (!id) throw new OpenArtifactsError('invalid_argument', 'id: the type.');
        const remote = typeof body.remote === 'string' && body.remote ? body.remote : this.link.defaultRemote();
        if (!remote) throw new OpenArtifactsError('invalid_argument', 'Which site? Pass --remote <name>.', { fix: 'open-artifacts remote list shows them; add one with open-artifacts remote add <name> <https://host>.' });
        if (name === R.typesUnpublish) {
          const out = await this.link.unpublishType(id, remote);
          this.log(`audit: unpublished the type ${id} from ${remote} (${out.removed ? 'removed' : `delisted, ${out.artifacts} artifact(s) use it`}), asked by ${this.askedBy(req, name)}`);
          return sendJson(res, 200, out);
        }
        const visibility = body.visibility === undefined ? undefined : String(body.visibility);
        if (visibility !== undefined && !(SITE_TYPE_VISIBILITIES as readonly string[]).includes(visibility)) throw new OpenArtifactsError('invalid_argument', 'visibility is private, site or link.');
        const type = this.types.get(id, workspace ?? undefined);
        if (!type) throw new OpenArtifactsError('not_found', `No type ${id} on this computer.`, { fix: 'open-artifacts types lists them.' });
        const out = await this.link.publishType(type, remote, visibility as SiteTypeVisibility | undefined, workspace);
        this.log(`audit: published the type ${type.id} ${out.type.version} (uid ${out.type.uid}, sha256 ${out.type.sha256}, ${out.change}, visibility ${out.type.visibility}) from ${type.dir} to ${remote}, asked by ${this.askedBy(req, name)}`);
        return sendJson(res, 200, out);
      }
      case R.typesUninstall: {
        const id = String(body.id ?? '');
        if (body.scope !== undefined && body.scope !== 'user') throw new OpenArtifactsError('invalid_argument', 'scope: omit it for an installed type, or "user" for one of your own types folder.');
        // As for an update: the server working in the folder ends before the folder goes.
        await this.servers.release(id);
        if (body.scope === 'user') {
          const out = removeOwnType(this.types, id);
          this.log(`audit: removed the type ${out.id} of the user's own types folder (${out.dir}${out.kept ? `, kept in ${out.kept}` : ', a link'}), asked by ${this.askedBy(req, name)}`);
          changed();
          return sendJson(res, 200, out);
        }
        const out = uninstallType(id);
        this.log(`audit: uninstalled the type ${out.id} (${out.dir}), asked by ${this.askedBy(req, name)}`);
        changed();
        return sendJson(res, 200, out);
      }
    }
  }

  /**
   * A marketplace entry (`<slug>@<marketplace>`) made into a package and previewed as any other, its bytes staged with
   * the entry it came from (so the install records it in `types.json`). The package must be the type the marketplace
   * lists (its uid). `fresh`: the marketplace read again first (an update).
   */
  private async entryPreview(entry: string, as: string | null, o: { fresh?: boolean } = {}): Promise<TypePackagePreview> {
    const got = await this.marketplaces.entryPackage(entry, o);
    const pkg = await readTypePackage(got.bytes, got.source, { as, registry: this.types, entry: `${got.marketplace.slug}@${got.marketplace.name}` });
    if (pkg.preview.uid !== got.uid) {
      throw new OpenArtifactsError('type_mismatch', `${entry} is listed as uid ${got.uid}, but its files are another type (uid ${pkg.preview.uid}): it is not installed.`);
    }
    stagePackage(got.bytes, got.source, { marketplace: got.marketplace });
    return { ...pkg.preview, marketplace: { ...got.marketplace, sourceText: got.sourceText, official: got.official, verified: got.verified } };
  }

  /**
   * Fetches, verifies and installs an entry (`<slug>@<marketplace>`) for whoever may: an agent, from a marketplace it
   * installs from by itself (`Marketplaces.installsDirectly`); the person who said yes to an agent's request; the app
   * that carries Open Artifacts, for its `preinstall`. Two installs of one entry at once share one. A local type of the
   * same id and another uid is neither replaced nor hidden. Only the official marketplace's templates are counted.
   */
  private async installEntry(entry: string, asked: { by: string; workspace: string | null; agent?: boolean }): Promise<InstalledDirectTemplate & { alreadyInstalled?: boolean }> {
    if (asked.agent && !this.marketplaces.installsDirectly(parseEntryKey(entry)?.marketplace ?? '')) {
      throw new OpenArtifactsError('not_granted', `An agent does not install ${entry} by itself on this computer.`, { status: 403 });
    }
    const key = entry.toLowerCase();
    const pending = this.entryInstalling.get(key);
    if (pending) return pending;
    const work = this.runInstallEntry(entry, asked).finally(() => this.entryInstalling.delete(key));
    this.entryInstalling.set(key, work);
    return work;
  }

  private async runInstallEntry(entry: string, asked: { by: string; workspace: string | null }): Promise<InstalledDirectTemplate & { alreadyInstalled?: boolean }> {
    const got = await this.marketplaces.entryPackage(entry);
    const { official } = got;
    const { name: marketplace, slug } = got.marketplace;
    // One of a folder the app does not use (`types.local`) is not here: it neither stands in for the template nor hides it.
    const types = this.types.list(asked.workspace, { includeShadowed: true }).filter(isHere);
    // If a type with this uid is already present locally (under another id, or disabled), reuse it without reinstalling.
    const here = types.find((t) => t.uid === got.uid);
    if (here) return { entry, id: here.id, name: here.name, version: here.version ?? '', marketplace, official, alreadyInstalled: true };
    // Refuse to install if a non-installed local type (builtin, user, project, extra) already occupies this id with a different uid.
    const clash = types.find((t) => t.id === slug && t.uid !== got.uid);
    if (clash) {
      throw new OpenArtifactsError('conflict', `Another local type already uses the id ${slug} (${clash.scope}).`, {
        fix: `Install ${entry} under another id: open-artifacts types install ${entry} --as <id>.`,
      });
    }
    const pkg = await readTypePackage(got.bytes, got.source, { registry: this.types, entry });
    if (pkg.preview.uid !== got.uid) {
      throw new OpenArtifactsError('type_mismatch', `${entry} is listed as uid ${got.uid}, but its files are another type (uid ${pkg.preview.uid}): it is not installed.`);
    }
    await this.servers.release(pkg.preview.id);
    const had = Object.values(installedIndex().types).some((t) => t.uid === pkg.preview.uid);
    const installed = await installTypePackage(pkg, { marketplace: got.marketplace });
    this.log(`audit: automatically installed the ${official ? 'official ' : ''}template ${installed.id} ${installed.version} (uid ${installed.uid}, sha256 ${installed.sha256}) from ${installed.source} at ${installed.dir}, asked by ${asked.by}`);
    this.typesChanged();
    if (!had && this.marketplaces.officialInstall(got.marketplace)) this.statistics.installed(slug, installed.version, undefined);
    return { entry, id: installed.id, name: installed.name, version: installed.version, marketplace, official };
  }

  /** Runs {@link preinstall} beside everything else; a call that needs a template waits for it ({@link preinstalling}). */
  private runPreinstall(): void {
    this.preinstalling ??= this.preinstall()
      .catch((error: unknown) => this.log(`preinstall: ${(error as Error)?.message ?? error}`))
      .finally(() => (this.preinstalling = null));
  }

  /** The installed types changed: read the settings again, tell the pages, and settle what waited for one of them. */
  private typesChanged(): void {
    this.settings = loadSettings(this.preset);
    this.broadcast({ type: 'types/changed' });
    this.installRequests.refresh();
  }

  /** The id of the type installed here from an entry (`<slug>@<marketplace>`), or null. */
  private installedFrom(entry: string): string | null {
    const key = parseEntryKey(entry);
    return (key && Object.values(installedIndex().types).find((t) => t.marketplace?.slug === key.slug && t.marketplace.name === key.marketplace)?.id) || null;
  }

  /**
   * Installs what the app that carries Open Artifacts asks for in `preinstall`, each once: one the person took away
   * stays away. One of a marketplace in a folder (the app's own files) follows that folder: a newer app's templates
   * replace the older ones at its next start. What cannot be read now (offline) is tried again ({@link tick}).
   */
  private async preinstall(): Promise<void> {
    const wanted = currentHost()?.preinstall ?? [];
    if (!wanted.length) return;
    this.preinstallAt = Date.now();
    const kept = readJson<{ entries?: Record<string, string> } | null>(files.preinstalled(), null)?.entries ?? {};
    let failed = false;
    for (const entry of wanted) {
      try {
        const id = this.installedFrom(entry);
        const folder = this.settings.marketplaces?.[parseEntryKey(entry)!.marketplace]?.source.source === 'directory';
        if (id && folder) await this.followFolder(entry, id);
        else if (!id && !kept[entry]) await this.installEntry(entry, { by: `preinstall of ${productName()}`, workspace: null });
        kept[entry] ??= new Date().toISOString();
      } catch (error) {
        failed = true;
        this.log(`preinstall ${entry}: ${(error as Error)?.message ?? error}`);
      }
    }
    writeJson(files.preinstalled(), { entries: kept });
    if (!failed) this.preinstallAt = Infinity;
  }

  /** Brings a preinstalled template to what its marketplace's folder holds now. */
  private async followFolder(entry: string, id: string): Promise<void> {
    const got = await this.marketplaces.entryPackage(entry, { fresh: true });
    const known = installedIndex().types[id];
    if (!known || known.marketplace?.at === got.marketplace.at || known.uid !== got.uid) return;
    const pkg = await readTypePackage(got.bytes, got.source, { as: id, registry: this.types, entry });
    await this.servers.release(id);
    const installed = await installTypePackage(pkg, { expectUid: known.uid, marketplace: got.marketplace });
    this.log(`audit: updated the preinstalled template ${id} from ${known.version} to ${installed.version} (sha256 ${installed.sha256})`);
    this.typesChanged();
  }

  /**
   * The `statistics*` routes (`statistics.ts`), all answered with the state as it is then ({@link StatisticsView}). From
   * the command line or this daemon's own pages only. The writes are the person's: the switch as any setting (an agent
   * needs full access), and the notice and the record never an agent's, whatever its access, since they stand for what a
   * person saw. `GET statistics?opened=1`: a home page a person is looking at, which counts as using Open Artifacts.
   */
  private async statisticsCall(req: IncomingMessage, res: ServerResponse, name: string, url: URL, get: boolean): Promise<void> {
    const R = LIBRARY_ROUTES;
    if (get !== (name === R.statistics)) {
      req.resume();
      throw new OpenArtifactsError('invalid_argument', `${name} is a ${get ? 'write (POST)' : 'read (GET)'}.`, { status: 405 });
    }
    const agent = !!req.headers['x-open-artifacts-agent'];
    const refusal =
      this.originRefusal(req, name) ??
      (!get && (name === R.statisticsSet ? this.agentDenied(req, 'config-set') : agent)
        ? personDecides('The anonymous statistics are', 'settings', 'use Settings → Statistics on the home page, or run open-artifacts statistics in their own terminal')
        : null);
    if (refusal) {
      req.resume();
      return sendJson(res, 403, { code: 'not_granted', message: refusal });
    }
    if (get) {
      if (url.searchParams.get('opened') === '1' && !agent) this.statistics.used();
      return sendJson(res, 200, this.statistics.view());
    }
    const body = await readJsonBody<Record<string, unknown>>(req);
    if (name === R.statisticsNotice) {
      const where = (['home', 'terminal', 'settings'] as const).find((place) => place === body.where);
      if (!where) throw new OpenArtifactsError('invalid_argument', 'where: home, terminal or settings.');
      this.statistics.told(where);
    } else if (name === R.statisticsSet) {
      if (typeof body.on !== 'boolean') throw new OpenArtifactsError('invalid_argument', 'on: true or false.');
      const where = body.where === 'terminal' ? 'terminal' : 'settings';
      saveSettings({ statistics: body.on });
      this.settings = loadSettings(this.preset);
      this.log(`audit: turned the anonymous statistics ${body.on ? 'on' : 'off'}, asked by ${this.askedBy(req, name)}`);
      this.statistics.settingChanged(body.on && !agent ? where : null);
    } else {
      this.statistics.clear();
      this.log(`audit: emptied the record of the statistics sent, asked by ${this.askedBy(req, name)}`);
    }
    return sendJson(res, 200, this.statistics.view());
  }

  /** The types of this computer (every root, shadowed ones too, and the projects it knows): how an entry stands is read against them. */
  private localTypes(): Array<{ id: string; uid: string | null; scope: TypeScope; version: string | null }> {
    return [
      ...this.types.list(undefined, { includeShadowed: true }).filter(isHere),
      ...(currentHost()?.types?.local === false ? [] : this.projectTypes()).flatMap((p) => p.types.map((t) => ({ id: t.id, uid: t.uid ?? null, scope: t.scope, version: t.version }))),
    ];
  }

  /**
   * The `marketplaces*` routes (`marketplaces.ts`). Like `types.*`, from the command line or this daemon's own pages
   * only. Agents need full access to add, remove or refresh a marketplace, including
   * `marketplaces.add { preview: true }`. The preview writes nothing but starts an addition (and reads
   * any source given), not a read of what is here. The reads (the list, entries, search, a picture) are not refused:
   * they change nothing, and their answers carry the notice that the words are their publishers'. A failure that says
   * which thing was not there (`marketplaceReason`: `no_index`, `no_source`) answers it as `reason` beside its code.
   */
  private async marketplacesCall(req: IncomingMessage, res: ServerResponse, name: string, url: URL, get: boolean): Promise<void> {
    try {
      await this.marketplacesRoute(req, res, name, url, get);
    } catch (error) {
      const reason = marketplaceReason(error);
      if (!reason || res.headersSent) throw error;
      sendJson(res, statusOf(error), { ...errorBody(error), reason });
    }
  }

  private async marketplacesRoute(req: IncomingMessage, res: ServerResponse, name: string, url: URL, get: boolean): Promise<void> {
    const R = LIBRARY_ROUTES;
    const writes: string[] = [R.marketplacesAdd, R.marketplacesRemove, R.marketplacesUpdate];
    const write = writes.includes(name);
    if (write === get) {
      req.resume();
      throw new OpenArtifactsError('invalid_argument', `${name} is a ${write ? 'POST' : 'read (GET)'}.`, { status: 405 });
    }
    const refusal =
      this.originRefusal(req, name) ??
      (write && this.agentDenied(req, 'marketplace-update') ? personDecides('Adding, removing and reading a marketplace again are', 'marketplaces', 'use Templates on the home page, or run open-artifacts marketplace in their own terminal') : null);
    if (refusal) {
      req.resume();
      return sendJson(res, 403, { code: 'not_granted', message: refusal });
    }
    const query = (key: string): string => url.searchParams.get(key) ?? '';
    switch (name) {
      case R.marketplaces:
        return sendJson(res, 200, this.marketplaces.list());
      case R.marketplacesEntries:
        return sendJson(res, 200, await this.marketplaces.entries(query('name'), query('refresh') === '1'));
      case R.marketplacesSearch:
        return sendJson(res, 200, this.marketplaces.search(query('q')));
      case R.marketplacesImage: {
        const image = await this.marketplaces.image(query('name'), query('slug'), query('path'));
        // `as=json`: for a host whose page is of another origin, the picture as a data: URL.
        if (query('as') === 'json') return sendJson(res, 200, { type: image.type, dataUrl: `data:${image.type};base64,${image.bytes.toString('base64')}` });
        // A picture only: an SVG is never a document here (no script runs, nothing loads).
        res.writeHead(200, {
          'Content-Type': image.type,
          'Content-Length': image.bytes.length,
          'Cache-Control': this.ownerRequests.has(req) ? 'no-store' : 'private, max-age=3600',
          'X-Content-Type-Options': 'nosniff',
          'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; sandbox",
        });
        res.end(req.method === 'HEAD' ? undefined : image.bytes);
        return;
      }
      case R.marketplacesAdd:
      case R.marketplacesRemove:
      case R.marketplacesUpdate: {
        const body = await readJsonBody<Record<string, unknown>>(req);
        const asked = this.askedBy(req, name);
        if (name === R.marketplacesAdd) {
          if (typeof body.source !== 'string' || !body.source) throw new OpenArtifactsError('invalid_argument', 'source: the marketplace (owner/repo, an https:// address, or a folder as an absolute path).');
          const as = typeof body.as === 'string' && body.as ? body.as : null;
          // A preview asked in any other form than a boolean is not taken for an add.
          if (body.preview !== undefined && typeof body.preview !== 'boolean') throw new OpenArtifactsError('invalid_argument', 'preview: true to read it without adding it, or left out.');
          // Read only, to show the person what adding it would add: nothing is written, so nothing is logged as done.
          if (body.preview === true) return sendJson(res, 200, await this.marketplaces.preview(body.source, { as }));
          const added = await this.marketplaces.add(body.source, { as });
          this.log(`audit: added the marketplace ${added.marketplace.name} (${added.marketplace.sourceText}, ${added.entries} entries, at ${added.marketplace.at}), asked by ${asked}`);
          return sendJson(res, 200, added);
        }
        if (name === R.marketplacesRemove) {
          const removed = this.marketplaces.remove(String(body.name ?? ''));
          this.log(`audit: removed the marketplace ${removed.removed}, asked by ${asked}`);
          return sendJson(res, 200, removed);
        }
        const only = typeof body.name === 'string' && body.name ? body.name : null;
        const updated = await this.marketplaces.update(only);
        this.log(`audit: read the marketplace${only ? ` ${only}` : 's'} again, asked by ${asked}`);
        return sendJson(res, 200, updated);
      }
    }
  }

  /**
   * A folder of a GitHub repository zipped at its ref's newest commit ({@link githubTypePackage}) and previewed as any
   * package, with that commit and what of the folder was left out (dotfiles such as `.github/`).
   */
  private async githubPreview(source: GithubTypeSource, as: string | null): Promise<TypePackagePreview> {
    const got = await githubTypePackage(source);
    const preview = await this.stagedPreview(got.bytes, got.source, as);
    const left = got.skipped.length ? [`Left out of ${got.source} (a type to share never holds them): ${got.skipped.slice(0, 5).join(', ')}${got.skipped.length > 5 ? ` and ${got.skipped.length - 5} more` : ''}.`] : [];
    return { ...preview, commit: got.commit, warnings: [...left, ...preview.warnings] };
  }

  /** A package read and checked, its bytes kept for the install the person confirms: the preview, with its sha256. */
  private async stagedPreview(bytes: Uint8Array, source: string, as: string | null, site?: TypePackagePreview['site']): Promise<TypePackagePreview> {
    const pkg = await readTypePackage(bytes, source, { as, registry: this.types });
    stagePackage(bytes, source);
    return site ? { ...pkg.preview, site } : pkg.preview;
  }

  /**
   * A site's type page address (`https://<site>/t/<id>`): its package, through the remote of that site or its public
   * address ({@link LinkManager.siteTypePackage}), recorded under the page's address (where `types update` reads it
   * again). Any other address or file: null.
   */
  private async sitePackage(address: string): Promise<{ bytes: Uint8Array; source: string; site: NonNullable<TypePackagePreview['site']> } | null> {
    const page = isAddress(address) ? siteTypePageOf(address) : null;
    if (!page) return null;
    const got = await this.link.siteTypePackage(page.origin, page.id, PACKAGE_DOWNLOAD_MAX);
    return { bytes: got.bytes, source: page.origin + siteTypePagePath(page.id), site: { origin: page.origin, publisher: got.publisher, remote: got.remote } };
  }

  /**
   * `types.preview` and `artifacts.import`, whose body is a file: the bytes themselves (`application/octet-stream` or
   * `application/zip`, which only a caller with the daemon token sends, `?name=` for its name), or JSON `{ name, data }`
   * with the bytes in base64 (the home page), or `{ url }`, an address the daemon fetches: for a preview the package's,
   * for an import the copy link of an artifact shared to the web or the link of a design canvas, a slide deck, a design
   * system or a page shared on claude.ai (`import-link.ts`). An import's zip is an artifact's archive or a Motion film's
   * source ZIP (`motion-source.ts`).
   */
  private async packageCall(req: IncomingMessage, res: ServerResponse, name: string): Promise<void> {
    const preview = name === LIBRARY_ROUTES.typesPreview;
    const max = preview ? PACKAGE_DOWNLOAD_MAX : ARTIFACT_IMPORT_LIMITS.zipBytes;
    const json = String(req.headers['content-type'] ?? '').startsWith('application/json');
    const url = new URL(req.url ?? '/', 'http://localhost');
    const raw = await readBody(req, json ? Math.ceil((max * 4) / 3) + (1 << 20) : max);
    let body: Record<string, unknown> = {};
    let bytes: Uint8Array | null = null;
    if (json) {
      try {
        const parsed = JSON.parse(raw.toString('utf8')) as unknown;
        if (parsed && typeof parsed === 'object') body = parsed as Record<string, unknown>;
      } catch {
        throw new OpenArtifactsError('invalid_argument', 'The body is not JSON.');
      }
      if (typeof body.data === 'string') bytes = Buffer.from(body.data, 'base64');
    } else {
      bytes = raw;
      body = { name: url.searchParams.get('name') ?? undefined, as: url.searchParams.get('as') ?? undefined, folder: url.searchParams.get('folder') ?? undefined };
    }
    // A file the command line read keeps its path (where `types update` reads it again); a page's file, its name.
    const label = typeof body.name === 'string' && body.name ? (json ? basename(body.name) : body.name).slice(0, 1000) : preview ? 'the package' : 'the archive';
    if (preview) {
      const as = typeof body.as === 'string' && body.as ? body.as : null;
      if (!bytes) {
        // A marketplace entry, `<slug>@<marketplace>`: its files fetched and zipped as a package, then as any other.
        if (typeof body.entry === 'string') return sendJson(res, 200, await this.entryPreview(body.entry, as));
        // A folder of a GitHub repository (owner/repo[/path][#ref], or its github.com address): its files zipped.
        const github = typeof body.url === 'string' ? parseGithubTypeSource(body.url) : null;
        if (github) return sendJson(res, 200, await this.githubPreview(github, as));
        // Only an address: a page of this daemon has no business reading files by path.
        if (typeof body.url !== 'string' || !isAddress(body.url)) {
          throw new OpenArtifactsError('invalid_argument', 'Send the package (its bytes, or { name, data } in base64), { url } with its https:// address or a GitHub repository (owner/repo[/path]), or { entry } (<slug>@<marketplace>).');
        }
        const fromSite = await this.sitePackage(body.url);
        if (fromSite) return sendJson(res, 200, await this.stagedPreview(fromSite.bytes, fromSite.source, as, fromSite.site));
        return sendJson(res, 200, await this.stagedPreview(await fetchTypePackage(body.url), body.url, as));
      }
      return sendJson(res, 200, await this.stagedPreview(bytes, label, as));
    }
    const folder = typeof body.folder === 'string' && body.folder ? body.folder : undefined;
    if (folder && !isAbsolute(folder)) throw new OpenArtifactsError('invalid_argument', 'folder: where to put it, as an absolute path.');
    const workspace = this.settings.homeWorkspace ?? null;
    // In the home's artifacts folder, named from the archive's folder or the share's title, unless `folder` says where.
    const where = (named: string): string => {
      if (folder) return resolve(folder);
      const base = this.tools.resolveFolder(undefined, { harness: 'home', session: null, workspace }, named);
      let dest = base;
      for (let n = 2; existsSync(dest); n++) dest = `${base}-${n}`;
      return dest;
    };
    if (!bytes && json && typeof body.url === 'string' && body.url) {
      // A copy link of a share, or the link of a design canvas, a slide deck, a design system or a page shared on claude.ai.
      const copy = await fetchLinkedCopy(body.url, { findType: copyTypeFinder(this.types, workspace) });
      const title = copy.title;
      const done = await this.importArchive(copy.archive, {
        label: copy.label,
        copyOf: copy.copyOf,
        workspace,
        where: (read) => where(title || read.top),
        adopt: (root) => this.adoptFolder(root, title || undefined),
        asked: this.askedBy(req, name),
      });
      return sendJson(res, 201, { ...this.artifactView(done.record), files: copy.files, bytes: copy.bytes, copied_from: copy.copiedFrom, ...(copy.notes.length ? { notes: copy.notes } : {}) });
    }
    if (!bytes || !bytes.byteLength) {
      throw new OpenArtifactsError('invalid_argument', "Send the zip (an artifact's archive or a Motion film's source ZIP: its bytes, or { name, data } in base64), or { url } with the copy link of an artifact shared to the web or the link of a design canvas, a slide deck, a design system or a page shared on claude.ai.");
    }
    const done = await this.importArchive(bytes, { label, workspace, where: (read) => where(read.top), adopt: (root) => this.adoptFolder(root), asked: this.askedBy(req, name) });
    return sendJson(res, 201, { ...this.artifactView(done.record), files: done.files, bytes: done.bytes, ...(done.notes.length ? { notes: done.notes } : {}) });
  }

  /**
   * Adds an artifact archive as a new artifact (`artifacts.import`, and a copy of an artifact shared to the web): reads
   * and checks it, unpacks it into the folder `where` names (which must not exist yet), adds that folder with `adopt`,
   * and logs it. A Motion film's source ZIP is made into the archive of a `motion` artifact first (`motion-source.ts`),
   * `notes` saying what of it was left out. `copyOf`: the share page it is a copy of. A failure leaves nothing behind.
   */
  async importArchive(
    zip: Uint8Array,
    o: { label: string; copyOf?: string; workspace: string | null; where: (read: ReadArchive) => string; adopt: (root: string) => Promise<ArtifactRecord | null>; asked: string },
  ): Promise<{ record: ArtifactRecord; files: number; bytes: number; notes: string[] }> {
    const film = await motionSourceArchive(zip, o.label);
    const bytes = film?.archive ?? zip;
    const read = await readArtifactArchive(bytes, o.label, { registry: this.types, workspace: o.workspace });
    const unpacked = await unpackArtifactArchive(bytes, read, o.where(read));
    let record: ArtifactRecord | null = null;
    try {
      record = await o.adopt(unpacked.root);
    } finally {
      if (!record) rmSync(unpacked.root, { recursive: true, force: true });
    }
    if (!record) throw new OpenArtifactsError('bad_archive', `${o.label} could not be added as an artifact.`);
    // Adding the folder wrote its marker anew: what the archive's said of where it came from goes back in.
    this.keepMarkerOrigin(record, read.marker.raw);
    const type = `${read.type.id}${read.marker.typeUid ? `, uid ${read.marker.typeUid}` : ''}`;
    this.log(`audit: imported ${o.label}${o.copyOf ? ` (a copy of ${o.copyOf})` : ''}${film ? " (a Motion film's source ZIP)" : ''} as ${record.id} (${type}) at ${record.root}, asked by ${o.asked}`);
    return { record, files: unpacked.files, bytes: unpacked.bytes, notes: film?.notes ?? [] };
  }

  /**
   * Puts back into an imported artifact's `.artifact.json` the fields of the archive's marker that say where it came
   * from and that adding its folder does not write (`keptOrigin`: a page's `flattenedFrom`, a `template`), read as
   * someone else's data (`readWebShareOrigin`). Quiet: a marker that cannot be read or written stays as it is.
   */
  private keepMarkerOrigin(record: ArtifactRecord, raw: Record<string, unknown>): void {
    try {
      const said = readWebShareOrigin(JSON.stringify(raw));
      if (!said) return;
      const file = join(this.store.authorizedRoot(record), '.artifact.json');
      const next = keptOrigin(said as unknown as Record<string, unknown>, JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>);
      if (next) writeFileSync(file, `${JSON.stringify(next, null, 2)}\n`);
    } catch (error) {
      this.log(`import: ${record.id}: its marker keeps only what adding it wrote (${(error as Error)?.message ?? error})`);
    }
  }

  /**
   * Resolves the artifact's page: `page` is what the Shell frames, an
   * absolute address on the page's own origin.
   */
  async openPage(record: ArtifactRecord, context: { lang?: string | undefined; shell?: string } = {}): Promise<Omit<OpenPage, 'lastUsed'>> {
    record = { ...record, root: this.store.authorizedRoot(record) };
    const type = this.typeOf(record);
    if (!type) throw new OpenArtifactsError('type_missing', `The type ${record.type} is not installed.`);
    // It stays in the library, its files as they are: only its page does not open here.
    if (type.blocked) throw new OpenArtifactsError('unsupported', type.blocked.reason);
    const mismatch = typeMismatch(record, type);
    if (mismatch) throw mismatch;
    // A template has no page: an artifact made with it is an artifact of its base. A record that names one (a marker
    // written by hand) does not open.
    if (isTemplateType(type)) {
      throw new OpenArtifactsError('type_not_runnable', `${type.id} is a template: it has no page, and its artifacts are ${type.base.join(' or ')} artifacts.`, {
        fix: `Make the artifact with it (Artifact publish with type_url open-artifacts://type/${type.id}), or set its type to ${type.base[0] ?? 'its base'}.`,
      });
    }
    if (!type.runnable || !type.entry) throw new OpenArtifactsError('type_not_runnable', type.problems.join(' ') || `${type.id} cannot open.`);
    const kind = type.entry.kind;
    let out: Omit<OpenPage, 'lastUsed'>;
    if (kind === 'static') {
      const page = `${this.frameOrigin(record.id)}/`;
      out = { kind, page, page_url: page };
      this.watchFolder(record);
    } else {
      const remoteBrowser = !!context.shell && context.shell === this.ownerAccess.origin;
      const frame = type.runtime === 'frame';
      const ownerOrigins = remoteBrowser && kind === 'server' ? {
        editor: new URL(await this.ownerAccess.address(localTypeOrigin(type.id, String(this.port)), frame)).origin,
        ...(frame ? { content: new URL(await this.ownerAccess.address(this.frameOrigin(record.id))).origin } : {}),
      } : undefined;
      const got = await this.servers.open(type, record, { ...(context.lang ? { lang: context.lang } : {}), shell: context.shell ?? this.origin, ownerOrigins });
      if (remoteBrowser && kind === 'server' && !this.servers.answersByName(type.id)) {
        throw new OpenArtifactsError('unsupported', 'This editor needs a local browser. Its server does not support named addresses.');
      }
      // By name on the daemon's port when the server answers so: one forwarded port reaches every type's pages.
      const named = (address: string): string => (this.editorsByName || remoteBrowser ? this.servers.addressByName(type.id, address, String(this.port)) : address);
      out = { kind, page: named(got.url), page_url: named(got.page_url) };
      if (remoteBrowser) {
        for (const address of [out.page, out.page_url]) {
          const at = new URL(address);
          const expected = kind === 'server' ? localTypeOrigin(type.id, String(this.port)) : null;
          if (expected ? at.origin !== expected : at.protocol !== 'https:' || at.hostname === new URL(context.shell!).hostname) {
            throw new OpenArtifactsError('unsupported', 'This editor needs a local browser. Its page does not have a separate HTTPS origin.');
          }
        }
      }
    }
    this.pages.set(record.id, { ...out, lastUsed: Date.now() });
    this.replicaTriggers.pageAt(record.id, out.page);
    return out;
  }

  /**
   * Closes the artifact in its type server, waiting for it, then opens it again: what a sync pulled into a folder its
   * server keeps in memory (a published doc's or Sheet's `doc/`, `sheet/`) is read anew. Its open pages reconnect.
   */
  async reopenPage(record: ArtifactRecord): Promise<void> {
    const type = this.typeOf(record);
    if (type?.entry?.kind === 'server' && type.entry.open && this.servers.isReady(type.id)) {
      await this.servers.call(type, 'POST', TYPE_SERVER_ROUTES.close, { id: record.id }).catch(() => undefined);
    }
    await this.openPage(record);
  }

  /** The artifact left the list: its type server may let it go. */
  private closePage(record: ArtifactRecord): void {
    this.pages.delete(record.id);
    this.unwatch(record.id);
    const type = this.typeOf(record);
    if (type?.entry?.kind === 'server' && type.entry.open && this.servers.isReady(type.id)) {
      this.servers.call(type, 'POST', TYPE_SERVER_ROUTES.close, { id: record.id }).catch(() => undefined);
    }
  }

  /** A static entry's artifact folder: what changed goes out as `artifacts/changed` with the paths. */
  private watchFolder(record: ArtifactRecord): void {
    if (this.watchers.has(record.id)) return;
    const changed = new Set<string>();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const watcher = watch(record.root, { recursive: true, persistent: false }, (_event, name) => {
        const rel = String(name ?? '').split(sep).join('/');
        // `_agent/` is this computer's agent channel (snapshots, images sent from the Ask pane): not the page's files, so
        // writing there neither reloads the page nor reads the record again.
        if (!rel || rel.split('/').some((part) => part.startsWith('.')) || rel === '_agent' || rel.startsWith('_agent/')) return;
        changed.add(rel);
        clearTimeout(timer);
        timer = setTimeout(() => {
          const paths = [...changed];
          changed.clear();
          this.contentStamps.delete(record.root);
          this.broadcast({ type: 'artifacts/changed', id: record.id, paths });
        }, 150);
      });
      watcher.on('error', () => this.unwatch(record.id));
      this.watchers.set(record.id, { watcher, stop: () => clearTimeout(timer) });
    } catch {
      /* a folder that is not there (yet) */
    }
  }

  private unwatch(id: string): void {
    const have = this.watchers.get(id);
    if (!have) return;
    this.watchers.delete(id);
    have.stop();
    have.watcher.close();
  }

  /** A static entry: the type folder at `/`, the artifact folder at `/_root/`, read only. */
  private staticEntry(req: IncomingMessage, res: ServerResponse, id: string, url: URL): void {
    req.resume();
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { Allow: 'GET, HEAD' }).end();
      return;
    }
    const record = this.store.get(id);
    const type = record ? this.typeOf(record) : null;
    if (!record || type?.entry?.kind !== 'static') return this.notFound(req, res);
    // Made with another type of the same id (typeUid): not served by this one's page.
    if (typeMismatch(record, type)) return this.notFound(req, res);
    // The Shell's frame address visited as a page of its own (copied, opened from history): the Shell shows it. The
    // bare address (`page_url`, "Open in new tab") stays the page without the Shell.
    const shell = url.searchParams.get(SHELL_PARAMS.shell) ?? url.searchParams.get(LEGACY_SHELL_PARAMS.shell);
    if (req.method === 'GET' && req.headers['sec-fetch-dest'] === 'document' && shell !== null) {
      // The Shell that framed it, when that is this computer's (another port behind a forward); never anywhere else.
      const back = /^http:\/\/[^/?#]+$/.test(shell) && loopbackHostPort(shell.slice('http://'.length)) !== null ? shell : this.origin;
      res.writeHead(302, { Location: (this.ownerRequests.has(req) ? this.ownerAccess.origin! : back) + shellPath(id), 'Cache-Control': 'no-store' }).end();
      return;
    }
    const page = this.pages.get(id);
    if (page) page.lastUsed = Date.now();
    this.replicaTriggers.seen(id, PAGE_IDLE_MS);
    let rel: string;
    try {
      rel = decodeURIComponent(url.pathname);
    } catch {
      return this.notFound(req, res);
    }
    if (rel.includes('\0')) return this.notFound(req, res);
    let base = type.dir;
    if (rel === '/_root' || rel.startsWith('/_root/')) {
      // In a workspace-confined daemon, the folder as it is now inside its workspace (a replaced one is nobody's page).
      try {
        base = this.store.authorizedRoot(record);
      } catch {
        return this.notFound(req, res);
      }
      rel = rel.slice('/_root'.length);
    } else if (rel === '/' || rel === '') rel = `/${type.entry.file}`;
    const parts = rel.split('/').filter(Boolean);
    // Dot files (.artifact.json, .git, a server's state) are nobody's page.
    if (parts.some((part) => part.startsWith('.'))) return this.notFound(req, res);
    let file: string;
    try {
      file = parts.length ? inside(resolve(base), parts.join('/')) : resolve(base);
    } catch {
      return this.notFound(req, res);
    }
    // A link in the type's folder or the artifact's to a file outside it is nobody's page either.
    if (existsSync(file) && !realInside(base, file)) return this.notFound(req, res);
    // A restricted type's page (installed, or a project not trusted yet) reaches its own origin and the origins its
    // manifest lists, nothing else.
    if (!type.trusted) res.setHeader('Content-Security-Policy', installedTypeCsp(type.network));
    this.sendFile(req, res, file, 'no-cache');
  }

  /**
   * `artifact.archive`: the artifact's folder as a zip, passed on from its
   * type server's `/__open-artifacts/archive` as it streams (`HEAD`: the
   * headers, or 413 for a folder too large to zip). A static type's folder is
   * zipped here. A type without a server, or whose server has no such route,
   * answers `unsupported`.
   */
  private async sendArchive(req: IncomingMessage, res: ServerResponse, record: ArtifactRecord): Promise<void> {
    // A static type has no server: the daemon zips the folder itself, with the same rules.
    if (this.typeOf(record)?.entry?.kind === 'static') {
      res.setHeader('X-Content-Type-Options', 'nosniff');
      return sendFolderArchive(req, res, this.store.authorizedRoot(record));
    }
    const head = req.method === 'HEAD';
    const answer = await this.archiveAnswer(record, head ? 'HEAD' : 'GET');
    const headers: Record<string, string> = { 'Content-Type': 'application/zip', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' };
    const disposition = answer.headers.get('content-disposition');
    if (disposition) headers['Content-Disposition'] = disposition;
    const summary = answer.headers.get('x-open-artifacts-zip');
    if (record.type === 'design-system' && summary && /^\d{1,5},\d{1,10},\d{1,10}$/.test(summary)) headers['X-Open-Artifacts-Zip'] = summary;
    if (head || !answer.body) {
      void answer.body?.cancel();
      res.writeHead(200, headers).end();
      return;
    }
    res.writeHead(200, headers);
    const body = Readable.fromWeb(answer.body as Parameters<typeof Readable.fromWeb>[0]);
    res.on('close', () => {
      if (!res.writableFinished) body.destroy();
    });
    body.on('error', () => res.destroy());
    body.pipe(res);
  }

  /** The type server's answer to `/__open-artifacts/archive` for the artifact, refused answers thrown. */
  private async archiveAnswer(record: ArtifactRecord, method: 'GET' | 'HEAD', timeoutMs?: number): Promise<Response> {
    const type = this.typeOf(record);
    const entry = type?.entry;
    const unsupported = (): OpenArtifactsError => new OpenArtifactsError('unsupported', `${type?.title ?? record.type} folders cannot be zipped here.`);
    if (!type || !entry || entry.kind === 'static') throw unsupported();
    await this.openPage(record);
    const answer = await this.servers.fetchRaw(type, method, TYPE_SERVER_ROUTES.archive, { id: record.id }, timeoutMs);
    if (!answer.ok) {
      // A remote type's error body is read up to a cap (remote-archive.ts); a local one's as before.
      const body = typeLocation(type).remote ? await remoteErrorBody(type, answer) : ((await answer.json().catch(() => null)) as { code?: unknown; message?: unknown } | null);
      if (answer.status === 404 || answer.status === 405) throw unsupported();
      const code = typeof body?.code === 'string' ? body.code : answer.status === 413 ? 'too_large' : 'server_failed';
      throw new OpenArtifactsError(code, typeof body?.message === 'string' ? body.message : `${type.id}: the zip answered ${answer.status}.`, { status: answer.status });
    }
    return answer;
  }

  /** The artifact's folder as a zip, made by its type server with the export's rules (what Link publishes). */
  private async archiveBytes(record: ArtifactRecord): Promise<Uint8Array> {
    if (this.typeOf(record)?.entry?.kind === 'static') return zipBytes(await archiveEntries(this.store.authorizedRoot(record)));
    const answer = await this.archiveAnswer(record, 'GET', 300_000);
    const type = this.typeOf(record);
    // Held in memory whole: capped for a type on another computer (remote-archive.ts).
    if (type && typeLocation(type).remote) return remoteArchiveBytes(type, answer);
    return new Uint8Array(await answer.arrayBuffer());
  }

  /** The artifact's LAN sharing, through its type server's `/__open-artifacts/share`. */
  private async shareOf(record: ArtifactRecord): Promise<ShareAccess> {
    const type = this.typeOf(record);
    const entry = type?.entry;
    if (type && entry && entry.kind !== 'static' && entry.share) {
      // The server knows the artifact once it opened it (again, if it restarted since).
      await this.openPage(record);
      return {
        view: () => this.servers.call<ShareView>(type, 'GET', TYPE_SERVER_ROUTES.share, undefined, { id: record.id }),
        update: (change) => {
          const request: ShareRequest = { id: record.id, ...change };
          return this.servers.call<ShareView>(type, 'POST', TYPE_SERVER_ROUTES.share, request);
        },
      };
    }
    throw new OpenArtifactsError('unsupported', `${type?.title ?? record.type} pages cannot be shared on the network.`);
  }

  // ---- Type API: what the type servers this daemon started call back ------------------------------------------------

  /** The Type API token of a type (`OPEN_ARTIFACTS_TYPE_TOKEN`). */
  typeToken(typeId: string): string {
    let token = this.typeTokens.get(typeId);
    if (!token) {
      token = `oat_${randomBytes(24).toString('base64url')}`;
      this.typeTokens.set(typeId, token);
      this.tokenTypes.set(token, typeId);
    }
    return token;
  }

  private presenceOf(record: ArtifactRecord): TypeApiPresence {
    const live = this.harnesses.statusOf(record.owner);
    const info = this.harnesses.infos.get(record.owner);
    return {
      presence: live.live ? 'online' : record.owner ? 'offline' : 'none',
      canSend: true,
      canSendSession: !!record.owner,
      busy: this.harnesses.workingOn(record.owner, record.id),
      agentName: this.agentNameOf(record),
      wakesIdle: this.wakesOwner(record.owner),
      waiting: this.requests.waitingCount(record.id),
      requests: this.requests.of(record.id, { summary: true }),
      // Where what the person sends goes, when anything is known of it beyond its app: the type server passes it on to
      // the owner's own pages only.
      ...(record.owner && (info.title || info.model || info.effort) ? { session: { app: live.harnessTitle ?? record.owner.harness, ...info } } : {}),
    };
  }

  /**
   * Whether what a person sends now starts a turn in the `owner` session, or reaches the one it runs; when not, the page
   * says to send it a message there. Where only something the session runs itself can start one
   * ({@link HarnessHub.idleWake}), it does while its background hook, its monitor or its channel bridge listens.
   */
  private wakesOwner(owner: SessionRef | null | undefined): boolean {
    const by = this.harnesses.idleWake(owner?.harness);
    if (!owner || by !== 'session') return by !== 'none';
    const key = sessionKeyOf(owner);
    // A turn that runs takes the messages as it ends, or with the agent's next call.
    if (this.harnesses.statusOf(owner).status === 'running' || (key && this.harnesses.attached(key))) return true;
    return this.idleWaits.listening(key) || this.monitored(owner) || this.mcpEvents.open(key ?? '') > 0 || this.wakesSession(owner);
  }

  /** Whether a monitor or a channel bridge of this very session reads the events now (`watchWakes` in the CLI). */
  private monitored(owner: SessionRef): boolean {
    if (!owner.session) return false;
    for (const monitor of this.monitors.values()) {
      if (monitor.harness !== owner.harness) continue;
      // One that could not name its session: looked up now, as the monitor itself does when a message comes.
      const session = monitor.session ?? bridgeSession(this.harnesses, monitor.pids, monitor.harness, monitor.workspace)?.session;
      if (session === owner.session) return true;
    }
    return false;
  }

  /** A session began or stopped to listen for its messages: the open pages of its artifacts and their Shell say so, a site's too. */
  private listeningChanged(): void {
    // Closing ends the monitors' streams after the type servers' own.
    if (this.closed) return;
    const event: LibraryEvent = { type: 'harness/changed' };
    for (const res of this.eventClients) res.write(`data: ${JSON.stringify(event)}\n\n`);
    if (this.typeEventClients.size) this.typeEvent(event);
    this.link?.agentsChanged();
  }

  private typeEvent(event: LibraryEvent): void {
    for (const client of this.typeEventClients) {
      const send = (e: TypeApiEvent): void => void client.res.write(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`);
      if (event.type === 'artifacts/changed' && client.ids.has(event.id)) {
        const record = this.store.get(event.id);
        send(record ? { type: 'artifact', id: event.id, title: record.title } : { type: 'artifact', id: event.id, removed: true });
      } else if (event.type === 'harness/changed' || event.type === 'wake/state' || event.type === 'request/state') {
        for (const id of client.ids) {
          if (event.type !== 'harness/changed' && event.artifactId !== id) continue;
          const record = this.store.get(id);
          if (record) send({ type: 'presence', id, ...this.presenceOf(record) });
        }
      }
    }
  }

  private async typeApi(req: IncomingMessage, res: ServerResponse, name: string, url: URL): Promise<void> {
    const auth = String(req.headers.authorization ?? '');
    const typeId = auth.startsWith('Bearer ') ? this.tokenTypes.get(auth.slice(7)) : undefined;
    if (!typeId || !isLoopback(req.socket.remoteAddress)) {
      req.resume();
      return sendJson(res, 401, { code: 'not_granted', message: 'The Type API takes the OPEN_ARTIFACTS_TYPE_TOKEN of a server this daemon started.' });
    }
    const get = req.method === 'GET';
    const theirs = (raw: unknown): ArtifactRecord => {
      const id = artifactIdOf(String(raw ?? ''));
      const record = id ? this.store.get(id) : null;
      // Another type's artifact is as good as none.
      if (!record || record.type !== typeId) throw new OpenArtifactsError('not_found', `No artifact ${String(raw)} of type ${typeId}.`);
      return record;
    };
    if (name.startsWith('mcp.')) {
      // Connectors (page-mcp.ts): a type's own editor, and pages' calls (`mcp.page.call` answers as a stream).
      const body = get ? {} : await readJsonBody<Record<string, unknown>>(req);
      if (get) req.resume();
      return routePageMcp(this.pageMcp, name, { get, body, query: url.searchParams, res, artifact: (raw) => this.mcpArtifact(theirs(raw)), send: (status, out) => sendJson(res, status, out) });
    }
    if (name === TYPE_API_ROUTES.sample) {
      // The one streamed Type API answer: once the body reads and names one of the type's artifacts, every outcome is a
      // line of the stream (models/service.ts), not an HTTP status. Its body may carry images, so it may be larger.
      if (get) throw new OpenArtifactsError('invalid_argument', `type.${name} is a POST.`, { status: 405 });
      const request = await readJsonBody<TypeApiSampleRequest>(req, SAMPLE_BODY_LIMIT);
      const record = theirs(request.id);
      return this.models.stream(this.sampleArtifact(record), request, res);
    }
    if (name === TYPE_API_ROUTES.media) {
      // Streamed as `sample` is: once the body names one of the type's artifacts, every outcome is a line.
      if (get) throw new OpenArtifactsError('invalid_argument', `type.${name} is a POST.`, { status: 405 });
      const request = await readJsonBody<TypeApiMediaRequest>(req, 256 * 1024);
      return this.mediaStream(theirs(request.id), request, res);
    }
    const body = get ? {} : await readJsonBody(req);
    if (get) req.resume();
    switch (name) {
      case TYPE_API_ROUTES.mediaLimits: {
        const record = theirs(url.searchParams.get('id'));
        return sendJson(res, 200, await this.media.offers(record.id, { waitMs: 10_000, install: false }));
      }
      case TYPE_API_ROUTES.mediaProvenance: {
        const record = theirs(url.searchParams.get('id'));
        const ref = String(url.searchParams.get('ref') ?? '').slice(0, 300);
        return sendJson(res, 200, { provenance: ref ? provenanceOf(record.root, ref) : null });
      }
      case TYPE_API_ROUTES.artifact: {
        const record = theirs(url.searchParams.get('id'));
        const answer: TypeApiArtifact = {
          id: record.id,
          url: artifactUrl(record.id),
          root: record.root,
          title: record.title,
          owner: record.owner ? { label: `${record.owner.harness}${record.owner.session ? ` · ${record.owner.session}` : ''}`, harness: record.owner.harness } : null,
          agentName: this.agentNameOf(record),
          view_url: this.viewUrl(record.id),
          // The type server serves a read-only artifact's pages as a viewer's (release-guard.ts).
          ...releaseView(record, this.typeOf(record)?.version ?? null),
          // A page made with a template the person did not write: frame-host runs it restricted (templates.ts).
          ...(record.restricted ? { restricted: { network: record.restricted.network, capabilities: record.restricted.capabilities } } : {}),
        };
        return sendJson(res, 200, answer);
      }
      case TYPE_API_ROUTES.artifactInfo: {
        const request = body as Partial<TypeApiArtifactInfoRequest>;
        theirs(request.id);
        const links = Array.isArray(request.links) ? request.links.filter((link): link is string => typeof link === 'string' && link.length <= 4096).slice(0, ARTIFACT_INFO_MAX_LINKS) : [];
        const answer: TypeApiArtifactInfo = { artifacts: links.length ? linkedArtifacts(links, this.store.list()) : {} };
        return sendJson(res, 200, answer);
      }
      case TYPE_API_ROUTES.artifactSearch: {
        const request = body as Partial<TypeApiArtifactSearchRequest>;
        const asker = theirs(request.id);
        if (this.typeOf(asker)?.scope !== 'builtin' || !mayFindArtifacts(asker.type)) {
          throw new OpenArtifactsError('not_granted', 'Only the built-in editors look up the artifacts on this computer.', { status: 403 });
        }
        return sendJson(res, 200, findArtifacts(this.store.list(), String(request.query ?? ''), { except: asker.id, cursor: request.cursor }));
      }
      case TYPE_API_ROUTES.artifactPicture: {
        const asker = theirs((body as Partial<TypeApiArtifactPictureRequest>).id);
        if (this.typeOf(asker)?.scope !== 'builtin' || !mayFindArtifacts(asker.type)) {
          throw new OpenArtifactsError('not_granted', 'Only the built-in editors take pictures of the artifacts on this computer.', { status: 403 });
        }
        const gone = new AbortController();
        res.on('close', () => gone.abort());
        const image = await this.linkedPicture(asker, body as Partial<TypeApiArtifactPictureRequest>, gone.signal);
        res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'no-store', 'Content-Length': image.length }).end(image);
        return;
      }
      case TYPE_API_ROUTES.systemSource: {
        const request = body as Partial<TypeApiSystemSourceRequest>;
        const asker = theirs(request.id);
        const record = systemSourceOf(this.store, asker.root, typeof request.source === 'string' ? request.source : '');
        const answer: TypeApiSystemSource = record
          ? { found: true, url: artifactUrl(record.id), title: record.title, root: record.root, view_url: this.viewUrl(record.id), ...(this.siteOf(asker) ? { published: true } : {}) }
          : { found: false };
        return sendJson(res, 200, answer);
      }
      case TYPE_API_ROUTES.wake: {
        const request = body as Partial<TypeApiWakeRequest>;
        const record = theirs(request.id);
        const threads = Array.isArray(request.threads) ? request.threads.filter((t): t is WakeThread => !!t && typeof t === 'object' && !!t.id) : [];
        const requests = Array.isArray(request.requests) ? request.requests.filter((r) => !!r && typeof r === 'object' && typeof r.text === 'string') : [];
        if (!threads.length && !requests.length) throw new OpenArtifactsError('invalid_argument', 'wake needs threads or requests.');
        // Every request has an id from here on: its page follows it by that id (`presence.requests`).
        const named = requests.map((r) => ({ ...r, id: typeof r.id === 'string' && r.id ? r.id.slice(0, 128) : `req_${randomBytes(6).toString('hex')}` }) as WakeRequestItem);
        const waits: Array<WakeResult | Promise<WakeResult>> = [
          ...threads.map((thread) => this.wake.queue(record.id, { thread })),
          ...named.map((r) => (request.stage === true ? this.wake.stage(record.id, r) : this.queuePageWake(record.id, { request: r }))),
        ];
        const result = (await Promise.all(waits)).at(-1)!;
        const status: WakeStatus =
          result.via === 'live' ? (result.status === 'resumed' ? 'resumed' : result.status === 'failed' ? 'failed' : 'delivered') : result.via === 'wait' || result.via === 'events' ? 'delivered' : result.via === 'inbox' ? 'inbox' : 'failed';
        // Drafted stays `delivered` for pages older than the field; `drafted` lets a newer one say so.
        const answer: TypeApiWakeResult = {
          status,
          via: result.via,
          ...(result.via === 'live' && result.status === 'drafted' ? { drafted: true as const } : {}),
          ...(named.length ? { ids: named.map((r) => r.id) } : {}),
        };
        return sendJson(res, 200, answer);
      }
      case TYPE_API_ROUTES.presence: {
        const record = theirs(url.searchParams.get('id'));
        this.replicaTriggers.seen(record.id);
        return sendJson(res, 200, this.presenceOf(record));
      }
      case TYPE_API_ROUTES.quiet: {
        // The agent's work on the artifact stopped. A session whose turns the daemon hears end (its adapter is
        // attached, or its harness runs a hook when the agent stops) is settled by that, not by this.
        this.requests.quiet(theirs(body.id).id, (key) => this.harnesses.attached(key) || this.stopHooks.has(key));
        return sendJson(res, 200, { ok: true });
      }
      case TYPE_API_ROUTES.events: {
        const ids = new Set(
          String(url.searchParams.get('ids') ?? '')
            .split(',')
            .filter(Boolean)
            .map((raw) => theirs(raw).id),
        );
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
        res.write(': open-artifacts\n\n');
        const client: TypeEventClient = { res, typeId, ids };
        this.typeEventClients.add(client);
        for (const id of ids) {
          const record = this.store.get(id);
          if (record) res.write(`event: presence\ndata: ${JSON.stringify({ type: 'presence', id, ...this.presenceOf(record) })}\n\n`);
        }
        // The response's close: the request's fires once its (empty) body is read.
        res.on('close', () => this.typeEventClients.delete(client));
        return;
      }
      case TYPE_API_ROUTES.touch: {
        const record = theirs(body.id);
        const title = typeof body.title === 'string' ? body.title.trim().slice(0, 200) : '';
        this.contentStamps.delete(record.root);
        const author = String(body.author ?? '');
        const patch = this.titles.reported(record, title, author);
        const paths = Array.isArray(body.paths) ? body.paths.filter((x): x is string => typeof x === 'string').slice(0, 200) : [];
        // Page writes while the agent's write action runs are the agent's doing, not the person's.
        if (author && author !== 'agent' && !this.isAgentActing(record.id)) {
          const at = new Date().toISOString();
          patch.lastUserEditAt = at;
          if (paths.length) patch.userEdits = userEditsAfter(record, paths, at);
          this.replicas.edited(record.id, paths);
        }
        if (Object.keys(patch).length) this.store.update(record.id, patch);
        this.broadcast({ type: 'artifacts/changed', id: record.id, author, paths });
        return sendJson(res, 200, { ok: true });
      }
      case TYPE_API_ROUTES.context: {
        // The owner's view context changed: adapters hear of it (throttled), and read it with view.context.
        const record = theirs(body.id);
        this.harnesses.contexts.noted(record.id, typeof body.at === 'string' ? body.at : new Date().toISOString());
        return sendJson(res, 200, { ok: true });
      }
      case TYPE_API_ROUTES.task: {
        // Long actions report here: progress is logged; the end goes to the agent that started the action.
        const report = body as Partial<TypeApiTask>;
        const task = typeof report.task === 'string' ? report.task.slice(0, 200) : '';
        if (!task) throw new OpenArtifactsError('invalid_argument', 'task needs the task id.');
        const error = report.error === undefined || report.error === null ? '' : typeof report.error === 'string' ? report.error : JSON.stringify(report.error);
        this.log(`type ${typeId} task ${task}: ${report.done ? 'done' : 'progress'}${error ? ` (error ${error.slice(0, 200)})` : ''}`);
        if (report.done) this.taskEnded(typeId, { ...report, task } as TypeApiTask);
        return sendJson(res, 200, { ok: true });
      }
      case TYPE_API_ROUTES.sampleTool: {
        if (get) throw new OpenArtifactsError('invalid_argument', `type.${name} is a POST.`, { status: 405 });
        const request = body as Partial<TypeApiSampleToolRequest>;
        return sendJson(res, 200, this.models.tool(theirs(request.id).id, request));
      }
      case TYPE_API_ROUTES.sampleLimits: {
        const record = theirs(url.searchParams.get('id'));
        return sendJson(res, 200, await this.models.limits(this.sampleArtifact(record), url.searchParams.get('images') === '1'));
      }
      case TYPE_API_ROUTES.sampleState: {
        // Read only: whether a call would go ahead without a consent dialog. A decline for one view is not counted here.
        const artifact = this.sampleArtifact(theirs(url.searchParams.get('id')));
        return sendJson(res, 200, { state: this.models.grants.lookup(artifact.id, artifact.typeId, artifact.imagesDeclared === true).state });
      }
      default:
        throw new OpenArtifactsError('not_found', `No Type API call ${name}.`);
    }
  }

  /**
   * `type.media`: a page's or an editor's media call, answered as NDJSON {@link MediaStreamEvent} lines until `done` or
   * `error`. It waits for the call however long it takes (no task): the first call of a kind asks the person
   * (`MediaConsent`), progress goes out as it comes, the files go in as the artifact's uploads, each with its
   * provenance. The request names the artifact's uploads only, never a path; closing the request cancels the call.
   */
  private async mediaStream(record: ArtifactRecord, request: Partial<TypeApiMediaRequest>, res: ServerResponse): Promise<void> {
    res.writeHead(200, { 'Content-Type': 'application/x-ndjson', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
    const cancel = new AbortController();
    res.on('close', () => {
      if (!res.writableFinished) cancel.abort();
    });
    const line = (event: MediaStreamEvent): void => {
      if (!res.writableEnded && !res.destroyed) res.write(`${JSON.stringify(event)}\n`);
    };
    const end = (event: MediaStreamEvent): void => {
      line(event);
      if (!res.writableEnded) res.end();
    };
    const failed = (error: unknown): void => {
      const failure =
        error instanceof MediaFailure
          ? error
          : new MediaFailure(isMediaErrorCode((error as { code?: unknown })?.code) ? ((error as { code: MediaFailure['code'] }).code) : 'upstream_error', String((error as Error)?.message ?? error));
      end({ t: 'error', code: failure.code, message: failure.message, ...(failure.fix ? { fix: failure.fix } : {}) });
    };
    try {
      const runtime = request.runtime === 'editor' ? 'editor' : 'page';
      const problem = pageMediaRequestProblem(request.request);
      if (problem) return end({ t: 'error', code: 'invalid_request', message: problem });
      const type = this.types.get(record.type, record.owner?.workspace ?? undefined);
      if (!type) return end({ t: 'error', code: 'unsupported', message: `The type ${record.type} is not installed.` });
      if (typeLocation(type).remote) return end({ t: 'error', code: 'unsupported', message: `${type.title || type.id} runs on another computer: media made here cannot be stored in it.` });
      const files = await this.tools.mediaFiles(record, type, { paths: false });
      const { typeNotice } = this.sampleArtifact(record);
      const writes = request.request!.kind !== 'transcript';
      const result = await this.media.run(
        {
          artifactId: record.id,
          typeId: type.id,
          input: (ref) => (MEDIA_BLOB_REF.test(ref) ? files.input(ref) : Promise.reject(new MediaFailure('invalid_request', `${ref} is not an upload of this artifact.`))),
          store: files.store,
          signal: cancel.signal,
          by: runtime,
          onProgress: (progress) => line({ t: 'progress', ...progress }),
          authorize: (source) => this.mediaConsent.authorize({ artifactId: record.id, title: record.title, ...(typeNotice ? { typeNotice } : {}), stream: line }, source, cancel.signal),
          provenance: (ref, p) => recordProvenance(record.root, ref, p),
        },
        request.request,
      );
      if (writes) this.broadcast({ type: 'artifacts/changed', id: record.id, author: 'owner', paths: [] });
      end({ t: 'done', result });
    } catch (error) {
      if (cancel.signal.aborted && !res.writableEnded) return void res.end();
      failed(error);
    }
  }

  /** The person's media source or permission for one artifact and kind (`media.artifact`, the AI models panel). */
  private mediaArtifact(body: Partial<MediaArtifactRequest>): { said: string; media: unknown } {
    const id = typeof body.artifactId === 'string' ? body.artifactId : '';
    const record = this.store.require(id);
    const kind = body.kind;
    if (kind !== undefined && !isMediaKind(kind)) throw new OpenArtifactsError('invalid_argument', `kind: ${MEDIA_KINDS.join(', ')}.`);
    let said: string;
    if (body.forget === true) {
      const changed = this.mediaConsent.forget(record.id, kind);
      said = `took back the media permission of ${record.id}${kind ? ` for ${kind}` : ''}${changed ? '' : ' (there was none)'}`;
    } else if (body.source !== undefined) {
      if (!kind) throw new OpenArtifactsError('invalid_argument', 'kind: the kind whose source changes.');
      const source = body.source;
      if (source !== null) {
        if (typeof source !== 'string' || !source) throw new OpenArtifactsError('invalid_argument', 'source: a media source name, harness:<app>, or null for the default.');
        if (!this.media.makes(source, kind)) throw new OpenArtifactsError('invalid_argument', `source: ${source} does not make ${kind} here.`);
      }
      this.models.grants.setMedia(record.id, (m) => {
        if (source === null) {
          if (m.sources) delete m.sources[kind];
        } else m.sources = { ...m.sources, [kind]: source };
      });
      said = source === null ? `made ${record.id} use the default ${kind} source` : `made ${record.id} use the media source ${source} for ${kind}`;
    } else {
      throw new OpenArtifactsError('invalid_argument', 'source (with kind) or forget: true.');
    }
    return { said, media: this.models.grants.read().artifacts?.[record.id]?.media ?? {} };
  }

  /** An artifact as a page's connector call needs it. */
  private mcpArtifact(record: ArtifactRecord): McpArtifact {
    const { typeNotice } = this.sampleArtifact(record);
    return { id: record.id, title: record.title, ...(typeNotice ? { typeNotice } : {}), capabilities: record.capabilities ?? null, ownerHarness: record.owner?.harness ?? null };
  }

  /** An artifact as a `sample` call or the person's routes about it need it. */
  private sampleArtifact(record: ArtifactRecord): SampleArtifact {
    const type = this.typeOf(record);
    const declared = record.capabilities?.sample;
    const images = !!declared && typeof declared === 'object' && (declared as { images?: unknown }).images === true;
    let typeNotice: string | undefined;
    if (type && type.scope !== 'builtin' && !type.trusted) {
      typeNotice =
        type.scope === 'installed'
          ? `This page comes from the type ${type.title}, installed from a package: it is not one of Open Artifacts' own.`
          : `This page comes from the type ${type.title} of a project folder you have not trusted: it is not one of Open Artifacts' own.`;
    }
    const owner = record.owner?.harness ? { harness: record.owner.harness, session: record.owner.session ?? null, workspace: record.owner.workspace ?? null } : null;
    const openers = this.harnesses.embed.openersOf(record.id);
    return {
      id: record.id,
      typeId: record.type,
      title: record.title,
      imagesDeclared: images,
      ...(typeNotice ? { typeNotice } : {}),
      ...(owner ? { owner } : {}),
      ...(openers.length ? { openers } : {}),
    };
  }

  /**
   * Why a call to one of the person's model routes is refused, or null: a write (and `models.test`, which spends a
   * request with the key) comes only from the CLI (the token) or this daemon's own Shell and home page, never with
   * another `Origin`, and never from inside an agent's session (`X-Open-Artifacts-Agent`, the caller's word, as in
   * {@link typesRefusal}). The reads are anyone's on this computer, as every Library read, and answer no key.
   */
  private modelsRefusal(req: IncomingMessage, name: string): string | null {
    const from = this.originRefusal(req, name);
    if (from) return from;
    if (!req.headers['x-open-artifacts-agent']) return null;
    const S = SAMPLE_LIBRARY_ROUTES;
    if (name === S.grantsAnswer) return "Allowing a page to use a model is for the person to decide: they answer in the dialog of the artifact's page.";
    if (name === S.grantsRevoke) return "Taking back or refusing a page's use of a model is for the person to decide: they change it in the AI models panel of the artifact's page" + (oursOnly(", or in the home page's settings") ?? '') + '.';
    if (name === S.grantsDevices) return "Allowing a page to use the camera, microphone or another device is for the person to decide: they answer in the dialog of the artifact's page.";
    if (name === S.modelsTest) return `Testing a model source sends a request with its key. ${personStep('settings', 'test it', 'The person tests it in the model settings of the home page.')}`;
    if (name === S.modelsCatalog) return `Listing an app's models runs its command line. ${personStep('settings', 'do it', 'The person does it in the model settings of the home page.')}`;
    return personDecides('Adding, changing and removing model sources, and their limits, are', 'settings', 'do it in the model settings of the home page');
  }

  /** The person's model routes: `models.*`, `grants.*`, `usage.summary` (bodies in sample.ts). */
  private async modelsCall(req: IncomingMessage, res: ServerResponse, name: string, url: URL, get: boolean): Promise<void> {
    const S = SAMPLE_LIBRARY_ROUTES;
    const reads: string[] = [S.modelsList, S.modelsCatalog, S.grantsList, S.usageSummary];
    if (reads.includes(name)) {
      if (!get) throw new OpenArtifactsError('invalid_argument', `${name} is a read (GET).`, { status: 405 });
      if (name === S.modelsList) {
        await this.models.refreshHarnesses();
        return sendJson(res, 200, this.models.list());
      }
      if (name === S.modelsCatalog) {
        // It runs the app's command line (to list, never to write): only for the person's own pages, as a write.
        const refusal = this.modelsRefusal(req, name);
        if (refusal) return sendJson(res, 403, { code: 'not_granted', message: refusal });
        return sendJson(res, 200, await this.models.catalog(url.searchParams.get('provider'), url.searchParams.get('refresh') === '1'));
      }
      const raw = url.searchParams.get('id');
      const one = raw ? (artifactIdOf(raw) ?? raw) : undefined;
      if (name === S.grantsList) {
        const list = this.models.grantsList(raw ? this.sampleArtifact(this.store.require(raw)) : undefined);
        // The media questions open now go with the model ones: a Shell that knows only `sample` leaves them alone.
        return sendJson(res, 200, { ...list, pending: [...(list.pending ?? []), ...this.mediaConsent.pending(one)], mcpPending: this.pageMcp.pending(one) });
      }
      return sendJson(res, 200, { ...this.models.usageSummary(one), connectors: this.pageMcp.usage(one) });
    }
    if (get) throw new OpenArtifactsError('invalid_argument', `${name} is a write (POST).`, { status: 405 });
    const refusal = this.modelsRefusal(req, name);
    if (refusal) {
      req.resume();
      return sendJson(res, 403, { code: 'not_granted', message: refusal });
    }
    const body = await readJsonBody<Record<string, unknown>>(req);
    const by = (): string => this.askedBy(req, name);
    switch (name) {
      case S.modelsSet: {
        const said = this.models.set(body);
        this.log(`audit: ${said.join(', ')}, asked by ${by()}`);
        return sendJson(res, 200, this.models.list());
      }
      case S.modelsRemove: {
        const removed = this.models.remove(body);
        this.log(`audit: ${removed ? 'removed' : 'asked to remove (not there)'} the model source ${String(body.name)}, asked by ${by()}`);
        return sendJson(res, 200, this.models.list());
      }
      case S.modelsTest: {
        const label = typeof body.name === 'string' ? `the model source ${body.name}` : 'an unsaved model source';
        const result = await this.models.test(body);
        this.log(`audit: tested ${label} (${result.ok ? 'it answered' : `failed${result.status ? `, HTTP ${result.status}` : ''}`}), asked by ${by()}`);
        return sendJson(res, 200, result);
      }
      case S.grantsAnswer: {
        if (this.mediaConsent.owns(body.ask)) {
          const answered = this.mediaConsent.answer(body);
          this.log(`audit: ${answered.what}, asked by ${by()}`);
          return sendJson(res, 200, { ok: true, allowed: answered.allowed });
        }
        if (this.pageMcp.owns(body.ask)) {
          const answered = this.pageMcp.answer(body);
          this.log(`audit: ${answered.what}, asked by ${by()}`);
          return sendJson(res, 200, { ok: true, allowed: answered.allowed });
        }
        const answered = this.models.consent.answer(body);
        const scope = answered.allowed ? (typeof body.scope === 'string' ? body.scope : 'artifact') : null;
        const what = answered.allowed
          ? `allowed ${scope === 'all' ? 'every artifact' : scope === 'type' ? `every artifact of the type of ${answered.artifactId}` : answered.artifactId} to use the model source ${String(body.provider ?? '(the preselected one)')}`
          : `${body.dismissed === true ? 'closed the model question of' : 'did not allow'} ${answered.artifactId}`;
        this.log(`audit: ${what}, asked by ${by()}`);
        return sendJson(res, 200, { ok: true, allowed: answered.allowed });
      }
      case S.grantsRevoke: {
        if (body.server !== undefined) {
          const changed = this.pageMcp.revoke(body);
          this.log(`audit: took back the permission of ${String(body.artifactId)} for ${body.tool ? `the remembered tool ${String(body.tool)} of ` : ''}the connector ${String(body.server)}${changed ? '' : ' (there was none)'}, asked by ${by()}`);
          return sendJson(res, 200, { ok: true, changed });
        }
        // `provider`: the source is changed, to one that is configured (a key source) or a Harness's ref.
        if (body.provider !== undefined) {
          const ref = typeof body.provider === 'string' ? parseProviderRef(body.provider) : null;
          if (!ref || (ref.kind === 'provider' && !this.models.list().providers.some((p) => p.name === ref.name))) {
            throw new OpenArtifactsError('invalid_argument', `provider: no model source ${String(body.provider)}.`);
          }
        }
        const facts = typeof body.provider === 'string' ? this.models.harnessFacts(body.provider) : { artifactOnly: false };
        // A read-only command line reads files while it writes: it may be allowed for one artifact at a time only.
        if (facts.artifactOnly && (body.scope === 'type' || body.scope === 'all')) {
          throw new OpenArtifactsError('invalid_argument', `${String(body.provider)} can be allowed for one artifact only (scope: artifact).`);
        }
        const changed = this.models.grants.revoke(body, facts.who);
        // The person chose the source for this page themselves (its `permissions.request`, or the panel): never the
        // notice that it started using a model without asking. A permission taken back for one artifact (or a refusal
        // recorded) starts its questions afresh.
        if (typeof body.artifactId === 'string' && body.artifactId) {
          if (body.provider !== undefined) this.models.consent.noted(body.artifactId);
          else if (body.scope === 'artifact') this.models.consent.reset(body.artifactId);
        }
        const target = body.scope === 'all' ? 'every artifact' : body.scope === 'type' ? `the type ${String(body.typeId)}` : String(body.artifactId);
        const what = body.provider !== undefined
          ? `changed the model source of ${target} to ${String(body.provider)}`
          : body.deny === true ? `refused model use for ${target}` : `took back the model permission of ${target}${changed ? '' : ' (there was none)'}`;
        this.log(`audit: ${what}, asked by ${by()}`);
        return sendJson(res, 200, { ok: true, changed });
      }
      case S.grantsDevices: {
        const { artifactId, units, state } = body;
        if (typeof artifactId !== 'string' || !artifactId) throw new OpenArtifactsError('invalid_argument', 'artifactId: the artifact whose devices these are.');
        if (!Array.isArray(units) || !units.length || !units.every((unit): unit is DeviceConsentUnit => DEVICE_CONSENT_UNITS.includes(unit as DeviceConsentUnit))) {
          throw new OpenArtifactsError('invalid_argument', `units: some of ${DEVICE_CONSENT_UNITS.join(', ')}.`);
        }
        if (state !== 'granted' && state !== 'denied' && state !== null) throw new OpenArtifactsError('invalid_argument', 'state: granted, denied or null.');
        const record = this.store.require(artifactIdOf(artifactId) ?? artifactId);
        const devices = this.models.grants.setDevices(record.id, units, state);
        const what = state === 'granted' ? 'allowed' : state === 'denied' ? 'did not allow' : 'forgot the decision about';
        this.log(`audit: ${what} the ${units.join(', ')} of ${record.id}, asked by ${by()}`);
        return sendJson(res, 200, { ok: true, devices });
      }
      default:
        throw new OpenArtifactsError('not_found', `No call ${name}.`);
    }
  }

  /**
   * The person's media routes (`media.*`, media.ts). `media.list` is a read (no key in it); every other route writes
   * `models.json`, runs a source with its key or downloads the provider package: only from the command line or this
   * daemon's own pages, never from inside an agent's session, and each is an `audit:` line.
   */
  private async mediaCall(req: IncomingMessage, res: ServerResponse, name: string, get: boolean): Promise<void> {
    const M = MEDIA_LIBRARY_ROUTES;
    if (name === M.mediaList) {
      if (!get) throw new OpenArtifactsError('invalid_argument', `${name} is a read (GET).`, { status: 405 });
      return sendJson(res, 200, await this.media.list());
    }
    if (get) throw new OpenArtifactsError('invalid_argument', `${name} is a write (POST).`, { status: 405 });
    const from = this.originRefusal(req, name);
    const refusal =
      from ??
      (req.headers['x-open-artifacts-agent']
        ? name === M.mediaTest || name === M.mediaDescribe
          ? `Testing a media source runs it with its key. ${personStep('settings', 'test it', 'The person tests it in the model settings of the home page.')}`
          : name === M.mediaArtifact
            ? "Choosing an artifact's media source, and allowing or refusing its page's media calls, are for the person to decide: they do it in the AI models panel of the artifact's page."
            : personDecides("Adding, changing and removing media sources, their limits, and whether a kind always comes from their source rather than your app's own tool, are", 'settings', 'do it in the model settings of the home page (or with open-artifacts media in their own terminal)')
        : null);
    if (refusal) {
      req.resume();
      return sendJson(res, 403, { code: 'not_granted', message: refusal });
    }
    const body = name === M.mediaInstall ? {} : await readJsonBody<Record<string, unknown>>(req);
    const by = (): string => this.askedBy(req, name);
    switch (name) {
      case M.mediaSet: {
        const { list, said } = await this.media.set(body);
        this.log(`audit: ${said.join(', ')}, asked by ${by()}`);
        return sendJson(res, 200, list);
      }
      case M.mediaRemove: {
        const { list, said } = await this.media.remove(body);
        this.log(`audit: ${said.join(', ')}, asked by ${by()}`);
        return sendJson(res, 200, list);
      }
      case M.mediaTest: {
        const label = typeof body.name === 'string' ? `the media source ${body.name}` : 'an unsaved media source';
        const result = await this.media.test(body);
        this.log(`audit: tested ${label} for ${String(body.kind)} (${result.ok ? 'it answered' : 'failed'}), asked by ${by()}`);
        return sendJson(res, 200, result);
      }
      case M.mediaDescribe: {
        const result = await this.media.describeSource(body);
        this.log(`audit: asked ${typeof body.name === 'string' ? `the media source ${body.name}` : 'an unsaved media source'} what it can do, asked by ${by()}`);
        return sendJson(res, 200, result);
      }
      case M.mediaArtifact: {
        const { said, media } = this.mediaArtifact(body as Partial<MediaArtifactRequest>);
        this.log(`audit: ${said}, asked by ${by()}`);
        return sendJson(res, 200, { ok: true, media });
      }
      case M.mediaTools: {
        const result = await this.media.toolList(body);
        this.log(`audit: listed the connectors' tools for a media source${typeof body.server === 'string' ? ` (${body.server})` : ''}, asked by ${by()}`);
        return sendJson(res, 200, result);
      }
      case M.mediaInstall: {
        const result = await this.media.install();
        this.log(`audit: downloaded the media providers package (${result.package.version ?? '?'}), asked by ${by()}`);
        return sendJson(res, 200, result);
      }
      default:
        throw new OpenArtifactsError('not_found', `No call ${name}.`);
    }
  }

  // ---- sending to another service ---------------------------------------------------------------------------------

  /**
   * `send.*` (`SEND_LIBRARY_ROUTES`): the places artifacts are sent to, and the sends. Only from the command line or
   * this daemon's own pages. Setting a place up, testing it and signing in to it are refused to an agent's session at
   * every access level; a send is delegated as sharing is. `send.callback` is another site sending the person's browser
   * back: what lets it in is its one-time `state` ({@link SendService.callback}), on this computer's own address only.
   */
  private async sendCall(req: IncomingMessage, res: ServerResponse, name: string, url: URL, get: boolean): Promise<void> {
    const S = SEND_LIBRARY_ROUTES;
    if (name === S.sendCallback) return this.sendCallback(req, res, url);
    const refuse = (message: string): void => {
      req.resume();
      sendJson(res, 403, { code: 'not_granted', message });
    };
    const from = this.originRefusal(req, name);
    if (from) return refuse(from);
    const reads: string[] = [S.sendList, S.sendFacts, S.sendPicture, S.sendRun];
    if (reads.includes(name) !== get) throw new OpenArtifactsError('invalid_argument', `${name} is a ${get ? 'write (POST)' : 'read (GET)'}.`, { status: 405 });
    const setup: string[] = [S.sendSet, S.sendRemove, S.sendTest, S.sendSignIn, S.sendSignOut];
    if (setup.includes(name) && this.agentDenied(req, 'send-targets')) {
      return refuse(personDecides('Adding, changing, removing and testing send targets, and signing in to them, are', 'settings', 'do it in Settings → Send targets on the home page, or with open-artifacts send targets in their own terminal'));
    }
    if (!get && !setup.includes(name) && this.agentDenied(req, 'send')) {
      return refuse(personDecides('Sending an artifact to another service is', 'sharing', 'send it from the Export page of its Share panel, or with open-artifacts send in their own terminal'));
    }
    if (name === S.sendSignIn && this.ownerRequests.has(req)) {
      return refuse('Sign in on the computer Open Artifacts runs on: the service sends the browser back to that computer’s own address.');
    }
    const by = (): string => this.askedBy(req, name);
    const artifact = (given: unknown): string => this.store.require(given as string).id;
    try {
      if (name === S.sendUpload) {
        // Said before it is read: a body that is cut off leaves the form with no answer at all.
        if (Number(req.headers['content-length']) > PICTURE_MAX_BYTES) {
          req.resume();
          throw new SendFailure('too_large', 'The picture is larger than 10 MB.', { data: { field: 'pictures', limit: PICTURE_MAX_BYTES, actual: Number(req.headers['content-length']) } });
        }
        return sendJson(res, 200, this.send.upload(await readBody(req, PICTURE_MAX_BYTES)));
      }
      const body = get ? {} : await readJsonBody<Record<string, unknown>>(req);
      switch (name) {
        case S.sendList:
          return sendJson(res, 200, await this.send.list());
        case S.sendSet:
        case S.sendRemove:
        case S.sendSignOut: {
          const { list, said } = await (name === S.sendSet ? this.send.set(body) : name === S.sendRemove ? this.send.remove(body) : this.send.signOut(body));
          this.log(`audit: ${said}, asked by ${by()}`);
          return sendJson(res, 200, list);
        }
        case S.sendTest: {
          const result = await this.send.test(body);
          this.log(`audit: tested ${typeof body.name === 'string' ? `the send target ${body.name}` : 'an unsaved send target'} (${result.ok ? 'it works' : result.error?.code}), asked by ${by()}`);
          return sendJson(res, 200, result);
        }
        case S.sendSignIn: {
          const answer = this.send.signIn(body);
          this.log(`audit: signing in to the send target ${String(body.name)}, asked by ${by()}`);
          return sendJson(res, 200, answer);
        }
        case S.sendFacts:
          try {
            return sendJson(res, 200, await this.send.facts(artifact(url.searchParams.get('artifact')), url.searchParams.get('tab') || undefined));
          } catch (error) {
            // The Shell asks this of every artifact: that one cannot be sent is an answer, not an error in its console.
            if (url.searchParams.get('probe') !== '1' || !(error instanceof SendFailure) || error.code !== 'unsupported') throw error;
            return sendJson(res, 200, { unsupported: error.message } satisfies SendNowhere);
          }
        case S.sendPicture: {
          const { bytes, mime } = await this.send.picture(artifact(url.searchParams.get('artifact')), url.searchParams.get('ref') ?? '');
          res.writeHead(200, {
            'Content-Type': mime, 'Content-Length': bytes.length, 'Cache-Control': 'private, max-age=300',
            'X-Content-Type-Options': 'nosniff', 'Cross-Origin-Resource-Policy': 'same-origin', 'Content-Security-Policy': "default-src 'none'; sandbox",
          });
          res.end(bytes);
          return;
        }
        case S.sendStart: {
          const request = { ...body, artifact: artifact(body.artifact) } as SendRequest;
          // Only a process holding the token names files by path, and never in a daemon that keeps to workspaces.
          const file = (path: string): string => {
            if (!isAbsolute(path)) throw new SendFailure('invalid_request', 'A picture is an upload of the artifact (blob/<id>) or the absolute path of a file.');
            return path;
          };
          const run = await this.send.start(request, this.hasToken(req) ? { keepsFields: true, ...(this.workspaceFoldersOnly ? {} : { file }) } : {});
          this.log(`audit: sending ${run.artifact} to ${run.to}, asked by ${by()}`);
          return sendJson(res, 200, run);
        }
        case S.sendRun:
          return sendJson(res, 200, this.send.run(url.searchParams.get('id')));
        case S.sendCancel: {
          const run = this.send.cancel(body.id);
          this.log(`audit: cancelled sending ${run.artifact} to ${run.to}, asked by ${by()}`);
          return sendJson(res, 200, run);
        }
        default:
          throw new OpenArtifactsError('not_found', `No call ${name}.`);
      }
    } catch (error) {
      if (!(error instanceof SendFailure)) throw error;
      const body = this.send.errorOf(error);
      sendJson(res, SEND_STATUS[body.code] ?? 400, body);
    }
  }

  /** The page a person's browser comes back to from a sign-in (`send.callback`). */
  private async sendCallback(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    if (req.method !== 'GET') throw new OpenArtifactsError('invalid_argument', `${SEND_LIBRARY_ROUTES.sendCallback} is a page (GET).`, { status: 405 });
    // Owner access has no such page, and nobody else's computer has a sign-in here.
    if (this.ownerRequests.has(req) || !isLoopback(req.socket.remoteAddress)) throw new OpenArtifactsError('not_found', `No call ${SEND_LIBRARY_ROUTES.sendCallback}.`);
    const { page, said } = await this.send.callback(url.searchParams);
    if (said) this.log(`audit: ${said}`);
    res
      .writeHead(page === 'done' ? 200 : 400, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        // Its address holds the code: nothing it opens or loads is told of it.
        'Referrer-Policy': 'no-referrer',
        'Content-Security-Policy': SIGN_IN_PAGE_CSP,
      })
      .end(signInPage(page, langOf(req)));
  }

  // ---- sharing to the web -----------------------------------------------------------------------------------------

  /**
   * `webshare.*` (`WEB_SHARE_ROUTES`): the share service, for the person. Only from the command line or this daemon's
   * own Shell and home page. Check delegated actions and log who asked. No answer carries the device token.
   */
  private async webShareCall(req: IncomingMessage, res: ServerResponse, name: string, url: URL, get: boolean): Promise<void> {
    const W = WEB_SHARE_ROUTES;
    const refusal = this.originRefusal(req, name);
    if (refusal) {
      req.resume();
      return sendJson(res, 403, { code: 'not_granted', message: refusal });
    }
    const reads: string[] = [W.account, W.status, W.facts, W.list];
    if (reads.includes(name) !== get) throw new OpenArtifactsError('invalid_argument', `${name} is a ${get ? 'write (POST)' : 'read (GET)'}.`, { status: 405 });
    const personOnly: Record<string, string> = {
      [W.signIn]: 'Signing this computer in to the share service',
      [W.signInWait]: 'Waiting for sign-in',
      [W.signInCancel]: 'Cancelling sign-in',
      [W.signOut]: 'Signing this computer out of the share service',
      [W.start]: 'Sharing an artifact to the web',
      [W.update]: 'Updating an artifact shared to the web',
      [W.stop]: 'Stopping sharing an artifact to the web',
      [W.settings]: "Changing a shared artifact's settings",
    };
    const account: string[] = [W.signIn, W.signInWait, W.signInCancel, W.signOut];
    if (personOnly[name] && this.agentDenied(req, account.includes(name) ? 'share-login' : 'share-start')) {
      req.resume();
      return sendJson(res, 403, { code: 'not_granted', message: personDecides(`${personOnly[name]} is`, 'sharing', 'run open-artifacts share or open-artifacts account in their own terminal') });
    }
    const body = get ? {} : await readJsonBody<Record<string, unknown>>(req);
    const id = (): unknown => (get ? url.searchParams.get('id') : (body.id ?? body.url));
    const endpoint = (): string | undefined => {
      const value = get ? url.searchParams.get('endpoint') : body.endpoint;
      return typeof value === 'string' && value ? value : undefined;
    };
    const bool = (value: unknown, field: string): boolean | undefined => {
      if (value === undefined || value === null) return undefined;
      if (typeof value !== 'boolean') throw new OpenArtifactsError('invalid_argument', `${field}: true or false.`);
      return value;
    };
    const hub = this.webShare;
    switch (name) {
      case W.account:
        return sendJson(res, 200, await hub.account(endpoint(), url.searchParams.get('fresh') === '1'));
      case W.signIn: {
        const started = await hub.signIn({ endpoint: endpoint(), browse: body.browse !== false, app: body.app === 'desktop' ? 'desktop' : 'cli' });
        this.log(`audit: signing in to the share service ${started.endpoint}, asked by ${this.askedBy(req, name)}`);
        return sendJson(res, 200, started);
      }
      case W.signInWait: {
        const ms = Math.min(Math.max(Number(body.ms) || 25_000, 0), 60_000);
        return sendJson(res, 200, await hub.signInResult(endpoint(), ms));
      }
      case W.signInCancel:
        return sendJson(res, 200, hub.cancelSignIn(endpoint()));
      case W.signOut: {
        const out = await hub.signOut(endpoint());
        if (out.signedOut) this.log(`audit: signed out of the share service ${out.endpoint}, asked by ${this.askedBy(req, name)}`);
        return sendJson(res, 200, out);
      }
      case W.status:
        return sendJson(res, 200, hub.status(id()));
      case W.facts:
        return sendJson(res, 200, await hub.facts(id()));
      case W.list:
        return sendJson(res, 200, await hub.list({ all: url.searchParams.get('all') === '1', endpoint: endpoint() }));
      case W.start: {
        const record = this.store.require(id());
        const allowCopy = bool(body.allow_copy, 'allow_copy');
        const template = bool(body.template, 'template');
        this.log(`audit: sharing ${record.id} to the web, asked by ${this.askedBy(req, name)}`);
        const view = await hub.share(record.id, { ...(allowCopy !== undefined ? { allow_copy: allowCopy } : {}), ...(typeof body.title === 'string' ? { title: body.title } : {}), ...(template !== undefined ? { template } : {}) });
        return sendJson(res, 200, view);
      }
      case W.update: {
        const record = this.store.require(id());
        this.log(`audit: updating ${record.id} on the web, asked by ${this.askedBy(req, name)}`);
        return sendJson(res, 200, await hub.update(record.id));
      }
      case W.stop: {
        const record = this.store.require(id());
        const view = await hub.stop(record.id);
        this.log(`audit: stopped sharing ${record.id} to the web, asked by ${this.askedBy(req, name)}`);
        return sendJson(res, 200, view);
      }
      case W.settings: {
        const record = this.store.require(id());
        const auto = bool(body.auto, 'auto');
        const allowCopy = bool(body.allow_copy, 'allow_copy');
        const title = typeof body.title === 'string' ? body.title : undefined;
        const template = bool(body.template, 'template');
        const view = await hub.settings(record.id, { ...(auto !== undefined ? { auto } : {}), ...(allowCopy !== undefined ? { allow_copy: allowCopy } : {}), ...(title !== undefined ? { title } : {}), ...(template !== undefined ? { template } : {}) });
        const said = [
          ...(auto !== undefined ? [`automatic updates ${auto ? 'on' : 'off'}`] : []),
          ...(allowCopy !== undefined ? [`copying ${allowCopy ? 'allowed' : 'not allowed'}`] : []),
          ...(template !== undefined ? [`its template ${template ? 'named' : 'not named'}`] : []),
          ...(title !== undefined ? ['a new title'] : []),
        ];
        if (said.length) this.log(`audit: ${said.join(', ')} for ${record.id} on the web, asked by ${this.askedBy(req, name)}`);
        return sendJson(res, 200, view);
      }
      case W.refresh:
        return sendJson(res, 200, await hub.refresh(id()));
      default:
        throw new OpenArtifactsError('not_found', `No /api/open-artifacts.${name}.`);
    }
  }

  /** Writes a person's change to `sharing` and makes the settings in effect follow it. */
  private saveSharing(patch: SharingPatch): void {
    saveSharingSettings(patch);
    this.settings = loadSettings(this.preset);
  }

  /** The origin check and agent-session refusal the `sites.*` and `shares.*` routes share with `webshare.*`; `null`: go on. */
  private sharingGate(req: IncomingMessage, name: string, get: boolean, reads: string[], personOnly: Record<string, string>): { status: number; code: string; message: string } | null {
    const refusal = this.originRefusal(req, name);
    if (refusal) return { status: 403, code: 'not_granted', message: refusal };
    if (reads.includes(name) !== get) throw new OpenArtifactsError('invalid_argument', `${name} is a ${get ? 'write (POST)' : 'read (GET)'}.`, { status: 405 });
    if (personOnly[name] && this.agentDenied(req, name.startsWith('sites.') ? 'remote-add' : 'share-start')) {
      return { status: 403, code: 'not_granted', message: personDecides(`${personOnly[name]} is`, 'sharing', 'run open-artifacts site or open-artifacts share in their own terminal') };
    }
    return null;
  }

  /** Who asks a folder route: a caller that says it runs inside an agent's session (`X-Open-Artifacts-Agent`), or the person. */
  private folderCaller(req: IncomingMessage): { agent: boolean } {
    return { agent: !!req.headers['x-open-artifacts-agent'] };
  }

  /**
   * `folders.share*`: a folder of this library shared to a site (`folder-shares.ts`). Gated as `shares.*`: the origin
   * check, delegation for writes and audit logging.
   */
  private async folderSharesCall(req: IncomingMessage, res: ServerResponse, name: string, url: URL, get: boolean): Promise<void> {
    const R = LIBRARY_ROUTES;
    const refusal = this.originRefusal(req, name);
    if (refusal) {
      req.resume();
      return sendJson(res, 403, { code: 'not_granted', message: refusal });
    }
    const reads: string[] = [R.foldersShareFacts, R.foldersShareStatus];
    if (reads.includes(name) !== get) throw new OpenArtifactsError('invalid_argument', `${name} is a ${get ? 'write (POST)' : 'read (GET)'}.`, { status: 405 });
    if (!get && this.agentDenied(req, 'folder-share')) {
      req.resume();
      return sendJson(res, 403, {
        code: 'not_granted',
        message: personDecides('Sharing a folder is', 'sharing', "run open-artifacts folder share in their own terminal, or use the folder's Share button in the library"),
      });
    }
    const body = get ? {} : await readJsonBody<Record<string, unknown>>(req);
    const folders = this.folderShares;
    const who = (): string => this.askedBy(req, name);
    const query = (key: string): string | null => url.searchParams.get(key);
    switch (name) {
      case R.foldersShareFacts:
        return sendJson(res, 200, await folders.shareFacts(query('id'), query('site') ?? undefined, query('sync') ?? undefined));
      case R.foldersShareStatus:
        return sendJson(res, 200, await folders.shareStatus(query('id'), query('fresh') === '1'));
      case R.foldersShare: {
        const record = folders.require(body.id);
        const view = await folders.share(body);
        const site = typeof body.site === 'string' && body.site ? body.site : 'the default site';
        this.log(`audit: ${body.update === true ? 'updated the share of' : 'shared'} the folder ${record.id} on ${site}, asked by ${who()}`);
        return sendJson(res, 200, view);
      }
      case R.foldersShareSettings: {
        const done = await folders.shareSettings(body);
        if (done.said.length) this.log(`audit: the folder ${String(body.id)} on ${done.site}: ${done.said.join(', ')}, asked by ${who()}`);
        return sendJson(res, 200, done.view);
      }
      case R.foldersShareStop: {
        const done = await folders.shareStop(body);
        this.log(`audit: stopped sharing the folder ${String(body.id)} on ${done.site}, asked by ${who()}`);
        return sendJson(res, 200, done.view);
      }
      case R.foldersShareExclude: {
        const done = await folders.shareExclude(body);
        if (done.said.length) this.log(`audit: the folder ${String(body.id)} on ${done.site}: ${done.said.join(', ')}, asked by ${who()}`);
        return sendJson(res, 200, done.view);
      }
      default:
        throw new OpenArtifactsError('not_found', `No /api/open-artifacts.${name}.`);
    }
  }

  /**
   * `sites.*` (`SITES_ROUTES`): the sites artifacts are shared to, for the person. Gated as `webshare.*`: only from the
   * command line or this daemon's own Shell and home page. Site changes require full access in agent sessions
   * and leave an `audit:` line. No answer carries a token.
   */
  private async sitesCall(req: IncomingMessage, res: ServerResponse, name: string, url: URL, get: boolean): Promise<void> {
    const S = SITES_ROUTES;
    const refused = this.sharingGate(req, name, get, [S.list], {
      [S.add]: 'Adding a site to share to',
      [S.addWait]: 'Signing this computer in to a site',
      [S.addCancel]: 'Signing this computer in to a site',
      [S.signIn]: 'Signing this computer in to a site',
      [S.signOut]: 'Signing this computer out of a site',
      [S.remove]: 'Removing a site',
      [S.setDefault]: 'Choosing the default site',
      [S.settings]: 'Changing the sharing settings',
    });
    if (refused) {
      req.resume();
      return sendJson(res, refused.status, { code: refused.code, message: refused.message });
    }
    const body = get ? {} : await readJsonBody<Record<string, unknown>>(req);
    const sites = this.sites;
    const who = (): string => this.askedBy(req, name);
    switch (name) {
      case S.list:
        return sendJson(res, 200, await sites.list(url.searchParams.get('fresh') === '1'));
      case S.probe:
        return sendJson(res, 200, await sites.probe(body.url, body.insecureHttp === true));
      case S.add: {
        const started = await sites.add(body);
        this.log(`audit: adding the site ${started.site} (${started.url}, ${started.sync}${body.insecureHttp === true ? ', --insecure-http' : ''}), asked by ${who()}`);
        return sendJson(res, 200, started);
      }
      case S.addWait: {
        const ms = Math.min(Math.max(Number(body.ms) || 25_000, 0), 60_000);
        return sendJson(res, 200, await sites.signInResult(body.site, ms));
      }
      case S.addCancel:
        return sendJson(res, 200, sites.cancelSignIn(body.site));
      case S.signIn: {
        const started = await sites.signIn(body);
        this.log(`audit: signing in to the site ${started.site} (${started.sync}), asked by ${who()}`);
        return sendJson(res, 200, started);
      }
      case S.signOut: {
        const out = await sites.signOut(body.site);
        if (out.signedOut) this.log(`audit: signed out of the site ${String(body.site)}, asked by ${who()}`);
        return sendJson(res, 200, await sites.list());
      }
      case S.remove: {
        const removed = await sites.remove(body.site, body.force === true);
        this.log(`audit: removed the site ${removed.removed}${removed.unlinked.length ? ` (left local only: ${removed.unlinked.join(', ')})` : ''}${removed.autoShareOff ? '; automatic publishing is off' : ''}, asked by ${who()}`);
        return sendJson(res, 200, { ...(await sites.list()), unlinked: removed.unlinked, ...(removed.autoShareOff ? { autoShareOff: true } : {}) });
      }
      case S.setDefault: {
        const site = body.site === null || body.site === '' ? null : body.site;
        sites.setDefault(site);
        this.log(`audit: ${site === null ? 'no default site' : `default site ${String(site)}`}, asked by ${who()}`);
        return sendJson(res, 200, await sites.list());
      }
      case S.settings: {
        if (body.agentMayPublish !== undefined && this.agentDenied(req, 'agent-access')) {
          throw new OpenArtifactsError('not_granted', 'Only the person changes agent permissions.');
        }
        const said: string[] = [];
        if (typeof body.site === 'string' && body.site) {
          const entry = sites.require(body.site);
          for (const key of ['autoShare', 'sync', 'syncEvery'] as const) {
            if (body[key] !== undefined) throw new OpenArtifactsError('invalid_argument', `${key} is a setting of sharing as a whole: send it without site.`);
          }
          if (body.stopShares !== undefined && typeof body.stopShares !== 'boolean') throw new OpenArtifactsError('invalid_argument', 'stopShares: true or false.');
          if (body.stopShares === true && body.enabled !== false) throw new OpenArtifactsError('invalid_argument', 'stopShares goes with enabled: false.');
          // Stopped first, while the site is on: what could not be stopped is said, and the site is turned off all the same.
          let stopped: { stopped: string[]; failed: { id: string; message: string }[] } | null = null;
          if (body.stopShares === true && entry.id !== LOCAL_SITE) stopped = await this.shares.stopAll(entry.id);
          const before = entry.enabled;
          const after = sites.setSite(entry.id, { enabled: body.enabled, agentMayPublish: body.agentMayPublish });
          if (after.enabled !== before) said.push(`the site ${entry.id} turned ${after.enabled ? 'on' : 'off'}`);
          if (typeof body.agentMayPublish === 'boolean') said.push(`the agent ${body.agentMayPublish ? 'may' : 'may not'} share to ${entry.id}`);
          if (stopped?.stopped.length) said.push(`stopped sharing ${stopped.stopped.join(', ')} there`);
          if (said.length) this.log(`audit: ${said.join(', ')}, asked by ${who()}`);
          return sendJson(res, 200, { ...(await sites.list()), ...(stopped ? { stopped: stopped.stopped, failed: stopped.failed } : {}) });
        }
        if (body.stopShares !== undefined || body.agentMayPublish !== undefined) throw new OpenArtifactsError('invalid_argument', 'stopShares and agentMayPublish go with a site.');
        const patch: SharingPatch = {};
        if (body.enabled !== undefined) {
          if (typeof body.enabled !== 'boolean') throw new OpenArtifactsError('invalid_argument', 'enabled: true or false.');
          patch.enabled = body.enabled;
          said.push(`sharing to the web ${body.enabled ? 'on' : 'off'}`);
        }
        if (body.autoShare !== undefined) {
          if (body.autoShare !== 'auto' && body.autoShare !== 'manual') throw new OpenArtifactsError('invalid_argument', 'autoShare: auto or manual.');
          patch.autoShare = body.autoShare;
          said.push(`automatic sharing ${body.autoShare === 'auto' ? 'on' : 'off'}`);
        }
        if (body.sync !== undefined) {
          if (body.sync !== 'auto' && body.sync !== 'manual') throw new OpenArtifactsError('invalid_argument', 'sync: auto or manual.');
          patch.sync = body.sync;
          said.push(`local copies sync ${body.sync === 'auto' ? 'by themselves' : 'only when asked'}`);
        }
        if (body.syncEvery !== undefined) {
          const minutes = syncEveryOf(body.syncEvery);
          if (minutes === null) throw new OpenArtifactsError('invalid_argument', `syncEvery: ${SYNC_EVERY_WORDS}.`);
          patch.syncEvery = minutes;
          said.push(minutes ? `sites checked every ${minutes} minutes` : 'no background check of sites');
        }
        if (Object.keys(patch).length) this.saveSharing(patch);
        if (said.length) this.log(`audit: ${said.join(', ')}, asked by ${who()}`);
        return sendJson(res, 200, await sites.list());
      }
      default:
        throw new OpenArtifactsError('not_found', `No /api/open-artifacts.${name}.`);
    }
  }

  /**
   * `shares.*` (`SHARES_ROUTES`): an artifact's shares on the sites. Check delegation as for `webshare.*`.
   */
  private async sharesCall(req: IncomingMessage, res: ServerResponse, name: string, url: URL, get: boolean): Promise<void> {
    const H = SHARES_ROUTES;
    const refused = this.sharingGate(req, name, get, [H.get, H.facts, H.list], {
      [H.update]: 'Updating a shared artifact',
      [H.settings]: "Changing a shared artifact's settings",
    });
    if (refused) {
      req.resume();
      return sendJson(res, refused.status, { code: refused.code, message: refused.message });
    }
    const body = get ? {} : await readJsonBody<Record<string, unknown>>(req);
    if ((name === H.start || name === H.stop) && this.agentDenied(req, 'share-start')) {
      const site = this.shares.publishSite(body, name === H.stop);
      if (!site || this.agentDenied(req, name === H.stop ? 'unpublish' : 'publish', site)) {
        throw new OpenArtifactsError('not_granted', personDecides('Sharing this artifact is', 'sharing', 'use the Share panel, or delegate sharing in Settings'));
      }
    }
    if ((body.withType === true || body.data !== undefined) && this.agentDenied(req, body.withType === true ? 'type-publish' : 'data')) {
      throw new OpenArtifactsError('not_granted', 'Sharing access does not include publishing a type or confirming live data.');
    }
    const shares = this.shares;
    const who = (): string => this.askedBy(req, name);
    const query = (key: string): string | null => url.searchParams.get(key);
    switch (name) {
      case H.get:
        return sendJson(res, 200, await shares.view(query('id'), query('fresh') === '1'));
      case H.facts:
        return sendJson(res, 200, await shares.facts(query('id'), query('site'), query('sync')));
      case H.list:
        return sendJson(res, 200, await shares.list(query('site')));
      case H.start: {
        const record = this.store.require(body.id ?? body.url);
        const done = await shares.start(body);
        this.log(`audit: ${done.converted ? 'turned' : 'shared'} ${record.id} on ${done.site} ${done.converted ? `into ${done.sync === 'live' ? 'a live artifact' : 'a snapshot'}` : `(${done.sync})`}, asked by ${who()}`);
        return sendJson(res, 200, done.view);
      }
      case H.update: {
        const done = await shares.update(body);
        this.log(`audit: updated ${done.view.id} on ${done.site}, asked by ${who()}`);
        return sendJson(res, 200, done.view);
      }
      case H.settings: {
        const done = await shares.settings(body);
        if (done.said.length) this.log(`audit: ${done.said.join(', ')} for ${done.view.id} on ${done.site}, asked by ${who()}`);
        return sendJson(res, 200, done.view);
      }
      case H.stop: {
        const done = await shares.stop(body);
        this.log(`audit: stopped sharing ${done.view.id} on ${done.site}, asked by ${who()}`);
        return sendJson(res, 200, done.view);
      }
      case H.refresh:
        return sendJson(res, 200, await shares.refresh(body));
      default:
        throw new OpenArtifactsError('not_found', `No /api/open-artifacts.${name}.`);
    }
  }

  // ---- Library API ------------------------------------------------------------------------------------------------

  private async api(req: IncomingMessage, res: ServerResponse, name: string, url: URL): Promise<void> {
    // `type.*` is the Type API (a type server's token), except `type.icon`: a Library read the home page makes.
    if (name.startsWith('type.') && name !== TYPE_ICON_ROUTE) {
      try {
        return await this.typeApi(req, res, name.slice('type.'.length), url);
      } catch (error) {
        if (!res.headersSent) sendJson(res, statusOf(error), errorBody(error));
        return;
      }
    }
    // HEAD reads as GET does (node leaves the body out).
    const get = req.method === 'GET' || req.method === 'HEAD';
    if (!get && !this.writeAllowed(req, name)) {
      req.resume();
      return sendJson(res, 403, { code: 'not_granted', message: 'Writes come from this origin (JSON) or carry the daemon token.' });
    }
    if (get) req.resume();
    try {
      await this.libraryCall(req, res, name, url, get);
    } catch (error) {
      if (!res.headersSent) sendJson(res, statusOf(error), errorBody(error));
    }
  }

  private async libraryCall(req: IncomingMessage, res: ServerResponse, name: string, url: URL, get: boolean): Promise<void> {
    const R = LIBRARY_ROUTES;
    if (['cloud.settings', 'remotes.add', 'remotes.add.cancel', 'remotes.add.wait', 'remotes.remove', 'artifacts.data'].includes(name) &&
        this.agentDenied(req, name === 'artifacts.data' ? 'data' : 'remote-add')) {
      req.resume();
      throw new OpenArtifactsError('not_granted', 'Managing sites and publishing live data require the person’s approval.');
    }
    switch (name) {
      case 'owner.access': {
        if (get || !this.hasToken(req) || req.headers.origin !== undefined || this.workspaceFoldersOnly || this.ownerRequests.has(req)) {
          req.resume();
          throw new OpenArtifactsError('not_granted', 'Use the local command line to manage owner access.');
        }
        const { action, options } = await readJsonBody<{ action: string; options: OwnerOptions }>(req);
        if (action !== 'status' && this.agentDenied(req, 'owner-access')) throw new OpenArtifactsError('not_granted', 'Only the person manages owner access.');
        return sendJson(res, 200, await this.ownerAccess.command(action, options));
      }
      case R.artifacts: {
        const type = url.searchParams.get('type');
        const harness = url.searchParams.get('harness');
        // `sharing=shared|private`: shared on any site (this network, a snapshot, a live site) or on none.
        const sharing = url.searchParams.get('sharing');
        if (sharing && sharing !== 'shared' && sharing !== 'private') throw new OpenArtifactsError('invalid_argument', 'sharing: shared or private.');
        const records = this.store.list().filter((a) => (!type || a.type === type) && (!harness || a.owner?.harness === harness));
        await this.shares.refreshSummaries(records);
        const list = sharing ? records.filter((a) => this.shares.sharedAnywhere(a) === (sharing === 'shared')) : records;
        return sendJson(res, 200, { artifacts: list.map((a) => this.artifactView(a, req)) });
      }
      case R.artifact: {
        const record = this.store.require(url.searchParams.get('id'));
        const [, openable] = await Promise.all([
          this.shares.refreshSummaries([record]),
          this.opensAppsFor(req) && record.owner ? this.sessionOpener.warm(record.owner) : Promise.resolve(null),
        ]);
        const detail: ArtifactDetail = { ...this.artifactView(record, req, { sessionInfo: true, openable }), bytes: this.folderBytes(record.root) };
        return sendJson(res, 200, detail);
      }
      case R.boot: {
        // The Shell's finished boot: joins the open its page started; `fresh=1` (the frame was refused) opens again.
        if (!get) throw new OpenArtifactsError('invalid_argument', `${R.boot} is a read (GET).`);
        const record = this.store.require(url.searchParams.get('id'));
        this.shellsServed.add(record.id);
        this.replicaTriggers.opened(record.id);
        return sendJson(res, 200, await this.shellBoot(record, req, { reuse: url.searchParams.get('fresh') !== '1' }));
      }
      case R.types: {
        const workspace = url.searchParams.get('workspace') || undefined;
        const lookup = installedLookup();
        const answer: TypesResponse = {
          roots: this.types.roots(workspace).map((r) => ({ scope: r.scope, dir: r.root })),
          types: this.types.list(workspace, { includeShadowed: true }).map((t) => this.typeView(t, lookup)),
          projects: this.projectTypes(workspace),
          templateAttribution: this.settings.templateAttribution !== false,
        };
        return sendJson(res, 200, answer);
      }
      case R.typesSites: {
        // A read, but it asks the connected sites as the person: from the CLI or this daemon's own pages only. Not refused
        // to an agent (like types.preview): it changes nothing, and the answer carries the third-party notice.
        if (!get) throw new OpenArtifactsError('invalid_argument', `${R.typesSites} is a read (GET).`, { status: 405 });
        const refusal = this.typesRefusal(req, name);
        if (refusal) return sendJson(res, 403, { code: 'not_granted', message: refusal });
        const lists = await this.link.siteTypeLists({ only: url.searchParams.get('remote') || null });
        const locals = this.localTypes();
        const installed = installedIndex().types;
        const answer: TypesSitesResponse = {
          sites: lists.map((site) => ({ ...site, types: site.types.map((type) => ({ ...type, ...siteTypeStanding(type, locals, installed) })) })),
          notice: THIRD_PARTY_NOTICE,
        };
        return sendJson(res, 200, answer);
      }
      case TYPE_ICON_ROUTE: {
        const type = this.types.get(String(url.searchParams.get('id') ?? ''), url.searchParams.get('workspace') || undefined);
        if (!type?.icon) throw new OpenArtifactsError('not_found', 'No icon.');
        return this.sendFile(req, res, inside(type.dir, type.icon), 'no-cache');
      }
      case R.typesServers: {
        const answer: TypeServersResponse = { servers: this.servers.running().map((s) => ({ type: s.type, ...(this.servers.status(s.type) ?? { state: 'running' as const, url: s.base }) })) };
        return sendJson(res, 200, answer);
      }
      case R.typesRestart: {
        // The person restarts a type's server (a host's button): as artifacts.assign, not from another origin, not from
        // inside a session. Open pages of the type reconnect; the next one that needs the server starts it again.
        if (get) throw new OpenArtifactsError('invalid_argument', `${name} is a POST.`, { status: 405 });
        const refusal =
          this.originRefusal(req, name) ??
          (req.headers['x-open-artifacts-agent'] ? 'Restarting a type server is for the person to decide: they restart it from their own app or terminal.' : null);
        if (refusal) {
          req.resume();
          return sendJson(res, 403, { code: 'not_granted', message: refusal });
        }
        const body = await readJsonBody<Partial<TypeServerRestartRequest>>(req);
        const id = typeof body.id === 'string' ? body.id : '';
        if (!id) throw new OpenArtifactsError('invalid_argument', 'id: the type whose server to restart.');
        const was = this.servers.status(id);
        const stopped = !!was && (was.state === 'running' || was.state === 'starting');
        this.servers.stop(id);
        this.log(`audit: ${stopped ? 'restarted' : 'asked to restart (not running)'} the server of type ${id}, asked by ${this.askedBy(req, name)}`);
        const answer: TypeServerRestartResult = { id, stopped };
        return sendJson(res, 200, answer);
      }
      case R.marketplaces:
      case R.marketplacesEntries:
      case R.marketplacesSearch:
      case R.marketplacesImage:
      case R.marketplacesAdd:
      case R.marketplacesRemove:
      case R.marketplacesUpdate:
        return this.marketplacesCall(req, res, name, url, get);
      case R.typesNew:
      case R.typesCheck:
      case R.typesFrom:
      case R.typesEnable:
      case R.typesDisable:
      case R.typesTrust:
      case R.typesAttribution:
      case R.typesPreview:
      case R.typesPack:
      case R.typesInstall:
      case R.typesUninstall:
      case R.typesUpdate:
      case R.typesPublish:
      case R.typesUnpublish:
      case R.import:
        return this.typesCall(req, res, name, get);
      case R.modelsList:
      case R.modelsSet:
      case R.modelsCatalog:
      case R.modelsRemove:
      case R.modelsTest:
      case R.grantsList:
      case R.grantsAnswer:
      case R.grantsRevoke:
      case R.grantsDevices:
      case R.usageSummary:
        return this.modelsCall(req, res, name, url, get);
      case R.mediaList:
      case R.mediaSet:
      case R.mediaRemove:
      case R.mediaTest:
      case R.mediaDescribe:
      case R.mediaInstall:
      case R.mediaArtifact:
      case R.mediaTools:
        return this.mediaCall(req, res, name, get);
      case R.sendList:
      case R.sendSet:
      case R.sendRemove:
      case R.sendTest:
      case R.sendSignIn:
      case R.sendSignOut:
      case R.sendCallback:
      case R.sendFacts:
      case R.sendPicture:
      case R.sendUpload:
      case R.sendStart:
      case R.sendRun:
      case R.sendCancel:
        return this.sendCall(req, res, name, url, get);
      case R.harnesses: {
        // With the apps the daemon can start a session of itself (a profile's `start`), unless an adapter of the app
        // is connected that starts sessions: that one is asked instead.
        const info = this.harnesses.info();
        const own = new Set(info.adapters.filter((a) => a.caps.sessions?.start === true && !a.polling).map((a) => a.harness));
        // And the agents of the apps on this computer that host several (Paseo, Orca), each its own choice.
        const profiled = profileStarters(own);
        // And the apps it can only open with the message filled in, for the person to send: not one that starts a
        // session by itself, nor for a page seen on another device, where the app would open out of sight.
        const heard = new Set(info.sessions.map((s) => s.harness));
        const [hosted, linked] = await Promise.all([this.hostStarters.starters(), this.opensAppsFor(req) ? this.appLinks.starters(new Set([...own, ...profiled.map((s) => s.harness)]), heard) : []]);
        const starters = [...profiled, ...hosted, ...linked];
        // And the sessions seen lately that it can still wake through their app's own command line (a profile's
        // `nudge`), or whose hook waits for messages, though none is attached: the person can hand an artifact to one
        // of those too.
        const listed = this.recentSessions();
        // Named as their apps name them, from the apps' own records: several of one app are told apart by nothing else.
        const untitled = [...listed, ...info.sessions.filter((s) => s.live)].filter((s) => !s.title);
        const known = await this.harnesses.infos.all(untitled.map(({ harness, session, workspace }) => ({ harness, session, workspace })), SESSION_TITLES_WAIT_MS);
        const titled = <T extends SessionRef & { key: string; title?: string }>(s: T): T => {
          const title = s.title ?? known.get(s.key)?.title;
          return title ? { ...s, title } : s;
        };
        const named = (harness: string): { agentName?: string } => {
          const agentName = this.harnesses.agentNameOf(harness);
          return agentName === 'Agent' ? {} : { agentName };
        };
        const recent = listed.map((s) => ({ ...titled(s), ...named(s.harness) }));
        return sendJson(res, 200, {
          ...info,
          sessions: info.sessions.map(titled),
          ...(starters.length ? { starters: starters.map((s) => ({ ...s, ...named(s.harness) })) } : {}),
          ...(linked.length ? { platform: process.platform } : {}),
          ...(recent.length ? { recent } : {}),
        });
      }
      case R.sessionModels: {
        // The models a new session of a connected app can run on, for the person to pick before "New session": the
        // adapter is asked now (`session.models`), and its answer is cut to what is safe to show. A read, but it calls
        // the app: from the command line or this daemon's own pages only, as types.sites. No models is an answer too
        // (an adapter without `caps.sessions.models`, one that is gone or did not answer), never an error.
        if (!get) throw new OpenArtifactsError('invalid_argument', `${R.sessionModels} is a read (GET).`, { status: 405 });
        const refusal = this.originRefusal(req, name);
        if (refusal) return sendJson(res, 403, { code: 'not_granted', message: refusal });
        const adapter = url.searchParams.get('adapter') ?? '';
        if (!adapter) throw new OpenArtifactsError('invalid_argument', `adapter: the id of a connected adapter, as ${R.harnesses} lists it in adapters[].id.`);
        // An app the daemon starts itself: the models the running app lists, as its profile says where, else the profile's.
        // An agent of an app that hosts several: the models that app lists for it.
        const profiled = profileStarterHarness(adapter);
        const answer: SessionModelsResult = hostStarterOf(adapter)
          ? await this.hostStarters.models(adapter)
          : profiled
            ? await profileSessionModels(profiled, { log: (line) => this.log(line) })
            : await this.harnesses.sessionModels(adapter);
        return sendJson(res, 200, answer);
      }
      case R.desktopSettings: {
        // The Open Artifacts Desktop app's settings this daemon acts on: GET reads them; POST is the person's (the app's
        // settings dialog), so not from another origin and not from inside an agent's session, as cloud.settings.
        if (get) {
          const answer: DesktopSettings = { openInDesktop: this.settings.openInDesktop === true };
          return sendJson(res, 200, answer);
        }
        const refusal =
          this.originRefusal(req, name) ??
          (req.headers['x-open-artifacts-agent'] ? 'Opening agents\' artifacts in Open Artifacts Desktop is for the person to decide: they turn it on or off in the app\'s settings.' : null);
        if (refusal) {
          req.resume();
          return sendJson(res, 403, { code: 'not_granted', message: refusal });
        }
        const body = await readJsonBody<Partial<DesktopSettings>>(req);
        if (typeof body.openInDesktop !== 'boolean') throw new OpenArtifactsError('invalid_argument', 'openInDesktop: true or false.');
        saveSettings({ openInDesktop: body.openInDesktop });
        this.settings = loadSettings(this.preset);
        this.log(`audit: agents' artifacts open ${body.openInDesktop ? 'in Open Artifacts Desktop' : 'as their app says'}, asked by ${this.askedBy(req, name)}`);
        const answer: DesktopSettings = { openInDesktop: this.settings.openInDesktop === true };
        return sendJson(res, 200, answer);
      }
      case R.accessStatus:
      case R.setAgentAccess:
      case R.configSet: {
        const refusal = this.originRefusal(req, name);
        if (refusal) {
          req.resume();
          return sendJson(res, 403, { code: 'not_granted', message: refusal });
        }
        if (name === R.accessStatus) {
          if (!get) throw new OpenArtifactsError('invalid_argument', `${name} is a read (GET).`, { status: 405 });
          const answer: LibraryAccessStatus = { agentAccess: this.settings.agentAccess ?? 'protected' };
          if (!this.workspaceFoldersOnly) {
            const problem = this.ownerAccess.problem;
            answer.remote = { origin: this.ownerAccess.origin ?? null, signedIn: this.ownerRequests.has(req), ...(problem ? { problem } : {}) };
          }
          return sendJson(res, 200, answer);
        }
        if (get) throw new OpenArtifactsError('invalid_argument', `${name} is a write (POST).`, { status: 405 });
        const body = await readJsonBody<ConfigSetRequest>(req);
        if (name === R.setAgentAccess && typeof body.value !== 'string') throw new OpenArtifactsError('invalid_argument', 'Choose an agent access level.');
        // The settings view can only change this one value. It has no general config.set bridge.
        const request = name === R.setAgentAccess ? { key: 'agentAccess', value: body.value } : body;
        if (this.agentDenied(req, String(request.key).trim() === 'agentAccess' ? 'agent-access' : 'config-set')) {
          return sendJson(res, 403, { code: 'not_granted', message: personDecides('Changing this setting is', 'settings', 'run open-artifacts config set in their own terminal') });
        }
        const done = configSet(request as ConfigSetRequest);
        this.settings = loadSettings(this.preset);
        // Set to on in the person's own terminal is being told; by an agent they gave full access, it is not.
        if (done.key === 'statistics') this.statistics.settingChanged(done.value === true && !req.headers['x-open-artifacts-agent'] ? 'terminal' : null);
        if (done.key === 'templateAttribution') this.broadcast({ type: 'types/changed' });
        this.log(`audit: ${done.value === null ? 'removed' : 'set'} ${done.key}${done.value === null ? '' : ` = ${JSON.stringify(done.value)}`} in ${done.file}${done.scope === 'local' ? ` (for ${done.project})` : ''}, asked by ${this.askedBy(req, name)}`);
        return sendJson(res, 200, done);
      }
      case R.statistics:
      case R.statisticsNotice:
      case R.statisticsSet:
      case R.statisticsClear:
        return this.statisticsCall(req, res, name, url, get);
      case R.embed: {
        // Where pages are served from, and the origins hosts embed the Shell from (the Shell answers only those).
        const answer: EmbedResponse = { ...this.harnesses.embed.origins(), hosts: this.harnesses.embed.hostOrigins() };
        return sendJson(res, 200, answer);
      }
      case R.view:
        return this.viewChannel(req, res, url, get);
      case R.events: {
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
        res.write(': hello\n\n');
        // A Shell that loaded after a page's call asked still opens the dialog.
        for (const ask of this.models.consent.pending()) res.write(`data: ${JSON.stringify(ask)}\n\n`);
        for (const ask of this.pageMcp.pending()) res.write(`data: ${JSON.stringify(ask)}\n\n`);
        for (const ask of this.mediaConsent.pending()) res.write(`data: ${JSON.stringify(ask)}\n\n`);
        this.eventClients.add(res);
        const monitor = monitorOf(url.searchParams);
        if (monitor) {
          this.monitors.set(res, monitor);
          this.listeningChanged();
        }
        // The response's close: the request's fires once its (empty) body is read.
        res.on('close', () => {
          this.eventClients.delete(res);
          if (this.monitors.delete(res)) this.listeningChanged();
        });
        return;
      }
      case R.share: {
        const body = get ? {} : await readJsonBody<ShareRequest & { url?: string }>(req);
        const record = this.store.require(get ? url.searchParams.get('id') : (body.id ?? body.url));
        const access = await this.shareOf(record);
        if (get) return sendJson(res, 200, await access.view());
        if (this.agentDenied(req, 'share-settings')) throw new OpenArtifactsError('not_granted', 'Use the Share panel to change network sharing.');
        // The type server checks each part; this passes on only what has the right shape.
        const change: Omit<ShareRequest, 'id'> = {
          ...(typeof body.lan === 'boolean' ? { lan: body.lan } : {}),
          ...(body.links && typeof body.links === 'object' && !Array.isArray(body.links) ? { links: body.links } : {}),
          ...(Array.isArray(body.reset) ? { reset: body.reset } : {}),
          ...(body.guests && typeof body.guests === 'object' && !Array.isArray(body.guests) ? { guests: body.guests } : {}),
        };
        const view = await access.update(change);
        this.broadcast({ type: 'artifacts/changed', id: record.id });
        return sendJson(res, 200, view);
      }
      case R.archive:
        return this.sendArchive(req, res, this.store.require(url.searchParams.get('id')));
      case R.thumbnail: {
        const record = this.store.require(url.searchParams.get('id'));
        if (get) {
          let image: Buffer;
          const declared = this.declaredThumbnail(record, url.searchParams.get('scheme') === 'dark');
          try {
            image = readFileSync(declared ? declared.file : this.pickedAt(record.id) !== null ? this.pickedFile(record.id) : this.thumbnailFile(record.id));
          } catch {
            throw new OpenArtifactsError('not_found', 'No thumbnail yet.');
          }
          // The address carries the content stamp (v=), so a new picture is a new address.
          res
            .writeHead(200, {
              'Content-Type': declared ? declared.type : 'image/jpeg',
              'Cache-Control': !this.ownerRequests.has(req) && url.searchParams.get('v') ? 'private, max-age=31536000, immutable' : 'no-store',
              'Content-Length': image.length,
            })
            .end(image);
          return;
        }
        const image = await readBody(req, 4 << 20);
        if (image.length < 4 || image[0] !== 0xff || image[1] !== 0xd8) throw new OpenArtifactsError('invalid_argument', 'The body is not a JPEG.');
        const v = url.searchParams.get('v') || this.contentAt(record);
        ensureDir(files.thumbnails());
        writeFileSync(this.thumbnailFile(record.id), image);
        writeJson(join(files.thumbnails(), `${record.id}.json`), { v, at: new Date().toISOString(), fitted: record.type === 'design' });
        // A share whose live revision went up without a preview gets this one, a moment later (never before answering).
        this.webShare.previewSoon(record.id);
        return sendJson(res, 200, { thumbnail: v });
      }
      case R.thumbnailPick: {
        if (get) throw new OpenArtifactsError('invalid_argument', `${R.thumbnailPick} is a write (POST).`, { status: 405 });
        const body = await readJsonBody<ThumbnailPickRequest>(req, 6 << 20);
        const record = this.store.require(body.id);
        const image = jpegOf(body.picture);
        this.pickThumbnail(record.id, image);
        if (image) this.webShare.previewSoon(record.id);
        this.broadcast({ type: 'artifacts/changed', id: record.id });
        return sendJson(res, 200, this.artifactView(record, req));
      }
      case R.thumbnailView: {
        if (get) throw new OpenArtifactsError('invalid_argument', `${R.thumbnailView} is a write (POST).`, { status: 405 });
        const body = await readJsonBody<ThumbnailViewRequest & { url: string }>(req);
        const image = await this.viewPicture(this.store.require(body.id ?? body.url), body, langOf(req));
        res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'no-store', 'Content-Length': image.length }).end(image);
        return;
      }
      case R.restore: {
        const body = await readJsonBody<{ id: string }>(req);
        const record = this.store.restore(artifactIdOf(body.id));
        if (!record) throw new OpenArtifactsError('not_found', 'Nothing to restore.');
        this.folderShares.restored(record);
        return sendJson(res, 200, this.artifactView(record, req));
      }
      case R.open: {
        const body = await readJsonBody<{ id: string; url: string; host: boolean }>(req);
        const record = this.touchOpened(this.store.require(body.id ?? body.url));
        if (this.ownerRequests.has(req)) {
          const boot = await this.shellBoot(record, req);
          if (boot.problem) throw new OpenArtifactsError('server_failed', boot.problem);
          return sendJson(res, 200, { view_url: this.viewUrl(record.id, req), page: boot.page, page_url: boot.pageUrl, shownInHarness: false });
        }
        const page = await this.openPage(record, { lang: langOf(req) });
        const shown =
          body.host !== false && record.owner
            ? await this.harnesses.hostOpen(record.owner, { url: artifactUrl(record.id), view_url: this.viewUrl(record.id), title: record.title })
            : false;
        const port = this.portOf(req);
        return sendJson(res, 200, { view_url: this.viewUrl(record.id), page: retargetLocalName(page.page, port), page_url: retargetLocalName(page.page_url, port), shownInHarness: shown });
      }
      case R.preview: {
        // Start its page without counting as an opening and without the Shell (for thumbnails); the idle sweep stops it.
        const body = await readJsonBody<{ id: string; url: string }>(req);
        const record = this.store.require(body.id ?? body.url);
        if (this.ownerRequests.has(req)) {
          const boot = await this.shellBoot(record, req);
          if (boot.problem) throw new OpenArtifactsError('server_failed', boot.problem);
          return sendJson(res, 200, { view_url: this.viewUrl(record.id, req), page: boot.page, page_url: boot.pageUrl, shownInHarness: false });
        }
        const page = await this.openPage(record, { lang: langOf(req) });
        return sendJson(res, 200, { page_url: retargetLocalName(page.page_url, this.portOf(req)), view_url: this.viewUrl(record.id) });
      }
      case R.create: {
        // From the home page: a type and a title, no session. The artifact belongs to nobody until an agent adopts it.
        const body = await readJsonBody<CreateArtifactRequest>(req);
        const typeId = currentArtifactsUrl(String(body.type ?? '')).replace(/^open-artifacts:\/\/type\//, '');
        if (!typeId) throw new OpenArtifactsError('invalid_argument', 'type: the type id (or open-artifacts://type/<id>) to create from.');
        const folder = typeof body.folder === 'string' && body.folder.trim() ? body.folder.trim() : undefined;
        if (folder && !isAbsolute(folder) && !folder.startsWith('~')) throw new OpenArtifactsError('invalid_argument', 'folder: an absolute path (or ~/...).');
        // Checked before anything is made: a folder that is not there makes nothing.
        const folderId = typeof body.folderId === 'string' && body.folderId ? body.folderId : null;
        if (folderId && !this.folders.get(folderId)) throw new OpenArtifactsError('not_found', `No folder ${JSON.stringify(folderId)} to file it in.`);
        const caller: SessionRef = { harness: HOME_HARNESS, session: null, workspace: this.settings.homeWorkspace };
        const blank = body.blank === true;
        // Blank is started by the person, with no agent: the start form's values are for an agent's first request.
        if (blank && body.start !== undefined) {
          throw new OpenArtifactsError('invalid_argument', 'blank and start do not go together: blank starts it with no agent, and start is the first request to one.', {
            fix: 'Send blank: true to start it by hand, or start (with prompt) to hand it to an agent.',
          });
        }
        // Started from the type's form: its values are checked (and the request to the agent written) before anything is made.
        const startType = body.start !== undefined ? this.types.get(typeId, caller.workspace) : null;
        if (body.start !== undefined && !startType) throw new OpenArtifactsError('type_missing', `No type ${typeId} is installed.`);
        const askedBase = typeof body.base === 'string' && body.base ? body.base : undefined;
        const started = startType ? startRequestFor(startType, body.start, { base: askedBase, folderId }) : null;
        const createBase = askedBase ?? (startType ? startPromptBaseOf(startType, body.start) : undefined);
        const made = await this.tools.call(
          'Artifact',
          {
            action: 'publish',
            type_url: `open-artifacts://type/${typeId}`,
            title: String(body.title ?? '').slice(0, 200),
            ...(folder ? { folder: expandHome(folder) } : {}),
            ...(blank ? { open: 'never' } : {}),
            ...(createBase ? { base: createBase } : {}),
          },
          caller,
        );
        if (made.error) return sendJson(res, statusOf(new OpenArtifactsError(made.error.code, made.error.message)), made.error);
        let record = this.store.update(artifactIdOf(made.url)!, { owner: null, createdBy: null, ...(folderId ? { folderId } : {}) });
        if (blank) {
          try {
            record = await this.startBlank(record, req);
          } catch (error) {
            // Made blank or not made: nothing half-made is kept (the folder only when it holds no more than its marker).
            this.closePage(record);
            this.store.remove(record.id);
            rmSync(join(files.trash(), `${record.id}.json`), { force: true });
            this.send.forgetArtifact(record.id);
            try {
              if (readdirSync(record.root).every((name) => name === '.artifact.json')) rmSync(record.root, { recursive: true, force: true });
            } catch {
              /* gone already */
            }
            throw error;
          }
          this.log(`audit: made ${record.id} (${record.type}) blank at ${record.root}, asked by ${this.askedBy(req, name)}`);
          return sendJson(res, 201, { ...this.artifactView(record, req), prompt: null });
        }
        const view = this.artifactView(record, req);
        if (started) {
          // From the start form: the request waits for the first session that takes the artifact, as one sent from its
          // page would (start-request.ts), and the answer's prompt has an agent adopt it, which hands it the request.
          // `files`: the names the host writes the form's files under (artifacts.source).
          const files = startFilesOf(body.start);
          stageStartRequest(this.inbox, record, typeof body.prompt === 'string' && body.prompt ? { ...started, text: `${body.prompt}\n\n${started.text}` } : started, this.viewUrl(record.id));
          this.log(`audit: made ${record.id} (${record.type}) from the start form of ${typeId}${files.length ? ` with ${files.length} file(s) to come` : ''}, asked by ${this.askedBy(req, name)}`);
          return sendJson(res, 201, { ...view, prompt: startedTakeOverPrompt(record, view.typeTitle), files: files.map(startFilePath) });
        }
        const asked = typeof body.prompt === 'string' && body.prompt ? body.prompt : null;
        return sendJson(res, 201, { ...view, prompt: asked ? `${asked}\n\n${takeOverPrompt(record, view.typeTitle)}` : takeOverPrompt(record, view.typeTitle) });
      }
      case R.unrestrict: {
        // Lifting the restriction on third-party HTML requires the owner or full CLI access, as with types.trust.
        if (get) throw new OpenArtifactsError('invalid_argument', `${name} is a POST.`, { status: 405 });
        const refusal =
          this.originRefusal(req, name) ??
          (this.agentDenied(req, 'artifact-unrestrict') ? `Lifting the restriction of an artifact made with someone else's template is for the person to decide, once they have read it: they use the button on its page${oursOnly(', or run open-artifacts unrestrict <id> in their own terminal') ?? ''}.` : null);
        if (refusal) {
          req.resume();
          return sendJson(res, 403, { code: 'not_granted', message: refusal });
        }
        const body = await readJsonBody<{ id?: unknown; url?: unknown }>(req);
        const record = this.store.require(typeof body.id === 'string' ? body.id : typeof body.url === 'string' ? body.url : null);
        if (!record.restricted) return sendJson(res, 200, { ...this.artifactView(record, req), changed: false });
        const next = this.store.update(record.id, { restricted: null });
        this.log(`audit: lifted the restriction of ${record.id} (made with template ${record.template?.slug ?? '?'}), asked by ${this.askedBy(req, name)}`);
        // Its page opens again unrestricted: open pages reconnect to the new mount.
        if (this.pages.has(record.id)) await this.reopenPage(next).catch((error) => this.log(`unrestrict ${record.id}: reopening its page failed: ${(error as Error).message}`));
        this.broadcast({ type: 'artifacts/changed', id: record.id });
        return sendJson(res, 200, { ...this.artifactView(next, req), changed: true });
      }
      case R.blank: {
        // The Shell's "Start blank" on an empty artifact: its type server writes the starting files. Its owner stays.
        const body = await readJsonBody<BlankArtifactRequest & { url?: string }>(req);
        const record = this.store.require(body.id ?? body.url);
        const was = this.bootOf(record).empty;
        const next = await this.startBlank(record, req);
        if (was) this.log(`audit: started ${record.id} (${record.type}) blank at ${record.root}, asked by ${this.askedBy(req, name)}`);
        return sendJson(res, 200, this.artifactView(next, req));
      }
      case R.add: {
        // "Open folder": an artifact folder on this computer joins the library, owned by nobody (not artifacts.adopt,
        // which records its caller as the owner).
        const body = await readJsonBody<AddArtifactRequest>(req);
        const root = this.folderArg(body.folder);
        const known = this.store.byRoot(root);
        if (known) return sendJson(res, 200, this.artifactView(known, req));
        // A moved folder of an artifact the library has: that one is relocated, never added a second time.
        const marked = readJson<{ id?: unknown } | null>(join(root, '.artifact.json'), null);
        const of = typeof marked?.id === 'string' ? this.store.get(marked.id) : null;
        if (of && !existsSync(of.root)) {
          throw new OpenArtifactsError('conflict', `${root} is the folder of ${of.id} ("${of.title}"), which the library has at ${of.root}, a folder that is gone.`, {
            fix: `Relocate that artifact instead: ${LIBRARY_ROUTES.relocate} { id: "${of.id}", folder: "${root}" }.`,
          });
        }
        const record = await this.adoptFolder(root);
        if (!record) {
          throw new OpenArtifactsError('invalid_argument', `${root} holds no artifact of a type this computer knows: no .artifact.json, and no type's marker files.`);
        }
        this.log(`audit: added the folder ${root} as ${record.id} (${record.type}), asked by ${this.askedBy(req, name)}`);
        return sendJson(res, 201, this.artifactView(record, req));
      }
      case R.relocate: {
        const body = await readJsonBody<RelocateArtifactRequest & { url?: string }>(req);
        const record = this.store.require(body.id ?? body.url);
        const root = this.folderArg(body.folder);
        const marked = readJson<{ id?: unknown } | null>(join(root, '.artifact.json'), null);
        if (!marked) throw new OpenArtifactsError('invalid_argument', `${root} has no .artifact.json: it is not an artifact's folder.`);
        if (marked.id !== record.id) {
          throw new OpenArtifactsError('conflict', `${root} is not the folder of ${record.id}: its .artifact.json names ${typeof marked.id === 'string' ? marked.id : 'no id'}.`, {
            fix: `Choose the folder ${record.id} was moved to, or add this one as an artifact of its own (${LIBRARY_ROUTES.add}).`,
          });
        }
        const other = this.store.byRoot(root);
        if (other && other.id !== record.id) throw new OpenArtifactsError('conflict', `${root} is already the folder of ${other.id}.`);
        if (resolve(record.root) === root) return sendJson(res, 200, this.artifactView(record, req));
        // Its page, watcher and stamps were the old folder's.
        this.closePage(record);
        this.shellOpens.delete(record.id);
        this.contentStamps.delete(record.root);
        const next = this.store.update(record.id, { root, updatedAt: record.updatedAt });
        this.log(`audit: relocated ${record.id} from ${record.root} to ${root}, asked by ${this.askedBy(req, name)}`);
        this.broadcast({ type: 'artifacts/changed', id: record.id });
        return sendJson(res, 200, this.artifactView(next, req));
      }
      case R.assign: {
        // The person hands an artifact nobody owns to a session online now (the Ask pane). Which agent may work on
        // which artifact is theirs to decide: as types.enable, not from another origin, not from inside a session.
        const refusal =
          this.originRefusal(req, name) ??
          (req.headers['x-open-artifacts-agent'] ? 'Handing an artifact to a session is for the person to decide: they pick the session in the Ask pane of its page.' : null);
        if (refusal) {
          req.resume();
          return sendJson(res, 403, { code: 'not_granted', message: refusal });
        }
        const body = await readJsonBody<AssignArtifactRequest & { url?: string }>(req);
        const record = this.store.require(body.id ?? body.url);
        // The session that has it now, if any: it leaves that one only when the person said so (`move`).
        const had = sessionKeyOf(record.owner);
        if (had && body.move !== true) {
          throw new OpenArtifactsError('conflict', `${record.id} belongs to the session ${had} already.`, {
            fix: 'Only an artifact no session owns is assigned. The person moves it by picking another session in the Ask pane of its page (move: true); a session takes it with Artifact {action: "adopt", url}.',
          });
        }
        const key = typeof body.session === 'string' ? body.session : '';
        // Picked the session that has it: nothing to move.
        if (had && key === had) return sendJson(res, 200, { artifact: this.artifactView(record, req), delivered: [] } satisfies AssignArtifactResult);
        const from = had ? `, moved from ${had}` : '';
        const live = key ? this.harnesses.sessions.get(key) : undefined;
        if (!live?.conn || !live.ref.session) {
          // Not attached: one seen lately whose app the daemon can ask to start a turn in it (`recent`).
          const recent = key ? this.recentSessions().find((s) => s.key === key) : undefined;
          if (!recent) {
            throw new OpenArtifactsError('not_found', `No session ${key || '(none given)'} is online now.`, {
              fix: `Pick one of the sessions ${R.harnesses} lists with live: true, or one it lists as recent (its key).`,
            });
          }
          const owner: SessionRef = { harness: recent.harness, session: recent.session, workspace: recent.workspace ?? this.harnesses.workspaceOf({ harness: recent.harness, session: recent.session, workspace: null }) };
          const app = recent.harnessTitle ?? recent.harness;
          const view = this.artifactView(record, req);
          // One whose hook waits for messages starts its turn itself once what waited here is in its inbox.
          if (recent.waiting) {
            const next = this.store.update(record.id, { owner });
            this.log(`audit: assigned ${record.id} to the session ${key}, whose background hook waits${from}, asked by ${this.askedBy(req, name)}`);
            const moved = this.wake.handOff(record.id, owner, 'assign');
            return sendJson(res, 200, { artifact: this.artifactView(next, req), delivered: moved.map(() => ({ via: 'inbox' })) } satisfies AssignArtifactResult);
          }
          // Its turn is started first, with how to take the artifact over: a session that is gone, or an app that
          // refuses, leaves the artifact as it was, for the person to pick another. What waited is in its inbox right
          // after, where the turn's hook (or its first tool call, the adopt it is told to make) finds it.
          const woke = await nudgeSession(owner, view.url, {
            log: (line) => this.log(line),
            text: `Open Artifacts: the person handed you an artifact from its page. ${handOverPrompt(record, view.typeTitle, this.bootOf(record).empty)}`,
          });
          if (!woke) {
            throw new OpenArtifactsError('unavailable', `${app} did not take the message for that session, so the artifact was not handed over.`, {
              fix: `Open ${app} and try again, pick another session, or start a new one.`,
              status: 502,
            });
          }
          // Meanwhile another session may have taken it: it stays with that one.
          const now = this.store.require(record.id);
          if ((sessionKeyOf(now.owner) ?? null) !== (had ?? null)) return sendJson(res, 200, { artifact: this.artifactView(now, req), delivered: [] } satisfies AssignArtifactResult);
          this.harnesses.remember(owner);
          this.harnesses.startHookTurn(owner, record.id);
          // The turn that was just started takes what waits: no second nudge for it.
          this.wake.nudgedNow(owner);
          // From another session, what still waited there follows the artifact (the store's `owner` event).
          const next = this.store.update(record.id, { owner });
          this.log(`audit: assigned ${record.id} to the session ${key}, woken through ${app}'s command line${from}, asked by ${this.askedBy(req, name)}`);
          const moved = this.wake.handOff(record.id, owner, 'assign');
          const openable = this.opensAppsFor(req) ? await this.sessionOpener.warm(owner) : null;
          const answer: AssignArtifactResult = { artifact: this.artifactView(next, req, { sessionInfo: true, openable }), delivered: moved.map(() => ({ via: 'inbox' })) };
          return sendJson(res, 200, answer);
        }
        const owner: SessionRef = { harness: live.ref.harness, session: live.ref.session, workspace: live.ref.workspace ?? this.harnesses.workspaceOf(live.ref) };
        const next = this.store.update(record.id, { owner });
        this.log(`audit: assigned ${record.id} to the session ${key}${from}, asked by ${this.askedBy(req, name)}`);
        this.wake.handOff(record.id, owner, 'assign');
        const delivered = (await this.wake.deliverWaiting(record.id, owner)).map((r) => ({ via: r.via, ...(r.status ? { status: r.status } : {}) }));
        const answer: AssignArtifactResult = { artifact: this.artifactView(next, req), delivered };
        return sendJson(res, 200, answer);
      }
      case R.start: {
        // The person has a connected app start a new session for an artifact nobody owns (the Ask pane's "New session
        // in <App>"). Theirs to decide, as artifacts.assign: not from another origin, not from inside a session.
        const refusal =
          this.originRefusal(req, name) ??
          (req.headers['x-open-artifacts-agent'] ? 'Starting a session for an artifact is for the person to decide: they pick the app in the Ask pane of its page.' : null);
        if (refusal) {
          req.resume();
          return sendJson(res, 403, { code: 'not_granted', message: refusal });
        }
        const body = await readJsonBody<StartSessionRequest & { url?: string }>(req);
        const record = this.store.require(body.id ?? body.url);
        // The session that has it now, if any: it leaves that one only when the person said so (`move`).
        const had = sessionKeyOf(record.owner);
        if (had && body.move !== true) {
          throw new OpenArtifactsError('conflict', `${record.id} belongs to the session ${had} already.`, {
            fix: 'A session is only started for an artifact no session owns. The person moves it by picking a new session in the Ask pane of its page (move: true); a session takes it with Artifact {action: "adopt", url}.',
          });
        }
        const from = had ? `, moved from ${had}` : '';
        const adapterId = typeof body.adapter === 'string' ? body.adapter : '';
        const noStarter = (): OpenArtifactsError =>
          new OpenArtifactsError('not_found', `No connected app ${adapterId || '(none given)'} can start a session now.`, {
            fix: `Pick one of the adapters ${R.harnesses} lists with caps.sessions.start (its id).`,
          });
        // Either a connected adapter that starts sessions (`session.start`), an app the daemon starts itself with
        // the command its profile names (`profile:<harness>`, session-starter.ts), or an agent of an app that hosts
        // several, started with that app's command line (`host:<host>:<agent>`, host-starters.ts). An app that can only
        // be opened with the message filled in (`link:<harness>:<link>`, app-links.ts) goes its own way.
        if (adapterId.startsWith(LINK_STARTER_PREFIX)) return sendJson(res, 200, await this.startByLink(req, record, adapterId, body, noStarter));
        const hosted = hostStarterOf(adapterId);
        const profiled = hosted ? null : profileStarterHarness(adapterId);
        const starter = adapterId && !profiled && !hosted ? this.harnesses.sessionStarter(adapterId) : null;
        const profileStart = profiled ? startOf(profiled, (line) => this.log(line)) : null;
        const hostOffers = hosted ? await this.hostStarters.offered(adapterId) : false;
        const startHarness = hosted ? (hostOffers ? `${hosted.host}:${hosted.agent}` : null) : profiled ? (profileStart ? profiled : null) : (starter?.harness ?? null);
        if (!startHarness) throw noStarter();
        const app = hosted ? this.hostStarters.titleOf(adapterId) : (this.harnesses.titleOf(startHarness) ?? startHarness);
        // The model and the reasoning effort the person picked from `harnesses.models`. Only their shape is checked
        // here. Whether the app still offers that model is the adapter's to check, which refuses one it does not know
        // (`started: false` or an error): the daemon does not ask it for its list a second time.
        const picked = (field: 'model' | 'effort'): string => {
          const value = body[field];
          if (value === undefined || value === null) return '';
          if (typeof value !== 'string' || value.trim().length > SESSION_MODEL_TEXT_MAX) {
            throw new OpenArtifactsError('invalid_argument', `${field}: an id ${R.sessionModels} lists, at most ${SESSION_MODEL_TEXT_MAX} characters.`);
          }
          return value.trim();
        };
        const model = picked('model');
        const effort = picked('effort');
        if (effort && !model) throw new OpenArtifactsError('invalid_argument', 'effort goes with model: it is one of the efforts that model offers.', { fix: 'Send model too, or leave effort out.' });
        // Whether an app the daemon starts itself offers the model is checked when it starts (`startByProfile`): the
        // running app may be asked for its list.
        if (profileStart && effort) {
          throw new OpenArtifactsError('invalid_argument', `${app} takes a model, not a reasoning effort.`, {
            fix: `Pick a model ${R.sessionModels}?adapter=${adapterId} lists, without an effort, or leave both out: the session then runs on the app's default.`,
          });
        }
        if (model && starter && starter.caps.sessions?.models !== true) {
          throw new OpenArtifactsError('invalid_argument', `${app} does not offer a choice of model (its adapter does not declare caps.sessions.models).`, {
            fix: `Leave model and effort out: the session then runs on the app's default. A model is one ${R.sessionModels}?adapter=${adapterId} lists.`,
          });
        }
        const on = model ? `, on the model ${JSON.stringify(model)}${effort ? ` with the effort ${JSON.stringify(effort)}` : ''}` : '';
        const view = this.artifactView(record, req);
        const release = body.release === true;
        const prompt = handOverPrompt(record, view.typeTitle, this.bootOf(record).empty);
        const takeOver = release ? `${prompt} ${COMMENT_FOLLOWS}` : prompt;
        // What the person typed, then how to take the artifact over (unless their text names the artifact already,
        // as the prompt of an empty artifact does); nothing typed: the take-over prompt alone.
        const typed = body.text === undefined || body.text === null ? '' : askRequestText(body.text);
        // The request the person made on the type's start form, while it waits for a session: the new session's first
        // words (start-request.ts), before anything typed now. Taken out of the inbox once the session started.
        const first = had ? null : waitingStartRequest(this.inbox, record.id);
        const asked = [first?.text, typed].filter(Boolean).join('\n\n');
        // The images the person attached: named after their words, before how to take the artifact over.
        const attachments = askAttachments(record.root, body.attachments);
        const words = attachments.length ? [asked, attachmentLines(attachments).join('\n')].filter(Boolean).join('\n\n') : asked;
        // What the daemon adds to a start form's request (start-request.ts) comes after the person's words.
        const said = [words, first?.note].filter(Boolean).join('\n\n');
        const text = !said ? takeOver : typed.includes(view.url) ? said : `${said}\n\n${takeOver}`;
        const started = hosted
          ? await this.startByHost(adapterId, startHarness, app, record, { text, ...(model ? { model } : {}), ...(model && effort ? { effort } : {}) })
          : profileStart
          ? await this.startByProfile(startHarness, app, { text, ...(model ? { model } : {}), title: record.title })
          : await this.harnesses.startSession(adapterId, { text, artifact: { id: record.id, url: view.url, title: record.title, type: record.type, root: record.root }, ...(model ? { model } : {}), ...(model && effort ? { effort } : {}) }).catch((error: unknown) => {
          // No answer in time, the app went away, or its adapter answered an error: said as what the person can act on.
          const { code, message } = errorBody(error);
          this.log(`start ${record.id}: session.start on ${startHarness} failed (${code}): ${message}`);
          if (code === 'timeout') {
            throw new OpenArtifactsError('timeout', `${app} did not answer in ${Math.round(SESSION_START_TIMEOUT_MS / 1000)} seconds, so it is not known whether it started a session.`, {
              fix: 'Look in the app: a session that did start takes the artifact over by itself. Otherwise try again.',
              status: 504,
            });
          }
          if (code === 'disconnected') throw new OpenArtifactsError('disconnected', `${app} disconnected before it started a session.`, { fix: 'Open the app and try again.', status: 502 });
          throw new OpenArtifactsError('unavailable', `${app} could not start a session: ${message}`, { status: 502 });
        });
        // The adapter went away between the check and the call.
        if (!started) throw noStarter();
        const { harness, result } = started;
        if (!result.started) {
          throw new OpenArtifactsError('unavailable', `${app} did not start a session.`, { fix: 'Try again, or start a session in the app yourself and hand the artifact to it.', status: 502 });
        }
        markAskAttachmentsSent(attachments);
        // The start request went in the session's first words: it no longer waits (the ledger hears who has it, or, with
        // no session id yet, that it went into a conversation).
        if (first && takeStartRequest(this.inbox, first.message)) {
          if (result.session) this.requests.taken([first.message], sessionKeyOf({ harness, session: result.session, workspace: null })!);
          else this.requests.drafted([first.message]);
        }
        // Meanwhile a session may have taken it (it adopted or wrote it, perhaps the new one itself): it stays with that one.
        const now = this.store.require(record.id);
        const taken = now.owner && sessionKeyOf(now.owner) && sessionKeyOf(now.owner) !== had ? now.owner : null;
        if (!result.session || taken) {
          // No id yet: the new session takes the artifact over itself (its first message says to call adopt).
          const mine = !!taken && taken.harness === harness && taken.session === result.session;
          if (mine && taken) {
            this.harnesses.startHookTurn(taken, record.id);
            if (sessionInfoOf(harness)) {
              const pickedModel = model ? await sessionModelInfo(harness, model).catch(() => ({})) : {};
              this.harnesses.infos.seed(taken, { title: record.title, ...pickedModel, ...(effort ? { effort } : {}) });
            }
          }
          this.log(`audit: started a session of ${harness} for ${record.id}${result.session ? ` (${result.session})` : ''}${on}, asked by ${this.askedBy(req, name)}`);
          // Not said which: what the person sends next waits for it, not for the session it left.
          const next = release && !taken ? this.released(now, had, { id: adapterId, title: app, at: new Date().toISOString(), started: true }) : now;
          const openable = this.opensAppsFor(req) && next.owner ? await this.sessionOpener.warm(next.owner) : null;
          const answer: StartSessionResult = { artifact: this.artifactView(next, req, { sessionInfo: true, openable }), started: true, ...(mine && result.session ? { session: result.session } : {}) };
          return sendJson(res, 200, answer);
        }
        const ref: SessionRef = { harness, session: result.session, workspace: result.workspace ?? null };
        const owner: SessionRef = { ...ref, workspace: ref.workspace ?? this.harnesses.workspaceOf(ref) };
        // Seen now: until the app attaches it, the session counts as there and actively running this turn.
        this.harnesses.remember(owner);
        this.harnesses.startHookTurn(owner, record.id);
        if (sessionInfoOf(harness)) {
          const pickedModel = model ? await sessionModelInfo(harness, model).catch(() => ({})) : {};
          this.harnesses.infos.seed(owner, { title: record.title, ...pickedModel, ...(effort ? { effort } : {}) });
        }
        const next = this.store.update(record.id, { owner });
        this.log(`audit: started the session ${sessionKeyOf(owner)} for ${record.id}, now its owner${on}${from}, asked by ${this.askedBy(req, name)}`);
        this.wake.handOff(record.id, owner, 'assign');
        await this.wake.deliverWaiting(record.id, owner);
        const openable = this.opensAppsFor(req) ? await this.sessionOpener.warm(owner) : null;
        const answer: StartSessionResult = { artifact: this.artifactView(next, req, { sessionInfo: true, openable }), started: true, session: result.session };
        return sendJson(res, 200, answer);
      }
      case R.openSession: {
        // Opens the artifact's owner session (or activates its app) on this computer: the person's call only.
        if (get) throw new OpenArtifactsError('invalid_argument', `${R.openSession} is a POST.`);
        const refusal =
          this.originRefusal(req, name) ??
          (req.headers['x-open-artifacts-agent'] ? 'Opening an app is for the person to decide.' : null);
        if (refusal) {
          req.resume();
          return sendJson(res, 403, { code: 'not_granted', message: refusal });
        }
        if (!this.opensAppsFor(req)) {
          req.resume();
          return sendJson(res, 403, { code: 'not_granted', message: 'Opening a session is only available on this computer.' });
        }
        const body = await readJsonBody<OpenSessionRequest & { url?: string }>(req);
        const record = this.store.require(body.id ?? body.url);
        if (!record.owner) {
          throw new OpenArtifactsError('conflict', `${record.id} has no owner session to open.`);
        }
        const app = this.harnesses.titleOf(record.owner.harness) ?? record.owner.harness;
        const out = await this.sessionOpener.open(record.owner);
        if (!out.opened) {
          throw new OpenArtifactsError('unavailable', `Could not open ${app}: ${out.reason}.`, { status: 502 });
        }
        this.log(`audit: opened ${out.mode} for ${record.id} (${sessionKeyOf(record.owner) ?? record.owner.harness}), asked by ${this.askedBy(req, name)}`);
        const answer: OpenSessionResult = { opened: true, mode: out.mode };
        return sendJson(res, 200, answer);
      }
      case R.update: {
        const body = await readJsonBody<UpdateArtifactRequest & { url: string }>(req);
        const record = this.store.require(body.id ?? body.url);
        if (body.title !== undefined) {
          await this.titles.rename(record.id, body.title);
          this.contentStamps.delete(record.root);
        }
        const updated = typeof body.pinned === 'boolean'
          ? this.store.update(record.id, { pinnedAt: body.pinned ? new Date().toISOString() : null })
          : this.store.require(record.id);
        return sendJson(res, 200, this.artifactView(updated, req));
      }
      case R.folders: {
        const answer: FoldersResponse = { folders: this.folders.views(), limits: { ...FOLDER_LIMITS } };
        return sendJson(res, 200, answer);
      }
      case R.designSystemsDefault: {
        if (get) {
          const answer: DesignSystemDefaultResponse = { you: this.designDefaults.chosen() };
          return sendJson(res, 200, answer);
        }
        // The person's own choice: an agent's session reads it (Artifact list marks it) but does not make it.
        if (req.headers['x-open-artifacts-agent']) {
          throw new OpenArtifactsError('not_granted', 'Choosing a default design system is for the person: they use the menu of the design system in the library.', { status: 403 });
        }
        const body = await readJsonBody<DesignSystemDefaultRequest>(req);
        if (body.level !== 'you') throw new OpenArtifactsError('invalid_argument', "level is 'you': this computer's library has no site default.");
        if (typeof body.on !== 'boolean') throw new OpenArtifactsError('invalid_argument', 'on is true or false.');
        const record = this.store.require(body.id);
        if (record.type !== DESIGN_SYSTEM_TYPE) throw new OpenArtifactsError(DESIGN_SYSTEM_ERRORS.invalid, 'Only a design system can be a default design system.', { status: 400 });
        const was = this.designDefaults.chosen();
        if (body.on && was !== record.id) this.designDefaults.choose(record.id);
        else if (!body.on && was === record.id) this.designDefaults.choose(null);
        const now = this.designDefaults.chosen();
        if (now !== was) {
          this.log(`audit: ${now ? `made ${now} the default design system` : 'left no default design system'}${was ? ` (was ${was})` : ''}`);
          for (const id of new Set([was, now])) if (id) this.broadcast({ type: 'artifacts/changed', id });
        }
        const answer: DesignSystemDefaultResponse = { you: now };
        return sendJson(res, 200, answer);
      }
      case R.foldersCreate: {
        if (get) throw new OpenArtifactsError('invalid_argument', `${R.foldersCreate} is a write (POST).`, { status: 405 });
        const body = await readJsonBody<CreateFolderRequest>(req);
        const parentId = typeof body.parentId === 'string' && body.parentId ? body.parentId : null;
        const caller = this.folderCaller(req);
        const source = checkedSource(body.source);
        this.folderShares.checkFollow(body.follow, { agent: this.agentDenied(req, 'folder-follow') });
        // Checked before the folder is made: a wrong id makes nothing.
        const filed = this.folderShares.artifactsToFile(body.artifacts, source);
        const record = this.folders.create(body.name, parentId, {
          ...(body.description !== undefined ? { description: body.description } : {}),
          ...(source ? { source } : {}),
          ...(body.follow !== undefined ? { follow: body.follow } : {}),
        });
        if (filed.length) this.folderShares.fileInto(record.id, filed);
        this.folderShares.personChanged([parentId], caller);
        const answer: FolderResponse = { folder: this.folders.view(this.folders.get(record.id) ?? record) };
        return sendJson(res, 201, answer);
      }
      case R.foldersUpdate: {
        if (get) throw new OpenArtifactsError('invalid_argument', `${R.foldersUpdate} is a write (POST).`, { status: 405 });
        const body = await readJsonBody<UpdateFolderRequest>(req);
        const caller = this.folderCaller(req);
        if (body.follow !== undefined) this.folderShares.checkFollow(body.follow, { agent: this.agentDenied(req, 'folder-follow') });
        // A folder's design system is the person's choice, as their own default is: an agent's session reads it only.
        if (body.designSystem !== undefined && req.headers['x-open-artifacts-agent']) {
          throw new OpenArtifactsError('not_granted', "Choosing a folder's design system is for the person: they use the folder's menu in the library.", { status: 403 });
        }
        const record = this.folders.update(
          String(body.id ?? ''),
          { name: body.name, pinned: body.pinned, description: body.description, home: body.home, follow: body.follow, designSystem: body.designSystem },
          body.etag,
        );
        this.folderShares.personChanged([record.id], caller);
        const answer: FolderResponse = { folder: this.folders.view(record) };
        return sendJson(res, 200, answer);
      }
      case R.foldersDelete: {
        if (get) throw new OpenArtifactsError('invalid_argument', `${R.foldersDelete} is a write (POST).`, { status: 405 });
        const body = await readJsonBody<DeleteFolderRequest>(req);
        const parentId = this.folders.get(String(body.id ?? ''))?.parentId ?? null;
        const done = this.folders.remove(String(body.id ?? ''), { etag: body.etag, contents: body.contents });
        this.folderShares.personChanged([parentId], this.folderCaller(req));
        return sendJson(res, 200, done);
      }
      case R.foldersMove: {
        if (get) throw new OpenArtifactsError('invalid_argument', `${R.foldersMove} is a write (POST).`, { status: 405 });
        const body = await readJsonBody<MoveToFolderRequest>(req);
        if (body.kind !== 'artifact' && body.kind !== 'folder') throw new OpenArtifactsError('invalid_argument', "kind: 'artifact' or 'folder'.");
        const to = typeof body.to === 'string' && body.to ? body.to : null;
        const from = body.from === undefined ? undefined : typeof body.from === 'string' && body.from ? body.from : null;
        if (body.publish !== undefined && typeof body.publish !== 'boolean') throw new OpenArtifactsError('invalid_argument', 'publish: true or false.');
        const caller = this.folderCaller(req);
        const what = body.kind === 'artifact' ? { kind: 'artifact' as const, id: this.store.require(body.id).id } : { kind: 'folder' as const, id: String(body.id ?? '') };
        const place = (): string | null =>
          what.kind === 'artifact' ? this.folders.liveId(this.store.get(what.id)?.folderId) : (this.folders.get(what.id)?.parentId ?? null);
        const before = place();
        // The person's move into or out of a shared folder is previewed first; an agent's only moves (what joins waits).
        let shares: ReturnType<FolderShares['moveShares']> | null = null;
        if (!caller.agent) {
          const preview = this.folderShares.movePreview(what, to);
          if (preview) {
            // What a shared folder holds is a sharing decision: only from the command line or this daemon's own pages.
            const refusal = this.originRefusal(req, name);
            if (refusal) return sendJson(res, 403, { code: 'not_granted', message: refusal });
            if (body.confirm !== preview.digest) {
              const stale = typeof body.confirm === 'string' && body.confirm !== '';
              const names = (preview.sites ?? []).map((site) => site.name).join(', ') || 'a site';
              return sendJson(res, 409, {
                code: stale ? FOLDER_ERRORS.movePreviewStale : FOLDER_ERRORS.movePreviewRequired,
                message: stale
                  ? `What this move changes on ${names} is not what was confirmed any more: confirm the preview again.`
                  : `This move changes what is shared on ${names}: confirm the preview (confirm: its digest).`,
                preview,
              });
            }
            shares = this.folderShares.moveShares(what, to);
          }
        }
        let answer: MoveToFolderResult;
        if (what.kind === 'artifact') {
          const { artifact } = this.folders.moveArtifact(what.id, to, from);
          answer = { kind: 'artifact', id: artifact.id, folderId: this.folders.liveId(artifact.folderId) };
        } else {
          const { folder } = this.folders.move(what.id, to, from);
          const view = this.folders.view(folder);
          answer = { kind: 'folder', id: folder.id, folderId: view.parentId, folder: view };
        }
        if (shares) {
          this.log(`audit: moved the ${what.kind} ${what.id} ${to === null ? 'to the top level' : `into the folder ${to}`} (shared on ${[...new Set([...shares.gains, ...shares.loses].map((over) => over.site))].join(', ')}${body.publish === true ? ', sent now' : ''}), asked by ${this.askedBy(req, name)}`);
          this.folderShares.moved(what, shares, body.publish === true, [before, to]);
        } else this.folderShares.personChanged([before, to], caller);
        return sendJson(res, 200, answer);
      }
      case R.foldersSuggestions:
        return sendJson(res, 200, this.folderShares.suggestions(url.searchParams.get('id')));
      case R.foldersSuggestionsDismiss: {
        if (get) throw new OpenArtifactsError('invalid_argument', `${R.foldersSuggestionsDismiss} is a write (POST).`, { status: 405 });
        return sendJson(res, 200, this.folderShares.dismiss(await readJsonBody<Record<string, unknown>>(req)));
      }
      case R.foldersShareFacts:
      case R.foldersShareStatus:
      case R.foldersShare:
      case R.foldersShareSettings:
      case R.foldersShareStop:
      case R.foldersShareExclude:
        return this.folderSharesCall(req, res, name, url, get);
      case R.duplicate: {
        const body = await readJsonBody<{ id: string; url: string; name?: string }>(req);
        return sendJson(res, 201, this.artifactView(await this.duplicate(this.store.require(body.id ?? body.url), body.name)));
      }
      case R.delete: {
        const body = await readJsonBody<{ id: string; url: string }>(req);
        const record = this.store.require(body.id ?? body.url);
        // Where it is read: its own link (also when it was shared through a shared folder).
        const link = this.shares.snapshotLink(record);
        this.store.remove(record.id);
        // Deleting is undone by restoring the record: a share to the web stays live, and the answer says where it stops.
        const shared = record.share && link ? { webShare: { url: link, manage: webShareAccountUrl(record.share.endpoint) } } : {};
        if (record.share) this.log(`share: ${record.id} was deleted here; its share ${link} stays live until the person stops it`);
        return sendJson(res, 200, { deleted: record.id, folderKept: record.root, ...shared });
      }
      case R.attach: {
        // An image the person adds to a message in the Ask pane: theirs to send, from this daemon's Shell (or the
        // CLI's token), not from another origin and not from inside a session. Kept in the artifact's agent channel.
        if (get) throw new OpenArtifactsError('invalid_argument', `${name} is a POST.`, { status: 405 });
        const refusal =
          this.originRefusal(req, name) ??
          (req.headers['x-open-artifacts-agent'] ? 'Images for the Ask pane are the person\'s to add: they add them in the Ask pane of the artifact\'s page.' : null);
        if (refusal) {
          req.resume();
          return sendJson(res, 403, { code: 'not_granted', message: refusal });
        }
        const record = this.store.require(url.searchParams.get('id') ?? url.searchParams.get('url'));
        const declared = Number(req.headers['content-length']);
        if (Number.isFinite(declared) && declared > ASK_ATTACHMENT_BYTES) {
          req.resume();
          throw new OpenArtifactsError('too_large', `An image is at most ${ASK_ATTACHMENT_BYTES / 1_000_000} MB.`, { status: 413 });
        }
        const bytes = await readBody(req, ASK_ATTACHMENT_BYTES).catch((error: unknown) => {
          throw error instanceof OpenArtifactsError && error.code === 'too_large' ? new OpenArtifactsError('too_large', `An image is at most ${ASK_ATTACHMENT_BYTES / 1_000_000} MB.`, { status: 413 }) : error;
        });
        const kept = saveAskAttachment(record.root, url.searchParams.get('name'), bytes);
        this.log(`audit: kept the image ${kept.attachment} (${kept.type}, ${kept.size} bytes) for a message about ${record.id}, asked by ${this.askedBy(req, name)}`);
        return sendJson(res, 200, kept);
      }
      case R.source: {
        // A file the person added on the type's start form: theirs, from this daemon's pages (or the CLI's token), not
        // from another origin and not from inside a session (an agent writes its files itself). Into `sources/`.
        if (get) throw new OpenArtifactsError('invalid_argument', `${name} is a POST.`, { status: 405 });
        const refusal =
          this.originRefusal(req, name) ??
          (req.headers['x-open-artifacts-agent'] ? "The start form's files are the person's to add: they add them on the form." : null);
        if (refusal) {
          req.resume();
          return sendJson(res, 403, { code: 'not_granted', message: refusal });
        }
        const record = this.store.require(url.searchParams.get('id') ?? url.searchParams.get('url'));
        const most = `A file is at most ${START_FILE_LIMITS.bytes / 1024 / 1024} MB.`;
        const fix = "Add a smaller file, or copy it into the artifact's sources/ folder yourself.";
        const declared = Number(req.headers['content-length']);
        if (Number.isFinite(declared) && declared > START_FILE_LIMITS.bytes) {
          req.resume();
          throw new OpenArtifactsError('too_large', most, { status: 413, fix });
        }
        const bytes = await readBody(req, START_FILE_LIMITS.bytes).catch((error: unknown) => {
          throw error instanceof OpenArtifactsError && error.code === 'too_large' ? new OpenArtifactsError('too_large', most, { status: 413, fix }) : error;
        });
        const kept = saveStartFile(this.store.authorizedRoot(record), url.searchParams.get('name'), bytes);
        this.log(`audit: kept ${kept.path} (${kept.size} bytes) in ${record.id} from its start form, asked by ${this.askedBy(req, name)}`);
        this.broadcast({ type: 'artifacts/changed', id: record.id, paths: [kept.path] });
        return sendJson(res, 200, kept);
      }
      case R.ask: {
        const body = await readJsonBody<AskRequest & { url: string }>(req);
        const record = this.store.require(body.id ?? body.url);
        const text = askRequestText(body.text);
        // The images it names: this artifact's, kept by artifacts.attach.
        const attachments = askAttachments(record.root, body.attachments);
        // Only a hand-over with this artifact's own prompt can leave the prompt out of the person's words.
        let userText = text;
        if (typeof body.userText === 'string') {
          const brief = body.userText.trim();
          const typeTitle = this.typeOf(record)?.title ?? record.type;
          // The page's own prompt: the start form's, while its request waits (bootOf), else the empty artifact's.
          const prompt = !record.owner && waitingStartRequest(this.inbox, record.id) ? startedTakeOverPrompt(record, typeTitle) : takeOverPrompt(record, typeTitle);
          if (text === (brief ? `${brief}\n\n${prompt}` : prompt)) userText = brief;
        }
        const result = await this.wake.ask(record.id, text, typeof body.label === 'string' ? body.label : undefined, userText, attachments);
        markAskAttachmentsSent(attachments);
        return sendJson(res, 200, result);
      }
      case R.adopt: {
        const body = await readJsonBody<Record<string, unknown> & { caller?: Partial<SessionRef> }>(req);
        const { caller, ...args } = body;
        const result = await this.tools.call('Artifact', { ...args, action: 'adopt' }, caller ?? {});
        return sendJson(res, result.error ? statusOf(new OpenArtifactsError(result.error.code, result.error.message)) : 200, result);
      }
      case R.tools: {
        // For an adapter without a WebSocket: the tools' schemas and the always-on note.
        const workspace = url.searchParams.get('workspace') || undefined;
        return sendJson(res, 200, { tools: this.tools.definitions(workspace), instructions: this.tools.instructions(workspace) });
      }
      case 'tools.call': {
        // `take: false` (the command line): what waits stays for the session's hooks, when it runs any.
        const body = await readJsonBody<{ name: string; arguments: Record<string, unknown>; caller: Partial<SessionRef>; take?: boolean }>(req);
        const key = sessionKeyOf({ harness: body.caller?.harness ?? 'unknown', session: body.caller?.session ?? null, workspace: body.caller?.workspace ?? null });
        const messages = body.take !== false || !key || !this.turnHooks.has(key);
        return sendJson(res, 200, await this.tools.call(String(body.name ?? ''), body.arguments ?? {}, body.caller ?? {}, { messages }));
      }
      case 'hook': {
        // A harness hook (`open-artifacts hook <event>`): remember the session and its processes, hand it what waited
        // (unless `take: false`: a later hook of the same turn hands it over).
        const body = await readJsonBody<{
          harness: string;
          session: string;
          workspace: string;
          pids: number[];
          take?: boolean;
          event?: string;
          orca?: { pane?: unknown };
          reply?: unknown;
        }>(req);
        const ref: SessionRef = { harness: String(body.harness ?? 'mcp'), session: body.session || null, workspace: body.workspace || null };
        // Antigravity subagents (browser, image-generator, research) fire hooks under the same language server; skip
        // them so they neither taint the shared PID, pollute recent sessions, collide with their parent's active turn,
        // nor drain its workspace inbox.
        if (ref.harness === 'antigravity' && ref.session && (await this.isAntigravitySubagent(ref.session))) {
          return sendJson(res, 200, { messages: [] });
        }
        for (const pid of Array.isArray(body.pids) ? body.pids : []) this.harnesses.registerPid(Number(pid), ref);
        // The Orca pane the agent runs in (`ORCA_PANE_KEY`), where a line wakes it (`orca-wake.ts`); a hook that names
        // none says the session is not in Orca now.
        const pane = orcaPaneKey(body.orca && typeof body.orca === 'object' ? body.orca.pane : null);
        const activeTurnEvent = body.event === 'SessionStart' || body.event === 'UserPromptSubmit' || (body.event === 'Stop' && body.take !== false);
        this.harnesses.remember(ref, { orca: pane ? { pane } : null, ...(activeTurnEvent ? { stoppedAt: null } : {}) });
        // Learn now which Orca that is (a server's person is elsewhere), before a page or a message needs it.
        if (pane) void this.orcaKind.read(ref.workspace && isAbsolute(ref.workspace) && existsSync(ref.workspace) ? ref.workspace : undefined);
        const keys = [sessionKeyOf(ref), sessionKeyOf({ harness: ref.harness, session: null, workspace: ref.workspace })].filter((k): k is string => !!k);
        // Start or refresh the hook turn before taking the inbox so wakes taken here mark their artifacts at work.
        if (body.event === 'UserPromptSubmit' || (body.event === 'Stop' && body.take !== false)) this.harnesses.hookRunning(keys);
        if (body.event === 'UserPromptSubmit' || body.event === 'Stop') for (const key of keys) this.turnHooks.add(key);
        const messages = body.take === false ? [] : [...new Set(keys)].flatMap((key) => this.inbox.take(key)).map((m) => m.text);
        // The hook that runs when the agent stops, with nothing to hand over: the session's turn ended, and what it
        // took is done. One that hands messages over continues the turn with them.
        if (body.event === 'Stop') {
          for (const key of keys) this.stopHooks.add(key);
          if (!messages.length) {
            this.requests.turnEnded(keys, typeof body.reply === 'string' ? body.reply : null);
            for (const key of keys) this.idleWaits.turnEnded(key);
            this.harnesses.hookStopped(keys);
            this.replicaTriggers.turnEnded(keys);
          }
        }
        return sendJson(res, 200, { messages });
      }
      case 'session.idle': {
        // A background hook of an idle session waits for messages (`open-artifacts watch --rewake`, idle-wait.ts): answers
        // once some wait in its inbox, without taking them, with the artifacts they come from. `end: 'none'` for a
        // session that owns no artifact: nothing can come for it. `again`: the same hook goes on after its time was up.
        const body = await readJsonBody<{ harness?: string; session?: string; timeoutMs?: number; again?: boolean }>(req);
        const key = typeof body.session === 'string' && body.session ? sessionKeyOf({ harness: String(body.harness ?? 'mcp'), session: body.session, workspace: null }) : null;
        if (!key || (!this.inbox.count(key) && !this.store.list().some((record) => sessionKeyOf(record.owner) === key))) return sendJson(res, 200, { end: 'none' });
        if (body.again !== true) this.log(`idle ${key}: a background hook waits`);
        const abort = new AbortController();
        res.on('close', () => abort.abort());
        const end = await this.idleWaits.wait(key, Math.min(Math.max(Number(body.timeoutMs) || 0, 1000), 240_000), abort.signal);
        const ids = end === 'messages' ? [...new Set(this.inbox.peek(key).flatMap((message) => (message.artifactId ? [message.artifactId] : [])))] : [];
        const artifacts = ids.flatMap((id) => {
          const record = this.store.get(id);
          return record ? [{ url: artifactUrl(id), title: record.title }] : [];
        });
        if (end === 'messages') this.log(`idle ${key}: its background hook starts a turn`);
        return sendJson(res, 200, { end, artifacts });
      }
      case 'session.resolve': {
        // Which session a hook registered for these processes (an MCP bridge asks for its own, to watch its wakes).
        const body = await readJsonBody<{ pids?: number[]; harness?: string; workspace?: string | null }>(req);
        const pids = (Array.isArray(body.pids) ? body.pids : []).map(Number).filter((n) => n > 1);
        const harness = typeof body.harness === 'string' ? body.harness : undefined;
        const workspace = typeof body.workspace === 'string' && body.workspace ? body.workspace : null;
        const session = bridgeSession(this.harnesses, pids, harness, workspace);
        return sendJson(res, 200, { session });
      }
      case 'remotes':
        return sendJson(res, 200, { remotes: this.link.status().map((remote) => ({ ...remote, artifacts: remote.artifacts.map((artifact) => this.copyStanding(artifact)) })), cloud: this.link.cloudStatus(), ...(this.link.presetProblem ? { presetProblem: this.link.presetProblem } : {}) });
      case 'cloud.settings': {
        // A person's choice (the CLI's `remote default` / `remote auto`, the Share panel): never an agent tool.
        const body = await readJsonBody<{ default: string | null; publish: 'auto' | 'manual' }>(req);
        const patch: { default?: string | null; publish?: 'auto' | 'manual' } = {};
        if (body.default === null || typeof body.default === 'string') patch.default = body.default || null;
        if (body.publish !== undefined) patch.publish = body.publish;
        const cloud = this.link.setCloud(patch);
        const said = [
          ...(patch.default !== undefined ? [patch.default ? `default site ${patch.default}` : 'no default site'] : []),
          ...(patch.publish ? [`automatic publishing ${patch.publish === 'auto' ? 'on' : 'off'}`] : []),
        ];
        if (said.length) this.log(`audit: ${said.join(', ')}, asked by ${this.askedBy(req, name)}`);
        return sendJson(res, 200, { cloud });
      }
      case 'remotes.add': {
        // Starts a device sign-in; the daemon polls the host. `remotes.add.wait` reports how it ends.
        // `browse: false`: the Shell shows the approval link itself, so no browser window is opened here.
        // `insecureHttp`: plain http to a host that is not on a private network (`remote add --insecure-http`).
        const body = await readJsonBody<{ name: string; host: string; browse: boolean; insecureHttp: boolean }>(req);
        const started = await this.link.signIn(String(body.name ?? ''), body.host, { browse: body.browse !== false, insecureHttp: body.insecureHttp === true });
        this.log(`audit: connecting the site ${String(body.name ?? '')} (${started.host}${body.insecureHttp === true ? ', --insecure-http' : ''}), asked by ${this.askedBy(req, name)}`);
        return sendJson(res, 200, started);
      }
      case 'remotes.add.cancel': {
        // The person cancelled the sign-in (the Share panel's Cancel): the daemon stops polling the host.
        const body = await readJsonBody<{ name: string }>(req);
        return sendJson(res, 200, this.link.cancelSignIn(String(body.name ?? '')));
      }
      case 'remotes.add.wait': {
        const body = await readJsonBody<{ name: string; ms: number }>(req);
        const ms = Math.min(Math.max(Number(body.ms) || 25_000, 0), 60_000);
        return sendJson(res, 200, await this.link.signInResult(String(body.name ?? ''), ms));
      }
      case 'remotes.remove': {
        const body = await readJsonBody<{ name: string; force: boolean }>(req);
        const removed = this.link.removeRemote(String(body.name ?? ''), body.force === true);
        this.log(`audit: removed the site ${removed.removed}${removed.unlinked.length ? ` (left local only: ${removed.unlinked.join(', ')})` : ''}, asked by ${this.askedBy(req, name)}`);
        return sendJson(res, 200, removed);
      }
      case 'artifacts.publish': {
        // A person's act (the CLI or the Share panel): publishes to a remote. `data: true` is the person's word that a
        // dashboard's rows go with it (the Share panel says so before its Publish); without it a dashboard whose data
        // was not confirmed goes up without rows, and the answer's `data` says so (the CLI then asks at a terminal).
        const body = await readJsonBody<{ id: string; url: string; folder: string; remote: string; adopt: boolean; data: boolean; withType: boolean }>(req);
        const folder = typeof body.folder === 'string' && body.folder ? resolve(expandHome(body.folder)) : null;
        let record = folder ? this.store.byRoot(folder) : this.store.require(body.id ?? body.url);
        // `adopt` (the CLI's publish <folder>): a folder that holds an artifact this daemon does not know yet is added
        // first, as Artifact {action:"adopt"} would; one that holds none stays refused.
        let adopted = false;
        if (!record && folder && body.adopt === true) {
          record = await this.adoptFolder(folder);
          adopted = record !== null;
        }
        if (!record) {
          throw new OpenArtifactsError('not_found', `No artifact in ${body.folder}.`, {
            fix: `Give the artifact id, or the folder an artifact lives in. To make the folder an artifact first, adopt it with its type: open-artifacts artifact '{"action":"adopt","folder":"${folder ?? body.folder}","type_url":"open-artifacts://type/<type>"}' (open-artifacts types lists them).`,
          });
        }
        let remote = typeof body.remote === 'string' ? body.remote : '';
        // Published already and no site named: the site it is on (publishing again is how the CLI adds its data).
        if (!remote && record.remote) remote = record.remote.name;
        if (!remote) {
          // None named: the default site (`settings.cloud.default`, or the only remote).
          const names = Object.keys(this.link.remotes.list());
          const chosen = this.link.defaultRemote();
          if (!chosen) {
            throw new OpenArtifactsError('invalid_argument', names.length ? `Which remote? ${names.join(', ')}.` : 'No remote yet.', {
              fix: names.length ? 'Pass --remote <name>, or choose the default: open-artifacts remote default <name>.' : 'Add one: open-artifacts remote add <name> <https://host>.',
            });
          }
          remote = chosen;
        }
        if (this.agentDenied(req, 'publish', remote) || (body.data === true && this.agentDenied(req, 'data'))) {
          throw new OpenArtifactsError('not_granted', 'This agent session may not publish the requested content to that site.');
        }
        const already = record.remote?.name === remote;
        // `withType` (the CLI's --with-type): the artifact's own type goes to the site's catalog first.
        if (body.withType === true && this.agentDenied(req, 'type-publish')) {
          throw new OpenArtifactsError('not_granted', personDecides('Publishing a type to a site is', 'sharing', 'run open-artifacts publish <id> --with-type in their own terminal'), { status: 403 });
        }
        const next = await this.link.publish(record, remote, { withType: body.withType === true });
        const confirmsData = next.type === DATA_TYPE && body.data === true && next.dataPublish !== true;
        if (!already || confirmsData) {
          this.log(`audit: ${already ? 'confirmed the data of' : 'published'} ${next.id} to ${remote}${!already && confirmsData ? ' with its data' : ''}, asked by ${this.askedBy(req, name)}`);
        }
        if (confirmsData) void this.data.confirm(next.id, true).catch(() => undefined);
        const data = next.type === DATA_TYPE ? this.data.status(next.id) : null;
        return sendJson(res, 200, {
          url: artifactUrl(next.id),
          id: next.id,
          remote: next.remote?.name,
          view_url: next.remote?.url,
          // Where the person goes on working on it: a whole copy stays on this computer.
          ...(this.replicas.isLocal(next) ? { local_url: this.viewUrl(next.id) } : {}),
          ...(adopted ? { adopted: { type: next.type, title: next.title, root: next.root } } : {}),
          ...(data ? { data: { live: data.live, publish: data.publish || confirmsData } } : {}),
        });
      }
      case 'artifacts.data': {
        // A published dashboard's live data: how it stands; `publish` confirms (or takes back) that its data goes with
        // it; `refresh` runs its queries now. A person's act (the Share panel), never the agent's.
        const body = await readJsonBody<{ id: string; url: string; publish: boolean; refresh: boolean }>(req);
        const record = this.store.require(body.id ?? body.url);
        if (record.type !== DATA_TYPE) throw new OpenArtifactsError('invalid_argument', `${artifactUrl(record.id)} is not a Data dashboard.`);
        if (typeof body.publish === 'boolean') {
          if (body.publish !== (record.dataPublish === true)) {
            this.log(`audit: ${body.publish ? 'confirmed publishing the data of' : 'stopped publishing the data of'} ${record.id}, asked by ${this.askedBy(req, name)}`);
          }
          await this.data.confirm(record.id, body.publish);
        }
        if (body.refresh === true) {
          const fresh = this.store.require(record.id);
          if (!this.data.eligible(fresh)) throw new OpenArtifactsError('invalid_argument', fresh.remote ? 'Its data is not published: confirm publishing its data first.' : 'It is not published.');
          await this.data.refresh(record.id, { reason: 'asked here' });
        }
        return sendJson(res, 200, this.data.status(record.id));
      }
      case 'artifacts.unpublish': {
        const body = await readJsonBody<{ id: string; url: string }>(req);
        const record = this.store.require(body.id ?? body.url);
        const from = record.remote?.name;
        if (this.agentDenied(req, 'unpublish', from)) throw new OpenArtifactsError('not_granted', 'This agent session may not unpublish from that site.');
        // Nothing changed here since the last sync, nor anything new there, is lost with the site's copy.
        await this.shares.syncBeforeLeaving(record);
        const next = await this.link.unpublish(record);
        this.log(`audit: unpublished ${next.id} from ${from}, asked by ${this.askedBy(req, name)}`);
        return sendJson(res, 200, { url: artifactUrl(next.id), id: next.id, view_url: this.viewUrl(next.id) });
      }
      // `REPLICA_ROUTES.status` (GET) and `.sync` (POST) are one name.
      case REPLICA_ROUTES.sync: {
        if (get) return sendJson(res, 200, this.replicaStatusOf(this.store.require(url.searchParams.get('id'))));
        const body = await readJsonBody<{ id: string; url: string; answers: unknown }>(req);
        const record = this.store.require(body.id ?? body.url);
        this.replicaStatusOf(record);
        const answers = conflictAnswersOf(body.answers);
        const result = await this.replicas.sync(record.id, { reason: 'asked', ...(answers.length ? { answers } : {}) });
        if (answers.length) this.log(`audit: answered ${answers.slice(0, 10).map(({ path, use }) => `${path} with ${use}`).join(', ')}${answers.length > 10 ? ` and ${answers.length - 10} more` : ''} in the sync of ${record.id} with ${result.status.site}, asked by ${this.askedBy(req, name)}`);
        return sendJson(res, 200, result);
      }
      case REPLICA_ROUTES.mode: {
        if (get) throw new OpenArtifactsError('invalid_argument', `${REPLICA_ROUTES.mode} is a POST.`, { status: 405 });
        const body = await readJsonBody<{ id: string; url: string; mode: unknown }>(req);
        const record = this.store.require(body.id ?? body.url);
        const before = this.replicaStatusOf(record);
        if (body.mode !== 'local' && body.mode !== 'live') throw new OpenArtifactsError('invalid_argument', 'mode: local or live.');
        const status = await this.setReplicaMode(record.id, body.mode).catch((error: unknown) => {
          // Why this artifact cannot be a local copy is about the request, not the library's state (REPLICA_ROUTES).
          if (error instanceof OpenArtifactsError && error.code === 'unsupported') throw new OpenArtifactsError(error.code, error.message, { ...(error.fix ? { fix: error.fix } : {}), status: 400 });
          throw error;
        });
        if (status.mode !== before.mode) this.log(`audit: ${record.id} is edited on ${status.mode === 'local' ? 'this computer' : status.site} now, asked by ${this.askedBy(req, name)}`);
        return sendJson(res, 200, status);
      }
      case REPLICA_ROUTES.version: {
        if (!get) throw new OpenArtifactsError('invalid_argument', `${REPLICA_ROUTES.version} is a read (GET).`, { status: 405 });
        const record = this.store.require(url.searchParams.get('id'));
        return sendJson(res, 200, this.conflictVersion(record, url.searchParams.get('path') ?? '', url.searchParams.get('side') ?? ''));
      }
      case REPLICA_ROUTES.pull: {
        if (get) throw new OpenArtifactsError('invalid_argument', `${REPLICA_ROUTES.pull} is a POST.`, { status: 405 });
        const { link } = await readJsonBody<{ link: unknown }>(req);
        if (typeof link !== 'string' || !link.trim()) throw new OpenArtifactsError('invalid_argument', "link: the address of one of the person's own artifacts on a connected site.");
        const { id, created } = await this.replicas.pull(link.trim());
        if (created) this.log(`audit: made a local copy ${id} of a published artifact, asked by ${this.askedBy(req, name)}`);
        return sendJson(res, 200, { id, url: artifactUrl(id), view_url: this.viewUrl(id), created });
      }
      case R.runtimeStatus: {
        if (!get) throw new OpenArtifactsError('invalid_argument', `${R.runtimeStatus} is a read (GET).`);
        const refusal = this.originRefusal(req, name);
        if (refusal) throw new OpenArtifactsError('not_granted', refusal);
        return sendJson(res, 200, this.runtime.status());
      }
      case R.runtimeChangelog: {
        if (!get) throw new OpenArtifactsError('invalid_argument', `${R.runtimeChangelog} is a read (GET).`);
        const refusal = this.originRefusal(req, name);
        if (refusal) throw new OpenArtifactsError('not_granted', refusal);
        return sendJson(res, 200, await this.changelog(url.searchParams.get('upcoming') === '1'));
      }
      case R.runtimeCheck: {
        if (get) throw new OpenArtifactsError('invalid_argument', `${R.runtimeCheck} is a write (POST).`);
        const refusal = this.originRefusal(req, name);
        if (refusal) throw new OpenArtifactsError('not_granted', refusal);
        return sendJson(res, 200, await this.runtime.check());
      }
      case R.runtimeUpdate: {
        if (get) throw new OpenArtifactsError('invalid_argument', `${R.runtimeUpdate} is a write (POST).`);
        const refusal = this.originRefusal(req, name);
        if (refusal) throw new OpenArtifactsError('not_granted', refusal);
        if (this.agentDenied(req, 'runtime-update')) {
          throw new OpenArtifactsError('not_granted', personDecides('Updating the Open Artifacts runtime is', 'settings', 'use the home page or run `open-artifacts runtime update` in their own terminal'));
        }
        const body = await readJsonBody<{ version?: string }>(req);
        return sendJson(res, 200, await this.runtime.call('runtime.update', body));
      }
      case R.runtimePolicy: {
        if (get) throw new OpenArtifactsError('invalid_argument', `${R.runtimePolicy} is a write (POST).`);
        const refusal = this.originRefusal(req, name);
        if (refusal) throw new OpenArtifactsError('not_granted', refusal);
        if (this.agentDenied(req, 'runtime-policy')) {
          throw new OpenArtifactsError('not_granted', personDecides('Changing the Open Artifacts runtime update policy is', 'settings', 'use the home page or run `open-artifacts runtime policy` in their own terminal'));
        }
        const body = await readJsonBody<{ policy?: unknown }>(req);
        return sendJson(res, 200, this.runtime.setPolicy(body.policy as never));
      }
      case R.runtimeRestart: {
        if (get) throw new OpenArtifactsError('invalid_argument', `${R.runtimeRestart} is a write (POST).`);
        const refusal = this.originRefusal(req, name);
        if (refusal) throw new OpenArtifactsError('not_granted', refusal);
        if (this.agentDenied(req, 'daemon-restart')) {
          throw new OpenArtifactsError('not_granted', personDecides('Restarting the Open Artifacts daemon is', 'settings', 'use the home page or run `open-artifacts daemon restart` in their own terminal'));
        }
        const plan = this.runtime.prepareSwitchNow();
        if (!plan.restarting) return sendJson(res, 200, { restarting: false, to: null });
        let fired = false;
        const fire = () => {
          if (fired) return;
          fired = true;
          setTimeout(() => plan.run(), 25).unref();
        };
        res.once('finish', fire);
        setTimeout(fire, 150).unref();
        return sendJson(res, 200, { restarting: true, to: plan.to });
      }
      case 'session.attach':
        return sendJson(res, 200, this.harnesses.pollAttach(await this.pollBody(req), { legacyNames: this.legacyRequests.has(req) }));
      case 'session.wait': {
        const body = await this.pollBody(req);
        const abort = new AbortController();
        res.on('close', () => abort.abort());
        return sendJson(res, 200, await this.harnesses.pollWait(body, abort.signal));
      }
      case 'session.status':
        return sendJson(res, 200, this.harnesses.pollStatus(await this.pollBody(req)));
      case 'session.detach':
        return sendJson(res, 200, this.harnesses.pollDetach(await this.pollBody(req)));
      case WEB_SHARE_ROUTES.account:
      case WEB_SHARE_ROUTES.signIn:
      case WEB_SHARE_ROUTES.signInWait:
      case WEB_SHARE_ROUTES.signInCancel:
      case WEB_SHARE_ROUTES.signOut:
      case WEB_SHARE_ROUTES.status:
      case WEB_SHARE_ROUTES.facts:
      case WEB_SHARE_ROUTES.start:
      case WEB_SHARE_ROUTES.update:
      case WEB_SHARE_ROUTES.stop:
      case WEB_SHARE_ROUTES.settings:
      case WEB_SHARE_ROUTES.refresh:
      case WEB_SHARE_ROUTES.list:
        return this.webShareCall(req, res, name, url, get);
      case SITES_ROUTES.list:
      case SITES_ROUTES.probe:
      case SITES_ROUTES.add:
      case SITES_ROUTES.addWait:
      case SITES_ROUTES.addCancel:
      case SITES_ROUTES.signIn:
      case SITES_ROUTES.signOut:
      case SITES_ROUTES.remove:
      case SITES_ROUTES.setDefault:
      case SITES_ROUTES.settings:
        return this.sitesCall(req, res, name, url, get);
      case SHARES_ROUTES.get:
      case SHARES_ROUTES.facts:
      case SHARES_ROUTES.start:
      case SHARES_ROUTES.update:
      case SHARES_ROUTES.settings:
      case SHARES_ROUTES.stop:
      case SHARES_ROUTES.refresh:
      case SHARES_ROUTES.list:
        return this.sharesCall(req, res, name, url, get);
      default:
        throw new OpenArtifactsError('not_found', `No /api/open-artifacts.${name}.`);
    }
  }

  /** A polling call's body, with the harness from `X-Open-Artifacts-Harness` when the body names none. */
  private async pollBody(req: IncomingMessage): Promise<PollParams> {
    const body = (await readJsonBody<PollParams>(req)) as PollParams;
    const header = req.headers['x-open-artifacts-harness'];
    if (!body.harness && typeof header === 'string') body.harness = header;
    return body;
  }

  // ---- MCP --------------------------------------------------------------------------------------------------------

  private async mcp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const sessionHeader = req.headers['mcp-session-id'];
    const mcpSession = typeof sessionHeader === 'string' ? sessionHeader : undefined;
    const authorized = this.hasToken(req) && req.headers.origin === undefined;
    if (req.method === 'DELETE') {
      req.resume();
      if (authorized) this.mcpSampling.forget(mcpSession);
      res.writeHead(200).end();
      return;
    }
    // A client that samples opens its stream: the daemon's `sampling/createMessage` requests come down it.
    if (req.method === 'GET' && authorized && this.mcpSampling.knows(mcpSession) && String(req.headers.accept ?? '').includes('text/event-stream')) {
      req.resume();
      this.mcpSampling.open(mcpSession!, res);
      return;
    }
    if (req.method !== 'POST') {
      req.resume();
      res.writeHead(405, { Allow: 'POST' }).end();
      return;
    }
    // The bridge carries the token; a browser page cannot (it has no Authorization to give and its Origin is refused).
    if (!authorized) {
      req.resume();
      return sendJson(res, 401, { jsonrpc: '2.0', id: null, error: { code: -32001, message: 'Unauthorized: run `open-artifacts mcp`, which carries the daemon token.' } });
    }
    let body: McpMessage | McpMessage[];
    try {
      body = JSON.parse((await readBody(req)).toString('utf8')) as McpMessage | McpMessage[];
    } catch {
      return sendJson(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
    }
    const ui = uiFromRequest(req);
    // The client's answers to the daemon's own requests (sampling).
    const messages = (Array.isArray(body) ? body : [body]).filter((message) => !this.mcpSampling.answer(mcpSession, message));
    if (!messages.length) {
      res.writeHead(202).end();
      return;
    }
    body = Array.isArray(body) ? messages : messages[0]!;
    // Revision 2026-07-28: one request per POST, its headers checked against it, and no session.
    if (!Array.isArray(body) && requestEra(body, MCP_PROTOCOL_VERSIONS).era === 'modern') return this.mcpModern(req, res, body, ui);
    let sampling: string | null = null;
    const one = (message: McpMessage): Promise<McpReply | null> => {
      const caller = callerFromRequest(req, this.harnesses, message?.params?._meta, this.workspaceFoldersOnly);
      if (message?.method === 'initialize') sampling = this.mcpSampling.initialize(message, caller.harness) ?? sampling;
      return handleMcp(message, { tools: this.tools, resolvedCaller: caller, version: VERSION, ui, preview: (request, from) => this.cardPreview(request, from), origin: this.origin });
    };
    if (Array.isArray(body)) {
      const out = (await Promise.all(body.map(one))).filter((reply): reply is McpReply => reply !== null);
      if (out.length) return sendJson(res, 200, out);
      res.writeHead(202).end();
      return;
    }
    const out = await one(body);
    // A client that samples gets its own session, for its stream; the others share one.
    if (out) return sendJson(res, 200, out, { 'Mcp-Session-Id': sampling ?? (this.mcpSampling.knows(mcpSession) ? mcpSession! : 'open-artifacts') });
    res.writeHead(202).end();
  }

  /**
   * A request of revision 2026-07-28 (it names it in `_meta`): its `MCP-Protocol-Version`, `Mcp-Method` and `Mcp-Name`
   * headers must match its body (`400`, `-32020`); it gets no `Mcp-Session-Id`; an unknown method is `404`. An
   * `events/stream` is answered with a stream of its own ({@link mcpEventStream}).
   */
  private async mcpModern(req: IncomingMessage, res: ServerResponse, message: McpMessage, ui: ReturnType<typeof uiFromRequest>): Promise<void> {
    const header = (name: string): string | undefined => {
      const value = req.headers[name];
      return Array.isArray(value) ? value[0] : value;
    };
    const mismatch = modernHeaderMismatch(message, header);
    if (mismatch) return sendJson(res, 400, mcpError(MCP_MODERN_ERRORS.headerMismatch, mismatch, message.id ?? null));
    if (message.method === 'events/stream' && message.id !== undefined && message.id !== null) {
      // An unsupported revision is answered by serveMcp (-32022), as for any other method.
      const era = requestEra(message, MCP_PROTOCOL_VERSIONS);
      if (era.era === 'modern' && era.supported) return this.mcpEventStream(req, res, message);
    }
    const caller = callerFromRequest(req, this.harnesses, message.params?._meta, this.workspaceFoldersOnly);
    const out = await handleMcp(message, { tools: this.tools, resolvedCaller: caller, version: VERSION, ui, preview: (request, from) => this.cardPreview(request, from), origin: this.origin, events: this.mcpEvents });
    if (!out) {
      res.writeHead(202).end();
      return;
    }
    sendJson(res, modernHttpStatus(out), out);
  }

  /**
   * `events/stream`: a `text/event-stream` answer, one JSON-RPC message per `data:` frame, open until the client closes
   * it (its cancellation) or the daemon stops (the final result is sent then). A request the hub refuses (an unknown
   * event, arguments, no session) is answered with its error as JSON, and no stream.
   */
  private mcpEventStream(req: IncomingMessage, res: ServerResponse, message: McpMessage): void {
    const meta = message.params?._meta ?? {};
    const find = (): SessionRef => callerFromRequest(req, this.harnesses, meta, this.workspaceFoldersOnly);
    let started = false;
    const sink = {
      send: (frame: Record<string, unknown>): boolean => {
        if (res.writableEnded || res.destroyed) return false;
        if (!started) {
          started = true;
          res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
        }
        res.write(`data: ${JSON.stringify(frame)}\n\n`);
        return true;
      },
      end: (): void => {
        if (!res.writableEnded) res.end();
      },
    };
    let close: (() => void) | null = null;
    try {
      const request = eventsRequest(message.params, this.mcpEvents.types(), 'push');
      const ref = find();
      close = this.mcpEvents.stream({ ref, ...(ref.session ? {} : { again: find }) }, message.id!, request, sink);
    } catch (error) {
      if (!(error instanceof McpEventsError)) throw error;
      const refused = mcpError(error.code, error.message, message.id ?? null, error.data);
      return sendJson(res, modernHttpStatus(refused), refused);
    }
    // The client closed it: its cancellation (Streamable HTTP has no other).
    res.on('close', () => close?.());
  }

  // ---- upgrades ---------------------------------------------------------------------------------------------------

  private onUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    socket.on('error', () => undefined);
    this.lastActivity = Date.now();
    if (!this.hostAllowed(req)) {
      socket.end('HTTP/1.1 403 Forbidden\r\n\r\n');
      return;
    }
    // The type server checks who may open its sockets (it sees the same Origin): the daemon only passes them on.
    if (this.frameIdOf(req.headers.host) !== null || typeHostOf(req.headers.host)) {
      void this.namedUpgrade(req, socket, head);
      return;
    }
    if (!this.originOk(req)) {
      socket.end('HTTP/1.1 403 Forbidden\r\n\r\n');
      return;
    }
    adoptLegacyRequest(req);
    const url = new URL(req.url ?? '/', 'http://local');
    if (url.pathname === HARNESS_PATH) {
      // Adapters are processes on this computer: a browser's Origin is not welcome here, nor is the network.
      if (req.headers.origin !== undefined || !isLoopback(req.socket.remoteAddress)) {
        socket.end('HTTP/1.1 403 Forbidden\r\n\r\n');
        return;
      }
      // An adapter from before the rename asks for `open-artifact-harness` only; it is answered in that name.
      const asked = String(req.headers['sec-websocket-protocol'] ?? '').split(',').map((name) => name.trim());
      const legacyNames = !asked.includes(HARNESS_SUBPROTOCOL) && asked.includes(LEGACY_HARNESS_SUBPROTOCOL);
      const ws = acceptWebSocket(req, socket, head, [HARNESS_SUBPROTOCOL, LEGACY_HARNESS_SUBPROTOCOL]);
      if (ws) this.harnesses.accept(ws, { legacyNames });
      return;
    }
    if (url.pathname === `/api/open-artifacts.${LIBRARY_ROUTES.view}`) return this.viewSocket(req, socket, head, url);
    socket.end('HTTP/1.1 404 Not Found\r\n\r\n');
  }

  /**
   * The view channel of {@link viewChannel} over a WebSocket (same address, same claim): a browser opens at most six
   * HTTP/1.1 connections to one host and each view's event stream held one, so a seventh view's page waited for one to
   * close; a WebSocket does not count against them. Text frames: `{type: 'view', view, key, session}` first, then
   * `{type: 'command', command}`. What the Shell says still goes by POST. Only pages of this origin.
   */
  private viewSocket(req: IncomingMessage, socket: Duplex, head: Buffer, url: URL): void {
    const site = req.headers['sec-fetch-site'];
    if (
      this.frameIdOf(req.headers.host) !== null ||
      !isLoopback(req.socket.remoteAddress) ||
      req.headers.origin === undefined ||
      (site !== undefined && site !== 'same-origin')
    ) {
      socket.end('HTTP/1.1 403 Forbidden\r\n\r\n');
      return;
    }
    const id = artifactIdOf(String(url.searchParams.get('id') ?? ''));
    const view = String(url.searchParams.get('view') ?? '');
    let ws: WebSocketConnection | null = null;
    // Commands the claim hands over at once wait for the socket.
    const early: string[] = [];
    const write = (text: string): void => {
      if (ws) ws.sendText(text);
      else early.push(text);
    };
    const sink: ViewSink = {
      send: (command) => write(JSON.stringify({ type: 'command', command })),
      end: () => ws?.close(),
    };
    let claimed: { key: string; session: string | null };
    try {
      claimed = this.harnesses.embed.claim(view, id ?? '', url.searchParams.get('key') || null, sink);
    } catch {
      // An unknown, used or expired ticket, another artifact's, a wrong key.
      socket.end('HTTP/1.1 404 Not Found\r\n\r\n');
      return;
    }
    ws = acceptWebSocket(req, socket, head);
    if (!ws) {
      this.harnesses.embed.detach(view, sink);
      return;
    }
    ws.handlers = { close: () => this.harnesses.embed.detach(view, sink) };
    ws.sendText(JSON.stringify({ type: 'view', view, key: claimed.key, session: claimed.session }));
    for (const text of early.splice(0)) ws.sendText(text);
  }
}

/** Starts a daemon in this process (`open-artifacts daemon run`, tests). */
export async function startDaemon(options: DaemonOptions = {}): Promise<Daemon> {
  const daemon = new Daemon(options);
  await daemon.start();
  return daemon;
}

/** Re-exported for callers that only import the daemon. */
export type { TypeInfo };

/** The design system an installed copy's record names (`source`: its address, or the folder an older record names), or null. */
function systemSourceOf(store: Pick<ArtifactStore, 'get' | 'byRoot'>, askerRoot: string, source: string): ArtifactRecord | null {
  const given = source.trim();
  if (!given || given.length > 4096) return null;
  const isSystem = (record: ArtifactRecord | null): ArtifactRecord | null => (record && record.type === 'design-system' ? record : null);
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(given)) {
    const id = artifactIdOf(given);
    return id ? isSystem(store.get(id)) : null;
  }
  // A folder, as the installing agent was given it: absolute, or relative to where it worked (the artifact's folder
  // or the one above it are the likely places); `…/project` names the same system.
  const candidates = isAbsolute(given) ? [given] : [resolve(askerRoot, given), resolve(askerRoot, '..', given), resolve(given)];
  // Then each folder further up, as `ds-sync` looks.
  if (!isAbsolute(given)) for (let dir = resolve(askerRoot, '..'), up = dirname(dir); up !== dir; dir = up, up = dirname(dir)) candidates.push(resolve(up, given));
  for (const candidate of candidates) {
    const found = isSystem(store.byRoot(candidate)) ?? (basename(candidate) === 'project' ? isSystem(store.byRoot(dirname(candidate))) : null);
    if (found) return found;
  }
  return null;
}

