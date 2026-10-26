import { createReadStream, existsSync } from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';

import type { AnyRecord } from '@/shared/types.js';
import { readObjectRecord } from '@/shared/utils.js';

/**
 * Gemini CLI session storage helpers.
 *
 * Gemini writes one append-only JSONL log per conversation under
 * `~/.gemini/tmp/<project>/chats/session-<timestamp>-<shortId>.jsonl`. The
 * project directory is a slug resolved through `~/.gemini/projects.json`, or a
 * legacy hash-based directory; both carry a `.project_root` marker. These
 * helpers are shared by the model, history, token-usage and synchronizer
 * adapters so path resolution only lives in one place.
 */

/** User home Gemini CLI treats as home; `GEMINI_CLI_HOME` overrides it. */
export const GEMINI_USER_HOME = process.env.GEMINI_CLI_HOME?.trim() || os.homedir();
export const GEMINI_HOME = path.join(GEMINI_USER_HOME, '.gemini');
export const GEMINI_TMP_ROOT = path.join(GEMINI_HOME, 'tmp');
export const GEMINI_CHATS_DIR_NAME = 'chats';
export const GEMINI_SESSION_FILE_PREFIX = 'session-';

const SESSION_ID_PATTERN = /^[A-Za-z0-9._-]{1,120}$/;

/** One message row as Gemini stores it in a session log. */
export type GeminiMessageRecord = {
  id?: string;
  timestamp?: string;
  type?: string;
  content?: unknown;
  displayContent?: unknown;
  toolCalls?: unknown[];
  thoughts?: unknown[];
  tokens?: unknown;
  model?: string;
  [key: string]: unknown;
};

/** A Gemini conversation after metadata updates, rewinds and patches are applied. */
export type GeminiConversation = {
  sessionId: string;
  projectHash?: string;
  startTime?: string;
  lastUpdated?: string;
  summary?: string;
  directories?: string[];
  kind?: string;
  messages: GeminiMessageRecord[];
};

/** Result of locating the transcript behind one provider-native session id. */
export type GeminiSessionFile = {
  filePath: string;
  chatsDir: string;
  projectDir: string;
};

/** Returns true for provider-native ids that are safe to use in file matching. */
export function isGeminiSessionId(value: unknown): value is string {
  return typeof value === 'string' && SESSION_ID_PATTERN.test(value.trim());
}

/** Reads the `project path -> slug` map Gemini CLI maintains. */
async function readProjectRegistry(): Promise<Record<string, string>> {
  try {
    const raw = await fsp.readFile(path.join(GEMINI_HOME, 'projects.json'), 'utf8');
    const parsed = JSON.parse(raw) as { projects?: unknown };
    if (!parsed || typeof parsed.projects !== 'object' || parsed.projects === null) {
      return {};
    }
    const projects: Record<string, string> = {};
    for (const [projectPath, slug] of Object.entries(parsed.projects as Record<string, unknown>)) {
      if (typeof slug === 'string' && /^[a-z0-9-]+$/.test(slug)) {
        projects[projectPath] = slug;
      }
    }
    return projects;
  } catch {
    return {};
  }
}

/** Lists every Gemini project storage directory that exists. */
export async function listGeminiProjectDirs(): Promise<string[]> {
  try {
    const entries = await fsp.readdir(GEMINI_TMP_ROOT, { withFileTypes: true });
    return entries
      .filter((entry) => entry.isDirectory())
      .map((entry) => path.join(GEMINI_TMP_ROOT, entry.name));
  } catch {
    return [];
  }
}

/** Resolves the chats directory for one workspace, when Gemini has created one. */
export async function resolveGeminiChatsDir(projectPath: string): Promise<string | null> {
  const normalizedProjectPath = path.resolve(projectPath);
  const registry = await readProjectRegistry();
  const slug = registry[normalizedProjectPath];
  if (slug) {
    const chatsDir = path.join(GEMINI_TMP_ROOT, slug, GEMINI_CHATS_DIR_NAME);
    if (existsSync(chatsDir)) {
      return chatsDir;
    }
  }

  // The registry can lag the directory, or the workspace may have been indexed
  // before Gemini CLI started writing it. Match the ownership marker instead.
  for (const projectDir of await listGeminiProjectDirs()) {
    const owner = await readProjectRootMarker(projectDir);
    if (owner && path.resolve(owner) === normalizedProjectPath) {
      const chatsDir = path.join(projectDir, GEMINI_CHATS_DIR_NAME);
      if (existsSync(chatsDir)) {
        return chatsDir;
      }
    }
  }

  return null;
}

