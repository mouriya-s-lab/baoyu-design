/**
 * The daemon stopped between any two steps of a sync, and started again over the same home: it ends as if it had not
 * been stopped. Every step a sync goes through is one where it is stopped once, by its number, until a sync gets
 * through without reaching it.
 */

import { until } from './helpers.ts';
import assert from 'node:assert/strict';
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import type { LinkWrite } from '@openartifactsai/protocol';
import { FakeHost } from './fake-host.ts';
import type { MergeFiles } from '../src/replica/types.ts';
import { wholeFiles } from './whole-files.ts';
import { Computer, joinLines } from './replica-rig.ts';

let host: FakeHost;
let pc: Computer;

before(async () => {
  host = await new FakeHost().start();
  pc = new Computer(host, { merge: joinLines });
  pc.hub.start();
});
after(() => {
  pc.close();
  host.close();
});

/** Runs `prepare`, a sync stopped at each of its steps in turn, `meanwhile`, a restart and a sync, then `check`. */
async function atEveryStep(o: { on?: Computer; prepare: () => Promise<string>; answers?: Parameters<Computer['sync']>[1]; meanwhile?: (id: string) => void; check: (id: string, stoppedAt: string) => Promise<void> | void }): Promise<string[]> {
  const steps: string[] = [];
  const on = o.on ?? pc;
  for (let n = 0; ; n++) {
    assert.ok(n < 100, 'a sync with no end');
    const id = await o.prepare();
    const stopped = on.stopAfter(n);
    const ended = await Promise.race([stopped, on.sync(id, o.answers).then(() => null)]);
    on.stopAt = null;
    if (ended !== null) {
      steps.push(ended);
      o.meanwhile?.(id);
      on.restart();
      await on.sync(id);
    }
    try {
      await o.check(id, ended ?? 'the end');
    } catch (error) {
      throw new Error(`stopped at "${ended}" (step ${n}): ${(error as Error).message}\n${on.logs.slice(-12).join('\n')}`, { cause: error });
    }
    if (ended === null) return steps;
  }
}

/** Both sides hold the same files, the next sync finds nothing to do, and only what is needed is kept. */
async function settled(id: string, expected: Record<string, string | null>): Promise<void> {
  const status = pc.status(id);
  assert.deepEqual([status.state, status.conflicts, status.error], ['synced', [], null]);
  for (const [path, text] of Object.entries(expected)) {
    assert.equal(pc.read(id, path), text, `${path} here`);
    assert.equal(host.text(id, path), text, `${path} there`);
  }
  // A name given to the site counts there as one more change: looked at once.
  await pc.sync(id);
  host.requests.length = 0;
  const again = await pc.sync(id);
  assert.deepEqual([again.sent, again.received, again.delivered], [[], [], 0]);
  assert.deepEqual(host.requests.map((r) => r.route), ['changes']);
  const etags = new Set(Object.entries(pc.record(id).remote!.base).filter(([path]) => !path.startsWith('_blobs/') && path !== '.artifact.json').map(([, etag]) => etag));
  assert.deepEqual(new Set(readdirSync(join(pc.kept(id), 'base'))), etags);
}

const bothChanged = async (): Promise<string> => {
  const id = await pc.publish('Both', { 'here.txt': 'one', 'there.txt': 'one', 'gone-here.txt': 'one', 'gone-there.txt': 'one', 'both.lines': 'a\nb\nc\n' });
  await pc.sync(id);
  pc.write(id, 'here.txt', 'two');
  pc.write(id, 'gone-here.txt', null);
  pc.write(id, 'made-here.txt', 'new');
  pc.write(id, '_blobs/here.png', 'h');
  pc.write(id, 'both.lines', 'a\nb\nc\nhere\n');
  pc.copies.edited(id, ['here.txt']);
  pc.store.update(id, { title: 'Named here' });
  host.edit(id, 'there.txt', 'two');
  host.edit(id, 'gone-there.txt', null);
  host.edit(id, 'made-there.txt', 'new', 'agent:x');
  host.edit(id, '_blobs/there.png', 't');
  host.edit(id, 'both.lines', 'a\nc\nthere\n');
  host.emit({ type: 'wake', artifact: id, requests: [{ id: `r-${id}`, kind: 'request', text: 'Once' } as never] });
  host.writes.length = 0;
  return id;
};
const joined = {
  'here.txt': 'two', 'there.txt': 'two', 'gone-here.txt': null, 'gone-there.txt': null, 'made-here.txt': 'new', 'made-there.txt': 'new',
  '_blobs/here.png': 'h', '_blobs/there.png': 't', 'both.lines': 'a\nc\nhere\nthere\n',
};

