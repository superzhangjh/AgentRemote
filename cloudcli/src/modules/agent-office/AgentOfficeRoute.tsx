import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { AlertTriangle, ArrowLeft, Check, ChevronDown, ChevronUp, Copy, Cpu, Filter, Folder, FolderGit2, FolderKanban, Layers, LoaderCircle, MessageSquare, MessageSquarePlus, MoreHorizontal, Pencil, Plus, Search, Square, X } from 'lucide-react';

import { Settings } from '@/modules/settings';
import { OfficeChatMessage } from '@/modules/agent-office/OfficeChatMessage';
import { OfficeApprovals } from '@/modules/agent-office/OfficeApprovals';
import { OfficeExecutionActivity } from '@/modules/agent-office/OfficeExecutionActivity';
import { OfficeComposer } from '@/modules/agent-office/OfficeComposer';
import type { OfficeMentionOption } from '@/modules/agent-office/OfficeComposer';
import { CHAT_EVENT_TYPES, OfficeEventCard } from '@/modules/agent-office/OfficeEventCard';
import { OfficeDecisionPager } from '@/modules/agent-office/OfficeDecisionPager';
import { OfficeWorkRecords } from '@/modules/agent-office/OfficeWorkRecords';
import { TaskEditDialog } from '@/modules/agent-office/modals/TaskEditDialog';
import { TaskSkillDialog } from '@/modules/agent-office/modals/TaskSkillDialog';
import { ParticipantPanel } from '@/modules/agent-office/ParticipantPanel';
import { OfficeForms } from '@/modules/agent-office/modals/OfficeForms';
import { GlobalModelConfigDialog } from '@/modules/agent-office/modals/GlobalModelConfigDialog';
import { agentKindFor } from '@/modules/agent-office/modals/AgentIcon';
import { AnimalAvatar } from '@/modules/agent-office/modals/AnimalAvatar';
import { RoleFatigueBadge } from '@/modules/agent-office/modals/RoleFatigue';
import { WebChoicePicker } from '@/modules/agent-office/modals/WebChoicePicker';
import { ProjectCreateDialog } from '@/modules/agent-office/modals/ProjectCreateDialog';
import { MultiProjectSelectDialog } from '@/modules/agent-office/modals/MultiProjectSelectDialog';
import { useAgentOffice } from '@/modules/agent-office/hooks/useAgentOffice';
import { useOfficeDraft } from '@/modules/agent-office/hooks/useOfficeDraft';
import type { ChatAttachment, PermissionMode, TaskApproval, TaskDefaultAgent, TaskExecution, TaskHistoryMessage, TaskRoleTemplate, TaskTimelineEntry, TaskView, WorkItemView } from '@/shared/types';
import { api, readApiJson } from '@/shared/api';
import { UI_THEME_COLORS } from '@/shared/constants';
import { readDraftText } from '@/shared/chatDrafts';
import { ActionMenu } from '@/shared/ui';
import { copyTextToClipboard, getAgentDisplayName, formatAgentTuning, registerNativeBackHandler, roleDisplayName } from '@/shared/utils';
import '@/modules/agent-office/office.css';
import '@/modules/agent-office/office-conversation.css';

const PROJECT_THEMES = ['mint', 'sky', 'peach', 'plum'] as const;
const PROJECT_FILTER_STORAGE_KEY = 'office:selected-projects';

/** Restores the list workspace only when the URL does not already select a project. */
function storedProjectFilter() {
  try {
    const project = localStorage.getItem(PROJECT_FILTER_STORAGE_KEY);
    return project ? { project } : undefined;
  } catch {
    return undefined;
  }
}

/** Permission modes offered when the provider capability matrix has not loaded yet; mirrors the backend. */
const FALLBACK_PERMISSION_MODES: Record<string, PermissionMode[]> = {
  claude: ['default', 'auto', 'acceptEdits', 'bypassPermissions', 'plan'],
  cursor: ['default', 'acceptEdits', 'bypassPermissions', 'plan'],
  codex: ['default', 'acceptEdits', 'bypassPermissions'],
  gemini: ['acceptEdits', 'bypassPermissions', 'plan'],
  antigravity: ['default'],
  opencode: ['default', 'acceptEdits', 'bypassPermissions', 'plan'],
};

/** One row in the conversation's team summary: the lead or a deduplicated worker role. */
type OfficeParticipant = {
  id: string;
  executionId: string | null;
  worker?: WorkItemView;
  role?: TaskRoleTemplate;
  name: string;
  running: boolean;
  execution?: TaskExecution;
};

const TASK_PERMISSION_MODES: readonly PermissionMode[] = ['default', 'auto', 'acceptEdits', 'bypassPermissions', 'plan'];

/** Reads a persisted per-task permission mode, or null when none was stored. */
function storedPermissionMode(scope: string): PermissionMode | null {
  try {
    const stored = localStorage.getItem(`${scope}:permission`);
    return stored && (TASK_PERMISSION_MODES as readonly string[]).includes(stored) ? stored as PermissionMode : null;
  } catch {
    return null;
  }
}
function primaryIsRunning(task: TaskView) {
  const execution = task.executions.find((entry) => entry.isPrimary);
  // Runtime reconciliation distinguishes a disconnected monitor from a new live turn.
  if (execution?.status) return execution.status === 'running' || execution.status === 'waiting_approval';
  return task.bossStatus === 'running' || task.bossStatus === 'waiting_approval' || task.autoConfiguration?.status === 'planning';
}

function taskIsRunning(task: TaskView) {
  const integration = [...task.timeline].reverse().find((entry) => entry.type.startsWith('integration_') && !entry.type.startsWith('integration_coordination_'));
  const primary = task.executions.find((entry) => entry.isPrimary);
  const integrationRunning = Boolean(integration && ['integration_reviewing', 'integration_merging', 'integration_verifying'].includes(integration.type) && !pendingDecisionEvents(task).some((event) => !event.workItemId));
  if (primary?.status) return primaryIsRunning(task) || task.workItems.some((item) => item.isRunning) || integrationRunning && task.isRunning !== false;
  if (typeof task.isRunning === 'boolean') return task.isRunning;
  return primaryIsRunning(task) || task.workItems.some((item) => item.isRunning) || integrationRunning;
}

/** Ordinary chat does not resolve a decision; only explicit recovery or a newer plan supersedes it. */
function pendingDecisionEvents(task: TaskView): TaskTimelineEntry[] {
  if (task.status === 'completed' || task.status === 'archived') return [];
  return task.timeline.filter((event) => {
    if (event.payload?.superseded === true) return false;
    if (!event.type.endsWith('_coordination_blocked') && event.payload?.requiresDecision !== true) return false;
    if (event.workItemId && !task.workItems.some((item) => item.workItemId === event.workItemId)) return false;
    const answered = task.timeline.some((later) =>
      later.eventId > event.eventId &&
      (
        (['message_queued', 'user_message', 'work_item_coordination_started', 'work_item_coordination_completed', 'integration_coordination_started', 'integration_coordination_completed'].includes(later.type) &&
         Number(later.payload?.decisionEventId) === event.eventId)
      )
    );
    if (answered) return false;
    // A delayed report belongs to its original failure, even if a new run started before the report was saved.
    const failure = typeof event.payload.failureEventId === 'number' ? task.timeline.find((entry) => entry.eventId === event.payload.failureEventId && entry.eventId < event.eventId) : undefined;
    const sameScope = (entry: TaskTimelineEntry) => event.workItemId ? entry.workItemId === event.workItemId : !entry.workItemId;
    return !task.timeline.some((later) => {
      if (later.eventId <= (failure?.eventId ?? event.eventId) || later.eventId === event.eventId) return false;
      if (['work_plan_created', 'auto_configuration_started'].includes(later.type)) return true;
      if (sameScope(later)) {
        if (later.type === 'agent_switch') return true;
        if (later.type === 'execution_started' && (event.workItemId || later.executionId === task.primarySessionId)) {
          const coordination = [...task.timeline].reverse().find((entry) => sameScope(entry) && entry.eventId > (failure?.eventId ?? event.eventId) && entry.eventId < later.eventId && entry.type.includes('_coordination_'));
          // A coordinator's own recovery attempt can end in this decision; it does not supersede it.
          if (!coordination?.type.endsWith('_coordination_started')) return true;
        }
        if (!event.workItemId && ['integration_started', 'integration_reviewing', 'integration_merging', 'integration_verifying', 'integration_completed', 'integration_cancelled'].includes(later.type)) return true;
      }
      if (later.eventId <= event.eventId) return false;
      if (event.workItemId) return later.workItemId === event.workItemId && ['work_item_retried', 'work_item_started', 'work_item_delivered', 'work_item_accepted', 'work_item_cancelled', 'work_item_coordination_started', 'work_item_coordination_completed', 'work_item_coordination_blocked'].includes(later.type);
      return ['integration_started', 'integration_reviewing', 'integration_merging', 'integration_verifying', 'integration_completed', 'integration_cancelled', 'integration_coordination_started', 'integration_coordination_completed', 'integration_coordination_blocked'].includes(later.type);
    });
  }).sort((left, right) => right.eventId - left.eventId);
}

type OfficeTaskListState = { label: string; tone: 'attention' | 'failed' | 'running' | 'review' | 'complete' | 'idle'; needsAttention: boolean };

function taskListState(task: TaskView): OfficeTaskListState {
  if (task.status === 'archived') return { label: '已归档', tone: 'idle', needsAttention: false };
  if (task.status === 'completed') return { label: '已完成', tone: 'complete', needsAttention: false };
  if (pendingDecisionEvents(task).length) return { label: '等待你处理', tone: 'attention', needsAttention: true };
  if (task.executions.some((entry) => entry.isPrimary && entry.status === 'monitoring_disconnected')) return { label: '验证连接中断', tone: 'attention', needsAttention: true };
  if (task.autoConfiguration?.status === 'needs_configuration') return { label: '等待角色配置', tone: 'attention', needsAttention: true };
  if (task.autoConfiguration?.status === 'planning') return { label: '正在规划', tone: 'running', needsAttention: false };
  if (task.bossStatus === 'waiting_approval') return { label: '等待审批', tone: 'attention', needsAttention: true };
  if (taskIsRunning(task)) return { label: '执行中', tone: 'running', needsAttention: false };
  if (task.autoConfiguration?.status === 'failed') return { label: task.autoConfiguration.mode === 'team' ? '执行失败' : '规划失败', tone: 'failed', needsAttention: true };

  const integration = [...task.timeline].reverse().find((entry) => entry.type.startsWith('integration_') && !entry.type.startsWith('integration_coordination_'));
  if (integration?.type === 'integration_failed') return { label: '整合失败', tone: 'failed', needsAttention: true };
  if (integration?.type === 'integration_rework_required') return { label: '需要返工', tone: 'attention', needsAttention: true };
  if (task.workItems.some((item) => item.status === 'failed')) return { label: '执行失败', tone: 'failed', needsAttention: true };
  if (task.workItems.some((item) => item.status === 'delivered')) return { label: '待验收', tone: 'review', needsAttention: true };
  if (task.workItems.length && task.workItems.every((item) => item.status === 'accepted')) return { label: '待整合与验证', tone: 'attention', needsAttention: true };
  if (task.workItems.some((item) => item.status === 'interrupted')) return { label: '执行中断', tone: 'attention', needsAttention: true };
  if (task.workItems.some((item) => item.status === 'pending' && item.dependencies.some((id) => !task.workItems.some((dependency) => dependency.workItemId === id && ['delivered', 'accepted'].includes(dependency.status))))) return { label: '等待依赖', tone: 'idle', needsAttention: false };
  if (task.workItems.some((item) => item.status === 'pending')) return { label: '等待安排', tone: 'idle', needsAttention: false };
  return { label: '可继续', tone: 'idle', needsAttention: false };
}

function projectTheme(id: string) {
  return PROJECT_THEMES[[...id].reduce((sum, character) => sum + character.charCodeAt(0), 0) % PROJECT_THEMES.length];
}

function eventTime(timestamp: string | null | undefined) {
  if (!timestamp) return NaN;
  // Persisted SQLite times are UTC even when they omit the timezone suffix.
  return Date.parse(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d+)?$/.test(timestamp) ? `${timestamp.replace(' ', 'T')}Z` : timestamp);
}

function messageWasConfirmed(entry: TaskHistoryMessage, previousIds: string[], messages: TaskHistoryMessage[]) {
  // An identical earlier request cannot acknowledge a newly submitted message.
  return messages.some((candidate) => candidate.role === 'user' && !previousIds.includes(`${candidate.executionId}:${candidate.id}`) && (candidate.content ?? candidate.text ?? '') === entry.content && eventTime(candidate.timestamp) >= eventTime(entry.timestamp) - 1000);
}

function cleanCollabTitle(title?: string, goal?: string): string {
  const strip = (s?: string) => {
    if (!s) return '';
    return s
      .replace(/(?:【多项目协同路径】|【多项目协作路径】)[\s\S]*?(?:\n\n|$)/g, '')
      .replace(/^协同项目路径列表：[\s\S]*?(?:\n\n|$)/g, '')
      .replace(/^主项目路径：.*?(?:\n|$)/g, '')
      .replace(/^(?:【多项目协同路径】|【多项目协作路径】).*/g, '')
      .trim();
  };

  const fromTitle = strip(title);
  if (fromTitle) return fromTitle;

  const fromGoal = strip(goal);
  if (fromGoal) return fromGoal.slice(0, 80);

  return '多项目协同任务';
}

/** One ordered row of the group-chat stream: a user/agent message, a join record or a milestone event card. */
type ChatStreamRow = { key: string; at: number; type: 'message'; entry: TaskHistoryMessage } | { key: string; at: number; type: 'join'; entry: TaskHistoryMessage } | { key: string; at: number; type: 'event'; event: TaskTimelineEntry };

/** Explains cross-session queueing without treating an accepted message as a failed send. */
function projectQueueNotice(payload?: { queueReason?: unknown; blockedBy?: unknown }): string | undefined {
  if (payload?.queueReason !== 'project_busy') return undefined;
  const titles = Array.isArray(payload.blockedBy) ? payload.blockedBy.flatMap((item: unknown) => item && typeof item === 'object' && 'title' in item && typeof item.title === 'string' ? [item.title] : []).slice(0, 3) : [];
  return `已排队，等待项目中的其他会话结束${titles.length ? `：${titles.join('、')}` : ''}`;
}

