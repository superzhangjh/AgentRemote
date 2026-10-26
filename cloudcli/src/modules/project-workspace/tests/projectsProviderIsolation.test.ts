import assert from 'node:assert/strict';

import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, test, vi } from 'vitest';

import { useProjectsState } from '@/modules/project-workspace/hooks/useProjectsState';
import { readCachedProjects, writeCachedProjects } from '@/modules/project-workspace/utils/projectsLocalCache';
import { readSelectedProvider, writeSelectedProvider } from '@/shared/selectedProvider';
import { resetUserPreferences } from '@/shared/userSettings';
import type { LLMProvider, Project } from '@/shared/types';

const projectsResponse = vi.fn();
const sessionDetailsResponse = vi.fn();
vi.mock('@/shared/api', () => ({
  api: {
    projects: (provider: string) => projectsResponse(provider),
    projectTaskmaster: () => Promise.resolve({ ok: false }),
    sessionDetails: (sessionId: string) => sessionDetailsResponse(sessionId),
    markSessionRead: () => Promise.resolve({ ok: true }),
  },
}));

const projectFor = (provider: LLMProvider): Project => ({
  projectId: `${provider}-project`,
  path: '/repo',
  fullPath: '/repo',
  displayName: provider,
  isStarred: false,
  sessions: [{ id: `${provider}-session`, __provider: provider }],
  sessionMeta: { hasMore: false, total: 1 },
});

beforeEach(() => {
  localStorage.clear();
  resetUserPreferences();
  projectsResponse.mockReset();
  sessionDetailsResponse.mockReset();
});

test('an unresolved deep link cannot retain or rebind the previous conversation', async () => {
  writeSelectedProvider('codex');
  projectsResponse.mockResolvedValue({ ok: true, json: async () => [projectFor('codex')] });
  let resolveDetails: (response: unknown) => void = () => {};
  sessionDetailsResponse.mockImplementation(() => new Promise((resolve) => { resolveDetails = resolve; }));
  const subscribe = () => () => {};
  const navigate = vi.fn();
  const view = renderHook(({ sessionId }) => useProjectsState({
    sessionId,
    navigate: navigate as never,
    subscribe,
    isMobile: true,
    isSessionProcessing: () => false,
  }), { initialProps: { sessionId: 'codex-session' } });
  await waitFor(() => assert.equal(view.result.current.selectedSession?.id, 'codex-session'));

  view.rerender({ sessionId: 'missing-session' });
  await waitFor(() => assert.equal(view.result.current.selectedSession, null));
  assert.equal(view.result.current.selectedProject, null);
  await act(async () => resolveDetails({ ok: false }));
  assert.equal(view.result.current.selectedSession, null);
  assert.equal(view.result.current.selectedProject, null);
  view.unmount();
});

test('switching providers preserves the new cache even when the old response arrives late', async () => {
  writeSelectedProvider('codex');
  writeCachedProjects('codex', [projectFor('codex')]);
  writeCachedProjects('opencode', [projectFor('opencode')]);
  const resolveRequests = new Map<string, (response: unknown) => void>();
  projectsResponse.mockImplementation((provider: string) => new Promise((resolve) => {
    resolveRequests.set(provider, resolve);
  }));
  const subscribe = () => () => {};
  const view = renderHook(() => useProjectsState({
    navigate: vi.fn() as never,
    subscribe,
    isMobile: true,
    isSessionProcessing: () => false,
  }));
  await waitFor(() => assert.ok(resolveRequests.has('codex')));

  act(() => writeSelectedProvider('opencode'));
  await waitFor(() => assert.ok(resolveRequests.has('opencode')));
  assert.equal(view.result.current.projects[0]?.projectId, 'opencode-project');
  assert.equal(readCachedProjects('opencode')[0]?.projectId, 'opencode-project');

  await act(async () => {
    resolveRequests.get('codex')?.({ ok: true, json: async () => [projectFor('codex')] });
  });
  assert.equal(view.result.current.projects[0]?.projectId, 'opencode-project');
  assert.equal(readCachedProjects('opencode')[0]?.projectId, 'opencode-project');
  await act(async () => {
    resolveRequests.get('opencode')?.({ ok: true, json: async () => [projectFor('opencode')] });
  });
  view.unmount();
});

test('switching the sidebar agent filter re-lists sessions without touching the open conversation', async () => {
  const { writeSidebarProvider } = await import('@/shared/selectedProvider');
  writeSelectedProvider('codex');
  writeCachedProjects('codex', [projectFor('codex')]);
  writeCachedProjects('opencode', [projectFor('opencode')]);
  projectsResponse.mockImplementation(async (provider: string) => ({
    ok: true,
    json: async () => [projectFor(provider as LLMProvider)],
  }));
  const subscribe = () => () => {};
  const navigate = vi.fn();
  const view = renderHook(() => useProjectsState({
    sessionId: 'codex-session',
    navigate: navigate as never,
    subscribe,
    isMobile: true,
    isSessionProcessing: () => false,
  }));
  await waitFor(() => assert.equal(view.result.current.selectedSession?.id, 'codex-session'));

  // The filter is view-only: it swaps the list but must not clear the chat.
  act(() => writeSidebarProvider('opencode'));

  await waitFor(() => assert.equal(view.result.current.projects[0]?.projectId, 'opencode-project'));
  assert.equal(view.result.current.selectedSession?.id, 'codex-session');
  assert.deepEqual(navigate.mock.calls, []);
  view.unmount();
});

test('starting a new session adopts the sidebar agent tab', async () => {
  const { writeSidebarProvider } = await import('@/shared/selectedProvider');
  writeSelectedProvider('codex');
  writeSidebarProvider('opencode');
  projectsResponse.mockResolvedValue({ ok: true, json: async () => [projectFor('opencode')] });
  const navigate = vi.fn();
  const view = renderHook(() => useProjectsState({
    navigate: navigate as never,
    subscribe: () => () => {},
    isMobile: false,
    isSessionProcessing: () => false,
  }));
  await waitFor(() => assert.equal(view.result.current.projects[0]?.projectId, 'opencode-project'));

  act(() => view.result.current.handleNewSession(projectFor('opencode')));

  // The empty state reads `selectedProvider`, so a new chat must run on the tab.
  assert.equal(readSelectedProvider(), 'opencode');
  view.unmount();
});

test('a chat-level agent change does not revert the sidebar filter', async () => {
  const { readSidebarProvider, writeSidebarProvider } = await import('@/shared/selectedProvider');
  writeSelectedProvider('codex');
  writeSidebarProvider('opencode');
  writeCachedProjects('opencode', [projectFor('opencode')]);
  projectsResponse.mockImplementation(async (provider: string) => ({
    ok: true,
    json: async () => [projectFor(provider as LLMProvider)],
  }));
  const view = renderHook(() => useProjectsState({
    navigate: vi.fn() as never,
    subscribe: () => () => {},
    isMobile: false,
    isSessionProcessing: () => false,
  }));
  await waitFor(() => assert.equal(view.result.current.projects[0]?.projectId, 'opencode-project'));

  // Opening a session / preference hydration moves the active provider; the
  // list the user is browsing must stay put.
  act(() => writeSelectedProvider('cursor'));

  assert.equal(readSidebarProvider(), 'opencode');
  assert.equal(view.result.current.projects[0]?.projectId, 'opencode-project');
  view.unmount();
});
