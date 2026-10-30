import type { RoleAgentConfig, TaskDiscipline, TaskRoleTemplate } from '@/shared/types.js';

/**
 * Canonical work disciplines shared by the planner, dispatch ordering and the
 * role API. `name` is the user-facing label; `definition` tells the planner when
 * a work item belongs to that discipline.
 */
const TASK_DISCIPLINES: ReadonlyArray<{ id: TaskDiscipline; name: string; definition: string }> = [
  { id: 'design', name: '设计', definition: '澄清需求、设计系统边界与接口、定义交互和视觉规范' },
  { id: 'implement', name: '开发', definition: '编写代码、集成模块、执行数据迁移' },
  { id: 'diagnose', name: '排障', definition: '复现问题、定位根因、修复缺陷' },
  { id: 'verify', name: '验证', definition: '设计测试、执行回归、确认验收条件' },
  { id: 'review', name: '审查', definition: '审查正确性、安全边界与可维护性' },
  { id: 'document', name: '文档', definition: '编写使用说明、技术文档和交付记录' },
  { id: 'research', name: '调研', definition: '调查现状、核实资料、比较选型并输出证据' },
  { id: 'operate', name: '运维', definition: '维护构建、部署、监控和运行环境' },
];

const DISCIPLINE_IDS = new Set<string>(TASK_DISCIPLINES.map((entry) => entry.id));

/** True when a value is a supported discipline identifier. */
export function isTaskDiscipline(value: unknown): value is TaskDiscipline {
  return typeof value === 'string' && DISCIPLINE_IDS.has(value);
}

/** User-facing label for one discipline; unknown legacy values stay visible. */
export function taskDisciplineName(discipline: string | null | undefined): string {
  return TASK_DISCIPLINES.find((entry) => entry.id === discipline)?.name ?? discipline ?? '';
}

/**
 * Removes duplicates and unknown identifiers while preserving the caller's
 * priority order. Shared by role persistence and historical snapshots.
 */
export function normalizeDisciplines(value: unknown): TaskDiscipline[] {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.filter(isTaskDiscipline))];
}

/**
 * Position of `discipline` in the role's priority order. A lower number wins.
 * Missing roles, missing preferences and unlisted disciplines sort last.
 */
export function roleDisciplineRank(role: TaskRoleTemplate | null | undefined, discipline: string | null | undefined): number {
  const preferred = role?.disciplines ?? [];
  const target = discipline ?? preferred[0];
  if (!target) return Number.MAX_SAFE_INTEGER;
  const index = preferred.indexOf(target as TaskDiscipline);
  return index === -1 ? Number.MAX_SAFE_INTEGER : index;
}

/** Tasks routes and service share these fixed job descriptions and default avatars. */
export const ROLE_PRESETS: ReadonlyArray<{ id: string; name: string; kind: TaskRoleTemplate['kind']; responsibility: string; animalId: string; disciplines: TaskDiscipline[] }> = [
  { id: 'boss', name: '负责人', kind: 'boss', responsibility: '规划目标、分配工作、协调依赖、审查交付并推动整合。', animalId: 'lion', disciplines: [] },
  { id: 'solo', name: '全能执行者', kind: 'solo', responsibility: '独立完成分析、设计、实现、测试和交付。', animalId: 'fox', disciplines: ['design', 'implement', 'diagnose', 'verify'] },
  { id: 'product', name: '产品经理', kind: 'worker', responsibility: '梳理用户需求、明确范围与验收标准。', animalId: 'cat', disciplines: ['research', 'design'] },
  { id: 'research', name: '研究员', kind: 'worker', responsibility: '调查现状、核实资料、整理证据与建议。', animalId: 'owl', disciplines: ['research', 'document'] },
  { id: 'architect', name: '架构师', kind: 'worker', responsibility: '设计系统边界、数据流和关键技术方案。', animalId: 'wolf', disciplines: ['design', 'review'] },
  { id: 'designer', name: '设计师', kind: 'worker', responsibility: '设计交互、界面和视觉规范，并交付可实现的说明。', animalId: 'rabbit', disciplines: ['design', 'review'] },
  { id: 'frontend', name: '前端工程师', kind: 'worker', responsibility: '实现和维护前端界面、状态与交互。', animalId: 'red_panda', disciplines: ['implement', 'verify'] },
  { id: 'backend', name: '后端工程师', kind: 'worker', responsibility: '实现服务、接口、数据存储与业务逻辑。', animalId: 'bear', disciplines: ['implement', 'diagnose', 'verify'] },
  { id: 'mobile', name: '移动端工程师', kind: 'worker', responsibility: '实现移动端适配、原生集成和设备交互。', animalId: 'otter', disciplines: ['implement', 'verify'] },
  { id: 'database', name: '数据库工程师', kind: 'worker', responsibility: '设计数据结构、迁移与查询，并检查数据完整性。', animalId: 'hamster', disciplines: ['design', 'implement', 'verify'] },
  { id: 'qa', name: '测试工程师', kind: 'worker', responsibility: '设计测试、复现缺陷、验证功能和回归风险。', animalId: 'penguin', disciplines: ['verify', 'diagnose'] },
  { id: 'security', name: '安全工程师', kind: 'worker', responsibility: '检查身份鉴权、数据边界和安全风险。', animalId: 'tiger', disciplines: ['review', 'verify', 'diagnose'] },
  { id: 'devops', name: '运维工程师', kind: 'worker', responsibility: '维护构建、部署、监控和运行环境。', animalId: 'raccoon', disciplines: ['operate', 'implement', 'verify'] },
  { id: 'reviewer', name: '代码审查员', kind: 'worker', responsibility: '审查代码正确性、可维护性与回归风险。', animalId: 'eagle', disciplines: ['review', 'verify'] },
  { id: 'writer', name: '文档工程师', kind: 'worker', responsibility: '编写使用说明、技术文档和交付记录。', animalId: 'duck', disciplines: ['document', 'research'] },
  { id: 'analyst', name: '数据分析师', kind: 'worker', responsibility: '分析数据、指标与实验结果，输出可核查结论。', animalId: 'deer', disciplines: ['research', 'verify'] },
];

