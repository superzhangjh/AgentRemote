import os from 'node:os';
import path from 'node:path';
import { readdir, readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';

import {
  normalizeProviderTimestamp,
  readObjectRecord,
} from '@/shared/utils.js';

/**
 * Filesystem layout used by the Kiro CLI (formerly Amazon Q Developer CLI).
 *
 * Kiro keeps user configuration under `KIRO_HOME/.kiro` and its v1/v2
 * conversation stores in a SQLite database under the platform data directory.
 * `KIRO_DATA_DIR` is honoured first because the CLI itself uses it to relocate
 * that database (for example into a sandbox).
 */
export const KIRO_CLI_BIN = 'kiro-cli';

export const KIRO_HOME = path.join(
  process.env.KIRO_HOME?.trim() || os.homedir(),
  '.kiro',
);

export const KIRO_DATA_DIR = (() => {
  const override = process.env.KIRO_DATA_DIR?.trim();
  if (override) {
    return override;
  }
  if (process.platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support', 'kiro-cli');
  }
  const xdgDataHome = process.env.XDG_DATA_HOME?.trim() || path.join(os.homedir(), '.local', 'share');
  return path.join(xdgDataHome, 'kiro-cli');
})();

export const KIRO_DB_PATH = path.join(KIRO_DATA_DIR, 'data.sqlite3');

/** JSON session fallback store written by older Kiro/Q CLI builds. */
export const KIRO_SESSIONS_ROOT = path.join(KIRO_HOME, 'sessions');

/** User-scoped MCP configuration file (`kiro-cli mcp`). */
export const KIRO_USER_MCP_PATH = path.join(KIRO_HOME, 'settings', 'mcp.json');

export type KiroToolCall = {
  id?: string;
  name: string;
  input?: unknown;
  output?: string;
  isError?: boolean;
};

export type KiroTurn = {
  role: 'user' | 'assistant';
  content: string;
  timestamp?: string;
  thinking?: string[];
  tools?: KiroToolCall[];
};

export type KiroConversation = {
  sessionId: string;
  projectPath: string;
  name?: string;
  updatedAt?: string;
  turns: KiroTurn[];
};

export type KiroStoredSession = {
  sessionId: string;
  projectPath: string;
  name?: string;
  updatedAt?: string;
  /** JSON transcript path when the session came from the file store. */
  jsonPath?: string;
};

const IGNORED_USER_PREFIXES = [
  '<session_context>',
  '<hook_context>',
  '<images_input>',
  '<files_input>',
  '# -- context --',
];

/** True for Kiro's own injected context rows, which are not user input. */
export function isIgnoredKiroUserText(text: string): boolean {
  const trimmed = text.trim();
  return (
    trimmed.length === 0
    || trimmed.startsWith('/')
    || IGNORED_USER_PREFIXES.some((prefix) => trimmed.startsWith(prefix))
  );
}

/**
 * Reads text out of the many shapes Kiro uses for stored content:
 * a plain string, content blocks (`{type:'text',text}`), a tagged content enum
 * (`{Prompt:{prompt}}`, `{Text:{...}}`) or an array of those.
 */
export function readKiroContentText(content: unknown, depth = 0): string {
  if (depth > 6 || content === null || content === undefined) {
    return '';
  }

  if (typeof content === 'string') {
    return content;
  }

  if (Array.isArray(content)) {
    return content
      .map((entry) => readKiroContentText(entry, depth + 1))
      .filter((entry) => entry.trim().length > 0)
      .join('\n');
  }

  const record = readObjectRecord(content);
  if (!record) {
    return '';
  }

  for (const key of ['text', 'Text', 'prompt', 'Prompt', 'message', 'content', 'reasoning']) {
    if (Object.prototype.hasOwnProperty.call(record, key)) {
      const value = record[key];
      if (typeof value === 'string' && value.trim()) {
        return value;
      }
      if (typeof value === 'object' && value !== null) {
        const nested = readKiroContentText(value, depth + 1);
        if (nested.trim()) {
          return nested;
        }
      }
    }
  }

  return '';
}

/** Normalizes one stored tool call, tolerating q/kiro tagged variants. */
function readKiroToolCall(raw: unknown): KiroToolCall | null {
  const record = readObjectRecord(raw);
  if (!record) {
    return null;
  }

  const tagged = readObjectRecord(record.ToolUse) ?? readObjectRecord(record.toolUse);
  const source = tagged ?? record;

  const name = typeof source.name === 'string'
    ? source.name
    : typeof source.tool_name === 'string'
      ? source.tool_name
      : typeof source.toolName === 'string'
        ? source.toolName
        : '';
  if (!name.trim()) {
    return null;
  }

  const id = typeof source.tool_use_id === 'string'
    ? source.tool_use_id
    : typeof source.toolUseId === 'string'
      ? source.toolUseId
      : typeof source.id === 'string'
        ? source.id
        : undefined;

  const input = source.input ?? source.args ?? source.arguments;
  const output = readKiroContentText(
    source.result ?? source.output ?? source.rawOutput ?? source.content,
  );

  return {
    ...(id ? { id } : {}),
    name,
    ...(input !== undefined ? { input } : {}),
    ...(output.trim() ? { output } : {}),
    ...(source.status === 'error' || source.isError === true ? { isError: true } : {}),
  };
}

function readKiroTools(raw: unknown): KiroToolCall[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  return raw
    .map((entry) => readKiroToolCall(entry))
    .filter((entry): entry is KiroToolCall => entry !== null);
}

/**
 * Converts one history entry into a turn.
 *
 * Kiro's v1 store records `{user:{...}}` / `{assistant:{...}}`, while newer
 * builds use `{role, content}` rows. Both are accepted.
 */
function readKiroTurn(raw: unknown): KiroTurn | null {
  const record = readObjectRecord(raw);
  if (!record) {
    return null;
  }

  const roleCandidate = record.role;
  const userRecord = readObjectRecord(record.user) ?? readObjectRecord(record.User);
  const assistantRecord = readObjectRecord(record.assistant) ?? readObjectRecord(record.Assistant);

  const role: 'user' | 'assistant' | null =
    userRecord || roleCandidate === 'user'
      ? 'user'
      : assistantRecord || roleCandidate === 'assistant'
        ? 'assistant'
        : null;
  if (!role) {
    return null;
  }

  const source = userRecord ?? assistantRecord ?? record;
  const content = readKiroContentText(
    source.content ?? source.message ?? record.content ?? record.message,
  );
  const thinking = Array.isArray(source.thoughts)
    ? source.thoughts
        .map((entry) => readKiroContentText(entry))
        .filter((entry) => entry.trim().length > 0)
    : [];
  const tools = readKiroTools(source.tool_uses ?? source.toolUses ?? source.tool_calls ?? source.toolCalls);

  const rawTimestamp = source.timestamp ?? record.timestamp ?? source.created_at ?? record.created_at;
  const timestamp = rawTimestamp === undefined || rawTimestamp === null
    ? undefined
    : normalizeProviderTimestamp(rawTimestamp);

  if (!content.trim() && thinking.length === 0 && tools.length === 0) {
    return null;
  }

  return {
    role,
    content,
    ...(timestamp ? { timestamp } : {}),
    ...(thinking.length > 0 ? { thinking } : {}),
    ...(tools.length > 0 ? { tools } : {}),
  };
}

/** Finds the history array inside a stored conversation payload. */
function extractHistoryArray(raw: unknown): unknown[] {
  if (Array.isArray(raw)) {
    return raw;
  }

  const record = readObjectRecord(raw);
  if (!record) {
    return [];
  }

  for (const key of ['history', 'transcript', 'messages', 'conversation', 'state']) {
    const value = record[key];
    if (Array.isArray(value)) {
      return value;
    }
    const nested = readObjectRecord(value);
    if (nested) {
      for (const nestedKey of ['history', 'transcript', 'messages']) {
        if (Array.isArray(nested[nestedKey])) {
          return nested[nestedKey] as unknown[];
        }
      }
    }
  }

  return [];
}

/** Reads workspace/session metadata out of a stored conversation payload. */
function readConversationMetadata(raw: unknown): {
  sessionId?: string;
  projectPath?: string;
  name?: string;
} {
  const record = readObjectRecord(raw);
  if (!record) {
    return {};
  }

  const candidates = [
    record,
    readObjectRecord(record.conversation) ?? {},
    readObjectRecord(record.state) ?? {},
    readObjectRecord(record.metadata) ?? {},
  ];

  let sessionId: string | undefined;
  let projectPath: string | undefined;
  let name: string | undefined;

  for (const candidate of candidates) {
    if (!sessionId && typeof candidate.session_id === 'string') sessionId = candidate.session_id;
    if (!sessionId && typeof candidate.sessionId === 'string') sessionId = candidate.sessionId;
    if (!projectPath) {
      for (const key of ['workspace_path', 'workspacePath', 'project_path', 'projectPath', 'cwd']) {
        const value = candidate[key];
        if (typeof value === 'string' && path.isAbsolute(value)) {
          projectPath = value;
          break;
        }
      }
    }
    if (!name && typeof candidate.title === 'string' && candidate.title.trim()) {
      name = candidate.title.trim();
    }
    if (!name && typeof candidate.name === 'string' && candidate.name.trim()) {
      name = candidate.name.trim();
    }
  }

  return {
    ...(sessionId ? { sessionId } : {}),
    ...(projectPath ? { projectPath } : {}),
    ...(name ? { name } : {}),
  };
}

/** Converts a stored conversation payload into normalized turns. */
export function parseKiroConversationValue(
  raw: unknown,
  fallbackSessionId: string,
  fallbackProjectPath: string,
): KiroConversation | null {
  const turns = extractHistoryArray(raw)
    .map((entry) => readKiroTurn(entry))
    .filter((entry): entry is KiroTurn => entry !== null);
  if (turns.length === 0) {
    return null;
  }

  const metadata = readConversationMetadata(raw);
  const firstUserText = turns.find((turn) => turn.role === 'user')?.content ?? '';

  return {
    sessionId: metadata.sessionId ?? fallbackSessionId,
    projectPath: metadata.projectPath ?? fallbackProjectPath,
    ...(metadata.name
      ? { name: metadata.name }
      : firstUserText.trim()
        ? { name: firstUserText.split('\n')[0]?.slice(0, 120) }
        : {}),
    turns,
  };
}

type KiroDbRow = {
  key?: string | null;
  value: string;
  created_at?: number | null;
  updated_at?: number | null;
};

/**
 * Opens Kiro's conversation database read-only.
 *
 * A missing database is a normal state (the CLI has not been used yet), so the
 * caller receives `null` instead of an exception.
 */
async function openKiroDatabase(): Promise<import('better-sqlite3').Database | null> {
  if (!existsSync(KIRO_DB_PATH)) {
    return null;
  }

  try {
    const { default: Database } = await import('better-sqlite3');
    return new Database(KIRO_DB_PATH, { readonly: true, fileMustExist: true });
  } catch {
    return null;
  }
}

function parseRowValue(row: KiroDbRow): unknown {
  try {
    const parsed = JSON.parse(row.value) as unknown;
    return readObjectRecord(parsed) ?? parsed;
  } catch {
    return null;
  }
}

function rowTimestamp(row: KiroDbRow): string | undefined {
  const raw = row.updated_at ?? row.created_at ?? undefined;
  return raw === undefined || raw === null ? undefined : normalizeProviderTimestamp(raw);
}

type KiroCliContentBlocks = {
  text: string[];
  thinking: string[];
  tools: KiroToolCall[];
};

/** Splits a Kiro CLI `content` array into text, thinking and tool blocks. */
function readKiroCliBlocks(content: unknown, depth = 0): KiroCliContentBlocks {
  const result: KiroCliContentBlocks = { text: [], thinking: [], tools: [] };
  if (depth > 3 || content === null || content === undefined) {
    return result;
  }

  if (typeof content === 'string') {
    result.text.push(content);
    return result;
  }

  if (Array.isArray(content)) {
    for (const entry of content) {
      const nested = readKiroCliBlocks(entry, depth + 1);
      result.text.push(...nested.text);
      result.thinking.push(...nested.thinking);
      result.tools.push(...nested.tools);
    }
    return result;
  }

  const record = readObjectRecord(content);
  if (!record) {
    return result;
  }

  const blockKind = typeof record.kind === 'string' ? record.kind : '';
  if (blockKind === 'text') {
    const text = readKiroContentText(record.data);
    if (text.trim()) result.text.push(text);
    return result;
  }
  if (blockKind === 'thinking' || blockKind === 'reasoning') {
    const thought = readKiroContentText(record.data);
    if (thought.trim()) result.thinking.push(thought);
    return result;
  }
  if (blockKind === 'toolUse' || blockKind === 'tool_use' || blockKind === 'toolCall') {
    const tool = readKiroToolCall(record.data ?? record);
    if (tool) result.tools.push(tool);
    return result;
  }

  // Unknown block kinds fall back to a plain text read so nothing is lost.
  const text = readKiroContentText(record);
  if (text.trim()) result.text.push(text);
  return result;
}

function timestampFromMeta(meta: unknown): string | undefined {
  const record = readObjectRecord(meta);
  const raw = record?.timestamp ?? record?.created_at ?? record?.updated_at;
  return raw === undefined || raw === null ? undefined : normalizeProviderTimestamp(raw);
}

/**
 * Parses Kiro CLI's `~/.kiro/sessions/cli/<session>.jsonl` transcript.
 *
 * Each row is `{version, kind, data}`; `Prompt` and `AssistantMessage` carry
 * `content` blocks, and tool rows use their own `kind`.
 */
export function parseKiroCliTranscript(text: string): KiroTurn[] {
  const turns: KiroTurn[] = [];
  const toolsById = new Map<string, KiroToolCall>();

  const appendTools = (tools: KiroToolCall[], timestamp?: string): void => {
    if (tools.length === 0) return;
    for (const tool of tools) {
      if (tool.id) toolsById.set(tool.id, tool);
    }
    const last = turns[turns.length - 1];
    if (last?.role === 'assistant') {
      last.tools = [...(last.tools ?? []), ...tools];
      return;
    }
    turns.push({
      role: 'assistant',
      content: '',
      ...(timestamp ? { timestamp } : {}),
      tools,
    });
  };

  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;

    let row: Record<string, unknown> | null = null;
    try {
      row = readObjectRecord(JSON.parse(trimmed));
    } catch {
      continue;
    }
    if (!row) continue;

    const kind = typeof row.kind === 'string' ? row.kind : '';
    const data = readObjectRecord(row.data);
    const timestamp = timestampFromMeta(data?.meta);

    if (kind === 'Prompt') {
      const blocks = readKiroCliBlocks(data?.content);
      turns.push({
        role: 'user',
        content: blocks.text.join('\n'),
        ...(timestamp ? { timestamp } : {}),
      });
      continue;
    }

    if (kind === 'AssistantMessage' || kind === 'Assistant') {
      const blocks = readKiroCliBlocks(data?.content);
      turns.push({
        role: 'assistant',
        content: blocks.text.join('\n'),
        ...(timestamp ? { timestamp } : {}),
        ...(blocks.thinking.length > 0 ? { thinking: blocks.thinking } : {}),
        ...(blocks.tools.length > 0 ? { tools: blocks.tools } : {}),
      });
      for (const tool of blocks.tools) {
        if (tool.id) toolsById.set(tool.id, tool);
      }
      continue;
    }

    if (kind === 'ToolUse' || kind === 'ToolCall') {
      const tool = readKiroToolCall(data ?? row);
      if (tool) appendTools([tool], timestamp);
      continue;
    }

    if (kind === 'ToolResult') {
      const toolId = typeof data?.tool_use_id === 'string'
        ? data.tool_use_id
        : typeof data?.toolUseId === 'string'
          ? data.toolUseId
          : '';
      const resultBlocks = readKiroCliBlocks(data?.content);
      const output = resultBlocks.text.length > 0
        ? resultBlocks.text.join('\n')
        : readKiroContentText(data?.output ?? data?.content);
      const tool = toolId ? toolsById.get(toolId) : undefined;
      if (tool) {
        tool.output = output;
        tool.isError = data?.status === 'error' || data?.isError === true;
      }
    }
  }

  return turns.filter((turn) => turn.role === 'user' || turn.content.trim() || turn.thinking?.length || turn.tools?.length);
}

