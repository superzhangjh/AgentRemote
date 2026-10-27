import assert from 'node:assert/strict';

import { renderHook, waitFor } from '@testing-library/react';
import React from 'react';
import { test, vi } from 'vitest';

/**
 * The agent switcher's green dot comes from the running-sessions poll, which
 * carries unread ids so a completion that landed while the app was backgrounded
 * is visible as soon as the poll catches up. These tests pin the per-agent
 * attribution and the dropping of entries without a provider.
 */

vi.mock('@/shared/api', () => ({
  api: {
    runningSessions: () => Promise.resolve({
      ok: true,
      json: () => Promise.resolve({
        data: {
          sessions: [],
          unread: [
            { sessionId: 'u1', provider: 'opencode' },
            { sessionId: 'u2', provider: 'opencode' },
            { sessionId: 'u3', provider: 'codex' },
            { sessionId: 'u4' },
          ],
        },
      }),
    }),
  },
}));

test('unread sessions from the activity poll are counted per agent', async () => {
  const { SessionProtectionProvider, useProviderRunningSummaries } = await import(
    '@/shared/context/SessionProtectionContext'
  );

  const wrapper = ({ children }: { children: React.ReactNode }) =>
    React.createElement(SessionProtectionProvider, null, children);

  const { result } = renderHook(() => useProviderRunningSummaries(), { wrapper });

  await waitFor(() => {
    assert.equal(result.current.get('opencode')?.completedUnreadCount, 2);
  });
  assert.equal(result.current.get('codex')?.completedUnreadCount, 1);
  // An entry without a provider must not invent an agent tab.
  assert.equal(result.current.size, 2);
});
