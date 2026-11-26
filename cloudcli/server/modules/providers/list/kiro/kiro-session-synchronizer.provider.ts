import { sessionsDb } from '@/modules/database/index.js';
import type { IProviderSessionSynchronizer } from '@/shared/interfaces.js';
import {
  KIRO_SESSIONS_ROOT,
  listKiroStoredSessions,
  readKiroSessionFromArtifact,
} from '@/modules/providers/list/kiro/kiro-session-files.js';

const PROVIDER = 'kiro';

/**
 * Session indexer for Kiro's local conversation stores.
 *
 * Kiro writes two layouts under `~/.kiro/sessions`:
 * - the CLI engine's `<session>.json` metadata plus `<session>.jsonl` transcript,
 * - the v3/KAS `<workspace-hash>/sess_<id>/session.json` + `messages.jsonl`.
 *
 * A row points `jsonl_path` at the transcript, so the UI keeps the correct
 * history file and a deleted transcript is pruned like every other provider.
 */
export class KiroSessionSynchronizer implements IProviderSessionSynchronizer {
  async synchronize(since?: Date): Promise<number> {
    const sinceMs = since?.getTime() ?? null;
    let processed = 0;

    for (const session of await listKiroStoredSessions()) {
      if (sinceMs !== null && session.updatedAt) {
        const updatedMs = Date.parse(session.updatedAt);
        if (Number.isFinite(updatedMs) && updatedMs < sinceMs) {
          continue;
        }
      }

      const appSessionId = sessionsDb.createSession(
        session.sessionId,
        PROVIDER,
        session.projectPath,
        session.name,
        session.updatedAt,
        session.updatedAt,
        session.jsonPath ?? null,
      );
      if (appSessionId) {
        processed += 1;
      }
    }

    return processed;
  }

  async synchronizeFile(filePath: string): Promise<string | null> {
    if (!filePath.startsWith(KIRO_SESSIONS_ROOT)) {
      return null;
    }

    const stored = await readKiroSessionFromArtifact(filePath);
    if (!stored) {
      return null;
    }

    return sessionsDb.createSession(
      stored.sessionId,
      PROVIDER,
      stored.projectPath,
      stored.name,
      stored.updatedAt,
      stored.updatedAt,
      stored.jsonPath ?? null,
    ) || null;
  }
}
