import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import express, { type NextFunction, type Request, type Response } from 'express';

import { closeConnection, getConnection, initializeDatabase, sessionsDb, userDb, projectsDb, tasksDb } from '@/modules/database/index.js';
import { noopOfficeMemoryService } from '@/modules/office-memory/index.js';
import { createTasksRouter } from '@/modules/tasks/tasks.routes.js';
import { createTasksService } from '@/modules/tasks/tasks.service.js';
const tasksService = createTasksService({ memory: noopOfficeMemoryService, prepareTarget: async (input) => ({ ...input, credentialId: input.credentialId ?? undefined }) });
import { createWorkItemsService } from '@/modules/tasks/services/work-items.service.js';
import { workItemsService } from '@/modules/tasks/work-items.module.js';
import type { ProviderRuntimeGateway } from '@/modules/websocket/index.js';
import { AppError, createCompleteMessage } from '@/shared/utils.js';
import { getGlobalImageAssetsDir } from '@/shared/image-attachments.js';

/**
 * Runtime stub: emit the terminal completion used by real runtimes so a
 * successful detached handoff is not mistaken for a silent failed turn.
 */
const fakeRuntime: ProviderRuntimeGateway = {
  hasRuntime: () => true,
  run: async (provider, _command, _options, writer) => { writer.send(createCompleteMessage({ provider, exitCode: 0 })); },
  abort: async () => true,
  resolveToolApproval: () => {},
  getPendingApprovalsForSession: () => [],
};

test('message controls and cosmetic role fields validate before execution and preserve appearance', async () => {
  await withTasksServer(async (baseUrl) => {
    const headers = { 'x-test-user': 'yes', 'Content-Type': 'application/json' };
    const createdRole = await fetch(`${baseUrl}/api/tasks/roles`, { method: 'POST', headers, body: JSON.stringify({ presetId: 'solo', provider: 'codex', accessory: 'leader', level: 3 }) });
    assert.equal(createdRole.status, 201);
    const role = (await createdRole.json() as { data: { roleId: string; accessory: string; level: number } }).data;
    assert.equal(role.accessory, 'leader');
    assert.equal(role.level, 3);
    assert.equal((await fetch(`${baseUrl}/api/tasks/roles/${role.roleId}`, { method: 'PATCH', headers, body: JSON.stringify({ accessory: 'typo' }) })).status, 400);
    assert.equal((await fetch(`${baseUrl}/api/tasks/roles/${role.roleId}`, { method: 'PATCH', headers, body: JSON.stringify({ level: '3' }) })).status, 400);
    sessionsDb.createAppSession('controls-session', 'opencode', '/tmp/controls-task', '控制');
    const task = tasksService.ensureTaskForSession('controls-session');
    for (const controls of [{ mode: 'interrupt' }, { autoAssignRoles: 'false' }, { decisionEventId: 0 }, { decisionEventId: '1' }, { decisionEventId: 1.5 }]) {
      const response = await fetch(`${baseUrl}/api/tasks/${task.task_id}/message`, { method: 'POST', headers, body: JSON.stringify({ content: '不得执行', ...controls }) });
      assert.equal(response.status, 400);
    }
    assert.equal(tasksDb.listEvents(task.task_id).some((event) => event.type === 'user_message'), false);
  });
});

/**
 * Serves the task router behind a stub auth middleware that only attaches a
 * user when the request carries the test header, so both the authenticated and
 * unauthenticated paths can be exercised.
 */
async function withTasksServer(run: (baseUrl: string) => Promise<void>, service = tasksService, memory?: NonNullable<Parameters<typeof createTasksRouter>[0]['memory']>): Promise<void> {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const tempDirectory = await mkdtemp(path.join(os.tmpdir(), 'tasks-routes-'));

  closeConnection();
  process.env.DATABASE_PATH = path.join(tempDirectory, 'auth.db');
  await writeFile(process.env.DATABASE_PATH!, '');
  await initializeDatabase();
  const user = userDb.createUser('route-tasks', 'hash');
  const otherUser = userDb.createUser('route-other', 'hash');

  const app = express().use(express.json());
  app.use('/api/tasks', (req: Request, _res: Response, next: NextFunction) => {
    if (req.header('x-test-user') === 'yes') {
      (req as Request & { user?: { id: number } }).user = { id: Number(user.id) };
    }
    if (req.header('x-test-user') === 'other') (req as Request & { user?: { id: number } }).user = { id: Number(otherUser.id) };
    next();
  }, createTasksRouter({ service, workItems: workItemsService, runtime: fakeRuntime, memory }));
  app.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (error instanceof AppError) {
      res.status(error.statusCode).json({ success: false, error: { code: error.code, message: error.message } });
      return;
    }
    res.status(500).json({ success: false, error: { code: 'INTERNAL_ERROR' } });
  });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');

  try {
    const address = server.address() as AddressInfo;
    await run(`http://127.0.0.1:${address.port}`);
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
    closeConnection();
    if (previousDatabasePath === undefined) {
      delete process.env.DATABASE_PATH;
    } else {
      process.env.DATABASE_PATH = previousDatabasePath;
    }
    await rm(tempDirectory, { recursive: true, force: true });
  }
}

