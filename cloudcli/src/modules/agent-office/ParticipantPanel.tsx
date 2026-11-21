import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';

import { Dialog, DialogContent, DialogTitle } from '@/shared/ui';
import { api, readApiJson } from '@/shared/api';
import { agentKindFor } from '@/modules/agent-office/modals/AgentIcon';
import { AnimalAvatar } from '@/modules/agent-office/modals/AnimalAvatar';
import { RoleFatigueBadge } from '@/modules/agent-office/modals/RoleFatigue';
import { RoleAgentInfo } from '@/modules/agent-office/modals/RoleAgentInfo';
import { Markdown } from '@/modules/chat';
import { roleDisplayName } from '@/shared/utils';
import type { AgentRequirement, CredentialProfile, TaskApproval, TaskDefaultAgent, TaskView, WorkItemChangesView, WorkItemRunView, WorkItemView } from '@/shared/types';
import { RoleAgentConfigDialog } from '@/modules/agent-office/modals/RoleAgentConfigDialog';
import { confirmStopExecution } from '@/modules/agent-office/utils/stopExecutionConfirmation';
import { RoleDisciplinePriority, DisciplineChip } from '@/modules/agent-office/RoleDisciplinePriority';
import '@/modules/agent-office/approval.css';

/** The role workbench's tabbed sections, replacing the previous linear layout. */
const PERSON_TABS = [
  { id: 'overview', name: '概览' },
  { id: 'requirements', name: '要求' },
  { id: 'delivery', name: '交付' },
  { id: 'advanced', name: '高级' },
] as const;

const RUN_STATUS_LABELS: Record<string, string> = { pending: '等待执行', running: '执行中', completed: '已完成', failed: '失败', cancelled: '已停止', interrupted: '已中断' };

type PersonTab = typeof PERSON_TABS[number]['id'];

