import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

import { getConnection, getDatabasePath, projectsDb, sessionsDb, taskRoleRequirementsDb, tasksDb, userPreferencesDb, workItemsDb } from '@/modules/database/index.js';
import type { WorkItemRow, WorkItemRunRow } from '@/modules/database/index.js';
import type { OfficeMemoryService, WorkRecordOutcome } from '@/modules/office-memory/index.js';
import { officeMemoryService } from '@/modules/office-memory/index.js';
import { credentialProfilesService, providerModelsService, providerTokenUsageService, sessionsService, sessionTranscriptService } from '@/modules/providers/index.js';
import { worktreeServices } from '@/modules/worktrees/index.js';
import {
  chatRunRegistry,
  isExternalSessionBusy,
  runDetachedChatTurn,
} from '@/modules/websocket/index.js';
import type { ProviderRuntimeGateway } from '@/modules/websocket/index.js';
import type { LLMProvider, MergeWorktreeResult, NormalizedMessage, WorktreeServices, WorkItemView, WorkItemDelivery, WorkItemStatus, TaskCostView, TaskDiscipline, TaskRoleTemplate } from '@/shared/types.js';
import { isTaskDiscipline, leadRole, readTaskRoleSnapshot, roleDisciplineRank, taskDisciplineName } from '@/modules/tasks/role-presets.js';
import { readTaskAttachments, validateTaskAttachments } from '@/modules/tasks/services/task-attachments.service.js';
import type { ChatAttachmentDescriptor } from '@/shared/image-attachments.js';
import {
  formatCollaborationSystemBlock,
  stripCollaborationPrefix,
} from '@/modules/tasks/services/gateway-protocol.service.js';
import { buildTaskDeliverySummary } from '@/modules/tasks/services/task-delivery-summary.js';
import { AppError, DEFAULT_TASK_PERMISSION_MODE, readObjectRecord, readTaskPermissionMode, roleAgentConfiguration } from '@/shared/utils.js';

const execFileAsync = promisify(execFile);

/** Default upper bound on workers running at once for one task. */
const DEFAULT_MAX_CONCURRENT_WORKERS = 3;

/** Statuses a dependency can be in for the dependent item to become runnable. */
const SATISFIED_DEPENDENCY_STATUSES = new Set(['delivered', 'accepted']);

/** Statuses a work item can be retried from. */
const RETRYABLE_STATUSES = new Set(['failed', 'cancelled', 'interrupted', 'delivered']);

/** How many owner coordination turns one work item may consume before waiting for the user. */
const COORDINATION_MAX_ATTEMPTS = 2;

/** Prefix the owner uses to report that a human decision or permission is genuinely required. */
const COORDINATION_BLOCKED_PREFIX = /^BLOCKED\s*[:：]\s*/i;

/** A dirty shared checkout requires the user's decision, even when an older event lost its error code. */
function isDirtyIntegrationFailure(message: string, code?: string): boolean {
  return code === 'WORKTREE_TARGET_DIRTY' || /WORKTREE_TARGET_DIRTY|uncommitted changes|主工作区.*未提交|主工作区.*未保存/i.test(message);
}

function isIntegrationTransportFailure(message: string): boolean {
  return /fetch failed|network|ECONNRESET|ECONNREFUSED|ETIMEDOUT|UND_ERR_|monitoring.*disconnect/i.test(message);
}

/** Accepts structured owner replies while retaining the original BLOCKED: <reason> protocol. */
function coordinationDecision(text: string, impact: string, suggestedActions: string[]) {
  const raw = text.replace(COORDINATION_BLOCKED_PREFIX, '').trim();
  let report: Record<string, unknown> | null = null;
  try { report = readObjectRecord(JSON.parse(raw)); } catch { /* Legacy owner replies are plain text. */ }
  return {
    reason: typeof report?.reason === 'string' && report.reason.trim() ? report.reason.trim() : raw || '负责人需要你确认下一步。',
    impact: typeof report?.impact === 'string' && report.impact.trim() ? report.impact.trim() : impact,
    suggestedActions: Array.isArray(report?.suggestedActions) && report.suggestedActions.some((action) => typeof action === 'string' && action.trim()) ? report.suggestedActions.filter((action): action is string => typeof action === 'string' && Boolean(action.trim())).slice(0, 5) : suggestedActions,
    requiresDecision: true,
  };
}

/** One execution attempt as the frontend renders it. */
type WorkItemRunView = {
  runId: string;
  status: string;
  provider: LLMProvider | null;
  tokensUsed: number;
  usageUnknown: boolean;
  error: string | null;
  startedAt: string;
  finishedAt: string | null;
};

/**
 * Provider a role without explicit configuration falls back to.
 *
 * Automatic planning must never depend on manual role configuration: the
 * planner's own provider is the first fallback, then the user's office default
 * agent. Null means neither exists, which is the only remaining case that
 * pauses a plan for configuration.
 */
function resolveFallbackExecution(task: { user_id: number | null; provider: string | null }): { provider: LLMProvider; model?: string | null; credentialId?: string | null; openCodeServerId?: string | null } | null {
  if (task.provider) return { provider: task.provider as LLMProvider };
  if (task.user_id == null) return null;
  const preferences = userPreferencesDb.getPreferences(task.user_id) as { officeDefaultAgent?: Partial<{ provider: string; model: string; credentialId: string; openCodeServerId: string }> };
  const agent = preferences.officeDefaultAgent;
  if (agent?.provider) {
    return { provider: agent.provider as LLMProvider, ...(agent.model ? { model: agent.model } : {}), ...(agent.credentialId ? { credentialId: agent.credentialId } : {}), ...(agent.openCodeServerId ? { openCodeServerId: agent.openCodeServerId } : {}) };
  }
  return null;
}

/** Result of a scheduler pass over one task. */
type TaskDispatchResult = {
  taskId: string;
  /** Items this pass started. */
  started: string[];
  /** Pending items that are still waiting on an unmet dependency. */
  blocked: string[];
  /** Items currently running (including ones started earlier). */
  running: string[];
};

/**
 * External capabilities the scheduler needs, injected so it can be unit-tested
 * without a real provider, git checkout, or transcript on disk.
 */
type WorkItemsServiceDependencies = {
  worktrees: Pick<WorktreeServices, 'create' | 'remove' | 'merge'>;
  runtime: ProviderRuntimeGateway;
  createExecutionSession: typeof sessionsService.createTaskExecutionSession;
  prepareTarget: typeof sessionsService.prepareTaskExecutionTarget;
  fetchHistory: typeof sessionsService.fetchHistory;
  /** Confirms a native terminal success after the old attempt started; absence is never treated as success. */
  hasSuccessfulTurn: (sessionId: string, startedAfter: number) => Promise<boolean>;
  /** Reads current user-scoped role settings only for a future retry, never an active run. */
  getCurrentRole: (userId: number, roleId: string) => Promise<TaskRoleTemplate | undefined>;
  getSessionTokenUsage: (sessionId: string) => Promise<{ used: number; unsupported?: boolean }>;
  /** Newest live usage captured from a run stream, or null; avoids provider I/O. */
  getLiveUsage: (sessionId: string) => { used: number } | null;
  dispatchTurn: (
    input: { sessionId: string; userId: number | null; content: string; options?: Record<string, unknown>; resumable: boolean },
    dependencies: { runtime: ProviderRuntimeGateway },
  ) => Promise<{ started: boolean; error: string | null }>;
  /** Whether a session's provider run is still live (in-process or external). */
  isSessionActive: (sessionId: string) => boolean;
  isProjectActive: (projectPath: string, excludeSessionId?: string) => boolean;
  abortSession: (provider: LLMProvider, sessionId: string) => Promise<boolean>;
  /** Emits the terminal event for a run we are cancelling out from under a runtime. */
  completeSessionRun: (sessionId: string) => void;
  /** `git status --short` inside a worktree, or null when unreadable. */
  readChangedFiles: (worktreePath: string) => Promise<string | null>;
  /** Seeds an isolated checkout with current changes and delivered dependency commits. */
  prepareWorkspace: (projectPath: string, worktreePath: string, dependencies: WorkItemRow[], checkpoint?: { baseCommit?: string; onSeed: (commit: string) => void }) => Promise<string | void>;
  /** Saves committed and uncommitted worker output without touching the main checkout. */
  checkpointWorkspace: (worktreePath: string, title: string) => Promise<string>;
  refreshWorkspace: (projectPath: string, worktreePath: string) => Promise<void>;
  readProjectBranch: (projectPath: string) => Promise<string>;
  readDiff: (projectPath: string, worktreePath: string, baseCommit?: string) => Promise<{ files: Array<{ path: string; status: string }>; diff: string }>;
  /**
   * Hides an agent-created worktree's project row from the sidebar. The row must
   * exist for the session's foreign key, but an internal worker checkout is not
   * a project the user opened.
   */
  archiveProjectPath: (projectPath: string) => void;
  maxConcurrentWorkers: () => number;
  /** Last real output/tool/token activity of a managed run; null excludes unobserved external runs. */
  getLastActivityAt: (sessionId: string) => number | null;
  stallTimeoutMs: () => number;
  /**
   * Office memory (Obsidian 工作志 + ai-memory mirror). The scheduler only calls
   * it when a delivery settles or a worker prompt is built, so a broken memory
   * backend must not influence dispatch decisions.
   */
  memory: Pick<OfficeMemoryService, 'createRecord' | 'summarizeRecordsForPrompt' | 'recentRecords'>;
};

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', ['-C', cwd, ...args], { timeout: 30_000, maxBuffer: 10 * 1024 * 1024 });
  return stdout;
}

async function defaultCheckpointWorkspace(worktreePath: string, title: string): Promise<string> {
  if ((await git(worktreePath, ['status', '--porcelain'])).trim()) {
    await git(worktreePath, ['add', '-A']);
    await git(worktreePath, ['-c', 'user.name=AgentRemote', '-c', 'user.email=agentremote@localhost', 'commit', '--quiet', '-m', `AgentRemote: ${title}`]);
  }
  return (await git(worktreePath, ['rev-parse', 'HEAD'])).trim();
}

async function defaultPrepareWorkspace(projectPath: string, worktreePath: string, dependencyItems: WorkItemRow[], checkpoint?: { baseCommit?: string; onSeed: (commit: string) => void }): Promise<string> {
  // Copy the current checkout only into a new isolated workspace; never stash,
  // reset or commit user changes in the original project.
  if ((await git(worktreePath, ['diff', '--name-only', '--diff-filter=U'])).trim()) throw new Error('隔离工作区有未解决的依赖冲突，请先处理后重试。');
  const seedIsAlreadySaved = Boolean(checkpoint?.baseCommit);
  if (!seedIsAlreadySaved) {
    // Git writes large binary patches directly to disk, outside either checkout
    // so cleanup cannot overwrite user files or include the patch in a checkpoint.
    const patchDirectory = await mkdtemp(path.join(tmpdir(), 'agentremote-seed-'));
    const patchFile = path.join(patchDirectory, 'seed.patch');
    try {
      await git(projectPath, ['diff', 'HEAD', '--binary', `--output=${patchFile}`]);
      if ((await stat(patchFile)).size) await git(worktreePath, ['apply', '--binary', patchFile]);
    } finally {
      await rm(patchDirectory, { recursive: true, force: true });
    }
  }
  for (const filename of (seedIsAlreadySaved ? [] : (await git(projectPath, ['ls-files', '--others', '--exclude-standard', '-z'])).split('\0').filter(Boolean))) {
    const target = path.join(worktreePath, filename);
    await mkdir(path.dirname(target), { recursive: true });
    await copyFile(path.join(projectPath, filename), target);
  }
  const baseCommit = checkpoint?.baseCommit ?? await defaultCheckpointWorkspace(worktreePath, '工作区初始检查点');
  if (!seedIsAlreadySaved) checkpoint?.onSeed(baseCommit);
  for (const dependency of dependencyItems) {
    if (!dependency.branch) continue;
    if ((await git(worktreePath, ['rev-list', '--count', `HEAD..${dependency.branch}`])).trim() === '0') continue;
    const dependencyBase = workspaceBase(dependency.task_id, dependency.work_item_id);
    if (!dependencyBase) {
      await git(worktreePath, ['-c', 'user.name=AgentRemote', '-c', 'user.email=agentremote@localhost', 'merge', '--no-edit', '--no-stat', dependency.branch]);
      continue;
    }
    // Each worker snapshots the dirty main checkout independently. Merge only
    // the delivered delta from its snapshot, rather than conflicting on all
    // files that were untracked when both snapshots were created. merge-tree
    // leaves the index and files untouched if real delivery changes conflict.
    let tree: string;
    try {
      tree = (await git(worktreePath, ['merge-tree', '--write-tree', '--name-only', `--merge-base=${dependencyBase}`, 'HEAD', dependency.branch])).split('\n')[0].trim();
    } catch (error) {
      const output = String((error as { stdout?: string }).stdout ?? '');
      const conflicts = output.split('\n\n')[0].split('\n').slice(1).filter(Boolean);
      throw new Error(`依赖交付“${dependency.title ?? dependency.work_item_id}”合并失败${conflicts.length ? `，冲突文件：${conflicts.join('、')}` : `：${error instanceof Error ? error.message : String(error)}`}。工作区未改动，请先处理冲突后重试。`);
    }
    const commit = (await git(worktreePath, ['-c', 'user.name=AgentRemote', '-c', 'user.email=agentremote@localhost', 'commit-tree', tree, '-p', 'HEAD', '-p', dependency.branch, '-m', `AgentRemote: 引入依赖交付 ${dependency.title ?? dependency.work_item_id}`])).trim();
    await git(worktreePath, ['merge', '--ff-only', '--no-edit', '--no-stat', commit]);
  }
  return baseCommit;
}

async function defaultReadDiff(projectPath: string, worktreePath: string, baseCommit?: string) {
  const base = baseCommit ?? (await git(projectPath, ['rev-parse', 'HEAD'])).trim();
  const diff = await git(worktreePath, ['diff', '--binary', base]);
  const names = await git(worktreePath, ['diff', '--no-renames', '--name-status', '-z', base]);
  const fields = names.split('\0').filter(Boolean);
  const files: Array<{ path: string; status: string }> = [];
  for (let index = 0; index < fields.length; index += 2) files.push({ status: fields[index], path: fields[index + 1] ?? '' });
  return { files, diff };
}

async function defaultReadChangedFiles(worktreePath: string): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync(
      'git',
      ['-C', worktreePath, 'status', '--short', '--untracked-files=all'],
      { timeout: 5_000, maxBuffer: 1024 * 1024 },
    );
    return stdout.trim() || '';
  } catch {
    return null;
  }
}

function resolveMaxConcurrentWorkers(): number {
  const configured = Number.parseInt(process.env.TASK_MAX_CONCURRENT_WORKERS ?? '', 10);
  if (Number.isFinite(configured) && configured > 0) {
    return configured;
  }
  return DEFAULT_MAX_CONCURRENT_WORKERS;
}

const defaultDependencies: WorkItemsServiceDependencies = {
  worktrees: worktreeServices,
  // Office memory records deliveries in the employee vault; production wiring comes from the barrel.
  memory: officeMemoryService,
  runtime: {
    hasRuntime: () => false,
    run: () => Promise.resolve(),
    abort: () => Promise.resolve(false),
    resolveToolApproval: () => {},
    getPendingApprovalsForSession: () => [],
  },
  prepareTarget: (input) => sessionsService.prepareTaskExecutionTarget(input),
  createExecutionSession: (input) => sessionsService.createTaskExecutionSession(input),
  fetchHistory: (sessionId, options) => sessionsService.fetchHistory(sessionId, options),
  hasSuccessfulTurn: (sessionId, startedAfter) => {
    const session = sessionsDb.getSessionById(sessionId);
    return session ? sessionTranscriptService.hasSuccessfulTurn({ sessionId, provider: session.provider, providerSessionId: session.provider_session_id, jsonlPath: session.jsonl_path }, startedAfter) : Promise.resolve(false);
  },
  getCurrentRole: async (userId, roleId) => {
    // Lazy loading avoids the task-service/scheduler composition cycle.
    const { tasksService } = await import('@/modules/tasks/tasks.service.js');
    return tasksService.listRoles(userId).find((role) => role.roleId === roleId);
  },
  getSessionTokenUsage: (sessionId) => providerTokenUsageService.getSessionTokenUsage(sessionId),
  getLiveUsage: (sessionId) => providerTokenUsageService.getLiveUsage(sessionId),
  getLastActivityAt: (sessionId) => {
    const run = chatRunRegistry.getRun(sessionId);
    if (!run || run.status !== 'running') return null;
    let lastActivityAt = run.startedAt;
    let tokensUsed = 0;
    const toolStates = new Map<string, string>();
    for (const event of run.events) {
      let progressed = ['text', 'stream_delta', 'thinking', 'plan', 'permission_resolved', 'permission_cancelled'].includes(event.kind);
      if (event.kind === 'tool_use' || event.kind === 'tool_result') {
        const key = `${event.kind}:${event.toolId ?? event.id}`;
        const state = JSON.stringify([event.content, event.input, event.result, event.status]);
        progressed = toolStates.get(key) !== state;
        toolStates.set(key, state);
      }
      const reportedTokens = Number(readObjectRecord(event.tokenBudget)?.used ?? 0);
      if (reportedTokens > tokensUsed) { tokensUsed = reportedTokens; progressed = true; }
      if (progressed) lastActivityAt = Math.max(lastActivityAt, Date.parse(event.timestamp) || 0);
    }
    return lastActivityAt;
  },
  stallTimeoutMs: () => {
    const configured = Number(process.env.TASK_WORKER_STALL_TIMEOUT_MS);
    return Number.isFinite(configured) && configured >= 1000 ? configured : 10 * 60 * 1000;
  },
  dispatchTurn: (input, dependencies) => runDetachedChatTurn(
    {
      sessionId: input.sessionId,
      userId: input.userId,
      content: input.content,
      ...(input.options ? { options: input.options } : {}),
      resumable: input.resumable,
    },
    dependencies,
  ),
  isSessionActive: (sessionId) =>
    chatRunRegistry.isProcessing(sessionId) || isExternalSessionBusy(sessionId),
  // Only office-managed sessions can gate another task's integration. Ad-hoc
  // desktop/CLI chats in the same folder are not part of the task graph; the
  // merge itself still refuses a dirty target checkout before touching files.
  isProjectActive: (projectPath, excludeSessionId) => sessionsDb.getAllSessions().some((session) => session.project_path === projectPath && session.session_id !== excludeSessionId && session.task_id != null && session.role !== 'worker' && (chatRunRegistry.isProcessing(session.session_id) || isExternalSessionBusy(session.session_id))),
  abortSession: (provider, sessionId) => {
    void provider;
    return Promise.resolve(false);
  },
  completeSessionRun: (sessionId) => {
    chatRunRegistry.completeRun(sessionId, { exitCode: 1, aborted: true });
  },
  readChangedFiles: defaultReadChangedFiles,
  prepareWorkspace: defaultPrepareWorkspace,
  checkpointWorkspace: defaultCheckpointWorkspace,
  refreshWorkspace: async (projectPath, worktreePath) => {
    await defaultCheckpointWorkspace(worktreePath, '接续前保存已有成果');
    const current = (await git(projectPath, ['rev-parse', 'HEAD'])).trim();
    await git(worktreePath, ['-c', 'user.name=AgentRemote', '-c', 'user.email=agentremote@localhost', 'merge', '--no-edit', current]);
  },
  readProjectBranch: async (projectPath) => (await git(projectPath, ['rev-parse', '--abbrev-ref', 'HEAD'])).trim(),
  readDiff: defaultReadDiff,
  archiveProjectPath: (projectPath) => projectsDb.updateProjectIsArchived(projectPath, true),
  maxConcurrentWorkers: resolveMaxConcurrentWorkers,
};

function parseDependencies(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((value): value is string => typeof value === 'string') : [];
  } catch {
    return [];
  }
}

/** The worker's delivery line for one work item, or null when none was recorded. */
function readDelivery(item: WorkItemRow): WorkItemDelivery | null {
  const hasAny = item.delivery_summary
    || item.delivery_files
    || item.delivery_tests
    || item.delivery_risks
    || item.delivery_blockers;
  if (!hasAny) {
    return null;
  }
  return {
    summary: item.delivery_summary,
    files: item.delivery_files,
    tests: item.delivery_tests,
    risks: item.delivery_risks,
    blockers: item.delivery_blockers,
  };
}

type WorkItemSelectionOverrides = {
  serverId?: string;
  credentialId?: string | null;
};

/**
 * Reads the newest server and credential selection for every work item in one
 * pass over the task's events.
 *
 * Work item views used to scan the full event log twice per row to find these
 * overrides, which made rendering a task view cost work-items × events. A large
 * task therefore blocked the main thread on every sidebar poll. One ordered
 * pass reproduces the same newest-event-wins result with a single read.
 */
function readWorkItemSelectionOverrides(taskId: string): Map<string, WorkItemSelectionOverrides> {
  const overrides = new Map<string, WorkItemSelectionOverrides>();

  for (const event of tasksDb.listEvents(taskId)) {
    if (!event.work_item_id) {
      continue;
    }

    const payload = JSON.parse(event.payload) as {
      openCodeServerId?: string | null;
      credentialId?: string | null;
    };
    const selection = overrides.get(event.work_item_id) ?? {};

    // Server selection resets when either field is explicitly cleared; an
    // unrelated event without these fields must not reset it.
    if (payload.openCodeServerId) {
      selection.serverId = payload.openCodeServerId;
    } else if (payload.openCodeServerId === null || payload.credentialId === null) {
      selection.serverId = undefined;
    }

    if (payload.credentialId !== undefined) {
      selection.credentialId = payload.credentialId;
    }

    overrides.set(event.work_item_id, selection);
  }

  return overrides;
}

