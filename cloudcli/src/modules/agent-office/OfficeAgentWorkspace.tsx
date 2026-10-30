import type { ComponentProps } from 'react';
import { ArrowLeftRight, History, LoaderCircle, MessageSquare, NotebookText, Square, Users } from 'lucide-react';

import { Dialog, DialogContent, DialogTitle } from '@/shared/ui';
import { OfficeEventCard } from '@/modules/agent-office/OfficeEventCard';
import { OfficeExecutionActivity } from '@/modules/agent-office/OfficeExecutionActivity';
import { AgentIcon, agentKindFor } from '@/modules/agent-office/modals/AgentIcon';
import { AnimalAvatar } from '@/modules/agent-office/modals/AnimalAvatar';
import { RoleFatigueBadge } from '@/modules/agent-office/modals/RoleFatigue';
import { formatAgentTuning, getAgentDisplayName } from '@/shared/utils';
import type { CredentialProfile, TaskApproval, TaskExecution, TaskHistoryMessage, TaskRoleTemplate, TaskTimelineEntry, TaskView, WorkItemView } from '@/shared/types';

/** One deduplicated Agent row shared by the conversation strip and the workspace sheet. */
export type OfficeWorkspaceAgent = {
  id: string;
  executionId: string | null;
  worker?: WorkItemView;
  role?: TaskRoleTemplate;
  name: string;
  running: boolean;
  execution?: TaskExecution;
};

export type OfficeWorkspaceTab = 'agents' | 'context' | 'activity';

const WORK_STATUS: Record<string, string> = {
  pending: '等待安排',
  running: '执行中',
  delivered: '待验收',
  accepted: '已验收',
  failed: '执行失败',
  cancelled: '已停止',
  interrupted: '已中断',
};

