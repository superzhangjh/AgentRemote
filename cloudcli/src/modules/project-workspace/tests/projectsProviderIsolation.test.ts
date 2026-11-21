import assert from 'node:assert/strict';

import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, test, vi } from 'vitest';

import { useProjectsState } from '@/modules/project-workspace/hooks/useProjectsState';
import { readCachedProjects, writeCachedProjects } from '@/modules/project-workspace/utils/projectsLocalCache';
import { readSelectedProvider, writeSelectedProvider } from '@/shared/selectedProvider';
import { resetUserPreferences } from '@/shared/userSettings';
import type { Project, ServerEvent } from '@/shared/types';

const projectsResponse = vi.fn();
const sessionDetailsResponse = vi.fn();
vi.mock('@/shared/api', () => ({
  api: {
    projects: () => projectsResponse(),
    projectTaskmaster: () => Promise.resolve({ ok: false }),
    sessionDetails: (sessionId: string) => sessionDetailsResponse(sessionId),
    markSessionRead: () => Promise.resolve({ ok: true }),
  },
}));

/** One project whose conversation list mixes every agent's sessions. */
const project: Project = {
  projectId: 'project-a',
  path: '/repo',
  fullPath: '/repo',
  displayName: 'Repo',
  isStarred: false,
  sessions: [
    { id: 'claude-session', __provider: 'claude', summary: 'Claude chat' },
    { id: 'codex-session', __provider: 'codex', summary: 'Codex chat' },
  ],
  sessionMeta: { hasMore: false, total: 2 },
};

beforeEach(() => {
  localStorage.clear();
  resetUserPreferences();
  projectsResponse.mockReset();
  sessionDetailsResponse.mockReset();
});

test('one project lists every agent conversation in one fetch without a provider filter', async () => {
  projectsResponse.mockResolvedValue({ ok: true, json: async () => [project] });
  const view = renderHook(() => useProjectsState({
    navigate: vi.fn() as never,
    subscribe: () => () => {},
    isMobile: false,
    isSessionProcessing: () => false,
  }));

  await waitFor(() => assert.equal(view.result.current.projects.length, 1));
  assert.deepEqual(
    view.result.current.projects[0]?.sessions?.map((session) => session.__provider),
    ['claude', 'codex'],
  );
  assert.equal(projectsResponse.mock.calls.length, 1);
  assert.deepEqual(projectsResponse.mock.calls[0], []);
  view.unmount();
});

test('a new agent session is added to the same project without replacing the list', async () => {
  projectsResponse.mockResolvedValue({ ok: true, json: async () => [project] });
  let emit: ((event: ServerEvent) => void) | null = null;
  const view = renderHook(() => useProjectsState({
    navigate: vi.fn() as never,
    subscribe: (listener) => { emit = listener; return () => {}; },
    isMobile: false,
    isSessionProcessing: () => false,
  }));
  await waitFor(() => assert.equal(view.result.current.projects[0]?.sessions?.length, 2));

  act(() => emit?.({
    kind: 'session_upserted',
    sessionId: 'opencode-session',
    provider: 'opencode',
    session: { id: 'opencode-session', summary: 'OpenCode chat' },
    project: { projectId: 'project-a', path: '/repo', fullPath: '/repo', displayName: 'Repo', isStarred: false },
  } as unknown as ServerEvent));

  assert.deepEqual(
    view.result.current.projects[0]?.sessions?.map((session) => session.__provider),
    ['opencode', 'claude', 'codex'],
  );
  view.unmount();
});

test('the shared cache holds one snapshot for the aggregated project tree', async () => {
  projectsResponse.mockResolvedValue({ ok: true, json: async () => [project] });
  const view = renderHook(() => useProjectsState({
    navigate: vi.fn() as never,
    subscribe: () => () => {},
    isMobile: false,
    isSessionProcessing: () => false,
  }));
  await waitFor(() => assert.equal(readCachedProjects()[0]?.sessions?.length, 2));
  assert.equal(readCachedProjects()[0]?.projectId, 'project-a');
  view.unmount();
});

test('starting a new session keeps the active chat agent', async () => {
  writeSelectedProvider('codex');
  writeCachedProjects([project]);
  projectsResponse.mockResolvedValue({ ok: true, json: async () => [project] });
  const view = renderHook(() => useProjectsState({
    navigate: vi.fn() as never,
    subscribe: () => () => {},
    isMobile: false,
    isSessionProcessing: () => false,
  }));
  await waitFor(() => assert.equal(view.result.current.projects[0]?.projectId, 'project-a'));

  act(() => view.result.current.handleNewSession(project));

  assert.equal(readSelectedProvider(), 'codex');
  view.unmount();
});
