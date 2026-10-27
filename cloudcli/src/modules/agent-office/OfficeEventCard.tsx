import { agentKindFor } from '@/modules/agent-office/modals/AgentIcon';
import { AnimalAvatar } from '@/modules/agent-office/modals/AnimalAvatar';
import { roleDisplayName } from '@/shared/utils';
import type { CredentialProfile, LLMProvider, TaskRoleTemplate, TaskTimelineEntry, TaskView, WorkItemView } from '@/shared/types';

/** Milestone events that deserve a bubble card in the group chat; per-turn chatter stays in the activity records. */
export const CHAT_EVENT_TYPES = new Set([
  'task_created', 'auto_task_created',
  'auto_planning_started', 'auto_planning_completed', 'auto_configuration_started', 'auto_configuration_completed', 'auto_configuration_failed', 'auto_configuration_waiting', 'auto_execution_started', 'auto_execution_failed',
  'work_item_created', 'work_item_started', 'work_item_delivered', 'work_item_accepted', 'work_item_failed', 'work_item_retried', 'work_item_merged', 'work_item_fallback',
  'work_planning_started', 'work_plan_created', 'work_plan_failed', 'scheduler_paused', 'work_item_changes_requested',
  'integration_reviewing', 'integration_merging', 'integration_verifying', 'integration_cancelled',
  'integration_started', 'integration_completed', 'integration_failed', 'integration_rework_required',
  'work_item_coordination_started', 'work_item_coordination_completed', 'work_item_coordination_blocked', 'work_item_coordination_failed',
  'integration_coordination_started', 'integration_coordination_completed', 'integration_coordination_blocked', 'integration_coordination_failed',
  'work_record_saved',
]);

const EVENT_LABELS: Record<string, string> = {
  task_created: '建立任务', auto_task_created: '建立自动分工任务',
  auto_planning_started: '开始分析需求', auto_planning_completed: '完成分工规划', auto_configuration_started: '开始分析需求', auto_configuration_completed: '完成分工规划', auto_configuration_failed: '分工规划失败', auto_configuration_waiting: '等待角色配置', auto_execution_started: '开始执行任务', auto_execution_failed: '任务执行失败',
  work_item_created: '安排工作', work_item_started: '员工开工', work_item_delivered: '提交交付', work_item_accepted: '通过验收', work_item_failed: '执行失败', work_item_retried: '继续工作', work_item_merged: '已整合员工改动', work_item_fallback: '切换到备用 Agent',
  integration_started: '开始交付审查', integration_completed: '整合与验证完成', integration_failed: '整合失败', integration_rework_required: '交付需要返工',
  work_item_coordination_started: '负责人正在协调', integration_coordination_started: '负责人正在协调整合',
  work_item_coordination_completed: '负责人已完成协调', integration_coordination_completed: '负责人已完成整合协调',
  work_item_coordination_blocked: '负责人提出待处理问题', integration_coordination_blocked: '负责人提出整合待处理问题',
  work_item_coordination_failed: '负责人协调失败', integration_coordination_failed: '负责人整合协调失败',
  work_planning_started: '开始分配工作', work_plan_created: '分配工作完成', work_plan_failed: '分配工作失败', scheduler_paused: '调度已暂停', work_item_changes_requested: '要求返工',
  integration_reviewing: '负责人审查中', integration_merging: '整合交付中', integration_verifying: '验证结果中', integration_cancelled: '已停止整合',
  work_record_saved: '工作志已记录',
};

/** Timeline cards keep the same tone vocabulary as the rest of the office. */
export function eventTone(type: string) {
  if (type.includes('failed')) return 'failed';
  if (type.includes('blocked') || type.includes('waiting') || type.includes('interrupted') || type.includes('changes_requested') || type.includes('paused')) return 'waiting';
  if (type.includes('completed') || type.includes('accepted') || type.includes('delivered') || type === 'work_plan_created') return 'complete';
  return 'normal';
}

/** Persisted SQLite timestamps are UTC even when they omit the timezone suffix. */
export function formatEventTime(value: string | null | undefined) {
  if (!value) return '时间未知';
  const parsed = Date.parse(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d+)?$/.test(value) ? `${value.replace(' ', 'T')}Z` : value);
  return Number.isFinite(parsed) ? new Date(parsed).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '时间未知';
}

