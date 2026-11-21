import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { closeConnection, initializeDatabase, projectsDb, sessionsDb, userDb } from '@/modules/database/index.js';
import { getProjectsWithSessions } from '@/modules/projects/services/projects-with-sessions-fetch.service.js';
import { sessionReadService } from '@/modules/providers/index.js';

test('empty projects appear only under their selected provider', async () => {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const tempDirectory = await mkdtemp(path.join(tmpdir(), 'project-provider-list-'));
  closeConnection();
  process.env.DATABASE_PATH = path.join(tempDirectory, 'auth.db');

  try {
    await initializeDatabase();
    projectsDb.createProjectPath('/workspace/codex-project', 'Codex project', 'codex');
    projectsDb.createProjectPath('/workspace/claude-project', 'Claude project', 'claude');
    projectsDb.createProjectPath('/workspace/legacy-project', 'Legacy project');

    const codexProjects = await getProjectsWithSessions({ skipSynchronization: true, provider: 'codex' });
    const claudeProjects = await getProjectsWithSessions({ skipSynchronization: true, provider: 'claude' });

    assert.deepEqual(codexProjects.map((project) => project.displayName), ['Codex project']);
    assert.equal(codexProjects[0]?.provider, 'codex');
    assert.deepEqual(claudeProjects.map((project) => project.displayName), ['Claude project', 'Legacy project']);
  } finally {
    closeConnection();
    if (previousDatabasePath === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = previousDatabasePath;
    await rm(tempDirectory, { recursive: true, force: true });
  }
});

test('project sessions carry hasUnread from the requesting user read markers', async () => {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const tempDirectory = await mkdtemp(path.join(tmpdir(), 'project-unread-list-'));
  closeConnection();
  process.env.DATABASE_PATH = path.join(tempDirectory, 'auth.db');

  try {
    await initializeDatabase();
    const user = userDb.createUser('reader', 'hash');
    projectsDb.createProjectPath('/workspace/unread-project');
    sessionsDb.createAppSession('read-session', 'claude', '/workspace/unread-project');
    sessionsDb.createAppSession('unread-session', 'claude', '/workspace/unread-project');
    sessionsDb.setLastRunOutcome('unread-session', 'error');

    // The read session is marked after it settled; the other never was.
    sessionReadService.markSessionRead(Number(user.id), 'read-session');

    const projects = await getProjectsWithSessions({
      skipSynchronization: true,
      userId: Number(user.id),
    });
    const sessions = projects.find((project) => project.path === '/workspace/unread-project')?.sessions ?? [];

    assert.equal(sessions.find((session) => session.id === 'read-session')?.hasUnread, false);
    assert.equal(sessions.find((session) => session.id === 'unread-session')?.hasUnread, true);
    assert.equal(sessions.find((session) => session.id === 'unread-session')?.lastRunOutcome, 'error');
    assert.equal(sessions.find((session) => session.id === 'read-session')?.lastRunOutcome, null);

    // Without a user (internal callers) the payload stays free of read state.
    const anonymousProjects = await getProjectsWithSessions({ skipSynchronization: true });
    const anonymousSessions = anonymousProjects.find((project) => project.path === '/workspace/unread-project')?.sessions ?? [];
    assert.equal(anonymousSessions.every((session) => session.hasUnread === undefined), true);
  } finally {
    closeConnection();
    if (previousDatabasePath === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = previousDatabasePath;
    await rm(tempDirectory, { recursive: true, force: true });
  }
});
