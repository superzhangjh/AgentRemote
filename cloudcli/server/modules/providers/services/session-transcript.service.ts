import fs from 'node:fs';

import { findStoredOpenCodeSessions } from '@/modules/providers/list/opencode/opencode-sessions.provider.js';

/** One session whose transcript availability is being resolved. */
export type SessionTranscriptCandidate = {
  sessionId: string;
  provider: string;
  /** Provider-native id; NULL while a brand-new session has not run yet. */
  providerSessionId: string | null;
  /** On-disk transcript for file-backed providers; NULL when it does not apply. */
  jsonlPath: string | null;
};

/**
 * Providers whose history is the `jsonl_path` file itself. OpenCode records are
 * checked through its SQLite stores instead; a provider whose store this cannot
 * read cheaply (Cursor) is never flagged, so the marker never lies.
 */
const FILE_BACKED_PROVIDERS = new Set(['claude', 'codex', 'gemini']);

/**
 * Transcript-availability service used by the Projects payload to mark a
 * sidebar session whose conversation can no longer be opened.
 *
 * This is a presence check, not a read: it never parses a transcript, so it
 * stays cheap enough to run for every project page. The sidebar relies on it to
 * tell "finished conversation" apart from "conversation whose history is gone".
 */
export const sessionTranscriptService = {
  /**
   * Resolves which of the given sessions no longer have a readable transcript.
   *
   * A session with no provider-native id yet is still pending its first run and
   * is never marked. File-backed providers are checked with one `existsSync`
   * each; OpenCode ids are resolved in one batch across every known store.
   */
  async findMissingTranscripts(
    candidates: readonly SessionTranscriptCandidate[],
  ): Promise<Set<string>> {
    const missing = new Set<string>();
    const openCodeIds: string[] = [];

    for (const candidate of candidates) {
      if (!candidate.providerSessionId) {
        continue;
      }

      if (candidate.provider === 'opencode') {
        openCodeIds.push(candidate.providerSessionId);
        continue;
      }

      if (
        FILE_BACKED_PROVIDERS.has(candidate.provider)
        && candidate.jsonlPath
        && !fs.existsSync(candidate.jsonlPath)
      ) {
        missing.add(candidate.sessionId);
      }
    }

    if (openCodeIds.length > 0) {
      const stored = await findStoredOpenCodeSessions(openCodeIds);
      for (const candidate of candidates) {
        if (
          candidate.provider === 'opencode'
          && candidate.providerSessionId
          && !stored.has(candidate.providerSessionId)
        ) {
          missing.add(candidate.sessionId);
        }
      }
    }

    return missing;
  },
};
