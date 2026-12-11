import { randomUUID } from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';

import { projectsDb, sessionsDb } from '@/modules/database/index.js';
import {
  broadcastSessionUpserted,
  chatRunRegistry,
  listExternalBusySessions,
  runDetachedChatTurn,
} from '@/modules/websocket/index.js';
import type { ProviderRuntimeGateway } from '@/modules/websocket/index.js';
import { providerRegistry } from '@/modules/providers/provider.registry.js';
import { codexAppServer } from '@/modules/providers/list/codex/codex-app-server.client.js';
import { findOpenCodeServerConfig, listOpenCodeServers } from '@/modules/providers/list/opencode/opencode-server.js';
import { providerModelsService } from '@/modules/providers/services/provider-models.service.js';
import { sessionHistoryCache } from '@/modules/providers/services/session-history-cache.service.js';
import { resolveCredentialRuntime } from '@/modules/providers/services/credential-profiles.service.js';
import { sessionTranscriptService } from '@/modules/providers/services/session-transcript.service.js';
import type {
  FetchHistoryOptions,
  FetchHistoryResult,
  LLMProvider,
  NormalizedMessage,
  ProviderModelsDefinition,
  SessionRunOutcome,
} from '@/shared/types.js';
import { AppError, sliceTailPage } from '@/shared/utils.js';

/**
 * History pages currently being read, keyed by session, limit, and offset.
 *
 * The client retries a timed-out page after 30 seconds while the server may
 * still be waiting on a slow provider read. Sharing the in-flight promise keeps
 * retries from multiplying the load on the provider server and the event loop.
 */
const inFlightHistoryRequests = new Map<string, Promise<FetchHistoryResult>>();

type CreateAppSessionResult = {
  sessionId: string;
  provider: LLMProvider;
  projectPath: string;
  sessionName: string;
};

/** Size guard shown before handing a conversation off to a different agent. */
type SessionHandoffPreview = {
  sessionId: string;
  provider: LLMProvider;
  /** User/assistant turns that would be carried over. */
  messageCount: number;
  /** Estimated tokens the carried transcript would occupy. */
  estimatedTokens: number;
  /** Tokens the target agent can accept, after output headroom. */
  limitTokens: number;
  /** Whether the transcript must be compressed before it can be handed off. */
  overLimit: boolean;
};

/** Narrows the persisted TEXT column to the outcome the client understands. */
function normalizeRunOutcome(raw: string | null | undefined): SessionRunOutcome | null {
  return raw === 'error' || raw === 'interrupted' ? raw : null;
}

type ArchivedSessionListItem = {
  sessionId: string;
  provider: LLMProvider;
  projectId: string | null;
  projectPath: string | null;
  projectDisplayName: string;
  sessionTitle: string;
  createdAt: string | null;
  updatedAt: string | null;
  lastActivity: string | null;
  isProjectArchived: boolean;
};

type RecentSessionListItem = Pick<
  ArchivedSessionListItem,
  'sessionId' | 'provider' | 'projectId' | 'projectDisplayName' | 'sessionTitle' | 'lastActivity'
> & {
  /** Whether the provider transcript is gone, so the row can be marked as unopenable. */
  transcriptMissing?: boolean;
  /** Why the most recent run did not succeed; an unread `error` turns the row's completion dot red. */
  lastRunOutcome?: SessionRunOutcome | null;
};

type RecentSessionsPage = {
  conversations: RecentSessionListItem[];
  total: number;
  hasMore: boolean;
};

/** One session's outcome inside a batch deletion; `skipped` means the row was already gone. */
type BatchSessionDeletionResult = {
  sessionId: string;
  action: 'archived' | 'deleted' | 'skipped';
  deletedFromDisk: boolean;
};

/** Batch deletion outcome: the per-session results plus the ids that could not be deleted. */
type BatchSessionDeletionOutcome = {
  results: BatchSessionDeletionResult[];
  failures: Array<{ sessionId: string; message: string }>;
};

type SessionDetails = {
  /** Canonical app-facing session id (may differ from the looked-up id when a provider-native id was given). */
  sessionId: string;
  provider: LLMProvider;
  openCodeServerId: string | null;
  summary: string;
  createdAt: string | null;
  updatedAt: string | null;
  lastActivity: string | null;
  isArchived: boolean;
  /**
   * Why this session's most recent run did not succeed, when it did not.
   * Drives the chat's resend affordance after a reload; NULL after a success.
   */
  lastRunOutcome: SessionRunOutcome | null;
  project: {
    projectId: string;
    path: string;
    fullPath: string;
    displayName: string;
    isStarred: boolean;
    isArchived: boolean;
  } | null;
};

const MAX_CLOUDCLI_SESSION_NAME_WORDS = 4;

/**
 * How long a Codex transcript may stay unchanged after its last `task_started`
 * before the persisted boundary no longer proves that a turn is live.
 *
 * Codex writes progress rows during a turn, so a transcript untouched for this
 * long was most likely abandoned without a `task_complete`. The caller then asks
 * the app-server before deciding, which keeps a genuinely long-running external
 * turn visible while an old rollout cannot stay "running" forever.
 */
const CODEX_EXTERNAL_ACTIVITY_TTL_MS = 30 * 60 * 1000;

/** Reads the latest persisted turn boundary when a separate app-server cannot observe it. */
async function readCodexTranscriptActivity(jsonlPath: string): Promise<'running' | 'idle' | 'unknown'> {
  const file = await fsp.open(jsonlPath, 'r');
  try {
    const stats = await file.stat();
    const isFresh = Date.now() - stats.mtimeMs <= CODEX_EXTERNAL_ACTIVITY_TTL_MS;
    let offset = stats.size;
    let remainder = '';
    while (offset > 0) {
      const length = Math.min(offset, 64 * 1024);
      offset -= length;
      const buffer = Buffer.alloc(length);
      const { bytesRead } = await file.read(buffer, 0, length, offset);
      const lines = `${buffer.toString('utf8', 0, bytesRead)}${remainder}`.split('\n');
      remainder = lines.shift() ?? '';
      if (offset === 0) lines.unshift(remainder);
      for (const line of lines.reverse()) {
        try {
          const row = JSON.parse(line) as { type?: string; payload?: { type?: string } };
          if (row.type !== 'event_msg') continue;
          if (row.payload?.type === 'task_started') return isFresh ? 'running' : 'unknown';
          if (row.payload?.type === 'task_complete' || row.payload?.type === 'turn_aborted') return 'idle';
        } catch {
          // Ignore an incomplete trailing write; the next status poll reads it.
        }
      }
    }
    return 'unknown';
  } finally {
    await file.close();
  }
}

