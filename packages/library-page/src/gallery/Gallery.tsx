/**
 * Templates (the gallery), the page's Templates tab (under its title and tabs, in place of the library, as the settings
 * are): a search, the source the cards come from (one button with a menu: All sources, Official for the official
 * marketplace, Installed, each other marketplace by its title, each connected site, each with how many cards it shows
 * for the search), **Refresh** (every source read again now) and **+ Add marketplace**; **Used recently**
 * (RecentTemplates.tsx), while nothing is searched or picked; and a card for each template and type (TemplateCard.tsx)
 * under its heading and the categories. A card starts its template: its form's own link shows its details
 * (GalleryDetail.tsx). The last card is **Make your own template** (MakeTemplate.tsx: a sentence for the person's
 * agent, or the New type form). Under the cards, **Marketplaces**: a row for each (its title, Official or Third-party,
 * where it is, how many templates it lists and when it was read, or why it could not be read), with Refresh and, but
 * for the official one, Remove; **Add a marketplace by its repository address** (AddMarketplace.tsx, in two steps);
 * and **Install from a file or GitHub** (Install type: a `.zip`, or a template's folder in a GitHub repository).
 *
 * Each source is read on its own (useGallery.ts): one that cannot be read, or is slow, says so where its cards would be,
 * with Retry, and the others show at once. What a publisher wrote is text; pictures come only through the daemon.
 */
import type { MarketplaceView, TypesSite } from '@openartifactsai/protocol';
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Dialog } from '../components/Dialog.tsx';
import { Menu } from '../components/Menu.tsx';
import { useNarrow } from '../components/Panel.tsx';
import type { Translate } from '../i18n.ts';
import { Icon, ICON } from '../look.tsx';
import { InstallTypeDialog, NewTypeDialog } from '../settings/TypeDialogs.tsx';
import { SettingsButton, SettingsNote } from '../settings/primitives.tsx';
import { errorText, useSettings, whenText } from '../settings/shared.tsx';
import { usePage } from '../store.ts';
import { AddMarketplaceDialog } from './AddMarketplace.tsx';
import { GalleryDetail } from './GalleryDetail.tsx';
import { MakeTemplateDialog } from './MakeTemplate.tsx';
import { startTakes } from '../start-form.ts';
import { cardAt, cardStarts, cardStartView, categoriesOf, categoryName, filterCards, galleryCards, recentTemplates, removeAnswerOf, sourceChips, templateCardView, type GalleryCard, type GalleryTab, type SourceChip } from './logic.ts';
import { RecentTemplates } from './RecentTemplates.tsx';
import { OfficialMark, TemplateCard, templatesText } from './TemplateCard.tsx';
import { useGalleryData, useSlow, type MarketState } from './useGallery.ts';

const hostOf = (address: string): string => {
  try {
    return new URL(address).host;
  } catch {
    return address;
  }
};

/** A chosen source's head: what it is, and why it could not be read (with Retry), or that it is slow. */
function SourceHead({ children, title, line, loading, error, onRetry, notes, t, ...rest }: {
  children?: ReactNode;
  title: ReactNode;
  line?: ReactNode;
  loading: boolean;
  error: string;
  onRetry(): void;
  notes?: readonly string[];
  t: Translate;
} & Record<`data-${string}`, string>) {
  const slow = useSlow(loading);
  return (
    <div className="oa-gsource" {...rest}>
      <h3 dir="auto">{title}</h3>
      {line && <p className="oa-gsource-line">{line}</p>}
      {children}
      {error && (
        <div className="oa-gsource-problem">
          <SettingsNote tone="danger" data-testid="gallery-source-error">
            {error}
          </SettingsNote>
          <SettingsButton disabled={loading} data-testid="gallery-retry" onClick={onRetry}>
            {loading ? t('loading') : t('gallery.retry')}
          </SettingsButton>
        </div>
      )}
      {loading && (
        <p className="oa-set-loading" role="status" data-testid="gallery-source-loading">
          <span className="oa-spinner" aria-hidden="true" />
          {slow ? t('gallery.slow', { name: typeof title === 'string' ? title : '' }) : t('loading')}
        </p>
      )}
      {notes && notes.length > 0 && (
        <details className="oa-gsource-notes" data-testid="gallery-source-notes">
          <summary>{t('gallery.notes')}</summary>
          <ul>
            {notes.map((note) => (
              <li key={note}>{note}</li>
            ))}
          </ul>
        </details>
      )}
    </div>
  );
}

