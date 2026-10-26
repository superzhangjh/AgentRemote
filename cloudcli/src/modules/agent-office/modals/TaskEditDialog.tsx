import { useState } from 'react';

import { api, readApiJson } from '@/shared/api';
import type { TaskView } from '@/shared/types';
import { Dialog, DialogContent, DialogTitle } from '@/shared/ui';

/** Used by office task cards and the fixed toolbar for task edits and web deletion confirmation. */
export function TaskEditDialog({ task, onClose, onSaved, onDeleted }: { task: TaskView; onClose: () => void; onSaved: () => void; onDeleted: () => void }) {
  // Metadata stays local until the server accepts the edit.
  const [title, setTitle] = useState(task.title);
  // Goal edits describe the ongoing task; they do not replay earlier completed nodes.
  const [goal, setGoal] = useState(task.goal ?? '');
  // Deletion is a second explicit web action after reviewing the task name.
  const [confirmDelete, setConfirmDelete] = useState(false);
  // In-flight requests prevent duplicate updates and accidental dismissal.
  const [busy, setBusy] = useState(false);
  // Errors keep the draft and confirmation available for recovery.
  const [error, setError] = useState<string | null>(null);
  const running = task.bossStatus === 'running' || task.bossStatus === 'waiting_approval' || task.workItems.some((item) => item.isRunning) || task.autoConfiguration?.status === 'planning';
  const mutate = async (remove: boolean) => {
    if (busy || (remove && running)) return;
    setBusy(true); setError(null);
    try {
      await readApiJson(await (remove ? api.tasks.delete(task.taskId) : api.tasks.update(task.taskId, { title: title.trim(), goal: goal.trim() })));
      if (remove) onDeleted(); else onSaved();
    } catch (caught) { setError(caught instanceof Error ? caught.message : String(caught)); setBusy(false); }
  };
  return <Dialog open onOpenChange={(open) => { if (!open && !busy) onClose(); }}><DialogContent className="office-form-dialog office-root" aria-labelledby="office-task-edit-title"><form onSubmit={(event) => { event.preventDefault(); void mutate(false); }}>
    <header><DialogTitle id="office-task-edit-title" className="not-sr-only">管理任务</DialogTitle><button type="button" aria-label="关闭任务编辑" onClick={onClose} disabled={busy}>×</button></header>
    <div className="office-form-body"><label>任务名称<input required maxLength={180} value={title} onChange={(event) => setTitle(event.target.value)} disabled={busy} /></label><label>任务目标<textarea required rows={5} value={goal} onChange={(event) => setGoal(event.target.value)} disabled={busy} /></label><p className="office-muted">修改目标会保留已有节点与对话；使用输入栏补充下一步指令。</p>
      <details className="office-task-delete"><summary>删除任务</summary><p>{running ? '任务仍在执行或规划，请先停止，再删除。' : '删除任务和公共对话记录。项目文件、原 Agent 对话保留。'}</p>{confirmDelete ? <><p>确认删除「{task.title}」？此操作无法恢复。</p><div className="office-actions"><button type="button" disabled={busy} onClick={() => setConfirmDelete(false)}>取消删除</button><button type="button" disabled={busy || running} onClick={() => { void mutate(true); }}>确认删除任务</button></div></> : <button type="button" disabled={busy || running} onClick={() => setConfirmDelete(true)}>删除任务</button>}</details>
      {error && <p className="office-error" role="alert">{error}</p>}
    </div><footer><button type="button" onClick={onClose} disabled={busy}>取消</button><button className="primary" type="submit" disabled={busy || !title.trim() || !goal.trim()}>{busy ? '处理中…' : '保存任务'}</button></footer>
  </form></DialogContent></Dialog>;
}
