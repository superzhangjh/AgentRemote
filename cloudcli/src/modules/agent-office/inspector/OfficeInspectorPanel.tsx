import { Activity, BookOpen, CheckSquare, FileDiff, LoaderCircle, Square, Users, X } from 'lucide-react';

import { InspectorTeamTab } from '@/modules/agent-office/inspector/InspectorTeamTab';
import { InspectorWorkItemsTab } from '@/modules/agent-office/inspector/InspectorWorkItemsTab';
import { InspectorChangesTab } from '@/modules/agent-office/inspector/InspectorChangesTab';
import { InspectorTelemetryTab } from '@/modules/agent-office/inspector/InspectorTelemetryTab';
import { InspectorRecordsTab } from '@/modules/agent-office/inspector/InspectorRecordsTab';
import type { CredentialProfile, TaskApproval, TaskDefaultAgent, TaskTimelineEntry, TaskView } from '@/shared/types';

export type InspectorTab = 'team' | 'workItems' | 'changes' | 'telemetry' | 'records';

export type OfficeInspectorPanelProps = {
  task: TaskView;
  tab: InspectorTab;
  onTabChange: (tab: InspectorTab) => void;
  onClose: () => void;
  focusedWorkerId?: string | null;
  onSelectWorker?: (workerId: string | null) => void;
  approvals: TaskApproval[];
  credentials: CredentialProfile[];
  disabled: boolean;
  act: (request: () => Promise<Response>, success?: string) => Promise<boolean>;
  defaultAgent?: TaskDefaultAgent | null;
  onRoleConfigSaved?: () => void;
  onSwitchAgent?: (workerId?: string) => void;
  onStopAll?: () => void;
  onQuoteTag?: (tag: string) => void;
  onOpenTask?: (taskId: string) => void;
  primaryDisconnected?: boolean;
  recordsProjectPath?: string | null;
  recordsTaskId?: string | null;
  events?: TaskTimelineEntry[];
};

export function OfficeInspectorPanel({
  task,
  tab,
  onTabChange,
  onClose,
  focusedWorkerId,
  onSelectWorker,
  approvals,
  credentials,
  disabled,
  act,
  defaultAgent,
  onRoleConfigSaved,
  onSwitchAgent,
  onStopAll,
  onQuoteTag,
  onOpenTask,
  primaryDisconnected = false,
  recordsProjectPath,
  recordsTaskId,
  events = [],
}: OfficeInspectorPanelProps) {
  const runningWorkers = task.workItems.filter((item) => item.isRunning);
  const isBossRunning = task.bossStatus === 'running' || task.bossStatus === 'waiting_approval' || task.autoConfiguration?.status === 'planning';
  const totalRunningCount = runningWorkers.length + (isBossRunning ? 1 : 0);

  const workItemsCount = task.workItems.length;
  const tokensUsed = task.cost?.tokensUsed ?? 0;

  return (
    <aside className="office-inspector-panel office-root" role="region" aria-label="数据工作台">
      {/* 头部标题与关闭按钮 */}
      <header className="office-inspector-header">
        <div className="office-inspector-title-area">
          <h2>数据工作台</h2>
          {totalRunningCount > 0 ? (
            <span className="inspector-live-tag">
              <LoaderCircle size={11} className="office-composer-spin" />
              <span>{totalRunningCount} 个 Agent 执行中</span>
            </span>
          ) : (
            <small>团队协同 · 进度跟踪 · 代码审查</small>
          )}
        </div>
        <button
          type="button"
          className="office-inspector-close-btn"
          aria-label="关闭 Agent 工作区"
          title="收起数据工作台"
          onClick={onClose}
        >
          <X size={17} />
        </button>
      </header>

      {/* 一级 Tab 导航 */}
      <nav className="office-inspector-tabs" aria-label="数据工作台视图">
        <button
          type="button"
          aria-pressed={tab === 'team'}
          onClick={() => onTabChange('team')}
          title="团队角色与优先级"
        >
          <Users size={14} />
          <span>团队</span>
        </button>
        <button
          type="button"
          aria-pressed={tab === 'workItems'}
          onClick={() => onTabChange('workItems')}
          title="执行流与工作单看板"
        >
          <CheckSquare size={14} />
          <span>执行{workItemsCount > 0 ? ` (${workItemsCount})` : ''}</span>
        </button>
        <button
          type="button"
          aria-pressed={tab === 'changes'}
          onClick={() => onTabChange('changes')}
          title="代码改动与 Diff"
        >
          <FileDiff size={14} />
          <span>改动</span>
        </button>
        <button
          type="button"
          aria-pressed={tab === 'telemetry'}
          onClick={() => onTabChange('telemetry')}
          title="Token 与事件时间线"
        >
          <Activity size={14} />
          <span>遥测</span>
        </button>
        <button
          type="button"
          aria-pressed={tab === 'records'}
          onClick={() => onTabChange('records')}
          title="共享知识与工作志"
        >
          <BookOpen size={14} />
          <span>知识</span>
        </button>
      </nav>

      {/* Tab 内容区 */}
      <div className="office-inspector-body">
        {tab === 'team' && (
          <InspectorTeamTab
            task={task}
            approvals={approvals}
            credentials={credentials}
            disabled={disabled}
            act={act}
            defaultAgent={defaultAgent}
            onRoleConfigSaved={onRoleConfigSaved}
            onSwitchAgent={onSwitchAgent}
            onSelectWorker={onSelectWorker}
            focusedWorkerId={focusedWorkerId}
            primaryDisconnected={primaryDisconnected}
          />
        )}

        {tab === 'workItems' && (
          <InspectorWorkItemsTab
            task={task}
            disabled={disabled}
            act={act}
            onInspectChanges={(workerId) => {
              if (onSelectWorker) onSelectWorker(workerId);
              onTabChange('changes');
            }}
          />
        )}

        {tab === 'changes' && (
          <InspectorChangesTab
            task={task}
            initialWorkItemId={focusedWorkerId}
          />
        )}

        {tab === 'telemetry' && (
          <InspectorTelemetryTab
            task={task}
            credentials={credentials}
            events={events.length > 0 ? events : task.timeline ?? []}
          />
        )}

        {tab === 'records' && (
          <InspectorRecordsTab
            taskId={recordsTaskId}
            projectPath={recordsProjectPath}
            onQuoteTag={onQuoteTag}
            onOpenTask={onOpenTask}
          />
        )}
      </div>

      {/* 底部汇总与全局停止控制栏 */}
      <footer className="office-inspector-footer">
        <div className="inspector-footer-summary">
          <span>{task.workItems.length + 1} 个参与角色</span>
          <span>·</span>
          <span>{tokensUsed.toLocaleString()} tokens</span>
        </div>
        {totalRunningCount > 0 && onStopAll && (
          <button
            type="button"
            className="inspector-action-btn inspector-action-danger"
            disabled={disabled}
            onClick={onStopAll}
            title="停止当前所有正在执行的 Agent"
          >
            <Square size={12} />
            <span>全部停止</span>
          </button>
        )}
      </footer>
    </aside>
  );
}
