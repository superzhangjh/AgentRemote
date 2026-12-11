import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import Database from 'better-sqlite3';

import { closeConnection, initializeDatabase, sessionsDb } from '@/modules/database/index.js';
import { antigravitySummariesDbPath, invalidateAntigravityConnectionCache } from '@/modules/providers/list/antigravity/antigravity-client.js';
import { buildAntigravityQuestionResponse, readAntigravityQuestion } from '@/modules/providers/list/antigravity/antigravity-questions.js';
import { antigravityRuntime, isAntigravitySessionActive, restoreAntigravityQuestionTurn, spawnAntigravity } from '@/modules/providers/list/antigravity/antigravity-runtime.provider.js';
import { chatRunRegistry } from '@/modules/websocket/index.js';
import type { AnyRecord, ProviderPermissionDecision } from '@/shared/types.js';

const QUESTIONS = [
  {
    question: '选择需要检查的部分',
    options: [{ id: '1', text: 'Build, test' }, { id: '2', text: 'Build' }, { id: '3', text: 'Deploy' }],
    isMultiSelect: true,
  },
  { question: '补充说明', options: [], isMultiSelect: false },
  { question: '可选问题', options: [{ id: 'yes', text: '继续' }], isMultiSelect: false },
];

function waitingStep(): AnyRecord {
  return {
    type: 'CORTEX_STEP_TYPE_ASK_QUESTION',
    status: 'CORTEX_STEP_STATUS_WAITING',
    metadata: { sourceTrajectoryStepInfo: { trajectoryId: 'test-trajectory', stepIndex: 132, cascadeId: 'test-cascade' } },
    requestedInteraction: { askQuestion: { questions: QUESTIONS } },
    askQuestion: { questions: QUESTIONS },
  };
}

const ANSWER: ProviderPermissionDecision = {
  allow: true,
  updatedInput: { answers: { [QUESTIONS[0].question]: 'Build, test, Deploy, custom detail', [QUESTIONS[1].question]: '自由文本' } },
};

const RESPONSES = [
  { ...QUESTIONS[0], selectedOptionIds: ['1', '3'], writeInResponse: 'custom detail', skipped: false },
  { ...QUESTIONS[1], selectedOptionIds: [], writeInResponse: '自由文本', skipped: false },
  { ...QUESTIONS[2], selectedOptionIds: [], writeInResponse: '', skipped: true },
];

test('native question parsing requires a waiting interaction and preserves its source index', () => {
  const step = waitingStep();
  assert.deepEqual(readAntigravityQuestion(step, 4), { trajectoryId: 'test-trajectory', stepIndex: 132, questions: QUESTIONS });
  assert.equal(readAntigravityQuestion({ ...step, status: 'CORTEX_STEP_STATUS_DONE' }, 4), null);
  assert.equal(readAntigravityQuestion({ ...step, metadata: {} }, 4), null);
  assert.equal(readAntigravityQuestion({ ...step, requestedInteraction: { askQuestion: { questions: [] } } }, 4), null);
  // Some language-server revisions only annotate the step payload, so a
  // waiting question must still reach the panel from `askQuestion`.
  assert.deepEqual(readAntigravityQuestion({ ...step, requestedInteraction: undefined }, 4), {
    trajectoryId: 'test-trajectory',
    stepIndex: 132,
    questions: QUESTIONS,
  });
  assert.deepEqual(readAntigravityQuestion({
    ...step,
    status: 'WAITING',
    metadata: { sourceTrajectoryStepInfo: { trajectoryId: 'test-trajectory' } },
  }, 4), { trajectoryId: 'test-trajectory', stepIndex: 4, questions: QUESTIONS });
});

test('native answers preserve options and map complete comma-containing labels, multiselect, free text and skips', () => {
  assert.deepEqual(buildAntigravityQuestionResponse(QUESTIONS, ANSWER), { responses: RESPONSES });
  assert.deepEqual(buildAntigravityQuestionResponse([QUESTIONS[2]], {
    allow: true, updatedInput: { answers: { [QUESTIONS[2].question]: '继续' } },
  }), {
    responses: [{ ...QUESTIONS[2], selectedOptionIds: ['yes'], writeInResponse: '', skipped: false }],
  });
});

