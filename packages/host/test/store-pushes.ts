/**
 * A doc's and a workbook's files that a computer joined at home and pushes in one atomic `link.files` request, for the
 * tests of both hosts (`link-stores.test.ts` and the Cloudflare rooms' `store-pushes.test.ts`). The computer's copy is
 * a second artifact of the same site here, which starts with the same files.
 */

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import type { StoreMergeRequest, StoreMergeResult } from '@openartifactsai/protocol';

type Json = Record<string, any>;
/** Files by path, as base64. */
type Files = Record<string, string>;

/** An artifact of a real room, as its owner's page, their agent and their linked computer reach it. */
export interface PushSite {
  id: string;
  /** A request of the page, relative to its address, or (from `/`) any path of the artifact's own host. */
  page(route: string, body?: unknown): Promise<{ status: number; body: Json }>;
  /** A page connects its event socket: what it has heard, as text. */
  connect(): Promise<() => string>;
  /** `POST link.<route>` of the owner's computer. */
  link(route: string, body: Json): Promise<{ status: number; body: Json }>;
  /** `GET link.files` of each file in `link.manifest`. */
  files(): Promise<Files>;
  /** The artifact's row in the catalog. */
  row(): Promise<{ title: string; change: number }>;
  /** The `artifact-touched` events of the site about it. */
  touched(): Json[];
}

export interface PushHost {
  /** An artifact of `type` with these files. */
  make(type: string, files: Files): Promise<PushSite>;
  merge(store: 'doc' | 'workbook', request: StoreMergeRequest): Promise<StoreMergeResult>;
  /** The computer that pushes (its Link token). */
  computer: { id: string; label: string };
  owner: string;
  /** Bytes of a workbook's log that the site does not take. */
  tooLargeLog: number;
}

export const b64 = (text: string): string => Buffer.from(text).toString('base64');
export const textOf = (content: string): string => Buffer.from(content, 'base64').toString('utf8');
const etag = (content: string | undefined): string | null => (content === undefined ? null : createHash('sha256').update(Buffer.from(content, 'base64')).digest('hex'));
const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));
async function until(check: () => boolean, what: string, ms = 5000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error(`timed out: ${what}`);
    await sleep(10);
  }
}
const ok = ({ status, body }: { status: number; body: Json }): Json => {
  assert.equal(status, 200, JSON.stringify(body));
  return body;
};
/** The files each copy keeps for itself. */
const isOwn = (path: string): boolean => /^doc\/(history\/|\.sessions\.json$)/.test(path);
const shared = async (site: PushSite): Promise<Files> => Object.fromEntries(Object.entries(await site.files()).filter(([path]) => !isOwn(path)));
/** What turns `from` into `to`. */
export const writesFrom = (from: Files, to: Files): Json[] => [...new Set([...Object.keys(from), ...Object.keys(to)])].filter((path) => from[path] !== to[path]).map((path) => ({ path, if_match: etag(from[path]), content: to[path] ?? null }));

/** What both kinds of store have in common here. */
interface Kind {
  type: string;
  store: 'doc' | 'workbook';
  dir: string;
  /** The file every change is in. */
  main(files: Files): string;
  /** Puts something in an artifact with nothing in it. */
  start(site: PushSite): Promise<Files>;
  /** The agent (`link.call`) writes a line. */
  write(site: PushSite, text: string): Promise<unknown>;
  /** A person at the page does. */
  type_(site: PushSite, text: string): Promise<unknown>;
  /** The files with another title. */
  titled(files: Files, title: string): Files;
  /** No valid store: its main file. */
  broken: string;
}

const act = async (site: PushSite, action: string, args: Json): Promise<Json> => ok(await site.link('call', { action, args }));
let typed = 0;

