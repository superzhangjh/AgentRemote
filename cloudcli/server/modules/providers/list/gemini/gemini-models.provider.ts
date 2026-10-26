import type { IProviderModels } from '@/shared/interfaces.js';
import type { ProviderCurrentActiveModel, ProviderModelsDefinition } from '@/shared/types.js';
import { buildDefaultProviderCurrentActiveModel } from '@/shared/utils.js';

import { GeminiSessionsProvider } from '@/modules/providers/list/gemini/gemini-sessions.provider.js';

/**
 * Curated Gemini CLI catalog.
 *
 * `auto`, `pro`, `flash` and `flash-lite` are the CLI's own aliases, so they
 * keep working when Google promotes a new default model without a CloudCLI
 * release. The concrete names are the stable 2.5 family. Users can add any
 * other `--model` value through the custom model library.
 */
export const GEMINI_PREDEFINED_MODELS: ProviderModelsDefinition = {
  OPTIONS: [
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
    { value: 'gemini-2.5-pro', label: 'Gemini 2.5 Pro' },
    { value: 'gemini-2.5-flash', label: 'Gemini 2.5 Flash' },
    { value: 'gemini-2.5-flash-lite', label: 'Gemini 2.5 Flash-Lite' },
  ],
  DEFAULT: 'auto',
};

/** Provider registry model adapter for Gemini models and session metadata. */
export class GeminiProviderModels implements IProviderModels {
  private readonly sessions = new GeminiSessionsProvider();

  async getSupportedModels(): Promise<ProviderModelsDefinition> {
    return GEMINI_PREDEFINED_MODELS;
  }

  async getCurrentActiveModel(sessionId?: string): Promise<ProviderCurrentActiveModel> {
    const normalizedSessionId = typeof sessionId === 'string' ? sessionId.trim() : '';
    if (!normalizedSessionId) {
      return buildDefaultProviderCurrentActiveModel(GEMINI_PREDEFINED_MODELS);
    }

    try {
      const model = await this.sessions.readLastModel(normalizedSessionId);
      if (model) {
        return { model };
      }
    } catch {
      // Fall through to the curated default when the session log cannot be read.
    }

    return buildDefaultProviderCurrentActiveModel(GEMINI_PREDEFINED_MODELS);
  }
}
