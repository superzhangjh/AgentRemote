import assert from 'node:assert/strict';

import { cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import React from 'react';
import { afterEach, test, vi } from 'vitest';

import { api } from '@/shared/api';
import ModelQuotaTab from '@/modules/settings/tabs/ModelQuotaTab';

/**
 * Codex reset cards are read from the same quota endpoint as the rate-limit
 * windows and redeemed through a dedicated POST. These tests drive the tab
 * through the confirm-then-use flow so the button cannot fire the redeem
 * request before the user confirms.
 */

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

const quotaState = vi.hoisted(() => ({ current: null as unknown }));

vi.mock('@/shared/api', () => ({
  api: {
    providers: {
      accountQuota: vi.fn(async () => ({ data: quotaState.current })),
      consumeCodexResetCredit: vi.fn(async () => ({ data: { outcome: 'reset' } })),
    },
  },
  readApiJson: vi.fn((response: unknown) => Promise.resolve(response)),
}));

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  quotaState.current = null;
});

const codexQuota = {
  codex: {
    available: true,
    planType: 'plus',
    limits: [{
      id: 'codex',
      name: 'Codex',
      primary: { usedPercent: 100, windowDurationMins: 300, resetsAt: null },
      secondary: null,
    }],
    resetCredits: {
      availableCount: 2,
      credits: [{
        id: 'card-1',
        status: 'available',
        expiresAt: 1_900_000_000,
        title: 'Reset card',
        description: null,
      }],
    },
  },
  opencode: { connected: false, providers: [], goAccounts: [] },
};

function findButton(container: HTMLElement, label: string): HTMLButtonElement {
  const button = [...container.querySelectorAll('button')].find((candidate) => candidate.textContent === label);
  assert.ok(button, `expected a button labelled "${label}"`);
  return button as HTMLButtonElement;
}

test('lists the Codex reset-card inventory and redeems only after confirmation', async () => {
  quotaState.current = codexQuota;

  const { container } = render(React.createElement(ModelQuotaTab));
  await waitFor(() => assert.match(container.textContent ?? '', /quota\.resetCreditsTitle/));

  assert.match(container.textContent ?? '', /Reset card/);
  assert.match(container.textContent ?? '', /quota\.resetCreditsAvailable/);

  // Choosing to use a card must not call the endpoint until the user confirms.
  fireEvent.click(findButton(container, 'quota.resetCreditsUse'));
  assert.equal(vi.mocked(api.providers.consumeCodexResetCredit).mock.calls.length, 0);

  fireEvent.click(findButton(container, 'quota.resetCreditsConfirm'));

  await waitFor(() => assert.match(container.textContent ?? '', /quota\.resetCreditOutcomeReset/));
  const consume = vi.mocked(api.providers.consumeCodexResetCredit);
  assert.equal(consume.mock.calls.length, 1);
  const body = consume.mock.calls[0][0] as { idempotencyKey?: string };
  assert.ok(body.idempotencyKey, 'the redeem request needs an idempotency key');
});

test('a zero-count reset-card block offers no redeem button', async () => {
  quotaState.current = {
    ...codexQuota,
    codex: { ...codexQuota.codex, resetCredits: { availableCount: 0, credits: [] } },
  };

  const { container } = render(React.createElement(ModelQuotaTab));
  await waitFor(() => assert.match(container.textContent ?? '', /quota\.resetCreditsTitle/));

  assert.equal(
    [...container.querySelectorAll('button')].some((button) => button.textContent === 'quota.resetCreditsUse'),
    false,
  );
});

test('the OpenCode card shows loading, not a disconnected account, before the first snapshot', async () => {
  let resolveQuota: (value: unknown) => void = () => {};
  vi.mocked(api.providers.accountQuota).mockImplementationOnce(
    () => new Promise((resolve) => { resolveQuota = resolve; }) as never,
  );

  const { container } = render(React.createElement(ModelQuotaTab));
  // A slow host must not make an unread account look like a signed-out one.
  assert.match(container.textContent ?? '', /quota\.loading/);
  assert.doesNotMatch(container.textContent ?? '', /quota\.opencodeDisconnected/);

  resolveQuota({ data: codexQuota });
  await waitFor(() => assert.match(container.textContent ?? '', /quota\.opencodeDisconnected/));
});
