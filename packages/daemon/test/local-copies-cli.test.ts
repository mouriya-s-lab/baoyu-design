/**
 * `open-artifacts sync` and `open-artifacts pull` (`cli-sync.ts`): what they print, their exit codes and `--json`,
 * against a daemon with a stand-in for the service that syncs local copies (`local-copies-fake.ts`).
 */

import { tempDir } from './helpers.ts';
import { runTestCli, type CliRunResult } from './cli-helper.ts';
import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import { artifactUrl, type ReplicaConflict } from '@openartifactsai/protocol';
import { startDaemon, type Daemon } from '../src/daemon.ts';
import { CONFLICT, FakeReplicas, GONE, SITE, publishedCopy, siteUrl } from './local-copies-fake.ts';

let daemon: Daemon;
const replicas = new FakeReplicas();
const cli = (args: string[], env: Record<string, string> = {}): Promise<CliRunResult> => runTestCli(args, { env });

before(async () => {
  daemon = await startDaemon({ port: 0, quiet: true, shellDir: tempDir('open-artifacts-shell-'), homeDir: tempDir('open-artifacts-no-home-'), replicas });
  replicas.store = daemon.store;
});

beforeEach(() => {
  replicas.reset();
  for (const record of daemon.store.list()) daemon.store.update(record.id, { remote: null });
});

after(() => daemon.close());

test('sync without an artifact: every local copy, a line for each that had something to do', async () => {
  const none = await cli(['sync']);
  assert.deepEqual([none.code, none.stdout], [0, 'No artifact here is a local copy of a published one.\n']);

  const quiet = publishedCopy(daemon.store, 'Quiet');
  const live = publishedCopy(daemon.store, 'Live', { mode: 'live' });
  let run = await cli(['sync']);
  assert.deepEqual([run.code, run.stdout], [0, 'The local copy is up to date.\n']);

  const sent = publishedCopy(daemon.store, 'Sent');
  replicas.syncs = [];
  replicas.next.set(sent, { sent: ['index.html'] });
  run = await cli(['sync']);
  assert.equal(run.code, 0, run.stderr);
  assert.equal(run.stdout, `${sent} "Sent": Sent 1 file to Work.\n1 other local copy is up to date.\n`);
  assert.deepEqual(replicas.syncs.map((s) => s.id).sort(), [quiet, sent].sort(), 'an artifact edited on its site is not one');

  replicas.next.set(sent, { then: { state: 'offline', changes: 1, error: { code: 'unreachable', message: 'no answer' } } });
  run = await cli(['sync']);
  assert.equal(run.code, 1);
  assert.match(run.stdout, new RegExp(`^${sent} "Sent": Work did not answer\\. 1 changed file stays on this computer until a sync sends it\\.\n`));

  const json = await cli(['sync', '--json']);
  assert.equal(json.code, 1);
  const { artifacts } = JSON.parse(json.stdout) as { artifacts: { id: string; title: string; status: { state: string }; sent: string[] }[] };
  assert.deepEqual(new Map(artifacts.map((a) => [a.id, a.status.state])), new Map([[quiet, 'synced'], [sent, 'offline']]));
  assert.deepEqual(artifacts[0]!.sent, []);
  assert.ok(!artifacts.some((a) => a.id === live));
});

