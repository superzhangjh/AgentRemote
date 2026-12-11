import express, { type Request, type Response } from 'express';

import { providerAuthService } from '@/modules/providers/services/provider-auth.service.js';
import { providerCapabilitiesService } from '@/modules/providers/services/provider-capabilities.service.js';
import { providerCredentialsService } from '@/modules/providers/services/provider-credentials.service.js';
import { credentialProfilesService } from '@/modules/providers/services/credential-profiles.service.js';
import { providerMcpService } from '@/modules/providers/services/mcp.service.js';
import { providerModelsService } from '@/modules/providers/services/provider-models.service.js';
import { providerQuotaService } from '@/modules/providers/services/provider-quota.service.js';
import { providerRuntimeService } from '@/modules/providers/services/provider-runtime.service.js';
import { providerTokenUsageService } from '@/modules/providers/services/provider-token-usage.service.js';
import { providerSkillsService } from '@/modules/providers/services/skills.service.js';
import { sessionConversationsSearchService } from '@/modules/providers/services/session-conversations-search.service.js';
import { sessionReadService } from '@/modules/providers/services/session-read.service.js';
import { sessionsService } from '@/modules/providers/services/sessions.service.js';
import { findOpenCodeServerConfig, listOpenCodeServers } from '@/modules/providers/list/opencode/opencode-server.js';
import {
  getGeminiWebBridgeStatus,
  openGeminiWebLoginWindow,
} from '@/modules/providers/list/geminiweb/geminiweb-bridge-status.js';
import { officeMemoryService } from '@/modules/office-memory/index.js';
import { broadcastSessionUpserted } from '@/modules/websocket/index.js';
import type {
  CustomProviderModelInput,
  CredentialProfileInput,
  CredentialProfileKind,
  LLMProvider,
  McpScope,
  McpTransport,
  ProviderSkillCreateFile,
  ProviderSkillCreateInput,
  UpsertProviderMcpServerInput,
} from '@/shared/types.js';
import { AppError, asyncHandler, createApiSuccessResponse } from '@/shared/utils.js';

const router = express.Router();

/**
 * Obsidian work records shared by every agent in one project.
 *
 * A handoff carries these alongside the transcript so the receiving agent can
 * continue prior conclusions instead of rediscovering them. An empty vault or a
 * project without records simply yields an empty block.
 */
function sharedProjectRecords(projectPath: string): string {
  if (!projectPath.trim()) return '';
  return officeMemoryService.summarizeRecordsForPrompt(officeMemoryService.recentRecords(projectPath));
}

router.get(
  '/quota',
  asyncHandler(async (req: Request, res: Response) => {
    const quota = await providerQuotaService.getAccountQuota(requireUserId(req));
    res.json(createApiSuccessResponse(quota));
  }),
);

// Redeems a Codex reset card. Registered before the `/:provider` routes so the
// literal `quota` segment is never parsed as a provider id.
router.post(
  '/quota/codex/reset-credit',
  asyncHandler(async (req: Request, res: Response) => {
    const input = parseConsumeCodexResetCreditPayload(req.body);
    const result = await providerQuotaService.consumeCodexResetCredit(input);
    res.json(createApiSuccessResponse(result));
  }),
);

// Gemini 网页桥：登录窗口与实时登录态。字面量路由同样注册在 `/:provider` 之前。
router.get(
  '/geminiweb/bridge/health',
  asyncHandler(async (_req: Request, res: Response) => {
    const status = await getGeminiWebBridgeStatus();
    res.json(createApiSuccessResponse({
      installed: status.installed,
      loggedIn: status.loggedIn,
      running: Boolean(status.health?.ready),
      busy: Boolean(status.health?.busy),
    }));
  }),
);

router.post(
  '/geminiweb/bridge/open-login',
  asyncHandler(async (_req: Request, res: Response) => {
    const result = await openGeminiWebLoginWindow();
    res.json(createApiSuccessResponse(result));
  }),
);

// Server-stored provider API keys. The values are never returned; each entry is
// masked to its last characters so the UI can show what is configured.
router.get(
  '/credentials',
  asyncHandler(async (_req: Request, res: Response) => {
    res.json(createApiSuccessResponse(providerCredentialsService.list()));
  }),
);

router.put(
  '/:provider/credentials',
  asyncHandler(async (req: Request, res: Response) => {
    const provider = parseProvider(req.params.provider);
    const body = (req.body ?? {}) as Record<string, unknown>;
    const apiKey = typeof body.apiKey === 'string' ? body.apiKey : undefined;
    const envVars = body.envVars && typeof body.envVars === 'object'
      ? (body.envVars as Record<string, string>)
      : undefined;
    const result = providerCredentialsService.set(provider, {
      ...(apiKey !== undefined ? { apiKey } : {}),
      ...(envVars ? { envVars } : {}),
    });
    res.json(createApiSuccessResponse(result));
  }),
);

router.delete(
  '/:provider/credentials',
  asyncHandler(async (req: Request, res: Response) => {
    const provider = parseProvider(req.params.provider);
    res.json(createApiSuccessResponse(providerCredentialsService.clear(provider)));
  }),
);

const readPathParam = (value: unknown, name: string): string => {
  if (typeof value === 'string') {
    return value;
  }

  if (Array.isArray(value) && typeof value[0] === 'string') {
    return value[0];
  }

  throw new AppError(`${name} path parameter is invalid.`, {
    code: 'INVALID_PATH_PARAMETER',
    statusCode: 400,
  });
};

const normalizeProviderParam = (value: unknown): string =>
  readPathParam(value, 'provider').trim().toLowerCase();

const SESSION_ID_PATTERN = /^[a-zA-Z0-9._-]{1,120}$/;

const parseSessionId = (value: unknown): string => {
  const sessionId = readPathParam(value, 'sessionId').trim();
  if (!SESSION_ID_PATTERN.test(sessionId)) {
    throw new AppError('Invalid sessionId.', {
      code: 'INVALID_SESSION_ID',
      statusCode: 400,
    });
  }

  return sessionId;
};

