/**
 * The gallery's parts that run without a DOM: how it reads the daemon's marketplace answers (a publisher's words stay
 * short text, pictures only the daemon's routes), the cards (in the page's language, falling back to a type's own
 * words), the tabs, the search and the categories, what a card's button does, the new tiles' order, the store's
 * gallery state, the routes the hosts forward, its words and its CSS.
 */
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { LIBRARY_ROUTES, TEMPLATE_LIMITS, type GalleryEntry, type MarketplaceView, type TypePackagePreview, type TypesSite, type TypeView } from '@openartifactsai/protocol';
import type { PageApi } from '../src/api.ts';
import {
  addAnswerOf,
  addFailureOf,
  addPreviewOf,
  askedOf,
  cardAt,
  cardOffer,
  cardStarts,
  cardStartView,
  confirmFacts,
  categoriesOf,
  categoryName,
  entriesAnswerOf,
  entryCard,
  entryTile,
  filesOf,
  filterCards,
  galleryCards,
  galleryEntryOf,
  imageQuery,
  imageRoute,
  lastUsed,
  localCard,
  MARKET_RETRY_MS,
  MARKET_STALE_MS,
  marketStale,
  mayAddMarkets,
  mayMakeTemplates,
  marketplacesOf,
  officialCards,
  plainBlock,
  plainText,
  previewBody,
  recentTemplates,
  removalOf,
  removeAnswerOf,
  rowColumns,
  shortAt,
  sourceChips,
  templateCardView,
  templateFlow,
  templateShelf,
  tileRow,
  tileSummary,
  tileTitle,
  type GalleryCard,
} from '../src/gallery/logic.ts';
import { addStateOf, failureView, initialName, installKeyOf, nameProblemOf, previewView, readAgain, sourceWhere, type AddPreview, type AddRead } from '../src/gallery/add-market.ts';
import { GALLERY_EN, GALLERY_PT_BR, GALLERY_ZH } from '../src/gallery/words.ts';
import { en, ptBR, zh } from '../src/i18n.ts';
import { SETTINGS_ROUTES } from '../src/library/index.ts';
import { RouteError, type TypeTile } from '../src/library/routes.ts';
import { pageView } from '../src/library/shape.ts';
import { carryStartForm, initialStartForm, sameStartForm, selectStartPrompt, startFormView } from '../src/start-form.ts';
import { createPageStore, type PageHost } from '../src/store.ts';
import { PAGE_CSS } from '../src/styles.ts';

const IMG = (slug: string, path: string, name = 'team') => imageRoute({ name, slug, path });

/** An entry as the daemon answers it, with what a test changes. */
const rawEntry = (slug: string, more: Record<string, unknown> = {}, market = 'team') => ({
  key: `${slug}@${market}`,
  marketplace: market,
  slug,
  uid: `uid-${slug}`,
  name: slug,
  version: '1.0.0',
  description: `${slug} description`,
  title: null,
  summary: `${slug} in one line`,
  category: 'writing',
  tags: [],
  needs: [],
  related: [],
  series: null,
  base: ['slides'],
  author: { name: 'Team' },
  license: 'MIT',
  homepage: null,
  inputs: [],
  templates: [],
  capabilities: [],
  network: [],
  preview: [IMG(slug, 'preview/1.webp', market)],
  icon: null,
  standing: 'new',
  local: null,
  ...more,
});
const entry = (slug: string, more: Record<string, unknown> = {}, market = 'team') => galleryEntryOf(rawEntry(slug, more, market))!;
const market = (name: string, official = false) => ({ view: { official }, entries: [] as GalleryEntry[] });
const localType = (id: string, more: Partial<TypeView> = {}) =>
  ({ id, title: id, description: `${id} type`, scope: 'user', version: '0.1.0', capabilities: [], network: [], ...more }) as TypeView;
const site = (remote: string, types: TypesSite['types'], error: string | null = null): TypesSite => ({ remote, host: `https://${remote}.example`, types, error, code: error ? 'unreachable' : null });
const siteType = (id: string, more: Partial<TypesSite['types'][number]> = {}): TypesSite['types'][number] => ({
  id,
  uid: `uid-${id}`,
  name: id,
  version: '2.0.0',
  description: `${id} on the site`,
  visibility: 'org' as never,
  publisher: { id: 'u1', name: 'Ana' },
  mine: false,
  unpublished: false,
  sha256: 'f'.repeat(64),
  bytes: 10,
  capabilities: ['fetch'],
  network: ['https://api.example.com'],
  createdAt: '2026-01-01T00:00:00Z',
  updatedAt: '2026-01-01T00:00:00Z',
  page: `https://cloud.example/t/${id}`,
  standing: 'new',
  local: null,
  ...more,
});