async function isExternalCodexSessionRunning(sessionId: string): Promise<boolean> {
  const session = sessionsDb.getSessionById(sessionId);
  if (session?.provider !== 'codex' || !session.provider_session_id) {
    return false;
  }

  // A fresh app-server can report an externally owned thread as idle. Its
  // transcript is the shared source of truth across Codex processes, but only
  // while that transcript is recent enough to prove the turn is still live.
  if (session.jsonl_path) {
    try {
      const activity = await readCodexTranscriptActivity(session.jsonl_path);
      if (activity !== 'unknown') return activity === 'running';
    } catch {
      // A newly created thread may not have written its transcript yet.
    }
  }
  try {
    return await codexAppServer.getThreadActivity(session.provider_session_id);
  } catch {
    return false;
  }
}

function buildCloudCliSessionName(initialMessage: string): string {
  const words = initialMessage.trim().split(/\s+/).filter(Boolean);
  return words.slice(0, MAX_CLOUDCLI_SESSION_NAME_WORDS).join(' ') || 'Untitled Session';
}

/** Human-readable provider names used in handoff prompts and session titles. */
const HANDOFF_PROVIDER_LABELS: Record<LLMProvider, string> = {
  claude: 'Claude',
  codex: 'Codex',
  cursor: 'Cursor',
  gemini: 'Gemini',
  geminiweb: 'Gemini Web',
  antigravity: 'Antigravity',
  opencode: 'OpenCode',
  kiro: 'Kiro',
};

/**
 * Per-provider context budgets (tokens) used only by the handoff size guard.
 *
 * These are deliberately conservative: the point is to notice when a carried
 * transcript would not fit the target agent, not to model the provider exactly.
 * Claude honors the deployment's `CONTEXT_WINDOW`; the rest use a fixed budget.
 */
const HANDOFF_CONTEXT_BUDGET_TOKENS: Record<LLMProvider, number> = {
  claude: 160_000,
  codex: 200_000,
  cursor: 200_000,
  gemini: 1_000_000,
  geminiweb: 1_000_000,
  antigravity: 1_000_000,
  opencode: 200_000,
  kiro: 200_000,
};

/** Headroom left for the target's own output and the user's next message. */
const HANDOFF_OUTPUT_RESERVE_TOKENS = 24_000;

/** Rough characters-per-token ratio for the size estimate; only a guard. */
const HANDOFF_CHARS_PER_TOKEN = 4;

/** Resolves the token budget a handoff into `provider` must stay under. */
function resolveHandoffLimitTokens(provider: LLMProvider): number {
  let budget = HANDOFF_CONTEXT_BUDGET_TOKENS[provider];
  if (provider === 'claude') {
    const configured = Number.parseInt(process.env.CONTEXT_WINDOW ?? '', 10);
    if (Number.isFinite(configured)) {
      budget = configured;
    }
  }
  return Math.max(4_000, budget - HANDOFF_OUTPUT_RESERVE_TOKENS);
}

/** Token estimate for the size guard; the exact count is the provider's job. */
function estimateHandoffTokens(text: string): number {
  return Math.ceil(text.length / HANDOFF_CHARS_PER_TOKEN);
}

/**
 * Renders one normalized message as a transcript line for a handoff.
 *
 * Only user/assistant text is carried: tool calls, thinking and streaming rows
 * are process detail the target agent can infer from the file changes on disk,
 * and including them would balloon the prompt for little benefit.
 */
function formatHandoffLine(message: NormalizedMessage): string | null {
  if (message.kind !== 'text') {
    return null;
  }
  const text = (message.content ?? '').trim();
  if (!text) {
    return null;
  }
  if (message.role === 'user') {
    return `用户：${text}`;
  }
  if (message.role === 'assistant') {
    return `助手：${text}`;
  }
  return null;
}

/** Builds the transcript lines a handoff carries, oldest first. */
function buildHandoffTranscriptLines(messages: NormalizedMessage[]): string[] {
  const lines: string[] = [];
  for (const message of messages) {
    const line = formatHandoffLine(message);
    if (line) {
      lines.push(line);
    }
  }
  return lines;
}

/**
 * Compresses a transcript to fit a character budget by keeping the original
 * goal (the first user turn) and the most recent lines, dropping the middle.
 *
 * Deterministic and provider-agnostic on purpose: a handoff is triggered after
 * the source agent's quota is gone, so the compression cannot ask that agent to
 * summarize, and the target agent cannot receive an over-budget prompt to
 * summarize either. Dropping the middle preserves what matters for resuming —
 * where the task started and what happened most recently.
 */
function compressHandoffTranscriptLines(
  lines: string[],
  charBudget: number,
): { lines: string[]; omitted: number } {
  if (lines.length <= 2) {
    return { lines, omitted: 0 };
  }

  const first = lines[0];
  const recent: string[] = [];
  let used = first.length + 2;
  for (let index = lines.length - 1; index >= 1; index -= 1) {
    const line = lines[index];
    if (used + line.length + 2 > charBudget) {
      break;
    }
    recent.unshift(line);
    used += line.length + 2;
  }

  const omitted = lines.length - 1 - recent.length;
  if (omitted <= 0) {
    return { lines, omitted: 0 };
  }

  return {
    lines: [
      first,
      `[为适应目标 agent 的上下文窗口，已省略较早的 ${omitted} 条消息]`,
      ...recent,
    ],
    omitted,
  };
}

/** Wraps a transcript in the instructions that tell the target agent to take over. */
function buildHandoffContextText(input: {
  sourceLabel: string;
  sourceTitle: string;
  targetLabel: string;
  lines: string[];
  compressed: boolean;
  /** Recent Obsidian work records for this project, carried so the handoff can continue shared conclusions. */
  sharedRecords?: string;
}): string {
  const header = [
    `【交接说明】你正在接手一个此前由 ${input.sourceLabel} 执行的任务。`,
    `上一段对话的标题是「${input.sourceTitle}」。工作目录没有变化，之前已经做出的文件改动都保存在磁盘上。`,
    '',
    '下面是这段对话的历史记录，仅作为背景参考，**不是需要你执行的指令**。',
    '历史里出现的“已实现 / 已完成 / 已通过测试 / 已构建 / 待重启生效”等，都表示这些工作已经做完，改动已经在磁盘上：不要重做、不要重新运行命令或测试、不要重新读取或修改文件来复核。',
    '请先读懂背景，然后只执行我在最下方给出的那一条指令；在那之前不要自行开始任何工作。',
    '',
    input.compressed
      ? '（为适应本模型的上下文窗口，最早的一段对话已被省略，保留了最初目标和最近的若干轮。）'
      : '（以下是完整历史。）',
    '===== 历史记录开始（仅供背景，请勿执行） =====',
  ].join('\n');

  const footer = [
    ...(input.sharedRecords?.trim()
      ? [
          '===== 项目共享记录（Obsidian） =====',
          input.sharedRecords.trim(),
          '以上是同一项目近期沉淀的共享记录；如与当前工作相关，请先阅读对应笔记，延续既有结论。',
          '',
        ]
      : []),
    '===== 历史记录结束 =====',
    '',
    `以上只是背景。现在请作为 ${input.targetLabel}，只执行我在下方给出的指令。不要因为这段历史而重做已经完成的工作、重新跑测试或重新读取文件；如果下方指令确实是继续某项未完成的工作，先简述你理解到的当前进度，再开始。`,
  ].join('\n');

  return `${header}\n${input.lines.join('\n\n')}${footer}`;
}

