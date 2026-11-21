import { useState } from 'react';
import { ArrowLeftRight, ChevronDown, ChevronUp, LoaderCircle, Settings, Square, UserCheck, Users } from 'lucide-react';

import { AnimalAvatar } from '@/modules/agent-office/modals/AnimalAvatar';
import { agentKindFor } from '@/modules/agent-office/modals/AgentIcon';
import { RoleFatigueBadge } from '@/modules/agent-office/modals/RoleFatigue';
import { RoleDisciplinePriority, DisciplineChip } from '@/modules/agent-office/RoleDisciplinePriority';
import { RoleAgentConfigDialog } from '@/modules/agent-office/modals/RoleAgentConfigDialog';
import { confirmStopExecution } from '@/modules/agent-office/utils/stopExecutionConfirmation';
import { api } from '@/shared/api';
import { formatAgentTuning, getAgentDisplayName, roleDisplayName } from '@/shared/utils';
import type { CredentialProfile, TaskApproval, TaskDefaultAgent, TaskRoleTemplate, TaskView, WorkItemView } from '@/shared/types';

const WORK_STATUS: Record<string, { label: string; tone: string }> = {
  pending: { label: '等待安排', tone: 'idle' },
  running: { label: '执行中', tone: 'running' },
  delivered: { label: '待验收', tone: 'review' },
  accepted: { label: '已验收', tone: 'complete' },
  failed: { label: '执行失败', tone: 'failed' },
  cancelled: { label: '已停止', tone: 'idle' },
  interrupted: { label: '已中断', tone: 'attention' },
};

export type InspectorTeamTabProps = {
  task: TaskView;
  approvals: TaskApproval[];
  credentials: CredentialProfile[];
  disabled: boolean;
  act: (request: () => Promise<Response>, success?: string) => Promise<boolean>;
  defaultAgent?: TaskDefaultAgent | null;
  onRoleConfigSaved?: () => void;
  onSwitchAgent?: (workerId?: string) => void;
  onSelectWorker?: (workerId: string | null) => void;
  focusedWorkerId?: string | null;
  primaryDisconnected?: boolean;
};

