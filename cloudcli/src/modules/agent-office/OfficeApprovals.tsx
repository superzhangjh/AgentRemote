import { useEffect, useRef, useState } from 'react';
import { LoaderCircle } from 'lucide-react';

import { RoleIdentity } from '@/modules/agent-office/RoleIdentity';
import { api } from '@/shared/api';
import type { CredentialProfile, Question, TaskApproval, TaskView } from '@/shared/types';
import '@/modules/agent-office/approval.css';

/** Used by the office conversation to answer the original execution's requests in a paginated chat card. */
export function OfficeApprovals({ task, approvals, external, disabled, error, drafts, onDraft, act, credentials = [] }: {
  task: TaskView; approvals: TaskApproval[]; external: string[]; disabled: boolean; error: string | null;
  drafts: Record<string, string>; onDraft: (id: string, value: string) => void; credentials?: CredentialProfile[];
  act: (request: () => Promise<Response>, success?: string) => Promise<boolean>;
}) {
  // Only the selected request is rendered; answer drafts remain owned by the conversation.
  const [selectedApprovalKey, setSelectedApprovalKey] = useState<string | null>(null);
  // Disable a submitted decision until its original runtime removes or restores the request.
  const [sentApprovals, setSentApprovals] = useState<string[]>([]);
  // The request whose answer is currently in flight, so its button can spin
  // from the first tap until the server accepts or rejects it.
  const [sendingApprovalKey, setSendingApprovalKey] = useState<string | null>(null);
  // Synchronous re-entry lock: two taps in one tick both see the pre-render state.
  const decisionLock = useRef(false);
  const confirmationTimers = useRef(new Set<ReturnType<typeof setTimeout>>());
  const approvalKey = (approval: TaskApproval) => `${approval.executionId}:${approval.runId ?? ''}:${approval.requestId}`;
  // Resolve the request that has waited longest first; stable input order breaks ties and invalid timestamps.
  const orderedApprovals = approvals.map((approval, arrivalOrder) => ({
    approval,
    arrivalOrder,
    receivedAt: Date.parse(approval.receivedAt),
  })).sort((left, right) => {
    const leftHasTime = Number.isFinite(left.receivedAt);
    const rightHasTime = Number.isFinite(right.receivedAt);
    if (leftHasTime !== rightHasTime) return leftHasTime ? -1 : 1;
    if (leftHasTime && rightHasTime && left.receivedAt !== right.receivedAt) return left.receivedAt - right.receivedAt;
    return left.arrivalOrder - right.arrivalOrder;
  }).map(({ approval }) => approval);
  const activeApproval = orderedApprovals.find((approval) => approvalKey(approval) === selectedApprovalKey) ?? orderedApprovals[0];
  const activeKey = activeApproval ? approvalKey(activeApproval) : '';
  const index = orderedApprovals.indexOf(activeApproval);
  const approvalInput = activeApproval?.input && typeof activeApproval.input === 'object' ? activeApproval.input as { questions?: Question[] } : {};
  const questions = Array.isArray(approvalInput.questions) ? approvalInput.questions : [];
  const resource = activeApproval?.context;
  const resourceText = resource == null ? null : typeof resource === 'string' ? resource
    : Array.isArray(resource) && resource.every((entry) => typeof entry === 'string') ? resource.join('\n') : JSON.stringify(resource, null, 2);
  const sent = activeApproval ? sentApprovals.includes(activeKey) : false;
  const deciding = activeApproval ? sendingApprovalKey === activeKey : false;
  const externallyOwned = Boolean(activeApproval && external.includes(activeApproval.executionId));
  const locked = disabled || sent || externallyOwned || deciding;
  const worker = task.workItems.find((item) => item.workItemId === activeApproval?.workItemId || item.assigneeSessionId === activeApproval?.executionId);
  const role = task.selectedRoles?.find((entry) => worker ? entry.roleId === worker.roleId || (!worker.roleId && entry.name === worker.title) : entry.kind !== 'worker');

  useEffect(() => {
    const timers = confirmationTimers.current;
    return () => { timers.forEach(clearTimeout); };
  }, []);

  const decide = async (allow: boolean) => {
    if (!activeApproval || locked || decisionLock.current) return;
    decisionLock.current = true;
    setSendingApprovalKey(activeKey);
    const requestId = activeApproval.requestId;
    const answers = Object.fromEntries(questions.map((question, questionIndex) => [question.question, drafts[`${activeKey}:${questionIndex}`] ?? '']));
    try {
      if (await act(() => api.tasks.resolveApproval(task.taskId, requestId, {
        executionId: activeApproval.executionId, runId: activeApproval.runId, allow,
        ...(allow && questions.length ? { updatedInput: { ...approvalInput, answers } } : {}),
      }), allow ? '审批已发送，等待原执行确认' : '拒绝已发送，等待原执行确认')) {
        setSentApprovals((previous) => [...previous, activeKey]);
        // The gateway can restore a request after reply failure; permit a bounded retry.
        const timer = setTimeout(() => {
          setSentApprovals((previous) => previous.filter((id) => id !== activeKey));
          confirmationTimers.current.delete(timer);
        }, 10000);
        confirmationTimers.current.add(timer);
      }
    } finally {
      decisionLock.current = false;
      setSendingApprovalKey(null);
    }
  };

  if (!activeApproval) return null;
  return <article className="office-inline-approvals office-chat-row" aria-label="对话审批">
    <section className="office-approval-view" aria-label="待处理审批">
      <header className="office-approval-heading">
        <RoleIdentity role={role} name={worker?.title ?? 'Boss'} credentials={credentials} />
        <strong>等待{questions.length ? '回答' : '审批'}：{activeApproval.toolName}</strong>
        {orderedApprovals.length > 1 && <nav className="office-approval-pages" aria-label="选择审批请求，按到达时间从早到晚排列">
          <span className="office-approval-order-hint">较早请求优先</span>
          <button type="button" aria-label="上一条审批" disabled={index === 0} onClick={() => setSelectedApprovalKey(approvalKey(orderedApprovals[index - 1]))}>‹</button>
          <span aria-live="polite">{index + 1} / {orderedApprovals.length}</span>
          {orderedApprovals.map((approval, page) => <button type="button" key={approvalKey(approval)} aria-label={`审批 ${page + 1}：${approval.toolName}`} aria-pressed={page === index} onClick={() => setSelectedApprovalKey(approvalKey(approval))}>{page + 1}</button>)}
          <button type="button" aria-label="下一条审批" disabled={index === orderedApprovals.length - 1} onClick={() => setSelectedApprovalKey(approvalKey(orderedApprovals[index + 1]))}>›</button>
        </nav>}
      </header>
      <div className="office-approval-body" key={activeKey}>
        {error && <div role="alert" className="office-alert">{error}</div>}
        {externallyOwned && <div className="office-alert">此执行由外部客户端发起，请在发起客户端处理审批。</div>}
        {resourceText && <section className="office-approval-resources" aria-label="请求访问的资源"><h3>请求访问的资源</h3><pre>{resourceText}</pre></section>}
        {questions.map((question, questionIndex) => {
          const draftId = `${activeKey}:${questionIndex}`;
          const selectedOptions = (drafts[draftId] ?? '').split(', ').filter(Boolean);
          return <fieldset key={draftId}><legend>{question.question}{question.multiSelect ? '（可多选）' : ''}</legend>
            {question.options?.map((option) => <label className="office-approval-option" key={option.label}><input type={question.multiSelect ? 'checkbox' : 'radio'} name={draftId} checked={selectedOptions.includes(option.label)} disabled={locked} onChange={(event) => onDraft(draftId, question.multiSelect ? (event.target.checked ? [...selectedOptions, option.label] : selectedOptions.filter((value) => value !== option.label)).join(', ') : option.label)} /><span>{option.label}{option.description && <small>{option.description}</small>}</span></label>)}
            <label>{question.question}<input value={drafts[draftId] ?? ''} disabled={locked} onChange={(event) => onDraft(draftId, event.target.value)} placeholder="选择选项，或输入回答" /></label>
          </fieldset>;
        })}
        <details className="office-approval-debug"><summary>查看工具参数</summary><pre>{JSON.stringify(activeApproval.input ?? {}, null, 2)}</pre></details>
      </div>
      <footer className="office-approval-footer">
        {sent && <p role="status" className="office-muted">等待原执行确认；10 秒后仍未确认时可重试。</p>}
        <button type="button" disabled={locked} aria-busy={deciding} onClick={() => { void decide(false); }}>
          {deciding && <LoaderCircle size={14} className="office-composer-spin" aria-hidden />}
          {deciding ? '拒绝中…' : '拒绝'}
        </button>
        <button
          type="button"
          className="primary"
          disabled={locked || questions.some((_, questionIndex) => !drafts[`${activeKey}:${questionIndex}`]?.trim())}
          aria-busy={deciding}
          onClick={() => { void decide(true); }}
        >
          {deciding && <LoaderCircle size={14} className="office-composer-spin" aria-hidden />}
          {sent ? '已发送' : deciding ? (questions.length ? '发送中…' : '批准中…') : questions.length ? '发送回答' : '批准'}
        </button>
      </footer>
    </section>
  </article>;
}
