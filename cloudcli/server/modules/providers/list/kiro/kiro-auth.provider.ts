import spawn from 'cross-spawn';

import type { IProviderAuth } from '@/shared/interfaces.js';
import type { ProviderAuthStatus } from '@/shared/types.js';
import { KIRO_CLI_BIN } from '@/modules/providers/list/kiro/kiro-session-files.js';

const AUTH_TIMEOUT_MS = 6_000;

type KiroWhoAmI = {
  authenticated: boolean;
  email: string | null;
  method: string | null;
  error?: string;
};

/** Installation and login status for the Kiro CLI. */
export class KiroProviderAuth implements IProviderAuth {
  /** Checks whether the `kiro-cli` binary is available on this host. */
  private checkInstalled(): boolean {
    try {
      const result = spawn.sync(KIRO_CLI_BIN, ['--version'], { stdio: 'ignore', timeout: 5000 });
      return !result.error && result.status === 0;
    } catch {
      return false;
    }
  }

  /**
   * Reports install and authentication state.
   *
   * `KIRO_API_KEY` short-circuits the check; otherwise the CLI's own `whoami`
   * command is the source of truth for the active profile.
   */
  async getStatus(): Promise<ProviderAuthStatus> {
    const installed = this.checkInstalled();
    if (!installed) {
      return {
        installed: false,
        provider: 'kiro',
        authenticated: false,
        email: null,
        method: null,
        error: 'Kiro CLI is not installed',
      };
    }

    const apiKey = process.env.KIRO_API_KEY?.trim() ?? '';
    if (apiKey) {
      return {
        installed,
        provider: 'kiro',
        authenticated: true,
        email: 'KIRO_API_KEY',
        method: 'api_key',
      };
    }

    const whoami = await this.checkWhoAmI();

    return {
      installed,
      provider: 'kiro',
      authenticated: whoami.authenticated,
      email: whoami.email,
      method: whoami.method,
      error: whoami.authenticated
        ? undefined
        : whoami.error || 'Not logged in. Run `kiro-cli login`, or set KIRO_API_KEY.',
    };
  }

  /** Runs `kiro-cli whoami` and parses the signed-in identity. */
  private checkWhoAmI(): Promise<KiroWhoAmI> {
    return new Promise((resolve) => {
      let completed = false;
      let child: ReturnType<typeof spawn> | undefined;

      const finish = (result: KiroWhoAmI): void => {
        if (completed) {
          return;
        }
        completed = true;
        clearTimeout(timeout);
        resolve(result);
      };

      const timeout = setTimeout(() => {
        child?.kill();
        finish({ authenticated: false, email: null, method: null, error: 'Command timeout' });
      }, AUTH_TIMEOUT_MS);

      try {
        child = spawn(KIRO_CLI_BIN, ['whoami']);
      } catch {
        finish({ authenticated: false, email: null, method: null, error: 'Kiro CLI not found' });
        return;
      }

      let stdout = '';
      let stderr = '';

      child.stdout?.on('data', (data: Buffer) => {
        stdout += data.toString();
      });
      child.stderr?.on('data', (data: Buffer) => {
        stderr += data.toString();
      });

      child.on('close', (code) => {
        const output = `${stdout}\n${stderr}`.trim();
        if (/not logged in/i.test(output)) {
          finish({ authenticated: false, email: null, method: null, error: 'Not logged in' });
          return;
        }

        const emailMatch = output.match(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/);
        if (code === 0) {
          finish({
            authenticated: true,
            email: emailMatch?.[0] ?? null,
            method: 'kiro-cli',
          });
          return;
        }

        finish({
          authenticated: false,
          email: emailMatch?.[0] ?? null,
          method: null,
          error: output || 'Not logged in',
        });
      });

      child.on('error', () => {
        finish({ authenticated: false, email: null, method: null, error: 'Kiro CLI not found' });
      });
    });
  }
}
