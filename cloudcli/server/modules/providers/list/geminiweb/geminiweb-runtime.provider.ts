import { notifyRunFailed, notifyRunStopped } from '@/modules/notifications/index.js';
import type {
  AnyRecord,
  ProviderRuntimeContext,
  ProviderRuntimeWriter,
} from '@/shared/types.js';
import {
  appendFilesInputTag,
  appendImagesInputTag,
} from '@/shared/image-attachments.js';
import { createCompleteMessage, createNormalizedMessage } from '@/shared/utils.js';

import {
  bridgeRequest,
  ensureGeminiWebBridge,
  type GeminiWebBridgeHealth,
} from './geminiweb-bridge-client.js';

const POLL_INTERVAL_MS = 1000;
const MAX_TURN_DURATION_MS = 12 * 60 * 1000;

type TurnSnapshot = {
  status: 'running' | 'done' | 'error' | 'aborted';
  text: string;
  conversationId: string | null;
  error: string | null;
  aborted: boolean;
};

const activeTurns = new Map<string, { turnId: string; controller: AbortController }>();

/** Builds the prompt, appending attachment paths when this turn carries them. */
function buildPrompt(command: string, options: AnyRecord): string {
  let prompt = command;
  if (Array.isArray(options.images) && options.images.length > 0) {
    prompt = appendImagesInputTag(prompt, options.images);
  }
  if (Array.isArray(options.files) && options.files.length > 0) {
    prompt = appendFilesInputTag(prompt, options.files);
  }
  return prompt;
}

