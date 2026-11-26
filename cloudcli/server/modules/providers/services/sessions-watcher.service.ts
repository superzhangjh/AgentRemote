import os from 'node:os';
import path from 'node:path';
import { promises as fsPromises } from 'node:fs';

import chokidar, { type FSWatcher } from 'chokidar';

import { sessionsDb, userDb } from '@/modules/database/index.js';
import { notifyRunStopped, sendDesktopTaskProgress } from '@/modules/notifications/index.js';
import { sessionSynchronizerService } from '@/modules/providers/services/session-synchronizer.service.js';
import { sessionsService } from '@/modules/providers/services/sessions.service.js';
import {
  broadcastSessionUpsertedBatch,
  chatRunRegistry,
  isExternalSessionBusy,
  listExternalBusySessions,
  setExternalSessionActivity,
} from '@/modules/websocket/index.js';
import type { LLMProvider } from '@/shared/types.js';

type WatcherEventType = 'add' | 'change';

const PROVIDER_WATCH_PATHS: Array<{ provider: LLMProvider; rootPath: string }> = [
  {
    provider: 'claude',
    rootPath: path.join(os.homedir(), '.claude', 'projects'),
  },
  {
    provider: 'cursor',
    rootPath: path.join(os.homedir(), '.cursor', 'projects'),
  },
  {
    provider: 'codex',
    rootPath: path.join(os.homedir(), '.codex', 'sessions'),
  },
  {
    provider: 'gemini',
    rootPath: path.join(os.homedir(), '.gemini', 'tmp'),
  },
  {
    provider: 'antigravity',
    rootPath: path.join(os.homedir(), '.gemini', 'antigravity'),
  },
  {
    provider: 'opencode',
    rootPath: path.join(os.homedir(), '.local', 'share', 'opencode'),
  },
  {
    provider: 'kiro',
    rootPath: path.join(os.homedir(), '.kiro', 'sessions'),
  },
];

// Only these providers need a recursive watch. OpenCode and Antigravity report
// changes through database files that live directly in the provider root, so
// recursively watching their storage trees would add tens of thousands of
// handles without ever producing a target event.
const SHALLOW_WATCH_PROVIDERS = new Set<LLMProvider>(['opencode', 'antigravity']);

// chokidar v4 removed glob support, so ignore rules match the entry name at any
// depth instead of glob patterns that silently stop working.
const WATCHER_IGNORED_DIRECTORY_NAMES = new Set([
  'node_modules', '.git', 'dist', 'build', 'subagents', 'tool-results',
  'brain', 'conversations', 'annotations', 'presence', 'crashes', 'builtin',
]);

const WATCHER_IGNORED_FILE_SUFFIXES = ['.tmp', '.swp', '.DS_Store'];

/**
 * Ignores generated, transient, and bulky directory trees while walking
 * provider session roots. Session watchers consume this predicate as chokidar's
 * `ignored` option.
 */
function ignoreWatcherPath(candidatePath: string): boolean {
  const entryName = path.basename(candidatePath);
  return WATCHER_IGNORED_DIRECTORY_NAMES.has(entryName)
    || WATCHER_IGNORED_FILE_SUFFIXES.some((suffix) => entryName.endsWith(suffix));
}

const PROJECTS_UPDATE_DEBOUNCE_MS = 500;
const PROJECTS_UPDATE_MAX_WAIT_MS = 2_000;

const watchers: FSWatcher[] = [];
/** Re-checks externally owned Codex turns so a missed completion cannot leave a row spinning forever. */
let externalCodexActivityTimer: ReturnType<typeof setInterval> | null = null;

type PendingWatcherUpdate = {
  providers: Set<LLMProvider>;
  changeTypes: Set<WatcherEventType>;
  /**
   * App-facing ids returned by synchronizers after indexing their native ids.
   */
  updatedSessionIds: Set<string>;
};

let pendingWatcherUpdate: PendingWatcherUpdate | null = null;
let pendingWatcherUpdateStartedAt: number | null = null;
let pendingWatcherFlushTimer: ReturnType<typeof setTimeout> | null = null;
let watcherRefreshInFlight = false;
let watcherRescheduleAfterRefresh = false;

async function syncCodexActivity(sessionId: string, notifyCompletion: boolean): Promise<void> {
  if (chatRunRegistry.isProcessing(sessionId)) return;
  const running = await sessionsService.isExternalCodexSessionRunning(sessionId);
  const wasRunning = isExternalSessionBusy(sessionId);
  if (running === wasRunning) return;

  setExternalSessionActivity(sessionId, 'codex', running, running ? '外部运行中' : null);
  const userId = userDb.getFirstUser()?.id;
  if (!userId) return;
  const title = sessionsDb.getSessionName(sessionId, 'codex') || 'Codex 任务';
  sendDesktopTaskProgress(userId, {
    sessionId,
    provider: 'codex',
    title,
    detail: running ? '外部运行中' : '已完成',
    steps: 0,
    state: running ? 'running' : 'finished',
    // An external Codex turn is mirrored but cannot be answered from the phone,
    // so it is never reported as waiting on the user.
    waiting: false,
  });
  if (wasRunning && !running && notifyCompletion) {
    (notifyRunStopped as unknown as (input: {
      userId: number;
      provider: string;
      sessionId: string;
      sessionName: string;
    }) => void)({ userId, provider: 'codex', sessionId, sessionName: title });
  }
}

