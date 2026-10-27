import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { ProxyAgent, type Dispatcher } from 'undici';

import { codexAppServer } from '@/modules/providers/list/codex/codex-app-server.client.js';
import { createOpenCodeServerClients } from '@/modules/providers/list/opencode/opencode-server.js';
import { credentialProfilesService } from '@/modules/providers/services/credential-profiles.service.js';
import { providerAuthService } from '@/modules/providers/services/provider-auth.service.js';
import { AppError, readObjectRecord } from '@/shared/utils.js';
import type { AnyRecord, CredentialProfileQuota } from '@/shared/types.js';

type QuotaWindow = {
  usedPercent: number;
  windowDurationMins: number | null;
  resetsAt: number | null;
};

type CodexLimit = {
  id: string;
  name: string;
  primary: QuotaWindow | null;
  secondary: QuotaWindow | null;
};

/**
 * One Codex "reset card": a credit the account can redeem to clear a reached
 * rate limit early. `expiresAt` and the display strings are backend-provided
 * and may be absent.
 */
type CodexResetCredit = {
  id: string;
  status: 'available' | 'redeeming' | 'redeemed' | 'unknown';
  /** Unix seconds, or null when the credit does not expire. */
  expiresAt: number | null;
  title: string | null;
  description: string | null;
};

/**
 * The account's reset-card inventory.
 *
 * `credits` is null when the backend reported only `availableCount`, so the UI
 * must not treat a null list as "no cards".
 */
type CodexResetCredits = {
  availableCount: number;
  credits: CodexResetCredit[] | null;
};

/** The backend's result after redeeming a reset card. */
type CodexResetCreditOutcome = 'reset' | 'nothingToReset' | 'noCredit' | 'alreadyRedeemed';

const CODEX_RESET_CREDIT_OUTCOMES: readonly CodexResetCreditOutcome[] = [
  'reset',
  'nothingToReset',
  'noCredit',
  'alreadyRedeemed',
];

type OpenCodeGoWindow = CredentialProfileQuota['windows'][number];

type OpenCodeGoQuota = CredentialProfileQuota;

type OpenCodeGoAccount = OpenCodeGoQuota & {
  accountKey: string;
  label: string;
};

const OPENCODE_GO_USAGE_URL = 'https://opencode.ai/zen/go/v1/usage';
const OPENCODE_GO_PROVIDER_ID = 'opencode-go';
const OPENCODE_PROVIDER_ID = 'opencode';

/**
 * Extracts the secret from an OpenCode credential record. Both the 1.x `api`
 * and 2.x `key` shapes store it in `key`, while OAuth records keep the bearer
 * token in `access`.
 */
function readCredentialSecret(credential: unknown): string | null {
  const record = readObjectRecord(credential);
  for (const field of ['key', 'access'] as const) {
    const secret = record?.[field];
    if (typeof secret === 'string' && secret.trim()) {
      return secret.trim();
    }
  }
  return null;
}

/**
 * Reads the Go-capable secret from a parsed OpenCode auth record (`auth.json`
 * or `OPENCODE_AUTH_CONTENT`), trying the dedicated `opencode-go` entry before
 * the shared `opencode` OAuth sign-in whose Zen subscription also covers the
 * Go plan.
 */
function readOpenCodeGoSecret(auth: AnyRecord | null): string | null {
  return readCredentialSecret(auth?.[OPENCODE_GO_PROVIDER_ID])
    ?? readCredentialSecret(auth?.[OPENCODE_PROVIDER_ID]);
}

/**
 * Reads the active OpenCode Go credential from OpenCode 2.x's SQLite store.
 *
 * OpenCode 2.x keeps signed-in credentials in `credential` while the legacy
 * `auth.json` is left untouched on account switches. The Go plan rides the Zen
 * subscription, so both the dedicated `opencode-go` API key and the shared
 * `opencode` OAuth sign-in authorize the usage endpoint; the most recently
 * updated active row wins, matching the credential OpenCode itself last
 * accepted. The database is opened read-only and may be absent or locked on
 * older installs, so any failure returns null and the caller falls back to the
 * legacy file.
 */