describe('gallery: what the daemon answers, read as text', () => {
  it('cuts a publisher’s words to a length, without control characters or markup taken as markup', () => {
    assert.equal(plainText('  a\u0000b\n\tc  ', 10), 'a b c');
    assert.equal(plainText('x'.repeat(20), 10), `${'x'.repeat(9)}…`);
    assert.equal(plainText(42, 10), '');
    assert.equal(plainText('<b>bold</b>', 40), '<b>bold</b>', 'kept as the characters it is: React writes it as text');
    assert.equal(plainBlock('one\r\ntwo\u0007', 40), 'one\ntwo');
  });

  it('takes only the daemon’s own marketplaces.image routes as pictures', () => {
    const route = IMG('translate', 'preview/1.webp');
    assert.deepEqual(imageQuery(route), { name: 'team', slug: 'translate', path: 'preview/1.webp' });
    for (const bad of ['https://evil.example/x.png', 'marketplaces.image?name=Bad_Name&slug=a&path=b', 'marketplaces.image?name=team&slug=a', 'types.icon?id=x', null, 5])
      assert.equal(imageQuery(bad), null, String(bad));
    const read = entry('translate', { preview: [route, 'https://evil.example/x.png', 'javascript:alert(1)'], icon: 'https://evil.example/i.png' });
    assert.deepEqual(read.preview, [route]);
    assert.equal(read.icon, null);
  });

  it('leaves out a malformed entry or marketplace, and reads the rest', () => {
    assert.equal(galleryEntryOf({ ...rawEntry('a'), key: 'a@other' }), null, 'its key must be its slug and marketplace');
    assert.equal(galleryEntryOf({ ...rawEntry('a'), uid: 3 }), null);
    assert.equal(galleryEntryOf('nope'), null);
    const answer = entriesAnswerOf({
      marketplace: { name: 'team', source: { source: 'directory', path: '/m' }, sourceText: '/m', official: false, at: null, readAt: null, entries: 2, error: 'Could not reach it.', code: 'weird' },
      entries: [rawEntry('a'), { key: 'bad' }, rawEntry('b', { standing: 'odd', name: 'x'.repeat(200) })],
      notes: ['one', 7, 'two'],
    });
    assert.equal(answer.marketplace?.code, 'error', 'an unknown code is a plain error');
    assert.deepEqual(answer.entries.map((e) => e.slug), ['a', 'b']);
    assert.equal(answer.entries[1]!.standing, 'new');
    assert.equal(answer.entries[1]!.name.length, 80);
    assert.deepEqual(answer.notes, ['one', 'two']);
    assert.deepEqual(
      marketplacesOf({ marketplaces: [{ name: 'ok', source: { source: 'github', repo: 'o/r' }, sourceText: 'o/r', official: true }, { name: 'Bad Name', source: { source: 'url', url: 'x' } }, { name: 'nosource' }] }).map((m) => [m.name, m.official]),
      [['ok', true]],
    );
    assert.deepEqual(addAnswerOf({ marketplace: null, entries: 'x', notes: ['n'] }), { marketplace: null, entries: 0, notes: ['n'] });
    assert.deepEqual(removeAnswerOf({ removed: 'team', installed: ['a', 9] }), { removed: 'team', installed: ['a'] });
  });

  it('keeps what an entry asks for at its start, read as the protocol reads a manifest’s, cut to its limits', () => {
    const inputs = [
      { id: 'topic', label: 'x'.repeat(200), type: 'text', required: true, help: 'h'.repeat(500) },
      { id: 'Bad Id', label: 'Not an input id', type: 'text' },
      { id: 'tone', label: 'Tone', type: 'select', options: ['plain', 7, 'warm', ...Array.from({ length: 40 }, (_, i) => `o${i}`)] },
      { id: 'topic', label: 'Twice', type: 'text' },
      { id: 'kind', label: 'Kind', type: 'weird' },
      'not an object',
      ...Array.from({ length: 30 }, (_, i) => ({ id: `more${i}`, label: `More ${i}`, type: 'text' })),
    ];
    const templates = [{ id: 'go', name: 'n'.repeat(200), prompt: 'p'.repeat(5000) }, ...Array.from({ length: 20 }, (_, i) => ({ id: `t${i}`, name: `T${i}`, prompt: `Start ${i}.` }))];
    const read = entry('brief', { inputs, templates });
    assert.deepEqual(read.inputs.slice(0, 3).map((i) => i.id), ['topic', 'tone', 'kind']);
    assert.ok(read.inputs.length <= TEMPLATE_LIMITS.inputs);
    assert.equal(read.inputs[0]!.label.length, TEMPLATE_LIMITS.label);
    assert.equal(read.inputs[0]!.help!.length, TEMPLATE_LIMITS.help);
    assert.equal(read.inputs[0]!.required, true);
    assert.equal(read.inputs[1]!.options!.length, TEMPLATE_LIMITS.options);
    assert.deepEqual(read.inputs[1]!.options!.slice(0, 2), ['plain', 'warm']);
    assert.equal(read.inputs[2]!.type, 'text', 'an unknown kind is text');
    assert.equal(read.templates.length, TEMPLATE_LIMITS.templates);
    assert.equal(read.templates[0]!.prompt.length, TEMPLATE_LIMITS.prompt);
    assert.equal(read.templates[0]!.name.length, TEMPLATE_LIMITS.templateName);
    const some = entry('some', { templates: [{ id: 'empty', name: 'No prompt', prompt: '  ' }, { id: 'ok', name: 'OK', prompt: 'Go.' }, 'nope'] });
    assert.deepEqual(some.templates.map((t) => t.id), ['ok'], 'a start prompt without a prompt is left out');
    for (const bad of [undefined, 'x', { id: 'a' }, null]) {
      const none = entry('plain', { inputs: bad, templates: bad });
      assert.deepEqual([none.inputs, none.templates], [[], []], String(bad));
    }
  });

  it('keeps the words of its form in other languages, only for the inputs and start prompts it has', () => {
    const read = entry('brief', {
      inputs: [{ id: 'tone', label: 'Tone', type: 'select', options: ['plain', 'warm'] }],
      templates: [{ id: 'go', name: 'Go', prompt: 'In a {{tone}} tone.' }],
      i18n: {
        'zh-CN': { name: '简报', inputs: { tone: { label: '语气', options: { plain: '平实', loud: '没有这个' } }, gone: { label: '没有这个输入' } }, templates: { go: { name: '开始' }, gone: { name: 'x' } } },
        fr: { inputs: { tone: { label: 'Ton' } } },
      },
    });
    assert.deepEqual(read.i18n, {
      'zh-CN': { name: '简报', inputs: { tone: { label: '语气', options: { plain: '平实' } } }, templates: { go: { name: '开始' } } },
      fr: { inputs: { tone: { label: 'Ton' } } },
    });
    // The form before the install draws from it, in the page's language.
    const form = startFormView(entryTile(read), 'zh-CN');
    assert.deepEqual([form.name, form.fields[0]!.label, form.fields[0]!.optionNames, form.prompts[0]!.name, form.bases], ['简报', '语气', { plain: '平实' }, '开始', ['slides']]);
    assert.equal(startFormView(entryTile(read), 'en').fields[0]!.label, 'Tone');
  });

  it('what an entry gives is one sentence, on its card and in its form, in each language', () => {
    const read = entry('memo', { summary: 'In the team style.', i18n: { 'zh-CN': { summary: '做成幻灯片。', gallery: { summary: '用团队风格做成幻灯片。' } }, fr: { summary: 'Des diapositives.' } } });
    for (const lang of ['en', 'zh-CN', 'fr']) assert.equal(startFormView(entryTile(read), lang).about, entryCard(read, undefined, lang).summary, lang);
    assert.equal(startFormView(entryTile(read), 'zh-CN').about, '用团队风格做成幻灯片。');
    // Installed, the type's own words say the same.
    const tile = { id: 'memo', title: 'Memo', description: 'Slides.', summary: 'Five slides.', gallery: { summary: 'In the team style.' }, i18n: read.i18n };
    assert.deepEqual(['en', 'zh-CN', 'fr'].map((lang) => startFormView(tile, lang).about), ['In the team style.', '用团队风格做成幻灯片。', 'Des diapositives.']);
  });

  it('keeps how many files an entry has and their size when the daemon says, never a 0 or a guess', () => {
    assert.deepEqual(entry('a', { files: { count: 12, bytes: 34567 } }).files, { count: 12, bytes: 34567 });
    assert.deepEqual(entry('a', { files: { count: 1, bytes: 0 } }).files, { count: 1, bytes: 0 });
    for (const bad of [undefined, null, 'x', { count: 0, bytes: 10 }, { count: 2 }, { count: 2, bytes: -1 }, { count: 1.5, bytes: 10 }, { count: '3', bytes: 10 }, { count: 3, bytes: Infinity }]) {
      assert.equal(entry('a', { files: bad }).files, null, JSON.stringify(bad));
      assert.equal(filesOf(bad), null);
    }
  });

  it('reads the preview of an add: the marketplace as read, its entries without pictures, added or a name taken', () => {
    const view = { name: 'posters', source: { source: 'github', repo: 'ann/posters' }, sourceText: 'ann/posters', official: false, at: 'abc', readAt: '2026-12-20T00:00:00Z', entries: 2, error: null, code: null };
    const read = addPreviewOf({
      preview: true,
      name: 'posters',
      marketplace: view,
      entries: [rawEntry('poster', { files: { count: 3, bytes: 900 }, inputs: [{ id: 'topic', label: 'Topic', type: 'text' }] }, 'posters'), rawEntry('stray', {}, 'other'), { key: 'bad' }],
      added: null,
      nameTaken: { by: 'jim/templates#main', suggestion: 'posters-ann' },
      notes: ['one', 5],
    })!;
    assert.equal(read.name, 'posters');
    assert.equal(read.marketplace.sourceText, 'ann/posters');
    assert.deepEqual(read.entries.map((e) => e.key), ['poster@posters'], "another marketplace's entry is not this one's");
    assert.deepEqual([read.entries[0]!.preview, read.entries[0]!.icon], [[], null], 'no pictures: it is not added yet');
    assert.deepEqual(read.entries[0]!.files, { count: 3, bytes: 900 });
    assert.equal(read.entries[0]!.inputs[0]!.id, 'topic');
    assert.deepEqual(read.nameTaken, { by: 'jim/templates#main', suggestion: 'posters-ann' });
    assert.equal(read.added, null);
    assert.deepEqual(read.notes, ['one']);
    const added = addPreviewOf({ preview: true, name: 'posters', marketplace: view, entries: [], added: 'posters', nameTaken: { by: 'x', suggestion: 'Bad Name' } })!;
    assert.deepEqual([added.added, added.nameTaken, added.entries], ['posters', null, []]);
    for (const bad of [null, 'x', { preview: false, name: 'posters', marketplace: view }, { preview: true, name: 'Bad Name', marketplace: view }, { preview: true, name: 'posters' }, { preview: true, name: 'other', marketplace: view }])
      assert.equal(addPreviewOf(bad), null, JSON.stringify(bad));
  });

  it('tells the failures of an add apart, by the code and the reason the host passes on', () => {
    const failure = (code: string, reason?: string) => new RouteError('words', code, reason ? { reason } : undefined);
    assert.equal(addFailureOf(failure('not_found', 'no_index')), 'no_index');
    assert.equal(addFailureOf(failure('not_found', 'no_source')), 'no_source');
    assert.equal(addFailureOf(failure('not_found')), 'not_found', 'a host that does not pass the reason on');
    assert.equal(addFailureOf(failure('not_found', 'odd')), 'not_found');
    for (const code of ['unreachable', 'timeout', 'invalid', 'not_granted', 'conflict'] as const) assert.equal(addFailureOf(failure(code)), code);
    assert.equal(addFailureOf(failure('invalid_argument')), 'bad_source');
    assert.equal(addFailureOf(failure('server_failed')), 'error');
    assert.equal(addFailureOf(new Error('plain')), 'error');
    assert.equal(addFailureOf(Object.assign(new Error('a host error'), { code: 'not_found', reason: 'no_source' })), 'no_source');
  });

  it('keeps an entry’s words in other languages, cut as its own', () => {
    const read = entry('translate', { i18n: { 'zh-CN': { name: '翻译', summary: '一句话', description: 'x'.repeat(2000), gallery: { tags: ['写作', 3] } }, 'not a tag!': { name: 'x' }, fr: 'nope' } });
    assert.deepEqual(Object.keys(read.i18n ?? {}), ['zh-CN']);
    assert.equal(read.i18n!['zh-CN']!.description!.length, 1000);
    assert.deepEqual(read.i18n!['zh-CN']!.gallery?.tags, ['写作']);
  });
});

