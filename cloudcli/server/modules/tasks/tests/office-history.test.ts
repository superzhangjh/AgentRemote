import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { closeConnection, getConnection, initializeDatabase, sessionsDb, tasksDb, userDb, workItemsDb } from '@/modules/database/index.js';
import { noopOfficeMemoryService } from '@/modules/office-memory/index.js';
import { credentialProfilesService } from '@/modules/providers/index.js';
import { createTasksService } from '@/modules/tasks/tasks.service.js';
import type { NormalizedMessage } from '@/shared/types.js';

async function withIsolatedDatabase(runTest: (projectPath: string) => void | Promise<void>): Promise<void> {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const tempDirectory = await mkdtemp(path.join(tmpdir(), 'office-history-'));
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

/** Builds the history-injecting service and the per-session transcript store it reads. */
function createHistoryFixture(histories: Map<string, NormalizedMessage[]>) {
  return createTasksService({ memory: noopOfficeMemoryService,
    prepareTarget: async (input) => ({ ...input, credentialId: input.credentialId ?? undefined }),
    fetchHistory: async (sessionId) => ({ messages: histories.get(sessionId) ?? [], total: histories.get(sessionId)?.length ?? 0, hasMore: false, offset: 0, limit: null }) as never,
    getRun: () => undefined,
  });
}

const PLAN_JSON = JSON.stringify({ mode: 'team', workItems: [], roleId: 'builtin-1-boss' });
const SCAFFOLD_PROMPT = '===== 任务 =====\n任务目标：修复登录问题\n\n===== 指令 =====\n请拆单\n===== 角色目录 =====\n[]';

test('SQLite UTC user turns sort after earlier native replies in Shanghai time', async () => {
  await withIsolatedDatabase(async (projectPath) => {
    sessionsDb.createAppSession('utc-session', 'codex', projectPath, '时间排序');
    const service = createHistoryFixture(new Map([['utc-session', [{ id: 'earlier-reply', sessionId: 'utc-session', provider: 'codex', timestamp: '2030-01-01T10:00:00.000Z', kind: 'text', role: 'assistant', content: '上一条回复' }]]]));
    const task = service.ensureTaskForSession('utc-session');
    const id = tasksDb.recordEvent({ taskId: task.task_id, executionId: 'utc-session', type: 'user_message', payload: { content: '最新要求' } });
    getConnection().prepare('UPDATE task_events SET created_at = ? WHERE event_id = ?').run('2030-01-01 10:01:00', id);
    const history = await service.getHistory(task.task_id);
    assert.deepEqual(history.messages.map((message) => message.content), ['上一条回复', '最新要求']);
    assert.equal(history.messages[1].timestamp, '2030-01-01T10:01:00Z');
  });
});

test('same-session replies retain each turn model, effort and fast mode snapshot', async () => {
  await withIsolatedDatabase(async (projectPath) => {
    sessionsDb.createAppSession('tuned-session', 'codex', projectPath, '执行参数');
    const service = createHistoryFixture(new Map([['tuned-session', [
      { id: 'old-reply', sessionId: 'tuned-session', provider: 'codex', timestamp: '2030-01-01T00:00:00.200Z', kind: 'text', role: 'assistant', content: '旧回答' },
      { id: 'new-reply', sessionId: 'tuned-session', provider: 'codex', timestamp: '2030-01-01T00:00:00.800Z', kind: 'text', role: 'assistant', content: '新回答' },
    ]]]));
    const task = service.ensureTaskForSession('tuned-session');
    for (const [startedAt, model, effort, fastMode] of [['2030-01-01T00:00:00.100Z', 'old-model', 'high', true], ['2030-01-01T00:00:00.700Z', 'new-model', 'low', false]] as const) {
      tasksDb.recordEvent({ taskId: task.task_id, executionId: 'tuned-session', type: 'execution_started', payload: { startedAt, model, effort, fastMode } });
    }
    sessionsDb.setSessionModel('tuned-session', 'future-model');
    const messages = (await service.getHistory(task.task_id)).messages;
    assert.deepEqual(messages.map(({ model, effort, fastMode }) => ({ model, effort, fastMode })), [{ model: 'old-model', effort: 'high', fastMode: true }, { model: 'new-model', effort: 'low', fastMode: false }]);
  });
});

test('internal planning prompts are hidden while readable plans, worker text and tools survive', async () => {
  await withIsolatedDatabase(async (projectPath) => {
    sessionsDb.createAppSession('boss-session', 'codex', projectPath, '自动任务');
    const created = createHistoryFixture(new Map()).ensureTaskForSession('boss-session');
    tasksDb.setTaskGoal(created.task_id, '修复登录问题');
    sessionsDb.createAppSession('worker-session', 'claude', projectPath, '员工');
    tasksDb.assignSessionToTask('worker-session', created.task_id, 'worker');

    const histories = new Map<string, NormalizedMessage[]>([
      ['boss-session', [
        { id: 'user-scaffold', sessionId: 'boss-session', provider: 'codex', timestamp: '2026-10-11T00:00:00.000Z', kind: 'text', role: 'user', content: SCAFFOLD_PROMPT },
        { id: 'validation-scaffold', sessionId: 'boss-session', provider: 'codex', timestamp: '2026-10-11T00:00:01.500Z', kind: 'text', role: 'user', content: '===== 整合验证 =====\n交付已整合到 /workspace，请运行必要构建和测试' },
        { id: 'boss-plan', sessionId: 'boss-session', provider: 'codex', timestamp: '2026-10-11T00:00:01.000Z', kind: 'text', role: 'assistant', content: PLAN_JSON },
      ]],
      ['worker-session', [
        { id: 'worker-tool', sessionId: 'worker-session', provider: 'claude', timestamp: '2026-10-11T00:00:02.000Z', kind: 'tool_use', role: 'assistant', content: '', toolName: 'Bash', toolId: 'call-1' },
        { id: 'worker-text', sessionId: 'worker-session', provider: 'claude', timestamp: '2026-10-11T00:00:03.000Z', kind: 'text', role: 'assistant', content: '接口已修复并通过测试' },
      ]],
    ]);
    const service = createHistoryFixture(histories);
    const history = await service.getHistory(created.task_id);

    assert.ok(history.messages.every((message) => !message.content?.startsWith('=====')), 'scaffolding prompt must be dropped');
    assert.ok(history.messages.every((message) => message.content !== PLAN_JSON), 'plan JSON must be dropped');
    assert.ok(history.messages.some((message) => message.content?.includes('执行方案：协作执行。')), 'recorded plan must remain readable');
    assert.ok(history.messages.some((message) => message.content === '接口已修复并通过测试'), 'worker text must survive');
    assert.ok(history.messages.some((message) => message.kind === 'tool_use' && message.toolId === 'call-1'), 'tool messages must survive');
  });
});

test('the goal is surfaced when the only user turn was a scaffolding prompt', async () => {
  await withIsolatedDatabase(async (projectPath) => {
    sessionsDb.createAppSession('goal-session', 'codex', projectPath, '目标任务');
    const service = createHistoryFixture(new Map());
    const task = service.ensureTaskForSession('goal-session');
    tasksDb.setTaskGoal(task.task_id, '实现用户登录');

    const histories = new Map<string, NormalizedMessage[]>([
      ['goal-session', [
        { id: 'user-scaffold', sessionId: 'goal-session', provider: 'codex', timestamp: '2026-10-11T00:00:00.000Z', kind: 'text', role: 'user', content: '===== 自动执行任务 =====\n用户目标：实现用户登录' },
        { id: 'boss-plan', sessionId: 'goal-session', provider: 'codex', timestamp: '2026-10-11T00:00:01.000Z', kind: 'text', role: 'assistant', content: JSON.stringify({ mode: 'solo', roleId: 'builtin-1-solo' }) },
        { id: 'final', sessionId: 'goal-session', provider: 'codex', timestamp: '2026-10-11T00:00:02.000Z', kind: 'text', role: 'assistant', content: '已完成登录实现' },
      ]],
    ]);
    const history = await createHistoryFixture(histories).getHistory(task.task_id);

    const userMessages = history.messages.filter((message) => message.kind === 'text' && message.role === 'user');
    assert.equal(userMessages.length, 1);
    assert.equal(userMessages[0].content, '实现用户登录');
    assert.equal(history.messages[0].content, '实现用户登录');
    assert.equal(history.messages[0].id, `office-task-goal-${task.task_id}`);
    assert.equal(history.messages[0].authorName, '你');
    assert.equal(history.messages[0].roleInTask, 'main');
    // The synthetic goal timestamp must sort before every surviving message.
    const earliestExisting = Math.min(...history.messages.slice(1).map((message) => Date.parse(message.timestamp)));
    assert.ok(Date.parse(history.messages[0].timestamp) < earliestExisting, 'goal must sort first');
  });
});

test('only the complete legacy integration validation template is hidden', async () => {
  await withIsolatedDatabase(async (projectPath) => {
    const sessionId = 'legacy-validation-session';
    sessionsDb.createAppSession(sessionId, 'opencode', projectPath, '旧整合历史');
    const task = createHistoryFixture(new Map()).ensureTaskForSession(sessionId);
    const legacyPrompt = `交付已整合到 ${projectPath}。请在主工作区运行项目必要的构建、测试和验收检查，实际运行后返回 JSON：{"status":"passed 或 failed","tests":[{"command":"实际命令","result":"passed 或 failed"}],"summary":"结论"}。禁止未经验证就声称通过；失败时不得标记完成。`;
    const userMessages = [
      `交付已整合到 ${projectPath}。请帮我检查。`,
      legacyPrompt.replace('禁止未经验证就声称通过；失败时不得标记完成。', ''),
      `请解释这段指令：${legacyPrompt}`,
      `${legacyPrompt} 请补充说明。`,
    ];
    const messages: NormalizedMessage[] = [legacyPrompt, ...userMessages].map((content, index) => ({
      id: `legacy-message-${index}`, sessionId, provider: 'opencode',
      timestamp: `2026-10-11T00:00:0${index}.000Z`, kind: 'text', role: 'user', content,
    }));
    messages.push({ id: 'assistant-template', sessionId, provider: 'opencode', timestamp: '2026-10-11T00:00:05.000Z', kind: 'text', role: 'assistant', content: legacyPrompt });
    const history = await createHistoryFixture(new Map([[sessionId, messages]])).getHistory(task.task_id);

    assert.deepEqual(history.messages.filter((message) => message.role === 'user').map((message) => message.content), userMessages);
    assert.ok(history.messages.some((message) => message.id === 'assistant-template'), 'assistant text must survive');
  });
});

test('a genuine user message is preserved and the goal is not prepended', async () => {
  await withIsolatedDatabase(async (projectPath) => {
    sessionsDb.createAppSession('real-session', 'codex', projectPath, '真实输入');
    const service = createHistoryFixture(new Map());
    const task = service.ensureTaskForSession('real-session');
    tasksDb.setTaskGoal(task.task_id, '修复登录超时');

    const histories = new Map<string, NormalizedMessage[]>([
      ['real-session', [
        { id: 'real-user', sessionId: 'real-session', provider: 'codex', timestamp: '2026-10-11T00:00:00.000Z', kind: 'text', role: 'user', content: '请先复现登录超时' },
        { id: 'reply', sessionId: 'real-session', provider: 'codex', timestamp: '2026-10-11T00:00:01.000Z', kind: 'text', role: 'assistant', content: '好的，正在复现' },
      ]],
    ]);
    const history = await createHistoryFixture(histories).getHistory(task.task_id);

    assert.deepEqual(history.messages.map((message) => message.content), ['请先复现登录超时', '好的，正在复现']);
    assert.ok(history.messages.every((message) => message.id !== `office-task-goal-${task.task_id}`), 'no synthetic goal when the user already spoke');
  });
});

test('recorded user messages restore the original ask instead of showing role-instruction prompts', async () => {
  await withIsolatedDatabase(async (projectPath) => {
    sessionsDb.createAppSession('role-prompt-session', 'opencode', projectPath, '角色对话');
    const task = createHistoryFixture(new Map()).ensureTaskForSession('role-prompt-session');
    tasksDb.recordEvent({ taskId: task.task_id, executionId: 'role-prompt-session', type: 'user_message', payload: { content: '先检查登录流程' } });
    const service = createHistoryFixture(new Map([['role-prompt-session', [
      { id: 'native-user', sessionId: 'role-prompt-session', provider: 'opencode', timestamp: '2026-10-11T00:00:00.000Z', kind: 'text', role: 'user', content: '你在本任务中的角色是“工程师”。职责：负责实现\n任务目标：修复登录\n\n用户要求：先检查登录流程' },
    ]]]));
    const history = await service.getHistory(task.task_id);
    assert.equal(history.messages.length, 1);
    assert.equal(history.messages[0].id, 'native-user');
    assert.equal(history.messages[0].content, '先检查登录流程');
  });
});

test('view and synthetic goal keep the original user goal after legacy handoff decoration', async () => {
  await withIsolatedDatabase(async (projectPath) => {
    sessionsDb.createAppSession('decorated-goal-session', 'opencode', projectPath, '原始目标');
    const service = createHistoryFixture(new Map());
    const task = service.ensureTaskForSession('decorated-goal-session');
    tasksDb.recordEvent({ taskId: task.task_id, type: 'task_created', payload: { goal: '修复登录' } });
    tasksDb.setTaskGoal(task.task_id, '修复登录\n主角色：工程师\n职责：负责实现');
    assert.equal(service.getTaskView(task.task_id).goal, '修复登录');
    assert.equal((await service.getHistory(task.task_id)).messages[0].content, '修复登录');
    service.updateTask(task.task_id, { goal: '新增退出登录' });
    assert.equal(service.getTaskView(task.task_id).goal, '新增退出登录');
    assert.equal((await service.getHistory(task.task_id)).messages[0].content, '新增退出登录');
  });
});

function nativeMessage(sessionId: string, id: string, role: 'user' | 'assistant', content: string, index: number): NormalizedMessage {
  return { id, sessionId, provider: 'opencode', timestamp: new Date(Date.UTC(2030, 0, 1, 0, 0, index)).toISOString(), kind: 'text', role, content };
}

test('assistant branding follows each execution credential and never guesses from roles or models', async () => {
  await withIsolatedDatabase(async (projectPath) => {
    const userId = Number(userDb.createUser('history-brand', 'hash').id);
    const glm = credentialProfilesService.create(userId, { name: 'GLM 测试配置', kind: 'glm', apiKey: 'sk-fake-history-only' });
    const service = createHistoryFixture(new Map());
    const roles = service.listRoles(userId).filter((role) => role.kind === 'boss');
    roles[0].credentialId = null;
    roles[0].provider = 'codex';
    tasksDb.createTask({ taskId: 'brand-task', userId, projectPath, primarySessionId: 'glm-history', provider: 'opencode', selectedRoles: roles });
    for (const sessionId of ['glm-history', 'native-history', 'unknown-history']) {
      sessionsDb.createAppSession(sessionId, 'opencode', projectPath, sessionId);
      tasksDb.assignSessionToTask(sessionId, 'brand-task', 'main');
      sessionsDb.setSessionModel(sessionId, 'glm-5');
    }
    sessionsDb.pinOpenCodeServer('glm-history', `credential:${glm.credentialId}`);
    sessionsDb.pinOpenCodeServer('unknown-history', 'credential:credential-99999');
    const histories = new Map(['glm-history', 'native-history', 'unknown-history'].map((sessionId) => [sessionId, [
      nativeMessage(sessionId, `${sessionId}-user`, 'user', '检查任务', 0),
      nativeMessage(sessionId, `${sessionId}-reply`, 'assistant', '检查结果', 1),
    ]]));
    const history = await createHistoryFixture(histories).getHistory('brand-task');
    assert.equal(history.messages.find((message) => message.id === 'glm-history-reply')?.credentialKind, 'glm');
    assert.equal(history.messages.find((message) => message.id === 'glm-history-reply')?.provider, 'opencode');
    assert.equal(history.messages.find((message) => message.id === 'native-history-reply')?.credentialKind, null);
    assert.equal(history.messages.find((message) => message.id === 'unknown-history-reply')?.credentialKind, null);
    assert.ok(history.messages.filter((message) => message.role === 'user').every((message) => !Object.hasOwn(message, 'credentialKind')));
    assert.ok(!JSON.stringify(history).includes('sk-fake-history-only'));
  });
});

test('a real planner summary and delegation identities survive projection without duplicate timeline plans', async () => {
  await withIsolatedDatabase(async (projectPath) => {
    const userId = Number(userDb.createUser('history-plan', 'hash').id);
    const service = createHistoryFixture(new Map());
    const roles = service.listRoles(userId);
    const boss = roles.find((role) => role.kind === 'boss')!;
    const engineer = { ...roles.find((role) => role.presetId === 'backend')!, animalId: 'fox', note: '只负责接口' };
    tasksDb.createTask({ taskId: 'plan-history', userId, projectPath, primarySessionId: 'plan-boss', goal: '修复接口', provider: 'opencode', selectedRoles: [boss, engineer] });
    sessionsDb.createAppSession('plan-boss', 'opencode', projectPath, '负责人');
    tasksDb.assignSessionToTask('plan-boss', 'plan-history', 'main');
    workItemsDb.createWorkItem({ workItemId: 'api-work', taskId: 'plan-history', roleId: engineer.roleId, title: '接口修复', goal: '修复登录接口' });
    tasksDb.recordEvent({ taskId: 'plan-history', type: 'auto_task_created', payload: { roles: [boss, engineer] } });
    tasksDb.recordEvent({ taskId: 'plan-history', executionId: 'plan-boss', type: 'auto_configuration_started' });
    tasksDb.recordEvent({ taskId: 'plan-history', executionId: 'plan-boss', type: 'auto_configuration_completed', payload: { mode: 'team', roleIds: [engineer.roleId], count: 1 } });
    const raw = JSON.stringify({ mode: 'team', summary: '接口实现与验收可以分开，工程师负责接口。', reason: '改动范围集中在登录模块。', workItems: [{ roleId: engineer.roleId, title: '接口修复', goal: '修复登录接口' }] });
    const histories = new Map([['plan-boss', [
      nativeMessage('plan-boss', 'plan-prompt', 'user', SCAFFOLD_PROMPT, 0),
      nativeMessage('plan-boss', 'public-plan', 'assistant', `\`\`\`json\n${raw}\n\`\`\``, 1),
    ]]]);
    const history = await createHistoryFixture(histories).getHistory('plan-history');
    const plan = history.messages.find((message) => message.id === 'public-plan')!;
    assert.ok(plan.content?.includes('接口实现与验收可以分开，工程师负责接口。'));
    assert.ok(plan.content?.includes('改动范围集中在登录模块。'));
    assert.ok(!plan.content?.includes(engineer.roleId));
    assert.deepEqual(plan.delegations, [{ roleId: engineer.roleId, animalId: 'fox', name: engineer.name, note: '只负责接口', workItemId: 'api-work', goal: '修复登录接口' }]);
    assert.ok(plan.content?.includes('@只负责接口 负责：修复登录接口'), 'delegated assignments are named as @mentions in the reader-visible body');
    assert.equal(history.messages.filter((message) => message.delegations).length, 1);
    assert.equal(histories.get('plan-boss')?.[1].content, `\`\`\`json\n${raw}\n\`\`\``, 'native protocol remains untouched');
  });
});

test('review summaries are readable and later user-requested JSON stays intact in the same execution', async () => {
  await withIsolatedDatabase(async (projectPath) => {
    sessionsDb.createAppSession('review-boss', 'opencode', projectPath, '负责人');
    const task = createHistoryFixture(new Map()).ensureTaskForSession('review-boss');
    const review = JSON.stringify({ approvedWorkItems: ['work-1'], rework: [], summary: '两份分析内容覆盖验收要求。' });
    const requestedJson = JSON.stringify({ mode: 'team', workItems: [{ title: '仅作为示例数据' }] });
    const requestedArray = JSON.stringify([{ title: '用户要求的JSON数组' }]);
    const history = await createHistoryFixture(new Map([['review-boss', [
      nativeMessage('review-boss', 'review-prompt', 'user', '===== 员工交付汇总 =====\n工作单已交付', 0),
      nativeMessage('review-boss', 'review-summary', 'assistant', review, 1),
      nativeMessage('review-boss', 'real-json-request', 'user', '请返回一个JSON对象和数组示例。', 2),
      nativeMessage('review-boss', 'json-object', 'assistant', requestedJson, 3),
      nativeMessage('review-boss', 'json-array', 'assistant', requestedArray, 4),
      nativeMessage('review-boss', 'json-code', 'assistant', '```json\n{"mode":"solo","roleId":"example"}\n```', 5),
    ]]])).getHistory(task.task_id);
    assert.ok(history.messages.find((message) => message.id === 'review-summary')?.content?.includes('两份分析内容覆盖验收要求。'));
    assert.ok(!history.messages.find((message) => message.id === 'review-summary')?.content?.includes('work-1'));
    assert.equal(history.messages.find((message) => message.id === 'json-object')?.content, requestedJson);
    assert.equal(history.messages.find((message) => message.id === 'json-array')?.content, requestedArray);
    assert.equal(history.messages.find((message) => message.id === 'json-code')?.content, '```json\n{"mode":"solo","roleId":"example"}\n```');
  });
});

test('only known planning and review turns suppress partial protocol JSON', async () => {
  await withIsolatedDatabase(async (projectPath) => {
    sessionsDb.createAppSession('stream-boss', 'opencode', projectPath, '负责人');
    const task = createHistoryFixture(new Map()).ensureTaskForSession('stream-boss');
    let content = '{"mode":"solo","summary":"正在评估';
    const histories = new Map([['stream-boss', [nativeMessage('stream-boss', 'stream-prompt', 'user', SCAFFOLD_PROMPT, 0)]]]);
    const service = createTasksService({ memory: noopOfficeMemoryService,
      fetchHistory: async (sessionId) => ({ messages: histories.get(sessionId) ?? [] }) as never,
      getRun: () => ({ startedAt: Date.UTC(2030, 0, 1), events: [{ ...nativeMessage('stream-boss', 'stream-event', 'assistant', '', 1), kind: 'stream_delta', text: content }] }) as never,
    });
    assert.ok(!(await service.getHistory(task.task_id)).messages.some((message) => message.content?.startsWith('{')));
    content = JSON.stringify({ mode: 'solo', roleId: 'recorded-role', summary: '任务只涉及一个接口，交给单人处理。', workItems: [] });
    assert.ok((await service.getHistory(task.task_id)).messages.some((message) => message.content?.includes('任务只涉及一个接口，交给单人处理。')));
    histories.set('stream-boss', [nativeMessage('stream-boss', 'review-prompt', 'user', '===== 员工交付汇总 =====\n准备验收', 0)]);
    content = '{"approvedWorkItems":["work-1"],"summary":"正在审查';
    assert.ok(!(await service.getHistory(task.task_id)).messages.some((message) => message.content?.startsWith('{')));
    histories.set('stream-boss', [nativeMessage('stream-boss', 'normal-prompt', 'user', '请写一段JSON示例', 0)]);
    assert.ok((await service.getHistory(task.task_id)).messages.some((message) => message.content === content));
  });
});

test('marked and complete legacy validation turns show actual summaries and reported checks', async () => {
  await withIsolatedDatabase(async (projectPath) => {
    sessionsDb.createAppSession('validation-boss', 'opencode', projectPath, '负责人');
    const task = createHistoryFixture(new Map()).ensureTaskForSession('validation-boss');
    const legacyPrompt = `交付已整合到 ${projectPath}。请在主工作区运行项目必要的构建、测试和验收检查，实际运行后返回 JSON：{"status":"passed 或 failed","tests":[{"command":"实际命令","result":"passed 或 failed"}],"summary":"结论"}。禁止未经验证就声称通过；失败时不得标记完成。`;
    const report = JSON.stringify({ status: 'failed', tests: [{ command: 'npm run build', result: 'passed' }, { command: 'npm test', result: 'failed' }], summary: '构建通过，但登录测试仍失败。' });
    const noCommands = JSON.stringify({ status: 'passed', tests: [], summary: '只核对交付内容。' });
    const history = await createHistoryFixture(new Map([['validation-boss', [
      nativeMessage('validation-boss', 'validation-prompt', 'user', '===== 整合验证 =====\n运行必要检查', 0),
      nativeMessage('validation-boss', 'validation-result', 'assistant', report, 1),
      nativeMessage('validation-boss', 'legacy-validation-prompt', 'user', legacyPrompt, 2),
      nativeMessage('validation-boss', 'legacy-validation-result', 'assistant', noCommands, 3),
      nativeMessage('validation-boss', 'normal-report-request', 'user', '请返回这个status和tests数据示例。', 4),
      nativeMessage('validation-boss', 'normal-report-json', 'assistant', report, 5),
    ]]])).getHistory(task.task_id);
    const projected = history.messages.find((message) => message.id === 'validation-result')?.content;
    assert.ok(projected?.includes('构建通过，但登录测试仍失败。'));
    assert.ok(projected?.includes('验证报告：失败。'));
    assert.ok(projected?.includes('npm run build：通过'));
    assert.ok(projected?.includes('npm test：失败'));
    assert.ok(history.messages.find((message) => message.id === 'legacy-validation-result')?.content?.includes('未记录测试命令。'));
    assert.equal(history.messages.find((message) => message.id === 'normal-report-json')?.content, report);
    assert.ok(history.messages.every((message) => message.content !== legacyPrompt));
  });
});

test('missing native plans recover only recorded summaries or explicit historical assignment facts', async () => {
  await withIsolatedDatabase(async (projectPath) => {
    const userId = Number(userDb.createUser('history-record', 'hash').id);
    const service = createHistoryFixture(new Map());
    const roles = service.listRoles(userId);
    const boss = roles.find((role) => role.kind === 'boss')!;
    const solo = { ...roles.find((role) => role.kind === 'solo')!, note: '单人处理' };
    tasksDb.createTask({ taskId: 'record-history', userId, projectPath, goal: '检查接口', primarySessionId: 'record-worker', provider: 'opencode', selectedRoles: [solo] });
    for (const sessionId of ['record-planner', 'record-worker']) {
      sessionsDb.createAppSession(sessionId, 'opencode', projectPath, sessionId);
      tasksDb.assignSessionToTask(sessionId, 'record-history', sessionId === 'record-planner' ? 'planner' : 'main');
    }
    tasksDb.recordEvent({ taskId: 'record-history', type: 'auto_task_created', payload: { roles: [boss, solo] } });
    tasksDb.recordEvent({ taskId: 'record-history', executionId: 'record-planner', type: 'auto_configuration_started' });
    tasksDb.recordEvent({ taskId: 'record-history', executionId: 'record-planner', type: 'auto_configuration_waiting', payload: { mode: 'solo', roleIds: [solo.roleId], planText: JSON.stringify({ mode: 'solo', roleId: solo.roleId, summary: '范围只有一个接口，无需拆分。', workItems: [] }) } });
    const restored = (await service.getHistory('record-history')).messages.find((message) => message.delegations)!;
    assert.ok(restored.content?.includes('历史负责人评估'));
    assert.ok(restored.content?.includes('范围只有一个接口，无需拆分。'));
    assert.equal(restored.authorRoleId, boss.roleId);
    assert.deepEqual(restored.delegations, [{ roleId: solo.roleId, animalId: solo.animalId, name: solo.name, note: '单人处理', workItemId: null, goal: '检查接口' }]);
    assert.ok(restored.content?.includes('@单人处理 负责：检查接口'), 'recovered solo assignment is named as an @mention in the body');
    tasksDb.recordEvent({ taskId: 'record-history', executionId: 'record-worker', type: 'auto_configuration_completed', payload: { mode: 'solo', roleIds: [solo.roleId] } });
    const historical = (await service.getHistory('record-history')).messages.filter((message) => message.delegations);
    assert.equal(historical.length, 1);
    assert.ok(historical[0].content?.includes('历史负责人评估'));
    assert.ok(historical[0].content?.includes('范围只有一个接口，无需拆分。'), 'configuration completion must not lose the saved assessment');
    assert.equal((await service.getHistory('record-history', 'record-worker')).messages.filter((message) => message.delegations).length, 0, 'worker history must not inherit the planner record');
  });
});

test('completion-only planning records do not manufacture an assessment', async () => {
  await withIsolatedDatabase(async (projectPath) => {
    sessionsDb.createAppSession('facts-planner', 'opencode', projectPath, '负责人');
    const service = createHistoryFixture(new Map());
    const task = service.ensureTaskForSession('facts-planner');
    tasksDb.recordEvent({ taskId: task.task_id, executionId: 'facts-planner', type: 'auto_configuration_started' });
    tasksDb.recordEvent({ taskId: task.task_id, executionId: 'facts-planner', type: 'auto_configuration_completed', payload: { mode: 'solo', roleIds: ['recorded-role'] } });
    const message = (await service.getHistory(task.task_id)).messages.find((entry) => entry.delegations)!;
    assert.ok(message.content?.includes('历史分工记录'));
    assert.ok(message.content?.includes('历史记录未保留评估说明。'));
    assert.ok(message.content?.includes('执行方案：单角色执行。'));
    assert.ok(!message.content?.includes('因为'));
  });
});


test('role status messages are visible before planning finishes and survive transcript loss', async () => {
  await withIsolatedDatabase(async (projectPath) => {
    const userId = Number(userDb.createUser('status-owner', 'hash').id);
    const service = createHistoryFixture(new Map());
    const boss = service.createRole(userId, { presetId: 'boss', provider: 'codex' });
    const worker = service.createRole(userId, { presetId: 'backend', provider: 'claude' });
    sessionsDb.createAppSession('status-boss', 'codex', projectPath, '状态');
    sessionsDb.createAppSession('status-worker', 'claude', projectPath, '员工');
    tasksDb.createTask({ taskId: 'status-task', userId, projectPath, primarySessionId: 'status-boss', provider: 'codex', selectedRoles: [boss, worker] });
    tasksDb.assignSessionToTask('status-worker', 'status-task', 'worker');
    workItemsDb.createWorkItem({ workItemId: 'status-item', taskId: 'status-task', roleId: worker.roleId, title: '实现接口' });
    tasksDb.recordEvent({ taskId: 'status-task', executionId: 'status-boss', type: 'work_planning_started' });
    let history = await service.getHistory('status-task');
    assert.equal(history.messages.length, 1);
    assert.equal(history.messages[0].kind, 'status');
    assert.equal(history.messages[0].authorRoleId, boss.roleId);
    assert.match(history.messages[0].content ?? '', /分配/);
    tasksDb.recordEvent({ taskId: 'status-task', executionId: 'status-worker', workItemId: 'status-item', type: 'work_item_started' });
    history = await service.getHistory('status-task');
    assert.equal(history.messages[1].authorRoleId, worker.roleId);
    assert.equal(history.messages[1].executionId, 'status-worker');
    assert.ok(history.messages[0].timestamp <= history.messages[1].timestamp);
    assert.equal((await service.getHistory('status-task', 'status-worker')).messages.length, 1);

    // QA regression: the status conversation is persisted locally, so reopening
    // the database and creating a new service must paint it before any reload.
    closeConnection();
    await initializeDatabase();
    const reopened = await createHistoryFixture(new Map()).getHistory('status-task');
    assert.deepEqual(reopened.messages.map((message) => message.content), history.messages.map((message) => message.content));
    assert.equal(reopened.messages[0].authorRoleId, boss.roleId);
    assert.ok(reopened.messages.every((message) => message.kind === 'status'), 'status rows stay authored messages after restart');
  });
});

test('delivery, acceptance and integration statuses keep their acting role in chronological order', async () => {
  await withIsolatedDatabase(async (projectPath) => {
    const userId = Number(userDb.createUser('lifecycle-owner', 'hash').id);
    const service = createHistoryFixture(new Map());
    const boss = service.createRole(userId, { presetId: 'boss', provider: 'codex' });
    const worker = service.createRole(userId, { presetId: 'backend', provider: 'claude' });
    sessionsDb.createAppSession('lifecycle-boss', 'codex', projectPath, '负责人');
    sessionsDb.createAppSession('lifecycle-worker', 'claude', projectPath, '员工');
    tasksDb.createTask({ taskId: 'lifecycle-task', userId, projectPath, primarySessionId: 'lifecycle-boss', provider: 'codex', selectedRoles: [boss, worker] });
    tasksDb.assignSessionToTask('lifecycle-worker', 'lifecycle-task', 'worker');
    workItemsDb.createWorkItem({ workItemId: 'lifecycle-item', taskId: 'lifecycle-task', roleId: worker.roleId, title: '实现接口' });

    for (const [type, executionId] of [
      ['work_planning_started', 'lifecycle-boss'],
      ['work_item_started', 'lifecycle-worker'],
      ['work_item_delivered', 'lifecycle-worker'],
      ['work_item_accepted', 'lifecycle-boss'],
      ['integration_reviewing', 'lifecycle-boss'],
      ['integration_merging', 'lifecycle-boss'],
      ['integration_verifying', 'lifecycle-boss'],
      ['integration_completed', 'lifecycle-boss'],
    ] as const) {
      tasksDb.recordEvent({ taskId: 'lifecycle-task', executionId, workItemId: type.startsWith('work_item_') ? 'lifecycle-item' : undefined, type });
    }

    const statuses = (await service.getHistory('lifecycle-task')).messages.filter((message) => message.kind === 'status');
    assert.deepEqual(statuses.map((message) => message.text), [
      'work_planning_started', 'work_item_started', 'work_item_delivered', 'work_item_accepted',
      'integration_reviewing', 'integration_merging', 'integration_verifying', 'integration_completed',
    ]);
    assert.deepEqual(statuses.map((message) => message.authorRoleId), [
      boss.roleId, worker.roleId, worker.roleId, boss.roleId, boss.roleId, boss.roleId, boss.roleId, boss.roleId,
    ]);
    for (let index = 1; index < statuses.length; index += 1) {
      assert.ok(statuses[index - 1].timestamp <= statuses[index].timestamp, 'statuses stay chronological');
    }
    assert.match(statuses[0].content ?? '', /分配/);
    assert.match(statuses[2].content ?? '', /已交付/);
    assert.match(statuses[4].content ?? '', /审查/);
    assert.match(statuses[7].content ?? '', /验收已完成/);
  });
});

test('role concurrency configuration validates and survives a database restart', async () => {
  await withIsolatedDatabase(async () => {
    const userId = Number(userDb.createUser('core-owner', 'hash').id);
    const service = createHistoryFixture(new Map());
    const role = service.createRole(userId, { presetId: 'backend', provider: 'codex', workCoreCount: 2, maxConcurrency: 4 });
    assert.throws(() => service.updateRole(userId, role.roleId, { workCoreCount: 5 }), { code: 'INVALID_TASK_ROLE' });
    service.updateRole(userId, role.roleId, { maxConcurrency: 3 });
    closeConnection();
    await initializeDatabase();
    const restored = createHistoryFixture(new Map()).listRoles(userId).find((entry) => entry.roleId === role.roleId)!;
    assert.equal(restored.workCoreCount, 2);
    assert.equal(restored.maxConcurrency, 3);
  });
});

test('task history synthesizes a delivery summary message from boss when integration completes', async () => {
  await withIsolatedDatabase(async (projectPath) => {
    const userId = Number(userDb.createUser('delivery-owner', 'hash').id);
    const service = createHistoryFixture(new Map());
    const boss = service.createRole(userId, { presetId: 'boss', provider: 'codex' });
    const worker = service.createRole(userId, { presetId: 'backend', provider: 'claude' });
    sessionsDb.createAppSession('delivery-boss', 'codex', projectPath, '负责人');
    sessionsDb.createAppSession('delivery-worker', 'claude', projectPath, '员工');
    tasksDb.createTask({
      taskId: 'delivery-task',
      userId,
      projectPath,
      primarySessionId: 'delivery-boss',
      provider: 'codex',
      goal: '用户核心诉求：支持导出全部报表',
      selectedRoles: [boss, worker],
    });
    tasksDb.assignSessionToTask('delivery-worker', 'delivery-task', 'worker');
    workItemsDb.createWorkItem({
      workItemId: 'delivery-item-1',
      taskId: 'delivery-task',
      roleId: worker.roleId,
      title: '导出报表接口',
      goal: '开发导出 PDF 和 Excel 接口',
    });
    workItemsDb.updateWorkItemDelivery({
      workItemId: 'delivery-item-1',
      status: 'accepted',
      summary: '已实现导出接口并补充单测',
      files: 'M server/routes/export.ts\nA server/tests/export.test.ts',
      tests: 'npm test server/tests/export.test.ts 通过',
      risks: null,
      blockers: null,
    });

    tasksDb.recordEvent({
      taskId: 'delivery-task',
      executionId: 'delivery-boss',
      type: 'integration_completed',
      payload: {
        status: 'passed',
        summary: '全部门禁通过',
        tests: [{ command: 'npm test', result: 'passed' }],
      },
    });

    const history = await service.getHistory('delivery-task');
    const deliveryMessage = history.messages.find((m) => m.id.startsWith('office-task-delivery-'));
    assert.ok(deliveryMessage, 'delivery message should exist in history');
    assert.equal(deliveryMessage.role, 'assistant');
    assert.equal(deliveryMessage.authorRoleId, boss.roleId);
    assert.match(deliveryMessage.content ?? '', /用户核心诉求：支持导出全部报表/);
    assert.match(deliveryMessage.content ?? '', /导出报表接口/);
    assert.match(deliveryMessage.content ?? '', /已实现导出接口并补充单测/);
    assert.match(deliveryMessage.content ?? '', /server\/routes\/export\.ts/);
    assert.match(deliveryMessage.content ?? '', /全部门禁通过/);
    assert.deepEqual(deliveryMessage.deliverySummary, {
      goal: '用户核心诉求：支持导出全部报表',
      validation: {
        status: 'passed',
        summary: '全部门禁通过',
        gates: [{ command: 'npm test', result: 'passed' }],
      },
      members: [{
        workItemId: 'delivery-item-1',
        roleId: worker.roleId,
        roleName: worker.name,
        title: '导出报表接口',
        goal: '开发导出 PDF 和 Excel 接口',
        status: 'accepted',
        summary: '已实现导出接口并补充单测',
        files: ['M server/routes/export.ts', 'A server/tests/export.test.ts'],
        tests: 'npm test server/tests/export.test.ts 通过',
      }],
    });
  });
});
