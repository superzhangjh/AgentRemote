import fs from 'node:fs';
import path from 'node:path';

import {
  createOpenCodeServerClients,
  type OpenCodeServer,
} from '@/modules/providers/list/opencode/opencode-server.js';
import { sessionsDb } from '@/modules/database/index.js';
import { parseFilesInputTag, parseImagesInputTag } from '@/shared/image-attachments.js';
import type { IProviderSessions } from '@/shared/interfaces.js';
import { prepareTranscriptMessages } from '@/shared/message-unification.js';
import type { AnyRecord, FetchHistoryOptions, FetchHistoryResult, NormalizedMessage } from '@/shared/types.js';
import {
  AppError,
  createNormalizedMessage,
  generateMessageId,
  normalizeProviderTimestamp,
  readJsonRecord,
  readObjectRecord,
  listOpenCodeDataHomes,
  readOpenCodeContextUsage,
  readOpenCodeModelValue,
  readOptionalString,
  sliceTailPage,
  unwrapJsonStringLiteral,
} from '@/shared/utils.js';

const PROVIDER = 'opencode';

/**
 * Page size requested from the v2 messages endpoint.
 *
 * 200 is the server's hard cap (larger values are rejected), so it minimizes
 * the number of round trips needed to page through a long transcript.
 */
const V2_MESSAGES_PAGE_SIZE = 200;
/** Safety bound so a broken or repeating cursor cannot loop forever. */
const MAX_V2_MESSAGE_PAGES = 200;
/** Per-request timeout for the raw v2 history reads. */
const V2_MESSAGES_TIMEOUT_MS = 30_000;

/** One `{ info, parts }` row the SDK returns from `session.messages`. */
type OpenCodeMessageRow = {
  info: Record<string, unknown> | null;
  parts: Record<string, unknown>[];
};

type OpenCodeTokenTotals = {
  inputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
};

const formatToolContent = (value: unknown): string => {
  if (value === undefined || value === null) {
    return '';
  }

  if (typeof value === 'string') {
    return value;
  }

  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
};

const extractText = (value: unknown): string => {
  if (typeof value === 'string') {
    return unwrapJsonStringLiteral(value);
  }

  const record = readObjectRecord(value);
  const text = readOptionalString(record?.text)
    ?? readOptionalString(record?.content)
    ?? '';
  return unwrapJsonStringLiteral(text);
};

/**
 * True when an assistant message's error is only the abort OpenCode emits
 * after its own `question` call was dismissed.
 *
 * Dismissing a question is a deliberate user action; surfacing the resulting
 * step abort as an error row would make the phone look like something failed.
 */
function hasDismissedQuestionError(parts: Record<string, unknown>[]): boolean {
  return parts.some((part) => {
    if (readOptionalString(part.type) !== 'tool') {
      return false;
    }
    const toolName = readOptionalString(part.tool) ?? readOptionalString(part.name);
    if (toolName !== 'question') {
      return false;
    }
    const state = readObjectRecord(part.state) ?? {};
    if (readOptionalString(state.status) !== 'error') {
      return false;
    }
    const error = readObjectRecord(state.error);
    const message = readOptionalString(error?.message) ?? readOptionalString(state.error) ?? '';
    return /dismissed/i.test(message);
  });
}

/**
 * Folds a completed question call's `metadata.answers` into its input, keyed
 * by the question text.
 *
 * OpenCode stores the chosen labels in the tool's metadata as an ordered
 * array of arrays; the transcript's question card reads answers from the input.
 */
function foldQuestionAnswers(input: unknown, metadata: Record<string, unknown> | null): unknown {
  const inputRecord = readObjectRecord(input);
  const answers = metadata?.answers;
  if (!inputRecord || !Array.isArray(answers)) {
    return inputRecord ?? {};
  }

  const questions = Array.isArray(inputRecord.questions) ? inputRecord.questions : [];
  const byQuestion: Record<string, string> = {};
  questions.forEach((entry, index) => {
    const question = readObjectRecord(entry);
    const text = readOptionalString(question?.question);
    const value = answers[index];
    const labels = Array.isArray(value)
      ? value.filter((label): label is string => typeof label === 'string')
      : [];
    if (text && labels.length > 0) {
      byQuestion[text] = labels.join(', ');
    }
  });

  return Object.keys(byQuestion).length > 0 ? { ...inputRecord, answers: byQuestion } : inputRecord;
}

