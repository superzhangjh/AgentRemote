import { act, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, expect, test, vi } from 'vitest';
import { Link, MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import type { ReactNode } from 'react';

import type * as ChatModule from '@/modules/chat';
import { AgentOfficeRoute } from '@/modules/agent-office';
import { useAgentOffice } from '@/modules/agent-office/hooks/useAgentOffice';
import { readCachedHistory, readCachedTask, readCachedTaskList, writeCachedHistory, writeCachedTask, writeCachedTaskList } from '@/modules/agent-office/utils/officeLocalCache';
import { api } from '@/shared/api';
import { hydrateChatDrafts, readDraftText, resetChatDrafts } from '@/shared/chatDrafts';
import type { CredentialProfile, TaskHistoryMessage, TaskRoleTemplate, TaskView, WorkItemView } from '@/shared/types';

vi.mock('@/modules/chat', async (importOriginal) => ({ ...await importOriginal<typeof ChatModule>(), Markdown: ({ children }: { children: ReactNode }) => <div>{children}</div> }));
vi.mock('@/modules/settings', () => ({ Settings: () => <div>服务设置</div> }));
// The office listens for live token usage on the shared chat socket.
const wsState = vi.hoisted(() => ({ listeners: new Set<(event: { kind?: string; sessionId?: string }) => void>() }));
vi.mock('@/shared/context/WebSocketContext', () => ({
  useWebSocket: () => ({
    subscribe: (listener: (event: { kind?: string; sessionId?: string }) => void) => {
      wsState.listeners.add(listener);
      return () => { wsState.listeners.delete(listener); };
    },
    sendMessage: () => {}, isConnected: true, reconnect: () => {}, ws: null,
  }),
}));

const projects = [{ projectId: 'project-a', displayName: '应用', fullPath: '/repo/a' }, { projectId: 'project-b', displayName: '应用', fullPath: '/repo/b' }, { projectId: 'project-c', displayName: '新应用', fullPath: '/repo/c' }];
const bossRole: TaskRoleTemplate = { roleId: 'role-boss', projectId: null, presetId: 'boss', animalId: 'lion', name: 'Boss', responsibility: '负责分工与整合', kind: 'boss', provider: 'codex', model: 'real-codex-model', effort: 'high', fastMode: true, openCodeServerId: null, createdAt: '2026-10-10T00:00:00Z', updatedAt: '2026-10-10T00:00:00Z' };
const worker: WorkItemView = { workItemId: 'work-a', taskId: 'task-a', title: '后端工程师', goal: '实现接口', acceptance: '接口测试通过', scope: 'server/**', dependencies: [], resultFormat: null, canModifyRepo: true, status: 'running', assigneeSessionId: 'worker-a', provider: 'codex', model: 'real-codex-model', worktreePath: '/repo/a-worker', branch: 'codex/worker-a', delivery: null, runAttempts: 1, isRunning: true, createdAt: '2026-10-10T00:00:00Z', updatedAt: '2026-10-10T00:00:00Z' };
const task: TaskView = { taskId: 'task-a', title: '登录模块', goal: '实现登录', projectId: 'project-a', projectName: '应用', projectPath: '/repo/a', provider: 'codex', status: 'active', bossStatus: 'idle', primarySessionId: 'boss-a', createdAt: '2026-10-10T00:00:00Z', updatedAt: '2026-10-10T00:00:00Z', executions: [{ sessionId: 'boss-old', provider: 'opencode', title: 'Boss', model: null, effort: null, role: 'main', isPrimary: false, createdAt: null, updatedAt: null }, { sessionId: 'boss-a', provider: 'codex', title: 'Boss', model: 'real-codex-model', effort: null, role: 'main', isPrimary: true, createdAt: null, updatedAt: null }, { sessionId: 'worker-a', provider: 'codex', title: '员工', model: 'real-codex-model', effort: null, role: 'worker', isPrimary: false, createdAt: null, updatedAt: null }], timeline: [], workItems: [worker], cost: { taskId: 'task-a', tokensUsed: 42, anyUsageUnknown: false }, latestHandoff: null };
const secondTask: TaskView = { ...task, taskId: 'task-b', title: '支付模块', projectId: 'project-b', projectPath: '/repo/b', primarySessionId: 'boss-b', executions: [{ ...task.executions[1], sessionId: 'boss-b' }], workItems: [] };
const history: TaskHistoryMessage[] = [{ id: 'old-message', sessionId: 'boss-old', executionId: 'boss-old', provider: 'opencode', roleInTask: 'main', kind: 'text', role: 'assistant', content: '旧 Agent 已完成接口说明', timestamp: '2026-10-10T00:00:00Z' }, { id: 'new-message', sessionId: 'boss-a', executionId: 'boss-a', provider: 'codex', roleInTask: 'main', kind: 'text', role: 'assistant', content: '新 Agent 继续同一任务', timestamp: '2026-10-10T00:01:00Z' }];
const ok = (data: unknown) => Promise.resolve(new Response(JSON.stringify({ success: true, data }), { status: 200, headers: { 'Content-Type': 'application/json' } }));

beforeEach(() => {
  resetChatDrafts();
  localStorage.clear();
  vi.spyOn(api.user, 'saveDraft').mockResolvedValue(new Response('{}'));
  vi.spyOn(api.user, 'deleteDraft').mockResolvedValue(new Response('{}'));
  vi.spyOn(api, 'projects').mockImplementation(() => Promise.resolve(new Response(JSON.stringify(projects))));
  vi.spyOn(api.tasks, 'list').mockImplementation(() => ok([task, secondTask]));
  vi.spyOn(api.tasks, 'detail').mockImplementation((taskId) => ok(taskId === 'task-b' ? secondTask : task));
  vi.spyOn(api.tasks, 'history').mockImplementation((taskId) => ok({ messages: taskId === 'task-b' ? [{ ...history[1], id: 'payment-message', sessionId: 'boss-b', executionId: 'boss-b', content: '支付项目独立的对话记录' }] : history, errors: [] }));
  vi.spyOn(api.tasks, 'approvals').mockImplementation(() => ok({ approvals: [], externalExecutions: [] }));
  vi.spyOn(api.tasks, 'previewSwitch').mockImplementation(() => ok({ summary: '真实交接内容', revision: 7, sourceSessionId: 'boss-a', targetProvider: 'opencode', workItemId: null, requiresStop: false }));
  vi.spyOn(api.tasks, 'roles').mockImplementation(() => ok([bossRole]));
  vi.spyOn(api.tasks, 'defaultAgent').mockImplementation(() => ok({ provider: 'codex', model: 'real-codex-model', effort: null, fastMode: false, openCodeServerId: null }));
  vi.spyOn(api.tasks, 'rolePresets').mockImplementation(() => ok({ roles: [{ id: 'boss', name: 'Boss', responsibility: '负责分工与整合', kind: 'boss', animalId: 'lion' }], animals: [{ id: 'lion', name: '狮子' }] }));
  vi.spyOn(api.tasks, 'workItem').mockImplementation(() => ok({ workItem: worker, runs: [] }));
  vi.spyOn(api.tasks, 'workItemChanges').mockImplementation(() => ok({ files: [], diff: '' }));
  vi.spyOn(api.providers, 'models').mockImplementation((provider) => ok({ models: { DEFAULT: `real-${provider}-model`, OPTIONS: [{ value: `real-${provider}-model`, label: `服务提供的 ${provider} 模型` }] } }));
  vi.spyOn(api.providers, 'openCodeServers').mockImplementation(() => ok([{ id: 'server-a', name: '真实实例 A' }]));
  vi.spyOn(api.providers, 'credentialProfiles').mockImplementation(() => ok([]));
  vi.spyOn(api.providers, 'accountQuota').mockImplementation(() => ok({ codex: { available: false, limits: [] }, opencode: { goAccounts: [] } }));
  vi.spyOn(api.tasks, 'cost').mockImplementation(() => ok({ taskId: 'task-a', tokensUsed: 42, anyUsageUnknown: false }));
  vi.spyOn(api.tasks, 'workRecords').mockImplementation(() => ok({ records: [] }));
  vi.spyOn(api.tasks, 'workRecordTags').mockImplementation(() => ok({ tags: [] }));
  vi.spyOn(api.tasks, 'memorySettings').mockImplementation(() => ok({ vaultPath: '/Users/test/.cloudcli/obsidian-vault', vaultConfigured: false, vaultWritable: true, aiMemory: { serverUrl: 'http://127.0.0.1:8765', reachable: true } }));
});

function CurrentPath() { const location = useLocation(); return <><output data-testid="path">{location.pathname}</output><output data-testid="query">{location.search}</output></>; }
function open(path = '/office/task-a', controls: ReactNode = null) {
  return render(<MemoryRouter initialEntries={[path]}><CurrentPath />{controls}<Routes><Route path="/office" element={<AgentOfficeRoute />} /><Route path="/office/:taskId" element={<AgentOfficeRoute />} /></Routes></MemoryRouter>);
}

function openMore() { fireEvent.click(screen.getByLabelText('更多操作')); }

/** Accepts the office's second confirmation before a live run is interrupted. */
async function confirmStop() { fireEvent.click(await screen.findByRole('button', { name: '确认' })); }

async function openAgentWorkspace() {
  await screen.findByLabelText('消息内容');
  if (!screen.queryByRole('dialog', { name: 'Agent 工作区' })) fireEvent.click(screen.getByLabelText('打开 Agent 工作区'));
  return screen.findByRole('dialog', { name: 'Agent 工作区' });
}

async function showWorkspace(view: '团队' | '动态' | '讨论') {
  await screen.findByLabelText('消息内容');
  if (view === '讨论') {
    const workspace = screen.queryByRole('dialog', { name: 'Agent 工作区' });
    if (workspace) fireEvent.click(within(workspace).getByLabelText('关闭 Agent 工作区'));
    return;
  }
  const workspace = await openAgentWorkspace();
  fireEvent.click(within(workspace).getByRole('button', { name: view === '团队' ? /^团队/ : /^执行/ }));
}

async function teamRole(name: string) {
  await showWorkspace('团队');
  return screen.findByRole('button', { name: `查看角色：${name}` });
}

function openProjectPicker() { fireEvent.click(screen.getByLabelText('选择项目')); }

function openComposerOptions() { fireEvent.click(screen.getByLabelText('添加内容与选项')); }

async function longPressReply(content: HTMLElement) {
  fireEvent.pointerDown(content.closest<HTMLElement>('.aui-office-message-body')!, { button: 0 });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 550)); });
  fireEvent.pointerUp(content.closest<HTMLElement>('.aui-office-message-body')!);
}

test('the chat list keeps tasks from different projects separate and workers stay inside their task', async () => {
  open('/office');
  await screen.findByRole('heading', { name: '工作区' });
  expect(screen.queryByRole('button', { name: '进入项目：应用，/repo/a' })).toBeNull();
  openMore();
  const rows = screen.getAllByRole('link', { name: /打开任务对话：/ });
  expect(rows.map((row) => row.getAttribute('href'))).toEqual(['/office/task-a', '/office/task-b']);
  fireEvent.click(rows[0]);
  await screen.findByRole('heading', { name: '登录模块' });
  expect(screen.getByTestId('path').textContent).toBe('/office/task-a');
  expect(await screen.findByText('新 Agent 继续同一任务')).toBeTruthy();
  expect(screen.queryByText('支付项目独立的对话记录')).toBeNull();
  expect(screen.queryByRole('link', { name: '返回对话列表' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '展开会话列表' }));
  expect(screen.getByRole('button', { name: '收起会话列表' }).getAttribute('aria-expanded')).toBe('true');
  fireEvent.click(screen.getByRole('link', { name: /打开任务对话：支付模块/ }));
  await screen.findByRole('heading', { name: '支付模块' });
  expect(await screen.findByText('支付项目独立的对话记录')).toBeTruthy();
  expect(screen.queryByText('旧 Agent 已完成接口说明')).toBeNull();
});

test('conversation list edits target the selected row and archive keeps another conversation open', async () => {
  const update = vi.spyOn(api.tasks, 'update').mockImplementation(() => ok({}));
  open();
  await screen.findByRole('heading', { name: '登录模块' });
  fireEvent.click(screen.getByRole('button', { name: '展开会话列表' }));
  fireEvent.click(screen.getByRole('button', { name: '对话操作：支付模块' }));
  fireEvent.click(screen.getByRole('button', { name: '编辑 / 重命名' }));
  const dialog = await screen.findByRole('dialog', { name: '管理任务' });
  expect((within(dialog).getByLabelText('任务名称') as HTMLInputElement).value).toBe('支付模块');
  fireEvent.change(within(dialog).getByLabelText('任务名称'), { target: { value: '支付接口' } });
  fireEvent.click(within(dialog).getByRole('button', { name: '保存任务' }));
  await waitFor(() => expect(update).toHaveBeenCalledWith('task-b', { title: '支付接口', goal: '实现登录' }));
  await waitFor(() => expect(screen.queryByRole('dialog', { name: '管理任务' })).toBeNull());
  fireEvent.click(screen.getByRole('button', { name: '对话操作：支付模块' }));
  fireEvent.click(within(screen.getByRole('group', { name: '管理对话：支付模块' })).getByRole('button', { name: '归档对话' }));
  await waitFor(() => expect(update).toHaveBeenCalledWith('task-b', { status: 'archived' }));
  await screen.findByText('对话已归档');
  expect(screen.getByTestId('path').textContent).toBe('/office/task-a');
});

test('deleting another conversation from its list actions preserves the current conversation', async () => {
  const remove = vi.spyOn(api.tasks, 'delete').mockImplementation(() => ok({}));
  open();
  await screen.findByRole('heading', { name: '登录模块' });
  fireEvent.click(screen.getByRole('button', { name: '展开会话列表' }));
  fireEvent.click(screen.getByRole('button', { name: '对话操作：支付模块' }));
  fireEvent.click(screen.getByRole('button', { name: '编辑 / 重命名' }));
  const dialog = await screen.findByRole('dialog', { name: '管理任务' });
  fireEvent.click(within(dialog).getByText('删除任务', { selector: 'summary' }));
  fireEvent.click(within(dialog).getByRole('button', { name: '删除任务' }));
  fireEvent.click(within(dialog).getByRole('button', { name: '确认删除任务' }));
  await waitFor(() => expect(remove).toHaveBeenCalledWith('task-b'));
  await waitFor(() => expect(screen.queryByRole('dialog', { name: '管理任务' })).toBeNull());
  expect(screen.getByTestId('path').textContent).toBe('/office/task-a');
});

test('the selected project workspace survives opening a conversation, returning and remounting', async () => {
  const view = open('/office', <Link to="/office">查看工作区</Link>);
  const filterBar = await screen.findByRole('region', { name: '项目路径选择' });
  openProjectPicker();
  fireEvent.click(await within(filterBar).findByTitle('/repo/b'));
  fireEvent.click(await screen.findByRole('link', { name: '打开任务对话：支付模块' }));
  await screen.findByRole('heading', { name: '支付模块' });
  fireEvent.click(screen.getByRole('link', { name: '查看工作区' }));
  await screen.findByRole('link', { name: '打开任务对话：支付模块' });
  expect(screen.queryByRole('link', { name: '打开任务对话：登录模块' })).toBeNull();
  expect(screen.getByTitle('/repo/b').getAttribute('aria-pressed') === 'true').toBe(true);
  view.unmount();

  open('/office');
  await screen.findByRole('link', { name: '打开任务对话：支付模块' });
  expect(screen.queryByRole('link', { name: '打开任务对话：登录模块' })).toBeNull();
  expect(screen.getByTitle('/repo/b').getAttribute('aria-pressed') === 'true').toBe(true);
});

test('explicit project URLs override the saved workspace and choosing all projects remains cleared', async () => {
  const first = open('/office?project=project-b');
  await screen.findByRole('link', { name: '打开任务对话：支付模块' });
  first.unmount();

  const explicit = open('/office?project=project-a');
  await screen.findByRole('link', { name: '打开任务对话：登录模块' });
  expect(screen.queryByRole('link', { name: '打开任务对话：支付模块' })).toBeNull();
  openProjectPicker();
  fireEvent.click(within(screen.getByRole('region', { name: '项目路径选择' })).getByRole('button', { name: /全部项目/ }));
  await screen.findByRole('link', { name: '打开任务对话：支付模块' });
  explicit.unmount();

  open('/office');
  await screen.findByRole('link', { name: '打开任务对话：登录模块' });
  expect(screen.getByRole('link', { name: '打开任务对话：支付模块' })).toBeTruthy();
  openProjectPicker();
  expect(within(screen.getByRole('region', { name: '项目路径选择' })).getByRole('button', { name: /全部项目/ }).getAttribute('aria-pressed')).toBe('true');
});

test('the list remembers multiple project selections without letting another conversation replace them', async () => {
  const list = open('/office?project=project-a%2Cproject-b');
  await screen.findByRole('link', { name: '打开任务对话：登录模块' });
  list.unmount();
  const conversation = open('/office/task-a?project=project-c');
  await screen.findByRole('heading', { name: '登录模块' });
  conversation.unmount();

  open('/office');
  await screen.findByRole('link', { name: '打开任务对话：支付模块' });
  expect(screen.getByTitle('/repo/a').getAttribute('aria-pressed') === 'true').toBe(true);
  expect(screen.getByTitle('/repo/b').getAttribute('aria-pressed') === 'true').toBe(true);
  expect(screen.getByRole('link', { name: '打开任务对话：登录模块' })).toBeTruthy();
});

