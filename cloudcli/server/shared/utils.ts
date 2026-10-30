import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import {
  access,
  lstat,
  mkdir,
  readFile,
  readdir,
  readlink,
  realpath,
  stat,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

import type { NextFunction, Request, RequestHandler, Response } from 'express';

import { parseFrontMatter } from '@/shared/frontmatter.js';
import type {
  AnyRecord,
  ApiSuccessShape,
  AppErrorOptions,
  NormalizedMessage,
  OpenCodeServerConfig,
  PermissionMode,
  ProviderCurrentActiveModel,
  ProviderModelsDefinition,
  ProviderSkillSource,
  SubagentActivity,
  TaskRoleTemplate,
  WorkspacePathValidationResult,
} from '@/shared/types.js';

//----------------- ROLE EXECUTION CONFIGURATION ------------
/**
 * Tasks and worker retries compare this stable key before resolving models.
 * It contains only editable agent settings and their effective model preference,
 * so cosmetic edits, provider-resolved defaults and task overrides do not force
 * a new execution. Credential profiles own their runtime instance separately.
 */
export function roleAgentConfiguration(role: TaskRoleTemplate): string {
  // The scalar fields describe the primary Agent; the chain adds every ordered backup.
  const chain = (role.agents ?? []).map((agent) => [agent.provider, agent.credentialId ?? null, agent.model ?? null, agent.openCodeServerId ?? null, agent.effort ?? null, agent.fastMode === true]);
  return JSON.stringify([role.provider, role.credentialId, role.model, role.effectiveModel ?? role.model, role.credentialId ? null : role.openCodeServerId, role.effort, role.fastMode, chain]);
}

// ---------------------------
//----------------- TASK PERMISSION MODE ------------
/**
 * Permission mode a task uses when the user has not chosen one.
 *
 * Edits are auto-approved and read-only inspection no longer raises an approval,
 * which is what an office task is expected to do by default. Higher-risk
 * commands still follow the provider's own configuration.
 */
export const DEFAULT_TASK_PERMISSION_MODE: PermissionMode = 'acceptEdits';

/** Permission modes the office accepts from clients; mirrors the provider capability matrix. */
export const TASK_PERMISSION_MODES: readonly PermissionMode[] = ['default', 'auto', 'acceptEdits', 'bypassPermissions', 'plan'];

/** Narrows an arbitrary value to a supported task permission mode, or undefined when unsupported. */
export function readTaskPermissionMode(value: unknown): PermissionMode | undefined {
  return typeof value === 'string' && (TASK_PERMISSION_MODES as readonly string[]).includes(value) ? value as PermissionMode : undefined;
}

// ---------------------------

//----------------- ENVIRONMENT UTILITIES ------------
/**
 * Indicates whether the backend is running in hosted Platform mode rather than
 * self-hosted OSS mode. The server bootstrap, Agent, Auth, and Browser Use
 * modules use this shared flag to keep environment-dependent behavior aligned.
 * Environment variables must be loaded before this module is evaluated.
 */
export const IS_PLATFORM = process.env.VITE_IS_PLATFORM === 'true';

// ---------------------------
//----------------- NORMALIZED MESSAGE HELPER INPUT TYPES ------------
/**
 * Input payload accepted by `createNormalizedMessage`.
 *
 * Callers provide provider-specific fields plus the required `kind/provider`
 * pair; this helper fills missing envelope fields (`id`, `sessionId`,
 * `timestamp`) in a consistent way.
 */
type NormalizedMessageInput =
  {
    kind: NormalizedMessage['kind'];
    provider: NormalizedMessage['provider'];
    id?: string | null;
    sessionId?: string | null;
    timestamp?: string | null;
  } & Record<string, unknown>;

// ---------------------------
//----------------- HTTP HANDLER UTILITIES ------------
/**
 * Wraps arbitrary data in the standard API success envelope.
 *
 * Use this helper in route handlers to keep successful JSON responses consistent
 * across endpoints.
 */
export function createApiSuccessResponse<TData>(
  data: TData,
): ApiSuccessShape<TData> {
  return {
    success: true,
    data,
  };
}

/**
 * Converts an async Express handler into a standard `RequestHandler` and routes
 * rejected promises to Express error middleware.
 *
 * Use this to avoid repeating `try/catch(next)` in every async route.
 */
export function asyncHandler(
  handler: (req: Request, res: Response, next: NextFunction) => Promise<unknown>
): RequestHandler {
  return (req, res, next) => {
    void Promise.resolve(handler(req, res, next)).catch(next);
  };
}

// ---------------------------
//----------------- SHARED ERROR UTILITIES ------------
/**
 * Shared application error with HTTP status and machine-readable code metadata.
 *
 * Throw this from service/route layers when the caller should receive a
 * controlled error response rather than a generic 500.
 */
export class AppError extends Error {
  readonly code: string;
  readonly statusCode: number;
  readonly details?: unknown;

  constructor(message: string, options: AppErrorOptions = {}) {
    super(message);
    this.name = 'AppError';
    this.code = options.code ?? 'INTERNAL_ERROR';
    this.statusCode = options.statusCode ?? 500;
    this.details = options.details;
  }
}

// ---------------------------
//----------------- WORKSPACE PATH VALIDATION UTILITIES ------------
/**
 * Root directory that all workspace/project paths must stay under.
 *
 * This is resolved from `WORKSPACES_ROOT` when configured; otherwise it falls
 * back to the current user's home directory.
 */
export const WORKSPACES_ROOT = process.env.WORKSPACES_ROOT || os.homedir();

/**
 * System-critical paths that must never be used as workspace roots.
 *
 * The validation helper blocks these values directly and also blocks paths
 * nested under them (with explicit allow-list exceptions where necessary).
 */
export const FORBIDDEN_WORKSPACE_PATHS = [
  // Unix
  '/',
  '/etc',
  '/bin',
  '/sbin',
  '/usr',
  '/dev',
  '/proc',
  '/sys',
  '/var',
  '/boot',
  '/root',
  '/lib',
  '/lib64',
  '/opt',
  '/tmp',
  '/run',
  // Windows
  'C:\\Windows',
  'C:\\Program Files',
  'C:\\Program Files (x86)',
  'C:\\ProgramData',
  'C:\\System Volume Information',
  'C:\\$Recycle.Bin',
];

function stripWindowsLongPathPrefix(inputPath: string): string {
  if (inputPath.startsWith('\\\\?\\UNC\\')) {
    return `\\\\${inputPath.slice('\\\\?\\UNC\\'.length)}`;
  }

  if (inputPath.startsWith('\\\\?\\')) {
    return inputPath.slice('\\\\?\\'.length);
  }

  return inputPath;
}

function shouldUseWindowsPathNormalization(inputPath: string): boolean {
  if (process.platform === 'win32') {
    return true;
  }

  return inputPath.startsWith('\\\\') || /^[a-zA-Z]:([\\/]|$)/.test(inputPath);
}

/**
 * Canonicalizes project/workspace paths for stable DB keys and comparisons.
 *
 * Normalization rules:
 * - trim whitespace
 * - strip Windows long-path prefixes (`\\?\` and `\\?\UNC\`)
 * - normalize path separators and dot segments
 * - trim trailing separators except for filesystem roots
 */
export function normalizeProjectPath(inputPath: string): string {
  if (typeof inputPath !== 'string') {
    return '';
  }

  const trimmed = inputPath.trim();
  if (!trimmed) {
    return '';
  }

  const withoutLongPrefix = stripWindowsLongPathPrefix(trimmed);
  const useWindowsPathRules = shouldUseWindowsPathNormalization(withoutLongPrefix);
  const normalized = useWindowsPathRules
    ? path.win32.normalize(withoutLongPrefix)
    : path.posix.normalize(withoutLongPrefix);

  if (!normalized) {
    return '';
  }

  const parser = useWindowsPathRules ? path.win32 : path.posix;
  const root = parser.parse(normalized).root;
  if (normalized === root) {
    return normalized;
  }

  return normalized.replace(/[\\/]+$/, '');
}

/**
 * Validates that a user-supplied workspace path is safe to use.
 *
 * Call this before any filesystem mutation that creates or registers projects.
 * The function resolves symlinks, enforces `WORKSPACES_ROOT` containment, and
 * blocks known system directories.
 */
export async function validateWorkspacePath(requestedPath: string): Promise<WorkspacePathValidationResult> {
  try {
    const normalizedRequestedPath = normalizeProjectPath(requestedPath);
    if (!normalizedRequestedPath) {
      return {
        valid: false,
        error: 'Workspace path is required',
      };
    }

    const absolutePath = path.resolve(normalizedRequestedPath);
    const normalizedPath = normalizeProjectPath(absolutePath);

    if (FORBIDDEN_WORKSPACE_PATHS.includes(normalizedPath) || normalizedPath === '/') {
      return {
        valid: false,
        error: 'Cannot use system-critical directories as workspace locations',
      };
    }

    for (const forbiddenPath of FORBIDDEN_WORKSPACE_PATHS) {
      const normalizedForbiddenPath = normalizeProjectPath(forbiddenPath);
      if (
        normalizedPath === normalizedForbiddenPath
        || normalizedPath.startsWith(`${normalizedForbiddenPath}${path.sep}`)
      ) {
        // Allow specific user-writable folders under /var.
        if (
          normalizedForbiddenPath === '/var'
          && (normalizedPath.startsWith('/var/tmp') || normalizedPath.startsWith('/var/folders'))
        ) {
          continue;
        }

        return {
          valid: false,
          error: `Cannot create workspace in system directory: ${forbiddenPath}`,
        };
      }
    }

    let resolvedPath = normalizeProjectPath(absolutePath);
    try {
      await access(absolutePath);
      resolvedPath = normalizeProjectPath(await realpath(absolutePath));
    } catch (error) {
      const fileError = error as NodeJS.ErrnoException;
      if (fileError.code !== 'ENOENT') {
        throw fileError;
      }

      const parentPath = path.dirname(absolutePath);
      try {
        const parentRealPath = await realpath(parentPath);
        resolvedPath = normalizeProjectPath(path.join(parentRealPath, path.basename(absolutePath)));
      } catch (parentError) {
        const parentFileError = parentError as NodeJS.ErrnoException;
        if (parentFileError.code !== 'ENOENT') {
          throw parentFileError;
        }
      }
    }

    const resolvedWorkspaceRoot = normalizeProjectPath(await realpath(WORKSPACES_ROOT));
    if (
      !resolvedPath.startsWith(`${resolvedWorkspaceRoot}${path.sep}`)
      && resolvedPath !== resolvedWorkspaceRoot
    ) {
      return {
        valid: false,
        error: `Workspace path must be within the allowed workspace root: ${WORKSPACES_ROOT}`,
      };
    }

    try {
      await access(absolutePath);
      const pathStats = await lstat(absolutePath);
      if (pathStats.isSymbolicLink()) {
        const symlinkTarget = await readlink(absolutePath);
        const resolvedSymlinkPath = path.resolve(path.dirname(absolutePath), symlinkTarget);
        const realSymlinkPath = await realpath(resolvedSymlinkPath);
        if (
          !realSymlinkPath.startsWith(`${resolvedWorkspaceRoot}${path.sep}`)
          && realSymlinkPath !== resolvedWorkspaceRoot
        ) {
          return {
            valid: false,
            error: 'Symlink target is outside the allowed workspace root',
          };
        }
      }
    } catch (error) {
      const fileError = error as NodeJS.ErrnoException;
      if (fileError.code !== 'ENOENT') {
        throw fileError;
      }
    }

    return {
      valid: true,
      resolvedPath,
    };
  } catch (error) {
    return {
      valid: false,
      error: `Path validation failed: ${(error as Error).message}`,
    };
  }
}

// ---------------------------
//----------------- NORMALIZED PROVIDER MESSAGE UTILITIES ------------
/**
 * Generates a stable unique id for normalized provider messages.
 */
export function generateMessageId(prefix = 'msg'): string {
  return `${prefix}_${randomUUID()}`;
}

/**
 * Creates a normalized provider message and fills the shared envelope fields.
 *
 * Provider adapters and live SDK handlers pass through provider-specific fields,
 * while this helper guarantees every emitted event has an id, session id,
 * timestamp, and provider marker.
 */
export function createNormalizedMessage(fields: NormalizedMessageInput): NormalizedMessage {
  return {
    ...fields,
    id: fields.id || generateMessageId(fields.kind),
    sessionId: fields.sessionId || '',
    timestamp: fields.timestamp || new Date().toISOString(),
    provider: fields.provider,
  };
}

/**
 * Build the unified terminal `complete` lifecycle message.
 *
 * Contract: every provider run ends with exactly one `complete` (the
 * abort-session handler emits it on behalf of cancelled runs, so aborted runs
 * must NOT emit their own). The frontend treats `complete` as the only
 * terminal signal and never needs provider-specific handling:
 *
 * - `sessionId`     — the id the client knows this run by ('' if never discovered)
 * - `actualSessionId` — canonical id after the run; equals `sessionId` unless
 *                       the provider rewrote it mid-run
 * - `exitCode`      — 0 on success; a missing/null code (e.g. killed process)
 *                     is reported as failure
 * - `success`       — exitCode === 0 and not aborted
 * - `aborted`       — run was cancelled by the user
 */
export function createCompleteMessage(opts: {
  provider: NormalizedMessage['provider'];
  sessionId?: string | null;
  actualSessionId?: string | null;
  exitCode?: number | null;
  aborted?: boolean;
}): NormalizedMessage {
  const exitCode = typeof opts.exitCode === 'number' ? opts.exitCode : 1;
  const aborted = Boolean(opts.aborted);

  return createNormalizedMessage({
    kind: 'complete',
    provider: opts.provider,
    sessionId: opts.sessionId || null,
    actualSessionId: opts.actualSessionId || opts.sessionId || null,
    exitCode,
    success: exitCode === 0 && !aborted,
    aborted,
  });
}

// ---------------------------
//----------------- SUBAGENT TIMELINE UTILITIES ------------
/**
 * Longest tool output kept on one subagent activity.
 *
 * A subagent's timeline is nested inside a collapsed panel, so it is a preview
 * of what the agent did, never the primary place its output is read. Sending
 * every child command's full output made the history payload of an
 * agent-heavy session grow by megabytes for content almost nobody expands.
 */
const MAX_SUBAGENT_ACTIVITY_CONTENT = 4000;

function truncateForPreview(value: string | undefined): string | undefined {
  if (typeof value !== 'string' || value.length <= MAX_SUBAGENT_ACTIVITY_CONTENT) {
    return value;
  }
  const omitted = value.length - MAX_SUBAGENT_ACTIVITY_CONTENT;
  return `${value.slice(0, MAX_SUBAGENT_ACTIVITY_CONTENT)}\n… ${omitted} more characters`;
}

/**
 * Trims one subagent activity down to what its nested preview can show.
 *
 * Used by both provider session adapters so a Claude agent's timeline and a
 * Codex agent's timeline cost the same to transport.
 */
export function truncateSubagentActivity(activity: SubagentActivity): SubagentActivity {
  const truncatedContent = truncateForPreview(activity.content);
  const truncatedResult = activity.toolResult
    ? { ...activity.toolResult, content: truncateForPreview(activity.toolResult.content) }
    : activity.toolResult;

  if (truncatedContent === activity.content && truncatedResult === activity.toolResult) {
    return activity;
  }

  return { ...activity, content: truncatedContent, toolResult: truncatedResult };
}

// ---------------------------
//----------------- CONVERSATION HISTORY PAGINATION UTILITIES ------------
/**
 * Slices one page from the END of a chronologically ordered message list.
 *
 * This is the single pagination contract for conversation history across all
 * providers: `offset = 0` returns the most recent `limit` items, increasing
 * offsets walk backwards in time (for "scroll up to load older" UIs), and a
 * `null` limit returns everything. Items must already be sorted oldest-first;
 * the returned page preserves that order.
 *
 * Every provider history reader must use this helper instead of slicing
 * manually so `offset`/`limit` query params behave identically regardless of
 * which provider produced the session.
 */
export function sliceTailPage<T>(
  items: T[],
  limit: number | null,
  offset: number,
): { page: T[]; hasMore: boolean } {
  const total = items.length;
  const normalizedOffset = Math.max(0, offset);

  if (limit === null) {
    // A null limit returns the full list; offset still trims newest entries
    // so "everything before the page I already have" stays expressible.
    const end = Math.max(0, total - normalizedOffset);
    return {
      page: items.slice(0, end),
      hasMore: false,
    };
  }

  const end = Math.max(0, total - normalizedOffset);
  const start = Math.max(0, end - Math.max(0, limit));
  return {
    page: items.slice(start, end),
    hasMore: start > 0,
  };
}

// ---------------------------
//----------------- MCP CONFIG PARSING UTILITIES ------------
/**
 * Safely narrows an unknown value to a plain object record.
 *
 * This deliberately rejects arrays, `null`, and primitive values so callers can
 * treat the returned value as a JSON-style object map without repeating the same
 * defensive shape checks at every config read site.
 */
export const readObjectRecord = (value: any): AnyRecord | null => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return null;
  }

  return value as AnyRecord;
};

