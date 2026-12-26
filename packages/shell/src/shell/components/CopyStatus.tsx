/**
 * How this computer's copy of a published artifact stands, in the bar beside its title: "Local copy · 3 changes not
 * synced · synced 10 min ago". It opens a menu (what went wrong and what to do, the next step, a local copy or live,
 * the site's page), with the next step also as a button beside it. A narrow bar keeps the part that matters most, a
 * phone the icon. The times move on by themselves; the state comes from the daemon's events (`copy-actions.ts`).
 */

import { CloudAlert, CloudCheck, CloudDownload, CloudOff, CloudUpload, ExternalLink, GitMerge, LoaderCircle, LogIn, Radio, RefreshCw, TriangleAlert } from 'lucide-react';
import type { ReplicaMode, ReplicaState, ReplicaStatus } from '@openartifactsai/protocol';
import { IconButton, Menu, MenuItem, MenuRadioGroup, MenuRadioItem, MenuSeparator, cn } from '@openartifactsai/ui';
import { ago } from '../../lib/format.ts';
import { t } from '../../lib/i18n.ts';
import { copyLine, copyProblem, shownState, showsCopy, type CopyTone } from '../../lib/local-copy.ts';
import { openExternal } from '../bridge.ts';
import { openConflicts, signInToCopySite, syncCopy, workOn } from '../copy-actions.ts';
import { useNow } from '../hooks.ts';
import { useShell } from '../store.ts';
import { CopyConflicts } from './CopyConflicts.tsx';

const TONE: Record<CopyTone, string> = { quiet: 'text-fg-muted', attention: 'text-warning', danger: 'text-danger' };

/** The state's icon; it turns while a sync runs. */
export function StateIcon({ state, live = false, className }: { state: ReplicaState; live?: boolean; className: string }) {
  if (state === 'syncing') return <LoaderCircle className={cn(className, 'animate-spin motion-reduce:animate-none')} />;
  if (live) return <Radio className={className} />;
  const Icon = { synced: CloudCheck, changed: CloudUpload, behind: CloudDownload, conflict: TriangleAlert, offline: CloudOff, signed_out: CloudOff, failed: CloudAlert }[state];
  return <Icon className={className} />;
}

/** The next step for the copy: sync, settle the conflicts, or sign in; one that runs already cannot be pressed. */
function nextStep(status: ReplicaStatus, running: boolean): { label: string; icon: typeof RefreshCw; run: () => void } {
  const count = status.conflicts.length;
  if (!running && status.state === 'conflict') return { label: t(count === 1 ? 'localCopySettleOne' : 'localCopySettle', { count }), icon: GitMerge, run: openConflicts };
  if (!running && status.state === 'signed_out') return { label: t('localCopySignIn', { site: status.siteName }), icon: LogIn, run: signInToCopySite };
  return { label: t('localCopySyncNow'), icon: RefreshCw, run: () => void syncCopy() };
}

/** One way of working on the artifact, with what it means under it. */
function Way({ mode, name, note }: { mode: ReplicaMode; name: string; note: string }) {
  return (
    <MenuRadioItem value={mode} wrap>
      <span className="block">{name}</span>
      <span className="block text-xs leading-4 text-fg-muted">{note}</span>
    </MenuRadioItem>
  );
}

/** The menu's first lines: the whole state, and why a sync did not go through. */
function Head({ status, line }: { status: ReplicaStatus; line: string }) {
  const problem = copyProblem(status);
  const live = status.mode === 'live';
  return (
    <div className="px-2 pb-1.5 pt-1.5">
      <div className="font-medium first-letter:uppercase">{line}</div>
      <p className={cn('m-0 mt-0.5 text-xs leading-4 [overflow-wrap:anywhere]', problem ? (status.state === 'failed' ? 'text-danger' : 'text-warning') : 'text-fg-muted')} data-copy-problem={problem ? status.state : undefined}>
        {problem ? t(problem.key, problem.vars) : live ? t('localCopyReturns') : t('localCopyWhole', { site: status.siteName })}
        {!problem && !live && status.policy === 'manual' ? ` ${t('localCopyManual')}` : ''}
      </p>
    </div>
  );
}

