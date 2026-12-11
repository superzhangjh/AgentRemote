import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

import Database from 'better-sqlite3';

import type { AnyRecord } from '@/shared/types.js';
import { AppError, readObjectRecord } from '@/shared/utils.js';

const execFileAsync = promisify(execFile);

/** Root of Antigravity's application data. Resolved per call so tests can stub the home. */
export function antigravityHomeDir(): string {
  return path.join(os.homedir(), '.gemini', 'antigravity');
}

/** Root of Antigravity's user configuration (projects, MCP, skills). */
export function antigravityConfigHome(): string {
  return path.join(os.homedir(), '.gemini', 'config');
}

/** SQLite index Antigravity maintains for every conversation. */
export function antigravitySummariesDbPath(): string {
  return path.join(antigravityHomeDir(), 'conversation_summaries.db');
}

/** CLI shim the Antigravity app installs for starting conversations. */
export function antigravityAgentApiPath(): string {
  return path.join(antigravityHomeDir(), 'bin', 'agentapi');
}
/** The macOS application bundle, used for install/start detection. */
export const ANTIGRAVITY_APP_BUNDLE = '/Applications/Antigravity.app';

const ANTIGRAVITY_MODEL_MAP: Record<string, string> = {
  'gemini-3.8-flash-high': 'Gemini 3.8 Flash (High)',
  'gemini-3.8-flash-medium': 'Gemini 3.8 Flash (Medium)',
  'gemini-3.8-pro-high': 'Gemini 3.8 Pro (High)',
  'claude-opus-4-6-thinking': 'Claude Opus 4.6 (Thinking)',
  'claude-sonnet-4-6-thinking': 'Claude Sonnet 4.6 (Thinking)',
  'claude-sonnet-4-6': 'Claude Sonnet 4.6 (Thinking)',
};

/** Used by conversation creation to preserve CLI model IDs and migrate saved display names. */
export function resolveAntigravityModelId(model?: string | null): string {
  const value = model?.trim();
  if (!value) return 'flash';
  return Object.entries(ANTIGRAVITY_MODEL_MAP).find(([, label]) => label === value)?.[0] ?? value;
}

/** Reads the active model for an Antigravity conversation from its transcript or DB. */
export function readAntigravitySessionModel(conversationId: string): string | null {
  const trimmedId = conversationId.trim();
  if (!trimmedId) return null;

  // 1. Check brain/<conversationId>/.system_generated/logs/transcript.jsonl
  const transcriptPath = path.join(
    antigravityHomeDir(),
    'brain',
    trimmedId,
    '.system_generated',
    'logs',
    'transcript.jsonl',
  );
  try {
    if (fs.existsSync(transcriptPath)) {
      const fd = fs.openSync(transcriptPath, 'r');
      const buffer = Buffer.alloc(64 * 1024);
      const bytesRead = fs.readSync(fd, buffer, 0, buffer.length, 0);
      fs.closeSync(fd);
      const chunk = buffer.toString('utf8', 0, bytesRead);
      const match = /The user changed setting `Model Selection` from [^`]+ to ([^`\n]+?)\. No need to/.exec(chunk);
      if (match?.[1]?.trim()) {
        return match[1].trim();
      }
    }
  } catch {
    // Fall through to sqlite check
  }

  // 2. Check conversations/<conversationId>.db
  const dbPath = path.join(antigravityHomeDir(), 'conversations', `${trimmedId}.db`);
  try {
    if (fs.existsSync(dbPath)) {
      const db = new Database(dbPath, { readonly: true, fileMustExist: true });
      try {
        const rows = db.prepare('SELECT data FROM gen_metadata ORDER BY idx DESC LIMIT 10').all() as Array<{ data: Buffer }>;
        for (const row of rows) {
          if (row.data) {
            const str = row.data.toString('binary');
            const matches = str.match(/(?:claude-[a-z0-9-]+|gemini-[a-z0-9.-]+)/g);
            if (matches) {
              for (const name of matches) {
                if (
                  !name.endsWith('.ts') &&
                  !name.endsWith('.js') &&
                  !['test', 'code', 'sdk', 'auth', 'icon', 'sessions', 'cli'].some((k) => name.includes(k))
                ) {
                  return ANTIGRAVITY_MODEL_MAP[name] ?? name;
                }
              }
            }
          }
        }
      } finally {
        db.close();
      }
    }
  } catch {
    // Ignore read errors
  }

  return null;
}