function waitForPoll(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve();
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Runs one Gemini Web conversation turn.
 *
 * 网页版没有逐工具确认弹窗，权限模式仅为 UI 兼容保留。回合流程：
 * 确保桥进程就绪 → 未登录时前置浏览器窗口并报错 → 提交 prompt →
 * 轮询桥的回合快照，把新增文本以 stream_delta 推给前端 → 完成后绑定
 * provider 会话（网页 conversationId）。
 */
export async function spawnGeminiWeb(
  command: string,
  options: AnyRecord,
  ws: ProviderRuntimeWriter,
  context: ProviderRuntimeContext,
): Promise<void> {
  const appSessionId = typeof options.sessionId === 'string' ? options.sessionId : null;
  const providerSessionId = context.resolveProviderSessionId(appSessionId);
  const prompt = buildPrompt(command, options);

  let sessionId = providerSessionId ?? appSessionId;
  let turnId: string | null = null;
  const controller = new AbortController();
  if (appSessionId) {
    activeTurns.set(appSessionId, { turnId: '', controller });
  }

  const emit = (fields: AnyRecord): void => {
    ws.send(createNormalizedMessage({
      provider: 'geminiweb',
      sessionId,
      ...fields,
    } as never));
  };

  try {
    let health: GeminiWebBridgeHealth;
    try {
      health = await ensureGeminiWebBridge();
    } catch (error) {
      throw new Error(`Gemini 网页桥不可用：${error instanceof Error ? error.message : String(error)}`);
    }
    if (controller.signal.aborted) return;

    if (!health.loggedIn) {
      await bridgeRequest('POST', '/auth/open').catch(() => {});
      throw new Error('Gemini 网页尚未登录：已在屏幕上打开登录窗口，请完成 Google 登录后重新发送这条消息。');
    }

    emit({ kind: 'status', text: '正在把消息提交到 Gemini 网页会话' });
    const accepted = await bridgeRequest<{ ok: boolean; turnId: string }>('POST', '/send', {
      prompt,
      conversationId: providerSessionId,
    });
    turnId = accepted.turnId;
    if (appSessionId) {
      const tracked = activeTurns.get(appSessionId);
      if (tracked) tracked.turnId = turnId;
    }

    const startedAt = Date.now();
    let emittedLength = 0;
    let snapshot: TurnSnapshot | null = null;
    for (;;) {
      if (controller.signal.aborted) {
        await bridgeRequest('POST', `/turn/${turnId}/abort`).catch(() => {});
        break;
      }
      if (Date.now() - startedAt > MAX_TURN_DURATION_MS) {
        await bridgeRequest('POST', `/turn/${turnId}/abort`).catch(() => {});
        throw new Error('Gemini 网页回合等待超过 12 分钟，已停止。');
      }
      await waitForPoll(POLL_INTERVAL_MS, controller.signal);
      if (controller.signal.aborted) {
        await bridgeRequest('POST', `/turn/${turnId}/abort`).catch(() => {});
        break;
      }
      snapshot = await bridgeRequest<TurnSnapshot & { ok: boolean }>('GET', `/turn/${turnId}`);

      if (snapshot.conversationId && snapshot.conversationId !== providerSessionId) {
        const nextSessionId = snapshot.conversationId;
        sessionId = nextSessionId;
        if (ws.setSessionId && typeof ws.setSessionId === 'function') {
          ws.setSessionId(nextSessionId);
        }
        ws.send(createNormalizedMessage({
          kind: 'session_created',
          newSessionId: nextSessionId,
          sessionId: nextSessionId,
          provider: 'geminiweb',
        }));
      }

      if (snapshot.text.length > emittedLength) {
        const delta = snapshot.text.slice(emittedLength);
        emittedLength = snapshot.text.length;
        emit({ kind: 'stream_delta', content: delta });
      }

      if (snapshot.status === 'done' || snapshot.status === 'aborted') break;
      if (snapshot.status === 'error') {
        const raw = snapshot.error ?? 'Gemini 网页回合失败';
        // 订阅额度耗尽时网页会停止生成;把这类失败翻译成明确的等待指引。
        const friendly = /quota|rate.?limit|exhaust|额度|上限/i.test(raw)
          ? `Gemini 网页额度已用完或达到上限,请等订阅额度刷新后再试。(${raw})`
          : raw;
        throw new Error(friendly);
      }
    }

    if (controller.signal.aborted) {
      ws.send(createCompleteMessage({ provider: 'geminiweb', sessionId, exitCode: 0, aborted: true }));
      notifyRunStopped({ userId: ws.userId ?? null, provider: 'geminiweb', sessionId: sessionId || '' } as never);
      return;
    }

    emit({ kind: 'status', text: '回合完成' });
    ws.send(createCompleteMessage({ provider: 'geminiweb', sessionId, exitCode: 0 }));
  } catch (error) {
    if (controller.signal.aborted) {
      ws.send(createCompleteMessage({ provider: 'geminiweb', sessionId, exitCode: 0, aborted: true }));
      notifyRunStopped({ userId: ws.userId ?? null, provider: 'geminiweb', sessionId: sessionId || '', stopReason: 'aborted' } as never);
      return;
    }
    const message = error instanceof Error ? error.message : String(error);
    emit({ kind: 'error', content: message });
    ws.send(createCompleteMessage({ provider: 'geminiweb', sessionId, exitCode: 1 }));
    notifyRunFailed({ userId: ws.userId ?? null, provider: 'geminiweb', sessionId: sessionId || '', error: message } as never);
    throw error;
  } finally {
    if (appSessionId && activeTurns.get(appSessionId)?.controller === controller) {
      activeTurns.delete(appSessionId);
    }
  }
}

export function abortGeminiWebSession(sessionId: string): boolean {
  const tracked = activeTurns.get(sessionId);
  if (!tracked) {
    return false;
  }
  tracked.controller.abort();
  if (tracked.turnId) {
    void bridgeRequest('POST', `/turn/${tracked.turnId}/abort`).catch(() => {});
  }
  return true;
}

export const geminiWebRuntime = {
  run: (
    command: string,
    options: AnyRecord,
    writer: ProviderRuntimeWriter,
    context: ProviderRuntimeContext,
  ) => spawnGeminiWeb(command, options, writer, context),
  abort: (sessionId: string) => abortGeminiWebSession(sessionId),
};