/**
 * Filters watcher events to provider-specific session artifact file types.
 */
function isWatcherTargetFile(provider: LLMProvider, filePath: string): boolean {
  if (provider === 'antigravity') {
    return ['conversation_summaries.db', 'conversation_summaries.db-wal'].includes(path.basename(filePath));
  }

  if (provider === 'opencode') {
    return ['opencode.db', 'opencode.db-wal'].includes(path.basename(filePath));
  }

  if (provider === 'kiro') {
    return filePath.endsWith('.json') || filePath.endsWith('.jsonl');
  }

  return filePath.endsWith('.jsonl');
}

function clearPendingWatcherFlushTimer(): void {
  if (pendingWatcherFlushTimer) {
    clearTimeout(pendingWatcherFlushTimer);
    pendingWatcherFlushTimer = null;
  }
}

function schedulePendingWatcherFlush(): void {
  if (!pendingWatcherUpdate) {
    return;
  }

  const now = Date.now();
  if (pendingWatcherUpdateStartedAt === null) {
    pendingWatcherUpdateStartedAt = now;
  }

  const elapsed = now - pendingWatcherUpdateStartedAt;
  const remainingMaxWait = Math.max(0, PROJECTS_UPDATE_MAX_WAIT_MS - elapsed);
  const delay = Math.min(PROJECTS_UPDATE_DEBOUNCE_MS, remainingMaxWait);

  clearPendingWatcherFlushTimer();
  pendingWatcherFlushTimer = setTimeout(() => {
    void flushPendingWatcherUpdate();
  }, delay);
}

function queuePendingWatcherUpdate(
  eventType: WatcherEventType,
  provider: LLMProvider,
  updatedSessionId: string | null
): void {
  if (!pendingWatcherUpdate) {
    pendingWatcherUpdate = {
      providers: new Set<LLMProvider>(),
      changeTypes: new Set<WatcherEventType>(),
      updatedSessionIds: new Set<string>(),
    };
  }

  pendingWatcherUpdate.providers.add(provider);
  pendingWatcherUpdate.changeTypes.add(eventType);
  if (updatedSessionId) {
    pendingWatcherUpdate.updatedSessionIds.add(updatedSessionId);
  }

  schedulePendingWatcherFlush();
}

async function flushPendingWatcherUpdate(): Promise<void> {
  clearPendingWatcherFlushTimer();

  if (!pendingWatcherUpdate) {
    return;
  }

  if (watcherRefreshInFlight) {
    watcherRescheduleAfterRefresh = true;
    return;
  }

  const queuedUpdate = pendingWatcherUpdate;
  pendingWatcherUpdate = null;
  pendingWatcherUpdateStartedAt = null;
  watcherRefreshInFlight = true;

  try {
    // A provider file change during a CloudCLI-owned run is already visible in
    // its websocket stream. Other transcript changes have no live stream and
    // must refresh the open chat, even when an external process is busy.
    const locallyRunningSessionIds: string[] = [];
    const externallyUpdatedSessionIds: string[] = [];
    for (const sessionId of queuedUpdate.updatedSessionIds) {
      (chatRunRegistry.isProcessing(sessionId)
        ? locallyRunningSessionIds
        : externallyUpdatedSessionIds
      ).push(sessionId);
    }
    if (locallyRunningSessionIds.length > 0) {
      await broadcastSessionUpsertedBatch(locallyRunningSessionIds);
    }
    if (externallyUpdatedSessionIds.length > 0) {
      await broadcastSessionUpsertedBatch(externallyUpdatedSessionIds, 'external');
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error('Session watcher refresh failed while broadcasting session_upserted', { error: message });
  } finally {
    watcherRefreshInFlight = false;

    if (pendingWatcherUpdate || watcherRescheduleAfterRefresh) {
      watcherRescheduleAfterRefresh = false;
      schedulePendingWatcherFlush();
    }
  }
}

/**
 * Handles file watcher updates and triggers provider file-level synchronization.
 */
async function onUpdate(
  eventType: WatcherEventType,
  filePath: string,
  provider: LLMProvider
): Promise<void> {
  if (!isWatcherTargetFile(provider, filePath)) {
    return;
  }

  try {
    const result = await sessionSynchronizerService.synchronizeProviderFile(provider, filePath);
    if (!result.indexed) {
      return;
    }

    console.log(`Session synchronization triggered by ${eventType} event for provider "${provider}"`, {
      filePath,
      sessionId: result.sessionId,
    });
    if (provider === 'codex' && result.sessionId) {
      await syncCodexActivity(result.sessionId, true);
    }
    queuePendingWatcherUpdate(eventType, provider, result.sessionId);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`Session watcher sync failed for provider "${provider}"`, {
      eventType,
      filePath,
      error: message,
    });
  }
}

