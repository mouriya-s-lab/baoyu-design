/**
 * Where Open Artifacts keeps its things. Every path can be moved with an
 * environment variable, so tests and dev checkouts never touch the real
 * home folder.
 */

import { closeSync, existsSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { isSharedHome, resolveHomeDetail, type HomeResolution } from '@openartifactsai/harness-kit/legacy';
import { EMBEDDING_HOST_DIRS, EMBEDDING_HOST_FILE, OpenArtifactsError } from '@openartifactsai/protocol';

/**
 * One word of a command line an agent types: as it is, or in double quotes when it has spaces or shell characters
 * (on Windows, where a path cannot hold `"` and `\` is the separator, only quoted).
 */
export function shellWord(word: string, platform: NodeJS.Platform = process.platform): string {
  if (!/[\s"'$`\\]/.test(word)) return word;
  return platform === 'win32' ? `"${word}"` : `"${word.replace(/(["$`\\])/g, '\\$1')}"`;
}

/** What {@link scriptRunner} goes by (tests pass their own). */
export interface RunnerFacts {
  execPath: string;
  /** This process is the single-file executable (`node:sea`). */
  sea: boolean;
  /** Electron runs it (its binary is not a Node.js without `ELECTRON_RUN_AS_NODE`). */
  electron: boolean;
}

/** The facts of this process. */
export const runnerFacts = (): RunnerFacts => ({
  execPath: process.execPath,
  // Asked lazily, so a Node.js without `node:sea` (none this runtime supports, but Electron's may lack it) still loads.
  sea: !!process.getBuiltinModule?.('node:sea')?.isSea(),
  electron: !!process.versions.electron,
});

/**
 * The program an agent runs this runtime's scripts with (`<it> <script> …`): `node` under a plain Node.js (or Electron),
 * else the program actually running, quoted when needed: the single-file executable has no `node` beside it, and runs a
 * script given as its first argument.
 */
export function scriptRunner(facts: RunnerFacts = runnerFacts()): string {
  if (!facts.sea && (facts.electron || /^node(\.exe)?$/i.test(facts.execPath.split(/[\\/]/).pop() ?? ''))) return 'node';
  return shellWord(facts.execPath);
}

/** Expands a leading `~` to the home folder. */
export function expandHome(path: string): string {
  if (path === '~') return homedir();
  if (path.startsWith('~/')) return join(homedir(), path.slice(2));
  return path;
}

/**
 * `~/.agents/open-artifacts`, or `$OPEN_ARTIFACTS_HOME`. A home from before 0.23 (`~/.agents/open-artifact`) is moved
 * there the first time, or used where it is when that cannot be done ({@link homeResolution}).
 */
export function openArtifactsHome(): string {
  return homeResolution().path;
}

/** How {@link openArtifactsHome} was found (found once per process): what the daemon's log and `doctor` say about it. */
export function homeResolution(): HomeResolution {
  return resolveHomeDetail();
}

/** A path with its links resolved as far as it exists (the rest as written). */
function realOrResolved(path: string): string {
  let at = resolve(path);
  const rest: string[] = [];
  for (;;) {
    try {
      return join(realpathSync(at), ...rest.reverse());
    } catch {
      const up = dirname(at);
      if (up === at) return resolve(path);
      rest.push(basename(at));
      at = up;
    }
  }
}

/**
 * Why `root` cannot be an artifact's folder, or null: the Open Artifacts home itself, a folder inside it (its records,
 * permissions, keys and logs: a page must never be served from there or write there), or a folder that holds it (a
 * page's files would include them). In the home of an app that carries Open Artifacts (`host.json`), the folders inside
 * its `workspace` can: that is where its artifacts go, and it holds nothing else.
 */
export function homeRootProblem(root: string, home: string = openArtifactsHome()): string | null {
  const r = realOrResolved(root);
  const h = realOrResolved(home);
  const within = (a: string, b: string): boolean => a === b || a.startsWith(b.endsWith(sep) ? b : b + sep);
  const workspace = join(h, EMBEDDING_HOST_DIRS.homeWorkspace);
  if (r !== workspace && within(r, workspace) && existsSync(join(h, EMBEDDING_HOST_FILE)) && !isSharedHome(h)) return null;
  if (within(r, h)) return `${root} is inside the Open Artifacts folder (${home}), which holds its settings and keys: choose a folder outside it.`;
  if (within(h, r)) return `${root} holds the Open Artifacts folder (${home}), which holds its settings and keys: choose a folder that does not.`;
  return null;
}

