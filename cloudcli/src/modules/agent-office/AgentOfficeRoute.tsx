import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { AlertTriangle, ArrowLeft, Archive, Bot, ChevronDown, Folder, FolderPlus, MessageSquare, MessageSquarePlus, MoreHorizontal, NotebookText, PanelLeftClose, PanelLeftOpen, PanelRightClose, PanelRightOpen, Pencil, Plus, Search, Settings2, Users } from 'lucide-react';

import { Settings } from '@/modules/settings';
import { OfficeChatMessage } from '@/modules/agent-office/OfficeChatMessage';
import { OfficeApprovals } from '@/modules/agent-office/OfficeApprovals';
import { OfficeComposer } from '@/modules/agent-office/OfficeComposer';
import type { OfficeMentionOption } from '@/modules/agent-office/OfficeComposer';
import { CHAT_EVENT_TYPES, OfficeEventCard } from '@/modules/agent-office/OfficeEventCard';
import { OfficeDecisionPager } from '@/modules/agent-office/OfficeDecisionPager';
import { OfficeWorkRecords } from '@/modules/agent-office/OfficeWorkRecords';
import { OfficeAgentWorkspace, type OfficeWorkspaceTab } from '@/modules/agent-office/OfficeAgentWorkspace';
import { OfficeInspectorPanel, type InspectorTab } from '@/modules/agent-office/inspector';
import { ParticipantPanel } from '@/modules/agent-office/ParticipantPanel';
import { OfficeSidebar } from '@/modules/agent-office/OfficeSidebar';
import { TaskEditDialog } from '@/modules/agent-office/modals/TaskEditDialog';
import { OfficeForms } from '@/modules/agent-office/modals/OfficeForms';
import { agentKindFor } from '@/modules/agent-office/modals/AgentIcon';
import { AnimalAvatar } from '@/modules/agent-office/modals/AnimalAvatar';
import { ProjectCreateDialog } from '@/modules/agent-office/modals/ProjectCreateDialog';
import { MultiProjectSelectDialog } from '@/modules/agent-office/modals/MultiProjectSelectDialog';
import { useAgentOffice } from '@/modules/agent-office/hooks/useAgentOffice';
import { useOfficeDraft } from '@/modules/agent-office/hooks/useOfficeDraft';
import type { ChatAttachment, PermissionMode, TaskApproval, TaskDefaultAgent, TaskExecution, TaskHistoryMessage, TaskRoleTemplate, TaskTimelineEntry, TaskView, WorkItemView, WorkRecordView } from '@/shared/types';
import { api, readApiJson } from '@/shared/api';
import { UI_THEME_COLORS } from '@/shared/constants';
import { readDraftText } from '@/shared/chatDrafts';
import { getAgentDisplayName, formatAgentTuning, registerNativeBackHandler, roleDisplayName } from '@/shared/utils';
import '@/modules/agent-office/office.css';
import '@/modules/agent-office/office-conversation.css';
import '@/modules/agent-office/office-workspace.css';

export type OfficeWorkspaceAgent = {
  id: string;
  executionId: string | null;
  worker?: WorkItemView;
  role?: TaskRoleTemplate;
  name: string;
  running: boolean;
  execution?: TaskExecution;
};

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
  codex: ['default', 'acceptEdits', 'bypassPermissions', 'plan'],
  gemini: ['default', 'acceptEdits', 'bypassPermissions', 'plan'],
  antigravity: ['default', 'acceptEdits', 'bypassPermissions', 'plan'],
  opencode: ['default', 'acceptEdits', 'bypassPermissions', 'plan'],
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
  if (task.bossStatus === 'waiting_approval' || task.executions.some((entry) => entry.status === 'waiting_approval')) return { label: '等待审批', tone: 'attention', needsAttention: true };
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

