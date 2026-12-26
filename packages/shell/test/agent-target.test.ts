/**
 * Choosing which agent session gets a comment, from the comment (`shell/agent-target.ts`): whom the menu offers, what
 * the page is told of a choice, and that only a choice made in the menu can be applied.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { AgentTargetResult, ShellBoot, ShellToPage } from '@openartifactsai/protocol';
import { transformSync } from 'esbuild';
import type { TargetChoice } from '../src/shell/agent-target.ts';
import type { HandOverChoices } from '../src/shell/model.ts';

// The Shell's actions draw toasts: their components are read as this Node cannot.
registerHooks({
  load(url, context, next) {
    if (!url.startsWith('file:') || !url.endsWith('.tsx')) return next(url, context);
    const path = fileURLToPath(url);
    const { code } = transformSync(readFileSync(path, 'utf8'), { loader: 'tsx', jsx: 'automatic', format: 'esm', target: 'es2022', sourcefile: path });
    return { format: 'module', source: code, shortCircuit: true };
  },
});
// …and the page's bridge looks at its window as it loads.
const page = Object.assign(new EventTarget(), { location: new URL('http://127.0.0.1:4801/a/art_1') });
Object.assign(globalThis, { window: Object.assign(page, { parent: page }), location: page.location });
const { api, ApiError } = await import('../src/lib/api.ts');
const { chooseTarget, closeTargetMenu, onAgentTarget, ownerKeyOf, pickedModel, targetChoices, targetOf, targetOffer, useTargetMenu, waitingOf } = await import('../src/shell/agent-target.ts');
const { useShell } = await import('../src/shell/store.ts');

const boot = {
  id: 'art_1',
  title: 'Plan',
  type: 'docs',
  root: '/tmp/plan',
  owner: null,
  agentName: 'Claude',
  userName: 'me',
  version: '1',
} as unknown as ShellBoot;

const claude = { harness: 'claude-code', harnessTitle: 'Claude Code', session: 's1', sessionTitle: 'Roadmap', agentName: 'Claude', status: 'idle' };
const artifact = (extra: Record<string, unknown>) => ({ id: 'art_1', title: 'Plan', ...extra }) as never;

const choices: HandOverChoices = {
  sessions: [
    { key: 'claude-code:s1', app: 'Claude Code', name: 'Roadmap', running: false },
    { key: 'codex:c1', app: 'Codex', name: 'Fix the tests', running: true, agentName: 'Codex' },
  ],
  recent: [
    { key: 'codex:c1', app: 'Codex', name: 'Fix the tests', running: false },
    { key: 'cursor:x1', app: 'Cursor', name: 'Landing page', running: false, seenAt: '2026-12-25T00:00:00.000Z' },
  ],
  apps: [{ adapter: 'codex-app', harness: 'codex', label: 'Codex', models: true, agentName: 'Codex' }],
  links: [
    { adapter: 'link:one', harness: 'one', label: 'One', pluginMissing: true },
    { adapter: 'link:paseo', harness: 'paseo', label: 'Paseo · Claude' },
  ],
} as unknown as HandOverChoices;

const session: TargetChoice = { kind: 'session', id: 'session:codex:c1', key: 'codex:c1', app: 'Codex', name: 'Fix the tests', agentName: 'Codex', running: true };
const fresh: TargetChoice = { kind: 'app', id: 'app:codex-app', adapter: 'codex-app', harness: 'codex', app: 'Codex', agentName: 'Codex', models: true };
const link: TargetChoice = { kind: 'link', id: 'app:link:paseo', adapter: 'link:paseo', harness: 'paseo', app: 'Paseo · Claude', agentName: 'Claude' };
const models = { models: [{ id: 'gpt', label: 'GPT', efforts: [{ id: 'high', label: 'High' }], defaultEffort: 'high' }], default: { model: 'gpt', effort: 'high' } };

const calls = { assign: api.assign, start: api.start, sessionModels: api.sessionModels, openSession: api.openSession };
let sent: ShellToPage[] = [];
const post = (message: ShellToPage) => void sent.push(message);
const answers = () => sent.flatMap((m) => (m.openArtifacts === 'agent_target_r' ? [[m.id, m.result] as [string, AgentTargetResult]] : []));
const settled = () => new Promise((resolve) => setTimeout(resolve, 5));
const rect = { x: 1, y: 2, width: 30, height: 20 };

/** Opens the menu as the page does and chooses in it; the name the page has for the choice. */
function pickOf(choice: TargetChoice): string {
  onAgentTarget({ openArtifacts: 'agent_target', id: `m-${choice.id}`, op: 'menu', rect }, post, true);
  chooseTarget(choice);
  const result = answers().at(-1)![1];
  assert.ok(result.is === 'picked');
  return result.target.pick;
}

