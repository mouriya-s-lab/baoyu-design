/**
 * A template's start form, the logic apart from its dialog (the library page's `StartDialog.tsx`, or an app's own): which types start from one,
 * what it shows (the type's inputs and start prompts, in the page's language, cut to their limits), what of it is on
 * screen at once and what waits under More options ({@link startFormLayout}), what it starts with, what keeps it from
 * being sent, and the start it sends ({@link StartFormRequest}). The prompt it makes of all this is start-prompt.ts.
 *
 * Shared by the library page and apps that draw the form in their own pages (`harness-kit`, `templates`).
 *
 * Everything shown comes from the type's publisher: plain text, cut to the protocol's limits here again (a host may
 * hand the page a type the daemon did not clean), never HTML. The values sent are the inputs' own (a choice's value,
 * not its translated name); the daemon checks them again and writes the first request to the agent from them.
 */
import type { ManifestGallery, ManifestI18n, ManifestInput, ManifestTemplate } from './manifest.ts';
import { isAutoLanguage, languageCode, type PromptLanguage } from './prompt-languages.ts';
import { START_FILE_LIMITS, startFileNames, startFilePath } from './start-files.ts';
import { i18nFor, inputsOf, isAutoOption, isAutoPrompt, localizedInputs, localizedStartPrompts, startPromptLeavesBase, startPromptsOf, TEMPLATE_LIMITS, type StartValues } from './template.ts';

/** What the form reads of a type, installed or listed by a marketplace. */
export interface StartFormSource {
  id: string;
  title: string;
  description: string;
  /** A template: the built-in types it can be made as, the first the default. */
  base?: string[];
  inputs?: ManifestInput[];
  templates?: ManifestTemplate[];
  gallery?: ManifestGallery;
  summary?: string;
  i18n?: ManifestI18n;
}

/** A file added on the form, as far as the form looks at it: a browser's `File`, or an app's own. */
export interface StartFormFile {
  name: string;
  size: number;
}

/** What a form sends: the start prompt picked, the values, the files and the prompt as it was shown. */
export interface StartFormRequest<F extends StartFormFile = StartFormFile> {
  base?: string;
  prompt?: string;
  values?: StartValues;
  files?: F[];
  request?: string;
}

/** A type with inputs or start prompts starts from its form; any other is made at once, as before. */
export function needsStartForm(tile: Pick<StartFormSource, 'inputs' | 'templates'>): boolean {
  return (tile.inputs?.length ?? 0) > 0 || (tile.templates?.length ?? 0) > 0;
}

/** A field of the form: the input, its words in the page's language, and its choices' names. */
export type StartField = ManifestInput & { optionNames?: Record<string, string> };

/** What the form shows for `tile` in `lang` (`t('time.locale')`). */
export interface StartFormView {
  /** The type's name and what it says it makes, in the page's language when it has them. */
  name: string;
  about: string;
  fields: StartField[];
  /** Its start prompts (their names translated; the prompts are the agent's, in the type's own words). */
  prompts: ManifestTemplate[];
  /** The built-in types it can be made as, the first the default. */
  bases: string[];
}

const clip = (value: unknown, max: number): string => (typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().slice(0, max) : '');

/** {@link StartFormView} of a tile. */
export function startFormView(tile: StartFormSource, lang: string): StartFormView {
  const words = i18nFor(tile.i18n, lang);
  const fields = localizedInputs(inputsOf({ inputs: tile.inputs }), words).map((field) => ({
    ...field,
    label: clip(field.label, TEMPLATE_LIMITS.label) || field.id,
    ...(field.placeholder ? { placeholder: clip(field.placeholder, TEMPLATE_LIMITS.placeholder) } : {}),
    ...(field.help ? { help: clip(field.help, TEMPLATE_LIMITS.help) } : {}),
    ...(field.optionNames ? { optionNames: Object.fromEntries(Object.entries(field.optionNames).map(([value, name]) => [value, clip(name, TEMPLATE_LIMITS.option) || value])) } : {}),
  }));
  const prompts = localizedStartPrompts(startPromptsOf({ templates: tile.templates }), words).map((p) => ({ ...p, name: clip(p.name, TEMPLATE_LIMITS.templateName) || p.id }));
  return {
    name: clip(words.name ?? words.title ?? tile.title, TEMPLATE_LIMITS.title) || tile.id,
    // The gallery's line first, as its card has it: one sentence for what it gives, wherever it is said.
    about: clip(words.gallery?.summary ?? words.summary ?? tile.gallery?.summary ?? tile.summary ?? words.description ?? tile.description, TEMPLATE_LIMITS.summary),
    fields,
    prompts,
    bases: (tile.base ?? []).filter((b) => typeof b === 'string' && b !== ''),
  };
}