const buildTokenUsage = (totals: OpenCodeTokenTotals | undefined): AnyRecord | undefined => {
  if (!totals) {
    return undefined;
  }

  const inputTokens = totals.inputTokens;
  const displayInputTokens = inputTokens + totals.cacheReadTokens;
  const outputTokens = totals.outputTokens;
  const used = inputTokens
    + outputTokens
    + totals.reasoningTokens
    + totals.cacheReadTokens
    + totals.cacheWriteTokens;

  if (used <= 0) {
    return undefined;
  }

  return {
    used,
    inputTokens: displayInputTokens,
    outputTokens,
    breakdown: {
      input: displayInputTokens,
      output: outputTokens,
    },
  };
};

/**
 * Keeps cumulative usage for task costs and separately retains the latest
 * valid assistant context snapshot. Zero rows from an unfinished request must
 * not erase the last completed request's context occupancy.
 */
const aggregateTokenUsage = (rows: OpenCodeMessageRow[]): AnyRecord | undefined => {
  const totals: OpenCodeTokenTotals = {
    inputTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
  };
  let contextUsed: number | null = null;
  let model: string | null = null;

  for (const row of rows) {
    if (readOptionalString(row.info?.role) !== 'assistant') {
      continue;
    }

    const tokens = readObjectRecord(row.info?.tokens);
    if (!tokens) {
      continue;
    }
    const currentContext = readOpenCodeContextUsage(tokens);
    if (currentContext === null) continue;
    contextUsed = currentContext;
    model = readOpenCodeModelValue(row.info?.model ?? (row.info?.providerID && row.info?.modelID ? { providerID: row.info.providerID, modelID: row.info.modelID } : undefined));

    totals.inputTokens += Number(tokens.input ?? 0);
    totals.outputTokens += Number(tokens.output ?? 0);
    totals.reasoningTokens += Number(tokens.reasoning ?? 0);
    const cache = readObjectRecord(tokens.cache);
    totals.cacheReadTokens += Number(cache?.read ?? 0);
    totals.cacheWriteTokens += Number(cache?.write ?? 0);
  }

  const usage = buildTokenUsage(totals);
  return usage ? { ...usage, contextUsed, ...(model ? { model } : {}) } : undefined;
};

export class OpenCodeSessionsProvider implements IProviderSessions {
  /**
   * Normalizes live `opencode run --format json` events into frontend messages.
   */
  normalizeMessage(rawMessage: unknown, sessionId: string | null): NormalizedMessage[] {
    const raw = readObjectRecord(rawMessage);
    if (!raw) {
      return [];
    }

    const type = readOptionalString(raw.type) ?? readOptionalString(raw.event);
    const eventSessionId = readOptionalString(raw.sessionID) ?? readOptionalString(raw.sessionId) ?? sessionId;
    const timestamp = normalizeProviderTimestamp(raw.time ?? raw.timestamp);
    const baseId = readOptionalString(raw.id)
      ?? readOptionalString(raw.messageID)
      ?? generateMessageId('opencode');

    if (type === 'text') {
      // The client already renders an optimistic user bubble, so provider user
      // echoes must not be streamed back as assistant text.
      if (isUserTextEcho(raw)) {
        return [];
      }

      const content = extractText(raw.text ?? raw.delta ?? raw.message);
      if (!content.trim()) {
        return [];
      }

      return [createNormalizedMessage({
        id: baseId,
        sessionId: eventSessionId,
        timestamp,
        provider: PROVIDER,
        kind: 'stream_delta',
        content,
      })];
    }

    if (type === 'reasoning') {
      const content = extractText(raw.text ?? raw.delta ?? raw.message);
      if (!content.trim()) {
        return [];
      }

      return [createNormalizedMessage({
        id: baseId,
        sessionId: eventSessionId,
        timestamp,
        provider: PROVIDER,
        kind: 'thinking',
        content,
      })];
    }

    if (type === 'tool_use') {
      const toolName = readOptionalString(raw.tool) ?? readOptionalString(raw.name) ?? 'Tool';
      const toolId = readOptionalString(raw.callID) ?? readOptionalString(raw.toolCallId) ?? baseId;
      const toolMessage = createNormalizedMessage({
        id: baseId,
        sessionId: eventSessionId,
        timestamp,
        provider: PROVIDER,
        kind: 'tool_use',
        toolName,
        toolInput: raw.input ?? raw.arguments ?? {},
        toolId,
      });

      if (raw.output !== undefined || raw.error !== undefined) {
        toolMessage.toolResult = {
          content: formatToolContent(raw.output ?? raw.error),
          isError: raw.error !== undefined,
        };
      }

      return [toolMessage];
    }

    if (type === 'error') {
      const error = readObjectRecord(raw.error);
      const data = readObjectRecord(error?.data);
      return [createNormalizedMessage({
        id: baseId,
        sessionId: eventSessionId,
        timestamp,
        provider: PROVIDER,
        kind: 'error',
        content: readOptionalString(raw.error)
          ?? readOptionalString(data?.message)
          ?? readOptionalString(error?.message)
          ?? readOptionalString(raw.message)
          ?? 'Unknown OpenCode error',
      })];
    }

    if (type === 'step_finish') {
      return [createNormalizedMessage({
        id: baseId,
        sessionId: eventSessionId,
        timestamp,
        provider: PROVIDER,
        kind: 'stream_end',
      })];
    }

    return [];
  }

