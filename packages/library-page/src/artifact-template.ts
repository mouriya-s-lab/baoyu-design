/**
 * An artifact and templates, on its card (components/ArtifactTemplate.tsx): the template it was made with, the
 * restriction a page made with someone else's template runs under (and lifting it, the person's own decision), and
 * saving the artifact as a template of the person's own (`types.from` with `asTemplate`).
 *
 * The daemon decides each of these again: this says only what the card offers.
 */
import { BUILTIN_TYPE_IDS, RESERVED_TYPE_IDS, TYPE_ID } from '@openartifactsai/protocol';
import type { PageArtifact } from './library/routes.ts';

/**
 * Save as template is offered for an artifact of a built-in type (any of them can be a template's base) in this
 * computer's own library (a site's artifact has a `role`), whose type is here to make it with.
 */
export function canSaveAsTemplate(artifact: Pick<PageArtifact, 'type' | 'role' | 'openable'>): boolean {
  return artifact.role === undefined && artifact.openable && BUILTIN_TYPE_IDS.includes(artifact.type);
}

/** A template id from the artifact's title: lower case, letters and digits joined by `-`, at most 40; `my-template` when none is left. */
export function templateIdFrom(title: string): string {
  const id = title
    .normalize('NFKD')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
    .replace(/-+$/, '');
  return id && !BUILTIN_TYPE_IDS.includes(id) && !RESERVED_TYPE_IDS.includes(id) ? id : 'my-template';
}

/** Why `id` cannot be a new template's id (a key of the page's words), or null when it can. */
export function templateIdProblem(id: string): 'saveTemplate.idInvalid' | 'saveTemplate.idTaken' | null {
  const value = id.trim();
  if (!TYPE_ID.test(value) || value !== value.toLowerCase()) return 'saveTemplate.idInvalid';
  if (BUILTIN_TYPE_IDS.includes(value) || RESERVED_TYPE_IDS.includes(value)) return 'saveTemplate.idTaken';
  return null;
}

/** The bases a template made from `artifact` may have: its own type first (always one), then the other built-in types. */
export function templateBaseChoices(artifact: Pick<PageArtifact, 'type'>): string[] {
  return [artifact.type, ...BUILTIN_TYPE_IDS.filter((id) => id !== artifact.type)];
}

/** The command that checks a template before it is shared: the next step after it is made. */
export const templateCheckCommand = (id: string): string => `open-artifacts types check ${id} --for-share`;

/**
 * The sites a restricted artifact may reach besides its own files, as the card lists them (their hosts). The editor of a
 * design or a design system also reads Google Fonts (`restrictedEditorCsp`).
 */
export function restrictionSites(restricted: NonNullable<PageArtifact['restricted']>, type: string): string[] {
  const hosts = restricted.network.map((site) => {
    try {
      return new URL(site).host || site;
    } catch {
      return site;
    }
  });
  return type === 'page' ? hosts : ['Google Fonts', ...hosts];
}
