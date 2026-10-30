import { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { Archive, ChevronDown, Filter, Folder, FolderPlus, MessageSquare, MessageSquarePlus, Plus, Search, Settings2, X } from 'lucide-react';

import { AnimalAvatar } from '@/modules/agent-office/modals/AnimalAvatar';
import { agentKindFor } from '@/modules/agent-office/modals/AgentIcon';
import type { CredentialProfile, TaskView } from '@/shared/types';
import '@/modules/agent-office/office.css';

interface OfficeSidebarProps {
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
}

function cleanCollabTitle(title?: string, goal?: string): string {
  const strip = (s?: string) => {
    if (!s) return '';
    return s
      .replace(/(?:【多项目协同路径】|【多项目协作路径】)[\s\S]*?(?:\n\n|$)/g, '')
      .replace(/^协同项目路径列表：[\s\S]*?(?:\n\n|$)/g, '')
      .replace(/^主项目路径：.*?(?:\n|$)/g, '')
      .replace(/^(?:【多项目协同路径】|【多项目协作路径】).*/g, '')
      .trim();
  };
  const fromTitle = strip(title);
  if (fromTitle) return fromTitle;
  const fromGoal = strip(goal);
  if (fromGoal) return fromGoal.slice(0, 80);
  return '对话任务';
}

function eventTime(timestamp: string | null | undefined) {
  if (!timestamp) return 0;
  return Date.parse(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d+)?$/.test(timestamp) ? `${timestamp.replace(' ', 'T')}Z` : timestamp);
}

function taskListState(task: TaskView): { label: string; tone: 'attention' | 'failed' | 'running' | 'review' | 'complete' | 'idle' } {
  if (task.status === 'archived') return { label: '已归档', tone: 'idle' };
  if (task.status === 'completed') return { label: '已完成', tone: 'complete' };
  if (task.bossStatus === 'waiting_approval' || task.executions.some((e) => e.status === 'waiting_approval')) {
    return { label: '等待审批', tone: 'attention' };
  }
  const isRunning = task.isRunning || task.bossStatus === 'running' || task.workItems.some((w) => w.isRunning);
  if (isRunning) return { label: '执行中', tone: 'running' };
  if (task.workItems.some((w) => w.status === 'failed')) return { label: '执行失败', tone: 'failed' };
  if (task.workItems.some((w) => w.status === 'delivered')) return { label: '待验收', tone: 'review' };
  return { label: '可继续', tone: 'idle' };
}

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

  const activeProjectLabel = selectedProjectIds.includes('multi-project')
    ? '多项目协同'
    : selectedProjectIds.length === 1
    ? projects.find((p) => p.projectId === selectedProjectIds[0])?.displayName ?? '选择项目'
    : '全部项目';

  return (
    <aside
      className={`office-sidebar-column ${isOpen ? 'is-open' : 'is-collapsed'} ${isMobile ? 'is-mobile-drawer' : ''}`}
      aria-label="对话导航侧边栏"
    >
      <div className="office-sidebar-header">
        <div className="office-sidebar-brand">
          <span className="office-brand-mark" aria-hidden>
            <MessageSquare size={17} />
          </span>
          <span className="office-sidebar-title">Agent 对话</span>
        </div>
        <div className="office-sidebar-actions">
          <Link
            to="/office/new"
            className="office-sidebar-new-btn"
            title="发起新对话"
            aria-label="发起新对话"
            onClick={() => isMobile && onClose?.()}
          >
            <Plus size={16} />
            <span>新对话</span>
          </Link>
          {isMobile && (
            <button
              type="button"
              className="office-sidebar-close-btn"
              onClick={onClose}
              aria-label="关闭侧边栏"
            >
              <X size={18} />
            </button>
          )}
        </div>
      </div>

      <div className="office-sidebar-filter-section">
        {/* Project Picker dropdown */}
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
              onClick={(e) => {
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
                title={project.fullPath ?? project.path}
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
            <div className="office-project-picker-actions">
              <button
                type="button"
                onClick={() => {
                  setProjectPickerOpen(false);
                  onOpenProjectCreate();
                }}
              >
                <FolderPlus size={14} />
                添加项目
              </button>
              {projects.length > 1 && (
                <button
                  type="button"
                  onClick={() => {
                    setProjectPickerOpen(false);
                    onOpenMultiProject();
                  }}
                >
                  多项目协同
                </button>
              )}
            </div>
          </div>
        </details>

        {/* Search & Attention Tag */}
        <div className="office-sidebar-search-row">
          <label className="office-sidebar-search-label">
            <Search size={14} aria-hidden />
            <input
              type="text"
              placeholder="搜索对话…"
              value={query}
              onChange={(e) => onQueryChange(e.target.value)}
              aria-label="搜索对话"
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

      {/* Task List */}
      <nav className="office-sidebar-list" aria-label="对话列表">
        {tasks.length === 0 ? (
          <div className="office-sidebar-empty">
            <p>{query ? '无匹配对话' : attentionOnly ? '暂无待处理' : '暂无对话'}</p>
            <Link to="/office/new" className="office-sidebar-empty-cta" onClick={() => isMobile && onClose?.()}>
              发起新对话
            </Link>
          </div>
        ) : (
          tasks.map((entry) => {
            const title = cleanCollabTitle(entry.title, entry.goal ?? undefined);
            const state = taskListState(entry);
            const isCurrent = entry.taskId === activeTaskId;
            const lead = entry.selectedRoles?.find((r) => r.kind !== 'worker');
            const rowWorkers = entry.workItems.slice(0, 2);

            return (
              <Link
                key={entry.taskId}
                to={`/office/${encodeURIComponent(entry.taskId)}`}
                className={`office-sidebar-item ${isCurrent ? 'is-selected' : ''}`}
                aria-current={isCurrent ? 'page' : undefined}
                onClick={() => isMobile && onClose?.()}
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
                  <span className="office-sidebar-item-project" title={entry.projectName ?? entry.projectPath ?? ''}>
                    {entry.projectName ?? '项目'}
                  </span>
                  <div className="office-sidebar-item-agents">
                    {lead && (
                      <AnimalAvatar
                        animalId={lead.animalId ?? 'lion'}
                        role={lead}
                        size={16}
                        agent={agentKindFor({ provider: lead.provider, credentialId: lead.credentialId, credentials })}
                      />
                    )}
                    {rowWorkers.map((item) => {
                      const role = entry.selectedRoles?.find((cand) =>
                        item.roleId ? cand.roleId === item.roleId : cand.kind === 'worker' && cand.name === item.title
                      );
                      return (
                        <AnimalAvatar
                          key={item.workItemId}
                          animalId={role?.animalId ?? 'cat'}
                          role={role}
                          size={16}
                          agent={agentKindFor({ provider: item.provider, credentialId: item.credentialId, credentials })}
                        />
                      );
                    })}
                  </div>
                  <span className={`office-sidebar-item-badge tone-${state.tone}`}>{state.label}</span>
                </div>
              </Link>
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
          onClick={onOpenSettings}
          title="设置与账户"
        >
          <Settings2 size={14} />
          <span>设置与账户</span>
        </button>
      </div>
    </aside>
  );
}
