import path from 'node:path';

import type { WebSocket } from 'ws';

import { sessionsDb, tasksDb } from '@/modules/database/index.js';
import {
  credentialProfilesService,
  providerCapabilitiesService,
  providerModelsService,
  sessionsService,
} from '@/modules/providers/index.js';
import { chatRunRegistry } from '@/modules/websocket/services/chat-run-registry.service.js';
import { broadcastSessionActivity, isExternalSessionBusy, listExternalBusySessions, setExternalSessionActivity } from '@/modules/websocket/services/external-session-activity.service.js';
import { connectedClients, WS_OPEN_STATE } from '@/modules/websocket/services/websocket-state.service.js';
import {
  appendFilesInputTag,
  appendImagesInputTag,
  getGlobalImageAssetsDir,
  isImageAttachmentDescriptor,
  normalizeAttachmentDescriptors,
  type ChatAttachmentDescriptor,
} from '@/shared/image-attachments.js';
import type {
  AnyRecord,
  AuthenticatedWebSocketRequest,
  LLMProvider,
  ProviderPermissionDecision,
  ProviderRuntimeWriter,
  RealtimeClientConnection,
} from '@/shared/types.js';
import { createCompleteMessage, parseIncomingJsonObject } from '@/shared/utils.js';

/**
 * Trust boundary for client-supplied image attachments: chat.send options come
 * straight from the browser, and the provider runtimes read the referenced
 * files off disk (Claude base64-encodes them into the prompt). Only images
 * that live directly inside the global upload store (`~/.cloudcli/assets`,
 * where POST /api/assets/images puts them) are allowed through — anything
 * else (absolute paths elsewhere, traversal, subdirectories) is dropped.
 *
 * Exported for tests; `assetsRootOverride` exists only for them.
 */
export function filterAttachmentsToUploadStore(
  attachments: unknown,
  assetsRootOverride?: string,
): ChatAttachmentDescriptor[] {
  const assetsRoot = path.resolve(assetsRootOverride ?? getGlobalImageAssetsDir());

  return normalizeAttachmentDescriptors(attachments).filter((descriptor) => {
    // Relative paths are anchored in the store; absolute ones must already be in it.
    const resolved = path.resolve(assetsRoot, descriptor.path);
    const relative = path.relative(assetsRoot, resolved);
    const isDirectChild =
      relative.length > 0 &&
      !relative.startsWith('..') &&
      !path.isAbsolute(relative) &&
      !relative.includes(path.sep) &&
      !relative.includes('/');

    if (!isDirectChild) {
      console.warn(`[Chat] Dropping attachment outside the upload store: ${descriptor.path}`);
    }
    return isDirectChild;
  });
}

/** Backward-compatible image filter consumed by existing websocket tests. */
export function filterImagesToUploadStore(
  images: unknown,
  assetsRootOverride?: string,
): ChatAttachmentDescriptor[] {
  return filterAttachmentsToUploadStore(images, assetsRootOverride);
}

/** Application boundary for dispatching provider runs and approvals. */
export type ProviderRuntimeGateway = {
  hasRuntime(provider: string): boolean;
  run(
    provider: LLMProvider,
    command: string,
    options: AnyRecord,
    writer: ProviderRuntimeWriter,
  ): Promise<unknown>;
  abort(provider: LLMProvider, sessionId: string): Promise<boolean>;
  /** Optional native guidance for an existing turn, without interrupting its writer. */
  steer?(provider: LLMProvider, sessionId: string, content: string): Promise<boolean>;
  resolveToolApproval(requestId: string, payload: ProviderPermissionDecision): void;
  getPendingApprovalsForSession(sessionId: string): unknown[];
};

type ChatWebSocketDependencies = {
  /** Central dispatcher for every provider SDK/CLI runtime. */
  runtime: ProviderRuntimeGateway;
};

/**
 * Extracts the authenticated request user id in the formats currently produced
 * by platform and OSS auth code paths.
 */
function readRequestUserId(
  request: AuthenticatedWebSocketRequest | undefined
): string | number | null {
  const user = request?.user;
  if (!user) {
    return null;
  }

  if (typeof user.id === 'string' || typeof user.id === 'number') {
    return user.id;
  }

  if (typeof user.userId === 'string' || typeof user.userId === 'number') {
    return user.userId;
  }

  return null;
}