/**
 * Parses the v3 conversation store (`<hash>/sess_<id>/messages.jsonl`).
 *
 * Each row is `{id, timestamp, payload}`; `payload.type` identifies user,
 * assistant, tool_call and tool_result events.
 */
export function parseKiroV3Transcript(text: string): KiroTurn[] {
  const turns: KiroTurn[] = [];
  const toolsById = new Map<string, KiroToolCall>();

  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;

    let row: Record<string, unknown> | null = null;
    try {
      row = readObjectRecord(JSON.parse(trimmed));
    } catch {
      continue;
    }
    if (!row) continue;

    const payload = readObjectRecord(row.payload);
    const type = typeof payload?.type === 'string' ? payload.type : '';
    const timestamp = typeof row.timestamp === 'string'
      ? normalizeProviderTimestamp(row.timestamp)
      : undefined;

    if (type === 'user') {
      turns.push({
        role: 'user',
        content: readKiroContentText(payload?.content),
        ...(timestamp ? { timestamp } : {}),
      });
      continue;
    }

    if (type === 'assistant') {
      const content = readKiroContentText(payload?.content);
      const operationType = typeof payload?.operationType === 'string' ? payload.operationType : '';
      const isThinking = operationType === 'Think' || operationType === 'Reasoning';
      if (isThinking) {
        turns.push({
          role: 'assistant',
          content: '',
          ...(timestamp ? { timestamp } : {}),
          thinking: [content],
        });
      } else if (content.trim()) {
        turns.push({
          role: 'assistant',
          content,
          ...(timestamp ? { timestamp } : {}),
        });
      }
      continue;
    }

    if (type === 'tool_call') {
      const tool: KiroToolCall = {
        ...(typeof payload?.toolCallId === 'string' ? { id: payload.toolCallId } : {}),
        name: typeof payload?.toolName === 'string' && payload.toolName
          ? payload.toolName
          : typeof payload?.title === 'string' && payload.title
            ? payload.title
            : 'tool',
        ...(payload?.args !== undefined ? { input: payload.args } : {}),
        ...(payload?.status === 'failed' || payload?.status === 'error' ? { isError: true } : {}),
      };
      if (tool.id) toolsById.set(tool.id, tool);
      const appended = readKiroContentText(payload?.output ?? payload?.content);
      if (appended.trim()) tool.output = appended;

      const last = turns[turns.length - 1];
      if (last?.role === 'assistant') {
        last.tools = [...(last.tools ?? []), tool];
      } else {
        turns.push({
          role: 'assistant',
          content: '',
          ...(timestamp ? { timestamp } : {}),
          tools: [tool],
        });
      }
      continue;
    }

    if (type === 'tool_result') {
      const toolId = typeof payload?.toolCallId === 'string' ? payload.toolCallId : '';
      const tool = toolId ? toolsById.get(toolId) : undefined;
      if (tool) {
        tool.output = readKiroContentText(payload?.output ?? payload?.content);
        tool.isError = payload?.status === 'failed'
          || payload?.status === 'error'
          || payload?.isError === true;
      }
    }
  }

  return turns.filter((turn) => turn.role === 'user' || turn.content.trim() || turn.thinking?.length || turn.tools?.length);
}

