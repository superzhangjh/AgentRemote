import { useTranslation } from 'react-i18next';

import { LLMProviderLogo, Pill, PillBar } from '@/shared/ui';
import { cn } from '@/shared/utils';
import type { LLMProvider, ProviderRunningSessionSummary } from '@/shared/types';

type SidebarAgentSelectorProps = {
  selectedProvider: LLMProvider;
  onProviderChange: (provider: LLMProvider) => void;
  /** Per-agent running, awaiting-input and completed-unread counts, so tabs not currently shown can still report activity. */
  runningSummaries: ReadonlyMap<LLMProvider, ProviderRunningSessionSummary>;
};

const PROVIDERS: LLMProvider[] = ['claude', 'cursor', 'codex', 'gemini', 'antigravity', 'opencode'];

const providerName = (provider: LLMProvider) =>
  provider === 'opencode' ? 'OpenCode' : provider === 'codex' ? 'Codex' : provider === 'cursor' ? 'Cursor' : provider === 'gemini' ? 'Gemini' : provider === 'antigravity' ? 'Antigravity' : 'Claude';

/**
 * Switches which Agent the unified project and conversation tree shows.
 *
 * Icon-only segments that share their row with the list-view tabs: one logo per
 * installed agent sits beside them, the active segment keeps the raised pill
 * styling, and each segment carries the agent name as its tooltip and aria-label.
 *
 * Each segment also carries a status dot in its top-right corner. Blue while a
 * run waits on the user and amber while it works are shown on the inactive tabs
 * only — the selected tab's running sessions are already listed. Green, the
 * "finished since you last looked" state, is shown on every tab, because the
 * point of it is to surface a completion the user has not opened yet, wherever
 * they happen to be. Priority matches the session rows: blue, then amber, then
 * green.
 */
export default function SidebarAgentSelector({
  selectedProvider,
  onProviderChange,
  runningSummaries,
}: SidebarAgentSelectorProps) {
  const { t } = useTranslation('sidebar');

  return (
    <PillBar
      className="min-w-0 flex-1"
      role="radiogroup"
      aria-label={t('agentSelector.label', 'Agent')}
    >
      {PROVIDERS.map((provider) => {
        const isActive = selectedProvider === provider;
        const label = providerName(provider);
        const summary = runningSummaries.get(provider);
        const isAwaitingInput = (summary?.awaitingInputCount ?? 0) > 0;
        const isRunning = (summary?.runningCount ?? 0) > 0;
        const hasCompletedUnread = (summary?.completedUnreadCount ?? 0) > 0;

        // Same colour language as the session rows: blue waits on the user,
        // amber is working, green finished unread. The two live states breathe;
        // the finished dot is static, like the session rows.
        const status = !isActive && isAwaitingInput
          ? {
            dotClassName: 'bg-blue-500 animate-pulse motion-reduce:animate-none',
            label: t('agentSelector.awaitingInput', { defaultValue: 'Waiting for your answer' }),
            count: summary?.runningCount ?? 0,
          }
          : !isActive && isRunning
            ? {
              dotClassName: 'bg-amber-500 animate-pulse motion-reduce:animate-none',
              label: t('agentSelector.running', { defaultValue: 'Running' }),
              count: summary?.runningCount ?? 0,
            }
            : hasCompletedUnread
              ? {
                dotClassName: 'bg-emerald-500',
                label: t('agentSelector.completedUnread', { defaultValue: 'Finished since you last looked' }),
                count: summary?.completedUnreadCount ?? 0,
              }
              : null;

        const accessibleLabel = status
          ? `${label} — ${status.label} (${status.count})`
          : label;

        return (
          <Pill
            key={provider}
            isActive={isActive}
            onClick={() => onProviderChange(provider)}
            role="radio"
            aria-checked={isActive}
            aria-label={accessibleLabel}
            title={accessibleLabel}
            // Inline flex sizing: the segments share the row evenly and the
            // selected one is a little wider, which the class-based
            // `shrink-0` in Pill would otherwise override. `relative` anchors
            // the status dot to the button's top-right corner.
            style={{ flexGrow: isActive ? 1.35 : 1, flexShrink: 1, flexBasis: '0%' }}
            className="relative h-7 justify-center px-0 py-0"
          >
            <LLMProviderLogo provider={provider} className={cn('shrink-0', isActive ? 'h-4 w-4' : 'h-3.5 w-3.5')} />
            {status && (
              <span
                role="status"
                aria-label={status.label}
                title={status.label}
                className={cn(
                  'absolute right-0.5 top-0.5 h-1.5 w-1.5 rounded-full ring-1 ring-background',
                  status.dotClassName,
                )}
              />
            )}
          </Pill>
        );
      })}
    </PillBar>
  );
}