function sendJson(ws: WebSocket, payload: unknown): void {
  if (ws.readyState === WS_OPEN_STATE) {
    ws.send(JSON.stringify(payload));
  }
}

/**
 * Reports a protocol-level failure to the requesting client.
 *
 * Protocol errors deliberately use their own `kind` (instead of the provider
 * `error` message kind) so the frontend can distinguish "your request was
 * invalid" from "the model run produced an error" without inspecting text.
 */
function sendProtocolError(
  ws: WebSocket,
  code: string,
  error: string,
  sessionId?: string
): void {
  sendJson(ws, {
    kind: 'protocol_error',
    code,
    error,
    sessionId: sessionId ?? null,
    timestamp: new Date().toISOString(),
  });
}

function readRequiredSessionId(data: AnyRecord): string | null {
  const sessionId = typeof data.sessionId === 'string' ? data.sessionId.trim() : '';
  return sessionId.length > 0 ? sessionId : null;
}

/**
 * Handles `chat.send`: resolves the session row (provider, project path, and
 * provider-native id all come from the database — never from the client),
 * registers the run, and dispatches to the provider runtime.
 */
async function handleChatSend(
  ws: WebSocket,
  userId: string | number | null,
  data: AnyRecord,
  dependencies: ChatWebSocketDependencies
): Promise<void> {
  const resolved = resolveSendTarget(ws, data, dependencies, 'chat.send');
  if (!resolved) {
    return;
  }

  await dispatchRun(ws, userId, resolved.sessionId, resolved.session, data, dependencies);
}

/**
 * Handles `chat.steer`: delivers a new user turn to a session that is already
 * running instead of waiting for it to finish.
 *
 * A CloudCLI-owned run is steered through the provider runtime, which posts the
 * message into the live turn; the run's existing event stream carries the
 * answer, so no second run is registered. When no run is tracked locally the
 * busy state belongs to an external client (for example the OpenCode desktop
 * app), so the normal dispatch path asks the provider to apply its own
 * steer/queue policy.
 */
async function handleChatSteer(
  ws: WebSocket,
  userId: string | number | null,
  data: AnyRecord,
  dependencies: ChatWebSocketDependencies
): Promise<void> {
  const resolved = resolveSendTarget(ws, data, dependencies, 'chat.steer');
  if (!resolved) {
    return;
  }

  const content = typeof data.content === 'string' ? data.content : '';
  if (!content.trim()) {
    sendProtocolError(ws, 'CONTENT_REQUIRED', 'chat.steer requires content.', resolved.sessionId);
    return;
  }

  const run = chatRunRegistry.getRun(resolved.sessionId);
  if (!run || run.status !== 'running') {
    await dispatchRun(ws, userId, resolved.sessionId, resolved.session, data, dependencies);
    return;
  }

  const steered = Boolean(await dependencies.runtime.steer?.(resolved.provider, resolved.sessionId, content));
  if (!steered) {
    sendProtocolError(
      ws,
      'STEER_FAILED',
      `Provider "${resolved.provider}" could not accept a message while it is running.`,
      resolved.sessionId
    );
    return;
  }

  sendJson(ws, {
    kind: 'chat_steered',
    sessionId: resolved.sessionId,
    timestamp: new Date().toISOString(),
  });
}

type ResolvedSendTarget = {
  sessionId: string;
  session: NonNullable<ReturnType<typeof sessionsDb.getSessionById>>;
  provider: LLMProvider;
};

/**
 * Shared front half of `chat.send` and `chat.edit-send`: the session row and
 * provider come from the database, never from the client.
 */
function resolveSendTarget(
  ws: WebSocket,
  data: AnyRecord,
  dependencies: ChatWebSocketDependencies,
  frameName: string,
): ResolvedSendTarget | null {
  const sessionId = readRequiredSessionId(data);
  if (!sessionId) {
    sendProtocolError(ws, 'SESSION_ID_REQUIRED', `${frameName} requires a sessionId.`);
    return null;
  }

  const session = sessionsDb.getSessionById(sessionId);
  if (!session) {
    sendProtocolError(
      ws,
      'SESSION_NOT_FOUND',
      `Session "${sessionId}" was not found. Create it via POST /api/providers/sessions first.`,
      sessionId
    );
    return null;
  }

  const provider = session.provider as LLMProvider;
  if (!dependencies.runtime.hasRuntime(provider)) {
    sendProtocolError(ws, 'UNSUPPORTED_PROVIDER', `Provider "${provider}" is not available.`, sessionId);
    return null;
  }

  return { sessionId, session, provider };
}