describe('gallery: cards', () => {
  const i18n = { 'zh-CN': { name: '翻译', summary: '把文章翻成中文', gallery: { tags: ['翻译'] } } };

  it('shows an entry in the page’s language, falling back to its own words, and finds it by either', () => {
    const translate = entry('translate', { name: 'Translate', summary: 'Translate an article', tags: ['writing'], i18n });
    const [zhCard] = galleryCards({ markets: [{ ...market('team'), entries: [translate] }], sites: [], locals: [], lang: 'zh-CN' });
    assert.equal(zhCard!.name, '翻译');
    assert.equal(zhCard!.summary, '把文章翻成中文');
    assert.deepEqual(zhCard!.tags, ['翻译']);
    assert.equal(zhCard!.description, 'translate description', 'no translation of it: its own');
    assert.ok(filterCards([zhCard!], { tab: 'all', query: 'translate article', category: '' }).length, 'its own words are found too');
    // zh-TW has none of its own: the same language in another region.
    const [tw] = galleryCards({ markets: [{ ...market('team'), entries: [translate] }], sites: [], locals: [], lang: 'zh-TW' });
    assert.equal(tw!.name, '翻译');
    const [fr] = galleryCards({ markets: [{ ...market('team'), entries: [translate] }], sites: [], locals: [], lang: 'fr' });
    assert.deepEqual([fr!.name, fr!.summary, fr!.tags], ['Translate', 'Translate an article', ['writing']]);
    const [enCard] = galleryCards({ markets: [{ ...market('team'), entries: [translate] }], sites: [], locals: [], lang: 'en' });
    assert.equal(enCard!.name, 'Translate');
    assert.deepEqual(enCard!.also, [], 'no translation: nothing else to search');
  });

  it('names the marketplace on every entry, and marks only an official one’s', () => {
    const cards = galleryCards({
      markets: [
        { view: { official: true }, entries: [entry('deck', {}, 'open-artifacts')] },
        { view: { official: false }, entries: [entry('deck', {}, 'team')] },
      ],
      sites: [],
      locals: [],
    });
    assert.deepEqual(cards.map((c) => [c.key, c.source.kind === 'marketplace' && c.source.official]), [
      ['deck@open-artifacts', true],
      ['deck@team', false],
    ]);
  });

  it('adds the sites’ types and this computer’s own, each once, never a built-in type', () => {
    const installed = entry('translate', { standing: 'installed', local: { id: 'translate', version: '1.0.0', scope: 'installed', installedFrom: 'team:translate@abc' } });
    const clash = entry('poll', { standing: 'clash', local: { id: 'poll', version: '0.1.0', scope: 'user' } });
    const cards = galleryCards({
      markets: [{ ...market('team'), entries: [installed, clash] }],
      sites: [site('cloud', [siteType('survey', { standing: 'installed', local: { id: 'survey-cloud', version: '2.0.0', scope: 'installed', installedFrom: 'https://cloud.example/t/survey' } })])],
      locals: [
        localType('translate', { uid: 'uid-translate', scope: 'installed' }),
        localType('survey-cloud', { uid: 'uid-survey', scope: 'installed' }),
        localType('poll'),
        localType('poll', { scope: 'project' }),
        localType('mine', { uid: 'uid-mine', base: ['docs'] }),
        localType('slides', { scope: 'builtin' }),
        localType('docs', { source: 'builtin' as never }),
      ],
    });
    assert.deepEqual(cards.map((c) => c.key), ['translate@team', 'poll@team', 'site:cloud/survey', 'local:poll', 'local:mine']);
    const mine = cards.find((c) => c.key === 'local:mine')!;
    assert.deepEqual([mine.standing, mine.base, mine.local?.id], ['installed', ['docs'], 'mine']);
  });

  it('a site’s type says who published it, what it may use and which sites it may reach', () => {
    const [card] = galleryCards({ markets: [], sites: [site('cloud', [siteType('survey')])], locals: [] });
    assert.deepEqual([card!.publisher, card!.capabilities, card!.network, card!.base, card!.category], ['Ana', ['fetch'], ['https://api.example.com'], null, 'other']);
    assert.deepEqual([card!.inputs, card!.templates, card!.files], [[], [], null], 'a site lists none of these');
  });

  it('a card carries what its start asks and its files: an entry’s as listed, a type of this computer’s own inputs', () => {
    const asks = { inputs: [{ id: 'topic', label: 'Topic', type: 'text' }], templates: [{ id: 'go', name: 'Go', prompt: 'On {{topic}}.' }] };
    const [card] = galleryCards({ markets: [{ ...market('team'), entries: [entry('brief', { ...asks, files: { count: 4, bytes: 2048 } })] }], sites: [], locals: [] });
    assert.deepEqual([card!.inputs.map((i) => i.id), card!.templates.map((t) => t.id), card!.files], [['topic'], ['go'], { count: 4, bytes: 2048 }]);
    const mine = localCard(localType('mine', asks as Partial<TypeView>));
    assert.deepEqual([mine.inputs.map((i) => i.id), mine.templates.map((t) => t.id), mine.files], [['topic'], ['go'], null]);
    assert.deepEqual([localCard(localType('bare')).inputs, localCard(localType('bare')).templates], [[], []]);
  });

  it('a type of this computer’s shows in the page’s language too', () => {
    const card = localCard(localType('mine', { title: 'Mine', i18n: { zh: { name: '我的', summary: '自己的' } } as never }), 'zh-CN');
    assert.deepEqual([card.name, card.summary], ['我的', '自己的']);
  });
});

describe('gallery: tabs, search and categories', () => {
  const cards = galleryCards({
    markets: [
      { view: { official: true }, entries: [entry('deck', { category: 'presentations', name: 'Tech talk' }, 'open-artifacts'), entry('digest', { category: 'writing', name: 'Podcast digest', tags: ['audio'] }, 'open-artifacts')] },
      { view: { official: false }, entries: [entry('cards', { category: 'social', standing: 'installed', local: { id: 'cards', version: '1.0.0', scope: 'installed' } })] },
    ],
    sites: [site('cloud', [siteType('survey')])],
    locals: [localType('mine', { category: 'nonsense' } as never)],
  });
  const keys = (list: GalleryCard[]) => list.map((c) => c.key);

  it('a source tab: all, installed, one marketplace, one site', () => {
    assert.equal(filterCards(cards, { tab: 'all', query: '', category: '' }).length, 5);
    assert.deepEqual(keys(filterCards(cards, { tab: 'installed', query: '', category: '' })), ['cards@team', 'local:mine']);
    assert.deepEqual(keys(filterCards(cards, { tab: 'market:open-artifacts', query: '', category: '' })), ['deck@open-artifacts', 'digest@open-artifacts']);
    assert.deepEqual(keys(filterCards(cards, { tab: 'site:cloud', query: '', category: '' })), ['site:cloud/survey']);
  });

  it('every word of a search, in any field; a category, by its id or its name', () => {
    assert.deepEqual(keys(filterCards(cards, { tab: 'all', query: 'podcast AUDIO', category: '' })), ['digest@open-artifacts']);
    assert.deepEqual(keys(filterCards(cards, { tab: 'all', query: 'podcast deck', category: '' })), []);
    assert.deepEqual(keys(filterCards(cards, { tab: 'all', query: '', category: 'presentations' })), ['deck@open-artifacts']);
    assert.deepEqual(keys(filterCards(cards, { tab: 'all', query: '演示', category: '', categoryName: (id) => categoryName(id, 'zh-CN') })), ['deck@open-artifacts']);
  });

  it('a chip for each source, in order, each counting its cards for the search in every category', () => {
    const markets = [
      { name: 'team', title: 'Team <b>shelf</b>', official: false },
      { name: 'open-artifacts', title: 'Open Artifacts', official: true },
      { name: 'empty', title: null, official: false },
    ];
    const chips = sourceChips(cards, { markets, sites: [{ remote: 'cloud' }], query: '' });
    assert.deepEqual(
      chips.map((c) => [c.id, c.kind, c.label, c.count]),
      [
        ['all', 'all', '', 5],
        ['market:open-artifacts', 'official', '', 2],
        ['installed', 'installed', '', 2],
        ['market:team', 'market', 'Team <b>shelf</b>', 1],
        ['market:empty', 'market', 'empty', 0],
        ['site:cloud', 'site', 'cloud', 1],
      ],
      'Official comes after All whatever the daemon’s order; a marketplace without a title by its name; its title is text',
    );
    for (const chip of chips) assert.equal(chip.count, filterCards(cards, { tab: chip.id, query: '', category: '' }).length, `${chip.id}: what clicking it shows`);
    const searched = sourceChips(cards, { markets, sites: [{ remote: 'cloud' }], query: '演示', categoryName: (id) => categoryName(id, 'zh-CN') });
    assert.deepEqual(searched.map((c) => c.count), [1, 1, 0, 0, 0, 0], 'the search counts, by a category’s name too');
    assert.deepEqual(
      sourceChips(cards, { markets: [{ name: 'team', title: 'x'.repeat(500), official: false }], sites: [], query: '' }).map((c) => [c.id, c.label.length]),
      [['all', 0], ['installed', 0], ['market:team', 120]],
      'no Official chip without the official marketplace; a long title cut',
    );
  });

  it('lists the categories present, in the gallery’s order, an unknown one as other', () => {
    assert.deepEqual(categoriesOf(cards), ['writing', 'social', 'presentations', 'other']);
    assert.equal(categoryName('presentations', 'zh-CN'), '演示与汇报');
    assert.equal(categoryName('presentations', 'ko'), '발표와 보고');
    assert.equal(categoryName('presentations', 'ko-KR'), '발표와 보고');
    assert.equal(categoryName('presentations', 'en'), 'Presentations and reports');
    assert.equal(categoryName('nope', 'en'), 'nope');
  });
});

