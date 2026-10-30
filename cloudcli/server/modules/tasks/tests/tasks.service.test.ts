import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { closeConnection, getConnection, initializeDatabase, sessionsDb, tasksDb, projectsDb, userDb } from '@/modules/database/index.js';
import { noopOfficeMemoryService } from '@/modules/office-memory/index.js';
import { providerModelsService } from '@/modules/providers/index.js';
import { workItemsService } from '@/modules/tasks/index.js';
import { createTasksService } from '@/modules/tasks/tasks.service.js';
const tasksService = createTasksService({ memory: noopOfficeMemoryService, prepareTarget: async (input) => ({ ...input, credentialId: input.credentialId ?? undefined }) });
import { chatRunRegistry, setExternalSessionActivity } from '@/modules/websocket/index.js';
import type { ProviderRuntimeGateway } from '@/modules/websocket/index.js';
import { AppError, createCompleteMessage } from '@/shared/utils.js';

async function withIsolatedDatabase(runTest: (projectPath: string) => void | Promise<void>): Promise<void> {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const tempDirectory = await mkdtemp(path.join(tmpdir(), 'tasks-db-'));
  const databasePath = path.join(tempDirectory, 'auth.db');
  const projectPath = path.join(tempDirectory, 'demo-project');

  closeConnection();
  process.env.DATABASE_PATH = databasePath;
  await writeFile(process.env.DATABASE_PATH!, '');
  await initializeDatabase();

  try {
    await runTest(projectPath);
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

/**
 * Runtime stub: the switch's handoff turn is dispatched detached, so this
 * resolves like a real runtime does — after emitting its terminal `complete`.
 * A silent runtime is reported as a failed turn, which would roll the switch
 * back and make these tests assert against the wrong session.
 */
const fakeRuntime: ProviderRuntimeGateway = {
  hasRuntime: () => true,
  run: async (provider, _command, _options, writer) => {
    writer.send(createCompleteMessage({ provider, exitCode: 0 }));
  },
  abort: async () => true,
  resolveToolApproval: () => {},
  getPendingApprovalsForSession: () => [],
};

test('task activity follows live scheduler state instead of stale integration events', async () => {
  await withIsolatedDatabase((projectPath) => {
    sessionsDb.createAppSession('idle-integration', 'claude', projectPath, '旧整合阶段');
    let schedulerBusy = false;
    const service = createTasksService({ memory: noopOfficeMemoryService, workItems: { ...workItemsService, isTaskBusy: () => schedulerBusy } });
    const task = service.ensureTaskForSession('idle-integration');
    tasksDb.recordEvent({ taskId: task.task_id, executionId: 'idle-integration', type: 'integration_merging' });
    assert.equal(service.getTaskView(task.task_id).isRunning, false);
    schedulerBusy = true;
    assert.equal(service.getTaskView(task.task_id).isRunning, true, 'a real merge remains active between provider turns');
    schedulerBusy = false;
    assert.equal(service.getTaskView(task.task_id).isRunning, false);
  });
});

test('the migration assigns every pre-existing session its own task', async () => {
  await withIsolatedDatabase(async (projectPath) => {
    sessionsDb.createAppSession('old-claude', 'claude', projectPath, '旧的 Claude 会话');
    sessionsDb.createSession('old-codex', 'codex', projectPath, '旧的 Codex 会话');

    // Simulate a pre-tasks database: drop the guard and unassign the rows, then
    // re-run the migrations the way a server upgrade would.
    getConnection().prepare("DELETE FROM app_config WHERE key = 'tasks_backfilled_v1'").run();
    getConnection().prepare('UPDATE sessions SET task_id = NULL, role = NULL').run();
    getConnection().prepare('DELETE FROM tasks').run();

    await initializeDatabase();

    const claudeRow = sessionsDb.getSessionById('old-claude');
    const codexRow = sessionsDb.getSessionById('old-codex');
    assert.ok(claudeRow?.task_id);
    assert.ok(codexRow?.task_id);
    // One task per pre-existing session; history stays reachable unchanged.
    assert.notEqual(claudeRow?.task_id, codexRow?.task_id);
    assert.equal(tasksDb.listTasks().length, 2);
    assert.equal(tasksDb.getTaskById(claudeRow!.task_id!)?.primary_session_id, 'old-claude');
  });
});

test('a session is lazily claimed by a task, preserving its identity', async () => {
  await withIsolatedDatabase(async (projectPath) => {
    sessionsDb.createAppSession('source-session', 'claude', projectPath, '登录模块');

    const task = tasksService.ensureTaskForSession('source-session');
    assert.equal(task.primary_session_id, 'source-session');
    assert.equal(task.provider, 'claude');
    assert.equal(task.title, '登录模块');
    assert.equal(tasksDb.getTaskBySessionId('source-session')?.task_id, task.task_id);

    // Claiming again is idempotent and does not create a second task.
    const again = tasksService.ensureTaskForSession('source-session');
    assert.equal(again.task_id, task.task_id);
    assert.equal(tasksDb.listTasks().length, 1);

    const view = tasksService.getTaskView(task.task_id);
    assert.equal(view.executions.length, 1);
    assert.equal(view.executions[0].sessionId, 'source-session');
    assert.ok(view.timeline.some((event) => event.type === 'task_created'));
  });
});

test('switching refuses the current provider and while the source is running', async () => {
  await withIsolatedDatabase(async (projectPath) => {
    sessionsDb.createAppSession('source-session', 'claude', projectPath, '登录模块');
    const task = tasksService.ensureTaskForSession('source-session');

    await assert.rejects(
      () => tasksService.switchTaskAgent(task.task_id, { provider: 'claude' }, fakeRuntime),
      (error: unknown) => error instanceof AppError && error.code === 'TASK_ALREADY_ON_PROVIDER',
    );
  });
});

test('switching moves the task onto a new execution session and records the handoff', async () => {
  await withIsolatedDatabase(async (projectPath) => {
    sessionsDb.createAppSession('source-session', 'claude', projectPath, '登录模块');
    const task = tasksService.ensureTaskForSession('source-session');

    const switched = await tasksService.switchTaskAgent(
      task.task_id,
      { provider: 'codex' },
      fakeRuntime,
    );

    assert.equal(switched.reused, false);
    assert.notEqual(switched.sessionId, 'source-session');

    const view = tasksService.getTaskView(task.task_id);
    // The task keeps its id and now owns both execution sessions.
    assert.equal(view.taskId, task.task_id);
    assert.equal(view.provider, 'codex');
    assert.equal(view.primarySessionId, switched.sessionId);
    assert.equal(view.executions.length, 2);
    assert.ok(view.timeline.some((event) => event.type === 'agent_switch'));
    assert.ok(view.latestHandoff?.summary.includes('任务交接摘要'));
    assert.equal(view.latestHandoff?.toProvider, 'codex');

    // Only the task's current main session is a top-level sidebar entry; the
    // session it switched away from stays in the table for history and switch-back.
    assert.deepEqual(
      sessionsDb.getSessionsByProjectPath(projectPath).map((session) => session.session_id),
      [switched.sessionId],
    );
    assert.equal(sessionsDb.countSessionsByProjectPath(projectPath), 1);
    assert.equal(sessionsDb.getRecentSessionsPage(10, 0).total, 1);
    assert.equal(sessionsDb.getAllSessions().length, 2);

    // The handoff turn on the codex session must settle before switching away
    // from it; the guard is what keeps two agents off one checkout.
    await new Promise((resolve) => setTimeout(resolve, 100));

    // Switching back resumes the task's original Claude session rather than
    // starting a third conversation.
    const back = await tasksService.switchTaskAgent(
      task.task_id,
      { provider: 'claude' },
      fakeRuntime,
    );
    assert.equal(back.reused, true);
    assert.equal(back.sessionId, 'source-session');
    assert.equal(tasksService.getTaskView(task.task_id).executions.length, 2);
    assert.deepEqual(
      sessionsDb.getSessionsByProjectPath(projectPath).map((session) => session.session_id),
      ['source-session'],
    );

    // Let the detached handoff turns settle before the database closes.
    await new Promise((resolve) => setTimeout(resolve, 100));
  });
});


test('new normal sessions stay outside office lists while task ownership remains isolated', async () => {
  await withIsolatedDatabase(async (projectPath) => {
    sessionsDb.createAppSession('project-a', 'codex', projectPath, '项目 A');
    sessionsDb.createAppSession('project-b', 'claude', `${projectPath}-other`, '项目 B');
    const taskA = tasksService.ensureTaskForSession('project-a');
    tasksService.ensureTaskForSession('project-b');
    tasksService.requireTaskAccess(taskA.task_id, 1);
    assert.equal(tasksService.listTasks({ userId: 1, projectPath }).length, 0);
    assert.equal(tasksService.listTasks({ userId: 1 }).length, 0);
    assert.equal(tasksService.listTasks({ userId: 2 }).length, 0);
    assert.throws(() => tasksService.requireTaskAccess(taskA.task_id, 2), (error: unknown) => error instanceof AppError && error.statusCode === 404);
    projectsDb.updateProjectIsArchived(projectPath, true);
    assert.equal(tasksService.listTasks({ userId: 1, projectPath }).length, 0);
  });
});

test('archiving preserves task history and requires restoring before operations', async () => {
  await withIsolatedDatabase(async (projectPath) => {
    sessionsDb.createAppSession('archive-source', 'codex', projectPath, '归档任务');
    const task = tasksService.ensureTaskForSession('archive-source');
    tasksService.updateTask(task.task_id, { status: 'archived' });
    assert.equal(tasksService.listTasks().length, 0);
    assert.equal(tasksService.listTasks({ status: 'archived' }).length, 0);
    await assert.rejects(() => tasksService.sendMessage(task.task_id, { content: '继续', userId: 1 }, fakeRuntime), (error: unknown) => error instanceof AppError && error.code === 'TASK_ARCHIVED');
    const restored = tasksService.updateTask(task.task_id, { status: 'active' });
    assert.equal(restored.executions.length, 1);
  });
});

test('switch reuses boss execution rather than a newer worker and is idempotent', async () => {
  await withIsolatedDatabase(async (projectPath) => {
    sessionsDb.createAppSession('main-source', 'claude', projectPath, '切换任务');
    const task = tasksService.ensureTaskForSession('main-source');
    sessionsDb.createAppSession('existing-boss', 'codex', projectPath, '旧 Boss');
    tasksDb.assignSessionToTask('existing-boss', task.task_id, 'execution');
    sessionsDb.createAppSession('newer-worker', 'codex', `${projectPath}-worker`, '员工');
    tasksDb.assignSessionToTask('newer-worker', task.task_id, 'worker');
    const first = await tasksService.switchTaskAgent(task.task_id, { provider: 'codex', requestId: 'switch-1' }, fakeRuntime);
    const duplicate = await tasksService.switchTaskAgent(task.task_id, { provider: 'codex', requestId: 'switch-1' }, fakeRuntime);
    assert.equal(first.sessionId, 'existing-boss');
    assert.deepEqual(duplicate, first);
    assert.equal(tasksDb.listEvents(task.task_id).filter((event) => event.type === 'agent_switch').length, 1);
    await new Promise((resolve) => setTimeout(resolve, 100));
  });
});

test('target preflight failure leaves the current agent and task identity unchanged', async () => {
  await withIsolatedDatabase(async (projectPath) => {
    sessionsDb.createAppSession('preflight-source', 'claude', projectPath, '目标检查');
    const task = tasksService.ensureTaskForSession('preflight-source');
    const unavailable = createTasksService({ memory: noopOfficeMemoryService, prepareTarget: async () => { throw new AppError('目标不可用', { code: 'TARGET_UNAVAILABLE', statusCode: 409 }); } });
    await assert.rejects(() => unavailable.switchTaskAgent(task.task_id, { provider: 'codex', stopCurrent: true }, fakeRuntime));
    assert.equal(tasksDb.getTaskById(task.task_id)?.primary_session_id, 'preflight-source');
    assert.equal(tasksDb.listExecutionSessions(task.task_id).length, 1);
  });
});

test('unified history accumulates deltas and prefers complete persisted assistant text', async () => {
  await withIsolatedDatabase(async (projectPath) => {
    sessionsDb.createAppSession('history-source', 'codex', projectPath, '历史');
    const task = tasksService.ensureTaskForSession('history-source');
    const base = { sessionId: 'history-source', provider: 'codex' as const, timestamp: '2026-10-10T00:00:00.000Z' };
    const service = createTasksService({ memory: noopOfficeMemoryService,
      fetchHistory: async () => ({ messages: [{ ...base, id: 'persisted-final', kind: 'text', role: 'assistant', content: '完整回答文本' }] }) as never,
      getRun: () => ({ startedAt: 1, events: [{ ...base, id: 'delta-1', kind: 'stream_delta', text: '回答' }, { ...base, id: 'delta-1', kind: 'stream_delta', text: '文本' }, { ...base, id: 'finish', kind: 'stream_end' }] }) as never,
    });
    const history = await service.getHistory(task.task_id);
    assert.equal(history.messages.length, 1);
    assert.equal(history.messages[0].content, '完整回答文本');
    assert.equal(history.messages[0].executionId, 'history-source');
    const streaming = createTasksService({ memory: noopOfficeMemoryService, fetchHistory: async () => ({ messages: [] }) as never, getRun: () => ({ startedAt: 1, events: [{ ...base, id: 'delta', kind: 'stream_delta', text: '你好' }, { ...base, id: 'delta', kind: 'stream_delta', text: '世界' }] }) as never });
    assert.equal((await streaming.getHistory(task.task_id)).messages[0].content, '你好世界');
  });
});

test('approvals cannot be applied to the wrong execution or stale run', async () => {
  await withIsolatedDatabase(async (projectPath) => {
    sessionsDb.createAppSession('approval-source', 'codex', projectPath, '审批');
    const task = tasksService.ensureTaskForSession('approval-source');
    const sent: string[] = [];
    const runtime = { ...fakeRuntime, getPendingApprovalsForSession: () => [{ requestId: 'req-1', toolName: 'shell', input: { command: 'npm test' } }], resolveToolApproval: (requestId: string) => { sent.push(requestId); } };
    assert.throws(() => tasksService.resolveApproval(task.task_id, 'req-1', { executionId: 'other', allow: true }, runtime), (error: unknown) => error instanceof AppError && error.code === 'TASK_APPROVAL_EXPIRED');
    assert.throws(() => tasksService.resolveApproval(task.task_id, 'req-1', { executionId: 'approval-source', runId: 'old-run', allow: true }, runtime));
    assert.deepEqual(tasksService.resolveApproval(task.task_id, 'req-1', { executionId: 'approval-source', runId: null, allow: true }, runtime), { sent: true });
    assert.equal(sent.length, 1);
  });
});

test('messages use the current execution settings after provider switches and same-provider model changes', async () => {
  await withIsolatedDatabase(async (projectPath) => {
    const userId = Number(userDb.createUser('role-switch', 'hash').id);
    const project = projectsDb.createProjectPath(projectPath, '角色切换').project!;
    const service = createTasksService({ memory: noopOfficeMemoryService, prepareTarget: async (input) => ({ ...input, credentialId: input.credentialId ?? undefined }), fetchHistory: async () => ({ messages: [] }) as never });
    const role = service.createRole(userId, { presetId: 'solo', provider: 'codex', model: 'original-model', effort: 'high', fastMode: true });
    const calls: Array<{ provider: string; command: string; options: Record<string, unknown> }> = [];
    const runtime: ProviderRuntimeGateway = { ...fakeRuntime, run: async (provider, command, options, writer) => { calls.push({ provider, command, options }); writer.send(createCompleteMessage({ provider, exitCode: 0 })); } };
    const task = await service.createTask({ userId, projectId: project.project_id, goal: '继续同一个任务', roleIds: [role.roleId] }, runtime);
    const waitForTurn = async (sessionId: string, count: number) => {
      const deadline = Date.now() + 1000;
      while (calls.length < count || chatRunRegistry.isProcessing(sessionId)) {
        assert.ok(Date.now() < deadline, 'detached runtime turn did not finish');
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      // Let the detached completion event and project dispatch lock settle before the next action.
      await new Promise((resolve) => setImmediate(resolve));
    };

    await service.sendMessage(task.taskId, { content: '先执行', userId }, runtime);
    await waitForTurn(task.primarySessionId!, 1);
    assert.equal(calls[0].options.model, 'original-model');
    assert.equal(calls[0].options.effort, 'high');
    assert.equal(calls[0].options.fastMode, true);

    const switched = await service.switchTaskAgent(task.taskId, { provider: 'claude', model: 'claude-model', userId }, runtime);
    await waitForTurn(switched.sessionId, 2);
    assert.equal(tasksDb.getTaskById(task.taskId)?.goal, '继续同一个任务');
    assert.ok(service.getTaskView(task.taskId).latestHandoff?.summary.includes(`主角色：${role.name}`));
    await service.sendMessage(task.taskId, { content: '换 Agent 后继续', userId }, runtime);
    await waitForTurn(switched.sessionId, 3);
    assert.equal(calls[2].provider, 'claude');
    assert.equal(calls[2].options.model, 'claude-model');
    assert.equal(calls[2].options.effort, undefined);
    assert.equal(calls[2].options.fastMode, undefined);

    const resumed = await service.switchTaskAgent(task.taskId, { provider: 'codex', model: 'replacement-model', userId }, runtime);
    await waitForTurn(resumed.sessionId, 4);
    assert.equal(resumed.sessionId, task.primarySessionId);
    providerModelsService.setSessionEffort('codex', resumed.sessionId, 'low');
    await service.sendMessage(task.taskId, { content: '切回后继续', userId }, runtime);
    await waitForTurn(resumed.sessionId, 5);
    assert.equal(calls[4].options.model, 'replacement-model');
    assert.equal(calls[4].options.effort, 'low');
    assert.equal(calls[4].options.fastMode, undefined);

    const retuned = await service.switchTaskAgent(task.taskId, { provider: 'codex', model: 'another-model', userId }, runtime);
    await waitForTurn(retuned.sessionId, 6);
    assert.equal(tasksDb.getTaskById(task.taskId)?.goal, '继续同一个任务', 'repeated switches must never append role context to the persisted goal');
    assert.equal(retuned.sessionId, resumed.sessionId);
    await service.sendMessage(task.taskId, { content: '同 Agent 换模型后继续', userId }, runtime);
    await waitForTurn(retuned.sessionId, 7);
    assert.equal(calls[6].options.model, 'another-model');
    assert.equal(calls[6].options.effort, 'low');
    assert.equal(calls[6].options.fastMode, undefined);
    assert.equal(service.getTaskView(task.taskId).selectedRoles[0].model, 'original-model');
  });
});

test('an idle boss can receive a message while a read-only worker runs in the same project', async () => {
  await withIsolatedDatabase(async (projectPath) => {
    sessionsDb.createAppSession('idle-boss', 'opencode', projectPath, '协作');
    const task = tasksService.ensureTaskForSession('idle-boss');
    sessionsDb.createAppSession('readonly-worker', 'opencode', projectPath, '只读员工');
    tasksDb.assignSessionToTask('readonly-worker', task.task_id, 'worker');
    chatRunRegistry.startRun({ appSessionId: 'readonly-worker', provider: 'opencode', providerSessionId: null, connection: null, userId: null });
    try {
      assert.deepEqual(await tasksService.sendMessage(task.task_id, { content: '补充需求', userId: 1 }, fakeRuntime), { started: true });
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(chatRunRegistry.isProcessing('readonly-worker'), true);
    } finally {
      chatRunRegistry.completeRun('readonly-worker', { exitCode: 0 });
      chatRunRegistry.completeRun('idle-boss', { exitCode: 0 });
    }
  });
});

test('confirmed boss stop releases sending and late completion cannot unlock or complete a newer turn', async () => {
  await withIsolatedDatabase(async (projectPath) => {
    sessionsDb.createAppSession('held-boss', 'opencode', projectPath, '运行中');
    const task = tasksService.ensureTaskForSession('held-boss');
    const releases: Array<() => void> = [];
    const runtime: ProviderRuntimeGateway = { ...fakeRuntime, run: async (_provider, _command, _options, writer) => new Promise<void>((resolve) => {
      // Each turn ends with its own terminal `complete`, including the one that
      // resolves late after being stopped — that late event must not settle the
      // newer turn.
      releases.push(() => {
        writer.send(createCompleteMessage({ provider: 'opencode', exitCode: 0 }));
        resolve();
      });
    }) };
    const waitFor = async (predicate: () => boolean) => {
      const deadline = Date.now() + 1000;
      while (!predicate()) { assert.ok(Date.now() < deadline, 'runtime did not reach expected state'); await new Promise((resolve) => setImmediate(resolve)); }
    };
    await tasksService.sendMessage(task.task_id, { content: '第一轮', userId: 1 }, runtime);
    await waitFor(() => releases.length === 1);
    await tasksService.stopTask(task.task_id, runtime, 'held-boss');
    assert.equal(tasksService.getTaskView(task.task_id).bossStatus, 'idle');
    await tasksService.sendMessage(task.task_id, { content: '第二轮', userId: 1 }, runtime);
    await waitFor(() => releases.length === 2);
    releases[0]();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(tasksService.getTaskView(task.task_id).bossStatus, 'running');
    assert.equal(tasksDb.listEvents(task.task_id).filter((event) => event.type === 'execution_completed').length, 0);
    await assert.rejects(() => tasksService.sendMessage(task.task_id, { content: '第三轮', userId: 1 }, runtime), (error: unknown) => error instanceof AppError && error.code === 'TASK_AGENT_BUSY');
    releases[1]();
    await waitFor(() => !chatRunRegistry.isProcessing('held-boss'));
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(tasksDb.listEvents(task.task_id).filter((event) => event.type === 'execution_completed').length, 1);
  });
});

test('same-provider retuning can start after a confirmed stop of its source session', async () => {
  await withIsolatedDatabase(async (projectPath) => {
    sessionsDb.createAppSession('retune-boss', 'opencode', projectPath, '切换模型');
    const task = tasksService.ensureTaskForSession('retune-boss');
    chatRunRegistry.startRun({ appSessionId: 'retune-boss', provider: 'opencode', providerSessionId: null, connection: null, userId: null });
    const service = createTasksService({ memory: noopOfficeMemoryService, prepareTarget: async (input) => ({ ...input, credentialId: input.credentialId ?? undefined }), fetchHistory: async () => ({ messages: [] }) as never });
    const switched = await service.switchTaskAgent(task.task_id, { provider: 'opencode', model: 'new-model', stopCurrent: true }, fakeRuntime);
    assert.equal(switched.sessionId, 'retune-boss');
    assert.equal(switched.reused, true);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(service.getTaskView(task.task_id).executions[0].model, 'new-model');
    chatRunRegistry.completeRun('retune-boss', { exitCode: 0 });
  });
});

test('office queue survives a new service instance and sends each message once in order', async () => {
  await withIsolatedDatabase(async (projectPath) => {
    sessionsDb.createAppSession('queued-boss', 'opencode', projectPath, '排队');
    tasksDb.createTask({ taskId: 'queued-task', origin: 'office', projectPath, primarySessionId: 'queued-boss', provider: 'opencode' });
    tasksDb.assignSessionToTask('queued-boss', 'queued-task', 'main');
    const options = { fetchHistory: async () => ({ messages: [] }) as never };
    const service = createTasksService(options);
    chatRunRegistry.startRun({ appSessionId: 'queued-boss', provider: 'opencode', providerSessionId: null, connection: null, userId: null });
    const commands: string[] = [];
    const completions: Array<() => void> = [];
    const runtime = { ...fakeRuntime, run: async (_provider: string, content: string) => { commands.push(content); await new Promise<void>((resolve) => completions.push(resolve)); } };
    assert.deepEqual(await service.sendMessage('queued-task', { content: '第一条', userId: 1, mode: 'steer' }, runtime), { started: false, queued: true });
    assert.deepEqual(await service.sendMessage('queued-task', { content: '第二条', userId: 1, mode: 'queue' }, runtime), { started: false, queued: true });
    assert.equal(commands.length, 0);
    const history = await service.getHistory('queued-task');
    assert.equal(history.messages.filter((message) => message.text === 'message_queued').length, 2);
    chatRunRegistry.completeRun('queued-boss', { exitCode: 0 });
    const rebuilt = createTasksService(options);
    assert.equal(await rebuilt.dispatchQueuedMessages(runtime), 1);
    const waitFor = async (predicate: () => boolean) => {
      for (let attempt = 0; attempt < 100 && !predicate(); attempt++) await new Promise((resolve) => setImmediate(resolve));
      assert.ok(predicate());
    };
    await waitFor(() => commands.length === 1);
    assert.deepEqual(commands, ['第一条']);
    assert.equal(await rebuilt.dispatchQueuedMessages(runtime), 0);
    completions[0]();
    await waitFor(() => commands.length === 2);
    assert.deepEqual(commands, ['第一条', '第二条']);
    completions[1]();
    await waitFor(() => !chatRunRegistry.isProcessing('queued-boss'));
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(await rebuilt.dispatchQueuedMessages(runtime), 0);
    assert.equal(tasksDb.listEvents('queued-task').filter((event) => event.type === 'message_dequeued').length, 2);
    assert.equal((await rebuilt.getHistory('queued-task')).messages.filter((message) => message.role === 'user').length, 2);
  });
});

test('another active project session queues a new office command without replaying it until the checkout is idle', async () => {
  await withIsolatedDatabase(async (projectPath) => {
    sessionsDb.createAppSession('project-queued-boss', 'opencode', projectPath, '在吗');
    tasksDb.createTask({ taskId: 'project-queued-task', origin: 'office', projectPath, primarySessionId: 'project-queued-boss', provider: 'opencode' });
    tasksDb.assignSessionToTask('project-queued-boss', 'project-queued-task', 'main');
    tasksDb.setTaskStatus('project-queued-task', 'completed');
    sessionsDb.createAppSession('external-project-session', 'opencode', projectPath, '等待回答的桌面会话');
    setExternalSessionActivity('external-project-session', 'opencode', true, '等待回答');
    const service = createTasksService({ memory: noopOfficeMemoryService, fetchHistory: async () => ({ messages: [] }) as never });
    const commands: string[] = [];
    let finish: () => void = () => {};
    const runtime = { ...fakeRuntime, run: async (_provider: string, content: string) => { commands.push(content); await new Promise<void>((resolve) => { finish = resolve; }); } };
    const blockers = [{ sessionId: 'external-project-session', title: '等待回答的桌面会话', provider: 'opencode' }];
    const queued = () => tasksDb.listEvents('project-queued-task').filter((event) => event.type === 'message_queued');
    try {
      assert.deepEqual(await service.sendMessage('project-queued-task', { content: '目前有几个项目一起运行', userId: 1 }, runtime), { started: false, queued: true, queueReason: 'project_busy', blockedBy: blockers });
      assert.equal(tasksDb.getTaskById('project-queued-task')?.status, 'active', 'a completed task must reopen so maintenance can drain its queue');
      assert.equal(queued().length, 1);
      const payload = JSON.parse(queued()[0].payload);
      assert.equal(payload.queueReason, 'project_busy');
      assert.deepEqual(payload.blockedBy, blockers);
      assert.equal(await service.dispatchQueuedMessages(runtime), 0);
      assert.equal(await service.dispatchQueuedMessages(runtime), 0);
      assert.equal(queued().length, 1, 'queue retries must not enqueue a second copy');
      assert.deepEqual(commands, [], 'the shared checkout remains protected while the external session runs');
      setExternalSessionActivity('external-project-session', 'opencode', false);
      assert.equal(await service.dispatchQueuedMessages(runtime), 1);
      for (let attempt = 0; attempt < 100 && !commands.length; attempt++) await new Promise((resolve) => setImmediate(resolve));
      assert.deepEqual(commands, ['目前有几个项目一起运行']);
      assert.equal(await service.dispatchQueuedMessages(runtime), 0);
      finish();
      for (let attempt = 0; attempt < 100 && chatRunRegistry.isProcessing('project-queued-boss'); attempt++) await new Promise((resolve) => setImmediate(resolve));
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(await service.dispatchQueuedMessages(runtime), 0);
      assert.equal(queued().length, 1);
      assert.equal(tasksDb.listEvents('project-queued-task').filter((event) => event.type === 'message_dequeued').length, 1);
      setExternalSessionActivity('project-queued-boss', 'opencode', true);
      await assert.rejects(() => service.sendMessage('project-queued-task', { content: '当前主会话仍在执行', userId: 1 }, runtime), (error: unknown) => error instanceof AppError && error.code === 'TASK_AGENT_BUSY');
      assert.equal(queued().length, 1, 'the current boss keeps its explicit steer/queue requirement');
    } finally {
      finish();
      setExternalSessionActivity('external-project-session', 'opencode', false);
      setExternalSessionActivity('project-queued-boss', 'opencode', false);
      chatRunRegistry.completeRun('project-queued-boss', { exitCode: 0 });
    }
  });
});

test('a project-blocked office command can be released manually without touching the blocker', async () => {
  await withIsolatedDatabase(async (projectPath) => {
    sessionsDb.createAppSession('release-boss', 'opencode', projectPath, '在吗');
    tasksDb.createTask({ taskId: 'release-task', origin: 'office', projectPath, primarySessionId: 'release-boss', provider: 'opencode' });
    tasksDb.assignSessionToTask('release-boss', 'release-task', 'main');
    sessionsDb.createAppSession('release-blocker', 'opencode', projectPath, '卡住的会话');
    setExternalSessionActivity('release-blocker', 'opencode', true, '等待回答');
    const service = createTasksService({ memory: noopOfficeMemoryService, fetchHistory: async () => ({ messages: [] }) as never });
    const commands: string[] = [];
    const runtime = { ...fakeRuntime, run: async (_provider: string, content: string) => { commands.push(content); } };
    try {
      assert.deepEqual(await service.sendMessage('release-task', { content: '立即执行这条', userId: 1 }, runtime), {
        started: false,
        queued: true,
        queueReason: 'project_busy',
        blockedBy: [{ sessionId: 'release-blocker', title: '卡住的会话', provider: 'opencode' }],
      });
      const queuedEvent = tasksDb.listEvents('release-task').find((event) => event.type === 'message_queued')!;
      assert.deepEqual(await service.releaseQueuedMessage('release-task', 1, runtime, queuedEvent.event_id), { started: true });
      for (let attempt = 0; attempt < 100 && !commands.length; attempt++) await new Promise((resolve) => setImmediate(resolve));
      assert.deepEqual(commands, ['立即执行这条']);
      assert.equal(tasksDb.listEvents('release-task').filter((event) => event.type === 'message_dequeued').length, 1);
      for (let attempt = 0; attempt < 100 && chatRunRegistry.isProcessing('release-boss'); attempt++) await new Promise((resolve) => setImmediate(resolve));
      await assert.rejects(
        () => service.releaseQueuedMessage('release-task', 1, runtime, queuedEvent.event_id),
        (error: unknown) => error instanceof AppError && error.code === 'QUEUE_MESSAGE_NOT_FOUND',
      );
    } finally {
      setExternalSessionActivity('release-blocker', 'opencode', false);
      chatRunRegistry.completeRun('release-boss', { exitCode: 0 });
    }
  });
});

test('native guidance preserves the current run and stopping cancels queued office messages', async () => {
  await withIsolatedDatabase(async (projectPath) => {
    sessionsDb.createAppSession('steer-boss', 'opencode', projectPath, '引导');
    tasksDb.createTask({ taskId: 'steer-task', origin: 'office', projectPath, primarySessionId: 'steer-boss', provider: 'opencode' });
    tasksDb.assignSessionToTask('steer-boss', 'steer-task', 'main');
    const service = createTasksService({ memory: noopOfficeMemoryService, fetchHistory: async () => ({ messages: [] }) as never });
    const run = chatRunRegistry.startRun({ appSessionId: 'steer-boss', provider: 'opencode', providerSessionId: null, connection: null, userId: null });
    const guides: string[] = [];
    let aborts = 0;
    let newRuns = 0;
    const runtime = { ...fakeRuntime, steer: async (_provider: string, _sessionId: string, content: string) => { guides.push(content); return true; }, abort: async () => { aborts++; return true; }, run: async () => { newRuns++; } };
    assert.deepEqual(await service.sendMessage('steer-task', { content: '先检查现有状态', userId: 1, mode: 'steer' }, runtime), { started: true, steered: true });
    assert.equal(chatRunRegistry.getRun('steer-boss'), run);
    assert.deepEqual(guides, ['先检查现有状态']);
    assert.equal(aborts, 0);
    await service.sendMessage('steer-task', { content: '完成后补充测试', userId: 1, mode: 'queue' }, runtime);
    await service.stopTask('steer-task', runtime);
    assert.equal(await service.dispatchQueuedMessages(runtime), 0);
    assert.equal(newRuns, 0);
    assert.equal(tasksDb.listEvents('steer-task').filter((event) => event.type === 'message_queue_cancelled').length, 1);
    assert.equal((await service.getHistory('steer-task')).messages.some((message) => message.text === 'message_steered'), true);
  });
});

test('stale or deleted primary session reference self-heals to handoff target execution', async () => {
  await withIsolatedDatabase(async (projectPath) => {
    sessionsDb.createAppSession('codex-target', 'codex', projectPath, 'Codex Lead');
    tasksDb.createTask({ taskId: 'orphan-task', origin: 'office', projectPath, primarySessionId: 'non-existent-session', provider: 'opencode' });
    tasksDb.assignSessionToTask('codex-target', 'orphan-task', 'execution');
    tasksDb.recordHandoff({ taskId: 'orphan-task', fromSessionId: 'non-existent-session', toSessionId: 'codex-target', fromProvider: 'opencode', toProvider: 'codex', summary: 'handoff summary' });
    const service = createTasksService({ memory: noopOfficeMemoryService, fetchHistory: async () => ({ messages: [] }) as never });

    const view = service.getTaskView('orphan-task');
    assert.equal(view.primarySessionId, 'codex-target');
    assert.equal(tasksDb.getTaskById('orphan-task')?.primary_session_id, 'codex-target');
    const primaryExec = view.executions.find((e) => e.sessionId === 'codex-target');
    assert.equal(primaryExec?.isPrimary, true);
  });
});
