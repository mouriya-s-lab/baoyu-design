/**
 * The media gateway: an artifact's `media` action (speech from text, a transcript of a recording, pictures from a
 * prompt) on this computer, and the person's `media.*` routes.
 *
 * A call goes to the source the person chose for the artifact, else the adapter of the app whose session owns the
 * artifact when it makes the kind (included in the app: no API billed per call), else the source `models.json` names
 * for the kind (`media.default`); a kind the person pinned to their source (`media.prefer`) has the last two the other
 * way round. A kind with none answers `no_source` with where to set one up. The source says what it can do (`describe`,
 * kept a while): a request asking what it cannot do and must have (word times it requires, reference pictures, a
 * transparent background, more pictures than it makes) is refused `unsupported`; what it only prefers is dropped. Calls
 * of one artifact and kind are limited per hour and at once (the model gateway's limiter, counted from the usage log),
 * the source runs as a command (`command.ts`), the daemon measures what it made (seconds, pixels) and stores each file
 * as one of the artifact's uploads, and one usage record per call goes into the usage log with its kind and units,
 * never the text, the audio, the prompt or the key.
 */

import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve, sep } from 'node:path';
import {
  adapterMediaKinds,
  hostServerName,
  isMediaErrorCode,
  mediaHarnessOf,
  mediaHarnessRef,
  type AdapterMediaCaps,
  type HarnessMediaCreateParams,
  type HarnessMediaCreateResult,
  type HarnessMediaProgress,
  audioSeconds,
  MEDIA_ANSWER_WAIT_MS,
  MEDIA_BACKGROUND_KINDS,
  MEDIA_COMMAND,
  MEDIA_DEFAULT_PER_ARTIFACT_PER_HOUR,
  MEDIA_KINDS,
  MEDIA_MAX_REFERENCE_BYTES,
  MEDIA_MAX_RUNNING,
  MEDIA_MAX_TRANSCRIPT_BYTES,
  MEDIA_MAX_WAITING,
  MEDIA_RUN_TIMEOUT_MS,
  mediaRunLimitOf,
  MEDIA_SETUP,
  mediaContentType,
  mediaExtension,
  mediaFirstOf,
  mediaLimitsOf,
  mediaPrefersOf,
  mediaProvenanceFor,
  mediaMetadata,
  mediaRequestProblem,
  mediaSettingsOf,
  mediaTypeOf,
  mediaUnsupported,
  OpenArtifactsError,
  splitOptions,
  speechChars,
  type ImageRequest,
  type ImageResult,
  type MediaCommandFile,
  type MediaCommandInput,
  type MediaCommandRequest,
  type MediaCommandResult,
  type MediaConfig,
  type MediaDescribeRequest,
  type MediaDescribeResult,
  type MediaImage,
  type MediaInstallResult,
  type MediaKind,
  type MediaKindOffer,
  type MediaKindState,
  type MediaListResponse,
  type MediaOffers,
  type MediaOwnApp,
  type MediaProvenance,
  type MediaProviderInfo,
  type MediaRemoveRequest,
  type MediaRequest,
  type MediaResult,
  type MediaSetRequest,
  type MediaSourceConfig,
  type MediaSourceDescription,
  type MediaSourceView,
  type MediaSuggestion,
  type MediaTestRequest,
  type MediaTestResult,
  type MediaToolsRequest,
  type MediaToolsResponse,
  MEDIA_TOOL_PRESETS,
  mediaToolPresetInfo,
  mediaToolPresetsFor,
  type MediaUnits,
  type SampleUsageRecord,
  type SpeechClip,
  type SpeechRequest,
  type SpeechResult,
  type TranscriptRequest,
  type TranscriptResult,
  type TypeApiTask,
} from '@openartifactsai/protocol';
import { SampleFailure, SampleLimiter, scrubKey } from '@openartifactsai/model-gateway';
import type { UsageLog } from '../models/usage.ts';
import { MediaFailure, programOf, runMediaCommand, type MediaProgram } from './command.ts';
import { applyMediaSet, mediaKeyOf, mediaLabelOf, mediaSourceFrom, mediaSourceName, mediaSourceView, readMedia, remoteOf, removeMediaSource, writeMedia } from './config.ts';
import { findProviders, installProviders, providersState, type ProvidersFound } from './package.ts';
import { removeRunFolder } from '../models/cli/process.ts';
import { personStep } from '../person-step.ts';
import type { MediaLinks } from './links.ts';
import { describeToolSource, runToolSource, toolSourceProblem, type MediaToolHost } from './tool-source.ts';
import type { MediaFetchOptions } from './tool-fetch.ts';
import { clipInputs, clipUnits, degradeClip, finishClips, isClipRequest, namedClip, type ClipResult } from './clips.ts';

/** How long what a source says it can do is kept, ms. */
const DESCRIBE_KEEP_MS = 10 * 60_000;
/** Where the person sets up a source: ours ({@link MEDIA_SETUP}), or the app's that carries Open Artifacts. */
const mediaSetup = (): string => personStep('settings', 'set up speech, transcription, image, music, sound-effect and video sources', MEDIA_SETUP);
/** How long `describe` may take, ms. */
const DESCRIBE_TIMEOUT_MS = 30_000;
/** How long a test call may take, ms. */
const TEST_TIMEOUT_MS = 120_000;
/** The largest clip or picture a test answers inline, bytes. */
const TEST_INLINE_MAX = 8 << 20;
/** How long a video call waits before it answers `{task, pending: true}`: long enough for a refusal to come back at once. */
const BACKGROUND_ANSWER_WAIT_MS = 3_000;
/** At most this many voices are listed to the agent (the Settings list shows them all). */
const OFFER_VOICES = 60;

const KIND_CALLS: Record<MediaKind, string> = {
  speech: 'speech calls',
  transcript: 'transcript calls',
  image: 'image calls',
  music: 'music calls',
  sfx: 'sound-effect calls',
  video: 'video calls',
};

/** A file the call takes, as the action found it. */
export interface MediaInputFile {
  path: string;
  mime: string;
  bytes: number;
}

/** What one call needs from the action: the artifact, how its files are found and how new ones are kept. */
export interface MediaCallContext {
  artifactId: string;
  /** The artifact's type (a call that answers later ends as that type's task). */
  typeId: string;
  /** Finds a file the request names (`/_blob/<id>` of the artifact, or an absolute path the caller may read). */
  input(ref: string): Promise<MediaInputFile>;
  /** Keeps a file the source made as one of the artifact's uploads; answers its reference. */
  store(file: { path: string; mime: string; name: string }): Promise<string>;
  signal?: AbortSignal;
  /** How far the call is, as the source says (a command's `progress` lines, an adapter's `media.progress`). */
  onProgress?(progress: { done: number; total?: number; note?: string }): void;
  /** The call may go ahead with this source (a page's call: after the person allowed it). Throws to refuse. */
  authorize?(source: { name: string; label: string; kind: MediaKind; remote: boolean }): Promise<void>;
  /** Who asked (what each stored file's provenance says); default `agent`. */
  by?: MediaProvenance['by'];
  /** Keeps how a stored file was made (its reference, and the record: never a key). */
  provenance?(ref: string, record: MediaProvenance): void;
  /** Finish the agent's action and supply any note that must travel with its result, including a task result. */
  onSuccess?(): string | undefined;
}

/** A connected agent app whose adapter answers `media.create` (`caps.media`). */
export interface MediaAdapter {
  harness: string;
  /** Its name as the person knows it. */
  title: string;
  caps: AdapterMediaCaps;
  /** One call; rejects with the adapter's refusal (`code`), `disconnected`, `timeout` or `cancelled`. */
  create(params: HarnessMediaCreateParams, onProgress: (progress: HarnessMediaProgress) => void, signal: AbortSignal, timeoutMs: number): Promise<HarnessMediaCreateResult>;
}

/** Who owns an artifact: the app whose session made it. */
export interface MediaOwner {
  harness: string;
  session?: string | null;
  workspace?: string | null;
}

/** The source chosen for a call, and why: the person's choice for the artifact, their default, or the artifact's own app. */
export interface MediaChoice {
  /** Its name in `models.json`, or `harness:<name>`. */
  name: string;
  via: 'artifact' | 'default' | 'app';
  config?: MediaSourceConfig;
  adapter?: MediaAdapter;
  /** An app chosen that is not connected now: why it cannot answer. */
  missing?: string;
}

