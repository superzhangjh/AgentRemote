import { getConnection } from '@/modules/database/connection.js';

/**
 * Per-user read marker for one session.
 *
 * `last_read_at` is the ISO-8601 UTC instant the user last had the session
 * open. A session is unread when its `updated_at` is newer than this value; the
 * providers module compares the two and the projects payload exposes the
 * result as `hasUnread`.
 */
type SessionReadStateRow = {
  session_id: string;
  last_read_at: string;
};

export const sessionReadStatesDb = {
  /**
   * Records that a user has seen everything in one session up to now.
   *
   * `INSERT ... SELECT` skips ids with no `sessions` row instead of tripping the
   * foreign key — a mark-read can race a deletion on another client, and that
   * must be a no-op rather than a 500. `last_read_at` is written as an ISO
   * string by the caller so it is directly comparable to the normalized
   * `updated_at` the session readers return.
   */
  markRead(userId: number, sessionId: string, readAt: string): void {
    getConnection()
      .prepare(
        `INSERT INTO session_read_states (user_id, session_id, last_read_at)
         SELECT ?, session_id, ? FROM sessions WHERE session_id = ?
         ON CONFLICT(user_id, session_id) DO UPDATE SET last_read_at = excluded.last_read_at`
      )
      .run(userId, readAt, sessionId);
  },

  /**
   * Records one read instant for several sessions at once.
   *
   * Used by project-wide "mark all read": a project may hold more sessions than
   * the sidebar has paged in, so the caller resolves ids from the database
   * rather than from the rows the client happens to render. Ids without a
   * `sessions` row are skipped by the `INSERT ... SELECT`, matching the
   * single-session path.
   */
  markReadMany(userId: number, sessionIds: readonly string[], readAt: string): void {
    if (sessionIds.length === 0) {
      return;
    }

    const placeholders = sessionIds.map(() => '?').join(', ');
    getConnection()
      .prepare(
        `INSERT INTO session_read_states (user_id, session_id, last_read_at)
         SELECT ?, session_id, ? FROM sessions WHERE session_id IN (${placeholders})
         ON CONFLICT(user_id, session_id) DO UPDATE SET last_read_at = excluded.last_read_at`
      )
      .run(userId, readAt, ...sessionIds);
  },

  /**
   * Returns the last-read instant for each requested session, keyed by id.
   *
   * Sessions the user has never read are absent from the map; callers treat a
   * missing entry as unread. An empty `sessionIds` list short-circuits so the
   * query is never built without a value to filter on.
   */
  getLastReadTimes(userId: number, sessionIds: readonly string[]): Map<string, string> {
    const result = new Map<string, string>();
    if (sessionIds.length === 0) {
      return result;
    }

    const placeholders = sessionIds.map(() => '?').join(', ');
    const rows = getConnection()
      .prepare(
        `SELECT session_id, last_read_at FROM session_read_states
         WHERE user_id = ? AND session_id IN (${placeholders})`
      )
      .all(userId, ...sessionIds) as SessionReadStateRow[];

    for (const row of rows) {
      result.set(row.session_id, row.last_read_at);
    }
    return result;
  },
};
