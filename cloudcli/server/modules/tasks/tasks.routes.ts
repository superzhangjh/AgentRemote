import express from 'express';

import type { ProviderRuntimeGateway } from '@/modules/websocket/index.js';
import type { OfficeMemoryService } from '@/modules/office-memory/index.js';
import { officeMemoryService } from '@/modules/office-memory/index.js';
import { ROLE_ANIMALS, ROLE_PRESETS, isTaskDiscipline } from '@/modules/tasks/role-presets.js';
import { validateTaskAttachments } from '@/modules/tasks/services/task-attachments.service.js';
import type { GatewayEnvelope } from '@/modules/tasks/services/gateway-protocol.service.js';
import type { LLMProvider, RoleAgentConfig, TaskDiscipline } from '@/shared/types.js';
import { AppError, asyncHandler, createApiSuccessResponse, readTaskPermissionMode } from '@/shared/utils.js';

/** The providers a task can switch its main agent to, or a work item can run on. */
const LLM_PROVIDERS: readonly LLMProvider[] = ['claude', 'codex', 'cursor', 'gemini', 'antigravity', 'opencode'];

const TASK_ID_PATTERN = /^[a-zA-Z0-9._-]{1,120}$/;

/** The Tasks application service, referenced only through its type. */
type TasksService = typeof import('@/modules/tasks/tasks.service.js').tasksService;
/** The work-item scheduler, referenced only through its type. */
type WorkItemsService = typeof import('@/modules/tasks/work-items.module.js').workItemsService;

type TasksRouterDependencies = {
  service: TasksService;
  workItems: WorkItemsService;
  runtime: ProviderRuntimeGateway;
  /** Optional office-memory service; defaults to the production singleton so tests only inject it when needed. */
  memory?: Pick<OfficeMemoryService, 'listRecords' | 'listTags' | 'getSettings' | 'setVaultPath'>;
};

function requireUserId(req: express.Request): number {
  const raw = (req as express.Request & { user?: { id?: number | string } }).user?.id;
  const numeric = Number(raw);
  if (!Number.isInteger(numeric) || numeric <= 0) {
    throw new AppError('Authentication required.', {
      code: 'AUTH_REQUIRED',
      statusCode: 401,
    });
  }
  return numeric;
}

function readPathValue(value: unknown, name: string): string {
  if (typeof value === 'string') {
    return value.trim();
  }
  if (Array.isArray(value) && typeof value[0] === 'string') {
    return value[0].trim();
  }
  throw new AppError(`${name} path parameter is invalid.`, {
    code: 'INVALID_PATH_PARAMETER',
    statusCode: 400,
  });
}

function parseTaskId(value: unknown): string {
  const taskId = readPathValue(value, 'taskId');
  if (!TASK_ID_PATTERN.test(taskId)) {
    throw new AppError('Invalid taskId.', {
      code: 'INVALID_TASK_ID',
      statusCode: 400,
    });
  }
  return taskId;
}

function parseSessionId(value: unknown): string {
  const sessionId = readPathValue(value, 'sessionId');
  if (!TASK_ID_PATTERN.test(sessionId)) {
    throw new AppError('Invalid sessionId.', {
      code: 'INVALID_SESSION_ID',
      statusCode: 400,
    });
  }
  return sessionId;
}

function parseProvider(value: unknown): LLMProvider {
  const provider = typeof value === 'string' ? value.trim().toLowerCase() : '';
  if (!LLM_PROVIDERS.includes(provider as LLMProvider)) {
    throw new AppError('provider must be "claude", "codex", "cursor", "gemini", "antigravity", or "opencode".', {
      code: 'INVALID_PROVIDER',
      statusCode: 400,
    });
  }
  return provider as LLMProvider;
}

function parseSwitchPayload(payload: unknown): {
  provider: LLMProvider;
  model?: string;
  openCodeServerId?: string;
  credentialId?: string | null;
  requestId?: string;
  stopCurrent?: boolean;
  revision?: number;
} {
  if (!payload || typeof payload !== 'object') {
    throw new AppError('Request body must be an object.', {
      code: 'INVALID_REQUEST_BODY',
      statusCode: 400,
    });
  }

  const body = payload as Record<string, unknown>;
  const model = typeof body.model === 'string' ? body.model.trim() : '';
  const openCodeServerId = typeof body.openCodeServerId === 'string' ? body.openCodeServerId.trim() : '';
  if (body.credentialId !== undefined && body.credentialId !== null && (typeof body.credentialId !== 'string' || !TASK_ID_PATTERN.test(body.credentialId))) throw new AppError('Invalid credentialId.', { code: 'INVALID_CREDENTIAL_ID', statusCode: 400 });

  return {
    provider: parseProvider(body.provider),
    ...(model ? { model } : {}),
    ...(openCodeServerId ? { openCodeServerId } : {}),
    ...(body.credentialId !== undefined ? { credentialId: body.credentialId as string | null } : {}),
    ...(readOptionalString(body.requestId) ? { requestId: readOptionalString(body.requestId) } : {}),
    ...(body.stopCurrent === true ? { stopCurrent: true } : {}),
    ...(typeof body.revision === 'number' ? { revision: body.revision } : {}),
  };
}

