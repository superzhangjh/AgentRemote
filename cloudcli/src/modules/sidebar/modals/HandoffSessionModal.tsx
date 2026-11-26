import { useEffect, useState } from 'react';
import { ArrowRight, RefreshCw } from 'lucide-react';
import type { TFunction } from 'i18next';

import { Dialog, DialogContent, DialogTitle, Button, LLMProviderLogo } from '@/shared/ui';
import { api } from '@/shared/api';
import { readEnabledProviders } from '@/shared/selectedProvider';
import { subscribeToUserPreferences } from '@/shared/userSettings';
import type { LLMProvider, SessionWithProvider } from '@/shared/types';
import { PROVIDER_LABELS } from '@/modules/sidebar/utils/sidebarProjectFormatting';

/** Size guard returned by the handoff preview endpoint. */
type HandoffPreview = {
  messageCount: number;
  estimatedTokens: number;
  limitTokens: number;
  overLimit: boolean;
};

/** The new session the handoff created, as returned by the API. */
type HandoffResult = {
  sessionId: string;
  provider: LLMProvider;
  projectPath: string;
  sessionName: string;
};

/** Order the target-agent choices are listed in. */
const HANDOFF_TARGET_ORDER: LLMProvider[] = ['claude', 'codex', 'cursor', 'gemini', 'antigravity', 'opencode', 'kiro'];

/**
 * Parses a JSON response, turning the SPA fallback's HTML into a clear error.
 *
 * An unmatched API route is served by the app's `get('*')` handler, so a stale
 * server that predates these routes answers with `index.html` — whose JSON
 * parse failure ("Unexpected token '<'") says nothing about the real cause.
 */
async function readJsonResponse(response: Response): Promise<any> {
  const contentType = response.headers.get('content-type') ?? '';
  if (!contentType.includes('application/json')) {
    throw new Error('服务端没有返回 JSON，可能是后台服务尚未重新构建并重启（路由不存在）。');
  }
  return response.json();
}

/** Which continuation the dialog performs. */
type ContinuationMode = 'handoff' | 'switch';

type HandoffSessionModalProps = {
  /** The session being handed off, or null when the dialog is closed. */
  session: SessionWithProvider | null;
  onCancel: () => void;
  /** Called with the created session so the caller can open it. */
  onCompleted: (result: HandoffResult) => void;
  /** Whether the task-preserving switch mode is offered; the legacy chat only hands off. */
  allowTaskSwitch?: boolean;
  t: TFunction;
};

/**
 * Dialog used by the sidebar to continue a conversation in a different agent.
 *
 * Two continuations share the dialog:
 * - `handoff` (default): the backend creates a new, independent session for the
 *   chosen agent and carries the whole transcript over as context.
 * - `switch`: the task keeps its identity and the chosen agent joins it as a new
 *   execution session, receiving a structured handoff summary instead of the
 *   full transcript. Switching back to an agent resumes its earlier session.
 *
 * The source session is left untouched in both modes.
 */
