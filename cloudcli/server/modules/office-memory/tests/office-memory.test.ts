import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { closeConnection, initializeDatabase, userDb, userPreferencesDb, workRecordsDb } from '@/modules/database/index.js';
import type { CreateWorkRecordInput, OfficeMemoryService } from '@/modules/office-memory/index.js';
import { createOfficeMemoryService } from '@/modules/office-memory/work-records.service.js';

/** Point ai-memory at a dead local port so the mirror path degrades silently. */
async function withMemory(run: (fixture: { service: OfficeMemoryService; user: number; directory: string; vault: string; buildRecord: (overrides?: Partial<CreateWorkRecordInput>) => CreateWorkRecordInput }) => Promise<void>) {
  const previousDatabase = process.env.DATABASE_PATH;
  const previousUrl = process.env.AI_MEMORY_SERVER_URL;
  const directory = await mkdtemp(path.join(tmpdir(), 'office-memory-'));
  const vault = path.join(directory, 'vault');
  await mkdir(vault);
  closeConnection();
  process.env.DATABASE_PATH = path.join(directory, 'auth.db');
  await writeFile(process.env.DATABASE_PATH, '');
  await initializeDatabase();
  process.env.AI_MEMORY_SERVER_URL = 'http://127.0.0.1:59999';
  const user = Number(userDb.createUser('memory-user', 'hash').id);
  const service = createOfficeMemoryService({ vaultPath: vault });
  let sequence = 0;
  const buildRecord = (overrides: Partial<CreateWorkRecordInput> = {}): CreateWorkRecordInput => ({
    taskId: `task-${sequence += 1}`,
    userId: user,
    workItemId: `work-${sequence}`,
    sessionId: 'session-1',
    roleId: null,
    employeeName: '测试工程师',
    provider: 'codex',
    workItemTitle: '修复登录超时',
    taskTitle: '登录链路修复',
    branch: 'codex/tasks/a/b',
    summary: '摘要：修复了登录超时。\n标签：登录流程、后端服务\n验证结果：npm test 通过',
    files: 'M src/modules/login/index.ts\nA server/modules/tasks/tasks.service.ts',
    tests: '验证结果：44 用例通过',
    projectPath: path.join(directory, 'project'),
    tokensUsed: 1200,
    ...overrides,
  });
  try { await run({ service, user, directory, vault, buildRecord }); } finally {
    closeConnection();
    if (previousDatabase === undefined) delete process.env.DATABASE_PATH; else process.env.DATABASE_PATH = previousDatabase;
    if (previousUrl === undefined) delete process.env.AI_MEMORY_SERVER_URL; else process.env.AI_MEMORY_SERVER_URL = previousUrl;
    await rm(directory, { recursive: true, force: true });
  }
}

test('a reported tag section wins and file directories fill remaining tags', async () => {
  await withMemory(async ({ service, buildRecord, vault }) => {
    const outcome = await service.createRecord(buildRecord());
    assert.deepEqual(outcome.tags, ['登录流程', '后端服务', 'login', 'tasks']);
    // The record note mirrors the delivery with frontmatter tags.
    assert.ok(outcome.vaultPath && outcome.vaultPath.startsWith(path.join(vault, '员工工作志')));
    const note = await readFile(outcome.vaultPath!, 'utf8');
    assert.match(note, /^---\ntags:/m);
    assert.match(note, /#登录流程/);
    assert.match(note, /npm test 通过/);
    // Each tag gets a rebuilt 技术手册 page listing the record.
    for (const tag of ['登录流程', '后端服务', 'login', 'tasks']) {
      const manual = await readFile(path.join(vault, '技术手册', `${tag}.md`), 'utf8');
      assert.match(manual, /修复登录超时/);
    }
  });
});

test('records without a tag section still derive tags from changed files', async () => {
  await withMemory(async ({ service, buildRecord }) => {
    const outcome = await service.createRecord(buildRecord({ summary: '只做了小改动。', files: 'M packages/ui/src/button.tsx' }));
    // Generic roots (packages/src) are skipped, real directories become tags.
    assert.deepEqual(outcome.tags, ['ui']);
  });
});

test('records persist to the database with tags, vault path and a mirror status', async () => {
  await withMemory(async ({ service, buildRecord, vault }) => {
    const outcome = await service.createRecord(buildRecord());
    const listed = service.listRecords({ tag: '登录流程' });
    assert.equal(listed.length, 1);
    assert.equal(listed[0].recordId, outcome.recordId);
    assert.equal(listed[0].employeeName, '测试工程师');
    assert.equal(listed[0].vaultPath!.startsWith(vault), true);
    const tags = service.listTags({ userId: 1 });
    const tally = new Map(tags.map((entry) => [entry.tag, entry.count]));
    assert.equal(tally.get('登录流程'), 1);
    assert.equal(tally.get('login'), 1);
    // The unreachable ai-memory server is eventually recorded as unavailable.
    await new Promise((resolve) => setTimeout(resolve, 50));
    const mirror = workRecordsDb.listRecords({}).find((row) => row.record_id === outcome.recordId)!;
    assert.ok(['unavailable', 'failed'].includes(mirror.ai_memory_mirror ?? ''));
  });
});

test('recent records power the worker prompt hint and handoffs mirror into the vault', async () => {
  await withMemory(async ({ service, buildRecord, vault }) => {
    const created = await service.createRecord(buildRecord());
    const stored = service.listRecords({});
    assert.equal(stored.length, 1);
    const hint = service.summarizeRecordsForPrompt(service.recentRecords(stored[0].projectPath!));
    assert.match(hint, /相关工作志/);
    assert.match(hint, /#登录流程/);

    service.recordHandoff({ taskId: 'task-handoff', userId: 1, taskTitle: '登录链路修复', taskGoal: '修复登录', fromProvider: 'claude', toProvider: 'codex', summary: '已完成准备，请继续验证。' });
    await new Promise((resolve) => setTimeout(resolve, 20));
    const handoffs = await readdir(path.join(vault, '交接手记'));
    assert.equal(handoffs.length, 1);
    const note = await readFile(path.join(vault, '交接手记', handoffs[0]!), 'utf8');
    assert.match(note, /请继续验证/);
    assert.match(note, /codex/);
    void created;
  });
});

test('the vault path preference is global and reversible', async () => {
  await withMemory(async ({ service, user, directory }) => {
    const custom = path.join(directory, 'custom-vault');
    const updated = await service.setVaultPath(user, custom);
    assert.equal(updated.vaultConfigured, true);
    assert.equal(updated.vaultPath, custom);
    const stored = (userPreferencesDb.getPreferences(user) as { officeVaultPath?: unknown }).officeVaultPath;
    assert.equal(stored, custom);
    const cleared = await service.setVaultPath(user, null);
    assert.equal(cleared.vaultConfigured, false);
  });
});
