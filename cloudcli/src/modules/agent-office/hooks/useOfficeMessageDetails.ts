import { useEffect, useMemo, useRef } from 'react';
import type { HTMLAttributes } from 'react';

import { agentKindFor } from '@/modules/agent-office/modals/AgentIcon';
import { roleDisplayName } from '@/shared/utils';
import type { CredentialProfile, TaskHistoryMessage, TaskRoleTemplate, TaskView } from '@/shared/types';

/** One '@role' target resolved from a task's roles and work items, used to badge a mention. */
type MentionTarget = {
  label: string;
  animalId?: string | null;
  role?: TaskRoleTemplate;
  agent: ReturnType<typeof agentKindFor>;
  workItemId: string | null;
};

type DelegationItem = {
  roleName: string;
  target?: MentionTarget;
  duty: string;
}

type DelegationPlan = {
  intro: string;
  items: DelegationItem[];
  outro: string;
}

function parseDelegationPlan(content: string, targets: Map<string, MentionTarget>): DelegationPlan | null {
  if (!content || !content.includes('@')) return null;

  const blockRegex = /(?:^|\n+)\s*[-*•]?\s*@([^\s:：\n]+)(?:\s*(?:负责|职责|工作|任务))?\s*[:：\n]\s*([\s\S]*?)(?=(?:\n+\s*[-*•]?\s*@[^\s:：\n]+(?:\s*(?:负责|职责|工作|任务))?\s*[:：\n])|$)/g;

  const matches = [...content.matchAll(blockRegex)];
  if (matches.length < 2) return null;

  const firstIndex = matches[0].index ?? 0;
  const intro = content.slice(0, firstIndex).trim();

  const items: DelegationItem[] = [];
  let lastIndex = firstIndex;

  for (const m of matches) {
    const roleName = m[1];
    let duty = m[2].trim();
    duty = duty.replace(/^(?:负责[：:]|职责[：:]|工作[：:]|任务[：:])\s*/, '');
    items.push({
      roleName,
      target: targets.get(roleName),
      duty,
    });
    lastIndex = (m.index ?? 0) + m[0].length;
  }

  const outro = content.slice(lastIndex).trim();
  return { intro, items, outro };
}

/**
 * Splits message text into plain and '@role' segments. Longer labels match first
 * so a nickname never shields a longer name.
 */
function splitMentionSegments(text: string, targets: Map<string, MentionTarget>): Array<{ type: 'text' | 'mention'; value: string; target?: MentionTarget }> {
  const labels = [...targets.keys()].filter(Boolean).sort((left, right) => right.length - left.length);
  if (!labels.length || !text.includes('@')) return [{ type: 'text', value: text }];
  const pattern = new RegExp(`@(${labels.map((label) => label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})`, 'g');
  const segments: Array<{ type: 'text' | 'mention'; value: string; target?: MentionTarget }> = [];
  let last = 0;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(text))) {
    if (match.index > last) segments.push({ type: 'text', value: text.slice(last, match.index) });
    segments.push({ type: 'mention', value: `@${match[1]}`, target: targets.get(match[1]) });
    last = match.index + match[0].length;
  }
  if (last < text.length) segments.push({ type: 'text', value: text.slice(last) });
  return segments.length ? segments : [{ type: 'text', value: text }];
}

