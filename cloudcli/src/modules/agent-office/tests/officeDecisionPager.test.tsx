import { act, fireEvent, render, screen } from '@testing-library/react';
import { expect, test, vi } from 'vitest';
import { OfficeDecisionPager } from '@/modules/agent-office/OfficeDecisionPager';
import type { TaskTimelineEntry, TaskView } from '@/shared/types';

const task = { taskId: 'task-a', workItems: [], selectedRoles: [] } as unknown as TaskView;
const question = (eventId: number): TaskTimelineEntry => ({ eventId, type: 'integration_coordination_blocked', executionId: 'boss-a', createdAt: '2026-10-10T00:03:00Z', payload: { reason: `待处理问题 ${eventId}`, suggestedActions: ['保留现有改动', '重新验证'], requiresDecision: true } });
const questions = [question(8), question(9)];
const props = { task, events: questions, credentials: [], disabled: false, onSelect: vi.fn() };

test('page controls preserve independent selected and custom answers without submitting them', () => {
  const onSubmit = vi.fn().mockResolvedValue(undefined);
  render(<OfficeDecisionPager {...props} onSubmit={onSubmit} />);
  expect(screen.getAllByRole('article')).toHaveLength(1);
  expect((screen.getByRole('button', { name: '确认提交' }) as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(screen.getByRole('button', { name: '选择建议 2：重新验证' }));
  fireEvent.click(screen.getByRole('button', { name: '下一项' }));
  fireEvent.click(screen.getByRole('button', { name: /其他/ }));
  fireEvent.change(screen.getByLabelText('自定义处理方式'), { target: { value: '  请先说明风险  ' } });
  fireEvent.click(screen.getByRole('button', { name: '上一项' }));
  expect(screen.getByRole('button', { name: '选择建议 2：重新验证' }).getAttribute('aria-pressed')).toBe('true');
  expect(screen.queryByLabelText('自定义处理方式')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '查看第 2 项问题' }));
  expect((screen.getByLabelText('自定义处理方式') as HTMLTextAreaElement).value).toBe('  请先说明风险  ');
  expect(onSubmit).not.toHaveBeenCalled();
});

test('a failed submission keeps the answer for retry and submitted questions cannot send twice', async () => {
  let reject!: (error: Error) => void;
  const onSubmit = vi.fn().mockImplementationOnce(() => new Promise<void>((_resolve, fail) => { reject = fail; })).mockResolvedValue(undefined);
  render(<OfficeDecisionPager {...props} onSubmit={onSubmit} />);
  fireEvent.click(screen.getByRole('button', { name: '选择建议 1：保留现有改动' }));
  fireEvent.click(screen.getByRole('button', { name: '确认提交' }));
  const pendingButton = screen.getByRole('button', { name: '提交中…' });
  expect(pendingButton.querySelector('svg')).toBeTruthy();
  expect(pendingButton.getAttribute('aria-busy')).toBe('true');
  fireEvent.click(pendingButton);
  expect(onSubmit).toHaveBeenCalledOnce();
  await act(async () => { reject(new Error('网络暂时不可用')); });
  expect(screen.getByRole('alert').textContent).toBe('网络暂时不可用');
  expect(screen.getByRole('button', { name: '选择建议 1：保留现有改动' }).getAttribute('aria-pressed')).toBe('true');
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: '确认提交' })); });
  expect(onSubmit).toHaveBeenLastCalledWith(8, '关于「成果整合」的待处理问题，我的决策是：保留现有改动');
  expect(screen.getByText('第 2 / 2 项')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '上一项' }));
  expect((screen.getByRole('button', { name: '已提交' }) as HTMLButtonElement).disabled).toBe(true);
  expect(screen.queryByRole('alert')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '已提交' }));
  expect(onSubmit).toHaveBeenCalledTimes(2);
});

test('removing the selected question falls back and a replacement never inherits its answer', () => {
  const onSubmit = vi.fn().mockResolvedValue(undefined);
  const view = render(<OfficeDecisionPager {...props} onSubmit={onSubmit} />);
  fireEvent.click(screen.getByRole('button', { name: '下一项' }));
  fireEvent.click(screen.getByRole('button', { name: /其他/ }));
  fireEvent.change(screen.getByLabelText('自定义处理方式'), { target: { value: '仅用于旧问题' } });
  view.rerender(<OfficeDecisionPager {...props} events={[question(8), question(10)]} onSubmit={onSubmit} />);
  expect(screen.getByText('待处理问题 8')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '下一项' }));
  expect(screen.getByText('待处理问题 10')).toBeTruthy();
  expect(screen.queryByLabelText('自定义处理方式')).toBeNull();
  expect((screen.getByRole('button', { name: '确认提交' }) as HTMLButtonElement).disabled).toBe(true);
  view.rerender(<OfficeDecisionPager {...props} onSubmit={onSubmit} />);
  fireEvent.click(screen.getByRole('button', { name: '下一项' }));
  fireEvent.click(screen.getByRole('button', { name: /其他/ }));
  expect((screen.getByLabelText('自定义处理方式') as HTMLTextAreaElement).value).toBe('');
});

