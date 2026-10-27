import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { NavigateFunction } from 'react-router-dom';

import { api } from '@/shared/api';
import type { ServerEvent,
  AppTab,
  LLMProvider,
  LoadingProgress,
  Project,
  ProjectSession,
  SessionUpsertedEvent,
  IsSessionProcessing } from '@/shared/types';
import { mergeProjectSelectionMetadata } from '@/modules/project-workspace/utils/projectSelectionMetadata';
import { readCachedProjects, writeCachedProjects } from '@/modules/project-workspace/utils/projectsLocalCache';
import { readSelectedProvider, readSidebarProvider, writeSelectedProvider, writeSidebarProvider } from '@/shared/selectedProvider';
import { subscribeToUserPreferences } from '@/shared/userSettings';
import { registerNativeBackHandler } from '@/shared/utils';

type UseProjectsStateArgs = {
  sessionId?: string;
  sessionProvider?: LLMProvider;
  navigate: NavigateFunction;
  /** Subscription to the unified websocket event stream. */
  subscribe: (listener: (event: ServerEvent) => void) => () => void;
  isMobile: boolean;
  isSessionProcessing: IsSessionProcessing;
};

type FetchProjectsOptions = {
  showLoadingState?: boolean;
};

type RegisterOptimisticSessionArgs = {
  sessionId: string;
  provider: LLMProvider;
  project: Project;
  summary?: string | null;
};

/**
 * Shape of `GET /api/providers/sessions/:sessionId` — the authoritative
 * session → owning-project resolution used when a `/session/<id>` URL points
 * at a session that is not present in the paginated project payloads.
 */
type SessionDetailsApiPayload = {
  data?: {
    sessionId?: string;
    provider?: string;
    summary?: string;
    createdAt?: string | null;
    lastActivity?: string | null;
    project?: {
      projectId?: string;
      path?: string;
      fullPath?: string;
      displayName?: string;
      isStarred?: boolean;
    } | null;
  };
};

type ProjectSessionPage = Pick<Project, 'sessions' | 'sessionMeta'>;

const DEFAULT_PROVIDER: LLMProvider = 'claude';

const serialize = (value: unknown) => JSON.stringify(value ?? null);

const getSessionProvider = (session: ProjectSession): LLMProvider => {
  const provider = session.__provider ?? session.provider;
  return typeof provider === 'string' && provider.trim()
    ? provider as LLMProvider
    : DEFAULT_PROVIDER;
};

const normalizeSessionProvider = (session: ProjectSession): ProjectSession => ({
  ...session,
  __provider: getSessionProvider(session),
});

const projectsHaveChanges = (
  prevProjects: Project[],
  nextProjects: Project[],
): boolean => {
  if (prevProjects.length !== nextProjects.length) {
    return true;
  }

  return nextProjects.some((nextProject, index) => {
    const prevProject = prevProjects[index];
    if (!prevProject) {
      return true;
    }

    return (
      nextProject.projectId !== prevProject.projectId ||
      nextProject.displayName !== prevProject.displayName ||
      nextProject.fullPath !== prevProject.fullPath ||
      Boolean(nextProject.isStarred) !== Boolean(prevProject.isStarred) ||
      serialize(nextProject.sessionMeta) !== serialize(prevProject.sessionMeta) ||
      serialize(nextProject.sessions) !== serialize(prevProject.sessions) ||
      serialize(nextProject.taskmaster) !== serialize(prevProject.taskmaster)
    );
  });
};

const mergeTaskMasterCache = (nextProjects: Project[], previousProjects: Project[]): Project[] => {
  if (previousProjects.length === 0) {
    return nextProjects;
  }

  // Keyed by `projectId` (the DB primary key) so caches stay correct across
  // renames and other mutations that might have changed the display name.
  const previousTaskMasterByProject = new Map(
    previousProjects
      .filter((project) => Boolean(project.taskmaster))
      .map((project) => [project.projectId, project.taskmaster]),
  );

  return nextProjects.map((project) => {
    const cachedTaskMasterInfo = previousTaskMasterByProject.get(project.projectId);
    if (!cachedTaskMasterInfo) {
      return project;
    }

    return {
      ...project,
      taskmaster: cachedTaskMasterInfo,
    };
  });
};

const getProjectSessions = (project: Project): ProjectSession[] => {
  return project.sessions ?? [];
};

const countLoadedProjectSessions = (project: Project): number => getProjectSessions(project).length;

const mergeSessionProviderLists = (baseSessions: ProjectSession[], additionalSessions: ProjectSession[]): ProjectSession[] => {
  const merged = [...baseSessions];
  const seenSessionIds = new Set(baseSessions.map((session) => String(session.id)));

  for (const session of additionalSessions) {
    const sessionId = String(session.id);
    if (seenSessionIds.has(sessionId)) {
      continue;
    }

    merged.push(session);
    seenSessionIds.add(sessionId);
  }

  return merged;
};

const mergeExpandedSessionPages = (previousProjects: Project[], incomingProjects: Project[]): Project[] => {
  if (previousProjects.length === 0) {
    return incomingProjects;
  }

  const previousByProjectId = new Map(previousProjects.map((project) => [project.projectId, project]));

  return incomingProjects.map((incomingProject) => {
    const previousProject = previousByProjectId.get(incomingProject.projectId);
    if (!previousProject) {
      return incomingProject;
    }

    const previousLoadedCount = countLoadedProjectSessions(previousProject);
    const incomingLoadedCount = countLoadedProjectSessions(incomingProject);
    if (previousLoadedCount <= incomingLoadedCount) {
      return incomingProject;
    }

    const mergedProject: Project = {
      ...incomingProject,
      sessions: mergeSessionProviderLists(incomingProject.sessions ?? [], previousProject.sessions ?? []),
    };

    const totalSessions = Number(incomingProject.sessionMeta?.total ?? previousLoadedCount);
    mergedProject.sessionMeta = {
      ...incomingProject.sessionMeta,
      total: totalSessions,
      hasMore: countLoadedProjectSessions(mergedProject) < totalSessions,
    };

    return mergedProject;
  });
};

