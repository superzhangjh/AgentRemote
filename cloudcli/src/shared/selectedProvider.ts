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

const PROVIDERS: LLMProvider[] = ['claude', 'cursor', 'codex', 'gemini', 'antigravity', 'opencode'];

const DEFAULT_PROVIDER: LLMProvider = 'claude';

export function readSelectedProvider(): LLMProvider {
  const stored = readUserPreference<string | null>('selectedProvider', null);
  return PROVIDERS.includes(stored as LLMProvider) ? (stored as LLMProvider) : DEFAULT_PROVIDER;
}

export function writeSelectedProvider(provider: LLMProvider): void {
  writeUserPreference('selectedProvider', provider);
}

/**
 * The agent whose sessions the sidebar tree currently lists.
 *
 * This is a view-only filter, deliberately separate from `selectedProvider`:
 * the sidebar's agent tabs must be able to show another agent's sessions
 * without switching the open chat or its model. It defaults to the active
 * provider so the tree starts on the agent the user is chatting with.
 */
export function readSidebarProvider(): LLMProvider {
  const stored = readUserPreference<string | null>('sidebarProvider', null);
  return PROVIDERS.includes(stored as LLMProvider) ? (stored as LLMProvider) : readSelectedProvider();
}

/** Sets which agent's sessions the sidebar tree lists; never affects the active chat. */
export function writeSidebarProvider(provider: LLMProvider): void {
  writeUserPreference('sidebarProvider', provider);
}
