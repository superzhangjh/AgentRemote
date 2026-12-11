import { parseFilesInputTag, parseImagesInputTag } from '@/shared/image-attachments.js';
import type { AnyRecord } from '@/shared/types.js';
import { normalizeProviderTimestamp, readObjectRecord } from '@/shared/utils.js';
import { decodeFileUri } from '@/modules/providers/list/antigravity/antigravity-client.js';

/** Everything the transcript and the live runtime need from one stored step. */
export type AntigravityParsedStep = {
  index: number;
  timestamp: string;
  status: string;
  /** User-authored text for the transcript; absent for steps the UI should hide. */
  userText?: string;
  /** Image/file attachments recovered from a prompt's path blocks. */
  userImages?: unknown[];
  userFiles?: unknown[];
  /** Assistant prose. Tool-only planner rows have none. */
  assistantText?: string;
  thinking?: string;
  /** The tool call this step represents, with its result when the step is terminal. */
  tool?: {
    id: string;
    name: string;
    input: unknown;
    result?: string;
    isError: boolean;
    terminal: boolean;
  };
  error?: string;
};

const TERMINAL_STEP_STATUSES = new Set([
  'CORTEX_STEP_STATUS_DONE',
  'CORTEX_STEP_STATUS_CANCELED',
  'CORTEX_STEP_STATUS_ERROR',
  'CORTEX_STEP_STATUS_FAILED',
  'DONE',
  'CANCELED',
  'ERROR',
  'FAILED',
]);

export function isTerminalStepStatus(status: string): boolean {
  return TERMINAL_STEP_STATUSES.has(status);
}

/** Extracts a background task id from a task finish notice or system message. */
export function extractFinishedTaskId(text: string): string | null {
  const match = text.match(/Task id\s*["']?([^"'\s]+)["']?\s*finished/i)
    || text.match(/sender=([^\s]+).*finished/i);
  return match ? match[1].trim() : null;
}

/** Matches task ids regardless of whether they have a conversation prefix (e.g. conv/task-1 vs task-1). */
export function resolveMatchingTaskId(activeSet: Iterable<string>, targetId: string): string | null {
  const shortTarget = targetId.includes('/') ? targetId.split('/').pop()! : targetId;
  for (const item of activeSet) {
    if (item === targetId || item.endsWith(`/${shortTarget}`) || shortTarget === item.split('/').pop()) {
      return item;
    }
  }
  return null;
}

/** Tool-name vocabulary shared by Antigravity and the transcript renderers. */
const TOOL_NAME_MAP: Record<string, string> = {
  read_file: 'Read',
  write_file: 'Write',
  edit_file: 'Edit',
  rewrite_file: 'Edit',
  list_dir: 'LS',
  list_directory: 'LS',
  search_file_content: 'Grep',
  search_files: 'Glob',
  web_fetch: 'WebFetch',
  google_web_search: 'WebSearch',
  invoke_subagent: 'Task',
  define_subagent: 'Task',
  manage_subagents: 'Task',
  manage_task: 'Task',
  send_message: 'Message',
};

/** Antigravity argument keys that differ from the Claude-shaped tool cards. */
const ARGUMENT_KEY_MAP: Record<string, string> = {
  Path: 'file_path',
  FilePath: 'file_path',
  AbsolutePath: 'file_path',
  CommandLine: 'command',
  Query: 'pattern',
  Target: 'old_string',
  Replacement: 'new_string',
  Content: 'content',
  Pattern: 'pattern',
  Url: 'url',
  URL: 'url',
};

/** Reads a step's stable index, preferring its trajectory metadata. */
export function readAntigravityStepIndex(step: unknown, fallback: number): number {
  const record = readObjectRecord(step);
  const metadata = readObjectRecord(record?.metadata);
  const info = readObjectRecord(metadata?.sourceTrajectoryStepInfo);
  const index = Number(info?.stepIndex);
  return Number.isFinite(index) && index >= 0 ? index : fallback;
}