test('task routes resolve a session to its task and validate switch requests', async () => {
  await withTasksServer(async (baseUrl) => {
    const projectPath = path.join(os.tmpdir(), 'tasks-routes-project');
    sessionsDb.createAppSession('route-source', 'claude', projectPath, '路由任务');

    const bySession = await fetch(`${baseUrl}/api/tasks/by-session/route-source`, {
      headers: { 'x-test-user': 'yes' },
    });
    assert.equal(bySession.status, 200);
    const bySessionBody = (await bySession.json()) as { data: { taskId: string } };
    const taskId = bySessionBody.data.taskId;
    assert.ok(taskId);

    const list = await fetch(`${baseUrl}/api/tasks`, { headers: { 'x-test-user': 'yes' } });
    assert.equal(list.status, 200);

    // An unknown provider is a transport error, not a switch.
    const badProvider = await fetch(`${baseUrl}/api/tasks/${taskId}/switch`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-test-user': 'yes' },
      body: JSON.stringify({ provider: 'nope' }),
    });
    assert.equal(badProvider.status, 400);

    // Switching to the current provider is refused by the service.
    const sameProvider = await fetch(`${baseUrl}/api/tasks/${taskId}/switch`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-test-user': 'yes' },
      body: JSON.stringify({ provider: 'claude' }),
    });
    assert.equal(sameProvider.status, 409);

    // Without an authenticated user the switch is rejected.
    const unauthenticated = await fetch(`${baseUrl}/api/tasks/${taskId}/switch`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ provider: 'codex' }),
    });
    assert.equal(unauthenticated.status, 401);

    const switched = await fetch(`${baseUrl}/api/tasks/${taskId}/switch`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-test-user': 'yes' },
      body: JSON.stringify({ provider: 'codex' }),
    });
    assert.equal(switched.status, 201);
    const switchedBody = (await switched.json()) as {
      data: { taskId: string; sessionId: string; provider: string; reused: boolean };
    };
    assert.equal(switchedBody.data.taskId, taskId);
    assert.equal(switchedBody.data.provider, 'codex');
    assert.equal(switchedBody.data.reused, false);

    const detail = await fetch(`${baseUrl}/api/tasks/${taskId}`, {
      headers: { 'x-test-user': 'yes' },
    });
    const detailBody = (await detail.json()) as {
      data: { executions: unknown[]; primarySessionId: string };
    };
    assert.equal(detailBody.data.executions.length, 2);
    assert.equal(detailBody.data.primarySessionId, switchedBody.data.sessionId);

    // Let the detached handoff turn settle before the database closes.
    await new Promise((resolve) => setTimeout(resolve, 100));
  });
});


test('task APIs create project-scoped tasks, enforce ownership and archive without losing history', async () => {
  await withTasksServer(async (baseUrl) => {
    const first = projectsDb.createProjectPath('/tmp/office-project-a', '同名项目').project!;
    const second = projectsDb.createProjectPath('/tmp/office-project-b', '同名项目').project!;
    const headers = { 'content-type': 'application/json', 'x-test-user': 'yes' };
    const create = async (projectId: string) => {
      const response = await fetch(`${baseUrl}/api/tasks`, { method: 'POST', headers, body: JSON.stringify({ projectId, goal: '完成接口', provider: 'codex' }) });
      assert.equal(response.status, 201);
      return (await response.json() as { data: { taskId: string; projectId: string; primarySessionId: string } }).data;
    };
    const a = await create(first.project_id);
    const b = await create(second.project_id);
    assert.notEqual(a.taskId, b.taskId);
    const filtered = await fetch(`${baseUrl}/api/tasks?projectId=${first.project_id}`, { headers });
    assert.deepEqual((await filtered.json() as { data: Array<{ taskId: string }> }).data.map((item) => item.taskId), [a.taskId]);
    assert.equal((await fetch(`${baseUrl}/api/tasks/${a.taskId}`, { headers: { 'x-test-user': 'other' } })).status, 404);
    assert.equal((await fetch(`${baseUrl}/api/tasks`)).status, 401);
    const archived = await fetch(`${baseUrl}/api/tasks/${a.taskId}`, { method: 'PATCH', headers, body: JSON.stringify({ status: 'archived' }) });
    assert.equal(archived.status, 200);
    const blocked = await fetch(`${baseUrl}/api/tasks/${a.taskId}/work-items`, { method: 'POST', headers, body: JSON.stringify({ title: '员工工作' }) });
    assert.equal(blocked.status, 409);
    const restore = await fetch(`${baseUrl}/api/tasks/${a.taskId}`, { method: 'PATCH', headers, body: JSON.stringify({ status: 'active' }) });
    assert.equal(restore.status, 200);
    assert.equal((await restore.json() as { data: { primarySessionId: string } }).data.primarySessionId, a.primarySessionId);
    assert.equal((await fetch(`${baseUrl}/api/tasks/${a.taskId}/events?afterSequence=-1`, { headers })).status, 400);
    assert.equal((await fetch(`${baseUrl}/api/tasks/${a.taskId}`, { method: 'PATCH', headers, body: JSON.stringify({ title: '', goal: '目标' }) })).status, 400);
    assert.equal((await fetch(`${baseUrl}/api/tasks/${a.taskId}`, { method: 'DELETE', headers: { ...headers, 'x-test-user': 'other' } })).status, 404);
    assert.equal((await fetch(`${baseUrl}/api/tasks/${a.taskId}`, { method: 'DELETE', headers })).status, 200);
    assert.equal((await fetch(`${baseUrl}/api/tasks/${a.taskId}`, { headers })).status, 404);
    assert.ok(sessionsDb.getSessionById(a.primarySessionId));
  });
});

test('work-item routes reject cross-task dependencies and malformed planning fields', async () => {
  await withTasksServer(async (baseUrl) => {
    const headers = { 'content-type': 'application/json', 'x-test-user': 'yes' };
    sessionsDb.createAppSession('scope-a', 'codex', '/tmp/scope-a', 'A');
    sessionsDb.createAppSession('scope-b', 'codex', '/tmp/scope-b', 'B');
    const a = tasksService.ensureTaskForSession('scope-a');
    const b = tasksService.ensureTaskForSession('scope-b');
    const created = await fetch(`${baseUrl}/api/tasks/${a.task_id}/work-items`, { method: 'POST', headers, body: JSON.stringify({ title: 'A 工作' }) });
    const item = (await created.json() as { data: { workItemId: string } }).data;
    const invalid = await fetch(`${baseUrl}/api/tasks/${b.task_id}/work-items`, { method: 'POST', headers, body: JSON.stringify({ title: '错误依赖', dependencies: [item.workItemId] }) });
    assert.equal(invalid.status, 400);
    const invalidTypes = await fetch(`${baseUrl}/api/tasks/${a.task_id}/work-items`, { method: 'POST', headers, body: JSON.stringify({ title: '非法字段', canModifyRepo: 'false', dependencies: [42] }) });
    assert.equal(invalidTypes.status, 400);
    const edit = await fetch(`${baseUrl}/api/tasks/work-items/${item.workItemId}`, { method: 'PATCH', headers, body: JSON.stringify({ title: '修改职责', goal: '补充目标', canModifyRepo: false }) });
    assert.equal(edit.status, 200);
    assert.equal((await edit.json() as { data: { title: string } }).data.title, '修改职责');
    assert.equal((await fetch(`${baseUrl}/api/tasks/work-items/${item.workItemId}`, { headers: { 'x-test-user': 'other' } })).status, 404);
  });
});

