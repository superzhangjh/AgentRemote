import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { closeConnection, getConnection, initializeDatabase, projectsDb, sessionsDb, tasksDb, userDb, workItemsDb } from '@/modules/database/index.js';
import { noopOfficeMemoryService } from '@/modules/office-memory/index.js';
import { createWorkItemsService } from '@/modules/tasks/services/work-items.service.js';
import { createTasksService } from '@/modules/tasks/tasks.service.js';
import type { ProviderRuntimeGateway } from '@/modules/websocket/index.js';
import { chatRunRegistry, setExternalSessionActivity } from '@/modules/websocket/index.js';
import { AppError } from '@/shared/utils.js';
import { getGlobalImageAssetsDir } from '@/shared/image-attachments.js';
import { worktreeServices } from '@/modules/worktrees/index.js';

const settle = async () => { for (let count = 0; count < 6; count += 1) await new Promise<void>((resolve) => setImmediate(resolve)); };

async function withAutomaticFixture(run: (fixture: {
  service: ReturnType<typeof createTasksService>;
  scheduler: ReturnType<typeof createWorkItemsService>;
  runtime: ProviderRuntimeGateway;
  userId: number;
  otherUserId: number;
  projectId: string;
  turns: Map<string, { content: string; options?: Record<string, unknown> }>;
  finish: (sessionId: string, text: string, error?: string) => void;
}) => Promise<void>, schedulerOverrides: Parameters<typeof createWorkItemsService>[0] = {}): Promise<void> {
  const previousPath = process.env.DATABASE_PATH;
  const directory = await mkdtemp(path.join(tmpdir(), 'auto-tasks-'));
  closeConnection();
  process.env.DATABASE_PATH = path.join(directory, 'auth.db');
  await writeFile(process.env.DATABASE_PATH, '');
  await initializeDatabase();
  const userId = Number(userDb.createUser('auto-user', 'hash').id);
  const otherUserId = Number(userDb.createUser('other-user', 'hash').id);
  const project = projectsDb.createProjectPath(path.join(directory, 'project'), '自动项目').project!;
  const active = new Set<string>();
  const pending = new Map<string, (value: { started: boolean; error: string | null }) => void>();
  const history = new Map<string, string>();
  const turns = new Map<string, { content: string; options?: Record<string, unknown> }>();
  const runtime: ProviderRuntimeGateway = { hasRuntime: () => true, run: async () => undefined, abort: async () => true, resolveToolApproval: () => {}, getPendingApprovalsForSession: () => [] };
  let counter = 0;
  const createExecutionSession: NonNullable<NonNullable<Parameters<typeof createTasksService>[0]>['createExecutionSession']> = async (input) => {
    const sessionId = `auto-execution-${++counter}`;
    sessionsDb.createAppSession(sessionId, input.provider, input.projectPath, input.title);
    tasksDb.assignSessionToTask(sessionId, input.taskId, input.role ?? 'main');
    return { sessionId, provider: input.provider, projectPath: input.projectPath, sessionName: input.title, ...(input.model ? { model: input.model } : {}) };
  };
  const scheduler = createWorkItemsService({ memory: noopOfficeMemoryService,
    runtime, prepareTarget: async (input) => ({ ...input, credentialId: input.credentialId ?? undefined }), createExecutionSession,
    dispatchTurn: (input) => {
      turns.set(input.sessionId, input); active.add(input.sessionId);
      return new Promise((resolve) => pending.set(input.sessionId, resolve));
    },
    fetchHistory: async (sessionId) => ({ messages: [{ kind: 'text', role: 'assistant', content: history.get(sessionId) ?? '' }] }) as never,
    isSessionActive: (sessionId) => active.has(sessionId),
    isProjectActive: (projectPath, excludeSessionId) => sessionsDb.getAllSessions().some((entry) => entry.project_path === projectPath && entry.session_id !== excludeSessionId && active.has(entry.session_id)),
    getSessionTokenUsage: async () => ({ used: 8 }),
    maxConcurrentWorkers: () => 3,
    ...schedulerOverrides,
  });
  const service = createTasksService({ memory: noopOfficeMemoryService, prepareTarget: async (input) => ({ ...input, credentialId: input.credentialId ?? undefined }), createExecutionSession, workItems: scheduler, fetchHistory: async () => ({ messages: [] }) as never });
  service.setDefaultAgent(userId, { provider: 'codex' });
  try {
    await run({ service, scheduler, runtime, userId, otherUserId, projectId: project.project_id, turns, finish: (sessionId, text, error) => {
      history.set(sessionId, text); active.delete(sessionId); pending.get(sessionId)?.({ started: true, error: error ?? null }); pending.delete(sessionId);
    } });
    assert.equal(pending.size, 0, 'test must settle every fake model turn');
  } finally {
    closeConnection();
    if (previousPath === undefined) delete process.env.DATABASE_PATH; else process.env.DATABASE_PATH = previousPath;
    await rm(directory, { recursive: true, force: true });
  }
}

test('multi-project planning preserves provider failures and retries a valid plan', async () => {
  await withAutomaticFixture(async ({ service, runtime, userId, projectId, turns, finish }) => {
    const projectPaths = ['/workspace/main', '/workspace/related'];
    const created = await service.createAutomaticTask({ userId, projectId, projectPaths, goal: '只检查两个项目，不修改文件' }, runtime);
    assert.ok(turns.get(created.primarySessionId!)?.content.includes('主项目路径：/workspace/main'));
    assert.ok(turns.get(created.primarySessionId!)?.content.includes('/workspace/related'));
    const quotaError = 'You’ve hit your usage limit. Try again later.';
    finish(created.primarySessionId!, '', quotaError);
    await settle();
    const failed = service.getTaskView(created.taskId);
    assert.equal(failed.autoConfiguration?.error, quotaError);
    assert.equal(failed.workItems.length, 0);
    assert.ok(!failed.timeline.some((event) => event.payload.error === 'WORK_PLAN_UNPARSEABLE'));
    service.retryAutomaticTask(created.taskId, userId);
    const solo = service.listRoles(userId).find((role) => role.kind === 'solo')!;
    finish(created.primarySessionId!, JSON.stringify({ mode: 'solo', roleId: solo.roleId, workItems: [] }));
    await settle();
    const retried = service.getTaskView(created.taskId);
    assert.equal(retried.autoConfiguration?.mode, 'solo');
    finish(retried.primarySessionId!, '检查完成');
    await settle();
    assert.equal(service.getTaskView(created.taskId).autoConfiguration?.status, 'completed');
  });
});

test('built-in jobs inherit the default agent and per-user overrides survive default changes', async () => {
  await withAutomaticFixture(async ({ service, userId, otherUserId }) => {
    const roles = service.listRoles(userId);
    assert.equal(roles.length, 16);
    assert.ok(roles.every((role) => role.builtin && !role.agentOverride));
    service.setDefaultAgent(userId, { provider: 'codex', model: 'test-model', effort: 'high', fastMode: true });
    assert.ok(service.listRoles(userId).every((role) => role.model === 'test-model' && role.effort === 'high' && role.fastMode));
    const frontend = roles.find((role) => role.presetId === 'frontend')!;
    const overridden = service.updateRole(userId, frontend.roleId, { provider: 'claude', model: 'other-model', fastMode: false });
    assert.equal(overridden.agentOverride, true);
    assert.equal(overridden.name, frontend.name);
    service.setDefaultAgent(userId, { effort: 'low' });
    assert.equal(service.listRoles(userId).find((role) => role.roleId === frontend.roleId)?.provider, 'claude');
    assert.ok(service.listRoles(otherUserId).every((role) => role.provider === null && role.model === null));
    assert.throws(() => service.updateRole(otherUserId, frontend.roleId, { provider: 'claude' }), (error) => error instanceof AppError && error.statusCode === 404);
    const reset = service.updateRole(userId, frontend.roleId, { useDefaultAgent: true });
    assert.equal(reset.effort, 'low');
    assert.equal(reset.agentOverride, false);
    const custom = service.createRole(userId, { name: '定制职务', responsibility: '自定义职责', kind: 'worker', presetId: null, provider: 'codex' });
    assert.equal(custom.model, null);
    assert.equal(custom.effectiveModel, 'test-model');
    assert.equal(custom.builtin, false);
    assert.equal(service.listRoles(userId).length, 17);
  });
});

test('per-message automatic assignment evolves a solo task into a team and retains previous deliveries', async () => {
  await withAutomaticFixture(async ({ service, scheduler, runtime, userId, projectId, turns, finish }) => {
    const roles = service.listRoles(userId);
    const solo = roles.find((role) => role.kind === 'solo')!;
    const backend = roles.find((role) => role.presetId === 'backend')!;
    const created = await service.createTask({ userId, projectId, goal: '原始任务', roleIds: [solo.roleId] }, runtime);
    await service.sendMessage(created.taskId, { userId, content: '增加服务端校验', autoAssignRoles: true }, runtime);
    assert.equal(scheduler.isPlanning(created.taskId), true);
    const planner = service.getTaskView(created.taskId).primarySessionId!;
    assert.notEqual(planner, created.primarySessionId, 'automatic follow-ups use the configured planner rather than the old solo agent');
    assert.ok(turns.get(planner)?.content.includes('增加服务端校验'));
    assert.ok(turns.get(planner)?.content.includes('不要重复原任务'));
    finish(planner, JSON.stringify({ mode: 'team', summary: '需要后端工程师', workItems: [{ key: 'validation', roleId: backend.roleId, title: '校验', goal: '增加服务端校验', canModifyRepo: false }] }));
    await settle();
    const team = service.getTaskView(created.taskId);
    assert.equal(team.taskId, created.taskId);
    assert.equal(team.autoConfiguration?.mode, 'team');
    assert.equal(team.workItems.length, 1);
    assert.equal(team.selectedRoles.find((role) => role.roleId === solo.roleId)?.kind, 'worker');
    assert.equal(team.selectedRoles.find((role) => role.kind === 'boss')?.roleId, roles.find((role) => role.kind === 'boss')?.roleId);
    const firstWorker = team.workItems[0];
    finish(firstWorker.assigneeSessionId!, '校验已交付');
    await settle();
    await service.sendMessage(created.taskId, { userId, content: '再添加错误提示', autoAssignRoles: true }, runtime);
    assert.ok(turns.get(team.primarySessionId!)?.content.includes('校验已交付'));
    finish(team.primarySessionId!, JSON.stringify({ mode: 'team', workItems: [{ key: 'error', roleId: backend.roleId, title: '错误提示', goal: '添加错误提示', canModifyRepo: false }] }));
    await settle();
    const followup = service.getTaskView(created.taskId);
    assert.equal(followup.workItems.length, 2);
    assert.equal(followup.workItems[0].delivery?.summary, '校验已交付');
    assert.equal(followup.workItems[0].runAttempts, 1, 'a follow-up must never replay prior delivery');
    assert.equal(followup.timeline.filter((event) => event.type === 'employee_joined' && event.payload.roleId === backend.roleId).length, 1);
    const joined = (await service.getHistory(created.taskId)).messages.find((message) => message.text === 'employee_joined');
    assert.equal(joined?.content, `${backend.name}加入了工作`);
    finish(followup.workItems[1].assigneeSessionId!, '错误提示已交付');
    await settle();
    await service.sendMessage(created.taskId, { userId, content: '补一句说明', autoAssignRoles: true }, runtime);
    finish(followup.primarySessionId!, JSON.stringify({ mode: 'solo', roleId: solo.roleId, workItems: [] }));
    await settle();
    const soloAgain = service.getTaskView(created.taskId);
    assert.equal(soloAgain.autoConfiguration?.mode, 'solo');
    assert.equal(soloAgain.selectedRoles.filter((role) => role.kind === 'solo' || role.kind === 'boss').length, 1);
    assert.equal(soloAgain.selectedRoles.find((role) => role.kind === 'solo')?.roleId, solo.roleId);
    finish(soloAgain.primarySessionId!, '说明已完成');
    await settle();
    await service.sendMessage(created.taskId, { userId, content: '继续新接口', autoAssignRoles: true }, runtime);
    finish(service.getTaskView(created.taskId).primarySessionId!, JSON.stringify({ mode: 'team', workItems: [{ key: 'endpoint', roleId: backend.roleId, title: '新接口', goal: '只增加新接口', canModifyRepo: false }] }));
    await settle();
    const teamAgain = service.getTaskView(created.taskId);
    assert.equal(teamAgain.autoConfiguration?.mode, 'team');
    assert.equal(teamAgain.selectedRoles.filter((role) => role.kind === 'solo').length, 0);
    assert.equal(teamAgain.selectedRoles.filter((role) => role.kind === 'boss').length, 1);
    assert.equal(teamAgain.workItems.length, 3);
    assert.equal(teamAgain.workItems[0].runAttempts, 1);
    finish(teamAgain.workItems[2].assigneeSessionId!, '新接口完成');
    await settle();
  });
});