/**
 * Registers the run and hands the turn to the provider runtime.
 *
 * `extraRuntimeOptions` is how an edited message asks the provider to resume
 * partway instead of continuing from the tip; a normal send passes nothing.
 */
async function dispatchRun(
  ws: WebSocket | null,
  userId: string | number | null,
  sessionId: string,
  session: NonNullable<ReturnType<typeof sessionsDb.getSessionById>>,
  data: AnyRecord,
  dependencies: ChatWebSocketDependencies,
  extraRuntimeOptions: AnyRecord = {},
  /**
   * Whether a restart may re-dispatch this turn. False for an edit-send, whose
   * rewind cannot be replayed; true for ordinary sends and timer-driven turns.
   */
  resumable = true,
  beforeRun?: (run: NonNullable<ReturnType<typeof chatRunRegistry.startRun>>) => void | Promise<void>,
): Promise<{ started: boolean; error: string | null }> {
  const provider = session.provider as LLMProvider;
  const clientOptions = (data.options ?? {}) as AnyRecord;
  const command = typeof data.content === 'string' ? data.content : '';

  const run = chatRunRegistry.startRun({
    appSessionId: sessionId,
    provider,
    providerSessionId: session.provider_session_id,
    connection: ws,
    userId,
    resume: resumable ? { content: command, options: clientOptions } : undefined,
  });

  if (!run) {
    if (ws) {
      sendProtocolError(
        ws,
        'RUN_IN_PROGRESS',
        `Session "${sessionId}" already has a run in progress.`,
        sessionId
      );
    }
    return { started: false, error: 'A run is already in progress for this session.' };
  }

  // Record what this turn runs with so reopening the session later restores the
  // same model and reasoning effort, and so the resume path has a
  // session-scoped model answer to use.
  if (typeof clientOptions.model === 'string' && clientOptions.model.trim()) {
    providerModelsService.setSessionModel(provider, sessionId, clientOptions.model);
  }
  if (typeof clientOptions.effort === 'string' && clientOptions.effort.trim()) {
    providerModelsService.setSessionEffort(provider, sessionId, clientOptions.effort);
  }
  if (session.task_id) {
    // A session can resume with different tuning. Persist per turn so older
    // messages never acquire the role's subsequently edited configuration.
    tasksDb.recordEvent({ taskId: session.task_id, executionId: sessionId, type: 'execution_started', payload: {
      provider,
      startedAt: new Date().toISOString(),
      model: typeof clientOptions.model === 'string' ? clientOptions.model : session.model,
      effort: typeof clientOptions.effort === 'string' ? clientOptions.effort : session.effort,
      fastMode: clientOptions.fastMode === true,
    } });
  }

  const attachmentCandidates = [
    ...normalizeAttachmentDescriptors(clientOptions.images),
    ...normalizeAttachmentDescriptors(clientOptions.files),
    ...normalizeAttachmentDescriptors(clientOptions.attachments),
  ];
  const verifiedAttachments = filterAttachmentsToUploadStore(attachmentCandidates);
  const uniqueAttachments = verifiedAttachments.filter(
    (descriptor, index, all) => all.findIndex((candidate) => candidate.path === descriptor.path) === index,
  );
  const images = uniqueAttachments.filter(isImageAttachmentDescriptor);
  const files = uniqueAttachments.filter((descriptor) => !isImageAttachmentDescriptor(descriptor));
  // Path-mode providers cannot take attachment bytes. Append the stored paths
  // to the command before dispatch so even a runtime with no attachment support
  // passes the files to its CLI, and clear that option to avoid a duplicate
  // reference block. Runs that can take bytes keep their descriptors.
  const capabilities = providerCapabilitiesService.getProviderCapabilities(provider);
  const imageDelivery = capabilities.imageDelivery;
  const fileDelivery = capabilities.fileDelivery;
  let runtimeCommand = imageDelivery === 'path' ? appendImagesInputTag(command, images) : command;
  if (fileDelivery === 'path') {
    runtimeCommand = appendFilesInputTag(runtimeCommand, files);
  }

  // The provider runtimes receive the stable app session id. When their
  // CLI/SDK needs the provider-native id for resume, they resolve it from the
  // session row themselves (sessionsService.resolveProviderSessionId).
  // Brand-new sessions have no provider id yet, so the runtime starts fresh
  // and announces one, which the gateway writer captures and maps back to the
  // app session id.
  const runtimeOptions: AnyRecord = {
    ...clientOptions,
    ...extraRuntimeOptions,
    // Attachments are re-validated server-side: only direct children of the
    // global upload store may reach provider runtimes or their file tools.
    attachments: uniqueAttachments,
    // Runtimes that take native bytes still receive the image descriptors; a
    // path-mode provider gets them at the front of the command instead.
    images: imageDelivery === 'path' ? [] : images,
    files: fileDelivery === 'path' ? [] : files,
    // The provider's default delivery modes. Runtimes may override images for
    // one turn when their current server or model cannot accept image bytes.
    imageDelivery,
    fileDelivery,
    sessionId,
    openCodeServerId: session.open_code_server_id ?? undefined,
    cwd: clientOptions.cwd ?? session.project_path ?? undefined,
    projectPath: clientOptions.projectPath ?? session.project_path,
  };

  let failure: string | null = null;
  try {
    // Runs only now that the session is reserved, because an edit rewinds the
    // conversation here and a rewind for a run that was never admitted cannot
    // be taken back. Inside the try so a rewind that throws still releases the
    // run instead of leaving the session processing forever.
    await beforeRun?.(run);
    await dependencies.runtime.run(provider, runtimeCommand, runtimeOptions, run.writer);
  } catch (error) {
    failure = error instanceof Error ? error.message : String(error);
    console.error(`[Chat] Provider runtime "${provider}" failed`, { sessionId, error: failure });
  } finally {
    // Safety net: a runtime that crashed (or resolved) without emitting its
    // terminal `complete` would otherwise leave the session stuck in
    // "processing" forever on every connected client. Scoped to THIS run —
    // a queued message can start the session's next run before this promise
    // settles, and the session-keyed completeRun would kill that new run.
    chatRunRegistry.completeRunIfCurrent(run, { exitCode: 1 });
  }

  // Runtimes also report failures through normalized events without throwing.
  // Detached callers (office planning, workers, validation) must see that outcome
  // before attempting to parse an empty or stale assistant reply.
  const events = [...run.events].reverse();
  const completion = events.find((event) => event.kind === 'complete');
  if (!failure && completion?.success === false) {
    failure = completion.aborted
      ? '执行已中断。'
      : events.find((event) => event.kind === 'error' && event.content?.trim())?.content
        ?? 'Agent 执行失败，未正常完成。';
  }
  return { started: true, error: failure };
}