function buildKiroConversation(input: {
  sessionId: string;
  projectPath: string;
  name?: string;
  updatedAt?: string;
  turns: KiroTurn[];
}): KiroConversation | null {
  if (input.turns.length === 0) {
    return null;
  }

  const firstUserText = input.turns.find((turn) => turn.role === 'user')?.content ?? '';
  return {
    sessionId: input.sessionId,
    projectPath: input.projectPath,
    ...(input.name
      ? { name: input.name }
      : firstUserText.trim()
        ? { name: firstUserText.split('\n')[0]?.slice(0, 120) }
        : {}),
    ...(input.updatedAt ? { updatedAt: input.updatedAt } : {}),
    turns: input.turns,
  };
}

type KiroCliMetadata = {
  sessionId: string;
  projectPath: string;
  name?: string;
  updatedAt?: string;
  transcriptPath: string;
};

/** Reads the CLI metadata JSON beside a `<session>.jsonl` transcript. */
async function readKiroCliMetadata(sessionId: string): Promise<KiroCliMetadata | null> {
  const transcriptPath = path.join(KIRO_SESSIONS_ROOT, 'cli', `${sessionId}.jsonl`);
  if (!existsSync(transcriptPath)) {
    return null;
  }

  let meta: Record<string, unknown> = {};
  try {
    meta = readObjectRecord(JSON.parse(await readFile(
      path.join(KIRO_SESSIONS_ROOT, 'cli', `${sessionId}.json`),
      'utf8',
    ))) ?? {};
  } catch {
    // Missing or partial metadata still leaves the transcript readable.
  }

  const projectPath = typeof meta.cwd === 'string' && path.isAbsolute(meta.cwd) ? meta.cwd : '';
  if (!projectPath) {
    return null;
  }

  return {
    sessionId: typeof meta.session_id === 'string' && meta.session_id ? meta.session_id : sessionId,
    projectPath,
    ...(typeof meta.title === 'string' && meta.title.trim() ? { name: meta.title.trim() } : {}),
    ...(typeof meta.updated_at === 'string' ? { updatedAt: meta.updated_at } : {}),
    transcriptPath,
  };
}

