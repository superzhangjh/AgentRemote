import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

import { appConfigDb } from '@/modules/database/index.js';
import type { LLMProvider } from '@/shared/types.js';

/**
 * The environment variable each provider reads its API key from by default.
 *
 * The UI offers a single "API Key" field per provider that maps to this name,
 * but the stored shape is a name→secret map so an advanced caller can configure
 * any variable a provider needs.
 */
const DEFAULT_KEY_ENV: Record<LLMProvider, string> = {
  claude: 'ANTHROPIC_API_KEY',
  codex: 'OPENAI_API_KEY',
  cursor: 'CURSOR_API_KEY',
  gemini: 'GEMINI_API_KEY',
  geminiweb: 'GEMINI_API_KEY',
  antigravity: 'ANTIGRAVITY_API_KEY',
  opencode: 'OPENCODE_API_KEY',
  kiro: 'KIRO_API_KEY',
};

/** app_config key holding the AES key that protects the stored secrets. */
const ENCRYPTION_KEY_CONFIG = 'provider_credentials_key';

/** app_config key holding the encrypted provider→env→secret map. */
const CREDENTIALS_CONFIG = 'provider_credentials_v1';

/** Stored secrets: provider → environment variable name → secret value. */
type ProviderSecrets = Record<string, Record<string, string>>;

/** What one configured variable looks like to a client (never the secret). */
export type ProviderCredentialView = {
  envVar: string;
  /** The provider's default variable name, so the UI can label the key field. */
  isDefault: boolean;
  /** Last four characters, or a bullet placeholder for short values. */
  masked: string;
};

/** Credentials summary for one provider. */
export type ProviderCredentialsView = {
  provider: LLMProvider;
  defaultEnvVar: string;
  /** True when at least one API key is configured for the provider. */
  configured: boolean;
  entries: ProviderCredentialView[];
};

const PROVIDERS: readonly LLMProvider[] = ['claude', 'codex', 'cursor', 'gemini', 'opencode'];

function maskSecret(value: string): string {
  return value.length <= 4 ? '••••' : `••••${value.slice(-4)}`;
}

/**
 * Encrypts the secrets map with AES-256-GCM under a per-install key.
 *
 * The key lives in `app_config` next to the ciphertext, so this protects against
 * casual reads of the database file and accidental logging, not against an
 * attacker who already has full filesystem access to the host.
 */