test('both sides changed: the same files on both, each request handed over once, each edit still known as who made it', async () => {
  const steps = await atEveryStep({
    prepare: bothChanged,
    check: async (id, at) => {
      assert.equal(pc.wakes.filter((wake) => wake.id === id).length, 1);
      assert.equal(host.artifacts.get(id)!.title, 'Named here');
      assert.equal(pc.record(id).title, 'Named here');
      // The agent is told of what people changed on the site: never of what an agent did there.
      assert.deepEqual(Object.keys(pc.record(id).userEdits ?? {}).filter((path) => path !== 'both.lines').sort(), ['gone-there.txt', 'there.txt'], at);
      assert.equal(host.writes.filter((w) => w.path === 'here.txt').every((w) => w.by === 'person'), true);
      await settled(id, joined);
    },
  });
  // The steps are the algorithm's: a new one is stopped at too, one that is gone is missed here.
  for (const step of ['hashed', 'asked', 'seen', 'events', 'cursor', 'manifest', 'downloaded', 'ready', 'versioned', 'blob _blobs/there.png', 'kept', 'sending', 'answered', 'sent', 'contents', 'coming', 'wrote there.txt', 'record', 'state', 'collected', 'said']) {
    assert.ok(steps.includes(step), step);
  }
});

test('the same, with the same files changed again here before the start: no conflict, nothing lost, nothing twice', async () => {
  const lines = (text: string | null): string[] => (text ?? '').split('\n').filter(Boolean).sort();
  await atEveryStep({
    prepare: async () => {
      const id = await pc.publish('Again', { 'sent.lines': 'a\nb\n', 'came.lines': 'a\nb\n', 'both.lines': 'a\nb\n' });
      await pc.sync(id);
      pc.write(id, 'sent.lines', 'a\nb\nhere\n');
      pc.write(id, 'both.lines', 'b\nhere\n');
      host.edit(id, 'came.lines', 'a\nb\nthere\n');
      host.edit(id, 'both.lines', 'a\nb\nthere\n');
      return id;
    },
    meanwhile: (id) => {
      for (const path of ['sent.lines', 'came.lines', 'both.lines']) pc.write(id, path, `${pc.read(id, path)}later\n`);
    },
    check: async (id, at) => {
      const later = at === 'the end' ? [] : ['later'];
      const want = { 'sent.lines': ['a', 'b', 'here', ...later], 'came.lines': ['a', 'b', 'there', ...later], 'both.lines': ['b', 'here', 'there', ...later] };
      for (const [path, expected] of Object.entries(want)) assert.deepEqual(lines(pc.read(id, path)), expected.sort(), path);
      await settled(id, Object.fromEntries(Object.keys(want).map((path) => [path, pc.read(id, path)])));
    },
  });
});

test('a file taken out again here after it was sent, or one that came: it is gone on both sides', async () => {
  await atEveryStep({
    prepare: async () => {
      const id = await pc.publish('Out', { 'keep.txt': 'one', 'came.txt': 'one' });
      await pc.sync(id);
      pc.write(id, 'sent.txt', 'new');
      host.edit(id, 'other.txt', 'there');
      return id;
    },
    meanwhile: (id) => pc.write(id, 'sent.txt', null),
    check: (id, at) => settled(id, { 'keep.txt': 'one', 'other.txt': 'there', 'sent.txt': at === 'the end' ? 'new' : null }),
  });
});

