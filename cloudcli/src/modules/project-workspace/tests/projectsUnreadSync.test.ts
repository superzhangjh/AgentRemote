import assert from 'node:assert/strict';

import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, test, vi } from 'vitest';

import type { Project, ProjectSession, ServerEvent } from '@/shared/types';

/**
 * Cold-start unread sync.
 *
 * A run that finishes while the app process is dead never reaches the live
 * `markSessionAttention` path, so the sidebar used to come back with no green
 * dot. The server now persists a per-user read marker and returns `hasUnread`
 * on each session; this guards that the hook seeds attention from it and clears
 * both the local dot and the server marker when the session is opened.
 */

const projectsResponse = vi.fn();
const markSessionReadSpy = vi.fn();

vi.mock('@/shared/api', () => ({
  api: {
    projects: () => projectsResponse(),
    projectTaskmaster: () => Promise.resolve({ ok: false }),
    sessionDetails: () => Promise.resolve({ ok: false }),
    projectSessions: () => Promise.resolve({ ok: false }),
    markSessionRead: (sessionId: string) => {
      markSessionReadSpy(sessionId);
      return Promise.resolve({ ok: true });
    },
  },
}));

const unreadSession: ProjectSession = { id: 'server-unread', summary: 'finished while away', hasUnread: true };
const quietSession: ProjectSession = { id: 'server-read', summary: 'already read', hasUnread: false };

const project: Project = {
  projectId: 'project-1',
  path: '/repo',
  fullPath: '/repo',
  displayName: 'Repo',
  isStarred: false,
  sessions: [unreadSession, quietSession],
  sessionMeta: { hasMore: false, total: 2 },
};

const renderProjectsState = async (subscribe: (handler: (event: ServerEvent) => void) => () => void = () => () => {}) => {
  const { useProjectsState } = await import(
    '@/modules/project-workspace/hooks/useProjectsState'
  );

  return renderHook(() =>
    useProjectsState({
      sessionId: undefined,
      navigate: vi.fn(),
      subscribe,
      isMobile: false,
      isSessionProcessing: () => false,
    }),
  );
};

beforeEach(() => {
  localStorage.clear();
  projectsResponse.mockReset();
  markSessionReadSpy.mockReset();
  projectsResponse.mockResolvedValue({ ok: true, json: async () => [project] });
});

afterEach(() => {
  vi.resetModules();
});

test('an unread session from the server seeds the green dot on a cold start', async () => {
  const { result } = await renderProjectsState();

  await waitFor(() => {
    assert.ok(result.current.sidebarSharedProps.attentionSessionIds.has('server-unread'));
  });
  assert.equal(result.current.sidebarSharedProps.attentionSessionIds.has('server-read'), false);
});

test('a failed live run stamps lastRunOutcome so the dot can turn red', async () => {
  let receive: ((event: ServerEvent) => void) | null = null;
  const { result } = await renderProjectsState((handler) => {
    receive = handler;
    return () => {};
  });

  await waitFor(() => {
    assert.ok(result.current.sidebarSharedProps.projects.length > 0);
  });

  await act(async () => {
    receive?.({ kind: 'complete', sessionId: 'server-read', success: false });
  });

  const session = result.current.sidebarSharedProps.projects
    .flatMap((entry) => entry.sessions ?? [])
    .find((entry) => entry.id === 'server-read');
  assert.equal(session?.lastRunOutcome, 'error');
});

test('opening a seeded session clears the dot and marks it read on the server', async () => {
  const { result } = await renderProjectsState();

  await waitFor(() => {
    assert.ok(result.current.sidebarSharedProps.attentionSessionIds.has('server-unread'));
  });

  await act(async () => {
    result.current.handleSessionSelect(unreadSession);
  });

  assert.equal(result.current.sidebarSharedProps.attentionSessionIds.has('server-unread'), false);
  await waitFor(() => {
    assert.deepEqual(markSessionReadSpy.mock.calls, [['server-unread']]);
  });
});
