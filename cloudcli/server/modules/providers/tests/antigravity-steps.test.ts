import assert from 'node:assert/strict';
import test from 'node:test';

import {
  extractFinishedTaskId,
  isTerminalStepStatus,
  parseAntigravityStep,
  readAntigravityStepIndex,
  resolveMatchingTaskId,
} from '@/modules/providers/list/antigravity/antigravity-steps.js';

/** Builds a step with the metadata fields Antigravity always writes. */
function step(index: number, type: string, payload: Record<string, unknown>, status = 'CORTEX_STEP_STATUS_DONE') {
  return {
    type,
    status,
    metadata: {
      createdAt: '2026-01-01T00:00:00.000Z',
      completedAt: '2026-01-01T00:00:01.000Z',
      sourceTrajectoryStepInfo: { stepIndex: index, cascadeId: 'conv-1' },
    },
    ...payload,
  };
}

test('reads user prompts and splits attachment path blocks', () => {
  const parsed = parseAntigravityStep(step(0, 'CORTEX_STEP_TYPE_USER_INPUT', {
    userInput: {
      items: [{
        text: 'Fix the bug\n\n<images_input>\n1. /tmp/shot.png (original name: shot.png)\n</images_input>',
      }],
    },
  }), 0);

  assert.ok(parsed);
  assert.equal(parsed.index, 0);
  assert.equal(parsed.userText, 'Fix the bug');
  assert.deepEqual(parsed.userImages, [{ path: '/tmp/shot.png', name: 'shot.png' }]);
});

test('keeps assistant prose and thinking from planner rows', () => {
  const parsed = parseAntigravityStep(step(3, 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', {
    plannerResponse: { thinking: 'Consider the tests first.', response: 'I will update the parser.' },
  }), 3);

  assert.ok(parsed);
  assert.equal(parsed.thinking, 'Consider the tests first.');
  assert.equal(parsed.assistantText, 'I will update the parser.');
});

test('turns a shell step into a Bash tool call with its output', () => {
  const parsed = parseAntigravityStep(step(4, 'CORTEX_STEP_TYPE_RUN_COMMAND', {
    runCommand: {
      commandLine: 'npm test',
      cwd: '/tmp/project',
      exitCode: 2,
      combinedOutput: { full: 'Command exited with code 2.' },
    },
  }), 4);

  assert.ok(parsed?.tool);
  assert.equal(parsed.tool.name, 'Bash');
  assert.equal(parsed.tool.terminal, true);
  assert.equal(parsed.tool.isError, true);
  assert.deepEqual(parsed.tool.input, { command: 'npm test', cwd: '/tmp/project' });
  assert.match(parsed.tool.result ?? '', /code 2/);
});

test('reconstructs an edit from a unified diff', () => {
  const parsed = parseAntigravityStep(step(5, 'CORTEX_STEP_TYPE_CODE_ACTION', {
    codeAction: {
      actionSpec: {
        command: {
          isEdit: true,
          file: { absoluteUri: 'file:///tmp/project/src/a.ts' },
        },
      },
      actionResult: {
        edit: {
          diff: {
            unifiedDiff: {
              lines: [
                { type: 'UNIFIED_DIFF_LINE_TYPE_UNCHANGED', text: 'const a = 1;' },
                { type: 'UNIFIED_DIFF_LINE_TYPE_REMOVED', text: 'const b = 2;' },
                { type: 'UNIFIED_DIFF_LINE_TYPE_ADDED', text: 'const b = 3;' },
              ],
            },
          },
        },
      },
      diffStats: { additions: 1, deletions: 1 },
    },
  }), 5);

  assert.ok(parsed?.tool);
  assert.equal(parsed.tool.name, 'Edit');
  assert.deepEqual(parsed.tool.input, {
    file_path: '/tmp/project/src/a.ts',
    old_string: 'const b = 2;',
    new_string: 'const b = 3;',
    diffStat: { additions: 1, deletions: 1 },
  });
  assert.equal(parsed.tool.result, '+1 -1');
});

