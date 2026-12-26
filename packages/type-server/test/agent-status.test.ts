import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TypeApi } from '@openartifactsai/server-sdk';
import { ASKING_MAX_MS, agentStatus, clearAsking, enqueue, forgetPresence, isAsking, markAsking, markTaken, pending } from '../src/agent.ts';

test("agent status: the daemon's name for the agent, and whether an idle one is woken", async () => {
  const root = await mkdtemp(join(tmpdir(), 'oa-agent-status-'));
  let asked = 0;
  const daemon = {
    presence: async (id: string) => {
      asked++;
      return id === 'art_cursor'
        ? { presence: 'offline', canSend: true, canSendSession: true, busy: false, agentName: 'Cursor', wakesIdle: false }
        : { presence: 'offline', canSend: true, canSendSession: true, busy: false, agentName: 'Codex', wakesIdle: true };
    },
  } as unknown as TypeApi;
  assert.deepEqual(await agentStatus(root, daemon, false, 'art_cursor'), { available: true, busy: false, name: 'Cursor', wakesIdle: false });
  assert.deepEqual(await agentStatus(root, daemon, true, 'art_codex'), { available: true, busy: true, name: 'Codex' });
  await agentStatus(root, daemon, false, 'art_cursor');
  assert.equal(asked, 2, 'kept for a few seconds, not asked on every refresh');

  const failing = { presence: async () => Promise.reject(new Error('down')) } as unknown as TypeApi;
  assert.deepEqual(await agentStatus(root, failing, false, 'art_gone'), { available: true, busy: false, name: 'Agent' });
  assert.deepEqual(await agentStatus(root, null, false), { available: false, busy: false, name: 'Agent', queued: 0, requests: [] });

  const unowned = {
    presence: async () => ({ presence: 'none', canSend: true, canSendSession: false, busy: false, agentName: 'Agent', wakesIdle: true }),
  } as unknown as TypeApi;
  assert.deepEqual(await agentStatus(root, unowned, false, 'art_unowned'), { available: true, busy: false, name: 'Agent', unowned: true });
});

test("agent status: when the owner's computer last synced, only while it is away and only a time", async () => {
  const root = await mkdtemp(join(tmpdir(), 'oa-agent-synced-'));
  const at = '2026-12-25T10:00:00.000Z';
  const said: Record<string, object> = {
    art_away: { presence: 'offline', syncedAt: at },
    art_here: { presence: 'online', syncedAt: at },
    art_odd: { presence: 'offline', syncedAt: '<b>now</b>' },
  };
  const daemon = { presence: async (id: string) => ({ canSend: true, canSendSession: true, busy: false, agentName: 'Codex', wakesIdle: true, ...said[id] }) } as unknown as TypeApi;
  assert.deepEqual(await agentStatus(root, daemon, false, 'art_away'), { available: true, busy: false, name: 'Codex', syncedAt: at });
  assert.deepEqual(await agentStatus(root, daemon, false, 'art_here'), { available: true, busy: false, name: 'Codex' });
  assert.deepEqual(await agentStatus(root, daemon, false, 'art_odd'), { available: true, busy: false, name: 'Codex' });
});

test('agent status: busy while the owner session runs a turn, before it writes anything', async () => {
  const root = await mkdtemp(join(tmpdir(), 'oa-agent-running-'));
  const presence = (busy: boolean) => ({ presence: busy ? 'online' : 'offline', canSend: true, canSendSession: true, busy, agentName: 'Codex' });
  const daemon = { presence: async (id: string) => presence(id === 'art_running') } as unknown as TypeApi;
  assert.deepEqual(await agentStatus(root, daemon, false, 'art_running'), { available: true, busy: true, name: 'Codex' });
  assert.deepEqual(await agentStatus(root, daemon, false, 'art_resting'), { available: true, busy: false, name: 'Codex' });
  assert.deepEqual(await agentStatus(root, daemon, true, 'art_resting'), { available: true, busy: true, name: 'Codex' }, 'a change a moment ago still counts');
  // No owner session (no daemon, or no id to ask about): only a change makes it busy.
  assert.equal((await agentStatus(root, daemon, false)).busy, false);
  assert.equal((await agentStatus(root, null, true)).busy, true);
});

test('agent status: an agent that asked waits on the person until it changes something, or for 30 minutes', async () => {
  const root = await mkdtemp(join(tmpdir(), 'oa-agent-asking-'));
  assert.deepEqual(await agentStatus(root, null, false), { available: false, busy: false, name: 'Agent', queued: 0, requests: [] });
  await markAsking(root);
  const askedAt = Date.now();
  assert.deepEqual(await agentStatus(root, null, false, undefined, askedAt - 60_000), { available: true, busy: false, name: 'Agent', waitingForPerson: true, queued: 0, requests: [] });
  assert.equal(await isAsking(root, askedAt + 1_000), true, 'a write already on its way does not end it');
  assert.equal(await isAsking(root, askedAt + 10_000), false, 'a later change does');
  assert.equal(await isAsking(root, 0, askedAt + ASKING_MAX_MS + 1_000), false);
  clearAsking(root);
  assert.equal(await isAsking(root, 0), false);
});

// 2026-12-03, issue #120: a page could not tell that the agent took what it sent and that waited, so its request
// stayed "Queued".
test('agent status: how many requests wait for the agent, in the daemon\'s inbox and in the folder\'s', async () => {
  const root = await mkdtemp(join(tmpdir(), 'oa-agent-queued-'));
  let waiting: number | undefined = 2;
  const daemon = {
    presence: async () => ({ presence: 'online', canSend: true, canSendSession: true, busy: false, agentName: 'Codex', ...(waiting === undefined ? {} : { waiting }) }),
  } as unknown as TypeApi;
  assert.equal((await agentStatus(root, daemon, false, 'art_queued')).queued, 2);
  waiting = 0;
  forgetPresence(daemon, 'art_queued');
  assert.equal((await agentStatus(root, daemon, false, 'art_queued')).queued, 0, 'the session took them');
  // One in the folder (sent while no daemon was there): `wait` takes it from there.
  await enqueue(root, { id: 'r1', at: new Date().toISOString(), title: 'Ask', text: 'Tidy up', deliver: 'send' });
  forgetPresence(daemon, 'art_queued');
  assert.equal((await agentStatus(root, daemon, false, 'art_queued')).queued, 1);
  assert.equal((await agentStatus(root, null, false)).queued, 1, 'no daemon: the folder alone');
  await markTaken(root, (await pending(root)).map((p) => p.file));
  assert.equal((await agentStatus(root, null, false)).queued, 0);
  // A host that does not say leaves it out, so a page never reads a 0 it was not told.
  waiting = undefined;
  forgetPresence(daemon, 'art_queued');
  assert.equal('queued' in (await agentStatus(root, daemon, false, 'art_queued')), false);
});
