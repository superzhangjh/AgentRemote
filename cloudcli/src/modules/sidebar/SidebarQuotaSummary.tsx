import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { AlertTriangle, Gauge, RefreshCw } from 'lucide-react';

import { api, readApiJson } from '@/shared/api';
import { PopoverMenuHeading, PopoverMenuSurface } from '@/shared/ui';
import { cn } from '@/shared/utils';
import { usePopoverMenuAnchor } from '@/shared/hooks/usePopoverMenuAnchor';
import { readSelectedProvider } from '@/shared/selectedProvider';
import { subscribeToUserPreferences } from '@/shared/userSettings';
import type { AccountQuotaResponse, LLMProvider } from '@/shared/types';

type DisplayWindow = {
  label: string;
  usedPercent: number;
  resetsAt: number | null;
  /** Window length in minutes; the shortest window is the one the pill shows. */
  durationMinutes: number;
  account?: string;
};

/** One quota window ready for the pill and the detail modal. */
type QuotaDisplayItem = {
  key: string;
  label: string;
  account?: string;
  usedPercent: number;
  remainingPercent: number;
  /** Epoch seconds, matching the quota endpoint. */
  resetsAt: number | null;
  /** Window length in minutes; the shortest wins a tie for the pill. */
  durationMinutes: number;
  /** Fill colour for the mini bar, chosen from how much is left. */
  toneClassName: string;
  /** Matching text colour for the quota glyph, chosen from how much is left. */
  toneTextClassName: string;
};

/** The last snapshot read for one agent, and whether its newest refresh failed. */
type ProviderQuotaEntry = {
  data: AccountQuotaResponse | null;
  stale: boolean;
};

/** Agents whose account exposes a quota endpoint; the others show no pill. */
const QUOTA_PROVIDERS: LLMProvider[] = ['codex', 'opencode'];

/**
 * A silent refresh that has not answered by now gives up and flips the pill.
 * The server reads Codex and every OpenCode account in one request, which can
 * take >10s on a cold cache or over a LAN, so the budget leaves room for it.
 */
const QUOTA_REQUEST_TIMEOUT_MS = 15_000;

/**
 * Window lengths for OpenCode Go, which reports only an id. Rolling is the
 * shortest window, so it is the one the compact pill surfaces.
 */
const OPENCODE_WINDOW_MINUTES: Record<'rolling' | 'weekly' | 'monthly', number> = {
  rolling: 5 * 60,
  weekly: 7 * 24 * 60,
  monthly: 30 * 24 * 60,
};

function isQuotaProvider(provider: LLMProvider): boolean {
  return QUOTA_PROVIDERS.includes(provider);
}

function providerLabel(provider: LLMProvider): string {
  if (provider === 'opencode') return 'OpenCode';
  if (provider === 'codex') return 'Codex';
  if (provider === 'cursor') return 'Cursor';
  return 'Claude';
}

function formatWindowDuration(minutes: number | null, t: (key: string, options?: Record<string, unknown>) => string): string {
  if (minutes === null) return t('agentSelector.quotaWindow');
  if (minutes % 1440 === 0) return t('agentSelector.quotaDays', { count: minutes / 1440 });
  if (minutes % 60 === 0) return t('agentSelector.quotaHours', { count: minutes / 60 });
  return t('agentSelector.quotaMinutes', { count: minutes });
}

/** Remaining share picks the quota colours: plenty, getting low, or spent. */
function remainingTone(remainingPercent: number): { bar: string; text: string } {
  if (remainingPercent <= 0) return { bar: 'bg-red-500', text: 'text-red-500' };
  if (remainingPercent <= 25) return { bar: 'bg-amber-500', text: 'text-amber-500' };
  return { bar: 'bg-emerald-500', text: 'text-emerald-500' };
}

