/**
 * A fake cloud host for the daemon's Link tests: the Link API (`/api/open-artifacts.link.*`) over `node:http`, kept in
 * memory. It does what the contract in the protocol's `link.ts` says and lets a test steer it: approve or refuse a
 * device sign-in, answer `slow_down`, let access tokens run out, revoke refresh tokens, edit files as a person, send
 * events, drop the event stream, refuse acknowledgements and go offline.
 *
 * It answers as the real host does where the daemon can tell (checked against `packages/host` by
 * `remote-host.test.ts`, which runs the real one): `import` answers 201; a `files` push is checked as a whole, so one
 * refused path (`doc/`, `sheet/`, `.artifact.json`, `history/`, `_agent/`) fails it with nothing written; a push that
 * changes the file the type reads its title from answers the new `title`; and an action run with `call` sends no
 * `files` event (the host does not echo the Link's own changes). What it leaves out: event ids are `ev_…` rather than
 * the real host's numbers (both are opaque to the daemon), and it keeps no version history.
 *
 * With {@link FakeHost.share} on it offers `link.share` as the real host does (`features.share`, the `share` scope a
 * device approval grants and a refresh keeps, `scope_missing` without it): an artifact's general access, one link per
 * role (made on first look), members and guests, with the real host's checks and refusals (`lan`, a bad access, a bad
 * member id, the owner as a member, an unknown guest, a guest's link off, a link above {@link FakeHost.linkMaxRole},
 * `public` while {@link FakeHost.publicAccess} is off). People it knows are in {@link FakeHost.people}.
 *
 * With {@link FakeHost.sync} (on unless a test turns it off, to be an older site) it counts its changes for computers that
 * sync from time to time: `link.changes`, atomic pushes, `skip`. Each sign-in is a computer of its own, whose tokens it
 * keeps through a refresh; an acknowledged event is gone for all of them, one a computer skipped for that one alone.
 * {@link FakeHost.requests} has every request in order, {@link FakeHost.count} how many of a route. With
 * {@link FakeHost.stores} on it takes `doc/` and `sheet/` in an atomic push too, and its own Docs and Sheets server
 * writes them (`open-artifacts.store.apply`), as a person's changes there do ({@link FakeHost.onSite}).
 *
 * What it says for the account is steered with {@link FakeHost.capabilities} (`hello.capabilities`: a plan without
 * live artifacts refuses `import` with 403 `upgrade_required`), {@link FakeHost.guests} (`false`: links only for people
 * signed in) and {@link FakeHost.siteName} (`hello.site.name`). With {@link FakeHost.folders} (and `share`) on it
 * takes library folders shared from the computer (`link.folders`, `link.folders.stop`, `link.folder.share`) with the
 * real host's checks: the `share` scope for each, only the person's own artifacts (404), one folder per key.
 */

import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { Socket } from 'node:net';
import { dirname, join } from 'node:path';
import type { Duplex } from 'node:stream';
import { acceptWebSocket, type WebSocketConnection } from '@openartifactsai/server-sdk/ws';
import { zipBytes } from '@openartifactsai/server-sdk/zip';
import type { LinkAgentState, CloudMember, GeneralAccess, LinkArtifact, LinkChanges, LinkEvent, LinkFile, LinkFilesRequest, LinkFilesResult, LinkWrite, LinkWriteResult, ShareGuest, ShareRole, ShareView } from '@openartifactsai/protocol';
import { ownStorePath, serverWrittenPath, STORE_ACTIONS } from '@openartifactsai/protocol';
import { runStoreAction } from '../../type-server/src/store-sync.ts';
import { parseTitleFrom, TITLE_FROM, valueAtPointer } from '../../type-server/src/title.ts';
import { readZip } from '../../type-server/src/unzip.ts';
import type { TypeName } from '../../type-server/src/types.ts';
import { tempDir } from './helpers.ts';

const sha256 = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');

/** Paths a `files` push may not write (as `linkWriteRefusal` on the real host). */
const REFUSED = /^(doc|sheet|history|_agent)(\/|$)|^\.artifact\.json$/;

/** What the site's own server keeps an artifact of these types in. */
const STORES: Record<string, 'doc' | 'workbook' | undefined> = { docs: 'doc', sheets: 'workbook' };

/** The title an artifact's files hold (the file its type's `titleFrom` names), when the type has one. */
function titleOf(artifact: FakeArtifact): string | undefined {
  const spec = (TITLE_FROM as Record<string, string | undefined>)[artifact.type as TypeName];
  const from = spec ? parseTitleFrom(spec) : null;
  const bytes = from ? artifact.files.get(from.file) : undefined;
  if (!from || !bytes) return undefined;
  try {
    const value = valueAtPointer(JSON.parse(bytes.toString('utf8')), from.pointer);
    return typeof value === 'string' && value.trim() ? value.trim().slice(0, 200) : undefined;
  } catch {
    return undefined;
  }
}

/** A device sign-in on the fake host. */
export interface FakeDevice {
  deviceCode: string;
  userCode: string;
  state: 'pending' | 'approved' | 'denied';
  /** How many more polls are answered `slow_down`. */
  slowDowns: number;
  /** When each poll came (ms since the epoch). */
  polls: number[];
}

/** An artifact on the fake host. */
export interface FakeArtifact {
  id: string;
  type: string;
  title: string;
  files: Map<string, Buffer>;
  /** Its change number: {@link FakeHost.sync}. */
  change?: number;
}

/** A folder of the person's tree on the fake host, put from the computer (`link.folders`). */
export interface FakeFolder {
  id: string;
  /** The computer's folder id; `null` once stopped (no longer the computer's folder). */
  key: string | null;
  name: string;
  description: string;
  home: string | null;
  /** Subfolders: key → { site id, name, parent key }. */
  folders: Map<string, { id: string; name: string; parent: string | null }>;
  items: Array<{ artifact: string; folder: string | null }>;
  createdAt: string;
  updatedAt: string;
}

/** An artifact's sharing on the fake host. */
export interface FakeSharing {
  access: GeneralAccess;
  /** One link per role, made on first look. */
  links: Partial<Record<ShareRole, { on: boolean; token: string }>>;
  members: CloudMember[];
  guests: Array<ShareGuest & { link: ShareRole }>;
  settings: { viewersCanExport: boolean; editorsCanAskAgent: boolean };
}

const ROLES: readonly ShareRole[] = ['viewer', 'commenter', 'editor'];
const ROLE_RANK: Record<ShareRole, number> = { viewer: 0, commenter: 1, editor: 2 };
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** What a `link.call` handler gets; what it returns is the answer, what it throws becomes `{code, message}`. */
export type CallHandler = (id: string, action: string, args: Record<string, unknown>) => unknown;