/**
 * Handles `chat.edit-send`: replaces an already-sent message and everything
 * after it with a new turn.
 *
 * Nothing is deleted. The provider resumes the conversation partway and
 * appends the replacement, so the abandoned attempt stays in the transcript
 * file and is simply no longer part of the live conversation — the same shape
 * Claude Code's rewind and Codex's fork-with-cut-point produce.
 */
async function handleChatEditSend(
  ws: WebSocket,
  userId: string | number | null,
  data: AnyRecord,
  dependencies: ChatWebSocketDependencies
): Promise<void> {
  const resolved = resolveSendTarget(ws, data, dependencies, 'chat.edit-send');
  if (!resolved) {
    return;
  }

  const { sessionId, session, provider } = resolved;
  const anchorId = typeof data.anchorId === 'string' ? data.anchorId.trim() : '';
  if (!anchorId) {
    sendProtocolError(ws, 'ANCHOR_REQUIRED', 'chat.edit-send requires the anchorId of the message being replaced.', sessionId);
    return;
  }

  let resumeThroughId: string | null;
  try {
    const anchor = await sessionsService.resolveEditAnchor(sessionId, anchorId);
    if (!anchor) {
      sendProtocolError(
        ws,
        'EDIT_NOT_SUPPORTED',
        `Provider "${provider}" cannot replace an already-sent message.`,
        sessionId
      );
      return;
    }
    if (!anchor.found) {
      sendProtocolError(ws, 'ANCHOR_NOT_FOUND', 'That message is no longer in the transcript.', sessionId);
      return;
    }
    resumeThroughId = anchor.resumeThroughId;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    sendProtocolError(ws, 'ANCHOR_LOOKUP_FAILED', `Could not read the transcript: ${message}`, sessionId);
    return;
  }

  // Providers split here on what their runtime can do. Claude resumes its
  // transcript partway, so the anchor rides along as a run option. Codex
  // cannot — a thread only grows — so the conversation is rewound on disk and
  // the run that follows is an ordinary resume of whatever the session then
  // points at. Which of the two applies is decided here; the rewind itself
  // waits until the run has actually been admitted.
  const rewinds = sessionsService.providerRewindsForEdit(sessionId);

  await dispatchRun(
    ws,
    userId,
    sessionId,
    session,
    data,
    dependencies,
    // `null` is meaningful: the edited turn was the first prompt, so the
    // conversation starts over instead of resuming.
    rewinds
      ? {}
      : { resumeAnchorId: resumeThroughId ?? undefined, resumeFromScratch: resumeThroughId === null },
    // An edit rewinds before it runs, and replaying that rewind after a
    // restart is not idempotent; leave it out of restart recovery.
    false,
    async (run) => {
      // Emitted through the run's writer so it is sequenced and replayed like
      // any other event — a second tab watching this session has to truncate
      // too.
      //
      // Before the rewind, not after it. A rewind that has to branch spawns a
      // process and waits on a JSON-RPC round trip, and holding the frame
      // until that came back left the message the user had just edited away
      // sitting on screen for about a second — the very flicker this feature
      // exists to avoid. Announcing first is safe because a rewind that fails
      // still ends the run, and the terminal `complete` makes every client
      // re-read the transcript, which puts back anything that turned out not
      // to have been replaced after all.
      run.writer.send({
        kind: 'history_truncated',
        provider,
        sessionId,
        anchorId,
      });

      if (rewinds) {
        try {
          await sessionsService.rewindSessionForEdit(sessionId, resumeThroughId);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          sendProtocolError(ws, 'EDIT_REWIND_FAILED', `Could not rewind the conversation: ${message}`, sessionId);
          // Ends the run before the provider is asked to continue a
          // conversation that was not rewound after all.
          throw error;
        }
      }
    },
  );
}