test('native question cancellation marks unanswered entries as skipped', () => {
  assert.deepEqual(buildAntigravityQuestionResponse(QUESTIONS, { allow: false }), {
    cancelled: true,
    responses: QUESTIONS.map((question) => ({ ...question, selectedOptionIds: [], writeInResponse: '', skipped: true })),
  });
});

/** Bounds asynchronous RPC and polling assertions without changing runtime timers. */
async function waitFor(predicate: () => boolean, message: string, timeout = 8_000): Promise<void> {
  const deadline = Date.now() + timeout;
  while (!predicate()) {
    assert.ok(Date.now() < deadline, message);
    await delay(20);
  }
}

for (const outcome of ['completed', 'quota', 'quota-after-reply', 'recovered'] as const) {
test(`restored questions retry failed submissions and settle with the native outcome (${outcome})`, { concurrency: false, timeout: 20_000 }, async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'antigravity-questions-'));
  const previousDatabasePath = process.env.DATABASE_PATH;
  const sessionId = 'test-antigravity-question-session';
  const requests: Array<{ method: string; body: AnyRecord; csrfToken: string | string[] | undefined }> = [];
  let step = waitingStep();
  let trailingSteps: AnyRecord[] = [];
  let answerCalls = 0;
  let releaseAnswer: (() => void) | undefined;
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const method = request.url?.split('/').at(-1) ?? '';
    requests.push({ method, body: JSON.parse(Buffer.concat(chunks).toString()), csrfToken: request.headers['x-codeium-csrf-token'] });
    response.setHeader('Content-Type', 'application/json');
    if (method === 'GetCascadeTrajectorySteps') {
      response.end(JSON.stringify({ steps: [step, ...trailingSteps] }));
    } else if (method === 'GetCascadeTrajectory') {
      response.end(JSON.stringify({ status: 'CASCADE_RUN_STATUS_IDLE' }));
    } else if (method === 'HandleCascadeUserInteraction') {
      answerCalls += 1;
      if (answerCalls === 1) {
        response.statusCode = 500;
        response.end(JSON.stringify({ message: 'temporary submission failure' }));
      } else {
        releaseAnswer = () => response.end('{}');
      }
    } else {
      response.end('{}');
    }
  });

  t.after(async () => {
    releaseAnswer?.();
    if (isAntigravitySessionActive(sessionId)) {
      await antigravityRuntime.abort(sessionId);
      await waitFor(() => !chatRunRegistry.isProcessing(sessionId), 'aborted test run did not finish');
    }
    chatRunRegistry.clearAll();
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    closeConnection();
    if (previousDatabasePath === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = previousDatabasePath;
    await rm(directory, { recursive: true, force: true });
  });

  closeConnection();
  process.env.DATABASE_PATH = path.join(directory, 'auth.db');
  await writeFile(process.env.DATABASE_PATH, '');
  await initializeDatabase();
  sessionsDb.createAppSession(sessionId, 'antigravity', directory);
  t.mock.method(os, 'homedir', () => directory);
  const nativeDbPath = antigravitySummariesDbPath();
  await mkdir(path.dirname(nativeDbPath), { recursive: true });
  const nativeDb = new Database(nativeDbPath);
  try {
    nativeDb.exec(`CREATE TABLE conversation_summaries (
      conversation_id TEXT, title TEXT, project_id TEXT, workspace_uris TEXT,
      status TEXT, step_count INTEGER, last_modified_time TEXT, last_user_input_time TEXT,
      source TEXT, nesting_depth INTEGER, parent_conversation_id TEXT, battle_id TEXT
    )`);
    nativeDb.prepare('INSERT INTO conversation_summaries (conversation_id, status, step_count) VALUES (?, ?, ?)')
      .run('test-cascade', 'CASCADE_RUN_STATUS_IDLE', 133);
  } finally {
    nativeDb.close();
  }
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const connection = { address: `127.0.0.1:${address.port}`, csrfToken: 'test-csrf', pid: 0 };

  await restoreAntigravityQuestionTurn(sessionId, 'test-cascade', [step], connection);
  await restoreAntigravityQuestionTurn(sessionId, 'test-cascade', [step], connection);
  const run = chatRunRegistry.getRun(sessionId);
  assert.ok(run);
  const requestId = 'antigravity:test-cascade:132:question';
  assert.equal(isAntigravitySessionActive(sessionId), true);
  assert.equal(chatRunRegistry.isProcessing(sessionId), true);
  assert.deepEqual(antigravityRuntime.permissions.listPending(sessionId), [{
    requestId, sessionId, toolName: 'AskUserQuestion',
    input: { questions: QUESTIONS.map((question) => ({
      question: question.question, multiSelect: question.isMultiSelect,
      options: question.options.map((option) => ({ label: option.text })),
    })) },
  }]);
  assert.equal(run.events.filter((event) => event.kind === 'permission_request').length, 1);

  antigravityRuntime.permissions.resolve(requestId, ANSWER);
  await waitFor(() => run.events.some((event) => event.kind === 'error'), 'failed submission was not reported');
  assert.match(String(run.events.find((event) => event.kind === 'error')?.content), /temporary submission failure/);
  assert.equal(antigravityRuntime.permissions.listPending(sessionId).length, 1);
  assert.equal(chatRunRegistry.isProcessing(sessionId), true);

  antigravityRuntime.permissions.resolve(requestId, ANSWER);
  antigravityRuntime.permissions.resolve(requestId, ANSWER);
  await waitFor(() => answerCalls === 2 && Boolean(releaseAnswer), 'retry did not reach the mock RPC');
  assert.equal(antigravityRuntime.permissions.listPending(sessionId).length, 1);
  releaseAnswer?.();
  await waitFor(() => antigravityRuntime.permissions.listPending(sessionId).length === 0, 'successful submission stayed pending');
  antigravityRuntime.permissions.resolve(requestId, ANSWER);
  const readsAfterAnswer = requests.filter((request) => request.method === 'GetCascadeTrajectorySteps').length;
  await waitFor(() => requests.filter((request) => request.method === 'GetCascadeTrajectorySteps').length >= readsAfterAnswer + 3,
    'runtime did not continue polling the waiting native turn');
  assert.equal(answerCalls, 2);
  assert.equal(chatRunRegistry.isProcessing(sessionId), true, 'an idle summary must not finish a WAITING step');
  assert.equal(antigravityRuntime.permissions.listPending(sessionId).length, 0);
  assert.equal(run.events.filter((event) => event.kind === 'permission_request').length, 1, 'a stale WAITING snapshot must not reopen an answered prompt');
  assert.equal(run.events.filter((event) => event.kind === 'permission_resolved').length, 1);
  assert.deepEqual(requests.filter((request) => request.method === 'HandleCascadeUserInteraction'), [1, 2].map(() => ({
    method: 'HandleCascadeUserInteraction',
    csrfToken: 'test-csrf',
    body: { cascadeId: 'test-cascade', interaction: {
      trajectoryId: 'test-trajectory', stepIndex: 132, askQuestion: { responses: RESPONSES },
    } },
  })));

  step = { ...step, status: 'CORTEX_STEP_STATUS_DONE', requestedInteraction: undefined };
  const creditError = 'Your AI credits balance is too low to continue.';
  const failure = {
    type: 'CORTEX_STEP_TYPE_ERROR_MESSAGE',
    errorMessage: { error: { userErrorMessage: creditError, errorCode: 429, userErrorNumber: '2008' }, shouldShowUser: true },
  };
  const reply = { type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', plannerResponse: { response: 'Partial or recovered reply.' } };
  trailingSteps = (outcome === 'quota' ? [failure]
    : outcome === 'quota-after-reply' ? [reply, failure]
      : outcome === 'recovered' ? [failure, reply] : []).map((payload, index) => ({
    ...payload,
    status: 'CORTEX_STEP_STATUS_DONE',
    metadata: { sourceTrajectoryStepInfo: { stepIndex: 133 + index } },
  }));
  await waitFor(() => !chatRunRegistry.isProcessing(sessionId) && !isAntigravitySessionActive(sessionId), 'native completion did not unlock the restored session');
  assert.equal(antigravityRuntime.permissions.listPending(sessionId).length, 0);
  const failed = outcome === 'quota' || outcome === 'quota-after-reply';
  assert.equal(run.status, 'completed');
  assert.equal(run.events.filter((event) => event.kind === 'complete').length, 1);
  assert.equal(run.events.find((event) => event.kind === 'complete')?.exitCode, failed ? 1 : 0);
  if (outcome !== 'completed') {
    assert.equal(run.events.filter((event) => event.kind === 'error' && event.content === creditError).length, 1,
      'overlapping polls must report the native quota error only once');
  }
});
}

