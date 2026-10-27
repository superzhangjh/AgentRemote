import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
} from 'react';
import type { ReactNode } from 'react';

import {
  useSessionProtection,
} from '@/shared/hooks/useSessionProtection';
import type { IsSessionProcessing, LLMProvider, MarkSessionIdle, MarkSessionProcessing, ProviderRunningSessionSummary, SessionActivity, SessionActivityMap, SyncProcessingSessions } from '@/shared/types';
import { api } from '@/shared/api';

type RunningSessionApiItem = {
  sessionId?: unknown;
  provider?: unknown;
  startedAt?: unknown;
  statusText?: unknown;
  canInterrupt?: unknown;
};

/** One unread session from the running-sessions poll; only its agent matters to the switcher. */
type UnreadSessionApiItem = {
  sessionId?: unknown;
  provider?: unknown;
};

type RunningSessionsApiPayload = {
  data?: {
    sessions?: RunningSessionApiItem[];
    unread?: UnreadSessionApiItem[];
  };
};

type SessionProtectionActions = {
  markSessionProcessing: MarkSessionProcessing;
  markSessionIdle: MarkSessionIdle;
  syncProcessingSessions: SyncProcessingSessions;
  isSessionProcessing: IsSessionProcessing;
};

const SessionProtectionStateContext = createContext<SessionActivityMap | null>(null);
const SessionProtectionActionsContext = createContext<SessionProtectionActions | null>(null);
const BusySessionIdsContext = createContext<ReadonlySet<string> | null>(null);
const AwaitingInputSessionIdsContext = createContext<ReadonlySet<string> | null>(null);
const ProviderRunningSummariesContext = createContext<ReadonlyMap<LLMProvider, ProviderRunningSessionSummary> | null>(null);

/**
 * The set of session ids currently producing a response, with a stable identity
 * while membership is unchanged.
 *
 * Every provider `status` frame rewrites an entry's `statusText`, which
 * allocates a new activity map several times a second during a run. Consumers
 * that only need membership — the sidebar renders a dot per row and a running
 * count — would re-render on all of it.
 */
function useBusySessionIds(processingSessions: SessionActivityMap): ReadonlySet<string> {
  // Deriving the set from a membership key, rather than from the map, keeps its
  // identity stable across the `statusText` rewrites without reading a ref
  // during render. Session ids never contain a NUL, so it is a safe separator.
  const membershipKey = [...processingSessions.keys()].sort().join('\u0000');

  return useMemo(
    () => new Set(membershipKey ? membershipKey.split('\u0000') : []),
    [membershipKey],
  );
}

/**
 * The phase labels a run reports while it is blocked on the user.
 *
 * These are the exact strings the chat gateway and the OpenCode bridge put in
 * `statusText`; the sidebar needs them to colour "等待审批/等待回答" differently
 * from a run that is simply working. Kept next to the set below so the two
 * places that must agree are in one file.
 */
const AWAITING_INPUT_STATUS_TEXTS = ['等待审批', '等待回答'];

export const isAwaitingInputStatusText = (statusText: string | null | undefined): boolean =>
  typeof statusText === 'string' && AWAITING_INPUT_STATUS_TEXTS.includes(statusText);

/**
 * Sessions whose run is waiting on the user (a tool approval or a question),
 * with the same stable identity guarantee as `useBusySessionIds`.
 */
function useAwaitingInputSessionIds(processingSessions: SessionActivityMap): ReadonlySet<string> {
  const membershipKey = [...processingSessions.entries()]
    .filter(([, activity]) => isAwaitingInputStatusText(activity.statusText))
    .map(([sessionId]) => sessionId)
    .sort()
    .join('\u0000');

  return useMemo(
    () => new Set(membershipKey ? membershipKey.split('\u0000') : []),
    [membershipKey],
  );
}

/**
 * Per-agent status, derived from the activity map and the unread poll.
 *
 * Like the sets above, the identity is keyed on a cheap signature of the
 * membership, awaiting-input state and unread counts rather than on the maps
 * themselves, so the several-times-per-second `statusText` rewrites during a
 * run do not re-render the sidebar's agent switcher.
 */
