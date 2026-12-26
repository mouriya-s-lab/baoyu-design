/**
 * What a template was started with last (last-start.ts): what is kept of a form and what never is, how it is read back,
 * the form it opens again, and the words it is known by.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { LAST_STARTS, lastStartForm, lastStartFrom, lastStartWords, readLastStarts, saveLastStart, type LastStart } from '../src/last-start.ts';
import { en, fill, zh as zhWords, type Key, type Translate } from '../src/i18n.ts';
import type { TypeTile } from '../src/library/routes.ts';
import { initialStartForm, startFormView, startTakes, type StartFormState } from '../src/start-form.ts';
import type { StartTarget } from '../src/start-target.ts';

const tile: TypeTile = {
  id: 'translate',
  title: 'Translate',
  description: 'Translates an article.',
  base: ['docs', 'html'],
  inputs: [
    { id: 'text', type: 'source', label: 'Original', required: true },
    { id: 'link', type: 'url', label: 'Where it was published' },
    { id: 'into', type: 'select', label: 'Translate into', options: ['Match my language', 'Simplified Chinese', 'English'], default: 'Match my language' },
    { id: 'tone', type: 'select', label: 'Tone', options: ['Plain', 'Formal'], default: 'Plain' },
    { id: 'notes', type: 'boolean', label: 'Translator’s notes' },
  ],
  templates: [
    { id: 'quick', name: 'Quick', prompt: 'Translate it.', base: 'docs' },
    { id: 'refined', name: 'Refined', prompt: 'Translate it in three passes.', base: 'docs' },
  ],
  i18n: { 'zh-CN': { templates: { refined: { name: '精翻' } }, inputs: { into: { options: { 'Simplified Chinese': '简体中文' } }, tone: { options: { Formal: '正式' } } } } },
} as TypeTile;
const view = startFormView(tile, 'en');
const zh = startFormView(tile, 'zh-CN');
const filled = (more: Partial<StartFormState> = {}, values: StartFormState['values'] = {}): StartFormState => {
  const state = initialStartForm(view);
  return { ...state, ...more, values: { ...state.values, ...values } };
};
const store = (kept: Record<string, string> = {}) => ({ kept, getItem: (key: string) => kept[key] ?? null, setItem: (key: string, value: string) => void (kept[key] = value) });
const app: StartTarget = { kind: 'app', id: 'profile:codex', label: 'Codex' } as StartTarget;

describe('what is kept of a start', () => {
  it('keeps the choices and who took it, never what was written, added or noted', () => {
    const file = new File(['secret file'], 'secret-name.md');
    const last = lastStartFrom(view, filled({ prompt: 'refined', base: 'docs', note: 'a private note', files: { text: [file] } }, { text: 'a private text', link: 'https://private.example', into: 'Simplified Chinese', notes: true }), app);
    assert.deepEqual(last, { target: 'profile:codex', app: 'Codex', prompt: 'refined', base: 'docs', values: { into: 'Simplified Chinese', tone: 'Plain', notes: true } });
    assert.doesNotMatch(JSON.stringify(last), /private|secret/);
  });

  it('names a session’s app but does not go back to the session; a copy and the conversation beside it name none', () => {
    const session = { kind: 'session', id: 'session:s1', label: 'Codex · Fix the build', app: 'Codex', name: 'Fix the build' } as StartTarget;
    assert.deepEqual([lastStartFrom(view, filled(), session).app, lastStartFrom(view, filled(), session).target], ['Codex', undefined]);
    const copy = lastStartFrom(view, filled(), { kind: 'copy', id: 'copy' } as StartTarget);
    assert.deepEqual([copy.app, copy.target], [undefined, 'copy']);
    const here = lastStartFrom(view, filled(), { kind: 'here', id: 'here' } as StartTarget);
    assert.deepEqual([here.app, here.target], [undefined, undefined]);
    assert.equal('app' in lastStartFrom(view, filled(), null), false);
  });

  it('keeps the form’s own language only where the type does not ask for it', () => {
    assert.equal(lastStartFrom(view, filled({ language: 'ja' }), app).language, undefined);
    const plain = startFormView({ ...tile, inputs: [tile.inputs![0]!] }, 'en');
    assert.equal(lastStartFrom(plain, { ...initialStartForm(plain), language: 'ja' }, app).language, 'ja');
  });

  it('is read back as it was, the one started last at the end, the oldest forgotten', () => {
    const storage = store();
    let all = readLastStarts(storage);
    assert.equal(all.size, 0);
    for (let i = 0; i < LAST_STARTS + 3; i++) all = saveLastStart(storage, all, String(i), { values: {} });
    all = saveLastStart(storage, all, '5', { app: 'Codex', values: { tone: 'Formal' } });
    const back = readLastStarts(storage);
    assert.deepEqual([...back], [...all]);
    assert.equal(back.size, LAST_STARTS);
    assert.equal(back.has('0'), false);
    assert.deepEqual([...back].at(-1), ['5', { app: 'Codex', values: { tone: 'Formal' } }]);
  });

  it('takes anything in the storage: what is not its own is left out, and no storage is no error', () => {
    const read = (text: string) => readLastStarts(store({ 'open-artifacts.last-start': text }));
    for (const text of ['', 'nope', 'null', '{"a":1}', '[1,null,["a"],["",{}],["b",7]]']) assert.equal(read(text).size, 0, text);
    assert.deepEqual([...read(JSON.stringify([['a', { app: 7, target: 'x'.repeat(300), language: 'toString', prompt: 'quick', values: { ok: 'yes', on: true, n: 3, o: {} } }]]))], [['a', { prompt: 'quick', values: { ok: 'yes', on: true } }]]);
    const refuses = { getItem: () => { throw new Error('blocked'); }, setItem: () => { throw new Error('full'); } };
    assert.equal(readLastStarts(refuses).size, 0);
    assert.equal(saveLastStart(refuses, new Map(), 'a', { values: {} }).size, 1);
    assert.equal(readLastStarts(null).size, 0);
  });
});

describe('starting it again', () => {
  const last: LastStart = { app: 'Codex', prompt: 'refined', base: 'html', values: { into: 'Simplified Chinese', tone: 'Formal', notes: true } };

  it('opens on the choices made last, with nothing written in', () => {
    const state = lastStartForm(view, last);
    assert.deepEqual([state.prompt, state.base, state.note, state.files], ['refined', 'html', '', {}]);
    assert.deepEqual(state.values, { text: '', link: '', into: 'Simplified Chinese', tone: 'Formal', notes: true });
  });

  it('drops what the type no longer offers', () => {
    const state = lastStartForm(view, { prompt: 'gone', base: 'slides', values: { into: 'Klingon', tone: true, notes: 'yes', text: 'never', other: 'x' } });
    assert.deepEqual(state, initialStartForm(view));
  });

  it('is known by what was picked other than the defaults, in the page’s language, else by the language it was made in', () => {
    assert.deepEqual(lastStartWords(view, last), ['Refined', 'Formal']);
    assert.deepEqual(lastStartWords(zh, last), ['精翻', '正式']);
    assert.deepEqual(lastStartWords(view, { values: { notes: true } }), ['Translator’s notes']);
    assert.deepEqual(lastStartWords(zh, { values: { into: 'Simplified Chinese' } }), ['简体中文']);
    assert.deepEqual(lastStartWords(view, { values: { into: 'Match my language' } }), [], 'left to the agent: nothing to say');
    const plain = startFormView({ ...tile, inputs: [tile.inputs![0]!] }, 'en');
    assert.deepEqual(lastStartWords(plain, { language: 'ja', values: {} }), ['日本語']);
    const words = (table: Record<Key, string>): Translate => (key, params) => fill(table[key], params);
    const withDefaultOn = startFormView(
      {
        ...tile,
        inputs: [...tile.inputs!, { id: 'intro', type: 'boolean', label: 'Opening overview', default: true }],
        i18n: { 'zh-CN': { ...tile.i18n!['zh-CN'], inputs: { ...tile.i18n!['zh-CN']!.inputs, intro: { label: '开头导读' } } } },
      },
      'en',
    );
    const withDefaultOnZh = startFormView(
      {
        ...tile,
        inputs: [...tile.inputs!, { id: 'intro', type: 'boolean', label: 'Opening overview', default: true }],
        i18n: { 'zh-CN': { ...tile.i18n!['zh-CN'], inputs: { ...tile.i18n!['zh-CN']!.inputs, intro: { label: '开头导读' } } } },
      },
      'zh-CN',
    );
    assert.deepEqual(lastStartWords(withDefaultOn, { values: { intro: true } }, 2, words(en)), []);
    assert.deepEqual(lastStartWords(withDefaultOn, { values: { intro: false } }, 2, words(en)), ['Opening overview: no']);
    assert.deepEqual(lastStartWords(withDefaultOn, { values: { intro: false } }), ['Opening overview: no']);
    assert.deepEqual(lastStartWords(withDefaultOnZh, { values: { intro: false } }, 2, words(zhWords)), ['开头导读：否']);
  });
});

it('what to give a template is the first thing its form opens on that is written, pasted or added', () => {
  assert.equal(startTakes(view), 'Original');
  assert.equal(startTakes(startFormView({ ...tile, inputs: tile.inputs!.slice(2) }, 'en')), '', 'choices only');
  assert.equal(startTakes(startFormView({ ...tile, inputs: [] }, 'en')), '');
});