test('conversation rows stay direct links without per-row management noise', async () => {
  open('/office');
  const rows = await screen.findAllByRole('link', { name: /打开任务对话：/ });
  expect(rows).toHaveLength(2);
  for (const row of rows) expect(within(row).queryByRole('button')).toBeNull();
  expect(screen.queryByRole('button', { name: /更多：/ })).toBeNull();
  expect(screen.getAllByRole('link', { name: '新对话' })).toHaveLength(1);
});

test('the workspace starts a conversation with automatic Agent allocation', async () => {
  const createdTask: TaskView = { ...task, taskId: 'created-task', projectId: 'project-c', projectName: '新应用', projectPath: '/repo/c', workItems: [], selectedRoles: [bossRole] };
  const create = vi.spyOn(api.tasks, 'createAuto').mockImplementation(() => ok(createdTask));
  vi.mocked(api.tasks.detail).mockImplementation((taskId) => ok(taskId === 'created-task' ? createdTask : task));
  open('/office?project=project-c');
  fireEvent.click(await screen.findByRole('link', { name: '新对话' }));
  fireEvent.change(await screen.findByLabelText('消息内容'), { target: { value: '完成支付接口并验证' } });
  fireEvent.click(screen.getByRole('button', { name: '发送' }));
  await waitFor(() => expect(create).toHaveBeenCalledWith(expect.objectContaining({ projectId: 'project-c', goal: '完成支付接口并验证' })));
  await waitFor(() => expect(screen.getByTestId('path').textContent).toBe('/office/created-task'));
});

test('a project search with no matches keeps the chat list and never opens a conversation', async () => {
  open('/office?project=project-a');
  await screen.findByRole('link', { name: /打开任务对话：登录模块/ });
  const search = screen.getByRole('textbox', { name: '搜索任务对话' });
  fireEvent.change(search, { target: { value: '不存在的任务' } });
  expect(screen.getByRole('heading', { name: '没有匹配的对话' })).toBeTruthy();
  expect(screen.queryByRole('button', { name: '发送' })).toBeNull();
  fireEvent.change(search, { target: { value: '' } });
  expect(screen.getByRole('link', { name: /打开任务对话：登录模块/ })).toBeTruthy();
  expect(screen.queryByRole('heading', { name: '没有匹配的对话' })).toBeNull();
});

test('creating a project filters the chat list and leaves task creation to the new-task form', async () => {
  const newProject = { projectId: 'project-new', displayName: '移动测试', fullPath: '/repo/mobile-test' };
  const createProject = vi.spyOn(api, 'createProject').mockImplementation(() => {
    vi.mocked(api.projects).mockImplementation(() => Promise.resolve(new Response(JSON.stringify([...projects, newProject]))));
    return Promise.resolve(new Response(JSON.stringify({ success: true, project: newProject }), { status: 200 }));
  });
  const createTask = vi.spyOn(api.tasks, 'createAuto').mockImplementation(() => ok(task));
  open('/office');
  openMore();
  fireEvent.click(within(screen.getByLabelText('更多操作').closest('details')!).getByRole('button', { name: /添加项目/ }));
  const dialog = await screen.findByRole('dialog');
  fireEvent.change(within(dialog).getByLabelText('Mac 上的项目目录'), { target: { value: ' /repo/mobile-test ' } });
  fireEvent.change(within(dialog).getByLabelText('项目名称'), { target: { value: ' 移动测试 ' } });
  fireEvent.click(within(dialog).getByRole('button', { name: /opencode/i }));
  fireEvent.click(within(dialog).getByRole('button', { name: '创建并进入对话' }));
  await waitFor(() => expect(createProject).toHaveBeenCalledWith({ path: '/repo/mobile-test', customName: '移动测试', provider: 'opencode' }));
  await screen.findByRole('heading', { name: '开始一个对话' });
  expect(screen.getByTestId('path').textContent).toBe('/office');
  expect(screen.getByTestId('query').textContent).toBe('?project=project-new');
  expect(createTask).not.toHaveBeenCalled();
  expect(screen.queryByText('旧 Agent 已完成接口说明')).toBeNull();
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(screen.getAllByRole('link', { name: '新对话' }).length).toBeGreaterThan(0);
});

test('failed project creation shows a web error and retains the project draft', async () => {
  vi.spyOn(api, 'createProject').mockImplementation(() => Promise.resolve(new Response(JSON.stringify({ success: false, error: { message: '项目目录不可访问' } }), { status: 400 })));
  open('/office');
  openMore();
  fireEvent.click(within(screen.getByLabelText('更多操作').closest('details')!).getByRole('button', { name: /添加项目/ }));
  const dialog = await screen.findByRole('dialog');
  fireEvent.change(within(dialog).getByLabelText('Mac 上的项目目录'), { target: { value: '/repo/missing' } });
  fireEvent.change(within(dialog).getByLabelText('项目名称'), { target: { value: '待修复项目' } });
  fireEvent.click(within(dialog).getByRole('button', { name: '创建并进入对话' }));
  expect(await within(dialog).findByRole('alert')).toHaveProperty('textContent', '项目目录不可访问');
  expect((within(dialog).getByLabelText('Mac 上的项目目录') as HTMLInputElement).value).toBe('/repo/missing');
  expect((within(dialog).getByLabelText('项目名称') as HTMLInputElement).value).toBe('待修复项目');
  expect(screen.getByTestId('query').textContent).toBe('');
});

test('the Agent workspace exposes main and worker switching while unified history keeps the original provider', async () => {
  open('/office/task-a?view=conversation');
  await screen.findByText('旧 Agent 已完成接口说明');
  expect(within(screen.getByText('旧 Agent 已完成接口说明').closest<HTMLElement>('.aui-office-message')!).getByText('OpenCode')).toBeTruthy();
  expect(screen.getByText('新 Agent 继续同一任务')).toBeTruthy();
  const workspace = await openAgentWorkspace();
  expect(within(workspace).getByRole('button', { name: '切换 Agent' })).toBeTruthy();
  expect(within(workspace).getByRole('button', { name: '切换 后端工程师 的 Agent' })).toBeTruthy();
  fireEvent.click(within(workspace).getByLabelText('关闭 Agent 工作区'));
  fireEvent.click((await teamRole('后端工程师')));
  expect(await screen.findByRole('dialog', { name: /角色工作台/ })).toBeTruthy();
  expect(screen.getByTestId('path').textContent).toBe('/office/task-a');
});

test('editing an unassigned work item keeps acceptance, file scope, read-only and provider', async () => {
  const pending = { ...worker, status: 'pending' as const, isRunning: false, assigneeSessionId: null, runAttempts: 0 };
  vi.mocked(api.tasks.detail).mockImplementation(() => ok({ ...task, workItems: [pending] }));
  const updateItem = vi.spyOn(api.tasks, 'updateWorkItem').mockImplementation(() => ok({}));
  open();
  fireEvent.click((await teamRole('后端工程师')));
  fireEvent.click(await screen.findByRole('button', { name: '高级' }));
  fireEvent.click(await screen.findByRole('button', { name: '编辑职责与依赖' }));
  fireEvent.change(await screen.findByLabelText('具体目标'), { target: { value: '检查接口' } });
  fireEvent.change(screen.getByLabelText('验收条件'), { target: { value: '给出测试结果' } });
  fireEvent.change(screen.getByLabelText('文件 / 模块责任范围'), { target: { value: 'tests/**' } });
  fireEvent.click(screen.getByLabelText('仅阅读与检查，不修改仓库'));
  await waitFor(() => expect(screen.getByLabelText('模型').textContent).toContain('服务提供的 codex 模型'));
  fireEvent.click(screen.getByRole('button', { name: '保存工作单' }));
  await waitFor(() => expect(updateItem).toHaveBeenCalledWith('work-a', expect.objectContaining({ goal: '检查接口', acceptance: '给出测试结果', scope: 'tests/**', dependencies: [], canModifyRepo: false, provider: 'codex', model: 'real-codex-model' })));
});

test('stopping one worker addresses only that worker without manual dispatch', async () => {
  const pending = { ...worker, workItemId: 'work-b', title: '前端工程师', status: 'pending' as const, isRunning: false, assigneeSessionId: null };
  vi.mocked(api.tasks.detail).mockImplementation(() => ok({ ...task, workItems: [worker, pending] }));
  const dispatch = vi.spyOn(api.tasks, 'dispatchTask').mockImplementation(() => ok({ started: ['work-b'] }));
  const stopWorker = vi.spyOn(api.tasks, 'stopWorkItem').mockImplementation(() => ok({}));
  const stopTeam = vi.spyOn(api.tasks, 'stop').mockImplementation(() => ok({}));
  open();
  fireEvent.click((await teamRole('后端工程师')));
  fireEvent.click(await screen.findByRole('button', { name: '停止员工' }));
  await confirmStop();
  await waitFor(() => expect(stopWorker).toHaveBeenCalledWith('work-a'));
  expect(stopTeam).not.toHaveBeenCalled();
  expect(dispatch).not.toHaveBeenCalled();
});

test('inline question drafts survive role detail visits and target their originating run', async () => {
  const approval = { requestId: 'request-a', executionId: 'worker-a', workItemId: 'work-a', provider: 'codex', toolName: 'AskUserQuestion', input: { questions: [{ question: '使用哪种数据库？', options: [{ label: 'SQLite' }] }] }, receivedAt: '2026-10-10T00:00:00Z', runId: 'run-a' };
  vi.mocked(api.tasks.approvals).mockImplementation(() => ok({ approvals: [approval], externalExecutions: [] }));
  const approve = vi.spyOn(api.tasks, 'resolveApproval').mockImplementation(() => ok({ sent: true }));
  open();
  await screen.findByRole('button', { name: '发送回答' });
  fireEvent.change(screen.getByLabelText('使用哪种数据库？'), { target: { value: 'SQLite' } });
  fireEvent.click((await teamRole('后端工程师')));
  expect(within(screen.getByRole('dialog')).queryByRole('button', { name: '发送回答' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '在对话中处理审批 · 1' }));
  expect((screen.getByLabelText('使用哪种数据库？') as HTMLInputElement).value).toBe('SQLite');
  fireEvent.click(screen.getByRole('button', { name: '发送回答' }));
  await waitFor(() => expect(approve).toHaveBeenCalledWith('task-a', 'request-a', expect.objectContaining({ executionId: 'worker-a', runId: 'run-a', allow: true, updatedInput: expect.objectContaining({ answers: { '使用哪种数据库？': 'SQLite' } }) })));
});

test('a failed refresh keeps loaded history and disables new actions until recovery', async () => {
  const { result } = renderHook(() => useAgentOffice('task-a', false));
  await waitFor(() => expect(result.current.history.messages).toHaveLength(2));
  vi.mocked(api.tasks.detail).mockRejectedValueOnce(new Error('服务离线'));
  await result.current.refresh();
  await waitFor(() => expect(result.current.connectionError).toBe('服务离线'));
  expect(result.current.history.messages).toHaveLength(2);
  const request = vi.fn(() => ok({}));
  expect(await result.current.act(request)).toBe(false);
  expect(request).not.toHaveBeenCalled();
  await result.current.refresh();
  await waitFor(() => expect(result.current.connectionError).toBeNull());
});

test('partial provider history failure preserves prior messages without duplicating another execution', async () => {
  const { result } = renderHook(() => useAgentOffice('task-a', false));
  await waitFor(() => expect(result.current.history.messages).toHaveLength(2));
  vi.mocked(api.tasks.history).mockImplementation(() => ok({ messages: [history[1]], errors: [{ executionId: 'boss-old', message: '无法读取旧服务' }] }));
  await result.current.refresh();
  await waitFor(() => expect(result.current.history.errors).toHaveLength(1));
  expect(result.current.history.messages.map((row) => row.id)).toEqual(['old-message', 'new-message']);
});

test('failed message send retains the users draft and reports the actual error', async () => {
  vi.spyOn(api.tasks, 'message').mockImplementation(() => Promise.resolve(new Response(JSON.stringify({ success: false, error: { code: 'TASK_BUSY', message: 'Boss 正在执行，请稍后发送' } }), { status: 409 })));
  open();
  const input = await screen.findByLabelText('消息内容');
  fireEvent.change(input, { target: { value: '补充目标不能丢失' } });
  fireEvent.click(screen.getByRole('button', { name: '排队发送' }));
  await screen.findByText('Boss 正在执行，请稍后发送');
  expect((input as HTMLTextAreaElement).value).toBe('补充目标不能丢失');
});

test('employee composer feedback uses tracked rework rather than starting an untracked worker turn', async () => {
  const delivered = { ...worker, status: 'delivered' as const, isRunning: false };
  vi.mocked(api.tasks.detail).mockImplementation(() => ok({ ...task, workItems: [delivered] }));
  const rework = vi.spyOn(api.tasks, 'reworkWorkItem').mockImplementation(() => ok({}));
  const bossMessage = vi.spyOn(api.tasks, 'message').mockImplementation(() => ok({}));
  open();
  const input = await screen.findByLabelText('消息内容');
  fireEvent.change(input, { target: { value: '@' } });
  const option = await screen.findByRole('button', { name: '后端工程师' });
  fireEvent.mouseDown(option);
  expect((input as HTMLTextAreaElement).value).toBe('@后端工程师 ');
  fireEvent.change(input, { target: { value: '@后端工程师 补充接口超时处理与测试' } });
  fireEvent.click(screen.getByRole('button', { name: '返工' }));
  await waitFor(() => expect(rework).toHaveBeenCalledWith('work-a', { feedback: '@后端工程师 补充接口超时处理与测试' }));
  expect(bossMessage).not.toHaveBeenCalled();
});

test('one @ message reaches every mentioned agent at once', async () => {
  const delivered = { ...worker, status: 'delivered' as const, isRunning: false };
  const second = { ...worker, workItemId: 'work-b', title: '前端工程师', assigneeSessionId: 'worker-b', status: 'delivered' as const, isRunning: false };
  vi.mocked(api.tasks.detail).mockImplementation(() => ok({ ...task, workItems: [delivered, second] }));
  const rework = vi.spyOn(api.tasks, 'reworkWorkItem').mockImplementation(() => ok({}));
  const bossMessage = vi.spyOn(api.tasks, 'message').mockImplementation(() => ok({}));
  open();
  const input = await screen.findByLabelText('消息内容');
  fireEvent.change(input, { target: { value: '@Boss @后端工程师 请同步接口改动' } });
  fireEvent.click(screen.getByRole('button', { name: '发送' }));
  await waitFor(() => expect(bossMessage).toHaveBeenCalledWith('task-a', { content: '@Boss @后端工程师 请同步接口改动', autoAssignRoles: true }));
  await waitFor(() => expect(rework).toHaveBeenCalledWith('work-a', { feedback: '@Boss @后端工程师 请同步接口改动' }));
  expect(rework).toHaveBeenCalledTimes(1);
});

test('project context starts collapsed and follows the shared dark preference', async () => {
  document.documentElement.classList.add('dark');
  const view = open('/office?project=project-a');
  try {
    await screen.findByRole('link', { name: /打开任务对话：登录模块/ });
    expect(screen.getByLabelText('选择项目').closest('details')?.open).toBe(false);
    expect(document.documentElement.classList.contains('dark')).toBe(true);
    expect(document.documentElement.dataset.officeTheme).toBe('dark');
    expect(view.container.querySelector('[class*="office-theme-"]')).toBeNull();
    openProjectPicker();
    fireEvent.click(screen.getByTitle('/repo/b'));
    await screen.findByRole('link', { name: /打开任务对话：支付模块/ });
    expect(screen.getByLabelText('选择项目').closest('details')?.open).toBe(false);
    expect(screen.queryByRole('link', { name: /打开任务对话：登录模块/ })).toBeNull();
  } finally {
    view.unmount();
    document.documentElement.classList.remove('dark');
  }
});

test('solo task shows its role and keeps Agent switching available', async () => {
  vi.mocked(api.tasks.detail).mockImplementation(() => ok({ ...task, selectedRoles: [{ ...bossRole, projectId: 'project-a', kind: 'solo', name: '牛马' }], workItems: [] }));
  open('/office/task-a');
  const input = await screen.findByLabelText('消息内容');
  const workspace = await openAgentWorkspace();
  expect(within(workspace).getByRole('button', { name: '切换 Agent' })).toBeTruthy();
  fireEvent.click(within(workspace).getByLabelText('关闭 Agent 工作区'));
  expect((await teamRole('牛马'))).toBeTruthy();
  await showWorkspace('讨论');
  fireEvent.change(input, { target: { value: '@' } });
  expect(await screen.findByRole('button', { name: '牛马' })).toBeTruthy();
  expect(screen.queryByRole('button', { name: '让 Boss 分工' })).toBeNull();
  expect(screen.queryByRole('button', { name: '＋ 分配工作' })).toBeNull();
  expect(screen.queryByRole('button', { name: '继续未完成工作' })).toBeNull();
});

