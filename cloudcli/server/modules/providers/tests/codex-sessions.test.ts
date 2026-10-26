import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { closeConnection, initializeDatabase, sessionsDb } from '@/modules/database/index.js';
import { CodexSessionSynchronizer } from '@/modules/providers/list/codex/codex-session-synchronizer.provider.js';
import { CodexSessionsProvider, parseCodexExecScript, readCodexMemoryCitations } from '@/modules/providers/list/codex/codex-sessions.provider.js';

test('Codex async question call and structured delivery restore one selectable history row', async () => {
  const homeDir = await mkdtemp(path.join(os.tmpdir(), 'codex-async-question-'));
  const restoreHome = patchHomeDir(homeDir);
  try {
    const transcriptPath = await writeCodexTranscript(homeDir, 'async-question-history', '/tmp/project');
    const questions = [{ title: '手机切后台再回来吗？', options: ['输入和条件都清空', '只有弹窗关闭'] }];
    await writeFile(transcriptPath, [
      { type: 'session_meta', payload: { id: 'async-question-history', cwd: '/tmp/project' } },
      { timestamp: '2026-10-03T17:29:31.279Z', type: 'response_item', payload: { type: 'function_call', name: 'request_user_input_async', call_id: 'call-question', arguments: JSON.stringify({ questions }) } },
      { timestamp: '2026-10-03T17:29:31.286Z', type: 'event_msg', payload: { type: 'item_completed', item: { type: 'AgentMessage', id: 'call-question', content: [{ type: 'Text', text: '手机切后台再回来吗？\n- 输入和条件都清空\n- 只有弹窗关闭' }], phase: 'final_answer', delivery: 'async', questions } } },
      { type: 'response_item', payload: { type: 'function_call_output', call_id: 'call-question', output: 'Questions delivered asynchronously' } },
      // Older/newer builds can retain only the call or only the delivery.
      { type: 'response_item', payload: { type: 'function_call', name: 'request_user_input_async', call_id: 'call-only', arguments: JSON.stringify({ questions }) } },
      { type: 'event_msg', payload: { type: 'item_completed', item: { type: 'agent_message', id: 'delivery-only', text: 'Pick one', questions } } },
    ].map((entry) => JSON.stringify(entry)).join('\n') + '\n');
    await withIsolatedDatabase(async () => {
      sessionsDb.createAppSession('async-question-app', 'codex', '/tmp/project');
      sessionsDb.assignProviderSessionId('async-question-app', 'async-question-history');
      await new CodexSessionSynchronizer().synchronize();
      const history = await new CodexSessionsProvider().fetchHistory('async-question-app');
      assert.equal(history.messages.length, 3);
      assert.deepEqual(history.messages.map((message) => message.id).sort(), ['call-only', 'call-question', 'delivery-only']);
      for (const message of history.messages) {
        assert.equal(message.kind, 'text');
        assert.deepEqual(message.asyncQuestions?.[0]?.options, [{ label: '输入和条件都清空' }, { label: '只有弹窗关闭' }]);
      }
      assert.match(history.messages.find((message) => message.id === 'call-question')?.content ?? '', /手机切后台再回来吗/);
    });
  } finally {
    restoreHome();
    await rm(homeDir, { recursive: true, force: true });
  }
});

test('Codex paginated history includes parent messages only through the fork boundary', async () => {
  const homeDir = await mkdtemp(path.join(os.tmpdir(), 'codex-history-base-'));
  const restoreHome = patchHomeDir(homeDir);
  try {
    const parentPath = await writeCodexTranscript(homeDir, 'parent-history', '/tmp/project', 'Earlier 用户 message');
    const inherited = await readFile(parentPath);
    await writeFile(parentPath, Buffer.concat([inherited, Buffer.from(JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: 'Parent-only later message' } }) + '\n')]));
    const childPath = await writeCodexTranscript(homeDir, 'child-history', '/tmp/project');
    await writeFile(childPath, [
      JSON.stringify({ type: 'session_meta', payload: { id: 'child-history', cwd: '/tmp/project', history_mode: 'paginated', history_base: { thread_id: 'parent-history', end_byte_offset: inherited.length } } }),
      JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Environment instructions' }], internal_chat_message_metadata_passthrough: { content_item_kinds: ['environments.environment_context'] } } }),
      JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Current message' }], internal_chat_message_metadata_passthrough: { turn_id: 'turn-current', content_item_kinds: ['user.text'] } } }),
    ].join('\n') + '\n');
    await withIsolatedDatabase(async () => {
      sessionsDb.createAppSession('app-history', 'codex', '/tmp/project');
      sessionsDb.assignProviderSessionId('app-history', 'child-history');
      await new CodexSessionSynchronizer().synchronize();
      const history = await new CodexSessionsProvider().fetchHistory('app-history');
      assert.deepEqual(history.messages.filter((message) => message.role === 'user').map((message) => message.content), ['Earlier 用户 message', 'Current message']);
    });
  } finally {
    restoreHome();
    await rm(homeDir, { recursive: true, force: true });
  }
});

