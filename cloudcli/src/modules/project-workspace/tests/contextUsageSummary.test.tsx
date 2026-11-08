import assert from 'node:assert/strict';

import { render, screen } from '@testing-library/react';
import { afterEach, test, vi } from 'vitest';

type Usage = { used: number; total: number | null };
const usage = vi.hoisted(() => ({ current: null as Usage | null }));

vi.mock('@/shared/hooks/useSessionTokenUsage', () => ({
  useSessionTokenUsage: () => usage.current,
}));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, values?: Record<string, unknown>) => (values ? `${key}:${JSON.stringify(values)}` : key),
  }),
}));

import ContextUsageSummary from '@/modules/project-workspace/ContextUsageSummary';

afterEach(() => {
  usage.current = null;
});

test('shows a capacity-unknown state until the service reports usage', () => {
  render(<ContextUsageSummary sessionId="session-a" />);

  const status = screen.getByRole('status');
  assert.equal(status.getAttribute('title'), 'contextUsage.titleUnknown');
  assert.match(status.textContent ?? '', /contextUsage\.unknown/);
});

test('shows used, capacity and percent as context statistics', () => {
  usage.current = { used: 40_000, total: 200_000 };
  render(<ContextUsageSummary sessionId="session-a" />);

  const status = screen.getByRole('status');
  assert.match(status.getAttribute('title') ?? '', /"used":"40K","total":"200K","percent":20/);
  assert.match(status.textContent ?? '', /contextUsage\.used:.*"used":"40K","total":"200K"/);
  assert.match(status.textContent ?? '', /contextUsage\.percent:.*"percent":20/);
});

test('keeps showing the used count when the capacity is not known', () => {
  usage.current = { used: 1_500, total: null };
  render(<ContextUsageSummary sessionId="session-a" />);

  const status = screen.getByRole('status');
  assert.match(status.getAttribute('title') ?? '', /"used":"1.5K"/);
  assert.match(status.textContent ?? '', /contextUsage\.usedNoTotal:.*"used":"1.5K"/);
});
