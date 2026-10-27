import assert from 'node:assert/strict';

import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, test, vi } from 'vitest';

import type { Project, ProjectSession } from '@/shared/types';

/**
 * Regression guard for the `session_upserted` alias rewrite.
 *
 * A session indexed from a transcript on disk is keyed by the provider-native
 * id until the run reports that id back and the two rows are merged. The
 * `providerSessionId` field on the delta is the only signal the client gets
 * that the row it is showing has been merged away — without it the sidebar
 * keeps a duplicate and the URL points at an id no session row has.
 */

const projectsResponse = vi.fn();

vi.mock('@/shared/api', () => ({
  api: {
    projects: () => projectsResponse(),
    projectTaskmaster: () => Promise.resolve({ ok: false }),
    sessionDetails: () => Promise.resolve({ ok: false }),
    projectSessions: () => Promise.resolve({ ok: false }),
    markSessionRead: () => Promise.resolve({ ok: true }),
  },
}));

const PROVIDER_SESSION_ID = 'native-1';
const APP_SESSION_ID = 'app-1';

const buildProject = (sessions: ProjectSession[]): Project => ({
  projectId: 'project-1',
  path: '/repo',
  fullPath: '/repo',
  displayName: 'Repo',
  isStarred: false,
  sessions: sessions.map((session) => ({ ...session, __provider: 'opencode' })),
  sessionMeta: { hasMore: false, total: sessions.length },
});

const respondWith = (projects: Project[]) => {
  projectsResponse.mockResolvedValue({ ok: true, json: async () => projects });
};

type ServerEventListener = (event: Record<string, unknown>) => void;

const listeners = new Set<ServerEventListener>();

const emit = (event: Record<string, unknown>) => {
  for (const listener of listeners) {
    listener(event);
  }
};

const buildUpsert = (providerSessionId: string | null) => ({
  kind: 'session_upserted',
  sessionId: APP_SESSION_ID,
  providerSessionId,
  provider: 'opencode',
  session: {
    id: APP_SESSION_ID,
    summary: 'merged session',
    messageCount: 0,
    lastActivity: '2026-01-01T00:00:00.000Z',
  },
  project: {
    projectId: 'project-1',
    path: '/repo',
    fullPath: '/repo',
    displayName: 'Repo',
    isStarred: false,
  },
  timestamp: '2026-01-01T00:00:00.000Z',
});

