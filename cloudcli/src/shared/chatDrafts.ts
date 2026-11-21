import { api } from '@/shared/api';
import type { QueuedSendOptions } from '@/shared/types';

/**
 * Unsent composer text and queued messages, stored in `auth.db` rather than in
 * the browser.
 *
 * This is what lets a message half-typed on a laptop be finished on a phone —
 * the case the composer previously could not serve at all, because a draft only
 * existed on the machine it was typed on. As with the preference store, a
 * localStorage mirror is kept purely so a reload shows the draft on the first
 * paint instead of a blank composer that fills in a moment later.
 *
 * A scope is a session id, or `project:<projectId>` for a chat that has not
 * been sent yet and so has no session. Drafts used to be keyed by project
 * alone, which meant every session in a project shared one draft.
 */

/** A queued message as it is stored: text plus the send options it was composed under. */
export type StoredQueuedMessage = {
  content: string;
  options?: QueuedSendOptions;
  /** Legacy image-only descriptors retained for queued draft compatibility. */
  images?: unknown[];
  /**
   * JSON-safe descriptors returned by POST /api/assets/files. Unlike browser
   * File objects, they can follow a queued message across session switches.
   */
  attachments?: unknown[];
};

type DraftRecord = {
  text: string;
  /** Oldest first: the server dispatches one per idle turn. */
  queuedMessages: StoredQueuedMessage[];
};

/** Fired after any draft changes, from a local write or from a hydrate. */
export const CHAT_DRAFTS_CHANGED_EVENT = 'chat-drafts:changed';

const MIRROR_STORAGE_KEY = 'chat-drafts';

/**
 * Longer than the preference debounce: this fires on every keystroke, and a
 * draft is only ever read back on a reload or a device switch, so trading a
 * little latency for far fewer requests is the right side of the trade.
 */
const SERVER_WRITE_DEBOUNCE_MS = 1_000;

const EMPTY_DRAFT: DraftRecord = { text: '', queuedMessages: [] };

const listeners = new Set<() => void>();

let drafts = new Map<string, DraftRecord>();
const pendingScopes = new Set<string>();
// A slow hydrate must preserve edits even after their debounced save has left the browser.
const scopeRevisions = new Map<string, number>();
let mutationRevision = 0;
let resetRevision = 0;
let serverWriteTimer: ReturnType<typeof setTimeout> | null = null;

const isRecord = (value: unknown): value is Record<string, unknown> => (
  Boolean(value) && typeof value === 'object' && !Array.isArray(value)
);

/**
 * Reads the stored queue in either shape.
 *
 * The wire format was a single object; it is an array now that a session can
 * hold several queued turns. Objects are still accepted so a queue written by
 * an older client, or by this one before the upgrade, is not dropped.
 */
const normalizeQueuedMessages = (value: unknown): StoredQueuedMessage[] => {
  const entries = Array.isArray(value) ? value : isRecord(value) ? [value] : [];
  return entries.filter(isRecord) as StoredQueuedMessage[];
};

/** One message keeps the legacy single-object shape; a real queue is an array. */
const serializeQueuedMessages = (messages: StoredQueuedMessage[]): unknown => (
  messages.length === 0 ? null : messages.length === 1 ? messages[0] : messages
);

const isEmptyDraft = (draft: DraftRecord): boolean => (
  draft.text === '' && draft.queuedMessages.length === 0
);

function readMirror(): Map<string, DraftRecord> {
  try {
    const raw = localStorage.getItem(MIRROR_STORAGE_KEY);
    if (!raw) {
      return new Map();
    }

    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed)) {
      return new Map();
    }

    const restored = new Map<string, DraftRecord>();
    for (const [scope, value] of Object.entries(parsed)) {
      if (!isRecord(value)) {
        continue;
      }
      restored.set(scope, {
        text: typeof value.text === 'string' ? value.text : '',
        queuedMessages: normalizeQueuedMessages(value.queuedMessage),
      });
    }
    return restored;
  } catch {
    return new Map();
  }
}

