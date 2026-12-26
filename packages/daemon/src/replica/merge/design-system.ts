/**
 * A design system: its index, its tokens, and the files the page generates from them.
 *
 * Tokens, type styles, themes and asset groups are joined by name. What is generated (`tokens.css`, `manifest.json`,
 * `api/`, the usage block of the README) is never a conflict: once both sides' sources are joined it is generated again
 * from them, exactly as the page does on its next save.
 */

import { generateSystemFiles, isAuthoredTokenFile, stripUsageBlock } from '@openartifactsai/design-system-core';
import { EARLIEST, HIGHEST, IDS, LATEST, ONE, mapOf, type Shape } from './fields.ts';
import { decode, encode, isObject, own, ownText, parseObject, same, sameBytes, type JsonObject } from './json.ts';
import { SIDES, writeIndented, type Plan, type Side } from './plan.ts';

const PROJECT = 'project/';
const INDEX = `${PROJECT}design-system.json`;
const TOKENS = `${PROJECT}tokens.json`;

const INDEX_SHAPE: Shape = {
  is: 'object',
  map: true,
  fields: {
    v: HIGHEST,
    createdOnFiles: EARLIEST,
    libraries: { is: 'list', key: 'name' },
    sections: mapOf(ONE),
    groups: IDS,
    assetGroups: mapOf({ is: 'object', map: true, fields: { order: IDS, files: mapOf(ONE) } }),
    blobs: mapOf(ONE),
    lastChange: LATEST,
  },
};

const NAMED: Shape = { is: 'list', key: 'name', item: { is: 'object', fields: { value: { is: 'object' } } } };
const FAMILY: Shape = { is: 'object', map: true, fields: { tokens: NAMED, themes: { is: 'list', key: 'id' } } };
const TOKENS_SHAPE: Shape = {
  is: 'object',
  map: true,
  fields: {
    version: HIGHEST,
    type: { is: 'object', map: true, fields: { fonts: { is: 'list', key: 'file' }, families: mapOf(ONE), groups: { is: 'list', key: 'name', item: { is: 'object', fields: { styles: { is: 'list', key: 'name' } } } } } },
  },
  each: FAMILY,
};

/** Files the page writes from the others. */
const isGenerated = (path: string): boolean => path === `${PROJECT}tokens.css` || path === `${PROJECT}manifest.json` || path.startsWith(`${PROJECT}api/`);
const isReadme = (path: string): boolean => path.toLowerCase() === `${PROJECT}readme.md`;
/** What a person or an agent wrote of a README. */
const bodyOf = (bytes: Uint8Array | undefined): string | undefined => {
  const text = decode(bytes);
  return text === undefined ? undefined : stripUsageBlock(text).trimEnd();
};

export function joinDesignSystem(plan: Plan): void {
  const label = SIDES.map((side) => ownText(parseObject(plan.tree(side).get(INDEX)), 'title')).find((title) => title);
  plan.joinDocument(INDEX, { shape: INDEX_SHAPE, write: writeIndented, label });
  joinTokens(plan, label);

  const paths = plan.under(PROJECT);
  const written = paths.filter((path) => isGenerated(path) && ![plan.mine, plan.site].some((tree) => isAuthoredTokenFile(path.slice(PROJECT.length), decode(tree.get(path)))));
  const readmes = paths.filter(isReadme);
  for (const path of readmes) joinReadme(plan, path);
  for (const path of paths) if (!written.includes(path) && !readmes.includes(path)) plan.joinFile(path);
  const from = SIDES.filter((side) => hasSources(plan, side, new Set(written)));
  if (from.length === 1) for (const path of [...written, ...readmes]) plan.take(path, from[0]!);
  else {
    for (const path of written) plan.settleFile(path);
    if (from.length === 0) generate(plan, new Set(written));
    else for (const path of readmes) plan.settleFile(path);
  }
}

/** Whether the joined sources are a side's own: then what it generated from them stands. */
function hasSources(plan: Plan, side: Side, written: ReadonlySet<string>): boolean {
  return plan.paths.every((path) => {
    if (!path.startsWith(PROJECT) || written.has(path)) return true;
    const [joined, own] = [plan.result(path), plan.tree(side).get(path)];
    return sameBytes(joined, own) || (isReadme(path) && joined !== undefined && own !== undefined && bodyOf(joined) === bodyOf(own));
  });
}

