import type { IProviderModels } from '@/shared/interfaces.js';
import type {
  ProviderCurrentActiveModel,
  ProviderModelsDefinition,
} from '@/shared/types.js';
import { buildDefaultProviderCurrentActiveModel } from '@/shared/utils.js';

/**
 * Gemini 网页版没有程序化模型切换入口（模型跟随 gemini.google.com 当前会话
 * 设置），所以目录只暴露一个"跟随网页"选项，占住 composer 的模型菜单。
 */
export const GEMINI_WEB_PREDEFINED_MODELS: ProviderModelsDefinition = {
  OPTIONS: [
    {
      value: 'default',
      label: '跟随网页设置',
      description: '使用 gemini.google.com 会话当前选中的模型（在网页里切换）。',
    },
  ],
  DEFAULT: 'default',
};

/** Provider registry model adapter for the Gemini web bridge. */
export class GeminiWebProviderModels implements IProviderModels {
  async getSupportedModels(): Promise<ProviderModelsDefinition> {
    return GEMINI_WEB_PREDEFINED_MODELS;
  }

  async getCurrentActiveModel(): Promise<ProviderCurrentActiveModel> {
    return buildDefaultProviderCurrentActiveModel(GEMINI_WEB_PREDEFINED_MODELS);
  }
}