function parseOptionalProvider(value: unknown): LLMProvider | undefined {
  if (value === undefined || value === null || value === '') {
    return undefined;
  }
  return parseProvider(value);
}

function readOptionalString(value: unknown): string | undefined {
  const trimmed = typeof value === 'string' ? value.trim() : '';
  return trimmed ? trimmed : undefined;
}

/** Reads an optional positive integer query value, bounded and defaulted. */
function readOptionalNumber(value: unknown, fallback: number): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? Math.min(Math.floor(parsed), 200) : fallback;
}

/** Message controls are deliberately strict so misspelled toggles cannot start paid work. */
function parseMessageControls(body: Record<string, unknown>) {
  if (body.decisionEventId !== undefined && (!Number.isSafeInteger(body.decisionEventId) || Number(body.decisionEventId) <= 0)) throw new AppError('decisionEventId must be a positive integer.', { code: 'INVALID_TASK_DECISION', statusCode: 400 });
  if (body.autoAssignRoles !== undefined && typeof body.autoAssignRoles !== 'boolean') throw new AppError('autoAssignRoles must be a boolean.', { code: 'INVALID_MESSAGE_CONTROLS', statusCode: 400 });
  if (body.mode !== undefined && !['send', 'steer', 'queue'].includes(String(body.mode))) throw new AppError('Invalid message mode.', { code: 'INVALID_MESSAGE_CONTROLS', statusCode: 400 });
  if (body.permissionMode !== undefined && readTaskPermissionMode(body.permissionMode) === undefined) throw new AppError('Invalid permissionMode.', { code: 'INVALID_MESSAGE_CONTROLS', statusCode: 400 });
  return { autoAssignRoles: body.autoAssignRoles as boolean | undefined, decisionEventId: body.decisionEventId as number | undefined, mode: body.mode as 'send' | 'steer' | 'queue' | undefined, permissionMode: readTaskPermissionMode(body.permissionMode) };
}

/** Validates an optional ordered Agent chain; each entry must name a real provider. */
function parseRoleAgents(value: unknown): RoleAgentConfig[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > 8) throw new AppError('角色 Agent 顺序无效。', { code: 'INVALID_TASK_ROLE', statusCode: 400 });
  return value.map((entry): RoleAgentConfig => {
    if (!entry || typeof entry !== 'object') throw new AppError('角色 Agent 顺序无效。', { code: 'INVALID_TASK_ROLE', statusCode: 400 });
    const agent = entry as Record<string, unknown>;
    const provider = typeof agent.provider === 'string' ? agent.provider.trim().toLowerCase() : '';
    if (!LLM_PROVIDERS.includes(provider as LLMProvider)) throw new AppError('角色 Agent 顺序无效。', { code: 'INVALID_TASK_ROLE', statusCode: 400 });
    if (agent.credentialId !== undefined && agent.credentialId !== null && (typeof agent.credentialId !== 'string' || !TASK_ID_PATTERN.test(agent.credentialId))) throw new AppError('角色 Agent 顺序无效。', { code: 'INVALID_TASK_ROLE', statusCode: 400 });
    return {
      provider: provider as LLMProvider,
      model: typeof agent.model === 'string' ? agent.model.trim() : null,
      credentialId: agent.credentialId === undefined ? undefined : agent.credentialId as string | null,
      openCodeServerId: readOptionalString(agent.openCodeServerId) ?? null,
      effort: readOptionalString(agent.effort) ?? null,
      fastMode: agent.fastMode === true,
    };
  });
}

/**
 * Parses an ordered discipline priority list. Unknown identifiers, duplicates
 * and more than five entries are rejected rather than silently reordered.
 */
function parseDisciplines(value: unknown): TaskDiscipline[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > 5 || value.some((entry) => !isTaskDiscipline(entry)) || new Set(value).size !== value.length) {
    throw new AppError('职能优先级无效。', { code: 'INVALID_TASK_ROLE', statusCode: 400 });
  }
  return value as TaskDiscipline[];
}