/** Stable animal identifiers used by Tasks and the pixel avatar picker. */
export const ROLE_ANIMALS: ReadonlyArray<{ id: string; name: string }> = [
  ['cat', '猫'], ['dog', '狗'], ['fox', '狐狸'], ['rabbit', '兔子'], ['bear', '熊'], ['panda', '熊猫'],
  ['wolf', '狼'], ['lion', '狮子'], ['tiger', '老虎'], ['leopard', '豹子'], ['otter', '水獭'], ['raccoon', '浣熊'],
  ['red_panda', '小熊猫'], ['koala', '考拉'], ['deer', '鹿'], ['moose', '驼鹿'], ['horse', '马'], ['zebra', '斑马'],
  ['cow', '牛'], ['sheep', '绵羊'], ['goat', '山羊'], ['pig', '猪'], ['mouse', '老鼠'], ['hamster', '仓鼠'],
  ['squirrel', '松鼠'], ['hedgehog', '刺猬'], ['monkey', '猴子'], ['gorilla', '大猩猩'], ['penguin', '企鹅'],
  ['owl', '猫头鹰'], ['duck', '鸭子'], ['chicken', '鸡'], ['eagle', '鹰'],
].map(([id, name]) => ({ id, name }));

/** Tasks service and worker scheduler read old snapshots with safe new-field defaults. */
export function readTaskRoleSnapshot(raw: string): TaskRoleTemplate[] {
  const roles = JSON.parse(raw || '[]') as Array<Partial<TaskRoleTemplate>>;
  return roles.map((role) => ({
    ...role,
    projectId: role.projectId ?? null,
    workCoreCount: role.workCoreCount ?? 1,
    maxConcurrency: role.maxConcurrency ?? 3,
    note: role.note ?? '',
    credentialId: role.credentialId ?? null,
    provider: role.provider ?? null,
    presetId: role.presetId ?? null,
    animalId: role.animalId ?? 'cat',
    accessory: role.accessory ?? 'auto',
    level: role.level ?? 1,
    effort: role.effort ?? null,
    fastMode: role.fastMode === true,
    disciplines: normalizeDisciplines(role.disciplines),
  })) as TaskRoleTemplate[];
}

export function leadRole(roles: TaskRoleTemplate[]): TaskRoleTemplate | undefined {
  return [...roles].reverse().find((role) => role.kind === 'boss' || role.kind === 'solo');
}

/**
 * Ordered Agent chain for a role, used in order when the current Agent is
 * exhausted or fails. When a role does not define its own chain, it falls back
 * to the global default Agent chain or its own scalar Agent.
 */
export function roleAgentChain(
  role: TaskRoleTemplate | undefined | null,
  defaultAgents?: RoleAgentConfig[] | null,
): RoleAgentConfig[] {
  if (!role) return defaultAgents && defaultAgents.length > 0 ? defaultAgents : [];
  const stored = Array.isArray(role.agents) ? role.agents.filter((agent) => Boolean(agent && agent.provider)) : [];
  if (stored.length) return stored;
  if (defaultAgents && defaultAgents.length > 0) return defaultAgents;
  return role.provider
    ? [{ provider: role.provider, model: role.model ?? null, credentialId: role.credentialId ?? null, openCodeServerId: role.openCodeServerId ?? null, effort: role.effort ?? null, fastMode: role.fastMode ?? false }]
    : [];
}
