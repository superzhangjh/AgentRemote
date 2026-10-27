import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { closeConnection, initializeDatabase, projectsDb, sessionsDb, tasksDb, userDb, workItemsDb } from '@/modules/database/index.js';
import { noopOfficeMemoryService } from '@/modules/office-memory/index.js';
import { credentialProfilesService } from '@/modules/providers/index.js';
import { createTasksService } from '@/modules/tasks/tasks.service.js';
import type { ProviderRuntimeGateway } from '@/modules/websocket/index.js';
import { AppError } from '@/shared/utils.js';

const runtime: ProviderRuntimeGateway = { hasRuntime: () => true, run: async () => undefined, abort: async () => true, resolveToolApproval: () => {}, getPendingApprovalsForSession: () => [] };

type AccountQuotaReader = NonNullable<NonNullable<Parameters<typeof createTasksService>[0]>['getAccountQuota']>;

const defaultAccountQuota: AccountQuotaReader = async () => ({ codex: { available: true, planType: null, limits: [{ id: 'codex', name: 'Codex', primary: { usedPercent: 100, windowDurationMins: 300, resetsAt: 2000 }, secondary: { usedPercent: 100, windowDurationMins: 10080, resetsAt: 3000 } }], resetCredits: null }, opencode: { connected: false, providers: [], goAccounts: [] } });

async function withOffice(run: (fixture: { service: ReturnType<typeof createTasksService>; userId: number; projectId: string; directory: string; projectPath: string }) => Promise<void>, accountQuota: AccountQuotaReader = defaultAccountQuota) {
  const previous = process.env.DATABASE_PATH;
  const directory = await mkdtemp(path.join(tmpdir(), 'office-features-'));
  closeConnection();
  process.env.DATABASE_PATH = path.join(directory, 'auth.db');
  await writeFile(process.env.DATABASE_PATH, '');
  await initializeDatabase();
  const userId = Number(userDb.createUser('office-user', 'hash').id);
  const projectPath = path.join(directory, 'project');
  await mkdir(projectPath);
  const projectId = projectsDb.createProjectPath(projectPath, '像素项目').project!.project_id;
  const service = createTasksService({ memory: noopOfficeMemoryService,
    prepareTarget: async (input) => ({ ...input, credentialId: input.credentialId ?? undefined }),
    getSessionTokenUsage: async () => ({ used: 120 }),
    getAccountQuota: accountQuota,
  });
  try { await run({ service, userId, projectId, directory, projectPath }); } finally {
    closeConnection();
    if (previous === undefined) delete process.env.DATABASE_PATH; else process.env.DATABASE_PATH = previous;
    await rm(directory, { recursive: true, force: true });
  }
}

test('unconfigured roles stay empty; metadata changes preserve inheritance and avatar notes', async () => {
  await withOffice(async ({ service, userId, projectId }) => {
    assert.equal(service.getDefaultAgent(userId).provider, null);
    assert.ok(service.listRoles(userId).every((role) => role.provider === null && role.model === null));
    const boss = service.listRoles(userId).find((role) => role.kind === 'boss')!;
    const noted = service.updateRole(userId, boss.roleId, { note: '负责验收', animalId: 'owl' });
    assert.equal(noted.provider, null);
    assert.equal(noted.agentOverride, false);
    await assert.rejects(() => service.createAutomaticTask({ userId, projectId, goal: '修复问题' }, runtime), (error) => error instanceof AppError && error.code === 'TASK_ROLE_AGENT_REQUIRED');
    const unassigned = service.createRole(userId, { provider: null, name: '策划', kind: 'worker', note: '兼职' });
    assert.equal(unassigned.provider, null);
    service.setDefaultAgent(userId, { provider: 'codex' });
    const inherited = service.listRoles(userId).find((role) => role.roleId === boss.roleId)!;
    assert.equal(inherited.note, '负责验收');
    assert.equal(inherited.animalId, 'owl');
    assert.equal(inherited.provider, 'codex');
    service.updateRole(userId, boss.roleId, { provider: 'claude' });
    const reset = service.updateRole(userId, boss.roleId, { useDefaultAgent: true });
    assert.equal(reset.note, '负责验收');
    assert.equal(reset.provider, 'codex');
  });
});

