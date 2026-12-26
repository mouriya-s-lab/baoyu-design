/**
 * The copy of a published artifact on this computer (`ReplicaStatus`, protocol `replica.ts`), as the Shell and the
 * library page say it: where it stands, what to do about it, and the answers to what both sides changed. Pure, for
 * `node --test`.
 *
 * What the page knows comes from one read as it starts and from the daemon's events after that. An answer that set out
 * before an event came is older than it and is dropped ({@link withRead}, {@link withAnswer}).
 */

import type { ConflictAnswer, ConflictChoice, ReplicaConflict, ReplicaMode, ReplicaState, ReplicaStatus } from '@openartifactsai/protocol';
import type { MessageKey } from './i18n.ts';

/** A message key and what fills it. */
export interface CopySaid {
  key: MessageKey;
  vars?: Record<string, string | number>;
}

/** What the page knows of the copy, and what the person asked for. */
export interface LocalCopyState {
  /** `null`: not published, not read yet, or a daemon without local copies. */
  status: ReplicaStatus | null;
  /** How many events came: an answer is newer than none that came after its question. */
  seen: number;
  /** What the person asked for and waits for: a sync, or the other way of working. */
  running: 'sync' | ReplicaMode | null;
  /** Why the last thing asked for did not happen, when the daemon gave no status for it. */
  failed: string;
  /** The end of a sync the person asked for, for a screen reader. */
  said: string;
  /** The list of what both sides changed is open. */
  deciding: boolean;
  /** The answers picked there, by path. */
  answers: Readonly<Record<string, ConflictChoice>>;
}

export const EMPTY_COPY: LocalCopyState = { status: null, seen: 0, running: null, failed: '', said: '', deciding: false, answers: {} };

const CHOICES: readonly ConflictChoice[] = ['mine', 'site', 'both'];

/** The answers that still fit: their conflict is still there and still offers them. */
export function keptAnswers(answers: LocalCopyState['answers'], conflicts: readonly ReplicaConflict[]): LocalCopyState['answers'] {
  const kept = conflicts.filter((conflict) => answers[conflict.path] && conflict.offers.includes(answers[conflict.path]!));
  if (kept.length === Object.keys(answers).length) return answers;
  return Object.fromEntries(kept.map((conflict) => [conflict.path, answers[conflict.path]!]));
}

function withStatus(copy: LocalCopyState, status: ReplicaStatus | null): LocalCopyState {
  const conflicts = status?.conflicts ?? [];
  return { ...copy, status, answers: keptAnswers(copy.answers, conflicts), deciding: copy.deciding && conflicts.length > 0 };
}

/** An event with the copy's status came: always the newest word. */
export const withEvent = (copy: LocalCopyState, status: ReplicaStatus): LocalCopyState => ({ ...withStatus(copy, status), seen: copy.seen + 1 });

/** The answer to a read that set out at `since` (`seen` then): dropped when an event came meanwhile. */
export const withRead = (copy: LocalCopyState, status: ReplicaStatus | null, since: number): LocalCopyState => (copy.seen === since ? withStatus(copy, status) : copy);

/**
 * The answer to what the person asked for at `since`. An event since then says at least as much, unless it only says
 * that the sync began: the stream can be behind the answer.
 */
export function withAnswer(copy: LocalCopyState, status: ReplicaStatus, since: number): LocalCopyState {
  const ended = { ...copy, running: null, failed: '' };
  return copy.seen === since || copy.status?.state === 'syncing' ? withStatus(ended, status) : ended;
}

/** The state to show: `syncing` as soon as the person asks for it, before the daemon says so. */
export const shownState = (copy: Pick<LocalCopyState, 'status' | 'running'>): ReplicaState | null => (!copy.status ? null : copy.running ? 'syncing' : copy.status.state);

/** Whether the bar has the copy's status: a local copy, or live for a while and going back to one. */
export const showsCopy = (status: ReplicaStatus | null): status is ReplicaStatus => !!status && (status.mode === 'local' || status.returnsToLocal === true);

/** "Waiting for you", "something is here to send", or nothing to say aloud. */
export type CopyTone = 'quiet' | 'attention' | 'danger';