function parseRolePayload(body: Record<string, unknown>, creating: boolean) {
  const name = readOptionalString(body.name);
  const presetId = body.presetId === null ? null : readOptionalString(body.presetId);
  const note = typeof (body.note ?? body.remark) === 'string' ? String(body.note ?? body.remark).trim() : undefined;
  const responsibility = typeof body.responsibility === 'string' ? body.responsibility.trim() : undefined;
  if ((creating && !name && !presetId) || (body.name !== undefined && (!name || name.length > 80)) ||
    ((body.note !== undefined || body.remark !== undefined) && (note === undefined || note.length > 2000)) ||
    (body.credentialId !== undefined && body.credentialId !== null && (typeof body.credentialId !== 'string' || !TASK_ID_PATTERN.test(body.credentialId))) ||
    (body.responsibility !== undefined && (responsibility === undefined || responsibility.length > 4000)) ||
    (body.kind !== undefined && !['boss', 'worker', 'solo'].includes(String(body.kind))) ||
    (body.accessory !== undefined && !['auto', 'none', 'leader', 'engineer', 'designer', 'reviewer'].includes(String(body.accessory))) ||
    (body.level !== undefined && ![1, 2, 3].includes(body.level as number)) ||
    (body.animalId !== undefined && !ROLE_ANIMALS.some((animal) => animal.id === body.animalId)) ||
    (body.presetId !== undefined && body.presetId !== null && !ROLE_PRESETS.some((preset) => preset.id === body.presetId)) ||
    (body.useDefaultAgent !== undefined && typeof body.useDefaultAgent !== 'boolean') ||
    (body.fastMode !== undefined && typeof body.fastMode !== 'boolean') ||
    ['workCoreCount', 'maxConcurrency'].some((key) => body[key] !== undefined && (typeof body[key] !== 'number' || !Number.isInteger(body[key]) || Number(body[key]) < 1 || Number(body[key]) > 64)) ||
    (body.effort !== undefined && body.effort !== null && (typeof body.effort !== 'string' || !readOptionalString(body.effort) || body.effort.length > 32))) {
    throw new AppError('角色配置无效。', { code: 'INVALID_TASK_ROLE', statusCode: 400 });
  }
  return {
    name, presetId, responsibility, note,
    workCoreCount: body.workCoreCount as number | undefined,
    maxConcurrency: body.maxConcurrency as number | undefined,
    credentialId: body.credentialId === null ? null : readOptionalString(body.credentialId),
    useDefaultAgent: body.useDefaultAgent as boolean | undefined,
    kind: body.kind as 'boss' | 'worker' | 'solo' | undefined,
    animalId: readOptionalString(body.animalId),
    accessory: body.accessory as 'auto' | 'none' | 'leader' | 'engineer' | 'designer' | 'reviewer' | undefined,
    level: body.level as 1 | 2 | 3 | undefined,
    provider: body.provider === null ? null : parseOptionalProvider(body.provider),
    model: body.model === null ? null : readOptionalString(body.model),
    openCodeServerId: body.openCodeServerId === null ? null : readOptionalString(body.openCodeServerId),
    effort: body.effort === null ? null : readOptionalString(body.effort),
    fastMode: body.fastMode as boolean | undefined,
    projectId: readOptionalString(body.projectId),
    disciplines: parseDisciplines(body.disciplines),
    agents: parseRoleAgents(body.agents),
  };
}

/** Parses a per-agent requirement body; `roleId` and `content` are required when creating. */
function parseRequirementPayload(body: Record<string, unknown>, creating = false) {
  const content = typeof body.content === 'string' ? body.content.trim() : undefined;
  const trigger = typeof body.trigger === 'string' ? body.trigger.trim() : undefined;
  const roleId = readOptionalString(body.roleId);
  const projectId = body.projectId === null ? null : readOptionalString(body.projectId);
  const enabled = typeof body.enabled === 'boolean' ? body.enabled : undefined;
  if (creating && (!roleId || !content)) throw new AppError('请填写角色和要求内容。', { code: 'INVALID_AGENT_REQUIREMENT', statusCode: 400 });
  if (content !== undefined && (content.length === 0 || content.length > 2000)) throw new AppError('要求内容不能为空且不超过 2000 字。', { code: 'INVALID_AGENT_REQUIREMENT', statusCode: 400 });
  if (trigger !== undefined && trigger.length > 300) throw new AppError('触发条件不超过 300 字。', { code: 'INVALID_AGENT_REQUIREMENT', statusCode: 400 });
  return { roleId, projectId, trigger, content, enabled };
}

/** Parses a work-item creation body; only `title` is required. */
function parseCreateWorkItemPayload(payload: unknown): {
  title: string;
  goal?: string;
  acceptance?: string;
  scope?: string;
  dependencies?: string[];
  resultFormat?: string;
  canModifyRepo?: boolean;
  provider?: LLMProvider;
  model?: string;
  openCodeServerId?: string;
  credentialId?: string | null;
} {
  if (!payload || typeof payload !== 'object') {
    throw new AppError('Request body must be an object.', {
      code: 'INVALID_REQUEST_BODY',
      statusCode: 400,
    });
  }
  const body = payload as Record<string, unknown>;
  const title = typeof body.title === 'string' ? body.title.trim() : '';
  if (!title) {
    throw new AppError('title is required.', { code: 'INVALID_WORK_ITEM_TITLE', statusCode: 400 });
  }

  if (body.credentialId !== undefined && body.credentialId !== null && (typeof body.credentialId !== 'string' || !TASK_ID_PATTERN.test(body.credentialId))) throw new AppError('Invalid credentialId.', { code: 'INVALID_CREDENTIAL_ID', statusCode: 400 });
  if (body.dependencies !== undefined && (!Array.isArray(body.dependencies) || body.dependencies.some((value) => typeof value !== 'string' || !TASK_ID_PATTERN.test(value)))) throw new AppError('dependencies must contain valid work item IDs.', { code: 'INVALID_WORK_ITEM_DEPENDENCY', statusCode: 400 });
  if (body.canModifyRepo !== undefined && typeof body.canModifyRepo !== 'boolean') throw new AppError('canModifyRepo must be a boolean.', { code: 'INVALID_REQUEST_BODY', statusCode: 400 });
  const dependencies = Array.isArray(body.dependencies)
    ? [...new Set(body.dependencies.map((value) => (typeof value === 'string' ? value.trim() : '')).filter(Boolean))]
    : undefined;

  return {
    title,
    ...(body.credentialId !== undefined ? { credentialId: body.credentialId as string | null } : {}),
    ...(readOptionalString(body.goal) ? { goal: readOptionalString(body.goal) } : {}),
    ...(readOptionalString(body.acceptance) ? { acceptance: readOptionalString(body.acceptance) } : {}),
    ...(readOptionalString(body.scope) ? { scope: readOptionalString(body.scope) } : {}),
    ...(dependencies && dependencies.length > 0 ? { dependencies } : {}),
    ...(readOptionalString(body.resultFormat) ? { resultFormat: readOptionalString(body.resultFormat) } : {}),
    ...(body.canModifyRepo === false ? { canModifyRepo: false } : {}),
    ...(parseOptionalProvider(body.provider) ? { provider: parseOptionalProvider(body.provider) } : {}),
    ...(readOptionalString(body.model) ? { model: readOptionalString(body.model) } : {}),
    ...(readOptionalString(body.openCodeServerId) ? { openCodeServerId: readOptionalString(body.openCodeServerId) } : {}),
  };
}

