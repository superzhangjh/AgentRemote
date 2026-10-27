import assert from 'node:assert/strict';
import fs from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { ProxyAgent } from 'undici';

import { codexAppServer } from '@/modules/providers/list/codex/codex-app-server.client.js';
import { providerAuthService } from '@/modules/providers/services/provider-auth.service.js';
import { providerQuotaService } from '@/modules/providers/services/provider-quota.service.js';

/**
 * OpenCode 2.x stores the signed-in provider key in its SQLite credential
 * table, but leaves the legacy `auth.json` untouched, so a user who switched
 * accounts still has the old key on disk. Reading the file alone reported the
 * previous account's quota — including a rate-limited monthly window that made
 * an account with plenty of quota look exhausted. The Go plan also rides the
 * Zen subscription, so a shared `opencode` OAuth sign-in must authorize the
 * usage endpoint even without a dedicated `opencode-go` key.
 */

const DATABASE_CREDENTIAL_KEY = 'oc_sk_database_active_key';
const LEGACY_CREDENTIAL_KEY = 'sk-legacy-auth-json-key';
const SHARED_OAUTH_ACCESS_TOKEN = 'st_shared_oauth_access_token';

const USAGE_URL_FRAGMENT = '/zen/go/v1/usage';

/** One `credential` row for the temporary SQLite store. */
type DatabaseCredentialRow = {
  id: string;
  integrationId: string;
  value: unknown;
  timeUpdated: number;
};

/**
 * Builds a temporary OpenCode data home whose SQLite credential store holds the
 * given rows while `auth.json` holds the given record, then runs the case with
 * HOME and XDG_DATA_HOME pointed at it.
 */
async function withStaleAuthJson(
  runTest: () => Promise<void>,
  options: {
    credentials?: DatabaseCredentialRow[];
    authJson?: unknown;
  } = {},
): Promise<void> {
  const dataHome = await mkdtemp(path.join(os.tmpdir(), 'opencode-quota-'));
  const openCodeDirectory = path.join(dataHome, 'opencode');
  fs.mkdirSync(openCodeDirectory, { recursive: true });

  const { default: Database } = await import('better-sqlite3');
  const db = new Database(path.join(openCodeDirectory, 'opencode.db'));
  db.exec(
    `CREATE TABLE credential (
       id TEXT PRIMARY KEY,
       integration_id TEXT,
       label TEXT NOT NULL,
       value TEXT NOT NULL,
       connector_id TEXT,
       method_id TEXT,
       active INTEGER,
       time_created INTEGER NOT NULL,
       time_updated INTEGER NOT NULL
     );`,
  );
  for (const row of options.credentials ?? []) {
    db.prepare(
      `INSERT INTO credential (id, integration_id, label, value, active, time_created, time_updated)
       VALUES (?, ?, 'OpenCode', ?, 1, ?, ?)`,
    ).run(row.id, row.integrationId, JSON.stringify(row.value), row.timeUpdated, row.timeUpdated);
  }
  db.close();

  fs.writeFileSync(
    path.join(openCodeDirectory, 'auth.json'),
    JSON.stringify(options.authJson ?? { 'opencode-go': { type: 'api', key: LEGACY_CREDENTIAL_KEY } }),
  );

  const originalHomedir = os.homedir;
  const originalDataHome = process.env.XDG_DATA_HOME;
  const originalServerUrl = process.env.OPENCODE_SERVER_URL;
  const originalAuthContent = process.env.OPENCODE_AUTH_CONTENT;
  const originalApiKey = process.env.OPENCODE_API_KEY;

  (os as unknown as { homedir: () => string }).homedir = () => dataHome;
  process.env.XDG_DATA_HOME = dataHome;
  process.env.OPENCODE_SERVER_URL = 'http://127.0.0.1:1';
  delete process.env.OPENCODE_AUTH_CONTENT;
  delete process.env.OPENCODE_API_KEY;

  try {
    await runTest();
  } finally {
    (os as unknown as { homedir: () => string }).homedir = originalHomedir;
    if (originalDataHome === undefined) delete process.env.XDG_DATA_HOME;
    else process.env.XDG_DATA_HOME = originalDataHome;
    if (originalServerUrl === undefined) delete process.env.OPENCODE_SERVER_URL;
    else process.env.OPENCODE_SERVER_URL = originalServerUrl;
    if (originalAuthContent === undefined) delete process.env.OPENCODE_AUTH_CONTENT;
    else process.env.OPENCODE_AUTH_CONTENT = originalAuthContent;
    if (originalApiKey === undefined) delete process.env.OPENCODE_API_KEY;
    else process.env.OPENCODE_API_KEY = originalApiKey;
    await rm(dataHome, { recursive: true, force: true });
  }
}

