export { WS_OPEN_STATE, connectedClients } from './services/websocket-state.service.js';
export { createWebSocketServer } from './services/websocket-server.service.js';
export { chatRunRegistry } from './services/chat-run-registry.service.js';
// Consumed by the providers module's running-sessions API and the chat gateway
// to surface runs a provider started outside CloudCLI (OpenCode desktop/CLI).
export {
  broadcastSessionActivity,
  clearExternalSessionActivity,
  isExternalSessionBusy,
  listExternalBusySessions,
  setExternalSessionActivity,
} from './services/external-session-activity.service.js';
// Consumed by the providers module's sessions watcher, which announces the
// sessions it (re)indexed from disk through the same builder the chat gateway
// uses, so both paths put the identical delta on the wire.
export { broadcastSessionUpserted, broadcastSessionUpsertedBatch } from './services/session-upsert-broadcast.service.js';
// Consumed by the chat gateway writer so token usage reaches the office as it
// streams, letting task cost refresh without waiting for a poll.
export { broadcastTokenUsage } from './services/token-usage-broadcast.service.js';
// runDetachedChatTurn: used by the scheduled-messages module to run a turn
// from a timer, with no socket to stream to or report errors on.
export { runDetachedChatTurn } from './services/chat-websocket.service.js';
export type { ProviderRuntimeGateway } from './services/chat-websocket.service.js';
// resumeInterruptedChatRuns: used by the server entrypoint at startup to
// re-dispatch the turns a restart killed mid-flight.
export { resumeInterruptedChatRuns } from './services/chat-run-recovery.service.js';
// Consumed by the scheduled-messages module so every client watching a session
// sees it scheduled, cancelled, sent or failed without reopening the session.
export { broadcastScheduledMessagesUpdated } from './services/scheduled-messages-broadcast.service.js';
