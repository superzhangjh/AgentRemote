import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  chatRunsDb,
  closeConnection,
  initializeDatabase,
  sessionsDb,
  userDb,
} from '@/modules/database/index.js';
import { resumeInterruptedChatRuns, runDetachedChatTurn } from '@/modules/websocket/index.js';
import { chatRunRegistry } from '@/modules/websocket/services/chat-run-registry.service.js';
import type { ProviderRuntimeGateway } from '@/modules/websocket/index.js';
import { createCompleteMessage, createNormalizedMessage } from '@/shared/index.js';

const SESSION_ID = 'recovery-session';

async function withIsolatedDatabase(runTest: (userId: number) => void | Promise<void>): Promise<void> {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const tempDirectory = await mkdtemp(path.join(tmpdir(), 'chat-recovery-'));

  closeConnection();
  process.env.DATABASE_PATH = path.join(tempDirectory, 'auth.db');
  await initializeDatabase();

  try {
    const user = userDb.createUser('recoverer', 'hash');
    sessionsDb.createAppSession(SESSION_ID, 'claude', tempDirectory, 'Recovery session');
    await runTest(Number(user.id));
  } finally {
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

async function waitFor(condition: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (condition()) return;
    await new Promise((resolve) => { setTimeout(resolve, 5); });
  }
  throw new Error('Timed out waiting for condition');
}

type RunCall = {
  provider: string;
  command: string;
  options: Record<string, unknown>;
};

function createRuntime(runs: RunCall[]) {
  return {
    hasRuntime: () => true,
    run: async (
      provider: string,
      command: string,
      options: Record<string, unknown>,
    ) => {
      runs.push({ provider, command, options });
    },
    abort: async () => true,
  } as never;
}

test('an interrupted turn is re-dispatched with its original content and options', async () => {
  await withIsolatedDatabase(async (userId) => {
    chatRunsDb.upsertRunning({
      sessionId: SESSION_ID,
      userId,
      provider: 'claude',
      content: 'finish the deploy',
      options: { model: 'claude-opus-5' },
    });

    const runs: RunCall[] = [];
    resumeInterruptedChatRuns(createRuntime(runs));
    await waitFor(() => runs.length === 1);

    assert.equal(runs[0].provider, 'claude');
    assert.equal(runs[0].command, 'finish the deploy');
    assert.equal(runs[0].options.model, 'claude-opus-5');

    // The resumed turn settled, so the row is gone and it will not run again.
    await waitFor(() => chatRunsDb.listInterrupted().length === 0);
  });
});

test('a turn that keeps crashing the server is given up on', async () => {
  await withIsolatedDatabase(async (userId) => {
    chatRunsDb.upsertRunning({
      sessionId: SESSION_ID,
      userId,
      provider: 'claude',
      content: 'crash me',
      options: {},
    });
    // Three resumes already failed; the next one is over the cap.
    chatRunsDb.markResumeAttempt(SESSION_ID);
    chatRunsDb.markResumeAttempt(SESSION_ID);
    chatRunsDb.markResumeAttempt(SESSION_ID);

    const runs: RunCall[] = [];
    resumeInterruptedChatRuns(createRuntime(runs));
    await waitFor(() => chatRunsDb.listInterrupted().length === 0);

    assert.equal(runs.length, 0);
  });
});

test('a detached turn is persisted while it runs and cleared when it settles', async () => {
  await withIsolatedDatabase(async (userId) => {
    let release!: () => void;
    const pending = new Promise<void>((resolve) => { release = resolve; });

    const gateway = {
      hasRuntime: () => true,
      run: async () => { await pending; },
      abort: async () => true,
    } as never;

    const runPromise = runDetachedChatTurn(
      { sessionId: SESSION_ID, userId, content: 'write the report', options: { model: 'claude-opus-5' } },
      { runtime: gateway },
    );

    await waitFor(() => chatRunsDb.listInterrupted().length === 1);
    const row = chatRunsDb.listInterrupted()[0];
    assert.equal(row.content, 'write the report');
    assert.equal(JSON.parse(row.options).model, 'claude-opus-5');

    release();
    await runPromise;
    assert.equal(chatRunsDb.listInterrupted().length, 0);
  });
});

test('recovery does nothing when no turn was interrupted', async () => {
  await withIsolatedDatabase(async () => {
    const runs: RunCall[] = [];
    resumeInterruptedChatRuns(createRuntime(runs));
    await new Promise((resolve) => { setTimeout(resolve, 20); });
    assert.equal(runs.length, 0);
  });
});

test('detached callers receive streamed failures, interruption and missing completion', async () => {
  await withIsolatedDatabase(async (userId) => {
    const quotaError = 'You’ve hit your usage limit. Try again later.';
    const cases = [
      { error: quotaError, exitCode: 1, expected: quotaError },
      { exitCode: 1, expected: 'Agent 执行失败，未正常完成。' },
      { exitCode: 0, aborted: true, expected: '执行已中断。' },
      { expected: 'Agent 执行失败，未正常完成。' },
      { exitCode: 0, expected: null },
    ];
    for (const scenario of cases) {
      const runtime: ProviderRuntimeGateway = {
        hasRuntime: () => true,
        run: async (_provider, _command, _options, writer) => {
          if (scenario.error) writer.send(createNormalizedMessage({ kind: 'error', provider: 'claude', content: scenario.error }));
          if (scenario.exitCode !== undefined) writer.send(createCompleteMessage({ provider: 'claude', exitCode: scenario.exitCode, aborted: scenario.aborted }));
        },
        abort: async () => true,
        resolveToolApproval: () => {},
        getPendingApprovalsForSession: () => [],
      };
      const result = await runDetachedChatTurn({ sessionId: SESSION_ID, userId, content: 'plan', resumable: false }, { runtime });
      assert.deepEqual(result, { started: true, error: scenario.expected });
    }
  });
});