/**
 * Reads an optional string from unknown input and normalizes empty or whitespace-only
 * values to `undefined`.
 *
 * This is useful when parsing config files where a field may be missing, present
 * with the wrong type, or present as an empty string that should be treated as
 * "not configured".
 */
export const readOptionalString = (value: unknown): string | undefined => {
  if (typeof value !== 'string') {
    return undefined;
  }

  const normalized = value.trim();
  return normalized.length > 0 ? normalized : undefined;
};

/**
 * Reads an optional string array from unknown input.
 *
 * Non-array values are ignored, and any array entries that are not strings are
 * filtered out. This lets provider config readers consume loosely shaped JSON/TOML
 * data without failing on incidental invalid members.
 */
export const readStringArray = (value: unknown): string[] | undefined => {
  if (!Array.isArray(value)) {
    return undefined;
  }

  return value.filter((entry): entry is string => typeof entry === 'string');
};

/**
 * Reads an optional string-to-string map from unknown input.
 *
 * The function first ensures the source value is a plain object, then keeps only
 * keys whose values are strings. If no valid entries remain, it returns `undefined`
 * so callers can distinguish "no usable map" from an empty object that was
 * intentionally authored downstream.
 */
export const readStringRecord = (value: unknown): Record<string, string> | undefined => {
  const record = readObjectRecord(value);
  if (!record) {
    return undefined;
  }

  const normalized: Record<string, string> = {};
  for (const [key, entry] of Object.entries(record)) {
    if (typeof entry === 'string') {
      normalized[key] = entry;
    }
  }

  return Object.keys(normalized).length > 0 ? normalized : undefined;
};

