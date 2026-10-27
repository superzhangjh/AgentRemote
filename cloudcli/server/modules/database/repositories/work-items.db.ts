import { getConnection } from '@/modules/database/connection.js';

/** One delegated work item (the PRD's "工作单"). */
export type WorkItemRow = {
  work_item_id: string;
  task_id: string;
  role_id: string | null;
  title: string | null;
  goal: string | null;
  acceptance: string | null;
  scope: string | null;
  /** JSON-encoded array of work_item_id this item depends on. */
  dependencies: string;
  result_format: string | null;
  /** Planned work discipline; NULL on items created before disciplines existed. */
  discipline: string | null;
  /** 1 when the worker may write the repository and therefore gets a worktree. */
  can_modify_repo: number;
  /** pending | running | delivered | accepted | failed | cancelled | interrupted */
  status: string;
  assignee_session_id: string | null;
  provider: string | null;
  model: string | null;
  worktree_path: string | null;
  branch: string | null;
  delivery_summary: string | null;
  delivery_files: string | null;
  delivery_tests: string | null;
  delivery_risks: string | null;
  delivery_blockers: string | null;
  run_attempts: number;
  created_at: string;
  updated_at: string;
};

/** One execution attempt of a work item (the PRD's "执行轮次"). */
export type WorkItemRunRow = {
  run_id: string;
  work_item_id: string;
  session_id: string | null;
  provider: string | null;
  /** running | completed | failed | aborted | interrupted */
  status: string;
  tokens_used: number;
  cost_estimate: number | null;
  usage_unknown: number;
  error: string | null;
  started_at: string;
  finished_at: string | null;
};

const WORK_ITEM_COLUMNS =
  'work_item_id, task_id, role_id, title, goal, acceptance, scope, dependencies, result_format, discipline, can_modify_repo, status, assignee_session_id, provider, model, worktree_path, branch, delivery_summary, delivery_files, delivery_tests, delivery_risks, delivery_blockers, run_attempts, created_at, updated_at';

const RUN_COLUMNS =
  'run_id, work_item_id, session_id, provider, status, tokens_used, cost_estimate, usage_unknown, error, started_at, finished_at';

