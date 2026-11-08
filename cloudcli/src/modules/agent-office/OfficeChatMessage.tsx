import type { ReactNode } from 'react';
import { Check, LoaderCircle, Square, TriangleAlert } from 'lucide-react';

import { Markdown } from '@/modules/chat';
import { formatEventTime } from '@/modules/agent-office/OfficeEventCard';
import { OfficeDeliverySummaryCard } from '@/modules/agent-office/OfficeDeliverySummaryCard';
import { OfficeExecutionActivity } from '@/modules/agent-office/OfficeExecutionActivity';
import { OfficeMessageAttachments } from '@/modules/agent-office/OfficeMessageAttachments';
import { useOfficeMessageDetails, useOfficeMessageReply } from '@/modules/agent-office/hooks/useOfficeMessageDetails';
import { AnimalAvatar } from '@/modules/agent-office/modals/AnimalAvatar';
import { formatAgentTuning, getAgentDisplayName, roleDisplayName } from '@/shared/utils';
import type { CredentialProfile, TaskHistoryMessage, TaskView } from '@/shared/types';

/** Used by the office chat for original-author branding, user bubbles, attachments, work records and the queued-message guidance/release actions. */
export function OfficeChatMessage({ entry, task, credentials, fallbackName, onSelect, onReply, activity = [], deliveryStatus, queued = false, queueNotice, onSteer, onRelease, liveActivity, isExecuting = false, liveProgress }: { entry: TaskHistoryMessage; task: TaskView; credentials: CredentialProfile[]; fallbackName: string; onSelect: (id: string) => void; onReply?: (entry: TaskHistoryMessage) => void; activity?: TaskHistoryMessage[]; deliveryStatus?: 'sending' | 'sent' | 'failed'; queued?: boolean; queueNotice?: string; onSteer?: () => void; onRelease?: () => void; liveActivity?: ReactNode; isExecuting?: boolean; liveProgress?: { status: string; onStop: () => void } }) {
  const { author, worker, isUser, note, brand, content, splitText, model, effort, fastMode, animal, roleKind, roleKindLabel, delegationPlan } = useOfficeMessageDetails(entry, task, credentials);
  const replyInteraction = useOfficeMessageReply(entry, onReply);
  const renderText = (text: string) => splitText(text).map((segment, index) => segment.type === 'mention' && segment.target
    ? <span className="office-mention" key={index} data-work-item={segment.target.workItemId ?? undefined}><AnimalAvatar role={segment.target.role} animalId={segment.target.animalId} size={20} agent={segment.target.agent} /><strong>{segment.value}</strong></span>
    : <Markdown key={index} className="prose prose-sm max-w-none">{segment.value}</Markdown>);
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
      <div className={`office-message office-chat-bubble ${isActuallyExecuting ? 'is-executing' : ''}`} {...replyInteraction}>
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
          <div className={`office-message-content${splitText(content).some(segment => segment.type === 'mention') ? ' office-mention-content' : ''}`}>{renderText(content)}</div>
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
