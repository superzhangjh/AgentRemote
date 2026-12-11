import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { promisify } from 'node:util';

import { getConnection, projectsDb, sessionsDb, taskRoleRequirementsDb, taskRolesDb, tasksDb, workItemsDb, userPreferencesDb } from '@/modules/database/index.js';
import type { TaskRoleRequirementRow, TaskRoleRow } from '@/modules/database/index.js';
import { providerModelsService, providerQuotaService, providerTokenUsageService, credentialProfilesService, sessionsService } from '@/modules/providers/index.js';
import { workItemsService } from '@/modules/tasks/work-items.module.js';
import { ROLE_ANIMALS, ROLE_PRESETS, leadRole, normalizeDisciplines, readTaskRoleSnapshot, roleAgentChain } from '@/modules/tasks/role-presets.js';
import {
  chatRunRegistry,
  isExternalSessionBusy,
  runDetachedChatTurn,
} from '@/modules/websocket/index.js';
import type { ProviderRuntimeGateway } from '@/modules/websocket/index.js';
import type { AgentRequirement, CredentialProfileKind, LLMProvider, NormalizedMessage, PermissionMode, RoleAgentConfig, TaskCostView, TaskDiscipline, TaskRoleDetail, TaskPipelineView, TaskRoleTemplate, TaskDefaultAgent, WorkItemView } from '@/shared/types.js';
import { taskSkillService } from '@/modules/tasks/services/task-skill.service.js';
import { buildTaskDeliverySummary, buildTaskDeliverySummaryView } from '@/modules/tasks/services/task-delivery-summary.js';
import type { DeliverySummaryView } from '@/modules/tasks/services/task-delivery-summary.js';
// Office memory mirrors agent handoffs into the vault/wiki; imported through its barrel.
import type { OfficeMemoryService } from '@/modules/office-memory/index.js';
import { officeMemoryService } from '@/modules/office-memory/index.js';
import { readTaskAttachments, validateTaskAttachments } from '@/modules/tasks/services/task-attachments.service.js';
import { isImageAttachmentDescriptor, normalizeAttachmentDescriptors } from '@/shared/image-attachments.js';
import type { ChatAttachmentDescriptor } from '@/shared/image-attachments.js';
import {
  formatCollaborationSystemBlock,
  normalizeTaskCreationInput,
  normalizeTaskMessageInput,
  stripCollaborationPrefix,
} from '@/modules/tasks/services/gateway-protocol.service.js';
import type { GatewayEnvelope } from '@/modules/tasks/services/gateway-protocol.service.js';
import { AppError, DEFAULT_TASK_PERMISSION_MODE, readObjectRecord, readTaskPermissionMode, roleAgentConfiguration } from '@/shared/utils.js';

const execFileAsync = promisify(execFile);

/** Human-readable provider names used in handoff summaries. */
const PROVIDER_LABELS: Record<LLMProvider, string> = {
  claude: 'Claude',
  gemini: 'Gemini',
  geminiweb: 'Gemini Web',
  antigravity: 'Antigravity',
  codex: 'Codex',
  cursor: 'Cursor',
  opencode: 'OpenCode',
  kiro: 'Kiro',
};

const LLM_PROVIDERS: readonly LLMProvider[] = ['codex', 'opencode', 'claude', 'gemini', 'cursor', 'antigravity', 'kiro'];

/** How many recent transcript lines a structured handoff carries. */
const HANDOFF_RECENT_LINE_COUNT = 16;
const switchingTasks = new Set<string>();
const sendingProjects = new Map<string, symbol>();
/** Throttles lead-owned automatic recovery so a persistent failure cannot spend credits on every maintenance tick. */
const autoRecoveryAt = new Map<string, number>();
const AUTO_RECOVERY_INTERVAL_MS = 60_000;
/** Bounds how many times the lead automatically re-plans or re-runs a failed unit. */
const AUTO_RECOVERY_MAX_ATTEMPTS = 3;
/** Bounds automatic integration attempts for the same set of deliveries. */
const AUTO_INTEGRATION_MAX_ATTEMPTS = 3;
const AUTOMATIC_ERROR_MESSAGES: Record<string, string> = {
  WORK_PLAN_NOT_STARTED: '规划未能启动，请检查 Agent 连接后重试。',
  WORK_PLAN_UNPARSEABLE: 'Agent 返回的分工方案无法读取，请重试。',
  WORK_PLAN_INVALID: '分工方案超出支持范围，请重试。',
  WORK_PLAN_INVALID_ROLE: 'Agent 选择了不可用的角色，请重新规划。',
  WORK_PLAN_DUPLICATE_KEY: '分工方案包含重复工作单，请重新规划。',
  WORK_PLAN_INVALID_DEPENDENCIES: '分工方案存在无效或循环依赖，请重新规划。',
  TASK_PROVIDER_UNAVAILABLE: '角色使用的 Agent 当前不可用，请检查角色配置。',
  PROJECT_AGENT_BUSY: '项目已有 Agent 正在执行，请等待或停止后重试。',
  PROJECT_MERGE_BUSY: '项目正在整合另一份交付，请稍候。',
};

function toRoleView(row: TaskRoleRow): TaskRoleTemplate {
  return { roleId: row.role_id, projectId: row.project_id || null, name: row.name, responsibility: row.responsibility, note: row.note, credentialId: row.credential_id, kind: row.kind, presetId: row.preset_id, animalId: row.animal_id, accessory: row.accessory, level: row.level, provider: row.provider, model: row.model, openCodeServerId: row.open_code_server_id, effort: row.effort, fastMode: Boolean(row.fast_mode), agents: parseRoleAgents(row.agents), workCoreCount: row.work_core_count ?? 1, maxConcurrency: row.max_concurrency ?? 3, disciplines: parseRoleDisciplines(row.disciplines), createdAt: row.created_at, updatedAt: row.updated_at };
}

/** Parses a persisted discipline order; malformed legacy values mean no preference. */
function parseRoleDisciplines(raw: string | null | undefined): TaskDiscipline[] {
  if (!raw) return [];
  try {
    return normalizeDisciplines(JSON.parse(raw));
  } catch {
    return [];
  }
}

/** Parses a persisted role Agent chain, keeping only usable entries. */
function parseRoleAgents(raw: string | null | undefined): RoleAgentConfig[] {
  try {
    const parsed = JSON.parse(raw || '[]') as RoleAgentConfig[];
    return Array.isArray(parsed) ? parsed.filter((agent) => Boolean(agent && agent.provider)) : [];
  } catch {
    return [];
  }
}

function toRequirementView(row: TaskRoleRequirementRow): AgentRequirement {
  return { requirementId: row.requirement_id, roleId: row.role_id, projectId: row.project_id || null, trigger: row.trigger_text, content: row.content, enabled: Boolean(row.enabled), createdAt: row.created_at, updatedAt: row.updated_at };
}

type RequirementInput = { roleId?: string; projectId?: string | null; trigger?: string; content?: string; enabled?: boolean };

/** One office command; queuedEventId is internal and never accepted from HTTP clients. */
type TaskMessageInput = {
  content: string;
  /** Still-pending blocked event being answered; ordinary chat does not clear it. */
  decisionEventId?: number;
  attachments?: ChatAttachmentDescriptor[];
  sessionId?: string;
  workItemId?: string;
  userId: number;
  autoAssignRoles?: boolean;
  mode?: 'send' | 'steer' | 'queue';
  /** Permission mode to persist and apply to this and following boss/worker turns. */
  permissionMode?: PermissionMode;
  queuedEventId?: number;
  /**
   * Dispatches a queued command even while another session in the same project
   * is still running. Only the explicit "立即执行" release action sets this;
   * HTTP sends may not, because the shared checkout is otherwise unprotected.
   */
  force?: boolean;
  envelope?: GatewayEnvelope;
};

type TaskMessageResult = {
  started: boolean;
  queued?: boolean;
  steered?: boolean;
  queueReason?: 'project_busy';
  blockedBy?: Array<{ sessionId: string; title: string; provider: LLMProvider }>;
};

/** Merges a requirement payload with the stored row, rejecting empty content and unknown roles. */
function normalizeRequirement(input: RequirementInput, current?: TaskRoleRequirementRow): { roleId: string; projectId: string | null; trigger: string; content: string; enabled: boolean } {
  const roleId = (input.roleId ?? current?.role_id ?? '').trim();
  if (!roleId) throw new AppError('缺少角色。', { code: 'INVALID_AGENT_REQUIREMENT', statusCode: 400 });
  const content = (input.content ?? current?.content ?? '').trim();
  if (!content || content.length > 2000) throw new AppError('要求内容不能为空且不超过 2000 字。', { code: 'INVALID_AGENT_REQUIREMENT', statusCode: 400 });
  const trigger = (input.trigger ?? current?.trigger_text ?? '').trim();
  if (trigger.length > 300) throw new AppError('触发条件不超过 300 字。', { code: 'INVALID_AGENT_REQUIREMENT', statusCode: 400 });
  const projectId = input.projectId === undefined ? current?.project_id ?? null : input.projectId;
  const enabled = input.enabled === undefined ? Boolean(current?.enabled ?? 1) : input.enabled;
  return { roleId, projectId, trigger, content, enabled };
}

/** Renders the requirements that apply to a run as a prompt block, or an empty string when none apply. */
function formatRequirements(requirements: AgentRequirement[]): string {
  if (!requirements.length) return '';
  const lines = requirements.map((requirement) => `- ${requirement.projectId === null ? '[全局]' : '[本项目]'}${requirement.trigger ? `（${requirement.trigger}）` : ''}：${requirement.content}`);
  return `\n\n===== 该角色的要求与规范 =====\n${lines.join('\n')}`;
}

/** A default model can only be reused by the same actual account and instance. */
function effectiveRoleModel(role: TaskRoleTemplate, agent: TaskDefaultAgent, userId: number): string | null {
  if (role.model) return role.model;
  const sameAgent = role.provider && role.provider === agent.provider && role.credentialId === agent.credentialId
    && (role.provider !== 'opencode' || role.credentialId || role.openCodeServerId === agent.openCodeServerId);
  if (sameAgent && agent.model) return agent.model;
  if (role.credentialId) {
    try { return credentialProfilesService.get(userId, role.credentialId).defaultModel; } catch { return null; }
  }
  return null;
}

type RoleInput = Pick<TaskRoleTemplate, 'provider'> & Partial<Pick<TaskRoleTemplate, 'name' | 'responsibility' | 'note' | 'credentialId' | 'kind' | 'presetId' | 'animalId' | 'accessory' | 'level' | 'model' | 'openCodeServerId' | 'effort' | 'fastMode' | 'projectId' | 'agents' | 'disciplines' | 'workCoreCount' | 'maxConcurrency'>>;

function normalizeRole(input: RoleInput, current?: TaskRoleRow): Omit<TaskRoleRow, 'created_at' | 'updated_at'> {
  const workCoreCount = input.workCoreCount ?? current?.work_core_count ?? 1;
  const maxConcurrency = input.maxConcurrency ?? current?.max_concurrency ?? 3;
  if (![workCoreCount, maxConcurrency].every((value) => Number.isInteger(value) && value >= 1 && value <= 64) || workCoreCount > maxConcurrency) throw new AppError('工作核心数应为 1 到最大并发数之间的整数，最大并发数不超过 64。', { code: 'INVALID_TASK_ROLE', statusCode: 400 });
  const preset = input.presetId ? ROLE_PRESETS.find((entry) => entry.id === input.presetId) : undefined;
  if (input.presetId && !preset) throw new AppError('未知角色职务。', { code: 'INVALID_TASK_ROLE', statusCode: 400 });

  const inputChain = Array.isArray(input.agents) ? input.agents.filter((a): a is RoleAgentConfig => Boolean(a && a.provider)) : undefined;
  const firstAgent = inputChain && inputChain.length > 0 ? inputChain[0] : undefined;

  const credentialId = input.credentialId !== undefined
    ? input.credentialId
    : (firstAgent ? (firstAgent.credentialId ?? null) : (input.provider && input.provider !== 'opencode' ? null : current?.credential_id ?? null));

  const provider = credentialId
    ? 'opencode'
    : input.provider !== undefined
    ? input.provider
    : (firstAgent ? firstAgent.provider : (current?.provider ?? null));

  const fastMode = provider
    ? (input.fastMode !== undefined
        ? input.fastMode
        : (firstAgent ? firstAgent.fastMode === true : Boolean(current?.fast_mode)))
    : false;
  if (fastMode && provider !== 'codex') throw new AppError('Fast Mode 当前仅支持 Codex。', { code: 'INVALID_TASK_ROLE', statusCode: 400 });
  const animalId = input.animalId ?? preset?.animalId ?? current?.animal_id ?? 'cat';
  if (input.accessory !== undefined && !['auto', 'none', 'leader', 'engineer', 'designer', 'reviewer'].includes(input.accessory)) throw new AppError('未知角色配饰。', { code: 'INVALID_TASK_ROLE', statusCode: 400 });
  if (input.level !== undefined && ![1, 2, 3].includes(input.level)) throw new AppError('角色等级无效。', { code: 'INVALID_TASK_ROLE', statusCode: 400 });
  if (!ROLE_ANIMALS.some((animal) => animal.id === animalId)) throw new AppError('未知动物形象。', { code: 'INVALID_TASK_ROLE', statusCode: 400 });
  const name = input.name ?? preset?.name ?? current?.name;
  const kind = input.kind ?? preset?.kind ?? current?.kind;
  if (!name || !kind) throw new AppError('请选择角色职务。', { code: 'INVALID_TASK_ROLE', statusCode: 400 });

  const model = provider
    ? (input.model !== undefined
        ? input.model
        : (firstAgent?.model ?? current?.model ?? null))
    : null;
  const openCodeServerId = provider && !credentialId
    ? (input.openCodeServerId !== undefined
        ? input.openCodeServerId
        : (firstAgent?.openCodeServerId ?? current?.open_code_server_id ?? null))
    : null;
  const effort = provider
    ? (input.effort !== undefined
        ? input.effort
        : (firstAgent?.effort ?? current?.effort ?? null))
    : null;
  // The scalar Agent fields are the first chain entry; later entries are ordered backups.
  const primary: RoleAgentConfig = { provider: provider!, model, credentialId, openCodeServerId, effort, fastMode };
  const agents = provider
    ? [primary, ...(inputChain ?? []).slice(1)]
    : [];
  // A stored order (including an explicit empty list) wins over the preset
  // default, so clearing a built-in role's priorities is persisted rather than
  // silently restored.
  const disciplines = input.disciplines !== undefined
    ? normalizeDisciplines(input.disciplines)
    : current?.disciplines !== null && current?.disciplines !== undefined
      ? parseRoleDisciplines(current.disciplines)
      : preset?.disciplines ?? [];
  return {
    role_id: current?.role_id ?? randomUUID(), project_id: current?.project_id ?? input.projectId ?? '',
    user_id: current?.user_id ?? null, name,
    responsibility: input.responsibility ?? preset?.responsibility ?? current?.responsibility ?? '',
    note: input.note ?? current?.note ?? '', credential_id: credentialId, agent_override: current?.agent_override ?? 1,
    kind, preset_id: input.presetId === undefined ? current?.preset_id ?? null : input.presetId,
    animal_id: animalId, accessory: input.accessory ?? current?.accessory ?? 'auto', level: input.level ?? current?.level ?? 1, provider, model,
    open_code_server_id: openCodeServerId,
    effort, fast_mode: Number(fastMode),
    agents: JSON.stringify(provider ? agents : []),
    disciplines: JSON.stringify(disciplines),
    work_core_count: workCoreCount, max_concurrency: maxConcurrency,
  };
}

function goalWithLeadRole(goal: string | null, roles: TaskRoleTemplate[]): string | null {
  const lead = leadRole(roles);
  return lead ? `${goal ?? ''}\n主角色：${lead.name}\n职责：${lead.responsibility}`.trim() : goal;
}

function buildTaskPipeline(input: { taskId: string; timeline: TaskTimelineEntry[]; roles: TaskRoleTemplate[]; workItems: WorkItemView[]; primarySessionId: string | null; status: string; isPlanning: boolean; isRunning: boolean }): TaskPipelineView {
  const { timeline, roles, workItems } = input;
  const nodes: TaskPipelineView['nodes'] = [];
  const lead = leadRole(roles);
  const identity = (role?: TaskRoleTemplate) => ({ roleId: role?.roleId ?? null, roleName: role?.name ?? null, animalId: role?.animalId ?? null, note: role?.note ?? '' });
  const automatic = timeline.some((event) => event.type === 'auto_task_created');
  const waiting = [...timeline].reverse().find((event) => event.type === 'auto_configuration_waiting');
  const planned = timeline.some((event) => ['auto_configuration_completed', 'work_plan_created'].includes(event.type));
  const planningEvent = [...timeline].reverse().find((event) => ['auto_configuration_started', 'auto_configuration_failed', 'work_planning_started', 'work_plan_failed', 'scheduler_paused'].includes(event.type));
  if (automatic || timeline.some((event) => event.type === 'work_planning_started')) {
    const boss = lead?.kind === 'boss' ? lead : (timeline.find((event) => event.type === 'auto_task_created')?.payload.roles as TaskRoleTemplate[] | undefined)?.find((role) => role.kind === 'boss');
    nodes.push({ nodeId: 'planning', title: '任务分析与分工', type: 'planning', status: input.isPlanning ? 'running' : planned || waiting ? 'completed' : planningEvent?.type.endsWith('_failed') ? 'failed' : 'paused', dependencies: [], ...identity(boss), executionId: planningEvent?.executionId ?? input.primarySessionId });
  }
  for (const item of workItems) {
    const blocked = item.status === 'pending' && item.dependencies.some((id) => !workItems.some((dependency) => dependency.workItemId === id && ['delivered', 'accepted'].includes(dependency.status)));
    nodes.push({ nodeId: item.workItemId, title: item.title, type: 'work', status: blocked ? 'blocked' : item.status, dependencies: [...item.dependencies, ...(nodes.some((node) => node.nodeId === 'planning') ? ['planning'] : [])], ...identity(roles.find((role) => role.roleId === item.roleId)), executionId: item.assigneeSessionId });
  }
  if (!workItems.length && waiting && !planned) {
    const pending = (waiting.payload.plannedNodes ?? []) as Array<{ title: string; roleId: string; key?: string; dependsOn?: string[] }>;
    const catalog = (timeline.find((event) => event.type === 'auto_task_created')?.payload.roles ?? []) as TaskRoleTemplate[];
    const ids = new Map(pending.flatMap((entry, index) => [[entry.key ?? entry.title, `planned-${index + 1}`], [entry.title, `planned-${index + 1}`]]));
    for (const [index, entry] of pending.entries()) nodes.push({ nodeId: `planned-${index + 1}`, title: entry.title, type: waiting.payload.mode === 'solo' ? 'execution' : 'work', status: (waiting.payload.roleIds as string[]).includes(entry.roleId) ? 'needs_configuration' : 'pending', dependencies: ['planning', ...(entry.dependsOn ?? []).map((key) => ids.get(key) ?? key)], ...identity(catalog.find((role) => role.roleId === entry.roleId)), executionId: null });
    if (waiting.payload.mode === 'team') nodes.push({ nodeId: 'integration', title: '整合与验收', type: 'integration', status: 'blocked', dependencies: pending.map((_, index) => `planned-${index + 1}`), ...identity(lead), executionId: input.primarySessionId });
  }
  if (workItems.length) {
    const integration = [...timeline].reverse().find((event) => ['integration_started', 'integration_reviewing', 'integration_merging', 'integration_verifying', 'integration_completed', 'integration_failed', 'integration_cancelled', 'integration_rework_required'].includes(event.type));
    const ready = workItems.every((item) => ['delivered', 'accepted'].includes(item.status));
    nodes.push({ nodeId: 'integration', title: '整合与验收', type: 'integration', status: integration?.type === 'integration_completed' || input.status === 'completed' ? 'completed' : integration?.type === 'integration_failed' ? 'failed' : integration && ['integration_started', 'integration_reviewing', 'integration_merging', 'integration_verifying'].includes(integration.type) && input.isRunning ? 'running' : ready ? 'awaiting_approval' : 'blocked', dependencies: workItems.map((item) => item.workItemId), ...identity(lead), executionId: input.primarySessionId });
  } else if (!automatic || planned) {
    const latest = [...timeline].reverse().find((event) => ['execution_completed', 'execution_failed', 'auto_execution_completed', 'auto_execution_failed', 'user_message', 'auto_execution_started'].includes(event.type));
    nodes.push({ nodeId: 'execution', title: lead?.name ?? '执行任务', type: 'execution', status: input.isRunning ? 'running' : latest?.type.endsWith('_completed') || input.status === 'completed' ? 'completed' : latest?.type.endsWith('_failed') ? 'failed' : latest?.type.endsWith('_started') || latest?.type === 'user_message' ? 'interrupted' : 'pending', dependencies: automatic ? ['planning'] : [], ...identity(lead), executionId: input.primarySessionId });
  }
  const complete = (status: string) => ['completed', 'delivered', 'accepted'].includes(status);
  const active = nodes.filter((node) => node.status === 'running');
  const current = active.length ? active : nodes.filter((node) => !complete(node.status) && node.status !== 'blocked');
  return { totalNodes: nodes.length, completedNodes: nodes.filter((node) => complete(node.status)).length, currentNodeIds: current.map((node) => node.nodeId), nodes };
}