/** What the person has filled in so far. */
export interface StartFormState<F extends StartFormFile = StartFormFile> {
  /** The start prompt picked (its id); null when the type has none. */
  prompt: string | null;
  /** The base picked; null when the type has one or none, and while it is left to the agent ({@link baseLeftToAgent}). */
  base: string | null;
  /** Each input's value: text (a choice's value) or a boolean. */
  values: Record<string, string | boolean>;
  /** The files added to a `files` or `source` input, by its id. */
  files: Record<string, F[]>;
  /** The language of the artifact and the reply; `''`: the one the person usually uses. Not used when a field asks for it ({@link languageFieldOf}). */
  language: PromptLanguage;
  /** What else the person wants, in their own words. */
  note: string;
  /** Whether the artifact's metadata includes Open Artifacts template attribution; omitted or `true` is on, `false` turns it off. */
  attribution?: boolean;
}

/**
 * The field that asks for the artifact's language, when one does ("Output language", "Translate into"): a choice whose
 * options are languages, but for one or two like "Match my language". The form then has no language choice of its own
 * beside it. Two such fields (from and into) are no answer to "which language", so none is.
 */
export function languageFieldOf(fields: readonly StartField[]): StartField | null {
  const found = fields.filter((field) => {
    if (field.type !== 'select') return false;
    const options = field.options ?? [];
    const languages = options.filter((option) => languageCode(option) !== null).length;
    return languages >= 2 && options.length - languages <= 2;
  });
  return found.length === 1 ? found[0]! : null;
}

/** Where each part of the form is, from the top. */
export interface StartFormLayout {
  /** On screen at once: what only the person can give (required inputs, and one that takes files when none of those does). */
  main: StartField[];
  /** The type's own language field, in the place of the form's; null: the form asks for the language itself. */
  language: StartField | null;
  /** Under More options: the choices that start well enough as they are. */
  more: StartField[];
  /** Whether the base is asked for at once: only when no start prompt picks it. */
  base: 'main' | 'more' | null;
  /** The type asks for nothing: what to make is the person's own words, which the form then asks for by that name. */
  bare: boolean;
}

/** {@link StartFormLayout} of a form: as little as it takes to start is on screen, and the rest has its defaults. */
export function startFormLayout(view: StartFormView): StartFormLayout {
  const language = languageFieldOf(view.fields);
  const rest = view.fields.filter((field) => field !== language);
  let main = rest.filter((field) => field.required === true);
  if (!main.some(takesFiles)) {
    const material = rest.find(takesFiles);
    main = rest.filter((field) => main.includes(field) || field === material);
  }
  // Nothing it must have, and nothing to add: the first one to write in, so the form opens on something to say.
  if (!main.length) main = rest.filter((field) => field.type !== 'select' && field.type !== 'boolean').slice(0, 1);
  const base = view.bases.length < 2 ? null : view.prompts.some((p) => p.base && view.bases.includes(p.base)) ? 'more' : 'main';
  return { main, language, more: rest.filter((field) => !main.includes(field)), base, bare: !view.fields.length && view.prompts.length < 2 };
}

/** What to give it, in one label ("Source text"): the first thing the form opens on that is written, pasted or added; '' for a form of choices only, or none. */
export function startTakes(view: StartFormView): string {
  return startFormLayout(view).main.find((field) => field.type !== 'select' && field.type !== 'boolean')?.label ?? '';
}

/** Whether the start prompt picked leaves the base to the agent (`startPromptLeavesBase`): the form then opens on no base, and offers that as a choice. */
export function baseLeftToAgent(view: StartFormView, promptId: string | null): boolean {
  return startPromptLeavesBase(view.bases, view.prompts, view.prompts.find((p) => p.id === promptId));
}

/** The base a start prompt opens the form on: its own when the template lists it, none while it leaves it to the agent, else `otherwise`. */
function baseOfPrompt(view: StartFormView, prompt: ManifestTemplate | null | undefined, otherwise: string | null): string | null {
  if (view.bases.length < 2) return null;
  if (prompt?.base && view.bases.includes(prompt.base)) return prompt.base;
  return startPromptLeavesBase(view.bases, view.prompts, prompt) ? null : otherwise;
}