/** User stops and scheduled interruptions share the same confirmed cancellation path. */
async function interruptTrackedRun(
  run: NonNullable<ReturnType<typeof chatRunRegistry.getRun>>,
  dependencies: ChatWebSocketDependencies,
): Promise<string | null> {
  run.writer.send({ kind: 'status', provider: run.provider, sessionId: run.appSessionId, text: '正在停止，等待后台确认' });
  try {
    const success = await dependencies.runtime.abort(run.provider, run.appSessionId);
    if (!success && run.status === 'running') throw new Error('后台未确认停止，任务可能仍在执行，请重试停止。');
    chatRunRegistry.completeRunIfCurrent(run, { exitCode: 0, aborted: true });
    return null;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    run.writer.send({ kind: 'status', provider: run.provider, sessionId: run.appSessionId, text: '停止未确认，任务可能仍在执行，可重试停止' });
    return message;
  }
}

/**
 * Handles `chat.abort`: cancels the run for one app session and emits the
 * terminal `complete` on its behalf (runtimes skip their own complete for
 * aborted runs, and the registry drops any duplicate).
 *
 * The run may not be in the CloudCLI registry — another client can own it, or a
 * restart can drop the in-memory record — so an untracked session still asks
 * the provider to interrupt its server-side execution before reporting that
 * nothing is active.
 */