export function InspectorTeamTab({
  task,
  approvals,
  credentials,
  disabled,
  act,
  defaultAgent,
  onRoleConfigSaved,
  onSwitchAgent,
  onSelectWorker,
  focusedWorkerId,
  primaryDisconnected = false,
}: InspectorTeamTabProps) {
  const [expandedRoleId, setExpandedRoleId] = useState<string | null>(null);
  const [configRole, setConfigRole] = useState<TaskRoleTemplate | null>(null);

  const leadRole = task.selectedRoles?.find((r) => r.kind !== 'worker');
  const leadExecution = task.executions.find((e) => e.isPrimary);
  const leadProvider = leadExecution?.provider ?? leadRole?.provider ?? task.provider;
  const leadCredential = leadExecution?.credentialId ?? leadRole?.credentialId;
  const leadModel = leadExecution?.model ?? leadRole?.model;
  const leadBrand = agentKindFor({ provider: leadProvider, credentialId: leadCredential, credentials });
  const leadWaiting = approvals.some((a) => a.executionId === task.primarySessionId);
  const leadRunning = task.bossStatus === 'running' || task.bossStatus === 'waiting_approval' || task.autoConfiguration?.status === 'planning';
  const leadStateLabel = primaryDisconnected
    ? '连接中断'
    : leadWaiting
    ? '等待处理'
    : leadRunning
    ? '执行中'
    : task.status === 'completed'
    ? '已完成'
    : '待命';

  const workerRoles = (task.selectedRoles ?? []).filter((r) => r.kind === 'worker');
  const workItems = task.workItems ?? [];

  const handleStopWorker = async (workItemId: string) => {
    const item = workItems.find((entry) => entry.workItemId === workItemId);
    const role = task.selectedRoles?.find((entry) => (item?.roleId ? entry.roleId === item.roleId : entry.name === item?.title));
    if (!(await confirmStopExecution('role', item ? roleDisplayName(role, item.title) : undefined))) return;
    void act(() => api.tasks.stopWorkItem(workItemId), '已请求停止该员工');
  };

  const handleStopBoss = async () => {
    if (!task.primarySessionId) return;
    if (!(await confirmStopExecution('role', leadRole?.name ?? 'Boss'))) return;
    void act(() => api.tasks.stopBoss(task.taskId, task.primarySessionId!), '已请求停止主 Agent');
  };

  return (
    <div className="inspector-team-tab" aria-label="团队协同面板">
      {/* Boss / 主 Agent 模块 */}
      <section className="inspector-lead-card">
        <div
          className="inspector-lead-header"
          aria-label={`聚焦角色：${leadRole?.name ?? 'Boss'}`}
          onClick={() => onSelectWorker?.('boss')}
        >
          <AnimalAvatar
            animalId={leadRole?.animalId ?? 'lion'}
            role={leadRole}
            size={40}
            agent={leadBrand}
          />
          <div className="inspector-lead-info">
            <div className="inspector-lead-title-row">
              <strong>{leadRole?.name ?? 'Boss'}</strong>
              <span className="inspector-badge inspector-badge-primary">主协调者</span>
              <span
                className={`inspector-state-tag inspector-state-${leadRunning ? 'running' : leadWaiting ? 'attention' : 'idle'}`}
              >
                {leadRunning && <LoaderCircle size={11} className="office-composer-spin" />}
                {leadStateLabel}
              </span>
            </div>
            <div className="inspector-lead-meta">
              <span>{getAgentDisplayName(leadBrand)}</span>
              {leadModel && <span> · {formatAgentTuning(leadModel, leadExecution?.effort, leadExecution?.fastMode)}</span>}
            </div>
          </div>
        </div>

        {task.goal && <p className="inspector-lead-goal">{task.goal}</p>}

        <div className="inspector-lead-actions">
          {onSwitchAgent && (
            <button
              type="button"
              className="inspector-action-btn"
              disabled={disabled || task.status === 'archived'}
              onClick={() => onSwitchAgent()}
            >
              <ArrowLeftRight size={13} />
              <span>切换 Agent</span>
            </button>
          )}
          {leadRole && (
            <button
              type="button"
              className="inspector-action-btn"
              disabled={disabled}
              onClick={() => setConfigRole(leadRole)}
            >
              <Settings size={13} />
              <span>优先级链</span>
            </button>
          )}
          {leadRunning && (
            <button
              type="button"
              className="inspector-action-btn inspector-action-danger"
              disabled={disabled}
              onClick={() => { void handleStopBoss(); }}
            >
              <Square size={12} />
              <span>停止</span>
            </button>
          )}
        </div>
      </section>

      {/* 协作员工列表 */}
      <div className="inspector-section-heading">
        <div className="inspector-heading-left">
          <Users size={15} />
          <strong>协作角色与工作单</strong>
        </div>
        <span className="inspector-count-tag">{workItems.length || workerRoles.length} 个角色</span>
      </div>

      {workItems.length === 0 && workerRoles.length === 0 ? (
        <div className="inspector-empty-card">
          <UserCheck size={20} />
          <p>当前暂无分配的员工角色。在对话中发送任务要求，系统会自动规划并派工。</p>
        </div>
      ) : (
        <div className="inspector-worker-list">
          {(workItems.length > 0 ? workItems : workerRoles.map((r) => ({ roleId: r.roleId, title: r.name, status: 'pending' as const } as WorkItemView))).map((item) => {
            const role = task.selectedRoles?.find((r) => (item.roleId ? r.roleId === item.roleId : r.name === item.title));
            const execution = task.executions.find((e) => e.sessionId === item.assigneeSessionId);
            const provider = execution?.provider ?? item.provider ?? role?.provider ?? task.provider;
            const credentialId = execution?.credentialId ?? item.credentialId ?? role?.credentialId;
            const model = execution?.model ?? item.model ?? role?.model;
            const brand = agentKindFor({ provider, credentialId, credentials });
            const statusConfig = WORK_STATUS[item.status] ?? { label: item.status, tone: 'idle' };
            const isItemRunning = item.isRunning ?? false;
            const isWaitingApproval = approvals.some((a) => item.assigneeSessionId && a.executionId === item.assigneeSessionId);
            const isExpanded = expandedRoleId === (item.workItemId || item.roleId);

            return (
              <article
                key={item.workItemId || item.roleId || item.title}
                className={`inspector-worker-card ${focusedWorkerId === item.workItemId ? 'is-focused' : ''}`}
                data-state={item.status}
              >
                <div
                  className="inspector-worker-header"
                  aria-label={`聚焦角色：${roleDisplayName(role, item.title)}`}
                  onClick={() => {
                    setExpandedRoleId(isExpanded ? null : (item.workItemId || item.roleId || null));
                    if (item.workItemId && onSelectWorker) onSelectWorker(item.workItemId);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      setExpandedRoleId(isExpanded ? null : (item.workItemId || item.roleId || null));
                    }
                  }}
                >
                  <AnimalAvatar
                    animalId={role?.animalId ?? 'cat'}
                    role={role}
                    size={32}
                    agent={brand}
                  />
                  <div className="inspector-worker-summary">
                    <div className="inspector-worker-name-row">
                      <strong>{roleDisplayName(role, item.title)}</strong>
                      <DisciplineChip discipline={item.discipline} />
                      <span className={`inspector-state-tag inspector-state-${isWaitingApproval ? 'attention' : statusConfig.tone}`}>
                        {isItemRunning && <LoaderCircle size={10} className="office-composer-spin" />}
                        {isWaitingApproval ? '等待审批' : statusConfig.label}
                      </span>
                    </div>
                    <div className="inspector-worker-meta">
                      <span>{getAgentDisplayName(brand)}</span>
                      {model && <span> · {model}</span>}
                      {item.elapsedMs && item.elapsedMs > 0 && <span> · 耗时 {(item.elapsedMs / 1000).toFixed(1)}s</span>}
                    </div>
                  </div>
                  <div className="inspector-expand-toggle">
                    {isExpanded ? <ChevronUp size={16} /> : <ChevronDown size={16} />}
                  </div>
                </div>

                {item.goal && (
                  <p className="inspector-worker-goal">
                    <strong>负责：</strong>{item.goal}
                  </p>
                )}

                {/* 展开的深度信息与内联配置 */}
                {isExpanded && (
                  <div className="inspector-worker-details">
                    {item.acceptance && (
                      <div className="inspector-worker-block">
                        <span className="inspector-block-label">验收标准</span>
                        <p>{item.acceptance}</p>
                      </div>
                    )}
                    {item.worktreePath && (
                      <div className="inspector-worker-block">
                        <span className="inspector-block-label">独立工作区</span>
                        <code>{item.worktreePath}</code>
                      </div>
                    )}

                    {role && (
                      <div className="inspector-worker-block">
                        <span className="inspector-block-label">职能优先级排序</span>
                        <RoleDisciplinePriority
                          role={role}
                          disabled={disabled}
                          onSave={(disciplines) =>
                            act(
                              () => api.tasks.updateRole(role.roleId, { disciplines }),
                              '职能优先级已保存，将用于后续拆单与派工'
                            )
                          }
                        />
                      </div>
                    )}

                    <div className="inspector-worker-actions">
                      <RoleFatigueBadge
                        credentialId={credentialId}
                        provider={provider}
                        serverId={item.openCodeServerId ?? role?.openCodeServerId}
                      />
                      {role && (
                        <button
                          type="button"
                          className="inspector-action-btn"
                          onClick={() => setConfigRole(role)}
                        >
                          <Settings size={12} />
                          <span>优先级链</span>
                        </button>
                      )}
                      {onSwitchAgent && item.workItemId && (
                        <button
                          type="button"
                          className="inspector-action-btn"
                          disabled={disabled || isItemRunning || task.status === 'archived'}
                          onClick={() => onSwitchAgent(item.workItemId)}
                        >
                          <ArrowLeftRight size={12} />
                          <span>切换模型</span>
                        </button>
                      )}
                      {isItemRunning && item.workItemId && (
                        <button
                          type="button"
                          className="inspector-action-btn inspector-action-danger"
                          disabled={disabled}
                          onClick={() => { void handleStopWorker(item.workItemId); }}
                        >
                          <Square size={12} />
                          <span>停止员工</span>
                        </button>
                      )}
                    </div>
                  </div>
                )}
              </article>
            );
          })}
        </div>
      )}

      {/* 角色 Agent 优先级链配置弹窗 */}
      {configRole && (
        <RoleAgentConfigDialog
          open={Boolean(configRole)}
          role={configRole}
          defaultAgent={defaultAgent}
          credentials={credentials}
          onClose={() => setConfigRole(null)}
          onSaved={() => {
            setConfigRole(null);
            onRoleConfigSaved?.();
          }}
        />
      )}
    </div>
  );
}
