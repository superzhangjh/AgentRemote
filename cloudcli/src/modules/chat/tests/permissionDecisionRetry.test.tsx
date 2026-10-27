import assert from 'node:assert/strict';

import { act, renderHook } from '@testing-library/react';
import { test, vi } from 'vitest';

import { usePermissionDecisionRetry } from '@/modules/chat/hooks/usePermissionDecisionRetry';
import type { PendingPermissionRequest } from '@/shared/types';

/**
 * A permission answer is sent over a fire-and-forget socket frame. When the
 * WebView is suspended (a message queued behind the run) or the socket is
 * half-open after the phone wakes, that frame is dropped with only a console
 * warning — the prompt the user tapped stays on screen and reads as "Allow did
 * nothing". These tests pin the retry that makes the answer durable.
 */

const request = (requestId: string): PendingPermissionRequest =>
  ({ requestId, toolName: 'Bash' } as PendingPermissionRequest);

const renderRetry = (
  pending: PendingPermissionRequest[],
  isConnected: boolean,
  sender: (requestIds: string | string[], decision: { allow?: boolean }) => void,
) => renderHook(
  ({ pendingRequests, connected }) => usePermissionDecisionRetry(sender, {
    pendingPermissionRequests: pendingRequests,
    isConnected: connected,
  }),
  { initialProps: { pendingRequests: pending, connected: isConnected } },
);

test('an answer sent while the socket is down is re-sent on reconnect', () => {
  const sender = vi.fn();
  const view = renderRetry([request('req-1')], false, sender);

  act(() => view.result.current('req-1', { allow: true }));
  assert.equal(sender.mock.calls.length, 1);

  // The socket comes back; the unconfirmed answer is re-sent.
  view.rerender({ pendingRequests: [request('req-1')], connected: true });
  assert.equal(sender.mock.calls.length, 2);
  assert.deepEqual(sender.mock.calls[1], ['req-1', { allow: true }]);
});

test('an answer is not re-sent once the server confirms it', () => {
  const sender = vi.fn();
  const view = renderRetry([request('req-1')], false, sender);

  act(() => view.result.current('req-1', { allow: true }));
  assert.equal(sender.mock.calls.length, 1);

  // permission_resolved arrived: the request left the pending list.
  view.rerender({ pendingRequests: [], connected: true });
  assert.equal(sender.mock.calls.length, 1);
});

test('only unconfirmed answers are retried, and every reconnect retries them', () => {
  const sender = vi.fn();
  const view = renderRetry([request('req-1'), request('req-2')], false, sender);

  act(() => view.result.current('req-1', { allow: true }));
  // req-2 is confirmed while req-1 stays open.
  view.rerender({ pendingRequests: [request('req-1')], connected: true });
  assert.deepEqual(sender.mock.calls.at(-1), ['req-1', { allow: true }]);

  // A second reconnect retries the still-open answer again.
  view.rerender({ pendingRequests: [request('req-1')], connected: false });
  view.rerender({ pendingRequests: [request('req-1')], connected: true });
  assert.deepEqual(sender.mock.calls.at(-1), ['req-1', { allow: true }]);
  assert.equal(sender.mock.calls.some((call) => call[0] === 'req-2'), false);
});