/** Used by AgentOfficeRoute for role responsibilities, requirements and execution details. */
export function ParticipantPanel({
  task,
  worker,
  approvals,
  external,
  disabled,
  error,
  onClose,
  onEdit,
  onRework,
  onShowApprovals,
  act,
  credentials = [],
  defaultAgent,
  onRoleConfigSaved,
}: {
  credentials?: CredentialProfile[];
  task: TaskView;
  worker?: WorkItemView;
  approvals: TaskApproval[];
  external: string[];
  disabled: boolean;
  error: string | null;
  onClose: () => void;
  onEdit: () => void;
  onRework: () => void;
  onShowApprovals?: () => void;
  act: (request: () => Promise<Response>, success?: string) => Promise<boolean>;
  defaultAgent?: TaskDefaultAgent | null;
  onRoleConfigSaved?: () => void;
}) {
  // The selected workbench section; only one module is shown at a time instead of a long page.
  const [tab, setTab] = useState<PersonTab>('overview');
  const [roleConfigOpen, setRoleConfigOpen] = useState(false);
  // Worker run history is fetched only while its details are visible.
  const [runs, setRuns] = useState<WorkItemRunView[]>([]);
  // Diff data is actual worktree output and scrolls independently on narrow screens.
  const [changes, setChanges] = useState<WorkItemChangesView | null>(null);
  // Detail failures leave the task snapshot usable and offer a manual retry.
  const [detailError, setDetailError] = useState<string | null>(null);
  // Retry counter reissues a failed detail read without changing task identity.
  const [reload, setReload] = useState(0);
  // The role's requirements (global plus this project) are loaded while the workbench is open.
  const [requirements, setRequirements] = useState<AgentRequirement[]>([]);
  // The new-requirement draft stays until the server accepts it, so a failed save loses nothing.
  const [requirementDraft, setRequirementDraft] = useState({ trigger: '', content: '', scope: 'global' as 'global' | 'project' });
  // Requirement read/write failures appear inline without hiding the workbench.
  const [requirementError, setRequirementError] = useState<string | null>(null);
  // Reload counter reissues a requirement list after a change or a failed read.
  const [requirementReload, setRequirementReload] = useState(0);
  const role = task.selectedRoles?.find((entry) => worker ? entry.roleId === worker.roleId || (!worker.roleId && entry.name === worker.title) : entry.kind !== 'worker');
  const primary = task.executions.find((entry) => entry.isPrimary);
  const execution = worker ? task.executions.find((entry) => entry.sessionId === worker.assigneeSessionId) : primary;
  const provider = execution?.provider ?? (worker ? worker.provider : primary?.provider) ?? task.provider;
  const model = execution ? execution.model : worker?.model;
  const credentialId = execution ? execution.credentialId : worker?.credentialId;
  const brand = agentKindFor({ provider, credentialId, credentials });
  const isRunning = worker ? worker.isRunning : task.bossStatus === 'running' || task.bossStatus === 'waiting_approval' || task.autoConfiguration?.status === 'planning';
  const leadName = task.selectedRoles?.find((role) => role.kind !== 'worker')?.name ?? 'Boss';
  // An unassigned worker must never inherit the coordinator's approvals.
  const executionId = worker ? worker.assigneeSessionId : task.primarySessionId;
  const workItemId = worker?.workItemId;
  const personApprovals = approvals.filter((approval) => executionId && approval.executionId === executionId);
  const stateLabel = personApprovals.length ? '等待审批 / 回答' : isRunning ? '执行中' : worker ? ({ pending: '等待安排', running: '执行中', delivered: '已交付，待验收', accepted: '已验收', failed: '执行失败', cancelled: '已停止', interrupted: '已中断' })[worker.status] : task.status === 'completed' ? '已完成' : '空闲，可继续';

  useEffect(() => {
    let cancelled = false;
    if (!role?.roleId) { setRequirements([]); return; }
    setRequirementError(null);
    void api.tasks.requirements(role.roleId).then(readApiJson<{ data: AgentRequirement[] }>).then((result) => { if (!cancelled) setRequirements(result.data); })
      .catch((caught: unknown) => { if (!cancelled) setRequirementError(caught instanceof Error ? caught.message : String(caught)); });
    return () => { cancelled = true; };
  }, [role?.roleId, requirementReload]);

  // Scope label resolves the stored project id against this task so the user sees a project name.
  const requirementScope = (projectId: string | null) => projectId === null ? '全局' : `项目：${projectId === task.projectId ? task.projectName ?? task.projectPath ?? '当前项目' : projectId}`;

  const saveRequirement = async () => {
    if (!role?.roleId || !requirementDraft.content.trim()) return;
    setRequirementError(null);
    const projectId = requirementDraft.scope === 'global' ? null : task.projectId ?? null;
    const saved = await act(() => api.tasks.createRequirement({ roleId: role.roleId, projectId, trigger: requirementDraft.trigger.trim(), content: requirementDraft.content.trim() }), '要求已保存，将在该角色下次运行时生效');
    if (saved) { setRequirementDraft((previous) => ({ ...previous, trigger: '', content: '' })); setRequirementReload((value) => value + 1); }
  };

  useEffect(() => {
    let cancelled = false;
    if (!workItemId) return;
    setDetailError(null);
    void Promise.all([
      api.tasks.workItem(workItemId).then(readApiJson<{ data: { runs: WorkItemRunView[] } }>),
      api.tasks.workItemChanges(workItemId).then(readApiJson<{ data: WorkItemChangesView }>),
    ]).then(([runResult, diffResult]) => {
      if (cancelled) return;
      setRuns(runResult.data.runs);
      setChanges(diffResult.data);
    }).catch((error: unknown) => { if (!cancelled) setDetailError(error instanceof Error ? error.message : String(error)); });
    return () => { cancelled = true; };
  }, [workItemId, worker?.updatedAt, reload]);

  return <>
    <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
    <DialogContent className="office-person-panel office-root" aria-labelledby="office-person-title">
      <header><div className="office-person-identity"><AnimalAvatar animalId={role?.animalId} role={role} size={48} agent={brand} /><div><DialogTitle id="office-person-title" className="not-sr-only">{roleDisplayName(role, worker?.title ?? leadName)} · 角色工作台</DialogTitle><RoleAgentInfo provider={provider} credentialId={credentialId} model={model} effort={execution?.effort} fastMode={execution?.fastMode ?? undefined} execution credentials={credentials} /></div></div><button aria-label="关闭员工详情" onClick={onClose}>×</button></header>
      <nav className="office-person-tabs" aria-label="角色工作台视图">
        {PERSON_TABS.map((entry) => <button type="button" key={entry.id} aria-pressed={tab === entry.id} onClick={() => setTab(entry.id)}>{entry.name}</button>)}
      </nav>
      <div className="office-person-body">
        {error && <div role="alert" className="office-alert">{error}</div>}
        {tab === 'overview' && <>
          <section className="office-role-workbench" aria-label="本任务的职责">
            <div className="office-workbench-state">
              <strong>{stateLabel}</strong>
              {personApprovals.length > 0 && <button onClick={onShowApprovals ?? onClose}>在对话中处理审批 · {personApprovals.length}</button>}
            </div>
            <h3>当前负责<DisciplineChip discipline={worker?.discipline} /></h3>
            <p>{worker?.goal ?? task.goal ?? role?.responsibility ?? '负责本任务的协调、审查与整合'}</p>
            {worker?.acceptance && <><h3>交付要求</h3><p>{worker.acceptance}</p></>}

            {role && <>
              <RoleDisciplinePriority
                key={`${role.roleId}:${(role.disciplines ?? []).join(',')}`}
                role={role}
                disabled={disabled}
                onSave={(disciplines) => act(() => api.tasks.updateRole(role.roleId, { disciplines }), '职能优先级已保存，将用于本任务的拆单与派工')}
              />
              <div className="office-role-chain-section" style={{ marginTop: '16px', padding: '12px', background: 'var(--surface-color, rgba(0,0,0,0.03))', borderRadius: '8px', border: '1px solid var(--border-color, rgba(0,0,0,0.08))' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                  <strong>Agent 优先级链条</strong>
                  <button
                    type="button"
                    className="office-small-btn"
                    onClick={() => setRoleConfigOpen(true)}
                    style={{ fontSize: '13px', padding: '4px 10px', borderRadius: '4px', cursor: 'pointer' }}
                  >
                    配置 Agent 优先级
                  </button>
                </div>
                <p className="office-muted" style={{ fontSize: '12px', marginTop: '4px', marginBottom: '8px' }}>
                  {role.agentOverride ? '已为此角色单独定制优先级链' : '当前继承全局默认 Agent 优先级链'}
                </p>
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: '6px' }}>
                  {(role.agents && role.agents.length > 0 ? role.agents : (defaultAgent?.agents ?? [])).map((agentEntry, index) => (
                    <span
                      key={`${agentEntry.provider}-${index}`}
                      style={{
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: '4px',
                        padding: '2px 8px',
                        borderRadius: '12px',
                        background: index === 0 ? 'var(--primary-color-dim, rgba(24,144,255,0.12))' : 'var(--border-color, rgba(0,0,0,0.06))',
                        fontSize: '12px',
                        fontWeight: index === 0 ? 600 : 400,
                      }}
                    >
                      <span>{index + 1}.</span>
                      <span>{agentEntry.provider}</span>
                      {agentEntry.model && <span style={{ opacity: 0.7 }}>({agentEntry.model})</span>}
                      {index === 0 && <span style={{ fontSize: '10px', color: 'var(--primary-color, #1890ff)' }}>（首选）</span>}
                    </span>
                  ))}
                </div>
              </div>
            </>}
          </section>
          {executionId && external.includes(executionId) && <div className="office-alert">此执行由外部客户端发起，请在发起客户端处理审批。</div>}
        </>}
        {tab === 'requirements' && <section className="office-requirements" aria-label="该角色的要求与规范">
          <h3>要求与规范</h3>
          <p className="office-muted">该角色运行时自动生效；作用域可为全局或本项目。</p>
          {requirements.length ? <ul className="office-requirement-list">{requirements.map((requirement) => <li key={requirement.requirementId} className={requirement.enabled ? '' : 'is-disabled'}>
            <span className="office-requirement-scope">{requirementScope(requirement.projectId)}</span>
            {requirement.trigger && <span className="office-requirement-trigger">触发：{requirement.trigger}</span>}
            <p>{requirement.content}</p>
            <button type="button" aria-label={`删除要求：${requirement.content}`} disabled={disabled} onClick={() => { void (async () => { if (await act(() => api.tasks.deleteRequirement(requirement.requirementId), '要求已删除')) setRequirementReload((value) => value + 1); })(); }}>删除</button>
          </li>)}</ul> : <p className="office-muted">尚未为该角色设置要求。</p>}
          <div className="office-requirement-form">
            <label>作用域<select aria-label="要求作用域" value={requirementDraft.scope} disabled={disabled} onChange={(event) => setRequirementDraft((previous) => ({ ...previous, scope: event.target.value as 'global' | 'project' }))}><option value="global">全局</option><option value="project">本项目</option></select></label>
            <label>触发条件（可选）<input value={requirementDraft.trigger} disabled={disabled} maxLength={300} placeholder="如：总是 / 执行完操作后" onChange={(event) => setRequirementDraft((previous) => ({ ...previous, trigger: event.target.value }))} /></label>
            <label>要求内容<textarea aria-label="要求内容" value={requirementDraft.content} disabled={disabled} rows={2} maxLength={2000} placeholder="如：始终用中文回答" onChange={(event) => setRequirementDraft((previous) => ({ ...previous, content: event.target.value }))} /></label>
            <button type="button" className="primary" disabled={disabled || !requirementDraft.content.trim()} onClick={() => { void saveRequirement(); }}>添加要求</button>
          </div>
          {requirementError && <div className="office-error" role="alert">{requirementError}<button type="button" onClick={() => setRequirementReload((value) => value + 1)}>重试</button></div>}
        </section>}
        {tab === 'delivery' && (worker?.delivery ? <section className="office-delivery"><p className="office-muted">负责人自动审查与验收。手动验收会提前确认工作单，仍需完成整合与验证。</p><h3>交付结果 · {worker.status === 'accepted' ? '已验收' : '待验收'}</h3><Markdown>{worker.delivery.summary ?? '未返回摘要'}</Markdown><details><summary>验证、风险与交付操作</summary><h4>改动文件</h4><pre>{worker.delivery.files || '无记录'}</pre><h4>验证结果</h4><pre>{worker.delivery.tests || '未记录验证结果'}</pre><h4>风险 / 阻塞</h4><pre>{[worker.delivery.risks, worker.delivery.blockers].filter(Boolean).join('\n') || '无记录'}</pre><div className="office-actions"><button disabled={disabled || worker.status !== 'delivered'} onClick={() => { void act(() => api.tasks.acceptWorkItem(worker.workItemId), '此工作单已验收；任务仍需整合验证'); }}>手动验收工作单</button><button disabled={disabled || worker.status !== 'accepted' || !worker.canModifyRepo} onClick={() => { void act(() => api.tasks.mergeWorkItem(worker.workItemId), '员工改动整合请求已完成，请检查结果'); }}>整合改动</button><button disabled={disabled || worker.isRunning} onClick={onRework}>要求返工</button></div></details></section> : <p className="office-empty">尚无交付结果。</p>)}
        {tab === 'advanced' && <section className="office-workbench-advanced" aria-label="高级信息">
          <h3>高级信息 · 用量、差异与执行记录</h3>
          <RoleFatigueBadge credentialId={credentialId} provider={provider} serverId={worker?.openCodeServerId} />
          <dl className="office-facts"><dt>整个任务用量</dt><dd>{task.cost.tokensUsed.toLocaleString()} tokens{task.cost.anyUsageUnknown ? ' · 部分用量未知' : ''}</dd><dt>运行通道</dt><dd>{provider ?? '未配置'}</dd>{worker && <><dt>责任范围</dt><dd>{worker.scope ?? '未提供'}</dd><dt>工作区</dt><dd>{worker.canModifyRepo ? worker.worktreePath ?? '开始执行时创建独立 worktree' : '只读检查'}</dd><dt>依赖</dt><dd>{worker.dependencies.map((id) => task.workItems.find((entry) => entry.workItemId === id)?.title ?? id).join('、') || '无'}</dd><dt>尝试次数</dt><dd>{worker.runAttempts}</dd></>}</dl>
          {worker && <>
            {worker.status === 'pending' && worker.runAttempts === 0 && <div className="office-actions"><button disabled={disabled} onClick={onEdit}>编辑职责与依赖</button><button disabled={disabled} onClick={() => { void (async () => { if (await act(() => api.tasks.deleteWorkItem(worker.workItemId), '工作单已移除')) onClose(); })(); }}>移除工作单</button></div>}
            <button disabled={disabled || !['failed', 'cancelled', 'interrupted', 'delivered'].includes(worker.status)} onClick={() => { void act(() => api.tasks.retryWorkItem(worker.workItemId), '重试已提交，后台将按依赖和并发安排继续'); }}>重试</button>
            {detailError && <div role="alert" className="office-alert">{detailError}<button onClick={() => setReload((previous) => previous + 1)}>重试详情</button></div>}
            <button onClick={() => setReload((previous) => previous + 1)}>刷新差异与记录</button>
            <details><summary>文件改动（{changes?.files.length ?? 0}）</summary>{changes?.files.map((file) => <p key={file.path} className="office-file">{file.status} · {file.path}</p>)}<pre className="office-diff">{changes?.diff || '暂无可显示的差异'}</pre></details>
            <details><summary>执行记录</summary>{runs.length ? runs.map((run) => <article key={run.runId} className="office-run"><strong className="office-run-status" data-state={run.status}>{RUN_STATUS_LABELS[run.status] ?? run.status}</strong><small>{run.startedAt} → {run.finishedAt ?? '执行中'}</small><p>{run.usageUnknown ? '用量未知' : `${run.tokensUsed.toLocaleString()} tokens`}</p>{run.error && <pre className="office-error">{run.error}</pre>}</article>) : <p className="office-muted">尚未开始执行</p>}</details>
          </>}
          {executionId && <Link className="office-link" to={`/session/${encodeURIComponent(executionId)}?provider=${provider}`}>打开完整对话与工具活动 ↗</Link>}
        </section>}
      </div>
      <footer>{worker ? <button disabled={disabled || !worker.isRunning} onClick={() => { void (async () => { if (!(await confirmStopExecution('role', roleDisplayName(role, worker.title)))) return; await act(() => api.tasks.stopWorkItem(worker.workItemId), '已停止此员工，其他员工继续执行'); })(); }}>停止员工</button> : <button disabled={disabled || !isRunning} onClick={() => { void (async () => { if (!executionId || !(await confirmStopExecution('role', leadName))) return; await act(() => api.tasks.stopBoss(task.taskId, executionId), `已请求停止${leadName}`); })(); }}>停止{leadName}</button>}</footer>
    </DialogContent>
  </Dialog>
  {roleConfigOpen && role && (
    <RoleAgentConfigDialog
      open={roleConfigOpen}
      role={role}
      defaultAgent={defaultAgent}
      credentials={credentials}
      onClose={() => setRoleConfigOpen(false)}
      onSaved={() => {
        setRoleConfigOpen(false);
        onRoleConfigSaved?.();
      }}
    />
  )}
  </>;
}
