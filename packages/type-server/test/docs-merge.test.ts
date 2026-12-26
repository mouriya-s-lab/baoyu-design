/**
 * A doc's folder copied to a second place, edited in both, and joined: what each side wrote is there, in a folder the
 * store opens, and what only a person can settle is a conflict that takes either answer.
 */
import assert from 'node:assert/strict';
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, test } from 'node:test';
import { type Block, blockText, type DocState, shapeProblems, subtreeIds } from '@openartifactsai/docs-core';
import { linkSynced, type StoreConflict } from '@openartifactsai/protocol';
import { birth } from '../src/docs/calls.ts';
import { isOwnFile, mergeDocFiles } from '../src/docs/merge.ts';
import { DocStore, docDirOf } from '../src/docs/store.ts';
import type { StoreMerge } from '../src/store-merge.ts';

const owner = { id: 'owner', name: 'Ada' };
const PERSON = { by: 'human' as const, user: 'owner', sess: 'p1' };
const dirs: string[] = [];
after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});
const folder = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'open-artifacts-docs-merge-'));
  dirs.push(dir);
  return dir;
};

/** The files a sync carries, by path. */
function filesOf(root: string): Map<string, Uint8Array> {
  const files = new Map<string, Uint8Array>();
  for (const entry of readdirSync(docDirOf(root), { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const path = `doc/${join(entry.parentPath, entry.name).slice(docDirOf(root).length + 1).replaceAll('\\', '/')}`;
    if (linkSynced(path) && !isOwnFile(path)) files.set(path, readFileSync(join(root, path)));
  }
  return files;
}

interface Copy {
  root: string;
  store: DocStore;
}
/** The base, and two copies of it that no longer share the agent's session. */
function copies(): { base: Map<string, Uint8Array>; mine: Copy; site: Copy; first: string; second: string } {
  const root = folder();
  assert.equal(birth(docDirOf(root), { name: 'Plan', doc: { markdown: '# Plan\n\nHire two people.\n\nStart in May.' } }, owner).status, 200);
  const store = DocStore.open(docDirOf(root));
  const second = store.addTab('Notes', [paragraph(store, 'Some notes.')]);
  store.addTab('Budget', [paragraph(store, 'No money yet.')]);
  const copy = (name: string): Copy => {
    const to = folder();
    cpSync(docDirOf(root), docDirOf(to), { recursive: true });
    if (name === 'mine') {
      const file = join(docDirOf(to), '.sessions.json');
      const { cli: _cli, ...sessions } = JSON.parse(readFileSync(file, 'utf8')) as { cli?: string };
      writeFileSync(file, JSON.stringify(sessions));
    }
    return { root: to, store: DocStore.open(docDirOf(to)) };
  };
  return { base: filesOf(root), mine: copy('mine'), site: copy('site'), first: store.tabIds()[0]!, second };
}

function paragraph(store: DocStore, text: string): Block {
  const session = store.cliSession();
  const id = () => `${session.sess}.${session.next++}`;
  return { id: id(), type: 'paragraph', inline: Array.from(text).map((ch) => ({ id: id(), ch })) };
}
/** Writes words after `after`, as a person at the page. */
function type(store: DocStore, tab: string, after: string, text: string): void {
  const doc = structuredClone(store.doc(tab));
  const block = doc.blocks.find((one) => blockText(one).includes(after))!;
  block.inline!.splice(blockText(block).indexOf(after) + after.length, 0, ...paragraph(store, text).inline!);
  store.putDoc(tab, { ...doc, rev: doc.rev + 1 }, PERSON);
}
const words = (doc: DocState): string[] => doc.blocks.map(blockText);

const join3 = (base: Map<string, Uint8Array>, mine: Copy, site: Copy, answers: Record<string, 'mine' | 'site'> = {}): StoreMerge =>
  mergeDocFiles(base, filesOf(mine.root), filesOf(site.root), Object.entries(answers).map(([path, use]) => ({ path, use })));

/** The joined files as a folder the store opens; every id in it stands once. */
function opened({ files }: StoreMerge): DocStore {
  const root = folder();
  for (const [path, bytes] of files) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), bytes);
  }
  const store = DocStore.open(docDirOf(root));
  for (const id of store.tabIds()) {
    const { blocks } = store.doc(id);
    assert.deepEqual(shapeProblems(blocks), []);
    const ids = blocks.flatMap(subtreeIds);
    assert.equal(new Set(ids).size, ids.length);
  }
  return store;
}
const names = (store: DocStore): string[] => store.tabIds().map((id) => store.tab(id).name);
const about = (conflicts: StoreConflict[]) => conflicts.map(({ path, kind, label, fields }) => [path, kind, label, ...(fields ? [fields] : [])]);

