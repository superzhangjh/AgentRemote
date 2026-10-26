import assert from 'node:assert/strict';

import { render } from '@testing-library/react';
import { afterEach, test, vi } from 'vitest';

import { registerNativeBackHandler } from '@/shared/utils';
import { Dialog, DialogContent } from '@/shared/ui/Dialog';

const unsubscribers: Array<() => void> = [];
const back = () => (window as unknown as { AgentRemoteBackBridge: { handleBack: () => boolean } }).AgentRemoteBackBridge.handleBack();

afterEach(() => {
  for (const unsubscribe of unsubscribers.splice(0)) unsubscribe();
});

test('dialogs, settings and editors close before the workspace even after it re-registers', () => {
  const workspace = vi.fn(() => false);
  const editor = vi.fn(() => true);
  const settings = vi.fn(() => true);
  const dialog = vi.fn(() => true);
  unsubscribers.push(registerNativeBackHandler(editor, 1));
  const closeSettings = registerNativeBackHandler(settings, 2);
  const closeDialog = registerNativeBackHandler(dialog, 3);
  unsubscribers.push(closeSettings, closeDialog, registerNativeBackHandler(workspace));

  assert.equal(back(), true);
  assert.equal(dialog.mock.calls.length, 1);
  assert.equal(settings.mock.calls.length, 0);
  closeDialog();
  assert.equal(back(), true);
  assert.equal(settings.mock.calls.length, 1);
  assert.equal(editor.mock.calls.length, 0);
  closeSettings();
  assert.equal(back(), true);
  assert.equal(editor.mock.calls.length, 1);
  assert.equal(workspace.mock.calls.length, 0);
});

test('the latest dialog wins and unregistering every page removes the bridge', () => {
  const first = vi.fn(() => true);
  const second = vi.fn(() => true);
  const closeFirst = registerNativeBackHandler(first, 3);
  const closeSecond = registerNativeBackHandler(second, 3);
  assert.equal(back(), true);
  assert.equal(first.mock.calls.length, 0);
  assert.equal(second.mock.calls.length, 1);
  closeSecond();
  assert.equal(back(), true);
  assert.equal(first.mock.calls.length, 1);
  closeFirst();
  assert.equal((window as Window & { AgentRemoteBackBridge?: unknown }).AgentRemoteBackBridge, undefined);
});

test('a shared Dialog uses its existing close callback before returning to the list', () => {
  const workspace = vi.fn(() => true);
  const onOpenChange = vi.fn();
  const onEscapeKeyDown = vi.fn();
  unsubscribers.push(registerNativeBackHandler(workspace));
  const view = render(
    <Dialog open onOpenChange={onOpenChange}>
      <DialogContent onEscapeKeyDown={onEscapeKeyDown}>Confirmation</DialogContent>
    </Dialog>,
  );
  assert.equal(back(), true);
  assert.deepEqual(onOpenChange.mock.calls, [[false]]);
  assert.equal(onEscapeKeyDown.mock.calls.length, 1);
  assert.equal(workspace.mock.calls.length, 0);
  view.unmount();
  assert.equal(back(), true);
  assert.equal(workspace.mock.calls.length, 1);
});
