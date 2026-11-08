import { Layers } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { useSessionTokenUsage } from '@/shared/hooks/useSessionTokenUsage';
import { cn, formatTokenCount } from '@/shared/utils';

type ContextUsageSummaryProps = {
  /** The viewed chat session; the shared usage store is keyed by session id. */
  sessionId: string | null | undefined;
};

/**
 * Rendered by WorkspaceHeader beside the workspace tabs to show the selected
 * chat session's context-window statistics: used tokens, capacity, percentage,
 * and a fill bar.
 */
export default function ContextUsageSummary({ sessionId }: ContextUsageSummaryProps) {
  const { t } = useTranslation('chat');
  const usage = useSessionTokenUsage(sessionId);
  const used = usage?.used ?? null;
  const total = usage?.total ?? null;
  // Round rather than floor so a nearly-full window reads as 100% instead of 99%.
  const percent = used !== null && total ? Math.min(100, Math.round((used / total) * 100)) : null;
  // Amber and red keep a large context from looking as harmless as a fresh one.
  const barTone = percent !== null && percent >= 90
    ? 'bg-red-500'
    : percent !== null && percent >= 75
      ? 'bg-amber-500'
      : 'bg-primary';
  const percentTone = percent !== null && percent >= 90
    ? 'text-red-500'
    : percent !== null && percent >= 75
      ? 'text-amber-500'
      : 'text-foreground';

  const usedLabel = used === null ? null : formatTokenCount(used);
  const totalLabel = total === null ? null : formatTokenCount(total);
  const title = usedLabel === null
    ? t('contextUsage.titleUnknown')
    : totalLabel === null
      ? t('contextUsage.titleNoTotal', { used: usedLabel })
      : t('contextUsage.title', { used: usedLabel, total: totalLabel, percent });

  return (
    <span
      className="inline-flex shrink-0 items-center gap-1.5 rounded-md border border-border/60 bg-background/60 px-2 py-0.5 text-[11px] leading-tight"
      role="status"
      aria-label={t('contextUsage.ariaLabel')}
      title={title}
    >
      <Layers size={12} className="text-muted-foreground" aria-hidden="true" />
      {usedLabel === null ? (
        <span className="text-muted-foreground">{t('contextUsage.unknown')}</span>
      ) : (
        <span className="flex min-w-[84px] flex-col gap-0.5">
          <span className="flex items-baseline justify-between gap-1.5">
            <span className="tabular-nums text-muted-foreground">
              {totalLabel === null
                ? t('contextUsage.usedNoTotal', { used: usedLabel })
                : t('contextUsage.used', { used: usedLabel, total: totalLabel })}
            </span>
            {percent !== null && (
              <span className={cn('font-semibold tabular-nums', percentTone)}>
                {t('contextUsage.percent', { percent })}
              </span>
            )}
          </span>
          {percent !== null && (
            <span className="h-1 w-full overflow-hidden rounded-full bg-muted">
              <span
                className={cn('block h-full rounded-full transition-[width]', barTone)}
                style={{ width: `${percent}%` }}
              />
            </span>
          )}
        </span>
      )}
    </span>
  );
}