const readOptionalQueryString = (value: unknown): string | undefined => {
  if (typeof value !== 'string') {
    return undefined;
  }

  const normalized = value.trim();
  return normalized.length > 0 ? normalized : undefined;
};

/** The numeric user id the auth middleware attached; required by routes that scope writes to the caller. */
const requireUserId = (req: Request): number => {
  const raw = (req as Request & { user?: { id?: number | string } }).user?.id;
  const numeric = Number(raw);
  if (!Number.isInteger(numeric) || numeric <= 0) {
    throw new AppError('Authentication required.', {
      code: 'AUTH_REQUIRED',
      statusCode: 401,
    });
  }

  return numeric;
};

/** Private API-key sessions keep the existing routes but require their profile owner. */
router.param('sessionId', (req, _res, next, value: string) => {
  try {
    credentialProfilesService.assertSessionAccess((req as Request & { user?: { id?: number | string } }).user?.id, value);
    next();
  } catch (error) { next(error); }
});

router.use((req, _res, next) => {
  try {
    const userId = (req as Request & { user?: { id?: number | string } }).user?.id;
    const body = req.body && typeof req.body === 'object' ? req.body as Record<string, unknown> : {};
    for (const id of [body.openCodeServerId, req.query.instanceId, req.query.openCodeServerId, req.query.serverId]) {
      if (typeof id === 'string') credentialProfilesService.assertInstanceAccess(userId, id);
    }
    for (const id of [body.sessionId, req.query.sessionId, ...(Array.isArray(body.sessionIds) ? body.sessionIds : [])]) {
      if (typeof id === 'string') credentialProfilesService.assertSessionAccess(userId, id);
    }
    next();
  } catch (error) { next(error); }
});

function parseCredentialProfileInput(value: unknown, creating = false): Partial<CredentialProfileInput> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new AppError('API 配置需要使用 JSON 对象。', { code: 'INVALID_CREDENTIAL_INPUT', statusCode: 400 });
  const body = value as Record<string, unknown>;
  const input: Partial<CredentialProfileInput> = {};
  for (const key of ['name', 'kind', 'baseUrl', 'defaultModel', 'apiKey'] as const) {
    if (body[key] === undefined) continue;
    if (typeof body[key] !== 'string') throw new AppError(`API 配置字段 ${key} 格式错误。`, { code: 'INVALID_CREDENTIAL_INPUT', statusCode: 400 });
    Object.assign(input, { [key]: body[key] });
  }
  if (body.plan !== undefined) {
    if (body.plan !== null && typeof body.plan !== 'string') throw new AppError('套餐格式错误。', { code: 'INVALID_CREDENTIAL_INPUT', statusCode: 400 });
    input.plan = body.plan as string | null;
  }
  if (body.models !== undefined) {
    if (!Array.isArray(body.models) || body.models.some((model) => typeof model !== 'string')) throw new AppError('模型列表格式错误。', { code: 'INVALID_CREDENTIAL_INPUT', statusCode: 400 });
    input.models = (body.models as string[]).map((model) => model.trim());
  }
  if (creating && (!input.name || !input.kind || !input.apiKey)) throw new AppError('请填写配置名称、API 类型和 API Key。', { code: 'INVALID_CREDENTIAL_INPUT', statusCode: 400 });
  return input;
}

/** Parses the pre-save model-discovery body for a kind, optional endpoint, and key. */
function parseCredentialProfileDiscoveryInput(value: unknown): { kind: CredentialProfileKind; baseUrl?: string; apiKey: string } {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new AppError('API 配置需要使用 JSON 对象。', { code: 'INVALID_CREDENTIAL_INPUT', statusCode: 400 });
  const body = value as Record<string, unknown>;
  if (typeof body.kind !== 'string' || typeof body.apiKey !== 'string') throw new AppError('请选择 API 类型并提供 API Key。', { code: 'INVALID_CREDENTIAL_INPUT', statusCode: 400 });
  if (body.baseUrl !== undefined && typeof body.baseUrl !== 'string') throw new AppError('API 配置字段 baseUrl 格式错误。', { code: 'INVALID_CREDENTIAL_INPUT', statusCode: 400 });
  return { kind: body.kind as CredentialProfileKind, apiKey: body.apiKey, ...(body.baseUrl !== undefined ? { baseUrl: body.baseUrl } : {}) };
}

router.get('/credential-profiles/presets', asyncHandler(async (_req, res) => {
  res.json(createApiSuccessResponse(credentialProfilesService.presets()));
}));
// Registered before the `:credentialId` routes so the literal segment is never read as an id.
router.post('/credential-profiles/discover-models', asyncHandler(async (req, res) => {
  const input = parseCredentialProfileDiscoveryInput(req.body);
  const result = await credentialProfilesService.discoverModels(input);
  res.json(createApiSuccessResponse(result));
}));
router.get('/credential-profiles', asyncHandler(async (req, res) => {
  res.json(createApiSuccessResponse(credentialProfilesService.list(requireUserId(req))));
}));
router.post('/credential-profiles', asyncHandler(async (req, res) => {
  const input = parseCredentialProfileInput(req.body, true) as CredentialProfileInput;
  res.status(201).json(createApiSuccessResponse(credentialProfilesService.create(requireUserId(req), input)));
}));
router.patch('/credential-profiles/:credentialId', asyncHandler(async (req, res) => {
  const input = parseCredentialProfileInput(req.body);
  res.json(createApiSuccessResponse(await credentialProfilesService.update(requireUserId(req), readPathParam(req.params.credentialId, 'credentialId'), input)));
}));
router.delete('/credential-profiles/:credentialId', asyncHandler(async (req, res) => {
  await credentialProfilesService.delete(requireUserId(req), readPathParam(req.params.credentialId, 'credentialId'));
  res.json(createApiSuccessResponse({ deleted: true }));
}));
router.get('/credential-profiles/:credentialId/models', asyncHandler(async (req, res) => {
  const models = await credentialProfilesService.models(requireUserId(req), readPathParam(req.params.credentialId, 'credentialId'), { refresh: req.query.refresh === 'true' });
  res.json(createApiSuccessResponse({ models }));
}));
router.get('/credential-profiles/:credentialId/quota', asyncHandler(async (req, res) => {
  const quota = await credentialProfilesService.quota(requireUserId(req), readPathParam(req.params.credentialId, 'credentialId'));
  res.json(createApiSuccessResponse(quota));
}));
router.post('/credential-profiles/:credentialId/verify', asyncHandler(async (req, res) => {
  const profile = await credentialProfilesService.verify(requireUserId(req), readPathParam(req.params.credentialId, 'credentialId'));
  res.json(createApiSuccessResponse(profile));
}));

