/** Derived values the Shell's components share. */

import type { ArtifactRole, ArtifactView, CloudAgentView, ShellCloud } from '@openartifactsai/protocol';
import { useEffect, useState } from 'react';
import { cloudAgentBadge, mayAsk, roleOf } from '../lib/cloud.ts';
import { t } from '../lib/i18n.ts';
import { useDetailsHost } from './details-host.ts';
import { agentNameIn, canOpenSession, isWorking, openableOwnerMode, ownerState, shownTitle, type OpenOwnerMode, type OwnerState } from './model.ts';
import { useShell } from './store.ts';

/** The time, read again every `every` ms and when the tab shows again, for words such as "5 minutes ago". */
export function useNow(every = 30_000): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const tick = (): void => {
      if (document.visibilityState !== 'hidden') setNow(Date.now());
    };
    const timer = setInterval(tick, every);
    document.addEventListener('visibilitychange', tick);
    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', tick);
    };
  }, [every]);
  return now;
}

/** What the Shell calls the agent: the owner session's app's name for it, else the host's, else the boot's, else "Agent". */
export function useAgentName(): string {
  return useShell((state) => agentNameIn(state, t('agent')));
}

/** The artifact's title: the library's (it follows renames), else the boot's. */
export function useTitle(): string {
  // A type server's own Shell: the title its page last saved (`setDetailsHost`), else the boot's.
  const kept = useDetailsHost((state) => state.title);
  return useShell((state) => shownTitle(state, kept));
}

/** The owner session, as the library reports it. */
export function useOwner(): ArtifactView['owner'] {
  return useShell((state) => state.artifact?.owner ?? null);
}

/** The agent is working. */
export function useWorking(): boolean {
  const owner = useOwner();
  const report = useShell((state) => state.report);
  return isWorking(owner, report);
}

/**
 * On a cloud host, the owner's agent: the artifact's latest (`artifacts/changed` brings it again when the owner's
 * computer comes or goes), else the boot's. `null` locally and on a host that does not say.
 */
export function useCloudAgent(): CloudAgentView | null {
  return useShell((state) => (state.boot?.cloud ? (state.artifact?.agent ?? state.boot.cloud.agent ?? null) : null));
}

/** The owner status chip's state (on a cloud host, its agent's: no session owns a published artifact there). */
export function useOwnerState(): OwnerState {
  const owner = useOwner();
  const report = useShell((state) => state.report);
  const cloudAgent = useCloudAgent();
  if (cloudAgent && !isWorking(owner, report)) return cloudAgentBadge(cloudAgent);
  return ownerState(owner, report);
}

/** The host can show the owner session (never on a cloud host: the session runs on the owner's computer). */
export function useCanOpenSession(): boolean {
  const host = useShell((state) => state.host);
  const owner = useOwner();
  const cloud = useShell((state) => !!state.boot?.cloud);
  return !cloud && canOpenSession(host, owner);
}

/** How this page can open the owner session: via its embedding host, by session deep link, or by focusing its app. */
export function useOpenOwnerMode(): OpenOwnerMode | null {
  const host = useShell((state) => state.host);
  const owner = useOwner();
  const cloud = useShell((state) => !!state.boot?.cloud);
  return openableOwnerMode(host, owner, cloud);
}

/** A cloud host's boot data, or `null` for the local daemon and a type server. */
export function useCloud(): ShellCloud | null {
  return useShell((state) => state.boot?.cloud ?? null);
}

/** The person's role on this artifact ({@link roleOf}). */
export function useRole(): ArtifactRole {
  return useShell((state) => roleOf(state.boot));
}

/**
 * The person may ask the owner's agent from the Shell: never on a type server's own Shell; otherwise by role, and
 * for an editor on a cloud host while the owner allows it (as far as the sharing state shows).
 */
export function useMayAsk(): boolean {
  const standalone = useShell((state) => !!state.boot?.typeServer);
  const role = useRole();
  const settings = useShell((state) => state.share.view?.cloud?.settings ?? state.boot?.cloud?.settings);
  const allowed = useShell(({ boot, artifact }) => boot?.cloud && artifact?.id === boot.id ? artifact.permissions?.ask : undefined);
  return !standalone && (allowed ?? mayAsk(role, settings));
}