/** A reachable language-server HTTP endpoint plus its CSRF token. */
export type AntigravityConnection = {
  address: string;
  csrfToken: string;
  pid: number;
};

/** Metadata row Antigravity keeps in `conversation_summaries.db`. */
export type AntigravityConversationSummary = {
  conversationId: string;
  title: string;
  projectId: string;
  workspaceUris: string[];
  status: string;
  stepCount: number;
  lastModifiedTime: string | null;
  lastUserInputTime: string | null;
  source: string;
  nestingDepth: number;
  parentConversationId: string;
  battleId: string;
};

const CONNECTION_CACHE_MS = 5_000;
let cachedConnection: { value: AntigravityConnection | null; readAt: number } | null = null;

/** Clears the discovery cache so a caller can observe an app that just started. */
export function invalidateAntigravityConnectionCache(): void {
  cachedConnection = null;
}

/** Returns true when the Antigravity application bundle is installed. */
export async function isAntigravityInstalled(): Promise<boolean> {
  try {
    await fsp.access(ANTIGRAVITY_APP_BUNDLE);
    return true;
  } catch {
    return false;
  }
}

/**
 * Finds the running Antigravity language server and the HTTP port it exposes.
 *
 * Reads the daemon registry for new versions, or command-line credentials for
 * older versions. Registry entries must belong to the running language server.
 */
export async function discoverAntigravityConnection(): Promise<AntigravityConnection | null> {
  const now = Date.now();
  if (cachedConnection && now - cachedConnection.readAt < CONNECTION_CACHE_MS) {
    return cachedConnection.value;
  }

  const fromEnv = readConnectionFromEnvironment();
  if (fromEnv) {
    cachedConnection = { value: fromEnv, readAt: now };
    return fromEnv;
  }

  if (process.platform !== 'darwin') {
    cachedConnection = { value: null, readAt: now };
    return null;
  }

  let processLine: string | null = null;
  try {
    const { stdout } = await execFileAsync('ps', ['-ax', '-o', 'pid=,command='], {
      maxBuffer: 8 * 1024 * 1024,
    });
    processLine = stdout
      .split('\n')
      .find((line) => line.includes('/language_server') && line.includes('--standalone')) ?? null;
  } catch {
    processLine = null;
  }

  if (!processLine) {
    cachedConnection = { value: null, readAt: now };
    return null;
  }

  const pidMatch = processLine.trim().match(/^(\d+)\s/);
  const tokenMatch = processLine.match(/--csrf_token\s+(\S+)/);
  const pid = pidMatch ? Number.parseInt(pidMatch[1], 10) : 0;
  const csrfToken = tokenMatch?.[1] ?? '';
  if (!pid) {
    cachedConnection = { value: null, readAt: now };
    return null;
  }

  // Antigravity 2.37 publishes credentials here instead of --csrf_token.
  const daemonDir = path.join(antigravityHomeDir(), 'daemon');
  const records = await fsp.readdir(daemonDir).catch(() => [] as string[]);
  for (const name of records) {
    if (!/^hub_\d+\.json$/.test(name)) continue;
    try {
      const record = readObjectRecord(JSON.parse(await fsp.readFile(path.join(daemonDir, name), 'utf8')));
      const port = record?.httpPort;
      const token = record?.csrfToken;
      if (record?.pid !== pid || typeof port !== 'number' || !Number.isInteger(port)
        || port < 1 || port > 65535 || typeof token !== 'string' || !token.trim()) continue;
      if (await isAntigravityHttpPort(port)) {
        const connection = { address: `127.0.0.1:${port}`, csrfToken: token, pid };
        cachedConnection = { value: connection, readAt: now };
        return connection;
      }
    } catch {
      // Ignore stale or partially written records.
    }
  }
  if (!csrfToken) {
    cachedConnection = { value: null, readAt: now };
    return null;
  }

  const ports = await listListeningPorts(pid);
  for (const port of ports) {
    if (await isAntigravityHttpPort(port)) {
      const connection = { address: `127.0.0.1:${port}`, csrfToken, pid };
      cachedConnection = { value: connection, readAt: now };
      return connection;
    }
  }

  cachedConnection = { value: null, readAt: now };
  return null;
}