// ---------------------------
//----------------- PROVIDER MODEL LOOKUP UTILITIES ------------
/**
 * Builds the standard "default current model" result used when a provider
 * cannot resolve a session-backed active model.
 *
 * Provider model adapters should call this after loading their supported model
 * catalog so the fallback stays aligned with the provider's current `DEFAULT`
 * selection instead of drifting to a hard-coded duplicate.
 */
export function buildDefaultProviderCurrentActiveModel(
  models: ProviderModelsDefinition,
): ProviderCurrentActiveModel {
  return {
    model: models.DEFAULT,
  };
}

// ---------------------------
//----------------- WEBSOCKET PAYLOAD PARSING UTILITIES ------------
/**
 * Parses one websocket message payload into a plain JSON object record.
 *
 * Use this in realtime handlers that receive raw websocket payloads as `string`,
 * `Buffer`, `ArrayBuffer`, or chunk arrays. The helper converts supported
 * payload formats to UTF-8 text, parses JSON, and returns only object payloads.
 * Primitive/array/invalid payloads return `null` so callers can handle bad input
 * without throwing from deeply nested message handlers.
 */
export const parseIncomingJsonObject = (payload: unknown): AnyRecord | null => {
  let text: string | null = null;

  if (typeof payload === 'string') {
    text = payload;
  } else if (Buffer.isBuffer(payload)) {
    text = payload.toString('utf8');
  } else if (payload instanceof ArrayBuffer) {
    text = Buffer.from(payload).toString('utf8');
  } else if (Array.isArray(payload)) {
    const buffers = payload
      .map((entry) => {
        if (Buffer.isBuffer(entry)) {
          return entry;
        }

        if (entry instanceof ArrayBuffer) {
          return Buffer.from(entry);
        }

        if (ArrayBuffer.isView(entry)) {
          return Buffer.from(entry.buffer, entry.byteOffset, entry.byteLength);
        }

        return null;
      })
      .filter((entry): entry is Buffer => entry !== null);

    if (buffers.length > 0) {
      text = Buffer.concat(buffers).toString('utf8');
    }
  }

  if (typeof text !== 'string' || text.trim().length === 0) {
    return null;
  }

  try {
    const parsed = JSON.parse(text) as unknown;
    return readObjectRecord(parsed);
  } catch {
    return null;
  }
};

