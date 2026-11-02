import type { TaskTimelineEntry, TaskView } from '@/shared/types';

export function cleanCollabTitle(title?: string, goal?: string): string {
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
  return '对话任务';
}

export function eventTime(timestamp: string | null | undefined): number {
  if (!timestamp) return NaN;
  return Date.parse(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d+)?$/.test(timestamp) ? `${timestamp.replace(' ', 'T')}Z` : timestamp);
}

export function primaryIsRunning(task: TaskView): boolean {
  const execution = task.executions.find((entry) => entry.isPrimary);
  if (execution?.status) return execution.status === 'running' || execution.status === 'waiting_approval';
  return task.bossStatus === 'running' || task.bossStatus === 'waiting_approval' || task.autoConfiguration?.status === 'planning';
}

export function pendingDecisionEvents(task: TaskView): TaskTimelineEntry[] {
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
    const failure = typeof event.payload.failureEventId === 'number' ? task.timeline.find((entry) => entry.eventId === event.payload.failureEventId && entry.eventId < event.eventId) : undefined;
    const sameScope = (entry: TaskTimelineEntry) => event.workItemId ? entry.workItemId === event.workItemId : !entry.workItemId;
    return !task.timeline.some((later) => {
      if (later.eventId <= (failure?.eventId ?? event.eventId) || later.eventId === event.eventId) return false;
      if (['work_plan_created', 'auto_configuration_started'].includes(later.type)) return true;
      if (sameScope(later)) {
        if (later.type === 'agent_switch') return true;
        if (later.type === 'execution_started' && (event.workItemId || later.executionId === task.primarySessionId)) {
          const coordination = [...task.timeline].reverse().find((entry) => sameScope(entry) && entry.eventId > (failure?.eventId ?? event.eventId) && entry.eventId < later.eventId && entry.type.includes('_coordination_'));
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

export function taskIsRunning(task: TaskView): boolean {
  const integration = [...task.timeline].reverse().find((entry) => entry.type.startsWith('integration_') && !entry.type.startsWith('integration_coordination_'));
  const primary = task.executions.find((entry) => entry.isPrimary);
  const integrationRunning = Boolean(integration && ['integration_reviewing', 'integration_merging', 'integration_verifying'].includes(integration.type) && !pendingDecisionEvents(task).some((event) => !event.workItemId));
  if (primary?.status) return primaryIsRunning(task) || task.workItems.some((item) => item.isRunning) || integrationRunning && task.isRunning !== false;
  if (typeof task.isRunning === 'boolean') return task.isRunning;
  return primaryIsRunning(task) || task.workItems.some((item) => item.isRunning) || integrationRunning;
}

export type OfficeTaskListState = { label: string; tone: 'attention' | 'failed' | 'running' | 'review' | 'complete' | 'idle'; needsAttention: boolean };

export function taskListState(task: TaskView): OfficeTaskListState {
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
