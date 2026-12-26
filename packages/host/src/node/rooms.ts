/**
 * Rooms: the type server the Node host embeds, and who each content-origin request is.
 *
 * One type server (all built-in types) serves every artifact, each on its own content host
 * (`<label>.content…`, `page-token.ts`). The host is that server's daemon and its identity source
 * (`TypeServerHosting`):
 *
 * - A page's address carries a page token the host signed for one person (`pageFor`). On every request the token's
 *   signature, artifact (the Host header's), site epoch and expiry are checked, and the person's CURRENT role is
 *   looked up in the catalog (`AccessCache`, decision 15); the token's own role and `grants_version` are hints only.
 *   No access now: refused. The owner (or a site admin) is the page's `owner`; everybody else keeps their own id.
 * - The type server's daemon calls (`TypeApiLike`) land here: a wake goes into the owner's outbox for their linked
 *   agent (`via: 'link'`; an editor's, with who sent it, only while the owner lets editors ask), presence is whether
 *   that agent's Link is connected (else, an MCP client used in the last two hours counts: it reads what is sent in
 *   its next turn), a page write touches the catalog.
 * - After a sharing change `refresh` ends only the page connections whose holder's role moved (and editors' when
 *   whether they may ask the agent moved); they come back with the new one.
 * - Exporting on the type server's side (a doc's file, `hosting.mayExport`) follows the role and the owner's
 *   `viewersCanExport`: the owner, editors and commenters may; a viewer while the owner lets viewers export.
 * - A snapshot token (`s` claim, minted for a remote agent by the MCP `snapshot` call) is a `viewer` whatever the
 *   agent's person may do, needs that person's current access like any token, and is nobody in the page's "who is
 *   here" or the Share panel's online list (its viewer carries no principal); the type server keeps its page
 *   read-only and standalone.
 *
 * The type server's `/__open-artifacts/*` routes stay on its own loopback listener behind a random secret
 * (`action`, `internal`).
 */

import { randomBytes } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Duplex } from 'node:stream';
import { SHELL_PARAMS, artifactIdOf, artifactUrl, shellPath, type OpenArtifactsErrorCode, type TypeApiPresence, type TypeApiWakeResult } from '@openartifactsai/protocol';
import type { Viewer } from '@openartifactsai/runtime/capabilities';
import { createTypeServer, folderFiles, isTypeName, readArtifactTitle, TITLE_FROM, type ArtifactTurn, type HostedSystemSource, type TypeApiLike, type TypeServer, type TypeServerHosting } from '@openartifactsai/type-server';
import { AccessCache, refKey, type AccessCacheOptions, type PrincipalRef } from '../core/authz/access.ts';
import type { Catalog } from '../core/catalog/catalog.ts';
import type { HostEvents } from '../core/events.ts';
import { httpError } from '../core/http.ts';
import { deliverPageWake, queueDataRefresh } from '../core/link/outbox.ts';
import { DEFAULT_AGENT_NAME, ownerPresence } from '../core/link/owner-agent.ts';
import { artifactOfContentHost, checkPageToken, contentOriginOf, pageTokenClaims, signPageToken, snapshotOf, verifyPageToken } from '../core/page-token.ts';
import type { ArtifactRole, ArtifactRow, HostConfig, Principal } from '../core/types.ts';
import { emitEvent, type Plugins } from '../core/plugins/index.ts';
import { findArtifactsFor } from '../core/app/artifact-search.ts';
import { siteMakesMedia } from '../core/app/site-media.ts';
import { artifactRef } from '../core/plugins/registry.ts';
import type { SiteTitles } from '../core/titles.ts';
import { createFrameEngine, PAGE_TYPE, pageTitleOf, type FrameEngine, type PageNetwork, type SiteFrameTypes } from './frames.ts';
import { isDirectory, localFolders, type ArtifactFolders } from './artifact-folders.ts';
import { createChangeWatch, type ChangeWatch } from './change-watch.ts';
import type { NodeSiteTypes } from './site-types.ts';

/** Whether a user's agent is connected over Link right now. The Link layer implements it; the default says never. */
export interface LinkPresence {
  online(userId: string): boolean;
}

