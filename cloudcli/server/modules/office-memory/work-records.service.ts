import { randomUUID } from 'node:crypto';

import { workRecordsDb } from '@/modules/database/index.js';
import type { WorkRecordRow } from '@/modules/database/index.js';
import type { OfficeMemorySettings, WorkRecordTagView, WorkRecordView } from '@/shared/types.js';

import { probeAiMemory, writeAiMemoryPage } from './ai-memory.client.js';
import { searchAiMemory } from './ai-memory.client.js';
import { DEFAULT_VAULT_PATH, normalizeTag, renderHandoffNote, renderTagManual, renderWorkRecordNote, resolveVaultPath, storeVaultPath, writeVaultNote } from './vault.service.js';

/** Input the scheduler passes when a worker publishes its delivery. */
export type CreateWorkRecordInput = {
  taskId: string;
  /** The task's owner; drives which user preference resolves the vault path. */
  userId: number | null;
  workItemId: string | null;
  sessionId: string | null;
  roleId: string | null;
  employeeName: string | null;
  provider: string | null;
  /** Work item title, used both as record title fallback and note field. */
  workItemTitle: string | null;
  taskTitle: string | null;
  branch: string | null;
  summary: string | null;
  files: string | null;
  tests: string | null;
  projectPath: string | null;
  tokensUsed: number;
};

/** Result of a record write: what the scheduler attaches to its timeline event. */
export type WorkRecordOutcome = {
  recordId: string;
  tags: string[];
  vaultPath: string | null;
};

/** Directory names too generic to be useful tags; other directory levels are still added. */
const GENERIC_DIRS = ['src', 'server', 'client', 'app', 'lib', 'packages', 'modules', 'components', 'services', 'utils', 'node_modules', 'dist', 'build', 'test', 'tests'];

/** Maximum tags kept per record so a rambling delivery cannot spam the vault. */
const MAX_TAGS = 8;

/** Maximum generic-name directory levels skipped while deriving file tags. */
const MAX_GENERIC_SKIP = 2;

/**
 * Creates the office-memory service used by the Tasks module.
 *
 * Everything about where memory lives — the Obsidian vault, the optional
 * ai-memory wiki, and the tag aggregation — is owned here, so worker
 * scheduling can record work without knowing any storage detail. `vaultPath`
 * lets tests point records at a temporary directory instead of the user vault.
 */