type KiroV3Metadata = {
  sessionId: string;
  projectPath: string;
  name?: string;
  updatedAt?: string;
  transcriptPath: string;
  sessionPath: string;
};

/** Reads one v3 `session.json` beside its `messages.jsonl` transcript. */
async function readKiroV3Metadata(sessionDir: string): Promise<KiroV3Metadata | null> {
  const sessionPath = path.join(sessionDir, 'session.json');
  const transcriptPath = path.join(sessionDir, 'messages.jsonl');
  if (!existsSync(sessionPath) || !existsSync(transcriptPath)) {
    return null;
  }

  let meta: Record<string, unknown> = {};
  try {
    meta = readObjectRecord(JSON.parse(await readFile(sessionPath, 'utf8'))) ?? {};
  } catch {
    return null;
  }

  const workspacePaths = Array.isArray(meta.workspacePaths) ? meta.workspacePaths : [];
  const rootPaths = Array.isArray(meta.rootPaths) ? meta.rootPaths : [];
  const projectPath = [workspacePaths[0], rootPaths[0]]
    .find((entry): entry is string => typeof entry === 'string' && path.isAbsolute(entry));
  if (!projectPath) {
    return null;
  }

  // Amazon Quick drives Kiro through the same v3 store inside its own sandbox
  // (`~/.quickwork/profiles/.../sessions/home/workspace`). Those are not
  // user project folders, so they must not become CloudCLI projects.
  const quickRoot = path.join(os.homedir(), '.quickwork');
  if (projectPath === quickRoot || projectPath.startsWith(`${quickRoot}${path.sep}`)) {
    return null;
  }

  return {
    sessionId: typeof meta.id === 'string' && meta.id ? meta.id : path.basename(sessionDir),
    projectPath,
    ...(typeof meta.title === 'string' && meta.title.trim() ? { name: meta.title.trim() } : {}),
    ...(typeof meta.lastModifiedAt === 'string'
      ? { updatedAt: meta.lastModifiedAt }
      : typeof meta.createdAt === 'string'
        ? { updatedAt: meta.createdAt }
        : {}),
    transcriptPath,
    sessionPath,
  };
}

