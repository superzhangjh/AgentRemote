import path from 'node:path';

import { projectsDb, sessionsDb } from '@/modules/database/index.js';
import { credentialProfilesService } from '@/modules/providers/index.js';
import { generateDisplayName } from '@/modules/projects/index.js';
import { connectedClients, WS_OPEN_STATE } from '@/modules/websocket/services/websocket-state.service.js';
import type { SessionUpsertedEvent } from '@/shared/types.js';

/**
 * The single producer of the `session_upserted` delta.
 *
 * The event carries everything a sidebar needs to upsert a session in place
 * (its summary plus the owning project's metadata), so clients never refetch
 * the whole project list because one transcript changed on disk.
 *
 * It used to be built in two places — the on-disk sessions watcher and the
 * chat run registry — and only the registry's copy set `providerSessionId`.
 * That field is how the client notices a row it is showing has been merged
 * into its canonical app-session row, so a merge announced by any other path
 * left a stale duplicate in the sidebar. One builder, one shape.
 */
async function buildSessionUpsertedEvent(
  sessionIdOrProviderSessionId: string,
  reason?: SessionUpsertedEvent['reason'],
): Promise<SessionUpsertedEvent | null> {
  // Synchronizers return the app id from createSession. Resolve that first:
  // another provider may happen to use this same string as its native id.
  const row = sessionsDb.getSessionById(sessionIdOrProviderSessionId)
    ?? sessionsDb.getSessionByProviderSessionId(sessionIdOrProviderSessionId);
  if (!row || row.isArchived) {
    return null;
  }

  // Worker execution sessions are internal to a task; announcing them would put
  // a hidden delegate in the sidebar. The task/worker UI reads them from the
  // task view instead.
  if (row.role === 'worker') {
    return null;
  }

  const projectPath = row.project_path;
  if (projectPath && projectsDb.isProjectPathDeleted(projectPath)) {
    // A permanently deleted project must stay out of the sidebar even if a
    // provider re-indexes one of its transcripts before the next list fetch.
    return null;
  }
  const project = projectPath ? projectsDb.getProjectPath(projectPath) : null;
  if (project?.isArchived) {
    // Archiving hides the whole project. A live transcript update inside it
    // must not put the project back into the sidebar before the next list fetch.
    return null;
  }
  const displayName = project?.custom_project_name?.trim()
    ? project.custom_project_name
    : await generateDisplayName(path.basename(projectPath ?? '') || (projectPath ?? ''), projectPath);

  return {
    kind: 'session_upserted',
    sessionId: row.session_id,
    providerSessionId: row.provider_session_id ?? null,
    // The column is a plain TEXT and typed as `string` on the row, but only
    // provider adapters ever write it.
    provider: row.provider as SessionUpsertedEvent['provider'],
    session: {
      id: row.session_id,
      summary: row.custom_name || '',
      messageCount: 0,
      lastActivity: row.updated_at ?? row.created_at ?? new Date().toISOString(),
    },
    project: project
      ? {
        projectId: project.project_id,
        path: project.project_path,
        fullPath: project.project_path,
        displayName,
        isStarred: Boolean(project.isStarred),
      }
      : null,
    ...(reason ? { reason } : {}),
    timestamp: new Date().toISOString(),
  };
}

function sendToConnectedClients(events: SessionUpsertedEvent[]): void {
  if (events.length === 0) {
    return;
  }

  connectedClients.forEach((client) => {
    if (client.readyState === WS_OPEN_STATE) {
      for (const event of events) {
        if (credentialProfilesService.canAccessSession(client.userId ?? null, event.sessionId)) {
          client.send(JSON.stringify(event));
        }
      }
    }
  });
}

/**
 * Announces one session. Used by the chat run registry when a run reports its
 * provider-native id, and by the session rename flow, which passes
 * `reason: 'rename'` so clients treat it as a title-only change.
 */
export async function broadcastSessionUpserted(
  sessionIdOrProviderSessionId: string,
  reason?: SessionUpsertedEvent['reason'],
): Promise<void> {
  const event = await buildSessionUpsertedEvent(sessionIdOrProviderSessionId, reason);
  if (event) {
    sendToConnectedClients([event]);
  }
}

/**
 * Announces a batch of sessions. Used by the providers module's sessions
 * watcher, whose debounced flush can carry dozens of ids at once — the client
 * set is walked once for the whole batch rather than once per session.
 */
export async function broadcastSessionUpsertedBatch(
  sessionIds: Iterable<string>,
  reason?: SessionUpsertedEvent['reason'],
): Promise<void> {
  const events: SessionUpsertedEvent[] = [];
  for (const sessionId of sessionIds) {
    const event = await buildSessionUpsertedEvent(sessionId, reason);
    if (event) {
      events.push(event);
    }
  }

  sendToConnectedClients(events);
}

/** @internal Exported for the broadcast tests, which assert the payload shape directly. */
export { buildSessionUpsertedEvent };