export const DOC: Kind = {
  type: 'docs',
  store: 'doc',
  dir: 'doc',
  main: (files) => Object.keys(files).find((path) => /^doc\/tabs\/[^/.]+\.json$/.test(path))!,
  async start(site) {
    ok(await site.page('_api/doc/session', { client: 'first' }));
    const made = await act(site, 'create', { call: { name: 'Plan', doc: { markdown: '# Plan\n\nHire two people.' } } });
    assert.equal(made.ok, true, JSON.stringify(made));
    return shared(site);
  },
  async write(site, text) {
    const tab = DOC.main(await site.files()).slice('doc/tabs/'.length, -'.json'.length);
    const done = await act(site, 'update', { call: { ref: { object: 'node', id: tab }, payload: { ops: [{ op: 'insert', target: { kind: 'root' }, side: 'end', with: { as: 'markdown', from: { kind: 'inline', content: text } } }] } } });
    assert.equal(done.ok, true, JSON.stringify(done));
  },
  async type_(site, text) {
    const session = ok(await site.page('_api/doc/session', { client: 'typing' }));
    const [file] = session.project.files;
    const { rev } = ok(await site.page('_api/doc/read', { tab: file.id }));
    const answer = ok(await site.page('_api/doc/call', { client: 'typing', sess: session.sess, opId: `typed-${++typed}`, member: { verb: 'update', ref: { object: 'node', id: file.content.id }, payload: { ifRev: rev, ops: [{ op: 'insert', target: { kind: 'root' }, ids: { from: `${session.sess}.${session.next}`, count: text.length + 4 }, source: { markdown: text } }] } } }));
    assert.equal(answer.verdict, 'allow', JSON.stringify(answer));
  },
  titled: (files, title) => ({ ...files, 'doc/doc.json': b64(JSON.stringify({ ...JSON.parse(textOf(files['doc/doc.json']!)), name: title })) }),
  broken: b64(JSON.stringify({ rev: 9, blocks: [] })),
};

let row = 5;
export const WORKBOOK: Kind = {
  type: 'sheets',
  store: 'workbook',
  dir: 'sheet',
  main: () => 'sheet/edits.jsonl',
  async start(site) {
    await WORKBOOK.write(site, 'Rent');
    return shared(site);
  },
  async write(site, text) {
    const { revision } = await act(site, 'read', { payload: { kind: 'readSheets' } });
    await act(site, 'update', { payload: { kind: 'applyEdits', base: revision, edits: [{ kind: 'writeCells', sheet: 'Sheet1', topLeft: `A${++row}`, rows: [[text]] }] } });
  },
  async type_(site, text) {
    const load = ok(await site.page('_api/sheet/read', { kind: 'load' }));
    const op = (kind: string): Json => load.ops.find((one: Json) => one.kind === kind);
    const cell = { r: `${op('insertRows').rows.base}.${++row}`, c: `${op('insertColumns').columns.base}.2`, input: { kind: 'text', value: text } };
    const saved = ok(await site.page('_api/sheet/send', { opId: `typed-${++typed}`, v: load.v, base: load.revision, ops: [{ kind: 'setCells', sheetId: op('insertSheet').sheetId, cells: [cell] }] }));
    assert.equal(saved.kind, 'saved', JSON.stringify(saved));
  },
  titled: (files, title) => ({ ...files, 'sheet/sheet.json': b64(JSON.stringify({ ...JSON.parse(textOf(files['sheet/sheet.json']!)), title })) }),
  broken: b64('{"revision":1,"v":1}\n'),
};

/** An artifact on the site and the computer's copy of it, the same until now. */
export async function pair(host: PushHost, kind: Kind): Promise<{ site: PushSite; home: PushSite; base: Files }> {
  const site = await host.make(kind.type, kind === WORKBOOK ? { 'sheet/sheet.json': b64(JSON.stringify({ id: '3eed6cf3-9aec-4b54-afb6-9f7f92b6ab01', createdAt: '2026-11-21T03:05:30.647Z', title: 'Plan' })) } : {});
  const base = await kind.start(site);
  return { site, home: await host.make(kind.type, base), base };
}

/** The two sides joined, and what the site lacks of it. */
export async function joined(host: PushHost, kind: Kind, { site, home, base }: { site: PushSite; home: PushSite; base: Files }): Promise<{ files: Files; writes: Json[] }> {
  const [mine, theirs] = (await Promise.all([home, site].map(shared))).map((files) => Object.fromEntries(Object.entries(files).filter(([path]) => path.startsWith(`${kind.dir}/`)))) as [Files, Files];
  const { files, conflicts } = await host.merge(kind.store, { base, mine, site: theirs });
  assert.deepEqual(conflicts, []);
  return { files, writes: writesFrom(theirs, files) };
}

export const push = (site: PushSite, writes: Json[], more: Json = { atomic: true }): Promise<{ status: number; body: Json }> => site.link('files', { writes, ...more });

