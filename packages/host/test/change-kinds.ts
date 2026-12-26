/**
 * Every kind of change to an artifact's files that a linked computer carries, as a page or an agent makes it, for the
 * tests of both hosts that each one gives the artifact a new change number (`rooms.test.ts`, `page-frames.test.ts` and
 * the Cloudflare rooms' `change-numbers.test.ts`). A kind that is missing here is one nobody checks: a change without a
 * number is never seen by a computer that syncs from time to time.
 */

import assert from 'node:assert/strict';

type Json = Record<string, any>;

/** An artifact of a real room, as its owner's page and agent reach it. */
export interface ChangeSite {
  /** A request of the page, relative to its address: `body` as JSON, or `bytes`; its JSON answer. */
  page(route: string, sent?: { body?: unknown; bytes?: Uint8Array; type?: string }): Promise<Json>;
  /** An action of the artifact, as `link.call` and the agent tools run it. */
  action(name: string, args: Json): Promise<Json>;
  /** The artifact's number and when it got it. */
  number(): Promise<{ change: number; at: string }>;
  /** Its travelling files: path → etag (`link.manifest`). */
  files(): Promise<Record<string, string>>;
  /** When the newest of its travelling files was written, ms. */
  newest(paths: string[]): number;
}

export interface ChangeKind {
  what: string;
  run(site: ChangeSite, memo: Json): Promise<unknown>;
}

const note = { type: 'note', x: 0, y: 0, text: 'Hi', color: 'yellow' };
/** One transparent pixel, and `byte` after its end: each its own file. */
const png = (byte: number): Uint8Array =>
  new Uint8Array([...Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64'), byte]);

/** What every type of the type server has: comments, uploads, and the agent's answers to comments. */
const shared = (anchor: string): ChangeKind[] => [
  {
    what: 'a comment',
    async run(site, memo) {
      memo.thread = (await site.page('_api/comments/create', { body: { input: { anchor, label: 'Note', text: 'Looks good' } } })).thread.id;
    },
  },
  { what: 'a reply', run: (site, memo) => site.page('_api/comments/reply', { body: { threadId: memo.thread, text: 'Thanks' } }) },
  { what: 'a resolved comment', run: (site, memo) => site.page('_api/comments/resolve', { body: { threadId: memo.thread, resolved: true } }) },
  { what: "an agent's reopening", run: (site, memo) => site.action('open-artifacts.comments.resolve', { thread_id: memo.thread, reopen: true }) },
  { what: 'a removed comment', run: (site, memo) => site.page('_api/comments/remove', { body: { threadId: memo.thread } }) },
  { what: 'an upload', run: (site) => site.page('_api/assets?name=a.png', { bytes: png(1), type: 'image/png' }) },
];

/** By type: what is there at first, and what changes it. */
export const TYPE_CHANGES: Record<string, { files: Record<string, string>; kinds: ChangeKind[] }> = {
  whiteboard: {
    files: { 'db/board/meta.json': JSON.stringify({ v: 1, title: 'Board', order: [] }) },
    kinds: [
      { what: 'an element drawn', run: (site) => site.page('_api/db/write', { body: { client: 'p', writes: [{ op: 'set', path: 'elements/e1', data: note }] } }) },
      { what: 'an element deleted', run: (site) => site.page('_api/db/write', { body: { client: 'p', writes: [{ op: 'delete', path: 'elements/e1' }] } }) },
      { what: "an agent's document", run: (site) => site.action('open-artifacts.db.write', { writes: [{ op: 'set', path: 'elements/a1', data: note }] }) },
      { what: "an agent's deletion", run: (site) => site.action('open-artifacts.db.write', { writes: [{ op: 'delete', path: 'elements/a1' }] }) },
      ...shared('{"element":"n1"}'),
    ],
  },
  design: {
    files: { 'project/index.dc.html': '<!doctype html><title>Poster</title><p>One</p>' },
    kinds: [
      { what: 'a page edit', run: (site) => site.page('_api/publish', { body: { client: 'p', files: { 'project/index.dc.html': { content: '<!doctype html><title>Poster</title><p>Two</p>' } } } }) },
      { what: 'a new file', run: (site) => site.page('_api/publish', { body: { client: 'p', files: { 'project/more/extra.dc.html': { content: '<p>New</p>' } } } }) },
      { what: 'a deleted file', run: (site) => site.page('_api/publish', { body: { client: 'p', files: { 'project/more/extra.dc.html': null } } }) },
      ...shared('{"file":"project/index.dc.html"}'),
    ],
  },
  docs: {
    files: {},
    kinds: [
      {
        what: "an agent's doc",
        async run(site) {
          // Opening it makes the empty doc.
          await site.page('_api/doc/session', { body: { client: 'p' } });
          const made = await site.action('create', { call: { name: 'Changing', doc: { markdown: '# Plan\n\nGoals for the quarter.' } } });
          assert.equal(made.ok, true, JSON.stringify(made));
        },
      },
      {
        what: "a person's text",
        async run(site, memo) {
          const session = await site.page('_api/doc/session', { body: { client: 'p' } });
          const file = session.project.files[0];
          memo.tab = file.id;
          const { rev } = await site.page('_api/doc/read', { body: { tab: file.id } });
          const answer = await site.page('_api/doc/call', {
            body: { client: 'p', sess: session.sess, opId: 'op-1', member: { verb: 'update', ref: { object: 'node', id: file.content.id }, payload: { ifRev: rev, ops: [{ op: 'insert', target: { kind: 'root' }, ids: { from: `${session.sess}.${session.next}`, count: 20 }, source: { markdown: 'A line.' } }] } } },
          });
          assert.equal(answer.verdict, 'allow', JSON.stringify(answer));
        },
      },
      { what: 'an imported tab', run: (site) => site.page('_api/doc/import?name=Notes.md', { bytes: new TextEncoder().encode('# Notes\n\nHello.\n'), type: 'text/markdown' }) },
      { what: 'an upload', run: (site) => site.page('_api/assets?name=a.png', { bytes: png(2), type: 'image/png' }) },
    ],
  },
  sheets: {
    files: { 'sheet/sheet.json': JSON.stringify({ id: '3eed6cf3-9aec-4b54-afb6-9f7f92b6ab01', createdAt: '2026-11-21T03:05:30.647Z', title: 'Numbers' }) },
    kinds: [
      { what: "an agent's cells", run: async (site) => site.action('update', { payload: { kind: 'applyEdits', base: (await site.action('read', { payload: { kind: 'readSheets' } })).revision, edits: [{ kind: 'writeCells', sheet: 'Sheet1', topLeft: 'A1', rows: [['Rent', 1200]] }] } }) },
      {
        what: "a person's cell",
        async run(site) {
          const load = await site.page('_api/sheet/read', { body: { kind: 'load' } });
          const insert = load.ops.find((op: Json) => op.kind === 'insertSheet');
          const rows = load.ops.find((op: Json) => op.kind === 'insertRows').rows;
          const columns = load.ops.find((op: Json) => op.kind === 'insertColumns').columns;
          const cell = { r: `${rows.base}.0`, c: `${columns.base}.1`, input: { kind: 'number', value: 1300 } };
          const saved = await site.page('_api/sheet/send', { body: { opId: 'page-1', v: load.v, base: load.revision, ops: [{ kind: 'setCells', sheetId: insert.sheetId, cells: [cell] }] } });
          assert.equal(saved.kind, 'saved', JSON.stringify(saved));
        },
      },
    ],
  },
};

const cap = async (site: ChangeSite, name: string, method: string, args: Json, shell = false): Promise<Json> => {
  const answer = await site.page('api/frame/cap', { body: { cap: name, method, args: [args], ...(shell ? { shell: true } : {}) } });
  assert.equal(answer.error, undefined, `${name}.${method}: ${JSON.stringify(answer.error)}`);
  return answer.result as Json;
};

/** A page artifact's (the frame engine). It declares `db`, `assets`, `artifact` and `comments`. */
export const PAGE_CHANGES: ChangeKind[] = [
  { what: "a page's document", run: (site) => cap(site, 'db', 'set', { path: 'votes/one', data: { n: 1 } }) },
  { what: "a page's deleted document", run: (site) => cap(site, 'db', 'delete', { path: 'votes/one' }) },
  { what: "an agent's document", run: (site) => site.action('open-artifacts.db.write', { writes: [{ op: 'set', path: 'votes/two', data: { n: 2 } }] }) },
  {
    what: 'a comment',
    async run(site, memo) {
      memo.thread = (await cap(site, 'comments', 'create', { anchor: { at: 1 }, text: 'Looks good' }, true)).threadId;
    },
  },
  { what: 'a reply', run: (site, memo) => cap(site, 'comments', 'reply', { threadId: memo.thread, text: 'Thanks' }, true) },
  { what: "an agent's reply", run: (site, memo) => site.action('open-artifacts.comments.reply', { thread_id: memo.thread, text: 'Done', resolve: true }) },
  { what: 'an upload', run: (site) => site.page('api/frame/upload?type=image/png', { bytes: png(3), type: 'image/png' }) },
  { what: 'the page published by itself', run: (site) => cap(site, 'artifact', 'publish', { html: '<!doctype html><title>Poll</title><p>Two</p>' }) },
];

const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));

