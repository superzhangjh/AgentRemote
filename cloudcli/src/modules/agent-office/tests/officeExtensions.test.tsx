import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, expect, test, vi } from 'vitest';

import { AgentFields } from '@/modules/agent-office/modals/AgentFields';
import { OfficeForms } from '@/modules/agent-office/modals/OfficeForms';
import { TaskEditDialog } from '@/modules/agent-office/modals/TaskEditDialog';
import { TaskSkillDialog } from '@/modules/agent-office/modals/TaskSkillDialog';
import { api } from '@/shared/api';
import type { CredentialProfile, Project, TaskRoleTemplate, TaskView } from '@/shared/types';

const ok = (data: unknown) => Promise.resolve(new Response(JSON.stringify({ success: true, data }), { headers: { 'Content-Type': 'application/json' } }));
const emptyAgent = { provider: null, model: null, credentialId: null, effort: null, fastMode: false, openCodeServerId: null };
const role: TaskRoleTemplate = { ...emptyAgent, roleId: 'builtin-worker', builtin: true, agentOverride: false, name: '工程师', presetId: 'engineer', kind: 'worker', animalId: 'fox', note: '擅长手机端', responsibility: '实现功能与验证', createdAt: '', updatedAt: '' };
const profile: CredentialProfile = { credentialId: 'key-one', name: '独立 DeepSeek', kind: 'deepseek', plan: null, baseUrl: 'https://api.deepseek.com/v1', models: ['deepseek-chat'], defaultModel: 'deepseek-chat', maskedKey: '****1234', configured: true, createdAt: '', updatedAt: '', verification: { status: 'unknown', message: null, checkedAt: null } };
const projects = [{ projectId: 'project-a', displayName: '应用', fullPath: '/repo/a' }] as Project[];
const task: TaskView = { taskId: 'task-a', title: '登录功能', goal: '实现登录流程', projectId: 'project-a', projectName: '应用', projectPath: '/repo/a', provider: 'codex', status: 'active', bossStatus: 'idle', primarySessionId: null, createdAt: null, updatedAt: null, executions: [], timeline: [], workItems: [], cost: { taskId: 'task-a', tokensUsed: 0, anyUsageUnknown: false }, latestHandoff: null };
const catalog = { models: { DEFAULT: 'real-model', OPTIONS: [{ value: 'real-model', label: '真实模型' }] } };

async function choose(label: string, option: string) {
  const summary = await screen.findByLabelText(label);
  fireEvent.click(summary);
  fireEvent.click(within(summary.closest('details')!).getByRole('button', { name: new RegExp(`^${option}`) }));
}

beforeEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
  vi.spyOn(api.tasks, 'roles').mockImplementation(() => ok([role]));
  vi.spyOn(api.tasks, 'defaultAgent').mockImplementation(() => ok(emptyAgent));
  vi.spyOn(api.providers, 'credentialProfiles').mockImplementation(() => ok([profile]));
  vi.spyOn(api.providers, 'models').mockImplementation(() => ok(catalog));
  vi.spyOn(api.providers, 'openCodeServers').mockImplementation(() => ok([{ id: 'existing-server', name: '现有实例' }]));
  vi.spyOn(api.providers, 'accountQuota').mockImplementation(() => ok({ codex: { available: false, limits: [] } }));
});