/** Turns a persisted delivery report into one scannable line for the project workspace. */
function recordExcerpt(summary: string | null | undefined): string {
  if (!summary) return '';
  return summary
    .replace(/^[\s\-*#>]+/, '')
    .replace(/^(?:摘要|完成情况|执行摘要)[:：]\s*/, '')
    .replace(/[*_`]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/** One ordered row of the group-chat stream: a user/agent message, a join record or a milestone event card. */
type ChatStreamRow = { key: string; at: number; type: 'message'; entry: TaskHistoryMessage } | { key: string; at: number; type: 'join'; entry: TaskHistoryMessage } | { key: string; at: number; type: 'event'; event: TaskTimelineEntry };

/** Explains cross-session queueing without treating an accepted message as a failed send. */
function projectQueueNotice(payload?: { queueReason?: unknown; blockedBy?: unknown }): string | undefined {
  if (payload?.queueReason !== 'project_busy') return undefined;
  const titles = Array.isArray(payload.blockedBy) ? payload.blockedBy.flatMap((item: unknown) => item && typeof item === 'object' && 'title' in item && typeof item.title === 'string' ? [item.title] : []).slice(0, 3) : [];
  return `已排队，等待项目中的其他会话结束${titles.length ? `：${titles.join('、')}` : ''}`;
}

/** How long a project-blocked command may wait before the user can release it manually. */
const QUEUE_RELEASE_AFTER_MS = 5 * 60 * 1000;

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
  // Multi-project context is selected before a new conversation is sent.
  const [multiProjectDialogOpen, setMultiProjectDialogOpen] = useState(false);
  const [workspaceOpen, setWorkspaceOpen] = useState(false);
  const [workspaceTab, setWorkspaceTab] = useState<OfficeWorkspaceTab>('agents');
  const [selected, setSelected] = useState<string | null>(null);
  const [recordsOpen, setRecordsOpen] = useState(false);
  // Disclosures suspend dictation while the reader changes context or opens a menu.
  const [menuOpen, setMenuOpen] = useState(false);
  // The compact project picker is closed on first arrival.
  const [projectPickerOpen, setProjectPickerOpen] = useState(false);
  const userProjects = useMemo(() => office.projects.filter((project) =>
    project.projectId !== 'global-office' && project.path !== 'global-office' &&
    !project.displayName.includes('codex-tasks-') && !project.fullPath?.includes('-worktrees') && !project.path?.includes('-worktrees')
  ), [office.projects]);
  // Changing the new conversation's context retains the unsent text and uploads.
  const [newTaskProjectIds, setNewTaskProjectIds] = useState<string[]>(() => selectedProjectIds.filter((id) => id !== 'multi-project'));
  const newTaskProjectParam = useRef(projectParam);
  useEffect(() => {
    if (newTaskProjectParam.current === projectParam) return;
    newTaskProjectParam.current = projectParam;
    setNewTaskProjectIds(projectParam.split(',').filter((id) => id && id !== 'multi-project'));
  }, [projectParam]);
  useEffect(() => {
    if (!userProjects.length) return;
    setNewTaskProjectIds((previous) => {
      const valid = previous.filter((id) => userProjects.some((project) => project.projectId === id));
      return valid.length ? valid : [userProjects[0].projectId];
    });
  }, [userProjects, projectParam]);
  const belongsToProject = useCallback((entry: typeof office.tasks[number], id: string) => {
    if (id === 'multi-project') return Boolean(entry.projectPaths && entry.projectPaths.length > 1);
    const project = office.projects.find((candidate) => candidate.projectId === id);
    return entry.projectId === id || Boolean(project && (project.fullPath === entry.projectPath || entry.projectPaths?.includes(project.fullPath ?? project.path)));
  }, [office.projects]);
  const taskCountByProject = useMemo(() => Object.fromEntries([
    ...userProjects.map((project) => [project.projectId, office.tasks.filter((entry) => belongsToProject(entry, project.projectId)).length]),
    ['multi-project', office.tasks.filter((entry) => belongsToProject(entry, 'multi-project')).length],
  ]), [userProjects, office.tasks, belongsToProject]);
  // Search is user intent and stays available while server snapshots refresh.
  const [query, setQuery] = useState('');
  const [attentionOnly, setAttentionOnly] = useState(false);
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [isMobile, setIsMobile] = useState(() => (typeof window !== 'undefined' ? window.innerWidth <= 768 : false));
  useEffect(() => {
    const handleResize = () => setIsMobile(window.innerWidth <= 768);
    window.addEventListener('resize', handleResize);
    return () => window.removeEventListener('resize', handleResize);
  }, []);
  // Selection identifies a task-local employee in the inspector.
  const [focusedWorkerId, setFocusedWorkerId] = useState<string | null>(null);
  // Modal draft ownership retains the selected worker while editing or switching its Agent.
  const [form, setForm] = useState<{ mode: 'create' | 'assign' | 'edit' | 'switch' | 'rework'; workerId?: string; initialGoal?: string } | null>(null);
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
  // A reply keeps the original author and excerpt beside the composer until accepted or cancelled.
  const [replyTo, setReplyTo] = useState<TaskHistoryMessage | null>(null);
  // Local echoes keep submitted messages visible until authoritative history confirms them, even when that read is slow.
  const [pendingMessages, setPendingMessages] = useState<Array<{ entry: TaskHistoryMessage; status: 'sending' | 'sent' | 'failed'; previousIds: string[]; queued?: boolean; queueNotice?: string }>>([]);
  // Queue wait notices read this clock instead of calling Date.now() during render.
  const [queueClock, setQueueClock] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setQueueClock(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, []);
  // Participant filter only narrows visible history and never changes message authors.
  const [historyFilter, setHistoryFilter] = useState('all');
  // Inspector Data Panel state:
  const [inspectorOpen, setInspectorOpen] = useState(() => (typeof window !== 'undefined' ? window.innerWidth > 1024 : true));
  const [inspectorTab, setInspectorTab] = useState<InspectorTab>('team');
  // Approval answer drafts survive employee panel closure.
  const [approvalDrafts, setApprovalDrafts] = useState<Record<string, string>>({});
  // The existing settings dialog retains real account, model and service management.
  const [settingsTab, setSettingsTab] = useState<string | null>(null);
  // Task metadata edits can open from either a chat row or the fixed toolbar.
  const [editingTask, setEditingTask] = useState<TaskView | null>(null);
  // A project can be created from the chat list when none matches a new task yet.
  const [projectCreateOpen, setProjectCreateOpen] = useState(false);
  // Recent project records let the home workspace show shared conclusions, not only chats.
  const [projectRecords, setProjectRecords] = useState<WorkRecordView[]>([]);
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
    // Native chrome follows the saved light/dark preference while this surface is active.
    const syncTheme = () => {
      const dark = document.documentElement.classList.contains('dark');
      document.documentElement.dataset.officeTheme = dark ? 'dark' : 'light';
      document.querySelector('meta[name="theme-color"]')?.setAttribute('content', dark ? '#171717' : '#ffffff');
      document.querySelector('meta[name="apple-mobile-web-app-status-bar-style"]')?.setAttribute('content', dark ? 'black-translucent' : 'default');
    };
    syncTheme();
    const observer = new MutationObserver(syncTheme);
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });
    return () => {
      observer.disconnect();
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
  const listUrl = `/office${archive ? '?archive=1' : ''}`;
  const contextProjectIds = selectedProjectIds.filter((id) => userProjects.some((project) => project.projectId === id));
  const activeProject = contextProjectIds.length === 1 ? userProjects.find((project) => project.projectId === contextProjectIds[0]) : undefined;
  // Records are shared by every conversation under the same project path.
  const recordsProjectPath = task?.projectPath ?? activeProject?.fullPath ?? activeProject?.path ?? null;
  const newChatUrl = `/office/new${contextProjectIds.length ? `?project=${encodeURIComponent(contextProjectIds.join(','))}` : ''}`;
  useEffect(() => {
    if (taskId) return;
    let cancelled = false;
    void api.tasks.workRecords({ projectPath: recordsProjectPath ?? undefined, limit: 5 })
      .then(readApiJson<{ data: { records: WorkRecordView[] } }>)
      .then((result) => { if (!cancelled) setProjectRecords(result.data.records); })
      .catch(() => { if (!cancelled) setProjectRecords([]); });
    return () => { cancelled = true; };
  }, [recordsProjectPath, taskId]);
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
      appRef.current?.querySelectorAll<HTMLDetailsElement>('details[open]').forEach((details) => {
        if (!details.contains(event.target as Node)) details.open = false;
      });
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      const disclosures = appRef.current?.querySelectorAll<HTMLDetailsElement>('details[open]');
      if (disclosures?.length) { disclosures.forEach((details) => { details.open = false; }); return; }
    };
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
    if (form || settingsTab || projectCreateOpen || multiProjectDialogOpen || editingTask) return false;
    const disclosures = appRef.current?.querySelectorAll<HTMLDetailsElement>('details[open]');
    if (disclosures?.length) { disclosures.forEach((details) => { details.open = false; }); return true; }
    if (inspectorOpen && isMobile) { setInspectorOpen(false); return true; }
    if (sidebarOpen && isMobile) { setSidebarOpen(false); return true; }
    if (taskId) { navigate(listUrl); return true; }
    if (projectId) { clearProjectFilter(); return true; }
    return false;
  }, 1), [form, settingsTab, projectCreateOpen, multiProjectDialogOpen, editingTask, inspectorOpen, sidebarOpen, isMobile, taskId, projectId, navigate, listUrl, clearProjectFilter]);

  const disabled = busy || Boolean(connectionError) || task?.status === 'archived';
  const selectedWorker = task?.workItems.find((item) => item.workItemId === (selected ?? focusedWorkerId));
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
  const participants = useMemo<OfficeWorkspaceAgent[]>(() => {
    if (!task) return [];
    const byKey = new Map<string, OfficeWorkspaceAgent>();
    const add = (person: OfficeWorkspaceAgent) => {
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
  // Permission modes the active provider supports, from the capability matrix or the static fallback.
  const activeProvider = task?.provider ?? office.defaultAgent?.provider ?? (office.credentials.length ? 'opencode' : 'codex');
  const availablePermissionModes = useMemo(() => {
    const modes = providerPermissionModes[activeProvider] ?? FALLBACK_PERMISSION_MODES[activeProvider];
    if (!modes || modes.length <= 1) {
      return ['default', 'acceptEdits', 'bypassPermissions', 'plan'] as PermissionMode[];
    }
    return modes;
  }, [providerPermissionModes, activeProvider]);
  // Persists the composer's permission choice locally and on the task so worker turns inherit it.
  const changePermissionMode = (mode: PermissionMode) => {
    setPermissionMode(mode);
    try { localStorage.setItem(`${draftScope}:permission`, mode); } catch { /* Keep the choice in memory when storage is unavailable. */ }
    if (task) void act(() => api.tasks.update(task.taskId, { permissionMode: mode }), '权限模式已更新');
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
    const firstFailed = task.workItems.find((item) => item.status === 'failed' || item.status === 'interrupted');
    if (firstFailed) return { state: 'failed', title: firstFailed.status === 'interrupted' ? '有工作单已中断' : '有工作单执行失败', detail: '查看执行记录后，可以重试对应工作或继续补充要求。', action: 'review' as const, reviewWorkItemId: firstFailed.workItemId };
    const firstDelivered = task.workItems.find((item) => item.status === 'delivered');
    if (firstDelivered) return { state: 'review', title: '交付待验收', detail: '负责人会自动审查并验收交付，再整合改动和验证结果。', action: 'review' as const, reviewWorkItemId: firstDelivered.workItemId };
    if (lastIntegration?.type === 'integration_failed') return { state: 'failed', title: '整合遇到问题', detail: typeof lastIntegration.payload.error === 'string' ? lastIntegration.payload.error : '成果尚未整合，请查看对话中的错误记录。', action: 'conversation' as const, reviewWorkItemId: null };
    if (task.status === 'failed') return { state: 'failed', title: '任务执行失败', detail: '本次执行未能完成，请查看动态中的错误记录后重试。', action: 'conversation' as const, reviewWorkItemId: null };
    if (task.workItems.length > 0 && task.workItems.every((item) => item.status === 'accepted')) return { state: 'review', title: '工作单已验收', detail: 'Boss 完成改动整合和项目验证后，任务才算完成。', action: 'conversation' as const, reviewWorkItemId: null };
    return null;
  })() : null;
  const workerLabel = (id: string) => task?.workItems.find((item) => item.assigneeSessionId === id)?.title ?? (task?.executions.find((entry) => entry.sessionId === id)?.role === 'worker' ? '员工' : leadName);
  const toggleArchive = () => {
    setAttentionOnly(false);
    const params = new URLSearchParams(search);
    if (archive) params.delete('archive'); else params.set('archive', '1');
    setSearch(params);
  };
  // The team deduplicates members, but every concurrent work item needs its own status and stop action.
  const liveParticipants: OfficeWorkspaceAgent[] = [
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
    const targetProjectIds = newTaskProjectIds.filter((id) => userProjects.some((project) => project.projectId === id));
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
        permissionMode,
      });
      const result = await readApiJson<{ data: TaskView }>(response);
      setMessage('');
      navigate(`/office/${encodeURIComponent(result.data.taskId)}`);
      return response;
    }, '对话已创建，Agent 正在开始工作');
  }, [newTaskProjectIds, userProjects, permissionMode, office.projects, office.credentials, act, setMessage, navigate, office]);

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

  // A queued command has waited long enough: dispatch it now instead of
  // letting a hung project session block it indefinitely.
  const releaseQueued = async (queuedEventId: number) => {
    if (!task || busy || connectionError) return;
    await act(() => api.tasks.releaseQueuedMessage(task.taskId, queuedEventId), '已跳过等待，立即执行');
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
  const handleSelectAgent = useCallback((targetId?: string | null) => {
    setInspectorTab('team');
    setFocusedWorkerId(targetId && targetId !== 'boss' ? targetId : null);
    setInspectorOpen(true);
  }, []);
  const handleOpenRecords = useCallback(() => {
    setInspectorTab('records');
    setRecordsOpen(true);
  }, []);
  const handleSelectWorkItem = useCallback((workItemId: string) => {
    setInspectorTab('workItems');
    setFocusedWorkerId(workItemId);
    setInspectorOpen(true);
  }, []);
  const quoteTag = (tag: string) => {
    const ask = `请延续之前 #${tag} 方向的方案，并与既有实现保持一致。`;
    setMessage(message.trim() ? `${message.trim()}\n${ask}` : ask);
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

  const composerActive = !form && !editingTask && !settingsTab && !projectCreateOpen && !multiProjectDialogOpen && !menuOpen && !projectPickerOpen;
  const projectLabel = selectedProjectIds.includes('multi-project') ? '多项目对话' : contextProjectIds.length ? contextProjectIds.map((id) => userProjects.find((project) => project.projectId === id)?.displayName).join('、') : '全部项目';
  const taskProjectPaths = task?.projectPaths?.length ? task.projectPaths : task?.projectPath ? [task.projectPath] : [];
  const leadParticipant = participants.find((person) => person.id === 'boss') ?? participants[0];
  const runningParticipants = participants.filter((person) => person.running);
  const visibleRunningParticipants = runningParticipants.filter((person) => person.id !== leadParticipant?.id).slice(0, 3);
  const projectRunningTasks = baseTasks.filter((entry) => taskIsRunning(entry)).length;
  const projectRunningAgents = baseTasks.reduce((count, entry) => count + (primaryIsRunning(entry) ? 1 : 0) + entry.workItems.filter((item) => item.isRunning).length, 0);
  const projectVoice = activeProject ? activeProject.fullPath ?? activeProject.path : '跨项目共享工作区';
  const recordsTaskId = recordsProjectPath ? null : taskId && taskId !== 'new' ? taskId : null;

  return (
    <div ref={appRef} className="office-root office-app">
      <header className={`office-header${taskId ? ' office-conversation-header' : ''}`}>
        <div className="office-header-left">
          <button
            type="button"
            className="office-sidebar-toggle-btn"
            aria-label={sidebarOpen ? '收起会话列表' : '展开会话列表'}
            title={sidebarOpen ? '收起会话列表' : '展开会话列表'}
            onClick={() => setSidebarOpen((prev) => !prev)}
          >
            {sidebarOpen ? <PanelLeftClose size={16} /> : <PanelLeftOpen size={16} />}
          </button>
          {taskId && (
            <Link
              to={isNewTask && visibleTasks.length > 0 ? `/office/${encodeURIComponent(visibleTasks[0].taskId)}` : listUrl}
              aria-label="返回对话列表"
              className="office-header-back"
              onClick={(e) => {
                if (isNewTask && window.history.length > 1) {
                  e.preventDefault();
                  navigate(-1);
                }
              }}
            >
              <ArrowLeft size={18} />
            </Link>
          )}
          <div className="office-header-title">
            <h1 title={isNewTask ? '新对话' : task ? cleanCollabTitle(task.title, task.goal ?? undefined) : archive ? '已归档' : '工作区'}>
              {isNewTask ? '新对话' : task ? cleanCollabTitle(task.title, task.goal ?? undefined) : archive ? '已归档' : '工作区'}
            </h1>
            <small>
              {task
                ? `${taskProjectPaths.length > 1 ? `${taskProjectPaths.length} 个项目` : task.projectName ?? task.projectPath ?? '项目'}${taskActivityLabel ? ` · ${taskActivityLabel}` : ''}`
                : isNewTask
                ? projectLabel
                : `${visibleTasks.length} 个对话${projectRunningTasks ? ` · ${projectRunningTasks} 个进行中` : ''}`}
            </small>
          </div>
        </div>
        <div className="office-header-actions">
          {task && (
            <button
              type="button"
              className="office-agent-workspace-trigger"
              aria-label="打开 Agent 工作区"
              title="查看团队"
              onClick={() => {
                setWorkspaceTab('agents');
                setInspectorTab('team');
                setWorkspaceOpen(true);
                setInspectorOpen(true);
              }}
            >
              <Users size={18} />
              <span>{participants.length}</span>
              {runningParticipants.length > 0 && <i aria-label={`${runningParticipants.length} 个执行中`} />}
            </button>
          )}
          {task && (
            <button
              type="button"
              className={`office-inspector-toggle-btn ${inspectorOpen ? 'is-active' : ''}`}
              aria-label={inspectorOpen ? '收起数据工作台' : '展开数据工作台'}
              title={inspectorOpen ? '收起数据工作台' : '展开数据工作台'}
              onClick={() => setInspectorOpen((prev) => !prev)}
            >
              {inspectorOpen ? <PanelRightClose size={16} /> : <PanelRightOpen size={16} />}
              <span>数据</span>
            </button>
          )}
          <details ref={menuRef} className="office-more" onToggle={(event) => setMenuOpen(event.currentTarget.open)}>
            <summary aria-label="更多操作"><MoreHorizontal size={20} /></summary>
            <div className="office-more-menu" onClick={(event) => { if ((event.target as HTMLElement).closest('button, a') && menuRef.current) menuRef.current.open = false; }}>
              {task ? (
                <>
                  <button disabled={disabled} onClick={handleOpenRecords}>
                    <NotebookText size={15} />共享工作记录
                  </button>
                  <button disabled={busy || Boolean(connectionError)} onClick={() => setEditingTask(task)}>
                    <Pencil size={15} />编辑对话
                  </button>
                  <button disabled={busy || Boolean(connectionError)} onClick={() => { void (async () => { if (await act(() => api.tasks.update(task.taskId, { status: task.status === 'archived' ? 'active' : 'archived' }), task.status === 'archived' ? '对话已恢复' : '对话已归档')) navigate(listUrl); })(); }}>
                    <Archive size={15} />{task.status === 'archived' ? '恢复对话' : '归档对话'}
                  </button>
                </>
              ) : (
                <>
                  <button onClick={() => setProjectCreateOpen(true)}><FolderPlus size={15} />添加项目</button>
                  <button onClick={toggleArchive}><Archive size={15} />{archive ? '查看进行中对话' : '查看归档对话'}</button>
                </>
              )}
              <button aria-label="设置与账户" onClick={() => setSettingsTab('agents')}>
                <Settings2 size={15} />设置与账户
              </button>
            </div>
          </details>
        </div>
      </header>

      <div className="office-status-region" aria-live="polite">
        {connectionError && <div className="office-alert" role="alert">连接失败，保留上次状态：{connectionError}<button onClick={() => { void office.refresh(); }}>重连</button></div>}
        {office.actionError && <div className="office-alert" role="alert">{office.actionError}</div>}
        {office.notice && <div className="office-notice" role="status">{office.notice}</div>}
      </div>

      {!taskId ? (
        <main className="office-home-content office-workspace-home" aria-label="工作区">
          <section className="office-project-filter" aria-label="项目路径选择">
            <details className="office-project-picker" onToggle={(event) => setProjectPickerOpen(event.currentTarget.open)}>
              <summary aria-label="选择项目"><Folder size={16} aria-hidden /><span>{projectLabel}</span><ChevronDown size={14} aria-hidden /></summary>
              <div className="office-project-options">
                <button type="button" aria-pressed={!selectedProjectIds.length} onClick={(event) => { clearProjectFilter(); event.currentTarget.closest('details')?.removeAttribute('open'); }}>全部项目<small>{office.tasks.length}</small></button>
                {userProjects.map((project) => <button type="button" key={project.projectId} className={selectedProjectIds.includes(project.projectId) ? 'is-active' : undefined} aria-pressed={selectedProjectIds.includes(project.projectId)} title={project.fullPath ?? project.path} onClick={(event) => { toggleProject(project.projectId); event.currentTarget.closest('details')?.removeAttribute('open'); }}><span>{project.displayName}<small>{project.fullPath ?? project.path}</small></span><small>{taskCountByProject[project.projectId] ?? 0}</small></button>)}
                {taskCountByProject['multi-project'] > 0 && <button type="button" aria-pressed={selectedProjectIds.includes('multi-project')} onClick={() => toggleProject('multi-project')}>多项目对话<small>{taskCountByProject['multi-project']}</small></button>}
                <div className="office-project-picker-actions">
                  <button type="button" onClick={(event) => { event.currentTarget.closest('details')?.removeAttribute('open'); setProjectCreateOpen(true); }}><Plus size={15} />添加项目</button>
                  {userProjects.length > 1 && <button type="button" onClick={(event) => { event.currentTarget.closest('details')?.removeAttribute('open'); setMultiProjectDialogOpen(true); }}>多项目协同</button>}
                </div>
              </div>
            </details>
            {!archive && <Link to={newChatUrl} className="office-home-new"><Plus size={16} />新对话</Link>}
          </section>

          <section className="office-project-hero" aria-label="当前项目">
            <div className="office-project-hero-copy">
              <h2>{activeProject?.displayName ?? (contextProjectIds.length > 1 ? `${contextProjectIds.length} 个项目` : '全部项目')}</h2>
              <code>{projectVoice}</code>
            </div>
            <div className="office-project-hero-stats">
              <div><strong>{baseTasks.length}</strong><span>对话</span></div>
              <div><strong>{projectRunningAgents}</strong><span>并发 Agent</span></div>
              <div><strong>{projectRecords.length}</strong><span>最近记录</span></div>
            </div>
          </section>

          <section className="office-shared-preview" aria-label="共享工作记录">
            <header>
              <div><strong>工作记录</strong></div>
              <button type="button" onClick={() => setRecordsOpen(true)}>全部</button>
            </header>
            {projectRecords.length
              ? <div className="office-shared-records">
                {projectRecords.slice(0, 2).map((record) => <button type="button" key={record.recordId} onClick={() => setRecordsOpen(true)}>
                  <span className="office-shared-record-dot" aria-hidden />
                  <span><strong>{record.title}</strong><small>{record.employeeName ?? 'Agent'}{record.summary ? ` · ${recordExcerpt(record.summary).slice(0, 56)}` : ''}</small></span>
                </button>)}
              </div>
              : <button type="button" className="office-shared-empty" onClick={() => setRecordsOpen(true)}><NotebookText size={17} /><span>Agent 交付后会在这里沉淀结论、改动和验证结果。</span></button>}
          </section>

          <div className="office-list-heading"><h2>最近对话</h2><span>{visibleTasks.length}</span></div>
          <div className="office-list-toolbar">
            <label className="office-list-search"><Search size={17} aria-hidden /><input aria-label="搜索任务对话" placeholder="搜索对话" value={query} onChange={(event) => setQuery(event.target.value)} /></label>
            {attentionTaskCount > 0 && <button className="office-attention-filter" type="button" aria-pressed={attentionOnly} onClick={() => setAttentionOnly((value) => !value)}>需处理 {attentionTaskCount}</button>}
          </div>
          {office.loading && <p className="office-empty" role="status">正在加载对话…</p>}
          {!office.loading && !visibleTasks.length && <div className="office-empty office-list-empty">
            <MessageSquare size={30} aria-hidden />
            <h2>{query ? '没有匹配的对话' : archive ? '没有归档对话' : attentionOnly ? '暂时没有待处理事项' : '开始一个对话'}</h2>
            <p>{query ? '试试其他名称或目标。' : '选择项目，告诉 Agent 你想做什么。'}</p>
            {!userProjects.length ? <button type="button" onClick={() => setProjectCreateOpen(true)}>添加项目</button> : !query && !attentionOnly && <Link to={newChatUrl}>新对话</Link>}
          </div>}
          <div className="office-conversation-list">
            {visibleTasks.map((entry) => {
              const title = cleanCollabTitle(entry.title, entry.goal ?? undefined);
              const state = taskListState(entry);
              const project = entry.projectPaths && entry.projectPaths.length > 1 ? `${entry.projectPaths.length} 个项目` : entry.projectName ?? userProjects.find((candidate) => belongsToProject(entry, candidate.projectId))?.displayName ?? '项目';
              const lead = entry.selectedRoles?.find((role) => role.kind !== 'worker');
              const rowWorkers = entry.workItems.slice(0, 2);
              return <Link key={entry.taskId} to={`/office/${encodeURIComponent(entry.taskId)}`} className="office-chat-list-link" aria-label={`打开任务对话：${title}`}>
                <div className="office-chat-list-heading"><strong>{title}</strong><time dateTime={entry.updatedAt ?? entry.createdAt ?? undefined}>{new Date(eventTime(entry.updatedAt ?? entry.createdAt) || queueClock).toLocaleDateString([], { month: 'numeric', day: 'numeric' })}</time></div>
                <div className="office-chat-list-meta">
                  <span className="office-chat-project"><span className={`office-live-dot office-live-dot-${state.tone}`} aria-hidden />{project}</span>
                  <span className="office-row-agent-stack" aria-label={`${1 + rowWorkers.length} 个 Agent`}>
                    {lead && <AnimalAvatar animalId={lead.animalId ?? 'lion'} role={lead} size={18} agent={agentKindFor({ provider: lead.provider, credentialId: lead.credentialId, credentials: office.credentials })} />}
                    {rowWorkers.map((item) => {
                      const role = entry.selectedRoles?.find((candidate) => item.roleId ? candidate.roleId === item.roleId : candidate.kind === 'worker' && candidate.name === item.title);
                      return <AnimalAvatar key={item.workItemId} animalId={role?.animalId ?? 'cat'} role={role} size={18} agent={agentKindFor({ provider: item.provider, credentialId: item.credentialId, credentials: office.credentials })} />;
                    })}
                  </span>
                  <span className={`office-task-status-tag office-task-status-${state.tone}`}>{state.label}</span>
                </div>
              </Link>;
            })}
          </div>
        </main>
      ) : isNewTask ? (
        <div className="office-split-shell" data-inspector-open={false} data-sidebar-open={sidebarOpen}>
          <div
            className={`office-sidebar-overlay ${sidebarOpen ? 'is-open' : ''}`}
            onClick={() => setSidebarOpen(false)}
            aria-hidden="true"
          />
          <OfficeSidebar
            tasks={visibleTasks}
            activeTaskId={taskId}
            projects={userProjects}
            selectedProjectIds={selectedProjectIds}
            onSelectProject={toggleProject}
            onClearProject={clearProjectFilter}
            taskCountByProject={taskCountByProject}
            query={query}
            onQueryChange={setQuery}
            attentionOnly={attentionOnly}
            onToggleAttention={() => setAttentionOnly((value) => !value)}
            attentionCount={attentionTaskCount}
            archive={archive}
            onToggleArchive={toggleArchive}
            onOpenSettings={() => setSettingsTab('agents')}
            onOpenProjectCreate={() => setProjectCreateOpen(true)}
            onOpenMultiProject={() => setMultiProjectDialogOpen(true)}
            credentials={office.credentials}
            isOpen={sidebarOpen}
            onClose={() => setSidebarOpen(false)}
            isMobile={isMobile}
          />
          <main className="office-task-workspace office-new-task-workspace office-chat-column">
            <section className="office-new-context" aria-label="当前项目">
              <details className="office-project-picker" onToggle={(event) => setProjectPickerOpen(event.currentTarget.open)}>
                <summary aria-label="选择对话项目"><Folder size={16} aria-hidden /><span>{newTaskProjectIds.length > 1 ? `${newTaskProjectIds.length} 个项目` : userProjects.find((project) => project.projectId === newTaskProjectIds[0])?.displayName ?? '选择项目'}</span><ChevronDown size={14} aria-hidden /></summary>
                <div className="office-project-options">
                  {userProjects.map((project) => <button type="button" key={project.projectId} title={project.fullPath ?? project.path} aria-pressed={newTaskProjectIds.length === 1 && newTaskProjectIds[0] === project.projectId} onClick={(event) => { setNewTaskProjectIds([project.projectId]); event.currentTarget.closest('details')?.removeAttribute('open'); }}><span>{project.displayName}<small>{project.fullPath ?? project.path}</small></span></button>)}
                  <div className="office-project-picker-actions"><button type="button" onClick={(event) => { event.currentTarget.closest('details')?.removeAttribute('open'); setProjectCreateOpen(true); }}><Plus size={15} />添加项目</button>{userProjects.length > 1 && <button type="button" onClick={(event) => { event.currentTarget.closest('details')?.removeAttribute('open'); setMultiProjectDialogOpen(true); }}>多项目协同</button>}</div>
                </div>
              </details>
              <span className="office-new-context-note">{newTaskProjectIds.length > 1 ? `${newTaskProjectIds.length} 个项目共享本次工作区` : '对话与工作记录归入当前项目'}</span>
            </section>
            <div className="office-work-content" data-view="conversation"><section className="office-conversation-content"><div ref={conversationRef} className="office-messages office-chat-room" aria-label="新任务聊天室">
              <div className="office-welcome-card"><div className="office-welcome-icon"><Bot size={24} /></div><h2>交给我来做</h2><p>{userProjects.length ? '描述目标。系统会自动安排合适的 Agent，并发处理并共享项目记录。' : '先添加一个项目，开始你的第一个对话。'}</p>
                {userProjects.length ? <div className="office-suggestion-chips"><button type="button" onClick={() => setMessage('请分析当前项目的架构与依赖，并梳理出优化建议')}>了解这个项目</button><button type="button" onClick={() => setMessage('请为核心模块补充单元测试并验证执行')}>补充测试</button><button type="button" onClick={() => setMessage('请根据最新需求重构功能模块，保证既有逻辑稳定')}>改进一项功能</button></div> : <button type="button" onClick={() => setProjectCreateOpen(true)}>添加项目</button>}
              </div>
            </div></section></div>
            <div className="office-composer-container"><OfficeComposer active={composerActive} value={message} onChange={setMessage} onSend={sendNewTask} disabled={Boolean(connectionError) || !newTaskProjectIds.length || !userProjects.length} busy={busy} placeholder={userProjects.length ? '描述任务，或 @Agent 指定执行者…' : '请先添加项目…'} submitLabel="发送" permissionMode={permissionMode} permissionModes={availablePermissionModes} providerLabel={getAgentDisplayName(agentKindFor({ provider: activeProvider, credentials: office.credentials }))} onPermissionModeChange={changePermissionMode} /></div>
          </main>
        </div>
      ) : (
        <div className="office-split-shell" data-inspector-open={inspectorOpen} data-sidebar-open={sidebarOpen}>
          <div
            className={`office-sidebar-overlay ${sidebarOpen ? 'is-open' : ''}`}
            onClick={() => setSidebarOpen(false)}
            aria-hidden="true"
          />
          <OfficeSidebar
            tasks={visibleTasks}
            activeTaskId={taskId}
            projects={userProjects}
            selectedProjectIds={selectedProjectIds}
            onSelectProject={toggleProject}
            onClearProject={clearProjectFilter}
            taskCountByProject={taskCountByProject}
            query={query}
            onQueryChange={setQuery}
            attentionOnly={attentionOnly}
            onToggleAttention={() => setAttentionOnly((value) => !value)}
            attentionCount={attentionTaskCount}
            archive={archive}
            onToggleArchive={toggleArchive}
            onOpenSettings={() => setSettingsTab('agents')}
            onOpenProjectCreate={() => setProjectCreateOpen(true)}
            onOpenMultiProject={() => setMultiProjectDialogOpen(true)}
            credentials={office.credentials}
            isOpen={sidebarOpen}
            onClose={() => setSidebarOpen(false)}
            isMobile={isMobile}
          />

          <main className="office-task-workspace office-chat-column">
            {office.loading && !task && <p className="office-empty" role="status">正在加载任务…</p>}
            {!office.loading && !task && <div className="office-empty"><p>无法打开任务，请重试或返回对话列表。</p><Link to="/office">返回对话列表</Link><button onClick={() => { void office.refresh(); }}>重试</button></div>}
            {task && <>
              {task.status === 'archived' && <div className="office-alert">这是归档对话，仅供查看。恢复后可继续执行。</div>}
              {participants.length > 0 && <div className="office-agent-strip" aria-label="协作 Agent">
                <button type="button" className="office-agent-chip is-lead" aria-label="打开主 Agent 工作区" onClick={() => handleSelectAgent('boss')}>
                  <AnimalAvatar animalId={leadParticipant?.role?.animalId ?? 'lion'} role={leadParticipant?.role} size={26} agent={agentKindFor({ provider: leadParticipant?.execution?.provider ?? leadParticipant?.role?.provider ?? task.provider, credentialId: leadParticipant?.execution?.credentialId ?? leadParticipant?.role?.credentialId, credentials: office.credentials })} />
                  <span><strong>{leadParticipant?.name ?? leadName}</strong><small>{primaryDisconnected ? '连接中断' : leadParticipant?.running ? '主 Agent · 执行中' : '主 Agent'}</small></span>
                </button>
                {visibleRunningParticipants.map((person) => <button type="button" key={person.id} className="office-agent-chip is-running" aria-label={`查看执行中的 ${person.name}`} onClick={() => handleSelectAgent(person.worker?.workItemId)}>
                  <AnimalAvatar animalId={person.role?.animalId ?? 'cat'} role={person.role} size={24} agent={agentKindFor({ provider: person.worker?.provider ?? person.execution?.provider ?? task.provider, credentialId: person.worker?.credentialId ?? person.execution?.credentialId, credentials: office.credentials })} />
                  <span><strong>{person.name}</strong><small>{person.worker?.goal ?? '执行中'}</small></span>
                  <i aria-hidden />
                </button>)}
                {runningParticipants.length > visibleRunningParticipants.length + 1 && <button type="button" className="office-agent-chip is-count" onClick={() => handleSelectAgent('boss')}>+{runningParticipants.length - visibleRunningParticipants.length - 1}</button>}
              </div>}
              <div className="office-work-content" data-view="conversation">
                <section className="office-conversation-content office-discussion-workspace">
                  <div className="office-conversation-notices" aria-live="polite">
                    {office.history.errors.map((error) => <div key={error.executionId} role="alert" className="office-alert">{error.executionId === 'office-history' ? '任务' : workerLabel(error.executionId)} 的部分历史未能加载：{error.message}<button onClick={() => { void office.refresh(); }}>重试</button></div>)}
                  </div>
                  <div ref={conversationRef} className="office-messages office-chat-room" aria-label="任务聊天室" onScroll={(event) => { const area = event.currentTarget; const layoutChanged = conversationLayout.current.height > 0 && (conversationLayout.current.height !== area.clientHeight || conversationLayout.current.contentHeight !== area.scrollHeight); if (layoutChanged) syncConversationPosition(); else { followConversation.current = area.scrollHeight - area.scrollTop - area.clientHeight < 100; conversationLayout.current = { height: area.clientHeight, contentHeight: area.scrollHeight }; } if (followConversation.current) setUnreadReplies(false); }}>
                    {office.historyLoading && !textMessages.length && <p className="office-empty office-history-loading" role="status"><span className="office-loading-dot" />正在加载对话…</p>}
                    {!office.historyLoading && !chatStream.length && !messageActivity.get('unattached')?.length && !office.approvals.length && !decisions.length && <p className="office-empty">暂无对话。发一条普通消息，团队就会开始工作。</p>}
                    {chatStream.map((row) => {
                        if (row.type === 'join') return null;
                        if (row.type === 'event') {
                          const actionable = row.event.type.includes('_coordination_') || row.event.payload.requiresDecision === true || ['work_item_delivered', 'work_item_failed', 'integration_completed', 'integration_failed'].includes(row.event.type);
                          return actionable ? <OfficeEventCard key={row.key} event={row.event} task={task} credentials={office.credentials} disabled={disabled || task.status === 'archived'} decisionPending={decisions.some((event) => event.eventId === row.event.eventId)} runtimeNotice={primaryDisconnected ? '验证连接中断，后台可能仍在执行。' : undefined} onAction={{ onSelect: handleSelectWorkItem, onAccept: acceptWorkItem, onMerge: mergeWorkItem, onRetry: retryWorkItem, onOpenRecords: handleOpenRecords }} /> : null;
                        }
                        const entry = row.entry;
                        const pending = pendingMessages.find((item) => item.entry.id === entry.id);
                        const queuedEvent = task.timeline.find((event) => entry.id === `office-task-event-${event.eventId}`);
                        const queued = pending?.queued === true || entry.text === 'message_queued';
                        const queueWaitMs = queuedEvent?.type === 'message_queued' ? queueClock - eventTime(queuedEvent.createdAt) : 0;
                        const queueNotice = pending?.queueNotice ?? projectQueueNotice(queuedEvent?.payload);
                        const queueNoticeWithWait = queueNotice && queueWaitMs >= 60_000 ? `${queueNotice}（已等待 ${Math.floor(queueWaitMs / 60_000)} 分钟）` : queueNotice;
                        const releasableQueue = queuedEvent?.type === 'message_queued' && queueWaitMs >= QUEUE_RELEASE_AFTER_MS && !disabled ? queuedEvent : undefined;
                        const liveInfo = liveExecutingMap.get(entry.executionId) ?? (Array.from(liveExecutingMap.values()).find((info) => info.latestMessageId === entry.id));
                        const syntheticPerson = liveParticipants.find((person) => entry.id === `activity:${person.executionId ?? `live:${person.id}`}`);
                        const isExecuting = entry.role !== 'user' && (liveInfo?.latestMessageId === entry.id || Boolean(syntheticPerson));
                        return <OfficeChatMessage key={row.key} entry={entry} task={task} credentials={office.credentials} fallbackName={workerLabel(entry.executionId)} onSelect={handleSelectAgent} activity={entry.id.startsWith('activity:') ? messageActivity.get('unattached')?.filter((record) => record.executionId === entry.executionId) : messageActivity.get(`${entry.executionId}:${entry.id}`)} deliveryStatus={pending?.status} queued={queued} queueNotice={queueNoticeWithWait} isExecuting={isExecuting} liveProgress={isExecuting ? liveInfo ?? { status: entry.content ?? '正在执行工作', onStop: () => stopRole(syntheticPerson?.worker?.workItemId) } : undefined} onRelease={releasableQueue ? () => { void releaseQueued(releasableQueue.eventId); } : undefined} onSteer={queued && !queueNotice && !disabled ? () => { void steerQueued(entry); } : undefined} onReply={(target) => { setReplyTo(target); followConversation.current = true; window.requestAnimationFrame(() => appRef.current?.querySelector<HTMLTextAreaElement>('.office-composer textarea')?.focus()); }} />;
                    })}
                    <OfficeApprovals task={task} approvals={office.approvals} external={office.externalExecutions} disabled={disabled} error={null} drafts={approvalDrafts} onDraft={(id, value) => setApprovalDrafts((previous) => ({ ...previous, [id]: value }))} act={act} credentials={office.credentials} />
                    {decisions.length > 0 && <OfficeDecisionPager key={task.taskId} task={task} events={decisions} credentials={office.credentials} disabled={disabled} runtimeNotice={primaryDisconnected ? '验证连接中断，后台可能仍在执行。' : undefined} onSelect={handleSelectAgent} onSubmit={submitDecision} />}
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
                            <button type="button" className="office-retry-button office-composer-retry" aria-label="重发" onClick={() => void handleRetryTask()} disabled={disabled}>重试</button>
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                  {unreadReplies && <button className="office-new-replies" onClick={() => { followConversation.current = true; if (conversationRef.current) conversationRef.current.scrollTop = conversationRef.current.scrollHeight; setUnreadReplies(false); }}>查看最新消息 ↓</button>}
                </section>
              </div>
              <div className="office-composer-container">
                <OfficeComposer active={composerActive} value={message} onChange={setMessage} onSend={send} disabled={Boolean(connectionError) || task.status === 'archived'} busy={busy} permissionMode={permissionMode} permissionModes={availablePermissionModes} providerLabel={getAgentDisplayName(agentKindFor({ provider: task.provider, credentialId: task.executions.find((entry) => entry.isPrimary)?.credentialId, credentials: office.credentials }))} onPermissionModeChange={changePermissionMode} runningLabel={composerRunningTargets.length ? composerRunningTargets.map((target) => target.label).join('、') : undefined} runningTargets={composerRunningTargets} onStopTarget={(workerId) => stopRole(workerId)} onStop={() => stopRole(composerRunningTargets[0]?.workItemId ?? undefined)} placeholder={primaryDisconnected && activeTargets.some((target) => target.id === 'boss') ? '连接中断，可继续补充要求…' : '发送消息，或 @Agent 指定执行者…'} submitLabel={runningTargets.length ? '排队发送' : activeTargets.length > 0 && activeTargets.every((target) => target.workItemId) ? '返工' : '发送'} mentions={mentionOptions} toolbarOptions={<label className="office-auto-assign-switch" title="根据每条新要求自动安排所需角色"><input type="checkbox" role="switch" aria-label="自动分配角色" checked={autoAssignRoles} disabled={busy} onChange={(event) => setAutoAssignRoles(event.target.checked)} /><span className="office-switch-track" aria-hidden /><span>自动分工</span></label>} options={<>
                  {replyTo && <div className="office-reply-draft"><span>回复 {replyTo.authorName ?? workerLabel(replyTo.executionId)}：{(replyTo.content ?? replyTo.text ?? '附件消息').slice(0, 120)}</span><button type="button" aria-label="取消回复" onClick={() => setReplyTo(null)}>×</button></div>}
                </>} />
              </div>
            </>}
          </main>
          {inspectorOpen && task && (
            <div className="office-inspector-column">
              <OfficeInspectorPanel
                task={task}
                tab={inspectorTab}
                onTabChange={setInspectorTab}
                onClose={() => setInspectorOpen(false)}
                focusedWorkerId={focusedWorkerId}
                onSelectWorker={setFocusedWorkerId}
                approvals={office.approvals}
                credentials={office.credentials}
                disabled={disabled}
                act={act}
                defaultAgent={office.defaultAgent}
                onRoleConfigSaved={() => { void office.refresh(); }}
                onSwitchAgent={(workerId) => setForm({ mode: 'switch', workerId })}
                onStopAll={() => { void act(() => api.tasks.stop(task.taskId), soloRole ? '已请求停止 Agent' : '已请求停止全部 Agent'); }}
                onQuoteTag={quoteTag}
                onOpenTask={(recordTaskId) => navigate(`/office/${encodeURIComponent(recordTaskId)}`)}
                primaryDisconnected={primaryDisconnected}
                recordsProjectPath={recordsProjectPath}
                recordsTaskId={recordsTaskId}
                events={task.timeline.filter((event) => CHAT_EVENT_TYPES.has(event.type))}
              />
            </div>
          )}
        </div>
      )}

      {workspaceOpen && task && (
        <OfficeAgentWorkspace
          task={task}
          participants={participants}
          approvals={office.approvals}
          credentials={office.credentials}
          disabled={disabled}
          tab={workspaceTab}
          onTabChange={setWorkspaceTab}
          onClose={() => setWorkspaceOpen(false)}
          onSelect={(id) => { setWorkspaceOpen(false); setSelected(id); }}
          onSwitchAgent={(workerId) => { setWorkspaceOpen(false); setForm({ mode: 'switch', workerId }); }}
          onOpenRecords={() => { setWorkspaceOpen(false); setRecordsOpen(true); }}
          onStopAll={() => { void act(() => api.tasks.stop(task.taskId), soloRole ? '已请求停止 Agent' : '已请求停止全部 Agent'); }}
          activity={Array.from(messageActivity.values()).flat()}
          events={task.timeline.filter((event) => CHAT_EVENT_TYPES.has(event.type))}
          decisions={decisions}
          onEventAction={{ onSelect: setSelected, onAccept: acceptWorkItem, onMerge: mergeWorkItem, onRetry: retryWorkItem, onOpenRecords: () => setRecordsOpen(true) }}
          historyFilter={historyFilter}
          onHistoryFilterChange={setHistoryFilter}
          primaryDisconnected={primaryDisconnected}
          decisionCount={decisions.length}
        />
      )}
      {selected && task && !form && (
        <ParticipantPanel
          credentials={office.credentials}
          key={`${task.taskId}:${selected}`}
          task={task}
          worker={selectedWorker}
          approvals={office.approvals}
          external={office.externalExecutions}
          disabled={disabled}
          error={office.actionError}
          onClose={() => setSelected(null)}
          onShowApprovals={() => { setSelected(null); appRef.current?.querySelector<HTMLTextAreaElement>('.office-composer textarea')?.focus(); }}
          onEdit={() => setForm({ mode: 'edit', workerId: selectedWorker?.workItemId })}
          onRework={() => setForm({ mode: 'rework', workerId: selectedWorker?.workItemId })}
          act={act}
          defaultAgent={office.defaultAgent}
          onRoleConfigSaved={() => { void office.refresh(); }}
        />
      )}
      {recordsOpen && (
        <OfficeWorkRecords
          taskId={recordsTaskId}
          projectPath={recordsProjectPath}
          open={recordsOpen}
          onClose={() => setRecordsOpen(false)}
          onQuoteTag={quoteTag}
          onOpenTask={(recordTaskId) => { setRecordsOpen(false); navigate(`/office/${encodeURIComponent(recordTaskId)}`); }}
        />
      )}

      {form && (
        <OfficeForms
          credentials={office.credentials}
          key={`${taskId ?? 'new'}:${form.mode}:${form.workerId ?? 'boss'}`}
          mode={form.mode}
          projects={office.projects}
          task={task}
          worker={formWorker}
          initialProjectId={projectId || task?.projectId || undefined}
          initialGoal={form.initialGoal}
          onClose={() => setForm(null)}
          onDone={(createdTaskId) => {
            setForm(null);
            if (createdTaskId) navigate(`/office/${encodeURIComponent(createdTaskId)}`);
            else { void office.refresh(); }
          }}
        />
      )}
      {editingTask && (
        <TaskEditDialog
          key={editingTask.taskId}
          task={editingTask}
          onClose={() => setEditingTask(null)}
          onSaved={() => { setEditingTask(null); void office.refresh(); }}
          onDeleted={() => { setEditingTask(null); if (taskId) navigate(listUrl); else void office.refresh(); }}
        />
      )}
      {projectCreateOpen && (
        <ProjectCreateDialog
          onClose={() => setProjectCreateOpen(false)}
          onCreated={(id) => {
            setProjectCreateOpen(false);
            if (isNewTask) setNewTaskProjectIds([id]);
            void office.refresh();
            const params = new URLSearchParams(search);
            params.set('project', id);
            setSearch(params);
          }}
        />
      )}
      {multiProjectDialogOpen && (
        <MultiProjectSelectDialog
          open={multiProjectDialogOpen}
          onClose={() => {
            setMultiProjectDialogOpen(false);
          }}
          onConfirm={(ids) => {
            setMultiProjectDialogOpen(false);
            if (isNewTask) setNewTaskProjectIds(ids);
            else navigate(`/office/new?project=${encodeURIComponent(ids.join(','))}`);
          }}
          onTaskCreated={() => {
            void office.refresh();
          }}
          projects={userProjects}
          initialSelectedIds={isNewTask ? newTaskProjectIds : contextProjectIds}
          taskCountByProject={taskCountByProject}
          credentials={office.credentials}
        />
      )}
      {settingsTab && (
        <Settings
          isOpen
          onClose={() => setSettingsTab(null)}
          projects={office.projects.map((project) => ({ name: project.projectId, displayName: project.displayName, fullPath: project.fullPath }))}
          initialTab={settingsTab}
        />
      )}
    </div>
  );
}