/** Remove a marketplace, saying the types installed from it stay. */
function RemoveMarketDialog({ market, onClose, onRemoved }: { market: MarketplaceView; onClose(): void; onRemoved(): void }) {
  const { api, t } = useSettings();
  const showToast = usePage((s) => s.showToast);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const remove = async () => {
    setBusy(true);
    setError('');
    try {
      const out = removeAnswerOf(await api.call('marketplaces.remove', { body: { name: market.name } }));
      showToast(out.installed.length ? t('gallery.removedKept', { name: market.name, list: out.installed.join(', ') }) : t('gallery.removed', { name: market.name }));
      onRemoved();
    } catch (failure) {
      setBusy(false);
      setError(t('gallery.removeFailed', { name: market.name, error: errorText(failure) }));
    }
  };
  return (
    <Dialog label={t('gallery.removeTitle', { name: market.name })} onClose={onClose} testId="gallery-remove-dialog">
      <h2>{t('gallery.removeTitle', { name: market.name })}</h2>
      <p>{t('gallery.removeBody')}</p>
      {error && <SettingsNote tone="danger">{error}</SettingsNote>}
      <div className="oa-dialog-actions">
        <button type="button" className="oa-btn" onClick={onClose}>
          {t('dialog.cancel')}
        </button>
        <button type="button" className="oa-btn" data-danger="true" data-testid="gallery-remove-confirm" disabled={busy} onClick={() => void remove()}>
          {t('gallery.remove')}
        </button>
      </div>
    </Dialog>
  );
}

/** One source in the menu: its name, how many cards it shows, and whether it is being read or failed. */
function SourceItem({ chip, label, state, on, t, onPick }: { chip: SourceChip; label: string; state: string | undefined; on: boolean; t: Translate; onPick(): void }) {
  const loading = state === 'loading';
  return (
    <button
      type="button"
      className="oa-menu-item"
      role="menuitemradio"
      data-testid="gallery-chip"
      data-source={chip.id}
      data-gallery-tab={chip.id}
      data-kind={chip.kind}
      data-count={String(chip.count)}
      data-state={state}
      aria-checked={on}
      aria-label={t('gallery.chip', { name: label, templates: templatesText(t, chip.count) })}
      title={chip.kind === 'market' || chip.kind === 'site' ? label : undefined}
      onClick={onPick}
    >
      <span className="oa-gsources-label" dir="auto">
        {label}
      </span>
      {chip.kind === 'site' && <Icon d={ICON.globe} size={14} />}
      {state === 'error' && <span className="oa-gproblem" aria-hidden="true" />}
      {loading && <span className="oa-spinner" aria-hidden="true" />}
      {!(loading && chip.count === 0) && <span className="oa-menu-count">{chip.count}</span>}
      <span className="oa-gsources-tick">{on && <Icon d={ICON.tick} />}</span>
    </button>
  );
}

/** Which source the cards come from: one button that says it, with a red dot when a source could not be read, and the menu of them all. */
function SourcePicker({ chips, on, unread, label, state, t, onPick }: {
  chips: readonly SourceChip[];
  on: GalleryTab;
  /** What to say of the sources that could not be read; '' for none. */
  unread: string;
  label(chip: SourceChip): string;
  state(id: GalleryTab): string | undefined;
  t: Translate;
  onPick(id: GalleryTab): void;
}) {
  const button = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const picked = label(chips.find((chip) => chip.id === on) ?? chips[0]!);
  return (
    <>
      <button
        ref={button}
        type="button"
        className="oa-gsource-pick"
        data-testid="gallery-source"
        data-source={on}
        data-state={unread ? 'error' : undefined}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={t('gallery.sourceNamed', { name: picked })}
        title={unread || undefined}
        onClick={() => setOpen(!open)}
      >
        <span className="oa-gsource-pick-name" dir="auto">
          {picked}
        </span>
        {unread && <span className="oa-gproblem" aria-hidden="true" />}
        <Icon d={ICON.caret} />
      </button>
      {open && button.current && (
        <Menu anchor={button.current} align="start" label={t('gallery.sources')} onClose={() => setOpen(false)}>
          <div className="oa-gsources" data-testid="gallery-chips">
            {chips.map((chip) => (
              <SourceItem
                key={chip.id}
                chip={chip}
                label={label(chip)}
                state={state(chip.id)}
                on={chip.id === on}
                t={t}
                onPick={() => {
                  setOpen(false);
                  onPick(chip.id);
                  button.current?.focus();
                }}
              />
            ))}
          </div>
        </Menu>
      )}
    </>
  );
}

