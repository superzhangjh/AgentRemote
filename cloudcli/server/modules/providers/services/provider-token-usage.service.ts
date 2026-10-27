import fsSync, { type Dirent } from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { sessionsDb } from '@/modules/database/index.js';
import { readOpenCodeSessionInfo } from '@/modules/providers/list/opencode/opencode-server.js';
import { OpenCodeSessionsProvider } from '@/modules/providers/list/opencode/opencode-sessions.provider.js';
import { OpenCodeProviderModels } from '@/modules/providers/list/opencode/opencode-models.provider.js';
import { loadGeminiConversation, findGeminiSessionFile } from '@/modules/providers/list/gemini/gemini-session-files.js';
import { AntigravitySessionsProvider } from '@/modules/providers/list/antigravity/antigravity-sessions.provider.js';
import type { AnyRecord } from '@/shared/types.js';
import { AppError, readObjectRecord, readOpenCodeModelValue } from '@/shared/utils.js';

type SessionRow = NonNullable<ReturnType<typeof sessionsDb.getSessionById>>;

type FileTail = {
  content: string;
  /** True when `content` is the whole file, not just its trailing bytes. */
  isComplete: boolean;
};

type ProviderTokenUsageServiceDependencies = {
  getSessionById: (sessionId: string) => SessionRow | null | undefined;
  getHomeDirectory: () => string;
  /** Reads one OpenCode session's usage through the server SDK. */
  readOpenCodeUsage: (providerSessionId: string, directory: string | undefined) => Promise<TokenUsageResult>;
  fileExists: (filePath: string) => boolean;
  readDirectory: (directoryPath: string) => Promise<Dirent[]>;
  readTextFile: (filePath: string) => Promise<string>;
  readTextFileTail: (filePath: string, maxBytes: number) => Promise<FileTail>;
  getClaudeContextWindow: () => string | undefined;
  isProviderSessionSuperseded: (providerSessionId: string, provider: string) => boolean;
};

type TokenUsageResult = {
  used: number;
  /** Recent OpenCode request's context occupancy; used remains cumulative for cost consumers. */
  contextUsed?: number;
  total?: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
  cacheCreationTokens?: number;
  cacheTokens?: number;
  breakdown: {
    input: number;
    output: number;
  };
  unsupported?: boolean;
  message?: string;
};

/**
 * Live per-session token snapshots captured from run events.
 *
 * Both the OpenCode and Codex runtimes already stream a `token_budget` status
 * during a turn, so the newest usage is known the moment it changes. Caching it
 * here lets the task cost and role detail read usage cheaply instead of calling
 * the provider (OpenCode HTTP / Codex transcript read) on every poll.
 */
type LiveTokenUsage = { used: number; contextUsed?: number; total: number | null; inputTokens: number; outputTokens: number; at: number };

const liveTokenUsage = new Map<string, LiveTokenUsage>();
const LIVE_TOKEN_USAGE_TTL_MS = 15 * 60 * 1000;
const LIVE_TOKEN_USAGE_MAX_ENTRIES = 2_000;

/** Records the newest live usage a run streamed for one app session. */
export function recordLiveTokenUsage(sessionId: string, usage: { used: number; contextUsed?: number; total?: number | null; inputTokens?: number; outputTokens?: number }): void {
  if (!sessionId || !Number.isFinite(usage.used)) {
    return;
  }

  liveTokenUsage.set(sessionId, {
    used: usage.used,
    ...(typeof usage.contextUsed === 'number' && Number.isFinite(usage.contextUsed) ? { contextUsed: usage.contextUsed } : {}),
    total: typeof usage.total === 'number' && Number.isFinite(usage.total) ? usage.total : null,
    inputTokens: Number.isFinite(usage.inputTokens) ? Number(usage.inputTokens) : 0,
    outputTokens: Number.isFinite(usage.outputTokens) ? Number(usage.outputTokens) : 0,
    at: Date.now(),
  });
  if (liveTokenUsage.size > LIVE_TOKEN_USAGE_MAX_ENTRIES) {
    // Evict the oldest snapshots so a long-lived server stays bounded.
    const oldest = [...liveTokenUsage.entries()].sort((a, b) => a[1].at - b[1].at);
    for (const [key] of oldest.slice(0, liveTokenUsage.size - LIVE_TOKEN_USAGE_MAX_ENTRIES)) {
      liveTokenUsage.delete(key);
    }
  }
}

