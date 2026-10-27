import type { TaskHistoryMessage, TaskView } from '@/shared/types';

/**
 * Persists the office task list, per-task snapshots and chat transcripts so the
 * office paints its last known state before the network answers. Bump the
 * version whenever the cached `TaskView`/history shape changes; entries written
 * by an older frontend are then discarded during the stale-key cleanup instead
 * of being fed to the renderer.
 */
const OFFICE_CACHE_VERSION = 1;

const CACHE_KEY_PREFIX = `cloudcli-office-v${OFFICE_CACHE_VERSION}-`;
/** Any office cache key that does not carry the current version is dead weight. */
const LEGACY_CACHE_KEY_PREFIX = 'cloudcli-office-';
const TASK_LIST_KEYS = {
  active: `${CACHE_KEY_PREFIX}tasks-active`,
  archived: `${CACHE_KEY_PREFIX}tasks-archived`,
} as const;

/** Caps keep a long-lived browser from filling its storage quota with task data. */
const MAX_CACHED_TASKS = 40;
const MAX_HISTORY_MESSAGES = 200;
/**
 * Raw character budget for one transcript. Message bodies are free-form, so a
 * handful of very large turns is capped even when the count stays under the
 * message limit.
 */
const MAX_HISTORY_CHARS = 250_000;

/** Which list lane a task belonged to when it was cached. */
type CachedTaskLane = keyof typeof TASK_LIST_KEYS;

type CacheEnvelope<T> = {
  version: number;
  savedAt: number;
  value: T;
};

type CachedTaskEntry = {
  key: string;
  taskId: string;
  savedAt: number;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null;

const isTaskView = (value: unknown): value is TaskView =>
  isRecord(value) && typeof value.taskId === 'string' && value.taskId.length > 0;

const isTaskList = (value: unknown): value is TaskView[] =>
  Array.isArray(value) && value.every(isTaskView);

const isHistoryMessage = (value: unknown): value is TaskHistoryMessage =>
  isRecord(value) && typeof value.id === 'string' && typeof value.timestamp === 'string';

const isHistory = (value: unknown): value is TaskHistoryMessage[] =>
  Array.isArray(value) && value.every(isHistoryMessage);

const removeKey = (key: string): void => {
  try {
    localStorage.removeItem(key);
  } catch {
    // Storage can be unavailable (private mode, disabled cookies); the cache is
    // only an accelerator, so every failure degrades to a network-only read.
  }
};

const taskSnapshotKey = (taskId: string): string =>
  `${CACHE_KEY_PREFIX}task-${encodeURIComponent(taskId)}`;

const historyKey = (taskId: string): string =>
  `${CACHE_KEY_PREFIX}history-${encodeURIComponent(taskId)}`;

/** Removes caches written by older builds so they cannot accumulate forever. */
const purgeLegacyKeys = (): void => {
  try {
    const stale: string[] = [];
    for (let index = 0; index < localStorage.length; index += 1) {
      const key = localStorage.key(index);
      if (key && key.startsWith(LEGACY_CACHE_KEY_PREFIX) && !key.startsWith(CACHE_KEY_PREFIX)) {
        stale.push(key);
      }
    }
    for (const key of stale) removeKey(key);
  } catch {
    // Ignore storage enumeration failures.
  }
};

const readEnvelope = <T>(key: string, validate: (value: unknown) => value is T): T | null => {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return null;

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      removeKey(key);
      return null;
    }

    if (!isRecord(parsed)) {
      removeKey(key);
      return null;
    }

    const envelope = parsed as Partial<CacheEnvelope<T>>;
    if (
      envelope.version !== OFFICE_CACHE_VERSION ||
      typeof envelope.savedAt !== 'number' ||
      !validate(envelope.value)
    ) {
      removeKey(key);
      return null;
    }

    return envelope.value;
  } catch {
    return null;
  }
};

