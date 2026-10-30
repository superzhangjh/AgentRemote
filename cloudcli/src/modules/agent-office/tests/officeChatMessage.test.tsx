import type { ReactNode } from 'react';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { expect, test, vi } from 'vitest';

import { OfficeChatMessage } from '@/modules/agent-office/OfficeChatMessage';
import type { CredentialProfile, TaskHistoryMessage, TaskView } from '@/shared/types';

vi.mock('@/modules/chat', () => ({ Markdown: ({ children }: { children: ReactNode }) => <div>{children}</div> }));

const profile: CredentialProfile = { credentialId: 'glm-key', name: 'GLM 测试', kind: 'glm', plan: null, baseUrl: 'https://example.test', models: ['glm-5'], defaultModel: 'glm-5', maskedKey: '***', configured: true, createdAt: '', updatedAt: '', verification: { status: 'unknown', message: null, checkedAt: null } };
const task: TaskView = { taskId: 'task-a', title: '检查项目', goal: '检查项目', projectPath: '/repo', provider: 'opencode', status: 'active', primarySessionId: 'boss-a', createdAt: null, updatedAt: null, executions: [{ sessionId: 'old-a', provider: 'opencode', credentialId: 'glm-key', title: '原负责人', model: 'glm-5', effort: null, role: 'main', isPrimary: false, createdAt: null, updatedAt: null }], timeline: [], workItems: [], cost: { taskId: 'task-a', tokensUsed: 0, anyUsageUnknown: false }, latestHandoff: null };
const message: TaskHistoryMessage = { id: 'message-a', executionId: 'old-a', sessionId: 'old-a', provider: 'opencode', roleInTask: 'main', role: 'assistant', kind: 'text', authorName: '原负责人', authorAnimalId: 'lion', authorNote: '负责协调', content: '实际评估说明', timestamp: '2026-10-11T03:00:00Z' };
const props = { task, credentials: [profile], fallbackName: '当前负责人', onSelect: vi.fn() };

test('user JSON is visible with only the user identity and timestamp', () => {
  const content = '{"summary":"需要保留完整内容","data":[1,2]}';
  const { container } = render(<OfficeChatMessage {...props} entry={{ ...message, role: 'user', content }} />);
  const row = container.querySelector('.office-chat-row.user')!;
  expect(within(row as HTMLElement).getByText(content).closest('details')).toBeNull();
  expect(within(row as HTMLElement).getByText('我')).toBeTruthy();
  expect(row.querySelector('time')).not.toBeNull();
  expect(row.querySelector('.office-agent-icon')).toBeNull();
  expect(row.querySelector('.office-animal-avatar')).toBeNull();
  expect(row.querySelector('.office-role-note')).toBeNull();
  expect(row.textContent).not.toContain('OpenCode');
  expect(row.textContent).not.toContain('GLM');
});

test('ordinary assistant arrays stay visible and original history brand overrides the current API profile', () => {
  const content = '[{"name":"一项真实结果"},"第二项"]';
  const { container } = render(<OfficeChatMessage {...props} entry={{ ...message, credentialKind: 'deepseek', content }} />);
  expect(screen.getByText(content).closest('details')).toBeNull();
  expect(screen.getByText('负责协调')).toBeTruthy();
  expect(screen.getByText('DeepSeek')).toBeTruthy();
  expect(container.querySelector('.office-agent-icon')?.getAttribute('data-agent')).toBe('deepseek');
  expect(container.querySelector('.office-role-avatar .office-avatar-agent .office-agent-icon')?.getAttribute('data-agent')).toBe('deepseek');
  expect(container.querySelector('.office-chat-author .office-agent-icon')).toBeNull();
  expect(screen.queryByText('GLM')).toBeNull();
});

test('history without explicit brand reads its original execution profile', () => {
  const { container } = render(<OfficeChatMessage {...props} entry={message} />);
  expect(screen.getByText('GLM')).toBeTruthy();
  expect(container.querySelector('.office-agent-icon')?.getAttribute('data-agent')).toBe('glm');
  expect(screen.queryByText('OpenCode')).toBeNull();
});

test('historical model, effort and fast mode snapshots survive later role and execution configuration changes', () => {
  render(<OfficeChatMessage {...props} task={{ ...task, executions: [{ ...task.executions[0], model: 'new-model', effort: 'low', fastMode: false }] }} entry={{ ...message, model: 'original-model', effort: 'high', fastMode: true }} />);
  expect(screen.getByText('original-model · 强度 high · Fast')).toBeTruthy();
  expect(screen.queryByText(/new-model/)).toBeNull();
});

test('config shows only the short model name and tags fast mode only when it is on', () => {
  const { unmount } = render(<OfficeChatMessage {...props} entry={{ ...message, model: 'opencode-go/glm-5.3-flash', fastMode: false }} />);
  expect(screen.getByText('glm-5.3-flash')).toBeTruthy();
  expect(screen.queryByText(/Fast/)).toBeNull();
  unmount();
  render(<OfficeChatMessage {...props} entry={{ ...message, model: 'opencode-go/glm-5.3-flash', effort: 'high', fastMode: true }} />);
  expect(screen.getByText('glm-5.3-flash · 强度 high · Fast')).toBeTruthy();
});

test('a queued message shows its queued state and offers immediate guidance', () => {
  const onSteer = vi.fn();
  render(<OfficeChatMessage {...props} entry={{ ...message, role: 'user', content: '先检查接口', text: 'message_queued' }} queued onSteer={onSteer} />);
  expect(screen.getByText('已排队，等待当前工作结束')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '引导' }));
  expect(onSteer).toHaveBeenCalledOnce();
});