async function readOpenCodeGoKeyFromDatabase(databasePath: string): Promise<string | null> {
  try {
    const { default: Database } = await import('better-sqlite3');
    const db = new Database(databasePath, { readonly: true, fileMustExist: true });
    try {
      const row = db.prepare(
        `SELECT value FROM credential
         WHERE integration_id IN (?, ?) AND active = 1
         ORDER BY time_updated DESC
         LIMIT 1`,
      ).get(OPENCODE_GO_PROVIDER_ID, OPENCODE_PROVIDER_ID) as { value?: unknown } | undefined;
      return typeof row?.value === 'string' ? readCredentialSecret(JSON.parse(row.value)) : null;
    } finally {
      db.close();
    }
  } catch {
    return null;
  }
}

async function readOpenCodeGoKey(dataHome?: string): Promise<string | null> {
  if (process.env.OPENCODE_AUTH_CONTENT) {
    try {
      const content = readObjectRecord(JSON.parse(process.env.OPENCODE_AUTH_CONTENT));
      const key = readOpenCodeGoSecret(content);
      if (key) {
        return key;
      }
    } catch {
      // Ignore malformed optional in-memory OpenCode credentials.
    }
  }

  const environmentKey = process.env.OPENCODE_API_KEY?.trim();
  if (environmentKey) return environmentKey;

  const root = dataHome ?? process.env.XDG_DATA_HOME?.trim() ?? path.join(os.homedir(), '.local', 'share');
  const openCodeDirectory = path.join(root, 'opencode');

  // Prefer the 2.x SQLite credential, because auth.json keeps a stale key after
  // the user switches OpenCode accounts and would report the wrong quota.
  const databaseKey = await readOpenCodeGoKeyFromDatabase(path.join(openCodeDirectory, 'opencode.db'));
  if (databaseKey) return databaseKey;

  try {
    const auth = readObjectRecord(JSON.parse(await readFile(path.join(openCodeDirectory, 'auth.json'), 'utf8')));
    return readOpenCodeGoSecret(auth);
  } catch {
    // OpenCode Go may instead be configured through the process environment.
    return null;
  }
}

function readOpenCodeGoWindows(value: unknown): OpenCodeGoWindow[] {
  const usage = readObjectRecord(readObjectRecord(value)?.usage);
  if (!usage) return [];

  return (['rolling', 'weekly', 'monthly'] as const).flatMap((id) => {
    const window = readObjectRecord(usage[id]);
    if (!window || typeof window.percent !== 'number' || !Number.isFinite(window.percent)) return [];

    const reset = typeof window.resetsAt === 'string'
      ? Date.parse(window.resetsAt)
      : typeof window.resetsAt === 'number'
        ? window.resetsAt * 1000
        : Number.NaN;
    return [{
      id,
      usedPercent: window.percent,
      resetsAt: Number.isFinite(reset) ? Math.floor(reset / 1000) : null,
    }];
  });
}

/**
 * Returns the first non-empty value among the given environment variable names,
 * in declaration order, so an uppercase name wins over its lowercase twin.
 */
function readEnvironmentValue(...names: string[]): string | null {
  for (const name of names) {
    const value = process.env[name]?.trim();
    if (value) {
      return value;
    }
  }
  return null;
}

/** Cached proxy dispatchers keyed by proxy URL, so repeated quota reads reuse one connection pool. */
const usageProxyDispatchers = new Map<string, Dispatcher>();

/**
 * Reports whether `NO_PROXY`/`no_proxy` exempts the target host from the proxy.
 *
 * Entries are comma-separated host patterns; a leading dot and a bare suffix
 * both match the host and its subdomains, and `*` bypasses every host.
 */
