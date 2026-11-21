import assert from 'node:assert/strict';

import { beforeEach, test } from 'vitest';

import type { Project, ProjectSession } from '@/shared/types';
import { readCachedProjects, writeCachedProjects } from '@/modules/project-workspace/utils/projectsLocalCache';

const buildSession = (index: number): ProjectSession => ({
  id: `session-${index}`,
  summary: `Session ${index}`,
});

const buildProject = (sessions: ProjectSession[]): Project => ({
  projectId: 'project-1',
  path: '/repo',
  fullPath: '/repo',
  displayName: 'Repo',
  isStarred: false,
  sessions,
  sessionMeta: { hasMore: false, total: sessions.length },
});

beforeEach(() => {
  localStorage.clear();
});

test('a written snapshot keeps every agent in the same project cache', () => {
  writeCachedProjects([buildProject([
    { ...buildSession(1), __provider: 'claude' },
    { ...buildSession(2), __provider: 'codex' },
  ])]);

  assert.equal(readCachedProjects()[0]?.projectId, 'project-1');
  assert.deepEqual(readCachedProjects()[0]?.sessions?.map((session) => session.__provider), ['claude', 'codex']);
});

test('sessions per project are capped so one project cannot exhaust the quota', () => {
  const sessions = Array.from({ length: 150 }, (_, index) => buildSession(index));
  writeCachedProjects([buildProject(sessions)]);

  assert.equal(readCachedProjects()[0]?.sessions?.length, 100);
});

test('a corrupt snapshot is ignored instead of crashing the renderer', () => {
  localStorage.setItem('cloudcli-projects-cache-v2', '{not json');
  assert.deepEqual(readCachedProjects(), []);
});

test('an empty snapshot clears the previous cache so deletions do not revive', () => {
  writeCachedProjects([buildProject([buildSession(1)])]);
  assert.equal(readCachedProjects().length, 1);

  writeCachedProjects([]);

  assert.deepEqual(readCachedProjects(), []);
  assert.equal(localStorage.getItem('cloudcli-projects-cache-v2'), null);
});
