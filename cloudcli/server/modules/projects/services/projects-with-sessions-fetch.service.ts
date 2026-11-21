import fs from 'node:fs/promises';
import path from 'node:path';

import { projectsDb, sessionsDb } from '@/modules/database/index.js';
import {
  credentialProfilesService,
  sessionReadService,
  sessionSynchronizerService,
  sessionTranscriptService,
} from '@/modules/providers/index.js';
import { WS_OPEN_STATE, connectedClients } from '@/modules/websocket/index.js';
import type { LLMProvider, RealtimeClientConnection, SessionRunOutcome } from '@/shared/types.js';
import { AppError } from '@/shared/utils.js';

type SessionSummary = {
  id: string;
  provider: string;
  summary: string;
  messageCount: number;
  lastActivity: string;
  /** Whether the session produced output after the requesting user last read it; drives the sidebar's unread dot. */
  hasUnread?: boolean;
  /** Why the most recent run did not succeed; an unread `error` turns the sidebar's completion dot red. */
  lastRunOutcome?: SessionRunOutcome | null;
  /** Whether the provider transcript is gone, so opening the session shows nothing; drives the sidebar's missing-history marker. */
  transcriptMissing?: boolean;
};

type SessionRepositoryRow = {
  provider: string;
  session_id: string;
  provider_session_id?: string | null;
  jsonl_path?: string | null;
  custom_name?: string | null;
  updated_at?: string | null;
  created_at?: string | null;
  last_run_outcome?: string | null;
};

export type ProjectListItem = {
  projectId: string;
  path: string;
  displayName: string;
  fullPath: string;
  provider: LLMProvider | null;
  isStarred: boolean;
  sessions: SessionSummary[];
  sessionMeta: {
    hasMore: boolean;
    total: number;
  };
};

export type ArchivedProjectListItem = ProjectListItem & {
  isArchived: true;
};

type ProgressUpdate = {
  phase: 'loading' | 'complete';
  current: number;
  total: number;
  currentProject?: string;
};

type GetProjectsWithSessionsOptions = {
  skipSynchronization?: boolean;
  sessionsLimit?: number;
  sessionsOffset?: number;
  provider?: string;
  /** Authenticated user whose read markers decide each session's `hasUnread`; omitted for internal callers that do not render the sidebar. */
  userId?: number;
};

type SessionPaginationOptions = {
  limit?: number;
  offset?: number;
  provider?: string;
  /** Authenticated user whose read markers decide each session's `hasUnread`. */
  userId?: number;
};

type ProjectSessionsPageResult = {
  sessions: SessionSummary[];
  total: number;
  hasMore: boolean;
};

export type ProjectSessionsPageApiView = {
  projectId: string;
  sessions: SessionSummary[];
  sessionMeta: {
    hasMore: boolean;
    total: number;
  };
};

const DEFAULT_PROJECT_SESSIONS_PAGE_SIZE = 20;
const MAX_PROJECT_SESSIONS_PAGE_SIZE = 200;

/**
 * Generate better display name from path.
 */
export async function generateDisplayName(projectName: string, actualProjectDir: string | null = null): Promise<string> {
  // Use actual project directory if provided, otherwise decode from project name.
  const projectPath = actualProjectDir || projectName.replace(/-/g, '/');

  // Try to read package.json from the project path.
  try {
    const packageJsonPath = path.join(projectPath, 'package.json');
    const packageData = await fs.readFile(packageJsonPath, 'utf8');
    const packageJson = JSON.parse(packageData) as { name?: string };

    // Return the name from package.json if it exists.
    if (packageJson.name) {
      return packageJson.name;
    }
  } catch {
    // Fall back to path-based naming if package.json doesn't exist or can't be read.
  }

  // If it starts with /, it's an absolute path.
  if (projectPath.startsWith('/')) {
    const parts = projectPath.split('/').filter(Boolean);
    // Return only the last folder name.
    return parts[parts.length - 1] || projectPath;
  }

  return projectPath;
}

function normalizeSessionPagination(options: SessionPaginationOptions = {}): { limit: number; offset: number } {
  const rawLimit = Number.isFinite(options.limit) ? Math.floor(Number(options.limit)) : DEFAULT_PROJECT_SESSIONS_PAGE_SIZE;
  const rawOffset = Number.isFinite(options.offset) ? Math.floor(Number(options.offset)) : 0;

  return {
    limit: Math.min(Math.max(1, rawLimit), MAX_PROJECT_SESSIONS_PAGE_SIZE),
    offset: Math.max(0, rawOffset),
  };
}

