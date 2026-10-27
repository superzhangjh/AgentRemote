import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { closeConnection, getConnection, initializeDatabase } from '@/modules/database/index.js';
import { providerCredentialsService } from '@/modules/providers/services/provider-credentials.service.js';

async function withIsolatedDatabase(runTest: () => void | Promise<void>): Promise<void> {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const tempDirectory = await mkdtemp(path.join(tmpdir(), 'provider-credentials-'));

  closeConnection();
  process.env.DATABASE_PATH = path.join(tempDirectory, 'auth.db');
  await initializeDatabase();

  try {
    await runTest();
  } finally {
    closeConnection();
    if (previousDatabasePath === undefined) {
      delete process.env.DATABASE_PATH;
    } else {
      process.env.DATABASE_PATH = previousDatabasePath;
    }
    await rm(tempDirectory, { recursive: true, force: true });
  }
}

test('provider API keys are stored encrypted, masked, and injected into the environment', async () => {
  await withIsolatedDatabase(() => {
    const previousAnthropicKey = process.env.ANTHROPIC_API_KEY;
    const previousOpenAiKey = process.env.OPENAI_API_KEY;

    const list = providerCredentialsService.set('claude', { apiKey: 'sk-ant-1234567890' });
    const claude = list.find((entry) => entry.provider === 'claude')!;
    assert.equal(claude.configured, true);
    assert.equal(claude.defaultEnvVar, 'ANTHROPIC_API_KEY');
    assert.equal(claude.entries[0].envVar, 'ANTHROPIC_API_KEY');
    assert.equal(claude.entries[0].masked, '••••7890');

    // The key reaches the process environment (so child runtimes inherit it)...
    assert.equal(process.env.ANTHROPIC_API_KEY, 'sk-ant-1234567890');
    // ...but the raw secret is never returned to a client...
    assert.ok(!JSON.stringify(list).includes('sk-ant-1234567890'));
    // ...and it is not stored in plaintext either.
    const stored = getConnection()
      .prepare("SELECT value FROM app_config WHERE key = 'provider_credentials_v1'")
      .get() as { value: string } | undefined;
    assert.ok(stored?.value);
    assert.ok(!stored!.value.includes('sk-ant-1234567890'));

    // Arbitrary extra variables can be configured for a provider.
    providerCredentialsService.set('codex', {
      envVars: { OPENAI_API_KEY: 'sk-openai-abcd', OPENAI_BASE_URL: 'https://example.test' },
    });
    assert.equal(process.env.OPENAI_API_KEY, 'sk-openai-abcd');
    assert.equal(process.env.OPENAI_BASE_URL, 'https://example.test');

    // Clearing restores the host's own environment rather than deleting it.
    providerCredentialsService.clear('claude');
    assert.equal(process.env.ANTHROPIC_API_KEY, previousAnthropicKey);
    assert.equal(providerCredentialsService.list().find((entry) => entry.provider === 'claude')?.configured, false);

    providerCredentialsService.clear('codex');
    assert.equal(process.env.OPENAI_API_KEY, previousOpenAiKey);
    assert.equal(process.env.OPENAI_BASE_URL, undefined);

    // Restore the host environment for other tests in this process.
    if (previousAnthropicKey === undefined) delete process.env.ANTHROPIC_API_KEY;
    if (previousOpenAiKey === undefined) delete process.env.OPENAI_API_KEY;
  });
});
