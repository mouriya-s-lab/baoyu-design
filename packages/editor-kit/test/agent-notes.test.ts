import assert from 'node:assert/strict';
import { test } from 'node:test';
import { agentResultMessage } from '../src/agent.ts';
import { useAgentTargets } from '../src/collab/agent-target.ts';
import { queuedNote, sentNotice } from '../src/collab/comments.ts';
import { syncedNote, syncedShort } from '../src/synced.ts';

test('a thread waiting for an agent that is not woken while it idles says to message it', () => {
  assert.equal(queuedNote({ name: 'Codex' }), 'Waiting for the agent');
  assert.equal(queuedNote({ name: 'Codex', wakesIdle: true }), 'Waiting for the agent');
  assert.equal(queuedNote({ name: 'Cursor', wakesIdle: false }), 'Cursor gets this on its next turn: send it a message to start one');
  assert.match(queuedNote({ name: 'Agent', unowned: true }), /Ask Agent/);
});

test('the toast after sending says the same, only for an agent that is not woken', () => {
  assert.deepEqual(sentNotice('Codex', undefined), { title: 'Sent to Codex' });
  const cursor = sentNotice('Cursor', false);
  assert.equal(cursor.title, 'Sent to Cursor');
  assert.match(String(cursor.description), /next turn.*send it a message/);
  const unowned = sentNotice('Agent', true, undefined, true);
  assert.notEqual(unowned.title, 'Sent to Agent');
  assert.match(String(unowned.description), /Ask Agent/);
});

test('a queued request says when the agent gets it, by whether it is woken while it idles', () => {
  const plain = agentResultMessage({ status: 'queued' }, 'this board', { name: 'Codex' });
  assert.equal(plain.title, 'Queued for the agent');
  assert.match(String(plain.description), /next time it checks this board/);
  assert.deepEqual(agentResultMessage({ status: 'queued' }, 'this board'), plain);
  const copilot = agentResultMessage({ status: 'queued' }, 'this deck', { name: 'Copilot', wakesIdle: false });
  assert.equal(copilot.title, 'Queued for Copilot');
  assert.match(String(copilot.description), /^Copilot gets it on its next turn.*send it a message/);
  assert.deepEqual(agentResultMessage({ status: 'delivered' }, 'this deck', { name: 'Copilot', wakesIdle: false }), { title: 'Sent to the agent' });
});

const AT = '2026-12-25T10:00:00.000Z';
const later = (hours: number): number => Date.parse(AT) + hours * 3600_000;

test("on a page whose owner's computer syncs from time to time, it says when that was, in the page's language", () => {
  assert.equal(syncedNote(AT, later(2), 'en-US'), 'Synced with the owner\u2019s computer 2 hours ago. What you send is delivered at the next sync.');
  assert.match(syncedNote(AT, later(0), 'en'), /just now/);
  assert.equal(syncedNote(AT, later(2), 'zh-CN'), '所有者的电脑2小时前同步过。你发送的内容会在下次同步时送达。');
  assert.match(syncedNote(AT, later(48), 'pt-BR'), /há 2 dias/);
  assert.match(syncedNote(AT, later(2), 'ko'), /2시간 전/);
  assert.match(syncedNote(AT, later(2), 'de'), /2 hours ago/, 'English for the others, its time too');
  assert.equal(syncedShort('en'), 'Goes with the next sync');
});

test('the note and the toast say the next sync before anything else, in the Shell\u2019s words where it gave them', () => {
  const agent = { name: 'Codex', wakesIdle: false, syncedAt: AT };
  assert.match(queuedNote(agent), /Synced with the owner.s computer/);
  assert.deepEqual(sentNotice('Codex', false, undefined, false, AT).title, 'Sent');
  assert.match(String(agentResultMessage({ status: 'queued' }, 'this board', agent).description), /delivered at the next sync/);
  useAgentTargets.setState({ waiting: { text: 'Synced with Mei\u2019s computer 2 hours ago.', later: true } });
  try {
    assert.equal(queuedNote({ name: 'Codex' }), 'Synced with Mei\u2019s computer 2 hours ago.');
    assert.deepEqual(sentNotice('Codex', undefined), { title: 'Sent', description: 'Synced with Mei\u2019s computer 2 hours ago.' });
    // What only one thread waits for is not said of the others.
    useAgentTargets.setState({ waiting: { text: 'No session has it.' } });
    assert.equal(queuedNote({ name: 'Codex' }), 'Waiting for the agent');
  } finally {
    useAgentTargets.setState({ waiting: null });
  }
});
