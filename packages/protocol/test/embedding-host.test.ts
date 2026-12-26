import assert from 'node:assert/strict';
import { test } from 'node:test';
import { hostBases, hostMarketplaces, hostPlace, hostRefusal, hostTemplate, readEmbeddingHost, type AdmissionSubject, type EmbeddingHost } from '../src/index.ts';

const host = (more: Partial<EmbeddingHost> = {}): EmbeddingHost => ({ schema: 1, harness: 'my-app', title: 'My App', ...more });
const subject = (more: Partial<AdmissionSubject> = {}): AdmissionSubject => ({ id: 'brief', scope: 'installed', base: ['docs'], scripts: false, ...more });
const problems = (raw: unknown): string => readEmbeddingHost(raw).problems.join('\n');

test('a full host file reads, and so does the smallest one', () => {
  const full = host({
    types: { builtins: ['slides', 'docs'], thirdParty: 'templates', local: false },
    marketplaces: { default: [{ name: 'my-app', source: '/opt/my-app/templates', agentInstall: true }, { name: 'open-artifacts' }], userAdded: false },
    preinstall: ['brief@my-app'],
    places: { templates: 'the Templates page of My App' },
  });
  assert.deepEqual(readEmbeddingHost(full), { host: full, problems: [] });
  assert.deepEqual(readEmbeddingHost({ schema: 1, harness: 'my-app' }).problems, []);
});

test('any slip is a problem and leaves no host: a limit is never dropped quietly', () => {
  for (const [raw, said] of [
    [null, /not an object/],
    [{ harness: 'my-app' }, /schema is 1/],
    [{ schema: 1, harness: 'My App' }, /harness is/],
    [{ ...host(), type: {} }, /^type is not a known field/m],
    [host({ types: { builtin: ['docs'] } as never }), /types\.builtin is not a known field/],
    [host({ types: { builtins: ['doc'] } }), /"doc" is not a built-in type/],
    [host({ types: { thirdParty: 'some' as never } }), /types\.thirdParty is one of/],
    [host({ marketplaces: { default: [{ name: 'my-app' }] } }), /source is owner\/repo/],
    [host({ marketplaces: { default: [{ name: 'a', source: 'o/r' }, { name: 'a', source: 'o/s' }] } }), /there twice/],
    [host({ marketplaces: { sameSourceOnly: 'yes' as never } }), /marketplaces\.sameSourceOnly is true or false/],
    [host({ preinstall: ['brief'] }), /not <template>@<marketplace>/],
    [host({ marketplaces: { default: [] }, preinstall: ['brief@open-artifacts'] }), /not in marketplaces\.default/],
    [host({ places: { templates: 'one\ntwo' } }), /places\.templates is one line/],
  ] as Array<[unknown, RegExp]>) {
    assert.match(problems(raw), said);
    assert.equal(readEmbeddingHost(raw).host, null);
  }
});

test('a marketplace source is checked when it is declared, not when the daemon starts', () => {
  const at = (source: string): string => problems(host({ marketplaces: { default: [{ name: 'my-app', source }] } }));
  for (const source of ['./templates', '../templates', '.', 'templates', '~other/templates', 'ftp://example.com/x', 'https://']) assert.match(at(source), /default\[0\]\.source is owner\/repo/, source);
  for (const source of ['/opt/my-app/templates', '~/templates', 'C:\\My App\\templates', 'D:/templates', 'owner/repo', 'owner/repo/folder#v2', 'https://example.com/marketplace.json']) assert.equal(at(source), '', source);
});

