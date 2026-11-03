import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { promisify } from 'node:util';
import { mkdtemp, rm, writeFile, readFile, mkdir, readdir, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { closeConnection, getConnection, initializeDatabase, sessionsDb, tasksDb, workItemsDb } from '@/modules/database/index.js';
import { noopOfficeMemoryService } from '@/modules/office-memory/index.js';
import { createWorkItemsService } from '@/modules/tasks/services/work-items.service.js';
import { createTasksService } from '@/modules/tasks/tasks.service.js';
import type { ProviderRuntimeGateway } from '@/modules/websocket/index.js';
import { chatRunRegistry } from '@/modules/websocket/index.js';
import { AppError } from '@/shared/utils.js';
import { worktreeServices } from '@/modules/worktrees/index.js';

const fakeRuntime: ProviderRuntimeGateway = {
  hasRuntime: () => true,
  run: async () => undefined,
  abort: async () => true,
  resolveToolApproval: () => {},
  getPendingApprovalsForSession: () => [],
};

/**
 * Builds an isolated database plus a work-items service whose provider, git and
 * transcript side effects are deterministic fakes. Worker turns are held open by
 * `completeTurn` so scheduling, cancellation and recovery can be asserted at
 * each step instead of racing the run.
 */
async function withFixture(
  run: (fixture: {
    taskId: string;
    projectPath: string;
    service: ReturnType<typeof createWorkItemsService>;
    completeTurn: (sessionId: string, error?: string | null) => void;
    deliveryFor: (sessionId: string, text: string) => void;
    sessions: string[];
    worktreeBranches: string[];
    abortedSessions: string[];
    completedSessions: string[];
    setUsage: (sessionId: string, used: number) => void;
  }) => Promise<void>,
  overrides: Parameters<typeof createWorkItemsService>[0] = {},
): Promise<void> {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const tempDirectory = await mkdtemp(path.join(tmpdir(), 'work-items-'));
  const projectPath = path.join(tempDirectory, 'repo');

  closeConnection();
  process.env.DATABASE_PATH = path.join(tempDirectory, 'auth.db');
  await writeFile(process.env.DATABASE_PATH!, '');
  await initializeDatabase();

  const taskId = 'task-1';
  sessionsDb.createAppSession('boss-session', 'claude', projectPath, '并发任务');
  tasksDb.createTask({
    taskId,
    title: '并发任务',
    goal: '完成登录模块',
    projectPath,
    primarySessionId: 'boss-session',
    provider: 'claude',
  });

  const pendingTurns = new Map<string, (result: { started: boolean; error: string | null }) => void>();
  const activeSessions = new Set<string>();
  const deliveries = new Map<string, string>();
  const usage = new Map<string, number>();
  const sessions: string[] = [];
  const worktreeBranches: string[] = [];
  const abortedSessions: string[] = [];
  const completedSessions: string[] = [];
  let sessionCounter = 0;

  const service = createWorkItemsService({ memory: noopOfficeMemoryService,
    runtime: fakeRuntime,
    prepareTarget: async (input) => ({ ...input, credentialId: input.credentialId ?? undefined }),
    prepareWorkspace: async () => {},
    readProjectBranch: async () => 'main',
    refreshWorkspace: async () => {},
    checkpointWorkspace: async () => 'commit-1',
    readDiff: async () => ({ files: [{ status: 'M', path: 'src/login.ts' }], diff: 'diff' }),
    worktrees: {
      create: async ({ projectPath: repoPath, branch }) => {
        worktreeBranches.push(branch);
        return { worktreePath: `${repoPath}-wt-${worktreeBranches.length}`, branch, createdBranch: true };
      },
      remove: async () => ({ removedPath: '', branch: null, branchDeleted: false, archivedProjectId: null, archivalError: null }),
      merge: async () => ({ mergedBranch: 'agent', targetBranch: 'main', squash: true, removedWorktree: null, cleanupError: null }),
    },
    createExecutionSession: async (input) => {
      sessionCounter += 1;
      const rolePrefix = input.role ?? 'worker';
      const sessionId = `${rolePrefix}-${sessionCounter}`;
      sessions.push(sessionId);
      activeSessions.add(sessionId);
      return { sessionId, provider: input.provider, projectPath: input.projectPath, sessionName: rolePrefix, ...(input.model ? { model: input.model } : {}) };
    },
    fetchHistory: async (sessionId) => ({
      messages: [{ kind: 'text', role: 'assistant', content: deliveries.get(sessionId) ?? deliveries.get('boss-session') ?? '完成' }],
    }) as never,
    getSessionTokenUsage: async (sessionId) => ({ used: usage.get(sessionId) ?? 0 }),
    dispatchTurn: (input) => new Promise((resolve) => {
      pendingTurns.set(input.sessionId, resolve);
    }),
    isSessionActive: (sessionId) => activeSessions.has(sessionId),
    abortSession: async (_provider, sessionId) => {
      abortedSessions.push(sessionId);
      activeSessions.delete(sessionId);
      return true;
    },
    completeSessionRun: (sessionId) => {
      completedSessions.push(sessionId);
    },
    readChangedFiles: async () => 'M src/login.ts',
    maxConcurrentWorkers: () => 3,
    ...overrides,
  });

  const completeTurn = (sessionId: string, error: string | null = null): void => {
    const targetId = pendingTurns.has(sessionId)
      ? sessionId
      : (sessionId === 'boss-session'
          ? [...pendingTurns.keys()].find((k) => k !== sessionId) ?? sessionId
          : sessionId);
    const resolve = pendingTurns.get(targetId);
    pendingTurns.delete(targetId);
    activeSessions.delete(targetId);
    resolve?.({ started: true, error });
  };

  try {
    await run({
      taskId,
      projectPath,
      service,
      completeTurn,
      deliveryFor: (sessionId, text) => deliveries.set(sessionId, text),
      sessions,
      worktreeBranches,
      abortedSessions,
      completedSessions,
      setUsage: (sessionId, used) => usage.set(sessionId, used),
    });
  } finally {
    closeConnection();
    if (previousDatabasePath === undefined) {
      delete process.env.DATABASE_PATH;
    } else {
      process.env.DATABASE_PATH = previousDatabasePath;
    }
    await rm(tempDirectory, { recursive: true, force: true });
  }
}

/** Lets queued microtasks (finalize -> post-delivery dispatch) run. */
const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

test('worker watchdog ignores active output and approvals, then restarts twice without duplicate writers', async () => {
  let activityAt = 10_000;
  let waitingForApproval = false;
  await withFixture(async ({ taskId, service, sessions, worktreeBranches, abortedSessions, completeTurn }) => {
    const item = service.createWorkItem(taskId, { title: '卡住员工', canModifyRepo: true });
    await service.dispatchTask(taskId);
    const workspace = service.getWorkItem(item.workItemId).worktreePath;
    assert.equal(await service.checkStalledWorkers(10_999), 0, 'new output keeps the attempt alive');
    waitingForApproval = true;
    assert.equal(await service.checkStalledWorkers(30_000), 0, 'human approval is not a stalled worker');
    waitingForApproval = false;
    assert.equal(await service.checkStalledWorkers(30_999), 0, 'approval waiting resets the inactivity window');
    assert.equal(await service.checkStalledWorkers(31_001), 1);
    assert.equal(sessions.length, 2);
    assert.deepEqual(abortedSessions, ['worker-1']);
    assert.equal(service.getWorkItem(item.workItemId).worktreePath, workspace);
    assert.equal(worktreeBranches.length, 1, 'the retry must preserve existing worker changes');
    completeTurn('worker-1');
    await settle();
    assert.equal(service.getWorkItem(item.workItemId).assigneeSessionId, 'worker-2', 'late completion cannot overwrite replacement');
    activityAt = 40_000;
    assert.equal(await service.checkStalledWorkers(41_001), 1);
    assert.equal(sessions.length, 3);
    completeTurn('worker-2');
    await settle();
    activityAt = 50_000;
    assert.equal(await service.checkStalledWorkers(51_001), 0);
    assert.equal(service.getWorkItem(item.workItemId).status, 'interrupted');
    assert.equal(sessions.length, 3, 'two automatic restarts are the hard limit');
    assert.deepEqual(abortedSessions, ['worker-1', 'worker-2', 'worker-3']);
    assert.equal(workItemsDb.listRuns(item.workItemId).filter((run) => run.status === 'running').length, 0);
    completeTurn('worker-3');
    await settle();
    assert.equal(service.getWorkItem(item.workItemId).status, 'interrupted');
  }, { getLastActivityAt: () => activityAt, stallTimeoutMs: () => 1000, runtime: { ...fakeRuntime, getPendingApprovalsForSession: () => waitingForApproval ? [{}] : [] } });
});

test('watchdog never restarts a worker whose native stop is unconfirmed or activity is unobserved', async () => {
  let observed = false;
  await withFixture(async ({ taskId, service, sessions, completeTurn }) => {
    const item = service.createWorkItem(taskId, { title: '外部员工', canModifyRepo: false });
    await service.dispatchTask(taskId);
    assert.equal(await service.checkStalledWorkers(10_000), 0);
    assert.equal(tasksDb.listEvents(taskId).some((event) => event.type === 'worker_watchdog_stalled'), false);
    observed = true;
    assert.equal(await service.checkStalledWorkers(10_000), 0);
    assert.equal(sessions.length, 1);
    assert.equal(service.getWorkItem(item.workItemId).status, 'running');
    assert.equal(tasksDb.listEvents(taskId).filter((event) => event.type === 'worker_watchdog_failed').length, 1);
    completeTurn('worker-1');
    await settle();
  }, { getLastActivityAt: () => observed ? 1 : null, stallTimeoutMs: () => 1000, abortSession: async () => false });
});

test('unchanged token heartbeats and generic statuses do not extend worker activity', async () => {
  await withFixture(async ({ taskId, service, completeTurn }) => {
    const item = service.createWorkItem(taskId, { title: '心跳员工', canModifyRepo: false });
    await service.dispatchTask(taskId);
    const run = chatRunRegistry.startRun({ appSessionId: 'worker-1', provider: 'claude', providerSessionId: null, connection: null, userId: null });
    assert.ok(run);
    run.startedAt = 1000;
    run.writer.send({ id: 'usage-1', kind: 'status', timestamp: new Date(2000).toISOString(), text: 'token_budget', tokenBudget: { used: 10 } });
    run.writer.send({ id: 'activity', kind: 'stream_delta', timestamp: new Date(3000).toISOString(), content: '正在工作' });
    run.writer.send({ id: 'usage-2', kind: 'status', timestamp: new Date(4000).toISOString(), text: 'token_budget', tokenBudget: { used: 10 } });
    run.writer.send({ id: 'heartbeat', kind: 'status', timestamp: new Date(4500).toISOString(), text: 'still_running' });
    assert.equal(await service.checkStalledWorkers(3500), 0, 'real output refreshes activity');
    assert.equal(await service.checkStalledWorkers(4501), 1, 'repeated counters cannot hide a stall');
    chatRunRegistry.completeRun('worker-1', { exitCode: 1, aborted: true });
    completeTurn('worker-1');
    completeTurn('worker-2');
    await settle();
  }, { stallTimeoutMs: () => 1000 });
});

test('work items record dependencies and reject unknown ones', async () => {
  await withFixture(async ({ taskId, service }) => {
    const first = service.createWorkItem(taskId, { title: '后端接口' });
    const second = service.createWorkItem(taskId, {
      title: '前端页面',
      dependencies: [first.workItemId],
      canModifyRepo: false,
    });

    assert.equal(second.dependencies[0], first.workItemId);
    assert.equal(second.canModifyRepo, false);
    assert.equal(service.listWorkItems(taskId).length, 2);

    assert.throws(
      () => service.createWorkItem(taskId, { title: '坏的', dependencies: ['missing-id'] }),
      (error: unknown) => error instanceof AppError && error.code === 'INVALID_WORK_ITEM_DEPENDENCY',
    );
  });
});

test('the scheduler runs only unblocked items, caps concurrency, and isolates writers', async () => {
  await withFixture(async ({ taskId, projectPath, service, worktreeBranches }) => {
    const writer = service.createWorkItem(taskId, { title: 'A 后端', canModifyRepo: true });
    const dependent = service.createWorkItem(taskId, { title: 'B 依赖 A', dependencies: [writer.workItemId] });
    // Three more independent, read-only items to exceed the cap of three workers.
    service.createWorkItem(taskId, { title: 'C', canModifyRepo: false });
    service.createWorkItem(taskId, { title: 'D', canModifyRepo: false });
    service.createWorkItem(taskId, { title: 'E', canModifyRepo: false });

    const dispatch = await service.dispatchTask(taskId, { maxConcurrency: 3 });

    // A writer plus two read-only items may start (cap is three); the item
    // depending on A stays blocked.
    assert.equal(dispatch.started.length, 3);
    assert.ok(dispatch.blocked.includes(dependent.workItemId));
    // A write-capable worker got its own worktree branch; read-only ones did not.
    assert.equal(worktreeBranches.length, 1);
    const writerView = service.getWorkItem(writer.workItemId);
    assert.equal(writerView.status, 'running');
    assert.ok(writerView.worktreePath?.startsWith(projectPath));

    // A second pass while three are running starts nothing new.
    const second = await service.dispatchTask(taskId, { maxConcurrency: 3 });
    assert.equal(second.started.length, 0);
  });
});

test('a delivery records usage and unblocks its dependents', async () => {
  await withFixture(async ({ taskId, service, completeTurn, setUsage }) => {
    const first = service.createWorkItem(taskId, { title: 'A' });
    const second = service.createWorkItem(taskId, { title: 'B', dependencies: [first.workItemId] });

    await service.dispatchTask(taskId);
    const firstSession = service.getWorkItem(first.workItemId).assigneeSessionId!;
    setUsage(firstSession, 250);
    completeTurn(firstSession);
    await settle();

    const delivered = service.getWorkItem(first.workItemId);
    assert.equal(delivered.status, 'delivered');
    assert.equal(delivered.delivery?.summary, '完成');
    assert.ok(delivered.delivery?.files?.includes('src/login.ts'));

    // The unblocked dependent now runs, with its own worker session.
    const dependent = service.getWorkItem(second.workItemId);
    assert.equal(dependent.status, 'running');
    assert.notEqual(dependent.assigneeSessionId, firstSession);

    assert.equal(service.getTaskCost(taskId).tokensUsed, 250);
  });
});

test('stopping one worker aborts only that item', async () => {
  await withFixture(async ({ taskId, service, abortedSessions, completedSessions }) => {
    const first = service.createWorkItem(taskId, { title: 'A' });
    const second = service.createWorkItem(taskId, { title: 'B' });
    await service.dispatchTask(taskId, { maxConcurrency: 3 });

    const stopped = await service.stopWorkItem(first.workItemId);
    assert.equal(stopped.status, 'cancelled');
    assert.equal(abortedSessions.length, 1);
    assert.equal(completedSessions.length, 1);
    // The sibling is untouched.
    assert.equal(service.getWorkItem(second.workItemId).status, 'running');
  });
});

test('a failed item retries on another provider', async () => {
  await withFixture(async ({ taskId, service, completeTurn }) => {
    const item = service.createWorkItem(taskId, { title: 'A', provider: 'claude' });
    await service.dispatchTask(taskId);
    completeTurn(service.getWorkItem(item.workItemId).assigneeSessionId!, 'quota exhausted');
    await settle();

    assert.equal(service.getWorkItem(item.workItemId).status, 'failed');
    const failure = tasksDb.listEvents(taskId).find((event) => event.type === 'work_item_failed');
    assert.ok(failure, 'a failed worker is recorded for audit and manual recovery');
    assert.equal((JSON.parse(failure.payload) as { error?: string }).error, 'quota exhausted');
    assert.ok(
      !tasksDb.listEvents(taskId).some((event) => event.type === 'scheduler_paused'),
      'a single worker failure stays recoverable instead of pausing the whole scheduler',
    );
    assert.equal((await service.dispatchTask(taskId, { automatic: true })).started.length, 0);

    const retried = await service.retryWorkItem(item.workItemId, { provider: 'codex' });
    assert.equal(retried.provider, 'codex');
    assert.equal(retried.status, 'running');
    assert.equal(retried.runAttempts, 2);
  });
});

test('switching a credential worker to another provider clears its former account and model', async () => {
  const targets: Array<Parameters<NonNullable<NonNullable<Parameters<typeof createWorkItemsService>[0]>['prepareTarget']>>[0]> = [];
  await withFixture(async ({ taskId, service, completeTurn }) => {
    const item = service.createWorkItem(taskId, { title: 'API 员工', provider: 'opencode', model: 'glm-model', canModifyRepo: false });
    tasksDb.recordEvent({ taskId, workItemId: item.workItemId, type: 'worker_switch', payload: { credentialId: 'old-credential', openCodeServerId: 'credential:old-credential' } });
    await service.dispatchTask(taskId);
    targets.length = 0;
    const switched = await service.switchWorkItem(item.workItemId, { provider: 'codex' });
    assert.equal(switched.provider, 'codex');
    assert.equal(switched.credentialId, null);
    assert.equal(switched.openCodeServerId, null);
    assert.equal(switched.model, null);
    assert.ok(targets.every((target) => !target.credentialId && !target.openCodeServerId && !target.model));
    completeTurn(switched.assigneeSessionId!);
    await settle();
  }, { prepareTarget: async (input) => { targets.push(input); return { ...input, credentialId: input.credentialId ?? undefined }; } });
});

test('stopping a worker prevents delivery while the native abort is still being confirmed', async () => {
  let confirmAbort!: (confirmed: boolean) => void;
  await withFixture(async ({ taskId, service, completeTurn }) => {
    const item = service.createWorkItem(taskId, { title: 'A', canModifyRepo: false });
    const dependent = service.createWorkItem(taskId, { title: 'B', canModifyRepo: false, dependencies: [item.workItemId] });
    await service.dispatchTask(taskId);
    const stopped = service.stopWorkItem(item.workItemId);
    completeTurn(service.getWorkItem(item.workItemId).assigneeSessionId!);
    await settle();
    assert.equal(service.getWorkItem(item.workItemId).status, 'running');
    assert.equal(service.getWorkItem(item.workItemId).isRunning, true);
    assert.equal(service.getWorkItem(dependent.workItemId).status, 'pending');
    confirmAbort(true);
    assert.equal((await stopped).status, 'cancelled');
    await settle();
    assert.equal(service.getWorkItem(dependent.workItemId).status, 'pending');
    assert.ok(!tasksDb.listEvents(taskId).some((event) => event.type === 'work_item_delivered'));
  }, { abortSession: async () => new Promise<boolean>((resolve) => { confirmAbort = resolve; }) });
});

test('a failed stop still allows the completed native turn to publish its delivery', async () => {
  let confirmAbort!: (confirmed: boolean) => void;
  await withFixture(async ({ taskId, service, completeTurn }) => {
    const item = service.createWorkItem(taskId, { title: 'A', canModifyRepo: false });
    await service.dispatchTask(taskId);
    const stopped = service.stopWorkItem(item.workItemId);
    const rejected = assert.rejects(stopped, (error: unknown) => error instanceof AppError && error.code === 'WORK_ITEM_STOP_FAILED');
    completeTurn(service.getWorkItem(item.workItemId).assigneeSessionId!);
    await settle();
    confirmAbort(false);
    await rejected;
    await settle();
    assert.equal(service.getWorkItem(item.workItemId).status, 'delivered');
  }, { abortSession: async () => new Promise<boolean>((resolve) => { confirmAbort = resolve; }) });
});

test('individual and whole-task stop cancel a preparing worker before its session can dispatch', async () => {
  for (const wholeTask of [false, true]) {
    let releasePreparation!: () => void;
    let markPreparing!: () => void;
    const preparing = new Promise<void>((resolve) => { markPreparing = resolve; });
    let dispatches = 0;
    await withFixture(async ({ taskId, service }) => {
      const item = service.createWorkItem(taskId, { title: '准备中', canModifyRepo: false });
      const dispatch = service.dispatchTask(taskId);
      await preparing;
      assert.equal(service.getWorkItem(item.workItemId).status, 'pending');
      assert.equal(service.getWorkItem(item.workItemId).isRunning, true);
      if (wholeTask) await createTasksService({ memory: noopOfficeMemoryService, workItems: service }).stopTask(taskId, fakeRuntime);
      else await service.stopWorkItem(item.workItemId);
      assert.equal(service.getWorkItem(item.workItemId).status, 'cancelled');
      assert.equal(service.getWorkItem(item.workItemId).isRunning, false);
      await assert.rejects(() => service.retryWorkItem(item.workItemId), (error: unknown) => error instanceof AppError && error.code === 'WORK_ITEM_STARTING');
      await assert.rejects(() => service.switchWorkItem(item.workItemId, { provider: 'codex' }), (error: unknown) => error instanceof AppError && error.code === 'WORK_ITEM_STARTING');
      releasePreparation();
      assert.equal((await dispatch).started.length, 0);
      assert.equal(dispatches, 0);
      assert.equal(sessionsDb.getSessionById('late-prepared-worker'), null);
      assert.equal(service.getWorkItem(item.workItemId).runAttempts, 0);
      assert.equal(service.getWorkItem(item.workItemId).status, 'cancelled');
    }, {
      createExecutionSession: async (input) => {
        await new Promise<void>((resolve) => { releasePreparation = resolve; markPreparing(); });
        sessionsDb.createAppSession('late-prepared-worker', input.provider, input.projectPath, input.title);
        tasksDb.assignSessionToTask('late-prepared-worker', input.taskId, 'worker');
        return { sessionId: 'late-prepared-worker', provider: input.provider, projectPath: input.projectPath, sessionName: input.title };
      },
      dispatchTurn: async () => { dispatches += 1; return { started: true, error: null }; },
    });
  }
});

test('stop also guards a finalizer already waiting for transcript I/O', async () => {
  let confirmAbort!: (confirmed: boolean) => void;
  let resolveHistory!: (history: never) => void;
  await withFixture(async ({ taskId, service, completeTurn }) => {
    const item = service.createWorkItem(taskId, { title: 'A', canModifyRepo: false });
    await service.dispatchTask(taskId);
    completeTurn(service.getWorkItem(item.workItemId).assigneeSessionId!);
    await settle();
    assert.equal(typeof resolveHistory, 'function');
    const stopped = service.stopWorkItem(item.workItemId);
    resolveHistory({ messages: [{ kind: 'text', role: 'assistant', content: '完成' }] } as never);
    await settle();
    assert.equal(service.getWorkItem(item.workItemId).status, 'running');
    confirmAbort(true);
    await stopped;
    await settle();
    assert.equal(service.getWorkItem(item.workItemId).status, 'cancelled');
    assert.ok(!tasksDb.listEvents(taskId).some((event) => event.type === 'work_item_delivered'));
  }, {
    abortSession: async () => new Promise<boolean>((resolve) => { confirmAbort = resolve; }),
    fetchHistory: async () => new Promise<never>((resolve) => { resolveHistory = resolve; }),
  });
});

test('a late successful turn after a transient failure is published instead of rerun', async () => {
  await withFixture(async ({ taskId, service, completeTurn, deliveryFor }) => {
    const item = service.createWorkItem(taskId, { title: '迟到的完成', canModifyRepo: false });
    await service.dispatchTask(taskId);
    const sessionId = service.getWorkItem(item.workItemId).assigneeSessionId!;
    deliveryFor(sessionId, '摘要：完成\n验证结果：通过');
    completeTurn(sessionId, 'fetch failed');
    await settle();
    assert.equal(service.getWorkItem(item.workItemId).status, 'failed');
    assert.equal(await service.adoptLateSuccess(item.workItemId), true);
    const delivered = service.getWorkItem(item.workItemId);
    assert.equal(delivered.status, 'delivered');
    assert.match(delivered.delivery?.summary ?? '', /通过/);
    assert.ok(tasksDb.listEvents(taskId).some((event) => event.type === 'work_item_delivered' && (JSON.parse(event.payload) as { lateSuccess?: boolean }).lateSuccess === true));
  }, { hasSuccessfulTurn: async () => true });
});

test('restart recovery marks live-looking items interrupted without replaying them', async () => {
  await withFixture(async ({ taskId, service, sessions }) => {
    service.createWorkItem(taskId, { title: 'A' });
    service.createWorkItem(taskId, { title: 'B' });
    await service.dispatchTask(taskId, { maxConcurrency: 3 });
    assert.equal(service.listWorkItems(taskId).filter((item) => item.status === 'running').length, 2);

    // A fresh service over the same database (its in-memory active set is empty).
    const restarted = createWorkItemsService({ memory: noopOfficeMemoryService, runtime: fakeRuntime, isSessionActive: () => false });
    const recovered = await restarted.recoverOnStartup();

    assert.equal(recovered, 2);
    assert.equal(restarted.listWorkItems(taskId).filter((item) => item.status === 'running').length, 0);
    assert.equal(restarted.listWorkItems(taskId).filter((item) => item.status === 'interrupted').length, 2);
    assert.equal(sessions.length, 2);
  });
});

test('startup reconciles confirmed native success without replaying workers or reviving historical interruptions', async () => {
  await withFixture(async ({ taskId, service, sessions }) => {
    const completed = service.createWorkItem(taskId, { title: '已完成但回调丢失' });
    const next = service.createWorkItem(taskId, { title: '依赖成果', dependencies: [completed.workItemId] });
    const uncertain = service.createWorkItem(taskId, { title: '没有成功证据' });
    const historical = service.createWorkItem(taskId, { title: '历史中断' });
    workItemsDb.updateWorkItemStatus(historical.workItemId, 'interrupted');
    await service.dispatchTask(taskId);
    const completedSession = service.getWorkItem(completed.workItemId).assigneeSessionId!;
    const proofReads: string[] = [];
    let dispatches = 0;
    let checkpoints = 0;
    const restarted = createWorkItemsService({
      memory: noopOfficeMemoryService,
      runtime: fakeRuntime,
      isSessionActive: () => false,
      hasSuccessfulTurn: async (sessionId, startedAfter) => { proofReads.push(sessionId); assert.ok(Number.isFinite(startedAfter)); return sessionId === completedSession; },
      fetchHistory: async () => ({ messages: [{ kind: 'text', role: 'assistant', content: '摘要：已完成\n验证结果：通过\n风险与阻塞：无' }] }) as never,
      getSessionTokenUsage: async () => ({ used: 17 }),
      readChangedFiles: async () => 'M feature.ts',
      readDiff: async () => ({ files: [{ path: 'feature.ts', status: 'M' }], diff: 'diff' }),
      checkpointWorkspace: async () => { checkpoints += 1; return 'saved-completion'; },
      dispatchTurn: async () => { dispatches += 1; return { started: true, error: null }; },
    });
    assert.equal(await restarted.recoverOnStartup(), 1);
    assert.equal(restarted.getWorkItem(completed.workItemId).status, 'delivered');
    assert.match(restarted.getWorkItem(completed.workItemId).delivery?.summary ?? '', /已完成/);
    assert.equal(restarted.listWorkItemRuns(completed.workItemId)[0].status, 'completed');
    assert.equal(restarted.listWorkItemRuns(completed.workItemId)[0].tokensUsed, 17);
    assert.equal(restarted.getWorkItem(uncertain.workItemId).status, 'interrupted');
    assert.equal(restarted.getWorkItem(historical.workItemId).status, 'interrupted');
    assert.equal(restarted.getWorkItem(next.workItemId).status, 'pending');
    assert.equal(proofReads.length, 2);
    assert.equal(checkpoints, 1);
    assert.equal(dispatches, 0);
    assert.equal(sessions.length, 2);
    assert.equal(await restarted.recoverOnStartup(), 0);
    assert.equal(tasksDb.listEvents(taskId).filter((event) => event.type === 'work_item_delivered').length, 1);
  });
});

test('startup leaves an unreadable success interrupted and does not overwrite a stop during proof reads', async () => {
  await withFixture(async ({ taskId, service }) => {
    const missing = service.createWorkItem(taskId, { title: '没有最终回复' });
    const cancelled = service.createWorkItem(taskId, { title: '恢复期间停止' });
    const unreadable = service.createWorkItem(taskId, { title: '终态存储不可读' });
    await service.dispatchTask(taskId);
    const cancelledSession = service.getWorkItem(cancelled.workItemId).assigneeSessionId!;
    const unreadableSession = service.getWorkItem(unreadable.workItemId).assigneeSessionId!;
    const restarted = createWorkItemsService({ memory: noopOfficeMemoryService, runtime: fakeRuntime, isSessionActive: () => false,
      hasSuccessfulTurn: async (sessionId) => {
        if (sessionId === unreadableSession) throw new Error('locked native store');
        if (sessionId === cancelledSession) workItemsDb.updateWorkItemStatus(cancelled.workItemId, 'cancelled');
        return true;
      },
      fetchHistory: async () => { throw new Error('unreadable'); },
      dispatchTurn: async () => { throw new Error('must not dispatch'); },
    });
    assert.equal(await restarted.recoverOnStartup(), 2);
    assert.equal(restarted.getWorkItem(missing.workItemId).status, 'interrupted');
    assert.equal(restarted.getWorkItem(cancelled.workItemId).status, 'cancelled');
    assert.equal(restarted.getWorkItem(unreadable.workItemId).status, 'interrupted');
    assert.ok(!tasksDb.listEvents(taskId).some((event) => event.type === 'work_item_delivered'));
  });
});

test('the boss plan creates work items and rewrites dependencies to real ids', async () => {
  await withFixture(async ({ taskId, service, completeTurn, deliveryFor }) => {
    deliveryFor('boss-session', JSON.stringify([
      { key: 'api', title: '实现后端接口', canModifyRepo: true, dependsOn: [] },
      { key: 'ui', title: '实现前端页面', canModifyRepo: true, dependsOn: ['api'] },
    ]));

    service.planTaskWorkItems(taskId);
    completeTurn('boss-session');
    await settle();

    const items = service.listWorkItems(taskId);
    assert.equal(items.length, 2);
    const backend = items.find((item) => item.title === '实现后端接口')!;
    const frontend = items.find((item) => item.title === '实现前端页面')!;
    assert.deepEqual(frontend.dependencies, [backend.workItemId]);
  });
});

test('an unparseable plan creates nothing', async () => {
  await withFixture(async ({ taskId, service, completeTurn, deliveryFor }) => {
    deliveryFor('boss-session', '我觉得这个任务可以分几步做，但没有 JSON。');
    service.planTaskWorkItems(taskId);
    completeTurn('boss-session');
    await settle();
    assert.equal(service.listWorkItems(taskId).length, 0);
  });
});


test('limits remain configured across deliveries and cannot exceed the service limit', async () => {
  await withFixture(async ({ taskId, service, completeTurn }) => {
    for (const title of ['A', 'B', 'C', 'D']) service.createWorkItem(taskId, { title, canModifyRepo: false });
    assert.equal((await service.dispatchTask(taskId, { maxConcurrency: 1 })).started.length, 1);
    completeTurn(service.listWorkItems(taskId).find((item) => item.status === 'running')!.assigneeSessionId!);
    await settle();
    assert.equal(service.listWorkItems(taskId).filter((item) => item.status === 'running').length, 1);
    assert.equal(service.getConcurrency(taskId), 1);
    assert.ok((await service.dispatchTask(taskId, { maxConcurrency: 99 })).running.length <= 3);
  });
});

test('discipline priority decides which ready item starts first without bypassing dependencies', async () => {
  await withFixture(async ({ taskId, service }) => {
    tasksDb.setSelectedRoles(taskId, [{
      roleId: 'role-designer', name: '设计师', responsibility: '设计并验证接口', note: '', kind: 'worker', presetId: 'designer',
      animalId: 'rabbit', provider: 'claude', credentialId: null, model: null, openCodeServerId: null, effort: null, fastMode: false,
      disciplines: ['design', 'implement', 'verify'], createdAt: '', updatedAt: '',
    }]);
    const implement = service.createWorkItem(taskId, { title: '实现接口', roleId: 'role-designer', discipline: 'implement', canModifyRepo: false });
    const design = service.createWorkItem(taskId, { title: '设计方案', roleId: 'role-designer', discipline: 'design', canModifyRepo: false });
    const verify = service.createWorkItem(taskId, { title: '验证方案', roleId: 'role-designer', discipline: 'verify', canModifyRepo: false, dependencies: [design.workItemId] });

    const started = await service.dispatchTask(taskId, { maxConcurrency: 1 });
    assert.deepEqual(started.started, [design.workItemId], 'design outranks implement even though implement was planned first');
    assert.equal(service.getWorkItem(implement.workItemId).status, 'pending');
    assert.equal(service.getWorkItem(verify.workItemId).status, 'pending', 'a dependency keeps higher-priority work waiting');
  });
});

test('global capacity resumes explicitly queued work in a second project', async () => {
  await withFixture(async ({ taskId, service, completeTurn }) => {
    tasksDb.createTask({ taskId: 'task-other', title: '其他项目', projectPath: '/another/project', provider: 'codex' });
    const first = service.createWorkItem(taskId, { title: 'A', canModifyRepo: false });
    const other = service.createWorkItem('task-other', { title: 'B', canModifyRepo: false });
    await service.dispatchTask(taskId);
    assert.equal((await service.dispatchTask('task-other')).started.length, 0);
    completeTurn(service.getWorkItem(first.workItemId).assigneeSessionId!);
    await settle();
    assert.equal(service.getWorkItem(other.workItemId).status, 'running');
  }, { maxConcurrentWorkers: () => 1 });
});

test('stop failure leaves the old writer and prevents worker switching', async () => {
  await withFixture(async ({ taskId, service, sessions }) => {
    const item = service.createWorkItem(taskId, { title: 'A' });
    await service.dispatchTask(taskId);
    await assert.rejects(() => service.switchWorkItem(item.workItemId, { provider: 'codex' }), (error: unknown) => error instanceof AppError && error.code === 'WORK_ITEM_STOP_FAILED');
    assert.equal(service.getWorkItem(item.workItemId).status, 'running');
    assert.equal(sessions.length, 1);
  }, { abortSession: async () => false });
});

test('stale finalization cannot overwrite a newer switched worker attempt', async () => {
  await withFixture(async ({ taskId, service, completeTurn }) => {
    const item = service.createWorkItem(taskId, { title: 'A' });
    await service.dispatchTask(taskId);
    const oldSession = service.getWorkItem(item.workItemId).assigneeSessionId!;
    const switched = await service.switchWorkItem(item.workItemId, { provider: 'codex' });
    completeTurn(oldSession);
    await settle();
    const current = service.getWorkItem(item.workItemId);
    assert.equal(current.status, 'running');
    assert.equal(current.assigneeSessionId, switched.assigneeSessionId);
    assert.equal(current.runAttempts, 2);
  });
});

test('recovered interrupted work remains stopped when a sibling completes', async () => {
  await withFixture(async ({ taskId, service, completeTurn }) => {
    const first = service.createWorkItem(taskId, { title: 'A' });
    const interrupted = service.createWorkItem(taskId, { title: 'B' });
    await service.dispatchTask(taskId);
    workItemsDb.updateWorkItemStatus(interrupted.workItemId, 'interrupted');
    completeTurn(service.getWorkItem(first.workItemId).assigneeSessionId!);
    await settle();
    assert.equal(service.getWorkItem(interrupted.workItemId).status, 'interrupted');
    assert.equal(service.getWorkItem(interrupted.workItemId).runAttempts, 1);
  });
});

test('dependent workspaces are prepared with actual delivered workers', async () => {
  const prepared: string[][] = [];
  await withFixture(async ({ taskId, service, completeTurn }) => {
    const first = service.createWorkItem(taskId, { title: 'A' });
    const next = service.createWorkItem(taskId, { title: 'B', dependencies: [first.workItemId], canModifyRepo: false });
    await service.dispatchTask(taskId);
    completeTurn(service.getWorkItem(first.workItemId).assigneeSessionId!);
    await settle();
    assert.equal(service.getWorkItem(next.workItemId).status, 'running');
    assert.ok(service.getWorkItem(next.workItemId).worktreePath);
    assert.deepEqual(prepared[1], [first.workItemId]);
  }, { prepareWorkspace: async (_project, _workspace, dependencyItems) => { prepared.push(dependencyItems.map((item) => item.work_item_id)); return 'base-1'; } });
});

test('planning supports forward dependencies and rejects cyclic plans atomically', async () => {
  await withFixture(async ({ taskId, service, deliveryFor, completeTurn }) => {
    deliveryFor('boss-session', JSON.stringify([{ key: 'b', title: 'B', dependsOn: ['a'] }, { key: 'a', title: 'A' }]));
    service.planTaskWorkItems(taskId);
    completeTurn('boss-session');
    await settle();
    const [second, first] = service.listWorkItems(taskId);
    assert.deepEqual(second.dependencies, [first.workItemId]);
    deliveryFor('boss-session', JSON.stringify([{ key: 'x', title: 'X', dependsOn: ['y'] }, { key: 'y', title: 'Y', dependsOn: ['x'] }]));
    service.planTaskWorkItems(taskId);
    completeTurn('boss-session');
    await settle();
    assert.equal(service.listWorkItems(taskId).length, 2);
    assert.ok(tasksDb.listEvents(taskId).some((event) => event.type === 'work_plan_failed'));
  });
});

test('running and dependency-linked work items cannot be deleted', async () => {
  await withFixture(async ({ taskId, service }) => {
    const first = service.createWorkItem(taskId, { title: 'A' });
    service.createWorkItem(taskId, { title: 'B', dependencies: [first.workItemId] });
    await assert.rejects(() => service.deleteWorkItem(first.workItemId), (error: unknown) => error instanceof AppError && error.code === 'WORK_ITEM_HAS_DEPENDENTS');
    await service.dispatchTask(taskId);
    await assert.rejects(() => service.deleteWorkItem(first.workItemId), (error: unknown) => error instanceof AppError && error.code === 'WORK_ITEM_STILL_RUNNING');
  });
});

test('integration cannot complete before review, merge and actual validation pass', async () => {
  await withFixture(async ({ taskId, service, completeTurn, deliveryFor }) => {
    const item = service.createWorkItem(taskId, { title: 'A' });
    await service.dispatchTask(taskId);
    completeTurn(service.getWorkItem(item.workItemId).assigneeSessionId!);
    await settle();
    assert.equal(service.getWorkItem(item.workItemId).status, 'delivered');
    assert.equal(tasksDb.getTaskById(taskId)?.status, 'active');
    deliveryFor('boss-session', JSON.stringify({ approvedWorkItems: [item.workItemId], rework: [] }));
    completeTurn('boss-session');
    await settle();
    assert.equal(service.getWorkItem(item.workItemId).status, 'accepted');
    assert.ok(tasksDb.listEvents(taskId).some((event) => event.type === 'integration_verifying'));
    assert.equal(tasksDb.getTaskById(taskId)?.status, 'active');
    deliveryFor('boss-session', JSON.stringify({ status: 'passed', tests: [{ command: 'npm test', result: 'passed' }] }));
    completeTurn('boss-session');
    await settle();
    assert.equal(tasksDb.getTaskById(taskId)?.status, 'completed');
    assert.ok(!tasksDb.listEvents(taskId).some((event) => event.type === 'scheduler_paused'), 'a normal delivery completes without pausing for manual acceptance');
  });
});

test('integration verification parses markdown and prose-wrapped validation reports', async () => {
  await withFixture(async ({ taskId, service, completeTurn, deliveryFor }) => {
    const item = service.createWorkItem(taskId, { title: 'A' });
    await service.dispatchTask(taskId);
    completeTurn(service.getWorkItem(item.workItemId).assigneeSessionId!);
    await settle();
    deliveryFor('boss-session', '审查通过，准予验收：\n```json\n' + JSON.stringify({ approvedWorkItems: [item.workItemId], rework: [] }) + '\n```');
    completeTurn('boss-session');
    await settle();
    assert.equal(service.getWorkItem(item.workItemId).status, 'accepted');
    assert.ok(tasksDb.listEvents(taskId).some((event) => event.type === 'integration_verifying'));
    deliveryFor('boss-session', '正在运行前端单元测试...\n```json\n' + JSON.stringify({ status: 'passed', tests: [{ command: 'npm test', result: 'passed' }] }) + '\n```\n测试全部通过。');
    completeTurn('boss-session');
    await settle();
    assert.equal(tasksDb.getTaskById(taskId)?.status, 'completed');
  });
});


test('integration merges and validates in a private worktree before promoting to main', async () => {
  const merges: Array<{ target: string; source: string; removeAfterMerge?: boolean }> = [];
  let worktreeCount = 0;
  await withFixture(async ({ taskId, projectPath, service, completeTurn, deliveryFor }) => {
    const item = service.createWorkItem(taskId, { title: '隔离整合' });
    await service.dispatchTask(taskId);
    completeTurn(service.getWorkItem(item.workItemId).assigneeSessionId!);
    await settle();
    // Delivery starts the owner review automatically.
    deliveryFor('boss-session', JSON.stringify({ approvedWorkItems: [item.workItemId], rework: [], summary: '通过' }));
    completeTurn('boss-session');
    for (let index = 0; index < 200 && !merges.length; index += 1) await new Promise((resolve) => setTimeout(resolve, 10));

    const workspace = tasksDb.listEvents(taskId).find((event) => event.type === 'integration_workspace_prepared');
    assert.ok(workspace, 'a task-private integration worktree is prepared');
    const integrationPath = (JSON.parse(workspace.payload) as { worktreePath: string }).worktreePath;
    assert.notEqual(integrationPath, projectPath);
    assert.ok(merges.some((call) => call.target === integrationPath && call.source === service.getWorkItem(item.workItemId).worktreePath), `worker delivery merges into the private checkout first: ${JSON.stringify({ merges, integrationPath, source: service.getWorkItem(item.workItemId).worktreePath })}`);
    assert.ok(!merges.some((call) => call.target === projectPath), 'main is untouched before validation');

    deliveryFor('boss-session', JSON.stringify({ status: 'passed', tests: [{ command: 'npm test', result: 'passed' }] }));
    completeTurn('boss-session');
    for (let index = 0; index < 200 && !merges.some((call) => call.target === projectPath); index += 1) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(tasksDb.getTaskById(taskId)?.status, 'completed');
    assert.ok(merges.some((call) => call.target === projectPath && call.removeAfterMerge === true), 'the validated branch is promoted to main last');
    assert.ok(tasksDb.listEvents(taskId).some((event) => event.type === 'integration_promoted'));
  }, {
    worktrees: {
      create: async ({ projectPath, branch }) => ({ worktreePath: `${projectPath}-wt-${++worktreeCount}`, branch, createdBranch: true }),
      remove: async () => ({ removedPath: '', branch: null, branchDeleted: false, archivedProjectId: null, archivalError: null }),
      merge: async (input) => {
        merges.push({ target: input.targetWorktreePath ?? input.projectPath, source: input.worktreePath, removeAfterMerge: input.removeAfterMerge });
        return { mergedBranch: input.worktreePath, targetBranch: 'main', squash: false, removedWorktree: null, cleanupError: null };
      },
    },
  });
});

test('integration coordination keeps writable work in a private worktree instead of the main project', async () => {
  const integrationWorktrees: string[] = [];
  const prompts: string[] = [];
  const dispatchedTurns: Array<{ sessionId: string; content: string; options?: any }> = [];
  const pendingTurns = new Map<string, (result: { started: boolean; error: string | null }) => void>();
  let worktreeCount = 0;
  const finishTurn = (sessionId: string) => {
    const resolve = pendingTurns.get(sessionId);
    pendingTurns.delete(sessionId);
    resolve?.({ started: true, error: null });
  };

  await withFixture(async ({ taskId, projectPath, service }) => {
    const item = service.createWorkItem(taskId, { title: '整合隔离', canModifyRepo: true });
    await service.dispatchTask(taskId);
    // Pause before delivery so the automatic integration path cannot take the
    // lock; this test exercises the owner coordination path in isolation.
    tasksDb.recordEvent({ taskId, executionId: 'boss-session', type: 'scheduler_paused', payload: {} });
    finishTurn(service.getWorkItem(item.workItemId).assigneeSessionId!);
    await settle();

    const delivered = service.getWorkItem(item.workItemId);
    assert.equal(delivered.status, 'delivered');
    assert.ok(delivered.worktreePath);
    workItemsDb.updateWorkItemDelivery({ workItemId: item.workItemId, status: 'accepted' });
    tasksDb.recordEvent({ taskId, executionId: 'boss-session', type: 'integration_failed', payload: { error: 'merge conflict', phase: 'merge' } });

    const result = await service.coordinateIntegrationFailure(taskId);
    assert.equal(result.started, true);
    assert.equal(integrationWorktrees.length, 1, 'a writable accepted delivery must get its own integration checkout');
    const prompt = prompts[0] ?? '';
    const workingLine = prompt.split('\n').find((line) => line.startsWith('独立整合工作区：'));
    assert.equal(workingLine, `独立整合工作区：${integrationWorktrees[0]}`, 'coordination prompt should name the private integration worktree');
    assert.notEqual(workingLine, `独立整合工作区：${projectPath}`, 'coordination prompt must not name the user main workspace');

    // Verification evidence on dispatched session and runtime execution cwd:
    // coordinateIntegrationFailure dispatches to bossSessionId with options.cwd and
    // options.projectPath set to the private integration worktree, ensuring execution cwd
    // is properly isolated to the integration worktree rather than the user's main workspace.
    const coordinationTurn = dispatchedTurns.find((turn) => turn.sessionId === 'boss-session');
    assert.ok(coordinationTurn, 'coordination turn must be dispatched');
    assert.equal(coordinationTurn.sessionId, 'boss-session', 'dispatches directly to the primary boss session');

    const sessionInDb = sessionsDb.getSessionById(coordinationTurn.sessionId);
    assert.equal(sessionInDb?.project_path, projectPath, 'boss session in database is bound to the main project checkout');

    const passedCwd = coordinationTurn.options?.cwd;
    assert.equal(passedCwd, integrationWorktrees[0], 'coordination dispatchTurn passes private worktree cwd');

    const effectiveRuntimeCwd = passedCwd ?? sessionInDb?.project_path;
    assert.equal(effectiveRuntimeCwd, integrationWorktrees[0], 'effective runtime cwd resolves to the private integration worktree');
  }, {
    readChangedFiles: async () => '',
    dispatchTurn: (input) => {
      dispatchedTurns.push({ sessionId: input.sessionId, content: input.content, options: input.options });
      if (input.sessionId === 'boss-session') {
        prompts.push(input.content);
        return new Promise<never>(() => {});
      }
      return new Promise((resolve) => pendingTurns.set(input.sessionId, resolve));
    },
    worktrees: {
      create: async ({ projectPath: repoPath, branch }) => {
        const worktreePath = `${repoPath}-wt-${++worktreeCount}`;
        if (branch.includes('/integration-')) integrationWorktrees.push(worktreePath);
        return { worktreePath, branch, createdBranch: true };
      },
      remove: async () => ({ removedPath: '', branch: null, branchDeleted: false, archivedProjectId: null, archivalError: null }),
      merge: async () => ({ mergedBranch: 'agent', targetBranch: 'main', squash: true, removedWorktree: null, cleanupError: null }),
    },
  });
});

test('failed integration verification retains task and deliveries for repair', async () => {
  await withFixture(async ({ taskId, service, completeTurn, deliveryFor }) => {
    const item = service.createWorkItem(taskId, { title: 'A' });
    await service.dispatchTask(taskId);
    completeTurn(service.getWorkItem(item.workItemId).assigneeSessionId!);
    await settle();
    deliveryFor('boss-session', JSON.stringify({ approvedWorkItems: [item.workItemId], rework: [] }));
    completeTurn('boss-session');
    await settle();
    deliveryFor('boss-session', JSON.stringify({ status: 'failed', tests: [{ command: 'npm test', result: 'failed' }] }));
    completeTurn('boss-session');
    await settle();
    assert.equal(tasksDb.getTaskById(taskId)?.status, 'active');
    assert.ok(tasksDb.listEvents(taskId).some((event) => event.type === 'integration_failed'));
    assert.equal(service.isTaskBusy(taskId), false, 'a failed verification releases the integration lock');
    assert.equal(service.isMainBusy(taskId), false);
    assert.equal(service.getWorkItem(item.workItemId).status, 'accepted');
  });
});

test('read-only deliveries complete after real boss review without forcing unrelated build commands', async () => {
  await withFixture(async ({ taskId, service, completeTurn, deliveryFor }) => {
    const item = service.createWorkItem(taskId, { title: '登录检查清单', canModifyRepo: false });
    await service.dispatchTask(taskId);
    completeTurn(service.getWorkItem(item.workItemId).assigneeSessionId!);
    await settle();
    deliveryFor('boss-session', JSON.stringify({ approvedWorkItems: [item.workItemId], rework: [], summary: '检查清单覆盖了登录、错误提示和超时验收要求。' }));
    completeTurn('boss-session');
    await settle();
    assert.equal(tasksDb.getTaskById(taskId)?.status, 'completed');
    assert.equal(service.getWorkItem(item.workItemId).status, 'accepted');
    const events = tasksDb.listEvents(taskId);
    assert.ok(!events.some((event) => ['integration_merging', 'integration_verifying'].includes(event.type)));
    const result = JSON.parse(events.find((event) => event.type === 'integration_completed')!.payload);
    assert.equal(result.verificationMode, 'delivery_review');
    assert.equal(result.commandsRun, false);
    assert.deepEqual(result.tests, []);
    assert.equal(result.summary, '检查清单覆盖了登录、错误提示和超时验收要求。');
  });
});


test('stopping integration prevents stale review from starting any merge or validation', async () => {
  await withFixture(async ({ taskId, service, completeTurn, deliveryFor }) => {
    const item = service.createWorkItem(taskId, { title: 'A' });
    await service.dispatchTask(taskId);
    completeTurn(service.getWorkItem(item.workItemId).assigneeSessionId!);
    await settle();
    deliveryFor('boss-session', JSON.stringify({ approvedWorkItems: [item.workItemId], rework: [] }));
    tasksDb.recordEvent({ taskId, type: 'scheduler_paused' });
    completeTurn('boss-session');
    await settle();
    assert.equal(service.getWorkItem(item.workItemId).status, 'delivered');
    assert.ok(!tasksDb.listEvents(taskId).some((event) => event.type === 'work_item_merged' || event.type === 'integration_verifying'));
    assert.ok(tasksDb.listEvents(taskId).some((event) => event.type === 'integration_cancelled'));
  });
});

test('boss-requested rework is recorded and left retryable instead of pausing automation', async () => {
  await withFixture(async ({ taskId, service, completeTurn, deliveryFor }) => {
    const item = service.createWorkItem(taskId, { title: 'A' });
    await service.dispatchTask(taskId);
    completeTurn(service.getWorkItem(item.workItemId).assigneeSessionId!);
    await settle();
    deliveryFor('boss-session', JSON.stringify({
      approvedWorkItems: [],
      rework: [{ workItemId: item.workItemId, feedback: '补充错误处理与回滚路径' }],
      summary: '交付缺少异常路径',
    }));
    completeTurn('boss-session');
    await settle();

    const events = tasksDb.listEvents(taskId);
    assert.ok(events.some((event) => event.type === 'integration_rework_required'), 'the rework decision is persisted');
    const requested = events.find((event) => event.type === 'work_item_changes_requested');
    assert.ok(requested, 'the worker receives an auditable rework request');
    assert.equal((JSON.parse(requested.payload) as { feedback?: string }).feedback, '补充错误处理与回滚路径');
    assert.ok(!events.some((event) => event.type === 'scheduler_paused'), 'an ordinary rework is not a human decision');
    assert.ok(!events.some((event) => ['integration_merging', 'integration_verifying', 'integration_completed'].includes(event.type)), 'rework never merges or verifies automatically');
    assert.equal(service.getWorkItem(item.workItemId).status, 'failed');
    assert.equal(tasksDb.getTaskById(taskId)?.status, 'active');

    // Recovery reruns the failed item with the review feedback.
    const retried = await service.retryWorkItem(item.workItemId, { feedback: '补充错误处理与回滚路径' });
    assert.equal(retried.status, 'running');
    assert.equal(retried.runAttempts, 2);
  });
});

test('accepted employee rework reopens a completed task only with explicit feedback', async () => {
  await withFixture(async ({ taskId, service, completeTurn }) => {
    const item = service.createWorkItem(taskId, { title: 'A' });
    await service.dispatchTask(taskId);
    completeTurn(service.getWorkItem(item.workItemId).assigneeSessionId!);
    await settle();
    service.acceptWorkItem(item.workItemId);
    tasksDb.setTaskStatus(taskId, 'completed');
    await assert.rejects(() => service.retryWorkItem(item.workItemId));
    const reworked = await service.retryWorkItem(item.workItemId, { feedback: '修复遗漏的错误处理' });
    assert.equal(reworked.status, 'running');
    assert.equal(tasksDb.getTaskById(taskId)?.status, 'active');
    assert.equal(reworked.runAttempts, 2);
  });
});


test('real Git workspaces seed binary diffs larger than 10 MB, preserve dirty main changes and include dependency delivery commits', async () => {
  await withFixture(async ({ taskId, projectPath }) => {
    const exec = promisify(execFile);
    const runGit = async (...args: string[]) => (await exec('git', ['-C', projectPath, ...args])).stdout;
    await mkdir(projectPath, { recursive: true });
    await runGit('init', '-b', 'main');
    await writeFile(path.join(projectPath, 'initial.txt'), 'initial\n');
    await writeFile(path.join(projectPath, 'large-binary.bin'), randomBytes(5 * 1024 * 1024));
    await writeFile(path.join(projectPath, '.git-agentremote-seed.patch'), 'user-owned file\n');
    await runGit('add', '-A');
    await runGit('-c', 'user.name=Fixture', '-c', 'user.email=fixture@localhost', 'commit', '-m', 'Initial');
    const binaryChange = randomBytes(5 * 1024 * 1024);
    await writeFile(path.join(projectPath, 'large-binary.bin'), binaryChange);
    await writeFile(path.join(projectPath, '.git-agentremote-seed.patch'), 'pre-existing user patch\n');
    await writeFile(path.join(projectPath, 'user-work.txt'), 'pre-existing user change\n');
    const patchFile = path.join(path.dirname(projectPath), 'fixture.patch');
    await runGit('diff', 'HEAD', '--binary', `--output=${patchFile}`);
    assert.ok((await stat(patchFile)).size > 10 * 1024 * 1024, 'fixture exceeds the previous stdout buffer');
    await rm(patchFile);
    const mainHead = (await runGit('rev-parse', 'HEAD')).trim();
    const mainStatus = await runGit('status', '--porcelain');
    const seedDirectories = (await readdir(tmpdir())).filter((name) => name.startsWith('agentremote-seed-')).sort();
    const turns = new Map<string, (value: { started: boolean; error: string | null }) => void>();
    let sequence = 0;
    const real = createWorkItemsService({ memory: noopOfficeMemoryService,
      runtime: fakeRuntime,
      prepareTarget: async (input) => ({ ...input, credentialId: input.credentialId ?? undefined }),
      worktrees: worktreeServices,
      createExecutionSession: async (input) => {
        const sessionId = `real-worker-${++sequence}`;
        sessionsDb.createAppSession(sessionId, input.provider, input.projectPath, input.title);
        tasksDb.assignSessionToTask(sessionId, taskId, 'worker');
        return { sessionId, provider: input.provider, projectPath: input.projectPath, sessionName: input.title };
      },
      fetchHistory: async () => ({ messages: [{ kind: 'text', role: 'assistant', content: '摘要：完成\n验证结果：读取文件通过\n风险与阻塞：无' }] }) as never,
      getSessionTokenUsage: async () => ({ used: 0, unsupported: true }),
      dispatchTurn: (input) => new Promise((resolve) => turns.set(input.sessionId, resolve)),
      isSessionActive: (sessionId) => turns.has(sessionId),
    });
    const writer = real.createWorkItem(taskId, { title: '实现', canModifyRepo: true });
    const reader = real.createWorkItem(taskId, { title: '检查成果', canModifyRepo: false, dependencies: [writer.workItemId] });
    await real.dispatchTask(taskId);
    const first = real.getWorkItem(writer.workItemId);
    assert.equal(first.status, 'running', first.delivery?.blockers ?? undefined);
    assert.ok(first.worktreePath);
    assert.deepEqual(await readFile(path.join(first.worktreePath!, 'large-binary.bin')), binaryChange);
    assert.equal(await readFile(path.join(first.worktreePath!, '.git-agentremote-seed.patch'), 'utf8'), 'pre-existing user patch\n');
    assert.equal(await readFile(path.join(first.worktreePath!, 'user-work.txt'), 'utf8'), 'pre-existing user change\n');
    const baseCommit = JSON.parse(tasksDb.listEvents(taskId).find((event) => event.type === 'work_item_workspace_seeded' && event.work_item_id === writer.workItemId)!.payload).baseCommit;
    assert.equal((await exec('git', ['-C', first.worktreePath!, 'rev-parse', 'HEAD'])).stdout.trim(), baseCommit);
    assert.equal((await exec('git', ['-C', first.worktreePath!, 'status', '--porcelain'])).stdout, '');
    await writeFile(path.join(first.worktreePath!, 'feature.txt'), 'worker artifact\n');
    // A later snapshot of an untracked source file must not conflict with the
    // dependency's older snapshot when the worker never changed that file.
    await writeFile(path.join(projectPath, 'user-work.txt'), 'newer user change\n');
    turns.get(first.assigneeSessionId!)!({ started: true, error: null });
    turns.delete(first.assigneeSessionId!);
    for (let index = 0; index < 500 && real.getWorkItem(reader.workItemId).status !== 'running'; index += 1) await new Promise((resolve) => setTimeout(resolve, 20));
    const delivered = real.getWorkItem(writer.workItemId);
    assert.equal(delivered.status, 'delivered');
    const tester = real.getWorkItem(reader.workItemId);
    assert.equal(tester.status, 'running');
    assert.ok(tester.worktreePath);
    assert.deepEqual(await readFile(path.join(tester.worktreePath!, 'large-binary.bin')), binaryChange);
    assert.equal(await readFile(path.join(tester.worktreePath!, 'feature.txt'), 'utf8'), 'worker artifact\n');
    assert.equal(await readFile(path.join(tester.worktreePath!, 'user-work.txt'), 'utf8'), 'newer user change\n');
    assert.equal((await exec('git', ['-C', tester.worktreePath!, 'merge-base', '--is-ancestor', delivered.branch!, 'HEAD'])).stdout, '', 'dependency ancestry is retained');
    const changes = await real.getChanges(writer.workItemId);
    assert.deepEqual(changes.files, [{ status: 'A', path: 'feature.txt' }]);
    assert.ok(changes.diff.includes('worker artifact'));
    assert.equal(await readFile(path.join(projectPath, 'user-work.txt'), 'utf8'), 'newer user change\n');
    assert.equal(await runGit('status', '--porcelain'), mainStatus);
    assert.equal((await runGit('rev-parse', 'HEAD')).trim(), mainHead);
    assert.deepEqual((await readdir(tmpdir())).filter((name) => name.startsWith('agentremote-seed-')).sort(), seedDirectories);
    real.acceptWorkItem(writer.workItemId);
    await assert.rejects(() => real.mergeWorkItem(writer.workItemId), (error: unknown) => error instanceof AppError && error.code === 'WORK_ITEM_MERGE_FAILED');
    assert.equal(await runGit('status', '--porcelain'), mainStatus);

    turns.get(tester.assigneeSessionId!)!({ started: true, error: null });
    turns.delete(tester.assigneeSessionId!);
    for (let index = 0; index < 500 && real.getWorkItem(reader.workItemId).status !== 'delivered'; index += 1) await new Promise((resolve) => setTimeout(resolve, 20));
    const conflictWriter = real.createWorkItem(taskId, { title: '真正冲突的修改' });
    const conflictReader = real.createWorkItem(taskId, { title: '检查冲突', canModifyRepo: false, dependencies: [conflictWriter.workItemId] });
    await real.dispatchTask(taskId);
    const conflictRun = real.getWorkItem(conflictWriter.workItemId);
    await writeFile(path.join(conflictRun.worktreePath!, 'user-work.txt'), 'worker conflicting edit\n');
    await writeFile(path.join(projectPath, 'user-work.txt'), 'main conflicting edit\n');
    turns.get(conflictRun.assigneeSessionId!)!({ started: true, error: null });
    turns.delete(conflictRun.assigneeSessionId!);
    for (let index = 0; index < 500 && real.getWorkItem(conflictReader.workItemId).status !== 'failed'; index += 1) await new Promise((resolve) => setTimeout(resolve, 20));
    const blocked = real.getWorkItem(conflictReader.workItemId);
    assert.equal(blocked.status, 'failed');
    assert.match(blocked.delivery?.blockers ?? '', /冲突文件：user-work.txt/);
    assert.equal((await exec('git', ['-C', blocked.worktreePath!, 'status', '--porcelain'])).stdout, '', 'a delivery conflict leaves the index clean for recovery');
    assert.equal(await readFile(path.join(blocked.worktreePath!, 'user-work.txt'), 'utf8'), 'main conflicting edit\n');
    assert.equal(await readFile(path.join(projectPath, 'user-work.txt'), 'utf8'), 'main conflicting edit\n');
  });
});

test('real Git seed failures clean up temporary patches and leave the workspace available for retry', async () => {
  await withFixture(async ({ taskId, projectPath }) => {
    // Assert against stable English Git messages regardless of the host locale.
    const previousLocale = process.env.LC_ALL;
    process.env.LC_ALL = 'C';
    try {
    const exec = promisify(execFile);
    const runGit = async (...args: string[]) => (await exec('git', ['-C', projectPath, ...args])).stdout;
    await mkdir(projectPath, { recursive: true });
    await runGit('init', '-b', 'main');
    await writeFile(path.join(projectPath, 'initial.txt'), 'initial\n');
    await runGit('add', '-A');
    await runGit('-c', 'user.name=Fixture', '-c', 'user.email=fixture@localhost', 'commit', '-m', 'Initial');
    await writeFile(path.join(projectPath, 'initial.txt'), 'user change\n');
    const mainHead = (await runGit('rev-parse', 'HEAD')).trim();
    const mainStatus = await runGit('status', '--porcelain');
    const seedDirectories = (await readdir(tmpdir())).filter((name) => name.startsWith('agentremote-seed-')).sort();
    let workspaceCreations = 0;
    let sessionCreations = 0;
    const real = createWorkItemsService({ memory: noopOfficeMemoryService,
      runtime: fakeRuntime,
      prepareTarget: async (input) => ({ ...input, credentialId: input.credentialId ?? undefined }),
      worktrees: {
        ...worktreeServices,
        create: async (input) => {
          const workspace = await worktreeServices.create(input);
          workspaceCreations += 1;
          await writeFile(path.join(workspace.worktreePath, 'initial.txt'), 'conflicting workspace change\n');
          return workspace;
        },
      },
      createExecutionSession: async (input) => {
        sessionCreations += 1;
        return { sessionId: 'retry-worker', provider: input.provider, projectPath: input.projectPath, sessionName: input.title };
      },
      dispatchTurn: () => new Promise(() => {}),
      isSessionActive: () => false,
    });
    const item = real.createWorkItem(taskId, { title: '初始化失败后重试', canModifyRepo: true });
    await runGit('config', 'diff.external', 'agentremote-no-such-diff-command');
    await real.dispatchTask(taskId);
    const generationFailed = real.getWorkItem(item.workItemId);
    assert.equal(generationFailed.status, 'failed');
    assert.match(generationFailed.delivery?.blockers ?? '', /external diff died|cannot run/);
    assert.equal(sessionCreations, 0);
    assert.ok(!tasksDb.listEvents(taskId).some((event) => event.type === 'work_item_workspace_seeded'));
    assert.deepEqual((await readdir(tmpdir())).filter((name) => name.startsWith('agentremote-seed-')).sort(), seedDirectories);

    await runGit('config', '--unset', 'diff.external');
    const failed = await real.retryWorkItem(item.workItemId);
    assert.equal(failed.status, 'failed');
    assert.match(failed.delivery?.blockers ?? '', /patch does not apply/);
    assert.ok(failed.worktreePath);
    assert.equal(sessionCreations, 0);
    assert.equal(await readFile(path.join(failed.worktreePath!, 'initial.txt'), 'utf8'), 'conflicting workspace change\n');
    assert.ok(!tasksDb.listEvents(taskId).some((event) => event.type === 'work_item_workspace_seeded'));
    assert.deepEqual((await readdir(tmpdir())).filter((name) => name.startsWith('agentremote-seed-')).sort(), seedDirectories);

    await exec('git', ['-C', failed.worktreePath!, 'restore', 'initial.txt']);
    const retried = await real.retryWorkItem(item.workItemId);
    assert.equal(retried.status, 'running', retried.delivery?.blockers ?? undefined);
    assert.equal(retried.worktreePath, failed.worktreePath);
    assert.equal(workspaceCreations, 1);
    assert.equal(sessionCreations, 1);
    assert.equal(await readFile(path.join(retried.worktreePath!, 'initial.txt'), 'utf8'), 'user change\n');
    assert.equal(tasksDb.listEvents(taskId).filter((event) => event.type === 'work_item_workspace_seeded').length, 1);
    assert.equal(await readFile(path.join(projectPath, 'initial.txt'), 'utf8'), 'user change\n');
    assert.equal(await runGit('status', '--porcelain'), mainStatus);
    assert.equal((await runGit('rev-parse', 'HEAD')).trim(), mainHead);
    assert.deepEqual((await readdir(tmpdir())).filter((name) => name.startsWith('agentremote-seed-')).sort(), seedDirectories);
    } finally {
      if (previousLocale === undefined) {
        delete process.env.LC_ALL;
      } else {
        process.env.LC_ALL = previousLocale;
      }
    }
  });
});

/** QA fixture role: enough fields for the scheduler snapshot and dispatch path. */
function schedulerRole(roleId: string, workCoreCount: number, maxConcurrency: number) {
  return {
    roleId,
    projectId: null,
    presetId: roleId,
    name: roleId,
    responsibility: '并发回归',
    note: '',
    kind: 'worker',
    provider: 'claude',
    credentialId: null,
    model: null,
    openCodeServerId: null,
    effort: null,
    fastMode: false,
    agents: [],
    animalId: 'cat',
    accessory: 'auto',
    level: 1,
    workCoreCount,
    maxConcurrency,
    createdAt: '',
    updatedAt: '',
  };
}

test('QA: a role starts up to its maximum concurrency, not just one agent at a time', async () => {
  await withFixture(async ({ taskId, service, sessions }) => {
    tasksDb.setSelectedRoles(taskId, [schedulerRole('role-parallel', 2, 3)]);
    const items = Array.from({ length: 5 }, (_, index) => service.createWorkItem(taskId, { title: `并行-${index + 1}`, roleId: 'role-parallel', canModifyRepo: false }));

    const dispatch = await service.dispatchTask(taskId, { maxConcurrency: 8 });
    assert.equal(dispatch.started.length, 3, 'the role maximum caps a single role at three workers');
    assert.equal(sessions.length, 3);
    assert.deepEqual(items.slice(0, 3).map((item) => service.getWorkItem(item.workItemId).status), ['running', 'running', 'running']);
    assert.equal(service.getWorkItem(items[3].workItemId).status, 'pending');
  }, { maxConcurrentWorkers: () => 8 });
});

test('QA: independent roles run at the same time while the global cap still applies', async () => {
  await withFixture(async ({ taskId, service, sessions }) => {
    tasksDb.setSelectedRoles(taskId, [schedulerRole('role-a', 1, 4), schedulerRole('role-b', 1, 4)]);
    for (let index = 0; index < 3; index += 1) service.createWorkItem(taskId, { title: `A-${index}`, roleId: 'role-a', canModifyRepo: false });
    for (let index = 0; index < 3; index += 1) service.createWorkItem(taskId, { title: `B-${index}`, roleId: 'role-b', canModifyRepo: false });

    const dispatch = await service.dispatchTask(taskId, { maxConcurrency: 8 });
    assert.equal(dispatch.started.length, 3, 'the server default global cap remains three workers');
    assert.equal(sessions.length, 3);
    const running = service.listWorkItems(taskId).filter((item) => item.status === 'running');
    assert.deepEqual([...new Set(running.map((item) => item.roleId))].sort(), ['role-a', 'role-b'], 'both roles must start together');
  });
});
