import type { IProviderAuth } from '@/shared/interfaces.js';
import type { ProviderAuthStatus } from '@/shared/types.js';

import { getGeminiWebBridgeStatus } from './geminiweb-bridge-status.js';

/** 登录与安装状态：安装=浏览器桥可运行，登录=网页会话有效。 */
export class GeminiWebProviderAuth implements IProviderAuth {
  async getStatus(): Promise<ProviderAuthStatus> {
    const status = await getGeminiWebBridgeStatus();
    if (!status.installed) {
      return {
        installed: false,
        provider: 'geminiweb',
        authenticated: false,
        email: null,
        method: null,
        error: '本机未找到 Chrome，无法运行 Gemini 网页桥',
      };
    }

    if (status.health?.ready) {
      if (status.health.loggedIn) {
        return {
          installed: true,
          provider: 'geminiweb',
          authenticated: true,
          email: null,
          method: 'web-session',
        };
      }
      return {
        installed: true,
        provider: 'geminiweb',
        authenticated: false,
        email: null,
        method: null,
        error: '尚未登录 Google 账号：点击「打开登录窗口」在浏览器里完成登录',
      };
    }

    return {
      installed: true,
      provider: 'geminiweb',
      authenticated: false,
      email: null,
      method: null,
      error: '桥未运行：首次发送消息或点击「打开登录窗口」时会自动启动并弹出登录页',
    };
  }
}
