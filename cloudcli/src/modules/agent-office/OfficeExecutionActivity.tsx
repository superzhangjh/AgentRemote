import { Activity, Brain, ChevronRight, Terminal } from 'lucide-react';

import { Markdown } from '@/modules/chat';
import type { TaskHistoryMessage } from '@/shared/types';
import '@/modules/agent-office/office-message-activity.css';

function eventTime(timestamp: string) {
  // SQLite datetime values are UTC, while native transcripts carry their own timezone.
  return Date.parse(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d+)?$/.test(timestamp) ? `${timestamp.replace(' ', 'T')}Z` : timestamp);
}

function printable(value: unknown) {
  return typeof value === 'string' ? value : JSON.stringify(value, null, 2);
}

function formatPathPreview(str: string): string {
  if (!str) return str;
  // Shorten long worktree or absolute paths for compact display
  const worktreeMatch = str.match(/(?:^|\s)(?:\/[^\s"']+\/(?:[^/\s"']+-worktrees\/[^/\s"']+\/|[^/\s"']+\/))([^\s"']+)/);
  if (worktreeMatch && worktreeMatch[1]) {
    const idx = str.indexOf(worktreeMatch[0].trim());
    const prefix = str.slice(0, idx).trim();
    return `${prefix ? `${prefix} ` : ''}.../${worktreeMatch[1]}`;
  }
  if (str.length > 60 && str.includes('/')) {
    const parts = str.split('/');
    if (parts.length > 3) {
      return `.../${parts.slice(-2).join('/')}`;
    }
  }
  return str;
}

function activityDuration(messages: TaskHistoryMessage[]): string | null {
  if (messages.length < 2) return null;
  const times = messages.map((m) => eventTime(m.timestamp)).filter((t) => !Number.isNaN(t)).sort((a, b) => a - b);
  if (times.length < 2) return null;
  const diffSec = (times[times.length - 1] - times[0]) / 1000;
  if (diffSec <= 0) return null;
  return `${Number(diffSec.toFixed(1))} 秒`;
}

/** Used by role messages and the activity panel to retain attributed tool and thinking records. */
export function OfficeExecutionActivity({ messages }: { messages: TaskHistoryMessage[] }) {
  if (!messages.length) return null;
  const duration = activityDuration(messages);
  return <details className="office-message-activity">
    <summary aria-label="展开工作记录">
      <ChevronRight size={13} className="office-activity-chevron" aria-hidden />
      <Terminal size={12} className="office-activity-icon" aria-hidden />
      <span>工作记录 · {messages.length} 条{duration ? ` · ${duration}` : ''}</span>
    </summary>
    <ol>{messages.map((entry) => {
      const tool = entry.kind === 'tool_use' || entry.kind === 'tool_result';
      const title = entry.kind === 'thinking'
        ? '思考'
        : tool
        ? `${entry.toolName ?? '工具'} · ${entry.toolResult ? (entry.toolResult.isError ? '失败' : '已返回') : entry.kind === 'tool_result' ? '已返回' : '调用'}`
        : '记录';
      const content = entry.content ?? entry.text;
      const input = entry.toolInput && typeof entry.toolInput === 'object' ? entry.toolInput as Record<string, unknown> : null;
      const rawPreview = input && [input.command, input.path, input.file_path, input.description].find((value) => typeof value === 'string');
      const preview = rawPreview ? formatPathPreview(rawPreview) : undefined;
      return <li key={`${entry.executionId}:${entry.id}`}>
        <details className="office-work-record" data-state={entry.toolResult?.isError ? 'failed' : 'normal'}>
          <summary>
            {entry.kind === 'thinking' ? <Brain size={12} aria-hidden /> : <Terminal size={12} aria-hidden />}
            <span className="office-work-record-title">
              <strong>{title}</strong>
              <small>{entry.authorName ?? (entry.roleInTask === 'main' ? '负责人' : '员工')}</small>
              {typeof preview === 'string' && <small title={rawPreview ?? undefined}>{preview}</small>}
            </span>
            <time dateTime={entry.timestamp}>{new Date(eventTime(entry.timestamp)).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</time>
          </summary>
          {entry.toolInput !== undefined && <pre>{printable(entry.toolInput)}</pre>}
          {content && (tool ? <pre>{content}</pre> : <Markdown>{content}</Markdown>)}
          {entry.toolResult && <pre>{printable(entry.toolResult.content)}</pre>}
        </details>
      </li>;
    })}</ol>
  </details>;
}
