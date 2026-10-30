import { useCallback, useEffect, useState } from 'react';
import { AlertCircle, BookOpen, ExternalLink, FolderGit2, Hash, LoaderCircle, Quote, Sparkles } from 'lucide-react';

import { Markdown } from '@/modules/chat';
import { api, readApiJson } from '@/shared/api';
import type { OfficeMemorySettings, WorkRecordTagView, WorkRecordView } from '@/shared/types';

export type InspectorRecordsTabProps = {
  taskId?: string | null;
  projectPath?: string | null;
  onQuoteTag?: (tag: string) => void;
  onOpenTask?: (taskId: string) => void;
};

export function InspectorRecordsTab({
  taskId,
  projectPath,
  onQuoteTag,
  onOpenTask,
}: InspectorRecordsTabProps) {
  const [records, setRecords] = useState<WorkRecordView[]>([]);
  const [tags, setTags] = useState<WorkRecordTagView[]>([]);
  const [settings, setSettings] = useState<OfficeMemorySettings | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [activeTag, setActiveTag] = useState<string | null>(null);
  const [expandedRecordId, setExpandedRecordId] = useState<string | null>(null);

  const loadData = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [recordsResult, tagsResult, settingsResult] = await Promise.all([
        api.tasks
          .workRecords({ taskId: taskId ?? undefined, projectPath: projectPath ?? undefined, limit: 50 })
          .then(readApiJson<{ data: { records: WorkRecordView[] } }>),
        api.tasks
          .workRecordTags({ taskId: taskId ?? undefined, projectPath: projectPath ?? undefined })
          .then(readApiJson<{ data: { tags: WorkRecordTagView[] } }>),
        api.tasks.memorySettings().then(readApiJson<{ data: OfficeMemorySettings }>),
      ]);
      setRecords(recordsResult.data.records);
      setTags(tagsResult.data.tags);
      setSettings(settingsResult.data);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [taskId, projectPath]);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  const visibleRecords = activeTag
    ? records.filter((r) => r.tags.includes(activeTag))
    : records;

  return (
    <div className="inspector-records-tab" aria-label="知识与工作志面板">
      {/* 本地工作记忆库信息 */}
      <section className="inspector-vault-summary">
        <FolderGit2 size={15} />
        <div className="inspector-vault-text">
          <span>Obsidian 本地工作记忆</span>
          <small>{settings?.vaultConfigured ? '已配置自定义存储库' : '默认存储于 ~/.cloudcli/obsidian-vault'}</small>
        </div>
      </section>

      {/* 标签云选择 */}
      {tags.length > 0 && (
        <section className="inspector-tags-cloud">
          <div className="inspector-section-heading">
            <div className="inspector-heading-left">
              <Hash size={14} />
              <strong>经验标签</strong>
            </div>
            {activeTag && (
              <button
                type="button"
                className="inspector-clear-tag-btn"
                onClick={() => setActiveTag(null)}
              >
                清除筛选
              </button>
            )}
          </div>
          <div className="inspector-tag-pill-list">
            <button
              type="button"
              className={`inspector-tag-pill ${activeTag === null ? 'is-active' : ''}`}
              onClick={() => setActiveTag(null)}
            >
              全部 ({records.length})
            </button>
            {tags.map((tag) => (
              <button
                type="button"
                key={tag.tag}
                className={`inspector-tag-pill ${activeTag === tag.tag ? 'is-active' : ''}`}
                onClick={() => setActiveTag(activeTag === tag.tag ? null : tag.tag)}
              >
                #{tag.tag} ({tag.count})
              </button>
            ))}
          </div>
        </section>
      )}

      {loading && (
        <div className="inspector-loading-box">
          <LoaderCircle size={20} className="office-composer-spin" />
          <span>正在检索沉淀的工作记录与技术手册...</span>
        </div>
      )}

      {error && (
        <div className="inspector-alert inspector-alert-error" role="alert">
          <AlertCircle size={15} />
          <span>加载工作记录失败: {error}</span>
          <button type="button" onClick={() => void loadData()}>
            重试
          </button>
        </div>
      )}

      {!loading && !error && visibleRecords.length === 0 && (
        <div className="inspector-empty-card">
          <BookOpen size={22} />
          <p>当前项目暂无归档的工作记录。</p>
          <small>当 Agent 交付并验收后，技术结论与改动将自动沉淀为可持续检索的手册条目。</small>
        </div>
      )}

      {!loading && !error && visibleRecords.length > 0 && (
        <div className="inspector-records-list">
          {visibleRecords.map((record) => {
            const isExpanded = expandedRecordId === record.recordId;
            return (
              <article key={record.recordId} className="inspector-record-card">
                <div
                  className="inspector-record-header"
                  onClick={() => setExpandedRecordId(isExpanded ? null : record.recordId)}
                  role="button"
                  tabIndex={0}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      setExpandedRecordId(isExpanded ? null : record.recordId);
                    }
                  }}
                >
                  <div className="inspector-record-title-row">
                    <strong>{record.title}</strong>
                    <span className="inspector-timestamp">
                      {record.createdAt ? new Date(record.createdAt).toLocaleDateString([], { month: 'numeric', day: 'numeric' }) : ''}
                    </span>
                  </div>
                  <div className="inspector-record-meta">
                    <span>{record.employeeName ?? 'Agent'}</span>
                    {record.tags && record.tags.length > 0 && (
                      <span className="inspector-record-tags">
                        {record.tags.map((t) => (
                          <span key={t} className="inspector-mini-tag">
                            #{t}
                          </span>
                        ))}
                      </span>
                    )}
                  </div>
                </div>

                {record.summary && !isExpanded && (
                  <p className="inspector-record-snippet">
                    {record.summary.slice(0, 100)}...
                  </p>
                )}

                {isExpanded && (
                  <div className="inspector-record-details">
                    {record.summary && (
                      <div className="inspector-record-markdown">
                        <Markdown>{record.summary}</Markdown>
                      </div>
                    )}
                    {record.files && (
                      <div className="inspector-record-sub">
                        <small>改动文件:</small>
                        <pre>{record.files}</pre>
                      </div>
                    )}
                    {record.tests && (
                      <div className="inspector-record-sub">
                        <small>验证结果:</small>
                        <pre>{record.tests}</pre>
                      </div>
                    )}
                  </div>
                )}

                <div className="inspector-record-actions">
                  {onQuoteTag && record.tags && record.tags.length > 0 && (
                    <button
                      type="button"
                      className="inspector-action-btn"
                      onClick={() => onQuoteTag(record.tags[0])}
                      title="引用此方案到对话输入框"
                    >
                      <Quote size={12} />
                      <span>引用 #{record.tags[0]}</span>
                    </button>
                  )}
                  {onOpenTask && record.taskId && (
                    <button
                      type="button"
                      className="inspector-action-btn"
                      onClick={() => onOpenTask(record.taskId)}
                      title="打开关联对话"
                    >
                      <ExternalLink size={12} />
                      <span>查看对话</span>
                    </button>
                  )}
                </div>
              </article>
            );
          })}
        </div>
      )}
    </div>
  );
}
