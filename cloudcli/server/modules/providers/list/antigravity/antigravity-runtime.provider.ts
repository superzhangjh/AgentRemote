import { buildAntigravityQuestionResponse, readAntigravityQuestion } from '@/modules/providers/list/antigravity/antigravity-questions.js';
import { notifyRunFailed, notifyRunStopped } from '@/modules/notifications/index.js';
import {
  appendFilesInputTag,
  appendImagesInputTag,
} from '@/shared/image-attachments.js';
import type {
  AnyRecord,
  ProviderPermissionDecision,
  ProviderRuntimeContext,
  ProviderRuntimeWriter,
} from '@/shared/types.js';
import {
  createCompleteMessage,
  createNormalizedMessage,
  readObjectRecord,
} from '@/shared/utils.js';
import {
  antigravityRpc,
  cancelAntigravityConversation,
  ensureAntigravityConnection,
  readCascadeSteps,
  readConversationSummary,
  resolveAntigravityProjectId,
  sendAntigravityMessage,
  startAntigravityConversation,
  type AntigravityConnection,
} from '@/modules/providers/list/antigravity/antigravity-client.js';
import {
  extractFinishedTaskId,
  parseAntigravityStep,
  readAntigravityStepIndex,
  resolveMatchingTaskId,
  type AntigravityParsedStep,
} from '@/modules/providers/list/antigravity/antigravity-steps.js';

const POLL_INTERVAL_MS = 1_000;
/** How many trailing steps are re-read so a running tool can publish its result. */
const STEP_OVERLAP = 4;
const MAX_TURN_DURATION_MS = 2 * 60 * 60 * 1000;
const START_GRACE_MS = 15_000;

type ActiveAntigravityRun = {
  controller: AbortController;
  connection: AntigravityConnection;
  conversationId: string;
  aborted: boolean;
};

const activeRuns = new Map<string, ActiveAntigravityRun>();
const pendingQuestions = new Map<string, {
  sessionId: string;
  conversationId: string;
  connection: AntigravityConnection;
  question: NonNullable<ReturnType<typeof readAntigravityQuestion>>;
  emit: (fields: AnyRecord) => void;
  submitting: boolean;
  resolved: boolean;
}>();

function syncQuestion(step: AnyRecord, index: number, sessionId: string, run: ActiveAntigravityRun, emit: (fields: AnyRecord) => void): void {
  const question = readAntigravityQuestion(step, index);
  const requestId = `antigravity:${run.conversationId}:${index}:question`;
  if (!question) {
    const pending = pendingQuestions.get(requestId);
    if (pending) {
      pendingQuestions.delete(requestId);
      if (!pending.resolved) pending.emit({ kind: 'permission_resolved', requestId });
    }
    return;
  }
  if (pendingQuestions.has(requestId)) return;
  pendingQuestions.set(requestId, { sessionId, conversationId: run.conversationId, connection: run.connection, question, emit, submitting: false, resolved: false });
  emit({ kind: 'permission_request', requestId, toolName: 'AskUserQuestion', input: questionInput(question.questions) });
}

function questionInput(questions: AnyRecord[]): AnyRecord {
  return { questions: questions.map((q) => ({
    question: q.question,
    multiSelect: q.isMultiSelect === true,
    options: (Array.isArray(q.options) ? q.options : []).map((option) => ({ label: readObjectRecord(option)?.text ?? '' })),
  })) };
}

async function resolveQuestion(requestId: string, decision: ProviderPermissionDecision): Promise<void> {
  const pending = pendingQuestions.get(requestId);
  if (!pending || pending.submitting || pending.resolved) return;
  pending.submitting = true;
  try {
    await antigravityRpc('HandleCascadeUserInteraction', {
      cascadeId: pending.conversationId,
      interaction: {
        trajectoryId: pending.question.trajectoryId,
        stepIndex: pending.question.stepIndex,
        askQuestion: buildAntigravityQuestionResponse(pending.question.questions, decision),
      },
    }, pending.connection, 30_000);
    if (pendingQuestions.get(requestId) !== pending) return;
    // Keep the resolved entry until the next terminal step: a poll racing the
    // RPC acknowledgement can still contain the old WAITING snapshot.
    pending.resolved = true;
    pending.emit({ kind: 'permission_resolved', requestId });
  } catch (error) {
    pending.submitting = false;
    pending.emit({ kind: 'error', content: `Antigravity 回答提交失败，请重试：${error instanceof Error ? error.message : String(error)}` });
  }
}

