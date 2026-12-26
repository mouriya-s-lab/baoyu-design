/**
 * Whether an `open-artifacts` command runs inside an agent's session, and which of the person's own decisions it then
 * refuses.
 *
 * Each harness profile's markers and sessionEnv identify commands in an agent session. The person's agentAccess
 * setting applies to all those sessions. In protected mode they can still delegate publishing for individual sites.
 * Keep the caller's identity even for delegated operations so the daemon can record who asked.
 *
 * This is a guard rail, not a security boundary. The agent runs as the person's operating-system user: it can unset
 * the variables, call the daemon's routes with the token in `daemon.json`, or edit `settings.json`. What the guard
 * does is make the honest path the easy one; what the daemon does (`daemon.ts`, `askedBy`) is write every publish,
 * unpublish, data confirmation, site change and auto-publish change to its log with who asked, so a person can see
 * what happened.
 */

import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { sharingOf, type HostPlace, type OpenArtifactsSettings } from '@openartifactsai/protocol';
import { currentHost } from './embedding-host.ts';
import { personStep } from './person-step.ts';

/** An agent session a command runs in. */
export interface AgentSession {
  /** The harness, e.g. `claude-code`. */
  harness: string;
  /** The variable that gave it away, e.g. `CLAUDECODE`. */
  variable: string;
  /** The session id, from the harness profile's `sessionEnv`, when it is set. */
  session: string | null;
}

const VARIABLE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const NAME = /^[a-z0-9][a-z0-9._-]{0,63}$/i;

/** What the profiles say about one harness's variables. */
interface HarnessVariables {
  /** Variables that mark its agent's commands (`markers`, then `sessionEnv`). */
  markers: string[];
  /** Variables that hold its session id (`sessionEnv`). */
  session: string[];
}

/**
 * Every harness's variables in these profile folders, in order (the folders in the order given, the files in each by
 * name). A harness with a file in more than one folder gets the union of them: whatever a later file says, it never
 * takes away a variable an earlier one named. Files of every source count, shipped, adapter-reported and the person's,
 * so no profile can switch off the guard for an agent another one recognises.
 */
function harnessVariables(profileDirs: readonly string[]): Map<string, HarnessVariables> {
  const found = new Map<string, HarnessVariables>();
  for (const dir of profileDirs) {
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      continue;
    }
    for (const file of names.sort()) {
      if (!file.endsWith('.json')) continue;
      const harness = file.slice(0, -'.json'.length);
      if (!NAME.test(harness)) continue;
      let profile: { markers?: unknown; sessionEnv?: unknown };
      try {
        profile = JSON.parse(readFileSync(join(dir, file), 'utf8')) as typeof profile;
      } catch {
        continue; // not a profile: skip it
      }
      if (!profile || typeof profile !== 'object') continue;
      let entry = found.get(harness);
      if (!entry) found.set(harness, (entry = { markers: [], session: [] }));
      const markers = Array.isArray(profile.markers) ? profile.markers.filter((m): m is string => typeof m === 'string' && VARIABLE.test(m)) : [];
      const sessionEnv = typeof profile.sessionEnv === 'string' && VARIABLE.test(profile.sessionEnv) ? profile.sessionEnv : null;
      for (const marker of [...markers, ...(sessionEnv ? [sessionEnv] : [])]) if (!entry.markers.includes(marker)) entry.markers.push(marker);
      if (sessionEnv && !entry.session.includes(sessionEnv)) entry.session.push(sessionEnv);
    }
  }
  return found;
}

/**
 * Every variable that marks an agent's command, by variable -> harness: each profile's `markers` and `sessionEnv` in
 * `profileDirs` (the shipped profiles, then the person's `<home>/harnesses`, which also holds what adapters reported).
 * A variable two harnesses name goes to the first. Tests and the e2e runner remove these from their own environment,
 * since they may themselves run inside an agent's session.
 */
export function agentVariables(profileDirs: readonly string[] = []): Map<string, string> {
  const all = new Map<string, string>();
  for (const [harness, { markers }] of harnessVariables(profileDirs)) for (const variable of markers) if (!all.has(variable)) all.set(variable, harness);
  return all;
}

/** The agent session this process runs in, from its environment, or `null` (a person's own terminal). */
export function agentSessionOf(env: Readonly<Record<string, string | undefined>>, profileDirs: readonly string[] = []): AgentSession | null {
  const harnesses = harnessVariables(profileDirs);
  for (const [variable, harness] of agentVariables(profileDirs)) {
    if (!env[variable]) continue;
    // The session id is the harness's own session variable when it is set (a marker such as CLAUDECODE says only
    // "in Claude Code").
    const sessionVariable = harnesses.get(harness)?.session.find((name) => env[name]);
    return { harness, variable, session: sessionVariable ? env[sessionVariable]! : null };
  }
  return null;
}