const parseOptionalBooleanQuery = (value: unknown, name: string): boolean | undefined => {
  if (value === undefined) {
    return undefined;
  }

  const normalized = readOptionalQueryString(value);
  if (!normalized) {
    return undefined;
  }

  if (normalized === 'true') {
    return true;
  }
  if (normalized === 'false') {
    return false;
  }

  throw new AppError(`${name} must be "true" or "false".`, {
    code: 'INVALID_QUERY_PARAMETER',
    statusCode: 400,
  });
};

const parseMcpScope = (value: unknown): McpScope | undefined => {
  if (value === undefined) {
    return undefined;
  }

  const normalized = readOptionalQueryString(value);
  if (!normalized) {
    return undefined;
  }

  if (normalized === 'user' || normalized === 'local' || normalized === 'project') {
    return normalized;
  }

  throw new AppError(`Unsupported MCP scope "${normalized}".`, {
    code: 'INVALID_MCP_SCOPE',
    statusCode: 400,
  });
};

const parseMcpTransport = (value: unknown): McpTransport => {
  const normalized = readOptionalQueryString(value);
  if (!normalized) {
    throw new AppError('transport is required.', {
      code: 'MCP_TRANSPORT_REQUIRED',
      statusCode: 400,
    });
  }

  if (normalized === 'stdio' || normalized === 'http' || normalized === 'sse') {
    return normalized;
  }

  throw new AppError(`Unsupported MCP transport "${normalized}".`, {
    code: 'INVALID_MCP_TRANSPORT',
    statusCode: 400,
  });
};

const parseMcpUpsertPayload = (payload: unknown): UpsertProviderMcpServerInput => {
  if (!payload || typeof payload !== 'object') {
    throw new AppError('Request body must be an object.', {
      code: 'INVALID_REQUEST_BODY',
      statusCode: 400,
    });
  }

  const body = payload as Record<string, unknown>;
  const name = readOptionalQueryString(body.name);
  if (!name) {
    throw new AppError('name is required.', {
      code: 'MCP_NAME_REQUIRED',
      statusCode: 400,
    });
  }

  const transport = parseMcpTransport(body.transport);
  const scope = parseMcpScope(body.scope);
  const workspacePath = readOptionalQueryString(body.workspacePath);

  return {
    name,
    transport,
    scope,
    workspacePath,
    command: readOptionalQueryString(body.command),
    args: Array.isArray(body.args) ? body.args.filter((entry): entry is string => typeof entry === 'string') : undefined,
    env: typeof body.env === 'object' && body.env !== null
      ? Object.fromEntries(
        Object.entries(body.env as Record<string, unknown>).filter(
          (entry): entry is [string, string] => typeof entry[1] === 'string',
        ),
      )
      : undefined,
    cwd: readOptionalQueryString(body.cwd),
    url: readOptionalQueryString(body.url),
    headers: typeof body.headers === 'object' && body.headers !== null
      ? Object.fromEntries(
        Object.entries(body.headers as Record<string, unknown>).filter(
          (entry): entry is [string, string] => typeof entry[1] === 'string',
        ),
      )
      : undefined,
    envVars: Array.isArray(body.envVars)
      ? body.envVars.filter((entry): entry is string => typeof entry === 'string')
      : undefined,
    bearerTokenEnvVar: readOptionalQueryString(body.bearerTokenEnvVar),
    envHttpHeaders: typeof body.envHttpHeaders === 'object' && body.envHttpHeaders !== null
      ? Object.fromEntries(
        Object.entries(body.envHttpHeaders as Record<string, unknown>).filter(
          (entry): entry is [string, string] => typeof entry[1] === 'string',
        ),
      )
      : undefined,
  };
};

const parseProviderSkillCreatePayload = (payload: unknown): ProviderSkillCreateInput => {
  if (!payload || typeof payload !== 'object') {
    throw new AppError('Request body must be an object.', {
      code: 'INVALID_REQUEST_BODY',
      statusCode: 400,
    });
  }

  const body = payload as Record<string, unknown>;
  const rawEntries = Array.isArray(body.entries)
    ? body.entries
    : typeof body.content === 'string'
      ? [{
          content: body.content,
          directoryName: body.directoryName,
          fileName: body.fileName,
          files: body.files,
        }]
      : null;

  if (!rawEntries || rawEntries.length === 0) {
    throw new AppError('At least one skill entry is required.', {
      code: 'PROVIDER_SKILLS_REQUIRED',
      statusCode: 400,
    });
  }

  const entries = rawEntries.map((entry, index) => {
    if (!entry || typeof entry !== 'object') {
      throw new AppError(`Skill entry ${index + 1} must be an object.`, {
        code: 'INVALID_REQUEST_BODY',
        statusCode: 400,
      });
    }

    const record = entry as Record<string, unknown>;
    const content = typeof record.content === 'string' ? record.content : '';
    const directoryName = readOptionalQueryString(record.directoryName);
    const fileName = readOptionalQueryString(record.fileName);
    const rawFiles = record.files;

    if (!content.trim()) {
      throw new AppError(`Skill entry ${index + 1} must include markdown content.`, {
        code: 'PROVIDER_SKILL_CONTENT_REQUIRED',
        statusCode: 400,
      });
    }

    if (rawFiles !== undefined && !Array.isArray(rawFiles)) {
      throw new AppError(`Skill entry ${index + 1} files must be an array.`, {
        code: 'INVALID_REQUEST_BODY',
        statusCode: 400,
      });
    }

    const files: ProviderSkillCreateFile[] | undefined = rawFiles?.map((file, fileIndex) => {
      if (!file || typeof file !== 'object') {
        throw new AppError(`Skill entry ${index + 1} file ${fileIndex + 1} must be an object.`, {
          code: 'INVALID_REQUEST_BODY',
          statusCode: 400,
        });
      }

      const fileRecord = file as Record<string, unknown>;
      const relativePath = readOptionalQueryString(fileRecord.relativePath);
      const fileContent = typeof fileRecord.content === 'string' ? fileRecord.content : null;
      const encoding = fileRecord.encoding === 'utf8' || fileRecord.encoding === 'base64'
        ? fileRecord.encoding
        : null;

      if (!relativePath || fileContent === null || !encoding) {
        throw new AppError(
          `Skill entry ${index + 1} file ${fileIndex + 1} requires relativePath, content, and encoding.`,
          {
            code: 'INVALID_REQUEST_BODY',
            statusCode: 400,
          },
        );
      }

      return {
        relativePath,
        content: fileContent,
        encoding,
      };
    });

    return {
      content,
      directoryName,
      fileName,
      files,
    };
  });

  return { entries };
};

