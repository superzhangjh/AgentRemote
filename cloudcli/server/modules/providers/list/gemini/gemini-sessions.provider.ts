import { parseFilesInputTag, parseImagesInputTag } from '@/shared/image-attachments.js';
import type { IProviderSessions } from '@/shared/interfaces.js';
import type { FetchHistoryOptions, FetchHistoryResult, NormalizedMessage } from '@/shared/types.js';
import {
  createNormalizedMessage,
  generateMessageId,
  normalizeProviderTimestamp,
  readObjectRecord,
  sliceTailPage,
} from '@/shared/utils.js';

import {
  findGeminiSessionFile,
  loadGeminiConversation,
  readGeminiContentImages,
  readGeminiContentText,
  readGeminiToolResult,
  type GeminiConversation,
  type GeminiMessageRecord,
} from '@/modules/providers/list/gemini/gemini-session-files.js';
import { normalizeGeminiToolCall } from '@/modules/providers/list/gemini/gemini-tools.js';

const PROVIDER = 'gemini';

/** Gemini treats these user rows as runtime context, not conversation input. */
function isIgnoredUserText(text: string): boolean {
  const trimmed = text.trim();
  return (
    trimmed.length === 0
    || trimmed.startsWith('/')
    || trimmed.startsWith('?')
    || trimmed.startsWith('<session_context>')
    || trimmed.startsWith('<hook_context>')
  );
}

/** Reads the thoughts Gemini attaches to one assistant row. */
function readThoughtText(thought: unknown): string | null {
  if (typeof thought === 'string') {
    return thought.trim() || null;
  }
  const record = readObjectRecord(thought);
  if (!record) {
    return null;
  }
  const description = typeof record.description === 'string' ? record.description.trim() : '';
  if (description) {
    return description;
  }
  const subject = typeof record.subject === 'string' ? record.subject.trim() : '';
  return subject || null;
}

export class GeminiSessionsProvider implements IProviderSessions {
  /**
   * Normalizes Gemini CLI `--output-format stream-json` events.
   *
   * Persisted history is parsed from the session JSONL in `fetchHistory`; this
   * path only covers the live turn.
   */
  normalizeMessage(rawMessage: unknown, sessionId: string | null): NormalizedMessage[] {
    const raw = readObjectRecord(rawMessage);
    if (raw) {
      const type = typeof raw.type === 'string' ? raw.type : '';

      if (type === 'message') {
        if (raw.role === 'assistant' && typeof raw.content === 'string' && raw.content) {
          return [createNormalizedMessage({
            kind: 'stream_delta',
            content: raw.content,
            sessionId,
            provider: PROVIDER,
          })];
        }
        return [];
      }

      if (type === 'tool_use') {
        const { toolName, toolInput } = normalizeGeminiToolCall(raw.tool_name, raw.parameters);
        const toolId = typeof raw.tool_id === 'string' ? raw.tool_id : generateMessageId('gemini_tool');
        return [createNormalizedMessage({
          kind: 'tool_use',
          toolName,
          toolInput,
          toolId,
          sessionId,
          provider: PROVIDER,
        })];
      }

      if (type === 'tool_result') {
        const error = readObjectRecord(raw.error) && typeof raw.error.message === 'string' ? raw.error.message : '';
        return [createNormalizedMessage({
          kind: 'tool_result',
          toolId: typeof raw.tool_id === 'string' ? raw.tool_id : undefined,
          content: typeof raw.output === 'string' && raw.output.trim() ? raw.output : error,
          isError: raw.status === 'error',
          sessionId,
          provider: PROVIDER,
        })];
      }

      if (type === 'error') {
        const message = typeof raw.message === 'string' ? raw.message : '';
        if (!message.trim()) {
          return [];
        }
        return [createNormalizedMessage({
          kind: 'error',
          content: message,
          sessionId,
          provider: PROVIDER,
        })];
      }

      // `init` and `result` are lifecycle events handled by the runtime.
      return [];
    }

    if (typeof rawMessage === 'string' && rawMessage.trim()) {
      return [createNormalizedMessage({
        kind: 'stream_delta',
        content: rawMessage,
        sessionId,
        provider: PROVIDER,
      })];
    }

    return [];
  }