test('global role templates work across projects, protect owners and preserve task snapshots', async () => {
  await withTasksServer(async (baseUrl) => {
    const a = projectsDb.createProjectPath('/tmp/roles-project-a', '角色项目 A').project!;
    const b = projectsDb.createProjectPath('/tmp/roles-project-b', '角色项目 B').project!;
    const headers = { 'content-type': 'application/json', 'x-test-user': 'yes' };
    const role = async (projectId: string, name: string, kind: string) => {
      const response = await fetch(`${baseUrl}/api/tasks/roles`, { method: 'POST', headers, body: JSON.stringify({ projectId, name, kind, responsibility: `${name} 的职责`, provider: 'codex' }) });
      assert.equal(response.status, 201);
      return (await response.json() as { data: { roleId: string } }).data.roleId;
    };
    const boss = await role(a.project_id, '负责人', 'boss');
    const engineer = await role(a.project_id, '工程师', 'worker');
    const outsider = await role(b.project_id, '外部工程师', 'worker');
    assert.equal((await fetch(`${baseUrl}/api/tasks/roles?projectId=${a.project_id}`, { headers })).status, 200);
    const crossProject = await fetch(`${baseUrl}/api/tasks`, { method: 'POST', headers, body: JSON.stringify({ projectId: b.project_id, goal: '跨项目交付', roleIds: [boss, outsider] }) });
    assert.equal(crossProject.status, 201);
    assert.equal((await fetch(`${baseUrl}/api/tasks/roles`, { headers: { 'x-test-user': 'other' } }).then((response) => response.json()) as { data: Array<{ builtin?: boolean }> }).data.filter((role) => !role.builtin).length, 0);
    assert.equal((await fetch(`${baseUrl}/api/tasks`, { method: 'POST', headers: { ...headers, 'x-test-user': 'other' }, body: JSON.stringify({ projectId: b.project_id, goal: '借用角色', roleIds: [boss] }) })).status, 400);
    const created = await fetch(`${baseUrl}/api/tasks`, { method: 'POST', headers, body: JSON.stringify({ projectId: a.project_id, goal: '交付产品', roleIds: [boss, engineer] }) });
    assert.equal(created.status, 201);
    const task = (await created.json() as { data: { taskId: string; selectedRoles: Array<{ name: string }>; workItems: Array<{ roleId: string; title: string; status: string }> } }).data;
    assert.deepEqual(task.selectedRoles.map((entry) => entry.name), ['负责人', '工程师']);
    assert.deepEqual(task.workItems.map((item) => [item.roleId, item.title, item.status]), [[engineer, '工程师', 'pending']]);
    sessionsDb.createAppSession('legacy-office-filter', 'codex', a.project_path, '旧对话');
    const legacyTask = tasksService.ensureTaskForSession('legacy-office-filter');
    const officeList = await fetch(`${baseUrl}/api/tasks?projectId=${a.project_id}`, { headers });
    assert.deepEqual((await officeList.json() as { data: Array<{ taskId: string }> }).data.map((entry) => entry.taskId), [task.taskId]);
    assert.equal((await fetch(`${baseUrl}/api/tasks/by-session/legacy-office-filter`, { headers }).then((response) => response.json()) as { data: { taskId: string } }).data.taskId, legacyTask.task_id);
    const edited = await fetch(`${baseUrl}/api/tasks/roles/${engineer}`, { method: 'PATCH', headers, body: JSON.stringify({ name: '高级工程师' }) });
    assert.equal(edited.status, 200);
    assert.equal((await fetch(`${baseUrl}/api/tasks/roles/${engineer}`, { method: 'DELETE', headers })).status, 200);
    const detail = await fetch(`${baseUrl}/api/tasks/${task.taskId}`, { headers });
    const snapshot = (await detail.json() as { data: { selectedRoles: Array<{ name: string }>; workItems: Array<{ title: string }> } }).data;
    assert.deepEqual(snapshot.selectedRoles.map((entry) => entry.name), ['负责人', '工程师']);
    assert.equal(snapshot.workItems[0].title, '工程师');
    assert.equal((await fetch(`${baseUrl}/api/tasks/roles?projectId=${b.project_id}`, { headers }).then((response) => response.json()) as { data: Array<{ builtin?: boolean }> }).data.filter((role) => !role.builtin).length, 2);

    const solo = await role(a.project_id, '牛马', 'solo');
    const soloTaskResponse = await fetch(`${baseUrl}/api/tasks`, { method: 'POST', headers, body: JSON.stringify({ projectId: a.project_id, goal: '独立完成', roleIds: [solo] }) });
    assert.equal(soloTaskResponse.status, 201);
    const soloTask = (await soloTaskResponse.json() as { data: { taskId: string; workItems: unknown[] } }).data;
    assert.equal(soloTask.workItems.length, 0);
    assert.equal((await fetch(`${baseUrl}/api/tasks/${soloTask.taskId}/work-items`, { method: 'POST', headers, body: JSON.stringify({ title: '不应派工' }) })).status, 409);
    assert.equal((await fetch(`${baseUrl}/api/tasks`, { method: 'POST', headers, body: JSON.stringify({ projectId: a.project_id, goal: '非法混用', roleIds: [solo, engineer] }) })).status, 400);
  });
});