test('the new conversation composer follows the mobile visible viewport while its draft stays editable', async () => {
  const originalViewport = Object.getOwnPropertyDescriptor(window, 'visualViewport');
  const viewport = Object.assign(new EventTarget(), { height: 590, offsetTop: 0 });
  Object.defineProperty(window, 'visualViewport', { configurable: true, value: viewport });
  const rendered = open('/office/new?project=project-b');
  try {
    const draft = await screen.findByLabelText('消息内容');
    fireEvent.change(draft, { target: { value: '键盘打开后继续填写' } });
    fireEvent.focus(draft);
    viewport.height = 310;
    viewport.offsetTop = 22;
    viewport.dispatchEvent(new Event('resize'));
    expect(document.documentElement.style.getPropertyValue('--office-visual-height')).toBe('310px');
    expect(document.documentElement.style.getPropertyValue('--office-visual-top')).toBe('22px');
    expect((draft as HTMLTextAreaElement).value).toBe('键盘打开后继续填写');
    expect(screen.getByRole('button', { name: '发送' })).toBeTruthy();
  } finally {
    rendered.unmount();
    if (originalViewport) Object.defineProperty(window, 'visualViewport', originalViewport);
    else Reflect.deleteProperty(window, 'visualViewport');
  }
});

test('automatic allocation reports planning and offers task-local recovery on failure', async () => {
  vi.mocked(api.tasks.detail).mockImplementation(() => ok({ ...task, isRunning: false, bossStatus: 'idle', workItems: [], autoConfiguration: { status: 'failed', mode: null, error: '自动分析失败，请重试' } }));
  const retry = vi.spyOn(api.tasks, 'retryAuto').mockImplementation(() => ok({ ...task, autoConfiguration: { status: 'planning', mode: null, error: null } }));
  const dispatch = vi.spyOn(api.tasks, 'dispatchTask').mockImplementation(() => ok({}));
  open('/office/task-a');
  await screen.findByText(/上次自动分工失败（当前没有任务执行）：自动分析失败，请重试/);
  // The conversation no longer shows recovery controls and the UI never retries or dispatches by itself.
  expect(screen.queryByRole('button', { name: '继续自动安排' })).toBeNull();
  expect(screen.queryByRole('button', { name: '配置所需角色' })).toBeNull();
  expect(retry).not.toHaveBeenCalled();
  expect(dispatch).not.toHaveBeenCalled();
  expect(screen.getByRole('button', { name: '重发' })).toBeTruthy();
});

test('a failed team employee retries its work instead of repeating completed planning', async () => {
  vi.mocked(api.tasks.detail).mockImplementation(() => ok({ ...task, isRunning: false, bossStatus: 'idle', workItems: [{ ...worker, status: 'failed', isRunning: false }], autoConfiguration: { status: 'failed', mode: 'team', error: '依赖交付合并失败' } }));
  const retry = vi.spyOn(api.tasks, 'retryWorkItem').mockImplementation(() => ok(worker));
  const replan = vi.spyOn(api.tasks, 'retryAuto').mockImplementation(() => ok(task));
  open('/office/task-a');
  await screen.findByText('有工作单执行失败');
  expect(screen.queryByText('分工遇到问题')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '重发' }));
  await waitFor(() => expect(retry).toHaveBeenCalledWith(worker.workItemId));
  expect(replan).not.toHaveBeenCalled();
});

test('idle tasks identify a stored planner busy error as a previous failed attempt', async () => {
  vi.mocked(api.tasks.detail).mockImplementation(() => ok({ ...task, isRunning: false, bossStatus: 'idle', workItems: [], autoConfiguration: { status: 'failed', mode: null, error: '项目已有agent正在执行，请等待或停止后重试' } }));
  open('/office/task-a');
  await screen.findByText(/上次自动分工失败（当前没有任务执行）：项目已有agent正在执行，请等待或停止后重试/);
  expect(screen.queryByRole('button', { name: '继续自动安排' })).toBeNull();
});

test('pending approvals are answered directly in the conversation', async () => {
  vi.mocked(api.tasks.approvals).mockImplementation(() => ok({ approvals: [{ requestId: 'fixed-approval', executionId: 'worker-a', workItemId: 'work-a', provider: 'codex', toolName: 'shell', input: { command: 'npm test' }, receivedAt: '2026-10-10T00:00:00Z', runId: 'run-a' }], externalExecutions: [] }));
  open('/office/task-a?view=conversation');
  const pending = await screen.findByRole('article', { name: '对话审批' });
  expect(pending.closest<HTMLElement>('.aui-office-viewport')).not.toBeNull();
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(screen.getByRole('button', { name: '批准' })).toBeTruthy();
});

test('the new conversation reports failure and preserves its goal for retry', async () => {
  const create = vi.spyOn(api.tasks, 'createAuto').mockImplementation(() => Promise.resolve(new Response(JSON.stringify({ success: false, error: { message: '默认 Agent 暂时不可用' } }), { status: 409 })));
  open('/office/new?project=project-c');
  const goal = await screen.findByLabelText('消息内容');
  fireEvent.change(goal, { target: { value: '实现列表并验证' } });
  fireEvent.click(screen.getByRole('button', { name: '发送' }));
  await screen.findByText('默认 Agent 暂时不可用');
  expect(create).toHaveBeenCalledWith(expect.objectContaining({ projectId: 'project-c', goal: '实现列表并验证' }));
  expect((screen.getByLabelText('消息内容') as HTMLTextAreaElement).value).toBe('实现列表并验证');
});

test('room bubbles preserve historical role avatars and memos while user messages stay on the user side', async () => {
  vi.mocked(api.tasks.detail).mockImplementation(() => ok({ ...task, selectedRoles: [{ ...bossRole, note: '当前协调备注' }] }));
  vi.mocked(api.tasks.history).mockImplementation(() => ok({ messages: [
    { ...history[0], authorName: '历史工程师', authorRoleId: 'old-role', authorAnimalId: 'fox', authorNote: '只负责接口', content: '接口已交付' },
    { ...history[1], id: 'user-message', role: 'user', content: '请继续验证' },
  ], errors: [] }));
  open('/office/task-a?view=conversation');
  const original = (await screen.findByText('接口已交付')).closest<HTMLElement>('.aui-office-message')!;
  expect(original.getAttribute('data-role')).toBe('assistant');
  expect(within(original).getByText('只负责接口')).toBeTruthy();
  expect(within(original).queryByText('历史工程师')).toBeNull();
  expect(within(original).queryByText('当前协调备注')).toBeNull();
  expect(original.querySelector('.office-animal-avatar')).not.toBeNull();
  const user = screen.getByText('请继续验证').closest<HTMLElement>('.aui-office-message')!;
  expect(user.getAttribute('data-role')).toBe('user');
  expect(within(user).getByText('我')).toBeTruthy();
  expect(user.querySelector('.office-agent-icon')).toBeNull();
  expect(user.querySelector('.aui-office-message-role')).toBeNull();
});

test('conversation author rows omit the memo entirely when no note exists', async () => {
  open('/office/task-a?view=conversation');
  const bubble = await screen.findByText('旧 Agent 已完成接口说明');
  expect(screen.queryByText('暂无备注')).toBeNull();
  const article = bubble.closest<HTMLElement>('.aui-office-message')!;
  expect(article.querySelector('.aui-office-message-name')?.textContent).toBe('Boss');
});

test('actual API brands stay consistent in role strips, event cards and original history', async () => {
  const profile: CredentialProfile = { credentialId: 'glm-route', name: 'GLM 测试', kind: 'glm', plan: null, baseUrl: 'https://example.test', models: ['glm-5'], defaultModel: 'glm-5', maskedKey: '***', configured: true, createdAt: '', updatedAt: '', verification: { status: 'unknown', message: null, checkedAt: null } };
  const lead = { ...bossRole, provider: 'opencode' as const, credentialId: 'glm-route' };
  const engineer = { ...lead, roleId: 'role-engineer', name: '工程师', kind: 'worker' as const, animalId: 'fox', note: '接口检查' };
  const assigned = { ...worker, roleId: engineer.roleId, title: engineer.name, provider: 'opencode' as const, credentialId: 'glm-route' };
  const brandedTask: TaskView = { ...task, provider: 'opencode', bossStatus: 'running', selectedRoles: [lead, engineer], workItems: [assigned], timeline: [{ eventId: 3, type: 'work_item_started', executionId: 'worker-a', workItemId: 'work-a', createdAt: '2026-10-10T00:01:30Z', payload: {} }], executions: [{ ...task.executions[1], provider: 'opencode', credentialId: 'glm-route' }, { ...task.executions[2], provider: 'opencode', credentialId: 'glm-route' }] };
  vi.mocked(api.tasks.detail).mockImplementation(() => ok(brandedTask));
  vi.mocked(api.providers.credentialProfiles).mockImplementation(() => ok([profile]));
  vi.spyOn(api.providers, 'credentialProfileQuota').mockImplementation(() => ok({ status: 'unavailable', windows: [] }));
  vi.mocked(api.tasks.history).mockImplementation(() => ok({ messages: [{ ...history[0], credentialKind: 'deepseek', authorName: '旧负责人' }], errors: [] }));
  open('/office/task-a?view=conversation');
  const role = (await teamRole('接口检查'));
  await waitFor(() => expect(role.querySelector('.office-agent-icon')?.getAttribute('data-agent')).toBe('glm'));
  expect(role.querySelector('.office-avatar-agent .office-agent-icon')?.getAttribute('data-agent')).toBe('glm');
  expect(role.querySelector('strong .office-agent-icon')).toBeNull();
  expect(role.closest('.office-workspace-agent')!.querySelector('.office-agent-icon')?.getAttribute('data-agent')).toBe('glm');
  expect(role.closest('.office-workspace-agent')!.querySelector('.office-avatar-agent .office-agent-icon')?.getAttribute('data-agent')).toBe('glm');
  expect(role.closest('.office-workspace-agent')!.querySelector('.aui-office-message-name .office-agent-icon')).toBeNull();
  const historical = screen.getByText('旧 Agent 已完成接口说明').closest<HTMLElement>('.aui-office-message')!;
  expect(within(historical).getByText('DeepSeek')).toBeTruthy();
  expect(historical.querySelector('.office-agent-icon')?.getAttribute('data-agent')).toBe('deepseek');
  // The group chat renders the milestone as an event card whose subject avatar carries the same brand.
  await showWorkspace('动态');
  const subject = (await screen.findByText('员工开工')).closest<HTMLElement>('.office-event-card')!.querySelector('.office-event-subject');
  expect(subject?.querySelector('.office-agent-icon')?.getAttribute('data-agent')).toBe('glm');
  expect(subject?.textContent).toContain(engineer.note);
});

test('ordinary assistant JSON stays visible as message content', async () => {
  vi.mocked(api.tasks.history).mockImplementation(() => ok({ messages: [
    { ...history[1], id: 'json-message', content: '{"internal":"prompt","nested":{"a":1}}' },
  ], errors: [] }));
  open('/office/task-a?view=conversation');
  const content = await screen.findByText('{"internal":"prompt","nested":{"a":1}}');
  expect(content.closest('details')).toBeNull();
});

test('a task without any usable Agent waits in state instead of opening manual role configuration', async () => {
  vi.mocked(api.tasks.roles).mockImplementation(() => ok([]));
  vi.mocked(api.tasks.detail).mockImplementation(() => ok({ ...task, autoConfiguration: { status: 'needs_configuration', mode: null, error: '暂无可规划的 Agent', requiredRoleIds: [] } }));
  const retry = vi.spyOn(api.tasks, 'retryAuto').mockImplementation(() => ok(task));
  open('/office/task-a');
  await screen.findByText(/没有可用的默认或规划 Agent/);
  expect(screen.queryByRole('button', { name: '配置所需角色' })).toBeNull();
  expect(screen.queryByRole('button', { name: '继续自动安排' })).toBeNull();
  expect(retry).not.toHaveBeenCalled();
  // The conversation stays usable: the composer accepts a fresh message even during this wait.
  const composer = screen.getByLabelText('消息内容') as HTMLTextAreaElement;
  expect(composer.disabled).toBe(false);
  expect(screen.queryByRole('button', { name: '停止当前角色' }) ?? screen.getByRole('button', { name: '排队发送' })).toBeTruthy();
});

test('the task page is a single conversation with only core tools in More', async () => {
  open();
  await screen.findByText('新 Agent 继续同一任务');
  // An employee is running, so the composer offers stop/queued controls instead of plain sending.
  expect(screen.getByRole('button', { name: '停止当前角色' })).toBeTruthy();
  expect(screen.getByLabelText('任务聊天室').querySelectorAll('.aui-office-message')).toHaveLength(3);
  expect(screen.queryByRole('navigation', { name: '任务视图' })).toBeNull();
  expect(screen.queryByRole('navigation', { name: '主导航' })).toBeNull();
  expect(document.querySelector('.office-topbar')).toBeNull();
  openMore();
  const menu = screen.getByLabelText('更多操作').closest('details')!;
  for (const label of ['共享工作记录', '编辑对话', '归档对话', '设置与账户']) {
    expect(within(menu).getByRole('button', { name: label })).toBeTruthy();
  }
  for (const removed of ['转为 Skill', '停止团队', '刷新实际状态', '旧 Agent 对话']) expect(within(menu).queryByText(removed)).toBeNull();
  fireEvent.click(within(menu).getByRole('button', { name: '共享工作记录' }));
  // The shared records drawer overlays the same conversation instead of navigating away.
  await screen.findByText('同一项目下的 Agent 共享交付与结论');
  expect(screen.getByLabelText('消息内容')).toBeTruthy();
});

const archivedRecord = (vaultPath: string) => ({ recordId: 'record-a', taskId: 'task-a', workItemId: null, employeeName: '后端工程师', provider: 'codex', title: '登录接口交付', summary: null, files: null, tests: null, tags: [], projectPath: null, vaultPath, aiMemoryMirror: 'stored', tokensUsed: 0, createdAt: '2026-10-27T00:00:00Z' });

async function openRecords() {
  open();
  await screen.findByText('新 Agent 继续同一任务');
  openMore();
  fireEvent.click(within(screen.getByLabelText('更多操作').closest('details')!).getByRole('button', { name: '共享工作记录' }));
  await screen.findByText('同一项目下的 Agent 共享交付与结论');
}

test.each([
  ['default', '/Users/test/.cloudcli/obsidian-vault/员工工作志/2026-10-27-a.md', false],
  ['configured', '/Users/test/ai-memory-vault/员工工作志/2026-10-27-b.md', true],
])('work records never expose the physical memory path for a %s vault', async (_label, vaultPath, configured) => {
  vi.mocked(api.tasks.memorySettings).mockImplementation(() => ok({ vaultPath, vaultConfigured: configured, vaultWritable: true, aiMemory: { serverUrl: 'http://127.0.0.1:8765', reachable: true } }));
  vi.mocked(api.tasks.workRecords).mockImplementation(() => ok({ records: [archivedRecord(vaultPath)] }));
  await openRecords();
  await screen.findByText('登录接口交付');
  expect(screen.getByText('笔记：本机工作记忆')).toBeTruthy();
  expect(screen.queryByText(new RegExp(vaultPath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))).toBeNull();
  expect(document.body.innerHTML).not.toMatch(/obsidian/i);
  expect(document.body.innerHTML).not.toMatch(/ai-memory/i);
});

test('a configured memory location is edited through a blank draft instead of showing its path', async () => {
  const configuredPath = '/Users/test/.cloudcli/obsidian-vault';
  vi.mocked(api.tasks.memorySettings).mockImplementation(() => ok({ vaultPath: configuredPath, vaultConfigured: true, vaultWritable: true, aiMemory: { serverUrl: null, reachable: false } }));
  const update = vi.spyOn(api.tasks, 'updateMemorySettings').mockImplementation(() => ok({ vaultPath: '/Users/test/new-place', vaultConfigured: true, vaultWritable: true, aiMemory: { serverUrl: null, reachable: false } }));
  await openRecords();
  expect(await screen.findByText('本机工作记忆 · 自定义位置')).toBeTruthy();
  expect(screen.queryByLabelText('工作记忆保存位置')).toBeNull();
  expect(document.body.innerHTML).not.toMatch(/obsidian/i);
  fireEvent.click(screen.getByRole('button', { name: '修改位置' }));
  const input = screen.getByLabelText('工作记忆保存位置') as HTMLInputElement;
  expect(input.value).toBe('');
  expect(input.placeholder).toContain('留空恢复默认');
  expect(document.body.innerHTML).not.toMatch(/obsidian/i);
  fireEvent.change(input, { target: { value: '/Users/test/new-place' } });
  fireEvent.click(screen.getByRole('button', { name: '保存' }));
  await waitFor(() => expect(update).toHaveBeenCalledWith({ vaultPath: '/Users/test/new-place' }));
  await screen.findByText('本机工作记忆 · 自定义位置');
  expect(screen.queryByLabelText('工作记忆保存位置')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '恢复默认' }));
  await waitFor(() => expect(update).toHaveBeenLastCalledWith({ vaultPath: null }));
});

