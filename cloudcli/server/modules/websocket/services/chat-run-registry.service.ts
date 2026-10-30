import { chatRunsDb, sessionsDb } from '@/modules/database/index.js';
import { sendDesktopTaskProgress } from '@/modules/notifications/index.js';
import { ChatSessionWriter } from '@/modules/websocket/services/chat-session-writer.service.js';
import { broadcastSessionActivity, setExternalSessionActivity } from '@/modules/websocket/services/external-session-activity.service.js';
import { broadcastSessionUpserted } from '@/modules/websocket/services/session-upsert-broadcast.service.js';
import { WS_OPEN_STATE } from '@/modules/websocket/services/websocket-state.service.js';
import type {
  AnyRecord,
  LLMProvider,
  NormalizedMessage,
  RealtimeClientConnection,
  SessionRunOutcome,
} from '@/shared/types.js';

type ChatRunStatus = 'running' | 'completed';

/**
 * The original send a run can be rebuilt from after a restart.
 *
 * Only turns that are safe to re-dispatch carry this: an ordinary send or a
 * scheduled/queued turn. A message edit is excluded because it rewinds the
 * conversation first, and replaying that rewind is not idempotent.
 */
type ChatRunResume = {
  content: string;
  options: AnyRecord;
};

/**
 * One live (or recently finished) provider run for a single app session.
 *
 * State notes — why each mutable field is essential:
 * - `providerSessionId`: the provider-native id captured mid-run. The abort
 *   handler needs it to address the provider runtime, and the DB mapping is
 *   written from it so history/resume work after the run.
 * - `status`: drives `chat_subscribed.isProcessing`, prevents double sends
 *   into the same session, and guards the synthetic-complete fallback in the
 *   chat handler (only emitted when a runtime died without completing).
 * - `lastSeq` / `events`: the per-run event log. Every live event gets a
 *   monotonically increasing `seq` and is buffered so a reconnecting client
 *   can replay exactly the events it missed via `chat.subscribe`.
 */
type ChatRun = {
  appSessionId: string;
  provider: LLMProvider;
  providerSessionId: string | null;
  status: ChatRunStatus;
  lastSeq: number;
  events: NormalizedMessage[];
  writer: ChatSessionWriter;
  startedAt: number;
  completedAt: number | null;
  notificationTitle: string;
  notificationDetail: string;
  notificationSteps: number;
  notifiedToolIds: Set<string>;
  /**
   * Whether this run wrote a `chat_runs` row. Only resumable runs persist, and
   * only they delete the row when they settle.
   */
  persisted: boolean;
  /**
   * True for an internal worker run (delegated to a work item). Such a run must
   * not drive the sidebar activity dot or desktop push notifications, because
   * its execution session is intentionally not a sidebar conversation.
   */
  internal: boolean;
};

/**
 * How long a completed run stays available for replay. Covers the window
 * between a run finishing and the client refreshing history over REST (for
 * example when the browser tab was asleep while the run completed).
 */
const COMPLETED_RUN_RETENTION_MS = 5 * 60 * 1000;

/**
 * Upper bound on buffered events per run so a very long tool-heavy run cannot
 * grow memory unbounded. When exceeded, the oldest events are dropped —
 * a reconnecting client whose `lastSeq` predates the buffer falls back to a
 * REST history refresh, which is always the authoritative source.
 */
const MAX_BUFFERED_EVENTS_PER_RUN = 5000;

/**
 * Active and recently-completed runs keyed by app session id.
 *
 * This map is the single in-memory source of truth for "is something running
 * for this session" — the chat websocket handler, abort path, and subscribe
 * path all consult it instead of asking each provider runtime individually.
 */
const runs = new Map<string, ChatRun>();

/**
 * Chat sockets currently watching each app session, recorded from
 * `chat.subscribe`.
 *
 * A run started with no originating socket — a scheduled message, or a queued
 * message the dispatcher claims for a session nobody is actively sending from —
 * would otherwise stream to nobody. An already-open client would not see that
 * run's live output or approval prompts until it happened to re-subscribe
 * (a reconnect, or returning to the foreground). Recording watchers here lets
 * `startRun` attach them to the new run before its first event is emitted.
 *
 * Entries are pruned when the socket closes (`unsubscribeConnection`) and when
 * the writer sweeps a dead socket on send, so this cannot grow without bound.
 */
const sessionSubscribers = new Map<string, Set<RealtimeClientConnection>>();

function evictRunLater(appSessionId: string): void {
  const timer = setTimeout(() => {
    const run = runs.get(appSessionId);
    if (run && run.status === 'completed') {
      runs.delete(appSessionId);
    }
  }, COMPLETED_RUN_RETENTION_MS);

  // Never keep the process alive just to evict a buffered run.
  timer.unref?.();
}