/** One marketplace under the cards: its title, Official or Third-party, where it is and how it was read; Refresh, Remove. */
function MarketRow({ market, state, title, t, lang, onRefresh, onRemove }: {
  market: MarketplaceView;
  state: MarketState | undefined;
  title: string;
  t: Translate;
  lang: string;
  onRefresh(): void;
  onRemove: (() => void) | null;
}) {
  const view = state?.view ?? market;
  // One that comes with the app has no address of the person's to show (a folder in the app).
  const source = market.fixed ? '' : view.sourceText || market.sourceText;
  const failed = state?.status === 'error' ? state.error || view.error : state ? null : view.error;
  let line: string;
  if (state?.status === 'loading') line = [source, t('gallery.marketReading')].filter(Boolean).join(' · ');
  else if (failed) line = [source, t('gallery.marketFailed', { error: failed })].filter(Boolean).join(' · ');
  else {
    const count = state?.status === 'ready' ? state.entries.length : view.entries;
    line = [source, count === null ? '' : templatesText(t, count), view.readAt ? t('gallery.marketRead', { when: whenText(view.readAt, lang, t) }) : t('gallery.marketNotRead')]
      .filter(Boolean)
      .join(' · ');
  }
  return (
    <li className="oa-gmarket" data-testid="market-row" data-gallery-market-row={market.name} data-official={market.official ? 'true' : undefined}>
      <span className="oa-gmarket-text">
        <span className="oa-gmarket-name">
          <span className="oa-gmarket-title" dir="auto" title={market.name}>
            {title}
          </span>
          {market.official ? (
            <OfficialMark t={t} />
          ) : market.fixed ? null : (
            <span className="oa-gthird" data-testid="market-row-third-party">
              {t('gallery.thirdParty')}
            </span>
          )}
        </span>
        <span className="oa-gmarket-line" data-testid="market-row-line" data-tone={failed ? 'danger' : undefined} dir="auto">
          {line}
        </span>
      </span>
      <span className="oa-gmarket-actions">
        <SettingsButton data-testid="gallery-market-refresh" disabled={state?.status === 'loading'} onClick={onRefresh}>
          {t('gallery.refresh')}
        </SettingsButton>
        {onRemove && (
          <SettingsButton variant="danger" data-testid="gallery-market-remove" onClick={onRemove}>
            {t('gallery.remove')}
          </SettingsButton>
        )}
      </span>
    </li>
  );
}

