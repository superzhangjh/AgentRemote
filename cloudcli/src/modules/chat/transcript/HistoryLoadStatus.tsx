import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Loader2 } from 'lucide-react';

type HistoryLoadStatusProps = {
  loading: boolean;
  error?: string | null;
  hasMore: boolean;
  onRetry: () => void;
  onLoadMore: () => void;
};

/** Used by chat's transcript pane to keep history requests visible above the composer. */
export function HistoryLoadStatus({ loading, error, hasMore, onRetry, onLoadMore }: HistoryLoadStatusProps) {
  const { t } = useTranslation('chat');
  // Explain a slow request without treating an unfinished request as a failure.
  const [isSlow, setIsSlow] = useState(false);
  useEffect(() => {
    setIsSlow(false);
    if (!loading) return;
    const timer = window.setTimeout(() => setIsSlow(true), 8000);
    return () => window.clearTimeout(timer);
  }, [loading]);

  if (!loading && !error && !hasMore) return null;
  return (
    <div className="shrink-0 bg-background px-4 py-2 text-center text-xs text-muted-foreground" aria-busy={loading}>
      {loading ? (
        <div role="status" className="flex items-center justify-center gap-2">
          <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin motion-reduce:animate-none" aria-hidden="true" />
          <span>{isSlow
            ? t('session.historySlow', { defaultValue: '历史消息仍在加载，网络较慢，请稍候…' })
            : t('session.historyLoading', { defaultValue: '正在加载历史消息…' })}</span>
        </div>
      ) : error ? (
        <div role="alert" className="flex flex-wrap items-center justify-center gap-x-3 gap-y-1">
          <span>{t('session.historyFailed', { defaultValue: '历史消息加载失败，请检查网络后重试' })}</span>
          <button type="button" onClick={onRetry} className="min-h-9 rounded-md px-2 text-primary hover:bg-muted focus-visible:outline focus-visible:outline-2">
            {t('session.historyRetry', { defaultValue: '重试' })}
          </button>
        </div>
      ) : (
        <button type="button" onClick={onLoadMore} className="min-h-9 rounded-md px-3 text-primary hover:bg-muted focus-visible:outline focus-visible:outline-2">
          {t('session.historyMore', { defaultValue: '加载更早的消息' })}
        </button>
      )}
    </div>
  );
}