/**
 * The instruction appended after a handoff summary.
 *
 * It asks the target agent to confirm what it inherited before acting, so a
 * switch cannot silently repeat finished work; the summary itself is the
 * context.
 */
const SWITCH_INSTRUCTION = [
  '你正在接手上面这个任务的后续工作。',
  '请先简短复述你理解的任务目标、已完成事项和未完成事项，然后继续完成剩余工作。',
  '不要重复已经完成的部分；如需确认文件现状，请直接查看工作区。',
].join('\n');

/** The latest Git checkpoint of the project a task is working in. */
type GitState = {
  branch: string | null;
  statusShort: string | null;
};

/** One execution session as shown in a task view. */
export type TaskExecutionView = {
  sessionId: string;
  credentialId: string | null;
  openCodeServerId: string | null;
  provider: LLMProvider;
  title: string;
  model: string | null;
  effort: string | null;
  /** Actual latest run setting; null means older records did not retain it. */
  fastMode: boolean | null;
  /** Native work can outlive a failed monitor connection; this is separate from task completion. */
  status?: string;
  /** Actual current/latest execution timing, reconstructed from runs and task events. */
  startedAt?: string | null;
  finishedAt?: string | null;
  elapsedMs?: number;
  role: string | null;
  /** Whether this is the task's current main agent. */
  isPrimary: boolean;
  createdAt: string | null;
  updatedAt: string | null;
};

/** One unified-timeline entry. */
export type TaskTimelineEntry = {
  eventId: number;
  sequence: number;
  type: string;
  executionId: string | null;
  workItemId: string | null;
  createdAt: string;
  payload: Record<string, unknown>;
};

/** The complete task view the frontend renders. */
export type TaskView = {
  taskId: string;
  title: string;
  goal: string | null;
  projectPath: string | null;
  projectPaths?: string[];
  projectId: string | null;
  projectName: string | null;
  bossStatus: string;
  /** Live runtime and scheduler state, independent of historical start events. */
  isRunning: boolean;
  revision: number;
  sequence: number;
  maxConcurrency: number;
  provider: LLMProvider | null;
  status: string;
  /** Effective permission mode for boss and writable worker turns. */
  permissionMode: PermissionMode;
  primarySessionId: string | null;
  createdAt: string | null;
  updatedAt: string | null;
  executions: TaskExecutionView[];
  timeline: TaskTimelineEntry[];
  /** Delegated work items and their state (milestone 3+). */
  workItems: WorkItemView[];
  /** Role selections as they were when the task was created. */
  selectedRoles: TaskRoleTemplate[];
  /** Aggregated delegated token usage for the task. */
  cost: TaskCostView;
  /** Automatic planning/execution state reconstructed from the persisted timeline. */
  pipeline: TaskPipelineView;
  autoConfiguration: { status: 'planning' | 'running' | 'failed' | 'paused' | 'completed' | 'needs_configuration'; requiredRoleIds?: string[]; mode: 'solo' | 'team' | null; error: string | null } | null;
  latestHandoff: {
    summary: string;
    fromProvider: LLMProvider | null;
    toProvider: LLMProvider;
    createdAt: string | null;
  } | null;
};

/** Outcome of an agent switch within one task. */
export type TaskSwitchResult = {
  taskId: string;
  sessionId: string;
  provider: LLMProvider;
  projectPath: string;
  sessionName: string;
  /** True when an existing execution session for the target agent was resumed. */
  reused: boolean;
};

type TaskHistoryDelegation = {
  roleId: string | null;
  animalId: string | null;
  name: string;
  note: string;
  workItemId: string | null;
  goal: string;
};

type TaskHistoryMessage = NormalizedMessage & {
  executionId: string;
  roleInTask: string;
  workItemId: string | null;
  authorRoleId: string | null;
  authorAnimalId: string;
  authorNote: string;
  authorName: string;
  credentialKind?: CredentialProfileKind | null;
  /** Immutable execution settings for this turn; unknown legacy values stay null. */
  model: string | null;
  effort: string | null;
  fastMode: boolean | null;
  delegations?: TaskHistoryDelegation[];
  /** Structured final report for the delivery row; markdown content stays available for fallback rendering. */
  deliverySummary?: DeliverySummaryView;
};

/** SQLite CURRENT_TIMESTAMP stores UTC without a zone, unlike provider ISO timestamps. */
function taskTimestamp(value: string): string {
  return /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(value) ? `${value.replace(' ', 'T')}Z` : value;
}

/** Finds the configuration recorded for this turn, without reading today's editable role. */
function executionSettings(execution: TaskExecutionView, timeline: TaskTimelineEntry[], timestamp?: string) {
  const snapshot = [...timeline].reverse().find((event) => event.executionId === execution.sessionId && event.type === 'execution_started'
    && (!timestamp || Date.parse(typeof event.payload.startedAt === 'string' ? event.payload.startedAt : event.createdAt) <= Date.parse(taskTimestamp(timestamp))));
  return {
    model: snapshot ? typeof snapshot.payload.model === 'string' ? snapshot.payload.model : null : execution.model,
    effort: snapshot ? typeof snapshot.payload.effort === 'string' ? snapshot.payload.effort : null : execution.effort,
    fastMode: snapshot ? typeof snapshot.payload.fastMode === 'boolean' ? snapshot.payload.fastMode : null : execution.fastMode,
  };
}

/** Reads structured assistant output without changing the provider transcript. */
function readTaskHistoryProtocol(text: string): Record<string, unknown> | null {
  const candidates = [text.trim(), ...[...text.matchAll(/```(?:json)?\s*([\s\S]*?)```/g)].map((match) => match[1].trim())];
  const first = text.indexOf('{');
  const last = text.lastIndexOf('}');
  if (first !== -1 && last > first) candidates.push(text.slice(first, last + 1));
  for (const candidate of candidates) {
    try {
      const parsed: unknown = JSON.parse(candidate);
      const record = Array.isArray(parsed) ? { workItems: parsed } : readObjectRecord(parsed);
      if (record && (['solo', 'team'].includes(String(record.mode)) || Array.isArray(record.workItems) || Array.isArray(record.approvedWorkItems) || (['passed', 'failed'].includes(String(record.status)) && Array.isArray(record.tests)))) return record;
    } catch { /* A partial streamed object remains ordinary text until complete. */ }
  }
  return null;
}

/** Shows public model summaries and recorded assignments, never invented reasoning. */
function projectTaskHistoryProtocol(record: Record<string, unknown>, task: TaskView, source: string): { stage: 'planning' | 'review' | 'validation'; content: string; delegations?: TaskHistoryDelegation[] } {
  const explanation = [...new Set(['summary', 'reason', 'assessment'].flatMap((key) => typeof record[key] === 'string' && record[key].trim() ? [record[key].trim()] : []))];
  if (['passed', 'failed'].includes(String(record.status)) && Array.isArray(record.tests)) {
    const checks = record.tests.map(readObjectRecord).filter((entry) => entry !== null).flatMap((entry) => typeof entry.command === 'string' && entry.command.trim() ? [`- ${entry.command.trim()}：${entry.result === 'passed' ? '通过' : entry.result === 'failed' ? '失败' : '未记录结果'}`] : []);
    return { stage: 'validation', content: [...explanation, `验证报告：${record.status === 'passed' ? '通过' : '失败'}。`, checks.length ? checks.join('\n') : '未记录测试命令。'].join('\n\n') };
  }
  if (Array.isArray(record.approvedWorkItems)) {
    const rework = Array.isArray(record.rework) ? record.rework.map(readObjectRecord).filter((entry) => entry !== null) : [];
    const feedback = rework.flatMap((entry) => typeof entry.feedback === 'string' && entry.feedback.trim() ? [entry.feedback.trim()] : []);
    return { stage: 'review', content: [...explanation, ...feedback, `验收记录：通过 ${record.approvedWorkItems.length} 项，返工 ${rework.length} 项。`].join('\n\n') };
  }
  const catalog = readTaskRoleSnapshot(JSON.stringify(task.timeline.find((event) => event.type === 'auto_task_created')?.payload.roles ?? []));
  const roles = [...catalog, ...task.selectedRoles];
  const solo = record.mode === 'solo';
  const entries = solo ? [{ roleId: record.roleId, goal: task.goal }] : Array.isArray(record.workItems) ? record.workItems.map(readObjectRecord).filter((entry) => entry !== null) : [];
  const delegations = entries.map((entry) => {
    const roleId = typeof entry.roleId === 'string' ? entry.roleId : null;
    const role = roles.find((candidate) => candidate.roleId === roleId);
    const item = typeof entry.workItemId === 'string' ? task.workItems.find((candidate) => candidate.workItemId === entry.workItemId)
      : task.workItems.find((candidate) => candidate.roleId === roleId && candidate.title === entry.title);
    return { roleId, animalId: role?.animalId ?? null, name: role?.name ?? (typeof entry.title === 'string' ? entry.title : '执行角色'), note: role?.note ?? '', workItemId: item?.workItemId ?? null, goal: typeof entry.goal === 'string' ? entry.goal : item?.goal ?? task.goal ?? '' };
  });
  const content = [...(explanation.length ? source === '历史负责人评估' ? [source] : [] : ['历史分工记录']), ...explanation, `执行方案：${solo ? '单角色执行' : '协作执行'}。`, ...(!explanation.length ? ['历史记录未保留评估说明。'] : [])].join('\n\n');
  // Assignments belong to the reader-visible body as '@名字'; only add them when the summary did not already name anyone.
  const assignments = content.includes('@') ? [] : delegations.map((delegation) => {
    const label = delegation.note.trim() || delegation.name || '执行角色';
    return delegation.goal.trim() ? `@${label} 负责：${delegation.goal.trim()}` : `@${label}`;
  });
  return {
    stage: 'planning',
    content: [content, ...assignments].join('\n\n'),
    delegations,
  };
}

/** The session's actual profile identifies the brand independently of its runtime. */
function readExecutionCredentialKind(execution: TaskExecutionView): CredentialProfileKind | null {
  if (!execution.credentialId) return null;
  try {
    const ownerId = credentialProfilesService.getPrivateSessionOwnerId(execution.sessionId);
    return ownerId === null ? null : credentialProfilesService.get(ownerId, execution.credentialId).kind;
  } catch { return null; }
}

/** Matches the entire unmarked validation instruction used by older versions. */
function isLegacyIntegrationValidationPrompt(text: string): boolean {
  const trimmed = text.trim();
  const prefix = '交付已整合到 ';
  const suffix = '。请在主工作区运行项目必要的构建、测试和验收检查，实际运行后返回 JSON：{"status":"passed 或 failed","tests":[{"command":"实际命令","result":"passed 或 failed"}],"summary":"结论"}。禁止未经验证就声称通过；失败时不得标记完成。';
  if (!trimmed.startsWith(prefix) || !trimmed.endsWith(suffix)) return false;
  const projectPath = trimmed.slice(prefix.length, -suffix.length);
  return projectPath.length > 0 && !/[\r\n]/.test(projectPath);
}

async function runGit(projectPath: string, args: string[]): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync('git', ['-C', projectPath, ...args], {
      timeout: 5_000,
      maxBuffer: 1024 * 1024,
    });
    const trimmed = stdout.trim();
    return trimmed.length > 0 ? trimmed : null;
  } catch {
    // Not a git repo, no commits yet, or git missing: the handoff simply omits
    // the checkpoint instead of failing the switch.
    return null;
  }
}

/** Reads the branch and short status a handoff records, or null when unavailable. */
async function readGitState(projectPath: string | null): Promise<GitState | null> {
  if (!projectPath) {
    return null;
  }

  const [branch, statusShort] = await Promise.all([
    runGit(projectPath, ['rev-parse', '--abbrev-ref', 'HEAD']),
    runGit(projectPath, ['status', '--short']),
  ]);

  if (branch === null && statusShort === null) {
    return null;
  }

  return { branch, statusShort };
}

/**
 * Whether a transcript text is app-generated task scaffolding rather than
 * something the user typed.
 *
 * Planning/execution prompts, switch instructions, handoff briefs, and their
 * `===== 标题 =====` section headers are all synthesized by this app, so the
 * task conversation must not render them as user messages. Used by the task
 * history projection and the handoff transcript builder in this service.
 */
function isInternalTaskPrompt(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) {
    return false;
  }
  // Older integration runs had no section header. Match their full fixed
  // template, leaving user messages that merely mention verification intact.
  if (isLegacyIntegrationValidationPrompt(trimmed)) return true;
  const prefixes = ['===== 任务 =====', '===== 指令 =====', '===== 角色目录 =====', '===== 自动执行任务 =====', '===== 任务交接摘要 =====', '===== 本轮的指令 ====='];
  if (prefixes.some((prefix) => trimmed.startsWith(prefix))) {
    return true;
  }
  // Any leading section header (`===== 标题 =====`) is app-generated framing,
  // never something a person would type as their first line.
  const firstLine = trimmed.split('\n').find((line) => line.trim().length > 0) ?? '';
  return /^=====\s*\S/.test(firstLine);
}

/**
 * Whether a transcript text is the boss's raw planning JSON output.
 *
 * Automatic planning replies are JSON object literals that always carry at
 * least one of `mode`, `workItems`, or `roleId`; those are protocol payloads,
 * not prose, so the task conversation hides them. Parsing never throws: any
 * non-object or malformed text is simply not planning JSON. Used by the task
 * history projection in this service.
 */
function isPlanningJson(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) {
    return false;
  }
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return false;
    }
    const record = parsed as Record<string, unknown>;
    return 'mode' in record || 'workItems' in record || 'roleId' in record;
  } catch {
    return false;
  }
}

/** Renders one normalized text message as a handoff line, or null for non-text. */
function formatTranscriptLine(message: { kind: string; role?: string; content?: string }): string | null {
  if (message.kind !== 'text') {
    return null;
  }
  const text = (message.content ?? '').trim();
  if (!text) {
    return null;
  }
  if (isInternalTaskPrompt(text)) return null;
  if (message.role === 'user') {
    return `用户：${text.slice(0, 2000)}`;
  }
  if (message.role === 'assistant') {
    return `助手：${text.slice(0, 2000)}`;
  }
  return null;
}

/**
 * Builds the structured handoff brief handed to the target agent.
 *
 * Ordering matters: the goal anchors the task, the previous summary preserves
 * context from earlier switches, recent turns capture where the work stopped,
 * and the Git checkpoint records what actually changed on disk. The instruction
 * is appended by the caller so the brief stays a pure data section.
 */
function buildHandoffSummary(input: {
  title: string;
  goal: string | null;
  fromProvider: LLMProvider | null;
  toProvider: LLMProvider;
  gitState: GitState | null;
  recentLines: string[];
  previousSummary: string | null;
}): string {
  const lines: string[] = [];
  lines.push('===== 任务交接摘要 =====');
  lines.push(`任务：${input.title}`);
  lines.push(`任务目标：${input.goal?.trim() || '（未记录，请以最近对话为准）'}`);
  if (input.fromProvider) {
    lines.push(`从 ${PROVIDER_LABELS[input.fromProvider]} 切换到 ${PROVIDER_LABELS[input.toProvider]}`);
  }
  lines.push('');
  lines.push('当前 Git 状态：');
  if (input.gitState) {
    lines.push(`分支：${input.gitState.branch ?? '（未知）'}`);
    lines.push(input.gitState.statusShort ? `改动：\n${input.gitState.statusShort}` : '工作区无未提交改动');
  } else {
    lines.push('（该目录不是 Git 仓库或无法读取）');
  }
  lines.push('');
  lines.push('最近对话片段（由旧到新）：');
  if (input.recentLines.length > 0) {
    lines.push(...input.recentLines);
  } else {
    lines.push('（无）');
  }
  if (input.previousSummary?.trim()) {
    lines.push('');
    lines.push('上一次交接摘要（供参考）：');
    // Keep handoffs bounded: nesting previous handoffs grows with every switch.
    lines.push(input.previousSummary.split('上一次交接摘要（供参考）：')[0].trim().slice(0, 6_000));
  }
  return lines.join('\n');
}

