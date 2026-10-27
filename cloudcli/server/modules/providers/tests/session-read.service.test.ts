import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { closeConnection, getConnection, initializeDatabase, sessionsDb, userDb } from '@/modules/database/index.js';
import { isSessionUnread, sessionReadService } from '@/modules/providers/services/session-read.service.js';

async function withIsolatedDatabase(runTest: () => void | Promise<void>): Promise<void> {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const tempDirectory = await mkdtemp(path.join(os.tmpdir(), 'session-read-service-'));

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

/** Rewrites a session's activity timestamp so a test can place it before or after a read marker. */
const setSessionActivity = (sessionId: string, isoInstant: string): void => {
  // Store the same second-precision UTC form SQLite's CURRENT_TIMESTAMP uses so
  // the session reader's normalizer recognizes it.
  const sqliteTimestamp = isoInstant.slice(0, 19).replace('T', ' ');
  getConnection()
    .prepare('UPDATE sessions SET updated_at = ? WHERE session_id = ?')
    .run(sqliteTimestamp, sessionId);
};

test('isSessionUnread treats a never-read session as unread', () => {
  assert.equal(isSessionUnread('2026-01-01T00:00:00.000Z', null), true);
  assert.equal(isSessionUnread('2026-01-01T00:00:00.000Z', undefined), true);
  assert.equal(isSessionUnread(null, null), false);
  assert.equal(isSessionUnread(undefined, '2026-01-01T00:00:00.000Z'), false);
});

test('isSessionUnread compares activity against the read marker', () => {
  const readAt = '2026-01-01T12:00:00.000Z';
  assert.equal(isSessionUnread('2026-01-01T12:00:01.000Z', readAt), true);
  assert.equal(isSessionUnread('2026-01-01T11:59:59.000Z', readAt), false);
  // Equal instants mean the user has seen the newest output.
  assert.equal(isSessionUnread(readAt, readAt), false);
});

test('attachUnread reflects read markers and falls back to unread when never read', { concurrency: false }, async () => {
  await withIsolatedDatabase(() => {
    const user = userDb.createUser('reader', 'hash');
    const userId = Number(user.id);
    sessionsDb.createAppSession('read-session', 'claude', '/tmp/session-read-project');
    sessionsDb.createAppSession('unread-session', 'claude', '/tmp/session-read-project');

    // Read while both sessions are quiet, then let one gain newer activity.
    sessionReadService.markSessionRead(userId, 'read-session');
    sessionReadService.markSessionRead(userId, 'unread-session');
    const later = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    setSessionActivity('unread-session', later);

    const items = [
      { id: 'read-session', lastActivity: sessionsDb.getSessionById('read-session')?.updated_at ?? null },
      { id: 'unread-session', lastActivity: sessionsDb.getSessionById('unread-session')?.updated_at ?? null },
      { id: 'never-read-session', lastActivity: new Date().toISOString() },
    ];

    const annotated = sessionReadService.attachUnread(userId, items, (item) => item.id);

    assert.equal(annotated.find((item) => item.id === 'read-session')?.hasUnread, false);
    assert.equal(annotated.find((item) => item.id === 'unread-session')?.hasUnread, true);
    assert.equal(annotated.find((item) => item.id === 'never-read-session')?.hasUnread, true);
  });
});

test('listUnreadSessions reports the unread sessions for the agent switcher', { concurrency: false }, async () => {
  await withIsolatedDatabase(() => {
    const user = userDb.createUser('reader', 'hash');
    const userId = Number(user.id);
    sessionsDb.createAppSession('read-session', 'claude', '/tmp/session-read-project');
    sessionsDb.createAppSession('unread-session', 'codex', '/tmp/session-read-project');
    sessionsDb.createAppSession('running-session', 'opencode', '/tmp/session-read-project');

    sessionReadService.markSessionRead(userId, 'read-session');
    sessionReadService.markSessionRead(userId, 'unread-session');
    const later = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    setSessionActivity('unread-session', later);
    setSessionActivity('running-session', later);

    const unread = sessionReadService.listUnreadSessions(userId, new Set(['running-session']));

    assert.deepEqual(unread, [{ sessionId: 'unread-session', provider: 'codex' }]);
  });
});

test('markSessionRead is a no-op for a session that no longer exists', { concurrency: false }, async () => {
  await withIsolatedDatabase(() => {
    const user = userDb.createUser('reader', 'hash');
    const userId = Number(user.id);

    sessionReadService.markSessionRead(userId, 'deleted-session');

    const rows = getConnection()
      .prepare('SELECT COUNT(*) AS count FROM session_read_states WHERE user_id = ?')
      .get(userId) as { count: number };
    assert.equal(rows.count, 0);
  });
});
