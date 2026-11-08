import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

import { OfficeConversationRow } from '@/modules/agent-office/OfficeConversationRow';
import { OfficeSidebar } from '@/modules/agent-office/OfficeSidebar';
import type { TaskView } from '@/shared/types';

const projects = [
  { projectId: 'project-a', displayName: '项目甲', fullPath: '/repo/a' },
  { projectId: 'project-b', displayName: '项目乙', fullPath: '/repo/b' },
];

function task(taskId: string, overrides: Partial<TaskView> = {}): TaskView {
  return {
    taskId,
    title: taskId,
    goal: null,
    projectId: 'project-a',
    projectPath: '/repo/a',
    provider: 'codex',
    status: 'active',
    primarySessionId: null,
    createdAt: '2026-11-03T00:00:00Z',
    updatedAt: '2026-11-03T00:00:00Z',
    executions: [],
    timeline: [],
    workItems: [],
    cost: { taskId, tokensUsed: 0, anyUsageUnknown: false },
    latestHandoff: null,
    ...overrides,
  };
}

function sidebarProps() {
  return {
    tasks: [task('登录对话')],
    projects,
    selectedProjectIds: [] as string[],
    onSelectProject: vi.fn(),
    onClearProject: vi.fn(),
    taskCountByProject: { 'project-a': 1, 'project-b': 0, 'multi-project': 0 },
    query: '',
    onQueryChange: vi.fn(),
    attentionOnly: false,
    onToggleAttention: vi.fn(),
    attentionCount: 0,
    archive: false,
    onToggleArchive: vi.fn(),
    onOpenSettings: vi.fn(),
    onOpenProjectCreate: vi.fn(),
    onOpenMultiProject: vi.fn(),
    onEditTask: vi.fn(),
    onArchiveTask: vi.fn(),
    credentials: [],
    isOpen: true,
    onClose: vi.fn(),
  };
}

beforeEach(() => localStorage.clear());
afterEach(cleanup);

test('places every conversation once, prioritizing stable project identity and separating multi-project tasks', () => {
  const props = sidebarProps();
  props.tasks = [
    task('跨项目协作', { projectPaths: ['/repo/a', '/repo/b'] }),
    task('按标识归属', { projectId: 'project-b', projectPath: '/repo/a' }),
    task('按路径归属', { projectId: null, projectPath: '/repo/a' }),
    task('未关联项目', { projectId: null, projectPath: '/unknown' }),
  ];
  render(<MemoryRouter><OfficeSidebar {...props} /></MemoryRouter>);
  const list = screen.getByRole('navigation', { name: '对话列表' });
  expect(within(list).getAllByRole('link', { name: /^打开任务对话：/ })).toHaveLength(4);
  const group = (name: RegExp) => within(list).getByRole('button', { name }).closest('.office-sidebar-project-group') as HTMLElement;
  expect(within(group(/多项目协同/)).getByRole('link', { name: '打开任务对话：跨项目协作' })).toBeTruthy();
  expect(within(group(/项目乙/)).getByRole('link', { name: '打开任务对话：按标识归属' })).toBeTruthy();
  expect(within(group(/项目甲/)).getByRole('link', { name: '打开任务对话：按路径归属' })).toBeTruthy();
  expect(within(group(/其他对话/)).getByRole('link', { name: '打开任务对话：未关联项目' })).toBeTruthy();
});

test('remembers project folds and the recent view while ordering conversations by last activity', () => {
  const props = sidebarProps();
  props.tasks = [task('较早对话'), task('最新对话', { updatedAt: '2026-11-04T00:00:00Z' })];
  const first = render(<MemoryRouter><OfficeSidebar {...props} /></MemoryRouter>);
  fireEvent.click(within(screen.getByRole('navigation', { name: '对话列表' })).getByRole('button', { name: /项目甲/ }));
  expect(screen.queryByRole('link', { name: '打开任务对话：较早对话' })).toBeNull();
  first.unmount();
  const second = render(<MemoryRouter><OfficeSidebar {...props} /></MemoryRouter>);
  expect(within(screen.getByRole('navigation', { name: '对话列表' })).getByRole('button', { name: /项目甲/ }).getAttribute('aria-expanded')).toBe('false');
  fireEvent.click(screen.getByRole('button', { name: '最近对话' }));
  expect(within(screen.getByRole('navigation', { name: '对话列表' })).getAllByRole('link').map((link) => link.getAttribute('aria-label'))).toEqual(['打开任务对话：最新对话', '打开任务对话：较早对话']);
  second.unmount();
  render(<MemoryRouter><OfficeSidebar {...props} /></MemoryRouter>);
  expect(screen.getByRole('button', { name: '最近对话' }).getAttribute('aria-pressed')).toBe('true');
  fireEvent.click(screen.getByRole('button', { name: '按项目' }));
  expect(within(screen.getByRole('navigation', { name: '对话列表' })).getByRole('button', { name: /项目甲/ }).getAttribute('aria-expanded')).toBe('false');
});

