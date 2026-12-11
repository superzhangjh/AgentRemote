/**
 * Detects provider quota exhaustion for the composer banner.
 *
 * Two independent signals feed the banner: the account quota endpoint (Codex
 * and OpenCode Go publish rolling/weekly/monthly windows) and a quota error row
 * in the transcript. Claude has no account quota endpoint, so for it — and for
 * any provider whose report was unavailable — the transcript row is the only
 * signal.
 */

import type { ChatMessage, LLMProvider, QuotaWarning } from '@/shared/types';

/** A window counts as exhausted once its remaining share rounds to zero. */
const EXHAUSTED_USED_PERCENT = 99.5;

/**
 * The Claude CLI marks an exhausted subscription with this distinctive marker,
 * either raw (`Claude AI usage limit reached|<epoch>`) or already formatted for
 * display by `formatUsageLimitText`.
 */
const CLAUDE_USAGE_LIMIT_PATTERN = /claude ai usage limit reached|usage limit reached/i;

/** The raw Claude marker carries the reset time as an epoch-seconds suffix. */
const CLAUDE_RESET_PATTERN = /Claude AI usage limit reached\|(\d{10,13})/;

/**
 * Quota wording a terminal provider error row carries. Deliberately narrow so
 * ordinary assistant prose that merely mentions quota does not raise the
 * banner; assistant rows are gated by the Claude marker instead.
 */
const QUOTA_ERROR_PATTERN = /(usage limit|insufficient[_ ]quota|INSUFFICIENT_G1_CREDITS_BALANCE|credits balance is too low|quota (?:exceeded|exhausted|reached)|exceeded your (?:quota|usage)|out of (?:credits|quota)|no (?:credits|quota) (?:left|remaining)|reached your (?:usage|rate) limit|rate limit(?:ed)?|too many requests|\b429\b|额度(?:已)?(?:用完|用尽|不足)|余额不足)/i;

type QuotaWindow = {
  usedPercent: number;
  /** Reset time in epoch milliseconds, when the provider reports one. */
  resetsAt: number | null;
};

function readRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function readFiniteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/** The quota endpoint reports resets in epoch seconds; normalize to milliseconds. */
function readResetMilliseconds(value: unknown): number | null {
  const seconds = readFiniteNumber(value);
  return seconds === null ? null : seconds * 1000;
}

/** Flattens the provider's account quota payload into comparable usage windows. */
function collectAccountWindows(provider: LLMProvider, data: unknown): QuotaWindow[] {
  const quota = readRecord(data);
  if (!quota) return [];

  if (provider === 'codex') {
    const codex = readRecord(quota.codex);
    if (!codex || codex.available !== true || !Array.isArray(codex.limits)) return [];

    const windows: QuotaWindow[] = [];
    for (const rawLimit of codex.limits) {
      const limit = readRecord(rawLimit);
      if (!limit) continue;
      for (const key of ['primary', 'secondary'] as const) {
        const window = readRecord(limit[key]);
        const usedPercent = readFiniteNumber(window?.usedPercent);
        if (usedPercent === null) continue;
        windows.push({ usedPercent, resetsAt: readResetMilliseconds(window?.resetsAt) });
      }
    }
    return windows;
  }

  if (provider === 'opencode') {
    const opencode = readRecord(quota.opencode);
    const connectedProviders = Array.isArray(opencode?.providers) ? opencode.providers : [];
    if (!connectedProviders.includes('opencode-go') || !Array.isArray(opencode?.goAccounts)) return [];

    const windows: QuotaWindow[] = [];
    for (const rawAccount of opencode.goAccounts) {
      const account = readRecord(rawAccount);
      if (!account || account.status !== 'available' || !Array.isArray(account.windows)) continue;
      for (const rawWindow of account.windows) {
        const window = readRecord(rawWindow);
        const usedPercent = readFiniteNumber(window?.usedPercent);
        if (usedPercent === null) continue;
        windows.push({ usedPercent, resetsAt: readResetMilliseconds(window?.resetsAt) });
      }
    }
    return windows;
  }

  return [];
}

/**
 * Returns a warning when any account quota window for the provider is
 * exhausted. The reported reset is the latest one among the exhausted windows,
 * because the account stays blocked until the last binding window rolls over.
 */
export function findAccountQuotaWarning(provider: LLMProvider, data: unknown): QuotaWarning | null {
  const exhausted = collectAccountWindows(provider, data)
    .filter((window) => window.usedPercent >= EXHAUSTED_USED_PERCENT);
  if (exhausted.length === 0) return null;

  const resets = exhausted
    .map((window) => window.resetsAt)
    .filter((value): value is number => typeof value === 'number' && value > 0);

  return {
    provider,
    source: 'account',
    resetsAt: resets.length > 0 ? Math.max(...resets) : null,
  };
}

/** Claude's raw marker carries the reset time; formatted rows lose it. */
function readClaudeResetMilliseconds(content: string): number | null {
  const match = CLAUDE_RESET_PATTERN.exec(content);
  if (!match) return null;

  let timestamp = Number.parseInt(match[1], 10);
  if (!Number.isFinite(timestamp)) return null;
  if (timestamp < 1e12) timestamp *= 1000;
  return timestamp;
}

/**
 * Finds a quota error in the transcript's final row. Only that row is
 * inspected, so the banner clears as soon as the next turn is sent, and tool
 * rows are skipped because their failure text is arbitrary command output.
 */
export function findQuotaMessageWarning(
  provider: LLMProvider,
  messages: ChatMessage[],
): QuotaWarning | null {
  const last = messages[messages.length - 1];
  if (!last || last.isToolUse || last.toolId) return null;

  const content = typeof last.content === 'string' ? last.content : '';
  if (!content) return null;

  // A terminal provider error may carry any quota wording; a plain assistant
  // row must carry Claude's distinctive marker to avoid matching ordinary
  // replies that happen to discuss limits.
  const matches = last.type === 'error'
    ? QUOTA_ERROR_PATTERN.test(content)
    : CLAUDE_USAGE_LIMIT_PATTERN.test(content);
  if (!matches) return null;

  return {
    provider,
    source: 'message',
    message: content,
    resetsAt: readClaudeResetMilliseconds(content),
  };
}
