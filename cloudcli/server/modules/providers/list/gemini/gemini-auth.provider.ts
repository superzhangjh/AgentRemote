import { readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import spawn from 'cross-spawn';

import type { IProviderAuth } from '@/shared/interfaces.js';
import type { ProviderAuthStatus } from '@/shared/types.js';

const GEMINI_HOME = path.join(process.env.GEMINI_CLI_HOME?.trim() || os.homedir(), '.gemini');

type GeminiSettings = {
  security?: {
    auth?: {
      selectedType?: string;
    };
  };
};

/** Reads `~/.gemini/settings.json`, tolerating a missing or malformed file. */
async function readGeminiSettings(): Promise<GeminiSettings> {
  try {
    const parsed = JSON.parse(await readFile(path.join(GEMINI_HOME, 'settings.json'), 'utf8')) as unknown;
    return parsed && typeof parsed === 'object' ? (parsed as GeminiSettings) : {};
  } catch {
    return {};
  }
}

/** Reads the Google account Gemini CLI last signed in with. */
async function readActiveGoogleAccount(): Promise<string | null> {
  try {
    const parsed = JSON.parse(await readFile(path.join(GEMINI_HOME, 'google_accounts.json'), 'utf8')) as {
      active?: unknown;
    };
    return typeof parsed.active === 'string' && parsed.active.trim() ? parsed.active.trim() : null;
  } catch {
    return null;
  }
}

/** True when either the keychain fallback file or the legacy OAuth file exists. */
async function hasStoredOAuthCredentials(): Promise<boolean> {
  for (const fileName of ['gemini-credentials.json', 'oauth_creds.json']) {
    try {
      await readFile(path.join(GEMINI_HOME, fileName));
      return true;
    } catch {
      // Try the next storage format.
    }
  }
  return false;
}

/** Installation and login status for the Gemini CLI. */
export class GeminiProviderAuth implements IProviderAuth {
  /** Checks whether the `gemini` CLI is available on this host. */
  private checkInstalled(): boolean {
    try {
      const result = spawn.sync('gemini', ['--version'], { stdio: 'ignore', timeout: 5000 });
      return !result.error && result.status === 0;
    } catch {
      return false;
    }
  }

  /**
   * Reports installation and authentication state.
   *
   * Gemini CLI resolves credentials at startup from the environment (API key,
   * Vertex AI) or from its OAuth store. The selected auth type in
   * `settings.json` decides which of those the CLI will actually use, so the
   * status mirrors that precedence instead of guessing from one file.
   */
  async getStatus(): Promise<ProviderAuthStatus> {
    const installed = this.checkInstalled();
    if (!installed) {
      return {
        installed: false,
        provider: 'gemini',
        authenticated: false,
        email: null,
        method: null,
        error: 'Gemini CLI is not installed',
      };
    }

    const settings = await readGeminiSettings();
    const selectedType = settings.security?.auth?.selectedType?.trim() ?? '';
    const email = await readActiveGoogleAccount();

    const apiKey = process.env.GEMINI_API_KEY?.trim() || process.env.GOOGLE_API_KEY?.trim() || '';
    if (apiKey) {
      return {
        installed,
        provider: 'gemini',
        authenticated: true,
        email: email ?? 'GEMINI_API_KEY',
        method: 'api_key',
      };
    }

    const usesVertex =
      selectedType === 'vertex-ai'
      || selectedType === 'compute-default-credentials'
      || process.env.GOOGLE_GENAI_USE_VERTEXAI === 'true'
      || process.env.GOOGLE_GENAI_USE_VERTEXAI === '1';

    if (usesVertex) {
      return {
        installed,
        provider: 'gemini',
        authenticated: true,
        email: process.env.GOOGLE_CLOUD_PROJECT?.trim() || 'Vertex AI',
        method: 'vertex',
      };
    }

    if (selectedType === 'gemini-api-key') {
      return {
        installed,
        provider: 'gemini',
        authenticated: false,
        email: null,
        method: null,
        error: 'Gemini CLI is set to API-key auth but GEMINI_API_KEY is not configured',
      };
    }

    const hasCredentials = await hasStoredOAuthCredentials();
    if (hasCredentials || email) {
      return {
        installed,
        provider: 'gemini',
        authenticated: true,
        email,
        method: 'oauth',
      };
    }

    return {
      installed,
      provider: 'gemini',
      authenticated: false,
      email: null,
      method: null,
      error: 'Not logged in. Run `gemini` and choose Login with Google, or save a GEMINI_API_KEY.',
    };
  }
}
