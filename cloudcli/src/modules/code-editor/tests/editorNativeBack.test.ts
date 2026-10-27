import assert from 'node:assert/strict';

import { act, renderHook } from '@testing-library/react';
import { test, vi } from 'vitest';

import { useEditorSidebar } from '@/modules/code-editor/hooks/useEditorSidebar';
import { registerNativeBackHandler } from '@/shared/utils';

test('mobile back closes the file editor before returning to the workspace', () => {
  const workspace = vi.fn(() => true);
  const unregister = registerNativeBackHandler(workspace);
  const { result, unmount } = renderHook(() => useEditorSidebar({ selectedProject: null, isMobile: true }));
  act(() => result.current.handleFileOpen('/repo/source.ts'));
  assert.equal(result.current.editingFile?.name, 'source.ts');
  const back = () => (window as unknown as { AgentRemoteBackBridge: { handleBack: () => boolean } }).AgentRemoteBackBridge.handleBack();
  act(() => assert.equal(back(), true));
  assert.equal(result.current.editingFile, null);
  assert.equal(result.current.editorExpanded, false);
  assert.equal(workspace.mock.calls.length, 0);
  act(() => assert.equal(back(), true));
  assert.equal(workspace.mock.calls.length, 1);
  unmount();
  unregister();
});
