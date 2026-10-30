import { render, screen } from '@testing-library/react';
import { beforeEach, expect, test, vi } from 'vitest';

import { OfficeWorkRecords } from '@/modules/agent-office/OfficeWorkRecords';
import { api } from '@/shared/api';
import type { OfficeMemorySettings, WorkRecordView } from '@/shared/types';

const ok = (data: unknown) => Promise.resolve(new Response(JSON.stringify({ success: true, data }), { status: 200, headers: { 'Content-Type': 'application/json' } }));

const record: WorkRecordView = {
  recordId: 'record-1',
  taskId: 'task-a',
  workItemId: 'work-a',
  employeeName: '后端工程师',
  provider: 'codex',
  title: '登录接口',
  summary: '补齐登录校验并跑通测试。',
  files: null,
  tests: null,
  tags: ['登录流程'],
  projectPath: '/repo/a',
  vaultPath: null,
  aiMemoryMirror: null,
  tokensUsed: 1200,
  createdAt: '2026-10-27T04:00:00Z',
};

const settings: OfficeMemorySettings = {
  vaultPath: '/Users/example/.cloudcli/memory',
  vaultConfigured: true,
  vaultWritable: true,
  aiMemory: { serverUrl: null, reachable: false },
};

beforeEach(() => {
  vi.spyOn(api.tasks, 'workRecords').mockImplementation(() => ok({ records: [record] }));
  vi.spyOn(api.tasks, 'workRecordTags').mockImplementation(() => ok({ tags: [{ tag: '登录流程', count: 1 }] }));
  vi.spyOn(api.tasks, 'memorySettings').mockImplementation(() => ok(settings));
});

test('QA: work-memory drawer uses product language instead of storage implementation names', async () => {
  const { container } = render(<OfficeWorkRecords taskId="task-a" open onClose={() => {}} onQuoteTag={() => {}} />);

  expect(await screen.findByText('本机工作记忆')).toBeTruthy();
  expect(screen.getByText('共享工作记录')).toBeTruthy();
  expect(screen.getByText('登录接口')).toBeTruthy();
  expect(screen.getByRole('button', { name: /引用 登录流程 方案到输入框/ })).toBeTruthy();
  expect(container.textContent).not.toMatch(/obsidian|vault|ai-memory/i);
});

test('QA: a record note never renders the physical vault path or its tooling name', async () => {
  vi.mocked(api.tasks.workRecords).mockImplementation(() => ok({
    records: [{ ...record, vaultPath: '/Users/example/.cloudcli/obsidian-vault/员工工作志/record-1.md' }],
  }));
  const { container } = render(<OfficeWorkRecords taskId="task-a" open onClose={() => {}} onQuoteTag={() => {}} />);

  expect(await screen.findByText('笔记：本机工作记忆')).toBeTruthy();
  expect(container.textContent).not.toMatch(/obsidian|vault|ai-memory/i);
  expect(container.innerHTML).not.toMatch(/obsidian|vault|ai-memory/i);
});

test('QA: a configured memory location is never echoed as a raw storage path', async () => {
  vi.mocked(api.tasks.memorySettings).mockImplementation(() => ok({
    ...settings,
    vaultPath: '/Users/example/.cloudcli/obsidian-vault',
  }));
  const { container } = render(<OfficeWorkRecords taskId="task-a" open onClose={() => {}} onQuoteTag={() => {}} />);

  expect(await screen.findByText(/本机工作记忆 · 自定义位置/)).toBeTruthy();
  expect(screen.getByRole('button', { name: '修改位置' })).toBeTruthy();
  expect(container.textContent).not.toMatch(/obsidian|vault|ai-memory/i);
  expect(container.innerHTML).not.toMatch(/obsidian|vault|ai-memory/i);
});

test('QA: a delivered record stays readable when no note path is available', async () => {
  render(<OfficeWorkRecords taskId="task-a" open onClose={() => {}} onQuoteTag={() => {}} />);

  expect(await screen.findByText('补齐登录校验并跑通测试。')).toBeTruthy();
  expect(screen.queryByText(/笔记：/)).toBeNull();
});
