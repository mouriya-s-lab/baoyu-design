/**
 * A template's details, two columns: its pictures, large, with the previous and next and a strip of them; then its
 * name (marked Official for the official marketplace's), one line of where it comes from, its version and license and
 * what it is based on, how often an official one was installed, what it does, what its start form will ask, and a box of facts: whether it reaches any site,
 * the capabilities it uses (the package's own, once it is read), the line every agent session is told, and its SKILL.md
 * behind Show (read when the details open, `types.preview`, which also stages the package). Under the box, what an
 * update changes from the installed copy and the package's warnings; at the foot, a note when it is not installed yet
 * and how big it is.
 *
 * Under what the start form asks, the prompt to use it from an agent instead (template-prompt.ts), in a box the person
 * can add what to make to, with Copy (PromptBox.tsx); for one not installed yet it says the agent needs it installed
 * first.
 *
 * Beside its name, at the top right, where they stay as the details scroll: Use this template (as the card's Use),
 * Install (under another id, for one whose id another type has here), Update to <version>, Export (one of the
 * person's own types folder: settings/TypeExport.tsx), and Uninstall. Install,
 * Update and Uninstall act at once, on the person's click: the button says it is installing, updating or
 * uninstalling, and one that failed says why under the name and turns to Retry, which reads the package again. What
 * installs is the package these details were read from: what it brings is all on screen by then, so nothing asks
 * again. Use this template on one not installed: an official template's opens its install-and-start dialog
 * (TemplateUse.tsx); a third party's installs at the click, as Install does, then starts. A type no source here lists
 * is asked about before it is uninstalled: these details could not install it again. So is a template of a
 * marketplace that sits in the person's own types folder ("Published from this computer"): it was never installed, so
 * its folder goes to the library's trash, and the question names the folder. A link that asks to install an entry only
 * opens its details; the click is the person's.
 *
 * On a narrow page (a side panel) the details take the whole page: a bar with back and the name, what scrolls, and a
 * footer with the same buttons, the failure above them.
 */
import type { TypePackagePreview } from '@openartifactsai/protocol';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { Dialog } from '../components/Dialog.tsx';
import { PanelBar, useNarrow } from '../components/Panel.tsx';
import { PromptBox } from '../components/PromptBox.tsx';
import type { Translate } from '../i18n.ts';
import { Icon, ICON } from '../look.tsx';
import { SettingsButton, SettingsNote } from '../settings/primitives.tsx';
import { errorText, useSettings } from '../settings/shared.tsx';
import { Changes } from '../settings/TypeDialogs.tsx';
import { useTypeExport } from '../settings/TypeExport.tsx';
import { fileSizeText } from '../start-form.ts';
import { InstallCounted, useInstallCounted } from '../statistics.tsx';
import { usePage } from '../store.ts';
import { GalleryImage } from './GalleryImage.tsx';
import { askedOf, cardOffer, cardStartView, isInstalledCard, previewBody, removalOf, templateFlow, type GalleryCard } from './logic.ts';
import { cardTypeUrl } from './template-prompt.ts';
import { basedOnText, CardArt, filesText, InstallCount, OfficialMark, standingText } from './TemplateCard.tsx';
import type { MarketState } from './useGallery.ts';

export { builtinName, standingText } from './TemplateCard.tsx';

/** Where a card comes from, in one line: `slug@marketplace`, the site, or this computer. */
export function cardFrom(card: Pick<GalleryCard, 'source' | 'id'>, t: Translate): string {
  if (card.source.kind === 'marketplace') return `${card.id}@${card.source.name}`;
  if (card.source.kind === 'site') return `${card.id} · ${card.source.remote}`;
  return `${card.id} · ${t('gallery.local')}`;
}

/** An id to suggest for an entry whose id another type has here: `<id>-<where it comes from>`. */
export function otherId(card: Pick<GalleryCard, 'source' | 'id'>): string {
  const from = card.source.kind === 'marketplace' ? card.source.name : card.source.kind === 'site' ? card.source.remote : 'copy';
  return `${card.id}-${from}`.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/-+/g, '-').slice(0, 64).replace(/-$/, '');
}