test('delegated work reaches the reader as @mentions in the body without an avatar card', () => {
  const content = '接口与测试可以并行检查。\n\n@接口检查 负责：仅阅读 server 并汇报接口风险。';
  const { container } = render(<OfficeChatMessage {...props} entry={{ ...message, content, delegations: [{ roleId: 'engineer', animalId: 'fox', name: '工程师', note: '接口检查', workItemId: 'work-a', goal: '仅阅读 server 并汇报接口风险。' }] }} />);
  expect(screen.getByText(/@接口检查/)).toBeTruthy();
  expect(container.querySelector('.office-message-delegations')).toBeNull();
  expect(container.querySelector('.office-message-delegation')).toBeNull();
  expect(screen.queryByLabelText('查看委派：接口检查')).toBeNull();
  expect(container.querySelector('.office-structured')).toBeNull();
});

test('delegation metadata never renders a detached card even when the body has no mention', () => {
  const { container } = render(<OfficeChatMessage {...props} entry={{ ...message, content: '执行方案：协作执行。', delegations: [{ roleId: 'engineer', animalId: 'fox', name: '工程师', note: '接口检查', workItemId: 'work-a', goal: '检查接口' }] }} />);
  expect(screen.getByText('执行方案：协作执行。')).toBeTruthy();
  expect(container.querySelector('.office-message-delegations')).toBeNull();
  expect(container.querySelector('details.office-message-delegation')).toBeNull();
});

test('a final delivery message renders the structured report instead of raw markdown', () => {
  const { container } = render(<OfficeChatMessage {...props} entry={{ ...message, content: '### 🎉 任务已完成，成果交付汇总', deliverySummary: { goal: '支持导出报表', validation: { status: 'passed', summary: '全部门禁通过', gates: [] }, members: [] } }} />);
  expect(screen.getByLabelText('成果交付汇总')).toBeTruthy();
  expect(screen.getByText('全部门禁通过')).toBeTruthy();
  expect(screen.queryByText('### 🎉 任务已完成，成果交付汇总')).toBeNull();
  expect(container.querySelector('.office-delivery-report')).not.toBeNull();
});

test('a long press selects the exact reply while a short press and scrolling do not', () => {
  vi.useFakeTimers();
  vi.stubGlobal('PointerEvent', MouseEvent);
  try {
    const onReply = vi.fn();
    const { container, unmount } = render(<OfficeChatMessage {...props} entry={message} onReply={onReply} />);
    const bubble = container.querySelector('.office-chat-bubble')!;
    fireEvent.pointerDown(bubble, { button: 0 });
    act(() => { vi.advanceTimersByTime(200); });
    fireEvent.pointerUp(bubble);
    act(() => { vi.advanceTimersByTime(600); });
    expect(onReply).not.toHaveBeenCalled();
    fireEvent.pointerDown(bubble, { button: 0, clientX: 20, clientY: 20 });
    fireEvent.pointerMove(bubble, { clientX: 20, clientY: 50 });
    act(() => { vi.advanceTimersByTime(600); });
    expect(onReply).not.toHaveBeenCalled();
    fireEvent.pointerDown(bubble, { button: 0 });
    fireEvent.scroll(document);
    act(() => { vi.advanceTimersByTime(600); });
    expect(onReply).not.toHaveBeenCalled();
    fireEvent.pointerDown(bubble, { button: 0 });
    act(() => { vi.advanceTimersByTime(500); });
    expect(onReply).toHaveBeenCalledExactlyOnceWith(message);
    fireEvent.pointerUp(bubble);
    expect(screen.queryByRole('button', { name: '回复这条消息' })).toBeNull();
    fireEvent.contextMenu(bubble);
    expect(onReply).toHaveBeenCalledTimes(1);
    fireEvent.pointerDown(bubble, { button: 0 });
    unmount();
    act(() => { vi.advanceTimersByTime(600); });
    expect(onReply).toHaveBeenCalledTimes(1);
  } finally { vi.useRealTimers(); vi.unstubAllGlobals(); }
});

test('a press on message links keeps the link operable and does not choose a reply', () => {
  vi.useFakeTimers();
  try {
    const onReply = vi.fn();
    const { container } = render(<OfficeChatMessage {...props} entry={message} onReply={onReply} />);
    const link = document.createElement('a');
    link.href = 'https://example.test'; link.textContent = '文档';
    container.querySelector('.office-chat-bubble')!.append(link);
    const clicked = vi.fn((event: Event) => event.preventDefault());
    link.addEventListener('click', clicked);
    fireEvent.pointerDown(link, { button: 0 });
    act(() => { vi.advanceTimersByTime(600); });
    expect(onReply).not.toHaveBeenCalled();
    fireEvent.contextMenu(link);
    expect(onReply).not.toHaveBeenCalled();
    fireEvent.click(link);
    expect(clicked).toHaveBeenCalledTimes(1);
  } finally { vi.useRealTimers(); }
});

test('employee avatars open the same workbench and work details sit below the reply', () => {
  const onSelect = vi.fn();
  const activity: TaskHistoryMessage = { ...message, id: 'tool-a', kind: 'tool_use', toolName: '测试工具', content: '', toolInput: { path: 'src/test.ts' } };
  const { container } = render(<OfficeChatMessage {...props} entry={message} onSelect={onSelect} activity={[activity]} />);
  fireEvent.click(screen.getByRole('button', { name: '查看员工：负责协调' }));
  expect(onSelect).toHaveBeenCalledWith('boss');
  expect(screen.getByLabelText('展开工作记录').closest('details')?.open).toBe(false);
  expect(container.querySelector('.office-chat-bubble .office-message-activity')).toBeNull();
});
