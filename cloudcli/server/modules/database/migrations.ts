import { randomUUID } from 'node:crypto';

import { Database } from 'better-sqlite3';

import {
  APP_CONFIG_TABLE_SCHEMA_SQL,
  CHAT_RUNS_TABLE_SCHEMA_SQL,
  LAST_SCANNED_AT_SQL,
  NOTIFICATION_CHANNEL_ENDPOINTS_TABLE_SCHEMA_SQL,
  PROJECTS_TABLE_SCHEMA_SQL,
  PROVIDER_MODELS_TABLE_SCHEMA_SQL,
  PUSH_SUBSCRIPTIONS_TABLE_SCHEMA_SQL,
  SESSION_DRAFTS_TABLE_SCHEMA_SQL,
  SESSION_READ_STATES_TABLE_SCHEMA_SQL,
  SUPERSEDED_PROVIDER_SESSIONS_TABLE_SCHEMA_SQL,
  SCHEDULED_MESSAGES_TABLE_SCHEMA_SQL,
  SESSIONS_TABLE_SCHEMA_SQL,
  TASK_EVENTS_TABLE_SCHEMA_SQL,
  TASK_HANDOFFS_TABLE_SCHEMA_SQL,
  TASK_ROLE_REQUIREMENTS_TABLE_SCHEMA_SQL,
  TASK_ROLES_TABLE_SCHEMA_SQL,
  TASKS_TABLE_SCHEMA_SQL,
  USER_PREFERENCES_TABLE_SCHEMA_SQL,
  USER_NOTIFICATION_PREFERENCES_TABLE_SCHEMA_SQL,
  VAPID_KEYS_TABLE_SCHEMA_SQL,
  WORK_ITEM_RUNS_TABLE_SCHEMA_SQL,
  WORK_ITEMS_TABLE_SCHEMA_SQL,
} from '@/modules/database/schema.js';

const SQLITE_UUID_SQL = `
lower(hex(randomblob(4))) || '-' ||
lower(hex(randomblob(2))) || '-' ||
lower(hex(randomblob(2))) || '-' ||
lower(hex(randomblob(2))) || '-' ||
lower(hex(randomblob(6)))
`;

type TableInfoRow = {
  notnull: number;
  name: string;
  pk: number;
};

const addColumnToTableIfNotExists = (
  db: Database,
  tableName: string,
  columnNames: string[],
  columnName: string,
  columnType: string
) => {
  if (!columnNames.includes(columnName)) {
    console.log(`Running migration: Adding ${columnName} column to ${tableName} table`);
    db.exec(`ALTER TABLE ${tableName} ADD COLUMN ${columnName} ${columnType}`);
  }
};

const tableExists = (db: Database, tableName: string): boolean =>
  Boolean(
    db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get(tableName)
  );

const getTableInfo = (db: Database, tableName: string): TableInfoRow[] =>
  db.prepare(`PRAGMA table_info(${tableName})`).all() as TableInfoRow[];

/**
 * Rebuilds `provider_models` when an older install still carries the original
 * provider CHECK constraint.
 *
 * The table only stores user-created models, so the rebuild copies every row
 * verbatim while widening the allowed provider ids. Without it, saving a custom
 * Gemini model on an upgraded database would fail the constraint even though a
 * freshly created database accepts it.
 */
const rebuildProviderModelsForNewProviders = (db: Database): void => {
  if (!tableExists(db, 'provider_models')) {
    return;
  }

  const row = db
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'provider_models'")
    .get() as { sql?: string } | undefined;
  if (!row?.sql || (row.sql.includes("'antigravity'") && row.sql.includes("'geminiweb'"))) {
    return;
  }

  console.log('Running migration: Widening provider_models provider constraint');
  db.exec('ALTER TABLE provider_models RENAME TO provider_models__legacy');
  db.exec('DROP INDEX IF EXISTS idx_provider_models_provider_order');
  db.exec(PROVIDER_MODELS_TABLE_SCHEMA_SQL);
  db.exec(`
    INSERT INTO provider_models (id, provider, model_id, model_name, sort_order, created_at, updated_at)
    SELECT id, provider, model_id, model_name, sort_order, created_at, updated_at
    FROM provider_models__legacy
  `);
  db.exec('DROP TABLE provider_models__legacy');
  db.exec('CREATE INDEX IF NOT EXISTS idx_provider_models_provider_order ON provider_models(provider, sort_order, id)');
};