export function createOfficeMemoryService(options: { vaultPath?: string } = {}) {
  // `options.vaultPath` exists for tests; production calls resolve the user
  // preference (or the default `~/.cloudcli/obsidian-vault`) per call.
  const vaultFor = (userId: number | null | undefined) => options.vaultPath ?? resolveVaultPath(userId).vaultPath;

  // One probe per process keeps the reachability status cheap while staying
  // honest enough: an unavailable server only delays its mirror error display.
  let aiMemoryReachable: boolean | null = null;

  /** Probes the ai-memory server at most once per process unless it has not been checked yet. */
  const checkAiMemory = async (): Promise<boolean> => {
    if (aiMemoryReachable !== null) return aiMemoryReachable;
    aiMemoryReachable = (await probeAiMemory()).reachable;
    return aiMemoryReachable;
  };

  /** Extracts a 「标签：」 section from the delivery summary; Chinese and English both match. */
  const parseReportedTags = (summary: string | null): string[] => {
    if (!summary) return [];
    for (const line of summary.split('\n')) {
      const cleaned = line.replace(/^[#*\-\s]+/, '').trim();
      const match = /^(?:标签|Tags)\s*[:：]\s*(.+)$/i.exec(cleaned);
      if (match) {
        return match[1]
          .split(/[#、，,;；/|]+/)
          .map((entry) => normalizeTag(entry))
          .filter((entry): entry is string => Boolean(entry))
          .slice(0, MAX_TAGS);
      }
    }
    return [];
  };

  /** Derives extra tags from changed-file directory names so deliveries always carry structure. */
  const parseFileTags = (files: string | null): string[] => {
    if (!files) return [];
    const derived = new Set<string>();
    for (const line of files.split('\n')) {
      const filePath = line.replace(/^[A-Z]+\s+/, '').replace(/^[*#\-\s]+/, '').trim();
      const segments = filePath.split(/[/\\]/).filter(Boolean);
      const directories = segments.slice(0, -1);
      let skipped = 0;
      for (const directory of directories) {
        if (!directory || directory.startsWith('.') || directory.length > 24) continue;
        if (GENERIC_DIRS.includes(directory)) {
          // Leading generic parents (src/server/...) carry no meaning; deeper
          // generic names still can (e.g. `server/modules/tasks` keeps `tasks`).
          if (skipped < MAX_GENERIC_SKIP) { skipped += 1; continue; }
        }
        const tag = normalizeTag(directory);
        if (tag) derived.add(tag);
        if (derived.size >= MAX_TAGS) return [...derived];
      }
    }
    return [...derived].slice(0, MAX_TAGS);
  };

  /** Extracts tags for a delivery: worker-reported first, file-derived second. */
  const deriveTags = (summary: string | null, files: string | null): string[] => {
    return [...new Set([...parseReportedTags(summary), ...parseFileTags(files)])].slice(0, MAX_TAGS);
  };

  /** Creates, stores, and mirrors one delivery record. Network mirrors never block the caller. */
  const createRecord = async (input: CreateWorkRecordInput): Promise<WorkRecordOutcome> => {
    const recordId = randomUUID();
    const tags = deriveTags(input.summary, input.files);
    const title = input.workItemTitle?.trim() || input.taskTitle?.trim() || '工作记录';

    // The database row is the index; the vault note and manual pages are its
    // readable mirrors, so the row exists before any of them are rebuilt.
    workRecordsDb.createRecord({
      recordId,
      taskId: input.taskId,
      workItemId: input.workItemId,
      sessionId: input.sessionId,
      roleId: input.roleId,
      employeeName: input.employeeName,
      provider: input.provider,
      title,
      summary: input.summary,
      files: input.files,
      tests: input.tests,
      tags,
      projectPath: input.projectPath,
      tokensUsed: input.tokensUsed,
    });

    let vaultPath: string | null = null;
    try {
      const vault = vaultFor(input.userId);
      vaultPath = await writeVaultNote(
        vault,
        `员工工作志/${new Date().toISOString().slice(0, 10)}-${recordId.slice(0, 8)}.md`,
        renderWorkRecordNote({
          title,
          employeeName: input.employeeName,
          provider: input.provider,
          tags,
          taskTitle: input.taskTitle,
          workItemTitle: input.workItemTitle,
          branch: input.branch,
          summary: input.summary,
          files: input.files,
          tests: input.tests,
          createdAt: new Date(),
        }),
      );
      for (const tag of tags) {
        // Rebuild each touched manual from the database so regeneration stays idempotent.
        const records = workRecordsDb.listRecords({ tag, limit: 100 });
        await writeVaultNote(vault, `技术手册/${tag}.md`, renderTagManual(tag, records));
      }
    } catch (error) {
      vaultPath = null;
      console.warn('[OfficeMemory] Vault write failed', { error: error instanceof Error ? error.message : String(error) });
    }
    workRecordsDb.updateMirror(recordId, { vaultPath });

    // The ai-memory mirror is fire-and-forget: no scheduling path may wait on it.
    void (async () => {
      const page = [
        `# 工作志：${title}`,
        '',
        `- 员工：${input.employeeName ?? '未知'}（${input.provider ?? 'unknown'}）`,
        `- 任务：${input.taskTitle ?? input.taskId}`,
        ...(input.workItemTitle ? [`- 工单：${input.workItemTitle}`] : []),
        ...(input.branch ? [`- 分支：${input.branch}`] : []),
        ...(tags.length ? [`- 标签：${tags.map((tag) => `#${tag}`).join(' ')}`] : []),
        '',
        ...(input.summary?.trim() ? `${input.summary.trim()}\n` : ''),
      ].join('\n');
      const mirror = await writeAiMemoryPage({ path: `work-records/${recordId.slice(0, 8)}.md`, content: page }).catch(() => 'failed' as const);
      // The mirror is bookkeeping only: an error here (for example the process
      // shutting down) must never surface as an unhandled rejection.
      try {
        workRecordsDb.updateMirror(recordId, { aiMemoryMirror: mirror });
      } catch {
        // Connection already closed or row gone — nothing to recover.
      }
    })();

    return { recordId, tags, vaultPath };
  };

  /** Renders recent records as a prompt block so workers can continue prior conclusions. */
  const summarizeRecordsForPrompt = (records: WorkRecordRow[]): string => {
    if (!records.length) return '';
    const lines = [
      '===== 相关工作志 =====',
      '以下是团队近期在同一项目中沉淀的工作记录；如果与你的工作单相关，请先阅读对应笔记（Obsidian 路径），延续既有结论，不要无故推翻有效做法：',
    ];
    for (const record of records.slice(0, 3)) {
      const tags = parseStoredTags(record.tags).map((tag) => `#${tag}`).join(' ');
      lines.push(
        `- ${record.created_at?.slice(0, 10) ?? ''} ${record.employee_name ?? '员工'}：${record.title}${tags ? `（${tags}）` : ''}${record.vault_path ? `〔笔记：${record.vault_path}〕` : ''}\n  摘要：${(record.summary ?? '无').replace(/\s*\n\s*/g, ' ').slice(0, 240)}`,
      );
    }
    return lines.join('\n');
  };

  /** Mirrors a structured agent handoff into the vault and ai-memory. */
  const recordHandoff = (input: {
    taskId: string;
    /** Vault preference owner when known; null uses the default location. */
    userId?: number | null;
    taskTitle: string | null;
    taskGoal: string | null;
    fromProvider: string | null;
    toProvider: string | null;
    summary: string;
  }): void => {
    void (async () => {
      try {
        const vault = vaultFor(input.userId ?? null);
        await writeVaultNote(
          vault,
          `交接手记/${new Date().toISOString().slice(0, 10)}-${input.taskId.slice(0, 8)}.md`,
          renderHandoffNote({
            taskTitle: input.taskTitle,
            taskGoal: input.taskGoal,
            fromProvider: input.fromProvider,
            toProvider: input.toProvider,
            summary: input.summary,
            createdAt: new Date(),
          }),
        );
      } catch (error) {
        console.warn('[OfficeMemory] Handoff vault write failed', { error: error instanceof Error ? error.message : String(error) });
      }
      await writeAiMemoryPage({
        path: `handoffs/${input.taskId.slice(0, 8)}-${Date.now().toString(36)}.md`,
        content: `# 交接：${input.taskTitle ?? input.taskId}\n\n${input.summary.trim()}\n`,
      });
    })();
  };

  /** Searches ai-memory for context a receiving agent can consult; empty when unavailable. */
  const recallForHandoff = async (query: string): Promise<string> => {
    const hits = await searchAiMemory(query, 3);
    if (!hits.length) return '';
    return hits.map((hit) => `- ${hit.title ?? hit.path ?? '记忆'}：${(hit.abstract ?? '').slice(0, 160)}`).join('\n');
  };

  /** Reads the effective memory settings for the office UI. */
  const getSettings = async (userId?: number | null): Promise<OfficeMemorySettings> => {
    const { vaultPath, configured } = resolveVaultPath(typeof userId === 'number' ? userId : null);
    let vaultWritable = false;
    try {
      await writeVaultNote(vaultPath, '.agentremote-probe.md', `AgentRemote 探针 ${new Date().toISOString()}`);
      vaultWritable = true;
    } catch {
      vaultWritable = false;
    }
    const reachable = await checkAiMemory();
    return {
      vaultPath: configured ? vaultPath : null,
      vaultConfigured: configured,
      vaultWritable,
      aiMemory: {
        serverUrl: process.env.AI_MEMORY_SERVER_URL ?? 'http://127.0.0.1:49374',
        reachable,
      },
    };
  };

  /** Updates the vault path preference; returns the effective settings. */
  const setVaultPath = async (userId: number, vaultPath: string | null): Promise<OfficeMemorySettings> => {
    storeVaultPath(userId, vaultPath);
    return getSettings(userId);
  };

  /** Lists records with task/project/tag filters for the office UI. */
  const listRecords = (input: { taskId?: string | null; projectPath?: string | null; tag?: string | null; limit?: number } = {}): WorkRecordView[] => {
    return workRecordsDb.listRecords(input).map(toView);
  };

  /** Aggregates tag counts, annotated with the vault manual page when present. */
  const listTags = (input: { taskId?: string | null; projectPath?: string | null; userId?: number | null } = {}): WorkRecordTagView[] => {
    const rows = workRecordsDb.listRecords(input);
    const counts = new Map<string, number>();
    for (const row of rows) {
      for (const tag of parseStoredTags(row.tags)) counts.set(tag, (counts.get(tag) ?? 0) + 1);
    }
    const vault = vaultFor(input.userId);
    return [...counts.entries()]
      .sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0]))
      .map(([tag, count]) => ({ tag, count, manualPath: `${vault}/技术手册/${tag}.md` }));
  };

  /** Safely parses a stored tags column; corruption degrades to no tags. */
  const parseStoredTags = (raw: string): string[] => {
    try {
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed.filter((entry): entry is string => typeof entry === 'string') : [];
    } catch {
      return [];
    }
  };

  /** Converts a repository row to its API view shape. */
  const toView = (row: WorkRecordRow): WorkRecordView => ({
    recordId: row.record_id,
    taskId: row.task_id,
    workItemId: row.work_item_id,
    employeeName: row.employee_name,
    provider: (row.provider as WorkRecordView['provider']) ?? null,
    title: row.title,
    summary: row.summary,
    files: row.files,
    tests: row.tests,
    tags: parseStoredTags(row.tags),
    projectPath: row.project_path,
    vaultPath: row.vault_path,
    aiMemoryMirror: (row.ai_memory_mirror as WorkRecordView['aiMemoryMirror']) ?? null,
    tokensUsed: row.tokens_used,
    createdAt: row.created_at,
  });

  return {
    DEFAULT_VAULT_PATH,
    createRecord,
    recordHandoff,
    recallForHandoff,
    summarizeRecordsForPrompt,
    getSettings,
    setVaultPath,
    listRecords,
    listTags,
    /** Recent records of one project, used to enrich worker prompts. */
    recentRecords: (projectPath: string, limit = 3) => workRecordsDb.listRecords({ projectPath, limit }),
    toView,
    /** Exposed for tests that need the tag logic directly. */
    deriveTags,
    /** Exposed for tests asserting the ai-memory probe cache. */
    probeAiMemory: checkAiMemory,
  };
}

export type OfficeMemoryService = ReturnType<typeof createOfficeMemoryService>;

/**
 * A no-op memory service for scheduler and service tests.
 *
 * It keeps fixtures hermetic: no vault directories are created and no network
 * probes run, while the memory dependency contract stays satisfied wherever a
 * scheduler or tasks service is composed for a test.
 */
export function createNoopOfficeMemoryService() {
  return {
    DEFAULT_VAULT_PATH: DEFAULT_VAULT_PATH,
    createRecord: async (input: CreateWorkRecordInput) => ({ recordId: `noop-${input.workItemId ?? input.taskId}`, tags: [], vaultPath: null }) satisfies WorkRecordOutcome,
    recordHandoff: () => undefined,
    recallForHandoff: async () => '',
    summarizeRecordsForPrompt: () => '',
    getSettings: async () => ({
      vaultPath: null,
      vaultConfigured: false,
      vaultWritable: false,
      aiMemory: { serverUrl: null, reachable: false },
    }) satisfies OfficeMemorySettings,
    setVaultPath: async () => ({
      vaultPath: null,
      vaultConfigured: false,
      vaultWritable: false,
      aiMemory: { serverUrl: null, reachable: false },
    }) satisfies OfficeMemorySettings,
    listRecords: () => [],
    listTags: () => [],
    recentRecords: () => [],
    toView: (row: WorkRecordRow) => ({
      recordId: row.record_id,
      taskId: row.task_id,
      workItemId: row.work_item_id,
      employeeName: row.employee_name,
      provider: (row.provider as WorkRecordView['provider']) ?? null,
      title: row.title,
      summary: row.summary,
      files: row.files,
      tests: row.tests,
      tags: [],
      projectPath: row.project_path,
      vaultPath: row.vault_path,
      aiMemoryMirror: (row.ai_memory_mirror as WorkRecordView['aiMemoryMirror']) ?? null,
      tokensUsed: row.tokens_used,
      createdAt: row.created_at,
    }),
    deriveTags: () => [] as string[],
    probeAiMemory: async () => false,
  };
}
