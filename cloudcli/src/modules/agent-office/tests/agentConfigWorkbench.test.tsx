import { useState } from 'react';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, expect, test, vi } from 'vitest';

import { RoleAgentConfigDialog } from '@/modules/agent-office/modals/RoleAgentConfigDialog';
import type { TaskRoleTemplate } from '@/shared/types';
import { GlobalModelConfigDialog } from '@/modules/agent-office/modals/GlobalModelConfigDialog';
import { RoleAgentChain } from '@/modules/agent-office/modals/RoleAgentChain';
import type { AgentChainDraft } from '@/modules/agent-office/modals/RoleAgentChain';
import { api } from '@/shared/api';

const ok = (data: unknown) => Promise.resolve(new Response(JSON.stringify({ success: true, data }), { headers: { 'Content-Type': 'application/json' } }));
const entry = (provider: AgentChainDraft['provider'], model: string, overrides: Partial<AgentChainDraft> = {}): AgentChainDraft => ({ provider, model, serverId: '', credentialId: null, effort: null, fastMode: false, ...overrides });
const catalog = { models: { DEFAULT: 'model-a', OPTIONS: [{ value: 'model-a', label: '模型 A' }, { value: 'model-b', label: '模型 B' }] } };

function Workbench({ initial, changed, ready = () => {} }: { initial: AgentChainDraft[]; changed: (chain: AgentChainDraft[]) => void; ready?: (value: boolean) => void }) {
  // Exercise real selection and draft transitions instead of replacing the chain with a mock.
  const [chain, setChain] = useState(initial);
  return <RoleAgentChain chain={chain} followModel={null} credentials={[]} disabled={false} onReady={ready} onChange={(next) => { setChain(next); changed(next); }} />;
}

async function chooseModel(name: string) {
  const summary = within(screen.getByRole('region', { name: / 设置$/ })).getByLabelText('模型');
  await waitFor(() => expect(summary.getAttribute('aria-disabled')).toBe('false'));
  fireEvent.click(summary);
  fireEvent.click(within(summary.closest('details')!).getByRole('button', { name }));
}

beforeEach(() => {
  vi.restoreAllMocks();
  vi.spyOn(api.tasks, 'list').mockImplementation(() => ok([]));
  vi.spyOn(api.providers, 'credentialProfiles').mockImplementation(() => ok([]));
  vi.spyOn(api.providers, 'models').mockImplementation(() => ok(catalog));
  vi.spyOn(api.providers, 'openCodeServers').mockImplementation(() => ok([
    { id: 'configured-cli', label: '后台 CLI', source: 'configured', isDefault: false },
    { id: 'service:old', label: '旧桌面', source: 'desktop', isDefault: false },
    { id: 'service:current', label: '当前桌面', source: 'desktop', isDefault: true },
  ]));
});

test('the directory edits one Agent at a time and retains a backup model when promoted', async () => {
  const changed = vi.fn();
  render(<Workbench initial={[entry('codex', 'model-a', { effort: 'high', fastMode: true }), entry('claude', 'model-a')]} changed={changed} />);
  await waitFor(() => expect(within(screen.getByRole('region', { name: 'Codex 设置' })).getByLabelText('模型').getAttribute('aria-disabled')).toBe('false'));
  fireEvent.click(screen.getByRole('button', { name: '配置 Claude' }));
  expect(screen.getAllByRole('region', { name: / 设置$/ })).toHaveLength(1);
  await chooseModel('模型 B');
  expect(changed.mock.lastCall?.[0]).toEqual([entry('codex', 'model-a', { effort: 'high', fastMode: true }), entry('claude', 'model-b')]);
  fireEvent.click(screen.getByRole('button', { name: '设为主用' }));
  expect(changed.mock.lastCall?.[0]).toEqual([entry('claude', 'model-b'), entry('codex', 'model-a', { effort: 'high', fastMode: true })]);
  expect(screen.getByLabelText('执行策略').textContent).toContain('主用 AgentClaude');
});

