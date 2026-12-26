/**
 * The send service: takes an artifact as its type exports it (`export` action) to a service the daemon knows
 * (`providers/`) or a program of the person's (command.ts). It keeps the targets (`send.json`), their sign-ins
 * (`send-tokens.json`) and what was sent where (`send/<artifact>.json`); it holds the keys, runs the sends and tells
 * the pages how far they are.
 *
 * One send runs at a time per artifact and target. What is wrong with the request itself is thrown at once; everything
 * after that is in the run. Nothing said, logged or answered carries a secret or a token (scrub.ts).
 */

import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  OpenArtifactsError,
  SEND_ERROR_CODES,
  SEND_LIBRARY_ROUTES,
  SEND_PROVIDERS,
  sendFieldsProblem,
  sendLength,
  sendProviderOf,
  startFileName,
  type SendCommandDescription,
  type SendDocFacts,
  type SendError,
  type SendErrorCode,
  type SendFactsResponse,
  type SendFormat,
  type SendLibraryEvent,
  type SendListResponse,
  type SendNote,
  type SendProviderInfo,
  type SendRecord,
  type SendRequest,
  type SendResult,
  type SendRun,
  type SendSetRequest,
  type SendSignInResponse,
  type SendStep,
  type SendTargetConfig,
  type SendTargetRequest,
  type SendTargetView,
  type SendTestRequest,
  type SendTestResult,
  type TypeApiTask,
} from '@openartifactsai/protocol';
import { applySendSet, readSend, sendBindingOf, sendPlaceOf, sendSecretsOf, sendSettingsOf, sendTargetFrom, sendTargetName, sendTargetOf, sendTargetView, withKeptSecrets, writeSendTarget } from './config.ts';
import { oursOnly, placeName } from '../person-step.ts';
import { describeSendProgram, programInfo, SEND_LIMIT_MS, sendProgram, webAddress, type ProgramSendContext } from './command.ts';
import { exportedArticle, exportedFile, fieldPicture, FORMAT_FILES, pictureTypeOf, sendNotesOf, sendNoteText, SendUploads } from './files.ts';
import { SendFailure, type SendJob, type SendProvider } from './provider.ts';
import { SendRecords } from './records.ts';
import { SendScrubber } from './scrub.ts';
import { SendSignIns, type SignInPage } from './signin.ts';
import { SendTokenStore, signInNeeded } from './tokens.ts';

/** What the send service asks of an artifact and its type (tools.ts gives it; a test's fake too). */
export interface SendSource {
  title: string;
  /** What the type's `export` action writes. */
  formats: readonly SendFormat[];
  /** The action answers `{facts: true}`. */
  facts: boolean;
  /** Runs it. `warnings`: what the person should know besides, in words (a published doc that is behind its site). */
  export(args: Record<string, unknown>): Promise<{ answer: Record<string, unknown>; warnings: string[] }>;
  /** The file of one of the artifact's uploads (`blob/<id>`). */
  picture(ref: string): Promise<string>;
  /** Where its export may write when that is not anywhere (an artifact confined to a workspace): a folder of its own. */
  folder?: string;
}

/** A send that ended well, as an agent is told of it. */
export interface SendAnswer {
  to: string;
  label: string;
  state: SendResult['state'];
  url?: string;
  /** What did not go along, in words. */
  notes?: string[];
}

/** Who asks for a send. */
export interface SendCaller {
  /** Resolves a picture given by its path; without it (a page) only uploads are taken. Throws outside what it may read. */
  file?(path: string): string;
  /**
   * The fields it leaves out of an update are those of the send it replaces (a command line, an agent). A form shows
   * the last ones itself, so what it leaves out is empty.
   */
  keepsFields?: boolean;
}

export interface SendServiceOptions {
  providers: readonly SendProvider[];
  /** The artifact and its type's export; throws `not_found` or `unsupported`. */
  source(artifact: string): Promise<SendSource>;
  /** Whether an artifact is in the library or its trash. */
  known(artifact: string): boolean;
  /** The port the callback address names. */
  port(): number;
  emit(event: SendLibraryEvent): void;
  log(line: string): void;
  /** The end of an agent's send that answered `{task, pending: true}`. */
  taskEnded?(typeId: string, body: TypeApiTask): void;
  env?: NodeJS.ProcessEnv;
  /** Only tests change what follows. */
  tmpRoot?: string;
  files?: { targets?: string; tokens?: string; records?: string };
  limits?: Partial<typeof LIMITS>;
}

const LIMITS = {
  /** One send, all of it. */
  sendMs: SEND_LIMIT_MS,
  /** How long a provider may still take to say how it ended, once the send is over. */
  graceMs: 5_000,
  /** How long an agent's call waits before it becomes a task. */
  answerWaitMs: 20_000,
  /** How often a page hears of progress. */
  progressMs: 250,
  /** How long a list waits for the programs to say what they take, and how long what they said counts. */
  describeWaitMs: 3_000,
  describedMs: 60_000,
  /** The same for a program that failed to say it: someone may be mending it. */
  undescribedMs: 5_000,
  testMs: 30_000,
  signInMs: 10 * 60_000,
  uploadMs: 3_600_000,
};
/** How many ended sends are remembered. */
const RUNS = 200;
const DIGEST_FIELD = 'digest';
const TOKEN_MS = 30_000;

interface Live {
  run: SendRun;
  controller: AbortController;
  stopped?: 'cancelled' | 'timeout';
  /** Resolves once the run has ended. */
  ended: Promise<void>;
  /** Its temporary folder, while there is one. */
  dir?: string;
  /** The folder around it, when it was made for it. */
  around?: string;
}

interface Described {
  of: string;
  at: number;
  description?: SendCommandDescription;
  problem?: string;
  asking?: Promise<void>;
}