test('sync names what waits for a choice and how to answer it, and exits 1 until it is answered', async () => {
  const id = publishedCopy(daemon.store, 'Plan');
  replicas.given.set(id, { state: 'conflict', changes: 2, conflicts: [CONFLICT, { ...GONE, fields: ['title'], offers: ['mine', 'both'] }] });
  let run = await cli(['sync', id]);
  assert.equal(run.code, 1);
  const { root } = daemon.store.require(id);
  assert.equal(
    run.stdout,
    [
      `${id} "Plan": Nothing was sent to Work: 2 files changed on both sides in a way that cannot be joined without a choice.`,
      '  slides/title.html (Title): changed here and on Work',
      "    take this computer's: --mine slides/title.html   the site's: --site slides/title.html",
      '    to compare: base _agent/conflicts/slides/title.html/base, local _agent/conflicts/slides/title.html/local, site _agent/conflicts/slides/title.html/site',
      '  my notes.txt: deleted here, changed on Work; both changed title',
      '    take this computer\'s: --mine "my notes.txt"   both: --both "my notes.txt"',
      '    to compare: base _agent/conflicts/my notes.txt/base, site _agent/conflicts/my notes.txt/site',
      `  Answer all of them: open-artifacts sync ${id} --mine <path> --site <path> …, or every one that is left at once: --mine all | --site all   (the files are in ${root})`,
      '',
    ].join('\n'),
  );
  replicas.next.set(id, { sent: ['slides/title.html'], then: {} });
  run = await cli(['sync', artifactUrl(id), '--mine', 'slides/title.html', '--both', 'my notes.txt']);
  assert.equal(run.code, 0, run.stderr);
  assert.equal(run.stdout, `${id} "Plan": Sent 1 file to Work.\n`);
  assert.deepEqual(replicas.syncs.at(-1), { id, reason: 'asked', answers: [{ path: 'slides/title.html', use: 'mine' }, { path: 'my notes.txt', use: 'both' }] });
});

test('conflicts inside a doc or a workbook are said in words, many are counted, and one answer can be for all', async () => {
  const id = publishedCopy(daemon.store, 'Budget');
  const cell = (n: number): ReplicaConflict => ({ path: `sheet/edits.jsonl#s1/r.${n}/c.1`, kind: 'changed', label: `Sheet1!B${n}`, offers: ['mine', 'site'], files: { base: null, local: '_agent/conflicts/sheet/edits.jsonl/local', site: '_agent/conflicts/sheet/edits.jsonl/site' } });
  const conflicts = Array.from({ length: 30 }, (_, k) => cell(k + 1));
  replicas.given.set(id, { state: 'conflict', changes: 1, conflicts });
  replicas.words.set(`${conflicts[0]!.path} local`, `Rent\n${'long '.repeat(60)}`).set(`${conflicts[0]!.path} site`, '');
  replicas.words.set(`${conflicts[1]!.path} local`, null).set(`${conflicts[1]!.path} site`, '1200');
  const run = await cli(['sync', id]);
  assert.equal(run.code, 1);
  const lines = run.stdout.split('\n');
  assert.equal(lines[0], `${id} "Budget": Nothing was sent to Work: 30 places changed on both sides in a way that cannot be joined without a choice.`);
  assert.equal(lines[1], '  sheet/edits.jsonl#s1/r.1/c.1 (Sheet1!B1): changed here and on Work');
  assert.match(lines[2]!, /^    here: Rent long long .{60,120}…$/);
  assert.equal(lines[3], '    on Work: (nothing)');
  assert.equal(lines[4], '    take this computer\'s: --mine "sheet/edits.jsonl#s1/r.1/c.1"   the site\'s: --site "sheet/edits.jsonl#s1/r.1/c.1"');
  assert.deepEqual([lines[7], lines[8]], ['    here: (not text)', '    on Work: 1200']);
  // Their file is named once.
  assert.equal(run.stdout.match(/to compare:/g)?.length, 1);
  assert.match(run.stdout, /\n  and 10 more: --json lists all of them\n  Answer all of them: [^\n]*--mine all \| --site all/);
  await cli(['sync', id, '--mine', 'all', '--site', conflicts[3]!.path]);
  assert.deepEqual(replicas.syncs.at(-1)!.answers, [{ path: 'all', use: 'mine' }, { path: conflicts[3]!.path, use: 'site' }]);
});

