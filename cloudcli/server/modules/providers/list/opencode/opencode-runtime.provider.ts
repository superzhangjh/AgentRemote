import { readFile, realpath, stat } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';

import { createOpencodeClient } from '@opencode-ai/sdk/v2';

import { notifyRunFailed, notifyRunStopped } from '@/modules/notifications/index.js';
import { sessionsDb } from '@/modules/database/index.js';
import { createOpenCodeServerClient, findOpenCodeServerConfig, findOpenCodeSessionServerConfig } from '@/modules/providers/list/opencode/opencode-server.js';
import { OpenCodeProviderModels } from '@/modules/providers/list/opencode/opencode-models.provider.js';
import { credentialProfilesService, resolveCredentialRuntime } from '@/modules/providers/services/credential-profiles.service.js';
import { appendFilesInputTag, appendImagesInputTag, isAllowedImageSourcePath, normalizeImageDescriptors, resolveImageAbsolutePath, resolveImageMediaType } from '@/shared/image-attachments.js';
import type {
  AnyRecord,
  OpenCodeServerConfig,
  ProviderPermissionDecision,
  ProviderRuntimeContext,
  ProviderRuntimePermissionGateway,
  ProviderRuntimeWriter,
} from '@/shared/types.js';
import { createCompleteMessage, createNormalizedMessage, isOpenCodeRemoteGatewayProvider, readOpenCodeContextUsage } from '@/shared/utils.js';

type OpenCodeClient = ReturnType<typeof createOpencodeClient>;

/** Native and desktop runtimes share this read-only monitor; reconnects never submit a second prompt. */
export async function monitorOpenCodeDesktopTurn(input: {
  readMessages: () => Promise<AnyRecord>;
  inspect: (messages: AnyRecord) => boolean;
  signal: AbortSignal;
  awaitingApproval: () => boolean;
  /** A lost prompt response may be observed only after a new matching user message proves acceptance. */
  confirmPrompt?: (messages: AnyRecord) => boolean;
  now?: () => number;
  wait?: (delay: number) => Promise<void>;
}): Promise<void> {
  const now = input.now ?? Date.now;
  const wait = input.wait ?? (async (milliseconds: number) => {
    try {
      await delay(milliseconds, undefined, { signal: input.signal });
    } catch (error) {
      if (!input.signal.aborted) throw error;
    }
  });
  let activeMs = 0;
  let previousAt = now();
  let wasWaiting = input.awaitingApproval();
  let failures = 0;
  let promptConfirmed = !input.confirmPrompt;
  let confirmationReads = 0;
  for (let attempt = 0; !input.signal.aborted; attempt++) {
    const waiting = input.awaitingApproval();
    const current = now();
    // Approval waits, including the interval in which approval is resolved, do not spend the execution limit.
    if (!waiting && !wasWaiting) activeMs += Math.max(0, current - previousAt);
    previousAt = current;
    wasWaiting = waiting;
    if (activeMs >= 60 * 60 * 1000) throw new Error('OpenCode execution monitoring exceeded one hour of active execution.');
    let messages: AnyRecord | null = null;
    try {
      messages = await input.readMessages();
      failures = 0;
    } catch (error) {
      if (input.signal.aborted) return;
      const message = error instanceof Error ? error.message : String(error);
      const cause = readRecord(readRecord(error)?.cause);
      const code = readString(cause?.code) ?? readString(readRecord(cause?.cause)?.code) ?? readString(readRecord(error)?.code);
      // A transient read failure does not prove that the native execution stopped.
      // Never retry a prompt POST here, even if its response was lost.
      if (!/fetch failed|network|timeout|timed out|ECONNRESET|ECONNREFUSED|ETIMEDOUT|UND_ERR_|OpenCode request failed \((?:408|429|5\d\d)\)/i.test(`${message} ${code ?? ''}`) || ++failures >= 5) throw new Error(`OpenCode execution monitoring disconnected: ${message}${code ? ` (${code})` : ''}. The native Agent may still be running.`, { cause: error });
    }
    if (input.signal.aborted) return;
    if (messages && !promptConfirmed) {
      promptConfirmed = input.confirmPrompt?.(messages) === true;
      if (!promptConfirmed && ++confirmationReads >= 5) throw new Error('OpenCode execution monitoring disconnected: prompt response was lost and acceptance could not be confirmed. The native Agent may still be running; the prompt was not replayed.');
    }
    if (messages && promptConfirmed && input.inspect(messages)) return;
    await wait(failures ? Math.min(failures * 1000, 5000) : attempt < 20 ? 250 : 1000);
  }
}

/** Native SDK parts carry image bytes so remote OpenCode servers can read uploaded images too. */
async function buildOpenCodeImageParts(images: unknown, cwd: string): Promise<AnyRecord[]> {
  return Promise.all(normalizeImageDescriptors(images).map(async (image) => {
    const resolved = resolveImageAbsolutePath(cwd, image.path);
    if (!isAllowedImageSourcePath(resolved, cwd)) throw new Error('图片不在允许的上传或项目目录中，请重新上传。');
    const canonical = await realpath(resolved);
    if (!isAllowedImageSourcePath(canonical, cwd)) throw new Error('图片引用指向目录之外，请重新上传。');
    const info = await stat(canonical);
    const mime = resolveImageMediaType(image);
    if (!info.isFile() || info.size > 10 * 1024 * 1024 || !mime || !['image/png', 'image/jpeg', 'image/gif', 'image/webp'].includes(mime)) throw new Error('图片格式不支持，请使用不超过 10 MB 的 PNG、JPEG、GIF 或 WebP。');
    const bytes = await readFile(canonical);
    return { type: 'file', mime, filename: image.name, url: `data:${mime};base64,${bytes.toString('base64')}` };
  }));
}

/**
 * Re-checks image paths that will be handed to a CLI in the prompt instead of
 * uploaded as native content. The websocket gateway already limits attachments
 * to the global upload store; this keeps the runtime boundary intact when a
 * caller reaches the runtime directly.
 */
async function assertOpenCodeImagePaths(images: unknown, cwd: string): Promise<void> {
  for (const image of normalizeImageDescriptors(images)) {
    const resolved = resolveImageAbsolutePath(cwd, image.path);
    if (!isAllowedImageSourcePath(resolved, cwd)) throw new Error('图片不在允许的上传或项目目录中，请重新上传。');
    let canonical: string;
    try {
      canonical = await realpath(resolved);
    } catch {
      throw new Error('图片不存在，请重新上传。');
    }
    if (!isAllowedImageSourcePath(canonical, cwd)) throw new Error('图片引用指向目录之外，请重新上传。');
  }
}

/**
 * Selects native image parts or prompt-local paths for one OpenCode turn.
 * Desktop v2 services and models without declared image input receive paths so
 * their CLI can open the files with its own tools. An explicit provider-level
 * `path` request always wins. Exported for the runtime tests, which pin these
 * fallbacks without starting a real desktop service.
 */
