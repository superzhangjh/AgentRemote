import type { ComponentProps } from 'react';
import { ActionBarPrimitive, MessagePrimitive } from '@assistant-ui/react';
import { Check, Copy, CornerUpLeft, LoaderCircle, Square, TriangleAlert, UsersRound } from 'lucide-react';

import { Markdown } from '@/modules/chat';
import { useOfficeMessageDetails, useOfficeMessageReply } from '@/modules/agent-office/hooks/useOfficeMessageDetails';
import type { OfficeChatMessage } from '@/modules/agent-office/OfficeChatMessage';
import { OfficeDeliverySummaryCard } from '@/modules/agent-office/OfficeDeliverySummaryCard';
import { formatEventTime } from '@/modules/agent-office/OfficeEventCard';
import { OfficeExecutionActivity } from '@/modules/agent-office/OfficeExecutionActivity';
import { OfficeMessageAttachments } from '@/modules/agent-office/OfficeMessageAttachments';
import { AnimalAvatar } from '@/modules/agent-office/modals/AnimalAvatar';
import { formatAgentTuning, getAgentDisplayName, roleDisplayName } from '@/shared/utils';

type OfficeAssistantMessageProps = ComponentProps<typeof OfficeChatMessage>;

/** Used by the office assistant-ui thread to present real employee messages, task actions and delivery cards. */
export function OfficeAssistantMessage({ entry, task, credentials, fallbackName, onSelect, onReply, activity = [], deliveryStatus, queued = false, queueNotice, onSteer, onRelease, liveActivity, isExecuting = false, liveProgress }: OfficeAssistantMessageProps) {
  const { author, worker, isUser, note, brand, content, model, effort, fastMode, animal, roleKind, roleKindLabel, delegationPlan, splitText } = useOfficeMessageDetails(entry, task, credentials);
  const replyInteraction = useOfficeMessageReply(entry, onReply);
  const displayName = isUser ? '我' : roleDisplayName({ name: entry.authorName, note }, fallbackName);
  const running = !isUser && isExecuting;
  const renderText = (text: string) => splitText(text).map((segment, index) => segment.type === 'mention' && segment.target
    ? <span className="aui-office-mention" key={index} data-work-item={segment.target.workItemId ?? undefined}><AnimalAvatar role={segment.target.role} animalId={segment.target.animalId} size={18} agent={segment.target.agent} /><strong>{segment.value}</strong></span>
    : <Markdown key={index} className="prose prose-sm max-w-none">{segment.value}</Markdown>);

  return <>
    <MessagePrimitive.Root className="aui-office-message" data-role={isUser ? 'user' : 'assistant'} data-message-id={entry.id} data-role-kind={roleKind} data-is-executing={running ? 'true' : undefined}>
      {isUser ? <span className="aui-office-message-avatar" aria-hidden>你</span> : <button type="button" className="aui-office-message-avatar" aria-label={`查看员工：${displayName}`} onClick={() => onSelect(worker?.workItemId ?? 'boss')}>
        <AnimalAvatar role={author} animalId={animal} size={28} agent={brand} />
      </button>}
      <div className="aui-office-message-main">
        <header className="aui-office-message-header">
          <strong className="aui-office-message-name">{displayName}</strong>
          {!isUser && <><span className="aui-office-message-role">{roleKindLabel}</span><span className="aui-office-message-provider">{getAgentDisplayName(brand)}</span><span className="aui-office-message-config" title="执行时配置">{formatAgentTuning(model, effort, fastMode)}</span></>}
          <time dateTime={String(entry.timestamp)}>{formatEventTime(entry.timestamp)}</time>
        </header>
        <div className="aui-office-message-body" {...replyInteraction}>
          {entry.deliverySummary ? <OfficeDeliverySummaryCard summary={entry.deliverySummary} roles={task.selectedRoles} credentials={credentials} /> : delegationPlan ? <div className="aui-office-message-content">
            {delegationPlan.intro && <Markdown className="prose prose-sm max-w-none">{delegationPlan.intro}</Markdown>}
            <section className="aui-office-delegation" aria-label="团队分工安排">
              <header className="aui-office-delegation-header"><UsersRound size={16} aria-hidden /><strong>团队分工安排</strong><span>{delegationPlan.items.length} 位员工</span></header>
              <ol className="aui-office-delegation-members">
                {delegationPlan.items.map((item, index) => <li className="aui-office-delegation-member" key={index}>
                  <span className="aui-office-mention" data-work-item={item.target?.workItemId ?? undefined}><AnimalAvatar role={item.target?.role} animalId={item.target?.animalId ?? (item.roleName.includes('架构') ? 'owl' : item.roleName.includes('前') ? 'fox' : item.roleName.includes('后') ? 'bear' : item.roleName.includes('测') ? 'dog' : item.roleName.includes('设') ? 'rabbit' : 'cat')} size={22} agent={item.target?.agent} /><strong>@{item.roleName}</strong></span>
                  <div className="aui-office-delegation-duty">{renderText(item.duty)}</div>
                </li>)}
              </ol>
            </section>
            {delegationPlan.outro && <Markdown className="prose prose-sm max-w-none">{delegationPlan.outro}</Markdown>}
          </div> : <div className="aui-office-message-content"><MessagePrimitive.Parts>{({ part }) => part.type === 'text' ? renderText(part.text) : null}</MessagePrimitive.Parts></div>}
          <OfficeMessageAttachments images={entry.images} files={entry.files} projectId={task.projectId ?? undefined} />
          {running && <div className="aui-office-message-generating" aria-label="正在生成" role="status"><span /><span /><span /><small>正在处理…</small></div>}
        </div>
        {!isUser && liveProgress && <div className="aui-office-message-progress" aria-label="执行中的 Agent" role="status">
          <LoaderCircle size={14} className="aui-office-spin" aria-hidden /><span>{displayName} · {liveProgress.status}</span>
          <button type="button" onClick={liveProgress.onStop} title="停止当前角色工作"><Square size={12} aria-hidden /><span>停止</span></button>
        </div>}
        {queued && <div className="aui-office-message-delivery" data-state="queued"><span role="status">{queueNotice ?? '已排队，等待当前工作结束'}</span><div>{onRelease && <button type="button" onClick={onRelease} title="跳过项目内的其他会话，立即执行这条指令">立即执行</button>}{onSteer && <button type="button" onClick={onSteer}>引导</button>}</div></div>}
        {!queued && deliveryStatus && <span className="aui-office-message-delivery" data-state={deliveryStatus} role="status">{deliveryStatus === 'sending' ? <LoaderCircle size={12} className="aui-office-spin" /> : deliveryStatus === 'failed' ? <TriangleAlert size={12} /> : <Check size={12} />}{deliveryStatus === 'sending' ? '发送中…' : deliveryStatus === 'failed' ? '发送失败，草稿已保留' : '已发送'}</span>}
        <ActionBarPrimitive.Root className="aui-office-message-actions">
          {content && <ActionBarPrimitive.Copy aria-label="复制消息" title="复制消息"><Copy size={14} aria-hidden /><span>复制</span></ActionBarPrimitive.Copy>}
          {onReply && <button type="button" aria-label="回复这条消息" title="回复这条消息" onClick={() => onReply(entry)}><CornerUpLeft size={14} aria-hidden /><span>回复</span></button>}
        </ActionBarPrimitive.Root>
        {!isUser && <div className="aui-office-message-activity"><OfficeExecutionActivity messages={activity} /></div>}
      </div>
    </MessagePrimitive.Root>
    {liveActivity}
  </>;
}
