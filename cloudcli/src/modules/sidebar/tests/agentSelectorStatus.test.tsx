import assert from 'node:assert/strict';

import { render } from '@testing-library/react';
import React from 'react';
import { test, vi } from 'vitest';

import type { LLMProvider, ProviderRunningSessionSummary } from '@/shared/types';
import SidebarAgentSelector from '@/modules/sidebar/SidebarAgentSelector';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

/**
 * The agent switcher hides every agent's sessions except the selected one, so a
 * run left going in another agent would otherwise be invisible. These tests pin
 * the status dot that surfaces it, using the same colour language as the
 * session rows: amber works, blue waits on the user, green finished unread,
 * nothing when idle.
 */

const noop = () => {};

/** Builds a full summary so a test only states the counts it cares about. */
const summary = (overrides: Partial<ProviderRunningSessionSummary> = {}): ProviderRunningSessionSummary => ({
  runningCount: 0,
  awaitingInputCount: 0,
  completedUnreadCount: 0,
  ...overrides,
});

const renderSelector = (summaries: Array<[LLMProvider, ProviderRunningSessionSummary]>) => {
  const { container } = render(
    React.createElement(SidebarAgentSelector, {
      selectedProvider: 'claude',
      onProviderChange: noop,
      runningSummaries: new Map(summaries),
    }),
  );

  return container;
};

const dotFor = (container: HTMLElement, provider: string) => {
  const pill = [...container.querySelectorAll('[role="radio"]')]
    .find((node) => (node.getAttribute('aria-label') ?? '').startsWith(provider));
  return pill?.querySelector('[role="status"]') as HTMLElement | null;
};

test('an agent running in the background shows the amber, breathing dot', () => {
  const container = renderSelector([['opencode', summary({ runningCount: 2 })]]);

  const dot = dotFor(container, 'OpenCode');
  assert.ok(dot, 'the OpenCode tab must carry a status dot');
  assert.match(dot.className, /bg-amber-500/);
  assert.match(dot.className, /animate-pulse/);
});

test('an agent waiting on the user shows the blue dot instead of amber', () => {
  const container = renderSelector([['codex', summary({ runningCount: 1, awaitingInputCount: 1 })]]);

  const dot = dotFor(container, 'Codex');
  assert.ok(dot, 'the Codex tab must carry a status dot');
  assert.match(dot.className, /bg-blue-500/);
  assert.doesNotMatch(dot.className, /bg-amber-500/);
});

test('the running count is announced on the agent tab', () => {
  const container = renderSelector([['cursor', summary({ runningCount: 3 })]]);

  const pill = container.querySelector('[role="radio"][aria-label^="Cursor"]');
  assert.match(pill?.getAttribute('aria-label') ?? '', /3/);
});

test('an idle agent shows no dot', () => {
  const container = renderSelector([]);

  assert.equal(container.querySelector('[role="status"]'), null);
  assert.equal(container.querySelectorAll('[role="radio"]').length, 6);
});

test('an agent that finished unread shows the static green dot', () => {
  const container = renderSelector([['opencode', summary({ completedUnreadCount: 2 })]]);

  const dot = dotFor(container, 'OpenCode');
  assert.ok(dot, 'the OpenCode tab must carry the completed dot');
  assert.match(dot.className, /bg-emerald-500/);
  // Green is a settled state, so unlike amber/blue it must not breathe.
  assert.doesNotMatch(dot.className, /animate-pulse/);
});

test('the selected agent still shows the green completed dot', () => {
  // A completion is worth surfacing even on the agent whose sessions are listed;
  // the list may have the finished session collapsed.
  const container = renderSelector([['claude', summary({ completedUnreadCount: 1 })]]);

  const selected = container.querySelector('[role="radio"][aria-checked="true"]');
  const dot = selected?.querySelector('[role="status"]') as HTMLElement | null;
  assert.ok(dot, 'the selected tab must carry the completed dot');
  assert.match(dot.className, /bg-emerald-500/);
});

test('a live run takes priority over a completed one on an inactive tab', () => {
  const container = renderSelector([['codex', summary({ runningCount: 1, completedUnreadCount: 1 })]]);

  const dot = dotFor(container, 'Codex');
  assert.ok(dot);
  assert.match(dot.className, /bg-amber-500/);
  assert.doesNotMatch(dot.className, /bg-emerald-500/);
});

test('the selected agent never shows a running dot, even while running', () => {
  // The selected agent's running sessions are on screen already, so its tab
  // stays clean for the live states; only a completion is surfaced.
  const container = renderSelector([['claude', summary({ runningCount: 2, awaitingInputCount: 1 })]]);

  const selected = container.querySelector('[role="radio"][aria-checked="true"]');
  assert.equal(selected?.querySelector('[role="status"]'), null);
  assert.equal(container.querySelectorAll('[role="status"]').length, 0);
});
