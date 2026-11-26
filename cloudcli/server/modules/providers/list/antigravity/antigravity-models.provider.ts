import { execFile } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

import { sessionsDb } from '@/modules/database/index.js';
import type { IProviderModels } from '@/shared/interfaces.js';
import type { ProviderCurrentActiveModel, ProviderModelsDefinition } from '@/shared/types.js';
import { AppError, buildDefaultProviderCurrentActiveModel } from '@/shared/utils.js';
import { readAntigravitySessionModel } from '@/modules/providers/list/antigravity/antigravity-client.js';

const execFileAsync = promisify(execFile);
const MODELS_CACHE_MS = 60_000;

/** Used by the Antigravity catalog and its tests to decode `agy models` tab-separated output. */
export function parseAntigravityCliModelsOutput(stdout: string): ProviderModelsDefinition {
  const options = new Map<string, { value: string; label: string }>();
  for (const line of stdout.split(/\r?\n/)) {
    const [rawId, ...name] = line.split('\t');
    const value = rawId.trim();
    const label = name.join('\t').trim();
    if (value && label && !/\s/.test(value)) {
      options.set(value, { value, label });
    }
  }
  const OPTIONS = [...options.values()];
  if (!OPTIONS.length) {
    throw new AppError('Antigravity CLI 未返回可用模型，请检查 agy models。', {
      code: 'ANTIGRAVITY_MODELS_INVALID_RESPONSE', statusCode: 502,
    });
  }
  return { OPTIONS, DEFAULT: OPTIONS[0].value };
}

/** Normalizes legacy CloudCLI internal tier names to full Antigravity client models. */
export function normalizeLegacyAntigravityModel(model: string | null | undefined): string | null {
  if (!model) return null;
  const trimmed = model.trim();
  if (trimmed === 'flash') return 'Gemini 3.8 Flash (High)';
  if (trimmed === 'pro') return 'Gemini 3.8 Pro (High)';
  if (trimmed === 'flash_lite') return 'Gemini 3.8 Flash (Medium)';
  return trimmed;
}

/** Provider registry model adapter for Antigravity's model catalog. */
export class AntigravityProviderModels implements IProviderModels {
  private cachedModels: ProviderModelsDefinition | null = null;
  private cacheExpiresAt = 0;
  private inFlightLoad: Promise<ProviderModelsDefinition> | null = null;

  private async loadModels(): Promise<ProviderModelsDefinition> {
    try {
      const options = { timeout: 30_000, maxBuffer: 2 * 1024 * 1024 };
      let stdout: string;
      try {
        ({ stdout } = await execFileAsync('agy', ['models'], options));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        // LaunchAgents may not inherit the shell's ~/.local/bin PATH.
        ({ stdout } = await execFileAsync(path.join(os.homedir(), '.local', 'bin', 'agy'), ['models'], options));
      }
      return parseAntigravityCliModelsOutput(stdout);
    } catch (error) {
      if (error instanceof AppError) throw error;
      throw new AppError('无法从 Antigravity CLI 获取模型，请确认已安装 agy 并登录。', {
        code: 'ANTIGRAVITY_MODELS_CLI_FAILED', statusCode: 502,
      });
    }
  }

  async getSupportedModels(): Promise<ProviderModelsDefinition> {
    if (this.cachedModels && Date.now() < this.cacheExpiresAt) return this.cachedModels;
    if (!this.inFlightLoad) {
      this.inFlightLoad = this.loadModels().then((models) => {
        this.cachedModels = models;
        this.cacheExpiresAt = Date.now() + MODELS_CACHE_MS;
        return models;
      }).finally(() => { this.inFlightLoad = null; });
    }
    return this.inFlightLoad;
  }

  /**
   * Resolves the model for an Antigravity conversation, reading from session
   * records or directly from Antigravity's transcript and database.
   */
  async getCurrentActiveModel(sessionId?: string): Promise<ProviderCurrentActiveModel> {
    if (sessionId?.trim()) {
      const session = sessionsDb.getSessionById(sessionId);
      if (session?.model) {
        const normalized = normalizeLegacyAntigravityModel(session.model) ?? session.model;
        if (normalized !== session.model) {
          sessionsDb.setSessionModel(sessionId, normalized);
        }
        return { model: normalized };
      }
      const conversationId = session?.provider_session_id || sessionId;
      const discovered = readAntigravitySessionModel(conversationId);
      if (discovered) {
        sessionsDb.setSessionModel(sessionId, discovered);
        return { model: discovered };
      }
    }
    return buildDefaultProviderCurrentActiveModel(await this.getSupportedModels());
  }
}
