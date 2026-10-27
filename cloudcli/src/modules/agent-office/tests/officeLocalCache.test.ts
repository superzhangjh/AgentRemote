import assert from 'node:assert/strict';

import { afterEach, beforeEach, test, vi } from 'vitest';

import type { TaskHistoryMessage, TaskView } from '@/shared/types';
import {
  readCachedHistory,
  readCachedTask,
  readCachedTaskList,
  removeCachedHistory,
  removeCachedTask,
  writeCachedHistory,
  writeCachedTask,
  writeCachedTaskList,
} from '@/modules/agent-office/utils/officeLocalCache';

const buildTask = (taskId: string, status = 'active'): TaskView => ({
  taskId,
  title: `任务 ${taskId}`,
  goal: null,
  projectPath: '/repo/a',
  projectId: 'project-a',
  projectName: '应用',
  provider: 'codex',
  status,
  bossStatus: 'idle',
  primarySessionId: `boss-${taskId}`,
  createdAt: '2026-10-10T00:00:00Z',
  updatedAt: '2026-10-10T00:00:00Z',
  executions: [],
  timeline: [],
  workItems: [],
  cost: { taskId, tokensUsed: 0, anyUsageUnknown: false },
  latestHandoff: null,
});

const buildMessage = (index: number, content = `消息 ${index}`): TaskHistoryMessage => ({
  id: `message-${index}`,
  sessionId: 'boss-a',
  executionId: 'boss-a',
  provider: 'codex',
  roleInTask: 'main',
  kind: 'text',
  role: 'assistant',
  content,
  timestamp: `2026-10-10T00:${String(index % 60).padStart(2, '0')}:00Z`,
});

beforeEach(() => {
  localStorage.clear();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

test('task list snapshots are stored per lane and read back', () => {
  writeCachedTaskList('active', [buildTask('task-a')]);
  writeCachedTaskList('archived', [buildTask('task-b', 'archived')]);

  assert.deepEqual(readCachedTaskList('active')?.map((task) => task.taskId), ['task-a']);
  assert.deepEqual(readCachedTaskList('archived')?.map((task) => task.taskId), ['task-b']);
});

test('an absent lane snapshot reads as null instead of an empty list', () => {
  assert.equal(readCachedTaskList('active'), null);
});

test('an empty list clears the lane so deleted tasks do not come back', () => {
  writeCachedTaskList('active', [buildTask('task-a')]);
  assert.equal(readCachedTaskList('active')?.length, 1);

  writeCachedTaskList('active', []);

  assert.equal(readCachedTaskList('active'), null);
});

test('the task list cache keeps only its newest entries', () => {
  writeCachedTaskList('active', Array.from({ length: 50 }, (_, index) => buildTask(`task-${index}`)));

  const cached = readCachedTaskList('active');
  assert.equal(cached?.length, 40);
  assert.equal(cached?.[0]?.taskId, 'task-0');
  assert.equal(cached?.[39]?.taskId, 'task-39');
});

test('a corrupt snapshot is removed instead of crashing the office', () => {
  localStorage.setItem('cloudcli-office-v1-tasks-active', '{not json');

  assert.equal(readCachedTaskList('active'), null);
  assert.equal(localStorage.getItem('cloudcli-office-v1-tasks-active'), null);
});

test('keys written by an older cache version are cleaned up', () => {
  localStorage.setItem('cloudcli-office-v0-tasks-active', JSON.stringify({ version: 0, savedAt: 1, value: [] }));

  readCachedTaskList('active');

  assert.equal(localStorage.getItem('cloudcli-office-v0-tasks-active'), null);
});

test('task snapshots and transcripts round-trip and can be removed together', () => {
  writeCachedTask(buildTask('task-a'));
  writeCachedHistory('task-a', [buildMessage(1), buildMessage(2)]);

  assert.equal(readCachedTask('task-a')?.title, '任务 task-a');
  assert.deepEqual(readCachedHistory('task-a')?.map((message) => message.id), ['message-1', 'message-2']);

  removeCachedTask('task-a');

  assert.equal(readCachedTask('task-a'), null);
  assert.equal(readCachedHistory('task-a'), null);
});

test('a transcript older than the count cap keeps only the newest messages', () => {
  writeCachedHistory('task-a', Array.from({ length: 250 }, (_, index) => buildMessage(index)));

  const cached = readCachedHistory('task-a');
  assert.equal(cached?.length, 200);
  assert.equal(cached?.[0]?.id, 'message-50');
  assert.equal(cached?.[199]?.id, 'message-249');
});

test('an oversized single message cannot exceed the transcript character budget', () => {
  writeCachedHistory('task-a', [buildMessage(1, 'x'.repeat(300_000))]);

  assert.equal(readCachedHistory('task-a'), null);
});

test('an empty transcript removes the previous cache instead of storing an empty one', () => {
  writeCachedHistory('task-a', [buildMessage(1)]);

  writeCachedHistory('task-a', []);

  assert.equal(readCachedHistory('task-a'), null);
});

test('history removal is independent from the task snapshot', () => {
  writeCachedTask(buildTask('task-a'));
  writeCachedHistory('task-a', [buildMessage(1)]);

  removeCachedHistory('task-a');

  assert.notEqual(readCachedTask('task-a'), null);
  assert.equal(readCachedHistory('task-a'), null);
});

test('deleting a task from the only lane prunes its snapshot and transcript', () => {
  writeCachedTaskList('active', [buildTask('task-a')]);
  writeCachedTaskList('archived', [buildTask('task-b', 'archived')]);
  writeCachedTask(buildTask('task-a'));
  writeCachedTask(buildTask('task-b', 'archived'));
  writeCachedHistory('task-a', [buildMessage(1)]);
  writeCachedHistory('task-b', [buildMessage(2)]);

  writeCachedTaskList('active', []);

  assert.equal(readCachedTask('task-a'), null);
  assert.equal(readCachedHistory('task-a'), null);
  // A task that still exists in the archived lane keeps its offline data.
  assert.notEqual(readCachedTask('task-b'), null);
  assert.notEqual(readCachedHistory('task-b'), null);
});

test('deleting an archived task removes its cache without touching active tasks', () => {
  writeCachedTaskList('active', [buildTask('task-a')]);
  writeCachedTaskList('archived', [buildTask('task-b', 'archived')]);
  writeCachedTask(buildTask('task-a'));
  writeCachedTask(buildTask('task-b', 'archived'));

  writeCachedTaskList('archived', []);

  assert.equal(readCachedTask('task-b'), null);
  assert.notEqual(readCachedTask('task-a'), null);
});

test('task snapshots are capped and the least recently written ones are dropped', () => {
  vi.useFakeTimers();
  for (let index = 0; index < 45; index += 1) {
    vi.setSystemTime(new Date(2026, 0, 1, 0, 0, index));
    writeCachedTask(buildTask(`task-${index}`));
  }

  assert.equal(readCachedTask('task-0'), null);
  assert.notEqual(readCachedTask('task-44'), null);
  const remaining = localStorage.length;
  assert.ok(remaining <= 40, `expected at most 40 task entries, found ${remaining}`);
});

test('unavailable storage degrades to no cache instead of throwing', () => {
  const getItem = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
    throw new Error('storage disabled');
  });

  assert.equal(readCachedTaskList('active'), null);
  assert.equal(readCachedTask('task-a'), null);
  assert.equal(readCachedHistory('task-a'), null);

  getItem.mockRestore();
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
    throw new Error('quota exceeded');
  });

  assert.doesNotThrow(() => writeCachedTaskList('active', [buildTask('task-a')]));
});