describe('templates: adding a marketplace in two steps', () => {
  const view = (more: Record<string, unknown> = {}) => ({ name: 'awesome', title: 'Awesome Templates', description: 'Weekly reports and OKR boards.', owner: { name: 'Jim' }, source: { source: 'github', repo: 'jim/awesome-templates', ref: 'main' }, sourceText: 'jim/awesome-templates#main', official: false, at: '3f9c2a1d0e3f9c2a1d0e3f9c2a1d0e3f9c2a1d0e', readAt: '2026-12-20T00:00:00Z', entries: 2, error: null, code: null, ...more });
  const preview = (more: Record<string, unknown> = {}, viewMore: Record<string, unknown> = {}): AddPreview =>
    addPreviewOf({
      preview: true,
      name: 'awesome',
      marketplace: view(viewMore),
      entries: [
        rawEntry('weekly', { name: 'Weekly report', base: ['docs'], i18n: { 'zh-CN': { name: '周报' } } }, 'awesome'),
        rawEntry('okr', { name: 'OKR board', base: ['data'], network: ['https://api.github.com', 'https://api.github.com/graphql'] }, 'awesome'),
      ],
      added: null,
      nameTaken: null,
      notes: [],
      ...more,
    })!;
  const listed = [
    { name: 'open-artifacts', sourceText: 'openartifactsai/open-artifacts-templates#main' },
    { name: 'team', sourceText: '/srv/team' },
  ];

  it('shows what was read only for the address it was read at: editing it puts it away until it is read again', () => {
    const read: AddRead = { status: 'read', source: 'jim/awesome-templates', preview: preview() };
    assert.equal(addStateOf({ status: 'idle' }, 'jim/awesome-templates'), 'idle');
    assert.equal(addStateOf({ status: 'reading', source: 'jim/awesome-templates' }, ' jim/awesome-templates '), 'reading');
    assert.equal(addStateOf(read, 'jim/awesome-templates'), 'preview');
    assert.equal(addStateOf(read, 'jim/awesome-template'), 'idle', 'edited since');
    assert.equal(addStateOf({ status: 'read', source: 'x/y', preview: preview({ added: 'awesome' }) }, 'x/y'), 'added');
    assert.equal(addStateOf({ status: 'failed', source: 'x/y', failure: 'no_index', message: '' }, 'x/y'), 'no_index');
    assert.equal(addStateOf({ status: 'failed', source: 'x/y', failure: 'no_index', message: '' }, 'x/z'), 'idle');
    assert.equal(readAgain(read, 'jim/awesome-templates'), true);
    assert.equal(readAgain(read, 'jim/other'), false);
    assert.equal(readAgain({ status: 'reading', source: 'x/y' }, 'x/y'), false);
    assert.equal(readAgain({ status: 'failed', source: 'x/y', failure: 'timeout', message: '' }, 'x/y'), true);
  });

  it('the marketplace as read: title, Third-party, who it says it is by, branch and commit, entries in the page’s language', () => {
    const card = previewView(preview(), 'zh-CN');
    assert.deepEqual(
      [card.title, card.official, card.publisher, card.place, card.github, card.ref, card.at, card.description],
      ['Awesome Templates', false, 'Jim', 'jim/awesome-templates', true, 'main', '3f9c2a1', 'Weekly reports and OKR boards.'],
    );
    assert.deepEqual(
      card.entries.map((e) => [e.key, e.name, e.base, e.network]),
      [
        ['weekly@awesome', '周报', ['docs'], []],
        ['okr@awesome', 'OKR board', ['data'], ['api.github.com']],
      ],
      'each site once, by its host',
    );
    assert.equal(card.more, 0);
    assert.deepEqual([previewView(preview(), 'en', 1).entries.length, previewView(preview(), 'en', 1).more], [1, 1]);
    const plain = previewView(preview({}, { title: null, owner: null, description: null, source: { source: 'directory', path: '/srv/kits' }, sourceText: '/srv/kits', at: null }), 'en');
    assert.deepEqual([plain.title, plain.publisher, plain.place, plain.github, plain.ref, plain.at, plain.description], ['awesome', null, '/srv/kits', false, null, null, null]);
    assert.deepEqual(installKeyOf(preview(), ' awesome-jim '), { slug: 'weekly', name: 'awesome-jim' });
    assert.deepEqual(installKeyOf(preview({ entries: [] }), 'awesome'), { slug: null, name: 'awesome' });
  });

  it('the name: its own, or the free one the daemon suggests when its own is taken; checked as it is typed', () => {
    const own = preview();
    assert.equal(initialName(own), 'awesome');
    assert.equal(nameProblemOf('awesome', own, listed), null);
    assert.deepEqual(nameProblemOf('', own, listed), { kind: 'empty' });
    assert.deepEqual(nameProblemOf('Awesome!', own, listed), { kind: 'invalid' });
    assert.deepEqual(nameProblemOf('x'.repeat(41), own, listed), { kind: 'invalid' });
    assert.deepEqual(nameProblemOf('team', own, listed), { kind: 'taken', name: 'team', by: '/srv/team', suggestion: 'team-jim' }, 'another marketplace has it: which, and a free name by the owner');
    assert.deepEqual(nameProblemOf('open-artifacts', own, listed), { kind: 'taken', name: 'open-artifacts', by: 'openartifactsai/open-artifacts-templates#main', suggestion: 'open-artifacts-jim' }, 'never the official name');
    const official = preview({ name: 'open-artifacts' }, { name: 'open-artifacts', official: true, source: { source: 'github', repo: 'openartifactsai/open-artifacts-templates', ref: 'main' }, sourceText: 'openartifactsai/open-artifacts-templates#main' });
    assert.equal(nameProblemOf('open-artifacts', official, []), null, 'the official one itself, when it is not here');

    const taken = preview({ nameTaken: { by: 'lee/awesome', suggestion: 'awesome-jim' } });
    assert.equal(initialName(taken), 'awesome-jim', 'filled in with the suggestion');
    assert.equal(nameProblemOf('awesome-jim', taken, listed), null, 'a free name adds');
    assert.deepEqual(nameProblemOf('awesome', taken, listed), { kind: 'taken', name: 'awesome', by: 'lee/awesome', suggestion: 'awesome-jim' });
    assert.deepEqual(nameProblemOf('awesome', taken, [...listed, { name: 'awesome', sourceText: 'lee/awesome' }])?.kind, 'taken');
    assert.equal(nameProblemOf('awesome', own, [{ name: 'awesome', sourceText: 'jim/awesome-templates#main' }]), null, 'its own name, by itself');
    assert.equal(initialName(preview({ added: 'awesome', nameTaken: { by: 'x', suggestion: 'awesome-2' } })), 'awesome');

    const refused = new Map([['awesome', '']]);
    assert.deepEqual(nameProblemOf('awesome', own, listed, refused), { kind: 'taken', name: 'awesome', by: '', suggestion: 'awesome-jim' }, 'refused by the daemon since');
    assert.deepEqual(nameProblemOf('awesome-jim', own, [...listed, { name: 'awesome-jim', sourceText: 'a/b' }], refused), { kind: 'taken', name: 'awesome-jim', by: 'a/b', suggestion: 'awesome-jim-2' });
  });

  it('why it could not be read, in the page’s words, with what to try', () => {
    const nothing = failureView('no_index', 'https://github.com/jim/awesome-templates', 'No marketplace.json at jim/awesome-templates.');
    assert.deepEqual([nothing.key, nothing.vars, nothing.tone, nothing.badAddress, nothing.state], ['market.noIndexRepo', { example: 'jim/awesome-templates/templates' }, 'danger', true, 'no_index']);
    assert.deepEqual([failureView('no_index', 'jim/awesome-templates/kits#dev', '').key, failureView('no_index', 'jim/awesome-templates/kits#dev', '').vars], ['market.noIndexFolder', { folder: 'jim/awesome-templates/kits' }]);
    assert.deepEqual(failureView('no_index', '/srv/kits', '').vars, { folder: '/srv/kits' });
    assert.equal(failureView('no_index', 'https://example.com/m/marketplace.json', '').key, 'market.noIndexUrl');
    assert.deepEqual([failureView('no_source', 'acme/internal-kit', '').key, failureView('no_source', 'acme/internal-kit#v2', '').vars], ['market.noSourceRepo', { repo: 'acme/internal-kit#v2' }]);
    assert.equal(failureView('no_source', '/nowhere', '').key, 'market.noSourceFolder');
    const granted = failureView('not_granted', 'jim/awesome-templates', 'This computer’s settings allow only the marketplaces in allowedMarketplaces (team): jim/awesome-templates is not one.');
    assert.deepEqual([granted.key, granted.tone, granted.badAddress], ['market.notGranted', 'neutral', false], 'nothing wrong with the address');
    assert.match(granted.detail!, /allowedMarketplaces \(team\)/, 'the daemon’s words say what is allowed');
    assert.deepEqual([failureView('unreachable', 'jim/x', 'socket').vars, failureView('timeout', 'https://example.com/marketplace.json', '').vars], [{ where: 'GitHub' }, { where: 'example.com' }]);
    assert.equal(failureView('invalid', 'jim/x', '').key, 'market.invalid');
    assert.deepEqual([failureView('bad_source', 'not an address', '').key, failureView('bad_source', 'x', '').badAddress], ['market.badSource', true]);
    assert.equal(failureView('error', 'jim/x', 'boom').key, 'market.failed');
    assert.equal(failureView('error', 'jim/x', `a${'\u0007'.repeat(3)}${'b'.repeat(2000)}`).detail!.length <= 1000, true, 'the daemon’s words cut, as text');
    assert.deepEqual(sourceWhere('https://github.com/jim/awesome-templates/tree/main/templates'), { kind: 'github', repo: 'jim/awesome-templates', path: 'templates', ref: 'main' });
    assert.equal(sourceWhere(''), null);
  });
});

