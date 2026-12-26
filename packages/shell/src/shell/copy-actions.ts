/**
 * What the Shell does with this computer's copy of a published artifact (`lib/local-copy.ts`): reads where it stands
 * once, follows the daemon's `artifacts/sync` events from there (`actions.ts`), and syncs, switches between a local
 * copy and live, and settles what both sides changed as the person asks. The local daemon's own Shell only.
 */

import type { ConflictAnswer, ConflictChoice, ReplicaMode } from '@openartifactsai/protocol';
import { errorToast, toast } from '@openartifactsai/ui';
import { ApiError, api, errorText } from '../lib/api.ts';
import { t } from '../lib/i18n.ts';
import { answerRest, answersToSend, copyProblem, EMPTY_COPY, joinRequest, syncEnded, withAnswer, withRead, type CopySaid, type LocalCopyState } from '../lib/local-copy.ts';
import { openExternal } from './bridge.ts';
import { deliveryOf } from './model.ts';
import { openCard, signInSite } from './share-actions.ts';
import { snapshotOf } from './snapshot.ts';
import { useShell } from './store.ts';

const said = (what: CopySaid): string => t(what.key, what.vars);

/** The artifact whose copy this Shell shows: on this computer's own daemon, not a site's, a type server's or a snapshot. */
function servedId(): string | null {
  const { boot } = useShell.getState();
  return boot && !boot.cloud && !boot.typeServer && !snapshotOf(boot) ? boot.id : null;
}

/** Changes the copy's state while the Shell still shows artifact `id`. */
function update(id: string, step: (copy: LocalCopyState) => LocalCopyState): void {
  if (servedId() === id) useShell.getState().updateCopy(step);
}

/** Reads where the copy stands (it asks the site nothing). An older daemon, or an artifact not published: nothing to show. */
export async function readCopy(): Promise<void> {
  const id = servedId();
  if (!id) return;
  const since = useShell.getState().copy.seen;
  try {
    const status = await api.syncStatus(id);
    update(id, (copy) => withRead(copy, status, since));
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) update(id, (copy) => withRead(copy, null, since));
  }
}

/** Reads it once the artifact is known to be published, again when that changes, and forgets it when it no longer is. */
export function followCopy(): () => void {
  const place = (state = useShell.getState()): string => {
    const remote = state.artifact?.id === state.boot?.id ? state.artifact?.remote : null;
    return remote ? `${remote.name} ${remote.url} ${remote.mode ?? ''} ${remote.returnsToLocal ?? ''}` : '';
  };
  let was = '';
  const follow = (): void => {
    const now = place();
    if (now === was) return;
    was = now;
    if (now) void readCopy();
    else useShell.getState().updateCopy((copy) => (copy.status ? { ...EMPTY_COPY, seen: copy.seen + 1 } : copy));
  };
  follow();
  return useShell.subscribe((state, previous) => {
    if (state.artifact !== previous.artifact || state.boot !== previous.boot) follow();
  });
}

/** Syncs now, with the answers to what both sides changed. Resolves whether both sides match. */
export async function syncCopy(answers?: ConflictAnswer[]): Promise<boolean> {
  const id = servedId();
  const { status, running, seen } = useShell.getState().copy;
  if (!id || !status || running) return false;
  update(id, (copy) => ({ ...copy, running: 'sync', failed: '', said: '' }));
  try {
    const { status: after } = await api.syncNow(id, answers);
    update(id, (copy) => ({ ...withAnswer(copy, after, seen), said: said(syncEnded(after)) }));
    return after.state === 'synced' || after.state === 'changed';
  } catch (error) {
    const failed = t('localCopyNotSynced', { error: errorText(error) });
    update(id, (copy) => ({ ...copy, running: null, failed, said: failed }));
    // The status says why in its own words where the daemon kept them; else the failure itself is said.
    await readCopy();
    const { copy } = useShell.getState();
    if (servedId() === id && !(copy.status && copyProblem(copy.status))) errorToast(failed);
    return false;
  }
}

/** The site's page, where live work happens: in this tab, unless a host app shows the Shell and decides itself. */
function goToSitePage(url: string): boolean {
  if (useShell.getState().host || window.top !== window) return false;
  location.assign(url);
  return true;
}