test('role presets expose animal catalog and Codex effort and fast mode reach the run', async () => {
  await withTasksServer(async (baseUrl) => {
    const project = projectsDb.createProjectPath('/tmp/role-preset-run', '预设角色项目').project!;
    const headers = { 'content-type': 'application/json', 'x-test-user': 'yes' };
    const catalog = (await fetch(`${baseUrl}/api/tasks/role-presets`, { headers }).then((response) => response.json())) as { data: { roles: Array<{ id: string }>; animals: Array<{ id: string }> } };
    assert.ok(catalog.data.roles.length >= 12);
    assert.ok(catalog.data.animals.length >= 30);
    const roleResponse = await fetch(`${baseUrl}/api/tasks/roles`, { method: 'POST', headers, body: JSON.stringify({ presetId: 'solo', provider: 'codex', effort: 'high', fastMode: true, animalId: 'otter' }) });
    assert.equal(roleResponse.status, 201);
    const role = (await roleResponse.json() as { data: { roleId: string; animalId: string; effort: string; fastMode: boolean } }).data;
    assert.equal(role.animalId, 'otter');
    assert.equal(role.effort, 'high');
    assert.equal(role.fastMode, true);
    assert.equal((await fetch(`${baseUrl}/api/tasks/roles`, { method: 'POST', headers, body: JSON.stringify({ presetId: 'solo', provider: 'opencode', fastMode: true }) })).status, 400);
    const created = await fetch(`${baseUrl}/api/tasks`, { method: 'POST', headers, body: JSON.stringify({ projectId: project.project_id, goal: '写一个页面', roleIds: [role.roleId] }) });
    assert.equal(created.status, 201);
    const task = (await created.json() as { data: { taskId: string; selectedRoles: Array<{ effort: string; fastMode: boolean }> } }).data;
    assert.equal(task.selectedRoles[0].effort, 'high');
    const commands: Array<{ options: Record<string, unknown> }> = [];
    const originalRun = fakeRuntime.run;
    fakeRuntime.run = async (provider, _command, options, writer) => { commands.push({ options }); writer.send(createCompleteMessage({ provider, exitCode: 0 })); };
    try {
      const sent = await fetch(`${baseUrl}/api/tasks/${task.taskId}/message`, { method: 'POST', headers, body: JSON.stringify({ content: '开始工作' }) });
      assert.equal(sent.status, 200);
      await new Promise((resolve) => setTimeout(resolve, 50));
      assert.equal(commands.length, 1);
      assert.equal(commands[0].options.effort, 'high');
      assert.equal(commands[0].options.fastMode, true);
    } finally {
      fakeRuntime.run = originalRun;
    }
  });
});

test('existing project roles migrate into the global list without rewriting saved tasks', async () => {
  await withTasksServer(async (baseUrl) => {
    const project = projectsDb.createProjectPath('/tmp/pre-global-role', '旧角色项目').project!;
    const db = getConnection();
    db.exec('DROP TABLE task_roles');
    db.exec("CREATE TABLE task_roles (role_id TEXT PRIMARY KEY NOT NULL, project_id TEXT NOT NULL, name TEXT NOT NULL, responsibility TEXT NOT NULL DEFAULT '', kind TEXT NOT NULL, provider TEXT NOT NULL, model TEXT, open_code_server_id TEXT, created_at DATETIME DEFAULT CURRENT_TIMESTAMP, updated_at DATETIME DEFAULT CURRENT_TIMESTAMP)");
    db.prepare("INSERT INTO task_roles (role_id, project_id, name, responsibility, kind, provider) VALUES (?, ?, '旧设计师', '负责设计', 'worker', 'codex')").run('legacy-role', project.project_id);
    await initializeDatabase();
    const headers = { 'x-test-user': 'yes' };
    const roles = (await fetch(`${baseUrl}/api/tasks/roles`, { headers }).then((response) => response.json())) as { data: Array<{ roleId: string; animalId: string; fastMode: boolean; builtin?: boolean }> };
    const legacy = roles.data.filter((role) => !role.builtin);
    assert.deepEqual(legacy.map((role) => role.roleId), ['legacy-role']);
    assert.equal(legacy[0].animalId, 'cat');
    assert.equal(legacy[0].fastMode, false);
    assert.equal((await fetch(`${baseUrl}/api/tasks/roles`, { headers: { 'x-test-user': 'other' } }).then((response) => response.json()) as { data: Array<{ builtin?: boolean }> }).data.filter((role) => !role.builtin).length, 0);
  });
});

test('migration recognizes office tasks created before the origin column existed', async () => {
  await withTasksServer(async (baseUrl) => {
    const project = projectsDb.createProjectPath('/tmp/pre-origin-office', '早期办公室').project!;
    tasksDb.createTask({ taskId: 'early-office', projectPath: project.project_path, title: '早期办公室任务', goal: '已有目标', provider: 'codex' });
    tasksDb.recordEvent({ taskId: 'early-office', type: 'task_created', payload: { title: '早期办公室任务', goal: '已有目标' } });
    tasksDb.createTask({ taskId: 'early-legacy', projectPath: project.project_path, title: '历史对话', provider: 'codex' });
    tasksDb.recordEvent({ taskId: 'early-legacy', type: 'task_created', payload: { title: '历史对话' } });
    await initializeDatabase();
    const response = await fetch(`${baseUrl}/api/tasks?projectId=${project.project_id}`, { headers: { 'x-test-user': 'yes' } });
    assert.equal(response.status, 200);
    assert.deepEqual((await response.json() as { data: Array<{ taskId: string }> }).data.map((task) => task.taskId), ['early-office']);
  });
});