test('backup ordering and removal preserve every other Agent setting', async () => {
  const changed = vi.fn();
  const codex = entry('codex', 'model-a', { fastMode: true });
  const claude = entry('claude', 'model-b');
  const gemini = entry('gemini', 'model-a');
  render(<Workbench initial={[codex, claude, gemini]} changed={changed} />);
  fireEvent.click(screen.getByRole('button', { name: '配置 Gemini' }));
  fireEvent.click(screen.getByRole('button', { name: '备用提前' }));
  expect(changed.mock.lastCall?.[0]).toEqual([codex, gemini, claude]);
  fireEvent.click(screen.getByRole('button', { name: '移除 Gemini' }));
  expect(changed.mock.lastCall?.[0]).toEqual([codex, claude]);
  expect(screen.getByRole('button', { name: '加入备用' })).toBeTruthy();
});

test('switching Agents preserves their forms and in-flight catalogs without resetting primary readiness', async () => {
  const ready = vi.fn();
  let resolveClaude!: (response: Response) => void;
  const pendingClaude = new Promise<Response>((resolve) => { resolveClaude = resolve; });
  vi.mocked(api.providers.models).mockImplementation((provider) => provider === 'claude' ? pendingClaude : ok(catalog));
  render(<Workbench initial={[entry('codex', 'model-a'), entry('claude', 'model-b')]} changed={vi.fn()} ready={ready} />);
  await waitFor(() => expect(ready.mock.lastCall?.[0]).toBe(true));
  const codexModel = within(screen.getByRole('region', { name: 'Codex 设置' })).getByLabelText('模型');
  ready.mockClear();
  fireEvent.click(screen.getByRole('button', { name: '配置 Claude' }));
  expect(screen.getByRole('status').textContent).toContain('正在读取可用模型');
  fireEvent.click(screen.getByRole('button', { name: '配置 Codex' }));
  expect(within(screen.getByRole('region', { name: 'Codex 设置' })).getByLabelText('模型')).toBe(codexModel);
  expect(codexModel.getAttribute('aria-disabled')).toBe('false');
  expect(ready).not.toHaveBeenCalled();
  await act(async () => { resolveClaude(await ok(catalog)); });
  fireEvent.click(screen.getByRole('button', { name: '配置 Claude' }));
  await chooseModel('模型 A');
  fireEvent.click(screen.getByRole('button', { name: '配置 Codex' }));
  fireEvent.click(screen.getByRole('button', { name: '配置 Claude' }));
  expect(within(screen.getByRole('region', { name: 'Claude 设置' })).getByLabelText('模型').textContent).toContain('模型 A');
  expect(api.providers.models).toHaveBeenCalledTimes(2);
  expect(api.providers.models).toHaveBeenNthCalledWith(1, 'codex', undefined);
  expect(api.providers.models).toHaveBeenNthCalledWith(2, 'claude', undefined);
  expect(ready).not.toHaveBeenCalled();
});

test('the vertical directory follows execution priority before unused Agents', () => {
  render(<Workbench initial={[entry('gemini', 'model-a'), entry('codex', 'model-b'), entry('claude', 'model-a')]} changed={vi.fn()} />);
  const directory = screen.getByRole('navigation', { name: 'Agent 目录' });
  const names = () => within(directory).getAllByRole('button').map((button) => button.getAttribute('aria-label'));
  expect(names().slice(0, 4)).toEqual(['配置 Gemini', '配置 Codex', '配置 Claude', '配置 OpenCode']);
  expect(within(screen.getByRole('button', { name: '配置 Gemini' })).getByLabelText('优先级 1').textContent).toBe('01');
  fireEvent.click(screen.getByRole('button', { name: '配置 Claude' }));
  fireEvent.click(screen.getByRole('button', { name: '设为主用' }));
  expect(names().slice(0, 3)).toEqual(['配置 Claude', '配置 Gemini', '配置 Codex']);
  expect(within(screen.getByRole('button', { name: '配置 Claude' })).getByLabelText('优先级 1').textContent).toBe('01');
});