test('nothing changed, or one side changed: that side’s files as they are', () => {
  const { base, mine, site, first } = copies();
  assert.deepEqual(join3(base, mine, site), { files: base, merged: [], conflicts: [] });
  type(mine.store, first, 'two', ' or three');
  mine.store.renameTab(first, 'Hiring');
  for (const [a, b] of [[mine, site], [site, mine]] as const) assert.deepEqual(join3(base, a, b), { files: new Map([...filesOf(mine.root)].sort()), merged: [], conflicts: [] });
});

test('both sides write in the same tab, add a tab, and change the list of tabs', () => {
  const { base, mine, site, first, second } = copies();
  type(mine.store, first, 'two', ' or three');
  mine.store.renameTab(second, 'Meeting notes');
  mine.store.addTab('From here', [paragraph(mine.store, 'Here.')]);
  type(site.store, first, 'in', ' early');
  type(site.store, second, 'Some', ' good');
  site.store.nestTab(second, first);
  site.store.addTab('From the site', [paragraph(site.store, 'There.')]);
  site.store.rename('The plan');
  const result = join3(base, mine, site);
  assert.deepEqual(result.conflicts, []);
  const store = opened(result);
  assert.deepEqual(words(store.doc(first)), ['Plan', 'Hire two or three people.', 'Start in early May.']);
  assert.deepEqual(words(store.doc(second)), ['Some good notes.']);
  assert.deepEqual(names(store), ['Tab 1', 'Meeting notes', 'Budget', 'From the site', 'From here']);
  assert.equal(store.tab(second).subtabOf, first);
  assert.equal(store.manifest.name, 'The plan');
  assert.ok(store.manifest.head > Math.max(mine.store.manifest.head, site.store.manifest.head));
  assert.deepEqual([...result.merged].sort(), ['doc/doc.json', `doc/tabs/${first}.json`].sort());
  // Joined again with what came out, on either side, it is the same doc.
  const again = mergeDocFiles(base, filesOf(mine.root), result.files);
  assert.deepEqual([names(opened(again)), words(opened(again).doc(first)), again.conflicts], [names(store), words(store.doc(first)), []]);
});

test('writing in a tab alone still moves the whole doc’s count, so an open page asks again', () => {
  const { base, mine, site, first } = copies();
  type(mine.store, first, 'two', ' or three');
  type(site.store, first, 'in', ' early');
  const result = join3(base, mine, site);
  assert.deepEqual(result.conflicts, []);
  assert.ok(opened(result).manifest.head > site.store.manifest.head);
});

test('a tab deleted on one side goes; one written in meanwhile is asked about', () => {
  const { base, mine, site, first, second } = copies();
  mine.store.deleteTab(second, owner);
  type(site.store, first, 'in', ' early');
  const gone = opened(join3(base, mine, site));
  assert.deepEqual(names(gone), ['Tab 1', 'Budget']);
  assert.deepEqual(gone.deletedTabs().map(({ id, name, by }) => [id, name, by]), [[second, 'Notes', owner]]);

  type(site.store, second, 'Some', ' good');
  const path = `doc/tabs/${second}.json`;
  assert.deepEqual(about(join3(base, mine, site).conflicts), [[path, 'deleted-here', 'Notes']]);
  assert.deepEqual(about(join3(base, site, mine).conflicts), [[path, 'deleted-there', 'Notes']]);
  const deleted = join3(base, mine, site, { [path]: 'mine' });
  assert.deepEqual(deleted.conflicts, []);
  // What was written there is in the deleted tab, for a restore.
  const store = opened(deleted);
  assert.deepEqual([names(store), words(store.deletedSnapshot(second))], [['Tab 1', 'Budget'], ['Some good notes.']]);
  const kept = join3(base, mine, site, { [path]: 'site' });
  assert.deepEqual(kept.conflicts, []);
  assert.deepEqual([names(opened(kept)), words(opened(kept).doc(second)), opened(kept).deletedTabs()], [['Tab 1', 'Notes', 'Budget'], ['Some good notes.'], []]);
  assert.ok(![...kept.files.keys()].some((file) => file.includes('.deleted')));
});

