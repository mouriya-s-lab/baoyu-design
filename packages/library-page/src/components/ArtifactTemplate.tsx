/**
 * An artifact and templates, on its card's More menu (artifact-template.ts has the rules):
 *
 * - "Made with template X" (or that X is not installed here any more): a line, not an action.
 * - A page made with someone else's template runs restricted: a line saying which sites it may reach, and "Lift
 *   restriction…", which says what lifting it means and asks before it calls `artifacts.unrestrict`. Only the person
 *   lifts it: the daemon refuses the route from inside an agent's session, and nothing here is offered to an agent.
 * - "Save as template…": the template's id, name, where it is kept and its bases, then `types.from` with `asTemplate`;
 *   its answer says where the template is and that `types check` comes next.
 *
 * Both actions go through the host's settings routes (`types.from`, `artifacts.unrestrict`): a host without them shows
 * the lines only.
 */
import { useEffect, useRef, useState, type ReactNode } from 'react';
import type { TypesFromResponse } from '@openartifactsai/protocol';
import type { PageArtifact } from '../library/routes.ts';
import { usePageEnv } from '../env.tsx';
import { isKey, type Translate } from '../i18n.ts';
import { Icon, ICON } from '../look.tsx';
import { usePage } from '../store.ts';
import { canSaveAsTemplate, restrictionSites, templateBaseChoices, templateCheckCommand, templateIdFrom, templateIdProblem } from '../artifact-template.ts';
import { Dialog } from './Dialog.tsx';

type Open = { kind: 'save' | 'lift'; artifact: PageArtifact; returnFocus: HTMLElement | null };

const typeName = (t: Translate, id: string): string => {
  const key = `type.${id}`;
  return isKey(key) ? t(key) : id;
};

/** The line a restricted artifact's card says: its own files, and the sites it may reach. */
export function restrictionText(t: Translate, artifact: Pick<PageArtifact, 'type'>, restricted: NonNullable<PageArtifact['restricted']>): string {
  const sites = restrictionSites(restricted, artifact.type);
  return sites.length ? t('restricted.reaches', { sites: sites.join(', ') }) : t('restricted.reachesNone');
}

/** The card's dialogs: open one with `open`, and put `element` in the page. */
export function useTemplateDialogs(): { open(kind: Open['kind'], artifact: PageArtifact, returnFocus: HTMLElement | null): void; element: ReactNode } {
  const [shown, setShown] = useState<Open | null>(null);
  const close = () => setShown(null);
  return {
    open: (kind, artifact, returnFocus) => setShown({ kind, artifact, returnFocus }),
    element:
      shown === null ? null : shown.kind === 'save' ? (
        <SaveTemplateDialog artifact={shown.artifact} returnFocus={shown.returnFocus} onClose={close} />
      ) : (
        <LiftRestrictionDialog artifact={shown.artifact} returnFocus={shown.returnFocus} onClose={close} />
      ),
  };
}

/** The card menu's items for templates: what it was made with, its restriction, and Save as template. */
export function TemplateMenuItems({ artifact, t, onSave, onLift }: { artifact: PageArtifact; t: Translate; onSave(): void; onLift(): void }) {
  const { settings } = usePageEnv();
  const save = settings !== undefined && canSaveAsTemplate(artifact);
  const lift = settings !== undefined && artifact.restricted !== undefined && artifact.role === undefined;
  if (!artifact.template && !artifact.restricted && !save) return null;
  const name = artifact.template ? artifact.template.name || artifact.template.slug : '';
  return (
    <>
      <div className="oa-menu-rule" role="separator" />
      {artifact.template && (
        <div className="oa-menu-note" role="none" data-testid="card-template">
          {t(artifact.template.installed ? 'template.madeWith' : 'template.madeWithGone', { name })}
        </div>
      )}
      {artifact.restricted && !lift && (
        <div className="oa-menu-note" role="none" data-testid="card-restricted">
          {restrictionText(t, artifact, artifact.restricted)}
        </div>
      )}
      {lift && (
        <button type="button" className="oa-menu-item oa-menu-tall" role="menuitem" aria-haspopup="dialog" data-testid="card-unrestrict" onClick={onLift}>
          <Icon d={ICON.shield} />
          <span className="oa-menu-label">
            {t('restricted.lift')}
            <span className="oa-fs-menu-about">{restrictionText(t, artifact, artifact.restricted!)}</span>
          </span>
        </button>
      )}
      {save && (
        <button type="button" className="oa-menu-item" role="menuitem" aria-haspopup="dialog" data-testid="card-save-template" onClick={onSave}>
          <Icon d={ICON.plus} />
          <span className="oa-menu-label">{t('saveTemplate.entry')}</span>
        </button>
      )}
    </>
  );
}