export function resolveOpenCodeImageDelivery(
  serverConfig: OpenCodeServerConfig | undefined,
  modelSupportsImages: boolean,
  requestedDelivery?: 'native' | 'path',
): 'native' | 'path' {
  if (requestedDelivery === 'path') return 'path';
  if (serverConfig?.id?.startsWith('service:')) return 'path';
  return modelSupportsImages ? 'native' : 'path';
}

/**
 * Reads the selected model's declared image-input capability. A missing or
 * malformed catalog is treated as unsupported so the turn falls back to local
 * paths instead of failing before the prompt reaches the CLI.
 */
async function readOpenCodeImageCapability(
  client: OpenCodeClient,
  workingDirectory: string,
  resolvedModel: string | undefined,
  defaultModel: string | undefined,
  signal: AbortSignal,
): Promise<boolean> {
  try {
    const catalogResult = await client.config.providers(
      { directory: workingDirectory },
      { throwOnError: true, signal },
    );
    const catalog = readRecord(catalogResult.data);
    const modelRef = parseOpenCodeModelRef(resolvedModel || defaultModel);
    const provider = (Array.isArray(catalog?.providers) ? catalog.providers : [])
      .map(readRecord)
      .find((entry) => entry?.id === modelRef?.providerID);
    const selectedModel = modelRef ? readRecord(readRecord(provider?.models)?.[modelRef.modelID]) : null;
    return readRecord(readRecord(selectedModel?.capabilities)?.input)?.image === true;
  } catch (error) {
    console.warn('[OpenCode] Unable to read the model image capability; using local file paths:', error);
    return false;
  }
}

/**
 * One OpenCode turn this runtime started, keyed by the app session id.
 *
 * The client is captured so `abort` can interrupt the server-side run, and the
 * controller tears down this run's event subscription.
 */
type ActiveOpenCodeRun = {
  client: OpenCodeClient;
  serverConfig?: OpenCodeServerConfig;
  providerSessionId: string;
  directory: string;
  controller: AbortController;
  aborted: boolean;
};

const activeOpenCodeRuns = new Map<string, ActiveOpenCodeRun>();

/**
 * One entry in a session permission ruleset; mirrors the SDK `PermissionRule`.
 */
type OpenCodePermissionRule = {
  permission: string;
  pattern: string;
  action: 'allow' | 'ask' | 'deny';
};

/**
 * Rule appended to a resumed session whose permission ruleset denies the
 * `question` tool. Appended last, it wins over the earlier deny rule.
 */
const OPENCODE_QUESTION_ALLOW_RULE: OpenCodePermissionRule = {
  permission: 'question',
  pattern: '*',
  action: 'allow',
};

/**
 * Rule that auto-approves file edits for the `acceptEdits` permission mode.
 */
const OPENCODE_EDIT_ALLOW_RULE: OpenCodePermissionRule = {
  permission: 'edit',
  pattern: '*',
  action: 'allow',
};

/**
 * Tool names OpenCode recognises in a permission ruleset.
 *
 * `bypassPermissions` allows every entry; this mirrors the CLI's `--auto`
 * flag now that CloudCLI writes the session ruleset over the SDK instead of
 * passing a command-line switch.
 */
const OPENCODE_PERMISSION_TOOLS = [
  'read',
  'edit',
  'glob',
  'grep',
  'list',
  'bash',
  'task',
  'external_directory',
  'todowrite',
  'question',
  'webfetch',
  'websearch',
  'lsp',
  'doom_loop',
  'skill',
];

function readRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : null;
}

