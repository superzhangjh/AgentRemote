import { useEffect, useState } from 'react';

import { api, readApiJson } from '@/shared/api';
import type { TaskRoleDetail, TaskRoleTemplate } from '@/shared/types';

const QUOTA_STATE_LABELS = { ready: '额度充足', tired: '额度偏低', exhausted: '额度已耗尽', unknown: '额度未知' };

/** Used by the unified role settings page to display actual shared quota and per-project token usage. */
export function RoleDetail({ role }: { role: TaskRoleTemplate }) {
  // Usage is loaded only for the opened role; unknown provider data is never estimated.
  const [detail, setDetail] = useState<TaskRoleDetail | null>(null);
  // A failed detail read can be retried without losing the selected role.
  const [error, setError] = useState<string | null>(null);
  // Retry refreshes the same server-owned role metrics.
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let cancelled = false;
    setError(null);
    void api.tasks.roleDetail(role.roleId).then(readApiJson<{ data: TaskRoleDetail }>).then((result) => { if (!cancelled) setDetail(result.data); }).catch((caught: unknown) => { if (!cancelled) setError(caught instanceof Error ? caught.message : String(caught)); });
    return () => { cancelled = true; };
  }, [role.roleId, attempt]);
  const recovery = detail?.quota.recoveryAt ?? detail?.quota.resetsAt;
  return <>
    {error && <div className="office-error" role="alert">{error}<button onClick={() => setAttempt((value) => value + 1)}>重试角色详情</button></div>}
    {!detail && !error && <p role="status">正在读取角色用量…</p>}
    {detail && <>
      <section className="office-role-usage-summary" data-state={detail.quota.state} aria-label="角色额度概况">
        <div className="office-role-usage-heading"><strong>当前额度</strong><span>{QUOTA_STATE_LABELS[detail.quota.state]}</span></div>
        {detail.quota.fatiguePercent !== null && <small className="office-role-usage-source">来源：{detail.quota.source === 'api_key' ? 'API Key 配置' : '电脑账号（本机登录）'}</small>}
        {detail.quota.fatiguePercent !== null && <div className="office-role-usage-meter"><div><strong>{Math.round(detail.quota.fatiguePercent)}%</strong><span>已使用</span></div><progress aria-label={`额度已使用 ${Math.round(detail.quota.fatiguePercent)}%`} max={100} value={detail.quota.fatiguePercent} /></div>}
        <div className="office-role-usage-recovery"><small>预计恢复</small><strong>{recovery ? new Date(recovery < 1e12 ? recovery * 1000 : recovery).toLocaleString() : '暂未提供恢复时间'}</strong></div>
      </section>
      <dl className="office-facts"><dt>累计用量</dt><dd>{detail.totalTokensUsed.toLocaleString()} tokens{detail.usageUnknown ? ' · 部分用量未知' : ''}</dd><dt>参与项目</dt><dd>{detail.projects.length} 个 · {detail.projects.reduce((sum, project) => sum + project.taskIds.length, 0)} 个任务</dd></dl>
      <h3>项目用量</h3>
      {detail.projects.length ? detail.projects.map((project) => <article className="office-role-project" key={project.projectId ?? project.projectPath ?? project.projectName}><strong>{project.projectName ?? project.projectPath ?? '未命名项目'}</strong><small>{project.taskIds.length} 个任务 · {project.tokensUsed.toLocaleString()} tokens{project.usageUnknown ? ' · 部分未知' : ''}</small></article>) : <p className="office-muted">这个角色尚未参与项目。</p>}
    </>}
  </>;
}