/**
 * Persists a run's terminal outcome on the session row, or clears it.
 *
 * Best-effort: the live `complete` event has already reached clients, so a
 * failed write only costs the reload path its resend affordance, not the run.
 */
function persistRunOutcome(appSessionId: string, outcome: SessionRunOutcome | null): void {
  try {
    sessionsDb.setLastRunOutcome(appSessionId, outcome);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error('[ChatRunRegistry] Failed to persist the run outcome', {
      appSessionId,
      outcome,
      error: message,
    });
  }
}

/**
 * Decorates one outbound live event for a run and records it in the event log.
 *
 * Responsibilities:
 * 1. Remap `sessionId` (and `actualSessionId` on `complete`) to the stable
 *    app session id — provider-native ids never leave the backend.
 * 2. Assign the next `seq` so clients can detect/replay gaps.
 * 3. Buffer the event for `chat.subscribe` replay.
 * 4. Flip the run to `completed` when the terminal `complete` event passes by.
 */
function decorateAndRecordEvent(run: ChatRun, message: NormalizedMessage): NormalizedMessage | null {
  // Exactly-one-complete contract: when a run is aborted the chat handler
  // emits the terminal `complete` immediately, but the killed runtime may
  // still emit its own `complete` from its exit handler moments later.
  // Whichever arrives first wins; the duplicate is dropped here.
  if (message.kind === 'complete' && run.status === 'completed') {
    return null;
  }

  run.lastSeq += 1;

  const outbound: NormalizedMessage = {
    ...message,
    sessionId: run.appSessionId,
    seq: run.lastSeq,
  };

  if (message.kind === 'complete') {
    // The provider may report its own id here; the frontend only ever knows
    // the app id, so the "actual" id is by definition the app id as well.
    outbound.actualSessionId = run.appSessionId;
    run.status = 'completed';
    run.completedAt = Date.now();
    // The bridge can still hold the busy frame emitted for this managed turn.
    // Its terminal event settles both views before task planning checks the project.
    setExternalSessionActivity(run.appSessionId, run.provider, false);
    // Persist the outcome so a reloaded/cold client can still offer a resend
    // for the turn that produced it. A successful run clears any earlier one.
    persistRunOutcome(
      run.appSessionId,
      message.aborted ? 'interrupted' : message.success === false ? 'error' : null,
    );
    // The turn is over: it must not be re-dispatched by a later restart.
    if (run.persisted) {
      run.persisted = false;
      try {
        chatRunsDb.delete(run.appSessionId);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        console.error('[ChatRunRegistry] Failed to clear the persisted turn', {
          appSessionId: run.appSessionId,
          error: message,
        });
      }
    }
    evictRunLater(run.appSessionId);
    if (!run.internal) {
      broadcastSessionActivity(run.appSessionId, false);
      sendDesktopTaskProgress(run.writer.userId, {
        sessionId: run.appSessionId,
        provider: run.provider,
        title: run.notificationTitle,
        detail: run.notificationDetail,
        steps: run.notificationSteps,
        state: 'finished',
        waiting: false,
      });
    }
  } else if (run.status === 'running') {
    let detail: string | null = null;
    let newStep = false;
    // A permission prompt parks the run on the user, which the phone must not
    // present as ordinary work.
    let waiting = false;
    if (message.kind === 'status' && typeof message.text === 'string' && message.text.trim() && message.text !== 'token_budget') {
      // Keep provider wait/retry phases authoritative on reconnect too.
      detail = message.text;
    } else if (message.kind === 'tool_use') {
      const toolId = message.toolId || message.id;
      if (!run.notifiedToolIds.has(toolId)) {
        run.notifiedToolIds.add(toolId);
        run.notificationSteps += 1;
        newStep = true;
      }
      detail = message.toolName ? `正在运行 ${message.toolName}` : '正在使用工具';
    } else if (message.kind === 'tool_result') {
      detail = '工具已完成，继续处理中';
    } else if (message.kind === 'permission_request') {
      detail = message.toolName === 'AskUserQuestion' ? '等待回答' : '等待审批';
      waiting = true;
    } else if (message.kind === 'permission_resolved' || message.kind === 'permission_cancelled') {
      detail = '正在处理任务';
    } else if (message.kind === 'stream_delta' ||
      (message.kind === 'text' && message.role === 'assistant')) {
      detail = '正在生成回复';
    }
    if (detail && (detail !== run.notificationDetail || newStep)) {
      run.notificationDetail = detail;
      if (!run.internal) {
        broadcastSessionActivity(run.appSessionId, true, detail);
        sendDesktopTaskProgress(run.writer.userId, {
          sessionId: run.appSessionId,
          provider: run.provider,
          title: run.notificationTitle,
          detail,
          steps: run.notificationSteps,
          state: 'running',
          waiting,
        });
      }
    }
  }

  run.events.push(outbound);
  if (run.events.length > MAX_BUFFERED_EVENTS_PER_RUN) {
    run.events.splice(0, run.events.length - MAX_BUFFERED_EVENTS_PER_RUN);
  }

  return outbound;
}