test('the site took a request and its answer never came: the next sync goes on from there', async () => {
  for (const later of [false, true]) {
    const id = await pc.publish('Lost answer', { 'a.txt': 'one', 'both.lines': 'a\n' });
    await pc.sync(id);
    pc.write(id, 'a.txt', 'two');
    pc.write(id, 'both.lines', 'a\nhere\n');
    host.edit(id, 'both.lines', 'a\nthere\n');
    host.loseAnswers.push('files');
    const { status } = await pc.sync(id);
    assert.deepEqual([status.state, status.error?.code], ['offline', 'unreachable']);
    assert.equal(host.text(id, 'a.txt'), 'two');
    if (later) {
      // Whole files are not joined: without knowing what was sent this would be a conflict.
      pc.write(id, 'a.txt', 'three');
      pc.write(id, 'both.lines', 'a\nhere\nlater\n');
      pc.restart();
    }
    assert.equal((await pc.sync(id)).status.state, 'synced');
    await settled(id, later ? { 'a.txt': 'three', 'both.lines': 'a\nhere\nlater\nthere\n' } : { 'a.txt': 'two', 'both.lines': 'a\nhere\nthere\n' });
  }
});

test('stopped with the request on its way, and the site changed since: an ordinary conflict, not a silent choice', async () => {
  const id = await pc.publish('Moved on', { 'a.txt': 'one' });
  await pc.sync(id);
  pc.write(id, 'a.txt', 'two');
  pc.onStep = (name) => void (name === 'sending' && pc.stopAfter(1));
  void pc.sync(id);
  await until(() => host.text(id, 'a.txt') === 'two');
  await pc.stopped;
  pc.onStep = null;
  host.edit(id, 'a.txt', 'theirs');
  pc.write(id, 'a.txt', 'three');
  pc.restart();
  const { status } = await pc.sync(id);
  assert.deepEqual(status.conflicts.map((c) => c.path), ['a.txt']);
  assert.equal(host.text(id, 'a.txt'), 'theirs');
});

test('a file that had come home and was changed here before the start is one more change, not a conflict', async () => {
  const id = await pc.publish('Came', { 'a.txt': 'one', 'b.txt': 'one' });
  await pc.sync(id);
  host.edit(id, 'a.txt', 'there');
  host.edit(id, 'b.txt', 'there');
  const reached = new Promise<void>((done) => {
    pc.onStep = (name) => {
      if (name !== 'wrote a.txt') return;
      done();
      return new Promise<void>(() => undefined);
    };
  });
  void pc.sync(id);
  await reached;
  pc.onStep = null;
  pc.write(id, 'a.txt', 'there, and here');
  pc.restart();
  assert.equal((await pc.sync(id)).status.state, 'synced');
  await settled(id, { 'a.txt': 'there, and here', 'b.txt': 'there' });
});

const conflicted = async (): Promise<string> => {
  const id = await pc.publish('Conflict', { 'a.txt': 'one', 'b.txt': 'one', 'c.txt': 'one' });
  await pc.sync(id);
  pc.write(id, 'a.txt', 'here');
  pc.write(id, 'c.txt', 'here');
  host.edit(id, 'a.txt', 'there');
  host.edit(id, 'b.txt', 'there');
  return id;
};

test('a conflict is the same one, and is told once', async () => {
  await atEveryStep({
    prepare: conflicted,
    check: (id) => {
      const status = pc.status(id);
      assert.deepEqual([status.state, status.conflicts.map((c) => c.path)], ['conflict', ['a.txt']]);
      assert.deepEqual([pc.read(id, 'a.txt'), pc.read(id, 'b.txt'), host.text(id, 'c.txt')], ['here', 'one', 'one']);
      assert.equal(pc.messages().filter((text) => text.includes(id)).length, 1);
    },
  });
});

