import { credentialProfilesService } from '@/modules/providers/index.js';
import { connectedClients, WS_OPEN_STATE } from '@/modules/websocket/services/websocket-state.service.js';
import type { TokenUsageEvent } from '@/shared/types.js';

/**
 * Minimum gap between pushes for one session. A run reports usage once per
 * assistant turn, so this only coalesces bursts and keeps a chatty provider
 * from flooding every connected client.
 */
const BROADCAST_MIN_INTERVAL_MS = 800;
const lastBroadcastAt = new Map<string, number>();

/**
 * Pushes one session's newest live token usage to the clients allowed to see it.
 *
 * Used by the chat gateway writer as a run streams its `token_budget`, so the
 * office can refresh a task's cost immediately instead of waiting for its poll.
 * Private API-key sessions are only sent to their owner, matching the session
 * read boundary used everywhere else.
 */
export function broadcastTokenUsage(sessionId: string, used: number, total: number | null, contextUsed?: number): void {
  if (!sessionId || !Number.isFinite(used)) {
    return;
  }
  const now = Date.now();
  if (now - (lastBroadcastAt.get(sessionId) ?? 0) < BROADCAST_MIN_INTERVAL_MS) {
    return;
  }
  lastBroadcastAt.set(sessionId, now);
  if (lastBroadcastAt.size > 5_000) {
    lastBroadcastAt.clear();
  }

  const event: TokenUsageEvent = {
    kind: 'token_usage',
    sessionId,
    used,
    ...(contextUsed !== undefined ? { contextUsed } : {}),
    total,
    timestamp: new Date().toISOString(),
  };
  const payload = JSON.stringify(event);
  connectedClients.forEach((client) => {
    if (client.readyState === WS_OPEN_STATE && credentialProfilesService.canAccessSession(client.userId ?? null, sessionId)) {
      client.send(payload);
    }
  });
}
