import assert from 'node:assert/strict';
import { appendFile, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { closeConnection, initializeDatabase, projectsDb, sessionsDb } from '@/modules/database/index.js';
import { codexAppServer } from '@/modules/providers/list/codex/codex-app-server.client.js';
import { sessionsService } from '@/modules/providers/services/sessions.service.js';

async function withIsolatedDatabase(runTest: () => void | Promise<void>): Promise<void> {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const tempDirectory = await mkdtemp(path.join(os.tmpdir(), 'sessions-service-db-'));

  closeConnection();
  process.env.DATABASE_PATH = path.join(tempDirectory, 'auth.db');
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

test('provider session id returns the mapped native id', { concurrency: false }, async () => {
  await withIsolatedDatabase(() => {
    sessionsDb.createAppSession('app-session-id', 'codex', '/tmp/session-id-copy-project');
    sessionsDb.assignProviderSessionId('app-session-id', 'codex-native-session-id');

    assert.equal(sessionsService.getProviderSessionId('app-session-id'), 'codex-native-session-id');
  });
});

test('app session names use at most four whole words from the initial message', { concurrency: false }, async () => {
  await withIsolatedDatabase(() => {
    const result = sessionsService.createAppSession(
      'codex',
      '/tmp/session-name-project',
      '  supercalifragilisticexpialidocious\nsecond   third fourth fifth  ',
    );

    assert.equal(result.sessionName, 'supercalifragilisticexpialidocious second third fourth');
    assert.equal(
      sessionsDb.getSessionById(result.sessionId)?.custom_name,
      'supercalifragilisticexpialidocious second third fourth',
    );
  });
});

test('app sessions without message text receive a stable fallback name', { concurrency: false }, async () => {
  await withIsolatedDatabase(() => {
    const result = sessionsService.createAppSession('claude', '/tmp/attachment-only-project', '  \n ');

    assert.equal(result.sessionName, 'Untitled Session');
    assert.equal(sessionsDb.getSessionById(result.sessionId)?.custom_name, 'Untitled Session');
  });
});

test('OpenCode app sessions retain the selected instance and reject unknown instances', { concurrency: false }, async () => {
  const previousUrl = process.env.OPENCODE_SERVER_URL;
  process.env.OPENCODE_SERVER_URL = 'http://127.0.0.1:49999';
  try {
    await withIsolatedDatabase(() => {
      const result = sessionsService.createAppSession('opencode', '/tmp/opencode-choice', 'hello', 'configured');
      assert.equal(sessionsDb.getSessionById(result.sessionId)?.open_code_server_id, 'configured');
      assert.throws(
        () => sessionsService.createAppSession('opencode', '/tmp/opencode-choice', 'hello', 'missing'),
        /unavailable/,
      );
    });
  } finally {
    if (previousUrl === undefined) delete process.env.OPENCODE_SERVER_URL;
    else process.env.OPENCODE_SERVER_URL = previousUrl;
  }
});

test('provider session id is unavailable until the provider assigns one', { concurrency: false }, async () => {
  await withIsolatedDatabase(() => {
    sessionsDb.createAppSession('pending-app-session', 'claude', '/tmp/session-id-copy-project');

    assert.throws(
      () => sessionsService.getProviderSessionId('pending-app-session'),
      (error: unknown) => {
        const typedError = error as { code?: string; statusCode?: number };
        return typedError.code === 'PROVIDER_SESSION_ID_NOT_AVAILABLE' && typedError.statusCode === 409;
      },
    );
  });
});

test('provider session id reports a missing app session', { concurrency: false }, async () => {
  await withIsolatedDatabase(() => {
    assert.throws(
      () => sessionsService.getProviderSessionId('missing-session'),
      (error: unknown) => {
        const typedError = error as { code?: string; statusCode?: number };
        return typedError.code === 'SESSION_NOT_FOUND' && typedError.statusCode === 404;
      },
    );
  });
});

test('recent sessions map project metadata and preserve database pagination', { concurrency: false }, async () => {
  await withIsolatedDatabase(async () => {
    sessionsDb.createSession(
      'older-session',
      'claude',
      '/tmp/recent-project',
      'Older conversation',
      '2026-08-01T08:00:00.000Z',
      '2026-08-01T09:00:00.000Z',
    );
    sessionsDb.createSession(
      'newer-session',
      'codex',
      '/tmp/recent-project',
      'Newer conversation',
      '2026-08-01T10:00:00.000Z',
      '2026-08-01T11:00:00.000Z',
    );
    projectsDb.updateCustomProjectName('/tmp/recent-project', 'Recent Project');
    sessionsDb.setLastRunOutcome('newer-session', 'error');

    const project = projectsDb.getProjectPath('/tmp/recent-project');
    const page = await sessionsService.listRecentSessions(1, 0);

    assert.deepEqual(page, {
      conversations: [{
        sessionId: 'newer-session',
        provider: 'codex',
        projectId: project?.project_id ?? null,
        projectDisplayName: 'Recent Project',
        sessionTitle: 'Newer conversation',
        lastActivity: '2026-08-01T11:00:00.000Z',
        lastRunOutcome: 'error',
      }],
      total: 2,
      hasMore: true,
    });
  });
});

/** One Claude transcript row of user or assistant text, linked by uuid chain. */
function claudeTextRow(
  sessionId: string,
  role: 'user' | 'assistant',
  text: string,
  ordinal: number,
): Record<string, unknown> {
  return {
    type: role,
    uuid: `row-${ordinal}`,
    parentUuid: ordinal === 0 ? null : `row-${ordinal - 1}`,
    timestamp: new Date(Date.UTC(2026, 0, 1, 0, 0, ordinal)).toISOString(),
    sessionId,
    message: { role, content: [{ type: 'text', text }] },
  };
}

test('history pages are sliced from the cached full transcript and see appended rows', { concurrency: false }, async () => {
  const transcriptDirectory = await mkdtemp(path.join(os.tmpdir(), 'sessions-service-history-'));
  const sessionId = 'claude-history-cache-session';
  const transcriptPath = path.join(transcriptDirectory, `${sessionId}.jsonl`);

  try {
    await withIsolatedDatabase(async () => {
      const rows = [
        claudeTextRow(sessionId, 'user', 'one', 0),
        claudeTextRow(sessionId, 'assistant', 'reply one', 1),
        claudeTextRow(sessionId, 'user', 'two', 2),
        claudeTextRow(sessionId, 'assistant', 'reply two', 3),
      ];
      await writeFile(transcriptPath, `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`, 'utf8');
      sessionsDb.createSession(
        sessionId,
        'claude',
        '/tmp/history-cache-project',
        'History cache conversation',
        '2026-01-01T00:00:00.000Z',
        '2026-01-01T00:00:10.000Z',
        transcriptPath,
      );

      const page = await sessionsService.fetchHistory(sessionId, { limit: 2, offset: 0 });
      assert.equal(page.total, 4);
      assert.equal(page.hasMore, true);
      assert.deepEqual(page.messages.map((message) => message.content), ['two', 'reply two']);

      // A row appended after the page was cached must appear on the next read.
      await appendFile(
        transcriptPath,
        `${JSON.stringify(claudeTextRow(sessionId, 'user', 'three', 4))}\n`,
        'utf8',
      );
      const refreshed = await sessionsService.fetchHistory(sessionId, { limit: 2, offset: 0 });
      assert.equal(refreshed.total, 5);
      assert.deepEqual(refreshed.messages.map((message) => message.content), ['reply two', 'three']);

      // An older page keeps the tail-offset contract while served from cache.
      const older = await sessionsService.fetchHistory(sessionId, { limit: 2, offset: 2 });
      assert.deepEqual(older.messages.map((message) => message.content), ['reply one', 'two']);
      assert.equal(older.hasMore, true);
    });
  } finally {
    await rm(transcriptDirectory, { recursive: true, force: true });
  }
});

test('force-deleting an OpenCode conversation records a tombstone for the indexer', { concurrency: false }, async () => {
  await withIsolatedDatabase(async () => {
    sessionsDb.createSession(
      'ses_tombstone_target',
      'opencode',
      '/tmp/opencode-tombstone-project',
      'Deleted conversation',
    );
    assert.ok(sessionsDb.getSessionById('ses_tombstone_target'));

    await sessionsService.deleteOrArchiveSessionById('ses_tombstone_target', { force: true });

    // The provider still lists the conversation, so the tombstone is what
    // keeps the synchronizer from importing it straight back into the sidebar.
    assert.equal(sessionsDb.getSessionById('ses_tombstone_target'), null);
    assert.equal(sessionsDb.isProviderSessionSuperseded('ses_tombstone_target', 'opencode'), true);
  });
});

test('batch delete archives by default, force-deletes on request and skips missing rows', { concurrency: false }, async () => {
  await withIsolatedDatabase(async () => {
    sessionsDb.createSession('batch-archive', 'claude', '/tmp/batch-delete-project', 'Archive me');
    sessionsDb.createSession('batch-force', 'claude', '/tmp/batch-delete-project', 'Delete me');

    const archived = await sessionsService.deleteOrArchiveSessionsByIds(
      ['batch-archive', 'missing-session'],
      { force: false },
    );

    assert.deepEqual(archived, {
      results: [
        { sessionId: 'batch-archive', action: 'archived', deletedFromDisk: false },
        { sessionId: 'missing-session', action: 'skipped', deletedFromDisk: false },
      ],
      failures: [],
    });
    assert.equal(sessionsDb.getSessionById('batch-archive')?.isArchived, 1);

    const deleted = await sessionsService.deleteOrArchiveSessionsByIds(
      ['batch-archive', 'batch-force'],
      { force: true, deletedFromDisk: false },
    );

    assert.deepEqual(
      deleted.results.map((result) => [result.sessionId, result.action]),
      [
        ['batch-archive', 'deleted'],
        ['batch-force', 'deleted'],
      ],
    );
    assert.deepEqual(deleted.failures, []);
    assert.equal(sessionsDb.getSessionById('batch-archive'), null);
    assert.equal(sessionsDb.getSessionById('batch-force'), null);
  });
});

test('handoff sessions record their source and pinned instance', { concurrency: false }, async () => {
  await withIsolatedDatabase(() => {
    sessionsDb.createHandoffSession({
      sessionId: 'handoff-app',
      provider: 'opencode',
      projectPath: '/tmp/handoff-project',
      customName: 'Previous work → OpenCode',
      handoffFromSessionId: 'handoff-source',
      openCodeServerId: 'agentremote',
    });

    const row = sessionsDb.getSessionById('handoff-app');
    assert.equal(row?.handoff_from_session_id, 'handoff-source');
    assert.equal(row?.open_code_server_id, 'agentremote');
    // Marked app-customized so the OpenCode synchronizer does not replace the
    // "<source> → <agent>" title with one generated from the injected context.
    assert.equal(row?.is_name_customized, 1);
  });
});

test('handing off a session with no conversation is refused', { concurrency: false }, async () => {
  await withIsolatedDatabase(async () => {
    sessionsDb.createAppSession('empty-handoff-source', 'claude', '/tmp/handoff-empty');

    await assert.rejects(
      () => sessionsService.handoffSessionById(
        'empty-handoff-source',
        { provider: 'codex' },
        {} as never,
      ),
      (error: unknown) => (error as { code?: string }).code === 'HANDOFF_EMPTY_SESSION',
    );
  });
});

test('an old interrupted Codex rollout stops reporting as running', { concurrency: false }, async () => {
  await withIsolatedDatabase(async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'codex-rollout-'));
    const originalActivity = codexAppServer.getThreadActivity;
    try {
      const stalePath = path.join(directory, 'stale.jsonl');
      const freshPath = path.join(directory, 'fresh.jsonl');
      const line = `${JSON.stringify({ type: 'event_msg', payload: { type: 'task_started' } })}\n`;
      await writeFile(stalePath, line);
      await writeFile(freshPath, line);
      // Older than the activity TTL: task_started alone no longer proves a live turn.
      const staleTime = new Date(Date.now() - 2 * 60 * 60 * 1000);
      await utimes(stalePath, staleTime, staleTime);

      const staleSessionId = sessionsDb.createSession('native-stale', 'codex', '/tmp/codex-project', 'Stale', undefined, undefined, stalePath);
      const freshSessionId = sessionsDb.createSession('native-fresh', 'codex', '/tmp/codex-project', 'Fresh', undefined, undefined, freshPath);

      // The app-server is the fallback once the transcript is too old to be proof.
      codexAppServer.getThreadActivity = async () => false;

      assert.equal(await sessionsService.isExternalCodexSessionRunning(staleSessionId), false);
      assert.equal(await sessionsService.isExternalCodexSessionRunning(freshSessionId), true);
    } finally {
      codexAppServer.getThreadActivity = originalActivity;
      await rm(directory, { recursive: true, force: true });
    }
  });
});
