/**
 * What agents and the person are told about the local copy of a published artifact: the words of `Artifact sync` and
 * `open-artifacts sync`, in one place so both say the same.
 */

import { artifactUrl, OpenArtifactsError, type ConflictAnswer, type ConflictChoice, type ReplicaConflict, type ReplicaStatus, type ReplicaSyncResult } from '@openartifactsai/protocol';
import { personStep } from './person-step.ts';
import { joinByHand } from './replica/conflicts.ts';
import { partOf } from './replica/parts.ts';

const CHOICES: readonly ConflictChoice[] = ['mine', 'site', 'both'];

const count = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;

/** A sentence of someone else's words, ended. */
const ended = (text: string): string => (/[.!?]$/.test(text.trim()) ? text.trim() : `${text.trim()}.`);

/** Someone else's words, cut where they get long. */
export const shortened = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max).trimEnd()}…` : text);

/** `answers` as a request gives them; none when left out. */
export function conflictAnswersOf(value: unknown): ConflictAnswer[] {
  if (value === undefined || value === null) return [];
  const bad = (problem: string): OpenArtifactsError =>
    new OpenArtifactsError('invalid_argument', problem, { fix: 'answers: [{"path": "<a conflict\'s path, or all>", "use": "mine" | "site" | "both"}], a use from that conflict\'s offers.' });
  if (!Array.isArray(value)) throw bad('answers is a list, one answer for each conflict or one for all.');
  const seen = new Set<string>();
  return value.map((item, index) => {
    const { path, use } = (item && typeof item === 'object' ? item : {}) as { path?: unknown; use?: unknown };
    if (typeof path !== 'string' || !path) throw bad(`answers[${index}]: path is the path of a conflict.`);
    if (!CHOICES.includes(use as ConflictChoice)) throw bad(`answers[${index}] (${path}): use is mine, site or both.`);
    if (seen.has(path)) throw bad(`answers[${index}]: ${path} has two answers.`);
    seen.add(path);
    return { path, use: use as ConflictChoice };
  });
}

/** What happened to a conflict's path on each side. */
export function conflictWords(conflict: Pick<ReplicaConflict, 'kind'>, siteName: string): string {
  switch (conflict.kind) {
    case 'deleted-here':
      return `deleted here, changed on ${siteName}`;
    case 'deleted-there':
      return `changed here, deleted on ${siteName}`;
    default:
      return `changed here and on ${siteName}`;
  }
}

/** How many places wait for a choice: files, or parts of a doc or a workbook. */
const places = (conflicts: readonly ReplicaConflict[]): string => count(conflicts.length, conflicts.some((conflict) => partOf(conflict.path) !== null) ? 'place' : 'file');

/** What still waits here to be sent, as a sentence. */
function waitingText(status: ReplicaStatus): string {
  if (!status.changes) return 'Nothing here waits to be sent.';
  return `${count(status.changes, 'changed file')} ${status.changes === 1 ? 'stays' : 'stay'} on this computer until a sync sends ${status.changes === 1 ? 'it' : 'them'}.`;
}

/** Whether the sync left something for someone to do: a conflict without an answer, or a failure. */
export const syncUnsettled = (status: ReplicaStatus): boolean => ['conflict', 'offline', 'signed_out', 'failed'].includes(status.state);

/** What a sync did, or why it did nothing, in a few plain sentences. */
export function syncText(result: ReplicaSyncResult): string {
  const { status } = result;
  const site = status.siteName;
  const handed = result.delivered ? ` ${count(result.delivered, 'comment or request', 'comments and requests')} from ${site} ${result.delivered === 1 ? 'was' : 'were'} handed to the artifact's agent.` : '';
  switch (status.state) {
    case 'conflict':
      return `Nothing was sent to ${site}: ${places(status.conflicts)} changed on both sides in a way that cannot be joined without a choice.${handed}`;
    case 'offline':
      return `${site} did not answer. ${waitingText(status)}${handed}`;
    case 'signed_out':
      return `This computer is signed out of ${site}. ${waitingText(status)}${handed}`;
    case 'failed':
      return `The sync with ${site} failed: ${ended(status.error?.message ?? 'no reason was given')} ${waitingText(status)}${handed}`;
  }
  const did = [
    ...(result.sent.length ? [`sent ${count(result.sent.length, 'file')} to ${site}`] : []),
    ...(result.received.length ? [`brought ${count(result.received.length, 'file')} from ${result.sent.length ? 'there' : site}`] : []),
    ...(result.merged.length ? [`joined both sides' changes in ${count(result.merged.length, 'file')}`] : []),
  ];
  if (!did.length) {
    if (status.mode === 'live') return `It is edited on ${site}: changes go both ways as they happen, so there is nothing to sync.${handed}`;
    return `This computer and ${site} hold the same files.${handed}`;
  }
  const text = did.length > 1 ? `${did.slice(0, -1).join(', ')} and ${did.at(-1)}` : did[0]!;
  return `${text[0]!.toUpperCase()}${text.slice(1)}.${handed}`;
}