test('the workspace opens shared settings from More', async () => {
  open('/office');
  await screen.findByRole('heading', { name: '工作区' });
  openMore();
  fireEvent.click(screen.getByRole('button', { name: '设置与账户' }));
  expect(await screen.findByText('服务设置')).toBeTruthy();
  expect(screen.queryByRole('link', { name: '旧 Agent 对话' })).toBeNull();
});

test('chat draft and uploaded attachments survive the employee panel and are sent exactly once', async () => {
  const attachment = { path: '/tmp/uploads/spec.txt', name: 'spec.txt', mimeType: 'text/plain', size: 4 };
  vi.spyOn(api.assets, 'uploadFiles').mockImplementation(() => Promise.resolve(new Response(JSON.stringify({ attachments: [attachment] }), { status: 200 })));
  const message = vi.spyOn(api.tasks, 'message').mockImplementation(() => ok({}));
  open();
  const draft = await screen.findByLabelText('消息内容');
  fireEvent.change(draft, { target: { value: '根据附件实现功能' } });
  fireEvent.change(screen.getByLabelText('选择附件'), { target: { files: [new File(['spec'], 'spec.txt', { type: 'text/plain' })] } });
  await screen.findByText('已上传');
  fireEvent.click((await teamRole('后端工程师')));
  await screen.findByRole('dialog', { name: /角色工作台/ });
  // The composer draft and its attachments are owned by the chat, not the overlay.
  expect(screen.getByLabelText('消息内容')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '关闭员工详情' }));
  expect((screen.getByLabelText('消息内容') as HTMLTextAreaElement).value).toBe('根据附件实现功能');
  expect(screen.getByText('spec.txt')).toBeTruthy();
  await showWorkspace('讨论');
  openComposerOptions();
  fireEvent.click(screen.getByRole('switch', { name: '自动分配角色' }));
  openComposerOptions();
  fireEvent.click(screen.getByRole('button', { name: '发送' }));
  await waitFor(() => expect(message).toHaveBeenCalledWith('task-a', { content: '根据附件实现功能', autoAssignRoles: false, attachments: [attachment] }));
  await waitFor(() => expect((screen.getByLabelText('消息内容') as HTMLTextAreaElement).value).toBe(''));
  expect(screen.queryByRole('list', { name: '待发送附件' })).toBeNull();
  expect(api.assets.uploadFiles).toHaveBeenCalledOnce();
});

test('conversation preserves a readers history position and follows replies after returning to the latest message', async () => {
  open();
  await screen.findByText('新 Agent 继续同一任务');
  const room = screen.getByLabelText('任务聊天室');
  let height = 1000;
  Object.defineProperty(room, 'scrollHeight', { configurable: true, get: () => height });
  Object.defineProperty(room, 'clientHeight', { configurable: true, value: 200 });
  room.scrollTop = 800;
  fireEvent.scroll(room);
  fireEvent.wheel(room, { deltaY: -700 });
  room.scrollTop = 100;
  fireEvent.scroll(room);
  vi.mocked(api.tasks.history).mockImplementation(() => ok({ messages: [...history, { ...history[1], id: 'later-reply', timestamp: '2026-10-10T00:02:00Z', content: '新进度' }], errors: [] }));
  fireEvent(document, new Event('visibilitychange'));
  await screen.findByText('新进度');
  expect(room.scrollTop).toBe(100);
  fireEvent.click(screen.getByRole('button', { name: '查看最新消息' }));
  await waitFor(() => expect(room.scrollTop).toBe(800));
  height = 1200;
  vi.mocked(api.tasks.history).mockImplementation(() => ok({ messages: [...history, { ...history[1], id: 'latest-reply', timestamp: '2026-10-10T00:03:00Z', content: '最终进度' }], errors: [] }));
  fireEvent(document, new Event('visibilitychange'));
  await screen.findByText('最终进度');
  await waitFor(() => expect(room.scrollTop).toBe(1000));
});

test('attachment-only history remains visible in the room without a text body', async () => {
  vi.mocked(api.tasks.history).mockImplementation(() => ok({ messages: [{ ...history[1], id: 'file-only', role: 'user', content: '', files: [{ path: '/tmp/uploads/design.txt', name: 'design.txt', mimeType: 'text/plain', size: 50 }] }], errors: [] }));
  open();
  const file = await screen.findByText('design.txt');
  expect(file.closest<HTMLElement>('.aui-office-message')?.getAttribute('data-role')).toBe('user');
});

test.each([['office'], ['changes'], ['conversation']])('legacy view links still open the same single conversation for %s', async (view) => {
  open(`/office/task-a?view=${view}`);
  await screen.findByRole('heading', { name: '登录模块' });
  expect(screen.queryByRole('navigation', { name: '任务视图' })).toBeNull();
  expect(await screen.findByText('旧 Agent 已完成接口说明')).toBeTruthy();
  // An employee is running, so the composer offers stop/queued controls over the single conversation.
  expect(screen.getByRole('button', { name: '停止当前角色' })).toBeTruthy();
});

test('parallel roles keep status in their own messages and stopping the lead preserves the draft', async () => {
  let current = { ...task, bossStatus: 'running' as TaskView['bossStatus'], selectedRoles: [{ ...bossRole, note: '负责协调' }] };
  vi.mocked(api.tasks.detail).mockImplementation(() => ok(current));
  vi.mocked(api.tasks.history).mockImplementation(() => ok({ messages: [...history, { ...history[1], id: 'live-tool', kind: 'tool_use', toolName: 'shell', timestamp: '2026-10-10T00:02:00Z' }], errors: [] }));
  const stop = vi.spyOn(api.tasks, 'stopBoss').mockImplementation(() => { current = { ...current, bossStatus: 'idle' }; return ok(current); });
  const stopTeam = vi.spyOn(api.tasks, 'stop').mockImplementation(() => ok({}));
  const message = vi.spyOn(api.tasks, 'message').mockImplementation(() => ok({}));
  open();
  // Each running role owns its inline status; tool payload text may repeat a reply.
  await screen.findAllByText('新 Agent 继续同一任务');
  const live = screen.getAllByLabelText('执行中的 Agent').find((element) => element.textContent?.includes('执行工具：shell'))!;
  expect(live.closest<HTMLElement>('.aui-office-message-main')).not.toBeNull();
  expect(screen.getAllByLabelText('执行中的 Agent')).toHaveLength(2);
  const runningRow = (await teamRole('负责协调'));
  expect(runningRow.closest('.office-workspace-lead')).not.toBeNull();
  expect(runningRow.closest('.office-workspace-lead')?.querySelector('.office-workspace-state')?.textContent).toContain('执行中');
  expect(document.querySelector('.aui-office-viewport .office-execution-activity')).toBeNull();
  await showWorkspace('讨论');
  openComposerOptions();
  fireEvent.click(screen.getByRole('switch', { name: '自动分配角色' }));
  openComposerOptions();
  const input = screen.getByLabelText('消息内容');
  fireEvent.change(input, { target: { value: '下一条要求' } });
  // A non-empty draft offers a queued send; the composer stop control needs an empty draft.
  expect(screen.getByRole('button', { name: '排队发送' })).toBeTruthy();
  expect(screen.queryByRole('button', { name: '停止当前角色' })).toBeNull();
  expect(message).not.toHaveBeenCalled();
  // Stopping through the role workbench still stops only the lead and keeps the draft.
  fireEvent.click((await teamRole('负责协调')));
  fireEvent.click(await screen.findByRole('button', { name: '停止Boss' }));
  await confirmStop();
  await waitFor(() => expect(stop).toHaveBeenCalledWith('task-a', 'boss-a'));
  fireEvent.click(screen.getByRole('button', { name: '关闭员工详情' }));
  await showWorkspace('讨论');
  await screen.findByRole('button', { name: '发送' });
  expect((input as HTMLTextAreaElement).value).toBe('下一条要求');
  expect((await teamRole('负责协调')).closest('.office-workspace-lead')?.querySelector('.office-workspace-state')?.textContent).toContain('待命');
  expect((await teamRole('后端工程师'))).toBeTruthy();
  expect(stopTeam).not.toHaveBeenCalled();
});

test('a worker can be stopped in the room without stopping the team', async () => {
  let current = task;
  vi.mocked(api.tasks.detail).mockImplementation(() => ok(current));
  const stop = vi.spyOn(api.tasks, 'stopWorkItem').mockImplementation(() => { current = { ...task, workItems: [{ ...worker, status: 'cancelled', isRunning: false }] }; return ok({}); });
  const teamStop = vi.spyOn(api.tasks, 'stop').mockImplementation(() => ok({}));
  open();
  fireEvent.click((await teamRole('后端工程师')));
  fireEvent.click(await screen.findByRole('button', { name: '停止员工' }));
  await confirmStop();
  await waitFor(() => expect(stop).toHaveBeenCalledWith('work-a'));
  fireEvent.click(await screen.findByRole('button', { name: '关闭员工详情' }));
  await screen.findByText('已停止此员工，其他员工继续执行');
  expect((await teamRole('后端工程师'))).toBeTruthy();
  expect(teamStop).not.toHaveBeenCalled();
});

test('stopping a running role needs a second confirmation and cancel leaves it working', async () => {
  const stop = vi.spyOn(api.tasks, 'stopBoss').mockImplementation(() => ok({}));
  open();
  fireEvent.click(await screen.findByRole('button', { name: '停止当前角色' }));
  const dialog = await screen.findByRole('dialog');
  expect(dialog.textContent).toContain('仍在执行');
  fireEvent.click(within(dialog).getByRole('button', { name: '取消' }));
  expect(stop).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: '停止当前角色' }));
  fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: '确认' }));
  await waitFor(() => expect(stop).toHaveBeenCalledWith('task-a', 'boss-a'));
});

test('stopping the whole team also asks for confirmation', async () => {
  const stop = vi.spyOn(api.tasks, 'stop').mockImplementation(() => ok({}));
  open();
  await showWorkspace('动态');
  fireEvent.click(within(screen.getByRole('dialog', { name: 'Agent 工作区' })).getByRole('button', { name: '全部停止' }));
  const dialog = (await screen.findAllByRole('dialog')).find((item) => item.textContent?.includes('团队仍在执行'));
  expect(dialog).toBeTruthy();
  fireEvent.click(within(dialog!).getByRole('button', { name: '确认' }));
  await waitFor(() => expect(stop).toHaveBeenCalledWith('task-a'));
});

test('slow history does not freeze fresh running status or keep a stop action locked', async () => {
  let finishHistory: (response: Response) => void = () => {};
  vi.mocked(api.tasks.history).mockImplementation(() => new Promise((resolve) => { finishHistory = resolve; }));
  vi.mocked(api.tasks.detail).mockImplementation(() => ok({ ...task, bossStatus: 'running' }));
  const stop = vi.spyOn(api.tasks, 'stopBoss').mockImplementation(() => ok({}));
  const { result } = renderHook(() => useAgentOffice('task-a', false));
  await waitFor(() => expect(result.current.task?.bossStatus).toBe('running'));
  expect(result.current.loading).toBe(false);
  expect(result.current.historyLoading).toBe(true);
  vi.mocked(api.tasks.detail).mockImplementation(() => ok({ ...task, bossStatus: 'idle' }));
  expect(await result.current.act(() => api.tasks.stopBoss('task-a', 'boss-a'))).toBe(true);
  expect(stop).toHaveBeenCalledOnce();
  expect(result.current.busy).toBe(false);
  expect(result.current.task?.bossStatus).toBe('idle');
  finishHistory(new Response(JSON.stringify({ success: true, data: { messages: history, errors: [] } })));
  await waitFor(() => expect(result.current.history.messages).toHaveLength(2));
  expect(result.current.historyLoading).toBe(false);
});

test('chat follows streaming text and compact layouts only while the reader was at the end', async () => {
  let rows = history;
  vi.mocked(api.tasks.history).mockImplementation(() => ok({ messages: rows, errors: [] }));
  open();
  await screen.findByText('新 Agent 继续同一任务');
  const area = screen.getByLabelText('任务聊天室');
  let height = 300;
  let contentHeight = 1000;
  Object.defineProperties(area, { clientHeight: { configurable: true, get: () => height }, scrollHeight: { configurable: true, get: () => contentHeight } });
  area.scrollTop = 1000;
  fireEvent.scroll(area);
  expect(area.scrollTop).toBe(1000);
  height = 80;
  fireEvent.scroll(area);
  expect(area.scrollTop).toBe(1000);
  contentHeight = 1600;
  rows = [history[0], { ...history[1], content: '同一条回复的流式更新' }];
  fireEvent(window, new Event('online'));
  await screen.findByText('同一条回复的流式更新');
  await waitFor(() => expect(area.scrollTop).toBe(1520));
  area.scrollTop = 1500;
  fireEvent.scroll(area);
  expect(area.scrollTop).toBe(1500);
  area.scrollTop = 200;
  fireEvent.scroll(area);
  contentHeight = 2200;
  rows = [...rows, { ...history[1], id: 'next-reply', content: '新消息保持阅读位置' }];
  fireEvent(window, new Event('online'));
  await screen.findByText('新消息保持阅读位置');
  expect(area.scrollTop).toBe(200);
  expect(screen.getByRole('button', { name: '查看最新消息' })).toBeTruthy();
  height = 50;
  fireEvent(window, new Event('resize'));
  expect(area.scrollTop).toBe(200);
});

test('the task heading reports active workers even when the idle coordinator can receive messages', async () => {
  open();
  (await teamRole('后端工程师'));
  expect(document.querySelector('.office-header-title small')?.textContent).toBe('应用 · 执行中');
  await showWorkspace('讨论');
  openComposerOptions();
  fireEvent.click(screen.getByRole('switch', { name: '自动分配角色' }));
  openComposerOptions();
  expect(screen.getByRole('button', { name: '发送' })).toBeTruthy();
  expect(screen.queryByRole('button', { name: '停止当前角色' })).toBeNull();
});

test('live token usage pushes refresh the task cost promptly', async () => {
  const cost = vi.spyOn(api.tasks, 'cost').mockImplementation(() => ok({ taskId: 'task-a', tokensUsed: 123, anyUsageUnknown: false }));
  const view = renderHook(() => useAgentOffice('task-a', false));
  await waitFor(() => expect(view.result.current.task).not.toBeNull());
  // Only this task's own sessions should trigger a refresh.
  for (const listener of wsState.listeners) listener({ kind: 'token_usage', sessionId: 'some-other-session' });
  for (const listener of wsState.listeners) listener({ kind: 'token_usage', sessionId: 'worker-a' });
  await waitFor(() => expect(cost).toHaveBeenCalledWith('task-a'));
  await waitFor(() => expect(view.result.current.task?.cost.tokensUsed).toBe(123));
});

test('accepted sends preserve newer typing and task drafts restore after returning to the room', async () => {
  let finishSend: (response: Response) => void = () => {};
  const message = vi.spyOn(api.tasks, 'message').mockImplementation(() => new Promise((resolve) => { finishSend = resolve; }));
  const view = open();
  const input = await screen.findByLabelText('消息内容');
  await showWorkspace('讨论');
  openComposerOptions();
  fireEvent.click(screen.getByRole('switch', { name: '自动分配角色' }));
  openComposerOptions();
  fireEvent.change(input, { target: { value: '这一条已提交' } });
  const sendButton = screen.getByRole('button', { name: '发送' });
  fireEvent.click(sendButton);
  // A second tap in the same burst must not dispatch another turn.
  fireEvent.click(sendButton);
  await waitFor(() => expect(message).toHaveBeenCalledOnce());
  expect(screen.getByRole('button', { name: '发送' }).querySelector('svg')).toBeTruthy();
  expect((input as HTMLTextAreaElement).disabled).toBe(false);
  fireEvent.change(input, { target: { value: '发送期间补充的新草稿' } });
  finishSend(new Response(JSON.stringify({ success: true, data: {} })));
  await waitFor(() => expect((screen.getByRole('button', { name: '发送' }) as HTMLButtonElement).disabled).toBe(false));
  expect(readDraftText('office:task-a')).toBe('发送期间补充的新草稿');
  view.unmount();
  const other = open('/office/task-b');
  expect((await screen.findByLabelText('消息内容') as HTMLTextAreaElement).value).toBe('');
  other.unmount();
  open();
  expect((await screen.findByLabelText('消息内容') as HTMLTextAreaElement).value).toBe('发送期间补充的新草稿');
});

test('remote task drafts restore through the shared draft store across task revisits', async () => {
  vi.spyOn(api.user, 'drafts').mockResolvedValue(new Response(JSON.stringify({ drafts: [{ scope: 'office:task-a', text: '手机保存的草稿' }] })));
  await hydrateChatDrafts();
  const taskView = open();
  expect((await screen.findByLabelText('消息内容') as HTMLTextAreaElement).value).toBe('手机保存的草稿');
  fireEvent.change(screen.getByLabelText('消息内容'), { target: { value: '离开聊天室前的最新草稿' } });
  expect(readDraftText('office:task-a')).toBe('离开聊天室前的最新草稿');
  taskView.unmount();
  open();
  expect((await screen.findByLabelText('消息内容') as HTMLTextAreaElement).value).toBe('离开聊天室前的最新草稿');
});