/**
 * Reads a JSON config file and guarantees a plain object result.
 *
 * Missing files are treated as an empty config object so provider-specific MCP
 * readers can operate against first-run environments without special-case file
 * existence checks. If the file exists but contains invalid JSON, the parse error
 * is preserved and rethrown.
 */
export const readJsonConfig = async (filePath: string): Promise<Record<string, unknown>> => {
  try {
    const content = await readFile(filePath, 'utf8');
    const parsed = JSON.parse(content) as Record<string, unknown>;
    return readObjectRecord(parsed) ?? {};
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      return {};
    }

    throw error;
  }
};

/**
 * Writes a JSON config file with stable, human-readable formatting.
 *
 * The parent directory is created automatically so callers can persist config into
 * provider-specific folders without pre-creating the directory tree. Output always
 * ends with a trailing newline to keep the file diff-friendly.
 */
export const writeJsonConfig = async (filePath: string, data: Record<string, unknown>): Promise<void> => {
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
};

// ---------------------------
//----------------- PROVIDER SKILL FILE UTILITIES ------------
async function hasGitMarker(dirPath: string): Promise<boolean> {
  try {
    const gitMarkerStats = await stat(path.join(dirPath, '.git'));
    return gitMarkerStats.isDirectory() || gitMarkerStats.isFile();
  } catch {
    return false;
  }
}

/**
 * Finds the highest git worktree root visible from a starting directory.
 *
 * Provider skill systems such as Codex and OpenCode walk upward through parent
 * folders when resolving repository/project skills. Use this helper when a
 * provider needs the topmost `.git` marker instead of only the nearest one, so
 * monorepos and nested package folders discover shared root-level skills once.
 */
export async function findTopmostGitRoot(startPath: string): Promise<string | null> {
  let currentPath = path.resolve(startPath);
  let topmostGitRoot: string | null = null;

  while (true) {
    if (await hasGitMarker(currentPath)) {
      topmostGitRoot = currentPath;
    }

    const parentPath = path.dirname(currentPath);
    if (parentPath === currentPath) {
      break;
    }

    currentPath = parentPath;
  }

  return topmostGitRoot;
}

/**
 * Adds one provider skill source after normalizing and de-duplicating its root.
 *
 * Provider skill lookup rules often point at overlapping folders (for example a
 * workspace folder can also be the git root). Use this helper while building a
 * provider's `ProviderSkillSource[]` so the shared skills scanner reads each
 * physical root once and still preserves provider-specific scope/command data.
 */
export function addUniqueProviderSkillSource(
  sources: ProviderSkillSource[],
  seenRootDirs: Set<string>,
  source: ProviderSkillSource,
): void {
  const normalizedRootDir = path.resolve(source.rootDir);
  if (seenRootDirs.has(normalizedRootDir)) {
    return;
  }

  seenRootDirs.add(normalizedRootDir);
  sources.push({ ...source, rootDir: normalizedRootDir });
}

// ---------------------------
//----------------- PROVIDER SKILL MARKDOWN UTILITIES ------------
/**
 * Finds direct child skill markdown files under a provider skill root.
 *
 * Skill systems usually store one skill per child directory, so direct mode
 * scans only `<root>/<skill-name>/SKILL.md`. Recursive mode is reserved for
 * provider sources that can nest skills arbitrarily, and it returns every
 * descendant `SKILL.md`. Missing or unreadable roots return an empty list
 * because users may not have every provider installed or configured.
 */
export async function findProviderSkillMarkdownFiles(
  rootDir: string,
  options: { recursive?: boolean } = {},
): Promise<string[]> {
  const skillFiles: string[] = [];

  const collectRecursive = async (dirPath: string): Promise<void> => {
    let entries;
    try {
      entries = await readdir(dirPath, { withFileTypes: true });
    } catch {
      return;
    }

    try {
      const skillPath = path.join(dirPath, 'SKILL.md');
      const skillStats = await stat(skillPath);
      if (skillStats.isFile()) {
        skillFiles.push(skillPath);
      }
    } catch {
      // Directories without SKILL.md are expected while walking plugin trees.
    }

    for (const entry of entries) {
      if (entry.isDirectory() || entry.isSymbolicLink()) {
        await collectRecursive(path.join(dirPath, entry.name));
      }
    }
  };

  if (options.recursive) {
    await collectRecursive(rootDir);
    return skillFiles.sort((left, right) => left.localeCompare(right));
  }

  try {
    const entries = await readdir(rootDir, { withFileTypes: true });

    for (const entry of entries) {
      if (!entry.isDirectory() && !entry.isSymbolicLink()) {
        continue;
      }

      const skillPath = path.join(rootDir, entry.name, 'SKILL.md');
      try {
        const skillStats = await stat(skillPath);
        if (skillStats.isFile()) {
          skillFiles.push(skillPath);
        }
      } catch {
        // A partial skill directory should not block discovery of sibling skills.
      }
    }

    return skillFiles.sort((left, right) => left.localeCompare(right));
  } catch {
    return [];
  }
}

/**
 * Reads the `name` and `description` fields from a provider skill markdown file.
 *
 * The metadata is expected in markdown front matter. If a skill omits `name`, the
 * parent directory name is used as a stable fallback so providers can still
 * expose the skill. Missing descriptions are normalized to an empty string.
 */
export async function readProviderSkillMarkdownDefinition(
  skillPath: string,
): Promise<{ name: string; description: string }> {
  const content = await readFile(skillPath, 'utf8');
  return readProviderSkillMarkdownDefinitionFromContent(
    content,
    path.basename(path.dirname(skillPath)),
  );
}

/**
 * Reads the `name` and `description` fields from raw skill markdown content.
 *
 * This keeps filesystem discovery and newly uploaded skill creation aligned on
 * the same front matter parsing rules. `fallbackName` is used when the markdown
 * omits a `name` field so callers still get a stable, non-empty skill id.
 */
export function readProviderSkillMarkdownDefinitionFromContent(
  content: string,
  fallbackName: string,
): { name: string; description: string } {
  const parsed = parseFrontMatter(content);
  const data = readObjectRecord(parsed.data) ?? {};

  return {
    name: readOptionalString(data.name) ?? fallbackName,
    description: readOptionalString(data.description) ?? '',
  };
}

// ---------------------------
//----------------- SESSION SYNCHRONIZER TITLE HELPERS ------------
/**
 * Produces a compact session title suitable for UI rendering and DB storage.
 *
 * Use this when converting provider-native names into a consistent title value.
 * The helper collapses repeated whitespace, trims the result, and truncates it
 * to 120 characters so every provider writes stable and bounded metadata.
 * If the normalized input is empty, it returns the supplied fallback title.
 */
export function normalizeSessionName(rawValue: string | undefined, fallback: string): string {
  const normalized = (rawValue ?? '').replace(/\s+/g, ' ').trim();
  if (!normalized) {
    return fallback;
  }

  return normalized.slice(0, 120);
}

