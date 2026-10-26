import { getConnection } from '@/modules/database/connection.js';

/**
 * One "工作志" entry an employee accumulates when it delivers a work item.
 *
 * Rows are created by the Tasks module when a worker publishes a delivery; the
 * tags column is a JSON string array that groups related records, and the vault
 * column points at the Obsidian markdown note that mirrors this record. The
 * office-memory module reads these rows to rebuild tag-index pages and to enrich
 * worker prompts, so a corrupted tags value must never break a listing.
 */
export type WorkRecordRow = {
  record_id: string;
  task_id: string;
  work_item_id: string | null;
  session_id: string | null;
  role_id: string | null;
  employee_name: string | null;
  provider: string | null;
  title: string;
  summary: string | null;
  files: string | null;
  tests: string | null;
  tags: string;
  project_path: string | null;
  vault_path: string | null;
  ai_memory_mirror: string | null;
  tokens_used: number;
  created_at: string;
};

const RECORD_COLUMNS =
  'record_id, task_id, work_item_id, session_id, role_id, employee_name, provider, title, summary, files, tests, tags, project_path, vault_path, ai_memory_mirror, tokens_used, created_at';

/** Used by the Tasks and office-memory modules to persist employee work records. */
export const workRecordsDb = {
  createRecord(input: {
    recordId: string;
    taskId: string;
    workItemId?: string | null;
    sessionId?: string | null;
    roleId?: string | null;
    employeeName?: string | null;
    provider?: string | null;
    title: string;
    summary?: string | null;
    files?: string | null;
    tests?: string | null;
    tags: string[];
    projectPath?: string | null;
    vaultPath?: string | null;
    aiMemoryMirror?: string | null;
    tokensUsed?: number;
  }): void {
    getConnection()
      .prepare(
        `INSERT INTO work_records
           (record_id, task_id, work_item_id, session_id, role_id, employee_name, provider, title, summary, files, tests, tags, project_path, vault_path, ai_memory_mirror, tokens_used)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        input.recordId,
        input.taskId,
        input.workItemId ?? null,
        input.sessionId ?? null,
        input.roleId ?? null,
        input.employeeName ?? null,
        input.provider ?? null,
        input.title,
        input.summary ?? null,
        input.files ?? null,
        input.tests ?? null,
        JSON.stringify(input.tags),
        input.projectPath ?? null,
        input.vaultPath ?? null,
        input.aiMemoryMirror ?? null,
        Math.max(0, Math.round(input.tokensUsed ?? 0)),
      );
  },

  /** Updates the mirror columns after the vault/ai-memory writes settle. */
  updateMirror(recordId: string, mirror: { vaultPath?: string | null; aiMemoryMirror?: string | null }): void {
    const sets: string[] = [];
    const values: unknown[] = [];
    for (const [column, value] of [['vault_path', mirror.vaultPath], ['ai_memory_mirror', mirror.aiMemoryMirror]] as const) {
      if (value !== undefined) {
        sets.push(`${column} = ?`);
        values.push(value);
      }
    }
    if (!sets.length) return;
    values.push(recordId);
    getConnection()
      .prepare(`UPDATE work_records SET ${sets.join(', ')} WHERE record_id = ?`)
      .run(...values);
  },

  /**
   * Lists records newest first. All filters are optional and AND-combined; an
   * empty items table must not throw, and unreadable rows are skipped.
   */
  listRecords(input: { taskId?: string | null; projectPath?: string | null; tag?: string | null; limit?: number } = {}): WorkRecordRow[] {
    const conditions: string[] = [];
    const values: unknown[] = [];
    if (input.taskId) {
      conditions.push('task_id = ?');
      values.push(input.taskId);
    }
    if (input.projectPath) {
      conditions.push('project_path = ?');
      values.push(input.projectPath);
    }
    if (input.tag) {
      conditions.push("EXISTS (SELECT 1 FROM json_each(work_records.tags) WHERE json_each.value = ?)");
      values.push(input.tag);
    }
    const where = conditions.length ? ` WHERE ${conditions.join(' AND ')}` : '';
    const limit = Math.max(1, Math.min(input.limit ?? 50, 200));
    return getConnection()
      .prepare(`SELECT ${RECORD_COLUMNS} FROM work_records${where} ORDER BY created_at DESC, record_id DESC LIMIT ?`)
      .all(...values, limit) as WorkRecordRow[];
  },

  /** Aggregates tag usage counts (id/name pairs) across the stored records. */
  listTags(input: { taskId?: string | null; projectPath?: string | null } = {}): Array<{ tag: string; count: number }> {
    const conditions: string[] = [];
    const values: unknown[] = [];
    if (input.taskId) {
      conditions.push('task_id = ?');
      values.push(input.taskId);
    }
    if (input.projectPath) {
      conditions.push('project_path = ?');
      values.push(input.projectPath);
    }
    const where = conditions.length ? ` WHERE ${conditions.join(' AND ')}` : '';
    let rows: Array<{ tag: string; count: number }>;
    try {
      rows = getConnection()
        .prepare(
          `SELECT json_each.value AS tag, COUNT(*) AS count
           FROM work_records, json_each(work_records.tags)${where}
           GROUP BY json_each.value
           ORDER BY count DESC, tag ASC`
        )
        .all(...values) as Array<{ tag: string; count: number }>;
    } catch (error) {
      // json_each requires a recent SQLite; degrade to no tags instead of failing the API.
      console.warn('[WorkRecords] Tag aggregation failed', { error: error instanceof Error ? error.message : String(error) });
      rows = [];
    }
    return rows.filter((row) => Boolean(row.tag));
  },
};
