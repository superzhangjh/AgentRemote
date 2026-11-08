import { useId, useState } from 'react';
import { Link } from 'react-router-dom';
import { Archive, ArchiveRestore, MoreHorizontal, Pencil } from 'lucide-react';

import type { TaskView } from '@/shared/types';
import { cleanCollabTitle, eventTime, taskListState } from '@/modules/agent-office/officeTaskHelpers';

type OfficeConversationRowProps = {
  task: TaskView;
  active?: boolean;
  projectLabel?: string;
  onEditTask?: (task: TaskView) => void;
  onArchiveTask?: (task: TaskView) => void;
  disabled?: boolean;
  onNavigate?: () => void;
};

/** Used by the office sidebar and home list to share compact navigation and task actions. */
export function OfficeConversationRow({
  task,
  active = false,
  projectLabel,
  onEditTask,
  onArchiveTask,
  disabled = false,
  onNavigate,
}: OfficeConversationRowProps) {
  // Keep actions beside their conversation without clipping a popover in the scrolling list.
  const [actionsOpen, setActionsOpen] = useState(false);
  const actionsId = useId();
  const statusId = useId();
  const title = cleanCollabTitle(task.title, task.goal ?? undefined);
  const state = taskListState(task);
  const timestamp = eventTime(task.updatedAt ?? task.createdAt);
  const date = Number.isFinite(timestamp) && timestamp > 0 ? new Date(timestamp) : null;
  const hasActions = Boolean(onEditTask || onArchiveTask);

  return (
    <div
      className={`office-conversation-row ${active ? 'is-selected' : ''} ${actionsOpen ? 'has-open-actions' : ''}`}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) setActionsOpen(false);
      }}
      onKeyDown={(event) => {
        if (event.key !== 'Escape' || !actionsOpen) return;
        event.preventDefault();
        event.stopPropagation();
        setActionsOpen(false);
        event.currentTarget.querySelector<HTMLButtonElement>('.office-conversation-options')?.focus();
      }}
    >
      <Link
        to={`/office/${encodeURIComponent(task.taskId)}`}
        className="office-conversation-link"
        aria-current={active ? 'page' : undefined}
        aria-label={`打开任务对话：${title}`}
        aria-describedby={statusId}
        title={`${title} · ${state.label}`}
        onClick={() => {
          setActionsOpen(false);
          onNavigate?.();
        }}
      >
        <span className={`office-sidebar-dot office-live-dot-${state.tone}`} aria-hidden />
        <span className="office-conversation-title-block">
          <strong className="office-conversation-title">{title}</strong>
          {projectLabel && <small className="office-conversation-project">{projectLabel}</small>}
        </span>
        <span id={statusId} className="sr-only">{state.label}</span>
        {date && <time className="office-conversation-time" dateTime={date.toISOString()}>{date.toLocaleDateString([], { month: 'numeric', day: 'numeric' })}</time>}
      </Link>
      {hasActions && (
        <button
          type="button"
          className="office-conversation-options"
          aria-label={`对话操作：${title}`}
          title={`对话操作：${title}`}
          aria-expanded={actionsOpen}
          aria-controls={actionsId}
          disabled={disabled}
          onClick={() => setActionsOpen((open) => !open)}
        >
          <MoreHorizontal size={16} aria-hidden />
        </button>
      )}
      {actionsOpen && (
        <div id={actionsId} className="office-conversation-actions" role="group" aria-label={`管理对话：${title}`}>
          {onEditTask && <button type="button" disabled={disabled} onClick={() => { setActionsOpen(false); onEditTask(task); }}><Pencil size={13} aria-hidden />编辑 / 重命名</button>}
          {onArchiveTask && <button type="button" disabled={disabled} onClick={() => { setActionsOpen(false); onArchiveTask(task); }}>{task.status === 'archived' ? <ArchiveRestore size={13} aria-hidden /> : <Archive size={13} aria-hidden />}{task.status === 'archived' ? '恢复对话' : '归档对话'}</button>}
        </div>
      )}
    </div>
  );
}