/** Mocks the OpenCode SDK provider list plus the external usage endpoint. */
function mockQuotaFetch(): { usageKeys: string[]; usageDispatchers: unknown[]; restore: () => void } {
  const previousFetch = globalThis.fetch;
  const usageKeys: string[] = [];
  const usageDispatchers: unknown[] = [];

  globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    // The OpenCode SDK passes a constructed Request; the direct usage call
    // passes a URL string plus init. Handle both.
    const url = input instanceof Request ? input.url : String(input);
    let pathname = url;
    try {
      pathname = new URL(url).pathname;
    } catch {
      // Keep the raw string for a non-URL input.
    }

    if (pathname === '/provider') {
      return new Response(JSON.stringify({ connected: ['opencode-go'] }), {
        headers: { 'content-type': 'application/json' },
      });
    }
    if (url.includes(USAGE_URL_FRAGMENT)) {
      const headers = init?.headers as Record<string, string> | undefined;
      usageKeys.push(headers?.Authorization ?? '');
      usageDispatchers.push((init as (RequestInit & { dispatcher?: unknown }) | undefined)?.dispatcher);
      return new Response(
        JSON.stringify({ usage: { rolling: { status: 'ok', percent: 12, resetsAt: '2026-10-02T00:00:00.000Z' } } }),
        { headers: { 'content-type': 'application/json' } },
      );
    }
    throw new Error(`Unexpected request: ${url}`);
  }) as typeof fetch;

  return {
    usageKeys,
    usageDispatchers,
    restore: () => { globalThis.fetch = previousFetch; },
  };
}

/**
 * Runs a case with the proxy environment variables replaced, so the host
 * shell's own `HTTPS_PROXY` cannot leak into a test's expectations. Every
 * casing is cleared first and restored afterward.
 */
