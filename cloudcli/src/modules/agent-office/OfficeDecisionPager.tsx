import { useEffect, useRef, useState } from 'react';
import { LoaderCircle } from 'lucide-react';

import { OfficeEventCard } from '@/modules/agent-office/OfficeEventCard';
import type { CredentialProfile, TaskTimelineEntry, TaskView } from '@/shared/types';

type DecisionAnswer = { choice: string | null; other: boolean; custom: string; status: 'idle' | 'sending' | 'submitted'; error: string | null };
const EMPTY_ANSWER: DecisionAnswer = { choice: null, other: false, custom: '', status: 'idle', error: null };

/** Used by AgentOfficeRoute to answer one blocking question at a time without changing the chat draft. */
export function OfficeDecisionPager({ task, events, credentials, disabled, runtimeNotice, onSelect, onSubmit }: { task: TaskView; events: TaskTimelineEntry[]; credentials: CredentialProfile[]; disabled: boolean; runtimeNotice?: string; onSelect: (id: string) => void; onSubmit: (eventId: number, content: string) => Promise<void> }) {
  // Event identity keeps the same question selected while polling adds or removes other questions.
  const [currentEventId, setCurrentEventId] = useState<number | null>(events[0]?.eventId ?? null);
  // Each question retains its answer, submission receipt and retryable error across page changes.
  const [answers, setAnswers] = useState<Record<number, DecisionAnswer>>({});
  const answersRef = useRef(answers);
  answersRef.current = answers;
  const submitting = useRef(new Set<number>());
  const mounted = useRef(false);
  const latestEvents = useRef(events);
  const pageRef = useRef<HTMLDivElement>(null);
  const currentIndex = Math.max(0, events.findIndex((event) => event.eventId === currentEventId));
  const event = events[currentIndex];
  const answer = event ? answers[event.eventId] ?? EMPTY_ANSWER : EMPTY_ANSWER;
  const subject = event?.workItemId ? task.workItems.find((item) => item.workItemId === event.workItemId)?.title ?? '工作单' : '成果整合';
  const suggestions = Array.isArray(event?.payload.suggestedActions) ? event.payload.suggestedActions.filter((value): value is string => typeof value === 'string' && Boolean(value.trim())) : [];
  const selectedAnswer = answer.other ? answer.custom.trim() : answer.choice ?? '';
  const answerDisabled = disabled || answer.status !== 'idle';

  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  useEffect(() => {
    latestEvents.current = events;
    const active = new Set(events.map((entry) => entry.eventId));
    setCurrentEventId((current) => {
      if (current !== null && active.has(current) && answersRef.current[current]?.status !== 'submitted') {
        return current;
      }
      const firstUnsubmitted = events.find((entry) => answersRef.current[entry.eventId]?.status !== 'submitted');
      return firstUnsubmitted?.eventId ?? events[0]?.eventId ?? null;
    });
    // A resolved/replaced question must not regain an old answer if it later reappears.
    setAnswers((current) => {
      const next = Object.keys(current).some((id) => !active.has(Number(id))) ? Object.fromEntries(Object.entries(current).filter(([id]) => active.has(Number(id)))) : current;
      answersRef.current = next;
      return next;
    });
  }, [events]);
  useEffect(() => { if (pageRef.current) pageRef.current.scrollTop = 0; }, [event?.eventId]);

  const updateAnswer = (change: Partial<DecisionAnswer>) => {
    if (!event || answerDisabled) return;
    setAnswers((current) => {
      const next = { ...current, [event.eventId]: { ...(current[event.eventId] ?? EMPTY_ANSWER), ...change, error: null } };
      answersRef.current = next;
      return next;
    });
  };

  const submitWithContent = async (content: string) => {
    if (!event || answerDisabled || submitting.current.has(event.eventId)) return;
    const eventId = event.eventId;
    submitting.current.add(eventId);
    const sendingAnswer: DecisionAnswer = { ...(answersRef.current[eventId] ?? EMPTY_ANSWER), status: 'sending', error: null };
    const sendingAnswers = { ...answersRef.current, [eventId]: sendingAnswer };
    setAnswers(sendingAnswers);
    answersRef.current = sendingAnswers;
    try {
      await onSubmit(eventId, content);
      if (!mounted.current) return;
      const submittedAnswer: DecisionAnswer = { ...(answersRef.current[eventId] ?? EMPTY_ANSWER), status: 'submitted', error: null };
      const submittedAnswers = { ...answersRef.current, [eventId]: submittedAnswer };
      setAnswers(submittedAnswers);
      answersRef.current = submittedAnswers;
      const nextQuestion = latestEvents.current.find((entry) => entry.eventId !== eventId && submittedAnswers[entry.eventId]?.status !== 'submitted');
      if (nextQuestion) {
        setCurrentEventId((current) => (current === null || current === eventId) ? nextQuestion.eventId : current);
      }
    } catch (error) {
      if (mounted.current && latestEvents.current.some((entry) => entry.eventId === eventId)) {
        const errorAnswer: DecisionAnswer = { ...(answersRef.current[eventId] ?? EMPTY_ANSWER), status: 'idle', error: error instanceof Error ? error.message : String(error) };
        const errorAnswers = { ...answersRef.current, [eventId]: errorAnswer };
        setAnswers(errorAnswers);
        answersRef.current = errorAnswers;
      }
    } finally {
      submitting.current.delete(eventId);
    }
  };

  const submit = async () => {
    if (!selectedAnswer) return;
    await submitWithContent(`关于「${subject}」的待处理问题，我的决策是：${selectedAnswer}`);
  };

  const ignore = async () => {
    await submitWithContent(`关于「${subject}」的待处理问题，我的决策是：忽略此问题，不作处理。`);
  };

  if (!event) return null;
  return <section className="office-pending-decisions" aria-label="当前待处理问题">
    <header className="office-decision-pager-heading">
      <div><h2>有 {events.length} 项问题需要你决定</h2><span aria-live="polite">第 {currentIndex + 1} / {events.length} 项</span></div>
      {events.length > 1 && <nav className="office-decision-progress" aria-label="切换待处理问题">{events.map((entry, index) => <button key={entry.eventId} type="button" aria-label={`查看第 ${index + 1} 项问题`} aria-current={entry.eventId === event.eventId ? 'step' : undefined} data-submitted={answers[entry.eventId]?.status === 'submitted'} onClick={() => setCurrentEventId(entry.eventId)}><span /></button>)}</nav>}
    </header>
    <div ref={pageRef} className="office-decision-page">
      <OfficeEventCard event={event} task={task} credentials={credentials} disabled={disabled} decisionPending decisionStatus={answer.status === 'submitted' ? '已提交，等待负责人继续协调' : undefined} runtimeNotice={runtimeNotice} onAction={{ onSelect }} decisionForm={<div className="office-decision-answers" role="group" aria-label={`选择「${subject}」的处理方式`}>
        {suggestions.map((suggestion, index) => <button key={`${index}:${suggestion}`} type="button" className="office-decision-option" disabled={answerDisabled} aria-label={`选择建议 ${index + 1}：${suggestion}`} aria-pressed={!answer.other && answer.choice === suggestion} onClick={() => updateAnswer({ choice: suggestion, other: false })}><span className="office-decision-option-number">{index + 1}</span><span>{suggestion}</span>{!answer.other && answer.choice === suggestion && <span aria-hidden="true">✓</span>}</button>)}
        <button type="button" className="office-decision-option" disabled={answerDisabled} aria-pressed={answer.other} onClick={() => updateAnswer({ other: true, choice: null })}><span className="office-decision-option-number">…</span><span>其他<small>填写自己的处理方式</small></span>{answer.other && <span aria-hidden="true">✓</span>}</button>
        {answer.other && <textarea aria-label="自定义处理方式" rows={2} value={answer.custom} disabled={answerDisabled} placeholder="输入你希望如何处理…" onChange={(change) => updateAnswer({ custom: change.target.value })} />}
      </div>} />
    </div>
    <footer className="office-decision-pager-footer">
      {answer.error && <p role="alert">{answer.error}</p>}
      <small role={answer.status === 'submitted' ? 'status' : undefined}>{answer.status === 'submitted' ? '决策已提交，请等待负责人继续协调。' : '选择答案后，确认提交给负责人；或选择忽略不处理。'}</small>
      <div>
        {events.length > 1 && <><button type="button" disabled={currentIndex === 0} onClick={() => setCurrentEventId(events[currentIndex - 1].eventId)}>上一项</button><button type="button" disabled={currentIndex === events.length - 1} onClick={() => setCurrentEventId(events[currentIndex + 1].eventId)}>下一项</button></>}
        <div className="office-decision-actions">
          <button type="button" className="office-btn-ignore" disabled={answerDisabled} aria-busy={answer.status === 'sending'} onClick={() => { void ignore(); }}>
            {answer.status === 'sending' && <LoaderCircle size={14} className="office-composer-spin" aria-hidden />}
            {answer.status === 'sending' ? '处理中…' : '忽略'}
          </button>
          <button type="button" className="office-btn-primary" disabled={answerDisabled || !selectedAnswer} aria-busy={answer.status === 'sending'} onClick={() => { void submit(); }}>
            {answer.status === 'sending' && <LoaderCircle size={14} className="office-composer-spin" aria-hidden />}
            {answer.status === 'sending' ? '提交中…' : answer.status === 'submitted' ? '已提交' : '确认提交'}
          </button>
        </div>
      </div>
    </footer>
  </section>;
}
