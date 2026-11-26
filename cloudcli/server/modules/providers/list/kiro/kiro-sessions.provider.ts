import { parseFilesInputTag, parseImagesInputTag } from '@/shared/image-attachments.js';
import type { IProviderSessions } from '@/shared/interfaces.js';
import type { FetchHistoryOptions, FetchHistoryResult, NormalizedMessage } from '@/shared/types.js';
import {
  createNormalizedMessage,
  generateMessageId,
  readObjectRecord,
  sliceTailPage,
} from '@/shared/utils.js';
import {
  isIgnoredKiroUserText,
  readKiroContentText,
  readKiroStoredSession,
  type KiroConversation,
  type KiroTurn,
} from '@/modules/providers/list/kiro/kiro-session-files.js';

const PROVIDER = 'kiro';

/** ACP `SessionUpdate` kinds Kiro emits through `--output-format stream-json`. */
const ACP_MESSAGE_CHUNK = 'agent_message_chunk';
const ACP_THOUGHT_CHUNK = 'agent_thought_chunk';
const ACP_USER_CHUNK = 'user_message_chunk';
const ACP_TOOL_CALL = 'tool_call';

type KiroStreamEnvelope = {
  sessionId?: string | null;
  update: Record<string, unknown>;
};

/**
 * Unwraps one stream-json line into its ACP update.
 *
 * Kiro prints either a full JSON-RPC notification
 * (`{jsonrpc, method:'session/update', params:{sessionId, update}}`) or the
 * update object itself, so both envelopes are accepted.
 */
export function readKiroStreamEnvelope(raw: unknown): KiroStreamEnvelope | null {
  const record = readObjectRecord(raw);
  if (!record) {
    return null;
  }

  const params = readObjectRecord(record.params);
  // Kiro's stream-json wrapper puts the ACP payload under `data`
  // (`{type:'sessionUpdate', data:{sessionId, update}}`), while a raw ACP
  // notification puts it under `params`.
  const data = readObjectRecord(record.data);

  const update = readObjectRecord(params?.update)
    ?? readObjectRecord(data?.update)
    ?? (typeof data?.sessionUpdate === 'string' ? data : null)
    ?? readObjectRecord(record.update)
    ?? record;

  if (typeof update.sessionUpdate !== 'string') {
    return null;
  }

  const sessionIdCandidate =
    (typeof params?.sessionId === 'string' ? params.sessionId : null)
    ?? (typeof data?.sessionId === 'string' ? data.sessionId : null)
    ?? (typeof record.sessionId === 'string' ? record.sessionId : null)
    ?? (typeof update.sessionId === 'string' ? update.sessionId : null);

  return {
    sessionId: sessionIdCandidate,
    update,
  };
}

/** Joins ACP content blocks into display text. */
function readUpdateContentText(content: unknown): string {
  if (Array.isArray(content)) {
    return content
      .map((entry) => readUpdateContentText(entry))
      .filter((entry) => entry.trim().length > 0)
      .join('\n');
  }

  const record = readObjectRecord(content);
  if (!record) {
    return readKiroContentText(content);
  }

  // ACP tool results wrap their payload one level deeper.
  if (record.type === 'content') {
    return readUpdateContentText(record.content);
  }
  if (record.type === 'text' && typeof record.text === 'string') {
    return record.text;
  }
  if (record.type === 'diff') {
    return '';
  }

  return readKiroContentText(record);
}

function readTokenUsage(update: Record<string, unknown>, sessionId: string | null): NormalizedMessage | null {
  const usage = readObjectRecord(update.usage) ?? update;
  const totalTokens = Number(usage.totalTokens ?? usage.used ?? 0);
  const inputTokens = Number(usage.inputTokens ?? 0);
  const outputTokens = Number(usage.outputTokens ?? usage.output_tokens ?? 0);
  const used = Number.isFinite(totalTokens) && totalTokens > 0
    ? totalTokens
    : inputTokens + outputTokens;

  if (!Number.isFinite(used) || used <= 0) {
    return null;
  }

  return createNormalizedMessage({
    kind: 'status',
    text: 'token_budget',
    sessionId,
    provider: PROVIDER,
    tokenBudget: {
      used,
      total: null,
      inputTokens: inputTokens || undefined,
      outputTokens: outputTokens || undefined,
    },
  });
}