/** Finds the v3 session directory for one session id. */
async function findKiroV3SessionDir(sessionId: string): Promise<string | null> {
  let workspaceDirs: import('node:fs').Dirent[];
  try {
    workspaceDirs = await readdir(KIRO_SESSIONS_ROOT, { withFileTypes: true });
  } catch {
    return null;
  }

  for (const workspaceDir of workspaceDirs) {
    if (!workspaceDir.isDirectory() || workspaceDir.name === 'cli') {
      continue;
    }
    const root = path.join(KIRO_SESSIONS_ROOT, workspaceDir.name);
    let entries: import('node:fs').Dirent[];
    try {
      entries = await readdir(root, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || !entry.name.startsWith('sess_')) {
        continue;
      }
      if (entry.name === sessionId || entry.name === `sess_${sessionId}`) {
        return path.join(root, entry.name);
      }
    }
  }

  return null;
}

/** Reads the newest stored row for one Kiro session id. */
export async function readKiroStoredSession(sessionId: string): Promise<KiroConversation | null> {
  const normalizedId = sessionId.trim();
  if (!normalizedId) {
    return null;
  }

  // Current CLI engine: metadata JSON plus a JSONL transcript per session.
  const cliMeta = await readKiroCliMetadata(normalizedId);
  if (cliMeta) {
    const turns = parseKiroCliTranscript(await readFile(cliMeta.transcriptPath, 'utf8'));
    const conversation = buildKiroConversation({
      sessionId: cliMeta.sessionId,
      projectPath: cliMeta.projectPath,
      name: cliMeta.name,
      updatedAt: cliMeta.updatedAt,
      turns,
    });
    if (conversation) {
      return conversation;
    }
  }

  // v3/KAS store shared with Amazon Quick: `<hash>/sess_<id>/messages.jsonl`.
  const v3Dir = await findKiroV3SessionDir(normalizedId);
  if (v3Dir) {
    const v3Meta = await readKiroV3Metadata(v3Dir);
    if (v3Meta) {
      const turns = parseKiroV3Transcript(await readFile(v3Meta.transcriptPath, 'utf8'));
      const conversation = buildKiroConversation({
        sessionId: v3Meta.sessionId,
        projectPath: v3Meta.projectPath,
        name: v3Meta.name,
        updatedAt: v3Meta.updatedAt,
        turns,
      });
      if (conversation) {
        return conversation;
      }
    }
  }

  const db = await openKiroDatabase();
  if (db) {
    try {
      const v2 = db
        .prepare(
          `SELECT key, value, created_at, updated_at
             FROM conversations_v2
            WHERE conversation_id = ?
            ORDER BY updated_at DESC
            LIMIT 1`,
        )
        .get(normalizedId) as KiroDbRow | undefined;
      if (v2) {
        const parsed = parseKiroConversationValue(
          parseRowValue(v2),
          normalizedId,
          typeof v2.key === 'string' && path.isAbsolute(v2.key) ? v2.key : '',
        );
        if (parsed) {
          parsed.updatedAt = rowTimestamp(v2);
          return parsed;
        }
      }

      const v1 = db
        .prepare(
          `SELECT key, value
             FROM conversations
            WHERE key = ? OR key LIKE ?
            ORDER BY rowid DESC
            LIMIT 1`,
        )
        .get(normalizedId, `%${normalizedId}`) as KiroDbRow | undefined;
      if (v1) {
        const parsed = parseKiroConversationValue(
          parseRowValue(v1),
          normalizedId,
          typeof v1.key === 'string' && path.isAbsolute(v1.key) ? v1.key : '',
        );
        if (parsed) {
          return parsed;
        }
      }
    } catch {
      // A locked or partially migrated database falls back to the JSON store.
    } finally {
      db.close();
    }
  }

  return readKiroJsonSession(normalizedId);
}

