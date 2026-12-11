import {
  expireAuthSession,
  getStoredAuthToken,
  storeAuthToken,
} from '@/shared/authToken';
import { IS_PLATFORM } from '@/shared/utils';
import type { ChatAttachment, CredentialProfileInput, CredentialProfileKind, LLMProvider, PermissionMode, RoleAgentConfig, TaskDefaultAgent, TaskDiscipline, TaskRoleTemplate } from '@/shared/types';
import { readVoiceConfig, voiceConfigHeaders } from '@/shared/voiceConfig';

// Headers are a plain record rather than the full `HeadersInit` union so the
// defaults below can be merged with a caller's headers by spreading.
export type ApiRequestOptions = Omit<RequestInit, 'headers'> & {
  headers?: Record<string, string>;
};

// Utility function for authenticated API calls
export const authenticatedFetch = (
  url: string,
  options: ApiRequestOptions = {},
): Promise<Response> => {
  const token = getStoredAuthToken();

  const defaultHeaders: Record<string, string> = {};

  // Only set Content-Type for non-FormData requests
  if (!(options.body instanceof FormData)) {
    defaultHeaders['Content-Type'] = 'application/json';
  }

  if (!IS_PLATFORM && token) {
    defaultHeaders['Authorization'] = `Bearer ${token}`;
  }

  return fetch(url, {
    ...options,
    headers: {
      ...defaultHeaders,
      ...options.headers,
    },
  }).then((response) => {
    const refreshedToken = response.headers.get('X-Refreshed-Token');
    if (refreshedToken) {
      storeAuthToken(refreshedToken);
    }
    const authError = response.headers.get('X-Auth-Error');
    if (authError && token && getStoredAuthToken() === token) {
      expireAuthSession(`X-Auth-Error="${authError}" from ${url} (status ${response.status})`, token);
    }
    return response;
  });
};

// ─── Request helpers ────────────────────────────────────────────────────────
// Every endpoint below goes through these so verb, JSON encoding and query
// serialization stay consistent across the whole frontend.

type QueryValue = string | number | boolean | null | undefined;

// Serializes a query object into `?a=1&b=2` (or an empty string). Empty and
// `false` values are dropped so optional flags can be passed unconditionally.
const query = (params: Record<string, QueryValue>): string => {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value === null || value === undefined || value === '' || value === false) {
      continue;
    }
    search.set(key, String(value));
  }
  const serialized = search.toString();
  return serialized ? `?${serialized}` : '';
};

/**
 * Reads a `{ success, error, details }` envelope response, throwing the server's
 * message when the request failed.
 *
 * Endpoints return a bare Response, so call sites unwrap it themselves. Most do
 * so in ways that differ deliberately (bare casts where the caller inspects the
 * payload, abort-aware reads in the git panel); this is the shared form for
 * callers that want a failed request to throw.
 */
export class ApiRequestError extends Error {
  readonly code?: string;
  readonly details?: unknown;
  readonly status: number;

  constructor(message: string, options: { code?: string; details?: unknown; status: number }) {
    super(message);
    this.name = 'ApiRequestError';
    this.code = options.code;
    this.details = options.details;
    this.status = options.status;
  }
}

/**
 * Reads a `{ success, error, details }` envelope response, throwing an
 * ApiRequestError carrying the server's machine-readable error code when one
 * is present. Accepts both legacy string envelopes (`error: 'message'`) and
 * the structured AppError envelope (`error: { code, message, details }`).
 */
export async function readApiJson<T>(response: Response): Promise<T> {
  const data = await response.json();
  if (!response.ok || data.success === false) {
    const raw = data.error ?? data.details;
    const payload = raw && typeof raw === 'object' ? raw : {};
    const message = (typeof raw === 'string' ? raw : payload?.message) || data.details || `Request failed (${response.status})`;
    throw new ApiRequestError(message, {
      code: typeof payload?.code === 'string' ? payload.code : undefined,
      details: payload?.details ?? data.details,
      status: response.status,
    });
  }
  return data as T;
}
const get = (url: string, options: ApiRequestOptions = {}) => authenticatedFetch(url, options);

const withBody =
  (method: string) =>
    (url: string, body?: unknown, options: ApiRequestOptions = {}) =>
      authenticatedFetch(url, {
        method,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        ...options,
      });

const post = withBody('POST');
const put = withBody('PUT');
const patch = withBody('PATCH');
const del = withBody('DELETE');

// ─── URL builders ───────────────────────────────────────────────────────────
// Exported for the consumers that cannot go through `authenticatedFetch`:
// `EventSource` and `XMLHttpRequest` need a bare URL.

/**
 * Persisted messages for one session. Omitting `limit` requests the whole
 * transcript; passing one always pairs it with an explicit offset so automatic
 * refreshes can never accidentally become an unbounded transcript request.
 */
export const sessionMessagesUrl = (
  sessionId: string,
  { limit = null, offset = 0 }: { limit?: number | null; offset?: number } = {},
): string => {
  const base = `/api/providers/sessions/${encodeURIComponent(sessionId)}/messages`;
  return limit === null || limit === undefined
    ? base
    : `${base}${query({ limit, offset: offset ?? 0 })}`;
};

const fileContentPath = (projectId: string, filePath: string) =>
  `/api/file-tree/projects/${projectId}/files/content${query({ path: filePath })}`;

const assetFilePath = (storedName: string) =>
  `/api/assets/files/${encodeURIComponent(storedName)}`;

