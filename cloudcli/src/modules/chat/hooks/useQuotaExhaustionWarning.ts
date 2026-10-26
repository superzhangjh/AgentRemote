import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { api, readApiJson } from '@/shared/api';
import type { ChatMessage, LLMProvider, QuotaWarning } from '@/shared/types';
import {
  findAccountQuotaWarning,
  findQuotaMessageWarning,
} from '@/modules/chat/utils/quotaWarning';

type UseQuotaExhaustionWarningArgs = {
  provider: LLMProvider;
  /** Rendered transcript for the open session; its final row reveals a quota error. */
  messages: ChatMessage[];
  /** A finished turn is when account usage changes, so the account quota is re-read then. */
  isProcessing: boolean;
};

/** Agents whose account exposes a quota endpoint; the rest rely on transcript rows. */
const QUOTA_PROVIDERS: LLMProvider[] = ['codex', 'opencode'];

/** Grace added after a reported reset before re-reading, so a reset boundary is not raced. */
const RESET_RECHECK_BUFFER_MS = 5_000;

/**
 * Reports the active provider's quota-exhaustion condition for the composer
 * banner: the account quota endpoint when the agent exposes one, otherwise the
 * last transcript row. Called by ChatInterface and handed to ChatComposer.
 */
export function useQuotaExhaustionWarning({
  provider,
  messages,
  isProcessing,
}: UseQuotaExhaustionWarningArgs): QuotaWarning | null {
  // Latest account-quota exhaustion paired with the agent it was read for, so
  // a snapshot from a previously selected agent is ignored without a
  // synchronous reset in the provider-change effect.
  const [accountWarningState, setAccountWarningState] = useState<
    { provider: LLMProvider; warning: QuotaWarning | null } | null
  >(null);
  // Read by async refreshes to discard a response that lands after a provider
  // switch. Assigned in an effect so render never writes a ref.
  const providerRef = useRef(provider);
  useEffect(() => {
    providerRef.current = provider;
  }, [provider]);

  const refreshAccountWarning = useCallback(async () => {
    const requestedProvider = providerRef.current;
    if (!QUOTA_PROVIDERS.includes(requestedProvider)) {
      return;
    }

    try {
      const response = await readApiJson<{ data: unknown }>(await api.providers.accountQuota());
      if (providerRef.current !== requestedProvider) return;
      setAccountWarningState({
        provider: requestedProvider,
        warning: findAccountQuotaWarning(requestedProvider, response.data),
      });
    } catch {
      // Quota is advisory: a failed read leaves the previous snapshot in place
      // so a transient network blip does not hide an active warning.
    }
  }, []);

  // The snapshot is per-account, so read the newly selected agent's quota.
  useEffect(() => {
    void refreshAccountWarning();
  }, [provider, refreshAccountWarning]);

  const accountWarning = accountWarningState?.provider === provider
    ? accountWarningState.warning
    : null;

  // Account usage only moves while a turn runs, so re-read when one finishes.
  const wasProcessingRef = useRef(isProcessing);
  useEffect(() => {
    if (wasProcessingRef.current && !isProcessing) {
      void refreshAccountWarning();
    }
    wasProcessingRef.current = isProcessing;
  }, [isProcessing, refreshAccountWarning]);

  // A suspended WebView misses the reset boundary; recheck when the view returns.
  useEffect(() => {
    const recheck = () => {
      if (document.visibilityState === 'visible') {
        void refreshAccountWarning();
      }
    };

    document.addEventListener('visibilitychange', recheck);
    window.addEventListener('focus', recheck);
    window.addEventListener('agentremote:resume', recheck);
    return () => {
      document.removeEventListener('visibilitychange', recheck);
      window.removeEventListener('focus', recheck);
      window.removeEventListener('agentremote:resume', recheck);
    };
  }, [refreshAccountWarning]);

  // Clear the banner when its window resets even if the user stays idle.
  useEffect(() => {
    const resetsAt = accountWarning?.source === 'account' ? accountWarning.resetsAt : null;
    if (!resetsAt) return undefined;

    const delay = resetsAt - Date.now() + RESET_RECHECK_BUFFER_MS;
    if (delay <= 0 || delay > 2 ** 31 - 1) return undefined;

    const timer = window.setTimeout(() => void refreshAccountWarning(), delay);
    return () => window.clearTimeout(timer);
  }, [accountWarning, refreshAccountWarning]);

  const messageWarning = useMemo(
    () => findQuotaMessageWarning(provider, messages),
    [provider, messages],
  );

  // The account snapshot carries a reset time, so prefer it; the transcript row
  // is the fallback for agents (Claude, Cursor) that expose no account quota.
  return accountWarning ?? messageWarning;
}