function SaveTemplateDialog({ artifact, returnFocus, onClose }: { artifact: PageArtifact; returnFocus: HTMLElement | null; onClose(): void }) {
  const { t, settings } = usePageEnv();
  const [id, setId] = useState(() => templateIdFrom(artifact.title));
  const [name, setName] = useState(artifact.title);
  const [scope, setScope] = useState<'user' | 'project'>('user');
  const [bases, setBases] = useState<string[]>([artifact.type]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [made, setMade] = useState<TypesFromResponse | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const done = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (made) done.current?.focus();
    else input.current?.select();
  }, [made]);
  const problem = templateIdProblem(id);
  const title = t('saveTemplate.title');
  if (made) {
    return (
      <Dialog label={title} onClose={onClose} returnFocus={returnFocus} testId="save-template-dialog">
        <h2>{title}</h2>
        <p role="status" data-testid="save-template-done">
          {t('saveTemplate.done', { name: name.trim() || made.id, dir: made.dir })}
        </p>
        <p>
          {t('saveTemplate.next')} <code className="oa-start-code">{templateCheckCommand(made.id)}</code>
        </p>
        {made.notes?.map((note, index) => (
          <p key={index} className="oa-start-help">
            {note}
          </p>
        ))}
        <div className="oa-dialog-actions">
          <button ref={done} type="button" className="oa-btn" data-primary="true" onClick={onClose}>
            {t('saveTemplate.close')}
          </button>
        </div>
      </Dialog>
    );
  }
  return (
    <Dialog label={title} onClose={onClose} returnFocus={returnFocus} testId="save-template-dialog">
      <form
        noValidate
        onSubmit={(event) => {
          event.preventDefault();
          if (problem || busy || !settings) return;
          setBusy(true);
          setError('');
          const body = { artifact: artifact.id, asTemplate: true, id: id.trim(), name: name.trim() || id.trim(), scope, base: bases, ...(scope === 'project' && artifact.project ? { project: artifact.project } : {}) };
          settings.call<TypesFromResponse>('types.from', { body }).then(
            (answer) => {
              setBusy(false);
              setMade(answer);
            },
            (failure: unknown) => {
              setBusy(false);
              setError(failure instanceof Error ? failure.message : String(failure));
            },
          );
        }}
      >
        <h2>{title}</h2>
        <p>{t('saveTemplate.body', { title: artifact.title })}</p>
        <label className="oa-field-label" htmlFor="oa-save-template-id">
          {t('saveTemplate.id')}
        </label>
        <input
          ref={input}
          id="oa-save-template-id"
          data-testid="save-template-id"
          value={id}
          maxLength={64}
          autoComplete="off"
          spellCheck={false}
          {...(problem ? { 'aria-invalid': true, 'aria-describedby': 'oa-save-template-id-problem' } : {})}
          onChange={(event) => setId(event.target.value)}
        />
        <p id="oa-save-template-id-problem" className={problem ? 'oa-field-error' : 'oa-start-help'}>
          {t(problem ?? 'saveTemplate.idHint')}
        </p>
        <label className="oa-field-label" htmlFor="oa-save-template-name">
          {t('saveTemplate.name')}
        </label>
        <input id="oa-save-template-name" data-testid="save-template-name" value={name} maxLength={120} onChange={(event) => setName(event.target.value)} />
        <label className="oa-field-label" htmlFor="oa-save-template-scope">
          {t('saveTemplate.scope')}
        </label>
        <select id="oa-save-template-scope" className="oa-start-select" value={scope} onChange={(event) => setScope(event.target.value === 'project' ? 'project' : 'user')}>
          <option value="user">{t('saveTemplate.scopeUser')}</option>
          {artifact.project && <option value="project">{t('saveTemplate.scopeProject', { project: artifact.project })}</option>}
        </select>
        <fieldset className="oa-start-choice">
          <legend className="oa-field-label">{t('saveTemplate.bases')}</legend>
          <div className="oa-save-template-bases">
            {templateBaseChoices(artifact).map((base) => (
              <label key={base} className="oa-start-check">
                <input
                  type="checkbox"
                  checked={bases.includes(base)}
                  disabled={base === artifact.type}
                  onChange={(event) => setBases((now) => (event.target.checked ? [...now, base] : now.filter((b) => b !== base)))}
                />
                <span>{typeName(t, base)}</span>
              </label>
            ))}
          </div>
        </fieldset>
        <p className="oa-start-help">{t('saveTemplate.basesHint', { type: typeName(t, artifact.type) })}</p>
        {error && (
          <p className="oa-field-error" role="alert">
            {error}
          </p>
        )}
        <div className="oa-dialog-actions">
          <button type="button" className="oa-btn" onClick={onClose}>
            {t('dialog.cancel')}
          </button>
          <button type="submit" className="oa-btn" data-primary="true" data-testid="save-template-submit" disabled={!!problem || busy}>
            {t(busy ? 'saveTemplate.saving' : 'saveTemplate.save')}
          </button>
        </div>
      </form>
    </Dialog>
  );
}