/** Reads an explicitly injected endpoint, used by tests and advanced setups. */
function readConnectionFromEnvironment(): AntigravityConnection | null {
  const address = process.env.ANTIGRAVITY_LS_ADDRESS?.trim();
  const csrfToken = process.env.ANTIGRAVITY_CSRF_TOKEN?.trim();
  if (!address || !csrfToken) {
    return null;
  }
  return { address, csrfToken, pid: 0 };
}

/** Lists TCP ports on which the language-server process is listening. */
async function listListeningPorts(pid: number): Promise<number[]> {
  try {
    const { stdout } = await execFileAsync('lsof', [
      '-nP',
      '-p',
      String(pid),
      '-a',
      '-iTCP',
      '-sTCP:LISTEN',
    ]);
    const ports = new Set<number>();
    for (const match of stdout.matchAll(/:(\d+)\s+\(LISTEN\)/g)) {
      const port = Number.parseInt(match[1], 10);
      if (Number.isFinite(port)) {
        ports.add(port);
      }
    }
    return [...ports];
  } catch {
    return [];
  }
}

/** Probes one port for the language server's unauthenticated health endpoint. */
async function isAntigravityHttpPort(port: number): Promise<boolean> {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/healthz`, {
      signal: AbortSignal.timeout(1_500),
    });
    if (!response.ok) {
      return false;
    }
    const payload = (await response.json()) as unknown;
    return readObjectRecord(payload)?.status === 'ok';
  } catch {
    return false;
  }
}

/**
 * Returns a live connection, optionally launching Antigravity and waiting for
 * its language server to come up.
 */
export async function ensureAntigravityConnection(options: { autoStart?: boolean } = {}): Promise<AntigravityConnection> {
  const existing = await discoverAntigravityConnection();
  if (existing) {
    return existing;
  }

  if (options.autoStart && await isAntigravityInstalled()) {
    try {
      await execFileAsync('open', ['-a', 'Antigravity']);
    } catch {
      // Fall through to the polling timeout and the explicit error below.
    }

    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline) {
      invalidateAntigravityConnectionCache();
      const connection = await discoverAntigravityConnection();
      if (connection) {
        return connection;
      }
      await new Promise((resolve) => setTimeout(resolve, 1_000));
    }
  }

  throw new AppError('Antigravity 未运行。请先打开 Antigravity 应用并登录。', {
    code: 'ANTIGRAVITY_NOT_RUNNING',
    statusCode: 409,
  });
}

/**
 * Calls one language-server RPC through its JSON/HTTP connect endpoint.
 *
 * The server reports application errors in a 200 response body, so both the
 * HTTP status and the `{code,message}` envelope are checked.
 */
export async function antigravityRpc(
  method: string,
  body: AnyRecord,
  connection: AntigravityConnection,
  timeoutMs = 30_000,
): Promise<AnyRecord> {
  let response: Response;
  try {
    response = await fetch(
      `http://${connection.address}/exa.language_server_pb.LanguageServerService/${method}`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-codeium-csrf-token': connection.csrfToken,
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      },
    );
  } catch (error) {
    throw new AppError(
      `无法连接 Antigravity 语言服务：${error instanceof Error ? error.message : String(error)}`,
      { code: 'ANTIGRAVITY_UNREACHABLE', statusCode: 409 },
    );
  }

  const payload = (await response.json().catch(() => null)) as unknown;
  const record = readObjectRecord(payload);
  if (!response.ok) {
    throw new AppError(
      record?.message ? String(record.message) : `Antigravity RPC ${method} failed with ${response.status}`,
      { code: 'ANTIGRAVITY_RPC_FAILED', statusCode: 502 },
    );
  }
  if (record && typeof record.code === 'string' && record.code && typeof record.message === 'string') {
    throw new AppError(record.message, { code: 'ANTIGRAVITY_RPC_FAILED', statusCode: 502 });
  }

  return record ?? {};
}

