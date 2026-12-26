/**
 * A card's content block, under its Copy link: how what people get keeps up. Its address is not repeated here (Copy
 * link copies it, and its ⋯ opens it); the switches are on the card's settings page (../CardSettings.tsx).
 *
 * - A snapshot: when it was updated, Update now, an upload's progress, why the last upload failed.
 * - Live: the earlier snapshot link that leads to it, how the sync stands and the changes waiting, Sync now, how this
 *   computer works on it (a local copy or live, ./LocalCopy.tsx), and a dashboard's data.
 * - Either, in library folders shared on the site: the first of them ("In the folder X", and how many more).
 */

import type { ShareSiteView, WebShareProgress } from '@openartifactsai/protocol';
import { Check, CloudOff, Folder, LoaderCircle } from 'lucide-react';
import { useContext } from 'react';
import { cn } from '@openartifactsai/ui';
import { ago } from '../../../../lib/format.ts';
import { locale, t } from '../../../../lib/i18n.ts';
import { hostLabel, syncText, type SyncView } from '../../../../lib/publish.ts';
import { folderLine, liveSync } from '../../../../lib/share-targets.ts';
import { offersSwitch } from '../../../model.ts';
import { autoNote, isRunning, progressShare, progressText } from '../../../../lib/web-share.ts';
import { refreshDataHere, setDataPublish } from '../../../actions.ts';
import { copySiteLink, signInSite, updateShare } from '../../../share-actions.ts';
import { useShell } from '../../../store.ts';
import { CopyButton, LayersContext, PanelButton } from '../parts.tsx';
import { CopySyncLine, WorkOnIt } from './LocalCopy.tsx';

/** An upload under way: how far, as a bar and a sentence. */
export function ProgressRow({ progress }: { progress: WebShareProgress }) {
  const text = progressText(progress);
  const value = Math.round(progressShare(progress) * 100);
  return (
    <div data-share-progress={progress.phase} className="mt-1">
      <div role="progressbar" aria-label={t(text.key, text.vars)} aria-valuemin={0} aria-valuemax={100} aria-valuenow={value} className="h-1.5 overflow-hidden rounded-full bg-surface-2">
        <div className="h-full rounded-full bg-accent transition-[width] duration-200" style={{ width: `${value}%` }} />
      </div>
      <div role="status" className="mt-1 flex items-center gap-1.5 text-note text-fg-muted">
        <LoaderCircle className="size-3.5 shrink-0 animate-spin" />
        {t(text.key, text.vars)}
      </div>
    </div>
  );
}

/**
 * The library folders shared on the card's site that take the artifact: "In the folder X" (and how many more), which
 * opens that folder on the home page where this Shell may leave the artifact (a host with its own way between artifacts
 * keeps it as words). Its own link is the card's link, also when it was shared through them.
 */
function FoldersOf({ card }: { card: ShareSiteView }) {
  const navigate = useShell((state) => offersSwitch(state.host));
  const target = card.target!;
  const line = folderLine(target);
  if (!line) return null;
  const href = `/#folder/${encodeURIComponent(line.id)}`;
  const label = t('folderIn', { name: line.name });
  return (
    <div data-share-folders={card.site.id} className="mt-1">
      <div className="flex min-h-7 items-center gap-1.5 text-note text-fg-muted">
        <Folder className="size-3.5 shrink-0" />
        <span className="min-w-0 flex-1 truncate">
          {navigate ? (
            <a
              href={href}
              data-share-folder={line.id}
              className="text-accent hover:underline"
              onClick={(event) => {
                event.preventDefault();
                location.href = href;
              }}
            >
              {label}
            </a>
          ) : (
            <span data-share-folder={line.id}>{label}</span>
          )}
          {line.more ? <span data-share-folder-more={line.more}>{t('folderMore', { count: String(line.more) })}</span> : null}
        </span>
      </div>
    </div>
  );
}