test('following a model is scoped to the actual agent, credential and OpenCode instance', async () => {
  await withOffice(async ({ service, userId }) => {
    const glm = credentialProfilesService.create(userId, { name: 'GLM 模型跟随测试', kind: 'glm', apiKey: 'sk-model-follow-local-only' });
    const deepseek = credentialProfilesService.create(userId, { name: 'DeepSeek 模型跟随测试', kind: 'deepseek', apiKey: 'sk-other-model-local-only' });
    service.setDefaultAgent(userId, { provider: 'opencode', credentialId: glm.credentialId, model: 'glm-4.7' });
    const roles = service.listRoles(userId);
    const bossId = roles.find((role) => role.kind === 'boss')!.roleId;
    const sameId = roles.find((role) => role.presetId === 'backend')!.roleId;
    const pinnedId = roles.find((role) => role.presetId === 'qa')!.roleId;
    const otherId = roles.find((role) => role.kind === 'solo')!.roleId;
    service.updateRole(userId, sameId, { credentialId: glm.credentialId, model: null });
    service.updateRole(userId, pinnedId, { credentialId: glm.credentialId, model: 'glm-4.7' });
    service.updateRole(userId, otherId, { credentialId: deepseek.credentialId, model: null });
    service.updateRole(userId, bossId, { note: '保留默认配置跟随', animalId: 'owl' });
    service.setDefaultAgent(userId, { model: 'glm-5' });
    const byId = (id: string) => service.listRoles(userId).find((role) => role.roleId === id)!;
    assert.equal(byId(sameId).model, null);
    assert.equal(byId(sameId).effectiveModel, 'glm-5');
    assert.equal(byId(pinnedId).model, 'glm-4.7');
    assert.equal(byId(pinnedId).effectiveModel, 'glm-4.7');
    assert.equal(byId(otherId).effectiveModel, 'deepseek-chat');
    assert.equal(byId(bossId).agentOverride, false);
    assert.equal(byId(bossId).model, 'glm-5');
    assert.equal(byId(bossId).note, '保留默认配置跟随');
    assert.equal(byId(bossId).animalId, 'owl');

    service.setDefaultAgent(userId, { credentialId: null, openCodeServerId: 'instance-a', model: 'native-old' });
    service.updateRole(userId, sameId, { credentialId: null, openCodeServerId: 'instance-a', model: null });
    service.updateRole(userId, otherId, { credentialId: null, openCodeServerId: 'instance-b', model: null });
    service.setDefaultAgent(userId, { model: 'native-new' });
    assert.equal(byId(sameId).effectiveModel, 'native-new');
    assert.equal(byId(otherId).effectiveModel, null, 'another instance must use its own model default');
    service.setDefaultAgent(userId, { openCodeServerId: null, model: 'first-reachable-model' });
    service.updateRole(userId, sameId, { openCodeServerId: 'default' });
    assert.equal(byId(sameId).effectiveModel, null, 'null chooses the first reachable instance, not the literal default ID');
    service.updateRole(userId, sameId, { openCodeServerId: null });
    assert.equal(byId(sameId).effectiveModel, 'first-reachable-model');
    service.updateRole(userId, otherId, { provider: 'claude', model: null });
    assert.equal(byId(otherId).effectiveModel, null, 'another provider must not inherit the OpenCode model');
    const custom = service.createRole(userId, { provider: 'claude', name: '自定义分析', kind: 'worker' });
    assert.equal(custom.model, null);
    assert.equal(custom.effectiveModel, null);
  });
});

