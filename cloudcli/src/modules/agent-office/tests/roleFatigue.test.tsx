import { render, screen, waitFor } from '@testing-library/react';
import { expect, test, vi } from 'vitest';

import { RoleFatigueBadge } from '@/modules/agent-office/modals/RoleFatigue';
import { api } from '@/shared/api';
import type { CredentialProfileQuota } from '@/shared/types';

const goQuota = { opencode: { goAccounts: [{ status: 'available', windows: [{ usedPercent: 10 }, { usedPercent: 75 }] }] } };

test('a Go model on the known default instance uses the sole account quota', () => {
  render(<RoleFatigueBadge provider="opencode" model="opencode-go/glm-5.3-flash" serverId={null} quota={goQuota} />);
  // Account windows without ids or durations fall back to the plain 额度 label.
  expect(screen.getByText('剩余 90% · 额度')).toBeTruthy();
});

test('the finest Codex window supplies the label, not the most constrained one', () => {
  render(<RoleFatigueBadge provider="codex" quota={{ codex: { available: true, limits: [{ primary: { usedPercent: 20, windowDurationMins: 300 }, secondary: { usedPercent: 80, id: 'rolling' } }] } }} />);
  // A rolling window is finer than a 5-hour duration, so its own remaining percentage is shown.
  expect(screen.getByText('剩余 20% · 滚动')).toBeTruthy();
});

test('a duration-only Codex window renders its human label', () => {
  render(<RoleFatigueBadge provider="codex" quota={{ codex: { available: true, limits: [{ primary: { usedPercent: 20, windowDurationMins: 300 }, secondary: null }] } }} />);
  expect(screen.getByText('剩余 80% · 5 小时')).toBeTruthy();
});

test.each([
  'opencode/glm-5.3-flash', 'openai/gpt-5.6', 'anthropic/claude-opus-5', 'glm-5.3-flash',
  'opencode-go/', '', null, undefined,
])('model %s cannot claim OpenCode Go account quota', (model) => {
  render(<RoleFatigueBadge provider="opencode" model={model} serverId={null} quota={goQuota} />);
  expect(screen.getByText('额度未知')).toBeTruthy();
  expect(screen.queryByText(/剩余 \d+%/)).toBeNull();
});

test.each(['service:desktop-a', 'remote-instance-b', undefined])('instance %s has no verified Go account binding', (serverId) => {
  render(<RoleFatigueBadge provider="opencode" model="opencode-go/glm-5.3-flash" serverId={serverId} quota={goQuota} />);
  expect(screen.getByText('额度未知')).toBeTruthy();
});

test('multiple Go accounts remain unknown even for a Go model on the default instance', () => {
  render(<RoleFatigueBadge provider="opencode" model="opencode-go/glm-5.3-flash" serverId={null} quota={{ opencode: { goAccounts: [
    { status: 'available', windows: [{ usedPercent: 10 }] },
    { status: 'available', windows: [{ usedPercent: 90 }] },
  ] } }} />);
  expect(screen.getByText('额度未知')).toBeTruthy();
});

test('an unavailable Go account stays unknown even with matching target metadata', () => {
  render(<RoleFatigueBadge provider="opencode" model="opencode-go/glm-5.3-flash" serverId={null} quota={{ opencode: { goAccounts: [{ status: 'unauthorized', windows: [{ usedPercent: 20 }] }] } }} />);
  expect(screen.getByText('额度未知')).toBeTruthy();
});


const okProfile = (data: CredentialProfileQuota) => Promise.resolve(new Response(JSON.stringify({ success: true, data }), { headers: { 'Content-Type': 'application/json' } }));

test('roles using the same API key share one authoritative quota fetch and show a concise label', async () => {
  const quota = vi.spyOn(api.providers, 'credentialProfileQuota').mockImplementation(() => okProfile({ status: 'available', windows: [{ id: 'rolling', usedPercent: 75, resetsAt: 1791669600 }] }));
  render(<><RoleFatigueBadge provider="opencode" credentialId="go-shared-test" /><RoleFatigueBadge provider="opencode" credentialId="go-shared-test" /></>);
  await waitFor(() => expect(screen.getAllByText('剩余 25% · 滚动')).toHaveLength(2));
  expect(quota).toHaveBeenCalledTimes(1);
  expect(quota).toHaveBeenCalledWith('go-shared-test');
  // The verbose multi-sentence hint was dropped; the badge stays short.
  expect(screen.queryByText(/API 配置/)).toBeNull();
});

test('switching API profiles never displays the previous key remaining quota', async () => {
  const quota = vi.spyOn(api.providers, 'credentialProfileQuota').mockImplementation((id) => okProfile(id === 'go-before-switch' ? { status: 'available', windows: [{ id: 'weekly', usedPercent: 90, resetsAt: null }] } : { status: 'unavailable', windows: [] }));
  const view = render(<RoleFatigueBadge provider="opencode" credentialId="go-before-switch" />);
  await screen.findByText('剩余 10% · 周');
  view.rerender(<RoleFatigueBadge provider="opencode" credentialId="unsupported-after-switch" />);
  expect(screen.queryByText('剩余 10% · 周')).toBeNull();
  await screen.findByText('额度未知');
  expect(quota).toHaveBeenCalledWith('unsupported-after-switch');
});

test('an explicit null key overrides an older credential server binding', () => {
  const quota = vi.spyOn(api.providers, 'credentialProfileQuota');
  render(<RoleFatigueBadge provider="opencode" credentialId={null} serverId="credential:old-key" model="opencode-go/glm-5.3-flash" quota={goQuota} />);
  expect(screen.getByText('额度未知')).toBeTruthy();
  expect(quota).not.toHaveBeenCalled();
});

test('an execution with missing key metadata can read quota from its exact credential server binding', async () => {
  const quota = vi.spyOn(api.providers, 'credentialProfileQuota').mockImplementation(() => okProfile({ status: 'available', windows: [{ id: 'rolling', usedPercent: 25, resetsAt: null }] }));
  render(<RoleFatigueBadge provider="opencode" serverId="credential:bound-go-key" />);
  await screen.findByText('剩余 75% · 滚动');
  expect(quota).toHaveBeenCalledWith('bound-go-key');
});