function getDisplayWindows(
  provider: LLMProvider,
  quota: AccountQuotaResponse,
  t: (key: string, options?: Record<string, unknown>) => string,
): DisplayWindow[] {
  if (provider === 'codex') {
    if (!quota.codex.available) return [];
    return quota.codex.limits.flatMap((limit) => [limit.primary, limit.secondary]
      .flatMap((window) => window ? [{
        label: formatWindowDuration(window.windowDurationMins, t),
        usedPercent: window.usedPercent,
        resetsAt: window.resetsAt,
        // Codex reports an explicit window length; an unknown one sorts last.
        durationMinutes: window.windowDurationMins ?? Number.POSITIVE_INFINITY,
        account: quota.codex.limits.length > 1 ? limit.name : undefined,
      }] : []));
  }

  if (provider === 'opencode' && quota.opencode.providers.includes('opencode-go')) {
    const labels = {
      rolling: t('agentSelector.quotaRolling'),
      weekly: t('agentSelector.quotaWeekly'),
      monthly: t('agentSelector.quotaMonthly'),
    };
    return quota.opencode.goAccounts.flatMap((account) => account.status === 'available'
      ? account.windows.map((window) => ({
        label: labels[window.id],
        usedPercent: window.usedPercent,
        resetsAt: window.resetsAt,
        durationMinutes: OPENCODE_WINDOW_MINUTES[window.id],
        account: quota.opencode.goAccounts.length > 1 ? account.label : undefined,
      }))
      : []);
  }

  return [];
}

/**
 * Compact quota indicator for the sidebar footer's Settings row.
 *
 * It shows only the shortest window (Codex's 5-hour, OpenCode's rolling) for
 * the active agent, and opens a modal with every window — the full rolling /
 * weekly / monthly picture — when tapped. Snapshot caching and the silence of
 * the background refresh live here so switching agents never flashes a loader.
 */