/** The line's parts, the one that matters most first: a narrow bar leaves out the others. */
export interface CopyLine {
  main: CopySaid;
  /** Whether a sync is worth a press now. */
  tone: CopyTone;
  /** The time both sides last matched goes after it. */
  time: boolean;
}

const counted = (one: MessageKey, many: MessageKey, count: number): CopySaid => ({ key: count === 1 ? one : many, vars: { count } });

/** What the status says after "Local copy": `null` when both sides match, where the time says it all. */
export function copyLine(copy: Pick<LocalCopyState, 'status' | 'running'>): CopyLine | null {
  const { status } = copy;
  if (!status) return null;
  const site = { site: status.siteName };
  if (status.mode === 'live' && !copy.running) return { main: { key: 'localCopyLiveNow', vars: site }, tone: 'quiet', time: false };
  switch (shownState(copy)!) {
    case 'synced':
      return null;
    case 'changed':
      return { main: status.changes ? counted('localCopyChangesOne', 'localCopyChanges', status.changes) : { key: 'localCopyChanged' }, tone: 'quiet', time: true };
    case 'behind':
      return { main: { key: 'localCopyBehind', vars: site }, tone: 'quiet', time: true };
    case 'syncing':
      return { main: { key: 'localCopySyncing' }, tone: 'quiet', time: false };
    case 'conflict':
      return { main: counted('localCopyConflictOne', 'localCopyConflicts', status.conflicts.length), tone: 'attention', time: false };
    case 'offline':
      return { main: { key: 'localCopyOffline', vars: site }, tone: 'attention', time: true };
    case 'signed_out':
      return { main: { key: 'localCopySignedOut' }, tone: 'attention', time: false };
    case 'failed':
      return { main: { key: 'localCopyFailed' }, tone: 'danger', time: true };
  }
}

/** Why the last sync did not go through and what to do, in a sentence; `null` when it did. */
export function copyProblem(status: ReplicaStatus): CopySaid | null {
  const { error, siteName: site, state } = status;
  const code = state === 'signed_out' ? 'signed_out' : state === 'offline' ? 'unreachable' : state === 'conflict' ? 'conflict' : error?.code;
  switch (code) {
    case undefined:
      return null;
    case 'conflict':
      return state === 'conflict' ? { key: 'localCopyWhyConflict', vars: { site } } : null;
    case 'unreachable':
      return { key: status.policy === 'auto' ? 'localCopyWhyOffline' : 'localCopyWhyOfflineManual', vars: { site } };
    case 'signed_out':
      return { key: 'localCopyWhySignedOut', vars: { site } };
    case 'too_large':
      return { key: 'localCopyWhyTooLarge', vars: { site } };
    case 'refused':
      return { key: 'localCopyWhyRefused', vars: { site, error: error?.message ?? '' } };
    default:
      return { key: 'localCopyWhyFailed', vars: { error: error?.message ?? '' } };
  }
}

/** What a screen reader hears as a sync the person asked for ends. */
export function syncEnded(status: ReplicaStatus): CopySaid {
  if (status.state === 'conflict') return counted('localCopySaidConflictOne', 'localCopySaidConflicts', status.conflicts.length);
  const problem = status.state === 'synced' || status.state === 'changed' || status.state === 'behind' ? null : copyProblem(status);
  return problem ?? { key: 'localCopySaidSynced', vars: { site: status.siteName } };
}

// ---- working on a local copy, or live ------------------------------------------------------------------------------

/** Why the artifact is live only, in a sentence; `null` when it can be a local copy. */
export function liveOnly(status: ReplicaStatus): CopySaid | null {
  if (status.mode === 'local' || !status.localRefusal) return null;
  return { key: status.localRefusal === 'type' ? 'localCopyLiveOnlyType' : 'localCopyLiveOnlySite', vars: { site: status.siteName } };
}

/** Whether to offer a local copy: the artifact is live from before there was a choice, and the person has not said no. */
export const offersCopy = (status: ReplicaStatus | null, dismissed: boolean): boolean => !!status && status.mode === 'live' && !status.localRefusal && !status.returnsToLocal && !dismissed;

