/**
 * What changed both here and on the site since the last sync: each item with what either side did, the fields both
 * changed, and the answers it takes, none of them picked for the person. "For the 3 left" answers the rest at once;
 * the end sends every answer in one sync. An item's versions show side by side, and the agent can be asked to join them
 * all by hand. Closing it keeps the answers picked. Of very many only the first are listed; the rest take the answer for
 * the ones left.
 */

import { ChevronDown, ChevronRight, LoaderCircle } from 'lucide-react';
import type { ReplicaConflict, ReplicaSide, ReplicaStatus, ReplicaVersionText } from '@openartifactsai/protocol';
import { Button, Dialog, cn } from '@openartifactsai/ui';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { api, errorText } from '../../lib/api.ts';
import { bytesText } from '../../lib/format.ts';
import { locale, t } from '../../lib/i18n.ts';
import { CONFLICTS_LISTED, answersToSend, changedLines, choicesForRest, choicesOf, conflictName, conflictSaid, fieldsInWords, isPlace, undecided, type LocalCopyState } from '../../lib/local-copy.ts';
import { answerConflict, answerTheRest, askToJoin, closeConflicts, sendAnswers } from '../copy-actions.ts';
import { useAgentName } from '../hooks.ts';
import { useBoot, useShell } from '../store.ts';

/** One version as read: its text, `null` without a file, or why it cannot be shown. */
type Version = ReplicaVersionText | null | { failed: string };

/** Reads the versions of `conflict` that have a file. */
function useVersions(id: string, conflict: ReplicaConflict): Record<ReplicaSide, Version> | null {
  const [versions, setVersions] = useState<Record<ReplicaSide, Version> | null>(null);
  const { path } = conflict;
  const { base, local, site } = conflict.files;
  useEffect(() => {
    let open = true;
    const read = (side: ReplicaSide, file: string | null): Promise<Version> =>
      file === null ? Promise.resolve(null) : api.syncVersion(id, path, side).catch((error: unknown) => ({ failed: errorText(error) }));
    void Promise.all([read('base', base), read('local', local), read('site', site)]).then(([b, l, s]) => open && setVersions({ base: b, local: l, site: s }));
    return () => {
      open = false;
    };
  }, [id, path, base, local, site]);
  return versions;
}

const textOf = (version: Version): string | null => (version && 'text' in version ? version.text : null);

/** One version: its name, then its text with the lines it changed marked, or why there is none. */
function VersionBox({ name, version, missing, place, base, className }: { name: string; version: Version; missing: string; place: boolean; base?: string | null; className?: string }) {
  const text = textOf(version);
  const changed = useMemo(() => (text === null ? new Set<number>() : changedLines(text, base ?? null)), [text, base]);
  const note =
    version === null ? missing
      : 'failed' in version ? t('conflictNoVersion', { error: version.failed })
        : text === null ? (place ? t('conflictNoPreview') : t('conflictNotText', { size: bytesText(version.bytes) }))
          : text === '' ? t('conflictEmpty') : null;
  return (
    <figure className={cn('m-0 flex min-w-0 flex-col', className)}>
      <figcaption className="mb-1 text-xs font-medium text-fg-muted">{name}</figcaption>
      {note !== null ? (
        <p className="m-0 rounded-md border border-line px-2 py-1.5 text-xs text-fg-muted [overflow-wrap:anywhere]">{note}</p>
      ) : (
        <pre tabIndex={0} aria-label={name} className="m-0 max-h-52 min-h-0 flex-1 overflow-auto whitespace-pre-wrap rounded-md border border-line bg-surface-2 px-2 py-1.5 font-mono text-[11px] leading-4 text-fg outline-none [overflow-wrap:anywhere] focus-visible:outline-2 focus-visible:outline-accent">
          {text!.split(/\r?\n/).map((line, index) => (
            <span key={index} className={cn('block min-h-4', changed.has(index) && '-mx-2 bg-accent-soft px-2')} data-changed={changed.has(index) || undefined}>
              {line}
            </span>
          ))}
        </pre>
      )}
    </figure>
  );
}

function Versions({ id, conflict, site }: { id: string; conflict: ReplicaConflict; site: string }) {
  const versions = useVersions(id, conflict);
  if (!versions)
    return (
      <div role="status" className="flex h-10 items-center gap-1.5 text-xs text-fg-muted">
        <LoaderCircle className="size-3.5 animate-spin motion-reduce:animate-none" />
        {t('detailsLoading')}
      </div>
    );
  const base = textOf(versions.base);
  const place = isPlace(conflict);
  return (
    <div data-conflict-versions="" className="mt-2 grid gap-3 sm:grid-cols-2">
      <VersionBox name={t('conflictHere')} version={versions.local} missing={t('conflictNoFile')} place={place} base={base} />
      <VersionBox name={t('conflictThere', { site })} version={versions.site} missing={t('conflictNoFile')} place={place} base={base} />
      <VersionBox name={t('conflictBefore')} version={versions.base} missing={t('conflictNoBase')} place={place} className="sm:col-span-2" />
    </div>
  );
}

