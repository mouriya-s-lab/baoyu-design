/**
 * A Doc and a Sheet as local copies in a whole daemon: their own type servers, in processes of their own as built into
 * `artifact-types/`, join and write them, and pages are open meanwhile. The site is {@link FakeHost}, which writes them
 * through the real stores.
 */

import { tempDir, until } from './helpers.ts';
import assert from 'node:assert/strict';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { REPLICA_ROUTES, artifactUrl, type DaemonState, type ReplicaStatus, type ReplicaSyncResult } from '@openartifactsai/protocol';
import { CommentStore } from '@openartifactsai/server-sdk/comments';
import { api, readDaemon } from '../src/client.ts';
import { startDaemon, type Daemon } from '../src/daemon.ts';
import { FakeHost } from './fake-host.ts';
import { BUDGET, addParagraph, cells, newDoc, paragraphs, renameDoc, reword, tabsOf, writeCells } from './store-kit.ts';

let host: FakeHost;
let daemon: Daemon;
let state: DaemonState;

before(async () => {
  host = await new FakeHost().start();
  host.stores = true;
  const shellDir = tempDir('open-artifacts-shell-');
  daemon = await startDaemon({ port: 0, quiet: true, shellDir, homeDir: `${shellDir}/no-home`, browse: () => true });
  state = (await readDaemon())!;
  const tokens = host.connect('computer');
  daemon.link.remotes.set('dev', {
    host: host.url, user: tokens.user, accessToken: tokens.access_token, refreshToken: tokens.refresh_token,
    expiresAt: new Date(Date.now() + 3_600_000).toISOString(), lastEventId: null, addedAt: new Date().toISOString(),
  });
});
after(async () => {
  await daemon?.close();
  host?.close();
});

const call = <T>(name: string, body?: unknown, query?: Record<string, string>): Promise<T> => api<T>(state, name, body, query ? { query } : {});
const sync = (id: string, answers?: unknown): Promise<ReplicaSyncResult> => call(REPLICA_ROUTES.sync, { id, ...(answers ? { answers } : {}) });
const rootOf = (id: string): string => daemon.store.require(id).root;

async function publish(type: string, title: string, write: (root: string) => void): Promise<string> {
  const record = daemon.store.create({ type, title, root: tempDir('open-artifacts-copy-') });
  write(record.root);
  await daemon.link.publish(record, 'dev');
  assert.equal((await sync(record.id)).status.mode, 'local');
  return record.id;
}

/** An open page of the artifact: what it hears, and its requests. */
class Page {
  readonly heard: Record<string, any>[] = [];
  private readonly url: string;
  private readonly abort = new AbortController();

  private constructor(url: string) {
    this.url = url;
  }

  static async open(id: string, client: string): Promise<Page> {
    const { page } = await call<{ page: string }>('artifacts.open', { id, host: false });
    const made = new Page(page);
    const events = await fetch(new URL(`_api/events?client=${client}`, page), { signal: made.abort.signal });
    assert.equal(events.status, 200);
    void made.read(events).catch(() => undefined);
    return made;
  }

  private async read(events: Response): Promise<void> {
    let text = '';
    const reader = events.body!.getReader();
    for (let next = await reader.read(); !next.done; next = await reader.read()) {
      text += Buffer.from(next.value).toString('utf8');
      const parts = text.split('\n\n');
      text = parts.pop()!;
      for (const part of parts) {
        const event = /^event: (.*)$/m.exec(part)?.[1];
        const data = part.split('\n').filter((line) => line.startsWith('data: ')).map((line) => line.slice(6)).join('\n');
        if (event && data) this.heard.push({ event, ...(JSON.parse(data) as object) });
      }
    }
  }

  async post<T>(route: string, body: unknown): Promise<T> {
    const url = new URL(`_api/${route}`, this.url);
    const answer = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', origin: url.origin }, body: JSON.stringify(body) });
    assert.equal(answer.status, 200, `${route}: ${await answer.clone().text()}`);
    return (await answer.json()) as T;
  }

  close(): void {
    this.abort.abort();
  }
}

