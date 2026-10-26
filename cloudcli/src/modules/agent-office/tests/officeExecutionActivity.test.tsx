import type { ReactNode } from 'react';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { expect, test, vi } from 'vitest';

import { OfficeExecutionActivity } from '@/modules/agent-office/OfficeExecutionActivity';
import type { TaskHistoryMessage } from '@/shared/types';

vi.mock('@/modules/chat', () => ({ Markdown: ({ children }: { children: ReactNode }) => <div>{children}</div> }));

const tool: TaskHistoryMessage = { id: 'tool-a', executionId: 'boss-a', sessionId: 'boss-a', provider: 'opencode', roleInTask: 'main', kind: 'tool_use', toolName: '读取文件', toolInput: { path: 'src/main.ts' }, toolResult: { content: '文件内容', isError: false }, timestamp: '2026-10-11 03:00:00' };

test('real working messages collapse under one summary and retain expandable input and results', () => {
  const { container } = render(<OfficeExecutionActivity messages={[tool, { ...tool, id: 'thinking-a', kind: 'thinking', toolName: undefined, toolInput: undefined, toolResult: undefined, content: '检查边界条件', timestamp: '2026-10-11T03:00:02.500Z' }]} />);
  const details = screen.getByLabelText('展开工作记录').closest('details')!;
  expect(details.open).toBe(false);
  expect(screen.getByLabelText('展开工作记录').textContent).toContain('工作记录 · 2 条');
  expect(screen.getByLabelText('展开工作记录').textContent).toContain('2.5 秒');
  fireEvent.click(screen.getByLabelText('展开工作记录'));
  expect(details.open).toBe(true);
  const record = screen.getByText('读取文件 · 已返回').closest('details')!;
  expect(record.open).toBe(false);
  fireEvent.click(within(record).getByText('读取文件 · 已返回'));
  expect(record.open).toBe(true);
  expect(within(record).getByText(/src\/main.ts/, { selector: 'pre' })).toBeTruthy();
  expect(within(record).getByText('文件内容')).toBeTruthy();
  expect(screen.getByText('检查边界条件')).toBeTruthy();
  expect(container.querySelector('.office-chat-row')).toBeNull();
  expect(screen.queryByRole('status')).toBeNull();
});

test('failed tool output is retained and a single record does not invent a duration', () => {
  render(<OfficeExecutionActivity messages={[{ ...tool, toolResult: { content: '权限不足', isError: true } }]} />);
  expect(screen.getByText('读取文件 · 失败')).toBeTruthy();
  expect(screen.getByText('权限不足')).toBeTruthy();
  expect(screen.getByLabelText('展开工作记录').textContent).not.toContain('秒');
});

test('no work messages render no placeholder', () => {
  const { container } = render(<OfficeExecutionActivity messages={[]} />);
  expect(container.childElementCount).toBe(0);
});
