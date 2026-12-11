import type { LLMProvider } from '@/shared/types';
import { readUserPreference, writeUserPreference } from '@/shared/userSettings';

/**
 * The provider the user last chose, shared by chat, the shell, the git panel and
 * the project workspace.
 *
 * It was read from localStorage in six places with four different hand-rolled
 * readers — only one of which validated the stored string — and written from
 * three modules. Nothing published a same-tab change, so the git panel's reader
 * (which listens only for the cross-tab `storage` event) never saw a switch made
 * in its own tab.
 *
 * The value now lives in `auth.db` through the preference store, which notifies
 * its subscribers synchronously — including in the tab that wrote — so the
 * choice both reaches every reader at once and follows the user between devices.
 */

/** Every chat agent the product supports, in the order pickers present them. */
export const LLM_PROVIDERS: LLMProvider[] = ['claude', 'cursor', 'codex', 'gemini', 'antigravity', 'opencode', 'kiro', 'geminiweb'];

const DEFAULT_PROVIDER: LLMProvider = 'claude';

export function readSelectedProvider(): LLMProvider {
  const stored = readUserPreference<string | null>('selectedProvider', null);
  return LLM_PROVIDERS.includes(stored as LLMProvider) ? (stored as LLMProvider) : DEFAULT_PROVIDER;
}

export function writeSelectedProvider(provider: LLMProvider): void {
  writeUserPreference('selectedProvider', provider);
}

/**
 * Agents the user enabled in Settings > Agents.
 *
 * Disabled agents keep their existing conversations under their project, but do
 * not appear as handoff targets or in the new-chat picker. An install that has
 * never opened the enable switches keeps every agent available, so the change
 * does not silently hide existing work.
 */
export function readEnabledProviders(): LLMProvider[] {
  const stored = readUserPreference<unknown>('enabledProviders', LLM_PROVIDERS);
  if (!Array.isArray(stored)) return LLM_PROVIDERS;
  const enabled = stored.filter((entry): entry is LLMProvider => LLM_PROVIDERS.includes(entry as LLMProvider));
  return enabled.length ? enabled : LLM_PROVIDERS;
}

/** Stores the enabled-agent list, keeping the active chat agent usable. */
export function writeEnabledProviders(providers: LLMProvider[]): void {
  const enabled = LLM_PROVIDERS.filter((provider) => providers.includes(provider));
  writeUserPreference('enabledProviders', enabled);
  if (enabled.length && !enabled.includes(readSelectedProvider())) {
    writeSelectedProvider(enabled[0]);
  }
}
