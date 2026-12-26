/**
 * An embedding host: an app that carries Open Artifacts inside its own product, in an Open Artifacts home of its own.
 *
 * The app says once what its product offers ({@link EmbeddingHost}): which types, whose templates, which marketplaces
 * are there from the start, and where in its own pages a person does what our home page does elsewhere. The kit writes
 * it to `<home>/host.json` ({@link EMBEDDING_HOST_FILE}) before it starts the daemon, and everything that runs on that
 * home (the daemon, the command line, the agent tools) goes by it.
 *
 * Rules that hold everywhere:
 * - A field left out changes nothing. Only the home's own folders are always used ({@link EMBEDDING_HOST_DIRS}).
 * - It belongs to a home of the app's own, never to the shared `~/.agents/open-artifacts`.
 * - No setting, command or agent tool changes it. A file that does not read is an error, not "no limits".
 * - What it rules out is marked with the reason, never hidden: artifacts already made stay in the library.
 * - A host's marketplace is never "official": that word, and the public install counts, are the official one's alone.
 *
 * Platform neutral: no Node or DOM APIs.
 */

import type { ManifestTemplate, TypeScope } from './manifest.ts';
import { MARKETPLACE_NAME, OFFICIAL_MARKETPLACE, parseEntryKey, parseMarketplaceSource } from './marketplace.ts';
import { BUILTIN_TYPE_IDS } from './type-authoring.ts';

/** The file in the home that holds an {@link EmbeddingHost}. */
export const EMBEDDING_HOST_FILE = 'host.json';

/** Folders of an embedding host's home that stand in for the person's shared ones. */
export const EMBEDDING_HOST_DIRS = Object.freeze({
  /** Instead of `~/.agents/artifact-types`. */
  userTypes: 'artifact-types',
  /** Instead of `~/OpenArtifacts`. */
  homeWorkspace: 'workspace',
});

/**
 * What of other people's work may be installed and used: `all`; `templates` (no type with a page of its own);
 * `scriptless` (only templates that bring no code of their own); `none`.
 */
export type ThirdPartyLevel = 'all' | 'templates' | 'scriptless' | 'none';
export const THIRD_PARTY_LEVELS: readonly ThirdPartyLevel[] = Object.freeze(['all', 'templates', 'scriptless', 'none'] as const);

/** A marketplace that is there from the start. */
export interface HostMarketplace {
  /** Its short name here; entries are `<slug>@<name>`. `open-artifacts` names the official one, and only that one. */
  name: string;
  /** As `marketplace add` takes it: `owner/repo[/path][#ref]`, an `https://` address or an absolute folder. Left out only for the official one. */
  source?: string;
  /** An agent may install its templates when the work asks for one, without asking the person (default false). */
  agentInstall?: boolean;
}

/** Things a person does on our home page elsewhere, which a host may offer in its own pages. */
export type HostPlace = 'library' | 'templates' | 'marketplaces' | 'settings' | 'sharing';
export const HOST_PLACES: readonly HostPlace[] = Object.freeze(['library', 'templates', 'marketplaces', 'settings', 'sharing'] as const);

/** `<home>/host.json`. */
export interface EmbeddingHost {
  schema: 1;
  /** The harness name the app says in `hello`: the home is this app's, and another app is refused it. */
  harness: string;
  /** What the person calls the app. Default: the harness name. */
  title?: string;
  types?: {
    /** The built-in types offered. Left out: all of them. */
    builtins?: string[];
    /** Default `all`. */
    thirdParty?: ThirdPartyLevel;
    /** Types from folders on this computer (the home's own, a project's, extra ones). Default true. */
    local?: boolean;
  };
  marketplaces?: {
    /** In the order they are shown. Left out: the official one, as anywhere. `[]`: none. */
    default?: HostMarketplace[];
    /** The person may add others, and install a template from a file or an address. Default true. */
    userAdded?: boolean;
    /**
     * Every marketplace here gives only what is in its own folder: an entry kept in another repository or at an address
     * of its own is refused and never fetched, and no answer that redirects to another origin is followed. Default false.
     */
    sameSourceOnly?: boolean;
  };
  /** Entries (`<slug>@<name>`) of the default marketplaces, installed when the daemon starts. */
  preinstall?: string[];
  /** Where in the app a person does each thing, in words that follow "in": `"the Templates page of My App"`. */
  places?: Partial<Record<HostPlace, string>>;
}

const HARNESS_NAME = /^[a-z0-9][a-z0-9._-]{0,40}$/;
const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
/** One line of plain words: these go into what agents and people read. */
const isLine = (value: unknown, max: number): value is string =>
  // eslint-disable-next-line no-control-regex
  typeof value === 'string' && !!value.trim() && value.length <= max && !/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/.test(value);

/**
 * Reads what claims to be an {@link EmbeddingHost}. Every problem is named and any problem means no host: a misspelt
 * limit must stop the start, not be dropped. Unknown keys are problems for the same reason.
 */
