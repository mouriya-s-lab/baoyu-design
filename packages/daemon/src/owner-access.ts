/**
 * Optional HTTPS access to the owner's library. The daemon's existing loopback listener, its credentials and the
 * servers started for each type stay private. On a single DNS name or IP address, distinct ports give the Shell,
 * each editor and each frame their own browser origins. The port assignments survive restarts so browser storage
 * never moves from one artifact to another.
 */
import { randomBytes, randomInt, timingSafeEqual, X509Certificate } from 'node:crypto';
import { existsSync, readFileSync, unlinkSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createServer, type Server } from 'node:https';
import { isIP } from 'node:net';
import { isAbsolute } from 'node:path';
import type { Duplex } from 'node:stream';
import { createSecureContext } from 'node:tls';
import { LIBRARY_ROUTES as R, MEDIA_LIBRARY_ROUTES, OpenArtifactsError, OWNER_SIGN_OUT_PATH, PWA_MANIFEST_PATH, SAMPLE_LIBRARY_ROUTES, SEND_LIBRARY_ROUTES, SHARES_ROUTES, SITES_ROUTES, WEB_SHARE_ROUTES } from '@openartifactsai/protocol';
import { artifactHostOf, typeHostOf } from '@openartifactsai/protocol/local-names';
import { files, readJson, writeJson } from './paths.ts';

export interface OwnerOptions {
  host: string;
  name: string;
  port: number;
  lastPort: number;
  cert: string;
  key: string;
}

export interface OwnerStatus {
  enabled: boolean;
  origin?: string;
  host?: string;
  lastPort?: number;
  listening?: number[];
  problem?: string;
  loginCode?: string;
}

interface Handler {
  request(req: IncomingMessage, res: ServerResponse): Promise<void>;
  page(req: IncomingMessage, res: ServerResponse): Promise<void>;
  upgrade(req: IncomingMessage, socket: Duplex, head: Buffer): Promise<void>;
  log(line: string): void;
}

const CODE_MS = 5 * 60_000;
/** Wrong tries that cancel a sign-in code. With 60 random bits, guessing within them is out of reach. */
const CODE_TRIES = 5;
/** Crockford's base 32: no I, L, O or U, so a code read off a terminal is typed back without mix-ups. */
const CODE_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const SESSION_MS = 12 * 60 * 60_000;
const COOKIE = '__Host-oa-owner';
const secret = () => randomBytes(24).toString('base64url');
const invalid = (message: string) => new OpenArtifactsError('invalid_argument', message);

/** A single-use sign-in code: twelve characters in groups of four (`7K2M-Q9XD-4HTR`), easy to type on a phone. */
function signInCode(): string {
  const chars = Array.from({ length: 12 }, () => CODE_ALPHABET[randomInt(CODE_ALPHABET.length)]);
  return [0, 4, 8].map((at) => chars.slice(at, at + 4).join('')).join('-');
}

/** Case, spaces and dashes do not matter, and the letters people take for digits count as those digits. */
function codeKey(value: string): string {
  return value.toUpperCase().replace(/[\s-]+/g, '').replace(/O/g, '0').replace(/[IL]/g, '1');
}

function optionsOf(input: Partial<OwnerOptions>): OwnerOptions {
  if (!input || typeof input !== 'object') throw invalid('Expected owner access settings.');
  const { host, name, port, lastPort, cert, key } = input;
  if (typeof host !== 'string' || !isIP(host)) throw invalid('--host must be a local IP address.');
  if (!name || typeof name !== 'string' || name === '0.0.0.0' || name === '::' || typeHostOf(name) || artifactHostOf(name) ||
      (!isIP(name) && !/^[a-z\d](?:[a-z\d.-]*[a-z\d])?$/i.test(name))) {
    throw invalid('Give --name <DNS name or IP> for the address the browser uses.');
  }
  if (typeof port !== 'number' || typeof lastPort !== 'number' || !Number.isInteger(port) || !Number.isInteger(lastPort) ||
      port < 1 || lastPort > 65535 || lastPort <= port) throw invalid('Choose a port and a higher --last-port, both from 1 to 65535.');
  if (typeof cert !== 'string' || typeof key !== 'string' || !isAbsolute(cert) || !isAbsolute(key)) throw invalid('Give --cert and --key paths to the HTTPS certificate and private key.');
  const literal = `https://${isIP(name) === 6 ? '[' + name + ']' : name}`;
  if (!URL.canParse(literal)) throw invalid('Give --name as a DNS name or IP address.');
  const url = new URL(literal);
  const normalized = url.hostname.replace(/^\[|\]$/g, '');
  if (isIP(name) !== 6 && normalized !== name.toLowerCase()) throw invalid('Give the literal DNS name or IP the browser uses.');
  return { host, name: normalized, port, lastPort, cert, key };
}