/** Asks before the restriction is lifted. Cancel has the keyboard (the first control), so a repeated Enter lifts nothing. */
function LiftRestrictionDialog({ artifact, returnFocus, onClose }: { artifact: PageArtifact; returnFocus: HTMLElement | null; onClose(): void }) {
  const { t, settings } = usePageEnv();
  const reload = usePage((s) => s.reload);
  const toast = usePage((s) => s.showToast);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const restricted = artifact.restricted ?? { network: [], capabilities: [] };
  const title = t('restricted.confirmTitle', { title: artifact.title });
  return (
    <Dialog label={title} onClose={onClose} returnFocus={returnFocus} testId="unrestrict-dialog">
      <h2>{title}</h2>
      <p>{restrictionText(t, artifact, restricted)}</p>
      {artifact.template && <p>{t('restricted.from', { name: artifact.template.name || artifact.template.slug })}</p>}
      <p>{t('restricted.confirmBody')}</p>
      {error && (
        <p className="oa-field-error" role="alert">
          {error}
        </p>
      )}
      <div className="oa-dialog-actions">
        <button type="button" className="oa-btn" onClick={onClose}>
          {t('dialog.cancel')}
        </button>
        <button
          type="button"
          className="oa-btn"
          data-danger="true"
          data-testid="unrestrict-confirm"
          disabled={busy || !settings}
          onClick={() => {
            if (!settings) return;
            setBusy(true);
            settings.call('artifacts.unrestrict', { body: { id: artifact.id } }).then(
              () => {
                onClose();
                toast(t('restricted.lifted', { title: artifact.title }));
                void reload();
              },
              (failure: unknown) => {
                setBusy(false);
                setError(failure instanceof Error ? failure.message : String(failure));
              },
            );
          }}
        >
          {t('restricted.confirm')}
        </button>
      </div>
    </Dialog>
  );
}
