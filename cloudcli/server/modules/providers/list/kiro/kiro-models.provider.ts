import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import type { IProviderModels } from '@/shared/interfaces.js';
import type {
  ProviderCurrentActiveModel,
  ProviderModelOption,
  ProviderModelsDefinition,
} from '@/shared/types.js';
import {
  buildDefaultProviderCurrentActiveModel,
  readObjectRecord,
} from '@/shared/utils.js';
import { KIRO_CLI_BIN } from '@/modules/providers/list/kiro/kiro-session-files.js';

const execFileAsync = promisify(execFile);

const MODELS_CACHE_TTL_MS = 5 * 60 * 1000;
const MODELS_CLI_TIMEOUT_MS = 10_000;

/**
 * Fallback catalog used when `kiro-cli chat --list-models -f json` is
 * unavailable (not logged in, or an older CLI). The live CLI catalog always
 * wins, because Kiro's available models depend on the signed-in plan.
 */
export const KIRO_PREDEFINED_MODELS: ProviderModelsDefinition = {
  OPTIONS: [
    {
      value: 'auto',
      label: 'Auto',
      description: 'Let Kiro choose the model for the task.',
    },
    { value: 'claude-sonnet-4.5', label: 'Claude Sonnet 4.5' },
    { value: 'claude-haiku-4.5', label: 'Claude Haiku 4.5' },
    { value: 'deepseek-3.2', label: 'DeepSeek 3.2' },
    { value: 'minimax-m2.5', label: 'MiniMax M2.5' },
    { value: 'glm-5', label: 'GLM-5' },
    { value: 'qwen3-coder-next', label: 'Qwen3 Coder Next' },
  ],
  DEFAULT: 'auto',
};

function formatModelLabel(modelId: string, displayName?: string): string {
  const trimmed = displayName?.trim() ?? '';
  if (trimmed && trimmed !== modelId) {
    return trimmed;
  }
  return modelId
    .split(/[-_]/)
    .map((segment) => (segment ? `${segment[0].toUpperCase()}${segment.slice(1)}` : segment))
    .join(' ');
}

/** Pulls the first array of model-like records out of an unknown JSON shape. */
function findModelArray(raw: unknown): unknown[] | null {
  if (Array.isArray(raw)) {
    return raw;
  }

  const record = readObjectRecord(raw);
  if (!record) {
    return null;
  }

  for (const key of ['models', 'items', 'availableModels', 'data', 'results']) {
    if (Array.isArray(record[key])) {
      return record[key] as unknown[];
    }
  }

  for (const value of Object.values(record)) {
    if (Array.isArray(value) && value.length > 0) {
      return value;
    }
    const nested = readObjectRecord(value);
    if (nested) {
      for (const nestedValue of Object.values(nested)) {
        if (Array.isArray(nestedValue) && nestedValue.length > 0) {
          return nestedValue;
        }
      }
    }
  }

  return null;
}

/**
 * Parses `kiro-cli chat --list-models -f json` into CloudCLI model options.
 *
 * Kiro has changed this payload shape across releases (flat arrays and
 * `{models:[...]}` envelopes are both in the wild), so every plausible id and
 * label field is accepted.
 */
export function parseKiroModelsOutput(stdout: string): ProviderModelsDefinition | null {
  const trimmed = stdout.trim();
  if (!trimmed) {
    return null;
  }

  let raw: unknown;
  try {
    raw = JSON.parse(trimmed);
  } catch {
    const start = trimmed.search(/[[{]/);
    if (start < 0) {
      return null;
    }
    try {
      raw = JSON.parse(trimmed.slice(start));
    } catch {
      return null;
    }
  }

  const list = findModelArray(raw);
  if (!list || list.length === 0) {
    return null;
  }

  const options: ProviderModelOption[] = [];
  const seen = new Set<string>();

  for (const item of list) {
    if (typeof item === 'string') {
      const value = item.trim();
      if (value && !seen.has(value)) {
        seen.add(value);
        options.push({ value, label: formatModelLabel(value) });
      }
      continue;
    }

    const record = readObjectRecord(item);
    if (!record) {
      continue;
    }

    const rawId = record.model_id
      ?? record.modelId
      ?? record.id
      ?? record.value
      ?? record.name;
    if (typeof rawId !== 'string' || !rawId.trim()) {
      continue;
    }
    const value = rawId.trim();
    if (seen.has(value)) {
      continue;
    }
    seen.add(value);

    const displayName = typeof record.model_name === 'string'
      ? record.model_name
      : typeof record.modelName === 'string'
        ? record.modelName
        : typeof record.displayName === 'string'
          ? record.displayName
          : typeof record.label === 'string'
            ? record.label
            : typeof record.name === 'string' && rawId !== record.name
              ? record.name
              : undefined;
    const description = typeof record.description === 'string' && record.description.trim()
      ? record.description.trim()
      : undefined;

    options.push({
      value,
      label: formatModelLabel(value, displayName),
      ...(description ? { description } : {}),
    });
  }

  if (options.length === 0) {
    return null;
  }

  // Keep `auto` first when the CLI reports it, and default to the CLI's own
  // default marker when one is present.
  const defaultFromCli = (() => {
    const record = readObjectRecord(raw);
    if (!record) return '';
    for (const key of ['default', 'defaultModel', 'default_model']) {
      if (typeof record[key] === 'string' && record[key].trim()) {
        return record[key].trim();
      }
    }
    return '';
  })();

  return {
    OPTIONS: options,
    DEFAULT: defaultFromCli && seen.has(defaultFromCli) ? defaultFromCli : options[0].value,
  };
}

/** Provider registry model adapter for Kiro models. */
export class KiroProviderModels implements IProviderModels {
  private cachedModels: ProviderModelsDefinition | null = null;
  private cacheExpiresAt = 0;
  private inFlightLoad: Promise<ProviderModelsDefinition> | null = null;

  private async loadModelsFromCli(): Promise<ProviderModelsDefinition> {
    try {
      const { stdout } = await execFileAsync(
        KIRO_CLI_BIN,
        ['chat', '--list-models', '-f', 'json'],
        {
          timeout: MODELS_CLI_TIMEOUT_MS,
          env: { ...process.env, KIRO_NO_AUTO_UPDATE: process.env.KIRO_NO_AUTO_UPDATE ?? '1' },
        },
      );
      return parseKiroModelsOutput(stdout) ?? KIRO_PREDEFINED_MODELS;
    } catch {
      return KIRO_PREDEFINED_MODELS;
    }
  }

  async getSupportedModels(): Promise<ProviderModelsDefinition> {
    if (this.cachedModels && Date.now() < this.cacheExpiresAt) {
      return this.cachedModels;
    }

    if (!this.inFlightLoad) {
      this.inFlightLoad = this.loadModelsFromCli()
        .then((models) => {
          this.cachedModels = models;
          this.cacheExpiresAt = Date.now() + MODELS_CACHE_TTL_MS;
          return models;
        })
        .finally(() => {
          this.inFlightLoad = null;
        });
    }

    return this.inFlightLoad;
  }

  async getCurrentActiveModel(): Promise<ProviderCurrentActiveModel> {
    // Kiro exposes the per-session model inside its conversation store, not in
    // a stable field shared by the v1 and v2 formats, so the catalog default is
    // the honest answer when the app has not recorded a model itself.
    return buildDefaultProviderCurrentActiveModel(await this.getSupportedModels());
  }
}
