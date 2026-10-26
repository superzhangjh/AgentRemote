import path from 'node:path';

import { McpProvider } from '@/modules/providers/shared/mcp/mcp.provider.js';
import type { McpScope, ProviderMcpServer, UpsertProviderMcpServerInput } from '@/shared/types.js';
import {
  AppError,
  readJsonConfig,
  readObjectRecord,
  readStringArray,
  readStringRecord,
  writeJsonConfig,
} from '@/shared/utils.js';
import { antigravityConfigHome } from '@/modules/providers/list/antigravity/antigravity-client.js';

/**
 * Antigravity MCP configuration.
 *
 * Antigravity reads one global `mcp_config.json` under
 * `~/.gemini/config/`; it has no per-project MCP file (project-specific
 * servers belong to plugins). Stdio servers use `command`/`args`/`env`, and
 * Streamable HTTP servers use `url` (legacy `serverUrl` is read as well).
 */
export class AntigravityMcpProvider extends McpProvider {
  constructor() {
    super('antigravity', ['user'], ['stdio', 'http']);
  }

  private settingsPath(): string {
    return path.join(antigravityConfigHome(), 'mcp_config.json');
  }

  /**
   * Antigravity only has global MCP configuration. A request for project scope
   * from the provider-agnostic "add to all agents" flow is stored globally,
   * which is the closest truthful mapping.
   */
  override async upsertServer(input: UpsertProviderMcpServerInput): Promise<ProviderMcpServer> {
    return super.upsertServer({ ...input, scope: 'user' });
  }

  override async removeServer(input: {
    name: string;
    scope?: McpScope;
    workspacePath?: string;
  }): Promise<{ removed: boolean; provider: 'antigravity'; name: string; scope: McpScope }> {
    const result = await super.removeServer({ ...input, scope: 'user' });
    return { ...result, provider: 'antigravity' };
  }

  protected async readScopedServers(_scope: McpScope): Promise<Record<string, unknown>> {
    const config = await readJsonConfig(this.settingsPath());
    return readObjectRecord(config.mcpServers) ?? {};
  }

  protected async writeScopedServers(
    _scope: McpScope,
    _workspacePath: string,
    servers: Record<string, unknown>,
  ): Promise<void> {
    const config = await readJsonConfig(this.settingsPath());
    config.mcpServers = servers;
    await writeJsonConfig(this.settingsPath(), config);
  }

  protected buildServerConfig(input: UpsertProviderMcpServerInput): Record<string, unknown> {
    if (input.transport === 'stdio') {
      if (!input.command?.trim()) {
        throw new AppError('command is required for stdio MCP servers.', {
          code: 'MCP_COMMAND_REQUIRED',
          statusCode: 400,
        });
      }

      return {
        command: input.command,
        args: input.args ?? [],
        ...(input.env && Object.keys(input.env).length > 0 ? { env: input.env } : {}),
      };
    }

    if (!input.url?.trim()) {
      throw new AppError('url is required for http MCP servers.', {
        code: 'MCP_URL_REQUIRED',
        statusCode: 400,
      });
    }

    return {
      url: input.url,
      ...(input.headers && Object.keys(input.headers).length > 0 ? { headers: input.headers } : {}),
    };
  }

  protected normalizeServerConfig(
    scope: McpScope,
    name: string,
    rawConfig: unknown,
  ): ProviderMcpServer | null {
    if (!rawConfig || typeof rawConfig !== 'object') {
      return null;
    }

    const config = rawConfig as Record<string, unknown>;
    if (typeof config.command === 'string') {
      return {
        provider: 'antigravity',
        name,
        scope,
        transport: 'stdio',
        command: config.command,
        args: readStringArray(config.args),
        env: readStringRecord(config.env),
      };
    }

    const url = typeof config.url === 'string'
      ? config.url
      : typeof config.serverUrl === 'string'
        ? config.serverUrl
        : '';
    if (url) {
      return {
        provider: 'antigravity',
        name,
        scope,
        transport: 'http',
        url,
        headers: readStringRecord(config.headers),
      };
    }

    return null;
  }
}