export { DEFAULT_AGENT_NAME };

export interface RoomsOptions {
  config: HostConfig;
  catalog: Catalog;
  /** Artifacts live in `<dataDir>/artifacts/<id>/`, or are brought there while they are in use (`folders`). */
  dataDir: string;
  /** Where the artifacts are kept (default: in the data folder). */
  folders?: ArtifactFolders;
  /** The built editors (`NodeHostEnv.assetsDir`). */
  assetsDir: string;
  events: HostEvents;
  linkPresence?: LinkPresence;
  log?: (line: string) => void;
  /** The clock (default: now): page token expiry and the access cache. */
  now?: () => Date;
  /** Access cache settings (`groupsOf`, `maxAgeMs`). */
  access?: Omit<AccessCacheOptions, 'now'>;
  /** The site's plugins (absent: none): their `authz.role` in the access cache, `wake.deliver`, events. */
  plugins?: Plugins;
  /** Closes an artifact with no page and no request for this long, ms (default {@link ROOM_IDLE_CLOSE_MS}; 0: never). */
  idleCloseMs?: number;
  /** `TypeServerOptions.systemSettleMs` (tests). */
  systemSettleMs?: number;
  /** `ChangeWatchOptions.settleMs` and `lookMs` (tests). */
  changeWatch?: { settleMs?: number; lookMs?: number };
  /**
   * The frame engine's types and the pages' network (`frames.ts`): `page` artifacts run on the frame core. Absent or
   * null: no page artifact runs here (one domain for both origins, `OA_CONTENT_SAME_SITE`, or a test without them).
   */
  frames?: { types: SiteFrameTypes; network: PageNetwork; siteTypes?: NodeSiteTypes | null } | null;
}

/** Most artifacts {@link HostRooms.refreshMany} works on at the same time. */
const REFRESH_AT_ONCE = 8;

/** How long an artifact nobody uses stays open on the Node host: ten minutes. */
export const ROOM_IDLE_CLOSE_MS = 10 * 60_000;

export interface HostRooms {
  /** The folder of an artifact: `<dataDir>/artifacts/<id>`. Ask `folders.ready(id)` before using it. */
  rootOf(id: string): string;
  /** Where the artifacts are kept. */
  readonly folders: ArtifactFolders;
  /** Gives artifacts whose files changed a new change number. Whoever writes an artifact's files tells it. */
  readonly changes: ChangeWatch;
  /** Runs `task` while nothing else here writes the artifact's files: not a page or an action, nor another task of this. */
  exclusive<T>(id: string, task: (turn: ArtifactTurn) => Promise<T>): Promise<T>;
  /**
   * The page address the Shell frames for this principal, `<content origin>/<type>/<page token>/?open_artifacts_shell=<app
   * origin>` (as a daemon's `OpenResult.url`), the same without the parameter (`pageUrl`), and the token. Mints the token.
   */
  pageFor(artifact: ArtifactRow, principal: Principal, role: ArtifactRole): Promise<{ url: string; pageUrl: string; token: string }>;
  /** Node handlers for content-origin traffic (see `content.ts`, which wraps them). */
  handle(req: IncomingMessage, res: ServerResponse): void;
  upgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void;
  /** Whether a Host header is a content host of this deployment. */
  isContentHost(host: string | undefined): boolean;
  /** Drops the page connections whose principal lost access or changed role (call after sharing changes). */
  refresh(id: string): Promise<void>;
  /** {@link refresh} for every artifact a page was opened for since the start (a plugin forgot every cached role). */
  refreshAll(): Promise<void>;
  /**
   * {@link refresh} for many artifacts at once (a folder's sharing changed, or one moved): forgets their cached roles,
   * and works the holders' roles out again only for those with a page opened or connected now, a few at a time, so an
   * artifact nobody has open costs no catalog read. Does not throw: a failure is logged.
   */
  refreshMany(ids: readonly string[]): Promise<void>;
  /** The principals that have a page of the artifact open now (each once). */
  connected(id: string): PrincipalRef[];
  /** Calls an action of the embedded type server on behalf of the host (`/__open-artifacts/actions/<name>`); the answer's JSON. */
  action(id: string, name: string, args: Record<string, unknown>): Promise<unknown>;
  /** Another `/__open-artifacts/<route>` of the type server (archive, close, list, health), as its raw answer. */
  internal(route: string, init?: { method?: string; query?: Record<string, string>; body?: unknown }): Promise<Response>;
  /** What the type server calls back as its daemon (for tests and the Link layer). */
  readonly typeApi: TypeApiLike;
  /** The loopback address of the type server's own listener. */
  readonly internalUrl: string;
  /** The frame engine that runs page artifacts, or null when this site runs none. */
  readonly frames: FrameEngine | null;
  /** The types published to this site (they run on the frame engine), or null. */
  readonly siteTypes: NodeSiteTypes | null;
  stop(): Promise<void>;
}

