/**
 * Computers for the tests of local copies: a home with its store, hub and copies ({@link Computer}), linked to a
 * {@link FakeHost}, that can be stopped at any step of a sync and started again over the same home.
 *
 * Several computers share this process, and the home is a variable of the process: only the one that did something last
 * is at home ({@link Computer.here}), so a test lets each finish before it turns to another one.
 */

import { tempDir } from './helpers.ts';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DEFAULT_SETTINGS, HISTORY_ACTIONS, OpenArtifactsError, STORE_ACTIONS, type ArtifactRecord, type OpenArtifactsSettings, type ReplicaStatus, type ReplicaSyncResult, type StoreApplyRequest, type StoreWrite, type WakeRequestItem, type WakeThread } from '@openartifactsai/protocol';
import { archiveEntries, writeZip } from '../../type-server/src/archive.ts';
import { runStoreAction } from '../../type-server/src/store-sync.ts';
import { Inbox } from '../src/inbox.ts';
import { LinkHub } from '../src/link.ts';
import { ReplicaService, type ReplicaOptions, type ReplicaTimes } from '../src/replica/service.ts';
import { ReplicaStore } from '../src/replica/store.ts';
import type { FileTree, MergeFiles } from '../src/replica/types.ts';
import { wholeFiles } from './whole-files.ts';
import { ArtifactStore, sessionKeyOf } from '../src/store.ts';
import type { TypeInfo } from '../src/types.ts';
import type { FakeHost } from './fake-host.ts';

/** A site a computer signs in to: a {@link FakeHost}, or the real one with the tokens it gave. */
export type Site = Pick<FakeHost, 'url' | 'connect'>;

/** Nothing happens by itself: a test asks for what it looks at. */
export const STILL: Partial<ReplicaTimes> = {
  quiet: 3_600_000, turn: 3_600_000, closed: 3_600_000, start: 3_600_000, opened: 0, share: 0, retry: [3_600_000], liveIdle: 3_600_000, tick: 3_600_000, eventsIdle: 120, rescan: 0,
};

export interface ComputerOptions extends Partial<Pick<ReplicaOptions, 'merge' | 'pull'>> {
  times?: Partial<ReplicaTimes>;
  /** File events of the system: slow to end on some computers, so only where a test is about them. */
  watch?: boolean;
  sharing?: OpenArtifactsSettings['sharing'];
  /** Types that are here besides {@link TYPES}, or instead of one of them. */
  types?: Record<string, Partial<TypeInfo>>;
}

/**
 * {@link wholeFiles}, but a `.lines` file is joined by its lines: what either side added is in it, what either side took
 * out is not. For what a merge that joins inside files must keep to.
 */
export const joinLines: MergeFiles = (input) => {
  const { base, local, site } = input;
  const out = wholeFiles({ ...input, base: plain(base), local: plain(local), site: plain(site) });
  for (const path of [...new Set([...base.keys(), ...local.keys(), ...site.keys()])].filter((one) => one.endsWith('.lines')).sort()) {
    const [b, l, s] = [base, local, site].map((side) => Buffer.from(side.get(path) ?? '').toString('utf8').split('\n').filter(Boolean)) as [string[], string[], string[]];
    const lines = [...l.filter((line) => s.includes(line) || !b.includes(line)), ...s.filter((line) => !l.includes(line) && !b.includes(line))];
    const text = lines.map((line) => `${line}\n`).join('');
    out.files.set(path, Buffer.from(text));
    if (text !== l.map((line) => `${line}\n`).join('') && text !== s.map((line) => `${line}\n`).join('')) out.merged.push(path);
  }
  return out;
};
const plain = (tree: FileTree): FileTree => new Map([...tree].filter(([path]) => !path.endsWith('.lines')));

const page = { id: 'page', scope: 'builtin', runtime: 'frame', titleFrom: 'index.html', store: null } as unknown as TypeInfo;
const TYPES: Record<string, TypeInfo> = {
  page,
  slides: { id: 'slides', scope: 'builtin', titleFrom: 'project/deck.json#/title', store: 'files' } as unknown as TypeInfo,
  docs: { id: 'docs', scope: 'builtin', titleFrom: 'doc/doc.json#/name', store: 'doc' } as unknown as TypeInfo,
  sheets: { id: 'sheets', scope: 'builtin', titleFrom: 'sheet/sheet.json#/title', store: 'workbook' } as unknown as TypeInfo,
  written: { id: 'written', scope: 'installed', titleFrom: null, store: 'doc' } as unknown as TypeInfo,
};

let computers = 0;