/** The status and its menu; nothing for an artifact that is not published, or that is live for good. */
export function CopyStatus() {
  const copy = useShell((state) => state.copy);
  const now = useNow();
  const { status } = copy;
  if (!showsCopy(status)) return null;
  const site = status.siteName;
  const state = shownState(copy)!;
  const live = status.mode === 'live';
  const running = state === 'syncing';
  const line = copyLine(copy);
  const main = line ? t(line.main.key, line.main.vars) : null;
  const synced = status.syncedAt ? t('localCopySyncedAt', { when: ago(status.syncedAt, now) }) : t('localCopyNeverSynced');
  const time = !line || line.time ? synced : null;
  const name = t(live ? 'localCopyLiveName' : 'localCopyName');
  const whole = [name, main, time].filter(Boolean).join(' · ');
  const problem = copyProblem(status);
  const step = nextStep(status, running);
  const Step = step.icon;
  return (
    <div data-shell-copy={state} data-shell-copy-mode={status.mode} className="flex min-w-0 shrink-[4] items-center max-sm:shrink-0">
      <Menu
        trigger={
          <button
            type="button"
            aria-label={`${whole}. ${t('localCopyMenu')}`}
            aria-description={problem ? t(problem.key, problem.vars) : undefined}
            title={whole}
            className={cn(
              'inline-flex h-7 min-w-0 items-center gap-1.5 rounded-control px-1.5 text-xs outline-none hover:bg-hover focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-accent data-[popup-open]:bg-hover max-sm:size-8 max-sm:justify-center max-sm:px-0',
              TONE[line?.tone ?? 'quiet'],
            )}
          >
            <StateIcon state={state} live={live} className="size-3.5 shrink-0" />
            <span className="block truncate first-letter:uppercase max-sm:hidden">
              <span className="max-lg:hidden">{name} · </span>
              {main}
              {main && time ? <span className="text-fg-muted max-lg:hidden"> · {time}</span> : null}
              {main ? null : time}
            </span>
          </button>
        }
      >
        <div className="w-[min(20rem,calc(100vw-2rem))]">
          {/* Why the site is away says so itself: the line over it keeps the time. */}
          <Head status={status} line={[state === 'offline' ? null : main, time].filter(Boolean).join(' · ')} />
          {live ? null : (
            <MenuItem icon={<Step className="size-3.5" />} disabled={running} onSelect={step.run} data={{ 'data-copy-step': '' }}>
              {running ? t('localCopySyncing') : step.label}
            </MenuItem>
          )}
          <MenuSeparator />
          <MenuRadioGroup label={t('localCopyWay')} value={status.mode} onValueChange={(mode: ReplicaMode) => void workOn(mode)}>
            <Way mode="local" name={t('localCopyWayLocal')} note={t('localCopyWayLocalNote', { site })} />
            <Way mode="live" name={t('localCopyWayLive')} note={t('localCopyWayLiveNote', { site })} />
          </MenuRadioGroup>
          <MenuSeparator />
          <MenuItem icon={<ExternalLink className="size-3.5" />} onSelect={() => openExternal(status.url)} data={{ 'data-copy-open-site': '' }}>
            {t('localCopyOpenSite', { site })}
          </MenuItem>
        </div>
      </Menu>
      {live ? null : (
        <IconButton
          size="md"
          label={running ? t('localCopySyncing') : step.label}
          aria-disabled={running || undefined}
          data-copy-sync=""
          className={cn('max-sm:hidden', running && 'pointer-events-none opacity-40', state === 'conflict' && 'text-warning hover:text-warning')}
          icon={<Step className="size-3.5" />}
          onClick={() => (running ? undefined : step.run())}
        />
      )}
      <span role="status" className="sr-only" data-copy-said="">
        {copy.said}
      </span>
      <CopyConflicts />
    </div>
  );
}
