import type { Project } from '@/shared/types';

/**
 * Bump when the cached `Project`/`ProjectSession` shape changes so entries
 * written by an older frontend are ignored instead of crashing the renderer.
 *
 * Version 2 stores every agent's sessions for a project under one key; version
 * 1 kept one snapshot per agent, which would hide the other agents' chats.
 */
const PROJECTS_CACHE_VERSION = 2;

/** Most sessions kept per project in the snapshot, so one huge project cannot exhaust the storage quota. */
const MAX_CACHED_SESSIONS_PER_PROJECT = 100;

const CACHE_KEY = `cloudcli-projects-cache-v${PROJECTS_CACHE_VERSION}`;

/** Trims the snapshot to the fields the sidebar needs before persisting. */
const toPersistableProjects = (projects: Project[]): Project[] =>
  projects.map((project) => ({
    ...project,
    sessions: Array.isArray(project.sessions)
      ? project.sessions.slice(0, MAX_CACHED_SESSIONS_PER_PROJECT)
      : project.sessions,
  }));

/**
 * Reads the last project/session snapshot.
 *
 * Used by `useProjectsState` to seed the sidebar from localStorage so a slow
 * connection (for example a phone over Tailscale) paints the session list
 * immediately while `/api/projects` is still in flight. Returns an empty array
 * when nothing valid is cached or storage is unavailable.
 */
export function readCachedProjects(): Project[] {
  try {
    const raw = localStorage.getItem(CACHE_KEY);
    if (!raw) {
      return [];
    }

    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed as Project[] : [];
  } catch {
    return [];
  }
}

/**
 * Persists the latest project/session snapshot.
 *
 * An empty list clears the snapshot instead of keeping the previous one, so a
 * session or project deleted locally cannot be resurrected from a stale cache
 * on the next cold start.
 *
 * Best-effort: quota errors and unavailable storage are swallowed because the
 * cache only accelerates the next paint and never replaces the network result.
 */
export function writeCachedProjects(projects: Project[]): void {
  try {
    if (!Array.isArray(projects) || projects.length === 0) {
      localStorage.removeItem(CACHE_KEY);
      return;
    }

    localStorage.setItem(CACHE_KEY, JSON.stringify(toPersistableProjects(projects)));
  } catch {
    // Ignore quota and serialization errors; the network result remains authoritative.
  }
}