/** Narrows a repository row to the fields the transcript-availability check reads. */
function toTranscriptCandidate(row: SessionRepositoryRow) {
  return {
    sessionId: row.session_id,
    provider: row.provider,
    providerSessionId: row.provider_session_id ?? null,
    jsonlPath: row.jsonl_path ?? null,
  };
}

function normalizeRunOutcome(raw: string | null | undefined): SessionRunOutcome | null {
  return raw === 'error' || raw === 'interrupted' ? raw : null;
}

function mapSessionRowToSummary(row: SessionRepositoryRow, missingTranscripts: Set<string>): SessionSummary {
  return {
    id: row.session_id,
    provider: row.provider,
    summary: row.custom_name || '',
    messageCount: 0,
    lastActivity: row.updated_at ?? row.created_at ?? new Date().toISOString(),
    lastRunOutcome: normalizeRunOutcome(row.last_run_outcome),
    ...(missingTranscripts.has(row.session_id) ? { transcriptMissing: true } : {}),
  };
}

async function readProjectSessionsIncludingArchived(
  projectPath: string,
  options: Pick<SessionPaginationOptions, 'userId'> = {},
): Promise<ProjectSessionsPageResult> {
  const rows = (sessionsDb.getSessionsByProjectPathIncludingArchived(projectPath) as SessionRepositoryRow[])
    .filter((row) => credentialProfilesService.canAccessSession(options.userId ?? null, row.session_id));
  const missingTranscripts = await sessionTranscriptService.findMissingTranscripts(rows.map(toTranscriptCandidate));
  const sessions = rows.map((row) => mapSessionRowToSummary(row, missingTranscripts));

  return {
    sessions: options.userId === undefined
      ? sessions
      : sessionReadService.attachUnread(options.userId, sessions, (session) => session.id),
    total: rows.length,
    hasMore: false,
  };
}

/**
 * Reads one paginated project session slice from the DB and groups rows by provider.
 */
async function readProjectSessionsPageByPath(
  projectPath: string,
  options: SessionPaginationOptions = {},
): Promise<ProjectSessionsPageResult> {
  const pagination = normalizeSessionPagination(options);
  const allRows = sessionsDb.getSessionsByProjectPathPage(
    projectPath,
    sessionsDb.countSessionsByProjectPath(projectPath, options.provider),
    0,
    options.provider,
  ) as SessionRepositoryRow[];
  // ponytail: filter before pagination so private rows cannot leak counts or
  // create empty pages; move the owner filter into SQL if histories grow large.
  const visibleRows = allRows.filter((row) => credentialProfilesService.canAccessSession(options.userId ?? null, row.session_id));
  const total = visibleRows.length;
  const rows = visibleRows.slice(pagination.offset, pagination.offset + pagination.limit);
  const missingTranscripts = await sessionTranscriptService.findMissingTranscripts(rows.map(toTranscriptCandidate));
  const sessions = rows.map((row) => mapSessionRowToSummary(row, missingTranscripts));

  return {
    sessions: options.userId === undefined
      ? sessions
      : sessionReadService.attachUnread(options.userId, sessions, (session) => session.id),
    total,
    hasMore: pagination.offset + rows.length < total,
  };
}

// Broadcast progress to all connected WebSocket clients.
// Uses the unified `kind` envelope like every other websocket frame.
function broadcastProgress(progress: ProgressUpdate) {
  const message = JSON.stringify({
    kind: 'loading_progress',
    ...progress,
  });

  connectedClients.forEach((client: RealtimeClientConnection) => {
    if (client.readyState === WS_OPEN_STATE) {
      client.send(message);
    }
  });
}

/**
 * Refreshes the provider session index without holding the sidebar request open.
 *
 * The client polls `/api/projects` every few seconds. Awaiting a full provider
 * scan here meant one slow or blocked transcript kept every project, chat
 * history, and message-send request waiting behind it. The index is already
 * populated at startup and kept current by the file watcher, so a scan is only
 * a background refresh; the next poll picks up whatever it indexed.
 */