function Conflict({ id, conflict, status, answer, busy }: { id: string; conflict: ReplicaConflict; status: ReplicaStatus; answer: LocalCopyState['answers'][string] | undefined; busy: boolean }) {
  const name = useId();
  const [compared, setCompared] = useState(false);
  const site = status.siteName;
  const what = conflictSaid(conflict, site);
  const fields = fieldsInWords(conflict.fields, (key) => t(key));
  const Chevron = compared ? ChevronDown : ChevronRight;
  return (
    <li data-conflict={conflict.path} className="border-t border-line py-3 first:border-t-0 first:pt-1">
      <div className="flex items-start gap-2">
        <div className="min-w-0 flex-1">
          <div id={`${name}-name`} className="truncate font-medium" title={conflict.path}>
            {conflictName(conflict)}
          </div>
          <div id={`${name}-what`} className="text-xs text-fg-muted">
            {t(what.key, what.vars)}
            {fields.length ? <span className="block">{t('conflictFields', { fields: new Intl.ListFormat(locale).format(fields) })}</span> : null}
          </div>
        </div>
        <Button size="sm" variant="ghost" aria-expanded={compared} aria-describedby={`${name}-name`} icon={<Chevron className="size-3.5" />} onClick={() => setCompared(!compared)}>
          {t(compared ? 'conflictCompareHide' : 'conflictCompare')}
        </Button>
      </div>
      <div role="radiogroup" aria-labelledby={`${name}-name`} aria-describedby={`${name}-what`} className="-mx-2 mt-1.5 grid gap-1 sm:grid-flow-col sm:auto-cols-fr">
        {choicesOf(conflict, site).map((choice) => (
          <label key={choice.choice} className={cn('flex cursor-pointer items-start gap-2 rounded-lg px-2 py-1.5', answer === choice.choice ? 'bg-accent-soft' : 'hover:bg-hover')}>
            <input
              type="radio"
              name={name}
              value={choice.choice}
              checked={answer === choice.choice}
              disabled={busy}
              aria-describedby={`${name}-${choice.choice}`}
              className="mt-[3px] size-3.5 shrink-0 accent-accent"
              onChange={() => answerConflict(conflict.path, choice.choice)}
            />
            <span className="flex min-w-0 flex-1 flex-col">
              <span>{t(choice.name)}</span>
              <span id={`${name}-${choice.choice}`} className="text-xs leading-4 text-fg-muted">
                {t(choice.note.key, choice.note.vars)}
              </span>
            </span>
          </label>
        ))}
      </div>
      {compared ? <Versions id={id} conflict={conflict} site={site} /> : null}
    </li>
  );
}

/** The dialog; closed while nothing waits for an answer. */
export function CopyConflicts() {
  const { id } = useBoot();
  const { status, answers, deciding, running } = useShell((state) => state.copy);
  const agent = useAgentName();
  const [asking, setAsking] = useState(false);
  // The list as it was stays while the dialog goes away: a sync that settled them leaves none.
  const shown = useRef<ReplicaConflict[]>([]);
  if (deciding && status) shown.current = status.conflicts;
  const conflicts = deciding ? (status?.conflicts ?? []) : shown.current;
  const busy = running !== null;
  const left = undecided(conflicts, answers).length;
  const count = conflicts.length;
  if (!status) return null;
  const site = status.siteName;
  // What is left when every conflict is answered keeps its row, so nothing moves under the pointer.
  const rest = left ? choicesForRest(conflicts, answers) : choicesForRest(conflicts, {});
  const restLabel = left ? t('conflictRest', { count: left }) : t('conflictRestNone');
  return (
    <Dialog
      open={deciding}
      onOpenChange={(open) => !open && closeConflicts()}
      title={t('conflictTitle', { site })}
      description={t('conflictIntro')}
      className="flex w-[min(44rem,calc(100vw-2rem))] flex-col overflow-hidden max-sm:p-4"
    >
      <div className="-mx-5 min-h-0 flex-1 overflow-y-auto overscroll-contain px-5 max-sm:-mx-4 max-sm:px-4">
        {count > 1 ? (
          <div role="group" aria-label={restLabel} data-conflict-rest={left} className="mb-1 flex flex-wrap items-center gap-1.5 text-xs text-fg-muted">
            <span className="mr-1 tabular-nums">{restLabel}</span>
            {rest.map((choice) => (
              <Button key={choice.choice} size="sm" variant="soft" disabled={!left || busy} data-conflict-all={choice.choice} onClick={() => answerTheRest(choice.choice)}>
                {t(choice.name)}
              </Button>
            ))}
          </div>
        ) : null}
        <ul className="m-0 list-none p-0">
          {conflicts.slice(0, CONFLICTS_LISTED).map((conflict) => (
            <Conflict key={conflict.path} id={id} conflict={conflict} status={status} answer={answers[conflict.path]} busy={busy} />
          ))}
          {count > CONFLICTS_LISTED ? (
            <li data-conflict-more={count - CONFLICTS_LISTED} className="border-t border-line py-3 text-xs text-fg-muted">
              {t('conflictMore', { count: count - CONFLICTS_LISTED })}
            </li>
          ) : null}
        </ul>
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 border-t border-line py-3 text-xs text-fg-muted">
          <span>{t('conflictAgent')}</span>
          <Button
            size="sm"
            variant="soft"
            disabled={asking || busy}
            data-conflict-ask=""
            onClick={() => {
              setAsking(true);
              void askToJoin(agent).finally(() => setAsking(false));
            }}
          >
            {t('conflictAskAgent', { agent })}
          </Button>
        </div>
      </div>
      <div className="-mx-5 border-t border-line px-5 pt-3 max-sm:-mx-4 max-sm:px-4">
        <div className="flex items-center gap-3">
          <span role="status" data-conflict-count="" className="min-w-0 flex-1 text-xs tabular-nums text-fg-muted">
            {t('conflictCount', { done: count - left, count })}
          </span>
          <Button
            size="lg"
            variant="primary"
            data-conflict-finish=""
            disabled={busy || !answersToSend(conflicts, answers)}
            icon={busy ? <LoaderCircle className="size-3.5 animate-spin motion-reduce:animate-none" /> : undefined}
            onClick={() => void sendAnswers()}
          >
            {t(busy ? 'localCopySyncing' : 'conflictFinish')}
          </Button>
        </div>
      </div>
    </Dialog>
  );
}
