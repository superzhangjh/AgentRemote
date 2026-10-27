import type { IProviderAuth } from '@/shared/interfaces.js';
import type { ProviderAuthStatus } from '@/shared/types.js';
import {
  discoverAntigravityConnection,
  isAntigravityInstalled,
  readAntigravityUser,
} from '@/modules/providers/list/antigravity/antigravity-client.js';

/**
 * Installation and account status for the Antigravity desktop agent.
 *
 * Antigravity owns its OAuth session; CloudCLI never handles those credentials.
 * The runtime can only work while the app (and its language server) is running,
 * so "not running" is reported as an actionable unauthenticated state rather
 * than as a missing installation.
 */
export class AntigravityProviderAuth implements IProviderAuth {
  async getStatus(): Promise<ProviderAuthStatus> {
    const installed = await isAntigravityInstalled();
    if (!installed) {
      return {
        installed: false,
        provider: 'antigravity',
        authenticated: false,
        email: null,
        method: null,
        error: 'Antigravity is not installed',
      };
    }

    const connection = await discoverAntigravityConnection();
    if (!connection) {
      return {
        installed,
        provider: 'antigravity',
        authenticated: false,
        email: null,
        method: null,
        error: 'Antigravity 未运行。首次发送消息时会自动启动，或请手动打开 Antigravity 应用。',
      };
    }

    const user = await readAntigravityUser(connection);
    if (!user) {
      return {
        installed,
        provider: 'antigravity',
        authenticated: false,
        email: null,
        method: null,
        error: 'Antigravity 尚未登录。请在 Antigravity 应用中完成 Google 登录。',
      };
    }

    return {
      installed,
      provider: 'antigravity',
      authenticated: true,
      email: user.email,
      method: 'app',
    };
  }
}
