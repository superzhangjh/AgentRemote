import { useState } from 'react';
import type { ComponentProps, ReactNode } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, expect, test, vi } from 'vitest';

import { OfficeApprovals } from '@/modules/agent-office/OfficeApprovals';
import { ParticipantPanel } from '@/modules/agent-office/ParticipantPanel';
import { api } from '@/shared/api';
import type { CredentialProfile, TaskApproval, TaskRoleTemplate, TaskView, WorkItemView } from '@/shared/types';

vi.mock('@/modules/chat', () => ({ Markdown: ({ children }: { children: ReactNode }) => <div>{children}</div> }));

const ok = (data: unknown) => Promise.resolve(new Response(JSON.stringify({ success: true, data })));
const worker: WorkItemView = { workItemId: 'work-a', taskId: 'task-a', title: '工程师', goal: '实现接口', acceptance: null, scope: null, dependencies: [], resultFormat: null, canModifyRepo: false, status: 'running', assigneeSessionId: 'worker-a', provider: 'codex', model: null, worktreePath: null, branch: null, delivery: null, runAttempts: 1, isRunning: true, createdAt: '2026-10-10T00:00:00Z', updatedAt: '2026-10-10T00:00:00Z' };
const task: TaskView = { taskId: 'task-a', title: '开发', goal: '实现接口', projectPath: '/repo/a', provider: 'codex', status: 'active', primarySessionId: 'boss-a', createdAt: null, updatedAt: null, executions: [], timeline: [], workItems: [worker], cost: { taskId: 'task-a', tokensUsed: 0, anyUsageUnknown: true }, latestHandoff: null };
const question: TaskApproval = { requestId: 'question-a', executionId: 'worker-a', workItemId: 'work-a', provider: 'codex', toolName: 'AskUserQuestion', input: { questions: [{ question: '使用哪种数据库？', options: [{ label: 'SQLite', description: '嵌入式数据库' }] }] }, receivedAt: '2026-10-10T00:00:00Z', runId: 'run-a' };
const tool: TaskApproval = { ...question, requestId: 'tool-a', toolName: 'Bash', input: { command: 'npm test' }, runId: 'run-b' };

beforeEach(() => {
  vi.spyOn(api.tasks, 'workItem').mockImplementation(() => ok({ runs: [] }));
  vi.spyOn(api.tasks, 'workItemChanges').mockImplementation(() => ok({ files: [], diff: '' }));
  vi.spyOn(api.tasks, 'resolveApproval').mockImplementation(() => ok({ sent: true }));
  vi.spyOn(api.providers, 'credentialProfileQuota').mockImplementation(() => ok({ status: 'unavailable', windows: [] }));
  vi.spyOn(api.providers, 'openCodeServers').mockImplementation(() => ok([]));
});

