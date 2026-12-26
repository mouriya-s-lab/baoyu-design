/**
 * The daemon, the site or the type server stopped at any point of the sync of a Doc or a Sheet, and started again: it
 * ends as if it had not been stopped, with every edit once. As `replica-crash.test.ts` for the other types.
 */

import './helpers.ts';
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type { StoreWrite } from '@openartifactsai/protocol';
import { FakeHost } from './fake-host.ts';
import { Computer, stopAtEveryStep } from './replica-rig.ts';
import { BUDGET, addParagraph, cells, drop, paragraphs, publishDoc, publishSheet, reword, sameStore, writeCells } from './store-kit.ts';

let host: FakeHost;
let pc: Computer;

before(async () => {
  host = await new FakeHost().start();
  host.stores = true;
  pc = new Computer(host);
  pc.hub.start();
});
after(() => {
  pc.close();
  host.close();
});

const rootOf = (id: string): string => pc.record(id).root;

/** Both sides hold the same, and the next sync finds nothing to do. */
async function settled(id: string): Promise<void> {
  const status = pc.status(id);
  assert.deepEqual([status.state, status.conflicts, status.error, status.changes], ['synced', [], null, 0]);
  sameStore(pc, host, id);
  const again = await pc.sync(id);
  assert.deepEqual([again.sent, again.received], [[], []]);
}

/** Both sides changed a doc or a workbook, and its other files. */
const both = {
  doc: async (): Promise<string> => {
    const id = await publishDoc(pc);
    await reword(rootOf(id), 'two', 'three');
    await addParagraph(rootOf(id), 'Here.');
    pc.write(id, 'comments.json', '{"threads":[]}');
    await host.onSite(id, async (root) => {
      await reword(root, 'May', 'June');
      await addParagraph(root, 'There.');
    });
    host.edit(id, '_blobs/there.png', 'picture');
    return id;
  },
  sheet: async (): Promise<string> => {
    const id = await publishSheet(pc);
    writeCells(rootOf(id), 'A6', [['Here', 1]]);
    pc.write(id, '_blobs/here.png', 'picture');
    await host.onSite(id, (root) => writeCells(root, 'A7', [['There', 2]]));
    return id;
  },
};
const inDoc = (id: string, ...more: string[]): void => {
  const now = paragraphs(rootOf(id));
  assert.deepEqual(now.slice(0, 3), ['Plan', 'Hire three people.', 'Start in June.']);
  assert.deepEqual(now.slice(3).sort(), ['Here.', 'There.', ...more].sort());
};
const inSheet = (id: string, more: Record<string, unknown> = {}): void => assert.deepEqual(cells(rootOf(id)), { ...BUDGET, A6: 'Here', B6: 1, A7: 'There', B7: 2, ...more });

test('stopped at any step: a doc and a workbook both sides changed are joined once, on both', async () => {
  const steps = await stopAtEveryStep(pc, {
    prepare: both.doc,
    check: async (id) => {
      inDoc(id);
      assert.deepEqual([pc.read(id, '_blobs/there.png'), host.text(id, 'comments.json')], ['picture', '{"threads":[]}']);
      await settled(id);
    },
  });
  for (const step of ['downloaded', 'joined', 'sending', 'answered', 'sent', 'contents', 'coming', 'wrote the store', 'record', 'state']) assert.ok(steps.includes(step), step);
  await stopAtEveryStep(pc, {
    prepare: both.sheet,
    check: async (id) => {
      inSheet(id);
      assert.equal(host.text(id, '_blobs/here.png'), 'picture');
      await settled(id);
    },
  });
});