test('new office task preparation consumes the effective preference without rewriting templates or old snapshots', async () => {
  await withOffice(async ({ service, userId, projectId, projectPath }) => {
    service.setDefaultAgent(userId, { provider: 'codex', model: 'old-default' });
    const roles = service.listRoles(userId);
    const boss = service.updateRole(userId, roles.find((role) => role.kind === 'boss')!.roleId, { provider: 'codex', model: null });
    const worker = service.updateRole(userId, roles.find((role) => role.presetId === 'backend')!.roleId, { provider: 'codex', model: null });
    const pinned = service.updateRole(userId, roles.find((role) => role.presetId === 'qa')!.roleId, { provider: 'codex', model: 'pinned-model' });
    const prepared: Array<{ provider: string; model?: string }> = [];
    let sequence = 0;
    const executionService = createTasksService({ memory: noopOfficeMemoryService,
      prepareTarget: async (input) => { prepared.push(input); return { ...input, credentialId: input.credentialId ?? undefined, model: input.model ?? `${input.provider}-own-default` }; },
      createExecutionSession: async (input) => {
        const sessionId = `follow-office-${++sequence}`;
        sessionsDb.createAppSession(sessionId, input.provider, projectPath, input.title);
        tasksDb.assignSessionToTask(sessionId, input.taskId, input.role ?? 'main');
        return { sessionId, provider: input.provider, projectPath, sessionName: input.title, model: input.model };
      },
    });
    const old = await executionService.createTask({ userId, projectId, goal: '旧工作单', roleIds: [boss.roleId, worker.roleId, pinned.roleId] }, runtime);
    service.setDefaultAgent(userId, { model: 'new-default' });
    const current = await executionService.createTask({ userId, projectId, goal: '新工作单', roleIds: [boss.roleId, worker.roleId, pinned.roleId] }, runtime);
    assert.equal(current.executions[0].model, 'new-default');
    assert.equal(current.workItems.find((item) => item.roleId === worker.roleId)?.model, 'new-default');
    assert.equal(current.workItems.find((item) => item.roleId === pinned.roleId)?.model, 'pinned-model');
    assert.equal(executionService.getTaskView(old.taskId).executions[0].model, 'old-default');
    assert.equal(executionService.getTaskView(old.taskId).selectedRoles.find((role) => role.roleId === worker.roleId)?.model, 'old-default');
    assert.equal(service.listRoles(userId).find((role) => role.roleId === worker.roleId)?.model, null);
    assert.ok(prepared.some((input) => input.model === 'new-default'));
    const other = await executionService.createTask({ userId, projectId, goal: '其他Agent', roleIds: [boss.roleId], leadAgent: { provider: 'claude' } }, runtime);
    assert.equal(other.executions[0].model, 'claude-own-default');
  });
});

test('role details attribute usage per project, derive real recovery, and pipeline names every node owner', async () => {
  await withOffice(async ({ service, userId, projectId, projectPath }) => {
    service.setDefaultAgent(userId, { provider: 'codex' });
    const boss = service.listRoles(userId).find((role) => role.kind === 'boss')!;
    const qa = service.updateRole(userId, service.listRoles(userId).find((role) => role.presetId === 'qa')!.roleId, { note: '检查回归', animalId: 'penguin' });
    sessionsDb.createAppSession('detail-main', 'codex', projectPath, '主角色');
    tasksDb.createTask({ taskId: 'detail-task', userId, projectPath, primarySessionId: 'detail-main', provider: 'codex', origin: 'office', selectedRoles: [boss, qa] });
    tasksDb.assignSessionToTask('detail-main', 'detail-task', 'main');
    tasksDb.recordEvent({ taskId: 'detail-task', type: 'work_plan_created' });
    workItemsDb.createWorkItem({ workItemId: 'node-1', taskId: 'detail-task', roleId: qa.roleId, title: '回归测试', canModifyRepo: false });
    workItemsDb.startRun({ runId: 'test-run', workItemId: 'node-1', sessionId: null, provider: 'codex' });
    workItemsDb.finishRun({ runId: 'test-run', status: 'completed', tokensUsed: 345 });
    workItemsDb.updateWorkItemStatus('node-1', 'delivered');
    const detail = await service.getRoleDetail(userId, qa.roleId);
    assert.equal(detail.role.note, '检查回归');
    assert.equal(detail.projects[0].projectId, projectId);
    assert.equal(detail.projects[0].tokensUsed, 345);
    assert.equal(detail.totalTokensUsed, 345);
    assert.equal(detail.usageUnknown, false);
    assert.equal(detail.quota.state, 'exhausted');
    assert.equal(detail.quota.recoveryAt, 3000);
    assert.equal((await service.getRoleDetail(userId, boss.roleId)).totalTokensUsed, 120);
    const pipeline = service.getTaskView('detail-task').pipeline;
    assert.equal(pipeline.totalNodes, 2);
    assert.equal(pipeline.completedNodes, 1);
    assert.deepEqual(pipeline.currentNodeIds, ['integration']);
    assert.equal(pipeline.nodes[0].animalId, 'penguin');
    assert.equal(pipeline.nodes[0].note, '检查回归');
    assert.deepEqual(pipeline.nodes[1].dependencies, ['node-1']);
  });
});