test('role appearance overrides persist and task snapshots retain their original outfit', async () => {
  await withAutomaticFixture(async ({ service, runtime, userId, projectId }) => {
    const backend = service.listRoles(userId).find((role) => role.presetId === 'backend')!;
    service.updateRole(userId, backend.roleId, { accessory: 'engineer', level: 3 });
    const boss = service.listRoles(userId).find((role) => role.kind === 'boss')!;
    const task = await service.createTask({ userId, projectId, goal: '保持角色配饰', roleIds: [boss.roleId, backend.roleId] }, runtime);
    service.updateRole(userId, backend.roleId, { accessory: 'none', level: 1 });
    assert.equal(service.listRoles(userId).find((role) => role.roleId === backend.roleId)?.accessory, 'none');
    assert.equal(task.selectedRoles.find((role) => role.roleId === backend.roleId)?.accessory, 'engineer');
    assert.equal(task.selectedRoles.find((role) => role.roleId === backend.roleId)?.level, 3);
  });
});

test('two solo tasks run concurrently in the same project despite other project activity', async () => {
  await withAutomaticFixture(async ({ service, runtime, userId, projectId, turns, finish }) => {
    const solo = service.listRoles(userId).find((role) => role.kind === 'solo')!;
    const task = await service.createAutomaticTask({ userId, projectId, goal: '单一问题' }, runtime);
    finish(task.primarySessionId!, JSON.stringify({ mode: 'solo', roleId: solo.roleId, workItems: [] }));
    await settle();
    const configured = service.getTaskView(task.taskId);
    assert.equal(configured.autoConfiguration?.mode, 'solo');
    const second = await service.createAutomaticTask({ userId, projectId, goal: '另一个问题' }, runtime);
    finish(second.primarySessionId!, JSON.stringify({ mode: 'solo', roleId: solo.roleId, workItems: [] }));
    await settle();
    const runningSecond = service.getTaskView(second.taskId);
    assert.equal(runningSecond.autoConfiguration?.mode, 'solo');
    assert.equal(runningSecond.projectPath, configured.projectPath);
    assert.notEqual(runningSecond.primarySessionId, configured.primarySessionId);
    assert.ok(turns.has(configured.primarySessionId!));
    assert.ok(turns.has(runningSecond.primarySessionId!));
    assert.equal(service.getTaskView(task.taskId).autoConfiguration?.status, 'running');
    assert.equal(runningSecond.autoConfiguration?.status, 'running');
    finish(runningSecond.primarySessionId!, '第二个任务完成');
    await settle();
    assert.equal(service.getTaskView(second.taskId).autoConfiguration?.status, 'completed');
    assert.equal(service.getTaskView(task.taskId).autoConfiguration?.status, 'running', 'finishing one task must not stop its sibling');
    finish(configured.primarySessionId!, '第一个任务完成');
    await settle();
    assert.equal(service.getTaskView(task.taskId).autoConfiguration?.status, 'completed');
  }, { isProjectActive: () => true });
});

test('role edits apply to the next boss turn once and never migrate an unresolved approval', async () => {
  await withAutomaticFixture(async ({ service, runtime, userId, projectId }) => {
    const solo = service.listRoles(userId).find((role) => role.kind === 'solo')!;
    const created = await service.createTask({ userId, projectId, goal: '接续任务', roleIds: [solo.roleId] }, runtime);
    const calls: Array<{ provider: string; options: Record<string, unknown> }> = [];
    runtime.run = async (provider, _command, options) => { calls.push({ provider, options }); };
    service.updateRole(userId, solo.roleId, { provider: 'claude', model: 'new-claude', effort: null, fastMode: false });
    runtime.getPendingApprovalsForSession = () => [{ requestId: 'pending-approval' }];
    await assert.rejects(service.sendMessage(created.taskId, { userId, content: '先不要绕过审批' }, runtime), (error) => error instanceof AppError && error.code === 'TASK_AGENT_BUSY');
    assert.equal(service.getTaskView(created.taskId).primarySessionId, created.primarySessionId);
    runtime.getPendingApprovalsForSession = () => [];
    await service.sendMessage(created.taskId, { userId, content: '改配置后继续' }, runtime);
    await settle();
    const updated = service.getTaskView(created.taskId);
    assert.notEqual(updated.primarySessionId, created.primarySessionId);
    assert.equal(updated.executions.find((execution) => execution.sessionId === created.primarySessionId)?.provider, 'codex');
    assert.equal(calls[0].provider, 'claude');
    assert.equal(calls[0].options.model, 'new-claude');
    await service.sendMessage(created.taskId, { userId, content: '仍用新配置' }, runtime);
    await settle();
    assert.equal(service.getTaskView(created.taskId).primarySessionId, updated.primarySessionId);
    assert.equal(updated.timeline.filter((event) => event.type === 'role_agent_updated').length, 1);
  });
});

test('worker role edits apply on rework with a new execution and preserve previous attempts', async () => {
  await withAutomaticFixture(async ({ service, scheduler, runtime, userId, projectId, turns, finish }) => {
    const roles = service.listRoles(userId);
    const boss = roles.find((role) => role.kind === 'boss')!;
    const worker = roles.find((role) => role.presetId === 'backend')!;
    const task = await service.createTask({ userId, projectId, goal: '只读检查', roleIds: [boss.roleId, worker.roleId] }, runtime);
    scheduler.updateWorkItem(task.workItems[0].workItemId, { canModifyRepo: false });
    await scheduler.dispatchTask(task.taskId);
    const original = scheduler.getWorkItem(task.workItems[0].workItemId);
    finish(original.assigneeSessionId!, '第一轮已交付');
    await settle();
    service.updateRole(userId, worker.roleId, { model: 'retry-model', effort: 'high', fastMode: true });
    const next = await scheduler.retryWorkItem(original.workItemId, { feedback: '按新配置检查' });
    assert.notEqual(next.assigneeSessionId, original.assigneeSessionId);
    assert.equal(turns.get(next.assigneeSessionId!)?.options?.model, 'retry-model');
    assert.equal(turns.get(next.assigneeSessionId!)?.options?.effort, 'high');
    assert.equal(turns.get(next.assigneeSessionId!)?.options?.fastMode, true);
    assert.equal(service.getTaskView(task.taskId).executions.find((execution) => execution.sessionId === original.assigneeSessionId)?.model, null);
    finish(next.assigneeSessionId!, '第二轮已交付');
    await settle();
    const again = await scheduler.retryWorkItem(original.workItemId, { feedback: '再次检查' });
    assert.equal(turns.get(again.assigneeSessionId!)?.options?.effort, 'high');
    assert.equal(turns.get(again.assigneeSessionId!)?.options?.fastMode, true);
    finish(again.assigneeSessionId!, '第三轮已交付');
    await settle();
    service.updateRole(userId, worker.roleId, { provider: null, model: null, effort: null, fastMode: false });
    await assert.rejects(scheduler.retryWorkItem(original.workItemId, { feedback: '检查新配置' }), (error) => error instanceof AppError && error.code === 'TASK_ROLE_AGENT_REQUIRED');
  });
});

test('automatic planning chooses one role and starts it with its real agent options', async () => {
  await withAutomaticFixture(async ({ service, runtime, userId, projectId, turns, finish }) => {
    const solo = service.listRoles(userId).find((role) => role.presetId === 'solo')!;
    service.updateRole(userId, solo.roleId, { provider: 'codex', model: 'solo-model', effort: 'high', fastMode: true });
    const created = await service.createAutomaticTask({ userId, projectId, goal: '修复登录问题' }, runtime);
    assert.equal(created.autoConfiguration?.status, 'planning');
    const bossSessionId = created.primarySessionId!;
    assert.equal(turns.get(bossSessionId)?.options?.permissionMode, 'acceptEdits');
    assert.ok(turns.get(bossSessionId)?.content.includes(solo.roleId));
    assert.ok(turns.get(bossSessionId)?.content.includes('"summary"'));
    assert.ok(turns.get(bossSessionId)?.content.includes('为何选择单人或团队'));
    assert.ok(turns.get(bossSessionId)?.content.includes('不输出内部思维过程'));
    assert.throws(() => service.retryAutomaticTask(created.taskId, userId), (error) => error instanceof AppError && error.code === 'TASK_AGENT_BUSY');
    finish(bossSessionId, JSON.stringify({ mode: 'solo', roleId: solo.roleId, workItems: [] }));
    await settle();
    const configured = service.getTaskView(created.taskId);
    assert.equal(configured.autoConfiguration?.mode, 'solo');
    assert.equal(configured.autoConfiguration?.status, 'running');
    assert.equal(configured.workItems.length, 0);
    assert.notEqual(configured.primarySessionId, bossSessionId);
    assert.equal(configured.selectedRoles[0].roleId, solo.roleId);
    assert.equal(turns.get(configured.primarySessionId!)?.options?.model, 'solo-model');
    assert.equal(turns.get(configured.primarySessionId!)?.options?.effort, 'high');
    assert.equal(turns.get(configured.primarySessionId!)?.options?.fastMode, true);
    finish(configured.primarySessionId!, '修复完成并已验证');
    await settle();
    assert.equal(service.getTaskView(created.taskId).autoConfiguration?.status, 'completed');
    const followups: Record<string, unknown>[] = [];
    runtime.run = async (_provider, _command, options) => { followups.push(options); };
    await service.sendMessage(created.taskId, { userId, content: '再补一个检查' }, runtime);
    await settle();
    assert.equal(followups.length, 1);
    assert.equal(followups[0].effort, 'high');
    assert.equal(followups[0].fastMode, true);
    assert.equal(followups[0].model, 'solo-model');
    assert.throws(() => service.retryAutomaticTask(created.taskId, userId), (error) => error instanceof AppError && error.code === 'TASK_AUTO_NOT_RETRYABLE');
  });
});