test('OpenCode offers one desktop connection and uses the current desktop ID when added', async () => {
  const changed = vi.fn();
  render(<Workbench initial={[entry('codex', 'model-a')]} changed={changed} />);
  await chooseModel('模型 A');
  const directory = screen.getByRole('navigation', { name: 'Agent 目录' });
  expect(within(directory).getAllByRole('button', { name: /^配置 OpenCode/ })).toHaveLength(1);
  expect(directory.textContent).not.toMatch(/后台 CLI|旧桌面|默认实例/);
  fireEvent.click(screen.getByRole('button', { name: '配置 OpenCode' }));
  fireEvent.click(screen.getByRole('button', { name: '加入备用' }));
  expect(changed.mock.lastCall?.[0]).toEqual([entry('codex', 'model-a'), entry('opencode', '', { serverId: 'service:current' })]);
  await waitFor(() => expect(api.providers.models).toHaveBeenCalledWith('opencode', 'service:current'));
});

test('a configured CLI is never substituted for a missing OpenCode desktop', async () => {
  vi.mocked(api.providers.openCodeServers).mockImplementation(() => ok([{ id: 'configured-cli', label: '后台 CLI', source: 'configured', isDefault: true }]));
  const changed = vi.fn();
  render(<Workbench initial={[entry('codex', 'model-a')]} changed={changed} />);
  await chooseModel('模型 A');
  changed.mockClear();
  fireEvent.click(screen.getByRole('button', { name: '配置 OpenCode' }));
  expect(screen.getByText('请先在电脑上打开 OpenCode 桌面应用，再刷新连接。')).toBeTruthy();
  expect(screen.queryByRole('button', { name: '加入备用' })).toBeNull();
  expect(changed).not.toHaveBeenCalled();
});

test('saved OpenCode connections remain visible and editable without being reoffered as new instances', async () => {
  const changed = vi.fn();
  const legacy = entry('opencode', 'model-a', { serverId: 'configured-cli', effort: 'high' });
  render(<Workbench initial={[entry('codex', 'model-a'), legacy]} changed={changed} />);
  await chooseModel('模型 A');
  const saved = screen.getByRole('button', { name: '配置 OpenCode · 后台 CLI（已保存）' });
  fireEvent.click(saved);
  await chooseModel('模型 B');
  expect(changed.mock.lastCall?.[0]).toEqual([entry('codex', 'model-a'), { ...legacy, model: 'model-b', effort: null }]);
  expect(screen.getByText('已保存的连接与模型将继续保留')).toBeTruthy();
});

test('default and explicit desktop entries are both retained when already saved', async () => {
  const changed = vi.fn();
  render(<Workbench initial={[entry('opencode', 'model-a'), entry('opencode', 'model-b', { serverId: 'service:current' })]} changed={changed} />);
  await chooseModel('模型 B');
  expect(screen.getByRole('button', { name: '配置 OpenCode · 跟随默认（已保存）' })).toBeTruthy();
  expect(screen.getByRole('button', { name: '配置 OpenCode' })).toBeTruthy();
  expect(changed.mock.lastCall?.[0]).toHaveLength(2);
});