/** Newest live usage for a session, or null when it is missing or stale. */
export function readLiveTokenUsage(sessionId: string): LiveTokenUsage | null {
  const entry = liveTokenUsage.get(sessionId);
  if (!entry) {
    return null;
  }
  if (Date.now() - entry.at > LIVE_TOKEN_USAGE_TTL_MS) {
    liveTokenUsage.delete(sessionId);
    return null;
  }
  return entry;
}

/**
 * Both JSONL usage readers below only need the newest usage row, which sits at
 * or near the end of the transcript. Reading just this much of the tail keeps
 * a session-open usage lookup O(1) in the transcript's size; the rare tail
 * with no usage row at all falls back to the full read.
 */
const TOKEN_USAGE_TAIL_BYTES = 4 * 1024 * 1024;

const defaultDependencies: ProviderTokenUsageServiceDependencies = {
  getSessionById: (sessionId) => sessionsDb.getSessionById(sessionId),
  getHomeDirectory: () => os.homedir(),
  readOpenCodeUsage: readOpenCodeTokenUsage,
  fileExists: (filePath) => fsSync.existsSync(filePath),
  readDirectory: (directoryPath) => fsp.readdir(directoryPath, { withFileTypes: true }),
  readTextFile: (filePath) => fsp.readFile(filePath, 'utf8'),
  readTextFileTail: async (filePath, maxBytes) => {
    const handle = await fsp.open(filePath, 'r');
    try {
      const { size } = await handle.stat();
      if (size <= maxBytes) {
        return { content: await handle.readFile({ encoding: 'utf8' }), isComplete: true };
      }

      const buffer = Buffer.alloc(maxBytes);
      await handle.read(buffer, 0, maxBytes, size - maxBytes);
      const content = buffer.toString('utf8');
      // The window almost never starts on a row boundary; dropping everything
      // up to the first newline discards the partial row (and any split
      // multi-byte character with it).
      const firstNewline = content.indexOf('\n');
      return {
        content: firstNewline === -1 ? '' : content.slice(firstNewline + 1),
        isComplete: false,
      };
    } finally {
      await handle.close();
    }
  },
  getClaudeContextWindow: () => process.env.CONTEXT_WINDOW,
  isProviderSessionSuperseded: (providerSessionId, provider) =>
    sessionsDb.isProviderSessionSuperseded(providerSessionId, provider),
};

function readUsageNumber(value: unknown): number {
  const parsedValue = Number(value);
  return Number.isFinite(parsedValue) ? parsedValue : 0;
}

async function findCodexSessionFile(
  directoryPath: string,
  providerSessionId: string,
  dependencies: ProviderTokenUsageServiceDependencies,
): Promise<string | null> {
  let entries: Dirent[];
  try {
    entries = await dependencies.readDirectory(directoryPath);
  } catch {
    // Codex session folders are date-partitioned and can disappear while a
    // cleanup is running. An unreadable branch is simply not a match.
    return null;
  }

  for (const entry of entries) {
    const entryPath = path.join(directoryPath, entry.name);
    if (entry.isDirectory()) {
      const nestedMatch = await findCodexSessionFile(entryPath, providerSessionId, dependencies);
      if (nestedMatch) {
        return nestedMatch;
      }
      continue;
    }

    if (entry.name.includes(providerSessionId) && entry.name.endsWith('.jsonl')) {
      return entryPath;
    }
  }

  return null;
}

