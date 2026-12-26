/**
 * Signing in to a send target's service: an authorization code with PKCE (S256), in the person's own browser. The
 * service sends the browser back to `send.callback`, a navigation from another site: what lets it in is its `state`
 * alone, which works once, for one target, for ten minutes.
 */

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { placeName, productName } from '../person-step.ts';

/** How long a sign-in may take, from its address to its callback. */
const SIGN_IN_MS = 10 * 60_000;

/** A sign-in that waits for its callback. */
export interface PendingSignIn<T> {
  verifier: string;
  redirectUri: string;
  /** What it was started with ({@link SendSignIns.start}). */
  context: T;
}

const digest = (text: string): Buffer => createHash('sha256').update(text).digest();

export class SendSignIns<T> {
  readonly #keepMs: number;
  /** By target: a second try at one makes the first one's address useless. */
  readonly #pending = new Map<string, PendingSignIn<T> & { state: Buffer; until: number }>();

  constructor(keepMs = SIGN_IN_MS) {
    this.#keepMs = keepMs;
  }

  /** Begins one: what goes in the address the browser opens. */
  start(target: string, redirectUri: string, context: T): { state: string; challenge: string } {
    const state = randomBytes(32).toString('base64url');
    const verifier = randomBytes(48).toString('base64url');
    this.#pending.set(target, { state: digest(state), verifier, redirectUri, context, until: Date.now() + this.#keepMs });
    return { state, challenge: createHash('sha256').update(verifier).digest('base64url') };
  }

  /** The sign-in a callback's `state` belongs to, which is used up by asking; null when there is none. */
  take(state: string | null): (PendingSignIn<T> & { target: string }) | null {
    if (!state || state.length > 200) return null;
    const given = digest(state);
    let found: string | null = null;
    // Every one is looked at, and digests of one length are compared: the time says nothing about a state.
    for (const [target, pending] of this.#pending) if (timingSafeEqual(pending.state, given)) found = target;
    if (found === null) return null;
    const { verifier, redirectUri, context, until } = this.#pending.get(found)!;
    this.#pending.delete(found);
    return Date.now() > until ? null : { target: found, verifier, redirectUri, context };
  }

  cancel(target: string): void {
    this.#pending.delete(target);
  }
}

const htmlText = (text: string): string => text.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);

/** What the callback page says. */
export type SignInPage = 'done' | 'stale' | 'refused' | 'failed';

/** The callback page's own policy: its style and nothing else. */
export const SIGN_IN_PAGE_CSP = "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

const WORDS: Record<'en' | 'zh', Record<SignInPage, [title: string, text: string]>> = {
  en: {
    done: ['Signed in', 'Open Artifacts can send to it now. You can close this page.'],
    stale: ['This sign-in is over', 'Its address works once, for ten minutes. Start again from Settings → Send targets.'],
    refused: ['Not signed in', 'You did not allow it. Start again from Settings → Send targets when you want to.'],
    failed: ['Not signed in', 'The service refused it. Settings → Send targets says more; check what you filled in there and try again.'],
  },
  zh: {
    done: ['已登录', '现在可以用 Open Artifacts 发送过去了。这个页面可以关掉。'],
    stale: ['这次登录已经失效', '登录地址只能用一次，十分钟内有效。请在“设置 → 发送目标”里重新开始。'],
    refused: ['没有登录', '你没有同意授权。需要时在“设置 → 发送目标”里重新开始。'],
    failed: ['没有登录', '对方拒绝了这次登录。请在“设置 → 发送目标”里检查填写的内容，再试一次。'],
  },
};

/** A small page with no script and nothing from outside; it repeats nothing the address held. */
export function signInPage(what: SignInPage, language: string | undefined): string {
  const lang = /^zh\b/i.test(language ?? '') ? 'zh' : 'en';
  const [title, words] = WORDS[lang][what];
  // In an app that carries Open Artifacts, its name and its place for this stand for ours.
  const name = htmlText(productName());
  const place = htmlText(placeName('settings', lang === 'zh' ? '“设置 → 发送目标”' : 'Settings → Send targets'));
  const text = words.replace('Open Artifacts', () => name).replace(/“设置 → 发送目标”|Settings → Send targets/, () => place);
  return `<!doctype html>
<html lang="${lang === 'zh' ? 'zh-CN' : 'en'}">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width">
<meta name="referrer" content="no-referrer">
<title>${title} · ${name}</title>
<style>
:root { color-scheme: light dark; font: 16px/1.6 system-ui, sans-serif; }
body { display: grid; min-height: 100vh; margin: 0; place-content: center; text-align: center; padding: 0 24px; }
h1 { font-size: 22px; margin: 0 0 8px; }
p { margin: 0; max-width: 36em; opacity: .75; }
</style>
<main><h1>${title}</h1><p>${text}</p></main>
</html>
`;
}
