import type { IProviderModels } from '@/shared/interfaces.js';
import type { ProviderCurrentActiveModel, ProviderModelsDefinition } from '@/shared/types.js';
import { buildDefaultProviderCurrentActiveModel } from '@/shared/utils.js';

/**
 * Model tiers exposed by the Antigravity Agent API.
 *
 * Antigravity names models by tier rather than by a concrete Gemini id; the app
 * resolves each tier to the current model for the signed-in account.
 */
export const ANTIGRAVITY_PREDEFINED_MODELS: ProviderModelsDefinition = {
  OPTIONS: [
    {
      value: 'flash',
      label: 'Gemini Flash',
      description: 'Balanced speed and capability (Antigravity default).',
    },
    {
      value: 'pro',
      label: 'Gemini Pro',
      description: 'Highest capability for long, complex coding tasks.',
    },
    {
      value: 'flash_lite',
      label: 'Gemini Flash-Lite',
      description: 'Fastest and cheapest tier for small edits.',
    },
  ],
  DEFAULT: 'flash',
};

/** Provider registry model adapter for Antigravity's tier-based catalog. */
export class AntigravityProviderModels implements IProviderModels {
  async getSupportedModels(): Promise<ProviderModelsDefinition> {
    return ANTIGRAVITY_PREDEFINED_MODELS;
  }

  /**
   * Antigravity stores a placeholder model id in step metadata, which cannot be
   * mapped back to a tier without the app's account-specific model table. The
   * catalog default is therefore the stable answer for sessions discovered on
   * disk; app-created sessions keep the model selected in the composer.
   */
  async getCurrentActiveModel(_sessionId?: string): Promise<ProviderCurrentActiveModel> {
    return buildDefaultProviderCurrentActiveModel(ANTIGRAVITY_PREDEFINED_MODELS);
  }
}
