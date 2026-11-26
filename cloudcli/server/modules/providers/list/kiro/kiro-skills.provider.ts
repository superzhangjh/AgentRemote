import os from 'node:os';
import path from 'node:path';

import { SkillsProvider } from '@/modules/providers/shared/skills/skills.provider.js';
import type { ProviderSkillSource } from '@/shared/types.js';
import { KIRO_HOME } from '@/modules/providers/list/kiro/kiro-session-files.js';

/**
 * Skill discovery for Kiro CLI.
 *
 * Kiro loads workspace skills from `<workspace>/.kiro/skills` and user skills
 * from `~/.kiro/skills`; `.agents/skills` is also honoured so skills shared
 * with the other agent CLIs stay discoverable.
 */
export class KiroSkillsProvider extends SkillsProvider {
  constructor() {
    super('kiro');
  }

  protected async getSkillSources(workspacePath: string): Promise<ProviderSkillSource[]> {
    return [
      {
        scope: 'project',
        rootDir: path.join(workspacePath, '.kiro', 'skills'),
        commandPrefix: '/',
      },
      {
        scope: 'project',
        rootDir: path.join(workspacePath, '.agents', 'skills'),
        commandPrefix: '/',
      },
      {
        scope: 'user',
        rootDir: path.join(KIRO_HOME, 'skills'),
        commandPrefix: '/',
      },
      {
        scope: 'user',
        rootDir: path.join(os.homedir(), '.agents', 'skills'),
        commandPrefix: '/',
      },
    ];
  }

  protected async getGlobalSkillSource(): Promise<ProviderSkillSource> {
    return {
      scope: 'user',
      rootDir: path.join(KIRO_HOME, 'skills'),
      commandPrefix: '/',
    };
  }
}