function useDerivedProviderRunningSummaries(
  processingSessions: SessionActivityMap,
  unreadCounts: ReadonlyMap<LLMProvider, number>,
): ReadonlyMap<LLMProvider, ProviderRunningSessionSummary> {
  // Provider ids never contain the NUL/SOH/STX separators used here, so the
  // joined signature is a collision-free encoding of `(provider, isAwaitingInput)`
  // for every running run and `(provider, unreadCount)` for every agent.
  const runningKey = [...processingSessions.values()]
    .filter((activity): activity is SessionActivity & { provider: LLMProvider } => Boolean(activity.provider))
    .map((activity) => `${activity.provider}\u0001${isAwaitingInputStatusText(activity.statusText) ? '1' : '0'}`)
    .sort()
    .join('\u0000');
  const unreadKey = [...unreadCounts.entries()]
    .filter(([, count]) => count > 0)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([provider, count]) => `${provider}\u0001${count}`)
    .join('\u0000');
  const summaryKey = `${runningKey}\u0002${unreadKey}`;

  return useMemo(() => {
    const summaries = new Map<LLMProvider, ProviderRunningSessionSummary>();
    const ensure = (provider: LLMProvider): ProviderRunningSessionSummary => {
      const existing = summaries.get(provider);
      if (existing) {
        return existing;
      }
      const created = { runningCount: 0, awaitingInputCount: 0, completedUnreadCount: 0 };
      summaries.set(provider, created);
      return created;
    };
    // The key encodes both inputs, so splitting it back apart keeps the memo's
    // dependency list to a single primitive.
    const [runningPart, unreadPart] = summaryKey.split('\u0002');

    for (const entry of runningPart ? runningPart.split('\u0000') : []) {
      const [provider, awaitingFlag] = entry.split('\u0001') as [LLMProvider, string];
      const summary = ensure(provider);
      summary.runningCount += 1;
      if (awaitingFlag === '1') {
        summary.awaitingInputCount += 1;
      }
    }

    for (const entry of unreadPart ? unreadPart.split('\u0000') : []) {
      const [provider, count] = entry.split('\u0001') as [LLMProvider, string];
      ensure(provider).completedUnreadCount = Number(count) || 0;
    }

    return summaries;
  }, [summaryKey]);
}

/**
 * Groups an unread poll into per-agent counts, keeping only entries that carry
 * both an id and a provider. A blank provider from an older server is dropped
 * so it cannot create a phantom agent tab.
 */
function countUnreadByProvider(unread: readonly UnreadSessionApiItem[]): Map<LLMProvider, number> {
  const counts = new Map<LLMProvider, number>();
  for (const entry of unread) {
    if (typeof entry?.provider !== 'string' || !entry.provider) {
      continue;
    }
    const provider = entry.provider as LLMProvider;
    counts.set(provider, (counts.get(provider) ?? 0) + 1);
  }
  return counts;
}

/** Keeps equal unread counts on the same Map identity so the summary memo above does not churn. */
function unreadCountsMatch(
  left: ReadonlyMap<LLMProvider, number>,
  right: ReadonlyMap<LLMProvider, number>,
): boolean {
  if (left.size !== right.size) {
    return false;
  }
  for (const [provider, count] of left) {
    if (right.get(provider) !== count) {
      return false;
    }
  }
  return true;
}

const parseStartedAt = (value: unknown): number | undefined => {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return value;
  }

  if (typeof value !== 'string') {
    return undefined;
  }

  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : undefined;
};

