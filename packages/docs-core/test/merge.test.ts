import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  type Block,
  blockText,
  clone,
  type DocState,
  docToDisk,
  footnoteAtomKey,
  footnoteNumbers,
  type Inline,
  isAtom,
  noteKeyOf,
  parseMarkdown,
  type Session,
  shapeProblems,
  subtreeIds,
  walk,
} from '../src/index.ts';
import { mergeTab, type MergeSide, WHOLE_TAB } from '../src/merge.ts';

const idsFor = (session: Session) => ({ take: () => `${session.sess}.${session.next++}` });
const docOf = (markdown: string): DocState => ({ rev: 4, blocks: parseMarkdown(markdown, idsFor({ sess: 'b', next: 1 })) });

/** One side's copy, changed in place; new ids come from that side's own session. */
function side(base: DocState, name: string, change: (edit: Editor) => void): DocState {
  const doc = clone(base);
  change(new Editor(doc, { sess: name, next: 1 }));
  doc.rev++;
  return doc;
}

class Editor {
  readonly doc: DocState;
  private readonly session: Session;
  constructor(doc: DocState, session: Session) {
    this.doc = doc;
    this.session = session;
  }
  id(): string {
    return `${this.session.sess}.${this.session.next++}`;
  }
  /** The block that holds these words, with the list it stands in. */
  find(words: string, type?: string): { block: Block; list: Block[]; index: number } {
    let found: { block: Block; list: Block[]; index: number } | undefined;
    const visit = (list: Block[]) => {
      for (const [index, block] of list.entries()) {
        if (blockText(block).includes(words) && (type ? block.type === type : !!block.inline)) found ??= { block, list, index };
        if (block.children) visit(block.children);
      }
    };
    visit(this.doc.blocks);
    assert.ok(found, `no block holds ${words}`);
    return found;
  }
  chars(text: string): Inline[] {
    return Array.from(text).map((ch) => ({ id: this.id(), ch }));
  }
  paragraph(text: string): Block {
    return { id: this.id(), type: 'paragraph', inline: this.chars(text) };
  }
  at(block: Block, words: string): number {
    const at = blockText(block).indexOf(words);
    assert.ok(at >= 0, words);
    return at;
  }
  after(words: string, text: string): void {
    const { block } = this.find(words);
    block.inline!.splice(this.at(block, words) + words.length, 0, ...this.chars(text));
  }
  erase(words: string): void {
    const { block } = this.find(words);
    block.inline!.splice(this.at(block, words), words.length);
  }
  split(before: string): void {
    const { block, list, index } = this.find(before);
    const rest = block.inline!.splice(this.at(block, before));
    list.splice(index + 1, 0, { id: this.id(), type: 'paragraph', inline: rest });
  }
  join(words: string): void {
    const { block, list, index } = this.find(words);
    list[index - 1]!.inline!.push(...block.inline!);
    list.splice(index, 1);
  }
  add(after: string, ...blocks: Block[]): void {
    const { list, index } = this.find(after);
    list.splice(index + 1, 0, ...blocks);
  }
  remove(words: string, type?: string): void {
    const { list, index } = this.find(words, type);
    list.splice(index, 1);
  }
  move(words: string, to: number): void {
    const { block, index } = this.find(words);
    this.doc.blocks.splice(index, 1);
    this.doc.blocks.splice(to, 0, block);
  }
  mark(words: string, marks: Record<string, unknown>): void {
    const { block } = this.find(words);
    const at = this.at(block, words);
    for (const item of block.inline!.slice(at, at + words.length)) item.marks = { ...item.marks, ...marks } as NonNullable<Inline['marks']>;
  }
}

const lines = (doc: DocState): string[] => [...walk(doc.blocks)].filter(({ block }) => block.inline).map(({ block }) => blockText(block));
const content = (doc: DocState) => ({ ...docToDisk(doc), rev: 0 });
const joined = (base: DocState, mine: DocState, site: DocState, answers?: Map<string, MergeSide>) => {
  const inputs = JSON.stringify([base, mine, site]);
  const result = mergeTab(base, mine, site, answers);
  assert.equal(JSON.stringify([base, mine, site]), inputs, 'the versions given are left as they were');
  assert.deepEqual(shapeProblems(result.doc.blocks), []);
  const ids = result.doc.blocks.flatMap(subtreeIds);
  assert.equal(new Set(ids).size, ids.length, 'every id stands once');
  return result;
};
/** Joined without a conflict, both ways round, with the same words. */
const joinedClean = (base: DocState, mine: DocState, site: DocState): DocState => {
  const result = joined(base, mine, site);
  assert.deepEqual(result.conflicts, []);
  assert.deepEqual(joined(base, site, mine).conflicts, []);
  return result.doc;
};

