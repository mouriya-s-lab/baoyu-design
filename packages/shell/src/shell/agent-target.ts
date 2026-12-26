/**
 * Choosing which agent session gets the person's comments, from the comment itself (`agent_target`, protocol
 * `shell.ts`). The page draws a small button and shows the words given here; the menu is the Shell's
 * (`components/AgentTargetMenu.tsx`), so a page never learns which other sessions there are, and it can only apply a
 * choice the person made in that menu.
 *
 * What is chosen takes the whole artifact over, as from the Ask pane: comments wake the session that has the artifact.
 * Nothing changes hands until the comment is sent (`apply`), and a failure leaves everything where it was.
 *
 * A comment that no session takes up by itself says so beside it, with the ways to go on ({@link waitingOf}): the
 * session that has the artifact but does not listen is opened in its app, where the person writes anything, or the
 * artifact goes to another one. On a site there is no menu, but its owner has their computer open either.
 */

import type { AgentTarget, AgentTargetOffer, AgentTargetResult, AgentWaiting, EmbedRect, PageToShell, SessionModelsResult, ShellToPage } from '@openartifactsai/protocol';
import { create } from 'zustand';
import { api, ApiError, errorText } from '../lib/api.ts';
import { cloudGoOn, cloudSyncedLine, mayComment, roleOf, syncsLater } from '../lib/cloud.ts';
import { t } from '../lib/i18n.ts';
import { openOnComputer, openOwnerSession, owned } from './actions.ts';
import { agentNameIn, keepLastModel, lastModels, modelPick, openableOwnerMode, type AssignableSession, type HandOverChoices, type ModelPick, type Owner } from './model.ts';
import { snapshotOf } from './snapshot.ts';
import { useShell, type ShellState } from './store.ts';

/** Someone the menu offers: a session there is, an app that starts one, or an app that opens for the person to send in. */
export type TargetChoice =
  | { kind: 'session'; id: string; key: string; app: string; name: string; agentName: string; running: boolean; seenAt?: string }
  | { kind: 'app'; id: string; adapter: string; harness: string; app: string; agentName: string; models: boolean }
  | { kind: 'link'; id: string; adapter: string; harness: string; app: string; agentName: string; pluginMissing?: true };

/** What an app's agent is called when the daemon does not say: the app's name, or the agent's in `Paseo · Claude`. */
const agentOf = (said: string | undefined, app: string): string => said || app.split(' · ').pop()!;

/**
 * The menu's rows below the session that has the artifact (`ownerKey`, left out of them): the other sessions, online
 * ones first, and the new conversations, those that start by themselves first and an app without the plugin last.
 */
export function targetChoices(choices: HandOverChoices | null, ownerKey: string | null): { sessions: TargetChoice[]; fresh: TargetChoice[] } {
  if (!choices) return { sessions: [], fresh: [] };
  const seen = new Set(ownerKey ? [ownerKey] : []);
  const session = (s: AssignableSession): TargetChoice[] => {
    if (seen.has(s.key)) return [];
    seen.add(s.key);
    return [{ kind: 'session', id: `session:${s.key}`, key: s.key, app: s.app, name: s.name, agentName: agentOf(s.agentName, s.app), running: s.running, ...(s.seenAt ? { seenAt: s.seenAt } : {}) }];
  };
  const links = [...choices.links].sort((a, b) => Number(!!a.pluginMissing) - Number(!!b.pluginMissing));
  return {
    sessions: [...choices.sessions, ...choices.recent].flatMap(session),
    fresh: [
      ...choices.apps.map((a): TargetChoice => ({ kind: 'app', id: `app:${a.adapter}`, adapter: a.adapter, harness: a.harness, app: a.label, agentName: agentOf(a.agentName, a.label), models: a.models })),
      ...links.map((a): TargetChoice => ({ kind: 'link', id: `app:${a.adapter}`, adapter: a.adapter, harness: a.harness, app: a.label, agentName: agentOf(a.agentName, a.label), ...(a.pluginMissing ? { pluginMissing: true as const } : {}) })),
    ],
  };
}

/** What the session that has the artifact is called: its title in its own records, else what the list calls it. */
export const ownerNameOf = (owner: Owner, choices: HandOverChoices | null): string =>
  owner.sessionTitle || [...(choices?.sessions ?? []), ...(choices?.recent ?? [])].find((s) => s.key === ownerKeyOf(owner))?.name || t('targetThisSession');