const mergeProjectSessionPage = (
  existingProject: Project,
  sessionsPage: ProjectSessionPage,
): Project => {
  const mergedProject: Project = {
    ...existingProject,
    sessions: mergeSessionProviderLists(existingProject.sessions ?? [], sessionsPage.sessions ?? []),
  };

  const totalSessions = Number(sessionsPage.sessionMeta?.total ?? existingProject.sessionMeta?.total ?? 0);
  mergedProject.sessionMeta = {
    ...existingProject.sessionMeta,
    ...sessionsPage.sessionMeta,
    total: totalSessions,
    hasMore: countLoadedProjectSessions(mergedProject) < totalSessions,
  };

  return mergedProject;
};

/**
 * Clears the local `hasUnread` flag for one session after the user views it, so
 * the seed effect cannot repaint the green dot from a payload fetched before the
 * read marker was written. Returns the same list when nothing changed to avoid
 * needless re-renders and cache writes.
 */
const clearSessionUnreadFlag = (projects: Project[], sessionId: string): Project[] => {
  let changed = false;
  const next = projects.map((project) => {
    if (!project.sessions?.some((session) => session.id === sessionId && session.hasUnread)) {
      return project;
    }

    changed = true;
    return {
      ...project,
      sessions: project.sessions.map((session) =>
        session.id === sessionId ? { ...session, hasUnread: false } : session),
    };
  });

  return changed ? next : projects;
};

const getSessionAliasIds = (event: SessionUpsertedEvent): Set<string> => {
  const ids = new Set<string>();
  const add = (value: unknown) => {
    if (typeof value !== 'string') {
      return;
    }

    const trimmed = value.trim();
    if (trimmed) {
      ids.add(trimmed);
    }
  };

  add(event.sessionId);
  add(event.providerSessionId);
  add(event.session?.id);

  return ids;
};

/**
 * Upserts one session into a project's normalized session list.
 *
 * Existing rows are updated in place (summary/lastActivity changes from the
 * watcher); new rows are prepended since the watcher only fires for sessions
 * with fresh activity. `sessionMeta.total` grows only on insert.
 */
const upsertSessionIntoProject = (project: Project, event: SessionUpsertedEvent): Project => {
  const sessions = project.sessions ?? [];
  const aliasIds = getSessionAliasIds(event);
  const normalizedSession: ProjectSession = {
    ...event.session,
    id: event.sessionId,
    __provider: event.provider,
  };
  const existingIndex = sessions.findIndex((session) => aliasIds.has(String(session.id)));

  let nextSessions: ProjectSession[];
  let inserted = false;
  if (existingIndex >= 0) {
    let changed = false;
    nextSessions = [];

    for (const [index, session] of sessions.entries()) {
      if (index === existingIndex) {
        const updated = { ...session, ...normalizedSession };
        // Never let a later upsert that carries an empty summary blank out a
        // title we already have. Fresh sessions momentarily broadcast an empty
        // custom_name before the disk indexer fills it in, which would
        // otherwise flash the row back to the "New session" placeholder.
        if (!normalizedSession.summary?.trim() && session.summary?.trim()) {
          updated.summary = session.summary;
        }
        if (serialize(session) !== serialize(updated)) {
          changed = true;
        }
        nextSessions.push(updated);
        continue;
      }

      if (aliasIds.has(String(session.id))) {
        changed = true;
        continue;
      }

      nextSessions.push(session);
    }

    if (!changed) {
      return project;
    }
  } else {
    nextSessions = [normalizedSession, ...sessions];
    inserted = true;
  }

  const next: Project = { ...project, sessions: nextSessions };
  if (inserted) {
    const total = Number(project.sessionMeta?.total ?? 0) + 1;
    next.sessionMeta = {
      ...project.sessionMeta,
      total,
      hasMore: countLoadedProjectSessions(next) < total,
    };
  }

  return next;
};

const projectFromRegistration = (project: Project): Project => ({
  projectId: project.projectId,
  path: project.path || project.fullPath,
  fullPath: project.fullPath || project.path || '',
  displayName: project.displayName,
  isStarred: project.isStarred,
  sessions: project.sessions ?? [],
  sessionMeta: project.sessionMeta ?? { hasMore: false, total: countLoadedProjectSessions(project) },
  taskmaster: project.taskmaster,
});

const removeSessionFromProject = (project: Project, sessionIdToDelete: string): Project => {
  const sessions = project.sessions ?? [];
  const nextSessions = sessions.filter((session) => session.id !== sessionIdToDelete);
  if (nextSessions.length === sessions.length) {
    return project;
  }

  const updatedProject: Project = {
    ...project,
    sessions: nextSessions,
  };

  const totalSessions = Math.max(0, Number(project.sessionMeta?.total ?? 0) - 1);
  updatedProject.sessionMeta = {
    ...project.sessionMeta,
    total: totalSessions,
    hasMore: countLoadedProjectSessions(updatedProject) < totalSessions,
  };

  return updatedProject;
};

const VALID_TABS: Set<string> = new Set(['chat', 'files', 'shell', 'git', 'tasks', 'browser']);

const isValidTab = (tab: string): tab is AppTab => {
  return VALID_TABS.has(tab) || tab.startsWith('plugin:');
};

const readPersistedTab = (): AppTab => {
  try {
    const stored = localStorage.getItem('activeTab');
    if (stored && isValidTab(stored)) {
      return stored as AppTab;
    }
  } catch {
    // localStorage unavailable
  }
  return 'chat';
};

