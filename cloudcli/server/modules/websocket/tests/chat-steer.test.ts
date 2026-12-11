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

const SESSION_ID = 'steer-session';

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
  runtime: Record<string, unknown>,
  runTest: (context: { socket: ReturnType<typeof createFakeSocket> }) => Promise<void>,
): Promise<void> {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const tempDirectory = await mkdtemp(path.join(os.tmpdir(), 'chat-steer-'));
  closeConnection();
  process.env.DATABASE_PATH = path.join(tempDirectory, 'auth.db');
  await initializeDatabase();

  const socket = createFakeSocket();
  try {
    sessionsDb.createAppSession(SESSION_ID, 'opencode', tempDirectory);
    handleChatConnection(
      socket as never,
      { user: { id: 1 } } as never,
      { runtime: { hasRuntime: () => true, run: async () => {}, abort: async () => true, ...runtime } } as never,
    );
    await runTest({ socket });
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

test('chat.steer posts into the active run without starting a second one', async () => {
  const steered: Array<{ provider: string; sessionId: string; content: string }> = [];
  await withGateway({
    steer: async (provider: string, sessionId: string, content: string) => {
      steered.push({ provider, sessionId, content });
      return true;
    },
  }, async ({ socket }) => {
    const run = chatRunRegistry.startRun({
      appSessionId: SESSION_ID,
      provider: 'opencode',
      providerSessionId: 'ses_native',
      connection: socket as never,
      userId: null,
    });
    assert.ok(run);

    socket.emit('message', JSON.stringify({ type: 'chat.steer', sessionId: SESSION_ID, content: '先检查现有状态' }));
    await waitFor(() => steered.length === 1);

    assert.deepEqual(steered[0], { provider: 'opencode', sessionId: SESSION_ID, content: '先检查现有状态' });
    assert.equal(chatRunRegistry.getRun(SESSION_ID), run, 'steering must keep the admitted run');
    assert.equal(run.status, 'running');
    await waitFor(() => socket.frames.some((frame) => frame.kind === 'chat_steered'));
  });
});

test('chat.steer dispatches a new turn when the session is only busy externally', async () => {
  const runs: Array<Record<string, unknown>> = [];
  await withGateway({
    steer: async () => false,
    run: async (...args: unknown[]) => { runs.push({ args }); },
  }, async ({ socket }) => {
    socket.emit('message', JSON.stringify({ type: 'chat.steer', sessionId: SESSION_ID, content: '继续' }));
    await waitFor(() => runs.length === 1);
    assert.equal(socket.frames.some((frame) => frame.code === 'STEER_FAILED'), false);
  });
});

test('a failed steer keeps the active run alive', async () => {
  await withGateway({
    steer: async () => false,
  }, async ({ socket }) => {
    const run = chatRunRegistry.startRun({
      appSessionId: SESSION_ID,
      provider: 'opencode',
      providerSessionId: 'ses_native',
      connection: socket as never,
      userId: null,
    });
    assert.ok(run);

    socket.emit('message', JSON.stringify({ type: 'chat.steer', sessionId: SESSION_ID, content: '继续' }));
    await waitFor(() => socket.frames.some((frame) => frame.code === 'STEER_FAILED'));

    assert.equal(chatRunRegistry.isProcessing(SESSION_ID), true);
    assert.equal(run.events.some((event) => event.kind === 'complete'), false);
  });
});