/** A command that requires the owner or a specific grant in an agent session. */
export type PersonAct =
  | 'publish'
  | 'unpublish'
  | 'data'
  | 'remote-add'
  | 'remote-remove'
  | 'remote-default'
  | 'remote-auto'
  | 'harness-add'
  | 'harness-remove'
  | 'runtime-update'
  | 'runtime-pin'
  | 'runtime-policy'
  | 'type-enable'
  | 'type-disable'
  | 'type-trust'
  | 'type-untrust'
  | 'owner-access'
  | 'agent-access'
  | 'config-set'
  | 'type-install'
  | 'type-update'
  | 'type-uninstall'
  | 'type-publish'
  | 'type-unpublish'
  | 'marketplace-add'
  | 'marketplace-remove'
  | 'marketplace-update'
  | 'share-login'
  | 'share-logout'
  | 'share-start'
  | 'share-update'
  | 'share-auto'
  | 'share-settings'
  | 'share-stop'
  | 'folder-share'
  | 'folder-stop'
  | 'folder-follow'
  | 'daemon-restart'
  | 'agent-plugin'
  | 'agent-skill'
  | 'artifact-unrestrict'
  | 'media-sources'
  | 'send'
  | 'send-targets';

/**
 * Where a person does an act in an app that carries Open Artifacts (`personStep`): it stands for the act's panel and
 * its command line, which such an app may not have. The rest are its settings.
 */
function hostPlaceOf(act: PersonAct): HostPlace {
  if (act === 'type-install' || act === 'type-update' || act === 'type-uninstall') return 'templates';
  if (act.startsWith('marketplace-')) return 'marketplaces';
  return SHARE_ACTIONS.has(act) || act === 'data' || act === 'folder-follow' || act === 'share-login' || act === 'share-logout' || act === 'type-publish' || act === 'type-unpublish' || act.startsWith('remote-') ? 'sharing' : 'settings';
}