const parseProvider = (value: unknown): LLMProvider => {
  const normalized = normalizeProviderParam(value);
  if (
    normalized === 'claude'
    || normalized === 'codex'
    || normalized === 'cursor'
    || normalized === 'gemini'
    || normalized === 'antigravity'
    || normalized === 'opencode'
    || normalized === 'kiro'
    || normalized === 'geminiweb'
  ) {
    return normalized;
  }

  throw new AppError(`Unsupported provider "${normalized}".`, {
    code: 'UNSUPPORTED_PROVIDER',
    statusCode: 400,
  });
};

/** Both fields are optional: an empty body forks the whole conversation. */
const parseSessionForkPayload = (payload: unknown): { upToAnchorId?: string; title?: string } => {
  if (payload === undefined || payload === null) {
    return {};
  }
  if (typeof payload !== 'object') {
    throw new AppError('Request body must be an object.', {
      code: 'INVALID_REQUEST_BODY',
      statusCode: 400,
    });
  }

  const body = payload as Record<string, unknown>;
  const upToAnchorId = typeof body.upToAnchorId === 'string' ? body.upToAnchorId.trim() : '';
  const title = typeof body.title === 'string' ? body.title.trim() : '';

  return {
    ...(upToAnchorId ? { upToAnchorId } : {}),
    ...(title ? { title } : {}),
  };
};

/**
 * Parses the handoff body: the target agent, plus whether the caller has
 * agreed to compress a conversation that is too large for that agent.
 */
const parseSessionHandoffPayload = (payload: unknown): {
  provider: LLMProvider;
  allowOverLimit: boolean;
  openCodeServerId?: string;
  model?: string;
} => {
  if (!payload || typeof payload !== 'object') {
    throw new AppError('Request body must be an object.', {
      code: 'INVALID_REQUEST_BODY',
      statusCode: 400,
    });
  }

  const body = payload as Record<string, unknown>;
  const openCodeServerId = typeof body.openCodeServerId === 'string' ? body.openCodeServerId.trim() : '';
  const model = typeof body.model === 'string' ? body.model.trim() : '';

  return {
    provider: parseProvider(body.provider),
    allowOverLimit: body.allowOverLimit === true,
    ...(openCodeServerId ? { openCodeServerId } : {}),
    ...(model ? { model } : {}),
  };
};

const parseSessionRenameSummary = (payload: unknown): string => {
  if (!payload || typeof payload !== 'object') {
    throw new AppError('Request body must be an object.', {
      code: 'INVALID_REQUEST_BODY',
      statusCode: 400,
    });
  }

  const body = payload as Record<string, unknown>;
  const summary = typeof body.summary === 'string' ? body.summary.trim() : '';
  if (!summary) {
    throw new AppError('Summary is required.', {
      code: 'INVALID_SESSION_SUMMARY',
      statusCode: 400,
    });
  }

  if (summary.length > 500) {
    throw new AppError('Summary must not exceed 500 characters.', {
      code: 'INVALID_SESSION_SUMMARY',
      statusCode: 400,
    });
  }

  return summary;
};

/** More than this many ids in one batch is a client bug, not a bulk cleanup. */
const MAX_BATCH_DELETE_SESSIONS = 200;

/**
 * Parses the batch deletion body: a non-empty id list plus the force flag.
 * Ids use the same pattern as the single-session route, are deduplicated, and
 * are capped so one request cannot fan out without bound.
 */
const parseSessionBatchDeletePayload = (payload: unknown): { sessionIds: string[]; force: boolean } => {
  if (!payload || typeof payload !== 'object') {
    throw new AppError('Request body must be an object.', {
      code: 'INVALID_REQUEST_BODY',
      statusCode: 400,
    });
  }

  const body = payload as Record<string, unknown>;
  if (!Array.isArray(body.sessionIds) || body.sessionIds.length === 0) {
    throw new AppError('sessionIds must be a non-empty array.', {
      code: 'INVALID_SESSION_IDS',
      statusCode: 400,
    });
  }

  const sessionIds = [...new Set(body.sessionIds.map((value) => {
    const sessionId = typeof value === 'string' ? value.trim() : '';
    if (!SESSION_ID_PATTERN.test(sessionId)) {
      throw new AppError('Invalid sessionId.', {
        code: 'INVALID_SESSION_ID',
        statusCode: 400,
      });
    }

    return sessionId;
  }))];

  if (sessionIds.length > MAX_BATCH_DELETE_SESSIONS) {
    throw new AppError(`At most ${MAX_BATCH_DELETE_SESSIONS} sessions can be deleted at once.`, {
      code: 'SESSION_BATCH_TOO_LARGE',
      statusCode: 400,
    });
  }

  return { sessionIds, force: body.force === true };
};

