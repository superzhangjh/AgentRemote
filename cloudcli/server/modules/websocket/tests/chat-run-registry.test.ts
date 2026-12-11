import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { closeConnection, getConnection, initializeDatabase, sessionsDb } from '@/modules/database/index.js';
import {
  registerDesktopNotificationClient,
  syncDesktopTaskProgress,
  unregisterDesktopNotificationClient,
} from '@/modules/notifications/index.js';
import { chatRunRegistry } from '@/modules/websocket/services/chat-run-registry.service.js';
import { connectedClients } from '@/modules/websocket/services/websocket-state.service.js';
import { clearExternalSessionActivity, isExternalSessionBusy, setExternalSessionActivity } from '@/modules/websocket/services/external-session-activity.service.js';

test('a managed terminal event releases the bridge busy frame for its own turn', async () => {
  await withIsolatedDatabase(() => {
    sessionsDb.createAppSession('bridge-run', 'opencode', '/workspace/demo');
    const run = chatRunRegistry.startRun({ appSessionId: 'bridge-run', provider: 'opencode', providerSessionId: null, connection: null, userId: null });
    assert.ok(run);
    setExternalSessionActivity('bridge-run', 'opencode', true);
    assert.equal(isExternalSessionBusy('bridge-run'), true);
    chatRunRegistry.completeRun('bridge-run', { exitCode: 0 });
    assert.equal(isExternalSessionBusy('bridge-run'), false);
    clearExternalSessionActivity();
  });
});

/**
 * Minimal stand-in for a websocket connection: collects every JSON frame the
 * gateway writer forwards so assertions can inspect the outbound protocol.
 */
class FakeConnection {
  OPEN = 1;
  readyState = 1; // WS_OPEN_STATE
  frames: Array<Record<string, unknown>> = [];

  send(data: string): void {
    this.frames.push(JSON.parse(data) as Record<string, unknown>);
  }
}

test('provider waiting status survives activity snapshots and token budgets', async () => {
  await withIsolatedDatabase(() => {
    sessionsDb.createAppSession('waiting-status', 'opencode', '/workspace/demo');
    const run = chatRunRegistry.startRun({ appSessionId: 'waiting-status', provider: 'opencode', providerSessionId: null, connection: null, userId: null });
    assert.ok(run);
    try {
      run.writer.send({ kind: 'status', text: '消息已提交，等待模型响应', sessionId: 'waiting-status', provider: 'opencode' });
      assert.equal(run.notificationDetail, '消息已提交，等待模型响应');
      run.writer.send({ kind: 'status', text: 'token_budget', sessionId: 'waiting-status', provider: 'opencode' });
      assert.equal(run.notificationDetail, '消息已提交，等待模型响应');
      assert.equal(chatRunRegistry.listRunningRuns().find((item) => item.sessionId === 'waiting-status')?.statusText, '消息已提交，等待模型响应');
    } finally {
      chatRunRegistry.completeRun('waiting-status', { exitCode: 0 });
    }
  });
});

