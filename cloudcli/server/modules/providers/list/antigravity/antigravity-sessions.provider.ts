import { restoreAntigravityQuestionTurn } from '@/modules/providers/list/antigravity/antigravity-runtime.provider.js';
import type { IProviderSessions } from '@/shared/interfaces.js';
import type { FetchHistoryOptions, FetchHistoryResult, NormalizedMessage } from '@/shared/types.js';
import {
  createNormalizedMessage,
  readObjectRecord,
  sliceTailPage,
} from '@/shared/utils.js';
import {
  discoverAntigravityConnection,
  readCascadeSteps,
} from '@/modules/providers/list/antigravity/antigravity-client.js';
import {
  parseAntigravityStep,
  type AntigravityParsedStep,
} from '@/modules/providers/list/antigravity/antigravity-steps.js';

const PROVIDER = 'antigravity';

/** Converts one parsed step into transcript messages. */
function stepToMessages(
  parsed: AntigravityParsedStep,
  conversationId: string,
  sessionId: string | null,
): NormalizedMessage[] {
  const messages: NormalizedMessage[] = [];
  const baseId = `${conversationId}:${parsed.index}`;
  const timestamp = parsed.timestamp || new Date().toISOString();

  if (parsed.userText) {
    messages.push(createNormalizedMessage({
      id: `${baseId}:user`,
      sessionId,
      timestamp,
      provider: PROVIDER,
      kind: 'text',
      role: 'user',
      content: parsed.userText,
      images: parsed.userImages,
      files: parsed.userFiles,
    }));
  }

  if (parsed.thinking) {
    messages.push(createNormalizedMessage({
      id: `${baseId}:thinking`,
      sessionId,
      timestamp,
      provider: PROVIDER,
      kind: 'thinking',
      content: parsed.thinking,
    }));
  }

  if (parsed.assistantText) {
    messages.push(createNormalizedMessage({
      id: `${baseId}:text`,
      sessionId,
      timestamp,
      provider: PROVIDER,
      kind: 'text',
      role: 'assistant',
      content: parsed.assistantText,
    }));
  }

  if (parsed.tool) {
    messages.push(createNormalizedMessage({
      id: `${baseId}:tool`,
      sessionId,
      timestamp,
      provider: PROVIDER,
      kind: 'tool_use',
      toolId: parsed.tool.id,
      toolName: parsed.tool.name,
      toolInput: parsed.tool.input,
      toolResult: parsed.tool.result
        ? { content: parsed.tool.result, isError: parsed.tool.isError }
        : undefined,
    }));
  }

  if (parsed.error) {
    messages.push(createNormalizedMessage({
      id: `${baseId}:error`,
      sessionId,
      timestamp,
      provider: PROVIDER,
      kind: 'error',
      content: parsed.error,
    }));
  }

  return messages;
}

/** Provider session adapter backed by Antigravity's trajectory steps. */
export class AntigravitySessionsProvider implements IProviderSessions {
  /**
   * Normalizes one live step. Antigravity has no streaming event protocol that
   * the runtime can consume cheaply; the runtime polls steps and hands each new
   * or updated step here.
   */
  normalizeMessage(rawMessage: unknown, sessionId: string | null): NormalizedMessage[] {
    const parsed = parseAntigravityStep(rawMessage, 0);
    if (!parsed) {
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
    return stepToMessages(parsed, '', sessionId);
  }

  /**
   * Reads a conversation's full trajectory through the Antigravity language
   * server. History is unavailable while the app is closed; the empty page lets
   * the chat reopen when it comes back instead of failing the whole sidebar.
   */
  async fetchHistory(
    sessionId: string,
    options: FetchHistoryOptions = {},
  ): Promise<FetchHistoryResult> {
    const { limit = null, offset = 0 } = options;
    const providerSessionId = options.providerSessionId ?? sessionId;

    try {
      const connection = await discoverAntigravityConnection();
      if (!connection) {
        return { messages: [], total: 0, hasMore: false, offset: 0, limit: null };
      }

      const steps = await readCascadeSteps(providerSessionId, connection);
      await restoreAntigravityQuestionTurn(sessionId, providerSessionId, steps, connection);
      const messages: NormalizedMessage[] = [];
      steps.forEach((step, index) => {
        const parsed = parseAntigravityStep(step, index);
        if (!parsed) {
          return;
        }
        messages.push(...stepToMessages(parsed, providerSessionId, sessionId));
      });

      const { page, hasMore } = sliceTailPage(messages, limit, offset);
      return {
        messages: page,
        total: messages.length,
        hasMore,
        offset,
        limit,
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.warn(`[AntigravityProvider] Failed to load session ${sessionId}:`, message);
      return { messages: [], total: 0, hasMore: false, offset: 0, limit: null };
    }
  }

  /**
   * Reads token usage from the conversation's planner steps.
   *
   * Exported for the token-usage service, which needs the same trajectory but
   * only the aggregated counts.
   */
  async readTokenUsage(sessionId: string): Promise<{
    inputTokens: number;
    outputTokens: number;
    cachedTokens: number;
  } | null> {
    const connection = await discoverAntigravityConnection();
    if (!connection) {
      return null;
    }
    const steps = await readCascadeSteps(sessionId, connection);
    let inputTokens = 0;
    let outputTokens = 0;
    let cachedTokens = 0;
    for (const step of steps) {
      const metadata = readObjectRecord(readObjectRecord(step)?.metadata);
      const usage = readObjectRecord(metadata?.modelUsage);
      if (!usage) {
        continue;
      }
      inputTokens += readUsage(usage.inputTokens);
      outputTokens += readUsage(usage.outputTokens);
      cachedTokens += readUsage(usage.cachedTokens ?? usage.cachedContentTokenCount);
    }
    return { inputTokens, outputTokens, cachedTokens };
  }
}

/** Reads a numeric model-usage field, which Antigravity stores as a string. */
function readUsage(value: unknown): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}