/** Existing provider settings and user profile storage share authenticated encryption without sharing their plaintext. */
export function encryptStoredProviderSecret(plaintext: string): string {
  let storedKey = appConfigDb.get(ENCRYPTION_KEY_CONFIG);
  if (!storedKey) {
    storedKey = randomBytes(32).toString('base64');
    appConfigDb.set(ENCRYPTION_KEY_CONFIG, storedKey);
  }
  const key = Buffer.from(storedKey, 'base64');
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${iv.toString('base64')}.${tag.toString('base64')}.${encrypted.toString('base64')}`;
}

/** Providers profile storage decrypts keys only inside the backend execution boundary. */
export function decryptStoredProviderSecret(payload: string): string {
  const [ivPart, tagPart, dataPart] = payload.split('.');
  if (!ivPart || !tagPart || !dataPart) {
    throw new Error('Malformed provider credentials payload');
  }
  const key = Buffer.from(appConfigDb.get(ENCRYPTION_KEY_CONFIG) ?? '', 'base64');
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(ivPart, 'base64'));
  decipher.setAuthTag(Buffer.from(tagPart, 'base64'));
  const decrypted = Buffer.concat([
    decipher.update(Buffer.from(dataPart, 'base64')),
    decipher.final(),
  ]).toString('utf8');
  return decrypted;
}

function loadSecrets(): ProviderSecrets {
  const stored = appConfigDb.get(CREDENTIALS_CONFIG);
  if (!stored) {
    return {};
  }
  try {
    const parsed = JSON.parse(decryptStoredProviderSecret(stored));
    return parsed && typeof parsed === 'object' ? (parsed as ProviderSecrets) : {};
  } catch (error) {
    console.error('[ProviderCredentials] Failed to read stored credentials', {
      error: error instanceof Error ? error.message : String(error),
    });
    return {};
  }
}

function saveSecrets(secrets: ProviderSecrets): void {
  appConfigDb.set(CREDENTIALS_CONFIG, encryptStoredProviderSecret(JSON.stringify(secrets)));
}

/**
 * Records, per environment variable, the value that was present before this
 * service set it, so clearing a configured key restores the host's own value
 * instead of silently deleting it.
 */
const previouslyApplied = new Map<string, string | undefined>();

/**
 * Applies every stored secret to the server process environment.
 *
 * Provider CLIs/SDKs read their keys from the environment (`ANTHROPIC_API_KEY`,
 * `OPENAI_API_KEY`, ...), and child processes inherit the server's environment,
 * so writing them here is what makes a configured key reach the runtimes. Called
 * at startup and after every change.
 */
function applyToEnvironment(): void {
  const secrets = loadSecrets();
  const desired = new Map<string, string>();
  for (const providerSecrets of Object.values(secrets)) {
    for (const [envVar, secret] of Object.entries(providerSecrets)) {
      if (secret) {
        desired.set(envVar, secret);
      }
    }
  }

  // Restore variables this service injected that are no longer configured.
  for (const [envVar, previous] of previouslyApplied) {
    if (!desired.has(envVar)) {
      if (previous === undefined) {
        delete process.env[envVar];
      } else {
        process.env[envVar] = previous;
      }
      previouslyApplied.delete(envVar);
    }
  }

  for (const [envVar, secret] of desired) {
    if (!previouslyApplied.has(envVar)) {
      previouslyApplied.set(envVar, process.env[envVar]);
    }
    process.env[envVar] = secret;
  }
}

/** Used by the Providers routes and the server entrypoint to manage API keys. */
export const providerCredentialsService = {
  /** Masked list of configured keys, never the secrets themselves. */
  list(): ProviderCredentialsView[] {
    const secrets = loadSecrets();
    return PROVIDERS.map((provider) => {
      const providerSecrets = secrets[provider] ?? {};
      const defaultEnvVar = DEFAULT_KEY_ENV[provider];
      return {
        provider,
        defaultEnvVar,
        configured: Object.keys(providerSecrets).length > 0,
        entries: Object.entries(providerSecrets).map(([envVar, secret]) => ({
          envVar,
          isDefault: envVar === defaultEnvVar,
          masked: maskSecret(secret),
        })),
      };
    });
  },

  /**
   * Sets or replaces a provider's keys and reapplies the environment.
   *
   * `envVar` defaults to the provider's standard variable, so the common case is
   * just `{ apiKey }`; passing `envVars` configures any custom variables.
   */
  set(
    provider: LLMProvider,
    input: { apiKey?: string; envVars?: Record<string, string> },
  ): ProviderCredentialsView[] {
    const secrets = loadSecrets();
    const current = secrets[provider] ?? {};

    const apiKey = input.apiKey?.trim();
    if (apiKey) {
      current[DEFAULT_KEY_ENV[provider]] = apiKey;
    }
    for (const [envVar, secret] of Object.entries(input.envVars ?? {})) {
      const name = envVar.trim();
      const value = typeof secret === 'string' ? secret.trim() : '';
      if (!name) {
        continue;
      }
      if (value) {
        current[name] = value;
      } else {
        // An empty value clears that variable.
        delete current[name];
      }
    }

    if (Object.keys(current).length > 0) {
      secrets[provider] = current;
    } else {
      delete secrets[provider];
    }
    saveSecrets(secrets);
    applyToEnvironment();
    return this.list();
  },

  /** Removes every API key for one provider and reapplies the environment. */
  clear(provider: LLMProvider): ProviderCredentialsView[] {
    const secrets = loadSecrets();
    delete secrets[provider];
    saveSecrets(secrets);
    applyToEnvironment();
    return this.list();
  },

  /** Called at startup so stored keys reach the provider runtimes. */
  applyToEnvironment,
};
