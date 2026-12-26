/**
 * What a page on a site says when the artifact's owner works on a copy on their own computer
 * (`AgentStatus.syncedAt`): when that copy last synced, and that what is sent now goes with the next sync. In the
 * languages the Shell has; English for the others.
 */

import { uiLocale } from './language.ts';

const WORDS = {
  en: { now: 'just now', note: (when: string) => `Synced with the owner\u2019s computer ${when}. What you send is delivered at the next sync.`, sent: 'Sent', short: 'Goes with the next sync' },
  zh: { now: '刚刚', note: (when: string) => `所有者的电脑${when}同步过。你发送的内容会在下次同步时送达。`, sent: '已发送', short: '下次同步时送达' },
  pt: { now: 'agora mesmo', note: (when: string) => `Sincronizado com o computador do proprietário ${when}. O que você enviar será entregue na próxima sincronização.`, sent: 'Enviado', short: 'Vai na próxima sincronização' },
  ko: { now: '방금', note: (when: string) => `소유자의 컴퓨터와 마지막 동기화: ${when}. 보내는 내용은 다음 동기화 때 전달됩니다.`, sent: '보냈습니다', short: '다음 동기화 때 전달' },
} as const;

/** The page's language: the words the editor loaded, else the one its address asks for, else the browser's. */
function pageLanguage(): string {
  try {
    return uiLocale('') || new URLSearchParams(globalThis.location?.search ?? '').get('lang') || globalThis.navigator?.language || 'en';
  } catch {
    return 'en';
  }
}

const wordsOf = (lang: string): (typeof WORDS)[keyof typeof WORDS] => {
  const base = lang.toLowerCase().split('-')[0]!;
  return base in WORDS ? WORDS[base as keyof typeof WORDS] : WORDS.en;
};

/** How long ago, in words ("2 hours ago"). */
function agoText(iso: string, now: number, lang: string): string {
  const words = wordsOf(lang);
  const seconds = Math.max(0, (now - Date.parse(iso)) / 1000);
  if (!(seconds >= 60)) return words.now;
  // The sentence's own language, not the page's, when the sentence is the English one.
  const relative = new Intl.RelativeTimeFormat(words === WORDS.en ? 'en' : lang, { numeric: 'always' });
  if (seconds < 3600) return relative.format(-Math.round(seconds / 60), 'minute');
  if (seconds < 86_400) return relative.format(-Math.round(seconds / 3600), 'hour');
  return relative.format(-Math.round(seconds / 86_400), 'day');
}

/** "Synced with the owner's computer 2 hours ago. What you send is delivered at the next sync." */
export function syncedNote(syncedAt: string, now: number = Date.now(), lang: string = pageLanguage()): string {
  return wordsOf(lang).note(agoText(syncedAt, now, lang));
}

/** The toast after something was sent there. `text`: the Shell's own words for it, which name the owner. */
export function syncedNotice(syncedAt: string | undefined, text?: string, lang: string = pageLanguage()): { title: string; description: string } {
  return { title: wordsOf(lang).sent, description: text ?? syncedNote(syncedAt ?? '', Date.now(), lang) };
}

/** The same in a few words, for a request's row. */
export const syncedShort = (lang: string = pageLanguage()): string => wordsOf(lang).short;
