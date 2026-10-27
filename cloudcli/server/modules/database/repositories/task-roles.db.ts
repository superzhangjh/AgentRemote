import { getConnection } from '@/modules/database/connection.js';
import type { LLMProvider } from '@/shared/types.js';

/** Persisted global role template; task snapshots keep a copy after edits or deletion. */
export type TaskRoleRow = {
  role_id: string;
  project_id: string;
  user_id: number | null;
  name: string;
  responsibility: string;
  note: string;
  kind: 'boss' | 'worker' | 'solo';
  preset_id: string | null;
  animal_id: string;
  accessory: 'auto' | 'none' | 'leader' | 'engineer' | 'designer' | 'reviewer';
  level: 1 | 2 | 3;
  provider: LLMProvider | null;
  credential_id: string | null;
  agent_override: number;
  model: string | null;
  open_code_server_id: string | null;
  effort: string | null;
  fast_mode: number;
  agents: string;
  /** JSON array of discipline ids in priority order; NULL for legacy roles. */
  disciplines: string | null;
  work_core_count?: number;
  max_concurrency?: number;
  created_at: string;
  updated_at: string;
};

const columns = 'role_id, project_id, user_id, name, responsibility, note, kind, preset_id, animal_id, accessory, level, provider, credential_id, agent_override, model, open_code_server_id, effort, fast_mode, agents, disciplines, work_core_count, max_concurrency, created_at, updated_at';

/** Tasks module stores reusable role templates through this database boundary. */
export const taskRolesDb = {
  list(userId: number): TaskRoleRow[] {
    // Pre-global roles had a project but no owner. First authenticated user
    // claims them; new roles remain scoped to their creator.
    getConnection().prepare('UPDATE task_roles SET user_id = ? WHERE user_id IS NULL').run(userId);
    return getConnection().prepare(`SELECT ${columns} FROM task_roles WHERE user_id = ? ORDER BY created_at, rowid`).all(userId) as TaskRoleRow[];
  },
  get(roleId: string, userId: number): TaskRoleRow | null {
    this.list(userId);
    return (getConnection().prepare(`SELECT ${columns} FROM task_roles WHERE role_id = ? AND user_id = ?`).get(roleId, userId) as TaskRoleRow | undefined) ?? null;
  },
  create(input: Omit<TaskRoleRow, 'created_at' | 'updated_at'>): void {
    getConnection().prepare('INSERT INTO task_roles (role_id, project_id, user_id, name, responsibility, note, kind, preset_id, animal_id, accessory, level, provider, credential_id, agent_override, model, open_code_server_id, effort, fast_mode, agents, disciplines, work_core_count, max_concurrency) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(input.role_id, input.project_id, input.user_id, input.name, input.responsibility, input.note, input.kind, input.preset_id, input.animal_id, input.accessory, input.level, input.provider, input.credential_id, input.agent_override, input.model, input.open_code_server_id, input.effort, input.fast_mode, input.agents, input.disciplines, input.work_core_count ?? 1, input.max_concurrency ?? 3);
  },
  update(input: Omit<TaskRoleRow, 'created_at' | 'updated_at'>): void {
    getConnection().prepare('UPDATE task_roles SET name = ?, responsibility = ?, note = ?, kind = ?, preset_id = ?, animal_id = ?, accessory = ?, level = ?, provider = ?, credential_id = ?, agent_override = ?, model = ?, open_code_server_id = ?, effort = ?, fast_mode = ?, agents = ?, disciplines = ?, work_core_count = ?, max_concurrency = ?, updated_at = CURRENT_TIMESTAMP WHERE role_id = ? AND user_id = ?').run(input.name, input.responsibility, input.note, input.kind, input.preset_id, input.animal_id, input.accessory, input.level, input.provider, input.credential_id, input.agent_override, input.model, input.open_code_server_id, input.effort, input.fast_mode, input.agents, input.disciplines, input.work_core_count ?? 1, input.max_concurrency ?? 3, input.role_id, input.user_id);
  },
  delete(roleId: string, userId: number): void {
    getConnection().prepare('DELETE FROM task_roles WHERE role_id = ? AND user_id = ?').run(roleId, userId);
  },
};
