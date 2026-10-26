import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Best-effort mirror client for the local ai-memory server
 * (https://github.com/akitaonrails/ai-memory).
 *
 * ai-memory keeps a git-backed markdown wiki served over HTTP; when the server
 * is running, handoff summaries and work records are mirrored into it so any
 * agent harness on this machine can search them. Every method degrades
 * silently: an unreachable, unknown, or failing server only logs once and
 * returns a failure marker, because none of the office features depend on it.
 */

/** Environments the office module shares with ai-memory are reused here. */
type AiMemoryStatus = { configured: boolean; serverUrl: string; reachable: boolean };

let lastFailureAt = 0;
let lastLoggedFailure = 0;

const FAILURE_LOG_INTERVAL_MS = 15 * 60_000;

/** Logs server failures at most once per 15 minutes so the console is not flooded. */
function logFailure(context: string, error: unknown): void {
  const now = Date.now();
  if (now - lastLoggedFailure < FAILURE_LOG_INTERVAL_MS) return;
  lastLoggedFailure = now;
  console.warn(`[OfficeMemory] ai-memory ${context} unavailable: ${error instanceof Error ? error.message : String(error)}`);
}

/** Evaluates the server URL once per call so tests can swap the environment. */
function serverUrl(): string {
  return (process.env.AI_MEMORY_SERVER_URL ?? 'http://127.0.0.1:49374').replace(/\/+$/, '');
}

/** Reads the bearer token from the environment or the well-known token files. */
async function readToken(): Promise<string | null> {
  if (process.env.AI_MEMORY_AUTH_TOKEN) return process.env.AI_MEMORY_AUTH_TOKEN.trim();
  const candidates = [
    path.join(os.homedir(), '.local', 'share', 'ai-memory', 'auth-tokens', 'default'),
    path.join(os.homedir(), 'Library', 'Application Support', 'ai-memory', 'auth-tokens', 'default'),
  ];
  for (const candidate of candidates) {
    try {
      const token = (await fs.readFile(candidate, 'utf8')).trim();
      if (token) return token;
    } catch {
      // Try the next well-known location.
    }
  }
  return null;
}

/** Lightweight reachability probe: any HTTP response counts, only network errors do not. */
export async function probeAiMemory(): Promise<AiMemoryStatus> {
  const url = serverUrl();
  try {
    const token = await readToken();
    const response = await fetch(url, {
      method: 'GET',
      headers: token ? { Authorization: `Bearer ${token}` } : {},
      signal: AbortSignal.timeout(1500),
    });
    // Any HTTP response (including 401/404) proves a server is listening.
    return { configured: true, serverUrl: url, reachable: true };
  } catch (error) {
    logFailure('probe', error);
    return { configured: false, serverUrl: url, reachable: false };
  }
}

/** Writes one wiki page; returns 'stored' | 'unavailable' | 'failed'. */
export async function writeAiMemoryPage(page: { path: string; content: string }): Promise<'stored' | 'unavailable' | 'failed'> {
  const url = serverUrl();
  try {
    const token = await readToken();
    const response = await fetch(`${url}/admin/write-page`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify({ path: page.path, content: page.content }),
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) {
      logFailure(`write ${page.path}`, new Error(`HTTP ${response.status}`));
      if (response.status >= 500) throw new Error(`HTTP ${response.status}`);
      return 'failed';
    }
    return 'stored';
  } catch (error) {
    logFailure(`write ${page.path}`, error);
    return 'unavailable';
  }
}

/**
 * Searches the wiki; returns short page summaries or an empty array when the
 * server is unavailable. Shapes are read defensively because the endpoint's
 * payload may evolve independently of this client.
 */
export async function searchAiMemory(query: string, limit = 5): Promise<Array<{ path?: string; title?: string; abstract?: string }>> {
  const url = serverUrl();
  try {
    const token = await readToken();
    const response = await fetch(`${url}/admin/search?q=${encodeURIComponent(query)}&n=${limit}`, {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
      signal: AbortSignal.timeout(4000),
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const body = (await response.json()) as unknown;
    const items = Array.isArray(body)
      ? body
      : Array.isArray((body as { results?: unknown }).results)
        ? (body as { results: unknown[] }).results
        : Array.isArray((body as { hits?: unknown }).hits)
          ? (body as { hits: unknown[] }).hits
          : [];
    return items.slice(0, limit).map((item) => {
      const record = item as { path?: unknown; title?: unknown; abstract?: unknown; snippet?: unknown };
      return {
        ...(typeof record.path === 'string' ? { path: record.path } : {}),
        ...(typeof record.title === 'string' ? { title: record.title } : {}),
        ...(typeof record.abstract === 'string' ? { abstract: record.abstract } : typeof record.snippet === 'string' ? { abstract: record.snippet } : {}),
      };
    });
  } catch (error) {
    logFailure('search', error);
    return [];
  }
}