/** Reads the signed-in user, or null when Antigravity has no session. */
export async function readAntigravityUser(
  connection: AntigravityConnection,
): Promise<{ name: string | null; email: string | null } | null> {
  try {
    const payload = await antigravityRpc('GetUserStatus', {}, connection, 10_000);
    const user = readObjectRecord(payload.userStatus);
    if (!user) {
      return null;
    }
    return {
      name: typeof user.name === 'string' ? user.name : null,
      email: typeof user.email === 'string' ? user.email : null,
    };
  } catch {
    return null;
  }
}

/** One project resource path decoded from Antigravity's project store. */
async function listProjectWorkspaces(): Promise<Map<string, string>> {
  const workspaces = new Map<string, string>();
  const directory = path.join(antigravityConfigHome(), 'projects');
  let entries: string[];
  try {
    entries = await fsp.readdir(directory);
  } catch {
    return workspaces;
  }

  for (const entry of entries) {
    if (!entry.endsWith('.json')) {
      continue;
    }
    try {
      const parsed = readObjectRecord(JSON.parse(await fsp.readFile(path.join(directory, entry), 'utf8')));
      const project = readObjectRecord(parsed?.project) ?? parsed;
      const projectId = typeof project?.id === 'string' ? project.id : '';
      if (!projectId) {
        continue;
      }
      const resources = readObjectRecord(project?.projectResources)?.resources;
      if (!Array.isArray(resources)) {
        continue;
      }
      for (const resource of resources) {
        const folder = readObjectRecord(resource);
        const gitFolder = readObjectRecord(folder?.gitFolder);
        const plainFolder = readObjectRecord(folder?.folder);
        const uri = typeof gitFolder?.folderUri === 'string'
          ? gitFolder.folderUri
          : typeof plainFolder?.folderUri === 'string'
            ? plainFolder.folderUri
            : typeof folder?.folderUri === 'string'
              ? folder.folderUri
              : '';
        const workspacePath = decodeFileUri(uri);
        if (workspacePath) {
          workspaces.set(path.resolve(workspacePath), projectId);
        }
      }
    } catch {
      // A project file being written is not a reason to fail the whole lookup.
    }
  }

  return workspaces;
}

/**
 * Resolves the main repository root if `targetPath` is located inside a git repository
 * or a git worktree.
 */
async function resolveGitRepositoryRoot(targetPath: string): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], {
      cwd: targetPath,
      timeout: 5_000,
    });
    const gitCommonDir = stdout.trim();
    if (!gitCommonDir) {
      return null;
    }
    return path.resolve(path.dirname(gitCommonDir));
  } catch {
    return null;
  }
}

/**
 * Ensures that an Antigravity project configuration exists for `workspacePath`.
 *
 * If a parent project is known (e.g. from a git worktree), adds the workspace
 * as a resource to that project file. If no project exists at all, creates
 * a standalone workspace-only project in Antigravity's config directory.
 */
