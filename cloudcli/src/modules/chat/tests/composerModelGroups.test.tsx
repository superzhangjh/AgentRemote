import { fireEvent, render, screen, within } from '@testing-library/react';
import { expect, test, vi } from 'vitest';
import ComposerModelMenu from '@/modules/chat/composer/ComposerModelMenu';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (_key: string, options: { defaultValue: string }) => options.defaultValue }),
}));

test('OpenCode channels have separate groups and selection preserves the channel prefix', () => {
  const select = vi.fn();
  render(<ComposerModelMenu effort="default" effortOptions={[]} onSelectEffort={vi.fn()}
    model="opencode-go/shared" modelOptions={[
      { value: 'opencode/shared', label: 'Shared Zen' },
      { value: 'opencode-go/shared', label: 'Shared Go' },
      { value: 'custom/model', label: 'Custom' },
      { value: 'opencode-go/second', label: 'Second Go' },
    ]} onSelectModel={select} modelsLoading={false} />);
  fireEvent.click(screen.getByRole('button', { name: 'Select model and reasoning effort' }));
  fireEvent.click(screen.getByRole('menuitem', { name: 'Shared Go' }));
  const go = screen.getByRole('group', { name: 'OpenCode Go' });
  const zen = screen.getByRole('group', { name: 'OpenCode Zen' });
  expect(within(go).getAllByRole('menuitemradio')).toHaveLength(2);
  expect(within(go).queryByText('Shared Zen')).toBeNull();
  fireEvent.click(within(zen).getByText('Shared Zen'));
  expect(select).toHaveBeenLastCalledWith('opencode/shared');
  fireEvent.click(within(go).getByText('Shared Go'));
  expect(select).toHaveBeenLastCalledWith('opencode-go/shared');
});