test('the official name cannot be given to another source', () => {
  assert.match(problems(host({ marketplaces: { default: [{ name: 'open-artifacts', source: 'my-app/templates' }] } })), /official marketplace's name/);
});

test('without a list the official marketplace is there as anywhere; an empty list has none', () => {
  assert.deepEqual(hostMarketplaces(host()).map((m) => m.name), ['open-artifacts']);
  assert.deepEqual(hostMarketplaces(host({ marketplaces: { default: [] } })), []);
});

test('no host, or a host that says nothing, refuses nothing', () => {
  for (const h of [null, host()]) {
    for (const s of [subject(), subject({ base: [] }), subject({ scope: 'user' }), subject({ id: 'page', scope: 'builtin', base: [] })]) assert.equal(hostRefusal(h, s), null);
  }
});

test('built-in types left out are refused; a template only when none of its bases is offered', () => {
  const h = host({ types: { builtins: ['docs', 'design'] } });
  assert.equal(hostRefusal(h, subject({ id: 'page', scope: 'builtin', base: [] }))?.code, 'builtin');
  assert.equal(hostRefusal(h, subject({ id: 'docs', scope: 'builtin', base: [] })), null);
  assert.equal(hostRefusal(h, subject({ base: ['page', 'docs'] })), null);
  assert.equal(hostRefusal(h, subject({ scope: 'user', base: ['page', 'docs'] })), null);
  assert.equal(hostRefusal(h, subject({ base: ['page', 'slides'] }))?.reason, 'brief makes page or slides artifacts, which My App does not offer.');
  // A base this runtime does not know is not one the app offers.
  assert.equal(hostRefusal(h, subject({ base: ['hologram'] }))?.code, 'base');
  assert.deepEqual(hostBases(h, ['page', 'docs', 'design']), ['docs', 'design']);
});

test('a template is given as the host offers it: its bases, and the start prompts that make one of them', () => {
  const h = host({ types: { builtins: ['docs', 'design'] } });
  const prompt = (id: string, base?: string) => ({ id, name: id, prompt: id, ...(base ? { base } : {}) });
  const both = { id: 'both', base: ['page', 'docs'], templates: [prompt('web', 'page'), prompt('text', 'docs'), prompt('any'), prompt('odd', 'hologram')] };
  assert.deepEqual(hostTemplate(h, both), { ...both, base: ['docs'], templates: [prompt('text', 'docs'), prompt('any'), prompt('odd', 'hologram')] });
  // As it is where nothing is left out, or nothing is left: it is refused then, and the list still says what it makes.
  for (const same of [{ ...both, base: ['docs'] }, { ...both, base: ['page'] }, { ...both, base: null }]) assert.equal(hostTemplate(h, same), same);
  assert.equal(hostTemplate(null, both), both);
  assert.equal(hostTemplate(host(), both), both);
});

test('an entry kept outside its marketplace is refused only where the app says so', () => {
  const only = host({ marketplaces: { sameSourceOnly: true } });
  assert.equal(hostRefusal(only, subject({ elsewhere: true }))?.code, 'source');
  assert.equal(hostRefusal(only, subject()), null);
  for (const h of [null, host(), host({ marketplaces: { sameSourceOnly: false } })]) assert.equal(hostRefusal(h, subject({ elsewhere: true })), null);
});

test('each third-party level, and code not known to be absent counts as code', () => {
  const at = (thirdParty: 'templates' | 'scriptless' | 'none', s: AdmissionSubject) => hostRefusal(host({ types: { thirdParty } }), s)?.code ?? null;
  assert.equal(at('templates', subject({ scripts: true })), null);
  assert.equal(at('templates', subject({ base: [] })), 'custom-type');
  assert.equal(at('scriptless', subject()), null);
  assert.equal(at('scriptless', subject({ scripts: true })), 'scripts');
  assert.equal(at('scriptless', subject({ scripts: undefined })), 'scripts');
  assert.equal(at('none', subject()), 'third-party');
  // It is about other people's work: the person's own types have their own switch.
  assert.equal(at('none', subject({ scope: 'user', base: [] })), null);
  for (const scope of ['user', 'project', 'extra'] as const) assert.equal(hostRefusal(host({ types: { local: false } }), subject({ scope }))?.code, 'local');
});

test('a place is what the host said, else that the app does not offer it', () => {
  assert.equal(hostPlace(null, 'templates'), null);
  assert.deepEqual(hostPlace(host({ places: { templates: 'the Templates page of My App' } }), 'templates'), { offered: true, text: 'the Templates page of My App' });
  assert.deepEqual(hostPlace(host(), 'sharing'), { offered: false, text: 'My App does not offer this.' });
});