test('the same, and written on here before the start: that is there too, once, and nothing is asked', async () => {
  await stopAtEveryStep(pc, {
    prepare: both.doc,
    meanwhile: async (id) => {
      await addParagraph(rootOf(id), 'Later.');
      await reword(rootOf(id), 'three', 'thirty');
    },
    check: async (id, at) => {
      if (at === 'the end') return inDoc(id);
      assert.equal(paragraphs(rootOf(id))[1], 'Hire thirty people.');
      assert.deepEqual(paragraphs(rootOf(id)).slice(3).sort(), ['Here.', 'Later.', 'There.']);
      await settled(id);
    },
  });
  await stopAtEveryStep(pc, {
    prepare: both.sheet,
    // The same cell as before, and another one.
    meanwhile: (id) => writeCells(rootOf(id), 'B6', [[10, 'Later']]),
    check: async (id, at) => {
      inSheet(id, at === 'the end' ? {} : { B6: 10, C6: 'Later' });
      await settled(id);
    },
  });
});

test('an answer to a conflict stands whenever the daemon stops, and is asked once, until it is settled', async () => {
  const answered = async (make: () => Promise<string>): Promise<string> => {
    const id = await make();
    assert.equal((await pc.sync(id)).status.state, 'conflict');
    assert.equal(text(id).length, 1);
    return id;
  };
  const text = (id: string): string[] => pc.messages().filter((one) => one.includes(id));
  await stopAtEveryStep(pc, {
    prepare: () => answered(async () => {
      const id = await publishDoc(pc);
      await drop(rootOf(id), 1);
      await host.onSite(id, (root) => reword(root, 'two', 'four'));
      return id;
    }),
    answers: { answers: [{ path: 'all', use: 'site' }] },
    check: async (id) => {
      assert.deepEqual(paragraphs(rootOf(id)), ['Plan', 'Hire four people.', 'Start in May.']);
      assert.equal(text(id).length, 0);
      await settled(id);
    },
  });
  for (const use of ['mine', 'site'] as const) {
    await stopAtEveryStep(pc, {
      prepare: () => answered(async () => {
        const id = await publishSheet(pc);
        writeCells(rootOf(id), 'B2', [[1]]);
        await host.onSite(id, (root) => writeCells(root, 'B2', [[2]]));
        return id;
      }),
      answers: { answers: [{ path: 'all', use }] },
      check: async (id) => {
        assert.deepEqual(cells(rootOf(id)), { ...BUDGET, B2: use === 'mine' ? 1 : 2 });
        assert.equal(text(id).length, 0);
        await settled(id);
      },
    });
  }
});

test('the site took a request and its answer never came: written on here or not, each edit is there once', async () => {
  for (const make of [both.doc, both.sheet]) {
    for (const later of [false, true]) {
      const id = await make();
      host.loseAnswers.push('files');
      const { status } = await pc.sync(id);
      assert.deepEqual([status.state, status.error?.code], ['offline', 'unreachable']);
      if (later) {
        if (make === both.doc) await addParagraph(rootOf(id), 'Later.');
        else writeCells(rootOf(id), 'A8', [['Later']]);
        pc.restart();
      }
      assert.equal((await pc.sync(id)).status.state, 'synced');
      if (make === both.doc) inDoc(id, ...(later ? ['Later.'] : []));
      else inSheet(id, later ? { A8: 'Later' } : {});
      await settled(id);
    }
  }
});

test('the type server dies as it writes the folder: whichever files were in place, the next sync brings the rest', async () => {
  for (const [make, check] of [[both.doc, inDoc], [both.sheet, inSheet]] as const) {
    for (const back of [false, true]) {
      for (let n = 0, all = 1; n <= all; n++) {
        const id = await make();
        pc.applyDiesIn = (files: readonly StoreWrite[]) => {
          all = files.length;
          return back ? files.slice(files.length - n) : files.slice(0, n);
        };
        const { status } = await pc.sync(id);
        assert.deepEqual([status.state, status.mode], ['failed', 'local']);
        if (n % 2) pc.restart();
        assert.equal((await pc.sync(id)).status.state, 'synced', `${n} of ${all}, from the ${back ? 'last' : 'first'}: ${pc.status(id).error?.message}`);
        check(id);
        await settled(id);
      }
    }
  }
});