/** Resolves the agents named with '@' in a draft so one message can reach several of them; longer labels match first so a nickname never shields a longer name. */
function resolveMentions(text: string, options: OfficeMentionOption[]): OfficeMentionOption[] {
  let remaining = text;
  const matched = new Set<string>();
  for (const option of [...options].sort((left, right) => right.label.length - left.label.length)) {
    const token = `@${option.label}`;
    if (remaining.includes(token)) { matched.add(option.id); remaining = remaining.split(token).join(' '.repeat(token.length)); }
  }
  return options.filter((option) => matched.has(option.id));
}

/** Used by App's /office and /office/:taskId routes as the multi-task chat workspace. */
export function AgentOfficeRoute() {
  const { taskId } = useParams<{ taskId?: string }>();
  // Keying the workspace prevents task drafts from leaking into a different task.
  return <OfficeWorkspace key={taskId ?? 'list'} />;
}

function OfficeWorkspace() {
  const { taskId } = useParams<{ taskId?: string }>();
  const isNewTask = taskId === 'new';
  const navigate = useNavigate();
  const [search, setSearch] = useSearchParams(taskId ? undefined : storedProjectFilter());
  const archive = search.get('archive') === '1';
  // Legacy links may still carry view/page params; the office now only has the chat list and one chat room.
  const office = useAgentOffice(taskId, archive);
  const { task, busy, connectionError, act } = office;
  // Stored planner errors describe the previous attempt, not a live execution lock.
  const autoStatusText = task?.autoConfiguration?.status === 'failed' && task.isRunning === false ? `上次自动分工失败（当前没有任务执行）：${task.autoConfiguration.error ?? '请重试'}` : task?.autoConfiguration?.error ?? '自动分工已完成或暂停。';
  // The optional project filter supports multiple project paths (?project=id1,id2)
  const projectParam = search.get('project') ?? '';
  const selectedProjectIds = useMemo(() => projectParam.split(',').map((id) => id.trim()).filter(Boolean), [projectParam]);
  const projectId = selectedProjectIds[0] ?? '';
  useEffect(() => {
    if (taskId) return;
    try { localStorage.setItem(PROJECT_FILTER_STORAGE_KEY, projectParam); } catch { /* URL filtering remains usable when browser storage is unavailable. */ }
  }, [taskId, projectParam]);
  // Clipboard results remain visible after the row's overflow menu closes.
  const [conversationIdCopied, setConversationIdCopied] = useState<boolean | null>(null);
  const [multiProjectDialogOpen, setMultiProjectDialogOpen] = useState(false);
  const [collabModalTask, setCollabModalTask] = useState<TaskView | null>(null);
  const [pathPopover, setPathPopover] = useState<{
    key: string;
    anchorRect: DOMRect;
    title: string;
    items: Array<{ name: string; path: string }>;
  } | null>(null);
  const [copiedPath, setCopiedPath] = useState<string | null>(null);
  const [showChatPaths, setShowChatPaths] = useState(false);
  // The workspace separates discussion from execution history and the mobile team view.
  const [conversationView, setConversationView] = useState<'conversation' | 'activity' | 'team'>('conversation');

  useEffect(() => {
    if (!pathPopover) return;
    const handlePointerDown = (e: MouseEvent | TouchEvent) => {
      const target = e.target as HTMLElement;
      if (target.closest('.office-path-popover-surface') || target.closest('.office-group-paths-popover-btn')) {
        return;
      }
      setPathPopover(null);
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setPathPopover(null);
    };
    const handleScroll = () => {
      setPathPopover(null);
    };
    document.addEventListener('mousedown', handlePointerDown);
    document.addEventListener('touchstart', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    window.addEventListener('resize', handleScroll);
    window.addEventListener('scroll', handleScroll, true);
    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
      document.removeEventListener('touchstart', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
      window.removeEventListener('resize', handleScroll);
      window.removeEventListener('scroll', handleScroll, true);
    };
  }, [pathPopover]);

  // New task project selection & multi-project collaboration
  const [newTaskProjectIds, setNewTaskProjectIds] = useState<string[]>(() => {
    if (selectedProjectIds.length > 0) return selectedProjectIds;
    return office.projects[0]?.projectId ? [office.projects[0].projectId] : [];
  });

  useEffect(() => {
    if (selectedProjectIds.length > 0) {
      setNewTaskProjectIds(selectedProjectIds);
    } else if (office.projects.length > 0) {
      setNewTaskProjectIds((prev) => (prev.length === 0 ? [office.projects[0].projectId] : prev));
    }
  }, [selectedProjectIds, office.projects]);
  const [collapsedGroupIds, setCollapsedGroupIds] = useState<Set<string>>(() => new Set());
  const toggleGroupCollapse = (id: string) => {
    setCollapsedGroupIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const [projectsExpanded, setProjectsExpanded] = useState(false);

  const userProjects = useMemo(() => {
    const real = office.projects.filter(
      (p) => !p.displayName.includes('codex-tasks-') && !p.fullPath?.includes('-worktrees') && !p.path?.includes('-worktrees')
    );
    return real.length > 0 ? real : office.projects;
  }, [office.projects]);

  const belongsToProject = useCallback((entry: typeof office.tasks[number], id: string) => {
    const isMulti = Boolean(entry.projectPaths && entry.projectPaths.length > 1);
    if (id === 'multi-project') {
      return isMulti;
    }
    if (isMulti) {
      return false;
    }
    const proj = office.projects.find((project) => project.projectId === id);
    return entry.projectId === id || (proj && proj.fullPath === entry.projectPath);
  }, [office.projects]);

  const taskCountByProject = useMemo(() => {
    const counts: Record<string, number> = {};
    for (const p of userProjects) {
      counts[p.projectId] = office.tasks.filter((t) => belongsToProject(t, p.projectId)).length;
    }
    counts['multi-project'] = office.tasks.filter((t) => belongsToProject(t, 'multi-project')).length;
    return counts;
  }, [userProjects, office.tasks, belongsToProject]);

  // Projects sorted by most recently handled activity; "全部项目" is displayed first
  const sortedProjects = useMemo(() => {
    const latestActivity = new Map<string, number>();
    for (const t of office.tasks) {
      if (!t.projectId) continue;
      const time = eventTime(t.updatedAt ?? t.createdAt ?? '');
      const prev = latestActivity.get(t.projectId) ?? 0;
      if (time > prev) {
        latestActivity.set(t.projectId, time);
      }
    }
    return [...userProjects].sort((a, b) => {
      const timeA = latestActivity.get(a.projectId) ?? 0;
      const timeB = latestActivity.get(b.projectId) ?? 0;
      if (timeA !== timeB) return timeB - timeA;
      return a.displayName.localeCompare(b.displayName);
    });
  }, [userProjects, office.tasks]);

  // Primary pills only include active projects (with tasks) or currently selected projects;
  // idle projects (0 tasks) are neatly organized inside "更多 (N)".
  const { primaryProjects, idleProjects } = useMemo(() => {
    const hasAnyTasks = office.tasks.length > 0;
    if (!hasAnyTasks) {
      return {
        primaryProjects: sortedProjects.slice(0, 5),
        idleProjects: sortedProjects.slice(5),
      };
    }
    const primary: typeof sortedProjects = [];
    const idle: typeof sortedProjects = [];
    for (const p of sortedProjects) {
      const isSelected = selectedProjectIds.includes(p.projectId);
      const hasTasks = office.tasks.some((t) => belongsToProject(t, p.projectId));
      if (isSelected || hasTasks) {
        primary.push(p);
      } else {
        idle.push(p);
      }
    }
    return { primaryProjects: primary, idleProjects: idle };
  }, [sortedProjects, selectedProjectIds, office.tasks]);

  // Search is user intent and stays available while server snapshots refresh.
  const [query, setQuery] = useState('');
  const [attentionOnly, setAttentionOnly] = useState(false);
  // Selection identifies a task-local employee; native back closes the panel first.
  const [selected, setSelected] = useState<string | null>(null);
  // Modal draft ownership retains the selected worker while editing its work.
  const [form, setForm] = useState<{ mode: 'create' | 'assign' | 'edit' | 'rework'; workerId?: string; initialGoal?: string } | null>(null);
  const draftScope = `office:${taskId ?? 'list'}`;
  const [message, setMessage] = useOfficeDraft(draftScope);
  // Explicit routing choice is persisted per task and checked again for every message.
  const [autoAssignRoles, setAutoAssignRoles] = useState(() => {
    try { return localStorage.getItem(`${draftScope}:auto-assign`) !== 'false'; } catch { return true; }
  });
  // Permission mode chosen in the composer; persisted per task and sent with each turn.
  const [permissionMode, setPermissionMode] = useState<PermissionMode>(() => storedPermissionMode(draftScope) ?? 'acceptEdits');
  // Provider capability matrix decides which permission modes the picker offers.
  const [providerPermissionModes, setProviderPermissionModes] = useState<Record<string, PermissionMode[]>>({});
  // Global worker roles offered by the "add role" picker; loaded once per task.
  const [roleCatalog, setRoleCatalog] = useState<TaskRoleTemplate[]>([]);
  // A reply keeps the original author and excerpt beside the composer until accepted or cancelled.
  const [replyTo, setReplyTo] = useState<TaskHistoryMessage | null>(null);
  // Local echoes keep submitted messages visible until authoritative history confirms them, even when that read is slow.
  const [pendingMessages, setPendingMessages] = useState<Array<{ entry: TaskHistoryMessage; status: 'sending' | 'sent' | 'failed'; previousIds: string[]; queued?: boolean; queueNotice?: string }>>([]);
  // Participant filter only narrows visible history and never changes message authors.
  const [historyFilter, setHistoryFilter] = useState('all');
  // Approval answer drafts survive employee panel closure.
  const [approvalDrafts, setApprovalDrafts] = useState<Record<string, string>>({});
  // The existing settings dialog retains real account, model and service management.
  const [settingsTab, setSettingsTab] = useState<string | null>(null);
  // Task metadata edits can open from either a chat row or the fixed toolbar.
  const [editingTask, setEditingTask] = useState<TaskView | null>(null);
  // Skill preview is isolated from execution so opening it cannot trigger a model run.
  const [skillOpen, setSkillOpen] = useState(false);
  // A project can be created from the chat list when none matches a new task yet.
  const [projectCreateOpen, setProjectCreateOpen] = useState(false);
  const [globalModelDialogOpen, setGlobalModelDialogOpen] = useState(false);
  // The 员工工作志 drawer overlays the current chat; it reads its data when opened.
  const [recordsOpen, setRecordsOpen] = useState(false);
  // Chat polling follows new replies only while the reader remains near the latest message.
  const [unreadReplies, setUnreadReplies] = useState(false);
  const appRef = useRef<HTMLDivElement>(null);
  const menuRef = useRef<HTMLDetailsElement>(null);
  const conversationRef = useRef<HTMLDivElement>(null);
  const followConversation = useRef(true);
  // Layout changes are not user scroll intent: preserve following across new bubbles and phone keyboards.
  const conversationLayout = useRef({ height: 0, contentHeight: 0 });
  const previousHistory = useRef('');
  const syncConversationPosition = useCallback(() => {
    const area = conversationRef.current;
    if (!area) return;
    if (followConversation.current) area.scrollTop = area.scrollHeight;
    conversationLayout.current = { height: area.clientHeight, contentHeight: area.scrollHeight };
  }, []);
  useEffect(() => {
    // Native chrome follows the office surface; leaving restores the shared-screen theme.
    document.documentElement.dataset.officeTheme = 'light';
    document.querySelector('meta[name="theme-color"]')?.setAttribute('content', UI_THEME_COLORS.office);
    document.querySelector('meta[name="apple-mobile-web-app-status-bar-style"]')?.setAttribute('content', 'default');
    return () => {
      delete document.documentElement.dataset.officeTheme;
      const dark = document.documentElement.classList.contains('dark');
      document.querySelector('meta[name="theme-color"]')?.setAttribute('content', dark ? UI_THEME_COLORS.dark : UI_THEME_COLORS.light);
      document.querySelector('meta[name="apple-mobile-web-app-status-bar-style"]')?.setAttribute('content', dark ? 'black-translucent' : 'default');
    };
  }, []);
  useEffect(() => {
    try { localStorage.setItem(`${draftScope}:auto-assign`, String(autoAssignRoles)); } catch { /* Draft routing remains usable without browser storage. */ }
  }, [draftScope, autoAssignRoles]);
  // Adopt the stored or server permission mode once per task; a later choice wins locally.
  const adoptedPermissionTask = useRef<string | null>(null);
  useEffect(() => {
    if (!task || adoptedPermissionTask.current === task.taskId) return;
    adoptedPermissionTask.current = task.taskId;
    setPermissionMode(storedPermissionMode(draftScope) ?? task.permissionMode ?? 'acceptEdits');
  }, [task, draftScope]);
  useEffect(() => {
    let cancelled = false;
    void api.providers.capabilities().then((response) => response.json()).then((body: { data?: { providers?: Array<{ provider: string; permissionModes?: string[] }> } }) => {
      if (cancelled || !Array.isArray(body?.data?.providers)) return;
      const modes: Record<string, PermissionMode[]> = {};
      for (const capability of body.data.providers) if (Array.isArray(capability.permissionModes)) modes[capability.provider] = capability.permissionModes.filter((mode): mode is PermissionMode => (TASK_PERMISSION_MODES as readonly string[]).includes(mode));
      if (Object.keys(modes).length) setProviderPermissionModes(modes);
    }).catch(() => { /* Fall back to the static provider matrix when capabilities cannot be read. */ });
    return () => { cancelled = true; };
  }, []);
  // The add-role picker offers global worker roles that are not already in this task.
  useEffect(() => {
    if (!taskId) return;
    let cancelled = false;
    void api.tasks.roles().then(readApiJson<{ data: TaskRoleTemplate[] }>).then((result) => { if (!cancelled && Array.isArray(result.data)) setRoleCatalog(result.data); }).catch(() => { /* The picker stays empty when roles cannot be read. */ });
    return () => { cancelled = true; };
  }, [taskId]);
  const listUrl = `/office${archive ? '?archive=1' : ''}`;
  const newChatUrl = `/office/new${selectedProjectIds.length ? `?project=${encodeURIComponent(selectedProjectIds.join(','))}` : ''}`;
  const clearProjectFilter = useCallback(() => { setQuery(''); setAttentionOnly(false); const params = new URLSearchParams(search); params.delete('project'); params.delete('view'); params.delete('page'); params.delete('section'); params.delete('action'); setSearch(params); }, [search, setSearch]);

  const updateSelectedProjects = useCallback((ids: string[]) => {
    const params = new URLSearchParams(search);
    if (ids.length) {
      params.set('project', ids.join(','));
    } else {
      params.delete('project');
    }
    setSearch(params);
  }, [search, setSearch]);

  const toggleProject = useCallback((id: string) => {
    const next = selectedProjectIds.length === 1 && selectedProjectIds[0] === id ? [] : [id];
    updateSelectedProjects(next);
  }, [selectedProjectIds, updateSelectedProjects]);

  useEffect(() => {
    const update = () => { if (appRef.current) appRef.current.dataset.hidden = String(document.hidden); };
    update();
    document.addEventListener('visibilitychange', update);
    return () => document.removeEventListener('visibilitychange', update);
  }, []);
  useEffect(() => {
    const dismiss = (event: PointerEvent) => {
      const menu = menuRef.current;
      if (menu?.open && !menu.contains(event.target as Node)) menu.open = false;
    };
    const escape = (event: KeyboardEvent) => { if (event.key === 'Escape' && menuRef.current) menuRef.current.open = false; };
    document.addEventListener('pointerdown', dismiss);
    document.addEventListener('keydown', escape);
    return () => { document.removeEventListener('pointerdown', dismiss); document.removeEventListener('keydown', escape); };
  }, []);
  useEffect(() => {
    // Mobile keyboards can cover fixed dialogs in a WebView; size them to the visible viewport.
    const viewport = window.visualViewport;
    const sync = () => {
      document.documentElement.style.setProperty('--office-visual-height', `${viewport?.height ?? window.innerHeight}px`);
      document.documentElement.style.setProperty('--office-visual-top', `${viewport?.offsetTop ?? 0}px`);
    };
    sync();
    viewport?.addEventListener('resize', sync);
    viewport?.addEventListener('scroll', sync);
    window.addEventListener('resize', sync);
    return () => {
      viewport?.removeEventListener('resize', sync);
      viewport?.removeEventListener('scroll', sync);
      window.removeEventListener('resize', sync);
      document.documentElement.style.removeProperty('--office-visual-height');
      document.documentElement.style.removeProperty('--office-visual-top');
    };
  }, []);
  useEffect(() => registerNativeBackHandler(() => {
    if (form || settingsTab || projectCreateOpen || multiProjectDialogOpen || editingTask || skillOpen || recordsOpen || globalModelDialogOpen) return false;
    if (menuRef.current?.open) { menuRef.current.open = false; return true; }
    if (selected) { setSelected(null); return true; }
    if (recordsOpen) { setRecordsOpen(false); return true; }
    if (taskId) { navigate(listUrl); return true; }
    if (projectId) { clearProjectFilter(); return true; }
    return false;
  }, 1), [form, settingsTab, projectCreateOpen, multiProjectDialogOpen, editingTask, skillOpen, recordsOpen, globalModelDialogOpen, selected, taskId, projectId, search, setSearch, navigate, listUrl, clearProjectFilter]);

  const disabled = busy || Boolean(connectionError) || task?.status === 'archived';
  const selectedWorker = task?.workItems.find((item) => item.workItemId === selected);
  const formWorker = task?.workItems.find((item) => item.workItemId === form?.workerId);
  const soloRole = task?.selectedRoles?.find((role) => role.kind === 'solo');
  const leadRole = soloRole ?? task?.selectedRoles?.find((role) => role.kind === 'boss');
  const roleForWorker = (item: WorkItemView) => task?.selectedRoles?.find((role) => item.roleId ? role.roleId === item.roleId : role.kind === 'worker' && role.name === item.title);
  const leadName = roleDisplayName(leadRole, 'Boss');
  // The chat list is one flat stream across projects; the optional filter narrows it.
  const baseTasks = useMemo(() => {
    if (selectedProjectIds.length === 0) return office.tasks;
    return office.tasks.filter((entry) => selectedProjectIds.some((id) => belongsToProject(entry, id)));
  }, [office.tasks, selectedProjectIds, belongsToProject]);
  const matchingTasks = baseTasks.filter((entry) => `${entry.title} ${entry.goal ?? ''}`.toLowerCase().includes(query.toLowerCase()));
  const attentionTaskCount = baseTasks.filter((entry) => taskListState(entry).needsAttention).length;
  const visibleTasks = matchingTasks.filter((entry) => !attentionOnly || taskListState(entry).needsAttention)
    .sort((left, right) => eventTime(right.updatedAt ?? right.createdAt) - eventTime(left.updatedAt ?? left.createdAt));
  const conversationMessages = useMemo(() => [...office.history.messages, ...pendingMessages.filter((pending) => !messageWasConfirmed(pending.entry, pending.previousIds, office.history.messages)).map((pending) => pending.entry)].sort((left, right) => eventTime(left.timestamp) - eventTime(right.timestamp)), [office.history.messages, pendingMessages]);
  const textMessages = conversationMessages.filter((entry) => (entry.kind === 'text' || entry.kind === 'error' || entry.kind === 'status') && (entry.content || entry.text || entry.images?.length || entry.files?.length) && (historyFilter === 'all' || entry.executionId === historyFilter));
  const messageActivity = useMemo(() => {
    const grouped = new Map<string, TaskHistoryMessage[]>();
    const pending = new Map<string, TaskHistoryMessage[]>();
    const lastMessage = new Map<string, TaskHistoryMessage>();
    const sourceOrder = new Map(conversationMessages.map((entry, index) => [entry, index]));
    const visibleIds = new Set(textMessages.map((entry) => `${entry.executionId}:${entry.id}`));
    // Records only decorate an author message that is still inside the current turn.
    // Trailing records after a newer request become their own author bubble instead of
    // appearing above the request they answer.
    let lastUserIndex = -1;
    const flushPending = () => {
      for (const [executionId, activity] of pending) {
        const anchor = lastMessage.get(executionId);
        const anchorIndex = anchor ? sourceOrder.get(anchor) ?? -1 : -1;
        const key = anchor && anchorIndex > lastUserIndex ? `${anchor.executionId}:${anchor.id}` : 'unattached';
        grouped.set(key, [...(grouped.get(key) ?? []), ...activity]);
      }
      pending.clear();
    };
    for (const entry of conversationMessages) {
      if (historyFilter !== 'all' && entry.executionId !== historyFilter) continue;
      const key = `${entry.executionId}:${entry.id}`;
      if (visibleIds.has(key)) {
        // Work completed before a new user request belongs to the previous turn.
        if (entry.role === 'user') flushPending();
        grouped.set(key, [...(grouped.get(key) ?? []), ...(pending.get(entry.executionId) ?? [])]);
        pending.delete(entry.executionId);
        if (entry.role === 'user') lastUserIndex = sourceOrder.get(entry)!;
        else lastMessage.set(entry.executionId, entry);
      } else if (entry.kind !== 'status' && entry.kind !== 'text' && entry.kind !== 'error') {
        pending.set(entry.executionId, [...(pending.get(entry.executionId) ?? []), entry]);
      }
    }
    // Never attach execution records to a user request or another execution.
    flushPending();
    for (const activity of grouped.values()) {
      activity.sort((left, right) => sourceOrder.get(left)! - sourceOrder.get(right)!);
    }
    return grouped;
  }, [conversationMessages, historyFilter, textMessages]);
  const primaryRunning = Boolean(task && primaryIsRunning(task));
  const primaryDisconnected = Boolean(task?.executions.some((entry) => entry.isPrimary && entry.status === 'monitoring_disconnected'));
  // Replanning must wait for all writers, even while the coordinator itself is idle.
  const leadMessageRunning = Boolean(primaryRunning || primaryDisconnected || task && autoAssignRoles && taskIsRunning(task));
  // One row per role: several work items can share a role, and the row is "running" if any of them is.
  const participants = useMemo<OfficeParticipant[]>(() => {
    if (!task) return [];
    const byKey = new Map<string, OfficeParticipant>();
    const add = (person: OfficeParticipant) => {
      const key = person.role?.roleId ? `role:${person.role.roleId}` : person.id === 'boss' ? 'role:boss' : `item:${person.id}`;
      const existing = byKey.get(key);
      if (existing) {
        if (person.running && !existing.running) byKey.set(key, person);
        return;
      }
      byKey.set(key, person);
    };
    add({ id: 'boss', executionId: task.primarySessionId, role: leadRole, name: leadName, running: Boolean(primaryRunning), execution: task.executions.find((entry) => entry.isPrimary) });
    for (const item of task.workItems) {
      const owner = task.selectedRoles?.find((role) => item.roleId ? role.roleId === item.roleId : role.kind === 'worker' && role.name === item.title);
      add({ id: item.workItemId, executionId: item.assigneeSessionId, worker: item, role: owner, name: roleDisplayName(owner, item.title), running: item.isRunning, execution: task.executions.find((entry) => entry.sessionId === item.assigneeSessionId) });
    }
    return [...byKey.values()];
  }, [task, leadRole, leadName, primaryRunning]);
  // Worker roles that can still join this task through the conversation.
  const addableRoles = useMemo(() => roleCatalog.filter((role) => role.kind === 'worker' && !(task?.selectedRoles ?? []).some((selectedRole) => selectedRole.roleId === role.roleId)), [roleCatalog, task?.selectedRoles]);
  // Permission modes the active provider supports, from the capability matrix or the static fallback.
  const availablePermissionModes = providerPermissionModes[task?.provider ?? ''] ?? FALLBACK_PERMISSION_MODES[task?.provider ?? ''] ?? ['default'];
  // Persists the composer's permission choice locally and on the task so worker turns inherit it.
  const changePermissionMode = (mode: PermissionMode) => {
    if (!task) return;
    setPermissionMode(mode);
    try { localStorage.setItem(`${draftScope}:permission`, mode); } catch { /* Keep the choice in memory when storage is unavailable. */ }
    void act(() => api.tasks.update(task.taskId, { permissionMode: mode }), '权限模式已更新');
  };
  // Every agent a message can reach: the lead plus each assigned worker, shown in the composer's @ list.
  const mentionOptions = useMemo<OfficeMentionOption[]>(() => {
    if (!task) return [];
    const lead: OfficeMentionOption = {
      id: 'boss',
      label: leadName,
      animalId: leadRole?.animalId ?? 'lion',
      agent: agentKindFor({ provider: task.provider, credentialId: task.executions.find((entry) => entry.isPrimary)?.credentialId, credentials: office.credentials }),
      workItemId: null,
      running: leadMessageRunning,
      role: leadRole,
    };
    const workers = task.workItems.map((item): OfficeMentionOption => {
      const owner = task.selectedRoles?.find((role) => item.roleId ? role.roleId === item.roleId : role.kind === 'worker' && role.name === item.title);
      return {
        id: item.assigneeSessionId ?? item.workItemId,
        label: roleDisplayName(owner, item.title),
        animalId: owner?.animalId ?? 'cat',
        agent: agentKindFor({ provider: item.provider, credentialId: item.credentialId, credentials: office.credentials }),
        workItemId: item.workItemId,
        running: item.isRunning,
        role: owner,
      };
    });
    return [lead, ...workers];
  }, [task, leadName, leadRole, leadMessageRunning, office.credentials]);
  // '@' targets drive routing; with none named the message still goes to the lead.
  const decisions = task ? pendingDecisionEvents(task) : [];
  const mentionedTargets = resolveMentions(message, mentionOptions);
  const replyWorker = replyTo ? task?.workItems.find((item) => item.workItemId === replyTo.workItemId || item.assigneeSessionId === replyTo.executionId) : undefined;
  const activeTargets = mentionedTargets.length ? mentionedTargets : replyWorker ? mentionOptions.filter((option) => option.workItemId === replyWorker.workItemId) : mentionOptions.filter((option) => option.id === 'boss');
  const runningTargets = activeTargets.filter((option) => option.running);
  // A disconnected native run still queues input, but is not an ordinary live turn with a stop/send toggle.
  const composerRunningTargets = runningTargets.filter((option) => !(option.id === 'boss' && primaryDisconnected));
  const stopRole = (workerId?: string) => {
    if (!task) return;
    void act(() => workerId ? api.tasks.stopWorkItem(workerId) : task.primarySessionId ? api.tasks.stopBoss(task.taskId, task.primarySessionId) : api.tasks.stop(task.taskId), workerId || task.primarySessionId ? '已请求停止所选角色；其他角色继续工作' : '已请求停止任务');
  };
  const lastIntegration = task ? [...task.timeline].reverse().find((entry) => entry.type.startsWith('integration_') && !entry.type.startsWith('integration_coordination_')) : undefined;
  const integrationStage = lastIntegration ? task?.isRunning === false && ['integration_reviewing', 'integration_merging', 'integration_verifying'].includes(lastIntegration.type) ? '上次整合未结束，当前没有任务在执行，可重新提交审查。' : ({ integration_reviewing: 'Boss 正在审查', integration_merging: '正在串行整合改动', integration_verifying: '正在验证整合结果', integration_completed: '整合与验证完成', integration_failed: '整合或验证失败，请查看执行记录', integration_rework_required: 'Boss 要求返工，完成后再提交验收' } as Record<string, string>)[lastIntegration.type] : undefined;
  const taskContext = task ? (() => {
    if (task.status === 'archived') return { state: 'archived', title: '已归档', detail: '此任务可查看历史记录；恢复后可以继续执行。', action: null as 'approvals' | 'review' | 'conversation' | null, reviewWorkItemId: null as string | null };
    if (office.approvals.length) return { state: 'attention', title: `${office.approvals.length} 项待你处理`, detail: '审批或补充回答会暂停对应 Agent，处理后它会继续。', action: 'approvals' as const, reviewWorkItemId: null };
    if (decisions.length) return { state: 'attention', title: '负责人等待你的决策', detail: typeof decisions[0].payload.reason === 'string' ? decisions[0].payload.reason : '有无法自动解决的问题，请查看对话中的原因和建议，回复你的处理决定。', action: 'conversation' as const, reviewWorkItemId: null };
    if (primaryDisconnected) return { state: 'attention', title: '验证连接中断', detail: '后台可能仍在执行，正在恢复连接并确认结果。', action: null, reviewWorkItemId: null };
    if (task.autoConfiguration?.status === 'planning') return { state: 'planning', title: '正在安排团队', detail: '正在分析需求、选择角色并自动配置 Agent，分工生成后会立即开始执行。', action: null, reviewWorkItemId: null };
    if (task.autoConfiguration?.status === 'needs_configuration') return { state: 'attention', title: '等待角色 Agent', detail: '没有可用的默认或规划 Agent，请先在设置中添加 API Key。', action: null, reviewWorkItemId: null };
    if (task.autoConfiguration?.status === 'failed' && task.autoConfiguration.mode !== 'team') return { state: 'failed', title: '分工遇到问题', detail: `${autoStatusText}。回到对话发送新要求后，系统会自动重新规划。`, action: null, reviewWorkItemId: null };
    if (taskIsRunning(task)) return { state: 'running', title: '团队执行中', detail: integrationStage && task.isRunning !== false && ['integration_reviewing', 'integration_merging', 'integration_verifying'].includes(lastIntegration?.type ?? '') ? integrationStage : `${participants.filter((person) => person.running).length} 个角色正在工作；你可以继续补充要求。`, action: null, reviewWorkItemId: null };
    if (task.status === 'completed') return { state: 'complete', title: '任务已完成', detail: '工作单验收、改动整合和项目验证均已完成。', action: 'conversation' as const, reviewWorkItemId: null };
    if (lastIntegration?.type === 'integration_failed') return { state: 'failed', title: '整合遇到问题', detail: typeof lastIntegration.payload.error === 'string' ? lastIntegration.payload.error : '成果尚未整合，请查看对话中的错误记录。', action: 'conversation' as const, reviewWorkItemId: null };
    const firstFailed = task.workItems.find((item) => item.status === 'failed' || item.status === 'interrupted');
    if (firstFailed) return { state: 'failed', title: firstFailed.status === 'interrupted' ? '有工作单已中断' : '有工作单执行失败', detail: '查看执行记录后，可以重试对应工作或继续补充要求。', action: 'review' as const, reviewWorkItemId: firstFailed.workItemId };
    if (task.status === 'failed') return { state: 'failed', title: '任务执行失败', detail: '本次执行未能完成，请查看动态中的错误记录后重试。', action: 'conversation' as const, reviewWorkItemId: null };
    const firstDelivered = task.workItems.find((item) => item.status === 'delivered');
    if (firstDelivered) return { state: 'review', title: '交付待验收', detail: '负责人会自动审查并验收交付，再整合改动和验证结果。', action: 'review' as const, reviewWorkItemId: firstDelivered.workItemId };
    if (task.workItems.length > 0 && task.workItems.every((item) => item.status === 'accepted')) return { state: 'review', title: '工作单已验收', detail: 'Boss 完成改动整合和项目验证后，任务才算完成。', action: 'conversation' as const, reviewWorkItemId: null };
    return null;
  })() : null;
  const handleTaskContextAction = () => {
    if (taskContext?.action === 'approvals') setSelected(office.approvals[0]?.workItemId ?? 'boss');
    else if (taskContext?.action === 'review' && taskContext.reviewWorkItemId) setSelected(taskContext.reviewWorkItemId);
    else if (taskContext?.action === 'conversation') { appRef.current?.querySelector<HTMLTextAreaElement>('.office-composer textarea')?.focus(); }
  };
  const workerLabel = (id: string) => task?.workItems.find((item) => item.assigneeSessionId === id)?.title ?? (task?.executions.find((entry) => entry.sessionId === id)?.role === 'worker' ? '员工' : leadName);
  const toggleArchive = () => {
    setAttentionOnly(false);
    const params = new URLSearchParams(search);
    if (archive) params.delete('archive'); else params.set('archive', '1');
    setSearch(params);
  };
  // The team deduplicates members, but every concurrent work item needs its own status and stop action.
  const liveParticipants: OfficeParticipant[] = [
    ...participants.filter((person) => person.id === 'boss' && person.running),
    ...(task?.workItems ?? []).filter((item) => item.isRunning).map((item) => ({
      id: item.workItemId, executionId: item.assigneeSessionId, worker: item,
      role: roleForWorker(item), name: roleDisplayName(roleForWorker(item), item.title), running: true,
      execution: task?.executions.find((entry) => entry.sessionId === item.assigneeSessionId),
    })),
  ].filter((person) => historyFilter === 'all' || person.executionId === historyFilter);
  const liveExecutingMap = useMemo(() => {
    const map = new Map<string, { status: string; onStop: () => void; latestMessageId?: string; hasMessageInStream: boolean }>();
    for (const person of liveParticipants) {
      const execution = person.execution;
      const item = person.worker;
      const startedTime = eventTime(item?.startedAt ?? execution?.startedAt);
      const latest = [...office.history.messages].reverse().find((entry) => entry.executionId === person.executionId && entry.kind !== 'status' && (!Number.isFinite(startedTime) || eventTime(entry.timestamp) >= startedTime));
      const waiting = office.approvals.some((approval: TaskApproval) => approval.executionId === person.executionId);
      const provider = execution?.provider ?? item?.provider ?? task?.provider;
      const credentialId = execution?.credentialId ?? item?.credentialId;
      const brand = agentKindFor({ provider, credentialId, credentials: office.credentials });
      const tuning = formatAgentTuning(execution?.model ?? item?.model, execution?.effort, execution?.fastMode);
      const agentDetails = [getAgentDisplayName(brand), tuning].filter(Boolean).join(' · ');
      const statusDesc = waiting ? '等待你的审批或回答' : person.id === 'boss' && task?.autoConfiguration?.status === 'planning' ? '正在分析需求并安排角色' : latest?.kind === 'tool_use' ? `执行工具：${latest.toolName ?? '工具'}` : latest?.kind === 'thinking' ? '正在思考' : '正在处理任务';
      const status = [agentDetails, statusDesc].filter(Boolean).join(' · ');
      // A new live turn must not put a spinner on a previous turn's validation reply.
      const personMessages = person.executionId ? textMessages.filter((m) => m.executionId === person.executionId && m.role !== 'user' && (!Number.isFinite(startedTime) || eventTime(m.timestamp) >= startedTime)) : [];
      const latestMsg = personMessages.at(-1);
      if (person.executionId) {
        map.set(person.executionId, {
          status,
          onStop: () => stopRole(person.worker?.workItemId ?? undefined),
          latestMessageId: latestMsg?.id,
          hasMessageInStream: Boolean(latestMsg),
        });
      }
    }
    return map;
  }, [liveParticipants, office.history.messages, office.approvals, office.credentials, task?.autoConfiguration?.status, task?.provider, textMessages, stopRole]);
  const sendNewTask = useCallback(async (content: string, attachments: ChatAttachment[] = []): Promise<boolean> => {
    if (!content.trim() && !attachments.length) return false;
    const targetProjectIds = newTaskProjectIds.length > 0
      ? newTaskProjectIds
      : office.projects[0]?.projectId ? [office.projects[0].projectId] : [];
    if (!targetProjectIds.length) {
      void office.refresh();
      throw new Error('请先添加或选择项目路径以开始协作。');
    }
    const allProjectPaths = targetProjectIds
      .map((id) => office.projects.find((p) => p.projectId === id)?.fullPath)
      .filter((p): p is string => Boolean(p));

    return await act(async () => {
      let defaultAgent: TaskDefaultAgent | null = null;
      try {
        const defaultRes = await api.tasks.defaultAgent().then(readApiJson<{ data: TaskDefaultAgent | null }>);
        defaultAgent = defaultRes.data;
      } catch {
        defaultAgent = null;
      }

      const agentPayload = defaultAgent?.provider || defaultAgent?.credentialId
        ? {
            provider: defaultAgent.provider ?? undefined,
            model: defaultAgent.model ?? undefined,
            openCodeServerId: defaultAgent.openCodeServerId ?? undefined,
            credentialId: defaultAgent.credentialId ?? undefined,
            effort: defaultAgent.effort ?? undefined,
            fastMode: defaultAgent.fastMode,
          }
        : office.credentials[0]
        ? { credentialId: office.credentials[0].credentialId, provider: 'opencode' as const }
        : { provider: 'codex' as const };

      const isMultiProject = targetProjectIds.length > 1;
      const response = await api.tasks.createAuto({
        projectId: targetProjectIds[0],
        projectIds: targetProjectIds,
        projectPaths: allProjectPaths,
        extraProjectPaths: isMultiProject ? allProjectPaths.slice(1) : undefined,
        title: content.trim().slice(0, 80),
        goal: content.trim(),
        attachments: attachments.length ? attachments : undefined,
        ...agentPayload,
      });
      const result = await readApiJson<{ data: TaskView }>(response);
      setMessage('');
      navigate(`/office/${encodeURIComponent(result.data.taskId)}`);
      return response;
    }, targetProjectIds.length > 1 ? '多项目协同群聊已开启，Boss 开始跨项目规划与分工' : '新任务群聊已开启，Boss 开始规划与分工');
  }, [newTaskProjectIds, office.projects, office.credentials, act, setMessage, navigate, office]);

  const send = async (content: string, attachments: ChatAttachment[]): Promise<boolean> => {
    if (isNewTask) {
      return sendNewTask(content, attachments);
    }
    if (!task || busy || connectionError || (!content.trim() && !attachments.length)) return false;
    const submittedDraft = message;
    const submittedReply = replyTo;
    const mentioned = resolveMentions(content, mentionOptions);
    const submittedReplyWorker = submittedReply ? task.workItems.find((item) => item.workItemId === submittedReply.workItemId || item.assigneeSessionId === submittedReply.executionId) : undefined;
    const targets = mentioned.length ? mentioned : submittedReplyWorker ? mentionOptions.filter((option) => option.workItemId === submittedReplyWorker.workItemId) : activeTargets;
    if (!targets.length) return false;
    const quoted = submittedReply ? `针对 ${submittedReply.authorName ?? workerLabel(submittedReply.executionId)} 的消息（${submittedReply.id}）：\n> ${(submittedReply.content ?? submittedReply.text ?? '').slice(0, 2000).replace(/\n/g, '\n> ')}\n\n` : '';
    const feedback = `${quoted}${content.trim()}`;
    const firstTarget = targets[0];
    const targetWorker = task.workItems.find((item) => item.workItemId === firstTarget.workItemId);
    const executionId = targetWorker?.assigneeSessionId ?? task.primarySessionId ?? `task:${task.taskId}`;
    // HTTP WebViews lack randomUUID; this temporary UI key is not a security token.
    const pendingId = globalThis.crypto?.randomUUID?.() ?? `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
    const optimistic: TaskHistoryMessage = { id: `office-pending:${pendingId}`, sessionId: executionId, executionId, provider: targetWorker?.provider ?? task.provider ?? leadRole?.provider ?? 'codex', roleInTask: firstTarget.workItemId ? 'worker' : 'main', role: 'user', kind: 'text', content: feedback || (firstTarget.workItemId ? '请查看附件并完成相关返工。' : '请查看附件。'), timestamp: new Date().toISOString(), workItemId: firstTarget.workItemId, images: attachments.filter((attachment) => attachment.mimeType?.startsWith('image/')), files: attachments.filter((attachment) => !attachment.mimeType?.startsWith('image/')) };
    setPendingMessages((current) => [...current.filter((pending) => pending.status !== 'failed' && !messageWasConfirmed(pending.entry, pending.previousIds, office.history.messages)), { entry: optimistic, status: 'sending', previousIds: office.history.messages.map((entry) => `${entry.executionId}:${entry.id}`) }]);
    followConversation.current = true;
    setHistoryFilter('all');
    const outcomes: Array<{ queued?: boolean; steered?: boolean; queueReason?: 'project_busy'; blockedBy?: Array<{ title: string }> }> = [];
    const sent = await act(async () => {
      let response: Response | null = null;
      for (const target of targets) {
        // Messages aimed at a running role are always queued; the `引导` action on the queued bubble steers them instead.
        const mode = target.running ? 'queue' : 'send';
        response = target.workItemId
          ? await api.tasks.reworkWorkItem(target.workItemId, { feedback: feedback || '请查看附件并完成相关返工。', ...(mode !== 'send' ? { mode } : {}), ...(attachments.length ? { attachments } : {}) })
          : await api.tasks.message(task.taskId, { content: feedback || '请查看附件。', autoAssignRoles, ...(mode !== 'send' ? { mode } : {}), ...(attachments.length ? { attachments } : {}) });
        if (!response.ok) break;
        const result = await response.clone().json().catch(() => ({})) as { data?: (typeof outcomes)[number] };
        outcomes.push(result.data ?? {});
      }
      return response!;
    }, () => outcomes.some((outcome) => outcome.queued) ? projectQueueNotice(outcomes.find((outcome) => outcome.queueReason === 'project_busy')) ?? '消息已排队，当前工作结束后继续处理' : outcomes.some((outcome) => outcome.steered) ? '引导消息已送达，角色继续工作' : targets.length > 1 ? `已同时发送给 ${targets.length} 个角色` : targets.some((target) => target.workItemId) ? '返工要求已提交，后台将按依赖和并发安排继续' : '指令已发送');
    setPendingMessages((current) => current.map((pending) => pending.entry.id === optimistic.id ? { ...pending, status: sent ? 'sent' : 'failed', queued: sent && outcomes.some((outcome) => outcome.queued), queueNotice: projectQueueNotice(outcomes.find((outcome) => outcome.queueReason === 'project_busy')) } : pending));
    if (sent) {
      // A response must never erase text typed while that request was in flight.
      if (readDraftText(draftScope) === submittedDraft) {
        setMessage('');
      }
      setReplyTo((current) => current === submittedReply ? null : current);
      followConversation.current = true;
      if (conversationRef.current) conversationRef.current.scrollTop = conversationRef.current.scrollHeight;
      setUnreadReplies(false);
    }
    return sent;
  };

  // A queued message can be guided right away: this removes it from the queue and delivers the same ask with steer mode.
  const steerQueued = async (entry: TaskHistoryMessage) => {
    if (!task || busy || connectionError) return;
    const content = entry.content ?? '';
    const attachments = [...(entry.images ?? []), ...(entry.files ?? [])];
    if (!content.trim() && !attachments.length) return;
    const worker = entry.workItemId ? task.workItems.find((item) => item.workItemId === entry.workItemId) : undefined;
    await act(async () => worker
      ? api.tasks.reworkWorkItem(worker.workItemId, { feedback: content, mode: 'steer', ...(attachments.length ? { attachments } : {}) })
      : api.tasks.message(task.taskId, { content, autoAssignRoles: false, mode: 'steer', ...(attachments.length ? { attachments } : {}) }), '引导消息已送达，角色继续工作');
  };

  useLayoutEffect(() => {
    if (!conversationRef.current) return;
    const last = conversationMessages.at(-1);
    const fingerprint = `${conversationMessages.length}:${last?.id ?? ''}:${last?.content ?? ''}`;
    const changed = fingerprint !== previousHistory.current;
    previousHistory.current = fingerprint;
    if (followConversation.current) {
      if (unreadReplies) setUnreadReplies(false);
    } else if (changed && !unreadReplies) setUnreadReplies(true);
    // Run before paint so browser anchoring cannot mistake added content for an intentional upward scroll.
    syncConversationPosition();
  }, [conversationMessages, task?.bossStatus, task?.autoConfiguration?.status, task?.workItems, office.approvals, syncConversationPosition, unreadReplies]);

  useLayoutEffect(() => {
    const area = conversationRef.current;
    if (!area) return;
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(syncConversationPosition);
    observer?.observe(area);
    // Expanding or collapsing a work record resizes the message, not the scroller, so ResizeObserver never sees it.
    // A capturing listener (the toggle event does not bubble) re-syncs the pinned position without a visible jump.
    const onToggle = () => syncConversationPosition();
    area.addEventListener('toggle', onToggle, true);
    window.addEventListener('resize', syncConversationPosition);
    return () => { observer?.disconnect(); area.removeEventListener('toggle', onToggle, true); window.removeEventListener('resize', syncConversationPosition); };
  }, [task?.taskId, syncConversationPosition]);

  // The ordered chat stream merges text bubbles, join records and milestone event cards by time.
  const chatStream: ChatStreamRow[] = (() => {
    const rows: ChatStreamRow[] = [];
    for (const entry of textMessages) rows.push({ key: `${entry.executionId}:${entry.id}`, at: eventTime(entry.timestamp), type: 'message', entry });
    for (const entry of textMessages) {
      if (entry.kind === 'status' && entry.text === 'employee_joined') rows.push({ key: `join:${entry.executionId}:${entry.id}`, at: eventTime(entry.timestamp), type: 'join', entry });
    }
    if (historyFilter === 'all' && task) {
      for (const event of task.timeline) {
        // Current decisions live together after the latest replies, independently of history filters.
        if (!CHAT_EVENT_TYPES.has(event.type) || decisions.some((decision) => decision.eventId === event.eventId)) continue;
        rows.push({ key: `event:${event.eventId}`, at: eventTime(event.createdAt), type: 'event', event });
      }
    }
    if (task) {
      const orphaned = messageActivity.get('unattached') ?? [];
      const executionIds = new Set([...orphaned.map((entry) => entry.executionId), ...liveParticipants.filter((person) => !liveExecutingMap.get(person.executionId ?? '')?.hasMessageInStream).map((person) => person.executionId ?? `live:${person.id}`)]);
      for (const executionId of executionIds) {
        const person = liveParticipants.find((candidate) => (candidate.executionId ?? `live:${candidate.id}`) === executionId);
        const records = orphaned.filter((entry) => entry.executionId === executionId);
        const first = records[0];
        const timestamp = first?.timestamp ?? person?.worker?.startedAt ?? person?.execution?.startedAt ?? task.updatedAt ?? task.createdAt ?? new Date().toISOString();
        // Older transcripts can contain tools before the author's first status/text message.
        const entry: TaskHistoryMessage = {
          ...first, id: `activity:${executionId}`, executionId, sessionId: executionId,
          role: 'assistant', kind: 'status', timestamp,
          roleInTask: person ? (person.id === 'boss' ? 'main' : 'worker') : first?.roleInTask ?? 'worker',
          provider: first?.provider ?? person?.worker?.provider ?? task.provider,
          authorName: first?.authorName ?? person?.name ?? workerLabel(executionId),
          authorRoleId: first?.authorRoleId ?? person?.role?.roleId,
          authorAnimalId: first?.authorAnimalId ?? person?.role?.animalId,
          workItemId: person?.worker?.workItemId ?? first?.workItemId,
          content: person?.id === 'boss' && task.autoConfiguration?.status === 'planning' ? '正在分析需求并分配人员' : person ? '正在执行工作' : '执行工作记录',
        };
        rows.push({ key: entry.id, at: eventTime(timestamp), type: 'message', entry });
      }
    }
    return rows.sort((left, right) => left.at - right.at);
  })();

  // Quick review actions offered directly on the delivery event cards.
  const acceptWorkItem = (workItemId: string) => { void act(() => api.tasks.acceptWorkItem(workItemId), '此工作单已验收；任务仍需整合验证'); };
  const mergeWorkItem = (workItemId: string) => { void act(() => api.tasks.mergeWorkItem(workItemId), '员工改动整合请求已完成，请检查结果'); };
  const retryWorkItem = (workItemId: string) => { void act(() => api.tasks.retryWorkItem(workItemId), '重试已提交，后台将按依赖和并发安排继续'); };
  const quoteTag = (tag: string) => {
    const ask = `请延续之前 #${tag} 方向的方案，并与既有实现保持一致。`;
    setMessage(message.trim() ? `${message.trim()}\n${ask}` : ask);
    setRecordsOpen(false);
    window.requestAnimationFrame(() => appRef.current?.querySelector<HTMLTextAreaElement>('.office-composer textarea')?.focus());
  };
  // Decision confirmation goes directly to the lead and never consumes the independent chat draft.
  const submitDecision = async (eventId: number, content: string): Promise<void> => {
    if (!task || disabled || !decisions.some((event) => event.eventId === eventId)) throw new Error('当前问题暂时无法提交，请稍后重试。');
    let submissionError: unknown;
    const sent = await act(async () => {
      try {
        const response = await api.tasks.message(task.taskId, { content, decisionEventId: eventId, autoAssignRoles: false, ...(mentionOptions.find((option) => option.id === 'boss')?.running ? { mode: 'queue' as const } : {}) });
        // Preserve the API's exact error for this question while act retains its shared action lock and refresh.
        await readApiJson(response.clone());
        return response;
      } catch (error) {
        submissionError = error;
        throw error;
      }
    }, '决策已提交，负责人会继续协调');
    if (!sent) throw submissionError ?? new Error('提交未完成，请稍后重试。');
  };

  const failedWorker = task?.workItems.find((item) => item.status === 'failed' || item.status === 'interrupted');
  const isTaskFailedOrInterrupted = Boolean(
    task && !primaryDisconnected && !decisions.length && !taskIsRunning(task) && (
      task.status === 'failed' ||
      task.autoConfiguration?.status === 'failed' ||
      Boolean(failedWorker) ||
      taskContext?.state === 'failed'
    )
  );

  const handleRetryTask = async () => {
    if (!task || busy || Boolean(connectionError)) return;
    if (task.autoConfiguration?.status === 'failed' && task.autoConfiguration.mode !== 'team') {
      await act(() => api.tasks.retryAuto(task.taskId), '正在重新进行需求拆解与角色分配');
    } else if (failedWorker) {
      await act(() => api.tasks.retryWorkItem(failedWorker.workItemId), `正在重试 ${failedWorker.title} 的工作`);
    } else {
      await act(() => api.tasks.message(task.taskId, { content: '请继续执行未完成的任务，保持既有进展并继续推进。' }), '已通知团队继续执行任务');
    }
  };
  const taskActivityLabel = decisions.length ? '等待你处理' : primaryDisconnected ? '验证连接中断' : task && taskIsRunning(task) ? '执行中' : '';

  return <div ref={appRef} className={`office-root office-app ${projectId || task?.projectId ? `office-theme-${projectTheme(projectId || task?.projectId || '')}` : ''}`}>
    <header className="office-header">
      {taskId ? <Link to={listUrl} aria-label="返回对话列表" className="office-header-back"><ArrowLeft size={19} /></Link> : selectedProjectIds.length ? <button className="office-header-back" aria-label="全部任务" onClick={clearProjectFilter}><ArrowLeft size={19} /></button> : <MessageSquare size={20} aria-hidden="true" />}
      <div className="office-header-title">
        <h1 title={isNewTask ? (newTaskProjectIds.length > 1 ? '多项目协同新对话' : '新任务群聊') : taskId ? (task ? cleanCollabTitle(task.title, task.goal ?? undefined) : '任务') : '协作办公室'}>
          {isNewTask ? (newTaskProjectIds.length > 1 ? '多项目协同新对话' : '新任务群聊') : taskId ? (() => {
            const displayTitle = task ? cleanCollabTitle(task.title, task.goal ?? undefined) : '任务';
            return displayTitle.length > 32 ? `${displayTitle.slice(0, 32)}…` : displayTitle;
          })() : '协作办公室'}
        </h1>
        <small>
          {isNewTask
            ? (newTaskProjectIds.length > 1
                ? `跨项目协作模式 · 共同管理 ${newTaskProjectIds.map((id) => office.projects.find((p) => p.projectId === id)?.displayName).filter(Boolean).join('、')}`
                : '企业微信群聊协作模式 · 团队就绪')
            : taskId
            ? (task
                ? (task.projectPaths && task.projectPaths.length > 1
                    ? `多项目协同 · ${task.projectPaths.map((p) => p.split('/').filter(Boolean).pop()).join(' + ')}${taskActivityLabel ? ` · ${taskActivityLabel}` : ''}`
                    : `${task.projectName ?? task.projectPath ?? '正在加载项目'}${taskActivityLabel ? ` · ${taskActivityLabel}` : ''}`)
                : '正在加载任务')
            : `${baseTasks.filter((entry) => taskIsRunning(entry)).length} 个执行中 · ${baseTasks.length} 个${archive ? '归档' : '进行中'}任务`}
        </small>
      </div>
      <div className="office-header-quick-actions" style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
        <button
          type="button"
          className="office-header-icon-btn"
          aria-label="模型与 Agent 优先级配置"
          title="模型与 Agent 优先级配置"
          onClick={() => setGlobalModelDialogOpen(true)}
          style={{ background: 'transparent', border: 'none', cursor: 'pointer', display: 'flex', alignItems: 'center', padding: '6px', borderRadius: '6px', color: 'inherit' }}
        >
          <Cpu size={20} />
        </button>
      </div>
      <details ref={menuRef} className="office-more"><summary aria-label="更多操作"><MoreHorizontal size={20} /></summary><div className="office-more-menu" onClick={(event) => { if ((event.target as HTMLElement).closest('button, a') && menuRef.current) menuRef.current.open = false; }}>
        <button aria-label="模型与 Agent 优先级配置" onClick={() => setGlobalModelDialogOpen(true)}>模型与 Agent 优先级</button>
        {task
          ? <>
            <Link to={listUrl}>对话列表</Link>
            <button disabled={disabled} onClick={() => setRecordsOpen(true)}>员工工作志</button>
            <button disabled={busy || Boolean(connectionError)} onClick={() => setEditingTask(task)}>编辑 / 删除任务</button>
            <button disabled={busy || Boolean(connectionError)} onClick={() => setSkillOpen(true)}>转为 Skill</button>
            <button disabled={disabled} onClick={() => { void act(() => api.tasks.stop(task.taskId), soloRole ? '已请求停止 Agent' : '已请求停止 Boss 与全部员工'); }}>{soloRole ? '停止 Agent' : '停止团队'}</button>
            <button disabled={busy || Boolean(connectionError)} onClick={() => { void (async () => { if (await act(() => api.tasks.update(task.taskId, { status: task.status === 'archived' ? 'active' : 'archived' }), task.status === 'archived' ? '任务已恢复' : '任务已归档')) navigate(listUrl); })(); }}>{task.status === 'archived' ? '恢复任务' : '归档任务'}</button>
          </>
          : <>
            <button disabled={disabled} onClick={() => setForm({ mode: 'create' })}>新建任务</button>
            <button onClick={() => setProjectCreateOpen(true)} disabled={Boolean(projectId)}><Plus size={15} />新建项目</button>
            <button onClick={toggleArchive}>{archive ? '查看进行中任务' : '查看归档任务'}</button>
          </>}
        <button aria-label="设置与账户" onClick={() => setSettingsTab('agents')}>设置与账户</button>
        <button aria-label="刷新实际状态" onClick={() => { void office.refresh(); }}>刷新状态</button>
        <Link to="/" aria-label="旧 Agent 对话">旧 Agent 对话</Link>
      </div></details>
    </header>
    <div className="office-status-region" aria-live="polite">
      {connectionError && <div className="office-alert" role="alert">连接失败，保留上次状态：{connectionError}<button onClick={() => { void office.refresh(); }}>重连</button></div>}
      {office.actionError && <div className="office-alert" role="alert">{office.actionError}</div>}
      {office.notice && <div className="office-notice" role="status">{office.notice}</div>}
      {conversationIdCopied !== null && <div className={conversationIdCopied ? 'office-notice' : 'office-alert'} role={conversationIdCopied ? 'status' : 'alert'}>{conversationIdCopied ? '对话 ID 已复制' : '复制对话 ID 失败，请重试'}</div>}
    </div>
    {!taskId
      ? <main className="office-home-content office-chat-list-page" aria-label="任务对话列表">
        <section className="office-project-filter-bar" aria-label="项目路径选择">
          <div className="office-project-filter-header">
            <div className="office-project-filter-title-wrap">
              <span className="office-project-filter-title">项目工作区</span>
            </div>
            <div className="office-project-filter-actions">
              {userProjects.length > 1 && (
                <button
                  type="button"
                  className="office-mode-toggle"
                  onClick={() => {
                    setCollabModalTask(null);
                    setMultiProjectDialogOpen(true);
                  }}
                  title="选择多个项目发起跨项目协同对话"
                >
                  多项目协同
                </button>
              )}
              <button
                type="button"
                className="office-add-project-btn"
                onClick={() => setProjectCreateOpen(true)}
              >
                添加项目
              </button>
            </div>
          </div>
          <div className="office-project-pills">
            <button
              type="button"
              className={`office-project-pill ${selectedProjectIds.length === 0 ? 'active' : ''}`}
              onClick={() => updateSelectedProjects([])}
            >
              全部项目
              <span className="office-project-count">{office.tasks.length}</span>
            </button>
            {taskCountByProject['multi-project'] > 0 && (
              <button
                type="button"
                className={`office-project-pill office-project-pill-multi ${selectedProjectIds.includes('multi-project') ? 'active' : ''}`}
                onClick={() => updateSelectedProjects(selectedProjectIds.includes('multi-project') ? [] : ['multi-project'])}
                title="仅查看多项目协同"
              >
                <span className="office-project-pill-name">多项目协同</span>
                <span className="office-pill-multi-tag">多项目</span>
                <span className="office-project-count">{taskCountByProject['multi-project']}</span>
              </button>
            )}
            {(projectsExpanded ? sortedProjects : primaryProjects).map((proj) => {
              const isSelected = selectedProjectIds.includes(proj.projectId);
              const projTaskCount = office.tasks.filter((t) => belongsToProject(t, proj.projectId)).length;
              return (
                <button
                  key={proj.projectId}
                  type="button"
                  className={`office-project-pill ${isSelected ? 'active' : ''}`}
                  title={proj.fullPath}
                  onClick={() => toggleProject(proj.projectId)}
                >
                  <span className="office-project-pill-name">{proj.displayName}</span>
                  <span className="office-project-count">{projTaskCount}</span>
                </button>
              );
            })}
            {idleProjects.length > 0 && (
              <button
                type="button"
                className={`office-project-fold-btn ${projectsExpanded ? 'is-expanded' : ''}`}
                onClick={() => setProjectsExpanded((prev) => !prev)}
                title={projectsExpanded ? '收起暂无任务的项目' : `展开其余 ${idleProjects.length} 个项目`}
                aria-expanded={projectsExpanded}
              >
                <span>{projectsExpanded ? '收起' : `展开 (${idleProjects.length})`}</span>
                {projectsExpanded ? <ChevronUp size={12} /> : <ChevronDown size={12} />}
              </button>
            )}
          </div>
        </section>
        <div className="office-list-filters">
          <div className="office-search-box">
            <Search size={13} className="office-search-icon" aria-hidden />
            <input
              type="search"
              aria-label="搜索任务对话"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="搜索任务名称或目标..."
            />
          </div>
          {attentionTaskCount > 0 && (
            <button
              type="button"
              className={`office-filter-pill ${attentionOnly ? 'active' : ''}`}
              aria-pressed={attentionOnly}
              onClick={() => setAttentionOnly((previous) => !previous)}
            >
              需处理 ({attentionTaskCount})
            </button>
          )}
        </div>
        {office.loading && <p className="office-empty" role="status">正在加载任务对话…</p>}
        {!office.loading && !visibleTasks.length && (query || archive) && (
          <div className="office-empty">
            <h2>{query ? '没有匹配的任务' : '没有归档任务'}</h2>
            {query && <p>尝试其他名称或目标。</p>}
          </div>
        )}
        <div className="office-conversation-list">
          {(() => {
            const renderTaskRow = (entry: TaskView) => {
              const taskState = taskListState(entry);
              const teamRoles: Array<TaskRoleTemplate | { roleId: string; name: string; animalId: string; responsibility: string; kind?: string }> = entry.selectedRoles && entry.selectedRoles.length > 0
                ? entry.selectedRoles
                : entry.workItems.map((w) => ({ roleId: w.workItemId, name: w.title, animalId: 'cat', responsibility: '', kind: 'worker' as const }));
              const leadRole = teamRoles.find((r) => r.kind === 'boss') ?? teamRoles.find((r) => r.kind !== 'worker') ?? teamRoles[0];
              const collaboratorRoles = teamRoles.filter((r) => r !== leadRole && r.kind !== 'boss');
              const allMembers = [
                ...(leadRole ? [leadRole] : []),
                ...collaboratorRoles,
              ];
              const displayRoles = allMembers.filter((role, index, self) =>
                index === self.findIndex((r) => (r.roleId && r.roleId === role.roleId) || (r.name && r.name === role.name))
              );

              const cleanTitle = cleanCollabTitle(entry.title, entry.goal ?? undefined);
              const cleanGoal = (entry.goal || '')
                .replace(/(?:【多项目协同路径】|【多项目协作路径】)[\s\S]*?(?:\n\n|$)/g, '')
                .replace(/^协同项目路径列表：[\s\S]*?(?:\n\n|$)/g, '')
                .replace(/^主项目路径：.*?(?:\n|$)/g, '')
                .replace(/^(?:【多项目协同路径】|【多项目协作路径】).*/g, '')
                .trim();

              const isGoalDuplicate = !cleanGoal
                || cleanGoal === cleanTitle
                || (cleanTitle.length > 4 && (cleanGoal.startsWith(cleanTitle.slice(0, 10)) || cleanTitle.startsWith(cleanGoal.slice(0, 10))));

              const displayGoal = !isGoalDuplicate
                ? cleanGoal
                : entry.workItems.length > 0
                ? `包含 ${entry.workItems.length} 项协作开发工作项`
                : '员工团队已就绪，发送消息即可分配工作';

              const cardContent = (
                <div className="office-chat-list-copy">
                  {/* Row 1: 标题 */}
                  <div className="office-chat-list-title-row">
                    <strong className="office-chat-list-title">{cleanTitle}</strong>
                  </div>

                  {/* Row 2: 概要 */}
                  <p className="office-chat-list-goal">{displayGoal.slice(0, 90)}</p>

                  {/* Row 3: 角色（去掉名字，只保留头像） 状态 时间 */}
                  <div className="office-chat-list-row3">
                    <div className="office-chat-list-row3-left">
                      {displayRoles.length > 0 && (
                        <div className="office-team-avatars">
                          {displayRoles.map((r, idx) => {
                            const isLead = r === leadRole || r.kind === 'boss';
                            return (
                              <span
                                key={r.roleId ?? `${r.name}-${idx}`}
                                className={`office-team-avatar-item ${isLead ? 'is-lead' : ''}`}
                                title={r.responsibility ? `${r.name}: ${r.responsibility}` : r.name}
                              >
                                <AnimalAvatar
                                  animalId={r.animalId ?? (isLead ? 'lion' : 'cat')}
                                  role={r as any}
                                  size={20}
                                />
                              </span>
                            );
                          })}
                        </div>
                      )}
                      <span className={`office-task-status-tag office-task-status-${taskState.tone}`}>{taskState.label}</span>
                    </div>
                    <div className="office-chat-list-row3-right">
                      <time className="office-chat-list-time" dateTime={entry.updatedAt ?? entry.createdAt ?? undefined}>
                        {new Date(eventTime(entry.updatedAt ?? entry.createdAt) || Date.now()).toLocaleString([], { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })}
                      </time>
                    </div>
                  </div>
                </div>
              );

              return (
                <article key={entry.taskId} className="office-chat-list-row">
                  <Link to={`/office/${encodeURIComponent(entry.taskId)}`} className="office-chat-list-link" aria-label={`打开任务对话：${cleanTitle}`}>
                    {cardContent}
                  </Link>
                  <ActionMenu
                    label="更多"
                    ariaLabel={`更多：${cleanTitle}`}
                    variant="ghost"
                    className="office-task-row-menu"
                    triggerClassName="office-task-card-more"
                    menuClassName="office-root office-task-menu-surface"
                    portal
                    items={[
                      { key: 'copy-id', label: '复制对话 ID', icon: Copy, onSelect: () => { void copyTextToClipboard(entry.taskId).then(setConversationIdCopied); } },
                      { key: 'manage', label: '编辑 / 删除任务', icon: Pencil, disabled: busy || Boolean(connectionError), onSelect: () => setEditingTask(entry) },
                    ]}
                  />
                </article>
              );
            };

            if (userProjects.length === 0) {
              return (
                <div className="office-project-group">
                  <div className="office-project-group-body">
                    {visibleTasks.map((entry) => renderTaskRow(entry))}
                  </div>
                </div>
              );
            }

            const activeProjects = selectedProjectIds.length > 0
              ? sortedProjects.filter((p) => selectedProjectIds.includes(p.projectId))
              : sortedProjects;

            const multiProjectGroups: Array<{
              groupKey: string;
              projectPaths: string[];
              projectNames: string[];
              projectIds: string[];
              tasks: TaskView[];
            }> = [];

            const multiGroupMap = new Map<string, typeof multiProjectGroups[number]>();
            for (const task of visibleTasks) {
              if (!task.projectPaths || task.projectPaths.length <= 1) continue;
              const sortedPaths = [...task.projectPaths].sort();
              const groupKey = `multi:${sortedPaths.join(':::')}`;
              let group = multiGroupMap.get(groupKey);
              if (!group) {
                const projectNames = sortedPaths.map((p) => {
                  return office.projects.find((proj) => proj.fullPath === p || proj.path === p)?.displayName || p.split('/').filter(Boolean).pop() || p;
                });
                const projectIds = office.projects
                  .filter((proj) => {
                    const p = proj.fullPath || proj.path;
                    return Boolean(p && sortedPaths.includes(p));
                  })
                  .map((proj) => proj.projectId);
                group = {
                  groupKey,
                  projectPaths: sortedPaths,
                  projectNames,
                  projectIds,
                  tasks: [],
                };
                multiGroupMap.set(groupKey, group);
                multiProjectGroups.push(group);
              }
              group.tasks.push(task);
            }

            const isMultiGroupVisible = (group: typeof multiProjectGroups[number]) => {
              if (selectedProjectIds.length === 0) return true;
              if (selectedProjectIds.includes('multi-project')) return true;
              return group.projectIds.some((id) => selectedProjectIds.includes(id));
            };

            const visibleMultiGroups = multiProjectGroups.filter(isMultiGroupVisible);

            return <>
              {visibleMultiGroups.map((group) => {
                const isCollapsed = collapsedGroupIds.has(group.groupKey);
                const groupTitle = group.projectNames.join(' + ');
                return (
                  <div className={`office-project-group is-multi-project ${isCollapsed ? 'is-collapsed' : ''}`} key={group.groupKey}>
                    <div
                      className="office-project-group-header"
                      onClick={() => toggleGroupCollapse(group.groupKey)}
                      role="button"
                      tabIndex={0}
                      aria-expanded={!isCollapsed}
                      aria-label={`多项目协同分组：${groupTitle} (${group.tasks.length} 个任务)`}
                    >
                      <div className="office-project-group-lead">
                        <span className={`office-group-chevron ${isCollapsed ? 'is-collapsed' : ''}`} aria-hidden="true">
                          <ChevronDown size={12} />
                        </span>
                        <div className="office-group-info-wrap">
                          <div className="office-group-title-row">
                            <span className="office-pill-multi-tag">多项目</span>
                            <strong className="office-group-title">{groupTitle}</strong>
                            <span className="office-group-badge">{group.tasks.length}</span>
                          </div>
                        </div>
                      </div>
                      <div className="office-project-group-actions" onClick={(e) => e.stopPropagation()}>
                        <button
                          type="button"
                          className={`office-group-paths-popover-btn ${pathPopover?.key === group.groupKey ? 'is-active' : ''}`}
                          aria-label={`查看关联项目 (${group.projectPaths.length})`}
                          title="查看关联项目完整路径"
                          onClick={(e) => {
                            e.preventDefault();
                            e.stopPropagation();
                            const rect = e.currentTarget.getBoundingClientRect();
                            setPathPopover((prev) => (prev?.key === group.groupKey ? null : {
                              key: group.groupKey,
                              anchorRect: rect,
                              title: `${groupTitle} · 关联项目 (${group.projectPaths.length})`,
                              items: group.projectPaths.map((path) => {
                                const projName = office.projects.find((p) => p.fullPath === path || p.path === path)?.displayName || path.split('/').filter(Boolean).pop();
                                return { name: projName || '', path };
                              }),
                            }));
                          }}
                        >
                          <FolderGit2 size={13} />
                          <span className="office-group-paths-btn-text">{group.projectPaths.length}个项目</span>
                        </button>
                        <button
                          type="button"
                          className="office-group-add-btn"
                          aria-label="发起新对话"
                          title={`在 ${groupTitle} 发起新协同对话`}
                          onClick={() => {
                            if (group.projectIds.length >= 2) {
                              navigate(`/office/new?project=${encodeURIComponent(group.projectIds.join(','))}`);
                            } else {
                              setMultiProjectDialogOpen(true);
                            }
                          }}
                        >
                          <MessageSquarePlus size={14} />
                        </button>
                      </div>
                    </div>
                    {!isCollapsed && (
                      <div className="office-project-group-body">
                        {group.tasks.map((entry) => renderTaskRow(entry))}
                      </div>
                    )}
                  </div>
                );
              })}
              {activeProjects.map((proj) => {
                const groupTasks = visibleTasks.filter((t) => belongsToProject(t, proj.projectId));
                const isCollapsed = collapsedGroupIds.has(proj.projectId);
                if (query && groupTasks.length === 0) return null;
                if (selectedProjectIds.length === 0 && groupTasks.length === 0) return null;
                return (
                  <div className={`office-project-group ${isCollapsed ? 'is-collapsed' : ''}`} key={proj.projectId}>
                    <div
                      className="office-project-group-header"
                      onClick={() => toggleGroupCollapse(proj.projectId)}
                      role="button"
                      tabIndex={0}
                      aria-expanded={!isCollapsed}
                      aria-label={`项目分组：${proj.displayName} (${groupTasks.length} 个任务)`}
                    >
                      <div className="office-project-group-lead">
                        <span className={`office-group-chevron ${isCollapsed ? 'is-collapsed' : ''}`} aria-hidden="true">
                          <ChevronDown size={12} />
                        </span>
                        <div className="office-group-info-wrap">
                          <div className="office-group-title-row">
                            <strong className="office-group-title">{proj.displayName}</strong>
                            <span className="office-group-badge">{groupTasks.length}</span>
                          </div>
                        </div>
                      </div>
                      <div className="office-project-group-actions" onClick={(e) => e.stopPropagation()}>
                        {proj.fullPath && (
                          <button
                            type="button"
                            className={`office-group-paths-popover-btn ${pathPopover?.key === proj.projectId ? 'is-active' : ''}`}
                            aria-label={`查看项目路径：${proj.displayName}`}
                            title="查看项目路径"
                            onClick={(e) => {
                              e.preventDefault();
                              e.stopPropagation();
                              const rect = e.currentTarget.getBoundingClientRect();
                              setPathPopover((prev) => (prev?.key === proj.projectId ? null : {
                                key: proj.projectId,
                                anchorRect: rect,
                                title: `${proj.displayName} · 本地路径`,
                                items: [{ name: proj.displayName, path: proj.fullPath! }],
                              }));
                            }}
                          >
                            <Folder size={13} />
                            <span className="office-group-paths-btn-text">路径</span>
                          </button>
                        )}
                        <button
                          type="button"
                          className="office-group-add-btn"
                          aria-label="发起新对话"
                          title={`在 ${proj.displayName} 发起新对话`}
                          onClick={() => navigate(`/office/new?project=${encodeURIComponent(proj.projectId)}`)}
                        >
                          <MessageSquarePlus size={14} />
                        </button>
                      </div>
                    </div>
                    {!isCollapsed && (
                      <div className="office-project-group-body">
                        {groupTasks.length > 0 ? (
                          groupTasks.map((entry) => renderTaskRow(entry))
                        ) : (
                          <div className="office-group-empty">
                            <span>暂无任务对话</span>
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                );
              })}
              {(() => {
                const unassignedTasks = visibleTasks.filter((t) => (!t.projectPaths || t.projectPaths.length <= 1) && !userProjects.some((p) => belongsToProject(t, p.projectId)));
                if (unassignedTasks.length === 0 || selectedProjectIds.length > 0) return null;
                return (
                  <div className="office-project-group" key="unassigned">
                    <div
                      className="office-project-group-header"
                      onClick={() => toggleGroupCollapse('unassigned')}
                      role="button"
                      tabIndex={0}
                      aria-expanded={!collapsedGroupIds.has('unassigned')}
                      aria-label="其他任务"
                    >
                      <div className="office-project-group-lead">
                        <span className={`office-group-chevron ${collapsedGroupIds.has('unassigned') ? 'is-collapsed' : ''}`} aria-hidden="true">
                          <ChevronDown size={12} />
                        </span>
                        <strong className="office-group-title">其他任务</strong>
                        <span className="office-group-badge">
                          {unassignedTasks.length}
                        </span>
                      </div>
                    </div>
                    {!collapsedGroupIds.has('unassigned') && (
                      <div className="office-project-group-body">
                        {unassignedTasks.map((entry) => renderTaskRow(entry))}
                      </div>
                    )}
                  </div>
                );
              })()}
            </>;
          })()}
        </div>
      </main>
      : isNewTask
      ? <main className="office-task-workspace office-new-task-workspace">
        {newTaskProjectIds.length > 1 ? (
          <section className="office-chat-multi-paths-bar is-new-task" aria-label="协同项目详情">
            <div className="office-chat-multi-paths-lead">
              <Layers size={13} className="office-chat-multi-paths-icon" aria-hidden />
              <strong className="office-chat-multi-paths-title">多项目协同</strong>
              <span className="office-chat-multi-paths-count">
                共同管理 {newTaskProjectIds.length} 个项目
              </span>
            </div>
            <button
              type="button"
              className="office-chat-multi-paths-btn"
              onClick={() => setShowChatPaths((prev) => !prev)}
              aria-expanded={showChatPaths}
              title={showChatPaths ? '收起项目详情' : '展开查看关联项目与路径'}
            >
              <span>{showChatPaths ? '收起项目' : `查看项目 (${newTaskProjectIds.length})`}</span>
              {showChatPaths ? <ChevronUp size={11} /> : <ChevronDown size={11} />}
            </button>
            {showChatPaths && (
              <div className="office-chat-multi-paths-drawer is-new-task">
                {newTaskProjectIds.map((id) => {
                  const proj = office.projects.find((p) => p.projectId === id);
                  return (
                    <div key={id} className="office-chat-path-card">
                      <span className="office-chat-path-proj">{proj?.displayName ?? id}</span>
                      <span className="office-chat-path-sep">:</span>
                      <code className="office-chat-path-val">{proj?.fullPath || proj?.path || '无本地路径'}</code>
                    </div>
                  );
                })}
              </div>
            )}
          </section>
        ) : (
          (() => {
            const currentProj = office.projects.find((p) => p.projectId === newTaskProjectIds[0]) || office.projects[0];
            return currentProj ? (
              <section className="office-chat-multi-paths-bar is-single-project" aria-label="当前项目">
                <div className="office-chat-multi-paths-lead">
                  <FolderGit2 size={13} className="office-chat-multi-paths-icon" aria-hidden />
                  <strong className="office-chat-multi-paths-title">{currentProj.displayName}</strong>
                  {currentProj.fullPath && (
                    <span className="office-chat-multi-paths-count" title={currentProj.fullPath}>
                      {currentProj.fullPath}
                    </span>
                  )}
                </div>
              </section>
            ) : null;
          })()
        )}
        <div className="office-work-content" data-view="conversation">
          <section className="office-conversation-content">
            <div ref={conversationRef} className="office-messages office-chat-room" aria-label="新任务聊天室">
              <div className="office-welcome-card">
                <div className="office-welcome-avatars">
                  <AnimalAvatar animalId="lion" role={{ name: 'Boss' } as any} size={42} />
                  <AnimalAvatar animalId="cat" role={{ name: '研发员工' } as any} size={36} />
                  <AnimalAvatar animalId="dog" role={{ name: '测试员工' } as any} size={36} />
                  <AnimalAvatar animalId="owl" role={{ name: '审查员工' } as any} size={36} />
                </div>
                <h3>{newTaskProjectIds.length > 1 ? '协作办公室 · 多项目协同群聊已就绪' : '协作办公室 · 团队群聊已就绪'}</h3>
                <p className="office-welcome-desc">
                  {newTaskProjectIds.length > 1
                    ? `当前为跨项目协同对话，已共同关联管理：${newTaskProjectIds.map((id) => office.projects.find((p) => p.projectId === id)?.displayName).filter(Boolean).join('、')}。\n向员工下达工作任务，团队将在多项目上下文中协同规划与执行。`
                    : '你是团队老板，直接在下方输入框向员工下达工作任务即可开工。\n无需手动配置 Agent 关系，系统会自动进行需求拆解并由专业员工协同执行。'}
                </p>
                <div className="office-welcome-features">
                  <span className="office-feature-pill">🧠 自动分工调度</span>
                  <span className="office-feature-pill">{newTaskProjectIds.length > 1 ? '🌐 跨项目联合上下文' : '任务上下文共享'}</span>
                  <span className="office-feature-pill">方案与成果留存</span>
                  <span className="office-feature-pill">🏷️ 员工工作志打标</span>
                </div>
                <div className="office-welcome-suggestions">
                  <small>快捷任务示例（点击填入输入框）：</small>
                  <div className="office-suggestion-chips">
                    <button type="button" onClick={() => setMessage('请分析当前项目的架构与依赖，并梳理出优化建议')}>📊 架构梳理与建议</button>
                    <button type="button" onClick={() => setMessage('请为核心模块补充单元测试并验证执行')}>🧪 补充单元测试</button>
                    <button type="button" onClick={() => setMessage('请根据最新需求重构功能模块，保证既有逻辑稳定')}>⚡ 重构功能模块</button>
                    <button type="button" onClick={() => setRecordsOpen(true)}>📚 从员工工作志复用方案</button>
                  </div>
                </div>
              </div>
            </div>
          </section>
        </div>
        <div className="office-composer-container">
          <OfficeComposer
            active={!form && !recordsOpen}
            value={message}
            onChange={setMessage}
            onSend={(content, attachments) => sendNewTask(content, attachments)}
            disabled={Boolean(connectionError) || office.projects.length === 0}
            busy={busy}
            placeholder={office.projects.length === 0 ? '请先在顶部添加项目文件夹…' : '直接输入任务目标（按 Enter 发送），团队将自动接单并协作…'}
            submitLabel="发送"
            toolbarOptions={
              <label className="office-auto-assign-switch" title="根据任务需求自动安排所需角色">
                <input
                  type="checkbox"
                  role="switch"
                  aria-label="自动分配角色"
                  checked={autoAssignRoles}
                  disabled={busy}
                  onChange={(event) => setAutoAssignRoles(event.target.checked)}
                />
                <span className="office-switch-track" aria-hidden />
                <span>自动分工</span>
              </label>
            }
          />
        </div>
      </main>
      : <main className="office-task-workspace">
        {office.loading && !task && <p className="office-empty" role="status">正在加载任务…</p>}
        {!office.loading && !task && <div className="office-empty"><p>无法打开任务，请重试或返回对话列表。</p><Link to="/office">返回对话列表</Link><button onClick={() => { void office.refresh(); }}>重试</button></div>}
        {task && <>
          {task.status === 'archived' && <div className="office-alert">这是归档任务，仅供查看。恢复任务后可继续执行。</div>}
          <div className="office-work-content" data-view="conversation">
            <section className="office-conversation-content office-discussion-workspace" data-panel={conversationView}>
              <div className="office-conversation-controls">
                <div className="office-controls-toolbar">
                  <div className="office-team-bar">
                    <nav className="office-workspace-tabs" aria-label="协作工作区">
                      <button type="button" aria-current={conversationView === 'conversation' ? 'page' : undefined} onClick={() => setConversationView('conversation')}><MessageSquare size={15} />讨论</button>
                      <button type="button" aria-current={conversationView === 'activity' ? 'page' : undefined} onClick={() => setConversationView('activity')}><Layers size={15} />动态<span>{task.timeline.filter((event) => CHAT_EVENT_TYPES.has(event.type)).length}</span></button>
                      <button type="button" className="office-team-tab" aria-current={conversationView === 'team' ? 'page' : undefined} onClick={() => setConversationView('team')}>团队<span>{participants.length}</span></button>
                    </nav>
                    {task.projectPaths && task.projectPaths.length > 1 && (
                      <details className="office-team-multi-projects" open={showChatPaths} onToggle={(e) => setShowChatPaths((e.currentTarget as HTMLDetailsElement).open)}>
                        <summary aria-label="查看关联项目" title={showChatPaths ? '收起关联项目详情' : '展开查看关联项目与路径'}>
                          <Layers size={12} className="office-team-multi-icon" aria-hidden />
                          <span>多项目 ({task.projectPaths.length})</span>
                          <ChevronDown size={11} className="office-team-multi-chevron" aria-hidden />
                        </summary>
                        <div className="office-team-multi-popover">
                          <div className="office-team-multi-popover-header">
                            <strong>关联协同项目 ({task.projectPaths.length})</strong>
                          </div>
                          <div className="office-team-multi-popover-list">
                            {task.projectPaths.map((path) => {
                              const projName = office.projects.find((proj) => proj.fullPath === path || proj.path === path)?.displayName || path.split('/').filter(Boolean).pop();
                              return (
                                <div key={path} className="office-team-multi-popover-item">
                                  <span className="office-team-multi-popover-name">{projName}</span>
                                  <span className="office-team-multi-popover-sep">:</span>
                                  <code className="office-team-multi-popover-code" title={path}>{path}</code>
                                </div>
                              );
                            })}
                          </div>
                        </div>
                      </details>
                    )}
                  </div>
                  <details className="office-conversation-options">
                    <summary aria-label="筛选对话"><Filter size={13} aria-hidden /><span>筛选对话</span></summary>
                    <div className="office-conversation-options-popover">
                      <WebChoicePicker label="显示人员" value={historyFilter} onChange={setHistoryFilter} options={[{ value: 'all', label: '全部历史（保留原作者）' }, ...task.executions.map((execution) => ({ value: execution.sessionId, agent: agentKindFor({ provider: execution.provider, credentialId: execution.credentialId, credentials: office.credentials }), label: `${workerLabel(execution.sessionId)} · ${getAgentDisplayName(agentKindFor({ provider: execution.provider, credentialId: execution.credentialId, credentials: office.credentials }))}${execution.isPrimary ? '（当前）' : ''}`, animalId: task.workItems.find((item) => item.assigneeSessionId === execution.sessionId) ? roleForWorker(task.workItems.find((item) => item.assigneeSessionId === execution.sessionId)!)?.animalId ?? 'cat' : leadRole?.animalId ?? 'lion', note: task.workItems.find((item) => item.assigneeSessionId === execution.sessionId) ? roleForWorker(task.workItems.find((item) => item.assigneeSessionId === execution.sessionId)!)?.note ?? '' : leadRole?.note ?? '' }))]} />
                    </div>
                  </details>
                </div>
                <div className="office-conversation-notices" aria-live="polite">
                  {office.history.errors.map((error) => <div key={error.executionId} role="alert" className="office-alert">{error.executionId === 'office-history' ? '任务' : workerLabel(error.executionId)} 的部分历史未能加载：{error.message}<button onClick={() => { void office.refresh(); }}>重试</button></div>)}
                </div>
              </div>
              <aside className="office-team-workspace" aria-label="团队成员与当前工作">
                <div className="office-team-section-heading"><h2>协作团队</h2><span>{participants.length} 位成员</span></div>
                <div className="office-collaborators" aria-label="团队工作状态">
                        {participants.map((person) => {
                          const item = person.worker;
                          const execution = person.execution;
                          const provider = item?.provider ?? execution?.provider ?? person.role?.provider ?? task.provider;
                          const credentialId = item ? item.credentialId : execution?.credentialId ?? person.role?.credentialId;
                          const waiting = office.approvals.some((approval) => approval.executionId === person.executionId);
                          const state = person.id === 'boss' && decisions.length ? '等待你处理' : waiting ? '等待审批' : person.id === 'boss' && primaryDisconnected ? '连接中断' : person.running ? '执行中' : item ? ({ pending: '等待安排', running: '执行中', delivered: '待验收', accepted: '已验收', failed: '执行失败', cancelled: '已停止', interrupted: '已中断' })[item.status] : task.status === 'completed' ? '已完成' : '空闲';
                          return <button type="button" className="office-team-row" data-state={waiting || person.id === 'boss' && (decisions.length > 0 || primaryDisconnected) ? 'waiting' : person.running ? 'running' : item?.status ?? 'idle'} key={person.id} aria-label={`查看角色：${person.name}`} onClick={() => setSelected(person.id)}>
                            <AnimalAvatar animalId={person.role?.animalId ?? (person.id === 'boss' ? 'lion' : 'cat')} role={person.role} size={24} agent={agentKindFor({ provider, credentialId, credentials: office.credentials })} />
                            <span className="office-team-row-name"><strong>{person.name}</strong><small>{state}{item?.goal ? ` · ${item.goal}` : person.id === 'boss' ? ' · 统筹与整合' : ''}</small></span>
                            <RoleFatigueBadge credentialId={credentialId} provider={provider} serverId={item?.openCodeServerId ?? person.role?.openCodeServerId} />
                          </button>;
                        })}
                </div>
                <div className="office-team-management">                    <details className="office-add-role">
                      <summary aria-label="添加角色加入对话">＋ 添加角色</summary>
                      <div className="office-add-role-options" role="menu" aria-label="可加入的角色">
                        {addableRoles.length ? addableRoles.map((role) => <button type="button" role="menuitem" key={role.roleId} disabled={disabled} onClick={() => { void act(() => api.tasks.addRole(task.taskId, role.roleId), '角色已加入，可 @ 指派工作'); }}><AnimalAvatar role={role} animalId={role.animalId} size={22} agent={agentKindFor({ provider: role.provider, credentialId: role.credentialId, credentials: office.credentials })} /><span>{role.name}</span><small>{role.provider ? getAgentDisplayName(agentKindFor({ provider: role.provider, credentialId: role.credentialId, credentials: office.credentials })) : 'Agent 自动继承'}</small></button>) : <p className="office-muted">没有可加入的角色。直接发消息，Boss 会自动安排需要的员工。</p>}
                      </div>
                    </details>
                    <button type="button" className="office-team-config" onClick={() => setRecordsOpen(true)}>工作志</button>
                </div>
                <p className="office-team-help">点击成员查看工作、交付与 Agent 配置。使用 @ 将消息发送给指定成员。</p>
              </aside>
              <div ref={conversationRef} className="office-messages office-chat-room" aria-label="任务聊天室" onScroll={(event) => { const area = event.currentTarget; const layoutChanged = conversationLayout.current.height > 0 && (conversationLayout.current.height !== area.clientHeight || conversationLayout.current.contentHeight !== area.scrollHeight); if (layoutChanged) syncConversationPosition(); else { followConversation.current = area.scrollHeight - area.scrollTop - area.clientHeight < 100; conversationLayout.current = { height: area.clientHeight, contentHeight: area.scrollHeight }; } if (followConversation.current) setUnreadReplies(false); }}>
                {conversationView === 'activity' && !task.timeline.some((event) => CHAT_EVENT_TYPES.has(event.type)) && !Array.from(messageActivity.values()).some((records) => records.length) && !textMessages.some((entry) => entry.text === 'employee_joined') && <p className="office-empty">暂无执行动态。团队开始工作后，规划、分工与交付会记录在这里。</p>}
                {office.historyLoading && !textMessages.length && <p className="office-empty office-history-loading" role="status"><span className="office-loading-dot" />正在加载对话…</p>}
                {!office.historyLoading && !chatStream.length && !messageActivity.get('unattached')?.length && !office.approvals.length && !decisions.length && <p className="office-empty">暂无对话。发一条普通消息，团队就会开始工作。</p>}
                {chatStream.map((row) => {
                    if (row.type === 'join') return conversationView !== 'activity' ? null : <p className="office-join-record" key={row.key} role="status">{row.entry.content}</p>;
                    if (row.type === 'event') return conversationView !== 'activity' && !row.event.type.includes('_coordination_') && row.event.payload.requiresDecision !== true && !['work_item_delivered', 'work_item_failed', 'integration_completed', 'integration_failed'].includes(row.event.type) ? null : <OfficeEventCard key={row.key} event={row.event} task={task} credentials={office.credentials} disabled={disabled || task.status === 'archived'} decisionPending={decisions.some((event) => event.eventId === row.event.eventId)} runtimeNotice={primaryDisconnected ? '验证连接中断，后台可能仍在执行。' : undefined} onAction={{ onSelect: setSelected, onAccept: acceptWorkItem, onMerge: mergeWorkItem, onRetry: retryWorkItem, onOpenRecords: () => setRecordsOpen(true) }} />;
                    if (conversationView === 'activity') return null;
                    const entry = row.entry;
                    const pending = pendingMessages.find((item) => item.entry.id === entry.id);
                    const queued = pending?.queued === true || entry.text === 'message_queued';
                    const queueNotice = pending?.queueNotice ?? projectQueueNotice(task.timeline.find((event) => entry.id === `office-task-event-${event.eventId}`)?.payload);
                    const liveInfo = liveExecutingMap.get(entry.executionId) ?? (Array.from(liveExecutingMap.values()).find((info) => info.latestMessageId === entry.id));
                    const syntheticPerson = liveParticipants.find((person) => entry.id === `activity:${person.executionId ?? `live:${person.id}`}`);
                    const isExecuting = entry.role !== 'user' && (liveInfo?.latestMessageId === entry.id || Boolean(syntheticPerson));
                    return <OfficeChatMessage key={row.key} entry={entry} task={task} credentials={office.credentials} fallbackName={workerLabel(entry.executionId)} onSelect={setSelected} activity={entry.id.startsWith('activity:') ? messageActivity.get('unattached')?.filter((record) => record.executionId === entry.executionId) : messageActivity.get(`${entry.executionId}:${entry.id}`)} deliveryStatus={pending?.status} queued={queued} queueNotice={queueNotice} isExecuting={isExecuting} liveProgress={isExecuting ? liveInfo ?? { status: entry.content ?? '正在执行工作', onStop: () => stopRole(syntheticPerson?.worker?.workItemId) } : undefined} onSteer={queued && !queueNotice && !disabled ? () => { void steerQueued(entry); } : undefined} onReply={(target) => { setReplyTo(target); followConversation.current = true; window.requestAnimationFrame(() => appRef.current?.querySelector<HTMLTextAreaElement>('.office-composer textarea')?.focus()); }} />;
                })}
                {conversationView === 'activity' && <OfficeExecutionActivity messages={Array.from(messageActivity.values()).flat()} />}
                <OfficeApprovals task={task} approvals={office.approvals} external={office.externalExecutions} disabled={disabled} error={null} drafts={approvalDrafts} onDraft={(id, value) => setApprovalDrafts((previous) => ({ ...previous, [id]: value }))} act={act} credentials={office.credentials} />
                {decisions.length > 0 && <OfficeDecisionPager key={task.taskId} task={task} events={decisions} credentials={office.credentials} disabled={disabled} runtimeNotice={primaryDisconnected ? '验证连接中断，后台可能仍在执行。' : undefined} onSelect={setSelected} onSubmit={submitDecision} />}
                {taskContext && !decisions.length && (isTaskFailedOrInterrupted || taskContext.state === 'attention') && (
                  <div className={`office-task-error-bottom ${taskContext.state === 'attention' ? 'is-attention' : ''}`} role="alert" aria-label="任务状态">
                    <div className="office-task-error-copy">
                      <AlertTriangle size={15} className="office-task-error-icon" aria-hidden="true" />
                      <div className="office-task-error-text">
                        <strong>{taskContext.title}</strong>
                        <span>{taskContext.detail}</span>
                      </div>
                    </div>
                    {isTaskFailedOrInterrupted && (
                      <div className="office-task-error-actions">
                        <button
                          type="button"
                          className="office-retry-button office-composer-retry"
                          aria-label="重发"
                          onClick={() => void handleRetryTask()}
                          disabled={disabled}
                        >
                          重试
                        </button>
                      </div>
                    )}
                  </div>
                )}
              </div>
              {unreadReplies && <button className="office-new-replies" onClick={() => { followConversation.current = true; if (conversationRef.current) conversationRef.current.scrollTop = conversationRef.current.scrollHeight; setUnreadReplies(false); }}>查看最新消息 ↓</button>}
            </section>
          </div>
          <div className="office-composer-container">
            <OfficeComposer active={!form && !editingTask && !skillOpen && !selected && !recordsOpen} value={message} onChange={setMessage} onSend={send} disabled={Boolean(connectionError) || task.status === 'archived'} busy={busy} permissionMode={permissionMode} permissionModes={availablePermissionModes} providerLabel={getAgentDisplayName(agentKindFor({ provider: task.provider, credentialId: task.executions.find((entry) => entry.isPrimary)?.credentialId, credentials: office.credentials }))} onPermissionModeChange={changePermissionMode} runningLabel={composerRunningTargets.length ? composerRunningTargets.map((target) => target.label).join('、') : undefined} onStop={() => stopRole(composerRunningTargets[0]?.workItemId ?? undefined)} placeholder={primaryDisconnected && activeTargets.some((target) => target.id === 'boss') ? '验证连接中断，后台状态待确认。可补充要求…' : activeTargets.length > 0 && activeTargets.every((target) => target.workItemId) ? '用 @ 选择员工，并说明返工要求…' : soloRole ? `给 ${leadName} 补充要求，或用 @ 指派员工…` : '补充要求；用 @ 指派某个员工，或让 Boss 委派工作…'} submitLabel={runningTargets.length ? '排队发送' : activeTargets.length > 0 && activeTargets.every((target) => target.workItemId) ? '返工' : '发送'} mentions={mentionOptions} toolbarOptions={<label className="office-auto-assign-switch" title="根据每条新要求自动安排所需角色"><input type="checkbox" role="switch" aria-label="自动分配角色" checked={autoAssignRoles} disabled={busy} onChange={(event) => setAutoAssignRoles(event.target.checked)} /><span className="office-switch-track" aria-hidden /><span>自动分工</span></label>} options={<>
            {replyTo && <div className="office-reply-draft"><span>回复 {replyTo.authorName ?? workerLabel(replyTo.executionId)}：{(replyTo.content ?? replyTo.text ?? '附件消息').slice(0, 120)}</span><button type="button" aria-label="取消回复" onClick={() => setReplyTo(null)}>×</button></div>}
          </>} /></div>
        </>}
      </main>}
    {selected && task && !form && <ParticipantPanel credentials={office.credentials} key={`${task.taskId}:${selected}`} task={task} worker={selectedWorker} approvals={office.approvals} external={office.externalExecutions} disabled={disabled} error={office.actionError} onClose={() => setSelected(null)} onShowApprovals={() => { setSelected(null); appRef.current?.querySelector<HTMLTextAreaElement>('.office-composer textarea')?.focus(); }} onEdit={() => setForm({ mode: 'edit', workerId: selectedWorker?.workItemId })} onRework={() => setForm({ mode: 'rework', workerId: selectedWorker?.workItemId })} act={act} defaultAgent={office.defaultAgent} onRoleConfigSaved={() => { void office.refresh(); }} />}
    {form && <OfficeForms credentials={office.credentials} key={`${taskId ?? 'new'}:${form.mode}:${form.workerId ?? 'boss'}`} mode={form.mode} projects={office.projects} task={task} worker={formWorker} initialProjectId={projectId || task?.projectId || undefined} initialGoal={form.initialGoal} onClose={() => setForm(null)} onDone={(createdTaskId) => { setForm(null); if (createdTaskId) navigate(`/office/${encodeURIComponent(createdTaskId)}`); else { void office.refresh(); } }} />}
    {editingTask && <TaskEditDialog key={editingTask.taskId} task={editingTask} onClose={() => setEditingTask(null)} onSaved={() => { setEditingTask(null); void office.refresh(); }} onDeleted={() => { setEditingTask(null); if (taskId) navigate(listUrl); else void office.refresh(); }} />}
    {skillOpen && task && <TaskSkillDialog task={task} onClose={() => setSkillOpen(false)} onReuse={(goal) => { setSkillOpen(false); setForm({ mode: 'create', initialGoal: goal }); }} />}
    {projectCreateOpen && <ProjectCreateDialog onClose={() => setProjectCreateOpen(false)} onCreated={(id) => { setProjectCreateOpen(false); void office.refresh(); const params = new URLSearchParams(search); params.set('project', id); setSearch(params); }} />}
    {multiProjectDialogOpen && (
      <MultiProjectSelectDialog
        open={multiProjectDialogOpen}
        onClose={() => {
          setMultiProjectDialogOpen(false);
          setCollabModalTask(null);
        }}
        onConfirm={(ids) => {
          setMultiProjectDialogOpen(false);
          setCollabModalTask(null);
          navigate(`/office/new?project=${encodeURIComponent(ids.join(','))}`);
        }}
        onTaskCreated={(createdTaskId) => {
          void office.refresh();
        }}
        projects={userProjects}
        initialSelectedIds={selectedProjectIds.length > 0 ? selectedProjectIds : []}
        taskCountByProject={taskCountByProject}
        credentials={office.credentials}
        initialTask={collabModalTask}
      />
    )}
    {settingsTab && <Settings isOpen onClose={() => setSettingsTab(null)} projects={office.projects.map((project) => ({ name: project.projectId, displayName: project.displayName, fullPath: project.fullPath }))} initialTab={settingsTab} />}
    <OfficeWorkRecords taskId={taskId ?? null} open={recordsOpen} onClose={() => setRecordsOpen(false)} onQuoteTag={quoteTag} onOpenTask={(recordTaskId) => { setRecordsOpen(false); navigate(`/office/${encodeURIComponent(recordTaskId)}`); }} />
    {pathPopover && typeof document !== 'undefined' && createPortal(
      (() => {
        const width = Math.min(380, window.innerWidth - 24);
        let left = pathPopover.anchorRect.right - width;
        if (left < 12) left = 12;
        if (left + width > window.innerWidth - 12) {
          left = window.innerWidth - width - 12;
        }
        const estimatedHeight = 160;
        const fitsBelow = pathPopover.anchorRect.bottom + 6 + estimatedHeight <= window.innerHeight - 12;
        const top = fitsBelow
          ? pathPopover.anchorRect.bottom + 6
          : Math.max(12, pathPopover.anchorRect.top - estimatedHeight - 6);

        return (
          <div
            className="office-root office-path-popover-surface"
            role="dialog"
            aria-label={pathPopover.title}
            style={{
              position: 'fixed',
              top,
              left,
              width,
              zIndex: 10000,
            }}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="office-path-popover-header">
              <div className="office-path-popover-title-wrap">
                <FolderGit2 size={13} className="office-path-popover-icon" />
                <strong className="office-path-popover-title">{pathPopover.title}</strong>
              </div>
              <button
                type="button"
                className="office-path-popover-close-btn"
                aria-label="关闭"
                onClick={() => setPathPopover(null)}
              >
                <X size={13} />
              </button>
            </div>
            <div className="office-path-popover-list">
              {pathPopover.items.map((item) => (
                <div key={item.path} className="office-path-popover-item">
                  <div className="office-path-popover-item-lead">
                    <span className="office-path-popover-badge">{item.name}</span>
                    <button
                      type="button"
                      className="office-path-popover-copy-btn"
                      title="复制完整路径"
                      aria-label={`复制 ${item.name} 路径`}
                      onClick={() => {
                        void navigator.clipboard.writeText(item.path);
                        setCopiedPath(item.path);
                        setTimeout(() => setCopiedPath((prev) => (prev === item.path ? null : prev)), 2000);
                      }}
                    >
                      {copiedPath === item.path ? <Check size={11} className="text-emerald-500" /> : <Copy size={11} />}
                      <span>{copiedPath === item.path ? '已复制' : '复制'}</span>
                    </button>
                  </div>
                  <code className="office-path-popover-code" title={item.path}>
                    {item.path}
                  </code>
                </div>
              ))}
            </div>
          </div>
        );
      })(),
      document.body,
    )}
    {globalModelDialogOpen && (
      <GlobalModelConfigDialog
        open={globalModelDialogOpen}
        credentials={office.credentials}
        onClose={() => setGlobalModelDialogOpen(false)}
        onSaved={() => {
          void office.refresh();
        }}
      />
    )}
  </div>;
}