test('follow-model roles use updated defaults in new planner, solo and team runs while snapshots stay fixed', async () => {
  const prepared: Array<{ model?: string }> = [];
  await withAutomaticFixture(async ({ service, runtime, userId, projectId, turns, finish }) => {
    service.setDefaultAgent(userId, { model: 'default-old' });
    const roles = service.listRoles(userId);
    const solo = service.updateRole(userId, roles.find((role) => role.kind === 'solo')!.roleId, { provider: 'codex', model: null });
    const backend = service.updateRole(userId, roles.find((role) => role.presetId === 'backend')!.roleId, { provider: 'codex', model: null });
    const qa = service.updateRole(userId, roles.find((role) => role.presetId === 'qa')!.roleId, { provider: 'codex', model: 'pinned-model' });
    const running = await service.createAutomaticTask({ userId, projectId, goal: '旧任务检查' }, runtime);
    assert.equal(sessionsDb.getSessionById(running.primarySessionId!)?.model, 'default-old', 'planner session must receive the effective model');
    service.setDefaultAgent(userId, { model: 'default-new' });
    assert.equal(service.listRoles(userId).find((role) => role.roleId === solo.roleId)?.model, null);
    assert.equal(service.listRoles(userId).find((role) => role.roleId === solo.roleId)?.effectiveModel, 'default-new');
    finish(running.primarySessionId!, JSON.stringify({ mode: 'solo', roleId: solo.roleId, workItems: [] }));
    await settle();
    const oldExecutor = service.getTaskView(running.taskId).primarySessionId!;
    assert.equal(turns.get(oldExecutor)?.options?.model, 'default-old', 'an already-started task keeps its catalog snapshot');
    finish(oldExecutor, '旧检查完成');
    await settle();

    const next = await service.createAutomaticTask({ userId, projectId, goal: '新单人任务' }, runtime);
    assert.equal(sessionsDb.getSessionById(next.primarySessionId!)?.model, 'default-new');
    finish(next.primarySessionId!, JSON.stringify({ mode: 'solo', roleId: solo.roleId, workItems: [] }));
    await settle();
    const newExecutor = service.getTaskView(next.taskId).primarySessionId!;
    assert.equal(turns.get(newExecutor)?.options?.model, 'default-new');
    finish(newExecutor, '新检查完成');
    await settle();

    const team = await service.createAutomaticTask({ userId, projectId, goal: '两人只读检查' }, runtime);
    finish(team.primarySessionId!, JSON.stringify({ mode: 'team', workItems: [
      { key: 'backend', roleId: backend.roleId, title: '接口检查', canModifyRepo: false, dependsOn: [] },
      { key: 'qa', roleId: qa.roleId, title: '独立验收检查', canModifyRepo: false, dependsOn: [] },
    ] }));
    await settle();
    const items = service.getTaskView(team.taskId).workItems;
    assert.equal(items.find((item) => item.roleId === backend.roleId)?.model, 'default-new');
    assert.equal(items.find((item) => item.roleId === qa.roleId)?.model, 'pinned-model');
    for (const item of items) {
      assert.equal(turns.get(item.assigneeSessionId!)?.options?.model, item.model);
      finish(item.assigneeSessionId!, '只读交付完成');
    }
    await settle();
    assert.ok(prepared.some((input) => input.model === 'default-old'));
    assert.ok(prepared.some((input) => input.model === 'default-new'));
    assert.ok(prepared.some((input) => input.model === 'pinned-model'));
  }, { prepareTarget: async (input) => { prepared.push(input); return { ...input, credentialId: input.credentialId ?? undefined }; } });
});

test('stopping only the planner cancels the transition to solo while target setup is pending', async () => {
  let releaseTarget!: () => void;
  let markPreparing!: () => void;
  const preparing = new Promise<void>((resolve) => { markPreparing = resolve; });
  await withAutomaticFixture(async ({ service, runtime, userId, projectId, turns, finish }) => {
    const solo = service.listRoles(userId).find((role) => role.presetId === 'solo')!;
    const task = await service.createAutomaticTask({ userId, projectId, goal: '停止规划后的接续执行' }, runtime);
    finish(task.primarySessionId!, JSON.stringify({ mode: 'solo', roleId: solo.roleId, workItems: [] }));
    await preparing;
    assert.equal(chatRunRegistry.isProcessing(task.primarySessionId!), false);
    await service.stopTask(task.taskId, runtime, task.primarySessionId!);
    assert.equal(service.getTaskView(task.taskId).autoConfiguration?.status, 'paused');
    releaseTarget();
    await settle();
    assert.equal(turns.size, 1, 'stop cannot dispatch a later solo turn');
    assert.equal(service.getTaskView(task.taskId).primarySessionId, task.primarySessionId);
    assert.ok(!tasksDb.listEvents(task.taskId).some((event) => event.type === 'auto_execution_started'));
  }, { prepareTarget: async (input) => {
    await new Promise<void>((resolve) => { releaseTarget = resolve; markPreparing(); });
    return { ...input, credentialId: input.credentialId ?? undefined };
  } });
});

test('retuning the planner between native turns requires a stop and cancels its old solo transition', async () => {
  let releaseTarget!: () => void;
  let markPreparing!: () => void;
  const preparing = new Promise<void>((resolve) => { markPreparing = resolve; });
  await withAutomaticFixture(async ({ service, runtime, userId, projectId, turns, finish }) => {
    const solo = service.listRoles(userId).find((role) => role.presetId === 'solo')!;
    const task = await service.createAutomaticTask({ userId, projectId, goal: '规划准备阶段换模型' }, runtime);
    finish(task.primarySessionId!, JSON.stringify({ mode: 'solo', roleId: solo.roleId, workItems: [] }));
    await preparing;
    await assert.rejects(() => service.switchTaskAgent(task.taskId, { provider: 'codex', model: 'replacement-model', userId }, runtime), (error: unknown) => error instanceof AppError && error.code === 'TASK_SWITCH_SOURCE_RUNNING');
    const switched = await service.switchTaskAgent(task.taskId, { provider: 'codex', model: 'replacement-model', userId, stopCurrent: true }, runtime);
    assert.equal(switched.sessionId, task.primarySessionId);
    releaseTarget();
    await settle();
    assert.equal(turns.size, 1);
    assert.ok(!tasksDb.listEvents(task.taskId).some((event) => event.type === 'auto_execution_started'));
    assert.equal(service.getTaskView(task.taskId).executions.find((execution) => execution.sessionId === switched.sessionId)?.model, 'replacement-model');
  }, { prepareTarget: async (input) => {
    await new Promise<void>((resolve) => { releaseTarget = resolve; markPreparing(); });
    return { ...input, credentialId: input.credentialId ?? undefined };
  } });
});

test('completed automatic tasks show running during a provider switch and a subsequent message', async () => {
  await withAutomaticFixture(async ({ service, runtime, userId, projectId, finish }) => {
    const solo = service.listRoles(userId).find((role) => role.presetId === 'solo')!;
    const task = await service.createAutomaticTask({ userId, projectId, goal: '完成后继续会话' }, runtime);
    finish(task.primarySessionId!, JSON.stringify({ mode: 'solo', roleId: solo.roleId, workItems: [] }));
    await settle();
    const primary = service.getTaskView(task.taskId).primarySessionId!;
    finish(primary, '完成');
    await settle();
    assert.equal(service.getTaskView(task.taskId).autoConfiguration?.status, 'completed');
    const releases: Array<() => void> = [];
    runtime.run = async () => new Promise<void>((resolve) => { releases.push(resolve); });
    const waitFor = async (predicate: () => boolean) => {
      const deadline = Date.now() + 1000;
      while (!predicate()) { assert.ok(Date.now() < deadline); await settle(); }
    };
    const switched = await service.switchTaskAgent(task.taskId, { provider: 'opencode', userId }, runtime);
    await waitFor(() => releases.length === 1);
    assert.equal(service.getTaskView(task.taskId).bossStatus, 'running');
    assert.equal(service.getTaskView(task.taskId).autoConfiguration?.status, 'running');
    releases[0]();
    await waitFor(() => !chatRunRegistry.isProcessing(switched.sessionId));
    await service.sendMessage(task.taskId, { content: '继续补充', userId }, runtime);
    await waitFor(() => releases.length === 2);
    assert.equal(service.getTaskView(task.taskId).autoConfiguration?.status, 'running');
    releases[1]();
    await waitFor(() => !chatRunRegistry.isProcessing(switched.sessionId));
    await settle();
  });
});

test('manual planning agent leaves global defaults empty; unconfigured workers inherit its provider', async () => {
  await withAutomaticFixture(async ({ service, runtime, userId, projectId, turns, finish }) => {
    service.setDefaultAgent(userId, { provider: null });
    const qa = service.listRoles(userId).find((role) => role.presetId === 'qa')!;
    const task = await service.createAutomaticTask({ userId, projectId, goal: '检查登录流程', agent: { provider: 'codex', model: 'planner-model' } }, runtime);
    assert.equal(service.getDefaultAgent(userId).provider, null);
    assert.equal(task.selectedRoles[0].provider, 'codex');
    finish(task.primarySessionId!, JSON.stringify({ mode: 'team', workItems: [{ key: 'qa', roleId: qa.roleId, title: '检查登录', canModifyRepo: false, dependsOn: [] }] }));
    await settle();
    const running = service.getTaskView(task.taskId);
    assert.equal(running.goal, '检查登录流程');
    assert.equal(running.autoConfiguration?.status, 'running');
    assert.equal(running.workItems.length, 1);
    assert.equal(running.workItems[0].provider, 'codex');
    assert.equal(turns.size, 2, 'unconfigured worker inherits the planner provider without a second planning turn');
    finish(running.workItems[0].assigneeSessionId!, '登录检查通过');
    await settle();
  });
});

