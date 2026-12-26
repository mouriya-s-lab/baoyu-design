/**
 * A page made with someone else's template runs restricted (`ArtifactView.restricted`): it reaches only its own files
 * and the sites the template declared. This bar above the page says so, and offers to lift the restriction: the person
 * confirms first (what lifting it means, and whose template it is), then `artifacts.unrestrict`, and the page opens
 * again without it. An agent needs full access to do the same via the CLI. A site's page or a snapshot
 * shows the bar without the button.
 */
import { ShieldAlert } from 'lucide-react';
import { useState } from 'react';
import { Button, ConfirmDialog } from '@openartifactsai/ui';
import { api, errorText } from '../../lib/api.ts';
import { t } from '../../lib/i18n.ts';
import { refreshArtifact, retryBoot } from '../actions.ts';
import { useRole } from '../hooks.ts';
import { useBoot, useShell } from '../store.ts';

/** The sites, as their hosts: what the bar lists. */
const hostsOf = (network: readonly string[]): string[] =>
  network.map((site) => {
    try {
      return new URL(site).host || site;
    } catch {
      return site;
    }
  });

/** The bar, while the artifact is restricted; nothing otherwise. */
export function RestrictedNotice() {
  const boot = useBoot();
  const role = useRole();
  const artifact = useShell((state) => state.artifact);
  const [confirming, setConfirming] = useState(false);
  const [error, setError] = useState('');
  const restricted = artifact?.restricted;
  if (!restricted || boot.pending) return null;
  // The board editors load their fonts from Google's; a page has only what its template names.
  const sites = [...(artifact.type === 'page' ? [] : ['Google Fonts']), ...hostsOf(restricted.network)];
  const liftable = !boot.cloud && !boot.typeServer && !boot.snapshot && role === 'owner';
  const name = artifact.template?.name || artifact.template?.slug || '';
  return (
    <div role="status" data-testid="restricted-notice" className="m-0 flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1.5 border-b border-line bg-surface-2 px-4 py-2 text-xs text-fg-muted">
      <ShieldAlert className="size-3.5 shrink-0 text-warning" />
      <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{sites.length ? t('restrictedNotice', { sites: sites.join(', ') }) : t('restrictedNoticeNone')}</span>
      {error ? <span className="text-danger">{error}</span> : null}
      {liftable ? (
        <Button size="md" data-testid="restricted-lift" onClick={() => setConfirming(true)}>
          {t('restrictedLift')}
        </Button>
      ) : null}
      <ConfirmDialog
        open={confirming}
        onOpenChange={setConfirming}
        title={t('restrictedConfirmTitle', { title: artifact.title })}
        description={<span className="[overflow-wrap:anywhere]">{t('restrictedConfirmBody', { name })}</span>}
        confirmLabel={t('restrictedConfirm')}
        cancelLabel={t('cancel')}
        danger
        guardEarlyPress
        initialFocus="cancel"
        onConfirm={() => {
          setError('');
          api.unrestrict(boot.id).then(
            async () => {
              // The library event may already have reopened the page. Retry here if the detail read failed.
              await refreshArtifact();
              if (useShell.getState().boot === boot) await retryBoot();
            },
            (failure: unknown) => setError(t('restrictedFailed', { error: errorText(failure) })),
          );
        }}
      />
    </div>
  );
}
