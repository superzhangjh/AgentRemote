import assert from 'node:assert/strict';

import { cleanup, fireEvent, render } from '@testing-library/react';
import React from 'react';
import { afterEach, beforeEach, test, vi } from 'vitest';

import { api } from '@/shared/api';
import AccountContent from '@/modules/settings/tabs/agents-settings/sections/content/AccountContent';
import { readEnabledProviders, writeEnabledProviders } from '@/shared/selectedProvider';
import { resetUserPreferences } from '@/shared/userSettings';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

vi.mock('@/shared/api', () => ({
  api: { providers: { credentials: vi.fn(async () => ({ data: [] })) } },
}));

const authStatus = { authenticated: false, email: null, method: null, error: null, loading: false };

beforeEach(() => {
  resetUserPreferences();
  vi.mocked(api.providers.credentials).mockResolvedValue({ data: [] } as never);
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

test('the account panel toggles whether an agent appears in chat pickers', () => {
  const { getByRole } = render(
    React.createElement(AccountContent, { agent: 'codex', authStatus, onLogin: () => {} }),
  );
  assert.equal(getByRole('switch', { name: '启用 Codex' }).getAttribute('aria-checked'), 'true');

  fireEvent.click(getByRole('switch', { name: '启用 Codex' }));
  assert.equal(readEnabledProviders().includes('codex'), false);
  assert.equal(getByRole('switch', { name: '启用 Codex' }).getAttribute('aria-checked'), 'false');

  fireEvent.click(getByRole('switch', { name: '启用 Codex' }));
  assert.equal(readEnabledProviders().includes('codex'), true);
  assert.equal(getByRole('switch', { name: '启用 Codex' }).getAttribute('aria-checked'), 'true');
});

test('the last enabled agent cannot be disabled', () => {
  writeEnabledProviders(['claude']);
  const { getByRole } = render(
    React.createElement(AccountContent, { agent: 'claude', authStatus, onLogin: () => {} }),
  );

  assert.deepEqual(readEnabledProviders(), ['claude']);
  assert.equal((getByRole('switch', { name: '启用 Claude' }) as HTMLButtonElement).disabled, true);
});