beforeEach(() => {
  sent = [];
  useShell.setState({ boot, artifact: artifact({ owner: claude }), host: null });
  api.sessionModels = async () => models as never;
});
afterEach(() => {
  closeTargetMenu();
  Object.assign(api, calls);
});

describe('whom the menu offers', () => {
  it('leaves out the session that has it, names each session once, and puts an app without the plugin last', () => {
    const { sessions, fresh: apps } = targetChoices(choices, ownerKeyOf(claude as never));
    assert.deepEqual(sessions.map((s) => s.id), ['session:codex:c1', 'session:cursor:x1']);
    assert.deepEqual(apps.map((a) => a.id), ['app:codex-app', 'app:link:paseo', 'app:link:one']);
    assert.equal(apps[1]!.agentName, 'Claude', 'the agent inside an app that runs several');
  });

  it('offers nobody before the answer is there', () => {
    assert.deepEqual(targetChoices(null, null), { sessions: [], fresh: [] });
  });
});

describe('what the page is offered', () => {
  it('says which session has the artifact', () => {
    const offer = targetOffer(useShell.getState());
    assert.match(offer!.now!, /Claude · Roadmap/);
    assert.equal(offer!.waiting, undefined);
  });

  it('says it waits for an app that was opened, and can open it again; not one that started by itself', () => {
    useShell.setState({ artifact: artifact({ owner: null, handedTo: { id: 'link:paseo', title: 'Paseo', at: 1 } }) });
    const opened = targetOffer(useShell.getState());
    assert.equal(opened!.now, undefined);
    assert.match(opened!.waiting!.text, /Paseo/);
    assert.ok(opened!.waiting!.again);
    useShell.setState({ artifact: artifact({ owner: null, handedTo: { id: 'codex-app', title: 'Codex', at: 1, started: true } }) });
    assert.equal(targetOffer(useShell.getState())!.waiting!.again, undefined);
    useShell.setState({ artifact: artifact({ owner: null }) });
    assert.match(targetOffer(useShell.getState())!.waiting!.text, /No session/, 'nobody was asked yet');
  });

  it('says a session that does not listen needs a message, and opens it where its app can', () => {
    useShell.setState({ artifact: artifact({ owner: { ...claude, wakesIdle: false } }) });
    const asleep = targetOffer(useShell.getState())!.waiting!;
    assert.match(asleep.text, /Claude isn’t listening now/);
    assert.equal(asleep.again, undefined, 'nothing here opens its session');
    assert.ok(asleep.other, 'another session can take it');
    useShell.setState({ artifact: artifact({ owner: { ...claude, wakesIdle: false, openable: 'session' } }) });
    assert.equal(targetOffer(useShell.getState())!.waiting!.again, 'Open its session');
    useShell.setState({ artifact: artifact({ owner: { ...claude, wakesIdle: false, openable: 'app' } }) });
    assert.match(targetOffer(useShell.getState())!.waiting!.again!, /Claude Code/, 'only the app: it does not promise the session');
  });

  it('on a site, says to the owner alone what their computer can open', () => {
    const agent = { state: 'online', name: 'Claude', wakesIdle: false, opens: true, newIn: 'Claude Desktop' };
    const on = (role: string, said: Record<string, unknown> | null) => {
      useShell.setState({ boot: { ...boot, cloud: { role, agent: said } } as unknown as ShellBoot, artifact: null });
      return waitingOf(useShell.getState());
    };
    const waiting = on('owner', agent)!;
    assert.match(waiting.text, /Claude isn’t listening now/);
    assert.deepEqual([waiting.again, waiting.fresh, waiting.other], ['Open its session on your computer', 'New session in Claude Desktop', undefined]);
    assert.equal(targetOffer(useShell.getState()), null, 'no choice of sessions there');
    assert.equal(on('editor', agent), null);
    assert.equal(on('owner', { state: 'online', name: 'Claude' }), null, 'it listens');
    assert.equal(on('owner', { ...agent, state: 'offline' }), null, 'nothing can be opened on a computer that is away');
    assert.equal(on('owner', { ...agent, opens: undefined, newIn: undefined }), null);
    const handed = on('owner', { state: 'online', name: 'Claude', unowned: true, newIn: 'Claude Desktop' })!;
    assert.deepEqual([/No session/.test(handed.text), handed.again, !!handed.fresh], [true, undefined, true]);
  });

  it("on a site whose owner's computer syncs from time to time, says when to everyone who may comment", () => {
    const agent = { state: 'offline', name: 'Claude', syncedAt: new Date(Date.now() - 2 * 3600_000).toISOString() };
    const on = (role: string, said: Record<string, unknown>) => {
      useShell.setState({ boot: { ...boot, userName: 'Mei', cloud: { role, agent: said } } as unknown as ShellBoot, artifact: null });
      return waitingOf(useShell.getState());
    };
    for (const role of ['editor', 'commenter']) assert.deepEqual(on(role, agent), { text: 'Synced with Mei’s computer 2 hours ago. What you send is delivered at the next sync.', later: true });
    assert.match(on('owner', agent)!.text, /Synced with your computer/);
    assert.equal(on('viewer', agent), null);
    assert.equal(on('editor', { ...agent, state: 'online' }), null);
  });

  it('is nothing on a site and on an artifact a type server shows', () => {
    for (const extra of [{ cloud: { role: 'owner' } }, { typeServer: true }]) {
      useShell.setState({ boot: { ...boot, ...extra } as unknown as ShellBoot });
      assert.equal(targetOffer(useShell.getState()), null, JSON.stringify(extra));
    }
  });
});