function clearQuestions(sessionId: string): void {
  for (const [requestId, pending] of pendingQuestions) {
    if (pending.sessionId !== sessionId) continue;
    pendingQuestions.delete(requestId);
    if (!pending.resolved) pending.emit({ kind: 'permission_cancelled', requestId });
  }
}

/** History reattaches a waiting native turn after server restart, without resending its prompt. */
export async function restoreAntigravityQuestionTurn(sessionId: string, conversationId: string, steps: AnyRecord[], connection: AntigravityConnection): Promise<void> {
  if (activeRuns.has(sessionId)) return;
  const position = steps.findIndex((step, index) => readAntigravityQuestion(step, index));
  if (position < 0) return;
  // Load the transport only at recovery time: its registry also loads providers.
  const { chatRunRegistry } = await import('@/modules/websocket/index.js');
  if (activeRuns.has(sessionId)) return;
  const run = chatRunRegistry.startRun({ appSessionId: sessionId, provider: 'antigravity', providerSessionId: conversationId, connection: null, userId: null });
  if (!run) return;
  const state: ActiveAntigravityRun = { controller: new AbortController(), connection, conversationId, aborted: false };
  activeRuns.set(sessionId, state);
  const emit = (fields: AnyRecord): void => run.writer.send(createNormalizedMessage({ provider: 'antigravity', sessionId, ...fields } as never));
  const baseline = readAntigravityStepIndex(steps[position], position);
  syncQuestion(steps[position], baseline, sessionId, state, emit);
  void pollAntigravityTurn({ conversationId, sessionId, baseline, runState: state, ws: run.writer, emit })
    .then(() => { chatRunRegistry.completeRunIfCurrent(run, { exitCode: 0, aborted: state.aborted }); })
    .catch((error: unknown) => {
      emit({ kind: 'error', content: error instanceof Error ? error.message : String(error) });
      chatRunRegistry.completeRunIfCurrent(run, { exitCode: 1 });
    }).finally(() => {
      if (activeRuns.get(sessionId) === state) {
        activeRuns.delete(sessionId);
        clearQuestions(sessionId);
      }
    });
}

/** Builds the prompt, appending attachment paths when this turn carries them. */
function buildPrompt(command: string, options: AnyRecord): string {
  let prompt = command;
  if (Array.isArray(options.images) && options.images.length > 0) {
    prompt = appendImagesInputTag(prompt, options.images);
  }
  if (Array.isArray(options.files) && options.files.length > 0) {
    prompt = appendFilesInputTag(prompt, options.files);
  }
  return prompt;
}

/** A short title for the conversation list. */
function buildConversationTitle(prompt: string, options: AnyRecord): string {
  const summary = typeof options.sessionSummary === 'string' ? options.sessionSummary.trim() : '';
  if (summary) {
    return summary.slice(0, 80);
  }
  return prompt.replace(/\s+/g, ' ').trim().slice(0, 80) || 'Antigravity conversation';
}

