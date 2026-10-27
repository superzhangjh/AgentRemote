import assert from 'node:assert/strict';

import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, test, vi } from 'vitest';

import { useProjectsState } from '@/modules/project-workspace/hooks/useProjectsState';
import type { Project } from '@/shared/types';

vi.mock('@/shared/api', () => ({
  api: {
    projects: () => Promise.resolve({ ok: true, json: async () => [project] }),
    projectTaskmaster: () => Promise.resolve({ ok: false }),
    sessionDetails: () => Promise.resolve({ ok: false }),
    projectSessions: () => Promise.resolve({ ok: false }),
    markSessionRead: () => Promise.resolve({ ok: true }),
  },
}));

const project: Project = {
  projectId: 'project-1', path: '/repo', fullPath: '/repo', displayName: 'Repo',
  sessions: [
    { id: 'session-a', summary: 'A', __provider: 'opencode', __projectId: 'project-1' },
    { id: 'session-b', summary: 'B', __provider: 'opencode', __projectId: 'project-1' },
  ],
  sessionMeta: { hasMore: false, total: 2 },
};

const back = () => (window as unknown as { AgentRemoteBackBridge: { handleBack: () => boolean } }).AgentRemoteBackBridge.handleBack();
const subscribe = () => () => {};

async function renderWorkspace(isMobile = true) {
  const navigate = vi.fn();
  const hook = renderHook(() => useProjectsState({ navigate, subscribe, isMobile, isSessionProcessing: () => false }));
  await waitFor(() => assert.equal(hook.result.current.isLoadingProjects, false));
  return { ...hook, navigate };
}

beforeEach(() => localStorage.clear());
afterEach(() => vi.clearAllMocks());

test('A then B returns to the conversation list, and the next back exits the root', async () => {
  const { result, navigate } = await renderWorkspace();
  act(() => {
    result.current.setSidebarOpen(true);
    result.current.handleSessionSelect(project.sessions![0]);
  });
  assert.equal(result.current.sidebarOpen, false, 'picking a session in the same project must enter chat');
  act(() => result.current.handleSessionSelect(project.sessions![1]));
  navigate.mockClear();
  act(() => assert.equal(back(), true));
  assert.equal(result.current.sidebarOpen, true);
  assert.equal(result.current.selectedSession?.id, 'session-b');
  assert.equal(navigate.mock.calls.length, 0, 'back must not navigate to the previous session');
  act(() => assert.equal(back(), false));
  assert.equal(result.current.sidebarOpen, true);
});

test('a new session returns to the list without creating another new-session intent', async () => {
  const { result } = await renderWorkspace();
  act(() => result.current.handleNewSession(project));
  const trigger = result.current.newSessionTrigger;
  act(() => assert.equal(back(), true));
  assert.equal(result.current.sidebarOpen, true);
  assert.equal(result.current.selectedSession, null);
  assert.equal(result.current.newSessionTrigger, trigger);
  act(() => assert.equal(back(), false));
});

test('settings closes first, and workspace tabs return through chat to the list', async () => {
  const { result } = await renderWorkspace();
  act(() => {
    result.current.setActiveTab('files');
    result.current.openSettings();
  });
  act(() => assert.equal(back(), true));
  assert.equal(result.current.showSettings, false);
  assert.equal(result.current.activeTab, 'files');
  assert.equal(result.current.sidebarOpen, false);
  act(() => assert.equal(back(), true));
  assert.equal(result.current.activeTab, 'chat');
  act(() => assert.equal(back(), true));
  assert.equal(result.current.sidebarOpen, true);
  act(() => assert.equal(back(), false));
});

test('the mobile conversation-list root exits even if a different tab remains underneath', async () => {
  const { result } = await renderWorkspace();
  act(() => {
    result.current.setSidebarOpen(true);
    result.current.setActiveTab('git');
    result.current.openSettings();
  });
  act(() => assert.equal(back(), true));
  assert.equal(result.current.showSettings, false);
  act(() => assert.equal(back(), false));
  assert.equal(result.current.activeTab, 'git');
});

test('the workspace does not install an Android back bridge on desktop', async () => {
  await renderWorkspace(false);
  assert.equal((window as Window & { AgentRemoteBackBridge?: unknown }).AgentRemoteBackBridge, undefined);
});
