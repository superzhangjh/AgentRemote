import { useCallback, useEffect, useRef, useState } from 'react';

import { api, readApiJson } from '@/shared/api';
import { useWebSocket } from '@/shared/context/WebSocketContext';
import type { CredentialProfile, Project, TaskApproval, TaskCostView, TaskDefaultAgent, TaskHistoryView, TaskView } from '@/shared/types';

/** Used by AgentOfficeRoute to keep server snapshots authoritative across parallel executions. */
export function useAgentOffice(taskId: string | undefined, archive: boolean) {
  // Project identities are shared by list filtering and the new-task form.
  const [projects, setProjects] = useState<Project[]>([]);
  // Masked API profile metadata resolves the actual brand for role and execution identities.
  const [credentials, setCredentials] = useState<CredentialProfile[]>([]);
  // Global office default execution settings
  const [defaultAgent, setDefaultAgent] = useState<TaskDefaultAgent | null>(null);
  // Task cards are one per task, never one per worker execution.
  const [tasks, setTasks] = useState<TaskView[]>([]);
  // The opened task keeps its latest loaded snapshot when connectivity fails.
  const [task, setTask] = useState<TaskView | null>(null);
  // History retains original execution authors across provider switches.
  const [history, setHistory] = useState<TaskHistoryView>({ messages: [], errors: [] });
  // Transcript reads can finish after the task snapshot, so empty history needs its own loading state.
  const [historyLoading, setHistoryLoading] = useState(Boolean(taskId && taskId !== 'new'));
  // Approvals must stay attached to their originating execution and run.
  const [approvals, setApprovals] = useState<TaskApproval[]>([]);
  // Externally owned runs require approval in the client that started them.
  const [externalExecutions, setExternalExecutions] = useState<string[]>([]);
  // Initial loading differs from a failed refresh so loaded data remains readable.
  const [loading, setLoading] = useState(true);
  // A failed snapshot refresh disables mutations until a successful reconnection.
  const [connectionError, setConnectionError] = useState<string | null>(null);
  // User actions expose their own errors without treating validation as a disconnect.
  const [actionError, setActionError] = useState<string | null>(null);
  // One pending user action prevents accidental repeated mutations.
  const [busy, setBusy] = useState(false);
  // Confirmed action results tell users about async starts rather than premature completion.
  const [notice, setNotice] = useState<string | null>(null);
  // This timestamp labels actual last synchronization, rather than invented activity.
  const [syncedAt, setSyncedAt] = useState<string | null>(null);
  const generation = useRef(0);
  const refreshing = useRef(new Map<string, number>());
  const actionLock = useRef(false);
  // Sessions of the open task; the live-usage push is filtered to these.
  const executionSessionIds = useRef<Set<string>>(new Set());
  // Coalesces a burst of usage pushes into one cost refresh.
  const pendingCostRefresh = useRef<number | null>(null);
  // One shared chat socket; the office listens for live token usage on it.
  const { subscribe } = useWebSocket();

  const refresh = useCallback(async (snapshotOnly = false) => {
    const captured = generation.current;
    // Each endpoint owns its in-flight read: a slow transcript must not freeze live status or stop controls.
    const read = async <T,>(lane: string, request: () => Promise<T>, accept: (result: T) => void, fail: (error: unknown) => void) => {
      if (refreshing.current.get(lane) === captured) return;
      refreshing.current.set(lane, captured);
      try {
        const result = await request();
        if (captured === generation.current) accept(result);
      } catch (error) {
        if (captured === generation.current) fail(error);
      } finally {
        if (refreshing.current.get(lane) === captured) refreshing.current.delete(lane);
      }
    };
    const snapshotFailed = (error: unknown) => { setConnectionError(error instanceof Error ? error.message : String(error)); setLoading(false); };
    const snapshotLoaded = () => { setConnectionError(null); setSyncedAt(new Date().toISOString()); setLoading(false); };
    const credentialRead = read('credentials', () => api.providers.credentialProfiles().then(readApiJson<{ data: CredentialProfile[] }>), (result) => setCredentials(result.data), () => { /* Keep known profile brands when catalog refresh fails. */ });
    const defaultAgentRead = read('defaultAgent', () => api.tasks.defaultAgent().then(readApiJson<{ data: TaskDefaultAgent }>), (result) => setDefaultAgent(result.data), () => { /* Keep previous default settings on failure */ });
    if (taskId && taskId !== 'new') {
      const reads = [
        read('task', () => api.tasks.detail(taskId).then(readApiJson<{ data: TaskView }>), (result) => { setTask(result.data); snapshotLoaded(); }, snapshotFailed),
        read('history', () => api.tasks.history(taskId).then(readApiJson<{ data: TaskHistoryView }>), (result) => {
          const incoming = result.data;
          // Partial provider failures must not erase messages already fetched from that execution.
          setHistory((previous) => {
            const failed = new Set(incoming.errors.map((entry) => entry.executionId));
            const rows = [...previous.messages.filter((entry) => failed.has(entry.executionId)), ...incoming.messages];
            const unique = new Map(rows.map((entry) => [`${entry.executionId}:${entry.id}`, entry]));
            return { messages: [...unique.values()].sort((a, b) => a.timestamp.localeCompare(b.timestamp)), errors: incoming.errors };
          });
          setHistoryLoading(false);
        }, (error) => {
          setHistory((previous) => ({ ...previous, errors: [{ executionId: 'office-history', message: error instanceof Error ? error.message : String(error) }] }));
          setHistoryLoading(false);
        }),
        read('approvals', () => api.tasks.approvals(taskId).then(readApiJson<{ data: { approvals: TaskApproval[]; externalExecutions: string[] } }>), (result) => {
          setApprovals(result.data.approvals);
          setExternalExecutions(result.data.externalExecutions);
        }, snapshotFailed),
        credentialRead,
      ];
      // Accepted mutations need fresh status; transcript reads continue without holding the action lock.
      if (snapshotOnly) { void Promise.all(reads.slice(1)); await reads[0]; } else await Promise.all(reads);
    } else {
      void credentialRead;
      await read('list', async () => Promise.all([
        api.tasks.list({ status: archive ? 'archived' : 'active' }).then(readApiJson<{ data: TaskView[] }>),
        api.projects().then(readApiJson<Project[] | { projects?: Project[]; data?: { projects?: Project[] } }>),
      ]), (results) => {
        setTasks(results[0].data);
        const projectResult = results[1];
        setProjects(Array.isArray(projectResult) ? projectResult : projectResult.projects ?? projectResult.data?.projects ?? []);
        snapshotLoaded();
      }, snapshotFailed);
    }
  }, [taskId, archive]);

  /** Refreshes only the task cost, the cheap endpoint the live usage push targets. */
  const refreshLiveCost = useCallback(() => {
    if (!taskId || taskId === 'new') return;
    void api.tasks.cost(taskId).then(readApiJson<{ data: TaskCostView }>).then((result) => {
      setTask((current) => (current ? { ...current, cost: result.data } : current));
    }).catch(() => { /* keep the last known cost when the refresh fails */ });
  }, [taskId]);

  // Keep the execution-id set in sync with the loaded task so pushes for other
  // sessions (other tasks, other windows) are ignored.
  useEffect(() => {
    executionSessionIds.current = new Set([
      ...(task?.executions.map((execution) => execution.sessionId) ?? []),
      ...(task?.workItems.map((item) => item.assigneeSessionId).filter((id): id is string => Boolean(id)) ?? []),
    ]);
  }, [task]);

  // Live token usage streams as a run works; refresh the cost ~immediately
  // instead of waiting for the next 3s poll.
  useEffect(() => {
    if (!taskId || taskId === 'new') return undefined;
    const unsubscribe = subscribe((event) => {
      if (event.kind !== 'token_usage' || typeof event.sessionId !== 'string' || !executionSessionIds.current.has(event.sessionId)) return;
      if (pendingCostRefresh.current !== null) return;
      pendingCostRefresh.current = window.setTimeout(() => { pendingCostRefresh.current = null; refreshLiveCost(); }, 300);
    });
    return () => {
      unsubscribe();
      if (pendingCostRefresh.current !== null) { window.clearTimeout(pendingCostRefresh.current); pendingCostRefresh.current = null; }
    };
  }, [taskId, subscribe, refreshLiveCost]);

  useEffect(() => {
    generation.current += 1;
    // Reset only on route changes; ordinary failed refreshes preserve loaded data.
    setTask(null);
    setHistory({ messages: [], errors: [] });
    setHistoryLoading(Boolean(taskId && taskId !== 'new'));
    setApprovals([]);
    setExternalExecutions([]);
    setLoading(true);
    setActionError(null);
    setNotice(null);
    const tick = () => { if (!document.hidden) void refresh(); };
    void refresh();
    const interval = window.setInterval(tick, taskId && taskId !== 'new' ? 3000 : 10000);
    document.addEventListener('visibilitychange', tick);
    window.addEventListener('online', tick);
    return () => {
      generation.current += 1;
      window.clearInterval(interval);
      document.removeEventListener('visibilitychange', tick);
      window.removeEventListener('online', tick);
    };
  }, [refresh, taskId]);

  useEffect(() => {
    if (!taskId || taskId === 'new') return;
    let cancelled = false;
    void api.projects().then(readApiJson<Project[]>).then((result) => {
      if (!cancelled && Array.isArray(result)) setProjects(result);
    }).catch(() => { /* Task history stays usable if project discovery is temporarily unavailable. */ });
    return () => { cancelled = true; };
  }, [taskId]);

  const act = useCallback(async (request: () => Promise<Response>, success?: string | (() => string)): Promise<boolean> => {
    if (actionLock.current || connectionError) return false;
    actionLock.current = true;
    setBusy(true);
    setActionError(null);
    setNotice(null);
    try {
      await readApiJson(await request());
      if (success) setNotice(typeof success === 'function' ? success() : success);
      await refresh(true);
      return true;
    } catch (error) {
      setActionError(error instanceof Error ? error.message : String(error));
      return false;
    } finally {
      actionLock.current = false;
      setBusy(false);
    }
  }, [connectionError, refresh]);

  return { projects, credentials, defaultAgent, tasks, task, history, historyLoading, approvals, externalExecutions, loading, connectionError, actionError, busy, notice, syncedAt, refresh, act };
}
