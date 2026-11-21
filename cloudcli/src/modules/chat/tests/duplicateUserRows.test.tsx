import assert from 'node:assert/strict';

import { act, renderHook } from '@testing-library/react';
import { beforeEach, test, vi } from 'vitest';

import { useSessionStore } from '@/modules/chat/hooks/useSessionStore';
import { resetUserPreferences } from '@/shared/userSettings';
import type { NormalizedMessage } from '@/shared/types';

vi.mock('@/modules/chat/utils/sessionHistoryPersistence', () => ({
  readSessionHistory: vi.fn(async () => null),
  writeSessionHistory: vi.fn(async () => {}),
}));

const userRow = (id: string, timestamp: string): NormalizedMessage => ({
  id,
  sessionId: 'session-1',
  timestamp,
  provider: 'claude',
  kind: 'text',
  role: 'user',
  content: '手机发送的消息',
});

beforeEach(() => {
  resetUserPreferences();
});

test('the same phone turn written twice is shown once', () => {
  const { result } = renderHook(() => useSessionStore('test-account'));
  act(() => {
    result.current.appendRealtime('session-1', userRow('row-a', '2026-11-14T10:00:00.000Z'));
    result.current.appendRealtime('session-1', userRow('row-b', '2026-11-14T10:00:00.500Z'));
  });

  assert.deepEqual(result.current.getMessages('session-1').map((message) => message.id), ['row-a']);
});

test('a deliberate repeat later in the conversation is preserved', () => {
  const { result } = renderHook(() => useSessionStore('test-account'));
  act(() => {
    result.current.appendRealtime('session-1', userRow('row-a', '2026-11-14T10:00:00.000Z'));
    result.current.appendRealtime('session-1', userRow('row-b', '2026-11-14T10:05:00.000Z'));
  });

  assert.deepEqual(result.current.getMessages('session-1').map((message) => message.id), ['row-a', 'row-b']);
});