const pluginAssetPath = (pluginName: string, assetFile: string) =>
  `/api/plugins/${encodeURIComponent(pluginName)}/assets/${encodeURIComponent(assetFile)}`;

/** Planning fields accepted when creating or editing an unstarted collaboration work item. */
type TaskWorkItemInput = {
  title: string;
  goal?: string;
  acceptance?: string;
  scope?: string;
  dependencies?: string[];
  resultFormat?: string;
  canModifyRepo?: boolean;
  provider?: LLMProvider;
  model?: string;
  openCodeServerId?: string;
  credentialId?: string | null;
};

// ─── API endpoints ──────────────────────────────────────────────────────────
// Every `/api/...` path the frontend talks to is declared here; components
// import a named method instead of assembling URLs of their own.

export const api = {
  // Auth endpoints (no token required)
  auth: {
    status: () => fetch('/api/auth/status'),
    login: (username: string, password: string) => fetch('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password }),
    }),
    register: (username: string, password: string) => fetch('/api/auth/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password }),
    }),
    refresh: () => post('/api/auth/refresh'),
    user: () => get('/api/auth/user'),
  },

  // Protected endpoints
  // config endpoint removed - no longer needed (frontend uses window.location)
  // After the projectName → projectId migration the path/query identifier is
  // the DB-assigned `projectId`; parameter names reflect that for clarity.
  projects: (provider?: string) => get(`/api/projects${query({ provider })}`),
  archivedProjects: () => get('/api/projects/archived'),
  projectSessions: (
    projectId: string,
    { limit = 20, offset = 0, provider }: { limit?: number; offset?: number; provider?: string } = {},
    options: ApiRequestOptions = {},
  ) =>
    get(
      `/api/projects/${encodeURIComponent(projectId)}/sessions${query({ limit, offset, provider })}`,
      options,
    ),
  projectTaskmaster: (projectId: string) =>
    get(`/api/projects/${encodeURIComponent(projectId)}/taskmaster`),
  renameProject: (projectId: string, displayName: string) =>
    put(`/api/projects/${projectId}/rename`, { displayName }),
  restoreProject: (projectId: string) =>
    post(`/api/projects/${encodeURIComponent(projectId)}/restore`),
  // `hardDelete` => server `?force=true` (remove DB row + Claude *.jsonl + sessions rows for path).
  deleteProject: (projectId: string, hardDelete = false) =>
    del(`/api/projects/${projectId}${query({ force: hardDelete })}`),
  createProject: (projectData: unknown) => post('/api/projects/create-project', projectData),
  migrateLegacyProjectStars: (projectIds: string[]) =>
    post('/api/projects/migrate-legacy-stars', { projectIds }),
  toggleProjectStar: (projectId: string) =>
    post(`/api/projects/${encodeURIComponent(projectId)}/toggle-star`),
  /** Clears every session's unread marker in one project, including sessions the sidebar has not paged in. */
  markProjectRead: (projectId: string) =>
    post(`/api/projects/${encodeURIComponent(projectId)}/read`),
  // EventSource cannot send an Authorization header, so the token rides along as
  // a query parameter on the streaming endpoints below.
  cloneProjectProgressUrl: (params: Record<string, QueryValue>) =>
    `/api/projects/clone-progress${query({ ...params, token: getStoredAuthToken() })}`,
  searchConversationsUrl: (searchQuery: string, limit = 50) =>
    `/api/providers/search/sessions${query({
      q: searchQuery,
      limit,
      token: getStoredAuthToken(),
    })}`,

  // Session endpoints. Provider/project metadata are resolved by the backend
  // from the session id.
  // Session deletion mirrors project deletion:
  // - default: archive only (`isArchived = 1`)
  // - hardDelete: remove the row and, by default, its persisted transcript file
  deleteSession: (sessionId: string, hardDelete = false) =>
    del(`/api/providers/sessions/${sessionId}${query({ force: hardDelete })}`),
  // Batch variant used by the sidebar's multi-select delete dialog: one request
  // for every selected id, with the same archive-vs-force semantics applied to
  // each. The response reports per-session results and failures.
  deleteSessions: (sessionIds: string[], hardDelete = false) =>
    post('/api/providers/sessions/batch-delete', { sessionIds, force: hardDelete }),
  getArchivedSessions: () => get('/api/providers/sessions/archived'),
  // Resolves one session (by app id or provider-native id) to its metadata and
  // owning project — used when a /session/<id> URL isn't in loaded payloads.
  sessionDetails: (sessionId: string, provider?: string) =>
    get(`/api/providers/sessions/${encodeURIComponent(sessionId)}${query({ provider })}`),
  runningSessions: (sessionId?: string) =>
    get(`/api/providers/sessions/running${query({ sessionId })}`),
  recentConversations: ({ limit = 40, offset = 0, provider }: { limit?: number; offset?: number; provider?: string } = {}) =>
    get(`/api/providers/sessions/recent${query({ limit, offset, provider })}`),
  providerSessionId: (sessionId: string) =>
    get(`/api/providers/sessions/${encodeURIComponent(sessionId)}/provider-id`),
  restoreSession: (sessionId: string) => post(`/api/providers/sessions/${sessionId}/restore`),
  // Creates an independent session holding this one's conversation up to
  // `upToAnchorId` (all of it when omitted). The source is left untouched.
  forkSession: (sessionId: string, body: { upToAnchorId?: string; title?: string } = {}) =>
    post(`/api/providers/sessions/${encodeURIComponent(sessionId)}/fork`, body),
  // Read-only estimate of how large a handoff into `provider` would be.
  previewSessionHandoff: (sessionId: string, provider: LLMProvider) =>
    get(`/api/providers/sessions/${encodeURIComponent(sessionId)}/handoff-preview${query({ provider })}`),
  // Hands the conversation off to another agent in a new session. `allowOverLimit`
  // confirms compression when the transcript is too large for the target;
  // `openCodeServerId` pins the OpenCode instance an OpenCode target runs on.
  handoffSession: (sessionId: string, body: {
    provider: LLMProvider;
    allowOverLimit?: boolean;
    openCodeServerId?: string;
    /** Model the target agent's compression turn runs with. */
    model?: string;
  }) => post(`/api/providers/sessions/${encodeURIComponent(sessionId)}/handoff`, body),
  renameSession: (sessionId: string, summary: string) =>
    put(`/api/providers/sessions/${sessionId}`, { summary }),
  // Clears the server-side unread marker for one session so the green dot does
  // not reappear after a cold start; sent when a session is opened or a watched
  // run settles.
  markSessionRead: (sessionId: string) =>
    post(`/api/providers/sessions/${encodeURIComponent(sessionId)}/read`),

  // Scheduled messages: send a message to a session at a future time.
  scheduledMessages: {
    list: (sessionId?: string) =>
      get(`/api/scheduled-messages${sessionId ? query({ sessionId }) : ''}`),
    create: (body: { sessionId: string; content: string; scheduledFor: string; options?: unknown }) =>
      post('/api/scheduled-messages', body),
    cancel: (id: string) => del(`/api/scheduled-messages/${encodeURIComponent(id)}`),
  },

  // Workspace file tree
  readFile: (projectId: string, filePath: string) =>
    get(`/api/file-tree/projects/${projectId}/file${query({ filePath })}`),
  // Raw bytes for a workspace file. The endpoint requires the auth header, so
  // media call sites fetch a blob through here instead of using a bare `src`.
  fileContentUrl: fileContentPath,
  readFileBlob: (projectId: string, filePath: string, options: ApiRequestOptions = {}) =>
    get(fileContentPath(projectId, filePath), options),
  saveFile: (projectId: string, filePath: string, content: string) =>
    put(`/api/file-tree/projects/${projectId}/file`, { filePath, content }),
  getFiles: (projectId: string, { respectGitignore = true, ...options }: ApiRequestOptions & { respectGitignore?: boolean } = {}) =>
    // Sent explicitly, not through `query`: that helper drops `false`, which
    // would silently mean "hide ignored files" no matter what the caller asked
    // for. The server compares against the string 'true'.
    get(`/api/file-tree/projects/${projectId}/files?respectGitignore=${respectGitignore ? 'true' : 'false'}`, options),

  // File operations
  createFile: (
    projectId: string,
    { path, type, name }: { path: string; type: string; name: string },
  ) => post(`/api/file-tree/projects/${projectId}/files/create`, { path, type, name }),

  renameFile: (projectId: string, { oldPath, newName }: { oldPath: string; newName: string }) =>
    put(`/api/file-tree/projects/${projectId}/files/rename`, { oldPath, newName }),

  deleteFile: (projectId: string, { path, type }: { path: string; type: string }) =>
    del(`/api/file-tree/projects/${projectId}/files`, { path, type }),

  // Uploads with a progress bar go through XMLHttpRequest, which needs the URL.
  uploadFilesUrl: (projectId: string) =>
    `/api/file-tree/projects/${encodeURIComponent(projectId)}/files/upload`,

  // Browse filesystem for project suggestions
  browseFilesystem: (dirPath: string | null = null) =>
    get(`/api/file-tree/browse-filesystem${query({ path: dirPath })}`),

  createFolder: (folderPath: string) => post('/api/file-tree/create-folder', { path: folderPath }),

  // Git endpoints. The `project` param carries the DB projectId post-migration.
  git: {
    status: (projectId: string, options: ApiRequestOptions = {}) =>
      get(`/api/git/status${query({ project: projectId })}`, options),
    diff: (projectId: string, filePath: string, options: ApiRequestOptions = {}) =>
      get(`/api/git/diff${query({ project: projectId, file: filePath })}`, options),
    commitDiff: (projectId: string, commit: string) =>
      get(`/api/git/commit-diff${query({ project: projectId, commit })}`),
    fileWithDiff: (projectId: string, filePath: string) =>
      get(`/api/git/file-with-diff${query({ project: projectId, file: filePath })}`),
    branches: (projectId: string, options: ApiRequestOptions = {}) =>
      get(`/api/git/branches${query({ project: projectId })}`, options),
    remoteStatus: (projectId: string) =>
      get(`/api/git/remote-status${query({ project: projectId })}`),
    commits: (
      projectId: string,
      { limit }: { limit?: number } = {},
      options: ApiRequestOptions = {},
    ) => get(`/api/git/commits${query({ project: projectId, limit })}`, options),
    checkout: (projectId: string, branch: string) =>
      post('/api/git/checkout', { project: projectId, branch }),
    createBranch: (projectId: string, branch: string) =>
      post('/api/git/create-branch', { project: projectId, branch }),
    deleteBranch: (projectId: string, branch: string, force = false) =>
      post('/api/git/delete-branch', { project: projectId, branch, force }),
    fetch: (projectId: string) => post('/api/git/fetch', { project: projectId }),
    pull: (projectId: string) => post('/api/git/pull', { project: projectId }),
    push: (projectId: string) => post('/api/git/push', { project: projectId }),
    publish: (projectId: string, branch: string) =>
      post('/api/git/publish', { project: projectId, branch }),
    discard: (projectId: string, file: string) =>
      post('/api/git/discard', { project: projectId, file }),
    deleteUntracked: (projectId: string, file: string) =>
      post('/api/git/delete-untracked', { project: projectId, file }),
    stage: (projectId: string, files: string[]) =>
      post('/api/git/stage', { project: projectId, files }),
    unstage: (projectId: string, files: string[]) =>
      post('/api/git/unstage', { project: projectId, files }),
    commit: (projectId: string, message: string, files: string[]) =>
      post('/api/git/commit', { project: projectId, message, files }),
    initialCommit: (projectId: string) => post('/api/git/initial-commit', { project: projectId }),
    init: (projectId: string) => post('/api/git/init', { project: projectId }),
    revertLocalCommit: (projectId: string) =>
      post('/api/git/revert-local-commit', { project: projectId }),
    generateCommitMessage: (projectId: string, files: string[], provider: string) =>
      post('/api/git/generate-commit-message', { project: projectId, files, provider }),
  },

  worktrees: {
    list: (projectId: string) => get(`/api/worktrees${query({ project: projectId })}`),
    create: (
      projectId: string,
      { branch, baseBranch }: { branch: string; baseBranch: string | null },
    ) => post('/api/worktrees/create', { project: projectId, branch, baseBranch }),
    open: (projectId: string, worktreePath: string) =>
      post('/api/worktrees/open', { project: projectId, worktreePath }),
    merge: (
      projectId: string,
      worktreePath: string,
      options: { squash?: boolean; message?: string; removeAfterMerge?: boolean },
    ) => post('/api/worktrees/merge', { project: projectId, worktreePath, ...options }),
    remove: (
      projectId: string,
      worktreePath: string,
      options: { force?: boolean; deleteBranch?: boolean },
    ) => post('/api/worktrees/remove', { project: projectId, worktreePath, ...options }),
  },

  // Task / execution-session layering. A task is the stable, user-visible work
  // unit; switching its agent keeps the same task id and records a structured
  // handoff summary instead of creating a separate top-level conversation.
  tasks: {
    list: (filters: { projectId?: string; status?: 'active' | 'archived' | 'all' } = {}) =>
      get(`/api/tasks${query(filters)}`),
    roles: () => get('/api/tasks/roles'),
    roleDetail: (roleId: string) => get(`/api/tasks/roles/${encodeURIComponent(roleId)}`),
    rolePresets: () => get('/api/tasks/role-presets'),
    defaultAgent: () => get('/api/tasks/default-agent'),
    updateDefaultAgent: (body: TaskDefaultAgent) => patch('/api/tasks/default-agent', body),
    createRole: (body: { presetId: string | null; provider: LLMProvider | null; model: string | null; note?: string; credentialId?: string | null; effort?: string | null; fastMode?: boolean; animalId?: string; accessory?: TaskRoleTemplate['accessory']; level?: TaskRoleTemplate['level']; openCodeServerId?: string; name?: string; responsibility?: string; kind?: 'boss' | 'worker' | 'solo'; disciplines?: TaskDiscipline[]; agents?: RoleAgentConfig[] }) =>
      post('/api/tasks/roles', body),
    updateRole: (roleId: string, body: { useDefaultAgent: true } | { presetId?: string | null; name?: string; responsibility?: string; kind?: 'boss' | 'worker' | 'solo'; provider?: LLMProvider | null; model?: string | null; note?: string; credentialId?: string | null; effort?: string | null; fastMode?: boolean; animalId?: string; accessory?: TaskRoleTemplate['accessory']; level?: TaskRoleTemplate['level']; openCodeServerId?: string | null; disciplines?: TaskDiscipline[]; agents?: RoleAgentConfig[] }) =>
      patch(`/api/tasks/roles/${encodeURIComponent(roleId)}`, body),
    deleteRole: (roleId: string) => del(`/api/tasks/roles/${encodeURIComponent(roleId)}`),
    requirements: (roleId?: string) => get(`/api/tasks/requirements${roleId ? `?roleId=${encodeURIComponent(roleId)}` : ''}`),
    createRequirement: (body: { roleId: string; projectId: string | null; trigger?: string; content: string; enabled?: boolean }) =>
      post('/api/tasks/requirements', body),
    updateRequirement: (requirementId: string, body: { roleId?: string; projectId?: string | null; trigger?: string; content?: string; enabled?: boolean }) =>
      patch(`/api/tasks/requirements/${encodeURIComponent(requirementId)}`, body),
    deleteRequirement: (requirementId: string) => del(`/api/tasks/requirements/${encodeURIComponent(requirementId)}`),
    create: (body: { projectId: string; title?: string; goal: string; provider: LLMProvider; model?: string; openCodeServerId?: string; roleIds?: string[]; permissionMode?: PermissionMode }) =>
      post('/api/tasks', body),
    createAuto: (body: { projectId?: string; projectPath?: string; projectIds?: string[]; projectPaths?: string[]; extraProjectPaths?: string[]; goal: string; attachments?: ChatAttachment[]; title?: string; provider?: LLMProvider; model?: string; openCodeServerId?: string; credentialId?: string | null; effort?: string | null; fastMode?: boolean; permissionMode?: PermissionMode }) => post('/api/tasks/auto', body),
    retryAuto: (taskId: string) => post(`/api/tasks/${encodeURIComponent(taskId)}/auto/retry`),
    update: (taskId: string, body: { title?: string; goal?: string; status?: 'active' | 'archived'; permissionMode?: PermissionMode }) =>
      patch(`/api/tasks/${encodeURIComponent(taskId)}`, body),
    delete: (taskId: string) => del(`/api/tasks/${encodeURIComponent(taskId)}`),
    skill: (taskId: string) => get(`/api/tasks/${encodeURIComponent(taskId)}/skill`),
    skillDownloadUrl: (taskId: string) => `/api/tasks/${encodeURIComponent(taskId)}/skill/download`,
    downloadSkill: (taskId: string) => get(`/api/tasks/${encodeURIComponent(taskId)}/skill/download`),
    saveSkill: (taskId: string, body: { name?: string } = {}) => post(`/api/tasks/${encodeURIComponent(taskId)}/skill`, body),
    message: (taskId: string, body: { content: string; attachments?: ChatAttachment[]; sessionId?: string; autoAssignRoles?: boolean; decisionEventId?: number; mode?: 'send' | 'steer' | 'queue'; permissionMode?: PermissionMode }) =>
      post(`/api/tasks/${encodeURIComponent(taskId)}/message`, body),
    // Dispatches a project-blocked queue entry now; the user accepts checkout contention.
    releaseQueuedMessage: (taskId: string, queuedEventId?: number) =>
      post(`/api/tasks/${encodeURIComponent(taskId)}/queue/release`, queuedEventId === undefined ? {} : { queuedEventId }),
    stop: (taskId: string) => post(`/api/tasks/${encodeURIComponent(taskId)}/stop`),
    stopBoss: (taskId: string, sessionId: string) => post(`/api/tasks/${encodeURIComponent(taskId)}/stop`, { sessionId }),
    history: (taskId: string, executionId?: string) =>
      get(`/api/tasks/${encodeURIComponent(taskId)}/history${query({ executionId })}`),
    // Cheap live cost for the office; refreshed on each `token_usage` push.
    cost: (taskId: string) => get(`/api/tasks/${encodeURIComponent(taskId)}/cost`),
    approvals: (taskId: string) => get(`/api/tasks/${encodeURIComponent(taskId)}/approvals`),
    resolveApproval: (taskId: string, requestId: string, body: { executionId: string; runId?: string | null; allow: boolean; updatedInput?: unknown; message?: string; rememberEntry?: string }) =>
      post(`/api/tasks/${encodeURIComponent(taskId)}/approvals/${encodeURIComponent(requestId)}`, body),
    // Resolves (and lazily creates) the task a session belongs to.
    bySession: (sessionId: string) =>
      get(`/api/tasks/by-session/${encodeURIComponent(sessionId)}`),
    detail: (taskId: string) => get(`/api/tasks/${encodeURIComponent(taskId)}`),
    // 员工工作志：delivered work records with auto-derived tags for reuse.
    workRecords: (filters: { taskId?: string | null; projectPath?: string | null; tag?: string | null; limit?: number } = {}) =>
      get(`/api/tasks/work-records${query({ ...filters })}`),
    workRecordTags: (filters: { taskId?: string | null; projectPath?: string | null } = {}) =>
      get(`/api/tasks/work-records/tags${query({ ...filters })}`),
    // Obsidian vault / ai-memory configuration shown and edited in the office UI.
    memorySettings: () => get('/api/tasks/memory-settings'),
    updateMemorySettings: (body: { vaultPath?: string | null }) => patch('/api/tasks/memory-settings', body),
    previewSwitch: (taskId: string, provider: LLMProvider, workItemId?: string) =>
      get(`/api/tasks/${encodeURIComponent(taskId)}/switch-preview${query({ provider, workItemId })}`),
    switchAgent: (taskId: string, body: {
      provider: LLMProvider;
      /** Optional model override; the server reuses the last-used or a usable one. */
      model?: string;
      openCodeServerId?: string;
      credentialId?: string | null;
      revision?: number;
      requestId?: string;
      stopCurrent?: boolean;
    }) => post(`/api/tasks/${encodeURIComponent(taskId)}/switch`, body),
    // Delegated work items (milestone 3+) and the concurrency scheduler.
    createWorkItem: (taskId: string, body: TaskWorkItemInput) =>
      post(`/api/tasks/${encodeURIComponent(taskId)}/work-items`, body),
    updateWorkItem: (workItemId: string, body: TaskWorkItemInput) =>
      patch(`/api/tasks/work-items/${encodeURIComponent(workItemId)}`, body),
    // Asks the boss to break the task into work items (detached plan turn).
    planTaskWorkItems: (taskId: string, body: { goal?: string } = {}) =>
      post(`/api/tasks/${encodeURIComponent(taskId)}/plan`, body),
    dispatchTask: (taskId: string, maxConcurrency?: number) =>
      post(`/api/tasks/${encodeURIComponent(taskId)}/dispatch`,
        maxConcurrency ? { maxConcurrency } : {}),
    integrateTask: (taskId: string) =>
      post(`/api/tasks/${encodeURIComponent(taskId)}/integrate`),
    workItem: (workItemId: string) =>
      get(`/api/tasks/work-items/${encodeURIComponent(workItemId)}`),
    stopWorkItem: (workItemId: string) =>
      post(`/api/tasks/work-items/${encodeURIComponent(workItemId)}/stop`),
    retryWorkItem: (workItemId: string, body: { provider?: LLMProvider; model?: string } = {}) =>
      post(`/api/tasks/work-items/${encodeURIComponent(workItemId)}/retry`, body),
    switchWorkItem: (workItemId: string, body: { provider: LLMProvider; model?: string; openCodeServerId?: string; credentialId?: string | null; requestId?: string }) =>
      post(`/api/tasks/work-items/${encodeURIComponent(workItemId)}/switch`, body),
    reworkWorkItem: (workItemId: string, body: { feedback: string; attachments?: ChatAttachment[]; mode?: 'send' | 'steer' | 'queue'; permissionMode?: PermissionMode }) =>
      post(`/api/tasks/work-items/${encodeURIComponent(workItemId)}/rework`, body),
    workItemChanges: (workItemId: string) =>
      get(`/api/tasks/work-items/${encodeURIComponent(workItemId)}/changes`),
    acceptWorkItem: (workItemId: string) =>
      post(`/api/tasks/work-items/${encodeURIComponent(workItemId)}/accept`),
    mergeWorkItem: (workItemId: string) =>
      post(`/api/tasks/work-items/${encodeURIComponent(workItemId)}/merge`),
    deleteWorkItem: (workItemId: string) =>
      del(`/api/tasks/work-items/${encodeURIComponent(workItemId)}`),
    // Brings one reusable worker role into an existing task as a new employee.
    addRole: (taskId: string, roleId: string) =>
      post(`/api/tasks/${encodeURIComponent(taskId)}/roles`, { roleId }),
  },

  // Provider (coding agent) endpoints — models, capabilities, sessions, MCP, skills.
  providers: {
    credentialProfiles: () => get('/api/providers/credential-profiles'),
    credentialPresets: () => get('/api/providers/credential-profiles/presets'),
    createCredentialProfile: (body: CredentialProfileInput) => post('/api/providers/credential-profiles', body),
    updateCredentialProfile: (credentialId: string, body: Partial<CredentialProfileInput>) =>
      patch(`/api/providers/credential-profiles/${encodeURIComponent(credentialId)}`, body),
    deleteCredentialProfile: (credentialId: string) =>
      del(`/api/providers/credential-profiles/${encodeURIComponent(credentialId)}`),
    credentialProfileQuota: (credentialId: string) => get(`/api/providers/credential-profiles/${encodeURIComponent(credentialId)}/quota`),
    credentialProfileModels: (credentialId: string) =>
      // `refresh=true` asks the provider for its real catalog so the role model
      // picker shows every model the key can use, not only the saved subset.
      get(`/api/providers/credential-profiles/${encodeURIComponent(credentialId)}/models?refresh=true`),
    // Queries the provider's real model endpoint for the given key/base URL so the
    // editor can offer actual model ids instead of only preset defaults.
    discoverCredentialModels: (body: { kind: CredentialProfileKind; baseUrl?: string; apiKey: string }) =>
      post('/api/providers/credential-profiles/discover-models', body),
    // Re-checks the saved key against its default model; the server persists the
    // result as the profile's verification badge.
    verifyCredentialProfile: (credentialId: string) =>
      post(`/api/providers/credential-profiles/${encodeURIComponent(credentialId)}/verify`),
    capabilities: () => get('/api/providers/capabilities'),
    accountQuota: (options?: ApiRequestOptions) => get('/api/providers/quota', options),
    // Redeems a Codex reset card. The idempotency key names one logical
    // attempt; reuse it when retrying so a dropped response cannot spend two.
    consumeCodexResetCredit: (body: { idempotencyKey: string; creditId?: string }) =>
      post('/api/providers/quota/codex/reset-credit', body),
    authStatus: (provider: string) =>
      get(`/api/providers/${encodeURIComponent(provider)}/auth/status`),
    // Gemini 网页桥：实时登录态与「打开登录窗口」。桥进程随首个请求自动拉起。
    geminiWebBridgeHealth: () => get('/api/providers/geminiweb/bridge/health'),
    openGeminiWebLogin: () => post('/api/providers/geminiweb/bridge/open-login', {}),
    // Server-stored provider API keys (masked; secrets are never returned).
    credentials: () => get('/api/providers/credentials'),
    setProviderCredentials: (provider: string, body: { apiKey?: string; envVars?: Record<string, string> }) =>
      put(`/api/providers/${encodeURIComponent(provider)}/credentials`, body),
    clearProviderCredentials: (provider: string) =>
      del(`/api/providers/${encodeURIComponent(provider)}/credentials`),

    models: (provider: string, serverId?: string) =>
      get(`/api/providers/${provider}/models${serverId ? `?serverId=${encodeURIComponent(serverId)}` : ''}`),
    createModel: (provider: string, input: unknown) =>
      post(`/api/providers/${provider}/models`, input),
    updateModel: (provider: string, recordId: string | number, input: unknown) =>
      patch(`/api/providers/${provider}/models/${recordId}`, input),
    deleteModel: (provider: string, recordId: string | number) =>
      del(`/api/providers/${provider}/models/${recordId}`),

    createSession: (payload: {
      provider: string;
      projectPath: string;
      initialMessage?: unknown;
      openCodeServerId?: string;
    }) => post('/api/providers/sessions', payload),
    openCodeServers: () => get('/api/providers/opencode/servers'),
    sessionMessages: (
      sessionId: string,
      pagination: { limit?: number | null; offset?: number } = {},
      options: ApiRequestOptions = {},
    ) => get(sessionMessagesUrl(sessionId, pagination), options),
    sessionTokenUsage: (sessionId: string) =>
      get(`/api/providers/sessions/${encodeURIComponent(sessionId)}/token-usage`),
    sessionActiveModel: (provider: string, sessionId: string) =>
      get(`/api/providers/${provider}/sessions/${encodeURIComponent(sessionId)}/active-model`),
    setSessionActiveModel: (provider: string, sessionId: string, model: string) =>
      post(`/api/providers/${provider}/sessions/${encodeURIComponent(sessionId)}/active-model`, {
        model,
      }),
    setSessionActiveEffort: (provider: string, sessionId: string, effort: string) =>
      post(`/api/providers/${provider}/sessions/${encodeURIComponent(sessionId)}/active-effort`, {
        effort,
      }),

    mcpServers: (
      provider: string,
      { scope, workspacePath }: { scope: string; workspacePath?: string },
    ) => get(`/api/providers/${provider}/mcp/servers${query({ scope, workspacePath })}`),
    saveMcpServer: (provider: string, payload: unknown) =>
      post(`/api/providers/${provider}/mcp/servers`, payload),
    deleteMcpServer: (
      provider: string,
      serverName: string,
      { scope, workspacePath }: { scope: string; workspacePath?: string },
    ) =>
      del(
        `/api/providers/${provider}/mcp/servers/${encodeURIComponent(serverName)}${query({ scope, workspacePath })}`,
      ),
    saveGlobalMcpServer: (payload: unknown) => post('/api/providers/mcp/servers/global', payload),

    skills: (provider: string, { workspacePath }: { workspacePath?: string } = {}) =>
      get(`/api/providers/${encodeURIComponent(provider)}/skills${query({ workspacePath })}`),
    saveSkills: (provider: string, payload: unknown) =>
      post(`/api/providers/${provider}/skills`, payload),
  },

  // Slash commands
  commands: {
    // `projectPath` stays optional: a workspace without a resolved path omits
    // the field entirely, which is what the server expects.
    list: (projectPath: string | undefined) => post('/api/commands/list', { projectPath }),
    execute: (payload: unknown) => post('/api/commands/execute', payload),
  },

  // Chat attachments, stored globally under ~/.cloudcli/assets
  assets: {
    localImage: (path: string, options: ApiRequestOptions = {}) =>
      get(`/api/assets/local-image${query({ path })}`, options),
    uploadFiles: (formData: FormData) =>
      authenticatedFetch('/api/assets/files', {
        method: 'POST',
        headers: {}, // Let browser set Content-Type for FormData
        body: formData,
      }),
    fileUrl: assetFilePath,
    file: (storedName: string) => get(assetFilePath(storedName)),
    image: (filename: string, options: ApiRequestOptions = {}) =>
      get(`/api/assets/images/${encodeURIComponent(filename)}`, options),
  },

  // TaskMaster endpoints — all addressed by DB projectId post-migration.
  taskmaster: {
    // Update a task
    updateTask: (projectId: string, taskId: string | number, updates: unknown) =>
      put(`/api/taskmaster/update-task/${projectId}/${taskId}`, updates),

    tasks: (projectId: string) => get(`/api/taskmaster/tasks/${encodeURIComponent(projectId)}`),
    mcpStatus: () => get('/api/taskmaster/mcp-status'),
    installationStatus: () => get('/api/taskmaster/installation-status'),

    prdFiles: (projectId: string) => get(`/api/taskmaster/prd/${encodeURIComponent(projectId)}`),
    prdFile: (projectId: string, fileName: string) =>
      get(`/api/taskmaster/prd/${encodeURIComponent(projectId)}/${encodeURIComponent(fileName)}`),
    savePrd: (projectId: string, { fileName, content }: { fileName: string; content: string }) =>
      post(`/api/taskmaster/prd/${encodeURIComponent(projectId)}`, { fileName, content }),
  },

  // User endpoints
  user: {
    gitConfig: () => get('/api/user/git-config'),
    updateGitConfig: (gitName: string, gitEmail: string) =>
      post('/api/user/git-config', { gitName, gitEmail }),
    onboardingStatus: () => get('/api/user/onboarding-status'),
    completeOnboarding: () => post('/api/user/complete-onboarding'),

    // Preferences and chat drafts live server-side so they follow the user
    // from one device to another. `savePreferences` is a merge-patch: only the
    // keys it is given are written.
    preferences: () => get('/api/user/preferences'),
    savePreferences: (updates: Record<string, unknown>) =>
      patch('/api/user/preferences', updates),
    drafts: () => get('/api/user/drafts'),
    saveDraft: (scope: string, draft: { text: string; queuedMessage?: unknown }) =>
      put('/api/user/drafts', { scope, ...draft }),
    deleteDraft: (scope: string) => del('/api/user/drafts', { scope }),
  },

  // Server-side settings: API keys, stored credentials, notifications, web push
  settings: {
    apiKeys: () => get('/api/settings/api-keys'),
    createApiKey: (keyName: string) => post('/api/settings/api-keys', { keyName }),
    deleteApiKey: (keyId: string) => del(`/api/settings/api-keys/${keyId}`),
    toggleApiKey: (keyId: string, isActive: boolean) =>
      patch(`/api/settings/api-keys/${keyId}/toggle`, { isActive }),

    credentials: (type: string) => get(`/api/settings/credentials${query({ type })}`),
    createCredential: (payload: {
      credentialName: string;
      credentialType: string;
      credentialValue: string;
      description?: string;
    }) => post('/api/settings/credentials', payload),
    deleteCredential: (credentialId: string) => del(`/api/settings/credentials/${credentialId}`),
    toggleCredential: (credentialId: string, isActive: boolean) =>
      patch(`/api/settings/credentials/${credentialId}/toggle`, { isActive }),

    notificationPreferences: () => get('/api/settings/notification-preferences'),
    saveNotificationPreferences: (preferences: unknown) =>
      put('/api/settings/notification-preferences', preferences),

    push: {
      vapidPublicKey: () => get('/api/settings/push/vapid-public-key'),
      subscribe: (subscription: { endpoint?: string; keys?: unknown }) =>
        post('/api/settings/push/subscribe', subscription),
      unsubscribe: (endpoint: string) => post('/api/settings/push/unsubscribe', { endpoint }),
    },
  },

  plugins: {
    list: () => get('/api/plugins'),
    install: (url: string) => post('/api/plugins/install', { url }),
    uninstall: (name: string) => del(`/api/plugins/${encodeURIComponent(name)}`),
    update: (name: string) => post(`/api/plugins/${encodeURIComponent(name)}/update`),
    toggle: (name: string, enabled: boolean) =>
      put(`/api/plugins/${encodeURIComponent(name)}/enable`, { enabled }),
    // Plugin bundles/icons are fetched with auth headers and handed to the
    // browser as blobs, so a bare asset URL is never requested unauthenticated.
    asset: (pluginName: string, assetFile: string) => get(pluginAssetPath(pluginName, assetFile)),
    // Exposed so the icon cache can key on the resolved asset path.
    assetUrl: pluginAssetPath,
    rpc: (pluginName: string, method: string, path: string, body?: unknown) =>
      authenticatedFetch(
        `/api/plugins/${encodeURIComponent(pluginName)}/rpc/${String(path).replace(/^\//, '')}`,
        {
          method: method || 'GET',
          ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        },
      ),
  },

  browserUse: {
    status: () => get('/api/browser-use/status'),
    settings: () => get('/api/browser-use/settings'),
    saveSettings: (settings: unknown) => put('/api/browser-use/settings', settings),
    sessions: () => get('/api/browser-use/sessions'),
    stopSession: (sessionId: string) => post(`/api/browser-use/sessions/${sessionId}/stop`),
    deleteSession: (sessionId: string) => del(`/api/browser-use/sessions/${sessionId}`),
    installRuntime: () => post('/api/browser-use/runtime/install'),
  },

  voice: {
    health: () => get('/api/voice/health'),
    transcribe: (formData: FormData, headers: Record<string, string> = {}) =>
      authenticatedFetch('/api/voice/transcribe', {
        method: 'POST',
        headers,
        body: formData,
      }),
    tts: (text: string, options: ApiRequestOptions = {}) => post('/api/voice/tts', { text }, options),
  },
};

