import { useEffect, useMemo, useRef } from 'react';
import type { ReactNode } from 'react';
import { Check, LoaderCircle, Square, TriangleAlert } from 'lucide-react';

import { Markdown } from '@/modules/chat';
import { formatEventTime } from '@/modules/agent-office/OfficeEventCard';
import { OfficeDeliverySummaryCard } from '@/modules/agent-office/OfficeDeliverySummaryCard';
import { OfficeExecutionActivity } from '@/modules/agent-office/OfficeExecutionActivity';
import { OfficeMessageAttachments } from '@/modules/agent-office/OfficeMessageAttachments';
import { agentKindFor } from '@/modules/agent-office/modals/AgentIcon';
import { AnimalAvatar } from '@/modules/agent-office/modals/AnimalAvatar';
import { formatAgentTuning, getAgentDisplayName, roleDisplayName } from '@/shared/utils';
import type { CredentialProfile, TaskHistoryMessage, TaskRoleTemplate, TaskView } from '@/shared/types';

/** One '@role' target resolved from a task's roles and work items, used to badge a mention. */
type MentionTarget = {
  label: string;
  animalId?: string | null;
  role?: TaskRoleTemplate;
  agent: ReturnType<typeof agentKindFor>;
  workItemId: string | null;
};

type DelegationItem = {
  roleName: string;
  target?: MentionTarget;
  duty: string;
}

type DelegationPlan = {
  intro: string;
  items: DelegationItem[];
  outro: string;
}

function parseDelegationPlan(content: string, targets: Map<string, MentionTarget>): DelegationPlan | null {
  if (!content || !content.includes('@')) return null;

  const blockRegex = /(?:^|\n+)\s*[-*•]?\s*@([^\s:：\n]+)(?:\s*(?:负责|职责|工作|任务))?\s*[:：\n]\s*([\s\S]*?)(?=(?:\n+\s*[-*•]?\s*@[^\s:：\n]+(?:\s*(?:负责|职责|工作|任务))?\s*[:：\n])|$)/g;

  const matches = [...content.matchAll(blockRegex)];
  if (matches.length < 2) return null;

  const firstIndex = matches[0].index ?? 0;
  const intro = content.slice(0, firstIndex).trim();

  const items: DelegationItem[] = [];
  let lastIndex = firstIndex;

  for (const m of matches) {
    const roleName = m[1];
    let duty = m[2].trim();
    duty = duty.replace(/^(?:负责[：:]|职责[：:]|工作[：:]|任务[：:])\s*/, '');
    items.push({
      roleName,
      target: targets.get(roleName),
      duty,
    });
    lastIndex = (m.index ?? 0) + m[0].length;
  }

  const outro = content.slice(lastIndex).trim();
  return { intro, items, outro };
}

/**
 * Splits message text into plain and '@role' segments. Longer labels match first
 * so a nickname never shields a longer name.
 */
function splitMentionSegments(text: string, targets: Map<string, MentionTarget>): Array<{ type: 'text' | 'mention'; value: string; target?: MentionTarget }> {
  const labels = [...targets.keys()].filter(Boolean).sort((left, right) => right.length - left.length);
  if (!labels.length || !text.includes('@')) return [{ type: 'text', value: text }];
  const pattern = new RegExp(`@(${labels.map((label) => label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})`, 'g');
  const segments: Array<{ type: 'text' | 'mention'; value: string; target?: MentionTarget }> = [];
  let last = 0;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(text))) {
    if (match.index > last) segments.push({ type: 'text', value: text.slice(last, match.index) });
    segments.push({ type: 'mention', value: `@${match[1]}`, target: targets.get(match[1]) });
    last = match.index + match[0].length;
  }
  if (last < text.length) segments.push({ type: 'text', value: text.slice(last) });
  return segments.length ? segments : [{ type: 'text', value: text }];
}