/** Well-known files and folders under {@link openArtifactsHome}. */
export const files = {
  ownerAccess: (): string => join(openArtifactsHome(), 'owner-access.json'),
  ownerPorts: (): string => join(openArtifactsHome(), 'owner-ports.json'),
  daemon: (): string => join(openArtifactsHome(), 'daemon.json'),
  lock: (): string => join(openArtifactsHome(), 'daemon.lock'),
  settings: (): string => join(openArtifactsHome(), 'settings.json'),
  artifacts: (): string => join(openArtifactsHome(), 'artifacts'),
  /** The library's folders, all in one file so a move or a delete that changes several lands at once (`folders.ts`). */
  folders: (): string => join(openArtifactsHome(), 'folders.json'),
  /** The person's own default design system (`design-defaults.ts`). */
  designSystems: (): string => join(openArtifactsHome(), 'design-systems.json'),
  inbox: (): string => join(openArtifactsHome(), 'inbox'),
  /** What MCP clients took through the Events extension, a log per session key (`mcp-event-log.ts`). */
  mcpEvents: (): string => join(openArtifactsHome(), 'mcp-events'),
  /** The request ledger: where what pages sent to the agent stands, a file per artifact (`requests.ts`). */
  requests: (): string => join(openArtifactsHome(), 'requests'),
  harnesses: (): string => join(openArtifactsHome(), 'harnesses'),
  sessions: (): string => join(openArtifactsHome(), 'sessions.json'),
  logs: (): string => join(openArtifactsHome(), 'logs'),
  /** The daemon's log (runtime installs and switches are written there too). */
  daemonLog: (): string => join(openArtifactsHome(), 'logs', 'daemon.log'),
  trash: (): string => join(openArtifactsHome(), 'trash'),
  thumbnails: (): string => join(openArtifactsHome(), 'thumbnails'),
  servers: (): string => join(openArtifactsHome(), 'servers'),
  /** Cloud remotes and their tokens (`remotes.json`, mode 0600). */
  remotes: (): string => join(openArtifactsHome(), 'remotes.json'),
  /** The share service's device tokens, by endpoint (mode 0600; `web-share.ts`). */
  shareAccounts: (): string => join(openArtifactsHome(), 'share-accounts.json'),
  /** First shares created at the share service and not committed yet: deleted at the next start (`web-share.ts`). */
  sharePending: (): string => join(openArtifactsHome(), 'share-pending.json'),
  /** Shares that ended without this computer stopping them (taken down, stopped elsewhere), by artifact (`web-share.ts`). */
  shareEnded: (): string => join(openArtifactsHome(), 'share-ended.json'),
  /** The services artifacts are sent to, with their keys (mode 0600; `send/config.ts`). */
  send: (): string => join(openArtifactsHome(), 'send.json'),
  /** The sign-ins of those that have one (mode 0600; `send/tokens.ts`). */
  sendTokens: (): string => join(openArtifactsHome(), 'send-tokens.json'),
  /** What was sent where, a file per artifact (`send/records.ts`): outside its folder, which is shared and packed. */
  sendRecords: (): string => join(openArtifactsHome(), 'send'),
  /** What each site offers, as last read from it (`sites.ts`): kept a day, so a restart or an offline start still knows. */
  siteOffers: (): string => join(openArtifactsHome(), 'site-offers.json'),
  /** Install-time cloud presets for machines that cannot set environment variables (`preset.json`, read at start). */
  preset: (): string => join(openArtifactsHome(), 'preset.json'),
  /** What the app that carries Open Artifacts in this home offers (`embedding-host.ts`). */
  host: (): string => join(openArtifactsHome(), EMBEDDING_HOST_FILE),
  /** Templates agents need and the person has not answered about yet (`install-requests.ts`). */
  installRequests: (): string => join(openArtifactsHome(), 'install-requests.json'),
  /** Which of the app's `preinstall` entries were installed once: one the person took away stays away. */
  preinstalled: (): string => join(openArtifactsHome(), 'preinstalled.json'),
  /** The installed types (`types install`): `$OPEN_ARTIFACTS_INSTALLED_TYPES`, else `<home>/types`. */
  installedTypes: (): string => resolve(expandHome(process.env.OPEN_ARTIFACTS_INSTALLED_TYPES || join(openArtifactsHome(), 'types'))),
  /** Where each installed type came from (`types.json`, {@link InstalledTypesIndex}). */
  typesIndex: (): string => join(openArtifactsHome(), 'types.json'),
  /** Packages read for an install the person has not confirmed yet (the home page's preview), by sha256. */
  typesStaging: (): string => join(openArtifactsHome(), 'types-staging'),
  /** What each marketplace was last read as, a folder per name: its entries, its state and its pictures (`marketplaces.ts`). */
  marketplaces: (): string => join(openArtifactsHome(), 'marketplaces'),
  /** Anonymous statistics (`statistics.ts`): when the person was told and the last day reported. */
  statisticsState: (): string => join(openArtifactsHome(), 'statistics', 'state.json'),
  /** What was counted and not sent yet, by UTC day; gone once statistics are off. */
  statisticsDays: (): string => join(openArtifactsHome(), 'statistics', 'days.json'),
  /** The last requests sent, word for word. */
  statisticsSent: (): string => join(openArtifactsHome(), 'statistics', 'sent.json'),
  /** The agent apps' plugins the `agents` command installed, as the marketplace folder they come from (`agent-apps/`). */
  agentPlugins: (): string => agentPluginsOf(openArtifactsHome()),
  /** What the `agents` command installed, and where (`installs.json`). */
  agentInstalls: (): string => agentInstallsOf(openArtifactsHome()),
};