async function handleChatAbort(
  ws: WebSocket,
  data: AnyRecord,
  dependencies: ChatWebSocketDependencies
): Promise<void> {
  const sessionId = readRequiredSessionId(data);
  if (!sessionId) {
    sendProtocolError(ws, 'SESSION_ID_REQUIRED', 'chat.abort requires a sessionId.');
    return;
  }

  const run = chatRunRegistry.getRun(sessionId);
  if (run && run.status === 'running') {
    console.info('[Chat] Stop requested', { provider: run.provider, sessionId });
    const error = await interruptTrackedRun(run, dependencies);
    if (error) sendProtocolError(ws, 'ABORT_FAILED', error, sessionId);
    return;
  }

  // No CloudCLI-owned run is tracked, but the provider session can still be
  // executing. Ask the provider to interrupt it rather than reporting nothing
  // to stop.
  const session = sessionsDb.getSessionById(sessionId);
  if (session) {
    console.info('[Chat] Stop requested for an untracked run', { provider: session.provider, sessionId });
    try {
      const success = await dependencies.runtime.abort(session.provider as LLMProvider, sessionId);
      if (success) {
        setExternalSessionActivity(sessionId, session.provider as LLMProvider, false);
        broadcastSessionActivity(sessionId, false);
        sendJson(ws, createCompleteMessage({ provider: session.provider as LLMProvider, sessionId, exitCode: 0, aborted: true }));
        return;
      }
    } catch (error) {
      sendProtocolError(ws, 'ABORT_FAILED', error instanceof Error ? error.message : String(error), sessionId);
      return;
    }
  }

  sendProtocolError(ws, 'NO_ACTIVE_RUN', `Session "${sessionId}" has no active run.`, sessionId);
}

/**
 * Handles `chat.subscribe`: for each requested session, reports activity,
 * re-attaches CloudCLI-owned live streams, replays missed events, and includes
 * pending permission requests. Native Codex runs provide status only.
 *
 * This single message replaces the old `check-session-status`,
 * `get-pending-permissions`, and Claude-only writer reconnect flows.
 */
async function handleChatSubscribe(
  ws: WebSocket,
  userId: string | number | null,
  data: AnyRecord,
  dependencies: ChatWebSocketDependencies
): Promise<void> {
  const targets = Array.isArray(data.sessions) ? data.sessions : [];

  for (const target of targets) {
    if (!target || typeof target !== 'object') {
      continue;
    }

    const sessionId = typeof (target as AnyRecord).sessionId === 'string'
      ? ((target as AnyRecord).sessionId as string).trim()
      : '';
    if (!sessionId) {
      continue;
    }

    if (!credentialProfilesService.canAccessSession(userId, sessionId)) {
      sendProtocolError(ws, 'SESSION_ACCESS_DENIED', '无权访问此 API 配置的会话。', sessionId);
      continue;
    }

    const lastSeqRaw = (target as AnyRecord).lastSeq;
    const lastSeq = typeof lastSeqRaw === 'number' && Number.isFinite(lastSeqRaw)
      ? Math.max(0, Math.floor(lastSeqRaw))
      : 0;

    const run = chatRunRegistry.getRun(sessionId);
    const isCloudCliProcessing = chatRunRegistry.isProcessing(sessionId);
    const isExternalOpenCodeProcessing = !isCloudCliProcessing && isExternalSessionBusy(sessionId);
    const isNativeCodexProcessing = !isCloudCliProcessing
      && !isExternalOpenCodeProcessing
      && await sessionsService.isExternalCodexSessionRunning(sessionId);
    const pendingPermissions = dependencies.runtime.getPendingApprovalsForSession(sessionId);
    const isProcessing = isCloudCliProcessing || isExternalOpenCodeProcessing || isNativeCodexProcessing || pendingPermissions.length > 0;
    const externalActivity = isExternalOpenCodeProcessing
      ? listExternalBusySessions().find((session) => session.sessionId === sessionId) : undefined;
    // A native Codex process owns its own app-server turn, so its approval
    // requests never reach this connection. Label it plainly instead of leaving
    // the phone on an unlabelled spinner that looks like a stalled queue.
    const statusText = isCloudCliProcessing ? run?.notificationDetail
      : isNativeCodexProcessing ? '外部运行中'
        : externalActivity?.statusText ?? (pendingPermissions.length > 0 ? '等待审批' : null);

    // Record the watcher for every subscribed session, not only a currently
    // running one: a scheduled or queued turn can start later with no
    // originating socket, and it must stream to this client without waiting for
    // a reconnect.
    chatRunRegistry.subscribeSession(sessionId, ws);

    // Future live events for this run should land on the socket that asked —
    // this is what makes mid-stream page refreshes work for all providers.
    if (isCloudCliProcessing) {
      chatRunRegistry.attachConnection(sessionId, ws);
    }

    sendJson(ws, {
      kind: 'chat_subscribed',
      sessionId,
      provider: run?.provider ?? externalActivity?.provider ?? sessionsDb.getSessionById(sessionId)?.provider,
      isProcessing,
      statusText,
      canInterrupt: isCloudCliProcessing,
      lastSeq: run?.lastSeq ?? 0,
      pendingPermissions,
      timestamp: new Date().toISOString(),
    });

    // Replay only for RUNNING runs, strictly after the ack. Completed runs
    // are fully persisted to the provider transcript and served over REST —
    // replaying them (e.g. after a page reload where the client's lastSeq is
    // 0) would duplicate messages the history fetch already returned.
    if (isCloudCliProcessing) {
      for (const event of chatRunRegistry.replayEvents(sessionId, lastSeq)) {
        sendJson(ws, event);
      }
    }
  }
}