test('automatic team planning binds jobs to roles and dispatches dependencies without manual action', async () => {
  await withAutomaticFixture(async ({ service, runtime, userId, projectId, finish }) => {
    const roles = service.listRoles(userId);
    const backend = roles.find((role) => role.presetId === 'backend')!;
    const qa = roles.find((role) => role.presetId === 'qa')!;
    service.updateRole(userId, backend.roleId, { provider: 'claude', model: 'claude-test-model' });
    const task = await service.createAutomaticTask({ userId, projectId, goal: '分析接口并验证' }, runtime);
    finish(task.primarySessionId!, JSON.stringify({ mode: 'team', workItems: [
      { key: 'api', roleId: backend.roleId, title: '分析接口', canModifyRepo: false, dependsOn: [] },
      { key: 'qa', roleId: qa.roleId, title: '验证分析结论', canModifyRepo: false, dependsOn: ['api'] },
    ] }));
    await settle();
    const running = service.getTaskView(task.taskId);
    assert.equal(running.autoConfiguration?.mode, 'team');
    assert.equal(running.workItems.length, 2);
    const api = running.workItems.find((item) => item.roleId === backend.roleId)!;
    const dependent = running.workItems.find((item) => item.roleId === qa.roleId)!;
    assert.equal(api.status, 'running');
    assert.equal(api.provider, 'claude');
    assert.deepEqual(dependent.dependencies, [api.workItemId]);
    assert.equal(dependent.status, 'pending');
    service.deleteRole(userId, backend.roleId);
    assert.equal(service.getTaskView(task.taskId).selectedRoles.find((role) => role.roleId === backend.roleId)?.provider, 'claude');
    finish(api.assigneeSessionId!, '接口调查完成');
    await settle();
    const started = service.getTaskView(task.taskId).workItems.find((item) => item.roleId === qa.roleId)!;
    assert.equal(started.status, 'running');
    finish(started.assigneeSessionId!, '验证完成');
    await settle();
    assert.ok(service.getTaskView(task.taskId).workItems.every((item) => item.status === 'delivered'));
    assert.equal(service.getTaskView(task.taskId).autoConfiguration?.status, 'paused', 'delivered work waits for integration instead of pretending to run forever');
  });
});

test('planning carries role discipline priorities into work items and worker prompts', async () => {
  await withAutomaticFixture(async ({ service, runtime, userId, projectId, turns, finish }) => {
    const architect = service.listRoles(userId).find((role) => role.presetId === 'architect')!;
    const backend = service.listRoles(userId).find((role) => role.presetId === 'backend')!;
    service.updateRole(userId, architect.roleId, { disciplines: ['design', 'review'] });
    service.updateRole(userId, backend.roleId, { disciplines: ['implement', 'verify'] });
    const task = await service.createAutomaticTask({ userId, projectId, goal: '设计并实现接口' }, runtime);
    const planningPrompt = turns.get(task.primarySessionId!)?.content ?? '';
    assert.ok(planningPrompt.includes('"disciplines":["design","review"]'), 'the role catalog exposes priority order');
    assert.ok(planningPrompt.includes('每张工作单必须带 discipline'));

    finish(task.primarySessionId!, JSON.stringify({ mode: 'team', workItems: [
      { key: 'design', roleId: architect.roleId, discipline: 'design', title: '设计接口', canModifyRepo: false, dependsOn: [] },
      { key: 'impl', roleId: backend.roleId, discipline: 'implement', title: '实现接口', canModifyRepo: false, dependsOn: ['design'] },
      { key: 'docs', roleId: backend.roleId, discipline: 'document', title: '补充说明', canModifyRepo: false, dependsOn: ['design'] },
    ] }));
    await settle();
    const planned = service.getTaskView(task.taskId);
    const design = planned.workItems.find((item) => item.title === '设计接口')!;
    const impl = planned.workItems.find((item) => item.title === '实现接口')!;
    const docs = planned.workItems.find((item) => item.title === '补充说明')!;
    assert.equal(design.discipline, 'design');
    assert.equal(impl.discipline, 'implement');
    assert.equal(docs.discipline, 'implement', 'an unclaimed discipline falls back to the role first priority');
    assert.equal(design.status, 'running');
    const designPrompt = turns.get(design.assigneeSessionId!)?.content ?? '';
    assert.ok(designPrompt.includes('工作职能：设计'));
    assert.ok(designPrompt.includes('执行侧重：设计 → 审查'));

    finish(design.assigneeSessionId!, '设计完成');
    await settle();
    const afterDesign = service.getTaskView(task.taskId).workItems;
    for (const title of ['实现接口', '补充说明']) {
      const item = afterDesign.find((entry) => entry.title === title)!;
      assert.equal(item.status, 'running');
      finish(item.assigneeSessionId!, `${title}完成`);
    }
    await settle();
  });
});

test('an automatic team exposes a failed worker instead of remaining running forever', async () => {
  await withAutomaticFixture(async ({ service, runtime, userId, projectId, finish }) => {
    const qa = service.listRoles(userId).find((role) => role.presetId === 'qa')!;
    const task = await service.createAutomaticTask({ userId, projectId, goal: '验证登录' }, runtime);
    finish(task.primarySessionId!, JSON.stringify({ mode: 'team', workItems: [{ roleId: qa.roleId, title: '验证', canModifyRepo: false, dependsOn: [] }] }));
    await settle();
    const worker = service.getTaskView(task.taskId).workItems[0];
    finish(worker.assigneeSessionId!, '', 'quota exhausted');
    await settle();
    const view = service.getTaskView(task.taskId);
    assert.equal(view.autoConfiguration?.status, 'failed');
    assert.equal(view.autoConfiguration?.error, 'quota exhausted');
  });
});

test('invalid model planning is retryable without creating partial assignments', async () => {
  await withAutomaticFixture(async ({ service, runtime, userId, projectId, finish }) => {
    const task = await service.createAutomaticTask({ userId, projectId, goal: '分析需求' }, runtime);
    finish(task.primarySessionId!, JSON.stringify({ mode: 'team', workItems: [{ key: 'bad', roleId: 'not-a-role', title: '错误工作单' }] }));
    await settle();
    assert.equal(service.getTaskView(task.taskId).autoConfiguration?.status, 'failed');
    assert.equal(service.getTaskView(task.taskId).workItems.length, 0);
    service.retryAutomaticTask(task.taskId, userId);
    assert.equal(service.getTaskView(task.taskId).autoConfiguration?.status, 'planning');
    finish(task.primarySessionId!, '没有JSON');
    await settle();
    assert.equal(service.getTaskView(task.taskId).autoConfiguration?.error, 'Agent 返回的分工方案无法读取，请重试。');
  });
});

test('stopping a pending automatic plan prevents role execution after the model responds', async () => {
  await withAutomaticFixture(async ({ service, runtime, userId, projectId, turns, finish }) => {
    const solo = service.listRoles(userId).find((role) => role.kind === 'solo')!;
    const task = await service.createAutomaticTask({ userId, projectId, goal: '等待中的任务' }, runtime);
    await service.stopTask(task.taskId, runtime);
    finish(task.primarySessionId!, JSON.stringify({ mode: 'solo', roleId: solo.roleId, workItems: [] }));
    await settle();
    assert.equal(turns.size, 1);
    assert.equal(service.getTaskView(task.taskId).autoConfiguration?.status, 'paused');
    assert.equal(service.getTaskView(task.taskId).workItems.length, 0);
  });
});

test('interrupted automatic configuration can retry from its original role catalog', async () => {
  await withAutomaticFixture(async ({ service, scheduler, runtime, userId, projectId, finish }) => {
    const task = await service.createAutomaticTask({ userId, projectId, goal: '恢复任务' }, runtime);
    finish(task.primarySessionId!, '没有JSON');
    await settle();
    tasksDb.recordEvent({ taskId: task.taskId, executionId: task.primarySessionId, type: 'auto_configuration_started', payload: {} });
    assert.equal(scheduler.isPlanning(task.taskId), false);
    assert.equal(service.getTaskView(task.taskId).autoConfiguration?.status, 'failed');
    service.retryAutomaticTask(task.taskId, userId);
    finish(task.primarySessionId!, '', '额度不足');
    await settle();
    assert.equal(service.getTaskView(task.taskId).autoConfiguration?.error, '额度不足');
  });
});

test('initial uploads reach the planner, configured solo executor and switched follow-up while history keeps media', async () => {
  const root = getGlobalImageAssetsDir();
  await mkdir(root, { recursive: true });
  const imagePath = path.join(root, `auto-image-${randomUUID()}.png`);
  await writeFile(imagePath, 'fake png');
  const image = { path: imagePath, name: '界面.png', mimeType: 'image/png' };
  try {
    await withAutomaticFixture(async ({ service, runtime, userId, projectId, turns, finish }) => {
      service.setDefaultAgent(userId, { provider: null });
      const solo = service.listRoles(userId).find((role) => role.kind === 'solo')!;
      const created = await service.createAutomaticTask({ userId, projectId, goal: '按截图重构', attachments: [image], agent: { provider: 'codex' } }, runtime);
      assert.deepEqual(turns.get(created.primarySessionId!)?.options?.attachments, [image]);
      finish(created.primarySessionId!, JSON.stringify({ mode: 'solo', roleId: solo.roleId, workItems: [] }));
      await settle();
      const running = service.getTaskView(created.taskId);
      // The solo executor is unconfigured, so it inherits the planner's provider
      // and starts right away instead of pausing for role configuration.
      assert.equal(running.autoConfiguration?.status, 'running');
      assert.equal(turns.size, 2, 'saved plan does not repeat paid planning');
      finish(running.primarySessionId!, '完成');
      await settle();
      const inputs: Record<string, unknown>[] = [];
      runtime.run = async (_provider, _command, options) => { inputs.push(options); };
      await service.sendMessage(created.taskId, { userId, content: '再看这个截图', attachments: [image] }, runtime);
      await settle();
      assert.deepEqual(inputs[0].images, [image]);
      assert.deepEqual(inputs[0].files, []);
      const history = await service.getHistory(created.taskId);
      assert.ok(history.messages.some((message) => message.content === '按截图重构' && JSON.stringify(message.images) === JSON.stringify([image])));
      assert.ok(history.messages.some((message) => message.content === '再看这个截图' && JSON.stringify(message.images) === JSON.stringify([image])));
      await service.switchTaskAgent(created.taskId, { provider: 'opencode', userId }, runtime);
      await settle();
      assert.deepEqual(inputs.at(-1)?.images, [image]);
    });
  } finally { await rm(imagePath, { force: true }); }
});

