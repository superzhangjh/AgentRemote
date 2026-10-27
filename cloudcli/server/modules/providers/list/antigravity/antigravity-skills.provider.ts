import path from 'node:path';

import { SkillsProvider } from '@/modules/providers/shared/skills/skills.provider.js';
import type { ProviderSkillSource } from '@/shared/types.js';
import { antigravityConfigHome } from '@/modules/providers/list/antigravity/antigravity-client.js';

/**
 * Skill discovery for Antigravity.
 *
 * Antigravity discovers workspace skills under `.agents/skills/` (plus its
 * supported spelling variants) and user skills under `~/.gemini/config/skills`.
 * Built-in skills are mounted by the app rather than discovered, so they are not
 * listed here.
 */
export class AntigravitySkillsProvider extends SkillsProvider {
  constructor() {
    super('antigravity');
  }

  protected async getSkillSources(workspacePath: string): Promise<ProviderSkillSource[]> {
    return [
      { scope: 'project', rootDir: path.join(workspacePath, '.agents', 'skills'), commandPrefix: '/' },
      { scope: 'project', rootDir: path.join(workspacePath, '.agent', 'skills'), commandPrefix: '/' },
      { scope: 'project', rootDir: path.join(workspacePath, '_agents', 'skills'), commandPrefix: '/' },
      { scope: 'project', rootDir: path.join(workspacePath, '_agent', 'skills'), commandPrefix: '/' },
      { scope: 'user', rootDir: path.join(antigravityConfigHome(), 'skills'), commandPrefix: '/' },
    ];
  }

  protected async getGlobalSkillSource(): Promise<ProviderSkillSource> {
    return {
      scope: 'user',
      rootDir: path.join(antigravityConfigHome(), 'skills'),
      commandPrefix: '/',
    };
  }
}