// ---------------------------
//----------------- PROVIDER SESSION VALUE NORMALIZATION UTILITIES ------------
/**
 * Converts provider-native timestamps into ISO strings.
 *
 * Provider CLIs commonly persist epoch timestamps as milliseconds, seconds, or
 * already-formatted date strings. Use this helper when normalizing session
 * metadata or transcript events so every provider writes the same ISO timestamp
 * shape to API responses and database rows.
 */
export function normalizeProviderTimestamp(value: unknown): string {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    const millis = value < 1_000_000_000_000 ? value * 1000 : value;
    return new Date(millis).toISOString();
  }

  if (typeof value === 'string' && value.trim()) {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) {
      return normalizeProviderTimestamp(parsed);
    }

    const date = new Date(value);
    if (!Number.isNaN(date.getTime())) {
      return date.toISOString();
    }
  }

  return new Date().toISOString();
}

/**
 * Parses a JSON string or narrows an existing object into a plain record.
 *
 * Use this when provider databases store structured JSON inside text columns.
 * Invalid JSON, arrays, and primitive values return `null` so callers can skip
 * malformed optional metadata without hiding the rest of a session transcript.
 */
export function readJsonRecord(value: unknown): AnyRecord | null {
  if (typeof value !== 'string') {
    return readObjectRecord(value);
  }

  try {
    return readObjectRecord(JSON.parse(value));
  } catch {
    return null;
  }
}

// ---------------------------
//----------------- OPENCODE SERVER UTILITIES ------------
/**
 * The OpenCode gateways whose catalog OpenCode loads from its remote console
 * config (`opencode.ai/console/api/v2/config`) at runtime.
 *
 * A failed fetch makes OpenCode answer with a catalog that keeps the locally
 * known gateway and silently drops the other one - most often `opencode-go`.
 * Consumers: the OpenCode model catalog, which keeps a vanished gateway in the
 * picker, and the OpenCode runtime, which must not reject a stored gateway
 * model against a catalog that can be partial.
 */
export const OPENCODE_REMOTE_GATEWAY_IDS = ['opencode', 'opencode-go'] as const;

/**
 * Reports whether a provider id belongs to an OpenCode remote gateway.
 *
 * Used by the OpenCode model catalog and runtime to treat these providers as a
 * remote-fed pair: if one of them is missing from a live catalog, the catalog
 * is partial rather than proof that the models were removed.
 */
export function isOpenCodeRemoteGatewayProvider(providerId: string): boolean {
  return (OPENCODE_REMOTE_GATEWAY_IDS as readonly string[]).includes(providerId);
}

/**
 * Resolves the descriptor file the AgentRemote macOS console writes when it
 * starts a long-lived `opencode serve` instance.
 *
 * The descriptor lives in the user's home so the console, the CloudCLI server
 * process, and the OpenCode readers agree on the server address without extra
 * configuration. `AGENT_REMOTE_OPENCODE_STATE_FILE` overrides the path so tests
 * can isolate state.
 */
export function resolveSharedOpenCodeServerFile(): string {
  const override = process.env.AGENT_REMOTE_OPENCODE_STATE_FILE;
  if (override && override.trim()) {
    return override.trim();
  }

  return path.join(os.homedir(), '.agent-remote', 'opencode-server.json');
}

/**
 * Reads the shared OpenCode server URL advertised by the AgentRemote console.
 *
 * Returns null when no console-managed server is running or the descriptor is
 * unreadable, so callers fall back to their own behavior instead of failing.
 * Used by the OpenCode runtime (to attach every turn to the one long-lived
 * server) and the OpenCode model catalog (to read the server's authoritative
 * provider/model list and reasoning variants).
 */
export function readSharedOpenCodeServerUrl(): string | null {
  try {
    const descriptor = JSON.parse(fs.readFileSync(resolveSharedOpenCodeServerFile(), 'utf8'));
    return typeof descriptor?.url === 'string' && descriptor.url.trim()
      ? descriptor.url.trim()
      : null;
  } catch {
    return null;
  }
}

/** The loopback port `opencode serve` binds when nothing else is configured. */
const DEFAULT_OPENCODE_SERVER_URL = 'http://127.0.0.1:4096';

/** Reads one environment entry from `ps eww` output, preserving spaces in paths. */
function readProcessEnvironmentValue(line: string, name: string): string | null {
  const marker = `${name}=`;
  const markerIndex = line.indexOf(marker);
  if (markerIndex < 0 || (markerIndex > 0 && !/\s/.test(line[markerIndex - 1]))) {
    return null;
  }

  const start = markerIndex + marker.length;
  const nextEntry = line.slice(start).search(/\s+[A-Za-z_][A-Za-z0-9_]*=/);
  const value = line.slice(start, nextEntry < 0 ? undefined : start + nextEntry).trim();
  return value || null;
}

/**
 * Builds the HTTP Basic auth header OpenCode uses when
 * `OPENCODE_SERVER_PASSWORD` is set. The username defaults to `opencode`,
 * matching the CLI, and is only consulted alongside a password.
 */
function buildOpenCodeAuthHeaders(
  username: string | undefined,
  password: string | undefined,
): Record<string, string> {
  if (!password) {
    return {};
  }

  const token = Buffer.from(`${username?.trim() || 'opencode'}:${password}`, 'utf8').toString('base64');
  return { Authorization: `Basic ${token}` };
}

/**
 * Reads a running `opencode serve` process's `--port` and
 * `OPENCODE_SERVER_PASSWORD` from the process table.
 *
 * The CLI generates a random per-process password and only exposes it in its
 * own environment; there is no config file to read. Reading the process table
 * lets CloudCLI connect without the user copying the address or secret, which
 * is exactly how `opencode attach` behaves when given no arguments.
 */
/**
 * How long one process-table snapshot may be reused.
 *
 * `ps eww -ax` reads every process's environment and blocks the Node event loop
 * while it runs. The session file watchers ask for the discovered OpenCode
 * servers on every transcript write, so spawning it per event can stall HTTP
 * health checks for seconds on a busy machine. Discovery is only a hint: ten
 * seconds is fresh enough to notice a desktop app that just started, while the
 * console-managed server's address changes are handled by its own descriptor.
 */
const PROCESS_TABLE_CACHE_TTL_MS = 10_000;
let processTableSnapshot: { capturedAt: number; output: string } | null = null;