describe('gallery: what a card’s button does', () => {
  const card = (more: Partial<GalleryCard>): GalleryCard => ({ ...galleryCards({ markets: [{ ...market('team'), entries: [entry('translate')] }], sites: [], locals: [] })[0]!, ...more });

  it('install a new one, install another under a clashing id, nothing for one installed', () => {
    assert.equal(cardOffer(card({})), 'install');
    assert.equal(cardOffer(card({ standing: 'clash', local: { id: 'translate', version: null, scope: 'user' } })), 'install-as');
    assert.equal(cardOffer(card({ standing: 'installed', local: { id: 'translate', version: '1.0.0', scope: 'installed' } })), 'none');
    assert.equal(cardOffer(card({ standing: 'published-here', local: { id: 'translate', version: '1.0.0', scope: 'user' } })), 'none');
  });

  it('one the app that carries Open Artifacts does not offer: no button, no start, its details say why', () => {
    const said = 'My App does not offer page artifacts.';
    const [blocked] = galleryCards({ markets: [{ ...market('team'), entries: [entry('translate', { blocked: said })] }], sites: [], locals: [] });
    assert.equal(blocked!.blocked, said);
    assert.equal(cardOffer(blocked!), 'none');
    assert.equal(templateFlow(blocked!), 'details');
    assert.equal(templateCardView(blocked!).state, 'blocked');
    assert.equal(cardStarts(blocked!, undefined, true), false);
    // Also over what it would be: installed here before the app ruled it out.
    assert.equal(templateFlow({ ...blocked!, standing: 'installed', local: { id: 'translate', version: '1.0.0', scope: 'installed' } }), 'details');
  });

  it('what that app lets the person do, and which marketplaces are its own', () => {
    const fixed = { name: 'my-app', source: { source: 'directory', path: '/app/templates' }, sourceText: '/app/templates', official: false, fixed: true };
    assert.deepEqual(marketplacesOf({ marketplaces: [fixed, { ...fixed, name: 'added', fixed: false }] }).map((m) => [m.name, m.fixed]), [['my-app', true], ['added', undefined]]);
    assert.deepEqual([mayAddMarkets({}), mayAddMarkets({ mayAdd: false }), mayMakeTemplates({}), mayMakeTemplates({ mayMake: false })], [true, false, true, false]);
  });

  it('update one installed from this same entry; reinstall one that came from elsewhere', () => {
    const from = (installedFrom?: string, scope: 'installed' | 'user' = 'installed') => card({ standing: 'update', local: { id: 'translate', version: '0.9.0', scope, ...(installedFrom ? { installedFrom } : {}) } });
    assert.equal(cardOffer(from('team:translate@abc123')), 'update');
    assert.equal(cardOffer(from('other:translate@abc123')), 'reinstall');
    assert.equal(cardOffer(from('https://cloud.example/t/translate')), 'reinstall');
    assert.equal(cardOffer(from(undefined)), 'reinstall');
    assert.equal(cardOffer(from('team:translate@abc123', 'user')), 'reinstall', 'a type of the person’s own is not updated in place');
    const [onSite] = galleryCards({ markets: [], sites: [site('cloud', [siteType('survey', { standing: 'update', local: { id: 'survey', version: '1.0.0', scope: 'installed', installedFrom: 'https://cloud.example/t/survey' } })])], locals: [] });
    assert.equal(cardOffer(onSite!), 'update');
  });

  it('uninstalls the installed type a card is here, or the folder of the person’s own that a marketplace lists: not another type of its id, nor one that no source lists', () => {
    const own = (id: string) => ({ id, folder: false });
    assert.equal(removalOf(card({})), null, 'not here');
    assert.deepEqual(removalOf(card({ standing: 'installed', local: { id: 'translate', version: '1.0.0', scope: 'installed' } })), own('translate'));
    assert.deepEqual(removalOf(card({ standing: 'installed', local: { id: 'translate-team', version: '1.0.0', scope: 'installed' } })), own('translate-team'), 'under the id it was installed as');
    assert.deepEqual(removalOf(card({ standing: 'update', local: { id: 'translate', version: '0.9.0', scope: 'installed' } })), own('translate'));
    assert.equal(removalOf(card({ standing: 'clash', local: { id: 'translate', version: null, scope: 'installed' } })), null, 'another type’s id');
    assert.equal(removalOf(card({ standing: 'clash', local: { id: 'translate', version: null, scope: 'user' } })), null, 'another type’s id, in the person’s own folder');
    // "Published from this computer": a folder of the person's own types folder that a source lists; the source can install it again.
    assert.deepEqual(removalOf(card({ standing: 'published-here', local: { id: 'translate', version: '1.0.0', scope: 'user' } })), { id: 'translate', folder: true });
    assert.equal(removalOf(card({ standing: 'published-here', local: { id: 'translate', version: '1.0.0', scope: 'project' } })), null, 'a project’s types are the project’s');
    const [onSite] = galleryCards({ markets: [], sites: [site('cloud', [siteType('survey', { standing: 'published-here', local: { id: 'survey', version: '1.0.0', scope: 'user' } })])], locals: [] });
    assert.equal(removalOf(onSite!), null, 'a type the person published to a site is theirs: only a marketplace’s template is removed from the folder');
    assert.equal(removalOf(card({ standing: 'published-here', local: { id: 'translate', version: '1.0.0', scope: 'extra' } })), null, 'an extra root is not the person’s own folder');
    assert.equal(removalOf(card({ standing: 'installed', local: { id: 'translate', version: '1.0.0', scope: 'project' } })), null);
    assert.equal(removalOf(localCard(localType('mine'))), null, 'a type made on this computer that no source lists');
    assert.deepEqual(removalOf(localCard({ ...localType('got'), scope: 'installed', source: 'installed' })), own('got'));
  });

  it('reads a package by its entry or its site page, under another id when asked', () => {
    const c = card({});
    assert.deepEqual(previewBody(c), { entry: 'translate@team' });
    assert.deepEqual(previewBody(c, '  translate-team '), { entry: 'translate@team', as: 'translate-team' });
    const [onSite] = galleryCards({ markets: [], sites: [site('cloud', [siteType('survey')])], locals: [] });
    assert.deepEqual(previewBody(onSite!), { url: 'https://cloud.example/t/survey' });
    assert.equal(previewBody(localCard(localType('mine'))), null);
  });
});

