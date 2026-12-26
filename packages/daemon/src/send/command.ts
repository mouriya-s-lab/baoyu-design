/**
 * Sending with a program of the person's: `<program> [args] describe` says what it takes, `<program> [args] run` sends
 * one document, its request on standard input and its answer on standard output as JSON lines (`SEND_COMMAND` in the
 * protocol). It runs as a media source's command does (`media/command.ts`): no shell, a new empty folder, a short list
 * of environment variables, a process group of its own that a cancel or the time limit ends whole. The key is in
 * `OPEN_ARTIFACTS_SEND_KEY` only. To the send service it is a {@link SendProvider} like any other.
 */

import {
  isSendFormat,
  SEND_COMMAND,
  SEND_ERROR_CODES,
  SEND_FORMATS,
  SEND_KEY_ENV,
  type ArticleOptions,
  type SendChoice,
  type SendCommandDescription,
  type SendCommandRequest,
  type SendErrorCode,
  type SendField,
  type SendResult,
  type SendTargetConfig,
} from '@openartifactsai/protocol';
import { CHILD_ENV, childEnv, PROGRAM_OUTPUT_MB, programOf, runProgram, type ProgramEnd } from '../media/command.ts';
import { placeName } from '../person-step.ts';
import { sendNotesOf } from './files.ts';
import { SendFailure, type SendContext, type SendJob, type SendOutcome, type SendProvider } from './provider.ts';

/** How long a program may take to say what it takes. */
const DESCRIBE_LIMIT_MS = 15_000;
/** How long one send may take, whatever it goes through; the send service ends it then. */
export const SEND_LIMIT_MS = 10 * 60_000;

/** What a program is told besides what every provider is. */
export interface ProgramSendContext extends SendContext {
  artifact?: string;
  tab?: string;
  /** Its own words for where it is. */
  words?(step: string | undefined, done?: number, total?: number): void;
}

export interface SendProgramOptions {
  /** The daemon's environment, of which it gets a few variables. */
  env?: NodeJS.ProcessEnv;
  tmpRoot?: string;
  limitMs?: number;
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const line = (value: unknown, max: number): string | undefined => (typeof value === 'string' && value.trim() ? value.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, max) : undefined);
const count = (value: unknown): number | undefined => (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined);
/** Only an address a browser opens as a page: what a program or a service answers becomes a link. */
export const webAddress = (value: unknown): string | undefined => {
  if (typeof value !== 'string' || value.length > 4096) return undefined;
  try {
    return /^https?:$/.test(new URL(value).protocol) ? value : undefined;
  } catch {
    return undefined;
  }
};

const FIELD_TYPES: readonly SendField['type'][] = ['text', 'textarea', 'picture', 'switch', 'choice'];
const PICTURE_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];
/** How an article is made for a program that does not say. */
const ARTICLE_DEFAULTS: ArticleOptions = { pictures: { types: PICTURE_TYPES }, links: 'keep' };