/** Reads the `.project_root` marker Gemini writes into each project directory. */
export async function readProjectRootMarker(projectDir: string): Promise<string | null> {
  try {
    const value = (await fsp.readFile(path.join(projectDir, '.project_root'), 'utf8')).trim();
    return value || null;
  } catch {
    return null;
  }
}

/** Reads the metadata line and message rows from one session log. */
async function readSessionRecords(filePath: string): Promise<AnyRecord[]> {
  const records: AnyRecord[] = [];

  try {
    const stream = createReadStream(filePath, { encoding: 'utf8' });
    const reader = readline.createInterface({ input: stream, crlfDelay: Infinity });
    for await (const line of reader) {
      const trimmed = line.trim();
      if (!trimmed) {
        continue;
      }
      try {
        const parsed = JSON.parse(trimmed) as unknown;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          records.push(parsed as AnyRecord);
        }
      } catch {
        // A partially written final line is expected while a turn streams.
      }
    }
  } catch {
    return records;
  }

  return records;
}

/**
 * Reads one session file and replays its append-only records.
 *
 * Gemini appends `$set` metadata updates, `$rewindTo` rewinds and `$patch`
 * message edits instead of rewriting the file. Legacy sessions are a single
 * JSON document holding `{ sessionId, messages }`.
 */
export async function loadGeminiConversation(filePath: string): Promise<GeminiConversation | null> {
  if (filePath.endsWith('.json')) {
    try {
      const parsed = JSON.parse(await fsp.readFile(filePath, 'utf8')) as AnyRecord;
      if (!parsed || typeof parsed.sessionId !== 'string' || !Array.isArray(parsed.messages)) {
        return null;
      }
      return {
        ...(parsed as unknown as GeminiConversation),
        messages: parsed.messages.filter((entry) => readObjectRecord(entry) !== null) as GeminiMessageRecord[],
      };
    } catch {
      return null;
    }
  }

  const records = await readSessionRecords(filePath);
  if (records.length === 0) {
    return null;
  }

  let metadata: AnyRecord = {};
  let messages: GeminiMessageRecord[] = [];

  const applyPatch = (patch: AnyRecord): void => {
    if (typeof patch.id === 'string') {
      applyMessageUpdate(patch);
    }
    if (Array.isArray(patch.updates)) {
      for (const update of patch.updates) {
        if (readObjectRecord(update)) {
          applyMessageUpdate(update);
        }
      }
    }
    if (Array.isArray(patch.removeIds)) {
      const removed = new Set(patch.removeIds.filter((id): id is string => typeof id === 'string'));
      messages = messages.filter((message) => !message.id || !removed.has(message.id));
    }
    if (Array.isArray(patch.orderIds)) {
      const order = patch.orderIds.filter((id): id is string => typeof id === 'string');
      const byId = new Map(messages.map((message) => [message.id, message]));
      const ordered = order.map((id) => byId.get(id)).filter((message): message is GeminiMessageRecord => Boolean(message));
      const orderedIds = new Set(ordered.map((message) => message.id));
      const remaining = messages.filter((message) => !orderedIds.has(message.id));
      messages = [...remaining, ...ordered];
    }
  };

  const applyMessageUpdate = (update: AnyRecord): void => {
    if (typeof update.id !== 'string') {
      return;
    }
    const index = messages.findIndex((message) => message.id === update.id);
    if (index < 0) {
      return;
    }
    const existing = { ...messages[index] };
    if ('content' in update && update.content !== undefined) {
      existing.content = update.content;
    }
    if (Array.isArray(update.toolCalls) && Array.isArray(existing.toolCalls)) {
      const toolCalls = existing.toolCalls.map((call) => {
        const record = readObjectRecord(call);
        return record ? { ...record } : call;
      });
      for (const patch of update.toolCalls) {
        const patchRecord = readObjectRecord(patch);
        if (!patchRecord || typeof patchRecord.id !== 'string') {
          continue;
        }
        const callIndex = toolCalls.findIndex((call) => {
          const record = readObjectRecord(call);
          return record !== null && record.id === patchRecord.id;
        });
        if (callIndex >= 0) {
          const call = readObjectRecord(toolCalls[callIndex]);
          if (call) {
            call.result = patchRecord.result;
          }
        }
      }
      existing.toolCalls = toolCalls;
    }
    messages[index] = existing;
  };

  for (const record of records) {
    if (typeof record.$rewindTo === 'string') {
      const index = messages.findIndex((message) => message.id === record.$rewindTo);
      messages = index >= 0 ? messages.slice(0, index) : [];
      continue;
    }

    if (readObjectRecord(record.$patch)) {
      applyPatch(record.$patch);
      continue;
    }

    if (readObjectRecord(record.$set)) {
      const { messages: checkpointMessages, ...updates } = record.$set;
      metadata = { ...metadata, ...updates };
      if (Array.isArray(checkpointMessages)) {
        messages = checkpointMessages.filter((entry) => readObjectRecord(entry) !== null) as GeminiMessageRecord[];
      }
      continue;
    }

    if (typeof record.id === 'string') {
      messages.push(record as GeminiMessageRecord);
      continue;
    }

    // Initial metadata and later partial-metadata rows both land here.
    if (typeof record.sessionId === 'string') {
      metadata = { ...metadata, ...record };
    }
  }

  if (typeof metadata.sessionId !== 'string') {
    return null;
  }

  return {
    sessionId: metadata.sessionId,
    projectHash: typeof metadata.projectHash === 'string' ? metadata.projectHash : undefined,
    startTime: typeof metadata.startTime === 'string' ? metadata.startTime : undefined,
    lastUpdated: typeof metadata.lastUpdated === 'string' ? metadata.lastUpdated : undefined,
    summary: typeof metadata.summary === 'string' ? metadata.summary : undefined,
    directories: Array.isArray(metadata.directories)
      ? metadata.directories.filter((entry): entry is string => typeof entry === 'string')
      : undefined,
    kind: typeof metadata.kind === 'string' ? metadata.kind : undefined,
    messages,
  };
}