const hostOf = (address: string): string => {
  try {
    return new URL(address).host;
  } catch {
    return address;
  }
};

/** The pictures, one at a time and large, with the previous and next over it and a strip of them under it. */
function Pictures({ images, t }: { images: readonly string[]; t: Translate }) {
  const [at, setAt] = useState(0);
  const n = images.length;
  const shown = Math.min(at, n - 1);
  const label = (i: number) => t('gallery.picture', { n: String(i + 1), count: String(n) });
  return (
    <div className="oa-gshow" data-testid="gallery-pictures" data-at={shown}>
      <div className="oa-gshow-frame">
        <GalleryImage key={images[shown]} route={images[shown]!} alt={label(shown)} className="oa-gshow-img" fallback={<span className="oa-gshow-empty" aria-hidden="true" />} />
        {n > 1 && (
          <>
            <button type="button" className="oa-gshow-step" data-side="prev" aria-label={t('gallery.prev')} data-testid="gallery-picture-prev" onClick={() => setAt((shown - 1 + n) % n)}>
              <Icon d="M10 3.5 5.5 8l4.5 4.5" size={16} />
            </button>
            <button type="button" className="oa-gshow-step" data-side="next" aria-label={t('gallery.next')} data-testid="gallery-picture-next" onClick={() => setAt((shown + 1) % n)}>
              <Icon d="m6 3.5 4.5 4.5L6 12.5" size={16} />
            </button>
          </>
        )}
      </div>
      {n > 1 && (
        <div className="oa-gshow-strip">
          {images.map((route, i) => (
            <button key={route} type="button" className="oa-gshow-thumb" aria-label={label(i)} aria-current={i === shown ? 'true' : undefined} onClick={() => setAt(i)}>
              <GalleryImage route={route} alt="" className="oa-gshow-thumb-img" fallback={<span className="oa-gshow-empty" aria-hidden="true" />} />
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

/** Its SKILL.md, read with the package when the details open. */
type SkillRead = { status: 'loading' } | { status: 'ready'; preview: TypePackagePreview } | { status: 'error'; error: string } | { status: 'none' };

/** What the details are doing now: `using`, Use this template installing a third party's before it starts. */
type Doing = 'using' | 'installing' | 'updating' | 'uninstalling' | null;

/** Which button's work failed: its own button turns to Retry. */
type Failed = { what: 'use' | 'install' | 'uninstall' | 'update'; text: string };

/** How the card stands after what was just done here, until the sources are read again and say so themselves. */
type Settled = Pick<GalleryCard, 'standing' | 'local'>;

/** A button beside the name: its words, or that it is at work, or Retry after it failed. */
function ActButton({
  testId,
  icon,
  label,
  working,
  failed,
  primary,
  disabled,
  onClick,
  t,
}: {
  testId: string;
  /** Its icon, if it has one (Retry always has its own). */
  icon?: string;
  label: string;
  /** The words while it is at work ('' when it is not). */
  working: string;
  failed: boolean;
  primary?: boolean;
  disabled: boolean;
  onClick(): void;
  t: Translate;
}) {
  const mark = working ? <span className="oa-spinner" aria-hidden="true" /> : failed ? <Icon d={ICON.refresh} size={14} /> : icon ? <Icon d={icon} size={14} /> : null;
  return (
    <button
      type="button"
      className="oa-btn"
      data-primary={primary ? 'true' : undefined}
      data-testid={testId}
      data-state={working ? 'working' : failed ? 'failed' : 'idle'}
      aria-busy={working ? 'true' : undefined}
      disabled={disabled}
      onClick={onClick}
    >
      {mark}
      {working || (failed ? t('gallery.retry') : label)}
    </button>
  );
}

export function GalleryDetail({
  card,
  market,
  marketTitle = null,
  canCreate,
  ownDir,
  onClose,
  onDone,
}: {
  card: GalleryCard;
  /** The card's marketplace as last read (its source and commit), for one from a marketplace. */
  market?: MarketState;
  /** Its marketplace's title, when it has one. */
  marketTitle?: string | null;
  canCreate: boolean;
  /** Where the type of the person's own types folder this card is matched with sits, when the list of types says. */
  ownDir?: string;
  onClose(): void;
  /** Something was installed, updated or uninstalled (or could not be): how the cards stand is read again. */
  onDone(): void;
}) {
  const { api, t, lang } = useSettings();
  const tiles = usePage((s) => s.types);
  const startTemplate = usePage((s) => s.startTemplate);
  const startInstalled = usePage((s) => s.startInstalled);
  const showToast = usePage((s) => s.showToast);
  const copyPrompt = usePage((s) => s.copyPrompt);
  // A narrow page (a side panel): the details take the whole page, their buttons at its foot.
  const narrow = useNarrow();
  const [settled, setSettled] = useState<Settled | null>(null);
  // The card as it stands now: as just installed or uninstalled here, until the sources say so themselves.
  const now: GalleryCard = settled ? { ...card, ...settled } : card;
  const offer = cardOffer(now);
  const flow = templateFlow(now);
  const removal = removalOf(now);
  // Export: a template of the person's own types folder (this computer's, or one they published from here).
  const exportable = now.local?.scope === 'user' && (card.source.kind === 'local' || now.standing === 'published-here');
  const exporter = useTypeExport((said) => showToast(said.text));
  const official = card.source.kind === 'marketplace' && card.source.official;
  // Whether Install adds one to its public count: the line under the box says so before the click.
  const counted = useInstallCounted(official, now.standing);
  const [asId, setAsId] = useState(() => (offer === 'install-as' ? otherId(card) : ''));
  const [skill, setSkill] = useState<SkillRead>({ status: 'loading' });
  const [showSkill, setShowSkill] = useState(false);
  const [asking, setAsking] = useState(false);
  const [doing, setDoing] = useState<Doing>(null);
  const [failed, setFailed] = useState<Failed | null>(null);
  // The id installed or updated here, until it is uninstalled: Use stays while the library has yet to list its tile.
  const [installedHere, setInstalledHere] = useState<string | null>(null);
  const busy = doing !== null;
  const latest = useRef(0);
  // The package read is no longer staged (an install or update took it, or was refused): the next one reads it again.
  const spent = useRef(false);
  const id = useId();

  // The sources were read again: how the card stands is theirs to say.
  const stands = `${card.standing}:${card.local?.id ?? ''}:${card.local?.version ?? ''}`;
  useEffect(() => setSettled(null), [stands]);

  const tile = now.local ? tiles.find((one) => one.id === now.local!.id) : undefined;
  const asked = useMemo(() => askedOf(cardStartView(card, tile, lang)), [card, tile, lang]);

  /**
   * Reads the package (its SKILL.md, and the staged bytes an install takes), under `as` when given; null for a type
   * of this computer's that no source lists. A failed read says so where its SKILL.md goes, and throws.
   */
  const read = async (as?: string): Promise<TypePackagePreview | null> => {
    const body = previewBody(card, as);
    if (!body) {
      setSkill({ status: 'none' });
      return null;
    }
    const run = ++latest.current;
    setSkill({ status: 'loading' });
    try {
      const preview = await api.call<TypePackagePreview>('types.preview', { body });
      if (run === latest.current) setSkill({ status: 'ready', preview });
      spent.current = false;
      return preview;
    } catch (failure) {
      if (run === latest.current) setSkill({ status: 'error', error: errorText(failure) });
      throw failure;
    }
  };

  /**
   * Installs it now, under the id given when another type has its own: the package on screen, read again if it has to
   * be. `what`: the button that asked (Install, or Use this template, which starts once it is installed). Answers what
   * was installed, or null when it was not (why is under the name, and the button turns to Retry).
   */
  const install = async (what: 'install' | 'use'): Promise<TypePackagePreview | null> => {
    if (busy || (offer !== 'install' && offer !== 'install-as')) return null;
    const as = offer === 'install-as' ? asId.trim() : undefined;
    if (offer === 'install-as' && !as) return null;
    setDoing(what === 'use' ? 'using' : 'installing');
    setFailed(null);
    let step: 'couldNotReadPackage' | 'couldNotInstall' = 'couldNotReadPackage';
    try {
      const have = skill.status === 'ready' && !spent.current && (as === undefined || skill.preview.id === as) ? skill.preview : null;
      const preview = have ?? (await read(as));
      if (!preview) throw new Error(t('gallery.noSkillHere'));
      step = 'couldNotInstall';
      spent.current = true;
      await api.call('types.install', { body: { sha256: preview.sha256, ...(as ? { as } : {}), ...(counted ? { counted } : {}) } });
      // Use starts from it at once: its start form says enough.
      if (what === 'install') showToast(t('typeInstalled', { type: preview.name, version: preview.version }));
      setSettled({ standing: 'installed', local: { id: preview.id, version: preview.version, scope: 'installed' } });
      setInstalledHere(preview.id);
      onDone();
      setDoing(null);
      return preview;
    } catch (failure) {
      setFailed({ what, text: t(step, { error: errorText(failure) }) });
      // How it stands here may be why (installed meanwhile from elsewhere): read again.
      if (step === 'couldNotInstall') onDone();
      setDoing(null);
      return null;
    }
  };

  /** Uninstalls it now. One a source lists stays open, to install again; one of this computer's only is gone with its card. */
  const uninstallNow = async () => {
    if (busy || !removal) return;
    setAsking(false);
    setDoing('uninstalling');
    setFailed(null);
    try {
      await api.call('types.uninstall', { body: removal.folder ? { id: removal.id, scope: 'user' } : { id: removal.id } });
      showToast(t('typeUninstalled', { type: card.name }));
      setInstalledHere(null);
      onDone();
      if (card.source.kind === 'local') return onClose();
      setSettled({ standing: 'new', local: null });
    } catch (failure) {
      setFailed({ what: 'uninstall', text: t('couldNotUninstall', { error: errorText(failure) }) });
      // How it stands here may be why (uninstalled meanwhile from elsewhere): read again.
      onDone();
    }
    setDoing(null);
  };

  /**
   * Updates it now, under the id it has here: the package on screen (the entry as these details read it, with what it
   * changes), read again if it has to be. One installed from this same source is updated in place; one that came from
   * elsewhere is installed over from here.
   */
  const updateNow = async () => {
    if (busy || !now.local || (offer !== 'update' && offer !== 'reinstall')) return;
    const local = now.local.id;
    setDoing('updating');
    setFailed(null);
    let step: 'couldNotReadPackage' | 'couldNotInstall' = 'couldNotReadPackage';
    try {
      const have = skill.status === 'ready' && !spent.current && skill.preview.id === local ? skill.preview : null;
      const preview = have ?? (await read(local));
      if (!preview) throw new Error(t('gallery.noSkillHere'));
      step = 'couldNotInstall';
      spent.current = true;
      if (offer === 'update') await api.call('types.update', { body: { id: local, sha256: preview.sha256 } });
      else await api.call('types.install', { body: { sha256: preview.sha256, as: local } });
      showToast(t('typeUpdated', { type: preview.name, version: preview.version }));
      setSettled({ standing: 'installed', local: { id: preview.id, version: preview.version, scope: 'installed' } });
      setInstalledHere(preview.id);
      onDone();
    } catch (failure) {
      setFailed({ what: 'update', text: t(step, { error: errorText(failure) }) });
      // How it stands here may be why (updated or uninstalled meanwhile from elsewhere): read again.
      if (step === 'couldNotInstall') onDone();
    }
    setDoing(null);
  };

  /**
   * Use this template, as the card's Use: one on this computer starts; an official one not installed opens its
   * install-and-start dialog; a third party's not installed installs at this click (what it brings is on screen), then
   * starts.
   */
  const use = async () => {
    if (busy) return;
    if (flow === 'confirm') {
      const installed = await install('use');
      if (!installed) return;
      onClose();
      void startInstalled(installed.id, undefined, { ...now, standing: 'installed', local: { id: installed.id, version: installed.version, scope: 'installed' } });
      return;
    }
    onClose();
    startTemplate(now, { marketTitle });
  };

  useEffect(() => {
    // Under the id it has here (an update says what it changes from that copy), or the one suggested for a clash.
    const as = offer === 'install-as' ? asId : (offer === 'update' || offer === 'reinstall') && card.local ? card.local.id : undefined;
    // Why it could not be read is on screen (where its SKILL.md goes).
    void read(as).catch(() => undefined);
    // Read once per card: the id to install as is read again with its own button.
  }, [card.key]);

  // Export found it not ready to share: what it lacks, in place of the details (as Uninstall's question is).
  if (exporter.dialog) return <>{exporter.dialog}</>;
  if (asking) {
    return (
      <Dialog label={t('uninstallType')} onClose={() => setAsking(false)} testId="gallery-uninstall-dialog">
        <h2>{t('uninstallType')}</h2>
        <p>{t('uninstallConfirm', { type: card.name })}</p>
        <p>{removal?.folder ? t('gallery.uninstallFolder', { folder: ownDir ?? t('gallery.ownFolder') }) : t('gallery.uninstallLocal')}</p>
        <div className="oa-dialog-actions">
          <button type="button" className="oa-btn" onClick={() => setAsking(false)}>
            {t('dialog.cancel')}
          </button>
          <button type="button" className="oa-btn" data-danger="true" data-testid="gallery-uninstall-confirm" onClick={() => void uninstallNow()}>
            {t('uninstallType')}
          </button>
        </div>
      </Dialog>
    );
  }

  const source =
    card.source.kind === 'marketplace'
      ? marketTitle || card.source.name
      : card.source.kind === 'site'
        ? t('gallery.sourceSite', { name: card.source.remote, host: hostOf(card.source.host) })
        : (card.local?.installedFrom ?? t('gallery.sourceLocal'));
  // Its full source on hover: the marketplace's repository and the commit it was read at.
  const sourceTitle =
    card.source.kind === 'marketplace'
      ? market?.view.at
        ? t('gallery.fromMarket', { name: cardFrom(card, t), source: market.view.sourceText, at: market.view.at })
        : t('gallery.sourceMarket', { name: cardFrom(card, t), source: market?.view.sourceText ?? card.source.name })
      : undefined;
  const version =
    card.version && now.local?.version && now.local.version !== card.version && now.standing !== 'clash'
      ? t('gallery.versionHere', { version: card.version, local: now.local.version })
      : card.version;
  // Use: not for one whose id is another type's here; one on this computer once the library lists it, or installed here.
  const startable = canCreate && flow !== 'details' && (flow !== 'begin' || tile !== undefined || (installedHere !== null && installedHere === now.local?.id));
  const preview = skill.status === 'ready' ? skill.preview : null;
  // What installs is the package read, so its own capabilities and sites are the ones on screen once it is read.
  const staged = (offer === 'install' || offer === 'install-as') && preview ? preview : null;
  const capabilities = staged?.capabilities ?? card.capabilities;
  const network = staged?.network ?? card.network;
  // An update: what it changes from the copy installed here, as the package read says.
  const updating = (offer === 'update' || offer === 'reinstall') && preview ? preview : null;
  // Its size: as its marketplace lists it, else as read now; never "0 files".
  const files = card.files ?? (preview && preview.files > 0 ? { count: preview.files, bytes: preview.bytes } : null);
  const quiet = !network.length && !capabilities.length;
  // A prompt can also name a marketplace entry that has yet to be installed on the agent's computer.
  const promptUrl = now.standing === 'clash' ? null : cardTypeUrl(now);
  const skillText = preview?.skill?.text ?? null;

  const actions = (
    <div className="oa-gdetail-do" data-testid="gallery-detail-actions">
      {startable && (
        <ActButton
          testId="gallery-start"
          label={t('gallery.start')}
          working={doing === 'using' ? t('gallery.installing') : ''}
          failed={failed?.what === 'use'}
          primary
          // A third party's installs at this click: the package it installs is read first.
          disabled={busy || (flow === 'confirm' && skill.status === 'loading')}
          onClick={() => void use()}
          t={t}
        />
      )}
      {(offer === 'install' || offer === 'install-as') && (
        <ActButton
          testId={offer === 'install' ? 'gallery-install' : 'gallery-install-as'}
          icon={ICON.download}
          label={t('gallery.install')}
          working={doing === 'installing' ? t('gallery.installing') : ''}
          failed={failed?.what === 'install'}
          primary={!startable}
          // One whose read failed can be pressed: it reads the package again, then installs it.
          disabled={busy || skill.status === 'loading' || (offer === 'install-as' && !asId.trim())}
          onClick={() => void install('install')}
          t={t}
        />
      )}
      {(offer === 'update' || offer === 'reinstall') && (
        <ActButton
          testId="gallery-update"
          icon={ICON.refresh}
          label={t('gallery.updateTo', { version: card.version ?? '' })}
          working={doing === 'updating' ? t('gallery.updating') : ''}
          failed={failed?.what === 'update'}
          primary={!startable}
          // One whose read failed can be pressed: it reads the package again, then updates.
          disabled={busy || skill.status === 'loading'}
          onClick={() => void updateNow()}
          t={t}
        />
      )}
      {exportable && (
        <ActButton
          testId="gallery-export"
          icon={ICON.share}
          label={t('exportType')}
          working={exporter.exporting ? t('exporting') : ''}
          failed={false}
          disabled={busy || exporter.exporting !== null}
          onClick={() => void exporter.run({ id: now.local!.id, title: card.name, scope: 'user' })}
          t={t}
        />
      )}
      {removal && (
        <ActButton
          testId="gallery-uninstall"
          icon={ICON.trash}
          label={t('uninstallType')}
          working={doing === 'uninstalling' ? t('gallery.uninstalling') : ''}
          failed={failed?.what === 'uninstall'}
          disabled={busy}
          onClick={() => (card.source.kind === 'local' || removal.folder ? setAsking(true) : void uninstallNow())}
          t={t}
        />
      )}
    </div>
  );
  const failure = failed && (
    <SettingsNote tone="danger" data-testid="gallery-action-error" data-failed={failed.what}>
      {failed.text}
    </SettingsNote>
  );
  const notes = (
    <>
      {card.site && (
        <a href={card.site.page} target="_blank" rel="noopener noreferrer" data-testid="site-type-page" className="oa-set-ext">
          <Icon d={ICON.external} size={12} />
          {t('siteTypeOpenPage')}
        </a>
      )}
      {offer === 'install' && (
        <p className="oa-gdetail-note" data-testid="template-detail-files">
          {t(flow === 'install-start' && startable ? 'template.notInstalledStart' : 'template.notInstalledClick', {
            files: files && files.count > 0 ? t('template.filesPart', { files: filesText(t, files.count), size: fileSizeText(files.bytes) }) : '',
          })}
        </p>
      )}
      {counted && (offer === 'install' || offer === 'install-as') && <InstallCounted t={t} />}
      {!official && <p className="oa-gdetail-note">{t('packageThirdParty')}</p>}
    </>
  );

  return (
    // The keyboard goes to the panel, not to its first button: a key held from opening the card must not press one.
    <Dialog label={card.name} onClose={onClose} wide panel={narrow} testId="gallery-detail" className="oa-gdetail-dialog" initialFocus="panel">
      {narrow ? (
        <PanelBar title={card.name} onBack={onClose} t={t} mark={official ? <OfficialMark t={t} /> : null} />
      ) : (
        <button type="button" className="oa-gdetail-close" aria-label={t('gallery.close')} data-testid="gallery-detail-close" onClick={onClose}>
          <Icon d={ICON.clear} size={14} />
        </button>
      )}
      <div className="oa-gdetail" data-gallery-detail={card.key} data-standing={now.standing} data-step="info" data-doing={doing ?? undefined}>
        <div className="oa-gdetail-media">
          {card.images.length > 0 ? (
            <Pictures images={card.images} t={t} />
          ) : (
            <div className="oa-gshow-frame oa-gdetail-art">
              <CardArt card={card} size={56} />
            </div>
          )}
        </div>
        <div className="oa-gdetail-info">
          {/* On a narrow page the bar names it and the footer has its buttons: only how it stands is left here. */}
          {(!narrow || now.standing !== 'new') && (
            <div className="oa-gdetail-top">
              <div className="oa-gdetail-head">
                <div className="oa-gdetail-title">
                  {!narrow && (
                    <h2 id={`${id}-name`} dir="auto">
                      {card.name}
                    </h2>
                  )}
                  {!narrow && official && <OfficialMark t={t} />}
                  {now.standing !== 'new' && (
                    <span data-testid="gallery-detail-standing" className="oa-set-tag" data-tone={now.standing === 'update' ? 'accent' : now.standing === 'clash' ? 'warning' : 'success'}>
                      {now.standing === 'update' ? t('gallery.standing.update') : standingText(now, t)}
                    </span>
                  )}
                </div>
                {!narrow && actions}
              </div>
              {!narrow && failure}
            </div>
          )}
          <p className="oa-gdetail-meta">
            <span data-testid="gallery-detail-source" title={sourceTitle} dir="auto">
              {source}
            </span>
            {card.publisher && card.publisher !== source && (
              <span data-testid="gallery-detail-publisher" dir="auto">
                {card.publisher}
              </span>
            )}
            {version && <span data-testid="gallery-detail-version">{version}</span>}
            {card.entry?.license && <span data-testid="gallery-detail-license">{card.entry.license}</span>}
            <span data-testid="gallery-detail-base">{basedOnText(card.base, t)}</span>
            <InstallCount installs={card.installs} t={t} />
          </p>
          {(card.description || card.summary) && (
            <p className="oa-gdetail-text" data-testid="gallery-detail-description" dir="auto">
              {card.description || card.summary}
            </p>
          )}
          {asked.length > 0 && (
            <div className="oa-gdetail-asks">
              <h3>{t('template.asks')}</h3>
              <ul className="oa-gdetail-chips" data-testid="template-detail-inputs">
                {asked.map((input) => (
                  <li key={input.id} data-input={input.id} data-required={input.required ? 'true' : undefined} dir="auto">
                    {input.required ? t('template.required', { label: input.label }) : input.label}
                  </li>
                ))}
              </ul>
            </div>
          )}
          {promptUrl && (
            <div className="oa-gdetail-prompt">
              <PromptBox key={promptUrl} name={card.name} url={promptUrl} t={t} hint={t(isInstalledCard(now) ? 'template.promptHint' : 'template.promptNotHere')} disabled={busy} onCopy={(text) => copyPrompt(text, isInstalledCard(now))} />
            </div>
          )}
          <ul className="oa-gdetail-box">
            {quiet ? (
              <li data-tone="safe">
                <Icon d={ICON.shield} size={14} />
                <span data-testid="gallery-detail-network">{t('template.offlineNoCaps')}</span>
              </li>
            ) : (
              <>
                <li data-tone={network.length ? undefined : 'safe'}>
                  <Icon d={ICON.globe} size={14} />
                  <span data-testid="gallery-detail-network">{network.length ? t('template.reaches', { list: network.join(', ') }) : t('template.offline')}</span>
                </li>
                <li data-tone={capabilities.length ? undefined : 'safe'}>
                  <Icon d={ICON.key} size={14} />
                  <span data-testid="gallery-detail-capabilities">{capabilities.length ? t('template.caps', { list: capabilities.join(', ') }) : t('template.noCaps')}</span>
                </li>
              </>
            )}
            {preview?.promptLine && (
              <li>
                <Icon d={ICON.chat} size={14} />
                <span className="oa-gdetail-said">
                  {t('gallery.promptLine')}
                  <code data-testid="gallery-prompt-line" dir="auto">
                    {preview.promptLine}
                  </code>
                </span>
              </li>
            )}
            <li>
              <Icon d={ICON.info} size={14} />
              <span className="oa-gdetail-skill-row">
                {t('template.skillRow')}
                {skill.status === 'loading' && (
                  <span className="oa-set-loading" role="status" data-testid="gallery-skill-loading">
                    <span className="oa-spinner" aria-hidden="true" />
                    {t('gallery.skillLoading')}
                  </span>
                )}
                {skill.status === 'ready' && skillText !== null && (
                  <>
                    {' · '}
                    <button type="button" className="oa-glink" aria-expanded={showSkill} aria-controls={`${id}-skill`} data-testid="gallery-skill-toggle" onClick={() => setShowSkill((open) => !open)}>
                      {showSkill ? t('template.skillHide') : t('template.skillShow')}
                    </button>
                  </>
                )}
                {skill.status === 'ready' && skillText === null && <> · {t('packageNoSkill')}</>}
                {skill.status === 'none' && <> · {t('gallery.noSkillHere')}</>}
              </span>
            </li>
          </ul>
          {skill.status === 'error' && (
            <SettingsNote tone="danger" data-testid="gallery-skill-error">
              {t('gallery.skillFailed', { error: skill.error })}
            </SettingsNote>
          )}
          {skillText !== null && (
            <pre id={`${id}-skill`} data-testid="gallery-skill" className="oa-set-pre oa-gdetail-pre" hidden={!showSkill}>
              {skillText}
            </pre>
          )}
          {updating?.changes && <Changes changes={updating.changes} t={t} />}
          {(staged ?? updating)?.warnings.map((warning) => (
            <SettingsNote key={warning} tone="warning" data-testid="gallery-detail-warning">
              {warning}
            </SettingsNote>
          ))}
          {card.blocked && (
            <SettingsNote tone="warning" data-testid="gallery-blocked">
              {card.blocked}
            </SettingsNote>
          )}
          {offer === 'install-as' && (
            <div className="oa-gdetail-as">
              <SettingsNote tone="warning" data-testid="gallery-clash">
                {t('gallery.installAsHint', { id: now.local?.id ?? card.id })}
              </SettingsNote>
              <form
                className="oa-set-inline-field"
                onSubmit={(event) => {
                  event.preventDefault();
                  if (!busy && asId.trim()) void read(asId.trim()).catch(() => undefined);
                }}
              >
                <input
                  className="oa-set-input"
                  name="as"
                  aria-label={t('gallery.installAsLabel')}
                  data-testid="gallery-install-as-id"
                  value={asId}
                  maxLength={64}
                  spellCheck={false}
                  onChange={(event) => setAsId(event.target.value.toLowerCase())}
                />
                <SettingsButton type="submit" disabled={busy || !asId.trim()}>
                  {t('readPackage')}
                </SettingsButton>
              </form>
            </div>
          )}
          {!narrow && <div className="oa-gdetail-foot">{notes}</div>}
        </div>
      </div>
      {narrow && (
        <footer className="oa-pfoot oa-gdetail-pfoot">
          {failure}
          {actions}
          {notes}
        </footer>
      )}
    </Dialog>
  );
}