/** Newest `token_count` snapshot in the given JSONL text, or null when it has none. */
function findCodexTokenUsage(fileContent: string): TokenUsageResult | null {
  const lines = fileContent.trim().split('\n');

  for (let index = lines.length - 1; index >= 0; index -= 1) {
    try {
      const entry = JSON.parse(lines[index]) as AnyRecord;
      const tokenInfo = entry.type === 'event_msg' && entry.payload?.type === 'token_count'
        ? entry.payload.info
        : null;
      if (!tokenInfo) {
        continue;
      }

      let inputTokens = 0;
      let outputTokens = 0;
      let totalTokens = 0;
      if (tokenInfo.total_token_usage) {
        inputTokens = readUsageNumber(tokenInfo.total_token_usage.input_tokens);
        outputTokens = readUsageNumber(tokenInfo.total_token_usage.output_tokens);
        totalTokens = readUsageNumber(tokenInfo.total_token_usage.total_tokens)
          || inputTokens + outputTokens;
      }
      return {
        used: totalTokens,
        total: readUsageNumber(tokenInfo.model_context_window) || 200_000,
        inputTokens,
        outputTokens,
        breakdown: { input: inputTokens, output: outputTokens },
      };
    } catch {
      // A provider may be writing the last JSONL line while this read happens.
    }
  }

  return null;
}

/**
 * Latest context-window usage from a Gemini session log.
 *
 * Gemini stores one usage block per model call, so the newest assistant row is
 * the current prompt size. Summing rows would count the same cached prefix once
 * per turn, exactly like Claude's transcript.
 */
export function summarizeGeminiTokenUsage(
  conversation: { messages: Array<Record<string, unknown>> } | null,
  contextWindow = 1_000_000,
): TokenUsageResult {
  const empty = {
    used: 0,
    total: contextWindow,
    inputTokens: 0,
    outputTokens: 0,
    breakdown: { input: 0, output: 0 },
  };
  if (!conversation) {
    return empty;
  }

  for (let index = conversation.messages.length - 1; index >= 0; index -= 1) {
    const message = conversation.messages[index];
    if (message?.type !== 'gemini' || !message.tokens || typeof message.tokens !== 'object') {
      continue;
    }
    const tokens = message.tokens as Record<string, unknown>;
    const inputTokens = readUsageNumber(tokens.input);
    const outputTokens = readUsageNumber(tokens.output);
    const cachedTokens = readUsageNumber(tokens.cached);
    if (inputTokens === 0 && outputTokens === 0) {
      continue;
    }
    return {
      used: inputTokens + outputTokens,
      total: contextWindow,
      inputTokens,
      outputTokens,
      cacheReadTokens: cachedTokens,
      cacheTokens: cachedTokens,
      breakdown: { input: inputTokens, output: outputTokens },
    };
  }

  return empty;
}

function emptyCodexTokenUsage(): TokenUsageResult {
  return {
    used: 0,
    total: 200_000,
    inputTokens: 0,
    outputTokens: 0,
    breakdown: { input: 0, output: 0 },
  };
}

/**
 * Latest context-window usage from a Claude transcript's already-parsed rows.
 *
 * Exported because the session-messages reader hands the same usage back on
 * every history page, the way the Codex and OpenCode readers do. Without that,
 * a Claude session's counter only moved when the session was reselected, and
 * the store's "this provider reports no usage" path overwrote it with zero.
 *
 * Reads the newest assistant turn only: `input_tokens + cache_read +
 * cache_creation` is that one request's whole prompt, i.e. what the context
 * window currently holds. Summing turns would count the same cached prefix
 * once per turn.
 */
