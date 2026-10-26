import path from 'node:path';

import { SkillsProvider } from '@/modules/providers/shared/skills/skills.provider.js';
import type { ProviderSkillSource } from '@/shared/types.js';

import { GEMINI_HOME, GEMINI_USER_HOME } from '@/modules/providers/list/gemini/gemini-session-files.js';

/**
 * Skill discovery for Gemini CLI.
 *
 * Gemini loads user skills from `~/.gemini/skills` and `~/.agents/skills`, and
 * trusted workspace skills from `<workspace>/.gemini/skills` and
 * `<workspace>/.agents/skills`. Skills are invoked with `/skill-name`.
 */
export class GeminiSkillsProvider extends SkillsProvider {
  constructor() {
    super('gemini');
  }

  protected async getSkillSources(workspacePath: string): Promise<ProviderSkillSource[]> {
    return [
      {
        scope: 'project',
        rootDir: path.join(workspacePath, '.gemini', 'skills'),
        commandPrefix: '/',
      },
      {
        scope: 'project',
        rootDir: path.join(workspacePath, '.agents', 'skills'),
        commandPrefix: '/',
      },
      {
        scope: 'user',
        rootDir: path.join(GEMINI_HOME, 'skills'),
        commandPrefix: '/',
      },
      {
        scope: 'user',
        rootDir: path.join(GEMINI_USER_HOME, '.agents', 'skills'),
        commandPrefix: '/',
      },
    ];
  }

  protected async getGlobalSkillSource(): Promise<ProviderSkillSource> {
    return {
      scope: 'user',
      rootDir: path.join(GEMINI_HOME, 'skills'),
      commandPrefix: '/',
    };
  }
}