const renderProjectsState = async (navigate: ReturnType<typeof vi.fn>, urlSessionId: string) => {
  const { useProjectsState } = await import(
    '@/modules/project-workspace/hooks/useProjectsState'
  );

  return renderHook(() =>
    useProjectsState({
      sessionId: urlSessionId,
      navigate: navigate as never,
      subscribe: (listener: ServerEventListener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      isMobile: false,
      isSessionProcessing: () => false,
    }),
  );
};

beforeEach(async () => {
  localStorage.clear();
  const { writeSelectedProvider } = await import('@/shared/selectedProvider');
  writeSelectedProvider('opencode');
  projectsResponse.mockReset();
  listeners.clear();
});

afterEach(() => {
  vi.resetModules();
});

test('an upsert carrying the provider id replaces the aliased row and rewrites the url', async () => {
  respondWith([buildProject([
    { id: PROVIDER_SESSION_ID, summary: 'indexed from disk' } as ProjectSession,
  ])]);
  const navigate = vi.fn();
  const { result } = await renderProjectsState(navigate, PROVIDER_SESSION_ID);

  await waitFor(() => {
    assert.equal(result.current.projects[0]?.sessions?.[0]?.id, PROVIDER_SESSION_ID);
  });

  act(() => {
    result.current.handleSessionSelect({ id: PROVIDER_SESSION_ID } as ProjectSession);
  });
  navigate.mockClear();

  await act(async () => {
    emit(buildUpsert(PROVIDER_SESSION_ID));
  });

  assert.deepEqual(
    (result.current.projects[0]?.sessions ?? []).map((session) => session.id),
    [APP_SESSION_ID],
    'the provider-id row must be replaced, not duplicated',
  );
  assert.equal(result.current.selectedSession?.id, APP_SESSION_ID);
  assert.deepEqual(navigate.mock.calls, [[`/session/${APP_SESSION_ID}`]]);
});

test('an upsert without a provider id leaves the aliased row in place', async () => {
  respondWith([buildProject([
    { id: PROVIDER_SESSION_ID, summary: 'indexed from disk' } as ProjectSession,
  ])]);
  const navigate = vi.fn();
  const { result } = await renderProjectsState(navigate, PROVIDER_SESSION_ID);

  await waitFor(() => {
    assert.equal(result.current.projects[0]?.sessions?.[0]?.id, PROVIDER_SESSION_ID);
  });

  act(() => {
    result.current.handleSessionSelect({ id: PROVIDER_SESSION_ID } as ProjectSession);
  });
  navigate.mockClear();

  // This is what the watcher used to send. The client cannot tell the two rows
  // are the same conversation, so both survive — the bug this field prevents.
  await act(async () => {
    emit(buildUpsert(null));
  });

  assert.deepEqual(
    (result.current.projects[0]?.sessions ?? []).map((session) => session.id).sort(),
    [APP_SESSION_ID, PROVIDER_SESSION_ID],
  );
  assert.equal(result.current.selectedSession?.id, PROVIDER_SESSION_ID);
  assert.deepEqual(navigate.mock.calls, []);
});

test('an upsert for a session that is already canonical does not renavigate', async () => {
  respondWith([buildProject([
    { id: APP_SESSION_ID, summary: 'already merged' } as ProjectSession,
  ])]);
  const navigate = vi.fn();
  // The URL already holds the canonical id, which is the steady state during
  // a run — every watcher tick now carries providerSessionId.
  const { result } = await renderProjectsState(navigate, APP_SESSION_ID);

  await waitFor(() => {
    assert.equal(result.current.projects[0]?.sessions?.[0]?.id, APP_SESSION_ID);
  });

  act(() => {
    result.current.handleSessionSelect({ id: APP_SESSION_ID } as ProjectSession);
  });
  navigate.mockClear();

  // The watcher now sends providerSessionId on every tick during a run; a
  // session already showing its canonical id must not be renavigated each time.
  await act(async () => {
    emit(buildUpsert(PROVIDER_SESSION_ID));
    emit(buildUpsert(PROVIDER_SESSION_ID));
  });

  assert.equal(result.current.selectedSession?.id, APP_SESSION_ID);
  assert.deepEqual(navigate.mock.calls, []);
});

test.each([APP_SESSION_ID, PROVIDER_SESSION_ID])('OpenCode title upserts for %s update the sidebar and selection without a refetch', async (selectedId) => {
  respondWith([buildProject([
    { id: selectedId, summary: 'Initial prompt title' } as ProjectSession,
  ])]);
  const navigate = vi.fn();
  const { result } = await renderProjectsState(navigate, selectedId);
  await waitFor(() => {
    assert.equal(result.current.projects[0]?.sessions?.[0]?.summary, 'Initial prompt title');
  });
  act(() => {
    result.current.handleSessionSelect({ id: selectedId } as ProjectSession);
  });
  const fetchesBeforeUpsert = projectsResponse.mock.calls.length;

  for (const title of ['OpenCode generated title', '电脑端修改后的名字']) {
    await act(async () => {
      const event = buildUpsert(PROVIDER_SESSION_ID);
      emit({ ...event, sessionId: selectedId, session: { ...event.session, id: selectedId, summary: title } });
    });
    assert.equal(result.current.projects[0]?.sessions?.[0]?.summary, title);
    assert.equal(result.current.selectedSession?.summary, title);
    assert.equal(projectsResponse.mock.calls.length, fetchesBeforeUpsert);
  }

  const selectionBeforeEmptyTitle = result.current.selectedSession;
  await act(async () => {
    const event = buildUpsert(PROVIDER_SESSION_ID);
    emit({ ...event, sessionId: selectedId, session: { ...event.session, id: selectedId, summary: '' } });
  });
  assert.equal(result.current.projects[0]?.sessions?.[0]?.summary, '电脑端修改后的名字');
  assert.equal(result.current.selectedSession, selectionBeforeEmptyTitle);
});