/** Describes one Antigravity step for transcript rendering and live streaming. */
export function parseAntigravityStep(step: unknown, fallbackIndex: number): AntigravityParsedStep | null {
  const record = readObjectRecord(step);
  if (!record) {
    return null;
  }

  const index = readAntigravityStepIndex(record, fallbackIndex);
  const metadata = readObjectRecord(record.metadata);
  const status = typeof record.status === 'string' ? record.status : 'CORTEX_STEP_STATUS_DONE';
  const timestamp = readStepTimestamp(metadata);
  const terminal = TERMINAL_STEP_STATUSES.has(status);
  const type = typeof record.type === 'string' ? record.type : '';
  const parsed: AntigravityParsedStep = { index, timestamp, status };
  // System/API failures are stored as their own steps. Attaching the text to
  // every parsed step lets the live runtime report the real provider error
  // instead of ending an empty turn as success.
  const errorText = readStepErrorText(record, type, status);
  if (errorText) {
    parsed.error = errorText;
  }

  if (type === 'CORTEX_STEP_TYPE_USER_INPUT') {
    const userInput = readObjectRecord(record.userInput);
    applyUserContent(parsed, readUserInputText(userInput));
    return parsed;
  }

  if (type === 'CORTEX_STEP_TYPE_SYSTEM_MESSAGE') {
    applyUserContent(parsed, readSystemUserText(readObjectRecord(record.systemMessage)));
    return parsed;
  }

  if (type === 'CORTEX_STEP_TYPE_PLANNER_RESPONSE') {
    const response = readObjectRecord(record.plannerResponse);
    const thinking = typeof response?.thinking === 'string' ? response.thinking.trim() : '';
    const text = typeof response?.response === 'string' ? response.response.trim() : '';
    if (thinking) {
      parsed.thinking = thinking;
    }
    if (text) {
      parsed.assistantText = text;
    }
    return parsed;
  }

  if (type === 'CORTEX_STEP_TYPE_RUN_COMMAND') {
    const runCommand = readObjectRecord(record.runCommand);
    const command = typeof runCommand?.commandLine === 'string'
      ? runCommand.commandLine
      : typeof runCommand?.proposedCommandLine === 'string'
        ? runCommand.proposedCommandLine
        : '';
    const output = readObjectRecord(runCommand?.combinedOutput)?.full;
    const exitCode = Number(runCommand?.exitCode);
    parsed.tool = {
      id: readToolId(metadata, index),
      name: 'Bash',
      input: {
        command,
        ...(typeof runCommand?.cwd === 'string' ? { cwd: runCommand.cwd } : {}),
      },
      result: typeof output === 'string' ? output : '',
      isError: Number.isFinite(exitCode) ? exitCode !== 0 : status.includes('ERROR') || status.includes('CANCELED'),
      terminal,
    };
    return parsed;
  }

  if (type === 'CORTEX_STEP_TYPE_CODE_ACTION') {
    parsed.tool = parseCodeAction(record, metadata, index, terminal);
    return parsed;
  }

  if (type === 'CORTEX_STEP_TYPE_GENERIC') {
    parsed.tool = parseGenericTool(record, metadata, index, terminal);
    return parsed;
  }

  if (type === 'CORTEX_STEP_TYPE_ASK_QUESTION') {
    // A waiting question is owned by the live question panel: emitting a second
    // static card here would show the same prompt twice. Terminal steps become
    // the transcript's Question card, including the option the user picked.
    const question = terminal ? parseAnsweredQuestion(record, metadata, index) : null;
    if (question) parsed.tool = question;
    return parsed;
  }

  // Unknown step types still often carry a tool call; render those instead of
  // dropping the step from the transcript.
  if (metadata?.toolCall) {
    parsed.tool = parseGenericTool(record, metadata, index, terminal);
  }

  return parsed;
}

/**
 * Reads the failure text a step carries.
 *
 * Antigravity records native API failures under `errorMessage.error`; the
 * transcript uses `error`, and some tool/planner steps use `errorDetails`.
 * Prefer the native user-facing explanation over model/debug details. Only a
 * step that is explicitly an error may fall back to the
 * generic `message` field, so ordinary user/system text is never mistaken for
 * a failure.
 */
function readStepErrorText(record: AnyRecord, type: string, status: string): string | undefined {
  const details = readObjectRecord(record.errorDetails);
  const nativeError = readObjectRecord(readObjectRecord(record.errorMessage)?.error);
  const explicit = [
    nativeError?.userErrorMessage,
    details?.message,
    details?.error,
    record.error,
    record.errorMessage,
    nativeError?.modelErrorMessage,
    nativeError?.shortError,
    nativeError?.fullError,
  ];
  for (const candidate of explicit) {
    if (typeof candidate === 'string' && candidate.trim()) {
      return candidate.trim();
    }
  }
  if ((type.includes('ERROR') || status.includes('ERROR')) && typeof record.message === 'string' && record.message.trim()) {
    return record.message.trim();
  }
  return undefined;
}

/** Splits attachment path blocks out of a user prompt and keeps them renderable. */
function applyUserContent(parsed: AntigravityParsedStep, rawText: string): void {
  if (!rawText) {
    return;
  }
  const parsedImages = parseImagesInputTag(rawText);
  const parsedFiles = parseFilesInputTag(parsedImages.text);
  if (parsedFiles.text) {
    parsed.userText = parsedFiles.text;
  }
  if (parsedImages.attachments.length > 0) {
    parsed.userImages = parsedImages.attachments;
  }
  if (parsedFiles.attachments.length > 0) {
    parsed.userFiles = parsedFiles.attachments;
  }
}

