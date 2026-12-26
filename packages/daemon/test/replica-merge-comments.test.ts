/** How the comments of two sides are joined: never a conflict, and nothing said is lost. */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { edit, joined, json, text, tree, type Json, type Sides } from './replica-merge-kit.ts';

const FILE = 'comments.json';
const time = (minute: number): string => new Date(Date.UTC(2026, 0, 1, 0, minute)).toISOString();
const ada = { kind: 'user', name: 'Ada' };
const bo = { kind: 'user', name: 'Bo' };
const agent = { kind: 'agent', name: 'Claude' };
const say = (id: string, words: string, minute: number, author: Json = ada): Json => ({ id, author, text: words, at: time(minute) });
const thread = (id: string, n: number, minute: number, messages: Json[], more: Json = {}): Json => ({
  id, n, anchor: { path: id }, label: id, location: 'Slide 1', status: 'open', ...more, createdAt: time(minute), updatedAt: time(minute), messages,
});
const file = (next: number, ...threads: Json[]): Json => ({ version: 1, next, threads });

const base = tree({ 'index.html': 'x', [FILE]: file(3, thread('t1', 1, 1, [say('m1', 'Hello', 1), say('m2', 'Hi', 2, bo)]), thread('t2', 2, 3, [say('m3', 'Other', 3)])) });
const sides = (local: Record<string, unknown>, site: Record<string, unknown>, from = base): Sides => ({ type: 'page', base: from, local: edit(from, local), site: edit(from, site) });
const comments = (change: (threads: Json[], file: Json) => void) => ({ [FILE]: (value: Json) => void change(value.threads, value) });
const add = (each: Json, message: Json): void => void (each.messages.push(message), (each.updatedAt = message.at));

test('replies on both sides stand in the order they were said', () => {
  const files = joined(sides(comments(([t1]) => add(t1!, say('m5', 'Mine', 20))), comments(([t1]) => add(t1!, say('m4', 'Site', 10, bo)))));
  const [first] = json(files, FILE).threads;
  assert.deepEqual(first.messages.map((message: Json) => message.text), ['Hello', 'Hi', 'Site', 'Mine']);
  assert.equal(first.updatedAt, time(20));
});

test('two new threads that took one number: the site keeps it, this computer\'s takes the next', () => {
  const start = (id: string, minute: number) => comments((threads, all) => void (threads.push(thread(id, 3, minute, [say(`m-${id}`, id, minute)])), (all.next = 4)));
  const files = joined(sides(start('mine', 5), start('site', 6)));
  assert.deepEqual(json(files, FILE).threads.map((each: Json) => [each.id, each.n]), [['t1', 1], ['t2', 2], ['mine', 4], ['site', 3]]);
  assert.equal(json(files, FILE).next, 5);
});

test('a message edited on both sides says what the later edit says', () => {
  const write = (words: string, minute: number) => comments(([t1]) => void Object.assign(t1!.messages[0], { text: words, editedAt: time(minute) }));
  const files = joined(sides(write('Later', 9), write('Earlier', 8)));
  assert.equal(json(files, FILE).threads[0].messages[0].text, 'Later');
});

test('reactions of both sides are there; one taken back is gone', () => {
  const start = edit(base, comments(([t1]) => void (t1!.messages[0].reactions = [{ emoji: '👍', author: ada, at: time(4) }])));
  const react = (emoji: string, author: Json) => ({ emoji, author, at: time(5) });
  const files = joined(
    sides(comments(([t1]) => void (t1!.messages[0].reactions = [react('🎉', ada)])), comments(([t1]) => void t1!.messages[0].reactions.push(react('👍', bo))), start),
  );
  assert.deepEqual(json(files, FILE).threads[0].messages[0].reactions.map((each: Json) => [each.emoji, each.author.name]).sort(), [['🎉', 'Ada'], ['👍', 'Bo']].sort());
});