export class Computer {
  readonly name = `computer-${++computers}`;
  readonly home = tempDir('oa-replica-home-');
  readonly host: Site;
  readonly owner = { harness: 'dsh', session: `session-${this.name}`, workspace: tempDir('oa-replica-ws-') };
  readonly options: ComputerOptions;
  readonly logs: string[] = [];
  readonly wakes: Array<{ id: string; threads: WakeThread[]; requests: WakeRequestItem[] }> = [];
  /** The versions its type server was asked to record, with the text of the files as they were then. */
  readonly versions: Array<{ id: string; author: string; files: Record<string, string | null> }> = [];
  /** The type server dies as it puts files in the folder the next time: these of them are there already. */
  applyDiesIn: ((files: readonly StoreWrite[]) => readonly StoreWrite[]) | null = null;
  /** The store actions its type servers were asked for: `merge`, `apply`. */
  readonly storeCalls: string[] = [];
  settings: OpenArtifactsSettings;
  store!: ArtifactStore;
  inbox!: Inbox;
  hub!: LinkHub;
  copies!: ReplicaService;
  /** The steps syncs went through, and the one the daemon stops at: `stopAt` counts them down. */
  steps: string[] = [];
  stopAt: number | null = null;
  stopped: Promise<string> = Promise.resolve('');
  /** Runs at a step of a sync, by its name. */
  onStep: ((name: string) => void | Promise<void>) | null = null;
  private told: (step: string) => void = () => undefined;

  constructor(host: Site, options: ComputerOptions = {}) {
    this.host = host;
    this.options = options;
    this.settings = { ...DEFAULT_SETTINGS, ...(options.sharing ? { sharing: options.sharing } : {}) };
    this.start();
    const tokens = host.connect(this.name);
    this.hub.remotes.set('dev', {
      host: host.url, user: tokens.user, accessToken: tokens.access_token, refreshToken: tokens.refresh_token,
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(), lastEventId: null, addedAt: new Date().toISOString(),
    });
  }

  /** This computer's home is the process's from here on. */
  here(): this {
    process.env.OPEN_ARTIFACTS_HOME = this.home;
    return this;
  }

  /** Starts a daemon over the home, as it is. */
  start(): this {
    this.here();
    this.store = new ArtifactStore();
    this.inbox = new Inbox();
    this.steps = [];
    this.stopAt = null;
    this.hub = new LinkHub({
      store: this.store,
      inbox: this.inbox,
      settings: () => this.settings,
      wake: async (id, item) => {
        this.wakes.push({ id, threads: 'thread' in item ? [item.thread] : [], requests: 'request' in item ? [item.request] : [] });
        return { via: 'inbox' };
      },
      archive: async (record) => {
        const chunks: Buffer[] = [];
        await writeZip(await archiveEntries(record.root), async (chunk) => void chunks.push(Buffer.from(chunk)));
        return Buffer.concat(chunks);
      },
      needsPages: (record) => record.type === 'page',
      agentOf: async () => ({ name: 'Agent', wakesIdle: true }),
      browse: null,
      log: (line) => void this.logs.push(line),
      version: '0.0.0-test',
    });
    this.copies = new ReplicaService({
      hub: this.hub,
      store: this.store,
      inbox: this.inbox,
      settings: () => this.settings,
      merge: this.options.merge ?? wholeFiles,
      typeOf: (record) => (this.options.types?.[record.type] as TypeInfo | undefined) ?? TYPES[record.type] ?? null,
      history: async (record, action, args) => {
        if (record.type === 'page') throw new OpenArtifactsError('unknown_action', `No action ${action}.`);
        if (action !== HISTORY_ACTIONS.record) return;
        const { paths, author } = args as { paths: string[]; author: { name: string } };
        this.versions.push({ id: record.id, author: author.name, files: Object.fromEntries(paths.map((path) => [path, this.read(record.id, path)])) });
      },
      stores: {
        merge: (record, request) => this.storeAction(record, STORE_ACTIONS.merge, request),
        apply: (record, request) => this.storeAction(record, STORE_ACTIONS.apply, request),
      },
      ...(this.options.pull ? { pull: this.options.pull } : {}),
      log: (line) => void this.logs.push(line),
      kept: new ReplicaStore(join(this.home, 'replicas')),
      watch: this.options.watch === true,
      times: { ...STILL, ...this.options.times },
      step: (name) => this.step(name),
    });
    return this;
  }