test('only maps system messages sent on behalf of the user', () => {
  const userMessage = parseAntigravityStep(step(6, 'CORTEX_STEP_TYPE_SYSTEM_MESSAGE', {
    systemMessage: {
      message: '[Message] timestamp=2026-01-01T00:00:00Z sender=system priority=MESSAGE_PRIORITY_HIGH content=Continue please',
    },
  }), 6);
  assert.equal(userMessage?.userText, 'Continue please');

  const taskNotice = parseAntigravityStep(step(7, 'CORTEX_STEP_TYPE_SYSTEM_MESSAGE', {
    systemMessage: {
      message: '[Message] timestamp=2026-01-01T00:00:00Z sender=conv/task-1 priority=MESSAGE_PRIORITY_HIGH content=Task finished',
    },
  }), 7);
  assert.equal(taskNotice?.userText, undefined);
});

test('maps a generic tool call and its PascalCase arguments', () => {
  const genericStep = step(8, 'CORTEX_STEP_TYPE_GENERIC', {
    generic: {
      args: { Path: '/tmp/project/a.ts' },
      result: { result: 'file contents' },
    },
  });
  Object.assign(genericStep.metadata, {
    toolCall: { id: 'call-1', name: 'read_file', argumentsJson: '{}' },
  });
  const parsed = parseAntigravityStep(genericStep, 8);

  assert.ok(parsed?.tool);
  assert.equal(parsed.tool.name, 'Read');
  assert.deepEqual(parsed.tool.input, { Path: '/tmp/project/a.ts', file_path: '/tmp/project/a.ts' });
  assert.equal(parsed.tool.result, 'file contents');
});

test('leaves a waiting question to the live panel instead of duplicating it as a tool', () => {
  const parsed = parseAntigravityStep(step(12, 'CORTEX_STEP_TYPE_ASK_QUESTION', {
    requestedInteraction: {
      askQuestion: {
        questions: [{
          question: '下一步怎么处理？',
          options: [{ id: '1', text: '修复引擎' }, { id: '2', text: '暂不处理' }],
          isMultiSelect: false,
        }],
      },
    },
  }, 'CORTEX_STEP_STATUS_WAITING'), 12);

  assert.ok(parsed);
  assert.equal(parsed.tool, undefined);
});

test('turns an answered question into the shared Question card with the picked option', () => {
  const parsed = parseAntigravityStep(step(13, 'CORTEX_STEP_TYPE_ASK_QUESTION', {
    askQuestion: {
      questions: [{
        question: '下一步怎么处理？',
        options: [{ id: '1', text: '修复引擎' }, { id: '2', text: '暂不处理' }],
        selectedOptionIds: ['1'],
        isMultiSelect: false,
      }],
    },
  }), 13);

  assert.ok(parsed?.tool);
  assert.equal(parsed.tool.name, 'AskUserQuestion');
  assert.deepEqual(parsed.tool.input, {
    questions: [{ question: '下一步怎么处理？', options: [{ label: '修复引擎' }, { label: '暂不处理' }] }],
    answers: { '下一步怎么处理？': '修复引擎' },
  });
  assert.equal(parsed.tool.terminal, true);
});

test('maps recorded ask_question tool arguments when the answered payload is incomplete', () => {
  const raw = step(14, 'CORTEX_STEP_TYPE_ASK_QUESTION', {
    metadata: {
      createdAt: '2026-01-01T00:00:00.000Z',
      completedAt: '2026-01-01T00:00:01.000Z',
      sourceTrajectoryStepInfo: { stepIndex: 14, cascadeId: 'conv-1' },
      toolCall: {
        id: 'call-14',
        name: 'ask_question',
        argumentsJson: JSON.stringify({
          questions: [{
            question: '多选测试',
            is_multi_select: true,
            options: ['甲', '乙'],
          }],
        }),
      },
    },
  });

  const parsed = parseAntigravityStep(raw, 14);
  assert.ok(parsed?.tool);
  assert.equal(parsed.tool.name, 'AskUserQuestion');
  assert.deepEqual(parsed.tool.input, {
    questions: [{ question: '多选测试', multiSelect: true, options: [{ label: '甲' }, { label: '乙' }] }],
  });
});

