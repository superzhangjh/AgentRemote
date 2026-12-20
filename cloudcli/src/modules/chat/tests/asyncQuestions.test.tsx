import assert from 'node:assert/strict';

import { fireEvent, render, screen } from '@testing-library/react';
import { test, vi } from 'vitest';

import { AsyncQuestionPrompt } from '@/modules/chat/composer/AsyncQuestionPrompt';
import {
  findPendingAsyncQuestion,
  isAsyncQuestionPromptVisible,
} from '@/modules/chat/utils/asyncQuestionPrompt';
import type { ChatMessage } from '@/shared/types';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string, options?: { defaultValue?: string }) => options?.defaultValue ?? key }) }));

const questionMessage = (id: string, timestamp: string, prompt = 'Which target?'): ChatMessage => ({
  id,
  type: 'assistant',
  timestamp,
  content: prompt,
  asyncQuestions: [{ question: prompt, options: [{ label: 'Phone' }, { label: 'Desktop' }] }],
});

const userMessage = (timestamp: string, content = 'Which target?\nPhone'): ChatMessage => ({
  type: 'user',
  timestamp,
  content,
});

test('the newest unanswered question is the one offered', () => {
  const pending = findPendingAsyncQuestion([
    questionMessage('q1', '2026-10-03T17:29:31.286Z', 'First?'),
    userMessage('2026-10-03T17:30:02.000Z', 'First?\nPhone'),
    questionMessage('q2', '2026-10-03T17:31:00.000Z', 'Second?'),
  ]);
  assert.equal(pending?.id, 'q2');
});

test('a question answered by a later user turn is no longer pending', () => {
  const pending = findPendingAsyncQuestion([
    questionMessage('q1', '2026-10-03T17:29:31.286Z'),
    userMessage('2026-10-03T17:30:02.000Z'),
  ]);
  assert.equal(pending, null);
});

test('the prompt stays hidden while the run is in flight and appears once it settles', () => {
  const question = questionMessage('q1', '2026-10-03T17:29:31.286Z');
  assert.equal(isAsyncQuestionPromptVisible({
    question, isProcessing: true, hasAnswerChannel: true, dismissedQuestionId: null,
  }), false);
  assert.equal(isAsyncQuestionPromptVisible({
    question, isProcessing: false, hasAnswerChannel: true, dismissedQuestionId: null,
  }), true);
});

test('the prompt stays hidden without an answer channel or after dismissal', () => {
  const question = questionMessage('q1', '2026-10-03T17:29:31.286Z');
  assert.equal(isAsyncQuestionPromptVisible({
    question, isProcessing: false, hasAnswerChannel: false, dismissedQuestionId: null,
  }), false);
  assert.equal(isAsyncQuestionPromptVisible({
    question, isProcessing: false, hasAnswerChannel: true, dismissedQuestionId: 'q1',
  }), false);
});

test('submitting a choice sends ordinary answer text and retires the card', () => {
  const onAnswer = vi.fn(() => true);
  const onDismiss = vi.fn();
  render(
    <AsyncQuestionPrompt
      question={questionMessage('q1', '2026-10-03T17:29:31.286Z')}
      onAnswerQuestions={onAnswer}
      onDismiss={onDismiss}
    />,
  );
  fireEvent.click(screen.getByRole('button', { name: /Phone/ }));
  fireEvent.click(screen.getByRole('button', { name: /Submit/ }));
  assert.deepEqual(onAnswer.mock.calls, [['Which target?\nPhone']]);
  assert.deepEqual(onDismiss.mock.calls, [['q1']]);
});

test('a refused answer keeps the card selectable and is not dismissed', () => {
  const onAnswer = vi.fn(() => false);
  const onDismiss = vi.fn();
  render(
    <AsyncQuestionPrompt
      question={questionMessage('q1', '2026-10-03T17:29:31.286Z')}
      onAnswerQuestions={onAnswer}
      onDismiss={onDismiss}
    />,
  );
  fireEvent.click(screen.getByRole('button', { name: /Other/ }));
  fireEvent.change(screen.getByPlaceholderText('chat:misc.typeAnswer'), { target: { value: 'Tablet' } });
  fireEvent.click(screen.getByRole('button', { name: /Submit/ }));
  assert.deepEqual(onAnswer.mock.calls, [['Which target?\nTablet']]);
  assert.equal(onDismiss.mock.calls.length, 0);
  assert.ok(screen.getByRole('button', { name: /Submit/ }));
});

test('skipping retires the card without sending an empty chat input', () => {
  const onAnswer = vi.fn(() => true);
  const onDismiss = vi.fn();
  render(
    <AsyncQuestionPrompt
      question={questionMessage('q1', '2026-10-03T17:29:31.286Z')}
      onAnswerQuestions={onAnswer}
      onDismiss={onDismiss}
    />,
  );
  fireEvent.click(screen.getByRole('button', { name: /skip/i }));
  assert.equal(onAnswer.mock.calls.length, 0);
  assert.deepEqual(onDismiss.mock.calls, [['q1']]);
});