test('an OpenCode role on the default instance reads the host Go quota without a Go model', async () => {
  await withOffice(async ({ service, userId, projectPath }) => {
    const boss = service.updateRole(userId, service.listRoles(userId).find((role) => role.kind === 'boss')!.roleId, { provider: 'opencode', model: null });
    sessionsDb.createAppSession('go-main', 'opencode', projectPath, '负责人');
    tasksDb.createTask({ taskId: 'go-task', userId, projectPath, primarySessionId: 'go-main', provider: 'opencode', origin: 'office', selectedRoles: [boss] });
    tasksDb.assignSessionToTask('go-main', 'go-task', 'main');

    const detail = await service.getRoleDetail(userId, boss.roleId);
    assert.equal(detail.quota.source, 'opencode');
    assert.equal(detail.quota.fatiguePercent, 60);
    assert.equal(detail.quota.state, 'ready');

    // A pinned local service still spends the same host account.
    service.updateRole(userId, boss.roleId, { openCodeServerId: 'service:agentremote-cli' });
    assert.equal((await service.getRoleDetail(userId, boss.roleId)).quota.state, 'ready');
  }, async () => ({
    codex: { available: false, limits: [], resetCredits: null },
    opencode: { connected: true, providers: ['opencode-go'], goAccounts: [{ label: 'OpenCode · AgentRemote CLI', status: 'available', windows: [{ id: 'rolling', usedPercent: 60, resetsAt: 4000 }] }] },
  }));
});

test('two connected Go accounts leave the role quota unknown', async () => {
  await withOffice(async ({ service, userId, projectPath }) => {
    const boss = service.updateRole(userId, service.listRoles(userId).find((role) => role.kind === 'boss')!.roleId, { provider: 'opencode' });
    sessionsDb.createAppSession('two-main', 'opencode', projectPath, '负责人');
    tasksDb.createTask({ taskId: 'two-task', userId, projectPath, primarySessionId: 'two-main', provider: 'opencode', origin: 'office', selectedRoles: [boss] });
    tasksDb.assignSessionToTask('two-main', 'two-task', 'main');
    assert.equal((await service.getRoleDetail(userId, boss.roleId)).quota.state, 'unknown');
  }, async () => ({
    codex: { available: false, limits: [], resetCredits: null },
    opencode: { connected: true, providers: ['opencode-go'], goAccounts: [
      { label: 'OpenCode · Desktop', status: 'available', windows: [{ id: 'rolling', usedPercent: 20, resetsAt: 1000 }] },
      { label: 'OpenCode · AgentRemote CLI', status: 'available', windows: [{ id: 'rolling', usedPercent: 60, resetsAt: 2000 }] },
    ] },
  }));
});

test('task CRUD checks active workers and keeps independent session history after delete', async () => {
  await withOffice(async ({ service, userId, projectPath }) => {
    sessionsDb.createAppSession('crud-main', 'codex', projectPath, '历史会话');
    tasksDb.createTask({ taskId: 'crud-task', userId, projectPath, primarySessionId: 'crud-main', origin: 'office' });
    tasksDb.assignSessionToTask('crud-main', 'crud-task', 'main');
    workItemsDb.createWorkItem({ workItemId: 'crud-node', taskId: 'crud-task' });
    workItemsDb.updateWorkItemStatus('crud-node', 'running');
    await assert.rejects(() => service.deleteTask('crud-task'), (error) => error instanceof AppError && error.code === 'TASK_STILL_RUNNING');
    assert.throws(() => service.updateTask('crud-task', { goal: '新的目标' }), (error) => error instanceof AppError && error.code === 'TASK_STILL_RUNNING');
    workItemsDb.updateWorkItemStatus('crud-node', 'cancelled');
    const edited = service.updateTask('crud-task', { title: '新任务名', goal: '新的目标', revision: 0 });
    assert.equal(edited.goal, '新的目标');
    assert.throws(() => service.updateTask('crud-task', { title: '旧版本', revision: 0 }), (error) => error instanceof AppError && error.code === 'TASK_REVISION_CONFLICT');
    assert.deepEqual(await service.deleteTask('crud-task'), { deleted: true });
    assert.equal(tasksDb.getTaskById('crud-task'), null);
    assert.equal(workItemsDb.getWorkItem('crud-node'), null);
    assert.ok(sessionsDb.getSessionById('crud-main'));
    assert.equal(sessionsDb.getSessionById('crud-main')?.task_id, null);
  });
});

