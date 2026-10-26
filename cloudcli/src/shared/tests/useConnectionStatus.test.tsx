import assert from 'node:assert/strict';

import { renderHook } from '@testing-library/react';
import React from 'react';
import { afterEach, test, vi } from 'vitest';

import WebSocketContext from '@/shared/context/WebSocketContext';
import { useConnectionStatus } from '@/shared/hooks/useConnectionStatus';

/**
 * A live socket must outrank the browser's network flag.
 *
 * The Android shell's WebView can report `navigator.onLine === false` while the
 * chat socket is open and carrying traffic. Letting `!isOnline` win made the
 * workspace banner claim "与服务器的连接已断开" during a session that was
 * working normally, so these cases pin the precedence.
 */

const renderStatus = (isConnected: boolean) =>
  renderHook(() => useConnectionStatus(), {
    wrapper: ({ children }: { children: React.ReactNode }) =>
      React.createElement(
        WebSocketContext.Provider,
        {
          value: {
            ws: null,
            sendMessage: () => undefined,
            subscribe: () => () => undefined,
            isConnected,
            reconnect: () => undefined,
          },
        },
        children,
      ),
  });

afterEach(() => {
  vi.unstubAllGlobals();
});

/** Keeps the health probe pending so it never flips `isChecking` mid-assertion. */
const stubPendingFetch = () => {
  vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>(() => undefined)));
};

test('a live socket reads as connected even when the browser claims to be offline', () => {
  stubPendingFetch();
  vi.spyOn(window.navigator, 'onLine', 'get').mockReturnValue(false);

  const { result } = renderStatus(true);

  assert.equal(result.current.state, 'connected');
  assert.equal(result.current.isOnline, false);
});

test('a dead socket with the network up reads as connecting', () => {
  stubPendingFetch();
  vi.spyOn(window.navigator, 'onLine', 'get').mockReturnValue(true);

  const { result } = renderStatus(false);

  assert.equal(result.current.state, 'connecting');
});

test('a dead socket with no network reads as offline', () => {
  stubPendingFetch();
  vi.spyOn(window.navigator, 'onLine', 'get').mockReturnValue(false);

  const { result } = renderStatus(false);

  assert.equal(result.current.state, 'offline');
});