/** What to do about a sync that failed; `null` when it did not. */
export function syncFix(status: ReplicaStatus): string | null {
  switch (status.state) {
    case 'offline':
      return status.policy === 'auto' ? 'Go on working on the copy here: it syncs by itself once the site answers.' : 'Go on working on the copy here, and sync again later.';
    case 'signed_out':
      return `${personStep('sharing', `sign in to ${status.siteName} again`, `Ask the person to sign in again: open-artifacts site login ${status.site}.`)} Nothing here is lost meanwhile.`;
    case 'failed':
      return 'Nothing here is lost. Tell the person why it failed; do not sync again until that has changed.';
    default:
      return null;
  }
}

/** How an artifact is worked on after its mode changed, for an agent (whose result has `view_url`) or a person. */
export function modeText(status: ReplicaStatus, reader: 'agent' | 'person' = 'agent'): string {
  if (status.mode === 'local') return `It is worked on here now: ${reader === 'agent' ? 'view_url opens the copy on this computer, which' : 'the copy on this computer'} syncs with ${status.siteName} from time to time.`;
  return `It is edited on ${status.siteName} now: ${reader === 'agent' ? 'view_url is its page there' : `its page is ${status.url}`}, and changes go both ways as they happen.${status.returnsToLocal ? ' It becomes a copy on this computer again by itself, some time after its pages closed.' : ''}`;
}

/** What to do about the conflicts of a sync, for an agent. */
export function conflictNext(id: string, conflicts: readonly ReplicaConflict[]): string {
  const parts = conflicts.some((conflict) => partOf(conflict.path) !== null);
  return (
    `For each conflict read its files (paths under root): base is the version both sides last had, local the one here, site the one there; null means that side has no such file. ` +
    (parts ? 'A path with "#" is one place in a doc or a workbook, or a range of cells: here and there are what each side has in it (null: no words, "": nothing), and its files are the whole file it is in. ' : '') +
    `When both changes fit together, ${joinByHand(conflicts)} and answer it with "mine". When choosing would drop what a person wrote, ask the person which to keep. ` +
    `Then call Artifact {action: "sync", url: "${artifactUrl(id)}", answers: [{path, use}]} with an answer for every conflict; nothing is sent before. ` +
    `${conflicts.length > 1 ? `The path "all" answers every one that is left${parts ? ', and the path of a file every one in it' : ''}. ` : ''}The artifact can be edited meanwhile.`
  );
}

/** What the result of a tool says of an artifact with a local copy (`cloud.note`): where its two addresses are for, and how it stands. */
export function localCopyNote(status: ReplicaStatus | null, host: string): string {
  const when =
    status?.policy === 'manual'
      ? 'The person syncs it when they want to, or you with Artifact {action: "sync", url} when they ask'
      : 'It syncs by itself: after your turn, when its pages close, and when it is opened again';
  const base = `view_url is the copy on this computer, where you and the person work; what changes there is on ${host} after the next sync. ${when}. To give someone a link, use cloud.view_url, its address on ${host}.`;
  if (!status) return base;
  if (status.state === 'conflict') return `${base} Its sync waits for an answer to ${count(status.conflicts.length, 'conflict')}: Artifact {action: "sync", url} lists them.`;
  if (status.state === 'signed_out') {
    const again = personStep('sharing', 'sign in again', '');
    return `${base} This computer is signed out of ${host}${again ? `. ${again}` : `: the person signs in again with open-artifacts site login ${status.site}.`}`;
  }
  if (status.state === 'offline') return `${base} ${host} did not answer the last time; it is tried again.`;
  if (status.state === 'failed' && status.error) return `${base} The last sync failed: ${ended(status.error.message)}`;
  return base;
}
