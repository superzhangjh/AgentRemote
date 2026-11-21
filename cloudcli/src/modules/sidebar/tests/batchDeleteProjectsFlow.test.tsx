import assert from 'node:assert/strict';

import { act, renderHook } from '@testing-library/react';
import { beforeEach, test, vi } from 'vitest';

import { PaletteOpsProvider } from '@/modules/command-palette';
import { useSidebarController } from '@/modules/sidebar/hooks/useSidebarController';
import { api } from '@/shared/api';
import { resetUserPreferences } from '@/shared/userSettings';
import type { Project } from '@/shared/types';

const ok = (data: unknown) => Promise.resolve(new Response(JSON.stringify({ success: true, data })));

vi.mock('@/shared/api', () => ({
  api: {
    recentConversations: vi.fn(() => ok({ conversations: [], total: 0, hasMore: false })),
    archivedProjects: vi.fn(() => ok({ projects: [] })),
    getArchivedSessions: vi.fn(() => ok({ sessions: [] })),
    deleteProject: vi.fn(() => ok({ success: true })),
    markSessionRead: vi.fn(() => ok({})),
  },
}));

const project = (id: string): Project => ({
  projectId: id,
  displayName: `Project ${id}`,
  fullPath: `/tmp/${id}`,
  path: `/tmp/${id}`,
  isStarred: false,
  sessions: [],
  sessionMeta: { hasMore: false, total: 0 },
});

beforeEach(() => {
  resetUserPreferences();
  vi.mocked(api.deleteProject).mockClear();
});

const PROJECTS = [project('a'), project('b')];

test('confirming the project batch flow deletes each selected project and removes it locally', async () => {
  const onProjectDelete = vi.fn();
  const { result } = renderHook(() => useSidebarController({
    projects: PROJECTS,
    selectedProject: null,
    selectedSession: null,
    activeSessions: new Set(),
    isLoading: false,
    isMobile: false,
    t: ((key: string) => key) as never,
    onRefresh: () => {},
    onProjectSelect: () => {},
    onSessionSelect: () => {},
    onProjectDelete,
    setCurrentProject: () => {},
    setSidebarVisible: () => {},
    sidebarVisible: true,
    subscribe: () => () => {},
  }), { wrapper: PaletteOpsProvider });

  act(() => result.current.requestBatchDeleteProjects());
  await act(async () => {
    await result.current.confirmBatchDeleteProjects(['a'], true);
  });

  assert.deepEqual(vi.mocked(api.deleteProject).mock.calls[0], ['a', true]);
  assert.deepEqual(onProjectDelete.mock.calls[0], ['a']);
  assert.equal(result.current.pendingDeletion, null);
});