export function summarizeClaudeTokenUsage(
  entries: AnyRecord[],
  configuredContextWindow: string | undefined = process.env.CONTEXT_WINDOW,
): TokenUsageResult {
  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadTokens = 0;
  let cacheCreationTokens = 0;

  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index];
    // A subagent's turns report the subagent's context window, not this
    // conversation's; reading one makes the counter drop to the subagent's
    // number and bounce back on the next main-thread turn.
    if (entry?.isSidechain === true) {
      continue;
    }

    const usage = entry?.type === 'assistant' ? entry.message?.usage : null;
    if (!usage) {
      continue;
    }

    const directInputTokens = readUsageNumber(usage.input_tokens ?? usage.inputTokens);
    const rowCacheReadTokens = readUsageNumber(
      usage.cache_read_input_tokens ?? usage.cacheReadInputTokens ?? usage.cacheReadTokens,
    );
    const rowCacheCreationTokens = readUsageNumber(
      usage.cache_creation_input_tokens
        ?? usage.cacheCreationInputTokens
        ?? usage.cacheCreationTokens,
    );
    const rowInputTokens = directInputTokens + rowCacheReadTokens + rowCacheCreationTokens;
    const rowOutputTokens = readUsageNumber(usage.output_tokens ?? usage.outputTokens);

    // `<synthetic>` rows — interrupts, API errors, "No response requested" —
    // are written with an all-zero usage block rather than none at all. They
    // never carried a prompt, so treating one as the newest turn zeroed a
    // counter that a live event had just set correctly.
    if (rowInputTokens === 0 && rowOutputTokens === 0) {
      continue;
    }

    cacheReadTokens = rowCacheReadTokens;
    cacheCreationTokens = rowCacheCreationTokens;
    inputTokens = rowInputTokens;
    outputTokens = rowOutputTokens;
    break;
  }

  const parsedContextWindow = Number.parseInt(configuredContextWindow ?? '', 10);
  const contextWindow = Number.isFinite(parsedContextWindow) ? parsedContextWindow : 160_000;
  const cacheTokens = cacheReadTokens + cacheCreationTokens;

  return {
    used: inputTokens + outputTokens,
    total: contextWindow,
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheCreationTokens,
    cacheTokens,
    breakdown: { input: inputTokens, output: outputTokens },
  };
}

function parseClaudeUsageEntries(fileContent: string): AnyRecord[] {
  const entries: AnyRecord[] = [];
  for (const line of fileContent.trim().split('\n')) {
    try {
      entries.push(JSON.parse(line) as AnyRecord);
    } catch {
      // Skip malformed lines without discarding usage from earlier messages.
    }
  }
  return entries;
}

function claudeEntriesHaveUsage(entries: AnyRecord[]): boolean {
  return entries.some((entry) => entry?.type === 'assistant' && entry.message?.usage);
}

/**
 * Reads one OpenCode session's token counters through the server SDK.
 *
 * The server's session record carries the same aggregate counters the CLI used
 * to persist, so the app no longer has to open the shared SQLite file. A
 * missing session is reported as a 404, matching the previous disk reader.
 */
async function readOpenCodeTokenUsage(
  providerSessionId: string,
  directory: string | undefined,
): Promise<TokenUsageResult> {
  const session = await readOpenCodeSessionInfo(providerSessionId, directory);
  if (!session) {
    throw new AppError('OpenCode session was not found.', {
      code: 'OPENCODE_SESSION_NOT_FOUND',
      statusCode: 404,
    });
  }

  const tokens = readObjectRecord(session.tokens);
  const inputTokens = readUsageNumber(tokens?.input) + readUsageNumber(readObjectRecord(tokens?.cache)?.read);
  const outputTokens = readUsageNumber(tokens?.output);
  const used = readUsageNumber(tokens?.input)
    + outputTokens
    + readUsageNumber(tokens?.reasoning)
    + readUsageNumber(readObjectRecord(tokens?.cache)?.read)
    + readUsageNumber(readObjectRecord(tokens?.cache)?.write);

  const history = await new OpenCodeSessionsProvider().fetchHistory(providerSessionId, { providerSessionId, projectPath: directory });
  const historyUsage = readObjectRecord(history.tokenUsage);
  const contextUsed = Number(historyUsage?.contextUsed ?? 0);
  const stored = sessionsDb.getSessionByProviderSessionId(providerSessionId, 'opencode');
  const model = typeof historyUsage?.model === 'string' ? historyUsage.model : readOpenCodeModelValue(session.model);
  const catalog = await new OpenCodeProviderModels().getSupportedModels(stored?.open_code_server_id ?? undefined).catch(() => null);
  const total = catalog?.OPTIONS.find((option) => option.value === model)?.contextWindow;

  return {
    used,
    contextUsed,
    ...(total ? { total } : {}),
    inputTokens,
    outputTokens,
    breakdown: { input: inputTokens, output: outputTokens },
  };
}

