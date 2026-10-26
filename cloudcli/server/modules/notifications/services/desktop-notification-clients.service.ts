import type { WebSocket } from 'ws';

import { notificationChannelEndpointsDb } from '@/modules/database/index.js';

const DESKTOP_CHANNEL = 'desktop';

const clientsByUserId = new Map<number, Map<string, WebSocket>>();
const clientBySocket = new WeakMap<WebSocket, { userId: number; endpointId: string }>();
type TaskProgress = {
  sessionId: string;
  provider: string;
  title: string;
  detail: string;
  steps: number;
  state: 'running' | 'finished';
  /**
   * True while the run is parked on a user answer or approval rather than
   * actively working. Both keep the session in the active set, so a client that
   * only reads `state` would label a waiting run as "processing" forever — the
   * phone's persistent notification uses this to say "等待回答" instead.
   */
  waiting: boolean;
};
const runningTasksByUserId = new Map<number, Map<string, TaskProgress>>();

function normalizeUserId(userId: unknown): number | null {
  const numeric = Number(userId);
  return Number.isInteger(numeric) && numeric > 0 ? numeric : null;
}

function normalizeEndpointId(endpointId: unknown): string {
  if (typeof endpointId !== 'string') return '';
  return endpointId.trim();
}

function getUserClients(userId: unknown, create = false): Map<string, WebSocket> | null {
  const normalizedUserId = normalizeUserId(userId);
  if (!normalizedUserId) return null;
  let clients = clientsByUserId.get(normalizedUserId);
  if (!clients && create) {
    clients = new Map();
    clientsByUserId.set(normalizedUserId, clients);
  }
  return clients || null;
}

export function registerDesktopNotificationClient({
  userId,
  deviceId,
  label = null,
  platform = null,
  appVersion = null,
  ws,
}: {
  userId: number;
  deviceId: string;
  label?: string | null;
  platform?: string | null;
  appVersion?: string | null;
  ws: WebSocket;
}) {
  const normalizedUserId = normalizeUserId(userId);
  const endpointId = normalizeEndpointId(deviceId);
  if (!normalizedUserId || !endpointId) {
    return false;
  }

  const endpoint = notificationChannelEndpointsDb.upsertEndpoint({
    userId: normalizedUserId,
    channel: DESKTOP_CHANNEL,
    endpointId,
    label,
    metadata: { platform, appVersion },
    enabled: true,
  });

  const clients = getUserClients(normalizedUserId, true)!;
  const previous = clients.get(endpointId);
  if (previous && previous !== ws && previous.readyState === previous.OPEN) {
    previous.close(4000, 'Device reconnected');
  }

  clients.set(endpointId, ws);
  clientBySocket.set(ws, { userId: normalizedUserId, endpointId });
  return endpoint;
}

export function unregisterDesktopNotificationClient(ws: WebSocket): void {
  const registration = clientBySocket.get(ws);
  if (!registration) return;

  const clients = getUserClients(registration.userId);
  if (clients?.get(registration.endpointId) === ws) {
    clients.delete(registration.endpointId);
    if (clients.size === 0) {
      clientsByUserId.delete(registration.userId);
    }
  }
  clientBySocket.delete(ws);
}

function sendToDesktopClients(userId: unknown, message: string): { attempted: number; sent: number } {
  const normalizedUserId = normalizeUserId(userId);
  if (!normalizedUserId) return { attempted: 0, sent: 0 };

  const clients = getUserClients(normalizedUserId);
  if (!clients?.size) return { attempted: 0, sent: 0 };

  const enabledEndpointIds = new Set(
    notificationChannelEndpointsDb
      .getEnabledEndpoints(normalizedUserId, DESKTOP_CHANNEL)
      .map((endpoint) => endpoint.endpoint_id)
  );

  let attempted = 0;
  let sent = 0;
  for (const [endpointId, ws] of clients.entries()) {
    if (!enabledEndpointIds.has(endpointId)) continue;
    attempted += 1;
    if (ws.readyState !== ws.OPEN) {
      unregisterDesktopNotificationClient(ws);
      continue;
    }
    try {
      ws.send(message);
      notificationChannelEndpointsDb.touchEndpoint(normalizedUserId, DESKTOP_CHANNEL, endpointId);
      sent += 1;
    } catch {
      unregisterDesktopNotificationClient(ws);
    }
  }

  return { attempted, sent };
}

/** Sends alert events for the notification orchestrator. */
export function sendDesktopNotification(userId: unknown, payload: unknown): { attempted: number; sent: number } {
  return sendToDesktopClients(userId, JSON.stringify({
    type: 'notification',
    id: typeof (payload as any)?.data?.tag === 'string' ? (payload as any).data.tag : `${Date.now()}`,
    payload,
  }));
}

/** Sends live run activity from the chat registry to registered notification clients. */
export function sendDesktopTaskProgress(userId: unknown, progress: TaskProgress): void {
  const normalizedUserId = normalizeUserId(userId);
  if (!normalizedUserId) return;

  let tasks = runningTasksByUserId.get(normalizedUserId);
  if (progress.state === 'running') {
    if (!tasks) {
      tasks = new Map();
      runningTasksByUserId.set(normalizedUserId, tasks);
    }
    tasks.set(progress.sessionId, progress);
  } else {
    tasks?.delete(progress.sessionId);
    if (tasks?.size === 0) runningTasksByUserId.delete(normalizedUserId);
  }
  sendToDesktopClients(normalizedUserId, JSON.stringify({ type: 'task_progress', payload: progress }));
}

/** Replaces an Android client's task state after it reconnects. */
export function syncDesktopTaskProgress(userId: unknown, ws: WebSocket): void {
  const normalizedUserId = normalizeUserId(userId);
  if (!normalizedUserId || ws.readyState !== ws.OPEN) return;
  ws.send(JSON.stringify({
    type: 'task_progress_sync',
    payload: [...(runningTasksByUserId.get(normalizedUserId)?.values() ?? [])],
  }));
}