/** Reads only the initial metadata line so sync does not parse whole logs. */
export async function readGeminiSessionHeader(filePath: string): Promise<AnyRecord | null> {
  try {
    const handle = await fsp.open(filePath, 'r');
    try {
      const buffer = Buffer.alloc(8 * 1024);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
      const chunk = buffer.toString('utf8', 0, bytesRead);
      const newline = chunk.indexOf('\n');
      const line = newline >= 0 ? chunk.slice(0, newline) : chunk;
      const parsed = JSON.parse(line) as unknown;
      return readObjectRecord(parsed);
    } finally {
      await handle.close();
    }
  } catch {
    return null;
  }
}

/** Reads the metadata of a legacy single-document session file. */
async function readLegacyJsonHeader(filePath: string): Promise<AnyRecord | null> {
  try {
    const parsed = JSON.parse(await fsp.readFile(filePath, 'utf8')) as unknown;
    return readObjectRecord(parsed);
  } catch {
    return null;
  }
}

/**
 * Locates the transcript for one provider-native session id.
 *
 * The file name only embeds the first eight characters of the id, so every
 * candidate with that suffix is opened and its metadata checked before it is
 * accepted. Scanning is bounded to one project when the caller knows it.
 */
export async function findGeminiSessionFile(
  sessionId: string,
  projectPath?: string | null,
): Promise<GeminiSessionFile | null> {
  if (!isGeminiSessionId(sessionId)) {
    return null;
  }
  const trimmedId = sessionId.trim();
  const shortId = trimmedId.slice(0, 8);
  const projectDirs = projectPath
    ? await resolveProjectDirs(projectPath)
    : await listGeminiProjectDirs();

  for (const projectDir of projectDirs) {
    const chatsDir = path.join(projectDir, GEMINI_CHATS_DIR_NAME);
    let entries: string[];
    try {
      entries = await fsp.readdir(chatsDir);
    } catch {
      continue;
    }

    for (const entry of entries) {
      if (
        !entry.startsWith(GEMINI_SESSION_FILE_PREFIX)
        || (!entry.endsWith(`-${shortId}.jsonl`) && !entry.endsWith(`-${shortId}.json`))
      ) {
        continue;
      }
      const filePath = path.join(chatsDir, entry);
      const header = entry.endsWith('.json')
        ? await readLegacyJsonHeader(filePath)
        : await readGeminiSessionHeader(filePath);
      if (header?.sessionId === trimmedId) {
        return { filePath, chatsDir, projectDir };
      }
    }
  }

  return null;
}

