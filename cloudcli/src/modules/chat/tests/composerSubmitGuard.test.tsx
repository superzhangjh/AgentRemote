import assert from 'node:assert/strict';

import { act, renderHook } from '@testing-library/react';
import type { FormEvent } from 'react';
import { beforeEach, test, vi } from 'vitest';

import { useChatComposerState } from '@/modules/chat/hooks/useChatComposerState';
import { readDraftText, resetChatDrafts } from '@/shared/chatDrafts';
import type { PermissionMode, Project, ProjectSession } from '@/shared/types';

/**
 * A send is a multi-step async job: upload attachments, allocate a session,
 * then dispatch `chat.send`. The session's processing flag (`isLoading`) only
 * flips after those awaits, so on a slow network the Send button used to stay
 * armed and a second tap ran the whole job again, dispatching a duplicate
 * message (or creating a second session).
 *
 * These tests drive the real hook with a controllable upload so the re-entry
 * lock and the `isSubmitting` lifecycle are exercised rather than described.
 */

let uploadCalls = 0;
let resolveUpload: ((value: unknown) => void) | null = null;
const sentFrames: unknown[] = [];

const okJson = (data: unknown) => Promise.resolve({ ok: true, json: async () => data });

vi.mock('@/shared/api', () => ({
  api: {
    getFiles: () => okJson([]),
    user: {
      drafts: () => okJson({ success: true, drafts: [] }),
      saveDraft: () => okJson({ success: true }),
      deleteDraft: () => okJson({ success: true }),
      preferences: () => okJson({ success: true, preferences: {} }),
      savePreferences: () => okJson({ success: true, preferences: {} }),
    },
    commands: { list: () => okJson({ builtIn: [], custom: [] }) },
    providers: { skills: () => okJson({ data: { skills: [] } }) },
    assets: {
      uploadFiles: () => {
        uploadCalls += 1;
        return new Promise((resolve) => {
          resolveUpload = resolve;
        });
      },
    },
  },
}));

const PROJECT: Project = {
  projectId: 'project-1',
  displayName: 'Project One',
  fullPath: '/tmp/project-one',
};

const SESSION: ProjectSession = { id: 'session-a' };

const fakeEvent = () => ({ preventDefault: () => undefined }) as unknown as FormEvent<HTMLFormElement>;

const renderComposer = () => renderHook(() =>
  useChatComposerState({
    selectedProject: PROJECT,
    selectedSession: SESSION,
    currentSessionId: SESSION.id,
    provider: 'claude',
    permissionMode: 'default',
    cyclePermissionMode: () => undefined,
    resolvePermissionModeForProvider: () => 'default' as PermissionMode,
    currentProviderModel: 'test-model',
    currentProviderEffort: 'medium',
    isLoading: false,
    canAbortSession: false,
    tokenBudget: null,
    sendMessage: (frame) => sentFrames.push(frame),
    scrollToBottom: () => undefined,
    addMessage: () => undefined,
    setIsUserScrolledUp: () => undefined,
    setPendingPermissionRequests: () => undefined,
  }),
);

beforeEach(() => {
  localStorage.clear();
  resetChatDrafts();
  uploadCalls = 0;
  resolveUpload = null;
  sentFrames.length = 0;
});

test('a second send while the first upload is in flight is dropped', async () => {
  const view = renderComposer();
  const file = new File(['draft file'], 'notes.txt');
  act(() => {
    view.result.current.setInput('hello');
    view.result.current.setAttachedFiles([file]);
  });

  let first: Promise<void> | undefined;
  let second: Promise<void> | undefined;
  act(() => {
    first = view.result.current.handleSubmit(fakeEvent());
    second = view.result.current.handleSubmit(fakeEvent());
  });

  // The lock flips synchronously, before the upload resolves, so the button can
  // render disabled and the second call returns without doing any work.
  assert.equal(view.result.current.isSubmitting, true);

  await act(async () => {
    resolveUpload?.({ ok: true, json: async () => ({ attachments: [{ path: 'notes.txt', name: 'notes.txt' }] }) });
    await Promise.all([first, second]);
  });

  assert.equal(uploadCalls, 1, 'the duplicate submit must not upload the same files again');
  const chatSends = sentFrames.filter((frame) => (frame as { type: string }).type === 'chat.send');
  assert.equal(chatSends.length, 1, 'exactly one message must be dispatched');
  assert.equal(view.result.current.isSubmitting, false, 'the loading state must clear when the send settles');
});

test('the guard releases once the send completes', async () => {
  const view = renderComposer();

  await act(async () => {
    view.result.current.setInput('first');
  });
  await act(async () => {
    await view.result.current.handleSubmit(fakeEvent());
  });

  await act(async () => {
    view.result.current.setInput('second');
  });
  await act(async () => {
    await view.result.current.handleSubmit(fakeEvent());
  });

  const chatSends = sentFrames.filter((frame) => (frame as { type: string }).type === 'chat.send');
  assert.equal(chatSends.length, 2, 'a legitimate follow-up send must not be blocked');
  assert.equal(view.result.current.isSubmitting, false);
});