test('stopping during model initialization never submits a native task', async () => {
  const sessionId = 'antigravity-stop-during-init';
  const events: AnyRecord[] = [];
  let resolveModel!: (model: string) => void;
  const running = spawnAntigravity('do not submit', { sessionId }, {
    send: (event: AnyRecord) => { events.push(event); },
  } as never, {
    resolveProviderSessionId: () => null,
    resolveResumeModel: () => new Promise<string>((resolve) => { resolveModel = resolve; }),
  } as never);
  assert.equal(isAntigravitySessionActive(sessionId), true);
  assert.equal(await antigravityRuntime.abort(sessionId), true);
  resolveModel('flash');
  await running;
  assert.equal(isAntigravitySessionActive(sessionId), false);
  assert.deepEqual(events.map((event) => event.kind), ['complete']);
  assert.equal(events[0].aborted, true);
});

test('stopping during conversation creation cancels the eventual native id exactly once', { timeout: 15_000 }, async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'antigravity-stop-create-'));
  const previousAddress = process.env.ANTIGRAVITY_LS_ADDRESS;
  const previousToken = process.env.ANTIGRAVITY_CSRF_TOKEN;
  const sessionId = 'antigravity-stop-during-create';
  const events: AnyRecord[] = [];
  const cancelledIds: string[] = [];
  let releaseCreation: (() => void) | undefined;
  let mappedId: string | undefined;
  let running: Promise<void> | undefined;
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    response.setHeader('Content-Type', 'application/json');
    if (request.url === '/submit') {
      releaseCreation = () => {
        if (!response.writableEnded) response.end(JSON.stringify({ response: { newConversation: { conversationId: 'created-after-stop' } } }));
      };
    } else if (request.url?.endsWith('/CancelCascadeInvocation')) {
      cancelledIds.push(JSON.parse(Buffer.concat(chunks).toString()).cascadeId);
      response.end('{}');
    } else if (request.url?.endsWith('/GetCascadeTrajectory')) {
      response.end(JSON.stringify({ status: 'CASCADE_RUN_STATUS_IDLE' }));
    } else {
      response.statusCode = 500;
      response.end(JSON.stringify({ message: 'unexpected native call after stop' }));
    }
  });
  t.after(async () => {
    releaseCreation?.();
    if (isAntigravitySessionActive(sessionId)) await antigravityRuntime.abort(sessionId);
    await running?.catch(() => {});
    await new Promise<void>((resolve) => server.close(() => resolve()));
    if (previousAddress === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = previousAddress;
    if (previousToken === undefined) delete process.env.ANTIGRAVITY_CSRF_TOKEN;
    else process.env.ANTIGRAVITY_CSRF_TOKEN = previousToken;
    invalidateAntigravityConnectionCache();
    await rm(directory, { recursive: true, force: true });
  });
  t.mock.method(os, 'homedir', () => directory);
  const bin = path.join(directory, '.gemini', 'antigravity', 'bin');
  await mkdir(bin, { recursive: true });
  await writeFile(path.join(bin, 'agentapi'), `#!${process.execPath}
require('node:http').get('http://' + process.env.ANTIGRAVITY_LS_ADDRESS + '/submit', response => {
  response.pipe(process.stdout);
});
`, { mode: 0o755 });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  process.env.ANTIGRAVITY_LS_ADDRESS = `127.0.0.1:${address.port}`;
  process.env.ANTIGRAVITY_CSRF_TOKEN = 'test-csrf';
  invalidateAntigravityConnectionCache();
  running = spawnAntigravity('test delayed submission', { sessionId, cwd: directory }, {
    send: (event: AnyRecord) => { events.push(event); },
    setSessionId: (id: string) => { mappedId = id; },
  } as never, {
    resolveProviderSessionId: () => null,
    resolveResumeModel: async () => 'flash',
  } as never);
  await waitFor(() => Boolean(releaseCreation), 'new-conversation did not start');
  let acknowledged = false;
  const stopping = antigravityRuntime.abort(sessionId).then((success) => { acknowledged = true; return success; });
  const duplicateStop = antigravityRuntime.abort(sessionId);
  assert.equal(acknowledged, false);
  assert.deepEqual(cancelledIds, [], 'stop must wait for the native id');
  releaseCreation?.();
  assert.deepEqual(await Promise.all([stopping, duplicateStop]), [true, true]);
  await running;
  assert.equal(mappedId, 'created-after-stop');
  assert.deepEqual(cancelledIds, ['created-after-stop']);
  assert.deepEqual(events.filter((event) => event.kind !== 'status').map((event) => [event.kind, event.aborted]),
    [['session_created', undefined], ['complete', true]]);
  assert.equal(isAntigravitySessionActive(sessionId), false);
});

