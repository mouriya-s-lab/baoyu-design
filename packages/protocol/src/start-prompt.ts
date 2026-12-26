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
import { isAutoLanguage, PROMPT_LANGUAGES } from './prompt-languages.ts';
import { baseLeftToAgent, startFilePaths, startFormLayout, startFormProblems, type StartField, type StartFormState, type StartFormView } from './start-form.ts';
import { isAutoOption, isAutoPrompt } from './template.ts';
import { BUILTIN_TYPE_IDS } from './type-authoring.ts';

/** The words the prompt is made of: `start.*`, and the built-in types' names. */
export type StartPromptKey =
  | 'start.also'
  | 'start.askMe'
  | 'start.attribution'
  | 'start.attributionOmit'
  | 'start.auto'
  | 'start.base'
  | 'start.baseLeft'
  | 'start.colon'
  | 'start.filesWhere'
  | 'start.inTag'
  | 'start.language'
  | 'start.languageAll'
  | 'start.languageRule'
  | 'start.no'
  | 'start.none'
  | 'start.prompt'
  | 'start.use'
  | 'start.what'
  | 'start.yes'
  | 'type.slides'
  | 'type.design'
  | 'type.design-system'
  | 'type.data'
  | 'type.docs'
  | 'type.motion'
  | 'type.whiteboard'
  | 'type.sheets'
  | 'type.page';

/** The page's words for {@link StartPromptKey}. */
export type StartTranslate = (key: StartPromptKey, params?: Record<string, string>) => string;

/** Those words in the languages they are kept in here; the library page has more (its own `locales/`). */
export const START_PROMPT_WORDS: Readonly<Record<'en' | 'zh-CN', Readonly<Record<StartPromptKey, string>>>> = {
  en: {
    'start.also': 'Also',
    'start.askMe': 'Not given yet, ask me first',
    'start.attribution': 'Template attribution',
    'start.attributionOmit': 'Do not include template attribution or repository links in metadata',
    'start.auto': 'Auto',
    'start.base': 'Make it as',
    'start.baseLeft': 'you decide, once you have read the template’s instructions and the material: {bases}',
    'start.colon': ': ',
    'start.filesWhere': 'The files are in the artifact’s sources/ folder, or attached to this message.',
    'start.inTag': 'in <{tag}> below',
    'start.language': 'Language',
    'start.languageAll': '{language}, for the entire artifact and your reply',
    'start.languageRule': 'the one I usually use with you, for the entire artifact and your reply, whatever the language of this prompt or the source; ask me if unsure',
    'start.no': 'no',
    'start.none': 'None',
    'start.prompt': 'What to make',
    'start.use': 'Use the Open Artifacts template “{name}” ({url}).',
    'start.what': 'What to make',
    'start.yes': 'yes',
    'type.slides': 'Slides',
    'type.design': 'Design',
    'type.design-system': 'Design system',
    'type.data': 'Data',
    'type.docs': 'Docs',
    'type.motion': 'Motion',
    'type.whiteboard': 'Whiteboard',
    'type.sheets': 'Sheets',
    'type.page': 'Page (free HTML pages)',
  },
  'zh-CN': {
    'start.also': '其他要求',
    'start.askMe': '还没给，请先问我',
    'start.attribution': '模板归属',
    'start.attributionOmit': '不要在作品元信息中添加模板来源与开源仓库链接',
    'start.auto': '自动',
    'start.base': '做成',
    'start.baseLeft': '读过模板说明和素材后由你决定：{bases}',
    'start.colon': '：',
    'start.filesWhere': '这些文件在作品的 sources/ 文件夹里，或者随这条消息附上。',
    'start.inTag': '见下面的 <{tag}>',
    'start.language': '语言',
    'start.languageAll': '整份作品和回复都用{language}',
    'start.languageRule': '整份作品和回复都用我平时和你交流的语言，不要按这段提示词或素材的语言来；拿不准就问我',
    'start.no': '否',
    'start.none': '不选',
    'start.prompt': '做什么',
    'start.use': '请用 Open Artifacts 模板「{name}」（{url}）。',
    'start.what': '想做什么',
    'start.yes': '是',
    'type.slides': '幻灯片',
    'type.design': '设计',
    'type.design-system': '设计系统',
    'type.data': '数据',
    'type.docs': '文档',
    'type.motion': '动画',
    'type.whiteboard': '白板',
    'type.sheets': '表格',
    'type.page': '网页',
  },
};

/** {@link StartTranslate} for a language (`zh…` Chinese, any other English). */
export function startPromptWords(language?: string | null): StartTranslate {
  const words = START_PROMPT_WORDS[/^zh\b/i.test(language ?? '') ? 'zh-CN' : 'en'];
  return (key, params = {}) => words[key].replace(/\{(\w+)\}/g, (whole, name: string) => (Object.hasOwn(params, name) ? params[name]! : whole));
}

/** A built-in type's name in the page's words, else its id. */
export function baseName(t: StartTranslate, id: string): string {
  return BUILTIN_TYPE_IDS.includes(id) ? t(`type.${id}` as StartPromptKey) : id;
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
export function startPromptText(t: StartTranslate, view: StartFormView, state: StartFormState, url: string): string {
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
