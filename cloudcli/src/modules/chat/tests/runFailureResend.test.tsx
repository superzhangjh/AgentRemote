import assert from 'node:assert/strict';

import { renderHook } from '@testing-library/react';
import { test } from 'vitest';

import { useChatRealtimeHandlers } from '@/modules/chat/hooks/useChatRealtimeHandlers';
import type { ServerEvent, ProjectSession, LLMProvider, RunFailure } from '@/shared/types';
import type { SessionStore } from '@/modules/chat/hooks/useSessionStore';

/**
 * A run that never produced a usable reply must be reported so the prompt that
 * started it can offer a resend: a refused protocol request, a run that ended
 * with `success: false`, or a user-interrupted run (`aborted`). A successful
 * run must not report a failure.
 */

const renderHandlers = (provider: LLMProvider = 'claude') => {
  let listener: ((event: ServerEvent) => void) | null = null;
  const failures: Array<{ sessionId: string; reason: RunFailure }> = [];

  renderHook(() => useChatRealtimeHandlers({
    isActive: true,
    subscribe: (fn) => {
      listener = fn;
      return () => { listener = null; };
    },
    provider,
    selectedSession: { id: 'viewed-session' } as ProjectSession,
    currentSessionId: 'viewed-session',
    setTokenBudget: () => {},
    pendingPermissionRequests: [],
    setPendingPermissionRequests: () => {},
    streamTimersRef: { current: new Map() },
    accumulatedStreamsRef: { current: new Map() },
    lastSeqRef: { current: new Map() },
    statusCheckSentAtRef: { current: new Map() },
    requestLatestMessages: async () => {},
    onSessionRunFailed: (sessionId, reason) => failures.push({ sessionId, reason }),
    sessionStore: { appendRealtime: () => {} } as unknown as SessionStore,
  }));

  const dispatch = (event: ServerEvent) => listener?.(event);
  return { dispatch, failures };
};

test('a refused protocol request marks the session resendable', () => {
  const { dispatch, failures } = renderHandlers();
  dispatch({ kind: 'protocol_error', code: 'RUN_IN_PROGRESS', error: 'busy', sessionId: 'viewed-session' } as unknown as ServerEvent);
  assert.deepEqual(failures, [{ sessionId: 'viewed-session', reason: 'send_failed' }]);
});

test('a run that ended with success false marks the session resendable', () => {
  const { dispatch, failures } = renderHandlers();
  dispatch({ kind: 'complete', success: false, sessionId: 'viewed-session' } as unknown as ServerEvent);
  assert.deepEqual(failures, [{ sessionId: 'viewed-session', reason: 'error' }]);
});

test('an interrupted run marks the session resendable as interrupted', () => {
  const { dispatch, failures } = renderHandlers();
  dispatch({ kind: 'complete', aborted: true, success: false, sessionId: 'viewed-session' } as unknown as ServerEvent);
  assert.deepEqual(failures, [{ sessionId: 'viewed-session', reason: 'interrupted' }]);
});

test('a successful run reports no failure', () => {
  const { dispatch, failures } = renderHandlers();
  dispatch({ kind: 'complete', success: true, sessionId: 'viewed-session' } as unknown as ServerEvent);
  assert.deepEqual(failures, []);
});