test('global save preserves all Agent fields and sends the selected primary in compatibility fields', async () => {
  const saved = vi.fn();
  const closed = vi.fn();
  vi.spyOn(api.tasks, 'defaultAgent').mockImplementation(() => ok({ workCoreCount: 2, maxConcurrency: 5, agents: [
    { provider: 'codex', model: 'model-a', effort: 'high', fastMode: true },
    { provider: 'claude', model: 'model-b', credentialId: null, openCodeServerId: null },
  ] }));
  const update = vi.spyOn(api.tasks, 'updateDefaultAgent').mockImplementation(() => ok({}));
  render(<GlobalModelConfigDialog open onClose={closed} onSaved={saved} />);
  await screen.findByRole('button', { name: '配置 Claude' });
  expect((screen.getByLabelText('工作核心数量') as HTMLInputElement).value).toBe('2');
  expect((screen.getByLabelText('最大并发数量') as HTMLInputElement).value).toBe('5');
  fireEvent.click(screen.getByRole('button', { name: '配置 Claude' }));
  fireEvent.click(screen.getByRole('button', { name: '设为主用' }));
  const save = screen.getByRole('button', { name: '保存全局配置' });
  await waitFor(() => expect((save as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(save);
  await waitFor(() => expect(saved).toHaveBeenCalledOnce());
  expect(closed).toHaveBeenCalledOnce();
  expect(update).toHaveBeenCalledWith({
    workCoreCount: 2,
    maxConcurrency: 5,
    agents: [
      { provider: 'claude', model: 'model-b', openCodeServerId: null, credentialId: null, effort: null, fastMode: false },
      { provider: 'codex', model: 'model-a', openCodeServerId: null, credentialId: null, effort: 'high', fastMode: true },
    ],
    provider: 'claude', model: 'model-b', credentialId: null, openCodeServerId: null, effort: null, fastMode: false,
  });
});

test('global save stays locked when a loading or invalid Agent is promoted until its model is valid', async () => {
  let resolveClaude!: (response: Response) => void;
  const pendingClaude = new Promise<Response>((resolve) => { resolveClaude = resolve; });
  vi.mocked(api.providers.models).mockImplementation((provider) => provider === 'claude' ? pendingClaude : ok(catalog));
  vi.spyOn(api.tasks, 'defaultAgent').mockImplementation(() => ok({ agents: [
    { provider: 'codex', model: 'model-a' },
    { provider: 'claude', model: 'missing-model' },
  ] }));
  const update = vi.spyOn(api.tasks, 'updateDefaultAgent').mockImplementation(() => ok({}));
  render(<GlobalModelConfigDialog open onClose={vi.fn()} />);
  const save = await screen.findByRole('button', { name: '保存全局配置' });
  await waitFor(() => expect((save as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(screen.getByRole('button', { name: '配置 Claude' }));
  expect((save as HTMLButtonElement).disabled).toBe(false);
  fireEvent.click(screen.getByRole('button', { name: '设为主用' }));
  expect((save as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(save);
  expect(update).not.toHaveBeenCalled();
  await act(async () => { resolveClaude(await ok(catalog)); });
  expect((save as HTMLButtonElement).disabled).toBe(true);
  expect(screen.getByRole('alert').textContent).toContain('当前模型不可用');
  fireEvent.click(screen.getByRole('button', { name: '配置 Codex' }));
  expect((save as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(screen.getByRole('button', { name: '配置 Claude' }));
  await chooseModel('模型 B');
  await waitFor(() => expect((save as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(save);
  await waitFor(() => expect(update).toHaveBeenCalledOnce());
  expect(api.providers.models).toHaveBeenCalledTimes(2);
});

const concurrencyRole: TaskRoleTemplate = { roleId: 'worker', name: '工程师', responsibility: '', kind: 'worker', provider: null, model: null, openCodeServerId: null, workCoreCount: 2, maxConcurrency: 4, createdAt: '', updatedAt: '' };

test('role concurrency validates empty, fractional, out-of-range and reversed values and saves valid limits', async () => {
  const update = vi.spyOn(api.tasks, 'updateRole').mockImplementation(() => ok({}));
  const closed = vi.fn();
  render(<RoleAgentConfigDialog open role={concurrencyRole} onClose={closed} />);
  const core = screen.getByLabelText('工作核心数量') as HTMLInputElement;
  const maximum = screen.getByLabelText('最大并发数量');
  expect(core.value).toBe('2');
  const save = screen.getByRole('button', { name: '保存角色配置' }) as HTMLButtonElement;
  for (const value of ['', '0', '1.5', '65', '5']) {
    fireEvent.change(core, { target: { value } });
    expect(save.disabled).toBe(true);
    expect(screen.getByRole('alert').textContent).toContain('请输入 1–64');
    fireEvent.click(save);
    expect(update).not.toHaveBeenCalled();
  }
  fireEvent.change(core, { target: { value: '3' } });
  fireEvent.change(maximum, { target: { value: '6' } });
  fireEvent.click(save);
  await waitFor(() => expect(closed).toHaveBeenCalledOnce());
  expect(update).toHaveBeenCalledWith('worker', expect.objectContaining({ workCoreCount: 3, maxConcurrency: 6, agents: [] }));
});

test('reopening a role reflects persisted limits and following global inherits global limits', () => {
  const props = {
    onClose: vi.fn(),
    role: concurrencyRole,
    defaultAgent: { provider: null, credentialId: null, model: null, openCodeServerId: null, effort: null, fastMode: false, workCoreCount: 5, maxConcurrency: 9 },
  };
  const view = render(<RoleAgentConfigDialog {...props} open />);
  fireEvent.change(screen.getByLabelText('工作核心数量'), { target: { value: '3' } });
  view.rerender(<RoleAgentConfigDialog {...props} open={false} />);
  view.rerender(<RoleAgentConfigDialog {...props} role={{ ...concurrencyRole, workCoreCount: 3, maxConcurrency: 6 }} open />);
  expect((screen.getByLabelText('工作核心数量') as HTMLInputElement).value).toBe('3');
  expect((screen.getByLabelText('最大并发数量') as HTMLInputElement).value).toBe('6');
  view.rerender(<RoleAgentConfigDialog {...props} role={{ ...concurrencyRole, builtin: true, agentOverride: false }} open />);
  expect((screen.getByLabelText(/跟随全局 Agent 配置/) as HTMLInputElement).checked).toBe(true);
  expect((screen.getByLabelText('工作核心数量') as HTMLInputElement).value).toBe('5');
  expect((screen.getByLabelText('最大并发数量') as HTMLInputElement).value).toBe('9');
  expect(screen.getByLabelText('工作核心数量').closest('fieldset')?.disabled).toBe(true);
  expect(screen.getByText(/并发继承全局默认配置/)).toBeTruthy();
  expect(screen.getByText(/继承全局上限 9/)).toBeTruthy();
});

test('following global saves inheritance without overwriting the global limits', async () => {
  const update = vi.spyOn(api.tasks, 'updateRole').mockImplementation(() => ok({}));
  const closed = vi.fn();
  render(<RoleAgentConfigDialog
    open
    role={{ ...concurrencyRole, builtin: true, agentOverride: false, workCoreCount: 5, maxConcurrency: 9 }}
    defaultAgent={{ provider: null, credentialId: null, model: null, openCodeServerId: null, effort: null, fastMode: false, workCoreCount: 5, maxConcurrency: 9 }}
    onClose={closed}
  />);
  fireEvent.click(screen.getByRole('button', { name: '保存角色配置' }));
  await waitFor(() => expect(closed).toHaveBeenCalledOnce());
  expect(update).toHaveBeenCalledWith('worker', { useDefaultAgent: true });
});

test('global concurrency saves and reloads when the backend supplies the capability', async () => {
  let stored: Partial<TaskRoleTemplate> = { provider: null, workCoreCount: 2, maxConcurrency: 4 };
  vi.spyOn(api.tasks, 'defaultAgent').mockImplementation(() => ok(stored));
  const update = vi.spyOn(api.tasks, 'updateDefaultAgent').mockImplementation((payload) => {
    stored = { ...stored, ...payload };
    return ok(stored);
  });
  const view = render(<GlobalModelConfigDialog open onClose={vi.fn()} />);
  const core = await screen.findByLabelText('工作核心数量');
  fireEvent.change(core, { target: { value: '3' } });
  fireEvent.change(screen.getByLabelText('最大并发数量'), { target: { value: '8' } });
  fireEvent.click(screen.getByRole('button', { name: '保存全局配置' }));
  await waitFor(() => expect(update).toHaveBeenCalledWith(expect.objectContaining({ workCoreCount: 3, maxConcurrency: 8 })));
  view.rerender(<GlobalModelConfigDialog open={false} onClose={vi.fn()} />);
  view.rerender(<GlobalModelConfigDialog open onClose={vi.fn()} />);
  expect((await screen.findByLabelText('工作核心数量') as HTMLInputElement).value).toBe('3');
});

test('invalid global limits cannot silently claim a successful save', async () => {
  vi.spyOn(api.tasks, 'defaultAgent').mockImplementation(() => ok({ provider: null, workCoreCount: 2, maxConcurrency: 4 }));
  const update = vi.spyOn(api.tasks, 'updateDefaultAgent').mockImplementation(() => ok({}));
  const closed = vi.fn();
  render(<GlobalModelConfigDialog open onClose={closed} />);
  const core = await screen.findByLabelText('工作核心数量');
  fireEvent.change(core, { target: { value: '5' } });
  expect(screen.getByRole('alert').textContent).toContain('请输入 1–64');
  fireEvent.click(screen.getByRole('button', { name: '保存全局配置' }));
  expect(update).not.toHaveBeenCalled();
  expect(closed).not.toHaveBeenCalled();
  fireEvent.change(core, { target: { value: '3' } });
  fireEvent.change(screen.getByLabelText('最大并发数量'), { target: { value: '8' } });
  fireEvent.click(screen.getByRole('button', { name: '保存全局配置' }));
  await waitFor(() => expect(update).toHaveBeenCalledWith(expect.objectContaining({ workCoreCount: 3, maxConcurrency: 8 })));
});

test('mobile keyboard viewport changes keep the concurrency draft editable and saveable', async () => {
  vi.spyOn(api.tasks, 'updateRole').mockImplementation(() => ok({}));
  const closed = vi.fn();
  render(<RoleAgentConfigDialog open role={concurrencyRole} onClose={closed} />);
  const core = screen.getByLabelText('工作核心数量') as HTMLInputElement;
  fireEvent.focus(core);
  fireEvent.change(core, { target: { value: '3' } });
  document.documentElement.style.setProperty('--office-visual-height', '310px');
  document.documentElement.style.setProperty('--office-visual-top', '22px');
  try {
    window.dispatchEvent(new Event('resize'));
    expect(core.value).toBe('3');
    expect(screen.getByRole('button', { name: '保存角色配置' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '保存角色配置' }));
    await waitFor(() => expect(closed).toHaveBeenCalledOnce());
  } finally {
    document.documentElement.style.removeProperty('--office-visual-height');
    document.documentElement.style.removeProperty('--office-visual-top');
  }
});

test('role usage counts live work across tasks and excludes other roles and completed work', async () => {
  vi.mocked(api.tasks.list).mockImplementation(() => ok([
    { workItems: [{ roleId: 'worker', isRunning: true }, { roleId: 'other', isRunning: true }] },
    { workItems: [{ roleId: 'worker', isRunning: true }, { roleId: 'worker', isRunning: false }] },
  ]));
  render(<RoleAgentConfigDialog open role={concurrencyRole} onClose={vi.fn()} />);
  await screen.findByText('角色当前运行数：2 / 角色上限 4');
});

test('a rejected role save retains the draft and displays the server error', async () => {
  vi.spyOn(api.tasks, 'updateRole').mockResolvedValue(new Response(JSON.stringify({ success: false, error: '并发配置保存失败' }), { status: 400 }));
  const closed = vi.fn();
  render(<RoleAgentConfigDialog open role={concurrencyRole} onClose={closed} />);
  fireEvent.change(screen.getByLabelText('工作核心数量'), { target: { value: '3' } });
  fireEvent.click(screen.getByRole('button', { name: '保存角色配置' }));
  expect((await screen.findByRole('alert')).textContent).toContain('并发配置保存失败');
  expect((screen.getByLabelText('工作核心数量') as HTMLInputElement).value).toBe('3');
  expect(closed).not.toHaveBeenCalled();
});
