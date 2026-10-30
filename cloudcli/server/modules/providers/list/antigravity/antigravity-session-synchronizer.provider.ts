import fs from 'node:fs';
import path from 'node:path';

import { sessionsDb } from '@/modules/database/index.js';
import type { IProviderSessionSynchronizer } from '@/shared/interfaces.js';
import { normalizeProviderTimestamp, normalizeSessionName } from '@/shared/utils.js';
import {
  antigravityHomeDir,
  decodeFileUri,
  readAllConversationSummaries,
  readAntigravitySessionModel,
} from '@/modules/providers/list/antigravity/antigravity-client.js';

const PROVIDER = 'antigravity';
const SUMMARIES_DB = 'conversation_summaries.db';

/** Parses Antigravity's SQLite timestamp format, tolerating empty rows. */
function toIsoTimestamp(value: string | null | undefined): string | undefined {
  if (!value) {
    return undefined;
  }
  const parsed = Date.parse(value.includes('T') ? value : value.replace(' ', 'T'));
  return Number.isFinite(parsed) ? normalizeProviderTimestamp(parsed) : undefined;
}

/** Workspace a conversation belongs to, from its first `file://` URI. */
function readWorkspacePath(workspaceUris: string[]): string | null {
  for (const uri of workspaceUris) {
    const decoded = decodeFileUri(uri);
    if (decoded) {
      return decoded;
    }
  }
  return null;
}

/**
 * Session indexer for Antigravity's conversation summaries.
 *
 * Antigravity updates `conversation_summaries.db` for every turn, so one read
 * of that table is enough to index both new sessions and renamed ones. The
 * actual transcript stays inside the app and is read on demand by the sessions
 * adapter.
 */
export class AntigravitySessionSynchronizer implements IProviderSessionSynchronizer {
  async synchronize(_since?: Date): Promise<number> {
    // The summaries table is a small SQLite index, not a directory of
    // transcripts. Reading it in full guarantees that conversations created
    // before this provider was installed are backfilled on the first scan.
    let processed = 0;

    for (const summary of readAllConversationSummaries()) {
      const updatedAt = toIsoTimestamp(summary.lastModifiedTime);
      const workspacePath = readWorkspacePath(summary.workspaceUris);
      if (!workspacePath) {
        continue;
      }

      const createdAt = toIsoTimestamp(summary.lastUserInputTime) ?? updatedAt;
      const transcriptPath = path.join(
        antigravityHomeDir(),
        'brain',
        summary.conversationId,
        '.system_generated',
        'logs',
        'transcript.jsonl',
      );
      const jsonlPath = fs.existsSync(transcriptPath) ? transcriptPath : null;

      const sessionId = sessionsDb.createSession(
        summary.conversationId,
        PROVIDER,
        workspacePath,
        normalizeSessionName(summary.title, 'Untitled Antigravity Session'),
        createdAt,
        updatedAt,
        jsonlPath,
      );

      const model = readAntigravitySessionModel(summary.conversationId);
      if (model) {
        sessionsDb.setSessionModel(sessionId, model);
      }
      processed += 1;
    }

    return processed;
  }

  /**
   * Re-indexes after a summaries database write and reports the conversation
   * that most recently changed, so the watcher can refresh that sidebar row.
   */
  async synchronizeFile(filePath: string): Promise<string | null> {
    if (![SUMMARIES_DB, `${SUMMARIES_DB}-wal`].includes(path.basename(filePath))) {
      return null;
    }

    await this.synchronize();
    return readAllConversationSummaries()[0]?.conversationId ?? null;
  }
}