export default function SidebarQuotaSummary() {
  const { t } = useTranslation('sidebar');
  // The agent whose quota the footer reports; follows the agent chosen in the
  // open conversation or new-chat picker.
  const [selectedProvider, setSelectedProvider] = useState<LLMProvider>(readSelectedProvider);
  useEffect(() => subscribeToUserPreferences(() => setSelectedProvider(readSelectedProvider())), []);
  const [open, setOpen] = useState(false);
  const close = useCallback(() => setOpen(false), []);
  // Anchors the detail popover above the quota pill, like the composer's model menu.
  const { triggerRef, menuRef, anchor, updateAnchor } = usePopoverMenuAnchor(open, close);
  // Last snapshot per agent, so switching back renders instantly instead of
  // flashing a loading pill; the refresh always runs silently in the background.
  const [entries, setEntries] = useState<Partial<Record<LLMProvider, ProviderQuotaEntry>>>({});
  // Mirror of `entries` for the async effect to read without re-triggering on
  // every cache write.
  const entriesRef = useRef<Partial<Record<LLMProvider, ProviderQuotaEntry>>>({});
  // Spins the manual refresh control while its read is in flight; the silent
  // read on an agent switch never touches it.
  const [refreshing, setRefreshing] = useState(false);

  const commitEntry = useCallback((provider: LLMProvider, entry: ProviderQuotaEntry) => {
    entriesRef.current = { ...entriesRef.current, [provider]: entry };
    setEntries(entriesRef.current);
  }, []);

  /**
   * Reads the account quota for one agent and commits it under that agent's
   * cache slot. An optional caller signal aborts a superseded read (agent
   * switch or unmount) so it never overwrites newer data.
   */
  const readQuota = useCallback(async (provider: LLMProvider, signal?: AbortSignal) => {
    if (!isQuotaProvider(provider)) return;

    const controller = new AbortController();
    const abort = () => controller.abort();
    const timeout = window.setTimeout(abort, QUOTA_REQUEST_TIMEOUT_MS);
    signal?.addEventListener('abort', abort);

    try {
      const response = await readApiJson<{ data: AccountQuotaResponse }>(
        await api.providers.accountQuota({ signal: controller.signal }),
      );
      if (signal?.aborted) return;
      commitEntry(provider, { data: response.data, stale: false });
    } catch {
      if (signal?.aborted) return;
      // Keep whatever was last read and only flag it as not fresh.
      commitEntry(provider, {
        data: entriesRef.current[provider]?.data ?? null,
        stale: true,
      });
    } finally {
      window.clearTimeout(timeout);
      signal?.removeEventListener('abort', abort);
    }
  }, [commitEntry]);

  // Re-read the selected agent's snapshot whenever the switcher changes. A
  // cached value stays on screen while this runs; only a failure past the
  // timeout is allowed to change the pill.
  useEffect(() => {
    if (!isQuotaProvider(selectedProvider)) return undefined;
    const controller = new AbortController();
    void readQuota(selectedProvider, controller.signal);
    return () => controller.abort();
  }, [readQuota, selectedProvider]);

  // The footer's "refresh quota" control re-reads the active agent on demand
  // and spins until that read settles.
  const refreshQuota = useCallback(() => {
    setRefreshing(true);
    void readQuota(selectedProvider).finally(() => setRefreshing(false));
  }, [readQuota, selectedProvider]);

  const entry = entries[selectedProvider];
  const windows = useMemo(
    () => entry?.data ? getDisplayWindows(selectedProvider, entry.data, t) : [],
    [entry, selectedProvider, t],
  );

  const items = useMemo<QuotaDisplayItem[]>(() => windows.map((window, index) => {
    const remainingPercent = Math.round(100 - Math.max(0, Math.min(100, window.usedPercent)));
    const tone = remainingTone(remainingPercent);
    return {
      key: `${window.account ?? ''}-${window.label}-${index}`,
      label: window.label,
      account: window.account,
      usedPercent: 100 - remainingPercent,
      remainingPercent,
      resetsAt: window.resetsAt,
      durationMinutes: window.durationMinutes,
      toneClassName: tone.bar,
      toneTextClassName: tone.text,
    };
  }), [windows]);

  // The pill shows the shortest window (Codex's 5-hour, OpenCode's rolling),
  // which is the limit that trips first — not the one with the least left. A
  // tie keeps the earlier window, so an unknown Codex duration never displaces
  // a known shorter one.
  const binding = useMemo(
    () => items.reduce<QuotaDisplayItem | null>(
      (shortest, item) => (!shortest || item.durationMinutes < shortest.durationMinutes ? item : shortest),
      null,
    ),
    [items],
  );

  if (!isQuotaProvider(selectedProvider)) {
    return null;
  }

  const stale = Boolean(entry?.stale);
  const status = !entry
    ? t('agentSelector.quotaLoading')
    : items.length === 0
      ? stale
        ? t('agentSelector.quotaLoadFailed')
        : t('agentSelector.quotaUnavailable')
      : null;
  // Codex reports redeemable reset cards next to its windows; surface the count
  // so a user who is rate-limited knows a card is available in Settings.
  const resetCardCount = selectedProvider === 'codex'
    ? entry?.data?.codex.resetCredits?.availableCount ?? 0
    : 0;

  const bindingTitle = binding
    ? `${binding.account ? `${binding.account} · ` : ''}${binding.label}: ${t('agentSelector.quotaUsedAndRemaining', {
      used: binding.usedPercent,
      remaining: binding.remainingPercent,
    })}`
    : t('agentSelector.quotaForAgent', { provider: providerLabel(selectedProvider) });

  return (
    <div className="flex min-w-0 flex-1 items-center justify-start gap-2">
      <button
        type="button"
        onClick={refreshQuota}
        disabled={refreshing}
        aria-label={t('actions.refreshQuota')}
        title={t('actions.refreshQuota')}
        className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-muted/40 text-muted-foreground transition-all hover:bg-muted/60 active:scale-[0.98] disabled:pointer-events-none disabled:opacity-60 md:h-7 md:w-7 md:rounded-lg md:bg-transparent md:hover:bg-accent/60 md:active:scale-100"
      >
        <RefreshCw className={cn('h-4 w-4 md:h-3.5 md:w-3.5', refreshing && 'animate-spin')} />
      </button>

      <button
        ref={triggerRef}
        type="button"
        onClick={() => {
          updateAnchor();
          setOpen((current) => !current);
        }}
        title={stale ? `${t('agentSelector.quotaStale')} · ${bindingTitle}` : bindingTitle}
        aria-label={t('agentSelector.quotaForAgent', { provider: providerLabel(selectedProvider) })}
        aria-haspopup="menu"
        aria-expanded={open}
        className="flex min-w-0 items-center gap-1.5 text-sm text-muted-foreground transition-colors hover:text-foreground"
      >
        {stale ? (
          <span className="shrink-0" title={t('agentSelector.quotaStale')}>
            <AlertTriangle className="h-3.5 w-3.5 text-amber-500" aria-hidden />
          </span>
        ) : binding ? (
          <Gauge className={cn('h-3.5 w-3.5 shrink-0', binding.toneTextClassName)} aria-hidden />
        ) : (
          <Gauge className="h-3.5 w-3.5 shrink-0" aria-hidden />
        )}
        {binding ? (
          <>
            <span className="min-w-0 truncate">{binding.label}</span>
            <span className="shrink-0 font-semibold tabular-nums text-foreground/80">{binding.remainingPercent}%</span>
          </>
        ) : (
          <span className="shrink-0">…</span>
        )}
      </button>

      {open && anchor && createPortal(
        <PopoverMenuSurface
          anchor={anchor}
          menuRef={menuRef}
          ariaLabel={t('agentSelector.quotaForAgent', { provider: providerLabel(selectedProvider) })}
        >
          <PopoverMenuHeading>{providerLabel(selectedProvider)}</PopoverMenuHeading>
          {status ? (
            <p className="px-2.5 py-2 text-sm text-muted-foreground">{status}</p>
          ) : (
            items.map((item) => (
              <div key={item.key} className="space-y-1.5 rounded-lg px-2.5 py-1.5">
                <div className="flex items-center justify-between gap-3 text-sm">
                  <span className="flex min-w-0 items-center gap-2">
                    <span className={cn('h-2 w-2 shrink-0 rounded-full', item.toneClassName)} aria-hidden />
                    <span className="truncate text-foreground">
                      {item.account ? `${item.account} · ` : ''}{item.label}
                    </span>
                  </span>
                  <span className="shrink-0 tabular-nums text-muted-foreground">
                    {t('agentSelector.quotaUsedAndRemaining', {
                      used: item.usedPercent,
                      remaining: item.remainingPercent,
                    })}
                  </span>
                </div>
                <div className="h-1.5 overflow-hidden rounded-full bg-muted">
                  <span
                    className={cn('block h-full rounded-full', item.toneClassName)}
                    style={{ width: `${item.remainingPercent}%` }}
                  />
                </div>
                {item.resetsAt !== null && (
                  <p className="text-[10px] text-muted-foreground/70">
                    {t('agentSelector.quotaResetsAt', { time: new Date(item.resetsAt * 1000).toLocaleString() })}
                  </p>
                )}
              </div>
            ))
          )}

          {resetCardCount > 0 && (
            <p className="border-t border-border px-2.5 py-1.5 text-[11px] text-muted-foreground">
              {t('agentSelector.quotaResetCredits', { count: resetCardCount })}
            </p>
          )}

          {stale && !status && (
            <p className="flex items-center gap-1.5 px-2.5 py-1.5 text-[11px] text-amber-600 dark:text-amber-400">
              <AlertTriangle className="h-3 w-3 shrink-0" aria-hidden />
              {t('agentSelector.quotaStale')}
            </p>
          )}
        </PopoverMenuSurface>,
        document.body,
      )}
    </div>
  );
}
