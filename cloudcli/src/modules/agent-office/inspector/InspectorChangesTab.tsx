import { useEffect, useState } from 'react';
import { AlertCircle, Check, Copy, FileCode, FileDiff, LoaderCircle, RefreshCw } from 'lucide-react';

import { api, readApiJson } from '@/shared/api';
import type { TaskView, WorkItemChangesView } from '@/shared/types';

export type InspectorChangesTabProps = {
  task: TaskView;
  initialWorkItemId?: string | null;
};

export function InspectorChangesTab({ task, initialWorkItemId }: InspectorChangesTabProps) {
  const workItems = task.workItems ?? [];
  const [selectedWorkItemId, setSelectedWorkItemId] = useState<string | null>(() => {
    if (initialWorkItemId && workItems.some((w) => w.workItemId === initialWorkItemId)) {
      return initialWorkItemId;
    }
    const withChanges = workItems.find((w) => w.status === 'delivered' || w.status === 'accepted' || w.status === 'running');
    return withChanges?.workItemId ?? workItems[0]?.workItemId ?? null;
  });

  const [changes, setChanges] = useState<WorkItemChangesView | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (initialWorkItemId && workItems.some((w) => w.workItemId === initialWorkItemId)) {
      setSelectedWorkItemId(initialWorkItemId);
    }
  }, [initialWorkItemId, workItems]);

  const loadChanges = async (targetId: string | null) => {
    if (!targetId) {
      setChanges(null);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const res = await api.tasks.workItemChanges(targetId).then(readApiJson<{ data: WorkItemChangesView }>);
      setChanges(res.data);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setChanges(null);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadChanges(selectedWorkItemId);
  }, [selectedWorkItemId]);

  const selectedItem = workItems.find((w) => w.workItemId === selectedWorkItemId);

  const handleCopyDiff = () => {
    if (!changes?.diff) return;
    void navigator.clipboard.writeText(changes.diff).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    });
  };

  return (
    <div className="inspector-changes-tab" aria-label="代码与改动审查面板">
      {/* 工作单选择器 */}
      {workItems.length > 1 && (
        <div className="inspector-changes-selector">
          <label htmlFor="changes-workitem-select">
            <FileDiff size={14} />
            <span>工作单工作区:</span>
          </label>
          <select
            id="changes-workitem-select"
            value={selectedWorkItemId ?? ''}
            onChange={(e) => setSelectedWorkItemId(e.target.value || null)}
          >
            {workItems.map((item) => (
              <option key={item.workItemId} value={item.workItemId}>
                {item.title} ({item.status})
              </option>
            ))}
          </select>
          <button
            type="button"
            className="inspector-action-btn"
            title="刷新改动"
            onClick={() => void loadChanges(selectedWorkItemId)}
            disabled={loading}
          >
            <RefreshCw size={12} className={loading ? 'office-composer-spin' : ''} />
          </button>
        </div>
      )}

      {selectedItem?.worktreePath && (
        <div className="inspector-worktree-path">
          <small>Worktree 分支目录:</small>
          <code>{selectedItem.worktreePath}</code>
        </div>
      )}

      {loading && (
        <div className="inspector-loading-box">
          <LoaderCircle size={20} className="office-composer-spin" />
          <span>正在读取文件改动与 Git Diff...</span>
        </div>
      )}

      {error && (
        <div className="inspector-alert inspector-alert-error" role="alert">
          <AlertCircle size={15} />
          <span>读取改动失败: {error}</span>
          <button type="button" onClick={() => void loadChanges(selectedWorkItemId)}>
            重试
          </button>
        </div>
      )}

      {!loading && !error && (!changes || changes.files.length === 0) && (
        <div className="inspector-empty-card">
          <FileCode size={22} />
          <p>当前工作单暂无可检测的代码改动。</p>
          <small>当角色在独立 worktree 中修改代码后，此处将自动展示变更清单与 Diff。</small>
        </div>
      )}

      {!loading && !error && changes && changes.files.length > 0 && (
        <div className="inspector-changes-content">
          {/* 文件变更列表 */}
          <section className="inspector-changed-files-box">
            <div className="inspector-section-heading">
              <strong>改动文件 ({changes.files.length})</strong>
              <div className="inspector-diff-actions">
                {changes.diff && (
                  <button
                    type="button"
                    className="inspector-action-btn"
                    onClick={handleCopyDiff}
                    title="复制完整 Diff"
                  >
                    {copied ? <Check size={12} /> : <Copy size={12} />}
                    <span>{copied ? '已复制' : '复制 Diff'}</span>
                  </button>
                )}
              </div>
            </div>
            <ul className="inspector-file-list">
              {changes.files.map((file) => (
                <li key={file.path} className={`inspector-file-row status-${file.status}`}>
                  <span className={`inspector-file-badge badge-${file.status}`}>
                    {file.status === 'added'
                      ? '+ 新增'
                      : file.status === 'modified'
                      ? '~ 修改'
                      : file.status === 'deleted'
                      ? '- 删除'
                      : file.status}
                  </span>
                  <code className="inspector-file-path">{file.path}</code>
                </li>
              ))}
            </ul>
          </section>

          {/* 代码 Diff 预览 */}
          {changes.diff && (
            <section className="inspector-diff-viewer-box">
              <div className="inspector-section-heading">
                <strong>差异对比预览</strong>
              </div>
              <pre className="inspector-diff-code-block">{changes.diff}</pre>
            </section>
          )}
        </div>
      )}
    </div>
  );
}