/** Depth-limited JSON search for a session transcript in `~/.kiro/sessions`. */
async function readKiroJsonSession(sessionId: string): Promise<KiroConversation | null> {
  const visited = new Set<string>();

  const walk = async (directory: string, depth: number): Promise<KiroConversation | null> => {
    if (depth > 4 || visited.has(directory)) {
      return null;
    }
    visited.add(directory);

    let entries: import('node:fs').Dirent[];
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch {
      return null;
    }

    for (const entry of entries) {
      const entryPath = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        const nested = await walk(entryPath, depth + 1);
        if (nested) {
          return nested;
        }
        continue;
      }

      if (!entry.name.endsWith('.json') || !entry.name.includes(sessionId)) {
        continue;
      }

      try {
        const parsed = JSON.parse(await readFile(entryPath, 'utf8')) as unknown;
        const conversation = parseKiroConversationValue(
          parsed,
          sessionId,
          path.dirname(entryPath),
        );
        if (conversation) {
          return conversation;
        }
      } catch {
        // Malformed session files are skipped; another file may still match.
      }
    }

    return null;
  };

  return walk(KIRO_SESSIONS_ROOT, 0);
}

/** Lists CLI-engine sessions from `~/.kiro/sessions/cli`. */
async function listKiroCliSessions(): Promise<KiroStoredSession[]> {
  let entries: import('node:fs').Dirent[];
  try {
    entries = await readdir(path.join(KIRO_SESSIONS_ROOT, 'cli'), { withFileTypes: true });
  } catch {
    return [];
  }

  const sessions: KiroStoredSession[] = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.json') || entry.name.endsWith('.jsonl')) {
      continue;
    }
    const meta = await readKiroCliMetadata(path.basename(entry.name, '.json'));
    if (!meta) {
      continue;
    }
    sessions.push({
      sessionId: meta.sessionId,
      projectPath: meta.projectPath,
      ...(meta.name ? { name: meta.name } : {}),
      ...(meta.updatedAt ? { updatedAt: meta.updatedAt } : {}),
      jsonPath: meta.transcriptPath,
    });
  }
  return sessions;
}