/**
 * The form as it opens: Auto (`null`, or an explicit `auto` prompt) when there are several start prompts (the sole one
 * when there is one), the base it picks (none while left to the agent, else the first), and each input's default (an
 * optional choice starts on Auto, a required one on its first option).
 */
export function initialStartForm<F extends StartFormFile = StartFormFile>(view: StartFormView): StartFormState<F> {
  const language = languageFieldOf(view.fields);
  const values: Record<string, string | boolean> = {};
  for (const field of view.fields) {
    if (field.type === 'boolean') values[field.id] = field.default === true;
    else if (field.type === 'select') {
      const options = field.options ?? [];
      const given = typeof field.default === 'string' && options.includes(field.default) ? field.default : '';
      const auto = !field.required ? (options.find((option) => isAutoOption(option) || (field === language && isAutoLanguage(option))) ?? '') : '';
      values[field.id] = given || (field.required ? (options[0] ?? '') : auto);
    } else values[field.id] = typeof field.default === 'string' ? field.default : '';
  }
  const first = view.prompts.length === 1 ? view.prompts[0]! : (view.prompts.find(isAutoPrompt) ?? null);
  return { prompt: first?.id ?? null, base: baseOfPrompt(view, first, view.bases[0] ?? null), values, files: {}, language: '', note: '' };
}

/** Switches to a start prompt (or `''` for Auto), and `base` with it: to the one it names, or to none when it leaves that to the agent. */
export function selectStartPrompt<F extends StartFormFile>(view: StartFormView, state: StartFormState<F>, promptId: string): StartFormState<F> {
  const picked = promptId ? (view.prompts.find((p) => p.id === promptId) ?? null) : null;
  return { ...state, prompt: picked?.id ?? null, base: baseOfPrompt(view, picked, state.base) };
}

/** Why a field keeps the form from being sent: a key of the page's words. */
export type StartProblem = 'start.needed' | 'start.notUrl' | 'start.tooLong' | 'start.tooManyFiles' | 'start.fileTooLarge';

const takesFiles = (field: Pick<ManifestInput, 'type'>): boolean => field.type === 'files' || field.type === 'source';

/** The files of the whole form, in the order of its fields, as they are sent. */
export function startFormFiles<F extends StartFormFile>(view: StartFormView, state: StartFormState<F>): F[] {
  return view.fields.filter(takesFiles).flatMap((field) => state.files[field.id] ?? []);
}

/** Where the files of each field are kept once the artifact is made (`sources/<name>`), by input id. */
export function startFilePaths(view: StartFormView, state: StartFormState): Record<string, string[]> {
  const kept = startFileNames(startFormFiles(view, state).map((file) => file.name)).map(startFilePath);
  const out: Record<string, string[]> = {};
  let at = 0;
  for (const field of view.fields.filter(takesFiles)) out[field.id] = kept.slice(at, (at += (state.files[field.id] ?? []).length));
  return out;
}

/**
 * What keeps each field from being sent (by input id; none: it may be sent): a required one left empty (a `source`
 * takes text or files, a `boolean` must be ticked), an address that is not http(s), a text past the limit, too many
 * files in all, a file too large.
 */
export function startFormProblems(view: StartFormView, state: StartFormState): Record<string, StartProblem> {
  const out: Record<string, StartProblem> = {};
  let count = 0;
  for (const field of view.fields) {
    const value = state.values[field.id];
    const text = typeof value === 'string' ? value.trim() : '';
    const files = takesFiles(field) ? (state.files[field.id] ?? []) : [];
    count += files.length;
    if (files.some((file) => file.size > START_FILE_LIMITS.bytes)) out[field.id] = 'start.fileTooLarge';
    else if (count > START_FILE_LIMITS.files && files.length) out[field.id] = 'start.tooManyFiles';
    else if (typeof value === 'string' && value.length > TEMPLATE_LIMITS.value) out[field.id] = 'start.tooLong';
    else if (field.type === 'url' && text && !/^https?:\/\/\S+$/i.test(text)) out[field.id] = 'start.notUrl';
    else if (field.required && (field.type === 'boolean' ? value !== true : !text && !files.length)) out[field.id] = 'start.needed';
  }
  return out;
}