test('a doc: its open page shows what came with a sync, and the person goes on writing', { timeout: 60_000 }, async () => {
  const id = await publish('docs', 'Plan', (root) => newDoc(root, 'Plan', '# Plan\n\nHire two people.\n\nStart in May.'));
  assert.equal((await call<ReplicaStatus>(REPLICA_ROUTES.status, undefined, { id })).localRefusal, null);
  const page = await Page.open(id, 'page-a');
  const session = await page.post<{ sess: string; next: number; project: { files: { content: { id: string } }[] } }>('doc/session', { client: 'page-a' });
  const { root } = daemon.store.require(id);
  const tab = Object.keys((JSON.parse(host.text(id, 'doc/doc.json')!) as { tabs: object }).tabs)[0]!;
  const { doc: shown } = await page.post<{ doc: { rev: number; blocks: { inline: { id: string; text: string }[] }[] } }>('doc/read', { tab });

  // The person types here while an agent of someone else changes the doc on the site.
  const type = async (block: number, text: string): Promise<void> => {
    // A run of characters has the id of its first one.
    const run = shown.blocks[block]!.inline.at(-1)!;
    const [base, first] = run.id.split('.') as [string, string];
    const last = `${base}.${Number(first) + run.text.length - 1}`;
    const member = {
      verb: 'update',
      ref: { object: 'node', id: session.project.files[0]!.content.id },
      payload: { ifRev: shown.rev, ops: [{ op: 'insert', target: { kind: 'chars', range: [last, last] }, ids: { from: `${session.sess}.${session.next}`, count: text.length }, with: { as: 'text', from: { kind: 'inline', content: text } } }] },
    };
    session.next += text.length;
    const answer = await page.post<{ verdict: string }>('doc/call', { client: 'page-a', sess: session.sess, opId: `k${session.next}`, member });
    assert.equal(answer.verdict, 'allow', JSON.stringify(answer));
  };
  await type(1, ' Soon');
  await host.onSite(id, (there) => reword(there, 'May', 'June'), 'agent:helper');
  await host.onSite(id, (there) => addParagraph(there, 'Written there.'), 'agent:helper');
  page.heard.length = 0;
  const done = await sync(id);
  assert.deepEqual([done.status.state, done.status.error, done.status.conflicts], ['synced', null, []]);
  assert.deepEqual(paragraphs(root), ['Plan', 'Hire two people. Soon', 'Start in June.', 'Written there.']);
  await until(() => page.heard.some((frame) => frame.event === 'doc' && frame.kind === 'tab' && frame.tab === tab));
  // The tab as the page knew it before the sync is still one to type into.
  await type(0, ' B');
  assert.equal(paragraphs(root)[0], 'Plan B');
  const again = await sync(id);
  assert.deepEqual([again.status.state, again.status.changes], ['synced', 0]);
  await host.onSite(id, (there) => assert.deepEqual(paragraphs(there), ['Plan B', 'Hire two people. Soon', 'Start in June.', 'Written there.']));
  page.close();
});

test('an agent’s change on the site is nobody’s here', { timeout: 60_000 }, async () => {
  const id = await publish('docs', 'Notes', (root) => newDoc(root, 'Notes', 'One.'));
  const page = await Page.open(id, 'page-b');
  await host.onSite(id, (there) => addParagraph(there, 'By an agent.'), 'agent:helper');
  assert.equal((await sync(id)).status.state, 'synced');
  await until(() => page.heard.some((frame) => frame.event === 'doc' && frame.kind === 'tab'));
  assert.equal(paragraphs(rootOf(id)).at(-1), 'By an agent.');
  assert.deepEqual(daemon.store.require(id).userEdits ?? {}, {});
  page.close();
});

test('a workbook: its open page hears of the edits; a conflict is asked in cells and answered', { timeout: 60_000 }, async () => {
  const id = await publish('sheets', 'Budget', (root) => writeCells(root, 'A1', [['Item', 'Cost'], ['Rent', 1200], ['Food', 300]], 'Budget'));
  const page = await Page.open(id, 'page-c');
  const { root } = daemon.store.require(id);
  await host.onSite(id, (there) => writeCells(there, 'A4', [['Tea', 20]]));
  assert.equal((await sync(id)).status.state, 'synced');
  // Nothing was written here, so the page gets the one edit that came.
  await until(() => page.heard.some((frame) => frame.event === 'sheet' && frame.phase === 'edit'));
  assert.deepEqual(cells(root), { ...BUDGET, A4: 'Tea', B4: 20 });

  writeCells(root, 'B2', [[1300]]);
  await host.onSite(id, (there) => writeCells(there, 'B2', [[1400]]));
  const { status } = await sync(id);
  assert.deepEqual([status.state, status.conflicts.map(({ label, offers }) => [label, offers])], ['conflict', [['Sheet1!B2', ['mine', 'site']]]]);
  const version = (side: string): Promise<{ text: string }> => call(REPLICA_ROUTES.version, undefined, { id, path: status.conflicts[0]!.path, side });
  assert.deepEqual([(await version('base')).text, (await version('local')).text, (await version('site')).text], ['1200', '1300', '1400']);
  assert.equal((await sync(id, [{ path: 'all', use: 'mine' }])).status.state, 'synced');
  assert.equal(cells(root).B2, 1300);
  await host.onSite(id, (there) => assert.equal(cells(there).B2, 1300));
  page.close();
});