test('Codex paginated history resolves a parent that Codex archived', async () => {
  const homeDir = await mkdtemp(path.join(os.tmpdir(), 'codex-history-archived-'));
  const restoreHome = patchHomeDir(homeDir);
  try {
    const parentPath = await writeCodexTranscript(homeDir, 'archived-parent', '/tmp/project', 'Archived 用户 message');
    const parentBytes = await readFile(parentPath);
    // Codex moves older rollouts out of the sessions tree entirely.
    const archivedDir = path.join(homeDir, '.codex', 'archived_sessions');
    await mkdir(archivedDir, { recursive: true });
    await writeFile(path.join(archivedDir, path.basename(parentPath)), parentBytes);
    await rm(parentPath);

    const childPath = await writeCodexTranscript(homeDir, 'archived-child', '/tmp/project');
    await writeFile(childPath, [
      JSON.stringify({ type: 'session_meta', payload: { id: 'archived-child', cwd: '/tmp/project', history_mode: 'paginated', history_base: { thread_id: 'archived-parent', end_byte_offset: parentBytes.length } } }),
      JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'New question' }], internal_chat_message_metadata_passthrough: { turn_id: 'turn-new', content_item_kinds: ['user.text'] } } }),
    ].join('\n') + '\n');

    await withIsolatedDatabase(async () => {
      sessionsDb.createAppSession('app-archived', 'codex', '/tmp/project');
      sessionsDb.assignProviderSessionId('app-archived', 'archived-child');
      await new CodexSessionSynchronizer().synchronize();
      const history = await new CodexSessionsProvider().fetchHistory('app-archived');
      assert.deepEqual(
        history.messages.filter((message) => message.role === 'user').map((message) => message.content),
        ['Archived 用户 message', 'New question'],
      );
    });
  } finally {
    restoreHome();
    await rm(homeDir, { recursive: true, force: true });
  }
});

test('Codex paginated history resolves a parent whose own filename is underscore-suffixed', async () => {
  const homeDir = await mkdtemp(path.join(os.tmpdir(), 'codex-history-underscore-'));
  const restoreHome = patchHomeDir(homeDir);
  try {
    // A parent that is itself a fork: Codex writes `rollout-<ts>-<ancestor>_<id>.jsonl`.
    const sessionsDir = path.join(homeDir, '.codex', 'sessions', '2026', '07', '07');
    await mkdir(sessionsDir, { recursive: true });
    const parentPath = path.join(sessionsDir, 'rollout-2026-07-07T00-00-00-ancestor_parent-suffixed.jsonl');
    await writeFile(parentPath, [
      JSON.stringify({ type: 'session_meta', payload: { id: 'parent-suffixed', cwd: '/tmp/project' } }),
      JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: 'Suffixed parent message' } }),
    ].join('\n') + '\n');
    const parentBytes = await readFile(parentPath);

    const childPath = await writeCodexTranscript(homeDir, 'suffixed-child', '/tmp/project');
    await writeFile(childPath, [
      JSON.stringify({ type: 'session_meta', payload: { id: 'suffixed-child', cwd: '/tmp/project', history_mode: 'paginated', history_base: { thread_id: 'parent-suffixed', end_byte_offset: parentBytes.length } } }),
      JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Child message' }], internal_chat_message_metadata_passthrough: { turn_id: 'turn-child', content_item_kinds: ['user.text'] } } }),
    ].join('\n') + '\n');

    await withIsolatedDatabase(async () => {
      sessionsDb.createAppSession('app-suffixed', 'codex', '/tmp/project');
      sessionsDb.assignProviderSessionId('app-suffixed', 'suffixed-child');
      await new CodexSessionSynchronizer().synchronize();
      const history = await new CodexSessionsProvider().fetchHistory('app-suffixed');
      assert.deepEqual(
        history.messages.filter((message) => message.role === 'user').map((message) => message.content),
        ['Suffixed parent message', 'Child message'],
      );
    });
  } finally {
    restoreHome();
    await rm(homeDir, { recursive: true, force: true });
  }
});

