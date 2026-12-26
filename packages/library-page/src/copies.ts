/**
 * The published artifacts this computer keeps a copy of, as the library page says them (`ReplicaStatus`, the protocol's
 * `replica.ts`): the mark on a card, what a sync asked for here ended with, and how often sites are checked. No DOM and
 * no React.
 */
import { REPLICA_EVENT, type ReplicaStatus } from '@openartifactsai/protocol';
import type { Key, Translate } from './i18n.ts';
import type { PageArtifact } from './library/routes.ts';

/** Its status by the daemon's `artifacts/sync` event, read with care: null for any other event. */
export function copyEventOf(event: unknown): ReplicaStatus | null {
  const e = event as { type?: unknown; id?: unknown; status?: Partial<ReplicaStatus> } | null | undefined;
  if (!e || typeof e !== 'object' || e.type !== REPLICA_EVENT || typeof e.id !== 'string') return null;
  return isStatus(e.status) ? { ...e.status, id: e.id } : null;
}

const isStatus = (status: Partial<ReplicaStatus> | undefined): status is ReplicaStatus => !!status && typeof status === 'object' && typeof status.state === 'string' && typeof status.mode === 'string';

/** This computer works on a copy of its own: opening it stays here, and changes wait for a sync. */
export const isLocalCopy = (artifact: Pick<PageArtifact, 'published'>): boolean => artifact.published?.mode === 'local';

/** The address to give other people: the site's for a published artifact, else its page here. */
export const linkOf = (artifact: Pick<PageArtifact, 'published' | 'viewUrl'>): string => artifact.published?.url || artifact.viewUrl;

/** A card's mark: `waiting` (changes here are not on the site yet), or `problem` (the person has something to do). */
export interface CopyMark {
  kind: 'waiting' | 'problem';
  text: string;
}

/** The mark of a copy that has something to say; null when nothing here waits (a site that has something newer syncs as it opens). */
export function copyMarkOf(status: ReplicaStatus | undefined, t: Translate): CopyMark | null {
  if (!status || status.mode !== 'local') return null;
  const site = status.siteName;
  switch (status.state) {
    case 'conflict':
      return { kind: 'problem', text: t('copy.markConflict', { site }) };
    case 'signed_out':
      return { kind: 'problem', text: t('copy.markSignIn', { site }) };
    case 'failed':
      return { kind: 'problem', text: t('copy.markFailed', { site, message: status.error?.message ?? '' }).trim() };
    default:
      if (status.changes <= 0) return null;
      return { kind: 'waiting', text: status.changes === 1 ? t('copy.markWaitingOne', { site }) : t('copy.markWaiting', { site, count: String(status.changes) }) };
  }
}

/** How a sync of one copy ended: its status, or why there is none. */
export type CopyEnd = { title: string } & ({ status: ReplicaStatus } | { error: string });

/** Whether a sync ended with both sides the same. */
const joined = (end: CopyEnd): boolean => 'status' in end && end.status.state !== 'conflict' && !troubleOf(end.status);

/** Why a status is no success, in the page's words; '' for one that is, and for a conflict (which has words of its own). */
function troubleOf(status: ReplicaStatus, t?: Translate): string {
  if (status.state === 'offline') return t ? t('copy.whyOffline', { site: status.siteName }) : 'offline';
  if (status.state === 'signed_out') return t ? t('copy.whySignIn', { site: status.siteName }) : 'signed_out';
  if (status.state === 'failed') return status.error?.message ?? 'failed';
  return '';
}

/** What a sync asked for on this page ended with, for its notice: one copy by name, several by their numbers. */
export function syncEnded(ends: readonly CopyEnd[], t: Translate): { text: string; kind: 'info' | 'error' } {
  const stuck = ends.filter((end) => 'status' in end && end.status.state === 'conflict');
  const missed = ends.filter((end) => !joined(end) && !stuck.includes(end));
  const why = (end: CopyEnd) => ('error' in end ? end.error : troubleOf(end.status, t));
  const kind = missed.length ? 'error' : 'info';
  if (ends.length === 1) {
    const [end] = ends as [CopyEnd];
    if (stuck.length) return { text: t('copy.needsAnswer', { title: end.title }), kind };
    if (missed.length) return { text: t('copy.notSynced', { title: end.title, message: why(end) }), kind };
    return { text: t('copy.synced', { title: end.title }), kind };
  }
  if (!stuck.length && !missed.length) return { text: t('copy.syncedAll', { count: String(ends.length) }), kind };
  const parts = [t('copy.syncedSome', { done: String(ends.length - stuck.length - missed.length), count: String(ends.length) })];
  if (stuck.length) parts.push(stuck.length === 1 ? t('copy.needsAnswer', { title: stuck[0]!.title }) : t('copy.needAnswers', { count: String(stuck.length) }));
  if (missed.length) parts.push(missed.length === 1 ? t('copy.notSynced', { title: missed[0]!.title, message: why(missed[0]!) }) : t('copy.notSyncedMany', { count: String(missed.length), message: why(missed[0]!) }));
  return { text: parts.join(' '), kind };
}

/** Runs `work` on every item, `limit` at a time, in order; one that throws does not stop the others. */
export async function each<T>(items: readonly T[], limit: number, work: (item: T) => Promise<void>): Promise<void> {
  const queue = [...items];
  const next = async (): Promise<void> => {
    for (let item = queue.shift(); item !== undefined; item = queue.shift()) await work(item).catch(() => {});
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, next));
}

/** How often sites can be checked in the background, minutes; 0: not. */
const EVERY: ReadonlyArray<[minutes: number, key: Key]> = [
  [0, 'sharingEveryOff'],
  [5, 'sharingEvery5'],
  [15, 'sharingEvery15'],
  [30, 'sharingEvery30'],
  [60, 'sharingEveryHour'],
  [360, 'sharingEvery6Hours'],
  [1440, 'sharingEveryDay'],
];

/** The choices of `sharing.syncEvery`, with the value set now when it is none of them (typed into the settings file). */
export function everyChoices(now: number, t: Translate): { value: string; label: string }[] {
  const choices = EVERY.map(([minutes, key]) => ({ minutes, label: t(key) }));
  if (!EVERY.some(([minutes]) => minutes === now)) choices.push({ minutes: now, label: t('sharingEveryMinutes', { count: String(now) }) });
  return choices.sort((a, b) => a.minutes - b.minutes).map(({ minutes, label }) => ({ value: String(minutes), label }));
}