/** What a program says of itself, checked; throws with what is wrong, for the person who writes it. */
export function sendDescriptionOf(value: unknown): SendCommandDescription {
  const wrong = (what: string): SendFailure => new SendFailure('upstream_error', `The program's description is wrong: ${what}`, { fix: 'Correct what it answers to describe.' });
  if (!isRecord(value)) throw wrong('an object is needed.');
  const out: SendCommandDescription = {};
  if (value.label !== undefined) out.label = line(value.label, 80) ?? '';
  if (!out.label) delete out.label;
  if (value.format !== undefined) {
    if (!isSendFormat(value.format)) throw wrong(`format: ${SEND_FORMATS.join(', ')}.`);
    out.format = value.format;
  }
  if (value.article !== undefined) {
    const pictures = isRecord(value.article) ? value.article.pictures : undefined;
    const links = isRecord(value.article) ? value.article.links : undefined;
    const types = isRecord(pictures) && Array.isArray(pictures.types) ? PICTURE_TYPES.filter((type) => (pictures.types as unknown[]).includes(type)) : [];
    if (!isRecord(pictures) || !types.length) throw wrong(`article.pictures.types: some of ${PICTURE_TYPES.join(', ')}.`);
    if (links !== undefined && links !== 'notes' && links !== 'keep') throw wrong('article.links: notes or keep.');
    for (const limit of ['maxBytes', 'maxWidth'] as const) if (pictures[limit] !== undefined && !(count(pictures[limit]) ?? 0)) throw wrong(`article.pictures.${limit}: a number above 0.`);
    out.article = {
      pictures: { types, ...(pictures.maxBytes !== undefined ? { maxBytes: Math.floor(pictures.maxBytes as number) } : {}), ...(pictures.maxWidth !== undefined ? { maxWidth: Math.floor(pictures.maxWidth as number) } : {}) },
      links: links ?? 'keep',
    };
  }
  if (value.titleMax !== undefined) {
    if (!(count(value.titleMax) ?? 0)) throw wrong('titleMax: a number above 0.');
    out.titleMax = Math.floor(value.titleMax as number);
  }
  for (const [name, values] of [['update', ['replace', 'none']], ['leaves', ['draft', 'document']]] as const) {
    if (value[name] !== undefined && !(values as readonly unknown[]).includes(value[name])) throw wrong(`${name}: ${values.join(' or ')}.`);
  }
  if (value.update !== undefined) out.update = value.update as 'replace' | 'none';
  if (value.leaves !== undefined) out.leaves = value.leaves as 'draft' | 'document';
  if (value.fields !== undefined) {
    if (!Array.isArray(value.fields) || value.fields.length > 40) throw wrong('fields: a list of up to 40.');
    out.fields = value.fields.map((field: unknown, i): SendField => {
      const at = `fields[${i}]`;
      if (!isRecord(field)) throw wrong(`${at}: an object.`);
      const name = field.name;
      if (typeof name !== 'string' || !/^[A-Za-z][A-Za-z0-9_-]{0,39}$/.test(name)) throw wrong(`${at}.name: letters, digits, dash and underscore, a letter first (up to 40).`);
      if (name === 'title') throw wrong(`${at}.name: every send has a title already.`);
      if ((value.fields as { name?: unknown }[]).findIndex((other) => other?.name === name) !== i) throw wrong(`${at}.name: ${name} is there twice.`);
      const type = field.type ?? 'text';
      if (!FIELD_TYPES.includes(type as SendField['type'])) throw wrong(`${at}.type: ${FIELD_TYPES.join(', ')}.`);
      const choices = Array.isArray(field.choices)
        ? field.choices.slice(0, 100).flatMap((choice: unknown): SendChoice[] => (isRecord(choice) && line(choice.id, 200) ? [{ id: String(choice.id), label: line(choice.label, 200) ?? String(choice.id) }] : []))
        : [];
      if (type === 'choice' && !choices.length) throw wrong(`${at}.choices: at least one {"id", "label"}.`);
      const help = line(field.help, 500);
      const maxLength = count(field.maxLength);
      return {
        name,
        label: line(field.label, 80) ?? name,
        type: type as SendField['type'],
        ...(field.required === true ? { required: true } : {}),
        ...(maxLength ? { maxLength: Math.floor(maxLength) } : {}),
        ...(help ? { help } : {}),
        ...(type === 'choice' ? { choices } : {}),
      };
    });
  }
  return out;
}

/** What a program answered, or the failure it ended with. */
function answerOf(end: ProgramEnd, what: { label: string; limitMs: number; log(line: string): void }): unknown {
  const { answer, outcome, stderr } = end;
  const { label } = what;
  if (stderr) what.log(`${label} said: ${stderr.slice(-2000)}`);
  if (outcome.reason === 'aborted') throw new SendFailure('cancelled', 'The send was cancelled.');
  if (outcome.reason === 'timeout') throw new SendFailure('timeout', `${label} took longer than ${Math.round(what.limitMs / 1000)} seconds; it was stopped.`);
  if (outcome.reason === 'overflow') throw new SendFailure('upstream_error', `${label} wrote more than ${PROGRAM_OUTPUT_MB} MB to its standard output; it was stopped.`);
  if (outcome.reason === 'spawn_error') {
    throw new SendFailure('upstream_error', `${label} could not be started.`, { fix: `Check the program's path in ${placeName('settings', 'Settings → Send targets')}.`, ...(outcome.error ? { log: outcome.error.message } : {}) });
  }
  if (answer?.error !== undefined) {
    const error = isRecord(answer.error) ? answer.error : {};
    const code = (SEND_ERROR_CODES as readonly unknown[]).includes(error.code) ? (error.code as SendErrorCode) : 'upstream_error';
    const fix = line(error.fix, 500);
    throw new SendFailure(code, line(error.message, 1000) ?? `${label} failed.`, fix ? { fix } : {});
  }
  if (answer?.result === undefined) {
    throw new SendFailure('upstream_error', `${label} ${outcome.code !== null ? `ended with code ${outcome.code}` : `ended (${outcome.signal ?? 'no code'})`} without an answer.`, { fix: 'What it wrote to its standard error is in logs/daemon.log in the Open Artifacts home folder.' });
  }
  return answer.result;
}

