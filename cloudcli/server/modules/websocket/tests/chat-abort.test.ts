import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { closeConnection, initializeDatabase, sessionsDb } from '@/modules/database/index.js';
import { chatRunRegistry } from '@/modules/websocket/services/chat-run-registry.service.js';
import { handleChatConnection } from '@/modules/websocket/services/chat-websocket.service.js';
import { connectedClients } from '@/modules/websocket/services/websocket-state.service.js';

const SESSION_ID = 'abort-untracked-session';

function createFakeSocket() {
  const socket = new EventEmitter() as EventEmitter & {
    readyState: number;
    frames: Array<Record<string, unknown>>;
    send: (data: string) => void;
  };
  socket.readyState = 1;
  socket.frames = [];
  socket.send = (data: string) => socket.frames.push(JSON.parse(data) as Record<string, unknown>);
  return socket;
}

/** The handler is async and the socket listener does not await it. */
async function waitFor(condition: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) {
      throw new Error('Timed out waiting for the gateway handler');
    }
    await new Promise((resolve) => { setTimeout(resolve, 5); });
  }
}

async function withGateway(
  interrupt: () => Promise<boolean>,
  runTest: (context: {
    socket: ReturnType<typeof createFakeSocket>;
    aborts: Array<{ provider: string; sessionId: string }>;
  }) => Promise<void>,
): Promise<void> {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const tempDirectory = await mkdtemp(path.join(os.tmpdir(), 'chat-abort-'));
  closeConnection();
  process.env.DATABASE_PATH = path.join(tempDirectory, 'auth.db');
  await initializeDatabase();

  const aborts: Array<{ provider: string; sessionId: string }> = [];
  const socket = createFakeSocket();

  try {
    sessionsDb.createAppSession(SESSION_ID, 'opencode', tempDirectory);
    handleChatConnection(
      socket as never,
      { user: { id: 1 } } as never,
      {
        runtime: {
          hasRuntime: () => true,
          run: async () => {},
          abort: async (provider: string, sessionId: string) => {
            aborts.push({ provider, sessionId });
            return interrupt();
          },
        } as never,
      },
    );

    await runTest({ socket, aborts });
  } finally {
    connectedClients.clear();
    chatRunRegistry.clearAll();
    closeConnection();
    if (previousDatabasePath === undefined) {
      delete process.env.DATABASE_PATH;
    } else {
      process.env.DATABASE_PATH = previousDatabasePath;
    }
    await rm(tempDirectory, { recursive: true, force: true });
  }
}

test('chat.abort interrupts an untracked session instead of reporting nothing to stop', async () => {
  await withGateway(async () => true, async ({ socket, aborts }) => {
    socket.emit('message', JSON.stringify({ type: 'chat.abort', sessionId: SESSION_ID }));
    await waitFor(() => aborts.length === 1);

    assert.deepEqual(aborts[0], { provider: 'opencode', sessionId: SESSION_ID });
    assert.equal(socket.frames.some((frame) => frame.code === 'NO_ACTIVE_RUN'), false);
  });
});

test('chat.abort still reports no active run when the provider cannot interrupt', async () => {
  await withGateway(async () => false, async ({ socket, aborts }) => {
    socket.emit('message', JSON.stringify({ type: 'chat.abort', sessionId: SESSION_ID }));
    await waitFor(() => aborts.length === 1);
    await waitFor(() => socket.frames.some((frame) => frame.code === 'NO_ACTIVE_RUN'));
  });
});
