import assert from 'node:assert/strict';

import { fireEvent, render, screen } from '@testing-library/react';
import { test } from 'vitest';

import MessageComponent from '@/modules/chat/transcript/MessageComponent';
import { UiPreferencesProvider } from '@/shared/context/UiPreferencesContext';
import type { ChatMessage, DiffLine, RunFailure } from '@/shared/types';

/**
 * A user turn whose run errored or was interrupted offers a resend control on
 * its own bubble, so the prompt can be dispatched again without retyping it.
 * The control must appear only on that turn and only while such an outcome is
 * known.
 */

const createDiff = (): DiffLine[] => [];

const userMessage = (content = 'Retry this prompt'): ChatMessage => ({
  type: 'user',
  content,
  timestamp: '2026-08-21T10:00:00.000Z',
});

const renderMessage = (
  message: ChatMessage,
  onResendMessage?: (message: ChatMessage, reason: RunFailure) => void,
  resendFailure?: RunFailure,
) => (
  <UiPreferencesProvider>
    <MessageComponent
      message={message}
      prevMessage={null}
      createDiff={createDiff}
      provider="claude"
      onResendMessage={onResendMessage}
      resendFailure={resendFailure}
    />
  </UiPreferencesProvider>
);

test('an errored user turn offers a resend that re-sends that message', () => {
  const message = userMessage();
  const resends: Array<{ message: ChatMessage; reason: RunFailure }> = [];
  render(renderMessage(message, (sent, reason) => resends.push({ message: sent, reason }), 'error'));

  const button = screen.getByRole('button', { name: 'message.resend' });
  assert.equal(button.getAttribute('title'), 'message.resendError');

  fireEvent.click(button);
  assert.deepEqual(resends, [{ message, reason: 'error' }]);
});

test('an interrupted user turn offers a resend labelled as interrupted', () => {
  render(renderMessage(userMessage(), () => undefined, 'interrupted'));

  const button = screen.getByRole('button', { name: 'message.resend' });
  assert.equal(button.getAttribute('title'), 'message.resendInterrupted');
});

test('a refused send offers a resend labelled as an error', () => {
  render(renderMessage(userMessage(), () => undefined, 'send_failed'));

  const button = screen.getByRole('button', { name: 'message.resend' });
  assert.equal(button.getAttribute('title'), 'message.resendError');
});

test('a healthy user turn has no resend control', () => {
  render(renderMessage(userMessage(), () => undefined));

  assert.equal(screen.queryByRole('button', { name: 'message.resend' }), null);
});
