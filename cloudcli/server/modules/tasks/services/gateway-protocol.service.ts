import type {
  LLMProvider,
  PermissionMode,
  TaskRoleTemplate,
  TaskDefaultAgent,
  RoleAgentConfig,
} from '@/shared/types.js';
import type { ChatAttachmentDescriptor } from '@/shared/image-attachments.js';

export interface CollaborationContext {
  primaryPath: string;
  collaborativePaths: string[];
  allPaths: string[];
}

export interface DivisionContext {
  mode?: 'solo' | 'team';
  roleId?: string;
  roleName?: string;
  responsibility?: string;
  workItemId?: string;
  autoAssignRoles?: boolean;
  dependencies?: string[];
  status?: string;
}

export interface PermissionContext {
  permissionMode?: PermissionMode;
  requireApproval?: boolean;
  scope?: string;
  action?: string;
  decision?: 'allow' | 'deny' | 'ask';
}

export interface ModelContext {
  provider?: LLMProvider | null;
  model?: string | null;
  effort?: string | null;
  fastMode?: boolean;
  credentialId?: string | null;
  openCodeServerId?: string | null;
  agents?: RoleAgentConfig[];
}

export interface FallbackContext {
  fromProvider?: LLMProvider | string | null;
  toProvider?: LLMProvider | string | null;
  fromCredentialId?: string | null;
  toCredentialId?: string | null;
  reason?: string;
  attempt?: number;
}

export type MessageIntent =
  | 'chat'                    // 普通对话与问答
  | 'task_instruction'        // 任务目标与指令
  | 'steer'                   // 运行时干预
  | 'queue'                   // 排队指令
  | 'rework'                  // 返工指令
  | 'approval'                // 权限审批回复
  | 'permission_request'      // Agent 请求权限
  | 'permission_decision'     // 权限决策
  | 'collaboration_update'    // 协作环境/跨项目路径变更
  | 'division_assign'         // 任务分工与派发
  | 'agent_fallback'          // Agent 额度耗尽/故障自动降级切换
  | 'model_switch'            // 模型与 Agent 切换
  | 'work_item_event'         // 工单流转事件
  | 'system_status'           // 系统状态通知
  | 'event';                  // 通用事件

export interface GatewayEnvelope {
  messageId?: string;
  taskId?: string;
  sessionId?: string;
  intent: MessageIntent;
  payload: {
    text: string;
    attachments?: ChatAttachmentDescriptor[];
    [key: string]: unknown;
  };
  context: {
    workspaces?: CollaborationContext;
    division?: DivisionContext;
    permission?: PermissionContext;
    model?: ModelContext;
    fallback?: FallbackContext;
  };
  timestamp?: number;
  rawInput?: unknown;
}

/** Regex patterns for detecting and stripping legacy concatenated multi-project headers. */
const COLLAB_HEADER_REGEX = /(?:【多项目协同路径】|【多项目协作路径】)[\s\S]*?(?:\n\n|$)/g;
const COLLAB_LIST_REGEX = /^协同项目路径列表：[\s\S]*?(?:\n\n|$)/gm;
const PRIMARY_PATH_REGEX = /^主项目路径：.*?(?:\n|$)/gm;
const COLLAB_LINE_REGEX = /^[-*]\s+(\/[^\n\r]+)/gm;
const PRIMARY_LINE_CAPTURE = /^主项目路径：\s*(\/[^\n\r]+)/m;

/**
 * Strips legacy multi-project path headers from text, returning the clean user content.
 */
export function stripCollaborationPrefix(text: string | null | undefined): string {
  if (!text) return '';
  return text
    .replace(COLLAB_HEADER_REGEX, '')
    .replace(COLLAB_LIST_REGEX, '')
    .replace(PRIMARY_PATH_REGEX, '')
    .replace(/^(?:【多项目协同路径】|【多项目协作路径】).*/g, '')
    .trim();
}

/**
 * Extracts any legacy embedded project paths from text (for backward compatibility).
 */
export function extractLegacyCollaborationPaths(text: string | null | undefined): {
  cleanText: string;
  primaryPath?: string;
  collaborativePaths: string[];
} {
  if (!text) {
    return { cleanText: '', collaborativePaths: [] };
  }

  const primaryMatch = text.match(PRIMARY_LINE_CAPTURE);
  const primaryPath = primaryMatch ? primaryMatch[1].trim() : undefined;

  const collaborativePaths: string[] = [];
  let match: RegExpExecArray | null = null;
  while ((match = COLLAB_LINE_REGEX.exec(text)) !== null) {
    const path = match[1]?.trim();
    if (path && path !== primaryPath && !collaborativePaths.includes(path)) {
      collaborativePaths.push(path);
    }
  }

  const cleanText = stripCollaborationPrefix(text);
  return { cleanText, primaryPath, collaborativePaths };
}

