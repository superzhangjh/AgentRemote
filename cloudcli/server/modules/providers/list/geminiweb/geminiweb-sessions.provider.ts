import { readFile } from 'node:fs/promises';
import path from 'node:path';

import { GEMINI_WEB_TRANSCRIPTS_DIR } from '@/modules/providers/list/geminiweb/geminiweb-bridge-client.js';
import type { IProviderSessions } from '@/shared/interfaces.js';
import type {
  FetchHistoryOptions,
  FetchHistoryResult,
  NormalizedMessage,
} from '@/shared/types.js';
import {
  createNormalizedMessage,
  normalizeProviderTimestamp,
  readObjectRecord,
  sliceTailPage,
} from '@/shared/utils.js';

const PROVIDER = 'geminiweb';

type TranscriptRow = {
  type: string;
  content?: string;
  ts?: string;
  conversationId?: string | null;
};

/** 读取桥写入的 transcript JSONL（每个网页会话一个文件）。 */
async function readTranscript(providerSessionId: string): Promise<TranscriptRow[]> {
  const safeName = providerSessionId.replace(/[^0-9a-zA-Z_-]/g, '');
  if (!safeName) {
    return [];
  }
  try {
    const raw = await readFile(path.join(GEMINI_WEB_TRANSCRIPTS_DIR, `${safeName}.jsonl`), 'utf8');
    return raw
      .split('\n')
      .filter((line) => line.trim())
      .map((line) => readObjectRecord(JSON.parse(line)) as TranscriptRow | null)
      .filter((row): row is TranscriptRow => Boolean(row));
  } catch {
    return [];
  }
}

/**
 * Gemini 网页版的 live 事件由 runtime 直接以 NormalizedMessage 发出
 * （桥的回复文本没有中间事件协议），这里只承载历史读取。
 */
export class GeminiWebSessionsProvider implements IProviderSessions {
  normalizeMessage(_raw: unknown, _sessionId: string | null): NormalizedMessage[] {
    return [];
  }

  /** 从桥落盘的 transcript 还原会话历史（尾部分页契约与其它 provider 一致）。 */
  async fetchHistory(
    sessionId: string,
    options: FetchHistoryOptions = {},
  ): Promise<FetchHistoryResult> {
    const { limit = null, offset = 0 } = options;
    const providerSessionId = options.providerSessionId ?? sessionId;

    const rows = await readTranscript(providerSessionId);
    const messages: NormalizedMessage[] = [];
    for (const row of rows) {
      const content = (row.content ?? '').trim();
      if (!content) {
        continue;
      }
      const timestamp = row.ts ? normalizeProviderTimestamp(row.ts) : undefined;
      if (row.type === 'user') {
        messages.push(createNormalizedMessage({
          sessionId,
          provider: PROVIDER,
          kind: 'text',
          role: 'user',
          content,
          ...(timestamp ? { timestamp } : {}),
        }));
        continue;
      }
      if (row.type === 'gemini') {
        messages.push(createNormalizedMessage({
          sessionId,
          provider: PROVIDER,
          kind: 'text',
          role: 'assistant',
          content,
          ...(timestamp ? { timestamp } : {}),
        }));
      }
    }

    const { page, hasMore } = sliceTailPage(messages, limit, offset);
    return { messages: page, total: messages.length, hasMore, offset, limit };
  }
}
