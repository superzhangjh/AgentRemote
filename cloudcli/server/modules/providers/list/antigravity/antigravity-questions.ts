import type { AnyRecord, ProviderPermissionDecision } from '@/shared/types.js';
import { readObjectRecord } from '@/shared/utils.js';
import { readAntigravityStepIndex } from '@/modules/providers/list/antigravity/antigravity-steps.js';

/** Runtime uses native waiting interactions, rather than planner tool-call arguments. */
export function readAntigravityQuestion(step: AnyRecord, fallbackIndex: number) {
  if (step.status !== 'CORTEX_STEP_STATUS_WAITING' && step.status !== 'WAITING') return null;
  // A waiting step normally exposes the interaction, but some language-server
  // revisions only annotate the step payload. Fall back to `askQuestion` only
  // when no interaction was reported, so an explicitly empty request cannot be
  // reopened from stale payload data.
  const interaction = readObjectRecord(step.requestedInteraction);
  const ask = readObjectRecord(interaction
    ? interaction.askQuestion
    : step.askQuestion);
  if (!Array.isArray(ask?.questions) || !ask.questions.length) return null;
  const info = readObjectRecord(readObjectRecord(step.metadata)?.sourceTrajectoryStepInfo);
  if (typeof info?.trajectoryId !== 'string') return null;
  const questions = ask.questions.map(readObjectRecord).filter((q): q is AnyRecord => Boolean(q && typeof q.question === 'string'));
  if (!questions.length) return null;
  return { trajectoryId: info.trajectoryId, stepIndex: readAntigravityStepIndex(step, fallbackIndex), questions };
}

/** Runtime maps the shared question panel's label answers onto native option IDs. */
export function buildAntigravityQuestionResponse(questions: AnyRecord[], decision: ProviderPermissionDecision): AnyRecord {
  const answers = readObjectRecord(readObjectRecord(decision.updatedInput)?.answers) ?? {};
  return {
    ...(!decision.allow ? { cancelled: true } : {}),
    responses: questions.map((question) => {
      const answer = typeof answers[question.question] === 'string' ? answers[question.question] as string : '';
      const options = (Array.isArray(question.options) ? question.options : []).map(readObjectRecord).filter((o): o is AnyRecord => Boolean(o));
      let remainder = answer;
      const selectedOptionIds: string[] = [];
      // The shared panel joins selections with ", ". Match complete labels first,
      // longest first, so commas inside an option remain part of that option.
      for (const option of [...options].sort((a, b) => String(b.text).length - String(a.text).length)) {
        if (typeof option.text !== 'string' || typeof option.id !== 'string') continue;
        const start = remainder.indexOf(option.text);
        const end = start + option.text.length;
        if (start < 0 || (start !== 0 && remainder.slice(start - 2, start) !== ', ')
          || (end !== remainder.length && remainder.slice(end, end + 2) !== ', ')) continue;
        selectedOptionIds.push(option.id);
        remainder = `${remainder.slice(0, start)}${remainder.slice(end)}`.replace(/^, |, $/g, '').replace(', , ', ', ');
      }
      return { ...question, selectedOptionIds, writeInResponse: remainder, skipped: !answer };
    }),
  };
}