const parseSessionSearchQuery = (value: unknown): string => {
  const query = readOptionalQueryString(value) ?? '';
  if (query.length < 2) {
    throw new AppError('Query must be at least 2 characters', {
      code: 'INVALID_SEARCH_QUERY',
      statusCode: 400,
    });
  }

  return query;
};

const parseSessionSearchLimit = (value: unknown): number => {
  const raw = readOptionalQueryString(value);
  if (!raw) {
    return 50;
  }

  const parsed = Number.parseInt(raw, 10);
  if (Number.isNaN(parsed)) {
    throw new AppError('limit must be a valid integer.', {
      code: 'INVALID_QUERY_PARAMETER',
      statusCode: 400,
    });
  }

  return Math.max(1, Math.min(parsed, 100));
};

const parseBoundedIntegerQuery = <T extends number | null>(
  value: unknown,
  name: string,
  fallback: T,
  minimum: number,
  maximum = Number.MAX_SAFE_INTEGER,
): number | T => {
  const raw = readOptionalQueryString(value);
  if (raw === undefined) {
    return fallback;
  }

  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < minimum || parsed > maximum) {
    throw new AppError(`${name} must be an integer between ${minimum} and ${maximum}.`, {
      code: 'INVALID_QUERY_PARAMETER',
      statusCode: 400,
    });
  }

  return parsed;
};

const parseSessionModelPayload = (payload: unknown): string => {
  if (!payload || typeof payload !== 'object') {
    throw new AppError('Request body must be an object.', {
      code: 'INVALID_REQUEST_BODY',
      statusCode: 400,
    });
  }

  const body = payload as Record<string, unknown>;
  const model = readOptionalQueryString(body.model);
  if (!model) {
    throw new AppError('model is required.', {
      code: 'MODEL_REQUIRED',
      statusCode: 400,
    });
  }

  return model;
};

const parseSessionEffortPayload = (payload: unknown): string => {
  if (!payload || typeof payload !== 'object') {
    throw new AppError('Request body must be an object.', {
      code: 'INVALID_REQUEST_BODY',
      statusCode: 400,
    });
  }

  const body = payload as Record<string, unknown>;
  const effort = readOptionalQueryString(body.effort);
  if (!effort) {
    throw new AppError('effort is required.', {
      code: 'EFFORT_REQUIRED',
      statusCode: 400,
    });
  }

  if (effort.length > 32) {
    throw new AppError('effort must be 32 characters or fewer.', {
      code: 'INVALID_EFFORT',
      statusCode: 400,
    });
  }

  return effort;
};

const parseModelRecordId = (value: unknown): number => {
  const rawRecordId = readPathParam(value, 'recordId').trim();
  if (!/^\d+$/.test(rawRecordId)) {
    throw new AppError('recordId must be a positive integer.', {
      code: 'INVALID_MODEL_RECORD_ID',
      statusCode: 400,
    });
  }

  const recordId = Number.parseInt(rawRecordId, 10);
  if (!Number.isSafeInteger(recordId) || recordId < 1) {
    throw new AppError('recordId must be a positive integer.', {
      code: 'INVALID_MODEL_RECORD_ID',
      statusCode: 400,
    });
  }

  return recordId;
};

const parseCustomProviderModelPayload = (payload: unknown): CustomProviderModelInput => {
  if (!payload || typeof payload !== 'object') {
    throw new AppError('Request body must be an object.', {
      code: 'INVALID_REQUEST_BODY',
      statusCode: 400,
    });
  }

  const body = payload as Record<string, unknown>;
  const model = readOptionalQueryString(body.model);
  const id = readOptionalQueryString(body.id);
  if (!model) {
    throw new AppError('model is required.', {
      code: 'MODEL_NAME_REQUIRED',
      statusCode: 400,
    });
  }
  if (!id) {
    throw new AppError('id is required.', {
      code: 'MODEL_ID_REQUIRED',
      statusCode: 400,
    });
  }
  if (model.length > 80) {
    throw new AppError('model must be 80 characters or fewer.', {
      code: 'MODEL_NAME_TOO_LONG',
      statusCode: 400,
    });
  }
  if (id.length > 200 || /\s/.test(id)) {
    throw new AppError('id must be 200 characters or fewer and cannot contain whitespace.', {
      code: 'INVALID_MODEL_ID',
      statusCode: 400,
    });
  }

  return { model, id };
};

/** Max length for the client-supplied reset-card idempotency key. */
const MAX_RESET_CREDIT_IDEMPOTENCY_KEY = 200;

/**
 * Parses the reset-card redemption body: an idempotency key that names one
 * logical attempt, plus an optional specific credit to redeem.
 */
const parseConsumeCodexResetCreditPayload = (payload: unknown): {
  idempotencyKey: string;
  creditId?: string;
} => {
  if (!payload || typeof payload !== 'object') {
    throw new AppError('Request body must be an object.', {
      code: 'INVALID_REQUEST_BODY',
      statusCode: 400,
    });
  }

  const body = payload as Record<string, unknown>;
  const idempotencyKey = readOptionalQueryString(body.idempotencyKey);
  if (!idempotencyKey || idempotencyKey.length > MAX_RESET_CREDIT_IDEMPOTENCY_KEY) {
    throw new AppError('idempotencyKey is required and must be 200 characters or fewer.', {
      code: 'CODEX_RESET_CREDIT_IDEMPOTENCY_KEY_REQUIRED',
      statusCode: 400,
    });
  }

  const creditId = readOptionalQueryString(body.creditId);
  return creditId ? { idempotencyKey, creditId } : { idempotencyKey };
};

router.get(
  '/:provider/auth/status',
  asyncHandler(async (req: Request, res: Response) => {
    const provider = parseProvider(req.params.provider);
    const status = await providerAuthService.getProviderAuthStatus(provider);
    res.json(createApiSuccessResponse(status));
  }),
);

