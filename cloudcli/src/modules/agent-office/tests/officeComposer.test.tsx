import { useState } from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, expect, test, vi } from 'vitest';

import { OfficeComposer } from '@/modules/agent-office/OfficeComposer';
import { api } from '@/shared/api';

const voice = vi.hoisted(() => ({ onTranscript: (_text: string) => {}, toggle: vi.fn(), cancel: vi.fn() }));
vi.mock('@/modules/chat', () => ({ useVoiceInput: (onTranscript: (text: string) => void) => { voice.onTranscript = onTranscript; return { state: 'idle', partialTranscript: '', toggle: voice.toggle, cancel: voice.cancel }; } }));
vi.mock('@/shared/nativeVoice', () => ({ hasNativeVoice: () => true }));

function Draft({ send, sendDisabled = false }: { send: Parameters<typeof OfficeComposer>[0]['onSend']; sendDisabled?: boolean }) {
  const [value, setValue] = useState('检查附件');
  return <OfficeComposer value={value} onChange={setValue} sendDisabled={sendDisabled} onSend={async (content, attachments) => { const accepted = await send(content, attachments); if (accepted) setValue(''); return accepted; }} />;
}

beforeEach(() => {
  vi.restoreAllMocks();
  voice.toggle.mockReset();
  Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: vi.fn(() => 'blob:preview') });
  Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: vi.fn() });
});

