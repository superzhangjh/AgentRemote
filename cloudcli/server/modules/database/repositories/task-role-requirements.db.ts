import { getConnection } from '@/modules/database/connection.js';

/** Persisted per-agent requirement; `project_id` null means it applies to every project. */
export type TaskRoleRequirementRow = {
  requirement_id: string;
  user_id: number | null;
  role_id: string;
  project_id: string | null;
  trigger_text: string;
  content: string;
  enabled: number;
  created_at: string;
  updated_at: string;
};

const columns = 'requirement_id, user_id, role_id, project_id, trigger_text, content, enabled, created_at, updated_at';

/** Tasks module stores per-agent requirements through this database boundary. */
export const taskRoleRequirementsDb = {
  list(userId: number): TaskRoleRequirementRow[] {
    return getConnection().prepare(`SELECT ${columns} FROM task_role_requirements WHERE user_id = ? ORDER BY created_at, rowid`).all(userId) as TaskRoleRequirementRow[];
  },
  listForRole(userId: number, roleId: string): TaskRoleRequirementRow[] {
    return getConnection().prepare(`SELECT ${columns} FROM task_role_requirements WHERE user_id = ? AND role_id = ? ORDER BY created_at, rowid`).all(userId, roleId) as TaskRoleRequirementRow[];
  },
  get(requirementId: string, userId: number): TaskRoleRequirementRow | null {
    return (getConnection().prepare(`SELECT ${columns} FROM task_role_requirements WHERE requirement_id = ? AND user_id = ?`).get(requirementId, userId) as TaskRoleRequirementRow | undefined) ?? null;
  },
  create(input: Omit<TaskRoleRequirementRow, 'created_at' | 'updated_at'>): void {
    getConnection().prepare('INSERT INTO task_role_requirements (requirement_id, user_id, role_id, project_id, trigger_text, content, enabled) VALUES (?, ?, ?, ?, ?, ?, ?)').run(input.requirement_id, input.user_id, input.role_id, input.project_id, input.trigger_text, input.content, input.enabled);
  },
  update(input: Omit<TaskRoleRequirementRow, 'created_at' | 'updated_at'>): void {
    getConnection().prepare('UPDATE task_role_requirements SET role_id = ?, project_id = ?, trigger_text = ?, content = ?, enabled = ?, updated_at = CURRENT_TIMESTAMP WHERE requirement_id = ? AND user_id = ?').run(input.role_id, input.project_id, input.trigger_text, input.content, input.enabled, input.requirement_id, input.user_id);
  },
  delete(requirementId: string, userId: number): void {
    getConnection().prepare('DELETE FROM task_role_requirements WHERE requirement_id = ? AND user_id = ?').run(requirementId, userId);
  },
};
