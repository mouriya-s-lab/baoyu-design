/**
 * A live share's card, for how this computer works on the artifact: on a copy of its own that syncs from time to time,
 * or live on the site. {@link CopySyncLine} is how the copy stands, with the next step; {@link WorkOnIt} switches
 * between the two, says why an artifact is live only, and offers a local copy once to one that was published before
 * there was a choice.
 */

import { X } from 'lucide-react';
import type { ReplicaMode, ReplicaStatus } from '@openartifactsai/protocol';
import { IconButton, cn } from '@openartifactsai/ui';
import { useState } from 'react';
import { ago } from '../../../../lib/format.ts';
import { t } from '../../../../lib/i18n.ts';
import { copyLine, copyProblem, liveOnly, offersCopy, shownState } from '../../../../lib/local-copy.ts';
import { dismissOffer, offerDismissed, openConflicts, signInToCopySite, syncCopy, workOn } from '../../../copy-actions.ts';
import { useNow } from '../../../hooks.ts';
import { useShell } from '../../../store.ts';
import { StateIcon } from '../../CopyStatus.tsx';
import { PanelMenu, selectTrigger } from '../parts.tsx';

/** "2 changes not synced · synced 10 min ago" with Sync, or why it did not go through with what to do. */
export function CopySyncLine() {
  const copy = useShell((state) => state.copy);
  const now = useNow();
  const { status } = copy;
  if (!status) return null;
  const state = shownState(copy)!;
  const line = copyLine(copy);
  const problem = state === 'syncing' ? null : copyProblem(status);
  const synced = status.syncedAt ? t('localCopySyncedAt', { when: ago(status.syncedAt, now) }) : t('localCopyNeverSynced');
  const said = problem ? t(problem.key, problem.vars) : [line ? t(line.main.key, line.main.vars) : null, !line || line.time ? synced : null].filter(Boolean).join(' · ');
  const step =
    state === 'conflict'
      ? { label: t(status.conflicts.length === 1 ? 'localCopySettleOne' : 'localCopySettle', { count: status.conflicts.length }), run: openConflicts }
      : state === 'signed_out'
        ? { label: t('pubReconnect'), run: signInToCopySite }
        : { label: t('localCopySync'), run: () => void syncCopy() };
  return (
    <div data-share-copy={state} className={cn('mt-0.5 flex min-h-5 items-start gap-1.5 text-note', problem ? (state === 'failed' ? 'text-danger' : 'text-warning') : state === 'synced' ? 'text-success' : 'text-fg-muted')}>
      <StateIcon state={state} className="mt-px size-3.5 shrink-0" />
      <span className="min-w-0 flex-1 [overflow-wrap:anywhere] first-letter:uppercase">{said}</span>
      <button type="button" data-share-copy-step="" disabled={state === 'syncing'} className="shrink-0 text-accent hover:underline disabled:opacity-45" onClick={step.run}>
        {step.label}
      </button>
    </div>
  );
}

/** The offer to work on a local copy, one line with its answer and a way to be rid of it for good. */
function Offer({ id, busy, onDismiss }: { id: string; busy: boolean; onDismiss: () => void }) {
  return (
    <div data-share-copy-offer="" className="mt-1.5 flex items-start gap-2 rounded-lg bg-surface-2 py-1.5 pl-2.5 pr-1 text-note">
      <span className="min-w-0 flex-1">
        {t('localCopyOffer')}{' '}
        <button type="button" disabled={busy} data-share-copy-take="" className="text-accent hover:underline disabled:opacity-45" onClick={() => void workOn('local')}>
          {t('localCopyOfferTake')}
        </button>
      </span>
      <IconButton
        size="sm"
        label={t('localCopyOfferNo')}
        icon={<X className="size-3.5" />}
        onClick={() => {
          dismissOffer(id);
          onDismiss();
        }}
      />
    </div>
  );
}

/** How this computer works on the artifact, to change; or why it is live only. */
export function WorkOnIt({ status }: { status: ReplicaStatus }) {
  const running = useShell((state) => state.copy.running);
  const [dismissed, setDismissed] = useState(() => offerDismissed(status.id));
  const site = status.siteName;
  const refusal = liveOnly(status);
  if (refusal) return <p data-share-live-only={status.localRefusal ?? ''} className="mb-0 mt-1 text-note text-fg-muted">{t(refusal.key, refusal.vars)}</p>;
  const way = (mode: ReplicaMode, label: string, sub: string) => ({ key: mode, label, sub, checked: status.mode === mode, run: () => void workOn(mode) });
  const ways = [way('local', t('localCopyWayLocal'), t('localCopyWayLocalNote', { site })), way('live', t('localCopyWayLive'), t('localCopyWayLiveNote', { site }))];
  return (
    <>
      <div data-share-copy-way={status.mode} className="mt-1 flex min-h-9 items-center gap-2">
        <span className="min-w-0 flex-1">{t('localCopyHere')}</span>
        <PanelMenu trigger={selectTrigger(t(status.mode === 'local' ? 'localCopyWayLocal' : 'localCopyWayLive'), { 'aria-label': `${t('localCopyHere')}: ${t(status.mode === 'local' ? 'localCopyWayLocal' : 'localCopyWayLive')}`, disabled: running !== null })} items={ways} />
      </div>
      {status.returnsToLocal ? <p className="mb-0 mt-0 text-note text-fg-muted">{t('localCopyReturns')}</p> : null}
      {offersCopy(status, dismissed) ? <Offer id={status.id} busy={running !== null} onDismiss={() => setDismissed(true)} /> : null}
    </>
  );
}
