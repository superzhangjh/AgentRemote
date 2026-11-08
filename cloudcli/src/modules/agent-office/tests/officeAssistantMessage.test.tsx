import type { ComponentProps, ReactNode } from 'react';
import { AssistantRuntimeProvider, ThreadPrimitive, useExternalStoreRuntime } from '@assistant-ui/react';
import type { ThreadMessageLike } from '@assistant-ui/react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, expect, test, vi } from 'vitest';

import { OfficeAssistantMessage } from '@/modules/agent-office/OfficeAssistantMessage';
import type { ChatAttachment, ChatImage, CredentialProfile, TaskHistoryMessage, TaskRoleTemplate, TaskView } from '@/shared/types';

vi.mock('@/modules/chat', () => ({
  Markdown: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  ChatMessageFiles: ({ files }: { files: ChatAttachment[] }) => <>{files.map((file) => <a href={file.path} key={file.path}>{file.name}</a>)}</>,
  ChatMessageImages: ({ images }: { images: ChatImage[] }) => <>{images.map((image) => <img src={image.path} alt={image.name ?? '图片'} key={image.path} />)}</>,
}));

const profile: CredentialProfile = { credentialId: 'glm-key', name: 'GLM 测试', kind: 'glm', plan: null, baseUrl: 'https://example.test', models: ['glm-5'], defaultModel: 'glm-5', maskedKey: '***', configured: true, createdAt: '', updatedAt: '', verification: { status: 'unknown', message: null, checkedAt: null } };
const task: TaskView = { taskId: 'task-a', title: '检查项目', goal: '检查项目', projectPath: '/repo', provider: 'opencode', status: 'active', primarySessionId: 'boss-a', createdAt: null, updatedAt: null, executions: [{ sessionId: 'old-a', provider: 'opencode', credentialId: 'glm-key', title: '原负责人', model: 'glm-5', effort: null, role: 'main', isPrimary: false, createdAt: null, updatedAt: null }], timeline: [], workItems: [], cost: { taskId: 'task-a', tokensUsed: 0, anyUsageUnknown: false }, latestHandoff: null };
const message: TaskHistoryMessage = { id: 'message-a', executionId: 'old-a', sessionId: 'old-a', provider: 'opencode', roleInTask: 'main', role: 'assistant', kind: 'text', authorName: '原负责人', authorAnimalId: 'lion', authorNote: '负责协调', content: '实际评估说明', timestamp: '2026-10-11T03:00:00Z' };
const props = { task, credentials: [profile], fallbackName: '当前负责人', onSelect: vi.fn(), entry: message };
const onNew = vi.fn();

function Message({ runtimeText, ...messageProps }: ComponentProps<typeof OfficeAssistantMessage> & { runtimeText?: string }) {
  const messages: ThreadMessageLike[] = [{ id: messageProps.entry.id, role: messageProps.entry.role === 'user' ? 'user' : 'assistant', content: [{ type: 'text', text: runtimeText ?? messageProps.entry.content ?? '' }] }];
  const runtime = useExternalStoreRuntime({ messages, convertMessage: (value: ThreadMessageLike) => value, onNew });
  return <AssistantRuntimeProvider runtime={runtime}><ThreadPrimitive.Root><ThreadPrimitive.Messages>{() => <OfficeAssistantMessage {...messageProps} />}</ThreadPrimitive.Messages></ThreadPrimitive.Root></AssistantRuntimeProvider>;
}

beforeEach(() => {
  vi.clearAllMocks();
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: vi.fn().mockResolvedValue(undefined) } });
});

test('the new renderer reads native message parts and copies runtime text with historical author branding', async () => {
  const onReply = vi.fn();
  const onSelect = vi.fn();
  const { container } = render(<Message {...props} entry={{ ...message, credentialKind: 'deepseek', model: 'original-model', effort: 'high', fastMode: true }} runtimeText="来自共享运行时的内容" onReply={onReply} onSelect={onSelect} />);
  expect(screen.getByText('来自共享运行时的内容')).toBeTruthy();
  expect(screen.queryByText('实际评估说明')).toBeNull();
  expect(screen.getByText('DeepSeek')).toBeTruthy();
  expect(screen.getByText('original-model · 强度 high · Fast')).toBeTruthy();
  expect(screen.queryByText('GLM')).toBeNull();
  expect(container.querySelector('.office-chat-row, .office-chat-bubble, article')).toBeNull();
  expect(container.querySelector('.aui-office-message[data-role="assistant"][data-role-kind="boss"]')).not.toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '查看员工：负责协调' }));
  expect(onSelect).toHaveBeenCalledExactlyOnceWith('boss');
  fireEvent.click(screen.getByRole('button', { name: '复制消息' }));
  await waitFor(() => expect(navigator.clipboard.writeText).toHaveBeenCalledWith('来自共享运行时的内容'));
  fireEvent.click(screen.getByRole('button', { name: '回复这条消息' }));
  expect(onReply).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: message.id }));
});

