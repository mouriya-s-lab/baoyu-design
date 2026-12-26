/**
 * The languages a template's prompt can ask for: the ones offered by name, and how a template's own list of languages
 * ("Simplified Chinese", "简体中文") is read.
 */

/** The languages offered, each by its own name. The person can name any other one in their request. */
export const PROMPT_LANGUAGES = {
  'zh-CN': '简体中文', 'zh-TW': '繁體中文', en: 'English', ja: '日本語', ko: '한국어',
  es: 'Español', fr: 'Français', de: 'Deutsch', 'pt-BR': 'Português (Brasil)', ru: 'Русский',
} as const;
/** One of {@link PROMPT_LANGUAGES}, or `''`: the one the person usually uses. */
export type PromptLanguage = keyof typeof PROMPT_LANGUAGES | '';

/** What a template may call a language in its options, in lower case: enough to know a list of languages by. */
const NAMES: Record<string, readonly string[]> = {
  'zh-CN': ['simplified chinese', 'chinese (simplified)', 'chinese', 'mandarin', '简体中文', '中文', '中文（简体）', '中文(简体)', '简中', 'zh', 'zh-cn', 'zh-hans'],
  'zh-TW': ['traditional chinese', 'chinese (traditional)', '繁体中文', '繁體中文', '中文（繁体）', '中文（繁體）', '繁中', 'zh-tw', 'zh-hk', 'zh-hant'],
  en: ['english', 'american english', 'british english', '英文', '英语', '英語', 'en', 'en-us', 'en-gb'],
  ja: ['japanese', '日本語', '日语', '日文', '日語', 'ja', 'ja-jp'],
  ko: ['korean', '한국어', '韩语', '韩文', '韓語', '韓文', 'ko', 'ko-kr'],
  es: ['spanish', 'español', 'espanhol', '西班牙语', '西班牙語', 'es', 'es-es', 'es-419'],
  fr: ['french', 'français', '法语', '法文', '法語', 'fr', 'fr-fr'],
  de: ['german', 'deutsch', '德语', '德文', '德語', 'de', 'de-de'],
  'pt-BR': ['portuguese', 'brazilian portuguese', 'portuguese (brazil)', 'português', 'português (brasil)', '葡萄牙语', '葡萄牙語', 'pt', 'pt-br'],
  ru: ['russian', 'русский', '俄语', '俄文', '俄語', 'ru', 'ru-ru'],
  it: ['italian', 'italiano', '意大利语', '義大利語', 'it'],
  ar: ['arabic', 'العربية', '阿拉伯语', '阿拉伯語', 'ar'],
  hi: ['hindi', 'हिन्दी', '印地语', 'hi'],
  id: ['indonesian', 'bahasa indonesia', '印尼语', '印尼語', 'id'],
  vi: ['vietnamese', 'tiếng việt', '越南语', '越南語', 'vi'],
  th: ['thai', 'ไทย', '泰语', '泰語', 'th'],
  tr: ['turkish', 'türkçe', '土耳其语', 'tr'],
  pl: ['polish', 'polski', '波兰语', 'pl'],
  nl: ['dutch', 'nederlands', '荷兰语', 'nl'],
  uk: ['ukrainian', 'українська', '乌克兰语', 'uk'],
};

/** The language an option names (its code), or null for one that names none ("Match my language"). */
export function languageCode(option: string): string | null {
  const name = option.trim().toLowerCase();
  return Object.keys(NAMES).find((code) => NAMES[code]!.includes(name)) ?? null;
}

/** Whether an option leaves the language to the agent ("Match my language", "Auto", "跟随我的语言"). */
export const isAutoLanguage = (option: string): boolean => languageCode(option) === null && /\b(auto|automatic|match|my)\b|自动|自動|跟随|跟隨|我的/i.test(option);
