/**
 * The Open Artifacts page: an entry in the app's left sidebar that lists every artifact in the open-artifacts library,
 * as Artifacts page lists a person's artifacts:
 *
 *   Open Artifacts                                                                [+]
 *
 *   Make something new
 *   [ Slides ] [ Design ] [ Whiteboard ] …
 *
 *   Templates  2 installed · 4 more official                [‹] [›]  Browse all templates →
 *   [▣ Talk brief  Use] [▣ One-pager  Use] │ [▣ Weekly report  Use] [▣ …
 *
 *   Your artifacts  23                                    [search] [filter] [list/grid]
 *   ┌────────────┐ ┌────────────┐ ┌────────────┐
 *   │ thumbnail  │ │ thumbnail  │ │ thumbnail  │
 *   │▣ Q3 results│ │▣ Landing   │ │▣ Brand kit │
 *   └────────────┘ └────────────┘ └────────────┘
 *
 * The tiles are the types the daemon has installed (with the gallery, the built-in ones: the templates, installed or
 * official, are the Templates shelf under them, HomeTemplates.tsx). A tile starts a session to make one of that type
 * (how is the host's: `PageHost.create`, store.ts). A pointer resting on a tile shows a card with what the type makes
 * and a button that does what the tile does (keyboard focus shows it too). The artifacts are under a heading of their
 * own, with the library's search, filter and layout; a folder's page has them in its heading instead.
 *
 * A card opens the artifact's page (the Shell: comments, share, export) where the host shows it (`PageHost.show`). Its
 * thumbnail is a picture of its editor, taken by the host (`PageHost.capture`) again when its files changed. Its menu
 * pins, renames, duplicates (with the host's `PageApi.duplicate`), copies the link, opens the share panel and deletes.
 *
 * With the host's settings routes (`PageEnv.settings`) the heading ends with a gear that swaps the library for the
 * settings view (SettingsView.tsx) in the same page; the store's `settings` says which section is on screen.
 *
 * With the host's `PageApi.importLink` the New menu (+ in the heading) ends with Import from link: a dialog that makes
 * a copy of an artifact shared to the web, or of a design canvas, a slide deck, a design system or a page shared on
 * claude.ai, from its link. A link pasted on the page (not into a field) or dropped on it opens the dialog with the link
 * in it; the person still starts the copy.
 * A copy that left something out keeps the dialog open, saying what, until the person opens the copy.
 *
 * A page narrower than {@link NARROW_PAGE} pixels (its own width, as in an agent app's side panel) is laid out for it:
 *
 *   Open Artifacts                          [search] [settings]
 *   New        [Docs] [Slides] [Sheets] [Design] More…
 *   Official templates                      All templates ›
 *   [picture] Talk brief  Official                       [Use]
 *   Recent                                  All artifacts ›
 *   ▣ Q1 roadmap   Whiteboard · 2 hours ago
 *
 * All artifacts › (and search) is the whole library with its folders, filter, layout and New; Templates and Settings
 * open under a bar with back in place of the tabs; the template dialogs and the start form take the whole page.
 */
