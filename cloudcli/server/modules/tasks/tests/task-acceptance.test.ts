import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import type { createTasksService } from '@/modules/tasks/tasks.service.js';
import { noopOfficeMemoryService } from '@/modules/office-memory/index.js';
import type { chatRunRegistry, ProviderRuntimeGateway } from '@/modules/websocket/index.js';
import type { NormalizedMessage } from '@/shared/types.js';

type Fixture = {
  directory: string;
  database: typeof import('@/modules/database/index.js');
  service: ReturnType<typeof createTasksService>;
  workers: typeof import('@/modules/tasks/work-items.module.js')['workItemsService'];
  histories: Map<string, NormalizedMessage[]>;
  historyFailures: Set<string>;
  runs: Map<string, NonNullable<ReturnType<typeof chatRunRegistry.getRun>>>;
};

/** Loads application modules only after an empty test database exists. */
async function withFixture(check: (fixture: Fixture) => Promise<void>): Promise<void> {
  const previousPath = process.env.DATABASE_PATH;
  const directory = await mkdtemp(path.join(os.tmpdir(), 'task-acceptance-'));
  process.env.DATABASE_PATH = path.join(directory, 'auth.db');
  await writeFile(process.env.DATABASE_PATH, '');
  const database = await import('@/modules/database/index.js');
  database.closeConnection();
  await database.initializeDatabase();
  const { createTasksService } = await import('@/modules/tasks/tasks.service.js');
  const { workItemsService } = await import('@/modules/tasks/work-items.module.js');
  const histories = new Map<string, NormalizedMessage[]>();
  const historyFailures = new Set<string>();
  const runs = new Map<string, NonNullable<ReturnType<typeof chatRunRegistry.getRun>>>();
  const service = createTasksService({ memory: noopOfficeMemoryService,
    prepareTarget: async (input) => ({ ...input, credentialId: input.credentialId ?? undefined }),
    fetchHistory: async (sessionId) => {
      if (historyFailures.has(sessionId)) throw new Error('history unavailable');
      return { messages: histories.get(sessionId) ?? [], total: histories.get(sessionId)?.length ?? 0, hasMore: false, offset: 0, limit: null };
    },
    getRun: (sessionId) => runs.get(sessionId),
  });
  try {
    await check({ directory, database, service, workers: workItemsService, histories, historyFailures, runs });
  } finally {
    database.closeConnection();
    if (previousPath === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = previousPath;
    await rm(directory, { recursive: true, force: true });
  }
}

function message(id: string, content: string, kind: NormalizedMessage['kind'] = 'text'): NormalizedMessage {
  return { id, kind, content, role: 'assistant', timestamp: '2026-10-10T01:00:00.000Z', sessionId: 'test-execution', provider: 'opencode' };
}

function bufferedRun(startedAt: number, events: NormalizedMessage[]): NonNullable<ReturnType<typeof chatRunRegistry.getRun>> {
  // History and approval identity only consume this run's clock and event buffer.
  return { startedAt, events, status: 'running' } as NonNullable<ReturnType<typeof chatRunRegistry.getRun>>;
}

test('same-named projects keep legacy task ownership and worker executions separate', async () => {
  await withFixture(async ({ directory, database, service }) => {
    const alice = Number(database.userDb.createUser('alice', 'test-hash').id);
    const bob = Number(database.userDb.createUser('bob', 'test-hash').id);
    const pathA = path.join(directory, 'team-a', 'app');
    const pathB = path.join(directory, 'team-b', 'app');
    database.projectsDb.createProjectPath(pathA, '同名项目');
    database.projectsDb.createProjectPath(pathB, '同名项目');
    const projectA = database.projectsDb.getProjectPath(pathA)!;
    const projectB = database.projectsDb.getProjectPath(pathB)!;
    database.sessionsDb.createAppSession('boss-a', 'opencode', pathA, '登录模块');
    database.sessionsDb.createAppSession('boss-b', 'codex', pathB, '登录模块');
    const taskA = service.ensureTaskForSession('boss-a');
    const taskB = service.ensureTaskForSession('boss-b');
    service.requireTaskAccess(taskA.task_id, alice);
    service.requireTaskAccess(taskB.task_id, bob);
    database.sessionsDb.createAppSession('worker-a', 'opencode', `${pathA}-worker`, '登录模块');
    database.tasksDb.assignSessionToTask('worker-a', taskA.task_id, 'worker');

    assert.deepEqual(service.listTasks({ userId: alice, projectId: projectA.project_id }), []);
    assert.deepEqual(service.listTasks({ userId: alice, projectId: projectB.project_id }), []);
    assert.deepEqual(service.listTasks({ userId: bob, projectId: projectB.project_id }), []);
    assert.notEqual(taskA.task_id, taskB.task_id);
    assert.equal(service.getTaskView(taskA.task_id).executions.length, 2);
    assert.equal(database.tasksDb.listTasks({ status: 'all' }).length, 2);
    assert.throws(() => service.requireTaskAccess(taskA.task_id, bob), { code: 'TASK_NOT_FOUND' });
    assert.throws(() => service.requireTaskAccess(taskB.task_id, alice), { code: 'TASK_NOT_FOUND' });
    assert.equal(database.tasksDb.getTaskById(taskA.task_id)?.user_id, alice);
  });
});

test('normal new conversations remain available by session and outside office lists', async () => {
  await withFixture(async ({ directory, database, service }) => {
    const userId = Number(database.userDb.createUser('task-list-user', 'test-hash').id);
    const projectPath = path.join(directory, 'new-project');
    database.sessionsDb.createAppSession('new-chat', 'codex', projectPath, '新会话');
    assert.deepEqual(service.listTasks({ userId }), []);
    const task = service.ensureTaskForSession('new-chat');
    assert.equal(task.primary_session_id, 'new-chat');
    assert.equal(service.findTaskForSession('new-chat')?.task_id, task.task_id);
    assert.deepEqual(service.listTasks({ userId }), []);
    assert.equal(database.tasksDb.listTasks({ status: 'all' }).length, 1);
    database.projectsDb.updateProjectIsArchived(projectPath, true);
    assert.deepEqual(service.listTasks({ userId }), []);
  });
});

test('work items reject dependencies belonging to another task or project', async () => {
  await withFixture(async ({ directory, database, service, workers }) => {
    database.sessionsDb.createAppSession('boss-a', 'codex', path.join(directory, 'a'), 'A');
    database.sessionsDb.createAppSession('boss-b', 'codex', path.join(directory, 'b'), 'B');
    const taskA = service.ensureTaskForSession('boss-a');
    const taskB = service.ensureTaskForSession('boss-b');
    const itemA = workers.createWorkItem(taskA.task_id, { title: 'A 后端', canModifyRepo: false });
    assert.throws(() => workers.createWorkItem(taskB.task_id, { title: 'B 测试', dependencies: [itemA.workItemId], canModifyRepo: false }), { code: 'INVALID_WORK_ITEM_DEPENDENCY' });
    assert.equal(workers.listWorkItems(taskB.task_id).length, 0);
    const sameTask = workers.createWorkItem(taskA.task_id, { title: 'A 测试', dependencies: [itemA.workItemId], canModifyRepo: false });
    assert.deepEqual(sameTask.dependencies, [itemA.workItemId]);
  });
});

test('unified history accumulates streamed chunks and preserves completed provider text', async () => {
  await withFixture(async ({ directory, database, service, histories, runs }) => {
    database.sessionsDb.createAppSession('boss', 'opencode', path.join(directory, 'repo'), '连续对话');
    const task = service.ensureTaskForSession('boss');
    runs.set('boss', bufferedRun(100, [message('part', '你', 'stream_delta'), message('part', '好', 'stream_delta'), message('end', '', 'stream_end')]));
    const streaming = await service.getHistory(task.task_id);
    assert.deepEqual(streaming.messages.map((entry) => entry.content), ['你好']);
    assert.equal(streaming.messages[0].kind, 'text');
    assert.equal(streaming.messages[0].executionId, 'boss');
    histories.set('boss', [message('part', '你好，已完成验证。')]);
    const persisted = await service.getHistory(task.task_id);
    assert.equal(persisted.messages.length, 1);
    assert.equal(persisted.messages[0].id, 'part');
    assert.equal(persisted.messages[0].content, '你好，已完成验证。');
  });
});

test('same reply from two executions keeps separate authors and partial history failures are reported', async () => {
  await withFixture(async ({ directory, database, service, histories, historyFailures }) => {
    const projectPath = path.join(directory, 'repo');
    database.sessionsDb.createAppSession('boss', 'codex', projectPath, '任务');
    const task = service.ensureTaskForSession('boss');
    database.sessionsDb.createAppSession('worker', 'opencode', `${projectPath}-worker`, '员工');
    database.tasksDb.assignSessionToTask('worker', task.task_id, 'worker');
    histories.set('boss', [message('same-id', '完成')]);
    histories.set('worker', [message('same-id', '完成')]);
    const history = await service.getHistory(task.task_id);
    assert.equal(history.messages.length, 2);
    assert.deepEqual(new Set(history.messages.map((entry) => entry.executionId)), new Set(['boss', 'worker']));
    historyFailures.add('worker');
    const partial = await service.getHistory(task.task_id);
    assert.equal(partial.messages.length, 1);
    assert.equal(partial.messages[0].executionId, 'boss');
    assert.deepEqual(partial.errors, [{ executionId: 'worker', message: 'history unavailable' }]);
    await assert.rejects(() => service.getHistory(task.task_id, 'foreign-execution'), { code: 'INVALID_TASK_EXECUTION' });
  });
});

test('a repeated reply in a later turn is retained until the provider persists it', async () => {
  await withFixture(async ({ directory, database, service, histories, runs }) => {
    database.sessionsDb.createAppSession('boss', 'opencode', path.join(directory, 'repo'), '重复结论');
    const task = service.ensureTaskForSession('boss');
    histories.set('boss', [message('previous-reply', '完成')]);
    const timestamp = '2026-10-10T01:01:00.000Z';
    runs.set('boss', bufferedRun(Date.parse(timestamp), [{ ...message('new-reply', '完成', 'stream_delta'), timestamp }]));
    const history = await service.getHistory(task.task_id);
    assert.equal(history.messages.filter((entry) => entry.kind === 'text' && entry.content === '完成').length, 2);
  });
});

test('the final tool snapshot replaces its pending buffered state', async () => {
  await withFixture(async ({ directory, database, service, runs }) => {
    database.sessionsDb.createAppSession('boss', 'opencode', path.join(directory, 'repo'), '工具结果');
    const task = service.ensureTaskForSession('boss');
    const pending = { ...message('tool-one', '', 'tool_use'), toolName: 'Bash', toolId: 'call-one', toolInput: { command: 'npm test' } };
    const completed = { ...pending, toolResult: { content: 'All tests passed', isError: false } };
    runs.set('boss', bufferedRun(100, [pending, completed]));
    const history = await service.getHistory(task.task_id);
    assert.equal(history.messages.length, 1);
    assert.deepEqual(history.messages[0].toolResult, { content: 'All tests passed', isError: false });
  });
});

test('approval decisions reject the wrong execution, replaced run and no-longer-pending request', async () => {
  await withFixture(async ({ directory, database, service, runs }) => {
    const projectPath = path.join(directory, 'repo');
    database.sessionsDb.createAppSession('boss', 'codex', projectPath, '审批任务');
    const task = service.ensureTaskForSession('boss');
    database.sessionsDb.createAppSession('worker', 'opencode', `${projectPath}-worker`, '员工');
    database.tasksDb.assignSessionToTask('worker', task.task_id, 'worker');
    const pending = new Map<string, unknown[]>([['worker', [{ requestId: 'permission-one', toolName: 'Bash', input: { command: 'npm test' }, receivedAt: '2026-10-10T01:00:00.000Z' }]]]);
    const decisions: Array<{ requestId: string; allow: boolean }> = [];
    const runtime: ProviderRuntimeGateway = {
      hasRuntime: () => true,
      run: async () => undefined,
      abort: async () => true,
      getPendingApprovalsForSession: (sessionId) => pending.get(sessionId) ?? [],
      resolveToolApproval: (requestId, decision) => { decisions.push({ requestId, allow: decision.allow }); },
    };
    runs.set('worker', bufferedRun(100, []));
    const first = service.getApprovals(task.task_id, runtime).approvals[0];
    assert.equal(first.executionId, 'worker');
    assert.equal(first.runId, '100');
    assert.throws(() => service.resolveApproval(task.task_id, 'permission-one', { executionId: 'boss', runId: '100', allow: true }, runtime), { code: 'TASK_APPROVAL_EXPIRED' });
    runs.set('worker', bufferedRun(200, []));
    assert.throws(() => service.resolveApproval(task.task_id, 'permission-one', { executionId: 'worker', runId: '100', allow: true }, runtime), { code: 'TASK_APPROVAL_EXPIRED' });
    assert.deepEqual(decisions, []);
    assert.deepEqual(service.resolveApproval(task.task_id, 'permission-one', { executionId: 'worker', runId: '200', allow: false }, runtime), { sent: true });
    assert.deepEqual(decisions, [{ requestId: 'permission-one', allow: false }]);
    pending.delete('worker');
    assert.throws(() => service.resolveApproval(task.task_id, 'permission-one', { executionId: 'worker', runId: '200', allow: true }, runtime), { code: 'TASK_APPROVAL_EXPIRED' });
    assert.equal(decisions.length, 1);
  });
});
