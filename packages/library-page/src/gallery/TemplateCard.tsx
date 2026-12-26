/**
 * A template's card in Templates' grid, and the parts of it other places draw too: its picture (its first preview
 * through the daemon, else the look of the type it is built on), its name (marked Official for the official
 * marketplace's entries only), what to give it and what it gives, and, in small, where a third party's comes from and
 * how it stands here (installed, an update waiting).
 *
 * The whole card is one button: it starts the template (its form, whose own link shows the details), or shows the
 * details where a click cannot start it (`cardStarts`, logic.ts). What it is built on and how often it was installed
 * are in its details. Everything a publisher wrote is text.
 */
import { useId } from 'react';
import { isKey, type Translate } from '../i18n.ts';
import { Icon, ICON, isKnownType, TypeIcon, typeStyle } from '../look.tsx';
import { GalleryImage } from './GalleryImage.tsx';
import { installsText, installsTitle } from '../statistics-view.ts';
import type { GalleryCard, TemplateCardView } from './logic.ts';

/** How many templates, in the page's words ("1 template", "3 templates"). */
export const templatesText = (t: Translate, count: number): string => (count === 1 ? t('gallery.templatesOne') : t('gallery.templatesMany', { count: String(count) }));

/** How many files, in the page's words ("1 file", "12 files"). */
export const filesText = (t: Translate, count: number): string => (count === 1 ? t('template.filesOne') : t('template.filesMany', { count: String(count) }));

/** A built-in type's name in the page's words. */
export const builtinName = (t: Translate, id: string): string => {
  const key = `type.${id}`;
  return isKey(key) ? t(key) : id;
};

/** How a card stands here, in words: installed under another id says which. */
export function standingText(card: Pick<GalleryCard, 'standing' | 'local' | 'id'>, t: Translate): string {
  if (card.standing === 'installed' && card.local && card.local.id !== card.id) return t('gallery.installedAs', { id: card.local.id });
  return t(`gallery.standing.${card.standing}` as const);
}

/** A card's picture: its first preview, else the look of the type it is built on, else a generic one. */
export function CardArt({ card, size = 34 }: { card: Pick<GalleryCard, 'base' | 'images'>; size?: number }) {
  const base = card.base?.[0];
  const art =
    base && isKnownType(base) ? (
      <span className="oa-gcard-art" style={typeStyle(base)}>
        <TypeIcon type={base} size={size} />
      </span>
    ) : (
      <span className="oa-gcard-art">
        <Icon d={ICON.types} size={Math.round(size * 0.88)} />
      </span>
    );
  return card.images[0] ? <GalleryImage route={card.images[0]} alt="" className="oa-gcard-img" fallback={art} /> : art;
}

/** The Official mark, beside the name of an entry of the official marketplace. */
export function OfficialMark({ t }: { t: Translate }) {
  return (
    <span className="oa-gofficial" data-testid="template-official">
      <Icon d={ICON.tick} size={11} />
      {t('gallery.official')}
    </span>
  );
}

/** How often an official template was installed ("1,234 installs"); nothing when that is not known, or never. */
export function InstallCount({ installs, t }: { installs: number | null | undefined; t: Translate }) {
  const text = installsText(installs, t);
  if (!text) return null;
  return (
    <span className="oa-ginstalls" data-testid="template-installs" data-installs={installs ?? undefined} title={installsTitle(installs, t)}>
      {text}
    </span>
  );
}

/** "Based on Slides", or "Own page" for a type with a page of its own. */
export const basedOnText = (base: readonly string[] | null, t: Translate): string =>
  base?.length ? t('template.basedOn', { base: base.map((id) => builtinName(t, id)).join(', ') }) : t('gallery.ownPage');

/** The words of how a card stands, when it says so ({@link TemplateCardView.state}). */
function stateText(card: GalleryCard, view: TemplateCardView, t: Translate): string {
  if (view.state === null) return '';
  if (view.state === 'blocked') return t('gallery.blocked');
  if (view.state === 'update') return t('gallery.standing.update');
  return standingText(card, t);
}

export function TemplateCard({ card, view, takes, gives, starts, t, onPick }: {
  card: GalleryCard;
  view: TemplateCardView;
  /** What to give it (`startTakes`); '' when it asks for nothing to be written or added. */
  takes: string;
  /** What it gives: the sentence its form says too. */
  gives: string;
  /** Clicking it starts it (`cardStarts`); else it shows its details. */
  starts: boolean;
  t: Translate;
  onPick(): void;
}) {
  const id = useId();
  const state = stateText(card, view, t);
  return (
    <li className="oa-gcard" data-gallery-card={card.key} data-standing={card.standing} data-testid="template-card">
      <button
        type="button"
        className="oa-gcard-open"
        data-testid={starts ? 'template-use' : 'template-open'}
        aria-label={starts ? t('template.useNamed', { name: card.name }) : undefined}
        aria-describedby={`${id}-about`}
        onClick={onPick}
      >
        <span className="oa-gcard-pic">
          <CardArt card={card} />
        </span>
        <span className="oa-gcard-body">
          <span className="oa-gcard-title">
            <span className="oa-gcard-name" dir="auto">
              {card.name}
            </span>
            {view.official && <OfficialMark t={t} />}
          </span>
          <span id={`${id}-about`} className="oa-gcard-about">
            {takes ? (
              <span className="oa-gcard-facts">
                <span className="oa-gcard-fact">{t('start.takes')}</span>
                <span className="oa-gcard-takes" data-testid="template-card-takes" dir="auto">
                  {takes}
                </span>
                {gives && (
                  <>
                    <span className="oa-gcard-fact">{t('start.gives')}</span>
                    <span className="oa-gcard-line" dir="auto">
                      {gives}
                    </span>
                  </>
                )}
              </span>
            ) : (
              <span className="oa-gcard-line" dir="auto">
                {gives}
              </span>
            )}
            {(view.from || state) && (
              <span className="oa-gcard-foot">
                {view.from && (
                  <span className="oa-gcard-from" data-testid="template-card-from" dir="auto">
                    {view.from}
                  </span>
                )}
                {state && (
                  <span className="oa-gcard-state" data-testid="gallery-card-standing" data-state={view.state ?? undefined}>
                    {state}
                  </span>
                )}
              </span>
            )}
          </span>
        </span>
      </button>
    </li>
  );
}