test('running lead messages queue automatically and the queued bubble guides on demand', async () => {
  vi.mocked(api.tasks.detail).mockImplementation(() => ok({ ...task, bossStatus: 'running' }));
  const message = vi.spyOn(api.tasks, 'message').mockImplementation(() => ok({ started: false, queued: true }));
  open();
  const input = await screen.findByLabelText('消息内容');
  fireEvent.change(input, { target: { value: '请先完成关键接口' } });
  await showWorkspace('讨论');
  openComposerOptions();
  fireEvent.click(screen.getByRole('switch', { name: '自动分配角色' }));
  openComposerOptions();
  fireEvent.click(screen.getByRole('button', { name: '排队发送' }));
  await waitFor(() => expect(message).toHaveBeenLastCalledWith('task-a', { content: '请先完成关键接口', autoAssignRoles: false, mode: 'queue' }));
  await screen.findByText('消息已排队，当前工作结束后继续处理');
  await waitFor(() => expect((input as HTMLTextAreaElement).value).toBe(''));
  // The queued bubble offers immediate guidance, which cancels the queue entry and steers instead.
  fireEvent.click(await screen.findByRole('button', { name: '引导' }));
  await waitFor(() => expect(message).toHaveBeenLastCalledWith('task-a', { content: '请先完成关键接口', autoAssignRoles: false, mode: 'steer' }));
});

test('a running worker receives a queued targeted request and replies retain their original context', async () => {
  vi.mocked(api.tasks.history).mockImplementation(() => ok({ messages: [{ ...history[1], executionId: 'worker-a', sessionId: 'worker-a', workItemId: 'work-a', authorName: '后端工程师', content: '接口已采用缓存' }], errors: [] }));
  const rework = vi.spyOn(api.tasks, 'reworkWorkItem').mockImplementation(() => ok({ started: false, queued: true }));
  open();
  await longPressReply(await screen.findByText('接口已采用缓存'));
  expect(screen.getByText('回复 后端工程师：接口已采用缓存')).toBeTruthy();
  fireEvent.change(screen.getByLabelText('消息内容'), { target: { value: '这里改成按用户缓存' } });
  fireEvent.click(screen.getByRole('button', { name: '排队发送' }));
  await waitFor(() => expect(rework).toHaveBeenCalledWith('work-a', { feedback: '针对 后端工程师 的消息（new-message）：\n> 接口已采用缓存\n\n这里改成按用户缓存', mode: 'queue' }));
  await waitFor(() => expect(screen.queryByRole('button', { name: '取消回复' })).toBeNull());
});

test('slow initial history shows its loading state after the task snapshot is ready', async () => {
  let finish: (response: Response) => void = () => {};
  vi.mocked(api.tasks.history).mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
  open();
  await screen.findByRole('heading', { name: '登录模块' });
  expect(screen.getByText('正在加载对话…')).toBeTruthy();
  expect(screen.queryByText(/暂无对话/)).toBeNull();
  finish(new Response(JSON.stringify({ success: true, data: { messages: [], errors: [] } })));
  await waitFor(() => expect(screen.queryByText('正在加载对话…')).toBeNull());
  expect(screen.getByText('正在执行工作')).toBeTruthy();
  expect(screen.queryByText(/暂无对话/)).toBeNull();
});

test('join records remain in the transcript while the employee row shows remaining quota above it', async () => {
  const startedAt = new Date(Date.now() - 125000).toISOString();
  vi.mocked(api.tasks.detail).mockImplementation(() => ok({ ...task, workItems: [{ ...worker, startedAt }] }));
  vi.mocked(api.tasks.history).mockImplementation(() => ok({ messages: [
    ...history,
    { ...history[1], id: 'joined', executionId: 'worker-a', kind: 'status', text: 'employee_joined', content: '后端工程师加入了工作' },
    { ...history[1], id: 'shell-call', executionId: 'worker-a', kind: 'tool_use', toolName: 'shell', toolInput: { command: 'npm test' } },
  ], errors: [] }));
  open();
  await screen.findByRole('heading', { name: '登录模块' });
  await showWorkspace('动态');
  const workerRow = (await teamRole('后端工程师'));
  expect(workerRow.textContent).toMatch(/执行中/);
  // Elapsed time is gone; the row reports the role's remaining quota instead.
  expect(workerRow.textContent).not.toMatch(/[分秒]/);
  const workerCard = workerRow.closest('.office-workspace-agent') as HTMLElement;
  expect(await within(workerCard).findByText(/额度|剩余/)).toBeTruthy();
  expect(workerCard).not.toBeNull();
  const work = screen.getByLabelText('展开工作记录').closest('details')!;
  expect(work.open).toBe(false);
  expect(work.closest<HTMLElement>('.aui-office-viewport')).not.toBeNull();
});

test('solo conversations can turn automatic role allocation on or off', async () => {
  vi.mocked(api.tasks.detail).mockImplementation(() => ok({ ...task, workItems: [], selectedRoles: [{ ...bossRole, kind: 'solo' }] }));
  open();
  const toggle = await screen.findByRole('switch', { name: '自动分配角色' });
  expect((toggle as HTMLInputElement).checked).toBe(true);
  fireEvent.click(toggle);
  expect((toggle as HTMLInputElement).checked).toBe(false);
});

test('replying to an unassigned employee still sends to the work item and clears only an accepted draft', async () => {
  vi.mocked(api.tasks.detail).mockImplementation(() => ok({ ...task, workItems: [{ ...worker, assigneeSessionId: null, status: 'pending', isRunning: false }] }));
  vi.mocked(api.tasks.history).mockImplementation(() => ok({ messages: [{ ...history[1], executionId: 'worker-old', workItemId: 'work-a', content: '原员工的交付说明' }], errors: [] }));
  const rework = vi.spyOn(api.tasks, 'reworkWorkItem').mockImplementation(() => ok({}));
  open();
  await longPressReply(await screen.findByText('原员工的交付说明'));
  fireEvent.change(screen.getByLabelText('消息内容'), { target: { value: '新员工请修改这里' } });
  fireEvent.click(screen.getByRole('button', { name: '返工' }));
  await waitFor(() => expect(rework).toHaveBeenCalledWith('work-a', { feedback: expect.stringContaining('新员工请修改这里') }));
  await waitFor(() => expect(readDraftText('office:task-a')).toBe(''));
});

test('parallel employee work records belong to separate role messages in execution order', async () => {
  const row = { ...history[1], executionId: 'boss-a', role: 'user' as const, content: '同时检查接口和界面' };
  vi.mocked(api.tasks.history).mockImplementation(() => ok({ messages: [
    { ...row, id: 'request', timestamp: '2026-10-10T00:00:00Z' },
    { ...row, id: 'A1', executionId: 'worker-a', kind: 'tool_use', toolName: 'A1', content: undefined, timestamp: '2026-10-10T00:00:01Z' },
    { ...row, id: 'B2', executionId: 'worker-b', kind: 'tool_use', toolName: 'B2', content: undefined, timestamp: '2026-10-10T00:00:02Z' },
    { ...row, id: 'A3', executionId: 'worker-a', kind: 'tool_use', toolName: 'A3', content: undefined, timestamp: '2026-10-10T00:00:03Z' },
    { ...row, id: 'next-request', content: '下一轮检查', timestamp: '2026-10-10T00:00:04Z' },
  ], errors: [] }));
  open();
  const original = (await screen.findByText('同时检查接口和界面')).closest<HTMLElement>('.aui-office-message')!;
  const titles = [...original.querySelectorAll('.office-work-record > summary > span')].map((entry) => entry.textContent);
  expect(titles).toEqual([]);
  const a = screen.getByText('A1 · 调用').closest<HTMLElement>('.aui-office-message')!;
  const b = screen.getByText('B2 · 调用').closest<HTMLElement>('.aui-office-message')!;
  expect(a).not.toBe(b);
  expect(within(a).getByText('A3 · 调用')).toBeTruthy();
  expect([...a.querySelectorAll('.office-work-record-title strong')].map((entry) => entry.textContent)).toEqual(['A1 · 调用', 'A3 · 调用']);
  expect(screen.getByText('下一轮检查').closest<HTMLElement>('.aui-office-message')?.querySelector('.office-message-activity')).toBeNull();
});

test('automatic allocation can queue lead instructions while only employees are running', async () => {
  const message = vi.spyOn(api.tasks, 'message').mockImplementation(() => ok({ started: false, queued: true }));
  open();
  const input = await screen.findByLabelText('消息内容');
  expect((await teamRole('Boss')).closest('.office-workspace-lead')?.querySelector('.office-workspace-state')?.textContent).toContain('待命');
  await showWorkspace('讨论');
  fireEvent.change(input, { target: { value: '当前员工结束后安排设计师' } });
  fireEvent.click(screen.getByRole('button', { name: '排队发送' }));
  await waitFor(() => expect(message).toHaveBeenCalledWith('task-a', { content: '当前员工结束后安排设计师', autoAssignRoles: true, mode: 'queue' }));
  await screen.findByText('消息已排队，当前工作结束后继续处理');
});

test('a submitted request appears immediately and stays visible through slow history until its persisted row confirms it', async () => {
  let rows = history;
  vi.mocked(api.tasks.history).mockImplementation(() => ok({ messages: rows, errors: [] }));
  let finishSend: (response: Response) => void = () => {};
  const send = vi.spyOn(api.tasks, 'message').mockImplementation(() => new Promise((resolve) => { finishSend = resolve; }));
  open();
  const input = await screen.findByLabelText('消息内容');
  await showWorkspace('讨论');
  openComposerOptions();
  fireEvent.click(screen.getByRole('switch', { name: '自动分配角色' }));
  openComposerOptions();
  fireEvent.change(input, { target: { value: '发送后立即进入聊天记录' } });
  fireEvent.click(screen.getByRole('button', { name: '发送' }));
  const echo = await within(screen.getByLabelText('任务聊天室')).findByText('发送后立即进入聊天记录');
  expect(echo.closest<HTMLElement>('.aui-office-message')?.getAttribute('data-role')).toBe('user');
  expect(screen.getByText('发送中…')).toBeTruthy();
  await waitFor(() => expect(send).toHaveBeenCalledOnce());
  finishSend(new Response(JSON.stringify({ success: true, data: {} })));
  await screen.findByText('已发送');
  expect(screen.getAllByText('发送后立即进入聊天记录')).toHaveLength(1);
  rows = [...history, { ...history[1], id: 'persisted-request', role: 'user', content: '发送后立即进入聊天记录', timestamp: new Date().toISOString() }];
  fireEvent(window, new Event('online'));
  await waitFor(() => expect(document.querySelector('[data-message-id="boss-a:persisted-request"]')).not.toBeNull());
  expect(screen.getAllByText('发送后立即进入聊天记录')).toHaveLength(1);
  expect(document.querySelector('[data-message-id^="boss-a:office-pending:"]')).toBeNull();
});

test('HTTP WebViews without crypto.randomUUID can send and immediately show the request', async () => {
  const send = vi.spyOn(api.tasks, 'message').mockImplementation(() => ok({ started: true }));
  vi.stubGlobal('crypto', {});
  try {
    open();
    const input = await screen.findByLabelText('消息内容');
    await showWorkspace('讨论');
  openComposerOptions();
  fireEvent.click(screen.getByRole('switch', { name: '自动分配角色' }));
  openComposerOptions();
    fireEvent.change(input, { target: { value: 'HTTP 手机发送' } });
    fireEvent.click(screen.getByRole('button', { name: '发送' }));
    const echo = await within(screen.getByLabelText('任务聊天室')).findByText('HTTP 手机发送');
    expect(echo.closest<HTMLElement>('.aui-office-message')?.getAttribute('data-message-id')).toMatch(/^boss-a:office-pending:/);
    await waitFor(() => expect(send).toHaveBeenCalledWith('task-a', { content: 'HTTP 手机发送', autoAssignRoles: false }));
    await screen.findByText('已发送');
    expect((input as HTMLTextAreaElement).value).toBe('');
  } finally {
    vi.unstubAllGlobals();
  }
});

test('the current execution shows its actual Agent and loading indicator inline within the chat message container', async () => {
  vi.mocked(api.tasks.detail).mockImplementation(() => ok({ ...task, workItems: [], bossStatus: 'running', executions: [{ ...task.executions[1], model: 'opencode-go/glm-5.3-flash', effort: 'high', fastMode: true }] }));
  open();
  await screen.findByText('新 Agent 继续同一任务');
  const live = screen.getByLabelText('执行中的 Agent');
  expect(live.textContent).toContain('Codex · glm-5.3-flash · 强度 high · Fast');
  expect(live.querySelector('.aui-office-spin')).not.toBeNull();
  expect(live.closest<HTMLElement>('.aui-office-message-main')).not.toBeNull();
});

test('stale integration events cannot keep an idle task or its composer running', async () => {
  vi.mocked(api.tasks.detail).mockImplementation(() => ok({ ...task, isRunning: false, bossStatus: 'idle', workItems: [], timeline: [{ eventId: 5, type: 'integration_verifying', executionId: 'boss-a', createdAt: '2026-10-10T00:00:00Z', payload: {} }] }));
  open('/office/task-a');
  expect(await screen.findByRole('button', { name: '发送' })).toBeTruthy();
  expect(screen.queryByLabelText('执行中的 Agent')).toBeNull();
  // A stale integration stage no longer surfaces as copied progress text in the conversation.
  expect(screen.queryByText('上次整合未结束，当前没有任务在执行，可重新提交审查。')).toBeNull();
  expect(screen.queryByRole('button', { name: '停止当前角色' })).toBeNull();
});

test('integration failures show the actual historical error in the discussion', async () => {
  const error = '项目主工作区存在未提交改动，整合已停止以保护现有工作。';
  vi.mocked(api.tasks.detail).mockImplementation(() => ok({ ...task, isRunning: false, workItems: [{ ...worker, status: 'accepted', isRunning: false }], timeline: [{ eventId: 6, type: 'integration_failed', executionId: 'boss-a', createdAt: '2026-10-10T00:03:00Z', payload: { error } }] }));
  open('/office/task-a');
  const card = (await screen.findByText('整合失败')).closest<HTMLElement>('.office-event-card')!;
  expect(within(card).getByText(error)).toBeTruthy();
  expect(screen.getByRole('alert', { name: '任务状态' }).textContent).toContain(error);
});

test('decision confirmation submits directly to the lead while preserving the chat draft, reply, attachments and automatic assignment', async () => {
  const blocked = { eventId: 8, type: 'integration_coordination_blocked', executionId: 'boss-a', createdAt: '2026-10-10T00:03:00Z', payload: { reason: '主工作区有未提交改动', impact: '成果已验收，暂时无法合入主工作区', suggestedActions: ['在独立工作区完成整合与验证'], requiresDecision: true } };
  vi.mocked(api.tasks.detail).mockImplementation(() => ok({ ...task, status: 'failed', isRunning: false, workItems: [{ ...worker, status: 'accepted', isRunning: false }], timeline: [blocked] }));
  const attachment = { path: '/tmp/uploads/spec.txt', name: 'spec.txt', mimeType: 'text/plain', size: 4 };
  vi.spyOn(api.assets, 'uploadFiles').mockImplementation(() => Promise.resolve(new Response(JSON.stringify({ attachments: [attachment] }), { status: 200 })));
  const send = vi.spyOn(api.tasks, 'message').mockImplementation(() => ok({}));
  const rework = vi.spyOn(api.tasks, 'reworkWorkItem');
  open('/office/task-a');
  const card = (await screen.findByText('负责人提出整合待处理问题')).closest<HTMLElement>('.office-event-card')!;
  expect(within(card).getByText('主工作区有未提交改动')).toBeTruthy();
  expect(within(card).getByText('成果已验收，暂时无法合入主工作区')).toBeTruthy();
  expect(within(card).getByText('等待你处理')).toBeTruthy();
  expect(screen.getAllByText('主工作区有未提交改动')).toHaveLength(1);
  expect(screen.queryByRole('alert', { name: '任务状态' })).toBeNull();
  expect(screen.queryByRole('button', { name: '重发' })).toBeNull();
  await longPressReply(await screen.findByText('新 Agent 继续同一任务'));
  const composer = screen.getByRole('textbox', { name: '消息内容' }) as HTMLTextAreaElement;
  fireEvent.change(composer, { target: { value: '@后端工程师 保留这段未发送的说明' } });
  fireEvent.change(screen.getByLabelText('选择附件'), { target: { files: [new File(['spec'], 'spec.txt', { type: 'text/plain' })] } });
  await screen.findByRole('list', { name: '待发送附件' });
  const autoAssign = screen.getByRole('switch', { name: '自动分配角色' }) as HTMLInputElement;
  if (!autoAssign.checked) fireEvent.click(autoAssign);
  fireEvent.click(within(card).getByRole('button', { name: '选择建议 1：在独立工作区完成整合与验证' }));
  expect(composer.value).toBe('@后端工程师 保留这段未发送的说明');
  expect(send).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: '确认提交' }));
  await waitFor(() => expect(send).toHaveBeenCalledWith('task-a', { content: '关于「成果整合」的待处理问题，我的决策是：在独立工作区完成整合与验证', autoAssignRoles: false, decisionEventId: 8 }));
  await screen.findByRole('button', { name: '已提交' });
  expect(composer.value).toBe('@后端工程师 保留这段未发送的说明');
  expect(screen.getByRole('button', { name: '取消回复' })).toBeTruthy();
  expect(screen.getByRole('list', { name: '待发送附件' }).textContent).toContain('spec.txt');
  expect(autoAssign.checked).toBe(true);
  expect(send).toHaveBeenCalledOnce();
  expect(rework).not.toHaveBeenCalled();
});