describe('gallery: the new tiles', () => {
  const tile = (id: string, more: Partial<TypeTile> = {}): TypeTile => ({ id, title: id, description: '', scope: 'user', ...more });
  const tiles = [tile('slides', { scope: 'builtin' }), tile('docs', { scope: 'builtin' }), tile('translate', { scope: 'installed', base: ['docs'] }), tile('deck', { scope: 'installed', base: ['slides'] }), tile('mine'), tile('poll')];
  const made = (type: string, createdAt: string, template?: string) => ({ type, createdAt, ...(template ? { template: { slug: template, uid: null, name: null, installed: true } } : {}) });

  it('built-in types first, then the templates and own types used last, as many as the row holds', () => {
    const artifacts = [made('docs', '2026-12-01T00:00:00Z', 'translate'), made('slides', '2026-12-10T00:00:00Z', 'deck'), made('mine', '2026-12-05T00:00:00Z'), made('docs', '2026-12-11T00:00:00Z')];
    assert.deepEqual([...lastUsed(artifacts)].sort(), [
      ['deck', Date.parse('2026-12-10T00:00:00Z')],
      ['docs', Date.parse('2026-12-11T00:00:00Z')],
      ['mine', Date.parse('2026-12-05T00:00:00Z')],
      ['slides', Date.parse('2026-12-10T00:00:00Z')],
      ['translate', Date.parse('2026-12-01T00:00:00Z')],
    ]);
    const row = tileRow(tiles, artifacts, 3);
    assert.deepEqual(row.builtin.map((t) => t.id), ['slides', 'docs']);
    assert.deepEqual(row.own.map((t) => t.id), ['deck', 'mine', 'translate']);
    assert.equal(row.more, 1);
    assert.deepEqual(tileRow(tiles, [], 2).own.map((t) => t.id), ['translate', 'deck'], 'none used yet: in the order given');
    assert.deepEqual(tileRow(tiles, artifacts, 0).own, []);
  });

  it('the artifact list keeps the template an artifact was made with', () => {
    const view = pageView({ id: 'a', type: 'docs', title: 'A', createdAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-01T00:00:00Z', template: { slug: 'translate', uid: 'u1' } } as never, 'test');
    assert.deepEqual(view.template, { slug: 'translate', uid: 'u1', name: null, installed: false });
    const none = pageView({ id: 'b', type: 'docs', title: 'B', createdAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-01T00:00:00Z', template: { slug: 5 } } as never, 'test');
    assert.equal(none.template, undefined);
  });

  it('a template tile’s name is in the page’s language', () => {
    assert.equal(tileTitle(tile('translate', { title: 'Translate', i18n: { 'zh-CN': { name: '翻译' } } }), 'zh-CN'), '翻译');
    assert.equal(tileTitle(tile('translate', { title: 'Translate', i18n: { 'zh-CN': { name: '翻译' } } }), 'pt-BR'), 'Translate');
  });
});

describe('gallery state in the store', () => {
  const store = () =>
    createPageStore({
      api: { list: async () => ({ artifacts: [], types: [] }), events: () => () => {} } as unknown as PageApi,
      host: { canCreate: () => false, visible: () => true } as unknown as PageHost,
      t: (key) => key,
      eventDelayMs: 0,
    });

  it('opens the gallery, a card’s details, the details a link asked to install; the settings and the gallery take turns', () => {
    const page = store();
    assert.deepEqual([page.getState().gallery, page.getState().galleryInstall], [null, false]);
    page.getState().openGallery();
    assert.equal(page.getState().gallery, '');
    page.getState().openGallery('translate@team', { install: true });
    assert.deepEqual([page.getState().gallery, page.getState().galleryInstall], ['translate@team', true]);
    page.getState().openGallery('translate@team');
    assert.equal(page.getState().galleryInstall, false, 'opening it again asks no install');
    page.getState().openSettings('types');
    assert.deepEqual([page.getState().settings, page.getState().gallery], ['types', null]);
    page.setState({ menuFor: 'a', dialog: { kind: 'rename', artifact: { id: 'a' } } as never });
    page.getState().openGallery();
    assert.deepEqual([page.getState().settings, page.getState().gallery, page.getState().menuFor, page.getState().dialog], [null, '', null, null]);
    page.getState().closeGallery();
    assert.equal(page.getState().gallery, null);
  });
});

describe('templates: the card, the home page’s shelf, Use', () => {
  const cardsOf = (entries: GalleryEntry[], official = false) => galleryCards({ markets: [{ view: { official }, entries }], sites: [], locals: [] });
  const installedLocal = { id: 'deck', version: '1.0.0', scope: 'installed' as const, installedFrom: 'open-artifacts:deck@abc' };
  const view = (name: string, more: Partial<MarketplaceView> = {}): MarketplaceView =>
    ({ name, official: false, title: null, description: null, source: { source: 'github', repo: `x/${name}` }, sourceText: `github:x/${name}`, at: null, readAt: null, entries: 0, error: null, ...more }) as MarketplaceView;

  it('a card says Official for the official marketplace’s only, where a third party’s comes from, and how it stands', () => {
    const [official] = cardsOf([entry('deck', {}, 'open-artifacts')], true);
    assert.deepEqual(templateCardView(official!), { official: true, base: ['slides'], from: null, state: null });
    const [team] = cardsOf([entry('deck')]);
    assert.equal(templateCardView(team!, (name) => (name === 'team' ? 'Team Templates' : null)).from, 'Team Templates');
    assert.equal(templateCardView(team!).from, 'team', 'no title: its name');
    assert.equal(templateCardView(team!, () => '\u0007<b>Ours</b>').from, '<b>Ours</b>', 'a title is text, without control characters');
    const [installed] = cardsOf([entry('deck', { standing: 'installed', local: installedLocal }, 'open-artifacts')], true);
    assert.equal(templateCardView(installed!).state, 'installed');
    const [update] = cardsOf([entry('deck', { standing: 'update', local: { ...installedLocal, version: '0.9.0' } }, 'open-artifacts')], true);
    assert.equal(templateCardView(update!).state, 'update');
    const [clash] = cardsOf([entry('deck', { standing: 'clash', local: { id: 'deck', version: null, scope: 'user' } })]);
    assert.equal(templateCardView(clash!).state, 'clash');
    const [onSite] = galleryCards({ markets: [], sites: [site('cloud', [siteType('survey')])], locals: [] });
    assert.deepEqual([templateCardView(onSite!).from, templateCardView(onSite!).official], ['cloud', false]);
    const mine = localCard(localType('mine'));
    assert.deepEqual(templateCardView(mine), { official: false, base: null, from: null, state: 'installed' });
  });

  it('Use starts one on this computer, installs and starts an official one, confirms a third party’s, and sends a clash to its details', () => {
    const [installed] = cardsOf([entry('deck', { standing: 'installed', local: installedLocal }, 'open-artifacts')], true);
    const [update] = cardsOf([entry('deck', { standing: 'update', local: installedLocal }, 'open-artifacts')], true);
    const [official] = cardsOf([entry('deck', {}, 'open-artifacts')], true);
    const [team] = cardsOf([entry('deck')]);
    const [clash] = cardsOf([entry('deck', { standing: 'clash', local: { id: 'deck', version: null, scope: 'user' } })]);
    const [onSite] = galleryCards({ markets: [], sites: [site('cloud', [siteType('survey')])], locals: [] });
    const [published] = galleryCards({ markets: [], sites: [site('cloud', [siteType('survey', { standing: 'published-here', local: { id: 'survey', version: '2.0.0', scope: 'user' } })])], locals: [] });
    assert.deepEqual(
      [installed, update, official, team, clash, onSite, published, localCard(localType('mine'))].map((c) => templateFlow(c!)),
      ['begin', 'begin', 'install-start', 'confirm', 'details', 'confirm', 'begin', 'begin'],
    );
  });

  it('a click on the card does the same, but for what it cannot start and what Use would make at once: those show their details', () => {
    const asks = { inputs: [{ id: 'topic', label: 'Topic', type: 'text' as const }] };
    const [official] = cardsOf([entry('deck', {}, 'open-artifacts')], true);
    const [team] = cardsOf([entry('deck')]);
    const [clash] = cardsOf([entry('deck', { standing: 'clash', local: { id: 'deck', version: null, scope: 'user' }, ...asks })]);
    const [installed] = cardsOf([entry('deck', { standing: 'installed', local: installedLocal })]);
    assert.deepEqual([official, team, clash].map((c) => cardStarts(c!, undefined, true)), [true, true, false]);
    assert.equal(cardStarts(installed!, asks, true), true, 'its installed type has a form');
    assert.equal(cardStarts({ ...installed!, inputs: [], templates: [] }, undefined, true), false, 'nothing to ask: a click would make an artifact');
    assert.deepEqual([official, team, installed].map((c) => cardStarts(c!, asks, false)), [false, false, false], 'a page that cannot make one');
  });

  it('used recently: the installed cards an artifact was made with, the last first, each once', () => {
    const cards = [
      ...cardsOf([entry('deck', { standing: 'update', local: installedLocal }, 'open-artifacts'), entry('brief', {}, 'open-artifacts')], true),
      ...cardsOf([entry('deck', { standing: 'installed', local: installedLocal })]),
      ...cardsOf([entry('taken', { standing: 'clash', local: { id: 'mine', version: null, scope: 'user' } })]),
      localCard(localType('mine')),
      localCard(localType('never')),
    ];
    const made = (type: string, createdAt: string, slug?: string) => ({ type, createdAt, ...(slug ? { template: { slug } } : {}) }) as Parameters<typeof recentTemplates>[1][number];
    const artifacts = [made('slides', '2026-12-01T00:00:00Z', installedLocal.id), made('mine', '2026-12-03T00:00:00Z'), made('slides', '2026-12-02T00:00:00Z', installedLocal.id), made('brief', '2026-12-04T00:00:00Z')];
    const recent = recentTemplates(cards, artifacts, 4);
    assert.deepEqual(recent.map((r) => [r.id, r.card.key, r.used]), [
      ['mine', 'local:mine', Date.parse('2026-12-03T00:00:00Z')],
      [installedLocal.id, 'deck@open-artifacts', Date.parse('2026-12-02T00:00:00Z')],
    ]);
    assert.equal(recentTemplates(cards, artifacts, 1).length, 1);
    assert.deepEqual(recentTemplates(cards, [], 4), []);
  });

  it('the home page shows the official marketplace’s entries only while it is here and listing some', () => {
    const official = view('open-artifacts', { official: true, title: 'Open Artifacts' });
    const entries = [entry('deck', {}, 'open-artifacts'), entry('brief', {}, 'open-artifacts'), entry('other', {}, 'team')];
    const cards = officialCards([view('team'), official], { marketplace: official, entries });
    assert.deepEqual(cards?.map((c) => c.key), ['deck@open-artifacts', 'brief@open-artifacts'], 'its own entries, in its order');
    assert.ok(cards!.every((c) => templateCardView(c).official));
    assert.equal(officialCards([view('team')], { marketplace: null, entries }), null, 'no official marketplace here');
    assert.equal(officialCards(null, { marketplace: official, entries }), null, 'not read yet');
    assert.equal(officialCards([official], null), null, 'its entries not read yet');
    assert.equal(officialCards([official], { marketplace: { ...official, error: 'GitHub could not be reached.' }, entries })?.length, 2, 'a read that failed keeps what was read before');
    assert.equal(officialCards([official], { marketplace: official, entries: [] }), null, 'it lists nothing');
    assert.equal(officialCards([official], { marketplace: { ...official, official: false }, entries }), null);
    // One row: as many cards as fit, at least one.
    assert.deepEqual([rowColumns(0), rowColumns(239), rowColumns(499), rowColumns(500), rowColumns(1019), rowColumns(1020), rowColumns(Number.NaN)], [1, 1, 1, 2, 3, 4, 1]);
  });

  it('opening Templates reads the official list again after a day, an hour after a read that failed; no other marketplace', () => {
    const now = Date.parse('2026-12-21T12:00:00Z');
    const ago = (ms: number) => new Date(now - ms).toISOString();
    const official = (more: Partial<MarketplaceView>) => view('open-artifacts', { official: true, ...more });
    assert.equal(marketStale(official({ readAt: ago(MARKET_STALE_MS) }), now), true);
    assert.equal(marketStale(official({ readAt: ago(MARKET_STALE_MS - 1) }), now), false);
    assert.equal(marketStale(official({ readAt: ago(MARKET_RETRY_MS), error: 'GitHub could not be reached.' }), now), true);
    assert.equal(marketStale(official({ readAt: ago(MARKET_RETRY_MS - 1), error: 'GitHub could not be reached.' }), now), false);
    assert.equal(marketStale(official({ readAt: null }), now), false, 'never read: asking for its entries reads it');
    assert.equal(marketStale(view('team', { readAt: ago(30 * MARKET_STALE_MS) }), now), false, 'another marketplace is read only when asked');
  });

  it('the home page’s shelf: what is on this computer, used last first, then the official entries not installed, never twice', () => {
    const official = view('open-artifacts', { official: true, title: 'Open Artifacts' });
    const tile = (id: string, more: Partial<TypeTile> = {}): TypeTile => ({ id, title: id, description: `${id} type`, scope: 'installed', ...more });
    const tiles = [tile('slides', { scope: 'builtin' }), tile('docs', { scope: 'builtin' }), tile('translate', { base: ['docs'] }), tile('deck', { base: ['slides'] }), tile('mine', { scope: 'user' }), tile('poll', { scope: 'user' })];
    const entries = [
      entry('brief', {}, 'open-artifacts'),
      entry('deck', { standing: 'update', local: installedLocal }, 'open-artifacts'),
      entry('poster', { standing: 'clash', local: { id: 'poster', version: null, scope: 'user' } }, 'open-artifacts'),
    ];
    const cards = officialCards([official], { marketplace: official, entries })!;
    const made = (type: string, createdAt: string, template?: string) => ({ type, createdAt, ...(template ? { template: { slug: template, uid: null, name: null, installed: true } } : {}) });
    const shelf = templateShelf(tiles, [made('slides', '2026-12-10T00:00:00Z', 'deck'), made('mine', '2026-12-12T00:00:00Z')], cards, 'en');
    // Built-in types are never on it; the installed official one is its entry's card, ahead of the rest, and not again.
    assert.deepEqual(shelf.installed.map((i) => i.key), ['local:mine', 'deck@open-artifacts', 'local:translate', 'local:poll']);
    assert.deepEqual(shelf.official.map((i) => i.key), ['brief@open-artifacts', 'poster@open-artifacts']);
    const deck = shelf.installed[1]!;
    assert.deepEqual([deck.installed, deck.tile?.id, deck.card?.key, deck.official, deck.state, deck.base], [true, 'deck', 'deck@open-artifacts', true, 'update', ['slides']]);
    const mine = shelf.installed[0]!;
    assert.deepEqual([mine.card, mine.official, mine.state, mine.base, mine.summary], [null, false, 'installed', null, 'mine type']);
    const brief = shelf.official[0]!;
    assert.deepEqual([brief.installed, brief.tile, brief.official, brief.state, brief.summary], [false, null, true, null, 'brief in one line']);
    assert.equal(shelf.official[1]!.state, null, 'its id is another type’s here: not said installed');
    // Before the official marketplace is read: what is installed, in the order given while none is used.
    assert.deepEqual(templateShelf(tiles, [], null).installed.map((i) => i.key), ['local:translate', 'local:deck', 'local:mine', 'local:poll']);
    assert.deepEqual(templateShelf(tiles.slice(0, 2), [], null), { installed: [], official: [] });
  });

  it('a type’s line on the shelf is its summary in the page’s language, else its description', () => {
    const tile: TypeTile = { id: 'translate', title: 'Translate', description: 'Translates a page.', summary: 'A translation you can comment on', i18n: { 'zh-CN': { summary: '可以评论的译文' } } };
    assert.equal(tileSummary(tile, 'zh-CN'), '可以评论的译文');
    assert.equal(tileSummary(tile, 'en'), 'A translation you can comment on');
    assert.equal(tileSummary({ ...tile, summary: undefined, i18n: undefined }, 'en'), 'Translates a page.');
    assert.equal(tileSummary({ ...tile, summary: undefined, i18n: undefined, gallery: { summary: 'From the gallery' } }, 'en'), 'From the gallery');
  });

  it('Templates opens an installed type named local:<id> as the card it is, from whichever marketplace', () => {
    const cards = galleryCards({
      markets: [{ view: { official: false }, entries: [entry('memo', { standing: 'installed', local: { id: 'memo-x', version: '1.0.0', scope: 'installed' } })] }],
      sites: [],
      locals: [localType('mine'), localType('memo-x')],
    });
    assert.equal(cardAt(cards, 'memo@team')?.key, 'memo@team');
    assert.equal(cardAt(cards, 'local:memo-x')?.key, 'memo@team');
    assert.equal(cardAt(cards, 'local:mine')?.key, 'local:mine');
    assert.equal(cardAt(cards, 'local:none'), undefined);
    assert.equal(cardAt(cards, 'none@team'), undefined);
  });

  it('the details ask what its form asks, in the page’s language, the required ones marked; an installed type’s own form first', () => {
    const asks = {
      inputs: [
        { id: 'book', label: 'Book', type: 'text', required: true },
        { id: 'count', label: 'Cards', type: 'select', options: ['8', '12'] },
      ],
      i18n: { 'zh-CN': { inputs: { book: { label: '书' }, count: { label: '张数' } } } },
    };
    const [card] = cardsOf([entry('cards', asks, 'open-artifacts')], true);
    assert.deepEqual(askedOf(cardStartView(card!, undefined, 'zh-CN')), [
      { id: 'book', label: '书', required: true },
      { id: 'count', label: '张数', required: false },
    ]);
    const tile: TypeTile = { id: 'cards', title: 'Cards', description: '', inputs: [{ id: 'topic', label: 'Topic', type: 'text' }] };
    assert.deepEqual(askedOf(cardStartView(card!, tile, 'en')).map((a) => a.id), ['topic']);
    const mine = localCard(localType('mine', { inputs: [{ id: 'notes', label: 'Notes', type: 'text' }] } as Partial<TypeView>));
    assert.deepEqual(askedOf(cardStartView(mine, undefined, 'en')), [{ id: 'notes', label: 'Notes', required: false }]);
    const [onSite] = galleryCards({ markets: [], sites: [site('cloud', [siteType('survey')])], locals: [] });
    assert.deepEqual(askedOf(cardStartView(onSite!, undefined, 'en')), [], 'a site lists none');
  });

  it('the confirmation before a third party’s install says all of it as its files were read', () => {
    const preview = {
      id: 'deck',
      uid: 'uid-deck',
      name: 'Deck\u0007',
      version: '1.2.0',
      description: '',
      source: 'team:deck',
      sha256: 'a'.repeat(64),
      bytes: 327680,
      files: 20,
      capabilities: ['fetch'],
      network: ['https://api.example.com'],
      skill: { path: 'SKILL.md', chars: 5, lines: 1, text: '# Deck' },
      replaces: null,
      template: { base: ['design'], starter: [] },
      marketplace: { name: 'team', slug: 'deck', at: '0123456789abcdef0123456789abcdef01234567', sourceText: 'github:team/templates', official: false, verified: true },
      warnings: [],
    } as unknown as TypePackagePreview;
    const [card] = cardsOf([entry('deck', { license: 'Apache-2.0' })]);
    const facts = confirmFacts(preview, card, 'Team Templates');
    assert.deepEqual(facts.from, { kind: 'marketplace', title: 'Team Templates', source: 'github:team/templates', at: '0123456', official: false });
    assert.deepEqual([facts.name, facts.version, facts.license, facts.base], ['Deck', '1.2.0', 'Apache-2.0', ['design']]);
    assert.deepEqual([facts.network, facts.capabilities, facts.files, facts.verified, facts.skill], [['https://api.example.com'], ['fetch'], { count: 20, bytes: 327680 }, true, '# Deck']);
    const unlisted = confirmFacts({ ...preview, marketplace: { ...preview.marketplace!, verified: false } }, card, null);
    assert.deepEqual([unlisted.verified, unlisted.from.kind === 'marketplace' && unlisted.from.title], [false, 'team']);
    const fromSite = confirmFacts({ ...preview, marketplace: undefined, template: undefined, site: { origin: 'https://cloud.example', publisher: 'Ana', remote: 'cloud' }, files: 0, bytes: -1 } as TypePackagePreview);
    assert.deepEqual([fromSite.from, fromSite.verified, fromSite.base, fromSite.files], [{ kind: 'site', origin: 'https://cloud.example', publisher: 'Ana' }, null, null, { count: 0, bytes: 0 }]);
    assert.deepEqual([shortAt('0123456789abcdef0123456789abcdef01234567'), shortAt('sha256:' + 'b'.repeat(64)), shortAt('v1.2')], ['0123456', 'sha256:bbbbb', 'v1.2']);
  });

  it('the form filled in before an install carries to the installed type’s: what still applies, nothing else', () => {
    const before = startFormView(
      {
        id: 'brief',
        title: 'Brief',
        description: '',
        base: ['docs', 'slides'],
        inputs: [
          { id: 'topic', label: 'Topic', type: 'text', required: true },
          { id: 'length', label: 'Length', type: 'select', options: ['10', '20'], default: '20' },
          { id: 'draft', label: 'Draft', type: 'boolean' },
        ],
        templates: [{ id: 'short', name: 'Short', prompt: 'Short.' }, { id: 'long', name: 'Long', prompt: 'Long.' }],
      },
      'en',
    );
    const state = { ...initialStartForm(before), prompt: 'long', base: 'slides', values: { topic: 'Rivers', length: '10', draft: true } };
    assert.equal(sameStartForm(before, before), true);
    assert.deepEqual(carryStartForm(before, state, before), state);
    const after = startFormView(
      {
        id: 'brief',
        title: 'Brief',
        description: '',
        base: ['docs'],
        inputs: [
          { id: 'topic', label: 'Subject', type: 'text', required: true },
          { id: 'length', label: 'Length', type: 'select', options: ['20', '45'], default: '45' },
          { id: 'draft', label: 'Draft', type: 'text' },
          { id: 'audience', label: 'Audience', type: 'text' },
        ],
        templates: [{ id: 'long', name: 'Long', prompt: 'Long.' }],
      },
      'en',
    );
    assert.equal(sameStartForm(before, after), false);
    assert.equal(sameStartForm(before, { ...before, fields: before.fields.map((f) => ({ ...f, label: `${f.label}!` })) }), true, 'only its words changed');
    const carried = carryStartForm(before, state, after);
    assert.deepEqual(carried.values, { topic: 'Rivers', length: '45', draft: '', audience: '' }, 'a choice it no longer offers, and a box now text, are left as it opens');
    assert.deepEqual([carried.prompt, carried.base], ['long', null]);
  });

  it('a start prompt bound to a base: the forms differ when it picks another, and the base follows it unless the person picked one', () => {
    const view = (doc: string | undefined) =>
      startFormView(
        {
          id: 'brief',
          title: 'Brief',
          description: '',
          base: ['slides', 'docs', 'sheets'],
          inputs: [{ id: 'topic', label: 'Topic', type: 'text', required: true }],
          templates: [{ id: 'talk', name: 'Talk', prompt: 'Talk.' }, { id: 'doc', name: 'Doc', prompt: 'Doc.', ...(doc ? { base: doc } : {}) }],
        },
        'en',
      );
    const listed = view('docs');
    assert.equal(sameStartForm(listed, view('docs')), true);
    assert.equal(sameStartForm(listed, view('sheets')), false, 'the same prompt picks another base');
    assert.equal(sameStartForm(listed, view(undefined)), false, 'the prompt picks no base any more');
    // Picked by the prompt: on the installed form, the prompt picks its own base there.
    const byPrompt = selectStartPrompt(listed, initialStartForm(listed), 'doc');
    assert.deepEqual([byPrompt.prompt, byPrompt.base], ['doc', 'docs']);
    assert.deepEqual([carryStartForm(listed, byPrompt, view('sheets')).prompt, carryStartForm(listed, byPrompt, view('sheets')).base], ['doc', 'sheets']);
    assert.equal(carryStartForm(listed, byPrompt, view('docs')).base, 'docs');
    // Picked by the person after the prompt: theirs stays.
    const byPerson = { ...byPrompt, base: 'slides' };
    assert.equal(carryStartForm(listed, byPerson, view('sheets')).base, 'slides');
    // A prompt with no base there: the base it had stays, if the installed form offers it.
    assert.equal(carryStartForm(listed, byPrompt, view(undefined)).base, 'docs');
  });
});

describe('templates: Use in the store', () => {
  const deckEntry = (more: Record<string, unknown> = {}) => entry('deck', { inputs: [{ id: 'topic', label: 'Topic', type: 'text', required: true }], ...more }, 'open-artifacts');
  const make = (types: () => TypeTile[]) => {
    const made: Array<{ type: { id: string; title: string } | undefined; start: unknown }> = [];
    let lists = 0;
    const page = createPageStore({
      api: {
        list: async () => {
          lists++;
          return { artifacts: [], types: types() };
        },
        events: () => () => {},
      } as unknown as PageApi,
      host: {
        canCreate: () => true,
        visible: () => true,
        create: (type: { id: string; title: string } | undefined, _into: unknown, start: unknown) => {
          made.push({ type, start });
        },
      } as unknown as PageHost,
      t: (key) => (key === 'time.locale' ? 'en' : key),
      eventDelayMs: 0,
    });
    return { page, made, lists: () => lists };
  };
  const tile: TypeTile = { id: 'deck', title: 'Deck', description: '', scope: 'installed', base: ['slides'], inputs: [{ id: 'topic', label: 'Topic', type: 'text', required: true }] };

  it('opens the dialog Use takes, and the details for a clash; opening the gallery closes it', () => {
    const { page } = make(() => []);
    const [official] = galleryCards({ markets: [{ view: { official: true }, entries: [deckEntry()] }], sites: [], locals: [] });
    page.getState().startTemplate(official!, { marketTitle: 'Open Artifacts' });
    assert.deepEqual([page.getState().templateUse?.step, page.getState().templateUse?.marketTitle], ['start', 'Open Artifacts']);
    const [team] = galleryCards({ markets: [{ view: { official: false }, entries: [entry('deck')] }], sites: [], locals: [] });
    page.getState().startTemplate(team!);
    assert.deepEqual([page.getState().templateUse?.step, page.getState().templateUse?.marketTitle], ['confirm', null]);
    page.getState().endTemplate();
    assert.equal(page.getState().templateUse, null);
    page.getState().startTemplate(team!);
    const [clash] = galleryCards({ markets: [{ view: { official: false }, entries: [entry('deck', { standing: 'clash', local: { id: 'deck', version: null, scope: 'user' } })] }], sites: [], locals: [] });
    page.getState().startTemplate(clash!);
    assert.deepEqual([page.getState().gallery, page.getState().templateUse], ['deck@team', null]);
    const before = page.getState().templateChanges;
    page.getState().templatesChanged();
    assert.equal(page.getState().templateChanges, before + 1);
  });

  it('an installed one opens its start form', async () => {
    const { page, made } = make(() => [tile]);
    await page.getState().reload();
    const [installed] = galleryCards({ markets: [{ view: { official: true }, entries: [deckEntry({ standing: 'installed', local: { id: 'deck', version: '1.0.0', scope: 'installed' } })] }], sites: [], locals: [] });
    page.getState().startTemplate(installed!);
    assert.equal(page.getState().starting?.id, 'deck');
    assert.equal(page.getState().startFill, null);
    assert.equal(made.length, 0);
  });

  it('after an install: made at once with what was filled in when the installed type asks the same, else its form with what still applies', async () => {
    let listed: TypeTile[] = [];
    const { page, made, lists } = make(() => listed);
    await page.getState().reload();
    const view = startFormView(entryTile(deckEntry()), 'en');
    const state = { ...initialStartForm(view), values: { topic: 'Rivers' } };
    listed = [tile];
    await page.getState().startInstalled('deck', { view, state, request: 'The prompt shown.' });
    assert.deepEqual(made, [{ type: { id: 'deck', title: 'Deck' }, start: { values: { topic: 'Rivers' }, request: 'The prompt shown.' } }], 'with the prompt the form showed');
    assert.equal(page.getState().starting, null);

    listed = [{ ...tile, inputs: [...tile.inputs!, { id: 'audience', label: 'Audience', type: 'text', required: true }] }];
    await page.getState().startInstalled('deck', { view, state, request: 'The prompt shown.' });
    assert.equal(made.length, 1, 'it asks more: not made');
    assert.equal(page.getState().starting?.id, 'deck');
    assert.deepEqual(page.getState().startFill?.values, { topic: 'Rivers', audience: '' });
    page.getState().endStart();
    assert.deepEqual([page.getState().starting, page.getState().startFill], [null, null]);

    // A template that asks for nothing is made with the prompt too: it says the language and what the person typed.
    listed = [{ ...tile, inputs: [], templates: [] }];
    const bare = startFormView(listed[0]!, 'en');
    await page.getState().startInstalled('deck', { view: bare, state: { ...initialStartForm(bare), note: 'About rivers' }, request: 'The prompt shown.' });
    assert.deepEqual(made.pop(), { type: { id: 'deck', title: 'Deck' }, start: { values: {}, request: 'The prompt shown.' } });

    // The library lists it a moment late: it is read again, a few times at most.
    listed = [];
    const before = lists();
    await page.getState().startInstalled('deck', { view, state, request: 'The prompt shown.' });
    assert.equal(lists() - before, 3);
    assert.deepEqual(made[1], { type: { id: 'deck', title: 'deck' }, start: { values: { topic: 'Rivers' }, request: 'The prompt shown.' } }, 'never listed: made with what was filled in');
  });
});

describe('gallery routes, words and CSS', () => {
  it('every marketplace route is in the settings routes, so each host forwards it', () => {
    const market = Object.values(LIBRARY_ROUTES).filter((route) => route.startsWith('marketplaces'));
    assert.equal(market.length, 7);
    for (const route of market) assert.ok(route in SETTINGS_ROUTES, route);
    assert.equal(SETTINGS_ROUTES['marketplaces.image'], 'GET');
    assert.equal(SETTINGS_ROUTES['marketplaces.add'], 'POST');
  });

  it('has its words in every language, with the same placeholders, in the page’s words', () => {
    const holes = (text: string) => [...text.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();
    for (const [key, text] of Object.entries(GALLERY_ZH)) {
      const english = (GALLERY_EN as Record<string, string>)[key];
      const portuguese = (GALLERY_PT_BR as Record<string, string>)[key];
      assert.ok(english && portuguese, key);
      assert.deepEqual(holes(english), holes(text), key);
      assert.deepEqual(holes(portuguese), holes(text), key);
      assert.equal((zh as Record<string, string>)[key], text, key);
      assert.equal((en as Record<string, string>)[key], english, key);
      assert.equal((ptBR as Record<string, string>)[key], portuguese, key);
    }
    assert.deepEqual(Object.keys(GALLERY_EN).sort(), Object.keys(GALLERY_ZH).sort());
    assert.deepEqual(Object.keys(GALLERY_PT_BR).sort(), Object.keys(GALLERY_ZH).sort());
  });

  it('styles every gallery class the view draws', () => {
    const GALLERY = fileURLToPath(new URL('../src/gallery', import.meta.url));
    const used = new Set<string>();
    for (const name of readdirSync(GALLERY).filter((n) => n.endsWith('.tsx'))) {
      const text = readFileSync(join(GALLERY, name), 'utf8');
      for (const m of text.matchAll(/className=(?:"([^"]*)"|\{([^}]*)\})/g)) {
        for (const c of (m[1] ?? m[2] ?? '').matchAll(/oa-g[a-z-]+/g)) used.add(c[0]);
      }
    }
    assert.ok(used.size > 20, `only ${used.size} classes found`);
    const missing = [...used].filter((c) => !new RegExp(`\\.${c}(?![a-z-])`).test(PAGE_CSS));
    assert.deepEqual(missing, []);
    assert.match(PAGE_CSS, /\.oa-tile\[data-browse=true\]/);
  });
});
