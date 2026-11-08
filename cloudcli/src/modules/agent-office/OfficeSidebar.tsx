import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { Archive, ChevronDown, ChevronRight, Folder, FolderPlus, Plus, Search, Settings2, Users, X } from 'lucide-react';

import type { CredentialProfile, TaskView } from '@/shared/types';
import { OfficeConversationRow } from '@/modules/agent-office/OfficeConversationRow';
import { eventTime } from '@/modules/agent-office/officeTaskHelpers';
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
  onEditTask?: (task: TaskView) => void;
  onArchiveTask?: (task: TaskView) => void;
  disabled?: boolean;
  credentials: CredentialProfile[];
  isOpen: boolean;
  onClose?: () => void;
  isMobile?: boolean;
};

const LIST_PREFERENCES_KEY = 'agent-office.conversation-list';

type ListPreferences = {
  view: 'projects' | 'recent';
  collapsedProjects: Record<string, boolean>;
};

function readListPreferences(): ListPreferences {
  try {
    const saved = JSON.parse(localStorage.getItem(LIST_PREFERENCES_KEY) ?? 'null') as Partial<ListPreferences> | null;
    return {
      view: saved?.view === 'recent' ? 'recent' : 'projects',
      collapsedProjects: saved?.collapsedProjects && typeof saved.collapsedProjects === 'object'
        ? Object.fromEntries(Object.entries(saved.collapsedProjects).filter(([, collapsed]) => collapsed === true))
        : {},
    };
  } catch {
    return { view: 'projects', collapsedProjects: {} };
  }
}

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
  onEditTask,
  onArchiveTask,
  disabled = false,
  isOpen,
  onClose,
  isMobile = false,
}: OfficeSidebarProps) {
  // Close the project filter after choosing an entry, including keyboard selection.
  const [projectPickerOpen, setProjectPickerOpen] = useState(false);
  // Remember the user's preferred list and folded directories across office visits.
  const [listPreferences, setListPreferences] = useState(readListPreferences);

  useEffect(() => {
    try {
      localStorage.setItem(LIST_PREFERENCES_KEY, JSON.stringify(listPreferences));
    } catch {
      // Navigation still works when the browser cannot persist preferences.
    }
  }, [listPreferences]);

  const activeProjectLabel = selectedProjectIds.includes('multi-project')
    ? '多项目协同'
    : selectedProjectIds.length === 1
      ? projects.find((project) => project.projectId === selectedProjectIds[0])?.displayName ?? '选择项目'
      : '全部项目';
  const newConversationPath = selectedProjectIds.length === 1 && selectedProjectIds[0] !== 'multi-project'
    ? `/office/new?project=${encodeURIComponent(selectedProjectIds[0])}`
    : '/office/new';

  const recentTasks = useMemo(() => [...tasks].sort((left, right) =>
    (eventTime(right.updatedAt ?? right.createdAt) || 0) - (eventTime(left.updatedAt ?? left.createdAt) || 0),
  ), [tasks]);

  const projectGroups = useMemo(() => {
    const groups = projects.map((project) => ({ ...project, tasks: [] as TaskView[] }));
    const multiProject = { projectId: 'multi-project', displayName: '多项目协同', tasks: [] as TaskView[] };
    const other = { projectId: 'other', displayName: '其他对话', tasks: [] as TaskView[] };

    // Every conversation gets one home; shared paths must not duplicate multi-project tasks.
    for (const task of recentTasks) {
      if (new Set(task.projectPaths?.filter(Boolean)).size > 1) {
        multiProject.tasks.push(task);
        continue;
      }
      const group = groups.find((project) => project.projectId === task.projectId)
        ?? groups.find((project) => {
          const path = project.fullPath ?? project.path;
          return Boolean(path && (task.projectPath === path || task.projectPaths?.includes(path)));
        });
      (group ?? other).tasks.push(task);
    }

    return [...groups, ...(multiProject.tasks.length ? [multiProject] : []), ...(other.tasks.length ? [other] : [])];
  }, [recentTasks, projects]);

  const renderConversation = (task: TaskView) => (
    <OfficeConversationRow
      key={task.taskId}
      task={task}
      active={task.taskId === activeTaskId}
      onEditTask={onEditTask}
      onArchiveTask={onArchiveTask}
      disabled={disabled}
      onNavigate={onClose}
    />
  );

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
                onToggle={(event) => setProjectPickerOpen(event.currentTarget.open)}
              >
                <summary aria-label="筛选项目">
                  <Folder size={14} aria-hidden />
                  <span className="office-sidebar-project-name">{activeProjectLabel}</span>
                  <ChevronDown size={13} aria-hidden />
                </summary>
                <div className="office-project-options">
                  <button type="button" aria-pressed={!selectedProjectIds.length} onClick={() => { onClearProject(); setProjectPickerOpen(false); }}>
                    <span>全部项目</span><small>{tasks.length}</small>
                  </button>
                  {projects.map((project) => (
                    <button
                      type="button"
                      key={project.projectId}
                      className={selectedProjectIds.includes(project.projectId) ? 'is-active' : undefined}
                      aria-pressed={selectedProjectIds.includes(project.projectId)}
                      onClick={() => { onSelectProject(project.projectId); setProjectPickerOpen(false); }}
                    >
                      <span>{project.displayName}<small>{project.fullPath ?? project.path}</small></span>
                      <small>{taskCountByProject[project.projectId] ?? 0}</small>
                    </button>
                  ))}
                  {taskCountByProject['multi-project'] > 0 && (
                    <button type="button" aria-pressed={selectedProjectIds.includes('multi-project')} onClick={() => { onSelectProject('multi-project'); setProjectPickerOpen(false); }}>
                      <span>多项目协同</span><small>{taskCountByProject['multi-project']}</small>
                    </button>
                  )}
                </div>
              </details>
              <button type="button" className="office-sidebar-new-project-btn" onClick={() => { setProjectPickerOpen(false); onOpenProjectCreate(); onClose?.(); }} title="新建项目" aria-label="新建项目">
                <FolderPlus size={16} aria-hidden />
              </button>
              {onClose && <button type="button" className="office-sidebar-close-btn" onClick={onClose} aria-label="关闭侧边栏" title="关闭侧边栏"><X size={16} aria-hidden /></button>}
            </div>
            <div className="office-sidebar-create-row">
              <Link to={newConversationPath} className="office-sidebar-new-conversation" onClick={onClose}><Plus size={16} aria-hidden />新对话</Link>
              <button type="button" className="office-sidebar-multi-project" onClick={() => { onOpenMultiProject(); onClose?.(); }} title="发起多项目协同" aria-label="发起多项目协同"><Users size={16} aria-hidden /></button>
            </div>
            <div className="office-sidebar-search-row">
              <label className="office-sidebar-search-label">
                <Search size={14} aria-hidden />
                <input type="text" placeholder="搜索对话…" value={query} onChange={(event) => onQueryChange(event.target.value)} aria-label="搜索任务对话" />
                {query && <button type="button" className="office-sidebar-search-clear" onClick={() => onQueryChange('')} aria-label="清空搜索"><X size={12} aria-hidden /></button>}
              </label>
              {(attentionCount > 0 || attentionOnly) && <button type="button" className={`office-sidebar-attention-pill ${attentionOnly ? 'is-active' : ''}`} onClick={onToggleAttention} aria-pressed={attentionOnly} title={attentionOnly ? '显示全部' : '只看需处理'}>需处理 {attentionCount}</button>}
            </div>
            <div className="office-sidebar-view-switch" role="group" aria-label="对话排列方式">
              <button type="button" aria-pressed={listPreferences.view === 'recent'} onClick={() => setListPreferences((previous) => ({ ...previous, view: 'recent' }))}>最近对话</button>
              <button type="button" aria-pressed={listPreferences.view === 'projects'} onClick={() => setListPreferences((previous) => ({ ...previous, view: 'projects' }))}>按项目</button>
            </div>
          </div>

          <nav className="office-sidebar-list" aria-label="对话列表">
            {!tasks.length ? (
              <div className="office-sidebar-empty">
                {query && <h3 className="office-sidebar-empty-title">没有匹配的对话</h3>}
                <p className="office-sidebar-empty-text">{query ? '试试其他名称或目标。' : archive ? '没有归档对话' : attentionOnly ? '暂时没有待处理事项' : '开始一个对话'}</p>
                <Link to={newConversationPath} className="office-sidebar-empty-cta" onClick={onClose}>发起新对话</Link>
              </div>
            ) : listPreferences.view === 'recent' ? recentTasks.map(renderConversation) : projectGroups.map((group) => {
              const isCollapsed = Boolean(listPreferences.collapsedProjects[group.projectId]) && !query && !attentionOnly;
              const isProject = projects.some((project) => project.projectId === group.projectId);
              if (!group.tasks.length && (query || attentionOnly || selectedProjectIds.length && !selectedProjectIds.includes(group.projectId))) return null;

              return (
                <div className="office-sidebar-project-group" key={group.projectId}>
                  <div className="office-sidebar-project-header">
                    <button
                      type="button"
                      className="office-sidebar-project-toggle"
                      onClick={() => setListPreferences((previous) => ({ ...previous, collapsedProjects: { ...previous.collapsedProjects, [group.projectId]: !isCollapsed } }))}
                      aria-expanded={!isCollapsed}
                      title={isCollapsed ? '展开目录' : '折叠目录'}
                    >
                      <ChevronRight size={13} className={`office-project-chevron ${!isCollapsed ? 'is-expanded' : ''}`} aria-hidden />
                      {group.projectId === 'multi-project' ? <Users size={13} className="office-project-folder-icon" aria-hidden /> : <Folder size={13} className="office-project-folder-icon" aria-hidden />}
                      <span className="office-project-group-title">{group.displayName}</span>
                      <span className="office-project-group-count">{group.tasks.length}</span>
                    </button>
                    {group.projectId === 'multi-project' ? (
                      <button type="button" className="office-sidebar-project-new-btn" title="新建多项目对话" aria-label="新建多项目对话" onClick={() => { onOpenMultiProject(); onClose?.(); }}><Plus size={14} aria-hidden /></button>
                    ) : (
                      <Link to={isProject ? `/office/new?project=${encodeURIComponent(group.projectId)}` : '/office/new'} className="office-sidebar-project-new-btn" title={`在「${group.displayName}」中新建对话`} aria-label={`在「${group.displayName}」中新建对话`} onClick={onClose}><Plus size={14} aria-hidden /></Link>
                    )}
                  </div>
                  {!isCollapsed && <div className="office-sidebar-project-items">{group.tasks.length ? group.tasks.map(renderConversation) : <div className="office-sidebar-project-empty">暂无对话</div>}</div>}
                </div>
              );
            })}
          </nav>

          <div className="office-sidebar-footer">
            <button type="button" className="office-sidebar-footer-btn" onClick={onToggleArchive} aria-pressed={archive} title={archive ? '查看活跃对话' : '查看归档对话'}><Archive size={14} aria-hidden /><span>{archive ? '活跃对话' : '归档对话'}</span></button>
            <button type="button" className="office-sidebar-footer-btn" onClick={() => { onOpenSettings(); onClose?.(); }} title="系统设置" aria-label="系统设置"><Settings2 size={14} aria-hidden /><span>设置</span></button>
          </div>
        </>
      )}
    </aside>
  );
}
