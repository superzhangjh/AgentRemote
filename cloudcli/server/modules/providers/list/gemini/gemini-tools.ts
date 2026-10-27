import type { AnyRecord } from '@/shared/types.js';
import { readObjectRecord } from '@/shared/utils.js';

/**
 * Maps Gemini CLI tool names onto the names the shared transcript renderers
 * already understand (the Claude-shaped vocabulary). Unmapped tools keep their
 * native name and render through the generic tool card.
 */
const TOOL_NAME_MAP: Record<string, string> = {
  read_file: 'Read',
  read_many_files: 'Read',
  write_file: 'Write',
  replace: 'Edit',
  run_shell_command: 'Bash',
  search_file_content: 'Grep',
  glob: 'Glob',
  list_directory: 'LS',
  web_fetch: 'WebFetch',
  google_web_search: 'WebSearch',
  write_todos: 'TodoWrite',
};

/** Normalizes one Gemini tool call for live events and persisted history. */
export function normalizeGeminiToolCall(
  rawName: unknown,
  rawArgs: unknown,
): { toolName: string; toolInput: unknown } {
  const nativeName = typeof rawName === 'string' && rawName.trim() ? rawName.trim() : 'Unknown Tool';
  const toolName = TOOL_NAME_MAP[nativeName] ?? nativeName;
  const parsedArgs = typeof rawArgs === 'string' ? parseJsonObject(rawArgs) ?? rawArgs : rawArgs;

  const parsedRecord = readObjectRecord(parsedArgs);
  if (!parsedRecord) {
    return { toolName, toolInput: parsedArgs };
  }

  const input: AnyRecord = { ...parsedRecord };

  // Gemini already uses the same snake_case keys as Claude for most tools; the
  // aliases below cover the differences so the diff/read/shell cards line up.
  if (typeof input.path === 'string' && typeof input.file_path !== 'string') {
    input.file_path = input.path;
  }
  if (typeof input.absolute_path === 'string' && typeof input.file_path !== 'string') {
    input.file_path = input.absolute_path;
  }
  if (toolName === 'Grep' && typeof input.include === 'string' && typeof input.glob !== 'string') {
    input.glob = input.include;
  }
  if (toolName === 'Read' && typeof input.start_line === 'number' && typeof input.offset !== 'number') {
    input.offset = input.start_line;
  }
  if (toolName === 'Write' && typeof input.file_path === 'string' && typeof input.content !== 'string') {
    const content = input.file_text ?? input.text;
    if (typeof content === 'string') {
      input.content = content;
    }
  }
  if (toolName === 'Bash' && typeof input.dir_path === 'string' && typeof input.cwd !== 'string') {
    input.cwd = input.dir_path;
  }
  if (toolName === 'TodoWrite' && Array.isArray(input.todos)) {
    // Gemini's checklist rows use `description`; the shared renderer expects
    // Claude's `content` and only understands its three statuses.
    input.todos = input.todos
      .map((todo) => {
        const record = readObjectRecord(todo);
        if (!record || typeof record.description !== 'string') {
          return null;
        }
        const status = record.status === 'in_progress' || record.status === 'completed' ? record.status : 'pending';
        return { content: record.description, status };
      })
      .filter(Boolean);
  }

  return { toolName, toolInput: input };
}

/** Parses a JSON object string, returning null when it is not one. */
function parseJsonObject(value: string): AnyRecord | null {
  try {
    const parsed = JSON.parse(value) as unknown;
    return readObjectRecord(parsed);
  } catch {
    return null;
  }
}