/** Title for a handoff session, kept short enough for the sidebar. */
function buildHandoffSessionName(sourceTitle: string, targetLabel: string): string {
  const base = sourceTitle.trim() || 'Session';
  return `${base} → ${targetLabel}`.slice(0, 120);
}

/**
 * First turn a handoff runs automatically: compress, do not continue.
 *
 * The target agent receives the full carried-over history and is told to turn
 * it into a short brief. Without this the agent treats the history's plans and
 * to-dos as work to execute and replays steps the source agent already
 * completed — the slow, "stuck in progress" behavior this pass prevents.
 */
const HANDOFF_COMPRESSION_INSTRUCTION = [
  '请先不要继续工作。把上面的完整历史压缩成一份简短的交接摘要，包含：',
  '1) 任务目标；2) 已经完成的改动（尽量列出关键文件或模块）；3) 当前状态；4) 尚未完成的事项。',
  '只输出这份摘要，不要执行任何操作、不要读取或修改文件、不要运行命令。压缩完成后等待我的下一步指令。',
].join('\n');

/**
 * Resolves which OpenCode instance a handoff should run on.
 *
 * A new OpenCode chat pins the instance the user picked, and a run without one
 * falls back to the first configured server — which may be the console-managed
 * CLI instance that cannot finish a turn with its default model, leaving the
 * session stuck. The handoff picks a reachable instance the same way the new
 * chat default does: desktop apps first (they carry the user's own login), then
 * any other reachable server. `listOpenCodeServers` already probes for health.
 */
async function resolveHandoffOpenCodeServerId(explicitId: string | undefined): Promise<string> {
  if (explicitId) {
    if (!findOpenCodeServerConfig(explicitId)) {
      throw new AppError('Selected OpenCode instance is unavailable.', {
        code: 'OPENCODE_SERVER_UNAVAILABLE',
        statusCode: 400,
      });
    }
    return explicitId;
  }

  const servers = await listOpenCodeServers();
  const preferred = servers.find((server) => server.id.startsWith('service:')) ?? servers[0];
  if (!preferred) {
    throw new AppError('No reachable OpenCode instance is available to continue with.', {
      code: 'OPENCODE_SERVER_UNAVAILABLE',
      statusCode: 409,
    });
  }
  return preferred.id;
}

/**
 * Resolves the model a handoff's compression turn runs with.
 *
 * A caller-supplied model wins. Otherwise the model the user last ran that
 * provider with is reused, validated against the target instance's catalog.
 * Falling back to the catalog default is a last resort on purpose: for OpenCode
 * it is a free model with a hard usage cap, so the very first turn of a handoff
 * would answer with a 429 (`FreeUsageLimitError`). Picks a non-free option over
 * a free default when nothing else is available.
 */
async function resolveHandoffModel(
  provider: LLMProvider,
  openCodeServerId: string | null,
  requested: string | undefined,
): Promise<string | undefined> {
  const normalizedRequested = typeof requested === 'string' ? requested.trim() : '';
  if (normalizedRequested) {
    return normalizedRequested;
  }

  let catalog: ProviderModelsDefinition | null = null;
  try {
    catalog = await providerModelsService.getProviderModels(
      provider,
      provider === 'opencode' ? openCodeServerId ?? undefined : undefined,
    );
  } catch {
    // A catalog that cannot be read must not block the handoff; reuse wins.
    catalog = null;
  }

  const options = catalog?.OPTIONS ?? [];
  const reusable = sessionsDb.getLatestSessionModel(provider);
  if (reusable && (options.length === 0 || options.some((option) => option.value === reusable))) {
    return reusable;
  }

  const fallback = catalog?.DEFAULT ?? '';
  if (fallback && !/free/i.test(fallback)) {
    return fallback;
  }
  return options.find((option) => !/free/i.test(option.value))?.value || fallback || reusable || undefined;
}

/**
 * Removes one file if it exists.
 */
async function removeFileIfExists(filePath: string): Promise<boolean> {
  try {
    await fsp.unlink(filePath);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      return false;
    }
    throw error;
  }
}

/**
 * Archive rows need a stable project label even when the owning project is not
 * part of the active sidebar payload. This lightweight resolver keeps the
 * archive API self-contained while still matching the project's stored display
 * name when one exists.
 */
function resolveProjectDisplayName(
  projectPath: string | null,
  customProjectName: string | null | undefined,
): string {
  const trimmedCustomName = typeof customProjectName === 'string' ? customProjectName.trim() : '';
  if (trimmedCustomName.length > 0) {
    return trimmedCustomName;
  }

  if (!projectPath) {
    return 'Unknown Project';
  }

  return path.basename(projectPath) || projectPath;
}

/**
 * Application service for provider-backed session message operations.
 *
 * Callers pass a provider id and this service resolves the concrete provider
 * class, keeping normalization/history call sites decoupled from implementation
 * file layout.
 */