  /**
   * Loads OpenCode history through the server SDK.
   *
   * Every discovered server is tried in turn, because the session may live on
   * the console's `opencode serve` or on a desktop app's background service.
   * Fails closed to an empty page when no server knows the session, matching
   * the previous disk reader.
   */
  async fetchHistory(
    sessionId: string,
    options: FetchHistoryOptions = {},
  ): Promise<FetchHistoryResult> {
    const { limit = null, offset = 0 } = options;
    // The server keys history by its own session id, not the app-facing one;
    // the caller translates an app id through `providerSessionId`.
    const providerSessionId = options.providerSessionId ?? sessionId;
    const directory = options.projectPath;

    const rows = await this.readMessages(providerSessionId, directory);
    if (!rows) {
      // Every server answered definitively that it does not know the session,
      // so there is genuinely no transcript to return.
      return { messages: [], total: 0, hasMore: false, offset: 0, limit: null };
    }

    // The shared pass canonicalizes provider interaction rows (the native
    // `question` call becomes `AskUserQuestion`) and caps oversized tool
    // output, matching how the Claude and Codex readers build a transcript.
    const normalized = prepareTranscriptMessages(this.normalizeHistoryMessages(rows, sessionId));
    const tokenUsage = aggregateTokenUsage(rows);

    const normalizedOffset = Math.max(0, offset);
    const normalizedLimit = limit === null ? null : Math.max(0, limit);
    const total = normalized.length;
    const { page, hasMore } = sliceTailPage(normalized, normalizedLimit, normalizedOffset);

    return {
      messages: page,
      total,
      hasMore,
      offset: normalizedOffset,
      limit: normalizedLimit,
      tokenUsage,
    };
  }

  /**
   * Reads a session's messages from whichever discovered server owns it.
   *
   * A transient failure (a server hiccuping mid-run) must not read as an empty
   * transcript, so servers that errored get one immediate retry and the sweep
   * then reports failure instead of returning nothing. Only a definitive "this
   * server does not know the session" from every server yields null.
   *
   * A finished conversation outlives the server that ran it, so when the
   * reachable servers yield nothing the transcript is read straight from the
   * OpenCode SQLite store instead of opening as an empty page.
   */
  private async readMessages(
    providerSessionId: string,
    directory?: string,
  ): Promise<OpenCodeMessageRow[] | null> {
    const stored = sessionsDb.getSessionByProviderSessionId(providerSessionId, 'opencode');
    const servers = createOpenCodeServerClients()
      .filter((server) => !server.config.credentialId || server.config.id === stored?.open_code_server_id)
      // The server that created the session answers immediately; probing a
      // different, busy desktop instance first used to consume its whole
      // request timeout before falling through to the owner.
      .sort((left, right) =>
        Number(right.config.id === stored?.open_code_server_id)
        - Number(left.config.id === stored?.open_code_server_id));
    const failed: Array<{ server: OpenCodeServer; error: string }> = [];
    let serverRows: OpenCodeMessageRow[] | null = null;

    for (const server of servers) {
      const result = await readServerMessages(server, providerSessionId, directory);
      if (result.status === 'ok') {
        serverRows = result.rows;
        break;
      }
      if (result.status === 'failed') {
        failed.push({ server, error: result.error });
      }
    }

    if (serverRows === null && failed.length > 0) {
      // One retry covers the common transient case: the owning server is busy
      // finishing a turn and briefly refuses the read.
      await new Promise((resolve) => setTimeout(resolve, 250));
      for (const { server } of failed) {
        const result = await readServerMessages(server, providerSessionId, directory);
        if (result.status === 'ok') {
          serverRows = result.rows;
          break;
        }
      }
    }

    if (serverRows !== null && serverRows.length > 0) {
      return serverRows;
    }

    // The shared store keeps an old conversation after its server exits, so a
    // stored transcript outranks an empty or unknown server answer. Only read
    // it when the live server produced nothing: opening the same SQLite store
    // on every history request doubled the work for large conversations.
    const persisted = await this.readPersistedMessages(providerSessionId);
    if (persisted && persisted.length > 0) {
      return persisted;
    }
    if (serverRows !== null) {
      return serverRows;
    }
    if (persisted) {
      return persisted;
    }

    if (failed.length === 0) {
      return null;
    }

    const detail = failed.map((entry) => `${entry.server.config.url}: ${entry.error}`).join('; ');
    throw new AppError(`OpenCode history is temporarily unavailable (${detail}).`, {
      code: 'OPENCODE_HISTORY_UNAVAILABLE',
      statusCode: 503,
    });
  }

