/**
 * The look at open folders that gives an artifact a change number when files changed and nothing else said so
 * (`src/node/change-watch.ts`): what counts as a change, what a push's own number may not hide, a catalog that does not
 * answer, and a host that ended before it looked. `rooms.test.ts` and `page-frames.test.ts` check it with real rooms.
 */

import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, afterEach, before, beforeEach, describe, it } from 'node:test';
import { createChangeWatch, type ChangeWatch, type ChangeWatchOptions } from '../src/node/change-watch.ts';

const A = 'art_0my400000aaaaaaaaaaaaaaaa';
const B = 'art_0my400000bbbbbbbbbbbbbbbb';
const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));

describe('the look for changes', () => {
  let top: string;
  let dir: string;
  /** Each number asked for: the artifact, and since when one is enough. */
  let noted: Array<{ id: string; since?: string }>;
  let failing: number;
  let open: Set<string>;
  let logged: string[];
  const watches: ChangeWatch[] = [];

  const rootOf = (id: string): string => join(dir, 'artifacts', id);
  const put = async (id: string, path: string, text: string, at?: Date): Promise<void> => {
    const file = join(rootOf(id), path);
    await mkdir(join(file, '..'), { recursive: true });
    await writeFile(file, text);
    if (at) await utimes(file, at, at);
  };
  const watch = (options: Partial<ChangeWatchOptions> = {}): ChangeWatch => {
    const made = createChangeWatch({
      catalog: {
        async noteChange(id, given) {
          if (failing > 0) {
            failing--;
            throw new Error('no answer');
          }
          noted.push({ id, ...given });
          return true;
        },
      },
      dataDir: dir,
      rootOf,
      open: async () => open,
      folderTimes: true,
      log: (line) => void logged.push(line),
      settleMs: 20,
      lookMs: 40,
      ...options,
    });
    watches.push(made);
    return made;
  };
  /** Waits for the numbers given without condition: those are for changes that were seen. */
  const seen = (): number => noted.filter(({ since }) => since === undefined).length;
  const until = async (check: () => boolean, what: string, ms = 4000): Promise<void> => {
    const end = Date.now() + ms;
    while (!check()) {
      if (Date.now() > end) assert.fail(`${what}: ${JSON.stringify({ noted, logged })}`);
      await sleep(5);
    }
  };
  /** Opened, and looked at once. */
  const opened = async (made: ChangeWatch, id: string): Promise<void> => {
    open.add(id);
    const before = noted.length;
    made.opening(id);
    await until(() => noted.length > before, 'the first look');
    noted.length = 0;
  };

  before(async () => {
    top = await mkdtemp(join(tmpdir(), 'open-artifacts-change-watch-'));
  });
  beforeEach(async () => {
    dir = await mkdtemp(join(top, 'data-'));
    noted = [];
    failing = 0;
    open = new Set();
    logged = [];
    await put(A, 'project/a.html', 'one');
  });
  afterEach(async () => {
    failing = 0;
    for (const made of watches.splice(0)) await made.stop([]);
  });
  after(async () => {
    await rm(top, { recursive: true, force: true });
  });

  it('asks at the first look only for a number since the newest file, as nothing says what changed', async () => {
    const at = new Date(Math.floor(Date.now() / 1000) * 1000 - 60_000);
    await put(A, 'project/a.html', 'one', at);
    const made = watch({ folderTimes: false });
    open.add(A);
    made.opening(A);
    await until(() => noted.length > 0, 'the first look');
    assert.deepEqual(noted, [{ id: A, since: at.toISOString() }]);
  });

  it('sees a file that changed, came and went, without being told, and nothing in what does not travel', async () => {
    const made = watch();
    await opened(made, A);
    await sleep(120);
    assert.deepEqual(noted, [], 'nothing changed');
    await put(A, 'project/a.html', 'another');
    await until(() => seen() === 1, 'a changed file');
    await put(A, 'project/b.html', 'b');
    await until(() => seen() === 2, 'a new file');
    await rm(join(rootOf(A), 'project/b.html'));
    await until(() => seen() === 3, 'a deleted file');
    await put(A, 'history/index.json', '{}');
    await put(A, '_agent/view-context.json', '{}');
    await put(A, '.artifact.json', '{}');
    await sleep(150);
    assert.equal(seen(), 3);
  });

  it('does not count what the catalog is told of anyway', async () => {
    const made = watch();
    await opened(made, A);
    await put(A, 'project/a.html', 'reported');
    made.told(A, ['project/a.html']);
    await rm(join(rootOf(A), 'project/a.html'));
    made.told(A, ['project/a.html']);
    made.changed(A);
    await sleep(150);
    assert.equal(seen(), 0);
  });

  it('backs a push with a number since it, and gives its own to what was written beside it', async () => {
    const made = watch();
    await opened(made, A);
    const from = Date.now();
    await put(A, 'project/a.html', 'pushed');
    await put(A, 'comments.json', '{"threads":[]}');
    made.wrote(A, ['project/a.html']);
    await until(() => seen() === 1, 'the comment');
    noted.length = 0;
    await put(A, 'project/a.html', 'pushed again');
    made.wrote(A, ['project/a.html']);
    await until(() => noted.length > 0, 'the push');
    assert.equal(seen(), 0);
    assert.ok(Date.parse(noted[0]!.since!) >= from);
  });

  it('gives a number for sure when something may have been written before a push and was never looked at', async () => {
    const made = watch({ settleMs: 60, lookMs: 1e8 });
    // An action on an artifact that is not open: a push's number right after it would hide what it wrote.
    made.changed(A);
    made.wrote(A, ['project/a.html']);
    await until(() => noted.length > 0, 'the look');
    assert.equal(seen(), 1);
  });

  it('gives the number that a report did not, and tries again when the catalog does not answer', async () => {
    const made = watch();
    await opened(made, A);
    await put(A, 'project/a.html', 'reported');
    made.told(A, ['project/a.html']);
    failing = 2;
    made.failed(A);
    await until(() => seen() === 1, 'the number after two failures');
    assert.equal(logged.filter((line) => line.includes('no answer')).length, 2);
    await sleep(100);
    assert.equal(seen(), 1, 'once');
  });

  it('looks a last time at an artifact that closed, and at all of them when it stops', async () => {
    const made = watch({ settleMs: 1e8, lookMs: 60 });
    await opened(made, A);
    await put(A, 'project/a.html', 'last words');
    open.delete(A);
    await until(() => seen() === 1, 'the closed one');
    await put(B, 'project/a.html', 'one');
    await opened(made, B);
    await put(B, 'project/a.html', 'two');
    made.changed(B);
    await made.stop([]);
    assert.equal(seen(), 1);
    assert.equal(noted.find(({ since }) => since === undefined)?.id, B);
    assert.equal(existsSync(join(dir, 'watched-artifacts.txt')), false, 'a host that stopped in good order leaves no list');
  });

  it('after a crash looks at what the host before it was watching', async () => {
    const crashed = watch({ settleMs: 1e8, lookMs: 1e8 });
    await opened(crashed, A);
    await until(() => existsSync(join(dir, 'watched-artifacts.txt')), 'the list');
    await put(A, 'comments.json', '{"threads":[]}');
    // The next one starts on what the first left, which never looked again. Its catalog does not answer at first.
    failing = 1;
    const next = watch();
    await until(() => noted.length > 0, 'the look after the crash');
    assert.equal(noted[0]?.id, A);
    await next.stop([]);
    assert.equal(existsSync(join(dir, 'watched-artifacts.txt')), false);
    // A list that says anything else than ids asks for nothing.
    noted.length = 0;
    open.clear();
    await writeFile(join(dir, 'watched-artifacts.txt'), '../../etc\nnot an id\n');
    const other = watch();
    await sleep(100);
    await other.stop([]);
    assert.deepEqual(noted, []);
    assert.equal(await readFile(join(dir, 'watched-artifacts.last.txt'), 'utf8').catch(() => ''), '');
  });
});
