import type { ChatMessage } from '@/shared/types';

type AsyncQuestionPromptVisibility = {
  /** The newest unanswered async question, or null when none is open. */
  question: ChatMessage | null;
  /** True while the viewed session has a run in flight. */
  isProcessing: boolean;
  /** False when an answer is already queued and cannot be sent right now. */
  hasAnswerChannel: boolean;
  /** The question id the user just answered or skipped, retired for this view. */
  dismissedQuestionId: string | null;
};

/**
 * Finds the newest async question that no later user turn has answered, so the
 * transcript offers exactly one open prompt even when the model asked several.
 * Used by chat's ChatInterface.
 */
export function findPendingAsyncQuestion(messages: ChatMessage[]): ChatMessage | null {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (!message.asyncQuestions?.length) {
      continue;
    }
    // A user turn after the question is its answer; older questions the user
    // already moved past stay retired even if a newer one is still open.
    const answered = messages.slice(index + 1).some((later) => later.type === 'user');
    return answered ? null : message;
  }
  return null;
}

/**
 * Decides whether the end-of-transcript async question card should be painted:
 * only for an unanswered question, once the run has settled, when an answer can
 * actually be sent, and until the user retires it. Used by chat's ChatInterface.
 */
export function isAsyncQuestionPromptVisible(input: AsyncQuestionPromptVisibility): boolean {
  if (!input.question || input.isProcessing || !input.hasAnswerChannel) {
    return false;
  }
  return String(input.question.id ?? input.question.timestamp) !== input.dismissedQuestionId;
}
