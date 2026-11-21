import assert from 'node:assert/strict';

import { render } from '@testing-library/react';
import React from 'react';
import { test } from 'vitest';

import type { Project, SessionWithProvider } from '@/shared/types';
import SidebarSessionItem from '@/modules/sidebar/SidebarSessionItem';

/**
 * A finished session whose provider transcript is gone still lists, but it must
 * be visually distinct from a readable one so the user knows opening it will
 * show nothing. The marker is the contract these assertions pin.
 */
const PROJECT = {
  projectId: 'project-1',
  displayName: 'Project',
  fullPath: '/tmp/project',
  sessions: [],
} as unknown as Project;

const t = ((key: string) => key) as never;
const noop = () => {};

const renderRow = (transcriptMissing: boolean) => {
  const session = {
    id: 'session-1',
    summary: 'A session',
    lastActivity: '2026-08-21T10:00:00.000Z',
    __provider: 'opencode',
    transcriptMissing,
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

  // Every row also carries its agent's logo, which is an image too; the
  // missing-history marker is the one with the tooltip label.
  return container.querySelector('[role="img"][aria-label="tooltips.missingTranscriptIndicator"]');
};

test('a session whose transcript is gone shows the missing-history marker', () => {
  const marker = renderRow(true);
  assert.ok(marker, 'the marker is rendered');
  assert.equal(marker.getAttribute('aria-label'), 'tooltips.missingTranscriptIndicator');
});

test('a readable session shows no missing-history marker', () => {
  assert.equal(renderRow(false), null);
});