async function withProxyEnvironment(
  values: { HTTPS_PROXY?: string; ALL_PROXY?: string; NO_PROXY?: string },
  runTest: () => Promise<void>,
): Promise<void> {
  const names = ['HTTPS_PROXY', 'https_proxy', 'ALL_PROXY', 'all_proxy', 'NO_PROXY', 'no_proxy'] as const;
  const saved = new Map<string, string | undefined>();
  for (const name of names) {
    saved.set(name, process.env[name]);
    delete process.env[name];
  }
  if (values.HTTPS_PROXY !== undefined) process.env.HTTPS_PROXY = values.HTTPS_PROXY;
  if (values.ALL_PROXY !== undefined) process.env.ALL_PROXY = values.ALL_PROXY;
  if (values.NO_PROXY !== undefined) process.env.NO_PROXY = values.NO_PROXY;

  try {
    await runTest();
  } finally {
    for (const name of names) {
      const value = saved.get(name);
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

test('OpenCode Go quota reads the active SQLite credential instead of a stale auth.json', async () => {
  await withStaleAuthJson(async () => {
    const mocked = mockQuotaFetch();
    try {
      const quota = await providerQuotaService.getAccountQuota();

      assert.deepEqual(mocked.usageKeys, [`Bearer ${DATABASE_CREDENTIAL_KEY}`]);
      assert.equal(quota.opencode.goAccounts.length, 1);
      assert.equal(quota.opencode.goAccounts[0].windows[0]?.usedPercent, 12);
    } finally {
      mocked.restore();
    }
  }, {
    credentials: [{
      id: 'cred_active',
      integrationId: 'opencode-go',
      value: { type: 'key', key: DATABASE_CREDENTIAL_KEY },
      timeUpdated: 1,
    }],
  });
});

test('OpenCode Go quota falls back to auth.json when the database has no active credential', async () => {
  await withStaleAuthJson(async () => {
    const mocked = mockQuotaFetch();
    try {
      const quota = await providerQuotaService.getAccountQuota();

      assert.deepEqual(mocked.usageKeys, [`Bearer ${LEGACY_CREDENTIAL_KEY}`]);
      assert.equal(quota.opencode.goAccounts.length, 1);
    } finally {
      mocked.restore();
    }
  });
});

test('OpenCode Go quota reads the shared OpenCode OAuth sign-in from SQLite', async () => {
  await withStaleAuthJson(async () => {
    const mocked = mockQuotaFetch();
    try {
      const quota = await providerQuotaService.getAccountQuota();

      assert.deepEqual(mocked.usageKeys, [`Bearer ${SHARED_OAUTH_ACCESS_TOKEN}`]);
      assert.equal(quota.opencode.goAccounts.length, 1);
    } finally {
      mocked.restore();
    }
  }, {
    credentials: [{
      id: 'cred_oauth',
      integrationId: 'opencode',
      value: { type: 'oauth', methodID: 'device', access: SHARED_OAUTH_ACCESS_TOKEN, refresh: 'rt_shared_refresh' },
      timeUpdated: 1,
    }],
  });
});

test('OpenCode Go quota prefers the most recently updated credential across integrations', async () => {
  await withStaleAuthJson(async () => {
    const mocked = mockQuotaFetch();
    try {
      await providerQuotaService.getAccountQuota();

      assert.deepEqual(mocked.usageKeys, [`Bearer ${SHARED_OAUTH_ACCESS_TOKEN}`]);
    } finally {
      mocked.restore();
    }
  }, {
    credentials: [
      { id: 'cred_go', integrationId: 'opencode-go', value: { type: 'key', key: DATABASE_CREDENTIAL_KEY }, timeUpdated: 1 },
      {
        id: 'cred_oauth',
        integrationId: 'opencode',
        value: { type: 'oauth', access: SHARED_OAUTH_ACCESS_TOKEN, refresh: 'rt_shared_refresh' },
        timeUpdated: 2,
      },
    ],
  });
});

test('OpenCode Go quota falls back to the shared OAuth entry in auth.json', async () => {
  await withStaleAuthJson(async () => {
    const mocked = mockQuotaFetch();
    try {
      const quota = await providerQuotaService.getAccountQuota();

      assert.deepEqual(mocked.usageKeys, [`Bearer ${SHARED_OAUTH_ACCESS_TOKEN}`]);
      assert.equal(quota.opencode.goAccounts.length, 1);
    } finally {
      mocked.restore();
    }
  }, { authJson: { opencode: { type: 'oauth', access: SHARED_OAUTH_ACCESS_TOKEN, refresh: 'rt_shared_refresh' } } });
});

test('OpenCode Go quota sends the usage request through the configured HTTP proxy', async () => {
  await withStaleAuthJson(async () => {
    await withProxyEnvironment({ HTTPS_PROXY: 'http://127.0.0.1:7890' }, async () => {
      const mocked = mockQuotaFetch();
      try {
        await providerQuotaService.getAccountQuota();

        assert.equal(mocked.usageDispatchers.length, 1);
        assert.ok(
          mocked.usageDispatchers[0] instanceof ProxyAgent,
          'expected the usage request to carry a ProxyAgent dispatcher',
        );
      } finally {
        mocked.restore();
      }
    });
  }, {
    credentials: [{
      id: 'cred_active',
      integrationId: 'opencode-go',
      value: { type: 'key', key: DATABASE_CREDENTIAL_KEY },
      timeUpdated: 1,
    }],
  });
});

test('OpenCode Go quota leaves the default dispatcher when no proxy is configured', async () => {
  await withStaleAuthJson(async () => {
    await withProxyEnvironment({}, async () => {
      const mocked = mockQuotaFetch();
      try {
        await providerQuotaService.getAccountQuota();

        assert.deepEqual(mocked.usageDispatchers, [undefined]);
      } finally {
        mocked.restore();
      }
    });
  }, {
    credentials: [{
      id: 'cred_active',
      integrationId: 'opencode-go',
      value: { type: 'key', key: DATABASE_CREDENTIAL_KEY },
      timeUpdated: 1,
    }],
  });
});

test('OpenCode Go quota honors NO_PROXY and skips the proxy', async () => {
  await withStaleAuthJson(async () => {
    await withProxyEnvironment(
      { HTTPS_PROXY: 'http://127.0.0.1:7890', NO_PROXY: 'opencode.ai' },
      async () => {
        const mocked = mockQuotaFetch();
        try {
          await providerQuotaService.getAccountQuota();

          assert.deepEqual(mocked.usageDispatchers, [undefined]);
        } finally {
          mocked.restore();
        }
      },
    );
  }, {
    credentials: [{
      id: 'cred_active',
      integrationId: 'opencode-go',
      value: { type: 'key', key: DATABASE_CREDENTIAL_KEY },
      timeUpdated: 1,
    }],
  });
});

/**
 * Codex reports reset cards next to its rate-limit windows. The quota read must
 * surface the count and the detail rows without treating a null detail list as
 * "no cards".
 */
test('Codex quota exposes the reset-card inventory from the rate-limit read', async (t) => {
  t.mock.method(providerAuthService, 'getProviderAuthStatus', async () => ({
    installed: true,
    provider: 'codex' as const,
    authenticated: true,
    email: null,
    method: 'credentials_file',
  }));
  t.mock.method(codexAppServer, 'getAccountRateLimits', async () => ({
    rateLimits: {
      limitId: 'codex',
      limitName: 'Codex',
      planType: 'plus',
      primary: { usedPercent: 100, windowDurationMins: 300, resetsAt: 1_800_000_000 },
      secondary: null,
    },
    rateLimitsByLimitId: null,
    rateLimitResetCredits: {
      availableCount: 2,
      credits: [
        { id: 'card-1', status: 'available', expiresAt: 1_900_000_000, title: 'Reset card', description: null },
        { id: 'card-2', status: 'redeemed', expiresAt: null, title: null, description: 'Used' },
      ],
    },
  }));

  const quota = await providerQuotaService.getAccountQuota();

  assert.equal(quota.codex.available, true);
  assert.equal(quota.codex.planType, 'plus');
  assert.equal(quota.codex.resetCredits?.availableCount, 2);
  assert.deepEqual(
    quota.codex.resetCredits?.credits?.map((credit) => credit.id),
    ['card-1', 'card-2'],
  );
  assert.equal(quota.codex.resetCredits?.credits?.[0].status, 'available');
  assert.equal(quota.codex.resetCredits?.credits?.[1].expiresAt, null);
});

test('Codex quota keeps a null detail list when only the reset-card count is known', async (t) => {
  t.mock.method(providerAuthService, 'getProviderAuthStatus', async () => ({
    installed: true,
    provider: 'codex' as const,
    authenticated: true,
    email: null,
    method: 'credentials_file',
  }));
  t.mock.method(codexAppServer, 'getAccountRateLimits', async () => ({
    rateLimits: {
      limitId: 'codex',
      limitName: 'Codex',
      primary: { usedPercent: 10, windowDurationMins: 300, resetsAt: null },
      secondary: null,
    },
    rateLimitsByLimitId: null,
    rateLimitResetCredits: { availableCount: 1, credits: null },
  }));

  const quota = await providerQuotaService.getAccountQuota();

  assert.equal(quota.codex.resetCredits?.availableCount, 1);
  assert.equal(quota.codex.resetCredits?.credits, null);
});

test('consuming a Codex reset card forwards the idempotency key and reports the outcome', async (t) => {
  t.mock.method(providerAuthService, 'getProviderAuthStatus', async () => ({
    installed: true,
    provider: 'codex' as const,
    authenticated: true,
    email: null,
    method: 'credentials_file',
  }));
  const consume = t.mock.method(
    codexAppServer,
    'consumeAccountRateLimitResetCredit',
    async () => ({ outcome: 'reset' }),
  );

  const result = await providerQuotaService.consumeCodexResetCredit({
    idempotencyKey: 'attempt-1',
    creditId: 'card-1',
  });

  assert.equal(result.outcome, 'reset');
  assert.deepEqual(consume.mock.calls[0].arguments[0], { idempotencyKey: 'attempt-1', creditId: 'card-1' });
});

test('consuming a Codex reset card is refused when Codex is not signed in', async (t) => {
  t.mock.method(providerAuthService, 'getProviderAuthStatus', async () => ({
    installed: true,
    provider: 'codex' as const,
    authenticated: false,
    email: null,
    method: null,
  }));

  await assert.rejects(
    () => providerQuotaService.consumeCodexResetCredit({ idempotencyKey: 'attempt-1' }),
    (error: unknown) => (error as { code?: string }).code === 'CODEX_AUTH_REQUIRED',
  );
});

test('consuming a Codex reset card rejects an unrecognized backend outcome', async (t) => {
  t.mock.method(providerAuthService, 'getProviderAuthStatus', async () => ({
    installed: true,
    provider: 'codex' as const,
    authenticated: true,
    email: null,
    method: 'credentials_file',
  }));
  t.mock.method(codexAppServer, 'consumeAccountRateLimitResetCredit', async () => ({ outcome: 'whoKnows' }));

  await assert.rejects(
    () => providerQuotaService.consumeCodexResetCredit({ idempotencyKey: 'attempt-1' }),
    (error: unknown) => (error as { code?: string }).code === 'CODEX_RESET_CREDIT_UNKNOWN_OUTCOME',
  );
});