/** Parses a retry body, which may move the item to another provider. */
function parseRetryWorkItemPayload(payload: unknown): { provider?: LLMProvider; model?: string; openCodeServerId?: string; credentialId?: string | null; feedback?: string } {
  if (!payload || typeof payload !== 'object') {
    return {};
  }
  const body = payload as Record<string, unknown>;
  if (body.credentialId !== undefined && body.credentialId !== null && (typeof body.credentialId !== 'string' || !TASK_ID_PATTERN.test(body.credentialId))) throw new AppError('Invalid credentialId.', { code: 'INVALID_CREDENTIAL_ID', statusCode: 400 });
  return {
    ...(parseOptionalProvider(body.provider) ? { provider: parseOptionalProvider(body.provider) } : {}),
    ...(readOptionalString(body.model) ? { model: readOptionalString(body.model) } : {}),
    ...(readOptionalString(body.openCodeServerId) ? { openCodeServerId: readOptionalString(body.openCodeServerId) } : {}),
    ...(body.credentialId !== undefined ? { credentialId: body.credentialId as string | null } : {}),
    ...(readOptionalString(body.feedback) ? { feedback: readOptionalString(body.feedback) } : {}),
  };
}

/**
 * Builds the task HTTP router around an injected application service.
 *
 * Routes only parse transport input, call one service method, and format the
 * response; the task/execution logic and the provider runtime both live behind
 * the injected service.
 */
