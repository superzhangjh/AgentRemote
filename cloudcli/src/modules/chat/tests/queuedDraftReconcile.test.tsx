import assert from 'node:assert/strict';

import { act, renderHook } from '@testing-library/react';
import type { FormEvent } from 'react';
import { beforeEach, test, vi } from 'vitest';

import { useChatComposerState } from '@/modules/chat/hooks/useChatComposerState';
import { readQueuedMessage, readQueuedMessages, resetChatDrafts, writeQueuedMessage } from '@/shared/chatDrafts';
import type { PermissionMode, Project, ProjectSession } from '@/shared/types';

/**
 * A queued message is owned by the server: the composer writes it once (at
 * queue time) and the VPS dispatcher claims and sends it. The localStorage
 * mirror exists only so a reload paints the card before any request lands.
 *
 * The composer used to re-persist that mirror on mount and on every session
 * switch, so a queue the server had already dispatched was resurrected: the
 * message was sent again and its "Queued" card never left the screen. These
 * tests drive the real hook and a server-shaped drafts mock so the mount,
 * switch and delete paths are exercised rather than described.
 */

type ServerDraft = { scope: string; text: string; queuedMessage: unknown | null };

let serverDrafts: ServerDraft[] = [];
const deleteCalls: string[] = [];
const sendFrames: unknown[] = [];

const upsertDraft = (scope: string, draft: { text: string; queuedMessage?: unknown }) => {
  const next: ServerDraft = {
    scope,
    text: draft.text,
    queuedMessage: draft.queuedMessage ?? null,
  };
  serverDrafts = serverDrafts.filter((entry) => entry.scope !== scope);
  if (next.text || next.queuedMessage !== null) {
    serverDrafts.push(next);
  }
};

vi.mock('@/shared/api', () => {
  const okJson = (data: unknown) => Promise.resolve({ ok: true, json: async () => data });
  return {
    api: {
      user: {
        drafts: () => okJson({ success: true, drafts: serverDrafts }),
        saveDraft: (scope: string, draft: { text: string; queuedMessage?: unknown }) => {
          upsertDraft(scope, draft);
          return okJson({ success: true });
        },
        deleteDraft: (scope: string) => {
          deleteCalls.push(scope);
          serverDrafts = serverDrafts.filter((entry) => entry.scope !== scope);
          return okJson({ success: true });
        },
        preferences: () => okJson({ success: true, preferences: {} }),
        savePreferences: () => okJson({ success: true, preferences: {} }),
      },
      commands: { list: () => okJson({ success: true, commands: [] }) },
      files: { search: () => okJson({ success: true, files: [] }) },
      assets: { uploadFiles: () => Promise.resolve({ ok: true, json: async () => ({ attachments: [] }) }) },
    },
  };
});

const PROJECT: Project = {
  projectId: 'project-1',
  displayName: 'Project One',
  fullPath: '/tmp/project-one',
};

const renderComposer = (selectedSession: ProjectSession | null, isLoading: boolean) => renderHook(
  ({ session, loading, currentSessionId }: {
    session: ProjectSession | null;
    loading: boolean;
    currentSessionId?: string | null;
  }) => useChatComposerState({
    selectedProject: PROJECT,
    selectedSession: session,
    currentSessionId: currentSessionId !== undefined ? currentSessionId : (session?.id ?? null),
    provider: 'claude',
    permissionMode: 'default',
    cyclePermissionMode: () => undefined,
    resolvePermissionModeForProvider: () => 'default' as PermissionMode,
    currentProviderModel: 'test-model',
    currentProviderEffort: 'medium',
    isLoading: loading,
    canAbortSession: false,
    tokenBudget: null,
    sendMessage: (frame) => sendFrames.push(frame),
    scrollToBottom: () => undefined,
    addMessage: () => undefined,
    setIsUserScrolledUp: () => undefined,
    setPendingPermissionRequests: () => undefined,
  }),
  { initialProps: { session: selectedSession, loading: isLoading, currentSessionId: undefined as string | null | undefined } },
);