/**
 * Determines message intent based on control flags and content heuristics.
 */
export function detectMessageIntent(
  text: string,
  hints?: {
    mode?: 'send' | 'steer' | 'queue';
    hasWorkItem?: boolean;
    autoAssignRoles?: boolean;
    isNewTask?: boolean;
  },
): MessageIntent {
  if (hints?.mode === 'steer') return 'steer';
  if (hints?.mode === 'queue') return 'queue';
  if (hints?.hasWorkItem) return 'rework';

  const clean = stripCollaborationPrefix(text).trim();

  // If this is not a new task and user is sending very brief greeting or status inquiry without task directives
  if (!hints?.isNewTask && !hints?.autoAssignRoles) {
    const isPureGreeting = /^(你好|您好|在吗|hi|hello|hey|早上好|下午好|晚上好)[!！?？~～\s]*$/i.test(clean);
    if (isPureGreeting) return 'chat';
  }

  return 'task_instruction';
}

/**
 * Formats multi-project collaboration context into a standard internal system prompt block.
 * Uses the `=====` section header so it is automatically recognized by `isInternalTaskPrompt`
 * as system synthesis and never leaked into the chat transcript as a user message.
 */
export function formatCollaborationSystemBlock(workspaces?: CollaborationContext | null): string | null {
  if (!workspaces || workspaces.allPaths.length <= 1) {
    return null;
  }
  const lines: string[] = ['===== 多项目协作环境 ====='];
  if (workspaces.primaryPath) {
    lines.push(`主项目路径：${workspaces.primaryPath}`);
  }
  const extra = workspaces.collaborativePaths.filter((p) => p !== workspaces.primaryPath);
  if (extra.length > 0) {
    lines.push('协同关联项目路径：');
    for (const p of extra) {
      lines.push(`- ${p}`);
    }
  }
  lines.push('说明：以上为已授权的关联工程路径，若涉及跨工程引用或调试，请在上述目录中按需查看与操作。');
  return lines.join('\n');
}

/**
 * Normalizes input for automatic task creation.
 * Guarantees that `cleanGoal` is stripped of legacy prefixes while multi-project paths
 * are cleanly structured into `workspaces`.
 */
export function normalizeTaskCreationInput(input: {
  goal: string;
  title?: string;
  projectId?: string;
  projectPath?: string;
  projectPaths?: string[];
  extraProjectPaths?: string[];
  permissionMode?: PermissionMode;
  agent?: Partial<TaskDefaultAgent>;
  attachments?: ChatAttachmentDescriptor[];
  envelope?: GatewayEnvelope;
}): {
  cleanGoal: string;
  derivedTitle: string;
  workspaces: CollaborationContext;
  permissionMode?: PermissionMode;
  agent?: Partial<TaskDefaultAgent>;
  attachments: ChatAttachmentDescriptor[];
  envelope: GatewayEnvelope;
} {
  // If an envelope is already provided, extract and validate
  const rawGoal = input.envelope?.payload.text ?? input.goal;
  const legacyExtracted = extractLegacyCollaborationPaths(rawGoal);
  const cleanGoal = legacyExtracted.cleanText || rawGoal;

  const rawAllPaths = Array.from(
    new Set([
      input.projectPath,
      legacyExtracted.primaryPath,
      ...(input.projectPaths ?? []),
      ...(input.extraProjectPaths ?? []),
      ...legacyExtracted.collaborativePaths,
    ].filter((p): p is string => typeof p === 'string' && Boolean(p.trim()))),
  );

  const primaryPath =
    input.projectPath ||
    legacyExtracted.primaryPath ||
    (rawAllPaths.length > 0 ? rawAllPaths[0] : '');

  const collaborativePaths = rawAllPaths.filter((p) => p !== primaryPath);

  const workspaces: CollaborationContext = {
    primaryPath,
    collaborativePaths,
    allPaths: rawAllPaths,
  };

  const derivedTitle =
    input.title?.trim() ||
    input.envelope?.payload?.title as string | undefined ||
    stripCollaborationPrefix(cleanGoal).slice(0, 80);

  const attachments = input.envelope?.payload?.attachments ?? input.attachments ?? [];
  const permissionMode = input.envelope?.context?.permission?.permissionMode ?? input.permissionMode;

  const envelope: GatewayEnvelope = input.envelope ?? {
    intent: 'task_instruction',
    payload: {
      text: cleanGoal,
      title: derivedTitle,
      attachments,
    },
    context: {
      workspaces,
      permission: permissionMode ? { permissionMode } : undefined,
      model: input.agent,
    },
    rawInput: input,
    timestamp: Date.now(),
  };

  return {
    cleanGoal,
    derivedTitle,
    workspaces,
    permissionMode,
    agent: input.agent,
    attachments,
    envelope,
  };
}

