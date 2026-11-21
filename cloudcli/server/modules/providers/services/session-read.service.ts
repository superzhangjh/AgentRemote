import { sessionReadStatesDb, sessionsDb } from '@/modules/database/index.js';
import type { LLMProvider } from '@/shared/types.js';

/**
 * A session's last-activity instant, in the normalized ISO form the session
 * readers return. Kept narrow so callers can pass any object with the field
 * without adapting it first.
 */
type SessionActivityMarker = {
  lastActivity?: string | null;
};

/**
 * Is a session unread for one user?
 *
 * A session is unread when it has activity newer than the user's last read
 * marker. A missing marker means the user has never opened it, so any activity
 * counts; this is what makes a session created by a scheduled message or a
 * desktop client light up on the phone. A missing activity is never unread.
 * Both values are ISO-8601 strings, so parsing the instant is timezone-safe.
 */
export function isSessionUnread(
  lastActivity: string | null | undefined,
  lastReadAt: string | null | undefined,
): boolean {
  if (!lastReadAt) {
    return Boolean(lastActivity);
  }
  if (!lastActivity) {
    return false;
  }

  const activityMs = Date.parse(lastActivity);
  const readMs = Date.parse(lastReadAt);
  if (!Number.isFinite(activityMs) || !Number.isFinite(readMs)) {
    return false;
  }

  return activityMs > readMs;
}

/**
 * Read-state service used by Providers, the Projects payload, and the session
 * routes to keep the sidebar's unread dot consistent across cold starts and
 * devices.
 */
export const sessionReadService = {
  /**
   * Records that a user has seen one session as of now.
   *
   * The read instant is captured on the server, not sent by the client, so a
   * phone with a skewed clock cannot mark future activity as read. No-ops when
   * the session row no longer exists.
   */
  markSessionRead(userId: number, sessionId: string): void {
    sessionReadStatesDb.markRead(userId, sessionId, new Date().toISOString());
  },

  /**
   * Records one read instant for several sessions at once.
   *
   * Used by the sidebar's project-wide "mark all read" action, which resolves
   * the project's full session set on the server rather than only the rows the
   * client has paged in. Duplicate ids are collapsed before the write.
   */
  markSessionsRead(userId: number, sessionIds: readonly string[]): void {
    sessionReadStatesDb.markReadMany(
      userId,
      [...new Set(sessionIds)],
      new Date().toISOString(),
    );
  },

  /**
   * Copies `hasUnread` onto each item by comparing its activity to the user's
   * read markers. Returns new objects so React state comparisons stay by value;
   * IDs are collected first so one query covers the whole page.
   */
  attachUnread<T extends SessionActivityMarker>(
    userId: number,
    items: readonly T[],
    getSessionId: (item: T) => string,
  ): Array<T & { hasUnread: boolean }> {
    const readTimes = sessionReadStatesDb.getLastReadTimes(
      userId,
      items.map(getSessionId),
    );

    return items.map((item) => ({
      ...item,
      hasUnread: isSessionUnread(item.lastActivity, readTimes.get(getSessionId(item))),
    }));
  },

  /**
   * Lists every active session that has activity the user has not read.
   *
   * The sidebar's agent switcher keeps a green "finished unread" dot on each
   * agent tab, including agents whose project list is not currently loaded, so
   * this scans all active sessions rather than filtering by provider. The
   * running-sessions poll that consumes it already runs on a timer and on
   * resume, which is what makes a completion that landed while the app was
   * backgrounded light up as soon as the app returns. Archived sessions are
   * omitted, matching `getAllSessions`.
   *
   * `excludeSessionIds` carries the runs still in flight: a run's transcript is
   * newer than the read marker while it streams, so without this a working agent
   * would read as already finished. The green state means "finished", not
   * "changed".
   */
  listUnreadSessions(
    userId: number,
    excludeSessionIds: ReadonlySet<string> = new Set(),
  ): Array<{ sessionId: string; provider: LLMProvider }> {
    const sessions = sessionsDb.getAllSessions();
    const annotated = sessionReadService.attachUnread(
      userId,
      sessions.map((session) => ({
        sessionId: session.session_id,
        provider: session.provider as LLMProvider,
        lastActivity: session.updated_at ?? session.created_at,
      })),
      (item) => item.sessionId,
    );

    return annotated
      .filter((item) => item.hasUnread && !excludeSessionIds.has(item.sessionId))
      .map((item) => ({ sessionId: item.sessionId, provider: item.provider }));
  },
};