/** What is known of a target when it is looked at or sent to. */
interface Looked {
  config: SendTargetConfig;
  provider: SendProvider | null;
  view: SendTargetView;
  secrets: Record<string, string>;
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const invalid = (message: string, field?: string): SendFailure => new SendFailure('invalid_request', message, field ? { data: { field } } : {});
const sendSettings = (): string => placeName('settings', 'Settings → Send targets on the home page');

export class SendService {
  readonly #o: SendServiceOptions;
  readonly #limits: typeof LIMITS;
  readonly #env: NodeJS.ProcessEnv;
  readonly #scrub = new SendScrubber();
  readonly #tokens: SendTokenStore;
  readonly #records: SendRecords;
  readonly #uploads: SendUploads;
  readonly #signIns: SendSignIns<{ binding: string; label: string }>;
  readonly #runs = new Map<string, Live>();
  /** The latest send, by artifact and target. */
  readonly #latest = new Map<string, string>();
  readonly #described = new Map<string, Described>();
  readonly #sweeper: ReturnType<typeof setInterval>;
  #closed = false;

  constructor(options: SendServiceOptions) {
    this.#o = options;
    this.#limits = { ...LIMITS, ...options.limits };
    this.#env = options.env ?? process.env;
    this.#tokens = new SendTokenStore({ ...(options.files?.tokens ? { file: options.files.tokens } : {}), secret: (token) => this.#scrub.learn(token) });
    this.#records = new SendRecords(options.files?.records);
    this.#uploads = new SendUploads({ ...(options.tmpRoot ? { tmpRoot: options.tmpRoot } : {}), keepMs: this.#limits.uploadMs });
    this.#signIns = new SendSignIns(this.#limits.signInMs);
    this.#sweeper = setInterval(() => this.#uploads.sweep(), 10 * 60_000);
    this.#sweeper.unref?.();
  }

  // ---- the targets --------------------------------------------------------------------------------------------------

