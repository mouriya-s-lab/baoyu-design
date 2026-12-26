/**
 * `open-artifacts sync …` and `open-artifacts pull <link>`: the local copies of published artifacts from the command
 * line.
 *
 *   sync [--json]                                        every local copy; a line for each that had something to do
 *   sync <artifact id|url>… [--json]                     these, whatever there is to do
 *   sync <artifact> [--mine <path>] [--site <path>] [--both <path>]   answers conflicts, then syncs (path `all`: the rest)
 *   sync <artifact>… --live | --local                    edits it on its site, or on this computer
 *   pull <link> [--json]                                 a copy here of one of the person's own artifacts on a site
 *
 * `sync` ends with exit code 1 when a conflict waits for an answer or a sync failed.
 */

import { OpenArtifactsError, REPLICA_ROUTES, type ArtifactView, type ConflictAnswer, type ConflictChoice, type ReplicaMode, type ReplicaSide, type ReplicaStatus, type ReplicaSyncResult, type ReplicaVersionText } from '@openartifactsai/protocol';
import { count, type ShareCommandIo } from './cli-share.ts';
import { conflictWords, modeText, shortened, syncText, syncUnsettled } from './replica-text.ts';
import { partOf } from './replica/parts.ts';

/** What the command line gives this module. */
export type SyncCommandIo = Pick<ShareCommandIo, 'args' | 'out' | 'say' | 'call'>;

export const SYNC_USAGE = `open-artifacts sync [<id|url>…] [--live | --local] [--json]   join this computer's copies of published artifacts with
                                                     their sites now (no id: every copy, a line for each that had
                                                     something to do); --live: edit it on its site from now on,
                                                     --local: on this computer; exits 1 when one waits or failed
open-artifacts sync <id|url> [--mine <path>] [--site <path>] [--both <path>]   say which version a file that changed on
                                                     both sides takes: the one here, the site's, or both; the path
                                                     all answers every one that is left
open-artifacts pull <link> [--json]                  a copy on this computer of an artifact of yours on a site you are
                                                     signed in to (another computer's), from its address there`;

const SHORT = 'sync [<artifact id|url>…] [--mine <path>] [--site <path>] [--both <path>] [--live | --local] [--json]';

/** How many artifacts sync at a time when all of them do. */
const AT_ONCE = 3;

const usage = (text: string): OpenArtifactsError => new OpenArtifactsError('invalid_argument', text);

/** `--help`: prints how both commands are written. */
function asksHelp(io: SyncCommandIo): boolean {
  if (!io.args.includes('--help') && !io.args.includes('-h')) return false;
  io.out(SYNC_USAGE);
  return true;
}

interface SyncArgs {
  ids: string[];
  answers: ConflictAnswer[];
  mode: ReplicaMode | null;
  json: boolean;
}

function parse(args: readonly string[]): SyncArgs {
  const parsed: SyncArgs = { ids: [], answers: [], mode: null, json: false };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--json') parsed.json = true;
    else if (arg === '--live' || arg === '--local') {
      const mode = arg.slice(2) as ReplicaMode;
      if (parsed.mode && parsed.mode !== mode) throw usage('--live or --local, not both.');
      parsed.mode = mode;
    } else if (arg === '--mine' || arg === '--site' || arg === '--both') {
      const path = args[++i];
      if (!path || path.startsWith('--')) throw usage(`${arg} needs the path of a conflict: ${SHORT}`);
      if (parsed.answers.some((answer) => answer.path === path)) throw usage(`${path} has two answers.`);
      parsed.answers.push({ path, use: arg.slice(2) as ConflictChoice });
    } else if (arg.startsWith('--')) throw usage(`There is no ${arg} here: ${SHORT}`);
    else if (!parsed.ids.includes(arg)) parsed.ids.push(arg);
  }
  if (parsed.answers.length && parsed.ids.length !== 1) throw usage('--mine, --site and --both answer the conflicts of one artifact: name it.');
  if (parsed.mode && !parsed.ids.length) throw usage(`--${parsed.mode} needs the artifacts it is for.`);
  return parsed;
}