function readString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function formatToolContent(value: unknown): string {
  if (value === undefined || value === null) {
    return '';
  }

  if (typeof value === 'string') {
    return value;
  }

  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

function formatOpenCodeError(value: unknown): string {
  let error = value;
  if (typeof error === 'string') {
    try {
      error = JSON.parse(error) as unknown;
    } catch {
      return String(error);
    }
  }
  const record = readRecord(error);
  const message = readString(readRecord(record?.data)?.message)
    ?? readString(record?.message)
    ?? (error instanceof Error ? error.message : formatToolContent(error));
  if (/self.signed.certificate/i.test(message)) {
    return 'The selected OpenCode instance cannot verify its model provider certificate (self signed certificate). Check that instance’s proxy or certificate settings, or start a new chat with another instance.';
  }
  return message || 'OpenCode run failed';
}

/**
 * Maps the UI permission mode onto an OpenCode session permission ruleset.
 *
 * - plan              → no ruleset; the prompt selects the read-only `plan`
 *                       agent instead.
 * - bypassPermissions → every known tool allowed, the SDK equivalent of the
 *                       CLI's `--auto`.
 * - acceptEdits       → file edits auto-approved, other tools under the user's
 *                       own config.
 * - default           → no ruleset; the user's config governs.
 *
 * Exported for the runtime's tests.
 */
export function resolveOpenCodePermissionRuleset(
  permissionMode: unknown,
): OpenCodePermissionRule[] | undefined {
  switch (permissionMode) {
    case 'bypassPermissions':
      return OPENCODE_PERMISSION_TOOLS.map((permission) => ({
        permission,
        pattern: '*',
        action: 'allow',
      }));
    case 'acceptEdits':
      return [OPENCODE_EDIT_ALLOW_RULE];
    default:
      return undefined;
  }
}

/**
 * One entry in the desktop v2 service's session permission ruleset.
 *
 * Mirrors the OpenAPI `Permission.Rule` schema. The v2 API evaluates the list in
 * order and a later, more specific entry wins, so a bypass ruleset lists the
 * wildcard first and then re-allows the defaults that would otherwise prompt.
 */
type OpenCodeDesktopPermissionRule = {
  action: string;
  resource: string;
  effect: 'allow' | 'deny' | 'ask';
};

/**
 * Maps the UI permission mode onto a desktop v2 service session ruleset.
 *
 * The v2 `/api/session` create and `/api/session/{sessionID}` update endpoints
 * accept a `permissions` ruleset, which is how a mode reaches a desktop service
 * session that would otherwise keep the app's own prompts. `plan` is handled by
 * selecting the read-only `plan` agent, and `default` leaves the user's own
 * configuration in charge. The wildcard covers every tool, while the explicit
 * entries override the agent defaults that ask or deny (`external_directory`,
 * `.env` reads, `question`, `subagent`, `edit`). Exported for the runtime's tests.
 */
export function resolveOpenCodeDesktopPermissionRuleset(
  permissionMode: unknown,
): OpenCodeDesktopPermissionRule[] | undefined {
  switch (permissionMode) {
    case 'bypassPermissions':
      return [
        { action: '*', resource: '*', effect: 'allow' },
        { action: 'external_directory', resource: '*', effect: 'allow' },
        { action: 'read', resource: '*.env', effect: 'allow' },
        { action: 'read', resource: '*.env.*', effect: 'allow' },
        { action: 'question', resource: '*', effect: 'allow' },
        { action: 'subagent', resource: '*', effect: 'allow' },
        { action: 'edit', resource: '*', effect: 'allow' },
        { action: 'bash', resource: '*', effect: 'allow' },
        { action: 'shell', resource: '*', effect: 'allow' },
      ];
    case 'acceptEdits':
      return [{ action: 'edit', resource: '*', effect: 'allow' }];
    default:
      return undefined;
  }
}

/**
 * Resolves the OpenCode reasoning-effort variant, validating it against the
 * selected model's allowed variants. Unknown models or efforts yield undefined
 * so the server keeps its own default.
 *
 * Exported for the runtime's tests.
 */
export function resolveOpenCodeEffort(
  model: string | undefined,
  effort: unknown,
  modelsDefinition: AnyRecord | undefined,
): string | undefined {
  const options = Array.isArray(modelsDefinition?.OPTIONS) ? modelsDefinition.OPTIONS : [];
  const selectedModel = readRecord(options.find((option) => readRecord(option)?.value === model));
  const effortDefinition = readRecord(selectedModel?.effort);
  const effortValues = Array.isArray(effortDefinition?.values)
    ? effortDefinition.values
      .map((value) => readRecord(value)?.value)
      .filter((value): value is string => typeof value === 'string')
    : [];

  return typeof effort === 'string' && effort !== 'default' && effortValues.includes(effort)
    ? effort
    : undefined;
}

/**
 * Reports whether a session's permission ruleset leaves the `question` tool
 * allowed. Rules evaluate last-match-wins, so only the final `question` rule
 * decides; an absent ruleset leaves every tool at its default (allowed).
 *
 * Exported for the runtime's tests.
 */
export function isOpenCodeQuestionAllowed(permission: unknown): boolean {
  const rules = Array.isArray(permission) ? permission : [];
  for (let index = rules.length - 1; index >= 0; index -= 1) {
    const rule = readRecord(rules[index]);
    if (rule && rule.permission === 'question') {
      return rule.action === 'allow';
    }
  }

  return true;
}

/**
 * Whether a live server catalog proves a stored model is gone.
 *
 * The runtime uses this before a desktop turn. A reachable server can still
 * publish a partial catalog: when its own remote provider config cannot be
 * fetched (for example opencode.ai is unreachable), the whole `opencode-go`
 * provider disappears even though the stored model is valid. Only a catalog
 * that knows the provider but not the model rejects the selection — a vanished
 * provider means the catalog is incomplete, and the prompt call reports the
 * real failure. Exported for the runtime's tests, which cover both shapes.
 *
 * Models on a remote gateway never reject: the same failed fetch can keep the
 * provider while dropping its newest models, so the prompt call is the only
 * authority that can tell a deprecated model from an incomplete catalog.
 */
export function isStoredOpenCodeModelRejectedByCatalog(
  catalog: Set<string> | null,
  model: string | null | undefined,
): boolean {
  const ref = parseOpenCodeModelRef(model);
  if (!ref || !catalog || !model || isOpenCodeRemoteGatewayProvider(ref.providerID)) {
    return false;
  }
  const providerPresent = [...catalog].some((value) => value.startsWith(`${ref.providerID}/`));
  return providerPresent && !catalog.has(model);
}

/**
 * Splits a `provider/model` string into the OpenCode `{ providerID, modelID }`
 * pair. Returns null for an empty or unprefixed value.
 */
function parseOpenCodeModelRef(value: unknown): { providerID: string; modelID: string } | null {
  if (typeof value !== 'string') {
    return null;
  }

  const trimmed = value.trim();
  const slash = trimmed.indexOf('/');
  if (slash <= 0 || slash === trimmed.length - 1) {
    return null;
  }

  return { providerID: trimmed.slice(0, slash), modelID: trimmed.slice(slash + 1) };
}

/**
 * Creates or repairs the OpenCode session a turn runs against.
 *
 * A brand-new session is created through the server so it never carries the
 * `question: deny` rule `opencode run` seeds. A resumed session gets an
 * explicit `question: allow` rule when its ruleset denies questions, plus the
 * turn's permission ruleset when the UI requested one.
 */
async function ensureOpenCodeRunSession(
  client: OpenCodeClient,
  directory: string,
  providerSessionId: string | null,
  title: string | undefined,
  permissionMode: unknown,
): Promise<string> {
  const permission = resolveOpenCodePermissionRuleset(permissionMode);

  if (!providerSessionId) {
    const created = await client.session.create({
      directory,
      ...(title ? { title } : {}),
      ...(permission ? { permission } : {}),
    });
    const sessionId = readString(readRecord(created.data)?.id);
    if (!sessionId) {
      throw new Error('OpenCode server did not return a session id.');
    }
    return sessionId;
  }

  try {
    const current = await client.session.get({ sessionID: providerSessionId, directory });
    const updateBody: AnyRecord = {};
    if (!isOpenCodeQuestionAllowed(readRecord(current.data)?.permission)) {
      updateBody.permission = [...(permission ?? []), OPENCODE_QUESTION_ALLOW_RULE];
    } else if (permission) {
      updateBody.permission = permission;
    }

    if (Object.keys(updateBody).length > 0) {
      await client.session.update({ sessionID: providerSessionId, directory, ...updateBody });
    }
  } catch (error) {
    // A session the server no longer knows about still gets a run attempt; the
    // prompt call will surface the real failure.
    const message = error instanceof Error ? error.message : String(error);
    console.warn('[OpenCode] Unable to prepare session through the server:', message);
  }

  return providerSessionId;
}

/**
 * Reads the assistant message metadata the server streams while a turn runs and
 * folds it into the token budget shape the frontend renders.
 */
function buildOpenCodeTokenBudget(tokens: Record<string, unknown> | null): AnyRecord | null {
  if (!tokens) {
    return null;
  }

  const cache = readRecord(tokens.cache) ?? {};
  const inputTokens = Number(tokens.input ?? 0) + Number(cache.read ?? 0);
  const outputTokens = Number(tokens.output ?? 0);
  const used = readOpenCodeContextUsage(tokens);
  if (used === null) {
    return null;
  }

  return {
    used,
    inputTokens,
    outputTokens,
    breakdown: { input: inputTokens, output: outputTokens },
  };
}

async function runOpenCodeSession(
  command: string,
  options: AnyRecord,
  ws: ProviderRuntimeWriter,
  context: ProviderRuntimeContext,
): Promise<void> {
  const storedServerId = typeof options.sessionId === 'string' ? findSessionForAbort(options.sessionId)?.open_code_server_id : null;
  const selectedServerId = typeof options.openCodeServerId === 'string' ? options.openCodeServerId : storedServerId;
  const credentialId = typeof options.credentialId === 'string' ? options.credentialId
    : selectedServerId?.startsWith('credential:') ? selectedServerId.slice('credential:'.length) : null;
  if (credentialId) {
    const target = await resolveCredentialRuntime(ws.userId ?? '', credentialId, { cwd: options.cwd ?? options.projectPath, model: options.model });
    options = { ...options, ...target, credentialId };
  }
  const {
    sessionId,
    projectPath,
    cwd,
    model,
    effort,
    sessionSummary,
    images,
    files,
    imageDelivery: requestedImageDelivery,
    permissionMode,
  } = options ?? {};

  const providerSessionId = context.resolveProviderSessionId(sessionId);
  const workingDir = (cwd || projectPath || process.cwd()) as string;
  // Process-map key: the app session id when the caller supplied one, so
  // abort-by-app-id always works.
  const processKey = (sessionId as string) || Date.now().toString();
  const serverId = typeof options.openCodeServerId === 'string' ? options.openCodeServerId : selectedServerId ?? null;
  const serverConfig = serverId
    ? findOpenCodeServerConfig(serverId)
    : providerSessionId ? await findOpenCodeSessionServerConfig(providerSessionId) : undefined;
  if (serverConfig?.credentialOwnerId && Number(ws.userId) !== serverConfig.credentialOwnerId) {
    throw new Error('无权使用此 API 配置。');
  }
  if (serverId && !serverConfig) {
    throw new Error('Selected OpenCode instance is unavailable. Restart it or start a new chat with another instance.');
  }
  if (providerSessionId && !serverConfig) {
    throw new Error('The OpenCode instance for this session is unavailable. Restart it before continuing.');
  }
  const client = createOpenCodeServerClient(serverConfig);
  const controller = new AbortController();
  const formatRuntimeError = (error: unknown): string => {
    const message = formatOpenCodeError(error);
    return credentialId ? credentialProfilesService.sanitizeRuntimeError(ws.userId, credentialId, message) : message;
  };

  let capturedSessionId: string | null = providerSessionId;
  let sessionCreatedSent = false;
  let completeSent = false;
  let terminalNotificationSent = false;
  let tokenBudget: AnyRecord | null = null;
  let contextWindow: number | undefined;
  // Session cost includes previous turns; repeated snapshots of one assistant message replace its counter.
  let cumulativeTokens = 0;
  const assistantTokens = new Map<string, number>();
  let streamError: string | null = null;
  const seenTextLengths = new Map<string, number>();
  const toolStates = new Map<string, string>();
  /**
   * Assistant messages whose live text segment has already been closed.
   *
   * Desktop v2 transcripts expose no `step-finish` part. Without a boundary per
   * completed assistant message, the frontend's single accumulator joined
   * every text part of a turn into one bubble; once the run finished, the
   * persisted transcript was rendered beside that joined copy and the same
   * paragraphs appeared twice.
   */
  const closedTextSegments = new Set<string>();
  /**
   * Message ids OpenCode reported as user messages during this run.
   *
   * OpenCode emits `message.part.updated` for the prompt the user just sent
   * too, so without this a raw text part would stream back as assistant output
   * and the phone, which accumulates every delta into one bubble, rendered the
   * user's own words at the start of the reply.
   */
  const userMessageIds = new Set<string>();

  const run: ActiveOpenCodeRun = {
    client,
    serverConfig,
    providerSessionId: providerSessionId ?? '',
    directory: workingDir,
    controller,
    aborted: false,
  };

  const finalSessionId = (): string => (sessionId as string) || capturedSessionId || processKey;

  const notifyTerminalState = ({ code = null, error = null }: { code?: number | null; error?: unknown } = {}) => {
    if (terminalNotificationSent) {
      return;
    }
    terminalNotificationSent = true;

    const notifySessionId = (sessionId as string) || capturedSessionId || processKey;
    if (code === 0 && !error) {
      notifyRunStopped({
        userId: ws?.userId ?? null,
        provider: 'opencode',
        sessionId: notifySessionId as never,
        sessionName: sessionSummary,
        stopReason: 'completed',
      });
      return;
    }

    notifyRunFailed({
      userId: ws?.userId ?? null,
      provider: 'opencode',
      sessionId: notifySessionId as never,
      sessionName: sessionSummary,
      error: error instanceof Error ? error.message : error || `OpenCode run exited with code ${code}`,
    });
  };

  const emit = (fields: AnyRecord): void => {
    ws.send(createNormalizedMessage({
      provider: 'opencode',
      sessionId: capturedSessionId || (sessionId as string) || null,
      ...fields,
    } as never));
  };

  let statusText = '';
  const reportStatus = (text: string): void => {
    if (statusText === text) return;
    statusText = text;
    emit({ kind: 'status', text });
  };

  const registerSession = (nextSessionId: string | null): void => {
    if (!nextSessionId || capturedSessionId === nextSessionId) {
      return;
    }

    capturedSessionId = nextSessionId;
    run.providerSessionId = nextSessionId;
    if (ws.setSessionId && typeof ws.setSessionId === 'function') {
      ws.setSessionId(nextSessionId);
    }

    if (!providerSessionId && !sessionCreatedSent) {
      sessionCreatedSent = true;
      ws.send(createNormalizedMessage({
        kind: 'session_created',
        newSessionId: nextSessionId,
        sessionId: nextSessionId,
        provider: 'opencode',
      }));
    }
  };

  const handlePart = (part: Record<string, unknown>): void => {
    const partId = readString(part.id) ?? readString(part.callID);
    if (!partId) {
      return;
    }

    // User prompts are mirrored back as part updates by the server. The client
    // already shows the prompt it sent, so streaming it again makes the reply
    // look like it repeats the user's message.
    const partMessageId = readString(part.messageID);
    if (partMessageId && userMessageIds.has(partMessageId)) {
      return;
    }

    const type = readString(part.type);
    if (type === 'text' || type === 'reasoning') {
      const fullText = typeof part.text === 'string' ? part.text : '';
      const previous = seenTextLengths.get(partId) ?? 0;
      if (fullText.length <= previous) {
        // Keep the high-water mark. An empty or stale update must not reset it,
        // or the next update would re-send the whole part as a delta and the
        // reply would contain the same text twice.
        return;
      }

      const delta = fullText.slice(previous);
      seenTextLengths.set(partId, fullText.length);
      if (!delta) {
        return;
      }

      reportStatus(type === 'reasoning' ? 'OpenCode 正在思考' : 'OpenCode 正在回复');
      emit({
        id: partId,
        kind: type === 'reasoning' ? 'thinking' : 'stream_delta',
        content: delta,
      });
      return;
    }

    if (type === 'tool') {
      const state = readRecord(part.state) ?? {};
      const status = readString(state.status) ?? 'pending';
      if (toolStates.get(partId) === status) {
        return;
      }
      toolStates.set(partId, status);
      reportStatus(status === 'completed' || status === 'error'
        ? '工具已结束，等待 OpenCode 下一步响应'
        : `OpenCode 正在执行 ${readString(part.tool) ?? 'Tool'}`);

      const toolMessage: AnyRecord = {
        id: partId,
        kind: 'tool_use',
        toolName: readString(part.tool) ?? 'Tool',
        toolInput: state.input ?? part.input ?? {},
        toolId: readString(part.callID) ?? partId,
      };

      if (status === 'completed' || status === 'error') {
        toolMessage.toolResult = {
          content: formatToolContent(state.output ?? state.error),
          isError: status === 'error',
        };
      }

      ws.send(createNormalizedMessage(toolMessage as never));
      return;
    }

    if (type === 'step-finish') {
      emit({ id: partId, kind: 'stream_end' });
    }
  };

  const isAssistantMessageComplete = (message: Record<string, unknown> | null): boolean => Boolean(
    message && (message.finish != null || Number(readRecord(message.time)?.completed) > 0),
  );

  /**
   * Closes the live text segment of one completed assistant message.
   *
   * The native event stream ends each step with a `step-finish` part, but the
   * desktop v2 transcript only exposes finished `{ info, content }` messages.
   * Synthesizing the same boundary keeps one live bubble per assistant message,
   * so the persisted copy can replace it exactly on the post-run refresh. It
   * is emitted once per id because desktop polling revisits the same rows.
   */
  const closeAssistantTextSegment = (messageId: string | null, completed: boolean): void => {
    if (!completed || !messageId || closedTextSegments.has(messageId)) {
      return;
    }

    closedTextSegments.add(messageId);
    handlePart({ id: `${messageId}:step-finish`, type: 'step-finish' });
  };

  const reportBudget = (info: Record<string, unknown>): void => {
    const budget = buildOpenCodeTokenBudget(readRecord(info.tokens));
    if (!budget) return;
    const id = readString(info.id) ?? 'current';
    const contextUsed = Number(budget.used);
    const previous = assistantTokens.get(id) ?? 0;
    if (previous === contextUsed) return;
    assistantTokens.set(id, contextUsed);
    cumulativeTokens += contextUsed - previous;
    tokenBudget = { ...budget, used: cumulativeTokens, contextUsed, ...(contextWindow ? { total: contextWindow } : {}) };
    ws.send(createNormalizedMessage({ kind: 'status', text: 'token_budget', tokenBudget, sessionId: finalSessionId(), provider: 'opencode' }));
  };
  const handleAssistantMessage = (info: Record<string, unknown> | null): void => {
    if (!info || info.role !== 'assistant') {
      return;
    }

    reportBudget(info);

    if (info.error != null && !streamError) {
      streamError = formatRuntimeError(info.error);
    }
  };

  /**
   * Handles one server event. Returns true when the event terminates the run.
   */
  const handleEvent = (rawEvent: unknown): boolean => {
    const event = readRecord(rawEvent);
    if (!event) {
      return false;
    }
    const payload = readRecord(event.payload) ?? event;
    const type = readString(payload.type);
    if (!type) {
      return false;
    }
    const properties = readRecord(payload.properties) ?? readRecord(payload.data) ?? {};
    const part = readRecord(properties.part);
    const eventSessionId = readString(properties.sessionID)
      ?? readString(properties.sessionId)
      ?? readString(part?.sessionID);
    if (eventSessionId && eventSessionId !== run.providerSessionId) {
      return false;
    }

    if (type === 'session.idle') {
      return true;
    }
    if (type === 'session.status') {
      const status = readRecord(properties.status);
      if (status?.type === 'retry') {
        reportStatus(`OpenCode 模型请求重试（第 ${Number(status.attempt) || 1} 次）：${formatRuntimeError(status.message ?? '等待模型服务恢复')}`);
      } else if (status?.type === 'busy') {
        reportStatus('OpenCode 正在等待模型响应');
      }
      return status?.type === 'idle';
    }
    if (type === 'session.error') {
      streamError = formatRuntimeError(properties.error ?? properties.message);
      return true;
    }
    if (type === 'message.updated') {
      const info = readRecord(properties.info);
      if (readString(info?.role) === 'user') {
        const userMessageId = readString(info?.id);
        if (userMessageId) {
          userMessageIds.add(userMessageId);
        }
      }
      handleAssistantMessage(info);
      return false;
    }
    if (type === 'message.part.updated' && part) {
      handlePart(part);
      return false;
    }

    return false;
  };

  try {
    reportStatus('正在向 OpenCode 提交消息，尚未确认开始执行');
    const resolvedModel = await context.resolveResumeModel(sessionId as string | undefined, model as string | undefined);
    const desktopService = serverConfig?.id?.startsWith('service:') === true;
    let effortModels: AnyRecord | undefined;
    // The actual catalog supplies context capacity as well as model variants.
    try {
      effortModels = (serverId
        ? await new OpenCodeProviderModels().getSupportedModels(serverId)
        : await context.getProviderModels()) as AnyRecord;
    } catch (error) {
      console.warn('[OpenCode] Unable to load provider models for effort validation:', error);
    }
    const modelOption = (Array.isArray(effortModels?.OPTIONS) ? effortModels.OPTIONS : []).map(readRecord).find((option) => option?.value === resolvedModel);
    const reportedContextWindow = Number(modelOption?.contextWindow);
    if (Number.isFinite(reportedContextWindow) && reportedContextWindow > 0) contextWindow = reportedContextWindow;
    const resolvedEffort = resolveOpenCodeEffort(resolvedModel, effort, effortModels);

    const imageDescriptors = normalizeImageDescriptors(images);
    // Native parts are best when both the server and the selected model accept
    // bytes. Everything else keeps the existing <images_input> path block in
    // the prompt text, which lets the CLI read the uploaded file itself.
    const modelSupportsImages = imageDescriptors.length > 0 && !desktopService
      ? await readOpenCodeImageCapability(
          client,
          workingDir,
          resolvedModel,
          readString(effortModels?.DEFAULT) ?? undefined,
          controller.signal,
        )
      : false;
    const imageDelivery = resolveOpenCodeImageDelivery(
      serverConfig,
      modelSupportsImages,
      requestedImageDelivery === 'path' ? 'path' : undefined,
    );
    let imageParts: AnyRecord[] = [];
    if (imageDescriptors.length > 0) {
      if (imageDelivery === 'native') {
        imageParts = await buildOpenCodeImageParts(images, workingDir);
      } else {
        await assertOpenCodeImagePaths(images, workingDir);
      }
    }
    const requestDesktop = async (path: string, method = 'GET', body?: AnyRecord): Promise<AnyRecord> => {
      const response = await fetch(new URL(path, serverConfig!.url), {
        method,
        headers: { ...serverConfig!.headers, ...(body ? { 'Content-Type': 'application/json' } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}),
        // Read retries are bounded individually as well as by their retry count.
        signal: method === 'GET' ? AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]) : controller.signal,
      }).catch((error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        const code = readString(readRecord(readRecord(error)?.cause)?.code);
        throw new Error(`OpenCode ${method} ${path} failed: ${message}${code ? ` (${code})` : ''}`, { cause: error });
      });
      if (!response.ok) {
        throw new Error(`OpenCode request failed (${response.status}): ${await response.text()}`);
      }
      return response.status === 204 ? {} : response.json() as Promise<AnyRecord>;
    };

    let runProviderSessionId: string;
    if (desktopService) {
      const modelRef = parseOpenCodeModelRef(resolvedModel);
      // Only the server's own catalog is authoritative. `getSupportedModels`
      // falls back to the curated list when the server is slow or unreachable,
      // and that list cannot know about models the live install has added — so
      // a missing entry there must not reject the stored selection. A null
      // result means the catalog could not be read; the prompt call reports the
      // real failure in that case.
      const availableModels = modelRef && serverId
        ? await new OpenCodeProviderModels().getServerModelValues(serverId)
        : null;
      if (isStoredOpenCodeModelRejectedByCatalog(availableModels, resolvedModel)) {
        throw new Error(`The selected OpenCode model is unavailable: ${resolvedModel}. Choose a model from this client's current model list.`);
      }
      // The v2 service keeps its own permission prompts unless the turn's mode
      // is written onto the session; without this a bypass mode never reaches it.
      const desktopPermissions = resolveOpenCodeDesktopPermissionRuleset(permissionMode);
      if (providerSessionId) {
        runProviderSessionId = providerSessionId;
        if (modelRef) {
          await requestDesktop(`/api/session/${encodeURIComponent(runProviderSessionId)}/model`, 'POST', {
            model: { id: modelRef.modelID, providerID: modelRef.providerID, ...(resolvedEffort ? { variant: resolvedEffort } : {}) },
          });
        }
        if (desktopPermissions) {
          try {
            await requestDesktop(`/api/session/${encodeURIComponent(runProviderSessionId)}`, 'PATCH', { permissions: desktopPermissions });
          } catch (error) {
            // A session the server no longer exposes still gets a run attempt;
            // the prompt call surfaces the real failure if the session is gone.
            console.warn('[OpenCode] Unable to apply session permissions on the desktop service:', error);
          }
        }
      } else {
        const created = await requestDesktop('/api/session', 'POST', {
          location: { directory: workingDir },
          ...(sessionSummary ? { title: sessionSummary } : {}),
          ...(permissionMode === 'plan' ? { agent: 'plan' } : {}),
          ...(desktopPermissions ? { permissions: desktopPermissions } : {}),
          ...(modelRef ? { model: { id: modelRef.modelID, providerID: modelRef.providerID, ...(resolvedEffort ? { variant: resolvedEffort } : {}) } } : {}),
        });
        runProviderSessionId = readString(readRecord(created.data)?.id) ?? '';
        if (!runProviderSessionId) throw new Error('OpenCode server did not return a session id.');
      }
    } else {
      runProviderSessionId = await ensureOpenCodeRunSession(
        client,
        workingDir,
        providerSessionId,
        sessionSummary as string | undefined,
        permissionMode,
      );
    }
    run.providerSessionId = runProviderSessionId;
    registerSession(runProviderSessionId);
    activeOpenCodeRuns.set(processKey, run);

    try {
      const initial = desktopService ? await requestDesktop(`/api/session/${encodeURIComponent(runProviderSessionId)}`)
        : await client.session.get({ sessionID: runProviderSessionId, directory: workingDir });
      const sessionInfo = readRecord(initial.data);
      cumulativeTokens = readOpenCodeContextUsage(sessionInfo?.tokens) ?? 0;
    } catch { /* A missing aggregate does not prevent a run or invent context capacity. */ }

    if (desktopService) {
      const promptText = appendFilesInputTag(appendImagesInputTag(command?.trim() || '', images), files);
      const previousMessages = await requestDesktop(`/api/session/${encodeURIComponent(runProviderSessionId)}/message?limit=100`);
      const previousIds = new Set((Array.isArray(previousMessages.data) ? previousMessages.data : [])
        .map((entry) => readString(readRecord(entry)?.id)));
      let lostPromptResponse = false;
      try {
        await requestDesktop(`/api/session/${encodeURIComponent(runProviderSessionId)}/prompt`, 'POST', { text: promptText });
      } catch (error) {
        if (controller.signal.aborted) return;
        if (!/fetch failed|network|timeout|ECONNRESET|ECONNREFUSED|ETIMEDOUT|UND_ERR_/i.test(error instanceof Error ? error.message : String(error))) throw error;
        // Sending again could duplicate a native run. Reattach only after the
        // native transcript proves that this exact prompt was accepted.
        lostPromptResponse = true;
      }
      reportStatus(lostPromptResponse
        ? 'OpenCode 提交响应丢失，正在核对消息是否已接收'
        : '消息已提交，等待 OpenCode 响应');
      let settled = false;
      await monitorOpenCodeDesktopTurn({
        signal: controller.signal,
        awaitingApproval: () => permissions.listPending(finalSessionId()).length > 0,
        ...(lostPromptResponse ? { confirmPrompt: (messages: AnyRecord) => (Array.isArray(messages.data) ? messages.data : []).some((entry) => {
          const message = readRecord(entry);
          return message?.type === 'user' && !previousIds.has(readString(message.id)) && (typeof message.text === 'string' ? message.text : (Array.isArray(message.content) ? message.content : []).filter((part) => readRecord(part)?.type === 'text').map((part) => String(readRecord(part)?.text ?? '')).join('\n')).trim() === promptText.trim();
        }) } : {}),
        readMessages: () => requestDesktop(`/api/session/${encodeURIComponent(runProviderSessionId)}/message?limit=100`),
        inspect: (messages) => {
        const entries = Array.isArray(messages.data) ? messages.data : [];
        for (const entry of entries.reverse()) {
          const message = readRecord(entry);
          if (!message) continue;
          if (previousIds.has(readString(message.id))) continue;
          if (message.type === 'compaction' && message.error) streamError = formatRuntimeError(message.error);
          if (message.type === 'idle') {
            settled = true;
            // Desktop services report the actual provider failure on idle too;
            // do not replace a preceding assistant error with a generic summary.
            if (message.outcome === 'failed') streamError = message.error
              ? formatRuntimeError(message.error)
              : streamError ?? 'OpenCode execution failed. Check the selected model and this client’s account settings.';
            continue;
          }
          if (message.type !== 'assistant') continue;
          const messageId = readString(message.id) ?? '';
          const content = Array.isArray(message.content) ? message.content : [];
          content.forEach((item, index) => {
            const part = readRecord(item);
            if (!part) return;
            handlePart({ ...part, id: readString(part.id) ?? `${messageId}:${index}`, messageID: messageId, tool: part.name });
          });
          reportBudget(message);
          if (message.error) streamError = formatRuntimeError(message.error);
          closeAssistantTextSegment(messageId, isAssistantMessageComplete(message));
          if (message.finish && message.finish !== 'tool-calls') settled = true;
        }
          return settled;
        },
      });
      if (controller.signal.aborted) return;
    } else {
    // Keep stable stored references for the existing history adapters. Native
    // file parts below add image bytes when the server and model accept them;
    // otherwise this path block is how the CLI finds the uploaded files.
    const promptText = appendFilesInputTag(appendImagesInputTag(command?.trim() || '', images), files);
    const parts: AnyRecord[] = [];
    if (promptText.trim()) {
      parts.push({ type: 'text', text: promptText });
    }
    parts.push(...imageParts);

    const promptBody: AnyRecord = {
      sessionID: runProviderSessionId,
      directory: workingDir,
      parts,
    };
    const modelRef = parseOpenCodeModelRef(resolvedModel);
    if (modelRef) {
      promptBody.model = modelRef;
    }
    if (resolvedEffort) {
      promptBody.variant = resolvedEffort;
    }
    if (permissionMode === 'plan') {
      promptBody.agent = 'plan';
    }

    const readNativeMessages = (signal = controller.signal) => client.session.messages(
      { sessionID: runProviderSessionId, directory: workingDir },
      { throwOnError: true, signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]) },
    );
    const previousMessages = await readNativeMessages();
    const previousIds = new Set((previousMessages.data ?? []).map((entry) => entry.info.id));
    const acceptedUserIds = new Set<string>();
    const inspectNativeMessages = (messages: AnyRecord): boolean => {
      const entries = (Array.isArray(messages.data) ? messages.data : []).map(readRecord)
        .sort((left, right) => {
          const leftInfo = readRecord(left?.info);
          const rightInfo = readRecord(right?.info);
          return Number(readRecord(leftInfo?.time)?.created ?? 0) - Number(readRecord(rightInfo?.time)?.created ?? 0)
            || String(leftInfo?.id ?? '').localeCompare(String(rightInfo?.id ?? ''));
        });
      for (const entry of entries) {
        const info = readRecord(entry?.info);
        const id = readString(info?.id);
        if (info?.role !== 'user' || !id || previousIds.has(id)) continue;
        const text = (Array.isArray(entry?.parts) ? entry.parts : []).map(readRecord)
          .filter((part) => part?.type === 'text').map((part) => String(part?.text ?? '')).join('\n');
        if (text.trim() === promptText.trim()) {
          acceptedUserIds.add(id);
          userMessageIds.add(id);
        }
      }
      let latestAssistant: Record<string, unknown> | null = null;
      for (const entry of entries) {
        const info = readRecord(entry?.info);
        if (info?.role !== 'assistant' || !acceptedUserIds.has(readString(info.parentID) ?? '')) continue;
        latestAssistant = info;
        handleAssistantMessage(info);
        for (const part of (Array.isArray(entry?.parts) ? entry.parts : []).map(readRecord)) {
          if (part) handlePart({ ...part, messageID: info.id });
        }
      }
      // A finished tool step, compaction, old answer, or idle-before-acceptance
      // cannot settle this turn. Only a completed terminal assistant can.
      return Boolean(latestAssistant && latestAssistant.summary !== true
        && Number(readRecord(latestAssistant.time)?.completed) > 0
        && (latestAssistant.error != null || ['stop', 'length', 'content-filter'].includes(String(latestAssistant.finish))));
    };
    const eventController = new AbortController();
    const monitorController = new AbortController();
    const eventSignal = AbortSignal.any([controller.signal, eventController.signal]);
    const monitorSignal = AbortSignal.any([controller.signal, monitorController.signal]);
    // Subscribe before prompting; a quiet or truncated SSE connection is not
    // proof of completion, so the native transcript remains a fallback.
    const { stream } = await client.event.subscribe(
      { directory: workingDir },
      { signal: eventSignal, sseMaxRetryAttempts: 1 },
    );
    const consumeEvents = (async (): Promise<boolean> => {
      try {
        for await (const rawEvent of stream as AsyncGenerator<unknown>) {
          if (run.aborted || eventSignal.aborted) break;
          if (handleEvent(rawEvent)) return true;
        }
      } catch (error) {
        if (!eventSignal.aborted) console.warn('[OpenCode] Event stream disconnected; monitoring the native transcript:', error);
      }
      return false;
    })();
    let monitorNative: Promise<void> | undefined;
    try {
      await client.session.promptAsync(promptBody as never, { throwOnError: true, signal: controller.signal });
      reportStatus('消息已提交，等待 OpenCode 响应');
      monitorNative = monitorOpenCodeDesktopTurn({
        signal: monitorSignal,
        awaitingApproval: () => permissions.listPending(finalSessionId()).length > 0,
        readMessages: async () => {
          const messages = await readNativeMessages(monitorSignal);
          const status = await client.session.status(
            { directory: workingDir },
            { throwOnError: true, signal: AbortSignal.any([monitorSignal, AbortSignal.timeout(15_000)]) },
          );
          const states = readRecord(status.data);
          if (!states) throw new Error('OpenCode returned an invalid session status snapshot.');
          return { data: messages.data, idle: !states[runProviderSessionId] || readRecord(states[runProviderSessionId])?.type === 'idle' };
        },
        inspect: (messages) => {
          const completed = inspectNativeMessages(messages);
          return completed && messages.idle === true && permissions.listPending(finalSessionId()).length === 0;
        },
      });
      await Promise.race([
        consumeEvents.then((settled) => settled ? undefined : monitorNative),
        monitorNative,
      ]);
    } finally {
      eventController.abort();
      monitorController.abort();
      await Promise.allSettled([consumeEvents, ...(monitorNative ? [monitorNative] : [])]);
    }
    if (!controller.signal.aborted) {
      // Idle can arrive ahead of the last part event. Reconcile persisted text
      // and errors before emitting the single terminal completion.
      try { inspectNativeMessages(await readNativeMessages()); }
      catch (error) { console.warn('[OpenCode] Unable to drain the final transcript:', error); }
    }
    }

    if (run.aborted) {
      return;
    }

    if (streamError) {
      throw new Error(streamError);
    }

    // Session counters are cumulative cost, never context occupancy. Preserve
    // the latest assistant context while reconciling the final aggregate.
    try {
      if (!desktopService) {
        const session = await client.session.get({
          sessionID: runProviderSessionId,
          directory: workingDir,
        });
        const aggregate = buildOpenCodeTokenBudget(readRecord(readRecord(session.data)?.tokens));
        const latestBudget = readRecord(tokenBudget);
        if (aggregate && latestBudget) tokenBudget = { ...aggregate, contextUsed: latestBudget.contextUsed, ...(contextWindow ? { total: contextWindow } : {}) };
      }
    } catch {
      // Token usage is best-effort; a failed read must not fail the run.
    }

    if (run.aborted || controller.signal.aborted) {
      return;
    }

    if (tokenBudget) {
      ws.send(createNormalizedMessage({
        kind: 'status',
        text: 'token_budget',
        tokenBudget,
        sessionId: finalSessionId(),
        provider: 'opencode',
      }));
    }

    if (!completeSent) {
      completeSent = true;
      ws.send(createCompleteMessage({ provider: 'opencode', sessionId: finalSessionId(), exitCode: 0 }));
    }
    notifyTerminalState({ code: 0 });
  } catch (error) {
    if (run.aborted || controller.signal.aborted) {
      return;
    }

    const message = formatRuntimeError(error);
    if (!completeSent) {
      completeSent = true;
      ws.send(createNormalizedMessage({
        kind: 'error',
        content: message,
        sessionId: finalSessionId(),
        provider: 'opencode',
      }));
      ws.send(createCompleteMessage({ provider: 'opencode', sessionId: finalSessionId(), exitCode: 1 }));
    }
    notifyTerminalState({ error: message });
    throw credentialId ? new Error(message) : error instanceof Error ? error : new Error(message);
  } finally {
    controller.abort();
    activeOpenCodeRuns.delete(processKey);
  }
}