/**
 * Records the provider-native session id for a run and persists the
 * app-id-to-provider-id mapping so history fetches and future resumes can
 * address the provider transcript.
 *
 * Called from the gateway writer when the runtime either calls
 * `setSessionId(...)` or emits its `session_created` event — whichever
 * happens first wins; later calls with the same id are no-ops.
 */
function recordProviderSessionId(run: ChatRun, providerSessionId: string): void {
  if (!providerSessionId || run.providerSessionId === providerSessionId) {
    return;
  }

  run.providerSessionId = providerSessionId;

  try {
    sessionsDb.assignProviderSessionId(run.appSessionId, providerSessionId);
    void broadcastSessionUpserted(run.appSessionId).catch((error) => {
      const message = error instanceof Error ? error.message : String(error);
      console.error('[ChatRunRegistry] Failed to broadcast canonical session mapping', {
        appSessionId: run.appSessionId,
        providerSessionId,
        error: message,
      });
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error('[ChatRunRegistry] Failed to persist provider session id mapping', {
      appSessionId: run.appSessionId,
      providerSessionId,
      error: message,
    });
  }
}

/**
 * Registry of live provider runs keyed by the stable app session id.
 *
 * The registry is what makes the websocket protocol provider-independent:
 * every run gets a `ChatSessionWriter` that remaps provider-native session
 * ids to the app id, assigns `seq` numbers, and buffers events for replay —
 * regardless of which provider runtime produced them.
 */
export const chatRunRegistry = {
  /**
   * Starts tracking a run and returns it, or `null` when a run is already in
   * progress for the session (callers must reject the duplicate send).
   */
  startRun(input: {
    appSessionId: string;
    provider: LLMProvider;
    providerSessionId: string | null;
    /**
     * The socket that asked for this run, or `null` for one nobody is watching
     * — a scheduled message fires with no browser attached. The writer's event
     * buffer still records everything, so a client that subscribes later
     * replays the run from its start.
     */
    connection: RealtimeClientConnection | null;
    userId: string | number | null;
    /**
     * Present only for turns that may be re-dispatched after a restart. When
     * set, the run is persisted for the startup recovery to find.
     */
    resume?: ChatRunResume;
  }): ChatRun | null {
    const existing = runs.get(input.appSessionId);
    if (existing && existing.status === 'running') {
      return null;
    }

    const run: ChatRun = {
      appSessionId: input.appSessionId,
      provider: input.provider,
      providerSessionId: input.providerSessionId,
      status: 'running',
      lastSeq: 0,
      events: [],
      writer: null as unknown as ChatSessionWriter,
      startedAt: Date.now(),
      completedAt: null,
      notificationTitle: sessionsDb.getSessionName(input.appSessionId, input.provider) || 'Agent 任务',
      notificationDetail: '正在处理任务',
      notificationSteps: 0,
      notifiedToolIds: new Set(),
      persisted: false,
      // Worker execution sessions are internal to a task; their runs must not
      // surface as sidebar activity or desktop push notifications.
      internal: sessionsDb.getSessionById(input.appSessionId)?.role === 'worker',
    };

    if (input.resume) {
      try {
        const numericUserId = Number(input.userId);
        chatRunsDb.upsertRunning({
          sessionId: input.appSessionId,
          userId: Number.isInteger(numericUserId) ? numericUserId : null,
          provider: input.provider,
          content: input.resume.content,
          options: input.resume.options,
        });
        run.persisted = true;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        console.error('[ChatRunRegistry] Failed to persist the running turn for restart recovery', {
          appSessionId: input.appSessionId,
          error: message,
        });
      }
    }

    run.writer = new ChatSessionWriter({
      connection: input.connection,
      userId: input.userId,
      provider: input.provider,
      providerSessionId: input.providerSessionId,
      onProviderSessionId: (providerSessionId) => {
        recordProviderSessionId(run, providerSessionId);
      },
      decorateOutboundEvent: (message) => decorateAndRecordEvent(run, message),
    });

    // Attach every socket already watching this session before the runtime emits
    // anything, so a run with no originating connection (a scheduled or queued
    // turn) still streams live to an open client instead of only reaching it on
    // the next reconnect.
    const subscribers = sessionSubscribers.get(input.appSessionId);
    if (subscribers) {
      for (const connection of subscribers) {
        if (connection.readyState === WS_OPEN_STATE) {
          run.writer.updateWebSocket(connection);
        } else {
          // Belt-and-suspenders: a socket that closed without a 'close' event
          // (a crashed client) must not accumulate here.
          subscribers.delete(connection);
        }
      }
    }

    runs.set(input.appSessionId, run);
    // A fresh attempt supersedes any previous failed outcome for the session.
    persistRunOutcome(input.appSessionId, null);
    if (!run.internal) {
      broadcastSessionActivity(run.appSessionId, true);
      sendDesktopTaskProgress(input.userId, {
        sessionId: run.appSessionId,
        provider: run.provider,
        title: run.notificationTitle,
        detail: run.notificationDetail,
        steps: 0,
        state: 'running',
        waiting: false,
      });
    }
    return run;
  },

  getRun(appSessionId: string): ChatRun | undefined {
    return runs.get(appSessionId);
  },

  isProcessing(appSessionId: string): boolean {
    return runs.get(appSessionId)?.status === 'running';
  },

  listRunningRuns(): Array<{
    sessionId: string;
    provider: LLMProvider;
    startedAt: number;
    lastSeq: number;
    statusText: string | null;
  }> {
    return Array.from(runs.values())
      .filter((run) => run.status === 'running')
      .map((run) => ({
        sessionId: run.appSessionId,
        provider: run.provider,
        startedAt: run.startedAt,
        lastSeq: run.lastSeq,
        // The same phase label `session_activity` broadcasts. A client that
        // missed those frames (a phone whose WebView was suspended) polls this
        // endpoint, and without the label it could only show a generic spinner.
        statusText: run.notificationDetail,
      }));
  },

  /**
   * Adds a websocket connection to a run's live audience.
   *
   * This is the generic replacement for the Claude-only writer reconnect:
   * after a page refresh the new socket subscribes and immediately starts
   * receiving the still-running stream, for every provider.
   *
   * Subscribing does not take the stream away from sockets that were already
   * watching — a session open in two places stays live in both, and the
   * refreshed tab's abandoned socket is dropped when the next event finds it
   * closed. Replay stays per-connection because each client sends its own
   * `lastSeq` with `chat.subscribe`.
   */
  attachConnection(appSessionId: string, connection: RealtimeClientConnection): boolean {
    const run = runs.get(appSessionId);
    if (!run) {
      return false;
    }

    run.writer.updateWebSocket(connection);
    return true;
  },

  /**
   * Records that a socket is watching a session, so a later run with no
   * originating connection (a scheduled or queued turn) can attach it before
   * its first event. Safe to call repeatedly: the set de-duplicates a socket
   * that re-subscribes on reconnect.
   */
  subscribeSession(appSessionId: string, connection: RealtimeClientConnection): void {
    let subscribers = sessionSubscribers.get(appSessionId);
    if (!subscribers) {
      subscribers = new Set();
      sessionSubscribers.set(appSessionId, subscribers);
    }
    subscribers.add(connection);
  },

  /** Drops a closed socket from every session it was watching. */
  unsubscribeConnection(connection: RealtimeClientConnection): void {
    for (const [appSessionId, subscribers] of sessionSubscribers) {
      if (subscribers.delete(connection) && subscribers.size === 0) {
        sessionSubscribers.delete(appSessionId);
      }
    }
  },

  /**
   * Returns buffered events with `seq` greater than `afterSeq` for replay.
   *
   * An empty array with `run.lastSeq > afterSeq` not covered by the buffer
   * means the buffer was truncated; the client should refresh over REST.
   */
  replayEvents(appSessionId: string, afterSeq: number): NormalizedMessage[] {
    const run = runs.get(appSessionId);
    if (!run) {
      return [];
    }

    return run.events.filter((event) => typeof event.seq === 'number' && event.seq > afterSeq);
  },

  /**
   * Emits a synthetic terminal `complete` if (and only if) the run is still
   * marked running. Used when a provider runtime throws or resolves without
   * having produced its own terminal event, and by the abort path.
   */
  completeRun(appSessionId: string, opts: { exitCode: number; aborted?: boolean }): void {
    const run = runs.get(appSessionId);
    if (!run || run.status !== 'running') {
      return;
    }

    run.writer.sendComplete(opts);
  },

  /**
   * Safety-net variant of `completeRun` scoped to one specific run: a no-op
   * unless `run` is still the session's current, running run. A runtime
   * promise can resolve after its own `complete` already streamed AND a new
   * run has replaced it in the registry (a queued message sends within
   * milliseconds of the previous turn ending) — the session-keyed
   * `completeRun` would terminate that newer run.
   */
  completeRunIfCurrent(run: ChatRun, opts: { exitCode: number; aborted?: boolean }): void {
    if (runs.get(run.appSessionId) !== run || run.status !== 'running') {
      return;
    }

    run.writer.sendComplete(opts);
  },

  /**
   * Test-only escape hatch: clears every tracked run and session watcher.
   */
  clearAll(): void {
    runs.clear();
    sessionSubscribers.clear();
  },
};