function writeMirror(): void {
  try {
    localStorage.setItem(MIRROR_STORAGE_KEY, JSON.stringify(Object.fromEntries(drafts)));
  } catch {
    // A full localStorage costs the first-paint restore, not the draft: the
    // server copy is authoritative and arrives on hydrate.
  }
}

function notifyListeners(): void {
  for (const listener of listeners) {
    listener();
  }
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new Event(CHAT_DRAFTS_CHANGED_EVENT));
  }
}

function flushServerWrites(): void {
  serverWriteTimer = null;
  const scopes = [...pendingScopes];
  pendingScopes.clear();

  for (const scope of scopes) {
    const draft = drafts.get(scope);

    // A save that fails must never surface as an unhandled rejection out of a
    // timer callback: the mirror already holds the draft, and the next
    // keystroke re-sends it.
    try {
      if (!draft || isEmptyDraft(draft)) {
        void api.user.deleteDraft(scope).catch((error: unknown) => {
          console.error('Failed to delete chat draft:', error);
        });
        continue;
      }

      void api.user.saveDraft(scope, {
        text: draft.text,
        queuedMessage: serializeQueuedMessages(draft.queuedMessages),
      }).catch((error: unknown) => {
        console.error('Failed to save chat draft:', error);
      });
    } catch (error) {
      console.error('Failed to save chat draft:', error);
    }
  }
}

function queueServerWrite(scope: string): void {
  pendingScopes.add(scope);

  if (serverWriteTimer !== null) {
    clearTimeout(serverWriteTimer);
  }
  serverWriteTimer = setTimeout(flushServerWrites, SERVER_WRITE_DEBOUNCE_MS);
}

function flushServerWritesNow(): void {
  if (serverWriteTimer !== null) {
    clearTimeout(serverWriteTimer);
    serverWriteTimer = null;
  }
  flushServerWrites();
}

function updateDraft(scope: string, update: Partial<DraftRecord>): void {
  const current = drafts.get(scope) ?? EMPTY_DRAFT;
  const next: DraftRecord = { ...current, ...update };

  if (next.text === current.text && next.queuedMessages === current.queuedMessages) {
    return;
  }

  const nextDrafts = new Map(drafts);
  if (isEmptyDraft(next)) {
    nextDrafts.delete(scope);
  } else {
    nextDrafts.set(scope, next);
  }
  drafts = nextDrafts;
  scopeRevisions.set(scope, ++mutationRevision);

  writeMirror();
  queueServerWrite(scope);
  notifyListeners();
}

/** Reads one scope's composer text, synchronously, for the first render. */
export function readDraftText(scope: string): string {
  return drafts.get(scope)?.text ?? '';
}

export function writeDraftText(scope: string, text: string): void {
  updateDraft(scope, { text });
}

/** Reads the scope's queued turns, oldest first; each has normalized attachments. */
export function readQueuedMessages(scope: string): StoredQueuedMessage[] {
  const queued = drafts.get(scope)?.queuedMessages ?? [];

  return queued.flatMap((message) => {
    const attachments = Array.isArray(message.attachments)
      ? message.attachments
      : Array.isArray(message.images)
        ? message.images
        : [];

    // A queued message with neither text nor attachments has nothing to send.
    return message.content.trim() || attachments.length > 0
      ? [{ ...message, attachments }]
      : [];
  });
}

/** The oldest queued turn, or null; convenience for callers that show one row. */
export function readQueuedMessage(scope: string): StoredQueuedMessage | null {
  return readQueuedMessages(scope)[0] ?? null;
}

/** Replaces the scope's queue with one message. */
export function writeQueuedMessage(scope: string, message: StoredQueuedMessage): void {
  writeQueuedMessages(scope, [message]);
}