/** How many of the other sessions the menu shows before "N more"; one more than this is shown rather than counted. */
export const SESSIONS_SHOWN = 3;

/** The key of the session that has the artifact, as `artifacts.assign` takes it. */
export const ownerKeyOf = (owner: Pick<Owner, 'harness' | 'session'> | null | undefined): string | null => (owner?.session ? `${owner.harness}:${owner.session}` : null);

/** What the page's buttons say; `null` where the person cannot choose who gets their comments. */
export function targetOffer(state: Pick<ShellState, 'boot' | 'artifact' | 'host'>): AgentTargetOffer | null {
  const { boot, artifact } = state;
  if (!boot || boot.cloud || boot.typeServer || snapshotOf(boot) || roleOf(boot) !== 'owner') return null;
  const owner = artifact?.owner ?? null;
  const agent = agentNameIn(state, owner?.harnessTitle ?? owner?.harness ?? t('agent'));
  const waiting = waitingOf(state);
  return {
    choose: t('targetChoose'),
    ...(owner ? { now: t('targetNow', { session: owner.sessionTitle ? `${agent} · ${owner.sessionTitle}` : agent }) } : {}),
    ...(waiting ? { waiting } : {}),
  };
}

/**
 * What the artifact's comments wait for now, and how its owner goes on; `null` while a session takes them up by itself.
 * On a site whose owner's computer syncs from time to time, everyone who may comment hears when it last did (`later`).
 */
export function waitingOf(state: Pick<ShellState, 'boot' | 'artifact' | 'host'>): AgentWaiting | null {
  const { boot, artifact, host } = state;
  if (!boot || boot.typeServer || snapshotOf(boot)) return null;
  const mine = roleOf(boot) === 'owner';
  const there = boot.cloud ? (artifact?.agent ?? boot.cloud.agent) : undefined;
  if (syncsLater(there) && mayComment(roleOf(boot))) {
    const said = cloudSyncedLine(there.syncedAt, mine, boot.userName);
    return { text: t(said.key, said.vars), later: true };
  }
  if (!mine) return null;
  if (boot.cloud) {
    const agent = there;
    const ways = cloudGoOn(agent, true);
    if (!agent || !ways) return null;
    return {
      text: agent.unowned ? t('targetNone') : t(ways.opens ? 'targetAsleepOpen' : 'targetAsleep', { agent: agent.name }),
      ...(ways.opens ? { again: t('goOnOpen') } : {}),
      ...(ways.newIn ? { fresh: t('goOnFresh', { app: ways.newIn }) } : {}),
    };
  }
  const owner = artifact?.owner;
  const handedTo = artifact?.handedTo;
  if (owner) {
    if (owner.wakesIdle !== false) return null;
    const mode = openableOwnerMode(host, owner, false);
    const app = owner.harnessTitle ?? owner.harness;
    return {
      text: t(mode ? 'targetAsleepOpen' : 'targetAsleep', { agent: agentNameIn(state, app) }),
      ...(mode ? { again: mode === 'app' ? t('openInApp', { app }) : t('targetOpenSession') } : {}),
      other: t('targetElse'),
    };
  }
  if (!handedTo) return { text: t('targetNone'), other: t('targetFirst') };
  return {
    text: t(handedTo.started ? 'targetStarting' : 'targetOpened', { app: handedTo.title }),
    ...(handedTo.started ? {} : { again: t('targetAgain') }),
    other: t('targetOther'),
  };
}

interface Kept {
  choice: TargetChoice;
  /** The model the person picked for a new session; none picked: the one they used last there. */
  on?: ModelPick;
}

/** The menu that is open, and the page's message it answers. */
export interface OpenTargetMenu {
  id: string;
  op: 'menu' | 'models';
  /** The page's button, in the page frame's viewport. */
  rect: EmbedRect;
  /** What the page has chosen, if anything. */
  pick: string | null;
}

export const useTargetMenu = create<{ menu: OpenTargetMenu | null; lists: Record<string, SessionModelsResult> }>(() => ({ menu: null, lists: {} }));

/** The choices handed to the page, by the name it knows them by. The oldest go: a page asks for one or two. */
const picks = new Map<string, Kept>();
const PICKS_KEPT = 50;
let seq = 0;
/** Not guessable from one page load to the next: a name only means what this Shell gave out. */
const series = Math.random().toString(36).slice(2, 8);
let toPage: (message: ShellToPage) => void = () => {};

