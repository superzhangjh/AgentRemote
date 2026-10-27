import { getConnection } from '@/modules/database/connection.js';

/**
 * One user-visible task row.
 *
 * A task groups the execution sessions that have worked on the same objective.
 * `task_id` is the stable identity the user sees and it never changes when the
 * underlying provider session does.
 */
export type TaskRow = {
  task_id: string;
  user_id: number | null;
  title: string | null;
  goal: string | null;
  project_path: string | null;
  /** The execution session currently acting as the task's main agent. */
  primary_session_id: string | null;
  /** Provider of the primary execution session, denormalized for list views. */
  provider: string | null;
  /** JSON snapshot of role templates selected for this task. */
  selected_roles: string;
  /** office | legacy */
  origin: string;
  /** Permission mode for boss and writable worker turns; NULL uses the app default. */
  permission_mode: string | null;
  /** active | archived */
  status: string;
  created_at: string;
  updated_at: string;
};

/** One append-only entry in a task's unified timeline. */
export type TaskEventRow = {
  event_id: number;
  task_id: string;
  /** The execution session that produced the event; NULL for user/system events. */
  execution_id: string | null;
  /** Reserved for the boss/worker work items added by a later milestone. */
  work_item_id: string | null;
  type: string;
  /** JSON-encoded event body. */
  payload: string;
  created_at: string;
};

/** One structured handoff created when a task's main agent changes. */
export type TaskHandoffRow = {
  handoff_id: number;
  task_id: string;
  from_session_id: string | null;
  to_session_id: string;
  from_provider: string | null;
  to_provider: string;
  /** The updatable brief handed to the target agent. */
  summary: string;
  created_at: string;
};

/**
 * The execution-session columns a task view needs.
 *
 * Kept narrower than the full session row: the task view only renders provider,
 * title and timing, never the transcript or provider-native ids.
 */
export type TaskExecutionRow = {
  session_id: string;
  provider: string;
  provider_session_id: string | null;
  open_code_server_id: string | null;
  custom_name: string | null;
  model: string | null;
  effort: string | null;
  role: string | null;
  isArchived: number;
  created_at: string;
  updated_at: string;
};

const TASK_COLUMNS =
  'task_id, user_id, title, goal, project_path, primary_session_id, provider, selected_roles, origin, permission_mode, status, created_at, updated_at';

const EXECUTION_COLUMNS =
  'session_id, provider, provider_session_id, open_code_server_id, custom_name, model, effort, role, isArchived, created_at, updated_at';