function parseEventPayload(payload: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(payload);
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/** The recorded human goal takes precedence over legacy handoff decoration and cleans multi-project prefix headers. */
function readUserGoal(storedGoal: string | null, timeline: TaskTimelineEntry[]): string | null {
  const recorded = [...timeline].reverse().find((event) => ['task_created', 'task_updated'].includes(event.type) && typeof event.payload.goal === 'string');
  const raw = recorded ? (recorded.payload.goal as string) : storedGoal;
  return raw ? stripCollaborationPrefix(raw) : null;
}

function mergeExecutionMessages(history: NormalizedMessage[], run: ReturnType<typeof chatRunRegistry.getRun>): NormalizedMessage[] {
  if (!run) return history;
  const buffered: NormalizedMessage[] = [];
  let stream: NormalizedMessage | null = null;
  const flush = () => { if (stream?.content) buffered.push(stream); stream = null; };
  for (const event of run.events) {
    if (event.kind === 'stream_delta') {
      if (!stream) stream = { ...event, id: `office-stream-${run.startedAt}-${event.id}`, kind: 'text', role: 'assistant', content: '' };
      stream.content = (stream.content ?? '') + (event.text ?? event.content ?? '');
    } else if (event.kind === 'stream_end' || event.kind === 'complete') {
      flush();
    } else if (['text', 'tool_use', 'tool_result', 'error'].includes(event.kind)) {
      buffered.push(event);
    }
  }
  flush();
  const result = new Map(history.map((message) => [message.id, message]));
  for (const event of buffered) {
    // Persisted finals have complete text and stable native IDs. Never replace
    // them with a truncated replay buffer or a duplicate runtime ID.
    if (result.has(event.id)) {
      if (event.kind === 'tool_use' || event.kind === 'tool_result') result.set(event.id, { ...result.get(event.id)!, ...event });
      continue;
    }
    if (event.kind === 'text' && [...result.values()].some((message) => Date.parse(message.timestamp) >= run.startedAt && message.kind === 'text' && message.role === event.role && message.content?.trim() && message.content.trim().includes(event.content?.trim() ?? '\u0000'))) continue;
    result.set(event.id, event);
  }
  return [...result.values()];
}

/**
 * Application service for the task/execution layering.
 *
 * A task is the stable, user-visible work unit; the provider sessions that carry
 * it out are execution sessions. This service owns the lazy task assignment, the
 * unified timeline, and the in-task agent switch — the server-side operation the
 * frontend's "切换 Agent" button calls.
 */
export function createTasksService(overrides: { prepareTarget?: typeof sessionsService.prepareTaskExecutionTarget; fetchHistory?: typeof sessionsService.fetchHistory; getRun?: typeof chatRunRegistry.getRun; workItems?: typeof workItemsService; createExecutionSession?: typeof sessionsService.createTaskExecutionSession; getAccountQuota?: typeof providerQuotaService.getAccountQuota; getCredentialQuota?: typeof credentialProfilesService.quota; getSessionTokenUsage?: (sessionId: string) => Promise<{ used: number; unsupported?: boolean }>; getLiveUsage?: (sessionId: string) => { used: number } | null; memory?: Pick<OfficeMemoryService, 'recordHandoff' | 'recallForHandoff'> } = {}) {
  const prepareTarget = overrides.prepareTarget ?? ((input) => sessionsService.prepareTaskExecutionTarget(input));
  const fetchHistory = overrides.fetchHistory ?? ((sessionId, options) => sessionsService.fetchHistory(sessionId, options));
  const getRun = overrides.getRun ?? ((sessionId) => chatRunRegistry.getRun(sessionId));
  const getAccountQuota = overrides.getAccountQuota ?? (() => providerQuotaService.getAccountQuota());
  const getCredentialQuota = overrides.getCredentialQuota ?? ((userId: number, credentialId: string) => credentialProfilesService.quota(userId, credentialId));
  const getSessionTokenUsage = overrides.getSessionTokenUsage ?? ((sessionId: string) => providerTokenUsageService.getSessionTokenUsage(sessionId));
  const getLiveUsage = overrides.getLiveUsage ?? ((sessionId: string) => providerTokenUsageService.getLiveUsage(sessionId));
  // Office memory mirrors every structured handoff into the vault/wiki and
  // lets a receiving agent recall related memory; it must never block a switch.
  const memory = overrides.memory ?? officeMemoryService;
  const scheduler = overrides.workItems ?? workItemsService;
  const createExecutionSession = overrides.createExecutionSession ?? ((input) => sessionsService.createTaskExecutionSession(input));
  let drainingQueue = false;

  /** New role settings start a fresh execution, leaving previous transcripts and tuning intact. */
  async function refreshLeadExecution(task: TaskView, userId: number, role: TaskRoleTemplate, runtime: ProviderRuntimeGateway): Promise<void> {
    const previous = task.executions.find((execution) => execution.isPrimary);
    if (!previous) throw new AppError('请先为角色选择 Agent。', { code: 'TASK_ROLE_AGENT_REQUIRED', statusCode: 409 });
    // Unconfigured lead roles inherit the current execution's provider (the
    // planner's/previous lead's choice) or the office default agent, so an
    // ordinary message never demands a visit to role configuration.
    if (!role.provider) {
      const fallback = previous.provider ?? (userPreferencesDb.getPreferences(userId) as { officeDefaultAgent?: Partial<{ provider: LLMProvider }> }).officeDefaultAgent?.provider ?? null;
      if (!fallback) throw new AppError('请先为角色选择 Agent。', { code: 'TASK_ROLE_AGENT_REQUIRED', statusCode: 409 });
      role = { ...role, provider: fallback };
    }
    if (!role.provider) throw new AppError('请先为角色选择 Agent。', { code: 'TASK_ROLE_AGENT_REQUIRED', statusCode: 409 });
    const lead = leadRole(task.selectedRoles);
    const baseline = [...task.timeline].reverse().map((event) => readObjectRecord(event.payload.roleConfiguration)).find((entry) => entry?.roleId === role.roleId) as TaskRoleTemplate | undefined;
    // A task override or explicit legacy switch remains authoritative until
    // the editable role itself changes, even when its resolved default differs.
    if (lead?.roleId === role.roleId && baseline && roleAgentConfiguration(baseline) === roleAgentConfiguration(role)) return;
    if (lead?.roleId === role.roleId && !baseline && role.provider === lead.provider && role.credentialId === lead.credentialId
      && (!(role.model ?? role.effectiveModel) || (role.model ?? role.effectiveModel) === lead.model)
      && role.effort === lead.effort && role.fastMode === lead.fastMode
      && (role.credentialId || !role.openCodeServerId || role.openCodeServerId === lead.openCodeServerId)) return;
    if (!runtime.hasRuntime(role.provider)) throw new AppError('Agent 不可用。', { code: 'TASK_PROVIDER_UNAVAILABLE', statusCode: 409 });
    const target = await prepareTarget({ provider: role.provider, model: role.model ?? role.effectiveModel ?? undefined, effort: role.effort ?? undefined, credentialId: role.credentialId, openCodeServerId: role.openCodeServerId ?? undefined, userId, projectPath: task.projectPath ?? undefined });
    const settings = executionSettings(previous, task.timeline);
    const changed = lead?.roleId !== role.roleId || previous.provider !== target.provider || previous.credentialId !== role.credentialId
      || previous.model !== (target.model ?? null) || previous.effort !== role.effort
      || (settings.fastMode ?? lead?.fastMode ?? false) !== role.fastMode
      || (target.provider === 'opencode' && !role.credentialId && previous.openCodeServerId !== (target.openCodeServerId ?? null));
    if (!changed) return;
    if (runtime.getPendingApprovalsForSession(previous.sessionId).length || chatRunRegistry.isProcessing(previous.sessionId) || isExternalSessionBusy(previous.sessionId)) {
      throw new AppError('请先完成当前执行或审批，再应用角色配置。', { code: 'TASK_AGENT_BUSY', statusCode: 409 });
    }
    const history = await fetchHistory(previous.sessionId, { limit: null }).catch(() => null);
    const recentLines = (history?.messages ?? []).map(formatTranscriptLine).filter((line): line is string => Boolean(line)).slice(-HANDOFF_RECENT_LINE_COUNT);
    const summary = buildHandoffSummary({ title: task.title, goal: task.goal, fromProvider: previous.provider, toProvider: target.provider, gitState: null, recentLines, previousSummary: task.latestHandoff?.summary ?? null });
    const created = await createExecutionSession({ taskId: task.taskId, sourceSessionId: previous.sessionId, provider: target.provider, projectPath: task.projectPath ?? '', title: role.name, model: target.model, openCodeServerId: target.openCodeServerId, role: 'main' });
    try {
      getConnection().transaction(() => {
        if (target.model) providerModelsService.setSessionModel(target.provider, created.sessionId, target.model);
        if (role.effort) providerModelsService.setSessionEffort(target.provider, created.sessionId, role.effort);
        const selected = { ...role, model: target.model ?? role.model, openCodeServerId: target.openCodeServerId ?? role.openCodeServerId };
        tasksDb.setSelectedRoles(task.taskId, [...task.selectedRoles.filter((entry) => entry.roleId !== selected.roleId).map((entry) => ({ ...entry, kind: 'worker' as const })), selected]);
        tasksDb.setTaskPrimary(task.taskId, created.sessionId, target.provider);
        tasksDb.recordHandoff({ taskId: task.taskId, fromSessionId: previous.sessionId, toSessionId: created.sessionId, fromProvider: previous.provider, toProvider: target.provider, summary });
        tasksDb.recordEvent({ taskId: task.taskId, executionId: created.sessionId, type: 'role_agent_updated', payload: { fromSessionId: previous.sessionId, role: selected, roleConfiguration: role, summary } });
      })();
      // The vault/wiki mirror is informational; a failure must not roll back the switch.
      memory.recordHandoff({ taskId: task.taskId, userId, taskTitle: task.title, taskGoal: task.goal, fromProvider: previous.provider, toProvider: target.provider, summary });
    } catch (error) { sessionsDb.deleteSessionById(created.sessionId); throw error; }
  }
  return {
  /** HTTP routes use this guard before every task or worker operation. */
  requireTaskAccess(taskId: string, userId: number): void {
    const task = tasksDb.getTaskById(taskId);
    if (!task || (task.user_id !== null && task.user_id !== userId)) {
      throw new AppError('Task was not found.', { code: 'TASK_NOT_FOUND', statusCode: 404 });
    }
    for (const execution of tasksDb.listExecutionSessions(taskId, true)) credentialProfilesService.assertSessionAccess(userId, execution.session_id);
    tasksDb.claimTask(taskId, userId);
  },

  /** Built-in roles inherit this user-level execution configuration. */
  getDefaultAgent(userId: number): TaskDefaultAgent {
    const stored = userPreferencesDb.getPreferences(userId).officeDefaultAgent as Partial<TaskDefaultAgent> | undefined;
    const provider = stored?.credentialId ? 'opencode' : stored?.provider ?? null;
    const credentialId = stored?.credentialId ?? null;
    const model = stored?.model ?? null;
    const openCodeServerId = stored?.openCodeServerId ?? null;
    const effort = stored?.effort ?? null;
    const fastMode = stored?.fastMode === true;
    const rawAgents = Array.isArray(stored?.agents)
      ? stored.agents.filter((a): a is RoleAgentConfig => Boolean(a && a.provider))
      : undefined;
    const agents = rawAgents && rawAgents.length > 0
      ? rawAgents
      : (provider ? [{ provider, credentialId, model, openCodeServerId, effort, fastMode }] : []);
    // Legacy preferences predate concurrency limits.
    const maxConcurrency = Number.isInteger(stored?.maxConcurrency) && Number(stored?.maxConcurrency) >= 1 && Number(stored?.maxConcurrency) <= 64 ? Number(stored?.maxConcurrency) : 3;
    const requestedCore = Number.isInteger(stored?.workCoreCount) && Number(stored?.workCoreCount) >= 1 && Number(stored?.workCoreCount) <= 64 ? Number(stored?.workCoreCount) : 1;
    return { provider, credentialId, model, openCodeServerId, effort, fastMode, workCoreCount: Math.min(requestedCore, maxConcurrency), maxConcurrency, agents };
  },

  /** Saves the shared agent configuration without rewriting active task snapshots. */
  setDefaultAgent(userId: number, input: Partial<TaskDefaultAgent>): TaskDefaultAgent {
    const current = this.getDefaultAgent(userId);
    const agent = { ...current, ...Object.fromEntries(Object.entries(input).filter(([, value]) => value !== undefined)) };
    if (![agent.workCoreCount, agent.maxConcurrency].every((value) => Number.isInteger(value) && value >= 1 && value <= 64) || agent.workCoreCount > agent.maxConcurrency) throw new AppError('工作核心数应为 1 到最大并发数之间的整数，最大并发数不超过 64。', { code: 'INVALID_TASK_ROLE', statusCode: 400 });

    // When an ordered Agent chain is explicitly provided, align the primary scalar properties with agents[0]
    if (Array.isArray(input.agents)) {
      const validAgents = input.agents.filter((a): a is RoleAgentConfig => Boolean(a && a.provider));
      if (validAgents.length > 0) {
        const first = validAgents[0];
        agent.provider = first.provider;
        agent.model = first.model ?? null;
        agent.credentialId = first.credentialId ?? null;
        agent.openCodeServerId = first.openCodeServerId ?? null;
        agent.effort = first.effort ?? null;
        agent.fastMode = first.fastMode === true;
        agent.agents = validAgents;
      } else {
        agent.agents = [];
        agent.provider = null;
        agent.credentialId = null;
        agent.model = null;
        agent.openCodeServerId = null;
        agent.effort = null;
        agent.fastMode = false;
      }
    } else if (agent.provider && (!agent.agents || agent.agents.length === 0)) {
      agent.agents = [{
        provider: agent.provider,
        credentialId: agent.credentialId ?? null,
        model: agent.model ?? null,
        openCodeServerId: agent.openCodeServerId ?? null,
        effort: agent.effort ?? null,
        fastMode: agent.fastMode === true,
      }];
    }

    if (input.provider !== undefined && input.provider !== 'opencode' && input.credentialId === undefined) agent.credentialId = null;
    if (input.credentialId && input.credentialId !== current.credentialId && input.model === undefined) agent.model = null;
    if (agent.credentialId) { credentialProfilesService.get(userId, agent.credentialId); agent.provider = 'opencode'; agent.openCodeServerId = null; }
    if (!agent.provider) { agent.credentialId = null; agent.model = null; agent.openCodeServerId = null; agent.effort = null; agent.fastMode = false; agent.agents = []; }
    if (agent.fastMode && agent.provider !== 'codex') throw new AppError('Fast Mode 当前仅支持 Codex。', { code: 'INVALID_TASK_ROLE', statusCode: 400 });
    userPreferencesDb.savePreferences(userId, { officeDefaultAgent: agent });
    return agent;
  },

  /** Lists the fixed job catalog plus the user's custom roles and agent overrides. */
  listRoles(userId: number): TaskRoleTemplate[] {
    const rows = taskRolesDb.list(userId);
    const agent = this.getDefaultAgent(userId);
    const builtinPrefix = `builtin-${userId}-`;
    const builtins = ROLE_PRESETS.map((preset): TaskRoleTemplate => {
      const roleId = `${builtinPrefix}${preset.id}`;
      const row = rows.find((entry) => entry.role_id === roleId);
      if (!row) {
        return {
          roleId, builtin: true, agentOverride: false, projectId: null, presetId: preset.id,
          name: preset.name, responsibility: preset.responsibility, note: '', kind: preset.kind, animalId: preset.animalId,
          disciplines: preset.disciplines, ...agent, createdAt: '', updatedAt: '',
        };
      }
      const view = toRoleView(row);
      return {
        ...view,
        // Legacy rows have no stored order yet; show the job's preset order.
        disciplines: row.disciplines === null ? preset.disciplines : view.disciplines,
        ...(row.agent_override ? {} : { ...agent, agents: agent.agents }),
        builtin: true,
        agentOverride: Boolean(row.agent_override),
      };
    });
    return [...builtins, ...rows.filter((row) => !row.role_id.startsWith(builtinPrefix)).map((row) => ({ ...toRoleView(row), builtin: false, agentOverride: true }))].map((role) => ({ ...role, effectiveModel: effectiveRoleModel(role, agent, userId) }));
  },

  /** Creates an optional custom role; built-in jobs need no creation. */
  createRole(userId: number, input: RoleInput): TaskRoleTemplate {
    if (input.credentialId) credentialProfilesService.get(userId, input.credentialId);
    const row = normalizeRole({ ...this.getDefaultAgent(userId), model: null, ...Object.fromEntries(Object.entries(input).filter(([, value]) => value !== undefined)), ...(input.provider !== undefined && input.provider !== 'opencode' && input.credentialId === undefined ? { credentialId: null } : {}) });
    row.user_id = userId;
    taskRolesDb.create(row);
    return this.listRoles(userId).find((role) => role.roleId === row.role_id)!;
  },

  /** Overrides one role or restores the built-in job's inherited default agent. */
  updateRole(userId: number, roleId: string, input: Partial<RoleInput> & { useDefaultAgent?: boolean }): TaskRoleTemplate {
    const role = this.listRoles(userId).find((entry) => entry.roleId === roleId);
    if (!role) throw new AppError('角色不存在。', { code: 'TASK_ROLE_NOT_FOUND', statusCode: 404 });
    if (input.useDefaultAgent && !role.builtin) throw new AppError('自定义角色请直接配置 Agent。', { code: 'INVALID_TASK_ROLE', statusCode: 400 });
    if (input.credentialId) credentialProfilesService.get(userId, input.credentialId);
    const current = taskRolesDb.get(roleId, userId);
    const changes = Object.fromEntries(Object.entries(input).filter(([, value]) => value !== undefined));
    if (input.provider !== undefined && input.provider !== 'opencode' && input.credentialId === undefined) changes.credentialId = null;
    if (input.credentialId && input.credentialId !== role.credentialId && input.model === undefined) changes.model = null;
    const hasAgentChanges = ['provider', 'model', 'openCodeServerId', 'credentialId', 'effort', 'fastMode', 'agents', 'workCoreCount', 'maxConcurrency'].some((key) => key in changes);
    const row = normalizeRole({ ...role, model: role.agentOverride === false ? null : role.model, ...changes, ...(input.useDefaultAgent ? this.getDefaultAgent(userId) : {}) }, current ?? undefined);
    row.role_id = roleId;
    row.user_id = userId;
    row.agent_override = role.builtin ? input.useDefaultAgent ? 0 : hasAgentChanges ? 1 : Number(role.agentOverride) : 1;
    if (current) taskRolesDb.update(row); else taskRolesDb.create(row);
    // Discipline edits apply to active task snapshots so the current task's
    // planning and dispatch see the new order; archived tasks keep their history.
    if (input.disciplines !== undefined) tasksDb.syncRoleDisciplines(userId, roleId, normalizeDisciplines(input.disciplines));
    return this.listRoles(userId).find((entry) => entry.roleId === roleId)!;
  },

  /** Removes a custom role; deleting a built-in override restores its default. */
  deleteRole(userId: number, roleId: string): { deleted: true } {
    const current = this.listRoles(userId).find((entry) => entry.roleId === roleId);
    if (!current) throw new AppError('角色不存在。', { code: 'TASK_ROLE_NOT_FOUND', statusCode: 404 });
    taskRolesDb.delete(roleId, userId);
    return { deleted: true };
  },

  /** Lists the user's per-agent requirements, optionally narrowed to one role. */
  listRequirements(userId: number, roleId?: string): AgentRequirement[] {
    const rows = roleId ? taskRoleRequirementsDb.listForRole(userId, roleId) : taskRoleRequirementsDb.list(userId);
    return rows.map(toRequirementView);
  },

  /** Creates a requirement for a role, either global or scoped to one project. */
  createRequirement(userId: number, input: RequirementInput): AgentRequirement {
    const normalized = normalizeRequirement(input);
    if (!this.listRoles(userId).some((role) => role.roleId === normalized.roleId)) throw new AppError('角色不存在。', { code: 'TASK_ROLE_NOT_FOUND', statusCode: 404 });
    const requirementId = `req-${randomUUID()}`;
    taskRoleRequirementsDb.create({ requirement_id: requirementId, user_id: userId, role_id: normalized.roleId, project_id: normalized.projectId, trigger_text: normalized.trigger, content: normalized.content, enabled: normalized.enabled ? 1 : 0 });
    return toRequirementView(taskRoleRequirementsDb.get(requirementId, userId)!);
  },

  /** Updates a requirement's scope, trigger, content or enabled flag. */
  updateRequirement(userId: number, requirementId: string, input: RequirementInput): AgentRequirement {
    const current = taskRoleRequirementsDb.get(requirementId, userId);
    if (!current) throw new AppError('要求不存在。', { code: 'AGENT_REQUIREMENT_NOT_FOUND', statusCode: 404 });
    const normalized = normalizeRequirement(input, current);
    if (!this.listRoles(userId).some((role) => role.roleId === normalized.roleId)) throw new AppError('角色不存在。', { code: 'TASK_ROLE_NOT_FOUND', statusCode: 404 });
    taskRoleRequirementsDb.update({ requirement_id: requirementId, user_id: userId, role_id: normalized.roleId, project_id: normalized.projectId, trigger_text: normalized.trigger, content: normalized.content, enabled: normalized.enabled ? 1 : 0 });
    return toRequirementView(taskRoleRequirementsDb.get(requirementId, userId)!);
  },

  /** Deletes a requirement. */
  deleteRequirement(userId: number, requirementId: string): { deleted: true } {
    if (!taskRoleRequirementsDb.get(requirementId, userId)) throw new AppError('要求不存在。', { code: 'AGENT_REQUIREMENT_NOT_FOUND', statusCode: 404 });
    taskRoleRequirementsDb.delete(requirementId, userId);
    return { deleted: true };
  },

  /** Requirements that apply to a role in a run: its enabled global and same-project requirements. */
  requirementsForRun(userId: number, roleId: string, projectId: string | null): AgentRequirement[] {
    return this.listRequirements(userId, roleId).filter((requirement) => requirement.enabled && (requirement.projectId === null || requirement.projectId === projectId));
  },

  /** Reads participation and real quota for one user-owned role, including historical snapshots. */
  async getRoleDetail(userId: number, roleId: string): Promise<TaskRoleDetail> {
    const role = this.listRoles(userId).find((entry) => entry.roleId === roleId);
    if (!role) throw new AppError('角色不存在。', { code: 'TASK_ROLE_NOT_FOUND', statusCode: 404 });
    const projects = new Map<string, TaskRoleDetail['projects'][number]>();
    for (const task of tasksDb.listTasks({ userId, status: 'all', origin: 'office' })) {
      const snapshots = readTaskRoleSnapshot(task.selected_roles);
      const events = tasksDb.listEvents(task.task_id);
      const isPlannerRole = roleId === `builtin-${userId}-boss` && events.some((event) => event.type === 'auto_task_created');
      if (!snapshots.some((entry) => entry.roleId === roleId) && !isPlannerRole) continue;
      const key = task.project_path ?? '';
      const project = task.project_path ? projectsDb.getProjectPath(task.project_path) : null;
      const usage = projects.get(key) ?? { projectId: project?.project_id ?? null, projectName: project?.custom_project_name ?? null, projectPath: task.project_path, taskIds: [], tokensUsed: 0, usageUnknown: false };
      usage.taskIds.push(task.task_id);
      for (const item of workItemsDb.listWorkItems(task.task_id).filter((entry) => entry.role_id === roleId)) {
        const runs = workItemsDb.listRuns(item.work_item_id);
        usage.tokensUsed += runs.reduce((total, run) => total + run.tokens_used, 0);
        usage.usageUnknown ||= runs.some((run) => Boolean(run.usage_unknown) || run.status === 'running');
      }
      const lead = leadRole(snapshots);
      const executions = tasksDb.listExecutionSessions(task.task_id, true).filter((execution) => execution.role === 'planner' ? isPlannerRole : execution.role !== 'worker' && lead?.roleId === roleId);
      for (const execution of executions) {
        // Prefer the live usage a run already streamed so opening a role is not
        // blocked on provider I/O; only read for real when nothing is cached.
        const live = getLiveUsage(execution.session_id);
        if (live) {
          usage.tokensUsed += live.used;
          continue;
        }
        try {
          const reported = await getSessionTokenUsage(execution.session_id);
          usage.tokensUsed += reported.used;
          usage.usageUnknown ||= Boolean(reported.unsupported);
        } catch { usage.usageUnknown = true; }
      }
      projects.set(key, usage);
    }
    let quota: TaskRoleDetail['quota'] = { state: 'unknown', fatiguePercent: null, resetsAt: null, recoveryAt: null, source: role.credentialId ? 'api_key' : role.provider ?? 'unassigned' };
    // API key balances and the host account belong to different owners; use
    // the profile's own official quota endpoint or keep its balance unknown.
    const profileQuota = role.credentialId ? await getCredentialQuota(userId, role.credentialId).catch(() => null) : null;
    const snapshot = !role.credentialId && (role.provider === 'codex' || role.provider === 'opencode') ? await getAccountQuota().catch(() => null) : null;
    const windows = role.credentialId
      ? profileQuota?.status === 'available' ? profileQuota.windows : []
      : role.provider === 'codex' ? (snapshot?.codex.available ? snapshot.codex.limits.flatMap((limit) => [limit.primary, limit.secondary].filter((window) => window !== null)) : [])
      // The Go windows belong to the host's OpenCode account and cover every
      // local instance, so any role on this machine spends them regardless of
      // the model or service instance it pins.
      : role.provider === 'opencode' && snapshot?.opencode.goAccounts.length === 1 && snapshot.opencode.goAccounts[0].status === 'available' ? snapshot.opencode.goAccounts[0].windows : [];
    if (windows.length) {
      const worst = [...windows].sort((a, b) => b.usedPercent - a.usedPercent)[0];
      const fatiguePercent = Math.max(0, Math.min(100, worst.usedPercent));
      const exhausted = windows.filter((window) => window.usedPercent >= 100);
      const recoveryAt = exhausted.length ? exhausted.some((window) => window.resetsAt === null) ? null : Math.max(...exhausted.map((window) => window.resetsAt!)) : worst.resetsAt;
      quota = { state: fatiguePercent >= 100 ? 'exhausted' : fatiguePercent >= 75 ? 'tired' : 'ready', fatiguePercent, resetsAt: worst.resetsAt, recoveryAt, source: role.credentialId ? 'api_key' : role.provider! };
    }
    return { role, quota, projects: [...projects.values()], totalTokensUsed: [...projects.values()].reduce((total, project) => total + project.tokensUsed, 0), usageUnknown: [...projects.values()].some((project) => project.usageUnknown) };
  },

  /** Creates a task with a planner role, then chooses and starts assignments asynchronously. */
  async createAutomaticTask(input: {
    userId: number;
    projectId?: string;
    projectPath?: string;
    projectPaths?: string[];
    extraProjectPaths?: string[];
    title?: string;
    goal: string;
    attachments?: ChatAttachmentDescriptor[];
    agent?: Partial<TaskDefaultAgent>;
    permissionMode?: PermissionMode;
    envelope?: GatewayEnvelope;
  }, runtime: ProviderRuntimeGateway): Promise<TaskView> {
    const roles = this.listRoles(input.userId);
    const boss = roles.find((role) => role.builtin && role.kind === 'boss')!;

    if (!boss?.provider && !input.agent?.provider && !input.agent?.credentialId) throw new AppError('请先为负责人手动选择 Agent 或 API Key 配置，再开始任务。', { code: 'TASK_ROLE_AGENT_REQUIRED', statusCode: 409 });

    const normalized = normalizeTaskCreationInput(input);
    const allPaths = normalized.workspaces.allPaths;

    const task = await this.createTask({
      ...input,
      title: normalized.derivedTitle,
      goal: normalized.cleanGoal,
      roleIds: [boss.roleId],
      leadAgent: input.agent,
      permissionMode: normalized.permissionMode,
    }, runtime);

    tasksDb.recordEvent({
      taskId: task.taskId,
      type: 'auto_task_created',
      payload: {
        roles: roles.map((role) => role.roleId === boss.roleId ? task.selectedRoles[0] : role),
        projectPaths: allPaths,
        workspaces: normalized.workspaces,
        envelope: normalized.envelope,
      },
    });
    try {
      scheduler.planTaskWorkItems(task.taskId, { userId: input.userId, automaticRoles: roles.map((role) => role.roleId === boss.roleId ? task.selectedRoles[0] : role) });
    } catch (error) {
      tasksDb.recordEvent({ taskId: task.taskId, type: 'auto_configuration_failed', payload: { error: error instanceof Error ? error.message : String(error) } });
    }
    return this.getTaskView(task.taskId);
  },

  /** Retries automatic planning using its original catalog snapshot; never replays finished workers. */
  retryAutomaticTask(taskId: string, userId: number): TaskView {
    const task = this.getTaskView(taskId);
    const automaticRequest = [...task.timeline].reverse().find((entry) => entry.type === 'auto_task_created');
    const configured = task.timeline.some((entry) => entry.type === 'auto_configuration_completed' && entry.eventId > (automaticRequest?.eventId ?? 0));
    if (!task.autoConfiguration || configured) throw new AppError('自动分工已完成，请重试具体执行角色。', { code: 'TASK_AUTO_NOT_RETRYABLE', statusCode: 409 });
    const catalog = automaticRequest?.payload.roles as TaskRoleTemplate[] | undefined;
    if (!catalog?.length) throw new AppError('任务缺少角色配置。', { code: 'TASK_AUTO_NOT_RETRYABLE', statusCode: 409 });
    const currentRoles = this.listRoles(userId);
    const latestFallback = [...task.timeline].reverse().find((entry) => entry.type === 'boss_agent_fallback');
    const fallbackPayload = latestFallback?.payload as { from?: string; to?: LLMProvider; credentialId?: string | null; model?: string | null; openCodeServerId?: string | null } | undefined;

    const refreshed = catalog.map((role) => {
      const live = currentRoles.find((current) => current.roleId === role.roleId) ?? role;
      if (live.kind === 'boss' && fallbackPayload?.to) {
        return {
          ...live,
          provider: fallbackPayload.to,
          credentialId: fallbackPayload.credentialId ?? null,
          model: fallbackPayload.model ?? null,
          openCodeServerId: fallbackPayload.openCodeServerId ?? null,
        };
      }
      return task.timeline.some((entry) => entry.type === 'auto_configuration_waiting')
        ? (role.kind === 'boss' ? leadRole(task.selectedRoles) ?? live : live)
        : live;
    });

    scheduler.planTaskWorkItems(taskId, { userId, automaticRoles: refreshed, followup: automaticRequest?.payload.followup === true, goal: typeof automaticRequest?.payload.goal === 'string' ? automaticRequest.payload.goal : undefined, attachments: automaticRequest?.payload.attachments === undefined ? undefined : normalizeAttachmentDescriptors(automaticRequest.payload.attachments) });
    return this.getTaskView(taskId);
  },

  /** Creates one task in an existing active project, without starting paid work. */
  async createTask(input: { userId: number; projectId?: string; projectPath?: string; title?: string; goal: string; attachments?: ChatAttachmentDescriptor[]; provider?: LLMProvider; model?: string; openCodeServerId?: string; roleIds?: string[]; leadAgent?: Partial<TaskDefaultAgent>; permissionMode?: PermissionMode }, runtime: ProviderRuntimeGateway): Promise<TaskView> {
    const attachments = validateTaskAttachments(input.attachments);
    const project = input.projectId ? projectsDb.getProjectById(input.projectId) : projectsDb.getProjectPath(input.projectPath ?? '');
    if (!project || project.isArchived) {
      throw new AppError('请选择可用项目。', { code: 'PROJECT_NOT_FOUND', statusCode: 404 });
    }
    const roleIds = input.roleIds ?? [];
    if (new Set(roleIds).size !== roleIds.length) throw new AppError('不能重复选择角色。', { code: 'INVALID_TASK_ROLES', statusCode: 400 });
    const availableRoles = this.listRoles(input.userId);
    const roles = roleIds.map((roleId) => availableRoles.find((role) => role.roleId === roleId));
    if (roles.some((role) => !role)) throw new AppError('角色不存在或不属于当前用户。', { code: 'INVALID_TASK_ROLES', statusCode: 400 });
    const selectedRoles = (roles as TaskRoleTemplate[]).map((role) => {
      if (!input.leadAgent || role.kind === 'worker') return role;
      const overrides = Object.fromEntries(Object.entries(input.leadAgent).filter(([, value]) => value !== undefined));
      if (input.leadAgent.provider !== undefined && input.leadAgent.provider !== 'opencode' && input.leadAgent.credentialId === undefined) overrides.credentialId = null;
      const selected = { ...role, ...overrides, provider: input.leadAgent.credentialId ? 'opencode' as const : input.leadAgent.provider ?? role.provider };
      if (input.leadAgent.model === undefined && (selected.provider !== role.provider || selected.credentialId !== role.credentialId || selected.openCodeServerId !== role.openCodeServerId)) selected.model = null;
      return { ...selected, effectiveModel: effectiveRoleModel(selected, this.getDefaultAgent(input.userId), input.userId) };
    });
    const leads = selectedRoles.filter((role) => role.kind !== 'worker');
    if (selectedRoles.length && (leads.length !== 1 || (leads[0].kind === 'solo' && selectedRoles.length !== 1))) throw new AppError('请选择一个 Boss 和可选员工，或单独选择一个单人角色。', { code: 'INVALID_TASK_ROLES', statusCode: 400 });
    const lead = leads[0];
    const configuredRole = availableRoles.find((role) => role.roleId === lead?.roleId);
    const roleConfiguration = configuredRole ? { ...configuredRole } : null;
    const roleConfigurations = availableRoles.filter((role) => roleIds.includes(role.roleId)).map((role) => ({ ...role }));
    const provider = lead?.provider ?? input.provider;
    if (!provider || selectedRoles.some((role) => !role.provider)) throw new AppError('请为使用的角色手动选择 Agent 或 API Key 配置。', { code: 'TASK_ROLE_AGENT_REQUIRED', statusCode: 409 });
    if (!runtime.hasRuntime(provider) || selectedRoles.some((role) => !runtime.hasRuntime(role.provider!))) {
      throw new AppError('目标 Agent 不可用。', { code: 'TASK_PROVIDER_UNAVAILABLE', statusCode: 409 });
    }
    const target = await prepareTarget({ provider, model: lead ? lead.model ?? lead.effectiveModel ?? undefined : input.model, openCodeServerId: lead ? lead.openCodeServerId ?? undefined : input.openCodeServerId, effort: lead?.effort ?? undefined, credentialId: lead?.credentialId, userId: input.userId, projectPath: project.project_path });
    const workerTargets = await Promise.all(selectedRoles.filter((role) => role.kind === 'worker').map(async (role) => ({ role, target: await prepareTarget({ provider: role.provider!, model: role.model ?? role.effectiveModel ?? undefined, openCodeServerId: role.openCodeServerId ?? undefined, effort: role.effort ?? undefined, credentialId: role.credentialId, userId: input.userId, projectPath: project.project_path }) })));
    for (const resolved of [...workerTargets, ...(lead ? [{ role: lead, target }] : [])]) {
      resolved.role.model = resolved.target.model ?? resolved.role.model;
      resolved.role.openCodeServerId = resolved.target.openCodeServerId ?? resolved.role.openCodeServerId;
    }
    const taskId = randomUUID();
    const title = input.title?.trim() || input.goal.trim().slice(0, 80);
    const created = await createExecutionSession({ taskId, sourceSessionId: null, provider: target.provider, projectPath: project.project_path, title, model: target.model, openCodeServerId: target.openCodeServerId, role: 'main' });
    try {
      getConnection().transaction(() => {
        tasksDb.createTask({ taskId, userId: input.userId, title, goal: input.goal, projectPath: project.project_path, primarySessionId: created.sessionId, provider, selectedRoles, origin: 'office', permissionMode: input.permissionMode ?? null });
        if (created.model) providerModelsService.setSessionModel(provider, created.sessionId, created.model);
        if (lead?.effort) providerModelsService.setSessionEffort(provider, created.sessionId, lead.effort);
        tasksDb.recordEvent({ taskId, executionId: created.sessionId, type: 'task_created', payload: { title, goal: input.goal, roleIds, attachments, role: lead ?? null, roleConfiguration: roleConfiguration ?? null, roleConfigurations } });
        for (const role of selectedRoles.filter((item) => item.kind === 'worker')) scheduler.createWorkItem(taskId, { roleId: role.roleId, title: role.name, goal: `${input.goal}\n\n职责：${role.responsibility}`, discipline: role.disciplines?.[0], provider: role.provider!, model: role.model ?? undefined, openCodeServerId: role.openCodeServerId ?? undefined });
      })();
    } catch (error) {
      sessionsDb.deleteSessionById(created.sessionId);
      throw error;
    }
    return this.getTaskView(taskId);
  },

  /** Updates task metadata and archive state, preserving every execution. */
  updateTask(taskId: string, input: { title?: string; goal?: string; status?: string; revision?: number; permissionMode?: PermissionMode }): TaskView {
    const view = this.getTaskView(taskId);
    if (input.revision !== undefined && input.revision !== view.revision) throw new AppError('任务已更新，请刷新后重试。', { code: 'TASK_REVISION_CONFLICT', statusCode: 409 });
    if ((input.goal || input.status === 'archived') && (scheduler.isTaskBusy(taskId) || view.bossStatus !== 'idle' || view.workItems.some((item) => item.status === 'running'))) throw new AppError('请先停止正在执行的任务。', { code: 'TASK_STILL_RUNNING', statusCode: 409 });
    if (input.title) tasksDb.updateTaskTitle(taskId, input.title);
    if (input.goal) tasksDb.setTaskGoal(taskId, input.goal);
    if (input.status) tasksDb.setTaskStatus(taskId, input.status);
    if (input.permissionMode) tasksDb.setTaskPermissionMode(taskId, input.permissionMode);
    tasksDb.recordEvent({ taskId, type: 'task_updated', payload: input });
    return this.getTaskView(taskId);
  },

  /**
   * Adds one reusable worker role to an existing task and schedules a work item
   * for it so it joins the conversation, becomes mentionable, and can be
   * dispatched like any other employee.
   */
  addRoleToTask(taskId: string, roleId: string, userId: number): TaskView {
    const view = this.getTaskView(taskId);
    if (view.status === 'archived') throw new AppError('请先恢复归档任务。', { code: 'TASK_ARCHIVED', statusCode: 409 });
    const selected = view.selectedRoles ?? [];
    if (selected.some((role) => role.roleId === roleId)) throw new AppError('该角色已在任务中。', { code: 'TASK_ROLE_EXISTS', statusCode: 409 });
    if (selected.some((role) => role.kind === 'solo')) throw new AppError('单人角色任务不能加入其他角色。', { code: 'TASK_SOLO_MODE', statusCode: 409 });
    const role = this.listRoles(userId).find((candidate) => candidate.roleId === roleId);
    if (!role) throw new AppError('角色不存在或不属于当前用户。', { code: 'INVALID_TASK_ROLES', statusCode: 400 });
    if (role.kind !== 'worker') throw new AppError('只能加入员工角色。', { code: 'INVALID_TASK_ROLES', statusCode: 400 });
    if (!role.provider) throw new AppError('请先为该角色配置 Agent 或 API Key。', { code: 'TASK_ROLE_AGENT_REQUIRED', statusCode: 409 });
    if (view.status === 'completed') tasksDb.setTaskStatus(taskId, 'active');
    tasksDb.setSelectedRoles(taskId, [...selected, role]);
    scheduler.createWorkItem(taskId, { roleId: role.roleId, title: role.name, goal: `${view.goal ?? ''}\n\n职责：${role.responsibility}`, discipline: role.disciplines?.[0], provider: role.provider, model: role.model ?? undefined, openCodeServerId: role.openCodeServerId ?? undefined });
    tasksDb.recordEvent({ taskId, type: 'employee_joined', payload: { roleId: role.roleId, name: role.name, animalId: role.animalId, accessory: role.accessory ?? 'auto', level: role.level ?? 1 } });
    return this.getTaskView(taskId);
  },

  /** True at most once per throttle window for a recovery key; records the attempt time. */
  recoveryDue(key: string): boolean {
    const now = Date.now();
    if (now - (autoRecoveryAt.get(key) ?? 0) < AUTO_RECOVERY_INTERVAL_MS) return false;
    autoRecoveryAt.set(key, now);
    if (autoRecoveryAt.size > 500) autoRecoveryAt.clear();
    return true;
  },

  /**
   * Lead-owned recovery for office tasks.
   *
   * When automatic planning fails, the owner re-plans; when a delegated work item
   * fails, the owner re-runs it. Both are bounded and throttled, so the task keeps
   * moving without a manual "continue assigning" button and a persistent failure
   * cannot spend provider credits forever.
   */
  async autoRecoverFailedTasks(runtime?: ProviderRuntimeGateway): Promise<number> {
    let recovered = 0;
    // The global worker cap is shared by every task. Prefer tasks with fewer
    // running workers so one busy task cannot monopolize every free slot and
    // starve a queued task forever.
    const runningByTask = new Map<string, number>();
    for (const item of workItemsDb.listRunningWorkItems()) runningByTask.set(item.task_id, (runningByTask.get(item.task_id) ?? 0) + 1);
    const rows = tasksDb.listTasks({ origin: 'office' }).sort((left, right) =>
      (runningByTask.get(left.task_id) ?? 0) - (runningByTask.get(right.task_id) ?? 0)
      || String(right.updated_at ?? right.created_at).localeCompare(String(left.updated_at ?? left.created_at))
      || right.task_id.localeCompare(left.task_id));
    for (const row of rows) {
      if (row.status === 'archived' || row.status === 'completed' || row.user_id == null) continue;
      let view = this.getTaskView(row.task_id);
      // Reporting an existing blocker is safe while paused; it must never replay the stopped owner.
      scheduler.reportIntegrationDecision(row.task_id);
      view = this.getTaskView(row.task_id);
      if (view.isRunning) continue;
      if ([...view.timeline].reverse().find((entry) => ['scheduler_paused', 'scheduler_configured'].includes(entry.type))?.type === 'scheduler_paused') continue;
      const defaultAgents = this.getDefaultAgent(row.user_id).agents;
      const latestRequest = [...view.timeline].reverse().find((entry) => entry.type === 'auto_task_created');
      const planned = view.timeline.some((entry) => entry.type === 'auto_configuration_completed' && entry.eventId > (latestRequest?.eventId ?? 0));

      if (view.autoConfiguration?.status === 'failed' && !planned) {
        const attempts = view.timeline.filter((entry) => entry.eventId > (latestRequest?.eventId ?? 0) && ['auto_configuration_started', 'planning_recovery_failed'].includes(entry.type)).length;
        if (attempts < AUTO_RECOVERY_MAX_ATTEMPTS && this.recoveryDue(`plan:${row.task_id}`)) {
          const bossRole = view.selectedRoles?.find((entry) => entry.kind === 'boss' || entry.kind === 'solo');
          const chain = roleAgentChain(bossRole, defaultAgents);
          try {
            if (chain.length > 1) {
              const currentProvider = view.provider;
              const primaryExecution = view.executions.find((entry) => entry.isPrimary);
              const currentCred = primaryExecution?.credentialId ?? null;
              const currentIndex = chain.findIndex((agent) => agent.provider === currentProvider && (agent.credentialId ?? null) === currentCred);
              const next = currentIndex >= 0 ? chain[currentIndex + 1] : undefined;
              if (next && bossRole && runtime) {
                await refreshLeadExecution(view, row.user_id, { ...bossRole, ...next, effectiveModel: next.model ?? null }, runtime);
                tasksDb.recordEvent({
                  taskId: row.task_id,
                  type: 'boss_agent_fallback',
                  payload: {
                    from: currentProvider,
                    to: next.provider,
                    credentialId: next.credentialId ?? null,
                    model: next.model ?? null,
                    openCodeServerId: next.openCodeServerId ?? null,
                  },
                });
              }
            }
            this.retryAutomaticTask(row.task_id, row.user_id); recovered += 1;
          } catch (error) {
            tasksDb.recordEvent({ taskId: row.task_id, type: 'planning_recovery_failed', payload: { error: error instanceof Error ? error.message : String(error) } });
          }
        }
        continue;
      }
      const currentItems = scheduler.listWorkItems(row.task_id, { currentPlanOnly: true });
      for (const item of currentItems.filter((entry) => entry.status === 'failed')) {
        if (!this.recoveryDue(`item:${item.workItemId}`)) continue;
        // A provider turn can finish successfully after a transient stream
        // failure already marked the run failed. Publish that completed work
        // instead of rerunning the item from scratch.
        if (await scheduler.adoptLateSuccess(item.workItemId)) { recovered += 1; continue; }
        // A BLOCKED owner report waits for the user; only an explicit retry
        // recorded after it clears that wait.
        const latestCoordinationOutcome = [...view.timeline].reverse().find((entry) => entry.workItemId === item.workItemId && ['work_item_coordination_blocked', 'work_item_coordination_completed', 'work_item_coordination_failed'].includes(entry.type));
        if (latestCoordinationOutcome?.type === 'work_item_coordination_blocked' && !view.timeline.some((entry) => entry.workItemId === item.workItemId && entry.type === 'work_item_retried' && entry.eventId > latestCoordinationOutcome.eventId)) continue;
        // The role's ordered Agent chain advances to the next backup when the current one failed.
        const role = view.selectedRoles?.find((entry) => entry.roleId === item.roleId);
        const chain = roleAgentChain(role, defaultAgents);
        const currentIndex = chain.findIndex((agent) => agent.provider === item.provider && (agent.credentialId ?? null) === (item.credentialId ?? null) && (!agent.openCodeServerId || !item.openCodeServerId || agent.openCodeServerId === item.openCodeServerId));
        // A Git/preflight failure has not exercised the provider. Keep that
        // Agent selected instead of exhausting unrelated backup Agents.
        const next = item.runAttempts > 0 && currentIndex >= 0 ? chain[currentIndex + 1] : undefined;
        const maxAttempts = Math.max(AUTO_RECOVERY_MAX_ATTEMPTS, chain.length);
        // Count only attempts made since the last owner coordination. The owner
        // may resolve a structural blocker (for example a dependency conflict),
        // which must not leave the item permanently marked as retry-exhausted.
        // Start failures and failed recovery calls have no provider run, so they
        // are counted separately from runAttempts.
        const latestCoordination = [...view.timeline].reverse().find((entry) => entry.workItemId === item.workItemId && entry.type === 'work_item_coordination_started');
        const attemptsAtCoordination = Number(latestCoordination?.payload.runAttempts ?? 0);
        const failuresSinceCoordination = view.timeline.filter((entry) => entry.workItemId === item.workItemId && (!latestCoordination || entry.eventId > latestCoordination.eventId) && (entry.type === 'work_item_recovery_failed' || (entry.type === 'work_item_failed' && entry.payload.error === 'WORK_ITEM_START_FAILED'))).length;
        const attemptsUsed = Math.max(0, item.runAttempts - attemptsAtCoordination) + failuresSinceCoordination;
        // An untried backup Agent is always attempted before escalating to the
        // owner; the attempt cap must not skip the rest of the role's Agent chain.
        const triedProviders = new Set<string>([item.provider ?? '']);
        for (const entry of view.timeline) {
          if (latestCoordination && entry.eventId <= latestCoordination.eventId) continue;
          if (entry.workItemId !== item.workItemId || !['work_item_started', 'work_item_retried'].includes(entry.type)) continue;
          const provider = entry.payload.provider;
          if (typeof provider === 'string') triedProviders.add(provider);
        }
        const hasUntriedFallback = Boolean(next && !triedProviders.has(next.provider));
        if (attemptsUsed >= maxAttempts && !hasUntriedFallback) {
          // Automatic Agent retries are exhausted. The owner now coordinates:
          // it inspects the isolated workspace, repairs blockers such as a
          // dependency merge conflict, and the item is retried afterwards. A
          // BLOCKED reply means a human decision/permission is genuinely needed.
          if (this.recoveryDue(`coordinate:${item.workItemId}`)) {
            try {
              const result = await scheduler.coordinateFailedWorkItem(item.workItemId, { userId: row.user_id });
              if (result.started) recovered += 1;
            } catch { /* The owner may already be busy; the next maintenance pass retries. */ }
          }
          continue;
        }
        // A Boss review rework carries concrete feedback; use it once, until the
        // item has actually been retried with that feedback.
        const changesRequested = [...view.timeline].reverse().find((entry) => entry.workItemId === item.workItemId && entry.type === 'work_item_changes_requested');
        const latestRetry = [...view.timeline].reverse().find((entry) => entry.workItemId === item.workItemId && entry.type === 'work_item_retried');
        const reworkFeedback = changesRequested && (!latestRetry || changesRequested.eventId > latestRetry.eventId) ? changesRequested.payload.feedback : undefined;
        const retry = next
          ? { provider: next.provider, model: next.model ?? undefined, credentialId: next.credentialId ?? null, openCodeServerId: next.openCodeServerId ?? undefined, feedback: `${reworkFeedback ? `${String(reworkFeedback)}。` : ''}当前 Agent 额度耗尽或执行失败，已按优先级自动切换到备选 Agent 继续未完成部分，先检查已有成果避免重复。` }
          : { feedback: reworkFeedback ? String(reworkFeedback) : '上次执行失败，请先检查已有成果和失败原因，再继续完成未完成部分。' };
        try {
          await scheduler.retryWorkItem(item.workItemId, retry);
          if (next) tasksDb.recordEvent({ taskId: row.task_id, workItemId: item.workItemId, type: 'work_item_fallback', payload: { from: item.provider, to: next.provider, credentialId: next.credentialId ?? null } });
          recovered += 1;
        } catch (error) {
          tasksDb.recordEvent({ taskId: row.task_id, workItemId: item.workItemId, type: 'work_item_recovery_failed', payload: { error: error instanceof Error ? error.message : String(error) } });
        }
      }
      // Pending work left after a delivery or a failure keeps moving without a manual "continue" button.
      const pending = currentItems.some((item) => item.status === 'pending');
      const progressed = view.timeline.some((entry) => ['scheduler_configured', 'work_item_started', 'work_item_delivered', 'work_item_failed'].includes(entry.type));
      if (pending && progressed && this.recoveryDue(`dispatch:${row.task_id}`)) {
        try { await scheduler.dispatchTask(row.task_id, { automatic: true }); recovered += 1; } catch { /* A busy project retries on a later pass. */ }
      }

      // Once every current item is delivered, the owner integrates and verifies
      // automatically. Manual acceptance is only for genuine decisions, not a
      // prerequisite for an ordinary task to finish. A failed integration is
      // retried a bounded number of times; rework instead turns its items back
      // into failures above so the normal recovery path reruns them.
      const finalItems = scheduler.listWorkItems(row.task_id, { currentPlanOnly: true });
      const readyForIntegration = finalItems.length > 0 && finalItems.every((item) => ['delivered', 'accepted'].includes(item.status));
      if (readyForIntegration && row.status !== 'completed' && !view.isRunning) {
        const currentIds = new Set(finalItems.map((item) => item.workItemId));
        const scopedTimeline = view.timeline.filter((entry) => !entry.workItemId || currentIds.has(entry.workItemId));
        const lastDelivery = [...scopedTimeline].reverse().find((entry) => ['work_item_delivered', 'work_item_accepted', 'work_item_changes_requested'].includes(entry.type));
        const lastIntegration = [...scopedTimeline].reverse().find((entry) => ['integration_reviewing', 'integration_merging', 'integration_verifying', 'integration_completed', 'integration_failed', 'integration_cancelled', 'integration_rework_required'].includes(entry.type));
        const failuresSinceDelivery = scopedTimeline.filter((entry) => entry.type === 'integration_failed' && (!lastDelivery || entry.eventId > lastDelivery.eventId) && !String(entry.payload.error ?? '').includes('项目主工作区仍有 Agent 执行')).length;
        const staleIntegration = !lastIntegration || lastIntegration.eventId < (lastDelivery?.eventId ?? 0);
        const latestIntegrationFailure = lastIntegration?.type === 'integration_failed' ? lastIntegration : undefined;
        const integrationFailureMessage = String(latestIntegrationFailure?.payload.error ?? '');
        const projectBusyFailure = integrationFailureMessage.includes('项目主工作区仍有 Agent 执行');
        const lastIntegrationCoordination = [...scopedTimeline].reverse().find((entry) => ['integration_coordination_started', 'integration_coordination_completed', 'integration_coordination_blocked', 'integration_coordination_failed'].includes(entry.type));
        const lastAgentSwitch = [...scopedTimeline].reverse().find((entry) => entry.type === 'agent_switch');
        const switchedAfterFailure = Boolean(lastAgentSwitch && latestIntegrationFailure && lastAgentSwitch.eventId > latestIntegrationFailure.eventId);
        const integrationBlocked = !switchedAfterFailure && lastIntegrationCoordination?.type === 'integration_coordination_blocked' && Boolean(latestIntegrationFailure) && lastIntegrationCoordination.eventId > (latestIntegrationFailure?.eventId ?? 0);
        const coordinationResolved = (lastIntegrationCoordination?.type === 'integration_coordination_completed' && lastIntegrationCoordination.eventId > (latestIntegrationFailure?.eventId ?? 0)) || switchedAfterFailure;
        const needsIntegrationCoordination = Boolean(latestIntegrationFailure) && !projectBusyFailure && !integrationBlocked && (!lastIntegrationCoordination || lastIntegrationCoordination.eventId < (latestIntegrationFailure?.eventId ?? 0));
        const retryIntegration = Boolean(latestIntegrationFailure) && (failuresSinceDelivery < AUTO_INTEGRATION_MAX_ATTEMPTS || coordinationResolved);
        if (needsIntegrationCoordination && this.recoveryDue(`coordinate-integration:${row.task_id}`)) {
          try { const result = await scheduler.coordinateIntegrationFailure(row.task_id, { userId: row.user_id }); if (result.started) recovered += 1; } catch { /* The owner may already be busy. */ }
        } else if (!integrationBlocked && (staleIntegration || retryIntegration) && this.recoveryDue(`integrate:${row.task_id}`)) {
          try { const result = await scheduler.integrateTask(row.task_id, { userId: row.user_id }); if (result.started) recovered += 1; } catch { /* Busy integrations retry on a later pass. */ }
        }
      }
    }
    return recovered;
  },

  /** Deletes task metadata only after all planners, workers, and handoffs are idle. */
  async deleteTask(taskId: string): Promise<{ deleted: true }> {
    const view = this.getTaskView(taskId);
    if (switchingTasks.has(taskId) || sendingProjects.has(view.projectPath ?? taskId) || scheduler.isTaskBusy(taskId) || (view.projectPath && scheduler.isProjectMerging(view.projectPath))) throw new AppError('请先停止正在执行的任务，再删除。', { code: 'TASK_STILL_RUNNING', statusCode: 409 });
    for (const execution of tasksDb.listExecutionSessions(taskId, true)) {
      if (chatRunRegistry.isProcessing(execution.session_id) || isExternalSessionBusy(execution.session_id) || await sessionsService.isExternalCodexSessionRunning(execution.session_id)) throw new AppError('请先停止正在执行的任务，再删除。', { code: 'TASK_STILL_RUNNING', statusCode: 409 });
    }
    if (scheduler.isTaskBusy(taskId) || this.getTaskView(taskId).workItems.some((item) => item.status === 'running')) throw new AppError('请先停止正在执行的任务，再删除。', { code: 'TASK_STILL_RUNNING', statusCode: 409 });
    tasksDb.deleteTask(taskId);
    return { deleted: true };
  },

  /**
   * Cheap task cost for the live office: a database sum plus the in-memory live
   * usage of running work items. Avoids the full task view so the office can
   * refresh the number on every live usage push.
   */
  getTaskCost(taskId: string): TaskCostView {
    return scheduler.getTaskCost(taskId);
  },

  /** Exports only reusable objectives, assignments, and acceptance criteria, never chat credentials. */
  getTaskSkill(taskId: string, name?: string) { return taskSkillService.preview(this.getTaskView(taskId), name); },

  /** Installs a validated skill inside this task's project without overwriting user files. */
  async saveTaskSkill(taskId: string, name?: string) {
    const task = this.getTaskView(taskId);
    const result = await taskSkillService.save(task, name);
    tasksDb.recordEvent({ taskId, type: 'task_skill_saved', payload: { name: result.name, relativePath: result.relativePath } });
    return result;
  },

  /** Merges transcripts and buffered live events without losing provider authorship. */
  async getHistory(taskId: string, executionId?: string) {
    const task = this.getTaskView(taskId);
    const executions = task.executions.filter((execution) => !executionId || execution.sessionId === executionId);
    if (executionId && !executions.length) throw new AppError('Execution is not part of this task.', { code: 'INVALID_TASK_EXECUTION', statusCode: 400 });
    const errors: Array<{ executionId: string; message: string }> = [];
    const planningExecutions = new Set<string>();
    const groups = await Promise.all(executions.map(async (execution) => {
      const history = await fetchHistory(execution.sessionId, { limit: null }).catch((error: unknown) => { errors.push({ executionId: execution.sessionId, message: error instanceof Error ? error.message : String(error) }); return null; });
      const messages = mergeExecutionMessages(history?.messages ?? [], getRun(execution.sessionId));
      const workItem = task.workItems.find((item) => item.assigneeSessionId === execution.sessionId || workItemsDb.listRuns(item.workItemId).some((run) => run.session_id === execution.sessionId));
      const joined = task.timeline.find((event) => event.type === 'employee_joined' && event.executionId === execution.sessionId);
      const joinedRole = joined ? task.selectedRoles.find((role) => role.roleId === joined.payload.roleId) ?? joined.payload as Partial<TaskRoleTemplate> : null;
      const recordedRole = task.timeline.find((event) => event.executionId === execution.sessionId && readObjectRecord(event.payload.role))?.payload.role as TaskRoleTemplate | undefined;
      const catalog = readTaskRoleSnapshot(JSON.stringify(task.timeline.find((event) => event.type === 'auto_task_created')?.payload.roles ?? []));
      const legacyRole = execution.role === 'planner' ? catalog.find((role) => role.kind === 'boss')
        : catalog.find((role) => role.kind === 'solo' && role.provider === execution.provider && role.model === execution.model);
      const authorRole = recordedRole ?? (workItem ? task.selectedRoles.find((role) => role.roleId === workItem.roleId) : joinedRole ?? legacyRole ?? leadRole(task.selectedRoles));
      const credentialKind = readExecutionCredentialKind(execution);
      let stage: 'planning' | 'review' | 'validation' | null = execution.role === 'planner' ? 'planning' : execution.role === 'reviewer' ? 'review' : execution.role === 'validator' ? 'validation' : null;
      let lastUserTime = Number.NEGATIVE_INFINITY;
      return messages.sort((a, b) => (Date.parse(a.timestamp) || 0) - (Date.parse(b.timestamp) || 0)).flatMap((message): TaskHistoryMessage[] => {
        const content = message.content ?? '';
        if (message.role === 'user') {
          lastUserTime = Date.parse(message.timestamp) || 0;
          stage = content.trim().startsWith('===== 任务 =====') && content.includes('===== 指令 =====') ? 'planning'
            : content.trim().startsWith('===== 员工交付汇总 =====') ? 'review'
              : content.trim().startsWith('===== 整合验证 =====') || isLegacyIntegrationValidationPrompt(content) ? 'validation' : null;
          if (message.kind === 'text' && isInternalTaskPrompt(content)) return [];
        }
        // A live turn can precede its native user row. Timeline start events
        // supply its known protocol context; a later human turn clears it.
        const event = [...task.timeline].reverse().find((entry) => {
          const time = Date.parse(entry.createdAt.endsWith('Z') ? entry.createdAt : `${entry.createdAt.replace(' ', 'T')}Z`);
          return entry.executionId === execution.sessionId && ['auto_configuration_started', 'work_planning_started', 'integration_started', 'integration_verifying', 'user_message'].includes(entry.type) && time > lastUserTime && time <= Date.parse(message.timestamp);
        });
        if (event) stage = event.type === 'user_message' ? null : event.type === 'integration_started' ? 'review' : event.type === 'integration_verifying' ? 'validation' : 'planning';
        let projection: ReturnType<typeof projectTaskHistoryProtocol> | null = null;
        if (message.kind === 'text' && message.role === 'assistant' && stage) {
          const record = readTaskHistoryProtocol(content);
          if (record && (stage === 'review' ? Array.isArray(record.approvedWorkItems) : stage === 'validation' ? Array.isArray(record.tests) && ['passed', 'failed'].includes(String(record.status)) : Array.isArray(record.workItems) || ['solo', 'team'].includes(String(record.mode)))) {
            projection = projectTaskHistoryProtocol(record, task, stage === 'review' ? '负责人验收' : '负责人评估');
            if (projection.stage === 'planning') planningExecutions.add(execution.sessionId);
          } else if (/^(?:[\[{]|```(?:json)?\s*[\[{])/.test(content.trim())) {
            // Only known system planning/review turns suppress partial JSON.
            // Ordinary assistant code and user-requested JSON stay unchanged.
            return [];
          }
        }
        return [{ ...message, timestamp: taskTimestamp(message.timestamp), ...executionSettings(execution, task.timeline, message.timestamp), ...(projection ? { content: projection.content, ...(projection.delegations ? { delegations: projection.delegations } : {}) } : {}), ...(message.role === 'assistant' ? { credentialKind } : {}), executionId: execution.sessionId, provider: execution.provider, roleInTask: execution.role ?? 'main', workItemId: workItem?.workItemId ?? null, authorRoleId: authorRole?.roleId ?? null, authorAnimalId: authorRole?.animalId ?? 'cat', authorNote: authorRole?.note ?? '', authorName: authorRole?.name ?? workItem?.title ?? (execution.isPrimary ? leadRole(task.selectedRoles)?.name ?? 'Boss' : execution.role === 'planner' ? '任务规划' : execution.title) }];
      });
    }));
    const messages = groups.flat().sort((a, b) => (Date.parse(a.timestamp) || 0) - (Date.parse(b.timestamp) || 0));
    // Recover one persisted planning result when its native transcript is
    // missing. Completion records carry facts, not an assessment we can invent.
    const planned = [...task.timeline].reverse().find((event) => ['auto_configuration_waiting', 'auto_configuration_completed', 'work_plan_created'].includes(event.type));
    if (planned) {
      const savedPlan = typeof planned.payload.planText === 'string' ? planned : [...task.timeline].reverse().find((event) => event.eventId < planned.eventId && event.type === 'auto_configuration_waiting' && event.payload.mode === planned.payload.mode && typeof event.payload.planText === 'string');
      const original = savedPlan && typeof savedPlan.payload.planText === 'string' ? readTaskHistoryProtocol(savedPlan.payload.planText) : null;
      const start = [...task.timeline].reverse().find((event) => event.eventId < planned.eventId && ['auto_configuration_started', 'work_planning_started'].includes(event.type));
      const planner = executions.find((execution) => execution.sessionId === (original ? savedPlan?.executionId : start?.executionId ?? planned.executionId)) ?? executions.find((execution) => execution.role === 'planner');
      if (planner && !planningExecutions.has(planner.sessionId)) {
        const roleIds = Array.isArray(planned.payload.roleIds) ? planned.payload.roleIds : [];
        const record = original ?? { mode: planned.payload.mode ?? 'team', roleId: roleIds[0], workItems: planned.payload.plannedNodes ?? task.workItems.map((item) => ({ roleId: item.roleId, title: item.title, goal: item.goal, workItemId: item.workItemId })) };
        const projection = projectTaskHistoryProtocol(record, task, original ? '历史负责人评估' : '历史分工记录');
        const boss = readTaskRoleSnapshot(JSON.stringify(task.timeline.find((event) => event.type === 'auto_task_created')?.payload.roles ?? [])).find((role) => role.kind === 'boss') ?? leadRole(task.selectedRoles);
        messages.push({ id: `office-task-plan-${original ? savedPlan!.eventId : planned.eventId}`, sessionId: planner.sessionId, executionId: planner.sessionId, kind: 'text', role: 'assistant', content: projection.content, delegations: projection.delegations, credentialKind: readExecutionCredentialKind(planner), ...executionSettings(planner, task.timeline, original ? savedPlan!.createdAt : planned.createdAt), timestamp: original ? savedPlan!.createdAt : planned.createdAt, provider: planner.provider, roleInTask: planner.role ?? 'main', workItemId: null, authorRoleId: boss?.roleId ?? null, authorAnimalId: boss?.animalId ?? 'cat', authorNote: boss?.note ?? '', authorName: boss?.name ?? '任务规划' });
      }
    }
    // Persisted office turns are the source of truth when a provider omits an
    // attachment or a detached prompt is hidden from its native transcript.
    const restored = new Set<string>();
    for (const event of task.timeline.filter((entry) => ['user_message', 'work_item_retried', 'message_queued'].includes(entry.type))) {
      if (event.type === 'message_queued' && task.timeline.some((entry) => ['user_message', 'work_item_retried'].includes(entry.type) && entry.payload.queuedEventId === event.eventId)) continue;
      const content = event.type === 'work_item_retried' ? event.payload.feedback : event.payload.content;
      if (typeof content !== 'string' || !content.trim()) continue;
      const workItem = event.workItemId ? task.workItems.find((item) => item.workItemId === event.workItemId) : null;
      const sessionId = event.executionId ?? workItem?.assigneeSessionId ?? task.primarySessionId;
      if (!sessionId || (executionId && sessionId !== executionId)) continue;
      const execution = task.executions.find((entry) => entry.sessionId === sessionId);
      const attachments = normalizeAttachmentDescriptors(event.payload.attachments);
      const media = { images: attachments.filter(isImageAttachmentDescriptor), files: attachments.filter((entry) => !isImageAttachmentDescriptor(entry)) };
      const queueOutcome = event.type === 'message_queued' ? task.timeline.find((entry) => ['message_queue_cancelled', 'message_queue_failed'].includes(entry.type) && entry.payload.queuedEventId === event.eventId)?.type ?? 'message_queued' : undefined;
      const native = messages.find((message) => !restored.has(message.id) && message.executionId === sessionId && message.role === 'user' && (message.content === content || message.content?.endsWith(`用户要求：${content}`)));
      if (native) {
        restored.add(native.id);
        // The runtime receives role instructions around the human input. Its
        // transcript keeps that prompt, while the office shows the actual ask.
        native.content = content;
        if (attachments.length) Object.assign(native, media);
        if (event.payload.mode === 'steer') native.text = 'message_steered';
      } else messages.push({ id: `office-task-event-${event.eventId}`, sessionId, executionId: sessionId, kind: 'text', role: 'user', content, ...(queueOutcome ? { text: queueOutcome } : event.payload.mode === 'steer' ? { text: 'message_steered' } : {}), timestamp: event.createdAt, provider: execution?.provider ?? task.provider ?? 'claude', roleInTask: execution?.role ?? 'main', workItemId: workItem?.workItemId ?? null, authorRoleId: null, authorAnimalId: 'cat', authorNote: '', authorName: '你', ...(execution ? executionSettings(execution, task.timeline, event.createdAt) : { model: null, effort: null, fastMode: null }), ...media });
    }
    const statusLabels: Record<string, string> = {
      auto_configuration_started: '正在评估目标并分配人员', work_planning_started: '正在规划并分配工作',
      work_item_started: '正在执行工作单', work_item_delivered: '已交付，等待负责人审查',
      work_item_failed: '执行失败，需要人工处理', work_item_accepted: '已验收工作单',
      work_item_changes_requested: '要求返工，需要人工处理', integration_reviewing: '正在审查员工交付',
      integration_merging: '正在整合已验收的交付', integration_verifying: '正在运行整合验证',
      integration_completed: '审查与验收已完成', integration_failed: '整合或验证失败，需要人工处理',
      integration_rework_required: '审查要求返工，等待处理', integration_cancelled: '已停止整合',
      work_plan_failed: '工作规划失败，需要人工处理', scheduler_paused: '调度已暂停，等待处理',
    };
    for (const event of task.timeline) {
      if (!statusLabels[event.type]) continue;
      const item = task.workItems.find((entry) => entry.workItemId === event.workItemId);
      const workerEvent = ['work_item_started', 'work_item_delivered', 'work_item_failed'].includes(event.type);
      const statusSessionId = event.executionId ?? (workerEvent ? item?.assigneeSessionId : task.primarySessionId) ?? task.primarySessionId;
      if (!statusSessionId || (executionId && statusSessionId !== executionId)) continue;
      const execution = executions.find((entry) => entry.sessionId === statusSessionId);
      const recorded = readObjectRecord(event.payload.role) as TaskRoleTemplate | null;
      const catalog = readTaskRoleSnapshot(JSON.stringify(task.timeline.find((entry) => entry.type === 'auto_task_created')?.payload.roles ?? []));
      const author = recorded ?? (workerEvent ? task.selectedRoles.find((role) => role.roleId === item?.roleId) : leadRole(task.selectedRoles) ?? catalog.find((role) => role.kind === 'boss'));
      messages.push({ id: `office-status-${event.eventId}`, sessionId: statusSessionId, executionId: statusSessionId, kind: 'status', role: 'assistant', text: event.type,
        content: `${statusLabels[event.type]}${item ? `：${item.title}` : ''}`, timestamp: taskTimestamp(event.createdAt),
        provider: execution?.provider ?? author?.provider ?? task.provider ?? 'claude', roleInTask: execution?.role ?? (workerEvent ? 'worker' : 'main'), workItemId: event.workItemId,
        authorRoleId: author?.roleId ?? null, authorAnimalId: author?.animalId ?? 'cat', authorNote: author?.note ?? '', authorName: author?.name ?? (workerEvent ? item?.title ?? '员工' : '负责人'),
        ...(execution ? executionSettings(execution, task.timeline, event.createdAt) : { model: null, effort: null, fastMode: null }) });
    }
    for (const event of task.timeline.filter((entry) => entry.type === 'employee_joined')) {
      const sessionId = event.executionId ?? task.primarySessionId;
      if (!sessionId || (executionId && executionId !== sessionId)) continue;
      const execution = task.executions.find((entry) => entry.sessionId === sessionId);
      const name = typeof event.payload.name === 'string' ? event.payload.name : '员工';
      messages.push({ id: `office-employee-joined-${event.eventId}`, sessionId, executionId: sessionId, kind: 'status', text: 'employee_joined', content: `${name}加入了工作`, timestamp: event.createdAt, provider: execution?.provider ?? task.provider ?? 'claude', roleInTask: execution?.role ?? 'worker', workItemId: event.workItemId, authorRoleId: typeof event.payload.roleId === 'string' ? event.payload.roleId : null, authorAnimalId: typeof event.payload.animalId === 'string' ? event.payload.animalId : 'cat', authorNote: '', authorName: name, ...(execution ? executionSettings(execution, task.timeline, event.createdAt) : { model: null, effort: null, fastMode: null }) });
    }
    // The goal is the user's actual ask. When the only user turns were
    // scaffolding prompts, surface it once at the top so the conversation stays
    // intelligible instead of starting with the assistant.
    const goal = task.goal && task.goal.trim() ? task.goal : null;
    const goalAttachments = normalizeAttachmentDescriptors(task.timeline.find((event) => event.type === 'task_created')?.payload.attachments);
    const existingGoal = messages.find((message) => message.kind === 'text' && message.role === 'user' && message.content === goal);
    if (existingGoal && goalAttachments.length) Object.assign(existingGoal, { images: goalAttachments.filter(isImageAttachmentDescriptor), files: goalAttachments.filter((entry) => !isImageAttachmentDescriptor(entry)) });
    if (goal && !existingGoal && (!messages.some((message) => message.kind === 'text' && message.role === 'user') || goalAttachments.length)) {
      const goalSessionId = task.primarySessionId ?? task.executions[0]?.sessionId ?? 'office-task';
      const earliest = messages.reduce((min, message) => Math.min(min, Date.parse(message.timestamp) || 0), Number.POSITIVE_INFINITY);
      messages.unshift({
        id: `office-task-goal-${taskId}`,
        sessionId: goalSessionId,
        kind: 'text' as const,
        role: 'user' as const,
        content: goal,
        images: goalAttachments.filter(isImageAttachmentDescriptor),
        files: goalAttachments.filter((entry) => !isImageAttachmentDescriptor(entry)),
        timestamp: Number.isFinite(earliest) ? new Date(earliest - 1000).toISOString() : new Date(0).toISOString(),
        executionId: goalSessionId,
        provider: task.provider ?? task.executions[0]?.provider ?? 'claude',
        roleInTask: 'main',
        workItemId: null,
        authorRoleId: null,
        authorAnimalId: 'cat',
        authorNote: '',
        authorName: '你',
        model: null, effort: null, fastMode: null,
      });
    }
    const completedEvent = [...task.timeline].reverse().find((entry) => entry.type === 'integration_completed');
    if (completedEvent) {
      const bossSessionId = task.primarySessionId ?? executions.find((e) => e.role === 'planner' || e.isPrimary)?.sessionId ?? executions[0]?.sessionId;
      if (bossSessionId && (!executionId || executionId === bossSessionId)) {
        const deliveryId = `office-task-delivery-${completedEvent.eventId}`;
        if (!messages.some((message) => message.id === deliveryId)) {
          const bossExecution = executions.find((entry) => entry.sessionId === bossSessionId);
          const catalog = readTaskRoleSnapshot(JSON.stringify(task.timeline.find((entry) => entry.type === 'auto_task_created')?.payload.roles ?? []));
          const bossRole = leadRole(task.selectedRoles) ?? catalog.find((role) => role.kind === 'boss');
          const payload = (completedEvent.payload ?? {}) as {
            deliverySummary?: string;
            summary?: string;
            status?: string;
            tests?: Array<{ command: string; result: string }>;
          };
          const summaryInput = {
            goal: task.goal,
            title: task.title,
            workItems: task.workItems.map((item) => {
              const role = task.selectedRoles.find((r) => r.roleId === item.roleId);
              return {
                workItemId: item.workItemId,
                roleId: item.roleId,
                title: item.title,
                goal: item.goal,
                status: item.status,
                roleName: role?.name ?? null,
                delivery: item.delivery,
              };
            }),
            report: payload,
          };
          const content = typeof payload.deliverySummary === 'string' && payload.deliverySummary.trim()
            ? payload.deliverySummary.trim()
            : buildTaskDeliverySummary(summaryInput);
          messages.push({
            id: deliveryId,
            sessionId: bossSessionId,
            executionId: bossSessionId,
            kind: 'text',
            role: 'assistant',
            content,
            deliverySummary: buildTaskDeliverySummaryView(summaryInput),
            timestamp: taskTimestamp(completedEvent.createdAt),
            provider: bossExecution?.provider ?? bossRole?.provider ?? task.provider ?? 'claude',
            roleInTask: bossExecution?.role ?? 'main',
            workItemId: null,
            authorRoleId: bossRole?.roleId ?? null,
            authorAnimalId: bossRole?.animalId ?? 'cat',
            authorNote: bossRole?.note ?? '',
            authorName: bossRole?.name ?? '负责人',
            ...(bossExecution ? executionSettings(bossExecution, task.timeline, completedEvent.createdAt) : { model: null, effort: null, fastMode: null }),
          });
        }
      }
    }
    messages.sort((a, b) => (Date.parse(a.timestamp) || 0) - (Date.parse(b.timestamp) || 0));
    return { messages, errors };
  },

  /** Sends a task instruction to its boss; explicitly addressed workers stay scoped. */
  async previewSwitch(taskId: string, provider: LLMProvider, workItemId?: string) {
    const view = this.getTaskView(taskId);
    const worker = workItemId ? view.workItems.find((item) => item.workItemId === workItemId) : null;
    if (workItemId && !worker) throw new AppError('工作单不属于当前任务。', { code: 'INVALID_TASK_WORK_ITEM', statusCode: 400 });
    const sessionId = worker ? worker.assigneeSessionId : view.primarySessionId;
    const history = sessionId ? await fetchHistory(sessionId, { limit: null }) : null;
    const recentLines = (history?.messages ?? []).map(formatTranscriptLine).filter((line): line is string => Boolean(line)).slice(-HANDOFF_RECENT_LINE_COUNT);
    const summary = buildHandoffSummary({
      title: worker?.title ?? view.title,
      goal: worker?.goal ?? goalWithLeadRole(view.goal, view.selectedRoles),
      fromProvider: worker?.provider ?? view.provider,
      toProvider: provider,
      gitState: await readGitState(worker?.worktreePath ?? view.projectPath),
      recentLines,
      previousSummary: worker?.delivery?.summary ?? view.latestHandoff?.summary ?? null,
    });
    return { summary, revision: view.revision, sourceSessionId: sessionId, targetProvider: provider, workItemId: workItemId ?? null, requiresStop: worker?.isRunning ?? view.bossStatus !== 'idle' };
  },

  /** Sends a task instruction to its boss; worker feedback uses managed rework. */
  async sendMessage(taskId: string, input: TaskMessageInput, runtime: ProviderRuntimeGateway): Promise<TaskMessageResult> {
    if (input.decisionEventId !== undefined) {
      if (!Number.isSafeInteger(input.decisionEventId) || input.decisionEventId <= 0) throw new AppError('decisionEventId must be a positive integer.', { code: 'INVALID_TASK_DECISION', statusCode: 400 });
      scheduler.getPendingDecision(taskId, input.decisionEventId);
      // A decision answers the existing plan, even if the client's automatic-assignment toggle is on.
      input = { ...input, autoAssignRoles: false };
    }
    const normalized = normalizeTaskMessageInput(input);
    const cleanContent = normalized.cleanContent;
    const attachments = normalized.attachments;
    let task = this.getTaskView(taskId);
    if (task.status === 'archived') throw new AppError('请先恢复归档任务。', { code: 'TASK_ARCHIVED', statusCode: 409 });
    // A client choice is persisted before any dispatch so worker turns inherit it.
    if (normalized.permissionMode) tasksDb.setTaskPermissionMode(taskId, normalized.permissionMode);
    const worker = input.workItemId ? task.workItems.find((item) => item.workItemId === input.workItemId) : task.workItems.find((item) => item.assigneeSessionId === input.sessionId);
    if (input.workItemId && !worker) throw new AppError('工作单不属于当前任务。', { code: 'INVALID_TASK_WORK_ITEM', statusCode: 400 });
    let targetSessionId = input.decisionEventId !== undefined
      ? task.primarySessionId
      : (worker?.assigneeSessionId ?? input.sessionId ?? task.primarySessionId);
    if (input.decisionEventId !== undefined && worker) {
      throw new AppError('待决策问题必须回复给当前负责人。', { code: 'INVALID_TASK_DECISION', statusCode: 400 });
    }
    let target = task.executions.find((entry) => entry.sessionId === targetSessionId);
    if (!target && !worker && task.primarySessionId) {
      const primarySession = sessionsDb.getSessionById(task.primarySessionId);
      if (primarySession) {
        tasksDb.assignSessionToTask(task.primarySessionId, taskId, primarySession.role || 'main');
        if (primarySession.isArchived) sessionsDb.updateSessionIsArchived(task.primarySessionId, false);
        task = this.getTaskView(taskId);
        target = task.executions.find((entry) => entry.sessionId === task.primarySessionId);
        targetSessionId = task.primarySessionId;
      }
    }
    if (!worker && input.decisionEventId === undefined && input.sessionId && input.sessionId !== task.primarySessionId) {
      throw new AppError('请向当前主 Agent 发送要求。', { code: 'TASK_EXECUTION_INACTIVE', statusCode: 409 });
    }
    if (!worker && !target) {
      throw new AppError('当前主 Agent 会话不可用，请稍后重试。', { code: 'TASK_EXECUTION_INACTIVE', statusCode: 409 });
    }
    const queueMessage = (reason: Pick<TaskMessageResult, 'queueReason' | 'blockedBy'> = {}): TaskMessageResult => {
      if (task.status === 'completed') tasksDb.setTaskStatus(taskId, 'active');
      // `queuedAt` drives the UI's wait notice; a command stuck behind a hung
      // session can then be released manually instead of waiting indefinitely.
      tasksDb.recordEvent({ taskId, executionId: targetSessionId, workItemId: worker?.workItemId, type: 'message_queued', payload: { content: cleanContent, attachments, userId: input.userId, sessionId: input.sessionId ?? null, mode: input.mode, autoAssignRoles: input.autoAssignRoles === true, ...(input.decisionEventId !== undefined ? { decisionEventId: input.decisionEventId } : {}), envelope: normalized.envelope, queuedAt: new Date().toISOString(), ...reason } });
      void this.dispatchQueuedMessages(runtime);
      return { started: false, queued: true, ...reason };
    };
    const busy = worker ? worker.isRunning : Boolean(sendingProjects.has(task.projectPath ?? taskId) || scheduler.isTaskBusy(taskId) || task.bossStatus !== 'idle' || (input.autoAssignRoles && task.workItems.some((item) => item.isRunning)));
    if (input.mode === 'queue' || (input.mode === 'steer' && busy) || (input.decisionEventId !== undefined && busy)) {
      if (input.mode === 'steer' && input.decisionEventId === undefined && !input.autoAssignRoles && !attachments.length && target && targetSessionId && runtime.steer && await runtime.steer(target.provider, targetSessionId, cleanContent).catch(() => false)) {
        tasksDb.recordEvent({ taskId, executionId: targetSessionId, workItemId: worker?.workItemId, type: 'user_message', payload: { content: cleanContent, attachments, mode: 'steer', envelope: normalized.envelope } });
        return { started: true, steered: true };
      }
      return queueMessage();
    }
    if (worker) {
      if (worker.isRunning) throw new AppError('员工仍在执行，请发送引导或排队消息。', { code: 'WORK_ITEM_STILL_RUNNING', statusCode: 409 });
      await scheduler.retryWorkItem(worker.workItemId, { feedback: cleanContent, attachments, queuedEventId: input.queuedEventId });
      return { started: true };
    }
    if (busy) throw new AppError('Agent 正在执行，请发送引导或排队消息。', { code: 'TASK_AGENT_BUSY', statusCode: 409 });
    const projectKey = task.projectPath ?? taskId;
    if (sendingProjects.has(projectKey)) throw new AppError('项目已有指令正在执行，请等待完成。', { code: 'TASK_AGENT_BUSY', statusCode: 409 });
    const dispatchOwner = Symbol(taskId);
    sendingProjects.set(projectKey, dispatchOwner);
    const releaseProject = () => { if (sendingProjects.get(projectKey) === dispatchOwner) sendingProjects.delete(projectKey); };
    let dispatched = false;
    try {
    if (task.status === 'archived') throw new AppError('请先恢复归档任务。', { code: 'TASK_ARCHIVED', statusCode: 409 });
    let sessionId = input.decisionEventId !== undefined ? task.primarySessionId : (input.sessionId ?? task.primarySessionId);
    let execution = task.executions.find((entry) => entry.sessionId === sessionId);
    if (!execution || !sessionId) throw new AppError('Execution is not part of this task.', { code: 'INVALID_TASK_EXECUTION', statusCode: 400 });
    if (execution.role === 'worker') throw new AppError('员工执行由工作单管理，请使用返工操作提交要求。', { code: 'WORKER_MESSAGE_REQUIRES_REWORK', statusCode: 409 });
    if (sessionId !== task.primarySessionId) throw new AppError('请向当前主 Agent 发送要求。', { code: 'TASK_EXECUTION_INACTIVE', statusCode: 409 });
    if (switchingTasks.has(taskId)) throw new AppError('任务正在交接，请稍候。', { code: 'TASK_SWITCH_IN_PROGRESS', statusCode: 409 });
    if (task.projectPath && scheduler.isProjectMerging(task.projectPath)) throw new AppError('项目正在整合，请稍候。', { code: 'PROJECT_MERGE_BUSY', statusCode: 409 });
    // Workers that share the main checkout are read-only; writers have isolated
    // worktrees. They must not block a separate instruction to the idle boss.
    const related = sessionsDb.getAllSessions().filter((session) => session.project_path === task.projectPath && session.role !== 'worker');
    const blockers = [];
    for (const session of related) {
      if (chatRunRegistry.isProcessing(session.session_id) || isExternalSessionBusy(session.session_id) || await sessionsService.isExternalCodexSessionRunning(session.session_id)) blockers.push(session);
    }
    if (blockers.length && !input.force) {
      // Keep the shared checkout protected, but accept a new command durably
      // while another session owns it. Queue retries must never enqueue again.
      if (input.queuedEventId !== undefined || blockers.some((session) => session.session_id === sessionId)) throw new AppError('项目工作区仍有 Agent 执行，请先停止或等待完成。', { code: 'TASK_AGENT_BUSY', statusCode: 409 });
      return queueMessage({ queueReason: 'project_busy', blockedBy: blockers.filter((session) => credentialProfilesService.canAccessSession(input.userId, session.session_id)).map((session) => ({ sessionId: session.session_id, title: session.custom_name?.trim() || session.session_id, provider: session.provider as LLMProvider })) });
    }
    const catalog = this.listRoles(input.userId);
    const originalLead = leadRole(task.selectedRoles);
    const currentRole = input.autoAssignRoles ? catalog.find((role) => role.builtin && role.kind === 'boss') : catalog.find((role) => role.roleId === originalLead?.roleId);
    if (currentRole) {
      await refreshLeadExecution(task, input.userId, { ...currentRole, kind: input.autoAssignRoles ? 'boss' : originalLead?.kind ?? currentRole.kind }, runtime);
      task = this.getTaskView(taskId);
      sessionId = task.primarySessionId;
      execution = task.executions.find((entry) => entry.sessionId === sessionId);
      if (!sessionId || !execution) throw new AppError('任务执行会话不存在。', { code: 'INVALID_TASK_EXECUTION', statusCode: 400 });
    }
    if (switchingTasks.has(taskId) || this.getTaskView(taskId).primarySessionId !== sessionId) throw new AppError('任务 Agent 已切换，请刷新后重试。', { code: 'TASK_SWITCH_IN_PROGRESS', statusCode: 409 });
    if (!runtime.hasRuntime(execution.provider)) throw new AppError('Agent 不可用。', { code: 'TASK_PROVIDER_UNAVAILABLE', statusCode: 409 });
    if (task.status === 'completed') tasksDb.setTaskStatus(taskId, 'active');
    if (input.decisionEventId !== undefined) scheduler.getPendingDecision(taskId, input.decisionEventId);
    const messageEventId = tasksDb.recordEvent({ taskId, executionId: sessionId, type: 'user_message', payload: { content: cleanContent, attachments, autoAssignRoles: input.autoAssignRoles === true, queuedEventId: input.queuedEventId ?? null, ...(input.decisionEventId !== undefined ? { decisionEventId: input.decisionEventId } : {}), intent: normalized.intent, envelope: normalized.envelope } });
    if (input.decisionEventId !== undefined) return scheduler.resolveDecision(taskId, { decisionEventId: input.decisionEventId, userId: input.userId, content: cleanContent, options: { attachments, permissionMode: readTaskPermissionMode(tasksDb.getTaskById(taskId)?.permission_mode) ?? DEFAULT_TASK_PERMISSION_MODE, ...(execution.model ? { model: execution.model } : {}), ...(execution.effort ? { effort: execution.effort } : {}) } });
    if (input.autoAssignRoles) {
      tasksDb.recordEvent({ taskId, type: 'auto_task_created', payload: { roles: catalog, followup: true, goal: cleanContent, attachments } });
      const result = scheduler.planTaskWorkItems(taskId, { userId: input.userId, goal: cleanContent, automaticRoles: catalog, followup: true, attachments });
      return result;
    }
    const lead = leadRole(task.selectedRoles);
    const includeRole = lead && !task.timeline.some((event) => event.type === 'role_context_sent' && event.executionId === sessionId);
    // Requirements are re-resolved on every message so edits take effect without a restart.
    const requirementBlock = lead ? formatRequirements(this.requirementsForRun(input.userId, lead.roleId, task.projectId ?? null)) : '';
    const handoff = task.timeline.find((event) => event.type === 'role_agent_updated' && event.executionId === sessionId)?.payload.summary;
    const context = typeof handoff === 'string' && includeRole ? `${handoff}\n\n` : '';
    const cleanGoal = stripCollaborationPrefix(task.goal) ?? '';
    const content = `${context}${includeRole ? `你在本任务中的角色是“${lead.name}”。职责：${lead.responsibility}\n任务目标：${cleanGoal}${requirementBlock}\n\n用户要求：${cleanContent}` : `${requirementBlock ? `${requirementBlock}\n\n` : ''}${cleanContent}`}`;
    if (includeRole) tasksDb.recordEvent({ taskId, executionId: sessionId, type: 'role_context_sent', payload: { roleId: lead.roleId } });
    // Role snapshots describe the original setup; a switched or resumed execution owns its model and tuning.
    const originalRoleExecution = task.timeline.some((event) => ['task_created', 'auto_configuration_completed', 'role_agent_updated'].includes(event.type) && event.executionId === sessionId)
      && !task.timeline.some((event) => event.type === 'agent_switch' && event.executionId === sessionId);
    const options = {
      attachments,
      permissionMode: readTaskPermissionMode(tasksDb.getTaskById(taskId)?.permission_mode) ?? DEFAULT_TASK_PERMISSION_MODE,
      ...(execution.model ? { model: execution.model } : {}),
      ...(execution.effort ? { effort: execution.effort } : {}),
      ...(originalRoleExecution && execution.provider === 'codex' && lead?.fastMode ? { fastMode: true } : {}),
    };
    dispatched = true;
    const recordOutcome = (type: string, payload: Record<string, unknown>) => {
      const current = tasksDb.getTaskById(taskId);
      if (!current || current.primary_session_id !== sessionId || tasksDb.listEvents(taskId).some((event) => event.event_id > messageEventId && (event.type === 'agent_switch' || event.type === 'scheduler_paused' || (event.type === 'execution_stop_requested' && event.execution_id === sessionId)))) return;
      tasksDb.recordEvent({ taskId, executionId: sessionId, type, payload });
    };
    void runDetachedChatTurn({ sessionId, userId: input.userId, content, options, resumable: false }, { runtime }).then((result) => recordOutcome(result.error || !result.started ? 'execution_failed' : 'execution_completed', result)).catch((error: unknown) => recordOutcome('execution_failed', { error: String(error) })).finally(() => { releaseProject(); void this.dispatchQueuedMessages(runtime); });
    return { started: true };
    } finally { if (!dispatched) releaseProject(); }
  },

  /** Worker HTTP rework shares the same queue/steer guarantees as boss messages. */
  async sendWorkItemMessage(workItemId: string, input: Omit<TaskMessageInput, 'workItemId'>, runtime: ProviderRuntimeGateway): Promise<TaskMessageResult> {
    const worker = scheduler.getWorkItem(workItemId);
    return this.sendMessage(worker.taskId, { ...input, workItemId }, runtime);
  },

  /** Replays only unsent office commands; accepted executions are never re-dispatched after restart. */
  async dispatchQueuedMessages(runtime: ProviderRuntimeGateway): Promise<number> {
    if (drainingQueue) return 0;
    drainingQueue = true;
    let sent = 0;
    try {
      for (const task of tasksDb.listTasks({ origin: 'office' })) {
        if (task.status !== 'active' || scheduler.isTaskBusy(task.task_id)) continue;
        const events = tasksDb.listEvents(task.task_id);
        const consumed = new Set(events.filter((event) => ['message_dequeued', 'message_queue_failed', 'message_queue_cancelled', 'user_message', 'work_item_retried'].includes(event.type)).map((event) => (JSON.parse(event.payload) as { queuedEventId?: number }).queuedEventId));
        for (const event of events.filter((entry) => entry.type === 'message_queued' && !consumed.has(entry.event_id))) {
          const payload = JSON.parse(event.payload) as TaskMessageInput;
          const worker = event.work_item_id ? scheduler.getWorkItem(event.work_item_id) : null;
          // Startup recovery leaves interrupted workers for human review. Queueing is not permission to replay them.
          if (worker && (worker.isRunning || worker.status === 'interrupted')) continue;
          if (!worker && (sendingProjects.has(task.project_path ?? task.task_id) || this.getTaskView(task.task_id).bossStatus !== 'idle' || (payload.autoAssignRoles && scheduler.listWorkItems(task.task_id).some((item) => item.isRunning)))) break;
          try {
            const result = await this.sendMessage(task.task_id, { ...payload, sessionId: payload.sessionId ?? undefined, workItemId: event.work_item_id ?? undefined, mode: 'send', queuedEventId: event.event_id }, runtime);
            if (result.started) {
              tasksDb.recordEvent({ taskId: task.task_id, workItemId: event.work_item_id, type: 'message_dequeued', payload: { queuedEventId: event.event_id } });
              sent += 1;
            }
          } catch (error) {
            if (error instanceof AppError && ['TASK_AGENT_BUSY', 'PROJECT_MERGE_BUSY', 'TASK_SWITCH_IN_PROGRESS', 'WORK_ITEM_STILL_RUNNING'].includes(error.code ?? '')) break;
            tasksDb.recordEvent({ taskId: task.task_id, workItemId: event.work_item_id, type: 'message_queue_failed', payload: { queuedEventId: event.event_id, error: error instanceof Error ? error.message : String(error) } });
          }
          // At most one command per task in a pass; subsequent commands wait for its managed outcome.
          break;
        }
      }
      return sent;
    } finally { drainingQueue = false; }
  },

  /**
   * Dispatches an office command that is queued behind another session in the
   * same project, even though that session still reports as running.
   *
   * The queue protects the shared checkout, but a session that hangs for hours
   * (a stalled network, an unreachable provider) must not trap the user's
   * command forever. The office UI exposes this as an explicit "立即执行"
   * action once a command has waited long enough, so the user knowingly
   * accepts the checkout-contention risk.
   */
  async releaseQueuedMessage(taskId: string, userId: number, runtime: ProviderRuntimeGateway, queuedEventId?: number): Promise<TaskMessageResult> {
    const task = this.getTaskView(taskId);
    if (task.status === 'archived') throw new AppError('请先恢复归档任务。', { code: 'TASK_ARCHIVED', statusCode: 409 });
    if (scheduler.isTaskBusy(taskId) || task.bossStatus !== 'idle') throw new AppError('Agent 正在执行，请等待当前回合完成。', { code: 'TASK_AGENT_BUSY', statusCode: 409 });
    if (drainingQueue) throw new AppError('正在处理排队消息，请稍后重试。', { code: 'QUEUE_BUSY', statusCode: 409 });
    const events = tasksDb.listEvents(taskId);
    const consumed = new Set(events.filter((event) => ['message_dequeued', 'message_queue_failed', 'message_queue_cancelled', 'user_message', 'work_item_retried'].includes(event.type)).map((event) => (JSON.parse(event.payload) as { queuedEventId?: number }).queuedEventId));
    const queued = events.find((event) => event.type === 'message_queued'
      && !consumed.has(event.event_id)
      && (queuedEventId === undefined || event.event_id === queuedEventId));
    if (!queued) throw new AppError('排队消息已处理或不存在。', { code: 'QUEUE_MESSAGE_NOT_FOUND', statusCode: 404 });
    const payload = JSON.parse(queued.payload) as TaskMessageInput;
    const worker = queued.work_item_id ? scheduler.getWorkItem(queued.work_item_id) : null;
    if (worker && (worker.isRunning || worker.status === 'interrupted')) throw new AppError('员工仍在执行或已中断，请先处理该工作单。', { code: 'WORK_ITEM_STILL_RUNNING', statusCode: 409 });
    drainingQueue = true;
    try {
      if (worker) {
        await scheduler.retryWorkItem(worker.workItemId, { feedback: payload.content, attachments: payload.attachments, queuedEventId: queued.event_id });
      } else {
        await this.sendMessage(taskId, { ...payload, sessionId: payload.sessionId ?? undefined, userId, mode: 'send', queuedEventId: queued.event_id, force: true }, runtime);
      }
      tasksDb.recordEvent({ taskId, workItemId: queued.work_item_id, type: 'message_dequeued', payload: { queuedEventId: queued.event_id } });
      return { started: true };
    } catch (error) {
      tasksDb.recordEvent({ taskId, workItemId: queued.work_item_id, type: 'message_queue_failed', payload: { queuedEventId: queued.event_id, error: error instanceof Error ? error.message : String(error) } });
      throw error;
    } finally { drainingQueue = false; }
  },

  /** Adds externally owned Codex state without treating a second app-server as its owner. */
  async readTaskView(taskId: string): Promise<TaskView> {
    const view = this.getTaskView(taskId);
    if (view.primarySessionId && view.provider === 'codex' && view.bossStatus === 'idle' && await sessionsService.isExternalCodexSessionRunning(view.primarySessionId)) {
      view.bossStatus = 'running';
      view.isRunning = true;
      const primary = view.executions.find((execution) => execution.isPrimary);
      if (primary) primary.status = 'running';
      view.pipeline = buildTaskPipeline({ ...view, isPlanning: scheduler.isPlanning(taskId), roles: view.selectedRoles, isRunning: true });
      if (view.autoConfiguration && view.autoConfiguration.status === 'paused') view.autoConfiguration.status = 'running';
    }
    return view;
  },

  /** HTTP clients need native activity detection in addition to remotely answerable approvals. */
  async readApprovalView(taskId: string, runtime: ProviderRuntimeGateway) {
    const view = this.getApprovals(taskId, runtime);
    const executions = this.getTaskView(taskId).executions;
    const external = await Promise.all(executions.filter((execution) => execution.provider === 'codex' && !chatRunRegistry.isProcessing(execution.sessionId)).map(async (execution) => await sessionsService.isExternalCodexSessionRunning(execution.sessionId) ? execution.sessionId : null));
    return { ...view, externalExecutions: [...new Set([...view.externalExecutions, ...external.filter((id): id is string => Boolean(id))])] };
  },

  /** Pauses scheduling and stops the boss and each worker independently. */
  async stopTask(taskId: string, runtime: ProviderRuntimeGateway, sessionId?: string): Promise<TaskView> {
    const task = this.getTaskView(taskId);
    const managedMainBusy = task.primarySessionId && (!sessionId || sessionId === task.primarySessionId) && scheduler.isMainBusy(taskId);
    if (!sessionId) tasksDb.recordEvent({ taskId, type: 'scheduler_paused', payload: {} });
    if (sessionId && !task.executions.some((execution) => execution.sessionId === sessionId)) throw new AppError('Execution is not part of task.', { code: 'INVALID_TASK_EXECUTION', statusCode: 400 });
    for (const event of task.timeline.filter((entry) => entry.type === 'message_queued' && (!sessionId || entry.executionId === sessionId))) {
      if (!task.timeline.some((entry) => ['message_dequeued', 'message_queue_cancelled', 'message_queue_failed', 'user_message', 'work_item_retried'].includes(entry.type) && entry.payload.queuedEventId === event.eventId)) tasksDb.recordEvent({ taskId, executionId: event.executionId, workItemId: event.workItemId, type: 'message_queue_cancelled', payload: { queuedEventId: event.eventId } });
    }
    // Planning and integration can be awaiting history/target/workspace I/O
    // with no native run registered. Cancel their next transition immediately.
    if (managedMainBusy) tasksDb.recordEvent({ taskId, executionId: task.primarySessionId, type: 'execution_stop_requested', payload: {} });
    const results = await Promise.allSettled(task.workItems.filter((item) => (item.isRunning || item.status === 'running') && (!sessionId || item.assigneeSessionId === sessionId)).map((item) => scheduler.stopWorkItem(item.workItemId)));
    if (task.primarySessionId && task.provider && (!sessionId || sessionId === task.primarySessionId) && (chatRunRegistry.isProcessing(task.primarySessionId) || isExternalSessionBusy(task.primarySessionId) || await sessionsService.isExternalCodexSessionRunning(task.primarySessionId))) {
      const stopped = await runtime.abort(task.provider, task.primarySessionId);
      if (!stopped) throw new AppError('Boss 停止未确认，请稍后重试。', { code: 'TASK_STOP_FAILED', statusCode: 409 });
      if (!managedMainBusy) tasksDb.recordEvent({ taskId, executionId: task.primarySessionId, type: 'execution_stop_requested', payload: {} });
      chatRunRegistry.completeRun(task.primarySessionId, { exitCode: 1, aborted: true });
      // Native abort is confirmed; an old runtime promise can still settle
      // later. Its ownership guard must not keep or erase a newer send lock.
      sendingProjects.delete(task.projectPath ?? taskId);
    }
    if (results.some((result) => result.status === 'rejected')) throw new AppError('部分员工停止未确认，请重试。', { code: 'TASK_STOP_FAILED', statusCode: 409 });
    return this.getTaskView(taskId);
  },

  /** Lists approvals with the exact originating execution and current run. */
  getApprovals(taskId: string, runtime: ProviderRuntimeGateway) {
    const task = this.getTaskView(taskId);
    const approvals: Array<Record<string, unknown> & { executionId: string; provider: LLMProvider; workItemId: string | null; runId: string | null }> = task.executions.flatMap((execution) => runtime.getPendingApprovalsForSession(execution.sessionId).map((value) => ({ ...(value as Record<string, unknown>), executionId: execution.sessionId, provider: execution.provider, workItemId: task.workItems.find((item) => item.assigneeSessionId === execution.sessionId)?.workItemId ?? null, runId: getRun(execution.sessionId)?.startedAt.toString() ?? null })));
    return { approvals, externalExecutions: task.executions.filter((execution) => execution.provider === 'codex' && isExternalSessionBusy(execution.sessionId) && !chatRunRegistry.isProcessing(execution.sessionId)).map((execution) => execution.sessionId) };
  },

  /** Resolves only an approval that is still pending on the named execution/run. */
  resolveApproval(taskId: string, requestId: string, input: { executionId: string; runId?: string | null; allow: boolean; updatedInput?: unknown; message?: string; rememberEntry?: unknown }, runtime: ProviderRuntimeGateway) {
    const approval = this.getApprovals(taskId, runtime).approvals.find((entry) => entry.executionId === input.executionId && entry.requestId === requestId);
    if (!approval || (input.runId !== undefined && input.runId !== approval.runId)) throw new AppError('审批已过期，请刷新。', { code: 'TASK_APPROVAL_EXPIRED', statusCode: 409 });
    runtime.resolveToolApproval(requestId, input);
    tasksDb.recordEvent({ taskId, executionId: input.executionId, type: 'approval_sent', payload: { requestId, allow: input.allow } });
    return { sent: true };
  },
  /**
   * Returns the task a session belongs to, creating one if the session predates
   * the task migration or was created after it.
   *
   * New app sessions are not given a task at insert time (that would touch every
   * creation path); they are claimed lazily the first time the task layer sees
   * them, which keeps this feature additive and non-breaking.
   */
  ensureTaskForSession(sessionId: string): NonNullable<ReturnType<typeof tasksDb.getTaskById>> {
    const session = sessionsDb.getSessionById(sessionId);
    if (!session) {
      throw new AppError(`Session "${sessionId}" was not found.`, {
        code: 'SESSION_NOT_FOUND',
        statusCode: 404,
      });
    }

    if (session.task_id) {
      const existing = tasksDb.getTaskById(session.task_id);
      if (existing) {
        return existing;
      }
    }

    const taskId = randomUUID();
    const title = session.custom_name?.trim() || session.session_id;
    tasksDb.createTask({
      taskId,
      title,
      projectPath: session.project_path,
      primarySessionId: session.session_id,
      provider: session.provider,
    });
    tasksDb.assignSessionToTask(sessionId, taskId, session.role || 'main');
    tasksDb.recordEvent({
      taskId,
      executionId: session.session_id,
      type: 'task_created',
      payload: { title },
    });

    const created = tasksDb.getTaskById(taskId);
    if (!created) {
      throw new AppError('Failed to create a task for the session.', {
        code: 'TASK_CREATE_FAILED',
        statusCode: 500,
      });
    }
    return created;
  },

  /** Looks up a session's task without creating one. */
  findTaskForSession(sessionId: string): ReturnType<typeof tasksDb.getTaskById> {
    return tasksDb.getTaskBySessionId(sessionId);
  },

  /** All active tasks, newest activity first. */
  listTasks(options: { userId?: number; projectPath?: string; projectId?: string; status?: string } = {}): TaskView[] {
    const projectPath = options.projectId ? projectsDb.getProjectPathById(options.projectId) : options.projectPath;
    if (options.projectId && !projectPath) return [];
    return tasksDb.listTasks({ ...options, origin: 'office', projectPath: projectPath ?? undefined }).filter((task) => options.status === 'archived' || ((!task.project_path || !projectsDb.getProjectPath(task.project_path)?.isArchived) && (!task.primary_session_id || !sessionsDb.getSessionById(task.primary_session_id)?.isArchived))).map((task) => this.getTaskView(task.task_id));
  },

  /** The full task view: metadata, execution sessions and the unified timeline. */
  getTaskView(taskId: string): TaskView {
    const task = tasksDb.getTaskById(taskId);
    if (!task) {
      throw new AppError(`Task "${taskId}" was not found.`, {
        code: 'TASK_NOT_FOUND',
        statusCode: 404,
      });
    }

    let executions: TaskExecutionView[] = tasksDb.listExecutionSessions(taskId).map((execution) => ({
      sessionId: execution.session_id,
      credentialId: execution.open_code_server_id?.startsWith('credential:') ? execution.open_code_server_id.slice('credential:'.length) : null,
      openCodeServerId: execution.open_code_server_id,
      provider: execution.provider as LLMProvider,
      title: execution.custom_name?.trim() || execution.session_id,
      model: execution.model,
      effort: execution.effort,
      fastMode: null,
      role: execution.role,
      isPrimary: execution.session_id === task.primary_session_id,
      createdAt: execution.created_at,
      updatedAt: execution.updated_at,
    }));

    const hasPrimaryExecution = executions.some((entry) => entry.sessionId === task.primary_session_id);
    if (task.primary_session_id && !hasPrimaryExecution) {
      const primarySession = sessionsDb.getSessionById(task.primary_session_id);
      if (primarySession) {
        if (primarySession.task_id !== taskId || primarySession.isArchived) {
          tasksDb.assignSessionToTask(task.primary_session_id, taskId, primarySession.role || 'main');
          if (primarySession.isArchived) sessionsDb.updateSessionIsArchived(task.primary_session_id, false);
        }
        executions = tasksDb.listExecutionSessions(taskId).map((execution) => ({
          sessionId: execution.session_id,
          credentialId: execution.open_code_server_id?.startsWith('credential:') ? execution.open_code_server_id.slice('credential:'.length) : null,
          openCodeServerId: execution.open_code_server_id,
          provider: execution.provider as LLMProvider,
          title: execution.custom_name?.trim() || execution.session_id,
          model: execution.model,
          effort: execution.effort,
          fastMode: null,
          role: execution.role,
          isPrimary: execution.session_id === task.primary_session_id,
          createdAt: execution.created_at,
          updatedAt: execution.updated_at,
        }));
      } else {
        task.primary_session_id = null;
      }
    }

    if (!task.primary_session_id && executions.length > 0) {
      const latestHandoff = tasksDb.getLatestHandoff(taskId);
      const handoffTarget = latestHandoff ? executions.find((e) => e.sessionId === latestHandoff.to_session_id) : null;
      const fallback = handoffTarget
        ?? executions.find((entry) => entry.role === 'main' || entry.role === 'execution' || entry.role === 'planner')
        ?? executions.find((entry) => entry.role !== 'worker')
        ?? executions[0];
      if (fallback) {
        tasksDb.setTaskPrimary(taskId, fallback.sessionId, fallback.provider);
        task.primary_session_id = fallback.sessionId;
        task.provider = fallback.provider;
        for (const entry of executions) {
          entry.isPrimary = entry.sessionId === fallback.sessionId;
        }
      }
    }

    const pendingDecisionIds = scheduler.getPendingDecisionIds(taskId);
    const timeline: TaskTimelineEntry[] = tasksDb.listEvents(taskId).map((event) => ({
      eventId: event.event_id,
      sequence: event.event_id,
      type: event.type,
      executionId: event.execution_id,
      workItemId: event.work_item_id,
      createdAt: taskTimestamp(event.created_at),
      payload: { ...parseEventPayload(event.payload), ...(['integration_coordination_blocked', 'work_item_coordination_blocked'].includes(event.type) && !pendingDecisionIds.has(event.event_id) ? { superseded: true, requiresDecision: false } : {}) },
    }));

    const latest = tasksDb.getLatestHandoff(taskId);
    const project = task.project_path ? projectsDb.getProjectPath(task.project_path) : null;
    const sequence = timeline.at(-1)?.eventId ?? 0;
    const currentWorkItemIds = new Set(scheduler.listWorkItems(taskId, { currentPlanOnly: true }).map((item) => item.workItemId));
    const workItems = scheduler.listWorkItems(taskId).filter((item) => currentWorkItemIds.has(item.workItemId) || !['failed', 'pending'].includes(item.status));
    const mainRunning = Boolean(task.primary_session_id && (chatRunRegistry.isProcessing(task.primary_session_id) || isExternalSessionBusy(task.primary_session_id)));
    const isRunning = mainRunning || scheduler.isTaskBusy(taskId) || workItems.some((item) => item.isRunning);
    for (const execution of executions) {
      execution.fastMode = executionSettings(execution, timeline).fastMode;
      const managed = workItems.find((item) => item.assigneeSessionId === execution.sessionId);
      const run = getRun(execution.sessionId);
      const started = [...timeline].reverse().find((event) => event.executionId === execution.sessionId && event.payload.mode !== 'steer' && ['user_message', 'execution_started', 'auto_execution_started', 'auto_configuration_started', 'work_planning_started', 'integration_started', 'integration_reviewing', 'agent_switch'].includes(event.type));
      const finished = started && timeline.find((event) => event.eventId > started.eventId && (event.executionId === execution.sessionId || (execution.isPrimary && event.executionId === null && event.type.startsWith('integration_')) || (started.type === 'auto_configuration_started' && ['auto_configuration_completed', 'auto_configuration_waiting', 'auto_configuration_failed'].includes(event.type))) && ['execution_completed', 'execution_failed', 'auto_execution_completed', 'auto_execution_failed', 'auto_configuration_completed', 'auto_configuration_failed', 'auto_configuration_waiting', 'work_plan_created', 'work_plan_failed', 'integration_completed', 'integration_failed', 'execution_stop_requested'].includes(event.type));
      const externalBusy = isExternalSessionBusy(execution.sessionId);
      const transportFailure = finished?.type === 'integration_failed' && /fetch failed|network|ECONNRESET|ECONNREFUSED|ETIMEDOUT|UND_ERR_|monitoring.*disconnect/i.test(String(finished.payload.error ?? ''));
      execution.status = managed?.status ?? (chatRunRegistry.isProcessing(execution.sessionId) ? 'running' : externalBusy ? transportFailure ? 'monitoring_disconnected' : 'running' : finished?.type.endsWith('_failed') ? 'failed' : finished?.type === 'execution_stop_requested' ? 'interrupted' : finished ? 'completed' : 'idle');
      const parseTime = (value: string) => Date.parse(value.endsWith('Z') ? value : `${value.replace(' ', 'T')}Z`);
      Object.assign(execution, managed ? { startedAt: managed.startedAt, finishedAt: managed.finishedAt, elapsedMs: managed.elapsedMs }
        : run ? { startedAt: new Date(run.startedAt).toISOString(), finishedAt: run.completedAt ? new Date(run.completedAt).toISOString() : null, elapsedMs: Math.max(0, (run.completedAt ?? Date.now()) - run.startedAt) }
          : { startedAt: started?.createdAt ?? null, finishedAt: finished?.createdAt ?? null, elapsedMs: started ? Math.max(0, (finished ? parseTime(finished.createdAt) : Date.now()) - parseTime(started.createdAt)) : 0 });
    }

    return {
      taskId: task.task_id,
      title: task.title?.trim() || task.task_id,
      goal: readUserGoal(task.goal, timeline),
      projectPath: task.project_path,
      projectPaths: (() => {
        const autoEvent = timeline.find((e) => e.type === 'auto_task_created');
        const recorded = Array.isArray(autoEvent?.payload?.projectPaths)
          ? (autoEvent.payload.projectPaths as string[]).filter((p) => typeof p === 'string')
          : null;
        return recorded ?? (task.project_path ? [task.project_path] : []);
      })(),
      projectId: project?.project_id ?? null,
      projectName: project?.custom_project_name ?? null,
      bossStatus: task.primary_session_id && (chatRunRegistry.isProcessing(task.primary_session_id) || isExternalSessionBusy(task.primary_session_id)) ? 'running' : 'idle',
      isRunning,
      revision: sequence,
      sequence,
      maxConcurrency: scheduler.getConcurrency(taskId),
      provider: (task.provider as LLMProvider | null) ?? null,
      status: task.status,
      /** Effective permission mode for this task; falls back to the office default. */
      permissionMode: readTaskPermissionMode(task.permission_mode) ?? DEFAULT_TASK_PERMISSION_MODE,
      primarySessionId: task.primary_session_id,
      createdAt: task.created_at,
      updatedAt: task.updated_at,
      executions,
      timeline,
      workItems,
      pipeline: buildTaskPipeline({ taskId, timeline, roles: readTaskRoleSnapshot(task.selected_roles), workItems, primarySessionId: task.primary_session_id, status: task.status, isPlanning: scheduler.isPlanning(taskId), isRunning: mainRunning || scheduler.isMainBusy(taskId) }),
      selectedRoles: readTaskRoleSnapshot(task.selected_roles),
      cost: scheduler.getTaskCost(taskId),
      autoConfiguration: (() => {
        if (!timeline.some((entry) => entry.type === 'auto_task_created')) return null;
        const last = [...timeline].reverse().find((entry) => ['auto_configuration_started', 'auto_configuration_completed', 'auto_configuration_failed', 'auto_configuration_waiting', 'auto_execution_started', 'auto_execution_failed', 'auto_execution_completed', 'scheduler_paused', 'scheduler_configured', 'integration_started', 'integration_completed', 'integration_failed', 'integration_cancelled', 'execution_stop_requested', 'user_message', 'execution_completed', 'execution_failed'].includes(entry.type));
        const configured = [...timeline].reverse().find((entry) => entry.type === 'auto_configuration_completed');
        const mode = (configured?.payload.mode as 'solo' | 'team' | undefined) ?? null;
        const phase = last?.type;
        const planning = phase === 'auto_configuration_started';
        const interrupted = planning && !scheduler.isPlanning(taskId) && !(task.primary_session_id && (chatRunRegistry.isProcessing(task.primary_session_id) || isExternalSessionBusy(task.primary_session_id)));
        const failedWorker = workItems.find((item) => item.status === 'failed');
        const stopped = ['scheduler_paused', 'execution_stop_requested', 'integration_cancelled'].includes(phase ?? '');
        const mainActive = Boolean(task.primary_session_id && (chatRunRegistry.isProcessing(task.primary_session_id) || isExternalSessionBusy(task.primary_session_id)));
        const workersActive = workItems.some((item) => item.isRunning || item.status === 'running');
        const transitionActive = scheduler.isMainBusy(taskId) && !stopped;
        const active = mainActive || workersActive || transitionActive;
        const teamIdle = mode === 'team' && !active;
        let status: NonNullable<TaskView['autoConfiguration']>['status'] = 'running';
        let error: string | null = null;
        if (active) {
          status = planning ? 'planning' : 'running';
        } else if (phase === 'auto_configuration_waiting') {
          status = 'needs_configuration';
          error = '分工已完成，请为所需角色手动选择 Agent 或 API Key 配置后继续。';
        } else if (interrupted || phase?.endsWith('_failed') || (teamIdle && failedWorker)) {
          status = 'failed';
          error = interrupted ? '自动规划已中断，请重试。' : phase?.endsWith('_failed') ? AUTOMATIC_ERROR_MESSAGES[String(last?.payload.error)] ?? String(last?.payload.error ?? '执行失败') : failedWorker?.delivery?.blockers ?? `${failedWorker?.title}执行失败，请重试或重新分配。`;
        } else if (stopped) {
          status = 'paused';
        } else if (task.status === 'completed' || phase === 'integration_completed' || phase === 'auto_execution_completed' || (phase === 'execution_completed' && mode !== 'team')) {
          status = 'completed';
        } else if (planning || !configured) {
          status = 'planning';
        } else if (teamIdle) {
          status = 'paused';
        }
        return { requiredRoleIds: phase === 'auto_configuration_waiting' ? last?.payload.roleIds as string[] : [], status, mode, error };
      })(),
      latestHandoff: latest
        ? {
            summary: latest.summary,
            fromProvider: (latest.from_provider as LLMProvider | null) ?? null,
            toProvider: latest.to_provider as LLMProvider,
            createdAt: latest.created_at,
          }
        : null,
    };
  },

  /**
   * Switches the task's main agent to `provider`.
   *
   * Server-authoritative by design: the client only says "switch to X". This
   * method refuses while the current agent is still running (a new agent must
   * never take over files the old one is still writing), builds a structured
   * handoff summary, resumes the task's existing session for that provider when
   * one is available, otherwise creates a new execution session in the same
   * task, records the switch on the unified timeline, and dispatches the handoff
   * as the target's next turn.
   */
  async switchTaskAgent(
    taskId: string,
    options: {
      provider: LLMProvider;
      model?: string;
      openCodeServerId?: string;
      credentialId?: string | null;
      userId?: number | null;
      requestId?: string;
      stopCurrent?: boolean;
      revision?: number;
    },
    runtime: ProviderRuntimeGateway,
  ): Promise<TaskSwitchResult> {
    if (options.requestId) {
      const previous = tasksDb.listEvents(taskId).find((event) => event.type === 'agent_switch' && parseEventPayload(event.payload).requestId === options.requestId);
      if (previous) return parseEventPayload(previous.payload).result as TaskSwitchResult;
    }
    if (switchingTasks.has(taskId)) throw new AppError('任务正在交接，请稍候。', { code: 'TASK_SWITCH_IN_PROGRESS', statusCode: 409 });
    switchingTasks.add(taskId);
    try {
    const task = tasksDb.getTaskById(taskId);
    if (!task) {
      throw new AppError(`Task "${taskId}" was not found.`, {
        code: 'TASK_NOT_FOUND',
        statusCode: 404,
      });
    }

    const provider = options.provider;
    if (task.status === 'archived') throw new AppError('请先恢复归档任务。', { code: 'TASK_ARCHIVED', statusCode: 409 });
    if (options.revision !== undefined && options.revision !== this.getTaskView(taskId).revision) throw new AppError('任务已更新，请刷新。', { code: 'TASK_REVISION_CONFLICT', statusCode: 409 });
    if (!runtime.hasRuntime(provider)) throw new AppError('目标 Agent 不可用。', { code: 'TASK_PROVIDER_UNAVAILABLE', statusCode: 409 });
    const target = await prepareTarget({ ...options, userId: options.userId ?? task.user_id ?? undefined, projectPath: task.project_path ?? undefined });
    if (tasksDb.getTaskById(taskId)?.primary_session_id !== task.primary_session_id) throw new AppError('主 Agent 已更新，请刷新后再交接。', { code: 'TASK_REVISION_CONFLICT', statusCode: 409 });
    options = { ...options, ...target };
    const sourceSessionId = task.primary_session_id;
    const sourceSession = sourceSessionId ? sessionsDb.getSessionById(sourceSessionId) : null;

    if (sourceSession?.provider === provider && !options.model && !options.openCodeServerId) {
      throw new AppError(`${PROVIDER_LABELS[provider]} 已经在这个任务中运行。`, {
        code: 'TASK_ALREADY_ON_PROVIDER',
        statusCode: 409,
      });
    }

    // A running source agent may still be writing files; switching now would let
    // two agents edit the same checkout. The user must stop or wait for it.
    // A run CloudCLI itself started is in the registry; a run started by the
    // OpenCode bridge or the Codex desktop/CLI is reported through the external
    // activity channels, so all three are checked.
    const sourceBusy = sourceSessionId
      ? chatRunRegistry.isProcessing(sourceSessionId)
        || isExternalSessionBusy(sourceSessionId)
        || scheduler.isMainBusy(taskId)
        || (await sessionsService.isExternalCodexSessionRunning(sourceSessionId))
      : false;
    if (sourceBusy && !options.stopCurrent) {
      throw new AppError('当前 Agent 仍在执行，请先停止或等待它完成再切换。', {
        code: 'TASK_SWITCH_SOURCE_RUNNING',
        statusCode: 409,
      });
    }
    if (sourceBusy && sourceSessionId && sourceSession?.provider) {
      if (tasksDb.getTaskById(taskId)?.primary_session_id !== sourceSessionId) throw new AppError('主 Agent 已更新，请刷新后再交接。', { code: 'TASK_REVISION_CONFLICT', statusCode: 409 });
      await this.stopTask(taskId, runtime, sourceSessionId).catch((error: unknown) => { throw new AppError('旧 Agent 停止未确认，无法交接。', { code: 'TASK_SWITCH_STOP_FAILED', statusCode: 409, details: error instanceof Error ? error.message : String(error) }); });
    }

    const projectPath = task.project_path ?? sourceSession?.project_path ?? '';
    if (!projectPath) {
      throw new AppError('这个任务没有可用的项目路径，无法切换。', {
        code: 'TASK_PROJECT_PATH_MISSING',
        statusCode: 409,
      });
    }

    // Resume the task's existing session for the target provider when it has
    // one; only start a fresh provider session when it does not.
    const candidate = tasksDb.findExecutionSessionByProvider(taskId, provider);
    const candidateSession = candidate ? sessionsDb.getSessionById(candidate.session_id) : null;
    const existingTarget = options.openCodeServerId && candidateSession?.open_code_server_id !== options.openCodeServerId ? null : candidate;
    if (existingTarget && chatRunRegistry.isProcessing(existingTarget.session_id)) {
      throw new AppError(`${PROVIDER_LABELS[provider]} 在该任务中的会话仍在执行。`, {
        code: 'TASK_SWITCH_TARGET_RUNNING',
        statusCode: 409,
      });
    }

    // Gather the structured handoff before creating anything, so a failure here
    // leaves the task exactly as it was.
    const history = sourceSessionId
      ? await fetchHistory(sourceSessionId, { limit: null }).catch((error: unknown) => { throw new AppError('无法读取当前会话历史，请恢复连接后重试。', { code: 'TASK_HANDOFF_HISTORY_FAILED', statusCode: 409, details: String(error) }); })
      : null;
    const recentLines = (history?.messages ?? [])
      .map((message) => formatTranscriptLine(message))
      .filter((line): line is string => Boolean(line))
      .slice(-HANDOFF_RECENT_LINE_COUNT);
    const gitState = await readGitState(projectPath || null);
    const previousHandoff = tasksDb.getLatestHandoff(taskId);
    const title = task.title?.trim() || sourceSession?.custom_name?.trim() || '未命名任务';
    const goal = this.getTaskView(taskId).goal?.trim() || recentLines.find((line) => line.startsWith('用户：'))?.slice(3) || null;

    const summary = buildHandoffSummary({
      title,
      goal: goalWithLeadRole(goal, readTaskRoleSnapshot(task.selected_roles)),
      fromProvider: (sourceSession?.provider as LLMProvider | undefined) ?? null,
      toProvider: provider,
      gitState,
      recentLines,
      previousSummary: previousHandoff?.summary ?? null,
    });

    let targetSessionId: string;
    let targetModel: string | undefined;
    let reused = false;
    let sessionName: string;

    if (existingTarget) {
      targetSessionId = existingTarget.session_id;
      targetModel = options.model ?? existingTarget.model ?? undefined;
      sessionName = existingTarget.custom_name?.trim() || existingTarget.session_id;
      reused = true;
    } else {
      const created = await createExecutionSession({
        taskId,
        sourceSessionId: sourceSessionId ?? null,
        provider,
        projectPath,
        title,
        ...(options.openCodeServerId ? { openCodeServerId: options.openCodeServerId } : {}),
        ...(options.model ? { model: options.model } : {}),
      });
      targetSessionId = created.sessionId;
      targetModel = created.model;
      sessionName = created.sessionName;
    }
    if (targetModel) providerModelsService.setSessionModel(provider, targetSessionId, targetModel);

    const result = { taskId, sessionId: targetSessionId, provider, projectPath, sessionName, reused };

    tasksDb.recordHandoff({
      taskId,
      fromSessionId: sourceSessionId,
      toSessionId: targetSessionId,
      fromProvider: (sourceSession?.provider as LLMProvider | undefined) ?? null,
      toProvider: provider,
      summary,
    });
    memory.recordHandoff({ taskId, userId: options.userId ?? null, taskTitle: title, taskGoal: goal, fromProvider: (sourceSession?.provider as LLMProvider | undefined) ?? null, toProvider: provider, summary });
    tasksDb.recordEvent({
      taskId,
      executionId: targetSessionId,
      type: 'agent_switch',
      payload: {
        fromProvider: sourceSession?.provider ?? null,
        toProvider: provider,
        fromSessionId: sourceSessionId,
        toSessionId: targetSessionId,
        reused,
        requestId: options.requestId ?? null,
        result,
      },
    });
    if (goal) {
      tasksDb.setTaskGoal(taskId, goal);
    }
    tasksDb.setTaskPrimary(taskId, targetSessionId, provider);

    // The handoff turn runs detached like any other background turn: the route
    // returns immediately and the user watches it stream in the task window.
    void runDetachedChatTurn(
      {
        sessionId: targetSessionId,
        userId: options.userId ?? null,
        content: `${summary}\n\n===== 本轮的指令 =====\n\n${SWITCH_INSTRUCTION}`,
        options: { ...(targetModel ? { model: targetModel } : {}), attachments: readTaskAttachments(taskId, undefined, true) },
      },
      { runtime },
    ).then((outcome) => {
      if (outcome.error) {
        tasksDb.recordEvent({ taskId, executionId: targetSessionId, type: 'agent_switch_failed', payload: { error: outcome.error, summary } });
        if (sourceSessionId && sourceSession?.provider && tasksDb.getTaskById(taskId)?.primary_session_id === targetSessionId) tasksDb.setTaskPrimary(taskId, sourceSessionId, sourceSession.provider);
      }
    }).catch((error: unknown) => {
      tasksDb.recordEvent({ taskId, executionId: targetSessionId, type: 'agent_switch_failed', payload: { error: String(error), summary } });
      console.error('[Tasks] Failed to start the handoff turn', {
        taskId,
        targetSessionId,
        error: error instanceof Error ? error.message : String(error),
      });
    });

    return result;
    } finally {
      switchingTasks.delete(taskId);
    }
  },
};
}

/** Production task service consumed by task routes and the server orchestration. */
export const tasksService = createTasksService();
