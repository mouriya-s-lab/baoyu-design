/**
 * Settings → Types: where types are looked for, "Install type" and "New type", the installed types (each with a switch,
 * where it comes from, its version, what its page may use and, for an installed one, which hosts it may reach, Update
 * and Uninstall; Export on the person's own (TypeExport.tsx); "New <type>" on the ones a session can make here), each
 * known project's types with "Trust this project", and the types on the connected sites (with the gallery, a link to
 * it instead: each site is a tab there). "New type" opens its form, which offers "Make a template" (describe it in a
 * sentence, for an agent: gallery/MakeTemplate.tsx) for a template.
 */
import type { TypesProject, TypesResponse, TypeView } from '@openartifactsai/protocol';
import { useEffect, useState } from 'react';
import { Dialog } from '../components/Dialog.tsx';
import { Icon, ICON, TypeIcon, typeStyle } from '../look.tsx';
import { usePage } from '../store.ts';
import { saveTemplateAttribution } from '../template-attribution.ts';
import { SettingsButton, SettingsGroup, SettingsNote, SettingsRow, SettingsSwitch } from './primitives.tsx';
import { ConnectedSiteTypes, useSites } from './SiteTypes.tsx';
import { errorText, Loading, Tag, useRead, useSettings } from './shared.tsx';
import { MakeTemplateDialog } from '../gallery/MakeTemplate.tsx';
import { canExport, useTypeExport } from './TypeExport.tsx';
import { InstallTypeDialog, NewTypeDialog, type InstallOpen } from './TypeDialogs.tsx';

/** What happened last, said at the head of the section. */
type Said = { tone: 'success' | 'danger'; text: string } | null;

/** A type's icon: a built-in one's own, a generic one otherwise (no picture is fetched). */
export function SettingsTypeIcon({ id, builtin }: { id: string; builtin: boolean }) {
  return (
    <span className="oa-set-type-icon" style={builtin ? typeStyle(id) : undefined} data-builtin={builtin}>
      {builtin ? <TypeIcon type={id} size={16} /> : <Icon d={ICON.types} size={16} />}
    </span>
  );
}

/** One type: its switch, where it comes from, what it may use; New, Export, Update, Uninstall. */
function TypeRow({
  type,
  creatable,
  exporting,
  onToggle,
  onCreate,
  onExport,
  onUpdate,
  onUninstall,
}: {
  type: TypeView;
  creatable: boolean;
  /** Export is zipping this one. */
  exporting: boolean;
  onToggle(next: boolean): void;
  onCreate(): void;
  onExport(): void;
  onUpdate(): void;
  onUninstall(): void;
}) {
  const { t } = useSettings();
  const source = type.source === 'installed' ? 'sourceInstalled' : type.source === 'builtin' ? 'sourceBuiltin' : 'sourceLocal';
  const exportable = canExport(type);
  return (
    <SettingsRow
      data-type-id={type.id}
      data-type-scope={type.scope}
      className="oa-set-type"
      label={
        <>
          <SettingsTypeIcon id={type.id} builtin={type.source === 'builtin'} />
          <span className="oa-set-type-name">
            {type.title}
            <span className="oa-set-muted"> {type.id}</span>
          </span>
        </>
      }
      detail={
        <>
          <span className="oa-set-tags">
            <Tag>{t(source)}</Tag>
            {(type.source === 'local' || !type.source) && <Tag>{type.scope}</Tag>}
            <Tag>{type.runtime}</Tag>
            {type.version && <Tag>v{type.version}</Tag>}
            {type.blocked ? <Tag tone="warning">{t('gallery.blocked')}</Tag> : !type.enabled && <Tag tone="warning">{t('disabled')}</Tag>}
            {type.shadowedBy && <Tag tone="warning">{t('shadowedBy', { root: type.shadowedBy })}</Tag>}
          </span>
          {type.description && <span className="oa-set-hint oa-set-clamp">{type.description}</span>}
          {type.capabilities?.length ? (
            <span data-testid="type-capabilities" className="oa-set-hint">
              {t('typeCapabilities', { list: type.capabilities.join(', ') })}
            </span>
          ) : null}
          {type.source === 'installed' && (
            <>
              <span data-testid="type-network" className="oa-set-hint">
                {type.network?.length ? t('typeNetwork', { list: type.network.join(', ') }) : t('noNetwork')}
              </span>
              {type.installedFrom && <span className="oa-set-hint oa-set-faint oa-set-wrap">{t('installedFrom', { source: type.installedFrom })}</span>}
            </>
          )}
          {type.blocked && <SettingsNote tone="warning">{type.blocked}</SettingsNote>}
          {type.problems.length > 0 && <SettingsNote tone="warning">{type.problems.join(' ')}</SettingsNote>}
          {(creatable || exportable || type.source === 'installed') && (
            <span className="oa-set-actions">
              {creatable && (
                <SettingsButton onClick={onCreate}>
                  <Icon d={ICON.plus} size={12} />
                  {t('newOf', { type: type.title })}
                </SettingsButton>
              )}
              {exportable && (
                <SettingsButton data-testid="type-export" disabled={exporting} onClick={onExport}>
                  <Icon d={ICON.share} size={12} />
                  {exporting ? t('exporting') : t('exportType')}
                </SettingsButton>
              )}
              {type.source === 'installed' && (
                <>
                  <SettingsButton data-testid="type-update" onClick={onUpdate}>
                    <Icon d={ICON.refresh} size={12} />
                    {t('updateType')}
                  </SettingsButton>
                  <SettingsButton variant="danger" data-testid="type-uninstall" onClick={onUninstall}>
                    <Icon d={ICON.trash} size={12} />
                    {t('uninstallType')}
                  </SettingsButton>
                </>
              )}
            </span>
          )}
        </>
      }
    >
      <SettingsSwitch checked={type.enabled} disabled={!!type.blocked} aria-label={t(type.enabled ? 'turnTypeOff' : 'turnTypeOn', { type: type.title })} onChange={onToggle} />
    </SettingsRow>
  );
}