test('uploaded attachments and text survive failed sends and retry without duplicate uploads', async () => {
  const stored = { path: '/assets/one.txt', name: 'notes.txt', mimeType: 'text/plain', size: 4 };
  const upload = vi.spyOn(api.assets, 'uploadFiles').mockResolvedValue(new Response(JSON.stringify({ attachments: [stored] })));
  const send = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
  render(<Draft send={send} />);
  fireEvent.change(screen.getByLabelText('选择附件'), { target: { files: [new File(['note'], 'notes.txt', { type: 'text/plain' })] } });
  await screen.findByText('已上传');
  fireEvent.click(screen.getByRole('button', { name: '发送' }));
  await waitFor(() => expect(send).toHaveBeenCalledWith('检查附件', [stored]));
  expect((screen.getByLabelText('消息内容') as HTMLTextAreaElement).value).toBe('检查附件');
  expect(screen.getByText('notes.txt')).toBeTruthy();
  await waitFor(() => expect((screen.getByRole('button', { name: '发送' }) as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(screen.getByRole('button', { name: '发送' }));
  await waitFor(() => expect(screen.queryByText('notes.txt')).toBeNull());
  expect(upload).toHaveBeenCalledTimes(1);
  expect((screen.getByLabelText('消息内容') as HTMLTextAreaElement).value).toBe('');
});

test('failed upload can be retried and an attachment alone can be sent', async () => {
  const stored = { path: '/assets/screenshot.png', name: 'screenshot.png', mimeType: 'image/png' };
  vi.spyOn(api.assets, 'uploadFiles').mockResolvedValueOnce(new Response(JSON.stringify({ error: '上传中断' }), { status: 500 })).mockResolvedValueOnce(new Response(JSON.stringify({ attachments: [stored] })));
  const send = vi.fn().mockResolvedValue(true);
  render(<Draft send={send} />);
  fireEvent.change(screen.getByLabelText('消息内容'), { target: { value: '' } });
  fireEvent.change(screen.getByLabelText('选择图片'), { target: { files: [new File(['png'], 'screenshot.png', { type: 'image/png' })] } });
  await screen.findByText('上传中断');
  expect((screen.getByRole('button', { name: '发送' }) as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(screen.getByRole('button', { name: '重试上传 screenshot.png' }));
  await screen.findByText('已上传');
  fireEvent.click(screen.getByRole('button', { name: '发送' }));
  await waitFor(() => expect(send).toHaveBeenCalledWith('', [stored]));
  expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:preview');
});

test('send waits for pending upload and removed pending attachments never return', async () => {
  let finish: (response: Response) => void = () => {};
  vi.spyOn(api.assets, 'uploadFiles').mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
  const send = vi.fn().mockResolvedValue(true);
  render(<Draft send={send} />);
  fireEvent.change(screen.getByLabelText('选择附件'), { target: { files: [new File(['x'], 'pending.txt')] } });
  expect((screen.getByRole('button', { name: '发送' }) as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(screen.getByRole('button', { name: '移除 pending.txt' }));
  finish(new Response(JSON.stringify({ attachments: [{ path: '/assets/pending.txt' }] })));
  await waitFor(() => expect(screen.queryByText('pending.txt')).toBeNull());
  fireEvent.click(screen.getByRole('button', { name: '发送' }));
  await waitFor(() => expect(send).toHaveBeenCalledWith('检查附件', []));
});

test('file count and size limits reject the selection before uploading', () => {
  const upload = vi.spyOn(api.assets, 'uploadFiles');
  render(<Draft send={vi.fn()} />);
  fireEvent.change(screen.getByLabelText('选择附件'), { target: { files: Array.from({ length: 11 }, (_, index) => new File(['x'], `${index}.txt`)) } });
  expect(screen.getByRole('alert').textContent).toContain('最多 10 个');
  const tooLarge = new File(['x'], 'large.zip');
  Object.defineProperty(tooLarge, 'size', { value: 10 * 1024 * 1024 + 1 });
  fireEvent.change(screen.getByLabelText('选择附件'), { target: { files: [tooLarge] } });
  expect(screen.getByRole('alert').textContent).toContain('不能超过 10 MB');
  expect(upload).not.toHaveBeenCalled();
});

test('dictation appends to the draft without sending and remains usable before Agent configuration', () => {
  const send = vi.fn();
  render(<Draft send={send} sendDisabled />);
  fireEvent.click(screen.getByRole('button', { name: '语音输入' }));
  expect(voice.toggle).toHaveBeenCalledOnce();
  voice.onTranscript('补充语音要求');
  expect(send).not.toHaveBeenCalled();
  // React state updates from the bridge settle asynchronously.
  return waitFor(() => expect((screen.getByLabelText('消息内容') as HTMLTextAreaElement).value).toBe('检查附件\n补充语音要求'));
});

test('rejected send retains the draft and exposes a web error', async () => {
  render(<Draft send={async () => { throw new Error('Agent 正在运行'); }} />);
  fireEvent.click(screen.getByRole('button', { name: '发送' }));
  await screen.findByRole('alert');
  expect(screen.getByRole('alert').textContent).toBe('Agent 正在运行');
  expect((screen.getByLabelText('消息内容') as HTMLTextAreaElement).value).toBe('检查附件');
});

test('a hidden retained composer cancels dictation and ignores late transcripts while keeping uploads', async () => {
  vi.spyOn(api.assets, 'uploadFiles').mockResolvedValue(new Response(JSON.stringify({ attachments: [{ path: '/assets/draft.txt' }] })));
  const onChange = vi.fn();
  const props = { value: '保留草稿', onChange, onSend: vi.fn() };
  const view = render(<OfficeComposer {...props} />);
  fireEvent.change(screen.getByLabelText('选择附件'), { target: { files: [new File(['x'], 'draft.txt')] } });
  await screen.findByText('已上传');
  view.rerender(<OfficeComposer {...props} active={false} />);
  expect(voice.cancel).toHaveBeenCalled();
  voice.onTranscript('迟到的转写');
  expect(onChange).not.toHaveBeenCalled();
  expect(screen.getByText('draft.txt')).toBeTruthy();
  view.rerender(<OfficeComposer {...props} />);
  expect(screen.getByText('draft.txt')).toBeTruthy();
});

test('a running role keeps sending and stopping available while retaining its draft', async () => {
  const stop = vi.fn();
  const send = vi.fn().mockResolvedValue(false);
  function RunningDraft() {
    const [value, setValue] = useState('待发送草稿');
    return <OfficeComposer value={value} onChange={setValue} onSend={send} runningLabel="设计师" onStop={stop} submitLabel="发送引导" />;
  }
  render(<RunningDraft />);
  // A non-empty draft keeps the send control and hides the stop control.
  expect(screen.getByRole('button', { name: '发送引导' })).toBeTruthy();
  expect(screen.queryByRole('button', { name: '停止当前角色' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '发送引导' }));
  await waitFor(() => expect(send).toHaveBeenCalledWith('待发送草稿', []));
  expect((screen.getByLabelText('消息内容') as HTMLTextAreaElement).value).toBe('待发送草稿');
  // Clearing the draft reveals the stop control for the running role.
  fireEvent.change(screen.getByLabelText('消息内容'), { target: { value: '' } });
  expect(screen.getByRole('button', { name: '停止当前角色' })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '停止当前角色' }));
  expect(stop).toHaveBeenCalledOnce();
});

test('the send action stays visible while optional tools stay in the add menu', () => {
  render(<OfficeComposer value="执行任务" onChange={() => {}} onSend={vi.fn()} toolbarOptions={<span>自动分工</span>} />);
  const send = screen.getByRole('button', { name: '发送' });
  expect(send.textContent).toBe('');
  expect(send.querySelector('svg')).not.toBeNull();
  expect(screen.getByLabelText('添加内容与选项').closest('details')?.open).toBe(false);
  fireEvent.click(screen.getByLabelText('添加内容与选项'));
  expect(screen.getByRole('button', { name: '添加附件' })).toBeTruthy();
  expect(screen.getByText('自动分工').closest('.office-composer-add-options')).not.toBeNull();
  fireEvent.keyDown(document, { key: 'Escape' });
  expect(screen.getByLabelText('添加内容与选项').closest('details')?.open).toBe(false);
  fireEvent.click(screen.getByLabelText('添加内容与选项'));
  fireEvent.pointerDown(document.body);
  expect(screen.getByLabelText('添加内容与选项').closest('details')?.open).toBe(false);
  fireEvent.click(screen.getByLabelText('添加内容与选项'));
  const bridge = (window as Window & { AgentRemoteBackBridge?: { handleBack: () => boolean } }).AgentRemoteBackBridge;
  expect(bridge?.handleBack()).toBe(true);
  expect(screen.getByLabelText('添加内容与选项').closest('details')?.open).toBe(false);
});
