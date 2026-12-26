/**
 * What a template was started with last ({@link LastStart}), kept in the browser by its id for "Use again": who it was
 * handed to, and the choices made in its start form. Only choices are kept (a list's value, a tick, the start prompt,
 * the base, the language): never a text, an address, a file or the note, which are that one artifact's own.
 *
 * Pure: no DOM; what is kept goes through the storage it is given. What is read back may be anything, and what the
 * type no longer offers falls away ({@link lastStartForm}).
 */
import { isAutoOption, isAutoPrompt } from '@openartifactsai/protocol';
import type { Translate } from './i18n.ts';
import { isAutoLanguage, PROMPT_LANGUAGES, type PromptLanguage } from './languages.ts';
import { initialStartForm, languageFieldOf, selectStartPrompt, type StartFormState, type StartFormView } from './start-form.ts';
import type { StartTarget } from './start-target.ts';

export interface LastStart {
  /** The target's id, to open on it again: none for a session (it was another piece of work's) and for `here`. */
  target?: string;
  /** The app it was handed to, by name; none when the prompt was copied, or started in the conversation beside the page. */
  app?: string;
  prompt?: string;
  base?: string;
  language?: PromptLanguage;
  /** The values of its `select` and `boolean` inputs, by id. */
  values: Record<string, string | boolean>;
}

const KEY = 'open-artifacts.last-start';
/** How many templates are remembered: the ones started last. */
export const LAST_STARTS = 40;
/** The most of any one text kept or read back. */
const TEXT = 200;

type Kept = Pick<Storage, 'getItem' | 'setItem'> | null | undefined;

const object = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const text = (value: unknown): value is string => typeof value === 'string' && value !== '' && value.length <= TEXT;

function lastStartOf(value: unknown): LastStart | null {
  if (!object(value)) return null;
  const values: LastStart['values'] = {};
  if (object(value.values)) for (const [id, v] of Object.entries(value.values)) if (typeof v === 'boolean' || (typeof v === 'string' && v.length <= TEXT)) values[id] = v;
  return {
    ...(text(value.target) ? { target: value.target } : {}),
    ...(text(value.app) ? { app: value.app } : {}),
    ...(text(value.prompt) ? { prompt: value.prompt } : {}),
    ...(text(value.base) ? { base: value.base } : {}),
    ...(text(value.language) && Object.hasOwn(PROMPT_LANGUAGES, value.language) ? { language: value.language as PromptLanguage } : {}),
    values,
  };
}

/** Everything kept, by template id, the one started last at the end; empty when nothing can be read. */
export function readLastStarts(storage: Kept): ReadonlyMap<string, LastStart> {
  const out = new Map<string, LastStart>();
  try {
    const kept: unknown = JSON.parse(storage?.getItem(KEY) ?? '[]');
    // Pairs, not an object: an id of digits would not keep its place in one.
    if (Array.isArray(kept)) {
      for (const pair of kept) {
        const last = Array.isArray(pair) && text(pair[0]) ? lastStartOf(pair[1]) : null;
        if (last) out.set(pair[0] as string, last);
      }
    }
  } catch {
    // Unavailable, or not what this page wrote: nothing is remembered.
  }
  return out;
}

/** {@link readLastStarts} with `id`'s replaced by `last`, kept in `storage` too. */
export function saveLastStart(storage: Kept, all: ReadonlyMap<string, LastStart>, id: string, last: LastStart): ReadonlyMap<string, LastStart> {
  const next = new Map([...[...all].filter(([other]) => other !== id), [id, last] as const].slice(-LAST_STARTS));
  try {
    storage?.setItem(KEY, JSON.stringify([...next]));
  } catch {
    // No storage: remembered while the page is open.
  }
  return next;
}

/** What to keep of a form being sent to `target` (null: a host that only makes the artifact). */
export function lastStartFrom(view: StartFormView, state: StartFormState, target: StartTarget | null | undefined): LastStart {
  const values: LastStart['values'] = {};
  for (const field of view.fields) {
    const value = state.values[field.id];
    if ((field.type === 'select' && typeof value === 'string') || (field.type === 'boolean' && typeof value === 'boolean')) values[field.id] = value;
  }
  const picked = target && target.kind !== 'session' && target.kind !== 'here' ? target.id : '';
  const app = target && target.kind !== 'copy' && target.kind !== 'here' ? (target.kind === 'session' ? target.app : target.label) : '';
  return {
    ...(picked ? { target: picked } : {}),
    ...(app ? { app } : {}),
    ...(state.prompt ? { prompt: state.prompt } : {}),
    ...(state.base ? { base: state.base } : {}),
    // A type that asks for the language itself has it among its values.
    ...(state.language && !languageFieldOf(view.fields) ? { language: state.language } : {}),
    values,
  };
}

/** The form of `view` with the choices of `last` that it still offers; everything to write in is empty, or its default. */
export function lastStartForm(view: StartFormView, last: LastStart): StartFormState {
  let state = initialStartForm(view);
  if (last.prompt && view.prompts.some((p) => p.id === last.prompt)) state = selectStartPrompt(view, state, last.prompt);
  if (last.base && view.bases.length > 1 && view.bases.includes(last.base)) state = { ...state, base: last.base };
  const values = { ...state.values };
  for (const field of view.fields) {
    if (!Object.hasOwn(last.values, field.id)) continue;
    const value = last.values[field.id]!;
    if (field.type === 'boolean') {
      if (typeof value === 'boolean') values[field.id] = value;
    } else if (field.type === 'select' && typeof value === 'string' && ((field.options ?? []).includes(value) || (value === '' && !field.required))) values[field.id] = value;
  }
  return { ...state, values, language: last.language ?? '' };
}

/**
 * The choices of `last` in the page's words, to know it by: what was picked other than the form's defaults (the start
 * prompt, a list's choice, a tick), else the language it was made in. At most `max`.
 */
export function lastStartWords(view: StartFormView, last: LastStart, max = 2, t?: Translate): string[] {
  const from = initialStartForm(view);
  const state = lastStartForm(view, last);
  const out: string[] = [];
  if (state.prompt !== from.prompt) {
    const picked = view.prompts.find((p) => p.id === state.prompt);
    if (picked && !isAutoPrompt(picked)) out.push(picked.name);
  }
  const own = languageFieldOf(view.fields);
  const named = (id: string): string => {
    const field = view.fields.find((f) => f.id === id)!;
    const value = state.values[id];
    return typeof value === 'string' ? (field.optionNames?.[value] ?? value) : field.label;
  };
  for (const field of view.fields) {
    const value = state.values[field.id];
    if (field === own || value === from.values[field.id]) continue;
    if (field.type === 'select') {
      if (typeof value === 'string' && !isAutoOption(value)) out.push(named(field.id));
    } else if (field.type === 'boolean') {
      if (value === true) out.push(named(field.id));
      else if (value === false) out.push(t ? `${field.label}${t('start.colon')}${t('start.no')}` : `${field.label}: no`);
    }
  }
  if (!out.length) {
    const spoken = own ? state.values[own.id] : '';
    if (own && typeof spoken === 'string' && spoken && !isAutoLanguage(spoken)) out.push(named(own.id));
    else if (!own && state.language) out.push(PROMPT_LANGUAGES[state.language]);
  }
  return out.slice(0, max);
}