type PendingFileSync = {
  running: boolean;
  /** Event type observed while a sync was running; drives one trailing rerun. */
  queuedEventType: WatcherEventType | null;
};

const fileSyncStates = new Map<string, PendingFileSync>();

/**
 * Serializes and coalesces watcher-driven synchronization per provider file.
 *
 * OpenCode rewrites its WAL continuously while a turn streams, so the same
 * `opencode.db-wal` path delivers many change events per second. Running a
 * full `synchronizeFile` pass for each event saturated the main thread and the
 * provider HTTP APIs, which in turn starved every chat request. At most one
 * sync runs per file, with one trailing rerun when changes arrived while it was
 * busy, so the final state is still indexed.
 */
function scheduleFileSynchronization(
  eventType: WatcherEventType,
  filePath: string,
  provider: LLMProvider,
): void {
  const key = `${provider}:${filePath}`;
  const existing = fileSyncStates.get(key);
  if (existing?.running) {
    existing.queuedEventType = eventType;
    return;
  }

  const state: PendingFileSync = { running: true, queuedEventType: null };
  fileSyncStates.set(key, state);

  void (async () => {
    let nextEventType: WatcherEventType | null = eventType;
    try {
      while (nextEventType) {
        state.queuedEventType = null;
        await onUpdate(nextEventType, filePath, provider);
        nextEventType = state.queuedEventType;
      }
    } finally {
      state.running = false;
      fileSyncStates.delete(key);
    }
  })();
}

/**
 * Starts provider filesystem watchers and performs initial DB synchronization.
 */
export async function initializeSessionsWatcher(): Promise<void> {
  console.log('Setting up session watchers');

  const initialSync = await sessionSynchronizerService.synchronizeSessions();
  console.log('Initial session synchronization complete', {
    processedByProvider: initialSync.processedByProvider,
    prunedOrphans: initialSync.prunedOrphans,
    failures: initialSync.failures,
  });

  for (const session of sessionsDb.getAllSessions()) {
    if (session.provider === 'codex' && session.jsonl_path) {
      try {
        await syncCodexActivity(session.session_id, false);
      } catch (error) {
        console.error('Codex activity sync failed', { sessionId: session.session_id, error });
      }
    }
  }

  for (const { provider, rootPath } of PROVIDER_WATCH_PATHS) {
    try {
      await fsPromises.mkdir(rootPath, { recursive: true });

      const watcher = chokidar.watch(rootPath, {
        ignored: ignoreWatcherPath,
        persistent: true,
        ignoreInitial: true,
        followSymlinks: false,
        depth: SHALLOW_WATCH_PROVIDERS.has(provider) ? 0 : 6,
        // Native fs.watch/FSEvents keeps latency low without polling every
        // watched file. Polling tens of thousands of provider artifacts kept
        // the shared libuv filesystem pool saturated, which stalled unrelated
        // HTTP requests until the service had to be restarted.
        usePolling: false,
      });

      watcher
        .on('add', (filePath: string) => {
          scheduleFileSynchronization('add', filePath, provider);
        })
        .on('change', (filePath: string) => {
          scheduleFileSynchronization('change', filePath, provider);
        })
        .on('error', (error: unknown) => {
          const message = error instanceof Error ? error.message : String(error);
          console.error(`Session watcher error for provider "${provider}"`, { error: message });
        });

      watchers.push(watcher);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`Failed to initialize session watcher for provider "${provider}"`, {
        rootPath,
        error: message,
      });
    }
  }

  // A Codex process can disappear without writing `task_complete`, and a
  // coalesced watcher update can miss the final change. Re-check only the
  // sessions currently marked externally busy so stale activity clears without
  // walking every transcript.
  if (externalCodexActivityTimer) {
    clearInterval(externalCodexActivityTimer);
  }
  externalCodexActivityTimer = setInterval(() => {
    for (const session of listExternalBusySessions()) {
      if (session.provider !== 'codex') continue;
      void syncCodexActivity(session.sessionId, false).catch((error: unknown) => {
        console.error('Codex activity sweep failed', {
          sessionId: session.sessionId,
          error: error instanceof Error ? error.message : String(error),
        });
      });
    }
  }, 60_000);
  externalCodexActivityTimer.unref?.();
}

/**
 * Stops all active provider session watchers.
 */
export async function closeSessionsWatcher(): Promise<void> {
  clearPendingWatcherFlushTimer();
  if (externalCodexActivityTimer) {
    clearInterval(externalCodexActivityTimer);
    externalCodexActivityTimer = null;
  }

  await Promise.all(
    watchers.map(async (watcher) => {
      try {
        await watcher.close();
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        console.error('Failed to close session watcher', { error: message });
      }
    })
  );
  watchers.length = 0;
  pendingWatcherUpdate = null;
  pendingWatcherUpdateStartedAt = null;
  watcherRefreshInFlight = false;
  watcherRescheduleAfterRefresh = false;
}
