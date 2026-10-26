import assert from 'node:assert/strict';

import { cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import React from 'react';
import { afterEach, beforeEach, test, vi } from 'vitest';

import SidebarQuotaSummary from '@/modules/sidebar/SidebarQuotaSummary';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

const state = vi.hoisted(() => ({
  /** Payloads handed out in order; an empty queue keeps the read pending. */
  payloads: [] as unknown[],
  reject: false,
}));

vi.mock('@/shared/api', () => ({
  api: { providers: { accountQuota: vi.fn(async () => ({})) } },
  readApiJson: vi.fn(() => {
    if (state.reject) return Promise.reject(new Error('quota read failed'));
    const next = state.payloads.shift();
    // An empty queue means "no answer yet", so a cached row is the only thing
    // that can be on screen. This is what a slow silent refresh looks like.
    return next ? Promise.resolve({ data: next }) : new Promise(() => {});
  }),
}));

/**
 * The quota row refetches in the background on every agent switch. A cached
 * snapshot must render immediately, and only a failed refresh may change the
 * hint — never a loading flash over data the user already had.
 */

const codexQuota = {
  codex: {
    available: true,
    limits: [{
      id: 'codex',
      name: 'Codex',
      primary: { usedPercent: 5, windowDurationMins: 300, resetsAt: null },
      secondary: null,
    }],
  },
  opencode: { connected: false, providers: [], goAccounts: [] },
};

const openCodeQuota = {
  codex: { available: false, limits: [] },
  opencode: {
    connected: true,
    providers: ['opencode-go'],
    goAccounts: [{
      label: 'OpenCode',
      status: 'available',
      windows: [{ id: 'rolling', usedPercent: 20, resetsAt: null }],
    }],
  },
};

beforeEach(() => {
  state.payloads = [];
  state.reject = false;
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

test('switching back to an agent renders its cached quota without a loading flash', async () => {
  state.payloads = [codexQuota, openCodeQuota];

  const { container, rerender } = render(
    React.createElement(SidebarQuotaSummary, { selectedProvider: 'codex' }),
  );
  await waitFor(() => assert.match(container.textContent ?? '', /95%/));

  rerender(React.createElement(SidebarQuotaSummary, { selectedProvider: 'opencode' }));
  await waitFor(() => assert.match(container.textContent ?? '', /80%/));

  // The third read stays pending, so only the cached codex snapshot can show.
  rerender(React.createElement(SidebarQuotaSummary, { selectedProvider: 'codex' }));
  assert.match(container.textContent ?? '', /95%/);
  assert.doesNotMatch(container.textContent ?? '', /agentSelector\.quotaLoading/);
});

test('a failed refresh keeps the cached values and flags them as stale', async () => {
  state.payloads = [codexQuota];

  const { container, rerender } = render(
    React.createElement(SidebarQuotaSummary, { selectedProvider: 'codex' }),
  );
  await waitFor(() => assert.match(container.textContent ?? '', /95%/));

  state.payloads = [openCodeQuota];
  rerender(React.createElement(SidebarQuotaSummary, { selectedProvider: 'opencode' }));
  await waitFor(() => assert.match(container.textContent ?? '', /80%/));

  state.payloads = [];
  state.reject = true;
  rerender(React.createElement(SidebarQuotaSummary, { selectedProvider: 'codex' }));

  await waitFor(() => assert.ok(container.querySelector('[title="agentSelector.quotaStale"]')));
  // The last known values stay on screen rather than collapsing to an error.
  assert.match(container.textContent ?? '', /95%/);
});

const dualWindowOpenCodeQuota = {
  codex: { available: false, limits: [] },
  opencode: {
    connected: true,
    providers: ['opencode-go'],
    goAccounts: [{
      label: 'OpenCode',
      status: 'available',
      windows: [
        { id: 'rolling', usedPercent: 20, resetsAt: null },
        { id: 'weekly', usedPercent: 95, resetsAt: null },
      ],
    }],
  },
};

test('the pill surfaces the shortest window and opens the full detail popover', async () => {
  state.payloads = [dualWindowOpenCodeQuota];

  const { container } = render(
    React.createElement(SidebarQuotaSummary, { selectedProvider: 'opencode' }),
  );

  // Rolling is the shortest window, so it wins even though weekly has less left.
  await waitFor(() => assert.match(container.textContent ?? '', /80%/));
  assert.match(container.textContent ?? '', /agentSelector\.quotaRolling/);
  assert.doesNotMatch(container.textContent ?? '', /agentSelector\.quotaWeekly/);

  fireEvent.click(container.querySelector('button[aria-label="agentSelector.quotaForAgent"]') as HTMLButtonElement);

  await waitFor(() => {
    const menu = document.body.querySelector('[role="menu"]');
    assert.ok(menu, 'the quota detail popover should open');
    const text = menu?.textContent ?? '';
    // Both windows are listed, each with its own used/remaining line.
    assert.match(text, /agentSelector\.quotaRolling/);
    assert.match(text, /agentSelector\.quotaWeekly/);
    assert.equal(text.match(/agentSelector\.quotaUsedAndRemaining/g)?.length, 2);
  });
});

const dualLimitCodexQuota = {
  codex: {
    available: true,
    limits: [{
      id: 'codex',
      name: 'Codex',
      primary: { usedPercent: 90, windowDurationMins: 300, resetsAt: null },
      secondary: { usedPercent: 5, windowDurationMins: 10080, resetsAt: null },
    }],
  },
  opencode: { connected: false, providers: [], goAccounts: [] },
};

test('Codex shows the 5-hour window even when the 7-day window has more left', async () => {
  state.payloads = [dualLimitCodexQuota];

  const { container } = render(
    React.createElement(SidebarQuotaSummary, { selectedProvider: 'codex' }),
  );

  await waitFor(() => assert.match(container.textContent ?? '', /10%/));
  assert.match(container.textContent ?? '', /agentSelector\.quotaHours/);
  assert.doesNotMatch(container.textContent ?? '', /agentSelector\.quotaDays/);
});

test('the refresh control re-reads the active agent on demand', async () => {
  state.payloads = [codexQuota];

  const { container } = render(
    React.createElement(SidebarQuotaSummary, { selectedProvider: 'codex' }),
  );
  await waitFor(() => assert.match(container.textContent ?? '', /95%/));

  // A second snapshot for the same agent; only a manual read should pick it up.
  state.payloads = [{
    ...codexQuota,
    codex: {
      available: true,
      limits: [{
        id: 'codex',
        name: 'Codex',
        primary: { usedPercent: 60, windowDurationMins: 300, resetsAt: null },
        secondary: null,
      }],
    },
  }];

  fireEvent.click(container.querySelector('button[title="actions.refreshQuota"]') as HTMLButtonElement);

  await waitFor(() => assert.match(container.textContent ?? '', /40%/));
});

test('the refresh control spins while its manual read is pending', async () => {
  state.payloads = [codexQuota];

  const { container } = render(
    React.createElement(SidebarQuotaSummary, { selectedProvider: 'codex' }),
  );
  await waitFor(() => assert.match(container.textContent ?? '', /95%/));

  // Leave the queue empty so the manual read stays in flight.
  state.payloads = [];
  const refreshButton = container.querySelector('button[title="actions.refreshQuota"]') as HTMLButtonElement;
  fireEvent.click(refreshButton);

  await waitFor(() => assert.ok(refreshButton.querySelector('.animate-spin')));
});