test('so are the answers given to it', async () => {
  await atEveryStep({
    prepare: async () => {
      const id = await conflicted();
      await pc.sync(id);
      return id;
    },
    answers: { answers: [{ path: 'a.txt', use: 'mine' }] },
    check: async (id) => {
      await settled(id, { 'a.txt': 'here', 'b.txt': 'there', 'c.txt': 'here' });
      assert.equal(existsSync(join(pc.record(id).root, '_agent', 'conflicts')), false);
      assert.equal(pc.messages().filter((text) => text.includes(id)).length, 1);
    },
  });
});

/** Runs `check` for each number of files a push of `count` has in place when its site dies, from the first on and from the last. */
async function diesAnywhere(count: number, run: (inPlace: (writes: readonly LinkWrite[]) => LinkWrite[], label: string) => Promise<void>): Promise<void> {
  for (const back of [false, true]) {
    for (let n = 0; n <= count; n++) {
      const label = `${n} of ${count} in place, from the ${back ? 'last' : 'first'}`;
      let sent = -1;
      const inPlace = (writes: readonly LinkWrite[]): LinkWrite[] => {
        sent = writes.length;
        return back ? writes.slice(writes.length - n) : writes.slice(0, n);
      };
      try {
        await run(inPlace, label);
      } catch (error) {
        throw new Error(`${label}: ${(error as Error).message}\n${pc.logs.slice(-6).join('\n')}`, { cause: error });
      }
      assert.equal(sent, count, 'the files of the push');
    }
  }
}

test('the site dies in the middle of a push: the rest goes with the next sync, whichever files were in place', async () => {
  for (const [again, restart] of [[false, true], [true, false]]) {
    await diesAnywhere(5, async (inPlace) => {
      const id = await bothChanged();
      host.diesIn = inPlace;
      assert.equal((await pc.sync(id)).status.state, 'offline');
      if (restart) pc.restart();
      if (again) {
        pc.write(id, 'here.txt', 'three');
        pc.write(id, 'made-here.txt', null);
        pc.write(id, 'both.lines', `${pc.read(id, 'both.lines')}later\n`);
      }
      await pc.sync(id);
      await settled(id, { ...joined, ...(again ? { 'here.txt': 'three', 'made-here.txt': null, 'both.lines': pc.read(id, 'both.lines') } : {}) });
      if (again) assert.deepEqual(pc.read(id, 'both.lines')!.split('\n').filter(Boolean).sort(), ['a', 'c', 'here', 'later', 'there']);
    });
  }
});

/** Items named in an index. One both sides changed can be kept twice: the site's as a copy under the next free name. */
const copies: MergeFiles = (input) => {
  const item = (path: string): boolean => path.endsWith('.item');
  const rest = (tree: ReadonlyMap<string, Uint8Array>): Map<string, Uint8Array> => new Map([...tree].filter(([path]) => path !== 'index.lines' && !item(path)));
  const out = wholeFiles({ ...input, base: rest(input.base), local: rest(input.local), site: rest(input.site) });
  const lines = joinLines({ ...input, base: new Map([...input.base].filter(([path]) => path === 'index.lines')), local: new Map([...input.local].filter(([path]) => path === 'index.lines')), site: new Map([...input.site].filter(([path]) => path === 'index.lines')) });
  const names = Buffer.from(lines.files.get('index.lines')!).toString('utf8').split('\n').filter(Boolean);
  const text = (tree: ReadonlyMap<string, Uint8Array>, path: string): string | undefined => (tree.has(path) ? Buffer.from(tree.get(path)!).toString('utf8') : undefined);
  const paths = [...new Set([...input.local.keys(), ...input.site.keys()])].filter(item).sort();
  for (const path of paths) {
    const [base, mine, site] = [text(input.base, path), text(input.local, path), text(input.site, path)];
    const use = input.answers?.find((answer) => answer.path === path)?.use;
    const kept = mine === site || site === base ? mine : mine === base ? site : use === 'site' ? site : mine;
    if (kept !== undefined) out.files.set(path, Buffer.from(kept));
    if (mine === site || site === base || mine === base) continue;
    if (!use) out.conflicts.push({ path, kind: 'changed', offers: ['both', 'mine', 'site'] });
    if (use !== 'both') continue;
    let n = 2;
    while (names.includes(path.replace('.item', `-${n}.item`)) || paths.includes(path.replace('.item', `-${n}.item`))) n++;
    names.push(path.replace('.item', `-${n}.item`));
    out.files.set(names.at(-1)!, Buffer.from(site!));
  }
  out.files.set('index.lines', Buffer.from(names.map((name) => `${name}\n`).join('')));
  return out;
};