test('Codex paginated history resolves a parent by its session_meta, not its filename', async () => {
  const homeDir = await mkdtemp(path.join(os.tmpdir(), 'codex-history-indexed-'));
  const restoreHome = patchHomeDir(homeDir);
  try {
    // A name the suffix search can never match; only the header identifies it.
    const sessionsDir = path.join(homeDir, '.codex', 'sessions', '2026', '07', '07');
    await mkdir(sessionsDir, { recursive: true });
    const parentPath = path.join(sessionsDir, 'parent-rollout-random.jsonl');
    await writeFile(parentPath, [
      JSON.stringify({ type: 'session_meta', payload: { id: 'parent-indexed', cwd: '/tmp/project' } }),
      JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: 'Indexed parent message' } }),
    ].join('\n') + '\n');
    const parentBytes = await readFile(parentPath);

    const childPath = await writeCodexTranscript(homeDir, 'indexed-child', '/tmp/project');
    await writeFile(childPath, [
      JSON.stringify({ type: 'session_meta', payload: { id: 'indexed-child', cwd: '/tmp/project', history_mode: 'paginated', history_base: { thread_id: 'parent-indexed', end_byte_offset: parentBytes.length } } }),
      JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Indexed child message' }], internal_chat_message_metadata_passthrough: { turn_id: 'turn-indexed', content_item_kinds: ['user.text'] } } }),
    ].join('\n') + '\n');

    await withIsolatedDatabase(async () => {
      sessionsDb.createAppSession('app-indexed', 'codex', '/tmp/project');
      sessionsDb.assignProviderSessionId('app-indexed', 'indexed-child');
      await new CodexSessionSynchronizer().synchronize();
      const history = await new CodexSessionsProvider().fetchHistory('app-indexed');
      assert.deepEqual(
        history.messages.filter((message) => message.role === 'user').map((message) => message.content),
        ['Indexed parent message', 'Indexed child message'],
      );
    });
  } finally {
    restoreHome();
    await rm(homeDir, { recursive: true, force: true });
  }
});

test('Codex paginated history falls back to the fork alone when the parent is gone', async () => {
  const homeDir = await mkdtemp(path.join(os.tmpdir(), 'codex-history-orphan-'));
  const restoreHome = patchHomeDir(homeDir);
  try {
    const childPath = await writeCodexTranscript(homeDir, 'orphan-child', '/tmp/project');
    await writeFile(childPath, [
      JSON.stringify({ type: 'session_meta', payload: { id: 'orphan-child', cwd: '/tmp/project', history_mode: 'paginated', history_base: { thread_id: 'does-not-exist', end_byte_offset: 1234 } } }),
      JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Orphan message' }], internal_chat_message_metadata_passthrough: { turn_id: 'turn-orphan', content_item_kinds: ['user.text'] } } }),
    ].join('\n') + '\n');

    await withIsolatedDatabase(async () => {
      sessionsDb.createAppSession('app-orphan', 'codex', '/tmp/project');
      sessionsDb.assignProviderSessionId('app-orphan', 'orphan-child');
      await new CodexSessionSynchronizer().synchronize();
      const history = await new CodexSessionsProvider().fetchHistory('app-orphan');
      // The prefix is unrecoverable, but the fork's own turn must still render.
      assert.deepEqual(
        history.messages.filter((message) => message.role === 'user').map((message) => message.content),
        ['Orphan message'],
      );
    });
  } finally {
    restoreHome();
    await rm(homeDir, { recursive: true, force: true });
  }
});