describe('what the page is told of a choice', () => {
  it('has no session key or connection id in it', () => {
    for (const choice of [session, fresh, link]) {
      const said = JSON.stringify(targetOf('p1', { choice }, models as never));
      assert.ok(!said.includes('codex:c1') && !said.includes('codex-app') && !said.includes('link:paseo'), said);
    }
  });

  it('names the agent, the session and what sending does', () => {
    const busy = targetOf('p1', { choice: session });
    assert.equal(busy.label, 'Codex · Fix the tests');
    assert.match(busy.note, /busy.*later comments/);
    assert.match(targetOf('p1', { choice: link }).note, /press Return/i);
    assert.match(targetOf('p1', { choice: { ...link, pluginMissing: true } as TargetChoice }).note, /plugin/);
  });

  it('shows the model a new session starts on, once its app has said', () => {
    assert.equal(targetOf('p1', { choice: fresh }).model!.loading, true);
    assert.equal(targetOf('p1', { choice: fresh }, { models: [] } as never).model, undefined);
    const kept = { choice: fresh, on: { model: 'gpt', effort: 'high' } };
    assert.match(targetOf('p1', kept, models as never).model!.text, /GPT.*High/);
    assert.deepEqual(pickedModel(kept, models as never), { model: 'gpt', effort: 'high' });
  });
});