function address(name: string, port: number): URL {
  return new URL(`https://${isIP(name) === 6 ? '[' + name + ']' : name}:${port}`);
}

// Only the browser API. In particular, the CLI's controls, agent tools, MCP and the Type and Harness APIs are absent.
const browserRoutes = new Set<string>([
  R.artifacts, R.artifact, R.types, R.harnesses, R.accessStatus, R.setAgentAccess, R.events, R.share, R.archive,
  R.thumbnail, R.thumbnailPick, R.thumbnailView, R.restore, R.open, R.boot, R.preview, R.create, R.blank,
  R.assign, R.start, R.sessionModels, R.update, R.duplicate, R.folders, R.foldersCreate, R.foldersUpdate,
  R.foldersDelete, R.foldersMove, R.foldersSuggestions, R.foldersSuggestionsDismiss, R.foldersShareFacts,
  R.foldersShareStatus, R.foldersShare, R.foldersShareSettings, R.foldersShareStop, R.foldersShareExclude,
  R.folderShare, R.designSystemsDefault, R.delete, R.ask, R.attach, R.source, R.unrestrict, R.import,
  R.typesNew, R.typesFrom, R.typesEnable, R.typesDisable, R.typesTrust, R.typesAttribution, R.typesPreview, R.typesPack, R.typesInstall,
  R.typesUninstall, R.typesUpdate, R.typesSites, R.marketplaces, R.marketplacesEntries, R.marketplacesSearch,
  R.marketplacesImage, R.marketplacesAdd, R.marketplacesRemove, R.marketplacesUpdate,
  R.statistics, R.statisticsNotice, R.statisticsSet, R.statisticsClear,
  R.runtimeStatus, R.runtimeCheck, R.runtimeChangelog, R.runtimeUpdate, R.runtimePolicy, R.runtimeRestart,
  ...Object.values(SITES_ROUTES), ...Object.values(SHARES_ROUTES), ...Object.values(WEB_SHARE_ROUTES),
  ...Object.values(SAMPLE_LIBRARY_ROUTES), ...Object.values(MEDIA_LIBRARY_ROUTES),
  // A service sends a browser back to this computer's own address only, where its sign-in began.
  ...Object.values(SEND_LIBRARY_ROUTES).filter((route) => route !== SEND_LIBRARY_ROUTES.sendCallback), 'type.icon', 'remotes', 'cloud.settings', 'remotes.add',
  'remotes.add.cancel', 'remotes.add.wait', 'artifacts.publish', 'artifacts.unpublish', 'artifacts.data',
]);

function ownerPath(path: string): boolean {
  const prefix = '/api/open-artifacts.';
  return path === OWNER_SIGN_OUT_PATH || path === '/' || path === '/index.html' || path === '/favicon.ico' || path === PWA_MANIFEST_PATH || /^\/a\/art_[0-9a-z]+\/?$/.test(path) ||
    path.startsWith('/_open-artifacts/home/') || path.startsWith('/_open-artifacts/shell/') || (path.startsWith(prefix) && browserRoutes.has(path.slice(prefix.length)));
}