  /**
   * Fetches a Gemini CLI conversation from its append-only session log.
   *
   * Pagination follows the shared tail contract: offset 0 is the newest page.
   */
  async fetchHistory(
    sessionId: string,
    options: FetchHistoryOptions = {},
  ): Promise<FetchHistoryResult> {
    const { projectPath = '', limit = null, offset = 0 } = options;
    const providerSessionId = options.providerSessionId ?? sessionId;

    try {
      const located = await findGeminiSessionFile(providerSessionId, projectPath);
      if (!located) {
        return { messages: [], total: 0, hasMore: false, offset: 0, limit: null };
      }

      const conversation = await loadGeminiConversation(located.filePath);
      if (!conversation) {
        return { messages: [], total: 0, hasMore: false, offset: 0, limit: null };
      }

      const normalized = this.normalizeConversation(conversation, sessionId);
      const { page, hasMore } = sliceTailPage(normalized, limit, offset);

      return {
        messages: page,
        total: normalized.length,
        hasMore,
        offset,
        limit,
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.warn(`[GeminiProvider] Failed to load session ${sessionId}:`, message);
      return { messages: [], total: 0, hasMore: false, offset: 0, limit: null };
    }
  }

  /**
   * Converts one stored conversation into transport messages.
   *
   * Public so tests can drive normalization from synthetic session logs.
   */
  normalizeConversation(
    conversation: GeminiConversation,
    appSessionId: string | null,
  ): NormalizedMessage[] {
    const messages: NormalizedMessage[] = [];
    const fallbackTime = conversation.startTime ?? new Date().toISOString();

    for (const record of conversation.messages) {
      const timestamp = typeof record.timestamp === 'string' && record.timestamp
        ? normalizeProviderTimestamp(record.timestamp)
        : fallbackTime;
      const baseId = typeof record.id === 'string' && record.id ? record.id : generateMessageId('gemini');

      if (record.type === 'user') {
        this.pushUserMessage(messages, record, baseId, timestamp, appSessionId);
        continue;
      }

      if (record.type === 'error' || record.type === 'warning') {
        const content = readGeminiContentText(record.content);
        if (content.trim()) {
          messages.push(createNormalizedMessage({
            id: baseId,
            sessionId: appSessionId,
            timestamp,
            provider: PROVIDER,
            kind: 'error',
            content,
          }));
        }
        continue;
      }

      if (record.type !== 'gemini') {
        // `info` rows are Gemini's own status notes, not conversation turns.
        continue;
      }

      this.pushGeminiMessage(messages, record, baseId, timestamp, appSessionId);
    }

    return messages;
  }

  /** Normalizes one user row, including attachment path blocks and inline images. */
  private pushUserMessage(
    messages: NormalizedMessage[],
    record: GeminiMessageRecord,
    baseId: string,
    timestamp: string,
    sessionId: string | null,
  ): void {
    const rawText = readGeminiContentText(record.content);
    const parsedImages = parseImagesInputTag(rawText);
    const parsedFiles = parseFilesInputTag(parsedImages.text);
    const text = parsedFiles.text;
    const images = [
      ...readGeminiContentImages(record.content).map((image) => image),
      ...parsedImages.attachments,
    ];
    const files = parsedFiles.attachments;

    const ignored = isIgnoredUserText(text);
    if (ignored && images.length === 0 && files.length === 0) {
      return;
    }

    messages.push(createNormalizedMessage({
      id: baseId,
      sessionId,
      timestamp,
      provider: PROVIDER,
      kind: 'text',
      role: 'user',
      content: ignored ? '' : text,
      images: images.length > 0 ? images : undefined,
      files: files.length > 0 ? files : undefined,
    }));
  }

  /** Normalizes one assistant row: thoughts, text, then its tool calls. */
  private pushGeminiMessage(
    messages: NormalizedMessage[],
    record: GeminiMessageRecord,
    baseId: string,
    timestamp: string,
    sessionId: string | null,
  ): void {
    if (Array.isArray(record.thoughts)) {
      record.thoughts.forEach((thought, index) => {
        const content = readThoughtText(thought);
        if (!content) {
          return;
        }
        const thoughtRecord = readObjectRecord(thought);
        messages.push(createNormalizedMessage({
          id: `${baseId}_thought_${index}`,
          sessionId,
          timestamp: thoughtRecord && typeof thoughtRecord.timestamp === 'string'
            ? normalizeProviderTimestamp(thoughtRecord.timestamp)
            : timestamp,
          provider: PROVIDER,
          kind: 'thinking',
          content,
        }));
      });
    }

    const text = readGeminiContentText(record.content);
    if (text.trim()) {
      messages.push(createNormalizedMessage({
        id: `${baseId}_text`,
        sessionId,
        timestamp,
        provider: PROVIDER,
        kind: 'text',
        role: 'assistant',
        content: text,
      }));
    }

    if (Array.isArray(record.toolCalls)) {
      record.toolCalls.forEach((rawCall, index) => {
        const call = readObjectRecord(rawCall);
        if (!call) {
          return;
        }
        const toolId = typeof call.id === 'string' && call.id
          ? call.id
          : `${baseId}_tool_${index}`;
        const { toolName, toolInput } = normalizeGeminiToolCall(
          typeof call.displayName === 'string' && call.displayName ? call.displayName : call.name,
          call.args,
        );
        const resultText = readGeminiToolResult(call.result, call.resultDisplay);
        messages.push(createNormalizedMessage({
          id: `${baseId}_tool_${index}`,
          sessionId,
          timestamp: typeof call.timestamp === 'string'
            ? normalizeProviderTimestamp(call.timestamp)
            : timestamp,
          provider: PROVIDER,
          kind: 'tool_use',
          toolName,
          toolInput,
          toolId,
          toolResult: resultText
            ? { content: resultText, isError: call.status === 'error' }
            : undefined,
        }));
      });
    }
  }

  /**
   * Exposes the stored model so the models adapter can answer "what is this
   * session running" without parsing the log a second way.
   */
  async readLastModel(sessionId: string, projectPath?: string | null): Promise<string | null> {
    const located = await findGeminiSessionFile(sessionId, projectPath);
    if (!located) {
      return null;
    }
    const conversation = await loadGeminiConversation(located.filePath);
    if (!conversation) {
      return null;
    }
    for (let index = conversation.messages.length - 1; index >= 0; index -= 1) {
      const message = conversation.messages[index];
      if (message.type === 'gemini' && typeof message.model === 'string' && message.model.trim()) {
        return message.model.trim();
      }
    }
    return null;
  }
}