const migrateLegacySessionNames = (db: Database): void => {
  const hasLegacySessionNamesTable = tableExists(db, 'session_names');
  const hasSessionsTable = tableExists(db, 'sessions');

  if (!hasLegacySessionNamesTable) {
    return;
  }

  if (hasSessionsTable) {
    console.log('Running migration: Merging session_names into sessions');
    db.exec(`
      INSERT INTO sessions (session_id, provider, custom_name, created_at, updated_at)
      SELECT
        session_id,
        COALESCE(provider, 'claude'),
        custom_name,
        COALESCE(created_at, CURRENT_TIMESTAMP),
        COALESCE(updated_at, CURRENT_TIMESTAMP)
      FROM session_names
      WHERE true
      ON CONFLICT(session_id) DO UPDATE SET
        provider = excluded.provider,
        custom_name = COALESCE(excluded.custom_name, sessions.custom_name),
        created_at = COALESCE(sessions.created_at, excluded.created_at),
        updated_at = COALESCE(excluded.updated_at, sessions.updated_at)
    `);
    db.exec('DROP TABLE session_names');
    return;
  }

  console.log('Running migration: Renaming session_names table to sessions');
  db.exec('ALTER TABLE session_names RENAME TO sessions');
};

const migrateLegacyWorkspaceTableIntoProjects = (db: Database): void => {
  db.exec(PROJECTS_TABLE_SCHEMA_SQL);

  if (!tableExists(db, 'workspace_original_paths')) {
    return;
  }

  console.log('Running migration: Migrating workspace_original_paths data into projects');
  db.exec(`
    INSERT INTO projects (project_id, project_path, custom_project_name, isStarred, isArchived)
    SELECT
      CASE
        WHEN workspace_id IS NULL OR trim(workspace_id) = ''
        THEN ${SQLITE_UUID_SQL}
        ELSE workspace_id
      END,
      workspace_path,
      custom_workspace_name,
      COALESCE(isStarred, 0),
      0
    FROM workspace_original_paths
    WHERE workspace_path IS NOT NULL AND trim(workspace_path) <> ''
    ON CONFLICT(project_path) DO UPDATE SET
      custom_project_name = COALESCE(projects.custom_project_name, excluded.custom_project_name),
      isStarred = COALESCE(projects.isStarred, excluded.isStarred)
  `);
};

const rebuildProjectsTableWithPrimaryKeySchema = (db: Database): void => {
  const hasProjectsTable = tableExists(db, 'projects');
  if (!hasProjectsTable) {
    db.exec(PROJECTS_TABLE_SCHEMA_SQL);
    return;
  }

  const projectsTableInfo = getTableInfo(db, 'projects');
  const columnNames = projectsTableInfo.map((column) => column.name);
  const hasProjectIdPrimaryKey = projectsTableInfo.some(
    (column) => column.name === 'project_id' && column.pk === 1,
  );

  if (hasProjectIdPrimaryKey) {
    addColumnToTableIfNotExists(db, 'projects', columnNames, 'custom_project_name', 'TEXT DEFAULT NULL');
    addColumnToTableIfNotExists(db, 'projects', columnNames, 'provider', 'TEXT DEFAULT NULL');
    addColumnToTableIfNotExists(db, 'projects', columnNames, 'isStarred', 'BOOLEAN DEFAULT 0');
    addColumnToTableIfNotExists(db, 'projects', columnNames, 'isArchived', 'BOOLEAN DEFAULT 0');
    db.exec(`
      UPDATE projects
      SET project_id = ${SQLITE_UUID_SQL}
      WHERE project_id IS NULL OR trim(project_id) = ''
    `);
    return;
  }

  console.log('Running migration: Rebuilding projects table to enforce project_id primary key');

  const projectPathExpression = columnNames.includes('project_path')
    ? 'project_path'
    : columnNames.includes('workspace_path')
      ? 'workspace_path'
      : 'NULL';

  const customProjectNameExpression = columnNames.includes('custom_project_name')
    ? 'custom_project_name'
    : columnNames.includes('custom_workspace_name')
      ? 'custom_workspace_name'
      : 'NULL';

  const providerExpression = columnNames.includes('provider') ? 'provider' : 'NULL';

  const isStarredExpression = columnNames.includes('isStarred') ? 'COALESCE(isStarred, 0)' : '0';

  const isArchivedExpression = columnNames.includes('isArchived') ? 'COALESCE(isArchived, 0)' : '0';

  const projectIdExpression = columnNames.includes('project_id')
    ? `CASE
         WHEN project_id IS NULL OR trim(project_id) = ''
         THEN ${SQLITE_UUID_SQL}
         ELSE project_id
       END`
    : SQLITE_UUID_SQL;

  db.exec('PRAGMA foreign_keys = OFF');
  try {
    db.exec('BEGIN TRANSACTION');
    db.exec('DROP TABLE IF EXISTS projects__new');
    db.exec(`
      CREATE TABLE projects__new (
        project_id TEXT PRIMARY KEY NOT NULL,
        project_path TEXT NOT NULL UNIQUE,
        custom_project_name TEXT DEFAULT NULL,
        provider TEXT DEFAULT NULL,
        isStarred BOOLEAN DEFAULT 0,
        isArchived BOOLEAN DEFAULT 0
      )
    `);
    db.exec(`
      WITH source_rows AS (
        SELECT
          ${projectPathExpression} AS project_path,
          ${customProjectNameExpression} AS custom_project_name,
          ${providerExpression} AS provider,
          ${isStarredExpression} AS isStarred,
          ${isArchivedExpression} AS isArchived,
          ${projectIdExpression} AS candidate_project_id,
          rowid AS source_rowid
        FROM projects
        WHERE ${projectPathExpression} IS NOT NULL AND trim(${projectPathExpression}) <> ''
      ),
      deduped_paths AS (
        SELECT
          project_path,
          custom_project_name,
          provider,
          isStarred,
          isArchived,
          candidate_project_id,
          source_rowid,
          ROW_NUMBER() OVER (PARTITION BY project_path ORDER BY source_rowid) AS project_path_rank
        FROM source_rows
      ),
      prepared_rows AS (
        SELECT
          CASE
            WHEN ROW_NUMBER() OVER (PARTITION BY candidate_project_id ORDER BY source_rowid) = 1
            THEN candidate_project_id
            ELSE ${SQLITE_UUID_SQL}
          END AS project_id,
          project_path,
          custom_project_name,
          provider,
          isStarred,
          isArchived
        FROM deduped_paths
        WHERE project_path_rank = 1
      )
      INSERT INTO projects__new (
        project_id,
        project_path,
        custom_project_name,
        provider,
        isStarred,
        isArchived
      )
      SELECT
        project_id,
        project_path,
        custom_project_name,
        provider,
        isStarred,
        isArchived
      FROM prepared_rows
    `);
    db.exec('DROP TABLE projects');
    db.exec('ALTER TABLE projects__new RENAME TO projects');
    db.exec('COMMIT');
  } catch (migrationError) {
    db.exec('ROLLBACK');
    throw migrationError;
  } finally {
    db.exec('PRAGMA foreign_keys = ON');
  }
};