test('team workers and subsequent rework or provider retry retain original and feedback attachments', async () => {
  const root = getGlobalImageAssetsDir();
  await mkdir(root, { recursive: true });
  const originalPath = path.join(root, `auto-reference-${randomUUID()}.txt`);
  const feedbackPath = path.join(root, `auto-feedback-${randomUUID()}.png`);
  await writeFile(originalPath, 'spec');
  await writeFile(feedbackPath, 'fake png');
  const original = { path: originalPath, name: '需求.txt', mimeType: 'text/plain' };
  const feedback = { path: feedbackPath, name: '问题.png', mimeType: 'image/png' };
  try {
    await withAutomaticFixture(async ({ service, scheduler, runtime, userId, projectId, turns, finish }) => {
      const qa = service.listRoles(userId).find((role) => role.presetId === 'qa')!;
      const task = await service.createAutomaticTask({ userId, projectId, goal: '按附件检查', attachments: [original] }, runtime);
      finish(task.primarySessionId!, JSON.stringify({ mode: 'team', workItems: [{ key: 'qa', roleId: qa.roleId, title: '检查附件', canModifyRepo: false, dependsOn: [] }] }));
      await settle();
      const item = service.getTaskView(task.taskId).workItems[0];
      assert.deepEqual(turns.get(item.assigneeSessionId!)?.options?.attachments, [original]);
      finish(item.assigneeSessionId!, '第一次交付');
      await settle();
      const rework = await scheduler.retryWorkItem(item.workItemId, { feedback: '根据问题图返工', attachments: [feedback] });
      assert.deepEqual(turns.get(rework.assigneeSessionId!)?.options?.attachments, [original, feedback]);
      finish(rework.assigneeSessionId!, '已返工');
      await settle();
      const history = await service.getHistory(task.taskId);
      assert.ok(history.messages.some((message) => message.content === '根据问题图返工' && JSON.stringify(message.images) === JSON.stringify([feedback])));
      const retry = await scheduler.retryWorkItem(item.workItemId, { provider: 'opencode', feedback: '换 Agent 复检' });
      assert.deepEqual(turns.get(retry.assigneeSessionId!)?.options?.attachments, [original, feedback]);
      finish(retry.assigneeSessionId!, '完成');
      await settle();
    });
  } finally { await rm(originalPath, { force: true }); await rm(feedbackPath, { force: true }); }
});

test('office tasks default to acceptEdits, and a chosen permission mode persists and reaches the agent turn', async () => {
  await withAutomaticFixture(async ({ service, runtime, userId, projectId }) => {
    const solo = service.updateRole(userId, service.listRoles(userId).find((role) => role.presetId === 'solo')!.roleId, { provider: 'codex' });
    const created = await service.createTask({ userId, projectId, goal: '默认权限', roleIds: [solo.roleId] }, runtime);
    assert.equal(service.getTaskView(created.taskId).permissionMode, 'acceptEdits');
    const sent: Record<string, unknown>[] = [];
    runtime.run = async (_provider, _command, options) => { sent.push(options); };
    await service.sendMessage(created.taskId, { userId, content: '开始', permissionMode: 'bypassPermissions' }, runtime);
    assert.equal(service.getTaskView(created.taskId).permissionMode, 'bypassPermissions');
    assert.equal(sent[0]?.permissionMode, 'bypassPermissions');
    await settle();
  });
});

test('automatic planning and the executed solo run both follow the chosen mode', async () => {
  await withAutomaticFixture(async ({ service, runtime, userId, projectId, turns, finish }) => {
    const solo = service.updateRole(userId, service.listRoles(userId).find((role) => role.presetId === 'solo')!.roleId, { provider: 'codex' });
    const created = await service.createAutomaticTask({ userId, projectId, goal: '检查权限', permissionMode: 'bypassPermissions' }, runtime);
    assert.equal(service.getTaskView(created.taskId).permissionMode, 'bypassPermissions');
    // Planning honors the chosen mode; the prompt still asks for a read-only JSON plan.
    assert.equal(turns.get(created.primarySessionId!)?.options?.permissionMode, 'bypassPermissions');
    finish(created.primarySessionId!, JSON.stringify({ mode: 'solo', roleId: solo.roleId, workItems: [] }));
    await settle();
    const executing = service.getTaskView(created.taskId);
    assert.equal(turns.get(executing.primarySessionId!)?.options?.permissionMode, 'bypassPermissions');
    finish(executing.primarySessionId!, '完成并验证');
    await settle();
  });
});

test('a read-only work item and its delivery review inherit the task permission mode', async () => {
  await withAutomaticFixture(async ({ service, scheduler, runtime, userId, projectId, turns, finish }) => {
    const backend = service.updateRole(userId, service.listRoles(userId).find((role) => role.presetId === 'backend')!.roleId, { provider: 'codex' });
    const created = await service.createAutomaticTask({ userId, projectId, goal: '只读检查权限', permissionMode: 'bypassPermissions' }, runtime);
    finish(created.primarySessionId!, JSON.stringify({ mode: 'team', summary: '需要只读检查', workItems: [{ key: 'read-check', roleId: backend.roleId, title: '只读检查', goal: '检查改动', canModifyRepo: false }] }));
    await settle();
    const item = service.getTaskView(created.taskId).workItems.find((entry) => entry.title === '只读检查')!;
    assert.equal(item.canModifyRepo, false);
    assert.equal(turns.get(item.assigneeSessionId!)?.options?.permissionMode, 'bypassPermissions');
    finish(item.assigneeSessionId!, '检查完成');
    await settle();
    const review = await scheduler.integrateTask(created.taskId, { userId });
    assert.equal(review.started, true);
    assert.equal(turns.get(created.primarySessionId!)?.options?.permissionMode, 'bypassPermissions');
    finish(created.primarySessionId!, JSON.stringify({ approvedWorkItems: [item.workItemId], rework: [], summary: '通过' }));
    await settle();
    assert.equal(service.getTaskView(created.taskId).status, 'completed');
  });
});

test('a worker role joins an existing task as a new employee, but not a solo task', async () => {
  await withAutomaticFixture(async ({ service, runtime, userId, projectId }) => {
    const backend = service.listRoles(userId).find((role) => role.presetId === 'backend')!;
    const solo = service.listRoles(userId).find((role) => role.presetId === 'solo')!;
    const soloTask = await service.createTask({ userId, projectId, goal: '单人任务', roleIds: [solo.roleId] }, runtime);
    assert.throws(() => service.addRoleToTask(soloTask.taskId, backend.roleId, userId), (error) => error instanceof AppError && error.code === 'TASK_SOLO_MODE');
    const boss = service.listRoles(userId).find((role) => role.presetId === 'boss')!;
    const team = await service.createTask({ userId, projectId, goal: '团队任务', roleIds: [boss.roleId] }, runtime);
    const added = service.addRoleToTask(team.taskId, backend.roleId, userId);
    assert.equal(added.workItems.length, 1);
    assert.equal(added.workItems[0].roleId, backend.roleId);
    assert.ok(added.selectedRoles.some((role) => role.roleId === backend.roleId));
    assert.throws(() => service.addRoleToTask(team.taskId, backend.roleId, userId), (error) => error instanceof AppError && error.code === 'TASK_ROLE_EXISTS');
  });
});

test('the lead automatically re-plans a failed automatic task instead of waiting for a manual retry', async () => {  await withAutomaticFixture(async ({ service, runtime, userId, projectId, turns, finish }) => {
    const solo = service.updateRole(userId, service.listRoles(userId).find((role) => role.presetId === 'solo')!.roleId, { provider: 'codex' });
    const created = await service.createAutomaticTask({ userId, projectId, goal: '失败重试' }, runtime);
    finish(created.primarySessionId!, '这不是 JSON', '规划格式错误');
    await settle();
    assert.equal(service.getTaskView(created.taskId).autoConfiguration?.status, 'failed');
    assert.equal(await service.autoRecoverFailedTasks(), 1);
    const replanning = service.getTaskView(created.taskId);
    assert.equal(replanning.autoConfiguration?.status, 'planning');
    finish(replanning.primarySessionId!, JSON.stringify({ mode: 'solo', roleId: solo.roleId, workItems: [] }));
    await settle();
    const executing = service.getTaskView(created.taskId);
    if (executing.primarySessionId && executing.primarySessionId !== replanning.primarySessionId && turns.has(executing.primarySessionId)) {
      finish(executing.primarySessionId, '已完成');
      await settle();
    }
  });
});

test('a role Agent chain advances to the next backup after a worker fails', async () => {
  await withAutomaticFixture(async ({ service, scheduler, runtime, userId, projectId, finish }) => {
    const backendRole = service.listRoles(userId).find((role) => role.presetId === 'backend')!;
    service.updateRole(userId, backendRole.roleId, { provider: 'codex', agents: [
      { provider: 'codex', model: null, credentialId: null, openCodeServerId: null, effort: null, fastMode: false },
      { provider: 'claude', model: null, credentialId: null, openCodeServerId: null, effort: null, fastMode: false },
    ] });
    const saved = service.listRoles(userId).find((role) => role.roleId === backendRole.roleId)!;
    assert.equal(saved.agents?.length, 2);
    assert.equal(saved.agents?.[1].provider, 'claude');
    const boss = service.listRoles(userId).find((role) => role.presetId === 'boss')!;
    const task = await service.createTask({ userId, projectId, goal: '链式降级', roleIds: [boss.roleId] }, runtime);
    const added = service.addRoleToTask(task.taskId, backendRole.roleId, userId);
    const item = added.workItems[0];
    // Read-only keeps the fixture free of a real worktree while still dispatching a worker turn.
    scheduler.updateWorkItem(item.workItemId, { canModifyRepo: false });
    await scheduler.dispatchTask(task.taskId, { maxConcurrency: 1 });
    await settle();
    const running = service.getTaskView(task.taskId).workItems[0];
    assert.ok(running.assigneeSessionId, 'the primary agent starts the worker');
    finish(running.assigneeSessionId!, '执行失败', '额度耗尽');
    await settle();
    assert.equal(service.getTaskView(task.taskId).workItems[0].status, 'failed');
    assert.equal(await service.autoRecoverFailedTasks(), 1);
    const retried = service.getTaskView(task.taskId).workItems[0];
    assert.equal(retried.provider, 'claude');
    finish(retried.assigneeSessionId!, '已在新 Agent 上完成');
    await settle();
  });
});