// ---- what both sides changed ---------------------------------------------------------------------------------------

/** What happened to it on each side. */
export function conflictSaid(conflict: ReplicaConflict, site: string): CopySaid {
  const key: MessageKey = conflict.kind === 'deleted-here' ? 'conflictDeletedHere' : conflict.kind === 'deleted-there' ? 'conflictDeletedThere' : 'conflictBoth';
  return { key, vars: { site } };
}

const CHOICE_NAME: Record<ConflictChoice, MessageKey> = { mine: 'conflictMine', site: 'conflictSite', both: 'conflictKeepBoth' };
const CHOICE_NOTE: Record<ReplicaConflict['kind'], Record<ConflictChoice, MessageKey>> = {
  changed: { mine: 'conflictMineNote', site: 'conflictSiteNote', both: 'conflictBothNote' },
  'deleted-here': { mine: 'conflictMineDeleted', site: 'conflictSiteBack', both: 'conflictBothNote' },
  'deleted-there': { mine: 'conflictMineBack', site: 'conflictSiteDeleted', both: 'conflictBothNote' },
};

/** The answers a conflict takes, in one order everywhere, each with what it does. */
export function choicesOf(conflict: ReplicaConflict, site: string): Array<{ choice: ConflictChoice; name: MessageKey; note: CopySaid }> {
  return CHOICES.filter((choice) => conflict.offers.includes(choice)).map((choice) => ({ choice, name: CHOICE_NAME[choice], note: { key: CHOICE_NOTE[conflict.kind][choice], vars: { site } } }));
}

/** The conflicts with no answer yet. */
export const undecided = (conflicts: readonly ReplicaConflict[], answers: LocalCopyState['answers']): ReplicaConflict[] => conflicts.filter((conflict) => !answers[conflict.path]);

/** The answers that can go to every conflict left: those at least one of them takes. */
export function choicesForRest(conflicts: readonly ReplicaConflict[], answers: LocalCopyState['answers']): Array<{ choice: ConflictChoice; name: MessageKey }> {
  const left = undecided(conflicts, answers);
  return CHOICES.filter((choice) => left.some((conflict) => conflict.offers.includes(choice))).map((choice) => ({ choice, name: CHOICE_NAME[choice] }));
}

/** Gives every conflict left the same answer, where it takes that one; the others stay open. */
export function answerRest(conflicts: readonly ReplicaConflict[], answers: LocalCopyState['answers'], choice: ConflictChoice): LocalCopyState['answers'] {
  const more = undecided(conflicts, answers).filter((conflict) => conflict.offers.includes(choice));
  return more.length ? { ...answers, ...Object.fromEntries(more.map((conflict) => [conflict.path, choice])) } : answers;
}

/** The answers to send, once every conflict has one; else `null`. */
export function answersToSend(conflicts: readonly ReplicaConflict[], answers: LocalCopyState['answers']): ConflictAnswer[] | null {
  if (!conflicts.length || undecided(conflicts, answers).length) return null;
  return conflicts.map((conflict) => ({ path: conflict.path, use: answers[conflict.path]! }));
}

