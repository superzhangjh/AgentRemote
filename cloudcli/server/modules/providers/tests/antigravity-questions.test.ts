import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import Database from 'better-sqlite3';

import { closeConnection, initializeDatabase, sessionsDb } from '@/modules/database/index.js';
import { antigravitySummariesDbPath } from '@/modules/providers/list/antigravity/antigravity-client.js';
import { buildAntigravityQuestionResponse, readAntigravityQuestion } from '@/modules/providers/list/antigravity/antigravity-questions.js';
import { antigravityRuntime, isAntigravitySessionActive, restoreAntigravityQuestionTurn } from '@/modules/providers/list/antigravity/antigravity-runtime.provider.js';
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
  assert.equal(readAntigravityQuestion({ ...step, requestedInteraction: undefined }, 4), null);
  assert.equal(readAntigravityQuestion({ ...step, metadata: {} }, 4), null);
  assert.equal(readAntigravityQuestion({ ...step, requestedInteraction: { askQuestion: { questions: [] } } }, 4), null);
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

test('restored questions retry failed submissions, deduplicate answers and unlock only after native completion', { concurrency: false, timeout: 20_000 }, async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'antigravity-questions-'));
  const previousDatabasePath = process.env.DATABASE_PATH;
  const sessionId = 'test-antigravity-question-session';
  const requests: Array<{ method: string; body: AnyRecord; csrfToken: string | string[] | undefined }> = [];
  let step = waitingStep();
  let answerCalls = 0;
  let releaseAnswer: (() => void) | undefined;
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const method = request.url?.split('/').at(-1) ?? '';
    requests.push({ method, body: JSON.parse(Buffer.concat(chunks).toString()), csrfToken: request.headers['x-codeium-csrf-token'] });
    response.setHeader('Content-Type', 'application/json');
    if (method === 'GetCascadeTrajectorySteps') {
      response.end(JSON.stringify({ steps: [step] }));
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
      antigravityRuntime.abort(sessionId);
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
  await waitFor(() => !chatRunRegistry.isProcessing(sessionId) && !isAntigravitySessionActive(sessionId), 'native completion did not unlock the restored session');
  assert.equal(antigravityRuntime.permissions.listPending(sessionId).length, 0);
  assert.equal(run.status, 'completed');
  assert.equal(run.events.filter((event) => event.kind === 'complete').length, 1);
});
