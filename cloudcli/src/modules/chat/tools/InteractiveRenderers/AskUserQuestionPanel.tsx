import React, { useState, useCallback, useRef, useEffect, useId } from 'react';
import { useTranslation } from 'react-i18next';
import { ChevronDown, ChevronUp, LoaderCircle } from 'lucide-react';

import type { PermissionPanelProps, Question } from '@/shared/types';
import '@/modules/chat/composer/approval.css';

/** Stable fallback so the memoized handlers below are not invalidated on every
 *  render by a fresh `[]` literal when a request carries no questions. */
const NO_QUESTIONS: Question[] = [];

/**
 * Used by PermissionRequestsBanner for blocking questions and MessageComponent
 * for async deliveries answered through ordinary chat input.
 */
export const AskUserQuestionPanel: React.FC<PermissionPanelProps & { autoFocus?: boolean; disabled?: boolean }> = ({
  request,
  onDecision,
  autoFocus = true,
  disabled = false,
}) => {
  const { t } = useTranslation();
  const input = request.input as { questions?: Question[] } | undefined;
  const questions: Question[] = input?.questions ?? NO_QUESTIONS;

  // Keep the visible question while the user navigates a multi-question request.
  const [currentStep, setCurrentStep] = useState(0);
  // Preserve each question's choices when moving between steps.
  const [selections, setSelections] = useState<Map<number, Set<string>>>(() => new Map());
  // Retain custom answers independently from the preset option labels.
  const [otherTexts, setOtherTexts] = useState<Map<number, string>>(() => new Map());
  // Only include a custom answer after the user enables its option.
  const [otherActive, setOtherActive] = useState<Map<number, boolean>>(() => new Map());

  // Hide the floating card while reading history, retaining answers for this request.
  const [collapsedRequestId, setCollapsedRequestId] = useState<string | null>(null);
  const collapsed = collapsedRequestId === request.requestId;
  const questionContentId = useId();
  // The decision frame is fire-and-forget, so the button owns its own pending
  // state: it spins and ignores further taps until the server resolves the
  // request or the safety timeout releases it for a retry.
  //
  // Both values are keyed by request id: a replacement request must never
  // inherit the previous one's spinner, and the ref mirrors the state
  // synchronously because two taps in one tick both see the pre-render value.
  const [submittingRequestId, setSubmittingRequestId] = useState<string | null>(null);
  const submitLock = useRef<string | null>(null);
  const isSubmitting = submittingRequestId === request.requestId;

  // A dropped frame must not leave the card spinning forever; the retry hook
  // re-sends on reconnect, and this lets the user press Submit again.
  useEffect(() => {
    if (submittingRequestId === null) {
      return undefined;
    }
    const timer = window.setTimeout(() => {
      if (submitLock.current === submittingRequestId) {
        submitLock.current = null;
      }
      setSubmittingRequestId((current) => (current === submittingRequestId ? null : current));
    }, 15_000);
    return () => window.clearTimeout(timer);
  }, [submittingRequestId]);

  const beginSubmit = useCallback(() => {
    if (disabled || submitLock.current === request.requestId) {
      return false;
    }
    submitLock.current = request.requestId;
    setSubmittingRequestId(request.requestId);
    return true;
  }, [disabled, request.requestId]);

  const containerRef = useRef<HTMLDivElement>(null);
  const otherInputRef = useRef<HTMLInputElement>(null);

  // Focus the container for keyboard events when step changes
  useEffect(() => {
    if (autoFocus && !otherActive.get(currentStep)) {
      containerRef.current?.focus();
    }
  }, [autoFocus, currentStep, otherActive]);

  useEffect(() => {
    if (autoFocus && otherActive.get(currentStep)) {
      otherInputRef.current?.focus();
    }
  }, [autoFocus, otherActive, currentStep]);

  const toggleOption = useCallback((qIdx: number, label: string, multiSelect: boolean) => {
    setSelections(prev => {
      const next = new Map(prev);
      const current = new Set(next.get(qIdx) || []);
      if (multiSelect) {
        if (current.has(label)) current.delete(label);
        else current.add(label);
      } else {
        current.clear();
        current.add(label);
        setOtherActive(p => { const n = new Map(p); n.set(qIdx, false); return n; });
      }
      next.set(qIdx, current);
      return next;
    });
  }, []);

  const toggleOther = useCallback((qIdx: number, multiSelect: boolean) => {
    setOtherActive(prev => {
      const next = new Map(prev);
      const wasActive = next.get(qIdx) || false;
      next.set(qIdx, !wasActive);
      if (!multiSelect && !wasActive) {
        setSelections(p => { const n = new Map(p); n.set(qIdx, new Set()); return n; });
      }
      return next;
    });
  }, []);

  const setOtherText = useCallback((qIdx: number, text: string) => {
    setOtherTexts(prev => { const next = new Map(prev); next.set(qIdx, text); return next; });
  }, []);

  const buildAnswers = useCallback(() => {
    const answers: Record<string, string> = {};
    questions.forEach((q, idx) => {
      const selected = Array.from(selections.get(idx) || []);
      const isOther = otherActive.get(idx) || false;
      const otherText = (otherTexts.get(idx) || '').trim();
      if (isOther && otherText) selected.push(otherText);
      if (selected.length > 0) answers[q.question] = selected.join(', ');
    });
    return answers;
  }, [questions, selections, otherActive, otherTexts]);

  const handleSubmit = useCallback(() => {
    const answers = buildAnswers();
    if (!Object.keys(answers).length || !beginSubmit()) return;
    onDecision(request.requestId, { allow: true, updatedInput: { ...input, answers } });
  }, [beginSubmit, onDecision, request.requestId, input, buildAnswers]);

  const handleSkip = useCallback(() => {
    if (!beginSubmit()) return;
    onDecision(request.requestId, { allow: true, updatedInput: { ...input, answers: {} } });
  }, [beginSubmit, onDecision, request.requestId, input]);

  // Keyboard handler for number keys and navigation
  const handleKeyDown = useCallback((e: React.KeyboardEvent) => {
    // Don't capture keys when typing in the "Other" input
    if (disabled || e.target instanceof HTMLInputElement) return;
    // A focused button owns Enter/Space; shortcuts must not submit a different action.
    if (e.target instanceof HTMLButtonElement && ['Enter', ' '].includes(e.key)) return;

    const q = questions[currentStep];
    if (!q) return;
    const multi = q.multiSelect || false;
    const optCount = q.options.length;

    // Number keys 1-9 for options
    const num = parseInt(e.key);
    if (!isNaN(num) && num >= 1 && num <= optCount) {
      e.preventDefault();
      toggleOption(currentStep, q.options[num - 1].label, multi);
      return;
    }

    // 0 for "Other"
    if (e.key === '0') {
      e.preventDefault();
      toggleOther(currentStep, multi);
      return;
    }

    // Enter to advance / submit
    if (e.key === 'Enter') {
      e.preventDefault();
      const isLast = currentStep === questions.length - 1;
      if (isLast) handleSubmit();
      else setCurrentStep(s => s + 1);
      return;
    }

    // Escape to skip
    if (e.key === 'Escape') {
      e.preventDefault();
      handleSkip();
      return;
    }
  }, [disabled, currentStep, questions, toggleOption, toggleOther, handleSubmit, handleSkip]);

  if (questions.length === 0) return null;

  const total = questions.length;
  const isSingle = total === 1;
  const q = questions[currentStep];
  const multi = q.multiSelect || false;
  const selected = selections.get(currentStep) || new Set<string>();
  const isOtherOn = otherActive.get(currentStep) || false;
  const isLast = currentStep === total - 1;
  const isFirst = currentStep === 0;
  const hasCurrentSelection = selected.size > 0 || (isOtherOn && (otherTexts.get(currentStep) || '').trim().length > 0);

  return (
    <div
      ref={containerRef}
      tabIndex={-1}
      onKeyDown={collapsed ? undefined : handleKeyDown}
      className="chat-question-panel w-full outline-none"
    >
      <div className="chat-question-card relative overflow-hidden rounded-2xl border border-gray-200/80 bg-white shadow-lg dark:border-gray-700/50 dark:bg-gray-800/90 dark:shadow-2xl">
        {/* Accent line */}
        <div className="absolute left-0 right-0 top-0 h-[2px] bg-gradient-to-r from-blue-500 via-cyan-400 to-teal-400" />

        {/* Request header remains visible above the scroll body. */}
        <div className="chat-question-heading px-4 pb-2.5 pt-4">
          <div className="mb-1.5 flex items-center gap-2.5">
            {/* Question icon */}
            <div className="relative flex-shrink-0">
              <div className="flex h-6 w-6 items-center justify-center rounded-lg bg-gradient-to-br from-blue-500/10 to-cyan-500/10 dark:from-blue-400/15 dark:to-cyan-400/15">
                <svg className="h-3.5 w-3.5 text-blue-600 dark:text-blue-400" fill="none" viewBox="0 0 24 24" strokeWidth={1.75} stroke="currentColor">
                  <path strokeLinecap="round" strokeLinejoin="round" d="M9.879 7.519c1.171-1.025 3.071-1.025 4.242 0 1.172 1.025 1.172 2.687 0 3.712-.203.179-.43.326-.67.442-.745.361-1.45.999-1.45 1.827m0 3h.01" />
                </svg>
              </div>
              <div className="absolute -right-0.5 -top-0.5 h-2 w-2 animate-pulse rounded-full bg-cyan-400 dark:bg-cyan-500" />
            </div>

            <div className="flex min-w-0 flex-1 items-center gap-2">
              <span className="text-[10px] font-medium uppercase tracking-wide text-gray-400 dark:text-gray-500">
                {t('chat:misc.needsInput', { defaultValue: 'Agent needs your input' })}
              </span>
              {q.header && (
                <span className="inline-flex items-center rounded border border-blue-100 bg-blue-50 px-1.5 py-px text-[9px] font-semibold uppercase tracking-wider text-blue-600 dark:border-blue-800/50 dark:bg-blue-900/30 dark:text-blue-400">
                  {q.header}
                </span>
              )}
            </div>

            <button
              type="button"
              aria-expanded={!collapsed}
              aria-controls={questionContentId}
              onClick={() => setCollapsedRequestId(collapsed ? null : request.requestId)}
              className="flex min-h-11 shrink-0 items-center gap-1 rounded-lg px-2 text-xs text-gray-600 hover:bg-gray-100 dark:text-gray-300 dark:hover:bg-gray-700"
            >
              {collapsed ? <ChevronDown size={14} /> : <ChevronUp size={14} />}
              {t(collapsed ? 'chat:misc.expandQuestion' : 'chat:misc.collapseQuestion', { defaultValue: collapsed ? 'Expand question' : 'Collapse question' })}
            </button>

            {/* Step counter */}
            {!isSingle && (
              <span className="flex-shrink-0 text-[11px] font-medium tabular-nums text-gray-500 dark:text-gray-400">
                {t('chat:misc.questionProgress', {
                  current: currentStep + 1,
                  total,
                  defaultValue: `${currentStep + 1}/${total}`,
                })}
              </span>
            )}
          </div>

          {/* Progress dots (multi-question) */}
          {!isSingle && !collapsed && (
            <div className="chat-question-progress mb-2 flex items-center gap-1">
              {questions.map((_, i) => (
                <button
                  key={i}
                  type="button"
                  disabled={disabled}
                  aria-label={t('chat:misc.goToQuestion', { number: i + 1, defaultValue: `Question ${i + 1}` })}
                  aria-current={i === currentStep ? 'step' : undefined}
                  onClick={() => setCurrentStep(i)}
                  className={`h-[3px] rounded-full transition-all duration-300 ${
                    i === currentStep
                      ? 'w-5 bg-blue-500 dark:bg-blue-400'
                      : i < currentStep
                        ? 'w-2.5 bg-blue-300 dark:bg-blue-600'
                        : 'w-2.5 bg-gray-200 dark:bg-gray-700'
                  }`}
                />
              ))}
            </div>
          )}

        </div>

        <div id={questionContentId} hidden={collapsed} className={collapsed ? 'hidden' : 'flex min-h-0 flex-1 flex-col'}>
        {/* Question and options scroll while the decision bar stays visible. */}
        <div className="chat-question-body scrollbar-thin overflow-y-auto px-4 pb-3" role="group" aria-label={q.question}>
          {/* Question text */}
          <p className="text-[15px] font-medium leading-snug text-gray-900 dark:text-gray-100">
            {q.question}
          </p>
          {multi && (
            <span className="text-[11px] text-gray-400 dark:text-gray-500">{t('chat:misc.selectAllThatApply', { defaultValue: 'Select all that apply' })}</span>
          )}
          <div className="space-y-1.5">
            {q.options.map((opt, optIdx) => {
              const isSelected = selected.has(opt.label);
              return (
                <button
                  key={opt.label}
                  type="button"
                  disabled={disabled}
                  aria-pressed={isSelected}
                  onClick={() => toggleOption(currentStep, opt.label, multi)}
                  className={`chat-question-option group flex w-full items-center gap-3 rounded-xl border px-3.5 py-2.5 text-left transition-all duration-150 ${
                    isSelected
                      ? 'border-blue-300 bg-blue-50/80 ring-1 ring-blue-200/50 dark:border-blue-600 dark:bg-blue-900/25 dark:ring-blue-700/30'
                      : 'border-gray-200 hover:border-gray-300 hover:bg-gray-50/60 dark:border-gray-700/60 dark:hover:border-gray-600 dark:hover:bg-gray-700/40'
                  }`}
                >
                  {/* Keyboard hint */}
                  <kbd className={`flex h-6 w-6 flex-shrink-0 items-center justify-center rounded font-mono text-[11px] transition-all duration-150 ${
                    isSelected
                      ? 'bg-blue-500 font-semibold text-white dark:bg-blue-500'
                      : 'border border-gray-200 bg-gray-100 text-gray-400 group-hover:border-gray-300 dark:border-gray-700 dark:bg-gray-800 dark:text-gray-500 dark:group-hover:border-gray-600'
                  }`}>
                    {optIdx + 1}
                  </kbd>

                  <div className="min-w-0 flex-1">
                    <div className={`text-[14px] leading-snug transition-colors duration-150 ${
                      isSelected
                        ? 'font-medium text-gray-900 dark:text-gray-100'
                        : 'text-gray-700 dark:text-gray-300'
                    }`}>
                      {opt.label}
                    </div>
                    {opt.description && (
                      <div className={`text-[12px] leading-snug transition-colors duration-150 ${
                        isSelected
                          ? 'text-blue-600/70 dark:text-blue-300/70'
                          : 'text-gray-400 dark:text-gray-500'
                      }`}>
                        {opt.description}
                      </div>
                    )}
                  </div>

                  {/* Selection check */}
                  {isSelected && (
                    <svg className="h-4 w-4 flex-shrink-0 text-blue-500 dark:text-blue-400" fill="none" stroke="currentColor" viewBox="0 0 24 24" strokeWidth={2.5}>
                      <path strokeLinecap="round" strokeLinejoin="round" d="M4.5 12.75l6 6 9-13.5" />
                    </svg>
                  )}
                </button>
              );
            })}

            {/* "Other" option */}
            <button
              type="button"
              disabled={disabled}
              aria-pressed={isOtherOn}
              onClick={() => toggleOther(currentStep, multi)}
              className={`chat-question-option group flex w-full items-center gap-3 rounded-xl border px-3.5 py-2.5 text-left transition-all duration-150 ${
                isOtherOn
                  ? 'border-blue-300 bg-blue-50/80 ring-1 ring-blue-200/50 dark:border-blue-600 dark:bg-blue-900/25 dark:ring-blue-700/30'
                  : 'border-dashed border-gray-200 hover:border-gray-300 hover:bg-gray-50/60 dark:border-gray-700/60 dark:hover:border-gray-600 dark:hover:bg-gray-700/40'
              }`}
            >
              <kbd className={`flex h-6 w-6 flex-shrink-0 items-center justify-center rounded font-mono text-[11px] transition-all duration-150 ${
                isOtherOn
                  ? 'bg-blue-500 font-semibold text-white dark:bg-blue-500'
                  : 'border border-gray-200 bg-gray-100 text-gray-400 group-hover:border-gray-300 dark:border-gray-700 dark:bg-gray-800 dark:text-gray-500 dark:group-hover:border-gray-600'
              }`}>
                0
              </kbd>
              <span className={`text-[14px] leading-snug transition-colors ${
                isOtherOn
                  ? 'font-medium text-gray-900 dark:text-gray-100'
                  : 'text-gray-500 dark:text-gray-400'
              }`}>
                {t('chat:misc.otherOption', { defaultValue: 'Other...' })}
              </span>
              {isOtherOn && (
                <svg className="ml-auto h-4 w-4 flex-shrink-0 text-blue-500 dark:text-blue-400" fill="none" stroke="currentColor" viewBox="0 0 24 24" strokeWidth={2.5}>
                  <path strokeLinecap="round" strokeLinejoin="round" d="M4.5 12.75l6 6 9-13.5" />
                </svg>
              )}
            </button>

          </div>
        </div>

        {/* Other text input — pinned between the option list and the footer so a
            long list can never scroll the custom answer under the submit row. */}
        {isOtherOn && (
          <div className="chat-question-custom px-4 pb-3">
            <div className="pl-[36px] pr-0.5">
              <div className="relative">
                <input
                  ref={otherInputRef}
                  type="text"
                  disabled={disabled}
                  aria-label={t('chat:misc.typeAnswer')}
                  value={otherTexts.get(currentStep) || ''}
                  onChange={(e) => setOtherText(currentStep, e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      if (isLast) handleSubmit();
                      else setCurrentStep(s => s + 1);
                    }
                    // Prevent container keydown from firing
                    e.stopPropagation();
                  }}
                  placeholder={t('chat:misc.typeAnswer')}
                  className="w-full rounded-lg border-0 bg-gray-50 py-2 pl-3 pr-12 text-[14px] text-gray-900 outline-none ring-1 ring-gray-200 transition-shadow duration-200 placeholder:text-gray-400 focus:ring-2 focus:ring-blue-400 dark:bg-gray-900/60 dark:text-gray-100 dark:ring-gray-700 dark:placeholder:text-gray-600 dark:focus:ring-blue-500"
                />
                <kbd className="absolute right-2 top-1/2 -translate-y-1/2 rounded border border-gray-200 bg-gray-100 px-1 py-0.5 font-mono text-[9px] text-gray-300 dark:border-gray-700 dark:bg-gray-800 dark:text-gray-600">
                  Enter
                </kbd>
              </div>
            </div>
          </div>
        )}

        {/* Decisions stay reachable below the question body. */}
        <div className="chat-question-footer flex items-center justify-between gap-2 border-t border-gray-100 bg-gray-50/50 px-4 py-2.5 dark:border-gray-700/50 dark:bg-gray-800/50">
          <button
            type="button"
            disabled={disabled || isSubmitting}
            onClick={handleSkip}
            className="text-[12px] text-gray-400 transition-colors hover:text-gray-600 dark:text-gray-500 dark:hover:text-gray-300"
          >
            {isSingle ? t('chat:misc.skipOne') : t('chat:misc.skipAll')}
            <span className="ml-1 text-[10px] text-gray-300 dark:text-gray-600">Esc</span>
          </button>

          <div className="flex items-center gap-1.5">
            {!isSingle && !isFirst && (
              <button
                type="button"
                disabled={disabled || isSubmitting}
                onClick={() => setCurrentStep(s => s - 1)}
                className="inline-flex items-center gap-0.5 rounded-lg px-3 py-2 text-[12px] font-medium text-gray-600 transition-all duration-150 hover:bg-gray-100 dark:text-gray-300 dark:hover:bg-gray-700/60"
              >
                <svg className="h-3 w-3" fill="none" stroke="currentColor" viewBox="0 0 24 24" strokeWidth={2}>
                  <path strokeLinecap="round" strokeLinejoin="round" d="M15 19l-7-7 7-7" />
                </svg>
                {t('chat:misc.back', { defaultValue: 'Back' })}
              </button>
            )}

            {isLast ? (
              <button
                type="button"
                onClick={handleSubmit}
                disabled={disabled || isSubmitting || (!hasCurrentSelection && !Object.keys(buildAnswers()).length)}
                aria-busy={isSubmitting}
                className="inline-flex items-center gap-1 rounded-lg bg-gradient-to-r from-blue-600 to-blue-500 px-4 py-2 text-[12px] font-semibold text-white shadow-sm transition-all duration-200 hover:shadow-md disabled:cursor-not-allowed disabled:opacity-30 disabled:shadow-none dark:from-blue-500 dark:to-blue-600"
              >
                {isSubmitting ? <LoaderCircle className="h-3.5 w-3.5 animate-spin" aria-hidden /> : null}
                {t('chat:misc.submit', { defaultValue: 'Submit' })}
                {!isSubmitting && <span className="ml-0.5 font-mono text-[10px] opacity-70">Enter</span>}
              </button>
            ) : (
              <button
                type="button"
                disabled={disabled || isSubmitting}
                onClick={() => setCurrentStep(s => s + 1)}
                className="inline-flex items-center gap-1 rounded-lg bg-gradient-to-r from-blue-600 to-blue-500 px-4 py-2 text-[12px] font-semibold text-white shadow-sm transition-all duration-200 hover:shadow-md dark:from-blue-500 dark:to-blue-600"
              >
                {t('chat:misc.next', { defaultValue: 'Next' })}
                <span className="ml-0.5 font-mono text-[10px] opacity-70">Enter</span>
              </button>
            )}
          </div>
        </div>
        </div>
      </div>
    </div>
  );
};