/** True when the stored value is already identical, so polling does not rewrite it. */
const isSameCachedValue = <T>(key: string, validate: (value: unknown) => value is T, value: T): boolean => {
  const existing = readEnvelope(key, validate);
  if (!existing) return false;
  try {
    return JSON.stringify(existing) === JSON.stringify(value);
  } catch {
    return false;
  }
};

const writeEnvelope = <T>(key: string, value: T): void => {
  const persist = () => {
    localStorage.setItem(key, JSON.stringify({
      version: OFFICE_CACHE_VERSION,
      savedAt: Date.now(),
      value,
    } satisfies CacheEnvelope<T>));
  };

  try {
    persist();
  } catch {
    // Quota pressure is usually caused by old transcripts. Drop the least
    // recently used task caches and retry once before giving up on this write.
    dropOldestTaskCaches(1);
    try {
      persist();
    } catch {
      removeKey(key);
    }
  }
};

/** All currently readable task snapshots, oldest first, used for pruning. */
const readCachedTaskEntries = (): CachedTaskEntry[] => {
  purgeLegacyKeys();
  const entries: CachedTaskEntry[] = [];
  try {
    for (let index = 0; index < localStorage.length; index += 1) {
      const key = localStorage.key(index);
      if (!key || !key.startsWith(`${CACHE_KEY_PREFIX}task-`)) continue;

      const task = readEnvelope(key, isTaskView);
      if (!task) continue;

      let savedAt = 0;
      try {
        const raw = localStorage.getItem(key);
        const parsed = raw ? JSON.parse(raw) as Partial<CacheEnvelope<TaskView>> : null;
        savedAt = typeof parsed?.savedAt === 'number' ? parsed.savedAt : 0;
      } catch {
        savedAt = 0;
      }

      entries.push({ key, taskId: task.taskId, savedAt });
    }
  } catch {
    return entries;
  }

  return entries.sort((left, right) => left.savedAt - right.savedAt);
};

/** Drops the oldest task snapshots, oldest first, to relieve quota pressure. */
const dropOldestTaskCaches = (count: number): void => {
  const entries = readCachedTaskEntries();
  for (let index = 0; index < count; index += 1) {
    const entry = entries[index];
    if (!entry) break;
    removeKey(entry.key);
    removeKey(historyKey(entry.taskId));
  }
};

/** Drops snapshots and transcripts whose task is gone from every known list. */
const pruneTaskCaches = (keepTaskIds: Set<string>): void => {
  const entries = readCachedTaskEntries();
  for (const entry of entries) {
    if (!keepTaskIds.has(entry.taskId)) {
      removeKey(entry.key);
      removeKey(historyKey(entry.taskId));
    }
  }

  const remaining = readCachedTaskEntries();
  const overflow = remaining.length - MAX_CACHED_TASKS;
  for (let index = 0; index < overflow; index += 1) {
    const entry = remaining[index];
    if (!entry) break;
    removeKey(entry.key);
    removeKey(historyKey(entry.taskId));
  }
};

/**
 * Reads one lane's task list. Returns `null` when no usable snapshot exists so
 * the hook can distinguish "never cached" from "cached but empty".
 */
export function readCachedTaskList(lane: CachedTaskLane): TaskView[] | null {
  purgeLegacyKeys();
  return readEnvelope(TASK_LIST_KEYS[lane], isTaskList);
}

/**
 * Stores one lane's task list.
 *
 * An empty list clears the lane instead of keeping stale rows, so tasks deleted
 * on the server cannot be resurrected by the next cold start. Snapshot and
 * transcript caches are then pruned against both lanes, which keeps a task that
 * moved between active and archived while removing genuinely deleted ones.
 */