/** Session indexer and live event normalizer for the Kiro CLI. */
export class KiroSessionsProvider implements IProviderSessions {
  /**
   * Normalizes Kiro stream-json events.
   *
   * Kiro prints ACP `session/update` notifications. Persisted history is read
   * from the Kiro conversation store in `fetchHistory`.
   */
  normalizeMessage(rawMessage: unknown, sessionId: string | null): NormalizedMessage[] {
    if (typeof rawMessage === 'string' && rawMessage.trim()) {
      return [createNormalizedMessage({
        kind: 'stream_delta',
        content: rawMessage,
        sessionId,
        provider: PROVIDER,
      })];
    }

    const envelope = readKiroStreamEnvelope(rawMessage);
    if (!envelope) {
      return [];
    }

    const { update } = envelope;
    const updateSessionId = envelope.sessionId ?? sessionId;
    const sessionUpdate = update.sessionUpdate as string;

    if (sessionUpdate === ACP_MESSAGE_CHUNK) {
      const text = readUpdateContentText(update.content);
      if (!text.trim()) {
        return [];
      }
      return [createNormalizedMessage({
        kind: 'stream_delta',
        content: text,
        sessionId: updateSessionId,
        provider: PROVIDER,
      })];
    }

    if (sessionUpdate === ACP_THOUGHT_CHUNK) {
      const text = readUpdateContentText(update.content);
      if (!text.trim()) {
        return [];
      }
      return [createNormalizedMessage({
        kind: 'thinking',
        content: text,
        sessionId: updateSessionId,
        provider: PROVIDER,
      })];
    }

    if (sessionUpdate === ACP_USER_CHUNK) {
      // The user's own turn is rendered from the send, not replayed from the CLI.
      return [];
    }

    if (sessionUpdate === ACP_TOOL_CALL) {
      const toolId = typeof update.toolCallId === 'string' && update.toolCallId
        ? update.toolCallId
        : generateMessageId('kiro_tool');
      const status = typeof update.status === 'string' ? update.status : '';
      const title = typeof update.title === 'string' && update.title.trim()
        ? update.title.trim()
        : typeof update.kind === 'string' && update.kind.trim()
          ? update.kind.trim()
          : 'tool';

      if (status === 'completed' || status === 'failed') {
        const output = readUpdateContentText(update.content)
          || readKiroContentText(update.rawOutput);
        return [createNormalizedMessage({
          kind: 'tool_result',
          toolId,
          toolName: title,
          content: output,
          isError: status === 'failed',
          sessionId: updateSessionId,
          provider: PROVIDER,
        })];
      }

      return [createNormalizedMessage({
        kind: 'tool_use',
        toolId,
        toolName: title,
        toolInput: update.rawInput ?? update.input,
        sessionId: updateSessionId,
        provider: PROVIDER,
      })];
    }

    if (sessionUpdate === 'usage_update') {
      const usageMessage = readTokenUsage(update, updateSessionId);
      return usageMessage ? [usageMessage] : [];
    }

    return [];
  }

  /**
   * Reads a Kiro conversation from its local store.
   *
   * Offset 0 is the newest page, matching the shared tail-pagination contract.
   */
  async fetchHistory(
    sessionId: string,
    options: FetchHistoryOptions = {},
  ): Promise<FetchHistoryResult> {
    const { limit = null, offset = 0 } = options;
    const providerSessionId = options.providerSessionId ?? sessionId;

    try {
      const conversation = await readKiroStoredSession(providerSessionId);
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
      console.warn(`[KiroProvider] Failed to load session ${sessionId}:`, message);
      return { messages: [], total: 0, hasMore: false, offset: 0, limit: null };
    }
  }

  /** Converts a stored conversation into transport messages. */
  normalizeConversation(
    conversation: KiroConversation,
    appSessionId: string | null,
  ): NormalizedMessage[] {
    const messages: NormalizedMessage[] = [];
    const fallbackTime = conversation.updatedAt ?? new Date().toISOString();

    conversation.turns.forEach((turn, index) => {
      const timestamp = turn.timestamp ?? fallbackTime;
      const baseId = `kiro_${conversation.sessionId}_${index}`;
      this.pushTurn(messages, turn, baseId, timestamp, appSessionId);
    });

    return messages;
  }

  private pushTurn(
    messages: NormalizedMessage[],
    turn: KiroTurn,
    baseId: string,
    timestamp: string,
    sessionId: string | null,
  ): void {
    if (turn.role === 'user') {
      const parsedImages = parseImagesInputTag(turn.content);
      const parsedFiles = parseFilesInputTag(parsedImages.text);
      const text = parsedFiles.text;
      const images = parsedImages.attachments;
      const files = parsedFiles.attachments;
      const ignored = isIgnoredKiroUserText(text);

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
        ...(images.length > 0 ? { images } : {}),
        ...(files.length > 0 ? { files } : {}),
      }));
      return;
    }

    (turn.thinking ?? []).forEach((thought, thoughtIndex) => {
      if (!thought.trim()) {
        return;
      }
      messages.push(createNormalizedMessage({
        id: `${baseId}_thought_${thoughtIndex}`,
        sessionId,
        timestamp,
        provider: PROVIDER,
        kind: 'thinking',
        content: thought,
      }));
    });

    if (turn.content.trim()) {
      messages.push(createNormalizedMessage({
        id: `${baseId}_text`,
        sessionId,
        timestamp,
        provider: PROVIDER,
        kind: 'text',
        role: 'assistant',
        content: turn.content,
      }));
    }

    (turn.tools ?? []).forEach((tool, toolIndex) => {
      messages.push(createNormalizedMessage({
        id: `${baseId}_tool_${toolIndex}`,
        sessionId,
        timestamp,
        provider: PROVIDER,
        kind: 'tool_use',
        toolName: tool.name,
        toolInput: tool.input,
        toolId: tool.id ?? `${baseId}_tool_${toolIndex}`,
        ...(tool.output
          ? { toolResult: { content: tool.output, isError: tool.isError === true } }
          : {}),
      }));
    });
  }
}
