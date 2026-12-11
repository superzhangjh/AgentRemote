import { AppError } from '@/shared/utils.js';
import type { McpScope, ProviderMcpServer, UpsertProviderMcpServerInput } from '@/shared/types.js';
import type { IProviderMcp } from '@/shared/interfaces.js';
import type { LLMProvider } from '@/shared/types.js';

/**
 * Gemini 网页版的 MCP 连接器（含本仓库的 gemini-mcp）在 gemini.google.com
 * 网页设置里以账号为单位管理，本地没有配置文件可读写。这里返回空目录并把
 * 写操作显式指回网页设置，避免前端把本 provider 当成可编辑 MCP 的对象。
 */
export class GeminiWebMcpProvider implements IProviderMcp {
  async listServers(): Promise<Record<McpScope, ProviderMcpServer[]>> {
    return { user: [], project: [], local: [] };
  }

  async listServersForScope(): Promise<ProviderMcpServer[]> {
    return [];
  }

  async upsertServer(_input: UpsertProviderMcpServerInput): Promise<ProviderMcpServer> {
    throw new AppError('Gemini 网页版的 MCP 连接器请在 gemini.google.com → 设置 → 连接的应用 中管理。', {
      code: 'GEMINI_WEB_MCP_CLOUD_MANAGED',
      statusCode: 400,
    });
  }

  async removeServer(_input: { name: string; scope?: McpScope; workspacePath?: string }): Promise<{
    removed: boolean;
    provider: LLMProvider;
    name: string;
    scope: McpScope;
  }> {
    throw new AppError('Gemini 网页版的 MCP 连接器请在 gemini.google.com → 设置 → 连接的应用 中管理。', {
      code: 'GEMINI_WEB_MCP_CLOUD_MANAGED',
      statusCode: 400,
    });
  }
}