function toView(
  item: WorkItemRow,
  isRunning: boolean,
  overrides?: Map<string, WorkItemSelectionOverrides>,
): WorkItemView {
  const snapshotRole = readTaskRoleSnapshot(tasksDb.getTaskById(item.task_id)?.selected_roles ?? '[]').find((role) => role.roleId === item.role_id);
  const run = workItemsDb.getLatestRun(item.work_item_id);
  const selection = overrides?.get(item.work_item_id);
  const parseTime = (value: string) => Date.parse(value.endsWith('Z') ? value : `${value.replace(' ', 'T')}Z`);
  return {
    workItemId: item.work_item_id,
    taskId: item.task_id,
    roleId: item.role_id,
    title: item.title?.trim() || item.work_item_id,
    goal: item.goal,
    acceptance: item.acceptance,
    scope: item.scope,
    dependencies: parseDependencies(item.dependencies),
    resultFormat: item.result_format,
    canModifyRepo: item.can_modify_repo !== 0,
    status: item.status as WorkItemStatus,
    discipline: isTaskDiscipline(item.discipline) ? item.discipline : null,
    assigneeSessionId: item.assignee_session_id,
    provider: (item.provider as LLMProvider | null) ?? null,
    model: item.model,
    credentialId: overrides
      ? selection?.credentialId !== undefined
        ? selection.credentialId
        : snapshotRole?.provider === item.provider
          ? snapshotRole.credentialId
          : null
      : readWorkItemCredential(item.task_id, item.work_item_id, snapshotRole?.provider === item.provider ? snapshotRole.credentialId : null),
    openCodeServerId: overrides
      ? selection?.serverId ?? null
      : readWorkItemServer(item.task_id, item.work_item_id) ?? null,
    worktreePath: item.worktree_path,
    branch: item.branch,
    delivery: readDelivery(item),
    runAttempts: item.run_attempts,
    isRunning,
    startedAt: run?.started_at ?? null,
    finishedAt: run?.finished_at ?? null,
    elapsedMs: run ? Math.max(0, (run.finished_at ? parseTime(run.finished_at) : Date.now()) - parseTime(run.started_at)) : 0,
    createdAt: item.created_at,
    updatedAt: item.updated_at,
  };
}

function toRunView(run: WorkItemRunRow): WorkItemRunView {
  return {
    runId: run.run_id,
    status: run.status,
    provider: (run.provider as LLMProvider | null) ?? null,
    tokensUsed: run.tokens_used,
    usageUnknown: run.usage_unknown !== 0,
    error: run.error,
    startedAt: run.started_at,
    finishedAt: run.finished_at,
  };
}

/** Builds the prompt a worker receives for one work item. */
function buildWorkerPrompt(input: {
  workItem: WorkItemRow;
  taskTitle: string;
  taskGoal: string | null;
  dependencyTitles: string[];
  runPath: string;
  isolatedWorktree: boolean;
  requirements: string[];
  /** Discipline planned for this work item; null on legacy items. */
  discipline: TaskDiscipline | null;
  /** The assigned role's ordered focus, highest first. */
  roleDisciplines: TaskDiscipline[];
}): string {
  const { workItem } = input;
  const lines: string[] = [];
  lines.push('===== 工作单 =====');
  lines.push(`任务：${input.taskTitle}`);
  lines.push(`任务目标：${input.taskGoal?.trim() || '（未记录）'}`);
  lines.push(`工作单：${workItem.title?.trim() || workItem.work_item_id}`);
  if (input.discipline) lines.push(`工作职能：${taskDisciplineName(input.discipline)}`);
  if (input.roleDisciplines.length > 1) {
    lines.push(`执行侧重：${input.roleDisciplines.map((discipline) => taskDisciplineName(discipline)).join(' → ')}`);
    if (input.discipline) lines.push(`请先完成${taskDisciplineName(input.discipline)}这一项，再进入后续职能。`);
  }
  lines.push(`目标：${workItem.goal?.trim() || '（未提供）'}`);
  lines.push(`验收标准：${workItem.acceptance?.trim() || '（未提供）'}`);
  lines.push(`允许修改范围：${workItem.scope?.trim() || '未限定（请保持最小改动）'}`);
  lines.push(`结果格式：${workItem.result_format?.trim() || '摘要 / 改动文件 / 验证结果 / 风险与阻塞'}`);
  lines.push(`工作目录：${input.runPath}`);
  if (input.isolatedWorktree) {
    lines.push('这是一个为本次工作单独创建的 Git worktree，请只在这里修改，不要切换分支或影响其他工作区。');
  }
  if (workItem.can_modify_repo === 0) lines.push('这是只读工作单。禁止修改任何项目文件，只返回检查结果。');
  if (input.dependencyTitles.length > 0) {
    lines.push(`依赖（已完成）：${input.dependencyTitles.join('、')}`);
  }
  if (input.requirements.length > 0) {
    lines.push('');
    lines.push('===== 该角色的要求与规范 =====');
    input.requirements.forEach((requirement) => lines.push(requirement));
  }
  lines.push('');
  lines.push('===== 本轮的指令 =====');
  lines.push('你是这个任务的一名执行员工。请只完成这张工作单，不要改动范围之外的内容，也不要替其他工作单做决定。');
  lines.push('完成后，用下面的格式返回交付结果，然后停止：');
  lines.push('- 摘要：用几句话说明你做了什么；');
  lines.push('- 改动文件：列出关键文件；');
  lines.push('- 验证结果：你运行了什么检查、结果如何；');
  lines.push('- 标签：几个用于分组的关键词（例如：登录流程、数据库、样式），团队会按标签把工作沉淀为可复用技术；');
  lines.push('- 风险与阻塞：仍存在的问题，或需要老板/用户决定的事项。');
  return lines.join('\n');
}

function lastAssistantText(messages: NormalizedMessage[]): string | null {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message.kind === 'text' && message.role === 'assistant' && (message.content ?? '').trim()) {
      return message.content!.trim();
    }
  }
  return null;
}

/** A completed transport must also yield a new assistant reply; old DONE text is not completion evidence. */
function assistantReplySignature(messages: NormalizedMessage[]): string {
  const replies = messages.filter((message) => message.kind === 'text' && message.role === 'assistant');
  return JSON.stringify([replies.length, replies.at(-1)]);
}

function readWorkItemServer(taskId: string, workItemId: string): string | undefined {
  for (const event of tasksDb.listEvents(taskId).reverse()) {
    if (event.work_item_id !== workItemId) continue;
    const payload = JSON.parse(event.payload) as { openCodeServerId?: string | null; credentialId?: string | null };
    if (payload.openCodeServerId) return payload.openCodeServerId;
    if (payload.openCodeServerId === null || payload.credentialId === null) return undefined;
  }
  return undefined;
}

function readWorkItemCredential(taskId: string, workItemId: string, fallback: string | null): string | null {
  for (const event of tasksDb.listEvents(taskId).reverse()) {
    if (event.work_item_id !== workItemId) continue;
    const payload = JSON.parse(event.payload) as { credentialId?: string | null };
    if (payload.credentialId !== undefined) return payload.credentialId;
  }
  return fallback;
}

function workspaceBase(taskId: string, workItemId: string): string | undefined {
  const event = tasksDb.listEvents(taskId).find((entry) => (entry.type === 'work_item_workspace_prepared' || entry.type === 'work_item_workspace_seeded') && entry.work_item_id === workItemId);
  return event ? (JSON.parse(event.payload) as { baseCommit?: string }).baseCommit : undefined;
}

function extractDeliverySection(summary: string | null, labels: string[]): string | null {
  if (!summary) return null;
  const lines = summary.split('\n');
  const start = lines.findIndex((line) => labels.some((label) => line.replace(/[*#\-]/g, '').trim().startsWith(label)));
  if (start < 0) return null;
  const end = lines.findIndex((line, index) => index > start && /^\s*(?:[-*]\s*)?(?:摘要|改动文件|验证结果|测试结果|风险|Summary|Files|Tests|Risks|Blockers)\s*[:：]/i.test(line));
  return lines.slice(start, end < 0 ? undefined : end).join('\n').trim();
}

/** One work item the boss proposed in its plan. */
type WorkPlanEntry = {
  key?: string;
  title: string;
  roleId?: string;
  /** Standardized discipline the item belongs to; used for assignment and dispatch order. */
  discipline?: TaskDiscipline;
  goal?: string;
  acceptance?: string;
  scope?: string;
  canModifyRepo?: boolean;
  /** Keys (or titles) of other entries this item depends on. */
  dependsOn?: string[];
};

/** Parses and validates one plan entry, or null when it lacks a usable title. */
function parsePlanEntry(value: unknown): WorkPlanEntry | null {
  if (!value || typeof value !== 'object') {
    return null;
  }
  const record = value as Record<string, unknown>;
  const title = typeof record.title === 'string' ? record.title.trim() : '';
  if (!title || title.length > 200 || (record.key !== undefined && (typeof record.key !== 'string' || !record.key.trim() || record.key.length > 120)) || (record.roleId !== undefined && (typeof record.roleId !== 'string' || !record.roleId.trim() || record.roleId.length > 120)) || (record.dependsOn !== undefined && (!Array.isArray(record.dependsOn) || record.dependsOn.some((reference) => typeof reference !== 'string' || !reference.trim()))) || (record.canModifyRepo !== undefined && typeof record.canModifyRepo !== 'boolean')) {
    return null;
  }
  const dependsOn = Array.isArray(record.dependsOn)
    ? record.dependsOn.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
    : undefined;
  return {
    ...(typeof record.key === 'string' && record.key.trim() ? { key: record.key.trim() } : {}),
    title,
    ...(typeof record.roleId === 'string' ? { roleId: record.roleId.trim() } : {}),
    // An unknown discipline must not fail the whole plan; the role's first
    // priority and the original plan order still provide a deterministic rule.
    ...(isTaskDiscipline(record.discipline) ? { discipline: record.discipline } : {}),
    ...(typeof record.goal === 'string' ? { goal: record.goal } : {}),
    ...(typeof record.acceptance === 'string' ? { acceptance: record.acceptance } : {}),
    ...(typeof record.scope === 'string' ? { scope: record.scope } : {}),
    ...(record.canModifyRepo === false ? { canModifyRepo: false } : {}),
    ...(dependsOn && dependsOn.length > 0 ? { dependsOn } : {}),
  };
}

/**
 * Resolves the discipline a planned item runs under.
 *
 * A planned value the role did not claim falls back to the role's first
 * priority, so dispatch order stays deterministic instead of dropping the item
 * into the unranked bucket. Legacy entries keep their explicit value.
 */
function plannedDiscipline(entry: WorkPlanEntry, role: TaskRoleTemplate | undefined): TaskDiscipline | null {
  const preferred = role?.disciplines ?? [];
  if (entry.discipline && (preferred.length === 0 || preferred.includes(entry.discipline))) return entry.discipline;
  return preferred[0] ?? entry.discipline ?? null;
}

/**
 * Extracts a JSON array of plan entries from the boss's reply.
 *
 * Models wrap JSON in prose or code fences despite instructions, so this tries
 * the whole message first, then fenced blocks, then the span between the first
 * `[` and last `]`. Returns null when nothing parses into at least one entry.
 */
function extractWorkPlan(text: string): WorkPlanEntry[] | null {
  const candidates: string[] = [text.trim()];
  for (const match of text.matchAll(/```(?:json)?\s*([\s\S]*?)```/g)) {
    candidates.push(match[1].trim());
  }
  const firstBracket = text.indexOf('[');
  const lastBracket = text.lastIndexOf(']');
  if (firstBracket !== -1 && lastBracket > firstBracket) {
    candidates.push(text.slice(firstBracket, lastBracket + 1));
  }

  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate);
      const rawEntries = Array.isArray(parsed)
        ? parsed
        : Array.isArray((parsed as { workItems?: unknown }).workItems)
          ? (parsed as { workItems: unknown[] }).workItems
          : null;
      if (!rawEntries) {
        continue;
      }
      const entries = rawEntries.map(parsePlanEntry).filter((entry): entry is WorkPlanEntry => entry !== null);
      if (entries.length > 0) {
        return entries;
      }
    } catch {
      // Try the next candidate shape.
    }
  }
  return null;
}

/** Automatic plans include an explicit execution mode and only catalog role identifiers. */
function extractJsonObject<T = unknown>(rawText: string | null | undefined): T | null {
  if (!rawText) return null;
  const text = rawText.trim();
  if (!text) return null;
  const candidates: string[] = [text];
  const fenced = [...text.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)].map((match) => match[1].trim());
  candidates.push(...fenced);
  const first = text.indexOf('{');
  const last = text.lastIndexOf('}');
  if (first !== -1 && last > first) {
    candidates.push(text.slice(first, last + 1).trim());
  }
  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate);
      if (parsed && typeof parsed === 'object') return parsed as T;
    } catch {
      // Try the next candidate shape.
    }
  }
  return null;
}

/** Scans assistant messages backwards to find a valid JSON object. */
function findAssistantJsonObject<T = unknown>(messages: NormalizedMessage[]): T | null {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message.kind === 'text' && message.role === 'assistant' && (message.content ?? '').trim()) {
      const extracted = extractJsonObject<T>(message.content);
      if (extracted) return extracted;
    }
  }
  return null;
}

function extractAutomaticPlan(text: string): { mode: 'solo' | 'team'; roleId?: string; entries: WorkPlanEntry[] } | null {
  const candidates = [text.trim(), ...[...text.matchAll(/```(?:json)?\s*([\s\S]*?)```/g)].map((match) => match[1].trim())];
  const first = text.indexOf('{');
  const last = text.lastIndexOf('}');
  if (first !== -1 && last > first) candidates.push(text.slice(first, last + 1));
  for (const candidate of candidates) {
    try {
      const plan = JSON.parse(candidate) as { mode?: string; roleId?: string; workItems?: unknown[] };
      if (plan.mode === 'solo' && typeof plan.roleId === 'string' && (!plan.workItems || plan.workItems.length === 0)) return { mode: 'solo', roleId: plan.roleId, entries: [] };
      if (plan.mode !== 'team' || !Array.isArray(plan.workItems) || !plan.workItems.length) continue;
      const entries = plan.workItems.map(parsePlanEntry);
      if (entries.every((entry): entry is WorkPlanEntry => entry !== null && Boolean(entry.roleId))) return { mode: 'team', entries };
    } catch { /* Try a fenced or prose-wrapped JSON object. */ }
  }
  return null;
}

const AUTOMATIC_PLAN_INSTRUCTION = [
  '先读取项目现状并分析用户目标，再决定一个执行角色独立完成，还是需要多个不同职责协作。不要固定团队人数，不要为了协作而拆单。',
  '当目标同时涉及界面设计、多个功能模块修改、后端问题调查或回归验证时，采用团队模式，将独立范围分别分配给相应职责；单一问题或普通聊天才采用单角色。',
  '每张工作单必须带 discipline，取值为：design（设计）、implement（开发）、diagnose（排障）、verify（验证）、review（审查）、document（文档）、research（调研）、operate（运维）。优先交给目录中 disciplines 排在最前的角色；角色没有该职能时，使用它排在最前的职能。',
  '当职能优先级要求先后（例如设计必须先于开发）时，用 dependsOn 明确先后；不要为了排序把所有工作单串成一条依赖链。',
  '本轮仅规划，禁止修改文件、执行实现或派出其他Agent。系统会自动执行你确认的计划。',
  '只返回一个 JSON 对象，不要输出解释或 Markdown。',
  'summary 是给用户看的简短公开评估：说明任务范围、为何选择单人或团队、执行侧重（例如“设计 → 开发 → 验证”）以及分工依据。只写可核实的结论，不输出内部思维过程。',
  '简单任务：{"mode":"solo","summary":"面向用户的任务范围与执行方案评估","roleId":"从角色目录选择一个非boss角色的roleId","workItems":[]}。',
  '协作任务：{"mode":"team","summary":"面向用户的任务范围、执行侧重与分工依据评估","workItems":[{"key":"唯一短ID","roleId":"目录中worker角色的roleId","discipline":"design","title":"工作单标题","goal":"具体目标","acceptance":"可验证验收条件","scope":"文件或模块范围","canModifyRepo":true,"dependsOn":[]}]}。',
  '团队工作单最多6个，可以多张工作单分配同一角色。修改文件的并行工作单必须按模块分开，不能遗漏最终验证。',
  '依赖只列必须先完成的工作单key；所有角色必须来自提供的目录，不能自行编造ID。',
].join('\n');

/** The instruction the boss receives to turn a task into work items. */
const PLAN_INSTRUCTION = [
  '你是这个任务的负责人。默认拆成 3 张职责明确且可并行执行的工作单；必要时可为 1 到 6 张。只有确实需要先交付成果时设置依赖，避免所有测试都等待全部开发。',
  '每张工作单带 discipline，取值为：design（设计）、implement（开发）、diagnose（排障）、verify（验证）、review（审查）、document（文档）、research（调研）、operate（运维）。按角色的职能优先级分配；需要先后时用 dependsOn 表达，例如设计先于开发。',
  '只输出一个 JSON 对象：{"summary":"面向用户的任务范围与分工依据评估","workItems":[工作单]}，不要输出对象外的解释文字或 Markdown 代码块。',
  'summary 是给用户看的简短公开评估：说明任务范围、执行侧重（例如“设计 → 开发 → 验证”）、为何选择这些分工及其依据。只写可核实的结论，不输出内部思维过程。',
  'workItems 数组每个元素字段：',
  'key：本次计划内的短标识（字符串，唯一）；',
  'title：工作单标题；',
  'discipline：该工作单所属的标准职能；',
  'goal：这一张工作单要达成的目标；',
  'acceptance：可验证的完成条件；',
  'scope：允许修改的模块或文件范围；',
  'canModifyRepo：布尔值，true 表示需要改代码（会分配独立 worktree）；',
  'dependsOn：字符串数组，列出必须先完成的其他工作单的 key，没有依赖就写 []。',
].join('\n');

/**
 * Creates the work-item scheduler used by the Tasks module.
 *
 * It owns delegation (milestone 3), concurrent execution with per-worker
 * worktrees (milestone 4), and cancellation/recovery/cost (milestone 5). Every
 * side effect — provider dispatch, worktree git, transcript reads — is injected
 * so the scheduling rules can be tested directly.
 */