test('running task activity reaches only its user and reconnect sync clears completed runs', async () => {
  await withIsolatedDatabase(() => {
    const db = getConnection();
    db.prepare('INSERT INTO users (id, username, password_hash) VALUES (?, ?, ?)').run(1, 'one', 'hash');
    db.prepare('INSERT INTO users (id, username, password_hash) VALUES (?, ?, ?)').run(2, 'two', 'hash');
    sessionsDb.createAppSession('app-progress-1', 'claude', '/workspace/demo');
    const owner = new FakeConnection();
    const other = new FakeConnection();
    registerDesktopNotificationClient({ userId: 1, deviceId: 'owner', ws: owner as never });
    registerDesktopNotificationClient({ userId: 2, deviceId: 'other', ws: other as never });

    try {
      const run = chatRunRegistry.startRun({
        appSessionId: 'app-progress-1', provider: 'claude', providerSessionId: null,
        connection: null, userId: 1,
      });
      assert.ok(run);
      run.writer.send({ kind: 'tool_use', toolId: 'tool-1', toolName: 'Bash', sessionId: 'native-1', provider: 'claude' });
      run.writer.send({ kind: 'tool_use', toolId: 'tool-1', toolName: 'Bash', sessionId: 'native-1', provider: 'claude' });
      assert.equal(other.frames.length, 0);
      const updates = owner.frames.filter((frame) => frame.type === 'task_progress');
      assert.equal(updates.length, 2);
      assert.deepEqual(updates.map((frame) => (frame.payload as { steps: number }).steps), [0, 1]);

      const reconnected = new FakeConnection();
      syncDesktopTaskProgress(1, reconnected as never);
      const snapshot = reconnected.frames[0]?.payload;
      assert.ok(Array.isArray(snapshot));
      assert.equal(snapshot.length, 1);

      // A permission prompt parks the run on the user; the phone must be told it
      // is waiting rather than working.
      run.writer.send({ kind: 'permission_request', toolName: 'Bash', sessionId: 'native-1', provider: 'claude' });
      assert.deepEqual(owner.frames.at(-1)?.payload, {
        sessionId: 'app-progress-1', provider: 'claude', title: 'Agent 任务',
        detail: '等待审批', steps: 1, state: 'running', waiting: true,
      });

      run.writer.send({ kind: 'complete', sessionId: 'native-1', provider: 'claude', exitCode: 0 });
      assert.deepEqual(owner.frames.at(-1)?.type, 'task_progress');
      assert.deepEqual(owner.frames.at(-1)?.payload, {
        sessionId: 'app-progress-1', provider: 'claude', title: 'Agent 任务',
        detail: '等待审批', steps: 1, state: 'finished', waiting: false,
      });
      syncDesktopTaskProgress(1, reconnected as never);
      assert.deepEqual(reconnected.frames.at(-1)?.payload, []);
    } finally {
      unregisterDesktopNotificationClient(owner as never);
      unregisterDesktopNotificationClient(other as never);
    }
  });
});