export default function HandoffSessionModal({
  session,
  onCancel,
  onCompleted,
  allowTaskSwitch = false,
  t,
}: HandoffSessionModalProps) {
  // Which continuation the user picked; handoff preserves the existing behavior.
  const [mode, setMode] = useState<ContinuationMode>('handoff');
  // The agent the user picked; null until they choose one.
  const [target, setTarget] = useState<LLMProvider | null>(null);
  // The OpenCode instance an OpenCode target will run on, resolved like a new chat.
  const [openCodeServerId, setOpenCodeServerId] = useState<string | null>(null);
  // The model the compression turn runs with. Without it the runtime falls back
  // to the instance default, which can be a free/limited model that returns 429.
  const [targetModel, setTargetModel] = useState<string | null>(null);
  // The size estimate for the picked agent, which drives the over-limit warning.
  const [preview, setPreview] = useState<HandoffPreview | null>(null);
  // True while the estimate is being fetched, so the choices stay disabled.
  const [isLoadingPreview, setIsLoadingPreview] = useState(false);
  // True while the handoff is being created, so it cannot be submitted twice.
  const [isSubmitting, setIsSubmitting] = useState(false);
  // The last request failure, shown inline instead of as an alert.
  const [error, setError] = useState<string | null>(null);
  // Only agents enabled in Settings > Agents may receive this conversation.
  const [enabledProviders, setEnabledProviders] = useState(readEnabledProviders);

  useEffect(() => subscribeToUserPreferences(() => setEnabledProviders(readEnabledProviders())), []);

  // The caller keys this component on the source session id, so opening a
  // different row remounts it and the previous choice cannot leak across rows.
  if (!session) {
    return null;
  }

  const targets = HANDOFF_TARGET_ORDER.filter((provider) => provider !== session.__provider && enabledProviders.includes(provider));

  /**
   * Resolves the OpenCode instance the way a new chat does: the user's saved
   * preference first, otherwise a reachable desktop app, otherwise any server.
   *
   * Without a pinned instance the run falls back to the first configured server,
   * which may be the console CLI instance and leave the turn stuck.
   */
  const resolveOpenCodeServer = async (): Promise<string> => {
    const response = await api.providers.openCodeServers();
    const payload = await readJsonResponse(response);
    if (!response.ok) {
      throw new Error(payload?.error?.message || `HTTP ${response.status}`);
    }
    const servers = (Array.isArray(payload?.data) ? payload.data : []) as Array<{ id: string }>;
    const preferred = window.localStorage.getItem('preferred-open-code-server');
    const desktopServers = servers.filter((server) => server.id.startsWith('service:'));
    const defaults = desktopServers.length ? desktopServers : servers;
    const chosen = defaults.find((server) => server.id === preferred)?.id ?? defaults[0]?.id ?? '';
    if (!chosen) {
      throw new Error(t('handoff.noOpenCodeInstance', {
        defaultValue: '没有可用的 OpenCode 实例，请先在电脑上启动 OpenCode。',
      }));
    }
    return chosen;
  };

  /**
   * Resolves the model the compression turn should use, preferring the user's
   * saved choice for that provider and validating it against what the target
   * instance actually offers. Without this the runtime uses the instance
   * default, which may be a free/limited model that answers with a 429.
   */
  const resolveTargetModel = async (
    provider: LLMProvider,
    serverId: string | null,
  ): Promise<string | null> => {
    const stored = window.localStorage.getItem(`${provider}-model`)?.trim() ?? '';
    try {
      const response = await api.providers.models(
        provider,
        provider === 'opencode' && serverId ? serverId : undefined,
      );
      const payload = await readJsonResponse(response);
      const models = payload?.data?.models as
        | { DEFAULT?: string; OPTIONS?: Array<{ value: string }> }
        | undefined;
      const options = Array.isArray(models?.OPTIONS) ? models.OPTIONS : [];
      if (stored && options.some((option) => option.value === stored)) {
        return stored;
      }
      // The catalog default can be a free model with a hard usage cap (that is
      // what returns 429 on a handoff). Prefer any non-free option when the
      // saved choice is unavailable, so the first turn is not spent on one.
      const fallback = typeof models?.DEFAULT === 'string' ? models.DEFAULT : '';
      const nonFreeFallback = options.find((option) => !/free/i.test(option.value))?.value;
      return (fallback && !/free/i.test(fallback) ? fallback : nonFreeFallback ?? fallback)
        || stored
        || null;
    } catch {
      return stored || null;
    }
  };

  const selectTarget = async (provider: LLMProvider) => {
    setTarget(provider);
    setOpenCodeServerId(null);
    setTargetModel(null);
    setPreview(null);
    setError(null);

    // A task switch sends a structured handoff summary, so there is no
    // transcript-size estimate to fetch; the backend resolves the OpenCode
    // instance and a usable model itself.
    if (mode === 'switch') {
      return;
    }

    setIsLoadingPreview(true);
    try {
      const serverId = provider === 'opencode' ? await resolveOpenCodeServer() : null;
      const model = await resolveTargetModel(provider, serverId);
      const response = await api.previewSessionHandoff(session.id, provider);
      const payload = await readJsonResponse(response);
      if (!response.ok || !payload?.data) {
        throw new Error(payload?.error?.message || `HTTP ${response.status}`);
      }
      setOpenCodeServerId(serverId);
      setTargetModel(model);
      setPreview(payload.data as HandoffPreview);
    } catch (caught) {
      setTarget(null);
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setIsLoadingPreview(false);
    }
  };

  /** Switches mode and clears any target chosen for the other continuation. */
  const changeMode = (next: ContinuationMode) => {
    setMode(next);
    setTarget(null);
    setOpenCodeServerId(null);
    setTargetModel(null);
    setPreview(null);
    setError(null);
  };

  const confirm = async () => {
    if (!target) {
      return;
    }
    setIsSubmitting(true);
    setError(null);
    try {
      if (mode === 'switch') {
        // Resolve the task this session belongs to, then move the task's main
        // agent. The task id is preserved and the handoff is recorded there.
        const taskResponse = await api.tasks.bySession(session.id);
        const taskPayload = await readJsonResponse(taskResponse);
        if (!taskResponse.ok || typeof taskPayload?.data?.taskId !== 'string') {
          throw new Error(taskPayload?.error?.message || `HTTP ${taskResponse.status}`);
        }
        const switchResponse = await api.tasks.switchAgent(taskPayload.data.taskId, {
          provider: target,
        });
        const switchPayload = await readJsonResponse(switchResponse);
        if (!switchResponse.ok || typeof switchPayload?.data?.sessionId !== 'string') {
          throw new Error(switchPayload?.error?.message || `HTTP ${switchResponse.status}`);
        }
        onCompleted(switchPayload.data as HandoffResult);
        return;
      }

      const response = await api.handoffSession(session.id, {
        provider: target,
        allowOverLimit: Boolean(preview?.overLimit),
        ...(target === 'opencode' && openCodeServerId ? { openCodeServerId } : {}),
        ...(targetModel ? { model: targetModel } : {}),
      });
      const payload = await readJsonResponse(response);
      if (!response.ok || typeof payload?.data?.sessionId !== 'string') {
        // The transcript grew past the estimate between the preview and now;
        // flip the warning on so the retry this dialog offers compresses it.
        if (payload?.error?.code === 'HANDOFF_CONTEXT_TOO_LARGE') {
          const details = payload.error.details ?? {};
          setPreview((previous) => ({
            messageCount: previous?.messageCount ?? 0,
            estimatedTokens: details.estimatedTokens ?? previous?.estimatedTokens ?? 0,
            limitTokens: details.limitTokens ?? previous?.limitTokens ?? 0,
            overLimit: true,
          }));
        }
        throw new Error(payload?.error?.message || `HTTP ${response.status}`);
      }
      onCompleted(payload.data as HandoffResult);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
      setIsSubmitting(false);
    }
  };

  const formatTokens = (tokens: number) =>
    tokens >= 1000 ? `${Math.round(tokens / 1000)}k` : String(tokens);

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !isSubmitting) {
          onCancel();
        }
      }}
    >
      <DialogContent className="max-w-md overflow-hidden p-0">
        <DialogTitle className="not-sr-only px-5 pb-1 pt-5 text-base font-semibold text-foreground">
          {t('handoff.title', { defaultValue: '继续或切换 Agent' })}
        </DialogTitle>
        <p className="px-5 pb-3 text-[13px] leading-relaxed text-muted-foreground">
          {mode === 'switch'
            ? t('handoff.switchDescription', {
                defaultValue: '在当前任务中换一个 agent 继续。任务保持不变，新 agent 会收到一份结构化的交接摘要（目标、Git 状态、最近的对话）；以后切回同一 agent 会恢复它之前的会话。',
              })
            : t('handoff.description', {
                defaultValue: '用另一个 agent 新建一个会话继续当前工作。它会先把此前的对话压缩成一份交接摘要，再等你的下一步指令；原会话保持不变。',
              })}
        </p>

        <p className="mx-5 mb-3 rounded-lg bg-muted/40 px-3 py-2 text-xs leading-relaxed text-muted-foreground">
          {t('handoff.sharedRecordsHint', {
            defaultValue: '交接会带上本项目最近的共享工作记忆与笔记索引，新 Agent 可以接着已有结论继续。',
          })}
        </p>

        {allowTaskSwitch && (
          <div className="mx-5 mb-4 flex rounded-lg border border-border bg-muted/30 p-0.5 text-xs">
            <button
              type="button"
              onClick={() => changeMode('handoff')}
              disabled={isSubmitting}
              className={`flex-1 rounded-md px-2 py-1.5 transition-colors ${
                mode === 'handoff' ? 'bg-background text-foreground shadow-sm' : 'text-muted-foreground'
              }`}
            >
              {t('handoff.modeHandoff', { defaultValue: '新建会话' })}
            </button>
            <button
              type="button"
              onClick={() => changeMode('switch')}
              disabled={isSubmitting}
              className={`flex-1 rounded-md px-2 py-1.5 transition-colors ${
                mode === 'switch' ? 'bg-background text-foreground shadow-sm' : 'text-muted-foreground'
              }`}
            >
              {t('handoff.modeSwitch', { defaultValue: '同一任务切换' })}
            </button>
          </div>
        )}

        <>
            <div className="flex flex-col gap-2 px-5 pb-4">
              {!targets.length && (
                <p className="rounded-lg border border-dashed border-border px-3 py-4 text-center text-xs text-muted-foreground">
                  请在设置 · Agents 中启用其他 Agent 后再切换。
                </p>
              )}
              {targets.map((provider) => (
                <button
                  key={provider}
                  type="button"
                  onClick={() => { void selectTarget(provider); }}
                  disabled={isSubmitting || isLoadingPreview}
                  className={`flex items-center gap-2 rounded-lg border px-3 py-2.5 text-left text-sm transition-colors ${
                    target === provider
                      ? 'border-primary bg-primary/10 text-foreground'
                      : 'border-border text-muted-foreground hover:border-border hover:bg-accent hover:text-foreground'
                  } disabled:opacity-60`}
                >
                  <LLMProviderLogo provider={provider} className="h-4 w-4 shrink-0" />
                  <span className="truncate font-medium">{PROVIDER_LABELS[provider]}</span>
                  {target === provider && <ArrowRight className="ml-auto h-3.5 w-3.5 shrink-0" />}
                </button>
              ))}
            </div>

            <div className="px-5 pb-4">
              {mode === 'handoff' && isLoadingPreview && (
                <p className="flex items-center gap-2 text-xs text-muted-foreground">
                  <RefreshCw className="h-3.5 w-3.5 animate-spin" />
                  {t('handoff.estimating', { defaultValue: '正在估算需要带上的对话…' })}
                </p>
              )}

              {mode === 'handoff' && preview && target && (
                <div className="rounded-lg border border-border bg-muted/30 px-3 py-2.5 text-xs text-muted-foreground">
                  <p>
                    {t('handoff.summary', {
                      defaultValue: '{{count}} 条消息 · 约 {{estimated}} tokens（上限约 {{limit}}）',
                      count: preview.messageCount,
                      estimated: formatTokens(preview.estimatedTokens),
                      limit: formatTokens(preview.limitTokens),
                    })}
                  </p>
                  {preview.overLimit && (
                    <p className="mt-1.5 text-amber-600 dark:text-amber-400">
                      {t('handoff.overLimitWarning', {
                        defaultValue: '对话内容超过了 {{target}} 能接受的长度。继续时会压缩为「最初的目标 + 最近的若干轮对话」。',
                        target: PROVIDER_LABELS[target],
                      })}
                    </p>
                  )}
                </div>
              )}

              {error && (
                <p className="mt-2 text-xs text-red-600 dark:text-red-400">{error}</p>
              )}
            </div>

            <div className="flex justify-end gap-2 border-t border-border bg-muted/30 px-5 py-4">
              <Button variant="ghost" onClick={onCancel} disabled={isSubmitting}>
                {t('handoff.cancel', { defaultValue: '取消' })}
              </Button>
              <Button
                onClick={() => { void confirm(); }}
                disabled={
                  !target ||
                  isLoadingPreview ||
                  isSubmitting ||
                  (mode === 'handoff' && target === 'opencode' && !openCodeServerId)
                }
              >
                {isSubmitting
                  ? t('handoff.starting', { defaultValue: '正在创建…' })
                  : mode === 'switch' && target
                    ? t('handoff.switchTo', { defaultValue: '切换到 {{target}}', target: PROVIDER_LABELS[target] })
                    : preview?.overLimit && target
                      ? t('handoff.compressAndContinue', { defaultValue: '压缩并继续' })
                      : target
                        ? t('handoff.continueWith', { defaultValue: '用 {{target}} 继续', target: PROVIDER_LABELS[target] })
                        : t('handoff.continue', { defaultValue: '继续' })}
              </Button>
            </div>
        </>
      </DialogContent>
    </Dialog>
  );
}
