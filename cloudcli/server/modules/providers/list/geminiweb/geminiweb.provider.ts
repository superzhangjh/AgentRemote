import { AbstractProvider } from '@/modules/providers/shared/base/abstract.provider.js';
import { GeminiWebProviderAuth } from '@/modules/providers/list/geminiweb/geminiweb-auth.provider.js';
import { GeminiWebMcpProvider } from '@/modules/providers/list/geminiweb/geminiweb-mcp.provider.js';
import { GeminiWebProviderModels } from '@/modules/providers/list/geminiweb/geminiweb-models.provider.js';
import { geminiWebRuntime } from '@/modules/providers/list/geminiweb/geminiweb-runtime.provider.js';
import { GeminiWebSessionSynchronizer } from '@/modules/providers/list/geminiweb/geminiweb-session-synchronizer.provider.js';
import { GeminiWebSessionsProvider } from '@/modules/providers/list/geminiweb/geminiweb-sessions.provider.js';
import { GeminiWebSkillsProvider } from '@/modules/providers/list/geminiweb/geminiweb-skills.provider.js';
import type {
  IProviderAuth,
  IProviderModels,
  IProviderRuntime,
  IProviderSessionSynchronizer,
  IProviderSkills,
  IProviderSessions,
} from '@/shared/interfaces.js';

/**
 * Gemini 网页版 provider：CloudCLI 通过本地浏览器桥（gemini.google.com）
 * 收发回合，走网页订阅额度，没有桌面客户端的逐工具确认弹窗，锁屏/无人值守
 * 场景不受影响。
 */
export class GeminiWebProvider extends AbstractProvider {
  readonly runtime: IProviderRuntime = geminiWebRuntime;
  readonly models: IProviderModels = new GeminiWebProviderModels();
  readonly mcp = new GeminiWebMcpProvider();
  readonly auth: IProviderAuth = new GeminiWebProviderAuth();
  readonly skills: IProviderSkills = new GeminiWebSkillsProvider();
  readonly sessions: IProviderSessions = new GeminiWebSessionsProvider();
  readonly sessionSynchronizer: IProviderSessionSynchronizer = new GeminiWebSessionSynchronizer();

  constructor() {
    super('geminiweb');
  }
}
