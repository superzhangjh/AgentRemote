import { render, screen } from '@testing-library/react';
import { expect, test } from 'vitest';

import { AgentIcon, agentKindFor } from '@/modules/agent-office/modals/AgentIcon';
import { WebChoicePicker } from '@/modules/agent-office/modals/WebChoicePicker';
import type { CredentialProfile } from '@/shared/types';

const profile: CredentialProfile = { credentialId: 'glm-key', name: 'GLM 测试', kind: 'glm', plan: null, baseUrl: 'https://example.test', models: ['glm-5'], defaultModel: 'glm-5', maskedKey: '***', configured: true, createdAt: '', updatedAt: '', verification: { status: 'unknown', message: null, checkedAt: null } };

test('agentKindFor maps every provider and credential kind, and rejects unknown input', () => {
  expect(agentKindFor({ provider: 'codex' })).toBe('codex');
  expect(agentKindFor({ provider: 'opencode' })).toBe('opencode');
  expect(agentKindFor({ provider: 'claude' })).toBe('claude');
  expect(agentKindFor({ provider: 'cursor' })).toBe('cursor');
  expect(agentKindFor({ credentialKind: 'opencode-go' })).toBe('opencode-go');
  expect(agentKindFor({ credentialKind: 'opencode-zen' })).toBe('opencode-zen');
  expect(agentKindFor({ credentialKind: 'deepseek' })).toBe('deepseek');
  expect(agentKindFor({ credentialKind: 'glm' })).toBe('glm');
  expect(agentKindFor({ credentialKind: 'openai-compatible' })).toBe('openai-compatible');
  // A saved profile kind is more specific than its executing provider and takes precedence.
  expect(agentKindFor({ provider: 'opencode', credentialKind: 'glm' })).toBe('glm');
  expect(agentKindFor({})).toBeNull();
  expect(agentKindFor({ provider: null, credentialKind: null })).toBeNull();
  expect(agentKindFor({ provider: 'mystery', credentialKind: 'nope' })).toBeNull();
});

test('actual profile brand wins over runtime and missing profiles do not impersonate OpenCode', () => {
  expect(agentKindFor({ provider: 'opencode', credentialId: 'glm-key', credentials: [profile] })).toBe('glm');
  expect(agentKindFor({ provider: 'opencode', credentialId: 'deleted-key', credentials: [profile] })).toBe('openai-compatible');
  expect(agentKindFor({ provider: 'opencode', credentialId: 'glm-key', credentialKind: 'deepseek', credentials: [profile] })).toBe('deepseek');
  expect(agentKindFor({ provider: 'opencode', credentialId: null, credentials: [profile] })).toBe('opencode');
});

test('AgentIcon renders real scalable brand marks and nothing for an unset agent', () => {
  const { container, rerender } = render(<AgentIcon agent="claude" />);
  const icon = container.querySelector('.office-agent-icon');
  const svg = icon?.querySelector('svg');
  expect(svg).toBeTruthy();
  expect(icon?.getAttribute('aria-hidden')).toBe('true');
  expect((icon as HTMLElement).style.width).toBe('18px');
  expect(svg?.getAttribute('shape-rendering')).not.toBe('crispEdges');
  expect(container.querySelector('path')).toBeTruthy();
  rerender(<AgentIcon agent={null} />);
  expect(container.querySelector('svg')).toBeNull();
  rerender(<AgentIcon agent="deepseek" size={12} />);
  expect((container.querySelector('.office-agent-icon') as HTMLElement).style.width).toBe('12px');
  expect(container.querySelector('path')).toBeTruthy();
  rerender(<AgentIcon agent="glm" />);
  expect(container.querySelector('path')?.getAttribute('d')).toContain('M12.105 2');
  rerender(<AgentIcon agent="opencode-go" />);
  expect(container.querySelector('path')?.getAttribute('d')).toBe('M16 6H8v12h8V6zm4 16H4V2h16v20z');
});

test('WebChoicePicker renders the agent icon for a choice that sets agent', () => {
  render(<WebChoicePicker label="执行 Agent" value="codex" onChange={() => {}} options={[
    { value: 'codex', label: 'Codex', agent: 'codex' },
    { value: 'claude', label: 'Claude', agent: 'claude' },
  ]} />);
  // One icon in the collapsed summary plus one per option row.
  expect(screen.getAllByRole('button', { name: /Codex/ }).length).toBeGreaterThan(0);
  expect(document.querySelectorAll('.office-agent-icon svg').length).toBe(3);
});