export function writeCachedTaskList(lane: CachedTaskLane, tasks: TaskView[]): void {
  purgeLegacyKeys();

  if (!Array.isArray(tasks) || tasks.length === 0) {
    removeKey(TASK_LIST_KEYS[lane]);
    const otherLane = lane === 'active' ? 'archived' : 'active';
    pruneTaskCaches(new Set(readCachedTaskList(otherLane)?.map((task) => task.taskId) ?? []));
    return;
  }

  // The server sorts the newest task first, so trimming keeps the recent list
  // that a cold start or offline visit actually needs.
  const cachedTasks = tasks.slice(0, MAX_CACHED_TASKS);
  if (!isSameCachedValue(TASK_LIST_KEYS[lane], isTaskList, cachedTasks)) {
    writeEnvelope(TASK_LIST_KEYS[lane], cachedTasks);
  }

  const otherLane = lane === 'active' ? 'archived' : 'active';
  const keepTaskIds = new Set([
    ...cachedTasks.map((task) => task.taskId),
    ...readCachedTaskList(otherLane)?.map((task) => task.taskId) ?? [],
  ]);
  pruneTaskCaches(keepTaskIds);
}

/** Reads one cached task snapshot, or `null` when none is usable. */
export function readCachedTask(taskId: string): TaskView | null {
  purgeLegacyKeys();
  return readEnvelope(taskSnapshotKey(taskId), isTaskView);
}

/** Persists the latest server snapshot for one task. */
export function writeCachedTask(task: TaskView): void {
  if (!isTaskView(task)) return;
  purgeLegacyKeys();
  const key = taskSnapshotKey(task.taskId);
  // The detail endpoint is polled every few seconds; skip no-op writes so a
  // long conversation does not serialize and persist the same snapshot forever.
  if (!isSameCachedValue(key, isTaskView, task)) {
    writeEnvelope(key, task);
  }

  const active = readCachedTaskList('active');
  const archived = readCachedTaskList('archived');
  if (active || archived) {
    pruneTaskCaches(new Set([
      ...active?.map((entry) => entry.taskId) ?? [],
      ...archived?.map((entry) => entry.taskId) ?? [],
      task.taskId,
    ]));
    return;
  }

  // No list snapshot yet (for example a direct link opened offline), so keep
  // the other task caches and only enforce the overall capacity.
  dropOldestTaskCaches(Math.max(0, readCachedTaskEntries().length - MAX_CACHED_TASKS));
}

/** Removes a task snapshot and its transcript, e.g. after the server reports 404. */
export function removeCachedTask(taskId: string): void {
  removeKey(taskSnapshotKey(taskId));
  removeKey(historyKey(taskId));
}

/** Trims a transcript to the newest messages that fit the count and size caps. */
const capHistory = (messages: TaskHistoryMessage[]): TaskHistoryMessage[] => {
  const newest = messages.slice(-MAX_HISTORY_MESSAGES);
  let usedChars = 0;
  let firstKeptIndex = newest.length;

  for (let index = newest.length - 1; index >= 0; index -= 1) {
    const message = newest[index];
    if (!message) break;
    const size = JSON.stringify(message).length;
    if (usedChars + size > MAX_HISTORY_CHARS) break;
    usedChars += size;
    firstKeptIndex = index;
  }

  return newest.slice(firstKeptIndex);
};

/** Reads a task transcript, or `null` when nothing is cached. */
export function readCachedHistory(taskId: string): TaskHistoryMessage[] | null {
  purgeLegacyKeys();
  return readEnvelope(historyKey(taskId), isHistory);
}

/**
 * Stores the merged transcript for one task. Empty transcripts remove the key
 * rather than caching an empty array, so a failed first load does not make the
 * next visit believe there is simply no conversation.
 */
export function writeCachedHistory(taskId: string, messages: TaskHistoryMessage[]): void {
  purgeLegacyKeys();

  if (!Array.isArray(messages) || messages.length === 0) {
    removeKey(historyKey(taskId));
    return;
  }

  const capped = capHistory(messages.filter(isHistoryMessage));
  if (capped.length === 0) {
    removeKey(historyKey(taskId));
    return;
  }

  writeEnvelope(historyKey(taskId), capped);
}

/** Removes only the transcript for a task, e.g. when history returns 404. */
export function removeCachedHistory(taskId: string): void {
  removeKey(historyKey(taskId));
}