/** Waits for the next poll without preventing an abort from interrupting it. */
function waitForPoll(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve();
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Runs one Antigravity conversation turn.
 *
 * Antigravity's Agent API starts a conversation and returns immediately; the
 * turn then runs inside the IDE's language server. CloudCLI polls the
 * trajectory with a small trailing overlap, emits new steps as live events, and
 * finishes when the conversation index reports idle.
 */
export async function spawnAntigravity(
  command: string,
  options: AnyRecord,
  ws: ProviderRuntimeWriter,
  context: ProviderRuntimeContext,
): Promise<void> {
  const appSessionId = typeof options.sessionId === 'string' ? options.sessionId : null;
  const providerSessionId = context.resolveProviderSessionId(appSessionId);
  const requestedModel = await context.resolveResumeModel(appSessionId ?? undefined, options.model);
  const workspacePath = typeof options.cwd === 'string' && options.cwd
    ? options.cwd
    : typeof options.projectPath === 'string' && options.projectPath
      ? options.projectPath
      : process.cwd();
  const prompt = buildPrompt(command, options);
  const title = buildConversationTitle(prompt, options);
  const sessionSummary = typeof options.sessionSummary === 'string' ? options.sessionSummary : undefined;
  let emitSessionId = appSessionId || providerSessionId;

  const connection = await ensureAntigravityConnection({ autoStart: true });
  const projectId = await resolveAntigravityProjectId(workspacePath);

  const runState: ActiveAntigravityRun = {
    controller: new AbortController(),
    connection,
    conversationId: providerSessionId ?? '',
    aborted: false,
  };
  if (appSessionId) {
    activeRuns.set(appSessionId, runState);
  }

  const emit = (fields: AnyRecord): void => {
    ws.send(createNormalizedMessage({
      provider: 'antigravity',
      sessionId: emitSessionId,
      ...fields,
    } as never));
  };

  try {
    emit({ kind: 'status', text: '正在向 Antigravity 提交消息，尚未确认开始执行' });
    let baseline = 0;
    if (providerSessionId) {
      const summary = readConversationSummary(providerSessionId);
      if (summary && summary.status && summary.status !== 'CASCADE_RUN_STATUS_IDLE') {
        throw new Error('该会话正在 Antigravity 中运行，请等待当前回合结束。');
      }
      baseline = summary?.stepCount ?? 0;
      if (!summary) {
        // Without the index row, read once to establish the current step count
        // so a resumed turn does not replay its whole history as live events.
        baseline = (await readCascadeSteps(providerSessionId, connection)).length;
      }
      await sendAntigravityMessage({
        conversationId: providerSessionId,
        prompt,
        title,
        projectId,
        workspacePath,
        connection,
      });
    } else {
      const conversationId = await startAntigravityConversation({
        prompt,
        model: requestedModel ?? 'flash',
        title,
        projectId,
        workspacePath,
        connection,
      });
      runState.conversationId = conversationId;
      emitSessionId = appSessionId || conversationId;
      if (ws.setSessionId && typeof ws.setSessionId === 'function') {
        ws.setSessionId(conversationId);
      }
      ws.send(createNormalizedMessage({
        kind: 'session_created',
        newSessionId: conversationId,
        sessionId: conversationId,
        provider: 'antigravity',
      }));
    }

    emit({ kind: 'status', text: '消息已提交，等待 Antigravity 响应' });
    await pollAntigravityTurn({
      conversationId: runState.conversationId,
      sessionId: emitSessionId || runState.conversationId,
      baseline,
      runState,
      ws,
      emit,
    });

    if (!runState.aborted) {
      ws.send(createCompleteMessage({
        provider: 'antigravity',
        sessionId: emitSessionId,
        exitCode: 0,
      }));
      notifyAntigravityRun(ws, 'completed', emitSessionId, sessionSummary, null);
    }
  } catch (error) {
    if (runState.aborted) {
      return;
    }
    const message = error instanceof Error ? error.message : String(error);
    emit({ kind: 'error', content: message });
    ws.send(createCompleteMessage({
      provider: 'antigravity',
      sessionId: emitSessionId,
      exitCode: 1,
    }));
    notifyAntigravityRun(ws, 'failed', emitSessionId, sessionSummary, message);
    throw error;
  } finally {
    if (appSessionId && activeRuns.get(appSessionId) === runState) {
      activeRuns.delete(appSessionId);
      clearQuestions(appSessionId);
    }
  }
}

/** Polls one turn's steps and emits everything the client has not seen yet. */
async function pollAntigravityTurn(input: {
  conversationId: string;
  sessionId: string;
  baseline: number;
  runState: ActiveAntigravityRun;
  ws: ProviderRuntimeWriter;
  emit: (fields: AnyRecord) => void;
}): Promise<void> {
  const { conversationId, sessionId, baseline, runState, emit } = input;
  const startedAt = Date.now();
  let nextIndex = baseline;
  let turnSeen = false;
  let sawBusy = false;
  let quietRounds = 0;
  let lastSignature = '';
  let reportedStartFailure = false;
  let accumulatedInput = 0;
  let accumulatedOutput = 0;
  // A turn can "settle" while every model call failed (for example an OAuth
  // EOF or a blocked network). Antigravity records those attempts as error
  // steps with no assistant prose; treating that as success leaves the caller
  // with an empty reply it cannot parse. Remember both so the settle path can
  // report the underlying failure instead.
  let sawAssistantText = false;
  let lastStepError = '';

  const emittedText = new Set<number>();
  const emittedThinking = new Set<number>();
  const usageCounted = new Set<number>();
  const emittedTools = new Map<number, { toolUse: boolean; toolResult: boolean }>();
  const pendingBackgroundTasks = new Set<string>();
  const completedBackgroundTasks = new Set<string>();

  while (!runState.aborted) {
    if (Date.now() - startedAt > MAX_TURN_DURATION_MS) {
      throw new Error('Antigravity 回合运行超过 2 小时，已停止等待。');
    }

    const offset = Math.max(0, nextIndex - STEP_OVERLAP);
    let steps: AnyRecord[];
    try {
      steps = await readCascadeSteps(conversationId, runState.connection, offset);
    } catch (error) {
      // The index row and the trajectory are created asynchronously after
      // `new-conversation`; give the app a moment before treating this as fatal.
      const message = error instanceof Error ? error.message : String(error);
      if (!turnSeen && message.includes('trajectory not found') && Date.now() - startedAt < START_GRACE_MS) {
        await waitForPoll(POLL_INTERVAL_MS, runState.controller.signal);
        continue;
      }
      throw error;
    }
    const signatureParts: string[] = [];

    steps.forEach((step, position) => {
      const index = readAntigravityStepIndex(step, offset + position);
      const parsed = parseAntigravityStep(step, offset + position);
      if (!parsed || index < baseline) {
        return;
      }

      if (index >= nextIndex) {
        nextIndex = Math.max(nextIndex, index + 1);
        turnSeen = true;
      }

      // Track asynchronous background tasks (e.g. from run_command or manage_task)
      const taskDetails = readObjectRecord(step.taskDetails);
      const taskId = typeof taskDetails?.id === 'string' ? taskDetails.id.trim() : null;
      if (taskId && !completedBackgroundTasks.has(taskId)) {
        pendingBackgroundTasks.add(taskId);
      }
      const genericMsg = typeof parsed.tool?.result === 'string' ? parsed.tool.result : '';
      const launchedMatch = genericMsg.match(/Tool is running as a background task with task id:\s*([^\s\n]+)/i);
      if (launchedMatch) {
        const launchedId = launchedMatch[1].trim();
        if (!completedBackgroundTasks.has(launchedId)) {
          pendingBackgroundTasks.add(launchedId);
        }
      }

      // Check if a background task completed (either via system message or completedAt in step metadata)
      const rawSysMsg = typeof readObjectRecord(step.systemMessage)?.message === 'string'
        ? (readObjectRecord(step.systemMessage)?.message as string)
        : '';
      const stepContent = typeof parsed.userText === 'string' ? parsed.userText : '';
      const candidateFinishText = `${stepContent}\n${rawSysMsg}`;
      const finishedId = extractFinishedTaskId(candidateFinishText);
      if (finishedId) {
        const matched = resolveMatchingTaskId(pendingBackgroundTasks, finishedId);
        if (matched) {
          pendingBackgroundTasks.delete(matched);
        }
        completedBackgroundTasks.add(finishedId);
      }

      if (taskId && readObjectRecord(step.metadata)?.completedAt) {
        const matched = resolveMatchingTaskId(pendingBackgroundTasks, taskId);
        if (matched) {
          pendingBackgroundTasks.delete(matched);
        }
        completedBackgroundTasks.add(taskId);
      }

      signatureParts.push(`${index}:${parsed.status}:${pendingBackgroundTasks.size}`);

      if (parsed.assistantText) {
        sawAssistantText = true;
      }
      if (parsed.error) {
        lastStepError = parsed.error;
      }

      syncQuestion(step, index, sessionId, runState, emit);

      emitLiveStep(parsed, {
        emit,
        emittedText,
        emittedThinking,
        emittedTools,
      });

      if (!usageCounted.has(index)) {
        // Usage is reported on every planner row, including tool-only rows.
        const metadata = readObjectRecord(readObjectRecord(step)?.metadata);
        const usage = readObjectRecord(metadata?.modelUsage);
        if (usage) {
          usageCounted.add(index);
          accumulatedInput += readUsageNumber(usage.inputTokens);
          accumulatedOutput += readUsageNumber(usage.outputTokens);
          emitTokenBudget(emit, accumulatedInput, accumulatedOutput);
        }
      }
    });

    const summary = readConversationSummary(conversationId);
    const status = summary?.status ?? '';
    if (status && status !== 'CASCADE_RUN_STATUS_IDLE') {
      sawBusy = true;
    }

    const signature = signatureParts.sort().join('|');
    if (signature === lastSignature) {
      quietRounds += 1;
    } else {
      quietRounds = 0;
      lastSignature = signature;
    }

    // A new conversation can take a moment to appear in the index. If no step
    // shows up at all, report a clear failure instead of polling forever.
    if (!turnSeen && Date.now() - startedAt > START_GRACE_MS && !reportedStartFailure) {
      reportedStartFailure = true;
      throw new Error('Antigravity 没有开始运行这个会话。请确认应用已登录，且该工作区已在 Antigravity 中打开。');
    }

    const hasRunningStep = steps.some((step, position) => {
      const index = readAntigravityStepIndex(step, offset + position);
      if (index < baseline) return false;
      const stepStatus = typeof step.status === 'string' ? step.status : '';
      return stepStatus === 'RUNNING' || stepStatus === 'CORTEX_STEP_STATUS_RUNNING'
        || stepStatus === 'WAITING' || stepStatus === 'CORTEX_STEP_STATUS_WAITING';
    });

    const idle = status === 'CASCADE_RUN_STATUS_IDLE' && pendingBackgroundTasks.size === 0 && !hasRunningStep;
    if (!idle) {
      quietRounds = 0;
    }

    const settled = turnSeen && idle && quietRounds >= 2;
    const fastRunSettled = turnSeen && idle && !sawBusy && Date.now() - startedAt > 4_000 && quietRounds >= 1;
    if (settled || fastRunSettled) {
      // Only error steps and no assistant prose means the provider never
      // produced a reply. Surface the real message so callers (office planning,
      // workers) do not parse an empty transcript as an unreadable plan.
      if (!sawAssistantText && lastStepError) {
        throw new Error(`Antigravity 执行失败：${lastStepError}`);
      }
      return;
    }

    await waitForPoll(POLL_INTERVAL_MS, runState.controller.signal);
  }
}

/** Emits one parsed step as the incremental live events the client expects. */
function emitLiveStep(
  parsed: AntigravityParsedStep,
  state: {
    emit: (fields: AnyRecord) => void;
    emittedText: Set<number>;
    emittedThinking: Set<number>;
    emittedTools: Map<number, { toolUse: boolean; toolResult: boolean }>;
  },
): void {
  if (parsed.error) {
    state.emit({ kind: 'error', content: parsed.error });
  }

  if (parsed.thinking && !state.emittedThinking.has(parsed.index)) {
    state.emittedThinking.add(parsed.index);
    state.emit({ kind: 'status', text: 'Antigravity 正在思考' });
    state.emit({
      id: `antigravity:${parsed.index}:thinking`,
      kind: 'thinking',
      content: parsed.thinking,
    });
  }

  if (parsed.assistantText && !state.emittedText.has(parsed.index)) {
    state.emittedText.add(parsed.index);
    state.emit({ kind: 'status', text: 'Antigravity 正在回复' });
    state.emit({
      id: `antigravity:${parsed.index}:text`,
      kind: 'stream_delta',
      content: parsed.assistantText,
    });
  }

  if (!parsed.tool) {
    return;
  }

  const toolState = state.emittedTools.get(parsed.index) ?? { toolUse: false, toolResult: false };
  state.emittedTools.set(parsed.index, toolState);

  if (!toolState.toolUse) {
    toolState.toolUse = true;
    state.emit({ kind: 'status', text: `Antigravity 正在执行 ${parsed.tool.name}` });
    state.emit({
      kind: 'tool_use',
      id: `antigravity:${parsed.index}:tool`,
      toolId: parsed.tool.id,
      toolName: parsed.tool.name,
      toolInput: parsed.tool.input,
    });
  }

  if (parsed.tool.terminal && !toolState.toolResult) {
    toolState.toolResult = true;
    state.emit({
      kind: 'tool_result',
      toolId: parsed.tool.id,
      content: parsed.tool.result ?? '',
      isError: parsed.tool.isError,
    });
  }
}

/** Emits the cumulative usage observed so far in this turn. */
function emitTokenBudget(
  emit: (fields: AnyRecord) => void,
  inputTokens: number,
  outputTokens: number,
): void {
  if (inputTokens <= 0 && outputTokens <= 0) {
    return;
  }
  emit({
    kind: 'status',
    text: 'token_budget',
    tokenBudget: {
      used: inputTokens + outputTokens,
      total: null,
      inputTokens,
      outputTokens,
    },
  });
}

/** Reads one numeric usage field. */
function readUsageNumber(value: unknown): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

/** Reports completion to the notification orchestrator without failing a run. */
function notifyAntigravityRun(
  ws: ProviderRuntimeWriter,
  outcome: 'completed' | 'failed',
  sessionId: string | null,
  sessionName: string | undefined,
  error: string | null,
): void {
  try {
    const payload = {
      userId: ws.userId ?? null,
      provider: 'antigravity',
      sessionId: sessionId || '',
      sessionName: sessionName ?? null,
    };
    if (outcome === 'completed') {
      notifyRunStopped({ ...payload, stopReason: 'completed' } as never);
    } else {
      notifyRunFailed({ ...payload, error: error || 'Antigravity run failed' } as never);
    }
  } catch (notificationError) {
    console.error('Antigravity run notification failed:', notificationError);
  }
}

/** Cancels the active turn and lets the gateway emit the terminal event. */
export function abortAntigravitySession(sessionId: string): boolean {
  const run = activeRuns.get(sessionId);
  if (!run) {
    return false;
  }

  console.log(`Aborting Antigravity session: ${sessionId}`);
  clearQuestions(sessionId);
  run.aborted = true;
  run.controller.abort();
  if (run.conversationId) {
    void cancelAntigravityConversation(run.conversationId, run.connection).catch((error: unknown) => {
      console.error('Antigravity cancellation failed:', error);
    });
  }
  activeRuns.delete(sessionId);
  return true;
}

/** True while CloudCLI owns an Antigravity turn for this app session. */
export function isAntigravitySessionActive(sessionId: string): boolean {
  return activeRuns.has(sessionId);
}

/** Provider runtime adapter for Antigravity. */
export const antigravityRuntime = {
  run: spawnAntigravity,
  abort: abortAntigravitySession,
  permissions: {
    resolve: (requestId: string, decision: ProviderPermissionDecision): void => { void resolveQuestion(requestId, decision); },
    listPending: (sessionId: string): unknown[] => [...pendingQuestions.entries()]
      .filter(([, pending]) => pending.sessionId === sessionId && !pending.resolved)
      .map(([requestId, pending]) => ({ requestId, sessionId, toolName: 'AskUserQuestion', input: questionInput(pending.question.questions) })),
  },
};