test('an upload stays with its original session when another session is opened', async () => {
  const view = renderHook(
    ({ sessionId }: { sessionId: string }) => useChatComposerState({
      selectedProject: PROJECT,
      selectedSession: { id: sessionId },
      currentSessionId: sessionId,
      provider: 'claude',
      permissionMode: 'default',
      cyclePermissionMode: () => undefined,
      resolvePermissionModeForProvider: () => 'default' as PermissionMode,
      currentProviderModel: 'test-model',
      currentProviderEffort: 'medium',
      isLoading: false,
      canAbortSession: false,
      tokenBudget: null,
      sendMessage: (frame) => sentFrames.push(frame),
      scrollToBottom: () => undefined,
      addMessage: () => undefined,
      setIsUserScrolledUp: () => undefined,
      setPendingPermissionRequests: () => undefined,
    }),
    { initialProps: { sessionId: 'session-a' } },
  );
  const originalFile = new File(['video'], 'clip.mp4');
  await act(async () => {
    view.result.current.setInput('send video');
    view.result.current.setAttachedFiles([originalFile]);
  });

  let upload: Promise<void> | undefined;
  act(() => { upload = view.result.current.handleSubmit(fakeEvent()); });
  await act(async () => { view.rerender({ sessionId: 'session-b' }); });
  assert.equal(view.result.current.isSubmitting, false);
  assert.equal(view.result.current.attachedFiles.length, 0);
  await act(async () => {
    view.result.current.setInput('draft for B');
    view.result.current.setAttachedFiles([new File(['b'], 'b.txt')]);
  });

  await act(async () => {
    resolveUpload?.({ ok: true, json: async () => ({ attachments: [{ path: 'clip.mp4', name: 'clip.mp4' }] }) });
    await upload;
  });
  assert.equal((sentFrames[0] as { sessionId: string }).sessionId, 'session-a');
  assert.equal(view.result.current.input, 'draft for B');
  assert.equal(view.result.current.attachedFiles[0]?.name, 'b.txt');
  assert.equal(readDraftText('session-b'), 'draft for B');

  await act(async () => { view.rerender({ sessionId: 'session-a' }); });
  assert.equal(view.result.current.input, '');
  assert.deepEqual(view.result.current.attachedFiles, []);
});

test('an OpenCode follow-up steers the running turn instead of joining the queue', async () => {
  const view = renderHook(() =>
    useChatComposerState({
      selectedProject: PROJECT,
      selectedSession: SESSION,
      currentSessionId: SESSION.id,
      provider: 'opencode',
      permissionMode: 'default',
      cyclePermissionMode: () => undefined,
      resolvePermissionModeForProvider: () => 'default' as PermissionMode,
      currentProviderModel: 'test-model',
      currentProviderEffort: 'medium',
      isLoading: true,
      canAbortSession: true,
      tokenBudget: null,
      sendMessage: (frame) => sentFrames.push(frame),
      scrollToBottom: () => undefined,
      addMessage: () => undefined,
      setIsUserScrolledUp: () => undefined,
      setPendingPermissionRequests: () => undefined,
    }),
  );

  await act(async () => {
    view.result.current.setInput('先检查现有状态');
  });
  await act(async () => {
    await view.result.current.handleSubmit(fakeEvent());
  });

  assert.equal((sentFrames[0] as { type: string }).type, 'chat.steer');
  assert.equal((sentFrames[0] as { content: string }).content, '先检查现有状态');
  assert.equal(view.result.current.queuedDrafts.length, 0, 'a steer must not leave a queued draft behind');
});

test('an OpenCode slash command still queues while the turn is running', async () => {
  const view = renderHook(() =>
    useChatComposerState({
      selectedProject: PROJECT,
      selectedSession: SESSION,
      currentSessionId: SESSION.id,
      provider: 'opencode',
      permissionMode: 'default',
      cyclePermissionMode: () => undefined,
      resolvePermissionModeForProvider: () => 'default' as PermissionMode,
      currentProviderModel: 'test-model',
      currentProviderEffort: 'medium',
      isLoading: true,
      canAbortSession: true,
      tokenBudget: null,
      sendMessage: (frame) => sentFrames.push(frame),
      scrollToBottom: () => undefined,
      addMessage: () => undefined,
      setIsUserScrolledUp: () => undefined,
      setPendingPermissionRequests: () => undefined,
    }),
  );

  await act(async () => {
    view.result.current.setInput('/compact');
  });
  await act(async () => {
    await view.result.current.handleSubmit(fakeEvent());
  });

  assert.equal(sentFrames.some((frame) => (frame as { type: string }).type === 'chat.steer'), false);
  assert.equal(view.result.current.queuedDrafts.length, 1);
});
