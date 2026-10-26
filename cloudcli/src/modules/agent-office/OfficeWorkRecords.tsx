import { useCallback, useEffect, useState } from 'react';

import { Dialog, DialogContent, DialogTitle } from '@/shared/ui';
import { api, readApiJson } from '@/shared/api';
import { agentKindFor } from '@/modules/agent-office/modals/AgentIcon';
import { getAgentDisplayName } from '@/shared/utils';
import type { OfficeMemorySettings, WorkRecordTagView, WorkRecordView } from '@/shared/types';

/** Parsed from the persisted `文件` collection in each record; show only the paths. */
function recordFileCount(files: string | null) {
  if (!files?.trim()) return 0;
  return files.split('\n').filter((line) => line.trim()).length;
}

/**
 * The 员工工作志 drawer: tag-filtered records, their tag manuals, and the
 * Obsidian/ai-memory configuration row. Data is read when the drawer opens so
 * idle tasks stay on the cheap snapshot polling alone.
 */
export function OfficeWorkRecords({ taskId, open, onClose, onQuoteTag, onOpenTask }: { taskId?: string | null; open: boolean; onClose: () => void; onQuoteTag: (tag: string) => void; onOpenTask?: (taskId: string) => void }) {
  // Work records are read once per drawer opening so that the task page can use the snapshot polling alone.
  const [records, setRecords] = useState<WorkRecordView[]>([]);
  const [tags, setTags] = useState<WorkRecordTagView[]>([]);
  const [settings, setSettings] = useState<OfficeMemorySettings | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  // One tag acts as the manual filter at a time; null shows the whole record stream.
  const [filter, setFilter] = useState<string | null>(null);
  // The vault path draft starts from the effective setting each time it is read.
  const [vaultDraft, setVaultDraft] = useState('');
  const [savingVault, setSavingVault] = useState(false);

  const read = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [recordsResult, tagsResult, settingsResult] = await Promise.all([
        api.tasks.workRecords({ taskId: taskId ?? undefined, limit: 100 }).then(readApiJson<{ data: { records: WorkRecordView[] } }>),
        api.tasks.workRecordTags({ taskId: taskId ?? undefined }).then(readApiJson<{ data: { tags: WorkRecordTagView[] } }>),
        api.tasks.memorySettings().then(readApiJson<{ data: OfficeMemorySettings }>),
      ]);
      setRecords(recordsResult.data.records);
      setTags(tagsResult.data.tags);
      setSettings(settingsResult.data);
      setVaultDraft(settingsResult.data.vaultConfigured ? settingsResult.data.vaultPath ?? '' : '');
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setLoading(false);
    }
  }, [taskId]);

  useEffect(() => {
    if (open) void read();
  }, [open, read]);

  const saveVaultPath = async () => {
    setSavingVault(true);
    setError(null);
    try {
      const result = await readApiJson<{ data: OfficeMemorySettings }>(await api.tasks.updateMemorySettings({ vaultPath: vaultDraft.trim() || null }));
      setSettings(result.data);
      // A reconfigured vault changes note mirroring; refresh the record list next time it is opened.
      setTags(await api.tasks.workRecordTags({ taskId: taskId ?? undefined }).then(readApiJson<{ data: { tags: WorkRecordTagView[] } }>).then((body) => body.data.tags));
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setSavingVault(false);
    }
  };

  const visibleRecords = filter ? records.filter((record) => record.tags.includes(filter)) : records;

  return <Dialog open={open} onOpenChange={(next) => { if (!next) onClose(); }}>
    <DialogContent className="office-records-drawer office-root" aria-labelledby="office-records-title">
      <header className="office-records-header">
        <div><DialogTitle id="office-records-title" className="not-sr-only">员工工作志</DialogTitle><small>交付自动归档 · 标签沉淀为技术手册</small></div>
        <button aria-label="关闭工作志" onClick={onClose}>×</button>
      </header>
      <div className="office-records-body">
        {error && <div className="office-alert" role="alert">{error}</div>}
        {loading && <p className="office-empty" role="status">正在加载工作志…</p>}
        {!loading && <>
          <section className="office-records-memory" aria-label="记忆库设置">
            <h3>Obsidian 库</h3>
            <div className="office-records-memory-row">
              <input aria-label="Obsidian 库路径" value={vaultDraft} placeholder={settings?.vaultPath ?? '留空使用默认路径 ~/.cloudcli/obsidian-vault'} maxLength={500} onChange={(event) => setVaultDraft(event.target.value)} />
              <button type="button" className="primary" disabled={savingVault} onClick={() => { void saveVaultPath(); }}>{savingVault ? '保存中…' : '保存'}</button>
            </div>
            <small className="office-muted">{settings
              ? `${settings.vaultConfigured ? '已配置 Obsidian 库' : '使用默认库路径'}${settings.vaultWritable ? '' : ' · 路径暂不可写'}${settings.aiMemory.serverUrl ? ` · ai-memory ${settings.aiMemory.reachable ? '已连接' : '未连接（自动降级为仅本机库）'}` : ''}`
              : '尚未读取配置。'}</small>
          </section>
          {tags.length > 0 && <div className="office-records-tags" aria-label="标签">
            <button type="button" className={`office-records-tag ${filter === null ? 'active' : ''}`} aria-pressed={filter === null} onClick={() => setFilter(null)}>全部 · {records.length}</button>
            {tags.map((entry) => <span key={entry.tag} className={`office-records-tag ${filter === entry.tag ? 'active' : ''}`}>
              <button type="button" aria-pressed={filter === entry.tag} onClick={() => setFilter(filter === entry.tag ? null : entry.tag)}>{entry.tag} · {entry.count}</button>
              <button type="button" className="office-records-tag-quote" aria-label={`引用 ${entry.tag} 方案到输入框`} onClick={() => onQuoteTag(entry.tag)}>引用</button>
            </span>)}
          </div>}
          {!visibleRecords.length && <div className="office-empty"><h2>还没有工作志</h2><p>员工交付后，系统会自动按标签归档本组的执行记录，沉淀为可复用的技术方案。</p></div>}
          <div className="office-records-list">
            {visibleRecords.map((record) => <article key={record.recordId} className="office-record-card">
              <header><strong>{record.title}</strong><time dateTime={record.createdAt}>{new Date(record.createdAt).toLocaleString()}</time></header>
              <p className="office-record-meta">
                {record.employeeName && <span>{record.employeeName}</span>}
                {record.provider && <span>{getAgentDisplayName(agentKindFor({ provider: record.provider }))}</span>}
                {recordFileCount(record.files) > 0 && <span>{recordFileCount(record.files)} 个改动文件</span>}
                {record.taskId && onOpenTask && record.taskId !== taskId && <button type="button" onClick={() => onOpenTask(record.taskId)}>查看任务</button>}
              </p>
              {record.summary && <details><summary>执行摘要</summary><p>{record.summary}</p></details>}
              {record.files && <details><summary>改动文件</summary><pre>{record.files}</pre></details>}
              {record.tests && <details><summary>验证结果</summary><pre>{record.tests}</pre></details>}
              {record.tags.length > 0 && <div className="office-record-tags">{record.tags.map((tag) => <button type="button" key={tag} onClick={() => setFilter(tag)}>#{tag}</button>)}</div>}
              {record.vaultPath && <p className="office-record-vault" title={record.vaultPath}>笔记：{record.vaultPath}</p>}
            </article>)}
          </div>
        </>}
      </div>
    </DialogContent>
  </Dialog>;
}