/** Works on it live, or on a local copy. The daemon syncs first, and refuses to go live while a conflict waits. */
export async function workOn(mode: ReplicaMode): Promise<void> {
  const id = servedId();
  const { status, running, seen } = useShell.getState().copy;
  if (!id || !status || running || status.mode === mode) return;
  if (mode === 'live' && status.state === 'conflict') {
    errorToast(t('localCopySettleFirst'));
    return openConflicts();
  }
  update(id, (copy) => ({ ...copy, running: mode, failed: '', said: '' }));
  try {
    const after = await api.syncMode(id, mode);
    const words = t(mode === 'live' ? 'localCopySaidLive' : 'localCopySaidLocal', { site: after.siteName });
    update(id, (copy) => ({ ...withAnswer(copy, after, seen), said: words }));
    if (mode === 'live' && goToSitePage(after.url)) return;
    toast.add({ title: words, ...(mode === 'live' ? { actionProps: { children: t('localCopyOpenSite', { site: after.siteName }), onClick: () => openExternal(after.url) } } : {}) });
  } catch (error) {
    const settle = error instanceof ApiError && error.code === 'conflict';
    const failed = settle ? t('localCopySettleFirst') : t('localCopyNotSwitched', { error: errorText(error) });
    update(id, (copy) => ({ ...copy, running: null, failed, said: failed }));
    errorToast(failed);
    await readCopy();
    if (settle) openConflicts();
  }
}

/** Signs this computer in to the copy's site again: its card in the Share panel shows the code to approve. */
export function signInToCopySite(): void {
  const { copy, openShare } = useShell.getState();
  if (!copy.status) return;
  openShare('share');
  openCard(copy.status.site);
  void signInSite(copy.status.site, 'live');
}

// ---- what both sides changed ----------------------------------------------------------------------------------------

/** Opens the list of what both sides changed, over the page (the Share panel closes). */
export function openConflicts(): void {
  const { copy, closeShare, updateCopy } = useShell.getState();
  if (!copy.status?.conflicts.length) return;
  closeShare();
  updateCopy((now) => ({ ...now, deciding: true }));
}

/** Closes it; the answers picked are there when it opens again. */
export function closeConflicts(): void {
  useShell.getState().updateCopy((copy) => (copy.deciding ? { ...copy, deciding: false } : copy));
}

export function answerConflict(path: string, choice: ConflictChoice): void {
  useShell.getState().updateCopy((copy) => ({ ...copy, answers: { ...copy.answers, [path]: choice } }));
}

/** The same answer for every conflict left, where it takes that one. */
export function answerTheRest(choice: ConflictChoice): void {
  useShell.getState().updateCopy((copy) => ({ ...copy, answers: answerRest(copy.status?.conflicts ?? [], copy.answers, choice) }));
}

/** Sends the answers in one sync, once each conflict has one. */
export async function sendAnswers(): Promise<void> {
  const { copy } = useShell.getState();
  const answers = answersToSend(copy.status?.conflicts ?? [], copy.answers);
  if (answers) await syncCopy(answers);
}

/** Asks the artifact's agent to join the conflicts by hand. */
export async function askToJoin(agent: string): Promise<void> {
  const { boot, artifact, copy } = useShell.getState();
  if (!boot || !copy.status) return;
  const { conflicts } = copy.status;
  const label = t(conflicts.length === 1 ? 'conflictRequestLabelOne' : 'conflictRequestLabel', { count: conflicts.length });
  try {
    const out = await api.ask({ id: boot.id, text: joinRequest(copy.status, artifact?.title || boot.title), label });
    const delivery = deliveryOf(out.via, out.status);
    if (delivery === 'failed') return void errorToast(t('notDelivered'));
    const waits = delivery === 'inbox' && out.nudged !== true && artifact?.owner?.wakes !== true;
    toast.add({
      title: t('conflictAsked', { agent }),
      ...(delivery === 'drafted' ? { description: t('sentDrafted', { agent }) } : waits ? { description: t('sentInbox', { agent }) } : {}),
    });
    closeConflicts();
  } catch (error) {
    errorToast(t('notSent', { error: errorText(error) }));
  }
}

// ---- the offer to work on a local copy --------------------------------------------------------------------------------

const OFFER_KEY = 'oa-local-copy-offer:';

/** The person said not to offer a local copy of `id` again. */
export function offerDismissed(id: string): boolean {
  try {
    return localStorage.getItem(OFFER_KEY + id) === 'no';
  } catch {
    return false;
  }
}

export function dismissOffer(id: string): void {
  try {
    localStorage.setItem(OFFER_KEY + id, 'no');
  } catch {
    // No storage: the choice lasts this page.
  }
}