const rebuildSessionsTableWithProjectSchema = (db: Database): void => {
  const hasSessions = tableExists(db, 'sessions');
  if (!hasSessions) {
    db.exec(SESSIONS_TABLE_SCHEMA_SQL);
    return;
  }

  const sessionsTableInfo = getTableInfo(db, 'sessions');
  const columnNames = sessionsTableInfo.map((column) => column.name);
  const primaryKeyColumns = sessionsTableInfo
    .filter((column) => column.pk > 0)
    .sort((a, b) => a.pk - b.pk)
    .map((column) => column.name);

  const shouldRebuild =
    !columnNames.includes('project_path') ||
    primaryKeyColumns.length !== 1 ||
    primaryKeyColumns[0] !== 'session_id' ||
    !columnNames.includes('provider');

  if (!shouldRebuild) {
    addColumnToTableIfNotExists(db, 'sessions', columnNames, 'jsonl_path', 'TEXT');
    addColumnToTableIfNotExists(db, 'sessions', columnNames, 'isArchived', 'BOOLEAN DEFAULT 0');
    addColumnToTableIfNotExists(db, 'sessions', columnNames, 'created_at', 'DATETIME');
    addColumnToTableIfNotExists(db, 'sessions', columnNames, 'updated_at', 'DATETIME');
    db.exec('UPDATE sessions SET isArchived = COALESCE(isArchived, 0)');
    db.exec('UPDATE sessions SET created_at = COALESCE(created_at, CURRENT_TIMESTAMP)');
    db.exec('UPDATE sessions SET updated_at = COALESCE(updated_at, CURRENT_TIMESTAMP)');
    return;
  }

  console.log('Running migration: Rebuilding sessions table to project-based schema');

  const projectPathExpression = columnNames.includes('project_path')
    ? 'project_path'
    : columnNames.includes('workspace_path')
      ? 'workspace_path'
      : 'NULL';

  const providerExpression = columnNames.includes('provider')
    ? "COALESCE(provider, 'claude')"
    : "'claude'";

  const customNameExpression = columnNames.includes('custom_name')
    ? 'custom_name'
    : 'NULL';

  const jsonlPathExpression = columnNames.includes('jsonl_path')
    ? 'jsonl_path'
    : 'NULL';

  const isArchivedExpression = columnNames.includes('isArchived')
    ? 'COALESCE(isArchived, 0)'
    : '0';

  const createdAtExpression = columnNames.includes('created_at')
    ? 'COALESCE(created_at, CURRENT_TIMESTAMP)'
    : 'CURRENT_TIMESTAMP';

  const updatedAtExpression = columnNames.includes('updated_at')
    ? 'COALESCE(updated_at, CURRENT_TIMESTAMP)'
    : 'CURRENT_TIMESTAMP';

  db.exec('PRAGMA foreign_keys = OFF');
  try {
    db.exec('BEGIN TRANSACTION');
    db.exec('DROP TABLE IF EXISTS sessions__new');
    db.exec(`
      CREATE TABLE sessions__new (
        session_id TEXT NOT NULL,
        provider TEXT NOT NULL DEFAULT 'claude',
        custom_name TEXT,
        project_path TEXT,
        jsonl_path TEXT,
        isArchived BOOLEAN DEFAULT 0,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (session_id),
        FOREIGN KEY (project_path) REFERENCES projects(project_path)
        ON DELETE SET NULL
        ON UPDATE CASCADE
      )
    `);
    db.exec(`
      WITH source_rows AS (
        SELECT
          session_id,
          ${providerExpression} AS provider,
          ${customNameExpression} AS custom_name,
          ${projectPathExpression} AS project_path,
          ${jsonlPathExpression} AS jsonl_path,
          ${isArchivedExpression} AS isArchived,
          ${createdAtExpression} AS created_at,
          ${updatedAtExpression} AS updated_at,
          rowid AS source_rowid
        FROM sessions
        WHERE session_id IS NOT NULL AND trim(session_id) <> ''
      ),
      ranked_rows AS (
        SELECT
          session_id,
          provider,
          custom_name,
          project_path,
          jsonl_path,
          isArchived,
          created_at,
          updated_at,
          ROW_NUMBER() OVER (
            PARTITION BY session_id
            ORDER BY datetime(COALESCE(updated_at, created_at)) DESC, source_rowid DESC
          ) AS session_rank
        FROM source_rows
      )
      INSERT INTO sessions__new (
        session_id,
        provider,
        custom_name,
        project_path,
        jsonl_path,
        isArchived,
        created_at,
        updated_at
      )
      SELECT
        session_id,
        provider,
        custom_name,
        project_path,
        jsonl_path,
        isArchived,
        created_at,
        updated_at
      FROM ranked_rows
      WHERE session_rank = 1
    `);
    db.exec('DROP TABLE sessions');
    db.exec('ALTER TABLE sessions__new RENAME TO sessions');
    db.exec('COMMIT');
  } catch (migrationError) {
    db.exec('ROLLBACK');
    throw migrationError;
  } finally {
    db.exec('PRAGMA foreign_keys = ON');
  }
};

