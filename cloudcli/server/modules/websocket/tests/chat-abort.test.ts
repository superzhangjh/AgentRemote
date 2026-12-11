import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { closeConnection, initializeDatabase, sessionsDb } from '@/modules/database/index.js';
import { chatRunRegistry } from '@/modules/websocket/services/chat-run-registry.service.js';
import { handleChatConnection, runDetachedChatTurn } from '@/modules/websocket/services/chat-websocket.service.js';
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
    await waitFor(() => socket.frames.some((frame) => frame.kind === 'complete' && frame.aborted));
  });
});

for (const failure of ['false', 'throw'] as const) {
  test(`chat.abort keeps the tracked task running when cancellation fails (${failure})`, async () => {
    await withGateway(async () => {
      if (failure === 'throw') throw new Error('native stop failed');
      return false;
    }, async ({ socket }) => {
      const run = chatRunRegistry.startRun({ appSessionId: SESSION_ID, provider: 'opencode', providerSessionId: null, connection: socket as never, userId: null });
      assert.ok(run);
      socket.emit('message', JSON.stringify({ type: 'chat.abort', sessionId: SESSION_ID }));
      await waitFor(() => socket.frames.some((frame) => frame.code === 'ABORT_FAILED'));
      assert.equal(chatRunRegistry.isProcessing(SESSION_ID), true);
      assert.equal(run.events.some((event) => event.kind === 'complete'), false);
      assert.match(run.notificationDetail ?? '', /停止未确认/);
    });
  });
}

test('a delayed stop acknowledgement cannot terminate a newer turn', async () => {
  let acknowledge!: (success: boolean) => void;
  await withGateway(() => new Promise((resolve) => { acknowledge = resolve; }), async ({ socket, aborts }) => {
    const first = chatRunRegistry.startRun({ appSessionId: SESSION_ID, provider: 'opencode', providerSessionId: null, connection: socket as never, userId: null });
    assert.ok(first);
    socket.emit('message', JSON.stringify({ type: 'chat.abort', sessionId: SESSION_ID }));
    await waitFor(() => aborts.length === 1);
    assert.equal(first.status, 'running', 'stop must wait for the provider acknowledgement');
    chatRunRegistry.completeRunIfCurrent(first, { exitCode: 0 });
    const second = chatRunRegistry.startRun({ appSessionId: SESSION_ID, provider: 'opencode', providerSessionId: null, connection: socket as never, userId: null });
    assert.ok(second);
    acknowledge(true);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(chatRunRegistry.getRun(SESSION_ID), second);
    assert.equal(second.status, 'running');
  });
});

test('scheduled interruption does not dispatch another turn after a failed stop', async () => {
  await withGateway(async () => false, async () => {
    const run = chatRunRegistry.startRun({ appSessionId: SESSION_ID, provider: 'opencode', providerSessionId: null, connection: null, userId: null });
    assert.ok(run);
    let dispatched = false;
    const result = await runDetachedChatTurn({ sessionId: SESSION_ID, content: 'scheduled', userId: null, interruptActiveRun: true }, {
      runtime: {
        hasRuntime: () => true,
        abort: async () => false,
        run: async () => { dispatched = true; },
      } as never,
    });
    assert.equal(result.started, false);
    assert.ok(result.error);
    assert.equal(dispatched, false);
    assert.equal(run.status, 'running');
  });
});

test('chat.abort still reports no active run when the provider cannot interrupt', async () => {
  await withGateway(async () => false, async ({ socket, aborts }) => {
    socket.emit('message', JSON.stringify({ type: 'chat.abort', sessionId: SESSION_ID }));
    await waitFor(() => aborts.length === 1);
    await waitFor(() => socket.frames.some((frame) => frame.code === 'NO_ACTIVE_RUN'));
  });
});