test('workbench keeps responsibility, state, model and role actions visible while execution details start collapsed', async () => {
  const profile: CredentialProfile = { credentialId: 'glm-workbench', name: 'GLM 测试', kind: 'glm', plan: null, baseUrl: 'https://example.test', models: ['glm-5'], defaultModel: 'glm-5', maskedKey: '***', configured: true, createdAt: '', updatedAt: '', verification: { status: 'unknown', message: null, checkedAt: null } };
  vi.spyOn(api.tasks, 'stopWorkItem').mockImplementation(() => ok({}));
  render(<PanelHarness approvals={[]} credentials={[profile]} worker={{ ...worker, provider: 'opencode', credentialId: 'glm-workbench', model: 'agentremote-api/glm-5', acceptance: '列出可验证的问题' }} />);
  const workbench = screen.getByRole('region', { name: '本任务的职责' });
  expect(within(workbench).getByText('执行中')).toBeTruthy();
  expect(within(workbench).getByText('实现接口')).toBeTruthy();
  expect(within(workbench).getByText('列出可验证的问题')).toBeTruthy();
  const identity = screen.getByRole('heading', { name: '工程师 · 角色工作台' }).closest('header')!;
  expect(identity.textContent).toContain('GLM · glm-5');
  expect(identity.textContent).not.toContain('opencode');
  expect(identity.querySelector('.office-agent-icon')?.getAttribute('data-agent')).toBe('glm');
  expect(identity.querySelector('.office-avatar-agent .office-agent-icon')?.getAttribute('data-agent')).toBe('glm');
  expect(identity.querySelector('h2 .office-agent-icon')).toBeNull();
  // Execution details now live in their own tab; the footer stop action stays outside the scroll body.
  expect(screen.queryByText('运行通道')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '高级' }));
  const advanced = screen.getByRole('region', { name: '高级信息' });
  expect(within(advanced).getByText('运行通道')).toBeTruthy();
  const stop = screen.getByRole('button', { name: '停止员工' });
  expect(stop.closest('.office-person-body')).toBeNull();
  expect(screen.queryByRole('button', { name: '重新分配' })).toBeNull();
  expect(identity.textContent).toContain('强度：未记录');
  expect(identity.textContent).toContain('快速模式：未记录');
  fireEvent.click(stop);
  fireEvent.click(await screen.findByRole('button', { name: '确认' }));
  await waitFor(() => expect(api.tasks.stopWorkItem).toHaveBeenCalledWith('work-a'));
});

function PanelHarness(props: Partial<ComponentProps<typeof ParticipantPanel>>) {
  return <MemoryRouter><ParticipantPanel task={task} worker={worker} approvals={[question, tool]} external={[]} disabled={false} error={null} onClose={vi.fn()} onEdit={vi.fn()} onRework={vi.fn()} act={async (request) => (await request()).ok} {...props} /></MemoryRouter>;
}

test('role settings open within the task workbench, refresh after saving and keep execution identity', async () => {
  const role: TaskRoleTemplate = { roleId: 'role-engineer', builtin: true, agentOverride: true, presetId: 'engineer', animalId: 'fox', name: '工程师', responsibility: '实现接口', note: '', kind: 'worker', provider: 'claude', model: 'future-model', openCodeServerId: null, effort: null, fastMode: false, createdAt: '', updatedAt: '' };
  vi.spyOn(api.tasks, 'roles').mockImplementation(() => ok([role]));
  vi.spyOn(api.tasks, 'rolePresets').mockImplementation(() => ok({ roles: [], animals: [{ id: 'fox', name: '狐狸' }] }));
  vi.spyOn(api.tasks, 'defaultAgent').mockImplementation(() => ok(null));
  vi.spyOn(api.tasks, 'roleDetail').mockImplementation(() => ok({ role, quota: { state: 'unknown', fatiguePercent: null, resetsAt: null, recoveryAt: null, source: 'unavailable' }, projects: [], totalTokensUsed: 12, usageUnknown: false }));
  vi.spyOn(api.tasks, 'requirements').mockImplementation(() => ok([]));
  vi.spyOn(api.tasks, 'updateRole').mockImplementation(() => ok(role));
  vi.spyOn(api.providers, 'credentialProfiles').mockImplementation(() => ok([]));
  vi.spyOn(api.providers, 'accountQuota').mockImplementation(() => ok({ codex: { available: false, limits: [] } }));
  vi.spyOn(api.providers, 'models').mockImplementation(() => ok({ models: { DEFAULT: 'future-model', OPTIONS: [{ value: 'future-model', label: '后续模型' }] } }));
  const execution = { sessionId: 'worker-a', provider: 'codex' as const, title: '实际执行', model: 'run-model', effort: 'high', fastMode: true, credentialId: null, role: 'worker', isPrimary: false, createdAt: '', updatedAt: '' };
  render(<PanelHarness approvals={[]} task={{ ...task, selectedRoles: [role], executions: [execution] }} worker={{ ...worker, roleId: role.roleId }} />);
  const header = screen.getByRole('heading', { name: '工程师 · 角色工作台' }).closest('header')!;
  expect(header.textContent).toContain('Codex · run-model');
  expect(header.textContent).toContain('强度：high');
  expect(header.textContent).toContain('快速模式：开启');
  fireEvent.click(screen.getByRole('button', { name: '要求' }));
  fireEvent.change(screen.getByLabelText('要求内容'), { target: { value: '保留未保存的要求' } });
  // The role settings tab was removed from the workbench: configuration is automatic now.
  expect(screen.queryByRole('button', { name: '角色设置' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '要求' }));
  expect((screen.getByLabelText('要求内容') as HTMLTextAreaElement).value).toBe('保留未保存的要求');
  expect(header.textContent).toContain('Codex · run-model');
  expect(screen.queryByRole('button', { name: '重新分配' })).toBeNull();
});

