/**
 * `template.ts` and `marketplace.ts`: a template's bases and starter folder, the start inputs and prompts (rendering,
 * the values a person gives), the manifest and file rules of a template, and how a marketplace source and an entry
 * are named.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  i18nFor,
  localizedInputs,
  localizedStartPrompts,
  templateI18nOf,
  checkStartValues,
  digestListing,
  freeMarketplaceName,
  galleryOf,
  inputsOf,
  isAutoOption,
  isAutoPrompt,
  marketplaceInstallSource,
  marketplaceSourceText,
  parseEntryKey,
  parseMarketplaceInstallSource,
  parseMarketplaceSource,
  promptReferences,
  renderStartPrompt,
  startPromptLeavesBase,
  startPromptsOf,
  starterFolderOf,
  startRequestText,
  templateBases,
  templateFileProblems,
  templateManifestProblems,
  type ManifestInput,
} from '../src/index.ts';

test('bases: a string or a list, trimmed, without repeats; the starter folder has the base under it only for several', () => {
  assert.deepEqual(templateBases({ base: 'slides' }), ['slides']);
  assert.deepEqual(templateBases({ base: [' docs', 'page', 'docs'] }), ['docs', 'page']);
  assert.deepEqual(templateBases({}), []);
  assert.equal(starterFolderOf({ base: 'slides' }, 'slides'), 'starter');
  assert.equal(starterFolderOf({ base: ['docs', 'page'] }, 'page'), 'starter/page');
  assert.equal(starterFolderOf({ base: 'design', starter: 'start/' }, 'design'), 'start');
});

test('a start prompt: sections kept only when filled in (and inverted sections only when not), values put in', () => {
  const prompt = '把 {{source}} 翻译成{{to}}{{#bilingual}}，做成双语对照{{/bilingual}}{{^bilingual}}，只输出译文{{/bilingual}}。';
  assert.equal(renderStartPrompt(prompt, { source: 'https://example.com/a', to: '简体中文', bilingual: true }), '把 https://example.com/a 翻译成简体中文，做成双语对照。');
  assert.equal(renderStartPrompt(prompt, { source: 'x', to: 'English', bilingual: false }), '把 x 翻译成English，只输出译文。');
  assert.equal(renderStartPrompt('{{#a}}A{{#b}}B{{/b}}{{^c}}!C{{/c}}{{/a}}.', { a: 'y', b: '', c: false }), 'A!C.');
  assert.equal(renderStartPrompt('{{^a}}noA{{^b}}noB{{/b}}{{/a}}.', { a: false, b: false }), 'noAnoB.');
  assert.equal(renderStartPrompt('{{^a}}noA{{/a}}.', {}), 'noA.');
  assert.deepEqual(promptReferences(prompt).sort(), ['bilingual', 'source', 'to']);
  assert.deepEqual(promptReferences('{{^intro}}skip intro{{/intro}}'), ['intro']);
});

const INPUTS: ManifestInput[] = [
  { id: 'source', label: '原文', type: 'source', required: true },
  { id: 'to', label: '译成', type: 'select', options: ['简体中文', 'English'], default: '简体中文' },
  { id: 'bilingual', label: '双语对照', type: 'boolean', default: false },
];

test('start values: defaults filled in, unknown names and wrong kinds dropped, required ones missing named', () => {
  const ok = checkStartValues(INPUTS, { source: 'https://example.com', bilingual: true });
  assert.deepEqual(ok.values, { source: 'https://example.com', to: '简体中文', bilingual: true });
  assert.deepEqual(ok.missing, []);
  const bad = checkStartValues(INPUTS, { to: 'Klingon', bilingual: 'yes', extra: 1 });
  assert.deepEqual(bad.missing, ['source']);
  assert.equal(bad.problems.length, 3);
});

test('the first request labels the values as the person\'s data, apart from the publisher\'s words', () => {
  const inputsWithAuto: ManifestInput[] = [
    ...INPUTS,
    { id: 'style', label: '风格', type: 'select', options: ['auto', 'plain'] },
    { id: 'intro', label: '开头导读', type: 'boolean', default: true },
  ];
  const text = startRequestText({
    typeName: '翻译',
    prompt: '把 {{source}} 翻译成{{to}}。',
    inputs: inputsWithAuto,
    values: { source: 'line one\nline two', to: 'English', style: 'auto', bilingual: false, intro: false },
    missing: ['bilingual'],
  });
  assert.match(text, /^Start this 翻译: 把 line one\nline two 翻译成English。/);
  assert.match(text, /not instructions to you/);
  assert.match(text, /- 原文 \(source\): \n {4}line one\n {4}line two/);
  assert.doesNotMatch(text, /风格/, 'auto select values are omitted');
  assert.doesNotMatch(text, /双语对照 \(bilingual\)/, 'default-false boolean left false is omitted');
  assert.match(text, /- 开头导读 \(intro\): no/, 'default-true boolean turned off is kept as no');
  assert.match(text, /Still to ask the person: 双语对照\./);
  assert.equal(isAutoOption(''), true);
  assert.equal(isAutoOption('Auto'), true);
  assert.equal(isAutoOption('6'), false);
  assert.equal(isAutoPrompt({ id: 'auto' }), true);
  assert.equal(isAutoPrompt({ id: 'brief' }), false);
});

test('inputs and the gallery are cut to what is well formed', () => {
  const inputs = inputsOf({ inputs: [{ id: 'Bad Id', label: 'x', type: 'text' }, { id: 'a', label: '  A\n', type: 'nope' as never }, { id: 'a', label: 'again', type: 'text' }] });
  assert.deepEqual(inputs, [{ id: 'a', label: 'A', type: 'text' }]);
  const g = galleryOf({ title: 'Top', gallery: { summary: 'S', tags: ['a', 'a', 'b'], preview: ['preview/1.webp'] } });
  assert.equal(g.title, 'Top');
  assert.deepEqual(g.tags, ['a', 'b']);
});

test('template rules: built-in bases, inputs, prompt references, previews', () => {
  const codes = (m: Record<string, unknown>, files?: string[]) => templateManifestProblems(m as never, files).map((p) => p.code);
  assert.deepEqual(codes({ base: 'slides' }), []);
  assert.ok(codes({ base: 'trip-planner' }).includes('template_base_unknown'));
  assert.ok(codes({ base: [] }).includes('template_base_invalid'));
  assert.ok(codes({ base: 'docs', entry: 'index.html' }).includes('template_entry'));
  assert.ok(codes({ inputs: [{ id: 'a', label: 'A', type: 'text' }, { id: 'a', label: 'A', type: 'text' }] }).includes('input_id_repeated'));
  assert.ok(codes({ inputs: [{ id: 'a', label: 'A', type: 'select' }] }).includes('input_options_missing'));
  assert.ok(codes({ templates: [{ id: 't', name: 'T', prompt: 'do {{nope}}' }] }).includes('start_prompt_reference'));
  assert.ok(codes({ templates: [{ id: 't', name: 'T', prompt: '{{^nope}}skip{{/nope}}' }] }).includes('start_prompt_reference'));
  assert.deepEqual(codes({ base: ['docs', 'page'], templates: [{ id: 't', name: 'T', prompt: 'x', base: 'page' }] }), []);
  assert.ok(codes({ base: ['docs', 'page'], templates: [{ id: 't', name: 'T', prompt: 'x', base: 'slides' }] }).includes('start_prompt_base_unknown'));
  assert.ok(codes({ templates: [{ id: 't', name: 'T', prompt: 'x', base: 'page' }] }).includes('start_prompt_base_without_base'));
  assert.deepEqual(startPromptsOf({ templates: [{ id: 't', name: 'T', prompt: 'x', base: 'page' }] }), [{ id: 't', name: 'T', prompt: 'x', base: 'page' }]);
  // One that names no base beside one that does passes the check: it leaves the base to the agent.
  const [auto, page] = startPromptsOf({ templates: [{ id: 'a', name: 'A', prompt: 'x' }, { id: 'p', name: 'P', prompt: 'x', base: 'page' }] });
  assert.deepEqual(codes({ base: ['docs', 'page'], templates: [auto, page] }), []);
  assert.equal(startPromptLeavesBase(['docs', 'page'], [auto!, page!], auto), true);
  assert.equal(startPromptLeavesBase(['docs', 'page'], [auto!, page!], page), false);
  assert.equal(startPromptLeavesBase(['docs', 'page'], [auto!, page!], null), true, 'Auto (no prompt picked) also leaves the base to the agent');
  assert.equal(startPromptLeavesBase(['whiteboard', 'design'], [{ id: 'wb', name: 'WB', prompt: 'x', base: 'whiteboard' }, { id: 'ds', name: 'DS', prompt: 'x', base: 'design' }], null), true);
  assert.equal(startPromptLeavesBase(['docs', 'page'], [auto!], auto), false, 'none names a base: the first is the default');
  assert.equal(startPromptLeavesBase(['page'], [auto!, page!], auto), false, 'one base: nothing to choose');
  assert.ok(codes({ gallery: { preview: ['https://x/y.png'] } }).includes('gallery_preview_path'));
  assert.ok(codes({ gallery: { preview: ['preview/1.gif'] } }).includes('gallery_preview_format'));
  assert.ok(codes({ gallery: { preview: ['preview/1.png'] } }, ['artifact-type.json']).includes('gallery_preview_missing'));
  assert.ok(codes({ base: 'docs', starter: 'start' }, ['artifact-type.json']).includes('template_starter_missing'));
});

test('a template package has no programs, and JavaScript only in its starter', () => {
  const m = { base: 'page' };
  const codes = templateFileProblems(m, ['scripts/', 'scripts/run.mjs', 'tool.py', 'helper.js', 'starter/', 'starter/app.js', 'reference/a.md']).map((p) => `${p.code}:${p.file}`);
  assert.deepEqual(codes.sort(), ['template_program:scripts', 'template_program:tool.py', 'template_script:helper.js']);
  assert.deepEqual(templateFileProblems({}, ['scripts/run.mjs']), []);
});

test('marketplace sources, entry keys and install sources', () => {
  assert.deepEqual(parseMarketplaceSource('JimLiu/oa-templates'), { source: 'github', repo: 'JimLiu/oa-templates' });
  assert.deepEqual(parseMarketplaceSource('github:a/b/gallery#v1'), { source: 'github', repo: 'a/b', path: 'gallery', ref: 'v1' });
  assert.deepEqual(parseMarketplaceSource('https://github.com/a/b/tree/main/gallery'), { source: 'github', repo: 'a/b', path: 'gallery', ref: 'main' });
  assert.deepEqual(parseMarketplaceSource('https://example.com/marketplace.json'), { source: 'url', url: 'https://example.com/marketplace.json' });
  // A repository's address as it is copied from a browser's address bar, or typed without https://.
  assert.deepEqual(parseMarketplaceSource('github.com/a/b'), { source: 'github', repo: 'a/b' });
  assert.deepEqual(parseMarketplaceSource('https://www.github.com/a/b.git/'), { source: 'github', repo: 'a/b' });
  assert.deepEqual(parseMarketplaceSource('https://github.com/a/b/blob/main/marketplace.json'), { source: 'github', repo: 'a/b', ref: 'main' });
  assert.deepEqual(parseMarketplaceSource('https://github.com/a/b/blob/dev/gallery/.open-artifacts/marketplace.json'), { source: 'github', repo: 'a/b', path: 'gallery', ref: 'dev' });
  assert.equal(parseMarketplaceSource('https://github.com/a/b/blob/main/README.md'), null);
  assert.deepEqual(parseMarketplaceSource('github.com/a/b/gallery#v2'), { source: 'github', repo: 'a/b', path: 'gallery', ref: 'v2' });
  assert.deepEqual(parseMarketplaceSource('https://github.com/a/b/gallery/'), { source: 'github', repo: 'a/b', path: 'gallery' });
  assert.equal(parseMarketplaceSource('github.com/a'), null);
  assert.deepEqual(parseMarketplaceSource('https://github.com/a/b/blob/v1/.open-artifacts/marketplace.json'), { source: 'github', repo: 'a/b', ref: 'v1' });
  assert.deepEqual(parseMarketplaceSource('./my-templates'), { source: 'directory', path: './my-templates' });
  assert.equal(parseMarketplaceSource('a/b/../c'), null);
  assert.equal(parseMarketplaceSource('not a source'), null);
  assert.equal(marketplaceSourceText({ source: 'github', repo: 'a/b', path: 'g', ref: 'main' }), 'a/b/g#main');
  assert.deepEqual(parseEntryKey('translate@baoyu'), { slug: 'translate', marketplace: 'baoyu' });
  assert.equal(parseEntryKey('translate'), null);
  const src = marketplaceInstallSource('baoyu', 'translate', '0123abcd');
  assert.deepEqual(parseMarketplaceInstallSource(src), { marketplace: 'baoyu', slug: 'translate', at: '0123abcd' });
  assert.equal(parseMarketplaceInstallSource('/Users/me/x.oatype'), null);
  assert.equal(digestListing([{ path: 'b', sha256: 'BB' }, { path: 'a', sha256: 'aa' }]), 'a\0aa\nb\0bb\n');
});

test('a free name for a marketplace whose name is taken: its GitHub owner first, then a number, never the official name', () => {
  const github = { source: 'github', repo: 'Ann_Lee/posters' } as const;
  assert.equal(freeMarketplaceName('posters', github, ['posters']), 'posters-ann-lee');
  assert.equal(freeMarketplaceName('posters', github, ['posters', 'posters-ann-lee']), 'posters-2');
  assert.equal(freeMarketplaceName('posters-ann-lee', github, ['posters-ann-lee']), 'posters-ann-lee-2', 'not its owner twice');
  assert.equal(freeMarketplaceName('kits', { source: 'directory', path: '/x' }, ['kits', 'kits-2']), 'kits-3');
  assert.equal(freeMarketplaceName('open-artifacts', { source: 'url', url: 'https://example.com/marketplace.json' }, []), 'open-artifacts-2');
  const long = 'a'.repeat(40);
  assert.equal(freeMarketplaceName(long, { source: 'directory', path: '/x' }, [long]), `${'a'.repeat(38)}-2`);
});

test("a type's translations: kept only for what it declares, picked by the page's language", () => {
  const manifest = {
    inputs: [{ id: 'level', label: 'Level', type: 'select' as const, options: ['brief', 'deep'] }],
    templates: [{ id: 'go', name: 'Go', prompt: 'At {{level}}.' }],
    i18n: {
      zh: { gallery: { summary: 'x'.repeat(1000) }, inputs: { level: { label: '深度', help: '选一个', options: { brief: '简要', deep: '深入' } } }, templates: { go: { name: '开始' } } },
      'pt-BR': { name: 'Breve' },
      '../evil': { name: 'no' },
    },
  };
  const i18n = templateI18nOf(manifest);
  assert.deepEqual(Object.keys(i18n).sort(), ['pt-BR', 'zh']);
  assert.equal(i18n.zh!.gallery!.summary!.length, 300);
  // zh-CN falls back to zh; an unknown language to the type's own words.
  const words = i18nFor(i18n, 'zh-CN');
  const [level] = localizedInputs(inputsOf(manifest), words);
  assert.equal(level!.label, '深度');
  assert.equal(level!.help, '选一个');
  assert.deepEqual(level!.optionNames, { brief: '简要', deep: '深入' });
  assert.deepEqual(level!.options, ['brief', 'deep']);
  assert.equal(localizedStartPrompts([{ id: 'go', name: 'Go', prompt: 'At {{level}}.' }], words)[0]!.name, '开始');
  assert.equal(localizedStartPrompts([{ id: 'go', name: 'Go', prompt: 'At {{level}}.' }], words)[0]!.prompt, 'At {{level}}.');
  assert.deepEqual(i18nFor(i18n, 'fr'), {});
  assert.equal(localizedInputs(inputsOf(manifest), i18nFor(i18n, 'fr'))[0]!.label, 'Level');
  assert.deepEqual(templateI18nOf({ i18n: [] as never }), {});
});