async function withIsolatedDatabase(runTest: () => void | Promise<void>): Promise<void> {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const tempDirectory = await mkdtemp(path.join(tmpdir(), 'chat-run-registry-'));
  const databasePath = path.join(tempDirectory, 'auth.db');

  closeConnection();
  process.env.DATABASE_PATH = databasePath;
  await writeFile(databasePath, '');
  await initializeDatabase();

  try {
    await runTest();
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

test('live events are remapped to the app session id and sequenced', async () => {
  await withIsolatedDatabase(() => {
    sessionsDb.createAppSession('app-run-1', 'claude', '/workspace/demo');
    const connection = new FakeConnection();
    const run = chatRunRegistry.startRun({
      appSessionId: 'app-run-1',
      provider: 'claude',
      providerSessionId: null,
      connection,
      userId: 'user-1',
    });
    assert.ok(run);

    run.writer.send({ kind: 'stream_delta', provider: 'claude', sessionId: 'provider-id-9', content: 'hello' });
    run.writer.send({ kind: 'text', provider: 'claude', sessionId: 'provider-id-9', content: 'hello world' });

    assert.equal(connection.frames.length, 2);
    assert.equal(connection.frames[0]?.sessionId, 'app-run-1');
    assert.equal(connection.frames[0]?.seq, 1);
    assert.equal(connection.frames[1]?.sessionId, 'app-run-1');
    assert.equal(connection.frames[1]?.seq, 2);
  });
});

test('run start and completion activity are broadcast to every connected chat client', async () => {
  await withIsolatedDatabase(() => {
    sessionsDb.createAppSession('app-activity-1', 'codex', '/workspace/demo');
    const phone = new FakeConnection();
    const computer = new FakeConnection();
    connectedClients.add(phone as never);
    connectedClients.add(computer as never);

    const run = chatRunRegistry.startRun({
      appSessionId: 'app-activity-1',
      provider: 'codex',
      providerSessionId: null,
      connection: null,
      userId: null,
    });
    assert.ok(run);
    run.writer.send({ kind: 'complete', provider: 'codex', sessionId: 'native-1', exitCode: 0 });

    for (const client of [phone, computer]) {
      assert.deepEqual(
        client.frames.filter((frame) => frame.kind === 'session_activity')
          .map((frame) => frame.isProcessing),
        [true, false],
      );
      assert.ok(client.frames.every((frame) => frame.kind === 'session_activity'));
    }
  });
});

test('session_created is swallowed and persisted as the provider-id mapping', async () => {
  await withIsolatedDatabase(async () => {
    sessionsDb.createAppSession('app-run-2', 'cursor', '/workspace/demo');
    const connection = new FakeConnection();
    connectedClients.add(connection as never);
    const run = chatRunRegistry.startRun({
      appSessionId: 'app-run-2',
      provider: 'cursor',
      providerSessionId: null,
      connection,
      userId: null,
    });
    assert.ok(run);

    run.writer.send({
      kind: 'session_created',
      provider: 'cursor',
      sessionId: 'cursor-native-7',
      newSessionId: 'cursor-native-7',
    });

    // The upsert is broadcast without blocking the run: resolving the owning
    // project's display name is async, so let that settle before asserting.
    await new Promise((resolve) => { setTimeout(resolve, 0); });

    // The provider-native event itself is never forwarded...
    const sessionUpserts = connection.frames.filter((frame) => frame.kind === 'session_upserted');
    assert.equal(sessionUpserts.length, 1);
    assert.equal(sessionUpserts[0]?.sessionId, 'app-run-2');
    assert.equal(sessionUpserts[0]?.providerSessionId, 'cursor-native-7');
    // ...but the canonical mapping is recorded and persisted in the database.
    assert.equal(run.providerSessionId, 'cursor-native-7');
    assert.equal(sessionsDb.getSessionById('app-run-2')?.provider_session_id, 'cursor-native-7');
  });
});

test('complete marks the run finished and duplicate completes are dropped', async () => {
  await withIsolatedDatabase(() => {
    sessionsDb.createAppSession('app-run-3', 'codex', '/workspace/demo');
    const connection = new FakeConnection();
    const run = chatRunRegistry.startRun({
      appSessionId: 'app-run-3',
      provider: 'codex',
      providerSessionId: null,
      connection,
      userId: null,
    });
    assert.ok(run);

    run.writer.send({ kind: 'complete', provider: 'codex', sessionId: 'native-3', exitCode: 0 });
    // Late duplicate from a killed runtime's exit handler.
    run.writer.send({ kind: 'complete', provider: 'codex', sessionId: 'native-3', exitCode: 1 });

    const completes = connection.frames.filter((frame) => frame.kind === 'complete');
    assert.equal(completes.length, 1);
    assert.equal(completes[0]?.actualSessionId, 'app-run-3');
    assert.equal(chatRunRegistry.isProcessing('app-run-3'), false);

    // completeRun is also a no-op once the run already completed.
    chatRunRegistry.completeRun('app-run-3', { exitCode: 1 });
    assert.equal(connection.frames.filter((frame) => frame.kind === 'complete').length, 1);
  });
});

test('a finished run\'s safety net cannot complete the session\'s next run', async () => {
  await withIsolatedDatabase(() => {
    sessionsDb.createAppSession('app-run-9', 'codex', '/workspace/demo');
    const connection = new FakeConnection();

    const firstRun = chatRunRegistry.startRun({
      appSessionId: 'app-run-9',
      provider: 'codex',
      providerSessionId: null,
      connection,
      userId: null,
    });
    assert.ok(firstRun);
    firstRun.writer.send({ kind: 'complete', provider: 'codex', sessionId: 'native-9', exitCode: 0 });

    // A queued message starts the next run before the first run's runtime
    // promise settles (the chat handler's `finally` hasn't executed yet).
    const secondRun = chatRunRegistry.startRun({
      appSessionId: 'app-run-9',
      provider: 'codex',
      providerSessionId: null,
      connection,
      userId: null,
    });
    assert.ok(secondRun);

    // First run's safety net fires late: it must not touch the new run.
    chatRunRegistry.completeRunIfCurrent(firstRun, { exitCode: 1 });
    const priorFrames = connection.frames.length;
    const priorEvents = firstRun.events.length;
    firstRun.writer.send({ kind: 'stream_delta', provider: 'codex', sessionId: 'native-9', content: 'late output' });
    firstRun.writer.send({ kind: 'tool_use', provider: 'codex', sessionId: 'native-9', toolName: 'Bash' });
    firstRun.writer.send({ kind: 'permission_request', provider: 'codex', sessionId: 'native-9', requestId: 'stale-question' });
    firstRun.writer.send({ kind: 'status', provider: 'codex', sessionId: 'native-9', text: 'old task still running' });
    firstRun.writer.setSessionId('stale-native-id');
    firstRun.writer.send({ kind: 'session_created', provider: 'codex', sessionId: 'stale-native-id', newSessionId: 'stale-native-id' });
    assert.equal(connection.frames.length, priorFrames, 'finished turns must not send late events');
    assert.equal(firstRun.events.length, priorEvents, 'late events must not enter replay history');
    assert.equal(sessionsDb.getSessionById('app-run-9')?.provider_session_id, null, 'a finished turn must not overwrite the native session mapping');
    assert.equal(chatRunRegistry.isProcessing('app-run-9'), true);
    assert.equal(connection.frames.filter((frame) => frame.kind === 'complete').length, 1);

    // The second run's own safety net still works while it is current.
    chatRunRegistry.completeRunIfCurrent(secondRun, { exitCode: 1 });
    assert.equal(chatRunRegistry.isProcessing('app-run-9'), false);
    assert.equal(connection.frames.filter((frame) => frame.kind === 'complete').length, 2);
  });
});

test('listRunningRuns returns only currently running app sessions', async () => {
  await withIsolatedDatabase(() => {
    sessionsDb.createAppSession('app-run-7', 'claude', '/workspace/demo');
    sessionsDb.createAppSession('app-run-8', 'codex', '/workspace/demo');
    const connection = new FakeConnection();

    const completedRun = chatRunRegistry.startRun({
      appSessionId: 'app-run-7',
      provider: 'claude',
      providerSessionId: null,
      connection,
      userId: null,
    });
    assert.ok(completedRun);

    const runningRun = chatRunRegistry.startRun({
      appSessionId: 'app-run-8',
      provider: 'codex',
      providerSessionId: null,
      connection,
      userId: null,
    });
    assert.ok(runningRun);

    chatRunRegistry.completeRun('app-run-7', { exitCode: 0 });

    const runningSessions = chatRunRegistry.listRunningRuns();
    assert.deepEqual(runningSessions.map((session) => session.sessionId), ['app-run-8']);
    assert.equal(runningSessions[0]?.provider, 'codex');
  });
});

test('replayEvents returns only events after the requested seq', async () => {
  await withIsolatedDatabase(() => {
    sessionsDb.createAppSession('app-run-4', 'claude', '/workspace/demo');
    const connection = new FakeConnection();
    const run = chatRunRegistry.startRun({
      appSessionId: 'app-run-4',
      provider: 'claude',
      providerSessionId: null,
      connection,
      userId: null,
    });
    assert.ok(run);

    run.writer.send({ kind: 'stream_delta', provider: 'claude', sessionId: 'x', content: 'a' });
    run.writer.send({ kind: 'stream_delta', provider: 'claude', sessionId: 'x', content: 'b' });
    run.writer.send({ kind: 'stream_delta', provider: 'claude', sessionId: 'x', content: 'c' });

    const replayed = chatRunRegistry.replayEvents('app-run-4', 1);
    assert.deepEqual(replayed.map((event) => event.content), ['b', 'c']);
    assert.deepEqual(replayed.map((event) => event.seq), [2, 3]);
  });
});

test('attachConnection adds a socket without cutting off the ones already watching', async () => {
  await withIsolatedDatabase(() => {
    sessionsDb.createAppSession('app-run-5', 'opencode', '/workspace/demo');
    const firstConnection = new FakeConnection();
    const run = chatRunRegistry.startRun({
      appSessionId: 'app-run-5',
      provider: 'opencode',
      providerSessionId: null,
      connection: firstConnection,
      userId: null,
    });
    assert.ok(run);

    run.writer.send({ kind: 'stream_delta', provider: 'opencode', sessionId: 'o', content: 'before' });

    // A second tab on the same session subscribes mid-run.
    const secondConnection = new FakeConnection();
    assert.equal(chatRunRegistry.attachConnection('app-run-5', secondConnection), true);
    run.writer.send({ kind: 'stream_delta', provider: 'opencode', sessionId: 'o', content: 'after' });

    assert.deepEqual(firstConnection.frames.map((frame) => frame.content), ['before', 'after']);
    assert.deepEqual(secondConnection.frames.map((frame) => frame.content), ['after']);
  });
});

test('a refreshed tab stops receiving once its old socket is closed', async () => {
  await withIsolatedDatabase(() => {
    sessionsDb.createAppSession('app-run-5b', 'opencode', '/workspace/demo');
    const staleConnection = new FakeConnection();
    const run = chatRunRegistry.startRun({
      appSessionId: 'app-run-5b',
      provider: 'opencode',
      providerSessionId: null,
      connection: staleConnection,
      userId: null,
    });
    assert.ok(run);

    // The page reloads: the original socket closes and the fresh one subscribes.
    staleConnection.readyState = 3;
    const reloadedConnection = new FakeConnection();
    assert.equal(chatRunRegistry.attachConnection('app-run-5b', reloadedConnection), true);

    run.writer.send({ kind: 'stream_delta', provider: 'opencode', sessionId: 'o', content: 'after' });
    run.writer.send({ kind: 'stream_delta', provider: 'opencode', sessionId: 'o', content: 'later' });

    assert.deepEqual(staleConnection.frames, []);
    assert.deepEqual(reloadedConnection.frames.map((frame) => frame.content), ['after', 'later']);
  });
});

test('startRun rejects a second concurrent run for the same session', async () => {
  await withIsolatedDatabase(() => {
    sessionsDb.createAppSession('app-run-6', 'opencode', '/workspace/demo');
    const connection = new FakeConnection();
    const first = chatRunRegistry.startRun({
      appSessionId: 'app-run-6',
      provider: 'opencode',
      providerSessionId: null,
      connection,
      userId: null,
    });
    assert.ok(first);

    const second = chatRunRegistry.startRun({
      appSessionId: 'app-run-6',
      provider: 'opencode',
      providerSessionId: null,
      connection,
      userId: null,
    });
    assert.equal(second, null);

    // After the run finishes a new one is allowed again.
    chatRunRegistry.completeRun('app-run-6', { exitCode: 0 });
    const third = chatRunRegistry.startRun({
      appSessionId: 'app-run-6',
      provider: 'opencode',
      providerSessionId: null,
      connection,
      userId: null,
    });
    assert.ok(third);
  });
});

test('a run outcome is persisted on the session and cleared by the next run', async () => {
  await withIsolatedDatabase(() => {
    sessionsDb.createAppSession('app-outcome-1', 'claude', '/workspace/demo');
    const connection = new FakeConnection();

    const failed = chatRunRegistry.startRun({
      appSessionId: 'app-outcome-1',
      provider: 'claude',
      providerSessionId: null,
      connection,
      userId: null,
    });
    assert.ok(failed);
    // Starting a fresh attempt clears any prior outcome.
    assert.equal(sessionsDb.getSessionById('app-outcome-1')?.last_run_outcome, null);

    failed.writer.send({ kind: 'complete', provider: 'claude', sessionId: 'native', exitCode: 1, success: false });
    assert.equal(sessionsDb.getSessionById('app-outcome-1')?.last_run_outcome, 'error');

    const interrupted = chatRunRegistry.startRun({
      appSessionId: 'app-outcome-1',
      provider: 'claude',
      providerSessionId: null,
      connection,
      userId: null,
    });
    assert.ok(interrupted);
    assert.equal(sessionsDb.getSessionById('app-outcome-1')?.last_run_outcome, null);

    chatRunRegistry.completeRun('app-outcome-1', { exitCode: 0, aborted: true });
    assert.equal(sessionsDb.getSessionById('app-outcome-1')?.last_run_outcome, 'interrupted');

    // A successful run clears the interrupted marker too.
    const succeeded = chatRunRegistry.startRun({
      appSessionId: 'app-outcome-1',
      provider: 'claude',
      providerSessionId: null,
      connection,
      userId: null,
    });
    assert.ok(succeeded);
    chatRunRegistry.completeRun('app-outcome-1', { exitCode: 0 });
    assert.equal(sessionsDb.getSessionById('app-outcome-1')?.last_run_outcome, null);
  });
});

test('a run with no originating connection streams to a session already watched', async () => {
  await withIsolatedDatabase(() => {
    sessionsDb.createAppSession('app-watch-1', 'codex', '/workspace/demo');
    const watcher = new FakeConnection();
    // The client opened the session while it was idle. A queued message is then
    // claimed by the dispatcher, which starts a run with no socket of its own.
    chatRunRegistry.subscribeSession('app-watch-1', watcher as never);

    const run = chatRunRegistry.startRun({
      appSessionId: 'app-watch-1',
      provider: 'codex',
      providerSessionId: null,
      connection: null,
      userId: null,
    });
    assert.ok(run);

    run.writer.send({ kind: 'permission_request', requestId: 'req-1', toolName: 'Bash', provider: 'codex', sessionId: 'native-1' });
    run.writer.send({ kind: 'stream_delta', provider: 'codex', sessionId: 'native-1', content: 'hi' });

    // The watcher receives the approval prompt and stream live, without having
    // to reconnect and re-subscribe.
    assert.deepEqual(watcher.frames.map((frame) => frame.kind), ['permission_request', 'stream_delta']);
    assert.equal(watcher.frames[0]?.sessionId, 'app-watch-1');
  });
});

test('a run with an originating socket streams to that socket and every other watcher', async () => {
  await withIsolatedDatabase(() => {
    sessionsDb.createAppSession('app-watch-2', 'claude', '/workspace/demo');
    const sender = new FakeConnection();
    const secondTab = new FakeConnection();
    chatRunRegistry.subscribeSession('app-watch-2', sender as never);
    chatRunRegistry.subscribeSession('app-watch-2', secondTab as never);

    const run = chatRunRegistry.startRun({
      appSessionId: 'app-watch-2',
      provider: 'claude',
      providerSessionId: null,
      connection: sender,
      userId: null,
    });
    assert.ok(run);
    run.writer.send({ kind: 'stream_delta', provider: 'claude', sessionId: 'native-2', content: 'hello' });

    assert.deepEqual(sender.frames.map((frame) => frame.content), ['hello']);
    assert.deepEqual(secondTab.frames.map((frame) => frame.content), ['hello']);
  });
});

test('a closed socket is dropped from the watchers of a later run', async () => {
  await withIsolatedDatabase(() => {
    sessionsDb.createAppSession('app-watch-3', 'codex', '/workspace/demo');
    const closed = new FakeConnection();
    chatRunRegistry.subscribeSession('app-watch-3', closed as never);
    chatRunRegistry.unsubscribeConnection(closed as never);

    const run = chatRunRegistry.startRun({
      appSessionId: 'app-watch-3',
      provider: 'codex',
      providerSessionId: null,
      connection: null,
      userId: null,
    });
    assert.ok(run);
    run.writer.send({ kind: 'stream_delta', provider: 'codex', sessionId: 'native-3', content: 'gone' });

    assert.deepEqual(closed.frames, []);
  });
});