  /**
   * Reads a session's transcript directly from the OpenCode SQLite store.
   *
   * Modern OpenCode keeps `session_v2` + `session_message`; older installs keep
   * `session` + `message` + `part`. Every known data directory is searched, so a
   * conversation stored by a superseded server or a profile the desktop app no
   * longer advertises is still readable. Returns null when no database contains
   * the session, so the caller can tell "no stored transcript" apart from
   * "stored, but genuinely empty".
   */
  private async readPersistedMessages(providerSessionId: string): Promise<OpenCodeMessageRow[] | null> {
    for (const home of listOpenCodeDataHomes()) {
      const rows = await readOpenCodeHistoryFromDatabase(path.join(home, 'opencode', 'opencode.db'), providerSessionId);
      if (rows) {
        return rows;
      }
    }
    return null;
  }

  private normalizeHistoryMessages(rows: OpenCodeMessageRow[], sessionId: string): NormalizedMessage[] {
    const normalized: NormalizedMessage[] = [];
    const emittedMessageErrors = new Set<string>();
    let lastMessageError: string | undefined;

    for (const row of rows) {
      const messageInfo = row.info;
      const messageId = readOptionalString(messageInfo?.id) ?? generateMessageId('opencode');
      const messageRole = readOptionalString(messageInfo?.role);
      const timestamp = normalizeProviderTimestamp(readObjectRecord(messageInfo?.time)?.created);
      if (messageRole === 'user') lastMessageError = undefined;

      if (
        messageInfo
        && (messageRole === 'assistant' || messageRole === 'compaction' || messageRole === 'idle')
        && messageInfo.error != null
        && !emittedMessageErrors.has(messageId)
        // A step aborted by dismissing the question is not a failure.
        && !hasDismissedQuestionError(row.parts)
      ) {
        emittedMessageErrors.add(messageId);
        const error = this.normalizeMessage({
          id: `${messageId}_error`,
          timestamp,
          type: 'error',
          error: messageInfo.error,
        }, sessionId)[0];
        // Native idle repeats the same failure after an assistant or compaction row.
        if (error && (messageRole === 'assistant' || error.content !== lastMessageError)) normalized.push(error);
        lastMessageError = error?.content;
      }

      row.parts.forEach((partData, partIndex) => {
        const partId = readOptionalString(partData.id) ?? String(partIndex);
        const baseId = `${messageId}_${partId}`;
        const partType = readOptionalString(partData.type);
        if (!partType) {
          return;
        }

        if (partType === 'text') {
          const rawContent = extractText(partData);
          // User prompts sent with attachments carry an <images_input> path
          // list; strip it for display and surface the paths as images.
          const parsedImages = messageRole === 'user'
            ? parseImagesInputTag(rawContent)
            : { text: rawContent, attachments: [] };
          const parsedFiles = messageRole === 'user'
            ? parseFilesInputTag(parsedImages.text)
            : { text: rawContent, attachments: [] };
          if (
            parsedFiles.text.trim()
            || parsedImages.attachments.length > 0
            || parsedFiles.attachments.length > 0
          ) {
            normalized.push(createNormalizedMessage({
              id: baseId,
              sessionId,
              timestamp,
              provider: PROVIDER,
              kind: 'text',
              role: messageRole === 'user' ? 'user' : 'assistant',
              content: parsedFiles.text,
              images: parsedImages.attachments.length > 0 ? parsedImages.attachments : undefined,
              files: parsedFiles.attachments.length > 0 ? parsedFiles.attachments : undefined,
            }));
          }
          return;
        }

        if (partType === 'reasoning') {
          const content = extractText(partData);
          if (content.trim()) {
            normalized.push(createNormalizedMessage({
              id: baseId,
              sessionId,
              timestamp,
              provider: PROVIDER,
              kind: 'thinking',
              content,
            }));
          }
          return;
        }

        if (partType === 'tool') {
          const state = readObjectRecord(partData.state) ?? {};
          const status = readOptionalString(state.status);
          const toolName = readOptionalString(partData.tool) ?? 'Tool';
          const toolMessage = createNormalizedMessage({
            id: baseId,
            sessionId,
            timestamp,
            provider: PROVIDER,
            kind: 'tool_use',
            toolName,
            // OpenCode answers a `question` call through the tool's metadata,
            // not its input; fold the labels in so the card reads like the
            // Claude/Codex ones.
            toolInput: toolName === 'question'
              ? foldQuestionAnswers(state.input, readObjectRecord(state.metadata))
              : state.input ?? partData.input ?? {},
            toolId: readOptionalString(partData.callID) ?? partId,
          });

          if (status === 'completed' || status === 'error') {
            toolMessage.toolResult = {
              content: formatToolContent(state.output ?? state.error),
              isError: status === 'error',
            };
          }

          normalized.push(toolMessage);
          return;
        }

        if (partType === 'step-finish') {
          normalized.push(createNormalizedMessage({
            id: baseId,
            sessionId,
            timestamp,
            provider: PROVIDER,
            kind: 'stream_end',
          }));
          return;
        }

        if (partType === 'patch' || partType === 'agent') {
          normalized.push(createNormalizedMessage({
            id: baseId,
            sessionId,
            timestamp,
            provider: PROVIDER,
            kind: 'tool_use',
            toolName: partType === 'patch' ? 'Patch' : 'Agent',
            toolInput: partData,
            toolId: partId,
          }));
        }
      });
    }

    return normalized;
  }
}

