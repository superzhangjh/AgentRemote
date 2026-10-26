import assert from 'node:assert/strict';
import test from 'node:test';

import {
  detectMessageIntent,
  extractLegacyCollaborationPaths,
  formatCollaborationSystemBlock,
  normalizeTaskCreationInput,
  normalizeTaskMessageInput,
  stripCollaborationPrefix,
} from '@/modules/tasks/services/gateway-protocol.service.js';

test('stripCollaborationPrefix cleans legacy multi-project prefix headers', () => {
  const legacySample = `【多项目协作路径】\n主项目路径：/Users/test/StockStock\n协作关联项目路径：\n- /Users/test/OneApp\n- /Users/test/AgentRemote\n\n11`;
  assert.equal(stripCollaborationPrefix(legacySample), '11');

  const legacyCollab = `【多项目协同路径】\n协同项目路径列表：\n- /path/one\n- /path/two\n\n用户真正要做的目标任务`;
  assert.equal(stripCollaborationPrefix(legacyCollab), '用户真正要做的目标任务');

  assert.equal(stripCollaborationPrefix('普通任务'), '普通任务');
  assert.equal(stripCollaborationPrefix(''), '');
  assert.equal(stripCollaborationPrefix(null), '');
});

test('extractLegacyCollaborationPaths recovers paths and clean text', () => {
  const legacySample = `【多项目协作路径】\n主项目路径：/Users/test/StockStock\n协作关联项目路径：\n- /Users/test/OneApp\n- /Users/test/AgentRemote\n\n11`;
  const result = extractLegacyCollaborationPaths(legacySample);
  assert.equal(result.cleanText, '11');
  assert.equal(result.primaryPath, '/Users/test/StockStock');
  assert.deepEqual(result.collaborativePaths, ['/Users/test/OneApp', '/Users/test/AgentRemote']);
});

test('formatCollaborationSystemBlock generates valid system prompt block with ===== header', () => {
  const block = formatCollaborationSystemBlock({
    primaryPath: '/Users/test/StockStock',
    collaborativePaths: ['/Users/test/OneApp', '/Users/test/AgentRemote'],
    allPaths: ['/Users/test/StockStock', '/Users/test/OneApp', '/Users/test/AgentRemote'],
  });

  assert.ok(block !== null);
  assert.ok(block.startsWith('===== 多项目协作环境 ====='));
  assert.ok(block.includes('主项目路径：/Users/test/StockStock'));
  assert.ok(block.includes('- /Users/test/OneApp'));
  assert.ok(block.includes('- /Users/test/AgentRemote'));

  // Single project returns null
  assert.equal(
    formatCollaborationSystemBlock({
      primaryPath: '/single',
      collaborativePaths: [],
      allPaths: ['/single'],
    }),
    null,
  );
});

test('normalizeTaskCreationInput keeps clean goal while structuring workspaces and permissions', () => {
  const legacySample = `【多项目协作路径】\n主项目路径：/Users/test/StockStock\n协作关联项目路径：\n- /Users/test/OneApp\n\n11`;
  const normalized = normalizeTaskCreationInput({
    goal: legacySample,
    projectPath: '/Users/test/StockStock',
    projectPaths: ['/Users/test/StockStock', '/Users/test/OneApp'],
    permissionMode: 'acceptEdits',
    agent: { provider: 'codex', model: 'gpt-5' },
  });

  assert.equal(normalized.cleanGoal, '11');
  assert.equal(normalized.derivedTitle, '11');
  assert.equal(normalized.permissionMode, 'acceptEdits');
  assert.equal(normalized.workspaces.primaryPath, '/Users/test/StockStock');
  assert.deepEqual(normalized.workspaces.collaborativePaths, ['/Users/test/OneApp']);
  assert.equal(normalized.envelope.intent, 'task_instruction');
});

test('detectMessageIntent classifies steer, queue, rework, chat and task', () => {
  assert.equal(detectMessageIntent('进行搜索优化', { mode: 'steer' }), 'steer');
  assert.equal(detectMessageIntent('排队处理', { mode: 'queue' }), 'queue');
  assert.equal(detectMessageIntent('重新改一下', { hasWorkItem: true }), 'rework');
  assert.equal(detectMessageIntent('你好！'), 'chat');
  assert.equal(detectMessageIntent('Hello'), 'chat');
  assert.equal(detectMessageIntent('【多项目协作路径】... 11'), 'task_instruction');
});

test('normalizeTaskMessageInput strips legacy headers from messages', () => {
  const result = normalizeTaskMessageInput({
    content: `【多项目协作路径】\n主项目路径：/path\n协作关联项目路径：\n- /other\n\n继续修复编译错误`,
    userId: 1,
    mode: 'send',
  });

  assert.equal(result.cleanContent, '继续修复编译错误');
  assert.equal(result.intent, 'task_instruction');
});