/** `<home>/agent-plugins`: the plugins the `agents` command assembled, laid out as a marketplace folder. */
export function agentPluginsOf(home: string): string {
  return join(home, 'agent-plugins');
}

/** `<home>/agent-plugins/installs.json`: what the `agents` command installed (apps and skill folders), and when. */
export function agentInstallsOf(home: string): string {
  return join(agentPluginsOf(home), 'installs.json');
}

/** Creates a folder (and its parents) and returns it. */
export function ensureDir(dir: string, mode?: number): string {
  mkdirSync(dir, { recursive: true, ...(mode ? { mode } : {}) });
  return dir;
}

/** Writes a file through a temporary one, so a reader never sees half of it. */
export function writeFileAtomic(file: string, data: string | Uint8Array, mode?: number): void {
  ensureDir(dirname(file));
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  // Only clean up a file we created. A failed open can mean someone else owns that name.
  const fd = openSync(tmp, 'wx', mode);
  try {
    try {
      writeFileSync(fd, data);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, file);
  } catch (error) {
    try { unlinkSync(tmp); } catch { /* Preserve the write or rename error. */ }
    throw error;
  }
}

/** Reads a JSON file, or returns `fallback` when it is missing or broken. */
export function readJson<T>(file: string, fallback: T): T {
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as T;
  } catch {
    return fallback;
  }
}

/** Writes a JSON file atomically, pretty-printed. */
export function writeJson(file: string, value: unknown, mode?: number): void {
  writeFileAtomic(file, `${JSON.stringify(value, null, 2)}\n`, mode);
}

/**
 * Whether two folder paths point to the same location (resolving symlinks when present, and case on Windows). On
 * Windows a path written with the `\\?\` prefix (as Codex writes the folders it registers) is the path without it:
 * Node's `realpathSync` keeps the prefix.
 */
export function samePath(a: string, b: string): boolean {
  const normalize = (dir: string): string => {
    let full = resolve(process.platform === 'win32' ? dir.replace(/^\\\\\?\\UNC\\/i, '\\\\').replace(/^\\\\\?\\(?=[A-Za-z]:)/, '') : dir);
    try {
      full = realpathSync(full);
    } catch {
      /* folder may not exist yet */
    }
    return process.platform === 'win32' ? full.toLowerCase() : full;
  };
  return normalize(a) === normalize(b);
}

/**
 * Whether `dir` is a folder nobody works in, though an app's process may start there: the root of a drive, the temp
 * folder, or Windows' own folder. Apps start MCP servers in one (the Gemini app in `/private/tmp`; Cursor started the
 * Claude Code plugin's in `/`), so it is no workspace. A folder inside one, such as a project under `/tmp`, still is.
 */
export function isNoProjectFolder(dir: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const full = resolve(dir);
  if (dirname(full) === full) return true;
  const windows = env.SystemRoot || env.windir;
  const folders = [tmpdir(), '/tmp', '/var/tmp', ...(windows ? [windows, join(windows, 'System32'), join(windows, 'SysWOW64')] : [])];
  return folders.some((folder) => samePath(folder, full));
}

/** Whether the file at `full` (it exists) is still under `root` once links are followed. */
export function realInside(root: string, full: string): boolean {
  try {
    const real = realpathSync(full);
    const realRoot = realpathSync(root);
    return real === realRoot || real.startsWith(realRoot + sep);
  } catch {
    return false;
  }
}

/** A path under `root` that does not leave it. Throws `bad_path` on `..` and absolute paths. */
export function inside(root: string, rel: unknown): string {
  if (typeof rel !== 'string' || !rel || rel.includes('\0')) throw new OpenArtifactsError('bad_path', `Not a usable path: ${JSON.stringify(rel)}`);
  const clean = rel.replace(/\\/g, '/').replace(/^\/+/, '');
  const full = resolve(root, clean);
  if (full !== root && !full.startsWith(root + sep)) throw new OpenArtifactsError('bad_path', `${rel} leaves the artifact folder.`);
  return full;
}