router.get(
  '/:provider/models',
  asyncHandler(async (req: Request, res: Response) => {
    const provider = parseProvider(req.params.provider);
    const serverId = typeof req.query.serverId === 'string' ? req.query.serverId : undefined;
    if (serverId && (provider !== 'opencode' || !findOpenCodeServerConfig(serverId))) {
      throw new AppError('Selected OpenCode instance is unavailable.', {
        code: 'OPENCODE_SERVER_UNAVAILABLE', statusCode: 400,
      });
    }
    const models = await providerModelsService.getProviderModels(provider, serverId);
    res.json(createApiSuccessResponse({ provider, models }));
  }),
);

router.post(
  '/:provider/models',
  asyncHandler(async (req: Request, res: Response) => {
    const provider = parseProvider(req.params.provider);
    const input = parseCustomProviderModelPayload(req.body);
    const result = await providerModelsService.createCustomModel(provider, input);
    res.status(201).json(createApiSuccessResponse({ provider, ...result }));
  }),
);

router.patch(
  '/:provider/models/:recordId',
  asyncHandler(async (req: Request, res: Response) => {
    const provider = parseProvider(req.params.provider);
    const recordId = parseModelRecordId(req.params.recordId);
    const input = parseCustomProviderModelPayload(req.body);
    const result = await providerModelsService.updateCustomModel(provider, recordId, input);
    res.json(createApiSuccessResponse({ provider, ...result }));
  }),
);

router.delete(
  '/:provider/models/:recordId',
  asyncHandler(async (req: Request, res: Response) => {
    const provider = parseProvider(req.params.provider);
    const recordId = parseModelRecordId(req.params.recordId);
    const result = await providerModelsService.deleteCustomModel(provider, recordId);
    res.json(createApiSuccessResponse({ provider, ...result }));
  }),
);

/**
 * Reports which model one session is using. `requestedModel` lets the client
 * pass the default it would otherwise send, so a session that has not been
 * sent on yet resolves to that instead of the catalog default.
 */
router.get(
  '/:provider/sessions/:sessionId/active-model',
  asyncHandler(async (req: Request, res: Response) => {
    const provider = parseProvider(req.params.provider);
    const sessionId = parseSessionId(req.params.sessionId);
    const requestedModel = readOptionalQueryString(req.query.requestedModel);
    const result = await providerModelsService.resolveSessionModel(provider, {
      sessionId,
      requestedModel,
    });
    res.json(createApiSuccessResponse(result));
  }),
);

router.post(
  '/:provider/sessions/:sessionId/active-model',
  asyncHandler(async (req: Request, res: Response) => {
    const provider = parseProvider(req.params.provider);
    const sessionId = parseSessionId(req.params.sessionId);
    const model = parseSessionModelPayload(req.body);
    const stored = providerModelsService.setSessionModel(provider, sessionId, model);
    // A session row only exists once the gateway has allocated one. Report the
    // selection back either way so the client can hold it until the first send.
    res.json(createApiSuccessResponse(
      stored ?? { provider, sessionId, model, effort: null, source: 'session' as const },
    ));
  }),
);

/** Records the reasoning-effort choice for one app session. */
router.post(
  '/:provider/sessions/:sessionId/active-effort',
  asyncHandler(async (req: Request, res: Response) => {
    const provider = parseProvider(req.params.provider);
    const sessionId = parseSessionId(req.params.sessionId);
    const effort = parseSessionEffortPayload(req.body);
    const stored = providerModelsService.setSessionEffort(provider, sessionId, effort);
    // Mirror active-model behavior for a composer that picked an effort just
    // before the session gateway created its row.
    res.json(createApiSuccessResponse(
      stored ?? { provider, sessionId, effort, source: 'session' as const },
    ));
  }),
);

// ----------------- Skills routes -----------------
router.get(
  '/:provider/skills',
  asyncHandler(async (req: Request, res: Response) => {
    const provider = parseProvider(req.params.provider);
    const workspacePath = readOptionalQueryString(req.query.workspacePath);
    const skills = await providerSkillsService.listProviderSkills(provider, { workspacePath });
    res.json(createApiSuccessResponse({ provider, skills }));
  }),
);

router.post(
  '/:provider/skills',
  asyncHandler(async (req: Request, res: Response) => {
    const provider = parseProvider(req.params.provider);
    const input = parseProviderSkillCreatePayload(req.body);
    const skills = await providerSkillsService.addProviderSkills(provider, input);
    res.json(createApiSuccessResponse({ provider, skills }));
  }),
);

router.delete(
  '/:provider/skills/:directoryName',
  asyncHandler(async (req: Request, res: Response) => {
    const provider = parseProvider(req.params.provider);
    const result = await providerSkillsService.removeProviderSkill(provider, {
      directoryName: readPathParam(req.params.directoryName, 'directoryName'),
    });
    res.json(createApiSuccessResponse(result));
  }),
);

// ----------------- MCP routes -----------------
router.get(
  '/:provider/mcp/servers',
  asyncHandler(async (req: Request, res: Response) => {
    const provider = parseProvider(req.params.provider);
    const workspacePath = readOptionalQueryString(req.query.workspacePath);
    const scope = parseMcpScope(req.query.scope);

    if (scope) {
      const servers = await providerMcpService.listProviderMcpServersForScope(provider, scope, { workspacePath });
      res.json(createApiSuccessResponse({ provider, scope, servers }));
      return;
    }

    const groupedServers = await providerMcpService.listProviderMcpServers(provider, { workspacePath });
    res.json(createApiSuccessResponse({ provider, scopes: groupedServers }));
  }),
);

router.post(
  '/:provider/mcp/servers',
  asyncHandler(async (req: Request, res: Response) => {
    const provider = parseProvider(req.params.provider);
    const payload = parseMcpUpsertPayload(req.body);
    const server = await providerMcpService.upsertProviderMcpServer(provider, payload);
    res.status(201).json(createApiSuccessResponse({ server }));
  }),
);