/** Used by the project-workspace context to keep projects and the active session in sync. */
export function useProjectsState({
  sessionId,
  sessionProvider,
  navigate,
  subscribe,
  isMobile,
  isSessionProcessing,
}: UseProjectsStateArgs) {
  // Seeded from the localStorage snapshot so a slow connection paints the
  // sidebar immediately; the network fetch below replaces it with fresh data.
  // The list follows the sidebar's own agent filter, not the active chat.
  const [projects, setProjects] = useState<Project[]>(() => readCachedProjects(sessionProvider ?? readSidebarProvider()));
  const [listProvider, setListProvider] = useState(() => sessionProvider ?? readSidebarProvider());
  // The socket listener stays mounted while this changes, so it reads the current provider through this ref.
  const listProviderRef = useRef(listProvider);
  listProviderRef.current = listProvider;
  const fetchedProviderRef = useRef(listProvider);
  const requestedProviderRef = useRef(listProvider);
  // The active chat agent, mirrored so the preference listener can tell a
  // chat-level provider change (follow it in the list) from a sidebar filter
  // change (list only).
  const activeProviderRef = useRef(readSelectedProvider());
  const [selectedProject, setSelectedProject] = useState<Project | null>(null);
  const [selectedSession, setSelectedSession] = useState<ProjectSession | null>(null);
  const [attentionSessionIds, setAttentionSessionIds] = useState<Set<string>>(new Set());
  const [activeTab, setActiveTab] = useState<AppTab>(readPersistedTab);

  useEffect(() => {
    try {
      localStorage.setItem('activeTab', activeTab);
    } catch {
      // Silently ignore storage errors
    }
  }, [activeTab]);

  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [isLoadingProjects, setIsLoadingProjects] = useState(projects.length === 0);
  const [loadingProgress, setLoadingProgress] = useState<LoadingProgress | null>(null);
  const [showSettings, setShowSettings] = useState(false);
  const [settingsInitialTab, setSettingsInitialTab] = useState('quota');
  const [externalMessageUpdate, setExternalMessageUpdate] = useState(0);
  /**
   * `newSessionTrigger` is an explicit, monotonic intent signal for user-driven
   * New Session actions.
   *
   * It exists because `handleNewSession` can be invoked while the app is already in
   * the same visible state (`selectedSession === null`, `activeTab === 'chat'`,
   * route already `/`). In that case, React/router updates are idempotent and no
   * downstream reset logic runs.
   *
   * Usage across the codebase:
   * 1) Produced here in `handleNewSession` via increment (always changes).
   * 2) Returned from this hook and threaded through:
   *    useProjectsState -> ProjectWorkspaceRoute -> WorkspaceMain -> ChatInterface.
   * 3) Consumed in `useChatSessionState` as an effect dependency to forcibly clear
   *    chat-local state (`currentSessionId`, pending draft message, streaming flags,
   *    pending session storage keys, pagination/scroll artifacts).
   *
   * Keeping this signal dedicated avoids coupling resets to unrelated counters/events
   * (for example websocket/project refresh updates) that could cause accidental resets.
   */
  const [newSessionTrigger, setNewSessionTrigger] = useState(0);

  const loadingProgressTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  /**
   * Guards the one-time mount fetch below. `fetchProjects` is stable, so the
   * effect only ever re-runs because StrictMode remounts the tree in
   * development — and each extra run costs a full `/api/projects`, which
   * re-scans every provider transcript on the server and re-broadcasts the
   * sidebar's loading progress. Two overlapping scans finish far enough apart
   * that the progress bar replayed from zero, showing the loading screen twice
   * on every refresh.
   */
  const mountFetchStartedRef = useRef(false);
  /**
   * Ref mirrors for state the websocket subscription handler needs.
   *
   * The subscription is registered once (per `subscribe` identity) and events
   * are dispatched synchronously outside React's render cycle, so the handler
   * must read the latest values through refs instead of stale closures —
   * re-subscribing on every state change would risk missing events.
   */
  const selectedSessionRef = useRef(selectedSession);
  selectedSessionRef.current = selectedSession;
  const selectedProjectRef = useRef(selectedProject);
  selectedProjectRef.current = selectedProject;
  const projectsRef = useRef(projects);
  projectsRef.current = projects;
  const sessionIdRef = useRef(sessionId);
  sessionIdRef.current = sessionId;
  // Reject a lookup started for another provider even when the URL id matches.
  const sessionProviderRef = useRef(sessionProvider);
  sessionProviderRef.current = sessionProvider;
  /** URL id already looked up, or awaiting an announced canonical-id navigation. */
  const sessionLookupRef = useRef<string | null>(null);
  /**
   * Generation of the newest `/api/projects` request. Several independent
   * triggers call refreshProjectsSilently (a rename, a service-worker
   * notification, the worktrees view), and the server re-synchronizes sessions
   * before responding, so an older response can land last. Applying it would
   * revert the project list and — since the selected copy is derived from the
   * same payload — the workspace header and document title.
   */
  const projectsRequestIdRef = useRef(0);

  useEffect(() => subscribeToUserPreferences(() => {
    const nextActiveProvider = readSelectedProvider();
    const activeProviderChanged = activeProviderRef.current !== nextActiveProvider;
    activeProviderRef.current = nextActiveProvider;

    // The sidebar filter is driven only by explicit user actions (tab click,
    // model picker, deep link); the active chat agent never overwrites it, so a
    // late session resolution or a preference hydration cannot revert the list
    // the user just switched to.
    const nextListProvider = readSidebarProvider();
    if (listProviderRef.current !== nextListProvider) {
      listProviderRef.current = nextListProvider;
      setListProvider(nextListProvider);
      // Change the list in the same render as its provider. The persistence
      // effect must never write the previous agent's rows under the new key.
      const cachedProjects = readCachedProjects(nextListProvider);
      setProjects(cachedProjects);
      setIsLoadingProjects(cachedProjects.length === 0);
    }

    if (!activeProviderChanged) {
      return;
    }

    const activeSession = selectedSessionRef.current
      ?? projectsRef.current
        .flatMap((project) => project.sessions ?? [])
        .find((session) => session.id === sessionIdRef.current)
      ?? null;
    const activeSessionProvider = activeSession ? getSessionProvider(activeSession) : null;
    const routeParams = new URLSearchParams(window.location.search);
    const notificationTarget = routeParams.get('notificationProvider') ?? routeParams.get('provider');
    if ((activeSession || sessionIdRef.current) && activeSessionProvider !== nextActiveProvider && notificationTarget !== nextActiveProvider) {
      // Sessions belong to one provider, so a genuine agent switch leaves the
      // old conversation before a new send. Switching the sidebar filter does not.
      setSelectedSession(null);
      navigate('/');
    }
  }), [navigate]);

  // A deep link's provider is authoritative for the list too, so the session's
  // project is visible in the sidebar even when the stored filter differs.
  useEffect(() => {
    if (sessionProvider && readSidebarProvider() !== sessionProvider) {
      writeSidebarProvider(sessionProvider);
    }
  }, [sessionProvider]);

  useEffect(() => {
    sessionLookupRef.current = null;
  }, [sessionId, sessionProvider]);

  const markSessionAttention = useCallback((targetSessionId?: string | null) => {
    if (!targetSessionId) {
      return;
    }

    const viewedSessionId = selectedSessionRef.current?.id ?? sessionId ?? null;
    if (targetSessionId === viewedSessionId) {
      return;
    }

    setAttentionSessionIds((previous) => {
      if (previous.has(targetSessionId)) {
        return previous;
      }

      const next = new Set(previous);
      next.add(targetSessionId);
      return next;
    });
  }, [sessionId]);

  const clearSessionAttention = useCallback((targetSessionId?: string | null) => {
    if (!targetSessionId) {
      return;
    }

    setAttentionSessionIds((previous) => {
      if (!previous.has(targetSessionId)) {
        return previous;
      }

      const next = new Set(previous);
      next.delete(targetSessionId);
      return next;
    });

    // Drop the server flag locally too, so a project update that arrives before
    // the next full fetch cannot seed the dot back from stale payload state.
    setProjects((previous) => clearSessionUnreadFlag(previous, targetSessionId));
  }, []);

  /**
   * Writes the user's read marker for one session. A run streams a
   * `session_upserted` roughly every watcher debounce, so marks are throttled
   * per session; a trailing timer guarantees the newest activity still lands
   * after a burst instead of being dropped.
   */
  const readMarkAtRef = useRef<Map<string, number>>(new Map());
  const readMarkTimersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());
  const markSessionRead = useCallback((targetSessionId?: string | null) => {
    if (!targetSessionId) {
      return;
    }

    const minIntervalMs = 3000;
    const writeMark = (sessionId: string) => {
      readMarkAtRef.current.set(sessionId, Date.now());
      void api.markSessionRead(sessionId).catch(() => {
        // Let the next activity retry instead of waiting out the interval.
        readMarkAtRef.current.delete(sessionId);
      });
    };
    function scheduleMark(sessionId: string): void {
      const now = Date.now();
      const lastMarkedAt = readMarkAtRef.current.get(sessionId) ?? 0;
      if (now - lastMarkedAt < minIntervalMs) {
        if (!readMarkTimersRef.current.has(sessionId)) {
          const timer = setTimeout(() => {
            readMarkTimersRef.current.delete(sessionId);
            scheduleMark(sessionId);
          }, minIntervalMs - (now - lastMarkedAt));
          readMarkTimersRef.current.set(sessionId, timer);
        }
        return;
      }
      writeMark(sessionId);
    }

    scheduleMark(targetSessionId);
  }, []);

  /**
   * Seeds unread state from the server on a cold start.
   *
   * The live `markSessionAttention` path only sees events that arrive while the
   * page is alive, so a run that finished while the process was killed would
   * otherwise never light the green dot. `hasUnread` on each session is the
   * server's persisted equivalent; add-only so a just-marked-read session is
   * not repainted before the next fetch.
   */
  useEffect(() => {
    const viewedSessionId = selectedSessionRef.current?.id ?? sessionIdRef.current ?? null;
    const unreadIds = new Set<string>();
    for (const project of projects) {
      for (const session of project.sessions ?? []) {
        if (session.hasUnread === true && session.id !== viewedSessionId) {
          unreadIds.add(session.id);
        }
      }
    }
    if (unreadIds.size === 0) {
      return;
    }

    setAttentionSessionIds((previous) => {
      let changed = false;
      const next = new Set(previous);
      for (const id of unreadIds) {
        if (!next.has(id)) {
          next.add(id);
          changed = true;
        }
      }
      return changed ? next : previous;
    });
  }, [projects]);

  const fetchProjects = useCallback(async ({ showLoadingState = true }: FetchProjectsOptions = {}) => {
    // Claimed before the request starts and read again in `finally`, so the
    // loading flag is only ever cleared by the response that actually wrote
    // `projects`.
    const requestId = (projectsRequestIdRef.current += 1);

    try {
      if (showLoadingState) {
        setIsLoadingProjects(true);
      }
      const response = await api.projects(listProvider);
      const projectData = (await response.json()) as Project[];

      if (projectsRequestIdRef.current !== requestId || listProviderRef.current !== listProvider) {
        return;
      }

      // Refresh the persisted snapshot so the next cold start can paint from it.
      writeCachedProjects(listProvider, projectData);

      const providerChanged = fetchedProviderRef.current !== listProvider;
      fetchedProviderRef.current = listProvider;
      setProjects((prevProjects) => {
        if (providerChanged) return projectData;
        const projectsWithTaskMaster = mergeTaskMasterCache(projectData, prevProjects);
        const mergedProjects = mergeExpandedSessionPages(prevProjects, projectsWithTaskMaster);

        if (prevProjects.length === 0) {
          return mergedProjects;
        }

        return projectsHaveChanges(prevProjects, mergedProjects)
          ? mergedProjects
          : prevProjects;
      });

      // `selectedProject` is a denormalized copy of one row of `projects`, so a
      // refresh that only writes `projects` leaves the workspace header and the
      // document title showing stale metadata — visible after a project rename,
      // which reaches this path via paletteOps.refreshProjects. Re-merging here
      // keeps the copy in step; mergeProjectSelectionMetadata returns the same
      // object when nothing workspace-visible changed, so the main region does
      // not re-render on unrelated refreshes.
      setSelectedProject((previousProject) => {
        if (!previousProject) {
          return previousProject;
        }

        const refreshedProject = projectData.find(
          (project) => project.projectId === previousProject.projectId,
        );
        return refreshedProject
          ? mergeProjectSelectionMetadata(previousProject, refreshedProject)
          : previousProject;
      });
    } catch (error) {
      console.error('Error fetching projects:', error);
    } finally {
      // Only the newest request clears the flag, and it clears it whether or not
      // it asked for the spinner, because by now it has written the list.
      //
      // A superseded response must leave the spinner up: it returned above
      // without touching `projects`, so clearing here would render the sidebar's
      // "No projects found" empty state over the still-empty initial list until
      // the newest response lands. Anything that refreshes during the first load
      // — the websocket's reconnect re-sync, a command-palette refresh, React's
      // StrictMode double-mount — supersedes the initial fetch and used to
      // trigger exactly that flash.
      if (projectsRequestIdRef.current === requestId) {
        setIsLoadingProjects(false);
      }
    }
  }, [listProvider]);

  useEffect(() => {
    if (requestedProviderRef.current === listProvider) return;
    requestedProviderRef.current = listProvider;
    // Paint the newly selected provider's cached list immediately; the fetch
    // reconciles it and the `providerChanged` branch replaces it wholesale.
    setProjects(readCachedProjects(listProvider));
    void fetchProjects({ showLoadingState: projectsRef.current.length === 0 });
  }, [fetchProjects, listProvider]);

  // Mirror every sidebar mutation into the persisted snapshot, not just the
  // `/api/projects` response: optimistic registrations, loaded session pages,
  // and — critically — session/project deletions all change `projects` locally,
  // and without this the next cold start would serve the deleted rows from the
  // stale cache. Capture the provider of this render, so an outgoing effect
  // cannot write its snapshot under the next agent's key.
  useEffect(() => {
    writeCachedProjects(listProvider, projects);
  }, [listProvider, projects]);

  const refreshProjectsSilently = useCallback(async () => {
    // Keep chat view stable while still syncing sidebar/session metadata in background.
    await fetchProjects({ showLoadingState: false });
  }, [fetchProjects]);

  /**
   * Reconcile the sidebar after the app is resumed.
   *
   * The socket keeps the list current while the page is alive, but a mobile
   * shell backgrounds the WebView without unmounting React, and events missed
   * while it was hidden are never replayed. Re-fetch the full list silently so
   * an app switch does not force a manual refresh; the response is merged into
   * the existing list (loaded pages are preserved) rather than replacing it.
   *
   * `agentremote:resume` is dispatched by the Android shell, which cannot rely
   * on the WebView's own `visibilitychange` firing on every resume.
   */
  const lastResumeRefreshAtRef = useRef(0);
  useEffect(() => {
    if (typeof document === 'undefined') {
      return undefined;
    }

    // Seed the throttle so the focus that follows the initial mount fetch does
    // not immediately trigger a second one.
    lastResumeRefreshAtRef.current = Date.now();

    const handleResume = () => {
      // `visibilitychange` also fires on hide; only the visible transition
      // should reconcile. The shell's `agentremote:resume` only fires on resume.
      if (document.visibilityState === 'hidden') {
        return;
      }

      // The shell event and the browser's focus usually arrive together; drop
      // the duplicate so one resume costs one `/api/projects` scan.
      const now = Date.now();
      if (now - lastResumeRefreshAtRef.current < 2_000) {
        return;
      }
      lastResumeRefreshAtRef.current = now;
      void refreshProjectsSilently();
    };

    document.addEventListener('visibilitychange', handleResume);
    window.addEventListener('agentremote:resume', handleResume);

    return () => {
      document.removeEventListener('visibilitychange', handleResume);
      window.removeEventListener('agentremote:resume', handleResume);
    };
  }, [refreshProjectsSilently]);

  const registerOptimisticSession = useCallback(({
    sessionId: newSessionId,
    provider,
    project,
    summary,
  }: RegisterOptimisticSessionArgs) => {
    if (!newSessionId || !project?.projectId) {
      return;
    }

    const now = new Date().toISOString();
    const optimisticSession: ProjectSession = {
      id: newSessionId,
      summary: summary ?? '',
      messageCount: 0,
      createdAt: now,
      created_at: now,
      updated_at: now,
      lastActivity: now,
      __provider: provider,
      __projectId: project.projectId,
    };
    // A purely local record that reuses the wire shape to feed
    // `upsertSessionIntoProject`; it is never dispatched onto the socket. It
    // deliberately carries no `providerSessionId` — the row was created moments
    // ago by `POST /api/providers/sessions` and the provider has not reported
    // an id yet, so there is nothing truthful to put there.
    const upsert: SessionUpsertedEvent = {
      kind: 'session_upserted',
      sessionId: newSessionId,
      provider,
      session: optimisticSession,
      project: {
        projectId: project.projectId,
        path: project.path || project.fullPath,
        fullPath: project.fullPath || project.path || '',
        displayName: project.displayName,
        isStarred: Boolean(project.isStarred),
      },
      timestamp: now,
    };

    setProjects((previousProjects) => {
      const existingProject = previousProjects.find((candidate) => candidate.projectId === project.projectId);
      if (!existingProject) {
        return [upsertSessionIntoProject(projectFromRegistration(project), upsert), ...previousProjects];
      }

      const updatedProject = upsertSessionIntoProject(existingProject, upsert);
      if (updatedProject === existingProject) {
        return previousProjects;
      }

      return previousProjects.map((candidate) =>
        candidate.projectId === existingProject.projectId ? updatedProject : candidate,
      );
    });

    setSelectedSession((previousSession) => (
      previousSession?.id === newSessionId
        ? { ...previousSession, ...optimisticSession }
        : optimisticSession
    ));
  }, []);

  // Hydrates TaskMaster details for the given `projectId`. The project
  // identifier comes directly from the DB-driven /api/projects response.
  const hydrateProjectTaskMaster = useCallback(async (projectId: string) => {
    if (!projectId) {
      return;
    }

    try {
      const response = await api.projectTaskmaster(projectId);
      if (!response.ok) {
        return;
      }

      const data = (await response.json()) as { taskmaster?: Project['taskmaster'] };
      const taskMasterInfo = data.taskmaster;
      if (!taskMasterInfo) {
        return;
      }

      setProjects((previousProjects) =>
        previousProjects.map((project) =>
          project.projectId === projectId
            ? { ...project, taskmaster: taskMasterInfo }
            : project,
        ),
      );

      setSelectedProject((previousProject) => {
        if (!previousProject || previousProject.projectId !== projectId) {
          return previousProject;
        }

        return {
          ...previousProject,
          taskmaster: taskMasterInfo,
        };
      });
    } catch (error) {
      console.error(`Error fetching TaskMaster info for project ${projectId}:`, error);
    }
  }, []);

  // Defaults to the quota tab, now the first settings section; callers pass an explicit tab to open elsewhere.
  const openSettings = useCallback((tab = 'quota') => {
    setSettingsInitialTab(tab);
    setShowSettings(true);
  }, []);

  useEffect(() => {
    if (!isMobile) return;
    return registerNativeBackHandler(() => {
      if (showSettings) {
        setShowSettings(false);
        return true;
      }
      // The visible conversation list is the root, even while a selected
      // session remains underneath it. A second back must exit, not reopen it.
      if (sidebarOpen) return false;
      if (activeTab !== 'chat') {
        setActiveTab('chat');
        return true;
      }
      setSidebarOpen(true);
      return true;
    }, showSettings ? 2 : 0);
  }, [activeTab, isMobile, showSettings, sidebarOpen]);

  useEffect(() => {
    if (mountFetchStartedRef.current) {
      return;
    }

    mountFetchStartedRef.current = true;
    void fetchProjects({ showLoadingState: projectsRef.current.length === 0 });
  }, [fetchProjects]);

  useEffect(() => {
    if (!selectedProject?.projectId) {
      return;
    }

    void hydrateProjectTaskMaster(selectedProject.projectId);
  }, [hydrateProjectTaskMaster, selectedProject?.projectId]);

  // Auto-select the project when there is only one, so the user lands on the new session page
  useEffect(() => {
    if (!isLoadingProjects && projects.length === 1 && !selectedProject && !sessionId) {
      setSelectedProject(projects[0]);
    }
  }, [isLoadingProjects, projects, selectedProject, sessionId]);

  // Realtime sidebar updates. The backend pushes per-session deltas
  // (`session_upserted`) instead of full project snapshots, so each event is
  // a keyed upsert that can never clobber unrelated client state — no
  // "suppress updates while a run is active" protection is needed anymore.
  useEffect(() => {
    const handleEvent = (event: ServerEvent) => {
      // The project list is maintained purely by incremental `session_upserted`
      // deltas, so anything that happened while the socket was down is missing
      // from it until something else forces a refresh. Chat re-syncs itself on
      // this event; the sidebar has to as well.
      if (event.kind === 'websocket_reconnected') {
        void refreshProjectsSilently();
        return;
      }

      if (event.kind === 'loading_progress') {
        if (loadingProgressTimeoutRef.current) {
          clearTimeout(loadingProgressTimeoutRef.current);
          loadingProgressTimeoutRef.current = null;
        }

        setLoadingProgress(event as unknown as LoadingProgress);

        if (event.phase === 'complete') {
          loadingProgressTimeoutRef.current = setTimeout(() => {
            setLoadingProgress(null);
            loadingProgressTimeoutRef.current = null;
          }, 500);
        }

        return;
      }

      const eventSessionId = typeof event.sessionId === 'string' && event.sessionId
        ? event.sessionId
        : null;
      const viewedSessionId = selectedSessionRef.current?.id ?? sessionId ?? null;

      // A run settling while its session is on screen means the user watched it
      // finish; record that so the next cold start does not call it unread. The
      // watcher's follow-up upsert also refreshes `lastActivity`, which the
      // selection effect below turns into another mark.
      if (eventSessionId && eventSessionId === viewedSessionId && event.kind === 'complete') {
        markSessionRead(eventSessionId);
      }

      if (
        eventSessionId
        && eventSessionId !== viewedSessionId
        && event.kind !== 'chat_subscribed'
        && event.kind !== 'loading_progress'
        && event.kind !== 'session_upserted'
        && event.kind !== 'session_activity'
        && event.kind !== 'scheduled_messages_updated'
        && event.kind !== 'status'
        && event.kind !== 'stream_end'
        && event.kind !== 'permission_resolved'
        && event.kind !== 'permission_cancelled'
        && event.kind !== 'websocket_reconnected'
      ) {
        markSessionAttention(eventSessionId);
      }

      if (event.kind !== 'session_upserted') {
        return;
      }

      const upsert = event as SessionUpsertedEvent;
      if (!upsert.sessionId || !upsert.session) {
        return;
      }
      if (upsert.provider !== listProviderRef.current) {
        return;
      }

      const currentSelectedSession = selectedSessionRef.current;

      // A title-only rename carries no new output, so it must not raise the
      // sidebar's attention indicator or reload the open transcript. Treating
      // it like a content change put a spurious "unread" dot on the renamed row
      // for the user who did the renaming.
      if (upsert.reason !== 'rename') {
        // The transcript of the currently viewed session changed on disk while
        // no run is active here (e.g. edited from another client or the CLI):
        // signal the chat view to reload its messages.
        if (
          currentSelectedSession
          && upsert.sessionId === currentSelectedSession.id
          && (!isSessionProcessing(upsert.sessionId) || upsert.reason === 'external')
        ) {
          setExternalMessageUpdate((prev) => prev + 1);
        } else {
          markSessionAttention(upsert.sessionId);
        }
      }

      setProjects((previousProjects) => {
        const targetProjectId = upsert.project?.projectId;
        const existingProject = previousProjects.find((project) =>
          targetProjectId ? project.projectId === targetProjectId : getProjectSessions(project).some((session) => session.id === upsert.sessionId),
        );

        if (!existingProject) {
          // First session of a project this client has never seen: create the
          // project entry from the event payload.
          if (!upsert.project) {
            return previousProjects;
          }

          const newProject: Project = {
            projectId: upsert.project.projectId,
            path: upsert.project.path,
            fullPath: upsert.project.fullPath,
            displayName: upsert.project.displayName,
            isStarred: upsert.project.isStarred,
            sessions: [],
            sessionMeta: { hasMore: false, total: 0 },
          } as Project;

          return [...previousProjects, upsertSessionIntoProject(newProject, upsert)];
        }

        const updatedProject = upsertSessionIntoProject(existingProject, upsert);
        if (updatedProject === existingProject) {
          return previousProjects;
        }

        return previousProjects.map((project) =>
          project.projectId === existingProject.projectId ? updatedProject : project,
        );
      });

      // Session-list changes belong to the sidebar's `projects` collection.
      // Only propagate workspace metadata changes to the selected project so
      // a background session upsert does not wake the main content tree.
      setSelectedProject((previousProject) => {
        if (!previousProject || !upsert.project) {
          return previousProject;
        }
        if (previousProject.projectId !== upsert.project.projectId) {
          return previousProject;
        }
        return mergeProjectSelectionMetadata(previousProject, upsert.project);
      });

      const aliasedSelectedSessionId =
        typeof upsert.providerSessionId === 'string' && upsert.providerSessionId !== upsert.sessionId
          ? upsert.providerSessionId
          : null;
      const normalizedSelectedSession: ProjectSession = {
        ...upsert.session,
        id: upsert.sessionId,
        __provider: upsert.provider,
        __projectId: upsert.project?.projectId ?? currentSelectedSession?.__projectId,
      };

      setSelectedSession((previousSession) => {
        if (!previousSession || getSessionProvider(previousSession) !== upsert.provider
          || (previousSession.id !== upsert.sessionId && previousSession.id !== aliasedSelectedSessionId)) {
          return previousSession;
        }

        // Titles change after initial generation and desktop renames, even
        // when the selected session already uses its canonical app id.
        const updatedSession = {
          ...previousSession,
          ...normalizedSelectedSession,
        };
        if (!normalizedSelectedSession.summary?.trim() && previousSession.summary?.trim()) {
          updatedSession.summary = previousSession.summary;
        }
        return serialize(updatedSession) === serialize(previousSession) ? previousSession : updatedSession;
      });

      if (aliasedSelectedSessionId && sessionId === aliasedSelectedSessionId) {
        sessionLookupRef.current = aliasedSelectedSessionId;
        const providerQuery = sessionProvider ? `?provider=${encodeURIComponent(sessionProvider)}` : '';
        navigate(`/session/${upsert.sessionId}${providerQuery}`);
      }
    };

    return subscribe(handleEvent);
  }, [isSessionProcessing, markSessionAttention, markSessionRead, navigate, refreshProjectsSilently, sessionId, sessionProvider, subscribe]);

  useEffect(() => {
    return () => {
      if (loadingProgressTimeoutRef.current) {
        clearTimeout(loadingProgressTimeoutRef.current);
        loadingProgressTimeoutRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    const viewedSessionId = selectedSession?.id ?? sessionId ?? null;
    clearSessionAttention(viewedSessionId);
    // Opening the session clears its unread state on the server; re-running on
    // `lastActivity` also covers a run that settles while the session is open.
    markSessionRead(viewedSessionId);
  }, [clearSessionAttention, markSessionRead, selectedSession?.id, selectedSession?.lastActivity, sessionId]);

  // A pending read marker timer may not survive unmount; clear them so a
  // detached hook cannot fire a request after disposal.
  useEffect(() => () => {
    for (const timer of readMarkTimersRef.current.values()) {
      clearTimeout(timer);
    }
    readMarkTimersRef.current.clear();
  }, []);

  useEffect(() => {
    if (!sessionId) {
      return;
    }

    // Project membership is resolved through `projectId` after the migration.
    for (const project of projects) {
      const match = project.sessions?.find((session) => session.id === sessionId &&
        (!sessionProvider || getSessionProvider(session) === sessionProvider));
      if (match) {
        const normalizedSession = normalizeSessionProvider(match);
        const shouldUpdateProject = selectedProject?.projectId !== project.projectId;
        const shouldUpdateSession =
          selectedSession?.id !== sessionId || selectedSession.__provider !== normalizedSession.__provider;

        if (shouldUpdateProject) {
          setSelectedProject(project);
        }
        if (shouldUpdateSession) {
          setSelectedSession(normalizedSession);
        }
        return;
      }
    }

    if (selectedSession?.id === sessionId && (!sessionProvider || getSessionProvider(selectedSession) === sessionProvider)) {
      return;
    }

    // Session id is in the URL but not present on any loaded project payload.
    // The payloads are paginated (only each project's first session page is
    // loaded), so this is normal for deep links to older sessions. Never guess
    // the owning project from local state — that used to bind the session to
    // whatever project happened to be selected. Ask the backend instead; one
    // lookup per URL id.
    if (sessionLookupRef.current === sessionId) {
      return;
    }
    sessionLookupRef.current = sessionId;
    // A deep link must not keep the previous conversation sendable while its
    // owning project is being resolved. Failed lookups stay unselected.
    setSelectedSession(null);
    setSelectedProject(null);

    void (async () => {
      let details: SessionDetailsApiPayload['data'] | null = null;
      try {
        const response = await api.sessionDetails(sessionId, sessionProvider);
        if (response.ok) {
          const payload = (await response.json()) as SessionDetailsApiPayload;
          details = payload.data ?? null;
        }
      } catch (error) {
        console.error(`Error resolving session ${sessionId}:`, error);
      }

      // The user navigated elsewhere while the lookup was in flight.
      if (sessionIdRef.current !== sessionId || sessionProviderRef.current !== sessionProvider) {
        return;
      }

      if (!details) return;

      // The URL carried a provider-native alias id: swap it for the canonical
      // app-facing id and let this effect re-run against the new URL.
      if (typeof details.sessionId === 'string' && details.sessionId && details.sessionId !== sessionId) {
        const providerQuery = sessionProvider ? `?provider=${encodeURIComponent(sessionProvider)}` : '';
        navigate(`/session/${details.sessionId}${providerQuery}`, { replace: true });
        return;
      }

      const resolvedProjectId = details.project?.projectId;
      if (resolvedProjectId) {
        setSelectedProject((previousProject) => {
          if (previousProject?.projectId === resolvedProjectId) {
            return previousProject;
          }

          const loadedProject = projectsRef.current.find(
            (candidate) => candidate.projectId === resolvedProjectId,
          );
          if (loadedProject) {
            return loadedProject;
          }

          // Owning project is not in the active project list (e.g. archived):
          // synthesize a minimal entry so the chat view still gets its paths.
          return {
            projectId: resolvedProjectId,
            path: details.project?.path ?? details.project?.fullPath ?? '',
            fullPath: details.project?.fullPath ?? details.project?.path ?? '',
            displayName: details.project?.displayName ?? '',
            isStarred: Boolean(details.project?.isStarred),
            sessions: [],
            sessionMeta: { hasMore: false, total: 0 },
          };
        });
      }

      const resolvedSession: ProjectSession = {
        id: sessionId,
        summary: details.summary ?? '',
        createdAt: details.createdAt ?? undefined,
        lastActivity: details.lastActivity ?? undefined,
        __provider:
          typeof details.provider === 'string' && details.provider.trim()
            ? (details.provider as LLMProvider)
            : readSelectedProvider(),
        __projectId: resolvedProjectId,
      };

      setSelectedSession((previousSession) =>
        previousSession?.id === sessionId
          ? { ...previousSession, ...resolvedSession }
          : resolvedSession,
      );
    })();
  }, [navigate, sessionId, sessionProvider, projects, selectedProject, selectedSession?.id, selectedSession?.__provider]);

  const handleProjectSelect = useCallback(
    (project: Project) => {
      setSelectedProject(project);
      setSelectedSession(null);
      navigate('/');

      if (isMobile) {
        setSidebarOpen(false);
      }
    },
    [isMobile, navigate],
  );

  const handleSessionSelect = useCallback(
    (session: ProjectSession) => {
      clearSessionAttention(session.id);
      setSelectedSession(session);

      if (activeTab === 'tasks' || activeTab === 'browser') {
        setActiveTab('chat');
      }

      if (isMobile) {
        setSidebarOpen(false);
      }

      navigate(`/session/${session.id}`);
    },
    [activeTab, clearSessionAttention, isMobile, navigate],
  );

  const handleNewSession = useCallback(
    (project: Project) => {
      // A new chat starts on the agent the sidebar tab is showing, even if a
      // conversation from another agent was open a moment ago.
      writeSelectedProvider(readSidebarProvider());
      setSelectedProject(project);
      setSelectedSession(null);
      setActiveTab('chat');
      setNewSessionTrigger((previous) => previous + 1);
      navigate('/');

      if (isMobile) {
        setSidebarOpen(false);
      }
    },
    [isMobile, navigate],
  );

  const handleSessionDelete = useCallback(
    (sessionIdToDelete: string) => {
      clearSessionAttention(sessionIdToDelete);

      if (selectedSession?.id === sessionIdToDelete) {
        setSelectedSession(null);
        navigate('/');
      }

      setProjects((prevProjects) =>
        prevProjects.map((project) => removeSessionFromProject(project, sessionIdToDelete)),
      );
    },
    [clearSessionAttention, navigate, selectedSession?.id],
  );

  const handleSidebarRefresh = useCallback(async () => {
    const requestId = (projectsRequestIdRef.current += 1);
    try {
      const response = await api.projects(listProvider);
      const freshProjects = (await response.json()) as Project[];
      if (requestId !== projectsRequestIdRef.current || listProviderRef.current !== listProvider) return;
      const providerChanged = fetchedProviderRef.current !== listProvider;
      fetchedProviderRef.current = listProvider;
      const projectsWithTaskMaster = providerChanged
        ? freshProjects
        : mergeTaskMasterCache(freshProjects, projects);
      const mergedProjects = providerChanged
        ? freshProjects
        : mergeExpandedSessionPages(projects, projectsWithTaskMaster);

      setProjects((prevProjects) =>
        projectsHaveChanges(prevProjects, mergedProjects) ? mergedProjects : prevProjects,
      );

      if (!selectedProject) {
        return;
      }

      const refreshedProject = mergedProjects.find((project) => project.projectId === selectedProject.projectId);
      if (!refreshedProject) {
        return;
      }

      setSelectedProject((previousProject) => (
        previousProject?.projectId === refreshedProject.projectId
          ? mergeProjectSelectionMetadata(previousProject, refreshedProject)
          : previousProject
      ));

      if (!selectedSession) {
        return;
      }

      const refreshedSession = getProjectSessions(refreshedProject).find(
        (session) => session.id === selectedSession.id,
      );

      if (refreshedSession) {
        // Keep provider metadata stable when refreshed payload doesn't include __provider.
        const normalizedRefreshedSession =
          refreshedSession.__provider || !selectedSession.__provider
            ? refreshedSession
            : { ...refreshedSession, __provider: selectedSession.__provider };

        if (serialize(normalizedRefreshedSession) !== serialize(selectedSession)) {
          setSelectedSession(normalizedRefreshedSession);
        }
      }
    } catch (error) {
      console.error('Error refreshing sidebar:', error);
    }
  }, [listProvider, projects, selectedProject, selectedSession]);

  const loadMoreProjectSessions = useCallback(async (projectId: string) => {
    const project = projects.find((candidate) => candidate.projectId === projectId);
    if (!project) {
      return;
    }

    const loadedCount = countLoadedProjectSessions(project);
    const totalCount = Number(project.sessionMeta?.total ?? 0);
    if (totalCount > 0 && loadedCount >= totalCount) {
      return;
    }

    const response = await api.projectSessions(projectId, {
      limit: 20,
      offset: loadedCount,
      provider: listProvider,
    });

    if (!response.ok) {
      const payload = (await response.json().catch(() => ({}))) as { error?: string | { message?: string } };
      const errorPayload = payload.error;
      const message =
        typeof errorPayload === 'string'
          ? errorPayload
          : errorPayload && typeof errorPayload === 'object' && errorPayload.message
            ? errorPayload.message
            : `Failed to load more sessions for project ${projectId}`;
      throw new Error(message);
    }

    const sessionsPage = (await response.json()) as ProjectSessionPage;

    setProjects((previousProjects) =>
      previousProjects.map((candidate) => {
        if (candidate.projectId !== projectId) {
          return candidate;
        }

        return mergeProjectSessionPage(candidate, sessionsPage);
      }),
    );
  }, [listProvider, projects]);

  // `projectId` is the DB identifier passed from the sidebar's delete flow
  // after the migration away from folder-derived project names.
  const handleProjectDelete = useCallback(
    (projectId: string) => {
      if (selectedProject?.projectId === projectId) {
        setSelectedProject(null);
        setSelectedSession(null);
        navigate('/');
      }

      setProjects((prevProjects) => prevProjects.filter((project) => project.projectId !== projectId));
    },
    [navigate, selectedProject?.projectId],
  );

  const sidebarSharedProps = useMemo(
    () => ({
      projects,
      selectedProject,
      selectedSession,
      attentionSessionIds,
      onProjectSelect: handleProjectSelect,
      onSessionSelect: handleSessionSelect,
      onNewSession: handleNewSession,
      onSessionDelete: handleSessionDelete,
      onLoadMoreSessions: loadMoreProjectSessions,
      onProjectDelete: handleProjectDelete,
      isLoading: isLoadingProjects,
      loadingProgress,
      onRefresh: handleSidebarRefresh,
      onShowSettings: () => setShowSettings(true),
      showSettings,
      settingsInitialTab,
      onCloseSettings: () => setShowSettings(false),
      isMobile,
      subscribe,
    }),
    [
      attentionSessionIds,
      handleNewSession,
      handleProjectDelete,
      handleProjectSelect,
      handleSessionDelete,
      loadMoreProjectSessions,
      handleSessionSelect,
      handleSidebarRefresh,
      isLoadingProjects,
      isMobile,
      loadingProgress,
      projects,
      settingsInitialTab,
      selectedProject,
      selectedSession,
      showSettings,
      subscribe,
    ],
  );

  return {
    projects,
    selectedProject,
    selectedSession,
    activeTab,
    sidebarOpen,
    isLoadingProjects,
    loadingProgress,
    showSettings,
    settingsInitialTab,
    externalMessageUpdate,
    newSessionTrigger,
    setActiveTab,
    setSidebarOpen,
    setShowSettings,
    openSettings,
    fetchProjects,
    refreshProjectsSilently,
    registerOptimisticSession,
    sidebarSharedProps,
    handleProjectSelect,
    handleSessionSelect,
    handleNewSession,
    handleSessionDelete,
    loadMoreProjectSessions,
    handleProjectDelete,
    handleSidebarRefresh,
  };
}
