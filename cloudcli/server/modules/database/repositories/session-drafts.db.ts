import { getConnection } from '@/modules/database/connection.js';

/**
 * One chat scope's unsent state: the text still in the composer, plus the
 * message queued behind an in-flight turn. Both are optional — a scope can
 * hold only a draft, only a queued message, or both.
 */
export type SessionDraftRecord = {
  scope: string;
  text: string;
  queuedMessage: unknown | null;
  updatedAt: string;
};

type DraftRow = {
  draft_scope: string;
  draft_text: string;
  queued_message: string | null;
  updated_at: string;
};

/** A server-owned queued turn together with the exact stored value used to claim it once. */
export type QueuedSessionMessageRecord = {
  userId: number;
  sessionId: string;
  /** The oldest queued turn, which is the one this claim will send. */
  queuedMessage: unknown;
  /** Every queued turn at listing time, oldest first; the rest stay queued. */
  queuedMessages: unknown[];
  claimToken: string;
};

type QueuedMessageRow = {
  user_id: number;
  draft_scope: string;
  queued_message: string;
};

/** A queued message that no longer parses is treated as absent, not fatal. */
function parseQueuedMessage(raw: string | null): unknown | null {
  if (!raw) {
    return null;
  }

  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return null;
  }
}

/**
 * Reads the stored queue as an oldest-first list.
 *
 * Clients stored a single object before a session could queue several turns;
 * accepting both shapes keeps an old pending queue dispatchable instead of
 * stranding it.
 */
function normalizeQueuedMessages(value: unknown): unknown[] {
  if (Array.isArray(value)) {
    return value;
  }
  return value && typeof value === 'object' ? [value] : [];
}

function toRecord(row: DraftRow): SessionDraftRecord {
  return {
    scope: row.draft_scope,
    text: row.draft_text,
    queuedMessage: parseQueuedMessage(row.queued_message),
    updatedAt: row.updated_at,
  };
}

export const sessionDraftsDb = {
  /**
   * Returns every draft the user has, newest first.
   *
   * The client pulls the whole set once per load: drafts are short strings, and
   * having them all up front means switching sessions restores a draft written
   * on another device without a round trip.
   */
  getDrafts(userId: number): SessionDraftRecord[] {
    const db = getConnection();
    const rows = db
      .prepare(
        `SELECT draft_scope, draft_text, queued_message, updated_at
         FROM session_drafts
         WHERE user_id = ?
         ORDER BY datetime(updated_at) DESC`
      )
      .all(userId) as DraftRow[];

    return rows.map(toRecord);
  },

  /** Lists persisted queued turns whose scopes are real chat sessions. */
  listQueuedMessages(): QueuedSessionMessageRecord[] {
    const rows = getConnection()
      .prepare(
        `SELECT drafts.user_id, drafts.draft_scope, drafts.queued_message
         FROM session_drafts AS drafts
         INNER JOIN sessions ON sessions.session_id = drafts.draft_scope
         WHERE drafts.queued_message IS NOT NULL`
      )
      .all() as QueuedMessageRow[];

    return rows.flatMap((row) => {
      const queuedMessages = normalizeQueuedMessages(parseQueuedMessage(row.queued_message));
      return queuedMessages.length > 0
        ? [{
            userId: row.user_id,
            sessionId: row.draft_scope,
            queuedMessage: queuedMessages[0],
            queuedMessages,
            claimToken: row.queued_message,
          }]
        : [];
    });
  },

  /**
   * Atomically consumes the oldest queued turn, leaving the rest in place.
   *
   * The exact stored value is the claim token, so an edit or a newly queued
   * turn between listing and claiming makes the update miss and the message is
   * not sent twice.
   */
  claimQueuedMessage(candidate: QueuedSessionMessageRecord): boolean {
    const remaining = candidate.queuedMessages.slice(1);
    const result = getConnection()
      .prepare(
        `UPDATE session_drafts
         SET queued_message = ?, updated_at = CURRENT_TIMESTAMP
         WHERE user_id = ? AND draft_scope = ? AND queued_message = ?`
      )
      .run(
        remaining.length > 0 ? JSON.stringify(remaining) : null,
        candidate.userId,
        candidate.sessionId,
        candidate.claimToken,
      );
    return result.changes > 0;
  },

  /** Restores a claim lost to the narrow race where another run starts first. */
  restoreQueuedMessage(candidate: QueuedSessionMessageRecord): void {
    const db = getConnection();
    const row = db
      .prepare(
        `SELECT draft_text, queued_message
         FROM session_drafts
         WHERE user_id = ? AND draft_scope = ?`
      )
      .get(candidate.userId, candidate.sessionId) as { draft_text: string; queued_message: string | null } | undefined;

    // A new turn may have been queued while the claimed one was being started;
    // put the claimed one back at the front so nothing is lost or reordered.
    const current = normalizeQueuedMessages(parseQueuedMessage(row?.queued_message ?? null));
    const restored = [candidate.queuedMessage, ...current];

    db.prepare(
      `INSERT INTO session_drafts (user_id, draft_scope, draft_text, queued_message, updated_at)
       VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP)
       ON CONFLICT(user_id, draft_scope) DO UPDATE SET
         queued_message = excluded.queued_message,
         updated_at = CURRENT_TIMESTAMP`
    ).run(
      candidate.userId,
      candidate.sessionId,
      row?.draft_text ?? '',
      JSON.stringify(restored),
    );
  },

  /** Removes the placeholder row left after its last queued turn is claimed. */
  deleteEmptyDraft(userId: number, scope: string): void {
    getConnection()
      .prepare(
        `DELETE FROM session_drafts
         WHERE user_id = ? AND draft_scope = ? AND draft_text = '' AND queued_message IS NULL`
      )
      .run(userId, scope);
  },

  /**
   * Writes one scope's draft, or deletes the row when nothing is left to keep.
   *
   * Deleting on empty is what stops the table growing a permanent row for every
   * session the user ever opened and typed a character into.
   */
  saveDraft(
    userId: number,
    scope: string,
    draft: { text: string; queuedMessage: unknown | null }
  ): void {
    const db = getConnection();

    if (!draft.text && draft.queuedMessage === null) {
      db.prepare('DELETE FROM session_drafts WHERE user_id = ? AND draft_scope = ?')
        .run(userId, scope);
      return;
    }

    db.prepare(
      `INSERT INTO session_drafts (user_id, draft_scope, draft_text, queued_message, updated_at)
       VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP)
       ON CONFLICT(user_id, draft_scope) DO UPDATE SET
         draft_text = excluded.draft_text,
         queued_message = excluded.queued_message,
         updated_at = CURRENT_TIMESTAMP`
    ).run(
      userId,
      scope,
      draft.text,
      draft.queuedMessage === null ? null : JSON.stringify(draft.queuedMessage)
    );
  },

  deleteDraft(userId: number, scope: string): void {
    const db = getConnection();
    db.prepare('DELETE FROM session_drafts WHERE user_id = ? AND draft_scope = ?')
      .run(userId, scope);
  },
};