function Harness(props: Partial<ComponentProps<typeof OfficeApprovals>>) {
  // Parent-owned answer drafts survive switching between requests.
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  return <OfficeApprovals task={task} approvals={[question, tool]} external={[]} disabled={false} error={null} drafts={drafts} onDraft={(id, value) => setDrafts((previous) => ({ ...previous, [id]: value }))} act={async (request) => (await request()).ok} {...props} />;
}

test('request switching retains answers and sends each decision to its originating execution and run', async () => {
  render(<Harness />);
  const answer = screen.getByLabelText('使用哪种数据库？');
  fireEvent.change(answer, { target: { value: 'SQLite' } });
  fireEvent.click(screen.getByRole('button', { name: '审批 2：Bash' }));
  fireEvent.click(screen.getByRole('button', { name: '拒绝' }));
  await waitFor(() => expect(api.tasks.resolveApproval).toHaveBeenCalledWith('task-a', 'tool-a', { executionId: 'worker-a', runId: 'run-b', allow: false }));
  fireEvent.click(screen.getByRole('button', { name: '审批 1：AskUserQuestion' }));
  fireEvent.click(screen.getByRole('button', { name: '发送回答' }));
  await waitFor(() => expect(api.tasks.resolveApproval).toHaveBeenCalledWith('task-a', 'question-a', { executionId: 'worker-a', runId: 'run-a', allow: true, updatedInput: { ...question.input as object, answers: { '使用哪种数据库？': 'SQLite' } } }));
  expect((screen.getByRole('button', { name: '已发送' }) as HTMLButtonElement).disabled).toBe(true);
});

test('approval submission ignores a double tap and spins until the server accepts it', async () => {
  const deferred: { finish?: (accepted: boolean) => void } = {};
  const act = vi.fn(() => new Promise<boolean>((resolve) => { deferred.finish = resolve; }));

  render(<Harness approvals={[tool]} act={act} />);

  fireEvent.click(screen.getByRole('button', { name: '批准' }));
  const pending = screen.getByRole('button', { name: '批准中…' });
  fireEvent.click(pending);

  expect(act).toHaveBeenCalledTimes(1);
  expect(pending.getAttribute('aria-busy')).toBe('true');
  expect(pending.querySelector('svg')).toBeTruthy();

  deferred.finish?.(true);
  await waitFor(() => {
    expect((screen.getByRole('button', { name: '已发送' }) as HTMLButtonElement).disabled).toBe(true);
  });
});

test('the approval action bar is outside the scroll body and only the current request is rendered', () => {
  render(<Harness />);
  const action = screen.getByRole('button', { name: '发送回答' });
  expect(action.closest('.office-approval-footer')).not.toBeNull();
  expect(action.closest('.office-approval-body')).toBeNull();
  expect(screen.getByLabelText('使用哪种数据库？').closest('.office-approval-body')).not.toBeNull();
  expect(screen.queryByText(/npm test/)).toBeNull();
});

