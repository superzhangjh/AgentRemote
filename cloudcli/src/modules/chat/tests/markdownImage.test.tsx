import { fireEvent, render, screen, waitFor, within, cleanup } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { Markdown } from '@/modules/chat/transcript/Markdown';
import { api } from '@/shared/api';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

/** Installs jsdom object-URL stubs while keeping the native URL constructor. */
function stubObjectUrls() {
  const createObjectURL = vi.fn(() => 'blob:local-image');
  const revokeObjectURL = vi.fn();
  const NativeUrl = URL;
  class StubUrl extends NativeUrl {
    static createObjectURL = createObjectURL;
    static revokeObjectURL = revokeObjectURL;
  }
  vi.stubGlobal('URL', StubUrl);
  return { createObjectURL, revokeObjectURL };
}

async function renderLocalMarkdown(markdown: string) {
  const objectUrls = stubObjectUrls();
  const request = vi.spyOn(api.assets, 'localImage').mockResolvedValue(new Response(new Blob(['image'])));
  const view = render(<Markdown>{markdown}</Markdown>);
  return { ...view, request, ...objectUrls };
}

test('local Markdown images load through authenticated API and open a lightbox', async () => {
  const { unmount, request, revokeObjectURL } = await renderLocalMarkdown(
    '![设计图](/Users/test/.codex/generated_images/design.png)',
  );
  await waitFor(() => expect(screen.getByAltText('设计图').getAttribute('src')).toBe('blob:local-image'));
  expect(request).toHaveBeenCalledWith('/Users/test/.codex/generated_images/design.png', expect.objectContaining({ signal: expect.any(AbortSignal) }));
  fireEvent.click(screen.getByRole('button', { name: '查看图片：设计图' }));
  expect(screen.getByRole('dialog')).toBeTruthy();
  fireEvent.keyDown(document, { key: 'Escape' });
  expect(screen.queryByRole('dialog')).toBeNull();
  unmount();
  expect(revokeObjectURL).toHaveBeenCalledWith('blob:local-image');
});

test('bare local image paths in prose become previews', async () => {
  const { request } = await renderLocalMarkdown('截图在这里：/Users/test/Desktop/Screenshot_2026.png，请查看。');
  await waitFor(() => expect(screen.getByAltText('Screenshot_2026.png').getAttribute('src')).toBe('blob:local-image'));
  expect(request).toHaveBeenCalledWith('/Users/test/Desktop/Screenshot_2026.png', expect.anything());
});

test('inline-code local image paths become previews', async () => {
  const { request } = await renderLocalMarkdown('图片：`/Users/test/Downloads/微信图片_2026-04-22.png`');
  await waitFor(() => expect(screen.getByAltText('微信图片_2026-04-22.png').getAttribute('src')).toBe('blob:local-image'));
  expect(request).toHaveBeenCalledWith('/Users/test/Downloads/微信图片_2026-04-22.png', expect.anything());
});

test('file URLs are decoded before requesting the local image', async () => {
  const { request } = await renderLocalMarkdown('![设计图](file:///Users/test/Pictures/design%20one.png)');
  await waitFor(() => expect(screen.getByAltText('设计图').getAttribute('src')).toBe('blob:local-image'));
  expect(request).toHaveBeenCalledWith('/Users/test/Pictures/design one.png', expect.anything());
});

test('remote images remain direct URLs and are not fetched as local files', async () => {
  render(<Markdown>{'![remote](https://example.com/design.png)'}</Markdown>);
  expect(screen.getByAltText('remote').getAttribute('src')).toBe('https://example.com/design.png');
});

test('web paths that merely end in an image extension stay text', () => {
  render(<Markdown>{'接口 `\/api/assets/images/a.png` 与 /api/assets/images/b.png'}</Markdown>);
  expect(screen.queryByRole('img')).toBeNull();
  expect(screen.getByText('/api/assets/images/a.png')).toBeTruthy();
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