/**
 * Handles `chat.permission-response`: forwards a tool-approval decision to the
 * pending approval resolver shared by Claude, Codex and the OpenCode bridge.
 */
function handlePermissionResponse(ws: WebSocket, userId: string | number | null, data: AnyRecord, dependencies: ChatWebSocketDependencies): void {
  if (typeof data.requestId !== 'string' || data.requestId.length === 0) {
    return;
  }

  // Legacy approval frames carry only a request id. Resolve its private
  // session before accepting a decision so a guessed id cannot cross users.
  for (const session of sessionsDb.getAllSessions()) {
    if (!session.open_code_server_id?.startsWith('credential:')) continue;
    const matches = dependencies.runtime.getPendingApprovalsForSession(session.session_id).some((pending) =>
      pending && typeof pending === 'object' && (pending as AnyRecord).requestId === data.requestId);
    if (matches && !credentialProfilesService.canAccessSession(userId, session.session_id)) {
      sendProtocolError(ws, 'SESSION_ACCESS_DENIED', '无权审批此 API 配置的会话。', session.session_id);
      return;
    }
  }

  dependencies.runtime.resolveToolApproval(data.requestId, {
    allow: Boolean(data.allow),
    updatedInput: data.updatedInput,
    message: typeof data.message === 'string' ? data.message : undefined,
    rememberEntry: data.rememberEntry,
  });
}

/**
 * Handles authenticated chat websocket messages used by the main chat panel.
 *
 * Inbound protocol (client to server):
 * - `chat.send`                { sessionId, content, options? }
 * - `chat.steer`               { sessionId, content, options? }
 * - `chat.abort`               { sessionId }
 * - `chat.subscribe`           { sessions: [{ sessionId, lastSeq? }] }
 * - `chat.permission-response` { requestId, allow, updatedInput?, message?, rememberEntry? }
 *
 * Outbound protocol (server to client): every frame is `kind`-based — either
 * a provider `NormalizedMessage` (with `seq`) or a gateway event
 * (`chat_subscribed`, `session_upserted`, `loading_progress`,
 * `protocol_error`).
 */
/**
 * Runs a turn for a session with no client attached.
 *
 * Used by scheduled messages, which fire from a timer: there is no socket to
 * report errors to and no audience to stream to. The run is registered exactly
 * like an interactive one, so anyone who opens the session while it is going
 * subscribes and replays it from the start, and the session shows as busy
 * everywhere in the meantime.
 *
 * Resolves when the provider run settles. Returns false when the session has
 * gone away or is busy without `interruptActiveRun`, which the caller reports
 * on the schedule.
 */