/** Reads the text a user typed, including multi-part prompts. */
function readUserInputText(userInput: AnyRecord | null): string {
  if (!userInput) {
    return '';
  }
  if (Array.isArray(userInput.items)) {
    const parts = userInput.items
      .map((item) => {
        const record = readObjectRecord(item);
        return typeof record?.text === 'string' ? record.text : '';
      })
      .filter(Boolean);
    if (parts.length > 0) {
      return parts.join('\n').trim();
    }
  }
  return typeof userInput.userResponse === 'string' ? userInput.userResponse.trim() : '';
}

/**
 * Reads a system-authored message sent through `agentapi send-message`.
 *
 * Antigravity records those as system messages with `sender=system`. Task
 * completion notices also use system messages, but their sender is the task id;
 * only the former represents a turn the CloudCLI user actually sent.
 */
function readSystemUserText(systemMessage: AnyRecord | null): string {
  const raw = typeof systemMessage?.message === 'string' ? systemMessage.message : '';
  if (!raw.startsWith('[Message]') || !/\bsender=system\b/.test(raw)) {
    return '';
  }
  const marker = ' content=';
  const index = raw.indexOf(marker);
  return index >= 0 ? raw.slice(index + marker.length).trim() : '';
}

/** Extracts a stable tool id from step metadata. */
function readToolId(metadata: AnyRecord | null, fallbackIndex: number): string {
  const toolCall = readObjectRecord(metadata?.toolCall);
  return typeof toolCall?.id === 'string' && toolCall.id ? toolCall.id : `antigravity-step-${fallbackIndex}`;
}

/** Chooses the most useful timestamp a step carries. */
function readStepTimestamp(metadata: AnyRecord | null): string {
  const value = metadata?.completedAt ?? metadata?.createdAt ?? metadata?.startedAt;
  return typeof value === 'string' ? normalizeProviderTimestamp(value) : new Date().toISOString();
}

/** Describes an edit/delete/rename file action from its unified diff. */
function parseCodeAction(
  record: AnyRecord,
  metadata: AnyRecord | null,
  index: number,
  terminal: boolean,
): NonNullable<AntigravityParsedStep['tool']> {
  const action = readObjectRecord(record.codeAction);
  const command = readObjectRecord(readObjectRecord(action?.actionSpec)?.command);
  const file = readObjectRecord(command?.file);
  const filePath = decodeFileUri(file?.absoluteUri) ?? '';
  const edit = readObjectRecord(readObjectRecord(action?.actionResult)?.edit);
  const lines = readObjectRecord(readObjectRecord(edit?.diff)?.unifiedDiff)?.lines;
  const diffStats = readObjectRecord(action?.diffStats);
  const additions = Number(diffStats?.additions) || 0;
  const deletions = Number(diffStats?.deletions) || 0;

  let oldString = '';
  let newString = '';
  let isNewFile = false;
  if (Array.isArray(lines)) {
    const removed: string[] = [];
    const added: string[] = [];
    for (const line of lines) {
      const lineRecord = readObjectRecord(line);
      if (!lineRecord || typeof lineRecord.text !== 'string') {
        continue;
      }
      if (lineRecord.type === 'UNIFIED_DIFF_LINE_TYPE_REMOVED') {
        removed.push(lineRecord.text);
      } else if (lineRecord.type === 'UNIFIED_DIFF_LINE_TYPE_ADDED') {
        added.push(lineRecord.text);
      }
    }
    oldString = removed.join('\n');
    newString = added.join('\n');
    isNewFile = removed.length === 0 && added.length > 0;
  }

  const isDelete = command?.isDelete === true;
  const name = isDelete ? 'Delete' : isNewFile ? 'Write' : 'Edit';
  const input: AnyRecord = { file_path: filePath };
  if (name === 'Write') {
    input.content = newString;
  } else if (name === 'Edit') {
    input.old_string = oldString;
    input.new_string = newString;
  }
  if (additions || deletions) {
    input.diffStat = { additions, deletions };
  }

  return {
    id: readToolId(metadata, index),
    name,
    input,
    result: additions || deletions ? `+${additions} -${deletions}` : '',
    isError: record.status === 'CORTEX_STEP_STATUS_ERROR',
    terminal,
  };
}