/** Interrupts one provider-session execution in the dialect its server understands. */
async function interruptOpenCodeSession(
  client: OpenCodeClient,
  serverConfig: OpenCodeServerConfig | undefined,
  providerSessionId: string,
  directory: string,
): Promise<boolean> {
  try {
    if (serverConfig?.id?.startsWith('service:')) {
      await client.v2.session.interrupt({ sessionID: providerSessionId });
    } else {
      await client.session.abort({ sessionID: providerSessionId, directory });
    }
    return true;
  } catch {
    // A local controller cancellation is not proof the server stopped writing.
    return false;
  }
}

/** Reads the session row for an untracked abort or steer; a lookup failure means nothing is addressable. */
function findSessionForAbort(sessionId: string): ReturnType<typeof sessionsDb.getSessionById> {
  try {
    return sessionsDb.getSessionById(sessionId);
  } catch {
    return null;
  }
}

/**
 * Posts one mid-turn user message to an OpenCode session.
 *
 * OpenCode does not reject a prompt while its session is busy; the running loop
 * reads the new user message after the current step and continues with it. That
 * is what lets the chat composer "send now" instead of queueing. The desktop
 * v2 service exposes this through its own prompt endpoint, while the native
 * server uses the SDK's fire-and-forget prompt.
 */
