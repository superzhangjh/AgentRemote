import { useState } from 'react';
import { Activity, Clock, Coins, Cpu, History, Milestone, Sparkles } from 'lucide-react';

import { agentKindFor } from '@/modules/agent-office/modals/AgentIcon';
import { AnimalAvatar } from '@/modules/agent-office/modals/AnimalAvatar';
import { getAgentDisplayName } from '@/shared/utils';
import type { CredentialProfile, TaskTimelineEntry, TaskView } from '@/shared/types';

export type InspectorTelemetryTabProps = {
  task: TaskView;
  credentials: CredentialProfile[];
  events: TaskTimelineEntry[];
};

export function InspectorTelemetryTab({
  task,
  credentials,
  events,
}: InspectorTelemetryTabProps) {
  const [filter, setFilter] = useState<'all' | 'coordination' | 'delivery'>('all');

  const tokensTotal = task.cost?.tokensUsed ?? 0;
  const anyUnknown = task.cost?.anyUsageUnknown ?? false;
  const executions = task.executions ?? [];
  const handoff = task.latestHandoff;

  const filteredEvents = events.filter((e) => {
    if (filter === 'coordination') {
      return (
        e.type.includes('coordination') ||
        e.type.includes('planning') ||
        e.type.includes('auto_configuration')
      );
    }
    if (filter === 'delivery') {
      return (
        e.type.includes('delivered') ||
        e.type.includes('accepted') ||
        e.type.includes('integration')
      );
    }
    return true;
  });

  return (
    <div className="inspector-telemetry-tab" aria-label="执行遥测与日志面板">
      {/* 顶部指标卡片 */}
      <section className="inspector-telemetry-metrics">
        <div className="inspector-metric-card">
          <div className="inspector-metric-icon">
            <Coins size={16} />
          </div>
          <div className="inspector-metric-info">
            <span className="inspector-metric-label">Token 消耗总计</span>
            <strong>{tokensTotal.toLocaleString()}</strong>
            {anyUnknown && <small>（部分会话未统计）</small>}
          </div>
        </div>

        <div className="inspector-metric-card">
          <div className="inspector-metric-icon">
            <Cpu size={16} />
          </div>
          <div className="inspector-metric-info">
            <span className="inspector-metric-label">执行通道</span>
            <strong>{executions.length} 个会话</strong>
            <small>{task.workItems.length} 个工作单</small>
          </div>
        </div>
      </section>

      {/* 最近一次交接检查点 */}
      <section className="inspector-telemetry-section">
        <div className="inspector-section-heading">
          <div className="inspector-heading-left">
            <History size={15} />
            <strong>交接手记 (Handoff Checkpoint)</strong>
          </div>
          {handoff?.createdAt && (
            <span className="inspector-timestamp">
              {new Date(handoff.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
            </span>
          )}
        </div>

        {handoff?.summary ? (
          <div className="inspector-handoff-box">
            <div className="inspector-handoff-direction">
              <span>{handoff.fromProvider ?? '当前 Agent'}</span>
              <span>→</span>
              <strong>{handoff.toProvider}</strong>
            </div>
            <pre className="inspector-handoff-summary">{handoff.summary}</pre>
          </div>
        ) : (
          <div className="inspector-empty-card">
            <Sparkles size={18} />
            <p>暂无 Agent 交接手记。切换主 Agent 或多模型接力时，系统会自动生成结构化检查点。</p>
          </div>
        )}
      </section>

      {/* 会话执行明细 */}
      {executions.length > 0 && (
        <section className="inspector-telemetry-section">
          <div className="inspector-section-heading">
            <div className="inspector-heading-left">
              <Activity size={15} />
              <strong>执行通道明细 ({executions.length})</strong>
            </div>
          </div>
          <div className="inspector-execution-list">
            {executions.map((exec) => {
              const brand = agentKindFor({
                provider: exec.provider,
                credentialId: exec.credentialId,
                credentials,
              });
              return (
                <div key={exec.sessionId} className="inspector-execution-item">
                  <div className="inspector-execution-title">
                    <strong>{exec.isPrimary ? '主协调会话' : `协作会话: ${exec.sessionId.slice(-6)}`}</strong>
                    <span className={`inspector-state-tag inspector-state-${exec.status}`}>
                      {exec.status}
                    </span>
                  </div>
                  <div className="inspector-execution-meta">
                    <span>{getAgentDisplayName(brand)}</span>
                    {exec.model && <span> · {exec.model}</span>}
                    {exec.elapsedMs !== undefined && exec.elapsedMs > 0 && <span> · 耗时 {(exec.elapsedMs / 1000).toFixed(1)}s</span>}
                  </div>
                </div>
              );
            })}
          </div>
        </section>
      )}

      {/* 事件时间线 */}
      <section className="inspector-telemetry-section">
        <div className="inspector-section-heading">
          <div className="inspector-heading-left">
            <Milestone size={15} />
            <strong>里程碑时间线</strong>
          </div>
          <div className="inspector-timeline-filters">
            <button
              type="button"
              className={filter === 'all' ? 'is-active' : ''}
              onClick={() => setFilter('all')}
            >
              全部
            </button>
            <button
              type="button"
              className={filter === 'coordination' ? 'is-active' : ''}
              onClick={() => setFilter('coordination')}
            >
              协调
            </button>
            <button
              type="button"
              className={filter === 'delivery' ? 'is-active' : ''}
              onClick={() => setFilter('delivery')}
            >
              交付
            </button>
          </div>
        </div>

        {filteredEvents.length === 0 ? (
          <div className="inspector-empty-card">
            <Clock size={18} />
            <p>暂无对应分类的里程碑事件。</p>
          </div>
        ) : (
          <ol className="inspector-timeline-list">
            {filteredEvents.slice(0, 30).map((event) => {
              return (
                <li key={event.eventId} className="inspector-timeline-item">
                  <div className="inspector-timeline-dot" />
                  <div className="inspector-timeline-content">
                    <div className="inspector-timeline-header">
                      <strong>{event.type.replace(/_/g, ' ')}</strong>
                      <span className="inspector-timestamp">
                        {event.createdAt ? new Date(event.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : ''}
                      </span>
                    </div>
                    {event.payload && typeof event.payload === 'object' && Object.keys(event.payload).length > 0 && (
                      <pre className="inspector-timeline-payload">
                        {JSON.stringify(event.payload, null, 2)}
                      </pre>
                    )}
                  </div>
                </li>
              );
            })}
          </ol>
        )}
      </section>
    </div>
  );
}