/** No scripts, imported assets, credentials in URLs, or arbitrary redirect targets. Colors follow the library page. */
function loginPage(res: ServerResponse, chinese: boolean, retry = false): void {
  const w = chinese
    ? {
        title: '登录作品库',
        step: '在运行 Open Artifacts 的电脑上，打开终端运行：',
        then: '把它显示的登录码填在下面。每个登录码只能用一次，5 分钟内有效，输错 5 次就会作废。',
        warning: '登录码不对：可能输错了、已经用过或已过期。请重新获取一个再试。',
        label: '登录码',
        button: '登录',
        foot: '只在你自己的设备上登录：登录后，这个浏览器可以管理整个作品库。',
      }
    : {
        title: 'Sign in to your library',
        step: 'On the computer running Open Artifacts, run this in a terminal:',
        then: 'Enter the code it prints. Each code works once, for 5 minutes, and stops working after 5 wrong tries.',
        warning: 'That code didn’t work. It may be mistyped, already used or expired. Get a new code and try again.',
        label: 'Sign-in code',
        button: 'Sign in',
        foot: 'Sign in only on your own devices. A signed-in browser can manage the whole library.',
      };
  res.writeHead(retry ? 401 : 200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'" });
  res.end(`<!doctype html><html lang="${chinese ? 'zh-CN' : 'en'}"><meta charset=utf-8><meta name=viewport content="width=device-width,initial-scale=1"><meta name=color-scheme content="light dark"><title>${w.title} · Open Artifacts</title>
<style>
:root{color-scheme:light dark;--bg:#f2f2f0;--card:#fff;--fg:#1c1c1a;--muted:#5c5c57;--line:rgb(0 0 0/.1);--strong:rgb(0 0 0/.2);--hover:rgb(0 0 0/.05);--accent:#2563eb;--on-accent:#fff;--danger:#c2410c}
@media (prefers-color-scheme:dark){:root{--bg:#1a1a19;--card:#242423;--fg:#ededeb;--muted:#a8a8a3;--line:rgb(255 255 255/.1);--strong:rgb(255 255 255/.2);--hover:rgb(255 255 255/.07);--accent:#60a5fa;--on-accent:#0b1220;--danger:#fb923c}}
*{box-sizing:border-box}
body{margin:0;display:grid;min-height:100vh;place-items:center;padding:24px 16px;background:var(--bg);color:var(--fg);font:14px/20px Inter,ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif;-webkit-font-smoothing:antialiased}
main{width:min(400px,100%);padding:28px 24px 24px;border:.5px solid var(--line);border-radius:12px;background:var(--card)}
.brand{margin:0;color:var(--muted);font-size:13px;font-weight:500}
h1{margin:6px 0 16px;font-size:20px;font-weight:600;line-height:28px}
p{margin:0 0 8px;color:var(--muted);font-size:13px}
code{display:block;margin:0 0 12px;padding:6px 10px;border-radius:8px;background:var(--hover);color:var(--fg);font:12px/18px ui-monospace,SFMono-Regular,Menlo,monospace;overflow-wrap:anywhere;user-select:all}
form{margin:20px 0 0}
label{display:block;margin:0 0 6px;font-size:13px;font-weight:500}
input{display:block;width:100%;height:40px;margin:0 0 12px;padding:0 12px;border:.5px solid var(--strong);border-radius:8px;background:var(--card);color:var(--fg);font:500 16px/20px ui-monospace,SFMono-Regular,Menlo,monospace;letter-spacing:.08em;text-transform:uppercase;outline:none}
input::placeholder{color:var(--muted);opacity:.6;letter-spacing:.08em}
input:focus{border-color:var(--accent);box-shadow:0 0 0 .5px var(--accent)}
input[aria-invalid=true]{border-color:var(--danger);box-shadow:0 0 0 .5px var(--danger)}
button{display:block;width:100%;height:36px;border:0;border-radius:8px;background:var(--accent);color:var(--on-accent);font:inherit;font-weight:500;cursor:pointer}
button:hover{filter:brightness(1.08)}
button:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
[role=alert]{margin:-4px 0 12px;color:var(--danger)}
.foot{margin:16px 0 0;font-size:12px;line-height:18px}
</style>
<main><p class=brand>Open Artifacts</p><h1>${w.title}</h1><p>${w.step}</p><code>open-artifacts access code</code><p>${w.then}</p>
<form method=post><label for=code>${w.label}</label><input id=code type=text name=code autocomplete=one-time-code autocapitalize=characters autocorrect=off spellcheck=false placeholder=XXXX-XXXX-XXXX required autofocus maxlength=64${retry ? ' aria-invalid=true aria-describedby=problem' : ''}>
${retry ? '<p role=alert id=problem>' + w.warning + '</p>' : ''}<button>${w.button}</button></form><p class=foot>${w.foot}</p></main></html>`);
}

function reject(req: IncomingMessage, res: ServerResponse, status: number): void {
  req.resume();
  res.writeHead(status, { 'Cache-Control': 'no-store', 'Content-Type': 'text/plain; charset=utf-8' }).end(status === 401 ? 'Sign in to Open Artifacts.' : 'Request refused.');
}

interface Session {
  expires: number;
  sockets: Set<Duplex>;
  timer: NodeJS.Timeout;
}

/** One enabled configuration. All sockets, including WebSockets and streams, close on disable. */
class Listener {
  readonly options: OwnerOptions;
  readonly app: URL;
  private readonly handler: Handler;
  private readonly tls: { cert: Buffer; key: Buffer };
  private readonly servers = new Map<string, Promise<URL>>();
  private readonly sockets = new Set<Duplex>();
  private readonly listening = new Map<number, Server>();
  private readonly assigned = new Map<number, string>();
  private readonly frames = new Set<string>();
  private readonly sessions = new Map<string, Session>();
  /** The code as {@link codeKey} reads it, until when it works, and the wrong tries so far. */
  private code: { key: string; until: number; tries: number } | null = null;
  private closed = false;

  constructor(input: Partial<OwnerOptions>, handler: Handler) {
    const o = this.options = optionsOf(input);
    this.handler = handler;
    this.app = address(o.name, o.port);
    const read = (flag: string, path: string): Buffer => {
      try {
        return readFileSync(path);
      } catch (error) {
        throw invalid(`Cannot read ${flag} ${path} (${(error as NodeJS.ErrnoException).code ?? (error as Error).message}).`);
      }
    };
    this.tls = { cert: read('--cert', o.cert), key: read('--key', o.key) };
    let leaf: X509Certificate;
    try {
      leaf = new X509Certificate(this.tls.cert);
      createSecureContext(this.tls);
    } catch {
      throw invalid('Give --cert a PEM certificate (chain) and --key the private key that belongs to it.');
    }
    if (!(isIP(o.name) ? leaf.checkIP(o.name) : leaf.checkHost(o.name)) ||
        leaf.validFromDate.getTime() > Date.now() || leaf.validToDate.getTime() <= Date.now()) {
      throw invalid(`The HTTPS certificate must be valid now for ${o.name}.`);
    }
    const map = files.ownerPorts();
    if (existsSync(map)) {
      const saved: unknown = JSON.parse(readFileSync(map, 'utf8'));
      if (!saved || typeof saved !== 'object' || Array.isArray(saved)) throw invalid('Invalid owner port assignments.');
      for (const [port, host] of Object.entries(saved)) {
        if (!/^[1-9]\d{0,4}$/.test(port) || Number(port) > 65535 || typeof host !== 'string' || host.includes(':') ||
            (host !== 'app' && !typeHostOf(host) && !artifactHostOf(host))) throw invalid('Invalid owner port assignment.');
        this.assigned.set(Number(port), host);
      }
    }
    if (this.assigned.has(o.port) && this.assigned.get(o.port) !== 'app') throw invalid('This port was assigned to an editor. Choose a different library port.');
  }

  async start(): Promise<void> {
    await this.listen(this.options.port, 'app');
  }

  private reserve(port: number, host: string): void {
    if (this.assigned.get(port) === host) return;
    writeJson(files.ownerPorts(), { ...Object.fromEntries(this.assigned), [port]: host }, 0o600);
    this.assigned.set(port, host);
  }

  status(): OwnerStatus {
    return { enabled: true, origin: this.app.origin, host: this.options.host, lastPort: this.options.lastPort, listening: [...this.listening.keys()] };
  }

  issue(): OwnerStatus {
    const code = signInCode();
    this.code = { key: codeKey(code), until: Date.now() + CODE_MS, tries: 0 };
    return { ...this.status(), loginCode: code };
  }

  close(): void {
    this.closed = true;
    this.code = null;
    for (const server of this.listening.values()) if (server.listening) server.close();
    for (const socket of this.sockets) socket.destroy();
    for (const session of this.sessions.values()) clearTimeout(session.timer);
    this.sessions.clear();
  }

  /** Allocate only on an authenticated open. No editor listener ever serves library requests. */
  pageOrigin(host: string, frame: boolean): Promise<URL> {
    if (this.closed || (!typeHostOf(host) && !artifactHostOf(host))) throw invalid('Unknown editor address.');
    const label = host.split(':')[0]!;
    if (frame) this.frames.add(label);
    const opening = this.servers.get(label);
    if (opening) return opening;
    const pending = this.allocate(label).catch((error) => {
      this.servers.delete(label);
      throw error;
    });
    this.servers.set(label, pending);
    return pending;
  }

  /** Try the saved origin first. Never reassign an old origin to a different editor. */
  private *candidates(label: string): Iterable<number> {
    const { port, lastPort } = this.options;
    for (const [candidate, previous] of this.assigned) {
      if (previous === label && candidate > port && candidate <= lastPort) yield candidate;
    }
    for (let next = port + 1; next <= lastPort; next++) {
      if (!this.assigned.has(next)) yield next;
    }
  }

  private async allocate(label: string): Promise<URL> {
    for (const port of this.candidates(label)) {
      if (this.closed) throw invalid('Remote access was disabled.');
      if (this.listening.has(port)) continue;
      try {
        return await this.listen(port, label);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw error;
      }
    }
    throw invalid('No editor ports left. Choose a higher --last-port when enabling access.');
  }

  private async listen(port: number, label: string): Promise<URL> {
    const url = address(this.options.name, port);
    const server = createServer(this.tls, (req, res) => {
      void this.handle(req, res, url, label).catch(() => {
        if (res.headersSent) res.destroy();
        else reject(req, res, 500);
      });
    });
    server.on('connection', (socket) => {
      this.sockets.add(socket);
      socket.once('close', () => this.sockets.delete(socket));
    });
    server.on('upgrade', (req, socket, head) => {
      if (label === 'app' || !this.valid(req, url) || !this.authorized(req) || !this.editorHeaders(req, url, label)) {
        socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
        return;
      }
      void this.handler.upgrade(req, socket, head).catch(() => socket.destroy());
    });
    this.listening.set(port, server);
    await new Promise<void>((resolve, rejectListen) => {
      server.once('error', rejectListen);
      server.listen(port, this.options.host, () => {
        server.off('error', rejectListen);
        server.on('error', (error) => this.handler.log(`owner access: ${error.message}`));
        resolve();
      });
    }).then(() => {
      if (this.closed) throw invalid('Remote access was disabled.');
      this.reserve(port, label);
    }).catch((error) => {
      this.listening.delete(port);
      if (server.listening) server.close();
      throw error;
    });
    return url;
  }

  private valid(req: IncomingMessage, url: URL): boolean {
    return !this.closed && req.headers.host === url.host && !req.headers['service-worker'] &&
      /^\/(?!\/)/.test(req.url ?? '') && !req.url!.includes('\\');
  }

  private ticket(req: IncomingMessage): string {
    const cookie = req.headers.cookie?.split(/;\s*/).find((part) => part.startsWith(COOKIE + '='));
    return cookie?.slice(COOKIE.length + 1) ?? '';
  }

  private endSession(ticket: string, keep?: Duplex): void {
    const session = this.sessions.get(ticket);
    if (!session) return;
    this.sessions.delete(ticket);
    clearTimeout(session.timer);
    for (const socket of session.sockets) if (socket !== keep) socket.destroy();
  }

  private authorized(req: IncomingMessage): boolean {
    const session = this.sessions.get(this.ticket(req));
    if (!session || session.expires <= Date.now()) return false;
    const socket = req.socket;
    if (!session.sockets.has(socket)) {
      session.sockets.add(socket);
      socket.once('close', () => session.sockets.delete(socket));
    }
    return true;
  }

  private async login(req: IncomingMessage, res: ServerResponse, path: string, chinese: boolean): Promise<void> {
    if (req.headers.origin !== this.app.origin) return reject(req, res, 403);
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req) {
      if ((size += chunk.length) > 512) return reject(req, res, 413);
      chunks.push(chunk);
    }
    const typed = Buffer.from(codeKey(new URLSearchParams(Buffer.concat(chunks).toString()).get('code') ?? ''));
    const code = this.code;
    const live = !!code && code.until > Date.now();
    if (!code || !live || typed.length !== code.key.length || !timingSafeEqual(typed, Buffer.from(code.key))) {
      if (code && live && ++code.tries >= CODE_TRIES) {
        this.code = null;
        this.handler.log(`audit: an owner sign-in code was cancelled after ${CODE_TRIES} wrong tries`);
      }
      return loginPage(res, chinese, true);
    }
    this.code = null;
    const ticket = secret();
    const sockets = new Set<Duplex>();
    const timer = setTimeout(() => this.endSession(ticket), SESSION_MS);
    timer.unref();
    this.sessions.set(ticket, { sockets, timer, expires: Date.now() + SESSION_MS });
    this.handler.log('audit: a browser signed in to the owner library over HTTPS');
    res.writeHead(303, {
      Location: path,
      'Set-Cookie': `${COOKIE}=${ticket}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${SESSION_MS / 1000}`,
    }).end();
  }

  /** The browser cannot pass the login cookie or a daemon credential to an editor. */
  private editorHeaders(req: IncomingMessage, url: URL, label: string): boolean {
    const origin = req.headers.origin;
    if (origin !== undefined && origin !== url.origin && origin !== this.app.origin) return false;
    if (!origin && (req.headers.upgrade || req.headers['sec-fetch-site'] === 'cross-site' ||
        (req.method !== 'GET' && req.method !== 'HEAD'))) return false;
    delete req.headers.cookie;
    delete req.headers.authorization;
    // Port zero is reserved for the daemon's HTTPS proxy. The frame server learns the actual pair on open.
    req.headers.host = label + ':0';
    if (origin === url.origin && !artifactHostOf(label) && !this.frames.has(label)) req.headers.origin = 'http://' + req.headers.host;
    return true;
  }

  private async handle(req: IncomingMessage, res: ServerResponse, url: URL, label: string): Promise<void> {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Origin-Agent-Cluster', '?1');
    res.setHeader('Permissions-Policy', 'document-domain=()');
    if (!this.valid(req, url)) return reject(req, res, 421);
    if (label !== 'app') {
      // The Shell fetches editor capabilities with credentials. A CORS preflight itself carries no cookies.
      if (req.method === 'OPTIONS' && req.headers.origin === this.app.origin) {
        req.resume();
        res.writeHead(204, {
          'Access-Control-Allow-Origin': this.app.origin, 'Access-Control-Allow-Credentials': 'true',
          'Access-Control-Allow-Headers': 'content-type', 'Access-Control-Allow-Methods': 'GET, POST, HEAD',
        }).end();
        return;
      }
      if (!this.authorized(req)) return reject(req, res, 401);
      if (!this.editorHeaders(req, url, label)) return reject(req, res, 403);
      if (req.headers.origin === this.app.origin) res.setHeader('Access-Control-Allow-Credentials', 'true');
      return this.handler.page(req, res);
    }
    const path = new URL(req.url!, url).pathname;
    if (!ownerPath(path)) return reject(req, res, 404);
    if (path === '/favicon.ico') {
      req.resume();
      res.writeHead(204).end();
      return;
    }
    res.setHeader('Referrer-Policy', 'same-origin');
    res.setHeader('X-Frame-Options', 'DENY');
    const origin = req.headers.origin;
    if (origin !== undefined && origin !== this.app.origin) return reject(req, res, 403);
    const site = req.headers['sec-fetch-site'];
    if (site && site !== 'none' && site !== 'same-origin') return reject(req, res, 403);
    if (path === OWNER_SIGN_OUT_PATH) {
      if (req.method !== 'POST' || origin !== this.app.origin) return reject(req, res, 403);
      req.resume();
      this.endSession(this.ticket(req), req.socket);
      res.writeHead(303, {
        Location: '/', Connection: 'close',
        'Set-Cookie': `${COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0`,
      }).end();
      return;
    }
    const page = path === '/' || path === '/index.html' || /^\/a\//.test(path);
    const chinese = /^zh/i.test(req.headers['accept-language'] ?? '');
    if (page && req.method === 'POST' && req.headers['content-type'] === 'application/x-www-form-urlencoded') {
      return this.login(req, res, path, chinese);
    }
    if (!this.authorized(req)) {
      if (!page || req.method !== 'GET') return reject(req, res, 401);
      req.resume();
      return loginPage(res, chinese);
    }
    delete req.headers.authorization;
    delete req.headers.cookie;
    return this.handler.request(req, res);
  }
}