router.delete(
  '/:provider/mcp/servers/:name',
  asyncHandler(async (req: Request, res: Response) => {
    const provider = parseProvider(req.params.provider);
    const scope = parseMcpScope(req.query.scope);
    const workspacePath = readOptionalQueryString(req.query.workspacePath);
    const result = await providerMcpService.removeProviderMcpServer(provider, {
      name: readPathParam(req.params.name, 'name'),
      scope,
      workspacePath,
    });
    res.json(createApiSuccessResponse(result));
  }),
);

router.post(
  '/mcp/servers/global',
  asyncHandler(async (req: Request, res: Response) => {
    const payload = parseMcpUpsertPayload(req.body);
    if (payload.scope === 'local') {
      throw new AppError('Global MCP add supports only "user" or "project" scopes.', {
        code: 'INVALID_GLOBAL_MCP_SCOPE',
        statusCode: 400,
      });
    }

    const results = await providerMcpService.addMcpServerToAllProviders({
      ...payload,
      scope: payload.scope === 'user' ? 'user' : 'project',
    });
    res.status(201).json(createApiSuccessResponse({ results }));
  }),
);

router.get(
  '/capabilities',
  asyncHandler(async (_req: Request, res: Response) => {
    res.json(createApiSuccessResponse({
      providers: providerCapabilitiesService.listAllProviderCapabilities(),
    }));
  }),
);

router.get(
  '/:provider/capabilities',
  asyncHandler(async (req: Request, res: Response) => {
    const provider = parseProvider(req.params.provider);
    res.json(createApiSuccessResponse(
      providerCapabilitiesService.getProviderCapabilities(provider),
    ));
  }),
);

// ----------------- Session routes -----------------
/** Lists reachable OpenCode instances without exposing their authentication headers. */
router.get('/opencode/servers', asyncHandler(async (_req: Request, res: Response) => {
  res.json(createApiSuccessResponse(await listOpenCodeServers()));
}));

/**
 * Session gateway entry point: allocates the stable app-facing session id for
 * a brand-new chat. The frontend must call this before the first `chat.send`
 * so the session id in the URL, the store, and the websocket all agree from
 * the very first message — there is no client-visible session-id handoff.
 */
router.post(
  '/sessions',
  asyncHandler(async (req: Request, res: Response) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const provider = parseProvider(body.provider);
    const projectPath = typeof body.projectPath === 'string' ? body.projectPath : '';
    const initialMessage = typeof body.initialMessage === 'string' ? body.initialMessage : '';
    const openCodeServerId = typeof body.openCodeServerId === 'string' ? body.openCodeServerId : undefined;
    const result = sessionsService.createAppSession(provider, projectPath, initialMessage, openCodeServerId);
    await broadcastSessionUpserted(result.sessionId).catch((error) => {
      const message = error instanceof Error ? error.message : String(error);
      console.error('[Providers] Failed to broadcast newly created session', {
        sessionId: result.sessionId,
        error: message,
      });
    });
    res.status(201).json(createApiSuccessResponse(result));
  }),
);

router.get(
  '/sessions/running',
  asyncHandler(async (req: Request, res: Response) => {
    const sessionId = typeof req.query.sessionId === 'string' ? req.query.sessionId.trim() : undefined;
    const sessions = (await sessionsService.listRunningSessions(sessionId)).filter((session) => credentialProfilesService.canAccessSession(requireUserId(req), session.sessionId));
    // Unread ids ride along with the activity poll so the agent switcher can
    // dot a background agent that finished while this device was away, without
    // a second request or a provider-filtered project fetch. Runs still in
    // flight are dropped: their transcript is unread while it streams.
    const runningSessionIds = new Set(sessions.map((session) => session.sessionId));
    const unread = sessionReadService.listUnreadSessions(requireUserId(req), runningSessionIds);
    res.json(createApiSuccessResponse({ sessions, unread }));
  }),
);

router.get(
  '/sessions/recent',
  asyncHandler(async (req: Request, res: Response) => {
    const limit = parseBoundedIntegerQuery(req.query.limit, 'limit', 40, 1, 100);
    const offset = parseBoundedIntegerQuery(req.query.offset, 'offset', 0, 0);
    const provider = req.query.provider ? parseProvider(req.query.provider) : undefined;
    const userId = (req as Request & { user?: { id?: number | string } }).user?.id ?? null;
    const page = await sessionsService.listRecentSessions(limit, offset, provider, userId);
    res.json(createApiSuccessResponse(page));
  }),
);

router.get(
  '/sessions/archived',
  asyncHandler(async (req: Request, res: Response) => {
    const userId = (req as Request & { user?: { id?: number | string } }).user?.id ?? null;
    const sessions = sessionsService.listArchivedSessions().filter((session) => credentialProfilesService.canAccessSession(userId, session.sessionId));
    res.json(createApiSuccessResponse({ sessions }));
  }),
);

router.get(
  '/sessions/:sessionId/provider-id',
  asyncHandler(async (req: Request, res: Response) => {
    const sessionId = parseSessionId(req.params.sessionId);
    const providerSessionId = sessionsService.getProviderSessionId(sessionId);
    res.json(createApiSuccessResponse({ sessionId: providerSessionId }));
  }),
);

router.get(
  '/sessions/:sessionId/token-usage',
  asyncHandler(async (req: Request, res: Response) => {
    const sessionId = parseSessionId(req.params.sessionId);
    const result = await providerTokenUsageService.getSessionTokenUsage(sessionId);
    res.json(createApiSuccessResponse(result));
  }),
);

/**
 * Marks one session read for the caller, clearing the sidebar's unread dot on
 * every device. The client sends this when it opens a session and when a run it
 * is watching settles, so a session read while viewed is not reported unread
 * after the next cold start.
 */
router.post(
  '/sessions/:sessionId/read',
  asyncHandler(async (req: Request, res: Response) => {
    const sessionId = parseSessionId(req.params.sessionId);
    sessionReadService.markSessionRead(requireUserId(req), sessionId);
    res.json(createApiSuccessResponse({ sessionId }));
  }),
);