function isUsageProxyBypassed(targetUrl: string): boolean {
  const noProxy = readEnvironmentValue('NO_PROXY', 'no_proxy');
  if (!noProxy) {
    return false;
  }

  const host = new URL(targetUrl).hostname;
  return noProxy.split(',').some((entry) => {
    const pattern = entry.trim().toLowerCase().replace(/^\./, '');
    if (!pattern) {
      return false;
    }
    return pattern === '*' || host === pattern || host.endsWith(`.${pattern}`);
  });
}

/**
 * Builds the proxy dispatcher for the OpenCode Go usage request from the
 * standard proxy environment variables.
 *
 * Node's built-in `fetch` ignores `HTTPS_PROXY`/`ALL_PROXY`, so on a host that
 * can only reach `opencode.ai` through a local proxy the request fails TLS
 * verification and the quota reads as unavailable. This returns a `ProxyAgent`
 * when an HTTP(S) proxy applies and `undefined` otherwise, leaving `fetch` on
 * its default dispatcher. Only HTTP(S) proxies are honored because `ProxyAgent`
 * cannot tunnel through SOCKS. Used only by `readOpenCodeGoQuota`.
 */
function resolveUsageProxyDispatcher(): Dispatcher | undefined {
  if (isUsageProxyBypassed(OPENCODE_GO_USAGE_URL)) {
    return undefined;
  }

  const proxyUrl = readEnvironmentValue('HTTPS_PROXY', 'https_proxy', 'ALL_PROXY', 'all_proxy');
  if (!proxyUrl) {
    return undefined;
  }

  try {
    const { protocol } = new URL(proxyUrl);
    if (protocol !== 'http:' && protocol !== 'https:') {
      return undefined;
    }
  } catch {
    return undefined;
  }

  const cached = usageProxyDispatchers.get(proxyUrl);
  if (cached) {
    return cached;
  }

  const dispatcher = new ProxyAgent(proxyUrl);
  usageProxyDispatchers.set(proxyUrl, dispatcher);
  return dispatcher;
}

/** Account quota and private credential profiles use this official endpoint with their own distinct key. */
export async function readOpenCodeGoQuota(key: string | null): Promise<OpenCodeGoQuota> {
  if (!key) return { status: 'credentials_unavailable', windows: [] };

  try {
    const requestInit: RequestInit & { dispatcher?: Dispatcher } = {
      headers: { Authorization: `Bearer ${key}` },
      signal: AbortSignal.timeout(5_000),
      dispatcher: resolveUsageProxyDispatcher(),
    };
    const response = await fetch(OPENCODE_GO_USAGE_URL, requestInit);
    if (response.status === 401) return { status: 'unauthorized', windows: [] };
    if (response.status === 403) return { status: 'no_subscription', windows: [] };
    if (!response.ok) return { status: 'unavailable', windows: [] };

    const windows = readOpenCodeGoWindows(await response.json());
    return windows.length > 0
      ? { status: 'available', windows }
      : { status: 'unavailable', windows: [] };
  } catch {
    return { status: 'unavailable', windows: [] };
  }
}

