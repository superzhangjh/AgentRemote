const USER_TABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT UNIQUE NOT NULL,
    password_hash TEXT NOT NULL,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    last_login DATETIME,
    is_active BOOLEAN DEFAULT 1,
    git_name TEXT,
    git_email TEXT,
    has_completed_onboarding BOOLEAN DEFAULT 0
);
`;

export const API_KEYS_TABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS api_keys (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL,
    key_name TEXT NOT NULL,
    api_key TEXT UNIQUE NOT NULL,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    last_used DATETIME,
    is_active BOOLEAN DEFAULT 1,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);
`;

export const USER_CREDENTIALS_TABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS user_credentials (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL,
    credential_name TEXT NOT NULL,
    credential_type TEXT NOT NULL, -- 'github_token', 'gitlab_token', 'bitbucket_token', etc.
    credential_value TEXT NOT NULL,
    description TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    is_active BOOLEAN DEFAULT 1,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);
`;

export const USER_NOTIFICATION_PREFERENCES_TABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS user_notification_preferences (
    user_id INTEGER PRIMARY KEY,
    preferences_json TEXT NOT NULL,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);
`;

export const VAPID_KEYS_TABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS vapid_keys (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    public_key TEXT NOT NULL,
    private_key TEXT NOT NULL,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);
`;

export const PUSH_SUBSCRIPTIONS_TABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS push_subscriptions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL,
    endpoint TEXT NOT NULL UNIQUE,
    keys_p256dh TEXT NOT NULL,
    keys_auth TEXT NOT NULL,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);
`;

export const NOTIFICATION_CHANNEL_ENDPOINTS_TABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS notification_channel_endpoints (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL,
    channel TEXT NOT NULL,
    endpoint_id TEXT NOT NULL,
    label TEXT,
    metadata_json TEXT,
    enabled BOOLEAN DEFAULT 1,
    last_seen_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(user_id, channel, endpoint_id),
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);
`;

export const PROJECTS_TABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS projects (
    project_id TEXT PRIMARY KEY NOT NULL,
    project_path TEXT NOT NULL UNIQUE,
    custom_project_name TEXT DEFAULT NULL,
    provider TEXT DEFAULT NULL,
    isStarred BOOLEAN DEFAULT 0,
    isArchived BOOLEAN DEFAULT 0
);
`;

/**
 * Paths the user permanently deleted.
 *
 * Provider synchronizers keep discovering sessions from files and provider
 * databases that CloudCLI does not own, so a deleted project would otherwise be
 * recreated by the next index pass. A tombstone makes the deletion final until
 * the user explicitly creates that path again.
 */
export const DELETED_PROJECT_PATHS_TABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS deleted_project_paths (
    project_path TEXT PRIMARY KEY NOT NULL,
    deleted_at DATETIME DEFAULT CURRENT_TIMESTAMP
);
`;

export const SCHEDULED_MESSAGES_TABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS scheduled_messages (
    id TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL,
    session_id TEXT NOT NULL,
    content TEXT NOT NULL,
    -- Composer preferences (model, effort, permission mode, attachments) as
    -- they were when the message was scheduled, so it runs the way the user
    -- set it up rather than however the session is configured hours later.
    options TEXT NOT NULL DEFAULT '{}',
    -- UTC. The client sends an absolute instant so the schedule does not move
    -- when the user changes time zone between scheduling and firing.
    scheduled_for DATETIME NOT NULL,
    -- pending | sent | failed | cancelled
    status TEXT NOT NULL DEFAULT 'pending',
    -- Why a failed one failed, shown next to it in the composer.
    failure_reason TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
    FOREIGN KEY (session_id) REFERENCES sessions(session_id) ON DELETE CASCADE
);
`;

