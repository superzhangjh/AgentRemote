import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { loadGeminiConversation } from '@/modules/providers/list/gemini/gemini-session-files.js';
import { GeminiSessionsProvider } from '@/modules/providers/list/gemini/gemini-sessions.provider.js';

async function withSessionFile(
  lines: unknown[],
  run: (filePath: string) => Promise<void>,
): Promise<void> {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'gemini-session-'));
  const filePath = path.join(directory, 'session-2026-01-01T00-00-abc12345.jsonl');
  try {
    await fs.writeFile(filePath, lines.map((line) => JSON.stringify(line)).join('\n') + '\n', 'utf8');
    await run(filePath);
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
}

test('loadGeminiConversation applies metadata, rewinds and tool-result patches', async () => {
  await withSessionFile([
    {
      sessionId: 'abc12345-0000-4000-8000-000000000001',
      projectHash: 'hash',
      startTime: '2026-01-01T00:00:00.000Z',
      lastUpdated: '2026-01-01T00:00:01.000Z',
    },
    {
      id: 'user-1',
      timestamp: '2026-01-01T00:00:00.000Z',
      type: 'user',
      content: [{ text: 'Read the file' }],
    },
    {
      id: 'gemini-1',
      timestamp: '2026-01-01T00:00:00.500Z',
      type: 'gemini',
      model: 'gemini-2.5-pro',
      content: [{ text: 'Reading it now.' }],
      thoughts: [{ subject: 'Plan', description: 'Open the file first.' }],
      tokens: { input: 100, output: 20, cached: 10, total: 120 },
      toolCalls: [
        { id: 'tool-1', name: 'read_file', args: { file_path: '/tmp/a.ts' }, status: 'success', timestamp: '2026-01-01T00:00:00.600Z' },
      ],
    },
    {
      id: 'user-2',
      timestamp: '2026-01-01T00:00:01.000Z',
      type: 'user',
      content: [{ text: 'Thanks' }],
    },
    { $rewindTo: 'user-2' },
    {
      $patch: {
        updates: [{ id: 'gemini-1', toolCalls: [{ id: 'tool-1', result: [{ text: 'file contents' }] }] }],
      },
    },
    { $set: { summary: 'Inspect a file' } },
  ], async (filePath) => {
    const conversation = await loadGeminiConversation(filePath);
    assert.ok(conversation);
    assert.equal(conversation.sessionId, 'abc12345-0000-4000-8000-000000000001');
    assert.equal(conversation.summary, 'Inspect a file');
    assert.deepEqual(conversation.messages.map((message) => message.id), ['user-1', 'gemini-1']);
    assert.equal(
      (conversation.messages[1].toolCalls?.[0] as { result?: unknown }).result instanceof Array,
      true,
    );
  });
});

test('normalizes user, assistant, thinking and tool rows for the transcript', async () => {
  await withSessionFile([
    { sessionId: 'abc12345-0000-4000-8000-000000000002', projectHash: 'hash' },
    {
      id: 'user-1',
      type: 'user',
      content: [{ text: 'Please fix the bug\n\n<images_input>\n1. /tmp/photo.png (original name: photo.png)\n</images_input>' }],
    },
    {
      id: 'gemini-1',
      type: 'gemini',
      model: 'gemini-2.5-pro',
      content: [{ text: 'I will edit the file.' }],
      thoughts: [{ subject: 'Thinking', description: 'Find the failing test.' }],
      toolCalls: [
        {
          id: 'tool-1',
          name: 'replace',
          args: { file_path: '/tmp/a.ts', old_string: 'a', new_string: 'b' },
          status: 'error',
          result: [{ text: 'permission denied' }],
        },
      ],
    },
  ], async (filePath) => {
    const conversation = await loadGeminiConversation(filePath);
    assert.ok(conversation);
    const messages = new GeminiSessionsProvider().normalizeConversation(conversation, 'app-session');

    assert.deepEqual(messages.map((message) => message.kind), ['text', 'thinking', 'text', 'tool_use']);
    const user = messages[0];
    assert.equal(user.role, 'user');
    assert.equal(user.content, 'Please fix the bug');
    assert.deepEqual(user.images, [{ path: '/tmp/photo.png', name: 'photo.png' }]);

    const tool = messages[3];
    assert.equal(tool.toolName, 'Edit');
    assert.equal(tool.toolId, 'tool-1');
    assert.deepEqual(tool.toolInput, {
      file_path: '/tmp/a.ts',
      old_string: 'a',
      new_string: 'b',
    });
    assert.equal(tool.toolResult?.isError, true);
    assert.equal(tool.toolResult?.content, 'permission denied');
  });
});

test('normalizeMessage maps stream-json events to normalized messages', () => {
  const sessions = new GeminiSessionsProvider();

  const [delta] = sessions.normalizeMessage({ type: 'message', role: 'assistant', content: 'hi', delta: true }, 's');
  assert.equal(delta.kind, 'stream_delta');
  assert.equal(delta.content, 'hi');
  assert.equal(delta.sessionId, 's');
  assert.equal(delta.provider, 'gemini');

  const [tool] = sessions.normalizeMessage({
    type: 'tool_use',
    tool_name: 'run_shell_command',
    tool_id: 'call-1',
    parameters: { command: 'ls' },
  }, 's');
  assert.equal(tool.kind, 'tool_use');
  assert.equal(tool.toolName, 'Bash');
  assert.deepEqual(tool.toolInput, { command: 'ls' });

  const [result] = sessions.normalizeMessage({
    type: 'tool_result',
    tool_id: 'call-1',
    status: 'success',
    output: 'ok',
  }, 's');
  assert.equal(result.kind, 'tool_result');
  assert.equal(result.toolId, 'call-1');
  assert.equal(result.isError, false);
});