test('a deleted tab restored on one side is back, with what was written in it', () => {
  const { base: _base, mine, site, second } = copies();
  for (const { store } of [mine, site]) store.deleteTab(second, owner);
  const base = filesOf(mine.root);
  writeFileSync(join(docDirOf(site.root), 'doc.json'), base.get('doc/doc.json')!);
  site.store.sync();
  site.store.undeleteTab(second);
  type(site.store, second, 'Some', ' good');
  const store = opened(join3(base, mine, site));
  assert.deepEqual([names(store), words(store.doc(second)), store.deletedTabs()], [['Tab 1', 'Notes', 'Budget'], ['Some good notes.'], []]);
});

test('a doc keeps a tab when the two sides together deleted them all', () => {
  const { base, mine, site } = copies();
  const [first, second, third] = mine.store.tabIds();
  mine.store.deleteTab(first!);
  mine.store.deleteTab(second!);
  site.store.deleteTab(third!);
  const conflicts = join3(base, mine, site).conflicts;
  assert.deepEqual(about(conflicts), [['doc/doc.json#tabs', 'changed', 'Plan', ['tabs']]]);
  assert.deepEqual(names(opened(join3(base, mine, site, { 'doc/doc.json#tabs': 'mine' }))), ['Budget']);
  assert.deepEqual(names(opened(join3(base, mine, site, { 'doc/doc.json#tabs': 'site' }))), ['Tab 1', 'Notes']);
});

test('one name given two ways, and one paragraph deleted and written in, are conflicts with either answer', () => {
  const { base, mine, site, first, second } = copies();
  mine.store.renameTab(second, 'Mine');
  site.store.renameTab(second, 'Theirs');
  const doc = structuredClone(mine.store.doc(first));
  const block = doc.blocks.splice(1, 1)[0]!.id;
  mine.store.putDoc(first, { ...doc, rev: doc.rev + 1 }, PERSON);
  type(site.store, first, 'two', ' or three');
  const [tab, words1] = [`doc/doc.json#tabs/${second}`, `doc/tabs/${first}.json#${block}`];
  assert.deepEqual(about(join3(base, mine, site).conflicts), [
    [tab, 'changed', 'Mine', ['name']],
    [words1, 'deleted-here', 'Hire two or three people.'],
  ]);
  // One answered: the other still waits.
  assert.deepEqual(join3(base, mine, site, { [tab]: 'site' }).conflicts.map(({ path }) => path), [words1]);
  const answered = opened(join3(base, mine, site, { [tab]: 'site', [words1]: 'site' }));
  assert.deepEqual([names(answered)[1], words(answered.doc(first))], ['Theirs', ['Plan', 'Hire two or three people.', 'Start in May.']]);
  assert.deepEqual(words(opened(join3(base, mine, site, { [tab]: 'mine', [words1]: 'mine' })).doc(first)), ['Plan', 'Start in May.']);
});

test('tabs put under each other on the two sides do not make a circle', () => {
  const { base, mine, site, first, second } = copies();
  mine.store.nestTab(first, second);
  site.store.nestTab(second, first);
  const result = join3(base, mine, site);
  assert.deepEqual(result.conflicts, []);
  const store = opened(result);
  assert.deepEqual([store.tab(first).subtabOf, store.tab(second).subtabOf], [undefined, first]);
});

test('options added to one dropdown list on both sides are all there', () => {
  const { base: _base, mine, site } = copies();
  const id = mine.store.addEnum({ name: 'State', options: [{ name: 'To do', order: 0 }] });
  const base = filesOf(mine.root);
  writeFileSync(join(docDirOf(site.root), 'doc.json'), base.get('doc/doc.json')!);
  site.store.sync();
  mine.store.updateEnum(id, { name: 'State', options: [{ name: 'To do', order: 0 }, { name: 'Mine', order: 1 }] });
  site.store.updateEnum(id, { name: 'State', options: [{ name: 'To do', order: 0, color: 'red' }, { name: 'Theirs', order: 2 }] });
  const result = join3(base, mine, site);
  assert.deepEqual(result.conflicts, []);
  assert.deepEqual(opened(result).manifest.enums[id]!.options, [{ name: 'To do', order: 0, color: 'red' }, { name: 'Mine', order: 1 }, { name: 'Theirs', order: 2 }]);
});

test('without the files both sides had, each file that differs is asked about whole', () => {
  const { mine, site, first } = copies();
  type(mine.store, first, 'two', ' or three');
  type(site.store, first, 'in', ' early');
  const { conflicts } = join3(new Map(), mine, site);
  assert.deepEqual(conflicts.map(({ path }) => path), ['doc/doc.json', `doc/tabs/${first}.json`]);
});
