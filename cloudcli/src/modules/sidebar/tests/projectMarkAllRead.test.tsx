import assert from 'node:assert/strict';

import { fireEvent, render, screen } from '@testing-library/react';
import React from 'react';
import { test, vi } from 'vitest';

import type { Project } from '@/shared/types';
import SidebarProjectItem from '@/modules/sidebar/SidebarProjectItem';

/**
 * The project options sheet carries the one-click "mark all read" action. It
 * must call the project-level callback rather than a session-level one, because
 * the server clears every session in the project, not just the visible page.
 */
const PROJECT = {
  projectId: 'project-1',
  displayName: 'Project',
  fullPath: '/tmp/project',
  sessions: [],
} as unknown as Project;

const t = ((key: string) => key) as never;
const noop = () => {};
const NO_SESSION_IDS: ReadonlySet<string> = new Set<string>();

test('the project options sheet offers mark-all-read and forwards the project', () => {
  const onMarkProjectRead = vi.fn();

  render(
    React.createElement(SidebarProjectItem, {
      project: PROJECT,
      selectedProject: null,
      selectedSession: null,
      isExpanded: false,
      isDeleting: false,
      isStarred: false,
      isEditing: false,
      renameDraft: '',
      sessions: [],
      initialSessionsLoaded: true,
      isLoadingMoreSessions: false,
      currentTime: new Date('2026-08-21T10:00:00.000Z'),
      sessionRenameId: null,
      sessionRenameDraft: '',
      tasksEnabled: false,
      mcpServerStatus: null,
      activeSessions: NO_SESSION_IDS,
      attentionSessionIds: NO_SESSION_IDS,
      awaitingInputSessionIds: NO_SESSION_IDS,
      onRenameDraftChange: noop,
      onToggleProject: noop,
      onProjectSelect: noop,
      onToggleStarProject: noop,
      onStartEditingProject: noop,
      onCancelEditingProject: noop,
      onSaveProjectName: noop,
      onDeleteProject: noop,
      onBatchDeleteSessions: noop,
      onSessionSelect: noop,
      onDeleteSession: noop,
      onLoadMoreSessions: noop,
      onNewSession: noop,
      onMarkProjectRead,
      onStartEditingSession: noop,
      onCancelEditingSession: noop,
      onSaveEditingSession: noop,
      t,
    }),
  );

  fireEvent.click(screen.getByLabelText('projects.projectOptions'));
  fireEvent.click(screen.getByText('projects.markAllRead'));

  assert.equal(onMarkProjectRead.mock.calls.length, 1);
  assert.equal(onMarkProjectRead.mock.calls[0][0], PROJECT);
});