/** Used by both office message renderers to preserve historical identities, role mentions and delegation parsing. */
export function useOfficeMessageDetails(entry: TaskHistoryMessage, task: TaskView, credentials: CredentialProfile[]) {
  const author = task.selectedRoles?.find((role) => role.roleId === entry.authorRoleId) ?? (entry.authorRoleId ? undefined : task.selectedRoles?.find((role) => role.name === entry.authorName));
  const worker = task.workItems.find((item) => item.workItemId === entry.workItemId || item.assigneeSessionId === entry.executionId || Boolean(entry.authorRoleId && item.roleId === entry.authorRoleId));
  const execution = task.executions.find((candidate) => candidate.sessionId === entry.executionId);
  const isUser = entry.role === 'user';
  const note = entry.authorNote ?? author?.note;
  const brand = agentKindFor({ provider: entry.provider, credentialKind: entry.credentialKind, credentialId: execution?.credentialId, credentials });
  const content = entry.content ?? entry.text ?? '';
  // Every role a message can name with '@', keyed by the label the composer inserts.
  const mentionTargets = useMemo(() => {
    const targets = new Map<string, MentionTarget>();
    for (const role of task.selectedRoles ?? []) {
      const label = roleDisplayName(role, role.name);
      if (label) targets.set(label, { label, animalId: role.animalId, role, agent: agentKindFor({ provider: role.provider, credentialId: role.credentialId, credentials }), workItemId: null });
    }
    for (const item of task.workItems) {
      const owner = task.selectedRoles?.find((role) => item.roleId ? role.roleId === item.roleId : role.kind === 'worker' && role.name === item.title);
      const label = roleDisplayName(owner, item.title);
      if (label && !targets.has(label)) targets.set(label, { label, animalId: owner?.animalId ?? 'cat', role: owner, agent: agentKindFor({ provider: item.provider ?? task.provider, credentialId: item.credentialId, credentials }), workItemId: item.workItemId });
    }
    return targets;
  }, [task, credentials]);
  // Only the original execution can fill missing legacy metadata; role defaults may have changed since this reply.
  const model = entry.model !== undefined ? entry.model : execution?.model;
  const effort = entry.effort !== undefined ? entry.effort : execution?.effort;
  const fastMode = entry.fastMode !== undefined ? entry.fastMode : execution?.fastMode;

  const isBoss = !isUser && (author?.kind === 'boss' || entry.authorRoleId === 'role-boss' || entry.authorName === 'Boss' || worker?.roleId === 'role-boss' || entry.roleInTask === 'main');
  const animal = entry.authorAnimalId ?? author?.animalId ?? (isBoss ? 'lion' : 'cat');

  const roleKind = isUser ? 'user' : isBoss ? 'boss' : 'worker';
  const roleKindLabel = isBoss ? '统筹' : '协作成员';

  const delegationPlan = useMemo(() => isBoss ? parseDelegationPlan(content, mentionTargets) : null, [content, mentionTargets, isBoss]);

  return { author, worker, isUser, note, brand, content, mentionTargets, model, effort, fastMode, animal, roleKind, roleKindLabel, delegationPlan, splitText: (text: string) => splitMentionSegments(text, mentionTargets) };
}

/** Used by both office message renderers so touch, context-menu and keyboard replies select the same source message. */
export function useOfficeMessageReply(entry: TaskHistoryMessage, onReply?: (entry: TaskHistoryMessage) => void): HTMLAttributes<HTMLDivElement> {
  // A press stays pending only while the pointer is still; scrolling must never choose a reply.
  const press = useRef<{ timer: ReturnType<typeof setTimeout> | null; x: number; y: number; triggered: boolean }>({ timer: null, x: 0, y: 0, triggered: false });
  const cancelPress = () => { if (press.current.timer) clearTimeout(press.current.timer); press.current.timer = null; };
  useEffect(() => {
    const cancel = () => { if (press.current.timer) clearTimeout(press.current.timer); press.current.timer = null; };
    document.addEventListener('scroll', cancel, true);
    return () => { cancel(); document.removeEventListener('scroll', cancel, true); };
  }, []);
  return {
    tabIndex: onReply ? 0 : undefined,
    title: onReply ? '长按回复' : undefined,
    onKeyDown(event) {
      if (onReply && event.target === event.currentTarget && (event.key === 'ContextMenu' || event.key === 'F10' && event.shiftKey)) { event.preventDefault(); onReply(entry); }
    },
    onPointerDown(event) {
      cancelPress(); press.current.triggered = false;
      if (!onReply || event.button > 0 || (event.target as Element).closest('a, button, input, textarea, select, summary')) return;
      press.current.x = event.clientX; press.current.y = event.clientY;
      press.current.timer = setTimeout(() => { press.current.timer = null; press.current.triggered = true; onReply(entry); }, 500);
    },
    onPointerMove(event) { if (Math.hypot(event.clientX - press.current.x, event.clientY - press.current.y) > 10) cancelPress(); },
    onPointerUp: cancelPress,
    onPointerCancel: cancelPress,
    onPointerLeave: cancelPress,
    onContextMenu(event) {
      if (onReply && !(event.target as Element).closest('a, button, input, textarea, select, summary')) { event.preventDefault(); cancelPress(); if (!press.current.triggered) onReply(entry); }
    },
    onClickCapture(event) { if (press.current.triggered) { event.preventDefault(); event.stopPropagation(); } },
  };
}

