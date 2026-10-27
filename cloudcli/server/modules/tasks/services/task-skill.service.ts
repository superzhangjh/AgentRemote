import { constants } from 'node:fs';
import { mkdir, open, realpath } from 'node:fs/promises';
import path from 'node:path';

import type { WorkItemView } from '@/shared/types.js';
import { AppError } from '@/shared/utils.js';

type SkillTask = { taskId: string; title: string; goal: string | null; projectPath: string | null; workItems: WorkItemView[] };

function redactSecrets(value: string): string {
  return value
    .replace(/\b(?:sk|pk|gl|ghp|gho|github_pat)[-_][A-Za-z0-9_-]{16,}\b/g, '[REDACTED]')
    .replace(/\bBearer\s+[^\s"']+/gi, 'Bearer [REDACTED]')
    .replace(/((?:api[_ -]?key|access[_ -]?token|secret|password|authorization|密钥|密码)\s*[=:：]\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi, '$1[REDACTED]')
    .replace(/(https?:\/\/)[^/\s@]+:[^/\s@]+@/gi, '$1[REDACTED]@');
}

function preview(task: SkillTask, requestedName?: string) {
  const name = requestedName?.trim() || `task-${task.taskId.slice(0, 12).toLowerCase().replace(/[^a-z0-9-]/g, '-')}`;
  if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(name)) throw new AppError('Skill 名称只能使用小写字母、数字和连字符，最多 63 字。', { code: 'INVALID_SKILL_NAME', statusCode: 400 });
  const title = redactSecrets(task.title);
  const description = `继续执行或重复完成“${title}”任务时使用，按照已记录的目标、工作节点和验收要求推进。`.slice(0, 1000);
  const nodes = task.workItems.map((item, index) => {
    const depends = item.dependencies.map((id) => task.workItems.find((entry) => entry.workItemId === id)?.title ?? id);
    return [`### ${index + 1}. ${item.title}`, item.goal || '', item.scope ? `范围：${item.scope}` : '', item.acceptance ? `验收：${item.acceptance}` : '', depends.length ? `前置节点：${depends.join('、')}` : '', item.resultFormat ? `交付格式：${item.resultFormat}` : '', item.delivery?.tests ? `已使用的验证：${item.delivery.tests}` : ''].filter(Boolean).join('\n\n');
  });
  const content = `---\nname: ${name}\ndescription: ${JSON.stringify(description)}\n---\n\n# ${title}\n\n## 目标\n\n${redactSecrets(task.goal ?? title)}\n\n## 执行方法\n\n先检查当前项目、文件和已有成果，确认哪些步骤仍需完成；保留用户修改，避免重复执行已完成节点。按下列依赖顺序推进，并核实实际交付及验证结果。\n\n${nodes.length ? redactSecrets(nodes.join('\n\n')) : '依据任务目标完成必要的分析、实现和验证。'}\n\n## 继续执行\n\n在当前项目运行此 Skill。将新的要求与上述目标结合；涉及部署、发布或对外操作时，遵循本次用户授权。报告完成的节点、验证结果和剩余阻塞。\n`;
  return { name, relativePath: `.agents/skills/${name}/SKILL.md`, content };
}

/** Tasks uses this service to generate downloadable skills and safely install them in the owning project. */
export const taskSkillService = {
  preview,
  async save(task: SkillTask, name?: string) {
    const skill = preview(task, name);
    if (!task.projectPath) throw new AppError('任务没有可写入的项目。', { code: 'TASK_PROJECT_PATH_MISSING', statusCode: 409 });
    const root = await realpath(task.projectPath).catch(() => { throw new AppError('项目目录不存在。', { code: 'PROJECT_PATH_UNAVAILABLE', statusCode: 409 }); });
    // Check every existing ancestor before creating the next directory so a
    // symlink cannot redirect skill writes outside the user's selected project.
    let directory = root;
    for (const part of ['.agents', 'skills', skill.name]) {
      directory = path.join(directory, part);
      await mkdir(directory).catch((error: NodeJS.ErrnoException) => { if (error.code !== 'EEXIST') throw error; });
      const resolved = await realpath(directory);
      if (resolved !== directory || !resolved.startsWith(`${root}${path.sep}`)) throw new AppError('Skill 路径包含符号链接，无法写入。', { code: 'SKILL_PATH_INVALID', statusCode: 400 });
    }
    const target = path.join(directory, 'SKILL.md');
    const handle = await open(target, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'EEXIST') throw new AppError('同名 Skill 已存在，请换一个名称。', { code: 'SKILL_ALREADY_EXISTS', statusCode: 409 });
      throw error;
    });
    try { await handle.writeFile(skill.content, 'utf8'); } finally { await handle.close(); }
    return { ...skill, path: target };
  },
};