export function readEmbeddingHost(raw: unknown): { host: EmbeddingHost; problems: [] } | { host: null; problems: string[] } {
  const problems: string[] = [];
  const keys = (value: Record<string, unknown>, known: readonly string[], at: string): void => {
    for (const key of Object.keys(value)) if (!known.includes(key)) problems.push(`${at}${key} is not a known field.`);
  };
  const flag = (value: unknown, at: string): void => {
    if (value !== undefined && typeof value !== 'boolean') problems.push(`${at} is true or false.`);
  };
  if (!isObject(raw)) return { host: null, problems: ['It is not an object.'] };
  keys(raw, ['schema', 'harness', 'title', 'types', 'marketplaces', 'preinstall', 'places'], '');
  if (raw.schema !== 1) problems.push('schema is 1.');
  if (typeof raw.harness !== 'string' || !HARNESS_NAME.test(raw.harness)) problems.push('harness is the harness name.');
  if (raw.title !== undefined && !isLine(raw.title, 80)) problems.push('title is one line, at most 80 characters.');

  if (raw.types !== undefined) {
    if (!isObject(raw.types)) problems.push('types is an object.');
    else {
      const { builtins, thirdParty, local } = raw.types;
      keys(raw.types, ['builtins', 'thirdParty', 'local'], 'types.');
      if (builtins !== undefined) {
        if (!Array.isArray(builtins)) problems.push('types.builtins is a list of type ids.');
        else for (const id of builtins) if (!BUILTIN_TYPE_IDS.includes(id as string)) problems.push(`types.builtins: ${JSON.stringify(id)} is not a built-in type (${BUILTIN_TYPE_IDS.join(', ')}).`);
      }
      if (thirdParty !== undefined && !THIRD_PARTY_LEVELS.includes(thirdParty as ThirdPartyLevel)) problems.push(`types.thirdParty is one of ${THIRD_PARTY_LEVELS.join(', ')}.`);
      flag(local, 'types.local');
    }
  }

  // The names `preinstall` may use: the official one is there when no list is given.
  let names: string[] = [OFFICIAL_MARKETPLACE.name];
  if (raw.marketplaces !== undefined) {
    if (!isObject(raw.marketplaces)) problems.push('marketplaces is an object.');
    else {
      const { default: list, userAdded, sameSourceOnly } = raw.marketplaces;
      keys(raw.marketplaces, ['default', 'userAdded', 'sameSourceOnly'], 'marketplaces.');
      flag(userAdded, 'marketplaces.userAdded');
      flag(sameSourceOnly, 'marketplaces.sameSourceOnly');
      if (list !== undefined && !Array.isArray(list)) problems.push('marketplaces.default is a list.');
      else if (Array.isArray(list)) {
        names = [];
        list.forEach((item: unknown, i) => {
          const at = `marketplaces.default[${i}]`;
          if (!isObject(item)) return void problems.push(`${at} is an object.`);
          keys(item, ['name', 'source', 'agentInstall'], `${at}.`);
          flag(item.agentInstall, `${at}.agentInstall`);
          if (typeof item.name !== 'string' || !MARKETPLACE_NAME.test(item.name)) return void problems.push(`${at}.name is lower-case letters, digits and "-", at most 40.`);
          if (names.includes(item.name)) problems.push(`${at}.name: ${item.name} is there twice.`);
          names.push(item.name);
          // The official name always means the official marketplace, so a source beside it could only mislead.
          if (item.name === OFFICIAL_MARKETPLACE.name) {
            if (item.source !== undefined) problems.push(`${at}: ${item.name} is the official marketplace's name; leave source out, or use another name.`);
          } else if (!isLine(item.source, 1000) || !readsAsSource(item.source)) problems.push(`${at}.source is owner/repo[/path][#ref], an https:// address or an absolute folder.`);
        });
      }
    }
  }

  if (raw.preinstall !== undefined) {
    if (!Array.isArray(raw.preinstall)) problems.push('preinstall is a list of <template>@<marketplace>.');
    else
      for (const entry of raw.preinstall) {
        const from = typeof entry === 'string' ? (parseEntryKey(entry)?.marketplace ?? null) : null;
        if (!from) problems.push(`preinstall: ${JSON.stringify(entry)} is not <template>@<marketplace>.`);
        else if (!names.includes(from)) problems.push(`preinstall: ${entry} is of a marketplace that is not in marketplaces.default.`);
      }
  }

  if (raw.places !== undefined) {
    if (!isObject(raw.places)) problems.push('places is an object.');
    else {
      keys(raw.places, HOST_PLACES, 'places.');
      for (const place of HOST_PLACES) if (raw.places[place] !== undefined && !isLine(raw.places[place], 120)) problems.push(`places.${place} is one line, at most 120 characters.`);
    }
  }
  return problems.length ? { host: null, problems } : { host: raw as unknown as EmbeddingHost, problems: [] };
}