test('solo responsibility reaches the first agent turn only once', async () => {
  await withTasksServer(async (baseUrl) => {
    const project = projectsDb.createProjectPath('/tmp/solo-role-context', '单人项目').project!;
    const headers = { 'content-type': 'application/json', 'x-test-user': 'yes' };
    const commands: string[] = [];
    const originalRun = fakeRuntime.run;
    fakeRuntime.run = async (provider, command, _options, writer) => { commands.push(command); writer.send(createCompleteMessage({ provider, exitCode: 0 })); };
    try {
      const roleResponse = await fetch(`${baseUrl}/api/tasks/roles`, { method: 'POST', headers, body: JSON.stringify({ projectId: project.project_id, name: '牛马', kind: 'solo', responsibility: '独立设计开发测试', provider: 'codex' }) });
      const roleId = (await roleResponse.json() as { data: { roleId: string } }).data.roleId;
      const create = await fetch(`${baseUrl}/api/tasks`, { method: 'POST', headers, body: JSON.stringify({ projectId: project.project_id, goal: '做一个页面', roleIds: [roleId] }) });
      const taskId = (await create.json() as { data: { taskId: string } }).data.taskId;
      for (const content of ['先设计', '再测试']) {
        const response = await fetch(`${baseUrl}/api/tasks/${taskId}/message`, { method: 'POST', headers, body: JSON.stringify({ content }) });
        assert.equal(response.status, 200);
        await new Promise((resolve) => setTimeout(resolve, 60));
      }
      assert.equal(commands.length, 2);
      assert.match(commands[0], /独立设计开发测试/);
      assert.match(commands[0], /先设计/);
      assert.equal(commands[1], '再测试');
    } finally {
      fakeRuntime.run = originalRun;
    }
  });
});


test('role defaults and built-in overrides are validated, inherited and scoped by user', async () => {
  await withTasksServer(async (baseUrl) => {
    const headers = { 'content-type': 'application/json', 'x-test-user': 'yes' };
    const defaults = await fetch(`${baseUrl}/api/tasks/default-agent`, { headers });
    assert.equal(defaults.status, 200);
    assert.equal((await defaults.json() as { data: { provider: string } }).data.provider, null);
    const initialRoles = (await fetch(`${baseUrl}/api/tasks/roles`, { headers }).then((response) => response.json()) as { data: Array<{ roleId: string; provider: string | null; agentOverride: boolean }> }).data;
    assert.ok(initialRoles.every((role) => role.provider === null));
    const bossId = initialRoles[0].roleId;
    const noted = await fetch(`${baseUrl}/api/tasks/roles/${bossId}`, { method: 'PATCH', headers, body: JSON.stringify({ note: '安排验收', animalId: 'owl' }) });
    assert.equal(noted.status, 200);
    assert.equal((await noted.json() as { data: { agentOverride: boolean } }).data.agentOverride, false);
    const roleDetail = await fetch(`${baseUrl}/api/tasks/roles/${bossId}`, { headers });
    const roleData = (await roleDetail.json() as { data: { role: { note: string }; quota: { fatiguePercent: number | null }; projects: unknown[] } }).data;
    assert.equal(roleData.role.note, '安排验收');
    assert.equal(roleData.quota.fatiguePercent, null);
    assert.equal(roleData.projects.length, 0);
    assert.equal((await fetch(`${baseUrl}/api/tasks/roles/${bossId}`, { headers: { ...headers, 'x-test-user': 'other' } })).status, 404);
    assert.equal((await fetch(`${baseUrl}/api/tasks/default-agent`, { method: 'PATCH', headers, body: JSON.stringify({ provider: 'codex', model: 'configured-model', effort: 'high', fastMode: true }) })).status, 200);
    const roles = (await fetch(`${baseUrl}/api/tasks/roles`, { headers }).then((response) => response.json()) as { data: Array<{ roleId: string; builtin: boolean; presetId: string; model: string; agentOverride: boolean }> }).data;
    assert.equal(roles.length, 16);
    assert.ok(roles.every((role) => role.builtin && role.model === 'configured-model' && !role.agentOverride));
    const frontend = roles.find((role) => role.presetId === 'frontend')!;
    assert.equal((await fetch(`${baseUrl}/api/tasks/roles/${frontend.roleId}`, { method: 'PATCH', headers, body: JSON.stringify({ provider: 'claude', fastMode: false, model: 'role-specific' }) })).status, 200);
    assert.equal((await fetch(`${baseUrl}/api/tasks/roles/${frontend.roleId}`, { method: 'PATCH', headers: { ...headers, 'x-test-user': 'other' }, body: JSON.stringify({ provider: 'codex' }) })).status, 404);
    const reset = await fetch(`${baseUrl}/api/tasks/roles/${frontend.roleId}`, { method: 'PATCH', headers, body: JSON.stringify({ useDefaultAgent: true }) });
    assert.equal(reset.status, 200);
    assert.equal((await reset.json() as { data: { model: string } }).data.model, 'configured-model');
    const invalidFast = await fetch(`${baseUrl}/api/tasks/default-agent`, { method: 'PATCH', headers, body: JSON.stringify({ provider: 'opencode', fastMode: true }) });
    assert.equal(invalidFast.status, 400);
    const defaultLimits = await fetch(`${baseUrl}/api/tasks/default-agent`, { method: 'PATCH', headers, body: JSON.stringify({ workCoreCount: 2, maxConcurrency: 6 }) });
    assert.equal(defaultLimits.status, 200);
    const limitsData = (await defaultLimits.json() as { data: { workCoreCount: number; maxConcurrency: number } }).data;
    assert.equal(limitsData.workCoreCount, 2);
    assert.equal(limitsData.maxConcurrency, 6);
    const inheritedLimits = (await fetch(`${baseUrl}/api/tasks/roles`, { headers }).then((response) => response.json()) as { data: Array<{ builtin: boolean; workCoreCount: number; maxConcurrency: number }> }).data;
    assert.ok(inheritedLimits.filter((role) => role.builtin).every((role) => role.workCoreCount === 2 && role.maxConcurrency === 6));
    const invalidLimits = await fetch(`${baseUrl}/api/tasks/default-agent`, { method: 'PATCH', headers, body: JSON.stringify({ workCoreCount: 7, maxConcurrency: 3 }) });
    assert.equal(invalidLimits.status, 400);
    const overriddenLimits = await fetch(`${baseUrl}/api/tasks/roles/${frontend.roleId}`, { method: 'PATCH', headers, body: JSON.stringify({ workCoreCount: 3, maxConcurrency: 5 }) });
    assert.equal(overriddenLimits.status, 200);
    const ownLimits = (await overriddenLimits.json() as { data: { workCoreCount: number; maxConcurrency: number; agentOverride: boolean } }).data;
    assert.equal(ownLimits.agentOverride, true);
    assert.equal(ownLimits.workCoreCount, 3);
    assert.equal(ownLimits.maxConcurrency, 5);
    const restoredLimits = await fetch(`${baseUrl}/api/tasks/roles/${frontend.roleId}`, { method: 'PATCH', headers, body: JSON.stringify({ useDefaultAgent: true }) });
    const restoredData = (await restoredLimits.json() as { data: { workCoreCount: number; maxConcurrency: number } }).data;
    assert.equal(restoredData.workCoreCount, 2);
    assert.equal(restoredData.maxConcurrency, 6);
    const custom = await fetch(`${baseUrl}/api/tasks/roles`, { method: 'POST', headers, body: JSON.stringify({ presetId: null, name: '自定义员工', kind: 'worker', responsibility: '自定义工作职责' }) });
    assert.equal(custom.status, 201);
    const customData = (await custom.json() as { data: { model: string | null; effectiveModel: string | null } }).data;
    assert.equal(customData.model, null);
    assert.equal(customData.effectiveModel, 'configured-model');
  });
});

