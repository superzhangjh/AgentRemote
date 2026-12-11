import { AppError } from '@/shared/utils.js';
import type { IProviderSkills } from '@/shared/interfaces.js';
import type {
  LLMProvider,
  ProviderSkill,
  ProviderSkillCreateInput,
  ProviderSkillListOptions,
  ProviderSkillRemoveInput,
} from '@/shared/types.js';

/**
 * 网页版 Gemini 没有 CloudCLI 可发现的 skill 目录（Gems 在云端按账号管理），
 * 列表恒为空，写操作显式指回网页设置。
 */
export class GeminiWebSkillsProvider implements IProviderSkills {
  async listSkills(_options?: ProviderSkillListOptions): Promise<ProviderSkill[]> {
    return [];
  }

  async addSkills(_input: ProviderSkillCreateInput): Promise<ProviderSkill[]> {
    throw new AppError('Gemini 网页版的 Gems 请在 gemini.google.com 侧边栏中管理。', {
      code: 'GEMINI_WEB_SKILLS_CLOUD_MANAGED',
      statusCode: 400,
    });
  }

  async removeSkill(_input: ProviderSkillRemoveInput): Promise<{
    removed: boolean;
    provider: LLMProvider;
    directoryName: string;
  }> {
    throw new AppError('Gemini 网页版的 Gems 请在 gemini.google.com 侧边栏中管理。', {
      code: 'GEMINI_WEB_SKILLS_CLOUD_MANAGED',
      statusCode: 400,
    });
  }
}