export function createTasksRouter(dependencies: TasksRouterDependencies): express.Router {
  const router = express.Router();
  // The work-record endpoints default to the production memory service; only
  // tests override it with an in-memory stub.
  const memory = dependencies.memory ?? officeMemoryService;
  const { service, runtime, workItems } = dependencies;
  router.use((req, _res, next) => {
    try { requireUserId(req); next(); } catch (error) { next(error); }
  });
  router.use('/work-items/:workItemId', (req, _res, next) => {
    try {
      const taskId = workItems.getWorkItem(parseTaskId(req.params.workItemId)).taskId;
      service.requireTaskAccess(taskId, requireUserId(req));
      if (req.method !== 'GET' && service.getTaskView(taskId).status === 'archived') throw new AppError('请先恢复归档任务。', { code: 'TASK_ARCHIVED', statusCode: 409 });
      next();
    } catch (error) { next(error); }
  });
  router.use('/:taskId', (req, _res, next) => {
    if (req.params.taskId === 'work-items' || req.params.taskId === 'by-session' || req.params.taskId === 'roles' || req.params.taskId === 'role-presets' || req.params.taskId === 'default-agent' || req.params.taskId === 'requirements' || req.params.taskId === 'auto' || req.params.taskId === 'work-records' || req.params.taskId === 'memory-settings') { next(); return; }
    try { service.requireTaskAccess(parseTaskId(req.params.taskId), requireUserId(req)); next(); } catch (error) { next(error); }
  });
  router.get('/roles', asyncHandler(async (req, res) => {
    res.json(createApiSuccessResponse(service.listRoles(requireUserId(req))));
  }));
  // Office memory: work records (员工工作志) and vault settings. Registered
  // before the task-scoped routes so PATCH /memory-settings is not shadowed
  // by PATCH /:taskId.
  router.get('/work-records', asyncHandler(async (req, res) => {
    res.json(createApiSuccessResponse({ records: memory.listRecords({ taskId: readOptionalString(req.query.taskId), projectPath: readOptionalString(req.query.projectPath), tag: readOptionalString(req.query.tag), limit: readOptionalNumber(req.query.limit, 50) }) }));
  }));
  router.get('/work-records/tags', asyncHandler(async (req, res) => {
    const userId = requireUserId(req);
    res.json(createApiSuccessResponse({ tags: memory.listTags({ taskId: readOptionalString(req.query.taskId), projectPath: readOptionalString(req.query.projectPath), userId }) }));
  }));
  router.get('/memory-settings', asyncHandler(async (req, res) => {
    res.json(createApiSuccessResponse(await memory.getSettings(requireUserId(req))));
  }));
  router.patch('/memory-settings', asyncHandler(async (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const vaultPath = readOptionalString(body.vaultPath);
    if (typeof body.vaultPath !== 'undefined' && vaultPath && vaultPath.length > 500) throw new AppError('Obsidian 库路径过长。', { code: 'INVALID_REQUEST_BODY', statusCode: 400 });
    res.json(createApiSuccessResponse(await memory.setVaultPath(requireUserId(req), body.vaultPath === null ? null : vaultPath ?? null)));
  }));
  router.get('/role-presets', asyncHandler(async (_req, res) => {
    res.json(createApiSuccessResponse({ roles: ROLE_PRESETS, animals: ROLE_ANIMALS }));
  }));
  router.get('/default-agent', asyncHandler(async (req, res) => {
    res.json(createApiSuccessResponse(service.getDefaultAgent(requireUserId(req))));
  }));
  router.patch('/default-agent', asyncHandler(async (req, res) => {
    const input = parseRolePayload((req.body ?? {}) as Record<string, unknown>, false);
    res.json(createApiSuccessResponse(service.setDefaultAgent(requireUserId(req), {
      provider: input.provider,
      model: input.model,
      openCodeServerId: input.openCodeServerId,
      effort: input.effort,
      fastMode: input.fastMode,
      credentialId: input.credentialId,
      agents: input.agents,
      workCoreCount: input.workCoreCount,
      maxConcurrency: input.maxConcurrency,
    })));
  }));
  router.post('/auto', asyncHandler(async (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const attachments = validateTaskAttachments(body.attachments);
    const goal = readOptionalString(body.goal) ?? (attachments.length ? '请分析附件并完成相关任务。' : undefined);
    const projectIds = Array.isArray(body.projectIds) ? body.projectIds.filter((id): id is string => typeof id === 'string' && Boolean(id.trim())) : [];
    const projectPaths = Array.isArray(body.projectPaths) ? body.projectPaths.filter((p): p is string => typeof p === 'string' && Boolean(p.trim())) : [];
    const extraProjectPaths = Array.isArray(body.extraProjectPaths) ? body.extraProjectPaths.filter((p): p is string => typeof p === 'string' && Boolean(p.trim())) : [];
    const projectId = readOptionalString(body.projectId) ?? projectIds[0];
    const projectPath = readOptionalString(body.projectPath) ?? projectPaths[0];
    if (!goal || goal.length > 20000 || (!projectId && !projectPath && !projectPaths.length)) throw new AppError('请填写项目和任务目标（不超过20000字）。', { code: 'INVALID_REQUEST_BODY', statusCode: 400 });
    res.status(201).json(createApiSuccessResponse(await service.createAutomaticTask({
      userId: requireUserId(req),
      goal,
      attachments,
      projectId,
      projectPath,
      projectPaths,
      extraProjectPaths,
      title: readOptionalString(body.title),
      permissionMode: readTaskPermissionMode(body.permissionMode),
      envelope: body.envelope ? (body.envelope as GatewayEnvelope) : undefined,
      agent: (() => { const input = parseRolePayload(body, false); return { provider: input.provider, model: input.model, openCodeServerId: input.openCodeServerId, credentialId: input.credentialId, effort: input.effort, fastMode: input.fastMode }; })()
    }, runtime)));
  }));
  router.post('/:taskId/auto/retry', asyncHandler(async (req, res) => {
    res.json(createApiSuccessResponse(service.retryAutomaticTask(parseTaskId(req.params.taskId), requireUserId(req))));
  }));
  router.post('/roles', asyncHandler(async (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const input = parseRolePayload(body, true);
    res.status(201).json(createApiSuccessResponse(service.createRole(requireUserId(req), { ...input, provider: input.provider === undefined ? service.getDefaultAgent(requireUserId(req)).provider : input.provider })));
  }));
  router.get('/roles/:roleId', asyncHandler(async (req, res) => {
    res.json(createApiSuccessResponse(await service.getRoleDetail(requireUserId(req), parseTaskId(req.params.roleId))));
  }));
  router.patch('/roles/:roleId', asyncHandler(async (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    res.json(createApiSuccessResponse(service.updateRole(requireUserId(req), parseTaskId(req.params.roleId), parseRolePayload(body, false))));
  }));
  router.delete('/roles/:roleId', asyncHandler(async (req, res) => { res.json(createApiSuccessResponse(service.deleteRole(requireUserId(req), parseTaskId(req.params.roleId)))); }));
  router.get('/requirements', asyncHandler(async (req, res) => {
    res.json(createApiSuccessResponse(service.listRequirements(requireUserId(req), readOptionalString(req.query.roleId))));
  }));
  router.post('/requirements', asyncHandler(async (req, res) => {
    res.status(201).json(createApiSuccessResponse(service.createRequirement(requireUserId(req), parseRequirementPayload((req.body ?? {}) as Record<string, unknown>, true))));
  }));
  router.patch('/requirements/:requirementId', asyncHandler(async (req, res) => {
    res.json(createApiSuccessResponse(service.updateRequirement(requireUserId(req), parseTaskId(req.params.requirementId), parseRequirementPayload((req.body ?? {}) as Record<string, unknown>))));
  }));
  router.delete('/requirements/:requirementId', asyncHandler(async (req, res) => {
    res.json(createApiSuccessResponse(service.deleteRequirement(requireUserId(req), parseTaskId(req.params.requirementId))));
  }));
  router.post('/', asyncHandler(async (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const goal = readOptionalString(body.goal);
    if (!goal || (!readOptionalString(body.projectId) && !readOptionalString(body.projectPath))) throw new AppError('goal and projectId are required.', { code: 'INVALID_REQUEST_BODY', statusCode: 400 });
    const roleIds = body.roleIds;
    if (roleIds !== undefined && (!Array.isArray(roleIds) || roleIds.length > 20 || roleIds.some((id) => typeof id !== 'string' || !TASK_ID_PATTERN.test(id)))) throw new AppError('Invalid roleIds.', { code: 'INVALID_TASK_ROLES', statusCode: 400 });
    res.status(201).json(createApiSuccessResponse(await service.createTask({ userId: requireUserId(req), goal, projectId: readOptionalString(body.projectId), projectPath: readOptionalString(body.projectPath), title: readOptionalString(body.title), permissionMode: readTaskPermissionMode(body.permissionMode), provider: Array.isArray(roleIds) && roleIds.length ? parseOptionalProvider(body.provider) : parseProvider(body.provider), model: readOptionalString(body.model), openCodeServerId: readOptionalString(body.openCodeServerId), roleIds: roleIds as string[] | undefined }, runtime)));
  }));
  router.patch('/:taskId', asyncHandler(async (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const status = readOptionalString(body.status);
    for (const [key, limit] of [['title', 200], ['goal', 20000]] as const) {
      if (body[key] !== undefined && (typeof body[key] !== 'string' || !body[key].trim() || body[key].trim().length > limit)) throw new AppError(`请填写有效的${key === 'title' ? '任务名称' : '任务目标'}。`, { code: 'INVALID_REQUEST_BODY', statusCode: 400 });
    }
    if (body.revision !== undefined && (!Number.isSafeInteger(body.revision) || Number(body.revision) < 0)) throw new AppError('Invalid revision.', { code: 'INVALID_REQUEST_BODY', statusCode: 400 });
    if (status && !['active', 'archived'].includes(status)) throw new AppError('Invalid task status.', { code: 'INVALID_TASK_STATUS', statusCode: 400 });
    if (body.permissionMode !== undefined && readTaskPermissionMode(body.permissionMode) === undefined) throw new AppError('Invalid permissionMode.', { code: 'INVALID_REQUEST_BODY', statusCode: 400 });
    res.json(createApiSuccessResponse(service.updateTask(parseTaskId(req.params.taskId), { title: readOptionalString(body.title), goal: readOptionalString(body.goal), status, permissionMode: readTaskPermissionMode(body.permissionMode), revision: typeof body.revision === 'number' ? body.revision : undefined })));
  }));
  router.delete('/:taskId', asyncHandler(async (req, res) => { res.json(createApiSuccessResponse(await service.deleteTask(parseTaskId(req.params.taskId)))); }));
  router.get('/:taskId/skill', asyncHandler(async (req, res) => { res.json(createApiSuccessResponse(service.getTaskSkill(parseTaskId(req.params.taskId), readOptionalString(req.query.name)))); }));
  router.get('/:taskId/skill/download', asyncHandler(async (req, res) => {
    const skill = service.getTaskSkill(parseTaskId(req.params.taskId), readOptionalString(req.query.name));
    res.type('text/markdown').setHeader('Content-Disposition', 'attachment; filename="SKILL.md"').send(skill.content);
  }));
  router.post('/:taskId/skill', asyncHandler(async (req, res) => {
    if (req.body?.name !== undefined && typeof req.body.name !== 'string') throw new AppError('Invalid Skill name.', { code: 'INVALID_SKILL_NAME', statusCode: 400 });
    res.status(201).json(createApiSuccessResponse(await service.saveTaskSkill(parseTaskId(req.params.taskId), readOptionalString(req.body?.name))));
  }));
  router.get('/:taskId/history', asyncHandler(async (req, res) => { res.json(createApiSuccessResponse(await service.getHistory(parseTaskId(req.params.taskId), readOptionalString(req.query.executionId)))); }));
  router.get('/:taskId/cost', asyncHandler(async (req, res) => { res.json(createApiSuccessResponse(service.getTaskCost(parseTaskId(req.params.taskId)))); }));
  router.get('/:taskId/events', asyncHandler(async (req, res) => {
    const view = service.getTaskView(parseTaskId(req.params.taskId));
    const after = Number(req.query.afterSequence ?? 0);
    if (!Number.isSafeInteger(after) || after < 0) throw new AppError('Invalid sequence.', { code: 'INVALID_SEQUENCE', statusCode: 400 });
    res.json(createApiSuccessResponse({ events: view.timeline.filter((event) => event.eventId > after), nextSequence: view.sequence }));
  }));
  router.post('/:taskId/message', asyncHandler(async (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const attachments = validateTaskAttachments(body.attachments);
    const content = readOptionalString(body.content) ?? (body.envelope ? (body.envelope as { payload?: { text?: string } })?.payload?.text : undefined) ?? (attachments.length ? '请查看附件。' : undefined);
    if (!content) throw new AppError('content is required.', { code: 'INVALID_MESSAGE', statusCode: 400 });
    res.json(createApiSuccessResponse(await service.sendMessage(parseTaskId(req.params.taskId), { content, attachments, sessionId: readOptionalString(body.sessionId), userId: requireUserId(req), envelope: body.envelope ? (body.envelope as GatewayEnvelope) : undefined, ...parseMessageControls(body) }, runtime)));
  }));
  router.post('/:taskId/queue/release', asyncHandler(async (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const queuedEventId = body.queuedEventId === undefined || body.queuedEventId === null ? undefined : Number(body.queuedEventId);
    if (queuedEventId !== undefined && (!Number.isSafeInteger(queuedEventId) || queuedEventId <= 0)) {
      throw new AppError('Invalid queuedEventId.', { code: 'INVALID_QUEUE_EVENT', statusCode: 400 });
    }
    res.json(createApiSuccessResponse(await service.releaseQueuedMessage(parseTaskId(req.params.taskId), requireUserId(req), runtime, queuedEventId)));
  }));
  router.post('/:taskId/stop', asyncHandler(async (req, res) => { res.json(createApiSuccessResponse(await service.stopTask(parseTaskId(req.params.taskId), runtime, readOptionalString(req.body?.sessionId)))); }));
  router.get('/:taskId/approvals', asyncHandler(async (req, res) => { res.json(createApiSuccessResponse(await service.readApprovalView(parseTaskId(req.params.taskId), runtime))); }));
  router.post('/:taskId/approvals/:requestId', asyncHandler(async (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const executionId = readOptionalString(body.executionId);
    if (!executionId || typeof body.allow !== 'boolean') throw new AppError('executionId and allow are required.', { code: 'INVALID_APPROVAL', statusCode: 400 });
    res.json(createApiSuccessResponse(service.resolveApproval(parseTaskId(req.params.taskId), parseTaskId(req.params.requestId), { executionId, runId: typeof body.runId === 'string' || body.runId === null ? body.runId : undefined, allow: body.allow, updatedInput: body.updatedInput, message: readOptionalString(body.message), rememberEntry: body.rememberEntry }, runtime)));
  }));
  router.get('/work-items/:workItemId/changes', asyncHandler(async (req, res) => { res.json(createApiSuccessResponse(await workItems.getChanges(parseTaskId(req.params.workItemId)))); }));
  router.patch('/work-items/:workItemId', asyncHandler(async (req, res) => { res.json(createApiSuccessResponse(workItems.updateWorkItem(parseTaskId(req.params.workItemId), parseCreateWorkItemPayload(req.body)))); }));
  router.post('/work-items/:workItemId/switch', asyncHandler(async (req, res) => { res.json(createApiSuccessResponse(await workItems.switchWorkItem(parseTaskId(req.params.workItemId), parseSwitchPayload(req.body)))); }));
  router.post('/work-items/:workItemId/rework', asyncHandler(async (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const attachments = validateTaskAttachments(body.attachments);
    const feedback = readOptionalString(body.feedback) ?? (attachments.length ? '请根据附件检查并修改之前的交付。' : undefined);
    if (!feedback) throw new AppError('feedback is required.', { code: 'INVALID_REWORK_FEEDBACK', statusCode: 400 });
    const controls = parseMessageControls(body);
    if (controls.mode === 'queue' || controls.mode === 'steer') {
      res.json(createApiSuccessResponse(await service.sendWorkItemMessage(parseTaskId(req.params.workItemId), { content: feedback, attachments, userId: requireUserId(req), ...controls }, runtime)));
    } else res.json(createApiSuccessResponse(await workItems.retryWorkItem(parseTaskId(req.params.workItemId), { ...parseRetryWorkItemPayload(body), feedback, attachments })));
  }));

  // Work-item routes carry the literal `work-items` first segment, so they are
  // registered before the generic `:taskId` routes.
  router.get(
    '/work-items/:workItemId',
    asyncHandler(async (req, res) => {
      const workItemId = parseTaskId(req.params.workItemId);
      res.json(createApiSuccessResponse({
        workItem: workItems.getWorkItem(workItemId),
        runs: workItems.listWorkItemRuns(workItemId),
      }));
    }),
  );

  router.post(
    '/work-items/:workItemId/stop',
    asyncHandler(async (req, res) => {
      const workItemId = parseTaskId(req.params.workItemId);
      res.json(createApiSuccessResponse(await workItems.stopWorkItem(workItemId)));
    }),
  );

  router.post(
    '/work-items/:workItemId/retry',
    asyncHandler(async (req, res) => {
      const workItemId = parseTaskId(req.params.workItemId);
      res.json(createApiSuccessResponse(
        await workItems.retryWorkItem(workItemId, parseRetryWorkItemPayload(req.body)),
      ));
    }),
  );

  router.post(
    '/work-items/:workItemId/accept',
    asyncHandler(async (req, res) => {
      const workItemId = parseTaskId(req.params.workItemId);
      res.json(createApiSuccessResponse(workItems.acceptWorkItem(workItemId)));
    }),
  );

  router.post(
    '/work-items/:workItemId/merge',
    asyncHandler(async (req, res) => {
      const workItemId = parseTaskId(req.params.workItemId);
      res.json(createApiSuccessResponse(await workItems.mergeWorkItem(workItemId)));
    }),
  );

  router.delete(
    '/work-items/:workItemId',
    asyncHandler(async (req, res) => {
      const workItemId = parseTaskId(req.params.workItemId);
      await workItems.deleteWorkItem(workItemId);
      res.json(createApiSuccessResponse({ workItemId }));
    }),
  );

  router.get(
    '/',
    asyncHandler(async (req, res) => {
      res.json(createApiSuccessResponse(service.listTasks({ userId: requireUserId(req), projectId: readOptionalString(req.query.projectId), projectPath: readOptionalString(req.query.projectPath), status: readOptionalString(req.query.status) })));
    }),
  );

  // Kept before the generic `:taskId` route so its literal segment wins.
  router.get(
    '/by-session/:sessionId',
    asyncHandler(async (req, res) => {
      const sessionId = parseSessionId(req.params.sessionId);
      const task = service.ensureTaskForSession(sessionId);
      service.requireTaskAccess(task.task_id, requireUserId(req));
      res.json(createApiSuccessResponse(await service.readTaskView(task.task_id)));
    }),
  );

  router.get(
    '/:taskId',
    asyncHandler(async (req, res) => {
      const taskId = parseTaskId(req.params.taskId);
      res.json(createApiSuccessResponse(await service.readTaskView(taskId)));
    }),
  );

  router.post(
    '/:taskId/switch',
    asyncHandler(async (req, res) => {
      const taskId = parseTaskId(req.params.taskId);
      const payload = parseSwitchPayload(req.body);
      const result = await service.switchTaskAgent(
        taskId,
        { ...payload, userId: requireUserId(req) },
        runtime,
      );
      res.status(201).json(createApiSuccessResponse(result));
    }),
  );

  router.get('/:taskId/switch-preview', asyncHandler(async (req, res) => {
    const taskId = parseTaskId(req.params.taskId);
    const provider = parseProvider(req.query.provider);
    const workItemId = req.query.workItemId === undefined ? undefined : parseTaskId(req.query.workItemId);
    res.json(createApiSuccessResponse(await service.previewSwitch(taskId, provider, workItemId)));
  }));

  router.post(
    '/:taskId/work-items',
    asyncHandler(async (req, res) => {
      const taskId = parseTaskId(req.params.taskId);
      const result = workItems.createWorkItem(taskId, parseCreateWorkItemPayload(req.body));
      res.status(201).json(createApiSuccessResponse(result));
    }),
  );

  // Brings one reusable worker role into an existing task as a new employee.
  router.post(
    '/:taskId/roles',
    asyncHandler(async (req, res) => {
      const taskId = parseTaskId(req.params.taskId);
      const roleId = readOptionalString((req.body ?? {}).roleId);
      if (!roleId || !TASK_ID_PATTERN.test(roleId)) throw new AppError('roleId is required.', { code: 'INVALID_TASK_ROLES', statusCode: 400 });
      res.status(201).json(createApiSuccessResponse(service.addRoleToTask(taskId, roleId, requireUserId(req))));
    }),
  );

  // Asks the boss agent to produce a work-item plan. The plan is parsed and the
  // items created when the boss turn settles, so this returns immediately.
  router.post(
    '/:taskId/plan',
    asyncHandler(async (req, res) => {
      const taskId = parseTaskId(req.params.taskId);
      const body = (req.body ?? {}) as Record<string, unknown>;
      const goal = typeof body.goal === 'string' ? body.goal.trim() : '';
      const result = workItems.planTaskWorkItems(taskId, {
        ...(goal ? { goal } : {}),
        userId: requireUserId(req),
      });
      res.status(201).json(createApiSuccessResponse(result));
    }),
  );

  router.post(
    '/:taskId/dispatch',
    asyncHandler(async (req, res) => {
      const taskId = parseTaskId(req.params.taskId);
      const body = (req.body ?? {}) as Record<string, unknown>;
      if (body.maxConcurrency !== undefined && (typeof body.maxConcurrency !== 'number' || !Number.isInteger(body.maxConcurrency) || body.maxConcurrency < 1 || body.maxConcurrency > 100)) throw new AppError('Invalid concurrency.', { code: 'INVALID_CONCURRENCY', statusCode: 400 });
      const maxConcurrency = typeof body.maxConcurrency === 'number' ? body.maxConcurrency : workItems.getConcurrency(taskId);
      res.json(createApiSuccessResponse(
        await workItems.dispatchTask(taskId, maxConcurrency ? { maxConcurrency } : {}),
      ));
    }),
  );

  router.post(
    '/:taskId/integrate',
    asyncHandler(async (req, res) => {
      const taskId = parseTaskId(req.params.taskId);
      res.json(createApiSuccessResponse(
        await workItems.integrateTask(taskId, { userId: requireUserId(req) }),
      ));
    }),
  );

  return router;
}