test('an automatic team recovers the failed worker without restarting its completed planner', async () => {
  await withAutomaticFixture(async ({ service, runtime, userId, projectId, finish }) => {
    service.setDefaultAgent(userId, { agents: [{ provider: 'codex', model: null }, { provider: 'claude', model: null }] });
    const backend = service.listRoles(userId).find((role) => role.presetId === 'backend')!;
    const task = await service.createAutomaticTask({ userId, projectId, goal: '员工失败后续跑' }, runtime);
    finish(task.primarySessionId!, JSON.stringify({ mode: 'team', workItems: [{ key: 'backend', roleId: backend.roleId, title: '实现', canModifyRepo: false }] }));
    await settle();
    const item = service.getTaskView(task.taskId).workItems[0];
    finish(item.assigneeSessionId!, '', 'ECONNRESET');
    await settle();
    assert.equal(service.getTaskView(task.taskId).autoConfiguration?.status, 'failed');
    assert.equal(await service.autoRecoverFailedTasks(runtime), 1);
    const recovered = service.getTaskView(task.taskId);
    assert.equal(recovered.workItems[0].provider, 'claude');
    assert.equal(recovered.workItems[0].runAttempts, 2);
    assert.equal(recovered.primarySessionId, task.primarySessionId);
    assert.equal(recovered.timeline.filter((event) => event.type === 'auto_configuration_started').length, 1);
    assert.equal(recovered.timeline.filter((event) => event.type === 'boss_agent_fallback').length, 0);
    finish(recovered.workItems[0].assigneeSessionId!, '已完成');
    await settle();
  });
});

test('a failed planner switches its actual primary execution before retrying on a backup Agent', async () => {
  await withAutomaticFixture(async ({ service, runtime, userId, projectId, finish, turns }) => {
    service.setDefaultAgent(userId, { agents: [{ provider: 'codex', model: null }, { provider: 'claude', model: null }] });
    const task = await service.createAutomaticTask({ userId, projectId, goal: '负责人备用Agent' }, runtime);
    finish(task.primarySessionId!, '', '额度耗尽');
    await settle();
    assert.equal(await service.autoRecoverFailedTasks(runtime), 1);
    const retry = service.getTaskView(task.taskId);
    assert.equal(retry.provider, 'claude');
    assert.notEqual(retry.primarySessionId, task.primarySessionId);
    assert.ok(turns.has(retry.primarySessionId!));
    assert.equal(retry.timeline.filter((event) => event.type === 'boss_agent_fallback').length, 1);
    const solo = service.listRoles(userId).find((role) => role.kind === 'solo')!;
    finish(retry.primarySessionId!, JSON.stringify({ mode: 'solo', roleId: solo.roleId, workItems: [] }));
    await settle();
    finish(service.getTaskView(task.taskId).primarySessionId!, '完成');
    await settle();
  });
});

test('the owner integrates delivered work without waiting for a manual acceptance click', async () => {
  await withAutomaticFixture(async ({ service, runtime, userId, projectId, turns, finish }) => {
    const backend = service.listRoles(userId).find((role) => role.presetId === 'backend')!;
    const task = await service.createAutomaticTask({ userId, projectId, goal: '自动整合验收' }, runtime);
    finish(task.primarySessionId!, JSON.stringify({ mode: 'team', workItems: [{ key: 'backend', roleId: backend.roleId, title: '实现', canModifyRepo: false }] }));
    await settle();
    const item = service.getTaskView(task.taskId).workItems[0];
    finish(item.assigneeSessionId!, '已完成');
    await settle();
    service.recoveryDue = () => true;
    assert.ok(await service.autoRecoverFailedTasks(runtime) >= 1);
    assert.ok(turns.get(task.primarySessionId!)?.content.includes('员工交付汇总'), 'maintenance starts the owner review automatically');
    finish(task.primarySessionId!, JSON.stringify({ approvedWorkItems: [item.workItemId], rework: [], summary: '通过' }));
    await settle();
    // A read-only delivery finishes at review; no unrelated build command is forced.
    assert.equal(service.getTaskView(task.taskId).status, 'completed');
  });
});

test('a Boss rework request is rerun by recovery with its feedback instead of stalling', async () => {
  await withAutomaticFixture(async ({ service, scheduler, runtime, userId, projectId, turns, finish }) => {
    const backend = service.listRoles(userId).find((role) => role.presetId === 'backend')!;
    const task = await service.createAutomaticTask({ userId, projectId, goal: '返工自动续跑' }, runtime);
    finish(task.primarySessionId!, JSON.stringify({ mode: 'team', workItems: [{ key: 'backend', roleId: backend.roleId, title: '实现', canModifyRepo: false }] }));
    await settle();
    const item = service.getTaskView(task.taskId).workItems[0];
    finish(item.assigneeSessionId!, '已完成');
    await settle();
    service.recoveryDue = () => true;
    await service.autoRecoverFailedTasks(runtime);
    finish(task.primarySessionId!, JSON.stringify({ approvedWorkItems: [], rework: [{ workItemId: item.workItemId, feedback: '补充错误处理' }], summary: '需要返工' }));
    await settle();
    const requested = service.getTaskView(task.taskId).workItems[0];
    assert.equal(requested.status, 'failed');
    assert.equal(await service.autoRecoverFailedTasks(runtime), 1);
    const retried = service.getTaskView(task.taskId).workItems[0];
    assert.equal(retried.status, 'running');
    assert.ok(turns.get(retried.assigneeSessionId!)?.content.includes('补充错误处理'));
    finish(retried.assigneeSessionId!, '已补充错误处理');
    await settle();
    await service.autoRecoverFailedTasks(runtime);
    finish(task.primarySessionId!, JSON.stringify({ approvedWorkItems: [item.workItemId], rework: [], summary: '通过' }));
    await settle();
    // A read-only delivery finishes at review, so no separate validation turn follows.
    assert.equal(service.getTaskView(task.taskId).status, 'completed');
    assert.ok(scheduler.listWorkItemRuns(item.workItemId).length >= 2);
  });
});

test('a busy task leaves a global slot for a queued task instead of starving it', async () => {
  await withAutomaticFixture(async ({ service, scheduler, runtime, userId, projectId, finish }) => {
    const boss = service.listRoles(userId).find((role) => role.kind === 'boss')!;
    const backend = service.listRoles(userId).find((role) => role.presetId === 'backend')!;
    const busyTask = await service.createTask({ userId, projectId, goal: '占满并发的任务', roleIds: [boss.roleId] }, runtime);
    const busy = [1, 2, 3].map((index) => scheduler.createWorkItem(busyTask.taskId, { title: `忙碌工作 ${index}`, roleId: backend.roleId, provider: 'codex', canModifyRepo: false }));
    await scheduler.dispatchTask(busyTask.taskId);
    assert.equal(busy.filter((item) => scheduler.getWorkItem(item.workItemId).status === 'running').length, 2);
    const queuedTask = await service.createTask({ userId, projectId, goal: '排队任务', roleIds: [boss.roleId] }, runtime);
    const queued = scheduler.createWorkItem(queuedTask.taskId, { title: '排队工作', roleId: backend.roleId, provider: 'codex', canModifyRepo: false });
    await scheduler.dispatchTask(queuedTask.taskId);
    assert.equal(scheduler.getWorkItem(queued.workItemId).status, 'pending', 'the global cap is already full');
    finish(scheduler.getWorkItem(busy[0].workItemId).assigneeSessionId!, '完成');
    await settle();
    assert.equal(scheduler.getWorkItem(busy[2].workItemId).status, 'pending', 'the busy task must not refill the freed slot it just released');
    assert.equal(scheduler.getWorkItem(queued.workItemId).status, 'running', 'the queued task claims the freed slot');
    for (let round = 0; round < 4; round += 1) {
      const active = [...scheduler.listWorkItems(busyTask.taskId), scheduler.getWorkItem(queued.workItemId)].filter((item) => item.status === 'running');
      if (!active.length) break;
      for (const item of active) finish(item.assigneeSessionId!, '完成');
      await settle();
    }
  }, { maxConcurrentWorkers: () => 2 });
});

test('the latest plan leaves replaced failures and pending work historical during recovery and dispatch', async () => {
  await withAutomaticFixture(async ({ service, scheduler, runtime, userId, projectId, finish }) => {
    const backend = service.listRoles(userId).find((role) => role.presetId === 'backend')!;
    const task = await service.createAutomaticTask({ userId, projectId, goal: '以新工作单替代失败工作单' }, runtime);
    finish(task.primarySessionId!, JSON.stringify({ mode: 'team', workItems: [{ key: 'old', roleId: backend.roleId, title: '旧实现', canModifyRepo: false }, { key: 'old-next', roleId: backend.roleId, title: '旧后续', dependsOn: ['old'], canModifyRepo: false }] }));
    await settle();
    const old = service.getTaskView(task.taskId).workItems.find((item) => item.title === '旧实现')!;
    finish(old.assigneeSessionId!, '', '旧Agent失败');
    await settle();
    const next = scheduler.createWorkItem(task.taskId, { title: '替代实现', roleId: backend.roleId, provider: 'codex', canModifyRepo: false });
    tasksDb.recordEvent({ taskId: task.taskId, type: 'work_plan_created', payload: { count: 1, workItemIds: [next.workItemId] } });
    assert.equal(await service.autoRecoverFailedTasks(runtime), 1);
    assert.equal(scheduler.getWorkItem(old.workItemId).runAttempts, 1);
    assert.equal(scheduler.getWorkItem(old.workItemId).status, 'failed');
    assert.equal(scheduler.listWorkItems(task.taskId).find((item) => item.title === '旧后续')?.runAttempts, 0);
    const running = scheduler.getWorkItem(next.workItemId);
    assert.equal(running.status, 'running');
    assert.deepEqual(service.getTaskView(task.taskId).workItems.map((item) => item.workItemId), [next.workItemId], 'superseded queues and failures are absent from the live task panel');
    finish(running.assigneeSessionId!, '替代工作已完成');
    await settle();
    assert.notEqual(service.getTaskView(task.taskId).autoConfiguration?.status, 'failed', 'superseded failures do not poison the current task state');
    await scheduler.dispatchTask(task.taskId);
    assert.equal(scheduler.listWorkItems(task.taskId).find((item) => item.title === '旧后续')?.status, 'pending');
  });
});

test('workspace preparation failures hand off to the owner after the retry bound instead of looping', async () => {
  let preparations = 0;
  await withAutomaticFixture(async ({ service, runtime, userId, projectId, finish }) => {
    const backend = service.listRoles(userId).find((role) => role.presetId === 'backend')!;
    const task = await service.createAutomaticTask({ userId, projectId, goal: '工作区准备失败' }, runtime);
    finish(task.primarySessionId!, JSON.stringify({ mode: 'team', workItems: [{ key: 'backend', roleId: backend.roleId, title: '实现' }] }));
    await settle();
    service.recoveryDue = () => true;
    for (let index = 0; index < 6; index += 1) await service.autoRecoverFailedTasks(runtime);
    const item = service.getTaskView(task.taskId).workItems[0];
    assert.equal(item.status, 'failed');
    assert.equal(item.runAttempts, 0);
    assert.equal(preparations, 3);
    assert.equal(service.getTaskView(task.taskId).timeline.filter((event) => event.type === 'boss_agent_fallback').length, 0);
    assert.equal(service.getTaskView(task.taskId).timeline.filter((event) => event.type === 'work_item_coordination_started').length, 1, 'the owner takes over once automatic retries are exhausted');
    finish(task.primarySessionId!, 'BLOCKED: 需要用户确认冲突解决方式');
    await settle();
    const blocked = service.getTaskView(task.taskId);
    assert.ok(blocked.timeline.some((event) => event.type === 'work_item_coordination_blocked'));
    assert.equal(blocked.workItems[0].status, 'failed', 'a decision request does not silently retry');
    assert.equal(preparations, 3);
  }, {
    readProjectBranch: async () => 'main',
    worktrees: { ...worktreeServices, create: async ({ projectPath, branch }) => ({ worktreePath: `${projectPath}-worker`, branch, createdBranch: true }) },
    prepareWorkspace: async () => { preparations += 1; throw new Error('依赖交付冲突'); },
  });
});

