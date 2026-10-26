import { useTranslation } from 'react-i18next';
import { AlertTriangle, XIcon } from 'lucide-react';

import type { QuotaWarning } from '@/shared/types';
import { formatUsageLimitText } from '@/modules/chat/utils/chatFormatting';

type QuotaExhaustedBannerProps = {
  warning: QuotaWarning;
  onDismiss: () => void;
};

/**
 * Rendered by the chat composer above its input when the active provider has no
 * quota left, so the reason a send is failing is visible where the user is
 * about to type instead of only inside the transcript.
 */
export default function QuotaExhaustedBanner({ warning, onDismiss }: QuotaExhaustedBannerProps) {
  const { t } = useTranslation('chat');

  const providerName = t(`messageTypes.${warning.provider}`, { defaultValue: warning.provider });
  const resetTime = warning.resetsAt ? new Date(warning.resetsAt).toLocaleString() : null;

  const detail = warning.source === 'account'
    ? resetTime
      ? t('quotaWarning.accountReset', { time: resetTime })
      : t('quotaWarning.accountDetail')
    : resetTime
      ? t('quotaWarning.messageReset', { time: resetTime })
      : t('quotaWarning.messageDetail');

  return (
    <div
      role="status"
      className="mx-auto mb-2 flex max-w-[54.25rem] items-start gap-2 rounded-xl border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-foreground"
    >
      <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-destructive" />
      <div className="min-w-0 flex-1">
        <p className="font-medium">{t('quotaWarning.title', { provider: providerName })}</p>
        <p className="mt-0.5 break-words text-muted-foreground">{detail}</p>
        {warning.source === 'message' && warning.message && (
          <p className="mt-1 line-clamp-2 break-words text-[11px] text-muted-foreground/80">
            {formatUsageLimitText(warning.message)}
          </p>
        )}
      </div>
      <button
        type="button"
        onClick={onDismiss}
        aria-label={t('quotaWarning.dismiss')}
        title={t('quotaWarning.dismiss')}
        className="shrink-0 rounded-md p-1 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
      >
        <XIcon className="h-3.5 w-3.5" />
      </button>
    </div>
  );
}