const submit = (view: { result: { current: ReturnType<typeof useChatComposerState> } }) =>
  view.result.current.handleSubmit(
    { preventDefault: () => undefined } as unknown as FormEvent<HTMLFormElement>,
  );

beforeEach(() => {
  localStorage.clear();
  resetChatDrafts();
  serverDrafts = [];
  deleteCalls.length = 0;
  sendFrames.length = 0;
});

test('async question answers send regular input while preserving the composer draft and attachments', async () => {
  const view = renderComposer({ id: 'session-a' }, false);
  const file = new File(['draft file'], 'notes.txt');
  act(() => {
    view.result.current.setInput('Unsent draft');
    view.result.current.setAttachedFiles([file]);
  });
  let accepted = false;
  act(() => { accepted = view.result.current.handleQuestionAnswer('Which target?\nPhone'); });
  assert.equal(accepted, true);
  assert.equal(view.result.current.input, 'Unsent draft');
  assert.deepEqual(view.result.current.attachedFiles, [file]);
  assert.equal(sendFrames.length, 1);
  assert.equal((sendFrames[0] as { type: string }).type, 'chat.send');
  assert.equal((sendFrames[0] as { content: string }).content, 'Which target?\nPhone');
  assert.deepEqual((sendFrames[0] as { options: { attachments: unknown[] } }).options.attachments, []);
});

test('async answers queue each answer instead of replacing the previous one', async () => {
  const view = renderComposer({ id: 'session-a' }, true);
  act(() => { view.result.current.setInput('Unsent draft'); });
  let accepted = false;
  act(() => { accepted = view.result.current.handleQuestionAnswer('Which target?\nPhone'); });
  assert.equal(accepted, true);
  assert.equal(view.result.current.input, 'Unsent draft');
  assert.deepEqual(
    view.result.current.queuedDrafts.map((draft) => draft.content),
    ['Which target?\nPhone'],
  );
  assert.equal(readQueuedMessage('session-a')?.content, 'Which target?\nPhone');

  act(() => { accepted = view.result.current.handleQuestionAnswer('Second answer'); });
  assert.equal(accepted, true);
  assert.deepEqual(
    view.result.current.queuedDrafts.map((draft) => draft.content),
    ['Which target?\nPhone', 'Second answer'],
  );
  assert.deepEqual(
    readQueuedMessages('session-a').map((message) => message.content),
    ['Which target?\nPhone', 'Second answer'],
  );
  assert.equal(sendFrames.length, 0);
});

test('queueing two messages keeps both, oldest first', async () => {
  const view = renderComposer({ id: 'session-a' }, true);

  await act(async () => {
    view.result.current.setInput('first queued');
  });
  await act(async () => {
    await submit(view);
  });
  await act(async () => {
    view.result.current.setInput('second queued');
  });
  await act(async () => {
    await submit(view);
  });

  assert.deepEqual(
    view.result.current.queuedDrafts.map((draft) => draft.content),
    ['first queued', 'second queued'],
  );
  assert.deepEqual(
    readQueuedMessages('session-a').map((message) => message.content),
    ['first queued', 'second queued'],
  );
});

test('deleting one queued message leaves the ones behind it', async () => {
  const view = renderComposer({ id: 'session-a' }, true);

  await act(async () => {
    view.result.current.setInput('first queued');
  });
  await act(async () => {
    await submit(view);
  });
  await act(async () => {
    view.result.current.setInput('second queued');
  });
  await act(async () => {
    await submit(view);
  });

  await act(async () => {
    view.result.current.deleteQueuedDraft(0);
  });

  assert.deepEqual(
    view.result.current.queuedDrafts.map((draft) => draft.content),
    ['second queued'],
  );
  assert.deepEqual(
    readQueuedMessages('session-a').map((message) => message.content),
    ['second queued'],
  );
});