/** Owner-only CLI controls. The public listener has no route to these, even after sign-in. */
export class OwnerAccess {
  private current?: Listener;
  private starting?: Listener;
  private readonly handler: Handler;
  private failure?: string;
  private changing = false;

  constructor(handler: Handler) {
    this.handler = handler;
  }

  get origin(): string | undefined {
    return this.current?.app.origin;
  }

  /** Why the saved listener could not start again (a certificate gone or expired, a port taken), while it is off. */
  get problem(): string | undefined {
    return this.current ? undefined : this.failure;
  }

  async restore(): Promise<void> {
    if (!existsSync(files.ownerAccess())) return;
    try {
      await this.enable(readJson(files.ownerAccess(), {}), false);
    } catch (error) {
      this.failure = (error as Error).message;
      this.handler.log(`owner access is off: ${this.failure}`);
    }
  }

  private async enable(options: Partial<OwnerOptions>, save: boolean): Promise<void> {
    const listener = this.starting = new Listener(options, this.handler);
    try {
      await listener.start();
      if (this.starting !== listener) throw invalid('Remote access was disabled.');
      if (save) writeJson(files.ownerAccess(), listener.options, 0o600);
      this.current = listener;
      this.failure = undefined;
      this.handler.log(`audit: owner access enabled at ${listener.app.origin}`);
    } catch (error) {
      listener.close();
      throw error;
    } finally {
      this.starting = undefined;
    }
  }

