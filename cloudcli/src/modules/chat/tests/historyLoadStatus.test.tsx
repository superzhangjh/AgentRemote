import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { HistoryLoadStatus } from '@/modules/chat/transcript/HistoryLoadStatus';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (_key: string, options: { defaultValue: string }) => options.defaultValue }),
}));
afterEach(() => vi.useRealTimers());

test('history loading is immediate, explains a slow network, and offers retry after failure', () => {
  vi.useFakeTimers();
  const retry = vi.fn();
  const more = vi.fn();
  const view = render(<HistoryLoadStatus loading hasMore onRetry={retry} onLoadMore={more} />);
  expect(screen.getByRole('status').textContent).toContain('正在加载历史消息');
  expect(screen.queryByRole('button')).toBeNull();
  act(() => vi.advanceTimersByTime(8000));
  expect(screen.getByRole('status').textContent).toContain('网络较慢');
  view.rerender(<HistoryLoadStatus loading={false} error="offline" hasMore onRetry={retry} onLoadMore={more} />);
  fireEvent.click(screen.getByRole('button', { name: '重试' }));
  expect(retry).toHaveBeenCalledOnce();
  view.rerender(<HistoryLoadStatus loading hasMore onRetry={retry} onLoadMore={more} />);
  expect(screen.getByRole('status').textContent).toContain('正在加载历史消息');
  view.rerender(<HistoryLoadStatus loading={false} hasMore onRetry={retry} onLoadMore={more} />);
  fireEvent.click(screen.getByRole('button', { name: '加载更早的消息' }));
  expect(more).toHaveBeenCalledOnce();
  view.rerender(<HistoryLoadStatus loading={false} hasMore={false} onRetry={retry} onLoadMore={more} />);
  expect(view.container.textContent).toBe('');
});