test('legacy plan scope uses its creation time and includes older explicit dependencies', async () => {
  await withAutomaticFixture(async ({ service, scheduler, runtime, userId, projectId, finish }) => {
    const boss = service.listRoles(userId).find((role) => role.kind === 'boss')!;
    const task = await service.createTask({ userId, projectId, goal: '旧格式工作单', roleIds: [boss.roleId] }, runtime);
    const unused = scheduler.createWorkItem(task.taskId, { title: '已替代', canModifyRepo: false });
    const dependency = scheduler.createWorkItem(task.taskId, { title: '沿用依赖', canModifyRepo: false });
    const next = scheduler.createWorkItem(task.taskId, { title: '新计划', canModifyRepo: false, dependencies: [dependency.workItemId] });
    const db = getConnection();
    db.prepare('UPDATE work_items SET created_at = ? WHERE work_item_id IN (?, ?)').run('2026-01-01 00:00:00', unused.workItemId, dependency.workItemId);
    db.prepare('UPDATE work_items SET created_at = ? WHERE work_item_id = ?').run('2026-01-02 00:00:00', next.workItemId);
    const eventId = tasksDb.recordEvent({ taskId: task.taskId, type: 'work_plan_created', payload: { count: 1 } });
    db.prepare('UPDATE task_events SET created_at = ? WHERE event_id = ?').run('2026-01-02 00:00:00', eventId);
    assert.deepEqual(scheduler.listWorkItems(task.taskId, { currentPlanOnly: true }).map((item) => item.workItemId).sort(), [dependency.workItemId, next.workItemId].sort());
    await scheduler.dispatchTask(task.taskId);
    assert.equal(scheduler.getWorkItem(unused.workItemId).status, 'pending');
    finish(scheduler.getWorkItem(dependency.workItemId).assigneeSessionId!, '依赖完成');
    await settle();
    finish(scheduler.getWorkItem(next.workItemId).assigneeSessionId!, '新计划完成');
    await settle();
  });
});

test('historical dirty integration failures become one actionable decision and never retry the owner automatically', async () => {
  await withAutomaticFixture(async ({ service, scheduler, runtime, userId, projectId, turns, finish }) => {
    const boss = service.listRoles(userId).find((role) => role.kind === 'boss')!;
    const task = await service.createTask({ userId, projectId, goal: '反馈整合阻塞', roleIds: [boss.roleId] }, runtime);
    const item = scheduler.createWorkItem(task.taskId, { title: '已验收成果', canModifyRepo: false });
    await scheduler.dispatchTask(task.taskId);
    finish(scheduler.getWorkItem(item.workItemId).assigneeSessionId!, '成果完成');
    await settle();
    scheduler.acceptWorkItem(item.workItemId);
    const failureEventId = tasksDb.recordEvent({ taskId: task.taskId, type: 'integration_failed', payload: { error: 'The base worktree (main) has uncommitted changes — commit or stash them first' } });
    tasksDb.recordEvent({ taskId: task.taskId, executionId: task.primarySessionId, type: 'execution_stop_requested', payload: {} });
    tasksDb.recordEvent({ taskId: task.taskId, type: 'scheduler_paused', payload: {} });
    service.recoveryDue = () => true;
    for (let index = 0; index < 4; index += 1) await service.autoRecoverFailedTasks(runtime);
    let view = service.getTaskView(task.taskId);
    const blocked = view.timeline.filter((event) => event.type === 'integration_coordination_blocked');
    assert.equal(blocked.length, 1);
    assert.equal(blocked[0].payload.failureEventId, failureEventId);
    assert.equal(blocked[0].payload.requiresDecision, true);
    assert.equal(blocked[0].payload.code, 'WORKTREE_TARGET_DIRTY');
    assert.ok(String(blocked[0].payload.reason).includes('未提交'));
    assert.ok(blocked[0].payload.impact);
    assert.ok(Array.isArray(blocked[0].payload.suggestedActions));
    assert.equal(turns.has(task.primarySessionId!), false, 'the owner must not commit or stash the dirty shared checkout');
    tasksDb.recordEvent({ taskId: task.taskId, type: 'user_message', payload: { content: '先等等，我看一下' } });
    await service.autoRecoverFailedTasks(runtime);
    view = service.getTaskView(task.taskId);
    assert.equal(view.timeline.filter((event) => event.type === 'integration_coordination_blocked').length, 1);
    assert.equal(view.timeline.filter((event) => event.type === 'integration_reviewing').length, 0);
  }, { readChangedFiles: async () => ' M user-change.ts' });
});

test('decision replies retain owner context, bypass automatic replanning and only unblock after a fresh verified DONE', async () => {
  await withAutomaticFixture(async ({ service, scheduler, runtime, userId, projectId, turns, finish }) => {
    const boss = service.listRoles(userId).find((role) => role.kind === 'boss')!;
    const task = await service.createTask({ userId, projectId, goal: '等待用户决定', roleIds: [boss.roleId] }, runtime);
    const item = scheduler.createWorkItem(task.taskId, { title: '可恢复整合的交付', canModifyRepo: false });
    workItemsDb.updateWorkItemStatus(item.workItemId, 'accepted');
    tasksDb.recordEvent({ taskId: task.taskId, type: 'scheduler_paused', payload: {} });
    const decisionEventId = tasksDb.recordEvent({ taskId: task.taskId, type: 'integration_coordination_blocked', payload: { reason: '主工作区存在用户改动', impact: '最终整合暂停', suggestedActions: ['我会先处理已有改动'], requiresDecision: true } });
    assert.deepEqual(await service.sendMessage(task.taskId, { userId, content: '改动已经处理，请继续整合', decisionEventId, autoAssignRoles: true }, runtime), { started: true, error: null });
    const turn = turns.get(service.getTaskView(task.taskId).primarySessionId!)!;
    assert.ok(turn.content.includes('主工作区存在用户改动'));
    assert.ok(turn.content.includes('改动已经处理，请继续整合'));
    assert.ok(turn.content.includes('不要重新分工'));
    assert.equal(scheduler.isPlanning(task.taskId), false);
    assert.equal(service.getTaskView(task.taskId).timeline.filter((event) => event.type === 'auto_task_created').length, 0);
    finish(service.getTaskView(task.taskId).primarySessionId!, 'DONE: 已确认主工作区干净，可继续系统整合');
    await settle();
    const view = service.getTaskView(task.taskId);
    assert.ok(view.timeline.some((event) => event.type === 'integration_coordination_completed' && event.payload.decisionEventId === decisionEventId));
    assert.equal(view.status, 'active', 'decision completion does not claim that integration or validation passed');
    assert.equal(view.timeline.some((event) => event.type === 'integration_completed'), false);
    await assert.rejects(service.sendMessage(task.taskId, { userId, content: '重复决定', decisionEventId }, runtime), (error) => error instanceof AppError && error.code === 'TASK_DECISION_EXPIRED');
    assert.ok(view.timeline.some((event) => event.type === 'scheduler_configured' && event.payload.decisionEventId === decisionEventId));
    assert.ok(await service.autoRecoverFailedTasks(runtime) >= 1);
    assert.equal(service.getTaskView(task.taskId).status, 'completed', 'the existing integration flow resumes only after the owner verified the user decision');
  }, { readChangedFiles: async () => '' });
});

test('queued decisions preserve identity and BLOCKED replies keep waiting for the user', async () => {
  await withAutomaticFixture(async ({ service, runtime, userId, projectId, finish }) => {
    const boss = service.listRoles(userId).find((role) => role.kind === 'boss')!;
    const task = await service.createTask({ userId, projectId, goal: '暂缓整合', roleIds: [boss.roleId] }, runtime);
    const decisionEventId = tasksDb.recordEvent({ taskId: task.taskId, type: 'integration_coordination_blocked', payload: { reason: '需要决定冲突处理方式', requiresDecision: true } });
    assert.equal((await service.sendMessage(task.taskId, { userId, content: '暂缓，等待我处理', decisionEventId, autoAssignRoles: true, mode: 'queue' }, runtime)).queued, true);
    await settle();
    const queued = service.getTaskView(task.taskId).timeline.find((event) => event.type === 'message_queued')!;
    assert.equal(queued.payload.decisionEventId, decisionEventId);
    assert.equal(queued.payload.autoAssignRoles, false);
    finish(service.getTaskView(task.taskId).primarySessionId!, 'BLOCKED: {"reason":"用户决定暂缓","impact":"整合暂停，成果保留","suggestedActions":["处理后回复继续"]}');
    await settle();
    const blocked = service.getTaskView(task.taskId).timeline.filter((event) => event.type === 'integration_coordination_blocked').at(-1)!;
    assert.equal(blocked.payload.reason, '用户决定暂缓');
    assert.equal(blocked.payload.impact, '整合暂停，成果保留');
    assert.equal(blocked.payload.requiresDecision, true);
  }, { readChangedFiles: async () => '' });
});

test('decisions reject other tasks, superseded requests and invalid identifiers before dispatch', async () => {
  await withAutomaticFixture(async ({ service, runtime, userId, projectId, turns }) => {
    const boss = service.listRoles(userId).find((role) => role.kind === 'boss')!;
    const first = await service.createTask({ userId, projectId, goal: '任务一', roleIds: [boss.roleId] }, runtime);
    const second = await service.createTask({ userId, projectId, goal: '任务二', roleIds: [boss.roleId] }, runtime);
    const decisionEventId = tasksDb.recordEvent({ taskId: first.taskId, type: 'integration_coordination_blocked', payload: { reason: '用户决定' } });
    await assert.rejects(service.sendMessage(second.taskId, { userId, content: '继续', decisionEventId }, runtime), (error) => error instanceof AppError && error.code === 'TASK_DECISION_EXPIRED');
    await assert.rejects(service.sendMessage(first.taskId, { userId, content: '继续', decisionEventId: -1 }, runtime), (error) => error instanceof AppError && error.code === 'INVALID_TASK_DECISION');
    tasksDb.recordEvent({ taskId: first.taskId, type: 'work_plan_created', payload: { workItemIds: [] } });
    await assert.rejects(service.sendMessage(first.taskId, { userId, content: '继续', decisionEventId }, runtime), (error) => error instanceof AppError && error.code === 'TASK_DECISION_EXPIRED');
    assert.equal(turns.size, 0);
  });
});