import { type CSSProperties, Fragment, type ReactNode, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { DESIGN_SYSTEM_TYPE, folderChainIds, folderDesignSystemChoices } from '@openartifactsai/protocol';
import type { PageArtifact, PageFolder, TypeTile } from '../library/routes.ts';
import { usePageEnv, useSessionTitle } from '../env.tsx';
import { countByType, DATES, isFiltered, NO_FILTERS, NO_PROJECT, projectChoices, projectName, sharedOn, sharingSites, SHARINGS, siteLabel, SORTS, visibleArtifacts, type Filters, type ProjectChoice } from '../filters.ts';
import { copyMarkOf, isLocalCopy, linkOf } from '../copies.ts';
import { isKey, type Translate } from '../i18n.ts';
import { dragOffersLink, droppedLink, isEditableTarget, sharedLinkIn } from '../import-link.ts';
import { ArtifactsIcon, BETA, Doodle, Drawn, Icon, ICON, inTypeOrder, svg, TileIcon, tileLook, TypeIcon, typeStyle } from '../look.tsx';
import { usePage } from '../store.ts';
import { ChangelogFooter, ChangelogView, closeChangelog, useChangelog, VersionBadge } from '../changelog.tsx';
import { UpdatePanel } from '../updates.tsx';
import { StatisticsNotice, useStatisticsOpened } from '../statistics.tsx';
import { SettingsView, type SettingsSectionEntry } from '../settings/SettingsView.tsx';
import { GalleryView } from '../gallery/Gallery.tsx';
import { HomeTemplateRows, HomeTemplates, useOfficialTemplates } from '../gallery/HomeTemplates.tsx';
import { TemplateUseDialog } from '../gallery/TemplateUse.tsx';
import { isBuiltin, templateShelf, tileTitle } from '../gallery/logic.ts';
import { Dialog } from './Dialog.tsx';
import { Menu, SubMenu } from './Menu.tsx';
import { AccessBadge, DragPill, FolderCard, FolderDeleteDialog, FolderDescribeDialog, FolderMark, FolderMenu, FolderNameDialog, FolderPath, FolderRow, MoveConfirmDialog, MoveDialog, MovePanel, MoveSaid, useMoveDrag, type FolderAct, type MoveDrag } from './Folders.tsx';
import { FolderSharingDialog } from './FolderSharing.tsx';
import { FolderStrips } from './FolderStrips.tsx';
import { deleteBlocked, folderItemActs, folderItemMark } from '../folder-sharing.ts';
import { artifactActs, folderAccess, folderActs, folderStatus, sharingKnown, type ListedIn } from '../access.ts';
import { folderCells, folderHolds, folderIndex, folderLabel, folderTimes, listing, popupOn, type Entry, type HeldPopup, type Listing, type MoveSubject } from '../folders.ts';
import { ago, since, useNow } from '../time.ts';
import { StartDialog } from './StartDialog.tsx';
import { BACK_ICON, NarrowProvider, useNarrowBox } from './Panel.tsx';
import { NARROW_PAGE, newChips, recentArtifacts } from '../narrow.ts';
import { TemplateMenuItems, useTemplateDialogs } from './ArtifactTemplate.tsx';

/** A type's name: the page's word for it, else the daemon's title. */
function typeLabel(t: Translate, id: string, title?: string): string {
  const key = `type.${id}`;
  return isKey(key) ? t(key) : title || id;
}

/** What a type makes: the page's words for it, else the daemon's description. */
function typeAbout(t: Translate, id: string, description?: string): string {
  const key = `about.${id}`;
  return isKey(key) ? t(key) : description || '';
}

// ---------- the picture ----------

function Preview({ artifact }: { artifact: PageArtifact }) {
  const { api } = usePageEnv();
  const url = artifact.thumbnail === null ? null : api.thumbnailUrl(artifact.id, artifact.thumbnail);
  const dark = artifact.thumbnail !== null && artifact.darkThumbnail ? api.thumbnailUrl(artifact.id, artifact.thumbnail, 'dark') : null;
  const [broken, setBroken] = useState<string | null>(null);
  const shown = url !== null && broken !== url;
  return (
    <span className="oa-preview" data-stack={shown && artifact.type === 'docs'}>
      {shown ? (
        <span className="oa-sheet">
          <picture>
            {dark && <source media="(prefers-color-scheme: dark)" srcSet={dark} />}
            <img src={url} alt="" draggable={false} onError={() => setBroken(url)} />
          </picture>
        </span>
      ) : (
        <Drawn type={artifact.type} title={artifact.title} />
      )}
    </span>
  );
}

// ---------- menus and dialogs ----------

function ChoiceItem({ label, on, count, onPick }: { label: string; on: boolean; count?: number; onPick(): void }) {
  return (
    <button type="button" className="oa-menu-item" role="menuitemradio" aria-checked={on} onClick={onPick}>
      <span className="oa-menu-label">{label}</span>
      {count !== undefined && <span className="oa-menu-count">{count}</span>}
      {on && (
        <span className="oa-tick">
          <Icon d={ICON.tick} />
        </span>
      )}
    </button>
  );
}

function FilterMenu({ anchor, filters, setFilters, types, counts, projects, sites, t, onClose, onFolderFromProject }: {
  anchor: HTMLElement;
  filters: Filters;
  setFilters(next: Filters): void;
  types: readonly { id: string; title: string }[];
  counts: Map<string, number>;
  /** The projects the library has artifacts of; empty: no project menu. */
  projects: readonly ProjectChoice[];
  /** The sites the library's artifacts are shared on, with how many each ({@link sharingSites}). */
  sites: Map<string, number>;
  t: Translate;
  onClose(): void;
  /** This computer's library: makes a folder of the one project chosen (its source) and opens it. */
  onFolderFromProject?(project: string): void;
}) {
  const [open, setOpen] = useState<string | null>(null);
  const oneProject = filters.projects.length === 1 && filters.projects[0] !== NO_PROJECT ? filters.projects[0]! : null;
  const titleOf = (id: string) => typeLabel(t, id, types.find((type) => type.id === id)?.title);
  const typeValue = filters.types.length === 0 ? t('filter.any') : filters.types.length === 1 ? titleOf(filters.types[0]!) : t('filter.some', { count: String(filters.types.length) });
  const projectLabel = (choice: ProjectChoice) => (choice.project === NO_PROJECT ? t('filter.noProject') : choice.label);
  const pickedProject = projects.find((choice) => choice.project === filters.projects[0]);
  const projectValue =
    filters.projects.length === 0 ? t('filter.any') : filters.projects.length === 1 ? (pickedProject ? projectLabel(pickedProject) : projectName(filters.projects[0]!)) : t('filter.some', { count: String(filters.projects.length) });
  return (
    <Menu anchor={anchor} label={t('filter.button')} onClose={onClose}>
      <SubMenu id="sort" label={t('filter.sort')} value={t(`sort.${filters.sort}`)} open={open} setOpen={setOpen}>
        {SORTS.map((sort) => (
          <ChoiceItem key={sort} label={t(`sort.${sort}`)} on={filters.sort === sort} onPick={() => setFilters({ ...filters, sort })} />
        ))}
      </SubMenu>
      <div className="oa-menu-rule" role="separator" />
      <SubMenu id="type" label={t('filter.type')} value={typeValue} open={open} setOpen={setOpen}>
        {types.map(({ id }) => {
          const on = filters.types.includes(id);
          return (
            <button
              key={id}
              type="button"
              className="oa-menu-item"
              role="menuitemcheckbox"
              aria-checked={on}
              onClick={() => setFilters({ ...filters, types: on ? filters.types.filter((x) => x !== id) : [...filters.types, id] })}
            >
              <span className="oa-check" data-on={on}>
                <Icon d={ICON.tick} size={12} />
              </span>
              <span className="oa-menu-label">{titleOf(id)}</span>
              <span className="oa-menu-count">{counts.get(id) ?? 0}</span>
            </button>
          );
        })}
      </SubMenu>
      {projects.length > 0 && (
        <SubMenu id="project" label={t('filter.project')} value={projectValue} open={open} setOpen={setOpen}>
          {projects.map((choice) => {
            const on = filters.projects.includes(choice.project);
            return (
              <button
                key={choice.project || 'none'}
                type="button"
                className="oa-menu-item"
                role="menuitemcheckbox"
                aria-checked={on}
                title={choice.project || undefined}
                data-project={choice.project}
                onClick={() => setFilters({ ...filters, projects: on ? filters.projects.filter((x) => x !== choice.project) : [...filters.projects, choice.project] })}
              >
                <span className="oa-check" data-on={on}>
                  <Icon d={ICON.tick} size={12} />
                </span>
                <span className="oa-menu-label">{projectLabel(choice)}</span>
                <span className="oa-menu-count">{choice.count}</span>
              </button>
            );
          })}
        </SubMenu>
      )}
      <SubMenu id="date" label={t('filter.date')} value={t(`date.${filters.date}`)} open={open} setOpen={setOpen}>
        {DATES.map((date) => (
          <ChoiceItem key={date} label={t(`date.${date}`)} on={filters.date === date} onPick={() => setFilters({ ...filters, date })} />
        ))}
      </SubMenu>
      <SubMenu
        id="sharing"
        label={t('filter.sharing')}
        value={filters.sharing === 'shared' && filters.site !== null ? siteLabel(t, filters.site) : t(`sharing.${filters.sharing}`)}
        open={open}
        setOpen={setOpen}
      >
        {SHARINGS.map((sharing) => (
          <ChoiceItem key={sharing} label={t(`sharing.${sharing}`)} on={filters.sharing === sharing && filters.site === null} onPick={() => setFilters({ ...filters, sharing, site: null })} />
        ))}
        {/* Shared on one site: each site an artifact is shared on, with how many. */}
        {sites.size > 0 && <div className="oa-menu-rule" role="separator" />}
        {[...sites].map(([site, count]) => (
          <ChoiceItem
            key={site}
            label={t('sharing.on', { site: siteLabel(t, site) })}
            count={count}
            on={filters.sharing === 'shared' && filters.site === site}
            onPick={() => setFilters({ ...filters, sharing: 'shared', site })}
          />
        ))}
      </SubMenu>
      <div className="oa-menu-rule" role="separator" />
      <div onMouseEnter={() => setOpen(null)}>
        <button type="button" className="oa-menu-item" role="menuitemcheckbox" aria-checked={filters.pinned} onClick={() => setFilters({ ...filters, pinned: !filters.pinned })}>
          <span className="oa-menu-label">{t('filter.pinned')}</span>
          {filters.pinned && (
            <span className="oa-tick">
              <Icon d={ICON.tick} />
            </span>
          )}
        </button>
        {isFiltered(filters) && (
          <button type="button" className="oa-menu-item" role="menuitem" onClick={() => setFilters({ ...NO_FILTERS, sort: filters.sort })}>
            <span className="oa-menu-label">{t('filter.clear')}</span>
          </button>
        )}
        {oneProject !== null && onFolderFromProject && (
          <>
            <div className="oa-menu-rule" role="separator" />
            <button
              type="button"
              className="oa-menu-item"
              role="menuitem"
              data-testid="folder-from-project"
              onClick={() => {
                onClose();
                onFolderFromProject(oneProject);
              }}
            >
              <Icon d={ICON.folderPlus} />
              <span className="oa-menu-label">{t('fs.fromProject')}</span>
            </button>
          </>
        )}
      </div>
    </Menu>
  );
}

type Act = 'pin' | 'rename' | 'duplicate' | 'copy' | 'share' | 'delete';

/** A host's own item in a card's "More" menu (after Share): its words, an optional icon (a 16×16 path), and what it does. */
export interface CardAction {
  id: string;
  label: string;
  icon?: string;
  run(artifact: PageArtifact): void;
}

function ActionsMenu({
  anchor,
  artifact,
  t,
  onClose,
  act,
  duplicate,
  extra = [],
  onExtra,
  move,
  inFolder,
  designDefault,
  copy,
  template,
}: {
  anchor: HTMLElement;
  artifact: PageArtifact;
  t: Translate;
  onClose(): void;
  act: (what: Act) => void;
  /** The host can copy an artifact. */
  duplicate: boolean;
  extra?: readonly CardAction[];
  onExtra?: (action: CardAction) => void;
  /** Move to, with the host's folders: a panel beside the menu, or a dialog on a narrow page. */
  move?: { narrow: boolean; panel: ReactNode; openDialog(): void };
  /**
   * This computer's library, for an artifact in a folder: making it the folder's home page (or not), and leaving it out
   * of the shares of its folder and those above (or putting it back).
   */
  inFolder?: { home: 'set' | 'unset' | null; onHome(): void; shares: Array<{ key: string; label: string; excluded: boolean; run(): void }> };
  /** A design system, where the host keeps a default of the person's own: Make my default, or Remove as my default. */
  designDefault?: { on: boolean; run(): void };
  /** A published artifact, where the host keeps copies of them: its sync and the way it is worked on ({@link CopyItems}). */
  copy?: { done(): void };
  /** Its template, its restriction and Save as template (ArtifactTemplate.tsx), before the host's own items. */
  template?: ReactNode;
}) {
  const [open, setOpen] = useState<string | null>(null);
  // What the person's role does not allow is left out, and so are its keys (a site's library; on this computer's own
  // every artifact is the person's).
  const acts = artifactActs(artifact);
  const item = (what: Exclude<Act, 'delete'>, icon: ReactNode | string, label: string, key?: string) => (
    <button type="button" className="oa-menu-item" role="menuitem" aria-keyshortcuts={key} onMouseEnter={() => setOpen(null)} onClick={() => act(what)}>
      <Icon d={icon} />
      <span className="oa-menu-label">{label}</span>
      {key && <kbd className="oa-menu-key">{key}</kbd>}
    </button>
  );
  return (
    <Menu
      anchor={anchor}
      label={t('action.more')}
      onClose={onClose}
      onKey={(key) => {
        const what = ({ p: 'pin', r: 'rename', c: 'copy', s: 'share' } as const)[key];
        if (what === undefined || (what === 'rename' && !acts.rename)) return false;
        act(what);
        return true;
      }}
    >
      {item('pin', ICON.pin, t(artifact.pinned ? 'action.unpin' : 'action.pin'), 'P')}
      {acts.rename && item('rename', ICON.rename, t('action.rename'), 'R')}
      {duplicate && item('duplicate', ICON.copy, t('action.duplicate'))}
      {item('copy', ICON.link, t('action.copy'), 'C')}
      {item('share', ICON.share, t('action.share'), 'S')}
      {copy && <CopyItems artifact={artifact} t={t} onEnter={() => setOpen(null)} onDone={copy.done} />}
      {move &&
        acts.move &&
        (move.narrow ? (
          <button type="button" className="oa-menu-item" role="menuitem" aria-haspopup="dialog" data-testid="move-to" onMouseEnter={() => setOpen(null)} onClick={move.openDialog}>
            <Icon d={ICON.moveTo} />
            <span className="oa-menu-label">{t('folder.moveToDialog')}</span>
          </button>
        ) : (
          <SubMenu id="move" label={t('folder.moveTo')} value="" icon={ICON.moveTo} open={open} setOpen={setOpen} testId="move-to" panelClass="oa-move-panel">
            {move.panel}
          </SubMenu>
        ))}
      {inFolder && (inFolder.home !== null || inFolder.shares.length > 0) && <div className="oa-menu-rule" role="separator" />}
      {inFolder?.home && (
        <button type="button" className="oa-menu-item" role="menuitem" data-testid={inFolder.home === 'set' ? 'folder-home-set' : 'folder-home-unset'} onMouseEnter={() => setOpen(null)} onClick={inFolder.onHome}>
          <Icon d={ICON.folder} />
          <span className="oa-menu-label">{t(inFolder.home === 'set' ? 'fs.setHome' : 'fs.unsetHome')}</span>
        </button>
      )}
      {inFolder?.shares.map((share) => (
        <button key={share.key} type="button" className="oa-menu-item" role="menuitem" data-testid={share.excluded ? 'folder-include' : 'folder-exclude'} onMouseEnter={() => setOpen(null)} onClick={share.run}>
          <Icon d={ICON.share} />
          <span className="oa-menu-label">{share.label}</span>
        </button>
      ))}
      {designDefault && (
        <button type="button" className="oa-menu-item" role="menuitem" data-testid={designDefault.on ? 'design-default-remove' : 'design-default-make'} onMouseEnter={() => setOpen(null)} onClick={designDefault.run}>
          <Icon d={ICON.pin} />
          <span className="oa-menu-label">{t(designDefault.on ? 'designDefault.remove' : 'designDefault.make')}</span>
        </button>
      )}
      {template}
      {extra.map((action) => (
        <button key={action.id} type="button" className="oa-menu-item" role="menuitem" data-action={action.id} onMouseEnter={() => setOpen(null)} onClick={() => onExtra?.(action)}>
          <Icon d={action.icon ?? ''} />
          <span className="oa-menu-label">{action.label}</span>
        </button>
      ))}
      {acts.delete && <div className="oa-menu-rule" role="separator" />}
      {acts.delete && (
        <button type="button" className="oa-menu-item" role="menuitem" data-danger="true" onMouseEnter={() => setOpen(null)} onClick={() => act('delete')}>
          <Icon d={ICON.trash} />
          <span className="oa-menu-label">{t('action.delete')}</span>
        </button>
      )}
    </Menu>
  );
}

/**
 * The New menu: a new session (when the host starts one with no type), then each type (while the app can start one),
 * then Import from link (with the host's `importLink`).
 */
function CreateMenu({ anchor, tiles, canCreate, session, canImport, folder, t, onClose, create, importLink, newFolder }: {
  anchor: HTMLElement;
  tiles: readonly TypeTile[];
  /** The app can start a session here, and on a folder's page the folder takes artifacts. */
  canCreate: boolean;
  session: boolean;
  canImport: boolean;
  /**
   * With the host's folders: `top` (Folder before the types), or `in` a folder's page (New folder after them); left
   * out on a folder's page whose folder takes no folders.
   */
  folder?: 'top' | 'in';
  t: Translate;
  onClose(): void;
  create(type?: string): void;
  importLink(): void;
  newFolder(): void;
}) {
  const { api } = usePageEnv();
  const sessionItem = session && canCreate;
  const types = canCreate ? tiles : [];
  const folderItem = (
    <button type="button" className="oa-menu-item" role="menuitem" aria-haspopup="dialog" data-testid="new-folder" onClick={newFolder}>
      <Icon d={folder === 'in' ? ICON.folderPlus : ICON.folder} />
      <span className="oa-menu-label">{t(folder === 'in' ? 'folder.newFolder' : 'folder.entry')}</span>
    </button>
  );
  return (
    <Menu anchor={anchor} label={t('create.new')} onClose={onClose}>
      {sessionItem && (
        <button type="button" className="oa-menu-item" role="menuitem" onClick={() => create()}>
          <Icon d={ICON.chat} />
          <span className="oa-menu-label">{t('create.session')}</span>
        </button>
      )}
      {folder === 'top' && folderItem}
      {(sessionItem || folder === 'top') && types.length > 0 && <div className="oa-menu-rule" role="separator" />}
      {types.map((tile) => (
        <button key={tile.id} type="button" className="oa-menu-item" role="menuitem" data-type={tile.id} onClick={() => create(tile.id)} style={typeStyle(tileLook(tile))}>
          <span className="oa-menu-glyph">
            <TileIcon tile={tile} size={16} src={tile.icon && api.typeIconUrl ? api.typeIconUrl(tile.id) : null} />
          </span>
          <span className="oa-menu-label">{typeLabel(t, tile.id, tile.title)}</span>
        </button>
      ))}
      {folder === 'in' && types.length > 0 && <div className="oa-menu-rule" role="separator" />}
      {folder === 'in' && folderItem}
      {canImport && (sessionItem || types.length > 0 || folder !== undefined) && <div className="oa-menu-rule" role="separator" />}
      {canImport && (
        <button type="button" className="oa-menu-item" role="menuitem" aria-haspopup="dialog" data-testid="import-link" onClick={importLink}>
          <Icon d={ICON.link} />
          <span className="oa-menu-label">{t('importLink.entry')}</span>
        </button>
      )}
    </Menu>
  );
}

function RenameDialog({ artifact, t, onClose, onSave, returnFocus }: { artifact: PageArtifact; t: Translate; onClose(): void; onSave(title: string): void; returnFocus: HTMLElement | null }) {
  const [title, setTitle] = useState(artifact.title);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    input.current?.focus();
    input.current?.select();
  }, []);
  const clean = title.trim();
  const ready = clean !== '';
  return (
    <Dialog label={t('rename.title')} onClose={onClose} returnFocus={returnFocus}>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          if (ready) onSave(clean);
        }}
      >
        <h2>{t('rename.title')}</h2>
        <input ref={input} value={title} aria-label={t('rename.title')} maxLength={200} onChange={(event) => setTitle(event.target.value)} />
        <div className="oa-dialog-actions">
          <button type="button" className="oa-btn" onClick={onClose}>
            {t('dialog.cancel')}
          </button>
          <button type="submit" className="oa-btn" data-primary="true" disabled={!ready}>
            {t('rename.save')}
          </button>
        </div>
      </form>
    </Dialog>
  );
}

