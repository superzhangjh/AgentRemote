import { promises as fs } from 'node:fs';
import path from 'node:path';

import { userPreferencesDb } from '@/modules/database/index.js';
import type { WorkRecordRow } from '@/modules/database/index.js';

/** Default Obsidian vault directory, next to the other `~/.cloudcli` data. */
export const DEFAULT_VAULT_PATH = path.join(process.env.HOME ?? process.env.USERPROFILE ?? '', '.cloudcli', 'obsidian-vault');

/** User preference key that stores an explicit vault path. */
const VAULT_PREFERENCE_KEY = 'officeVaultPath';

/** One line of YAML frontmatter, or null when the field is empty and must be omitted. */
type FrontmatterField = string | number | string[] | null | undefined;

/** Escapes a scalar for double-quoted YAML. */
function quoteScalar(value: string | number): string {
  return `"${String(value).replace(/\\/g, '\\\\').replace(/"/g, "'")}"`;
}

/** Builds a YAML frontmatter block; empty scalar fields and empty lists are omitted. */
export function buildFrontmatter(fields: Record<string, FrontmatterField>): string {
  const lines: string[] = [];
  for (const [key, value] of Object.entries(fields)) {
    if (value == null || value === '') continue;
    if (Array.isArray(value)) {
      if (!value.length) continue;
      lines.push(`${key}:`);
      for (const entry of value) lines.push(`  - ${quoteScalar(entry)}`);
    } else {
      lines.push(`${key}: ${quoteScalar(value)}`);
    }
  }
  return lines.length ? `---\n${lines.join('\n')}\n---\n` : '';
}

/** Reads the configured vault directory, expanding `~` and falling back to the default location. */
export function resolveVaultPath(userId: number | null | undefined): { vaultPath: string; configured: boolean } {
  if (userId != null) {
    const preferences = userPreferencesDb.getPreferences(userId) as { officeVaultPath?: unknown };
    if (typeof preferences.officeVaultPath === 'string' && preferences.officeVaultPath.trim()) {
      const raw = preferences.officeVaultPath.trim();
      const expanded = raw.startsWith('~') ? path.join(process.env.HOME ?? raw, raw.slice(1)) : raw;
      return { vaultPath: path.resolve(expanded), configured: true };
    }
  }
  return { vaultPath: DEFAULT_VAULT_PATH, configured: false };
}

/** Saves (or clears, with a null value) the user's vault path preference. */
export function storeVaultPath(userId: number, vaultPath: string | null): void {
  userPreferencesDb.savePreferences(userId, { [VAULT_PREFERENCE_KEY]: vaultPath ?? undefined });
}

/** Writes one markdown note, creating parent directories; returns the absolute path. */
export async function writeVaultNote(vaultPath: string, relativePath: string, content: string): Promise<string> {
  const absolute = path.join(vaultPath, relativePath);
  await fs.mkdir(path.dirname(absolute), { recursive: true });
  await fs.writeFile(absolute, content, 'utf8');
  return absolute;
}

/** Removes characters Obsidian forbids in tags; null when nothing usable remains. */
export function normalizeTag(value: string): string | null {
  const cleaned = value.replace(/^#/, '').trim().replace(/\s+/g, '-').replace(/[\\/:|#"^%#![\]{}().,;，。、]/g, '');
  if (!cleaned || cleaned.length > 32) return null;
  return cleaned;
}

/**
 * Renders one work record as an Obsidian note body. The generated markdown is
 * the durable copy in the employee's vault; the database row stays the index.
 */
export function renderWorkRecordNote(record: {
  title: string;
  employeeName: string | null;
  provider: string | null;
  tags: string[];
  taskTitle: string | null;
  workItemTitle: string | null;
  branch: string | null;
  summary: string | null;
  files: string | null;
  tests: string | null;
  createdAt: Date;
}): string {
  const date = record.createdAt.toISOString().slice(0, 10);
  const frontmatter = buildFrontmatter({
    tags: record.tags,
    员工: record.employeeName,
    Agent: record.provider,
    任务: record.taskTitle,
    工单: record.workItemTitle,
    分支: record.branch,
    日期: date,
    type: '工作志',
  });
  const body = [
    `# ${record.title}`,
    '',
    `- 员工：${record.employeeName ?? '未知'}${record.provider ? `（${record.provider}）` : ''}`,
    `- 任务：${record.taskTitle ?? '未知'}`,
    `- 日期：${date}`,
    ...(record.tags.length ? [`- 标签：${record.tags.map((tag) => `#${tag}`).join(' ')}`] : []),
    ...(record.branch ? [`- 分支：${record.branch}`] : []),
    '',
    '## 摘要',
    record.summary?.trim() || '（无摘要）',
  ];
  if (record.files?.trim()) body.push('', '## 改动文件', record.files.trim());
  if (record.tests?.trim()) body.push('', '## 验证结果', record.tests.trim());
  return `${frontmatter}\n${body.join('\n')}\n`;
}

/**
 * Rebuilds the vault's `技术手册/<tag>` aggregation page from the stored
 * records, so regenerating from the database keeps it idempotent and ordered.
 */
export function renderTagManual(tag: string, records: WorkRecordRow[]): string {
  const listed = ['# 工作志记录', '', ...records.map((row) => {
    const date = (row.created_at ?? '').slice(0, 10);
    const summary = (row.summary ?? '').replace(/\s*\n\s*/g, ' ').slice(0, 200);
    return `- **${date} ${row.employee_name ?? '员工'}** · ${row.title}${summary ? `\n  ${summary}` : ''}${row.vault_path ? `\n  笔记：${row.vault_path}` : ''}`;
  }), '', ...['# 使用提示：在后续开发中引用此标签，可以让新工作直接延续既有的做法与结论。']];
  return `---\ntags:\n  - "${tag}"\ntype: 技术手册\n---\n技术手册 · ${tag}\n\n${listed.join('\n')}\n`;
}

/** Renders the 交接手记 note that mirrors a structured agent handoff. */
export function renderHandoffNote(input: {
  taskTitle: string | null;
  taskGoal: string | null;
  fromProvider: string | null;
  toProvider: string | null;
  summary: string;
  createdAt: Date;
}): string {
  const date = input.createdAt.toISOString().slice(0, 10);
  const frontmatter = buildFrontmatter({
    tags: ['交接手记'],
    任务: input.taskTitle,
    来源: input.fromProvider,
    接手: input.toProvider,
    日期: date,
    type: '交接手记',
  });
  return `${frontmatter}\n# 交接手记 · ${input.taskTitle ?? date}\n\n- 时间：${input.createdAt.toISOString()}\n- ${input.fromProvider ?? '上一 Agent'} → ${input.toProvider ?? '下一 Agent'}\n\n${input.summary.trim() || '（无摘要）'}\n`;
}