/** Conflicts one sync prints, and the characters of each side it says of one in a doc or a workbook. */
const SHOWN = 20;
const WORDS_MAX = 120;

/** What each side has at the places of a doc or a workbook that wait, by their paths: their files are too much to compare. */
type PartWords = ReadonlyMap<string, readonly string[]>;

async function partWords(io: SyncCommandIo, { id, siteName, conflicts }: ReplicaStatus): Promise<PartWords> {
  const words = new Map<string, readonly string[]>();
  for (const { path } of conflicts.slice(0, SHOWN)) {
    if (partOf(path) === null) continue;
    const said = async (side: ReplicaSide): Promise<string> => {
      // Settled or gone meanwhile: the line that names it still stands.
      const version = await io.call<ReplicaVersionText>(REPLICA_ROUTES.version, undefined, { id, path, side }).catch(() => null);
      return version?.text === null ? '(not text)' : shortened((version?.text ?? '').replace(/\s+/g, ' ').trim(), WORDS_MAX) || '(nothing)';
    };
    words.set(path, [`here: ${await said('local')}`, `on ${siteName}: ${await said('site')}`]);
  }
  return words;
}

/** The lines that say what waits for a choice, and how to give it. */
export function conflictLines(id: string, root: string | null, status: ReplicaStatus, words: PartWords = new Map()): string[] {
  const { conflicts } = status;
  const lines: string[] = [];
  const compared = new Set<string>();
  for (const conflict of conflicts.slice(0, SHOWN)) {
    lines.push(`  ${conflict.path}${conflict.label ? ` (${conflict.label})` : ''}: ${conflictWords(conflict, status.siteName)}${conflict.fields?.length ? `; both changed ${conflict.fields.join(', ')}` : ''}`);
    lines.push(...(words.get(conflict.path) ?? []).map((line) => `    ${line}`));
    lines.push(`    take ${conflict.offers.map((use) => `${use === 'mine' ? 'this computer\'s' : use === 'site' ? "the site's" : 'both'}: --${use} ${/[\s#&;()]/.test(conflict.path) ? `"${conflict.path}"` : conflict.path}`).join('   ')}`);
    const files = (['base', 'local', 'site'] as const).flatMap((side) => (conflict.files[side] ? [`${side} ${conflict.files[side]}`] : [])).join(', ');
    if (files && !compared.has(files)) lines.push(`    to compare: ${files}`);
    compared.add(files);
  }
  if (conflicts.length > SHOWN) lines.push(`  and ${conflicts.length - SHOWN} more: --json lists all of them`);
  const all = conflicts.length > 1;
  lines.push(`  Answer all of them: open-artifacts sync ${id} ${all ? '--mine <path> --site <path> …, or every one that is left at once: --mine all | --site all' : '--mine <path>'}${root ? `   (the files are in ${root})` : ''}`);
  return lines;
}

interface SyncDone {
  id: string;
  title: string;
  result: ReplicaSyncResult | null;
  /** The mode was changed. */
  turned: boolean;
  error: { code: string; message: string; fix?: string } | null;
}

const errorOf = (error: unknown): NonNullable<SyncDone['error']> => {
  const e = error as OpenArtifactsError;
  return { code: e?.code ?? 'error', message: e?.message ?? String(error), ...(e?.fix ? { fix: e.fix } : {}) };
};

/** `open-artifacts sync …`; the exit code. */
export async function syncCommand(io: SyncCommandIo): Promise<number> {
  if (asksHelp(io)) return 0;
  const { ids, answers, mode, json } = parse(io.args);
  const views = ids.length
    ? await Promise.all(ids.map((id) => io.call<ArtifactView>('artifact', undefined, { id })))
    : (await io.call<{ artifacts: ArtifactView[] }>('artifacts')).artifacts.filter((view) => view.remote?.mode === 'local');
  const one = async (view: ArtifactView): Promise<SyncDone> => {
    const done: SyncDone = { id: view.id, title: view.title, result: null, turned: false, error: null };
    try {
      const turns = mode !== null && mode !== (view.remote?.mode ?? 'live');
      // A change of mode syncs by itself; answers come before it, as it is refused while a conflict waits.
      if (!turns || answers.length) done.result = await io.call<ReplicaSyncResult>(REPLICA_ROUTES.sync, { id: view.id, ...(answers.length ? { answers } : {}) });
      if (turns && (!done.result || !syncUnsettled(done.result.status))) {
        try {
          const status = await io.call<ReplicaStatus>(REPLICA_ROUTES.mode, { id: view.id, mode });
          done.result = { ...(done.result ?? { sent: [], received: [], merged: [], delivered: 0 }), status };
          done.turned = true;
        } catch (error) {
          if ((error as OpenArtifactsError)?.code !== 'conflict') throw error;
          done.result = { status: await io.call<ReplicaStatus>(REPLICA_ROUTES.status, undefined, { id: view.id }), sent: [], received: [], merged: [], delivered: 0 };
        }
      }
    } catch (error) {
      done.error = errorOf(error);
    }
    return done;
  };
  const all: SyncDone[] = new Array<SyncDone>(views.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(AT_ONCE, views.length) }, async () => {
      while (next < views.length) {
        const at = next++;
        all[at] = await one(views[at]!);
      }
    }),
  );
  const unsettled = all.some((done) => done.error || !done.result || syncUnsettled(done.result.status));
  if (json) {
    io.out({ artifacts: all.map(({ id, title, result, error }) => ({ id, title, ...(result ?? {}), ...(error ? { failure: error } : {}) })) });
    return unsettled ? 1 : 0;
  }
  if (!views.length) {
    io.out('No artifact here is a local copy of a published one.');
    return 0;
  }
  const waiting = await Promise.all(all.map((done) => (done.result?.status.state === 'conflict' ? partWords(io, done.result.status) : undefined)));
  let quiet = 0;
  all.forEach((done, at) => {
    const { result, error } = done;
    const name = `${done.id} "${done.title}"`;
    if (error || !result) return io.out(`${name}: ${error?.message ?? 'nothing came back.'}${error?.fix ? `\n  Fix: ${error.fix}` : ''}`);
    const didNothing = !result.sent.length && !result.received.length && !result.merged.length && !result.delivered;
    if (!ids.length && didNothing && !syncUnsettled(result.status)) return void quiet++;
    const words = [...(done.turned && didNothing ? [] : [syncText(result)]), ...(done.turned ? [modeText(result.status, 'person')] : [])];
    io.out([`${name}: ${words.join(' ')}`, ...(result.status.state === 'conflict' ? conflictLines(done.id, views[at]!.root ?? null, result.status, waiting[at]) : [])].join('\n'));
    if (result.status.state === 'signed_out') io.out(`  Sign in again: open-artifacts site login ${result.status.site}`);
  });
  if (!ids.length && quiet) io.out(quiet === all.length ? `${quiet === 1 ? 'The local copy is' : `All ${quiet} local copies are`} up to date.` : `${count(quiet, 'other local copy is', 'other local copies are')} up to date.`);
  return unsettled ? 1 : 0;
}

/** `open-artifacts pull <link>`. */
export async function pullCommand(io: SyncCommandIo): Promise<number> {
  if (asksHelp(io)) return 0;
  const json = io.args.includes('--json');
  const [link, ...rest] = io.args.filter((arg) => arg !== '--json');
  if (!link || link.startsWith('--') || rest.length) throw usage('pull <the address of an artifact of yours on a site> [--json]');
  const answer = await io.call<{ id: string; url: string; view_url?: string; created: boolean }>(REPLICA_ROUTES.pull, { link });
  io.out(json ? answer : `${answer.created ? 'Copied to this computer' : 'It is on this computer already'}: ${answer.url}${answer.view_url ? `\nIt opens at ${answer.view_url}` : ''}`);
  return 0;
}