/** {@link MediaService}'s options. */
export interface MediaServiceOptions {
  /** The usage log (shared with the model gateway: one file, records with a `kind`). */
  usage: UsageLog;
  /** A call ended and the artifact's media totals may have changed. */
  usageChanged?(artifactId: string): void;
  log(line: string): void;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
  /** Where the run folders are made (tests). */
  tmpRoot?: string;
  /** A call that answered later ended: the daemon delivers it as the type's task. */
  taskEnded?(typeId: string, body: TypeApiTask): void;
  /** How long a call is waited for before it answers `{task, pending: true}`, ms (tests). */
  answerWaitMs?: number;
  /** The models.json file (tests; default the daemon's). */
  modelsFile?: string;
  /** The types whose manifest names media kinds (`"media": [...]`): Settings shows which use each kind. */
  typesUsing?(): Array<{ id: string; name: string; media: readonly MediaKind[] }>;
  /** The agent apps connected now whose adapters declare `caps.media` (none without). */
  adapters?(): MediaAdapter[];
  /** An app's name as the person knows it (for one that is not connected now). */
  titleOf?(harness: string): string;
  /** The source the person chose for one artifact and kind (grants.json), if any. */
  artifactSource?(artifactId: string, kind: MediaKind): string | undefined;
  /** The app whose session owns an artifact, and the artifact's title. */
  artifactOf?(artifactId: string): { owner?: MediaOwner; title?: string } | undefined;
  /** One-time file addresses for an adapter on another computer. */
  links?: MediaLinks;
  /** The connectors a source that binds a tool calls (tool-source.ts); none: such a source cannot answer. */
  tools?: MediaToolHost;
  /** How a tool source's files at `https` addresses are fetched (tests point a name at this computer). */
  toolFetch?: MediaFetchOptions;
}

