/** How two sides of a design system are joined. */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { generateSystemFiles } from '@openartifactsai/design-system-core';
import type { FileTree } from '../src/replica/types.ts';
import { bytes, edit, joined, json, merge, named, sample, text, type Json, type Sides, type Tree } from './replica-merge-kit.ts';

const INDEX = 'project/design-system.json';
const TOKENS = 'project/tokens.json';

/** A side as the page leaves it: every generated file fits the sources. */
function saved(files: FileTree): Tree {
  const out = new Map(files);
  const sources = new Map([...files.keys()].filter((file) => file.startsWith('project/')).map((file) => [file.slice('project/'.length), text(files, file)!]));
  for (const [file, content] of Object.entries(generateSystemFiles({ files: sources }))) {
    if (content === null) out.delete(`project/${file}`);
    else out.set(`project/${file}`, bytes(content));
  }
  return out;
}

const base = saved(sample('design-system/tidepool'));
const sides = (local: Record<string, unknown>, site: Record<string, unknown>): Sides => ({ type: 'design-system', base, local: saved(edit(base, local)), site: saved(edit(base, site)) });
const token = (tokens: Json, name: string): Json => tokens.color.tokens.find((each: Json) => each.name === name);

test('two tokens changed on two sides: what is generated from them is generated again', () => {
  const files = joined(
    sides({ [TOKENS]: (t: Json) => void (token(t, 'paper').value.light = '#111111') }, { [TOKENS]: (t: Json) => void (token(t, 'ink').value.light = '#222222') }),
  );
  assert.match(text(files, 'project/tokens.css')!, /#111111[^]*#222222/);
  assert.deepEqual([...files], [...saved(files)].sort(([a], [b]) => (a < b ? -1 : 1)), 'the page has nothing left to generate');
});

test('one token\'s value for one theme changed on both sides is a conflict that names it', () => {
  const change = (value: string) => ({ [TOKENS]: (t: Json) => void (token(t, 'paper').value.light = value) });
  assert.deepEqual(named(merge(sides(change('#111111'), change('#222222'))).conflicts), [`changed ${TOKENS} [color.tokens.paper.value.light]`]);
});

test('tokens added on both sides, and one added as an alias of a color the other side deleted', () => {
  const files = joined(
    sides(
      { [TOKENS]: (t: Json) => void t.color.tokens.push({ name: 'wave', value: '{sea}' }) },
      { [TOKENS]: (t: Json) => void ((t.color.tokens = t.color.tokens.filter((each: Json) => each.name !== 'sea')), t.color.tokens.push({ name: 'shell', value: '#fafafa' })) },
    ),
  );
  assert.equal(token(json(files, TOKENS), 'sea'), undefined);
  assert.ok(token(json(files, TOKENS), 'shell'));
  assert.equal(JSON.stringify(token(json(files, TOKENS), 'wave').value).includes('{sea}'), false, 'the color it had, written out');
});

test('who changed the system last never conflicts; groups and their pictures are joined as lists', () => {
  const change = (at: string, group: string) => ({
    [INDEX]: (index: Json) => void ((index.lastChange = { by: at, at }), index.groups.push(group), (index.assetGroups[group] = { name: group, order: [`${group}.svg`], files: {} })),
    [`project/assets/${group}/${group}.svg`]: '<svg/>',
  });
  const files = joined(sides(change('2027-01-01T00:00:00Z', 'Waves'), change('2027-01-02T00:00:00Z', 'Birds')));
  assert.equal(json(files, INDEX).lastChange.at, '2027-01-02T00:00:00Z');
  assert.deepEqual(json(files, INDEX).groups, ['Marks', 'Badges', 'Birds', 'Waves']);
});

test('the README is what was written in it: its generated block is not a change', () => {
  const readme = 'project/README.md';
  const files = joined(sides({ [readme]: `# Mine\n\n${text(base, readme)}` }, { 'project/components/New/README.md': '# New\n', 'project/components/New/preview.html': '<p>new</p>' }));
  assert.ok(text(files, readme)!.startsWith('# Mine'));
  assert.ok([...files.keys()].some((file) => file === 'project/api/components/New.md'));
});

test('a component both sides changed is a whole file', () => {
  const file = 'project/components/Cover/preview.html';
  assert.deepEqual(named(merge(sides({ [file]: 'mine' }, { [file]: 'site' })).conflicts), [`changed ${file}`]);
});