/**
 * Adds the `provider_session_id` mapping column used by the session gateway.
 *
 * Rows that existed before this migration were always keyed directly by the
 * provider-native session id, so backfilling `provider_session_id` with
 * `session_id` keeps every legacy row resolvable through the new mapping.
 */
const addProviderSessionIdMapping = (db: Database): void => {
  const sessionsTableInfo = getTableInfo(db, 'sessions');
  const columnNames = sessionsTableInfo.map((column) => column.name);

  addColumnToTableIfNotExists(db, 'sessions', columnNames, 'provider_session_id', 'TEXT');
  db.exec(`
    UPDATE sessions
    SET provider_session_id = session_id
    WHERE provider_session_id IS NULL
  `);
};

/**
 * Adds the `forked_from_session_id` column recording where a branched session
 * came from.
 *
 * Nothing is backfilled: a session that predates forking was not forked.
 */
/**
 * Adds the transcript path to the superseded-session record.
 *
 * Only rows written before this column existed lack it, and there is nothing
 * to backfill from — the session stopped pointing at that file when the row
 * was created — so they keep a NULL and the delete path skips them.
 */
const addSupersededTranscriptPathColumn = (db: Database): void => {
  const columnNames = getTableInfo(db, 'superseded_provider_sessions').map((column) => column.name);
  addColumnToTableIfNotExists(db, 'superseded_provider_sessions', columnNames, 'jsonl_path', 'TEXT');
};

const addForkedFromSessionIdColumn = (db: Database): void => {
  const columnNames = getTableInfo(db, 'sessions').map((column) => column.name);
  addColumnToTableIfNotExists(db, 'sessions', columnNames, 'forked_from_session_id', 'TEXT');
};

/**
 * Adds the column that records which session a handoff came from.
 *
 * The carried-over transcript itself is not stored: a handoff runs an automatic
 * compression turn whose prompt is built on the fly, so only the source link is
 * kept. Existing rows keep NULL — they never had a handoff.
 */