test('unassigned workers do not show coordinator approvals and external approvals cannot be answered here', () => {
  const bossApproval = { ...tool, executionId: 'boss-a', workItemId: null };
  const view = render(<PanelHarness worker={{ ...worker, assigneeSessionId: null }} approvals={[bossApproval]} />);
  expect(screen.queryByRole('button', { name: '批准' })).toBeNull();
  view.rerender(<Harness approvals={[tool]} external={['worker-a']} />);
  expect((screen.getByRole('button', { name: '批准' }) as HTMLButtonElement).disabled).toBe(true);
  expect((screen.getByRole('button', { name: '拒绝' }) as HTMLButtonElement).disabled).toBe(true);
});

test('native read approvals expose requested resources even when the tool input is empty', async () => {
  const readApproval: TaskApproval = { ...tool, requestId: 'read-native', toolName: 'read', input: {}, context: ['/repo/a/README.md', '/repo/a/src/**'] };
  render(<Harness approvals={[readApproval]} />);
  const resources = screen.getByRole('region', { name: '请求访问的资源' });
  expect(resources.textContent).toContain('/repo/a/README.md');
  expect(resources.textContent).toContain('/repo/a/src/**');
  expect(resources.closest('.office-approval-body')).not.toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '批准' }));
  await waitFor(() => expect(api.tasks.resolveApproval).toHaveBeenCalledWith('task-a', 'read-native', { executionId: 'worker-a', runId: 'run-b', allow: true }));
});

test('structured resource context is visible alongside existing approval questions and parameters', () => {
  render(<Harness approvals={[{ ...question, context: { resources: ['/repo/a/配置文件.json'], permission: 'read' } }]} />);
  expect(screen.getByRole('region', { name: '请求访问的资源' }).textContent).toContain('/repo/a/配置文件.json');
  expect(screen.getByLabelText('使用哪种数据库？')).toBeTruthy();
  expect(screen.getByText('查看工具参数')).toBeTruthy();
  expect(screen.getByRole('button', { name: '发送回答' })).toBeTruthy();
});

test('matching provider request ids on different executions retain separate pages and answers', async () => {
  const other = { ...question, executionId: 'worker-b', workItemId: 'work-b', runId: 'run-b' };
  render(<Harness approvals={[question, other]} />);
  fireEvent.change(screen.getByLabelText('使用哪种数据库？'), { target: { value: 'SQLite' } });
  fireEvent.click(screen.getByRole('button', { name: '下一条审批' }));
  expect((screen.getByLabelText('使用哪种数据库？') as HTMLInputElement).value).toBe('');
  fireEvent.change(screen.getByLabelText('使用哪种数据库？'), { target: { value: 'Postgres' } });
  fireEvent.click(screen.getByRole('button', { name: '发送回答' }));
  await waitFor(() => expect(api.tasks.resolveApproval).toHaveBeenCalledWith('task-a', 'question-a', { executionId: 'worker-b', runId: 'run-b', allow: true, updatedInput: { ...other.input as object, answers: { '使用哪种数据库？': 'Postgres' } } }));
  fireEvent.click(screen.getByRole('button', { name: '上一条审批' }));
  expect((screen.getByLabelText('使用哪种数据库？') as HTMLInputElement).value).toBe('SQLite');
  expect((screen.getByRole('button', { name: '发送回答' }) as HTMLButtonElement).disabled).toBe(false);
  fireEvent.click(screen.getByRole('button', { name: '发送回答' }));
  await waitFor(() => expect(api.tasks.resolveApproval).toHaveBeenLastCalledWith('task-a', 'question-a', { executionId: 'worker-a', runId: 'run-a', allow: true, updatedInput: { ...question.input as object, answers: { '使用哪种数据库？': 'SQLite' } } }));
});