/** Joins a README by what was written in it: its generated block is no one's change. */
function joinReadme(plan: Plan, path: string): void {
  const [base, mine, site] = [plan.base, plan.mine, plan.site].map((tree) => bodyOf(tree.get(path)));
  if (mine === site) plan.settleFile(path);
  else if (mine === base) plan.take(path, 'site');
  else if (site === base) plan.take(path, 'mine');
  else plan.joinFile(path);
}

/** Generates the page's files again from the joined sources. */
function generate(plan: Plan, written: ReadonlySet<string>): void {
  if (written.size === 0) return;
  const files = new Map<string, string>();
  // A picture or a font is only looked at by name.
  for (const path of plan.results()) if (path.startsWith(PROJECT)) files.set(path.slice(PROJECT.length), decode(plan.result(path)) ?? '');
  for (const [path, text] of Object.entries(generateSystemFiles({ files }))) plan.put(PROJECT + path, text === null ? undefined : encode(text));
}

// ---- tokens ----------------------------------------------------------------------------------------------------------

const ALIAS = /^\{([^{}]+)\}$/;

function tokensOf(tokens: JsonObject | undefined, family: string): Map<string, JsonObject> {
  const list = own(own(tokens, family), 'tokens');
  return new Map(Array.isArray(list) ? list.flatMap((token): [string, JsonObject][] => (ownText(token, 'name') ? [[ownText(token, 'name')!, token as JsonObject]] : [])) : []);
}

/**
 * A side's tokens with the aliases it wrote to a color that goes, because the other side deleted it, written as that
 * color: the deletion stands, and what was made to look like the color still does.
 */
function withoutLostAliases(tokens: JsonObject, base: JsonObject | undefined, other: JsonObject, otherStands: boolean): JsonObject {
  const [colors, before, there] = [tokensOf(tokens, 'color'), tokensOf(base, 'color'), tokensOf(other, 'color')];
  const lost = new Set([...before.keys()].filter((name) => colors.has(name) && !there.has(name) && (otherStands || same(colors.get(name), before.get(name)))));
  if (lost.size === 0) return tokens;
  const literal = (value: unknown, theme: string | undefined, depth = 0): unknown => {
    if (isObject(value)) return Object.fromEntries(Object.entries(value).map(([id, each]) => [id, literal(each, id, depth)]));
    const target = typeof value === 'string' ? ALIAS.exec(value)?.[1] : undefined;
    if (target === undefined || !lost.has(target) || depth > 16) return value;
    const found = own(colors.get(target), 'value');
    const themed = theme !== undefined && isObject(found) ? (own(found, theme) ?? Object.values(found)[0]) : found;
    return literal(themed, theme, depth + 1);
  };
  const out: JsonObject = { ...tokens };
  for (const family of ['color', 'shadow']) {
    const node = own(tokens, family);
    const list = own(node, 'tokens');
    if (!isObject(node) || !Array.isArray(list)) continue;
    const was = tokensOf(base, family);
    const written = (token: unknown): boolean => own(token, 'value') !== undefined && !(family === 'color' && lost.has(ownText(token, 'name') ?? '')) && !same(token, was.get(ownText(token, 'name') ?? ''));
    out[family] = { ...node, tokens: list.map((token) => (written(token) ? { ...(token as JsonObject), value: literal(own(token, 'value'), undefined) } : token)) };
  }
  return out;
}

function joinTokens(plan: Plan, label: string | undefined): void {
  const versions = plan.contested(TOKENS) ? plan.documents(TOKENS, TOKENS_SHAPE) : undefined;
  if (!versions) return plan.joinFile(TOKENS, () => label);
  const { base, mine, site } = versions;
  const value = plan.joinFields(TOKENS, base, withoutLostAliases(mine, base, site, plan.use(TOKENS) === 'site'), withoutLostAliases(site, base, mine, plan.use(TOKENS) === 'mine'), { shape: TOKENS_SHAPE, label });
  plan.putDocument(TOKENS, value, versions, TOKENS_SHAPE, writeIndented);
}