/** Used by the Tasks module to persist and read the task/execution layering. */
export const tasksDb = {
  /**
   * Inserts one task. `taskId` is supplied by the caller so a task created for
   * a session that is being persisted in the same transaction can be referenced
   * before this call returns.
   */
  createTask(input: {
    taskId: string;
    userId?: number | null;
    title?: string | null;
    goal?: string | null;
    projectPath?: string | null;
    primarySessionId?: string | null;
    provider?: string | null;
    selectedRoles?: unknown[];
    origin?: 'office' | 'legacy';
    /** Permission mode applied to the task's boss and writable worker turns. */
    permissionMode?: string | null;
  }): void {
    getConnection()
      .prepare(
        `INSERT INTO tasks (task_id, user_id, title, goal, project_path, primary_session_id, provider, selected_roles, origin, permission_mode, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`
      )
      .run(
        input.taskId,
        input.userId ?? null,
        input.title ?? null,
        input.goal ?? null,
        input.projectPath ?? null,
        input.primarySessionId ?? null,
        input.provider ?? null,
        JSON.stringify(input.selectedRoles ?? []),
        input.origin ?? 'legacy',
        input.permissionMode ?? null,
      );
  },

  getTaskById(taskId: string): TaskRow | null {
    const row = getConnection()
      .prepare(`SELECT ${TASK_COLUMNS} FROM tasks WHERE task_id = ?`)
      .get(taskId) as TaskRow | undefined;
    return row ?? null;
  },

  /** Resolves the task an execution session belongs to, if it has been claimed. */
  getTaskBySessionId(sessionId: string): TaskRow | null {
    const row = getConnection()
      .prepare(
        `SELECT ${TASK_COLUMNS}
         FROM tasks
         WHERE task_id = (SELECT task_id FROM sessions WHERE session_id = ?)
         LIMIT 1`
      )
      .get(sessionId) as TaskRow | undefined;
    return row ?? null;
  },

  /** Active tasks, newest activity first, for the sidebar's task list. */
  listTasks(options: { userId?: number; projectPath?: string; status?: string; origin?: 'office' | 'legacy' } = {}): TaskRow[] {
    return getConnection()
      .prepare(
        `SELECT ${TASK_COLUMNS}
         FROM tasks
         WHERE (? IS NULL OR user_id IS NULL OR user_id = ?)
           AND (? IS NULL OR project_path = ?)
           AND (? IS NULL OR origin = ?)
           AND (? = 'all' OR (? = 'archived' AND status = 'archived') OR (? <> 'archived' AND status <> 'archived'))
         ORDER BY datetime(COALESCE(updated_at, created_at)) DESC, task_id DESC`
      )
      .all(options.userId ?? null, options.userId ?? null, options.projectPath ?? null, options.projectPath ?? null, options.origin ?? null, options.origin ?? null, options.status ?? 'active', options.status ?? 'active', options.status ?? 'active') as TaskRow[];
  },

  /**
   * Every execution session that has worked on a task, oldest first.
   *
   * Archived sessions are excluded so an agent that was removed does not
   * reappear in the switch picker, but the historical sessions stay in the table
   * for the timeline and for switching back.
   */
  listExecutionSessions(taskId: string, includeArchived = false): TaskExecutionRow[] {
    return getConnection()
      .prepare(
        `SELECT ${EXECUTION_COLUMNS}
         FROM sessions
         WHERE task_id = ? AND (isArchived = 0 OR ? = 1)
         ORDER BY datetime(COALESCE(created_at, updated_at)) ASC, session_id ASC`
      )
      .all(taskId, Number(includeArchived)) as TaskExecutionRow[];
  },

  /**
   * The most recent execution session a task has for one provider.
   *
   * Switching back to an agent prefers reusing this session — and therefore its
   * provider-native conversation — instead of starting a fresh one. A session
   * with a recorded provider id is preferred over a still-pending one, because
   * only the former can actually resume.
   */
  findExecutionSessionByProvider(taskId: string, provider: string): TaskExecutionRow | null {
    const row = getConnection()
      .prepare(
        `SELECT ${EXECUTION_COLUMNS}
         FROM sessions
         WHERE task_id = ? AND provider = ? AND isArchived = 0 AND COALESCE(role, 'main') <> 'worker'
         ORDER BY (provider_session_id IS NULL) ASC,
                  datetime(COALESCE(updated_at, created_at)) DESC,
                  session_id DESC
         LIMIT 1`
      )
      .get(taskId, provider) as TaskExecutionRow | undefined;
    return row ?? null;
  },

  /** Claims an execution session for a task and records its role in that task. */
  assignSessionToTask(sessionId: string, taskId: string, role: string): void {
    getConnection()
      .prepare('UPDATE sessions SET task_id = ?, role = ? WHERE session_id = ?')
      .run(taskId, role, sessionId);
  },

  /** Points a task at the execution session currently acting as its main agent. */
  setTaskPrimary(taskId: string, sessionId: string, provider: string): void {
    getConnection()
      .prepare(
        `UPDATE tasks
         SET primary_session_id = ?, provider = ?, updated_at = CURRENT_TIMESTAMP
         WHERE task_id = ?`
      )
      .run(sessionId, provider, taskId);
  },

  /** Replaces role assignments after model planning while retaining an immutable task snapshot. */
  setSelectedRoles(taskId: string, roles: unknown[]): void {
    getConnection().prepare('UPDATE tasks SET selected_roles = ?, updated_at = CURRENT_TIMESTAMP WHERE task_id = ?').run(JSON.stringify(roles), taskId);
  },

  /**
   * Applies a role's new discipline order to its snapshot in the user's active
   * tasks. Archived tasks keep their historical order, and no other snapshot
   * field changes, so planning and dispatch react to the edit without rewriting
   * past assignments.
   */
  syncRoleDisciplines(userId: number, roleId: string, disciplines: string[]): void {
    const rows = getConnection()
      .prepare("SELECT task_id, selected_roles FROM tasks WHERE user_id = ? AND status != 'archived'")
      .all(userId) as Array<{ task_id: string; selected_roles: string | null }>;
    const update = getConnection().prepare('UPDATE tasks SET selected_roles = ?, updated_at = CURRENT_TIMESTAMP WHERE task_id = ?');
    getConnection().transaction(() => {
      for (const row of rows) {
        let roles: unknown;
        try {
          roles = JSON.parse(row.selected_roles || '[]');
        } catch {
          continue;
        }
        if (!Array.isArray(roles) || !roles.some((role) => (role as { roleId?: string } | null)?.roleId === roleId)) continue;
        update.run(JSON.stringify(roles.map((role) => (role as { roleId?: string }).roleId === roleId ? { ...(role as object), disciplines } : role)), row.task_id);
      }
    })();
  },

  /** Stores the permission mode applied to this task's boss and writable worker turns. */
  setTaskPermissionMode(taskId: string, permissionMode: string | null): void {
    getConnection().prepare('UPDATE tasks SET permission_mode = ?, updated_at = CURRENT_TIMESTAMP WHERE task_id = ?').run(permissionMode, taskId);
  },

  /** Sets task lifecycle without deleting any executions or deliveries. */
  setTaskStatus(taskId: string, status: string): void {
    getConnection().prepare('UPDATE tasks SET status = ?, updated_at = CURRENT_TIMESTAMP WHERE task_id = ?').run(status, taskId);
  },

  /** Claims a legacy unowned task for the first authenticated user. */
  claimTask(taskId: string, userId: number): void {
    getConnection().prepare('UPDATE tasks SET user_id = ? WHERE task_id = ? AND user_id IS NULL').run(userId, taskId);
  },

  /** Records or updates the task's user-visible title. */
  updateTaskTitle(taskId: string, title: string): void {
    getConnection()
      .prepare('UPDATE tasks SET title = ?, updated_at = CURRENT_TIMESTAMP WHERE task_id = ?')
      .run(title, taskId);
  },

  /** Stores the task's original goal, used as the anchor of every handoff. */
  setTaskGoal(taskId: string, goal: string): void {
    getConnection()
      .prepare('UPDATE tasks SET goal = ?, updated_at = CURRENT_TIMESTAMP WHERE task_id = ?')
      .run(goal, taskId);
  },

  /** Removes office task metadata while keeping independent agent history and workspaces. */
  deleteTask(taskId: string): void {
    const db = getConnection();
    db.transaction(() => {
      db.prepare('DELETE FROM work_item_runs WHERE work_item_id IN (SELECT work_item_id FROM work_items WHERE task_id = ?)').run(taskId);
      for (const table of ['work_items', 'task_events', 'task_handoffs']) db.prepare(`DELETE FROM ${table} WHERE task_id = ?`).run(taskId);
      db.prepare('UPDATE sessions SET task_id = NULL, role = NULL WHERE task_id = ?').run(taskId);
      db.prepare('DELETE FROM tasks WHERE task_id = ?').run(taskId);
    })();
  },

  /** Appends one entry to a task's unified timeline and returns its id. */
  recordEvent(input: {
    taskId: string;
    executionId?: string | null;
    workItemId?: string | null;
    type: string;
    payload?: unknown;
  }): number {
    const result = getConnection()
      .prepare(
        `INSERT INTO task_events (task_id, execution_id, work_item_id, type, payload)
         VALUES (?, ?, ?, ?, ?)`
      )
      .run(
        input.taskId,
        input.executionId ?? null,
        input.workItemId ?? null,
        input.type,
        JSON.stringify(input.payload ?? {}),
      );
    getConnection().prepare('UPDATE tasks SET updated_at = CURRENT_TIMESTAMP WHERE task_id = ?').run(input.taskId);
    return Number(result.lastInsertRowid);
  },

  /** A task's timeline, oldest first. */
  listEvents(taskId: string): TaskEventRow[] {
    return getConnection()
      .prepare(
        `SELECT event_id, task_id, execution_id, work_item_id, type, payload, created_at
         FROM task_events
         WHERE task_id = ?
         ORDER BY event_id ASC`
      )
      .all(taskId) as TaskEventRow[];
  },

  /** Persists one structured handoff and returns its id. */
  recordHandoff(input: {
    taskId: string;
    fromSessionId?: string | null;
    toSessionId: string;
    fromProvider?: string | null;
    toProvider: string;
    summary: string;
  }): number {
    const result = getConnection()
      .prepare(
        `INSERT INTO task_handoffs (task_id, from_session_id, to_session_id, from_provider, to_provider, summary)
         VALUES (?, ?, ?, ?, ?, ?)`
      )
      .run(
        input.taskId,
        input.fromSessionId ?? null,
        input.toSessionId,
        input.fromProvider ?? null,
        input.toProvider,
        input.summary,
      );
    return Number(result.lastInsertRowid);
  },

  /** The newest handoff summary for a task, reused when switching back. */
  getLatestHandoff(taskId: string): TaskHandoffRow | null {
    const row = getConnection()
      .prepare(
        `SELECT handoff_id, task_id, from_session_id, to_session_id, from_provider, to_provider, summary, created_at
         FROM task_handoffs
         WHERE task_id = ?
         ORDER BY handoff_id DESC
         LIMIT 1`
      )
      .get(taskId) as TaskHandoffRow | undefined;
    return row ?? null;
  },
};
