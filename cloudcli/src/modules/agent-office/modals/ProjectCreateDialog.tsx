import { useEffect, useState } from 'react';
import { FolderOpen } from 'lucide-react';

import { api, readApiJson } from '@/shared/api';
import type { FolderSuggestion, LLMProvider } from '@/shared/types';
import { Dialog, DialogContent, DialogTitle } from '@/shared/ui';
import { AgentIcon, type AgentKind } from '@/modules/agent-office/modals/AgentIcon';

const PROJECT_COMPATIBILITY_PROVIDERS: Array<{ provider: AgentKind; label: string }> = [
  { provider: 'codex', label: 'Codex' },
  { provider: 'opencode', label: 'OpenCode' },
  { provider: 'claude', label: 'Claude' },
  { provider: 'cursor', label: 'Cursor' },
  { provider: 'gemini', label: 'Gemini' },
  { provider: 'antigravity', label: 'Antigravity' },
];

/** Used by AgentOfficeRoute to create a project and enter its conversation room. */
export function ProjectCreateDialog({ onClose, onCreated }: { onClose: () => void; onCreated: (projectId: string) => void }) {
  // Draft fields stay in the web dialog while a mobile keyboard is open.
  const [path, setPath] = useState('');
  const [name, setName] = useState('');
  const [provider, setProvider] = useState<AgentKind>('codex');
  // The host-side directory picker avoids asking phone users to type absolute paths.
  const [folderBrowserOpen, setFolderBrowserOpen] = useState(false);
  // The current host folder is the browsing location until the user selects it.
  const [browsePath, setBrowsePath] = useState('~');
  // Only directories returned by the host browse endpoint can be opened here.
  const [folders, setFolders] = useState<FolderSuggestion[]>([]);
  // Browse errors stay in the picker so the path draft remains available.
  const [browseError, setBrowseError] = useState<string | null>(null);
  // Prevent stale directory responses from replacing a newer location.
  const [browsing, setBrowsing] = useState(false);
  // Allows retrying the current folder without changing its path.
  const [browseAttempt, setBrowseAttempt] = useState(0);
  // Submission state prevents duplicate project creation.
  const [busy, setBusy] = useState(false);
  // API errors are shown beside the fields so the user can correct them.
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!folderBrowserOpen) return;
    let cancelled = false;
    setBrowsing(true);
    setBrowseError(null);
    void api.browseFilesystem(browsePath).then((response) => readApiJson<{ path: string; suggestions: FolderSuggestion[] }>(response)).then((result) => {
      if (cancelled) return;
      setBrowsePath(result.path);
      setFolders(result.suggestions ?? []);
    }).catch((caught: unknown) => {
      if (!cancelled) setBrowseError(caught instanceof Error ? caught.message : String(caught));
    }).finally(() => {
      if (!cancelled) setBrowsing(false);
    });
    return () => { cancelled = true; };
  }, [browseAttempt, browsePath, folderBrowserOpen]);

  const parentPath = browsePath.replace(/\/+$/, '').replace(/\/[^/]*$/, '') || (browsePath.startsWith('/') ? '/' : null);
  const canBrowseParent = browsePath !== '~' && browsePath !== '/' && Boolean(parentPath);

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const response = await api.createProject({ path: path.trim(), customName: name.trim(), provider });
      const result = await response.json() as { success?: boolean; project?: { projectId?: string; project_id?: string }; error?: string | { message?: string } };
      if (!response.ok || !result.success) throw new Error(typeof result.error === 'string' ? result.error : result.error?.message ?? '创建项目失败');
      const projectId = result.project?.projectId ?? result.project?.project_id;
      if (!projectId) throw new Error('项目已创建，请刷新办公室列表。');
      onCreated(projectId);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
      setBusy(false);
    }
  };
  return <Dialog open onOpenChange={(open) => { if (!open && !busy) onClose(); }}>
    <DialogContent className="office-root office-form-dialog" aria-labelledby="office-project-create-title">
      <form onSubmit={(event) => { void submit(event); }}>
        <header><DialogTitle id="office-project-create-title" className="not-sr-only">新建项目</DialogTitle><button type="button" onClick={onClose} disabled={busy} aria-label="关闭新建项目">×</button></header>
        <div className="office-form-body">
          <section className="office-modal-intro" aria-label="新建项目说明"><strong>连接一个项目文件夹</strong><p>目录需要位于运行 AgentRemote 的 Mac 上。创建后会进入项目空间，再从任务页发起协作。</p></section>
          <div className="office-project-path-field"><label htmlFor="office-project-path">Mac 上的项目目录</label><span className="office-project-path-control"><input id="office-project-path" required value={path} disabled={busy} inputMode="url" autoCapitalize="none" autoCorrect="off" spellCheck={false} onChange={(event) => setPath(event.target.value)} placeholder="/Users/你的用户名/project/my-app" /><button type="button" disabled={busy} onClick={() => { setBrowsePath(path.trim() || '~'); setFolderBrowserOpen(true); }}><FolderOpen size={15} aria-hidden />浏览</button></span></div>
          {folderBrowserOpen && <section className="office-folder-picker" aria-label="浏览 Mac 上的项目目录" aria-busy={browsing}>
            <div className="office-folder-picker-heading"><strong>选择运行 AgentRemote 的 Mac 文件夹</strong><button type="button" disabled={busy} onClick={() => setFolderBrowserOpen(false)}>收起</button></div>
            <p className="office-folder-picker-path" title={browsePath}>当前目录：<code>{browsePath}</code></p>
            {browseError ? <div className="office-error" role="alert">{browseError}<button type="button" disabled={busy} onClick={() => setBrowseAttempt((value) => value + 1)}>重试</button><button type="button" disabled={busy} onClick={() => { setBrowsePath('~'); setBrowseAttempt((value) => value + 1); }}>回到起点</button></div> : <div className="office-folder-picker-list">
              {canBrowseParent && <button type="button" disabled={browsing || busy} onClick={() => setBrowsePath(parentPath!)}>↑ 上一级</button>}
              {browsing ? <p role="status">正在读取文件夹…</p> : folders.length ? folders.map((folder) => <button type="button" key={folder.path} disabled={busy} onClick={() => setBrowsePath(folder.path)}><FolderOpen size={15} aria-hidden /><span><strong>{folder.name}</strong><small>{folder.path}</small></span>›</button>) : <p>此目录下没有可浏览的子文件夹。</p>}
            </div>}
            {!browseError && <div className="office-folder-picker-actions"><button type="button" disabled={busy || browsing} onClick={() => { setPath(browsePath); setFolderBrowserOpen(false); }}>使用此文件夹</button></div>}
          </section>}
          <label>项目名称<input required value={name} disabled={busy} onChange={(event) => setName(event.target.value)} placeholder="例如：我的应用" /></label>
          <details className="office-project-advanced"><summary>项目兼容设置</summary><fieldset><legend>原远程会话默认 Agent</legend><div className="office-choice-grid">{PROJECT_COMPATIBILITY_PROVIDERS.map(({ provider: option, label }) => <button type="button" key={option} disabled={busy} aria-pressed={provider === option} onClick={() => setProvider(option)}><AgentIcon agent={option} size={16} /><span>{label}</span></button>)}</div></fieldset><p className="office-muted">协作任务使用通用角色配置；此选项用于原远程会话。</p></details>
          {error && <p role="alert" className="office-error">{error}</p>}
        </div>
        <footer><button type="button" disabled={busy} onClick={onClose}>取消</button><button className="primary" type="submit" disabled={busy || !path.trim() || !name.trim()}>{busy ? '创建中…' : '创建并进入对话'}</button></footer>
      </form>
    </DialogContent>
  </Dialog>;
}