const STORY = '# Tea\n\nTea grows on hills.\n\nIt likes rain.\n\nThe end.';

test('one side’s changes are taken as they are, and equal versions join to themselves', () => {
  const base = docOf(STORY);
  const changed = side(base, 'm', (edit) => edit.after('hills', ' and slopes'));
  assert.deepEqual(content(mergeTab(base, changed, base).doc), content(changed));
  assert.deepEqual(content(mergeTab(base, base, changed).doc), content(changed));
  assert.deepEqual(mergeTab(base, changed, changed), { doc: changed, conflicts: [] });
});

test('the joined tab’s revision is above both sides’', () => {
  const base = docOf(STORY);
  const mine = side(base, 'm', (edit) => edit.after('hills', ' and slopes'));
  const site = { ...side(base, 's', (edit) => edit.after('rain', ' and mist')), rev: 40 };
  assert.equal(mergeTab(base, mine, site).doc.rev, 41);
  // Only this side changed, and the other counted further (a change made and taken back there).
  const same = { ...clone(base), rev: 40 };
  assert.equal(mergeTab(base, mine, same).doc.rev, 41);
});

test('words typed on both sides of one paragraph all stay, and each run stays whole', () => {
  const base = docOf(STORY);
  const mine = side(base, 'm', (edit) => {
    edit.after('Tea grows', ' slowly');
    edit.erase(' on hills');
  });
  const site = side(base, 's', (edit) => edit.after('hills', ' in Fujian'));
  assert.equal(lines(joinedClean(base, mine, site))[1], 'Tea grows slowly in Fujian.');
});

test('words typed at the same place stand next to each other, the site’s first', () => {
  const base = docOf(STORY);
  const mine = side(base, 'm', (edit) => edit.after('hills', ' (mine)'));
  const site = side(base, 's', (edit) => edit.after('hills', ' (site)'));
  assert.equal(lines(joinedClean(base, mine, site))[1], 'Tea grows on hills (site) (mine).');
});

test('the same words reworded on both sides are asked about, and the answer’s words stand there whole', () => {
  const base = docOf('# Costs\n\nIt costs 100 dollars a day.\n\nThe end.');
  const reword = (name: string, from: string, to: string) =>
    side(base, name, (edit) => {
      edit.after(from, to);
      edit.erase(from);
    });
  const mine = reword('m', '100', '120');
  const site = reword('s', '100 dollars', '130 euros');
  const id = base.blocks[1]!.id;
  const { doc, conflicts } = joined(base, mine, site);
  assert.deepEqual(conflicts, [{ id, kind: 'changed', label: 'It costs 120 dollars a day.', fields: ['words'] }]);
  assert.equal(lines(doc)[1], 'It costs 120 dollars a day.');
  const answered = (use: MergeSide) => joined(base, mine, site, new Map([[id, use]]));
  assert.deepEqual([lines(answered('mine').doc)[1], answered('mine').conflicts], ['It costs 120 dollars a day.', []]);
  assert.deepEqual([lines(answered('site').doc)[1], answered('site').conflicts], ['It costs 130 euros a day.', []]);
  // What either side wrote elsewhere in the paragraph is there with both answers.
  const more = side(site, 't', (edit) => edit.after('a day', ', or less'));
  assert.equal(lines(joined(base, mine, more, new Map([[id, 'mine']])).doc)[1], 'It costs 120 dollars a day, or less.');
});

test('the same words reworded alike on both sides are there once; words one side only took away make room for the other’s', () => {
  const base = docOf(STORY);
  const reword = (name: string, to: string) =>
    side(base, name, (edit) => {
      edit.after('hills', to);
      edit.erase('hills');
    });
  assert.equal(lines(joinedClean(base, reword('m', 'slopes'), reword('s', 'slopes')))[1], 'Tea grows on slopes.');
  assert.equal(lines(joinedClean(base, reword('m', 'slopes'), side(base, 's', (edit) => edit.erase('on hills'))))[1], 'Tea grows slopes.');
});

