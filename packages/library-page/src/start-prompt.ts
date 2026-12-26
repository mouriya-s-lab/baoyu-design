/**
 * The prompt a start form makes: the template by name and address, then a line for each thing filled in, in the order
 * the form has them. The dialog shows it as it is filled in; Copy copies it for an agent, and Start sends it as the
 * new artifact's first request (`StartRequest.request`), so both give an agent the same words. It is in the page's
 * language: the person reads it before it goes anywhere.
 *
 * The list stays a list: a long value (a pasted transcript, a request of several lines) goes whole after it, between
 * tags named by its input (`<source>…</source>`), and its line says where it is. What is pasted then cannot be taken
 * for lines of the prompt, and what is picked reads at a glance, on the form too.
 *
 * It names what is picked, and leaves out what the agent gets with the template: a start prompt by its name and id
 * (`[brief]`), whose own words a create answers (`start_prompts`), and the daemon adds for an artifact made already.
 * A choice shown under a translated name has its value beside it, which is what the template's instructions call it.
 */
import { isAutoOption, isAutoPrompt } from '@openartifactsai/protocol';
import type { Translate } from './i18n.ts';
import { isKey } from './i18n.ts';
import { isAutoLanguage, PROMPT_LANGUAGES } from './languages.ts';
import { baseLeftToAgent, startFilePaths, startFormLayout, startFormProblems, type StartField, type StartFormState, type StartFormView } from './start-form.ts';

/** A built-in type's name in the page's words, else its id. */
export function baseName(t: Translate, id: string): string {
  const key = `type.${id}`;
  return isKey(key) ? t(key) : id;
}

/** A choice as the prompt says it: its name, and its value in brackets when that reads differently. */
function choiceText(field: StartField, value: string): string {
  const name = field.optionNames?.[value] ?? value;
  return name.toLowerCase() === value.toLowerCase() ? name : `${name} (${value})`;
}

/** The tag of what the person asks for in their own words, when it is long. */
const NOTE_TAG = 'request';

/** A value longer than this goes after the list, in its tags. */
const LINE_MAX = 200;

/** Whether a value goes after the list: one of several lines, or longer than a line reads well. An address stays in its line. */
export const isLong = (text: string): boolean => text.includes('\n') || (text.length > LINE_MAX && !/^https?:\/\/\S+$/i.test(text));