test('role discipline priorities validate, default from presets and reach active task snapshots', async () => {
  await withTasksServer(async (baseUrl) => {
    const headers = { 'content-type': 'application/json', 'x-test-user': 'yes' };
    assert.equal((await fetch(`${baseUrl}/api/tasks/default-agent`, { method: 'PATCH', headers, body: JSON.stringify({ provider: 'codex', model: 'discipline-model' }) })).status, 200);
    const roles = (await fetch(`${baseUrl}/api/tasks/roles`, { headers }).then((response) => response.json()) as { data: Array<{ roleId: string; presetId: string | null; kind: string; disciplines: string[] }> }).data;
    const boss = roles.find((role) => role.kind === 'boss')!;
    const backend = roles.find((role) => role.presetId === 'backend')!;
    assert.deepEqual(backend.disciplines, ['implement', 'diagnose', 'verify'], 'built-in jobs expose their preset order');
    const project = projectsDb.createProjectPath('/tmp/discipline-project', '职能项目').project!;
    const taskResponse = await fetch(`${baseUrl}/api/tasks`, { method: 'POST', headers, body: JSON.stringify({ projectId: project.project_id, goal: '实现并排查接口', roleIds: [boss.roleId, backend.roleId] }) });
    assert.equal(taskResponse.status, 201);

    const saved = await fetch(`${baseUrl}/api/tasks/roles/${backend.roleId}`, { method: 'PATCH', headers, body: JSON.stringify({ disciplines: ['diagnose', 'implement'] }) });
    assert.equal(saved.status, 200);
    assert.deepEqual((await saved.json() as { data: { disciplines: string[] } }).data.disciplines, ['diagnose', 'implement']);
    assert.deepEqual((await fetch(`${baseUrl}/api/tasks/roles`, { headers }).then((response) => response.json()) as { data: Array<{ roleId: string; disciplines: string[] }> }).data.find((role) => role.roleId === backend.roleId)?.disciplines, ['diagnose', 'implement']);
    const taskId = (await taskResponse.json() as { data: { taskId: string } }).data.taskId;
    const snapshot = (await fetch(`${baseUrl}/api/tasks/${taskId}`, { headers }).then((response) => response.json()) as { data: { selectedRoles: Array<{ roleId: string; disciplines: string[] }> } }).data;
    assert.deepEqual(snapshot.selectedRoles.find((role) => role.roleId === backend.roleId)?.disciplines, ['diagnose', 'implement'], 'active task snapshots follow the edit');

    for (const disciplines of [['typo'], ['design', 'design'], ['design', 'implement', 'diagnose', 'verify', 'review', 'research']]) {
      const invalid = await fetch(`${baseUrl}/api/tasks/roles/${backend.roleId}`, { method: 'PATCH', headers, body: JSON.stringify({ disciplines }) });
      assert.equal(invalid.status, 400, `${disciplines.join('/')} must be rejected`);
    }
    const custom = await fetch(`${baseUrl}/api/tasks/roles`, { method: 'POST', headers, body: JSON.stringify({ presetId: null, name: '排障专员', kind: 'worker', responsibility: '定位并修复缺陷', provider: 'codex', disciplines: ['diagnose', 'verify'] }) });
    assert.equal(custom.status, 201);
    assert.deepEqual((await custom.json() as { data: { disciplines: string[] } }).data.disciplines, ['diagnose', 'verify']);
    assert.deepEqual((await fetch(`${baseUrl}/api/tasks/${taskId}`, { headers }).then((response) => response.json()) as { data: { selectedRoles: Array<{ roleId: string; disciplines: string[] }> } }).data.selectedRoles.find((role) => role.roleId === backend.roleId)?.disciplines, ['diagnose', 'implement'], 'rejected or unrelated edits cannot rewrite the snapshot');
  });
});

test('task Skill endpoints export a redacted document and protect task ownership', async () => {
  await withTasksServer(async (baseUrl) => {
    const headers = { 'content-type': 'application/json', 'x-test-user': 'yes' };
    const project = projectsDb.createProjectPath('/tmp/skill-route-project', 'Skill 项目').project!;
    const create = await fetch(`${baseUrl}/api/tasks`, { method: 'POST', headers, body: JSON.stringify({ projectId: project.project_id, goal: 'api_key=must-not-export 重复验证流程', provider: 'codex' }) });
    const taskId = (await create.json() as { data: { taskId: string } }).data.taskId;
    const preview = await fetch(`${baseUrl}/api/tasks/${taskId}/skill`, { headers });
    assert.equal(preview.status, 200);
    assert.ok(!(await preview.text()).includes('must-not-export'));
    const download = await fetch(`${baseUrl}/api/tasks/${taskId}/skill/download`, { headers });
    assert.equal(download.status, 200);
    assert.equal(download.headers.get('content-disposition'), 'attachment; filename="SKILL.md"');
    assert.ok((await download.text()).startsWith('---\nname:'));
    assert.equal((await fetch(`${baseUrl}/api/tasks/${taskId}/skill/download`, { headers: { ...headers, 'x-test-user': 'other' } })).status, 404);
    assert.equal((await fetch(`${baseUrl}/api/tasks/${taskId}/skill`, { method: 'POST', headers, body: JSON.stringify({ name: '../../bad' }) })).status, 400);
  });
});