test('Codex history folds write_stdin polls into the command they continue', async () => {
  const homeDir = await mkdtemp(path.join(os.tmpdir(), 'codex-history-stdin-'));
  const restoreHome = patchHomeDir(homeDir);
  try {
    const transcriptPath = await writeCodexTranscript(homeDir, 'stdin-folding', '/tmp/project');
    await writeFile(transcriptPath, [
      JSON.stringify({ type: 'session_meta', payload: { id: 'stdin-folding', cwd: '/tmp/project' } }),
      JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: 'Run the thing' } }),
      JSON.stringify({ type: 'response_item', payload: { type: 'function_call', name: 'exec_command', call_id: 'call_run', arguments: JSON.stringify({ cmd: 'sleep 3; echo done' }) } }),
      JSON.stringify({ type: 'response_item', payload: { type: 'function_call_output', call_id: 'call_run', output: 'Chunk ID: aaa\nWall time: 1.0000 seconds\nProcess running with session ID 42\nOriginal token count: 0\nOutput:\n' } }),
      JSON.stringify({ type: 'response_item', payload: { type: 'function_call', name: 'write_stdin', call_id: 'call_poll', arguments: JSON.stringify({ session_id: 42, chars: '', yield_time_ms: 1000, max_output_tokens: 100 }) } }),
      JSON.stringify({ type: 'response_item', payload: { type: 'function_call_output', call_id: 'call_poll', output: 'Chunk ID: bbb\nWall time: 0.0000 seconds\nProcess exited with code 0\nOriginal token count: 3\nOutput:\ndone\n' } }),
    ].join('\n') + '\n');

    await withIsolatedDatabase(async () => {
      sessionsDb.createAppSession('app-stdin', 'codex', '/tmp/project');
      sessionsDb.assignProviderSessionId('app-stdin', 'stdin-folding');
      await new CodexSessionSynchronizer().synchronize();
      const history = await new CodexSessionsProvider().fetchHistory('app-stdin');
      const toolUses = history.messages.filter((message) => message.kind === 'tool_use');
      // The poll is not a tool of its own; it is folded into the command row.
      assert.deepEqual(toolUses.map((message) => message.toolName), ['Bash']);
      assert.equal(toolUses[0]?.toolId, 'call_run');
      assert.equal(String(toolUses[0]?.toolResult?.content).trim(), 'done');
      assert.equal(toolUses[0]?.toolResult?.isError, false);
    });
  } finally {
    restoreHome();
    await rm(homeDir, { recursive: true, force: true });
  }
});

const patchHomeDir = (nextHomeDir: string) => {
  const original = os.homedir;
  (os as any).homedir = () => nextHomeDir;
  return () => {
    (os as any).homedir = original;
  };
};

async function withIsolatedDatabase(runTest: () => void | Promise<void>): Promise<void> {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const tempDirectory = await mkdtemp(path.join(os.tmpdir(), 'codex-provider-db-'));
  const databasePath = path.join(tempDirectory, 'auth.db');

  closeConnection();
  process.env.DATABASE_PATH = databasePath;
  await initializeDatabase();

  try {
    await runTest();
  } finally {
    closeConnection();
    if (previousDatabasePath === undefined) {
      delete process.env.DATABASE_PATH;
    } else {
      process.env.DATABASE_PATH = previousDatabasePath;
    }
    await rm(tempDirectory, { recursive: true, force: true });
  }
}

/**
 * Writes one Codex rollout transcript. `firstUserMessage` mirrors the
 * `event_msg`/`user_message` payload the runtime records for the prompt the
 * user typed; omitting it produces a transcript with no user turn.
 */
const writeCodexTranscript = async (
  homeDir: string,
  codexSessionId: string,
  workspacePath: string,
  firstUserMessage?: string,
): Promise<string> => {
  const sessionsDir = path.join(homeDir, '.codex', 'sessions', '2026', '07', '07');
  await mkdir(sessionsDir, { recursive: true });

  const lines: string[] = [
    JSON.stringify({ type: 'session_meta', payload: { id: codexSessionId, cwd: workspacePath } }),
  ];
  if (firstUserMessage !== undefined) {
    lines.push(JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: firstUserMessage } }));
  }

  const filePath = path.join(sessionsDir, `rollout-${codexSessionId}.jsonl`);
  await writeFile(filePath, `${lines.join('\n')}\n`, 'utf8');
  return filePath;
};

