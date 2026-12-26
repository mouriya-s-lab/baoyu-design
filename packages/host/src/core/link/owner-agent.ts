/**
 * The owner's agent as an artifact's pages know it (`typeApi.presence`), for both hosts' rooms: whether the owner's
 * computer is connected, what the agent is called, and whether what a page sends starts a turn in its session.
 *
 * The connection alone does not say the last one. A session that was closed, or that no longer listens, takes what is
 * sent only on its next turn, which the person has to start. The computer knows, and says so of each artifact it
 * published (`link.agents`, `Catalog.reportAgents`); its last word counts while it is connected. A computer that said
 * nothing (an older Open Artifacts) is taken to wake its agent. One that keeps its own copy and syncs it from time to
 * time is not connected in between: pages are told when it last synced (`syncedAt`).
 */

import type { TypeApiPresence } from '@openartifactsai/protocol';
import type { Catalog } from '../catalog/catalog.ts';
import { MCP_HARNESS, MCP_PRESENT_MS } from '../mcp/oauth.ts';
import type { AgentTokenRecord, ArtifactRow } from '../types.ts';
import { requestsPresence } from './outbox.ts';

/** The agent name shown when the owner has never linked one. */
export const DEFAULT_AGENT_NAME = 'Agent';

/** A user's agent tokens that are not revoked, the most recently used first (the newest when none was used). */
export async function liveAgentTokens(catalog: Pick<Catalog, 'listAgentTokens'>, userId: string): Promise<AgentTokenRecord[]> {
  const live = (await catalog.listAgentTokens(userId)).filter((t) => t.revokedAt === null);
  return live.sort((a, b) => (b.usedAt ?? b.createdAt).localeCompare(a.usedAt ?? a.createdAt));
}

/** The MCP client among `live` ({@link liveAgentTokens}) used within {@link MCP_PRESENT_MS}, the latest first. */
export function recentMcpToken(live: readonly AgentTokenRecord[], now: Date): AgentTokenRecord | undefined {
  const since = now.getTime() - MCP_PRESENT_MS;
  return live.find((t) => t.harness === MCP_HARNESS && t.usedAt !== null && Date.parse(t.usedAt) >= since);
}

/** What an artifact's pages are told of its owner's agent, and where what they sent stands. */
export async function ownerPresence(
  catalog: Pick<Catalog, 'listAgentTokens' | 'requestsOf' | 'agentOf'>,
  artifact: Pick<ArtifactRow, 'id' | 'ownerUser'>,
  online: boolean,
  now: Date,
): Promise<TypeApiPresence> {
  const [standing, said, live] = await Promise.all([requestsPresence(catalog, artifact.id), catalog.agentOf(artifact.id), liveAgentTokens(catalog, artifact.ownerUser)]);
  // A wake is always kept in the outbox (`canSend`); it reaches the agent at once only while its Link is connected.
  if (online) {
    const name = said?.name || live[0]?.label || DEFAULT_AGENT_NAME;
    // No session has it on the owner's computer: the same answer as that computer's own pages get.
    if (said?.unowned) return { ...standing, presence: 'none', canSend: true, canSendSession: false, busy: false, agentName: name };
    return { ...standing, presence: 'online', canSend: true, canSendSession: true, busy: false, agentName: name, ...(said && !said.wakesIdle ? { wakesIdle: false } : {}) };
  }
  const away = { ...standing, ...(said?.syncedAt ? { syncedAt: said.syncedAt } : {}), presence: 'offline' as const, canSend: true, busy: false, wakesIdle: false };
  // No Link, but an MCP client in recent use: its agent reads what is sent when it next calls (an MCP tool hands
  // wakes over), as a local ChatGPT does: there, not woken while it idles.
  const mcp = recentMcpToken(live, now);
  if (mcp) return { ...away, canSendSession: true, agentName: mcp.label || DEFAULT_AGENT_NAME };
  return { ...away, canSendSession: false, agentName: said?.name || live[0]?.label || DEFAULT_AGENT_NAME };
}