/** Replaces the scope's whole queue, preserving its oldest-first order. */
export function writeQueuedMessages(scope: string, messages: StoredQueuedMessage[]): void {
  updateDraft(scope, { queuedMessages: messages });
  // Queueing is a send-like action, so persist it before the tab can close.
  flushServerWritesNow();
}

/** Adds one turn behind anything already queued. */
export function appendQueuedMessage(scope: string, message: StoredQueuedMessage): void {
  const current = drafts.get(scope)?.queuedMessages ?? [];
  updateDraft(scope, { queuedMessages: [...current, message] });
  // Queueing is a send-like action, so persist it before the tab can close.
  flushServerWritesNow();
}

/** Drops one queued turn by position, leaving the rest of the queue intact. */
export function removeQueuedMessage(scope: string, index: number): void {
  const current = drafts.get(scope)?.queuedMessages ?? [];
  if (index < 0 || index >= current.length) {
    return;
  }
  writeQueuedMessages(scope, current.filter((_, messageIndex) => messageIndex !== index));
}

export function clearQueuedMessage(scope: string): void {
  updateDraft(scope, { queuedMessages: [] });
  // Editing or cancelling must beat the server's next dispatcher poll.
  flushServerWritesNow();
}

/** Subscribes to any draft change; returns the unsubscribe function. */
export function subscribeToChatDrafts(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * Loads the server's drafts and adopts them as the source of truth.
 *
 * Pending local edits and changes made while the request is in flight are left
 * alone, even when their save debounce has already flushed. A stale server copy
 * must never replace what the user is currently writing.
 */
export async function hydrateChatDrafts(): Promise<void> {
  const startedRevision = mutationRevision;
  const startedReset = resetRevision;
  let serverDrafts: Array<{ scope?: unknown; text?: unknown; queuedMessage?: unknown }> = [];

  try {
    const response = await api.user.drafts();
    if (!response.ok) {
      return;
    }

    const payload = (await response.json()) as { drafts?: unknown };
    if (!Array.isArray(payload.drafts)) {
      return;
    }
    serverDrafts = payload.drafts as typeof serverDrafts;
  } catch (error) {
    // Keep the mirror: an offline load must still show what was typed here.
    console.error('Failed to load chat drafts:', error);
    return;
  }

  // A sign-out invalidates requests from the previous account.
  if (startedReset !== resetRevision) return;
  const protectedScopes = new Set([
    ...pendingScopes,
    ...[...scopeRevisions].filter(([, revision]) => revision > startedRevision).map(([scope]) => scope),
  ]);

  const merged = new Map<string, DraftRecord>();
  for (const draft of serverDrafts) {
    const scope = typeof draft.scope === 'string' ? draft.scope : '';
    if (!scope || protectedScopes.has(scope)) {
      continue;
    }

    merged.set(scope, {
      text: typeof draft.text === 'string' ? draft.text : '',
      queuedMessages: normalizeQueuedMessages(draft.queuedMessage),
    });
  }

  // In-flight local edits and edits made after this read began win over its snapshot.
  // Every other missing scope was deleted remotely and disappears from the mirror.
  for (const scope of protectedScopes) {
    const pending = drafts.get(scope);
    if (pending) {
      merged.set(scope, pending);
    }
  }

  drafts = merged;
  writeMirror();
  notifyListeners();
}

/** Drops every cached draft on sign-out, so the next user sees none of them. */
export function resetChatDrafts(): void {
  drafts = new Map();
  pendingScopes.clear();
  scopeRevisions.clear();
  resetRevision += 1;
  if (serverWriteTimer !== null) {
    clearTimeout(serverWriteTimer);
    serverWriteTimer = null;
  }
  try {
    localStorage.removeItem(MIRROR_STORAGE_KEY);
  } catch {
    // The in-memory copy is already cleared, which is what readers use.
  }
  notifyListeners();
}

// Read at module load rather than on first use, because the composer's initial
// input value is a `useState` initializer that runs before any effect.
if (typeof localStorage !== 'undefined') {
  drafts = readMirror();
}
