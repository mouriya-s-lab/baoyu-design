/**
 * The languages a template's prompt can ask for: the shared ones (`prompt-languages.ts` of the protocol), and what
 * this browser remembers of what the person picked.
 */

import { languageCode, PROMPT_LANGUAGES, type PromptLanguage } from '@openartifactsai/protocol';

export { isAutoLanguage, languageCode, PROMPT_LANGUAGES, type PromptLanguage } from '@openartifactsai/protocol';

const LANGUAGE_KEY = 'open-artifacts.template-prompt.language';
/** The choice made in a template's own language field, by the template's address: "Translate into" is not a preference for every other one. */
const OWN_LANGUAGE_KEY = 'open-artifacts.template-prompt.own-language';
const OWN_LANGUAGE_MAX = 50;

export function readPromptLanguage(): PromptLanguage {
  try {
    const value = localStorage.getItem(LANGUAGE_KEY);
    if (value && Object.hasOwn(PROMPT_LANGUAGES, value)) return value as PromptLanguage;
  } catch {
    // Storage may be unavailable in an embedded library.
  }
  return '';
}

export function savePromptLanguage(language: PromptLanguage): void {
  try {
    if (language) localStorage.setItem(LANGUAGE_KEY, language);
    else localStorage.removeItem(LANGUAGE_KEY);
  } catch {
    // The selection still works for the open box.
  }
}

function ownLanguages(): Record<string, string> {
  try {
    const kept: unknown = JSON.parse(localStorage.getItem(OWN_LANGUAGE_KEY) ?? '{}');
    if (kept && typeof kept === 'object' && !Array.isArray(kept)) return Object.fromEntries(Object.entries(kept).filter((e): e is [string, string] => typeof e[1] === 'string'));
  } catch {
    // Unavailable, or not what this page wrote: nothing is remembered.
  }
  return {};
}

/**
 * What a template's own language field opens on: the option picked for this template last, else the one that is the
 * language the person picked for prompts. Null: neither is offered, and the field keeps its default.
 */
export function rememberedLanguageOption(url: string, options: readonly string[]): string | null {
  const own = ownLanguages();
  if (Object.hasOwn(own, url) && options.includes(own[url]!)) return own[url]!;
  const language = readPromptLanguage();
  return (language && options.find((option) => languageCode(option) === language)) || null;
}

export function saveLanguageOption(url: string, option: string): void {
  const { [url]: _, ...others } = ownLanguages();
  try {
    localStorage.setItem(OWN_LANGUAGE_KEY, JSON.stringify(Object.fromEntries([...Object.entries(others).slice(1 - OWN_LANGUAGE_MAX), [url, option]])));
  } catch {
    // The selection still works for the open form.
  }
}
