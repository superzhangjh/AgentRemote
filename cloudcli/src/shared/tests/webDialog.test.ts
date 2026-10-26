import { fireEvent, screen } from '@testing-library/dom';
import { expect, test } from 'vitest';

import { showWebDialog } from '@/shared/ui/webDialog';

test('web confirmation cannot accept when cancelled and shows literal message text', async () => {
  HTMLDialogElement.prototype.showModal = function () { this.setAttribute('open', ''); };
  HTMLDialogElement.prototype.close = function () { this.removeAttribute('open'); this.dispatchEvent(new Event('close')); };
  const response = showWebDialog('<script>删除项目？</script>', true);
  const dialog = screen.getByRole('dialog');
  expect(dialog.textContent).toContain('<script>删除项目？</script>');
  expect(dialog.querySelector('script')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '取消' }));
  expect(await response).toBe(false);
  const accepted = showWebDialog('继续？', true);
  fireEvent.click(screen.getByRole('button', { name: '确认' }));
  expect(await accepted).toBe(true);
});