test('a task with no default requires a manually selected planner and does not change global settings', async () => {
  const create = vi.spyOn(api.tasks, 'createAuto').mockImplementation(() => ok(task));
  const updateDefault = vi.spyOn(api.tasks, 'updateDefaultAgent');
  render(<OfficeForms mode="create" projects={projects} task={null} onClose={() => {}} onDone={() => {}} />);
  fireEvent.change(screen.getByLabelText('具体目标'), { target: { value: '实现登录' } });
  await screen.findByText('尚未选择 Agent。角色可先保存昵称和形象，使用前请手动配置执行 Agent。');
  expect((screen.getByRole('button', { name: '自动分配并开始' }) as HTMLButtonElement).disabled).toBe(true);
  expect(api.providers.models).not.toHaveBeenCalled();
  await choose('执行 Agent', 'Codex');
  await waitFor(() => expect((screen.getByRole('button', { name: '自动分配并开始' }) as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(screen.getByRole('button', { name: '自动分配并开始' }));
  await waitFor(() => expect(create).toHaveBeenCalledWith({ projectId: 'project-a', goal: '实现登录', provider: 'codex', model: 'real-model', credentialId: null, effort: null, fastMode: false }));
  expect(updateDefault).not.toHaveBeenCalled();
});

test('native OpenCode does not treat a bare API model name as a catalog match', async () => {
  const ready = vi.fn();
  const change = vi.fn();
  vi.mocked(api.providers.models).mockImplementation(() => ok({ models: { DEFAULT: 'opencode-go/glm-5', OPTIONS: [{ value: 'opencode-go/glm-5', label: 'GLM 5' }] } }));
  render(<AgentFields provider="opencode" model="glm-5" serverId="existing-server" allowModelFollow onChange={change} onReady={ready} disabled={false} />);
  await screen.findByText('当前模型不可用，请选择其他模型或修改默认配置。');
  expect(change).not.toHaveBeenCalled();
  expect(ready).not.toHaveBeenCalledWith(true);
});

test('API profile loading failures have retry and keep existing Agent models usable', async () => {
  vi.mocked(api.providers.credentialProfiles).mockImplementationOnce(() => Promise.reject(new Error('网络中断'))).mockImplementation(() => ok([profile]));
  const ready = vi.fn();
  render(<AgentFields provider="codex" model="real-model" serverId="" onChange={() => {}} onReady={ready} disabled={false} />);
  await screen.findByText(/API 配置读取失败：网络中断/);
  await waitFor(() => expect(ready).toHaveBeenCalledWith(true));
  fireEvent.click(screen.getByRole('button', { name: '重试 API 配置' }));
  await screen.findByText('API Key · 独立 DeepSeek');
  expect(screen.queryByText(/API 配置读取失败/)).toBeNull();
  expect(screen.getByLabelText('执行 Agent').textContent).toContain('Codex');
});

test('task edits retain the draft and task deletion requires the web confirmation', async () => {
  const update = vi.spyOn(api.tasks, 'update').mockImplementation(() => ok(task));
  const remove = vi.spyOn(api.tasks, 'delete').mockImplementation(() => ok({}));
  const native = vi.spyOn(window, 'confirm').mockImplementation(() => { throw new Error('native confirmation forbidden'); });
  const saved = vi.fn(); const deleted = vi.fn();
  const view = render(<TaskEditDialog task={task} onClose={() => {}} onSaved={saved} onDeleted={deleted} />);
  fireEvent.change(screen.getByLabelText('任务名称'), { target: { value: '登录改造' } });
  fireEvent.click(screen.getByRole('button', { name: '保存任务' }));
  await waitFor(() => expect(update).toHaveBeenCalledWith('task-a', { title: '登录改造', goal: '实现登录流程' }));
  expect(saved).toHaveBeenCalledOnce();
  // The successful dialog is normally closed by its route owner; remount for the independent deletion.
  view.unmount();
  render(<TaskEditDialog task={task} onClose={() => {}} onSaved={() => {}} onDeleted={deleted} />);
  fireEvent.click(screen.getByText('删除任务', { selector: 'summary' }));
  fireEvent.click(screen.getByRole('button', { name: '删除任务' }));
  expect(remove).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: '确认删除任务' }));
  await waitFor(() => expect(remove).toHaveBeenCalledWith('task-a'));
  expect(deleted).toHaveBeenCalledOnce();
  expect(native).not.toHaveBeenCalled();
});

test('a running task cannot be deleted before stopping', () => {
  render(<TaskEditDialog task={{ ...task, bossStatus: 'running' }} onClose={() => {}} onSaved={() => {}} onDeleted={() => {}} />);
  fireEvent.click(screen.getByText('删除任务', { selector: 'summary' }));
  expect((screen.getByRole('button', { name: '删除任务' }) as HTMLButtonElement).disabled).toBe(true);
  expect(screen.getByText('任务仍在执行或规划，请先停止，再删除。')).toBeTruthy();
});

test('Skill download uses the Android file bridge instead of a blob URL', async () => {
  const postMessage = vi.fn();
  const old = Object.getOwnPropertyDescriptor(window, 'AgentRemoteDownload');
  Object.defineProperty(window, 'AgentRemoteDownload', { configurable: true, value: { postMessage } });
  vi.spyOn(api.tasks, 'skill').mockImplementation(() => ok({ name: 'login-flow', relativePath: '.agents/skills/login-flow/SKILL.md', content: '# Login flow' }));
  const download = vi.spyOn(api.tasks, 'downloadSkill');
  try {
    render(<TaskSkillDialog task={task} onClose={() => {}} onReuse={() => {}} />);
    await screen.findByText('# Login flow');
    fireEvent.click(screen.getByRole('button', { name: '下载' }));
    await waitFor(() => expect(postMessage).toHaveBeenCalledOnce());
    expect(JSON.parse(postMessage.mock.calls[0][0])).toEqual({ url: '/api/tasks/task-a/skill/download', fileName: 'login-flow-SKILL.md', mimeType: 'text/markdown' });
    expect(download).not.toHaveBeenCalled();
  } finally { if (old) Object.defineProperty(window, 'AgentRemoteDownload', old); else Reflect.deleteProperty(window, 'AgentRemoteDownload'); }
});

test('Skill reuse saves its file first and passes a short path goal rather than the full content', async () => {
  const content = '# Large skill\n' + 'x'.repeat(25000);
  vi.spyOn(api.tasks, 'skill').mockImplementation(() => ok({ name: 'login-flow', relativePath: '.agents/skills/login-flow/SKILL.md', content }));
  const save = vi.spyOn(api.tasks, 'saveSkill').mockImplementation(() => ok({ name: 'login-flow', relativePath: '.agents/skills/login-flow/SKILL.md', path: '/repo/a/.agents/skills/login-flow/SKILL.md', content }));
  const reuse = vi.fn();
  render(<TaskSkillDialog task={task} onClose={() => {}} onReuse={reuse} />);
  await screen.findByLabelText('Skill 名称');
  fireEvent.click(screen.getByRole('button', { name: '保存并新建后续任务' }));
  await waitFor(() => expect(save).toHaveBeenCalledWith('task-a', { name: 'login-flow' }));
  expect(reuse).toHaveBeenCalledOnce();
  expect(reuse.mock.calls[0][0]).toContain('/repo/a/.agents/skills/login-flow/SKILL.md');
  expect(reuse.mock.calls[0][0].length).toBeLessThan(300);
});