/** Whether a conflict is about a place in a doc or a workbook, not a whole file: its versions are words or cells. */
export const isPlace = (conflict: Pick<ReplicaConflict, 'path'>): boolean => /^(?:doc|sheet)\/[^#]*#/.test(conflict.path);

/** How many conflicts the dialog lists: the others are answered with the ones left. */
export const CONFLICTS_LISTED = 50;

/** What a conflict is called: its title, else its file. */
export const conflictName = (conflict: ReplicaConflict): string => conflict.label?.trim() || conflict.path;

const FIELD_WORDS: Record<string, MessageKey> = {
  x: 'fieldPlace', y: 'fieldPlace', left: 'fieldPlace', top: 'fieldPlace', position: 'fieldPlace', place: 'fieldPlace',
  w: 'fieldSize', h: 'fieldSize', width: 'fieldSize', height: 'fieldSize', size: 'fieldSize',
  title: 'fieldTitle', name: 'fieldTitle', text: 'fieldText', content: 'fieldText', words: 'fieldText', order: 'fieldOrder', slides: 'fieldOrder',
  color: 'fieldColor', fill: 'fieldColor', background: 'fieldBackground', notes: 'fieldNotes', hidden: 'fieldHidden', isHidden: 'fieldHidden',
  value: 'fieldValue', format: 'fieldFormat', merge: 'fieldMerged', columns: 'fieldColumns',
};

/** `boards.Main.dc.html.x` → the item it is about (`Main`) and the field (`x`). */
function fieldParts(path: string): { of: string; field: string } {
  const parts = path.split('.');
  const field = parts.pop() ?? '';
  // The first part names the list, the rest the item; its file endings say nothing to a person.
  return { of: parts.slice(1).join('.').replace(/(?:\.dc)?\.(?:html?|json|md)$/i, ''), field };
}

/** The changed fields in words, once each: `position`, `Main: size`. `word` puts a key in the person's language. */
export function fieldsInWords(fields: readonly string[] | undefined, word: (key: MessageKey) => string): string[] {
  const out = new Set<string>();
  for (const path of fields ?? []) {
    const { of, field } = fieldParts(path);
    if (!field) continue;
    const known = Object.hasOwn(FIELD_WORDS, field) ? FIELD_WORDS[field] : undefined;
    const name = known ? word(known) : field.replace(/([a-z\d])([A-Z])/g, '$1 $2').replace(/[-_]+/g, ' ').toLowerCase();
    out.add(of ? `${of}: ${name}` : name);
  }
  return [...out];
}

/**
 * The lines of `text` that `base` lacks, by index: what this side changed since the last sync. A line there twice in
 * `text` and once in `base` counts once.
 */
export function changedLines(text: string, base: string | null): Set<number> {
  const changed = new Set<number>();
  if (base === null) return changed;
  const left = new Map<string, number>();
  for (const line of base.split(/\r?\n/)) left.set(line, (left.get(line) ?? 0) + 1);
  text.split(/\r?\n/).forEach((line, index) => {
    const count = left.get(line) ?? 0;
    if (count) left.set(line, count - 1);
    else if (line.trim()) changed.add(index);
  });
  return changed;
}

/** How many conflicts a request names. */
const REQUESTED = 30;

/**
 * What the agent is asked when the person has it join the conflicts by hand. In English, as every request the Shell
 * writes for an agent.
 */
export function joinRequest(status: ReplicaStatus, title: string): string {
  const { conflicts } = status;
  const places = conflicts.filter(isPlace).length;
  const said = new Set<string>();
  const lines = conflicts.slice(0, REQUESTED).map((conflict) => {
    const { base, local, site } = conflict.files;
    const versions = [`last synced: ${base ?? 'no file'}`, `here: ${local ?? 'deleted'}`, `on the site: ${site ?? 'deleted'}`].join('; ');
    // The places of one doc or workbook share its versions: said with the first.
    const again = said.has(versions);
    said.add(versions);
    return `- ${conflict.path}${conflict.label ? ` (${JSON.stringify(conflict.label)})` : ''}${again ? '' : `: ${versions}`}`;
  });
  if (conflicts.length > REQUESTED) lines.push(`- and ${conflicts.length - REQUESTED} more`);
  const one = conflicts.length === 1;
  const what = places ? 'place' : 'file';
  return [
    `"${title}" changed both here and on ${status.siteName} since the last sync, and ${one ? `this ${what}` : `these ${conflicts.length} ${what}s`} cannot be joined automatically:`,
    ...lines,
    places
      ? 'The paths are in the artifact folder; what stands after "#" is a place in that doc or workbook. Artifact {action: "sync"} lists every one with what each side has there. Make the joined words or cells with the type\'s own actions, never in the files of a doc or a workbook, and write any other joined file to its path, keeping what each side meant to change. Ask me where they contradict each other.'
      : 'The paths are in the artifact folder. Read the versions, then write the joined one to the file itself, keeping what each side meant to change. Ask me where they contradict each other.',
    `Then sync with Artifact {action: "sync"} and answers that use "mine" for ${one ? 'that path' : 'those paths'}: the joined ${places ? 'one' : 'file'} is mine now. Tell me what you kept from each side.`,
  ].join('\n');
}
