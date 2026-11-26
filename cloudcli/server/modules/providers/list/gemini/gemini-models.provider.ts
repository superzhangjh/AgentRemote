import { execFile } from 'node:child_process';
import { stat } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

import type { IProviderModels } from '@/shared/interfaces.js';
import type {
  ProviderCurrentActiveModel,
  ProviderModelOption,
  ProviderModelsDefinition,
} from '@/shared/types.js';
import { buildDefaultProviderCurrentActiveModel, readObjectRecord } from '@/shared/utils.js';
import { GEMINI_HOME } from '@/modules/providers/list/gemini/gemini-session-files.js';
import { GeminiSessionsProvider } from '@/modules/providers/list/gemini/gemini-sessions.provider.js';

const execFileAsync = promisify(execFile);

const MODELS_CACHE_TTL_MS = 5 * 60 * 1000;
const MODELS_CLI_TIMEOUT_MS = 8_000;

/**
 * Curated Gemini CLI aliases that remain valid across CLI updates even when
 * `gemini models list` only returns concrete model IDs plus `auto`.
 */
const GEMINI_ALIAS_OPTIONS: readonly ProviderModelOption[] = [
  {
    value: 'auto',
    label: 'Auto',
    description: 'Let Gemini CLI choose the best model for the task.',
  },
  {
    value: 'pro',
    label: 'Pro',
    description: 'Gemini CLI resolves this to the latest available Pro model.',
  },
  {
    value: 'flash',
    label: 'Flash',
    description: 'Faster responses for most coding tasks.',
  },
  {
    value: 'flash-lite',
    label: 'Flash-Lite',
    description: 'Lowest-latency model for small edits.',
  },
];

/**
 * Curated Gemini CLI fallback catalog used when `gemini models list -o json`
 * is unavailable (older CLI versions or CLI not yet installed).
 */
export const GEMINI_PREDEFINED_MODELS: ProviderModelsDefinition = {
  OPTIONS: [
    ...GEMINI_ALIAS_OPTIONS,
    { value: 'gemini-3.5-flash', label: 'Gemini 3.5 Flash' },
    { value: 'gemini-3.1-pro-preview', label: 'Gemini 3.1 Pro Preview' },
    { value: 'gemini-3.1-flash-lite', label: 'Gemini 3.1 Flash-Lite' },
    { value: 'gemini-3-pro-preview', label: 'Gemini 3 Pro Preview' },
    { value: 'gemini-3-flash-preview', label: 'Gemini 3 Flash Preview' },
    { value: 'gemini-2.5-pro', label: 'Gemini 2.5 Pro' },
    { value: 'gemini-2.5-flash', label: 'Gemini 2.5 Flash' },
    { value: 'gemini-2.5-flash-lite', label: 'Gemini 2.5 Flash-Lite' },
  ],
  DEFAULT: 'auto',
};

/** Formats raw model slugs like `gemini-3.5-flash` into readable UI labels. */
function formatGeminiModelLabel(modelId: string, displayName?: string): string {
  const trimmedDisplay = displayName?.trim() ?? '';
  if (trimmedDisplay && trimmedDisplay !== modelId) {
    return trimmedDisplay;
  }
  return modelId
    .split('-')
    .map((segment) => (segment ? `${segment[0].toUpperCase()}${segment.slice(1)}` : segment))
    .join(' ');
}

/**
 * Parses stdout from `gemini models list -o json` into CloudCLI model options,
 * preserving the CLI's live model catalog and merging Gemini's built-in aliases.
 */