test('a decision API error stays retryable without clearing the selected answer or chat draft', async () => {
  vi.mocked(api.tasks.detail).mockImplementation(() => ok({ ...task, isRunning: false, workItems: [], timeline: [{ eventId: 8, type: 'integration_coordination_blocked', executionId: 'boss-a', createdAt: '2026-10-10T00:03:00Z', payload: { reason: '需要确认', suggestedActions: ['继续验证'], requiresDecision: true } }] }));
  const send = vi.spyOn(api.tasks, 'message').mockImplementationOnce(() => Promise.resolve(new Response(JSON.stringify({ success: false, error: '负责人暂时离线，请重试' }), { status: 200 }))).mockImplementation(() => ok({}));
  open('/office/task-a');
  await screen.findByRole('button', { name: '确认提交' });
  const composer = screen.getByRole('textbox', { name: '消息内容' }) as HTMLTextAreaElement;
  fireEvent.change(composer, { target: { value: '保留普通草稿' } });
  fireEvent.click(screen.getByRole('button', { name: '选择建议 1：继续验证' }));
  fireEvent.click(screen.getByRole('button', { name: '确认提交' }));
  const pager = screen.getByRole('region', { name: '当前待处理问题' });
  expect((await within(pager).findByRole('alert')).textContent).toBe('负责人暂时离线，请重试');
  expect(composer.value).toBe('保留普通草稿');
  expect(within(pager).getByRole('button', { name: '选择建议 1：继续验证' }).getAttribute('aria-pressed')).toBe('true');
  fireEvent.click(within(pager).getByRole('button', { name: '确认提交' }));
  await within(pager).findByRole('button', { name: '已提交' });
  expect(send).toHaveBeenCalledTimes(2);
  expect(composer.value).toBe('保留普通草稿');
});

test('current decisions page one at a time after newer replies and survive person and activity filters', async () => {
  const review = { ...worker, workItemId: 'work-review', title: '代码审查', assigneeSessionId: null, status: 'failed' as const, isRunning: false };
  const blocked = { eventId: 8, type: 'work_item_coordination_blocked', workItemId: 'work-a', executionId: 'boss-a', createdAt: '2026-10-10T00:00:00Z', payload: { reason: 'QA 工作区尚未在 Antigravity 打开', impact: '回归测试未启动', suggestedActions: ['打开工作区后重试', '切换到 Codex 后重试'], requiresDecision: true } };
  vi.mocked(api.tasks.detail).mockImplementation(() => ok({ ...task, isRunning: false, workItems: [{ ...worker, title: '测试验收', status: 'failed', isRunning: false }, review], timeline: [blocked, { ...blocked, eventId: 9, type: 'review_decision_requested', workItemId: review.workItemId, payload: { reason: '代码审查需要选择 Agent', impact: '审查报告未产生', suggestedActions: ['切换到 OpenCode 后重试'], requiresDecision: true } }] }));
  const send = vi.spyOn(api.tasks, 'message');
  open('/office/task-a');
  const group = await screen.findByRole('region', { name: '当前待处理问题' });
  expect(within(group).getByRole('heading', { name: '有 2 项问题需要你决定' })).toBeTruthy();
  expect(screen.getByText('新 Agent 继续同一任务').compareDocumentPosition(group) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(within(group).getByText('「代码审查」接下来如何处理？')).toBeTruthy();
  expect(within(group).getByText('负责人提出待处理问题')).toBeTruthy();
  expect(within(group).queryByText('「测试验收」接下来如何处理？')).toBeNull();
  expect(within(group).getAllByRole('article')).toHaveLength(1);
  expect(within(group).getByText('第 1 / 2 项')).toBeTruthy();
  fireEvent.click(within(group).getByRole('button', { name: '下一项' }));
  expect(within(group).getByText('「测试验收」接下来如何处理？')).toBeTruthy();
  expect(within(group).getByText('第 2 / 2 项')).toBeTruthy();
  fireEvent.click(within(group).getByRole('button', { name: '选择建议 2：切换到 Codex 后重试' }));
  fireEvent.click(within(group).getByRole('button', { name: '上一项' }));
  const workspace = await openAgentWorkspace();
  fireEvent.click(within(workspace).getByRole('button', { name: /上下文/ }));
  fireEvent.click(within(workspace).getByRole('button', { name: 'Boss' }));
  await waitFor(() => expect(screen.queryByText('旧 Agent 已完成接口说明')).toBeNull());
  fireEvent.click(within(workspace).getByRole('button', { name: /执行/ }));
  expect(within(group).getAllByRole('article')).toHaveLength(1);
  fireEvent.click(within(group).getByRole('button', { name: '查看第 2 项问题' }));
  expect(within(group).getByRole('button', { name: '选择建议 2：切换到 Codex 后重试' }).getAttribute('aria-pressed')).toBe('true');
  expect((screen.getByLabelText('消息内容') as HTMLTextAreaElement).value).toBe('');
  expect(send).not.toHaveBeenCalled();
});

test.each(['completed', 'archived'] as const)('terminal task %s does not promote historical blockers to current decisions', async (status) => {
  vi.mocked(api.tasks.detail).mockImplementation(() => ok({ ...task, status, isRunning: false, workItems: [], timeline: [{ eventId: 8, type: 'integration_coordination_blocked', executionId: 'boss-a', createdAt: '2026-10-10T00:03:00Z', payload: { reason: '过去的整合问题', requiresDecision: true } }] }));
  open('/office/task-a');
  expect(await screen.findByText('过去的整合问题')).toBeTruthy();
  expect(screen.getByText('已进入后续处理')).toBeTruthy();
  expect(screen.queryByRole('region', { name: '当前待处理问题' })).toBeNull();
  expect(screen.queryByRole('button', { name: '确认提交' })).toBeNull();
});

test.each([false, true])('a terminal integration clears stale lead activity and preserves a real worker: %s', async (workerRunning) => {
  const blocked = { eventId: 9, type: 'integration_coordination_blocked', executionId: 'boss-a', createdAt: '2026-10-10T00:03:01Z', payload: { reason: '需要确认整合方式', requiresDecision: true } };
  vi.mocked(api.tasks.detail).mockImplementation(() => ok({ ...task, bossStatus: 'running', isRunning: true, executions: task.executions.map((entry) => entry.isPrimary ? { ...entry, status: 'failed', startedAt: '2026-10-10T00:00:00Z', finishedAt: '2026-10-10T00:03:00Z' } : entry), workItems: [{ ...worker, status: workerRunning ? 'running' : 'accepted', isRunning: workerRunning }], timeline: [{ eventId: 8, type: 'integration_failed', executionId: 'boss-a', createdAt: '2026-10-10T00:03:00Z', payload: { error: '验证已结束，整合未完成' } }, blocked] }));
  vi.mocked(api.tasks.history).mockImplementation(() => ok({ messages: [history[1], { ...history[1], id: 'worker-live', executionId: 'worker-a', roleInTask: 'worker', content: '员工仍在处理接口' }], errors: [] }));
  open('/office/task-a');
  const oldLead = (await screen.findByText('新 Agent 继续同一任务')).closest<HTMLElement>('.aui-office-message')!;
  expect(within(oldLead).queryByLabelText('执行中的 Agent')).toBeNull();
  expect(screen.queryAllByLabelText('执行中的 Agent')).toHaveLength(workerRunning ? 1 : 0);
  expect((await teamRole('Boss')).closest('.office-workspace-lead')?.querySelector('.office-workspace-state')?.textContent).toContain('等待你处理');
  await showWorkspace('讨论');
  expect(document.querySelector('.office-header-title small')?.textContent).toContain('等待你处理');
  expect(screen.queryByRole('alert', { name: '任务状态' })).toBeNull();
  if (workerRunning) expect(within((screen.getByText('员工仍在处理接口')).closest<HTMLElement>('.aui-office-message')!).getByRole('button', { name: '停止' })).toBeTruthy();
  else expect(screen.queryByRole('button', { name: '停止当前角色' })).toBeNull();
});

test('a disconnected native verification is shown as uncertain and still queues the explicit decision', async () => {
  vi.mocked(api.tasks.detail).mockImplementation(() => ok({ ...task, bossStatus: 'running', isRunning: true, executions: task.executions.map((entry) => entry.isPrimary ? { ...entry, status: 'monitoring_disconnected', startedAt: '2026-10-10T00:00:00Z', finishedAt: '2026-10-10T00:03:00Z' } : entry), workItems: [], timeline: [{ eventId: 8, type: 'integration_coordination_blocked', executionId: 'boss-a', createdAt: '2026-10-10T00:03:00Z', payload: { reason: '验证连接 fetch failed', requiresDecision: true } }] }));
  const send = vi.spyOn(api.tasks, 'message').mockImplementation(() => ok({ queued: true }));
  open('/office/task-a');
  expect(await screen.findByText('验证连接中断，后台可能仍在执行。')).toBeTruthy();
  expect(screen.queryByLabelText('执行中的 Agent')).toBeNull();
  expect(screen.queryByRole('button', { name: '停止当前角色' })).toBeNull();
  expect(screen.queryByRole('alert', { name: '任务状态' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: /其他/ }));
  fireEvent.change(screen.getByLabelText('自定义处理方式'), { target: { value: '请先确认后台验证结果，再说明下一步' } });
  expect(send).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: '确认提交' }));
  await waitFor(() => expect(send).toHaveBeenCalledWith('task-a', { content: '关于「成果整合」的待处理问题，我的决策是：请先确认后台验证结果，再说明下一步', decisionEventId: 8, autoAssignRoles: false, mode: 'queue' }));
});

test('a new owner run after a failure has its own activity without decorating the historical validation reply', async () => {
  vi.mocked(api.tasks.detail).mockImplementation(() => ok({ ...task, bossStatus: 'running', isRunning: true, executions: task.executions.map((entry) => entry.isPrimary ? { ...entry, status: 'running', startedAt: '2026-10-10T00:04:00Z', finishedAt: null } : entry), workItems: [], timeline: [{ eventId: 8, type: 'integration_failed', executionId: 'boss-a', createdAt: '2026-10-10T00:03:00Z', payload: { error: '上次验证失败' } }, { eventId: 9, type: 'integration_coordination_started', executionId: 'boss-a', createdAt: '2026-10-10T00:04:00Z', payload: { message: '新的协调执行已开始' } }] }));
  open('/office/task-a');
  const oldLead = (await screen.findByText('新 Agent 继续同一任务')).closest<HTMLElement>('.aui-office-message')!;
  expect(within(oldLead).queryByLabelText('执行中的 Agent')).toBeNull();
  expect(screen.getByLabelText('执行中的 Agent')).toBeTruthy();
  expect(screen.getByRole('button', { name: '停止当前角色' })).toBeTruthy();
});

test('a delayed failure report yields to a new owner run but not its own recovery attempt', async () => {
  const failure = { eventId: 2621, type: 'integration_failed', executionId: 'boss-old', createdAt: '2026-10-10T00:03:00Z', payload: { error: '原验证连接中断' } };
  const blocked = { eventId: 2625, type: 'integration_coordination_blocked', executionId: 'boss-old', createdAt: '2026-10-10T00:05:00Z', payload: { failureEventId: 2621, reason: '迟到的原验证待处理问题', requiresDecision: true } };
  vi.mocked(api.tasks.detail).mockImplementation(() => ok({ ...task, bossStatus: 'waiting_approval', isRunning: true, executions: task.executions.map((entry) => ({ ...entry, status: entry.isPrimary ? 'waiting_approval' : 'idle' })), workItems: [], timeline: [failure, { eventId: 2623, type: 'agent_switch', executionId: 'boss-a', createdAt: '2026-10-10T00:04:00Z', payload: { fromSessionId: 'boss-old', toSessionId: 'boss-a' } }, { eventId: 2624, type: 'execution_started', executionId: 'boss-a', createdAt: '2026-10-10T00:04:01Z', payload: {} }, blocked] }));
  vi.mocked(api.tasks.approvals).mockImplementation(() => ok({ approvals: [{ requestId: 'new-run-approval', executionId: 'boss-a', provider: 'codex', toolName: 'Bash', input: { command: 'npm test' }, receivedAt: '2026-10-10T00:04:02Z', runId: 'new-run' }], externalExecutions: [] }));
  const first = open('/office/task-a');
  await screen.findByText('迟到的原验证待处理问题');
  expect(screen.getByText('已进入后续处理')).toBeTruthy();
  expect(screen.queryByRole('button', { name: '确认提交' })).toBeNull();
  expect(screen.queryByText('等待你处理')).toBeNull();
  expect(screen.getByRole('article', { name: '对话审批' })).toBeTruthy();
  first.unmount();

  vi.mocked(api.tasks.approvals).mockImplementation(() => ok({ approvals: [], externalExecutions: [] }));
  vi.mocked(api.tasks.detail).mockImplementation(() => ok({ ...task, primarySessionId: 'boss-old', bossStatus: 'waiting_approval', isRunning: true, executions: [{ ...task.executions[0], isPrimary: true, status: 'waiting_approval' }], workItems: [], timeline: [failure, { eventId: 2622, type: 'integration_coordination_started', executionId: 'boss-old', createdAt: '2026-10-10T00:04:00Z', payload: {} }, { eventId: 2624, type: 'execution_started', executionId: 'boss-old', createdAt: '2026-10-10T00:04:01Z', payload: {} }, blocked] }));
  open('/office/task-a');
  expect(await screen.findByRole('button', { name: '确认提交' })).toBeTruthy();
  expect(screen.getByText('等待你处理')).toBeTruthy();
});

test('coordination starts, finishes and errors remain visible in the discussion', async () => {
  vi.mocked(api.tasks.detail).mockImplementation(() => ok({ ...task, isRunning: false, workItems: [], timeline: [
    { eventId: 6, type: 'integration_coordination_started', executionId: 'boss-a', createdAt: '2026-10-10T00:03:00Z', payload: { message: '正在分析整合冲突' } },
    { eventId: 7, type: 'integration_coordination_completed', executionId: 'boss-a', createdAt: '2026-10-10T00:04:00Z', payload: { summary: '已保留现有运行逻辑' } },
    { eventId: 8, type: 'work_item_coordination_failed', workItemId: 'work-a', executionId: 'boss-a', createdAt: '2026-10-10T00:05:00Z', payload: { error: '负责人会话连接失败' } },
  ] }));
  open('/office/task-a');
  expect(await screen.findByText('正在分析整合冲突')).toBeTruthy();
  expect(screen.getByText('已保留现有运行逻辑')).toBeTruthy();
  expect(screen.getByText('负责人会话连接失败')).toBeTruthy();
});

test('ordinary messages keep a decision pending while explicit recovery clears its reply controls', async () => {
  const blocked = { eventId: 8, type: 'work_item_coordination_blocked', workItemId: 'work-a', executionId: 'boss-a', createdAt: '2026-10-10T00:03:00Z', payload: { reason: '两个方案需要选择', requiresDecision: true } };
  const stalled = { ...task, isRunning: false, workItems: [{ ...worker, status: 'failed', isRunning: false }], timeline: [blocked, { eventId: 9, type: 'user_message', executionId: 'boss-a', createdAt: '2026-10-10T00:04:00Z', payload: { content: '现在进度如何' } }, { eventId: 10, type: 'work_item_coordination_failed', workItemId: 'work-a', executionId: 'boss-a', createdAt: '2026-10-10T00:05:00Z', payload: { error: '协调暂未成功' } }] };
  vi.mocked(api.tasks.detail).mockImplementation(() => ok(stalled));
  const view = open('/office/task-a');
  expect(await screen.findByRole('button', { name: '确认提交' })).toBeTruthy();
  expect(screen.getByText('等待你处理')).toBeTruthy();
  view.unmount();
  vi.mocked(api.tasks.detail).mockImplementation(() => ok({ ...stalled, timeline: [...stalled.timeline, { eventId: 11, type: 'work_item_retried', workItemId: 'work-a', executionId: 'worker-a', createdAt: '2026-10-10T00:06:00Z', payload: {} }] }));
  open('/office/task-a');
  expect(await screen.findByText('已进入后续处理')).toBeTruthy();
  expect(screen.queryByRole('button', { name: '确认提交' })).toBeNull();
  expect(screen.queryByText('负责人等待你的决策')).toBeNull();
});

test('a blocked conversation is shown as waiting for the user in the project list', async () => {
  vi.mocked(api.tasks.list).mockImplementation(() => ok([{ ...task, status: 'failed', isRunning: false, workItems: [{ ...worker, status: 'accepted', isRunning: false }], timeline: [{ eventId: 8, type: 'integration_coordination_blocked', executionId: 'boss-a', createdAt: '2026-10-10T00:03:00Z', payload: { reason: '需要确认整合方式', requiresDecision: true } }] }]));
  open('/office');
  const row = await screen.findByRole('link', { name: '打开任务对话：登录模块' });
  expect(within(row).getByText('等待你处理')).toBeTruthy();
  expect(within(row).queryByText('执行失败')).toBeNull();
});