/** Used by the office chat for original-author branding, user bubbles, attachments, work records and the queued-message guidance/release actions. */
export function OfficeChatMessage({ entry, task, credentials, fallbackName, onSelect, onReply, activity = [], deliveryStatus, queued = false, queueNotice, onSteer, onRelease, liveActivity, isExecuting = false, liveProgress }: { entry: TaskHistoryMessage; task: TaskView; credentials: CredentialProfile[]; fallbackName: string; onSelect: (id: string) => void; onReply?: (entry: TaskHistoryMessage) => void; activity?: TaskHistoryMessage[]; deliveryStatus?: 'sending' | 'sent' | 'failed'; queued?: boolean; queueNotice?: string; onSteer?: () => void; onRelease?: () => void; liveActivity?: ReactNode; isExecuting?: boolean; liveProgress?: { status: string; onStop: () => void } }) {
  // A press stays pending only while the pointer is still; scrolling must never choose a reply.
  const press = useRef<{ timer: ReturnType<typeof setTimeout> | null; x: number; y: number; triggered: boolean }>({ timer: null, x: 0, y: 0, triggered: false });
  const cancelPress = () => { if (press.current.timer) clearTimeout(press.current.timer); press.current.timer = null; };
  useEffect(() => {
    const cancel = () => { if (press.current.timer) clearTimeout(press.current.timer); press.current.timer = null; };
    document.addEventListener('scroll', cancel, true);
    return () => { cancel(); document.removeEventListener('scroll', cancel, true); };
  }, []);
  const author = task.selectedRoles?.find((role) => role.roleId === entry.authorRoleId) ?? (entry.authorRoleId ? undefined : task.selectedRoles?.find((role) => role.name === entry.authorName));
  const worker = task.workItems.find((item) => item.workItemId === entry.workItemId || item.assigneeSessionId === entry.executionId || Boolean(entry.authorRoleId && item.roleId === entry.authorRoleId));
  const execution = task.executions.find((candidate) => candidate.sessionId === entry.executionId);
  const isUser = entry.role === 'user';
  const note = entry.authorNote ?? author?.note;
  const brand = agentKindFor({ provider: entry.provider, credentialKind: entry.credentialKind, credentialId: execution?.credentialId, credentials });
  const content = entry.content ?? entry.text ?? '';
  // Every role a message can name with '@', keyed by the label the composer inserts.
  const mentionTargets = useMemo(() => {
    const targets = new Map<string, MentionTarget>();
    for (const role of task.selectedRoles ?? []) {
      const label = roleDisplayName(role, role.name);
      if (label) targets.set(label, { label, animalId: role.animalId, role, agent: agentKindFor({ provider: role.provider, credentialId: role.credentialId, credentials }), workItemId: null });
    }
    for (const item of task.workItems) {
      const owner = task.selectedRoles?.find((role) => item.roleId ? role.roleId === item.roleId : role.kind === 'worker' && role.name === item.title);
      const label = roleDisplayName(owner, item.title);
      if (label && !targets.has(label)) targets.set(label, { label, animalId: owner?.animalId ?? 'cat', role: owner, agent: agentKindFor({ provider: item.provider ?? task.provider, credentialId: item.credentialId, credentials }), workItemId: item.workItemId });
    }
    return targets;
  }, [task, credentials]);
  const contentSegments = useMemo(() => splitMentionSegments(content, mentionTargets), [content, mentionTargets]);
  // Only the original execution can fill missing legacy metadata; role defaults may have changed since this reply.
  const model = entry.model !== undefined ? entry.model : execution?.model;
  const effort = entry.effort !== undefined ? entry.effort : execution?.effort;
  const fastMode = entry.fastMode !== undefined ? entry.fastMode : execution?.fastMode;

  const isBoss = !isUser && (author?.kind === 'boss' || entry.authorRoleId === 'role-boss' || entry.authorName === 'Boss' || worker?.roleId === 'role-boss' || entry.roleInTask === 'main');
  const animal = entry.authorAnimalId ?? author?.animalId ?? (isBoss ? 'lion' : 'cat');

  const roleKind = isUser ? 'user' : isBoss ? 'boss' : 'worker';
  const roleKindLabel = isBoss ? '统筹' : '协作成员';

  const delegationPlan = useMemo(() => isBoss ? parseDelegationPlan(content, mentionTargets) : null, [content, mentionTargets, isBoss]);

  const isActuallyExecuting = !isUser && Boolean(isExecuting);

  return <><article className={`office-chat-row ${isUser ? 'user' : ''}${isActuallyExecuting ? ' is-executing' : ''}`} data-message-id={entry.id} data-role-kind={roleKind} data-is-executing={isActuallyExecuting ? 'true' : undefined}>
    {isUser && <span className="office-human-avatar" aria-hidden="true">你</span>}
    {!isUser && (
      <button
        type="button"
        className="office-chat-avatar"
        aria-label={`查看员工：${roleDisplayName({ name: entry.authorName, note }, fallbackName)}`}
        onClick={() => onSelect(worker?.workItemId ?? 'boss')}
      >
        <AnimalAvatar role={author} animalId={entry.authorAnimalId ?? author?.animalId ?? animal} size={24} agent={brand} />
      </button>
    )}
    <div className="office-chat-body">
      <header className="office-chat-author">
        <strong>{isUser ? '我' : roleDisplayName({ name: entry.authorName, note }, fallbackName)}</strong>
        {!isUser && <span className={`office-role-kind-pill ${roleKind}`} title={roleKindLabel}>{roleKindLabel}</span>}
        {!isUser && <><span>{getAgentDisplayName(brand)}</span><span className="office-chat-config" title="执行时配置">{formatAgentTuning(model, effort, fastMode)}</span></>}
        <time dateTime={String(entry.timestamp)}>{formatEventTime(entry.timestamp)}</time>
      </header>
      <div className={`office-message office-chat-bubble ${isActuallyExecuting ? 'is-executing' : ''}`} tabIndex={onReply ? 0 : undefined} title={onReply ? '长按回复' : undefined} onKeyDown={(event) => { if (onReply && event.target === event.currentTarget && (event.key === 'ContextMenu' || event.key === 'F10' && event.shiftKey)) { event.preventDefault(); onReply(entry); } }} onPointerDown={(event) => {
        cancelPress(); press.current.triggered = false;
        if (!onReply || event.button > 0 || (event.target as Element).closest('a, button, input, textarea, select, summary')) return;
        press.current.x = event.clientX; press.current.y = event.clientY;
        press.current.timer = setTimeout(() => { press.current.timer = null; press.current.triggered = true; onReply(entry); }, 500);
      }} onPointerMove={(event) => { if (Math.hypot(event.clientX - press.current.x, event.clientY - press.current.y) > 10) cancelPress(); }} onPointerUp={cancelPress} onPointerCancel={cancelPress} onPointerLeave={cancelPress} onContextMenu={(event) => { if (onReply && !(event.target as Element).closest('a, button, input, textarea, select, summary')) { event.preventDefault(); cancelPress(); if (!press.current.triggered) onReply(entry); } }} onClickCapture={(event) => { if (press.current.triggered) { event.preventDefault(); event.stopPropagation(); } }}>
        {/* Final integration reports become a result card; other messages keep their natural markdown or delegation layout. */}
        {entry.deliverySummary ? (
          <OfficeDeliverySummaryCard summary={entry.deliverySummary} roles={task.selectedRoles} credentials={credentials} />
        ) : delegationPlan ? (
          <div className="office-delegation-content">
            {delegationPlan.intro && <Markdown className="prose prose-sm max-w-none">{delegationPlan.intro}</Markdown>}
            <div className="office-delegation-board" aria-label="团队分工安排">
              <div className="office-delegation-header">
                <span className="office-delegation-icon">👥</span>
                <strong>团队分工安排</strong>
                <span className="office-delegation-count">共 {delegationPlan.items.length} 位员工</span>
              </div>
              <div className="office-delegation-grid">
                {delegationPlan.items.map((item, idx) => (
                  <div className="office-delegation-item" key={idx}>
                    <span className="office-mention" data-work-item={item.target?.workItemId ?? undefined}>
                      <span className="office-mention-at">@</span>
                      <AnimalAvatar role={item.target?.role} animalId={item.target?.animalId ?? (item.roleName.includes('架构') ? 'owl' : item.roleName.includes('前') ? 'fox' : item.roleName.includes('后') ? 'bear' : item.roleName.includes('测') ? 'dog' : item.roleName.includes('设') ? 'rabbit' : 'cat')} size={16} agent={item.target?.agent} />
                      <strong>{item.roleName}</strong>
                    </span>
                    <span className="office-delegation-duty-text">{item.duty.startsWith('：') || item.duty.startsWith(':') ? item.duty : `：${item.duty}`}</span>
                  </div>
                ))}
              </div>
            </div>
            {delegationPlan.outro && <Markdown className="prose prose-sm max-w-none">{delegationPlan.outro}</Markdown>}
          </div>
        ) : content ? (
          <div className={`office-message-content${contentSegments.some((segment) => segment.type === 'mention') ? ' office-mention-content' : ''}`}>{contentSegments.map((segment, index) => segment.type === 'mention' && segment.target
            ? <span className="office-mention" key={index} data-work-item={segment.target.workItemId ?? undefined}><AnimalAvatar role={segment.target.role} animalId={segment.target.animalId} size={20} agent={segment.target.agent} /><strong>{segment.value}</strong></span>
            : <Markdown key={index} className="prose prose-sm max-w-none">{segment.value}</Markdown>)}</div>
        ) : null}
        <OfficeMessageAttachments images={entry.images} files={entry.files} projectId={task.projectId ?? undefined} />
        {isActuallyExecuting && (
          <div className="office-message-executing-indicator" aria-label="正在生成" role="status">
            <span className="office-executing-dot" />
            <span className="office-executing-dot" />
            <span className="office-executing-dot" />
            <span className="office-executing-label">正在处理…</span>
          </div>
        )}
      </div>
      {!isUser && liveProgress && (
        <div className="office-inline-progress-strip" aria-label="执行中的 Agent" role="status">
          <div className="office-inline-progress-left">
            <LoaderCircle size={14} className="office-composer-spin" />
            <span className="office-inline-progress-status">{roleDisplayName({ name: entry.authorName, note }, fallbackName)} · {liveProgress.status}</span>
          </div>
          <div className="office-inline-progress-right">
            <button
              type="button"
              className="office-inline-stop-btn"
              onClick={liveProgress.onStop}
              title="停止当前角色工作"
            >
              <Square size={12} aria-hidden />
              <span>停止</span>
            </button>
          </div>
        </div>
      )}
      {queued && <div className="office-message-delivery" data-state="queued"><span role="status">{queueNotice ?? '已排队，等待当前工作结束'}</span>{onRelease && <button type="button" className="office-message-steer" onClick={onRelease} title="跳过项目内的其他会话，立即执行这条指令">立即执行</button>}{onSteer && <button type="button" className="office-message-steer" onClick={onSteer}>引导</button>}</div>}
      {!queued && deliveryStatus && <span className="office-message-delivery" data-state={deliveryStatus} role="status">{deliveryStatus === 'sending' ? <LoaderCircle size={12} className="office-composer-spin" /> : deliveryStatus === 'failed' ? <TriangleAlert size={12} /> : <Check size={12} />}{deliveryStatus === 'sending' ? '发送中…' : deliveryStatus === 'failed' ? '发送失败，草稿已保留' : '已发送'}</span>}
      {!isUser && <OfficeExecutionActivity messages={activity} />}
    </div>
  </article>{liveActivity}</>;
}