const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
/** Names in words: `a`, `a and b`, `a, b and c`. */
const some = (names: readonly string[]): string => (names.length < 2 ? (names[0] ?? '') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`);

/** A description a command gave, checked; null when it is not one. */
export function descriptionOf(value: unknown): MediaSourceDescription | null {
  if (!isRecord(value)) return null;
  const kinds = Array.isArray(value.kinds) ? value.kinds.filter((k): k is MediaKind => MEDIA_KINDS.includes(k as MediaKind)) : [];
  if (!kinds.length) return null;
  const label = typeof value.label === 'string' && value.label.trim() ? value.label.trim().slice(0, 80) : '';
  if (!label) return null;
  return {
    kinds: [...new Set(kinds)],
    label,
    ...(typeof value.remote === 'boolean' ? { remote: value.remote } : {}),
    ...(isRecord(value.speech) ? { speech: value.speech as MediaSourceDescription['speech'] } : {}),
    ...(isRecord(value.transcript) ? { transcript: value.transcript as MediaSourceDescription['transcript'] } : {}),
    ...(isRecord(value.image) ? { image: value.image as MediaSourceDescription['image'] } : {}),
    ...(isRecord(value.music) ? { music: value.music as MediaSourceDescription['music'] } : {}),
    ...(isRecord(value.sfx) ? { sfx: value.sfx as MediaSourceDescription['sfx'] } : {}),
    ...(isRecord(value.video) ? { video: value.video as MediaSourceDescription['video'] } : {}),
  };
}

/** What an app's adapter says it can do, as a source's description. */
export function adapterDescription(adapter: Pick<MediaAdapter, 'title' | 'caps'>): MediaSourceDescription {
  const caps = adapter.caps;
  return {
    kinds: adapterMediaKinds(caps),
    label: adapter.title,
    remote: caps.remote !== false,
    ...(isRecord(caps.speech) ? { speech: caps.speech } : {}),
    ...(isRecord(caps.transcript) ? { transcript: caps.transcript } : {}),
    ...(isRecord(caps.image) ? { image: caps.image } : {}),
    ...(isRecord(caps.music) ? { music: caps.music } : {}),
    ...(isRecord(caps.sfx) ? { sfx: caps.sfx } : {}),
    ...(isRecord(caps.video) ? { video: caps.video } : {}),
  };
}

/** An adapter's refusal or failure of `media.create` as the call's failure. */
export function adapterMediaFailure(error: unknown, title: string, signal?: AbortSignal): MediaFailure {
  if (signal?.aborted) return new MediaFailure('cancelled', 'The call was cancelled.');
  if (error instanceof MediaFailure) return error;
  const code = (error as { code?: unknown })?.code;
  const message = String((error as Error)?.message || error).slice(0, 1000);
  if (code === 'unavailable') return new MediaFailure('upstream_error', `${title} cannot answer now: ${message}`);
  if (code === 'disconnected') return new MediaFailure('upstream_error', `${title} disconnected before it answered.`);
  if (code === 'timeout') return new MediaFailure('upstream_error', `${title} did not answer in time.`);
  if (code === 'cancelled') return new MediaFailure('cancelled', 'The call was cancelled.');
  if (code === 'method_not_found') return new MediaFailure('upstream_error', `${title} does not make media.`);
  if (code === 'session_expired') return new MediaFailure('session_expired', `${title} could not sign in to its service: sign in to ${title} again. (${message})`);
  if (code === 'not_granted') return new MediaFailure('not_granted', `${title} does not allow it: ${message}`);
  if (isMediaErrorCode(code) && ['rate_limited', 'unsupported', 'invalid_request'].includes(code)) return new MediaFailure(code, `${title}: ${message}`);
  return new MediaFailure('upstream_error', `${title}: ${message}`);
}

/** One second of silence, 16 kHz mono 16-bit WAV: what a transcript source is tested with. */
export function silentWav(seconds = 1, rate = 16_000): Buffer {
  const samples = Math.round(seconds * rate);
  const data = samples * 2;
  const out = Buffer.alloc(44 + data);
  out.write('RIFF', 0, 'ascii');
  out.writeUInt32LE(36 + data, 4);
  out.write('WAVE', 8, 'ascii');
  out.write('fmt ', 12, 'ascii');
  out.writeUInt32LE(16, 16);
  out.writeUInt16LE(1, 20);
  out.writeUInt16LE(1, 22);
  out.writeUInt32LE(rate, 24);
  out.writeUInt32LE(rate * 2, 28);
  out.writeUInt16LE(2, 32);
  out.writeUInt16LE(16, 34);
  out.write('data', 36, 'ascii');
  out.writeUInt32LE(data, 40);
  return out;
}

export class MediaService {
  readonly #o: MediaServiceOptions;
  readonly #limiters = new Map<MediaKind, SampleLimiter>();
  readonly #described = new Map<string, { at: number; description: MediaSourceDescription }>();
  /** Apps seen with `caps.media`, by harness: listed (unavailable) once they went. */
  readonly #seen = new Map<string, { title: string; caps: AdapterMediaCaps }>();
  #catalog: { entry: string; providers: MediaProviderInfo[] } | null = null;
  /** Aborted when the daemon stops: a tool source's calls (and its waiting for a long job) stop with it. */
  readonly #closing = new AbortController();

  constructor(options: MediaServiceOptions) {
    this.#o = options;
  }

  /** The daemon stops: a tool source's calls in progress, and their waiting for long jobs, stop now. */
  close(): void {
    this.#closing.abort();
  }

  get #env(): NodeJS.ProcessEnv {
    return this.#o.env ?? process.env;
  }

  #now(): number {
    return (this.#o.now ?? Date.now)();
  }

  #config(): MediaConfig {
    return this.#o.modelsFile ? readMedia(this.#o.modelsFile) : readMedia();
  }

  #limiter(kind: MediaKind, perHour: number): SampleLimiter {
    let limiter = this.#limiters.get(kind);
    if (!limiter) {
      limiter = new SampleLimiter({
        maxRunning: MEDIA_MAX_RUNNING,
        maxRunningWithImages: MEDIA_MAX_RUNNING,
        maxWaiting: MEDIA_MAX_WAITING,
        perHour,
        counter: this.#o.usage.counter(kind),
        ...(this.#o.now ? { now: this.#o.now } : {}),
        words: { calls: KIND_CALLS[kind], caller: 'artifact' },
      });
      this.#limiters.set(kind, limiter);
    }
    limiter.perHour = perHour;
    return limiter;
  }

  /** The program a source runs: its own command, or the provider package's (downloaded first when it is not here). */
  async #program(config: MediaSourceConfig, install = true): Promise<MediaProgram> {
    if (config.command) return programOf(config.command, this.#env.HOME || this.#env.USERPROFILE || undefined);
    let found: ProvidersFound | null = findProviders(this.#env);
    if (!found && install) {
      try {
        found = await installProviders(this.#env);
        this.#o.log(`media: downloaded the provider package ${found.version} to ${found.entry}`);
      } catch (error) {
        throw new MediaFailure('upstream_error', `The media providers package could not be downloaded: ${(error as Error)?.message ?? error}`, {
          fix: 'Check this computer reaches the npm registry, or set up a source that runs your own program (open-artifacts media add <name> --command …).',
        });
      }
    }
    if (!found) throw new MediaFailure('upstream_error', 'The media providers package is not on this computer.');
    return { command: process.execPath, args: [found.entry], node: true };
  }

  /** The provider package's catalog (no network); empty when the package is not here. */
  async providers(): Promise<MediaProviderInfo[]> {
    const found = findProviders(this.#env);
    if (!found) return [];
    if (this.#catalog?.entry === found.entry) return this.#catalog.providers;
    try {
      const program: MediaProgram = { command: process.execPath, args: [found.entry], node: true };
      const providers = await runMediaCommand<MediaProviderInfo[]>({
        program,
        verb: 'providers',
        input: () => ({}),
        env: this.#env,
        timeoutMs: DESCRIBE_TIMEOUT_MS,
        signal: AbortSignal.timeout(DESCRIBE_TIMEOUT_MS + 5_000),
        label: 'The media providers package',
        ...(this.#o.tmpRoot ? { tmpRoot: this.#o.tmpRoot } : {}),
        use: (answer) => (Array.isArray(answer) ? (answer as MediaProviderInfo[]).filter((p) => isRecord(p) && typeof p.provider === 'string') : []),
      });
      this.#catalog = { entry: found.entry, providers };
      return providers;
    } catch (error) {
      this.#o.log(`media: the provider catalog could not be read: ${(error as Error)?.message ?? error}`);
      return [];
    }
  }

  /** The apps connected now that make media (each remembered, to be listed once it goes). */
  #adapters(): MediaAdapter[] {
    const list = this.#o.adapters?.() ?? [];
    for (const adapter of list) this.#seen.set(adapter.harness, { title: adapter.title, caps: adapter.caps });
    return list;
  }

  /** An app's name as the person knows it. */
  #titleOf(harness: string): string {
    return this.#adapters().find((a) => a.harness === harness)?.title ?? this.#seen.get(harness)?.title ?? this.#o.titleOf?.(harness) ?? harness;
  }

  /** What `harness`'s adapter makes, connected or last seen; null for an app never seen with `caps.media`. */
  harnessKinds(harness: string): MediaKind[] | null {
    const adapter = this.#adapters().find((a) => a.harness === harness);
    if (adapter) return adapterMediaKinds(adapter.caps);
    const seen = this.#seen.get(harness);
    return seen ? adapterMediaKinds(seen.caps) : null;
  }

  /** Whether a source reference names a source that makes `kind`: one of `models.json`, or an app seen with that kind. */
  makes(ref: string, kind: MediaKind): boolean {
    const harness = mediaHarnessOf(ref);
    if (harness) return (this.harnessKinds(harness) ?? []).includes(kind);
    return !!this.#config().sources[ref]?.kinds.includes(kind);
  }

  /** A source reference as a choice for `kind`, or null when it names no source that makes it. */
  #choiceOf(ref: string, kind: MediaKind, via: MediaChoice['via'], config: MediaConfig): MediaChoice | null {
    const harness = mediaHarnessOf(ref);
    if (harness) {
      const adapter = this.#adapters().find((a) => a.harness === harness);
      if (adapter) return adapterMediaKinds(adapter.caps).includes(kind) ? { name: ref, via, adapter } : { name: ref, via, missing: `${adapter.title} does not make ${kind} now.` };
      return { name: ref, via, missing: `${this.#titleOf(harness)} is not connected.` };
    }
    const source = config.sources[ref];
    return source && source.kinds.includes(kind) ? { name: ref, via, config: source } : null;
  }

  /**
   * The source of one kind for an artifact (`null`: no artifact), in this order: the source the person chose for the
   * artifact; the app whose session owns the artifact, when its adapter makes the kind (the app's own, included in it);
   * the person's default for the kind. A kind the person pinned to their source (`media.prefer`: `source`) has the
   * default before the app. Never another app's: that is for the person to choose. Null when none answers
   * (`no_source`).
   */
  choose(kind: MediaKind, artifactId: string | null, config: MediaConfig = this.#config()): MediaChoice | null {
    if (artifactId) {
      const own = this.#o.artifactSource?.(artifactId, kind);
      const choice = own ? this.#choiceOf(own, kind, 'artifact', config) : null;
      if (choice) return choice;
    }
    const app = (): MediaChoice | null => {
      const owner = artifactId ? this.#o.artifactOf?.(artifactId)?.owner?.harness : undefined;
      const adapter = owner ? this.#adapters().find((a) => a.harness === owner && adapterMediaKinds(a.caps).includes(kind)) : undefined;
      return owner && adapter ? { name: mediaHarnessRef(owner), via: 'app', adapter } : null;
    };
    const fallback = (): MediaChoice | null => {
      const chosen = config.default?.[kind];
      return chosen ? this.#choiceOf(chosen, kind, 'default', config) : null;
    };
    return mediaPrefersOf(config)[kind] === 'source' ? (fallback() ?? app()) : (app() ?? fallback());
  }

  /** What lists call a chosen source. */
  #labelOf(choice: MediaChoice): string {
    if (choice.adapter) return choice.adapter.title;
    if (choice.config) return mediaLabelOf(choice.name, choice.config);
    const harness = mediaHarnessOf(choice.name);
    return harness ? this.#titleOf(harness) : choice.name;
  }

  /** What a source says it can do (kept {@link DESCRIBE_KEEP_MS}; `fresh` asks again). */
  async describe(name: string, config: MediaSourceConfig, options: { fresh?: boolean; signal?: AbortSignal; install?: boolean } = {}): Promise<MediaSourceDescription> {
    const cacheKey = `${name}\n${JSON.stringify(config)}`;
    const kept = this.#described.get(cacheKey);
    const cached = !options.fresh && kept && this.#now() - kept.at < DESCRIBE_KEEP_MS ? kept.description : undefined;
    if (cached && !(config.tool && hostServerName(config.tool.server))) return cached;
    // A tool of a connector: what its mapping says, the tool checked to be there (nothing runs a command).
    if (config.tool) {
      const described = await describeToolSource(name, config, this.#o.tools, {
        ...(options.signal ? { signal: options.signal } : {}),
        ...(cached ? { cached } : {}),
        log: (line) => this.#o.log(line),
      });
      if (!cached) this.#described.set(cacheKey, { at: this.#now(), description: described });
      return described;
    }
    const key = mediaKeyOf(config, this.#env);
    const program = await this.#program(config, options.install ?? true);
    const label = mediaLabelOf(name, config);
    const description = await runMediaCommand<MediaSourceDescription>({
      program,
      verb: MEDIA_COMMAND.describe,
      input: () => ({ v: MEDIA_COMMAND.version, config: mediaSettingsOf(config) }),
      ...(key ? { key } : {}),
      env: this.#env,
      timeoutMs: DESCRIBE_TIMEOUT_MS,
      signal: options.signal ?? AbortSignal.timeout(DESCRIBE_TIMEOUT_MS + 5_000),
      label,
      ...(this.#o.tmpRoot ? { tmpRoot: this.#o.tmpRoot } : {}),
      stderr: (text) => this.#o.log(`media ${name} describe: ${text.slice(-1000)}`),
      use: (answer) => {
        const found = descriptionOf(answer);
        if (!found) throw new MediaFailure('upstream_error', `${label} did not say what it can do (its describe answer is not a description).`);
        return found;
      },
    });
    // A source answers what its entry lets it: the kinds the person gave it.
    const kinds = description.kinds.filter((k) => config.kinds.includes(k));
    const named: MediaSourceDescription = { ...description, kinds: kinds.length ? kinds : description.kinds, label: config.label ?? description.label };
    if (named.remote === undefined) named.remote = remoteOf(config);
    this.#described.set(cacheKey, { at: this.#now(), description: named });
    return named;
  }

  /** Who answers each kind now, from `models.json` alone (nothing runs), and the types that say they use it. */
  kindStates(config: MediaConfig = this.#config()): MediaKindState[] {
    const using = this.#o.typesUsing?.() ?? [];
    return this.#kindStates(config).map((state) => {
      const types = using.filter((t) => t.media.includes(state.kind)).map((t) => ({ id: t.id, name: t.name }));
      return types.length ? { ...state, types } : state;
    });
  }

  #kindStates(config: MediaConfig): MediaKindState[] {
    const limits = mediaLimitsOf(config);
    const pkg = providersState(this.#env);
    return MEDIA_KINDS.map((kind) => {
      const name = config.default?.[kind] ?? null;
      const harness = name ? mediaHarnessOf(name) : null;
      if (name && harness) {
        const choice = this.#choiceOf(name, kind, 'default', config);
        return choice?.missing ? { kind, source: name, available: false, reason: choice.missing, limit: limits[kind] } : { kind, source: name, available: true, limit: limits[kind] };
      }
      const source = name ? config.sources[name] : undefined;
      if (!name || !source) {
        const apps = this.#adapters().filter((a) => adapterMediaKinds(a.caps).includes(kind)).map((a) => a.title);
        const also = apps.length ? ` An artifact made in ${some(apps)} is answered by that app.` : '';
        return { kind, source: null, available: false, reason: `No source is set up for ${kind}. ${mediaSetup()}${also}`, limit: limits[kind] };
      }
      if (source.tool) {
        const problem = toolSourceProblem(source, this.#o.tools, 'status');
        return problem ? { kind, source: name, available: false, reason: problem, limit: limits[kind] } : { kind, source: name, available: true, limit: limits[kind] };
      }
      if (source.apiKey && !mediaKeyOf(source, this.#env)) {
        return { kind, source: name, available: false, reason: `${name}'s key comes from a variable that is not set.`, limit: limits[kind] };
      }
      if (source.provider && !pkg.available) {
        return { kind, source: name, available: true, reason: pkg.reason ?? '', limit: limits[kind] };
      }
      return { kind, source: name, available: true, limit: limits[kind] };
    });
  }

  /**
   * `Artifact call media` without `kind`, and the `media` of every answer that hands out a type's instructions: each
   * kind's source and what it can do, or null and where to set one up. `artifactId` null: a type read before any
   * artifact. `waitMs`: how long to wait across all sources (an answer carrying instructions must not hang on
   * a slow source); past it the kind is named without what it can do, and the description, still coming, is kept for
   * the next answer. `install: false` never downloads the providers package (the first call does). `agent`: the answer
   * is an agent's, and this is the app it runs in with the kinds its agent makes with tools of its own (null: an app
   * not known, or one that says none); it then says what makes each kind first (`first`, and `app`).
   */
  async offers(artifactId: string | null, options: { waitMs?: number; install?: boolean; agent?: MediaOwnApp | null } = {}): Promise<MediaOffers> {
    const config = this.#config();
    const limits = mediaLimitsOf(config);
    const prefer = mediaPrefersOf(config);
    const out = { setup: mediaSetup(), prefer } as MediaOffers;
    if (options.agent !== undefined) {
      const own = options.agent?.kinds ?? [];
      if (options.agent && own.length) out.app = { name: options.agent.name, title: options.agent.title, kinds: [...own] };
      // Filled in below, once each kind's source is known.
      out.first = Object.fromEntries(MEDIA_KINDS.map((kind) => [kind, mediaFirstOf(kind, prefer[kind], own, false)])) as MediaOffers['first'] & object;
    }
    // A single command can answer several kinds. Start distinct sources together and let slow descriptions
    // finish in the cache after the shared deadline.
    const descriptions = new Map<string, Promise<MediaSourceDescription | null>>();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = options.waitMs === undefined ? null : new Promise<null>((done) => {
      timer = setTimeout(done, options.waitMs, null).unref();
    });
    const offerFor = async (kind: MediaKind): Promise<MediaKindOffer | null> => {
      const choice = this.choose(kind, artifactId, config);
      if (!choice) return null;
      const name = choice.name;
      const hour = { calls: artifactId ? this.#limiter(kind, limits[kind]).hourCalls(artifactId) : 0, limit: limits[kind] };
      const remote = choice.config ? remoteOf(choice.config) : choice.adapter ? choice.adapter.caps.remote !== false : true;
      const named = { source: this.#labelOf(choice), name, remote, hour, ...(choice.via !== 'default' ? { via: choice.via } : {}) };
      if (choice.missing) return { ...named, available: false, reason: choice.missing };
      if (choice.adapter) {
        const caps = adapterDescription(choice.adapter)[kind];
        return { ...named, available: true, ...(caps ? { [kind]: caps } : {}) } as MediaKindOffer;
      }
      const source = choice.config!;
      // A tool whose connector is missing or turned off, or that no connected app lends: said without starting anything.
      const toolProblem = source.tool ? toolSourceProblem(source, this.#o.tools) : null;
      if (toolProblem) return { ...named, available: false, reason: toolProblem };
      if (source.apiKey && !mediaKeyOf(source, this.#env)) {
        return { ...named, available: false, reason: `${named.source}'s key comes from a variable that is not set where Open Artifacts runs.` };
      }
      if (source.provider && options.install === false && !findProviders(this.#env)) {
        return { ...named, available: true, reason: 'The providers package is downloaded at the first call.' };
      }
      try {
        let pending = descriptions.get(name);
        if (!pending) {
          const asked = this.describe(name, source, options.install === false ? { install: false } : {});
          pending = deadline ? Promise.race([asked, deadline]) : asked;
          descriptions.set(name, pending);
        }
        const description = await pending;
        if (!description) return { ...named, available: true };
        if (!description.kinds.includes(kind)) return { ...named, available: false, reason: `${description.label} does not answer ${kind}.` };
        const caps = description[kind];
        const offer: MediaKindOffer = { ...named, source: description.label, remote: description.remote ?? remote, available: true };
        if (caps) {
          if (kind === 'speech') {
            const speech = { ...(caps as NonNullable<MediaSourceDescription['speech']>) };
            if (speech.voices && speech.voices.length > OFFER_VOICES) {
              speech.voices = speech.voices.slice(0, OFFER_VOICES);
              out.note = `Some voices are left out of this list; ${description.label} has more.`;
            }
            offer.speech = speech;
          } else if (kind === 'transcript') offer.transcript = caps as MediaKindOffer['transcript'];
          else if (kind === 'image') offer.image = caps as MediaKindOffer['image'];
          else Object.assign(offer, { [kind]: caps });
        }
        return offer;
      } catch (error) {
        const failure = error instanceof MediaFailure ? error : new MediaFailure('upstream_error', String((error as Error)?.message ?? error));
        // An agent reads this: no address of the service (a key never reaches a message: runMediaCommand takes it out).
        return { ...named, available: false, reason: failure.message.replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, 'the service') };
      }
    };
    try {
      const answers = await Promise.all(MEDIA_KINDS.map(offerFor));
      for (const [index, kind] of MEDIA_KINDS.entries()) out[kind] = answers[index]!;
    } finally {
      if (timer) clearTimeout(timer);
    }
    if (out.first) for (const kind of MEDIA_KINDS) out.first[kind] = mediaFirstOf(kind, prefer[kind], options.agent?.kinds ?? [], !!out[kind]);
    return out;
  }

  /**
   * One call: answered within {@link MEDIA_ANSWER_WAIT_MS}, or `{task, pending: true}` and its end delivered later as a
   * task of the artifact's type.
   */
  async call(context: MediaCallContext, value: unknown): Promise<MediaResult | { task: string; pending: true; note: string }> {
    const problem = mediaRequestProblem(value);
    if (problem) throw new MediaFailure('invalid_request', problem);
    const request = value as MediaRequest;
    const background = MEDIA_BACKGROUND_KINDS.includes(request.kind);
    const wait = this.#o.answerWaitMs ?? MEDIA_ANSWER_WAIT_MS;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let accepted: (() => void) | undefined;
    // A video becomes a task as soon as the checks pass, even if the source can produce it immediately.
    const defer = new Promise<null>((resolve) => {
      timer = setTimeout(resolve, background ? Math.min(BACKGROUND_ANSWER_WAIT_MS, wait) : wait, null);
      if (background) accepted = () => resolve(null);
    });
    const running = this.#run(context, request, accepted).then((result) => {
      const note = context.onSuccess?.();
      return note ? { ...result, note } : result;
    });
    const early = await Promise.race([
      running.then((result) => ({ result }), (error: unknown) => ({ error })),
      defer,
    ]);
    if (timer) clearTimeout(timer);
    if (early) {
      if ('error' in early) throw early.error;
      return early.result;
    }
    const task = `media-${randomBytes(6).toString('hex')}`;
    void running.then(
      (result) => this.#o.taskEnded?.(context.typeId, { task, done: true, result }),
      (error: unknown) => {
        const failure = error instanceof MediaFailure ? error : new MediaFailure('upstream_error', String((error as Error)?.message ?? error));
        this.#o.taskEnded?.(context.typeId, { task, done: true, error: { code: failure.code, message: failure.message, ...(failure.fix ? { fix: failure.fix } : {}) } });
      },
    );
    const howLong = request.kind === 'video' ? 'takes minutes' : 'takes a while';
    return { task, pending: true, note: `The ${request.kind} call ${howLong}: its result comes as a message that starts with "[Artifact task finished]". Do not call it again meanwhile.` };
  }

  /**
   * One call that is waited for to its end, however long it takes (a page's or an editor's: their callers follow its
   * progress instead of a task). `request` is checked as {@link call} checks it.
   */
  async run(context: MediaCallContext, value: unknown): Promise<MediaResult> {
    const problem = mediaRequestProblem(value);
    if (problem) throw new MediaFailure('invalid_request', problem);
    return this.#run(context, value as MediaRequest);
  }

  async #run(context: MediaCallContext, request: MediaRequest, accepted?: () => void): Promise<MediaResult> {
    const started = this.#now();
    const config = this.#config();
    const kind = request.kind;
    const choice = this.choose(kind, context.artifactId, config);
    if (!choice) {
      const others = Object.entries(config.sources).filter(([, s]) => s.kinds.includes(kind)).map(([n]) => n);
      const apps = this.#adapters().filter((a) => adapterMediaKinds(a.caps).includes(kind)).map((a) => mediaHarnessRef(a.harness));
      const names = [...others, ...apps];
      throw new MediaFailure('no_source', `No source makes ${kind} on this computer.`, {
        fix: names.length
          ? `Ask the person to make one of ${names.join(', ')} the ${kind} source (Settings → Models, or open-artifacts media use ${kind} <name>).`
          : `Ask the person to set one up. ${mediaSetup()}`,
      });
    }
    if (choice.missing) {
      throw new MediaFailure('upstream_error', choice.missing, { fix: `Ask the person to open that app, or to choose another ${kind} source in Settings → Models.` });
    }
    const name = choice.name;
    const label = this.#labelOf(choice);
    const limits = mediaLimitsOf(config);
    const record = (code: SampleUsageRecord['code'], extra: { model?: string; units?: MediaUnits; detail?: string } = {}): void => {
      this.#o.usage.append({
        at: new Date(started).toISOString(),
        artifactId: context.artifactId,
        provider: name,
        tokens: 'exact',
        ms: Math.max(0, this.#now() - started),
        code,
        rounds: 0,
        kind,
        source: label,
        ...(choice.adapter ? { way: 'adapter' as const } : {}),
        ...(extra.model ? { model: extra.model.slice(0, 120) } : {}),
        ...(extra.units ? { units: extra.units } : {}),
        ...(extra.detail ? { detail: extra.detail.slice(0, 1000) } : {}),
      });
    };
    let description: MediaSourceDescription;
    if (choice.adapter) description = adapterDescription(choice.adapter);
    else {
      try {
        description = await this.describe(name, choice.config!);
      } catch (error) {
        const failure = error instanceof MediaFailure ? error : new MediaFailure('upstream_error', String((error as Error)?.message ?? error));
        if (failure.detail) this.#o.log(`media ${name}: ${failure.detail.slice(-1000)}`);
        throw failure;
      }
    }
    const refused = mediaUnsupported(request, description);
    if (refused) throw new MediaFailure('unsupported', refused, { fix: 'Ask for less (Artifact call media, without kind, says what the source can do), or ask the person for another source.' });
    // A page's call: the person allows it, with this source, before anything is spent.
    if (context.authorize) {
      try {
        const remote = choice.config ? (description.remote ?? remoteOf(choice.config)) : choice.adapter ? choice.adapter.caps.remote !== false : true;
        await context.authorize({ name, label: description.label, kind, remote });
      } catch (error) {
        const failure = error instanceof MediaFailure ? error : new MediaFailure('not_granted', String((error as Error)?.message ?? error));
        if (failure.code === 'not_granted') record('not_granted');
        throw failure;
      }
    }
    // What the source can only prefer is dropped, not refused.
    const asked = this.#degrade(request, description);
    // A started slot counts against the hourly limit. Reject unusable files before reserving one.
    let inputs = await this.#inputs(context, asked);
    let waited = false;
    let release: () => void;
    try {
      release = await this.#limiter(kind, limits[kind]).acquire(context.artifactId, {
        ...(context.signal ? { signal: context.signal } : {}),
        onWait: () => { waited = true; },
      });
    } catch (error) {
      const failure = error as SampleFailure;
      const code = failure.code === 'cancelled' ? 'cancelled' : 'rate_limited';
      record(code);
      throw new MediaFailure(code, failure.message, code === 'rate_limited' ? { fix: `The person sets the hourly limit in Settings → Models (now ${limits[kind] || 'none'}).` } : {});
    }
    const source = choice.config;
    const key = source ? mediaKeyOf(source, this.#env) : undefined;
    const progress = (raw: unknown): void => {
      if (!context.onProgress || !isRecord(raw)) return;
      const done = Number(raw.done);
      if (!Number.isFinite(done) || done < 0) return;
      const total = Number(raw.total);
      context.onProgress({ done, ...(Number.isFinite(total) && total >= 0 ? { total } : {}), ...(typeof raw.note === 'string' && raw.note ? { note: scrubKey(raw.note, key).slice(0, 200) } : {}) });
    };
    try {
      // A file may have changed while this request was queued.
      if (waited && inputs.list.length) inputs = await this.#inputs(context, asked);
      accepted?.();
      let result: MediaResult;
      if (choice.adapter) {
        result = await this.#runAdapter(context, choice.adapter, asked, inputs, description, progress, name);
      } else if (source!.tool) {
        result = await this.#runTool(context, name, source!, asked, inputs, description, progress);
      } else {
        const program = await this.#program(source!);
        const { request: bare, options } = splitOptions(asked, [name, ...(source!.provider ? [source!.provider] : [])]);
        const named = this.#named(bare, inputs);
        const most = mediaRunLimitOf(kind, MEDIA_RUN_TIMEOUT_MS);
        const timeoutMs = Math.min(source!.timeoutMs ?? most, most);
        result = await runMediaCommand<MediaResult>({
          program,
          verb: MEDIA_COMMAND.run,
          input: (outDir): MediaCommandRequest => ({ v: MEDIA_COMMAND.version, kind, request: named, options, inputs: inputs.list, outDir, config: mediaSettingsOf(source!) }),
          ...(key ? { key } : {}),
          env: this.#env,
          timeoutMs,
          signal: context.signal ?? new AbortController().signal,
          label: description.label,
          ...(this.#o.tmpRoot ? { tmpRoot: this.#o.tmpRoot } : {}),
          onProgress: progress,
          stderr: (text) => this.#o.log(`media ${name} ${kind} ${context.artifactId}: ${text.slice(-1000)}`),
          use: (answer, dir) => this.#finish(context, asked, inputs, answer, dir, description, { name, ...(key ? { key } : {}) }),
        });
      }
      record('ok', { ...(result.model ? { model: result.model } : {}), units: this.#units(asked, result, inputs) });
      return result;
    } catch (error) {
      const failure = error instanceof MediaFailure ? error : error instanceof OpenArtifactsError ? new MediaFailure('upstream_error', error.message) : new MediaFailure('upstream_error', String((error as Error)?.message ?? error));
      const message = scrubKey(failure.message, key);
      record(failure.code, failure.detail ? { detail: scrubKey(failure.detail, key) } : {});
      if (failure.detail) this.#o.log(`media ${name} ${kind} ${context.artifactId} ${failure.code}: ${scrubKey(failure.detail, key).slice(-1000)}`);
      throw message === failure.message ? failure : new MediaFailure(failure.code, message, failure.fix ? { fix: failure.fix } : {});
    } finally {
      release();
      this.#o.usageChanged?.(context.artifactId);
    }
  }

  /**
   * One call on an app's adapter (`media.create`): the files go by path (`put.dir`, the inputs' `path`) and, for an
   * adapter elsewhere, by one-time addresses of the daemon; what it made is read from the call's folder, as a command's.
   */
  async #runAdapter(
    context: MediaCallContext,
    adapter: MediaAdapter,
    request: MediaRequest,
    inputs: { list: MediaCommandInput[]; audio?: MediaInputFile },
    description: MediaSourceDescription,
    progress: (raw: unknown) => void,
    name: string,
  ): Promise<MediaResult> {
    const dir = realpathSync(mkdtempSync(join(this.#o.tmpRoot ?? tmpdir(), 'open-artifacts-media-')));
    const link = this.#o.links?.open(dir, inputs.list);
    const signal = context.signal ?? new AbortController().signal;
    try {
      const ref = mediaHarnessRef(adapter.harness);
      const { request: bare, options } = splitOptions(request, [adapter.harness, ref]);
      const about = this.#o.artifactOf?.(context.artifactId);
      const owner = about?.owner?.harness === adapter.harness ? about.owner : undefined;
      const params: HarnessMediaCreateParams = {
        id: `m_${randomBytes(9).toString('base64url')}`,
        kind: request.kind,
        request: this.#named(bare, inputs),
        options,
        artifactId: context.artifactId,
        artifact: about?.title ?? '',
        ...(owner?.session ? { session: owner.session } : {}),
        ...(owner?.workspace ? { workspace: owner.workspace } : {}),
        inputs: inputs.list.map((input) => ({ name: input.name, mime: input.mime, bytes: statSync(input.path).size, path: input.path, ...(link ? { url: link.input(input.name) } : {}) })),
        put: { dir, ...(link ? { url: link.put } : {}) },
      };
      let answer: HarnessMediaCreateResult;
      try {
        answer = await adapter.create(params, progress, signal, mediaRunLimitOf(request.kind, MEDIA_RUN_TIMEOUT_MS));
      } catch (error) {
        throw adapterMediaFailure(error, adapter.title, signal);
      }
      return await this.#finish(context, request, inputs, answer, dir, description, { name });
    } finally {
      link?.close();
      await removeRunFolder(dir);
    }
  }

  /**
   * One call of a source that binds a tool of a connector (tool-source.ts): its files are left in a run folder, then
   * read, measured and stored as a command's are.
   */
  async #runTool(
    context: MediaCallContext,
    name: string,
    source: MediaSourceConfig,
    request: MediaRequest,
    inputs: { list: MediaCommandInput[]; audio?: MediaInputFile },
    description: MediaSourceDescription,
    progress: (raw: unknown) => void,
  ): Promise<MediaResult> {
    const dir = realpathSync(mkdtempSync(join(this.#o.tmpRoot ?? tmpdir(), 'open-artifacts-media-')));
    try {
      const { request: bare } = splitOptions(request, [name]);
      const owner = this.#o.artifactOf?.(context.artifactId)?.owner?.harness ?? null;
      const answer = await runToolSource({
        name,
        config: source,
        request: bare,
        inputs: inputs.list,
        dir,
        host: this.#o.tools,
        artifact: { id: context.artifactId, ownerHarness: owner },
        signal: context.signal ? AbortSignal.any([context.signal, this.#closing.signal]) : this.#closing.signal,
        timeoutMs: Math.min(source.timeoutMs ?? mediaRunLimitOf(request.kind, MEDIA_RUN_TIMEOUT_MS), mediaRunLimitOf(request.kind, MEDIA_RUN_TIMEOUT_MS)),
        label: description.label,
        onProgress: progress,
        ...(this.#o.toolFetch ? { fetch: this.#o.toolFetch } : {}),
      });
      return await this.#finish(context, request, inputs, answer, dir, description, { name });
    } finally {
      await removeRunFolder(dir);
    }
  }

  /** The request without what the source cannot do and the request only prefers. */
  #degrade(request: MediaRequest, description: MediaSourceDescription): MediaRequest {
    if (isClipRequest(request)) return degradeClip(request, description);
    if (request.kind === 'speech') {
      const out: SpeechRequest = { ...request };
      if (out.timestamps === 'prefer' && description.speech?.timestamps !== true) out.timestamps = 'none';
      if (out.format && description.speech?.formats?.length && !description.speech.formats.includes(out.format)) delete out.format;
      if (out.instructions && description.speech?.instructions === false) delete out.instructions;
      return out;
    }
    if (request.kind === 'transcript') {
      const out: TranscriptRequest = { ...request };
      if (out.granularity === 'word' && description.transcript?.words !== true) out.granularity = 'segment';
      return out;
    }
    const out: ImageRequest = { ...request };
    if (out.aspect && description.image?.aspects?.length && !description.image.aspects.includes(out.aspect)) delete out.aspect;
    return out;
  }

  /** The files the request names, found and checked; their names as the command is told them. */
  async #inputs(context: MediaCallContext, request: MediaRequest): Promise<{ list: MediaCommandInput[]; audio?: MediaInputFile }> {
    if (request.kind === 'transcript') {
      const file = await context.input(request.audio);
      if (!file.mime.startsWith('audio/') && !file.mime.startsWith('video/')) throw new MediaFailure('invalid_request', `audio: ${request.audio} is ${file.mime}, not a recording.`);
      if (file.bytes > MEDIA_MAX_TRANSCRIPT_BYTES) throw new MediaFailure('invalid_request', `audio: the recording is ${file.bytes} bytes, more than ${MEDIA_MAX_TRANSCRIPT_BYTES >> 20} MiB (${MEDIA_MAX_TRANSCRIPT_BYTES} bytes).`, { fix: 'Cut it into parts and transcribe each.' });
      return { list: [{ name: 'audio', path: file.path, mime: file.mime }], audio: file };
    }
    if (request.kind === 'image' && request.references?.length) {
      const list: MediaCommandInput[] = [];
      for (const [i, ref] of request.references.entries()) {
        const file = await context.input(ref);
        if (!file.mime.startsWith('image/')) throw new MediaFailure('invalid_request', `references[${i}]: ${ref} is ${file.mime}, not a picture.`);
        if (file.bytes > MEDIA_MAX_REFERENCE_BYTES) throw new MediaFailure('invalid_request', `references[${i}]: the picture is more than ${MEDIA_MAX_REFERENCE_BYTES / 1e6} MB.`);
        list.push({ name: `reference-${i + 1}`, path: file.path, mime: file.mime });
      }
      return { list };
    }
    if (isClipRequest(request)) return { list: await clipInputs(request, (ref) => context.input(ref)) };
    return { list: [] };
  }

  /** The request as the command gets it: files by their input names. */
  #named(request: MediaRequest, inputs: { list: MediaCommandInput[] }): MediaRequest {
    if (request.kind === 'transcript') return { ...request, audio: 'audio' };
    if (request.kind === 'image' && request.references?.length) return { ...request, references: inputs.list.map((i) => i.name) };
    if (isClipRequest(request)) return namedClip(request);
    return request;
  }

  /** A file the command made, read and measured (inside its run folder only). */
  #made(file: MediaCommandFile, dir: string, want: 'audio' | 'image' | 'video'): { path: string; mime: string; bytes: Buffer; dur?: number; w?: number; h?: number } {
    if (!isRecord(file) || typeof file.path !== 'string' || !file.path) throw new MediaFailure('upstream_error', 'The source answered a file without a path.');
    const named = resolve(dir, file.path);
    const rel = relative(dir, named);
    const check = (path: string) => {
      if (!path.startsWith(dir + sep)) throw new MediaFailure('upstream_error', 'The source answered a file outside its folder; it is not used.');
    };
    check(named);
    let path: string;
    let bytes: Buffer;
    try {
      path = realpathSync(named);
      check(path);
      if (!statSync(path).isFile()) throw new Error('not a file');
      bytes = readFileSync(path);
    } catch (error) {
      if (error instanceof MediaFailure) throw error;
      throw new MediaFailure('upstream_error', `The source answered a file it did not write (${rel}).`);
    }
    if (!bytes.length) throw new MediaFailure('upstream_error', `The source wrote an empty file (${rel}).`);
    const fromPath = mediaTypeOf(path, bytes);
    const declared = typeof file.mime === 'string' && file.mime.startsWith(`${want}/`) ? file.mime : fromPath;
    const mime = mediaContentType(bytes, fromPath.startsWith(`${want}/`) ? fromPath : declared);
    if (!mime.startsWith(`${want}/`)) throw new MediaFailure('upstream_error', `The source wrote ${mime} where ${want === 'audio' ? 'audio' : want === 'video' ? 'a video' : 'a picture'} was asked for.`);
    const suffix = mediaExtension(mime);
    if (mime !== fromPath && suffix !== 'bin' && !path.toLowerCase().endsWith(`.${suffix}`)) {
      // Upload actions may infer the type from the path alone. Keep the original for any other result using it.
      path = join(dir, `${want}-${randomBytes(6).toString('hex')}.${suffix}`);
      writeFileSync(path, bytes, { flag: 'wx' });
    }
    const measured = mediaMetadata(bytes, mime);
    return {
      path,
      mime,
      bytes,
      ...(measured.dur !== undefined ? { dur: measured.dur } : typeof file.dur === 'number' && file.dur >= 0 ? { dur: file.dur } : {}),
      ...(measured.w !== undefined ? { w: measured.w } : typeof file.w === 'number' ? { w: file.w } : {}),
      ...(measured.h !== undefined ? { h: measured.h } : typeof file.h === 'number' ? { h: file.h } : {}),
    };
  }

  async #finish(
    context: MediaCallContext,
    request: MediaRequest,
    inputs: { audio?: MediaInputFile },
    answer: unknown,
    dir: string,
    description: MediaSourceDescription,
    source: { name: string; key?: string },
  ): Promise<MediaResult> {
    if (!isRecord(answer)) throw new MediaFailure('upstream_error', `${description.label} answered something that is not a result.`);
    const result = answer as MediaCommandResult;
    const model = typeof result.model === 'string' && result.model ? result.model.slice(0, 120) : description.label;
    /** How a stored file was made, kept by the caller (never the key: it is taken out of every text). */
    const keep = (ref: string, made: { voice?: string; line?: number }): void => {
      if (!context.provenance || request.kind === 'transcript') return;
      try {
        const at = new Date(this.#now()).toISOString();
        const record = mediaProvenanceFor(request, { source: description.label, name: source.name, model, ...made }, context.by ?? 'agent', at);
        context.provenance(ref, source.key ? (JSON.parse(scrubKey(JSON.stringify(record), source.key)) as MediaProvenance) : record);
      } catch (error) {
        this.#o.log(`media ${source.name}: the provenance of ${ref} could not be kept: ${(error as Error)?.message ?? error}`);
      }
    };
    if (request.kind === 'speech') {
      const clips: SpeechClip[] = [];
      for (const file of Array.isArray(result.files) ? result.files : []) {
        const made = this.#made(file, dir, 'audio');
        const n = typeof file.n === 'number' && Number.isInteger(file.n) && file.n >= 1 && file.n <= request.lines.length ? file.n : clips.length + 1;
        const ref = await context.store({ path: made.path, mime: made.mime, name: `line-${String(n).padStart(3, '0')}.${mediaExtension(made.mime)}` });
        const words = Array.isArray(file.words) && request.timestamps !== 'none' ? file.words.filter((w) => isRecord(w) && typeof w.text === 'string' && typeof w.start === 'number' && typeof w.end === 'number') : undefined;
        clips.push({ n, ref, mime: made.mime, dur: made.dur ?? 0, bytes: made.bytes.length, ...(words?.length ? { words } : {}) });
        keep(ref, { line: n, ...(typeof result.voice === 'string' && result.voice ? { voice: result.voice } : {}) });
      }
      clips.sort((a, b) => a.n - b.n);
      const failed = Array.isArray(result.failed)
        ? result.failed.filter((f) => isRecord(f) && typeof f.n === 'number').map((f) => ({ n: f.n, code: String(f.code ?? 'upstream_error').slice(0, 40), message: String(f.message ?? '').slice(0, 500) }))
        : [];
      if (!clips.length) throw new MediaFailure('upstream_error', failed[0]?.message ? `${description.label}: ${failed[0].message}` : `${description.label} made no audio.`);
      const out: SpeechResult = { clips, model, voice: typeof result.voice === 'string' ? result.voice : (request.voice ?? '') };
      if (failed.length) out.failed = failed;
      return out;
    }
    if (isClipRequest(request)) {
      return finishClips(request, result, { label: description.label, model, made: (file, want) => this.#made(file, dir, want), store: (file) => context.store(file), keep: (ref) => keep(ref, {}) });
    }
    if (request.kind === 'transcript') {
      const text = typeof result.text === 'string' ? result.text : '';
      const dur = inputs.audio ? (audioSeconds(readFileSync(inputs.audio.path), inputs.audio.mime) ?? undefined) : undefined;
      let segments = Array.isArray(result.segments)
        ? result.segments.filter((s) => isRecord(s) && typeof s.text === 'string' && typeof s.start === 'number' && typeof s.end === 'number')
        : [];
      if (!segments.length && text.trim()) segments = [{ start: 0, end: dur ?? 0, text: text.trim() }];
      if (request.granularity !== 'word') segments = segments.map(({ words: _words, ...rest }) => rest);
      const out: TranscriptResult = { text, segments, model, ...(typeof result.language === 'string' ? { language: result.language } : {}), ...(dur !== undefined ? { dur } : {}) };
      return out;
    }
    const images: MediaImage[] = [];
    for (const [i, file] of (Array.isArray(result.files) ? result.files : []).entries()) {
      const made = this.#made(file, dir, 'image');
      const ref = await context.store({ path: made.path, mime: made.mime, name: `image-${i + 1}.${mediaExtension(made.mime)}` });
      images.push({ ref, mime: made.mime, w: made.w ?? 0, h: made.h ?? 0, bytes: made.bytes.length });
      keep(ref, {});
    }
    if (!images.length) throw new MediaFailure('upstream_error', `${description.label} made no picture.`);
    const out: ImageResult = { images, model, ...(typeof result.revisedPrompt === 'string' && result.revisedPrompt ? { revisedPrompt: result.revisedPrompt.slice(0, 4000) } : {}) };
    return out;
  }

  /** What a call is counted in: characters said, seconds heard or made (music, sound effects, video too), pictures made, a video's pixels. */
  #units(request: MediaRequest, result: MediaResult, inputs: { audio?: MediaInputFile }): MediaUnits {
    if (isClipRequest(request)) return clipUnits(result as ClipResult);
    if (request.kind === 'speech') {
      const speech = result as SpeechResult;
      const said = new Set(speech.clips.map((c) => c.n));
      const chars = speechChars({ ...request, lines: request.lines.filter((_, i) => said.has(i + 1)) });
      return { chars, seconds: Math.round(speech.clips.reduce((sum, c) => sum + c.dur, 0) * 100) / 100 };
    }
    if (request.kind === 'transcript') {
      const dur = (result as TranscriptResult).dur;
      return dur !== undefined ? { seconds: dur } : inputs.audio ? { seconds: 0 } : {};
    }
    return { images: (result as ImageResult).images.length };
  }

  // ---- the person's routes -------------------------------------------------------------------------------------------

  /** `media.list`. */
  async list(): Promise<MediaListResponse> {
    const config = this.#config();
    const providers = await this.providers();
    const labels = new Map(providers.map((p) => [p.provider, p.label]));
    const kinds = this.kindStates(config);
    const suggestions: MediaSuggestion[] = [];
    for (const state of kinds) {
      if (state.source) continue;
      for (const provider of providers) {
        if (!provider.kinds.includes(state.kind)) continue;
        const env = provider.keyEnv.find((name) => !!this.#env[name]);
        if (env) suggestions.push({ kind: state.kind, provider: provider.provider, env, label: provider.label });
      }
    }
    const connected = this.#adapters();
    const apps: MediaSourceView[] = [...this.#seen.entries()].map(([harness, seen]) => {
      const live = connected.find((a) => a.harness === harness);
      const caps = live?.caps ?? seen.caps;
      return {
        name: mediaHarnessRef(harness),
        label: live?.title ?? seen.title,
        kinds: adapterMediaKinds(caps),
        hasKey: false,
        remote: caps.remote !== false,
        harness,
        available: !!live,
        ...(live ? {} : { reason: `${seen.title} is not connected.` }),
        caps,
      };
    });
    return {
      sources: [...Object.entries(config.sources).map(([name, source]) => this.#withToolState(mediaSourceView(name, source, this.#env, source.provider ? labels.get(source.provider) : undefined), source)), ...apps],
      default: { ...config.default },
      limits: mediaLimitsOf(config),
      prefer: mediaPrefersOf(config),
      kinds,
      providers,
      suggestions,
      package: providersState(this.#env),
    };
  }

  /** A tool source's view with whether it answers now, as far as can be told without starting its connector. */
  #withToolState(view: MediaSourceView, source: MediaSourceConfig): MediaSourceView {
    if (!source.tool) return view;
    const problem = toolSourceProblem(source, this.#o.tools, 'status');
    return { ...view, available: !problem, ...(problem ? { reason: problem } : {}) };
  }

  /** `media.tools`: the connectors and their tools a source can bind (each with the shipped mappings for its name), and those mappings. */
  async toolList(request: Partial<MediaToolsRequest>): Promise<MediaToolsResponse> {
    const only = typeof request.server === 'string' && request.server ? request.server : undefined;
    const servers = this.#o.tools ? await this.#o.tools.servers(only) : [];
    return {
      servers: servers.map((server) => ({
        ...server,
        tools: server.tools.map((tool) => {
          const presets = mediaToolPresetsFor(tool.name).map((p) => p.name);
          return { name: tool.name, ...(tool.description ? { description: tool.description.slice(0, 300) } : {}), ...(presets.length ? { presets } : {}) };
        }),
      })),
      presets: MEDIA_TOOL_PRESETS.map(mediaToolPresetInfo),
    };
  }

  /** `media.test` of a source that binds a tool: one short real call of the tool, its answer shown (nothing kept, no usage counted). */
  async #testTool(name: string, source: MediaSourceConfig, kind: MediaKind, request: Partial<MediaTestRequest>, description: MediaSourceDescription): Promise<MediaTestResult> {
    const dir = realpathSync(mkdtempSync(join(this.#o.tmpRoot ?? tmpdir(), 'open-artifacts-media-')));
    try {
      const text = typeof request.text === 'string' && request.text.trim() ? request.text.trim().slice(0, 300) : 'This is a test of the speech source.';
      const asked: MediaRequest =
        kind === 'speech'
          ? { kind, lines: [{ text }], ...(typeof request.voice === 'string' && request.voice ? { voice: request.voice } : {}), format: 'mp3', timestamps: 'none' }
          : kind === 'image'
            ? { kind, prompt: 'A small red circle centered on a plain white background.', quality: 'draft', count: 1 }
            : kind === 'music'
              ? { kind, prompt: 'A calm, short piano phrase.', seconds: Math.max(3, description.music?.seconds?.min ?? 3) }
              : kind === 'sfx'
                ? { kind, prompt: 'One soft click.', seconds: Math.max(1, description.sfx?.seconds?.min ?? 1) }
                : { kind: 'transcript', audio: 'audio' };
      const inputs: MediaCommandInput[] = [];
      if (kind === 'transcript') {
        const path = join(dir, 'test-input.wav');
        writeFileSync(path, silentWav());
        inputs.push({ name: 'audio', path, mime: 'audio/wav' });
      }
      const answer = await runToolSource({
        name,
        config: source,
        request: asked,
        inputs,
        dir,
        host: this.#o.tools,
        signal: AbortSignal.timeout(TEST_TIMEOUT_MS + 5_000),
        timeoutMs: TEST_TIMEOUT_MS,
        label: description.label,
        ...(this.#o.toolFetch ? { fetch: this.#o.toolFetch } : {}),
      });
      const model = answer.model;
      if (kind === 'transcript') return { ok: true, message: `${description.label} answered.`, text: (answer.text ?? '').slice(0, 2000), ...(model ? { model } : {}) };
      const file = answer.files?.[0];
      if (!file) return { ok: false, message: answer.failed?.[0]?.message ?? `${description.label} made nothing.` };
      const made = this.#made(file, dir, kind === 'image' ? 'image' : 'audio');
      const inline = made.bytes.length <= TEST_INLINE_MAX ? `data:${made.mime};base64,${made.bytes.toString('base64')}` : undefined;
      if (kind === 'speech' || kind === 'music' || kind === 'sfx') {
        const did = kind === 'speech' ? 'spoke' : kind === 'music' ? 'made music' : 'made a sound';
        return { ok: true, message: `${description.label} ${did}.`, ...(model ? { model } : {}), ...(inline ? { audio: inline } : {}), ...(made.dur !== undefined ? { dur: made.dur } : {}) };
      }
      return { ok: true, message: `${description.label} drew a picture${made.w ? ` (${made.w}×${made.h})` : ''}.`, ...(model ? { model } : {}), ...(inline ? { image: inline } : {}) };
    } finally {
      await removeRunFolder(dir);
    }
  }

  #write(media: MediaConfig): void {
    if (this.#o.modelsFile) writeMedia(media, this.#o.modelsFile);
    else writeMedia(media);
    this.#described.clear();
  }

  /** `media.set`: answers the list as it is after, and what was done in words (for the audit line). */
  async set(request: Partial<MediaSetRequest>): Promise<{ list: MediaListResponse; said: string[] }> {
    const change = applyMediaSet(this.#config(), request, (harness) => this.harnessKinds(harness));
    this.#write(change.media);
    return { list: await this.list(), said: change.said };
  }

  /** `media.remove`. */
  async remove(request: Partial<MediaRemoveRequest>): Promise<{ list: MediaListResponse; said: string[] }> {
    const name = mediaSourceName(request.name);
    const next = removeMediaSource(this.#config(), name);
    if (!next) throw new OpenArtifactsError('not_found', `No media source ${name}.`);
    this.#write(next);
    return { list: await this.list(), said: [`removed the media source ${name}`] };
  }

  /** The source a test or a description is about: an unsaved one (with the saved key of its name), or a saved one. */
  #sourceFor(request: { name?: unknown; source?: unknown }): { name: string; source: MediaSourceConfig } {
    const config = this.#config();
    if (request.source !== undefined) {
      const source = mediaSourceFrom(request.source);
      const name = typeof request.name === 'string' && request.name ? mediaSourceName(request.name) : 'new-source';
      const before = config.sources[name];
      const sent = request.source as Record<string, unknown>;
      if (!('apiKey' in sent) && !source.tool && before?.apiKey && before.provider === source.provider && before.baseUrl === source.baseUrl) source.apiKey = before.apiKey;
      return { name, source };
    }
    const name = mediaSourceName(request.name);
    const source = config.sources[name];
    if (!source) throw new OpenArtifactsError('not_found', `No media source ${name}.`);
    return { name, source };
  }

  /** `media.describe`: what a source says it can do, asked now. */
  async describeSource(request: Partial<MediaDescribeRequest>): Promise<MediaDescribeResult> {
    const { name, source } = this.#sourceFor(request);
    try {
      return { ok: true, description: await this.describe(name, source, { fresh: true }) };
    } catch (error) {
      return { ok: false, message: error instanceof Error ? error.message : String(error) };
    }
  }

  /** `media.test`: one short real call, its answer shown to the person (nothing is kept, no usage is counted). */
  async test(request: Partial<MediaTestRequest>): Promise<MediaTestResult> {
    const kind = request.kind;
    if (!kind || !MEDIA_KINDS.includes(kind)) throw new OpenArtifactsError('invalid_argument', `kind: one of ${MEDIA_KINDS.join(', ')}.`);
    const { name, source } = this.#sourceFor(request);
    if (!source.kinds.includes(kind)) return { ok: false, message: `${name} is not set to answer ${kind}.` };
    const key = mediaKeyOf(source, this.#env);
    try {
      const description = await this.describe(name, source, { fresh: true });
      // A test clip of video would take minutes and cost more than the rest: the source is asked what it can do, no more.
      if (kind === 'video') return { ok: true, message: `${description.label} answers video. No test clip is made (one takes minutes and costs money); the first call is the test.` };
      if (source.tool) return await this.#testTool(name, source, kind, request, description);
      const program = await this.#program(source);
      const text = typeof request.text === 'string' && request.text.trim() ? request.text.trim().slice(0, 300) : 'This is a test of the speech source.';
      const asked: MediaRequest =
        kind === 'speech'
          ? { kind, lines: [{ text }], ...(typeof request.voice === 'string' && request.voice ? { voice: request.voice } : {}), format: 'mp3', timestamps: 'none' }
          : kind === 'image'
            ? { kind, prompt: 'A small red circle centered on a plain white background.', quality: 'draft', count: 1 }
            : kind === 'music'
              ? { kind, prompt: 'A calm, short piano phrase.', seconds: Math.max(3, description.music?.seconds?.min ?? 3) }
              : kind === 'sfx'
                ? { kind, prompt: 'One soft click.', seconds: Math.max(1, description.sfx?.seconds?.min ?? 1) }
                : { kind, audio: 'audio' };
      return await runMediaCommand<MediaTestResult>({
        program,
        verb: MEDIA_COMMAND.run,
        input: (outDir) => {
          const inputs: MediaCommandInput[] = [];
          if (kind === 'transcript') {
            const path = join(outDir, 'test-input.wav');
            writeFileSync(path, silentWav());
            inputs.push({ name: 'audio', path, mime: 'audio/wav' });
          }
          return { v: MEDIA_COMMAND.version, kind, request: asked, options: {}, inputs, outDir, config: mediaSettingsOf(source) } satisfies MediaCommandRequest;
        },
        ...(key ? { key } : {}),
        env: this.#env,
        timeoutMs: TEST_TIMEOUT_MS,
        signal: AbortSignal.timeout(TEST_TIMEOUT_MS + 5_000),
        label: description.label,
        ...(this.#o.tmpRoot ? { tmpRoot: this.#o.tmpRoot } : {}),
        stderr: (line) => this.#o.log(`media ${name} test: ${line.slice(-1000)}`),
        use: (answer, dir) => {
          const result = (isRecord(answer) ? answer : {}) as MediaCommandResult;
          const model = typeof result.model === 'string' ? result.model : undefined;
          if (kind === 'transcript') {
            return { ok: true, message: `${description.label} answered.`, text: typeof result.text === 'string' ? result.text.slice(0, 2000) : '', ...(model ? { model } : {}) };
          }
          const file = Array.isArray(result.files) ? result.files[0] : undefined;
          if (!file) {
            const failed = Array.isArray(result.failed) ? result.failed[0] : undefined;
            return { ok: false, message: failed?.message ? scrubKey(String(failed.message), key) : `${description.label} made nothing.` };
          }
          const made = this.#made(file, dir, kind === 'image' ? 'image' : 'audio');
          const inline = made.bytes.length <= TEST_INLINE_MAX ? `data:${made.mime};base64,${made.bytes.toString('base64')}` : undefined;
          if (kind === 'speech' || kind === 'music' || kind === 'sfx') {
            const did = kind === 'speech' ? 'spoke' : kind === 'music' ? 'made music' : 'made a sound';
            return { ok: true, message: `${description.label} ${did}.`, ...(model ? { model } : {}), ...(inline ? { audio: inline } : {}), ...(made.dur !== undefined ? { dur: made.dur } : {}) };
          }
          return { ok: true, message: `${description.label} drew a picture${made.w ? ` (${made.w}×${made.h})` : ''}.`, ...(model ? { model } : {}), ...(inline ? { image: inline } : {}) };
        },
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (error instanceof MediaFailure && error.detail) this.#o.log(`media ${name} test ${error.code}: ${scrubKey(error.detail, key).slice(-1000)}`);
      return { ok: false, message: scrubKey(message, key) };
    }
  }

  /** `media.install`: the provider package downloaded now. */
  async install(): Promise<MediaInstallResult> {
    await installProviders(this.#env);
    this.#catalog = null;
    return { package: providersState(this.#env) };
  }

  /** Whether a source set up for some kind sends what it is given off this computer (Artifact's `openWorldHint`). */
  anyRemote(): boolean {
    const config = this.#config();
    if (this.#adapters().some((a) => a.caps.remote !== false)) return true;
    return MEDIA_KINDS.some((kind) => {
      const name = config.default?.[kind];
      if (name && mediaHarnessOf(name)) return true;
      const source = name ? config.sources[name] : undefined;
      if (!source) return false;
      const described = [...this.#described.entries()].find(([key]) => key.startsWith(`${name}\n`))?.[1].description;
      return described?.remote ?? remoteOf(source);
    });
  }

  /** The hourly limit of a kind (for messages). */
  limitOf(kind: MediaKind): number {
    return mediaLimitsOf(this.#config())[kind] ?? MEDIA_DEFAULT_PER_ARTIFACT_PER_HOUR;
  }
}