test('its type server stopped before a sync: it is started again, and a page opened then has everything', { timeout: 60_000 }, async () => {
  const id = await publish('sheets', 'Stopped', (root) => writeCells(root, 'A1', [['Item']], 'Stopped'));
  writeCells(rootOf(id), 'A2', [['Here']]);
  await host.onSite(id, (there) => writeCells(there, 'A3', [['There']]));
  daemon.servers.stop('sheets');
  const { status } = await sync(id);
  assert.deepEqual([status.state, status.error], ['synced', null]);
  assert.deepEqual(cells(rootOf(id)), { A1: 'Item', A2: 'Here', A3: 'There' });
  const page = await Page.open(id, 'page-d');
  const read = await page.post<object>('sheet/read', { kind: 'load' });
  for (const word of ['Item', 'Here', 'There']) assert.ok(JSON.stringify(read).includes(word), word);
  page.close();
});

test('an agent works on a published doc as on any other: import, comment, export and a new name, and all of it travels', { timeout: 60_000 }, async () => {
  const id = await publish('docs', 'Agent', (root) => newDoc(root, 'Agent', 'First.'));
  const tool = async (name: string, args: Record<string, unknown>): Promise<Record<string, any>> => {
    const answer = await call<{ isError?: boolean }>('tools.call', { name, arguments: { url: artifactUrl(id), ...args }, caller: { harness: 'claude-code', session: 'copy-agent' } });
    assert.ok(!answer.isError, JSON.stringify(answer));
    return answer as Record<string, any>;
  };
  const file = join(tempDir('open-artifacts-import-'), 'more.md');
  writeFileSync(file, '# More\n\nFrom a file.');
  await tool('Artifact', { action: 'call', name: 'import', args: { file } });
  new CommentStore(rootOf(id)).create({ text: 'Is this all?' });
  await host.onSite(id, (there) => void new CommentStore(there).create({ text: 'More, please.' }));
  await renameDoc(rootOf(id), 'Agents');
  const done = await sync(id);
  assert.deepEqual([done.status.state, done.status.error], ['synced', null]);
  for (const comments of [host.text(id, 'comments.json')!, JSON.stringify(await tool('ArtifactComments', { action: 'read' }))]) for (const text of ['Is this all?', 'More, please.']) assert.ok(comments.includes(text), comments);
  await host.onSite(id, (there) => assert.ok(tabsOf(there).includes('more'), JSON.stringify(tabsOf(there))));
  await until(() => daemon.store.require(id).title === 'Agents');
  await host.onSite(id, (there) => reword(there, 'First', 'Second'), 'agent:helper');
  await sync(id);
  assert.match(JSON.stringify(await tool('Artifact', { action: 'call', name: 'export', args: { format: 'markdown' } })), /Second\.[^]*From a file\./);
});

test('a computer that never had it: brought here by its address as a copy, and written in', { timeout: 60_000 }, async () => {
  const id = await publish('docs', 'Elsewhere', (root) => newDoc(root, 'Elsewhere', 'From the first computer.'));
  daemon.store.update(id, { remote: null });
  rmSync(rootOf(id), { recursive: true });
  daemon.store.remove(id);
  const pulled = await call<{ created: boolean }>(REPLICA_ROUTES.pull, { link: `${host.url}/a/${id}` });
  assert.equal(pulled.created, true, JSON.stringify(pulled));
  await addParagraph(rootOf(id), 'From the second.');
  assert.deepEqual([(await sync(id)).status.state, daemon.store.require(id).remote?.mode], ['synced', 'local']);
  await host.onSite(id, (there) => assert.deepEqual(paragraphs(there), ['From the first computer.', 'From the second.']));
});
