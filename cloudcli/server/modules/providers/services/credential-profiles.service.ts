import { spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { chmod, mkdir } from 'node:fs/promises';
import path from 'node:path';

import { chatRunsDb, credentialProfilesDb, getDatabasePath, sessionsDb } from '@/modules/database/index.js';
import { OpenCodeProviderModels, OPENCODE_PREDEFINED_MODELS } from '@/modules/providers/list/opencode/opencode-models.provider.js';
import { decryptStoredProviderSecret, encryptStoredProviderSecret } from '@/modules/providers/services/provider-credentials.service.js';
import type { CredentialProfile, CredentialProfileInput, CredentialProfileKind, CredentialProfilePreset, CredentialProfileQuota, CredentialProfileStoredRecord, CredentialProfileVerification, OpenCodeServerConfig, ProviderModelsDefinition } from '@/shared/types.js';
import { AppError, readObjectRecord, registerCredentialRuntimeServer, unregisterCredentialRuntimeServer } from '@/shared/utils.js';

type PrivateProfile = Omit<CredentialProfile, 'credentialId' | 'createdAt' | 'maskedKey' | 'configured' | 'verification'> & { apiKey: string; verification?: CredentialProfileVerification };
type ProfileRuntime = { process: ChildProcess; config: OpenCodeServerConfig; fingerprint: string };
const runtimes = new Map<string, ProfileRuntime>();
const startingRuntimes = new Map<string, Promise<ProfileRuntime>>();
const ownedProcesses = new Set<ChildProcess>();
const KINDS: CredentialProfileKind[] = ['opencode-go', 'opencode-zen', 'deepseek', 'glm', 'openai-compatible'];
const MODEL_ID = /^[^\s\x00-\x1f\x7f]{1,200}$/;

function nativeModels(prefix: string, fallback: string[]): string[] {
  const models = OPENCODE_PREDEFINED_MODELS.OPTIONS.filter((item) => item.value.startsWith(`${prefix}/`)).map((item) => item.value.slice(prefix.length + 1));
  return models.length ? models : fallback;
}

const PRESETS: CredentialProfilePreset[] = [
  { id: 'opencode-go', kind: 'opencode-go', plan: null, name: 'OpenCode Go', baseUrl: 'https://opencode.ai/zen/go/v1', models: nativeModels('opencode-go', ['glm-5']), defaultModel: nativeModels('opencode-go', ['glm-5'])[0] },
  { id: 'opencode-zen', kind: 'opencode-zen', plan: null, name: 'OpenCode Zen', baseUrl: 'https://opencode.ai/zen/v1', models: nativeModels('opencode', ['gpt-5.4']), defaultModel: nativeModels('opencode', ['gpt-5.4'])[0] },
  { id: 'deepseek', kind: 'deepseek', plan: null, name: 'DeepSeek API', baseUrl: 'https://api.deepseek.com/v1', models: ['deepseek-chat', 'deepseek-reasoner'], defaultModel: 'deepseek-chat' },
  ...(['cn', 'global'] as const).flatMap((region) => (['api', 'coding-lite', 'coding-pro', 'coding-max'] as const).map((tier) => ({
    id: `glm-${region}-${tier}`, kind: 'glm' as const, plan: `${region}-${tier}`,
    name: `GLM ${region === 'cn' ? '国内' : '国际'} ${tier === 'api' ? '按量 API' : `Coding ${tier.slice(7).toUpperCase()}`}`,
    baseUrl: `${region === 'cn' ? 'https://open.bigmodel.cn' : 'https://api.z.ai'}/api/${tier === 'api' ? '' : 'coding/'}paas/v4`,
    models: ['glm-4.7', 'glm-5', 'glm-4.5-air'], defaultModel: 'glm-4.7',
  }))),
  { id: 'openai-compatible', kind: 'openai-compatible', plan: null, name: 'OpenAI 兼容 API', baseUrl: 'https://api.openai.com/v1', models: ['gpt-4.1'], defaultModel: 'gpt-4.1' },
];

function requireRecord(userId: number, credentialId: string): CredentialProfileStoredRecord {
  const record = credentialProfilesDb.get(userId, credentialId);
  if (!record) throw new AppError('API 配置不存在或已删除，请重新选择。', { code: 'CREDENTIAL_PROFILE_NOT_FOUND', statusCode: 404 });
  return record;
}

function readPrivate(record: CredentialProfileStoredRecord): PrivateProfile {
  try {
    const profile = JSON.parse(decryptStoredProviderSecret(record.ciphertext)) as PrivateProfile;
    if (!KINDS.includes(profile.kind) || typeof profile.apiKey !== 'string' || !profile.apiKey) throw new Error('Invalid stored profile.');
    return profile;
  } catch {
    throw new AppError('API 配置无法解密，请重新保存密钥。', { code: 'CREDENTIAL_PROFILE_UNREADABLE', statusCode: 409 });
  }
}

function publicProfile(record: CredentialProfileStoredRecord): CredentialProfile {
  const { apiKey, verification, ...metadata } = readPrivate(record);
  return { ...metadata, credentialId: record.credentialId, createdAt: record.createdAt, maskedKey: apiKey.length > 4 ? `••••${apiKey.slice(-4)}` : '••••', configured: true,
    // Older encrypted profiles predate verification; report them as not yet checked instead of failing.
    verification: verification ?? { status: 'unknown', message: null, checkedAt: null } };
}

function normalizeBaseUrl(value: string): string {
  let url: URL;
  try { url = new URL(value); } catch { throw new AppError('请输入有效的 API 地址。', { code: 'INVALID_CREDENTIAL_BASE_URL', statusCode: 400 }); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw new AppError('API 地址仅支持 HTTP/HTTPS，不能包含账号、密码或查询参数。', { code: 'INVALID_CREDENTIAL_BASE_URL', statusCode: 400 });
  // Bare OpenAI-compatible hosts normally expose /v1; explicit paths are preserved.
  if (url.pathname === '/') url.pathname = '/v1';
  return url.toString().replace(/\/$/, '');
}

function normalizeInput(input: Partial<CredentialProfileInput>, previous?: PrivateProfile): PrivateProfile {
  const kind = input.kind ?? previous?.kind;
  if (!kind || !KINDS.includes(kind)) throw new AppError('请选择支持的 API 类型。', { code: 'INVALID_CREDENTIAL_KIND', statusCode: 400 });
  const plan = input.plan !== undefined ? input.plan : (previous?.kind === kind ? previous.plan : kind === 'glm' ? 'cn-api' : null);
  const preset = PRESETS.find((item) => item.kind === kind && item.plan === plan);
  if (!preset) throw new AppError('请选择有效的服务商套餐。', { code: 'INVALID_CREDENTIAL_PLAN', statusCode: 400 });
  const changedService = previous && (previous.kind !== kind || previous.plan !== plan);
  const name = (input.name ?? previous?.name ?? '').trim();
  if (!name || name.length > 80) throw new AppError('API 配置名称需要 1–80 个字符。', { code: 'INVALID_CREDENTIAL_NAME', statusCode: 400 });
  const apiKey = input.apiKey?.trim() || previous?.apiKey;
  if (!apiKey || apiKey.length > 8192 || /[\r\n\x00]/.test(apiKey)) throw new AppError('请输入有效的 API Key。', { code: 'INVALID_CREDENTIAL_KEY', statusCode: 400 });
  const models = [...new Set(input.models ?? (changedService ? preset.models : previous?.models ?? preset.models))];
  if (!models.length || models.length > 200 || models.some((model) => typeof model !== 'string' || !MODEL_ID.test(model) || model.startsWith(`${providerId(kind)}/`))) throw new AppError('请填写 1–200 个裸模型 ID，不能包含执行器前缀。', { code: 'INVALID_CREDENTIAL_MODELS', statusCode: 400 });
  const defaultModel = input.defaultModel?.trim() || (changedService ? preset.defaultModel : previous?.defaultModel ?? preset.defaultModel);
  if (!models.includes(defaultModel)) throw new AppError('默认模型需要包含在模型列表中。', { code: 'INVALID_CREDENTIAL_DEFAULT_MODEL', statusCode: 400 });
  return { name, kind, plan, baseUrl: normalizeBaseUrl(input.baseUrl ?? (changedService ? preset.baseUrl : previous?.baseUrl ?? preset.baseUrl)), models, defaultModel, apiKey, updatedAt: new Date().toISOString(),
    // Editing metadata resets the check; only an explicit verify performs network I/O.
    verification: { status: 'unknown', message: null, checkedAt: null } };
}

function providerId(kind: CredentialProfileKind): string {
  return kind === 'opencode-zen' ? 'opencode' : kind === 'opencode-go' ? 'opencode-go' : 'agentremote-api';
}

/** OpenAI-compatible custom models lack SDK metadata; advertise only known image model families. */
function hasKnownImageInput(model: string): boolean {
  const id = model.toLowerCase();
  return /^gpt-(?:4o(?:-|$)|4\.1(?:-|$)|5(?:\.\d+)?(?:-(?:mini|nano|pro))?$)/.test(id)
    || /^claude-(?:3(?:-|\.|$)|(?:sonnet|opus|haiku)-4(?:-|\.|$))/.test(id)
    || /^gemini-[123](?:\.|-)/.test(id)
    || /^qwen.*(?:-vl|vl-)/.test(id)
    || /^glm-\d(?:\.\d+)?v(?:-|$)/.test(id);
}

/**
 * Collects model identifiers from the tolerant provider payload shapes returned
 * by OpenAI-compatible `/models` endpoints: `{data:[{id}]}`, `{data:{models:[…]}}`,
 * `{models:[{id}|string]}`, or a bare array of strings/objects. Unknown shapes
 * yield an empty list so callers can report an unparseable catalog.
 */
function readModelList(payload: unknown): string[] {
  const record = readObjectRecord(payload);
  const nested = readObjectRecord(record?.data);
  const candidates: unknown[] = Array.isArray(payload)
    ? payload
    : Array.isArray(record?.data)
      ? record.data
      : Array.isArray(nested?.models)
        ? nested.models
        : Array.isArray(record?.models)
          ? record.models
          : [];
  const ids = candidates.flatMap((entry) => {
    if (typeof entry === 'string') return entry.trim() ? [entry.trim()] : [];
    const model = readObjectRecord(entry);
    // OpenAI-compatible lists use `id`; Codex/Responses-style lists use `slug`.
    const id = typeof model?.id === 'string' ? model.id : typeof model?.slug === 'string' ? model.slug : '';
    return id.trim() ? [id.trim()] : [];
  });
  return [...new Set(ids)];
}

/**
 * Queries one real models URL with the caller's key. The key is only ever placed
 * in the Authorization header and never logged or returned. Throws a coded
 * `AppError` so callers can either surface a precise message (discovery) or map
 * it onto a profile verification result (verify).
 */
async function fetchModelsAt(url: string, apiKey: string): Promise<string[]> {
  let response: Response;
  try {
    response = await fetch(url, {
      headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' },
      signal: AbortSignal.timeout(12_000),
    });
  } catch {
    throw new AppError('无法连接到 API 地址，请检查地址或网络。', { code: 'CREDENTIAL_UNREACHABLE', statusCode: 504 });
  }
  if (response.status === 401) throw new AppError('（401）API Key 无效或已过期。', { code: 'CREDENTIAL_KEY_REJECTED', statusCode: 502 });
  if (response.status === 403) throw new AppError('（403）API Key 无权访问模型列表。', { code: 'CREDENTIAL_KEY_FORBIDDEN', statusCode: 502 });
  if (!response.ok) throw new AppError(`（${response.status}）无法获取模型列表，请检查服务商地址。`, { code: 'CREDENTIAL_MODELS_FAILED', statusCode: 502 });
  const models = await response.json().then(readModelList).catch(() => null);
  if (!models?.length) throw new AppError('未从该地址获取到模型列表，请确认 API 地址正确。', { code: 'CREDENTIAL_MODELS_EMPTY', statusCode: 502 });
  return models;
}

/** OpenAI-compatible gateways serve their catalog at `<baseUrl>/models`. */
function fetchProviderModels(baseUrl: string, apiKey: string): Promise<string[]> {
  return fetchModelsAt(`${baseUrl.replace(/\/$/, '')}/models`, apiKey);
}

/**
 * Lists a provider's real models for discovery and the role model picker.
 *
 * GLM publishes its Coding-Plan catalog through the Responses endpoint, not the
 * chat base, so the documented GLM routes are probed in order; every other
 * gateway uses the OpenAI-compatible `<baseUrl>/models`.
 */
async function fetchLiveModels(kind: CredentialProfileKind, baseUrl: string, apiKey: string): Promise<string[]> {
  if (kind !== 'glm') return fetchProviderModels(baseUrl, apiKey);
  let origin: string;
  try { origin = new URL(baseUrl).origin; } catch { throw new AppError('请输入有效的 API 地址。', { code: 'INVALID_CREDENTIAL_BASE_URL', statusCode: 400 }); }
  const normalized = baseUrl.replace(/\/$/, '');
  const candidates = [...new Set([`${normalized}/models`, `${origin}/api/v1/models`, `${origin}/api/paas/v4/models`])];
  let lastError: unknown = null;
  for (const url of candidates) {
    try {
      const models = await fetchModelsAt(url, apiKey);
      if (models.length) return models;
    } catch (error) { lastError = error; }
  }
  if (lastError) throw lastError;
  return [];
}

/** Maps a failed catalog refresh to the recorded verification message for that failure class. */
function verificationFailureMessage(error: unknown): string {
  const code = error instanceof AppError ? error.code : '';
  if (code === 'CREDENTIAL_KEY_REJECTED') return '（401）API Key 无效或已过期。';
  if (code === 'CREDENTIAL_KEY_FORBIDDEN') return '（403）API Key 无权访问模型列表。';
  if (code === 'CREDENTIAL_UNREACHABLE') return '无法连接到 API 地址，请检查地址或网络。';
  return '无法从该地址获取模型列表，请检查 API 地址。';
}

/**
 * Reads DeepSeek's account balance for an official API key.
 *
 * DeepSeek exposes a monetary balance instead of usage windows, so the caller
 * renders the amount directly. A key configured for a custom endpoint is never
 * sent to the official host. Used only by `credentialProfilesService.quota`.
 */
async function readDeepSeekBalance(apiKey: string): Promise<CredentialProfileQuota> {
  let response: Response;
  try {
    response = await fetch('https://api.deepseek.com/user/balance', {
      headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' },
      signal: AbortSignal.timeout(8_000),
    });
  } catch {
    return { status: 'unavailable', windows: [], reason: '无法连接到 DeepSeek。' };
  }
  if (response.status === 401) return { status: 'unauthorized', windows: [], reason: '（401）API Key 无效或已过期。' };
  if (!response.ok) return { status: 'unavailable', windows: [], reason: `（${response.status}）无法读取余额。` };
  const info = (await response.json().catch(() => null) as { balance_infos?: Array<{ currency?: unknown; total_balance?: unknown }> } | null)?.balance_infos?.[0];
  if (!info || typeof info.total_balance !== 'string') return { status: 'unavailable', windows: [], reason: 'DeepSeek 未返回余额信息。' };
  return { status: 'available', windows: [], balance: { currency: String(info.currency ?? 'CNY'), total: info.total_balance } };
}

/** Official GLM quota hosts keyed by hostname; a key is only sent when its profile targets one of these. */
const ZHIPU_QUOTA_BASE_BY_HOST: Record<string, string> = {
  'open.bigmodel.cn': 'https://open.bigmodel.cn',
  'api.z.ai': 'https://api.z.ai',
};

/**
 * Reads Zhipu GLM's Coding Plan quota for an official API key.
 *
 * Zhipu's mainland site (`open.bigmodel.cn`) and international site (`api.z.ai`)
 * share one quota path and JSON shape. The request sends the raw key in
 * `Authorization` with NO `Bearer` prefix (unlike inference), and the response's
 * `data.limits[]` carries `TOKENS_LIMIT`/`CREDIT_LIMIT` entries where `unit: 3`
 * is the rolling 5-hour window and `unit: 6` the weekly window, each with a used
 * `percentage` and a `nextResetTime` in milliseconds. A key configured for a
 * custom host is never sent to the official quota service. Used only by
 * `credentialProfilesService.quota`.
 */
async function readZhipuQuota(baseUrl: string, apiKey: string): Promise<CredentialProfileQuota> {
  let host = '';
  try { host = new URL(baseUrl).hostname; } catch { host = ''; }
  const base = ZHIPU_QUOTA_BASE_BY_HOST[host];
  if (!base) return { status: 'unavailable', windows: [], reason: '自定义地址不查询 GLM 官方额度。' };
  let response: Response;
  try {
    response = await fetch(`${base}/api/monitor/usage/quota/limit`, {
      headers: { Authorization: apiKey, 'Content-Type': 'application/json', 'Accept-Language': 'en-US,en' },
      signal: AbortSignal.timeout(10_000),
    });
  } catch {
    return { status: 'unavailable', windows: [], reason: '无法连接到 GLM 额度接口。' };
  }
  if (response.status === 401 || response.status === 403) return { status: 'unauthorized', windows: [], reason: '（401）API Key 无效或已过期。' };
  if (!response.ok) return { status: 'unavailable', windows: [], reason: `（${response.status}）无法读取 GLM 额度。` };
  const body = await response.json().catch(() => null) as { success?: boolean; msg?: string; data?: { limits?: Array<Record<string, unknown>> } } | null;
  if (!body || body.success === false) return { status: 'unavailable', windows: [], reason: body?.msg ? `GLM 返回错误：${body.msg}` : 'GLM 未返回额度数据。' };
  const windows: CredentialProfileQuota['windows'] = [];
  for (const limit of body.data?.limits ?? []) {
    const type = typeof limit.type === 'string' ? limit.type.toUpperCase() : '';
    if (type !== 'TOKENS_LIMIT' && type !== 'CREDIT_LIMIT') continue;
    // `unit` is the explicit window marker: 3 = 5-hour rolling, 6 = weekly.
    const id = limit.unit === 3 ? 'rolling' as const : limit.unit === 6 ? 'weekly' as const : null;
    const usedPercent = typeof limit.percentage === 'number' ? limit.percentage : null;
    if (!id || usedPercent === null || windows.some((entry) => entry.id === id)) continue;
    windows.push({ id, usedPercent, resetsAt: typeof limit.nextResetTime === 'number' ? Math.floor(limit.nextResetTime / 1000) : null });
  }
  if (!windows.length) return { status: 'unavailable', windows: [], reason: 'GLM 未返回额度窗口（可能不是 Coding 套餐）。' };
  return { status: 'available', windows };
}

function runtimeId(id: string): string { return `credential:${id}`; }

function stopRuntime(id: string): void {
  const runtime = runtimes.get(id);
  if (!runtime) return;
  unregisterCredentialRuntimeServer(runtime.config.id!);
  runtime.process.kill('SIGTERM');
  runtimes.delete(id);
}

async function requireIdle(id: string): Promise<void> {
  if (startingRuntimes.has(id)) throw new AppError('API 配置正在启动，请稍后修改。', { code: 'CREDENTIAL_PROFILE_BUSY', statusCode: 409 });
  const serverId = runtimeId(id);
  const running = chatRunsDb.listInterrupted().some((row) => {
    try { return (JSON.parse(row.options) as { openCodeServerId?: string; credentialId?: string }).openCodeServerId === serverId || (JSON.parse(row.options) as { credentialId?: string }).credentialId === id; } catch { return false; }
  });
  if (running) throw new AppError('此 API 配置仍有任务执行中，请先停止任务再修改。', { code: 'CREDENTIAL_PROFILE_BUSY', statusCode: 409 });
  const runtime = runtimes.get(id);
  if (!runtime) return;
  try {
    const response = await fetch(new URL('/session/status', runtime.config.url), { headers: runtime.config.headers, signal: AbortSignal.timeout(3000) });
    if (!response.ok) throw new Error('Status unavailable');
    const statuses = await response.json() as Record<string, { type?: string }>;
    if (Object.values(statuses).some((state) => state.type && state.type !== 'idle')) throw new AppError('此 API 配置仍有任务执行中，请先停止任务再修改。', { code: 'CREDENTIAL_PROFILE_BUSY', statusCode: 409 });
  } catch (error) {
    if (error instanceof AppError) throw error;
    throw new AppError('无法确认 API 执行状态，请稍后再修改。', { code: 'CREDENTIAL_RUNTIME_UNAVAILABLE', statusCode: 409 });
  }
}

async function startRuntime(record: CredentialProfileStoredRecord): Promise<ProfileRuntime> {
  const profile = readPrivate(record);
  // The fingerprint covers only execution-relevant fields, so recording a
  // verification result (which rewrites the ciphertext) never restarts a
  // running runtime or fails a resume with CREDENTIAL_PROFILE_BUSY.
  const fingerprint = createHash('sha256').update(JSON.stringify({ name: profile.name, kind: profile.kind, plan: profile.plan, baseUrl: profile.baseUrl, models: profile.models, defaultModel: profile.defaultModel, apiKey: profile.apiKey })).digest('hex');
  const existing = runtimes.get(record.credentialId);
  if (existing?.fingerprint === fingerprint && existing.process.exitCode === null && !existing.process.killed) return existing;
  if (existing) { await requireIdle(record.credentialId); stopRuntime(record.credentialId); }
  const databaseId = createHash('sha256').update(getDatabasePath()).digest('hex').slice(0, 12);
  const directory = path.join(path.dirname(getDatabasePath()), `credential-runtimes-${databaseId}`, `user-${record.userId}`, record.credentialId);
  for (const leaf of ['', 'config', 'data', 'state', 'cache']) {
    const target = path.join(directory, leaf);
    await mkdir(target, { recursive: true, mode: 0o700 });
    await chmod(target, 0o700);
  }
  const id = providerId(profile.kind);
  const config = {
    enabled_providers: [id], model: `${id}/${profile.defaultModel}`, small_model: `${id}/${profile.defaultModel}`,
    autoupdate: false, share: 'disabled', plugin: [], permission: { '*': 'ask' },
    provider: { [id]: { name: profile.name, ...(id === 'agentremote-api' ? { npm: '@ai-sdk/openai-compatible' } : {}),
      options: { apiKey: profile.apiKey, baseURL: profile.baseUrl }, whitelist: profile.models,
      // Native gateways retain their provider-specific SDK and reasoning metadata.
      models: Object.fromEntries(profile.models.map((model) => [model, id === 'agentremote-api'
        ? { name: model, tool_call: true, attachment: hasKnownImageInput(model), modalities: { input: hasKnownImageInput(model) ? ['text', 'image'] : ['text'], output: ['text'] }, limit: { context: 65536, output: 8192 } }
        : { name: model }])),
    } },
  };
  const password = randomBytes(32).toString('hex');
  const environment: NodeJS.ProcessEnv = {};
  // Only operational host variables are inherited; other agents' credentials never reach this runtime.
  for (const name of ['PATH', 'HOME', 'USER', 'LANG', 'LC_ALL', 'TMPDIR', 'TMP', 'TEMP', 'SystemRoot', 'WINDIR', 'PATHEXT', 'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY', 'NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE', 'SSL_CERT_DIR']) {
    if (process.env[name] !== undefined) environment[name] = process.env[name];
  }
  Object.assign(environment, { XDG_CONFIG_HOME: path.join(directory, 'config'), XDG_DATA_HOME: path.join(directory, 'data'), XDG_STATE_HOME: path.join(directory, 'state'), XDG_CACHE_HOME: path.join(directory, 'cache'),
    OPENCODE_CONFIG_CONTENT: JSON.stringify(config), OPENCODE_DISABLE_PROJECT_CONFIG: '1', OPENCODE_SERVER_USERNAME: 'opencode', OPENCODE_SERVER_PASSWORD: password, OPENCODE_AGENTREMOTE_CREDENTIAL_RUNTIME: '1' });
  const child = spawn(process.env.AGENTREMOTE_OPENCODE_BIN || 'opencode', ['serve', '--pure', '--hostname=127.0.0.1', '--port=0'], { cwd: directory, env: environment, stdio: ['ignore', 'pipe', 'pipe'] });
  ownedProcesses.add(child);
  child.once('exit', () => { ownedProcesses.delete(child); });
  child.once('error', () => { ownedProcesses.delete(child); });
  // Do not forward child logs: gateways may echo their own configuration or request headers.
  child.stderr?.resume();
  let url: string;
  try {
    url = await new Promise<string>((resolve, reject) => {
      let output = '';
      const timer = setTimeout(() => { child.kill('SIGTERM'); reject(new AppError('API 执行器启动超时，请检查 OpenCode 安装。', { code: 'CREDENTIAL_RUNTIME_START_FAILED', statusCode: 503 })); }, 20000);
      const fail = () => { clearTimeout(timer); reject(new AppError('API 执行器无法启动，请检查 OpenCode 安装和模型配置。', { code: 'CREDENTIAL_RUNTIME_START_FAILED', statusCode: 503 })); };
      child.once('error', fail);
      child.once('exit', fail);
      child.stdout?.on('data', (chunk: Buffer) => {
        output = (output + chunk.toString()).slice(-4096);
        const match = output.match(/opencode server listening on (http:\/\/127\.0\.0\.1:\d+)/);
        if (!match) return;
        clearTimeout(timer);
        child.removeListener('error', fail);
        child.removeListener('exit', fail);
        resolve(match[1]);
      });
    });
  } catch (error) { child.kill('SIGTERM'); throw error; }
  const runtime: ProfileRuntime = { process: child, fingerprint, config: { id: runtimeId(record.credentialId), url, label: profile.name, credentialId: record.credentialId, credentialOwnerId: record.userId,
    desktopDataHome: path.join(directory, 'data'), headers: { Authorization: `Basic ${Buffer.from(`opencode:${password}`).toString('base64')}` } } };
  runtimes.set(record.credentialId, runtime);
  registerCredentialRuntimeServer(runtime.config);
  child.on('exit', () => { if (runtimes.get(record.credentialId) === runtime) { runtimes.delete(record.credentialId); unregisterCredentialRuntimeServer(runtime.config.id!); } });
  child.on('error', () => { /* Startup errors are handled above; never log environment-bearing errors. */ });
  return runtime;
}

async function ensureRuntime(record: CredentialProfileStoredRecord): Promise<ProfileRuntime> {
  const pending = startingRuntimes.get(record.credentialId);
  if (pending) return pending;
  const promise = startRuntime(record);
  startingRuntimes.set(record.credentialId, promise);
  try { return await promise; } finally { startingRuntimes.delete(record.credentialId); }
}

/** Tasks and provider session preparation resolve a user key to a private OpenCode instance and model. */
export async function resolveCredentialRuntime(userId: number | string, credentialId: string, options: { cwd?: string; model?: string } = {}): Promise<{ openCodeServerId: string; model: string }> {
  const ownerId = Number(userId);
  if (!Number.isInteger(ownerId) || ownerId <= 0) throw new AppError('使用 API 配置需要登录。', { code: 'AUTH_REQUIRED', statusCode: 401 });
  const record = requireRecord(ownerId, credentialId);
  const profile = readPrivate(record);
  const id = providerId(profile.kind);
  const raw = options.model?.trim() || profile.defaultModel;
  const model = raw.startsWith(`${id}/`) ? raw.slice(id.length + 1) : raw;
  if (!profile.models.includes(model)) throw new AppError('API 配置中没有此模型，请修改配置或选择可用模型。', { code: 'CREDENTIAL_MODEL_UNAVAILABLE', statusCode: 409 });
  const runtime = await ensureRuntime(record);
  return { openCodeServerId: runtime.config.id!, model: `${id}/${model}` };
}

/** Providers routes manage metadata; Tasks uses get for synchronous ownership validation. */
export const credentialProfilesService = {
  /** Notifications target the private profile owner, including when an old key has been deleted. */
  getPrivateSessionOwnerId(sessionId: string): number | null {
    const session = sessionsDb.getSessionById(sessionId) ?? sessionsDb.getSessionByProviderSessionId(sessionId, 'opencode');
    const serverId = session?.open_code_server_id;
    return serverId?.startsWith('credential:') ? credentialProfilesDb.owner(serverId.slice('credential:'.length)) : null;
  },
  /** WebSocket, Projects and Providers filter private history and approvals without changing legacy sharing. */
  canAccessSession(userId: number | string | null | undefined, sessionId: string): boolean {
    return credentialProfilesDb.canAccessSession(userId, sessionId);
  },
  /** Providers routes and task operations reject another owner's private execution session. */
  assertSessionAccess(userId: number | string | null | undefined, sessionId: string): void {
    if (!this.canAccessSession(userId, sessionId)) throw new AppError('无权访问此 API 配置的会话。', { code: 'CREDENTIAL_SESSION_FORBIDDEN', statusCode: 403 });
  },
  /** Instance ids are stable but never grant authority to use another user's key. */
  assertInstanceAccess(userId: number | string | null | undefined, serverId: string): void {
    if (!serverId.startsWith('credential:')) return;
    const ownerId = credentialProfilesDb.owner(serverId.slice('credential:'.length));
    if (ownerId === null || Number(userId) !== ownerId) throw new AppError('无权使用此 API 配置。', { code: 'CREDENTIAL_INSTANCE_FORBIDDEN', statusCode: 403 });
  },
  /** WebSocket checks request-only approval frames against private sessions before dispatching decisions. */
  getPrivateSessionIds(): string[] {
    return sessionsDb.getAllSessions().filter((session) => session.open_code_server_id?.startsWith('credential:')).map((session) => session.session_id);
  },
  presets(): CredentialProfilePreset[] { return structuredClone(PRESETS); },
  list(userId: number): CredentialProfile[] { return credentialProfilesDb.list(userId).map(publicProfile); },
  get(userId: number, credentialId: string): CredentialProfile { return publicProfile(requireRecord(userId, credentialId)); },
  /** Runtime errors can contain upstream request details; raw configured keys are stripped before streaming/logging. */
  sanitizeRuntimeError(userId: number | string | null | undefined, credentialId: string, message: string): string {
    const record = credentialProfilesDb.get(Number(userId), credentialId);
    if (!record) return 'API 配置不存在或已删除，请重新选择。';
    const key = readPrivate(record).apiKey;
    return message.split(key).join('[API Key 已隐藏]').replace(/Bearer\s+[^\s"'<>]+/gi, 'Bearer [已隐藏]');
  },
  create(userId: number, input: CredentialProfileInput): CredentialProfile {
    const profile = normalizeInput(input);
    return publicProfile(credentialProfilesDb.create(userId, profile.name, encryptStoredProviderSecret(JSON.stringify(profile))));
  },
  async update(userId: number, credentialId: string, input: Partial<CredentialProfileInput>): Promise<CredentialProfile> {
    const record = requireRecord(userId, credentialId);
    const profile = normalizeInput(input, readPrivate(record));
    await requireIdle(credentialId);
    stopRuntime(credentialId);
    credentialProfilesDb.update(userId, credentialId, profile.name, encryptStoredProviderSecret(JSON.stringify(profile)));
    return this.get(userId, credentialId);
  },
  async delete(userId: number, credentialId: string): Promise<void> {
    requireRecord(userId, credentialId);
    await requireIdle(credentialId);
    stopRuntime(credentialId);
    credentialProfilesDb.delete(userId, credentialId);
  },
  /**
   * Returns the models a saved profile can run.
   *
   * `refresh` asks the provider for its real catalog instead of only the models
   * saved on the profile, which is what the role's model picker uses so users see
   * every model their key can access. A successful refresh is merged back into
   * the profile so the execution runtime accepts the newly listed models; if the
   * provider cannot be reached the saved catalog is returned unchanged.
   */
  async models(userId: number, credentialId: string, options: { refresh?: boolean } = {}): Promise<ProviderModelsDefinition> {
    const record = requireRecord(userId, credentialId);
    const profile = readPrivate(record);
    const prefix = providerId(profile.kind);
    const nativeCatalog = async (): Promise<ProviderModelsDefinition> => {
      const target = await resolveCredentialRuntime(userId, credentialId);
      const catalog = await new OpenCodeProviderModels().getSupportedModels(target.openCodeServerId);
      const allowed = new Set(profile.models.map((model) => `${prefix}/${model}`));
      const options = catalog.OPTIONS.filter((option) => allowed.has(option.value));
      return { OPTIONS: options.length ? options : [...allowed].map((value) => ({ value, label: value.slice(prefix.length + 1) })), DEFAULT: target.model };
    };
    // The native OpenCode catalogs already list every runnable model, so only the
    // OpenAI-compatible gateways need a live query.
    if (options.refresh && profile.kind !== 'opencode-go' && profile.kind !== 'opencode-zen') {
      try {
        const live = await fetchLiveModels(profile.kind, profile.baseUrl, profile.apiKey);
        if (live.length) {
          const merged = [...new Set([...profile.models, ...live])].slice(0, 300);
          if (merged.length !== profile.models.length || merged.some((model, index) => model !== profile.models[index])) {
            credentialProfilesDb.update(userId, credentialId, profile.name, encryptStoredProviderSecret(JSON.stringify({ ...profile, models: merged })));
          }
          return { OPTIONS: merged.map((model) => ({ value: `${prefix}/${model}`, label: model })), DEFAULT: `${prefix}/${profile.defaultModel}` };
        }
      } catch { /* Keep the saved catalog when the live query fails. */ }
    }
    return nativeCatalog();
  },
  /**
   * Reads quota/usage for a saved profile from the provider's own endpoint.
   *
   * Only OpenCode Go publishes usage windows and only DeepSeek publishes an
   * account balance; every other provider (OpenCode Zen, GLM, generic
   * OpenAI-compatible) exposes no usage API, so they return a short reason the
   * UI can show instead of only "unknown".
   */
  async quota(userId: number, credentialId: string): Promise<CredentialProfileQuota> {
    const profile = readPrivate(requireRecord(userId, credentialId));
    if (profile.kind === 'opencode-go') {
      // Never send a key configured for a custom endpoint to the official Go service.
      if (profile.baseUrl !== 'https://opencode.ai/zen/go/v1') return { status: 'unavailable', windows: [], reason: '自定义地址不查询 OpenCode Go 官方额度。' };
      // Quota auth owns the provider registry; load it after runtime adapters have initialized.
      const { readOpenCodeGoQuota } = await import('./provider-quota.service.js');
      const quota = await readOpenCodeGoQuota(profile.apiKey);
      return quota.status === 'available' ? quota : { ...quota, reason: '未从 OpenCode Go 读取到额度，请确认订阅有效。' };
    }
    if (profile.kind === 'deepseek') {
      if (!profile.baseUrl.startsWith('https://api.deepseek.com')) return { status: 'unavailable', windows: [], reason: '自定义地址不查询 DeepSeek 官方余额。' };
      return readDeepSeekBalance(profile.apiKey);
    }
    if (profile.kind === 'opencode-zen') return { status: 'unavailable', windows: [], reason: 'OpenCode Zen 未提供额度查询接口。' };
    if (profile.kind === 'glm') return readZhipuQuota(profile.baseUrl, profile.apiKey);
    return { status: 'unavailable', windows: [], reason: '该服务商未提供额度查询接口。' };
  },
  /**
   * Lists the models the given address+key can actually use, without saving a
   * profile. The caller's baseUrl overrides the kind's preset default, so the
   * credential dialog can preview a custom endpoint before persisting.
   */
  async discoverModels(input: { kind: CredentialProfileKind; baseUrl?: string; apiKey: string }): Promise<{ models: string[] }> {
    if (!KINDS.includes(input.kind)) throw new AppError('请选择支持的 API 类型。', { code: 'INVALID_CREDENTIAL_KIND', statusCode: 400 });
    const apiKey = typeof input.apiKey === 'string' ? input.apiKey.trim() : '';
    if (!apiKey || apiKey.length > 8192 || /[\r\n\x00]/.test(apiKey)) throw new AppError('请输入有效的 API Key。', { code: 'INVALID_CREDENTIAL_KEY', statusCode: 400 });
    const preset = PRESETS.find((item) => item.kind === input.kind);
    if (!preset) throw new AppError('请选择支持的 API 类型。', { code: 'INVALID_CREDENTIAL_KIND', statusCode: 400 });
    return { models: await fetchLiveModels(input.kind, normalizeBaseUrl(input.baseUrl ?? preset.baseUrl), apiKey) };
  },
  /**
   * Re-checks a saved profile's key and default model against its real endpoint,
   * stores the outcome on the encrypted profile, and returns the updated profile.
   * Connectivity, auth, and parse failures are recorded as `error` rather than
   * thrown; only a missing or undecryptable profile rejects.
   */
  async verify(userId: number, credentialId: string): Promise<CredentialProfile> {
    const profile = readPrivate(requireRecord(userId, credentialId));
    const checkedAt = new Date().toISOString();
    let verification: CredentialProfileVerification;
    try {
      const models = await fetchProviderModels(profile.baseUrl, profile.apiKey);
      verification = models.includes(profile.defaultModel)
        ? { status: 'ok', message: null, checkedAt }
        : { status: 'error', message: `默认模型 ${profile.defaultModel} 不在该账号可用模型列表中。`, checkedAt };
    } catch (error) {
      verification = { status: 'error', message: verificationFailureMessage(error), checkedAt };
    }
    credentialProfilesDb.update(userId, credentialId, profile.name, encryptStoredProviderSecret(JSON.stringify({ ...profile, verification })));
    return this.get(userId, credentialId);
  },
  /** The server restores only previously used profiles, preserving their sessions across restarts without paid inference. */
  async restoreRuntimes(): Promise<void> {
    const used = new Set(sessionsDb.getAllSessions().map((session) => session.open_code_server_id));
    await Promise.all(credentialProfilesDb.list().filter((record) => used.has(runtimeId(record.credentialId))).map(async (record) => {
      try { await ensureRuntime(record); } catch { console.warn('[CredentialProfiles] A saved API runtime could not be restored; its owner can retry.'); }
    }));
  },
  /** The server shuts down only CloudCLI-owned private runtimes, preserving external agents. */
  stopRuntimes(): void {
    for (const id of [...runtimes.keys()]) stopRuntime(id);
    for (const child of ownedProcesses) child.kill('SIGTERM');
    ownedProcesses.clear();
  },
};
