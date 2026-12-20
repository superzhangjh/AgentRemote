import { fireEvent, render, screen } from '@testing-library/react';
import { expect, test, vi } from 'vitest';

import PermissionRequestsBanner from '@/modules/chat/composer/PermissionRequestsBanner';
import { AskUserQuestionPanel } from '@/modules/chat/tools/InteractiveRenderers/AskUserQuestionPanel';
import { PlanDisplay } from '@/modules/chat/tools/PlanDisplay';
import PermissionContext from '@/modules/chat/context/PermissionContext';
import type { PendingPermissionRequest } from '@/shared/types';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string, options?: { defaultValue?: string }) => options?.defaultValue ?? key }) }));

const question: PendingPermissionRequest = { requestId: 'question-a', toolName: 'AskUserQuestion', input: { questions: [{ question: '选择目标', options: [{ label: 'Phone' }, { label: 'Desktop' }] }] } };

test('multiple tool approvals retain the request identity while their decision bar stays outside the body', () => {
  const decide = vi.fn();
  render(<PermissionRequestsBanner pendingPermissionRequests={[{ requestId: 'request-a', toolName: 'Bash', input: { command: 'npm test' } }, { requestId: 'request-b', toolName: 'Edit', input: { file_path: '/tmp/test' } }]} handlePermissionDecision={decide} handleGrantToolPermission={vi.fn(() => ({ success: true }))} />);
  const action = screen.getByRole('button', { name: 'Allow once' });
  expect(action.closest('.chat-tool-approval-footer')).not.toBeNull();
  expect(action.closest('.chat-tool-approval-body')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Approval 2: Edit' }));
  fireEvent.click(screen.getByRole('button', { name: 'Allow once' }));
  expect(decide).toHaveBeenCalledWith('request-b', { allow: true });
  fireEvent.click(screen.getByRole('button', { name: 'Approval 1: Bash' }));
  fireEvent.click(screen.getByRole('button', { name: 'Deny' }));
  expect(decide).toHaveBeenCalledWith('request-a', { allow: false, message: 'chat:misc.userDeniedTool' });
});

test('question choices scroll separately from submit, and keyboard submit cannot send an empty answer', () => {
  const decide = vi.fn();
  const { container } = render(<AskUserQuestionPanel request={question} onDecision={decide} autoFocus={false} />);
  const panel = container.querySelector('.chat-question-panel')!;
  expect(screen.getByRole('button', { name: /Phone/ }).closest('.chat-question-body')).not.toBeNull();
  expect(screen.getByRole('button', { name: /Submit/ }).closest('.chat-question-body')).toBeNull();
  fireEvent.keyDown(panel, { key: 'Enter' });
  expect(decide).not.toHaveBeenCalled();
  fireEvent.keyDown(panel, { key: '1' });
  fireEvent.keyDown(panel, { key: 'Enter' });
  expect(decide).toHaveBeenCalledWith('question-a', { allow: true, updatedInput: { ...question.input as object, answers: { '选择目标': 'Phone' } } });
});

test('disabled question panels reject touch and keyboard decisions', () => {
  const decide = vi.fn();
  const { container } = render(<AskUserQuestionPanel request={question} onDecision={decide} disabled autoFocus={false} />);
  const panel = container.querySelector('.chat-question-panel')!;
  fireEvent.click(screen.getByRole('button', { name: /Phone/ }));
  fireEvent.click(screen.getByRole('button', { name: /skip/i }));
  fireEvent.keyDown(panel, { key: '1' });
  fireEvent.keyDown(panel, { key: 'Enter' });
  fireEvent.keyDown(panel, { key: 'Escape' });
  expect(decide).not.toHaveBeenCalled();
  expect(screen.getByRole('button', { name: /Phone/ }).getAttribute('aria-pressed')).toBe('false');
});

test('switching between tool and question approvals retains the question draft', () => {
  const decide = vi.fn();
  render(<PermissionRequestsBanner pendingPermissionRequests={[question, { requestId: 'request-b', toolName: 'Bash', input: { command: 'npm test' } }]} handlePermissionDecision={decide} handleGrantToolPermission={vi.fn(() => ({ success: true }))} />);
  fireEvent.click(screen.getByRole('button', { name: /Phone/ }));
  fireEvent.click(screen.getByRole('button', { name: 'Approval 2: Bash' }));
  expect(screen.queryByRole('button', { name: /Submit/ })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Approval 1: AskUserQuestion' }));
  expect(screen.getByRole('button', { name: /Phone/ }).getAttribute('aria-pressed')).toBe('true');
  fireEvent.click(screen.getByRole('button', { name: /Submit/ }));
  expect(decide).toHaveBeenCalledWith('question-a', { allow: true, updatedInput: { ...question.input as object, answers: { '选择目标': 'Phone' } } });
});

test('pending plan approvals keep their decision bar separate and send the plan request identity', () => {
  const decide = vi.fn();
  render(<PermissionContext.Provider value={{ pendingPermissionRequests: [{ requestId: 'plan-request', toolName: 'ExitPlanMode' }], handlePermissionDecision: decide }}><PlanDisplay title="实施计划" content={'计划内容\n'.repeat(100)} defaultOpen toolName="ExitPlanMode" /></PermissionContext.Provider>);
  const action = screen.getByRole('button', { name: /Build/ });
  expect(action.closest('.chat-plan-approval')).not.toBeNull();
  expect(action.closest('.chat-plan-body')).toBeNull();
  fireEvent.click(action);
  expect(decide).toHaveBeenCalledWith('plan-request', { allow: true });
});