/**
 * The section. `canCreate`: the page can start a session (its "New" buttons work). `gallery`: the page has the gallery,
 * where the connected sites' types are (this section only links there, and does not read them).
 */
export function TypesSection({ canCreate, gallery = false }: { canCreate: boolean; gallery?: boolean }) {
  const { api, t } = useSettings();
  const types = useRead<TypesResponse>('types');
  const sites = useSites(!gallery);
  const openGallery = usePage((s) => s.openGallery);
  const tiles = usePage((s) => s.types);
  const create = usePage((s) => s.create);
  const [installing, setInstalling] = useState<InstallOpen | null>(null);
  // New type: its form, or "Make a template" (a sentence for an agent), which the form offers.
  const [making, setMaking] = useState<'form' | 'describe' | null>(null);
  const [uninstalling, setUninstalling] = useState<TypeView | null>(null);
  const [savingAttribution, setSavingAttribution] = useState(false);
  const [said, setSaid] = useState<Said>(null);
  const exporter = useTypeExport(setSaid);

  const templateAttribution = types.data?.templateAttribution;
  useEffect(() => {
    if (typeof templateAttribution === 'boolean') saveTemplateAttribution(templateAttribution);
  }, [templateAttribution]);

  const toggleAttribution = async (enabled: boolean) => {
    if (savingAttribution) return;
    setSavingAttribution(true);
    setSaid(null);
    try {
      await api.call('types.attribution', { body: { enabled } });
      saveTemplateAttribution(enabled);
      types.again();
    } catch (failure) {
      setSaid({ tone: 'danger', text: t('couldNotSaveTemplateAttribution', { error: errorText(failure) }) });
    }
    setSavingAttribution(false);
  };

  /** Runs a write, reads the list again, and says how it went (only a failure, unless `done` words it). */
  const act = async (route: Parameters<typeof api.call>[0], body: unknown, failed: 'couldNotToggleType' | 'couldNotTrust' | 'couldNotUninstall', done?: string) => {
    setSaid(null);
    try {
      await api.call(route, { body });
      types.again();
      if (done) setSaid({ tone: 'success', text: done });
    } catch (failure) {
      setSaid({ tone: 'danger', text: t(failed, { error: errorText(failure) }) });
    }
  };
  // `project`: the folder of the project whose type it is (Export finds it there).
  const row = (type: TypeView, project?: string) => (
    <TypeRow
      key={`${type.root}:${type.id}`}
      type={type}
      creatable={canCreate && type.enabled && tiles.some((tile) => tile.id === type.id)}
      exporting={exporter.exporting === type.id}
      onToggle={(next) => void act(next ? 'types.enable' : 'types.disable', { id: type.id }, 'couldNotToggleType')}
      onCreate={() => create(type.id)}
      onExport={() => {
        setSaid(null);
        void exporter.run({ id: type.id, title: type.title, scope: type.scope, ...(project ? { project } : {}) });
      }}
      onUpdate={() => setInstalling({ update: type.id })}
      onUninstall={() => setUninstalling(type)}
    />
  );
  const installOpen = (open: InstallOpen) => {
    setSaid(null);
    setInstalling(open);
  };

  if (!types.data) return types.error ? <SettingsNote tone="danger">{t('couldNotLoad', { error: types.error })}</SettingsNote> : <Loading t={t} />;
  const list = types.data;
  const roots = list.roots.map((root) => `${root.dir} (${root.scope})`).join(', ');
  const user = list.roots.find((root) => root.scope === 'user')?.dir;
  return (
    <div className="oa-set-stack">
      {types.error && <SettingsNote tone="danger">{t('couldNotLoad', { error: types.error })}</SettingsNote>}
      {said && (
        <SettingsNote tone={said.tone} {...(said.tone === 'success' ? { role: 'status' } : {})}>
          {said.text}
        </SettingsNote>
      )}
      {typeof list.templateAttribution === 'boolean' && (
        <SettingsGroup title={t('templateAttributionGroup')}>
          <SettingsRow label={t('templateAttribution')} labelId="oa-template-attribution" hint={t('templateAttributionHint')}>
            <SettingsSwitch
              checked={list.templateAttribution}
              disabled={savingAttribution}
              aria-labelledby="oa-template-attribution"
              data-testid="template-attribution-switch"
              onChange={(on) => void toggleAttribution(on)}
            />
          </SettingsRow>
        </SettingsGroup>
      )}
      <SettingsGroup
        title={t('typesHere')}
        action={
          <>
            <SettingsButton data-testid="install-type" onClick={() => installOpen({})}>
              <Icon d={ICON.download} size={12} />
              {t('installType')}
            </SettingsButton>
            <SettingsButton data-testid="new-type" onClick={() => setMaking('form')}>
              <Icon d={ICON.plus} size={12} />
              {t('newType')}
            </SettingsButton>
          </>
        }
      >
        <SettingsRow
          hint={user ? t('typesExplain', { user }) : t('typesExplainNoUser')}
          detail={roots && <span className="oa-set-hint oa-set-faint oa-set-wrap">{t('typeRoots', { roots })}</span>}
        />
        {list.types.length ? list.types.map((type) => row(type)) : <SettingsRow hint={t('noTypes')} />}
      </SettingsGroup>
      {(list.projects ?? []).map((project: TypesProject) => (
        <SettingsGroup
          key={project.dir}
          data-project={project.dir}
          title={<span className="oa-set-wrap">{t('projectTypes', { dir: project.dir })}</span>}
          action={
            <SettingsButton
              variant={project.trusted ? 'default' : 'primary'}
              onClick={() => void act('types.trust', { dir: project.dir, trusted: !project.trusted }, 'couldNotTrust')}
            >
              {!project.trusted && <Icon d={ICON.shield} size={12} />}
              {t(project.trusted ? 'untrustProject' : 'trustProject')}
            </SettingsButton>
          }
        >
          {!project.trusted && <SettingsRow detail={<SettingsNote tone="warning">{t('projectUntrusted')}</SettingsNote>} />}
          {project.types.map((type) => row(type, project.dir))}
        </SettingsGroup>
      ))}
      {gallery ? (
        <div className="oa-set-inline" data-testid="types-gallery-link">
          <span className="oa-set-hint">{t('gallery.sitesMoved')}</span>
          <SettingsButton onClick={() => openGallery()}>{t('gallery.open')}</SettingsButton>
        </div>
      ) : (
        <ConnectedSiteTypes sites={sites} onInstall={installOpen} />
      )}
      {installing && (
        <InstallTypeDialog
          opened={installing}
          onClose={() => setInstalling(null)}
          onDone={(text) => {
            setInstalling(null);
            setSaid({ tone: 'success', text });
            types.again();
            // How the sites' types stand here may have changed.
            if (sites.sites) sites.load();
          }}
        />
      )}
      {making === 'form' && <NewTypeDialog onClose={() => setMaking(null)} onMade={types.again} onDescribe={() => setMaking('describe')} />}
      {making === 'describe' && <MakeTemplateDialog onClose={() => setMaking(null)} onForm={() => setMaking('form')} />}
      {exporter.dialog}
      {uninstalling && (
        <Dialog label={t('uninstallType')} onClose={() => setUninstalling(null)}>
          <h2>{t('uninstallType')}</h2>
          <p>{t('uninstallConfirm', { type: uninstalling.title })}</p>
          <div className="oa-dialog-actions">
            <button type="button" className="oa-btn" onClick={() => setUninstalling(null)}>
              {t('dialog.cancel')}
            </button>
            <button
              type="button"
              className="oa-btn"
              data-danger="true"
              data-testid="type-uninstall-confirm"
              onClick={() => {
                const type = uninstalling;
                setUninstalling(null);
                void act('types.uninstall', { id: type.id }, 'couldNotUninstall', t('typeUninstalled', { type: type.title }));
              }}
            >
              {t('uninstallType')}
            </button>
          </div>
        </Dialog>
      )}
    </div>
  );
}