test('a newer blocker replaces its own question and keeps custom decision text separate from the chat draft', async () => {
  const blocked = { eventId: 8, type: 'work_item_coordination_blocked', workItemId: 'work-a', executionId: 'boss-a', createdAt: '2026-10-10T00:03:00Z', payload: { reason: '旧方案需要选择', requiresDecision: true } };
  vi.mocked(api.tasks.detail).mockImplementation(() => ok({ ...task, isRunning: false, workItems: [{ ...worker, status: 'failed', isRunning: false }], timeline: [blocked, { ...blocked, eventId: 9, payload: { reason: '新的处理方式需要确认', requiresDecision: true } }] }));
  const send = vi.spyOn(api.tasks, 'message');
  open('/office/task-a');
  await screen.findByText('新的处理方式需要确认');
  expect(screen.getAllByRole('button', { name: '确认提交' })).toHaveLength(1);
  expect(screen.getByText('已进入后续处理')).toBeTruthy();
  const composer = screen.getByRole('textbox', { name: '消息内容' }) as HTMLTextAreaElement;
  fireEvent.change(composer, { target: { value: '普通讨论草稿' } });
  fireEvent.click(screen.getByRole('button', { name: /其他/ }));
  fireEvent.change(screen.getByRole('textbox', { name: '自定义处理方式' }), { target: { value: '先保留现有改动' } });
  expect(composer.value).toBe('普通讨论草稿');
  expect((screen.getByRole('textbox', { name: '自定义处理方式' }) as HTMLTextAreaElement).value).toBe('先保留现有改动');
  expect(send).not.toHaveBeenCalled();
});

test('delivered work shows its summary and checks on the chat delivery card, and transient records stay attached to messages', async () => {
  vi.mocked(api.tasks.detail).mockImplementation(() => ok({ ...task, workItems: [{ ...worker, status: 'delivered', isRunning: false, delivery: { summary: '登录接口已完成', files: 'server/login.ts', tests: '接口测试 8 项通过', risks: '需接入线上认证', blockers: null } }], timeline: [{ eventId: 2, type: 'work_item_delivered', executionId: 'worker-a', workItemId: 'work-a', createdAt: '2026-10-10T00:02:00Z', payload: {} }] }));
  vi.mocked(api.tasks.history).mockImplementation(() => ok({ messages: [...history, { ...history[1], id: 'thinking', kind: 'thinking', content: '临时推理不是交付' }, { ...history[1], id: 'tool', kind: 'tool_result', content: '临时工具结果不是交付' }], errors: [] }));
  open('/office/task-a');
  const card = (await screen.findByText('提交交付')).closest<HTMLElement>('.office-event-card') as HTMLElement;
  expect(within(card).getByText('登录接口已完成')).toBeTruthy();
  expect(card.textContent).toContain('server/login.ts');
  expect(card.textContent).toContain('接口测试 8 项通过');
  expect(card.textContent).toContain('需接入线上认证');
  expect(card.textContent).not.toContain('临时');
  expect(within(card).getByRole('button', { name: '手动验收' })).toBeTruthy();
});

test('task list offers project selection bar and multi-project path collaboration filter', async () => {
  open('/office');
  const filterBar = await screen.findByRole('region', { name: '项目路径选择' });
  expect(within(filterBar).getByRole('button', { name: /全部项目/ })).toBeTruthy();
  const projABtn = within(filterBar).getByTitle('/repo/a');
  const projBBtn = within(filterBar).getByTitle('/repo/b');
  expect(projABtn).toBeTruthy();
  expect(projBBtn).toBeTruthy();

  // Clicking a project filters to it
  fireEvent.click(projABtn);
  await waitFor(() => expect(screen.getByTestId('query').textContent).toContain('project=project-a'));

  // Open multi-project dialog
  const multiToggle = within(filterBar).getByRole('button', { name: /多项目协同/ });
  fireEvent.click(multiToggle);

  // Dialog opens and displays projects with their exact paths
  const dialog = await screen.findByRole('dialog');
  expect(within(dialog).getByText('发起多项目协同对话')).toBeTruthy();
  expect(within(dialog).getByText('/repo/a')).toBeTruthy();
  expect(within(dialog).getByText('/repo/b')).toBeTruthy();

  // Clicking an unselected project item toggles it
  const projBPath = within(dialog).getByText('/repo/b');
  fireEvent.click(projBPath);

  // Does not auto navigate on selecting multiple projects
  expect(screen.getByTestId('path').textContent).toBe('/office');

  // Clicking confirm button enters the collaborative conversation
  const confirmBtn = within(dialog).getByRole('button', { name: '确定' });
  fireEvent.click(confirmBtn);
  await waitFor(() => expect(screen.getByTestId('query').textContent).toContain('project=project-a%2Cproject-b'));
});

test('creating a new task directly enters the conversation room without manual agent configuration', async () => {
  const createdTask: TaskView = { ...task, taskId: 'auto-chat-task', projectId: 'project-a', projectName: '应用', projectPath: '/repo/a', workItems: [], selectedRoles: [bossRole] };
  const createSpy = vi.spyOn(api.tasks, 'createAuto').mockImplementation(() => ok(createdTask));
  vi.mocked(api.tasks.detail).mockImplementation((taskId) => ok(taskId === 'auto-chat-task' ? createdTask : task));

  open('/office');
  const directBtn = await screen.findByRole('link', { name: '新对话' });
  fireEvent.click(directBtn);

  // Directly enters the chat interface without opening an Agent configuration dialog
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(screen.getByTestId('path').textContent).toBe('/office/new');
  expect(await screen.findByRole('heading', { name: '今天，一起完成什么？' })).toBeTruthy();

  // Type task description and send
  const composer = screen.getByPlaceholderText(/描述任务/);
  fireEvent.change(composer, { target: { value: '开发支付回调接口并测试' } });
  fireEvent.click(screen.getByRole('button', { name: '发送' }));

  await waitFor(() => {
    expect(createSpy).toHaveBeenCalledWith(expect.objectContaining({
      projectId: 'project-a',
      goal: '开发支付回调接口并测试',
    }));
  });
  await waitFor(() => expect(screen.getByTestId('path').textContent).toBe('/office/auto-chat-task'));
});