export function createWorkItemsService(dependencyOverrides: Partial<WorkItemsServiceDependencies> = {}) {
  const dependencies = { ...defaultDependencies, ...dependencyOverrides };
  const starting = new Set<string>();
  const dispatchingTasks = new Set<string>();
  const mergingProjects = new Set<string>();
  const planningTasks = new Set<string>();
  const integratingTasks = new Set<string>();
  const coordinatingIntegrations = new Set<string>();
  const switchingWorkItems = new Set<string>();
  const coordinatingWorkItems = new Set<string>();
  const stoppingWorkItems = new Map<string, Promise<void>>();
  const requestedPasses = new Set<string>();
  const recoveringWorkers = new Set<string>();
  /** Assigned after the service object exists so delivery can start integration immediately. */
  let autoIntegrate: ((taskId: string) => Promise<{ started: boolean; error: string | null }>) | null = null;
  const approvalWaitEndedAt = new Map<string, number>();
  const requireWritableTask = (taskId: string) => {
    const task = tasksDb.getTaskById(taskId);
    if (!task) throw new AppError('Task was not found.', { code: 'TASK_NOT_FOUND', statusCode: 404 });
    if (task.status === 'archived') throw new AppError('请先恢复归档任务。', { code: 'TASK_ARCHIVED', statusCode: 409 });
    return task;
  };

  const recordDecision = (input: { taskId: string; executionId?: string | null; workItemId?: string | null; reason: string; impact: string; suggestedActions: string[]; failureEventId?: number; code?: string; phase?: string; originalError?: string }) => {
    const type = input.workItemId ? 'work_item_coordination_blocked' : 'integration_coordination_blocked';
    const latest = [...tasksDb.listEvents(input.taskId)].reverse().find((event) => event.work_item_id === (input.workItemId ?? null) && (event.type.startsWith(input.workItemId ? 'work_item_coordination_' : 'integration_coordination_') || event.type === 'work_plan_created'));
    if (latest?.type === type && input.failureEventId !== undefined && (JSON.parse(latest.payload) as { failureEventId?: number; code?: string }).failureEventId === input.failureEventId && (!input.code || (JSON.parse(latest.payload) as { code?: string }).code === input.code)) return;
    recordEvent({ taskId: input.taskId, executionId: input.executionId ?? undefined, workItemId: input.workItemId ?? undefined, type, payload: { reason: input.reason, impact: input.impact, suggestedActions: input.suggestedActions, requiresDecision: true, ...(input.failureEventId !== undefined ? { failureEventId: input.failureEventId } : {}), ...(input.code ? { code: input.code } : {}), ...(input.phase ? { phase: input.phase } : {}), ...(input.originalError ? { originalError: input.originalError } : {}) } });
  };

  const reportValidationFailure = (taskId: string, executionId: string | null, failureEventId: number, message: string, phase: string) => recordDecision({ taskId, executionId, failureEventId, phase, originalError: message, code: isIntegrationTransportFailure(message) ? 'INTEGRATION_MONITOR_DISCONNECTED' : 'INTEGRATION_VALIDATION_FAILED', reason: isIntegrationTransportFailure(message) ? `${phase === 'validation' ? '整合验证' : '整合'}的执行监控连接中断：${message}。` : `整合验证未通过：${message}`, impact: isIntegrationTransportFailure(message) ? '已验收成果保留；原生 Agent 可能仍在执行，请先确认当前执行状态，避免重复验证或覆盖改动。' : '交付已进入验证阶段，验证未通过，任务尚未完成；已有成果保留。', suggestedActions: isIntegrationTransportFailure(message) ? ['请先确认原生 Agent 是否仍在执行，并读取本次验证结果，不要重复发送任务。', '确认原执行结束后，继续未完成的整合验证。', '暂缓验证，保留已有成果，等待我处理。'] : ['请说明失败的验证命令、实际错误和可行修复方式，等我决定下一步。', '暂缓验证，保留已有成果，等待我处理。'] });

  const decisionSuperseded = (request: ReturnType<typeof tasksDb.listEvents>[number], events: ReturnType<typeof tasksDb.listEvents>, primarySessionId: string | null) => {
    const scope = request.work_item_id ? 'work_item' : 'integration';
    const payload = readObjectRecord(JSON.parse(request.payload));
    const failureEventId = Number(payload?.failureEventId);
    const failure = Number.isSafeInteger(failureEventId) ? events.find((event) => event.event_id === failureEventId) : null;
    const anchor = failure?.event_id ?? request.event_id;
    return events.some((event) => {
      if (event.event_id <= anchor) return false;
      if (event.type === 'work_plan_created') return true;
      if (event.work_item_id !== request.work_item_id) return false;
      if (event.event_id > request.event_id && [`${scope}_coordination_started`, `${scope}_coordination_blocked`, `${scope}_coordination_completed`, ...(request.work_item_id ? ['work_item_retried', 'work_item_started', 'work_item_delivered', 'work_item_accepted'] : ['integration_reviewing', 'integration_completed'])].includes(event.type)) return true;
      if (request.work_item_id) return ['work_item_retried', 'work_item_started', 'work_item_delivered', 'work_item_accepted'].includes(event.type);
      if (['agent_switch', 'integration_reviewing', 'integration_completed'].includes(event.type)) return true;
      if (event.type !== 'execution_started' || event.execution_id !== primarySessionId) return false;
      // A coordination turn itself can end with a valid BLOCKED report. Only
      // an independent new run supersedes the failure it is anchored to.
      const previousTransition = [...events].reverse().find((entry) => entry.event_id < event.event_id && entry.event_id > anchor && entry.work_item_id === request.work_item_id && (entry.type.startsWith(`${scope}_coordination_`) || ['user_message', 'execution_started', 'agent_switch'].includes(entry.type)));
      return previousTransition?.type !== `${scope}_coordination_started`;
    });
  };

  const pendingDecision = (taskId: string, eventId: number) => {
    const task = requireWritableTask(taskId);
    const events = tasksDb.listEvents(taskId);
    const request = events.find((event) => event.event_id === eventId && ['integration_coordination_blocked', 'work_item_coordination_blocked'].includes(event.type));
    const obsolete = request && decisionSuperseded(request, events, task.primary_session_id);
    if (!request || obsolete || task.status === 'completed' || (request.work_item_id && !currentPlanItems(taskId).some((item) => item.work_item_id === request.work_item_id))) throw new AppError('这个待处理问题已过期，请刷新后查看最新状态。', { code: 'TASK_DECISION_EXPIRED', statusCode: 409 });
    return { eventId: request.event_id, workItemId: request.work_item_id, payload: readObjectRecord(JSON.parse(request.payload)) ?? {} };
  };

  const coordinationOwned = (taskId: string, sessionId: string, startedEventId: number) => tasksDb.getTaskById(taskId)?.primary_session_id === sessionId && tasksDb.getTaskById(taskId)?.status !== 'archived' && !tasksDb.listEvents(taskId).some((event) => event.event_id > startedEventId && (['work_plan_created', 'scheduler_paused', 'agent_switch'].includes(event.type) || (event.type === 'execution_stop_requested' && event.execution_id === sessionId)));

  const getSchedulerState = (taskId: string) => {
    let maxConcurrency = Math.min(DEFAULT_MAX_CONCURRENT_WORKERS, dependencies.maxConcurrentWorkers());
    let paused = false;
    for (const event of tasksDb.listEvents(taskId)) {
      if (event.type === 'scheduler_paused') paused = true;
      if (event.type === 'scheduler_configured') {
        const policy = JSON.parse(event.payload) as { maxConcurrency: number };
        maxConcurrency = Math.min(policy.maxConcurrency, dependencies.maxConcurrentWorkers());
        paused = false;
      }
    }
    return { maxConcurrency, paused };
  };

  const isRunning = (itemId: string): boolean => {
    const item = workItemsDb.getWorkItem(itemId);
    // Provider completion precedes transcript/usage collection. Keep the role
    // busy until its managed attempt has actually delivered or been stopped.
    if (item?.status === 'running' || (item?.status === 'pending' && starting.has(itemId))) return true;
    if (item?.assignee_session_id) {
      return dependencies.isSessionActive(item.assignee_session_id);
    }
    return item?.status === 'running';
  };

  // Setup reservations and running rows can refer to the same worker.
  const occupiedWorkers = () => new Set([...starting, ...workItemsDb.listRunningWorkItems().map((item) => item.work_item_id)]);
  const roleUsage = (roleId: string | null) => [...occupiedWorkers()].filter((id) => workItemsDb.getWorkItem(id)?.role_id === roleId).length;

  const currentPlanItems = (taskId: string): WorkItemRow[] => {
    const items = workItemsDb.listWorkItems(taskId);
    const events = tasksDb.listEvents(taskId);
    const plan = [...events].reverse().find((event) => event.type === 'work_plan_created');
    if (!plan) return items;
    const payload = JSON.parse(plan.payload) as { workItemIds?: string[] };
    // Legacy plans did not record IDs; their rows were inserted in the same
    // transaction immediately before this event. Later explicit edits/retries
    // can opt an older item back in, while superseded queues stay historical.
    const active = new Set(payload.workItemIds ?? items.filter((item) => item.created_at >= plan.created_at).map((item) => item.work_item_id));
    for (const event of events) {
      if (event.event_id > plan.event_id && event.work_item_id && ['work_item_created', 'work_item_retried', 'work_item_updated'].includes(event.type)) active.add(event.work_item_id);
    }
    const byId = new Map(items.map((item) => [item.work_item_id, item]));
    const include = (id: string) => {
      for (const dependencyId of parseDependencies(byId.get(id)?.dependencies ?? '[]')) {
        if (active.has(dependencyId)) continue;
        active.add(dependencyId);
        include(dependencyId);
      }
    };
    for (const id of active) include(id);
    return items.filter((item) => active.has(item.work_item_id));
  };


  type IntegrationWorkspace = { worktreePath: string; branch: string };

  /** The task's dedicated integration checkout, if one was already prepared. */
  const readIntegrationWorkspace = (taskId: string): IntegrationWorkspace | null => {
    const event = [...tasksDb.listEvents(taskId)].reverse().find((entry) => entry.type === 'integration_workspace_prepared');
    if (!event) return null;
    const payload = readObjectRecord(JSON.parse(event.payload));
    if (typeof payload?.worktreePath !== 'string' || typeof payload?.branch !== 'string') return null;
    return { worktreePath: payload.worktreePath, branch: payload.branch };
  };

  /**
   * Prepares a task-private checkout for merging and validating deliveries.
   *
   * The owner never merges into the user's main checkout during integration.
   * All accepted branches are combined and verified here; only after the
   * validation passes is this branch fast-forwarded/merged into main.
   */
  const ensureIntegrationWorkspace = async (task: { task_id: string; project_path: string | null }): Promise<IntegrationWorkspace> => {
    const existing = readIntegrationWorkspace(task.task_id);
    if (existing) return existing;
    if (!task.project_path) throw new AppError('这个任务没有可整合的项目路径。', { code: 'INTEGRATION_PROJECT_MISSING', statusCode: 409 });
    const shortTask = task.task_id.replace(/[^a-zA-Z0-9]/g, '').slice(0, 8);
    const branch = `codex/tasks/${shortTask}/integration-${Date.now().toString(36)}`;
    const baseBranch = await dependencies.readProjectBranch(task.project_path);
    const created = await dependencies.worktrees.create({ projectPath: task.project_path, branch, baseBranch });
    recordEvent({ taskId: task.task_id, type: 'integration_workspace_prepared', payload: { worktreePath: created.worktreePath, branch: created.branch, baseBranch } });
    // Internal checkouts are not projects the user opened.
    dependencies.archiveProjectPath(created.worktreePath);
    return { worktreePath: created.worktreePath, branch: created.branch };
  };

  const listWorkItems = (taskId: string, options: { currentPlanOnly?: boolean } = {}): WorkItemView[] => {
    const items = options.currentPlanOnly ? currentPlanItems(taskId) : workItemsDb.listWorkItems(taskId);
    const overrides = readWorkItemSelectionOverrides(taskId);
    return items.map((item) => toView(item, isRunning(item.work_item_id), overrides));
  };

  const dependenciesSatisfied = (item: WorkItemRow, byId: Map<string, WorkItemRow>): boolean =>
    parseDependencies(item.dependencies).every((dependencyId) =>
      SATISFIED_DEPENDENCY_STATUSES.has(byId.get(dependencyId)?.status ?? ''),
    );

  const recordEvent = (input: {
    taskId: string;
    executionId?: string | null;
    workItemId?: string | null;
    type: string;
    payload?: unknown;
  }): number => {
    return tasksDb.recordEvent(input);
  };

  /**
   * Publishes a delivered work item as a 工作志 record (fire-and-forget).
   *
   * Called after the delivery row and timeline event are already persisted, so
   * a slow or failing vault/ai-memory write can only cost the record itself —
   * never the delivery, the dispatch, or the scheduler's error pipeline.
   */
  async function publishWorkRecord(item: WorkItemRow, context: { summary: string | null; files: string | null; commit: string | null; tokensUsed: number; sessionId: string | null }): Promise<void> {
    const { summary, files, commit, tokensUsed, sessionId } = context;
    try {
      const snapshotTask = tasksDb.getTaskById(item.task_id);
      const role = snapshotTask ? readTaskRoleSnapshot(snapshotTask.selected_roles).find((entry) => entry.roleId === item.role_id) : undefined;
      const memoryOutcome = await dependencies.memory.createRecord({
        taskId: item.task_id,
        userId: snapshotTask?.user_id ?? null,
        workItemId: item.work_item_id,
        sessionId,
        roleId: item.role_id,
        employeeName: role?.name ?? item.title,
        provider: item.provider ?? snapshotTask?.provider ?? null,
        workItemTitle: item.title,
        taskTitle: snapshotTask?.title ?? null,
        branch: item.branch,
        summary,
        files,
        tests: extractDeliverySection(summary, ['验证结果', '测试结果', 'Tests', 'Verification']),
        projectPath: snapshotTask?.project_path ?? null,
        tokensUsed,
      });
      recordEvent({
        taskId: item.task_id,
        executionId: sessionId,
        workItemId: item.work_item_id,
        type: 'work_record_saved',
        payload: {
          recordId: memoryOutcome.recordId,
          title: item.title,
          tags: memoryOutcome.tags,
          employeeName: role?.name ?? item.title,
          commit,
          vaultPath: memoryOutcome.vaultPath,
        },
      });
    } catch (error) {
      console.error('[WorkItems] Work record creation failed', {
        taskId: item.task_id,
        workItemId: item.work_item_id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /**
   * Starts one work item: provisions its isolated worktree when it may write the
   * repository, creates its worker execution session, records the run, and
   * dispatches the worker turn. The dispatched promise finalizes the item.
   */
  async function startWorkItem(item: WorkItemRow): Promise<void> {
    if (starting.has(item.work_item_id)) {
      return;
    }
    starting.add(item.work_item_id);

    try {
      const task = tasksDb.getTaskById(item.task_id);
      if (!task) {
        throw new AppError(`Task "${item.task_id}" was not found.`, {
          code: 'TASK_NOT_FOUND',
          statusCode: 404,
        });
      }
      if (task.status === 'archived') throw new AppError('任务已归档。', { code: 'TASK_ARCHIVED', statusCode: 409 });
      if (readTaskRoleSnapshot(task.selected_roles).some((role) => role.kind === 'solo')) throw new AppError('单人角色任务不使用工作单。', { code: 'TASK_SOLO_MODE', statusCode: 409 });

      const projectPath = task.project_path ?? '';
      if (!projectPath) {
        workItemsDb.updateWorkItemDelivery({
          workItemId: item.work_item_id,
          status: 'failed',
          summary: null,
          blockers: '任务没有可用的项目路径。',
        });
        recordEvent({
          taskId: item.task_id,
          workItemId: item.work_item_id,
          type: 'work_item_failed',
          payload: { error: 'TASK_PROJECT_PATH_MISSING' },
        });
        return;
      }

      const provider = (item.provider as LLMProvider | null) ?? (task.provider as LLMProvider | null) ?? 'claude';
      const retry = [...tasksDb.listEvents(item.task_id)].reverse().find((event) => event.work_item_id === item.work_item_id && event.type === 'work_item_retried' && readObjectRecord(JSON.parse(event.payload).role));
      const retryRole = retry ? readObjectRecord(JSON.parse(retry.payload).role) as TaskRoleTemplate | null : null;
      const selectedRole = retryRole ?? readTaskRoleSnapshot(task.selected_roles).find((role) => role.roleId === item.role_id);
      const credentialId = readWorkItemCredential(item.task_id, item.work_item_id, selectedRole?.provider === provider ? selectedRole.credentialId : null);
      let target = await dependencies.prepareTarget({ provider, model: item.model ?? undefined, openCodeServerId: readWorkItemServer(item.task_id, item.work_item_id), credentialId, userId: task.user_id ?? undefined, projectPath });
      const cancelled = () => getSchedulerState(item.task_id).paused || workItemsDb.getWorkItem(item.work_item_id)?.status === 'cancelled' || tasksDb.getTaskById(item.task_id)?.status === 'archived';
      if (cancelled()) return;
      const canModifyRepo = item.can_modify_repo !== 0;
      if (!dependencies.runtime.hasRuntime(provider)) throw new AppError('员工 Agent 不可用。', { code: 'TASK_PROVIDER_UNAVAILABLE', statusCode: 409 });
      const dependencyItems = parseDependencies(item.dependencies).map((id) => workItemsDb.getWorkItem(id)).filter((entry): entry is WorkItemRow => Boolean(entry));
      const needsWorkspace = canModifyRepo || dependencyItems.some((entry) => entry.worktree_path !== null);

      // Every write-capable worker gets its own checkout so concurrent workers
      // cannot overwrite each other's files. Read-only workers share the repo.
      let runPath = projectPath;
      let worktreePath: string | null = item.worktree_path;
      let branch: string | null = item.branch;
      if (needsWorkspace) {
        if (!worktreePath) {
          const shortTask = item.task_id.replace(/[^a-zA-Z0-9]/g, '').slice(0, 8);
          const shortItem = item.work_item_id.replace(/[^a-zA-Z0-9]/g, '').slice(0, 8);
          branch = `codex/tasks/${shortTask}/${shortItem}`;
          try {
            const baseBranch = await dependencies.readProjectBranch(projectPath);
            const created = await dependencies.worktrees.create({ projectPath, branch, baseBranch });
            worktreePath = created.worktreePath;
            branch = created.branch;
            workItemsDb.setWorkItemWorkspace(item.work_item_id, worktreePath, branch);
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            workItemsDb.updateWorkItemDelivery({
              workItemId: item.work_item_id,
              status: 'failed',
              blockers: `无法创建隔离 worktree：${message}`,
            });
            recordEvent({
              taskId: item.task_id,
              workItemId: item.work_item_id,
              type: 'work_item_failed',
              payload: { error: 'WORKTREE_CREATE_FAILED', message },
            });
            return;
          }
        }
        runPath = worktreePath;
        const prepared = tasksDb.listEvents(item.task_id).some((event) => event.type === 'work_item_workspace_prepared' && event.work_item_id === item.work_item_id);
        if (!prepared) {
          const baseCommit = await dependencies.prepareWorkspace(projectPath, worktreePath, dependencyItems, { baseCommit: workspaceBase(item.task_id, item.work_item_id), onSeed: (commit) => recordEvent({ taskId: item.task_id, workItemId: item.work_item_id, type: 'work_item_workspace_seeded', payload: { baseCommit: commit } }) });
          recordEvent({ taskId: item.task_id, workItemId: item.work_item_id, type: 'work_item_workspace_prepared', payload: { baseCommit: baseCommit ?? null } });
        }
      }

      if (cancelled()) return;
      if (credentialId) target = await dependencies.prepareTarget({ provider, model: item.model ?? undefined, credentialId, userId: task.user_id ?? undefined, projectPath: runPath });
      const created = await dependencies.createExecutionSession({
        taskId: item.task_id,
        sourceSessionId: task.primary_session_id ?? null,
        provider,
        projectPath: runPath,
        title: item.title?.trim() || item.goal?.trim() || item.work_item_id,
        role: 'worker',
        ...(target.model ? { model: target.model } : {}),
        ...(target.openCodeServerId ? { openCodeServerId: target.openCodeServerId } : {}),
      });
      if (cancelled()) {
        if (needsWorkspace && worktreePath) dependencies.archiveProjectPath(worktreePath);
        sessionsDb.deleteSessionById(created.sessionId);
        return;
      }
      if (created.model && sessionsDb.getSessionById(created.sessionId)) providerModelsService.setSessionModel(provider, created.sessionId, created.model);
      if (selectedRole?.provider === provider && selectedRole.effort && sessionsDb.getSessionById(created.sessionId)) providerModelsService.setSessionEffort(provider, created.sessionId, selectedRole.effort);

      // The worktree had to be registered as a project for the session's foreign
      // key, but an internal worker checkout is not a project the user opened.
      if (needsWorkspace && worktreePath) {
        dependencies.archiveProjectPath(worktreePath);
      }

      const runId = randomUUID();
      workItemsDb.startRun({
        runId,
        workItemId: item.work_item_id,
        sessionId: created.sessionId,
        provider,
      });
      workItemsDb.updateWorkItemAssignment({
        workItemId: item.work_item_id,
        assigneeSessionId: created.sessionId,
        provider,
        model: created.model ?? item.model ?? null,
        worktreePath,
        branch,
      });
      recordEvent({
        taskId: item.task_id,
        executionId: created.sessionId,
        workItemId: item.work_item_id,
        type: 'work_item_started',
        payload: { provider, worktreePath, model: created.model ?? null, role: selectedRole ?? null },
      });
      if (selectedRole && !tasksDb.listEvents(item.task_id).some((event) => event.type === 'employee_joined' && (JSON.parse(event.payload) as { roleId?: string }).roleId === selectedRole.roleId)) {
        recordEvent({ taskId: item.task_id, executionId: created.sessionId, workItemId: item.work_item_id, type: 'employee_joined', payload: { roleId: selectedRole.roleId, name: selectedRole.name, animalId: selectedRole.animalId, accessory: selectedRole.accessory ?? 'auto', level: selectedRole.level ?? 1 } });
      }

      const dependencyTitles = parseDependencies(item.dependencies)
        .map((dependencyId) => workItemsDb.getWorkItem(dependencyId)?.title?.trim() || dependencyId);

      // The worker's role requirements, global plus the task's own project, are injected on every run.
      const projectId = task.project_path ? projectsDb.getProjectPath(task.project_path)?.project_id ?? null : null;
      const requirements = task.user_id == null || !item.role_id ? [] : taskRoleRequirementsDb.listForRole(task.user_id, item.role_id)
        .filter((row) => row.enabled && (row.project_id === null || row.project_id === projectId))
        .map((row) => `- ${row.project_id === null ? '[全局]' : '[本项目]'}${row.trigger_text ? `（${row.trigger_text}）` : ''}：${row.content}`);

      let prompt = buildWorkerPrompt({
        workItem: item,
        taskTitle: task.title?.trim() || task.task_id,
        taskGoal: task.goal,
        dependencyTitles,
        runPath,
        isolatedWorktree: canModifyRepo,
        requirements,
        discipline: isTaskDiscipline(item.discipline) ? item.discipline : null,
        roleDisciplines: selectedRole?.disciplines ?? [],
      });
      // Recent records from the same project let a worker continue, rather than
      // duplicate, conclusions the team already reached. The hint is advisory:
      // a broken memory backend must never break a dispatch.
      let memoryHint = '';
      try {
        memoryHint = task.project_path
          ? dependencies.memory.summarizeRecordsForPrompt(dependencies.memory.recentRecords(task.project_path))
          : '';
      } catch (error) {
        console.warn('[WorkItems] Work record hint failed', { error: error instanceof Error ? error.message : String(error) });
      }
      if (memoryHint) prompt += `\n\n${memoryHint}`;

      const latestRetry = tasksDb.listEvents(item.task_id).reverse().find((event) => event.work_item_id === item.work_item_id && event.type === 'work_item_retried');
      if (latestRetry) {
        const context = JSON.parse(latestRetry.payload) as { feedback?: string; previousDelivery?: string };
        prompt += `\n===== 接续工作 =====\n已有工作成果保留在当前工作区，请先检查文件状态，避免重复完成。\n之前交付：${context.previousDelivery ?? '无'}\n返工要求：${context.feedback ?? '继续未完成工作'}`;
      }

      // Dispatch without awaiting the turn: a worker run can take minutes, and
      // the scheduler must stay free to start its siblings up to the cap. The
      // run's promise finalizes the item (and starts whatever it unblocks).
      Promise.resolve(
        dependencies.dispatchTurn(
          {
            sessionId: created.sessionId,
            userId: task.user_id,
            content: prompt,
            // Every worker, read-only or not, follows the task's permission mode
            // so a chosen "全部通过" is not silently downgraded to plan mode.
            options: { attachments: readTaskAttachments(item.task_id, item.work_item_id), ...(created.model ? { model: created.model } : {}), ...(selectedRole?.provider === provider && selectedRole.effort ? { effort: selectedRole.effort } : {}), ...(selectedRole?.provider === provider && selectedRole.fastMode ? { fastMode: true } : {}), permissionMode: readTaskPermissionMode(task.permission_mode) ?? DEFAULT_TASK_PERMISSION_MODE },
            // Worker turns must not be auto-replayed after a restart; recovery
            // marks them interrupted so no file changes are applied twice.
            resumable: false,
          },
          { runtime: dependencies.runtime },
        ),
      )
        .then((result) => finalizeWorkItem(item.work_item_id, { runId, error: result.error ?? (result.started ? null : '员工未能启动') }))
        .catch((error: unknown) => {
          return finalizeWorkItem(item.work_item_id, { runId, error: error instanceof Error ? error.message : String(error) });
        });
    } catch (error) {
      if (workItemsDb.getWorkItem(item.work_item_id)?.status === 'cancelled' || getSchedulerState(item.task_id).paused) return;
      const message = error instanceof Error ? error.message : String(error);
      recordEvent({
        taskId: item.task_id,
        workItemId: item.work_item_id,
        type: 'work_item_failed',
        payload: { error: 'WORK_ITEM_START_FAILED', message },
      });
      workItemsDb.updateWorkItemDelivery({
        workItemId: item.work_item_id,
        status: 'failed',
        blockers: message,
      });
    } finally {
      starting.delete(item.work_item_id);
    }
  }

  /**
   * Records the outcome of a worker run: the last assistant message becomes the
   * delivery summary, the worktree diff becomes the changed-file list, and the
   * provider's usage is attributed to the run. Then it lets the scheduler start
   * any items this delivery unblocked.
   */
  async function finalizeWorkItem(
    workItemId: string,
    input: { runId: string; error: string | null; recoveredSummary?: string; dispatchAfterwards?: boolean },
  ): Promise<void> {
    // An abort can resolve the native turn before the stop call itself returns.
    // Publish neither a delivery nor a failure until its stop outcome is known.
    await stoppingWorkItems.get(workItemId)?.catch(() => undefined);
    const item = workItemsDb.getWorkItem(workItemId);
    if (!item) {
      return;
    }
    if (workItemsDb.getLatestRun(workItemId)?.run_id !== input.runId || item.status !== 'running') return;

    const sessionId = item.assignee_session_id;
    let summary: string | null = input.recoveredSummary ?? null;
    if (sessionId && input.recoveredSummary === undefined) {
      const history = await dependencies.fetchHistory(sessionId, { limit: null }).catch(() => null);
      summary = history ? lastAssistantText(history.messages) : null;
    }

    let files: string | null = null;
    let commit: string | null = null;
    if (item.worktree_path) {
      files = await dependencies.readChangedFiles(item.worktree_path).catch(() => null);
      if (!input.error && item.can_modify_repo) {
        try {
          commit = await dependencies.checkpointWorkspace(item.worktree_path, item.title ?? workItemId);
          const changes = await dependencies.readDiff(tasksDb.getTaskById(item.task_id)?.project_path ?? '', item.worktree_path, workspaceBase(item.task_id, workItemId));
          files = changes.files.map((file) => `${file.status} ${file.path}`).join('\n');
        } catch (error) {
          input.error = `保存交付检查点失败：${error instanceof Error ? error.message : String(error)}`;
        }
      }
    }
    // Transcript/usage reads await provider I/O; a stop/retry may have happened
    // meanwhile. Only the currently running attempt may publish delivery.
    if (workItemsDb.getLatestRun(workItemId)?.run_id !== input.runId || workItemsDb.getWorkItem(workItemId)?.status !== 'running') return;

    let tokensUsed = 0;
    let usageUnknown = false;
    if (sessionId) {
      try {
        const usage = await dependencies.getSessionTokenUsage(sessionId);
        tokensUsed = usage.used;
        usageUnknown = Boolean(usage.unsupported);
      } catch {
        usageUnknown = true;
      }
    }

    await stoppingWorkItems.get(workItemId)?.catch(() => undefined);
    if (workItemsDb.getLatestRun(workItemId)?.run_id !== input.runId || workItemsDb.getWorkItem(workItemId)?.status !== 'running') return;
    const status = input.error ? 'failed' : 'delivered';
    workItemsDb.finishRun({
      runId: input.runId,
      status: input.error ? 'failed' : 'completed',
      tokensUsed,
      usageUnknown,
      error: input.error,
    });
    workItemsDb.updateWorkItemDelivery({
      workItemId,
      status,
      summary,
      files,
      tests: extractDeliverySection(summary, ['验证结果', '测试结果', 'Tests', 'Verification']),
      risks: extractDeliverySection(summary, ['风险与阻塞', '风险', 'Risks', 'Blockers']),
      blockers: input.error,
    });
    recordEvent({
      taskId: item.task_id,
      executionId: sessionId,
      workItemId,
      type: status === 'delivered' ? 'work_item_delivered' : 'work_item_failed',
      payload: { error: input.error, tokensUsed, usageUnknown, commit },
    });

    // A successful delivery becomes a 工作志 record so the team can continue
    // this kind of work later; a failure publishes no record. The record write
    // is fire-and-forget: the delivery itself is already persisted above, and
    // the scheduler must not block (or crash) on vault/network bookkeeping.
    if (status === 'delivered') {
      void publishWorkRecord(item, { summary, files, commit, tokensUsed, sessionId });
    }

    if (input.dispatchAfterwards === false) return;

    if (!getSchedulerState(item.task_id).paused) {
      // A delivery may have unblocked dependents; a scheduler pass starts them.
      void dispatchTask(item.task_id, { automatic: true }).catch((error: unknown) => {
        console.error('[WorkItems] Post-delivery dispatch failed', {
          taskId: item.task_id,
          error: error instanceof Error ? error.message : String(error),
        });
      });
    }
    // Capacity released by one project is also available to other explicitly
    // dispatched projects; interrupted tasks are never automatically replayed.
    for (const task of tasksDb.listTasks()) {
      if (task.task_id === item.task_id || getSchedulerState(task.task_id).paused || !tasksDb.listEvents(task.task_id).some((event) => event.type === 'scheduler_configured')) continue;
      void dispatchTask(task.task_id, { automatic: true }).catch(() => undefined);
    }
    // The last delivery starts the owner's integration immediately; no manual
    // acceptance click and no maintenance delay is needed for an ordinary task.
    if (status === 'delivered' && !getSchedulerState(item.task_id).paused && autoIntegrate) {
      const liveItems = currentPlanItems(item.task_id);
      if (liveItems.length && liveItems.every((entry) => ['delivered', 'accepted'].includes(entry.status))) {
        void autoIntegrate(item.task_id).catch((error: unknown) => {
          console.error('[WorkItems] Automatic integration failed to start', { taskId: item.task_id, error: error instanceof Error ? error.message : String(error) });
        });
      }
    }
  }

  /**
   * Turns the boss's planning reply into work items.
   *
   * Called after a plan turn settles. A reply that does not parse into at least
   * one usable entry creates nothing and is recorded as a failed plan, so the
   * user can retry instead of getting an empty or broken work-item list.
   */
  async function finalizePlan(
    taskId: string,
    bossSessionId: string,
    result: { started: boolean; error: string | null },
    automatic?: { roles: TaskRoleTemplate[]; startEventId: number; planText?: string; followup?: boolean; goal?: string; attachments?: ChatAttachmentDescriptor[] },
  ): Promise<void> {
    const fail = (error: string) => recordEvent({ taskId, executionId: bossSessionId, type: automatic ? 'auto_configuration_failed' : 'work_plan_failed', payload: { error } });
    const currentTask = () => {
      const task = tasksDb.getTaskById(taskId);
      if (!task || task.status === 'archived' || task.primary_session_id !== bossSessionId || (automatic && tasksDb.listEvents(taskId).some((event) => event.event_id > automatic.startEventId && ['scheduler_paused', 'agent_switch', 'execution_stop_requested'].includes(event.type)))) return null;
      return task;
    };
    if (!currentTask()) return;
    if (result.error || !result.started) { fail(result.error ?? 'WORK_PLAN_NOT_STARTED'); return; }
    const history = automatic?.planText ? null : await dependencies.fetchHistory(bossSessionId, { limit: null }).catch(() => null);
    if (!currentTask()) return;
    const text = automatic?.planText ?? (history ? lastAssistantText(history.messages) : null);
    const autoPlan = automatic && text ? extractAutomaticPlan(text) : null;
    const entries = automatic ? autoPlan?.entries : text ? extractWorkPlan(text) : null;
    if (!entries) { fail('WORK_PLAN_UNPARSEABLE'); return; }
    if (entries.length > 6) { fail('WORK_PLAN_INVALID'); return; }

    const task = currentTask()!;
    if (automatic && autoPlan?.mode === 'solo') {
      let role = automatic.roles.find((entry) => entry.roleId === autoPlan.roleId && entry.kind !== 'boss');
      if (!role) { fail('WORK_PLAN_INVALID_ROLE'); return; }
      if (!role.provider) {
        // Unconfigured roles inherit the planner's provider or the office
        // default agent, so sending a goal never stops at a configuration page.
        const fallback = resolveFallbackExecution(task);
        if (!fallback) { recordEvent({ taskId, executionId: bossSessionId, type: 'auto_configuration_waiting', payload: { roleIds: [role.roleId], planText: text, mode: 'solo', plannedNodes: [{ title: task.title ?? role.name, roleId: role.roleId, dependsOn: [] }] } }); return; }
        role = { ...role, provider: fallback.provider, ...(fallback.model ? { model: fallback.model } : {}), ...(fallback.credentialId ? { credentialId: fallback.credentialId } : {}), ...(fallback.openCodeServerId ? { openCodeServerId: fallback.openCodeServerId } : {}) };
      }
      if (!role.provider) { fail('TASK_PROVIDER_UNAVAILABLE'); return; }
      if (!dependencies.runtime.hasRuntime(role.provider)) { fail('TASK_PROVIDER_UNAVAILABLE'); return; }
      const target = await dependencies.prepareTarget({ provider: role.provider, model: role.model ?? role.effectiveModel ?? undefined, openCodeServerId: role.openCodeServerId ?? undefined, effort: role.effort ?? undefined, credentialId: role.credentialId, userId: task.user_id ?? undefined, projectPath: task.project_path ?? undefined });
      if (!currentTask()) return;
      // Separate task sessions may run concurrently in the same project, as
      // ordinary chats do. Only an in-progress merge reserves the main checkout.
      if (task.project_path && mergingProjects.has(task.project_path)) { fail('PROJECT_MERGE_BUSY'); return; }
      const created = await dependencies.createExecutionSession({ taskId, sourceSessionId: bossSessionId, provider: role.provider, projectPath: task.project_path ?? '', title: role.name, role: 'main', model: target.model, openCodeServerId: target.openCodeServerId });
      if (!currentTask()) { if (sessionsDb.getSessionById(created.sessionId)) sessionsDb.deleteSessionById(created.sessionId); return; }
      const selected = { ...role, model: target.model ?? role.model, openCodeServerId: target.openCodeServerId ?? role.openCodeServerId, kind: 'solo' as const };
      getConnection().transaction(() => {
        tasksDb.setSelectedRoles(taskId, automatic.followup ? [...readTaskRoleSnapshot(task.selected_roles).filter((entry) => entry.roleId !== selected.roleId).map((entry) => ({ ...entry, kind: 'worker' as const })), selected] : [selected]);
        tasksDb.assignSessionToTask(bossSessionId, taskId, 'planner');
        tasksDb.setTaskPrimary(taskId, created.sessionId, target.provider);
        if (target.model && sessionsDb.getSessionById(created.sessionId)) providerModelsService.setSessionModel(target.provider, created.sessionId, target.model);
        if (role.effort && sessionsDb.getSessionById(created.sessionId)) providerModelsService.setSessionEffort(target.provider, created.sessionId, role.effort);
        recordEvent({ taskId, executionId: created.sessionId, type: 'auto_configuration_completed', payload: { mode: 'solo', roleIds: [role.roleId] } });
        if (!tasksDb.listEvents(taskId).some((event) => event.type === 'employee_joined' && (JSON.parse(event.payload) as { roleId?: string }).roleId === selected.roleId)) recordEvent({ taskId, executionId: created.sessionId, type: 'employee_joined', payload: { roleId: selected.roleId, name: selected.name, animalId: selected.animalId, accessory: selected.accessory ?? 'auto', level: selected.level ?? 1 } });
      })();
      const runEventId = recordEvent({ taskId, executionId: created.sessionId, type: 'auto_execution_started', payload: { mode: 'solo', role: selected } });
      void Promise.resolve().then(() => dependencies.dispatchTurn({ sessionId: created.sessionId, userId: task.user_id, content: `===== 自动执行任务 =====\n用户目标：${stripCollaborationPrefix(automatic.goal ?? task.goal ?? '')}\n角色：${role.name}\n职责：${role.responsibility}${role.disciplines?.length ? `\n执行侧重：${role.disciplines.map((discipline) => taskDisciplineName(discipline)).join(' → ')}。请先完成前面的成果，再进入后续工作。` : ''}\n请根据项目现状完成目标和必要的测试，交付实际结果。`, options: { attachments: automatic.attachments ?? readTaskAttachments(taskId), permissionMode: readTaskPermissionMode(task.permission_mode) ?? DEFAULT_TASK_PERMISSION_MODE, ...(target.model ? { model: target.model } : {}), ...(role.effort ? { effort: role.effort } : {}), ...(role.fastMode ? { fastMode: true } : {}) }, resumable: false }, { runtime: dependencies.runtime })).then((outcome) => {
        if (tasksDb.getTaskById(taskId)?.primary_session_id !== created.sessionId || tasksDb.listEvents(taskId).some((event) => event.event_id > runEventId && ['scheduler_paused', 'execution_stop_requested', 'agent_switch'].includes(event.type))) return;
        const error = outcome.error ?? (outcome.started ? null : '执行未启动');
        recordEvent({ taskId, executionId: created.sessionId, type: error ? 'auto_execution_failed' : 'auto_execution_completed', payload: { error } });
      }).catch((error: unknown) => recordEvent({ taskId, executionId: created.sessionId, type: 'auto_execution_failed', payload: { error: error instanceof Error ? error.message : String(error) } }));
      return;
    }

    const roles = automatic?.roles ?? [];
    const chosenRoles = entries.map((entry) => roles.find((role) => role.roleId === entry.roleId && role.kind === 'worker'));
    if (automatic && chosenRoles.some((role) => !role)) { fail('WORK_PLAN_INVALID_ROLE'); return; }
    const keyToId = new Map<string, string>();
    const ids: string[] = entries.map(() => randomUUID());
    for (let index = 0; index < entries.length; index += 1) {
      for (const key of new Set([entries[index].key ?? entries[index].title, entries[index].title])) {
        if (keyToId.has(key)) { fail('WORK_PLAN_DUPLICATE_KEY'); return; }
        keyToId.set(key, ids[index]);
      }
    }
    const deps = entries.map((entry) => (entry.dependsOn ?? []).map((reference) => keyToId.get(reference.trim())));
    const visiting = new Set<string>();
    const visited = new Set<string>();
    const visit = (id: string): boolean => {
      if (visiting.has(id)) return false;
      if (visited.has(id)) return true;
      visiting.add(id);
      for (const dependency of deps[ids.indexOf(id)] ?? []) if (!dependency || !visit(dependency)) return false;
      visiting.delete(id); visited.add(id); return true;
    };
    if (!ids.every(visit)) { fail('WORK_PLAN_INVALID_DEPENDENCIES'); return; }
    if (automatic) {
      const missing = chosenRoles.filter((role) => !role!.provider);
      if (missing.length) {
        // Unconfigured worker roles inherit the planner's provider or the
        // office default agent instead of pausing for manual configuration.
        const fallback = resolveFallbackExecution(task);
        if (!fallback) { recordEvent({ taskId, executionId: bossSessionId, type: 'auto_configuration_waiting', payload: { roleIds: [...new Set(missing.map((role) => role!.roleId))], planText: text, mode: 'team', plannedNodes: entries } }); return; }
        for (let index = 0; index < chosenRoles.length; index += 1) {
          const role = chosenRoles[index]!;
          if (role.provider) continue;
          chosenRoles[index] = { ...role, provider: fallback.provider, ...(fallback.model ? { model: fallback.model } : {}), ...(fallback.credentialId ? { credentialId: fallback.credentialId } : {}), ...(fallback.openCodeServerId ? { openCodeServerId: fallback.openCodeServerId } : {}) };
        }
      }
      await Promise.all([...new Map(chosenRoles.map((role) => [role!.roleId, role!])).values()].map((role) => {
        if (!dependencies.runtime.hasRuntime(role.provider!)) throw new AppError('分配的Agent不可用。', { code: 'TASK_PROVIDER_UNAVAILABLE', statusCode: 409 });
        return dependencies.prepareTarget({ provider: role.provider!, model: role.model ?? role.effectiveModel ?? undefined, openCodeServerId: role.openCodeServerId ?? undefined, effort: role.effort ?? undefined, credentialId: role.credentialId, userId: task.user_id ?? undefined, projectPath: task.project_path ?? undefined }).then((target) => { role.model = target.model ?? role.model; role.openCodeServerId = target.openCodeServerId ?? role.openCodeServerId; });
      }));
      if (!currentTask()) return;
    }
    getConnection().transaction(() => {
      if (automatic) {
        const previous = readTaskRoleSnapshot(task.selected_roles);
        const boss = [...previous].reverse().find((role) => role.kind === 'boss' || role.kind === 'solo');
        tasksDb.setSelectedRoles(taskId, [...new Map([...(automatic.followup ? previous.map((role) => ({ ...role, kind: 'worker' as const })) : []), ...chosenRoles.map((role) => role!), ...(boss ? [{ ...boss, kind: 'boss' as const }] : [])].map((role) => [role.roleId, role])).values()]);
      }
      for (let index = 0; index < entries.length; index += 1) {
        const entry = entries[index];
        const role = chosenRoles[index];
        const rawGoal = entry.goal ?? task.goal ?? '';
        const cleanGoal = stripCollaborationPrefix(rawGoal);
        workItemsDb.createWorkItem({ workItemId: ids[index], taskId, roleId: role?.roleId, title: entry.title, goal: role ? `${cleanGoal}\n职责：${role.responsibility}` : (cleanGoal || null), acceptance: entry.acceptance ?? null, scope: entry.scope ?? null, dependencies: deps[index] as string[], resultFormat: null, discipline: plannedDiscipline(entry, role), canModifyRepo: entry.canModifyRepo !== false, provider: role?.provider, model: role?.model });
        if (role?.openCodeServerId) recordEvent({ taskId, workItemId: ids[index], type: 'work_item_created', payload: { title: entry.title, openCodeServerId: role.openCodeServerId } });
        if (automatic?.attachments?.length) recordEvent({ taskId, workItemId: ids[index], type: 'work_item_attachments', payload: { attachments: automatic.attachments } });
      }
      recordEvent({ taskId, executionId: bossSessionId, type: 'work_plan_created', payload: { count: entries.length, workItemIds: ids } });
      if (automatic) recordEvent({ taskId, executionId: bossSessionId, type: 'auto_configuration_completed', payload: { mode: 'team', roleIds: [...new Set(chosenRoles.map((role) => role!.roleId))], count: entries.length } });
    })();
    if (automatic) await dispatchTask(taskId);
  }

  /**
   * Runs one scheduler pass for a task: starts every pending item whose
   * dependencies are satisfied, up to the concurrency cap.
   */
  async function dispatchTask(
    taskId: string,
    options: { maxConcurrency?: number; automatic?: boolean } = {},
  ): Promise<TaskDispatchResult> {
    if (dispatchingTasks.has(taskId)) {
      requestedPasses.add(taskId);
      return {
        taskId,
        started: [],
        blocked: [],
        running: listWorkItems(taskId).filter((item) => item.isRunning).map((item) => item.workItemId),
      };
    }
    const task = tasksDb.getTaskById(taskId);
    if (!task) throw new AppError('Task was not found.', { code: 'TASK_NOT_FOUND', statusCode: 404 });
    if (task.status === 'archived') throw new AppError('任务已归档。', { code: 'TASK_ARCHIVED', statusCode: 409 });
    if (!options.automatic) recordEvent({ taskId, type: 'scheduler_configured', payload: { maxConcurrency: Math.min(Math.max(1, Math.floor(options.maxConcurrency ?? getSchedulerState(taskId).maxConcurrency)), dependencies.maxConcurrentWorkers()) } });
    else if (getSchedulerState(taskId).paused) return { taskId, started: [], blocked: [], running: [] };
    dispatchingTasks.add(taskId);

    try {
      const items = currentPlanItems(taskId);
      const byId = new Map(items.map((item) => [item.work_item_id, item]));
      const running = items.filter((item) => item.status === 'running');
      const state = getSchedulerState(taskId);
      const cap = state.maxConcurrency;
      const globallyRunning = workItemsDb.listRunningWorkItems();
      // A task that is already running must leave one global slot for a task
      // that has runnable work but no running worker. Without this reservation a
      // busy task refills its own freed slot synchronously and a queued task can
      // be starved even though every task is healthy.
      const runningByTask = new Map<string, number>();
      for (const item of globallyRunning) runningByTask.set(item.task_id, (runningByTask.get(item.task_id) ?? 0) + 1);
      const reserveForStarvedTask = running.length > 0 && tasksDb.listTasks({ origin: 'office' }).some((row) => {
        if (row.task_id === taskId || row.status === 'archived' || row.status === 'completed') return false;
        if ((runningByTask.get(row.task_id) ?? 0) > 0) return false;
        const otherItems = currentPlanItems(row.task_id);
        if (!otherItems.some((item) => item.status === 'pending')) return false;
        const otherById = new Map(otherItems.map((item) => [item.work_item_id, item]));
        return otherItems.some((item) => item.status === 'pending' && dependenciesSatisfied(item, otherById));
      }) ? 1 : 0;
      const slots = Math.max(0, Math.min(cap - running.length, dependencies.maxConcurrentWorkers() - occupiedWorkers().size - reserveForStarvedTask));

      const runnable: WorkItemRow[] = [];
      const blocked: string[] = [];
      for (const item of items) {
        if (item.status !== 'pending') {
          continue;
        }
        if (dependenciesSatisfied(item, byId)) {
          runnable.push(item);
        } else {
          blocked.push(item.work_item_id);
        }
      }

      // Discipline priority decides which ready items claim the limited slots.
      // Dependencies still gate startability, and plan order breaks ties, so a
      // low-priority item is delayed rather than starved or allowed to jump a
      // dependency.
      const roleById = new Map(readTaskRoleSnapshot(task.selected_roles).map((role) => [role.roleId, role]));
      const planOrder = new Map(items.map((item, index) => [item.work_item_id, index]));
      runnable.sort((left, right) =>
        roleDisciplineRank(roleById.get(left.role_id ?? ''), left.discipline) - roleDisciplineRank(roleById.get(right.role_id ?? ''), right.discipline)
        || (planOrder.get(left.work_item_id) ?? 0) - (planOrder.get(right.work_item_id) ?? 0));

      const started: string[] = [];
      const roles = readTaskRoleSnapshot(task.selected_roles);
      const setups: Promise<void>[] = [];
      // Preserve discipline order while lending unused role capacity to other ready work.
      while (runnable.length && setups.length < slots && occupiedWorkers().size < dependencies.maxConcurrentWorkers()) {
        const preferred = runnable.findIndex((item) => !item.role_id || roleUsage(item.role_id) < (roles.find((role) => role.roleId === item.role_id)?.workCoreCount ?? 1));
        const index = preferred >= 0 ? preferred : runnable.findIndex((item) => !item.role_id || roleUsage(item.role_id) < (roles.find((role) => role.roleId === item.role_id)?.maxConcurrency ?? 3));
        if (index < 0) break;
        const [item] = runnable.splice(index, 1);
        setups.push(startWorkItem(item).then(() => {
          if (workItemsDb.getWorkItem(item.work_item_id)?.status === 'running') started.push(item.work_item_id);
        }));
      }
      await Promise.all(setups);

      return {
        taskId,
        started,
        blocked,
        running: workItemsDb
          .listWorkItems(taskId)
          .filter((item) => item.status === 'running')
          .map((item) => item.work_item_id),
      };
    } finally {
      dispatchingTasks.delete(taskId);
      if (requestedPasses.delete(taskId)) queueMicrotask(() => { void dispatchTask(taskId, { automatic: true }).catch(() => undefined); });
    }
  }

  const service = {
    listWorkItems,
    /** Tasks distinguishes live planning from a persisted run interrupted by restart. */
    isPlanning: (taskId: string): boolean => planningTasks.has(taskId),
    /** Tasks blocks new main-checkout writers while an integration merge runs. */
    isProjectMerging: (projectPath: string): boolean => mergingProjects.has(projectPath),
    /** Tasks view exposes the persisted task limit; automatic dispatch reuses it. */
    getConcurrency: (taskId: string): number => getSchedulerState(taskId).maxConcurrency,

    /** Reads committed and pending changes from the item's own workspace. */
    async getChanges(workItemId: string) {
      const item = workItemsDb.getWorkItem(workItemId);
      if (!item) throw new AppError('Work item was not found.', { code: 'WORK_ITEM_NOT_FOUND', statusCode: 404 });
      const task = tasksDb.getTaskById(item.task_id);
      if (!task?.project_path || !item.worktree_path) return { files: [], diff: '' };
      return dependencies.readDiff(task.project_path, item.worktree_path, workspaceBase(item.task_id, workItemId));
    },

    getWorkItem(workItemId: string): WorkItemView {
      const item = workItemsDb.getWorkItem(workItemId);
      if (!item) {
        throw new AppError(`Work item "${workItemId}" was not found.`, {
          code: 'WORK_ITEM_NOT_FOUND',
          statusCode: 404,
        });
      }
      return toView(item, isRunning(workItemId));
    },

    listWorkItemRuns(workItemId: string): WorkItemRunView[] {
      return workItemsDb.listRuns(workItemId).map(toRunView);
    },

    /** Creates one work item after validating the task and its dependencies. */
    createWorkItem(
      taskId: string,
      input: {
        title: string;
        roleId?: string;
        goal?: string;
        acceptance?: string;
        scope?: string;
        dependencies?: string[];
        resultFormat?: string;
        discipline?: TaskDiscipline;
        canModifyRepo?: boolean;
        provider?: LLMProvider;
        model?: string;
        openCodeServerId?: string;
        credentialId?: string | null;
      },
    ): WorkItemView {
      const task = tasksDb.getTaskById(taskId);
      if (!task) {
        throw new AppError(`Task "${taskId}" was not found.`, {
          code: 'TASK_NOT_FOUND',
          statusCode: 404,
        });
      }
      if (task.status === 'archived') throw new AppError('任务已归档。', { code: 'TASK_ARCHIVED', statusCode: 409 });

      const dependencies = input.dependencies ?? [];
      if (readTaskRoleSnapshot(task.selected_roles).some((role) => role.kind === 'solo')) throw new AppError('单人角色任务不使用工作单。', { code: 'TASK_SOLO_MODE', statusCode: 409 });
      for (const dependencyId of dependencies) {
        const dependency = workItemsDb.getWorkItem(dependencyId);
        if (!dependency || dependency.task_id !== taskId) {
          throw new AppError(`Dependency "${dependencyId}" is not a work item of this task.`, {
            code: 'INVALID_WORK_ITEM_DEPENDENCY',
            statusCode: 400,
          });
        }
      }
      if (input.credentialId) { credentialProfilesService.get(task.user_id ?? 0, input.credentialId); input.provider = 'opencode'; }
      if (task.status === 'completed') tasksDb.setTaskStatus(taskId, 'active');

      const workItemId = randomUUID();
      workItemsDb.createWorkItem({
        workItemId,
        taskId,
        roleId: input.roleId ?? null,
        title: input.title,
        goal: input.goal ?? null,
        acceptance: input.acceptance ?? null,
        scope: input.scope ?? null,
        dependencies,
        resultFormat: input.resultFormat ?? null,
        discipline: input.discipline ?? null,
        canModifyRepo: input.canModifyRepo !== false,
        provider: input.provider ?? null,
        model: input.model ?? null,
      });
      recordEvent({
        taskId,
        workItemId,
        type: 'work_item_created',
        payload: { title: input.title, dependencies, discipline: input.discipline ?? null, openCodeServerId: input.openCodeServerId ?? null, ...(input.credentialId !== undefined ? { credentialId: input.credentialId } : {}) },
      });
      return this.getWorkItem(workItemId);
    },

    /** Edits a pending plan without changing past delivery or running attempts. */
    updateWorkItem(workItemId: string, input: { title?: string; goal?: string; acceptance?: string; scope?: string; dependencies?: string[]; resultFormat?: string; canModifyRepo?: boolean; provider?: LLMProvider; model?: string; openCodeServerId?: string; credentialId?: string | null }): WorkItemView {
      const item = workItemsDb.getWorkItem(workItemId);
      if (!item) throw new AppError('Work item was not found.', { code: 'WORK_ITEM_NOT_FOUND', statusCode: 404 });
      requireWritableTask(item.task_id);
      if (item.status !== 'pending' || item.run_attempts || starting.has(workItemId)) throw new AppError('只能编辑尚未执行的工作单。', { code: 'WORK_ITEM_NOT_EDITABLE', statusCode: 409 });
      const depends = input.dependencies ?? parseDependencies(item.dependencies);
      const reaches = (id: string, seen = new Set<string>()): boolean => {
        if (id === workItemId) return true;
        if (seen.has(id)) return false;
        seen.add(id);
        return parseDependencies(workItemsDb.getWorkItem(id)?.dependencies ?? '[]').some((next) => reaches(next, seen));
      };
      if (depends.some((id) => workItemsDb.getWorkItem(id)?.task_id !== item.task_id || reaches(id))) throw new AppError('工作单依赖无效或存在循环。', { code: 'INVALID_WORK_ITEM_DEPENDENCY', statusCode: 400 });
      if (input.credentialId) { credentialProfilesService.get(tasksDb.getTaskById(item.task_id)?.user_id ?? 0, input.credentialId); input.provider = 'opencode'; }
      workItemsDb.updateWorkItem(workItemId, { title: input.title ?? item.title ?? workItemId, goal: input.goal ?? item.goal, acceptance: input.acceptance ?? item.acceptance, scope: input.scope ?? item.scope, dependencies: depends, resultFormat: input.resultFormat ?? item.result_format, canModifyRepo: input.canModifyRepo ?? Boolean(item.can_modify_repo), provider: input.provider ?? item.provider, model: input.model ?? item.model });
      recordEvent({ taskId: item.task_id, workItemId, type: 'work_item_updated', payload: input });
      return this.getWorkItem(workItemId);
    },

    dispatchTask,

    /**
     * Asks the boss to break the task into work items.
     *
     * Detached by design: a boss turn can take a while, so the route returns as
     * soon as the plan turn is dispatched and the items appear when it settles.
     * The boss does not occupy a worker slot.
     */
    planTaskWorkItems(
      taskId: string,
      input: { goal?: string; userId?: number | null; automaticRoles?: TaskRoleTemplate[]; followup?: boolean; attachments?: ChatAttachmentDescriptor[] } = {},
    ): { started: boolean } {
      const task = tasksDb.getTaskById(taskId);
      if (!task) {
        throw new AppError(`Task "${taskId}" was not found.`, {
          code: 'TASK_NOT_FOUND',
          statusCode: 404,
        });
      }
      const bossSessionId = task.primary_session_id;
      const roles = readTaskRoleSnapshot(task.selected_roles);
      if (!input.followup && roles.some((role) => role.kind === 'solo')) throw new AppError('单人角色任务无需拆单。', { code: 'TASK_SOLO_MODE', statusCode: 409 });
      if (!input.followup && workItemsDb.listWorkItems(taskId).some((item) => item.role_id)) throw new AppError('角色工作单已创建，请直接编辑分工后派工。', { code: 'TASK_ROLE_ITEMS_EXIST', statusCode: 409 });
      if (!bossSessionId) {
        throw new AppError('这个任务还没有主 Agent，无法拆单。', {
          code: 'TASK_BOSS_MISSING',
          statusCode: 409,
        });
      }
      if (planningTasks.has(taskId) || dependencies.isSessionActive(bossSessionId) || dependencies.runtime.getPendingApprovalsForSession(bossSessionId).length) throw new AppError('Boss 正在执行。', { code: 'TASK_AGENT_BUSY', statusCode: 409 });

      if (task.status === 'archived') throw new AppError('任务已归档。', { code: 'TASK_ARCHIVED', statusCode: 409 });
      planningTasks.add(taskId);
      const cleanGoal = stripCollaborationPrefix(input.goal?.trim() || task.goal?.trim() || '');
      const autoEvent = [...tasksDb.listEvents(taskId)].reverse().find((event) => event.type === 'auto_task_created');
      const autoPayload = autoEvent?.payload ? (JSON.parse(autoEvent.payload) as { projectPaths?: string[]; workspaces?: { primaryPath?: string; collaborativePaths?: string[] } }) : undefined;
      const allProjectPaths = autoPayload?.projectPaths ?? (task.project_path ? [task.project_path] : []);
      const collabBlock = formatCollaborationSystemBlock(
        allProjectPaths.length > 1
          ? {
              primaryPath: autoPayload?.workspaces?.primaryPath ?? task.project_path ?? allProjectPaths[0],
              collaborativePaths: autoPayload?.workspaces?.collaborativePaths ?? allProjectPaths.filter((p) => p !== (task.project_path ?? allProjectPaths[0])),
              allPaths: allProjectPaths,
            }
          : null,
      );
      const prompt = [
        '===== 任务 =====',
        `任务：${task.title?.trim() || taskId}`,
        `任务目标：${cleanGoal || '（未记录）'}`,
        ...(collabBlock ? [collabBlock] : []),
        ...(roles.find((role) => role.kind === 'boss') ? [`主角色职责：${roles.find((role) => role.kind === 'boss')!.responsibility}`] : []),
        '',
        '===== 指令 =====',
        input.automaticRoles ? AUTOMATIC_PLAN_INSTRUCTION : PLAN_INSTRUCTION,
        ...(input.followup ? ['本轮只处理最新用户要求；已有交付和文件成果必须保留，不要重复原任务。可以继续使用已参与角色，只为新工作增加必要员工。', `已有工作单：${JSON.stringify(workItemsDb.listWorkItems(taskId).map((item) => ({ title: item.title, discipline: item.discipline, status: item.status, summary: item.delivery_summary })))}`] : []),
        ...(input.automaticRoles ? [`===== 角色目录 =====\n${JSON.stringify(input.automaticRoles.map((role) => ({ roleId: role.roleId, name: role.name, kind: role.kind, responsibility: role.responsibility, provider: role.provider, disciplines: role.disciplines ?? [] })))}`] : []),
      ].join('\n');

      const startEventId = recordEvent({ taskId, executionId: bossSessionId, type: input.automaticRoles ? 'auto_configuration_started' : 'work_planning_started', payload: {} });
      const bossRole = [...roles].reverse().find((role) => role.kind === 'boss' || role.kind === 'solo');
      const currentExecution = sessionsDb.getSessionById(bossSessionId);
      const effort = currentExecution?.effort ?? bossRole?.effort;
      const latestAutomaticRequest = [...tasksDb.listEvents(taskId)].reverse().find((event) => event.type === 'auto_task_created');
      const waiting = input.automaticRoles ? [...tasksDb.listEvents(taskId)].reverse().find((event) => event.type === 'auto_configuration_waiting' && event.event_id > (latestAutomaticRequest?.event_id ?? 0)) : null;
      const preservedPlan = waiting ? (JSON.parse(waiting.payload) as { planText?: string }).planText : undefined;
      if (preservedPlan) {
        void finalizePlan(taskId, bossSessionId, { started: true, error: null }, { roles: input.automaticRoles!, startEventId, planText: preservedPlan, followup: input.followup, goal: input.goal, attachments: input.attachments }).catch((error: unknown) => recordEvent({ taskId, executionId: bossSessionId, type: 'auto_configuration_failed', payload: { error: error instanceof Error ? error.message : String(error) } })).finally(() => planningTasks.delete(taskId));
        return { started: true };
      }
      void (async () =>
        dependencies.dispatchTurn(
          // Planning follows the task's permission mode too; the prompt still asks
          // for a JSON plan, but the mode no longer forces a plan-turn approval stop.
          { sessionId: bossSessionId, userId: input.userId ?? null, content: prompt, options: { attachments: input.attachments ?? readTaskAttachments(taskId), permissionMode: readTaskPermissionMode(task.permission_mode) ?? DEFAULT_TASK_PERMISSION_MODE, ...(effort ? { effort } : {}), ...(currentExecution?.model ? { model: currentExecution.model } : {}), ...(bossRole?.fastMode ? { fastMode: true } : {}) }, resumable: false },
          { runtime: dependencies.runtime },
        )
      )()
        .then((result) => finalizePlan(taskId, bossSessionId, result, input.automaticRoles ? { roles: input.automaticRoles, startEventId, followup: input.followup, goal: input.goal, attachments: input.attachments } : undefined))
        .catch((error: unknown) => {
          recordEvent({
            taskId,
            executionId: bossSessionId,
            type: input.automaticRoles ? 'auto_configuration_failed' : 'work_plan_failed',
            payload: { error: error instanceof Error ? error.message : String(error) },
          });
        }).finally(() => planningTasks.delete(taskId));
      // The turn finalizer owns release; duplicate planning requests cannot
      // produce duplicate work-item sets while the first plan is in flight.

      return { started: true };
    },

    /** Stops one worker without touching the others. */
    async stopWorkItem(workItemId: string, options: { preserveQueue?: boolean } = {}): Promise<WorkItemView> {
      const pendingStop = stoppingWorkItems.get(workItemId);
      if (pendingStop) { await pendingStop; return this.getWorkItem(workItemId); }
      const item = workItemsDb.getWorkItem(workItemId);
      if (!item) {
        throw new AppError(`Work item "${workItemId}" was not found.`, {
          code: 'WORK_ITEM_NOT_FOUND',
          statusCode: 404,
        });
      }
      if (!options.preserveQueue) {
        const events = tasksDb.listEvents(item.task_id);
        for (const event of events.filter((entry) => entry.type === 'message_queued' && entry.work_item_id === workItemId)) {
          if (!events.some((entry) => ['message_dequeued', 'message_queue_cancelled', 'message_queue_failed', 'user_message', 'work_item_retried'].includes(entry.type) && (JSON.parse(entry.payload) as { queuedEventId?: number }).queuedEventId === event.event_id)) recordEvent({ taskId: item.task_id, workItemId, type: 'message_queue_cancelled', payload: { queuedEventId: event.event_id } });
        }
      }
      if (starting.has(workItemId) && item.status === 'pending') {
        workItemsDb.updateWorkItemStatus(workItemId, 'cancelled');
        recordEvent({ taskId: item.task_id, workItemId, type: 'work_item_cancelled', payload: { phase: 'preparing' } });
        return this.getWorkItem(workItemId);
      }
      if (item.status !== 'running') {
        return this.getWorkItem(workItemId);
      }

      const stop = (async () => {
        if (item.assignee_session_id && item.provider) {
          const aborted = await dependencies.abortSession(item.provider as LLMProvider, item.assignee_session_id).catch(() => false);
          if (!aborted) throw new AppError('员工停止未确认，仍保持原执行。', { code: 'WORK_ITEM_STOP_FAILED', statusCode: 409 });
          dependencies.completeSessionRun(item.assignee_session_id);
        }
        const run = workItemsDb.getLatestRun(workItemId);
        if (run && run.status === 'running') {
          workItemsDb.finishRun({ runId: run.run_id, status: 'aborted' });
        }
        workItemsDb.updateWorkItemStatus(workItemId, 'cancelled');
        recordEvent({
          taskId: item.task_id,
          executionId: item.assignee_session_id,
          workItemId,
          type: 'work_item_cancelled',
          payload: {},
        });
      })();
      stoppingWorkItems.set(workItemId, stop);
      try { await stop; } finally { if (stoppingWorkItems.get(workItemId) === stop) stoppingWorkItems.delete(workItemId); }
      return this.getWorkItem(workItemId);
    },

    /**
     * Retries an item, optionally on a different provider.
     *
     * Reassigning the provider is how a work item whose agent ran out of quota
     * is moved to another agent without losing the work item.
     */
    async retryWorkItem(
      workItemId: string,
      options: { provider?: LLMProvider; model?: string; openCodeServerId?: string; credentialId?: string | null; feedback?: string; attachments?: ChatAttachmentDescriptor[]; queuedEventId?: number } = {},
    ): Promise<WorkItemView> {
      const attachments = validateTaskAttachments(options.attachments);
      const item = workItemsDb.getWorkItem(workItemId);
      if (!item) {
        throw new AppError(`Work item "${workItemId}" was not found.`, {
          code: 'WORK_ITEM_NOT_FOUND',
          statusCode: 404,
        });
      }
      if (starting.has(workItemId)) throw new AppError('旧工作区仍在准备，请稍后再重试。', { code: 'WORK_ITEM_STARTING', statusCode: 409 });
      if (!RETRYABLE_STATUSES.has(item.status) && !(item.status === 'accepted' && options.feedback?.trim())) {
        throw new AppError('这个工作单当前不能重试。', {
          code: 'WORK_ITEM_NOT_RETRYABLE',
          statusCode: 409,
        });
      }
      if (item.assignee_session_id && dependencies.isSessionActive(item.assignee_session_id)) {
        throw new AppError('这个工作单仍在运行，请先停止再重试。', {
          code: 'WORK_ITEM_STILL_RUNNING',
          statusCode: 409,
        });
      }
      const task = tasksDb.getTaskById(item.task_id);
      if (task?.status === 'archived') throw new AppError('任务已归档。', { code: 'TASK_ARCHIVED', statusCode: 409 });
      let currentRole: TaskRoleTemplate | undefined;
      if (!options.provider && item.role_id && task?.user_id != null) {
        const role = await dependencies.getCurrentRole(task.user_id, item.role_id);
        if (role && !role.provider) throw new AppError('请先为角色选择 Agent。', { code: 'TASK_ROLE_AGENT_REQUIRED', statusCode: 409 });
        const events = tasksDb.listEvents(item.task_id).map((event) => ({ ...event, data: readObjectRecord(JSON.parse(event.payload)) ?? {} })).reverse();
        const baseline = events.flatMap((event) => [...readTaskRoleSnapshot(JSON.stringify(event.data.roleConfigurations ?? event.data.roles ?? [])), ...(readObjectRecord(event.data.roleConfiguration) ? [event.data.roleConfiguration as TaskRoleTemplate] : [])]).find((entry) => entry.roleId === item.role_id)
          ?? readTaskRoleSnapshot(task.selected_roles).find((entry) => entry.roleId === item.role_id);
        if (role && baseline && roleAgentConfiguration(role) !== roleAgentConfiguration(baseline)) {
          if (item.assignee_session_id && dependencies.runtime.getPendingApprovalsForSession(item.assignee_session_id).length) throw new AppError('请先处理员工审批。', { code: 'WORK_ITEM_STILL_RUNNING', statusCode: 409 });
          currentRole = role;
          options = { ...options, provider: role.provider!, model: role.model ?? role.effectiveModel ?? undefined, credentialId: role.credentialId, openCodeServerId: role.openCodeServerId ?? undefined };
        }
      }
      if (!dependencies.runtime.hasRuntime(options.provider ?? (item.provider as LLMProvider) ?? (task?.provider as LLMProvider))) throw new AppError('目标 Agent 不可用。', { code: 'TASK_PROVIDER_UNAVAILABLE', statusCode: 409 });

      const snapshotRole = readTaskRoleSnapshot(task?.selected_roles ?? '[]').find((role) => role.roleId === item.role_id);
      const retryProvider = options.provider ?? item.provider as LLMProvider ?? task?.provider as LLMProvider;
      const previousCredential = readWorkItemCredential(item.task_id, workItemId, snapshotRole?.provider === item.provider ? snapshotRole.credentialId : null);
      const sameProvider = retryProvider === (item.provider ?? task?.provider);
      const credentialId = options.credentialId === undefined ? sameProvider ? previousCredential : null : options.credentialId;
      const previousServer = readWorkItemServer(item.task_id, workItemId);
      const sameTarget = sameProvider && credentialId === previousCredential && (options.openCodeServerId === undefined || options.openCodeServerId === previousServer);
      // A model and API key belong to their provider/account, not to the work
      // item. Carry them only when retrying the same execution target.
      const target = await dependencies.prepareTarget({ provider: retryProvider, model: currentRole ? options.model : options.model ?? (sameTarget ? item.model ?? undefined : undefined), openCodeServerId: currentRole ? options.openCodeServerId : options.openCodeServerId ?? (sameTarget ? previousServer : undefined), credentialId, userId: task?.user_id ?? undefined, projectPath: item.worktree_path ?? task?.project_path ?? undefined });
      options = { ...options, credentialId, ...target };
      if (item.status === 'accepted' && item.worktree_path && task?.project_path) await dependencies.refreshWorkspace(task.project_path, item.worktree_path);
      if (task?.status === 'completed') tasksDb.setTaskStatus(item.task_id, 'active');
      workItemsDb.setWorkItemProvider(workItemId, retryProvider, options.model ?? (sameTarget && !currentRole ? item.model : null));
      workItemsDb.clearWorkItemDelivery(workItemId);
      workItemsDb.updateWorkItemStatus(workItemId, 'pending');
      recordEvent({
        taskId: item.task_id,
        workItemId,
        type: 'work_item_retried',
        payload: { provider: options.provider ?? item.provider, credentialId: options.credentialId ?? null, openCodeServerId: options.openCodeServerId ?? null, feedback: options.feedback ?? null, attachments, previousDelivery: item.delivery_summary, queuedEventId: options.queuedEventId ?? null, ...(currentRole ? { role: { ...currentRole, model: target.model ?? null, openCodeServerId: target.openCodeServerId ?? null }, roleConfiguration: currentRole } : {}) },
      });

      await dispatchTask(item.task_id, { maxConcurrency: getSchedulerState(item.task_id).maxConcurrency });
      return this.getWorkItem(workItemId);
    },

    /**
     * Asks the task owner (Boss) to coordinate a work item whose automatic
     * retries are exhausted.
     *
     * The owner inspects the failed item's isolated workspace and its delivered
     * dependencies, resolves blockers such as a merge conflict, and then the
     * scheduler retries the same item. A reply beginning with BLOCKED means a
     * human decision or extra permission is genuinely required, so nothing is
     * retried. The turn is detached so maintenance keeps recovering other tasks
     * while the owner works.
     */
    async coordinateFailedWorkItem(
      workItemId: string,
      input: { userId?: number | null } = {},
    ): Promise<{ started: boolean; error: string | null }> {
      const item = workItemsDb.getWorkItem(workItemId);
      if (!item) throw new AppError(`Work item "${workItemId}" was not found.`, { code: 'WORK_ITEM_NOT_FOUND', statusCode: 404 });
      if (item.status !== 'failed') return { started: false, error: null };
      const task = tasksDb.getTaskById(item.task_id);
      if (!task) throw new AppError(`Task "${item.task_id}" was not found.`, { code: 'TASK_NOT_FOUND', statusCode: 404 });
      const bossSessionId = task.primary_session_id;
      if (!bossSessionId) return { started: false, error: '这个任务还没有主 Agent，无法协调。' };
      if (coordinatingWorkItems.has(workItemId)) return { started: false, error: null };
      if (dependencies.isSessionActive(bossSessionId)) throw new AppError('负责人正在执行，稍后自动协调。', { code: 'TASK_AGENT_BUSY', statusCode: 409 });

      const events = tasksDb.listEvents(item.task_id);
      const attempts = events.filter((event) => event.work_item_id === workItemId && event.type === 'work_item_coordination_started').length;
      const latestOutcome = [...events].reverse().find((event) => event.work_item_id === workItemId && ['work_item_coordination_blocked', 'work_item_coordination_completed', 'work_item_coordination_failed'].includes(event.type));
      const latestRetry = [...events].reverse().find((event) => event.work_item_id === workItemId && event.type === 'work_item_retried');
      if (latestOutcome?.type === 'work_item_coordination_blocked' && latestOutcome.event_id > (latestRetry?.event_id ?? 0)) return { started: false, error: null };

      const failureEvent = [...events].reverse().find((event) => event.work_item_id === workItemId && ['work_item_failed', 'work_item_recovery_failed'].includes(event.type));
      const failure = failureEvent ? readObjectRecord(JSON.parse(failureEvent.payload)) : null;
      const failureMessage = String(failure?.message ?? failure?.error ?? item.delivery_blockers ?? '未知错误');
      if (attempts >= COORDINATION_MAX_ATTEMPTS) {
        recordDecision({ taskId: item.task_id, executionId: bossSessionId, workItemId, reason: `负责人已尝试协调 ${attempts} 次，仍未解除阻塞：${failureMessage}`, impact: '这张工作单及依赖它的后续工作已暂停自动重试，已有成果保留。', suggestedActions: ['请说明本次阻塞应如何处理，按我的决定继续这张工作单。', '暂缓这张工作单，保留已有成果，等待我处理。'], failureEventId: failureEvent?.event_id, code: 'COORDINATION_EXHAUSTED' });
        return { started: false, error: '负责人协调次数已达上限，等待用户决策。' };
      }
      const dependencyLines = parseDependencies(item.dependencies)
        .map((dependencyId) => workItemsDb.getWorkItem(dependencyId))
        .filter((dependency): dependency is WorkItemRow => Boolean(dependency))
        .map((dependency) => `- ${dependency.title?.trim() || dependency.work_item_id}（${dependency.status}）工作区：${dependency.worktree_path ?? '无'}；分支：${dependency.branch ?? '无'}`);

      const content = [
        '===== 负责人协调 =====',
        `任务：${task.title?.trim() || task.task_id}`,
        `任务目标：${task.goal ?? '未记录'}`,
        `失败工作单：${item.title?.trim() || item.work_item_id}（${item.work_item_id}）`,
        `失败原因：${failureMessage}`,
        `工作单工作区：${item.worktree_path ?? '无'}；分支：${item.branch ?? '无'}`,
        ...(dependencyLines.length ? ['依赖交付：', ...dependencyLines] : []),
        '你是本任务的负责人。现在不是验收，而是协调处理失败工单：',
        '1. 先检查失败工作单工作区与依赖交付的实际状态，直接在该工作单的隔离工作区解除阻塞。典型做法是在该工作区执行 git merge <依赖分支>，解决冲突（优先采用依赖交付中的最新实现，同时保留本工作区中依赖未包含的必要改动）并提交；禁止修改主工作区。',
        '2. 不要重新规划整个任务，也不要创建新工作单。',
        '3. 处理完成后只回复一行：DONE: <处理摘要>。',
        '4. 如果必须由用户做决策或授予额外权限，不要改动任何文件，只回复：BLOCKED: {"reason":"具体原因及需要决定的问题","impact":"影响范围","suggestedActions":["建议用户选择的处理方式","另一种可行方式"]}。',
      ].join('\n');

      coordinatingWorkItems.add(workItemId);
      const startedEventId = recordEvent({ taskId: item.task_id, executionId: bossSessionId, workItemId, type: 'work_item_coordination_started', payload: { message: failureMessage, runAttempts: item.run_attempts, worktreePath: item.worktree_path, branch: item.branch } });
      const previousHistory = await dependencies.fetchHistory(bossSessionId, { limit: null }).catch(() => null);
      const stillOwned = () => coordinationOwned(item.task_id, bossSessionId, startedEventId);
      if (!stillOwned()) { coordinatingWorkItems.delete(workItemId); return { started: false, error: null }; }
      void dependencies.dispatchTurn(
        {
          sessionId: bossSessionId,
          userId: input.userId ?? task.user_id ?? null,
          content,
          options: { permissionMode: readTaskPermissionMode(task.permission_mode) ?? DEFAULT_TASK_PERMISSION_MODE },
          resumable: false,
        },
        { runtime: dependencies.runtime },
      ).then(async (result) => {
        if (!stillOwned()) return;
        if (result.error || !result.started) throw new Error(result.error ?? '负责人协调未启动');
        const history = await dependencies.fetchHistory(bossSessionId, { limit: null });
        if (!stillOwned()) return;
        if (!previousHistory || assistantReplySignature(history.messages) === assistantReplySignature(previousHistory.messages)) throw new Error('没有收到本次负责人协调的新回复，保留阻塞等待确认。');
        const text = (lastAssistantText(history.messages) ?? '').trim();
        if (!/^DONE\s*[:：]/i.test(text)) {
          recordDecision({ taskId: item.task_id, executionId: bossSessionId, workItemId, ...coordinationDecision(text, '这张工作单及依赖它的后续工作等待你的决定，已有成果保留。', ['请根据我的决定继续处理这张工作单。', '暂缓这张工作单，保留已有成果，等待我处理。']), failureEventId: failureEvent?.event_id });
          return;
        }
        recordEvent({ taskId: item.task_id, executionId: bossSessionId, workItemId, type: 'work_item_coordination_completed', payload: { summary: text } });
        if (workItemsDb.getWorkItem(workItemId)?.status !== 'failed') return;
        await this.retryWorkItem(workItemId, { feedback: '负责人已协调处理失败原因，请先检查工作区中负责人留下的修复，再继续完成本工作单。' });
      }).catch((error: unknown) => {
        if (!stillOwned()) return;
        const message = error instanceof Error ? error.message : String(error);
        recordEvent({ taskId: item.task_id, executionId: bossSessionId, workItemId, type: 'work_item_coordination_failed', payload: { error: message } });
        recordDecision({ taskId: item.task_id, executionId: bossSessionId, workItemId, reason: `负责人协调未能解除阻塞：${message}`, impact: '这张工作单及后续依赖等待处理，已有成果保留。', suggestedActions: ['请根据我的决定继续处理这张工作单。', '暂缓处理，保留已有成果。'], failureEventId: failureEvent?.event_id });
      }).finally(() => coordinatingWorkItems.delete(workItemId));
      return { started: true, error: null };
    },

    /**
     * Adopts a provider turn that finished successfully after its run had
     * already been reported as failed (a transient stream reset can do this).
     * The workspace usually contains the completed work, so retrying from
     * scratch would waste it and could re-apply edits. Returns true when the
     * item was published as delivered instead.
     */
    async adoptLateSuccess(workItemId: string): Promise<boolean> {
      const item = workItemsDb.getWorkItem(workItemId);
      if (!item || item.status !== 'failed' || !item.assignee_session_id) return false;
      if (dependencies.isSessionActive(item.assignee_session_id)) return false;
      const run = workItemsDb.getLatestRun(workItemId);
      if (!run || !['failed', 'aborted', 'interrupted'].includes(run.status)) return false;
      const startedAfter = Date.parse(run.started_at.endsWith('Z') ? run.started_at : `${run.started_at.replace(' ', 'T')}Z`);
      const successful = await dependencies.hasSuccessfulTurn(item.assignee_session_id, startedAfter).catch(() => false);
      if (!successful) return false;
      const history = await dependencies.fetchHistory(item.assignee_session_id, { limit: null }).catch(() => null);
      const summary = history ? lastAssistantText(history.messages) : null;
      if (!summary?.trim()) return false;
      // History and usage reads await provider I/O; a stop or retry may have won.
      const current = workItemsDb.getWorkItem(workItemId);
      if (!current || current.status !== 'failed' || current.assignee_session_id !== item.assignee_session_id || workItemsDb.getLatestRun(workItemId)?.run_id !== run.run_id) return false;

      let files: string | null = null;
      let commit: string | null = null;
      if (current.worktree_path) {
        files = await dependencies.readChangedFiles(current.worktree_path).catch(() => null);
        if (current.can_modify_repo) {
          try {
            commit = await dependencies.checkpointWorkspace(current.worktree_path, current.title ?? workItemId);
            const changes = await dependencies.readDiff(tasksDb.getTaskById(current.task_id)?.project_path ?? '', current.worktree_path, workspaceBase(current.task_id, workItemId));
            files = changes.files.map((file) => `${file.status} ${file.path}`).join('\n');
          } catch {
            return false;
          }
        }
      }
      let tokensUsed = 0;
      let usageUnknown = false;
      try {
        const usage = await dependencies.getSessionTokenUsage(item.assignee_session_id);
        tokensUsed = usage.used;
        usageUnknown = Boolean(usage.unsupported);
      } catch {
        usageUnknown = true;
      }
      if (workItemsDb.getWorkItem(workItemId)?.status !== 'failed' || workItemsDb.getLatestRun(workItemId)?.run_id !== run.run_id) return false;

      workItemsDb.finishRun({ runId: run.run_id, status: 'completed', tokensUsed, usageUnknown, error: null });
      workItemsDb.updateWorkItemDelivery({
        workItemId,
        status: 'delivered',
        summary,
        files,
        tests: extractDeliverySection(summary, ['验证结果', '测试结果', 'Tests', 'Verification']),
        risks: extractDeliverySection(summary, ['风险与阻塞', '风险', 'Risks', 'Blockers']),
        blockers: null,
      });
      recordEvent({ taskId: current.task_id, executionId: item.assignee_session_id, workItemId, type: 'work_item_delivered', payload: { error: null, tokensUsed, usageUnknown, commit, lateSuccess: true } });
      void publishWorkRecord(current, { summary, files, commit, tokensUsed, sessionId: item.assignee_session_id });
      if (!getSchedulerState(current.task_id).paused) void dispatchTask(current.task_id, { automatic: true }).catch(() => undefined);
      return true;
    },

    /** Switches an employee without ever allowing the old and new writer to overlap. */
    async switchWorkItem(workItemId: string, options: { provider: LLMProvider; model?: string; openCodeServerId?: string; credentialId?: string | null; requestId?: string }): Promise<WorkItemView> {
      const initial = this.getWorkItem(workItemId);
      if (starting.has(workItemId)) throw new AppError('旧工作区仍在准备，请稍后再分配。', { code: 'WORK_ITEM_STARTING', statusCode: 409 });
      if (options.requestId) {
        const previous = tasksDb.listEvents(initial.taskId).find((event) => event.work_item_id === workItemId && event.type === 'worker_switch_completed' && (JSON.parse(event.payload) as { requestId?: string }).requestId === options.requestId);
        if (previous) return this.getWorkItem(workItemId);
      }
      if (switchingWorkItems.has(workItemId)) throw new AppError('员工正在交接，请稍候。', { code: 'WORK_ITEM_SWITCH_IN_PROGRESS', statusCode: 409 });
      switchingWorkItems.add(workItemId);
      try {
      if (!dependencies.runtime.hasRuntime(options.provider)) throw new AppError('目标 Agent 不可用。', { code: 'TASK_PROVIDER_UNAVAILABLE', statusCode: 409 });
      const task = tasksDb.getTaskById(initial.taskId);
      options = { ...options, ...await dependencies.prepareTarget({ ...options, userId: task?.user_id ?? undefined, projectPath: initial.worktreePath ?? task?.project_path ?? undefined }) };
      const item = this.getWorkItem(workItemId);
      requireWritableTask(item.taskId);
      if (item.status === 'running') await this.stopWorkItem(workItemId);
      if (item.status === 'pending') {
        workItemsDb.setWorkItemProvider(workItemId, options.provider, options.model ?? null);
        recordEvent({ taskId: item.taskId, workItemId, type: 'worker_switch', payload: options });
        recordEvent({ taskId: item.taskId, workItemId, type: 'worker_switch_completed', payload: { requestId: options.requestId ?? null } });
        return this.getWorkItem(workItemId);
      }
      const result = await this.retryWorkItem(workItemId, options);
      recordEvent({ taskId: item.taskId, workItemId, type: 'worker_switch_completed', payload: { requestId: options.requestId ?? null } });
      return result;
      } finally { switchingWorkItems.delete(workItemId); }
    },

    /** Boss acceptance of a delivered item. */
    acceptWorkItem(workItemId: string): WorkItemView {
      const item = workItemsDb.getWorkItem(workItemId);
      if (!item) {
        throw new AppError(`Work item "${workItemId}" was not found.`, {
          code: 'WORK_ITEM_NOT_FOUND',
          statusCode: 404,
        });
      }
      requireWritableTask(item.task_id);
      if (item.status !== 'delivered') {
        if (item.status === 'accepted') return this.getWorkItem(workItemId);
        throw new AppError('只有已交付的工作单可以被验收。', {
          code: 'WORK_ITEM_NOT_DELIVERABLE',
          statusCode: 409,
        });
      }
      workItemsDb.updateWorkItemStatus(workItemId, 'accepted');
      recordEvent({ taskId: item.task_id, workItemId, type: 'work_item_accepted', payload: {} });
      void dispatchTask(item.task_id, { automatic: true }).catch(() => undefined);
      return this.getWorkItem(workItemId);
    },

    /** Removes an item and its runs, force-removing its isolated worktree. */
    async deleteWorkItem(workItemId: string): Promise<void> {
      const item = workItemsDb.getWorkItem(workItemId);
      if (!item) {
        return;
      }
      requireWritableTask(item.task_id);
      if (item.status === 'running' || starting.has(workItemId)) throw new AppError('请先停止员工。', { code: 'WORK_ITEM_STILL_RUNNING', statusCode: 409 });
      if (workItemsDb.listWorkItems(item.task_id).some((other) => parseDependencies(other.dependencies).includes(workItemId))) throw new AppError('其他工作单依赖此项，请先调整依赖。', { code: 'WORK_ITEM_HAS_DEPENDENTS', statusCode: 409 });
      const task = tasksDb.getTaskById(item.task_id);
      if (item.worktree_path && task?.project_path) {
        // Keep committed results and branches for recovery; dirty workspaces
        // cause removal to fail rather than discard uncommitted user work.
        await dependencies.worktrees.remove({ projectPath: task.project_path, worktreePath: item.worktree_path, force: false, deleteBranch: false });
      }
      workItemsDb.deleteWorkItem(workItemId);
    },

    /** Merges one worker's worktree into the main checkout for boss integration. */
    async mergeWorkItem(workItemId: string): Promise<MergeWorktreeResult> {
      const item = workItemsDb.getWorkItem(workItemId);
      if (!item) {
        throw new AppError(`Work item "${workItemId}" was not found.`, {
          code: 'WORK_ITEM_NOT_FOUND',
          statusCode: 404,
        });
      }
      if (item.status !== 'accepted') throw new AppError('请先验收交付后整合。', { code: 'WORK_ITEM_NOT_ACCEPTED', statusCode: 409 });
      const task = tasksDb.getTaskById(item.task_id);
      requireWritableTask(item.task_id);
      if (!task?.project_path || !item.worktree_path) {
        throw new AppError('这个工作单没有可合并的隔离工作区。', {
          code: 'WORK_ITEM_NO_WORKTREE',
          statusCode: 409,
        });
      }
      if (mergingProjects.has(task.project_path)) throw new AppError('项目正在整合另一份交付，请稍候。', { code: 'PROJECT_MERGE_BUSY', statusCode: 409 });
      const integration = readIntegrationWorkspace(item.task_id);
      const targetPath = integration?.worktreePath ?? task.project_path;
      const mergingMain = targetPath === task.project_path;
      // The task's own Boss just finished reviewing and is excluded: the review
      // prompt forbids modifying the main workspace, and its turn may still be
      // finalizing when the merge starts. Other non-worker sessions still block.
      // An isolated integration checkout belongs only to this task, so a user
      // session in main can keep working without blocking it.
      if (mergingMain && dependencies.isProjectActive(task.project_path, task.primary_session_id ?? undefined)) throw new AppError('项目主工作区仍有 Agent 执行，请等待完成。', { code: 'PROJECT_AGENT_BUSY', statusCode: 409 });
      const previouslyMerged = tasksDb.listEvents(item.task_id).find((event) => event.type === 'work_item_merged' && event.work_item_id === workItemId && (JSON.parse(event.payload) as { attempt?: number }).attempt === item.run_attempts);
      if (previouslyMerged) return JSON.parse(previouslyMerged.payload).result as MergeWorktreeResult;
      mergingProjects.add(task.project_path);

      try {
        await dependencies.checkpointWorkspace(item.worktree_path, item.title ?? workItemId);
        const result = await dependencies.worktrees.merge({
          projectPath: task.project_path,
          targetWorktreePath: targetPath,
          worktreePath: item.worktree_path,
          // Regular merges preserve dependency ancestry so delivered branches
          // that were merged into a dependent worktree are not applied twice.
          squash: false,
          message: `work item: ${item.title?.trim() || item.work_item_id}`,
        });
        recordEvent({ taskId: item.task_id, workItemId, type: 'work_item_merged', payload: { attempt: item.run_attempts, result, target: mergingMain ? 'main' : 'integration', integrationBranch: integration?.branch ?? null } });
        return result;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        recordEvent({
          taskId: item.task_id,
          workItemId,
          type: 'work_item_merge_conflict',
          payload: { message },
        });
        throw new AppError(`合并失败：${message}`, {
          code: 'WORK_ITEM_MERGE_FAILED',
          statusCode: 409,
          details: error instanceof AppError ? error.details : null,
        });
      } finally {
        mergingProjects.delete(task.project_path);
      }
    },

    /** Maintenance can publish a historical dirty-workspace blocker even when execution is explicitly paused. */
    reportIntegrationDecision(taskId: string): void {
      const task = tasksDb.getTaskById(taskId);
      if (!task || task.status === 'archived' || task.status === 'completed') return;
      const events = tasksDb.listEvents(taskId);
      const failure = [...events].reverse().find((event) => event.type === 'integration_failed');
      if (!failure || (failure.execution_id !== null && failure.execution_id !== task.primary_session_id) || events.some((event) => event.event_id > failure.event_id && (['work_plan_created', 'integration_reviewing', 'integration_completed', 'integration_coordination_completed', 'agent_switch'].includes(event.type) || (event.type === 'execution_started' && event.execution_id === task.primary_session_id)))) return;
      const payload = readObjectRecord(JSON.parse(failure.payload));
      const message = String(payload?.error ?? '');
      const previousStage = [...events].reverse().find((event) => event.event_id < failure.event_id && ['integration_reviewing', 'integration_merging', 'integration_verifying'].includes(event.type));
      const phase = String(payload?.phase ?? (previousStage?.type === 'integration_verifying' ? 'validation' : previousStage?.type === 'integration_merging' ? 'merge' : 'review'));
      if (isIntegrationTransportFailure(message) || phase === 'validation') {
        const outcome = [...events].reverse().find((event) => event.type.startsWith('integration_coordination_'));
        if (outcome?.type === 'integration_coordination_blocked') {
          const blocked = readObjectRecord(JSON.parse(outcome.payload));
          if (blocked?.code === 'WORKTREE_TARGET_DIRTY' && !isDirtyIntegrationFailure(message, String(payload?.code ?? ''))) reportValidationFailure(taskId, task.primary_session_id, failure.event_id, message, phase);
        }
        return;
      }
      // Isolated integrations never touch main before promotion, so user
      // changes there are irrelevant for merge/validation failures.
      if (readIntegrationWorkspace(taskId) && phase !== 'promote') return;
      if (!isDirtyIntegrationFailure(message, String(payload?.code ?? ''))) return;
      if (task.primary_session_id && dependencies.isSessionActive(task.primary_session_id)) return;
      const outcome = [...events].reverse().find((event) => event.type.startsWith('integration_coordination_'));
      if (outcome?.type === 'integration_coordination_blocked' && (readObjectRecord(JSON.parse(outcome.payload)))?.requiresDecision === true) return;
      recordDecision({ taskId, executionId: task.primary_session_id, reason: `主工作区有未提交的改动，无法安全合入已验收的交付。原始错误：${message}`, impact: '开发成果已保留，最终整合暂停；系统不会提交、暂存或覆盖这些已有改动。', suggestedActions: ['我会先处理主工作区的未提交改动，处理后再继续整合。', '先说明主工作区现有改动与本次交付的关系，等我确认处理方式。', '暂缓整合，保留所有已验收成果，等待我处理。'], failureEventId: failure.event_id, code: 'WORKTREE_TARGET_DIRTY', phase, originalError: message });
    },

    /** Task views mark superseded decision cards without rewriting their audit events. */
    getPendingDecisionIds(taskId: string): Set<number> {
      const task = tasksDb.getTaskById(taskId);
      if (!task || ['archived', 'completed'].includes(task.status)) return new Set();
      const events = tasksDb.listEvents(taskId);
      const activeItems = new Set(currentPlanItems(taskId).map((item) => item.work_item_id));
      const answeredDecisionIds = new Set(
        events
          .filter((event) => ['message_queued', 'user_message'].includes(event.type))
          .map((event) => {
            try {
              const payload = readObjectRecord(JSON.parse(event.payload));
              return Number(payload?.decisionEventId);
            } catch {
              return NaN;
            }
          })
          .filter((id) => Number.isSafeInteger(id) && id > 0)
      );
      return new Set(
        events
          .filter((event) => ['integration_coordination_blocked', 'work_item_coordination_blocked'].includes(event.type) &&
            (!event.work_item_id || activeItems.has(event.work_item_id)) &&
            !answeredDecisionIds.has(event.event_id) &&
            !decisionSuperseded(event, events, task.primary_session_id)
          )
          .map((event) => event.event_id)
      );
    },

    /** Tasks validates a user's reply against a still-pending decision on this task. */
    getPendingDecision(taskId: string, eventId: number) {
      return pendingDecision(taskId, eventId);
    },

    /** Tasks routes explicit decision replies to the owner without re-planning the team. */
    async resolveDecision(taskId: string, input: { decisionEventId: number; userId: number; content: string; options?: Record<string, unknown> }): Promise<{ started: boolean; error: string | null }> {
      const task = requireWritableTask(taskId);
      const request = pendingDecision(taskId, input.decisionEventId);
      const bossSessionId = task.primary_session_id;
      if (!bossSessionId) throw new AppError('这个任务还没有负责人。', { code: 'TASK_BOSS_MISSING', statusCode: 409 });
      if (dependencies.isSessionActive(bossSessionId) || integratingTasks.has(taskId) || coordinatingIntegrations.has(taskId) || (request.workItemId && coordinatingWorkItems.has(request.workItemId))) throw new AppError('负责人正在执行，请稍后回复决定。', { code: 'TASK_AGENT_BUSY', statusCode: 409 });
      const eventPrefix = request.workItemId ? 'work_item' : 'integration';
      const lock = request.workItemId ? coordinatingWorkItems : coordinatingIntegrations;
      const lockId = request.workItemId ?? taskId;
      const feedback = (text: string, code?: string) => recordDecision({ taskId, executionId: bossSessionId, workItemId: request.workItemId, ...coordinationDecision(text, String(request.payload.impact ?? '相关工作等待你的决定，已有成果保留。'), Array.isArray(request.payload.suggestedActions) ? request.payload.suggestedActions.filter((action): action is string => typeof action === 'string') : ['请说明下一步处理方式。', '暂缓处理，保留已有成果。']), ...(code ? { code } : {}) });
      const content = [
        '===== 用户回复待决策问题 =====',
        `原问题：${String(request.payload.reason ?? '负责人请求用户决定')}`,
        `影响：${String(request.payload.impact ?? '相关工作等待处理')}`,
        ...(request.workItemId ? [`工作单：${request.workItemId}`] : ['阶段：最终整合']),
        `用户的决定：${input.content}`,
        '按用户本次明确决定处理这个问题，不要重新分工、重新规划或重复已完成的工作。用户仅咨询、要求暂缓或尚未授权的操作，不能视为允许继续。禁止未经明确授权提交、暂存、重置或覆盖用户已有改动。',
        '只有实际解除阻塞且可以继续时，回复 DONE: <具体处理及检查结果>；否则回复 BLOCKED: {"reason":"剩余问题或暂缓原因","impact":"影响","suggestedActions":["可供用户选择的下一步"]}。DONE 仅表示可恢复后续调度，不表示任务整合或验收完成。',
      ].join('\n');
      lock.add(lockId);
      const startedEventId = recordEvent({ taskId, executionId: bossSessionId, workItemId: request.workItemId ?? undefined, type: `${eventPrefix}_coordination_started`, payload: { decisionEventId: request.eventId, message: String(request.payload.reason ?? ''), userDecision: input.content } });
      const stillOwned = () => coordinationOwned(taskId, bossSessionId, startedEventId);
      const previousHistory = await dependencies.fetchHistory(bossSessionId, { limit: null }).catch(() => null);
      if (!stillOwned()) { lock.delete(lockId); return { started: false, error: null }; }
      const workspace = readIntegrationWorkspace(taskId);
      const coordinationPath = request.workItemId
        ? (workItemsDb.getWorkItem(request.workItemId)?.worktree_path ?? task.project_path)
        : (workspace?.worktreePath ?? task.project_path);
      const taskPermissionMode = readTaskPermissionMode(task.permission_mode);
      const effectivePermissionMode = taskPermissionMode === 'plan'
        ? 'plan'
        : (taskPermissionMode ?? (!request.workItemId && workspace ? 'bypassPermissions' : DEFAULT_TASK_PERMISSION_MODE));
      const options = {
        permissionMode: effectivePermissionMode,
        ...(coordinationPath ? { cwd: coordinationPath, projectPath: coordinationPath } : {}),
        ...input.options,
      };
      void dependencies.dispatchTurn({ sessionId: bossSessionId, userId: input.userId, content, options, resumable: false }, { runtime: dependencies.runtime }).then(async (result) => {
        if (!stillOwned()) return;
        if (result.error || !result.started) throw new Error(result.error ?? '负责人未能处理本次决定');
        const history = await dependencies.fetchHistory(bossSessionId, { limit: null });
        if (!stillOwned()) return;
        if (!previousHistory || assistantReplySignature(history.messages) === assistantReplySignature(previousHistory.messages)) throw new Error('没有收到负责人对本次决定的新回复，请继续等待或重新确认。');
        const text = (lastAssistantText(history.messages) ?? '').trim();
        if (!/^DONE\s*[:：]/i.test(text)) { feedback(text); return; }
        const item = request.workItemId ? workItemsDb.getWorkItem(request.workItemId) : null;
        const workspacePath = item?.worktree_path ?? workspace?.worktreePath ?? task.project_path;
        const state = workspacePath ? await dependencies.readChangedFiles(workspacePath).catch(() => null) : null;
        if (!stillOwned()) return;
        if (state === null || (!request.workItemId && state.trim()) || /^(?:UU|AA|DD|AU|UA|DU|UD) /m.test(state)) {
          feedback('负责人已回复处理完成，但工作区尚未通过安全检查，请确认剩余改动或冲突的处理方式。', 'DECISION_BLOCKER_REMAINS');
          return;
        }
        recordEvent({ taskId, executionId: bossSessionId, workItemId: request.workItemId ?? undefined, type: `${eventPrefix}_coordination_completed`, payload: { summary: text.replace(/^DONE\s*[:：]\s*/i, ''), decisionEventId: request.eventId, requiresDecision: false } });
        // This reply explicitly resumes the stopped work; an unrelated ordinary chat never clears the pause.
        if (getSchedulerState(taskId).paused) recordEvent({ taskId, type: 'scheduler_configured', payload: { maxConcurrency: getSchedulerState(taskId).maxConcurrency, decisionEventId: request.eventId } });
        if (item?.status === 'failed') await this.retryWorkItem(item.work_item_id, { feedback: `用户已决定处理方式，负责人已确认阻塞解除：${input.content}。请检查已有成果后继续。` });
      }).catch((error: unknown) => {
        if (!stillOwned()) return;
        const message = error instanceof Error ? error.message : String(error);
        recordEvent({ taskId, executionId: bossSessionId, workItemId: request.workItemId ?? undefined, type: `${eventPrefix}_coordination_failed`, payload: { error: message, decisionEventId: request.eventId } });
        feedback(`负责人未能处理本次决定：${message}`, 'DECISION_EXECUTION_FAILED');
      }).finally(() => lock.delete(lockId));
      return { started: true, error: null };
    },

    /**
     * Asks the task owner to resolve an integration merge conflict in the main
     * checkout. Used when every delivery is accepted but independently built
     * branches conflict with each other or with the project's current work.
     */
    async coordinateIntegrationFailure(taskId: string, input: { userId?: number | null } = {}): Promise<{ started: boolean; error: string | null }> {
      const task = tasksDb.getTaskById(taskId);
      if (!task) throw new AppError(`Task "${taskId}" was not found.`, { code: 'TASK_NOT_FOUND', statusCode: 404 });
      const bossSessionId = task.primary_session_id;
      if (!bossSessionId) return { started: false, error: '这个任务还没有主 Agent，无法协调。' };
      if (coordinatingIntegrations.has(taskId) || integratingTasks.has(taskId) || dependencies.isSessionActive(bossSessionId)) return { started: false, error: null };
      const events = tasksDb.listEvents(taskId);
      const attempts = events.filter((event) => event.type === 'integration_coordination_started').length;
      const latestFailure = [...events].reverse().find((event) => event.type === 'integration_failed');
      if (!latestFailure) return { started: false, error: null };
      const latestOutcome = [...events].reverse().find((event) => ['integration_coordination_completed', 'integration_coordination_blocked', 'integration_coordination_failed'].includes(event.type));
      if (latestOutcome && latestOutcome.event_id > latestFailure.event_id) return { started: false, error: null };
      const failure = readObjectRecord(JSON.parse(latestFailure.payload));
      const failureMessage = String(failure?.error ?? '整合合并失败');
      const previousStage = [...events].reverse().find((event) => event.event_id < latestFailure.event_id && ['integration_reviewing', 'integration_merging', 'integration_verifying'].includes(event.type));
      const phase = String(failure?.phase ?? (previousStage?.type === 'integration_verifying' ? 'validation' : previousStage?.type === 'integration_merging' ? 'merge' : 'review'));
      if (isIntegrationTransportFailure(failureMessage) || phase === 'validation') {
        reportValidationFailure(taskId, bossSessionId, latestFailure.event_id, failureMessage, phase);
        return { started: false, error: null };
      }
      if (phase === 'promote') {
        recordDecision({ taskId, executionId: bossSessionId, reason: `整合验证已通过，但主工作区有未提交改动或无法快进：${failureMessage}`, impact: '已验证的交付保留在独立整合分支，主工作区未被修改；提交或暂存主工作区改动后即可完成最后一步。', suggestedActions: ['我会先处理主工作区未提交改动，然后继续完成整合。', '先说明主工作区改动与本次交付的关系，等我确认处理方式。', '暂缓整合，保留已验证成果和整合分支。'], failureEventId: latestFailure.event_id, code: 'WORKTREE_TARGET_DIRTY', phase, originalError: failureMessage });
        return { started: false, error: null };
      }
      const items = currentPlanItems(taskId).filter((item) => item.status === 'accepted' && item.worktree_path);
      if (!items.length) return { started: false, error: null };
      const integration = items.some((item) => item.can_modify_repo !== 0) ? await ensureIntegrationWorkspace(task) : null;
      const workingPath = integration?.worktreePath ?? task.project_path;
      const changedFiles = workingPath ? await dependencies.readChangedFiles(workingPath).catch(() => null) : null;
      if (changedFiles?.trim()) {
        recordDecision({ taskId, executionId: bossSessionId, reason: `原整合错误：${failureMessage}。进一步协调前发现整合工作区存在未提交改动，需要你确认处理方式。`, impact: '原失败原因保持不变；为保护当前改动，负责人暂停进一步合并操作。', suggestedActions: ['先说明原错误及现有改动的关系，等我决定下一步。', '暂缓整合，保留所有已有成果。'], failureEventId: latestFailure.event_id, code: 'INTEGRATION_COORDINATION_PRECHECK_DIRTY', phase, originalError: failureMessage });
        return { started: false, error: null };
      }
      if (attempts >= COORDINATION_MAX_ATTEMPTS || changedFiles === null) {
        recordDecision({ taskId, executionId: bossSessionId, reason: changedFiles === null ? `无法确认整合工作区是否可以安全合并：${failureMessage}` : `负责人整合协调已尝试 ${attempts} 次，仍未解除阻塞：${failureMessage}`, impact: '最终整合已暂停自动重试，已验收成果保留。', suggestedActions: ['请说明剩余阻塞和可行处理方式，按我的决定继续整合。', '暂缓整合，保留所有已验收成果，等待我处理。'], failureEventId: latestFailure.event_id, code: changedFiles === null ? 'INTEGRATION_STATE_UNKNOWN' : 'COORDINATION_EXHAUSTED' });
        return { started: false, error: null };
      }
      // The workspace read awaited I/O. A user action may have started another turn.
      if (dependencies.isSessionActive(bossSessionId) || integratingTasks.has(taskId) || coordinatingIntegrations.has(taskId)) return { started: false, error: null };
      const branchLines = items.map((item) => `- ${item.title?.trim() || item.work_item_id}：分支 ${item.branch ?? '无'}；工作区 ${item.worktree_path}`);
      const content = [
        '===== 负责人处理整合冲突 =====',
        `任务：${task.title?.trim() || taskId}`,
        `任务目标：${task.goal ?? '未记录'}`,
        `独立整合工作区：${workingPath ?? '未记录'}`,
        `整合失败原因：${failureMessage}`,
        '需要合入的已验收交付：',
        ...branchLines,
        '你是本任务的负责人。所有工作单已验收，但独立整合工作区中的合并受阻。只允许在该整合工作区操作，禁止修改用户的主工作区。',
        '请按依赖顺序合并已验收交付并解决职责范围内的冲突，保留双方意图、最新实现和自动恢复语义。存在产品取舍或无法确定应保留哪版实现时，停止并请求用户决定。',
        '完成后提交整合工作区并只回复一行：DONE: <处理摘要>。需要用户决定时只回复：BLOCKED: {"reason":"具体原因及需要决定的问题","impact":"影响范围","suggestedActions":["建议用户选择的处理方式","另一种可行方式"]}。',
      ].join('\n');

      coordinatingIntegrations.add(taskId);
      const startedEventId = recordEvent({ taskId, executionId: bossSessionId, type: 'integration_coordination_started', payload: { message: failureMessage, items: items.map((item) => item.work_item_id) } });
      const previousHistory = await dependencies.fetchHistory(bossSessionId, { limit: null }).catch(() => null);
      const stillOwned = () => coordinationOwned(taskId, bossSessionId, startedEventId);
      if (!stillOwned()) { coordinatingIntegrations.delete(taskId); return { started: false, error: null }; }
      const taskPermissionMode = readTaskPermissionMode(task.permission_mode);
      const effectivePermissionMode = taskPermissionMode === 'plan'
        ? 'plan'
        : (taskPermissionMode ?? (integration ? 'bypassPermissions' : DEFAULT_TASK_PERMISSION_MODE));
      void dependencies.dispatchTurn(
        {
          sessionId: bossSessionId,
          userId: input.userId ?? task.user_id ?? null,
          content,
          options: {
            permissionMode: effectivePermissionMode,
            ...(workingPath ? { cwd: workingPath, projectPath: workingPath } : {}),
          },
          resumable: false,
        },
        { runtime: dependencies.runtime },
      ).then(async (result) => {
        if (!stillOwned()) return;
        if (result.error || !result.started) throw new Error(result.error ?? '负责人整合协调未启动');
        const history = await dependencies.fetchHistory(bossSessionId, { limit: null });
        if (!stillOwned()) return;
        if (!previousHistory || assistantReplySignature(history.messages) === assistantReplySignature(previousHistory.messages)) throw new Error('没有收到本次负责人整合协调的新回复，保留阻塞等待确认。');
        const text = (lastAssistantText(history.messages) ?? '').trim();
        if (!/^DONE\s*[:：]/i.test(text)) {
          recordDecision({ taskId, executionId: bossSessionId, ...coordinationDecision(text, '已验收成果仍保留，最终整合等待你的决定。', ['请按我的决定继续处理整合阻塞。', '暂缓整合，保留所有已验收成果，等待我处理。']), failureEventId: latestFailure.event_id });
          return;
        }
        const checkTarget = workingPath ?? task.project_path;
        const state = checkTarget ? await dependencies.readChangedFiles(checkTarget).catch(() => null) : null;
        if (!stillOwned()) return;
        if (state === null || state.trim() || /^(?:UU|AA|DD|AU|UA|DU|UD) /m.test(state)) {
          recordDecision({ taskId, executionId: bossSessionId, reason: '负责人已回复处理完成，但整合工作区尚未提交干净或仍有冲突，无法恢复自动整合。', impact: '已验收成果保留，等待确认整合工作区改动的处理方式。', suggestedActions: ['请检查整合工作区并完成提交后再继续。', '暂缓整合，等待我处理。'], failureEventId: latestFailure.event_id, code: 'WORKTREE_TARGET_DIRTY', phase, originalError: failureMessage });
          return;
        }
        recordEvent({ taskId, executionId: bossSessionId, type: 'integration_coordination_completed', payload: { summary: text } });
      }).catch((error: unknown) => {
        if (!stillOwned()) return;
        const message = error instanceof Error ? error.message : String(error);
        recordEvent({ taskId, executionId: bossSessionId, type: 'integration_coordination_failed', payload: { error: message } });
        recordDecision({ taskId, executionId: bossSessionId, reason: `负责人整合协调未能解除阻塞：${message}`, impact: '最终整合等待处理，已验收成果保留。', suggestedActions: ['请说明剩余问题，按我的决定继续整合。', '暂缓整合，保留所有已验收成果。'], failureEventId: latestFailure.event_id });
      }).finally(() => coordinatingIntegrations.delete(taskId));
      return { started: true, error: null };
    },

    /**
     * Sends the accumulated deliveries to the boss session so it can integrate
     * them and answer the user. The boss does not occupy a worker slot.
     */
    async integrateTask(taskId: string, input: { userId?: number | null } = {}): Promise<{ started: boolean; error: string | null }> {
      const task = tasksDb.getTaskById(taskId);
      if (!task) {
        throw new AppError(`Task "${taskId}" was not found.`, {
          code: 'TASK_NOT_FOUND',
          statusCode: 404,
        });
      }
      const bossSessionId = task.primary_session_id;
      if (!bossSessionId) {
        throw new AppError('这个任务还没有主 Agent，无法整合。', {
          code: 'TASK_BOSS_MISSING',
          statusCode: 409,
        });
      }
      if (integratingTasks.has(taskId) || dependencies.isSessionActive(bossSessionId)) throw new AppError('Boss 正在执行或整合。', { code: 'TASK_AGENT_BUSY', statusCode: 409 });
      if (task.status === 'archived') throw new AppError('任务已归档。', { code: 'TASK_ARCHIVED', statusCode: 409 });
      if (currentPlanItems(taskId).some((item) => !['delivered', 'accepted'].includes(item.status))) throw new AppError('所有工作单交付后才能整合验收。', { code: 'TASK_UNFINISHED_WORK_ITEMS', statusCode: 409 });

      const items = currentPlanItems(taskId).filter((item) =>
        item.status === 'delivered' || item.status === 'accepted',
      );
      if (items.length === 0) {
        throw new AppError('还没有可整合的交付结果。', {
          code: 'TASK_NO_DELIVERIES',
          statusCode: 409,
        });
      }

      const lines: string[] = ['===== 员工交付汇总 ====='];
      for (const item of items) {
        lines.push(`工作单 ID：${item.work_item_id}`);
        lines.push(`工作单：${item.title?.trim() || item.work_item_id}（${item.status === 'accepted' ? '已验收' : '待验收'}）`);
        if (item.delivery_summary?.trim()) {
          lines.push(item.delivery_summary.trim());
        }
        if (item.delivery_files?.trim()) {
          lines.push(`改动文件：\n${item.delivery_files.trim()}`);
        }
        if (item.delivery_blockers?.trim()) {
          lines.push(`阻塞：${item.delivery_blockers.trim()}`);
        }
        if (item.worktree_path) lines.push(`交付工作区：${item.worktree_path}；分支：${item.branch}`);
        if (item.delivery_tests) lines.push(`验证：${item.delivery_tests}`);
        if (item.delivery_risks) lines.push(`风险：${item.delivery_risks}`);
        lines.push('');
      }
      lines.push('===== 本轮的指令 =====');
      lines.push('请读取各交付工作区审查范围、验收条件和测试结果。本轮禁止修改主工作区、合并、提交。只返回 JSON：{"approvedWorkItems":[验收通过的工作单ID],"rework":[{"workItemId":"ID","feedback":"明确返工要求"}],"summary":"具体交付与验收结论"}。所有工作单都必须明确评估，不能因为员工声称完成就跳过审查。只读分析任务应核对交付内容与任务验收要求，不要求运行无关构建，也不得声称未运行的命令已通过。需要合并的改动由系统下一步执行。');

      const bossSession = sessionsDb.getSessionById(bossSessionId);
      const bossProvider = (bossSession?.provider ?? task.provider ?? 'codex') as LLMProvider;
      const lead = leadRole(readTaskRoleSnapshot(task.selected_roles));
      const leadMatchesBoss = Boolean(lead?.provider && lead.provider === bossProvider);
      const candidateModel = leadMatchesBoss ? (lead?.model ?? undefined) : undefined;
      const target = await dependencies.prepareTarget({
        provider: bossProvider,
        model: candidateModel,
        openCodeServerId: leadMatchesBoss ? (lead?.openCodeServerId ?? undefined) : (bossSession?.open_code_server_id ?? undefined),
        effort: leadMatchesBoss ? (lead?.effort ?? undefined) : undefined,
        credentialId: leadMatchesBoss ? (lead?.credentialId ?? null) : null,
        userId: input.userId ?? undefined,
        projectPath: task.project_path ?? undefined,
      });

      const activeReviewSessionId = bossSessionId;

      let integrationPhase = 'review';
      const handleIntegrationError = (error: unknown) => {
        if (tasksDb.getTaskById(taskId)?.status !== 'archived') tasksDb.setTaskStatus(taskId, 'active');
        const message = error instanceof Error ? error.message : String(error);
        const code = error instanceof AppError ? error.code : undefined;
        const failureEventId = recordEvent({ taskId, executionId: bossSessionId, type: code === 'INTEGRATION_CANCELLED' ? 'integration_cancelled' : 'integration_failed', payload: { error: message, originalError: message, phase: integrationPhase, ...(code ? { code } : {}) } });
        if (code !== 'INTEGRATION_CANCELLED' && (isIntegrationTransportFailure(message) || integrationPhase === 'validation')) reportValidationFailure(taskId, bossSessionId, failureEventId, message, integrationPhase);
        if (isDirtyIntegrationFailure(message, code)) recordDecision({ taskId, executionId: bossSessionId, reason: `主工作区有未提交的改动，无法安全合入已验收的交付。原始错误：${message}`, impact: '开发成果已保留，最终整合暂停；系统不会提交、暂存或覆盖这些已有改动。', suggestedActions: ['我会先处理主工作区的未提交改动，处理后再继续整合。', '先说明主工作区现有改动与本次交付的关系，等我确认处理方式。', '暂缓整合，保留所有已验收成果，等待我处理。'], failureEventId, code: 'WORKTREE_TARGET_DIRTY', phase: integrationPhase, originalError: message });
      };

      /** Merges accepted deliveries and runs the project-level validation. */
      const mergeAndVerify = async (referenceEventId: number): Promise<void> => {
        const assertStillActive = () => {
          const current = tasksDb.getTaskById(taskId);
          const cancelled = current?.primary_session_id !== bossSessionId || current?.status === 'archived' || tasksDb.listEvents(taskId).some((event) => event.event_id > referenceEventId && (event.type === 'scheduler_paused' || event.type === 'agent_switch' || (event.type === 'execution_stop_requested' && (event.execution_id === bossSessionId || event.execution_id === activeReviewSessionId))));
          if (cancelled) throw new AppError('整合已取消。', { code: 'INTEGRATION_CANCELLED', statusCode: 409 });
        };
        integrationPhase = 'merge';
        const needsIntegrationWorkspace = items.some((item) => item.can_modify_repo && item.worktree_path);
        const integration = needsIntegrationWorkspace ? await ensureIntegrationWorkspace(task) : null;
        const targetPath = integration?.worktreePath ?? task.project_path;
        recordEvent({ taskId, executionId: bossSessionId, type: 'integration_merging', payload: { target: integration ? 'integration' : 'main', worktreePath: targetPath, branch: integration?.branch ?? null } });
        for (const item of items) {
          assertStillActive();
          if (item.can_modify_repo && item.worktree_path) await this.mergeWorkItem(item.work_item_id);
        }
        assertStillActive();
        integrationPhase = 'validation';

        // Isolate the validation turn in a clean session at targetPath so build/test
        // command outputs don't pollute the main conversation history or balloon context.
        const validationSession = await dependencies.createExecutionSession({
          taskId,
          sourceSessionId: bossSessionId,
          provider: target.provider,
          projectPath: targetPath ?? '',
          title: '整合验证',
          role: 'validator',
          model: target.model,
          openCodeServerId: target.openCodeServerId,
        }).catch(() => null);
        const activeValidationSessionId = validationSession?.sessionId ?? bossSessionId;

        recordEvent({ taskId, executionId: activeValidationSessionId, type: 'integration_verifying', payload: { worktreePath: targetPath, isolated: Boolean(integration) } });
        const validation = await dependencies.dispatchTurn({
          sessionId: activeValidationSessionId,
          userId: input.userId ?? null,
          content: `===== 整合验证 =====\n交付已整合到 ${targetPath}${integration ? '（这是本任务的独立整合工作区，主工作区未被修改）' : ''}。请在该目录运行项目必要的构建、测试和验收检查，实际运行后只返回一个 JSON 对象：{"status":"passed 或 failed","tests":[{"command":"实际命令","result":"passed 或 failed"}],"summary":"结论"}。不要输出多余解释或 Markdown。禁止未经验证就声称通过；失败时不得标记完成。`,
          options: {
            permissionMode: readTaskPermissionMode(task.permission_mode) ?? DEFAULT_TASK_PERMISSION_MODE,
            ...(target.model ? { model: target.model } : {}),
            ...(leadMatchesBoss && lead?.effort ? { effort: lead.effort } : {}),
            ...(leadMatchesBoss && lead?.fastMode ? { fastMode: true } : {}),
          },
          resumable: false
        }, { runtime: dependencies.runtime });
        assertStillActive();
        if (validation.error || !validation.started) throw new Error(validation.error ?? '验证未启动');
        const validatedHistory = await dependencies.fetchHistory(activeValidationSessionId, { limit: null });
        assertStillActive();
        const report = findAssistantJsonObject<{ status?: string; tests?: Array<{ command: string; result: string }>; summary?: string }>(validatedHistory.messages);
        if (!report || report.status !== 'passed' || !Array.isArray(report.tests) || !report.tests.length || report.tests.some((check) => !check.command || check.result !== 'passed')) {
          throw new Error(!report ? '整合后的验证未返回有效的 JSON 报告' : '整合后的验证未通过');
        }
        if (integration && task.project_path) {
          integrationPhase = 'promote';
          recordEvent({ taskId, executionId: bossSessionId, type: 'integration_promoting', payload: { worktreePath: integration.worktreePath, branch: integration.branch } });
          try {
            const promoted = await dependencies.worktrees.merge({
              projectPath: task.project_path,
              targetWorktreePath: task.project_path,
              worktreePath: integration.worktreePath,
              squash: false,
              message: `integration: ${task.title?.trim() || taskId}`,
              removeAfterMerge: true,
            });
            recordEvent({ taskId, executionId: bossSessionId, type: 'integration_promoted', payload: { result: promoted, branch: integration.branch } });
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            throw new AppError(`整合验证已通过，但主工作区仍有未提交改动或无法快进；交付分支 ${integration.branch} 已保留：${message}`, { code: 'INTEGRATION_PROMOTE_BLOCKED', statusCode: 409, details: error instanceof AppError ? error.details : null });
          }
        }
        tasksDb.setTaskStatus(taskId, 'completed');
        const roles = readTaskRoleSnapshot(task.selected_roles);
        const deliverySummary = buildTaskDeliverySummary({
          goal: task.goal,
          title: task.title,
          workItems: items.map((item) => ({
            title: item.title,
            goal: item.goal,
            status: item.status,
            roleName: roles.find((r) => r.roleId === item.role_id)?.name ?? null,
            delivery: readDelivery(item),
          })),
          report,
        });
        recordEvent({ taskId, executionId: bossSessionId, type: 'integration_completed', payload: { ...report, deliverySummary } });
      };

      integratingTasks.add(taskId);
      // Once every delivery was accepted, a retry must not ask the owner to
      // review the same work again (and must not fail on an already-accepted
      // set). Go straight back to merging and validation.
      if (items.every((item) => item.status === 'accepted')) {
        const referenceEventId = recordEvent({ taskId, executionId: bossSessionId, type: 'integration_reviewing', payload: { items: items.length, reusedAcceptance: true } });
        if (items.every((item) => !item.can_modify_repo)) {
          tasksDb.setTaskStatus(taskId, 'completed');
          const roles = readTaskRoleSnapshot(task.selected_roles);
          const readOnlyReport = { status: 'passed', verificationMode: 'delivery_review', commandsRun: false, tests: [], summary: '只读交付内容已逐项审查并验收；未运行构建或测试命令。' };
          const deliverySummary = buildTaskDeliverySummary({
            goal: task.goal,
            title: task.title,
            workItems: items.map((item) => ({
              title: item.title,
              goal: item.goal,
              status: item.status,
              roleName: roles.find((r) => r.roleId === item.role_id)?.name ?? null,
              delivery: readDelivery(item),
            })),
            report: readOnlyReport,
          });
          recordEvent({ taskId, executionId: bossSessionId, type: 'integration_completed', payload: { ...readOnlyReport, deliverySummary } });
          integratingTasks.delete(taskId);
          return { started: true, error: null };
        }
        void mergeAndVerify(referenceEventId).catch(handleIntegrationError).finally(() => integratingTasks.delete(taskId));
        return { started: true, error: null };
      }

      const integrationEventId = recordEvent({ taskId, executionId: activeReviewSessionId, type: 'integration_reviewing', payload: { items: items.length } });
      void dependencies.dispatchTurn(
        {
          sessionId: activeReviewSessionId,
          userId: input.userId ?? null,
          content: lines.join('\n'),
          // The review prompt still forbids modifying the main workspace, but the
          // task's permission mode decides whether the turn may pause for approval.
          options: {
            permissionMode: readTaskPermissionMode(task.permission_mode) ?? DEFAULT_TASK_PERMISSION_MODE,
            ...(target.model ? { model: target.model } : {}),
            ...(leadMatchesBoss && lead?.effort ? { effort: lead.effort } : {}),
            ...(leadMatchesBoss && lead?.fastMode ? { fastMode: true } : {}),
          },
          resumable: false,
        },
        { runtime: dependencies.runtime },
      ).then(async (result) => {
        const assertStillActive = () => {
          const current = tasksDb.getTaskById(taskId);
          const cancelled = current?.primary_session_id !== bossSessionId || current?.status === 'archived' || tasksDb.listEvents(taskId).some((event) => event.event_id > integrationEventId && (event.type === 'scheduler_paused' || event.type === 'agent_switch' || (event.type === 'execution_stop_requested' && (event.execution_id === bossSessionId || event.execution_id === activeReviewSessionId))));
          if (cancelled) throw new AppError('整合已取消。', { code: 'INTEGRATION_CANCELLED', statusCode: 409 });
        };
        assertStillActive();
        if (result.error || !result.started) throw new Error(result.error ?? 'Boss 审查未启动');
        const history = await dependencies.fetchHistory(activeReviewSessionId, { limit: null });
        assertStillActive();
        const text = lastAssistantText(history.messages) ?? '';
        const review = findAssistantJsonObject<{ approvedWorkItems?: string[]; rework?: Array<{ workItemId: string; feedback: string }>; summary?: string }>(history.messages)
          ?? extractJsonObject<{ approvedWorkItems?: string[]; rework?: Array<{ workItemId: string; feedback: string }>; summary?: string }>(text);
        const ids = new Set(items.map((item) => item.work_item_id));
        if (!review || !Array.isArray(review.approvedWorkItems) || review.approvedWorkItems.some((id) => !ids.has(id))) throw new Error('Boss 验收报告格式无效');
        if (review.rework?.length) {
          for (const requested of review.rework) {
            const item = items.find((entry) => entry.work_item_id === requested.workItemId);
            if (!item || !requested.feedback?.trim()) throw new Error('Boss 返工报告格式无效');
            // Mark it failed rather than delivered: the lead-owned recovery pass
            // picks it up and retries with the review feedback, so a requested
            // rework can never stall the task waiting for a manual click.
            workItemsDb.updateWorkItemDelivery({ workItemId: item.work_item_id, status: 'failed', summary: item.delivery_summary, files: item.delivery_files, tests: item.delivery_tests, risks: item.delivery_risks, blockers: requested.feedback });
            recordEvent({ taskId, workItemId: item.work_item_id, type: 'work_item_changes_requested', payload: { feedback: requested.feedback } });
          }
          recordEvent({ taskId, executionId: activeReviewSessionId, type: 'integration_rework_required', payload: review });
          return;
        }
        if (new Set(review.approvedWorkItems).size !== items.length) throw new Error('Boss 尚未验收全部工作单');
        for (const item of items) if (item.status === 'delivered') this.acceptWorkItem(item.work_item_id);
        if (items.every((item) => !item.can_modify_repo)) {
          tasksDb.setTaskStatus(taskId, 'completed');
          const roles = readTaskRoleSnapshot(task.selected_roles);
          const reviewReport = { status: 'passed', verificationMode: 'delivery_review', commandsRun: false, tests: [], summary: review.summary ?? '只读交付内容已逐项审查并验收；未运行构建或测试命令。' };
          const deliverySummary = buildTaskDeliverySummary({
            goal: task.goal,
            title: task.title,
            workItems: items.map((item) => ({
              title: item.title,
              goal: item.goal,
              status: item.status,
              roleName: roles.find((r) => r.roleId === item.role_id)?.name ?? null,
              delivery: readDelivery(item),
            })),
            report: reviewReport,
          });
          recordEvent({ taskId, executionId: bossSessionId, type: 'integration_completed', payload: { ...reviewReport, deliverySummary } });
          return;
        }
        await mergeAndVerify(integrationEventId);
      }).catch(handleIntegrationError).finally(() => integratingTasks.delete(taskId));
      return { started: true, error: null };
    },

    /** Tasks uses this guard before deleting metadata while async setup or integration is pending. */
    isTaskBusy(taskId: string): boolean {
      return planningTasks.has(taskId) || integratingTasks.has(taskId) || coordinatingIntegrations.has(taskId) || [...starting, ...switchingWorkItems, ...coordinatingWorkItems].some((id) => workItemsDb.getWorkItem(id)?.task_id === taskId);
    },

    /** Tasks must cancel pending plan/integration transitions even between native turns. */
    isMainBusy(taskId: string): boolean {
      return planningTasks.has(taskId) || integratingTasks.has(taskId) || coordinatingIntegrations.has(taskId);
    },

    /** Aggregated token usage for a task's delegated runs. */
    getTaskCost(taskId: string): TaskCostView {
      const usage = workItemsDb.sumTaskUsage(taskId);
      // A completed run's usage is already in the database sum; a still-running
      // attempt has none stored yet, so add its live snapshot to keep the number
      // current on every poll without a provider read.
      let liveTokens = 0;
      for (const item of workItemsDb.listWorkItems(taskId)) {
        if (item.status !== 'running' || !item.assignee_session_id) continue;
        liveTokens += dependencies.getLiveUsage(item.assignee_session_id)?.used ?? 0;
      }
      return {
        taskId,
        tokensUsed: usage.tokensUsed + liveTokens,
        anyUsageUnknown: usage.anyUsageUnknown,
      };
    },

    /**
     * Reconciles a confirmed successful native turn, otherwise marks an item
     * interrupted. Neither path replays models or starts dependent workers.
     *
     * Blindly re-running a worker could re-apply file changes its first attempt
     * already made. Anything still genuinely active (rare, but possible for an
     * externally managed OpenCode run) is left alone.
     */
    async recoverOnStartup(): Promise<number> {
      let recovered = 0;
      for (const item of workItemsDb.listRunningWorkItems()) {
        if (item.assignee_session_id && dependencies.isSessionActive(item.assignee_session_id)) {
          continue;
        }
        const run = workItemsDb.getLatestRun(item.work_item_id);
        if (run?.status === 'running' && item.assignee_session_id) {
          const startedAfter = Date.parse(run.started_at.endsWith('Z') ? run.started_at : `${run.started_at.replace(' ', 'T')}Z`);
          const successful = await dependencies.hasSuccessfulTurn(item.assignee_session_id, startedAfter).catch(() => false);
          const history = successful ? await dependencies.fetchHistory(item.assignee_session_id, { limit: null }).catch(() => null) : null;
          const summary = history ? lastAssistantText(history.messages) : null;
          const current = workItemsDb.getWorkItem(item.work_item_id);
          // Reads may overlap a stop, retry or a newly resumed external run.
          if (current?.status !== 'running' || workItemsDb.getLatestRun(item.work_item_id)?.run_id !== run.run_id || dependencies.isSessionActive(item.assignee_session_id)) continue;
          if (successful && summary) {
            await finalizeWorkItem(item.work_item_id, { runId: run.run_id, error: null, recoveredSummary: summary, dispatchAfterwards: false });
            continue;
          }
        }
        if (run && run.status === 'running') {
          workItemsDb.finishRun({ runId: run.run_id, status: 'interrupted' });
        }
        workItemsDb.updateWorkItemStatus(item.work_item_id, 'interrupted');
        recordEvent({
          taskId: item.task_id,
          workItemId: item.work_item_id,
          type: 'work_item_interrupted',
          payload: {},
        });
        recovered += 1;
      }
      return recovered;
    },

    /** Maintenance restarts stalled managed workers at most twice, retaining their workspace. */
    async checkStalledWorkers(now = Date.now()): Promise<number> {
      let recovered = 0;
      for (const item of workItemsDb.listRunningWorkItems()) {
        const id = item.work_item_id;
        const sessionId = item.assignee_session_id;
        if (!sessionId || recoveringWorkers.has(id) || starting.has(id) || switchingWorkItems.has(id) || stoppingWorkItems.has(id) || getSchedulerState(item.task_id).paused) continue;
        if (dependencies.runtime.getPendingApprovalsForSession(sessionId).length) {
          // Approval waits are human time, never a worker failure. Restart the inactivity window after them.
          approvalWaitEndedAt.set(sessionId, now);
          continue;
        }
        const activityAt = dependencies.getLastActivityAt(sessionId);
        if (activityAt === null || now - Math.max(activityAt, approvalWaitEndedAt.get(sessionId) ?? 0) < dependencies.stallTimeoutMs()) continue;
        recoveringWorkers.add(id);
        try {
          const attempts = tasksDb.listEvents(item.task_id).filter((event) => event.work_item_id === id && event.type === 'worker_watchdog_restarted').length;
          recordEvent({ taskId: item.task_id, executionId: sessionId, workItemId: id, type: 'worker_watchdog_stalled', payload: { inactiveMs: now - activityAt, elapsedMs: now - Date.parse(workItemsDb.getLatestRun(id)?.started_at.replace(' ', 'T') + 'Z'), recoveryAttempt: attempts + 1 } });
          await this.stopWorkItem(id, { preserveQueue: true });
          if (attempts >= 2) {
            workItemsDb.updateWorkItemStatus(id, 'interrupted');
            recordEvent({ taskId: item.task_id, executionId: sessionId, workItemId: id, type: 'worker_watchdog_exhausted', payload: { message: '员工连续超时，已停止自动重试，请检查或更换 Agent。' } });
            continue;
          }
          // retryWorkItem verifies the old session is inactive before opening a new writer.
          await this.retryWorkItem(id, { feedback: '上一次执行长时间没有输出，负责人已确认停止。请先检查保留工作区中的现有成果和文件状态，再继续未完成部分，避免重复修改。' });
          recordEvent({ taskId: item.task_id, executionId: workItemsDb.getWorkItem(id)?.assignee_session_id, workItemId: id, type: 'worker_watchdog_restarted', payload: { previousSessionId: sessionId, recoveryAttempt: attempts + 1 } });
          recovered += 1;
        } catch (error) {
          // Unconfirmed aborts leave the original writer running and never start a replacement.
          approvalWaitEndedAt.set(sessionId, now);
          recordEvent({ taskId: item.task_id, executionId: sessionId, workItemId: id, type: 'worker_watchdog_failed', payload: { error: error instanceof Error ? error.message : String(error) } });
        } finally { recoveringWorkers.delete(id); }
      }
      return recovered;
    },
  };
  autoIntegrate = (taskId) => service.integrateTask(taskId);
  return service;
}