test('a thread deleted on one side goes, unless the other side added to it', () => {
  const remove = comments((threads) => void threads.splice(0, 1));
  assert.deepEqual(json(joined(sides(remove, comments(([, t2]) => add(t2!, say('m9', 'x', 9))))), FILE).threads.map((each: Json) => each.id), ['t2']);
  assert.deepEqual(json(joined(sides(remove, comments(([t1]) => add(t1!, say('m9', 'Wait', 9))))), FILE).threads.map((each: Json) => each.id), ['t1', 't2']);
});

test('a thread resolved here and answered there later is open again; a reply before that, or an agent\'s, leaves it resolved', () => {
  const resolve = comments(([t1]) => void Object.assign(t1!, { status: 'resolved', resolvedAt: time(10), resolvedBy: ada, updatedAt: time(10) }));
  const reply = (minute: number, author: Json) => comments(([t1]) => add(t1!, say('m9', 'But', minute, author)));
  const status = (sidesOf: Sides): Json => json(joined(sidesOf), FILE).threads[0];
  assert.equal(status(sides(resolve, reply(11, bo))).status, 'open');
  assert.equal(status(sides(resolve, reply(11, bo))).resolvedAt, undefined);
  assert.equal(status(sides(resolve, reply(9, bo))).status, 'resolved');
  assert.equal(status(sides(resolve, reply(11, agent))).status, 'resolved');
  assert.equal(status(sides(resolve, reply(11, agent))).messages.length, 3);
});

test('the agent\'s state of a thread: the later one', () => {
  const state = (agentState: Json) => comments(([t1]) => void (t1!.agent = agentState));
  const files = joined(sides(state({ status: 'sent', sentAt: time(5) }), state({ status: 'replied', sentAt: time(5), repliedAt: time(7) })));
  assert.equal(json(files, FILE).threads[0].agent.status, 'replied');
});

test('comments on one side only, and a file made on both', () => {
  const none = tree({ 'index.html': 'x' });
  const one = file(2, thread('a', 1, 1, [say('ma', 'a', 1)]));
  assert.deepEqual(json(joined(sides({ [FILE]: one }, { 'index.html': 'y' }, none)), FILE), one);
  const files = joined(sides({ [FILE]: one }, { [FILE]: file(2, thread('b', 1, 2, [say('mb', 'b', 2)])) }, none));
  assert.deepEqual(json(files, FILE).threads.map((each: Json) => [each.id, each.n]), [['a', 2], ['b', 1]]);
});

test('a picture drawn on goes and comes with its message', () => {
  const picture = (id: string, words: string) => ({ [`_comments/${id}/marked.png`]: words });
  const start = edit(base, picture('m1', 'one'));
  const files = joined(sides({ ...comments((threads) => void threads.splice(0, 1)), '_comments/m1/marked.png': null }, { ...comments(([, t2]) => add(t2!, say('m9', 'x', 9))), ...picture('m9', 'nine') }, start));
  assert.deepEqual([...files.keys()].filter((each) => each.startsWith('_comments/')), ['_comments/m9/marked.png']);
  const wanted = joined(sides({ ...comments((threads) => void threads.splice(0, 1)), '_comments/m1/marked.png': null }, comments(([t1]) => add(t1!, say('m9', 'x', 9))), start));
  assert.equal(text(wanted, '_comments/m1/marked.png'), 'one', 'the thread stays, and its picture');
});

test('a damaged file never costs the other side\'s comments', () => {
  assert.equal(json(joined(sides({ [FILE]: '{"version":1,"thr' }, comments(([t1]) => add(t1!, say('m9', 'x', 9))))), FILE).threads.length, 2);
});

test('the file is written as the page writes it', () => {
  const files = joined(sides(comments(([t1]) => add(t1!, say('m5', 'Mine', 20))), comments(([, t2]) => add(t2!, say('m4', 'Site', 10)))));
  const said = text(files, FILE)!;
  assert.equal(said, `${JSON.stringify(JSON.parse(said), null, 2)}\n`);
  assert.deepEqual(Object.keys(json(files, FILE)), ['version', 'next', 'threads']);
});