type EventCardActions = {
  onSelect: (id: string) => void;
  onAccept?: (workItemId: string) => void;
  onMerge?: (workItemId: string) => void;
  onRetry?: (workItemId: string) => void;
  onOpenRecords?: () => void;
  onDecision?: (eventId: number, reply: string) => void;
};

/** Used by AgentOfficeRoute to render one persisted timeline milestone as a chat bubble card. */
export function OfficeEventCard({ event, task, credentials = [], disabled, decisionPending = false, runtimeNotice, onAction }: { event: TaskTimelineEntry; task: TaskView; credentials?: CredentialProfile[]; disabled: boolean; decisionPending?: boolean; runtimeNotice?: string; onAction: EventCardActions }) {
  const item: WorkItemView | undefined = event.workItemId ? task.workItems.find((entry) => entry.workItemId === event.workItemId) : undefined;
  const owner: TaskRoleTemplate | undefined = item
    ? task.selectedRoles?.find((role) => item.roleId ? role.roleId === item.roleId : role.kind === 'worker' && role.name === item.title)
    : task.selectedRoles?.find((role) => role.kind !== 'worker');
  const name = roleDisplayName(owner, item?.title ?? (owner?.kind === 'solo' || !owner?.kind ? 'Boss' : owner?.name ?? '任务'));
  const brand = agentKindFor({ credentials, provider: (item?.provider ?? owner?.provider ?? task.provider) as LLMProvider | null, credentialId: item?.credentialId ?? owner?.credentialId });
  // Integration events arrive without a work item but still belong to the lead's review work.
  const label = EVENT_LABELS[event.type] ?? event.type.replace(/_/g, ' ');
  const recordPayload = event.type === 'work_record_saved' ? (event.payload ?? {}) as { recordId?: string; title?: string; tags?: unknown; employeeName?: string; vaultPath?: string } : null;
  const integrationPayload = event.type === 'integration_completed' ? (event.payload ?? {}) as { summary?: string; status?: string } : null;
  const recordTags = Array.isArray(recordPayload?.tags) ? recordPayload!.tags.filter((tag): tag is string => typeof tag === 'string') : [];
  const coordination = event.type.includes('_coordination_');
  const decision = event.type.endsWith('_coordination_blocked') || event.payload?.requiresDecision === true;
  const reason = typeof event.payload?.reason === 'string' ? event.payload.reason : typeof event.payload?.error === 'string' ? event.payload.error : '';
  const impact = typeof event.payload?.impact === 'string' ? event.payload.impact : '相关工作暂时无法继续，已保留现有进展。';
  const suggestions = Array.isArray(event.payload?.suggestedActions) ? event.payload.suggestedActions.filter((action): action is string => typeof action === 'string' && Boolean(action.trim())) : [];
  const coordinationMessage = event.type.endsWith('_started') ? event.payload?.message : event.payload?.summary;
  const decisionSubject = event.workItemId ? item?.title ?? '工作单' : '成果整合';

  return <article className="office-event-card office-chat-row" data-tone={decision ? 'waiting' : eventTone(event.type)} data-event={event.type}>
    <div className="office-event-body">
      <header className="office-event-heading" role="status">
        <strong>{label}</strong>
        {item && <span className="office-event-subject"><AnimalAvatar role={owner} animalId={owner?.animalId ?? 'cat'} size={18} agent={brand} />{roleDisplayName(owner, item.title)}</span>}
        {(coordination || !item && event.type.startsWith('integration_')) && <span>{coordination ? '负责人' : name}</span>}
        <time dateTime={event.createdAt}>{formatEventTime(event.createdAt)}</time>
      </header>
      {item?.goal && (event.type === 'work_item_created' || event.type === 'work_item_started') && <p className="office-event-goal">{item.goal}</p>}
      {recordPayload && (recordPayload.title || recordTags.length > 0) && <div className="office-event-record">
        {recordPayload.title && <p>{recordPayload.employeeName ?? '员工'} 交付已沉淀为工作志{recordPayload.vaultPath ? '，已保存到本机' : ''}。</p>}
        {recordTags.length > 0 && <div className="office-event-tags">{recordTags.map((tag) => <span key={tag}>#{tag}</span>)}</div>}
        {onAction.onOpenRecords && <button type="button" onClick={onAction.onOpenRecords}>查看工作志</button>}
      </div>}
      {integrationPayload?.summary && <p className="office-event-goal">{integrationPayload.summary}</p>}
      {coordination && !decision && typeof coordinationMessage === 'string' && <p className="office-event-goal">{coordinationMessage}</p>}
      {decision && <div className="office-event-decision">
        <strong className="office-event-decision-status">{decisionPending ? '等待你处理' : '已进入后续处理'}</strong>
        {runtimeNotice && decisionPending && <div role="status">{runtimeNotice}</div>}
        <p><b>原因</b><span>{reason || '负责人暂时无法自行解决，需要你确认处理方式。'}</span></p>
        <p><b>影响</b><span>{impact}</span></p>
        {suggestions.length > 0 && <div><b>建议处理</b><ul>{suggestions.map((suggestion, index) => <li key={`${index}:${suggestion}`}>{decisionPending && onAction.onDecision ? <button type="button" className="office-decision-option" disabled={disabled} aria-label={`使用建议 ${index + 1} 回复`} onClick={() => onAction.onDecision!(event.eventId, `关于「${decisionSubject}」的待处理问题，我的决策是：${suggestion}`)}><span>{suggestion}</span><small>填入回复</small></button> : <span>{suggestion}</span>}</li>)}</ul></div>}
        {decisionPending && onAction.onDecision && <div className="office-actions"><button type="button" disabled={disabled} onClick={() => onAction.onDecision!(event.eventId, `关于「${decisionSubject}」的待处理问题，我的决策是：`)}>回复我的决定</button><small>仅填入草稿，确认后发送给负责人。</small></div>}
      </div>}
      {item?.delivery && (event.type === 'work_item_delivered' || (event.type === 'work_item_retried' && item.delivery)) && <div className="office-event-delivery">
        <div className="office-delivery-banner">
          <span className="office-delivery-badge">📦 交付物</span>
          <p className="office-event-delivery-summary">{item.delivery.summary ?? '未返回摘要'}</p>
        </div>
        <details className="office-event-delivery-more">
          <summary>查看改动文件与验证详情 ▾</summary>
          <div className="office-delivery-details-body">
            {item.delivery.files && <div className="office-delivery-section"><span className="office-delivery-section-title">📁 改动文件</span><pre>{item.delivery.files}</pre></div>}
            {item.delivery.tests && <div className="office-delivery-section"><span className="office-delivery-section-title">🧪 验证结果</span><pre>{item.delivery.tests}</pre></div>}
            {(item.delivery.risks || item.delivery.blockers) && <div className="office-delivery-section"><span className="office-delivery-section-title">⚠️ 风险与阻塞</span><pre>{[item.delivery.risks, item.delivery.blockers].filter(Boolean).join('\n')}</pre></div>}
          </div>
        </details>
        <p className="office-muted">负责人会自动审查、验收并整合交付；需要返工时会暂停并记录原因。手动验收会提前确认此工作单，后续仍需整合验证。</p>
        <div className="office-actions">
          {event.type === 'work_item_delivered' && onAction.onAccept && <button type="button" className="office-btn-primary" disabled={disabled || item.status !== 'delivered'} onClick={() => onAction.onAccept!(item.workItemId)}>手动验收</button>}
          {item.status === 'accepted' && item.canModifyRepo && onAction.onMerge && <button type="button" disabled={disabled} onClick={() => onAction.onMerge!(item.workItemId)}>整合改动</button>}
          {item.status === 'failed' && onAction.onRetry && <button type="button" disabled={disabled} onClick={() => onAction.onRetry!(item.workItemId)}>重试</button>}
          <button type="button" className="office-btn-subtle" onClick={() => onAction.onSelect(item.workItemId)}>查看详情</button>
        </div>
      </div>}
      {!decision && (event.type === 'work_item_failed' || event.type === 'integration_failed' || coordination && event.type.endsWith('_failed')) && reason && <p className="office-event-error">{reason}</p>}
      {event.type === 'work_item_fallback' && typeof event.payload?.to === 'string' && <p className="office-event-goal">{`已切换到备用 Agent：${event.payload.to}`}</p>}
    </div>
  </article>;
}