/** What each act is, in the refusal. */
const ACT_TEXT: Record<PersonAct, { what: string; panel: string }> = {
  publish: { what: 'Publishing an artifact to a site', panel: 'publish it from the artifact’s Share panel' },
  unpublish: { what: 'Taking an artifact off its site', panel: 'unpublish it from the artifact’s Share panel' },
  data: { what: 'Publishing a dashboard’s data (the rows from their connectors)', panel: 'publish its data from the dashboard’s Share panel' },
  'remote-add': { what: 'Connecting this computer to a site', panel: 'connect the site from an artifact’s Share panel' },
  'remote-remove': { what: 'Removing a site', panel: 'remove it' },
  'remote-default': { what: 'Choosing the default site', panel: 'choose it in an artifact’s Share panel' },
  'remote-auto': { what: 'Turning automatic publishing on or off', panel: 'switch it in an artifact’s Share panel' },
  // A profile is standing configuration, and the person's own may carry a command the daemon runs (`nudge`).
  'harness-add': { what: 'Adding a harness profile', panel: 'read the profile and add it' },
  'harness-remove': { what: 'Removing a harness profile', panel: 'remove it' },
  // Code from the registry that the daemon will run: the person's call, like the profile.
  'runtime-update': { what: 'Updating the Open Artifacts runtime', panel: 'run the update' },
  'runtime-pin': { what: 'Pinning the Open Artifacts runtime to a version range', panel: 'set the pin' },
  'runtime-policy': { what: 'Changing the Open Artifacts runtime update policy', panel: 'set the policy' },
  // Which types run on this computer: a project's types run code from that project once it is trusted.
  'type-enable': { what: 'Turning a type on', panel: 'switch it on in the Types tab of the home page' },
  'type-disable': { what: 'Turning a type off', panel: 'switch it off in the Types tab of the home page' },
  'type-trust': { what: "Trusting a project's types", panel: 'trust the project in the Types tab of the home page' },
  'type-untrust': { what: "Taking back the trust in a project's types", panel: 'run the command' },
  // Where artifacts go and the like: standing configuration of this computer or of a repository.
  'owner-access': { what: 'Managing remote access to the whole library', panel: 'run the command' },
  'agent-access': { what: 'Changing the permissions of agent sessions', panel: 'choose agent access in Settings' },
  'config-set': { what: 'Changing an Open Artifacts setting', panel: 'run the command' },
  // Another publisher's type, whose instructions agents will be given: the person reads it and decides.
  'type-install': { what: 'Installing a type', panel: 'install it from the Types tab of the home page, where they read it first' },
  'type-update': { what: 'Updating an installed type', panel: 'update it from the Types tab of the home page' },
  'type-uninstall': { what: 'Uninstalling a type', panel: 'uninstall it from the Types tab of the home page' },
  // A type's pages and instructions go to everyone who opens its artifacts on the site.
  'type-publish': { what: 'Publishing a type to a site', panel: 'run the command' },
  'type-unpublish': { what: 'Taking a type off a site', panel: 'run the command' },
  // Where the home page's Templates lists types from, whose publishers' words and packages the person reads and decides on.
  'marketplace-add': { what: 'Adding a marketplace', panel: 'add it from Templates on the home page' },
  'marketplace-remove': { what: 'Removing a marketplace', panel: 'remove it from Templates on the home page' },
  'marketplace-update': { what: 'Reading a marketplace again', panel: 'refresh it from Templates on the home page' },
  // Anyone with the link sees what goes to the share service.
  'share-logout': { what: 'Signing this computer out of the share service', panel: 'run the command' },
  'share-login': { what: 'Signing this computer in to the share service', panel: 'run the command' },
  'share-start': { what: 'Sharing an artifact to the web (anyone with the link can see it)', panel: 'run the command' },
  'share-update': { what: 'Updating an artifact shared to the web', panel: 'run the command' },
  'share-auto': { what: 'Turning automatic updates of a shared artifact on or off', panel: 'run the command' },
  'share-settings': { what: 'Changing a shared artifact’s settings on the web', panel: 'run the command' },
  'share-stop': { what: 'Stopping sharing an artifact to the web', panel: 'run the command' },
  // A shared folder is a link to every artifact in its tree at once; `follow auto` files new ones in it by themselves.
  'folder-share': { what: 'Sharing a library folder to a site (whoever has its link can open every artifact in it)', panel: 'share it from the Library' },
  'folder-stop': { what: 'Stopping sharing a library folder', panel: 'stop it from the Library' },
  'folder-follow': { what: 'Letting a library folder file new artifacts of its source by itself (follow auto)', panel: 'run the command' },
  // Every harness's connection drops and every open page reconnects: the person's call, not one session's.
  'daemon-restart': { what: 'Restarting the Open Artifacts daemon (every connected app and open page reconnects)', panel: 'restart it' },
  // What another agent app loads and runs.
  'agent-plugin': { what: 'Installing, updating or removing the Open Artifacts plugin of an agent app', panel: 'do it in Open Artifacts Desktop (Agent plugins in the sidebar)' },
  'agent-skill': { what: 'Installing, updating or removing a copy of the Open Artifacts skill', panel: 'do it in Open Artifacts Desktop (Agent plugins in the sidebar)' },
  // A media source holds a key and runs a program: the person's to set up, change and test, at every access level.
  'media-sources': { what: 'Setting up, changing or testing a media source (sound, pictures or video), or who makes a kind first', panel: 'do it in the model settings of the home page' },
  // The document leaves this computer for a place the person set up; setting one up takes its keys and a sign-in.
  send: { what: 'Sending an artifact to another service', panel: 'send it from the Export page of the artifact’s Share panel' },
  'send-targets': { what: 'Setting up, changing, testing or signing in to a send target', panel: 'do it in Settings → Send targets on the home page' },
  // An artifact made with someone else's template contains their HTML. Lifting its limits requires full access.
  'artifact-unrestrict': { what: "Lifting the restriction of an artifact made with someone else's template", panel: 'read it, then lift it from its page' },
};

// Sharing delegates individual artifacts and folders. Connecting accounts, sending live connector rows, installing
// code and changing standing defaults all require a separate decision.
const SHARE_ACTIONS = new Set<PersonAct>([
  'publish', 'unpublish', 'share-start', 'share-update', 'share-auto', 'share-settings', 'share-stop', 'folder-share', 'folder-stop', 'send',
]);

// Never delegated, whatever the access level: an agent's own permissions, remote access to the library, media sources
// and send targets (their keys, like model sources and the person's answers to a page's model and media calls, which no
// level hands to an agent either: the daemon's `media.*` and `grants.*` routes, and those of `send.*` that set targets
// up, refuse an agent session at every level).
const PERSON_ONLY = new Set<PersonAct>(['agent-access', 'owner-access', 'media-sources', 'send-targets']);

/** An agent cannot grant its own permissions, even with full CLI access. */
export function agentMay(act: PersonAct, remote: string | null | undefined, settings: SharingKeys): boolean {
  if (PERSON_ONLY.has(act)) return false;
  if (settings.agentAccess === 'full' || (settings.agentAccess === 'sharing' && SHARE_ACTIONS.has(act))) return true;
  return (act === 'publish' || act === 'unpublish') && !!remote && sharingOf(settings).sites[remote]?.agentMayPublish === true;
}