function refreshSessionIndexInBackground(): void {
  void sessionSynchronizerService.synchronizeSessions().catch((error) => {
    const message = error instanceof Error ? error.message : String(error);
    console.warn('[Projects] Background session synchronization failed', { error: message });
  });
}

/**
 * Reads all projects from DB and returns normalized session summaries.
 */
export async function getProjectsWithSessions(
  options: GetProjectsWithSessionsOptions = {}
): Promise<ProjectListItem[]> {
  if (!options.skipSynchronization) {
    refreshSessionIndexInBackground();
  }

  const projectRows = projectsDb.getProjectPaths();
  const totalProjects = projectRows.length;
  const projects: ProjectListItem[] = [];
  let processedProjects = 0;

  for (const row of projectRows) {
    processedProjects += 1;

    const projectId = row.project_id;
    const projectPath = row.project_path;

    // Existing projects without an assigned provider belong to Claude when empty.
    // Once sessions exist, each provider sees only projects with its sessions.
    if (options.provider &&
        sessionsDb.countSessionsByProjectPath(projectPath, options.provider) === 0 &&
        (sessionsDb.countSessionsByProjectPath(projectPath) > 0 ||
          (row.provider ?? 'claude') !== options.provider)) {
      continue;
    }

    broadcastProgress({
      phase: 'loading',
      current: processedProjects,
      total: totalProjects,
      currentProject: projectPath,
    });

    const displayName =
      row.custom_project_name && row.custom_project_name.trim().length > 0
        ? row.custom_project_name
        : await generateDisplayName(path.basename(projectPath) || projectPath, projectPath);

    const sessionsPage = await readProjectSessionsPageByPath(projectPath, {
      limit: options.sessionsLimit,
      offset: options.sessionsOffset,
      provider: options.provider,
      userId: options.userId,
    });

    projects.push({
      projectId,
      path: projectPath,
      displayName,
      fullPath: projectPath,
      provider: row.provider,
      isStarred: Boolean(row.isStarred),
      sessions: sessionsPage.sessions,
      sessionMeta: {
        hasMore: sessionsPage.hasMore,
        total: sessionsPage.total,
      },
    });
  }

  broadcastProgress({
    phase: 'complete',
    current: totalProjects,
    total: totalProjects,
  });

  return projects;
}

/**
 * Reads archived projects from DB and includes every session row for each
 * project path, because an archived workspace should surface all preserved
 * conversation history in the archive view regardless of each session's flag.
 */
export async function getArchivedProjectsWithSessions(
  options: Pick<GetProjectsWithSessionsOptions, 'skipSynchronization' | 'userId'> = {},
): Promise<ArchivedProjectListItem[]> {
  if (!options.skipSynchronization) {
    refreshSessionIndexInBackground();
  }

  const projectRows = projectsDb.getArchivedProjectPaths();

  const archivedProjects: ArchivedProjectListItem[] = [];

  for (const row of projectRows) {
    const displayName =
      row.custom_project_name && row.custom_project_name.trim().length > 0
        ? row.custom_project_name
        : await generateDisplayName(path.basename(row.project_path) || row.project_path, row.project_path);

    const sessionsPage = await readProjectSessionsIncludingArchived(row.project_path, {
      userId: options.userId,
    });

    archivedProjects.push({
      projectId: row.project_id,
      path: row.project_path,
      displayName,
      fullPath: row.project_path,
      provider: row.provider,
      isStarred: Boolean(row.isStarred),
      isArchived: true,
      sessions: sessionsPage.sessions,
      sessionMeta: {
        hasMore: sessionsPage.hasMore,
        total: sessionsPage.total,
      },
    });
  }

  return archivedProjects;
}

/**
 * Loads one paginated session slice for a specific project id.
 */
export async function getProjectSessionsPage(
  projectId: string,
  options: SessionPaginationOptions = {},
): Promise<ProjectSessionsPageApiView> {
  const projectRow = projectsDb.getProjectById(projectId);
  if (!projectRow) {
    throw new AppError(`Project "${projectId}" was not found.`, {
      code: 'PROJECT_NOT_FOUND',
      statusCode: 404,
    });
  }

  const sessionsPage = await readProjectSessionsPageByPath(projectRow.project_path, options);
  return {
    projectId: projectRow.project_id,
    sessions: sessionsPage.sessions,
    sessionMeta: {
      hasMore: sessionsPage.hasMore,
      total: sessionsPage.total,
    },
  };
}