test('reveals filtered matches in folded projects without losing the saved fold', () => {
  const props = sidebarProps();
  const view = render(<MemoryRouter><OfficeSidebar {...props} /></MemoryRouter>);
  fireEvent.click(within(screen.getByRole('navigation', { name: '对话列表' })).getByRole('button', { name: /项目甲/ }));
  view.rerender(<MemoryRouter><OfficeSidebar {...props} query="登录" /></MemoryRouter>);
  expect(screen.getByRole('link', { name: '打开任务对话：登录对话' })).toBeTruthy();
  view.rerender(<MemoryRouter><OfficeSidebar {...props} attentionOnly /></MemoryRouter>);
  expect(screen.getByRole('link', { name: '打开任务对话：登录对话' })).toBeTruthy();
  view.rerender(<MemoryRouter><OfficeSidebar {...props} /></MemoryRouter>);
  expect(screen.queryByRole('link', { name: '打开任务对话：登录对话' })).toBeNull();
});

test('dispatches row edit, archive and restore for the selected task without navigating', () => {
  const entry = task('登录对话');
  const onEditTask = vi.fn();
  const onArchiveTask = vi.fn();
  const onNavigate = vi.fn();
  const view = render(<MemoryRouter><OfficeConversationRow task={entry} active projectLabel="项目甲" onEditTask={onEditTask} onArchiveTask={onArchiveTask} onNavigate={onNavigate} /></MemoryRouter>);
  expect(screen.getByRole('link', { name: '打开任务对话：登录对话' }).getAttribute('aria-current')).toBe('page');
  fireEvent.click(screen.getByRole('button', { name: '对话操作：登录对话' }));
  fireEvent.click(screen.getByRole('button', { name: '编辑 / 重命名' }));
  expect(onEditTask).toHaveBeenCalledWith(entry);
  expect(onNavigate).not.toHaveBeenCalled();
  expect(screen.queryByRole('group', { name: '管理对话：登录对话' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '对话操作：登录对话' }));
  fireEvent.click(screen.getByRole('button', { name: '归档对话' }));
  expect(onArchiveTask).toHaveBeenCalledWith(entry);
  const archived = { ...entry, status: 'archived' };
  view.rerender(<MemoryRouter><OfficeConversationRow task={archived} onArchiveTask={onArchiveTask} /></MemoryRouter>);
  fireEvent.click(screen.getByRole('button', { name: '对话操作：登录对话' }));
  fireEvent.click(screen.getByRole('button', { name: '恢复对话' }));
  expect(onArchiveTask).toHaveBeenLastCalledWith(archived);
  view.rerender(<MemoryRouter><OfficeConversationRow task={entry} disabled onEditTask={onEditTask} /></MemoryRouter>);
  expect(screen.getByRole('button', { name: '对话操作：登录对话' }).hasAttribute('disabled')).toBe(true);
});

test('keeps navigation and existing filters and creation actions available', () => {
  const props = { ...sidebarProps(), selectedProjectIds: ['project-a'], attentionOnly: true };
  render(<MemoryRouter><OfficeSidebar {...props} /></MemoryRouter>);
  expect(screen.getByRole('link', { name: '新对话' }).getAttribute('href')).toBe('/office/new?project=project-a');
  fireEvent.change(screen.getByRole('textbox', { name: '搜索任务对话' }), { target: { value: '登录' } });
  expect(props.onQueryChange).toHaveBeenCalledWith('登录');
  fireEvent.click(screen.getByRole('button', { name: '需处理 0' }));
  expect(props.onToggleAttention).toHaveBeenCalledOnce();
  fireEvent.click(screen.getByRole('button', { name: '归档对话' }));
  expect(props.onToggleArchive).toHaveBeenCalledOnce();
  fireEvent.click(screen.getByRole('button', { name: '发起多项目协同' }));
  expect(props.onOpenMultiProject).toHaveBeenCalledOnce();
  fireEvent.click(screen.getByRole('button', { name: '新建项目' }));
  expect(props.onOpenProjectCreate).toHaveBeenCalledOnce();
  fireEvent.click(screen.getByRole('button', { name: '系统设置' }));
  expect(props.onOpenSettings).toHaveBeenCalledOnce();
  fireEvent.click(screen.getByRole('link', { name: '打开任务对话：登录对话' }));
  expect(props.onClose).toHaveBeenCalledTimes(4);
});

test('closes row actions with Escape and omits dates when timestamps are missing', () => {
  const onEditTask = vi.fn();
  const view = render(<MemoryRouter><OfficeConversationRow task={task('无日期', { createdAt: null, updatedAt: null })} onEditTask={onEditTask} /></MemoryRouter>);
  expect(view.container.querySelector('time')).toBeNull();
  const options = screen.getByRole('button', { name: '对话操作：无日期' });
  fireEvent.click(options);
  fireEvent.keyDown(screen.getByRole('button', { name: '编辑 / 重命名' }), { key: 'Escape' });
  expect(options.getAttribute('aria-expanded')).toBe('false');
  expect(document.activeElement).toBe(options);
});