test('a stale DONE or dirty workspace cannot silently clear a decision', async () => {
  for (const staleReply of [false, true]) {
    await withAutomaticFixture(async ({ service, runtime, userId, projectId, finish }) => {
      const boss = service.listRoles(userId).find((role) => role.kind === 'boss')!;
      const task = await service.createTask({ userId, projectId, goal: '复核阻塞', roleIds: [boss.roleId] }, runtime);
      const decisionEventId = tasksDb.recordEvent({ taskId: task.taskId, type: 'integration_coordination_blocked', payload: { reason: '等待安全整合', requiresDecision: true } });
      if (staleReply) finish(task.primarySessionId!, 'DONE: 旧回复');
      await service.sendMessage(task.taskId, { userId, content: '确认后继续', decisionEventId }, runtime);
      finish(service.getTaskView(task.taskId).primarySessionId!, staleReply ? 'DONE: 旧回复' : 'DONE: 声称处理完成');
      await settle();
      const view = service.getTaskView(task.taskId);
      assert.equal(view.timeline.some((event) => event.type === 'integration_coordination_completed'), false);
      const blocked = view.timeline.filter((event) => event.type === 'integration_coordination_blocked').at(-1)!;
      assert.notEqual(blocked.eventId, decisionEventId);
      assert.equal(blocked.payload.requiresDecision, true);
    }, { readChangedFiles: async () => staleReply ? '' : ' M user-change.ts' });
  }
});

test('stopping the owner during a decision prevents late DONE from restarting work', async () => {
  await withAutomaticFixture(async ({ service, runtime, userId, projectId, finish }) => {
    const boss = service.listRoles(userId).find((role) => role.kind === 'boss')!;
    const task = await service.createTask({ userId, projectId, goal: '停止协调', roleIds: [boss.roleId] }, runtime);
    const decisionEventId = tasksDb.recordEvent({ taskId: task.taskId, type: 'integration_coordination_blocked', payload: { reason: '等待决定', requiresDecision: true } });
    await service.sendMessage(task.taskId, { userId, content: '继续', decisionEventId }, runtime);
    const owner = service.getTaskView(task.taskId).primarySessionId!;
    tasksDb.recordEvent({ taskId: task.taskId, executionId: owner, type: 'execution_stop_requested', payload: {} });
    finish(owner, 'DONE: 已解除阻塞');
    await settle();
    const view = service.getTaskView(task.taskId);
    assert.equal(view.timeline.some((event) => event.type === 'integration_coordination_completed'), false);
    assert.equal(view.timeline.some((event) => event.type === 'integration_completed'), false);
  }, { readChangedFiles: async () => '' });
});

test('a verified work-item decision restarts that item and resumes its paused scheduler', async () => {
  await withAutomaticFixture(async ({ service, scheduler, runtime, userId, projectId, finish }) => {
    const boss = service.listRoles(userId).find((role) => role.kind === 'boss')!;
    const task = await service.createTask({ userId, projectId, goal: '解除员工阻塞', roleIds: [boss.roleId] }, runtime);
    const item = scheduler.createWorkItem(task.taskId, { title: '继续已有工作', canModifyRepo: false });
    workItemsDb.updateWorkItemStatus(item.workItemId, 'failed');
    tasksDb.recordEvent({ taskId: task.taskId, type: 'scheduler_paused', payload: {} });
    const decisionEventId = tasksDb.recordEvent({ taskId: task.taskId, workItemId: item.workItemId, type: 'work_item_coordination_blocked', payload: { reason: '需要用户决定职责范围', requiresDecision: true } });
    await service.sendMessage(task.taskId, { userId, content: '按已确认的范围继续', decisionEventId }, runtime);
    finish(service.getTaskView(task.taskId).primarySessionId!, 'DONE: 已确认职责范围并检查工作区');
    await settle();
    const resumed = scheduler.getWorkItem(item.workItemId);
    assert.equal(resumed.status, 'running', 'the decision coordination lock must not block its own follow-up retry');
    assert.equal(resumed.runAttempts, 1);
    assert.ok(service.getTaskView(task.taskId).timeline.some((event) => event.type === 'work_item_coordination_completed' && event.payload.decisionEventId === decisionEventId));
    finish(resumed.assigneeSessionId!, '完成剩余工作');
    await settle();
  }, { readChangedFiles: async () => '' });
});

test('validation connection failures keep their real phase and correct legacy dirty-workspace attribution', async () => {
  await withAutomaticFixture(async ({ service, scheduler, runtime, userId, projectId, turns }) => {
    const boss = service.listRoles(userId).find((role) => role.kind === 'boss')!;
    const task = await service.createTask({ userId, projectId, goal: '纠正验证错误归因', roleIds: [boss.roleId] }, runtime);
    tasksDb.recordEvent({ taskId: task.taskId, executionId: task.primarySessionId, type: 'integration_verifying', payload: {} });
    const failureEventId = tasksDb.recordEvent({ taskId: task.taskId, executionId: task.primarySessionId, type: 'integration_failed', payload: { error: 'fetch failed' } });
    tasksDb.recordEvent({ taskId: task.taskId, executionId: task.primarySessionId, type: 'integration_coordination_blocked', payload: { failureEventId, code: 'WORKTREE_TARGET_DIRTY', requiresDecision: true, reason: '错误归因：未提交改动' } });
    tasksDb.recordEvent({ taskId: task.taskId, type: 'scheduler_paused', payload: {} });
    await service.autoRecoverFailedTasks(runtime);
    await service.autoRecoverFailedTasks(runtime);
    const decisions = service.getTaskView(task.taskId).timeline.filter((event) => event.type === 'integration_coordination_blocked');
    assert.equal(decisions.length, 2, 'append one corrected decision while retaining the original audit event');
    assert.equal(decisions[1].payload.code, 'INTEGRATION_MONITOR_DISCONNECTED');
    assert.equal(decisions[1].payload.phase, 'validation');
    assert.equal(decisions[1].payload.originalError, 'fetch failed');
    assert.equal(decisions[1].payload.failureEventId, failureEventId);
    assert.equal(turns.size, 0, 'correcting feedback never starts or replays the owner');
    assert.equal((await scheduler.coordinateIntegrationFailure(task.taskId)).started, false);
  }, { readChangedFiles: async () => ' M unrelated-edit.ts' });
});

test('task execution status distinguishes a disconnected monitor from native work and from a newer turn', async () => {
  await withAutomaticFixture(async ({ service, runtime, userId, projectId }) => {
    const boss = service.listRoles(userId).find((role) => role.kind === 'boss')!;
    const task = await service.createTask({ userId, projectId, goal: '区分真实执行和连接状态', roleIds: [boss.roleId] }, runtime);
    const sessionId = task.primarySessionId!;
    tasksDb.recordEvent({ taskId: task.taskId, executionId: sessionId, type: 'execution_started', payload: {} });
    const failureEventId = tasksDb.recordEvent({ taskId: task.taskId, type: 'integration_failed', payload: { error: 'fetch failed', phase: 'validation' } });
    setExternalSessionActivity(sessionId, 'opencode', true);
    try {
      let view = service.getTaskView(task.taskId);
      assert.equal(view.executions.find((execution) => execution.isPrimary)?.status, 'monitoring_disconnected');
      assert.equal(view.isRunning, true, 'native work must not be hidden by its failed monitor');
      setExternalSessionActivity(sessionId, 'opencode', false);
      view = service.getTaskView(task.taskId);
      assert.equal(view.executions.find((execution) => execution.isPrimary)?.status, 'failed');
      assert.equal(view.isRunning, false);
      tasksDb.recordEvent({ taskId: task.taskId, executionId: sessionId, type: 'execution_started', payload: {} });
      setExternalSessionActivity(sessionId, 'opencode', true);
      assert.equal(service.getTaskView(task.taskId).executions.find((execution) => execution.isPrimary)?.status, 'running');
      const staleDecisionId = tasksDb.recordEvent({ taskId: task.taskId, type: 'integration_coordination_blocked', payload: { failureEventId, code: 'WORKTREE_TARGET_DIRTY', requiresDecision: true, reason: '过期的错误归因' } });
      const sequence = service.getTaskView(task.taskId).sequence;
      await service.autoRecoverFailedTasks(runtime);
      assert.equal(service.getTaskView(task.taskId).sequence, sequence, 'reporting must not attach an old failure to a newer active turn');
      const stale = service.getTaskView(task.taskId).timeline.find((event) => event.eventId === staleDecisionId)!;
      assert.equal(stale.payload.superseded, true);
      assert.equal(stale.payload.requiresDecision, false);
      await assert.rejects(service.sendMessage(task.taskId, { userId, content: '不能回复旧问题', decisionEventId: staleDecisionId }, runtime), (error) => error instanceof AppError && error.code === 'TASK_DECISION_EXPIRED');
    } finally { setExternalSessionActivity(sessionId, 'opencode', false); }
  });
});

test('a coordination-owned native start preserves BLOCKED until an actual agent handoff supersedes its failure', async () => {
  await withAutomaticFixture(async ({ service, scheduler, runtime, userId, projectId }) => {
    const boss = service.listRoles(userId).find((role) => role.kind === 'boss')!;
    const task = await service.createTask({ userId, projectId, goal: '区分协调回复与过期问题', roleIds: [boss.roleId] }, runtime);
    const failureEventId = tasksDb.recordEvent({ taskId: task.taskId, executionId: task.primarySessionId, type: 'integration_failed', payload: { error: 'merge conflict' } });
    tasksDb.recordEvent({ taskId: task.taskId, executionId: task.primarySessionId, type: 'integration_coordination_started', payload: {} });
    tasksDb.recordEvent({ taskId: task.taskId, executionId: task.primarySessionId, type: 'execution_started', payload: {} });
    const blocked = tasksDb.recordEvent({ taskId: task.taskId, executionId: task.primarySessionId, type: 'integration_coordination_blocked', payload: { failureEventId, reason: '请决定保留哪版实现', requiresDecision: true } });
    assert.equal(scheduler.getPendingDecision(task.taskId, blocked).eventId, blocked);
    assert.notEqual(service.getTaskView(task.taskId).timeline.find((event) => event.eventId === blocked)?.payload.superseded, true);
    tasksDb.recordEvent({ taskId: task.taskId, type: 'agent_switch', payload: {} });
    const late = tasksDb.recordEvent({ taskId: task.taskId, type: 'integration_coordination_blocked', payload: { failureEventId, reason: '切换后迟写的旧问题', requiresDecision: true } });
    assert.throws(() => scheduler.getPendingDecision(task.taskId, late), (error) => error instanceof AppError && error.code === 'TASK_DECISION_EXPIRED');
    assert.equal(service.getTaskView(task.taskId).timeline.find((event) => event.eventId === late)?.payload.superseded, true);
  });
});
