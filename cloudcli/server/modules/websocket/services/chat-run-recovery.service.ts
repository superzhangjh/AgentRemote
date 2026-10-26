import { chatRunsDb } from '@/modules/database/index.js';
import {
  runDetachedChatTurn,
  type ProviderRuntimeGateway,
} from '@/modules/websocket/services/chat-websocket.service.js';

/**
 * How many times one interrupted turn may be resumed before CloudCLI gives up.
 *
 * The turn lives in the CloudCLI process, so a provider that crashes the
 * server every time it runs it would otherwise put startup into a resume /
 * crash loop. Three attempts is enough for a transient crash (an OOM, a killed
 * service) without hammering a deterministic one.
 */
const MAX_RESUME_ATTEMPTS = 3;

function readOptions(raw: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : {};
  } catch {
    // A corrupt options blob must not block the turn from resuming.
    return {};
  }
}

/**
 * Re-dispatches turns a restart interrupted, reusing the exact original send.
 *
 * Called once at startup, after the database and provider runtime are ready. A
 * run writes its own `chat_runs` row while it is in flight and deletes it when
 * it settles, so every remaining row is a turn that was killed before it could
 * finish. Each is registered and run like an interactive one, which also
 * re-populates the phone's running-task list.
 *
 * Registering is synchronous and the run itself is fire-and-forget: recovery
 * must not hold up startup while a slow agent turn executes. Rows that fail to
 * start (or that crash the process again) keep their attempt count and are
 * retried on the next restart until the cap is reached.
 */
export function resumeInterruptedChatRuns(runtime: ProviderRuntimeGateway): void {
  const interrupted = chatRunsDb.listInterrupted();
  if (interrupted.length === 0) {
    return;
  }

  console.info(`[ChatRecovery] Resuming ${interrupted.length} interrupted turn(s) after restart`);

  for (const row of interrupted) {
    const attempts = chatRunsDb.markResumeAttempt(row.session_id);
    if (attempts > MAX_RESUME_ATTEMPTS) {
      console.error('[ChatRecovery] Giving up on a turn that keeps interrupting the server', {
        sessionId: row.session_id,
        provider: row.provider,
        attempts,
      });
      chatRunsDb.delete(row.session_id);
      continue;
    }

    void runDetachedChatTurn(
      {
        sessionId: row.session_id,
        userId: row.user_id,
        content: row.content,
        options: readOptions(row.options),
      },
      { runtime },
    ).then((result) => {
      if (result.started) {
        // `started` resolves only when the whole resumed turn has settled, so
        // this is the point the recovered run finished (successfully or not).
        console.info('[ChatRecovery] Resumed turn settled', {
          sessionId: row.session_id,
          provider: row.provider,
          attempt: attempts,
        });
        return;
      }
      // Not started: the session is gone, its provider is unavailable, or a
      // run won the race. The row stays so the next restart can retry it.
      console.warn('[ChatRecovery] Could not resume an interrupted turn', {
        sessionId: row.session_id,
        provider: row.provider,
        reason: result.error,
      });
    }).catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      console.error('[ChatRecovery] Resumed turn failed', {
        sessionId: row.session_id,
        provider: row.provider,
        error: message,
      });
    });
  }
}