test('a pending receipt does not move a page the user selected or leak into another task', async () => {
  let resolve!: () => void;
  const onSubmit = vi.fn().mockImplementation(() => new Promise<void>((done) => { resolve = done; }));
  const threeQuestions = [...questions, question(10)];
  const view = render(<OfficeDecisionPager key={task.taskId} {...props} events={threeQuestions} onSubmit={onSubmit} />);
  fireEvent.click(screen.getByRole('button', { name: '选择建议 1：保留现有改动' }));
  fireEvent.click(screen.getByRole('button', { name: '确认提交' }));
  fireEvent.click(screen.getByRole('button', { name: '查看第 3 项问题' }));
  await act(async () => { resolve(); });
  expect(screen.getByText('第 3 / 3 项')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '选择建议 2：重新验证' }));
  fireEvent.click(screen.getByRole('button', { name: '确认提交' }));
  const otherTask = { ...task, taskId: 'task-b' };
  view.rerender(<OfficeDecisionPager key={otherTask.taskId} {...props} task={otherTask} onSubmit={onSubmit} />);
  await act(async () => { resolve(); });
  expect(screen.getByText('第 1 / 2 项')).toBeTruthy();
  expect(screen.getByRole('button', { name: '选择建议 1：保留现有改动' }).getAttribute('aria-pressed')).toBe('false');
  expect((screen.getByRole('button', { name: '确认提交' }) as HTMLButtonElement).disabled).toBe(true);
});

test('a response to a resolved question cannot restore it or change the replacement question', async () => {
  let reject!: (error: Error) => void;
  const onSubmit = vi.fn().mockImplementation(() => new Promise<void>((_resolve, fail) => { reject = fail; }));
  const view = render(<OfficeDecisionPager {...props} onSubmit={onSubmit} />);
  fireEvent.click(screen.getByRole('button', { name: '选择建议 1：保留现有改动' }));
  fireEvent.click(screen.getByRole('button', { name: '确认提交' }));
  view.rerender(<OfficeDecisionPager {...props} events={[question(9)]} onSubmit={onSubmit} />);
  await act(async () => { reject(new Error('旧问题提交失败')); });
  expect(screen.getByText('待处理问题 9')).toBeTruthy();
  expect(screen.queryByRole('alert')).toBeNull();
  expect((screen.getByRole('button', { name: '确认提交' }) as HTMLButtonElement).disabled).toBe(true);
});

test('submitting the first question disables its submit button and automatically jumps to the next question', async () => {
  const onSubmit = vi.fn().mockResolvedValue(undefined);
  render(<OfficeDecisionPager {...props} events={[question(1), question(2)]} onSubmit={onSubmit} />);
  expect(screen.getByText('第 1 / 2 项')).toBeTruthy();
  expect(screen.getByText('待处理问题 1')).toBeTruthy();

  // Select an answer on question 1
  fireEvent.click(screen.getByRole('button', { name: '选择建议 1：保留现有改动' }));
  const submitButton = screen.getByRole('button', { name: '确认提交' }) as HTMLButtonElement;
  expect(submitButton.disabled).toBe(false);

  // Submit question 1
  await act(async () => { fireEvent.click(submitButton); });
  expect(onSubmit).toHaveBeenCalledWith(1, '关于「成果整合」的待处理问题，我的决策是：保留现有改动');

  // Should have automatically navigated to question 2
  expect(screen.getByText('第 2 / 2 项')).toBeTruthy();
  expect(screen.getByText('待处理问题 2')).toBeTruthy();
  // Question 2 submit button should not be clickable yet
  expect((screen.getByRole('button', { name: '确认提交' }) as HTMLButtonElement).disabled).toBe(true);

  // Navigate back to question 1
  fireEvent.click(screen.getByRole('button', { name: '上一项' }));
  expect(screen.getByText('第 1 / 2 项')).toBeTruthy();
  expect(screen.getByText('待处理问题 1')).toBeTruthy();
  // Question 1 submit button must NOT be clickable and should show "已提交"
  const q1Button = screen.getByRole('button', { name: '已提交' }) as HTMLButtonElement;
  expect(q1Button.disabled).toBe(true);
  fireEvent.click(q1Button);
  expect(onSubmit).toHaveBeenCalledTimes(1);
});

test('ignoring a question submits the ignore decision, jumps to next, and disables submitted question', async () => {
  const onSubmit = vi.fn().mockResolvedValue(undefined);
  render(<OfficeDecisionPager {...props} events={[question(1), question(2)]} onSubmit={onSubmit} />);
  expect(screen.getByText('第 1 / 2 项')).toBeTruthy();

  // Click ignore on question 1 without selecting an answer
  const ignoreButton = screen.getByRole('button', { name: '忽略' }) as HTMLButtonElement;
  expect(ignoreButton.disabled).toBe(false);
  await act(async () => { fireEvent.click(ignoreButton); });

  expect(onSubmit).toHaveBeenCalledWith(1, '关于「成果整合」的待处理问题，我的决策是：忽略此问题，不作处理。');
  // Auto jumps to question 2
  expect(screen.getByText('第 2 / 2 项')).toBeTruthy();
  expect(screen.getByText('待处理问题 2')).toBeTruthy();

  // Go back to question 1 and verify it is disabled with "已提交"
  fireEvent.click(screen.getByRole('button', { name: '上一项' }));
  expect((screen.getByRole('button', { name: '已提交' }) as HTMLButtonElement).disabled).toBe(true);
});
