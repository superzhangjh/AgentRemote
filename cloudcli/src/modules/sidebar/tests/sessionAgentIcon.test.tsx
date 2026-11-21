import assert from 'node:assert/strict';

import { render } from '@testing-library/react';
import React from 'react';
import { test } from 'vitest';

import type { Project, SessionWithProvider } from '@/shared/types';
import SidebarSessionItem from '@/modules/sidebar/SidebarSessionItem';

/**
 * A project's session list mixes agents, because sessions are grouped by project
 * rather than by provider. Each row therefore has to name its own agent — the
 * logo badge is that contract.
 */
const PROJECT = {
  projectId: 'project-1',
  displayName: 'Project',
  fullPath: '/tmp/project',
  sessions: [],
} as unknown as Project;

const t = ((key: string) => key) as never;
const noop = () => {};

const renderRow = (provider: string) => {
  const session = {
    id: 'session-1',
    summary: 'A session',
    lastActivity: '2026-08-21T10:00:00.000Z',
    __provider: provider,
  } as unknown as SessionWithProvider;

  const { container } = render(
    React.createElement(SidebarSessionItem, {
      project: PROJECT,
      session,
      selectedSession: null,
      isProcessing: false,
      needsAttention: false,
      isAwaitingInput: false,
      currentTime: new Date('2026-08-21T10:00:00.000Z'),
      isEditing: false,
      renameDraft: '',
      onRenameDraftChange: noop,
      onStartEditingSession: noop,
      onCancelEditingSession: noop,
      onSaveEditingSession: noop,
      onProjectSelect: noop,
      onSessionSelect: noop,
      onDeleteSession: noop,
      t,
    }),
  );

  return container;
};

test('a session row shows the icon of the agent it belongs to', () => {
  const container = renderRow('opencode');

  assert.ok(
    container.querySelector('[title="OpenCode"]'),
    'the row carries the provider logo with its agent name',
  );
});

test('the icon follows the session provider rather than a fixed default', () => {
  const container = renderRow('codex');

  assert.ok(container.querySelector('[title="Codex"]'));
  assert.equal(container.querySelector('[title="Claude"]'), null);
});