const addSessionHandoffColumn = (db: Database): void => {
  const columnNames = getTableInfo(db, 'sessions').map((column) => column.name);
  addColumnToTableIfNotExists(db, 'sessions', columnNames, 'handoff_from_session_id', 'TEXT');
};

/**
 * Adds the `model` column that records which model each session runs with.
 *
 * Left NULL for pre-existing rows on purpose: the model resolver falls back to
 * the provider-native lookup for sessions the app has never sent on, so a
 * backfilled guess would only mask the real value.
 */
const addSessionModelColumn = (db: Database): void => {
  const sessionsTableInfo = getTableInfo(db, 'sessions');
  const columnNames = sessionsTableInfo.map((column) => column.name);

  addColumnToTableIfNotExists(db, 'sessions', columnNames, 'model', 'TEXT');
};

/**
 * Adds the `effort` column that records a session's reasoning-effort choice.
 *
 * Existing rows stay NULL so clients can continue falling back to their
 * per-provider preference until the user selects an effort or sends a turn.
 */
const addSessionEffortColumn = (db: Database): void => {
  const sessionsTableInfo = getTableInfo(db, 'sessions');
  const columnNames = sessionsTableInfo.map((column) => column.name);

  addColumnToTableIfNotExists(db, 'sessions', columnNames, 'effort', 'TEXT');
};

/**
 * Adds the `last_run_outcome` column that records why a session's most recent
 * run did not succeed ('error' or 'interrupted').
 *
 * Existing rows stay NULL: an old session has no known outcome, and guessing
 * one would show a resend affordance for a turn that may have completed fine.
 */
const addSessionLastRunOutcomeColumn = (db: Database): void => {
  const sessionsTableInfo = getTableInfo(db, 'sessions');
  const columnNames = sessionsTableInfo.map((column) => column.name);

  addColumnToTableIfNotExists(db, 'sessions', columnNames, 'last_run_outcome', 'TEXT');
};

const ensureProjectsForSessionPaths = (db: Database): void => {
  if (!tableExists(db, 'sessions')) {
    return;
  }

  db.exec(`
    INSERT INTO projects (project_id, project_path, custom_project_name, isStarred, isArchived)
    SELECT
      ${SQLITE_UUID_SQL},
      project_path,
      NULL,
      0,
      0
    FROM sessions
    WHERE project_path IS NOT NULL AND trim(project_path) <> ''
    ON CONFLICT(project_path) DO NOTHING
  `);
};

/**
 * Creates the per-user read markers and seeds every pre-existing session as
 * read exactly once.
 *
 * Without the one-time seed, the first client load after this feature ships
 * would mark every historical conversation unread at once. The seed is guarded
 * by an `app_config` flag rather than by the table being empty, so a genuinely
 * unread session created later is not silently consumed by a restart.
 */
const initializeSessionReadStates = (db: Database): void => {
  db.exec(SESSION_READ_STATES_TABLE_SCHEMA_SQL);
  db.exec('CREATE INDEX IF NOT EXISTS idx_session_read_states_user ON session_read_states(user_id)');

  const seeded = db
    .prepare("SELECT value FROM app_config WHERE key = 'session_read_states_seeded'")
    .get() as { value: string } | undefined;
  if (seeded) {
    return;
  }

  db.exec(`
    INSERT INTO session_read_states (user_id, session_id, last_read_at)
    SELECT
      users.id,
      sessions.session_id,
      strftime('%Y-%m-%dT%H:%M:%fZ', COALESCE(sessions.updated_at, sessions.created_at, CURRENT_TIMESTAMP))
    FROM users
    CROSS JOIN sessions
    WHERE true
    ON CONFLICT(user_id, session_id) DO NOTHING
  `);
  db.prepare(
    "INSERT INTO app_config (key, value) VALUES ('session_read_states_seeded', '1') ON CONFLICT(key) DO UPDATE SET value = '1'"
  ).run();
};

/**
 * Adds the task columns an execution session needs to join a task.
 *
 * Both are left NULL for existing rows on purpose: the backfill below assigns
 * every pre-existing session its own task, and a guessed value here would race
 * that. New sessions created by the app get their `task_id` at insert time.
 */
const addSessionTaskColumns = (db: Database): void => {
  const columnNames = getTableInfo(db, 'sessions').map((column) => column.name);
  addColumnToTableIfNotExists(db, 'sessions', columnNames, 'task_id', 'TEXT');
  addColumnToTableIfNotExists(db, 'sessions', columnNames, 'role', 'TEXT');
};

