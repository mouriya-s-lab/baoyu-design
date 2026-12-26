/**
 * **Used recently**, above Templates' cards: the installed templates an artifact was made with here, the last ones
 * first (`recentTemplates`), each with what it was started with (who took it, and the choices made: last-start.ts, kept
 * in this browser), else when. **Use again** opens its form with those choices, and nothing written in (the store's
 * `startAgain`).
 */
import { useNow, since } from '../time.ts';
import type { Translate } from '../i18n.ts';
import type { TypeTile } from '../library/routes.ts';
import { lastStartWords, type LastStart } from '../last-start.ts';
import { startFormView } from '../start-form.ts';
import type { RecentTemplate } from './logic.ts';
import { CardArt } from './TemplateCard.tsx';

/** The line under a recent template's name: "Last handed to Codex · Refined", else "Used 2 hours ago". */
export function recentLine(item: RecentTemplate, last: LastStart | undefined, tile: TypeTile | undefined, now: number, t: Translate): string {
  const to = last?.app ? t('gallery.lastTo', { app: last.app }) : t('gallery.lastUsed', { when: since(new Date(item.used).toISOString(), now, t) });
  return [to, ...(last && tile ? lastStartWords(startFormView(tile, t('time.locale')), last, 2, t) : [])].join(' · ');
}

export function RecentTemplates({ items, starts, tiles, t, onAgain }: {
  items: readonly RecentTemplate[];
  starts: ReadonlyMap<string, LastStart>;
  tiles: readonly TypeTile[];
  t: Translate;
  onAgain(item: RecentTemplate): void;
}) {
  const now = useNow();
  return (
    <section className="oa-grecent" aria-labelledby="oa-gallery-recent" data-testid="gallery-recent">
      <h2 id="oa-gallery-recent">{t('gallery.recent')}</h2>
      <ul>
        {items.map((item) => (
          <li key={item.id} className="oa-grecent-item" data-testid="recent-template" data-template={item.id}>
            <span className="oa-grecent-pic">
              <CardArt card={item.card} size={22} />
            </span>
            <span className="oa-grecent-text">
              <span className="oa-grecent-name" dir="auto">
                {item.card.name}
              </span>
              <span className="oa-grecent-line" data-testid="recent-line" dir="auto">
                {recentLine(item, starts.get(item.id), tiles.find((tile) => tile.id === item.id), now, t)}
              </span>
            </span>
            <button type="button" className="oa-btn" data-testid="recent-use" aria-label={t('gallery.againNamed', { name: item.card.name })} onClick={() => onAgain(item)}>
              {t('gallery.again')}
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}