// Read-only size estimate for handing this session off to another agent. Kept
// before the generic `:sessionId` route so its literal path wins.
router.get(
  '/sessions/:sessionId/handoff-preview',
  asyncHandler(async (req: Request, res: Response) => {
    const sessionId = parseSessionId(req.params.sessionId);
    const provider = parseProvider(req.query.provider);
    const result = await sessionsService.previewHandoff(sessionId, provider, sharedProjectRecords);
    res.json(createApiSuccessResponse(result));
  }),
);

// Must stay registered after the static and session-specific routes so their
// literals never match the generic `:sessionId` parameter.
router.get(
  '/sessions/:sessionId',
  asyncHandler(async (req: Request, res: Response) => {
    const sessionId = parseSessionId(req.params.sessionId);
    const provider = req.query.provider === undefined ? undefined : parseProvider(req.query.provider);
    const result = sessionsService.getSessionDetailsById(sessionId, provider);
    res.json(createApiSuccessResponse(result));
  }),
);

// Batch deletion is a POST rather than a DELETE because the selected ids
// travel in the body; archive and force semantics match the single-session
// DELETE below.
router.post(
  '/sessions/batch-delete',
  asyncHandler(async (req: Request, res: Response) => {
    const { sessionIds, force } = parseSessionBatchDeletePayload(req.body);
    const result = await sessionsService.deleteOrArchiveSessionsByIds(sessionIds, {
      force,
      deletedFromDisk: force,
    });
    res.json(createApiSuccessResponse(result));
  }),
);

router.delete(
  '/sessions/:sessionId',
  asyncHandler(async (req: Request, res: Response) => {
    const sessionId = parseSessionId(req.params.sessionId);
    const force = parseOptionalBooleanQuery(req.query.force, 'force') ?? false;
    const deletedFromDisk = parseOptionalBooleanQuery(req.query.deletedFromDisk, 'deletedFromDisk') ?? force;
    const result = await sessionsService.deleteOrArchiveSessionById(sessionId, {
      force,
      deletedFromDisk,
    });
    res.json(createApiSuccessResponse(result));
  }),
);

router.post(
  '/sessions/:sessionId/restore',
  asyncHandler(async (req: Request, res: Response) => {
    const sessionId = parseSessionId(req.params.sessionId);
    const result = sessionsService.restoreSessionById(sessionId);
    res.json(createApiSuccessResponse(result));
  }),
);

router.post(
  '/sessions/:sessionId/fork',
  asyncHandler(async (req: Request, res: Response) => {
    const sessionId = parseSessionId(req.params.sessionId);
    const result = await sessionsService.forkSessionById(sessionId, parseSessionForkPayload(req.body));
    res.status(201).json(createApiSuccessResponse(result));
  }),
);

// Hands the conversation off to a different agent in a new session, carrying
// the transcript over as context for that agent's first run.
router.post(
  '/sessions/:sessionId/handoff',
  asyncHandler(async (req: Request, res: Response) => {
    const sessionId = parseSessionId(req.params.sessionId);
    const result = await sessionsService.handoffSessionById(
      sessionId,
      { ...parseSessionHandoffPayload(req.body), sharedRecords: sharedProjectRecords },
      providerRuntimeService,
    );
    res.status(201).json(createApiSuccessResponse(result));
  }),
);

router.put(
  '/sessions/:sessionId',
  asyncHandler(async (req: Request, res: Response) => {
    const sessionId = parseSessionId(req.params.sessionId);
    const summary = parseSessionRenameSummary(req.body);
    const result = await sessionsService.renameSessionById(sessionId, summary);
    res.json(createApiSuccessResponse(result));
  }),
);

router.get(
  '/sessions/:sessionId/messages',
  asyncHandler(async (req: Request, res: Response) => {
    const sessionId = parseSessionId(req.params.sessionId);
    const limit = parseBoundedIntegerQuery(req.query.limit, 'limit', null, 0);
    const offset = parseBoundedIntegerQuery(req.query.offset, 'offset', 0, 0);

    const result = await sessionsService.fetchHistory(sessionId, {
      limit,
      offset,
    });
    res.json(createApiSuccessResponse(result));
  }),
);

router.get('/search/sessions', asyncHandler(async (req: Request, res: Response) => {
  const query = parseSessionSearchQuery(req.query.q);
  const limit = parseSessionSearchLimit(req.query.limit);

  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });

  let closed = false;
  const abortController = new AbortController();
  req.on('close', () => {
    closed = true;
    abortController.abort();
  });

  try {
    await sessionConversationsSearchService.search({
      query,
      limit,
      signal: abortController.signal,
      onTitleResults: (titleResults) => {
        if (!closed) {
          const userId = (req as Request & { user?: { id?: number | string } }).user?.id ?? null;
          const visibleTitles = titleResults.filter((session) => credentialProfilesService.canAccessSession(userId, session.sessionId));
          res.write(`event: title-results\ndata: ${JSON.stringify({ titleResults: visibleTitles })}\n\n`);
        }
      },
      onProgress: ({ projectResult, totalMatches, scannedProjects, totalProjects }) => {
        if (closed) {
          return;
        }

        if (projectResult) {
          res.write(`event: result\ndata: ${JSON.stringify({ projectResult, totalMatches, scannedProjects, totalProjects })}\n\n`);
          return;
        }

        res.write(`event: progress\ndata: ${JSON.stringify({ totalMatches, scannedProjects, totalProjects })}\n\n`);
      },
    });

    if (!closed) {
      res.write('event: done\ndata: {}\n\n');
    }
  } catch (error) {
    console.error('Error searching conversations:', error);
    if (!closed) {
      res.write(`event: error\ndata: ${JSON.stringify({ error: 'Search failed' })}\n\n`);
    }
  } finally {
    if (!closed) {
      res.end();
    }
  }
}));

export default router;
