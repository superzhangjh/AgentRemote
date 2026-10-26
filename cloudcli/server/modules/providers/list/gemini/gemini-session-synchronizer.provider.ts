import path from 'node:path';

import { sessionsDb } from '@/modules/database/index.js';
import type { IProviderSessionSynchronizer } from '@/shared/interfaces.js';
import {
  findFilesRecursivelyCreatedAfter,
  normalizeProviderTimestamp,
  normalizeSessionName,
  readFileTimestamps,
  readObjectRecord,
} from '@/shared/utils.js';

import {
  GEMINI_CHATS_DIR_NAME,
  GEMINI_SESSION_FILE_PREFIX,
  GEMINI_TMP_ROOT,
  loadGeminiConversation,
  readGeminiContentText,
  readGeminiSessionHeader,
  resolveGeminiProjectPath,
} from '@/modules/providers/list/gemini/gemini-session-files.js';

const PROVIDER = 'gemini';

type ParsedGeminiSession = {
  sessionId: string;
  projectPath: string;
  sessionName?: string;
  createdAt?: string;
  updatedAt?: string;
};

/** True when a transcript lives directly in a chat directory (not a subagent). */
function isMainSessionFile(filePath: string): boolean {
  return (
    path.basename(path.dirname(filePath)) === GEMINI_CHATS_DIR_NAME
    && path.basename(filePath).startsWith(GEMINI_SESSION_FILE_PREFIX)
  );
}

/** Reads the first user-authored line of a conversation. */
async function readFirstUserMessage(filePath: string): Promise<string | null> {
  const conversation = await loadGeminiConversation(filePath);
  if (!conversation) {
    return null;
  }
  for (const message of conversation.messages) {
    if (message.type !== 'user') {
      continue;
    }
    const text = readGeminiContentText(message.content)
      .replace(/<images_input>[\s\S]*?<\/images_input>/g, '')
      .replace(/<files_input>[\s\S]*?<\/files_input>/g, '')
      .trim();
    if (text && !text.startsWith('/') && !text.startsWith('?') && !text.startsWith('<session_context>')) {
      return text.split('\n')[0] ?? null;
    }
  }
  return null;
}

/**
 * Session indexer for Gemini CLI's `~/.gemini/tmp/<project>/chats` logs.
 */
export class GeminiSessionSynchronizer implements IProviderSessionSynchronizer {
  async synchronize(since?: Date): Promise<number> {
    const files = [
      ...await findFilesRecursivelyCreatedAfter(GEMINI_TMP_ROOT, '.jsonl', since ?? null),
      ...await findFilesRecursivelyCreatedAfter(GEMINI_TMP_ROOT, '.json', since ?? null),
    ];

    let processed = 0;
    for (const filePath of files) {
      if (!isMainSessionFile(filePath)) {
        continue;
      }
      const parsed = await this.processSessionFile(filePath);
      if (!parsed) {
        continue;
      }

      sessionsDb.createSession(
        parsed.sessionId,
        PROVIDER,
        parsed.projectPath,
        parsed.sessionName,
        parsed.createdAt,
        parsed.updatedAt,
        filePath,
      );
      processed += 1;
    }

    return processed;
  }

  async synchronizeFile(filePath: string): Promise<string | null> {
    if (!isMainSessionFile(filePath)) {
      return null;
    }
    const parsed = await this.processSessionFile(filePath);
    if (!parsed) {
      return null;
    }

    return sessionsDb.createSession(
      parsed.sessionId,
      PROVIDER,
      parsed.projectPath,
      parsed.sessionName,
      parsed.createdAt,
      parsed.updatedAt,
      filePath,
    );
  }

  /** Extracts the metadata and display name for one session log. */
  private async processSessionFile(filePath: string): Promise<ParsedGeminiSession | null> {
    const header = filePath.endsWith('.json')
      ? await readLegacyHeader(filePath)
      : await readGeminiSessionHeader(filePath);
    if (!header) {
      return null;
    }

    if (header.kind === 'subagent') {
      return null;
    }

    const sessionId = typeof header.sessionId === 'string' ? header.sessionId.trim() : '';
    if (!sessionId) {
      return null;
    }

    const projectDir = path.dirname(path.dirname(filePath));
    let projectPath = await resolveGeminiProjectPath(projectDir);
    if (!projectPath) {
      const directories = Array.isArray(header.directories) ? header.directories : [];
      projectPath = directories.find((entry): entry is string => typeof entry === 'string') ?? null;
    }
    if (!projectPath) {
      // Without a workspace the session cannot be grouped in the sidebar.
      return null;
    }

    const summary = typeof header.summary === 'string' ? header.summary.trim() : '';
    const sessionName = normalizeSessionName(
      summary || (await readFirstUserMessage(filePath)) || undefined,
      'Untitled Gemini Session',
    );

    const fileTimestamps = await readFileTimestamps(filePath);
    return {
      sessionId,
      projectPath,
      sessionName,
      createdAt: typeof header.startTime === 'string'
        ? normalizeProviderTimestamp(header.startTime)
        : fileTimestamps.createdAt,
      updatedAt: typeof header.lastUpdated === 'string'
        ? normalizeProviderTimestamp(header.lastUpdated)
        : fileTimestamps.updatedAt,
    };
  }
}

/** Reads metadata from a legacy single-document session file. */
async function readLegacyHeader(filePath: string): Promise<Record<string, unknown> | null> {
  const conversation = await loadGeminiConversation(filePath);
  if (!conversation) {
    return null;
  }
  return readObjectRecord(conversation);
}