test('the workbench edits ordered discipline priorities and persists the whole order', async () => {
  const role: TaskRoleTemplate = { roleId: 'role-engineer', builtin: true, agentOverride: false, presetId: 'backend', animalId: 'fox', name: '工程师', responsibility: '实现接口', note: '', kind: 'worker', provider: 'codex', model: null, openCodeServerId: null, effort: null, fastMode: false, disciplines: ['implement', 'verify'], createdAt: '', updatedAt: '' };
  const updateRole = vi.spyOn(api.tasks, 'updateRole').mockImplementation(() => ok(role));
  vi.spyOn(api.tasks, 'requirements').mockImplementation(() => ok([]));
  render(<PanelHarness approvals={[]} task={{ ...task, selectedRoles: [role] }} worker={{ ...worker, roleId: role.roleId, discipline: 'implement' }} />);
  const workbench = screen.getByRole('region', { name: '本任务的职责' });
  expect(within(workbench).getByText('开发', { selector: '.office-discipline-chip' })).toBeTruthy();
  const section = screen.getByRole('region', { name: '职能优先级' });
  expect(within(section).getByText('开发')).toBeTruthy();
  expect(within(section).getByText('验证')).toBeTruthy();

  fireEvent.click(within(section).getByRole('button', { name: '下移 开发' }));
  fireEvent.click(within(section).getByRole('button', { name: '保存职能优先级' }));
  await waitFor(() => expect(updateRole).toHaveBeenCalledWith(role.roleId, { disciplines: ['verify', 'implement'] }));

  fireEvent.change(within(section).getByLabelText('添加职能'), { target: { value: 'design' } });
  expect(within(section).getByText('设计')).toBeTruthy();
  fireEvent.click(within(section).getByRole('button', { name: '排障主导' }));
  const rows = within(section).getAllByRole('listitem');
  expect(rows.map((row) => row.textContent)).toEqual([
    expect.stringContaining('排障'),
    expect.stringContaining('开发'),
    expect.stringContaining('验证'),
  ]);
  fireEvent.click(within(section).getByRole('button', { name: '移除 开发' }));
  expect(within(section).queryByText('开发')).toBeNull();
});

test('the workbench lists a role requirements by scope and saves a new project-scoped one', async () => {
  const role: TaskRoleTemplate = { roleId: 'role-engineer', projectId: null, presetId: null, animalId: 'fox', name: '工程师', responsibility: '实现接口', note: '', kind: 'worker', provider: 'codex', credentialId: null, model: null, openCodeServerId: null, effort: null, fastMode: false, createdAt: '', updatedAt: '' };
  vi.spyOn(api.tasks, 'requirements').mockImplementation(() => ok([
    { requirementId: 'req-global', roleId: role.roleId, projectId: null, trigger: '总是', content: '始终用中文回答', enabled: true, createdAt: '', updatedAt: '' },
    { requirementId: 'req-project', roleId: role.roleId, projectId: 'project-a', trigger: '', content: '执行完重启 CloudCLI 服务', enabled: true, createdAt: '', updatedAt: '' },
  ]));
  const createRequirement = vi.spyOn(api.tasks, 'createRequirement').mockImplementation(() => ok({}));
  render(<PanelHarness approvals={[]} task={{ ...task, projectId: 'project-a', projectName: '应用', selectedRoles: [role] }} />);
  fireEvent.click(screen.getByRole('button', { name: '要求' }));
  const section = await screen.findByRole('region', { name: '该角色的要求与规范' });
  expect(within(section).getByText('全局', { selector: '.office-requirement-scope' })).toBeTruthy();
  expect(within(section).getByText('项目：应用', { selector: '.office-requirement-scope' })).toBeTruthy();
  expect(within(section).getByText('触发：总是')).toBeTruthy();
  expect(within(section).getByText('始终用中文回答')).toBeTruthy();
  fireEvent.change(screen.getByLabelText('要求作用域'), { target: { value: 'project' } });
  fireEvent.change(screen.getByLabelText('要求内容'), { target: { value: '提交前运行测试' } });
  fireEvent.click(within(section).getByRole('button', { name: '添加要求' }));
  await waitFor(() => expect(createRequirement).toHaveBeenCalledWith({ roleId: 'role-engineer', projectId: 'project-a', trigger: '', content: '提交前运行测试' }));
});
