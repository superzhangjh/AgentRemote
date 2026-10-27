import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { Markdown } from '@/modules/chat/transcript/Markdown';
import { api } from '@/shared/api';

afterEach(() => vi.unstubAllGlobals());

test('local Markdown images load through authenticated API and open a lightbox', async () => {
  const createObjectURL = vi.fn(() => 'blob:local-image');
  const revokeObjectURL = vi.fn();
  vi.stubGlobal('URL', { createObjectURL, revokeObjectURL });
  const request = vi.spyOn(api.assets, 'localImage').mockResolvedValue(new Response(new Blob(['image'])));
  const { unmount } = render(<Markdown>{'![设计图](/Users/test/.codex/generated_images/design.png)'}</Markdown>);
  await waitFor(() => expect(screen.getByAltText('设计图').getAttribute('src')).toBe('blob:local-image'));
  expect(request).toHaveBeenCalledWith('/Users/test/.codex/generated_images/design.png', expect.objectContaining({ signal: expect.any(AbortSignal) }));
  fireEvent.click(screen.getByRole('button', { name: '查看图片：设计图' }));
  expect(screen.getByRole('dialog')).toBeTruthy();
  fireEvent.keyDown(document, { key: 'Escape' });
  expect(screen.queryByRole('dialog')).toBeNull();
  unmount();
  expect(revokeObjectURL).toHaveBeenCalledWith('blob:local-image');
});

test('remote images remain direct URLs', () => {
  render(<Markdown>{'![remote](https://example.com/design.png)'}</Markdown>);
  expect(screen.getByAltText('remote').getAttribute('src')).toBe('https://example.com/design.png');
});

test('lightbox closes on a backdrop click but not when the image is tapped', () => {
  render(<Markdown>{'![remote](https://example.com/design.png)'}</Markdown>);
  fireEvent.click(screen.getByRole('button', { name: '查看图片：remote' }));

  const dialog = screen.getByRole('dialog');
  // Tapping the image itself must not dismiss the enlarged view.
  fireEvent.click(within(dialog).getByAltText('remote'));
  expect(screen.getByRole('dialog')).toBeTruthy();
  // A backdrop click still closes it.
  fireEvent.click(dialog);
  expect(screen.queryByRole('dialog')).toBeNull();
});