/** An event to send, its id given by the host when left out. */
export type NewLinkEvent = LinkEvent extends infer E ? (E extends LinkEvent ? Omit<E, 'id'> & { id?: string } : never) : never;

/** A failure a call handler throws, answered with its status. */
export class HostFailure extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

/** The fake host. Start it with {@link FakeHost.start}. */
export class FakeHost {
  url = '';
  private server: Server | null = null;
  private readonly sockets = new Set<Socket>();
  private readonly streams = new Set<ServerResponse>();
  readonly user = { id: 'u_kim', name: 'Kim' };
  readonly devices = new Map<string, FakeDevice>();
  /** Access token -> when it runs out (ms). */
  readonly accessTokens = new Map<string, number>();
  readonly refreshTokens = new Set<string>();
  readonly artifacts = new Map<string, FakeArtifact>();
  /** Imports that ask the site to use the person's default folder. */
  readonly defaultFolderImports = new Set<string>();
  readonly events: LinkEvent[] = [];
  readonly acked = new Set<string>();
  /** Every `link.ack` body's ids, in order. */
  readonly ackLog: string[][] = [];
  /** The `after` of every `link.events` connection (`null`: none given). */
  readonly connects: Array<string | null> = [];
  /** Every write a `link.files` POST was sent. */
  readonly writes: LinkWrite[] = [];
  /** Atomic pushes that wrote nothing because a file had changed. */
  refusals = 0;
  /** Every `link.call`. */
  readonly calls: Array<{ id: string; action: string; args: Record<string, unknown> }> = [];
  /** Refresh-token trades. */
  refreshes = 0;
  /** Seconds an access token lasts. */
  accessTtl = 3600;
  /** How long a refresh-token trade takes, ms (so concurrent callers overlap). */
  refreshDelayMs = 0;
  /** Seconds between device polls, as the host asks. */
  interval = 0.05;
  /** Unreachable: every connection is dropped at once. */
  offline = false;
  /** `link.ack` answers 500. */
  failAck = false;
  /** Acknowledgements refused while {@link failAck} was set. */
  failedAcks = 0;
  onCall: CallHandler = (_id, action) => ({ ok: true, action });
  /** Runs page artifacts: `hello` says `features.pages`, and `link.capabilities` answers. */
  pages = false;
  /** Keeps where requests stand: `hello` says `features.requests`, and `link.requests` answers. */
  follows = true;
  /** Every state a `link.requests` body carried, in order. */
  readonly requestStates: Array<{ artifact: string; id: string; kind: string; state: string }> = [];
  /** Is told what agent has each artifact: `hello` says `features.agents`, and `link.agents` answers. */
  agents = true;
  /** Every `link.agents` body's agents, in order. */
  readonly agentsSaid: LinkAgentState[][] = [];
  /** `link.requests` answers 500 this many more times. */
  failRequests = 0;
  /** The ids of the events acknowledged as followed (`follows: true`). */
  readonly followed = new Set<string>();
  /** Every `link.capabilities` body, in order. */
  readonly capabilityLog: Array<{ id: string; capabilities: Record<string, unknown> }> = [];
  /** Offers `link.share`: `hello` says `features.share`, and a device approval grants the `share` scope. */
  share = false;
  /** The scopes a device approval grants; unset: `link`, and `share` while {@link share} is on. */
  deviceScopes: string[] | null = null;
  /** The scopes of each token (access and refresh); a refresh keeps them. */
  readonly scopes = new Map<string, string[]>();
  /** Each artifact's sharing (`link.share`). */
  readonly sharing = new Map<string, FakeSharing>();
  /** Every `link.share` change, in order. */
  readonly shareChanges: Array<Record<string, unknown>> = [];
  /** Independent counts of bulk library and individual Share panel reads. */
  summaryReads = 0;
  shareReads = 0;
  folderShareReads = 0;
  /** `OA_PUBLIC_ACCESS`: `public` may be set. */
  publicAccess = true;
  /** `OA_LINK_MAX_ROLE`: the widest role a link may give. */
  linkMaxRole: ShareRole = 'editor';
  /** People the host knows (`user:<id>` members). */
  readonly people = new Map<string, { id: string; name: string; email?: string }>([['u_ann', { id: 'u_ann', name: 'Ann', email: 'ann@example.com' }]]);
  /** `link.share` waits this long before it answers (a slow site). */
  shareDelayMs = 0;
  /**
   * `hello.capabilities` (a `SiteAccountCaps`): what the site says for this account. `{ live: null, upgrade: {…} }`: a
   * plan without live artifacts, whose `import` is then refused with 403 `upgrade_required`. `null`: none said.
   */
  capabilities: Record<string, unknown> | null = null;
  /** `false`: a link works only for people signed in (`OA_GUESTS=false`); said in `hello.capabilities.live.guests`. */
  guests = true;
  /** `hello.site.name`: the name the site gives itself. */
  siteName: string | null = null;
  /** Takes library folders from the computer (`features.folders`, with {@link share}). */
  folders = false;
  /** The folders put from the computer, by their id on the site. */
  readonly siteFolders = new Map<string, FakeFolder>();
  /** Every `link.folders` body, in order. */
  readonly folderPuts: Array<Record<string, unknown>> = [];
  /** Every artifact id a `link.folders` put named in `remove`, in order. */
  readonly removedFromFolders: string[] = [];
  /** `<folder id> <artifact id>`: what the computer filed in a folder and has not removed. */
  private readonly filedByComputer = new Set<string>();
  /** `link.unpublish` answers 500 this many more times. */
  failUnpublish = 0;
  /** Takes `link.events` as a WebSocket: `hello` says `features.eventSocket`. */
  eventSocket = false;
  /**
   * Counts changes for computers that sync from time to time: `hello` says `features.sync`, and `link.changes`, atomic
   * writes, change numbers and `skip` answer. `false`: an older site, which knows none of them.
   */
  sync = true;
  /** Takes Docs and Sheets edited on a computer: `hello` says `features.stores`. */
  stores = false;
  /** What the next pushes are refused with, nothing written. */
  refuseFiles: { status: number; code: string; message: string } | null = null;
  /** The number of the last change here, and what a cursor starts with (another one: the site was restored). */
  changeNumber = 0;
  epoch = 'a';
  /** The most changes, and events, one `link.changes` gives. */
  changesPage = 100;
  /** Artifacts taken off, by id, with the change that did it. */
  readonly removedAt = new Map<string, { change: number; title: string }>();
  /** `hello.limits`. */
  limits = { maxBodyBytes: 50 << 20, maxFileBytes: 20 << 20 };
  /** Every request but sign-ins, in order. */
  readonly requests: Array<{ method: string; route: string; id: string | null; computer: string }> = [];
  /** Runs before a request is answered (a change made on the site just then). */
  onRequest: ((request: { method: string; route: string; id: string | null }) => void | Promise<void>) | null = null;
  /** Routes whose next answers are lost: the request is done, and the connection breaks. Not a file's or an archive's bytes. */
  readonly loseAnswers: string[] = [];
  /** The computer each token was given to, and the events each one passed over (`skip`). */
  private readonly computers = new Map<string, string>();
  readonly skipped = new Map<string, Set<string>>();
  /** A push's answer has no `change.from`, as when the artifact got a number while the push was under way. */
  hidesFrom = false;
  /**
   * The site's process dies in the middle of the next push: these of its files are in place, in no order it promises, and
   * there is no answer and no change number.
   */
  diesIn: ((writes: readonly LinkWrite[]) => readonly LinkWrite[]) | null = null;
  /** Handshakes of it refused this many more times (500). */
  failSockets = 0;
  /** Handshakes of it seen, refused ones too. */
  handshakes = 0;
  private readonly eventSockets = new Set<WebSocketConnection>();
  private serial = 0;
  /** The `Authorization` header of every request and event-socket handshake, in order (`''`: none). */
  readonly authorizations: string[] = [];