/** A source a marketplace can have; a folder from its root (or the person's home), as no folder is "here" for a daemon. */
function readsAsSource(text: string): boolean {
  const source = parseMarketplaceSource(text);
  return !!source && (source.source !== 'directory' || /^(?:\/|~(?:[\\/]|$)|[A-Za-z]:[\\/])/.test(source.path));
}

/** What the app is called in a sentence. */
export const hostTitle = (host: Pick<EmbeddingHost, 'harness' | 'title'>): string => host.title?.trim() || host.harness;

/** The marketplaces that are there from the start, with the official one filled in when the host gave no list. */
export function hostMarketplaces(host: EmbeddingHost): HostMarketplace[] {
  return host.marketplaces?.default ?? [{ name: OFFICIAL_MARKETPLACE.name, agentInstall: true }];
}

/** What {@link hostRefusal} needs to know of a type or template. */
export interface AdmissionSubject {
  id: string;
  scope: TypeScope;
  /** A template's bases; empty for a type with a page of its own. */
  base: readonly string[];
  /** It brings code of its own that would run (only asked under `scriptless`; not known counts as yes). */
  scripts?: boolean;
  /** A marketplace's entry whose files are not in the marketplace's own folder. */
  elsewhere?: boolean;
}

/** Why a host does not offer a type: a code for programs, and a sentence for the person or the agent. */
export interface HostRefusal {
  code: 'builtin' | 'local' | 'third-party' | 'custom-type' | 'scripts' | 'base' | 'source';
  reason: string;
}

/** The bases of a template that the host offers, in the template's order. */
export function hostBases(host: EmbeddingHost | null, bases: readonly string[]): string[] {
  const allowed = host?.types?.builtins;
  return allowed ? bases.filter((id) => allowed.includes(id)) : [...bases];
}

/**
 * A template as the host offers it: with the bases it offers, and without the start prompts that make another. All that
 * lists, previews or makes something of a template goes by this, so nobody is given a choice that is refused afterwards.
 * As it is when none of its bases is offered: {@link hostRefusal} then says why.
 */
export function hostTemplate<T extends { base: readonly string[] | null; templates: readonly ManifestTemplate[] }>(host: EmbeddingHost | null, type: T): T {
  const bases = type.base ?? [];
  const offered = hostBases(host, bases);
  if (!offered.length || offered.length === bases.length) return type;
  const left = bases.filter((id) => !offered.includes(id));
  return { ...type, base: offered, templates: type.templates.filter((prompt) => typeof prompt?.base !== 'string' || !left.includes(prompt.base.trim())) };
}

/**
 * The one answer to "does this host offer this type?", for listing, installing, creating, importing and opening alike.
 * Null: it does. An artifact is made on one base, so a template is refused for its bases only when none of them is
 * offered; else the others are left out ({@link hostTemplate}).
 */
export function hostRefusal(host: EmbeddingHost | null, type: AdmissionSubject): HostRefusal | null {
  if (!host) return null;
  const app = hostTitle(host);
  const { builtins, thirdParty = 'all', local = true } = host.types ?? {};
  if (type.scope === 'builtin') {
    return builtins && !builtins.includes(type.id) ? { code: 'builtin', reason: `${app} does not offer ${type.id} artifacts.` } : null;
  }
  if (type.scope === 'installed') {
    if (thirdParty === 'none') return { code: 'third-party', reason: `${app} does not offer templates or types made by others.` };
    if (thirdParty !== 'all' && !type.base.length) return { code: 'custom-type', reason: `${app} offers templates only, and ${type.id} is a type with a page of its own.` };
    if (thirdParty === 'scriptless' && type.scripts !== false) return { code: 'scripts', reason: `${app} offers only templates without code of their own, and ${type.id} brings some.` };
    if (type.elsewhere && host.marketplaces?.sameSourceOnly) return { code: 'source', reason: `${app} takes from a marketplace only what is in its own folder, and ${type.id} is kept somewhere else.` };
  } else if (!local) return { code: 'local', reason: `${app} does not use types from folders on this computer.` };
  if (type.base.length && !hostBases(host, type.base).length) return { code: 'base', reason: `${type.id} makes ${type.base.join(' or ')} artifacts, which ${app} does not offer.` };
  return null;
}

/**
 * Where a person does something, for a sentence that would otherwise name our home page or a terminal. `null` without a
 * host (the caller keeps its own words); `offered: false` when the host did not say where.
 */
export function hostPlace(host: EmbeddingHost | null, place: HostPlace): { offered: boolean; text: string } | null {
  if (!host) return null;
  const where = host.places?.[place]?.trim();
  return where ? { offered: true, text: where } : { offered: false, text: `${hostTitle(host)} does not offer this.` };
}