export const keptPick = (pick: string | null | undefined): Kept | null => (pick ? (picks.get(pick) ?? null) : null);

function storage(): Storage | null {
  try {
    return localStorage;
  } catch {
    return null;
  }
}

/** The models a new session of `adapter` can run on, asked once per page. */
const asking = new Map<string, Promise<SessionModelsResult>>();
function modelsOf(adapter: string): Promise<SessionModelsResult> {
  let asked = asking.get(adapter);
  if (!asked) {
    asked = api.sessionModels(adapter).then((list) => {
      useTargetMenu.setState((state) => ({ lists: { ...state.lists, [adapter]: list } }));
      // Nothing listed can be an app that was not ready: the next menu asks again.
      if (!list.models.length) asking.delete(adapter);
      return list;
    });
    asking.set(adapter, asked);
  }
  return asked;
}

/** The model and effort a kept choice starts on, from what its app lists. */
export function pickedModel(kept: Kept, list: SessionModelsResult | null | undefined): ModelPick {
  return kept.choice.kind === 'app' ? modelPick(list, kept.on ?? lastModels(storage())[kept.choice.harness]) : { model: '', effort: '' };
}

function modelLine(kept: Kept, list: SessionModelsResult | undefined): AgentTarget['model'] {
  if (kept.choice.kind !== 'app' || !kept.choice.models || (list && !list.models.length)) return undefined;
  const choose = t('targetModel');
  if (!list) return { text: t('startModelsLoading'), choose, loading: true };
  const on = pickedModel(kept, list);
  const model = list.models.find((m) => m.id === on.model);
  if (!model) return { text: t('startModelDefault'), choose };
  const effort = model.efforts?.find((e) => e.id === on.effort);
  return { text: effort ? t('modelWithEffort', { model: model.label, effort: effort.label }) : model.label, choose };
}

/** What the page shows of a choice. */
export function targetOf(pick: string, kept: Kept, list?: SessionModelsResult): AgentTarget {
  const { choice } = kept;
  const model = modelLine(kept, list);
  const does = choice.kind === 'link'
    ? t(choice.pluginMissing ? 'targetNoPlugin' : 'targetOpens', { app: choice.app })
    : choice.kind === 'app'
      ? t('targetStarts', { app: choice.app })
      : choice.running
        ? t('targetBusy')
        : '';
  return {
    pick,
    kind: choice.kind,
    agentName: choice.agentName,
    label: t('targetLabel', { agent: choice.agentName, session: choice.kind === 'session' ? choice.name : t('targetNew') }),
    note: [does, t('targetLater')].filter(Boolean).join(' '),
    ...(model ? { model } : {}),
  };
}

const answer = (id: string, result: AgentTargetResult): void => toPage({ openArtifacts: 'agent_target_r', id, result });

/** Closes the menu and tells the page what came of it. */
export function closeTargetMenu(result: AgentTargetResult = { is: 'dismissed' }): void {
  const { menu } = useTargetMenu.getState();
  if (!menu) return;
  useTargetMenu.setState({ menu: null });
  answer(menu.id, result);
}

/** The person chose `choice` (`null`: the session that has the artifact), or a model for the one already chosen. */
export function chooseTarget(choice: TargetChoice | null, on?: ModelPick): void {
  if (!choice) return closeTargetMenu({ is: 'stay' });
  const kept: Kept = { choice, ...(on ? { on } : {}) };
  const pick = `${series}-${++seq}`;
  picks.set(pick, kept);
  for (const old of picks.keys()) {
    if (picks.size <= PICKS_KEPT) break;
    picks.delete(old);
  }
  const { lists } = useTargetMenu.getState();
  const list = choice.kind === 'app' ? lists[choice.adapter] : undefined;
  closeTargetMenu({ is: 'picked', target: targetOf(pick, kept, list) });
  if (choice.kind === 'app' && choice.models && !list) {
    void modelsOf(choice.adapter).then((asked) => picks.has(pick) && toPage({ openArtifacts: 'agent_target_ev', target: targetOf(pick, kept, asked) }));
  }
}