describe('the page asks', () => {
  it('opens the menu, answers what was chosen, and one menu at a time', async () => {
    onAgentTarget({ openArtifacts: 'agent_target', id: 'a', op: 'menu', rect }, post, true);
    assert.equal(useTargetMenu.getState().menu?.id, 'a');
    onAgentTarget({ openArtifacts: 'agent_target', id: 'b', op: 'menu', rect }, post, true);
    assert.deepEqual(answers(), [['a', { is: 'dismissed' }]]);
    chooseTarget(null);
    assert.deepEqual(answers().at(-1), ['b', { is: 'stay' }]);
    assert.equal(useTargetMenu.getState().menu, null);
  });

  it('hears nothing chosen where it was not offered, or without a place for the menu', () => {
    onAgentTarget({ openArtifacts: 'agent_target', id: 'a', op: 'menu', rect }, post, false);
    onAgentTarget({ openArtifacts: 'agent_target', id: 'b', op: 'menu', rect: { x: 1 } as never }, post, true);
    onAgentTarget({ openArtifacts: 'agent_target', id: 'c', op: 'models', rect, pick: 'made-up' }, post, true);
    assert.deepEqual(answers().map(([id, result]) => [id, result.is]), [['a', 'dismissed'], ['b', 'dismissed'], ['c', 'dismissed']]);
    assert.equal(useTargetMenu.getState().menu, null);
  });

  it('cannot apply what the person did not choose', async () => {
    api.assign = api.start = (async () => assert.fail('nothing may change hands')) as never;
    for (const pick of ['codex:c1', 'session:codex:c1', '']) onAgentTarget({ openArtifacts: 'agent_target', id: `x${pick}`, op: 'apply', pick }, post, true);
    await settled();
    assert.deepEqual(answers().map(([, result]) => result.is), ['failed', 'failed', 'failed']);
  });

  it('hands the artifact to a chosen session, once', async () => {
    const asked: unknown[] = [];
    api.assign = (async (...args: unknown[]) => (asked.push(args), { artifact: artifact({ owner: { ...claude, harness: 'codex', session: 'c1' } }) })) as never;
    const pick = pickOf(session);
    onAgentTarget({ openArtifacts: 'agent_target', id: 'go', op: 'apply', pick }, post, true);
    await settled();
    assert.deepEqual(asked, [['art_1', 'codex:c1', true]]);
    assert.deepEqual(answers().at(-1), ['go', { is: 'applied' }]);
    assert.equal(useShell.getState().artifact?.owner?.session, 'c1');
    onAgentTarget({ openArtifacts: 'agent_target', id: 'twice', op: 'apply', pick }, post, true);
    await settled();
    assert.equal(answers().at(-1)![1].is, 'failed');
    assert.equal(asked.length, 1);
  });

  it('starts a new session on the model it showed, and lets go of the artifact at once', async () => {
    const asked: unknown[][] = [];
    api.start = (async (...args: unknown[]) => (asked.push(args), { artifact: artifact({ owner: null, handedTo: { id: 'codex-app', title: 'Codex', at: 1, started: true } }) })) as never;
    const pick = pickOf(fresh);
    await settled();
    const said = sent.find((m) => m.openArtifacts === 'agent_target_ev');
    onAgentTarget({ openArtifacts: 'agent_target', id: 'go', op: 'apply', pick }, post, true);
    await settled();
    assert.deepEqual(asked, [['art_1', 'codex-app', undefined, { model: 'gpt', effort: 'high', move: true, release: true }]]);
    assert.deepEqual(answers().at(-1), ['go', { is: 'applied' }]);
    assert.ok(said === undefined || said.target.model?.text.includes('GPT'));
  });

  it('keeps the choice when it fails, and says the comment was not sent', async () => {
    let fail: Error = new ApiError('unavailable', 'it is away', 503);
    api.assign = (async () => {
      throw fail;
    }) as never;
    const pick = pickOf(session);
    onAgentTarget({ openArtifacts: 'agent_target', id: 'one', op: 'apply', pick }, post, true);
    await settled();
    const first = answers().at(-1)![1];
    assert.ok(first.is === 'failed' && /has not been sent/.test(first.error) && /it is away/.test(first.error));
    fail = new ApiError('timeout', 'slow', 504);
    onAgentTarget({ openArtifacts: 'agent_target', id: 'two', op: 'apply', pick }, post, true);
    await settled();
    const second = answers().at(-1)![1];
    assert.ok(second.is === 'failed' && /may have started/.test(second.error), 'a timeout does not say that nothing happened');
    assert.equal(useShell.getState().artifact?.owner?.session, 's1');
  });

  it('opens the session that does not listen; on a site, or a new one, through the owner\'s computer', async () => {
    const asked: unknown[][] = [];
    api.openSession = (async (...args: unknown[]) => (asked.push(args), { opened: true, mode: 'session' })) as never;
    const press = async (op: 'again' | 'fresh', offered: boolean, waits: boolean) => {
      onAgentTarget({ openArtifacts: 'agent_target', id: `${op}${asked.length}`, op }, post, offered, waits);
      await settled();
      return answers().at(-1)![1];
    };
    useShell.setState({ artifact: artifact({ owner: { ...claude, wakesIdle: false, openable: 'session' } }) });
    assert.deepEqual(await press('again', true, true), { is: 'applied', opened: true });
    assert.deepEqual(asked, [['art_1']]);
    const agent = { state: 'online', name: 'Claude', wakesIdle: false, opens: true, newIn: 'Claude Desktop' };
    useShell.setState({ boot: { ...boot, cloud: { role: 'owner', agent } } as unknown as ShellBoot, artifact: null });
    assert.deepEqual(await press('again', false, true), { is: 'applied', opened: true });
    assert.deepEqual(await press('fresh', false, true), { is: 'applied', opened: true });
    assert.deepEqual(asked.slice(1), [['art_1', false], ['art_1', true]]);
    assert.deepEqual(await press('again', false, false), { is: 'dismissed' }, 'a page that was told nothing opens nothing');
    api.openSession = (async () => {
      throw new ApiError('conflict', 'Your computer is not connected.', 409);
    }) as never;
    const failed = await press('fresh', false, true);
    assert.ok(failed.is === 'failed' && /not connected/.test(failed.error));
  });

  it('opens the app it waits for once more, and only one a person has to send in', async () => {
    const asked: unknown[][] = [];
    api.start = (async (...args: unknown[]) => (asked.push(args), { artifact: artifact({ owner: null, handedTo: { id: 'link:paseo', title: 'Paseo', at: 2 } }), opened: true })) as never;
    onAgentTarget({ openArtifacts: 'agent_target', id: 'owned', op: 'again' }, post, true);
    await settled();
    assert.deepEqual(answers().at(-1), ['owned', { is: 'dismissed' }]);
    useShell.setState({ artifact: artifact({ owner: null, handedTo: { id: 'link:paseo', title: 'Paseo', at: 1 } }) });
    onAgentTarget({ openArtifacts: 'agent_target', id: 'go', op: 'again' }, post, true);
    await settled();
    assert.deepEqual(answers().at(-1), ['go', { is: 'applied', opened: true }]);
    assert.equal(asked.length, 1);
  });
});