test('user messages preserve attachments, queue release and steering without employee branding', () => {
  const onRelease = vi.fn();
  const onSteer = vi.fn();
  const { container } = render(<Message {...props} entry={{ ...message, role: 'user', content: '先检查接口', files: [{ path: '/assets/spec.txt', name: 'spec.txt' }], images: [{ path: '/assets/mockup.png', name: 'mockup.png' }] }} queued queueNotice="等待接口检查结束" onRelease={onRelease} onSteer={onSteer} />);
  expect(screen.getByText('我')).toBeTruthy();
  expect(screen.getByRole('link', { name: 'spec.txt' })).toBeTruthy();
  expect(screen.getByRole('img', { name: 'mockup.png' })).toBeTruthy();
  expect(screen.getByRole('status').textContent).toBe('等待接口检查结束');
  expect(screen.queryByText('GLM')).toBeNull();
  expect(container.querySelector('.aui-office-message[data-role="user"]')).not.toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '立即执行' }));
  fireEvent.click(screen.getByRole('button', { name: '引导' }));
  expect(onRelease).toHaveBeenCalledOnce();
  expect(onSteer).toHaveBeenCalledOnce();
});

test('delegation and inline role mentions retain their identities in the fresh message structure', () => {
  const engineer: TaskRoleTemplate = { roleId: 'engineer', name: '工程师', note: '接口检查', animalId: 'fox', responsibility: '检查接口', kind: 'worker', provider: 'codex', model: null, openCodeServerId: null, createdAt: '', updatedAt: '' };
  const designer: TaskRoleTemplate = { ...engineer, roleId: 'designer', name: '设计师', note: '视觉设计', animalId: 'rabbit' };
  const roles = { ...task, selectedRoles: [engineer, designer] };
  const { container, unmount } = render(<Message {...props} task={roles} entry={{ ...message, content: '按下面的分工执行。\n\n@接口检查：阅读 server 并汇报风险。\n\n@视觉设计：检查手机界面。' }} />);
  expect(screen.getByLabelText('团队分工安排')).toBeTruthy();
  expect(screen.getByText('@接口检查')).toBeTruthy();
  expect(screen.getByText('@视觉设计')).toBeTruthy();
  expect(screen.getByText('阅读 server 并汇报风险。')).toBeTruthy();
  expect(container.querySelectorAll('.aui-office-delegation-member')).toHaveLength(2);
  expect(container.querySelector('.office-delegation-board')).toBeNull();
  unmount();
  render(<Message {...props} task={roles} entry={{ ...message, content: '请 @接口检查 继续。' }} />);
  expect(screen.getByText('@接口检查').closest('.aui-office-mention')).not.toBeNull();
});

test('delivery cards, running progress, stopping and attributed work records remain operable', () => {
  const onStop = vi.fn();
  const activity: TaskHistoryMessage = { ...message, id: 'tool-a', kind: 'tool_use', toolName: '测试工具', content: '', toolInput: { path: 'src/check.ts' } };
  const { container } = render(<Message {...props} entry={{ ...message, deliverySummary: { goal: '支持导出报表', validation: { status: 'passed', summary: '全部门禁通过', gates: [] }, members: [] } }} activity={[activity]} isExecuting liveProgress={{ status: '检查结果', onStop }} liveActivity={<aside>实时工作轨迹</aside>} />);
  expect(screen.getByLabelText('成果交付汇总')).toBeTruthy();
  expect(screen.getByText('全部门禁通过')).toBeTruthy();
  expect(screen.getByLabelText('正在生成')).toBeTruthy();
  expect(screen.getByLabelText('执行中的 Agent').textContent).toContain('负责协调 · 检查结果');
  expect(screen.getByLabelText('展开工作记录').closest('details')?.open).toBe(false);
  expect(container.querySelector('.aui-office-message-body .office-message-activity')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '停止' }));
  expect(onStop).toHaveBeenCalledOnce();
  expect(screen.getByText('实时工作轨迹')).toBeTruthy();
});

test('reply gestures keep scrolling safe and preserve keyboard access on the new message body', () => {
  vi.useFakeTimers();
  vi.stubGlobal('PointerEvent', MouseEvent);
  try {
    const onReply = vi.fn();
    const { container } = render(<Message {...props} onReply={onReply} />);
    const body = container.querySelector('.aui-office-message-body')!;
    fireEvent.pointerDown(body, { button: 0, clientX: 20, clientY: 20 });
    fireEvent.pointerMove(body, { clientX: 20, clientY: 50 });
    act(() => vi.advanceTimersByTime(600));
    expect(onReply).not.toHaveBeenCalled();
    fireEvent.pointerDown(body, { button: 0 });
    fireEvent.scroll(document);
    act(() => vi.advanceTimersByTime(600));
    expect(onReply).not.toHaveBeenCalled();
    fireEvent.pointerDown(body, { button: 0 });
    act(() => vi.advanceTimersByTime(500));
    expect(onReply).toHaveBeenCalledExactlyOnceWith(message);
    fireEvent.pointerUp(body);
    fireEvent.contextMenu(body);
    expect(onReply).toHaveBeenCalledOnce();
    fireEvent.keyDown(body, { key: 'F10', shiftKey: true });
    expect(onReply).toHaveBeenCalledTimes(2);
  } finally { vi.useRealTimers(); vi.unstubAllGlobals(); }
});

test('delivery failures keep their durable draft status visible', () => {
  render(<Message {...props} entry={{ ...message, role: 'user' }} deliveryStatus="failed" />);
  expect(screen.getByRole('status').textContent).toBe('发送失败，草稿已保留');
});