  async command(action: unknown, options: Partial<OwnerOptions> = {}): Promise<OwnerStatus> {
    if (this.changing) throw new OpenArtifactsError('conflict', 'An access change is in progress.');
    this.changing = true;
    try {
      if (action === 'status') return this.current?.status() ?? { enabled: false, ...(this.failure ? { problem: this.failure } : {}) };
      if (action === 'disable') {
        this.close();
        if (existsSync(files.ownerAccess())) unlinkSync(files.ownerAccess());
        this.failure = undefined;
        this.handler.log('audit: owner access disabled');
        return { enabled: false };
      }
      if (action === 'enable') {
        if (this.current) throw new OpenArtifactsError('conflict', 'Owner access is already enabled. Use access code for a new sign-in, or access disable before changing its address.');
        await this.enable(options, true);
      } else if (action !== 'code') throw invalid('Use access enable, status, code or disable.');
      if (!this.current) throw invalid('Owner access is off. Run open-artifacts access enable first.');
      return this.current.issue();
    } finally {
      this.changing = false;
    }
  }

  /** Move only the daemon's own editor and frame addresses. */
  async address(value: string, frame = false): Promise<string> {
    const listener = this.current;
    if (!listener) throw invalid('Owner access is off.');
    const local = new URL(value);
    if (local.protocol !== 'http:' || (!typeHostOf(local.host) && !artifactHostOf(local.host))) return value;
    const at = await listener.pageOrigin(local.host, frame);
    return at.origin + local.pathname + local.search + local.hash;
  }

  close(): void {
    this.starting?.close();
    this.starting = undefined;
    this.current?.close();
    this.current = undefined;
  }
}