const hasUserRole = (value: unknown): boolean => {
  const record = readObjectRecord(value);
  return readOptionalString(record?.role) === 'user';
};

const isUserTextEcho = (raw: AnyRecord): boolean => {
  return readOptionalString(raw.role) === 'user'
    || hasUserRole(raw.message)
    || hasUserRole(raw.part);
};

/** Outcome of asking one server for a session's messages. */
type ServerMessagesResult =
  | { status: 'ok'; rows: OpenCodeMessageRow[] }
  | { status: 'notFound' }
  | { status: 'failed'; error: string };

/**
 * Classifies a failed SDK read.
 *
 * - `notFound`: the server answered and does not know the session.
 * - `unsupported`: the route does not exist on this server version (the 1.18
 *   compatibility route on 2.0), which says nothing about the session.
 * - `failed`: network error, 5xx, ... — transient and worth retrying.
 */
function classifyServerReadError(message: string): 'notFound' | 'unsupported' | 'failed' {
  if (/not found/i.test(message)) {
    return 'notFound';
  }
  if (/not supported/i.test(message)) {
    return 'unsupported';
  }
  return 'failed';
}

/**
 * Asks one server for the session: paginated v2 first (2.0 only exposes
 * `/api/*`), then the 1.18 compatibility route, folding both into the
 * `{ info, parts }` shape.
 *
 * The v2 endpoint is paged and ordered by the caller, and the bundled SDK's
 * generated client predates both query params, so this read is a raw HTTP
 * call. Its default page is the newest 50 messages in reverse order, which is
 * why history used to arrive reversed and truncated.
 *
 * The 1.18 compatibility route is consulted whenever v2 reports no rows: a
 * 1.18 server answers its own legacy sessions with an empty v2 page instead of
 * a not-found error, and only the compat route can read them.
 */
async function readServerMessages(
  server: OpenCodeServer,
  providerSessionId: string,
  directory?: string,
): Promise<ServerMessagesResult> {
  let lastError: string | null = null;
  let notFound = false;
  let v2Rows: OpenCodeMessageRow[] | null = null;
  let v1Rows: OpenCodeMessageRow[] | null = null;

  try {
    v2Rows = await readV2Messages(server, providerSessionId);
  } catch (error) {
    const classification = classifyServerReadError(error instanceof Error ? error.message : String(error));
    if (classification === 'notFound') notFound = true;
    else if (classification === 'failed') lastError = error instanceof Error ? error.message : String(error);
  }

  if (v2Rows && v2Rows.length > 0) {
    return { status: 'ok', rows: v2Rows };
  }

  try {
    const result = await server.client.session.messages(
      { sessionID: providerSessionId, directory },
      { throwOnError: true },
    );
    if (Array.isArray(result.data)) {
      v1Rows = result.data.map((value) => v1MessageToRow(value));
    }
  } catch (error) {
    const classification = classifyServerReadError(error instanceof Error ? error.message : String(error));
    if (classification === 'notFound') notFound = true;
    else if (classification === 'failed') lastError = error instanceof Error ? error.message : String(error);
  }

  // Rows from either route win; the 1.18 compat route is what makes a 1.18
  // server's legacy sessions readable at all.
  if (v1Rows && v1Rows.length > 0) {
    return { status: 'ok', rows: v1Rows };
  }

  // A transient error with no rows anywhere outranks "not found" and "empty":
  // on 1.18 the v2 route answers 500 for sessions it *does* know, so failing
  // closed to an empty transcript would silently hide real history.
  if (lastError) {
    return { status: 'failed', error: lastError };
  }

  // An empty page whose compat read also answered (with rows or without them)
  // is a genuinely empty transcript, not an unknown session.
  if (v2Rows || v1Rows) {
    return { status: 'ok', rows: v2Rows ?? v1Rows ?? [] };
  }

  if (notFound) {
    return { status: 'notFound' };
  }
  return { status: 'failed', error: 'Unknown OpenCode history error' };
}