  /** Listens on a free port of 127.0.0.1. */
  async start(): Promise<this> {
    this.server = createServer((req, res) => void this.handle(req, res));
    this.server.on('connection', (socket: Socket) => {
      if (this.offline) {
        socket.destroy();
        return;
      }
      this.sockets.add(socket);
      socket.on('close', () => this.sockets.delete(socket));
    });
    this.server.on('upgrade', (req, socket, head) => this.upgrade(req, socket, head));
    await new Promise<void>((done) => this.server!.listen(0, '127.0.0.1', done));
    this.url = `http://127.0.0.1:${(this.server!.address() as { port: number }).port}`;
    return this;
  }

  close(): void {
    for (const socket of this.sockets) socket.destroy();
    this.server?.close();
  }

  /** Goes offline (dropping every connection, the event streams too) or comes back. */
  setOffline(offline: boolean): void {
    this.offline = offline;
    if (offline) {
      for (const socket of this.sockets) socket.destroy();
      this.streams.clear();
    }
  }

  /** Closes the open event streams (the daemon should connect again). */
  dropStreams(): void {
    for (const res of this.streams) res.destroy();
    this.streams.clear();
    for (const socket of this.eventSockets) socket.close();
  }

  /** Open event sockets. */
  get socketCount(): number {
    return this.eventSockets.size;
  }

