import fsp from 'node:fs/promises';

import type { FetchHistoryResult } from '@/shared/types.js';

/**
 * Full-transcript cache for session history reads.
 *
 * Every provider history reader materializes the complete normalized
 * transcript and then slices out the requested page, so serving a 20-row page
 * of a large session re-read and re-parsed the whole transcript file on every
 * request — opening a session, each older page while scrolling up, and every
 * post-turn refresh. For a multi-megabyte JSONL that is most of a second of
 * CPU per request.
 *
 * Entries are keyed by app session id and validated with one `stat` per
 * request against the identity (path + mtime + size) of every file the reader
 * parsed. That is normally the transcript itself, but a paginated provider such
 * as Codex stitches an earlier rollout onto its own rows, so the ancestor is a
 * validation input too — otherwise a page cached with the prefix would survive
 * the ancestor being archived, renamed, or changed. Anything that rewrites
 * history (a new turn, an edit, a rewind, a fork) touches one of those files
 * and invalidates naturally; no explicit invalidation hooks exist or are needed.
 *
 * Only history readers that read files themselves may use this cache — callers
 * pass `transcriptPath: null` for providers whose messages live elsewhere
 * (Cursor's store.db, OpenCode's shared SQLite), which bypasses caching
 * entirely.
 */

type FileIdentity = {
  path: string;
  mtimeMs: number;
  /** File size in bytes; contributes to the entry's cost against the byte budget. */
  size: number;
};

type CacheEntry = {
  transcript: FileIdentity;
  /** Extra files the provider's reader also parsed, oldest first. */
  dependencies: FileIdentity[];
  full: FetchHistoryResult;
};

type GetFullHistoryArgs = {
  sessionId: string;
  /** Path of the file the provider's history reader actually parses, or null to bypass. */
  transcriptPath: string | null | undefined;
  /** Loads the complete transcript (`limit: null, offset: 0`) from the provider. */
  loadFull: () => Promise<FetchHistoryResult>;
  /**
   * Resolves the extra transcript files the provider reads besides
   * `transcriptPath`. Called only on a cache miss, so a hit costs one `stat`
   * per recorded file and no header reads. A path that cannot be stat'ed makes
   * `getFullHistory` bypass the cache for that request: a degraded read (a
   * paginated fork whose ancestor is unavailable) is never pinned.
   */
  resolveDependencyPaths?: () => Promise<string[]>;
};

/**
 * A transcript entry's heap cost is roughly the files it was parsed from, so
 * the budget is expressed in file bytes. The newest entry is always retained
 * even when it alone exceeds the budget — evicting it would just re-parse the
 * same file on the next request.
 */
const MAX_CACHED_TRANSCRIPT_FILE_BYTES = 256 * 1024 * 1024;
const MAX_CACHE_ENTRIES = 8;

async function readFileIdentity(filePath: string): Promise<FileIdentity | null> {
  try {
    const stat = await fsp.stat(filePath);
    if (!stat.isFile()) {
      return null;
    }
    return { path: filePath, mtimeMs: stat.mtimeMs, size: stat.size };
  } catch {
    return null;
  }
}

function identitiesMatch(left: FileIdentity, right: FileIdentity): boolean {
  return left.path === right.path && left.mtimeMs === right.mtimeMs && left.size === right.size;
}

function entryCost(entry: CacheEntry): number {
  return entry.dependencies.reduce((total, dependency) => total + dependency.size, entry.transcript.size);
}

export function createSessionHistoryCache(
  maxTotalFileBytes = MAX_CACHED_TRANSCRIPT_FILE_BYTES,
  maxEntries = MAX_CACHE_ENTRIES,
) {
  const entries = new Map<string, CacheEntry>();
  const pendingLoads = new Map<string, Promise<FetchHistoryResult>>();

  function evictOverBudget(): void {
    let totalBytes = 0;
    for (const entry of entries.values()) {
      totalBytes += entryCost(entry);
    }
    for (const key of entries.keys()) {
      if (entries.size <= 1 || (totalBytes <= maxTotalFileBytes && entries.size <= maxEntries)) {
        break;
      }
      totalBytes -= entryCost(entries.get(key)!);
      entries.delete(key);
    }
  }

  /**
   * Returns the session's full transcript through the cache, or null when the
   * session is not cacheable (no transcript path, or a backing file cannot be
   * stat'ed) — the caller then falls back to a plain provider read.
   */
  return {
    async getFullHistory({ sessionId, transcriptPath, loadFull, resolveDependencyPaths }: GetFullHistoryArgs): Promise<FetchHistoryResult | null> {
      if (!transcriptPath) {
        return null;
      }

      const transcript = await readFileIdentity(transcriptPath);
      if (!transcript) {
        entries.delete(sessionId);
        return null;
      }

      const cached = entries.get(sessionId);
      if (cached && identitiesMatch(cached.transcript, transcript)) {
        const dependenciesUnchanged = await Promise.all(
          cached.dependencies.map((dependency) => readFileIdentity(dependency.path)),
        );
        if (dependenciesUnchanged.every((identity, index) => identity && identitiesMatch(identity, cached.dependencies[index]))) {
          // Re-insert to mark as most recently used.
          entries.delete(sessionId);
          entries.set(sessionId, cached);
          return cached.full;
        }
      }

      // Concurrent requests for the same session share one parse. The file may
      // gain rows while the load runs; the pre-load stat is what the entry is
      // keyed by, so the next request would see a changed stat and re-read.
      const pending = pendingLoads.get(sessionId);
      if (pending) {
        return pending;
      }

      const load = (async (): Promise<FetchHistoryResult> => {
        const dependencies: FileIdentity[] = [];
        if (resolveDependencyPaths) {
          for (const dependencyPath of await resolveDependencyPaths()) {
            const identity = await readFileIdentity(dependencyPath);
            if (!identity) {
              // A file the reader wanted is unavailable; let it read and
              // degrade, but do not cache the degraded result.
              entries.delete(sessionId);
              return loadFull();
            }
            dependencies.push(identity);
          }
        }

        const full = await loadFull();
        entries.delete(sessionId);
        entries.set(sessionId, { transcript, dependencies, full });
        evictOverBudget();
        return full;
      })();
      pendingLoads.set(sessionId, load);
      try {
        return await load;
      } finally {
        pendingLoads.delete(sessionId);
      }
    },
  };
}

export const sessionHistoryCache = createSessionHistoryCache();