/** The prompt of `view` filled in as `state`, for the template at `url`. */
export function startPromptText(t: Translate, view: StartFormView, state: StartFormState, url: string): string {
  const layout = startFormLayout(view);
  const paths = startFilePaths(view, state);
  const note = state.note.trim();
  const lines: string[] = [];
  /** The long values, each in its tags, in the order of their lines. */
  const blocks: string[] = [];
  const tags = new Set<string>();
  const typed = [note, ...Object.values(state.values).filter((value) => typeof value === 'string')].join('\n').toLowerCase();
  /** A tag no other value has, and that nothing typed or pasted opens or closes. */
  const tagFor = (id: string): string => {
    let tag = id;
    for (let n = 2; tags.has(tag) || typed.includes(`<${tag}>`) || typed.includes(`</${tag}>`); n++) tag = `${id}-${n}`;
    tags.add(tag);
    return tag;
  };
  const put = (label: string, value: string) => {
    if (value) lines.push(`- ${label}${t('start.colon')}${value}`);
  };
  /** What the person wrote for `id`, and the files with it: in the line, or after the list when it is long. */
  const say = (label: string, id: string, text: string, files: readonly string[] = []) => {
    let said = text;
    if (isLong(text)) {
      const tag = tagFor(id);
      blocks.push(`<${tag}>\n${text}\n</${tag}>`);
      said = t('start.inTag', { tag });
    }
    put(label, [said, ...files].filter(Boolean).join(', '));
  };
  /** What a field says; nothing when it is empty or left on Auto. A concrete default the person took away is said, or the agent would go by it. */
  const field = (f: StartField) => {
    const value = state.values[f.id];
    if (f.type === 'boolean') return put(f.label, value === true ? t('start.yes') : f.default === true ? t('start.no') : '');
    const text = typeof value === 'string' ? value.trim() : '';
    const files = paths[f.id] ?? [];
    const defaultText = typeof f.default === 'string' ? f.default.trim() : '';
    if (f.type === 'select') {
      if (isAutoOption(text)) return put(f.label, defaultText && !isAutoOption(defaultText) ? t('start.auto') : '');
      return put(f.label, choiceText(f, text));
    }
    if (!text && !files.length) return put(f.label, defaultText ? t('start.none') : '');
    say(f.label, f.id, text, files);
  };

  const prompt = view.prompts.length > 1 ? view.prompts.find((p) => p.id === state.prompt) : undefined;
  if (prompt && !isAutoPrompt(prompt)) put(t('start.prompt'), `${prompt.name} [${prompt.id}]`);
  // The agent that makes the artifact gives the base itself, before it reads what the start prompt picks.
  const named = (base: string): string => `${baseName(t, base)} (base: ${base})`;
  if (state.base) put(t('start.base'), named(state.base));
  else if (baseLeftToAgent(view, state.prompt)) put(t('start.base'), t('start.baseLeft', { bases: view.bases.map(named).join(' / ') }));
  if (layout.bare) say(t('start.what'), NOTE_TAG, note);
  for (const f of layout.main) field(f);
  if (layout.language) {
    const picked = state.values[layout.language.id];
    if (typeof picked === 'string' && (!picked.trim() || isAutoLanguage(picked))) put(layout.language.label, t('start.languageRule'));
    else field(layout.language);
  } else put(t('start.language'), state.language ? t('start.languageAll', { language: PROMPT_LANGUAGES[state.language] }) : t('start.languageRule'));
  for (const f of layout.more) field(f);
  if (view.bases.length > 0 && state.attribution === false) put(t('start.attribution'), t('start.attributionOmit'));
  if (!layout.bare) say(t('start.also'), NOTE_TAG, note);
  const problems = startFormProblems(view, state);
  const missing = view.fields.filter((f) => problems[f.id] === 'start.needed').map((f) => f.label);
  put(t('start.askMe'), (layout.bare && !note ? [t('start.what')] : missing).join(', '));
  const files = Object.values(paths).some((list) => list.length > 0);
  return [[t('start.use', { name: view.name, url }), '', ...lines].join('\n'), ...(files ? [t('start.filesWhere')] : []), ...blocks].join('\n\n');
}

/** What More options is set to, in one line, while it is closed. */
export function startMoreText(t: Translate, view: StartFormView, state: StartFormState): string {
  const layout = startFormLayout(view);
  const said = layout.more.map((field) => {
    const value = state.values[field.id];
    if (field.type === 'boolean') return value === true ? field.label : field.default === true ? `${field.label}${t('start.colon')}${t('start.no')}` : '';
    if (field.type === 'select') {
      const text = typeof value === 'string' ? value.trim() : '';
      return text && !isAutoOption(text) ? `${field.label}${t('start.colon')}${field.optionNames?.[text] ?? text}` : field.label;
    }
    if (typeof value === 'string' && value.trim()) return `${field.label}${t('start.colon')}${field.optionNames?.[value] ?? value.trim()}`;
    return state.files[field.id]?.length ? `${field.label}${t('start.colon')}${state.files[field.id]!.map((file) => file.name).join(', ')}` : field.label;
  });
  const base = state.base ? baseName(t, state.base) : baseLeftToAgent(view, state.prompt) ? t('start.baseAuto') : '';
  const attribution = view.bases.length > 0 && state.attribution === false ? t('start.attributionOff') : '';
  return [layout.base === 'more' && base ? `${t('start.base')}${t('start.colon')}${base}` : '', ...said, attribution].filter(Boolean).join(' · ');
}