  /** The handshake of `link.events` over a WebSocket. */
  private upgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    const url = new URL(req.url ?? '/', this.url);
    this.authorizations.push(String(req.headers.authorization ?? ''));
    const token = /^Bearer (.+)$/.exec(String(req.headers.authorization ?? ''))?.[1];
    this.handshakes++;
    if (!this.eventSocket || !url.pathname.endsWith('link.events') || this.failSockets > 0) {
      this.failSockets = Math.max(0, this.failSockets - 1);
      socket.end('HTTP/1.1 500 Internal Server Error\r\nConnection: close\r\n\r\n');
      return;
    }
    if (!token || (this.accessTokens.get(token) ?? 0) <= Date.now()) {
      socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
      return;
    }
    const connection = acceptWebSocket(req, socket, head);
    if (!connection) return;
    this.eventSockets.add(connection);
    connection.handlers = { message: (text) => void (text === 'ping' && connection.sendText('pong')), close: () => this.eventSockets.delete(connection) };
    const after = url.searchParams.get('after');
    this.connects.push(after);
    for (const event of this.eventsFor(this.computers.get(token) ?? '', after)) connection.sendText(JSON.stringify(event));
  }

  /** How many requests came, of one route or of all. */
  count(route?: string, method?: string): number {
    return this.requests.filter((r) => (!route || r.route === route) && (!method || r.method === method)).length;
  }

  /** An artifact made on the site itself. */
  add(artifact: { id: string; type: string; title: string; files: Record<string, string | Buffer> }): FakeArtifact {
    const { id, type, title } = artifact;
    const files = new Map(Object.entries(artifact.files).map(([path, text]) => [path, Buffer.from(text as string)]));
    if (!files.has('.artifact.json')) files.set('.artifact.json', Buffer.from(`${JSON.stringify({ type, id })}\n`));
    const made: FakeArtifact = { id, type, title, files };
    this.artifacts.set(id, made);
    this.touched(made);
    return made;
  }

  /** The person puts an artifact in the site's trash. */
  trash(id: string): void {
    const artifact = this.artifacts.get(id);
    if (!artifact) throw new Error(`no artifact ${id}`);
    this.artifacts.delete(id);
    this.removedAt.set(id, { change: ++this.changeNumber, title: artifact.title });
    this.emit({ type: 'artifact', artifact: id, removed: true });
  }

  /** Something of the artifact changed: its next change number. */
  private touched(artifact: FakeArtifact): number {
    return (artifact.change = ++this.changeNumber);
  }

  /** The events after `after` that nobody acknowledged and `computer` did not pass over. */
  private eventsFor(computer: string, after: string | null): LinkEvent[] {
    const from = after ? this.events.findIndex((e) => e.id === after) + 1 : 0;
    return this.events.slice(from).filter((event) => !this.acked.has(event.id) && !this.skipped.get(computer)?.has(event.id));
  }

  private changesFor(computer: string, since: string | null, after: string | null): LinkChanges {
    const waiting = this.eventsFor(computer, after);
    const events = waiting.slice(0, this.changesPage);
    const out: LinkChanges = { cursor: `${this.epoch}:${this.changeNumber}`, artifacts: [], events, ...(waiting.length > events.length ? { moreEvents: true } : {}) };
    if (since === null) return out;
    const [epoch, number] = since.split(':');
    if (epoch !== this.epoch) return { ...out, reset: true };
    const all = [
      ...[...this.artifacts.values()].map(({ id, title, change = 0 }) => ({ id, title, change })),
      ...[...this.removedAt].map(([id, { change, title }]) => ({ id, title, change, removed: true as const })),
    ]
      .filter((one) => one.change > Number(number))
      .sort((a, b) => a.change - b.change);
    out.artifacts = all.slice(0, this.changesPage);
    if (all.length > out.artifacts.length) Object.assign(out, { cursor: `${this.epoch}:${out.artifacts.at(-1)!.change}`, more: true });
    return out;
  }

  /** Open event streams. */
  get streamCount(): number {
    return this.streams.size;
  }

  /** The newest device sign-in. */
  lastDevice(): FakeDevice | undefined {
    return [...this.devices.values()].at(-1);
  }

  /** Makes every access token run out now. */
  expireAccessTokens(): void {
    for (const token of this.accessTokens.keys()) this.accessTokens.set(token, 0);
  }

  /** Makes every refresh token worthless (the person signed this computer out). */
  revokeRefreshTokens(): void {
    this.refreshTokens.clear();
    this.accessTokens.clear();
  }

  /** Sends an event (now on the open streams, and to the next connections until acknowledged). */
  emit(event: NewLinkEvent): LinkEvent {
    const full = { ...event, id: event.id ?? `ev_${String(++this.serial).padStart(4, '0')}` } as LinkEvent;
    this.events.push(full);
    for (const res of this.streams) this.send(res, full);
    for (const socket of this.eventSockets) socket.sendText(JSON.stringify(full));
    return full;
  }

  /** A person changes (or, with `null`, deletes) a file on the host; a `files` event says so. */
  edit(id: string, path: string, content: string | null, author = 'user:u_kim'): LinkEvent {
    const artifact = this.artifacts.get(id);
    if (!artifact) throw new Error(`no artifact ${id}`);
    if (content === null) artifact.files.delete(path);
    else artifact.files.set(path, Buffer.from(content));
    this.touched(artifact);
    return this.emit({ type: 'files', artifact: id, author, paths: [path] });
  }

  /** Runs `change` over a folder with the artifact's files, as its server there does, and keeps what is in it then. */
  async inFolder<T>(id: string, change: (root: string) => T | Promise<T>): Promise<{ result: T; paths: string[] }> {
    const { files } = this.artifacts.get(id)!;
    const root = tempDir('oa-fake-host-');
    for (const [path, bytes] of files) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), bytes);
    }
    const result = await change(root);
    const now = new Map(
      readdirSync(root, { recursive: true, withFileTypes: true })
        .filter((entry) => entry.isFile())
        .map((entry) => join(entry.parentPath, entry.name))
        .map((file) => [file.slice(root.length + 1).replaceAll('\\', '/'), readFileSync(file)] as const),
    );
    rmSync(root, { recursive: true, force: true });
    const paths = [...new Set([...files.keys(), ...now.keys()])].filter((path) => !files.get(path)?.equals(now.get(path) ?? Buffer.alloc(0)) || !now.has(path));
    files.clear();
    for (const [path, bytes] of now) files.set(path, bytes);
    return { result, paths };
  }

  /** A person changes a doc or a workbook on the site, through what writes it there. */
  async onSite<T>(id: string, change: (root: string) => T | Promise<T>, author = 'user:u_kim'): Promise<T> {
    const { result, paths } = await this.inFolder(id, change);
    this.touched(this.artifacts.get(id)!);
    this.emit({ type: 'files', artifact: id, author, paths });
    return result;
  }

  /** A file's text on the host, `null` when there is none. */
  text(id: string, path: string): string | null {
    return this.artifacts.get(id)?.files.get(path)?.toString('utf8') ?? null;
  }

  private manifestFiles(artifact: FakeArtifact): Record<string, LinkFile> {
    const out: Record<string, LinkFile> = {};
    for (const [path, bytes] of artifact.files) out[path] = { etag: sha256(bytes), size: bytes.length };
    return out;
  }

  /** A guest who joined an artifact through its `role` link (as a person opening it would). */
  addGuest(id: string, role: ShareRole, name = 'Guest'): string {
    const sharing = this.sharingOf(id);
    const guest = { id: `g_${randomBytes(4).toString('hex')}`, name, role, joined: new Date().toISOString(), online: false, active: !!sharing.links[role]?.on && sharing.access !== 'restricted', link: role };
    sharing.guests.push(guest);
    return guest.id;
  }

  private sharingOf(id: string): FakeSharing {
    let sharing = this.sharing.get(id);
    if (!sharing) {
      // A newly published artifact starts restricted, with its links prepared but unusable.
      sharing = { access: 'restricted', links: {}, members: [], guests: [], settings: { viewersCanExport: true, editorsCanAskAgent: true } };
      this.sharing.set(id, sharing);
    }
    for (const role of ROLES) sharing.links[role] ??= { on: !this.siteFolders.has(id), token: randomBytes(8).toString('hex') };
    return sharing;
  }

  private shareView(id: string): ShareView {
    const sharing = this.sharingOf(id);
    const links: ShareView['links'] = {};
    for (const role of ROLES) {
      if (ROLE_RANK[role] > ROLE_RANK[this.linkMaxRole]) continue;
      const link = sharing.links[role]!;
      links[role] = { on: link.on, url: `${this.url}/s/${link.token}` };
    }
    const linksOn = sharing.access !== 'restricted';
    const shared = sharing.members.length > 0 || sharing.access === 'public' || (linksOn && Object.values(links).some((link) => link.on));
    return {
      lan: false,
      links,
      guests: sharing.guests.map(({ link, ...guest }) => ({ ...guest, active: !!sharing.links[link]?.on && linksOn })),
      cloud: { url: `${this.url}/${this.siteFolders.has(id) ? 'f' : 'a'}/${id}`, access: sharing.access, shared, owner: { id: this.user.id, name: this.user.name }, members: sharing.members.map((m) => ({ ...m })), canManage: true, settings: { ...sharing.settings } },
    };
  }

  /** Checks and applies a `link.share` change as the real host does; a refusal is thrown as a {@link HostFailure}. */
  private changeSharing(id: string, body: Record<string, unknown>): void {
    const invalid = (message: string): HostFailure => new HostFailure(400, 'invalid_argument', message);
    const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
    const isRole = (value: unknown): value is ShareRole => ROLES.includes(value as ShareRole);
    const sharing = this.sharingOf(id);
    const steps: Array<() => void> = [];
    if (body.lan !== undefined) {
      if (body.lan === true) throw new HostFailure(400, 'unsupported', 'A cloud host has no local network sharing.');
      if (body.lan !== false) throw invalid('lan is true or false.');
    }
    if (body.access !== undefined) {
      const access = body.access;
      if (access !== 'restricted' && access !== 'link' && access !== 'public') throw invalid('access is restricted, link or public.');
      if (access === 'public' && !this.publicAccess) throw new HostFailure(403, 'not_granted', 'This host does not allow public artifacts.');
      steps.push(() => (sharing.access = access));
    }
    if (body.members !== undefined) {
      if (!isRecord(body.members)) throw invalid('members is {<member id>: role or null}.');
      for (const [member, role] of Object.entries(body.members)) {
        if (role !== null && !isRole(role)) throw invalid('A member role is editor, commenter or viewer (null removes them).');
        const at = member.indexOf(':');
        const kind = at > 0 ? member.slice(0, at) : '';
        const value = at > 0 ? member.slice(at + 1) : '';
        let entry: CloudMember;
        if (kind === 'user') {
          const person = this.people.get(value);
          if (value === this.user.id) throw invalid('The owner is not a member: they always have access.');
          if (!person) throw invalid(`No person ${member}.`);
          entry = { id: `user:${person.id}`, kind: 'user', label: person.name, ...(person.email ? { email: person.email } : {}), role: role ?? 'viewer' };
        } else if (kind === 'email') {
          if (!EMAIL.test(value.trim())) throw invalid(`Not an email address: ${value}.`);
          entry = { id: `email:${value.trim().toLowerCase()}`, kind: 'email', label: value.trim().toLowerCase(), email: value.trim().toLowerCase(), role: role ?? 'viewer' };
        } else if (kind === 'domain') {
          if (!/^[a-z0-9.-]+\.[a-z]{2,}$/i.test(value.replace(/^@/, ''))) throw invalid(`Not a domain: ${value}.`);
          entry = { id: `domain:${value.replace(/^@/, '').toLowerCase()}`, kind: 'domain', label: value.replace(/^@/, '').toLowerCase(), role: role ?? 'viewer' };
        } else throw invalid(`Not a member id: ${member} (user:, email:, domain: or group:).`);
        steps.push(() => {
          sharing.members = sharing.members.filter((m) => m.id !== entry.id);
          if (role !== null) sharing.members.push(entry);
        });
      }
    }
    if (body.settings !== undefined) {
      if (!isRecord(body.settings)) throw invalid('settings is {viewersCanExport?, editorsCanAskAgent?}.');
      for (const [name, on] of Object.entries(body.settings)) {
        if ((name !== 'viewersCanExport' && name !== 'editorsCanAskAgent') || typeof on !== 'boolean') throw invalid('settings is {viewersCanExport?, editorsCanAskAgent?} with true or false.');
        steps.push(() => (sharing.settings[name as 'viewersCanExport'] = on));
      }
    }
    const turnedOn = new Set<ShareRole>();
    if (body.links !== undefined) {
      if (!isRecord(body.links)) throw invalid('links is {editor|commenter|viewer: boolean}.');
      for (const [role, on] of Object.entries(body.links)) {
        if (!isRole(role) || typeof on !== 'boolean') throw invalid('links is {editor|commenter|viewer: boolean}.');
        if (on && ROLE_RANK[role] > ROLE_RANK[this.linkMaxRole]) throw new HostFailure(403, 'not_granted', `Links on this host give at most ${this.linkMaxRole}.`);
        if (on) turnedOn.add(role);
        steps.push(() => (sharing.links[role]!.on = on));
      }
    }
    if (body.reset !== undefined) {
      const roles: unknown[] = Array.isArray(body.reset) ? body.reset : [body.reset];
      for (const role of roles) {
        if (!isRole(role)) throw invalid('reset lists editor, commenter or viewer.');
        steps.push(() => {
          sharing.links[role]!.token = randomBytes(8).toString('hex');
          sharing.guests = sharing.guests.filter((g) => g.link !== role);
        });
      }
    }
    if (body.guests !== undefined) {
      if (!isRecord(body.guests)) throw invalid('guests is {<guest id>: role or null}.');
      for (const [guestId, role] of Object.entries(body.guests)) {
        const guest = sharing.guests.find((g) => g.id === guestId);
        if (!guest) throw new HostFailure(404, 'not_found', `No guest ${guestId}.`);
        if (role === null) {
          steps.push(() => (sharing.guests = sharing.guests.filter((g) => g.id !== guestId)));
          continue;
        }
        if (!isRole(role)) throw invalid('A guest role is editor, commenter or viewer (null removes them).');
        if (!turnedOn.has(role) && !sharing.links[role]?.on) throw new HostFailure(409, 'conflict', `The ${role} link is off.`);
        steps.push(() => {
          guest.link = role;
          guest.role = role;
        });
      }
    }
    for (const step of steps) step();
  }

  /** `hello.features`. */
  private features(): Record<string, 1> {
    const on = { agents: this.agents, eventSocket: this.eventSocket, pages: this.pages, requests: this.follows, share: this.share, folders: this.share && this.folders, sync: this.sync, stores: this.sync && this.stores };
    return Object.fromEntries(Object.entries(on).flatMap(([name, has]) => (has ? [[name, 1 as const]] : [])));
  }

  /** `hello.capabilities`: {@link capabilities}, else the live caps with `guests: false` while {@link guests} is off. */
  private helloCapabilities(): Record<string, unknown> | null {
    if (this.capabilities) return this.capabilities;
    if (this.guests) return null;
    return { live: { access: ['restricted', 'link', 'public'], roles: ['viewer', 'commenter', 'editor'], people: ['user', 'email'], ...(this.folders ? { folders: true } : {}), guests: false } };
  }

  /** `link.folders`, `link.folders.stop` and `link.folder.share`, with the real host's checks. */
  private folderRoute(
    route: string,
    req: IncomingMessage,
    url: URL,
    bearer: string,
    body: () => Record<string, unknown>,
    json: (status: number, body: unknown) => void,
    fail: (status: number, code: string, message: string) => void,
  ): void {
    if (!this.share || !this.folders) return fail(404, 'not_found', `${route}: no such route`);
    if (!(this.scopes.get(bearer) ?? []).includes('share')) {
      return json(403, { code: 'scope_missing', message: 'This computer was connected to the site before it could change sharing from here, so it may not.' });
    }
    const byKey = (key: unknown): FakeFolder | null => [...this.siteFolders.values()].find((f) => typeof key === 'string' && f.key === key) ?? null;
    if (route === 'folders') {
      const ask = body();
      this.folderPuts.push(ask);
      if (typeof ask.key !== 'string' || !ask.key || typeof ask.name !== 'string' || !Array.isArray(ask.folders) || !Array.isArray(ask.items)) {
        return fail(400, 'invalid_argument', 'key, name, folders and items.');
      }
      const subs = ask.folders as Array<{ key: string; name: string; parent: string | null }>;
      const keys = new Set(subs.map((f) => f.key));
      for (const sub of subs) if (sub.parent !== null && !keys.has(sub.parent)) return fail(400, 'invalid_argument', `Unknown parent ${sub.parent}.`);
      const items = ask.items as Array<{ artifact: string; folder: string | null }>;
      for (const item of items) {
        if (!this.artifacts.has(item.artifact)) return fail(404, 'not_found', `No artifact ${item.artifact} of yours on this site.`);
        if (item.folder !== null && !keys.has(item.folder)) return fail(400, 'invalid_argument', `Unknown folder ${item.folder}.`);
      }
      const now = new Date().toISOString();
      let folder = byKey(ask.key);
      const created = !folder;
      if (!folder) {
        folder = { id: `fld_${randomBytes(6).toString('hex')}`, key: ask.key, name: ask.name, description: '', home: null, folders: new Map(), items: [], createdAt: now, updatedAt: now };
        this.siteFolders.set(folder.id, folder);
        const access = ask.access as { general?: unknown; role?: unknown } | undefined;
        if (access?.general === 'link' || access?.general === 'restricted') {
          const sharing = this.sharingOf(folder.id);
          sharing.access = access.general;
          // A newly shared folder opens only the requested role, just like the site's folder route.
          if (access.general === 'link') {
            for (const role of ROLES) sharing.links[role]!.on = role === (access.role ?? 'viewer');
          }
        }
      }
      // `remove`: filed here before, in the folder no longer; each still in it goes to the top level.
      const removed = Array.isArray(ask.remove) ? (ask.remove as unknown[]).filter((r): r is string => typeof r === 'string') : [];
      this.removedFromFolders.push(...removed);
      const kept = new Map<string, { id: string; name: string; parent: string | null }>();
      for (const sub of subs) kept.set(sub.key, { id: folder.folders.get(sub.key)?.id ?? `fld_${randomBytes(6).toString('hex')}`, name: sub.name, parent: sub.parent });
      Object.assign(folder, {
        name: ask.name,
        description: typeof ask.description === 'string' ? ask.description : '',
        home: typeof ask.home === 'string' ? ask.home : null,
        folders: kept,
        items: [
          ...items.map((i) => ({ artifact: i.artifact, folder: i.folder })),
          // What the computer did not list and did not remove stays (others' and what it never filed).
          ...folder.items.filter((i) => !items.some((n) => n.artifact === i.artifact) && !removed.includes(i.artifact) && !this.filedByComputer.has(`${folder!.id} ${i.artifact}`)),
        ],
        updatedAt: now,
      });
      for (const i of items) this.filedByComputer.add(`${folder.id} ${i.artifact}`);
      for (const r of removed) this.filedByComputer.delete(`${folder.id} ${r}`);
      return json(created ? 201 : 200, { folder: { id: folder.id, url: `${this.url}/f/${folder.id}` }, folders: Object.fromEntries([...kept].map(([key, sub]) => [key, sub.id])), created });
    }
    if (route === 'folders.stop') {
      const folder = byKey(body().key);
      if (!folder) return fail(404, 'not_found', 'No such folder of yours on this site.');
      folder.key = null;
      this.sharing.delete(folder.id);
      return json(200, {});
    }
    // folder.share
    const id = req.method === 'GET' ? url.searchParams.get('id') : body().id;
    const folder = typeof id === 'string' ? this.siteFolders.get(id) : undefined;
    if (!folder) return fail(404, 'not_found', 'No such folder of yours on this site.');
    const view = (): Record<string, unknown> => {
      const v = this.shareView(folder.id) as unknown as { links: unknown; cloud: Record<string, unknown> };
      return { id: folder.id, name: folder.name, links: v.links, cloud: { ...v.cloud }, inherited: [] };
    };
    if (req.method === 'GET') {
      this.folderShareReads++;
      return json(200, view());
    }
    const ask = body();
    if (ask.access === 'public') return fail(400, 'invalid_argument', 'A folder is restricted or link.');
    try {
      this.changeSharing(folder.id, ask);
    } catch (error) {
      if (error instanceof HostFailure) return fail(error.status, error.code, error.message);
      throw error;
    }
    this.shareChanges.push(ask);
    return json(200, view());
  }

  /** Tokens for one more computer, as an approved sign-in gives them. */
  connect(computer: string, scopes: string[] = ['link']): ReturnType<FakeHost['issue']> {
    return this.issue(scopes, computer);
  }

  private issue(scopes: string[] = ['link'], computer = `pc_${this.computers.size + 1}`): { access_token: string; refresh_token: string; expires_in: number; user: { id: string; name: string } } {
    const access = `at_${randomBytes(8).toString('hex')}`;
    const refresh = `rt_${randomBytes(8).toString('hex')}`;
    this.accessTokens.set(access, Date.now() + this.accessTtl * 1000);
    this.refreshTokens.add(refresh);
    this.scopes.set(access, scopes);
    this.scopes.set(refresh, scopes);
    this.computers.set(access, computer);
    this.computers.set(refresh, computer);
    return { access_token: access, refresh_token: refresh, expires_in: this.accessTtl, user: this.user };
  }

  private send(res: ServerResponse, event: LinkEvent): void {
    res.write(`id: ${event.id}\ndata: ${JSON.stringify(event)}\n\n`);
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    this.authorizations.push(String(req.headers.authorization ?? ''));
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const raw = Buffer.concat(chunks);
    const url = new URL(req.url ?? '/', this.url);
    const json = (status: number, body: unknown): void => {
      const lost = this.loseAnswers.indexOf(url.pathname.split('open-artifacts.link.')[1] ?? '');
      if (lost >= 0) {
        this.loseAnswers.splice(lost, 1);
        res.destroy();
        return;
      }
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    const fail = (status: number, code: string, message: string): void => json(status, { code, message });
    const body = (): Record<string, unknown> => (raw.length ? (JSON.parse(raw.toString('utf8')) as Record<string, unknown>) : {});
    // What an Open Artifacts site answers at its health address: what a client reads to know it runs Link.
    if (url.pathname === '/__open-artifacts/health' && req.method === 'GET') return json(200, { openArtifacts: 1, ok: true });
    const prefix = '/api/open-artifacts.link.';
    if (!url.pathname.startsWith(prefix)) return fail(404, 'not_found', 'no such route');
    const route = url.pathname.slice(prefix.length);

    if (route === 'device') {
      const device: FakeDevice = { deviceCode: `dc_${randomBytes(6).toString('hex')}`, userCode: `ABCD-${String(this.devices.size + 1).padStart(4, '0')}`, state: 'pending', slowDowns: 0, polls: [] };
      this.devices.set(device.deviceCode, device);
      return json(200, {
        device_code: device.deviceCode,
        user_code: device.userCode,
        verification_uri: `${this.url}/link`,
        verification_uri_complete: `${this.url}/link?code=${device.userCode}`,
        expires_in: 600,
        interval: this.interval,
      });
    }
    if (route === 'token') {
      const ask = body();
      if (ask.grant_type === 'device_code') {
        const device = this.devices.get(String(ask.device_code));
        if (!device) return json(400, { error: 'expired_token' });
        device.polls.push(Date.now());
        if (device.slowDowns > 0) {
          device.slowDowns--;
          return json(400, { error: 'slow_down' });
        }
        if (device.state === 'denied') return json(400, { error: 'access_denied', error_description: 'The person refused.' });
        if (device.state === 'pending') return json(400, { error: 'authorization_pending' });
        this.devices.delete(device.deviceCode);
        return json(200, this.issue(this.deviceScopes ?? (this.share ? ['link', 'share'] : ['link'])));
      }
      if (ask.grant_type === 'refresh_token') {
        const token = String(ask.refresh_token);
        if (!this.refreshTokens.has(token)) return json(400, { error: 'expired_token', error_description: 'Sign in again.' });
        this.refreshTokens.delete(token);
        this.refreshes++;
        if (this.refreshDelayMs) await new Promise((done) => setTimeout(done, this.refreshDelayMs));
        // A refresh keeps the token's scopes: it never adds one.
        return json(200, this.issue(this.scopes.get(token) ?? ['link'], this.computers.get(token)));
      }
      return json(400, { error: 'access_denied' });
    }

    const bearer = /^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1] ?? '';
    const until = this.accessTokens.get(bearer);
    if (!until || until <= Date.now()) return fail(401, 'unauthorized', 'Sign in.');
    const computer = this.computers.get(bearer) ?? '';
    const about = url.searchParams.get('id') ?? (raw.length && raw[0] === 0x7b ? String(body().id ?? '') || null : null);
    this.requests.push({ method: req.method ?? 'GET', route, id: about, computer });
    await this.onRequest?.({ method: req.method ?? 'GET', route, id: about });

    switch (route) {
      case 'hello':
        return json(200, {
          openArtifacts: 1,
          version: '0.12.3',
          user: this.user,
          limits: this.limits,
          ...(Object.keys(this.features()).length ? { features: this.features() } : {}),
          ...(this.helloCapabilities() ? { capabilities: this.helloCapabilities() } : {}),
          ...(this.siteName ? { site: { name: this.siteName } } : {}),
          scopes: this.scopes.get(bearer) ?? ['link'],
        });
      case 'folders':
      case 'folders.stop':
      case 'folder.share':
        return this.folderRoute(route, req, url, bearer, body, json, fail);
      case 'artifacts': {
        const flags = url.searchParams.get('sharing') === '1' && this.share && this.scopes.get(bearer)?.includes('share');
        if (flags) this.summaryReads++;
        const artifacts = [...this.artifacts.values()].map(({ id, type, title }) => {
          const state = this.sharing.get(id);
          const shared = !!state && (state.members.length > 0 || state.access === 'public' || (state.access === 'link' && Object.values(state.links).some((link) => link.on)));
          return { id, type, title, url: `${this.url}/a/${id}`, ...(flags ? { shared } : {}) };
        });
        return json(200, { artifacts });
      }
      case 'share': {
        if (!this.share) return fail(404, 'not_found', `${route}: no such route`);
        if (!(this.scopes.get(bearer) ?? []).includes('share')) {
          return json(403, { code: 'scope_missing', message: 'This computer was connected to the site before it could change sharing from here, so it may not.', fix: 'Connect this computer to the site again (and approve it): the approval lets it change the sharing of your artifacts.' });
        }
        if (this.shareDelayMs) await new Promise((done) => setTimeout(done, this.shareDelayMs));
        if (req.method === 'GET') {
          this.shareReads++;
          const id = url.searchParams.get('id') ?? '';
          if (!this.artifacts.has(id)) return fail(404, 'not_found', 'No such artifact.');
          return json(200, this.shareView(id));
        }
        const ask = body();
        if (typeof ask.id !== 'string') return fail(400, 'invalid_argument', 'The body is {id, …changes} (a ShareRequest).');
        if (!this.artifacts.has(ask.id)) return fail(404, 'not_found', 'No such artifact.');
        try {
          this.changeSharing(ask.id, ask);
        } catch (error) {
          if (error instanceof HostFailure) return fail(error.status, error.code, error.message);
          throw error;
        }
        this.shareChanges.push(ask);
        return json(200, this.shareView(ask.id));
      }
      case 'requests': {
        if (!this.follows) return fail(404, 'not_found', `${route}: no such route`);
        if (this.failRequests > 0) {
          this.failRequests--;
          return fail(500, 'server_failed', 'The report failed.');
        }
        this.requestStates.push(...((body().states as Array<{ artifact: string; id: string; kind: string; state: string }>) ?? []));
        return json(200, {});
      }
      case 'agents': {
        if (!this.agents) return fail(404, 'not_found', `${route}: no such route`);
        this.agentsSaid.push(body().agents as LinkAgentState[]);
        return json(200, {});
      }
      case 'capabilities': {
        if (!this.pages) return fail(404, 'not_found', `${route}: no such route`);
        const ask = body() as { id: string; capabilities: Record<string, unknown> };
        if (!this.artifacts.has(ask.id)) return fail(404, 'not_found', 'No such artifact.');
        this.capabilityLog.push(ask);
        this.touched(this.artifacts.get(ask.id)!);
        return json(200, {});
      }
      case 'import': {
        const id = url.searchParams.get('id') ?? '';
        if (this.capabilities && this.capabilities.live === null) {
          return json(403, { code: 'upgrade_required', message: 'Live artifacts need another plan.', current: { url: `${this.url}/upgrade` } });
        }
        if (this.artifacts.has(id)) return fail(409, 'conflict', `${id} is here already.`);
        const files = new Map<string, Buffer>();
        for (const [name, read] of readZip(raw, 100 << 20)) {
          const path = name.split('/').slice(1).join('/');
          if (path && !path.endsWith('/')) files.set(path, read());
        }
        const artifact: FakeArtifact = { id, type: url.searchParams.get('type') ?? '', title: url.searchParams.get('title') ?? '', files };
        // As the real host: the title the content declares wins over the one in the query.
        artifact.title = titleOf(artifact) ?? artifact.title;
        if (url.searchParams.get('useDefaultFolder') === '1') this.defaultFolderImports.add(id);
        this.artifacts.set(id, artifact);
        this.removedAt.delete(id);
        this.touched(artifact);
        return json(201, { id, url: `${this.url}/a/${id}`, type: artifact.type, title: artifact.title, files: this.manifestFiles(artifact) } satisfies LinkArtifact);
      }
      case 'rename': {
        const ask = body() as { id: string; title: string; expectedTitle?: string };
        const artifact = this.artifacts.get(ask.id);
        if (!artifact) return fail(404, 'not_found', 'No such artifact.');
        if (ask.expectedTitle !== artifact.title) return fail(409, 'conflict', 'The title changed on the site.');
        artifact.title = ask.title;
        this.touched(artifact);
        return json(200, { title: artifact.title });
      }
      case 'manifest': {
        const artifact = this.artifacts.get(url.searchParams.get('id') ?? '');
        if (!artifact) return fail(404, 'not_found', 'No such artifact.');
        return json(200, { id: artifact.id, title: artifact.title, files: this.manifestFiles(artifact), ...(this.sync ? { change: artifact.change ?? 0 } : {}) });
      }
      case 'changes':
        if (!this.sync) return fail(404, 'not_found', `${route}: no such route`);
        return json(200, this.changesFor(computer, url.searchParams.get('since'), url.searchParams.get('after')));
      case 'export': {
        const artifact = this.artifacts.get(url.searchParams.get('id') ?? '');
        if (!artifact) return fail(404, 'not_found', 'No such artifact.');
        const mtime = new Date();
        const zip = await zipBytes([...artifact.files].map(([path, data]) => ({ name: `${artifact.id}/${path}`, file: '', data, size: data.length, mode: 0o644, mtime })));
        res.writeHead(200, { 'Content-Type': 'application/zip' });
        res.end(zip);
        return;
      }
      case 'files': {
        if (req.method === 'GET') {
          const bytes = this.artifacts.get(url.searchParams.get('id') ?? '')?.files.get(url.searchParams.get('path') ?? '');
          if (!bytes) return fail(404, 'not_found', 'No such file.');
          res.writeHead(200, { 'Content-Type': 'application/octet-stream', ETag: `"${sha256(bytes)}"` });
          res.end(bytes);
          return;
        }
        if (raw.length > this.limits.maxBodyBytes) return fail(413, 'too_large', 'The request is larger than this site takes.');
        const ask = body() as unknown as LinkFilesRequest;
        const artifact = this.artifacts.get(String(ask.id));
        if (!artifact) return fail(404, 'not_found', 'No such artifact.');
        if (this.refuseFiles) return fail(this.refuseFiles.status, this.refuseFiles.code, this.refuseFiles.message);
        const etagNow = (path: string): string | null => (artifact.files.has(path) ? sha256(artifact.files.get(path)!) : null);
        const results: LinkWriteResult[] = [];
        // Checked as a whole first: one refused path fails the push, and nothing is written.
        const store = this.sync && this.stores && ask.atomic ? STORES[artifact.type] : undefined;
        const refused = (ask.writes ?? []).find(({ path }) => (store && serverWrittenPath(path) ? ownStorePath(path) : REFUSED.test(path)));
        if (refused) {
          this.writes.push(...(ask.writes ?? []));
          return fail(400, 'invalid_argument', `${refused.path}: a sync never writes it.`);
        }
        const stale = (write: LinkWrite): boolean => write.if_match !== undefined && write.if_match !== etagNow(write.path);
        if (this.sync && ask.atomic && ask.writes.some(stale)) {
          this.refusals++;
          return json(200, { results: ask.writes.map((write) => ({ path: write.path, etag: etagNow(write.path), ...(stale(write) ? { conflict: true } : {}) })), refused: true });
        }
        if (this.diesIn) {
          for (const { path, content } of this.diesIn(ask.writes)) {
            if (content === null) artifact.files.delete(path);
            else artifact.files.set(path, Buffer.from(content, 'base64'));
          }
          this.diesIn = null;
          res.destroy();
          return;
        }
        const inStore = store ? ask.writes.filter(({ path }) => serverWrittenPath(path)) : [];
        if (store && inStore.length) {
          const files = inStore.map(({ path, content }) => ({ path, if_match: etagNow(path), content }));
          const by = { id: 'owner', name: 'Ada', agent: true as const };
          try {
            await this.inFolder(artifact.id, (root) => runStoreAction(STORE_ACTIONS.apply, { store, root, hosted: true }, { files, by }));
          } catch (error) {
            const { status, code, message } = error as { status?: number; code?: string; message: string };
            return fail(status ?? 500, code ?? 'server_failed', message);
          }
        }
        const from = artifact.change ?? 0;
        for (const write of ask.writes ?? []) {
          if (inStore.includes(write)) {
            this.writes.push(write);
            results.push({ path: write.path, etag: etagNow(write.path) });
            continue;
          }
          this.writes.push(write);
          const have = artifact.files.get(write.path);
          const etag = have ? sha256(have) : null;
          if (write.if_match !== undefined && write.if_match !== etag) {
            results.push({ path: write.path, conflict: true, etag });
            continue;
          }
          if (write.content === null) {
            artifact.files.delete(write.path);
            results.push({ path: write.path, etag: null });
          } else {
            const bytes = Buffer.from(write.content, 'base64');
            artifact.files.set(write.path, bytes);
            results.push({ path: write.path, etag: sha256(bytes) });
          }
        }
        const wrote = results.some((result) => !('conflict' in result));
        const change = wrote ? { change: { ...(this.hidesFrom ? {} : { from }), to: this.touched(artifact) } } : {};
        const answer: LinkFilesResult = { results, ...(this.sync ? change : {}) };
        const title = titleOf(artifact);
        if (title && title !== artifact.title && wrote) answer.title = artifact.title = title;
        return json(200, answer);
      }
      case 'events': {
        const after = url.searchParams.get('after');
        this.connects.push(after);
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store' });
        res.write(': hello\n\n');
        for (const event of this.eventsFor(computer, after)) this.send(res, event);
        this.streams.add(res);
        res.on('close', () => this.streams.delete(res));
        return;
      }
      case 'ack': {
        if (this.failAck) {
          this.failedAcks++;
          return fail(500, 'server_failed', 'The ack failed.');
        }
        const ids = (body().ids as string[]) ?? [];
        this.ackLog.push(ids);
        for (const id of ids) this.acked.add(id);
        const skip = this.sync && Array.isArray(body().skip) ? (body().skip as string[]) : [];
        if (skip.length) this.skipped.set(computer, new Set([...(this.skipped.get(computer) ?? []), ...skip]));
        if (body().follows === true) for (const id of ids) this.followed.add(id);
        return json(200, {});
      }
      case 'call': {
        const ask = body() as { id: string; action: string; args: Record<string, unknown> };
        this.calls.push(ask);
        if (!this.artifacts.has(ask.id)) return fail(404, 'not_found', 'No such artifact.');
        try {
          return json(200, await this.onCall(ask.id, ask.action, ask.args ?? {}));
        } catch (error) {
          const failure = error instanceof HostFailure ? error : new HostFailure(500, 'server_failed', String((error as Error)?.message ?? error));
          return fail(failure.status, failure.code, failure.message);
        }
      }
      case 'unpublish': {
        if (this.failUnpublish > 0) {
          this.failUnpublish--;
          return fail(500, 'server_failed', 'The unpublish failed.');
        }
        const id = String(body().id);
        const gone = this.artifacts.get(id);
        if (!this.artifacts.delete(id)) return fail(404, 'not_found', 'No such artifact.');
        this.removedAt.set(id, { change: ++this.changeNumber, title: gone!.title });
        this.sharing.delete(id);
        return json(200, {});
      }
      default:
        return fail(404, 'not_found', `${route}: no such route`);
    }
  }
}