/** Host-side state on a page's viewer: who the page token named (not sent to the page: JSON leaves symbols out). */
const PRINCIPAL = Symbol('open-artifacts.host.principal');
type TaggedViewer = Viewer & { [PRINCIPAL]?: PrincipalRef };

/** The principal a page connection's viewer stands for: the host's tag, else its kind and id (never `owner`). */
function refOfViewer(viewer: Viewer): PrincipalRef | null {
  const tagged = (viewer as TaggedViewer)[PRINCIPAL];
  if (tagged) return tagged;
  if (!viewer.kind || viewer.id === 'owner') return null;
  return { kind: viewer.kind, id: viewer.id };
}

/** Whether a Host header names `origin`'s host (a default port spelled out counts). */
function isHostOf(host: string | undefined, origin: URL): boolean {
  if (!host) return false;
  let given = host.trim().toLowerCase();
  const defaultPort = origin.protocol === 'https:' ? '443' : '80';
  if (!origin.port && given.endsWith(`:${defaultPort}`)) given = given.slice(0, -defaultPort.length - 1);
  return given === origin.host;
}

/** How long an artifact's owner name is kept before it is read again, ms. */
const OWNER_NAME_MS = 10_000;
/** How long an action's answer waits for the artifact to be saved (`OA_ARTIFACTS_URL`), ms. */
const ACTION_SAVED_MS = 10_000;

/** The same title access for Library renames, room notifications and the two agent APIs. */
export function nodeTitles(rooms: Pick<HostRooms, 'rootOf' | 'internal'> & { folders?: ArtifactFolders; siteTypes?: HostRooms['siteTypes'] }): SiteTitles {
  return {
    writable: isTypeName,
    async read(id, type, paths) {
      const field = isTypeName(type) ? TITLE_FROM[type].split('#')[0] : type === PAGE_TYPE ? 'index.html' : undefined;
      if (paths?.length && field && !paths.includes(field)) return undefined;
      const root = rooms.rootOf(id);
      await rooms.folders?.ready(id);
      if (isTypeName(type)) return (await readArtifactTitle(root, type))?.trim().slice(0, 200) || undefined;
      if (type === PAGE_TYPE) return pageTitleOf(root);
      return rooms.siteTypes?.contentTitle(type, root);
    },
    async write({ id, type }, title, viewer) {
      if (!isTypeName(type)) throw httpError('unsupported', 'The type has no writable title.', { status: 400 });
      const root = rooms.rootOf(id);
      await rooms.folders?.ready(id);
      const expectedTitle = await readArtifactTitle(root, type);
      const answer = await rooms.internal('rename', { method: 'POST', body: { id, root, type, viewer, title, expectedTitle } });
      const body = (await answer.json()) as { title?: string; code?: OpenArtifactsErrorCode; message?: string };
      if (!answer.ok) throw httpError(body.code ?? 'server_failed', body.message ?? 'Rename failed.', { status: answer.status });
      if (!body.title) throw httpError('server_failed', 'The editor did not confirm the title.', { status: 500 });
      return { title: body.title, path: TITLE_FROM[type].split('#')[0]! };
    },
  };
}

/** What hears of the files a Link push or an agent's publish wrote, whose own answer gives the artifact its change number. */
export const filesWritten = (rooms: { frames?: HostRooms['frames']; changes?: HostRooms['changes'] }) => (id: string, paths: string[]): void => {
  rooms.frames?.noteChanges(id, paths);
  rooms.changes?.wrote(id, paths);
};