test('sync --live and --local change where an artifact is edited; a refusal is said with its reason', async () => {
  const id = publishedCopy(daemon.store, 'Modes');
  let run = await cli(['sync', id, '--live']);
  assert.equal(run.code, 0, run.stderr);
  assert.equal(run.stdout, `${id} "Modes": It is edited on Work now: its page is ${siteUrl(id)}, and changes go both ways as they happen. It becomes a copy on this computer again by itself, some time after its pages closed.\n`);
  run = await cli(['sync', id, '--local']);
  assert.equal(run.stdout, `${id} "Modes": It is worked on here now: the copy on this computer syncs with Work from time to time.\n`);
  assert.deepEqual(replicas.modes, [{ id, mode: 'live', options: { returnsToLocal: true } }, { id, mode: 'local' }]);

  replicas.given.set(id, { state: 'conflict', conflicts: [CONFLICT] });
  run = await cli(['sync', id, '--live']);
  assert.equal(run.code, 1);
  assert.match(run.stdout, /--mine slides\/title\.html/);
  replicas.given.delete(id);

  replicas.refuses = 'site';
  const doc = publishedCopy(daemon.store, 'A doc', { mode: 'live' });
  run = await cli(['sync', doc, id, '--local']);
  assert.equal(run.code, 1);
  assert.equal(run.stdout, `${doc} "A doc": The site is too old for a copy here.\n${id} "Modes": This computer and Work hold the same files.\n`);
  const json = JSON.parse((await cli(['sync', doc, '--local', '--json'])).stdout) as { artifacts: { failure?: { code: string } }[] };
  assert.equal(json.artifacts[0]!.failure?.code, 'unsupported');

  replicas.refuses = null;
  replicas.given.set(id, { state: 'signed_out', error: { code: 'signed_out', message: 'signed out' } });
  run = await cli(['sync', id]);
  assert.match(run.stdout, new RegExp(`\n  Sign in again: open-artifacts site login ${SITE}\n$`));
});

test('sync refuses what it does not understand, before it syncs anything', async () => {
  const id = publishedCopy(daemon.store, 'Refusals');
  for (const [args, message] of [
    [['--mine', 'a.html'], /answer the conflicts of one artifact: name it/],
    [[id, id.replace('art_', 'art_x'), '--mine', 'a.html'], /one artifact/],
    [[id, '--mine'], /--mine needs the path of a conflict/],
    [[id, '--mine', 'a', '--site', 'a'], /a has two answers/],
    [['--live'], /--live needs the artifacts it is for/],
    [[id, '--live', '--local'], /not both/],
    [[id, '--force'], /There is no --force here/],
    [['art_none'], /art_none/],
  ] as const) {
    const run = await cli(['sync', ...args]);
    assert.equal(run.code, 1, args.join(' '));
    assert.match(run.stderr, message, args.join(' '));
  }
  assert.deepEqual([replicas.syncs, replicas.modes], [[], []]);
  for (const command of ['sync', 'pull']) {
    const help = await cli([command, '--help']);
    assert.equal(help.code, 0);
    assert.match(help.stdout, /^open-artifacts sync \[<id\|url>…\]/);
  }
  assert.match((await cli(['help'])).stdout, /\nopen-artifacts pull <link> \[--json\]/);
});

test('an agent\'s session may sync and pull: neither gives anyone access', async () => {
  const id = publishedCopy(daemon.store, 'By an agent');
  const env = { OPEN_ARTIFACTS_HARNESS: 'dsh', OPEN_ARTIFACTS_SESSION: 'copies-cli' };
  const run = await cli(['sync', id], env);
  assert.equal(run.code, 0, run.stderr);
  assert.equal((await cli(['pull', siteUrl(id)], env)).code, 0);
});

test('pull: where the copy opens, whether it was here already, and a link that leads nowhere', async () => {
  const id = publishedCopy(daemon.store, 'Pulled');
  let run = await cli(['pull', siteUrl(id)]);
  assert.equal(run.code, 0, run.stderr);
  assert.equal(run.stdout, `It is on this computer already: ${artifactUrl(id)}\nIt opens at ${daemon.origin}/a/${id}\n`);
  run = await cli(['pull', siteUrl(id), '--json']);
  assert.deepEqual(JSON.parse(run.stdout), { id, url: artifactUrl(id), view_url: `${daemon.origin}/a/${id}`, created: false });
  run = await cli(['pull', 'https://artifacts.example.com/a/art_none']);
  assert.equal(run.code, 1);
  assert.match(run.stderr, /No connected site has an artifact of yours[^]*open-artifacts site add <url>/);
  assert.equal((await cli(['pull'])).code, 1);
});
