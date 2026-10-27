import { useCallback, useEffect, useSyncExternalStore } from 'react';

import { api, readApiJson } from '@/shared/api';
import { useWebSocket } from '@/shared/context/WebSocketContext';

type Usage = { used: number; total: number | null };
const snapshots = new Map<string, Usage>();
const listeners = new Set<() => void>();
const requests = new Map<string, Promise<void>>();
const refreshedAt = new Map<string, number>();
const revisions = new Map<string, number>();

function commit(sessionId: string, value: unknown) {
  if (!value || typeof value !== 'object') return;
  const raw = value as Record<string, unknown>;
  const used = raw.contextUsed ?? raw.used;
  if (raw.unsupported || typeof used !== 'number' || !Number.isFinite(used)) return;
  const total = typeof raw.total === 'number' && Number.isFinite(raw.total) && raw.total > 0 ? raw.total : null;
  const previous = snapshots.get(sessionId);
  // Partial live events retain the known context limit for this session only.
  const next = { used: Math.max(0, used), total: total ?? previous?.total ?? null };
  revisions.set(sessionId, (revisions.get(sessionId) ?? 0) + 1);
  if (previous?.used === next.used && previous.total === next.total) return;
  snapshots.set(sessionId, next);
  // Bound the app-wide cache for long-lived clients.
  if (snapshots.size > 500) {
    const oldest = snapshots.keys().next().value;
    if (oldest) { snapshots.delete(oldest); refreshedAt.delete(oldest); revisions.delete(oldest); }
  }
  listeners.forEach((listener) => listener());
}

function refresh(sessionId: string) {
  if (requests.has(sessionId) || Date.now() - (refreshedAt.get(sessionId) ?? 0) < 5000) return;
  const revision = revisions.get(sessionId) ?? 0;
  const request = api.providers.sessionTokenUsage(sessionId).then(readApiJson<{ data: unknown }>).then((result) => {
    // A slow HTTP read must never replace a newer streaming snapshot.
    if ((revisions.get(sessionId) ?? 0) === revision) commit(sessionId, result.data);
  }).catch(() => { /* Retain the last known usage while reconnecting. */ }).finally(() => {
    refreshedAt.set(sessionId, Date.now());
    requests.delete(sessionId);
  });
  requests.set(sessionId, request);
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** Used by office and chat to share session-scoped context budgets across routes and live events. */
export function useSessionTokenUsage(sessionId: string | null | undefined) {
  const { subscribe: subscribeSocket } = useWebSocket();
  const snapshot = useCallback(() => sessionId ? snapshots.get(sessionId) ?? null : null, [sessionId]);
  const usage = useSyncExternalStore(subscribe, snapshot, () => null);
  useEffect(() => subscribeSocket((event) => {
    if (typeof event.sessionId !== 'string') return;
    if (event.kind === 'token_usage') commit(event.sessionId, event);
    else if (event.text === 'token_budget') commit(event.sessionId, event.tokenBudget);
  }), [subscribeSocket]);
  useEffect(() => {
    if (!sessionId) return;
    const tick = () => { if (!document.hidden) refresh(sessionId); };
    tick();
    const timer = window.setInterval(tick, 10_000);
    document.addEventListener('visibilitychange', tick);
    window.addEventListener('online', tick);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', tick);
      window.removeEventListener('online', tick);
    };
  }, [sessionId]);
  return usage;
}