/** The settings {@link agentMay} reads. */
type SharingKeys = Pick<OpenArtifactsSettings, 'agentAccess' | 'remotes' | 'share' | 'cloud' | 'sharing'>;

/** An agent app's plugin an `agent-plugin` command changes: the app (`doubao`) and what is done to it. */
export interface PluginAct {
  app: string;
  action: string;
}

/**
 * Whether `agent` may change `plugin` itself. One case: Doubao Work's own agent installs or updates Doubao Work's
 * plugin (`agents install doubao`, `agents update doubao`, nothing more), as the prompt Desktop and the guide give
 * the person asks it to: the plugin is uploaded to the person's own Doubao account, whose sign-in the person approves
 * on Doubao's page, and nothing changes in another app. Nothing else, and no other harness, has an exception.
 */
export function agentMayChangePlugin(agent: AgentSession | null, plugin: PluginAct | null | undefined): boolean {
  return !!agent && !!plugin && agent.harness === 'doubao' && plugin.app === 'doubao' && (plugin.action === 'install' || plugin.action === 'update');
}

/**
 * The refusal for `act` inside `agent`, or `null` when it may go ahead (no agent session, the person allowed it, an
 * `agent-plugin` act on `plugin` that {@link agentMayChangePlugin} lets that agent do, or installing an entry of the
 * official marketplace when `officialTemplate` is true). `command` is the command line
 * to give the person, e.g. `open-artifacts publish art_x --remote work`. The last sentence is the one an agent acts on.
 */
export function personOnlyRefusal(
  act: PersonAct,
  agent: AgentSession | null,
  options: { remote?: string | null; settings: SharingKeys; command: string; plugin?: PluginAct | null; officialTemplate?: boolean },
): string | null {
  if (!agent || agentMay(act, options.remote, options.settings)) return null;
  if (act === 'agent-plugin' && agentMayChangePlugin(agent, options.plugin)) return null;
  if (act === 'type-install' && options.officialTemplate === true) return null;
  const text = ACT_TEXT[act];
  const inside = `${text.what} is the person's decision, and this command runs inside an agent session (${agent.harness}: ${agent.variable} is set), so it was not done.`;
  if (currentHost()) return `Only the person can do this.\n${inside}\n${personStep(hostPlaceOf(act), 'do it', '')}`;
  const scope = PERSON_ONLY.has(act) ? 'Only the person can do this.'
    : `This requires ${SHARE_ACTIONS.has(act) ? 'Allow sharing or Full access' : 'Full access'} in Settings → Access & limits → Agent permissions.`;
  return (
    `${scope}\n${inside}\n` +
    `Ask the person to ${text.panel}, or to run \`${options.command}\` in their own terminal.`
  );
}

/** What `open-artifacts publish` does about a dashboard's live data once the page is published. */
export type DataChoice =
  /** Nothing to decide: no live query, or its data is published already. */
  | 'none'
  /** Ask the person at the terminal (the Share panel's question). */
  | 'ask'
  /** Published without its rows: no terminal to ask at. */
  | 'no-terminal'
  /** Published without its rows: an agent session never confirms data. */
  | 'agent';

/**
 * {@link DataChoice}: a dashboard with live queries whose data is not confirmed is asked about only when a person
 * can answer (stdin and stdout are a terminal, and no agent session); otherwise it is published without its rows and
 * the command says how to add them.
 */
export function dataChoice(options: { live: boolean; confirmed: boolean; agent: AgentSession | null; interactive: boolean }): DataChoice {
  if (!options.live || options.confirmed) return 'none';
  if (options.agent) return 'agent';
  return options.interactive ? 'ask' : 'no-terminal';
}

/** The question `open-artifacts publish` asks at a terminal, as the Share panel does. */
export const DATA_QUESTION = 'This publishes the rows from your connectors to everyone the dashboard is shared with. Publish the data too? [y/N] ';

/** Whether an answer to {@link DATA_QUESTION} is yes. */
export function saidYes(answer: string): boolean {
  return /^\s*y(es)?\s*$/i.test(answer);
}

/** What `open-artifacts publish` prints when a dashboard went up without its rows. */
export function dataLeftOut(id: string, choice: 'no-terminal' | 'agent'): string {
  const how = `Its live data was not published: the page there shows no figures until the person publishes the data${currentHost() ? '' : `, from the dashboard's Share panel ("Publish its data") or with \`open-artifacts publish ${id}\` in their own terminal, which asks`}.`;
  return choice === 'agent' ? `${how} Publishing connector rows from an agent session requires full access and an explicit --data request with open-artifacts share.` : how;
}