  /** As the type server of the artifact does, over the same JSON. */
  private async storeAction<T>(record: ArtifactRecord, action: string, request: unknown): Promise<T> {
    this.storeCalls.push(action.split('.').at(-1)!);
    if (action === STORE_ACTIONS.apply && this.applyDiesIn) {
      const inPlace = this.applyDiesIn((request as StoreApplyRequest).files);
      this.applyDiesIn = null;
      for (const { path, content } of inPlace) this.write(record.id, path, content === null ? null : Buffer.from(content, 'base64'));
      throw new OpenArtifactsError('server_failed', `${record.type}: its server did not answer.`);
    }
    const store = record.type === 'sheets' ? 'workbook' : 'doc';
    try {
      return JSON.parse(JSON.stringify(await runStoreAction(action, { store, root: record.root }, JSON.parse(JSON.stringify(request))))) as T;
    } catch (error) {
      const { code, message, status } = error as { code?: string; message: string; status?: number };
      throw new OpenArtifactsError((code ?? 'server_failed') as 'server_failed', message, { status: status ?? 500 });
    }
  }

  private step(name: string): void | Promise<void> {
    this.steps.push(name);
    if (this.stopAt !== null && this.stopAt-- === 0) {
      this.stopAt = null;
      this.told(name);
      // Killed here: what comes after this step never runs.
      return new Promise<void>(() => undefined);
    }
    return this.onStep?.(name);
  }

  /** Stops the daemon after `steps` more steps of a sync; resolves with the step it stopped at. */
  stopAfter(steps: number): Promise<string> {
    this.stopAt = steps;
    return (this.stopped = new Promise((done) => (this.told = done)));
  }

  /** The daemon is gone, without a word; the home stays. */
  close(): this {
    this.here();
    this.copies.close();
    this.hub.close();
    return this;
  }

  restart(): this {
    this.close();
    this.start();
    this.hub.start();
    return this;
  }

  // ---- artifacts -----------------------------------------------------------------------------------------------------

  /** A new artifact with these files, not published. */
  create(title: string, files: Record<string, string | null>, type = 'card'): ArtifactRecord {
    this.here();
    const root = join(tempDir('oa-replica-'), 'work');
    mkdirSync(root, { recursive: true });
    const record = this.store.create({ type, title, root, owner: this.owner });
    for (const [path, text] of Object.entries(files)) this.write(record.id, path, text);
    return record;
  }

  /** A new artifact, published. */
  async publish(title: string, files: Record<string, string | null>, type = 'card'): Promise<string> {
    const record = this.create(title, files, type);
    await this.hub.publish(record, 'dev');
    return record.id;
  }

  record(id: string): ArtifactRecord {
    this.here();
    return this.store.require(id);
  }

  write(id: string, path: string, text: string | Buffer | null): void {
    const file = join(this.record(id).root, ...path.split('/'));
    if (text === null) return rmSync(file, { force: true });
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text);
  }

  read(id: string, path: string): string | null {
    const file = join(this.record(id).root, ...path.split('/'));
    return existsSync(file) ? readFileSync(file, 'utf8') : null;
  }

  sync(id: string, options: Parameters<ReplicaService['sync']>[1] = {}): Promise<ReplicaSyncResult> {
    this.here();
    return this.copies.sync(id, options);
  }

  status(id: string): ReplicaStatus {
    this.here();
    return this.copies.status(id)!;
  }

  /** What waits for the artifact's session. */
  messages(): string[] {
    this.here();
    return this.inbox.peek(sessionKeyOf(this.owner)!).map((item) => item.text ?? '');
  }

  /** The artifact's folder of kept contents. */
  kept(id: string): string {
    return join(this.home, 'replicas', id);
  }
}

/**
 * Runs `prepare`, a sync that `on` is stopped in at each of its steps in turn, `meanwhile`, a restart and a sync, then
 * `check`, until a sync gets through; resolves with the steps.
 */
export async function stopAtEveryStep(on: Computer, o: { prepare: () => Promise<string>; answers?: Parameters<Computer['sync']>[1]; meanwhile?: (id: string) => void | Promise<void>; check: (id: string, stoppedAt: string) => Promise<void> | void }): Promise<string[]> {
  const steps: string[] = [];
  for (let n = 0; ; n++) {
    assert.ok(n < 100, 'a sync with no end');
    const id = await o.prepare();
    const stopped = on.stopAfter(n);
    const ended = await Promise.race([stopped, on.sync(id, o.answers).then(() => null)]);
    on.stopAt = null;
    if (ended !== null) {
      steps.push(ended);
      await o.meanwhile?.(id);
      on.restart();
      await on.sync(id);
    }
    try {
      await o.check(id, ended ?? 'the end');
    } catch (error) {
      throw new Error(`stopped at "${ended}" (step ${n}): ${(error as Error).message}\n${on.logs.slice(-12).join('\n')}`, { cause: error });
    }
    if (ended === null) return steps;
  }
}