/** One page of v2 messages plus the cursor for the page that precedes it. */
type V2MessagesPage = {
  rows: OpenCodeMessageRow[];
  nextCursor: string | null;
};

/**
 * Reads every page of one server's v2 message history, oldest first.
 *
 * `order=asc` fixes the surface order (the default page is newest-first) and
 * `cursor` walks forward through time. The server rejects a cursor combined
 * with an explicit order, so only the first request carries `order`.
 */
async function readV2Messages(
  server: OpenCodeServer,
  providerSessionId: string,
): Promise<OpenCodeMessageRow[]> {
  const rows: OpenCodeMessageRow[] = [];
  let cursor: string | null = null;

  for (let page = 0; page < MAX_V2_MESSAGE_PAGES; page += 1) {
    const result = await readV2MessagesPage(server, providerSessionId, cursor);
    rows.push(...result.rows);
    if (!result.nextCursor || result.rows.length === 0) {
      break;
    }
    cursor = result.nextCursor;
  }

  return rows;
}

/**
 * Reads one v2 message page through raw HTTP.
 *
 * The bundled `@opencode-ai/sdk` generated client predates the 2.0 server's
 * `order`/`cursor` query params ({@link readV2Messages} explains why they are
 * required), and the SDK drops unknown params instead of forwarding them, so
 * this cannot go through the SDK.
 */
async function readV2MessagesPage(
  server: OpenCodeServer,
  providerSessionId: string,
  cursor: string | null,
): Promise<V2MessagesPage> {
  const query = new URLSearchParams({ limit: String(V2_MESSAGES_PAGE_SIZE) });
  if (cursor) {
    query.set('cursor', cursor);
  } else {
    query.set('order', 'asc');
  }

  const baseUrl = server.config.url.replace(/\/+$/, '');
  const response = await fetch(
    `${baseUrl}/api/session/${encodeURIComponent(providerSessionId)}/message?${query.toString()}`,
    {
      headers: server.config.headers,
      signal: AbortSignal.timeout(V2_MESSAGES_TIMEOUT_MS),
    },
  );
  const body = readObjectRecord(await response.json().catch(() => null)) ?? {};
  if (!response.ok) {
    throw new Error(
      readOptionalString(readObjectRecord(body.data)?.message)
        ?? readOptionalString(body.message)
        ?? `HTTP ${response.status}`,
    );
  }

  return {
    rows: Array.isArray(body.data) ? body.data.map((value) => v2MessageToRow(value)) : [],
    nextCursor: readOptionalString(readObjectRecord(body.cursor)?.next) ?? null,
  };
}

/** Maps one 1.18 compatibility `{ info, parts }` entry into the row shape. */
function v1MessageToRow(value: unknown): OpenCodeMessageRow {
  const entry = readObjectRecord(value) ?? {};
  return {
    info: readObjectRecord(entry.info),
    parts: Array.isArray(entry.parts)
      ? entry.parts.map(readObjectRecord).filter((part): part is Record<string, unknown> => part !== null)
      : [],
  };
}

/**
 * Maps one v2 `SessionMessage` into the same `{ info, parts }` row shape the
 * 1.18 endpoint returns, so the normalizer has a single input.
 */
function v2MessageToRow(value: unknown): OpenCodeMessageRow {
  const message = readObjectRecord(value) ?? {};
  const id = readOptionalString(message.id) ?? generateMessageId('opencode');
  const time = readObjectRecord(message.time);
  const type = readOptionalString(message.type);

  if (type === 'user') {
    const parts: Record<string, unknown>[] = [];
    const text = readOptionalString(message.text);
    if (text !== undefined) {
      parts.push({ id: `${id}_text`, type: 'text', text });
    }
    return { info: { id, role: 'user', time }, parts };
  }

  if (type === 'assistant') {
    const content = Array.isArray(message.content) ? message.content : [];
    const parts = content
      .map((contentValue, index) => v2ContentToPart(contentValue, id, index))
      .filter((part): part is Record<string, unknown> => part !== null);
    return {
      info: { id, role: 'assistant', time, tokens: message.tokens, model: message.model, error: message.error },
      parts,
    };
  }

  return { info: { id, role: type, time, error: message.error }, parts: [] };
}