test('API key roles validate owners, pass credentials to execution, and permit explicit worker removal', async () => {
  await withOffice(async ({ service, userId, projectId, projectPath }) => {
    const profile = credentialProfilesService.create(userId, { name: '独立模型', kind: 'deepseek', apiKey: 'sk-fake-key-for-local-test' });
    const otherUserId = Number(userDb.createUser('credential-other', 'hash').id);
    const foreign = credentialProfilesService.create(otherUserId, { name: '其他用户', kind: 'deepseek', apiKey: 'sk-other-key-for-local-test' });
    const soloId = service.listRoles(userId).find((role) => role.kind === 'solo')!.roleId;
    assert.throws(() => service.updateRole(userId, soloId, { credentialId: foreign.credentialId }), (error) => error instanceof AppError && error.statusCode === 404);
    service.updateRole(userId, soloId, { credentialId: profile.credentialId, note: '独立 API' });
    const targets: Array<{ credentialId?: string | null; userId?: number | string; projectPath?: string }> = [];
    const executionService = createTasksService({ memory: noopOfficeMemoryService,
      prepareTarget: async (input) => { targets.push(input); return { provider: input.provider, model: 'credential-model', openCodeServerId: `credential:${profile.credentialId}`, credentialId: input.credentialId ?? undefined }; },
      createExecutionSession: async (input) => {
        sessionsDb.createAppSession('api-role-main', input.provider, input.projectPath, input.title);
        sessionsDb.pinOpenCodeServer('api-role-main', input.openCodeServerId!);
        tasksDb.assignSessionToTask('api-role-main', input.taskId, input.role ?? 'main');
        return { sessionId: 'api-role-main', provider: input.provider, projectPath: input.projectPath, sessionName: input.title, model: input.model };
      },
    });
    const task = await executionService.createTask({ userId, projectId, goal: '使用独立密钥', roleIds: [soloId] }, runtime);
    assert.equal(targets[0].credentialId, profile.credentialId);
    assert.equal(targets[0].userId, userId);
    assert.equal(targets[0].projectPath, projectPath);
    assert.equal(task.selectedRoles[0].model, 'credential-model');
    assert.equal(task.executions[0].credentialId, profile.credentialId);
    tasksDb.createTask({ taskId: 'credential-worker-task', userId, projectPath, selectedRoles: task.selectedRoles.map((role) => ({ ...role, kind: 'worker' })), origin: 'office' });
    // Work items below use a persisted template snapshot; no provider turn starts.
    workItemsDb.createWorkItem({ workItemId: 'credential-worker', taskId: 'credential-worker-task', roleId: soloId, provider: 'opencode' });
    const scheduler = (await import('@/modules/tasks/work-items.module.js')).workItemsService;
    assert.equal(scheduler.getWorkItem('credential-worker').credentialId, profile.credentialId);
    scheduler.updateWorkItem('credential-worker', { credentialId: null, title: '改用已登录 Agent' });
    assert.equal(scheduler.getWorkItem('credential-worker').credentialId, null);
  });
});

test('role fatigue uses the selected API profile quota and never the host balance', async () => {
  await withOffice(async ({ service, userId }) => {
    const profile = credentialProfilesService.create(userId, { name: 'Go 套餐', kind: 'opencode-go', apiKey: 'sk-fake-quota-local-only' });
    const roleId = service.listRoles(userId).find((role) => role.kind === 'solo')!.roleId;
    service.updateRole(userId, roleId, { credentialId: profile.credentialId });
    const lookup = createTasksService({ memory: noopOfficeMemoryService,
      getAccountQuota: async () => { throw new Error('profile must never read host quota'); },
      getCredentialQuota: async (owner, id) => {
        assert.equal(owner, userId);
        assert.equal(id, profile.credentialId);
        return { status: 'available', windows: [{ id: 'rolling', usedPercent: 85, resetsAt: 4000 }] };
      },
    });
    const detail = await lookup.getRoleDetail(userId, roleId);
    assert.equal(detail.quota.source, 'api_key');
    assert.equal(detail.quota.fatiguePercent, 85);
    assert.equal(detail.quota.state, 'tired');
    assert.equal(detail.quota.recoveryAt, 4000);
  });
});

