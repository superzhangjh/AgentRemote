import { useCallback, useEffect, useRef, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import type { TFunction } from 'i18next';
import { useTranslation } from 'react-i18next';

import { api, readApiJson } from '@/shared/api';
import { Button } from '@/shared/ui';
import type {
  AccountQuotaResponse,
  CodexResetCredit,
  CodexResetCreditOutcome,
  ProviderQuotaWindow,
} from '@/shared/types';
import SettingsSection from '@/modules/settings/SettingsSection';

const OPENCODE_GO_WINDOW_LABEL_KEYS = {
  rolling: 'quota.opencodeGoRolling',
  weekly: 'quota.opencodeGoWeekly',
  monthly: 'quota.opencodeGoMonthly',
} as const;

const OPENCODE_GO_STATUS_KEYS = {
  credentials_unavailable: 'quota.opencodeGoCredentialsUnavailable',
  unauthorized: 'quota.opencodeGoUnauthorized',
  no_subscription: 'quota.opencodeGoNoSubscription',
  unavailable: 'quota.opencodeGoRequestUnavailable',
} as const;

/** Maps a reset-card redemption result to the message shown under the button. */
const RESET_CREDIT_OUTCOME_KEYS = {
  reset: 'quota.resetCreditOutcomeReset',
  nothingToReset: 'quota.resetCreditOutcomeNothingToReset',
  noCredit: 'quota.resetCreditOutcomeNoCredit',
  alreadyRedeemed: 'quota.resetCreditOutcomeAlreadyRedeemed',
} as const;

function formatWindowDuration(minutes: number | null, t: TFunction<'settings'>): string {
  if (minutes === null) return t('quota.window');
  if (minutes % 1440 === 0) return t('quota.days', { count: minutes / 1440 });
  if (minutes % 60 === 0) return t('quota.hours', { count: minutes / 60 });
  return t('quota.minutes', { count: minutes });
}

function QuotaWindowRow({ window, t, label }: { window: ProviderQuotaWindow; t: TFunction<'settings'>; label?: string }) {
  const usedPercent = Math.round(Math.max(0, Math.min(100, window.usedPercent)));
  const remainingPercent = 100 - usedPercent;
  const resetTime = window.resetsAt === null
    ? null
    : new Date(window.resetsAt * 1000).toLocaleString();

  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between gap-3 text-sm">
        <span className="text-muted-foreground">{label ?? formatWindowDuration(window.windowDurationMins, t)}</span>
        <span className="text-foreground">
          {t('quota.usedAndRemainingPercent', { used: usedPercent, remaining: remainingPercent })}
        </span>
      </div>
      <div
        className="h-2 overflow-hidden rounded-full bg-muted"
        role="progressbar"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={remainingPercent}
        aria-label={t('quota.usedAndRemainingPercent', { used: usedPercent, remaining: remainingPercent })}
      >
        <div className="h-full rounded-full bg-primary transition-[width]" style={{ width: `${remainingPercent}%` }} />
      </div>
      {resetTime && <p className="text-xs text-muted-foreground">{t('quota.resetsAt', { time: resetTime })}</p>}
    </div>
  );
}

/**
 * Builds the idempotency key for one reset-card attempt.
 *
 * `crypto.randomUUID` needs a secure context, but the phone reaches CloudCLI
 * over plain HTTP on the LAN or Tailscale, so fall back to time plus randomness.
 */
