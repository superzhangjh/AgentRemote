import { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { Archive, ChevronDown, ChevronRight, Folder, FolderPlus, Plus, Search, Settings2, X } from 'lucide-react';

import type { CredentialProfile, TaskView } from '@/shared/types';
import { cleanCollabTitle, eventTime, taskListState } from '@/modules/agent-office/officeTaskHelpers';
import '@/modules/agent-office/office.css';

type OfficeSidebarProps = {
  tasks: TaskView[];
  activeTaskId?: string;
  projects: Array<{ projectId: string; displayName: string; path?: string; fullPath?: string }>;
  selectedProjectIds: string[];
  onSelectProject: (id: string) => void;
  onClearProject: () => void;
  taskCountByProject: Record<string, number>;
  query: string;
  onQueryChange: (q: string) => void;
  attentionOnly: boolean;
  onToggleAttention: () => void;
  attentionCount: number;
  archive: boolean;
  onToggleArchive: () => void;
  onOpenSettings: () => void;
  onOpenProjectCreate: () => void;
  onOpenMultiProject: () => void;
  credentials: CredentialProfile[];
  isOpen: boolean;
  onClose?: () => void;
  isMobile?: boolean;
};


/** Used by AgentOfficeRoute for navigation on every office page. */
export function OfficeSidebar({
  tasks,
  activeTaskId,
  projects,
  selectedProjectIds,
  onSelectProject,
  onClearProject,
  taskCountByProject,
  query,
  onQueryChange,
  attentionOnly,
  onToggleAttention,
  attentionCount,
  archive,
  onToggleArchive,
  onOpenSettings,
  onOpenProjectCreate,
  onOpenMultiProject,
  credentials,
  isOpen,
  onClose,
  isMobile = false,
}: OfficeSidebarProps) {
  const [projectPickerOpen, setProjectPickerOpen] = useState(false);
  const [collapsedProjects, setCollapsedProjects] = useState<Record<string, boolean>>({});

  const toggleProjectGroup = (id: string) => {
    setCollapsedProjects((prev) => ({ ...prev, [id]: !prev[id] }));
  };

  const activeProjectLabel = selectedProjectIds.includes('multi-project')
    ? '多项目协同'
    : selectedProjectIds.length === 1
    ? projects.find((p) => p.projectId === selectedProjectIds[0])?.displayName ?? '选择项目'
    : '全部项目';

  const projectGroups = useMemo(() => {
    const groups: Array<{
      projectId: string;
      displayName: string;
      tasks: TaskView[];
    }> = [];

    const matchedTaskIds = new Set<string>();

    for (const project of projects) {
      const projTasks = tasks.filter((t) => {
        if (t.projectId === project.projectId) return true;
        if (project.fullPath && t.projectPath === project.fullPath) return true;
        if (t.projectPaths?.includes(project.fullPath ?? project.path ?? '')) return true;
        return false;
      });
      projTasks.forEach((t) => matchedTaskIds.add(t.taskId));
      groups.push({
        projectId: project.projectId,
        displayName: project.displayName,
        tasks: projTasks,
      });
    }

    const unassignedTasks = tasks.filter((t) => !matchedTaskIds.has(t.taskId));
    if (unassignedTasks.length > 0) {
      groups.push({
        projectId: 'multi-or-other',
        displayName: '多项目 / 其他',
        tasks: unassignedTasks,
      });
    }

    return groups;
  }, [tasks, projects]);

  return (
    <aside
      id="office-sidebar"
      aria-hidden={!isOpen}
      className={`office-sidebar-column ${isOpen ? 'is-open' : 'is-collapsed'} ${isMobile ? 'is-mobile-drawer' : ''}`}
      aria-label="对话导航侧边栏"
    >
      {isOpen && (
        <>
          <div className="office-sidebar-header">
            <div className="office-sidebar-top-bar">
          <details
            className="office-project-picker office-sidebar-project-picker"
            open={projectPickerOpen}
            onToggle={(e) => setProjectPickerOpen(e.currentTarget.open)}
          >
            <summary aria-label="筛选项目">
              <Folder size={14} aria-hidden />
              <span className="office-sidebar-project-name">{activeProjectLabel}</span>
              <ChevronDown size={13} aria-hidden />
            </summary>
            <div className="office-project-options">
              <button
                type="button"
                aria-pressed={!selectedProjectIds.length}
                onClick={() => {
                  onClearProject();
                  setProjectPickerOpen(false);
                }}
              >
                <span>全部项目</span>
                <small>{tasks.length}</small>
              </button>
              {projects.map((project) => (
                <button
                  type="button"
                  key={project.projectId}
                  className={selectedProjectIds.includes(project.projectId) ? 'is-active' : undefined}
                  aria-pressed={selectedProjectIds.includes(project.projectId)}
                  onClick={() => {
                    onSelectProject(project.projectId);
                    setProjectPickerOpen(false);
                  }}
                >
                  <span>
                    {project.displayName}
                    <small>{project.fullPath ?? project.path}</small>
                  </span>
                  <small>{taskCountByProject[project.projectId] ?? 0}</small>
                </button>
              ))}
            </div>
          </details>

          <button
            type="button"
            className="office-sidebar-new-project-btn"
            onClick={() => {
              setProjectPickerOpen(false);
              onOpenProjectCreate();
              onClose?.();
            }}
            title="新建项目"
            aria-label="新建项目"
          >
            <FolderPlus size={14} />
            <span>新建项目</span>
          </button>

          {onClose && (
            <button
              type="button"
              className="office-sidebar-close-btn"
              onClick={onClose}
              aria-label="关闭侧边栏"
              title="关闭侧边栏"
            >
              <X size={16} />
            </button>
          )}
        </div>

        {/* Search & Attention Tag */}
        <div className="office-sidebar-search-row">
          <label className="office-sidebar-search-label">
            <Search size={14} aria-hidden />
            <input
              type="text"
              placeholder="搜索对话…"
              value={query}
              onChange={(e) => onQueryChange(e.target.value)}
              aria-label="搜索任务对话"
            />
            {query && (
              <button
                type="button"
                className="office-sidebar-search-clear"
                onClick={() => onQueryChange('')}
                aria-label="清空搜索"
              >
                <X size={12} />
              </button>
            )}
          </label>
          {attentionCount > 0 && (
            <button
              type="button"
              className={`office-sidebar-attention-pill ${attentionOnly ? 'is-active' : ''}`}
              onClick={onToggleAttention}
              title={attentionOnly ? '显示全部' : '只看需处理'}
            >
              需处理 {attentionCount}
            </button>
          )}
        </div>
      </div>

      {/* Task List Grouped by Project */}
      <nav className="office-sidebar-list" aria-label="对话列表">
        {projectGroups.length === 0 || tasks.length === 0 ? (
          <div className="office-sidebar-empty">
            {query ? (
              <h3 className="office-sidebar-empty-title">没有匹配的对话</h3>
            ) : null}
            <p className="office-sidebar-empty-text">
              {query
                ? '试试其他名称或目标。'
                : archive
                ? '没有归档对话'
                : attentionOnly
                ? '暂时没有待处理事项'
                : '开始一个对话'}
            </p>
            <Link to="/office/new" className="office-sidebar-empty-cta" onClick={() => onClose?.()}>
              发起新对话
            </Link>
          </div>
        ) : (
          projectGroups.map((group) => {
            const isCollapsed = Boolean(collapsedProjects[group.projectId]);
            if (group.tasks.length === 0 && (query || attentionOnly)) return null;

            return (
              <div className="office-sidebar-project-group" key={group.projectId}>
                <div className="office-sidebar-project-header">
                  <button
                    type="button"
                    className="office-sidebar-project-toggle"
                    onClick={() => toggleProjectGroup(group.projectId)}
                    aria-expanded={!isCollapsed}
                    title={isCollapsed ? '展开目录' : '折叠目录'}
                  >
                    <ChevronRight
                      size={13}
                      className={`office-project-chevron ${!isCollapsed ? 'is-expanded' : ''}`}
                    />
                    <Folder size={13} className="office-project-folder-icon" />
                    <span className="office-project-group-title">{group.displayName}</span>
                    <span className="office-project-group-count">{group.tasks.length}</span>
                  </button>
                  <Link
                    to={group.projectId === 'multi-or-other' ? '/office/new' : `/office/new?project=${encodeURIComponent(group.projectId)}`}
                    className="office-sidebar-project-new-btn"
                    title={`在「${group.displayName}」中新建对话`}
                    aria-label={`在「${group.displayName}」中新建对话`}
                    onClick={() => onClose?.()}
                  >
                    <Plus size={12} />
                    <span>新对话</span>
                  </Link>
                </div>

                {!isCollapsed && (
                  <div className="office-sidebar-project-items">
                    {group.tasks.length === 0 ? (
                      <div className="office-sidebar-project-empty">（暂无会话）</div>
                    ) : (
                      group.tasks.map((entry) => {
                        const title = cleanCollabTitle(entry.title, entry.goal ?? undefined);
                        const state = taskListState(entry);
                        const isCurrent = entry.taskId === activeTaskId;

                        return (
                          <Link
                            key={entry.taskId}
                            to={`/office/${encodeURIComponent(entry.taskId)}`}
                            className={`office-sidebar-item ${isCurrent ? 'is-selected' : ''}`}
                            aria-current={isCurrent ? 'page' : undefined}
                            aria-label={`打开任务对话：${title}`}
                            onClick={() => onClose?.()}
                          >
                            <div className="office-sidebar-item-header">
                              <span className={`office-sidebar-dot office-live-dot-${state.tone}`} aria-hidden />
                              <strong className="office-sidebar-item-title" title={title}>
                                {title}
                              </strong>
                              <time className="office-sidebar-item-time" dateTime={entry.updatedAt ?? entry.createdAt ?? undefined}>
                                {new Date(eventTime(entry.updatedAt ?? entry.createdAt)).toLocaleDateString([], { month: 'numeric', day: 'numeric' })}
                              </time>
                            </div>
                            <div className="office-sidebar-item-footer">
                              <span className={`office-sidebar-item-badge tone-${state.tone}`}>{state.label}</span>
                            </div>
                          </Link>
                        );
                      })
                    )}
                  </div>
                )}
              </div>
            );
          })
        )}
      </nav>

      {/* Footer Actions */}
      <div className="office-sidebar-footer">
        <button
          type="button"
          className="office-sidebar-footer-btn"
          onClick={onToggleArchive}
          title={archive ? '查看活跃对话' : '查看归档对话'}
        >
          <Archive size={14} />
          <span>{archive ? '活跃对话' : '归档对话'}</span>
        </button>
        <button
          type="button"
          className="office-sidebar-footer-btn"
          onClick={() => {
            onOpenSettings();
            onClose?.();
          }}
          title="系统设置"
          aria-label="系统设置"
        >
          <Settings2 size={14} />
          <span>设置</span>
        </button>
      </div>
      </>
      )}
    </aside>
  );
}