  async list(): Promise<SendListResponse> {
    const config = readSend(this.#o.files?.targets);
    await this.#describeAll(config.targets);
    return {
      targets: Object.entries(config.targets).map(([name, target]) => this.#look(name, target).view),
      providers: SEND_PROVIDERS.filter((info) => this.#o.providers.some((provider) => provider.info.id === info.id)),
    };
  }

  /** Adds a target or changes one. */
  async set(request: Partial<SendSetRequest>): Promise<{ list: SendListResponse; said: string }> {
    const { name, target, before, said } = applySendSet(readSend(this.#o.files?.targets), request);
    this.#provider(name, target, null)?.checkSettings?.(sendSettingsOf(target));
    // First what the old entry's sign-in needs to be ended with, then the new entry.
    const signedOut = before && sendBindingOf(before) !== sendBindingOf(target) ? this.#dropSignIn(name, before) : undefined;
    writeSendTarget(name, target, this.#o.files?.targets);
    if (before && sendPlaceOf(before) !== sendPlaceOf(target)) this.#forgetTarget(name);
    this.#described.delete(name);
    this.#changed();
    return { list: await this.list(), said: `${said}${signedOut ? ' and dropped its sign-in' : ''}` };
  }

  /** Takes a target out with its keys, its sign-in and what is known of the sends to it. */
  async remove(request: Partial<SendTargetRequest>): Promise<{ list: SendListResponse; said: string }> {
    const { name, target } = this.#existing(request.name);
    for (const live of this.#runs.values()) if (live.run.to === name) this.#stop(live, 'cancelled');
    this.#dropSignIn(name, target);
    writeSendTarget(name, null, this.#o.files?.targets);
    this.#forgetTarget(name);
    this.#described.delete(name);
    this.#changed();
    return { list: await this.list(), said: `removed the send target ${name}` };
  }

  /** Whether a target works, saved or as a form has it now. */
  async test(request: Partial<SendTestRequest>): Promise<SendTestResult> {
    const saved = request.name === undefined ? undefined : sendTargetOf(readSend(this.#o.files?.targets), sendTargetName(request.name));
    if (request.target === undefined && !saved) this.#existing(request.name);
    const target = request.target === undefined ? saved! : withKeptSecrets(sendTargetFrom(request.target), saved);
    const name = request.name ?? 'target';
    // A sign-in belongs to the settings it was made with: a form that changed them has none.
    const signedIn = !!saved && sendBindingOf(saved) === sendBindingOf(target);
    const signal = AbortSignal.timeout(this.#limits.testMs);
    try {
      const { secrets, missing } = this.#secretsOf(target);
      if (missing) throw new SendFailure('bad_credentials', missing);
      const lacking = (sendProviderOf(target.provider)?.settings ?? []).find((setting) => setting.required && !setting.secret && !sendSettingsOf(target)[setting.name]);
      if (lacking) throw new SendFailure('missing_field', `${lacking.label} is needed.`, { data: { field: lacking.name } });
      const settings = sendSettingsOf(target);
      if (target.command) {
        const description = this.#scrub.value(await describeSendProgram(target, { settings, secrets, signal, log: (line) => this.#log(line) }, this.#programOptions()));
        if (saved && signedIn) {
          this.#described.set(name, { of: this.#printOf(target), at: Date.now(), description });
          this.#changed();
        }
        return { ok: true, description };
      }
      const provider = this.#provider(name, target, null);
      if (!provider) throw new SendFailure('unsupported', `This Open Artifacts cannot send to ${target.provider}.`);
      provider.checkSettings?.(settings);
      const label = provider.info.label;
      const ctx = this.#context(name, target, provider, { settings, secrets, signal, label });
      if (!signedIn) ctx.token = () => Promise.reject(new SendFailure('needs_sign_in', `${label} is not signed in with these settings.`, { fix: 'Save the target, then sign in.' }));
      await untilAborted(provider.test(ctx), signal);
      return { ok: true };
    } catch (error) {
      const failure = signal.aborted ? new SendFailure('timeout', `It did not answer within ${Math.round(this.#limits.testMs / 1000)} seconds.`) : this.#failure(error);
      this.#logFailure(request.name === undefined ? 'testing an unsaved send target' : `testing the send target ${name}`, failure);
      return { ok: false, error: this.#publicError(failure.toError()) };
    }
  }

  // ---- signing in ---------------------------------------------------------------------------------------------------

  /** Begins a sign-in: the address to open in a browser on this computer. */
  signIn(request: Partial<SendTargetRequest>): SendSignInResponse {
    const { name, target } = this.#existing(request.name);
    const provider = this.#provider(name, target, null);
    if (!provider?.signIn) throw new SendFailure('unsupported', `${name} has no sign-in.`);
    const { missing } = this.#secretsOf(target);
    if (missing) throw new SendFailure('bad_credentials', missing, { fix: `Fill it in first: ${sendSettings()}.` });
    const settings = sendSettingsOf(target);
    provider.checkSettings?.(settings);
    const redirectUri = this.#callback(provider);
    const { state, challenge } = this.#signIns.start(name, redirectUri, { binding: sendBindingOf(target), label: target.label ?? provider.info.label });
    const url = webAddress(provider.signIn.authorizeUrl({ settings, redirectUri, state, challenge }));
    if (!url) throw new SendFailure('upstream_error', `${provider.info.label} has no address to sign in at.`);
    return { url };
  }

  /** The browser is back from the service: which page to show it, and what happened, for the log. */
  async callback(query: URLSearchParams): Promise<{ page: SignInPage; said?: string }> {
    const pending = this.#signIns.take(query.get('state'));
    if (!pending) return { page: 'stale' };
    const { target: name, context, verifier, redirectUri } = pending;
    const target = sendTargetOf(readSend(this.#o.files?.targets), name);
    const provider = target && sendBindingOf(target) === context.binding ? this.#provider(name, target, null) : null;
    if (!target || !provider?.signIn) return { page: 'stale' };
    const code = query.get('code');
    if (!code || code.length > 8192) {
      const why = query.get('error') ?? 'no code';
      this.#log(`send: signing in to ${name} was refused (${why.replace(/[^\w.-]+/g, ' ').slice(0, 80)})`);
      return { page: why === 'access_denied' ? 'refused' : 'failed' };
    }
    this.#scrub.learn(code);
    this.#scrub.learn(verifier);
    try {
      const { secrets } = this.#secretsOf(target);
      const tokens = await provider.signIn.exchange({ settings: sendSettingsOf(target), secrets, redirectUri, code, verifier, signal: AbortSignal.timeout(TOKEN_MS) });
      // Changed or removed while the service was asked: these tokens belong to nothing here.
      const now = sendTargetOf(readSend(this.#o.files?.targets), name);
      if (this.#closed || !now || sendBindingOf(now) !== context.binding) return { page: 'stale' };
      this.#tokens.set(name, tokens);
      this.#changed();
      return { page: 'done', said: `signed in to the send target ${name}` };
    } catch (error) {
      this.#logFailure(`signing in to the send target ${name}`, this.#failure(error));
      return { page: 'failed' };
    }
  }

  async signOut(request: Partial<SendTargetRequest>): Promise<{ list: SendListResponse; said: string }> {
    const { name, target } = this.#existing(request.name);
    this.#dropSignIn(name, target);
    this.#changed();
    return { list: await this.list(), said: `signed out of the send target ${name}` };
  }

  /** Forgets a target's sign-in, and tells the service when it can be told. */
  #dropSignIn(name: string, target: SendTargetConfig): boolean {
    this.#signIns.cancel(name);
    const tokens = this.#tokens.drop(name);
    if (!tokens) return false;
    const signIn = this.#provider(name, target, null)?.signIn;
    if (signIn?.revoke) {
      const { secrets } = this.#secretsOf(target);
      signIn
        .revoke({ settings: sendSettingsOf(target), secrets, tokens, signal: AbortSignal.timeout(TOKEN_MS) })
        .catch((error: unknown) => this.#logFailure(`telling the service that ${name} signed out`, this.#failure(error)));
    }
    return true;
  }

  // ---- an artifact's form -------------------------------------------------------------------------------------------

  /** What a form for one artifact (and one of its parts) shows. */
  async facts(artifact: string, tab?: string): Promise<SendFactsResponse> {
    const source = await this.#source(artifact);
    const { facts, part } = await this.#factsOf(source, tab);
    const config = readSend(this.#o.files?.targets);
    await this.#describeAll(config.targets);
    const targets = Object.entries(config.targets).map(([name, target]) => this.#look(name, target).view).filter((view) => source.formats.includes(view.format));
    const last: SendFactsResponse['last'] = {};
    const runs: SendFactsResponse['runs'] = {};
    for (const { name } of targets) {
      const record = this.#records.get(artifact, name, part, facts.only);
      if (record) last[name] = { title: record.title, fields: record.fields, at: record.at, ...(record.remote.url ? { url: record.remote.url } : {}) };
      const run = this.#runs.get(this.#latest.get(`${artifact} ${name}`) ?? '');
      if (run) runs[name] = this.#public(run.run);
    }
    return { facts, targets, last, runs };
  }

  /** The facts of one part of an artifact, and which part that is: absent for the whole. */
  async #factsOf(source: SendSource, tab: string | undefined): Promise<{ facts: SendDocFacts; part?: string }> {
    const ask = async (part?: string): Promise<SendDocFacts> => {
      if (!source.facts) return { title: source.title, digest: '', tabs: [], pictures: [] };
      const { answer } = await source.export({ facts: true, ...(part ? { tab: part } : {}) });
      const said = isRecord(answer.facts) ? answer.facts : {};
      const list = (value: unknown): Record<string, unknown>[] => (Array.isArray(value) ? value.filter(isRecord) : []);
      return {
        title: typeof said.title === 'string' && said.title.trim() ? said.title : source.title,
        digest: typeof said.digest === 'string' ? said.digest : '',
        tabs: list(said.tabs).filter((t) => typeof t.id === 'string' && t.id).map((t) => ({ id: t.id as string, name: typeof t.name === 'string' ? t.name : (t.id as string) })),
        ...(typeof said.only === 'string' && said.only ? { only: said.only } : {}),
        pictures: list(said.pictures).filter((p) => typeof p.ref === 'string').map((p) => ({ ref: p.ref as string, alt: typeof p.alt === 'string' ? p.alt : '', w: Number(p.w) || 0, h: Number(p.h) || 0 })),
      };
    };
    const whole = await ask();
    if (tab === 'all' || (tab === undefined && !whole.tabs.length)) return { facts: whole };
    const found = tab === undefined ? whole.tabs[0] : (whole.tabs.find((t) => t.id === tab) ?? whole.tabs.find((t) => t.name === tab));
    if (!found) {
      throw new SendFailure('not_found', `There is no part ${JSON.stringify(tab!.slice(0, 200))} here.`, {
        ...(whole.tabs.length ? { fix: `Its parts: ${whole.tabs.slice(0, 30).map((t) => t.name).join(', ')}, or all.` } : {}),
        data: { field: 'tab' },
      });
    }
    const { only: _, ...facts } = await ask(found.id);
    return { facts: { ...facts, tabs: whole.tabs }, part: found.id };
  }

  /** A picture the form shows: an upload of the artifact, or one the form uploaded. */
  async picture(artifact: string, ref: string): Promise<{ bytes: Buffer; mime: string }> {
    const source = await this.#source(artifact);
    const path = await this.#pictureFile(source, ref, {});
    const mime = pictureTypeOf(path);
    if (!mime || statSync(path).size > 32 << 20) throw new SendFailure('unsupported', 'This picture cannot be shown.');
    return { bytes: readFileSync(path), mime };
  }

  upload(bytes: Uint8Array): { ref: string } {
    return { ref: this.#uploads.add(bytes) };
  }

  async #pictureFile(source: SendSource, ref: string, caller: SendCaller): Promise<string> {
    const blob = /^\/?_?blob\/([0-9a-f]{32})$/.exec(ref);
    if (blob) return source.picture(`blob/${blob[1]}`);
    if (/^upload\/[0-9a-f]{32}$/.test(ref)) {
      const path = this.#uploads.path(ref);
      if (path) return path;
      throw invalid('This picture was uploaded too long ago. Choose it again.');
    }
    if (caller.file) return caller.file(ref);
    throw invalid('A picture is an upload of the artifact (blob/<id>) or one the form uploaded.');
  }

  // ---- a send -------------------------------------------------------------------------------------------------------

  /** Begins a send. What is wrong with the request is thrown; what goes wrong later is in the run. */
  async start(value: unknown, caller: SendCaller = {}): Promise<SendRun> {
    return this.#public((await this.#begin(value, caller)).run);
  }

  /**
   * An agent's send: its end when that comes soon, else `{task, pending: true}`, whose end is delivered as a task of
   * the artifact's type.
   */
  async call(typeId: string, value: unknown, caller: SendCaller): Promise<{ error: SendError } | SendAnswer | { task: string; pending: true; note: string }> {
    const live = await this.#begin(value, caller);
    const answer = (): { error: SendError } | SendAnswer => {
      const { to, label, result, error } = this.#public(live.run);
      if (!result) return { error: error! };
      return { to, label, state: result.state, ...(result.url ? { url: result.url } : {}), ...(result.notes.length ? { notes: result.notes.map(sendNoteText) } : {}) };
    };
    if (await this.#waited(live, this.#limits.answerWaitMs)) return answer();
    const task = `send-${randomBytes(6).toString('hex')}`;
    void live.ended.then(() => {
      const end = answer();
      this.#o.taskEnded?.(typeId, { task, done: true, ...('error' in end ? end : { result: end }) });
    });
    return { task, pending: true, note: 'The send takes a while: its end comes as a message that starts with "[Artifact task finished]". Do not send again meanwhile.' };
  }

  run(id: unknown): SendRun {
    return this.#public(this.#live(id).run);
  }

  /** Ends a send; one that has ended stays as it is. */
  cancel(id: unknown): SendRun {
    const live = this.#live(id);
    if (live.run.state === 'running') this.#stop(live, 'cancelled');
    return this.#public(live.run);
  }

  /** Whether the person set up any place to send to. */
  hasTargets(): boolean {
    return Object.keys(readSend(this.#o.files?.targets).targets).length > 0;
  }

  /** Whether a send is running. */
  busy(): boolean {
    for (const live of this.#runs.values()) if (live.run.state === 'running') return true;
    return false;
  }

  /** The artifact is gone for good: so are the records of it. */
  forgetArtifact(artifact: string): void {
    this.#records.forget(artifact);
  }

  /** Takes out the records of artifacts that are nowhere any more. */
  prune(): void {
    this.#records.prune((artifact) => this.#o.known(artifact));
  }

  close(): void {
    this.#closed = true;
    clearInterval(this.#sweeper);
    for (const live of this.#runs.values()) {
      if (live.run.state === 'running') this.#stop(live, 'cancelled');
      this.#clean(live);
    }
    this.#uploads.close();
  }

  #live(id: unknown): Live {
    const live = typeof id === 'string' ? this.#runs.get(id) : undefined;
    if (!live) throw new SendFailure('not_found', 'There is no such send. Those from before Open Artifacts started again are not kept.');
    return live;
  }

  async #begin(value: unknown, caller: SendCaller): Promise<Live> {
    const request = requestOf(value);
    const { name, target } = this.#existing(request.to);
    const source = await this.#source(request.artifact);
    const key = `${request.artifact} ${name}`;
    const running = this.#runs.get(this.#latest.get(key) ?? '');
    if (running?.run.state === 'running') {
      throw new SendFailure('busy', `It is being sent to ${running.run.label} now.`, { fix: 'Wait for that send to end, or cancel it.' });
    }
    if (this.#closed) throw new SendFailure('cancelled', 'Open Artifacts is closing.');
    const controller = new AbortController();
    const live: Live = {
      run: { id: `snd_${randomBytes(9).toString('hex')}`, artifact: request.artifact, to: name, label: this.#look(name, target).view.label, state: 'running', step: 'convert', startedAt: new Date().toISOString() },
      controller,
      ended: Promise.resolve(),
    };
    this.#remember(key, live);
    this.#emitRun(live);
    const limit = setTimeout(() => this.#stop(live, 'timeout'), this.#limits.sendMs);
    live.ended = this.#perform(live, request, name, target, source, caller)
      .then(
        (result) => {
          live.run.state = 'done';
          live.run.result = result;
          this.#log(`send ${request.artifact} to ${name}: ${result.state}`);
        },
        (error: unknown) => {
          const failure = this.#ending(live, error);
          live.run.state = failure.code === 'cancelled' ? 'cancelled' : 'failed';
          live.run.error = failure.toError();
          this.#logFailure(`send ${request.artifact} to ${name}`, failure);
          // A sign-in that ended shows in the lists too.
          if (failure.code === 'needs_sign_in') this.#changed();
        },
      )
      .then(() => {
        clearTimeout(limit);
        live.run.endedAt = new Date().toISOString();
        this.#emitRun(live);
      });
    return live;
  }

  /** How a send that threw ended: as it says, or by the cancel or the time limit that made it throw. */
  #ending(live: Live, error: unknown): SendFailure {
    const failure = this.#failure(error);
    if (!live.stopped || failure.code === 'uncertain') return failure;
    if (live.stopped === 'cancelled') return new SendFailure('cancelled', 'The send was cancelled.');
    return new SendFailure('timeout', `The send took longer than ${Math.round(this.#limits.sendMs / 60_000) || 1} minutes; it was stopped.`, { fix: `Look at ${live.run.label} first: part of it may be there. Then try again.` });
  }

  async #perform(live: Live, request: SendRequest, name: string, config: SendTargetConfig, source: SendSource, caller: SendCaller): Promise<NonNullable<SendRun['result']>> {
    const { signal } = live.controller;
    const within = <T>(work: Promise<T>): Promise<T> => untilAborted(work, signal);
    // What still writes into the folder when the send is over: it is removed after that.
    const writing: Promise<unknown>[] = [];
    const write = <T>(work: Promise<T>): Promise<T> => {
      writing.push(work.catch(() => undefined));
      return work;
    };
    try {
      if (config.command) {
        await within(this.#describe(name, config));
        const described = this.#described.get(name);
        if (described?.problem) throw new SendFailure('upstream_error', described.problem);
      }
      const { provider, view, secrets } = this.#look(name, config);
      live.run.label = view.label;
      if (!provider || !view.ready) throw notReady(name, view);
      if (!source.formats.includes(view.format)) throw new SendFailure('unsupported', `${view.label} takes ${view.format}, which this artifact is not exported as.`);
      const { facts, part } = await within(write(this.#factsOf(source, request.tab)));
      const previous = this.#previous(request, view, part, facts.only);
      const last = caller.keepsFields && previous ? Object.fromEntries(Object.entries(previous.fields ?? {}).filter(([field]) => view.fields.some((one) => one.name === field))) : {};
      const given = { ...last, ...request.fields };
      const { title, fields } = filled(view, facts, request.title, given);
      const dir = this.#folder(live, source.folder);
      const pictures: SendJob['pictures'] = {};
      const texts: SendJob['fields'] = { ...fields };
      for (const field of view.fields) {
        if (field.type !== 'picture' || typeof fields[field.name] !== 'string') continue;
        delete texts[field.name];
        if (!fields[field.name]) continue;
        try {
          pictures[field.name] = fieldPicture(dir, field, await within(this.#pictureFile(source, fields[field.name] as string, caller)));
        } catch (error) {
          const failure = this.#failure(error);
          throw new SendFailure(failure.code, failure.message, { ...(failure.fix ? { fix: failure.fix } : {}), data: { ...failure.data, field: field.name } });
        }
      }
      const { job, notes } = await this.#convert(dir, provider.info, source, part, title, (work) => within(write(work)));
      Object.assign(job, { fields: texts, pictures, force: request.force === true, ...(previous ? { previous: previous.remote } : {}) } satisfies Partial<SendJob>);
      this.#progress(live, 'check');
      provider.check?.(job);
      signal.throwIfAborted();
      this.#progress(live, 'connect');
      const ctx = this.#context(name, config, provider, { settings: sendSettingsOf(config), secrets, signal, label: view.label, live, ...(part ? { tab: part } : {}) });
      const outcome = await afterAbort(write(provider.deliver(job, ctx)), signal, this.#limits.graceMs);
      const url = this.#address(outcome.remote.url);
      const { url: _, ...remote } = outcome.remote;
      const record: SendRecord = {
        to: name,
        ...(part ? { tab: part } : facts.only ? { only: facts.only } : {}),
        remote: { ...remote, ...(url ? { url } : {}) },
        title,
        // What a form can fill in again: neither a file of this computer nor a picture that is kept for an hour, nor a
        // summary that was the document's first words.
        fields: Object.fromEntries(Object.entries(given).filter(([field, text]) => !(field in pictures) || /^\/?_?blob\//.test(text as string))),
        at: new Date().toISOString(),
      };
      const unkept = this.#keep(request.artifact, name, config, record);
      const open = this.#address(outcome.url) ?? url;
      return { state: outcome.state, ...(open ? { url: open } : {}), notes: [...notes, ...sendNotesOf(outcome.notes), ...(unkept ? [unkept] : [])] };
    } finally {
      void Promise.all(writing).then(() => this.#clean(live));
    }
  }

  /** An address a service or a program answered, or none when it is no web address or has a key in it. */
  #address(value: unknown): string | undefined {
    const url = webAddress(value);
    return url && !this.#scrub.holds(url) ? url : undefined;
  }

  /** The record a send replaces the document of, or none for a new one. */
  #previous(request: SendRequest, view: SendTargetView, part: string | undefined, only: string | undefined): SendRecord | undefined {
    if (request.mode === 'new') return undefined;
    const record = this.#records.get(request.artifact, view.name, part, only);
    const usable = view.update === 'replace' && record?.remote.id ? record : undefined;
    if (request.mode === 'update' && !usable) {
      throw view.update === 'none'
        ? invalid(`${view.label} cannot replace what was sent there: each send makes a new one.`, 'mode')
        : invalid(`Nothing of this was sent to ${view.label} before that could be replaced. Send it as a new one.`, 'mode');
    }
    return usable;
  }

  /** The type's part: the artifact in the target's format, checked. */
  async #convert(dir: string, info: SendProviderInfo, source: SendSource, part: string | undefined, title: string, within: <T>(work: Promise<T>) => Promise<T>): Promise<{ job: SendJob; notes: SendNote[] }> {
    const { format } = info;
    const { ext, mime } = FORMAT_FILES[format];
    const folder = join(dir, 'document');
    mkdirSync(folder);
    const asked = join(folder, `document${ext}`);
    const args = format === 'article' ? { format, title, out: folder, pictures: info.article?.pictures ?? { types: ['image/png', 'image/jpeg'] }, links: info.article?.links ?? 'keep' } : { format, out: asked };
    const { answer, warnings } = await within(source.export({ ...args, ...(part ? { tab: part } : {}) }));
    const made = format === 'article' ? exportedArticle(folder) : { ...exportedFile(folder, asked, answer.out), article: undefined };
    const { article } = made;
    return {
      job: {
        title,
        language: article?.language || (typeof answer.language === 'string' ? answer.language.slice(0, 40) : ''),
        format,
        file: { path: made.path, mime, bytes: made.bytes, name: `${startFileName(title.replace(/[\\/]+/g, ' '))}${ext}` },
        ...(article ? { article } : {}),
        fields: {},
        pictures: {},
        force: false,
      },
      notes: [...(article ? article.notes : sendNotesOf(answer.notes)), ...sendNotesOf(warnings)],
    };
  }

  /** Writes what was sent down, unless its target or the artifact is gone meanwhile; a note when it could not be. */
  #keep(artifact: string, name: string, sentTo: SendTargetConfig, record: SendRecord): SendNote | null {
    const now = sendTargetOf(readSend(this.#o.files?.targets), name);
    if (!now || sendPlaceOf(now) !== sendPlaceOf(sentTo) || !this.#o.known(artifact)) return null;
    try {
      this.#records.put(artifact, record);
      return null;
    } catch (error) {
      this.#log(`send ${artifact} to ${name}: the record was not written (${(error as Error)?.message ?? error})`);
      return { code: 'warning', what: 'It was sent, but where to could not be written down: the next send makes a new one.', count: 1 };
    }
  }

  // ---- helpers ------------------------------------------------------------------------------------------------------

  /** The artifact's own side; refused when its type exports nothing a target could take. */
  async #source(artifact: unknown): Promise<SendSource> {
    if (typeof artifact !== 'string' || !artifact) throw invalid('artifact: which one.', 'artifact');
    const source = await this.#o.source(artifact);
    if (!source.formats.length) throw new SendFailure('unsupported', 'This kind of artifact cannot be sent to another service.');
    return source;
  }

  #existing(value: unknown): { name: string; target: SendTargetConfig } {
    const name = sendTargetName(value);
    const targets = readSend(this.#o.files?.targets);
    const target = sendTargetOf(targets, name);
    if (target) return { name, target };
    const names = Object.keys(targets.targets);
    throw new SendFailure('not_found', `There is no send target ${name}.`, { fix: names.length ? `The targets here: ${names.slice(0, 30).join(', ')}.` : `The person adds one in ${sendSettings()}${oursOnly(', or with open-artifacts send targets add') ?? ''}.` });
  }

  #provider(name: string, target: SendTargetConfig, description: SendCommandDescription | null): SendProvider | null {
    if (target.command) return sendProgram(name, target, description, this.#programOptions());
    return this.#o.providers.find((provider) => provider.info.id === target.provider) ?? null;
  }

  #programOptions(): { env: NodeJS.ProcessEnv; tmpRoot?: string } {
    return { env: this.#env, ...(this.#o.tmpRoot ? { tmpRoot: this.#o.tmpRoot } : {}) };
  }

  #callback(provider: SendProvider): string {
    return `http://${provider.signIn!.callbackHost}:${this.#o.port()}/api/open-artifacts.${SEND_LIBRARY_ROUTES.sendCallback}`;
  }

  #secretsOf(target: SendTargetConfig): ReturnType<typeof sendSecretsOf> {
    const read = sendSecretsOf(target, this.#env);
    for (const secret of Object.values(read.secrets)) this.#scrub.learn(secret);
    return read;
  }

  /** A target as it is now: what it takes, whether it can be sent to, and what is missing. */
  #look(name: string, config: SendTargetConfig): Looked {
    const described = config.command ? this.#described.get(name) : undefined;
    const description = described?.of === this.#printOf(config) ? (described.description ?? null) : null;
    const provider = this.#provider(name, config, description);
    const info = config.command ? programInfo(name, config, description) : (provider?.info ?? sendProviderOf(config.provider)!);
    const { secrets, missing } = this.#secretsOf(config);
    let problem = missing;
    if (!provider) problem ??= `This Open Artifacts cannot send to ${info.label}.`;
    try {
      provider?.checkSettings?.(sendSettingsOf(config));
    } catch (error) {
      problem ??= this.#scrub.text(this.#failure(error).message);
    }
    if (config.command) problem ??= described?.problem ?? (description ? undefined : 'Its program has not said yet what it takes.');
    const signIn = provider?.signIn ? { ...this.#tokens.state(name), callback: this.#callback(provider) } : undefined;
    if (signIn && signIn.state !== 'in') problem ??= signIn.state === 'out' ? 'Not signed in.' : 'The sign-in has ended.';
    const view = sendTargetView(name, config, { ...info, label: config.label ?? info.label }, { ...(signIn ? { signIn } : {}), ...(problem ? { problem } : {}) }, this.#env);
    return { config, provider, view, secrets };
  }

  /** What a program's description depends on; a change of it asks again. Never shown. */
  #printOf(target: SendTargetConfig): string {
    return JSON.stringify([target.command, target.settings ?? {}, target.secrets ?? {}]);
  }

  /** Asks each program among the targets what it takes, and waits a little: a slow one is heard of later. */
  async #describeAll(targets: Record<string, SendTargetConfig>): Promise<void> {
    const programs = Object.entries(targets).filter(([, target]) => target.command);
    if (!programs.length) return;
    let late = false;
    const all = Promise.all(
      programs.map(async ([name, target]) => {
        const before = this.#described.get(name);
        await this.#describe(name, target);
        return this.#described.get(name) !== before;
      }),
    );
    let timer: ReturnType<typeof setTimeout> | undefined;
    const wait = new Promise<void>((done) => {
      timer = setTimeout(() => {
        late = true;
        done();
      }, this.#limits.describeWaitMs);
    });
    void all.then((news) => {
      if (late && news.some(Boolean)) this.#changed();
    });
    await Promise.race([all, wait]);
    clearTimeout(timer);
  }

  /** Learns what a program takes, unless that was asked a moment ago. Never throws: what went wrong is kept. */
  #describe(name: string, target: SendTargetConfig): Promise<void> {
    const of = this.#printOf(target);
    const known = this.#described.get(name);
    if (known?.of === of && known.asking) return known.asking;
    if (known?.of === of && Date.now() - known.at < (known.problem ? this.#limits.undescribedMs : this.#limits.describedMs)) return Promise.resolve();
    const entry: Described = { of, at: Date.now(), ...(known?.of === of && known.description ? { description: known.description } : {}) };
    const { secrets, missing } = this.#secretsOf(target);
    entry.asking = (missing
      ? Promise.reject(new SendFailure('bad_credentials', missing))
      : describeSendProgram(target, { settings: sendSettingsOf(target), secrets, signal: new AbortController().signal, log: (line) => this.#log(line) }, this.#programOptions())
    ).then(
      (description) => {
        entry.description = this.#scrub.value(description);
      },
      (error: unknown) => {
        const failure = this.#failure(error);
        delete entry.description;
        entry.problem = this.#scrub.text(failure.message);
        if (!missing) this.#logFailure(`asking the send target ${name} what it takes`, failure);
      },
    ).then(() => {
      delete entry.asking;
      entry.at = Date.now();
    });
    this.#described.set(name, entry);
    return entry.asking;
  }

  #context(name: string, config: SendTargetConfig, provider: SendProvider, now: { settings: Record<string, string>; secrets: Record<string, string>; signal: AbortSignal; label: string; live?: Live; tab?: string }): ProgramSendContext {
    const { settings, secrets, signal, live, label } = now;
    let handed: string | undefined;
    return {
      settings,
      secrets,
      signal,
      log: (line) => this.#log(`send target ${name}: ${line}`),
      progress: (step, done, total) => {
        if (live) this.#progress(live, step, { done, total });
      },
      words: (stepText, done, total) => {
        if (live) this.#progress(live, live.run.step ?? 'upload', { stepText, done, total });
      },
      ...(live ? { artifact: live.run.artifact } : {}),
      ...(now.tab ? { tab: now.tab } : {}),
      token: async ({ renew } = {}) => {
        const { signIn } = provider;
        if (!signIn) throw signInNeeded(label);
        const refused = renew ? (handed ?? this.#tokens.get(name)?.accessToken) : undefined;
        handed = await untilAborted(
          this.#tokens.token(name, {
            label,
            ...(refused ? { refused } : {}),
            refresh: (tokens) => signIn.refresh({ settings, secrets, tokens, signal: AbortSignal.timeout(TOKEN_MS) }),
          }),
          signal,
        );
        return handed;
      },
    };
  }

  /** A new temporary folder for a send, removed once nothing writes to it any more. */
  #folder(live: Live, within: string | undefined): string {
    if (within && mkdirSync(within, { recursive: true })) live.around = within;
    live.dir = realpathSync(mkdtempSync(join(within ?? this.#o.tmpRoot ?? tmpdir(), within ? '.send-' : 'open-artifacts-send-')));
    return live.dir;
  }

  #clean(live: Live): void {
    if (!live.dir) return;
    try {
      rmSync(live.dir, { recursive: true, force: true, maxRetries: 3 });
      delete live.dir;
    } catch (error) {
      this.#log(`send: ${live.dir} could not be removed (${(error as Error)?.message ?? error})`);
    }
    if (live.around) {
      try {
        rmdirSync(live.around);
      } catch {
        // Something else is in it by now: it stays.
      }
    }
  }

  #remember(key: string, live: Live): void {
    this.#runs.set(live.run.id, live);
    this.#latest.set(key, live.run.id);
    for (const [id, old] of this.#runs) {
      if (this.#runs.size <= RUNS) break;
      if (old.run.state === 'running') continue;
      this.#runs.delete(id);
      for (const [of, latest] of this.#latest) if (latest === id) this.#latest.delete(of);
    }
  }

  #forgetTarget(name: string): void {
    this.#records.forgetTarget(name);
    for (const [key, id] of this.#latest) if (this.#runs.get(id)?.run.to === name) this.#latest.delete(key);
  }

  #stop(live: Live, why: 'cancelled' | 'timeout'): void {
    if (live.run.state !== 'running' || live.stopped) return;
    live.stopped = why;
    // A provider tells the two apart by the reason's name, as `AbortSignal.timeout` and a plain abort give it.
    live.controller.abort(new DOMException('The send was stopped.', why === 'timeout' ? 'TimeoutError' : 'AbortError'));
  }

  async #waited(live: Live, ms: number): Promise<boolean> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const wait = new Promise<boolean>((done) => {
      timer = setTimeout(done, ms, false);
    });
    const ended = await Promise.race([live.ended.then(() => true), wait]);
    clearTimeout(timer);
    return ended;
  }

  readonly #waiting = new Map<Live, { timer: ReturnType<typeof setTimeout> }>();
  readonly #told = new WeakMap<Live, number>();

  #progress(live: Live, step: SendStep, more: { stepText?: string | undefined; done?: number | undefined; total?: number | undefined } = {}): void {
    const { run } = live;
    if (run.state !== 'running') return;
    run.step = step;
    for (const key of ['stepText', 'done', 'total'] as const) {
      if (more[key] === undefined) delete run[key];
      else (run as unknown as Record<string, unknown>)[key] = more[key];
    }
    if (this.#waiting.has(live)) return;
    const left = this.#limits.progressMs - (Date.now() - (this.#told.get(live) ?? 0));
    if (left <= 0) return this.#emitRun(live);
    const timer = setTimeout(() => this.#emitRun(live), left);
    timer.unref?.();
    this.#waiting.set(live, { timer });
  }

  #emitRun(live: Live): void {
    clearTimeout(this.#waiting.get(live)?.timer);
    this.#waiting.delete(live);
    this.#told.set(live, Date.now());
    if (!this.#closed) this.#o.emit({ type: 'send/progress', artifactId: live.run.artifact, run: this.#public(live.run) });
  }

  /** A copy of a run for others, with every secret taken out of its words. */
  #public(run: SendRun): SendRun {
    const { result, error } = run;
    return {
      ...run,
      label: this.#scrub.text(run.label),
      ...(run.stepText !== undefined ? { stepText: this.#scrub.text(run.stepText) } : {}),
      ...(result ? { result: { ...result, notes: result.notes.map((note) => ({ ...note, what: this.#scrub.text(note.what) })) } } : {}),
      ...(error ? { error: this.#publicError(error) } : {}),
    };
  }

  #publicError(error: SendError): SendError {
    const upstream = error.data?.upstream;
    return {
      ...error,
      message: this.#scrub.text(error.message),
      ...(error.fix ? { fix: this.#scrub.text(error.fix) } : {}),
      ...(error.data ? { data: { ...error.data, ...(upstream ? { upstream: this.#scrub.value(upstream) } : {}) } } : {}),
    };
  }

  #changed(): void {
    if (!this.#closed) this.#o.emit({ type: 'send/changed' });
  }

  /** Any error as one of ours: a type's and a filesystem's in the closest code, a program's fault in words of our own. */
  #failure(error: unknown): SendFailure {
    if (error instanceof SendFailure) return error;
    const message = error instanceof Error ? error.message : String(error);
    if (error instanceof OpenArtifactsError) {
      const code = (SEND_ERROR_CODES as readonly string[]).includes(error.code) ? (error.code as SendErrorCode) : error.code === 'invalid_argument' ? 'invalid_request' : 'upstream_error';
      return new SendFailure(code, message, error.fix ? { fix: error.fix } : {});
    }
    return new SendFailure('upstream_error', 'It could not be sent.', { fix: 'logs/daemon.log in the Open Artifacts home folder says more.', log: message });
  }

  #logFailure(what: string, failure: SendFailure): void {
    this.#log(`${what} failed: ${failure.code}: ${failure.message}${failure.log ? ` (${failure.log})` : ''}`);
  }

  #log(line: string): void {
    this.#o.log(this.#scrub.text(line).slice(0, 4000));
  }

  /** What a route answers for an error of this service, with every secret taken out. */
  errorOf(error: unknown): SendError {
    return this.#publicError(this.#failure(error).toError());
  }
}

/** A request's shape, checked; whether its title and fields fit is said once the target is known. */
function requestOf(value: unknown): SendRequest {
  if (!isRecord(value)) throw invalid('A send says what goes where: {artifact, to}.');
  const known = ['artifact', 'to', 'tab', 'title', 'fields', 'mode', 'force'];
  const other = Object.keys(value).find((key) => !known.includes(key));
  if (other !== undefined) throw invalid(`A send takes no ${other.slice(0, 80)}; it takes ${known.slice(1).join(', ')}.`, other.slice(0, 80));
  const line = (field: 'to' | 'tab' | 'title'): void => {
    if (value[field] !== undefined && (typeof value[field] !== 'string' || (value[field] as string).length > 2000)) throw invalid(`${field}: a text.`, field);
  };
  line('to');
  line('tab');
  line('title');
  if (value.fields !== undefined && (!isRecord(value.fields) || Object.values(value.fields).some((v) => typeof v !== 'boolean' && (typeof v !== 'string' || v.length > 100_000)))) throw invalid('fields: an object of texts, true and false.', 'fields');
  if (value.mode !== undefined && value.mode !== 'new' && value.mode !== 'update') throw invalid('mode: new or update.', 'mode');
  if (value.force !== undefined && typeof value.force !== 'boolean') throw invalid('force: true or false.', 'force');
  return value as unknown as SendRequest;
}

/** A send's title and fields with what the document and the target's defaults give for those left out, checked against the target. */
function filled(view: SendTargetView, facts: SendDocFacts, asked: string | undefined, given: Record<string, string | boolean>): { title: string; fields: Record<string, string | boolean> } {
  const title = (asked ?? facts.title).replace(/\s+/g, ' ').trim();
  const fields = { ...given };
  const digest = view.fields.find((field) => field.name === DIGEST_FIELD && (field.type === 'text' || field.type === 'textarea'));
  if (digest && fields[DIGEST_FIELD] === undefined && facts.digest) {
    fields[DIGEST_FIELD] = digest.maxLength && sendLength(facts.digest) > digest.maxLength ? [...facts.digest].slice(0, digest.maxLength).join('') : facts.digest;
  }
  for (const field of view.fields) if (field.default !== undefined) fields[field.name] ??= field.default;
  const problem = sendFieldsProblem(view, title, fields);
  if (problem) throw new SendFailure(problem.code, problem.message, problem.data ? { data: problem.data } : {});
  return { title, fields };
}

/** Why a target cannot be sent to now. */
function notReady(name: string, view: SendTargetView): SendFailure {
  if (view.signIn && view.signIn.state !== 'in') return signInNeeded(view.label, view.signIn.state === 'expired');
  return new SendFailure('bad_credentials', `${view.label} is not set up: ${view.problem ?? 'something is missing.'}`, { fix: `The person completes it in ${sendSettings()} (${name}).` });
}

/** `work`, or the signal's reason as soon as it is aborted: what `work` does after that is nobody's concern. */
function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const stop = (): void => reject(signal.reason);
    if (signal.aborted) {
      work.catch(() => undefined);
      return stop();
    }
    signal.addEventListener('abort', stop, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', stop));
  });
}

/**
 * A delivery, which may have gone through when it is stopped: it then has a moment to say how it ended, so that
 * something the service made is not called cancelled.
 */
function afterAbort<T>(work: Promise<T>, signal: AbortSignal, graceMs: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const stop = (): void => {
      timer = setTimeout(() => reject(signal.reason), graceMs);
    };
    if (signal.aborted) stop();
    else signal.addEventListener('abort', stop, { once: true });
    work.then(resolve, reject).finally(() => {
      clearTimeout(timer);
      signal.removeEventListener('abort', stop);
    });
  });
}