/** Asks before an artifact is deleted. Cancel has the keyboard (the dialog's first control), so a repeated Enter does not delete. */
function DeleteDialog({ artifact, t, onClose, onDelete, returnFocus, systemOf = [] }: {
  artifact: PageArtifact;
  t: Translate;
  onClose(): void;
  onDelete(): void;
  returnFocus: HTMLElement | null;
  /** A design system: the folders (their names) that chose it as theirs. */
  systemOf?: readonly string[];
}) {
  const title = t('delete.title', { title: artifact.title });
  // A design system that is a default says whose: the person's own, the site's, the folders'.
  const defaults = [
    artifact.designDefault?.you ? t('delete.defaultYou') : null,
    artifact.designDefault?.site ? t('delete.defaultSite') : null,
    systemOf.length ? t('delete.defaultFolders', { folders: systemOf.join(', ') }) : null,
  ].filter((line): line is string => line !== null);
  return (
    <Dialog label={title} onClose={onClose} returnFocus={returnFocus}>
      <h2>{title}</h2>
      <p>{t('delete.moves')}</p>
      {artifact.webShare && <p data-webshare="">{t('delete.webShared', { url: artifact.webShare.url, manage: artifact.webShare.manage })}</p>}
      {defaults.length > 0 && <p data-design-default="">{defaults.join(' ')}</p>}
      <div className="oa-dialog-actions">
        <button type="button" className="oa-btn" onClick={onClose}>
          {t('dialog.cancel')}
        </button>
        <button type="button" className="oa-btn" data-danger="true" onClick={onDelete}>
          {t('delete.confirm')}
        </button>
      </div>
    </Dialog>
  );
}

/** `returnFocus`: where the keyboard goes when the dialog closes, when it was opened from a menu's item (gone by then). */
function ImportDialog({ t, returnFocus }: { t: Translate; returnFocus: HTMLElement | null }) {
  const state = usePage((s) => s.importDialog);
  const busy = usePage((s) => s.importing);
  const setLink = usePage((s) => s.setImportLink);
  const close = usePage((s) => s.closeImport);
  const run = usePage((s) => s.importLink);
  const openCopy = usePage((s) => s.openImported);
  const form = useRef<HTMLFormElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const primary = useRef<HTMLButtonElement>(null);
  const done = state?.done ?? null;
  // The input takes the keyboard, and again once a failed copy gives it back. While a copy runs the input and the
  // button are disabled, so the form holds it: Escape still closes the dialog. A copy that left something out is made:
  // the input is off and Open has it, so Enter opens the copy.
  useEffect(() => {
    if (done !== null) primary.current?.focus();
    else if (busy) form.current?.focus();
    else input.current?.focus();
  }, [busy, done]);
  if (state === null) return null;
  const typed = state.link.trim();
  const valid = sharedLinkIn(typed) !== null;
  const hint = typed !== '' && !valid && done === null;
  return (
    <Dialog label={t('importLink.title')} onClose={close} testId="import-link-dialog" returnFocus={returnFocus}>
      <form
        ref={form}
        className="oa-import"
        tabIndex={-1}
        noValidate
        onSubmit={(event) => {
          event.preventDefault();
          if (done !== null) void openCopy();
          else if (valid && !busy) void run();
        }}
      >
        <h2>{t('importLink.title')}</h2>
        <p className="oa-import-text">{t('importLink.body')}</p>
        <input
          ref={input}
          type="url"
          value={state.link}
          aria-label={t('importLink.input')}
          placeholder={t('importLink.placeholder')}
          autoComplete="off"
          spellCheck={false}
          disabled={busy || done !== null}
          {...(hint ? { 'aria-invalid': true, 'aria-describedby': 'oa-import-hint' } : {})}
          onChange={(event) => setLink(event.target.value)}
        />
        {hint && (
          <p id="oa-import-hint" className="oa-import-note">
            {t('importLink.invalid')}
          </p>
        )}
        {state.error && (
          <p className="oa-import-note" role="alert" data-kind="error">
            {state.error}
          </p>
        )}
        {done !== null && (
          <p className="oa-import-note" role="status" data-kind="notes">
            {t('importLink.doneNotes', { title: done.artifact.title })}
            {done.notes.map((note, index) => (
              <Fragment key={index}>
                {' '}
                <span className="oa-import-left">{note}</span>
              </Fragment>
            ))}
          </p>
        )}
        <div className="oa-dialog-actions">
          <button type="button" className="oa-btn" onClick={close}>
            {t(busy || done !== null ? 'dialog.close' : 'dialog.cancel')}
          </button>
          <button ref={primary} type="submit" className="oa-btn" data-primary="true" disabled={done === null && (!valid || busy)}>
            {t(done !== null ? 'importLink.open' : busy ? 'importLink.copying' : 'importLink.copy')}
          </button>
        </div>
      </form>
    </Dialog>
  );
}

/** Whether an event happened on the page: inside it, or on the document with nothing focused. */
function onPage(page: HTMLElement | null, target: EventTarget | null): boolean {
  if (page === null) return false;
  return target === document.body || target === document.documentElement || target === document || (target instanceof Node && page.contains(target));
}

/** Whether a modal dialog, the page's or the host's, is open in the document. */
const modalOpen = () => document.querySelector('[aria-modal="true"]') !== null;

function ToastBar() {
  const { t } = usePageEnv();
  const toast = usePage((s) => s.toast);
  const dismiss = usePage((s) => s.dismissToast);
  const undo = usePage((s) => s.undo);
  const open = usePage((s) => s.open);
  useEffect(() => {
    if (toast === null || toast.imported) return;
    const timer = setTimeout(dismiss, toast.undo || toast.copy || toast.kind === 'error' ? 10_000 : 4_000);
    return () => clearTimeout(timer);
  }, [toast, dismiss]);
  if (toast === null) return null;
  return (
    <div key={toast.id} className="oa-toast" role={toast.kind === 'error' ? 'alert' : 'status'} data-kind={toast.kind}>
      <Icon d={ICON.info} />
      <span className="oa-toast-text">{toast.message}</span>
      {toast.retryMove && (
        <button type="button" className="oa-toast-undo" data-testid="retry-import-move" onClick={() => void toast.retryMove!()}>
          {t('importLink.retryMove')}
        </button>
      )}
      {toast.imported && (
        <button type="button" className="oa-toast-undo" data-testid="open-import" onClick={() => void open(toast.imported!)}>
          {t('importLink.open')}
        </button>
      )}
      {toast.copy && (
        <button type="button" className="oa-toast-undo" data-testid="open-copy" onClick={() => void open(toast.copy!)}>
          {t('toast.open')}
        </button>
      )}
      {toast.undo && (
        <button type="button" className="oa-toast-undo" onClick={() => void undo(toast.undo!)}>
          {t('toast.undo')}
        </button>
      )}
      <button type="button" className="oa-toast-close" aria-label={t('toast.close')} onClick={dismiss}>
        <Icon d={ICON.clear} size={14} />
      </button>
    </div>
  );
}

// ---------- the list ----------

interface ItemProps {
  artifact: PageArtifact;
  opening: string | null;
  conversation: string;
  now: number;
  t: Translate;
  onOpen(artifact: PageArtifact): void;
  onPin(artifact: PageArtifact): void;
  menuOpen: boolean;
  onMenu(artifact: PageArtifact, button: HTMLElement): void;
  /** The folder it is in, said before the time (in a search with the host's folders). */
  place?: string;
  /** With the host's folders: what lets it be dragged onto a folder. */
  drag?: MoveDrag;
  /** On a folder's page of this computer's library: the folder's home page, or left out of every share of the folder. */
  mark?: 'home' | 'excluded' | null;
}

/** An artifact's mark on a folder's page: Home page, or Not shared (left out of the folder's shares). */
function FolderItemMark({ mark, t }: { mark: ItemProps['mark']; t: Translate }) {
  if (!mark) return null;
  return (
    <>
      <span className="oa-fs-mark" data-mark={mark} data-testid="artifact-folder-mark">
        {t(mark === 'home' ? 'fs.homeMark' : 'fs.excludedMark')}
      </span>{' '}
    </>
  );
}

/** A card's or a row's drag attributes, with the host's folders. */
const dragOf = (artifact: PageArtifact, drag: MoveDrag | undefined) =>
  drag && artifactActs(artifact).move ? drag.source({ kind: 'artifact', id: artifact.id }, linkOf(artifact) || undefined) : {};

/** A card's tooltip: its folder, the project it was made for when its folder is somewhere else, and its conversation. */
const hint = (artifact: PageArtifact, conversation: string) =>
  [artifact.root, artifact.project && !artifact.root.startsWith(artifact.project) ? artifact.project : '', conversation].filter(Boolean).join('\n');

function PinButton({ artifact, t, onPin }: Pick<ItemProps, 'artifact' | 't' | 'onPin'>) {
  const label = t(artifact.pinned ? 'action.unpin' : 'action.pin');
  return (
    <button type="button" className="oa-act" data-on={artifact.pinned} aria-pressed={artifact.pinned} aria-label={label} title={label} onClick={() => onPin(artifact)}>
      {artifact.pinned ? (
        <svg viewBox="0 0 16 16" aria-hidden="true" style={svg(16)}>
          <path d="M9.75 2.25 13.75 6.25M10.75 3.25 7 6.25 4.5 6.5 9.5 11.5 9.75 9 12.75 5.25M7 9l-4 4" fill="currentColor" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      ) : (
        <Icon d={ICON.pin} />
      )}
    </button>
  );
}

function MoreButton({ artifact, t, menuOpen, onMenu, extra }: Pick<ItemProps, 'artifact' | 't' | 'menuOpen' | 'onMenu'> & { extra?: string }) {
  return (
    <button type="button" className={`oa-act ${extra ?? ''}`} aria-label={t('action.more')} title={t('action.more')} aria-haspopup="menu" aria-expanded={menuOpen} onClick={(event) => onMenu(artifact, event.currentTarget)}>
      <Icon d={ICON.more} />
    </button>
  );
}

function Card({ artifact, opening, conversation, now, t, onOpen, onPin, menuOpen, onMenu, place, drag, mark }: ItemProps) {
  const busy = opening === artifact.id;
  return (
    <li className="oa-item" data-menu={menuOpen} data-artifact={artifact.id} style={typeStyle(artifact.type)} {...dragOf(artifact, drag)}>
      <button type="button" className="oa-card" disabled={opening !== null} aria-busy={busy} title={hint(artifact, conversation)} onClick={() => onOpen(artifact)} data-type={artifact.type}>
        <span className="oa-preview-wrap" style={{ display: 'block', position: 'relative', width: '100%' }}>
          <Preview artifact={artifact} />
          {busy && (
            <span className="oa-busy">
              <span className="oa-spinner" />
              {t('card.opening')}
            </span>
          )}
        </span>
        <span className="oa-info">
          <span className="oa-glyph">
            <TypeIcon type={artifact.type} />
          </span>
          <span className="oa-text">
            <span className="oa-name">{artifact.title}</span>
            <span className="oa-meta">
              <SharedMarks artifact={artifact} t={t} />
              <CopyState id={artifact.id} t={t} />
              <FolderItemMark mark={mark} t={t} />
              {place ? <span className="oa-place">{place} · </span> : null}
              {artifact.project ? <span className="oa-project" data-project={artifact.project}>{projectName(artifact.project)} · </span> : null}
              {ago(artifact.openedAt, now, t)}
            </span>
          </span>
        </span>
      </button>
      <div className="oa-actions">
        <MoreButton artifact={artifact} t={t} menuOpen={menuOpen} onMenu={onMenu} />
        <PinButton artifact={artifact} t={t} onPin={onPin} />
      </div>
    </li>
  );
}

function Row({ artifact, opening, conversation, now, t, onOpen, onPin, menuOpen, onMenu, place, drag, mark }: ItemProps) {
  const busy = opening === artifact.id;
  return (
    <li className="oa-item" data-menu={menuOpen} data-artifact={artifact.id} style={typeStyle(artifact.type)} {...dragOf(artifact, drag)}>
      <button type="button" className="oa-row" disabled={opening !== null} aria-busy={busy} title={hint(artifact, conversation)} onClick={() => onOpen(artifact)} data-type={artifact.type}>
        <span className="oa-glyph">{busy ? <span className="oa-spinner" /> : <TypeIcon type={artifact.type} />}</span>
        <span className="oa-name">{artifact.title}</span>
        <span className="oa-meta">
          {busy ? (
            t('card.opening')
          ) : (
            <>
              <FolderItemMark mark={mark} t={t} />
              {place ? <span className="oa-place">{place} · </span> : null}
              {artifact.project ? <span className="oa-project" data-project={artifact.project}>{projectName(artifact.project)} · </span> : null}
              {ago(artifact.openedAt, now, t)}
            </>
          )}
        </span>
      </button>
      <div className="oa-row-tools">
        <CopyState id={artifact.id} t={t} />
        <SharedMarks artifact={artifact} t={t} />
        <PinButton artifact={artifact} t={t} onPin={onPin} />
        <MoreButton artifact={artifact} t={t} menuOpen={menuOpen} onMenu={onMenu} extra="oa-act-more" />
      </div>
    </li>
  );
}