async function getOpenCodeQuota(userId: number | null = null) {
  const quotaRequests = new Map<string, Promise<OpenCodeGoQuota>>();
  const instances = await Promise.all(createOpenCodeServerClients().filter(({ config }) => !config.credentialId).map(async ({ config, client }) => {
    try {
      const result = await client.provider.list({}, {
        throwOnError: true,
        signal: AbortSignal.timeout(3_000),
      });
      const providers = readObjectRecord(result.data)?.connected;
      const connectedProviders = Array.isArray(providers)
        ? providers.filter((provider): provider is string => typeof provider === 'string')
        : [];
      const dataHome = path.resolve(
        config.desktopDataHome
          ?? process.env.XDG_DATA_HOME?.trim()
          ?? path.join(os.homedir(), '.local', 'share'),
      );
      let go: OpenCodeGoAccount | null = null;
      if (connectedProviders.includes(OPENCODE_GO_PROVIDER_ID)) {
        const key = await readOpenCodeGoKey(dataHome);
        const accountKey = key
          ? createHash('sha256').update(key).digest('hex')
          : `credentials-unavailable:${dataHome}`;
        let request = quotaRequests.get(accountKey);
        if (!request) {
          request = readOpenCodeGoQuota(key);
          quotaRequests.set(accountKey, request);
        }
        go = { accountKey, label: config.label ?? 'OpenCode', ...await request };
      }
      return {
        dataHome,
        providers: connectedProviders,
        go,
      };
    } catch {
      return { providers: [] as string[], go: null };
    }
  }));

  const goAccounts = new Map<string, Omit<OpenCodeGoAccount, 'accountKey'>>();
  for (const instance of instances) {
    if (instance.go && !goAccounts.has(instance.go.accountKey)) {
      const { accountKey, ...account } = instance.go;
      goAccounts.set(accountKey, account);
    }
  }

  // CloudCLI-managed OpenCode Go API profiles are queried directly, so the quota is
  // visible even when no OpenCode desktop/server instance is running to report `connected`.
  const profileAccounts: Array<{ label: string } & CredentialProfileQuota> = [];
  if (userId !== null) {
    for (const profile of credentialProfilesService.list(userId).filter((entry) => entry.kind === 'opencode-go')) {
      try {
        profileAccounts.push({ label: profile.name, ...await credentialProfilesService.quota(userId, profile.credentialId) });
      } catch {
        profileAccounts.push({ label: profile.name, status: 'unavailable', windows: [] });
      }
    }
  }

  const instanceAccounts = [...goAccounts.values()];
  const labels = new Set(instanceAccounts.map((account) => account.label));
  const providers = [...new Set([...instances.flatMap((instance) => instance.providers), ...(profileAccounts.length ? [OPENCODE_GO_PROVIDER_ID] : [])])];

  return {
    connected: providers.length > 0,
    providers,
    goAccounts: [...instanceAccounts, ...profileAccounts.filter((account) => !labels.has(account.label))],
  };
}

const readQuotaWindow = (value: unknown): QuotaWindow | null => {
  const window = readObjectRecord(value);
  const usedPercent = window?.usedPercent;
  if (!window || typeof usedPercent !== 'number' || !Number.isFinite(usedPercent)) {
    return null;
  }

  return {
    usedPercent,
    windowDurationMins: typeof window.windowDurationMins === 'number'
      ? window.windowDurationMins
      : null,
    resetsAt: typeof window.resetsAt === 'number' ? window.resetsAt : null,
  };
};

const readCodexLimit = (value: unknown, fallbackId: string): CodexLimit | null => {
  const limit = readObjectRecord(value);
  if (!limit) {
    return null;
  }

  const primary = readQuotaWindow(limit.primary);
  const secondary = readQuotaWindow(limit.secondary);
  if (!primary && !secondary) {
    return null;
  }

  return {
    id: typeof limit.limitId === 'string' ? limit.limitId : fallbackId,
    name: typeof limit.limitName === 'string' ? limit.limitName : fallbackId,
    primary,
    secondary,
  };
};

const readCodexResetCredit = (value: unknown): CodexResetCredit | null => {
  const credit = readObjectRecord(value);
  const id = credit?.id;
  if (!credit || typeof id !== 'string' || !id) {
    return null;
  }

  return {
    id,
    status: credit.status === 'available' || credit.status === 'redeeming' || credit.status === 'redeemed'
      ? credit.status
      : 'unknown',
    // The wire value is a u64; JSON numbers land here as plain numbers.
    expiresAt: typeof credit.expiresAt === 'number' ? credit.expiresAt : null,
    title: typeof credit.title === 'string' ? credit.title : null,
    description: typeof credit.description === 'string' ? credit.description : null,
  };
};

/**
 * Reads the reset-card inventory from a rate-limits response.
 *
 * Returns null only when the backend sent no usable summary; a summary with an
 * unknown count and no detail rows is still null, while an empty detail list
 * with a count is preserved.
 */