/**
 * Normalizes input for sending messages within an existing task.
 */
export function normalizeTaskMessageInput(input: {
  content: string;
  attachments?: ChatAttachmentDescriptor[];
  mode?: 'send' | 'steer' | 'queue';
  autoAssignRoles?: boolean;
  permissionMode?: PermissionMode;
  sessionId?: string;
  workItemId?: string;
  userId: number;
  queuedEventId?: number;
  envelope?: GatewayEnvelope;
}): {
  cleanContent: string;
  intent: MessageIntent;
  attachments: ChatAttachmentDescriptor[];
  permissionMode?: PermissionMode;
  envelope: GatewayEnvelope;
} {
  const rawContent = input.envelope?.payload?.text ?? input.content;
  const cleanContent = stripCollaborationPrefix(rawContent);
  const attachments = input.envelope?.payload?.attachments ?? input.attachments ?? [];
  const intent =
    input.envelope?.intent ??
    detectMessageIntent(rawContent, {
      mode: input.mode,
      hasWorkItem: Boolean(input.workItemId),
      autoAssignRoles: input.autoAssignRoles,
    });
  const permissionMode = input.envelope?.context?.permission?.permissionMode ?? input.permissionMode;

  const envelope: GatewayEnvelope = input.envelope ?? {
    sessionId: input.sessionId,
    intent,
    payload: {
      text: cleanContent,
      attachments,
    },
    context: {
      permission: permissionMode ? { permissionMode } : undefined,
      division: {
        workItemId: input.workItemId,
        autoAssignRoles: input.autoAssignRoles,
      },
    },
    rawInput: input,
    timestamp: Date.now(),
  };

  return {
    cleanContent,
    intent,
    attachments,
    permissionMode,
    envelope,
  };
}

/**
 * Wraps arbitrary message components into a structured GatewayEnvelope.
 */
export function wrapGatewayEnvelope(params: {
  intent: MessageIntent;
  text?: string;
  taskId?: string;
  sessionId?: string;
  attachments?: ChatAttachmentDescriptor[];
  workspaces?: CollaborationContext;
  division?: DivisionContext;
  permission?: PermissionContext;
  model?: ModelContext;
  fallback?: FallbackContext;
  payloadExtra?: Record<string, unknown>;
  rawInput?: unknown;
}): GatewayEnvelope {
  const cleanText = stripCollaborationPrefix(params.text ?? '');
  return {
    taskId: params.taskId,
    sessionId: params.sessionId,
    intent: params.intent,
    payload: {
      text: cleanText,
      attachments: params.attachments ?? [],
      ...(params.payloadExtra ?? {}),
    },
    context: {
      workspaces: params.workspaces,
      division: params.division,
      permission: params.permission,
      model: params.model,
      fallback: params.fallback,
    },
    timestamp: Date.now(),
    rawInput: params.rawInput,
  };
}

/**
 * Unwraps a GatewayEnvelope back to legacy-compatible scalar and flat properties,
 * ensuring 100% backward compatibility with legacy REST endpoints and WebSocket frames.
 */
export function unwrapGatewayEnvelope<T extends Record<string, unknown> = Record<string, unknown>>(
  envelope: GatewayEnvelope | undefined | null,
  fallbackDefaults?: T,
): T & {
  cleanText: string;
  intent: MessageIntent;
  attachments: ChatAttachmentDescriptor[];
  workspaces?: CollaborationContext;
  division?: DivisionContext;
  permission?: PermissionContext;
  model?: ModelContext;
  fallback?: FallbackContext;
} {
  const defaults = fallbackDefaults ?? ({} as T);
  if (!envelope) {
    const raw = typeof defaults.text === 'string' ? defaults.text : typeof defaults.content === 'string' ? defaults.content : '';
    return {
      ...defaults,
      cleanText: stripCollaborationPrefix(raw),
      intent: 'chat',
      attachments: (defaults.attachments as ChatAttachmentDescriptor[] | undefined) ?? [],
    };
  }

  const cleanText = stripCollaborationPrefix(envelope.payload?.text ?? '');
  return {
    ...defaults,
    ...envelope.payload,
    cleanText,
    intent: envelope.intent,
    attachments: envelope.payload?.attachments ?? [],
    workspaces: envelope.context?.workspaces,
    division: envelope.context?.division,
    permission: envelope.context?.permission,
    model: envelope.context?.model,
    fallback: envelope.context?.fallback,
  };
}