test('new conversation project and multi-project changes retain the draft and uploaded attachment', async () => {
  const attachment = { path: '/tmp/uploads/brief.txt', name: 'brief.txt', mimeType: 'text/plain', size: 5 };
  vi.spyOn(api.assets, 'uploadFiles').mockImplementation(() => Promise.resolve(new Response(JSON.stringify({ attachments: [attachment] }), { status: 200 })));
  const create = vi.spyOn(api.tasks, 'createAuto').mockImplementation(() => ok(task));
  open('/office?project=project-b');
  fireEvent.click(await screen.findByRole('link', { name: '新对话' }));
  const input = await screen.findByLabelText('消息内容');
  await waitFor(() => expect(screen.getByTitle('/repo/b').getAttribute('aria-pressed')).toBe('true'));
  fireEvent.change(input, { target: { value: '按附件完成跨项目修改' } });
  fireEvent.change(screen.getByLabelText('选择附件'), { target: { files: [new File(['brief'], 'brief.txt', { type: 'text/plain' })] } });
  await screen.findByText('已上传');
  fireEvent.click(screen.getByLabelText('选择对话项目'));
  fireEvent.click(screen.getByTitle('/repo/c'));
  expect(screen.getByLabelText('选择对话项目').closest('details')?.open).toBe(false);
  fireEvent.click(screen.getByLabelText('选择对话项目'));
  fireEvent.click(screen.getByRole('button', { name: '多项目协同' }));
  const dialog = await screen.findByRole('dialog');
  fireEvent.click(within(dialog).getByText('/repo/a'));
  fireEvent.click(within(dialog).getByRole('button', { name: '确定' }));
  expect((input as HTMLTextAreaElement).value).toBe('按附件完成跨项目修改');
  expect(screen.getByText('brief.txt')).toBeTruthy();
  expect(screen.getByTestId('path').textContent).toBe('/office/new');
  await waitFor(() => expect((screen.getByRole('button', { name: '发送' }) as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(screen.getByRole('button', { name: '发送' }));
  await waitFor(() => expect(create).toHaveBeenCalledWith(expect.objectContaining({ projectId: 'project-c', projectIds: ['project-c', 'project-a'], projectPaths: ['/repo/c', '/repo/a'], goal: '按附件完成跨项目修改', attachments: [attachment], permissionMode: 'acceptEdits' })));
  expect(api.assets.uploadFiles).toHaveBeenCalledOnce();
});

test('new conversation resets an emptied project query to the first available project', async () => {
  open('/office/new?project=project-b', <Link to="/office/new">清除项目参数</Link>);
  await screen.findByLabelText('消息内容');
  await waitFor(() => expect(screen.getByTitle('/repo/b').getAttribute('aria-pressed')).toBe('true'));
  fireEvent.click(screen.getByRole('link', { name: '清除项目参数' }));
  await waitFor(() => expect(screen.getByTitle('/repo/a').getAttribute('aria-pressed')).toBe('true'));
});

test('an internal office placeholder cannot implicitly create a conversation without a user project', async () => {
  vi.mocked(api.projects).mockImplementation(() => Promise.resolve(new Response(JSON.stringify([{ projectId: 'global-office', displayName: '内部写作台', fullPath: '/global-office' }]))));
  const create = vi.spyOn(api.tasks, 'createAuto').mockImplementation(() => ok(task));
  open('/office/new');
  expect(await screen.findByText('先添加一个项目，开始你的第一个对话。')).toBeTruthy();
  expect((screen.getByLabelText('消息内容') as HTMLTextAreaElement).disabled).toBe(true);
  expect((screen.getByRole('button', { name: '发送' }) as HTMLButtonElement).disabled).toBe(true);
  expect(create).not.toHaveBeenCalled();
});

test('the project workspace shows shared work records and opens them in project scope', async () => {
  const records = vi.spyOn(api.tasks, 'workRecords').mockImplementation(() => ok({ records: [{ ...archivedRecord(''), projectPath: '/repo/a', summary: '统一了登录校验和错误提示' }] }));
  open('/office?project=project-a');
  openMore();
  fireEvent.click(within(screen.getByLabelText('更多操作').closest('details')!).getByRole('button', { name: '共享工作记录' }));
  expect(await screen.findByRole('dialog', { name: '共享工作记录' })).toBeTruthy();
  expect(await screen.findByText('登录接口交付')).toBeTruthy();
  expect(await screen.findByText(/统一了登录校验和错误提示/)).toBeTruthy();
  await waitFor(() => expect(records).toHaveBeenCalledWith(expect.objectContaining({ projectPath: '/repo/a', limit: 5 })));
});

test('Agent switching opens the real handoff checkpoint instead of replaying the whole transcript', async () => {
  vi.mocked(api.tasks.detail).mockImplementation(() => ok({ ...task, latestHandoff: { summary: '任务交接摘要：目标、最近进展和验证状态。', fromProvider: 'opencode', toProvider: 'codex', createdAt: '2026-10-10T00:05:00Z' } }));
  open('/office/task-a');
  const workspace = await openAgentWorkspace();
  fireEvent.click(within(workspace).getByRole('button', { name: /上下文/ }));
  expect(screen.getByText('只交接结论，不重复灌入整段历史')).toBeTruthy();
  expect(screen.getByText(/任务交接摘要/)).toBeTruthy();
  fireEvent.click(within(workspace).getByRole('button', { name: '切换主 Agent' }));
  const form = await screen.findByRole('dialog', { name: /重新分配 Boss 的 Agent/ });
  expect(await within(form).findByText('真实交接内容')).toBeTruthy();
  expect(within(form).getByText(/交接摘要 · 真实工作检查点/)).toBeTruthy();
});

test('a worker awaiting approval appears in the attention filter even while the lead is idle', async () => {
  vi.mocked(api.tasks.list).mockImplementation(() => ok([{ ...task, executions: task.executions.map((entry) => entry.sessionId === 'worker-a' ? { ...entry, status: 'waiting_approval' } : entry) }, secondTask]));
  open('/office');
  expect(await within(screen.getByRole('main')).findByText('等待审批')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '需处理 1' }));
  expect(screen.getByRole('link', { name: '打开任务对话：登录模块' })).toBeTruthy();
  expect(screen.queryByRole('link', { name: '打开任务对话：支付模块' })).toBeNull();
});

test('task failure or interruption turns the send button into a retry button', async () => {
  const failedTask: TaskView = {
    ...task,
    status: 'active',
    bossStatus: 'idle',
    workItems: [{
      ...worker,
      status: 'failed',
      isRunning: false,
    }],
  };
  vi.mocked(api.tasks.detail).mockImplementation(() => ok(failedTask));
  const retrySpy = vi.spyOn(api.tasks, 'retryWorkItem').mockImplementation(() => ok({}));

  open('/office/task-a');
  await screen.findByText('新 Agent 继续同一任务');

  // The submit button transforms into a retry button
  const retryBtn = screen.getByRole('button', { name: '重发' });
  expect(retryBtn).toBeTruthy();
  expect(retryBtn.className).toContain('office-composer-retry');

  // Clicking retry triggers work item retry
  fireEvent.click(retryBtn);
  await waitFor(() => expect(retrySpy).toHaveBeenCalledWith('work-a'));
});

test('messages of different kinds display role badges and differentiated styling', async () => {
  vi.spyOn(api.tasks, 'reworkWorkItem').mockImplementation(() => ok({}));
  vi.spyOn(api.tasks, 'message').mockImplementation(() => ok({}));
  open('/office/task-a');
  await screen.findByText('新 Agent 继续同一任务');

  const bossArticle = screen.getByText('新 Agent 继续同一任务').closest<HTMLElement>('.aui-office-message')!;
  expect(bossArticle.getAttribute('data-role-kind')).toBe('boss');
  expect(within(bossArticle).getByText('统筹')).toBeTruthy();

  // Send a user message and verify user styling
  const input = screen.getByLabelText('消息内容');
  fireEvent.change(input, { target: { value: '请尽快修复' } });
  fireEvent.click(screen.getByRole('button', { name: /发送/ }));

  const userArticle = (await screen.findByText('请尽快修复')).closest<HTMLElement>('.aui-office-message')!;
  expect(userArticle.getAttribute('data-role')).toBe('user');
  expect(userArticle.getAttribute('data-role-kind')).toBe('user');
  expect(within(userArticle).getByText('我')).toBeTruthy();
  expect(within(userArticle).queryByText(/老板指令/)).toBeNull();
});

// Consecutive milestones stay at the same level as messages, and members need no disclosure.
test('collaborators and consecutive milestones are visible without nested groups', async () => {
  vi.mocked(api.tasks.detail).mockImplementation(() => ok({ ...task, timeline: [
    { eventId: 'flat-a', type: 'work_item_started', taskId: task.taskId, workItemId: worker.workItemId, createdAt: '2026-10-10T00:02:00Z', payload: {} },
    { eventId: 'flat-b', type: 'work_item_started', taskId: task.taskId, workItemId: worker.workItemId, createdAt: '2026-10-10T00:03:00Z', payload: {} },
  ] }));
  const { container } = open();
  await screen.findByText('新 Agent 继续同一任务');
  expect(screen.queryByText('员工开工')).toBeNull();
  await showWorkspace('动态');
  expect(screen.getAllByText('员工开工')).toHaveLength(2);
  expect(container.querySelector('.office-event-marker')).toBeNull();
  expect(screen.getByText('新 Agent 继续同一任务')).toBeTruthy();
  await showWorkspace('讨论');
  expect(screen.getByText('新 Agent 继续同一任务')).toBeTruthy();
  const member = (await teamRole('后端工程师'));
  expect(member.closest('details')).toBeNull();
  expect(member.textContent).toContain('执行中 · 实现接口');
  expect(container.querySelector('.office-grouped-stream-block')).toBeNull();
});

// A send error belongs to the message, not to a generic task-state/retry banner.
test('idle send failures retain the actual error without an unrelated next-step alert', async () => {
  vi.mocked(api.tasks.detail).mockImplementation(() => ok({ ...task, isRunning: false, bossStatus: 'idle', workItems: [] }));
  vi.spyOn(api.tasks, 'message').mockResolvedValue(new Response(JSON.stringify({ success: false, error: { code: 'SEND_FAILED', message: '连接中断，请重新发送' } }), { status: 503 }));
  open();
  const input = await screen.findByLabelText('消息内容');
  fireEvent.change(input, { target: { value: '继续检查接口' } });
  fireEvent.click(screen.getByRole('button', { name: '发送' }));
  await screen.findByText('连接中断，请重新发送');
  expect((input as HTMLTextAreaElement).value).toBe('继续检查接口');
  expect(screen.queryByText('等待下一步')).toBeNull();
  expect(screen.queryByLabelText('任务状态')).toBeNull();
  expect(screen.queryByRole('button', { name: '重发' })).toBeNull();
});

test('interrupted work reports interruption instead of idle guidance', async () => {
  vi.mocked(api.tasks.detail).mockImplementation(() => ok({ ...task, isRunning: false, bossStatus: 'idle', workItems: [{ ...worker, status: 'interrupted', isRunning: false }] }));
  open();
  const alert = await screen.findByLabelText('任务状态');
  expect(alert.textContent).toContain('有工作单已中断');
  expect(alert.textContent).not.toContain('等待下一步');
});

test('a project-busy send is accepted as queued with the actual blocker and clears its draft', async () => {
  vi.mocked(api.tasks.detail).mockImplementation(() => ok({ ...task, isRunning: false, bossStatus: 'idle', workItems: [] }));
  vi.spyOn(api.tasks, 'message').mockImplementation(() => ok({ started: false, queued: true, queueReason: 'project_busy', blockedBy: [{ sessionId: 'other', title: '正在检查指标', provider: 'opencode' }] }));
  open();
  const input = await screen.findByLabelText('消息内容');
  fireEvent.change(input, { target: { value: '目前有几个项目一起运行' } });
  fireEvent.click(screen.getByRole('button', { name: '发送' }));
  await screen.findAllByText('已排队，等待项目中的其他会话结束：正在检查指标');
  await waitFor(() => expect((input as HTMLTextAreaElement).value).toBe(''));
  expect(screen.queryByText('发送失败，草稿已保留')).toBeNull();
  expect(screen.queryByRole('button', { name: '引导' })).toBeNull();
});

test('persisted project queue reasons remain visible after loading history', async () => {
  vi.mocked(api.tasks.detail).mockImplementation(() => ok({ ...task, isRunning: false, workItems: [], timeline: [{ eventId: 987, type: 'message_queued', executionId: 'boss-a', createdAt: '2026-10-26T10:00:00Z', payload: { queueReason: 'project_busy', blockedBy: [{ title: '外部桌面工作' }] } }] }));
  vi.mocked(api.tasks.history).mockImplementation(() => ok({ messages: [{ ...history[1], id: 'office-task-event-987', role: 'user', text: 'message_queued', content: '下一步请求' }], errors: [] }));
  open();
  expect(await screen.findByText(/^已排队，等待项目中的其他会话结束：外部桌面工作/)).toBeTruthy();
  expect(screen.queryByRole('button', { name: '引导' })).toBeNull();
});

test.each([1280, 390])('role status and orphan work records remain independent of user messages at width %s', async (width) => {
  vi.stubGlobal('innerWidth', width);
  vi.mocked(api.tasks.detail).mockImplementation(() => ok({ ...task, bossStatus: 'running', workItems: [], autoConfiguration: { status: 'planning' } }));
  vi.mocked(api.tasks.history).mockImplementation(() => ok({ messages: [
    { ...history[1], id: 'request', role: 'user', content: '开始处理', timestamp: '2026-10-10T00:01:00Z' },
    { ...history[1], id: 'planning', kind: 'status', authorName: '负责人', content: '正在评估目标并分配人员', timestamp: '2026-10-10T00:01:01Z' },
    { ...history[1], id: 'tool', executionId: 'separate-worker', roleInTask: 'worker', authorName: '执行成员', kind: 'tool_use', toolName: 'shell', toolInput: { command: 'npm test' }, timestamp: '2026-10-10T00:01:02Z' },
  ], errors: [] }));
  try {
    const { container } = open();
    const status = await screen.findByText('正在评估目标并分配人员');
    const row = status.closest<HTMLElement>('.aui-office-message') as HTMLElement;
    expect(within(row).getByText('负责人')).toBeTruthy();
    expect(row.querySelector('time')).not.toBeNull();
    expect(within(row).getByRole('button', { name: '停止' })).toBeTruthy();
    expect(within(row).getByLabelText('执行中的 Agent').textContent).toContain('正在分析需求并安排角色');
    const records = screen.getByLabelText('展开工作记录');
    expect(records.closest<HTMLElement>('.aui-office-message')?.textContent).toContain('执行成员');
    expect(container.querySelector('.aui-office-message[data-role="user"] .office-message-activity')).toBeNull();
    expect(container.querySelector('.office-team-workspace')).toBeNull();
    await showWorkspace('动态');
    expect(within(screen.getByRole('dialog', { name: 'Agent 工作区' })).queryByText('开始处理')).toBeNull();
  } finally {
    vi.unstubAllGlobals();
  }
});

test('concurrent work items sharing a role retain separate inline stop actions', async () => {
  vi.mocked(api.tasks.detail).mockImplementation(() => ok({ ...task, workItems: [
    { ...worker, roleId: 'shared-role' },
    { ...worker, workItemId: 'work-b', assigneeSessionId: 'worker-b', roleId: 'shared-role' },
  ] }));
  vi.mocked(api.tasks.history).mockImplementation(() => ok({ messages: [], errors: [] }));
  const stop = vi.spyOn(api.tasks, 'stopWorkItem').mockImplementation(() => ok({}));
  open();
  await waitFor(() => expect(screen.getAllByLabelText('执行中的 Agent')).toHaveLength(2));
  const second = screen.getAllByLabelText('执行中的 Agent')[1];
  fireEvent.click(within(second).getByRole('button', { name: '停止' }));
  await confirmStop();
  await waitFor(() => expect(stop).toHaveBeenCalledWith('work-b'));
});

test.each([1280, 390])('QA: %s px has no global status bar and every status belongs to its author', async (width) => {
  vi.stubGlobal('innerWidth', width);
  vi.mocked(api.tasks.detail).mockImplementation(() => ok({ ...task, bossStatus: 'running', workItems: [], autoConfiguration: { status: 'planning', mode: 'team', error: null } }));
  vi.mocked(api.tasks.history).mockImplementation(() => ok({ messages: [
    { ...history[1], id: 'request', role: 'user', content: '开始处理', timestamp: '2026-10-10T00:01:00Z' },
    { ...history[1], id: 'planning', kind: 'status', authorRoleId: 'role-boss', authorName: '负责人', content: '正在评估目标并分配人员', timestamp: '2026-10-10T00:01:01Z' },
  ], errors: [] }));
  try {
    const { container } = open();
    const status = (await screen.findAllByText('正在评估目标并分配人员'))[0];
    const statusRow = status.closest<HTMLElement>('.aui-office-message') as HTMLElement;
    expect(statusRow.getAttribute('data-role-kind')).toBe('boss');
    expect(within(statusRow).getByText('负责人')).toBeTruthy();
    expect(within(statusRow).getByLabelText('执行中的 Agent').textContent).toContain('正在分析需求并安排角色');
    expect(container.querySelector('.aui-office-message[data-role="user"]')?.contains(statusRow)).toBe(false);
    // The top region only carries alerts/notices; it stays empty during a normal run.
    expect(container.querySelector('.office-status-region')?.textContent).toBe('');
    expect(container.querySelector('[aria-label="任务状态栏"], [aria-label="运行状态"], .office-run-status-bar, .office-global-status-bar')).toBeNull();
    expect(screen.getByLabelText('更多操作').closest('details')?.open).toBe(false);
    fireEvent.click(screen.getByLabelText('打开 Agent 工作区'));
    const workspace = await screen.findByRole('dialog', { name: 'Agent 工作区' });
    const tabs = within(workspace).getByRole('navigation', { name: 'Agent 工作区视图' });
    const tabButtons = within(tabs).getAllByRole('button');
    expect(tabButtons.map((button) => button.textContent?.replace(/\d+$/, ''))).toEqual(['团队', '上下文', '执行']);
    fireEvent.click(within(tabs).getByRole('button', { name: /^团队/ }));
    expect(workspace.querySelector('.office-workspace-lead')).not.toBeNull();
    expect(container.textContent).not.toMatch(/obsidian/i);
  } finally {
    vi.unstubAllGlobals();
  }
});

test('QA: the cached task list paints before a slow list refresh finishes', async () => {
  writeCachedTaskList('active', [task]);
  let finishList: (response: Response) => void = () => {};
  vi.mocked(api.tasks.list).mockImplementation(() => new Promise((resolve) => { finishList = resolve; }));

  const view = renderHook(() => useAgentOffice(undefined, false));

  expect(view.result.current.tasks.map((entry) => entry.taskId)).toEqual(['task-a']);
  expect(view.result.current.loading).toBe(false);

  finishList(new Response(JSON.stringify({ success: true, data: [task, secondTask] }), { status: 200 }));
  await waitFor(() => expect(view.result.current.tasks).toHaveLength(2));
});

test('QA: opening a task reads cached snapshot and transcript before the network answers', async () => {
  writeCachedTask(task);
  writeCachedHistory('task-a', history);
  let finishDetail: (response: Response) => void = () => {};
  let finishHistory: (response: Response) => void = () => {};
  vi.mocked(api.tasks.detail).mockImplementation(() => new Promise((resolve) => { finishDetail = resolve; }));
  vi.mocked(api.tasks.history).mockImplementation(() => new Promise((resolve) => { finishHistory = resolve; }));

  const view = renderHook(() => useAgentOffice('task-a', false));

  expect(view.result.current.task?.taskId).toBe('task-a');
  expect(view.result.current.history.messages.map((message) => message.id)).toEqual(['old-message', 'new-message']);
  expect(view.result.current.loading).toBe(false);
  expect(view.result.current.historyLoading).toBe(false);

  finishDetail(new Response(JSON.stringify({ success: true, data: task }), { status: 200 }));
  finishHistory(new Response(JSON.stringify({ success: true, data: { messages: history, errors: [] } }), { status: 200 }));
  await waitFor(() => expect(view.result.current.connectionError).toBeNull());
});

test('QA: a successful refresh persists the task list, snapshot and merged transcript', async () => {
  const list = renderHook(() => useAgentOffice(undefined, false));
  await waitFor(() => expect(list.result.current.tasks).toHaveLength(2));
  expect(readCachedTaskList('active')?.map((entry) => entry.taskId)).toEqual(['task-a', 'task-b']);

  const detail = renderHook(() => useAgentOffice('task-a', false));
  await waitFor(() => expect(detail.result.current.history.messages).toHaveLength(2));
  expect(readCachedTask('task-a')?.title).toBe('登录模块');
  expect(readCachedHistory('task-a')?.map((message) => message.id)).toEqual(['old-message', 'new-message']);
});

test('QA: an offline task visit keeps cached content readable instead of blanking', async () => {
  writeCachedTask(task);
  writeCachedHistory('task-a', history);
  vi.mocked(api.tasks.detail).mockRejectedValue(new Error('离线'));
  vi.mocked(api.tasks.history).mockRejectedValue(new Error('离线'));

  const view = renderHook(() => useAgentOffice('task-a', false));
  await waitFor(() => expect(view.result.current.connectionError).toBe('离线'));

  expect(view.result.current.task?.taskId).toBe('task-a');
  expect(view.result.current.history.messages).toHaveLength(2);
  expect(view.result.current.loading).toBe(false);
  expect(view.result.current.historyLoading).toBe(false);
});

test('QA: a deleted task reported as 404 clears its cached snapshot and transcript', async () => {
  writeCachedTask(task);
  writeCachedHistory('task-a', history);
  const notFound = () => Promise.resolve(new Response(JSON.stringify({ success: false, error: { code: 'TASK_NOT_FOUND', message: '任务不存在' } }), { status: 404 }));
  vi.mocked(api.tasks.detail).mockImplementation(notFound);
  vi.mocked(api.tasks.history).mockImplementation(notFound);

  const view = renderHook(() => useAgentOffice('task-a', false));
  await waitFor(() => expect(view.result.current.connectionError).toBe('任务不存在'));

  expect(readCachedTask('task-a')).toBeNull();
  expect(readCachedHistory('task-a')).toBeNull();
});

test.each([1280, 390])('QA: %s px keeps accepted status in the author stream and records off later requests', async (width) => {
  vi.stubGlobal('innerWidth', width);
  const userRow = { ...history[1], executionId: 'boss-a', role: 'user' as const, text: undefined };
  vi.mocked(api.tasks.detail).mockImplementation(() => ok({
    ...task,
    isRunning: false,
    bossStatus: 'idle',
    workItems: [{ ...worker, status: 'accepted', isRunning: false }],
    timeline: [{ eventId: 7, type: 'work_item_accepted', executionId: 'worker-a', workItemId: 'work-a', createdAt: '2026-10-10T00:02:30Z', payload: {} }],
  }));
  vi.mocked(api.tasks.history).mockImplementation(() => ok({ messages: [
    { ...userRow, id: 'request-1', content: '请实现接口', timestamp: '2026-10-10T00:01:00Z' },
    { ...userRow, id: 'worker-reply', executionId: 'worker-a', role: 'assistant', roleInTask: 'worker', authorName: '后端工程师', content: '接口已完成', timestamp: '2026-10-10T00:02:00Z' },
    { ...userRow, id: 'worker-tool', executionId: 'worker-a', role: 'assistant', roleInTask: 'worker', authorName: '后端工程师', kind: 'tool_use', toolName: 'shell', toolInput: { command: 'npm test' }, content: undefined, timestamp: '2026-10-10T00:02:01Z' },
    { ...userRow, id: 'request-2', content: '再补一个边界测试', timestamp: '2026-10-10T00:03:00Z' },
  ], errors: [] }));
  try {
    open();
    const laterRequest = (await screen.findByText('再补一个边界测试')).closest<HTMLElement>('.aui-office-message')!;
    // Execution records follow their author; a newer request never adopts them.
    expect(laterRequest.querySelector('.office-message-activity')).toBeNull();
    expect(laterRequest.textContent).not.toContain('npm test');
    const workerReply = (await screen.findByText('接口已完成')).closest<HTMLElement>('.aui-office-message')!;
    expect(within(workerReply).getByLabelText('展开工作记录')).toBeTruthy();
    expect(workerReply.textContent).not.toContain('请实现接口');

    // The accepted milestone keeps its own author-labelled status message in the activity stream.
    await showWorkspace('动态');
    const accepted = await screen.findByText('通过验收');
    const card = accepted.closest<HTMLElement>('.office-event-card') as HTMLElement;
    expect(card.textContent).toContain('后端工程师');
    expect(screen.getAllByText('通过验收')).toHaveLength(1);
  } finally {
    vi.unstubAllGlobals();
  }
});

test('work records after a newer request get their own author bubble instead of decorating an older reply', async () => {
  const row = { ...history[1], executionId: 'boss-a', role: 'user' as const, text: undefined };
  vi.mocked(api.tasks.detail).mockImplementation(() => ok({ ...task, workItems: [{ ...worker, isRunning: false, status: 'delivered' }] }));
  vi.mocked(api.tasks.history).mockImplementation(() => ok({ messages: [
    { ...row, id: 'request-1', content: '请实现接口', timestamp: '2026-10-10T00:01:00Z' },
    { ...row, id: 'worker-reply', executionId: 'worker-a', role: 'assistant', roleInTask: 'worker', authorName: '后端工程师', content: '接口已完成', timestamp: '2026-10-10T00:02:00Z' },
    { ...row, id: 'request-2', content: '再补一轮验证', timestamp: '2026-10-10T00:03:00Z' },
    { ...row, id: 'late-tool', executionId: 'worker-a', role: 'assistant', roleInTask: 'worker', authorName: '后端工程师', kind: 'tool_use', toolName: 'shell', toolInput: { command: 'npm test' }, content: undefined, timestamp: '2026-10-10T00:04:00Z' },
  ], errors: [] }));
  open();
  const olderReply = (await screen.findByText('接口已完成')).closest<HTMLElement>('.aui-office-message')!;
  const laterRequest = (await screen.findByText('再补一轮验证')).closest<HTMLElement>('.aui-office-message')!;
  expect(olderReply.querySelector('.office-message-activity')).toBeNull();
  expect(laterRequest.querySelector('.office-message-activity')).toBeNull();

  // The trailing record keeps its author and appears after the request it answers.
  const trailing = (await screen.findByText('执行工作记录')).closest<HTMLElement>('.aui-office-message')!;
  expect(trailing.querySelector('.aui-office-message-name')?.textContent).toBe('后端工程师');
  expect(within(trailing).getByLabelText('展开工作记录')).toBeTruthy();
  expect(laterRequest.compareDocumentPosition(trailing) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
});

for (const path of ['/office', '/office/new', '/office/task-a']) {
  test(`sidebar repeatedly opens and closes on ${path} without a header back button`, async () => {
    const view = open(path);
    await screen.findByRole('button', { name: '展开会话列表' });
    expect(view.container.querySelector('.office-header-back')).toBeNull();
    for (let attempt = 0; attempt < 3; attempt += 1) {
      fireEvent.click(screen.getByRole('button', { name: '展开会话列表' }));
      expect(view.container.querySelector('#office-sidebar')?.getAttribute('aria-hidden')).toBe('false');
      // The same header button must also close the drawer, not just the overlay.
      fireEvent.click(screen.getByRole('button', { name: '收起会话列表' }));
      expect(view.container.querySelector('#office-sidebar')?.getAttribute('aria-hidden')).toBe('true');
      fireEvent.click(screen.getByRole('button', { name: '展开会话列表' }));
      expect(view.container.querySelector('#office-sidebar')?.getAttribute('aria-hidden')).toBe('false');
      fireEvent.click(view.container.querySelector('.office-sidebar-overlay')!);
      expect(view.container.querySelector('#office-sidebar')?.getAttribute('aria-hidden')).toBe('true');
    }
  });
}