test('automatic task API requires only a project and goal and exposes retryable model failures', async () => {
  const scheduler = createWorkItemsService({ memory: noopOfficeMemoryService, runtime: fakeRuntime, dispatchTurn: async () => ({ started: false, error: 'TEST_PLANNER_FAILED' }) });
  const service = createTasksService({ memory: noopOfficeMemoryService, prepareTarget: async (input) => ({ ...input, credentialId: input.credentialId ?? undefined }), workItems: scheduler });
  await withTasksServer(async (baseUrl) => {
    const headers = { 'content-type': 'application/json', 'x-test-user': 'yes' };
    const project = projectsDb.createProjectPath('/tmp/automatic-route-project', '自动任务').project!;
    assert.equal((await fetch(`${baseUrl}/api/tasks/auto`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ projectId: project.project_id, goal: '分析需求' }) })).status, 401);
    assert.equal((await fetch(`${baseUrl}/api/tasks/auto`, { method: 'POST', headers, body: JSON.stringify({ projectId: project.project_id, goal: '' }) })).status, 400);
    await fetch(`${baseUrl}/api/tasks/default-agent`, { method: 'PATCH', headers, body: JSON.stringify({ provider: 'codex' }) });
    const response = await fetch(`${baseUrl}/api/tasks/auto`, { method: 'POST', headers, body: JSON.stringify({ projectId: project.project_id, goal: '分析需求' }) });
    assert.equal(response.status, 201);
    const task = (await response.json() as { data: { taskId: string } }).data;
    await new Promise((resolve) => setImmediate(resolve));
    const detail = await fetch(`${baseUrl}/api/tasks/${task.taskId}`, { headers });
    assert.equal((await detail.json() as { data: { autoConfiguration: { status: string; error: string } } }).data.autoConfiguration.error, 'TEST_PLANNER_FAILED');
    assert.equal((await fetch(`${baseUrl}/api/tasks/${task.taskId}/auto/retry`, { method: 'POST', headers: { ...headers, 'x-test-user': 'other' }, body: '{}' })).status, 404);
    assert.equal((await fetch(`${baseUrl}/api/tasks/${task.taskId}/auto/retry`, { method: 'POST', headers, body: '{}' })).status, 200);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(service.getTaskView(task.taskId).autoConfiguration?.status, 'failed');
  }, service);
});

test('automatic-task and task-message HTTP routes support attachment-only input and reject arbitrary file paths', async () => {
  const root = getGlobalImageAssetsDir();
  await mkdir(root, { recursive: true });
  const uploadPath = path.join(root, `route-attachment-${randomUUID()}.txt`);
  await writeFile(uploadPath, 'spec');
  const attachments = [{ path: uploadPath, name: '需求.txt', mimeType: 'text/plain' }];
  const scheduler = createWorkItemsService({ memory: noopOfficeMemoryService, runtime: fakeRuntime, dispatchTurn: async () => ({ started: false, error: 'TEST_PLANNER_FAILED' }) });
  const service = createTasksService({ memory: noopOfficeMemoryService, prepareTarget: async (input) => ({ ...input, credentialId: input.credentialId ?? undefined }), workItems: scheduler });
  try {
    await withTasksServer(async (baseUrl) => {
      const headers = { 'content-type': 'application/json', 'x-test-user': 'yes' };
      const project = projectsDb.createProjectPath('/tmp/attachment-route-project', '附件任务').project!;
      await fetch(`${baseUrl}/api/tasks/default-agent`, { method: 'PATCH', headers, body: JSON.stringify({ provider: 'codex' }) });
      const invalid = await fetch(`${baseUrl}/api/tasks/auto`, { method: 'POST', headers, body: JSON.stringify({ projectId: project.project_id, goal: '泄漏路径', attachments: [{ path: '/etc/passwd' }] }) });
      assert.equal(invalid.status, 400);
      assert.equal((await invalid.json() as { error: { code: string } }).error.code, 'INVALID_TASK_ATTACHMENTS');
      const created = await fetch(`${baseUrl}/api/tasks/auto`, { method: 'POST', headers, body: JSON.stringify({ projectId: project.project_id, goal: '', attachments }) });
      assert.equal(created.status, 201);
      const task = (await created.json() as { data: { taskId: string; goal: string } }).data;
      assert.equal(task.goal, '请分析附件并完成相关任务。');
      await new Promise((resolve) => setImmediate(resolve));
      const sent = await fetch(`${baseUrl}/api/tasks/${task.taskId}/message`, { method: 'POST', headers, body: JSON.stringify({ content: '', attachments }) });
      assert.equal(sent.status, 200);
      await new Promise((resolve) => setImmediate(resolve));
      assert.deepEqual(service.getTaskView(task.taskId).timeline.find((event) => event.type === 'user_message')?.payload.attachments, attachments);
      const rejected = await fetch(`${baseUrl}/api/tasks/${task.taskId}/message`, { method: 'POST', headers, body: JSON.stringify({ content: '拒绝读取', attachments: [{ path: '../secrets' }] }) });
      assert.equal(rejected.status, 400);
    }, service);
  } finally { await rm(uploadPath, { force: true }); }
});

