import { act, render, screen } from '@testing-library/react';
import { expect, test, vi } from 'vitest';

import ActivityIndicator from '@/modules/chat/composer/ActivityIndicator';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (_key: string, options: { defaultValue: string }) => options.defaultValue }),
}));

test('unknown execution state stays neutral until the provider reports progress', () => {
  vi.useFakeTimers();
  try {
    const activity = { statusText: null, canInterrupt: true, startedAt: Date.now() };
    const view = render(<ActivityIndicator activity={activity} />);
    expect(screen.getByText('等待执行状态…')).toBeTruthy();
    act(() => { vi.advanceTimersByTime(30_000); });
    expect(screen.getByText('等待执行状态…')).toBeTruthy();
    view.rerender(<ActivityIndicator activity={{ ...activity, statusText: '消息已提交，等待模型响应' }} />);
    expect(screen.getByText('消息已提交，等待模型响应…')).toBeTruthy();
  } finally {
    vi.useRealTimers();
  }
});