/**
 * Creates the task layering tables and migrates every existing session into its
 * own task exactly once.
 *
 * The one-time backfill keeps the existing sidebar working untouched: each old
 * conversation becomes a task containing exactly the session it already had, so
 * history and entry points are unchanged. The `app_config` guard (rather than an
 * empty-table check) means a later restart cannot re-run it and swallow tasks
 * created after the migration.
 */
const initializeTasksSchema = (db: Database): void => {
  db.exec(TASKS_TABLE_SCHEMA_SQL);
  db.exec('CREATE INDEX IF NOT EXISTS idx_tasks_status ON tasks(status)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_tasks_project_path ON tasks(project_path)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_tasks_primary_session ON tasks(primary_session_id)');
  db.exec(TASK_EVENTS_TABLE_SCHEMA_SQL);
  db.exec('CREATE INDEX IF NOT EXISTS idx_task_events_task ON task_events(task_id, event_id)');
  db.exec(TASK_HANDOFFS_TABLE_SCHEMA_SQL);
  db.exec('CREATE INDEX IF NOT EXISTS idx_task_handoffs_task ON task_handoffs(task_id, handoff_id)');

  const seeded = db
    .prepare("SELECT value FROM app_config WHERE key = 'tasks_backfilled_v1'")
    .get() as { value: string } | undefined;
  if (seeded) {
    return;
  }

  if (!tableExists(db, 'sessions')) {
    return;
  }

  const unassignedSessions = db
    .prepare(
      `SELECT session_id, provider, custom_name, project_path, created_at, updated_at
       FROM sessions
       WHERE task_id IS NULL OR trim(task_id) = ''`
    )
    .all() as Array<{
      session_id: string;
      provider: string;
      custom_name: string | null;
      project_path: string | null;
      created_at: string | null;
      updated_at: string | null;
    }>;

  const insertTask = db.prepare(
    `INSERT INTO tasks (task_id, title, project_path, primary_session_id, provider, status, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, 'active', COALESCE(?, CURRENT_TIMESTAMP), COALESCE(?, CURRENT_TIMESTAMP))`
  );
  const assignSession = db.prepare('UPDATE sessions SET task_id = ?, role = ? WHERE session_id = ?');

  db.transaction(() => {
    for (const session of unassignedSessions) {
      const taskId = randomUUID();
      const title = session.custom_name?.trim() || '未命名任务';
      insertTask.run(
        taskId,
        title,
        session.project_path,
        session.session_id,
        session.provider,
        session.created_at,
        session.updated_at,
      );
      assignSession.run(taskId, 'main', session.session_id);
    }
    db.prepare(
      "INSERT INTO app_config (key, value) VALUES ('tasks_backfilled_v1', '1') ON CONFLICT(key) DO UPDATE SET value = '1'"
    ).run();
  })();

  if (unassignedSessions.length > 0) {
    console.log(`Running migration: Assigned ${unassignedSessions.length} existing session(s) to their own task`);
  }
};

/**
 * Creates the work-item delegation tables.
 *
 * Purely additive: this feature has no legacy rows to migrate, so the tables are
 * simply ensured on every boot. Indexes are created here (not in the schema
 * string) for the same reason the other feature tables are.
 */
const initializeWorkItemsSchema = (db: Database): void => {
  db.exec(WORK_ITEMS_TABLE_SCHEMA_SQL);
  addColumnToTableIfNotExists(db, 'work_items', getTableInfo(db, 'work_items').map((column) => column.name), 'role_id', 'TEXT');
  // Planned work discipline; legacy items stay NULL and keep their original order.
  addColumnToTableIfNotExists(db, 'work_items', getTableInfo(db, 'work_items').map((column) => column.name), 'discipline', 'TEXT');
  db.exec('CREATE INDEX IF NOT EXISTS idx_work_items_task ON work_items(task_id, created_at)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_work_items_status ON work_items(status)');
  db.exec(WORK_ITEM_RUNS_TABLE_SCHEMA_SQL);
  db.exec('CREATE INDEX IF NOT EXISTS idx_work_item_runs_item ON work_item_runs(work_item_id, started_at)');
};