/**
 * Creates the provider token-usage service used by the provider routes. The
 * provider test suite supplies isolated filesystem and session dependencies so
 * every calculator can be exercised without touching a developer's real data.
 */
export function createProviderTokenUsageService(
  dependencyOverrides: Partial<ProviderTokenUsageServiceDependencies> = {},
) {
  const dependencies = { ...defaultDependencies, ...dependencyOverrides };

  return {
    /**
     * Resolves all provider-specific storage details from one app-facing
     * session id, then returns the latest usage snapshot for that provider.
     */
    async getSessionTokenUsage(sessionId: string): Promise<TokenUsageResult> {
      const session = dependencies.getSessionById(sessionId);
      if (!session) {
        throw new AppError(`Session "${sessionId}" was not found.`, {
          code: 'SESSION_NOT_FOUND',
          statusCode: 404,
        });
      }

      // A run that streamed its token budget already produced the newest numbers;
      // returning them avoids the provider HTTP/file read on every call.
      const live = readLiveTokenUsage(sessionId);
      if (live) {
        return {
          used: live.used,
          ...(live.contextUsed !== undefined ? { contextUsed: live.contextUsed } : {}),
          total: live.total ?? undefined,
          inputTokens: live.inputTokens,
          outputTokens: live.outputTokens,
          breakdown: { input: live.inputTokens, output: live.outputTokens },
        };
      }

      // The fallback covers rows whose provider id was never recorded, and for
      // a session discovered from disk the app id *is* its provider id. That
      // stops being true the moment an edit rewinds the conversation off a
      // thread: until the replacement run announces its own id, the fallback
      // would resolve the retired transcript and report the discarded
      // conversation's usage against an empty one.
      if (
        !session.provider_session_id
        && dependencies.isProviderSessionSuperseded(sessionId, session.provider)
      ) {
        return {
          used: 0,
          inputTokens: 0,
          outputTokens: 0,
          breakdown: { input: 0, output: 0 },
        };
      }

      const providerSessionId = session.provider_session_id || sessionId;

      if (session.provider === 'antigravity') {
        const usage = await new AntigravitySessionsProvider().readTokenUsage(providerSessionId);
        if (!usage) {
          throw new AppError('Antigravity is not running, so session usage cannot be read.', {
            code: 'ANTIGRAVITY_NOT_RUNNING',
            statusCode: 409,
          });
        }
        return {
          used: usage.inputTokens + usage.outputTokens,
          total: 1_000_000,
          inputTokens: usage.inputTokens,
          outputTokens: usage.outputTokens,
          cacheReadTokens: usage.cachedTokens,
          cacheTokens: usage.cachedTokens,
          breakdown: { input: usage.inputTokens, output: usage.outputTokens },
        };
      }

      if (session.provider === 'gemini') {
        const indexedFilePath = session.jsonl_path && dependencies.fileExists(session.jsonl_path)
          ? session.jsonl_path
          : null;
        const located = indexedFilePath
          ? { filePath: indexedFilePath }
          : await findGeminiSessionFile(providerSessionId, session.project_path ?? undefined);
        if (!located) {
          throw new AppError(`Gemini session file for "${sessionId}" was not found.`, {
            code: 'GEMINI_SESSION_FILE_NOT_FOUND',
            statusCode: 404,
          });
        }
        return summarizeGeminiTokenUsage(await loadGeminiConversation(located.filePath));
      }

      if (session.provider === 'cursor') {
        return {
          used: 0,
          total: 0,
          inputTokens: 0,
          outputTokens: 0,
          breakdown: { input: 0, output: 0 },
          unsupported: true,
          message: 'Token usage tracking not available for Cursor sessions',
        };
      }

      if (session.provider === 'opencode') {
        return dependencies.readOpenCodeUsage(providerSessionId, session.project_path ?? undefined);
      }

      if (session.provider === 'codex') {
        const indexedFilePath = session.jsonl_path && dependencies.fileExists(session.jsonl_path)
          ? session.jsonl_path
          : null;
        const sessionFilePath = indexedFilePath ?? await findCodexSessionFile(
          path.join(dependencies.getHomeDirectory(), '.codex', 'sessions'),
          providerSessionId,
          dependencies,
        );

        if (!sessionFilePath) {
          throw new AppError(`Codex session file for "${sessionId}" was not found.`, {
            code: 'CODEX_SESSION_FILE_NOT_FOUND',
            statusCode: 404,
          });
        }

        const tail = await dependencies.readTextFileTail(sessionFilePath, TOKEN_USAGE_TAIL_BYTES);
        const tailUsage = findCodexTokenUsage(tail.content);
        if (tailUsage || tail.isComplete) {
          return tailUsage ?? emptyCodexTokenUsage();
        }

        // A tail this large with no token_count row is pathological, but the
        // whole file is still authoritative when it happens.
        return findCodexTokenUsage(await dependencies.readTextFile(sessionFilePath))
          ?? emptyCodexTokenUsage();
      }

      let sessionFilePath = session.jsonl_path;
      if (!sessionFilePath) {
        if (!session.project_path) {
          throw new AppError(`Session file for "${sessionId}" was not found.`, {
            code: 'SESSION_FILE_NOT_FOUND',
            statusCode: 404,
          });
        }

        const encodedProjectPath = session.project_path.replace(/[^a-zA-Z0-9-]/g, '-');
        const projectDirectory = path.join(
          dependencies.getHomeDirectory(),
          '.claude',
          'projects',
          encodedProjectPath,
        );
        sessionFilePath = path.join(projectDirectory, `${providerSessionId}.jsonl`);

        const relativePath = path.relative(path.resolve(projectDirectory), path.resolve(sessionFilePath));
        if (relativePath.startsWith('..') || path.isAbsolute(relativePath)) {
          throw new AppError('Resolved session path is invalid.', {
            code: 'INVALID_SESSION_PATH',
            statusCode: 400,
          });
        }
      }

      if (!dependencies.fileExists(sessionFilePath)) {
        throw new AppError(`Session file for "${sessionId}" was not found.`, {
          code: 'SESSION_FILE_NOT_FOUND',
          statusCode: 404,
        });
      }

      const tail = await dependencies.readTextFileTail(sessionFilePath, TOKEN_USAGE_TAIL_BYTES);
      let entries = parseClaudeUsageEntries(tail.content);
      if (!claudeEntriesHaveUsage(entries) && !tail.isComplete) {
        entries = parseClaudeUsageEntries(await dependencies.readTextFile(sessionFilePath));
      }
      return summarizeClaudeTokenUsage(entries, dependencies.getClaudeContextWindow());
    },

    /** Records live usage streamed during a run so later reads avoid provider I/O. */
    recordLiveUsage(sessionId: string, usage: { used: number; contextUsed?: number; total?: number | null; inputTokens?: number; outputTokens?: number }): void {
      recordLiveTokenUsage(sessionId, usage);
    },

    /** Returns cached live usage for a session, or null when none is fresh. */
    getLiveUsage(sessionId: string): { used: number; total: number | null } | null {
      return readLiveTokenUsage(sessionId);
    },
  };
}

/**
 * Used by the provider routes to serve token usage from only an app session id.
 */
export const providerTokenUsageService = createProviderTokenUsageService();