test('Codex synchronizer preserves the title assigned when CloudCLI creates a session', { concurrency: false }, async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'codex-session-sync-app-'));
  const workspacePath = path.join(tempRoot, 'workspace');
  await mkdir(workspacePath, { recursive: true });
  const restoreHomeDir = patchHomeDir(tempRoot);

  try {
    await writeCodexTranscript(tempRoot, 'codex-app-1', workspacePath, 'Provider transcript title must not win');
    await withIsolatedDatabase(async () => {
      // The app allocates its own id and later maps the provider id onto it,
      // exactly as a message sent from cloudcli does.
      sessionsDb.createAppSession('app-1', 'codex', workspacePath, 'Fix the login redirect');
      sessionsDb.assignProviderSessionId('app-1', 'codex-app-1');

      const synchronizer = new CodexSessionSynchronizer();
      await synchronizer.synchronize();

      assert.equal(sessionsDb.getSessionById('app-1')?.custom_name, 'Fix the login redirect');
    });
  } finally {
    restoreHomeDir();
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test('Codex synchronizer skips sub-agent rollout files', { concurrency: false }, async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'codex-session-sync-subagent-'));
  const workspacePath = path.join(tempRoot, 'workspace');
  await mkdir(workspacePath, { recursive: true });
  const restoreHomeDir = patchHomeDir(tempRoot);

  try {
    // Codex >=0.144 spawn_agent threads write their own rollout files into the
    // same sessions tree, marked via thread_source/source in session_meta.
    const sessionsDir = path.join(tempRoot, '.codex', 'sessions', '2026', '07', '07');
    await mkdir(sessionsDir, { recursive: true });
    await writeFile(
      path.join(sessionsDir, 'rollout-codex-subagent-1.jsonl'),
      `${JSON.stringify({
        type: 'session_meta',
        payload: {
          id: 'codex-subagent-1',
          cwd: workspacePath,
          thread_source: 'subagent',
          parent_thread_id: 'codex-parent-1',
          source: { subagent: { thread_spawn: { parent_thread_id: 'codex-parent-1', depth: 1 } } },
        },
      })}\n`,
      'utf8'
    );
    await writeCodexTranscript(tempRoot, 'codex-parent-1', workspacePath);

    await withIsolatedDatabase(async () => {
      const synchronizer = new CodexSessionSynchronizer();
      const processed = await synchronizer.synchronize();

      assert.equal(processed, 1);
      assert.ok(sessionsDb.getSessionById('codex-parent-1'));
      assert.equal(sessionsDb.getSessionById('codex-subagent-1'), null);
    });
  } finally {
    restoreHomeDir();
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test('Codex synchronizer leaves indexed sessions untitled when no name is available', { concurrency: false }, async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'codex-session-sync-indexed-'));
  const workspacePath = path.join(tempRoot, 'workspace');
  await mkdir(workspacePath, { recursive: true });
  const restoreHomeDir = patchHomeDir(tempRoot);

  try {
    // A CLI-created session has no app row; its first user message must NOT be
    // used as the title, preserving the existing indexing behavior.
    await writeCodexTranscript(tempRoot, 'codex-indexed-1', workspacePath, 'This prompt should be ignored');
    await withIsolatedDatabase(async () => {
      const synchronizer = new CodexSessionSynchronizer();
      await synchronizer.synchronize();

      assert.equal(sessionsDb.getSessionById('codex-indexed-1')?.custom_name, 'Untitled Codex Session');
    });
  } finally {
    restoreHomeDir();
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test('Codex history translates wrapped exec scripts into the tools they ran', { concurrency: false }, async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'codex-exec-history-'));
  const workspacePath = path.join(tempRoot, 'workspace');
  await mkdir(workspacePath, { recursive: true });
  const restoreHomeDir = patchHomeDir(tempRoot);

  try {
    const providerSessionId = 'codex-exec-1';
    const transcriptPath = await writeCodexTranscript(tempRoot, providerSessionId, workspacePath);
    // Every shape Codex's "code mode" emits. Only a wrapper nothing recognizes
    // may stay labelled `exec`; the rest must name the work they performed.
    const wrappedCalls = [
      {
        callId: 'shell-command-1',
        input: 'const cmds = ["echo one", "echo two"]; await Promise.all(cmds.map(command => tools.shell_command({ command })));',
        expectedToolName: 'Bash',
        expectedToolInput: JSON.stringify({ command: 'echo one\necho two' }),
      },
      {
        callId: 'json-shell-command-1',
        input: 'const r = await tools.shell_command({"command":"Get-Content -Raw README.md","workdir":"C:\\\\workspace","timeout_ms":10000}); text(r)',
        expectedToolName: 'Bash',
        expectedToolInput: JSON.stringify({ command: 'Get-Content -Raw README.md' }),
      },
      {
        callId: 'exec-command-1',
        input: 'await tools.exec_command({"cmd":"npm test","workdir":"/repo","yield_time_ms":10000});',
        expectedToolName: 'Bash',
        expectedToolInput: JSON.stringify({ command: 'npm test' }),
      },
      {
        callId: 'web-run-1',
        input: 'await tools.web__run({ search_query: [{ q: "Codex" }, { q: "rollout format" }] });',
        expectedToolName: 'WebSearch',
        expectedToolInput: JSON.stringify({ query: 'Codex | rollout format' }),
      },
      {
        callId: 'unknown-1',
        input: 'await tools.unknown_wrapper({ value: true });',
        expectedToolName: 'exec',
        expectedToolInput: 'await tools.unknown_wrapper({ value: true });',
      },
    ];
    const transcriptLines = [
      JSON.stringify({ type: 'session_meta', payload: { id: providerSessionId, cwd: workspacePath } }),
    ];
    for (const call of wrappedCalls) {
      transcriptLines.push(
        JSON.stringify({
          type: 'response_item',
          payload: { type: 'custom_tool_call', name: 'exec', call_id: call.callId, input: call.input },
        }),
        JSON.stringify({
          type: 'response_item',
          payload: { type: 'custom_tool_call_output', call_id: call.callId, output: `result:${call.callId}` },
        }),
      );
    }
    await writeFile(transcriptPath, `${transcriptLines.join('\n')}\n`, 'utf8');

    await withIsolatedDatabase(async () => {
      sessionsDb.createAppSession('app-exec-1', 'codex', workspacePath);
      sessionsDb.assignProviderSessionId('app-exec-1', providerSessionId);
      await new CodexSessionSynchronizer().synchronize();

      const history = await new CodexSessionsProvider().fetchHistory('app-exec-1');
      const toolUses = history.messages.filter((message) => message.kind === 'tool_use');
      const toolUsesById = new Map(toolUses.map((message) => [message.toolId, message]));

      assert.equal(toolUses.length, wrappedCalls.length);
      for (const call of wrappedCalls) {
        const toolUse = toolUsesById.get(call.callId);
        assert.ok(toolUse, `missing row for ${call.callId}`);
        assert.equal(toolUse.toolName, call.expectedToolName);
        assert.equal(toolUse.toolInput, call.expectedToolInput);
        assert.equal(toolUse.toolResult?.content, `result:${call.callId}`);
      }
    });
  } finally {
    restoreHomeDir();
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test('Codex history strips the sandbox envelopes from shell output', { concurrency: false }, async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'codex-exec-output-'));
  const workspacePath = path.join(tempRoot, 'workspace');
  await mkdir(workspacePath, { recursive: true });
  const restoreHomeDir = patchHomeDir(tempRoot);

  try {
    const providerSessionId = 'codex-output-1';
    const transcriptPath = await writeCodexTranscript(tempRoot, providerSessionId, workspacePath);
    await writeFile(transcriptPath, `${[
      JSON.stringify({ type: 'session_meta', payload: { id: providerSessionId, cwd: workspacePath } }),
      JSON.stringify({
        type: 'response_item',
        payload: {
          type: 'custom_tool_call',
          name: 'exec',
          call_id: 'failing-1',
          input: 'await tools.shell_command({ command: "npm test" });',
        },
      }),
      // Codex nests two report headers: one for the sandbox script and one for
      // the command it ran. Neither belongs in a chat transcript.
      JSON.stringify({
        type: 'response_item',
        payload: {
          type: 'custom_tool_call_output',
          call_id: 'failing-1',
          output: [
            { type: 'input_text', text: 'Script failed\nWall time 1.2 seconds\nOutput:\n' },
            { type: 'input_text', text: 'Script error:\nExit code: 1\nWall time: 1.1 seconds\nOutput:\n1 test failed\n' },
          ],
        },
      }),
    ].join('\n')}\n`, 'utf8');

    await withIsolatedDatabase(async () => {
      sessionsDb.createAppSession('app-output-1', 'codex', workspacePath);
      sessionsDb.assignProviderSessionId('app-output-1', providerSessionId);
      await new CodexSessionSynchronizer().synchronize();

      const history = await new CodexSessionsProvider().fetchHistory('app-output-1');
      const bash = history.messages.find((message) => message.kind === 'tool_use');

      assert.equal(bash?.toolName, 'Bash');
      assert.equal(bash?.toolResult?.content, '1 test failed\n');
      assert.equal(bash?.toolResult?.isError, true, 'a non-zero exit code must mark the row failed');
    });
  } finally {
    restoreHomeDir();
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test('Codex history renders one file row per patched file, from the applied diff', { concurrency: false }, async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'codex-patch-history-'));
  const workspacePath = path.join(tempRoot, 'workspace');
  await mkdir(workspacePath, { recursive: true });
  const restoreHomeDir = patchHomeDir(tempRoot);

  try {
    const providerSessionId = 'codex-patch-1';
    const transcriptPath = await writeCodexTranscript(tempRoot, providerSessionId, workspacePath);
    const patch = [
      '*** Begin Patch',
      '*** Update File: /repo/a.ts',
      '@@',
      '-const a = 1;',
      '+const a = 2;',
      '*** Update File: /repo/b.ts',
      '@@',
      '-const b = 1;',
      '+const b = 2;',
      '*** End Patch',
    ].join('\n');

    await writeFile(transcriptPath, `${[
      JSON.stringify({ type: 'session_meta', payload: { id: providerSessionId, cwd: workspacePath } }),
      JSON.stringify({
        type: 'response_item',
        payload: { type: 'custom_tool_call', name: 'apply_patch', call_id: 'patch-1', input: patch },
      }),
      // The out-of-band report carries the real diffs, keyed by path in an
      // order that does not follow the patch body.
      JSON.stringify({
        type: 'event_msg',
        payload: {
          type: 'patch_apply_end',
          call_id: 'patch-1',
          success: true,
          changes: {
            '/repo/b.ts': { type: 'update', unified_diff: '@@\n-const b = 1;\n+const b = 22;\n' },
            '/repo/a.ts': { type: 'update', unified_diff: '@@\n-const a = 1;\n+const a = 22;\n' },
          },
        },
      }),
      JSON.stringify({
        type: 'response_item',
        payload: { type: 'custom_tool_call_output', call_id: 'patch-1', output: '{}' },
      }),
    ].join('\n')}\n`, 'utf8');

    await withIsolatedDatabase(async () => {
      sessionsDb.createAppSession('app-patch-1', 'codex', workspacePath);
      sessionsDb.assignProviderSessionId('app-patch-1', providerSessionId);
      await new CodexSessionSynchronizer().synchronize();

      const history = await new CodexSessionsProvider().fetchHistory('app-patch-1');
      const edits = history.messages.filter((message) => message.kind === 'tool_use');

      assert.equal(edits.length, 2, 'the patch must not be rendered twice');
      const byPath = new Map(edits.map((edit) => {
        const input = JSON.parse(String(edit.toolInput)) as { file_path: string; new_string: string };
        return [input.file_path, { edit, input }];
      }));

      assert.equal(byPath.get('/repo/a.ts')?.edit.toolName, 'Edit');
      // The applied diff wins over the one reconstructed from the call input,
      // and it must land on the row for its own file.
      assert.equal(byPath.get('/repo/a.ts')?.input.new_string, 'const a = 22;');
      assert.equal(byPath.get('/repo/b.ts')?.input.new_string, 'const b = 22;');
      for (const edit of edits) {
        assert.equal(edit.toolResult?.isError, false, 'a successful patch must resolve its row');
      }
    });
  } finally {
    restoreHomeDir();
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test('Codex history attaches a spawned agent\'s own transcript to the Task row', { concurrency: false }, async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'codex-subagent-history-'));
  const workspacePath = path.join(tempRoot, 'workspace');
  await mkdir(workspacePath, { recursive: true });
  const restoreHomeDir = patchHomeDir(tempRoot);

  try {
    const providerSessionId = 'codex-parent-2';
    const agentThreadId = 'codex-agent-thread-2';
    const transcriptPath = await writeCodexTranscript(tempRoot, providerSessionId, workspacePath);

    await writeFile(transcriptPath, `${[
      JSON.stringify({ type: 'session_meta', payload: { id: providerSessionId, cwd: workspacePath } }),
      JSON.stringify({
        type: 'response_item',
        payload: {
          type: 'function_call',
          name: 'spawn_agent',
          call_id: 'spawn-1',
          arguments: JSON.stringify({ task_name: 'test_agent_1' }),
        },
      }),
      JSON.stringify({
        type: 'event_msg',
        payload: {
          type: 'sub_agent_activity',
          kind: 'started',
          event_id: 'spawn-1',
          agent_thread_id: agentThreadId,
          agent_path: '/root/test_agent_1',
        },
      }),
      JSON.stringify({
        type: 'response_item',
        payload: {
          type: 'agent_message',
          author: '/root/test_agent_1',
          content: [{ type: 'input_text', text: 'Message Type: FINAL_ANSWER\nSender: /root/test_agent_1\nPayload:\nAll done.' }],
        },
      }),
    ].join('\n')}\n`, 'utf8');

    // Codex writes a spawned agent's rollout next to its parent's, named after
    // the agent thread id.
    await writeFile(
      path.join(path.dirname(transcriptPath), `rollout-2026-07-07T00-00-00-${agentThreadId}.jsonl`),
      `${[
        JSON.stringify({
          type: 'session_meta',
          payload: { id: agentThreadId, cwd: workspacePath, thread_source: 'subagent', agent_nickname: 'Hegel' },
        }),
        JSON.stringify({
          type: 'response_item',
          payload: {
            type: 'custom_tool_call',
            name: 'exec',
            call_id: 'agent-call-1',
            input: 'await tools.shell_command({ command: "ls" });',
          },
        }),
        JSON.stringify({
          type: 'response_item',
          payload: { type: 'custom_tool_call_output', call_id: 'agent-call-1', output: 'Exit code: 0\nOutput:\nREADME.md\n' },
        }),
      ].join('\n')}\n`,
      'utf8',
    );

    await withIsolatedDatabase(async () => {
      sessionsDb.createAppSession('app-parent-2', 'codex', workspacePath);
      sessionsDb.assignProviderSessionId('app-parent-2', providerSessionId);
      await new CodexSessionSynchronizer().synchronize();

      const history = await new CodexSessionsProvider().fetchHistory('app-parent-2');
      const task = history.messages.find((message) => message.kind === 'tool_use' && message.toolName === 'Task');

      assert.ok(task, 'a spawned agent must produce a Task row');
      assert.equal(task.subagent?.id, agentThreadId);
      assert.equal(task.subagent?.name, 'Hegel');
      assert.equal(task.subagent?.status, 'completed');
      assert.equal(task.toolResult?.content, 'All done.');

      // The agent's own shell call is translated exactly like the parent's.
      assert.equal(task.subagentTools?.length, 1);
      assert.equal(task.subagentTools?.[0].kind, 'tool');
      assert.equal(task.subagentTools?.[0].toolName, 'Bash');
      assert.equal(task.subagentTools?.[0].toolResult?.content, 'README.md\n');
    });
  } finally {
    restoreHomeDir();
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test('Codex memory citations are lifted out of the reply they trail', () => {
  const reply = [
    'Here is the answer.',
    '',
    '<oai-mem-citation>',
    '<citation_entries>',
    'MEMORY.md:137-142|note=[used verified container provisioning details]',
    'notes/deploy.md:4-9',
    '</citation_entries>',
    '<rollout_ids>',
    '019eda6d-c2f7-70c1-8b42-bf03c44a1f35',
    '</rollout_ids>',
    '</oai-mem-citation>',
  ].join('\n');

  const { text, memoryCitations } = readCodexMemoryCitations(reply);

  assert.equal(text, 'Here is the answer.');
  assert.deepEqual(memoryCitations, [
    { source: 'MEMORY.md:137-142', note: 'used verified container provisioning details' },
    { source: 'notes/deploy.md:4-9' },
  ]);
});

test('a plan followed by a memory citation is still recognized as a plan', async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'codex-plan-citation-'));
  const workspacePath = path.join(tempRoot, 'workspace');
  await mkdir(workspacePath, { recursive: true });
  const restoreHomeDir = patchHomeDir(tempRoot);

  try {
    const providerSessionId = 'codex-plan-citation-1';
    const sessionsDir = path.join(tempRoot, '.codex', 'sessions', '2026', '07', '07');
    await mkdir(sessionsDir, { recursive: true });
    await writeFile(path.join(sessionsDir, `rollout-${providerSessionId}.jsonl`), `${[
      JSON.stringify({ type: 'session_meta', payload: { id: providerSessionId, cwd: workspacePath } }),
      JSON.stringify({
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'assistant',
          id: 'plan-1',
          content: [{
            type: 'output_text',
            text: '<proposed_plan>\n# Ship it\n</proposed_plan>\n\n<oai-mem-citation>\n<citation_entries>\nMEMORY.md:1-2|note=[prior deploy steps]\n</citation_entries>\n</oai-mem-citation>',
          }],
        },
      }),
    ].join('\n')}\n`, 'utf8');

    await withIsolatedDatabase(async () => {
      sessionsDb.createAppSession('app-plan-citation-1', 'codex', workspacePath);
      sessionsDb.assignProviderSessionId('app-plan-citation-1', providerSessionId);
      await new CodexSessionSynchronizer().synchronize();

      const history = await new CodexSessionsProvider().fetchHistory('app-plan-citation-1');
      const plan = history.messages.find((message) => message.toolName === 'ExitPlanMode');

      assert.ok(plan, 'the trailing citation block must not hide the plan envelope');
      assert.equal(JSON.parse(String(plan.toolInput)).plan, '# Ship it');
      assert.deepEqual(plan.memoryCitations, [{ source: 'MEMORY.md:1-2', note: 'prior deploy steps' }]);
      assert.ok(
        !history.messages.some((message) => JSON.stringify(message).includes('oai-mem-citation')),
        'no transcript row may still carry the raw citation markup',
      );
    });
  } finally {
    restoreHomeDir();
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test('an exec script that updates the plan yields the steps it set', () => {
  const operations = parseCodexExecScript([
    'const p = await tools.update_plan({plan:[',
    '  {step:"Confirm the current workspace",status:"completed"},',
    '  {step:"Check the Git working-tree status",status:"in_progress"},',
    '  {step:"Identify the project",status:"pending"}',
    ']});',
    'text(p);',
  ].join('\n'));

  assert.deepEqual(operations, [{
    kind: 'plan',
    todos: [
      { content: 'Confirm the current workspace', status: 'completed' },
      { content: 'Check the Git working-tree status', status: 'in_progress' },
      { content: 'Identify the project', status: 'pending' },
    ],
  }]);
});