test('a paragraph split on one side and written in on the other', () => {
  const base = docOf(STORY);
  const mine = side(base, 'm', (edit) => edit.split('on hills'));
  const site = side(base, 's', (edit) => {
    edit.after('Tea', ' plants');
    edit.after('grows on', ' high');
  });
  // The site's first "Tea" is the heading's.
  assert.deepEqual(lines(joinedClean(base, mine, site)), ['Tea plants', 'Tea grows ', 'on high hills.', 'It likes rain.', 'The end.']);
});

test('a paragraph split on both sides, at two places and at the same one', () => {
  const base = docOf(STORY);
  const mine = side(base, 'm', (edit) => edit.split('on hills'));
  const other = side(base, 's', (edit) => edit.split('hills'));
  assert.deepEqual(lines(joinedClean(base, mine, other)).slice(1, 4), ['Tea grows ', 'on ', 'hills.']);
  const same = side(base, 's', (edit) => edit.split('on hills'));
  assert.deepEqual(lines(joinedClean(base, mine, same)).filter(Boolean).slice(1, 3), ['Tea grows ', 'on hills.']);
});

test('a paragraph joined to the one before it while the other side wrote in both', () => {
  const base = docOf(STORY);
  const mine = side(base, 'm', (edit) => edit.join('It likes'));
  const site = side(base, 's', (edit) => {
    edit.after('hills.', ' Always.');
    edit.after('rain', ' and mist');
  });
  assert.equal(lines(joinedClean(base, mine, site))[1], 'Tea grows on hills. Always.It likes rain and mist.');
});

test('a paragraph joined to one the other side moved away is a paragraph again, and none of its words are lost', () => {
  const base = docOf(STORY);
  const mine = side(base, 'm', (edit) => {
    edit.join('It likes');
    edit.after('likes', ' (says mine)');
  });
  const site = side(base, 's', (edit) => edit.move('Tea grows', 3));
  assert.deepEqual(lines(joinedClean(base, mine, site)).sort(), ['It likes (says mine) rain.', 'Tea', 'Tea grows on hills.', 'The end.'].sort());
});

test('a moved paragraph takes the other side’s words along, and what was split off it', () => {
  const base = docOf(STORY);
  const mine = side(base, 'm', (edit) => edit.move('The end', 0));
  const site = side(base, 's', (edit) => {
    edit.after('The', ' very');
    edit.split('end.');
  });
  assert.deepEqual(lines(joinedClean(base, mine, site)), ['The very ', 'end.', 'Tea', 'Tea grows on hills.', 'It likes rain.']);
});

test('blocks added at one place on both sides both stay', () => {
  const base = docOf(STORY);
  const mine = side(base, 'm', (edit) => edit.add('hills', edit.paragraph('Mine one.'), edit.paragraph('Mine two.')));
  const site = side(base, 's', (edit) => edit.add('hills', edit.paragraph('Site one.'), edit.paragraph('Site two.')));
  assert.deepEqual(lines(joinedClean(base, mine, site)).slice(1, 7), ['Tea grows on hills.', 'Site one.', 'Site two.', 'Mine one.', 'Mine two.', 'It likes rain.']);
});

test('what one side deleted stays deleted when the other left it alone', () => {
  const base = docOf(STORY);
  const mine = side(base, 'm', (edit) => edit.remove('It likes'));
  const site = side(base, 's', (edit) => edit.after('hills', ' high up'));
  assert.deepEqual(lines(joinedClean(base, mine, site)), ['Tea', 'Tea grows on hills high up.', 'The end.']);
});

test('a paragraph deleted on one side and written in on the other is a conflict, with an answer either way', () => {
  const base = docOf(STORY);
  const mine = side(base, 'm', (edit) => edit.remove('It likes'));
  const site = side(base, 's', (edit) => edit.after('rain', ' and mist'));
  const id = base.blocks[2]!.id;
  assert.deepEqual(joined(base, mine, site).conflicts, [{ id, kind: 'deleted-here', label: 'It likes rain and mist.' }]);
  assert.deepEqual(joined(base, site, mine).conflicts, [{ id, kind: 'deleted-there', label: 'It likes rain and mist.' }]);
  const answered = (choice: MergeSide) => joined(base, mine, site, new Map([[id, choice]]));
  assert.deepEqual([lines(answered('mine').doc), answered('mine').conflicts], [['Tea', 'Tea grows on hills.', 'The end.'], []]);
  assert.deepEqual([lines(answered('site').doc), answered('site').conflicts], [['Tea', 'Tea grows on hills.', 'It likes rain and mist.', 'The end.'], []]);
});