function createResetCreditIdempotencyKey(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}-${Math.random().toString(36).slice(2)}`;
}

/** Formats one reset card's expiry, or a fallback when the backend omits it. */
function formatResetCreditExpiry(credit: CodexResetCredit, t: TFunction<'settings'>): string | null {
  if (credit.expiresAt === null) return null;
  return t('quota.resetCreditExpiresAt', { time: new Date(credit.expiresAt * 1000).toLocaleString() });
}

/**
 * Codex reset cards with a redeem control.
 *
 * The backend picks the next available card when a specific one is not named,
 * so a single confirm-then-use button covers the common case while the detail
 * rows explain what is on the account.
 */
function CodexResetCreditsBlock({
  availableCount,
  credits,
  t,
  consuming,
  message,
  confirming,
  onStartConfirm,
  onCancelConfirm,
  onConfirm,
}: {
  availableCount: number;
  credits: CodexResetCredit[] | null;
  t: TFunction<'settings'>;
  consuming: boolean;
  message: { tone: 'success' | 'error'; text: string } | null;
  confirming: boolean;
  onStartConfirm: () => void;
  onCancelConfirm: () => void;
  onConfirm: () => void;
}) {
  return (
    <div className="mt-5 space-y-3 border-t border-border pt-4">
      <div className="flex items-center justify-between gap-3">
        <h5 className="text-sm font-medium text-foreground">{t('quota.resetCreditsTitle')}</h5>
        <span className="rounded-full bg-muted px-2.5 py-1 text-xs text-muted-foreground">
          {t('quota.resetCreditsAvailable', { count: availableCount })}
        </span>
      </div>
      <p className="text-xs text-muted-foreground">{t('quota.resetCreditsDescription')}</p>

      {credits && credits.length > 0 && (
        <ul className="space-y-1.5">
          {credits.map((credit) => {
            const expiry = formatResetCreditExpiry(credit, t);
            return (
              <li key={credit.id} className="flex items-center justify-between gap-3 text-xs">
                <span className="min-w-0 truncate text-foreground">
                  {credit.title ?? t('quota.resetCreditUntitled')}
                </span>
                <span className="shrink-0 text-muted-foreground">
                  {expiry ?? t('quota.resetCreditNoExpiry')}
                </span>
              </li>
            );
          })}
        </ul>
      )}

      {availableCount > 0 && (
        <div className="flex flex-wrap items-center gap-2">
          {confirming ? (
            <>
              <Button size="sm" variant="destructive" onClick={onConfirm} disabled={consuming}>
                {consuming ? t('quota.resetCreditsUsing') : t('quota.resetCreditsConfirm')}
              </Button>
              <Button size="sm" variant="ghost" onClick={onCancelConfirm} disabled={consuming}>
                {t('quota.resetCreditsCancel')}
              </Button>
            </>
          ) : (
            <Button size="sm" variant="outline" onClick={onStartConfirm}>
              {t('quota.resetCreditsUse')}
            </Button>
          )}
        </div>
      )}

      {message && (
        <p className={message.tone === 'success' ? 'text-xs text-emerald-600 dark:text-emerald-400' : 'text-xs text-destructive'}>
          {message.text}
        </p>
      )}
    </div>
  );
}

/** Rendered by Settings to show account quota data reported by connected agents. */
export default function ModelQuotaTab() {
  const { t } = useTranslation('settings');
  // Keeps the latest server snapshot so the cards can render provider windows and connection state.
  const [quota, setQuota] = useState<AccountQuotaResponse | null>(null);
  // Distinguishes the initial request and manual refresh from the empty state.
  const [loading, setLoading] = useState(true);
  // Retains request failures for a visible retry hint.
  const [error, setError] = useState<string | null>(null);
  // True while a reset-card redemption is in flight, so the button cannot double-fire.
  const [consuming, setConsuming] = useState(false);
  // The last redemption result shown under the reset-card button, if any.
  const [consumeMessage, setConsumeMessage] = useState<{ tone: 'success' | 'error'; text: string } | null>(null);
  // Whether the user has asked to use a card and still needs to confirm it.
  const [confirmingReset, setConfirmingReset] = useState(false);
  // Idempotency key for the in-progress redemption attempt. Kept across a
  // failed request so a retry cannot spend a second card, and cleared once the
  // attempt definitively succeeds or is cancelled.
  const attemptKeyRef = useRef<string | null>(null);

  const loadQuota = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const response = await readApiJson<{ data: AccountQuotaResponse }>(await api.providers.accountQuota());
      setQuota(response.data);
    } catch (requestError) {
      setError(requestError instanceof Error ? requestError.message : t('quota.loadFailed'));
    } finally {
      setLoading(false);
    }
  }, [t]);

  useEffect(() => {
    void loadQuota();
  }, [loadQuota]);

  const redeemResetCredit = useCallback(async () => {
    setConsuming(true);
    setConsumeMessage(null);
    try {
      const idempotencyKey = attemptKeyRef.current ?? createResetCreditIdempotencyKey();
      attemptKeyRef.current = idempotencyKey;
      const response = await readApiJson<{ data: { outcome: CodexResetCreditOutcome } }>(
        await api.providers.consumeCodexResetCredit({ idempotencyKey }),
      );
      attemptKeyRef.current = null;
      setConfirmingReset(false);
      setConsumeMessage({
        tone: response.data.outcome === 'reset' ? 'success' : 'error',
        text: t(RESET_CREDIT_OUTCOME_KEYS[response.data.outcome]),
      });
      // The redeemed card changes the available count and may lift the limit,
      // so re-read rather than guessing the new state locally.
      await loadQuota();
    } catch (requestError) {
      setConsumeMessage({
        tone: 'error',
        text: requestError instanceof Error ? requestError.message : t('quota.resetCreditsFailed'),
      });
    } finally {
      setConsuming(false);
    }
  }, [loadQuota, t]);

  const resetCredits = quota?.codex.resetCredits ?? null;

  return (
    <SettingsSection title={t('quota.title')} description={t('quota.description')}>
      <div className="flex justify-end">
        <Button variant="outline" size="sm" onClick={() => void loadQuota()} disabled={loading}>
          <RefreshCw className={`mr-2 h-4 w-4 ${loading ? 'animate-spin' : ''}`} />
          {t('quota.refresh')}
        </Button>
      </div>

      <div className="grid gap-4 lg:grid-cols-2">
        <section className="rounded-xl border border-border bg-card p-4">
          <div className="mb-4 flex items-center justify-between gap-3">
            <h4 className="font-medium text-foreground">Codex</h4>
            {quota?.codex.planType && (
              <span className="rounded-full bg-muted px-2.5 py-1 text-xs text-muted-foreground">
                {quota.codex.planType}
              </span>
            )}
          </div>
          {loading && !quota ? (
            <p className="text-sm text-muted-foreground">{t('quota.loading')}</p>
          ) : error ? (
            <p className="text-sm text-destructive">{error}</p>
          ) : (
            <>
              {!quota?.codex.available ? (
                <p className="text-sm text-muted-foreground">{t('quota.codexUnavailable')}</p>
              ) : quota.codex.limits.length === 0 ? (
                <p className="text-sm text-muted-foreground">{t('quota.noLimits')}</p>
              ) : (
                <div className="space-y-5">
                  {quota.codex.limits.map((limit) => (
                    <div key={limit.id} className="space-y-3">
                      {quota.codex.limits.length > 1 && (
                        <h5 className="text-sm font-medium text-foreground">{limit.name}</h5>
                      )}
                      {limit.primary && <QuotaWindowRow window={limit.primary} t={t} />}
                      {limit.secondary && <QuotaWindowRow window={limit.secondary} t={t} />}
                    </div>
                  ))}
                </div>
              )}

              {resetCredits && (
                <CodexResetCreditsBlock
                  availableCount={resetCredits.availableCount}
                  credits={resetCredits.credits}
                  t={t}
                  consuming={consuming}
                  message={consumeMessage}
                  confirming={confirmingReset}
                  onStartConfirm={() => {
                    setConsumeMessage(null);
                    // Each confirmed attempt starts with a fresh key; a retry
                    // after a failed request reuses it so no second card is spent.
                    attemptKeyRef.current = createResetCreditIdempotencyKey();
                    setConfirmingReset(true);
                  }}
                  onCancelConfirm={() => {
                    attemptKeyRef.current = null;
                    setConfirmingReset(false);
                  }}
                  onConfirm={() => void redeemResetCredit()}
                />
              )}
            </>
          )}
        </section>

        <section className="rounded-xl border border-border bg-card p-4">
          <h4 className="mb-3 font-medium text-foreground">OpenCode</h4>
          {loading && !quota ? (
            // The first snapshot carries the connection state, so claiming the
            // account is disconnected before it arrives would look like a
            // failed quota read on a slow host.
            <p className="text-sm text-muted-foreground">{t('quota.loading')}</p>
          ) : error ? (
            <p className="text-sm text-destructive">{error}</p>
          ) : (
            <>
              {quota?.opencode.connected ? (
                <p className="mb-2 text-sm text-foreground">
                  {t('quota.opencodeConnected', { providers: quota.opencode.providers.join(', ') })}
                </p>
              ) : (
                <p className="mb-2 text-sm text-muted-foreground">{t('quota.opencodeDisconnected')}</p>
              )}
              <p className="text-sm text-muted-foreground">{t('quota.opencodeDescription')}</p>
              {quota?.opencode.connected && (
                <div className="mt-4 space-y-4">
                  {!quota.opencode.providers.includes('opencode-go') ? (
                    <p className="text-sm text-muted-foreground">{t('quota.opencodeGoNotConnected')}</p>
                  ) : quota.opencode.goAccounts.length === 0 ? (
                    <p className="text-sm text-muted-foreground">{t('quota.opencodeGoUnavailable')}</p>
                  ) : quota.opencode.goAccounts.map((account, index) => (
                    <div key={`${account.label}-${index}`} className="space-y-3 border-t border-border pt-4">
                      <h5 className="text-sm font-medium text-foreground">{account.label}</h5>
                      {account.status === 'available' ? (
                        account.windows.map((window) => (
                          <QuotaWindowRow
                            key={window.id}
                            window={{ usedPercent: window.usedPercent, windowDurationMins: null, resetsAt: window.resetsAt }}
                            label={t(OPENCODE_GO_WINDOW_LABEL_KEYS[window.id])}
                            t={t}
                          />
                        ))
                      ) : (
                        <p className="text-sm text-muted-foreground">
                          {t(OPENCODE_GO_STATUS_KEYS[account.status])}
                        </p>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </>
          )}
        </section>
      </div>
    </SettingsSection>
  );
}
