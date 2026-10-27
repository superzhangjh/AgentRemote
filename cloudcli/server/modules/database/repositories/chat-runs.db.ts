import { getConnection } from '@/modules/database/connection.js';

/** One interrupted provider turn, persisted while it was running. */
export type ChatRunRow = {
  session_id: string;
  user_id: number | null;
  provider: string;
  content: string;
  options: string;
  resume_attempts: number;
  status: string;
  started_at: string;
  updated_at: string;
};

const COLUMNS =
  'session_id, user_id, provider, content, options, resume_attempts, status, started_at, updated_at';

export const chatRunsDb = {
  /**
   * Records (or refreshes) the turn currently running for a session.
   *
   * Written on every send that can be resumed, so a crash leaves exactly one
   * row per in-flight session. `ON CONFLICT` deliberately leaves
   * `resume_attempts` and `started_at` alone: a resume starts a fresh run for
   * the same turn and must not reset the retry budget.
   */
  upsertRunning(input: {
    sessionId: string;
    userId: number | null;
    provider: string;
    content: string;
    options: unknown;
  }): void {
    getConnection()
      .prepare(
        `INSERT INTO chat_runs (session_id, user_id, provider, content, options, status, updated_at)
         VALUES (?, ?, ?, ?, ?, 'running', CURRENT_TIMESTAMP)
         ON CONFLICT(session_id) DO UPDATE SET
           user_id = excluded.user_id,
           provider = excluded.provider,
           content = excluded.content,
           options = excluded.options,
           status = 'running',
           updated_at = CURRENT_TIMESTAMP`
      )
      .run(
        input.sessionId,
        input.userId,
        input.provider,
        input.content,
        JSON.stringify(input.options ?? {}),
      );
  },

  /** Removes a run once it has settled (completed, aborted, or given up). */
  delete(sessionId: string): void {
    getConnection().prepare('DELETE FROM chat_runs WHERE session_id = ?').run(sessionId);
  },

  /** Every row left behind by a restart, oldest first. */
  listInterrupted(): ChatRunRow[] {
    return getConnection()
      .prepare(
        `SELECT ${COLUMNS} FROM chat_runs WHERE status = 'running' ORDER BY datetime(started_at) ASC`
      )
      .all() as ChatRunRow[];
  },

  /**
   * Counts one resume attempt for a session and returns the new total.
   *
   * The startup recovery uses the count as a crash-loop guard: after too many
   * failed resumes it stops trying instead of taking the server down with it.
   */
  markResumeAttempt(sessionId: string): number {
    const db = getConnection();
    db.prepare(
      'UPDATE chat_runs SET resume_attempts = resume_attempts + 1, updated_at = CURRENT_TIMESTAMP WHERE session_id = ?'
    ).run(sessionId);
    const row = db
      .prepare('SELECT resume_attempts FROM chat_runs WHERE session_id = ?')
      .get(sessionId) as { resume_attempts: number } | undefined;
    return row?.resume_attempts ?? 0;
  },
};
