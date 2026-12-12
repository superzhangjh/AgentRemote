import { notifyRunFailed, notifyRunStopped } from '@/modules/notifications/index.js';
import type {
  AnyRecord,
  ProviderPermissionDecision,
  ProviderRuntimeContext,
  ProviderRuntimeWriter,
} from '@/shared/types.js';
import {
  appendFilesInputTag,
  appendImagesInputTag,
} from '@/shared/image-attachments.js';
import {
  createCompleteMessage,
  createNormalizedMessage,
  readObjectRecord,
} from '@/shared/utils.js';

import {
  bridgeRequest,
  ensureGeminiWebBridge,
  type GeminiWebBridgeHealth,
} from './geminiweb-bridge-client.js';

const POLL_INTERVAL_MS = 1000;
// 与桥的 TURN_TIMEOUT(默认 30 分钟)对齐并留余量。
const MAX_TURN_DURATION_MS = 35 * 60 * 1000;

type TurnSnapshot = {
  status: 'running' | 'queued' | 'done' | 'error' | 'aborted' | 'choices';
  text: string;
  choices: { label: string }[];
  conversationId: string | null;
  error: string | null;
  aborted: boolean;
};

const activeTurns = new Map<string, { turnId: string; controller: AbortController }>();

/** Gemini 选择题审批卡片的 requestId → 决议回调(chat.permission-response 唤醒)。 */
const pendingChoiceDecisions = new Map<string, (decision: ProviderPermissionDecision) => void>();
const CHOICE_QUESTION = '请选择你的答案';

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
  const existingProviderSessionId = context.resolveProviderSessionId(appSessionId);
  // 网页端每个回合都是全新对话(上下文由桥注入历史承载),网页自身的
  // conversationId 每回合都会变;因此锚点由这里生成并稳定复用,网页
  // 返回的 id 仅作调试信息,不再写回绑定。
  const anchorId = existingProviderSessionId
    ?? `gmweb-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  const prompt = buildPrompt(command, options);

  let sessionId = existingProviderSessionId ?? appSessionId;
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
      // 桥刚启动时登录检测可能滞后(watchAuthLoop 首轮要等页面就绪),
      // 轮询等待至多 30 秒再下结论,避免把启动窗口误报成未登录。
      const deadline = Date.now() + 30_000;
      while (!health.loggedIn && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 3000));
        health = await ensureGeminiWebBridge();
      }
    }
    if (!health.loggedIn) {
      await bridgeRequest('POST', '/auth/open').catch(() => {});
      throw new Error('Gemini 网页尚未登录：已在屏幕上打开登录窗口，请完成 Google 登录后重新发送这条消息。');
    }

    emit({ kind: 'status', text: '正在把消息提交到 Gemini 网页会话' });

    // 首轮先建立锚点绑定:后续回合 chat 层会经 resolveProviderSessionId
    // 把同一锚点传回,桥以锚点命名 transcript 并注入历史。
    if (!existingProviderSessionId) {
      sessionId = anchorId;
      if (ws.setSessionId && typeof ws.setSessionId === 'function') {
        ws.setSessionId(anchorId);
      }
      ws.send(createNormalizedMessage({
        kind: 'session_created',
        newSessionId: anchorId,
        sessionId: anchorId,
        provider: 'geminiweb',
      }));
    }

    const accepted = await bridgeRequest<{ ok: boolean; turnId: string }>('POST', '/send', {
      prompt,
      conversationId: anchorId,
    });
    turnId = accepted.turnId;
    if (appSessionId) {
      const tracked = activeTurns.get(appSessionId);
      if (tracked) tracked.turnId = turnId;
    }

    const startedAt = Date.now();
    let lastSeenText = '';
    let snapshot: TurnSnapshot | null = null;
    for (;;) {
      if (controller.signal.aborted) {
        await bridgeRequest('POST', `/turn/${turnId}/abort`).catch(() => {});
        break;
      }
      if (Date.now() - startedAt > MAX_TURN_DURATION_MS) {
        await bridgeRequest('POST', `/turn/${turnId}/abort`).catch(() => {});
        throw new Error('Gemini 网页回合等待超过 35 分钟，已停止。');
      }
      await waitForPoll(POLL_INTERVAL_MS, controller.signal);
      if (controller.signal.aborted) {
        await bridgeRequest('POST', `/turn/${turnId}/abort`).catch(() => {});
        break;
      }
      snapshot = await bridgeRequest<TurnSnapshot & { ok: boolean }>('GET', `/turn/${turnId}`);

      // 文本回传:同一回复单调追加走增量;网页换了新对话(选项提交后、
      // 历史注入后的新回合)则以新段落补发全量。
      if (snapshot.text && snapshot.text !== lastSeenText) {
        if (lastSeenText && snapshot.text.startsWith(lastSeenText)) {
          emit({ kind: 'stream_delta', content: snapshot.text.slice(lastSeenText.length) });
        } else if (lastSeenText) {
          emit({ kind: 'stream_delta', content: `\n\n${snapshot.text}` });
        } else {
          emit({ kind: 'stream_delta', content: snapshot.text });
        }
        lastSeenText = snapshot.text;
      }

      if (snapshot.status === 'choices' && snapshot.choices.length >= 2) {
        // Gemini 出了选择题(radio):映射成 AskUserQuestion 审批卡片,
        // 手机/网页可直接点选,选择会点回网页的选项按钮。
        const requestId = `geminiweb:${turnId}:choice`;
        emit({
          kind: 'permission_request',
          requestId,
          toolName: 'AskUserQuestion',
          input: {
            questions: [{
              question: CHOICE_QUESTION,
              multiSelect: false,
              options: snapshot.choices.map((choice) => ({ label: choice.label })),
            }],
          },
        });
        emit({ kind: 'status', text: 'Gemini 出了选择题，等待你在审批卡片中选择' });
        const decision = await new Promise<ProviderPermissionDecision>((resolve) => {
          pendingChoiceDecisions.set(requestId, resolve);
        });
        if (controller.signal.aborted) {
          await bridgeRequest('POST', `/turn/${turnId}/abort`).catch(() => {});
          break;
        }
        const answers = readObjectRecord(readObjectRecord(decision.updatedInput)?.answers);
        const answerText = typeof answers?.[CHOICE_QUESTION] === 'string' ? answers[CHOICE_QUESTION] as string : '';
        const indices = decision.allow
          ? snapshot.choices
              .map((choice, index) => (answerText.includes(choice.label) ? index : -1))
              .filter((index) => index >= 0)
          : [];
        if (indices.length === 0) {
          emit({ kind: 'status', text: '已跳过选择，结束本回合' });
          await bridgeRequest('POST', `/turn/${turnId}/answer`, { skip: true }).catch(() => {});
        } else {
          emit({ kind: 'status', text: '已提交选择，等待 Gemini 响应' });
          await bridgeRequest('POST', `/turn/${turnId}/answer`, { indices }).catch(() => {});
        }
        emit({ kind: 'permission_resolved', requestId });
        continue;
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

    if (!lastSeenText) {
      // 回合正常结束却没有文本:多半是额度耗尽的静默挂起或页面异常。
      emit({ kind: 'error', content: 'Gemini 未返回文本内容。常见原因:订阅额度已达上限(网页输入框会提示「已达到上限」,额度每日重置)、回复被网页异常中断,或浏览器窗口被关闭。请稍后重试或在 Gemini 网页中确认。' });
      ws.send(createCompleteMessage({ provider: 'geminiweb', sessionId, exitCode: 1 }));
      notifyRunFailed({ userId: ws.userId ?? null, provider: 'geminiweb', sessionId: sessionId || '', error: 'Gemini 未返回文本内容(可能额度已达上限)' } as never);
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
  permissions: {
    /** 选择题决议回调:chat.permission-response 由服务层广播到这里。 */
    resolve(requestId: string, decision: ProviderPermissionDecision): void {
      const resolver = pendingChoiceDecisions.get(requestId);
      if (resolver) {
        pendingChoiceDecisions.delete(requestId);
        resolver(decision);
      }
    },
    listPending(_sessionId: string): unknown[] {
      // 选择题卡片不跨服务重启恢复:重启后 Gemini 会话页里的选项仍在,
      // 用户直接发下一条消息即可继续。
      return [];
    },
  },
};