async function postOpenCodeSteer(
  client: OpenCodeClient,
  serverConfig: OpenCodeServerConfig | undefined,
  providerSessionId: string,
  directory: string,
  content: string,
): Promise<void> {
  if (serverConfig?.id?.startsWith('service:')) {
    const response = await fetch(new URL(`/api/session/${encodeURIComponent(providerSessionId)}/prompt`, serverConfig.url), {
      method: 'POST',
      headers: { ...serverConfig.headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: content }),
    });
    if (!response.ok) throw new Error(`OpenCode request failed (${response.status}): ${await response.text()}`);
    return;
  }
  await client.session.promptAsync(
    {
      sessionID: providerSessionId,
      directory,
      parts: [{ type: 'text', text: content }],
    } as never,
    { throwOnError: true },
  );
}

/** Delivers one message to the active run, or to the session's provider when no run is tracked. */
async function steerOpenCodeSession(sessionId: string, content: string): Promise<boolean> {
  const message = content.trim();
  if (!message) {
    return false;
  }

  const run = activeOpenCodeRuns.get(sessionId);
  if (run) {
    try {
      await postOpenCodeSteer(run.client, run.serverConfig, run.providerSessionId, run.directory, message);
      return true;
    } catch {
      // A failed steer must not be retried against a different dialect; the
      // caller reports it and keeps the original run intact.
      return false;
    }
  }

  // The run may be owned by the OpenCode app or have lost its in-memory entry
  // after a CloudCLI restart. Resolve the stored route and post directly so the
  // provider can apply its own steer/queue policy.
  const session = findSessionForAbort(sessionId);
  const providerSessionId = session?.provider_session_id;
  if (!providerSessionId) {
    return false;
  }
  const serverConfig = await findOpenCodeSessionServerConfig(providerSessionId);
  if (!serverConfig) {
    return false;
  }
  try {
    await postOpenCodeSteer(
      createOpenCodeServerClient(serverConfig),
      serverConfig,
      providerSessionId,
      session?.project_path ?? '',
      message,
    );
    return true;
  } catch {
    return false;
  }
}