/** Starts the embedded type server (on a loopback port for its internal routes) and returns the host's rooms. */
export async function createRooms(options: RoomsOptions): Promise<HostRooms> {
  const { config, catalog, events } = options;
  const log = options.log ?? (() => undefined);
  const now = options.now ?? (() => new Date());
  const linkPresence = options.linkPresence ?? { online: () => false };
  const app = new URL(config.appOrigin);
  const appOrigin = app.origin;
  const secret = randomBytes(32).toString('hex');
  const cache = new AccessCache(catalog, config, { ...options.access, now, ...(options.plugins ? { plugins: options.plugins } : {}) });
  const plugins = options.plugins;
  /** The artifacts a page token was made for (what {@link HostRooms.refreshAll} and {@link HostRooms.refreshMany} go through). */
  const opened = new Set<string>();

  const kept = options.folders ?? localFolders(options.dataDir);
  const changes = createChangeWatch({ catalog, dataDir: options.dataDir, rootOf: kept.rootOf, open: () => listOpen(), folderTimes: !kept.clear, log, now, ...options.changeWatch });
  /** Whoever says that something was written says it to both: the folder is saved, and the artifact gets its number. */
  const folders: ArtifactFolders = {
    ...kept,
    changed(id) {
      kept.changed(id);
      changes.changed(id);
    },
  };
  /**
   * What an agent did is safe before it is told so. A store that does not answer is not waited for to the end: the
   * action is done, and an agent that was told otherwise would do it again.
   */
  const actionSaved = (id: string): Promise<void> => Promise.race([folders.saved(id), sleep(ACTION_SAVED_MS, undefined, { ref: false })]).catch(() => undefined);
  const { rootOf } = folders;

  /** Owner display names per artifact: `hosting.ownerName` is synchronous, so they are read ahead of each use. */
  const ownerNames = new Map<string, { user: string; name: string; at: number }>();
  const rememberOwner = async (artifact: ArtifactRow): Promise<void> => {
    const known = ownerNames.get(artifact.id);
    if (known && known.user === artifact.ownerUser && Date.now() - known.at < OWNER_NAME_MS) return;
    const user = await catalog.getUser(artifact.ownerUser);
    ownerNames.set(artifact.id, { user: artifact.ownerUser, name: user?.name ?? 'Owner', at: Date.now() });
  };

  /**
   * Whether each artifact's owner lets editors ask their agent (`editorsCanAskAgent`): `hosting.mayAskAgent` is
   * synchronous, so the setting is read with every page token resolved and after every sharing change.
   */
  const editorsAsk = new Map<string, boolean>();
  /** Whether each artifact's owner lets viewers export (`viewersCanExport`), read alongside {@link editorsAsk}. */
  const viewersExport = new Map<string, boolean>();
  const rememberSettings = (artifact: ArtifactRow): void => {
    editorsAsk.set(artifact.id, artifact.settings.editorsCanAskAgent);
    viewersExport.set(artifact.id, artifact.settings.viewersCanExport);
  };

  /** Design system `sourceId` and its files, when `ref` may open it. */
  const systemFor = async (sourceId: string, ref: PrincipalRef): Promise<HostedSystemSource | null> => {
    const access = await cache.role(sourceId, ref);
    if (!access || access.artifact.trashedAt !== null || access.artifact.type !== 'design-system') return null;
    const project = join(rootOf(sourceId), 'project');
    if (!(await folders.ready(sourceId)) || !(await isDirectory(project))) return null;
    return { title: access.artifact.title, url: artifactUrl(sourceId), open: appOrigin + shellPath(sourceId), files: folderFiles(project) };
  };

  const makesMedia = siteMakesMedia({ config, plugins: options.plugins });
  const hosting: TypeServerHosting = {
    // The Shell makes an editor's media in the browser; this server keeps the files (`site-media.ts`).
    ...(makesMedia ? { media: true } : {}),
    hostAllowed: (host) => isHostOf(host, app) || artifactOfContentHost(config, host) !== null,
    artifactOfHost: (host) => artifactOfContentHost(config, host),
    pageBase: (id) => `${contentOriginOf(config, id)}/`,
    shellUrl: (id) => appOrigin + shellPath(id),
    appOrigin,
    frameAncestors: config.frameAncestors,
    ownerName: (id) => ownerNames.get(id)?.name ?? 'Owner',
    mayAskAgent: (id, viewer) => viewer.role === 'editor' && editorsAsk.get(id) === true,
    mayExport: (id, viewer) => viewer.role === 'owner' || viewer.role === 'editor' || viewer.role === 'commenter' || (viewer.role === 'viewer' && viewersExport.get(id) === true),
    // A page asked for a dashboard's live data to be refreshed: queued for the owner's Link like a wake (no connector here).
    async dataRefresh(id, viewer, request) {
      const owner = await queueDataRefresh(catalog, id, { name: viewer.name, role: viewer.role }, request.queries);
      events.emit('outbox', { userId: owner });
      return { online: linkPresence.online(owner) };
    },
    // An artifact nobody has had open for a while is closed (its watchers and stores released) and opens again on the
    // next request. Not `watch: 'events'`: this computer's own file watching can miss a change while a watch arms.
    idleCloseMs: options.idleCloseMs ?? ROOM_IDLE_CLOSE_MS,

    async resolve(token, type, req, use) {
      const id = artifactOfContentHost(config, req.headers.host);
      if (!id) return null;
      const claims = await verifyPageToken(token, config.signingKeys);
      if (!claims) return null;
      // The artifact and expiry first (no database read); `gv` is never compared: the role is looked up live
      // (decision 15); the epoch is checked against the one read with it.
      if (!checkPageToken(claims, { artifact: id, grantsVersion: claims.gv, epoch: claims.ep, now: now(), use }).ok) return null;
      const ref: PrincipalRef = { kind: claims.k, id: claims.p };
      const access = await cache.role(id, ref);
      if (!access || access.epoch !== claims.ep) return null;
      const { artifact, principal, role } = access;
      if (artifact.trashedAt !== null || artifact.type !== type) return null;
      const root = rootOf(id);
      if (!(await folders.ready(id))) return null;
      await rememberOwner(artifact);
      rememberSettings(artifact);
      if (claims.s === 1) {
        // A snapshot: read-only whatever the person may do, and nobody among the page's people (no principal tag, no
        // kind), so it is neither listed as connected nor kept across a sharing change (it reconnects and is checked).
        return { id, root, title: artifact.title, viewer: { id: claims.p, name: claims.n, role: 'viewer' }, snapshot: snapshotOf(claims) };
      }
      const person = principal.kind === 'agent' ? principal.user : principal;
      const viewer: TaggedViewer =
        role === 'owner'
          ? { id: 'owner', name: claims.n, role: 'owner', kind: claims.k }
          : {
              id: claims.p,
              name: claims.n,
              role,
              kind: claims.k,
              ...(person.kind === 'user' && person.email ? { email: person.email } : {}),
              ...(person.kind === 'user' && person.avatar ? { avatar: person.avatar } : {}),
            };
      // The type server keeps this viewer (spread for the owner, which keeps symbol keys) on the page's connections.
      viewer[PRINCIPAL] = ref;
      return { id, root, title: artifact.title, viewer };
    },

    // A design system a design or deck installed a copy of: served when the page's person may open it (the canvas's
    // owner for its agent's check, which has no person of its own).
    async systemSource(id, viewer, source) {
      const sourceId = artifactIdOf(source);
      if (!sourceId) return null;
      let ref = refOfViewer(viewer);
      if (!ref) {
        if (viewer.role !== 'owner') return null;
        const canvas = await catalog.getArtifact(id);
        if (!canvas) return null;
        ref = { kind: 'user', id: canvas.ownerUser };
      }
      return systemFor(sourceId, ref);
    },

    async findArtifacts(id, viewer, query, cursor) {
      const ref = refOfViewer(viewer);
      return ref ? findArtifactsFor({ catalog, config, now, access: cache, plugins }, ref, id, query, cursor) : null;
    },

    // A copy synced automatically: as who turned it on, by their roles on both now.
    personOf: refOfViewer,
    async systemSourceFor(id, person, source) {
      const sourceId = artifactIdOf(source);
      if (!sourceId) return null;
      const ref = person as PrincipalRef;
      const canvas = await cache.role(id, ref);
      if (!canvas || (canvas.role !== 'owner' && canvas.role !== 'editor')) return null;
      return systemFor(sourceId, ref);
    },

    async locate(id) {
      const artifact = await catalog.getArtifact(id);
      if (!artifact || artifact.trashedAt !== null) return null;
      const root = rootOf(id);
      if (!(await folders.ready(id))) return null;
      await rememberOwner(artifact);
      rememberSettings(artifact);
      return { root, title: artifact.title };
    },
  };

  const typeApi: TypeApiLike = {
    async wake(id, body = {}): Promise<TypeApiWakeResult> {
      const artifact = await catalog.getArtifact(id);
      if (!artifact) throw httpError('not_found', `No artifact ${id}.`);
      return deliverPageWake(catalog, plugins, artifact, body, now, (userId) => events.emit('outbox', { userId }));
    },
    async presence(id): Promise<TypeApiPresence> {
      const artifact = await catalog.getArtifact(id);
      if (!artifact) return { presence: 'none', canSend: false, canSendSession: false, busy: false, agentName: DEFAULT_AGENT_NAME };
      return ownerPresence(catalog, artifact, linkPresence.online(artifact.ownerUser), now());
    },
    async touch(id, { author, paths, title: reported }) {
      folders.changed(id);
      changes.told(id, paths);
      let title: string | undefined;
      try {
        const before = await catalog.getArtifact(id);
        if (!before) return {};
        const read = () => titles.read(id, before.type, before.titlePending ? undefined : paths);
        const proposed = !!author && !paths.length && !titles.writable(before.type);
        title = await catalog.touchContent(before, read, { title: reported, proposed });
      } catch (error) {
        changes.failed(id);
        throw error;
      }
      events.emit('artifact-touched', { id, author, paths, ...(title ? { title } : {}) });
      if (plugins?.listens('artifact.changed')) {
        const artifact = await catalog.getArtifact(id);
        // Who wrote is known here only by the name the page gave (or `agent`).
        if (artifact) emitEvent({ plugins }, 'artifact.changed', { artifact: artifactRef(artifact), by: { kind: 'system', id: null, name: author }, changes: { files: paths, ...(title ? { title } : {}) } });
      }
      return {};
    },
  };

  const typeServer: TypeServer = createTypeServer({
    assetsDir: options.assetsDir,
    secret,
    hosting,
    daemon: typeApi,
    idleMs: 0,
    lanAddresses: () => [],
    downloadsDir: join(options.dataDir, 'downloads'),
    ...(options.systemSettleMs !== undefined ? { systemSettleMs: options.systemSettleMs } : {}),
    log,
  });
  const internalUrl = await typeServer.listen(0, '127.0.0.1');
  // Whoever wrote it (a page, a linked computer, the site's MCP): open artifacts with a copy synced automatically follow.
  const following = [
    events.on('artifact-touched', ({ id }) => typeServer.systemChanged(id)),
    // The owner's computer said something new of who has these: their open pages say so now. A computer that comes or
    // goes names none; the pages read that on the type server's timer.
    events.on('agent-changed', ({ artifacts }) => {
      for (const id of artifacts ?? []) typeServer.agentChanged(id);
    }),
  ];

  const frames: FrameEngine | null = options.frames
    ? createFrameEngine({
        config,
        catalog,
        cache,
        typeApi,
        folders,
        dataDir: options.dataDir,
        types: options.frames.types,
        network: options.frames.network,
        log,
        now,
        idleCloseMs: options.idleCloseMs ?? ROOM_IDLE_CLOSE_MS,
        ...(makesMedia ? { mediaBy: true } : {}),
      })
    : null;
  /** The frame engine's answer to a request it took, or a 500 when it failed. */
  const framed = (res: ServerResponse, run: Promise<void>): void => {
    run.catch((error: unknown) => {
      log(`page: ${error instanceof Error ? error.message : String(error)}`);
      if (!res.headersSent) res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' });
      res.end();
    });
  };
  /** Whether a content-host request is the frame engine's: a page host, or `/page/…` on an artifact's content host. */
  const forFrames = (req: IncomingMessage): 'content' | 'shell' | null => {
    if (!frames) return null;
    if (frames.isPageHost(req.headers.host)) return 'content';
    return (req.url ?? '').startsWith(`/${PAGE_TYPE}/`) || req.url === `/${PAGE_TYPE}` ? 'shell' : null;
  };

  const internal = async (route: string, init: { method?: string; query?: Record<string, string>; body?: unknown } = {}): Promise<Response> => {
    const url = new URL(`__open-artifacts/${route}`, internalUrl);
    for (const [key, value] of Object.entries(init.query ?? {})) url.searchParams.set(key, value);
    const post = init.body !== undefined;
    return fetch(url, {
      method: init.method ?? (post ? 'POST' : 'GET'),
      headers: { authorization: `Bearer ${secret}`, ...(post ? { 'content-type': 'application/json' } : {}) },
      ...(post ? { body: JSON.stringify(init.body) } : {}),
    });
  };

  /** The artifacts open now. */
  const listOpen = async (): Promise<string[]> => {
    const answer = await internal('list');
    if (!answer.ok) throw new Error(`the type server's list: HTTP ${answer.status}`);
    const { artifacts } = (await answer.json()) as { artifacts: { id: string }[] };
    return [...artifacts.map(({ id }) => id), ...(frames?.openIds() ?? [])];
  };
  folders.watchOpen(listOpen);
  /** A page's request that may write: whatever it did, the folder is looked at once it is answered. */
  const noteWrite = (req: IncomingMessage, res: ServerResponse): void => {
    const id = artifactOfContentHost(config, req.headers.host);
    if (id) changes.opening(id);
    if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') return;
    if (id) res.once('close', () => folders.changed(id));
  };

  /** The last task of each artifact in {@link HostRooms.exclusive}. */
  const turns = new Map<string, Promise<unknown>>();

  const rooms: HostRooms = {
    rootOf,
    folders,
    changes,
    exclusive(id, task) {
      // The type server keeps turns only for the artifacts it has open.
      const turn = (turns.get(id) ?? Promise.resolve()).then(() => typeServer.exclusive(id, task));
      const ended = turn.then(
        () => undefined,
        () => undefined,
      );
      turns.set(id, ended);
      void ended.then(() => {
        if (turns.get(id) === ended) turns.delete(id);
      });
      return turn;
    },
    typeApi,
    internalUrl,
    frames,
    siteTypes: options.frames?.siteTypes ?? null,

    async pageFor(artifact, principal, role) {
      await rememberOwner(artifact);
      opened.add(artifact.id);
      const claims = pageTokenClaims({ artifact: artifact.id, principal, role, grantsVersion: artifact.grantsVersion, epoch: await catalog.siteEpoch(), now: now() });
      const token = await signPageToken(claims, config.signingKeys);
      // The frame engine serves every type it runs under `/page/` (a published type's id may be anything).
      const segment = frames?.runs(artifact.type) ? PAGE_TYPE : artifact.type;
      const pageUrl = new URL(`${segment}/${encodeURIComponent(token)}/`, `${contentOriginOf(config, artifact.id)}/`).href;
      const framed = new URL(pageUrl);
      framed.searchParams.set(SHELL_PARAMS.shell, appOrigin);
      return { url: framed.href, pageUrl, token };
    },

    handle(req, res) {
      noteWrite(req, res);
      const route = forFrames(req);
      if (route === 'content') return framed(res, frames!.content(req, res));
      if (route === 'shell') return framed(res, frames!.shell(req, res));
      typeServer.handle(req, res);
    },
    upgrade(req, socket, head) {
      const id = artifactOfContentHost(config, req.headers.host);
      if (id) changes.opening(id);
      const route = forFrames(req);
      if (route) {
        frames!.upgrade(req, socket, head).catch(() => socket.destroy());
        return;
      }
      typeServer.upgrade(req, socket, head);
    },
    isContentHost: (host) => artifactOfContentHost(config, host) !== null || !!frames?.isPageHost(host),

    async refresh(id) {
      // A sharing change was made: work every holder's role out again.
      cache.invalidate(id);
      const artifact = await catalog.getArtifact(id);
      await frames?.refresh(id);
      if (!artifact || artifact.trashedAt !== null) {
        typeServer.disconnect(id);
        return;
      }
      // Whether editors may ask the agent changed: their pages reconnect, and hear the agent as they now may.
      const asked = editorsAsk.get(id);
      rememberSettings(artifact);
      const editorsMoved = asked !== undefined && asked !== artifact.settings.editorsCanAskAgent;
      // `disconnect` asks synchronously: list the holders first (keeping all), look their roles up, then drop.
      const refs = new Map<string, PrincipalRef>();
      typeServer.disconnect(id, (viewer) => {
        const ref = refOfViewer(viewer);
        if (ref) refs.set(refKey(ref), ref);
        return true;
      });
      const roles = new Map<string, ArtifactRole | null>();
      for (const [key, ref] of refs) roles.set(key, (await cache.role(id, ref))?.role ?? null);
      typeServer.disconnect(id, (viewer) => {
        const ref = refOfViewer(viewer);
        if (!ref) return false;
        const key = refKey(ref);
        // Connected while the roles were looked up: just resolved, with the current role.
        if (!roles.has(key)) return true;
        if (editorsMoved && viewer.role === 'editor') return false;
        return roles.get(key) === viewer.role;
      });
    },

    async refreshAll() {
      cache.invalidate();
      for (const id of [...opened]) {
        await rooms.refresh(id);
        if (rooms.connected(id).length === 0) opened.delete(id);
      }
    },

    async refreshMany(ids) {
      const queue: string[] = [];
      for (const id of new Set(ids)) {
        cache.invalidate(id);
        if (opened.has(id) || rooms.connected(id).length > 0) queue.push(id);
      }
      const work = async (): Promise<void> => {
        for (let id = queue.shift(); id !== undefined; id = queue.shift()) {
          try {
            await rooms.refresh(id);
          } catch (error) {
            log(`refreshing access of ${id} failed: ${error instanceof Error ? error.message : String(error)}`);
          }
        }
      };
      await Promise.all(Array.from({ length: Math.min(REFRESH_AT_ONCE, queue.length) }, work));
    },

    connected(id) {
      // `disconnect` with a filter that keeps everyone only lists the holders.
      const refs = new Map<string, PrincipalRef>();
      typeServer.disconnect(id, (viewer) => {
        const ref = refOfViewer(viewer);
        if (ref) refs.set(refKey(ref), ref);
        return true;
      });
      for (const ref of frames?.connected(id) ?? []) refs.set(refKey(ref), ref);
      return [...refs.values()];
    },

    async action(id, name, args) {
      const artifact = await catalog.getArtifact(id);
      if (!artifact) throw httpError('not_found', `No artifact ${id}.`);
      if (frames?.runs(artifact.type)) {
        const answer = await frames.action(id, name, args).finally(() => folders.changed(id));
        await actionSaved(id);
        return answer;
      }
      await rememberOwner(artifact);
      await folders.ready(id);
      const answer = await internal(`actions/${encodeURIComponent(name)}`, { method: 'POST', body: { id, root: rootOf(id), args } });
      folders.changed(id);
      const body = (await answer.json().catch(() => null)) as { code?: unknown; message?: unknown; fix?: unknown; data?: { refusal?: unknown } | null } | null;
      if (!answer.ok) {
        const code = typeof body?.code === 'string' ? body.code : 'server_failed';
        const message = typeof body?.message === 'string' ? body.message : `The action ${name} failed (HTTP ${answer.status}).`;
        throw httpError(code as OpenArtifactsErrorCode, message, { status: answer.status, ...(typeof body?.fix === 'string' ? { fix: body.fix } : {}), ...(typeof body?.data?.refusal === 'string' ? { refusal: body.data.refusal } : {}) });
      }
      await actionSaved(id);
      return body;
    },

    internal,

    async stop() {
      for (const unfollow of following) unfollow();
      const open = await listOpen().catch(() => []);
      await frames?.stop();
      await typeServer.stop();
      // They have written what they held.
      await changes.stop(open);
    },
  };
  const titles = nodeTitles(rooms);
  return rooms;
}