export async function runDetachedChatTurn(
  input: {
    sessionId: string;
    userId: string | number | null;
    content: string;
    options?: AnyRecord;
    /**
     * Aborts a run already in progress instead of refusing to start. A
     * scheduled message sets this: the user picked the time knowing it might
     * land mid-run, so the timer outranks whatever is running.
     */
    interruptActiveRun?: boolean;
    /**
     * Whether a restart may re-dispatch this turn. Worker turns set this to
     * false: replaying them blindly could re-apply file changes the first
     * attempt already made, so the work-item recovery marks them interrupted
     * and leaves the retry to the user/boss.
     */
    resumable?: boolean;
  },
  dependencies: ChatWebSocketDependencies,
): Promise<{ started: boolean; error: string | null }> {
  const session = sessionsDb.getSessionById(input.sessionId);
  if (!session) {
    return { started: false, error: 'The session no longer exists.' };
  }

  const provider = session.provider as LLMProvider;
  if (!dependencies.runtime.hasRuntime(provider)) {
    return { started: false, error: `Provider "${provider}" is not available.` };
  }

  const activeRun = chatRunRegistry.getRun(input.sessionId);
  if (activeRun && activeRun.status === 'running') {
    if (!input.interruptActiveRun) {
      return { started: false, error: 'A run was already in progress for this session.' };
    }
    console.info('[Chat] Scheduled message stopping active run', {
      provider: activeRun.provider,
      sessionId: input.sessionId,
    });
    // Same shape as `chat.abort`: cancel the provider run and emit the
    // terminal `complete` on its behalf, so every watching client sees the
    // interrupted run end before this turn's stream begins. The interrupted
    // run's own dispatch settles later through completeRunIfCurrent, which is
    // scoped to that run and cannot touch the one started here.
    const error = await interruptTrackedRun(activeRun, dependencies);
    if (error) return { started: false, error };
  }

  return dispatchRun(
    null,
    input.userId,
    input.sessionId,
    session,
    { sessionId: input.sessionId, content: input.content, options: input.options ?? {} },
    dependencies,
    {},
    input.resumable ?? true,
  );
}

export function handleChatConnection(
  ws: WebSocket,
  request: AuthenticatedWebSocketRequest,
  dependencies: ChatWebSocketDependencies
): void {
  console.log('[INFO] Chat WebSocket connected');
  connectedClients.add(ws);

  const userId = readRequestUserId(request);
  (ws as RealtimeClientConnection).userId = userId;

  ws.on('message', async (rawMessage) => {
    try {
      const parsed = parseIncomingJsonObject(rawMessage);
      if (!parsed) {
        throw new Error('Invalid websocket payload');
      }

      const data = parsed as AnyRecord;
      const messageType = typeof data.type === 'string' ? data.type : '';

      if (typeof data.sessionId === 'string' && !credentialProfilesService.canAccessSession(userId, data.sessionId)) {
        sendProtocolError(ws, 'SESSION_ACCESS_DENIED', '无权访问此 API 配置的会话。', data.sessionId);
        return;
      }

      switch (messageType) {
        case 'ping':
          // Application-level liveness check. The server's own ping/pong is at
          // the socket layer, where the browser answers it without JavaScript,
          // so a client whose page was frozen cannot tell a healthy idle
          // connection from a half-open one. The client uses this reply to
          // decide whether to force a reconnect (and with it a re-subscribe).
          ws.send(JSON.stringify({ kind: 'pong', timestamp: Date.now() }));
          return;
        case 'chat.edit-send':
          await handleChatEditSend(ws, userId, data, dependencies);
          return;
        case 'chat.send':
          await handleChatSend(ws, userId, data, dependencies);
          return;
        case 'chat.steer':
          await handleChatSteer(ws, userId, data, dependencies);
          return;
        case 'chat.abort':
          await handleChatAbort(ws, data, dependencies);
          return;
        case 'chat.subscribe':
          await handleChatSubscribe(ws, userId, data, dependencies);
          return;
        case 'chat.permission-response':
          handlePermissionResponse(ws, userId, data, dependencies);
          return;
        default:
          sendProtocolError(ws, 'UNKNOWN_MESSAGE_TYPE', `Unknown message type "${messageType}".`);
          return;
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error('[ERROR] Chat WebSocket error:', message);
      sendProtocolError(ws, 'INTERNAL_ERROR', message);
    }
  });

  ws.on('close', () => {
    console.log('[INFO] Chat client disconnected');
    connectedClients.delete(ws);
    chatRunRegistry.unsubscribeConnection(ws);
  });
}