export function parseGeminiCliModelsOutput(stdout: string): ProviderModelsDefinition | null {
  const trimmed = stdout.trim();
  if (!trimmed) {
    return null;
  }

  let rawList: unknown;
  try {
    rawList = JSON.parse(trimmed);
  } catch {
    const start = trimmed.indexOf('[');
    const end = trimmed.lastIndexOf(']');
    if (start < 0 || end <= start) {
      return null;
    }
    try {
      rawList = JSON.parse(trimmed.slice(start, end + 1));
    } catch {
      return null;
    }
  }

  if (!Array.isArray(rawList) || rawList.length === 0) {
    return null;
  }

  const cliOptions: ProviderModelOption[] = [];
  const seen = new Set<string>();

  for (const item of rawList) {
    const record = readObjectRecord(item);
    if (!record) {
      continue;
    }
    const rawId = typeof record.modelId === 'string'
      ? record.modelId
      : typeof record.id === 'string'
        ? record.id
        : '';
    const value = rawId.trim();
    if (!value || seen.has(value)) {
      continue;
    }
    seen.add(value);

    const displayName = typeof record.displayName === 'string'
      ? record.displayName
      : typeof record.name === 'string'
        ? record.name
        : undefined;
    const description = typeof record.description === 'string' && record.description.trim()
      ? record.description.trim()
      : undefined;

    cliOptions.push({
      value,
      label: formatGeminiModelLabel(value, displayName),
      ...(description ? { description } : {}),
    });
  }

  if (cliOptions.length === 0) {
    return null;
  }

  // Place `auto` first (preferring CLI's live description), then the remaining
  // CLI aliases, then all concrete models reported by the installed CLI.
  const merged: ProviderModelOption[] = [];
  const added = new Set<string>();
  const cliByValue = new Map(cliOptions.map((option) => [option.value, option]));

  for (const alias of GEMINI_ALIAS_OPTIONS) {
    const liveAlias = cliByValue.get(alias.value);
    merged.push(liveAlias ?? alias);
    added.add(alias.value);
  }

  for (const option of cliOptions) {
    if (!added.has(option.value)) {
      merged.push(option);
      added.add(option.value);
    }
  }

  const defaultModel = merged.some((option) => option.value === 'auto')
    ? 'auto'
    : merged[0].value;

  return {
    OPTIONS: merged,
    DEFAULT: defaultModel,
  };
}

/** Provider registry model adapter for Gemini models and session metadata. */
export class GeminiProviderModels implements IProviderModels {
  private readonly sessions = new GeminiSessionsProvider();
  private cachedModels: ProviderModelsDefinition | null = null;
  private cacheExpiresAt = 0;
  private cachedSettingsStamp = '';
  private inFlightLoad: Promise<ProviderModelsDefinition> | null = null;

  private async readSettingsStamp(): Promise<string> {
    try {
      const info = await stat(path.join(GEMINI_HOME, 'settings.json'));
      return `${info.mtimeMs}:${info.size}`;
    } catch {
      return '';
    }
  }

  private async loadModelsFromCli(): Promise<ProviderModelsDefinition> {
    try {
      const { stdout } = await execFileAsync(
        'gemini',
        ['models', 'list', '-o', 'json'],
        { timeout: MODELS_CLI_TIMEOUT_MS, env: { ...process.env } },
      );
      return parseGeminiCliModelsOutput(stdout) ?? GEMINI_PREDEFINED_MODELS;
    } catch {
      return GEMINI_PREDEFINED_MODELS;
    }
  }

  async getSupportedModels(): Promise<ProviderModelsDefinition> {
    const now = Date.now();
    const settingsStamp = await this.readSettingsStamp();
    if (
      this.cachedModels
      && now < this.cacheExpiresAt
      && settingsStamp === this.cachedSettingsStamp
    ) {
      return this.cachedModels;
    }

    if (!this.inFlightLoad) {
      this.inFlightLoad = this.loadModelsFromCli()
        .then((models) => {
          this.cachedModels = models;
          this.cachedSettingsStamp = settingsStamp;
          this.cacheExpiresAt = Date.now() + MODELS_CACHE_TTL_MS;
          return models;
        })
        .finally(() => {
          this.inFlightLoad = null;
        });
    }

    return this.inFlightLoad;
  }

  async getCurrentActiveModel(sessionId?: string): Promise<ProviderCurrentActiveModel> {
    const normalizedSessionId = typeof sessionId === 'string' ? sessionId.trim() : '';
    if (!normalizedSessionId) {
      return buildDefaultProviderCurrentActiveModel(await this.getSupportedModels());
    }

    try {
      const model = await this.sessions.readLastModel(normalizedSessionId);
      if (model) {
        return { model };
      }
    } catch {
      // Fall through to the curated default when the session log cannot be read.
    }

    return buildDefaultProviderCurrentActiveModel(await this.getSupportedModels());
  }
}