/**
 * The start the form sends: its prompt and base, the values (texts trimmed; a `files` input's value the paths its files
 * are kept at, `sources/<name>`; a `source` input's its text, then those paths), and the files. The names are the ones
 * the daemon keeps them under (`startFileNames` over the same list), so the request names what the agent finds.
 * `request`: the prompt the form shows (`startPromptText`), which the daemon passes on word for word.
 */
export function startRequestOf<F extends StartFormFile>(view: StartFormView, state: StartFormState<F>, request?: string): StartFormRequest<F> {
  const files = startFormFiles(view, state);
  const paths = startFilePaths(view, state);
  const values: StartValues = {};
  for (const field of view.fields) {
    const value = state.values[field.id];
    if (field.type === 'boolean') {
      if (typeof value === 'boolean') values[field.id] = value;
      continue;
    }
    const text = typeof value === 'string' ? value.trim() : '';
    const joined = [text, (paths[field.id] ?? []).join(', ')].filter(Boolean).join('\n\n');
    if (joined) values[field.id] = joined;
  }
  return {
    ...(state.base ? { base: state.base } : {}),
    ...(state.prompt ? { prompt: state.prompt } : {}),
    values,
    ...(files.length ? { files } : {}),
    ...(request ? { request } : {}),
  };
}

/**
 * Whether two forms ask the same (a template's form drawn from its marketplace's listing, and the one its installed
 * type draws): the same fields (id, kind, required, choices), start prompts (ids, and the base each picks) and bases,
 * in the same order.
 */
export function sameStartForm(a: StartFormView, b: StartFormView): boolean {
  const field = (f: StartField) => JSON.stringify([f.id, f.type, f.required === true, f.options ?? []]);
  const prompt = (p: ManifestTemplate) => JSON.stringify([p.id, p.base ?? '']);
  const same = (x: readonly string[], y: readonly string[]) => x.length === y.length && x.every((v, i) => v === y[i]);
  return same(a.fields.map(field), b.fields.map(field)) && same(a.prompts.map(prompt), b.prompts.map(prompt)) && same(a.bases, b.bases);
}

/**
 * The form of `to` as it opens with what was filled in on `from`: each value whose input `to` still has and that it
 * takes (a choice it still offers; a tick for a box), the files of an input that still takes files, the start prompt
 * when `to` still offers it (with the base it picks there, {@link selectStartPrompt}), and the base the person picked
 * when `to` still offers it; the language and what else they want; anything else as `to` opens. A base that was only
 * the prompt's own pick follows the prompt as `to` has it.
 */
export function carryStartForm<F extends StartFormFile>(from: StartFormView, state: StartFormState<F>, to: StartFormView): StartFormState<F> {
  let next: StartFormState<F> = { ...initialStartForm<F>(to), language: state.language, note: state.note, ...(state.attribution === false ? { attribution: false } : {}) };
  for (const field of to.fields) {
    const before = from.fields.find((f) => f.id === field.id);
    if (!before) continue;
    const value = state.values[field.id];
    if (field.type === 'boolean') {
      if (before.type === 'boolean' && typeof value === 'boolean') next.values[field.id] = value;
    } else if (typeof value === 'string' && before.type !== 'boolean') {
      if (field.type !== 'select' || (field.options ?? []).includes(value) || (value === '' && !field.required)) next.values[field.id] = value;
    }
    const files = state.files[field.id] ?? [];
    if (files.length && takesFiles(field) && takesFiles(before)) next.files[field.id] = [...files];
  }
  const wasPrompt = from.prompts.find((p) => p.id === state.prompt);
  const isPrompt = to.prompts.find((p) => p.id === state.prompt);
  if (isPrompt) next = selectStartPrompt(to, next, isPrompt.id);
  else if (state.prompt === null && to.prompts.length > 1 && !to.prompts.some(isAutoPrompt)) next = selectStartPrompt(to, next, '');
  // The base the prompt picked on `from` (not the person) gives way to the one it picks on `to`.
  const promptPicked = wasPrompt?.base !== undefined && wasPrompt.base === state.base && isPrompt?.base !== undefined && to.bases.includes(isPrompt.base);
  if (state.base !== null && to.bases.length > 1 && to.bases.includes(state.base) && !promptPicked) next.base = state.base;
  return next;
}

/** A size for a file's line: KB under a megabyte, else MB with one decimal. */
export function fileSizeText(bytes: number): string {
  return bytes < 1024 * 1024 ? `${Math.max(1, Math.round(bytes / 1024))} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}