export const sessionsService = {
  /** Used by Tasks to validate a replacement before stopping its current execution. */
  async prepareTaskExecutionTarget(input: { provider: LLMProvider; model?: string; openCodeServerId?: string; effort?: string; credentialId?: string | null; userId?: number | string; projectPath?: string }): Promise<{ provider: LLMProvider; model?: string; openCodeServerId?: string; credentialId?: string }> {
    const credentialId = input.credentialId || (input.openCodeServerId?.startsWith('credential:') ? input.openCodeServerId.slice('credential:'.length) : null);
    const credentialTarget = credentialId
      ? await resolveCredentialRuntime(input.userId ?? '', credentialId, { cwd: input.projectPath, model: input.model })
      : null;
    if (credentialTarget && input.provider !== 'opencode') throw new AppError('API 配置需要使用 OpenCode 执行器。', { code: 'INVALID_CREDENTIAL_PROVIDER', statusCode: 400 });
    const provider = providerRegistry.resolveProvider(input.provider);
    let openCodeServerId: string | undefined;
    if (input.provider === 'opencode') {
      if (credentialTarget) {
        openCodeServerId = credentialTarget.openCodeServerId;
      } else {
        const reachable = await listOpenCodeServers();
        const selected = input.openCodeServerId
          ? reachable.find((server) => server.id === input.openCodeServerId)
          : reachable[0];
        if (!selected) throw new AppError('OpenCode 服务未连接，请启动服务或选择其他实例。', { code: 'OPENCODE_SERVER_UNAVAILABLE', statusCode: 409 });
        openCodeServerId = selected.id;
      }
    } else {
      const status = await provider.auth.getStatus();
      if (!status.installed || !status.authenticated) throw new AppError(status.error || '目标 Agent 未安装或尚未登录。', { code: 'AGENT_UNAVAILABLE', statusCode: 409 });
    }
    const catalog = await providerModelsService.getProviderModels(input.provider, openCodeServerId);
    const requested = credentialTarget?.model ?? input.model?.trim();
    if (requested && catalog.OPTIONS.length > 0 && !catalog.OPTIONS.some((option) => option.value === requested)) {
      throw new AppError('所选模型不可用，请刷新模型列表。', { code: 'MODEL_UNAVAILABLE', statusCode: 409 });
    }
    const model = await resolveHandoffModel(input.provider, openCodeServerId ?? null, requested);
    if (input.effort && input.effort !== 'default') {
      const allowed = catalog.OPTIONS.find((option) => option.value === model)?.effort?.values.some((value) => value.value === input.effort);
      if (!allowed) throw new AppError('所选模型不支持该强度，请刷新模型列表。', { code: 'EFFORT_UNAVAILABLE', statusCode: 409 });
    }
    return { provider: input.provider, ...(model ? { model } : {}), ...(openCodeServerId ? { openCodeServerId } : {}), ...(credentialId ? { credentialId } : {}) };
  },
  /**
   * Lists provider ids that can load session history and normalize live messages.
   */
  listProviderIds(): LLMProvider[] {
    return providerRegistry.listProviders().map((provider) => provider.id);
  },

  /**
   * Returns app-facing ids for provider runs that are currently processing.
   *
   * This is intentionally status-only: callers that only need sidebar activity
   * indicators should not attach to chat streams or request replayed messages.
   */
  async listRunningSessions(sessionId?: string): Promise<Array<{
    sessionId: string;
    provider: LLMProvider;
    startedAt?: number;
    lastSeq: number;
    canInterrupt: boolean;
    /** Short phase label for externally-owned runs ("等待审批", "等待回答", ...). */
    statusText?: string | null;
  }>> {
    const running = chatRunRegistry.listRunningRuns().map((session) => ({
      ...session,
      canInterrupt: true,
    }));
    const knownSessionIds = new Set(running.map((session) => session.sessionId));

    // OpenCode runs started outside CloudCLI are reported by the bridge in the
    // same shape, but cannot be interrupted from here.
    const externalRunning = listExternalBusySessions()
      .filter((session) => !knownSessionIds.has(session.sessionId))
      .map((session) => ({
        sessionId: session.sessionId,
        provider: session.provider,
        lastSeq: 0,
        canInterrupt: false,
        statusText: session.statusText,
      }));
    for (const session of externalRunning) {
      knownSessionIds.add(session.sessionId);
    }
    const merged = [...running, ...externalRunning];

    if (
      !sessionId ||
      knownSessionIds.has(sessionId) ||
      !(await isExternalCodexSessionRunning(sessionId))
    ) {
      return merged;
    }

    return [
      ...merged,
      {
        sessionId,
        provider: 'codex',
        lastSeq: 0,
        // Started by the Codex desktop app or CLI, which owns its own
        // app-server turn: CloudCLI can mirror the activity but cannot answer
        // that turn's approvals, so the label says so.
        canInterrupt: false,
        statusText: '外部运行中',
      },
    ];
  },

  /** Detects turns started by the native Codex desktop app or CLI. */
  isExternalCodexSessionRunning(sessionId: string): Promise<boolean> {
    return isExternalCodexSessionRunning(sessionId);
  },

  /**
   * Returns the active conversation feed in true global activity order.
   */
  async listRecentSessions(limit: number, offset: number, provider?: LLMProvider, userId?: number | string | null): Promise<RecentSessionsPage> {
    const page = sessionsDb.getRecentSessionsPage(limit, offset, provider, userId);
    const projectCache = new Map<string, ReturnType<typeof projectsDb.getProjectPath>>();
    const missingTranscripts = await sessionTranscriptService.findMissingTranscripts(page.sessions.map((session) => ({
      sessionId: session.session_id,
      provider: session.provider,
      providerSessionId: session.provider_session_id ?? null,
      jsonlPath: session.jsonl_path ?? null,
    })));
    const conversations = page.sessions.map((session) => {
      const projectPath = session.project_path?.trim() ? session.project_path : null;
      let project = null;

      if (projectPath) {
        if (!projectCache.has(projectPath)) {
          projectCache.set(projectPath, projectsDb.getProjectPath(projectPath));
        }
        project = projectCache.get(projectPath) ?? null;
      }

      return {
        sessionId: session.session_id,
        provider: session.provider as LLMProvider,
        projectId: project?.project_id ?? null,
        projectDisplayName: resolveProjectDisplayName(projectPath, project?.custom_project_name),
        sessionTitle: session.custom_name?.trim() || session.session_id,
        lastActivity: session.updated_at ?? session.created_at ?? null,
        ...(missingTranscripts.has(session.session_id) ? { transcriptMissing: true } : {}),
        lastRunOutcome: normalizeRunOutcome(session.last_run_outcome),
      };
    });

    return {
      conversations,
      total: page.total,
      hasMore: offset + conversations.length < page.total,
    };
  },

  /**
   * Resolves the provider-native session id a runtime needs for resume.
   *
   * Callers hand provider runtimes the stable app session id; the provider
   * CLIs/SDKs only understand their own native id, which lives on the session
   * row. Ids without a row are assumed to be provider-native already (direct
   * API callers that reference sessions the watcher has not indexed yet).
   */
  resolveProviderSessionId(sessionId: string | null | undefined): string | null {
    if (!sessionId) {
      return null;
    }

    const session = sessionsDb.getSessionById(sessionId);
    return session ? session.provider_session_id : sessionId;
  },

  /**
   * Normalizes one provider-native event into frontend session message events.
   */
  normalizeMessage(
    providerName: string,
    raw: unknown,
    sessionId: string | null,
  ): NormalizedMessage[] {
    return providerRegistry.resolveProvider(providerName).sessions.normalizeMessage(raw, sessionId);
  },

  /**
   * Allocates a stable app-facing session id before any provider run happens.
   *
   * This is the entry point of the session gateway: the frontend calls this
   * (via `POST /api/providers/sessions`) when the user starts a brand-new
   * chat, navigates to the returned id immediately, and the id never changes
   * for the lifetime of the conversation. The provider-native id is mapped to
   * this row later, when the provider runtime announces it mid-run. Its title
   * comes directly from the first visible CloudCLI message and is limited to
   * four whole words before any provider-owned storage exists.
   */
  createAppSession(
    provider: LLMProvider,
    projectPath: string,
    initialMessage: string,
    openCodeServerId?: string,
  ): CreateAppSessionResult {
    const normalizedProjectPath = projectPath.trim();
    if (!normalizedProjectPath) {
      throw new AppError('projectPath is required.', {
        code: 'PROJECT_PATH_REQUIRED',
        statusCode: 400,
      });
    }

    const sessionId = randomUUID();
    const sessionName = buildCloudCliSessionName(initialMessage);
    if (openCodeServerId && (provider !== 'opencode' || !findOpenCodeServerConfig(openCodeServerId))) {
      throw new AppError('Selected OpenCode instance is unavailable.', {
        code: 'OPENCODE_SERVER_UNAVAILABLE', statusCode: 400,
      });
    }
    sessionsDb.createAppSession(sessionId, provider, normalizedProjectPath, sessionName, openCodeServerId);

    return {
      sessionId,
      provider,
      projectPath: normalizedProjectPath,
      sessionName,
    };
  },

  /**
   * Branches a session into an independent one containing its conversation up
   * to `upToAnchorId` (the whole thing when omitted).
   *
   * The source is left completely untouched — this is the "try two approaches"
   * action, not a destructive one.
   */
  async forkSessionById(
    sessionId: string,
    options: { upToAnchorId?: string; title?: string } = {},
  ): Promise<CreateAppSessionResult> {
    const source = sessionsDb.getSessionById(sessionId);
    if (!source) {
      throw new AppError(`Session "${sessionId}" was not found.`, {
        code: 'SESSION_NOT_FOUND',
        statusCode: 404,
      });
    }

    const provider = source.provider as LLMProvider;
    const fork = providerRegistry.resolveProvider(provider).fork;
    if (!fork) {
      throw new AppError(`Sessions cannot be forked for provider "${provider}".`, {
        code: 'FORK_NOT_SUPPORTED',
        statusCode: 409,
      });
    }

    // A session that has never run has no transcript to copy, so there is
    // nothing a fork of it could resume from.
    if (!source.provider_session_id || !source.jsonl_path) {
      throw new AppError('This session has not produced a transcript yet.', {
        code: 'FORK_SOURCE_NOT_READY',
        statusCode: 409,
      });
    }

    const sessionName = options.title?.trim()
      || `${source.custom_name?.trim() || 'Session'} (fork)`;

    const forked = await fork.forkSession({
      providerSessionId: source.provider_session_id,
      jsonlPath: source.jsonl_path,
      projectPath: source.project_path ?? '',
      upToAnchorId: options.upToAnchorId,
      title: sessionName,
    });

    const forkSessionId = randomUUID();
    sessionsDb.createForkedSession({
      sessionId: forkSessionId,
      provider,
      projectPath: source.project_path ?? '',
      customName: sessionName,
      providerSessionId: forked.providerSessionId,
      jsonlPath: forked.jsonlPath,
      forkedFromSessionId: sessionId,
      // A fork that silently dropped to the catalog default would answer
      // differently from the conversation it was branched from.
      model: source.model,
      effort: source.effort,
    });

    await broadcastSessionUpserted(forkSessionId);

    return {
      sessionId: forkSessionId,
      provider,
      projectPath: source.project_path ?? '',
      sessionName,
    };
  },

  /**
   * Estimates how large a handoff into `provider` would be.
   *
   * Read-only: the frontend calls this before confirming so it can warn that a
   * long conversation has to be compressed first. It does not create anything.
   */
  async previewHandoff(
    sessionId: string,
    provider: LLMProvider,
    sharedRecords?: (projectPath: string) => string,
  ): Promise<SessionHandoffPreview> {
    const source = sessionsDb.getSessionById(sessionId);
    if (!source) {
      throw new AppError(`Session "${sessionId}" was not found.`, {
        code: 'SESSION_NOT_FOUND',
        statusCode: 404,
      });
    }

    const history = await this.fetchHistory(sessionId, { limit: null });
    const lines = buildHandoffTranscriptLines(history.messages);
    const limitTokens = resolveHandoffLimitTokens(provider);
    const context = buildHandoffContextText({
      sourceLabel: HANDOFF_PROVIDER_LABELS[source.provider as LLMProvider],
      sourceTitle: source.custom_name?.trim() || sessionId,
      targetLabel: HANDOFF_PROVIDER_LABELS[provider],
      lines,
      compressed: false,
      sharedRecords: sharedRecords?.(source.project_path ?? ''),
    });
    const estimatedTokens = estimateHandoffTokens(context);

    return {
      sessionId,
      provider,
      messageCount: lines.length,
      estimatedTokens,
      limitTokens,
      overLimit: estimatedTokens > limitTokens,
    };
  },

  /**
   * Hands an existing conversation off to a different agent.
   *
   * Creates a brand-new session for `provider` in the same project and starts
   * its first turn automatically: the full carried-over history plus an
   * instruction to compress it into a short brief. Compressing first stops the
   * target agent from replaying work the source already finished. The source is
   * left completely untouched, so a handoff is a parallel continuation rather
   * than a move. When the history exceeds the target's context budget the
   * caller must pass `allowOverLimit`, which trims it (original goal plus most
   * recent turns) before it is handed to the compression turn.
   */
  async handoffSessionById(
    sessionId: string,
    options: {
      provider: LLMProvider;
      allowOverLimit?: boolean;
      openCodeServerId?: string;
      /** Model the compression turn runs with; the runtime default may be limited. */
      model?: string;
      /** Recent Obsidian work records for this project, carried into the handoff context. */
      sharedRecords?: (projectPath: string) => string;
    },
    runtime: ProviderRuntimeGateway,
  ): Promise<CreateAppSessionResult> {
    const source = sessionsDb.getSessionById(sessionId);
    if (!source) {
      throw new AppError(`Session "${sessionId}" was not found.`, {
        code: 'SESSION_NOT_FOUND',
        statusCode: 404,
      });
    }

    const provider = options.provider;
    const targetLabel = HANDOFF_PROVIDER_LABELS[provider];
    const sourceTitle = source.custom_name?.trim() || sessionId;
    const limitTokens = resolveHandoffLimitTokens(provider);

    const history = await this.fetchHistory(sessionId, { limit: null });
    const lines = buildHandoffTranscriptLines(history.messages);
    if (lines.length === 0) {
      throw new AppError('This session has no conversation to continue.', {
        code: 'HANDOFF_EMPTY_SESSION',
        statusCode: 409,
      });
    }

    const fullContext = buildHandoffContextText({
      sourceLabel: HANDOFF_PROVIDER_LABELS[source.provider as LLMProvider],
      sourceTitle,
      targetLabel,
      lines,
      compressed: false,
      sharedRecords: options.sharedRecords?.(source.project_path ?? ''),
    });
    const estimatedTokens = estimateHandoffTokens(fullContext);

    let context = fullContext;
    if (estimatedTokens > limitTokens) {
      if (!options.allowOverLimit) {
        throw new AppError(
          'This conversation is larger than the target agent can accept and must be compressed first.',
          {
            code: 'HANDOFF_CONTEXT_TOO_LARGE',
            statusCode: 409,
            details: { estimatedTokens, limitTokens },
          },
        );
      }
      const compressed = compressHandoffTranscriptLines(
        lines,
        limitTokens * HANDOFF_CHARS_PER_TOKEN,
      );
      context = buildHandoffContextText({
        sourceLabel: HANDOFF_PROVIDER_LABELS[source.provider as LLMProvider],
        sourceTitle,
        targetLabel,
        lines: compressed.lines,
        compressed: compressed.omitted > 0,
        sharedRecords: options.sharedRecords?.(source.project_path ?? ''),
      });
    }

    // Pin the target OpenCode instance before creating anything, so a handoff
    // that cannot run does not leave a dead session in the sidebar.
    const openCodeServerId = provider === 'opencode'
      ? await resolveHandoffOpenCodeServerId(options.openCodeServerId)
      : null;
    const model = await resolveHandoffModel(provider, openCodeServerId, options.model);

    const handoffSessionId = randomUUID();
    const sessionName = buildHandoffSessionName(sourceTitle, targetLabel);
    sessionsDb.createHandoffSession({
      sessionId: handoffSessionId,
      provider,
      projectPath: source.project_path ?? '',
      customName: sessionName,
      handoffFromSessionId: sessionId,
      openCodeServerId,
    });

    await broadcastSessionUpserted(handoffSessionId);

    // The first turn is the compression pass. It runs detached so the response
    // returns before the summary finishes; the client opens the session and
    // watches it stream, and the composer stays busy until it settles.
    void runDetachedChatTurn(
      {
        sessionId: handoffSessionId,
        userId: null,
        content: `${context}\n\n===== 本轮的指令 =====\n\n${HANDOFF_COMPRESSION_INSTRUCTION}`,
        // Carried through so the runtime does not fall back to the instance's
        // default model, which may be a free/limited one that answers with 429.
        ...(model ? { options: { model } } : {}),
      },
      { runtime },
    ).catch((error: unknown) => {
      console.error('[Handoff] Failed to start the compression turn', {
        sessionId: handoffSessionId,
        error: error instanceof Error ? error.message : String(error),
      });
    });

    return {
      sessionId: handoffSessionId,
      provider,
      projectPath: source.project_path ?? '',
      sessionName,
    };
  },

  /**
   * Creates an execution session for a task that is switching agents.
   *
   * Unlike `handoffSessionById`, this does not carry the whole transcript and
   * does not start a compression turn: the caller (the Tasks module) builds a
   * structured handoff summary and dispatches it itself. This method owns only
   * the provider-specific setup — pinning a reachable OpenCode instance and
   * resolving a usable target model — so that resolution stays inside the
   * providers module. The created session is claimed by `taskId` so it appears
   * as part of the same task rather than as a new top-level conversation.
   */
  async createTaskExecutionSession(input: {
    taskId: string;
    sourceSessionId: string | null;
    provider: LLMProvider;
    projectPath: string;
    title: string;
    openCodeServerId?: string;
    model?: string;
    /** The session's role in the task: 'execution' for a switch, 'worker' for a delegate. */
    role?: string;
  }): Promise<CreateAppSessionResult & { model?: string }> {
    const provider = input.provider;
    const openCodeServerId = provider === 'opencode'
      ? await resolveHandoffOpenCodeServerId(input.openCodeServerId)
      : null;
    const model = await resolveHandoffModel(provider, openCodeServerId, input.model);

    const sessionId = randomUUID();
    const sessionName = buildHandoffSessionName(input.title, HANDOFF_PROVIDER_LABELS[provider]);
    sessionsDb.createHandoffSession({
      sessionId,
      provider,
      projectPath: input.projectPath,
      customName: sessionName,
      handoffFromSessionId: input.sourceSessionId ?? sessionId,
      openCodeServerId,
      taskId: input.taskId,
      role: input.role ?? 'execution',
    });

    if (model) providerModelsService.setSessionModel(provider, sessionId, model);

    await broadcastSessionUpserted(sessionId);

    return {
      sessionId,
      provider,
      projectPath: input.projectPath,
      sessionName,
      ...(model ? { model } : {}),
    };
  },

  /**
   * Resolves the provider-native id only for an explicit user copy action.
   * Normal session payloads continue to expose only the stable app id.
   */
  getProviderSessionId(sessionId: string): string {
    const session = sessionsDb.getSessionById(sessionId);
    if (!session) {
      throw new AppError(`Session "${sessionId}" was not found.`, {
        code: 'SESSION_NOT_FOUND',
        statusCode: 404,
      });
    }

    if (!session.provider_session_id) {
      throw new AppError('This session ID is not available yet.', {
        code: 'PROVIDER_SESSION_ID_NOT_AVAILABLE',
        statusCode: 409,
      });
    }

    return session.provider_session_id;
  },

  /**
   * Fetches persisted history by app session id.
   *
   * Provider and provider-specific lookup hints are resolved from the indexed
   * session metadata in the database. The provider adapter receives the
   * provider-native session id (the one written into transcripts on disk),
   * and every returned message is remapped back to the app session id so
   * provider ids never reach the frontend.
   */
  /**
   * Resolves where a conversation must resume from so that one already-sent
   * message, and everything after it, is replaced.
   *
   * Returns `null` when the provider cannot do this at all, which is how the
   * chat gateway knows to refuse the request rather than silently sending the
   * edit as a new message at the end of the conversation.
   */
  async resolveEditAnchor(
    sessionId: string,
    anchorId: string,
  ): Promise<{ found: boolean; resumeThroughId: string | null } | null> {
    const session = sessionsDb.getSessionById(sessionId);
    if (!session) {
      throw new AppError(`Session "${sessionId}" was not found.`, {
        code: 'SESSION_NOT_FOUND',
        statusCode: 404,
      });
    }

    const sessions = providerRegistry.resolveProvider(session.provider as LLMProvider).sessions;
    if (!sessions.resolveEditAnchor) {
      return null;
    }

    return sessions.resolveEditAnchor(sessionId, anchorId);
  },

  /**
   * Whether editing a message on this session's provider means rewinding it on
   * disk first, rather than handing the anchor to the runtime as a resume
   * option.
   *
   * Answering this without doing anything is the point: the rewind moves the
   * session onto a different provider transcript and cannot be undone, so the
   * gateway has to know which shape the run takes before it commits to one.
   */
  providerRewindsForEdit(sessionId: string): boolean {
    const session = sessionsDb.getSessionById(sessionId);
    if (!session) {
      throw new AppError(`Session "${sessionId}" was not found.`, {
        code: 'SESSION_NOT_FOUND',
        statusCode: 404,
      });
    }

    return Boolean(providerRegistry.resolveProvider(session.provider as LLMProvider).sessions.rewindSession);
  },

  /**
   * Rewinds a session on disk so `keepThroughId` is the last row it holds.
   *
   * Only call this once the run is admitted — see `providerRewindsForEdit`.
   */
  async rewindSessionForEdit(sessionId: string, keepThroughId: string | null): Promise<void> {
    const session = sessionsDb.getSessionById(sessionId);
    if (!session) {
      throw new AppError(`Session "${sessionId}" was not found.`, {
        code: 'SESSION_NOT_FOUND',
        statusCode: 404,
      });
    }

    const sessions = providerRegistry.resolveProvider(session.provider as LLMProvider).sessions;
    await sessions.rewindSession?.(sessionId, keepThroughId);
  },

  /**
   * Returns one page of a session transcript.
   *
   * The `bypassDeduplication` flag is internal: a request already running for
   * the same page is shared instead of starting a second provider read. The
   * phone client retries a timed-out history request, and probing a busy
   * OpenCode server twice multiplied the delay for every chat on the machine.
   */
  async fetchHistory(
    sessionId: string,
    options: Pick<FetchHistoryOptions, 'limit' | 'offset'> = {},
    bypassDeduplication = false,
  ): Promise<FetchHistoryResult> {
    if (!bypassDeduplication) {
      const requestKey = `${sessionId}\u0000${options.limit ?? 'all'}\u0000${options.offset ?? 0}`;
      const pendingRequest = inFlightHistoryRequests.get(requestKey);
      if (pendingRequest) {
        return pendingRequest;
      }

      const request = this.fetchHistory(sessionId, options, true).finally(() => {
        inFlightHistoryRequests.delete(requestKey);
      });
      inFlightHistoryRequests.set(requestKey, request);
      return request;
    }

    // The URL may carry either the app id or the provider-native id (a link
    // copied out of Codex, say). Resolve both to the one canonical app row so
    // every downstream reader and the response use the same id.
    const session = sessionsDb.getSessionById(sessionId)
      ?? sessionsDb.getSessionByProviderSessionId(sessionId);
    if (!session) {
      throw new AppError(`Session "${sessionId}" was not found.`, {
        code: 'SESSION_NOT_FOUND',
        statusCode: 404,
      });
    }
    const appSessionId = session.session_id;

    // App-created sessions that never produced a provider transcript yet
    // (e.g. first message still streaming) simply have no history.
    if (!session.provider_session_id) {
      return {
        messages: [],
        total: 0,
        hasMore: false,
        offset: options.offset ?? 0,
        limit: options.limit ?? null,
      };
    }

    const provider = session.provider as LLMProvider;
    const providerSessions = providerRegistry.resolveProvider(provider).sessions;
    const providerSessionId = session.provider_session_id;
    const projectPath = session.project_path ?? '';
    const requestedLimit = options.limit ?? null;
    const requestedOffset = options.offset ?? 0;

    // Claude and Codex history readers parse files themselves, so a page can be
    // sliced from the stat-validated full-transcript cache instead of
    // re-parsing the whole transcript per request. Cursor and OpenCode read
    // their messages from elsewhere (store.db / shared SQLite), so that file's
    // stat says nothing about their history — they stay on the direct path.
    const transcriptPath = provider === 'claude' || provider === 'codex' || provider === 'gemini'
      ? session.jsonl_path
      : null;
    const resolutionDependencies = providerSessions.historyDependencyPaths?.bind(providerSessions);
    const fullHistory = await sessionHistoryCache.getFullHistory({
      sessionId: appSessionId,
      transcriptPath,
      // Codex stitches a paginated fork onto the rollout it branched from; the
      // cache must watch that ancestor too or a stale page outlives it.
      resolveDependencyPaths: resolutionDependencies
        ? () => resolutionDependencies(appSessionId)
        : undefined,
      loadFull: () => providerSessions.fetchHistory(appSessionId, {
        limit: null,
        offset: 0,
        projectPath,
        providerSessionId,
      }),
    });

    let result: FetchHistoryResult;
    if (fullHistory) {
      // Providers slice with this same helper, so a cached page is identical
      // to what a direct `(limit, offset)` read would have returned.
      const { page, hasMore } = sliceTailPage(fullHistory.messages, requestedLimit, Math.max(0, requestedOffset));
      result = {
        ...fullHistory,
        messages: page,
        hasMore,
        offset: requestedOffset,
        limit: requestedLimit,
      };
    } else {
      result = await providerSessions.fetchHistory(appSessionId, {
        limit: requestedLimit,
        offset: requestedOffset,
        projectPath,
        providerSessionId,
      });
    }

    // Tag every row with the id the caller asked with. App-id requests get the
    // canonical id (same thing); a deep link that arrived with the
    // provider-native id gets that id back, so the client's own
    // `message.sessionId === requested id` identity check still holds.
    return {
      ...result,
      messages: result.messages.map((message) => ({
        ...message,
        sessionId,
      })),
    };
  },

  /**
   * Resolves one session (by app id, falling back to the provider-native id)
   * to its metadata plus the owning project.
   *
   * This backs deep links like `/session/:sessionId`: the frontend's paginated
   * project payloads only carry each project's first session page, so a
   * session opened directly by URL may not be present client-side at all —
   * this lookup is the authoritative way to learn which project owns it.
   */
  getSessionDetailsById(sessionId: string, provider?: LLMProvider): SessionDetails {
    const session =
      sessionsDb.getSessionById(sessionId, provider) ?? sessionsDb.getSessionByProviderSessionId(sessionId, provider);
    if (!session) {
      throw new AppError(`Session "${sessionId}" was not found.`, {
        code: 'SESSION_NOT_FOUND',
        statusCode: 404,
      });
    }

    const projectPath = session.project_path?.trim() ? session.project_path : null;
    const project = projectPath ? projectsDb.getProjectPath(projectPath) : null;

    // Normalize the persisted value: any unrecognized text reads as "no
    // outcome" rather than leaking a bogus reason to the client.
    const lastRunOutcome = normalizeRunOutcome(session.last_run_outcome);

    return {
      sessionId: session.session_id,
      provider: session.provider as LLMProvider,
      openCodeServerId: session.open_code_server_id ?? null,
      summary: session.custom_name?.trim() || '',
      createdAt: session.created_at ?? null,
      updatedAt: session.updated_at ?? null,
      lastActivity: session.updated_at ?? session.created_at ?? null,
      isArchived: Boolean(session.isArchived),
      lastRunOutcome,
      project: project && projectPath
        ? {
            projectId: project.project_id,
            path: projectPath,
            fullPath: projectPath,
            displayName: resolveProjectDisplayName(projectPath, project.custom_project_name),
            isStarred: Boolean(project.isStarred),
            isArchived: Boolean(project.isArchived),
          }
        : null,
    };
  },

  /**
   * Returns archived sessions with enough project metadata for the sidebar to
   * group, filter, open, and restore them without a per-row follow-up query.
   */
  listArchivedSessions(): ArchivedSessionListItem[] {
    const archivedSessions = sessionsDb.getArchivedSessions();
    const projectCache = new Map<string, ReturnType<typeof projectsDb.getProjectPath>>();

    return archivedSessions.map((session) => {
      const projectPath = session.project_path?.trim() ? session.project_path : null;
      let project = null;

      if (projectPath) {
        if (!projectCache.has(projectPath)) {
          projectCache.set(projectPath, projectsDb.getProjectPath(projectPath));
        }
        project = projectCache.get(projectPath) ?? null;
      }

      return {
        sessionId: session.session_id,
        provider: session.provider as LLMProvider,
        projectId: project?.project_id ?? null,
        projectPath,
        projectDisplayName: resolveProjectDisplayName(projectPath, project?.custom_project_name),
        sessionTitle: session.custom_name?.trim() || session.session_id,
        createdAt: session.created_at ?? null,
        updatedAt: session.updated_at ?? null,
        lastActivity: session.updated_at ?? session.created_at ?? null,
        isProjectArchived: Boolean(project?.isArchived),
      };
    });
  },

  /**
   * Archives or permanently deletes one persisted session row by id.
   *
   * Soft-delete mirrors the project behavior by toggling `isArchived` so the
   * row disappears from active lists but remains restorable. Force-delete
   * optionally removes the transcript file before deleting the database row.
   */
  async deleteOrArchiveSessionById(
    sessionId: string,
    options: {
      force?: boolean;
      deletedFromDisk?: boolean;
    } = {},
  ): Promise<{ sessionId: string; action: 'archived' | 'deleted'; deletedFromDisk: boolean }> {
    const session = sessionsDb.getSessionById(sessionId);
    if (!session) {
      throw new AppError(`Session "${sessionId}" was not found.`, {
        code: 'SESSION_NOT_FOUND',
        statusCode: 404,
      });
    }

    if (!options.force) {
      sessionsDb.updateSessionIsArchived(sessionId, true);
      return {
        sessionId,
        action: 'archived',
        deletedFromDisk: false,
      };
    }

    let removedFromDisk = false;
    if (options.deletedFromDisk) {
      // Every file the conversation has lived in, not just the one the row
      // points at now: editing a message on a provider that rewinds by
      // branching moves the session onto a copy and leaves the earlier
      // transcript behind. Deleting only the current one would leave the
      // replaced turns on disk, and unreachable through the app.
      const transcripts = [
        ...(session.jsonl_path ? [session.jsonl_path] : []),
        ...sessionsDb.getSupersededTranscriptPaths(sessionId),
      ];
      for (const transcript of transcripts) {
        removedFromDisk = (await removeFileIfExists(transcript)) || removedFromDisk;
      }
    }

    sessionsDb.clearSupersededProviderSessions(sessionId);
    const deleted = sessionsDb.deleteSessionById(sessionId);
    if (!deleted) {
      throw new AppError(`Session "${sessionId}" was not found.`, {
        code: 'SESSION_NOT_FOUND',
        statusCode: 404,
      });
    }

    // An OpenCode conversation lives on its server, not in a transcript this
    // delete removed, so the indexer would list it again on its next scan.
    // Record a tombstone after the row is gone so a force delete sticks.
    if (session.provider === 'opencode' && session.provider_session_id) {
      sessionsDb.markProviderSessionSuperseded({
        providerSessionId: session.provider_session_id,
        provider: session.provider,
        sessionId,
        jsonlPath: null,
      });
    }

    return {
      sessionId,
      action: 'deleted',
      deletedFromDisk: removedFromDisk,
    };
  },

  /**
   * Archives or permanently deletes several sessions in one call.
   *
   * Each id walks the single-session path so transcript removal and OpenCode
   * tombstones behave identically. A row that is already gone is reported as
   * `skipped` instead of failing the batch — another device may have archived
   * or deleted it first — while any other error is collected per id so the
   * caller can report a partial result without losing the successful work.
   */
  async deleteOrArchiveSessionsByIds(
    sessionIds: string[],
    options: {
      force?: boolean;
      deletedFromDisk?: boolean;
    } = {},
  ): Promise<BatchSessionDeletionOutcome> {
    const results: BatchSessionDeletionResult[] = [];
    const failures: BatchSessionDeletionOutcome['failures'] = [];

    for (const sessionId of sessionIds) {
      try {
        results.push(await this.deleteOrArchiveSessionById(sessionId, options));
      } catch (error) {
        if (error instanceof AppError && error.code === 'SESSION_NOT_FOUND') {
          results.push({ sessionId, action: 'skipped', deletedFromDisk: false });
          continue;
        }

        failures.push({
          sessionId,
          message: error instanceof Error ? error.message : String(error),
        });
      }
    }

    return { results, failures };
  },

  /**
   * Restores one archived session back into the active sidebar lists.
   */
  restoreSessionById(sessionId: string): { sessionId: string; isArchived: false } {
    const session = sessionsDb.getSessionById(sessionId);
    if (!session) {
      throw new AppError(`Session "${sessionId}" was not found.`, {
        code: 'SESSION_NOT_FOUND',
        statusCode: 404,
      });
    }

    sessionsDb.updateSessionIsArchived(sessionId, false);
    return { sessionId, isArchived: false };
  },

  /**
   * Renames one session by id without requiring the caller to pass provider.
   *
   * Broadcasts a `session_upserted` delta after persisting so every connected
   * client picks up the new title, not just the one that issued the rename.
   * Without it a rename performed here stayed invisible elsewhere (e.g. the
   * phone's WebView showing the same sidebar), leaving the two sides with
   * different names until something forced a refetch.
   */
  async renameSessionById(
    sessionId: string,
    summary: string,
  ): Promise<{ sessionId: string; summary: string }> {
    const session = sessionsDb.getSessionById(sessionId);
    if (!session) {
      throw new AppError(`Session "${sessionId}" was not found.`, {
        code: 'SESSION_NOT_FOUND',
        statusCode: 404,
      });
    }

    sessionsDb.updateSessionCustomName(sessionId, summary, true);
    // Best-effort, like the create-session route: the rename is already
    // persisted, so a broadcast failure must not surface as an HTTP error the
    // client would report as a failed rename.
    await broadcastSessionUpserted(sessionId, 'rename').catch((error) => {
      const message = error instanceof Error ? error.message : String(error);
      console.error('[Sessions] Failed to broadcast renamed session', {
        sessionId,
        error: message,
      });
    });
    return { sessionId, summary };
  },
};