/** The view. `canCreate`: the page can start a session: a card starts its template. */
export function GalleryView({ canCreate }: { canCreate: boolean }) {
  const { t, lang } = useSettings();
  const at = usePage((s) => s.gallery);
  const openGallery = usePage((s) => s.openGallery);
  const startTemplate = usePage((s) => s.startTemplate);
  const startAgain = usePage((s) => s.startAgain);
  const tiles = usePage((s) => s.types);
  const artifacts = usePage((s) => s.artifacts);
  const lastStarts = usePage((s) => s.lastStarts);
  const narrow = useNarrow();
  const templateChanges = usePage((s) => s.templateChanges);
  const showToast = usePage((s) => s.showToast);
  const data = useGalleryData();
  // A template dialog installed something: how the cards stand is read again.
  const firstChanges = useRef(templateChanges);
  useEffect(() => {
    if (templateChanges !== firstChanges.current) data.standingChanged();
  }, [templateChanges]);
  const [tab, setTab] = useState<GalleryTab>('all');
  const [query, setQuery] = useState('');
  const [category, setCategory] = useState('');
  const [adding, setAdding] = useState(false);
  const [removing, setRemoving] = useState<MarketplaceView | null>(null);
  // Make your own template: the sentence for an agent, or the New type form.
  const [making, setMaking] = useState<'describe' | 'form' | null>(null);
  const [installing, setInstalling] = useState(false);

  const markets = data.markets ?? [];
  const sites: TypesSite[] = data.sites.sites?.sites ?? [];
  const cards = useMemo(
    () =>
      galleryCards({
        markets: markets.map((view) => ({ view: data.entries[view.name]?.view ?? view, entries: data.entries[view.name]?.entries ?? [] })),
        sites,
        locals: data.types.data?.types ?? [],
        lang,
      }),
    [markets, data.entries, sites, data.types.data, lang],
  );
  const named = (id: string) => categoryName(id, lang);
  /** A marketplace's title as last read (else as listed). */
  const marketTitle = (name: string): string | null => data.entries[name]?.view.title ?? markets.find((m) => m.name === name)?.title ?? null;
  const chips = sourceChips(cards, {
    markets: markets.map((m) => ({ name: m.name, official: m.official, title: marketTitle(m.name) })),
    sites,
    query,
    categoryName: named,
  });
  // A source that is gone (a marketplace removed) gives way to all of them.
  const shownTab: GalleryTab = chips.some((c) => c.id === tab) ? tab : 'all';
  const inTab = filterCards(cards, { tab: shownTab, query: '', category: '' });
  const categories = categoriesOf(inTab);
  const pickedCategory = categories.includes(category) ? category : '';
  const shown = filterCards(cards, { tab: shownTab, query, category: pickedCategory, categoryName: named });
  const tileOf = (card: GalleryCard) => (card.local ? tiles.find((tile) => tile.id === card.local!.id) : undefined);
  const recent = useMemo(() => (canCreate ? recentTemplates(cards, artifacts, narrow ? 2 : 4) : []), [canCreate, cards, artifacts, narrow]);
  const browsing = shownTab === 'all' && !query.trim() && !pickedCategory;

  const open = at ? cardAt(cards, at) : undefined;
  const settled = data.markets !== null && Object.values(data.entries).every((m) => m.status !== 'loading') && data.sites.loading === null && !data.types.loading;
  const missing = !!at && !open && settled;
  const unreadCount = markets.filter((m) => data.entries[m.name]?.status === 'error').length + sites.filter((s) => s.error).length;
  const unread = unreadCount === 0 ? '' : unreadCount === 1 ? t('gallery.unreadOne') : t('gallery.unread', { count: String(unreadCount) });
  // Only those with nothing listed yet: one read again keeps its cards where they are, and Refresh shows the reading.
  const loadingNames = markets.filter((m) => data.entries[m.name]?.status === 'loading' && !data.entries[m.name]!.entries.length).map((m) => marketTitle(m.name) ?? m.name);
  const reading = !data.listError && !settled;

  const market = shownTab.startsWith('market:') ? markets.find((m) => m.name === shownTab.slice('market:'.length)) : undefined;
  const marketState: MarketState | undefined = market ? data.entries[market.name] : undefined;
  // Your own, beside everything and beside what is installed; one source's cards are only its own.
  const own = shownTab === 'all' || shownTab === 'installed';
  const site = shownTab.startsWith('site:') ? sites.find((s) => s.remote === shownTab.slice('site:'.length)) : undefined;

  const chipLabel = (chip: SourceChip): string => {
    if (chip.kind === 'all') return t('gallery.allSources');
    if (chip.kind === 'official') return t('gallery.official');
    if (chip.kind === 'installed') return t('gallery.installed');
    return chip.label;
  };
  const chipState = (id: GalleryTab): string | undefined => {
    if (id.startsWith('market:')) return data.entries[id.slice('market:'.length)]?.status;
    if (id.startsWith('site:')) {
      const remote = id.slice('site:'.length);
      if (data.sites.loading === '*' || data.sites.loading === remote) return 'loading';
      return sites.find((s) => s.remote === remote)?.error ? 'error' : 'ready';
    }
    return undefined;
  };
  const pick = (id: GalleryTab) => {
    setTab(id);
    // Each source has its own categories: one starts at all of them, so it shows the count it says.
    setCategory('');
  };

  return (
    <div className="oa-gallery" data-testid="gallery">
      <div className="oa-gallery-top">
        <label className="oa-search oa-gallery-search">
          <Icon d={ICON.search} size={16} />
          <input type="search" data-testid="gallery-search" aria-label={t('gallery.search')} placeholder={t('gallery.searchHint')} value={query} onChange={(event) => setQuery(event.target.value)} />
          {query && (
            <button type="button" aria-label={t('search.clear')} onClick={() => setQuery('')}>
              <Icon d={ICON.clear} size={12} />
            </button>
          )}
        </label>
        <SourcePicker chips={chips} on={shownTab} unread={unread} label={chipLabel} state={chipState} t={t} onPick={pick} />
        <button type="button" className="oa-gallery-refresh" data-testid="gallery-refresh" title={t('gallery.refresh')} disabled={reading} aria-busy={reading} onClick={data.refreshAll}>
          {reading ? <span className="oa-spinner" aria-hidden="true" /> : <Icon d={ICON.refresh} size={14} />}
          <span className="oa-gallery-refresh-label">{t('gallery.refresh')}</span>
        </button>
        {data.mayAdd && (
          <button type="button" className="oa-gallery-add" data-testid="market-add-open" onClick={() => setAdding(true)}>
            <Icon d={ICON.plus} size={14} />
            {t('gallery.addMarket')}
          </button>
        )}
      </div>
      {data.listError && (
        <div className="oa-gsource-problem">
          <SettingsNote tone="danger">{t('couldNotLoad', { error: data.listError })}</SettingsNote>
          <SettingsButton onClick={data.load}>{t('gallery.retry')}</SettingsButton>
        </div>
      )}
      {missing && (
        <SettingsNote tone="warning" data-testid="gallery-missing">
          {t('gallery.missing', { entry: at! })}
        </SettingsNote>
      )}
      {market && marketState && (
        <SourceHead
          data-gallery-market={market.name}
          title={marketTitle(market.name) ?? market.name}
          line={
            <>
              {market.official ? <OfficialMark t={t} /> : market.fixed ? null : <span className="oa-gthird">{t('gallery.thirdParty')}</span>}
              <span className="oa-gsource-from">
                {market.fixed ? null : marketState.view.at ? t('gallery.marketSource', { source: marketState.view.sourceText, at: marketState.view.at }) : t('gallery.marketNeverRead', { source: marketState.view.sourceText })}
              </span>
              {marketState.view.readAt && <span className="oa-gsource-from"> · {whenText(marketState.view.readAt, lang, t)}</span>}
            </>
          }
          loading={marketState.status === 'loading'}
          error={marketState.status === 'error' ? t('gallery.sourceFailed', { name: marketTitle(market.name) ?? market.name, error: marketState.error }) : ''}
          onRetry={() => data.loadMarket(market, true)}
          notes={marketState.notes}
          t={t}
        >
          {market.description && (
            <p className="oa-gsource-about" dir="auto">
              {market.description}
            </p>
          )}
        </SourceHead>
      )}
      {site && (
        <SourceHead
          data-connected-site={site.remote}
          title={t('connectedSiteTitle', { name: site.remote, host: hostOf(site.host) })}
          line={`${t('connectedSiteNote')} ${t('packageThirdParty')}`}
          loading={data.sites.loading === '*' || data.sites.loading === site.remote}
          error={site.error ? t('gallery.sourceFailed', { name: site.remote, error: site.error }) : ''}
          onRetry={() => data.sites.load(site.remote)}
          t={t}
        />
      )}
      {shownTab === 'all' && unread && (
        <p className="oa-gallery-status" data-testid="gallery-unread">
          {unread}
        </p>
      )}
      {browsing && recent.length > 0 && <RecentTemplates items={recent} starts={lastStarts} tiles={tiles} t={t} onAgain={(item) => startAgain(item.card)} />}
      {((!market && !site) || categories.length > 1) && (
        <div className="oa-gallery-head">
          {!market && !site && <h2>{shownTab === 'installed' ? t('gallery.installed') : t('gallery.allTemplates')}</h2>}
          {categories.length > 1 && (
            <div className="oa-gallery-cats" role="group" aria-label={t('gallery.categories')}>
              {['', ...categories].map((id) => (
                <button key={id || 'any'} type="button" className="oa-gcat" data-gallery-category={id} aria-pressed={pickedCategory === id} onClick={() => setCategory(id)}>
                  {id ? named(id) : t('gallery.all')}
                </button>
              ))}
            </div>
          )}
        </div>
      )}
      {(shownTab === 'all' || shownTab === 'installed') && loadingNames.length > 0 && (
        <p className="oa-set-loading" role="status">
          <span className="oa-spinner" aria-hidden="true" />
          {t('gallery.loadingSource', { name: loadingNames.join(', ') })}
        </p>
      )}
      {!shown.length && (
        <p className="oa-gallery-empty" data-testid="gallery-empty">
          {inTab.length ? t('gallery.noMatch') : t('gallery.empty')}
        </p>
      )}
      {(shown.length > 0 || own) && (
        <ul className="oa-gallery-grid" data-testid="gallery-cards">
          {shown.map((card) => {
            const tile = tileOf(card);
            const starts = cardStarts(card, tile, canCreate);
            const form = cardStartView(card, tile, lang);
            return (
              <TemplateCard
                key={card.key}
                card={card}
                view={templateCardView(card, marketTitle)}
                takes={startTakes(form)}
                gives={form.about || card.summary}
                starts={starts}
                t={t}
                onPick={() => (starts ? startTemplate(card, { marketTitle: card.source.kind === 'marketplace' ? marketTitle(card.source.name) : null }) : openGallery(card.key))}
              />
            );
          })}
          {own && data.mayMake && (
            <li className="oa-gmake">
              <strong>{t('gallery.makeOwn')}</strong>
              <p>{t('gallery.makeOwnAbout')}</p>
              <button type="button" className="oa-btn" data-testid="gallery-make-own" aria-label={t('gallery.makeOwn')} onClick={() => setMaking('describe')}>
                {t('gallery.makeStart')}
              </button>
            </li>
          )}
        </ul>
      )}
      <section className="oa-gallery-foot" aria-labelledby="oa-gallery-markets" data-testid="gallery-markets">
        <div className="oa-gallery-foot-head">
          <h2 id="oa-gallery-markets">{t('gallery.markets')}</h2>
          <span className="oa-gallery-foot-links">
            {data.mayAdd && (
              <button type="button" className="oa-glink" data-testid="gallery-install-file" onClick={() => setInstalling(true)}>
                {t('gallery.installFile')}
              </button>
            )}
          </span>
        </div>
        {data.markets !== null && !markets.length && <p className="oa-set-hint">{t('gallery.noMarkets')}</p>}
        {markets.length > 0 && (
          <ul className="oa-gmarkets">
            {markets.map((m) => (
              <MarketRow
                key={m.name}
                market={m}
                state={data.entries[m.name]}
                title={marketTitle(m.name) || m.name}
                t={t}
                lang={lang}
                onRefresh={() => data.loadMarket(m, true)}
                // The official marketplace stays: no Remove here (`open-artifacts marketplace remove` still can). So does one
                // that comes with the app that carries Open Artifacts.
                onRemove={m.official || m.fixed ? null : () => setRemoving(m)}
              />
            ))}
          </ul>
        )}
        {data.mayAdd && (
          <div className="oa-gallery-foot-add">
            <button type="button" className="oa-glink" data-testid="gallery-add-market" onClick={() => setAdding(true)}>
              <Icon d={ICON.plus} size={14} />
              {t('gallery.addByAddress')}
            </button>
          </div>
        )}
        {data.sites.sites && !sites.length && !markets.some((m) => m.fixed) && (
          <p data-connected-sites="none" className="oa-set-hint">
            {t('connectedSitesNone')}
          </p>
        )}
        {data.sites.error && (
          <div className="oa-gsource-problem">
            <SettingsNote tone="danger">{t('connectedSitesFailed', { error: data.sites.error })}</SettingsNote>
            <SettingsButton disabled={data.sites.loading !== null} onClick={() => data.sites.load()}>
              {t('gallery.retry')}
            </SettingsButton>
          </div>
        )}
      </section>
      {open && (
        <GalleryDetail
          key={open.key}
          card={open}
          market={open.source.kind === 'marketplace' ? data.entries[open.source.name] : undefined}
          marketTitle={open.source.kind === 'marketplace' ? marketTitle(open.source.name) : null}
          canCreate={canCreate}
          ownDir={data.types.data?.types.find((type) => type.scope === 'user' && type.id === open.local?.id)?.dir}
          onClose={() => openGallery('')}
          onDone={data.standingChanged}
        />
      )}
      {adding && (
        <AddMarketplaceDialog
          markets={markets}
          onClose={() => setAdding(false)}
          onAdded={(name, count, title) => {
            setAdding(false);
            pick(`market:${name}`);
            setQuery('');
            data.load();
            showToast(t('gallery.added', { name: title ?? name, templates: templatesText(t, count) }));
          }}
          onShow={(name) => {
            setAdding(false);
            pick(`market:${name}`);
            setQuery('');
          }}
          onStale={data.load}
        />
      )}
      {removing && (
        <RemoveMarketDialog
          market={removing}
          onClose={() => setRemoving(null)}
          onRemoved={() => {
            setRemoving(null);
            data.load();
          }}
        />
      )}
      {making === 'describe' && <MakeTemplateDialog onClose={() => setMaking(null)} onForm={() => setMaking('form')} />}
      {making === 'form' && <NewTypeDialog template onClose={() => setMaking(null)} onMade={data.types.again} onDescribe={() => setMaking('describe')} />}
      {installing && (
        <InstallTypeDialog
          opened={{}}
          onClose={() => setInstalling(false)}
          onDone={(text) => {
            setInstalling(false);
            showToast(text);
            data.types.again();
          }}
        />
      )}
    </div>
  );
}