/** The site once what was written by other means has its number: then only a push gives a new one. */
async function settled(site: PushSite): Promise<{ title: string; change: number }> {
  let last = await site.row();
  for (let quiet = 0; quiet < 3; ) {
    await sleep(100);
    const now = await site.row();
    quiet = now.change === last.change ? quiet + 1 : 0;
    last = now;
  }
  return last;
}

/** Runs `refuse`, and nothing is written, numbered or told. */
export async function untouched(site: PushSite, refuse: () => Promise<unknown>): Promise<void> {
  const files = await site.files();
  const before = await settled(site);
  const told = site.touched().length;
  await refuse();
  assert.deepEqual(await site.files(), files);
  assert.deepEqual(await settled(site), before);
  assert.equal(site.touched().length, told, 'nobody is told');
}

export interface PushCase {
  what: string;
  run(host: PushHost): Promise<void>;
}

const each = (what: string, run: (host: PushHost, kind: Kind) => Promise<void>): PushCase[] => [DOC, WORKBOOK].map((kind) => ({ what: `${kind.store}: ${what}`, run: (host) => run(host, kind) }));

export const STORE_PUSHES: PushCase[] = [
  ...each('what a computer joined arrives: the open page hears it, with its title, one number and one event', async (host, kind) => {
    const both = await pair(host, kind);
    const { site, home } = both;
    await kind.write(home, 'Written at home');
    await kind.write(site, 'Written on the site');
    const heard = await site.connect();
    const join = await joined(host, kind, both);
    const files = kind.titled(join.files, 'Plan B');
    const writes: Json[] = writesFrom(await shared(site), files).map((write) => ({ ...write, by: 'person' }));
    const before = await settled(site);
    const told = site.touched().length;

    const answer = ok(await push(site, writes));
    assert.deepEqual(answer.results, writes.map(({ path, content }) => ({ path, etag: etag(content) })));
    assert.equal(answer.refused, undefined);
    assert.equal(answer.title, 'Plan B');
    assert.equal(answer.change.from, before.change);
    assert.deepEqual(await shared(site), files);
    await until(() => heard().includes('Written at home') || (kind === DOC && heard().includes('"kind":"tab"')), 'the page hears it');
    // The page's own reports and the site's look at the folder come later: they bring no second number and no event.
    await sleep(1300);
    assert.deepEqual(await settled(site), { title: 'Plan B', change: answer.change.to });
    assert.deepEqual(site.touched().slice(told).map(({ author, paths, from, title }) => ({ author, paths, from, title })), [{ author: 'owner', paths: writes.map(({ path }) => path), from: host.computer.id, title: 'Plan B' }]);

    // The page writes on.
    await kind.type_(site, 'Typed after');
    const now = JSON.stringify(Object.values(await shared(site)).map(textOf));
    if (kind === WORKBOOK) for (const text of ['Written at home', 'Written on the site', 'Typed after']) assert.ok(now.includes(text), text);
  }),
  {
    what: 'doc: a version is the owner\'s when all of the doc\'s change is, else the agent\'s',
    async run(host) {
      const both = await pair(host, DOC);
      const { site, home } = both;
      const newest = async (): Promise<Json> => {
        const tab = DOC.main(await site.files()).slice('doc/tabs/'.length, -'.json'.length);
        const { by, user, name } = ok(await site.page('_api/doc/history', { tab })).versions[0];
        return { by, user, name };
      };
      await DOC.write(home, 'One');
      let { writes } = await joined(host, DOC, both);
      ok(await push(site, [...writes.map((write) => ({ ...write, by: 'person' })), { path: 'notes.txt', content: b64('by the agent'), if_match: null }]));
      assert.deepEqual(await newest(), { by: 'human', user: 'owner', name: host.owner });
      await DOC.write(home, 'Two');
      ({ writes } = await joined(host, DOC, both));
      ok(await push(site, writes));
      assert.equal((await newest()).by, 'agent');
      const index = Object.entries(await site.files()).find(([path]) => path.startsWith('doc/history/') && path.endsWith('/index.json'))![1];
      assert.ok(textOf(index).includes(host.computer.id), 'which agent');
    },
  },
  ...each('one if_match that is not met refuses all of it, of the store or beside it', async (host, kind) => {
    const both = await pair(host, kind);
    const { site, home } = both;
    ok(await push(site, [{ path: 'notes.txt', content: b64('one'), if_match: null }]));
    await kind.write(home, 'Written at home');
    const { writes } = await joined(host, kind, both);
    const notes = etag(b64('one'));
    await untouched(site, async () => {
      const beside = ok(await push(site, [...writes, { path: 'notes.txt', content: b64('two'), if_match: 'f'.repeat(64) }]));
      assert.equal(beside.refused, true);
      assert.equal(beside.change, undefined);
      assert.deepEqual(beside.results, [...writes.map(({ path, if_match }) => ({ path, etag: if_match })), { path: 'notes.txt', conflict: true, etag: notes }]);
    });
    await kind.write(site, 'Meanwhile');
    const now = await site.files();
    await untouched(site, async () => {
      const inside = ok(await push(site, [{ path: 'notes.txt', content: b64('two'), if_match: notes }, ...writes]));
      assert.equal(inside.refused, true);
      assert.deepEqual(inside.results[0], { path: 'notes.txt', etag: notes });
      const main = inside.results.find((result: Json) => result.path === kind.main(now));
      assert.deepEqual(main, { path: kind.main(now), conflict: true, etag: etag(now[kind.main(now)]) });
    });
  }),
  ...each('one request writes it with other files and deletes others', async (host, kind) => {
    const both = await pair(host, kind);
    const { site, home } = both;
    ok(await push(site, [{ path: 'old/notes.txt', content: b64('old'), if_match: null }]));
    await kind.write(home, 'Written at home');
    const { files, writes } = await joined(host, kind, both);
    const answer = ok(await push(site, [{ path: 'new/notes.txt', content: b64('new'), if_match: null }, ...writes, { path: 'old/notes.txt', content: null, if_match: etag(b64('old')) }]));
    assert.deepEqual(answer.results.at(-1), { path: 'old/notes.txt', etag: null });
    assert.deepEqual(await shared(site), { ...files, 'new/notes.txt': b64('new') });
  }),
  ...each('what the site cannot take is refused with why, and nothing of the request is written', async (host, kind) => {
    const { site, base } = await pair(host, kind);
    const main = kind.main(base);
    const beside = { path: 'notes.txt', content: b64('beside'), if_match: null };
    const refusal = async (writes: Json[], more?: Json): Promise<unknown[]> => {
      const { status, body } = await push(site, [beside, ...writes], more);
      assert.ok(body.message, JSON.stringify(body));
      return [status, body.code];
    };
    const change = { path: main, content: kind.broken, if_match: etag(base[main]) };
    await untouched(site, async () => {
      assert.deepEqual(await refusal([change]), [422, 'invalid_store']);
      assert.deepEqual(await refusal([{ ...change, content: base[main]! }], {}), [400, 'invalid_argument'], 'only an atomic request');
      assert.deepEqual(await refusal([{ path: main, content: base[main]! }]), [400, 'invalid_argument'], 'no if_match');
      assert.deepEqual(await refusal([{ ...change, content: '*' }]), [400, 'invalid_argument']);
      for (const path of ['doc/.sessions.json', 'doc/.Sessions.json', 'doc/history/a/1.json', 'doc/.write.lock', 'doc/.uploads.json', 'sheet/.write.lock', 'Doc/doc.json', kind.dir, `${kind.dir}/../x.json`, kind === DOC ? 'sheet/edits.jsonl' : 'doc/doc.json'])
        assert.deepEqual(await refusal([{ path, content: b64('{}'), if_match: null }]), [400, 'invalid_argument'], path);
    });
    const board = await host.make('whiteboard', { 'db/board/meta.json': b64('{"v":1,"title":"Board","order":[]}') });
    await untouched(board, async () => {
      const { status, body } = await push(board, [beside, { path: main, content: base[main]!, if_match: null }]);
      assert.deepEqual([status, body.code], [400, 'invalid_argument'], 'a type that keeps none');
    });
  }),
  {
    what: 'doc: one that its owner locked, or that would grow past its size, is refused',
    async run(host) {
      const both = await pair(host, DOC);
      const { site, home } = both;
      await DOC.write(home, 'Written at home');
      const { files, writes } = await joined(host, DOC, both);
      const main = DOC.main(files);
      const [block] = JSON.parse(textOf(files[main]!)).blocks;
      const large = b64(JSON.stringify({ rev: 9, blocks: Array.from({ length: 20_001 }, (_, i) => ({ ...block, id: `big.${i}`, inline: [] })) }));
      const beside = { path: 'notes.txt', content: b64('beside'), if_match: null };
      const refused = async (list: Json[]): Promise<unknown[]> => {
        const { status, body } = await push(site, [...list, beside]);
        return [status, body.code, !!body.message];
      };
      await untouched(site, async () => assert.deepEqual(await refused([{ path: main, content: large, if_match: writes.find(({ path }) => path === main)!.if_match }]), [413, 'too_large', true]));
      const session = ok(await site.page('_api/doc/session', { client: 'owner' }));
      const locked = ok(await site.page('_api/doc/call', { client: 'owner', sess: session.sess, opId: 'lock', member: { verb: 'update', ref: { object: 'project', id: session.project.id }, payload: { kind: 'patch', patch: [{ op: 'set', path: ['locked'], value: {} }] } } }));
      assert.equal(locked.verdict, 'allow', JSON.stringify(locked));
      const list = writes.map((write) => (write.path === 'doc/doc.json' ? null : write)).filter((write) => write !== null);
      await untouched(site, async () => assert.deepEqual(await refused(list), [423, 'locked', true]));
    },
  },
  {
    what: 'workbook: a log that takes back an edit of the site is refused, and so is one that is too large',
    async run(host) {
      const both = await pair(host, WORKBOOK);
      const { site, home, base } = both;
      await WORKBOOK.write(site, 'Written on the site');
      await WORKBOOK.write(home, 'Written at home');
      const path = 'sheet/edits.jsonl';
      const now = await site.files();
      await untouched(site, async () => {
        const { status, body } = await push(site, [{ path, content: (await home.files())[path]!, if_match: etag(now[path]) }]);
        assert.deepEqual([status, body.code], [422, 'invalid_store'], JSON.stringify(body));
        const large = Buffer.concat([Buffer.from(base[path]!, 'base64'), Buffer.alloc(host.tooLargeLog, 32)]).toString('base64');
        const { status: over, body: why } = await push(site, [{ path, content: large, if_match: etag(now[path]) }]);
        assert.deepEqual([over, why.code], [413, 'too_large'], JSON.stringify(why).slice(0, 300));
      });
    },
  },
  ...each('a page that writes while pushes come loses nothing, and neither does the computer', async (host, kind) => {
    const both = await pair(host, kind);
    const { site } = both;
    await site.connect();
    const said: string[] = [];
    let taken = 0;
    for (let round = 0; round < 12; round++) {
      await kind.write(both.home, `home ${round};`);
      const { files, writes } = await joined(host, kind, both);
      assert.ok(writes.length > 0);
      const [answer] = await Promise.all([push(site, writes), sleep(round % 4).then(() => kind.type_(site, `page ${round};`))]);
      said.push(`home ${round};`, `page ${round};`);
      if (!ok(answer).refused) {
        taken++;
        // The computer takes it too.
        both.base = files;
        both.home = await host.make(kind.type, files);
      }
    }
    const last = await joined(host, kind, both);
    if (last.writes.length) assert.equal(ok(await push(site, last.writes)).refused, undefined);
    assert.ok(taken > 0, 'some came through at once');
    const after = textOf((await site.files())[kind.main(last.files)]!);
    // A doc keeps each letter by itself.
    const letters = kind === DOC ? [...after.matchAll(/"ch":"([^"])"/g)].map(([, ch]) => ch).join('') : after;
    const words = kind === DOC && !letters ? after : letters;
    for (const text of said) assert.equal(words.split(text).length, 2, `${text} is there once`);
  }),
  {
    what: 'a page and a computer reach neither of the two actions by name',
    async run(host) {
      const both = await pair(host, DOC);
      const { site, base } = both;
      const main = DOC.main(base);
      const args = { files: [{ path: main, if_match: etag(base[main]), content: base[main] }], by: { id: 'owner', name: host.owner }, base, mine: base, site: base };
      await untouched(site, async () => {
        for (const name of ['open-artifacts.store.merge', 'open-artifacts.store.apply', 'open-artifact.store.merge', 'open-artifact.store.apply']) {
          const { status, body } = await site.link('call', { action: name, args });
          assert.deepEqual([status, body.code], [400, 'invalid_argument'], name);
          for (const route of [`/__open-artifacts/actions/${name}`, `/__open-artifact/actions/${name}`, `__open-artifacts/actions/${name}`, `_api/actions/${name}`, `_api/${name}`, `actions/${name}`]) {
            const answer = await site.page(route, { id: site.id, args });
            assert.ok(answer.status >= 400 && answer.status < 500, `${route}: ${answer.status}`);
          }
        }
      });
    },
  },
];
