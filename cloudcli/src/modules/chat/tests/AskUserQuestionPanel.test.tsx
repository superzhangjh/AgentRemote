import assert from 'node:assert/strict';

import { fireEvent, render, screen } from '@testing-library/react';
import { test, vi } from 'vitest';

import { AskUserQuestionPanel } from '@/modules/chat/tools/InteractiveRenderers/AskUserQuestionPanel';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string, options?: { defaultValue?: string }) => options?.defaultValue ?? key }) }));

// jsdom does not guarantee requestAnimationFrame; the panel's mount animation
// uses it during the first effect, so provide a synchronous shim.
if (typeof globalThis.requestAnimationFrame !== 'function') {
  globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => {
    cb(0);
    return 0;
  }) as typeof requestAnimationFrame;
}

function decisionAnswers(onDecision: ReturnType<typeof vi.fn>): Record<string, string> {
  const [, decision] = onDecision.mock.calls[0] as [string, { updatedInput: { answers: Record<string, string> } }];
  return decision.updatedInput.answers;
}

test('clicking a single-select option and submitting records the chosen label', () => {
  const onDecision = vi.fn();
  render(
    <AskUserQuestionPanel
      request={{
        requestId: 'req-1',
        toolName: 'AskUserQuestion',
        input: {
          questions: [
            {
              question: 'Which language?',
              header: 'Language',
              options: [{ label: 'TypeScript' }, { label: 'Python' }],
            },
          ],
        },
      }}
      onDecision={onDecision}
    />,
  );

  fireEvent.click(screen.getByText('TypeScript'));
  fireEvent.click(screen.getByRole('button', { name: /submit/i }));

  assert.equal(onDecision.mock.calls.length, 1);
  assert.equal(onDecision.mock.calls[0][0], 'req-1');
  assert.deepEqual(decisionAnswers(onDecision), { 'Which language?': 'TypeScript' });
  assert.equal((onDecision.mock.calls[0][1] as { allow: boolean }).allow, true);
});

test('submitting a question locks the button and shows a spinner until the request leaves', () => {
  const onDecision = vi.fn();
  render(
    <AskUserQuestionPanel
      request={{
        requestId: 'req-pending',
        toolName: 'AskUserQuestion',
        input: {
          questions: [
            { question: 'Which language?', options: [{ label: 'TypeScript' }] },
          ],
        },
      }}
      onDecision={onDecision}
    />,
  );

  fireEvent.click(screen.getByText('TypeScript'));
  const submit = screen.getByRole('button', { name: /submit/i });
  fireEvent.click(submit);
  fireEvent.click(submit);

  assert.equal(onDecision.mock.calls.length, 1, 'a double tap must send one decision');
  assert.equal(submit.getAttribute('aria-busy'), 'true');
  assert.equal((submit as HTMLButtonElement).disabled, true);
  assert.ok(submit.querySelector('svg'), 'the pending button shows a spinner');
});

test('a multi-select question joins multiple clicked labels with ", "', () => {
  const onDecision = vi.fn();
  render(
    <AskUserQuestionPanel
      request={{
        requestId: 'req-2',
        toolName: 'AskUserQuestion',
        input: {
          questions: [
            {
              question: 'Pick some?',
              multiSelect: true,
              options: [{ label: 'A' }, { label: 'B' }, { label: 'C' }],
            },
          ],
        },
      }}
      onDecision={onDecision}
    />,
  );

  fireEvent.click(screen.getByText('A'));
  fireEvent.click(screen.getByText('C'));
  fireEvent.click(screen.getByRole('button', { name: /submit/i }));

  assert.deepEqual(decisionAnswers(onDecision), { 'Pick some?': 'A, C' });
});

test('the Other option submits the typed custom answer', () => {
  const onDecision = vi.fn();
  render(
    <AskUserQuestionPanel
      request={{
        requestId: 'req-3',
        toolName: 'AskUserQuestion',
        input: {
          questions: [
            { question: 'Which language?', options: [{ label: 'TypeScript' }, { label: 'Python' }] },
          ],
        },
      }}
      onDecision={onDecision}
    />,
  );

  fireEvent.click(screen.getByText('Other...'));
  fireEvent.change(screen.getByPlaceholderText('chat:misc.typeAnswer'), {
    target: { value: 'Rust' },
  });
  fireEvent.click(screen.getByRole('button', { name: /submit/i }));

  assert.deepEqual(decisionAnswers(onDecision), { 'Which language?': 'Rust' });
});

test('Skip submits an empty answer map', () => {
  const onDecision = vi.fn();
  render(
    <AskUserQuestionPanel
      request={{
        requestId: 'req-4',
        toolName: 'AskUserQuestion',
        input: {
          questions: [{ question: 'Which language?', options: [{ label: 'TypeScript' }] }],
        },
      }}
      onDecision={onDecision}
    />,
  );

  fireEvent.click(screen.getByRole('button', { name: /skip/i }));

  assert.deepEqual(decisionAnswers(onDecision), {});
});

test('collapsing a question preserves selected answers and a new request opens expanded', () => {
  const onDecision = vi.fn();
  const input = { questions: [{ question: 'Which language?', options: [{ label: 'TypeScript' }, { label: 'Python' }] }] };
  const view = render(<AskUserQuestionPanel request={{ requestId: 'collapse-1', toolName: 'AskUserQuestion', input }} onDecision={onDecision} />);
  fireEvent.click(screen.getByText('TypeScript'));
  const collapse = screen.getByRole('button', { name: 'Collapse question' });
  const body = document.getElementById(collapse.getAttribute('aria-controls')!);
  fireEvent.click(collapse);
  assert.equal(body?.hidden, true);
  assert.equal(screen.queryByRole('button', { name: /submit/i }), null);
  assert.equal(onDecision.mock.calls.length, 0);
  fireEvent.click(screen.getByRole('button', { name: 'Expand question' }));
  assert.equal(body?.hidden, false);
  assert.equal(screen.getByRole('button', { name: /TypeScript/ }).getAttribute('aria-pressed'), 'true');
  fireEvent.click(screen.getByRole('button', { name: 'Collapse question' }));
  view.rerender(<AskUserQuestionPanel request={{ requestId: 'collapse-2', toolName: 'AskUserQuestion', input }} onDecision={onDecision} />);
  assert.ok(screen.getByRole('button', { name: 'Collapse question' }));
  assert.equal(body?.hidden, false);
});