test('a list deleted on one side and added to on the other is one conflict, about the list', () => {
  const base = docOf('Before.\n\n- one\n- two\n- three\n\nAfter.');
  const mine = side(base, 'm', (edit) => edit.remove('one', 'list'));
  const site = side(base, 's', (edit) => {
    edit.after('two', ' and a half');
    edit.after('three', ' or more');
  });
  const { conflicts } = joined(base, mine, site);
  assert.deepEqual(conflicts.map(({ id, kind }) => [id, kind]), [[base.blocks[1]!.id, 'deleted-here']]);
  assert.deepEqual(lines(joined(base, mine, site, new Map([[base.blocks[1]!.id, 'site']])).doc), ['Before.', 'one', 'two and a half', 'three or more', 'After.']);
});

test('settings and marks join field by field; the same one set two ways is a conflict', () => {
  const base = docOf(STORY);
  const mine = side(base, 'm', (edit) => {
    edit.mark('hills', { bold: true });
    edit.find('It likes').block.attrs = { align: 'center' };
  });
  const site = side(base, 's', (edit) => {
    edit.mark('grows on hills', { italic: true });
    edit.find('It likes').block.attrs = { indent: 2 };
  });
  const both = joinedClean(base, mine, site);
  const words = both.blocks[1]!.inline!;
  assert.deepEqual(words.at(-2)!.marks, { italic: true, bold: true });
  assert.deepEqual(words[5]!.marks, { italic: true });
  assert.deepEqual(both.blocks[2]!.attrs, { indent: 2, align: 'center' });

  const right = side(base, 's', (edit) => (edit.find('It likes').block.attrs = { align: 'right' }));
  const { conflicts } = joined(base, mine, right);
  assert.deepEqual(conflicts, [{ id: base.blocks[2]!.id, kind: 'changed', label: 'It likes rain.', fields: ['attrs.align'] }]);
  const answer = joined(base, mine, right, new Map([[base.blocks[2]!.id, 'site']]));
  assert.deepEqual([answer.conflicts, answer.doc.blocks[2]!.attrs], [[], { align: 'right' }]);
});

test('a row added on one side gets the column added on the other', () => {
  const base = docOf('| A | B |\n| --- | --- |\n| 1 | 2 |');
  const cell = (edit: Editor, text: string): Block => ({ id: edit.id(), type: 'cell', children: [edit.paragraph(text)] });
  const mine = side(base, 'm', (edit) => {
    const table = edit.doc.blocks[0]!;
    table.children!.push({ id: edit.id(), type: 'tableRow', children: [cell(edit, '3'), cell(edit, '4')] });
  });
  const site = side(base, 's', (edit) => {
    for (const [index, row] of edit.doc.blocks[0]!.children!.entries()) row.children!.push(cell(edit, index ? 'x' : 'C'));
  });
  const grid = (doc: DocState) => doc.blocks[0]!.children!.map((row) => row.children!.map((one) => blockText(one)));
  assert.deepEqual(grid(joinedClean(base, mine, site)), [['A', 'B', 'C'], ['1', '2', 'x'], ['3', '4', '']]);
  // A column taken away while a new row filled it in: a person says.
  const without = side(base, 's', (edit) => {
    for (const row of edit.doc.blocks[0]!.children!) row.children!.pop();
  });
  const { conflicts } = joined(base, mine, without);
  assert.deepEqual(conflicts.map(({ kind, fields }) => [kind, fields]), [['changed', ['columns']]]);
  const answered = (use: MergeSide) => joined(base, mine, without, new Map([[conflicts[0]!.id, use]]));
  assert.deepEqual([answered('site').conflicts, grid(answered('site').doc)], [[], [['A'], ['1'], ['3']]]);
  assert.deepEqual([answered('mine').conflicts, grid(answered('mine').doc)], [[], [['A', 'B'], ['1', '2'], ['3', '4']]]);
});

