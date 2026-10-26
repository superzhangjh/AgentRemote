import assert from 'node:assert/strict';

import { act, renderHook } from '@testing-library/react';
import React from 'react';
import { beforeEach, test, vi } from 'vitest';

/**
 * The agent switcher reads per-agent run counts from the session-protection
 * context. These tests pin the attribution: the running-sessions poll reports a
 * provider per run, and the derived summary must count runs by that provider and
 * separate the ones waiting on the user (the blue state) from the rest.
 */

vi.mock('@/shared/api', () => ({
  api: { runningSessions: () => Promise.resolve({ ok: false }) },
}));

const renderContexts = async () => {
  const {
    SessionProtectionProvider,
    useProviderRunningSummaries,
    useSessionProtectionActions,
  } = await import('@/shared/context/SessionProtectionContext');

  const wrapper = ({ children }: { children: React.ReactNode }) =>
    React.createElement(SessionProtectionProvider, null, children);

  return renderHook(
    () => ({
      summaries: useProviderRunningSummaries(),
      actions: useSessionProtectionActions(),
    }),
    { wrapper },
  );
};

beforeEach(() => {
  vi.resetModules();
});

test('running sessions are counted per agent, with awaiting-input separated', async () => {
  const { result } = await renderContexts();

  act(() => {
    result.current.actions.syncProcessingSessions([
      { sessionId: 'a', provider: 'opencode', statusText: 'Running' },
      { sessionId: 'b', provider: 'opencode', statusText: '等待审批' },
      { sessionId: 'c', provider: 'codex', statusText: 'Running' },
    ]);
  });

  assert.deepEqual(result.current.summaries.get('opencode'), {
    runningCount: 2,
    awaitingInputCount: 1,
    completedUnreadCount: 0,
  });
  assert.deepEqual(result.current.summaries.get('codex'), {
    runningCount: 1,
    awaitingInputCount: 0,
    completedUnreadCount: 0,
  });
  assert.equal(result.current.summaries.get('claude'), undefined);
});

test('a status-text rewrite does not change the summary identity', async () => {
  const { result } = await renderContexts();

  act(() => {
    result.current.actions.syncProcessingSessions([
      { sessionId: 'a', provider: 'opencode', statusText: 'Running' },
    ]);
  });
  const first = result.current.summaries;

  act(() => {
    result.current.actions.syncProcessingSessions([
      { sessionId: 'a', provider: 'opencode', statusText: 'Running a tool' },
    ]);
  });

  assert.equal(
    result.current.summaries,
    first,
    'counts are unchanged, so the switcher must not be handed a new map',
  );
});

test('a run whose provider is unknown does not create a phantom agent', async () => {
  const { result } = await renderContexts();

  act(() => {
    result.current.actions.syncProcessingSessions([{ sessionId: 'a', statusText: 'Running' }]);
  });

  assert.equal(result.current.summaries.size, 0);
});