test('the site dies in the middle of a push that keeps both versions: the copy is made once', async () => {
  const other = new Computer(host, { merge: copies });
  const names = { 'index.lines': 's1.item\ns1-2.item\n', 's1-2.item': 'there', 's1-3.item': null };
  const cut = async (inPlace: (writes: readonly LinkWrite[]) => readonly LinkWrite[]): Promise<string> => {
    const id = await other.publish('Twice', { 'index.lines': 's1.item\n', 's1.item': 'one' });
    await other.sync(id);
    other.write(id, 's1.item', 'here');
    host.edit(id, 's1.item', 'there');
    assert.equal((await other.sync(id)).status.state, 'conflict');
    host.diesIn = inPlace;
    // Answered already: nobody is asked again because the site was away.
    const { status } = await other.sync(id, { answers: [{ path: 's1.item', use: 'both' }] });
    assert.deepEqual([status.state, status.conflicts], ['offline', []]);
    return id;
  };
  const check = (id: string, text: string): void => {
    assert.deepEqual([other.status(id).state, other.status(id).conflicts], ['synced', []]);
    for (const [path, want] of Object.entries({ ...names, 's1.item': text })) assert.deepEqual([other.read(id, path), host.text(id, path)], [want, want], path);
  };
  try {
    for (const again of [false, true]) {
      await diesAnywhere(3, async (inPlace) => {
        const id = await cut(inPlace);
        if (again) other.write(id, 's1.item', 'here, later');
        other.restart();
        await other.sync(id);
        check(id, again ? 'here, later' : 'here');
      });
    }
    // It dies again, in the middle of what was left, and the file here is edited each time.
    for (const second of [0, 1, 2]) {
      const id = await cut((writes) => writes.filter(({ path }) => path === 's1.item'));
      other.write(id, 's1.item', 'here, later');
      host.diesIn = (writes) => writes.slice(0, second);
      await other.sync(id);
      other.write(id, 's1.item', 'at last');
      await other.sync(id);
      check(id, 'at last');
    }
    // Somebody writes there before the rest goes: the push is refused once, and what the first one left still counts.
    const id = await cut((writes) => writes.filter(({ path }) => path === 's1-2.item'));
    host.onRequest = ({ method, route }) => {
      if (method !== 'POST' || route !== 'files') return;
      host.onRequest = null;
      host.edit(id, 'other.txt', 'from there');
      host.edit(id, 'index.lines', 's1.item\ns0.item\n');
      host.edit(id, 's0.item', 'new there');
    };
    await other.sync(id);
    assert.deepEqual([other.read(id, 'index.lines'), other.read(id, 's0.item'), other.read(id, 's1-3.item')], ['s1.item\ns0.item\ns1-2.item\n', 'new there', null]);
    assert.deepEqual([other.read(id, 'other.txt'), other.status(id).state], ['from there', 'synced']);
    // And this computer stopped at any step of the sync that sends the rest.
    await atEveryStep({ on: other, prepare: () => cut((writes) => writes.slice(0, 2)), check: (one) => check(one, 'here') });
  } finally {
    host.onRequest = null;
    other.close();
  }
});
