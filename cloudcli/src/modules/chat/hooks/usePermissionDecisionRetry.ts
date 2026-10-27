import { useCallback, useEffect, useRef } from 'react';

import type { PendingPermissionRequest } from '@/shared/types';

/**
 * A tool-approval answer: allow/deny plus the optional fields each provider
 * resolver accepts (`updatedInput` for questions, `rememberEntry` for a
 * session-scoped allow).
 */
export type PermissionDecision = {
  allow?: boolean;
  message?: string;
  rememberEntry?: string | null;
  updatedInput?: unknown;
};

/** Sends one decision for one or more request ids over the chat socket. */
export type PermissionDecisionSender = (
  requestIds: string | string[],
  decision: PermissionDecision,
) => void;

/**
 * Used by the chat module's `ChatInterface` to make permission answers durable.
 *
 * `chat.permission-response` is fire-and-forget: the client keeps the prompt
 * until the server confirms with `permission_resolved`/`permission_cancelled`.
 * A frame sent while the socket is closed — or half-open after the phone wakes
 * with a message still queued behind the run — is dropped with only a console
 * warning, so the prompt the user just tapped keeps sitting there and reads as
 * "Allow did nothing".
 *
 * This wraps the raw sender: it remembers each answer and re-sends it whenever
 * the socket (re)connects, forgetting it only once the server stops listing the
 * request as pending. A re-send that races the confirmation is a harmless no-op
 * — every provider resolver drops a requestId it no longer knows.
 */
export function usePermissionDecisionRetry(
  sendDecision: PermissionDecisionSender,
  options: {
    pendingPermissionRequests: PendingPermissionRequest[];
    isConnected: boolean;
  },
): PermissionDecisionSender {
  const { pendingPermissionRequests, isConnected } = options;
  /** Answers sent but not yet confirmed by the server, keyed by request id. */
  const unconfirmedDecisionsRef = useRef<Map<string, PermissionDecision>>(new Map());

  const sendWithRetry = useCallback<PermissionDecisionSender>((requestIds, decision) => {
    const ids = (Array.isArray(requestIds) ? requestIds : [requestIds]).filter(Boolean);
    if (ids.length === 0) {
      return;
    }
    for (const requestId of ids) {
      unconfirmedDecisionsRef.current.set(requestId, decision);
    }
    sendDecision(ids, decision);
  }, [sendDecision]);

  // Forget a decision once the server confirms it (the request left the pending
  // list via permission_resolved/permission_cancelled) or the run ended.
  useEffect(() => {
    if (unconfirmedDecisionsRef.current.size === 0) {
      return;
    }
    const pendingIds = new Set(pendingPermissionRequests.map((request) => request.requestId));
    for (const requestId of [...unconfirmedDecisionsRef.current.keys()]) {
      if (!pendingIds.has(requestId)) {
        unconfirmedDecisionsRef.current.delete(requestId);
      }
    }
  }, [pendingPermissionRequests]);

  // Re-send anything the server has not confirmed yet on every (re)connect.
  useEffect(() => {
    if (!isConnected) {
      return;
    }
    for (const [requestId, decision] of unconfirmedDecisionsRef.current) {
      sendDecision(requestId, decision);
    }
  }, [isConnected, sendDecision]);

  return sendWithRetry;
}