/** Lists v3/KAS sessions from `<hash>/sess_<id>` directories. */
async function listKiroV3Sessions(): Promise<KiroStoredSession[]> {
  let workspaceDirs: import('node:fs').Dirent[];
  try {
    workspaceDirs = await readdir(KIRO_SESSIONS_ROOT, { withFileTypes: true });
  } catch {
    return [];
  }

  const sessions: KiroStoredSession[] = [];
  for (const workspaceDir of workspaceDirs) {
    if (!workspaceDir.isDirectory() || workspaceDir.name === 'cli') {
      continue;
    }
    const root = path.join(KIRO_SESSIONS_ROOT, workspaceDir.name);
    let entries: import('node:fs').Dirent[];
    try {
      entries = await readdir(root, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const entry of entries) {
      if (!entry.isDirectory() || !entry.name.startsWith('sess_')) {
        continue;
      }
      const meta = await readKiroV3Metadata(path.join(root, entry.name));
      if (!meta) {
        continue;
      }
      sessions.push({
        sessionId: meta.sessionId,
        projectPath: meta.projectPath,
        ...(meta.name ? { name: meta.name } : {}),
        ...(meta.updatedAt ? { updatedAt: meta.updatedAt } : {}),
        jsonPath: meta.transcriptPath,
      });
    }
  }
  return sessions;
}

/**
 * Resolves the session metadata for one transcript/metadata file the session
 * watcher reports.
 *
 * The synchronizer consumes this instead of re-implementing the CLI/v3 layouts.
 */
export async function readKiroSessionFromArtifact(filePath: string): Promise<KiroStoredSession | null> {
  const baseName = path.basename(filePath);

  if (baseName.endsWith('.jsonl')) {
    if (baseName === 'messages.jsonl') {
      const meta = await readKiroV3Metadata(path.dirname(filePath));
      return meta
        ? {
            sessionId: meta.sessionId,
            projectPath: meta.projectPath,
            ...(meta.name ? { name: meta.name } : {}),
            ...(meta.updatedAt ? { updatedAt: meta.updatedAt } : {}),
            jsonPath: meta.transcriptPath,
          }
        : null;
    }

    if (path.basename(path.dirname(filePath)) === 'cli') {
      const meta = await readKiroCliMetadata(path.basename(filePath, '.jsonl'));
      return meta
        ? {
            sessionId: meta.sessionId,
            projectPath: meta.projectPath,
            ...(meta.name ? { name: meta.name } : {}),
            ...(meta.updatedAt ? { updatedAt: meta.updatedAt } : {}),
            jsonPath: meta.transcriptPath,
          }
        : null;
    }

    return null;
  }

  if (!baseName.endsWith('.json')) {
    return null;
  }

  if (baseName === 'session.json') {
    const meta = await readKiroV3Metadata(path.dirname(filePath));
    return meta
      ? {
          sessionId: meta.sessionId,
          projectPath: meta.projectPath,
          ...(meta.name ? { name: meta.name } : {}),
          ...(meta.updatedAt ? { updatedAt: meta.updatedAt } : {}),
          jsonPath: meta.transcriptPath,
        }
      : null;
  }

  if (path.basename(path.dirname(filePath)) === 'cli') {
    const meta = await readKiroCliMetadata(path.basename(filePath, '.json'));
    return meta
      ? {
          sessionId: meta.sessionId,
          projectPath: meta.projectPath,
          ...(meta.name ? { name: meta.name } : {}),
          ...(meta.updatedAt ? { updatedAt: meta.updatedAt } : {}),
          jsonPath: meta.transcriptPath,
        }
      : null;
  }

  return null;
}

/** Lists every conversation Kiro has stored locally. */
export async function listKiroStoredSessions(): Promise<KiroStoredSession[]> {
  const sessions = new Map<string, KiroStoredSession>();

  for (const session of [...await listKiroCliSessions(), ...await listKiroV3Sessions()]) {
    sessions.set(session.sessionId, session);
  }

  const db = await openKiroDatabase();
  if (db) {
    try {
      const v2Rows = db
        .prepare(
          `SELECT key, conversation_id, value, created_at, updated_at
             FROM conversations_v2
            ORDER BY updated_at DESC`,
        )
        .all() as Array<KiroDbRow & { conversation_id: string }>;

      for (const row of v2Rows) {
        const parsedValue = parseRowValue(row);
        const metadata = readConversationMetadata(parsedValue);
        const projectPath = typeof row.key === 'string' && path.isAbsolute(row.key)
          ? row.key
          : metadata.projectPath;
        if (!projectPath) {
          continue;
        }
        const conversation = parseKiroConversationValue(parsedValue, row.conversation_id, projectPath);
        sessions.set(row.conversation_id, {
          sessionId: row.conversation_id,
          projectPath,
          ...(conversation?.name ?? metadata.name
            ? { name: conversation?.name ?? metadata.name }
            : {}),
          ...(rowTimestamp(row) ? { updatedAt: rowTimestamp(row) } : {}),
        });
      }

      const v1Rows = db
        .prepare(`SELECT key, value, created_at, updated_at FROM conversations ORDER BY rowid DESC`)
        .all() as KiroDbRow[];

      for (const row of v1Rows) {
        const parsedValue = parseRowValue(row);
        const metadata = readConversationMetadata(parsedValue);
        const projectPath = typeof row.key === 'string' && path.isAbsolute(row.key)
          ? row.key
          : metadata.projectPath;
        const sessionId = metadata.sessionId
          ?? (typeof row.key === 'string' ? path.basename(row.key) : '');
        if (!projectPath || !sessionId) {
          continue;
        }
        const conversation = parseKiroConversationValue(parsedValue, sessionId, projectPath);
        if (!conversation) {
          continue;
        }
        sessions.set(sessionId, {
          sessionId,
          projectPath,
          ...(conversation.name ? { name: conversation.name } : {}),
          ...(rowTimestamp(row) ? { updatedAt: rowTimestamp(row) } : {}),
        });
      }
    } catch {
      // Ignore an unreadable database; the JSON scan below still runs.
    } finally {
      db.close();
    }
  }

  for (const session of await listKiroJsonSessions()) {
    if (!sessions.has(session.sessionId)) {
      sessions.set(session.sessionId, session);
    }
  }

  return Array.from(sessions.values());
}

/** Lists JSON-backed sessions from the legacy `~/.kiro/sessions` store. */
async function listKiroJsonSessions(): Promise<KiroStoredSession[]> {
  const sessions: KiroStoredSession[] = [];
  const visited = new Set<string>();

  const walk = async (directory: string, depth: number): Promise<void> => {
    if (depth > 4 || visited.has(directory)) {
      return;
    }
    visited.add(directory);

    let entries: import('node:fs').Dirent[];
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      const entryPath = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        await walk(entryPath, depth + 1);
        continue;
      }
      if (!entry.name.endsWith('.json')) {
        continue;
      }

      try {
        const parsed = JSON.parse(await readFile(entryPath, 'utf8')) as unknown;
        const metadata = readConversationMetadata(parsed);
        // A session whose file does not record its workspace would otherwise
        // create a bogus project pointing inside Kiro's own storage folder.
        if (!metadata.projectPath || !path.isAbsolute(metadata.projectPath)) {
          continue;
        }
        const sessionId = metadata.sessionId
          ?? path.basename(entry.name, '.json');
        const projectPath = metadata.projectPath;
        const conversation = parseKiroConversationValue(parsed, sessionId, projectPath);
        if (!conversation) {
          continue;
        }
        sessions.push({
          sessionId,
          projectPath,
          ...(conversation.name ? { name: conversation.name } : {}),
          ...(conversation.updatedAt ? { updatedAt: conversation.updatedAt } : {}),
          jsonPath: entryPath,
        });
      } catch {
        // Skip malformed/partial files; the next sync pass will retry them.
      }
    }
  };

  await walk(KIRO_SESSIONS_ROOT, 0);
  return sessions;
}