async function autoRegisterAntigravityWorkspace(
  workspacePath: string,
  parentProjectId?: string | null,
): Promise<string | null> {
  const directory = path.join(antigravityConfigHome(), 'projects');
  try {
    await fsp.mkdir(directory, { recursive: true });
  } catch {
    return null;
  }

  const normalized = path.resolve(workspacePath);
  const targetUri = pathToFileURL(normalized).href;

  if (parentProjectId) {
    const projectFilePath = path.join(directory, `${parentProjectId}.json`);
    try {
      const content = await fsp.readFile(projectFilePath, 'utf8');
      const parsed = readObjectRecord(JSON.parse(content));
      if (parsed) {
        const project = readObjectRecord(parsed.project) ?? parsed;
        const projectResources = readObjectRecord(project.projectResources);
        const resources = Array.isArray(projectResources?.resources) ? [...projectResources.resources] : [];

        const alreadyExists = resources.some((resource) => {
          const folder = readObjectRecord(resource);
          const gitFolder = readObjectRecord(folder?.gitFolder);
          const plainFolder = readObjectRecord(folder?.folder);
          const uri = typeof gitFolder?.folderUri === 'string'
            ? gitFolder.folderUri
            : typeof plainFolder?.folderUri === 'string'
              ? plainFolder.folderUri
              : typeof folder?.folderUri === 'string'
                ? folder.folderUri
                : '';
          const decoded = decodeFileUri(uri);
          return decoded && path.resolve(decoded) === normalized;
        });

        if (!alreadyExists) {
          resources.push({
            gitFolder: {
              folderUri: targetUri,
            },
          });
          if (project.projectResources && typeof project.projectResources === 'object') {
            (project.projectResources as AnyRecord).resources = resources;
          } else {
            project.projectResources = { resources };
          }
          await fsp.writeFile(projectFilePath, JSON.stringify(parsed, null, 2), 'utf8');
        }
        return parentProjectId;
      }
    } catch {
      // Failed to update parent project file, fall through to standalone creation
    }
  }

  try {
    const projectId = crypto.randomUUID();
    const folderName = path.basename(normalized) || 'project';
    const projectFilePath = path.join(directory, `${projectId}.json`);
    const projectContent = {
      id: projectId,
      name: folderName,
      projectResources: {
        resources: [
          {
            gitFolder: {
              folderUri: targetUri,
            },
          },
        ],
      },
      permissionGrants: {
        v2Migrated: true,
      },
      settings: {},
      isWorkspaceOnly: true,
    };
    await fsp.writeFile(projectFilePath, JSON.stringify(projectContent, null, 2), 'utf8');
    return projectId;
  } catch {
    return null;
  }
}

/** Resolves the Antigravity project id that owns a workspace. */
export async function resolveAntigravityProjectId(workspacePath: string): Promise<string> {
  const normalized = path.resolve(workspacePath);
  const projects = await listProjectWorkspaces();
  const direct = projects.get(normalized);
  if (direct) {
    return direct;
  }

  // CloudCLI projects are usually repository roots, but a workspace can also
  // be opened from a subdirectory. Prefer the deepest ancestor Antigravity knows.
  let bestMatch: { length: number; projectId: string } | null = null;
  for (const [workspace, projectId] of projects) {
    if (normalized === workspace || normalized.startsWith(`${workspace}/`)) {
      if (!bestMatch || workspace.length > bestMatch.length) {
        bestMatch = { length: workspace.length, projectId };
      }
    }
  }
  if (bestMatch) {
    return bestMatch.projectId;
  }

  // A project can also be known only through its conversations (for example
  // after the project JSON was removed). The summaries table keeps the same
  // workspace-to-project mapping.
  for (const summary of readAllConversationSummaries()) {
    if (summary.workspaceUris.some((uri) => decodeFileUri(uri) === normalized)) {
      if (summary.projectId) {
        return summary.projectId;
      }
    }
  }

  // If the workspace is inside a git worktree, resolve the main repository root.
  const gitRoot = await resolveGitRepositoryRoot(normalized);
  if (gitRoot) {
    const parentProjectId = projects.get(gitRoot);
    if (parentProjectId) {
      await autoRegisterAntigravityWorkspace(normalized, parentProjectId);
      return parentProjectId;
    }
  }

  // If it's still not known, auto-create a project entry so Antigravity can operate
  // on newly created folders or unattached worktrees without requiring GUI interaction.
  const autoCreatedId = await autoRegisterAntigravityWorkspace(normalized, null);
  if (autoCreatedId) {
    return autoCreatedId;
  }

  throw new AppError(
    'Antigravity 中还没有这个工作区。请先在 Antigravity 里打开该文件夹，再回来发送消息。',
    { code: 'ANTIGRAVITY_PROJECT_NOT_FOUND', statusCode: 409 },
  );
}

/** Decodes a `file://` URI into an absolute path, or returns null. */
export function decodeFileUri(value: unknown): string | null {
  if (typeof value !== 'string' || !value) {
    return null;
  }
  try {
    if (value.startsWith('file://')) {
      return fileURLToPath(value);
    }
    return decodeURIComponent(value);
  } catch {
    return null;
  }
}

/**
 * Reads every main conversation summary from Antigravity's index.
 *
 * Subagent and battle-arm conversations are excluded: they are internal
 * branches, not sessions the user started from this app.
 */