// ---------------------------

//----------------- VOICE TRANSCRIPTION AND SPEECH ------------

/**
 * Builds a URL against the user's own OpenAI-compatible voice endpoint. Private to the
 * voice helpers below, which bypass the CloudCLI proxy when a base URL is configured.
 */
function voiceDirectUrl(baseUrl: string, path: string): string {
  return `${baseUrl.replace(/\/$/, '')}${path}`;
}

/**
 * Serializes the active voice configuration so callers can detect a settings change and
 * drop cached synthesized audio.
 */
export function voiceConfigSignature(): string {
  return JSON.stringify(readVoiceConfig());
}

/**
 * Transcribes recorded audio, posting directly to the user's configured OpenAI-compatible
 * endpoint when one is set and otherwise going through the CloudCLI voice proxy.
 */
export function transcribeVoice(blob: Blob, filename: string): Promise<Response> {
  const config = readVoiceConfig();
  const body = new FormData();

  if (config.baseUrl.trim()) {
    body.append('file', blob, filename);
    body.append('model', config.sttModel || 'whisper-1');
    return fetch(voiceDirectUrl(config.baseUrl.trim(), '/audio/transcriptions'), {
      method: 'POST',
      headers: config.apiKey ? { Authorization: `Bearer ${config.apiKey}` } : {},
      body,
    });
  }

  body.append('audio', blob, filename);
  return api.voice.transcribe(body, voiceConfigHeaders());
}

/**
 * Synthesizes speech for the given text, using the user's configured OpenAI-compatible
 * endpoint when one is set and otherwise the CloudCLI voice proxy.
 */
export function synthesizeVoice(text: string, signal: AbortSignal): Promise<Response> {
  const config = readVoiceConfig();

  if (config.baseUrl.trim()) {
    return fetch(voiceDirectUrl(config.baseUrl.trim(), '/audio/speech'), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(config.apiKey ? { Authorization: `Bearer ${config.apiKey}` } : {}),
      },
      body: JSON.stringify({
        model: config.ttsModel || 'tts-1',
        voice: config.ttsVoice || 'alloy',
        input: text,
        ...(config.ttsFormat.trim() ? { response_format: config.ttsFormat.trim() } : {}),
      }),
      signal,
    });
  }

  return api.voice.tts(text, { headers: voiceConfigHeaders(), signal });
}
