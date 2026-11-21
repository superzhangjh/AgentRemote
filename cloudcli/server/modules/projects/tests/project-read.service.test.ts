import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { closeConnection, initializeDatabase, projectsDb, sessionsDb, userDb } from '@/modules/database/index.js';
import { markProjectSessionsRead } from '@/modules/projects/services/project-read.service.js';
import { getProjectsWithSessions } from '@/modules/projects/services/projects-with-sessions-fetch.service.js';

const withIsolatedDatabase = async (runTest: () => Promise<void>): Promise<void> => {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const tempDirectory = await mkdtemp(path.join(tmpdir(), 'project-read-'));

  closeConnection();
  process.env.DATABASE_PATH = path.join(tempDirectory, 'auth.db');

  try {
    await initializeDatabase();
    await runTest();
  } finally {
    closeConnection();
    if (previousDatabasePath === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = previousDatabasePath;
    await rm(tempDirectory, { recursive: true, force: true });
  }
};

test('marking a project read clears every session, including ones the client has not paged in', async () => {
  await withIsolatedDatabase(async () => {
    const user = userDb.createUser('project-reader', 'hash');
    const project = projectsDb.createProjectPath('/workspace/project-read');
    sessionsDb.createAppSession('first-session', 'claude', '/workspace/project-read');
    sessionsDb.createAppSession('second-session', 'codex', '/workspace/project-read');
    sessionsDb.createAppSession('other-project-session', 'claude', '/workspace/other');

    assert.ok(project.project);
    const marked = markProjectSessionsRead(project.project.project_id, Number(user.id));

    assert.deepEqual(marked.sort(), ['first-session', 'second-session']);

    const projects = await getProjectsWithSessions({
      skipSynchronization: true,
      userId: Number(user.id),
    });
    const readProjectSessions = projects
      .find((candidate) => candidate.path === '/workspace/project-read')?.sessions ?? [];
    const otherProjectSessions = projects
      .find((candidate) => candidate.path === '/workspace/other')?.sessions ?? [];

    assert.equal(readProjectSessions.every((session) => session.hasUnread === false), true);
    assert.equal(
      otherProjectSessions.find((session) => session.id === 'other-project-session')?.hasUnread,
      true,
      'a read marker must not leak across projects',
    );
  });
});

test('marking an unknown project read fails without touching any session', async () => {
  await withIsolatedDatabase(async () => {
    const user = userDb.createUser('project-reader-missing', 'hash');

    assert.throws(
      () => markProjectSessionsRead('missing-project', Number(user.id)),
      (error: Error & { code?: string }) => error.code === 'PROJECT_NOT_FOUND',
    );
  });
});
