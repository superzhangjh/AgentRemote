import { useEffect, useMemo, useRef, useState } from 'react';
import { FolderGit2, Search } from 'lucide-react';

import { Dialog, DialogContent, DialogTitle } from '@/shared/ui';
import type { CredentialProfile, Project, TaskView } from '@/shared/types';

export type MultiProjectSelectDialogProps = {
  open: boolean;
  onClose: () => void;
  onConfirm?: (projectIds: string[]) => void;
  onTaskCreated?: (taskId: string) => void;
  projects: Project[];
  initialSelectedIds?: string[];
  taskCountByProject?: Record<string, number>;
  credentials?: CredentialProfile[];
  initialTask?: TaskView | null;
}

/**
 * Modal dialog for cross-project peer collaboration.
 * Lets the user select 2+ projects and directly transitions into the real chat room.
 */
export function MultiProjectSelectDialog({
  open,
  onClose,
  onConfirm,
  projects,
  initialSelectedIds = [],
  taskCountByProject = {},
  initialTask = null,
}: MultiProjectSelectDialogProps) {
  const [selectedIds, setSelectedIds] = useState<string[]>(() => initialSelectedIds);
  const [searchQuery, setSearchQuery] = useState('');

  const prevOpenRef = useRef(false);

  useEffect(() => {
    if (open && !prevOpenRef.current) {
      if (initialTask && initialTask.projectPaths && initialTask.projectPaths.length > 0) {
        const matchedIds = projects
          .filter((p) => {
            const path = p.fullPath || p.path;
            return Boolean(path && initialTask.projectPaths?.includes(path));
          })
          .map((p) => p.projectId);
        setSelectedIds(matchedIds.length > 0 ? matchedIds : initialSelectedIds);
      } else {
        setSelectedIds(initialSelectedIds);
      }
      setSearchQuery('');
    }
    prevOpenRef.current = open;
  }, [open, initialSelectedIds, initialTask, projects]);

  const filteredProjects = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return projects;
    return projects.filter(
      (p) =>
        p.displayName.toLowerCase().includes(q) ||
        (p.fullPath && p.fullPath.toLowerCase().includes(q)) ||
        (p.path && p.path.toLowerCase().includes(q))
    );
  }, [projects, searchQuery]);

  if (!open) return null;

  const toggleProject = (projectId: string) => {
    setSelectedIds((prev) =>
      prev.includes(projectId) ? prev.filter((id) => id !== projectId) : [...prev, projectId]
    );
  };

  const handleSelectAllFiltered = () => {
    const filteredIds = filteredProjects.map((p) => p.projectId);
    setSelectedIds((prev) => Array.from(new Set([...prev, ...filteredIds])));
  };

  const handleClearSelection = () => {
    setSelectedIds([]);
  };

  const canConfirm = selectedIds.length >= 2;

  const handleConfirmSelect = () => {
    if (!canConfirm) return;
    onConfirm?.(selectedIds);
    onClose();
  };

  return (
    <Dialog open={open} onOpenChange={(isOpen) => { if (!isOpen) onClose(); }}>
      <DialogContent
        className="office-root office-form-dialog office-multi-project-dialog"
        aria-labelledby="office-multi-project-title"
      >
        <form onSubmit={(e) => { e.preventDefault(); handleConfirmSelect(); }} className="office-multi-project-form">
          <header className="office-multi-project-dialog-header">
            <div className="office-multi-project-dialog-title-wrap">
              <DialogTitle id="office-multi-project-title" className="not-sr-only">
                发起多项目协同对话
              </DialogTitle>
              <span className="office-multi-project-dialog-subtitle">
                请勾选需要共同关联管理的多个项目，开启跨项目联合协同对话
              </span>
            </div>
            <button type="button" onClick={onClose} aria-label="关闭选择" className="office-multi-dialog-close">
              ×
            </button>
          </header>

          <div className="office-multi-dialog-body">
            {/* Search Bar */}
            <div className="office-multi-project-toolbar">
              <div className="office-multi-project-search-box">
                <Search size={14} className="office-search-icon" aria-hidden />
                <input
                  type="text"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="搜索项目名称或本地路径..."
                  className="office-multi-project-search-input"
                  aria-label="搜索项目"
                />
                {searchQuery && (
                  <button
                    type="button"
                    className="office-search-clear-btn"
                    onClick={() => setSearchQuery('')}
                    aria-label="清除搜索"
                  >
                    ×
                  </button>
                )}
              </div>
            </div>

            {/* Scrollable Project List */}
            <div
              className="office-multi-project-list"
              role="group"
              aria-label="待选项目列表"
              tabIndex={0}
            >
              {filteredProjects.length === 0 ? (
                <div className="office-multi-project-empty">
                  <span>未找到匹配的项目目录</span>
                </div>
              ) : (
                filteredProjects.map((proj) => {
                  const isSelected = selectedIds.includes(proj.projectId);
                  const taskCount = taskCountByProject[proj.projectId] ?? 0;
                  const fullPath = proj.fullPath || proj.path || '无本地路径';

                  return (
                    <div
                      key={proj.projectId}
                      className={`office-multi-project-item ${isSelected ? 'selected' : ''}`}
                      onClick={() => toggleProject(proj.projectId)}
                      role="checkbox"
                      aria-checked={isSelected}
                      tabIndex={0}
                      onKeyDown={(e) => {
                        if (e.key === ' ' || e.key === 'Enter') {
                          e.preventDefault();
                          toggleProject(proj.projectId);
                        }
                      }}
                    >
                      <div className="office-multi-project-check-wrap">
                        <input
                          type="checkbox"
                          className="office-multi-project-checkbox"
                          checked={isSelected}
                          onChange={() => toggleProject(proj.projectId)}
                          onClick={(e) => e.stopPropagation()}
                          aria-label={`选择项目 ${proj.displayName}`}
                        />
                      </div>
                      <div className="office-multi-project-info">
                        <div className="office-multi-project-header">
                          <strong className="office-multi-project-name">{proj.displayName}</strong>
                          {taskCount > 0 && (
                            <span className="office-multi-project-task-badge">{taskCount} 个任务</span>
                          )}
                        </div>
                        <div className="office-multi-project-path-row">
                          <FolderGit2 size={13} className="office-multi-project-icon" aria-hidden />
                          <span className="office-multi-project-path" title={fullPath}>
                            {fullPath}
                          </span>
                        </div>
                      </div>
                    </div>
                  );
                })
              )}
            </div>
          </div>

          <footer className="office-multi-project-footer">
            <div className="office-dialog-footer">
              <div className="office-dialog-footer-left">
                <div className="office-multi-footer-quick">
                  <button
                    type="button"
                    className="office-multi-quick-btn"
                    onClick={handleSelectAllFiltered}
                  >
                    全选
                  </button>
                  <button
                    type="button"
                    className="office-multi-quick-btn"
                    onClick={handleClearSelection}
                    disabled={selectedIds.length === 0}
                  >
                    清空
                  </button>
                </div>
                <div className="office-dialog-footer-info">
                  <span>
                    已选择 <strong>{selectedIds.length}</strong> 个项目
                  </span>
                  {!canConfirm && (
                    <small className="office-dialog-hint">（需至少选择 2 个项目）</small>
                  )}
                </div>
              </div>
              <div className="office-dialog-footer-actions">
                <button type="button" onClick={onClose}>
                  关闭
                </button>
                <button
                  type="submit"
                  className="primary"
                  disabled={!canConfirm}
                >
                  确定
                </button>
              </div>
            </div>
          </footer>
        </form>
      </DialogContent>
    </Dialog>
  );
}