async function abortOpenCodeSession(sessionId: string): Promise<boolean> {
  const run = activeOpenCodeRuns.get(sessionId);
  if (run) {
    const stopped = await interruptOpenCodeSession(run.client, run.serverConfig, run.providerSessionId, run.directory);
    if (!stopped) return false;
    run.aborted = true;
    run.controller.abort();
    activeOpenCodeRuns.delete(sessionId);
    return true;
  }

  // No CloudCLI-owned run is tracked: it may have been started by another
  // client, or a restart dropped the in-memory run. The provider session can
  // still be live, so interrupt it directly instead of reporting nothing to
  // stop.
  const session = findSessionForAbort(sessionId);
  const providerSessionId = session?.provider_session_id;
  if (!providerSessionId) {
    return false;
  }
  const serverConfig = await findOpenCodeSessionServerConfig(providerSessionId);
  if (!serverConfig) {
    return false;
  }
  return interruptOpenCodeSession(
    createOpenCodeServerClient(serverConfig),
    serverConfig,
    providerSessionId,
    session?.project_path ?? '',
  );
}

/**
 * Installed interactive-approval gateway.
 *
 * The OpenCode bridge owns the live pending approvals and the SDK client that
 * answers them, but importing it here would create a providers <-> websocket
 * import cycle. The server entrypoint installs it instead; until then the facet
 * reports nothing pending and ignores decisions.
 */
let permissionGateway: ProviderRuntimePermissionGateway | null = null;

/**
 * Wires the OpenCode bridge's approval gateway into this runtime.
 *
 * Consumed by the server entrypoint, which is the only place that can see both
 * the bridge and the provider runtime.
 */
export function installOpenCodePermissionGateway(
  gateway: ProviderRuntimePermissionGateway | null,
): void {
  permissionGateway = gateway;
}

const permissions: ProviderRuntimePermissionGateway = {
  resolve(requestId: string, decision: ProviderPermissionDecision): void {
    permissionGateway?.resolve(requestId, decision);
  },
  listPending(sessionId: string): unknown[] {
    return permissionGateway?.listPending(sessionId) ?? [];
  },
};

export const opencodeRuntime = {
  run: runOpenCodeSession,
  abort: abortOpenCodeSession,
  steer: steerOpenCodeSession,
  permissions,
};

export { runOpenCodeSession };