/** The mark of a local copy with something to say: changes its site does not have yet, or something for the person to do. */
function CopyState({ id, t }: { id: string; t: Translate }) {
  const mark = copyMarkOf(usePage((s) => s.copies[id]), t);
  if (!mark) return null;
  return (
    <span className="oa-shared" role="img" data-copy={mark.kind} title={mark.text} aria-label={mark.text}>
      <Icon d={mark.kind === 'problem' ? ICON.warning : ICON.cloudUp} />
    </span>
  );
}

/** A published artifact's menu: Sync now for a local copy, and the other way of working on it. */
function CopyItems({ artifact, t, onEnter, onDone }: { artifact: PageArtifact; t: Translate; onEnter(): void; onDone(): void }) {
  const status = usePage((s) => s.copies[artifact.id]);
  const busy = usePage((s) => !!s.copyBusy[artifact.id]);
  const readCopy = usePage((s) => s.readCopy);
  const syncCopies = usePage((s) => s.syncCopies);
  const workOn = usePage((s) => s.workOn);
  useEffect(() => void readCopy(artifact), [readCopy, artifact]);
  const local = isLocalCopy(artifact);
  const refused = !local && !!status?.localRefusal;
  const item = (id: string, icon: ReactNode | string, label: string, run: () => void, off: boolean, value = '') => (
    <button
      type="button"
      className="oa-menu-item"
      role="menuitem"
      data-testid={id}
      aria-disabled={off || undefined}
      onMouseEnter={onEnter}
      onClick={() => {
        if (off) return;
        onDone();
        run();
      }}
    >
      <Icon d={icon} />
      <span className="oa-menu-label">{label}</span>
      {value && <span className="oa-menu-value">{value}</span>}
    </button>
  );
  return (
    <>
      {local && item('copy-sync', ICON.refresh, t(busy ? 'copy.syncing' : 'copy.sync'), () => void syncCopies([artifact]), busy)}
      {local
        ? item('copy-live', ICON.globe, t('copy.workLive'), () => void workOn(artifact, 'live'), busy)
        : item('copy-local', ICON.computer, t('copy.workLocal'), () => void workOn(artifact, 'local'), busy || !status || refused, refused ? t('copy.onlyLive') : '')}
    </>
  );
}

/**
 * The marks of where an artifact is shared: people for this computer's network, a globe for the web (every site there
 * in one mark, its tooltip naming them). From `shares` when the host gives them, else the older fields.
 */
function SharedMarks({ artifact, t }: { artifact: PageArtifact; t: Translate }) {
  const sites = sharedOn(artifact);
  const web = sites.filter((site) => site !== 'local');
  const webTitle = artifact.shares
    ? t('card.sharedOn', { sites: web.map((site) => siteLabel(t, site)).join(', ') })
    : artifact.webShare
      ? `${t('card.webShared')}: ${artifact.webShare.url}`
      : t('card.webShared');
  return (
    <>
      {artifact.shares?.some((share) => share.shared === null) && (
        <span className="oa-shared" data-share-unknown="" title={t('card.shareUnknown')} aria-label={t('card.shareUnknown')}>?</span>
      )}
      {sites.includes('local') && (
        <span className="oa-shared" data-shared-on="local" title={t('card.shared')} aria-label={t('card.shared')}>
          <Icon d={ICON.people} />
        </span>
      )}
      {web.length > 0 && (
        <span className="oa-shared" data-webshare="" data-shared-on={web.join(' ')} title={webTitle} aria-label={webTitle}>
          <Icon d={ICON.globe} />
        </span>
      )}
    </>
  );
}

type Popup =
  | { kind: 'filter'; anchor: HTMLElement }
  | { kind: 'create'; anchor: HTMLElement }
  | { kind: 'actions'; anchor: HTMLElement; id: string }
  | { kind: 'folder'; anchor: HTMLElement; id: string };

/** How long the pointer rests on a tile before its card shows, and how long the card stays once the pointer has left. */
const PEEK_SHOW_MS = 350;
const PEEK_HIDE_MS = 160;
const PEEK_ABOUT_ID = 'oa-peek-about';

