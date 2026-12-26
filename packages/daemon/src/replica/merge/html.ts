/** The little the merge reads of an HTML file: the title a person knows it by, and the marks of a copy. */

const HEADING = /<(h[1-6])\b(?:[^>"']|"[^"]*"|'[^']*')*>([\s\S]*?)<\/\1\s*>/gi;
const TEXT_BLOCK = /<(p|li|td|th|div|span|a|button|figcaption)\b(?:[^>"']|"[^"]*"|'[^']*')*>([^<]*[^<\s][^<]*)</i;
const TAG = /<(?:[^>"']|"[^"]*"|'[^']*')*>/g;
/** What a page does not show, and a slide's speaker notes: blanked, so that places in the text stay as they are. */
const UNSEEN = /<!--[\s\S]*?-->|<(script|style|aside|template|helmet)\b[\s\S]*?<\/\1\s*>/gi;

const ENTITIES: Readonly<Record<string, string>> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

const plain = (html: string): string =>
  html
    .replace(TAG, ' ')
    .replace(/&(?:#(\d+)|#x([\da-f]+)|(\w+));/gi, (whole, decimal?: string, hex?: string, name?: string) => {
      const code = decimal ? Number(decimal) : hex ? Number.parseInt(hex, 16) : undefined;
      if (code !== undefined) return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
      return ENTITIES[name!.toLowerCase()] ?? whole;
    })
    .replace(/\s+/g, ' ')
    .trim();

const seen = (html: string): string => html.replace(UNSEEN, (part) => ' '.repeat(part.length));

/** The first heading with words, else the first words. */
export function titleInHtml(html: string): string | undefined {
  const text = seen(html);
  for (const [, , inner = ''] of text.matchAll(HEADING)) {
    const title = plain(inner);
    if (title) return title;
  }
  return plain(TEXT_BLOCK.exec(text)?.[2] ?? '') || undefined;
}

/** A page's `<title>`. */
export const pageTitle = (html: string): string | undefined => plain(/<title\b[^>]*>([\s\S]*?)<\/title\s*>/i.exec(html)?.[1] ?? '') || undefined;

/** The words that tell a copy from what it is a copy of, in any language: `(2)`. */
export const copyMark = (n: number): string => ` (${n})`;

/** The HTML with a copy's mark after the words of its first heading (else its first words). */
export function markTitle(html: string, n: number): string {
  const text = seen(html);
  const at = (from: number, inner: string): string => {
    const end = from + inner.trimEnd().length;
    return `${html.slice(0, end)}${copyMark(n)}${html.slice(end)}`;
  };
  for (const match of text.matchAll(HEADING)) {
    const inner = match[2]!;
    if (plain(inner)) return at(match.index + match[0].lastIndexOf(inner + '</'), inner);
  }
  const block = TEXT_BLOCK.exec(text);
  return block ? at(block.index + block[0].length - 1 - block[2]!.length, block[2]!) : html;
}

const escapePattern = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** A slide's file as another slide's: its `<section id>`, and what in it names that id. */
export function renameSection(html: string, from: string, to: string): string {
  const id = escapePattern(from);
  const section = /<section\b(?:[^>"']|"[^"]*"|'[^']*')*>/i.exec(html);
  const start = section?.index ?? 0;
  const tag = section?.[0] ?? '';
  const renamed = /\sid\s*=/i.test(tag) ? tag.replace(/(\sid\s*=\s*)(?:"[^"]*"|'[^']*'|[^\s>]+)/i, `$1"${to}"`) : tag.replace(/^<section/i, `<section id="${to}"`);
  const rest = html
    .slice(start + tag.length)
    .replace(new RegExp(`((?:data-)?href\\s*=\\s*)(["'])#${id}\\2`, 'gi'), `$1$2#${to}$2`)
    .replace(/<style\b[\s\S]*?<\/style\s*>/gi, (style) => style.replace(new RegExp(`#${id}(?![\\w-])`, 'g'), `#${to}`));
  return html.slice(0, start) + renamed + rest;
}