/** Project directories to search for one workspace, registry match first. */
async function resolveProjectDirs(projectPath: string): Promise<string[]> {
  const normalizedProjectPath = path.resolve(projectPath);
  const registry = await readProjectRegistry();
  const slug = registry[normalizedProjectPath];
  const matches: string[] = [];

  if (slug) {
    matches.push(path.join(GEMINI_TMP_ROOT, slug));
  }

  for (const projectDir of await listGeminiProjectDirs()) {
    if (matches.includes(projectDir)) {
      continue;
    }
    const owner = await readProjectRootMarker(projectDir);
    if (owner && path.resolve(owner) === normalizedProjectPath) {
      matches.push(projectDir);
    }
  }

  return matches;
}

/**
 * Resolves the workspace path for a chats directory.
 *
 * Prefers the ownership marker; falls back to the reverse project registry so
 * older directories written before the marker are still indexable.
 */
export async function resolveGeminiProjectPath(projectDir: string): Promise<string | null> {
  const marker = await readProjectRootMarker(projectDir);
  if (marker) {
    return marker;
  }

  const registry = await readProjectRegistry();
  const slug = path.basename(projectDir);
  for (const [projectPath, registeredSlug] of Object.entries(registry)) {
    if (registeredSlug === slug) {
      return projectPath;
    }
  }

  return null;
}

/** Concatenates the text parts of a Gemini content value. */
export function readGeminiContentText(content: unknown): string {
  if (typeof content === 'string') {
    return content;
  }
  if (!Array.isArray(content)) {
    return '';
  }

  return content
    .map((part) => {
      if (typeof part === 'string') {
        return part;
      }
      return readObjectRecord(part) && typeof part.text === 'string' ? part.text : '';
    })
    .filter(Boolean)
    .join('\n');
}

/** Extracts inline image data URLs from a Gemini content value. */
export function readGeminiContentImages(content: unknown): Array<{ data: string }> {
  if (!Array.isArray(content)) {
    return [];
  }
  const images: Array<{ data: string }> = [];
  for (const part of content) {
    if (!readObjectRecord(part) || !readObjectRecord(part.inlineData)) {
      continue;
    }
    const mimeType = typeof part.inlineData.mimeType === 'string' ? part.inlineData.mimeType : 'image/png';
    const data = part.inlineData.data;
    if (typeof data === 'string' && data) {
      images.push({ data: `data:${mimeType};base64,${data}` });
    }
  }
  return images;
}

/**
 * Renders a tool call result.
 *
 * History stores the model-facing content parts plus Gemini's own
 * `resultDisplay`, which is what its TUI shows: a string, a file diff, grep or
 * directory results, a todo list, or ANSI terminal lines. Prefer the display
 * value because function-response parts only contain `[Function Response: …]`
 * markers.
 */
export function readGeminiToolResult(result: unknown, resultDisplay?: unknown): string {
  const text = readGeminiContentText(result);
  if (text.trim()) {
    return text;
  }

  const display = readDisplayValue(resultDisplay);
  if (display) {
    return display;
  }

  const resultRecord = readObjectRecord(result);
  if (resultRecord && typeof resultRecord.output === 'string') {
    return resultRecord.output;
  }

  return '';
}

/** Converts one `ToolResultDisplay` shape into readable text. */
function readDisplayValue(display: unknown): string {
  if (typeof display === 'string') {
    return display;
  }
  if (Array.isArray(display)) {
    // AnsiOutput is an array of lines, each an array of styled text segments.
    return display
      .map((line) => {
        if (typeof line === 'string') {
          return line;
        }
        if (Array.isArray(line)) {
          return line
            .map((segment) => {
              const record = readObjectRecord(segment);
              return record && typeof record.text === 'string' ? record.text : '';
            })
            .join('');
        }
        return '';
      })
      .join('\n')
      .trim();
  }

  const record = readObjectRecord(display);
  if (!record) {
    return '';
  }

  if (typeof record.fileDiff === 'string') {
    return record.fileDiff;
  }
  if (typeof record.payload === 'string' && record.payload.trim()) {
    return record.payload;
  }
  if (Array.isArray(record.files)) {
    const files = record.files.filter((file): file is string => typeof file === 'string');
    const summary = typeof record.summary === 'string' ? record.summary : '';
    return [summary, ...files].filter(Boolean).join('\n');
  }
  if (Array.isArray(record.todos)) {
    return record.todos
      .map((todo) => {
        const todoRecord = readObjectRecord(todo);
        if (!todoRecord || typeof todoRecord.description !== 'string') {
          return '';
        }
        return `- [${typeof todoRecord.status === 'string' ? todoRecord.status : 'pending'}] ${todoRecord.description}`;
      })
      .filter(Boolean)
      .join('\n');
  }
  if (typeof record.summary === 'string') {
    return record.summary;
  }

  return '';
}