/** Why the artifact did not go to the choice, and that the comment did not go either. */
function failure(choice: Pick<TargetChoice, 'kind' | 'app' | 'agentName'>, error: unknown): AgentTargetResult {
  if (error instanceof ApiError && error.code === 'timeout') return { is: 'failed', error: t('targetNoAnswer', { agent: choice.agentName }) };
  return { is: 'failed', error: t(choice.kind === 'link' ? 'targetNotOpened' : 'targetNotTaken', { agent: choice.agentName, app: choice.app, error: errorText(error) }) };
}

async function apply(pick: string): Promise<AgentTargetResult> {
  const id = useShell.getState().boot?.id;
  const kept = picks.get(pick);
  if (!id || !kept) return { is: 'failed', error: t('targetGone') };
  const { choice } = kept;
  try {
    if (choice.kind === 'session') {
      owned((await api.assign(id, choice.key, true)).artifact);
      picks.delete(pick);
      return { is: 'applied' };
    }
    // Not before its models are known: the session starts on the one the person sees.
    const list = choice.kind === 'app' && choice.models ? await modelsOf(choice.adapter) : null;
    const on = pickedModel(kept, list);
    const out = await api.start(id, choice.adapter, undefined, { ...on, move: true, release: true });
    if (list?.models.length) keepLastModel(storage(), choice.harness, on);
    owned(out.artifact);
    picks.delete(pick);
    return { is: 'applied', ...(out.opened ? { opened: true as const } : {}) };
  } catch (error) {
    return failure(choice, error);
  }
}

/** On a site: has the owner's computer open the artifact's session, or with `fresh` an app with a new one. */
async function openThere(fresh: boolean): Promise<AgentTargetResult> {
  const { boot, artifact } = useShell.getState();
  const agent = artifact?.agent ?? boot?.cloud?.agent;
  const ways = cloudGoOn(agent, !!boot && roleOf(boot) === 'owner');
  if (!agent || !ways || !(fresh ? ways.newIn : ways.opens)) return { is: 'dismissed' };
  const error = await openOnComputer(fresh ? ways.newIn! : agent.name, fresh);
  return error ? { is: 'failed', error } : { is: 'applied', opened: true };
}

/** Opens the session that has the artifact, or the app it waits for once more. */
async function again(): Promise<AgentTargetResult> {
  const { boot, artifact } = useShell.getState();
  if (boot?.cloud) return openThere(false);
  // Says itself what went wrong.
  if (artifact?.owner) return (await openOwnerSession()) ? { is: 'applied', opened: true } : { is: 'dismissed' };
  const handedTo = artifact && !artifact.owner ? artifact.handedTo : undefined;
  if (!boot || !handedTo || handedTo.started) return { is: 'dismissed' };
  try {
    owned((await api.start(boot.id, handedTo.id, undefined, { release: true })).artifact);
    return { is: 'applied', opened: true };
  } catch (error) {
    return { is: 'failed', error: t('couldNotOpenApp', { app: handedTo.title, error: errorText(error) }) };
  }
}

const side = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);

/**
 * An `agent_target` of the page. `offered`: this Shell told the page the person can choose; `waits`: that comments wait,
 * with the ways to go on. A page that asks all the same hears that nothing was chosen.
 */
export function onAgentTarget(message: Extract<PageToShell, { openArtifacts: 'agent_target' }>, post: (message: ShellToPage) => void, offered: boolean, waits = offered): void {
  toPage = post;
  const { id, op } = message;
  if (typeof id !== 'string' || !id || id.length > 64) return;
  if (op === 'again' || op === 'fresh') {
    if (!waits) return answer(id, { is: 'dismissed' });
    return void (op === 'fresh' ? openThere(true) : again()).then((result) => answer(id, result));
  }
  if (!offered) return answer(id, { is: 'dismissed' });
  if (op === 'apply') return void apply(String(message.pick)).then((result) => answer(id, result));
  if (op !== 'menu' && op !== 'models') return answer(id, { is: 'dismissed' });
  const { rect } = message;
  const pick = typeof message.pick === 'string' && picks.has(message.pick) ? message.pick : null;
  closeTargetMenu();
  if (!rect || ![rect.x, rect.y, rect.width, rect.height].every(side) || (op === 'models' && !pick)) return answer(id, { is: 'dismissed' });
  const kept = keptPick(pick);
  if (op === 'models' && kept?.choice.kind === 'app') void modelsOf(kept.choice.adapter);
  useTargetMenu.setState({ menu: { id, op, rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height }, pick } });
}