test('requirement routes create, scope, patch and delete without task ownership', async () => {
  await withTasksServer(async (baseUrl) => {
    const headers = { 'content-type': 'application/json', 'x-test-user': 'yes' };
    const roles = ((await (await fetch(`${baseUrl}/api/tasks/roles`, { headers: { 'x-test-user': 'yes' } })).json()) as { data: Array<{ roleId: string; presetId: string | null }> }).data;
    const worker = roles.find((role) => role.presetId === 'backend')!;
    const created = await fetch(`${baseUrl}/api/tasks/requirements`, { method: 'POST', headers, body: JSON.stringify({ roleId: worker.roleId, projectId: null, trigger: '总是', content: '始终用中文回答' }) });
    assert.equal(created.status, 201);
    const requirement = ((await created.json()) as { data: { requirementId: string; projectId: string | null; trigger: string } }).data;
    assert.equal(requirement.projectId, null);
    assert.equal(requirement.trigger, '总是');
    const list = await fetch(`${baseUrl}/api/tasks/requirements?roleId=${encodeURIComponent(worker.roleId)}`, { headers: { 'x-test-user': 'yes' } });
    assert.equal(list.status, 200);
    assert.equal(((await list.json()) as { data: unknown[] }).data.length, 1);
    const foreign = await fetch(`${baseUrl}/api/tasks/requirements?roleId=${encodeURIComponent(worker.roleId)}`, { headers: { 'x-test-user': 'other' } });
    assert.equal(((await foreign.json()) as { data: unknown[] }).data.length, 0);
    const patched = await fetch(`${baseUrl}/api/tasks/requirements/${requirement.requirementId}`, { method: 'PATCH', headers, body: JSON.stringify({ enabled: false }) });
    assert.equal(patched.status, 200);
    assert.equal(((await patched.json()) as { data: { enabled: boolean } }).data.enabled, false);
    const empty = await fetch(`${baseUrl}/api/tasks/requirements`, { method: 'POST', headers, body: JSON.stringify({ roleId: worker.roleId, content: '   ' }) });
    assert.equal(empty.status, 400);
    const removed = await fetch(`${baseUrl}/api/tasks/requirements/${requirement.requirementId}`, { method: 'DELETE', headers: { 'x-test-user': 'yes' } });
    assert.equal(removed.status, 200);
  });
});

test('work-record and memory-settings routes expose the office memory service with ownership', async () => {
  const records: Array<{ taskId: string; tags: string[]; userId: number | null }> = [];
  let customVaultPath: string | null = null;
  const memoryStub = {
    listRecords: (input: { taskId?: string | null; projectPath?: string | null; tag?: string | null; limit?: number } = {}) =>
      records.filter((record) => !input.taskId || record.taskId === input.taskId).map((record, index) => ({
        recordId: `record-${index}`, taskId: record.taskId, workItemId: null, employeeName: '测试工程师',
        provider: 'codex' as const, title: '记录', summary: '摘要', files: null, tests: null, tags: record.tags,
        projectPath: null, vaultPath: null, aiMemoryMirror: null, tokensUsed: 0, createdAt: '2026-01-01T00:00:00',
      })),
    listTags: (input: { taskId?: string | null; projectPath?: string | null; userId?: number | null } = {}) => {
      const counts = new Map<string, number>();
      for (const record of records.filter((entry) => !input.taskId || entry.taskId === input.taskId)) {
        for (const tag of record.tags) counts.set(tag, (counts.get(tag) ?? 0) + 1);
      }
      return [...counts.entries()].map(([tag, count]) => ({ tag, count, manualPath: null }));
    },
    getSettings: async () => ({ vaultPath: customVaultPath, vaultConfigured: customVaultPath !== null, vaultWritable: customVaultPath !== null, aiMemory: { serverUrl: null, reachable: false } }),
    setVaultPath: async (_userId: number, vaultPath: string | null) => {
      customVaultPath = vaultPath;
      return { vaultPath, vaultConfigured: vaultPath !== null, vaultWritable: vaultPath !== null, aiMemory: { serverUrl: null, reachable: false } };
    },
  };
  await withTasksServer(async (baseUrl) => {
    const headers = { 'x-test-user': 'yes', 'Content-Type': 'application/json' };
    records.push({ taskId: 'task-1', tags: ['登录流程', '后端服务'], userId: 1 });
    records.push({ taskId: 'task-2', tags: ['登录流程'], userId: 1 });

    const all = await fetch(`${baseUrl}/api/tasks/work-records`, { headers: { 'x-test-user': 'yes' } });
    assert.equal(all.status, 200);
    assert.equal(((await all.json()) as { data: { records: unknown[] } }).data.records.length, 2);

    const scoped = await fetch(`${baseUrl}/api/tasks/work-records?taskId=task-1&tag=${encodeURIComponent('后端服务')}`, { headers: { 'x-test-user': 'yes' } });
    assert.equal(((await scoped.json()) as { data: { records: unknown[] } }).data.records.length, 1);

    const tagged = await fetch(`${baseUrl}/api/tasks/work-records/tags?taskId=task-1`, { headers: { 'x-test-user': 'yes' } });
    const tagsBody = (await tagged.json()) as { data: { tags: Array<{ tag: string; count: number }> } };
    assert.deepEqual(tagsBody.data.tags, [{ tag: '登录流程', count: 1, manualPath: null }, { tag: '后端服务', count: 1, manualPath: null }]);

    const settings = await fetch(`${baseUrl}/api/tasks/memory-settings`, { headers: { 'x-test-user': 'yes' } });
    assert.equal(((await settings.json()) as { data: { vaultPath: null } }).data.vaultPath, null);

    const updated = await fetch(`${baseUrl}/api/tasks/memory-settings`, { method: 'PATCH', headers, body: JSON.stringify({ vaultPath: '/Users/demo/Vault' }) });
    assert.equal(((await updated.json()) as { data: { vaultPath: string; vaultConfigured: boolean } }).data.vaultConfigured, true);

    const cleared = await fetch(`${baseUrl}/api/tasks/memory-settings`, { method: 'PATCH', headers, body: JSON.stringify({ vaultPath: null }) });
    assert.equal(((await cleared.json()) as { data: { vaultConfigured: boolean } }).data.vaultConfigured, false);
  }, tasksService, memoryStub);
});

test('queue release rejects a malformed queue event id', async () => {
  await withTasksServer(async (baseUrl) => {
    sessionsDb.createAppSession('queue-release-session', 'codex', '/tmp/queue-release', '队列释放');
    const task = tasksService.ensureTaskForSession('queue-release-session');
    const response = await fetch(`${baseUrl}/api/tasks/${task.task_id}/queue/release`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-test-user': 'yes' },
      body: JSON.stringify({ queuedEventId: 'not-a-number' }),
    });
    assert.equal(response.status, 400);
    const body = (await response.json()) as { error?: { code?: string } };
    assert.equal(body.error?.code, 'INVALID_QUEUE_EVENT');
  });
});
