import assert from 'node:assert/strict';

import { fireEvent, render, screen } from '@testing-library/react';
import { test, vi } from 'vitest';

import type { Project } from '@/shared/types';
import BatchDeleteProjectsDialog from '@/modules/sidebar/modals/BatchDeleteProjectsDialog';

const t = ((key: string) => key) as never;

const project = (id: string, running = false): Project => ({
  projectId: id,
  displayName: `Project ${id}`,
  fullPath: `/tmp/${id}`,
  isStarred: false,
  sessions: running ? [{ id: `${id}-session`, summary: 'Running chat' }] : [],
  sessionMeta: { hasMore: false, total: running ? 1 : 0 },
});

if (typeof globalThis.requestAnimationFrame !== 'function') {
  globalThis.requestAnimationFrame = ((callback: FrameRequestCallback) => {
    callback(0);
    return 0;
  }) as typeof requestAnimationFrame;
}

test('select all skips projects with a running session and archives the rest', () => {
  const onConfirm = vi.fn();
  render(
    <BatchDeleteProjectsDialog
      projects={[project('a'), project('b', true)]}
      activeSessionIds={new Set(['b-session'])}
      onConfirm={onConfirm}
      onCancel={() => {}}
      t={t}
    />,
  );

  const checkboxes = screen.getAllByRole('checkbox') as HTMLInputElement[];
  assert.equal(checkboxes.length, 2);
  assert.equal(checkboxes[1]?.disabled, true);

  fireEvent.click(screen.getByText('batchDeleteProjects.selectAll'));
  fireEvent.click(screen.getByText('batchDeleteProjects.archiveSelected'));

  assert.deepEqual(onConfirm.mock.calls[0], [['a'], false]);
});

test('individual selections are permanently deleted when requested', () => {
  const onConfirm = vi.fn();
  render(
    <BatchDeleteProjectsDialog
      projects={[project('a'), project('c')]}
      activeSessionIds={new Set()}
      onConfirm={onConfirm}
      onCancel={() => {}}
      t={t}
    />,
  );

  fireEvent.click(screen.getAllByRole('checkbox')[1]!);
  fireEvent.click(screen.getByText('batchDeleteProjects.deleteSelected'));

  assert.deepEqual(onConfirm.mock.calls[0], [['c'], true]);
});
