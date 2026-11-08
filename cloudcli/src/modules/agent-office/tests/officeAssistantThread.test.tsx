import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, expect, test, vi } from 'vitest';
import { ActionBarPrimitive, AssistantRuntimeProvider, MessagePrimitive, useExternalStoreRuntime } from '@assistant-ui/react';
import type { ThreadMessageLike } from '@assistant-ui/react';

import { OfficeAssistantThread } from '@/modules/agent-office/OfficeAssistantThread';

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  HTMLElement.prototype.scrollTo = vi.fn();
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: vi.fn().mockResolvedValue(undefined) } });
});

function Thread({ messages, isRunning = false, children }: { messages: ThreadMessageLike[]; isRunning?: boolean; children?: React.ReactNode }) {
  const runtime = useExternalStoreRuntime({ convertMessage: (message: ThreadMessageLike) => message, messages: messages.map(message => ({ ...message, content: typeof message.content === 'string' ? [{ type: 'text' as const, text: message.content }] : message.content, metadata: { custom: { officeMessage: message } } })), isRunning, onNew, onCancel });
  return <AssistantRuntimeProvider runtime={runtime}><OfficeAssistantThread composer={<textarea aria-label="新消息" />} renderMessage={renderMessage}>{children}</OfficeAssistantThread></AssistantRuntimeProvider>;
}
const renderMessage = (message: ThreadMessageLike) => <MessagePrimitive.Root><p>{typeof message.content === 'string' ? message.content : '业务卡片'}</p>{message.role !== 'system' && <ActionBarPrimitive.Copy aria-label="复制消息" />}</MessagePrimitive.Root>;
const onNew = vi.fn();
const onCancel = vi.fn();

test('renders office history and business cards through assistant-ui and copies the correct message', async () => {
  const messages: ThreadMessageLike[] = [
    { id: 'user', role: 'user', content: '请修复登录' },
    { id: 'worker', role: 'assistant', content: '员工甲：已修复登录' },
    { id: 'approval', role: 'system', content: '等待审批' },
  ];
  const view = render(<Thread messages={messages} isRunning={false}><button>批准执行</button></Thread>);
  expect(screen.getByText('请修复登录')).toBeTruthy();
  expect(screen.getByText('员工甲：已修复登录')).toBeTruthy();
  expect(screen.getByText('等待审批')).toBeTruthy();
  expect(screen.getByRole('button', { name: '批准执行' })).toBeTruthy();
  expect(screen.getByLabelText('新消息').closest('.aui-office-footer')).toBeTruthy();
  expect(screen.getByLabelText('新消息').closest('.aui-office-viewport')).toBeTruthy();
  expect(screen.getAllByLabelText('复制消息')).toHaveLength(2);
  fireEvent.click(screen.getAllByLabelText('复制消息')[1]);
  await waitFor(() => expect(navigator.clipboard.writeText).toHaveBeenCalledWith('员工甲：已修复登录'));
  view.rerender(<Thread messages={[...messages, { id: 'worker-2', role: 'assistant', content: '员工乙：测试通过' }]} isRunning />);
  expect(await screen.findByText('员工乙：测试通过')).toBeTruthy();
  expect(screen.getAllByText('员工甲：已修复登录')).toHaveLength(1);
  view.rerender(<Thread messages={[{ id: 'worker-2', role: 'assistant', content: '员工乙：补充验证通过' }]} isRunning={false} />);
  expect(await screen.findByText('员工乙：补充验证通过')).toBeTruthy();
  await waitFor(() => expect(screen.queryByText('员工甲：已修复登录')).toBeNull());
  fireEvent.click(screen.getByLabelText('复制消息'));
  await waitFor(() => expect(navigator.clipboard.writeText).toHaveBeenLastCalledWith('员工乙：补充验证通过'));
  expect(onNew).not.toHaveBeenCalled();
});
