import assert from 'node:assert/strict';

import { test } from 'vitest';

import {
  findAccountQuotaWarning,
  findQuotaMessageWarning,
} from '@/modules/chat/utils/quotaWarning';
import type { ChatMessage } from '@/shared/types';

const codexQuota = (usedPercent: number, resetsAt: number | null) => ({
  codex: {
    available: true,
    limits: [{ id: 'codex', name: 'Codex', primary: { usedPercent, resetsAt }, secondary: null }],
  },
  opencode: { connected: false, providers: [], goAccounts: [] },
});

const openCodeQuota = (windows: Array<{ id: string; usedPercent: number; resetsAt: number | null }>) => ({
  codex: { available: false, limits: [] },
  opencode: {
    connected: true,
    providers: ['opencode-go'],
    goAccounts: [{ label: 'OpenCode', status: 'available', windows }],
  },
});

test('flags an exhausted Codex window with its reset time', () => {
  const warning = findAccountQuotaWarning('codex', codexQuota(100, 1_700_000_000));

  assert.equal(warning?.source, 'account');
  assert.equal(warning?.resetsAt, 1_700_000_000_000);
});

test('leaves Codex alone while any quota remains', () => {
  assert.equal(findAccountQuotaWarning('codex', codexQuota(42, 1_700_000_000)), null);
  assert.equal(findAccountQuotaWarning('codex', codexQuota(99, 1_700_000_000)), null);
});

test('leaves an unavailable Codex account alone', () => {
  assert.equal(
    findAccountQuotaWarning('codex', { ...codexQuota(100, 1), codex: { available: false, limits: [] } }),
    null,
  );
});

test('flags an exhausted OpenCode Go window', () => {
  const warning = findAccountQuotaWarning('opencode', openCodeQuota([
    { id: 'rolling', usedPercent: 100, resetsAt: 1_700_000_000 },
  ]));

  assert.equal(warning?.source, 'account');
  assert.equal(warning?.resetsAt, 1_700_000_000_000);
});

test('uses the latest reset when several OpenCode Go windows are exhausted', () => {
  const warning = findAccountQuotaWarning('opencode', openCodeQuota([
    { id: 'rolling', usedPercent: 100, resetsAt: 1_700_000_000 },
    { id: 'weekly', usedPercent: 100, resetsAt: 1_700_100_000 },
  ]));

  assert.equal(warning?.resetsAt, 1_700_100_000_000);
});

test('ignores OpenCode when the Go provider is not connected', () => {
  const data = {
    codex: { available: false, limits: [] },
    opencode: {
      connected: true,
      providers: ['zen'],
      goAccounts: [{ label: 'OpenCode', status: 'available', windows: [{ id: 'rolling', usedPercent: 100, resetsAt: 1 }] }],
    },
  };

  assert.equal(findAccountQuotaWarning('opencode', data), null);
});

test('detects an exhausted Claude usage limit in the final assistant row', () => {
  const messages = [
    { type: 'assistant', content: 'Claude AI usage limit reached|1700000000', timestamp: 'now' },
  ] as ChatMessage[];

  const warning = findQuotaMessageWarning('claude', messages);

  assert.equal(warning?.source, 'message');
  assert.equal(warning?.resetsAt, 1_700_000_000_000);
});

test('does not flag an ordinary assistant reply that mentions quota', () => {
  const messages = [
    { type: 'assistant', content: 'You can check your account quota in Settings.', timestamp: 'now' },
  ] as ChatMessage[];

  assert.equal(findQuotaMessageWarning('claude', messages), null);
});

test('detects quota wording in a terminal provider error row', () => {
  const messages = [
    { type: 'error', content: 'insufficient_quota: your account is out of credits', timestamp: 'now' },
  ] as ChatMessage[];

  assert.notEqual(findQuotaMessageWarning('codex', messages), null);
});

test('detects Antigravity credit exhaustion from its user message or native reason', () => {
  for (const content of [
    'Your AI credits balance is too low to continue.',
    'INSUFFICIENT_G1_CREDITS_BALANCE',
  ]) {
    const warning = findQuotaMessageWarning('antigravity', [
      { type: 'error', content, timestamp: 'now' } as ChatMessage,
    ]);
    assert.equal(warning?.provider, 'antigravity');
    assert.equal(warning?.source, 'message');
    assert.equal(warning?.message, content);
    assert.equal(warning?.resetsAt, null);
    assert.equal(findQuotaMessageWarning('antigravity', [
      { type: 'assistant', content, timestamp: 'now' } as ChatMessage,
    ]), null);
  }
});

test('ignores rows that are not the final message', () => {
  const messages = [
    { type: 'error', content: 'quota exceeded', timestamp: 'now' },
    { type: 'assistant', content: 'Recovered and finished.', timestamp: 'now' },
  ] as ChatMessage[];

  assert.equal(findQuotaMessageWarning('codex', messages), null);
});

test('ignores tool rows because their failure text is command output', () => {
  const messages = [
    { type: 'error', content: 'quota exceeded', toolId: 'tool-1', timestamp: 'now' },
  ] as ChatMessage[];

  assert.equal(findQuotaMessageWarning('codex', messages), null);
});