/** Returns a recent `ps eww -ax` snapshot, spawning it at most once per TTL. */
function readProcessTable(): string {
  const now = Date.now();
  if (processTableSnapshot && now - processTableSnapshot.capturedAt < PROCESS_TABLE_CACHE_TTL_MS) {
    return processTableSnapshot.output;
  }

  const output = execFileSync('ps', ['eww', '-ax'], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
  processTableSnapshot = { capturedAt: now, output };
  return output;
}

/**
 * Shared process-table snapshot for the OpenCode instance list.
 *
 * Exported so the providers route does not spawn a second copy of the same
 * expensive scan while discovery already holds a fresh one.
 */
export function readCachedProcessTable(): string {
  return readProcessTable();
}

function discoverRunningOpenCodeServer(): { port: string | null; password: string | null; dataHome: string } {
  try {
    const output = readProcessTable();
    for (const line of output.split('\n')) {
      // Only an actual `opencode serve` invocation, not an unrelated process
      // that merely inherited the variable and mentions both words.
      if (line.includes('OPENCODE_AGENTREMOTE_CREDENTIAL_RUNTIME=1')) continue;
      if (!/opencode(\.js)?\s+serve/.test(line)) {
        continue;
      }

      const password = line.match(/OPENCODE_SERVER_PASSWORD=(\S+)/)?.[1] ?? null;
      if (!password) {
        continue;
      }

      // The CLI accepts both `--port=1234` and `--port 1234`.
      const port = line.match(/--port[= ](\d+)/)?.[1] ?? null;
      if (!port) {
        continue;
      }
      const home = readProcessEnvironmentValue(line, 'HOME');
      const dataHome = readProcessEnvironmentValue(line, 'XDG_DATA_HOME')
        ?? (home ? path.join(home, '.local', 'share') : resolveOpenCodeDataHome());
      return { port, password, dataHome };
    }
  } catch {
    // Process discovery is best-effort; fall back to defaults when it fails.
  }

  return { port: null, password: null, dataHome: resolveOpenCodeDataHome() };
}

/**
 * Resolves OpenCode's XDG data directory, which contains `opencode/auth.json`
 * and the shared `opencode/opencode.db` session store.
 *
 * Consumed by OpenCode server discovery here and by the OpenCode history
 * reader, which falls back to that database when no live server owns a
 * finished session.
 */
export function resolveOpenCodeDataHome(home = os.homedir()): string {
  return process.env.XDG_DATA_HOME?.trim() || path.join(home, '.local', 'share');
}

/** Reads a v2 background service's `service.json` descriptor (`url` + `password`). */
function readOpenCodeServiceDescriptor(filePath: string, dataHome?: string): OpenCodeServerConfig | null {
  if (!fs.existsSync(filePath)) {
    return null;
  }

  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8')) as Record<string, unknown>;
    const url = typeof parsed.url === 'string' && parsed.url.trim() ? parsed.url.trim() : null;
    if (!url) {
      return null;
    }

    const password = typeof parsed.password === 'string' ? parsed.password : '';
    const profile = filePath.match(/\.opencode-profiles\/([^/]+)\//)?.[1];
    return {
      url,
      headers: buildOpenCodeAuthHeaders('opencode', password),
      id: `service:${createHash('sha256').update(filePath).digest('hex').slice(0, 16)}`,
      label: profile ? `OpenCode · ${profile}` : 'OpenCode · Default',
      desktopStateHome: path.dirname(path.dirname(filePath)),
      desktopDataHome: dataHome ?? resolveOpenCodeDataHome(),
    };
  } catch {
    return null;
  }
}

/**
 * Discovers the OpenCode v2 background services the desktop apps run.
 *
 * Each service writes `service.json` (url + password) under its own
 * `XDG_STATE_HOME/opencode`. Running `opencode-cli serve --service` processes
 * advertise that state home in their environment, and the default and
 * profile-scoped locations are checked directly as a fallback.
 */
function discoverOpenCodeServiceServers(): OpenCodeServerConfig[] {
  const descriptors = new Map<string, string | undefined>();
  const seenHomes = new Set<string>();
  const addDescriptor = (stateHome: string, dataHome?: string) => {
    if (!stateHome || seenHomes.has(stateHome)) {
      return;
    }
    seenHomes.add(stateHome);
    descriptors.set(path.join(stateHome, 'opencode', 'service.json'), dataHome);
  };

  try {
    const output = readProcessTable();
    for (const line of output.split('\n')) {
      if (!line.includes('opencode-cli') || !line.includes('serve')) {
        continue;
      }
      const stateHome = readProcessEnvironmentValue(line, 'XDG_STATE_HOME');
      const home = readProcessEnvironmentValue(line, 'HOME');
      const dataHome = readProcessEnvironmentValue(line, 'XDG_DATA_HOME')
        ?? (home ? path.join(home, '.local', 'share') : undefined);
      if (stateHome) {
        addDescriptor(stateHome, dataHome);
        continue;
      }
      if (home) {
        addDescriptor(path.join(home, '.local', 'state'), dataHome);
      }
    }
  } catch {
    // Process discovery is best-effort; the fixed locations below still apply.
  }

  const home = os.homedir();
  addDescriptor(path.join(home, '.local', 'state'), resolveOpenCodeDataHome());
  addDescriptor(path.join(home, '.config'), resolveOpenCodeDataHome());
  try {
    for (const entry of fs.readdirSync(path.join(home, '.opencode-profiles'))) {
      const profile = path.join(home, '.opencode-profiles', entry);
      addDescriptor(path.join(profile, 'state'), path.join(profile, 'data'));
      addDescriptor(path.join(profile, 'config'), path.join(profile, 'data'));
    }
  } catch {
    // No profile directory; nothing more to add.
  }

  const configs: OpenCodeServerConfig[] = [];
  for (const [descriptor, dataHome] of descriptors) {
    const config = readOpenCodeServiceDescriptor(descriptor, dataHome);
    if (config) {
      configs.push(config);
    }
  }
  return configs;
}

/**
 * Lists every OpenCode data directory whose `opencode/opencode.db` store may
 * hold conversation history.
 *
 * Unlike server discovery this never scans the process table, so it stays cheap
 * enough to call while rendering the sidebar. It covers the default data home,
 * each profile-scoped install under `~/.opencode-profiles/*`, and every private
 * runtime a credential profile has started. Consumed by the OpenCode history
 * reader, which reads a finished transcript straight from these databases, and
 * by the transcript-availability check that flags a session with no reachable
 * history.
 */
export function listOpenCodeDataHomes(): string[] {
  const homes = new Set<string>([resolveOpenCodeDataHome()]);

  try {
    const profilesRoot = path.join(os.homedir(), '.opencode-profiles');
    for (const entry of fs.readdirSync(profilesRoot)) {
      homes.add(path.join(profilesRoot, entry, 'data'));
    }
  } catch {
    // No profile-scoped installs; the default home still applies.
  }

  for (const config of credentialRuntimeServers.values()) {
    if (config.desktopDataHome) {
      homes.add(config.desktopDataHome);
    }
  }

  return [...homes];
}

/**
 * Resolves every OpenCode server CloudCLI should mirror.
 *
 * Explicit environment variables pin a single server. Otherwise the console's
 * advertised `opencode serve`, the desktop apps' v2 background services, and any
 * `opencode serve` discoverable through the process table are all included, so a
 * turn started on any of them reaches the phone. The v2 API is used against all
 * of them, because both 1.18 and 2.0 expose it. Consumed by the OpenCode bridge
 * and by the provider session/model/token readers.
 */
export function resolveOpenCodeServerConfigs(): OpenCodeServerConfig[] {
  const configuredUrl = process.env.OPENCODE_SERVER_URL?.trim();
  const configuredPassword = process.env.OPENCODE_SERVER_PASSWORD;
  if (configuredUrl || configuredPassword) {
    return [{
      url: configuredUrl || DEFAULT_OPENCODE_SERVER_URL,
      headers: buildOpenCodeAuthHeaders(process.env.OPENCODE_SERVER_USERNAME, configuredPassword),
      id: 'configured',
      label: 'OpenCode · Configured',
    }, ...credentialRuntimeServers.values()];
  }

  const configs: OpenCodeServerConfig[] = [];
  const sharedUrl = readSharedOpenCodeServerUrl();
  if (sharedUrl) {
    configs.push({ url: sharedUrl, headers: {}, id: 'agentremote', label: 'OpenCode · AgentRemote CLI' });
  }
  configs.push(...discoverOpenCodeServiceServers());

  const discovered = discoverRunningOpenCodeServer();
  if (discovered.password) {
    configs.push({
      url: `http://127.0.0.1:${discovered.port ?? '4096'}`,
      headers: buildOpenCodeAuthHeaders(process.env.OPENCODE_SERVER_USERNAME, discovered.password),
      id: `serve:${discovered.port ?? '4096'}`,
      label: `OpenCode · Port ${discovered.port ?? '4096'}`,
      desktopDataHome: discovered.dataHome,
    });
  }

  const unique = new Map<string, OpenCodeServerConfig>();
  for (const config of configs) {
    if (!unique.has(config.url)) {
      unique.set(config.url, config);
    }
  }
  if (unique.size === 0) {
    unique.set(DEFAULT_OPENCODE_SERVER_URL, {
      url: DEFAULT_OPENCODE_SERVER_URL, headers: {}, id: 'default', label: 'OpenCode · Default',
    });
  }
  return [...unique.values(), ...credentialRuntimeServers.values()];
}

const credentialRuntimeServers = new Map<string, OpenCodeServerConfig>();
const credentialRuntimeListeners = new Set<(configs: OpenCodeServerConfig[]) => void>();

/** Providers registers private API-key runtimes so session readers and the approval bridge share their addresses. */
export function registerCredentialRuntimeServer(config: OpenCodeServerConfig): void {
  if (!config.id || !config.credentialId || !config.credentialOwnerId) throw new Error('Invalid credential runtime registration.');
  credentialRuntimeServers.set(config.id, config);
  for (const listener of credentialRuntimeListeners) listener([...credentialRuntimeServers.values()]);
}

/** Providers removes a stopped private runtime from discovery and the approval bridge. */
export function unregisterCredentialRuntimeServer(id: string): void {
  credentialRuntimeServers.delete(id);
  for (const listener of credentialRuntimeListeners) listener([...credentialRuntimeServers.values()]);
}

/** The OpenCode bridge subscribes to newly started private runtimes without restarting existing client streams. */
export function watchCredentialRuntimeServers(listener: (configs: OpenCodeServerConfig[]) => void): () => void {
  credentialRuntimeListeners.add(listener);
  return () => { credentialRuntimeListeners.delete(listener); };
}

/**
 * Decodes an OpenCode text payload that was persisted as a JSON string literal.
 *
 * OpenCode can store the first user prompt (and other text parts) as `"hello"`
 * instead of `hello`. Used by both the OpenCode session reader (transcript
 * history) and the OpenCode synchronizer (session titling) so a session name or
 * message body never surfaces with surrounding quote characters. Only fully
 * quoted, valid JSON string literals are unwrapped; ordinary prose that merely
 * happens to start/end with a quote is returned untouched.
 */
export function unwrapJsonStringLiteral(value: string): string {
  const trimmed = value.trim();
  if (!trimmed.startsWith('"') || !trimmed.endsWith('"')) {
    return value;
  }

  try {
    const parsed = JSON.parse(trimmed);
    return typeof parsed === 'string' ? parsed : value;
  } catch {
    return value;
  }
}

// ---------------------------
//----------------- SAFE DIRECTORY NAME UTILITIES ------------
/**
 * Validates that a user or provider supplied identifier can safely be treated
 * as one leaf directory name under an existing root folder.
 *
 * Use this before composing paths like `<root>/<session-id>/file.db>` to block
 * path traversal and accidental nested paths. The returned string is trimmed but
 * otherwise unchanged so callers can still match the provider's on-disk naming.
 */
export function sanitizeLeafDirectoryName(inputName: string, label = 'directory name'): string {
  const normalized = inputName.trim();
  if (!normalized) {
    throw new Error(`${label} is required.`);
  }

  if (
    normalized.includes('..')
    || normalized.includes(path.posix.sep)
    || normalized.includes(path.win32.sep)
    || normalized !== path.basename(normalized)
  ) {
    throw new Error(`Invalid ${label} "${inputName}".`);
  }

  return normalized;
}

// ---------------------------
//----------------- SESSION SYNCHRONIZER FILESYSTEM HELPERS ------------
/**
 * Recursively discovers files that match one extension, with optional incremental filtering.
 *
 * Provider synchronizers call this to find transcript artifacts under provider
 * home directories. Pass `lastScanAt` to include only files created after the
 * previous scan, or pass `null` to perform a full rescan. Missing directories
 * are treated as empty because not every provider exists on every machine.
 */
export async function findFilesRecursivelyCreatedAfter(
  rootDir: string,
  extension: string,
  lastScanAt: Date | null,
  fileList: string[] = []
): Promise<string[]> {
  try {
    const entries = await readdir(rootDir, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(rootDir, entry.name);

      if (entry.isDirectory()) {
        await findFilesRecursivelyCreatedAfter(fullPath, extension, lastScanAt, fileList);
        continue;
      }

      if (!entry.isFile() || !entry.name.endsWith(extension)) {
        continue;
      }

      if (!lastScanAt) {
        fileList.push(fullPath);
        continue;
      }

      const fileStat = await stat(fullPath);
      if (fileStat.birthtime > lastScanAt) {
        fileList.push(fullPath);
      }
    }
  } catch {
    // Missing provider folders are expected in first-run or partial setups.
  }

  return fileList;
}

/**
 * Reads file creation/update timestamps and maps them to DB-friendly ISO strings.
 *
 * Session indexers use this to persist `created_at` and `updated_at` metadata
 * when upserting sessions. If the file cannot be read, an empty object is
 * returned so indexing can continue for other files.
 */
export async function readFileTimestamps(
  filePath: string
): Promise<{ createdAt?: string; updatedAt?: string }> {
  try {
    const fileStat = await stat(filePath);
    return {
      createdAt: fileStat.birthtime.toISOString(),
      updatedAt: fileStat.mtime.toISOString(),
    };
  } catch {
    return {};
  }
}

// ---------------------------
//----------------- SESSION SYNCHRONIZER JSONL PARSING HELPERS ------------
/**
 * Builds a first-seen key/value lookup map from a JSONL file.
 *
 * Use this for provider index files where session id -> display name metadata
 * is stored line-by-line. The first value for each key wins, preserving the
 * earliest known label while avoiding repeated map overwrites.
 */
export async function buildLookupMap(
  filePath: string,
  keyField: string,
  valueField: string
): Promise<Map<string, string>> {
  const lookup = new Map<string, string>();

  try {
    const fileStream = fs.createReadStream(filePath);
    const lineReader = readline.createInterface({ input: fileStream, crlfDelay: Infinity });

    for await (const line of lineReader) {
      const trimmed = line.trim();
      if (!trimmed) {
        continue;
      }

      const parsed = JSON.parse(trimmed) as Record<string, unknown>;
      const key = parsed[keyField];
      const value = parsed[valueField];

      if (typeof key === 'string' && typeof value === 'string' && !lookup.has(key)) {
        lookup.set(key, value);
      }
    }
  } catch {
    // Missing or unreadable lookup files should not block session sync.
  }

  return lookup;
}

/**
 * Reads a JSONL file and returns the first extracted payload that matches caller criteria.
 *
 * The caller supplies an `extractor` that validates provider-specific row
 * shapes. This helper centralizes line-by-line parsing and lets indexers stop
 * scanning as soon as one valid row is found.
 */
export async function extractFirstValidJsonlData<T>(
  filePath: string,
  extractor: (parsedJson: unknown) => T | null | undefined
): Promise<T | null> {
  try {
    const fileStream = fs.createReadStream(filePath);
    const lineReader = readline.createInterface({ input: fileStream, crlfDelay: Infinity });

    for await (const line of lineReader) {
      const trimmed = line.trim();
      if (!trimmed) {
        continue;
      }

      const parsed = JSON.parse(trimmed);
      const extracted = extractor(parsed);
      if (extracted) {
        lineReader.close();
        fileStream.close();
        return extracted;
      }
    }
  } catch {
    // Ignore malformed or missing artifacts so full scans keep progressing.
  }

  return null;
}

// ---------------------------
//----------------- CLI PROMPT ARGUMENT UTILITIES ------------
/**
 * Makes a prompt safe to pass as one CLI argument to `.cmd`-shimmed tools on
 * Windows (cursor-agent and opencode installed via npm-style shims).
 *
 * cmd.exe cannot carry newlines inside an argument: everything after the
 * first newline is silently dropped before the target CLI ever sees it, which
 * truncates multi-line prompts and any appended `<images_input>` block.
 * Collapsing newline runs to single spaces loses formatting but never loses
 * content, so runtimes should call this on win32 right before spawning.
 *
 * Used by the cursor and opencode spawn runtimes.
 */
export function flattenPromptForWindowsShell(prompt: string): string {
  if (process.platform !== 'win32' || typeof prompt !== 'string') {
    return prompt;
  }
  return prompt.replace(/\s*\r?\n\s*/g, ' ').trim();
}

// ---------------------------
//----------------- OPENCODE TOKEN CONTEXT UTILITIES ------------
/** Providers uses one assistant request's input, cache and output counters for context occupancy, never a sum of requests. Incomplete zero or invalid rows are ignored. */
export function readOpenCodeContextUsage(tokens: unknown): number | null {
  const record = readObjectRecord(tokens);
  if (!record) return null;
  const cache = readObjectRecord(record.cache);
  const values = [record.input, record.output, record.reasoning, cache?.read, cache?.write].map((value) => Number(value ?? 0));
  if (values.some((value) => !Number.isFinite(value) || value < 0)) return null;
  const used = values.reduce((sum, value) => sum + value, 0);
  return used > 0 ? used : null;
}

/** Providers' model and context readers resolve native OpenCode model strings and provider/model pairs without substituting a configured default for an actual execution. */
export function readOpenCodeModelValue(rawModel: unknown): string | null {
  if (typeof rawModel === 'string') {
    const trimmed = rawModel.trim();
    if (!trimmed) return null;
    try { return readOpenCodeModelValue(JSON.parse(trimmed)); } catch { return trimmed; }
  }
  const record = readObjectRecord(rawModel);
  if (!record) return null;
  const providerId = readOptionalString(record.providerID);
  const modelId = readOptionalString(record.modelID) ?? readOptionalString(record.id);
  if (providerId && modelId) return `${providerId}/${modelId}`;
  return readOptionalString(record.id) ?? readOptionalString(record.model) ?? readOptionalString(record.name) ?? readOptionalString(record.value) ?? null;
}

// ---------------------------
//----------------- TERMINAL OUTPUT UTILITIES ------------
const ANSI_TERMINAL_STYLES = {
  reset: '\x1b[0m',
  bright: '\x1b[1m',
  dim: '\x1b[2m',
  cyan: '\x1b[36m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  blue: '\x1b[34m',
} as const;

/**
 * Applies the small, consistent ANSI style vocabulary used by backend
 * terminal output. The CLI and server bootstrap share these formatters so
 * status, warning, and startup messages use one implementation. Callers
 * should pass complete display strings and write the returned value directly
 * to stdout or stderr; the reset suffix prevents styling subsequent output.
 */
export const terminalTextStyles = {
  info: (text: string): string =>
    `${ANSI_TERMINAL_STYLES.cyan}${text}${ANSI_TERMINAL_STYLES.reset}`,
  ok: (text: string): string =>
    `${ANSI_TERMINAL_STYLES.green}${text}${ANSI_TERMINAL_STYLES.reset}`,
  warn: (text: string): string =>
    `${ANSI_TERMINAL_STYLES.yellow}${text}${ANSI_TERMINAL_STYLES.reset}`,
  error: (text: string): string =>
    `${ANSI_TERMINAL_STYLES.yellow}${text}${ANSI_TERMINAL_STYLES.reset}`,
  tip: (text: string): string =>
    `${ANSI_TERMINAL_STYLES.blue}${text}${ANSI_TERMINAL_STYLES.reset}`,
  bright: (text: string): string =>
    `${ANSI_TERMINAL_STYLES.bright}${text}${ANSI_TERMINAL_STYLES.reset}`,
  dim: (text: string): string =>
    `${ANSI_TERMINAL_STYLES.dim}${text}${ANSI_TERMINAL_STYLES.reset}`,
};

// ---------------------------
//----------------- RUNTIME PATH RESOLUTION UTILITIES ------------
/**
 * Resolves the directory containing an ES module from `import.meta.url`.
 * Backend entrypoints and feature composition roots use this instead of
 * recreating CommonJS `__dirname` logic.
 */
export function getModuleDirectory(importMetaUrl: string): string {
  return path.dirname(fileURLToPath(importMetaUrl));
}

/**
 * Walks upward to the nearest `server` directory in either source or compiled
 * output. Callers use this stable anchor for server-relative resources.
 */
export function findServerRoot(startDirectory: string): string {
  let currentDirectory = startDirectory;
  while (path.basename(currentDirectory) !== 'server') {
    const parentDirectory = path.dirname(currentDirectory);
    if (parentDirectory === currentDirectory) {
      throw new Error(`Could not resolve the backend server root from "${startDirectory}".`);
    }
    currentDirectory = parentDirectory;
  }
  return currentDirectory;
}

/**
 * Resolves the application root from a source or `dist-server/server` path so
 * package-level resources work identically before and after compilation.
 */
export function findApplicationRoot(startDirectory: string): string {
  const serverRoot = findServerRoot(startDirectory);
  const parentDirectory = path.dirname(serverRoot);
  return path.basename(parentDirectory) === 'dist-server'
    ? path.dirname(parentDirectory)
    : parentDirectory;
}