test('words written in a column the other side took away: the column is asked about, once, and comes or goes whole', () => {
  const base = docOf('| A | B |\n| --- | --- |\n| 1 | 2 |\n| 3 | 4 |');
  const table = base.blocks[0]!;
  const grid = (doc: DocState) => doc.blocks[0]!.children!.map((row) => row.children!.map((one) => blockText(one)));
  const mine = side(base, 'm', (edit) => {
    for (const row of edit.doc.blocks[0]!.children!) row.children!.pop();
  });
  const site = side(base, 's', (edit) => {
    edit.find('2').block.inline!.push(...edit.chars('!'));
    edit.find('1').block.inline!.push(...edit.chars('?'));
  });
  const { conflicts } = joined(base, mine, site);
  assert.deepEqual(conflicts.map(({ id, kind, fields }) => [id, kind, fields]), [[table.id, 'changed', ['columns']]]);
  const answered = (use: MergeSide) => joined(base, mine, site, new Map([[table.id, use]]));
  assert.deepEqual([answered('mine').conflicts, grid(answered('mine').doc)], [[], [['A'], ['1?'], ['3']]]);
  assert.deepEqual([answered('site').conflicts, grid(answered('site').doc)], [[], [['A', 'B'], ['1?', '2!'], ['3', '4']]]);

  // The column and a row of it: the row comes back without the column nobody wrote in.
  const less = side(base, 'm', (edit) => {
    const { children } = edit.doc.blocks[0]!;
    children!.pop();
    for (const row of children!) row.children!.pop();
  });
  const wrote = side(base, 's', (edit) => edit.find('3').block.inline!.push(...edit.chars('!')));
  const row = joined(base, less, wrote);
  assert.deepEqual(row.conflicts.map(({ id, kind }) => [id, kind]), [[table.children![2]!.id, 'deleted-here']]);
  const back = joined(base, less, wrote, new Map([[row.conflicts[0]!.id, 'site']]));
  assert.deepEqual([back.conflicts, grid(back.doc)], [[], [['A'], ['1'], ['3!']]]);
});

test('an item kept from a list the other side took apart brings its list back, and the paragraphs stay outside it', () => {
  const base = docOf('- one\n- two\n- three');
  const third = base.blocks[0]!.children![2]!;
  const mine = side(base, 'm', (edit) => {
    const items = edit.doc.blocks[0]!.children!;
    edit.doc.blocks.splice(0, 1, ...items.slice(0, 2).flatMap((item) => item.children!));
  });
  const site = side(base, 's', (edit) => edit.find('three').block.inline!.push(...edit.chars('!')));
  const { conflicts } = joined(base, mine, site);
  assert.deepEqual(conflicts.map(({ id, kind }) => [id, kind]), [[third.id, 'deleted-here']]);
  const { doc, conflicts: left } = joined(base, mine, site, new Map([[third.id, 'site']]));
  assert.deepEqual(left, []);
  assert.deepEqual(shapeProblems(doc.blocks), []);
  assert.deepEqual(doc.blocks.map((block) => [block.type, blockText(block)]).sort(), [['list', 'three!'], ['paragraph', 'one'], ['paragraph', 'two']]);
});

test('footnotes added on both sides under one key stay two footnotes', () => {
  const base = docOf('One.\n\nTwo.');
  const note = (edit: Editor, words: string, text: string) => {
    edit.find(words).block.inline!.push({ id: edit.id(), atom: 'footnote', attrs: { footnote: 1 } } as Inline);
    edit.doc.blocks.push({ ...edit.paragraph(text), attrs: { footnote: 1 } });
  };
  const doc = joinedClean(base, side(base, 'm', (edit) => note(edit, 'One', 'Mine.')), side(base, 's', (edit) => note(edit, 'Two', 'Site.')));
  const keyIn = (block: Block) => footnoteAtomKey(block.inline!.find(isAtom)!);
  const noteFor = (key: number | null) => blockText(doc.blocks.find((block) => noteKeyOf(block) === key)!);
  assert.equal(footnoteNumbers(doc.blocks).size, 2);
  assert.deepEqual([noteFor(keyIn(doc.blocks[0]!)), noteFor(keyIn(doc.blocks[1]!))], ['Mine.', 'Site.']);
});

test('without a version both sides had, only the whole tab can be chosen', () => {
  const mine = docOf('Mine.');
  const site = docOf('Site.');
  assert.deepEqual(mergeTab(null, mine, site).conflicts, [{ id: WHOLE_TAB, kind: 'changed', label: '' }]);
  const answer = mergeTab(null, mine, site, new Map([[WHOLE_TAB, 'site']]));
  assert.deepEqual([lines(answer.doc), answer.conflicts], [['Site.'], []]);
  assert.deepEqual(mergeTab(null, mine, clone(mine)).conflicts, []);
});