/** Maps one v2 assistant content block into a compatibility `part`. */
function v2ContentToPart(
  value: unknown,
  messageId: string,
  index: number,
): Record<string, unknown> | null {
  const content = readObjectRecord(value);
  if (!content) {
    return null;
  }

  const id = readOptionalString(content.id) ?? `${messageId}_${index}`;
  const type = readOptionalString(content.type);
  if (type === 'text') {
    return { id, type: 'text', text: readOptionalString(content.text) ?? '' };
  }
  if (type === 'reasoning') {
    return { id, type: 'reasoning', text: readOptionalString(content.text) ?? '' };
  }
  if (type === 'tool') {
    return {
      id,
      type: 'tool',
      tool: readOptionalString(content.name) ?? 'Tool',
      callID: id,
      state: mapV2ToolState(content.state),
    };
  }

  return null;
}

/**
 * Folds a v2 tool state's `content`/`error` into the compatibility
 * `output`/`error` fields the normalizer already understands.
 */
function mapV2ToolState(value: unknown): Record<string, unknown> {
  const state = readObjectRecord(value) ?? {};
  const status = readOptionalString(state.status) ?? 'pending';
  // `metadata` carries structured results, such as a question's answers; keep
  // it on the compatibility state so history normalization can read it.
  const base: Record<string, unknown> = {
    status,
    input: state.input ?? {},
    ...(state.metadata !== undefined ? { metadata: state.metadata } : {}),
  };
  if (status === 'completed') {
    return { ...base, output: v2ToolOutput(state.content) };
  }
  if (status === 'error') {
    const error = readObjectRecord(state.error);
    return { ...base, error: readOptionalString(error?.message) ?? 'Tool failed' };
  }
  return base;
}

/** Joins a v2 tool result's content blocks into plain text. */
function v2ToolOutput(content: unknown): string {
  if (!Array.isArray(content)) {
    return '';
  }

  return content
    .map((value) => {
      const block = readObjectRecord(value) ?? {};
      const type = readOptionalString(block.type);
      if (type === 'text') {
        return readOptionalString(block.text) ?? '';
      }
      if (type === 'file') {
        return readOptionalString(block.uri) ?? '';
      }
      return '';
    })
    .filter(Boolean)
    .join('\n');
}

/** One row of the modern `session_message` store, before mapping to a message. */
type PersistedMessageRow = {
  id: string;
  type: string;
  data: string;
};

/** One `{ info, parts }` pair's raw JSON columns from the legacy `message` store. */
type PersistedLegacyMessageRow = {
  id: string;
  data: string;
};

/**
 * Reads one session's transcript from an OpenCode SQLite database.
 *
 * The database is opened read-only and its schema is probed instead of assumed,
 * because OpenCode 2.x moved sessions from `message`/`part` into
 * `session_v2`/`session_message` and older installs only keep the former.
 * Returns rows in the shared `{ info, parts }` shape, or null when neither
 * schema contains the session (so the caller keeps the server's answer).
 * A missing file, an unreadable store, or a locked database reads as null
 * rather than failing the whole history request.
 */
async function readOpenCodeHistoryFromDatabase(
  databasePath: string,
  providerSessionId: string,
): Promise<OpenCodeMessageRow[] | null> {
  if (!fs.existsSync(databasePath)) {
    return null;
  }

  let db: import('better-sqlite3').Database | null = null;
  try {
    const { default: Database } = await import('better-sqlite3');
    db = new Database(databasePath, { readonly: true, fileMustExist: true });
    const tables = new Set(
      (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[])
        .map((row) => row.name),
    );

    if (tables.has('session_message')) {
      const stored = db
        .prepare('SELECT id, type, data FROM session_message WHERE session_id = ? ORDER BY seq ASC, id ASC')
        .all(providerSessionId) as PersistedMessageRow[];
      const sessionExists = tables.has('session_v2') ? Boolean(
        db.prepare('SELECT 1 FROM session_v2 WHERE id = ? LIMIT 1').get(providerSessionId),
      ) : false;
      if (!sessionExists && stored.length === 0) {
        return null;
      }
      // The HTTP v2 route returns `{ id, type, ...data }`, so the database row
      // maps through the exact same converter.
      return stored.map((row) => v2MessageToRow({
        ...(readJsonRecord(row.data) ?? {}),
        id: row.id,
        type: row.type,
      }));
    }

    if (tables.has('message')) {
      const stored = db
        .prepare('SELECT id, data FROM message WHERE session_id = ? ORDER BY COALESCE(time_created, 0), id')
        .all(providerSessionId) as PersistedLegacyMessageRow[];
      const sessionExists = tables.has('session') ? Boolean(
        db.prepare('SELECT 1 FROM session WHERE id = ? LIMIT 1').get(providerSessionId),
      ) : false;
      if (!sessionExists && stored.length === 0) {
        return null;
      }
      const partStatement = db.prepare(
        'SELECT data FROM part WHERE message_id = ? ORDER BY COALESCE(time_created, 0), id',
      );
      return stored.map((message) => ({
        info: readJsonRecord(message.data),
        parts: (partStatement.all(message.id) as { data: string }[])
          .map((part) => readJsonRecord(part.data))
          .filter((part): part is Record<string, unknown> => part !== null),
      }));
    }

    return null;
  } catch {
    // A store OpenCode is mid-write on, or an unexpected schema, must not turn
    // a working history request into an error page.
    return null;
  } finally {
    db?.close();
  }
}

