import { Gauge } from 'lucide-react';

import { useSessionTokenUsage } from '@/shared/hooks/useSessionTokenUsage';

/** Used by office and direct chat headers to display the shared live context budget. */
export function SessionTokenSummary({ sessionId }: { sessionId: string | null | undefined }) {
  const usage = useSessionTokenUsage(sessionId);
  const remaining = usage?.total ? Math.max(0, usage.total - usage.used) : null;
  return <span className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-border/60 px-2 py-1 text-xs text-muted-foreground" role="status" aria-label="剩余上下文 token" title={usage ? `已使用 ${usage.used.toLocaleString()}${usage.total ? ` / ${usage.total.toLocaleString()}` : ''} tokens · 上下文容量，账户额度在角色详情查看` : '等待服务提供上下文用量'}>
    <Gauge size={14} aria-hidden="true" />
    {remaining === null ? usage ? `已用 ${usage.used.toLocaleString()} tokens` : '剩余 token 未知' : `剩余 ${remaining.toLocaleString()} tokens`}
  </span>;
}