/** Used by AgentOfficeRoute as the single mobile sheet for concurrent agents, handoff context and execution activity. */
export function OfficeAgentWorkspace({
  task,
  participants,
  approvals,
  credentials,
  disabled,
  tab,
  onTabChange,
  onClose,
  onSelect,
  onSwitchAgent,
  onOpenRecords,
  onStopAll,
  activity,
  events,
  decisions,
  onEventAction,
  historyFilter,
  onHistoryFilterChange,
  primaryDisconnected,
  decisionCount,
}: {
  task: TaskView;
  participants: OfficeWorkspaceAgent[];
  approvals: TaskApproval[];
  credentials: CredentialProfile[];
  disabled: boolean;
  tab: OfficeWorkspaceTab;
  onTabChange: (tab: OfficeWorkspaceTab) => void;
  onClose: () => void;
  onSelect: (id: string) => void;
  onSwitchAgent: (workerId?: string) => void;
  onOpenRecords: () => void;
  onStopAll: () => void;
  activity: TaskHistoryMessage[];
  events: TaskTimelineEntry[];
  decisions: TaskTimelineEntry[];
  onEventAction: ComponentProps<typeof OfficeEventCard>['onAction'];
  historyFilter: string;
  onHistoryFilterChange: (value: string) => void;
  primaryDisconnected: boolean;
  decisionCount: number;
}) {
  const lead = participants.find((person) => person.id === 'boss') ?? participants[0];
  const workers = participants.filter((person) => person.id !== lead?.id);
  const running = participants.filter((person) => person.running);
  const leadProvider = lead?.execution?.provider ?? lead?.role?.provider ?? task.provider;
  const leadCredential = lead?.execution?.credentialId ?? lead?.role?.credentialId;
  const leadModel = lead?.execution?.model ?? lead?.role?.model;
  const leadBrand = agentKindFor({ provider: leadProvider, credentialId: leadCredential, credentials });
  const leadWaiting = decisionCount > 0 || approvals.some((approval) => approval.executionId === lead?.executionId);
  const leadState = primaryDisconnected ? '连接中断' : leadWaiting ? '等待你处理' : running.some((person) => person.id === lead?.id) ? '执行中' : task.status === 'completed' ? '已完成' : '待命';
  const filterLabel = historyFilter === 'all' ? '全部 Agent' : participants.find((person) => person.executionId === historyFilter)?.name ?? '所选 Agent';

  return <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
    <DialogContent className="office-agent-workspace office-root" aria-labelledby="office-agent-workspace-title">
      <header className="office-workspace-header">
        <div>
          <DialogTitle id="office-agent-workspace-title" className="not-sr-only office-workspace-title">Agent 工作区</DialogTitle>
          <small>{running.length ? `${running.length} 个正在并发工作` : '当前没有执行中的 Agent'}</small>
        </div>
        <button type="button" aria-label="关闭 Agent 工作区" onClick={onClose}>×</button>
      </header>
      <nav className="office-workspace-tabs" aria-label="Agent 工作区视图">
        <button type="button" aria-pressed={tab === 'agents'} onClick={() => onTabChange('agents')}><Users size={15} />团队{workers.length ? ` ${workers.length}` : ''}</button>
        <button type="button" aria-pressed={tab === 'context'} onClick={() => onTabChange('context')}><History size={15} />上下文</button>
        <button type="button" aria-pressed={tab === 'activity'} onClick={() => onTabChange('activity')}><MessageSquare size={15} />执行</button>
      </nav>
      <div className="office-workspace-body">
        {tab === 'agents' && <>
          <section className="office-workspace-lead" aria-label="当前主 Agent">
            <div className="office-workspace-lead-main">
              <AnimalAvatar animalId={lead?.role?.animalId ?? 'lion'} role={lead?.role} size={38} agent={leadBrand} />
              <div>
                <span>主 Agent</span>
                <strong>{lead?.name ?? 'Boss'}</strong>
                <small>{getAgentDisplayName(leadBrand)}{leadModel ? ` · ${formatAgentTuning(leadModel, lead?.execution?.effort, lead?.execution?.fastMode)}` : ''}</small>
              </div>
              <span className="office-workspace-state" data-state={running.some((person) => person.id === lead?.id) ? 'running' : 'idle'}>{running.some((person) => person.id === lead?.id) && <LoaderCircle size={12} className="office-composer-spin" />}{leadState}</span>
            </div>
            <div className="office-workspace-lead-actions">
              <button type="button" disabled={disabled || task.status === 'archived'} onClick={() => onSwitchAgent()}><ArrowLeftRight size={14} />切换 Agent</button>
              <button type="button" aria-label={`查看角色：${lead?.name ?? 'Boss'}`} disabled={disabled} onClick={() => onSelect(lead?.id ?? 'boss')}>查看详情</button>
            </div>
          </section>

          <div className="office-workspace-section-head">
            <strong>协作 Agent</strong>
            <span>{workers.length} 位 · {running.filter((person) => person.id !== lead?.id).length} 个并发</span>
          </div>
          {workers.length
            ? <div className="office-workspace-agents">
              {workers.map((person) => {
                const item = person.worker;
                const provider = item?.provider ?? person.execution?.provider ?? person.role?.provider ?? task.provider;
                const credentialId = item?.credentialId ?? person.execution?.credentialId ?? person.role?.credentialId;
                const model = item?.model ?? person.execution?.model ?? person.role?.model;
                const waiting = approvals.some((approval) => approval.executionId === person.executionId);
                const state = waiting ? '等待审批' : person.running ? '执行中' : item ? WORK_STATUS[item.status] ?? item.status : '待命';
                return <article className="office-workspace-agent" key={person.id} data-state={waiting ? 'waiting' : person.running ? 'running' : item?.status ?? 'idle'}>
                  <button type="button" className="office-workspace-agent-main" aria-label={`查看角色：${person.name}`} onClick={() => onSelect(person.id)}>
                    <AnimalAvatar animalId={person.role?.animalId ?? 'cat'} role={person.role} size={30} agent={agentKindFor({ provider, credentialId, credentials })} />
                    <span>
                      <strong>{person.name}</strong>
                      <small>{state}{item?.goal ? ` · ${item.goal}` : ''}</small>
                      <em>{getAgentDisplayName(agentKindFor({ provider, credentialId, credentials }))}{model ? ` · ${model}` : ''}</em>
                    </span>
                  </button>
                  <div className="office-workspace-agent-actions">
                    <RoleFatigueBadge credentialId={credentialId} provider={provider} serverId={item?.openCodeServerId ?? person.role?.openCodeServerId} />
                    {item && <button type="button" aria-label={`切换 ${person.name} 的 Agent`} disabled={disabled || person.running || task.status === 'archived'} onClick={() => onSwitchAgent(item.workItemId)}><ArrowLeftRight size={13} />切换</button>}
                  </div>
                </article>;
              })}
            </div>
            : <div className="office-workspace-empty"><Users size={22} /><p>还没有协作 Agent。直接发送任务，系统会自动安排角色。</p></div>}
          <button type="button" className="office-workspace-records" onClick={onOpenRecords}><NotebookText size={16} /><span><strong>共享工作记录</strong><small>同项目内的交付、结论和标签都汇总在这里</small></span></button>
        </>}

        {tab === 'context' && <>
          <section className="office-context-hero" aria-label="上下文策略">
            <span className="office-context-kicker">默认交接策略</span>
            <strong>只交接结论，不重复灌入整段历史</strong>
            <p>切换 Agent 时使用服务端生成的工作检查点：目标、最近进展、改动状态和必要上下文。各 Agent 的运行记录彼此隔离，共享项目工作区与工作记录。</p>
          </section>
          <div className="office-context-stats">
            <div><strong>{task.cost.tokensUsed.toLocaleString()}</strong><span>本对话 tokens{task.cost.anyUsageUnknown ? '（部分未知）' : ''}</span></div>
            <div><strong>{participants.length}</strong><span>参与的 Agent</span></div>
            <div><strong>{workers.length + 1}</strong><span>上下文通道</span></div>
          </div>
          <section className="office-context-section">
            <div className="office-workspace-section-head"><strong>查看上下文</strong><span>{filterLabel}</span></div>
            <div className="office-context-filters" aria-label="按 Agent 查看上下文">
              <button type="button" aria-pressed={historyFilter === 'all'} onClick={() => onHistoryFilterChange('all')}>全部</button>
              {participants.map((person) => person.executionId ? <button type="button" key={person.id} aria-pressed={historyFilter === person.executionId} onClick={() => onHistoryFilterChange(person.executionId!)}>{person.name}</button> : null)}
            </div>
            <p className="office-context-note">仅改变当前查看范围，不会把其他 Agent 的记录发送给模型。</p>
          </section>
          <section className="office-context-section">
            <div className="office-workspace-section-head"><strong>最近一次交接</strong><span>{task.latestHandoff?.createdAt ? new Date(task.latestHandoff.createdAt).toLocaleString() : '尚未交接'}</span></div>
            {task.latestHandoff?.summary
              ? <pre className="office-handoff-summary">{task.latestHandoff.summary}</pre>
              : <div className="office-context-empty"><History size={19} /><p>当前 Agent 尚未切换过。需要换模型或换执行端时，点下方按钮生成真实交接摘要。</p></div>}
            <button type="button" className="primary office-context-switch" disabled={disabled || task.status === 'archived'} onClick={() => onSwitchAgent()}><ArrowLeftRight size={15} />切换主 Agent</button>
          </section>
          <section className="office-context-section office-context-paths">
            <div className="office-workspace-section-head"><strong>共享工作区</strong><span>{task.projectPaths?.length ?? (task.projectPath ? 1 : 0)} 个项目</span></div>
            {(task.projectPaths?.length ? task.projectPaths : task.projectPath ? [task.projectPath] : []).map((path) => <code key={path}>{path}</code>)}
          </section>
        </>}

        {tab === 'activity' && <>
          <div className="office-workspace-section-head"><strong>并发执行</strong><span>{running.length} 个正在工作</span></div>
          {running.length > 0
            ? <div className="office-workspace-running">
              {running.map((person) => <div key={person.id}><LoaderCircle size={14} className="office-composer-spin" /><span><strong>{person.name}</strong><small>{person.worker?.goal ?? '协调与整合'}</small></span></div>)}
              <button type="button" disabled={disabled} onClick={onStopAll}><Square size={13} />全部停止</button>
            </div>
            : <div className="office-workspace-empty"><MessageSquare size={22} /><p>暂无并发执行。新的任务会自动按依赖并发调度。</p></div>}
          {events.length > 0 && <div className="office-workspace-timeline">
            {events.map((event) => <OfficeEventCard key={event.eventId} event={event} task={task} credentials={credentials} disabled={disabled} decisionPending={decisions.some((decision) => decision.eventId === event.eventId)} runtimeNotice={primaryDisconnected ? '验证连接中断，后台可能仍在执行。' : undefined} onAction={onEventAction} />)}
          </div>}
          {activity.length > 0
            ? <OfficeExecutionActivity messages={activity} />
            : events.length === 0 && <div className="office-context-empty"><AgentIcon agent={agentKindFor({ provider: task.provider, credentials })} size={18} /><p>Agent 开始处理后，这里会显示工具与执行记录。</p></div>}
        </>}
      </div>
    </DialogContent>
  </Dialog>;
}