export const runMigrations = (db: Database) => {
  try {
    const usersTableInfo = db.prepare('PRAGMA table_info(users)').all() as { name: string }[];
    const userColumnNames = usersTableInfo.map((column) => column.name);

    addColumnToTableIfNotExists(db, 'users', userColumnNames, 'git_name', 'TEXT');
    addColumnToTableIfNotExists(db, 'users', userColumnNames, 'git_email', 'TEXT');
    addColumnToTableIfNotExists(
      db,
      'users',
      userColumnNames,
      'has_completed_onboarding',
      'BOOLEAN DEFAULT 0'
    );

    db.exec(APP_CONFIG_TABLE_SCHEMA_SQL);
    db.exec(USER_NOTIFICATION_PREFERENCES_TABLE_SCHEMA_SQL);
    db.exec(VAPID_KEYS_TABLE_SCHEMA_SQL);
    db.exec(PUSH_SUBSCRIPTIONS_TABLE_SCHEMA_SQL);
    db.exec('CREATE INDEX IF NOT EXISTS idx_push_subscriptions_user_id ON push_subscriptions(user_id)');
    db.exec(NOTIFICATION_CHANNEL_ENDPOINTS_TABLE_SCHEMA_SQL);
    db.exec('CREATE INDEX IF NOT EXISTS idx_notification_channel_endpoints_user_channel ON notification_channel_endpoints(user_id, channel)');
    db.exec('CREATE INDEX IF NOT EXISTS idx_notification_channel_endpoints_enabled ON notification_channel_endpoints(enabled)');
    db.exec(PROVIDER_MODELS_TABLE_SCHEMA_SQL);
    db.exec(`
      CREATE INDEX IF NOT EXISTS idx_provider_models_provider_order
      ON provider_models(provider, sort_order, id)
    `);
    rebuildProviderModelsForNewProviders(db);
    db.exec(USER_PREFERENCES_TABLE_SCHEMA_SQL);
    db.exec(SESSION_DRAFTS_TABLE_SCHEMA_SQL);
    db.exec(SUPERSEDED_PROVIDER_SESSIONS_TABLE_SCHEMA_SQL);
    addSupersededTranscriptPathColumn(db);

    db.exec(PROJECTS_TABLE_SCHEMA_SQL);
    rebuildProjectsTableWithPrimaryKeySchema(db);

    migrateLegacyWorkspaceTableIntoProjects(db);
    rebuildSessionsTableWithProjectSchema(db);
    migrateLegacySessionNames(db);
    addProviderSessionIdMapping(db);
    addColumnToTableIfNotExists(
      db, 'sessions', getTableInfo(db, 'sessions').map((column) => column.name),
      'open_code_server_id', 'TEXT',
    );
    // Old titles have no provenance, so let OpenCode refresh cached names.
    addColumnToTableIfNotExists(
      db, 'sessions', getTableInfo(db, 'sessions').map((column) => column.name),
      'is_name_customized', 'BOOLEAN NOT NULL DEFAULT 0',
    );
    addSessionModelColumn(db);
    addSessionEffortColumn(db);
    addSessionLastRunOutcomeColumn(db);
    addForkedFromSessionIdColumn(db);
    addSessionHandoffColumn(db);
    addSessionTaskColumns(db);
    ensureProjectsForSessionPaths(db);
    db.exec(SCHEDULED_MESSAGES_TABLE_SCHEMA_SQL);
    // Created after the sessions table is final so its foreign key is valid on
    // upgraded installs whose sessions table was rebuilt above.
    db.exec(CHAT_RUNS_TABLE_SCHEMA_SQL);
    db.exec('CREATE INDEX IF NOT EXISTS idx_chat_runs_status ON chat_runs(status)');
    initializeSessionReadStates(db);
    // Group every pre-existing conversation into its own task so the task
    // layering can ship without changing what the sidebar already shows.
    initializeTasksSchema(db);
    addColumnToTableIfNotExists(db, 'tasks', getTableInfo(db, 'tasks').map((column) => column.name), 'selected_roles', "TEXT NOT NULL DEFAULT '[]'");
    addColumnToTableIfNotExists(db, 'tasks', getTableInfo(db, 'tasks').map((column) => column.name), 'origin', "TEXT NOT NULL DEFAULT 'legacy'");
    // Office tasks can pick a permission mode for their boss and writable worker turns.
    addColumnToTableIfNotExists(db, 'tasks', getTableInfo(db, 'tasks').map((column) => column.name), 'permission_mode', 'TEXT');
    // Earlier office tasks carried an explicit goal in task_created; lazily
    // claimed legacy sessions recorded only a title. Preserve that distinction.
    db.exec("UPDATE tasks SET origin = 'office' WHERE origin = 'legacy' AND task_id IN (SELECT task_id FROM task_events WHERE type = 'task_created' AND json_valid(payload) AND json_type(payload, '$.goal') = 'text')");
    db.exec(TASK_ROLES_TABLE_SCHEMA_SQL);
    for (const [name, definition] of [
      ['user_id', 'INTEGER'],
      ['preset_id', 'TEXT'],
      ['animal_id', "TEXT NOT NULL DEFAULT 'cat'"],
      ['accessory', "TEXT NOT NULL DEFAULT 'auto'"],
      ['level', 'INTEGER NOT NULL DEFAULT 1'],
      ['effort', 'TEXT'],
      ['fast_mode', 'INTEGER NOT NULL DEFAULT 0'],
      ['note', "TEXT NOT NULL DEFAULT ''"],
      ['credential_id', 'TEXT'],
      ['agent_override', 'INTEGER NOT NULL DEFAULT 1'],
      ['agents', "TEXT NOT NULL DEFAULT '[]'"],
      ['work_core_count', 'INTEGER NOT NULL DEFAULT 1'],
      ['max_concurrency', 'INTEGER NOT NULL DEFAULT 3'],
      // Null means the role predates discipline priorities; built-in jobs then
      // read their preset order, while custom roles read as no preference.
      ['disciplines', 'TEXT'],
    ] as const) addColumnToTableIfNotExists(db, 'task_roles', getTableInfo(db, 'task_roles').map((column) => column.name), name, definition);
    // Older role tables required a provider; unconfigured roles now remain nullable.
    if (getTableInfo(db, 'task_roles').find((column) => column.name === 'provider')?.notnull) {
      db.exec('ALTER TABLE task_roles RENAME TO task_roles__assigned');
      db.exec(TASK_ROLES_TABLE_SCHEMA_SQL);
      db.exec(`INSERT INTO task_roles (role_id, project_id, user_id, name, responsibility, note, kind, preset_id, animal_id, accessory, level, provider, credential_id, agent_override, model, open_code_server_id, effort, fast_mode, created_at, updated_at)
        SELECT role_id, project_id, user_id, name, responsibility, note, kind, preset_id, animal_id, accessory, level, provider, credential_id, agent_override, model, open_code_server_id, effort, fast_mode, created_at, updated_at FROM task_roles__assigned`);
      db.exec('DROP TABLE task_roles__assigned');
    }
    db.exec('CREATE INDEX IF NOT EXISTS idx_task_roles_project ON task_roles(project_id, created_at)');
    db.exec('CREATE INDEX IF NOT EXISTS idx_task_roles_user ON task_roles(user_id, created_at)');
    // Per-agent requirements (global or per-project) applied to boss and worker prompts.
    db.exec(TASK_ROLE_REQUIREMENTS_TABLE_SCHEMA_SQL);
    db.exec('CREATE INDEX IF NOT EXISTS idx_task_role_requirements_role ON task_role_requirements(user_id, role_id)');
    // Delegated work items and their execution runs (boss/worker concurrency).
    initializeWorkItemsSchema(db);

    db.exec('CREATE INDEX IF NOT EXISTS idx_session_ids_lookup ON sessions(session_id)');
    db.exec('CREATE INDEX IF NOT EXISTS idx_sessions_provider_session_id ON sessions(provider_session_id)');
    db.exec('CREATE INDEX IF NOT EXISTS idx_sessions_project_path ON sessions(project_path)');
    db.exec('CREATE INDEX IF NOT EXISTS idx_sessions_forked_from ON sessions(forked_from_session_id)');
    db.exec('CREATE INDEX IF NOT EXISTS idx_sessions_task_id ON sessions(task_id)');
    // The due-message poll runs on a timer; without this it table-scans.
    db.exec('CREATE INDEX IF NOT EXISTS idx_scheduled_messages_due ON scheduled_messages(status, scheduled_for)');
    db.exec('CREATE INDEX IF NOT EXISTS idx_scheduled_messages_session ON scheduled_messages(session_id)');
    db.exec('CREATE INDEX IF NOT EXISTS idx_sessions_is_archived ON sessions(isArchived)');
    db.exec('CREATE INDEX IF NOT EXISTS idx_projects_is_starred ON projects(isStarred)');
    db.exec('CREATE INDEX IF NOT EXISTS idx_projects_is_archived ON projects(isArchived)');

    db.exec('DROP INDEX IF EXISTS idx_session_names_lookup');
    db.exec('DROP INDEX IF EXISTS idx_sessions_workspace_path');
    db.exec('DROP INDEX IF EXISTS idx_workspace_original_paths_is_starred');
    db.exec('DROP INDEX IF EXISTS idx_workspace_original_paths_workspace_id');

    if (tableExists(db, 'workspace_original_paths')) {
      console.log('Running migration: Dropping legacy workspace_original_paths table');
      db.exec('DROP TABLE workspace_original_paths');
    }

    db.exec(LAST_SCANNED_AT_SQL);
    console.log('Database migrations completed successfully');
  } catch (error: any) {
    console.error('Error running migrations:', error.message);
    throw error;
  }
};