function TilePeek({ tile, anchor, t, onAct, onEnter, onLeave, onClose }: {
  tile: TypeTile;
  anchor: HTMLElement;
  t: Translate;
  onAct(): void;
  onEnter(): void;
  onLeave(): void;
  onClose(): void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [place, setPlace] = useState<CSSProperties>({ visibility: 'hidden' });
  useLayoutEffect(() => {
    const box = anchor.getBoundingClientRect();
    const width = ref.current?.offsetWidth ?? 0;
    const height = ref.current?.offsetHeight ?? 0;
    const below = box.bottom + 8;
    setPlace({
      left: Math.max(8, Math.min(box.left, window.innerWidth - width - 8)),
      top: below + height <= window.innerHeight - 8 ? below : Math.max(8, box.top - 8 - height),
    });
  }, [anchor]);
  useEffect(() => {
    const gone = () => onClose();
    window.addEventListener('scroll', gone, true);
    window.addEventListener('resize', gone);
    return () => {
      window.removeEventListener('scroll', gone, true);
      window.removeEventListener('resize', gone);
    };
  }, [onClose]);
  const label = typeLabel(t, tile.id, tile.title);
  return (
    <div
      ref={ref}
      className="oa-peek"
      role="group"
      aria-label={label}
      data-testid="open-artifacts-peek"
      data-type={tile.id}
      style={{ ...typeStyle(tile.id), ...place }}
      onPointerEnter={onEnter}
      onPointerLeave={onLeave}
      onKeyDown={(event) => {
        if (event.key === 'Escape') {
          onClose();
          anchor.focus();
        }
      }}
    >
      <div className="oa-peek-title">{label}</div>
      <div className="oa-peek-by">{t('peek.by')}</div>
      <p className="oa-peek-about" id={PEEK_ABOUT_ID}>
        {typeAbout(t, tile.id, tile.description)}
      </p>
      <button type="button" className="oa-peek-act" onClick={onAct}>
        {t('peek.start')}
      </button>
    </div>
  );
}

/** A group of type tiles under a heading of its own ({@link ArtifactsPageProps.tileGroups}). */
export interface TileGroup {
  /** On the group's element as `data-group`, for the host's CSS. */
  id: string;
  /** The group's heading. */
  title: string;
  /** The type ids in the group, in the order the tiles show. Ones that are not installed are left out. */
  types: readonly string[];
}

/** The installed tiles in their groups: what no group names goes at the end of the last one; empty groups are left out. */
function groupTiles(tiles: readonly TypeTile[], groups: readonly TileGroup[]): { group: TileGroup; tiles: TypeTile[] }[] {
  const placed = new Set(groups.flatMap((group) => group.types));
  const rest = tiles.filter((tile) => !placed.has(tile.id));
  return groups
    .map((group, at) => ({
      group,
      tiles: [...group.types.map((id) => tiles.find((tile) => tile.id === id)).filter((tile): tile is TypeTile => tile !== undefined), ...(at === groups.length - 1 ? rest : [])],
    }))
    .filter((entry) => entry.tiles.length > 0);
}

/** Props of {@link ArtifactsPage}. */
export interface ArtifactsPageProps {
  /** The app can start a session from here: the type tiles and the New button. */
  canCreate: boolean;
  /** The search button in the heading (default `true`). Without it the search box shows only when the host asks for it (`focusSearch`) or while there is a query. */
  searchButton?: boolean;
  /**
   * The New button in the heading, with `canCreate` or the host's `PageApi.importLink` (default `true`): its menu has
   * the types, then Import from link. The tiles stay either way; without the button a link pasted or dropped on the
   * page still opens the import dialog, and so does the store's `openImport` (a host's own entry, such as a menu item).
   */
  createButton?: boolean;
  /**
   * The New menu's first item, a new session with no type (default `true`). Off for a host whose `create` makes an
   * artifact of a type and starts no session (the daemon's own page): its menu lists the types only.
   */
  createSession?: boolean;
  /** The type tiles in groups, each under its own heading, instead of one row under "Make something new" (default: one row). */
  tileGroups?: readonly TileGroup[];
  /** The host's look, on the page's root as `data-theme`: `dark` draws the dark one. */
  theme?: 'light' | 'dark';
  /** The host's platform, on the page's root as `data-platform`: `darwin` leaves room for a macOS title bar. */
  platform?: string;
  /** The host's own controls at the start of the heading's tools (e.g. a status button); none by default. */
  headingTools?: ReactNode;
  /** The host's own items in each card's "More" menu, after Share (e.g. a desktop app's Show in Finder); none by default. */
  cardActions?: readonly CardAction[];
  /**
   * The settings view's sections, in order: the shared ones by id and the host's own (default
   * `['sharing', 'send', 'models', 'access', 'usage', 'types', 'statistics', 'language', 'about']`). The view is there only with `PageEnv.settings`.
   */
  settingsSections?: readonly SettingsSectionEntry[];
  /**
   * With the host's folders, a folder's pin is a place in the host's sidebar: its menu says Pin to sidebar and Unpin
   * from sidebar instead of Pin and Unpin (default `false`).
   */
  pinToSidebar?: boolean;
  /**
   * The gallery (default `false`): a host whose settings routes are this computer's daemon's (they reach its
   * marketplaces) gets the Gallery tab between the library and the settings, and, after the built-in tiles, the
   * installed templates used last (one row at most) and Browse templates…. Needs `PageEnv.settings`.
   */
  gallery?: boolean;
  /** Only the Templates view, without the page's title, tabs and library: for an app that has these itself (`embedLibrary`'s `view`). */
  only?: 'templates';
}

/** The page. */
export function ArtifactsPage({ canCreate, theme, platform, searchButton = true, createButton = true, createSession = true, tileGroups, headingTools, cardActions, settingsSections, pinToSidebar = false, gallery = false, only }: ArtifactsPageProps) {
  const { t, api, settings: settingsRoutes } = usePageEnv();
  const canImport = typeof api.importLink === 'function';
  const sessionTitle = useSessionTitle();
  const status = usePage((s) => s.status);
  const artifacts = usePage((s) => s.artifacts);
  const syncCopies = usePage((s) => s.syncCopies);
  const syncingCopies = usePage((s) => Object.keys(s.copyBusy).length > 0);
  const localCopies = useMemo(() => (api.copies ? artifacts.filter(isLocalCopy) : []), [api, artifacts]);
  const types = usePage((s) => s.types);
  const starting = usePage((s) => s.starting);
  const startFill = usePage((s) => s.startFill);
  const startChoice = usePage((s) => s.startChoice);
  const start = usePage((s) => s.start);
  const templateDialogs = useTemplateDialogs();
  const error = usePage((s) => s.error);
  const opening = usePage((s) => s.opening);
  const filters = usePage((s) => s.filters);
  const query = usePage((s) => s.query);
  const layout = usePage((s) => s.layout);
  const dialog = usePage((s) => s.dialog);
  const importDialog = usePage((s) => s.importDialog);
  const openImport = usePage((s) => s.openImport);
  const searchFocus = usePage((s) => s.searchFocus);
  const settingsAt = usePage((s) => s.settings);
  const openSettings = usePage((s) => s.openSettings);
  const closeSettings = usePage((s) => s.closeSettings);
  const inSettings = settingsAt !== null && settingsRoutes !== undefined;
  const galleryAt = usePage((s) => s.gallery);
  const openGallery = usePage((s) => s.openGallery);
  const closeGallery = usePage((s) => s.closeGallery);
  /** The host has the gallery: its tab, and the Browse templates… tile. */
  const hasGallery = gallery && settingsRoutes !== undefined;
  const inGallery = hasGallery && (only === 'templates' || galleryAt !== null) && !inSettings;
  /** The Templates view is all there is ({@link ArtifactsPageProps.only}): nothing to go back to. */
  const galleryOnly = inGallery && only === 'templates';
  /** The settings or the gallery are on screen, in place of the library. */
  const inView = inSettings || inGallery;
  const hasFolders = api.folders !== undefined;
  const folders = usePage((s) => s.folders);
  const limits = usePage((s) => s.limits);
  const foldersRead = usePage((s) => s.foldersRead);
  const folderAt = usePage((s) => (hasFolders ? s.folder : null));
  const folderDialog = usePage((s) => s.folderDialog);
  const folderLinks = usePage((s) => s.folderLinks);
  const folderShare = usePage((s) => s.folderShare);
  const moveConfirm = usePage((s) => s.moveConfirm);
  const localFolders = usePage((s) => s.localFolders);
  const index = useMemo(() => folderIndex(folders), [folders]);
  const current = folderAt === null ? undefined : index.byId.get(folderAt);
  /** Whether the library says who can open a folder (a site's): then a folder not shared is marked Only you. */
  const known = useMemo(() => sharingKnown(folders), [folders]);
  /** What the folder on screen allows (a site's `can`); everything on this computer's own library. */
  const here = current === undefined ? null : folderActs(current, { share: folderShare, links: folderLinks });
  /** A folder's page is on screen (the settings view is not). */
  const inFolder = hasFolders && folderAt !== null && !inView;
  /** On a narrow page: the whole library is on screen (All artifacts ›, a search, a folder), not the home. */
  const [allOpen, setAllOpen] = useState(false);
  // The heading and its tabs stay; what is under them starts at its top when the tab changes.
  const scroller = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (scroller.current) scroller.current.scrollTop = 0;
  }, [inSettings, inGallery, folderAt, allOpen]);
  const {
    reload, watchEvents, watchThumbnails, setFilters, setQuery, setLayout, openDialog, closeDialog, open, create, begin, endStart, pin, rename, copyLink, duplicate, share, remove,
    openFolder, openFolderDialog, closeFolderDialog, createFolder, renameFolder, pinFolder, removeFolder, move, copyFolderLink, shareFolder, confirmMove, cancelMove,
    describeFolder, setFolderHome, setFolderFollow, setFolderDesignSystem, setDesignDefault, setExcluded, folderFromProject,
  } = usePage((s) => s);
  /** The design systems a folder may name: those filed in it or a folder above it. */
  const designSystemsFor = (folder: PageFolder): PageArtifact[] => folderDesignSystemChoices(artifacts, folderChainIds(index.byId, folder.id));
  // The card of the tile the pointer rests on, and the timer that shows or hides it.
  const [peek, setPeek] = useState<{ id: string; anchor: HTMLElement } | null>(null);
  const peekTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const overPeek = useRef(false);
  const [searching, setSearching] = useState(false);
  // A menu belongs to the folder on screen when it opened: the host opening another one (its address, Back) closes it.
  const [held, setHeld] = useState<HeldPopup<Popup> | null>(null);
  const folderNow = useRef(folderAt);
  folderNow.current = folderAt;
  const popup = popupOn(held, folderAt);
  const setPopup = useCallback((next: Popup | null | ((shown: Popup | null) => Popup | null)) => {
    setHeld((before) => {
      const value = typeof next === 'function' ? next(popupOn(before, folderNow.current)) : next;
      return value === null ? null : { popup: value, at: folderNow.current };
    });
  }, []);
  /** The button whose menu opened the rename or delete dialog. */
  const dialogAnchor = useRef<HTMLElement | null>(null);
  /** The New button, when its menu opened the import dialog; the keyboard goes back to it. */
  const importAnchor = useRef<HTMLElement | null>(null);
  const searchBox = useRef<HTMLInputElement>(null);
  const pageRef = useRef<HTMLElement>(null);
  /** The page is narrow (a side panel): its home, and the library under a bar of its own ({@link NARROW_PAGE}). */
  const narrow = useNarrowBox(pageRef);
  const narrowHome = narrow && !inView && !inFolder && !allOpen;
  const narrowAll = narrow && !inView && !inFolder && allOpen;
  const now = useNow();
  const changelogOpen = useChangelog().open;
  // A link pasted or dropped on the library opens the import dialog; not over the settings view or another dialog.
  const linkLands = canImport && !inView && dialog === null && importDialog === null && !changelogOpen;

  useEffect(() => {
    void reload();
    // The events keep the list current; coming back to the window reads it again in case they could not.
    const again = () => {
      if (document.visibilityState === 'visible') void reload();
    };
    document.addEventListener('visibilitychange', again);
    return () => document.removeEventListener('visibilitychange', again);
  }, [reload]);
  useEffect(() => watchEvents(), [watchEvents]);
  // The dialog has given the keyboard back: the next one may open some other way.
  useEffect(() => {
    if (importDialog === null) importAnchor.current = null;
  }, [importDialog]);
  useEffect(() => watchThumbnails(), [watchThumbnails]);
  useEffect(() => {
    if (!linkLands) return;
    const paste = (event: ClipboardEvent) => {
      if (event.defaultPrevented || isEditableTarget(event.target) || !onPage(pageRef.current, event.target) || modalOpen()) return;
      const link = sharedLinkIn(event.clipboardData?.getData('text/plain'));
      if (link === null) return;
      event.preventDefault();
      setPopup(null);
      openImport(link);
    };
    document.addEventListener('paste', paste);
    return () => document.removeEventListener('paste', paste);
  }, [linkLands, openImport]);

  useEffect(() => {
    if (searching) searchBox.current?.focus();
  }, [searching]);
  // The host's own search entry: the box shows (the effect above focuses it), or takes the keyboard when it shows already.
  useEffect(() => {
    if (searchFocus === 0) return;
    // A narrow page searches the whole library.
    setAllOpen(true);
    setSearching(true);
    searchBox.current?.focus();
    searchBox.current?.select();
  }, [searchFocus]);
  // A folder's page, or a search, is the library's: on a narrow page, its back goes to the whole library.
  useEffect(() => {
    if (inFolder || query) setAllOpen(true);
  }, [inFolder, query]);
  // On a narrow page the view changed (home, the library, Templates, Settings) from a control that is gone: the keyboard
  // goes to the new view's title.
  const narrowView = !narrow ? null : inSettings ? 'settings' : inGallery ? 'gallery' : inFolder ? 'folder' : allOpen ? 'all' : 'home';
  const shownView = useRef(narrowView);
  useEffect(() => {
    const was = shownView.current;
    shownView.current = narrowView;
    if (was === narrowView || was === null || narrowView === null || narrowView === 'folder') return;
    const active = document.activeElement;
    if (active !== null && active !== document.body && pageRef.current?.contains(active)) return;
    pageRef.current?.querySelector<HTMLElement>('.oa-nbar h1')?.focus({ preventScroll: true });
  }, [narrowView]);

  const counts = useMemo(() => countByType(artifacts), [artifacts]);
  const projects = useMemo(() => projectChoices(artifacts, t('time.locale')), [artifacts, t]);
  const sites = useMemo(() => sharingSites(artifacts), [artifacts]);
  
  const tiles = useMemo(() => inTypeOrder(types.map((type) => type.id)).map((id) => types.find((type) => type.id === id)!), [types]);
  const showTiles = !inFolder && canCreate && tiles.length > 0;
  // With the gallery, the tiles are the built-in types only: the templates (installed ones and the person's own types,
  // the ones used last first, then the official marketplace's not installed yet) are the Templates shelf under them.
  // While the shelf shows, its Browse all templates → stands for the Browse templates… tile.
  useStatisticsOpened(settingsRoutes);
  const official = useOfficialTemplates(settingsRoutes, hasGallery && showTiles && !inView, t('time.locale'));
  const shelf = useMemo(
    () => (hasGallery && showTiles && !inView ? templateShelf(tiles, artifacts, official.cards, t('time.locale')) : null),
    [hasGallery, showTiles, inView, tiles, artifacts, official.cards, t],
  );
  const shelfShown = shelf !== null && shelf.installed.length + shelf.official.length > 0;
  const rowTiles = useMemo(() => (hasGallery ? tiles.filter((tile) => isBuiltin(tile)) : tiles), [hasGallery, tiles]);
  // A type shows in the filter when it is installed or something listed is of it.
  const filterTypes = useMemo(
    () =>
      inTypeOrder([...types.map((type) => type.id), ...counts.keys()]).map((id) => ({
        id,
        title: types.find((type) => type.id === id)?.title || artifacts.find((a) => a.type === id)?.typeTitle || id,
      })),
    [types, counts, artifacts],
  );

  const closePeek = useMemo(
    () => () => {
      clearTimeout(peekTimer.current);
      overPeek.current = false;
      setPeek(null);
    },
    [],
  );
  useEffect(() => () => clearTimeout(peekTimer.current), []);
  // The library's popups belong to it: the settings view starts without them.
  useEffect(() => {
    if (!inView) return;
    setPopup(null);
    closePeek();
  }, [inView, closePeek]);
  /** Show a tile's card: after a rest, or at once when a card is up already (moving along the row) or for the keyboard. */
  const showPeek = (id: string, anchor: HTMLElement, at_once = false) => {
    clearTimeout(peekTimer.current);
    peekTimer.current = setTimeout(() => setPeek({ id, anchor }), at_once || peek !== null ? 0 : PEEK_SHOW_MS);
  };
  const hidePeek = () => {
    clearTimeout(peekTimer.current);
    peekTimer.current = setTimeout(() => setPeek(null), PEEK_HIDE_MS);
  };
  /** What a tile, and its card's button, do: start a session that makes one of its type. */
  const tileAct = (id: string) => {
    closePeek();
    begin(id);
  };

  const shown = useMemo(
    () => visibleArtifacts(artifacts, { filters, query, now, locale: t('time.locale'), sessionTitle }),
    [artifacts, filters, query, now, t, sessionTitle],
  );

  const locale = t('time.locale');
  // With the host's folders: what this view lists (folders.ts), and the time each folder sorts by.
  const view = useMemo(
    () => (hasFolders ? listing(artifacts, folders, { filters, query, now, locale, sessionTitle, folder: folderAt }) : null),
    [hasFolders, artifacts, folders, filters, query, now, locale, sessionTitle, folderAt],
  );
  const times = useMemo(() => (hasFolders ? folderTimes(folders, artifacts, filters.sort, index) : new Map<string, string>()), [hasFolders, folders, artifacts, filters.sort, index]);
  const pill = useRef<HTMLDivElement>(null);
  /** Moves something; a folder whose card is on screen shows where it went, so only a screen reader is told. */
  const moveWith = (what: MoveSubject, to: string | null) => {
    const card = to === null ? null : pageRef.current?.querySelector(`[data-folder-card="${CSS.escape(to)}"]`);
    const box = card?.getBoundingClientRect();
    const quiet = box !== undefined && box.bottom > 0 && box.top < window.innerHeight && box.right > 0 && box.left < window.innerWidth;
    void move(what, to, { quiet });
  };
  const drag = useMoveDrag({ folders, artifacts, limits, pill, onMove: moveWith });
  const closePopup = useMemo(() => () => setPopup(null), []);
  const actionsFor = popup?.kind === 'actions' ? artifacts.find((a) => a.id === popup.id) : undefined;
  const dialogFor = dialog ? artifacts.find((a) => a.id === dialog.id) : undefined;
  const folderFor = popup?.kind === 'folder' ? index.byId.get(popup.id) : undefined;
  const dialogFolder = folderDialog && folderDialog.kind !== 'new' && folderDialog.kind !== 'move' ? index.byId.get(folderDialog.id) : undefined;
  /** What an artifact's menu offers about the folder it is in ({@link folderItemActs}). */
  const inFolderActs = (artifact: PageArtifact) => {
    const found = folderItemActs(artifact, index.byId, localFolders);
    if (!found) return undefined;
    const { folder, home, shares: acts } = found;
    const many = acts.length > 1;
    return {
      home,
      onHome: () => {
        setPopup(null);
        void setFolderHome(folder, folder.home === artifact.id ? null : artifact);
      },
      shares: acts.map((act) => {
        const owner = index.byId.get(act.folder)!;
        const site = siteLabel(t, act.site);
        return {
          key: `${act.folder} ${act.site}`,
          excluded: act.excluded,
          label: act.excluded ? (many ? t('fs.includeOn', { site }) : t('fs.includeItem')) : many ? t('fs.excludeOn', { site }) : t('fs.exclude'),
          run: () => {
            setPopup(null);
            void setExcluded(owner, act.site, artifact, !act.excluded);
          },
        };
      }),
    };
  };
  /** On a folder's page: an artifact's mark ({@link folderItemMark}). */
  const markOf = (artifact: PageArtifact): ItemProps['mark'] => (inFolder ? folderItemMark(artifact, current, index.byId, localFolders) : null);
  const peekTile = peek === null ? undefined : tiles.find((tile) => tile.id === peek.id);

  const itemProps = (artifact: PageArtifact): ItemProps => ({
    artifact,
    opening,
    conversation: sessionTitle(artifact.sessionId),
    now,
    t,
    onOpen: (a) => void open(a),
    onPin: (a) => void pin(a, !a.pinned),
    menuOpen: popup?.kind === 'actions' && popup.id === artifact.id,
    onMenu: (a, anchor) => setPopup((p) => (p?.kind === 'actions' && p.id === a.id ? null : { kind: 'actions', anchor, id: a.id })),
    ...(hasFolders ? { drag } : {}),
    mark: markOf(artifact),
  });

  const onFolderMenu = (folder: PageFolder, anchor: HTMLElement) =>
    setPopup((p) => (p?.kind === 'folder' && p.id === folder.id && p.anchor === anchor ? null : { kind: 'folder', anchor, id: folder.id }));
  /** A folder's card or row; `listed`: where (says whose it is, when someone else's); `place`: the folder it is in, said in a search. */
  const folderItem = (folder: PageFolder, at: string, listed: ListedIn, place?: string) => {
    const status = folderStatus(folder, listed, t);
    const props = {
      key: `folder:${folder.id}`,
      folder,
      at,
      ...(place ? { place } : {}),
      ...(status ? { status } : {}),
      access: folderAccess(folder, known),
      now,
      t,
      menuOpen: popup?.kind === 'folder' && popup.id === folder.id,
      onOpen: (f: PageFolder) => openFolder(f.id),
      onMenu: onFolderMenu,
      drag,
    };
    return layout === 'grid' ? <FolderCard {...props} cells={folderCells(folder.id, folders, artifacts, locale)} /> : <FolderRow {...props} />;
  };
  const artifactItem = (artifact: PageArtifact, place?: string) =>
    layout === 'grid' ? <Card key={artifact.id} {...itemProps(artifact)} {...(place ? { place } : {})} /> : <Row key={artifact.id} {...itemProps(artifact)} {...(place ? { place } : {})} />;
  const entryItem = (entry: Entry) => (entry.kind === 'folder' ? folderItem(entry.folder, entry.at, inFolder ? 'folder' : 'home') : artifactItem(entry.artifact));
  const listClass = layout === 'grid' ? 'oa-grid' : 'oa-list';
  const placeOfArtifact = (artifact: PageArtifact) => {
    const at = index.folderOf(artifact);
    return at === null || at === folderAt ? undefined : folderLabel(index.byId.get(at), t);
  };
  const placeOfFolder = (folder: PageFolder) => {
    const at = index.parentOf(folder.id);
    return at === null || at === folderAt ? undefined : folderLabel(index.byId.get(at), t);
  };
  const folderName = folderLabel(current, t);
  /** On a folder's page: the New menu's types (the folder takes artifacts) and New folder (it takes folders). */
  const newArtifacts = canCreate && (!inFolder || here === null || here.addArtifact);
  const newFolders = hasFolders && (!inFolder || here === null || here.addChild);
  /** What an empty folder's page says it takes: New, Move to, both, or nothing (a site's viewer). */
  const emptyBody = ((): 'folder.emptyBody' | 'folder.emptyNew' | 'folder.emptyMove' | null => {
    if (here === null) return 'folder.emptyBody';
    const made = (canCreate && here.addArtifact) || here.addChild;
    return made && here.addArtifact ? 'folder.emptyBody' : made ? 'folder.emptyNew' : here.addArtifact ? 'folder.emptyMove' : null;
  })();

  /** What a view lists with the host's folders: folders and artifacts in one list, or a search's two sections. */
  const folderListing = (shown: Listing): ReactNode => {
    if (shown.kind === 'mixed') {
      if (shown.entries.length > 0) return <ul className={listClass}>{shown.entries.map(entryItem)}</ul>;
      if (inFolder) {
        return (
          <div className="oa-empty" data-testid="folder-empty">
            <FolderMark size={28} />
            <h2>{t('folder.empty', { name: folderName })}</h2>
            {emptyBody !== null && <p>{t(emptyBody)}</p>}
          </div>
        );
      }
      return (
        <div className="oa-empty">
          <ArtifactsIcon size={28} />
          <h2>{t('empty.title')}</h2>
          <p>{t('empty.body')}</p>
        </div>
      );
    }
    if (shown.folders.length === 0 && shown.artifacts.length === 0) {
      return (
        <div className="oa-empty">
          <p>{inFolder && query.trim() ? t('folder.noMatches', { name: folderName, search: query.trim() }) : t('empty.noMatches')}</p>
          {isFiltered(filters) && (
            <button type="button" className="oa-retry" onClick={() => setFilters({ ...NO_FILTERS, sort: filters.sort })}>
              {t('filter.clear')}
            </button>
          )}
          {inFolder && query.trim() && (
            <button
              type="button"
              className="oa-retry"
              onClick={() => {
                const search = query;
                openFolder(null);
                setQuery(search);
              }}
            >
              {t('folder.searchAll')}
            </button>
          )}
        </div>
      );
    }
    if (shown.folders.length === 0) return <ul className={listClass}>{shown.artifacts.map((a) => artifactItem(a, placeOfArtifact(a)))}</ul>;
    return (
      <>
        <section className="oa-found" aria-labelledby="oa-found-folders">
          <h2 className="oa-section-title" id="oa-found-folders">
            {t('folder.folders')}
          </h2>
          <ul className={listClass}>{shown.folders.map((f) => folderItem(f, times.get(f.id) ?? f.updatedAt, 'found', placeOfFolder(f)))}</ul>
        </section>
        {shown.artifacts.length > 0 && (
          <section className="oa-found" aria-labelledby="oa-found-artifacts">
            <h2 className="oa-section-title" id="oa-found-artifacts">
              {t('folder.artifacts')}
            </h2>
            <ul className={listClass}>{shown.artifacts.map((a) => artifactItem(a, placeOfArtifact(a)))}</ul>
          </section>
        )}
      </>
    );
  };

  /** One type tile, in the row or in a group. */
  const tileItem = (tile: TypeTile) => {
    const peeking = peek?.id === tile.id;
    return (
      <li key={tile.id} onPointerEnter={(event) => event.pointerType !== 'touch' && showPeek(tile.id, event.currentTarget.firstElementChild as HTMLElement)} onPointerLeave={hidePeek}>
        <button
          type="button"
          className="oa-tile"
          data-type={tile.id}
          {...(peeking ? { 'data-peek': 'true', 'aria-describedby': PEEK_ABOUT_ID } : {})}
          style={typeStyle(tileLook(tile))}
          onClick={() => tileAct(tile.id)}
          onFocus={(event) => {
            if (event.currentTarget.matches(':focus-visible')) showPeek(tile.id, event.currentTarget, true);
          }}
          onBlur={() => {
            if (!overPeek.current) hidePeek();
          }}
          onKeyDown={(event) => {
            if (event.key === 'Escape' && peek !== null) closePeek();
          }}
        >
          <span className="oa-tile-art">
            <Doodle type={tileLook(tile)} />
            <TileIcon tile={tile} size={42} src={tile.icon && api.typeIconUrl ? api.typeIconUrl(tile.id) : null} />
            {BETA.includes(tile.id) && <span className="oa-tile-beta">{t('tile.beta')}</span>}
          </span>
          <span className="oa-tile-label">{typeLabel(t, tile.id, tileTitle(tile, t('time.locale')))}</span>
        </button>
      </li>
    );
  };

  /** The last tile, with the gallery: Browse templates… (not while the Templates shelf is under the tiles). */
  const browseTile = hasGallery && !shelfShown ? (
    <li key="browse">
      <button type="button" className="oa-tile" data-browse="true" data-testid="tile-browse" title={t('tile.browseHint')} onClick={() => openGallery()}>
        <span className="oa-tile-art">
          <Icon d={ICON.types} size={34} />
        </span>
        <span className="oa-tile-label">{t('tile.browse')}</span>
      </button>
    </li>
  ) : null;

  const toggle = (kind: 'filter' | 'create', anchor: HTMLElement) => setPopup((p) => (p?.kind === kind ? null : { kind, anchor }));

  /** The search box, while a search is on (the heading's, or a narrow page's row under its bar). */
  const searchField = (
    <label className="oa-search">
      <Icon d={ICON.search} size={14} />
      <input
        ref={searchBox}
        type="search"
        value={query}
        placeholder={inFolder ? t('folder.search', { name: folderName }) : t('search')}
        aria-label={inFolder ? t('folder.search', { name: folderName }) : t('search')}
        onChange={(e) => setQuery(e.target.value)}
        onBlur={() => {
          if (!query) setSearching(false);
        }}
        onKeyDown={(e) => {
          // An input method's Escape drops its candidate, not the search.
          if (e.nativeEvent.isComposing || e.keyCode === 229) return;
          if (e.key === 'Escape') {
            setQuery('');
            setSearching(false);
          }
        }}
      />
      {query && (
        <button
          type="button"
          aria-label={t('search.clear')}
          onClick={() => {
            setQuery('');
            searchBox.current?.focus();
          }}
        >
          <Icon d={ICON.clear} size={12} />
        </button>
      )}
    </label>
  );
  const searchTool = searchButton ? (
    <button type="button" className="oa-tool" aria-label={t('search')} title={t('search')} onClick={() => setSearching(true)}>
      <Icon d={ICON.search} size={18} />
    </button>
  ) : null;
  const filterTool = (
    <button type="button" className="oa-tool" aria-label={t('filter.button')} title={t('filter.button')} aria-haspopup="menu" aria-expanded={popup?.kind === 'filter'} data-active={isFiltered(filters)} onClick={(e) => toggle('filter', e.currentTarget)}>
      <Icon d={ICON.filter} size={18} />
    </button>
  );
  const layoutTool = (
    <button
      type="button"
      className="oa-tool"
      aria-label={t(layout === 'grid' ? 'view.list' : 'view.grid')}
      title={t(layout === 'grid' ? 'view.list' : 'view.grid')}
      onClick={() => setLayout(layout === 'grid' ? 'list' : 'grid')}
    >
      <Icon d={layout === 'grid' ? ICON.list : ICON.grid} size={18} />
    </button>
  );
  /** Every local copy, synced at once; there when there is one. */
  const syncTool = localCopies.length > 0 && (
    <button
      type="button"
      className="oa-tool"
      data-testid="sync-all"
      data-busy={syncingCopies}
      aria-disabled={syncingCopies || undefined}
      aria-label={t(syncingCopies ? 'copy.syncing' : 'copy.syncAll')}
      title={t(syncingCopies ? 'copy.syncing' : 'copy.syncAll')}
      onClick={() => {
        if (!syncingCopies) void syncCopies(localCopies);
      }}
    >
      <Icon d={ICON.refresh} size={18} />
    </button>
  );
  const newTool = (newArtifacts || canImport || newFolders) && createButton && (
    <button
      type="button"
      className="oa-tool"
      aria-label={t('create.new')}
      title={t('create.new')}
      aria-haspopup="menu"
      aria-expanded={popup?.kind === 'create'}
      {...(inFolder ? { 'data-label': 'true' } : {})}
      onClick={(e) => toggle('create', e.currentTarget)}
    >
      <Icon d={ICON.plus} size={18} />
      {inFolder && (
        <>
          <span className="oa-tool-text">{t('create.new')}</span>
          <Icon d={ICON.caret} size={14} />
        </>
      )}
    </button>
  );

  /** The wide home (not a folder's page, not a narrow page): the artifacts are under a heading of their own, with their tools. */
  const homeSection = !inFolder && !narrow && !inView;
  /** The library's own tools: search, filter, list or grid. */
  const libraryTools = (
    <>
      {searching || query ? searchField : searchTool}
      {syncTool}
      {filterTool}
      {layoutTool}
    </>
  );
  /** The heading's tools: the host's own, then the library's while the library is on screen (the home's are by its artifacts). */
  const tools = (
    <div className="oa-tools">
      {headingTools}
      {!inView && (
        <>
          {inFolder && current !== undefined && here?.share && (
            <button type="button" className="oa-tool" data-label="true" data-testid="folder-share" aria-haspopup="dialog" onClick={() => shareFolder(current)}>
              <Icon d={ICON.share} size={18} />
              <span className="oa-tool-text">{t('folder.share')}</span>
            </button>
          )}
          {!homeSection && libraryTools}
          {newTool}
        </>
      )}
    </div>
  );
  /** How many artifacts the home's heading counts: all of them, or how many a filter or a search leaves of them; nothing with none. */
  const homeCount =
    artifacts.length === 0
      ? ''
      : isFiltered(filters) || query
        ? t('home.artifactsOf', { shown: String(shown.length), count: String(artifacts.length) })
        : String(artifacts.length);
  /** The wide home's heading over its artifacts: Your artifacts, how many, and the library's tools. */
  const homeHead = homeSection ? (
    <div className="oa-home-head" data-testid="home-artifacts">
      <h2 id="oa-home-artifacts-title">{t('home.artifacts')}</h2>
      {homeCount && (
        <span className="oa-home-count" data-testid="home-artifacts-count">
          {homeCount}
        </span>
      )}
      <div className="oa-tools">{libraryTools}</div>
    </div>
  ) : null;

  /** On a narrow page: what the New chips and the templates' rows offer, and the artifacts changed last. */
  const chips = useMemo(() => (narrow && canCreate ? newChips(tiles, artifacts) : []), [narrow, canCreate, tiles, artifacts]);
  const recent = useMemo(() => (narrow ? recentArtifacts(artifacts) : []), [narrow, artifacts]);
  /** The narrow home's New: with a type to start. */
  const newSection = canCreate && tiles.length > 0;
  /** Back from a narrow page's view: to the home from the library, out of Templates and Settings. */
  const narrowBack = () => {
    if (inSettings) return closeSettings();
    if (inGallery) return closeGallery();
    setAllOpen(false);
    setSearching(false);
    setQuery('');
  };
  /** A narrow page's bar: the home's title and tools, else back and what is on screen (the library's tools with it). */
  const narrowBar = narrowHome ? (
    <header className="oa-nbar" data-testid="narrow-bar">
      <div className="oa-title">
        <h1 tabIndex={-1}>{t('title')}</h1>
        <VersionBadge />
      </div>
      <div className="oa-tools">
        {headingTools}
        {searchButton && (
          <button
            type="button"
            className="oa-tool"
            data-testid="narrow-search"
            aria-label={t('search')}
            title={t('search')}
            onClick={() => {
              setAllOpen(true);
              setSearching(true);
            }}
          >
            <Icon d={ICON.search} size={18} />
          </button>
        )}
        {/* Templates, when neither the shelf's rows nor New offer them. */}
        {hasGallery && !shelfShown && !newSection && (
          <button type="button" className="oa-tool" data-testid="narrow-gallery" aria-label={t('tab.gallery')} title={t('tab.gallery')} onClick={() => openGallery()}>
            <Icon d={ICON.types} size={18} />
          </button>
        )}
        {settingsRoutes !== undefined && (
          <button type="button" className="oa-tool" data-testid="narrow-settings" aria-label={t('settings')} title={t('settings')} onClick={() => openSettings()}>
            <Icon d={ICON.gear} size={18} />
          </button>
        )}
      </div>
    </header>
  ) : (
    <header className="oa-nbar" data-testid="narrow-bar" data-back="true">
      {!galleryOnly && (
        <button type="button" className="oa-tool" data-testid="narrow-back" aria-label={t('narrow.back')} title={t('narrow.back')} onClick={narrowBack}>
          <Icon d={BACK_ICON} size={18} />
        </button>
      )}
      <h1 tabIndex={-1} data-testid="narrow-title">
        {inSettings ? t('settings') : inGallery ? t('tab.gallery') : t('narrow.all')}
      </h1>
      {narrowAll && (
        <div className="oa-tools">
          {!(searching || query) && searchTool}
          {syncTool}
          {filterTool}
          {layoutTool}
          {newTool}
        </div>
      )}
    </header>
  );
  /** The narrow home: New, the templates (installed first, then the official ones), and Recent, over the changelog's footer. */
  const narrowHomeBody = (
    <div className="oa-nhome" data-testid="narrow-home">
      <UpdatePanel />
      <StatisticsNotice />
      {newSection && (
        <section className="oa-nsection" data-testid="narrow-new" aria-labelledby="oa-narrow-new-title">
          <h2 id="oa-narrow-new-title" className="oa-nsection-title">
            {t('create.heading')}
          </h2>
          <div className="oa-nchips">
            {chips.map((tile) => (
              <button key={tile.id} type="button" className="oa-nchip" data-testid="narrow-new-chip" data-type={tile.id} style={typeStyle(tile.id)} onClick={() => begin(tile.id)}>
                <span className="oa-nchip-glyph">
                  <TypeIcon type={tile.id} size={14} />
                </span>
                {typeLabel(t, tile.id, tileTitle(tile, locale))}
              </button>
            ))}
            {hasGallery && !shelfShown && (
              <button type="button" className="oa-nchip" data-testid="narrow-browse" onClick={() => openGallery()}>
                <span className="oa-nchip-glyph" data-plain="true">
                  <Icon d={ICON.types} size={14} />
                </span>
                {t('tile.browse')}
              </button>
            )}
            {(newArtifacts || canImport || newFolders) && (
              <button
                type="button"
                className="oa-nchip"
                data-more="true"
                data-testid="narrow-new-more"
                aria-haspopup="menu"
                aria-expanded={popup?.kind === 'create'}
                onClick={(e) => toggle('create', e.currentTarget)}
              >
                {t('narrow.more')}
              </button>
            )}
          </div>
        </section>
      )}
      {shelf && shelfShown && <HomeTemplateRows items={[...shelf.installed, ...shelf.official]} title={official.title} t={t} canCreate={canCreate} />}
      <section className="oa-nsection" data-testid="narrow-recent" aria-labelledby="oa-narrow-recent-title">
        <div className="oa-nsection-head">
          <h2 id="oa-narrow-recent-title" className="oa-nsection-title">
            {t('narrow.recent')}
          </h2>
          <button type="button" className="oa-nlink" data-testid="narrow-all-open" onClick={() => setAllOpen(true)}>
            {t('narrow.allLink')}
          </button>
        </div>
        {status === 'loading' && artifacts.length === 0 ? (
          <ul className="oa-nrecent oa-skeleton" aria-hidden="true">
            {[0, 1, 2].map((i) => (
              <li key={i} className="oa-nrecent-skeleton" />
            ))}
          </ul>
        ) : status === 'error' && artifacts.length === 0 ? (
          <div className="oa-empty" role="alert">
            <p>{t('load.error', { message: error })}</p>
            <button type="button" className="oa-retry" onClick={() => void reload()}>
              {t('load.retry')}
            </button>
          </div>
        ) : recent.length === 0 ? (
          <p className="oa-nrecent-empty">{t('empty.title')}</p>
        ) : (
          <ul className="oa-nrecent">
            {recent.map((artifact) => {
              const busy = opening === artifact.id;
              return (
                <li key={artifact.id}>
                  <button
                    type="button"
                    className="oa-nrow"
                    data-testid="narrow-recent-row"
                    data-artifact={artifact.id}
                    data-type={artifact.type}
                    disabled={opening !== null}
                    aria-busy={busy}
                    style={typeStyle(artifact.type)}
                    onClick={() => void open(artifact)}
                  >
                    <span className="oa-glyph">{busy ? <span className="oa-spinner" /> : <TypeIcon type={artifact.type} size={16} />}</span>
                    <span className="oa-nrow-text">
                      <span className="oa-nrow-name" dir="auto">
                        {artifact.title}
                      </span>
                      <span className="oa-nrow-meta">{busy ? t('card.opening') : [typeLabel(t, artifact.type, artifact.typeTitle), since(artifact.updatedAt || artifact.openedAt, now, t)].filter(Boolean).join(' · ')}</span>
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </section>
      <ChangelogFooter />
    </div>
  );

  return (
    <NarrowProvider value={narrow}>
    <section
      ref={pageRef}
      className="oa-page"
      aria-label={t('title')}
      data-testid="open-artifacts-page"
      data-theme={theme}
      data-platform={platform}
      {...(narrow ? { 'data-narrow': 'true' } : {})}
      {...(drag.active ? { 'data-dragging': 'true' } : {})}
      // A dragged link may land (files are left to the host): its text is readable only once dropped.
      onDragOver={(event) => {
        if (!linkLands || !dragOffersLink([...event.dataTransfer.types]) || isEditableTarget(event.target) || modalOpen()) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = 'copy';
      }}
      onDrop={(event) => {
        if (!linkLands || !dragOffersLink([...event.dataTransfer.types]) || isEditableTarget(event.target) || modalOpen()) return;
        const link = droppedLink((type) => event.dataTransfer.getData(type));
        if (link === null) return;
        event.preventDefault();
        setPopup(null);
        openImport(link);
      }}
    >
      <div className="oa-scroll" ref={scroller}>
        <div className="oa-content">
          {narrow && !inFolder ? (
            <>
              {narrowBar}
              {narrowAll && (searching || query) && <div className="oa-nsearch">{searchField}</div>}
            </>
          ) : inFolder ? (
            current === undefined ? (
              foldersRead && status === 'ready' ? (
                <div className="oa-empty oa-folder-missing" data-testid="folder-missing">
                  <h1 className="oa-sr">{t('folder.missing')}</h1>
                  <p>
                    {t('folder.missing')}{' '}
                    <button type="button" className="oa-link" onClick={() => openFolder(null)}>
                      {t('folder.back')}
                    </button>
                  </p>
                </div>
              ) : null
            ) : (
              <>
                <FolderPath
                  folder={current}
                  path={index.path(current.id)}
                  t={t}
                  drag={drag}
                  menuOpen={popup?.kind === 'folder' && popup.id === current.id && popup.anchor.closest('.oa-path') !== null}
                  onGo={openFolder}
                  onMenu={onFolderMenu}
                />
                <div className="oa-heading oa-folder-heading">
                  <div className="oa-title">
                    <h1 tabIndex={-1} data-testid="folder-title">
                      {folderName}
                    </h1>
                    <AccessBadge access={folderAccess(current, known)} t={t} />
                  </div>
                  {tools}
                </div>
                {current.description && (
                  <p className="oa-fs-description" data-testid="folder-description" dir="auto">
                    {current.description}
                  </p>
                )}
                {localFolders && <FolderStrips folder={current} byId={index.byId} t={t} />}
              </>
            )
          ) : (
          <>
          {!galleryOnly && <div className="oa-heading" data-tabs={settingsRoutes !== undefined}>
            <div className="oa-title">
              <h1>{t('title')}</h1>
              <VersionBadge />
            </div>
            {settingsRoutes === undefined && tools}
          </div>}
          {!galleryOnly && settingsRoutes !== undefined && (
            <div className="oa-tabbar">
              <nav className="oa-tabs" aria-label={t('tab.label')}>
                <button
                  type="button"
                  className="oa-tab"
                  data-testid="tab-artifacts"
                  aria-current={inView ? undefined : 'page'}
                  onClick={() => (inSettings ? closeSettings() : inGallery && closeGallery())}
                >
                  {t('tab.artifacts')}
                </button>
                {hasGallery && (
                  <button type="button" className="oa-tab" data-testid="tab-gallery" aria-current={inGallery ? 'page' : undefined} onClick={() => !inGallery && openGallery()}>
                    {t('tab.gallery')}
                  </button>
                )}
                <button type="button" className="oa-tab" data-testid="tab-settings" aria-current={inSettings ? 'page' : undefined} onClick={() => !inSettings && openSettings()}>
                  {t('settings')}
                </button>
              </nav>
              {tools}
            </div>
          )}
          </>
          )}
          {inSettings ? (
            <SettingsView sections={settingsSections} canCreate={canCreate} gallery={hasGallery} />
          ) : inGallery ? (
            galleryOnly ? (
              <div style={{ paddingTop: 16 }}>
                <GalleryView canCreate={canCreate} />
              </div>
            ) : (
              <GalleryView canCreate={canCreate} />
            )
          ) : inFolder && current === undefined ? null : narrowHome ? (
            narrowHomeBody
          ) : (
            <>
              {!inFolder && !narrow && <UpdatePanel />}
              {!inFolder && !narrow && <StatisticsNotice />}
              {!inFolder && !narrow && canCreate && tiles.length > 0 && (
                <div className="oa-tiles-box">
                  {tileGroups === undefined ? (
                    <>
                      <h2 className="oa-section-title">{t('create.heading')}</h2>
                      <ul className="oa-tiles">
                        {rowTiles.map(tileItem)}
                        {browseTile}
                      </ul>
                    </>
                  ) : (
                    <div className="oa-tile-groups">
                      {groupTiles(rowTiles, tileGroups).map(({ group, tiles: grouped }, at, all) => (
                        <section key={group.id} className="oa-tile-group" data-group={group.id} aria-label={group.title}>
                          <h2 className="oa-section-title">{group.title}</h2>
                          <ul className="oa-tiles">
                            {grouped.map(tileItem)}
                            {at === all.length - 1 && browseTile}
                          </ul>
                        </section>
                      ))}
                    </div>
                  )}
                  {peek !== null && peekTile !== undefined && popup === null && (
                    <TilePeek
                      tile={peekTile}
                      anchor={peek.anchor}
                      t={t}
                      onAct={() => tileAct(peekTile.id)}
                      onEnter={() => {
                        overPeek.current = true;
                        clearTimeout(peekTimer.current);
                      }}
                      onLeave={() => {
                        overPeek.current = false;
                        hidePeek();
                      }}
                      onClose={closePeek}
                    />
                  )}
                </div>
              )}
              {shelf && shelfShown && !narrow && <HomeTemplates installed={shelf.installed} official={shelf.official} title={official.title} t={t} canCreate={canCreate} />}
              {homeHead}
              {status === 'loading' && artifacts.length === 0 ? (
                <ul className="oa-grid oa-skeleton" aria-hidden="true">
                  {[0, 1, 2].map((i) => (
                    <li key={i} className="oa-item">
                      <div className="oa-card">
                        <div className="oa-preview" />
                        <div className="oa-line" />
                      </div>
                    </li>
                  ))}
                </ul>
              ) : status === 'error' && artifacts.length === 0 ? (
                <div className="oa-empty" role="alert">
                  <p>{t('load.error', { message: error })}</p>
                  <button type="button" className="oa-retry" onClick={() => void reload()}>
                    {t('load.retry')}
                  </button>
                </div>
              ) : view !== null ? (
                folderListing(view)
              ) : artifacts.length === 0 ? (
                <div className="oa-empty">
                  <ArtifactsIcon size={28} />
                  <h2>{t('empty.title')}</h2>
                  <p>{t('empty.body')}</p>
                </div>
              ) : shown.length === 0 ? (
                <div className="oa-empty">
                  <p>{t('empty.noMatches')}</p>
                  {isFiltered(filters) && (
                    <button type="button" className="oa-retry" onClick={() => setFilters({ ...NO_FILTERS, sort: filters.sort })}>
                      {t('filter.clear')}
                    </button>
                  )}
                </div>
              ) : layout === 'grid' ? (
                <ul className="oa-grid">
                  {shown.map((artifact) => (
                    <Card key={artifact.id} {...itemProps(artifact)} />
                  ))}
                </ul>
              ) : (
                <ul className="oa-list">
                  {shown.map((artifact) => (
                    <Row key={artifact.id} {...itemProps(artifact)} />
                  ))}
                </ul>
              )}
              {!inFolder && !narrow && <ChangelogFooter />}
            </>
          )}
        </div>
      </div>
      {popup?.kind === 'filter' && (
        <FilterMenu
          anchor={popup.anchor}
          filters={filters}
          setFilters={(next) => setFilters(next)}
          types={filterTypes}
          counts={counts}
          projects={projects}
          sites={sites}
          t={t}
          onClose={closePopup}
          {...(localFolders && newFolders ? { onFolderFromProject: (project: string) => void folderFromProject(project) } : {})}
        />
      )}
      {popup?.kind === 'create' && (
        <CreateMenu
          anchor={popup.anchor}
          tiles={tiles}
          canCreate={newArtifacts}
          session={createSession}
          canImport={canImport}
          {...(newFolders ? { folder: inFolder ? ('in' as const) : ('top' as const) } : {})}
          t={t}
          onClose={closePopup}
          newFolder={() => {
            dialogAnchor.current = popup.anchor;
            setPopup(null);
            openFolderDialog({ kind: 'new', parentId: inFolder ? folderAt : null });
          }}
          create={(type) => {
            setPopup(null);
            if (type === undefined) create();
            else begin(type);
          }}
          importLink={() => {
            importAnchor.current = popup.anchor;
            setPopup(null);
            openImport();
          }}
        />
      )}
      {popup?.kind === 'actions' && actionsFor && (
        <ActionsMenu
          anchor={popup.anchor}
          artifact={actionsFor}
          t={t}
          onClose={closePopup}
          duplicate={typeof api.duplicate === 'function'}
          extra={cardActions}
          template={
            <TemplateMenuItems
              artifact={actionsFor}
              t={t}
              onSave={() => {
                setPopup(null);
                templateDialogs.open('save', actionsFor, popup.anchor);
              }}
              onLift={() => {
                setPopup(null);
                templateDialogs.open('lift', actionsFor, popup.anchor);
              }}
            />
          }
          {...(api.copies && actionsFor.published ? { copy: { done: () => setPopup(null) } } : {})}
          {...(inFolderActs(actionsFor) ? { inFolder: inFolderActs(actionsFor)! } : {})}
          {...(api.designDefault && actionsFor.type === DESIGN_SYSTEM_TYPE
            ? {
                designDefault: {
                  on: !!actionsFor.designDefault?.you,
                  run: () => {
                    setPopup(null);
                    void setDesignDefault(actionsFor, !actionsFor.designDefault?.you);
                  },
                },
              }
            : {})}
          {...(hasFolders
            ? {
                move: {
                  narrow: (pageRef.current?.clientWidth ?? window.innerWidth) < 560,
                  openDialog: () => {
                    dialogAnchor.current = popup.anchor;
                    setPopup(null);
                    openFolderDialog({ kind: 'move', what: { kind: 'artifact', id: actionsFor.id } });
                  },
                  panel: (
                    <MovePanel
                      what={{ kind: 'artifact', id: actionsFor.id }}
                      t={t}
                      onMove={(to) => {
                        setPopup(null);
                        popup.anchor.focus({ preventScroll: true });
                        moveWith({ kind: 'artifact', id: actionsFor.id }, to);
                      }}
                      onNew={(name) => {
                        dialogAnchor.current = popup.anchor;
                        setPopup(null);
                        openFolderDialog({ kind: 'new', parentId: inFolder ? folderAt : null, name, then: { kind: 'artifact', id: actionsFor.id } });
                      }}
                    />
                  ),
                },
              }
            : {})}
          onExtra={(action) => {
            setPopup(null);
            action.run(actionsFor);
          }}
          act={(what) => {
            setPopup(null);
            if (what === 'pin') void pin(actionsFor, !actionsFor.pinned);
            else if (what === 'duplicate') void duplicate(actionsFor);
            else if (what === 'copy') void copyLink(actionsFor);
            else if (what === 'share') void share(actionsFor);
            else {
              // The menu's item goes with the menu: the keyboard returns to the button that opened it.
              dialogAnchor.current = popup.anchor;
              openDialog({ kind: what, id: actionsFor.id });
            }
          }}
        />
      )}
      {dialog?.kind === 'rename' && dialogFor && (
        <RenameDialog
          artifact={dialogFor}
          t={t}
          onClose={closeDialog}
          returnFocus={dialogAnchor.current}
          onSave={(title) => {
            closeDialog();
            void rename(dialogFor, title);
          }}
        />
      )}
      {dialog?.kind === 'delete' && dialogFor && (
        <DeleteDialog
          artifact={dialogFor}
          systemOf={dialogFor.type === DESIGN_SYSTEM_TYPE ? folders.filter((f) => f.designSystem?.id === dialogFor.id && f.designSystem.from === f.id).map((f) => folderLabel(f, t)) : []}
          t={t}
          onClose={closeDialog}
          returnFocus={dialogAnchor.current}
          onDelete={() => {
            closeDialog();
            void remove(dialogFor);
          }}
        />
      )}
      {canImport && importDialog !== null && !moveConfirm?.imported && <ImportDialog t={t} returnFocus={importAnchor.current} />}
      {changelogOpen && (
        <Dialog label={t('changelog.title')} onClose={closeChangelog} wide initialFocus="panel">
          <ChangelogView />
        </Dialog>
      )}
      {popup?.kind === 'folder' && folderFor && (
        <FolderMenu
          anchor={popup.anchor}
          folder={folderFor}
          t={t}
          pinToSidebar={pinToSidebar}
          links={folderLinks}
          share={folderShare}
          local={localFolders}
          onFollow={(follow) => void setFolderFollow(folderFor, follow)}
          designSystems={{ choices: designSystemsFor(folderFor), byId: index.byId, onPick: (system) => void setFolderDesignSystem(folderFor, system) }}
          onClose={closePopup}
          act={(what: FolderAct) => {
            setPopup(null);
            dialogAnchor.current = popup.anchor;
            if (what === 'pin') void pinFolder(folderFor, !folderFor.pinned);
            else if (what === 'copy') void copyFolderLink(folderFor);
            else if (what === 'share') shareFolder(folderFor);
            else if (what === 'rename') openFolderDialog({ kind: 'rename', id: folderFor.id });
            else if (what === 'describe') openFolderDialog({ kind: 'describe', id: folderFor.id });
            else if (what === 'move') openFolderDialog({ kind: 'move', what: { kind: 'folder', id: folderFor.id } });
            else openFolderDialog({ kind: 'delete', id: folderFor.id });
          }}
        />
      )}
      {folderDialog?.kind === 'new' && (
        <FolderNameDialog
          t={t}
          title={t('folder.newFolder')}
          initial={folderDialog.name ?? ''}
          submit={t(folderDialog.then ? 'folder.createMove' : 'folder.create')}
          busyWord={t('folder.creating')}
          returnFocus={dialogAnchor.current}
          onClose={closeFolderDialog}
          onSubmit={(name) => createFolder(name, folderDialog.parentId, folderDialog.then)}
        />
      )}
      {folderDialog?.kind === 'rename' && dialogFolder && (
        <FolderNameDialog
          t={t}
          title={t('folder.renameTitle')}
          initial={dialogFolder.name}
          submit={t('folder.renameSave')}
          busyWord={t('folder.renameSave')}
          returnFocus={dialogAnchor.current}
          onClose={closeFolderDialog}
          onSubmit={(name) => renameFolder(dialogFolder, name)}
        />
      )}
      {folderDialog?.kind === 'delete' && dialogFolder && (
        <FolderDeleteDialog
          folder={dialogFolder}
          full={folderDialog.full === true || folderHolds(dialogFolder.id, folders, artifacts)}
          blocked={localFolders && deleteBlocked(folders, dialogFolder.id)}
          onSharing={() => openFolderDialog({ kind: 'share', id: dialogFolder.id })}
          parent={index.byId.get(index.parentOf(dialogFolder.id) ?? '')}
          t={t}
          returnFocus={dialogAnchor.current}
          onClose={closeFolderDialog}
          onDelete={() => removeFolder(dialogFolder)}
        />
      )}
      {folderDialog?.kind === 'describe' && dialogFolder && (
        <FolderDescribeDialog folder={dialogFolder} t={t} returnFocus={dialogAnchor.current} onClose={closeFolderDialog} onSave={(text) => describeFolder(dialogFolder, text)} />
      )}
      {folderDialog?.kind === 'share' && dialogFolder && <FolderSharingDialog t={t} folder={dialogFolder} onClose={closeFolderDialog} />}
      {folderDialog?.kind === 'move' && (
        <MoveDialog
          folders={folders}
          artifacts={artifacts}
          limits={limits}
          what={folderDialog.what}
          t={t}
          returnFocus={dialogAnchor.current}
          onClose={closeFolderDialog}
          onMove={(to) => {
            closeFolderDialog();
            moveWith(folderDialog.what, to);
          }}
        />
      )}
      {moveConfirm !== null && (
        <MoveConfirmDialog
          kind={moveConfirm.what.kind}
          what={moveConfirm.title}
          preview={moveConfirm.preview}
          stale={moveConfirm.stale}
          busy={moveConfirm.busy}
          t={t}
          returnFocus={dialogAnchor.current}
          onClose={cancelMove}
          onConfirm={(publish) => void confirmMove(publish)}
        />
      )}
      {templateDialogs.element}
      {hasGallery && <TemplateUseDialog canCreate={canCreate} />}
      {starting && (
        <StartDialog
          key={starting.id}
          tile={starting}
          initial={startFill}
          choice={startChoice}
          details={hasGallery && !isBuiltin(starting)}
          onClose={endStart}
          onStart={(request, to) => start(starting.id, request, to)}
        />
      )}
      {hasFolders && <MoveSaid />}
      {hasFolders && <DragPill pill={pill} />}
      <ToastBar />
    </section>
    </NarrowProvider>
  );
}
