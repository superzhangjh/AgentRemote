import { useEffect, useState } from 'react';

import { api, readApiJson } from '@/shared/api';
import { requestNativeDownload } from '@/shared/utils';
import type { TaskSkillView, TaskView } from '@/shared/types';
import { Dialog, DialogContent, DialogTitle } from '@/shared/ui';

/** Used by the task toolbar to review, download, save and reuse a task's generated skill. */
export function TaskSkillDialog({ task, onClose, onReuse }: { task: TaskView; onClose: () => void; onReuse: (goal: string) => void }) {
  // The preview is generated from real task nodes, acceptance and delivery records.
  const [skill, setSkill] = useState<TaskSkillView | null>(null);
  // Optional name lets the user avoid overwriting an existing project skill.
  const [name, setName] = useState('');
  // One request at a time keeps download and save feedback unambiguous.
  const [busy, setBusy] = useState(false);
  // Server errors preserve the preview and name for a safe retry.
  const [error, setError] = useState<string | null>(null);
  // Saved path is shown only after the server confirms the file exists.
  const [savedPath, setSavedPath] = useState<string | null>(null);
  // Preview failures have an explicit retry action.
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let cancelled = false;
    setError(null);
    void api.tasks.skill(task.taskId).then(readApiJson<{ data: TaskSkillView }>).then((result) => { if (!cancelled) { setSkill(result.data); setName(result.data.name); } }).catch((caught: unknown) => { if (!cancelled) setError(caught instanceof Error ? caught.message : String(caught)); });
    return () => { cancelled = true; };
  }, [task.taskId, attempt]);
  const perform = async (download: boolean, reuse = false) => {
    if (busy || !skill) return;
    setBusy(true); setError(null);
    try {
      if (download) {
        const fileName = `${skill.name}-SKILL.md`;
        if (requestNativeDownload(api.tasks.skillDownloadUrl(task.taskId), fileName, 'text/markdown')) return;
        const response = await api.tasks.downloadSkill(task.taskId);
        if (!response.ok) { await readApiJson(response); return; }
        const url = URL.createObjectURL(await response.blob());
        const link = document.createElement('a'); link.href = url; link.download = `${skill.name}-SKILL.md`; link.click();
        window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      } else {
        const result = await readApiJson<{ data: TaskSkillView }>(await api.tasks.saveSkill(task.taskId, { name: name.trim() }));
        const path = result.data.path ?? result.data.relativePath;
        setSkill(result.data);
        setSavedPath(path);
        if (reuse) onReuse(`读取并沿用项目 Skill：${path}。按照其中的流程执行后续任务。\n\n本次新增要求：`);
      }
    } catch (caught) { setError(caught instanceof Error ? caught.message : String(caught)); }
    finally { setBusy(false); }
  };
  return <Dialog open onOpenChange={(open) => { if (!open && !busy) onClose(); }}><DialogContent className="office-form-dialog office-root" aria-labelledby="office-task-skill-title"><div className="office-role-layout">
    <header><DialogTitle id="office-task-skill-title" className="not-sr-only">任务转为 Skill</DialogTitle><button aria-label="关闭 Skill 预览" onClick={onClose} disabled={busy}>×</button></header>
    <div className="office-form-body"><p className="office-muted">把目标、分工、验收条件和交付沉淀为可重复执行的 SKILL.md。</p>{!skill && !error && <p role="status">正在生成预览…</p>}{skill && <><label>Skill 名称<input value={name} maxLength={80} onChange={(event) => { setName(event.target.value); setSavedPath(null); }} disabled={busy} /></label><small>{skill.relativePath}</small><pre className="office-skill-preview">{skill.content}</pre></>}{savedPath && <p className="office-notice" role="status">已保存：{savedPath}</p>}{error && <div className="office-error" role="alert">{error}{!skill && <button onClick={() => setAttempt((value) => value + 1)}>重试预览</button>}</div>}</div>
    <footer><button disabled={busy || !skill} onClick={() => { void perform(true); }}>下载</button><button className="primary" disabled={busy || !skill || !name.trim()} onClick={() => { void perform(false); }}>保存到项目</button><button disabled={busy || !skill || !name.trim()} onClick={() => { if (savedPath) onReuse(`读取并沿用项目 Skill：${savedPath}。按照其中的流程执行后续任务。\n\n本次新增要求：`); else void perform(false, true); }}>{savedPath ? '新建后续任务' : '保存并新建后续任务'}</button></footer>
  </div></DialogContent></Dialog>;
}