/** Describes one non-shell tool call (`generic` step or metadata.toolCall). */
function parseGenericTool(
  record: AnyRecord,
  metadata: AnyRecord | null,
  index: number,
  terminal: boolean,
): NonNullable<AntigravityParsedStep['tool']> {
  const toolCall = readObjectRecord(metadata?.toolCall);
  const generic = readObjectRecord(record.generic);
  const nativeName = typeof toolCall?.name === 'string' && toolCall.name
    ? toolCall.name
    : typeof generic?.name === 'string'
      ? generic.name
      : 'Unknown Tool';
  const name = TOOL_NAME_MAP[nativeName] ?? nativeName;
  const rawArgs = generic?.args ?? parseJson(toolCall?.argumentsJson);
  const input = normalizeToolInput(rawArgs);

  const resultRecord = readObjectRecord(generic?.result);
  const result = typeof resultRecord?.result === 'string'
    ? resultRecord.result
    : typeof resultRecord?.output === 'string'
      ? resultRecord.output
      : '';

  return {
    id: readToolId(metadata, index),
    name,
    input,
    result,
    isError: record.status === 'CORTEX_STEP_STATUS_ERROR',
    terminal,
  };
}

/** One answer option as the shared Question card expects it. */
type SharedQuestionOption = { id?: string; label: string };

/** Reads a native option, which is a string in tool args and `{id,text}` in a waiting interaction. */
function readSharedQuestionOption(value: unknown): SharedQuestionOption | null {
  if (typeof value === 'string') {
    return value.trim() ? { label: value } : null;
  }
  const record = readObjectRecord(value);
  const label = typeof record?.text === 'string'
    ? record.text
    : typeof record?.label === 'string'
      ? record.label
      : '';
  if (!label.trim()) {
    return null;
  }
  return {
    ...(typeof record?.id === 'string' && record.id ? { id: record.id } : {}),
    label,
  };
}

/** Finds the native question payload on a step, however the language server exposes it. */
function readAskQuestionSpec(record: AnyRecord, metadata: AnyRecord | null): AnyRecord | null {
  return readObjectRecord(record.askQuestion)
    ?? readObjectRecord(readObjectRecord(record.requestedInteraction)?.askQuestion)
    ?? readObjectRecord(parseJson(readObjectRecord(metadata?.toolCall)?.argumentsJson));
}

/**
 * Builds the shared Question card for a finished ask-question step.
 *
 * Antigravity records the model-facing tool call with string options and the
 * answered interaction with `{id,text}` options. Both become the shared shape,
 * and the selected ids are folded back into `answers` so the transcript shows
 * which option the user picked instead of a raw `ask_question` JSON card.
 */
function parseAnsweredQuestion(
  record: AnyRecord,
  metadata: AnyRecord | null,
  index: number,
): NonNullable<AntigravityParsedStep['tool']> | null {
  const spec = readAskQuestionSpec(record, metadata);
  const entries = Array.isArray(spec?.questions) ? spec.questions : [];
  const questions: Array<{ question: string; multiSelect?: boolean; options: Array<{ label: string }> }> = [];
  const answers: Record<string, string> = {};

  for (const rawEntry of entries) {
    const entry = readObjectRecord(rawEntry);
    const question = typeof entry?.question === 'string' ? entry.question.trim() : '';
    if (!entry || !question) continue;
    const options = (Array.isArray(entry.options) ? entry.options : [])
      .map(readSharedQuestionOption)
      .filter((option): option is SharedQuestionOption => Boolean(option));
    const multiSelect = entry.isMultiSelect === true || entry.is_multi_select === true;
    questions.push({
      question,
      ...(multiSelect ? { multiSelect: true } : {}),
      options: options.map((option) => ({ label: option.label })),
    });

    const selectedIds = Array.isArray(entry.selectedOptionIds) ? entry.selectedOptionIds.map(String) : [];
    const selectedLabels = selectedIds
      .map((id) => options.find((option) => option.id === id)?.label)
      .filter((label): label is string => Boolean(label));
    const writeIn = typeof entry.writeInResponse === 'string' ? entry.writeInResponse.trim() : '';
    const answer = [...selectedLabels, ...(writeIn ? [writeIn] : [])].join(', ');
    if (answer) {
      answers[question] = answer;
    }
  }

  if (!questions.length) {
    return null;
  }

  return {
    id: readToolId(metadata, index),
    name: 'AskUserQuestion',
    input: { questions, ...(Object.keys(answers).length > 0 ? { answers } : {}) },
    result: '',
    isError: record.status === 'CORTEX_STEP_STATUS_ERROR',
    terminal: true,
  };
}

/** Parses a JSON object, returning null for anything else. */
function parseJson(value: unknown): AnyRecord | null {
  if (typeof value !== 'string') {
    return null;
  }
  try {
    return readObjectRecord(JSON.parse(value));
  } catch {
    return null;
  }
}

/** Renames Antigravity's PascalCase argument keys to the shared tool vocabulary. */
function normalizeToolInput(rawArgs: unknown): unknown {
  const record = readObjectRecord(rawArgs);
  if (!record) {
    return rawArgs;
  }
  const input: AnyRecord = { ...record };
  for (const [from, to] of Object.entries(ARGUMENT_KEY_MAP)) {
    if (from in input && !(to in input)) {
      input[to] = input[from];
    }
  }
  return input;
}