export function readAllConversationSummaries(): AntigravityConversationSummary[] {
  let db: Database.Database | null = null;
  try {
    db = new Database(antigravitySummariesDbPath(), { readonly: true, fileMustExist: true });
    const rows = db.prepare(`
      SELECT conversation_id, title, project_id, workspace_uris, status, step_count,
             last_modified_time, last_user_input_time, source, nesting_depth,
             parent_conversation_id, battle_id
      FROM conversation_summaries
      WHERE nesting_depth = 0
        AND (parent_conversation_id IS NULL OR parent_conversation_id = '')
        AND (battle_id IS NULL OR battle_id = '')
      ORDER BY last_modified_time DESC
    `).all() as AnyRecord[];

    return rows.map(mapSummaryRow).filter((summary) => summary.conversationId);
  } catch {
    return [];
  } finally {
    db?.close();
  }
}

/** Reads one conversation's live status and step count. */
export function readConversationSummary(conversationId: string): AntigravityConversationSummary | null {
  let db: Database.Database | null = null;
  try {
    db = new Database(antigravitySummariesDbPath(), { readonly: true, fileMustExist: true });
    const row = db.prepare(`
      SELECT conversation_id, title, project_id, workspace_uris, status, step_count,
             last_modified_time, last_user_input_time, source, nesting_depth,
             parent_conversation_id, battle_id
      FROM conversation_summaries
      WHERE conversation_id = ?
      LIMIT 1
    `).get(conversationId) as AnyRecord | undefined;
    if (!row) {
      return null;
    }
    const summary = mapSummaryRow(row);
    return summary.conversationId ? summary : null;
  } catch {
    return null;
  } finally {
    db?.close();
  }
}

/** Converts one SQLite row into the provider-neutral summary shape. */
function mapSummaryRow(row: AnyRecord): AntigravityConversationSummary {
  return {
    conversationId: typeof row.conversation_id === 'string' ? row.conversation_id : '',
    title: typeof row.title === 'string' ? row.title : '',
    projectId: typeof row.project_id === 'string' ? row.project_id : '',
    workspaceUris: readWorkspaceUris(row.workspace_uris),
    status: typeof row.status === 'string' ? row.status : '',
    stepCount: Number(row.step_count) || 0,
    lastModifiedTime: typeof row.last_modified_time === 'string' ? row.last_modified_time : null,
    lastUserInputTime: typeof row.last_user_input_time === 'string' ? row.last_user_input_time : null,
    source: typeof row.source === 'string' ? row.source : '',
    nestingDepth: Number(row.nesting_depth) || 0,
    parentConversationId: typeof row.parent_conversation_id === 'string' ? row.parent_conversation_id : '',
    battleId: typeof row.battle_id === 'string' ? row.battle_id : '',
  };
}

/** Parses the JSON workspace URI array stored in SQLite. */
function readWorkspaceUris(value: unknown): string[] {
  if (typeof value !== 'string') {
    return [];
  }
  try {
    const parsed = JSON.parse(value) as unknown;
    return Array.isArray(parsed) ? parsed.filter((uri): uri is string => typeof uri === 'string') : [];
  } catch {
    return [];
  }
}

/** Starts a new Antigravity conversation and returns its id. */
export async function startAntigravityConversation(input: {
  prompt: string;
  model: string;
  title: string;
  projectId: string;
  workspacePath: string;
  connection: AntigravityConnection;
}): Promise<string> {
  const model = resolveAntigravityModelId(input.model);
  const args = [
    'new-conversation',
    `--model=${model}`,
    `--title=${sanitizeTitle(input.title)}`,
    '--',
    input.prompt,
  ];
  const payload = await runAgentApi(args, input);

  const conversation = readObjectRecord(readObjectRecord(payload.response)?.newConversation);
  const conversationId = typeof conversation?.conversationId === 'string' ? conversation.conversationId : '';
  if (!conversationId) {
    throw new AppError('Antigravity 没有返回会话 id。', {
      code: 'ANTIGRAVITY_START_FAILED',
      statusCode: 502,
    });
  }
  return conversationId;
}

