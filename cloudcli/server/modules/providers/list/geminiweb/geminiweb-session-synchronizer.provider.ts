import type { IProviderSessionSynchronizer } from '@/shared/interfaces.js';

/**
 * 网页版会话由 runtime 在每个回合创建时直接写入 CloudCLI 的 sessions 表
 * （providerSessionId = 网页 conversationId），数据库本身就是持久层；
 * 没有需要从文件系统补索引的外部产物，同步器保持空实现。
 */
export class GeminiWebSessionSynchronizer implements IProviderSessionSynchronizer {
  async synchronize(): Promise<number> {
    return 0;
  }

  async synchronizeFile(_filePath: string): Promise<string | null> {
    return null;
  }
}
