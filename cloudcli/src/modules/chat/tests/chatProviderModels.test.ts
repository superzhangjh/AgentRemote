import assert from 'node:assert/strict';

import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, test, vi } from 'vitest';

import { resetUserPreferences, writeUserPreference } from '@/shared/userSettings';

/**
 * The four per-provider default models used to be four useState slots with four
 * copy-pasted reconciliation effects and a four-branch setter. They are now one
 * Record with one loop. These tests pin the behaviour that has to survive that:
 * each provider keeps its own model, under its own storage key, and choosing a
 * model persists it.
 */

const okJson = (data: unknown) => Promise.resolve({
  ok: true,
  json: async () => data,
});

vi.mock('@/shared/api', () => ({
  api: {
    // The preference store PATCHes through api.user; it is stubbed rather than
    // exercised here, which keeps these tests about the model record.
    user: {
      preferences: () => okJson({ success: true, preferences: {} }),
      savePreferences: () => okJson({ success: true, preferences: {} }),
    },
    providers: {
      models: () => okJson({ success: true, data: null }),
      capabilities: () => okJson({ success: true, data: null }),
      sessionActiveModel: () => okJson({ success: true, data: null }),
      setSessionActiveModel: () => okJson({ success: true, data: null }),
      setSessionActiveEffort: () => okJson({ success: true, data: null }),
      createModel: () => okJson({ success: true, data: null }),
      updateModel: () => okJson({ success: true, data: null }),
      removeModel: () => okJson({ success: true, data: null }),
    },
  },
}));

const renderProviderState = async () => {
  const { useChatProviderState } = await import(
    '@/modules/chat/hooks/useChatProviderState'
  );
  return renderHook(() =>
    useChatProviderState({ selectedSession: null, selectedProject: null }),
  );
};

beforeEach(() => {
  localStorage.clear();
  // The preference store is a module-level singleton, so its in-memory copy
  // outlives localStorage.clear() and would leak one test's writes into the next.
  resetUserPreferences();
});

afterEach(() => {
  vi.resetModules();
});

test('each provider gets its own model from its own storage key', async () => {
  localStorage.setItem('claude-model', 'claude-stored');
  localStorage.setItem('cursor-model', 'cursor-stored');
  localStorage.setItem('codex-model', 'codex-stored');
  localStorage.setItem('opencode-model', 'opencode-stored');

  const { result } = await renderProviderState();

  await waitFor(() => {
    assert.equal(result.current.providerModels.claude, 'claude-stored');
  });
  assert.equal(result.current.providerModels.cursor, 'cursor-stored');
  assert.equal(result.current.providerModels.codex, 'codex-stored');
  assert.equal(result.current.providerModels.opencode, 'opencode-stored');
});

test('a provider with no stored model falls back to its own default, not another provider’s', async () => {
  const { result } = await renderProviderState();

  await waitFor(() => {
    assert.ok(result.current.providerModels.claude);
  });

  const models = result.current.providerModels;
  assert.equal(
    new Set(Object.values(models)).size,
    Object.keys(models).length,
    'each provider must have a distinct default model',
  );
});

test('choosing a model persists it under that provider’s key only', async () => {
  const { result } = await renderProviderState();
  await waitFor(() => {
    assert.ok(result.current.providerModels.codex);
  });
  const claudeBefore = result.current.providerModels.claude;

  act(() => {
    result.current.setStoredProviderModel('codex', 'codex-chosen');
  });

  assert.equal(result.current.providerModels.codex, 'codex-chosen');
  assert.equal(localStorage.getItem('codex-model'), 'codex-chosen');
  assert.equal(
    result.current.providerModels.claude,
    claudeBefore,
    'setting one provider must not disturb another',
  );
  assert.equal(localStorage.getItem('claude-model'), null);
});

test('an Antigravity display-name selection migrates to its CLI ID without switching models', async () => {
  localStorage.setItem('antigravity-model', 'Gemini 3.8 Flash (Low)');
  const { api } = await import('@/shared/api');
  vi.spyOn(api.providers, 'models').mockImplementation(async (provider) => await okJson({
    success: true,
    data: provider === 'antigravity' ? { models: {
      OPTIONS: [
        { value: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)' },
        { value: 'gemini-3.8-flash-low', label: 'Gemini 3.8 Flash (Low)' },
      ],
      DEFAULT: 'gemini-4-neon-high',
    } } : null,
  }) as Response);

  const { result } = await renderProviderState();
  await waitFor(() => {
    assert.equal(result.current.providerModels.antigravity, 'gemini-3.8-flash-low');
  });
  assert.equal(localStorage.getItem('antigravity-model'), 'gemini-3.8-flash-low');
});

test('setting the same model twice keeps the record identity stable', async () => {
  const { result } = await renderProviderState();
  await waitFor(() => {
    assert.ok(result.current.providerModels.claude);
  });

  act(() => {
    result.current.setStoredProviderModel('claude', 'pinned');
  });
  const afterFirst = result.current.providerModels;

  act(() => {
    result.current.setStoredProviderModel('claude', 'pinned');
  });

  assert.equal(
    result.current.providerModels,
    afterFirst,
    'a no-op write must not allocate a new record and wake consumers',
  );
});

test('the active provider’s model is what currentProviderModel reports', async () => {
  // The provider selection is a stored preference; the per-provider model is
  // still a plain localStorage key.
  writeUserPreference('selectedProvider', 'cursor');
  localStorage.setItem('cursor-model', 'cursor-active');

  const { result } = await renderProviderState();

  await waitFor(() => {
    assert.equal(result.current.provider, 'cursor');
  });
  assert.equal(result.current.currentProviderModel, 'cursor-active');
});

test('an existing OpenCode session never inherits a Zen default before its Go model resolves', async () => {
  localStorage.setItem('opencode-model', 'opencode/deepseek-v4.1-flash');
  const { api } = await import('@/shared/api');
  let resolve!: (response: Awaited<ReturnType<typeof api.providers.sessionActiveModel>>) => void;
  vi.spyOn(api.providers, 'sessionActiveModel').mockImplementationOnce(() => new Promise((done) => { resolve = done; }));
  const { useChatProviderState } = await import('@/modules/chat/hooks/useChatProviderState');
  const { result } = renderHook(() => useChatProviderState({
    selectedSession: { id: 'desktop-go', __provider: 'opencode' }, selectedProject: null,
  }));
  await waitFor(() => assert.equal(result.current.provider, 'opencode'));
  assert.equal(result.current.currentProviderModel, '');
  await act(async () => resolve(await okJson({ success: true, data: {
    model: 'opencode-go/deepseek-v4.1-flash', source: 'session',
  } }) as Awaited<ReturnType<typeof api.providers.sessionActiveModel>>));
  await waitFor(() => assert.equal(result.current.currentProviderModel, 'opencode-go/deepseek-v4.1-flash'));
});

test('an unavailable OpenCode session model preserves native selection instead of the local default', async () => {
  localStorage.setItem('opencode-model', 'opencode/deepseek-v4.1-flash');
  const { useChatProviderState } = await import('@/modules/chat/hooks/useChatProviderState');
  const { result } = renderHook(() => useChatProviderState({
    selectedSession: { id: 'desktop-unknown', __provider: 'opencode' }, selectedProject: null,
  }));
  await waitFor(() => assert.equal(result.current.provider, 'opencode'));
  assert.equal(result.current.currentProviderModel, '');
});