/** A snapshot on a site: its revision, and Update now. `enabled`: sharing to the web is on here. */
export function SnapshotContent({ card, enabled }: { card: ShareSiteView; enabled: boolean }) {
  const busy = useShell((state) => state.sharing.busy);
  const target = card.target!;
  const status = card.snapshot ?? null;
  const site = card.site.id;
  const signedIn = card.site.signedIn.includes('snapshot');
  const progress = status?.progress && isRunning(status.progress) ? status.progress : null;
  const updating = busy === `${site}:update` || progress?.kind === 'update';
  const note = status ? autoNote(status.auto, (iso) => new Date(iso).toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' })) : null;
  return (
    <section data-share-block="content" data-share-content="snapshot" className="mt-1">
      <FoldersOf card={card} />
      {target.updated_at ? (
        <div className="flex min-h-9 items-center gap-2">
          <span data-share-updated="" className="min-w-0 flex-1 truncate text-fg-muted">
            {t('wsUpdatedAgo', { when: ago(target.updated_at) })}
            {target.behind ? <span data-share-behind=""> · {t('wsBehind')}</span> : null}
          </span>
          {enabled ? (
            <PanelButton
              size="sm"
              variant="soft"
              disabled={!!busy || !signedIn || !!progress}
              data-share-update=""
              icon={updating ? <LoaderCircle className="size-3.5 animate-spin" /> : undefined}
              onClick={() => void updateShare(site)}
            >
              {updating ? t('wsUpdating') : t('wsUpdateNow')}
            </PanelButton>
          ) : null}
        </div>
      ) : null}
      {progress ? <ProgressRow progress={progress} /> : null}
      {!enabled ? (
        <p role="status" className="mb-0 mt-1 text-note text-warning">
          {t('wsOffShared')}
        </p>
      ) : null}
      {note && enabled ? (
        <p data-share-auto-note={status?.auto.code ?? ''} className="mb-0 mt-1 text-note text-warning">
          {t(note.key, note.vars)}
        </p>
      ) : target.error && target.state === 'failed' ? (
        <p role="alert" data-share-failed={target.error.code} className="mb-0 mt-1 text-note text-danger">
          {target.error.message}
        </p>
      ) : null}
    </section>
  );
}

const SYNC_TONE: Record<SyncView['kind'], string> = {
  in_sync: 'text-success',
  waiting: 'text-fg-muted',
  offline: 'text-warning',
  signed_out: 'text-warning',
  failed: 'text-danger',
};

/** A snapshot turned into this live share: its earlier link, which leads here now, to copy. */
function RedirectedFrom({ card }: { card: ShareSiteView }) {
  const url = card.target?.redirectedFrom;
  if (!url) return null;
  const which = `${card.site.id}:redirected`;
  return (
    <div data-share-redirected={url} className="flex min-h-9 items-center gap-2 text-note text-fg-muted" title={url}>
      <span className="min-w-0 flex-1">
        <span className="block">{t('redirectedFrom')}</span>
        <span className="block truncate">{url}</span>
      </span>
      <CopyButton which={which} url={url} onCopy={() => void copySiteLink(which, url)} />
    </div>
  );
}

/** A live share on a site: how the sync stands, the changes waiting, a dashboard's data. */
export function LiveContent({ card }: { card: ShareSiteView }) {
  const busy = useShell((state) => state.sharing.busy);
  const copy = useShell((state) => state.copy.status);
  const detail = card.live;
  const site = card.site.id;
  const host = card.site.url ?? '';
  if (!detail) {
    return (
      <section data-share-block="content" data-share-content="live" className="mt-1">
        <RedirectedFrom card={card} />
        <FoldersOf card={card} />
      </section>
    );
  }
  if (copy?.mode === 'local')
    return (
      <section data-share-block="content" data-share-content="live" className="mt-1">
        <RedirectedFrom card={card} />
        <FoldersOf card={card} />
        <CopySyncLine />
        <WorkOnIt status={copy} />
        {detail.dataPublish !== null ? <PublishedData host={hostLabel(host)} showError /> : null}
      </section>
    );
  const sync = liveSync(card.site, detail);
  const text = syncText(sync, host, ago);
  const syncing = busy === `${site}:update`;
  return (
    <section data-share-block="content" data-share-content="live" className="mt-1">
      <RedirectedFrom card={card} />
      <FoldersOf card={card} />
      {detail.autoPending ? (
        <div role="status" data-share-auto-pending="" className="mt-0.5 flex items-start gap-1.5 text-note text-fg-muted">
          <LoaderCircle className="mt-px size-3.5 shrink-0 animate-spin" />
          <span className="min-w-0 flex-1">{t('pubAutoPublishing', { host: hostLabel(host) })}</span>
        </div>
      ) : null}
      <div className={cn('mt-0.5 flex items-start gap-1.5 text-note', SYNC_TONE[sync.kind])} role="status" data-share-sync={sync.kind}>
        {sync.kind === 'in_sync' ? <Check className="mt-px size-3.5 shrink-0" /> : sync.kind === 'waiting' ? <LoaderCircle className="mt-px size-3.5 shrink-0" /> : <CloudOff className="mt-px size-3.5 shrink-0" />}
        <span className="min-w-0 flex-1 break-words">
          {t(text.key, text.vars)}
          {(sync.kind === 'offline' || sync.kind === 'failed') && sync.count ? ` · ${t(sync.count === 1 ? 'pubWaitingOne' : 'pubWaiting', { count: sync.count })}` : ''}
        </span>
        {sync.kind === 'signed_out' ? (
          <button type="button" className="shrink-0 text-accent hover:underline" onClick={() => void signInSite(site, 'live')}>
            {t('pubReconnect')}
          </button>
        ) : sync.kind !== 'in_sync' ? (
          <button type="button" data-share-sync-now="" disabled={!!busy} className="shrink-0 text-accent hover:underline disabled:opacity-45" onClick={() => void updateShare(site)}>
            {syncing ? t('wsUpdating') : t('wsUpdateNow')}
          </button>
        ) : null}
      </div>
      <p className="mb-0 mt-1 text-note text-fg-muted">{t('pubOpensThere')}</p>
      {copy ? <WorkOnIt status={copy} /> : null}
      {detail.dataPublish !== null ? <PublishedData host={hostLabel(host)} showError /> : null}
    </section>
  );
}

/**
 * A dashboard shared live: its data on the site (when the rows are as of, why the last refresh failed, "Refresh
 * now" and "Stop publishing data", which asks first), or not yet, with "Publish its data". Nothing for other artifacts.
 */
export function PublishedData({ host, showError = false }: { host: string; showError?: boolean }) {
  const layers = useContext(LayersContext);
  const data = useShell((state) => state.publish.data);
  const busy = useShell((state) => state.publish.busy);
  const error = useShell((state) => state.publish.error);
  if (!data?.live) return null;
  if (!data.publish)
    return (
      <div data-publish-data="pending" className="mt-2 flex items-start gap-2 text-note text-fg-muted">
        <span className="min-w-0 flex-1">{t('pubDataPending')}</span>
        <PanelButton size="sm" variant="soft" disabled={!!busy} data-publish-data-confirm="" onClick={() => void setDataPublish(true)}>
          {t('pubDataConfirm')}
        </PanelButton>
      </div>
    );
  return (
    <div data-publish-data="on" className="mt-2 text-note text-fg-muted">
      <div>{data.at ? t('pubDataAsOf', { time: new Date(data.at).toLocaleString() }) : t('pubDataNone')}</div>
      {data.lastError ? <div className="text-warning">{t('pubDataFailed', { reason: data.lastError })}</div> : null}
      {showError && error ? <div role="alert" className="text-danger">{error}</div> : null}
      <div className="mt-1 flex flex-wrap justify-end gap-2">
        <PanelButton
          size="sm"
          variant="soft"
          disabled={!!busy || data.running}
          data-publish-data-refresh=""
          icon={busy === 'data-refresh' || data.running ? <LoaderCircle className="size-3.5 animate-spin" /> : undefined}
          onClick={() => void refreshDataHere()}
        >
          {busy === 'data-refresh' || data.running ? t('pubDataRefreshing') : t('pubDataRefresh')}
        </PanelButton>
        <PanelButton
          size="sm"
          variant="soft"
          tone="danger"
          disabled={!!busy}
          data-publish-data-stop=""
          onClick={() =>
            layers.ask({
              title: t('pubDataStopTitle'),
              body: t('pubDataStopBody', { host }),
              ok: t('pubDataStop'),
              run: () => void setDataPublish(false),
            })
          }
        >
          {t('pubDataStop')}
        </PanelButton>
      </div>
    </div>
  );
}
