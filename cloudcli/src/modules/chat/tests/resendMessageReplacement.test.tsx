import assert from 'node:assert/strict';

import { act, renderHook } from '@testing-library/react';
import { beforeEach, test, vi } from 'vitest';

import { useChatComposerState } from '@/modules/chat/hooks/useChatComposerState';
import { resetChatDrafts } from '@/shared/chatDrafts';
import type { ChatMessage, PermissionMode, Project, ProjectSession, RunFailure } from '@/shared/types';

/**
 * Resending a failed or interrupted turn is a replacement when the provider
 * gave the turn a transcript anchor: `chat.edit-send` rewinds the provider
 * transcript so the retried prompt takes that turn's place. A refused send has
 * no anchor — nothing reached the provider and its echo is already on screen —
 * so it is re-dispatched without painting a duplicate.
 */

const sendFrames: unknown[] = [];
const addedMessages: ChatMessage[] = [];

vi.mock('@/shared/api', () => {
  const okJson = (data: unknown) => Promise.resolve({ ok: true, json: async () => data });
  return {
    api: {
      user: {
        drafts: () => okJson({ success: true, drafts: [] }),
        saveDraft: () => okJson({ success: true }),
        deleteDraft: () => okJson({ success: true }),
        preferences: () => okJson({ success: true, preferences: {} }),
        savePreferences: () => okJson({ success: true, preferences: {} }),
      },
      // The composer mounts file-mention and slash-command loaders; stub them so
      // mounting is quiet and only the resend path is under test.
      getFiles: () => okJson([]),
      commands: { list: () => okJson({ builtIn: [], custom: [] }) },
      providers: { skills: () => okJson({ success: true, data: { skills: [] } }) },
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

const renderComposer = (selectedSession: ProjectSession | null) => renderHook(() =>
  useChatComposerState({
    selectedProject: PROJECT,
    selectedSession,
    currentSessionId: selectedSession?.id ?? null,
    provider: 'claude',
    permissionMode: 'default',
    cyclePermissionMode: () => undefined,
    resolvePermissionModeForProvider: () => 'default' as PermissionMode,
    currentProviderModel: 'test-model',
    currentProviderEffort: 'medium',
    isLoading: false,
    canAbortSession: false,
    tokenBudget: null,
    sendMessage: (frame) => sendFrames.push(frame),
    scrollToBottom: () => undefined,
    addMessage: (message) => addedMessages.push(message),
    setIsUserScrolledUp: () => undefined,
    setPendingPermissionRequests: () => undefined,
  }),
);

const userTurn = (overrides: Partial<ChatMessage> = {}): ChatMessage => ({
  type: 'user',
  content: 'Retry this prompt',
  timestamp: '2026-08-21T10:00:00.000Z',
  ...overrides,
});

beforeEach(() => {
  localStorage.clear();
  resetChatDrafts();
  sendFrames.length = 0;
  addedMessages.length = 0;
});

test('an anchored turn is resent as a replacement through the edit path', () => {
  const view = renderComposer({ id: 'session-a' });
  act(() => { view.result.current.handleResendMessage(userTurn({ transcriptAnchorId: 'anchor-1' }), 'error'); });

  assert.equal(sendFrames.length, 1);
  const frame = sendFrames[0] as { type: string; anchorId?: string; content: string };
  assert.equal(frame.type, 'chat.edit-send');
  assert.equal(frame.anchorId, 'anchor-1');
  assert.equal(frame.content, 'Retry this prompt');

  assert.equal(addedMessages.length, 1);
  assert.equal(addedMessages[0]?.replacesAnchorId, 'anchor-1');
});

test('a turn without an anchor on a provider without editing is appended', () => {
  const view = renderComposer({ id: 'session-a' });
  act(() => { view.result.current.handleResendMessage(userTurn(), 'interrupted'); });

  const frame = sendFrames[0] as { type: string; anchorId?: string };
  assert.equal(frame.type, 'chat.send');
  assert.equal(frame.anchorId, undefined);
  assert.equal(addedMessages.length, 1);
  assert.equal(addedMessages[0]?.replacesAnchorId, undefined);
});

test('a refused send is re-dispatched without painting a duplicate echo', () => {
  const view = renderComposer({ id: 'session-a' });
  act(() => { view.result.current.handleResendMessage(userTurn(), 'send_failed' satisfies RunFailure); });

  assert.equal(sendFrames.length, 1);
  assert.equal((sendFrames[0] as { type: string }).type, 'chat.send');
  assert.equal(addedMessages.length, 0);
});