export const SESSIONS_TABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS sessions (
    session_id TEXT NOT NULL,
    provider TEXT NOT NULL DEFAULT 'claude',
    -- The session id used by the provider CLI/SDK on disk (JSONL file name,
    -- store.db folder, sqlite row id, ...). \`session_id\` is the stable
    -- app-facing id that the frontend uses for the whole session lifetime;
    -- \`provider_session_id\` is filled in once the provider announces its own
    -- id mid-run, or equals \`session_id\` for sessions discovered on disk.
    provider_session_id TEXT,
    -- The OpenCode instance selected when this chat was created.
    open_code_server_id TEXT,
    custom_name TEXT,
    -- Explicit APP renames take priority over synchronized OpenCode titles.
    is_name_customized BOOLEAN NOT NULL DEFAULT 0,
    project_path TEXT,
    jsonl_path TEXT,
    -- Model and reasoning effort this session runs with. Written when the user
    -- changes either selection and on every send, so reopening a session
    -- restores its exact runtime configuration instead of provider defaults.
    model TEXT,
    effort TEXT,
    -- Outcome of this session's most recent run when it did NOT finish
    -- successfully: 'error' (the run failed) or 'interrupted' (the user
    -- stopped it). NULL once a run succeeds, or as soon as a new run starts.
    -- Persisted so a reloaded/cold client can still re-offer the resend of the
    -- turn that produced it.
    last_run_outcome TEXT,
    -- The app session this one was branched from, NULL for sessions created
    -- normally. Informational only: a fork is a fully independent provider
    -- session, and deleting the source does not affect it.
    forked_from_session_id TEXT,
    -- The app session this one was handed off from. Informational only: the new
    -- session is an independent provider session and does not depend on the source.
    handoff_from_session_id TEXT,
    -- The task (user-visible work unit) this execution session belongs to. Many
    -- sessions share one task id when the task has switched agents. NULL only on
    -- rows that predate the tasks migration and have not been claimed yet.
    task_id TEXT,
    -- This session's part in its task: 'main' for the historical single-session
    -- case, 'execution' for an agent-switch continuation. Reserved for the
    -- boss/worker roles a later milestone adds.
    role TEXT,
    isArchived BOOLEAN DEFAULT 0,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (session_id),
    FOREIGN KEY (project_path) REFERENCES projects(project_path)
    ON DELETE SET NULL
    ON UPDATE CASCADE
);
`;

export const LAST_SCANNED_AT_SQL = `
CREATE TABLE IF NOT EXISTS scan_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  last_scanned_at TIMESTAMP NULL
);
`;

export const APP_CONFIG_TABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS app_config (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);
`;

/**
 * Persistent custom-model library used by the Providers module.
 *
 * Only user-created models are stored here. Predefined models remain source-
 * controlled in each provider's `-models.provider.ts` adapter so they can be
 * updated without migrating application data. `model_id` is unique only within
 * a provider because different CLIs can accept the same identifier.
 */
export const PROVIDER_MODELS_TABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS provider_models (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    provider TEXT NOT NULL CHECK (provider IN ('claude', 'cursor', 'codex', 'gemini', 'antigravity', 'opencode', 'kiro', 'geminiweb')),
    model_id TEXT NOT NULL,
    model_name TEXT NOT NULL,
    sort_order INTEGER NOT NULL DEFAULT 0,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(provider, model_id)
);
`;

/**
 * Per-user application preferences that used to live in browser localStorage.
 *
 * One row per (user, key); `preference_value` is always a JSON document so a
 * key can hold a scalar (`"dark"`), a flag (`false`) or a whole settings blob
 * without the schema having to know which. Keeping them server-side is what
 * makes a preference follow the user from one device to another.
 */
export const USER_PREFERENCES_TABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS user_preferences (
    user_id INTEGER NOT NULL,
    preference_key TEXT NOT NULL,
    preference_value TEXT NOT NULL,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (user_id, preference_key),
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);
`;

/**
 * Unsent composer text and queued messages, per user and per chat scope.
 *
 * `draft_scope` is a session id, or `project:<projectId>` for a chat that has
 * not been sent yet and therefore has no session. Storing this server-side is
 * what lets a message typed on a laptop be finished on a phone.
 */
export const SESSION_DRAFTS_TABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS session_drafts (
    user_id INTEGER NOT NULL,
    draft_scope TEXT NOT NULL,
    draft_text TEXT NOT NULL DEFAULT '',
    queued_message TEXT,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (user_id, draft_scope),
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);
`;

/**
 * Provider sessions an app session has moved off, and must never move back to.
 *
 * Editing a message on a provider that cannot resume a transcript partway
 * (Codex) is done by branching: the conversation is copied up to the edited
 * turn and the app session follows the copy. The original transcript is left
 * on disk untouched — nothing is deleted — but it is no longer the session's,
 * and the indexer would otherwise rediscover it on its next full scan and hand
 * the session back to the version the user edited away from.
 */
export const SUPERSEDED_PROVIDER_SESSIONS_TABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS superseded_provider_sessions (
    provider_session_id TEXT NOT NULL,
    provider TEXT NOT NULL,
    session_id TEXT NOT NULL,
    -- The transcript the session left behind. Recorded because the session row
    -- stops pointing at it, and "delete this conversation from disk" has to
    -- reach every file the conversation ever lived in.
    jsonl_path TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (provider_session_id, provider)
);
`;

/**
 * The turn currently running for each session, persisted so a restart can pick
 * it up again.
 *
 * A provider turn runs inside the CloudCLI process (a spawned CLI/SDK child),
 * so a restart kills it mid-flight. The row is written when a run starts and
 * deleted when it settles; whatever is left behind therefore belongs to a turn
 * that was interrupted, and startup re-dispatches it. `content`/`options` are
 * the exact original send, so the resumed turn asks the provider for the same
 * thing it was doing. `resume_attempts` caps the retries: a turn that crashes
 * the server every time it is resumed would otherwise loop forever.
 */
export const CHAT_RUNS_TABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS chat_runs (
    session_id TEXT PRIMARY KEY NOT NULL,
    user_id INTEGER,
    provider TEXT NOT NULL,
    content TEXT NOT NULL,
    options TEXT NOT NULL DEFAULT '{}',
    resume_attempts INTEGER NOT NULL DEFAULT 0,
    -- running | finished; finished is written only by the safety nets, the row
    -- is normally deleted the moment the run settles.
    status TEXT NOT NULL DEFAULT 'running',
    started_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (session_id) REFERENCES sessions(session_id) ON DELETE CASCADE
);
`;

/**
 * Per-user, per-session read markers that drive the sidebar's "finished with
 * something unread" dot.
 *
 * `last_read_at` is the instant the user last had the session open. A session is
 * unread when its `updated_at` is newer than this value, which is how a run that
 * finished while the phone process was killed still surfaces as unread after a
 * cold start. Stored as an ISO-8601 UTC string so comparisons never depend on
 * SQLite's local-time parsing of `CURRENT_TIMESTAMP`.
 */
export const SESSION_READ_STATES_TABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS session_read_states (
    user_id INTEGER NOT NULL,
    session_id TEXT NOT NULL,
    last_read_at DATETIME NOT NULL,
    PRIMARY KEY (user_id, session_id),
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
    FOREIGN KEY (session_id) REFERENCES sessions(session_id) ON DELETE CASCADE
);
`;

/**
 * The user-visible work unit, independent of any single provider session.
 *
 * A task owns the goal, the title and the unified timeline the user sees; it
 * survives an agent switch because `task_id` never changes when the underlying
 * provider session does. `sessions` rows are the execution sessions that carry
 * it out — one per agent the task has run on. `primary_session_id` is the
 * execution session currently acting as the task's main agent.
 *
 * Foreign keys are intentionally omitted: a task is a logical grouping and must
 * keep working even if a project path or the owning user is removed, so rows are
 * pruned explicitly by the tasks module instead of by cascades.
 */
export const TASKS_TABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS tasks (
    task_id TEXT PRIMARY KEY NOT NULL,
    user_id INTEGER,
    title TEXT,
    -- The original user goal. Used as the anchor of every handoff summary so a
    -- task keeps its objective even after several agent switches.
    goal TEXT,
    project_path TEXT,
    -- The execution session currently acting as the task's main agent.
    primary_session_id TEXT,
    -- Provider of the primary execution session, denormalized for list views.
    provider TEXT,
    -- Snapshot of selected role templates; old tasks keep the empty array.
    selected_roles TEXT NOT NULL DEFAULT '[]',
    -- office tasks appear in project offices; legacy tasks back old agent chats.
    origin TEXT NOT NULL DEFAULT 'legacy',
    -- Permission mode for boss and writable worker turns; NULL uses the app default.
    permission_mode TEXT,
    -- active | archived
    status TEXT NOT NULL DEFAULT 'active',
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
);
`;

/**
 * Append-only unified timeline for one task.
 *
 * The user sees this merged view instead of the raw transcript of whichever
 * provider session happens to be current. `execution_id` attributes an event to
 * the execution session that produced it (NULL for user/system events), and
 * `work_item_id` is reserved for the boss/worker work items added in a later
 * milestone.
 */
export const TASK_EVENTS_TABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS task_events (
    event_id INTEGER PRIMARY KEY AUTOINCREMENT,
    task_id TEXT NOT NULL,
    execution_id TEXT,
    work_item_id TEXT,
    type TEXT NOT NULL,
    payload TEXT NOT NULL DEFAULT '{}',
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);
`;

/**
 * A user-defined requirement applied to a role/agent, either globally or within one project.
 * `trigger_text` is an optional free-text condition; an empty value means it always applies.
 */
export const TASK_ROLE_REQUIREMENTS_TABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS task_role_requirements (
    requirement_id TEXT PRIMARY KEY NOT NULL,
    user_id INTEGER,
    role_id TEXT NOT NULL,
    project_id TEXT,
    trigger_text TEXT NOT NULL DEFAULT '',
    content TEXT NOT NULL DEFAULT '',
    enabled INTEGER NOT NULL DEFAULT 1,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
);
`;

/** User-level role templates. Existing project roles are claimed by their owner on first access. */
export const TASK_ROLES_TABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS task_roles (
    role_id TEXT PRIMARY KEY NOT NULL,
    project_id TEXT NOT NULL,
    user_id INTEGER,
    name TEXT NOT NULL,
    responsibility TEXT NOT NULL DEFAULT '',
    note TEXT NOT NULL DEFAULT '',
    kind TEXT NOT NULL CHECK(kind IN ('boss', 'worker', 'solo')),
    preset_id TEXT,
    animal_id TEXT NOT NULL DEFAULT 'cat',
    accessory TEXT NOT NULL DEFAULT 'auto',
    level INTEGER NOT NULL DEFAULT 1,
    provider TEXT,
    credential_id TEXT,
    agent_override INTEGER NOT NULL DEFAULT 1,
    model TEXT,
    open_code_server_id TEXT,
    effort TEXT,
    fast_mode INTEGER NOT NULL DEFAULT 0,
    agents TEXT NOT NULL DEFAULT '[]',
    work_core_count INTEGER NOT NULL DEFAULT 1,
    max_concurrency INTEGER NOT NULL DEFAULT 3,
    -- JSON array of TaskDiscipline ids ordered by priority; NULL on legacy rows.
    disciplines TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
);
`;

/**
 * A structured handoff created when a task's main agent changes.
 *
 * Unlike the legacy full-transcript handoff, `summary` is an updatable brief
 * (goal, completed work, pending work, git state, recent turns) that a later
 * switch back to the same provider can reuse instead of re-deriving it.
 */
export const TASK_HANDOFFS_TABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS task_handoffs (
    handoff_id INTEGER PRIMARY KEY AUTOINCREMENT,
    task_id TEXT NOT NULL,
    from_session_id TEXT,
    to_session_id TEXT NOT NULL,
    from_provider TEXT,
    to_provider TEXT NOT NULL,
    summary TEXT NOT NULL,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);
`;

/**
 * One unit of delegated work inside a task (the PRD's "工作单").
 *
 * A boss assigns a work item to a worker execution session. The item carries
 * everything the worker needs to run without re-deriving it: the objective, the
 * verifiable acceptance, the allowed file/module scope, its dependency list, the
 * required result format, and whether it may modify the repository. The delivery
 * columns hold the worker's result for the boss to accept.
 */
export const WORK_ITEMS_TABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS work_items (
    work_item_id TEXT PRIMARY KEY NOT NULL,
    task_id TEXT NOT NULL,
    title TEXT,
    -- Objective and verifiable completion conditions.
    goal TEXT,
    acceptance TEXT,
    -- Allowed modules or file scope.
    scope TEXT,
    -- JSON array of work_item_id this item depends on.
    dependencies TEXT NOT NULL DEFAULT '[]',
    -- Required shape of the returned result.
    result_format TEXT,
    -- Planned work discipline (design, implement, diagnose, ...); NULL on legacy items.
    discipline TEXT,
    -- 1 when the worker may write the repository (it then gets its own worktree).
    can_modify_repo INTEGER NOT NULL DEFAULT 1,
    -- pending | running | delivered | accepted | failed | cancelled | interrupted
    status TEXT NOT NULL DEFAULT 'pending',
    -- The worker execution session currently (or last) assigned to this item.
    assignee_session_id TEXT,
    provider TEXT,
    model TEXT,
    -- Role template selected when this task was created; retained after role deletion.
    role_id TEXT,
    -- The isolated checkout a write-capable worker runs in; NULL for read-only.
    worktree_path TEXT,
    branch TEXT,
    delivery_summary TEXT,
    delivery_files TEXT,
    delivery_tests TEXT,
    delivery_risks TEXT,
    delivery_blockers TEXT,
    run_attempts INTEGER NOT NULL DEFAULT 0,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
);
`;

/**
 * One execution attempt of a work item (the PRD's "执行轮次").
 *
 * Persisted so a restart can tell which workers were actually running, so a
 * failed item can be retried or re-assigned to another provider, and so token
 * usage can be attributed per item (and summed per task) for cost reporting.
 */
export const WORK_ITEM_RUNS_TABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS work_item_runs (
    run_id TEXT PRIMARY KEY NOT NULL,
    work_item_id TEXT NOT NULL,
    session_id TEXT,
    provider TEXT,
    -- running | completed | failed | aborted | interrupted
    status TEXT NOT NULL DEFAULT 'running',
    tokens_used INTEGER NOT NULL DEFAULT 0,
    cost_estimate REAL,
    -- 1 when the provider cannot report exact usage (e.g. Cursor).
    usage_unknown INTEGER NOT NULL DEFAULT 0,
    error TEXT,
    started_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    finished_at DATETIME
);
`;

/**
 * One "工作志" entry an employee accumulates when it delivers a work item.
 *
 * Created automatically from a successful delivery: the record keeps what was
 * done, the derived tags that group it, and the path of the Obsidian markdown
 * note it was written to. Tag groups aggregate into the vault's "技术手册"
 * pages, so later work can be guided by previous records with the same tag.
 */
export const WORK_RECORDS_TABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS work_records (
    record_id TEXT PRIMARY KEY NOT NULL,
    task_id TEXT NOT NULL,
    work_item_id TEXT,
    session_id TEXT,
    role_id TEXT,
    employee_name TEXT,
    provider TEXT,
    title TEXT NOT NULL,
    summary TEXT,
    files TEXT,
    tests TEXT,
    -- JSON string array of canonical tags; empty when none were derived.
    tags TEXT NOT NULL DEFAULT '[]',
    project_path TEXT,
    -- Obsidian note path that mirrors this record; NULL when the vault write failed.
    vault_path TEXT,
    -- Mirror status of the ai-memory wiki write: null | stored | unavailable | failed.
    ai_memory_mirror TEXT,
    tokens_used INTEGER NOT NULL DEFAULT 0,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);
`;

export const INIT_SCHEMA_SQL = `
-- Initialize authentication database
PRAGMA foreign_keys = ON;

${USER_TABLE_SCHEMA_SQL}
-- Indexes for performance for user lookups
CREATE INDEX IF NOT EXISTS idx_users_username ON users(username);
CREATE INDEX IF NOT EXISTS idx_users_active ON users(is_active);

${API_KEYS_TABLE_SCHEMA_SQL}
CREATE INDEX IF NOT EXISTS idx_api_keys_key ON api_keys(api_key);
CREATE INDEX IF NOT EXISTS idx_api_keys_user_id ON api_keys(user_id);
CREATE INDEX IF NOT EXISTS idx_api_keys_active ON api_keys(is_active);

${USER_CREDENTIALS_TABLE_SCHEMA_SQL}
CREATE INDEX IF NOT EXISTS idx_user_credentials_user_id ON user_credentials(user_id);
CREATE INDEX IF NOT EXISTS idx_user_credentials_type ON user_credentials(credential_type);
CREATE INDEX IF NOT EXISTS idx_user_credentials_active ON user_credentials(is_active);

${USER_NOTIFICATION_PREFERENCES_TABLE_SCHEMA_SQL}
CREATE INDEX IF NOT EXISTS idx_user_notification_preferences_user_id ON user_notification_preferences(user_id);

${VAPID_KEYS_TABLE_SCHEMA_SQL}

${PUSH_SUBSCRIPTIONS_TABLE_SCHEMA_SQL}
CREATE INDEX IF NOT EXISTS idx_push_subscriptions_user_id ON push_subscriptions(user_id);

${NOTIFICATION_CHANNEL_ENDPOINTS_TABLE_SCHEMA_SQL}
CREATE INDEX IF NOT EXISTS idx_notification_channel_endpoints_user_channel ON notification_channel_endpoints(user_id, channel);
CREATE INDEX IF NOT EXISTS idx_notification_channel_endpoints_enabled ON notification_channel_endpoints(enabled);

${PROJECTS_TABLE_SCHEMA_SQL}
-- NOTE: These indexes are created in migrations after legacy table-shape repairs.
-- Creating them here can fail on upgraded installs where projects lacks those columns.

${DELETED_PROJECT_PATHS_TABLE_SCHEMA_SQL}

${SESSIONS_TABLE_SCHEMA_SQL}
CREATE INDEX IF NOT EXISTS idx_session_ids_lookup ON sessions(session_id);
-- NOTE: This index is created in migrations after sessions is rebuilt to include project_path.
-- Creating it here can fail on upgraded installs where the legacy sessions table has no project_path.

${LAST_SCANNED_AT_SQL}

${APP_CONFIG_TABLE_SCHEMA_SQL}

${PROVIDER_MODELS_TABLE_SCHEMA_SQL}
CREATE INDEX IF NOT EXISTS idx_provider_models_provider_order
ON provider_models(provider, sort_order, id);

${USER_PREFERENCES_TABLE_SCHEMA_SQL}

${SESSION_DRAFTS_TABLE_SCHEMA_SQL}

${SUPERSEDED_PROVIDER_SESSIONS_TABLE_SCHEMA_SQL}

${CHAT_RUNS_TABLE_SCHEMA_SQL}
CREATE INDEX IF NOT EXISTS idx_chat_runs_status ON chat_runs(status);

${SESSION_READ_STATES_TABLE_SCHEMA_SQL}
CREATE INDEX IF NOT EXISTS idx_session_read_states_user ON session_read_states(user_id);

${TASKS_TABLE_SCHEMA_SQL}
CREATE INDEX IF NOT EXISTS idx_tasks_status ON tasks(status);
CREATE INDEX IF NOT EXISTS idx_tasks_project_path ON tasks(project_path);
CREATE INDEX IF NOT EXISTS idx_tasks_primary_session ON tasks(primary_session_id);

${TASK_EVENTS_TABLE_SCHEMA_SQL}
${TASK_ROLES_TABLE_SCHEMA_SQL}
CREATE INDEX IF NOT EXISTS idx_task_roles_project ON task_roles(project_id, created_at);
CREATE INDEX IF NOT EXISTS idx_task_events_task ON task_events(task_id, event_id);

${TASK_ROLE_REQUIREMENTS_TABLE_SCHEMA_SQL}
CREATE INDEX IF NOT EXISTS idx_task_role_requirements_role ON task_role_requirements(user_id, role_id);

${TASK_HANDOFFS_TABLE_SCHEMA_SQL}
CREATE INDEX IF NOT EXISTS idx_task_handoffs_task ON task_handoffs(task_id, handoff_id);

${WORK_ITEMS_TABLE_SCHEMA_SQL}
CREATE INDEX IF NOT EXISTS idx_work_items_task ON work_items(task_id, created_at);
CREATE INDEX IF NOT EXISTS idx_work_items_status ON work_items(status);

${WORK_ITEM_RUNS_TABLE_SCHEMA_SQL}
CREATE INDEX IF NOT EXISTS idx_work_item_runs_item ON work_item_runs(work_item_id, started_at);

${WORK_RECORDS_TABLE_SCHEMA_SQL}
CREATE INDEX IF NOT EXISTS idx_work_records_task ON work_records(task_id, created_at);
CREATE INDEX IF NOT EXISTS idx_work_records_project ON work_records(project_path, created_at);
`;
