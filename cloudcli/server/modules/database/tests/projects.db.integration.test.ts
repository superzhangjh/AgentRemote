import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { closeConnection } from '@/modules/database/connection.js';
import { initializeDatabase } from '@/modules/database/init-db.js';
import { projectsDb } from '@/modules/database/repositories/projects.db.js';

async function withIsolatedDatabase(runTest: () => void | Promise<void>): Promise<void> {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const tempDirectory = await mkdtemp(path.join(tmpdir(), 'projects-db-'));
  const databasePath = path.join(tempDirectory, 'auth.db');

  closeConnection();
  process.env.DATABASE_PATH = databasePath;
  await initializeDatabase();

  try {
    await runTest();
  } finally {
    closeConnection();
    if (previousDatabasePath === undefined) {
      delete process.env.DATABASE_PATH;
    } else {
      process.env.DATABASE_PATH = previousDatabasePath;
    }
    await rm(tempDirectory, { recursive: true, force: true });
  }
}

test('projectsDb.createProjectPath returns created for fresh paths', async () => {
  await withIsolatedDatabase(() => {
    const created = projectsDb.createProjectPath('/workspace/new-project', 'New project', 'codex');

    assert.equal(created.outcome, 'created');
    assert.ok(created.project);
    assert.equal(created.project?.project_path, '/workspace/new-project');
    assert.equal(created.project?.isArchived, 0);
    assert.equal(created.project?.provider, 'codex');
    assert.equal(projectsDb.getProjectPath('/workspace/new-project')?.provider, 'codex');
    assert.equal(projectsDb.getProjectPaths()[0]?.provider, 'codex');
  });
});

test('projectsDb.createProjectPath returns reactivated_archived for explicit archived reuse', async () => {
  await withIsolatedDatabase(() => {
    const initial = projectsDb.createProjectPath('/workspace/archived-project', 'Archived Project');
    assert.equal(initial.outcome, 'created');
    assert.ok(initial.project);

    projectsDb.updateProjectIsArchived('/workspace/archived-project', true);

    const reused = projectsDb.createProjectPath('/workspace/archived-project', 'Renamed Project', 'opencode', true);
    assert.equal(reused.outcome, 'reactivated_archived');
    assert.ok(reused.project);
    assert.equal(reused.project?.project_id, initial.project?.project_id);
    assert.equal(reused.project?.isArchived, 0);
    assert.equal(reused.project?.provider, 'opencode');
    assert.equal(reused.project?.custom_project_name, 'Renamed Project');
  });
});

test('an implicit session index does not reactivate an archived project', async () => {
  await withIsolatedDatabase(() => {
    projectsDb.createProjectPath('/workspace/archived-again');
    projectsDb.updateProjectIsArchived('/workspace/archived-again', true);

    const implicit = projectsDb.createProjectPath('/workspace/archived-again', null, 'codex');

    assert.equal(implicit.outcome, 'active_conflict');
    assert.equal(implicit.project?.isArchived, 1);
    assert.deepEqual(projectsDb.getProjectPaths(), []);
  });
});

test('a permanently deleted path stays hidden until it is created again', async () => {
  await withIsolatedDatabase(() => {
    projectsDb.createProjectPath('/workspace/deleted-project');
    projectsDb.markProjectPathDeleted('/workspace/deleted-project');
    projectsDb.updateProjectIsArchived('/workspace/deleted-project', true);

    assert.equal(projectsDb.isProjectPathDeleted('/workspace/deleted-project'), true);
    assert.deepEqual(projectsDb.getProjectPaths(), []);
    assert.deepEqual(projectsDb.getArchivedProjectPaths(), []);

    projectsDb.clearProjectPathDeleted('/workspace/deleted-project');
    const recreated = projectsDb.createProjectPath('/workspace/deleted-project', null, null, true);

    assert.equal(recreated.outcome, 'reactivated_archived');
    assert.equal(projectsDb.getProjectPaths()[0]?.project_path, '/workspace/deleted-project');
  });
});

test('projectsDb.createProjectPath returns active_conflict for active duplicates', async () => {
  await withIsolatedDatabase(() => {
    const initial = projectsDb.createProjectPath('/workspace/active-project');
    assert.equal(initial.outcome, 'created');
    assert.ok(initial.project);

    const conflict = projectsDb.createProjectPath('/workspace/active-project');
    assert.equal(conflict.outcome, 'active_conflict');
    assert.ok(conflict.project);
    assert.equal(conflict.project?.project_id, initial.project?.project_id);
    assert.equal(conflict.project?.isArchived, 0);
  });
});
