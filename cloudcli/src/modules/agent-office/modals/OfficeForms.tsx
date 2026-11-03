import { useEffect, useRef, useState } from 'react';

import { Dialog, DialogContent, DialogTitle } from '@/shared/ui';
import { api, readApiJson } from '@/shared/api';
import type { CredentialProfile, LLMProvider, Project, TaskDefaultAgent, TaskView, WorkItemView } from '@/shared/types';
import { WebChoicePicker } from '@/modules/agent-office/modals/WebChoicePicker';
import { RoleIdentity } from '@/modules/agent-office/RoleIdentity';
import { AgentFields } from '@/modules/agent-office/modals/AgentFields';

/** Used by AgentOfficeRoute for server-backed task creation, assignment, handoff and rework. */
export function OfficeForms({ mode, projects, task, worker, initialProjectId, initialGoal, onClose, onDone, credentials = [] }: { mode: 'create' | 'assign' | 'edit' | 'switch' | 'rework'; projects: Project[]; task: TaskView | null; worker?: WorkItemView; initialProjectId?: string; initialGoal?: string; credentials?: CredentialProfile[]; onClose: () => void; onDone: (taskId?: string) => void }) {
  // Form drafts remain local until the server confirms their mutation.
  const [title, setTitle] = useState(mode === 'edit' ? worker?.title ?? '' : '');
  // Task/project selection uses stable ids so similarly named projects stay distinct.
  const [projectId, setProjectId] = useState(initialProjectId || projects[0]?.projectId || '');
  // Goal/feedback is required before any assignment, creation or rework request.
  const [goal, setGoal] = useState(mode === 'edit' ? worker?.goal ?? '' : initialGoal ?? '');
  // Acceptance criteria make manual assignments independently verifiable.
  const [acceptance, setAcceptance] = useState(mode === 'edit' ? worker?.acceptance ?? '' : '');
  // Scope is a responsibility declaration, not a promise of filesystem enforcement.
  const [scope, setScope] = useState(mode === 'edit' ? worker?.scope ?? '' : '');
  // Dependency ids are submitted to the server scheduler rather than interpreted as UI order.
  const [dependencies, setDependencies] = useState<string[]>(mode === 'edit' ? worker?.dependencies ?? [] : []);
  // Read-only assignments reuse the project rather than create a writing worktree.
  const [readOnly, setReadOnly] = useState(mode === 'edit' ? worker?.canModifyRepo === false : false);
  // Execution choice binds an actual catalog model and optional OpenCode instance.
  const [agent, setAgent] = useState({ provider: (mode === 'create' ? null : mode === 'switch' ? (worker?.provider ?? task?.provider) === 'codex' ? 'opencode' : 'codex' : worker?.provider ?? task?.provider ?? 'codex') as LLMProvider | null, model: mode === 'edit' ? worker?.model ?? '' : '', serverId: mode === 'edit' ? worker?.openCodeServerId ?? '' : '', credentialId: (mode === 'edit' ? worker?.credentialId ?? task?.selectedRoles?.find((role) => role.roleId === worker?.roleId)?.credentialId : null) ?? null });
  // A missing default requires an explicit task-level planner selection.
  const [defaultAgent, setDefaultAgent] = useState<TaskDefaultAgent | null>(null);
  // The default read must finish before deciding whether the user needs a planner.
  const [defaultLoaded, setDefaultLoaded] = useState(mode !== 'create');
  // Model strength and Fast mode apply to this task-level planning execution.
  const [tuning, setTuning] = useState({ effort: null as string | null, fastMode: false });
  // In-flight submission blocks repeat actions and premature modal closure.
  const [submitting, setSubmitting] = useState(false);
  // Server validation stays in the form alongside the preserved draft.
  const [error, setError] = useState<string | null>(null);
  // Real preview records the checkpoint revision that the requested switch will inherit.
  const [preview, setPreview] = useState<{ summary: string; revision: number; sourceSessionId: string | null; targetProvider: LLMProvider; workItemId: string | null; requiresStop: boolean } | null>(null);
  // Preview failure is distinct from submission failure and prevents an unreviewed handoff.
  const [previewError, setPreviewError] = useState<string | null>(null);
  // A selected model can be submitted only after its real catalog has loaded.
  const [modelsReady, setModelsReady] = useState(false);
  // Failed checkpoint reads can be retried without discarding the selected target.
  const [previewAttempt, setPreviewAttempt] = useState(0);
  // Repeated submissions after a transport failure reuse this switch operation identity.
  const [switchRequestId] = useState(() => globalThis.crypto?.randomUUID?.() ?? `switch-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  const submissionLock = useRef(false);
  const planning = mode === 'assign' || mode === 'edit';
  const label = ({ create: '新建任务', assign: '分配工作', edit: '编辑未开始的工作单', switch: `重新分配 ${worker?.title ?? 'Boss'} 的 Agent`, rework: `要求 ${worker?.title ?? '员工'} 返工` })[mode];
  const plannerReady = defaultLoaded && (agent.provider ? Boolean(agent.model && modelsReady) : Boolean(defaultAgent?.provider));
  const formRole = task?.selectedRoles?.find((role) => worker ? role.roleId === worker.roleId || (!worker.roleId && role.name === worker.title) : role.kind !== 'worker');
  const displayRole = mode === 'switch' && formRole
    ? { ...formRole, provider: agent.provider ?? formRole.provider, credentialId: agent.credentialId !== undefined ? agent.credentialId : formRole.credentialId }
    : formRole;
  const taskId = task?.taskId;
  const workItemId = worker?.workItemId;

  useEffect(() => {
    if (mode !== 'create') return;
    let cancelled = false;
    void api.tasks.defaultAgent().then(readApiJson<{ data: TaskDefaultAgent | null }>).then((result) => { if (!cancelled) setDefaultAgent(result.data); }).catch(() => { if (!cancelled) setDefaultAgent(null); }).finally(() => { if (!cancelled) setDefaultLoaded(true); });
    return () => { cancelled = true; };
  }, [mode]);

  useEffect(() => {
    if (mode !== 'switch' || !taskId) return;
    let cancelled = false;
    setPreview(null);
    setPreviewError(null);
    if (!agent.provider) return;
    void api.tasks.previewSwitch(taskId, agent.provider, workItemId)
      .then(readApiJson<{ data: NonNullable<typeof preview> }>).then((result) => {
        if (!cancelled) setPreview(result.data);
      }).catch((caught: unknown) => {
        if (!cancelled) setPreviewError(caught instanceof Error ? caught.message : String(caught));
      });
    return () => { cancelled = true; };
  }, [mode, taskId, workItemId, agent.provider, task?.revision, previewAttempt]);

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (submissionLock.current) return;
    submissionLock.current = true;
    setSubmitting(true);
    setError(null);
    try {
      if (mode !== 'create' && mode !== 'rework' && !agent.provider) throw new Error('请手动选择执行 Agent。');
      const selection = { provider: agent.provider as LLMProvider, credentialId: agent.credentialId, ...(agent.model ? { model: agent.model } : {}), ...(agent.serverId ? { openCodeServerId: agent.serverId } : {}) };
      if (mode === 'create') {
        if (!plannerReady) throw new Error('没有默认 Agent，请手动选择本次规划 Agent。');
        if (!projectId || !goal.trim()) throw new Error('请填写具体目标。');
        const result = await readApiJson<{ data: TaskView }>(await api.tasks.createAuto({ projectId, goal: goal.trim(), ...(agent.provider ? { ...selection, effort: tuning.effort, fastMode: tuning.fastMode } : {}) }));
        onDone(result.data.taskId);
      } else if (planning && task) {
        const payload = { title: title.trim(), goal: goal.trim(), acceptance: acceptance.trim(), scope: scope.trim(), dependencies, canModifyRepo: !readOnly, ...selection };
        await readApiJson(await (mode === 'edit' && worker ? api.tasks.updateWorkItem(worker.workItemId, payload) : api.tasks.createWorkItem(task.taskId, payload)));
        onDone();
      } else if (mode === 'switch' && task) {
        if (!preview) throw new Error('请等待交接摘要加载完成。');
        await readApiJson(await (worker ? api.tasks.switchWorkItem(worker.workItemId, { ...selection, requestId: switchRequestId }) : api.tasks.switchAgent(task.taskId, { ...selection, revision: preview.revision, requestId: switchRequestId, stopCurrent: preview.requiresStop })));
        onDone();
      } else if (mode === 'rework' && worker) {
        await readApiJson(await api.tasks.reworkWorkItem(worker.workItemId, { feedback: goal.trim() }));
        onDone();
      }
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
      setSubmitting(false);
      submissionLock.current = false;
    }
  };

  return <Dialog open onOpenChange={(open) => { if (!open && !submitting) onClose(); }}>
    <DialogContent className="office-form-dialog office-root" data-mode={mode} aria-labelledby="office-form-title">
      <form onSubmit={(event) => { void submit(event); }}>
        <header><DialogTitle id="office-form-title" className="not-sr-only">{label}</DialogTitle><button type="button" aria-label="关闭表单" onClick={onClose} disabled={submitting}>×</button></header>
        <div className="office-form-body">
          {task && mode !== 'create' && <RoleIdentity credentials={credentials} role={displayRole} name={worker?.title ?? 'Boss'} size={32} />}
          {mode === 'create' && <WebChoicePicker label="所属项目" value={projectId} disabled={submitting || Boolean(initialProjectId)} onChange={setProjectId} options={projects.map((project) => ({ value: project.projectId!, label: `${project.displayName} · ${project.fullPath}` }))} />}
          {mode === 'create' && <section className="office-modal-intro office-task-auto-note" aria-label="任务自动执行说明"><strong>说明目标，剩下的交给团队</strong><p>系统会分析需求、自动分工并安排执行；员工 Agent 无需手动配置，会自动沿用规划 Agent。</p><span>需求分析 <i>→</i> 自动分工 <i>→</i> 开始执行</span></section>}
          {mode === 'create' && <details className="office-task-planner" open={defaultLoaded && !defaultAgent?.provider ? true : undefined}><summary>{defaultAgent?.provider ? '本次规划 Agent（可覆盖默认）' : '没有默认 Agent · 手动选择本次规划 Agent'}</summary><AgentFields {...agent} effort={tuning.effort} fastMode={tuning.fastMode} onChange={(selection) => setAgent((previous) => ({ ...previous, ...selection }))} onTuningChange={setTuning} onReady={setModelsReady} disabled={submitting || !defaultLoaded} /><p className="office-muted">本次选择只用于规划任务；未指定 Agent 的员工会自动沿用规划 Agent。</p></details>}
          {planning && <label>员工职责 / 工作单名称<input value={title} required maxLength={180} onChange={(event) => setTitle(event.target.value)} disabled={submitting} placeholder="例如：后端工程师" /></label>}
          {mode !== 'switch' && <label>{mode === 'rework' ? '返工要求' : '具体目标'}<textarea required rows={4} value={goal} onChange={(event) => setGoal(event.target.value)} disabled={submitting} placeholder="明确说明要完成什么" /></label>}
          {planning && <>
            <label>验收条件<textarea required rows={2} value={acceptance} onChange={(event) => setAcceptance(event.target.value)} disabled={submitting} placeholder="例如：接口通过现有测试，并列出验证结果" /></label>
            <label>文件 / 模块责任范围<input value={scope} required onChange={(event) => setScope(event.target.value)} disabled={submitting} placeholder="例如：server/modules/auth/**" /></label>
            <details className="office-assignment-advanced"><summary>执行方式与依赖</summary><div className="office-assignment-options"><p className="office-muted">范围声明会写入员工指令；修改代码的员工使用独立 Git worktree。</p>
            <label className="office-checkbox"><input type="checkbox" checked={readOnly} onChange={(event) => setReadOnly(event.target.checked)} disabled={submitting} />仅阅读与检查，不修改仓库</label>
            {Boolean(task?.workItems.length) && <fieldset><legend>等待这些工作单交付后开始</legend>{task?.workItems.filter((item) => item.workItemId !== worker?.workItemId).map((item) => <label className="office-checkbox" key={item.workItemId}><input type="checkbox" aria-label={item.title} disabled={submitting} checked={dependencies.includes(item.workItemId)} onChange={(event) => setDependencies((previous) => event.target.checked ? [...previous, item.workItemId] : previous.filter((id) => id !== item.workItemId))} /><RoleIdentity credentials={credentials} role={task.selectedRoles?.find((role) => role.roleId === item.roleId)} name={item.title} /></label>)}</fieldset>}</div></details>
          </>}
          {mode !== 'rework' && mode !== 'create' && <AgentFields {...agent} onChange={(selection) => setAgent((previous) => ({ ...previous, ...selection, provider: selection.provider }))} onReady={setModelsReady} disabled={submitting} />}
          {mode === 'switch' && <div className="office-handoff"><strong>交接摘要 · 真实工作检查点</strong>{previewError ? <div role="alert" className="office-error">{previewError}<button type="button" disabled={submitting} onClick={() => setPreviewAttempt((previous) => previous + 1)}>重试交接摘要</button></div> : !preview ? <p role="status">正在读取目标、对话、文件与验证状态…</p> : <><pre>{preview.summary}</pre>{preview.requiresStop && <p className="office-muted">原执行仍在运行，后台需确认停止后才会启动目标执行。</p>}<small>检查点版本 {preview.revision} · 当前执行者 {worker?.provider ?? task?.provider}</small></>}<p className="office-muted">提交后会检查目标服务、确认原执行状态，再创建或恢复目标会话。</p></div>}
          {error && <p role="alert" className="office-error">{error}</p>}
        </div>
        <footer><button type="button" onClick={onClose} disabled={submitting}>取消</button><button className="primary" type="submit" disabled={submitting || (mode === 'create' && (!projectId || !goal.trim() || !plannerReady)) || (mode !== 'rework' && mode !== 'create' && (!agent.model || !modelsReady)) || (mode === 'switch' && (!preview || Boolean(previewError)))}>{submitting ? mode === 'switch' ? preview?.requiresStop ? '确认停止并交接中…' : '准备目标会话并交接中…' : mode === 'create' ? '正在自动配置…' : '处理中…' : mode === 'switch' ? '交接并继续' : mode === 'assign' ? '加入工作单' : mode === 'edit' ? '保存工作单' : mode === 'rework' ? '提交返工要求' : '自动分配并开始'}</button></footer>
      </form>
    </DialogContent>
  </Dialog>;
}