test('exposes API failure steps so the runtime can report the real error', () => {
  const apiFailure = parseAntigravityStep(step(9, 'ERROR_MESSAGE', {
    error: 'API error: Post "https://oauth2.googleapis.com/token": EOF',
  }), 9);
  assert.equal(apiFailure?.error, 'API error: Post "https://oauth2.googleapis.com/token": EOF');

  const details = parseAntigravityStep(step(10, 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', {
    errorDetails: { message: 'quota exhausted' },
    plannerResponse: {},
  }), 10);
  assert.equal(details?.error, 'quota exhausted');

  const benign = parseAntigravityStep(step(11, 'CORTEX_STEP_TYPE_GENERIC', {
    message: 'ordinary tool output',
    generic: { name: 'read_file', result: { result: 'ok' } },
  }), 11);
  assert.equal(benign?.error, undefined);
});

test('preserves the native insufficient-credit explanation ahead of debug details', () => {
  const parsed = parseAntigravityStep(step(237, 'CORTEX_STEP_TYPE_ERROR_MESSAGE', {
    errorMessage: {
      error: {
        userErrorMessage: 'Your AI credits balance is too low to continue.',
        modelErrorMessage: 'RESOURCE_EXHAUSTED (code 429): Resource has been exhausted (e.g. check quota).',
        shortError: 'INSUFFICIENT_G1_CREDITS_BALANCE',
        fullError: 'HTTP 429: INSUFFICIENT_G1_CREDITS_BALANCE',
        errorCode: 429,
        userErrorNumber: '2008',
      },
      shouldShowUser: true,
    },
  }), 237);

  assert.equal(parsed?.error, 'Your AI credits balance is too low to continue.');
});

test('falls back to available native error text when the user-facing explanation is absent', () => {
  for (const field of ['modelErrorMessage', 'shortError', 'fullError']) {
    const parsed = parseAntigravityStep(step(9, 'CORTEX_STEP_TYPE_ERROR_MESSAGE', {
      errorMessage: { error: { userErrorMessage: '  ', [field]: ' INSUFFICIENT_G1_CREDITS_BALANCE ' } },
    }), 9);
    assert.equal(parsed?.error, 'INSUFFICIENT_G1_CREDITS_BALANCE');
  }
});

test('falls back to the array position when a step has no index', () => {
  const raw = { type: 'CORTEX_STEP_TYPE_USER_INPUT', metadata: {}, userInput: { userResponse: 'hi' } };
  assert.equal(readAntigravityStepIndex(raw, 12), 12);
});

test('isTerminalStepStatus recognises terminal vs running step statuses', () => {
  assert.equal(isTerminalStepStatus('CORTEX_STEP_STATUS_DONE'), true);
  assert.equal(isTerminalStepStatus('CORTEX_STEP_STATUS_ERROR'), true);
  assert.equal(isTerminalStepStatus('CORTEX_STEP_STATUS_CANCELED'), true);
  assert.equal(isTerminalStepStatus('CORTEX_STEP_STATUS_FAILED'), true);
  assert.equal(isTerminalStepStatus('DONE'), true);
  assert.equal(isTerminalStepStatus('ERROR'), true);
  assert.equal(isTerminalStepStatus('CANCELED'), true);
  assert.equal(isTerminalStepStatus('FAILED'), true);
  assert.equal(isTerminalStepStatus('RUNNING'), false);
  assert.equal(isTerminalStepStatus('CORTEX_STEP_STATUS_RUNNING'), false);
  assert.equal(isTerminalStepStatus('PENDING'), false);
});

test('extractFinishedTaskId and resolveMatchingTaskId match background task lifecycle', () => {
  const notice1 = '[Message] timestamp=2026-11-02T15:30:58Z sender=17cc3afe-1fc0/task-29 priority=MESSAGE_PRIORITY_HIGH content=Task id "17cc3afe-1fc0/task-29" finished with result:\nok';
  assert.equal(extractFinishedTaskId(notice1), '17cc3afe-1fc0/task-29');

  const notice2 = 'Task id task-35 finished';
  assert.equal(extractFinishedTaskId(notice2), 'task-35');

  const pending = new Set(['17cc3afe-1fc0/task-29', 'task-35']);
  assert.equal(resolveMatchingTaskId(pending, '17cc3afe-1fc0/task-29'), '17cc3afe-1fc0/task-29');
  assert.equal(resolveMatchingTaskId(pending, 'task-29'), '17cc3afe-1fc0/task-29');
  assert.equal(resolveMatchingTaskId(pending, 'task-35'), 'task-35');
  assert.equal(resolveMatchingTaskId(pending, 'other/task-35'), 'task-35');
  assert.equal(resolveMatchingTaskId(pending, 'unknown'), null);
});