test('a mirrored queue the server already dispatched is not written back on mount', async () => {
  writeQueuedMessage('session-a', { content: 'already sent', attachments: [] });
  // The dispatcher claimed it: the server has nothing left.
  serverDrafts = [];

  await act(async () => {
    renderComposer({ id: 'session-a' }, false);
  });

  assert.deepEqual(
    serverDrafts,
    [],
    'mounting must not resurrect a queue the server already sent',
  );
});

test('a stale card clears once the reconcile sees the server has no queue', async () => {
  vi.useFakeTimers();
  writeQueuedMessage('session-a', { content: 'already sent', attachments: [] });
  serverDrafts = [];

  const view = renderComposer({ id: 'session-a' }, false);
  assert.ok(view.result.current.queuedDraft, 'the mirror paints the card on first paint');

  await act(async () => {
    await vi.advanceTimersByTimeAsync(5_000);
  });

  assert.equal(view.result.current.queuedDraft, null);
  vi.useRealTimers();
});

test('a queue the server still holds is kept, not cleared', async () => {
  vi.useFakeTimers();
  writeQueuedMessage('session-a', { content: 'still pending', attachments: [] });

  const view = renderComposer({ id: 'session-a' }, false);

  await act(async () => {
    await vi.advanceTimersByTimeAsync(5_000);
  });

  assert.equal(view.result.current.queuedDraft?.content, 'still pending');
  vi.useRealTimers();
});

test('deleting the card drops the queue on the server right away', async () => {
  const view = renderComposer({ id: 'session-a' }, true);

  await act(async () => {
    view.result.current.setInput('cancel me');
  });
  await act(async () => {
    await submit(view);
  });
  assert.ok(view.result.current.queuedDraft);

  await act(async () => {
    view.result.current.deleteQueuedDraft();
  });

  assert.equal(view.result.current.queuedDraft, null);
  assert.equal(
    serverDrafts.some((entry) => entry.scope === 'session-a' && entry.queuedMessage !== null),
    false,
  );
});

test('editing the card drops the server queue before the text is rewritten', async () => {
  const view = renderComposer({ id: 'session-a' }, true);

  await act(async () => {
    view.result.current.setInput('rewrite me');
  });
  await act(async () => {
    await submit(view);
  });

  await act(async () => {
    view.result.current.editQueuedDraft();
  });

  assert.equal(view.result.current.queuedDraft, null);
  assert.equal(view.result.current.input, 'rewrite me');
  assert.equal(
    serverDrafts.some((entry) => entry.scope === 'session-a' && entry.queuedMessage !== null),
    false,
  );
});

test('a queued card does not follow the user into another session', async () => {
  const view = renderComposer({ id: 'session-a' }, true);

  await act(async () => {
    view.result.current.setInput('queued for A');
  });
  await act(async () => {
    await submit(view);
  });
  assert.equal(view.result.current.queuedDraft?.content, 'queued for A');

  await act(async () => {
    view.rerender({ session: { id: 'session-b' }, loading: true, currentSessionId: undefined });
  });

  assert.equal(
    view.result.current.queuedDraft,
    null,
    "session B must not show session A's queued card",
  );
});

test('a queued card is dropped when the viewed session is still resolving', async () => {
  const view = renderComposer({ id: 'session-a' }, true);

  await act(async () => {
    view.result.current.setInput('queued for A');
  });
  await act(async () => {
    await submit(view);
  });
  assert.equal(view.result.current.queuedDraft?.content, 'queued for A');

  // Navigating to a deep-linked session clears `selectedSession` while its
  // owning project is resolved; the composer must not keep painting A's card
  // from the previous session's id.
  await act(async () => {
    view.rerender({ session: null, loading: true, currentSessionId: 'session-a' });
  });

  assert.equal(
    view.result.current.queuedDraft,
    null,
    'a session that is resolving must not inherit the previous queue',
  );
});
