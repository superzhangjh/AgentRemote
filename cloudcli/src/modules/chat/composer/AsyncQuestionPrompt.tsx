import type { ChatMessage } from '@/shared/types';
import { AskUserQuestionPanel } from '@/modules/chat/tools/InteractiveRenderers/AskUserQuestionPanel';

type AsyncQuestionPromptProps = {
  /** The newest async question awaiting an answer. */
  question: ChatMessage;
  /** Sends the answer as ordinary chat input. */
  onAnswerQuestions: (content: string) => boolean;
  /** Retires the card locally once an answer or skip is accepted. */
  onDismiss: (questionId: string) => void;
};

/**
 * Rendered by chat's ChatComposer in the same floating slot as blocking
 * permission prompts. Codex asks an async question mid-run so the model can
 * keep working, so the actionable card waits until the turn settles and then
 * appears above the input.
 */
export function AsyncQuestionPrompt({ question, onAnswerQuestions, onDismiss }: AsyncQuestionPromptProps) {
  const questions = question.asyncQuestions ?? [];
  const questionId = String(question.id ?? question.timestamp);

  return (
    <AskUserQuestionPanel
      request={{ requestId: questionId, toolName: 'AskUserQuestion', input: { questions } }}
      autoFocus={false}
      onDecision={(_requestId, decision) => {
        const answers = (decision.updatedInput as { answers?: Record<string, string> } | undefined)?.answers ?? {};
        const content = Object.entries(answers).map(([question, answer]) => `${question}\n${answer}`).join('\n\n');
        if (!content || onAnswerQuestions(content)) {
          onDismiss(questionId);
        }
      }}
    />
  );
}