/** Session transcript service uses native terminal records to reconcile workers after a restart without replaying them. */
export async function hasStoredSuccessfulOpenCodeTurn(providerSessionId: string, startedAfter: number): Promise<boolean> {
  if (!Number.isFinite(startedAfter)) return false;
  for (const home of listOpenCodeDataHomes()) {
    const databasePath = path.join(home, 'opencode', 'opencode.db');
    if (!fs.existsSync(databasePath)) continue;
    let db: import('better-sqlite3').Database | null = null;
    try {
      const { default: Database } = await import('better-sqlite3');
      db = new Database(databasePath, { readonly: true, fileMustExist: true });
      const tables = new Set((db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map((row) => row.name));
      if (tables.has('session_message')) {
        const latest = db.prepare('SELECT type, data FROM session_message WHERE session_id = ? ORDER BY seq DESC, id DESC LIMIT 1').get(providerSessionId) as { type: string; data: string } | undefined;
        if (latest) {
          const data = readJsonRecord(latest.data);
          return latest.type === 'idle' && data?.outcome === 'succeeded' && Number(readObjectRecord(data.time)?.created) >= startedAfter;
        }
      }
      if (tables.has('message')) {
        const latest = db.prepare('SELECT data FROM message WHERE session_id = ? ORDER BY COALESCE(time_created, 0) DESC, id DESC LIMIT 1').get(providerSessionId) as { data: string } | undefined;
        if (!latest) continue;
        const data = readJsonRecord(latest.data);
        return data?.role === 'assistant' && data.finish === 'stop' && !data.error && Number(readObjectRecord(data.time)?.completed) >= startedAfter;
      }
    } catch {
      // Missing, locked or unknown stores cannot establish successful completion.
    } finally {
      db?.close();
    }
  }
  return false;
}

/**
 * Lists which OpenCode provider sessions still exist in a known store.
 *
 * Consumed by the transcript-availability check, which marks a sidebar session
 * whose history can no longer be read. Every data directory is probed once and
 * only the ids that are still missing are carried to the next directory, so the
 * sidebar's page load stays bounded. A missing file, an unreadable store, or an
 * unknown schema contributes nothing rather than raising a false "missing".
 */
export async function findStoredOpenCodeSessions(providerSessionIds: readonly string[]): Promise<Set<string>> {
  const found = new Set<string>();
  const wanted = [...new Set(providerSessionIds.filter(Boolean))];
  if (wanted.length === 0) {
    return found;
  }

  for (const home of listOpenCodeDataHomes()) {
    const remaining = wanted.filter((sessionId) => !found.has(sessionId));
    if (remaining.length === 0) {
      break;
    }
    await collectStoredSessionIds(path.join(home, 'opencode', 'opencode.db'), remaining, found);
  }

  return found;
}

/**
 * Adds every id present in one OpenCode database to `found`.
 *
 * Shared by {@link findStoredOpenCodeSessions}. A missing file, a locked store,
 * or an unexpected schema contributes nothing, so a database this cannot read
 * never fabricates a "missing" verdict on its own.
 */
async function collectStoredSessionIds(
  databasePath: string,
  providerSessionIds: readonly string[],
  found: Set<string>,
): Promise<void> {
  if (!fs.existsSync(databasePath)) {
    return;
  }

  let db: import('better-sqlite3').Database | null = null;
  try {
    const { default: Database } = await import('better-sqlite3');
    db = new Database(databasePath, { readonly: true, fileMustExist: true });
    const tables = new Set(
      (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[])
        .map((row) => row.name),
    );
    const placeholders = providerSessionIds.map(() => '?').join(', ');
    // Both schemas key sessions by the provider-native id in their own table.
    for (const table of ['session_v2', 'session']) {
      if (!tables.has(table)) {
        continue;
      }
      for (const row of db.prepare(`SELECT id FROM ${table} WHERE id IN (${placeholders})`).all(...providerSessionIds) as { id: string }[]) {
        found.add(String(row.id));
      }
    }
  } catch {
    // A locked store or unknown schema cannot vouch for the sessions.
  } finally {
    db?.close();
  }
}