const readCodexResetCredits = (value: unknown): CodexResetCredits | null => {
  const summary = readObjectRecord(value);
  if (!summary) {
    return null;
  }

  const rawCount = summary.availableCount;
  const availableCount = typeof rawCount === 'number' && Number.isFinite(rawCount)
    ? Math.max(0, Math.floor(rawCount))
    : null;
  const credits = Array.isArray(summary.credits)
    ? summary.credits
      .map(readCodexResetCredit)
      .filter((credit): credit is CodexResetCredit => credit !== null)
    : null;

  if (availableCount === null && credits === null) {
    return null;
  }

  // Fall back to the available detail rows only when the count is missing.
  return {
    availableCount: availableCount
      ?? credits?.filter((credit) => credit.status === 'available').length
      ?? 0,
    credits,
  };
};

/** Used by the providers route to return account-level quota snapshots without exposing credentials. */
export const providerQuotaService = {
  async getAccountQuota(userId: number | null = null) {
    const [codex, opencode] = await Promise.all([
      (async () => {
        try {
          const auth = await providerAuthService.getProviderAuthStatus('codex');
          if (!auth.authenticated || auth.method !== 'credentials_file') {
            return { available: false as const, limits: [] as CodexLimit[], resetCredits: null };
          }

          const response = readObjectRecord(await codexAppServer.getAccountRateLimits());
          if (!response) {
            return { available: false as const, limits: [] as CodexLimit[], resetCredits: null };
          }

          const byLimitId = readObjectRecord(response.rateLimitsByLimitId);
          const limits = byLimitId
            ? Object.entries(byLimitId)
              .map(([id, value]) => readCodexLimit(value, id))
              .filter((limit): limit is CodexLimit => limit !== null)
            : [];
          const fallback = limits.length > 0
            ? limits
            : [readCodexLimit(response.rateLimits, 'codex')].filter(
              (limit): limit is CodexLimit => limit !== null,
            );

          const primaryLimit = readObjectRecord(response.rateLimits);
          return {
            available: fallback.length > 0,
            planType: typeof primaryLimit?.planType === 'string'
              ? primaryLimit.planType
              : null,
            limits: fallback,
            resetCredits: readCodexResetCredits(response.rateLimitResetCredits),
          };
        } catch {
          return { available: false as const, limits: [] as CodexLimit[], resetCredits: null };
        }
      })(),
      getOpenCodeQuota(userId),
    ]);

    return { codex, opencode };
  },

  /**
   * Redeems the account's next (or a specific) Codex reset card.
   *
   * The CLI sign-in check mirrors the quota read, so the same subscription
   * condition that exposes cards also permits redeeming them. `idempotencyKey`
   * identifies one logical attempt and must be reused when the caller retries,
   * so a dropped response cannot spend two credits.
   */
  async consumeCodexResetCredit(input: {
    idempotencyKey: string;
    creditId?: string | null;
  }): Promise<{ outcome: CodexResetCreditOutcome }> {
    const auth = await providerAuthService.getProviderAuthStatus('codex');
    if (!auth.authenticated || auth.method !== 'credentials_file') {
      throw new AppError('Codex subscription sign-in is required to use a reset card.', {
        code: 'CODEX_AUTH_REQUIRED',
        statusCode: 409,
      });
    }

    const response = readObjectRecord(await codexAppServer.consumeAccountRateLimitResetCredit(input));
    const outcome = response?.outcome;
    if (typeof outcome !== 'string' || !CODEX_RESET_CREDIT_OUTCOMES.includes(outcome as CodexResetCreditOutcome)) {
      throw new AppError('Codex returned an unrecognized reset-card result.', {
        code: 'CODEX_RESET_CREDIT_UNKNOWN_OUTCOME',
        statusCode: 502,
      });
    }

    return { outcome: outcome as CodexResetCreditOutcome };
  },
};