for (const failCancellation of [false, true]) {
test(`native stop waits for idle, preserves failures, and discards an in-flight poll (failure=${failCancellation})`, { concurrency: false, timeout: 20_000 }, async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'antigravity-stop-'));
  const previousDatabasePath = process.env.DATABASE_PATH;
  const sessionId = 'antigravity-cancel-session';
  let fail = failCancellation;
  let status = 'CASCADE_RUN_STATUS_CANCELING';
  let statusReads = 0;
  let releasePoll: (() => void) | undefined;
  let releaseCancel: (() => void) | undefined;
  let releaseAnswer: (() => void) | undefined;
  const requests: Array<{ method: string; body: AnyRecord }> = [];
  const lateTool = {
    type: 'CORTEX_STEP_TYPE_RUN_COMMAND', status: 'CORTEX_STEP_STATUS_DONE',
    metadata: { sourceTrajectoryStepInfo: { stepIndex: 133 } },
    runCommand: { commandLine: 'echo late', exitCode: 0 },
  };
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const method = request.url?.split('/').at(-1) ?? '';
    requests.push({ method, body: JSON.parse(Buffer.concat(chunks).toString()) });
    response.setHeader('Content-Type', 'application/json');
    if (method === 'GetCascadeTrajectorySteps') {
      releasePoll = () => response.end(JSON.stringify({ steps: [waitingStep(), lateTool] }));
    } else if (method === 'GetCascadeTrajectory') {
      statusReads += 1;
      response.end(JSON.stringify({ status }));
    } else if (method === 'CancelCascadeInvocation') {
      releaseCancel = () => {
        response.statusCode = fail ? 500 : 200;
        response.end(JSON.stringify(fail ? { message: 'native stop failed' } : {}));
      };
    } else if (method === 'ForceStopCascadeTree') {
      response.statusCode = fail ? 500 : 200;
      response.end(JSON.stringify(fail ? { message: 'native tree stop failed' } : {}));
    } else if (method === 'HandleCascadeUserInteraction') {
      releaseAnswer = () => response.end('{}');
    } else {
      response.end('{}');
    }
  });
  t.after(async () => {
    fail = false;
    status = 'CASCADE_RUN_STATUS_IDLE';
    releasePoll?.();
    releaseCancel?.();
    releaseAnswer?.();
    // Release any RPC started by cleanup as well.
    const cleanupTimer = setInterval(() => { releasePoll?.(); releaseCancel?.(); }, 20);
    try {
      if (isAntigravitySessionActive(sessionId)) await antigravityRuntime.abort(sessionId);
      chatRunRegistry.clearAll();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    } finally {
      clearInterval(cleanupTimer);
      closeConnection();
      if (previousDatabasePath === undefined) delete process.env.DATABASE_PATH;
      else process.env.DATABASE_PATH = previousDatabasePath;
      await rm(directory, { recursive: true, force: true });
    }
  });
  closeConnection();
  process.env.DATABASE_PATH = path.join(directory, 'auth.db');
  await initializeDatabase();
  sessionsDb.createAppSession(sessionId, 'antigravity', directory);
  t.mock.method(os, 'homedir', () => directory);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const connection = { address: `127.0.0.1:${address.port}`, csrfToken: 'test-csrf', pid: 0 };
  await restoreAntigravityQuestionTurn(sessionId, 'test-cascade', [waitingStep()], connection);
  const run = chatRunRegistry.getRun(sessionId);
  assert.ok(run);
  await waitFor(() => Boolean(releasePoll), 'initial native poll did not start');
  if (!failCancellation) {
    const pending = antigravityRuntime.permissions.listPending(sessionId)[0] as { requestId: string } | undefined;
    assert.ok(pending);
    antigravityRuntime.permissions.resolve(pending.requestId, ANSWER);
    await waitFor(() => Boolean(releaseAnswer), 'answer submission did not start');
  }
  let acknowledged = false;
  const stopping = antigravityRuntime.abort(sessionId);
  const outcome = stopping.then((value) => { acknowledged = true; return value; }, (error: unknown) => error);
  if (!failCancellation) {
    await delay(30);
    assert.equal(releaseCancel, undefined, 'stop must follow the in-flight answer submission');
    releaseAnswer?.();
  }
  await waitFor(() => Boolean(releaseCancel), 'native cancellation was not requested');
  assert.deepEqual(requests.find((request) => request.method === 'CancelCascadeInvocation')?.body,
    { cascadeId: 'test-cascade', killBackgroundTasks: true });
  assert.equal(acknowledged, false);
  assert.equal(isAntigravitySessionActive(sessionId), true);
  releaseCancel?.();
  if (failCancellation) {
    assert.match(String(await outcome), /native tree stop failed/);
    assert.equal(isAntigravitySessionActive(sessionId), true, 'a rejected cancellation must retain its live task');
    assert.equal(chatRunRegistry.isProcessing(sessionId), true);
    assert.equal(antigravityRuntime.permissions.listPending(sessionId).length, 1);
    releasePoll?.();
    await waitFor(() => run.events.some((event) => event.kind === 'tool_use'), 'polling did not resume after cancellation failed');
    fail = false;
    status = 'CASCADE_RUN_STATUS_IDLE';
    releaseCancel = undefined;
    const retry = antigravityRuntime.abort(sessionId);
    await waitFor(() => Boolean(releaseCancel), 'retry did not call the native API');
    (releaseCancel as (() => void) | undefined)?.();
    assert.equal(await retry, true);
  } else {
    await waitFor(() => statusReads > 0, 'cancellation did not check native status');
    assert.equal(acknowledged, false, 'a cancellation RPC acknowledgement is not an idle confirmation');
    assert.equal(run.events.some((event) => event.kind === 'complete'), false);
    status = 'CASCADE_RUN_STATUS_IDLE';
    assert.equal(await outcome, true);
  }
  chatRunRegistry.completeRunIfCurrent(run, { exitCode: 0, aborted: true });
  const terminalEventCount = run.events.length;
  releasePoll?.();
  await delay(50);
  assert.equal(run.events.length, terminalEventCount, 'a cancelled poll emitted task output after completion');
  assert.equal(isAntigravitySessionActive(sessionId), false);
  assert.equal(antigravityRuntime.permissions.listPending(sessionId).length, 0);
  // The persisted interrupted outcome also guards recovery after registry loss.
  chatRunRegistry.clearAll();
  await restoreAntigravityQuestionTurn(sessionId, 'test-cascade', [waitingStep()], connection);
  assert.equal(chatRunRegistry.isProcessing(sessionId), false, 'history revived a cancelled WAITING question');
});
}