test('per-agent requirements scope to global or one project and reject unknown roles', async () => {
  await withOffice(async ({ service, userId, projectId }) => {
    const boss = service.listRoles(userId).find((role) => role.kind === 'boss')!;
    const worker = service.listRoles(userId).find((role) => role.presetId === 'backend')!;
    const global = service.createRequirement(userId, { roleId: worker.roleId, projectId: null, trigger: '总是', content: '始终用中文回答' });
    const scoped = service.createRequirement(userId, { roleId: worker.roleId, projectId, content: '执行完操作后重启 CloudCLI 服务' });
    assert.equal(global.projectId, null);
    assert.equal(global.trigger, '总是');
    assert.equal(scoped.projectId, projectId);
    assert.equal(service.listRequirements(userId, worker.roleId).length, 2);
    assert.equal(service.listRequirements(userId, boss.roleId).length, 0);
    assert.deepEqual(service.requirementsForRun(userId, worker.roleId, projectId).map((entry) => entry.content), ['始终用中文回答', '执行完操作后重启 CloudCLI 服务']);
    assert.deepEqual(service.requirementsForRun(userId, worker.roleId, 'another-project').map((entry) => entry.content), ['始终用中文回答']);
    service.updateRequirement(userId, scoped.requirementId, { enabled: false });
    assert.deepEqual(service.requirementsForRun(userId, worker.roleId, projectId).map((entry) => entry.content), ['始终用中文回答']);
    const otherUserId = Number(userDb.createUser('requirement-other', 'hash').id);
    assert.equal(service.listRequirements(otherUserId, worker.roleId).length, 0);
    assert.throws(() => service.createRequirement(userId, { roleId: 'missing-role', content: 'x' }), (error) => error instanceof AppError && error.code === 'TASK_ROLE_NOT_FOUND');
    assert.throws(() => service.createRequirement(userId, { roleId: worker.roleId, content: '   ' }), (error) => error instanceof AppError && error.code === 'INVALID_AGENT_REQUIREMENT');
    assert.deepEqual(service.deleteRequirement(userId, global.requirementId), { deleted: true });
    assert.equal(service.listRequirements(userId, worker.roleId).length, 1);
  });
});

test('task Skill excludes secrets and enforces path, symlink, and overwrite boundaries', async () => {
  await withOffice(async ({ service, userId, projectPath, directory }) => {
    tasksDb.createTask({ taskId: 'skill-task', userId, projectPath, origin: 'office', title: '验证流程', goal: 'api_key=private-value Bearer secret-value sk-123456789012345678901234' });
    const preview = service.getTaskSkill('skill-task', 'repeat-check');
    assert.ok(preview.content.startsWith('---\nname: repeat-check\ndescription:'));
    assert.ok(!preview.content.includes('private-value'));
    assert.ok(!preview.content.includes('secret-value'));
    assert.ok(!preview.content.includes('sk-123456'));
    assert.throws(() => service.getTaskSkill('skill-task', '../../escape'), (error) => error instanceof AppError && error.code === 'INVALID_SKILL_NAME');
    const saved = await service.saveTaskSkill('skill-task', 'repeat-check');
    assert.equal(await readFile(saved.path, 'utf8'), preview.content);
    await assert.rejects(() => service.saveTaskSkill('skill-task', 'repeat-check'), (error) => error instanceof AppError && error.code === 'SKILL_ALREADY_EXISTS');
    await rm(path.join(projectPath, '.agents'), { recursive: true, force: true });
    const outside = path.join(directory, 'outside');
    await mkdir(outside);
    await symlink(outside, path.join(projectPath, '.agents'));
    await assert.rejects(() => service.saveTaskSkill('skill-task', 'escape-check'), (error) => error instanceof AppError && error.code === 'SKILL_PATH_INVALID');
  });
});