/** Used by the Tasks module to persist delegated work items and their runs. */
export const workItemsDb = {
  createWorkItem(input: {
    workItemId: string;
    taskId: string;
    roleId?: string | null;
    title?: string | null;
    goal?: string | null;
    acceptance?: string | null;
    scope?: string | null;
    dependencies?: string[];
    resultFormat?: string | null;
    discipline?: string | null;
    canModifyRepo?: boolean;
    provider?: string | null;
    model?: string | null;
  }): void {
    getConnection()
      .prepare(
        `INSERT INTO work_items
           (work_item_id, task_id, role_id, title, goal, acceptance, scope, dependencies, result_format, discipline, can_modify_repo, status, provider, model, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`
      )
      .run(
        input.workItemId,
        input.taskId,
        input.roleId ?? null,
        input.title ?? null,
        input.goal ?? null,
        input.acceptance ?? null,
        input.scope ?? null,
        JSON.stringify(input.dependencies ?? []),
        input.resultFormat ?? null,
        input.discipline ?? null,
        input.canModifyRepo === false ? 0 : 1,
        input.provider ?? null,
        input.model ?? null,
      );
  },

  getWorkItem(workItemId: string): WorkItemRow | null {
    const row = getConnection()
      .prepare(`SELECT ${WORK_ITEM_COLUMNS} FROM work_items WHERE work_item_id = ?`)
      .get(workItemId) as WorkItemRow | undefined;
    return row ?? null;
  },

  listWorkItems(taskId: string): WorkItemRow[] {
    return getConnection()
      .prepare(
        `SELECT ${WORK_ITEM_COLUMNS}
         FROM work_items
         WHERE task_id = ?
         ORDER BY rowid ASC`
      )
      .all(taskId) as WorkItemRow[];
  },

  /** Every item still marked running, used by the restart recovery. */
  listRunningWorkItems(): WorkItemRow[] {
    return getConnection()
      .prepare(`SELECT ${WORK_ITEM_COLUMNS} FROM work_items WHERE status = 'running'`)
      .all() as WorkItemRow[];
  },

  updateWorkItemStatus(workItemId: string, status: string): void {
    getConnection()
      .prepare('UPDATE work_items SET status = ?, updated_at = CURRENT_TIMESTAMP WHERE work_item_id = ?')
      .run(status, workItemId);
  },

  /** Persists a created workspace before provider setup, so setup failure can retry it. */
  setWorkItemWorkspace(workItemId: string, worktreePath: string, branch: string): void {
    getConnection().prepare('UPDATE work_items SET worktree_path = ?, branch = ?, updated_at = CURRENT_TIMESTAMP WHERE work_item_id = ?').run(worktreePath, branch, workItemId);
  },

  /** Updates editable planning fields before a work item has run. */
  updateWorkItem(workItemId: string, input: { title: string; goal: string | null; acceptance: string | null; scope: string | null; dependencies: string[]; resultFormat: string | null; canModifyRepo: boolean; provider: string | null; model: string | null }): void {
    getConnection().prepare(`UPDATE work_items SET title = ?, goal = ?, acceptance = ?, scope = ?, dependencies = ?, result_format = ?, can_modify_repo = ?, provider = ?, model = ?, updated_at = CURRENT_TIMESTAMP WHERE work_item_id = ?`).run(input.title, input.goal, input.acceptance, input.scope, JSON.stringify(input.dependencies), input.resultFormat, input.canModifyRepo ? 1 : 0, input.provider, input.model, workItemId);
  },

  /** Records which worker session and worktree is carrying out an item. */
  updateWorkItemAssignment(input: {
    workItemId: string;
    assigneeSessionId: string;
    provider: string;
    model?: string | null;
    worktreePath?: string | null;
    branch?: string | null;
  }): void {
    getConnection()
      .prepare(
        `UPDATE work_items
         SET assignee_session_id = ?, provider = ?, model = ?, worktree_path = COALESCE(?, worktree_path), branch = COALESCE(?, branch), status = 'running', run_attempts = run_attempts + 1, updated_at = CURRENT_TIMESTAMP
         WHERE work_item_id = ?`
      )
      .run(
        input.assigneeSessionId,
        input.provider,
        input.model ?? null,
        input.worktreePath ?? null,
        input.branch ?? null,
        input.workItemId,
      );
  },

  /** Stores the worker's returned result and moves the item to a terminal state. */
  updateWorkItemDelivery(input: {
    workItemId: string;
    status: string;
    summary?: string | null;
    files?: string | null;
    tests?: string | null;
    risks?: string | null;
    blockers?: string | null;
  }): void {
    getConnection()
      .prepare(
        `UPDATE work_items
         SET status = ?, delivery_summary = ?, delivery_files = ?, delivery_tests = ?, delivery_risks = ?, delivery_blockers = ?, updated_at = CURRENT_TIMESTAMP
         WHERE work_item_id = ?`
      )
      .run(
        input.status,
        input.summary ?? null,
        input.files ?? null,
        input.tests ?? null,
        input.risks ?? null,
        input.blockers ?? null,
        input.workItemId,
      );
  },

  /** Clears a previous delivery before a retry so a stale result is not shown. */
  clearWorkItemDelivery(workItemId: string): void {
    getConnection()
      .prepare(
        `UPDATE work_items
         SET delivery_summary = NULL, delivery_files = NULL, delivery_tests = NULL, delivery_risks = NULL, delivery_blockers = NULL, updated_at = CURRENT_TIMESTAMP
         WHERE work_item_id = ?`
      )
      .run(workItemId);
  },

  /** Reassigns an item to another provider for a quota-driven retry. */
  setWorkItemProvider(workItemId: string, provider: string, model: string | null): void {
    getConnection()
      .prepare('UPDATE work_items SET provider = ?, model = ?, assignee_session_id = NULL, updated_at = CURRENT_TIMESTAMP WHERE work_item_id = ?')
      .run(provider, model, workItemId);
  },

  deleteWorkItem(workItemId: string): void {
    const db = getConnection();
    db.transaction(() => {
      db.prepare('DELETE FROM work_item_runs WHERE work_item_id = ?').run(workItemId);
      db.prepare('DELETE FROM work_items WHERE work_item_id = ?').run(workItemId);
    })();
  },

  /** Opens a run row for an attempt that is about to be dispatched. */
  startRun(input: {
    runId: string;
    workItemId: string;
    sessionId: string | null;
    provider: string;
  }): void {
    getConnection()
      .prepare(
        `INSERT INTO work_item_runs (run_id, work_item_id, session_id, provider, status, started_at)
         VALUES (?, ?, ?, ?, 'running', CURRENT_TIMESTAMP)`
      )
      .run(input.runId, input.workItemId, input.sessionId, input.provider);
  },

  /** Closes a run row with its outcome and any usage the provider reported. */
  finishRun(input: {
    runId: string;
    status: string;
    tokensUsed?: number;
    costEstimate?: number | null;
    usageUnknown?: boolean;
    error?: string | null;
  }): void {
    getConnection()
      .prepare(
        `UPDATE work_item_runs
         SET status = ?, tokens_used = ?, cost_estimate = ?, usage_unknown = ?, error = ?, finished_at = CURRENT_TIMESTAMP
         WHERE run_id = ?`
      )
      .run(
        input.status,
        input.tokensUsed ?? 0,
        input.costEstimate ?? null,
        input.usageUnknown ? 1 : 0,
        input.error ?? null,
        input.runId,
      );
  },

  /** The most recent run row for one item, used to close the attempt on stop. */
  getLatestRun(workItemId: string): WorkItemRunRow | null {
    const row = getConnection()
      .prepare(
        `SELECT ${RUN_COLUMNS} FROM work_item_runs WHERE work_item_id = ? ORDER BY rowid DESC LIMIT 1`
      )
      .get(workItemId) as WorkItemRunRow | undefined;
    return row ?? null;
  },

  listRuns(workItemId: string): WorkItemRunRow[] {
    return getConnection()
      .prepare(
        `SELECT ${RUN_COLUMNS} FROM work_item_runs WHERE work_item_id = ? ORDER BY datetime(started_at) ASC, run_id ASC`
      )
      .all(workItemId) as WorkItemRunRow[];
  },

  /**
   * Aggregated usage for every run of a task's work items.
   *
   * Joined through `work_items` so a task-level cost report needs one query
   * instead of one per item.
   */
  sumTaskUsage(taskId: string): { tokensUsed: number; anyUsageUnknown: boolean } {
    const row = getConnection()
      .prepare(
        `SELECT
           COALESCE(SUM(runs.tokens_used), 0) AS tokensUsed,
           COALESCE(MAX(runs.usage_unknown), 0) AS usageUnknown
         FROM work_item_runs runs
         JOIN work_items items ON items.work_item_id = runs.work_item_id
         WHERE items.task_id = ?`
      )
      .get(taskId) as { tokensUsed: number; usageUnknown: number } | undefined;
    return {
      tokensUsed: Number(row?.tokensUsed ?? 0),
      anyUsageUnknown: Boolean(row?.usageUnknown),
    };
  },
};