/** Mounted by the project-workspace route; tracks which sessions are producing a response so chat, sidebar and project-workspace agree on session activity. */
export function SessionProtectionProvider({
  children,
  sessionId,
}: {
  children: ReactNode;
  sessionId?: string;
}) {
  const {
    processingSessions,
    markSessionProcessing,
    markSessionIdle,
    syncProcessingSessions,
    isSessionProcessing,
  } = useSessionProtection();

  /**
   * Per-agent unread counts from the activity poll, kept beside the running
   * activity map so the agent switcher can dot an agent that finished while the
   * app was backgrounded — the live websocket is suspended then, so only this
   * poll can see it.
   */
  const [providerUnreadCounts, setProviderUnreadCounts] = useState<Map<LLMProvider, number>>(new Map());

  const refreshRunningSessions = useCallback(async () => {
    try {
      const response = await api.runningSessions(sessionId);
      if (!response.ok) {
        return;
      }

      const payload = (await response.json()) as RunningSessionsApiPayload;
      const sessions = Array.isArray(payload.data?.sessions) ? payload.data.sessions : [];
      const unread = Array.isArray(payload.data?.unread) ? payload.data.unread : [];

      syncProcessingSessions(
        sessions
          .map((session) => {
            if (typeof session.sessionId !== 'string' || !session.sessionId) {
              return null;
            }

            return {
              sessionId: session.sessionId,
              // The API reports the owning agent; keep it so the sidebar can
              // attribute the run to the right agent tab.
              provider:
                typeof session.provider === 'string' && session.provider.trim()
                  ? (session.provider as LLMProvider)
                  : undefined,
              startedAt: parseStartedAt(session.startedAt),
              statusText: typeof session.statusText === 'string' ? session.statusText : undefined,
              canInterrupt: typeof session.canInterrupt === 'boolean' ? session.canInterrupt : undefined,
            };
          })
          .filter((session): session is NonNullable<typeof session> => Boolean(session)),
      );

      const nextUnreadCounts = countUnreadByProvider(unread);
      setProviderUnreadCounts((previous) => (
        unreadCountsMatch(previous, nextUnreadCounts) ? previous : nextUnreadCounts
      ));
    } catch (error) {
      console.error('[SessionProtection] Failed to sync running sessions:', error);
    }
  }, [sessionId, syncProcessingSessions]);

  useEffect(() => {
    void refreshRunningSessions();
  }, [refreshRunningSessions]);

  // A WebView that came back to the foreground can be minutes behind the 5s
  // poll, so catch up immediately instead of leaving a stale activity
  // indicator until the next tick.
  useEffect(() => {
    const onVisible = () => {
      if (document.visibilityState === 'visible') {
        void refreshRunningSessions();
      }
    };
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('focus', onVisible);
    return () => {
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('focus', onVisible);
    };
  }, [refreshRunningSessions]);

  useEffect(() => {
    const interval = window.setInterval(() => {
      void refreshRunningSessions();
    }, 5000);

    return () => window.clearInterval(interval);
  }, [refreshRunningSessions]);

  const actions = useMemo<SessionProtectionActions>(
    () => ({
      markSessionProcessing,
      markSessionIdle,
      syncProcessingSessions,
      isSessionProcessing,
    }),
    [
      isSessionProcessing,
      markSessionIdle,
      markSessionProcessing,
      syncProcessingSessions,
    ],
  );

  const busySessionIds = useBusySessionIds(processingSessions);
  const awaitingInputSessionIds = useAwaitingInputSessionIds(processingSessions);
  const providerRunningSummaries = useDerivedProviderRunningSummaries(processingSessions, providerUnreadCounts);

  return (
    <SessionProtectionActionsContext.Provider value={actions}>
      <BusySessionIdsContext.Provider value={busySessionIds}>
        <AwaitingInputSessionIdsContext.Provider value={awaitingInputSessionIds}>
          <ProviderRunningSummariesContext.Provider value={providerRunningSummaries}>
            <SessionProtectionStateContext.Provider value={processingSessions}>
              {children}
            </SessionProtectionStateContext.Provider>
          </ProviderRunningSummariesContext.Provider>
        </AwaitingInputSessionIdsContext.Provider>
      </BusySessionIdsContext.Provider>
    </SessionProtectionActionsContext.Provider>
  );
}

/**
 * Membership-only view of the running sessions. Prefer this over
 * useProcessingSessions wherever the activity details are not rendered.
 */
export function useBusySessionIdSet(): ReadonlySet<string> {
  const busySessionIds = useContext(BusySessionIdsContext);
  if (!busySessionIds) {
    throw new Error('useBusySessionIdSet must be used within SessionProtectionProvider');
  }
  return busySessionIds;
}

/**
 * Sessions waiting on the user right now (tool approval or a question), for the
 * sidebar's blue state.
 */
export function useAwaitingInputSessionIdSet(): ReadonlySet<string> {
  const awaitingInputSessionIds = useContext(AwaitingInputSessionIdsContext);
  if (!awaitingInputSessionIds) {
    throw new Error('useAwaitingInputSessionIdSet must be used within SessionProtectionProvider');
  }
  return awaitingInputSessionIds;
}

/**
 * Per-agent status (running, awaiting input, completed unread) for the sidebar's
 * agent switcher. Prefer this over `useProcessingSessions` so status-text
 * rewrites do not re-render tabs.
 */
export function useProviderRunningSummaries(): ReadonlyMap<LLMProvider, ProviderRunningSessionSummary> {
  const providerRunningSummaries = useContext(ProviderRunningSummariesContext);
  if (!providerRunningSummaries) {
    throw new Error('useProviderRunningSummaries must be used within SessionProtectionProvider');
  }
  return providerRunningSummaries;
}

export function useProcessingSessions(): SessionActivityMap {  const processingSessions = useContext(SessionProtectionStateContext);
  if (!processingSessions) {
    throw new Error('useProcessingSessions must be used within SessionProtectionProvider');
  }
  return processingSessions;
}

export function useSessionProtectionActions(): SessionProtectionActions {
  const actions = useContext(SessionProtectionActionsContext);
  if (!actions) {
    throw new Error('useSessionProtectionActions must be used within SessionProtectionProvider');
  }
  return actions;
}