/** Asks a program what it takes. */
export async function describeSendProgram(target: SendTargetConfig, ctx: Pick<SendContext, 'settings' | 'secrets' | 'signal' | 'log'>, options: SendProgramOptions = {}): Promise<SendCommandDescription> {
  const limitMs = options.limitMs ?? DESCRIBE_LIMIT_MS;
  const label = target.label ?? 'The program';
  return sendDescriptionOf(
    await run(target, ctx, options, {
      verb: SEND_COMMAND.describe,
      limitMs,
      input: { v: SEND_COMMAND.version, config: ctx.settings },
      label,
    }),
  );
}

function run(
  target: SendTargetConfig,
  ctx: Pick<SendContext, 'secrets' | 'signal' | 'log'>,
  options: SendProgramOptions,
  what: { verb: string; limitMs: number; input: unknown; label: string; onProgress?(progress: unknown): void },
): Promise<unknown> {
  const env = options.env ?? process.env;
  const key = ctx.secrets.key;
  const program = programOf(target.command!, env.HOME || env.USERPROFILE || undefined);
  return runProgram({
    program,
    verb: what.verb,
    lines: what.verb === SEND_COMMAND.run,
    input: () => what.input,
    ...(key ? { key } : {}),
    env: childEnv(env, CHILD_ENV, { name: SEND_KEY_ENV, value: key }, program.node === true),
    timeoutMs: what.limitMs,
    signal: ctx.signal,
    folder: 'open-artifacts-send-program-',
    ...(options.tmpRoot ? { tmpRoot: options.tmpRoot } : {}),
    ...(what.onProgress ? { onProgress: what.onProgress } : {}),
    use: (end) => answerOf(end, { label: what.label, limitMs: what.limitMs, log: ctx.log }),
  });
}

/** What a program takes and leaves, from its target and from what it says of itself (`null` when it has not said). */
export function programInfo(name: string, target: SendTargetConfig, description: SendCommandDescription | null): SendProvider['info'] {
  const format = target.format ?? description?.format ?? 'markdown';
  return {
    id: 'command',
    label: target.label ?? description?.label ?? name,
    format,
    ...(format === 'article' ? { article: description?.article ?? ARTICLE_DEFAULTS } : {}),
    ...(description?.titleMax ? { titleMax: description.titleMax } : {}),
    settings: [],
    fields: description?.fields ?? [],
    update: description?.update ?? 'none',
    leaves: description?.leaves ?? 'document',
  };
}

/** A program of the person's as a provider. */
export function sendProgram(name: string, target: SendTargetConfig, description: SendCommandDescription | null, options: SendProgramOptions = {}): SendProvider {
  const info = programInfo(name, target, description);
  return {
    info,
    async test(ctx) {
      await describeSendProgram(target, ctx, options);
    },
    async deliver(job: SendJob, ctx: ProgramSendContext): Promise<SendOutcome> {
      const request: SendCommandRequest = {
        v: SEND_COMMAND.version,
        config: ctx.settings,
        doc: { title: job.title, language: job.language, artifact: ctx.artifact ?? '', ...(ctx.tab ? { tab: ctx.tab } : {}) },
        file: { path: job.file.path, mime: job.file.mime, format: job.format },
        ...(job.article ? { pictures: job.article.pictures.map(({ file: _, ...picture }) => picture) } : {}),
        fields: { ...job.fields, ...Object.fromEntries(Object.entries(job.pictures).map(([field, picture]) => [field, picture.path])) },
        previous: job.previous ? { id: job.previous.id, ...(job.previous.url ? { url: job.previous.url } : {}) } : null,
      };
      const answer = await run(target, ctx, options, {
        verb: SEND_COMMAND.run,
        // The send's own limit ends it first, with everything else it does; this one is for a caller without it.
        limitMs: options.limitMs ?? SEND_LIMIT_MS + 60_000,
        input: request,
        label: info.label,
        onProgress: (progress) => {
          const step = isRecord(progress) ? progress : {};
          ctx.words?.(line(step.step, 200), count(step.done), count(step.total));
        },
      });
      const result = isRecord(answer) ? answer : {};
      const url = webAddress(result.url);
      const states: readonly SendResult['state'][] = ['draft', 'created', 'updated'];
      return {
        state: states.find((state) => state === result.state) ?? (job.previous ? 'updated' : info.leaves === 'draft' ? 'draft' : 'created'),
        // A program that answers no id cannot be asked to replace it: the next send makes a new one.
        remote: { id: typeof result.id === 'number' ? String(result.id) : line(result.id, 2000) ?? '', ...(url ? { url } : {}) },
        notes: sendNotesOf(result.notes),
      };
    },
  };
}
