import { act, renderHook, waitFor } from '@testing-library/react';
import { expect, test, vi } from 'vitest';

import { api } from '@/shared/api';
import { useSessionTokenUsage } from '@/shared/hooks/useSessionTokenUsage';
import type { ServerEvent } from '@/shared/types';

const socket = vi.hoisted(() => ({ listeners: new Set<(event: ServerEvent) => void>() }));
vi.mock('@/shared/context/WebSocketContext', () => ({
  useWebSocket: () => ({ subscribe: (listener: (event: ServerEvent) => void) => {
    socket.listeners.add(listener);
    return () => socket.listeners.delete(listener);
  } }),
}));

test('shares reads across consumers, isolates sessions and preserves live updates over slow reads', async () => {
  let resolveRead!: (response: Response) => void;
  const request = vi.spyOn(api.providers, 'sessionTokenUsage').mockImplementation(() => new Promise((resolve) => { resolveRead = resolve; }));
  const first = renderHook(() => useSessionTokenUsage('budget-shared'));
  const second = renderHook(() => useSessionTokenUsage('budget-shared'));
  expect(request).toHaveBeenCalledTimes(1);
  act(() => { socket.listeners.forEach((listener) => listener({ kind: 'token_usage', sessionId: 'budget-other', used: 99, total: 100 })); });
  expect(first.result.current).toBeNull();
  act(() => { socket.listeners.forEach((listener) => listener({ kind: 'token_usage', sessionId: 'budget-shared', used: 30, total: 100 })); });
  expect(first.result.current).toEqual({ used: 30, total: 100 });
  expect(second.result.current).toBe(first.result.current);
  await act(async () => { resolveRead(new Response(JSON.stringify({ data: { used: 10, total: 100 } }))); });
  await waitFor(() => expect(first.result.current?.used).toBe(30));
  act(() => { socket.listeners.forEach((listener) => listener({ kind: 'token_usage', sessionId: 'budget-shared', used: 40 })); });
  expect(first.result.current).toEqual({ used: 40, total: 100 });
  first.unmount(); second.unmount();
  const reopened = renderHook(() => useSessionTokenUsage('budget-shared'));
  expect(reopened.result.current).toEqual({ used: 40, total: 100 });
  expect(request).toHaveBeenCalledTimes(1);
  reopened.unmount();
});

test('uses context occupancy instead of cumulative cost for both HTTP reads and live updates', async () => {
  vi.spyOn(api.providers, 'sessionTokenUsage').mockResolvedValue(new Response(JSON.stringify({ data: { used: 40_000_000, contextUsed: 373_838, total: 1_000_000 } })));
  const view = renderHook(() => useSessionTokenUsage('budget-context-separate'));
  await waitFor(() => expect(view.result.current).toEqual({ used: 373_838, total: 1_000_000 }));
  act(() => { socket.listeners.forEach((listener) => listener({ kind: 'token_usage', sessionId: 'budget-context-separate', used: 41_000_000, contextUsed: 400_000, total: 1_000_000 })); });
  expect(view.result.current).toEqual({ used: 400_000, total: 1_000_000 });
  view.unmount();
});