/** Sends another turn to an existing Antigravity conversation. */
export async function sendAntigravityMessage(input: {
  conversationId: string;
  prompt: string;
  title?: string;
  projectId: string;
  workspacePath: string;
  connection: AntigravityConnection;
}): Promise<void> {
  const args = ['send-message'];
  if (input.title?.trim()) {
    args.push(`--title=${sanitizeTitle(input.title)}`);
  }
  args.push('--', input.conversationId, input.prompt);
  await runAgentApi(args, input);
}

/** Runs the packaged `agentapi` shim against the live language server. */
async function runAgentApi(
  args: string[],
  context: { projectId: string; workspacePath: string; connection: AntigravityConnection },
): Promise<AnyRecord> {
  let stdout: string;
  try {
    const result = await execFileAsync(antigravityAgentApiPath(), args, {
      cwd: context.workspacePath,
      env: {
        ...process.env,
        ANTIGRAVITY_LS_ADDRESS: context.connection.address,
        ANTIGRAVITY_CSRF_TOKEN: context.connection.csrfToken,
        ANTIGRAVITY_PROJECT_ID: context.projectId,
      },
      timeout: 60_000,
      maxBuffer: 2 * 1024 * 1024,
    });
    stdout = result.stdout;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new AppError(`Antigravity Agent API 调用失败：${message}`, {
      code: 'ANTIGRAVITY_AGENTAPI_FAILED',
      statusCode: 502,
    });
  }

  const payload = readObjectRecord(JSON.parse(stdout || '{}'));
  if (!payload) {
    throw new AppError('Antigravity Agent API 返回了无法解析的响应。', {
      code: 'ANTIGRAVITY_AGENTAPI_INVALID_RESPONSE',
      statusCode: 502,
    });
  }
  if (typeof payload.error === 'string' && payload.error.trim()) {
    throw new AppError(payload.error, {
      code: 'ANTIGRAVITY_AGENTAPI_FAILED',
      statusCode: 502,
    });
  }
  return payload;
}

/** Keeps generated titles from breaking the CLI's option parsing. */
function sanitizeTitle(value: string): string {
  return value.replace(/\s+/g, ' ').trim().slice(0, 80) || 'CloudCLI conversation';
}

/** Reads a conversation's steps, starting at `stepOffset` when provided. */
export async function readCascadeSteps(
  conversationId: string,
  connection: AntigravityConnection,
  stepOffset?: number,
): Promise<AnyRecord[]> {
  const payload = await antigravityRpc(
    'GetCascadeTrajectorySteps',
    {
      cascadeId: conversationId,
      ...(typeof stepOffset === 'number' && stepOffset > 0 ? { stepOffset } : {}),
    },
    connection,
    60_000,
  );
  return Array.isArray(payload.steps) ? payload.steps.filter((step) => readObjectRecord(step)) : [];
}

/** Used by runtime cancellation and history recovery to read the native execution state. */
export async function readAntigravityRunStatus(
  conversationId: string,
  connection: AntigravityConnection,
  timeoutMs = 10_000,
): Promise<string> {
  const payload = await antigravityRpc('GetCascadeTrajectory', {
    cascadeId: conversationId,
    trajectoryVerbosity: 'CLIENT_TRAJECTORY_VERBOSITY_PROD_UI',
    disableRehydration: true,
  }, connection, timeoutMs);
  return typeof payload.status === 'string' ? payload.status : '';
}

/** Runtime cancellation stops background work too, and only succeeds once the native turn is idle. */
export async function cancelAntigravityConversation(
  conversationId: string,
  connection: AntigravityConnection,
): Promise<void> {
  try {
    await antigravityRpc('CancelCascadeInvocation', {
      cascadeId: conversationId,
      killBackgroundTasks: true,
    }, connection, 10_000);
  } catch {
    // CancelCascadeSteps requires explicit step indices; an empty list is a
    // no-op. The tree endpoint stops this conversation and its native children.
    await antigravityRpc('ForceStopCascadeTree', { conversationId }, connection, 10_000);
  }
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const status = await readAntigravityRunStatus(conversationId, connection, Math.max(1, deadline - Date.now()));
    if (status === 'CASCADE_RUN_STATUS_IDLE') return;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error('Antigravity 尚未确认停止，任务可能仍在执行，请重试停止。');
}