/** Runs one kind of change and waits until the artifact has a new number that was given after all of it was written. */
export async function assertNumbered(site: ChangeSite, kind: ChangeKind, memo: Json, timeoutMs = 6000): Promise<void> {
  const before = await site.number();
  const files = await site.files();
  await kind.run(site, memo);
  const end = Date.now() + timeoutMs;
  for (;;) {
    const now = await site.files();
    const { change, at } = await site.number();
    // A millisecond or two: the number's clock counts whole ones.
    const settled = change > before.change && Date.parse(at) + 2 >= site.newest(Object.keys(now));
    if (settled && JSON.stringify(now) !== JSON.stringify(files)) return;
    if (Date.now() > end) {
      assert.notDeepEqual(now, files, `${kind.what}: nothing that travels changed, so this checks nothing`);
      assert.fail(`${kind.what}: no number after it (had ${before.change} of ${before.at}, has ${change} of ${at}; the newest file is of ${new Date(site.newest(Object.keys(now))).toISOString()})`);
    }
    await sleep(20);
  }
}

/** Nothing more changes: no number is given for `ms`. */
export async function assertQuiet(site: ChangeSite, ms = 1300): Promise<void> {
  // What is on its way for the last change comes first: a page's grouped report takes up to a second.
  await sleep(ms);
  const { change } = await site.number();
  await sleep(ms);
  assert.equal((await site.number()).change, change, 'no number without a change');
}
