import { useState } from 'react';
import { CheckCircle2, ChevronRight, FileCode, GitFork, LoaderCircle, RefreshCw, RotateCcw, Send, ShieldAlert, Sparkles } from 'lucide-react';

import { DisciplineChip } from '@/modules/agent-office/RoleDisciplinePriority';
import { Markdown } from '@/modules/chat';
import { api } from '@/shared/api';
import type { TaskView, WorkItemView } from '@/shared/types';

export type InspectorWorkItemsTabProps = {
  task: TaskView;
  disabled: boolean;
  act: (request: () => Promise<Response>, success?: string) => Promise<boolean>;
  onInspectChanges?: (workItemId: string) => void;
};

export function InspectorWorkItemsTab({
  task,
  disabled,
  act,
  onInspectChanges,
}: InspectorWorkItemsTabProps) {
  const [filter, setFilter] = useState<'all' | 'running' | 'delivered' | 'accepted'>('all');
  const [reworkTargetId, setReworkTargetId] = useState<string | null>(null);
  const [reworkReason, setReworkReason] = useState('');

  const workItems = task.workItems ?? [];

  const filteredItems = workItems.filter((item) => {
    if (filter === 'running') return item.isRunning || item.status === 'running';
    if (filter === 'delivered') return item.status === 'delivered';
    if (filter === 'accepted') return item.status === 'accepted';
    return true;
  });

  const handleAccept = (workItemId: string) => {
    void act(
      () => api.tasks.acceptWorkItem(workItemId),
      '此工作单已验收；任务仍需整体整合与验证'
    );
  };

  const handleMerge = (workItemId: string) => {
    void act(
      () => api.tasks.mergeWorkItem(workItemId),
      '员工改动整合请求已提交，请检查结果'
    );
  };

  const handleRetry = (workItemId: string) => {
    void act(
      () => api.tasks.retryWorkItem(workItemId),
      '重试已提交，后台将按依赖和并发调度继续'
    );
  };

  const submitRework = async (workItemId: string) => {
    if (!reworkReason.trim()) return;
    const ok = await act(
      () => api.tasks.reworkWorkItem(workItemId, { feedback: reworkReason.trim() }),
      '已通知该角色进行返工'
    );
    if (ok) {
      setReworkTargetId(null);
      setReworkReason('');
    }
  };

  return (
    <div className="inspector-workitems-tab" aria-label="工作单看板面板">
      {/* 顶部统计与过滤器 */}
      <div className="inspector-filter-pill-bar">
        <button
          type="button"
          className={`inspector-filter-pill ${filter === 'all' ? 'is-active' : ''}`}
          onClick={() => setFilter('all')}
        >
          全部 ({workItems.length})
        </button>
        <button
          type="button"
          className={`inspector-filter-pill ${filter === 'running' ? 'is-active' : ''}`}
          onClick={() => setFilter('running')}
        >
          执行中 ({workItems.filter((i) => i.isRunning || i.status === 'running').length})
        </button>
        <button
          type="button"
          className={`inspector-filter-pill ${filter === 'delivered' ? 'is-active' : ''}`}
          onClick={() => setFilter('delivered')}
        >
          待验收 ({workItems.filter((i) => i.status === 'delivered').length})
        </button>
        <button
          type="button"
          className={`inspector-filter-pill ${filter === 'accepted' ? 'is-active' : ''}`}
          onClick={() => setFilter('accepted')}
        >
          已验收 ({workItems.filter((i) => i.status === 'accepted').length})
        </button>
      </div>

      {filteredItems.length === 0 ? (
        <div className="inspector-empty-card">
          <Sparkles size={20} />
          <p>当前分类下暂无工作单。</p>
        </div>
      ) : (
        <div className="inspector-workitem-list">
          {filteredItems.map((item) => {
            const hasDelivery = Boolean(item.delivery);
            const isDelivered = item.status === 'delivered';
            const isAccepted = item.status === 'accepted';
            const isFailed = item.status === 'failed' || item.status === 'interrupted';
            const isReworking = reworkTargetId === item.workItemId;

            // 查找依赖工作单的标题
            const depTitles = item.dependencies
              .map((depId) => workItems.find((w) => w.workItemId === depId)?.title ?? depId)
              .filter(Boolean);

            return (
              <article
                key={item.workItemId}
                className={`inspector-workitem-card ${isDelivered ? 'is-delivered' : ''} ${isAccepted ? 'is-accepted' : ''}`}
              >
                <div className="inspector-workitem-header">
                  <div className="inspector-workitem-title-row">
                    <strong>{item.title}</strong>
                    <DisciplineChip discipline={item.discipline} />
                  </div>
                  <span className={`inspector-state-tag inspector-state-${item.status}`}>
                    {item.isRunning && <LoaderCircle size={10} className="office-composer-spin" />}
                    {item.status === 'pending'
                      ? '等待安排'
                      : item.status === 'running'
                      ? '执行中'
                      : item.status === 'delivered'
                      ? '待验收'
                      : item.status === 'accepted'
                      ? '已验收'
                      : item.status === 'failed'
                      ? '失败'
                      : item.status}
                  </span>
                </div>

                {item.goal && <p className="inspector-workitem-goal">{item.goal}</p>}

                {/* 依赖信息 */}
                {depTitles.length > 0 && (
                  <div className="inspector-workitem-deps">
                    <GitFork size={12} />
                    <span>依赖: {depTitles.join(', ')}</span>
                  </div>
                )}

                {/* 交付摘要 */}
                {hasDelivery && (
                  <div className="inspector-workitem-delivery-box">
                    <div className="inspector-delivery-badge">
                      <CheckCircle2 size={13} />
                      <span>交付成果 · {isAccepted ? '已验收' : '待验收'}</span>
                    </div>
                    {item.delivery?.summary && (
                      <div className="inspector-delivery-markdown">
                        <Markdown>{item.delivery.summary}</Markdown>
                      </div>
                    )}
                    {item.delivery?.tests && (
                      <div className="inspector-delivery-sub">
                        <small>验证结果:</small>
                        <pre>{item.delivery.tests}</pre>
                      </div>
                    )}
                    {(item.delivery?.risks || item.delivery?.blockers) && (
                      <div className="inspector-delivery-sub inspector-delivery-risk">
                        <ShieldAlert size={12} />
                        <small>风险与阻塞: {[item.delivery.risks, item.delivery.blockers].filter(Boolean).join('; ')}</small>
                      </div>
                    )}
                  </div>
                )}

                {/* 操作栏 */}
                <div className="inspector-workitem-actions">
                  {onInspectChanges && (
                    <button
                      type="button"
                      className="inspector-action-btn"
                      onClick={() => onInspectChanges(item.workItemId)}
                      title="在改动面板查看代码 Diff"
                    >
                      <FileCode size={12} />
                      <span>查看改动</span>
                    </button>
                  )}

                  {isDelivered && (
                    <button
                      type="button"
                      className="inspector-action-btn inspector-action-primary"
                      disabled={disabled}
                      onClick={() => handleAccept(item.workItemId)}
                    >
                      <CheckCircle2 size={12} />
                      <span>验收</span>
                    </button>
                  )}

                  {isAccepted && item.canModifyRepo && (
                    <button
                      type="button"
                      className="inspector-action-btn inspector-action-primary"
                      disabled={disabled}
                      onClick={() => handleMerge(item.workItemId)}
                    >
                      <Sparkles size={12} />
                      <span>整合改动</span>
                    </button>
                  )}

                  {!item.isRunning && (isDelivered || isAccepted) && !isReworking && (
                    <button
                      type="button"
                      className="inspector-action-btn"
                      disabled={disabled}
                      onClick={() => {
                        setReworkTargetId(item.workItemId);
                        setReworkReason('');
                      }}
                    >
                      <RotateCcw size={12} />
                      <span>返工</span>
                    </button>
                  )}

                  {isFailed && (
                    <button
                      type="button"
                      className="inspector-action-btn inspector-action-attention"
                      disabled={disabled}
                      onClick={() => handleRetry(item.workItemId)}
                    >
                      <RefreshCw size={12} />
                      <span>重试</span>
                    </button>
                  )}
                </div>

                {/* 内联返工输入框 */}
                {isReworking && (
                  <div className="inspector-inline-rework">
                    <label htmlFor={`rework-input-${item.workItemId}`}>返工说明与改进要求：</label>
                    <textarea
                      id={`rework-input-${item.workItemId}`}
                      value={reworkReason}
                      onChange={(e) => setReworkReason(e.target.value)}
                      placeholder="请具体指出哪些地方需要调整或重新实现..."
                      rows={2}
                      maxLength={1000}
                    />
                    <div className="inspector-inline-rework-btns">
                      <button
                        type="button"
                        className="inspector-action-btn inspector-action-primary"
                        disabled={disabled || !reworkReason.trim()}
                        onClick={() => submitRework(item.workItemId)}
                      >
                        <Send size={12} />
                        <span>提交返工</span>
                      </button>
                      <button
                        type="button"
                        className="inspector-action-btn"
                        onClick={() => setReworkTargetId(null)}
                      >
                        取消
                      </button>
                    </div>
                  </div>
                )}
              </article>
            );
          })}
        </div>
      )}
    </div>
  );
}
