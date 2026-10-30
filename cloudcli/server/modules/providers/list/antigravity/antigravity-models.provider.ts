import { sessionsDb } from '@/modules/database/index.js';
import type { IProviderModels } from '@/shared/interfaces.js';
import type { ProviderCurrentActiveModel, ProviderModelsDefinition } from '@/shared/types.js';
import { buildDefaultProviderCurrentActiveModel } from '@/shared/utils.js';
import { readAntigravitySessionModel } from '@/modules/providers/list/antigravity/antigravity-client.js';

/**
 * Model tiers and models exposed by the Antigravity client.
 */
export const ANTIGRAVITY_PREDEFINED_MODELS: ProviderModelsDefinition = {
  OPTIONS: [
    {
      value: 'Gemini 3.8 Flash (High)',
      label: 'Gemini 3.8 Flash (High)',
      description: 'Fast, highly capable model with high reasoning effort (Antigravity default).',
    },
    {
      value: 'Gemini 3.8 Flash (Medium)',
      label: 'Gemini 3.8 Flash (Medium)',
      description: 'Fast and balanced model with medium reasoning effort.',
    },
    {
      value: 'Gemini 3.8 Pro (High)',
      label: 'Gemini 3.8 Pro (High)',
      description: 'Highest capability model for complex multi-step reasoning.',
    },
    {
      value: 'Claude Sonnet 4.6 (Thinking)',
      label: 'Claude Sonnet 4.6 (Thinking)',
      description: 'Anthropic Claude Sonnet with extended thinking.',
    },
    {
      value: 'Claude Opus 4.6 (Thinking)',
      label: 'Claude Opus 4.6 (Thinking)',
      description: 'Anthropic Claude Opus with deep reasoning.',
    },
  ],
  DEFAULT: 'Gemini 3.8 Flash (High)',
};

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
  async getSupportedModels(): Promise<ProviderModelsDefinition> {
    return ANTIGRAVITY_PREDEFINED_MODELS;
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
    return buildDefaultProviderCurrentActiveModel(ANTIGRAVITY_PREDEFINED_MODELS);
  }
}
