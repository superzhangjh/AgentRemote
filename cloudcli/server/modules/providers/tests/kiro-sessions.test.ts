import assert from 'node:assert/strict';
import test from 'node:test';

import {
  KIRO_PREDEFINED_MODELS,
  parseKiroModelsOutput,
} from '@/modules/providers/list/kiro/kiro-models.provider.js';
import {
  parseKiroCliTranscript,
  parseKiroConversationValue,
  parseKiroV3Transcript,
  readKiroContentText,
} from '@/modules/providers/list/kiro/kiro-session-files.js';
import {
  KiroSessionsProvider,
  readKiroStreamEnvelope,
} from '@/modules/providers/list/kiro/kiro-sessions.provider.js';

test('normalizes ACP agent message chunks', () => {
  const provider = new KiroSessionsProvider();
  const messages = provider.normalizeMessage({
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId: 'kiro-session-1',
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'hello from kiro' },
      },
    },
  }, null);

  assert.equal(messages.length, 1);
  assert.equal(messages[0].kind, 'stream_delta');
  assert.equal(messages[0].content, 'hello from kiro');
  assert.equal(messages[0].provider, 'kiro');
  assert.equal(messages[0].sessionId, 'kiro-session-1');
});

test('normalizes thought chunks and ignores the replayed user chunk', () => {
  const provider = new KiroSessionsProvider();

  const thoughts = provider.normalizeMessage({
    sessionUpdate: 'agent_thought_chunk',
    content: [{ type: 'text', text: 'checking the build' }],
  }, 'session-2');

  assert.equal(thoughts.length, 1);
  assert.equal(thoughts[0].kind, 'thinking');
  assert.equal(thoughts[0].content, 'checking the build');
  assert.equal(thoughts[0].sessionId, 'session-2');

  const userChunk = provider.normalizeMessage({
    sessionUpdate: 'user_message_chunk',
    content: { type: 'text', text: 'hi' },
  }, 'session-2');
  assert.deepEqual(userChunk, []);
});

test('routes tool calls to tool_use and terminal updates to tool_result', () => {
  const provider = new KiroSessionsProvider();

  const running = provider.normalizeMessage({
    sessionUpdate: 'tool_call',
    toolCallId: 'call-1',
    title: 'Read file',
    kind: 'read',
    status: 'in_progress',
    rawInput: { path: 'README.md' },
  }, 'session-3');

  assert.equal(running.length, 1);
  assert.equal(running[0].kind, 'tool_use');
  assert.equal(running[0].toolId, 'call-1');
  assert.equal(running[0].toolName, 'Read file');

  const completed = provider.normalizeMessage({
    sessionUpdate: 'tool_call',
    toolCallId: 'call-1',
    title: 'Read file',
    status: 'completed',
    content: [{ type: 'content', content: { type: 'text', text: 'file body' } }],
  }, 'session-3');

  assert.equal(completed.length, 1);
  assert.equal(completed[0].kind, 'tool_result');
  assert.equal(completed[0].toolId, 'call-1');
  assert.equal(completed[0].content, 'file body');
  assert.equal(completed[0].isError, false);
});

test('unwraps JSON-RPC envelopes and bare ACP updates', () => {
  assert.equal(
    readKiroStreamEnvelope({
      jsonrpc: '2.0',
      method: 'session/update',
      params: { sessionId: 's', update: { sessionUpdate: 'agent_message_chunk' } },
    })?.sessionId,
    's',
  );

  assert.equal(
    readKiroStreamEnvelope({ sessionUpdate: 'agent_message_chunk' })?.update.sessionUpdate,
    'agent_message_chunk',
  );

  assert.equal(readKiroStreamEnvelope({ type: 'runStarted' }), null);
});

test('unwraps the stream-json `{type, data}` envelope Kiro actually prints', () => {
  const event = {
    type: 'sessionUpdate',
    data: {
      sessionId: 'kiro-real-shape',
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'printed by the CLI' },
      },
    },
  };

  const envelope = readKiroStreamEnvelope(event);
  assert.equal(envelope?.sessionId, 'kiro-real-shape');
  assert.equal(envelope?.update.sessionUpdate, 'agent_message_chunk');

  const provider = new KiroSessionsProvider();
  const messages = provider.normalizeMessage(event, null);
  assert.equal(messages.length, 1);
  assert.equal(messages[0].content, 'printed by the CLI');
  assert.equal(messages[0].sessionId, 'kiro-real-shape');
});

test('reads the v1 user/assistant conversation shape', () => {
  const conversation = parseKiroConversationValue({
    workspace_path: '/tmp/kiro-workspace',
    history: [
      { user: { content: { Prompt: { prompt: 'Explain this repo' } }, timestamp: 1_700_000_000 } },
      {
        assistant: {
          content: 'It is a Flutter app.',
          tool_uses: [
            { name: 'fs_read', input: { path: 'README.md' }, result: 'ok' },
          ],
        },
      },
    ],
  }, 'fallback-id', '/tmp/fallback');

  assert.ok(conversation);
  assert.equal(conversation.sessionId, 'fallback-id');
  assert.equal(conversation.projectPath, '/tmp/kiro-workspace');
  assert.equal(conversation.name, 'Explain this repo');
  assert.equal(conversation.turns.length, 2);
  assert.equal(conversation.turns[0].role, 'user');
  assert.equal(conversation.turns[0].content, 'Explain this repo');
  assert.equal(conversation.turns[1].role, 'assistant');
  assert.equal(conversation.turns[1].tools?.[0]?.name, 'fs_read');
});

test('accepts role/content rows and skips injected context rows', () => {
  const provider = new KiroSessionsProvider();
  const conversation = parseKiroConversationValue({
    session_id: 'native-id',
    messages: [
      { role: 'user', content: '<session_context>hidden</session_context>' },
      { role: 'user', content: 'fix the tests' },
      { role: 'assistant', content: [{ type: 'text', text: 'on it' }] },
    ],
  }, 'fallback-id', '/tmp/project');

  assert.ok(conversation);
  assert.equal(conversation.sessionId, 'native-id');

  const messages = provider.normalizeConversation(conversation, 'app-session');
  assert.equal(messages.length, 2);
  assert.equal(messages[0].role, 'user');
  assert.equal(messages[0].content, 'fix the tests');
  assert.equal(messages[1].role, 'assistant');
  assert.equal(messages[1].content, 'on it');
});

test('parses the live model catalog and falls back cleanly', () => {
  const parsed = parseKiroModelsOutput(JSON.stringify({
    default: 'claude-sonnet-4.5',
    models: [
      { model_id: 'auto', model_name: 'Auto' },
      { modelId: 'claude-sonnet-4.5', name: 'Claude Sonnet 4.5' },
    ],
  }));

  assert.ok(parsed);
  assert.equal(parsed.DEFAULT, 'claude-sonnet-4.5');
  assert.deepEqual(parsed.OPTIONS.map((option) => option.value), ['auto', 'claude-sonnet-4.5']);

  assert.equal(parseKiroModelsOutput('not json'), null);
  assert.equal(KIRO_PREDEFINED_MODELS.DEFAULT, 'auto');
});

test('parses the CLI JSONL transcript format Kiro 3.5 writes', () => {
  const turns = parseKiroCliTranscript([
    '{"version":"v1","kind":"Prompt","data":{"message_id":"m1","content":[{"kind":"text","data":"Reply with exactly: kiro-ok"}],"meta":{"timestamp":1795665679}}}',
    '{"version":"v1","kind":"AssistantMessage","data":{"message_id":"m2","content":[{"kind":"text","data":"kiro-ok"}]}}',
  ].join('\n'));

  assert.equal(turns.length, 2);
  assert.equal(turns[0].role, 'user');
  assert.equal(turns[0].content, 'Reply with exactly: kiro-ok');
  assert.ok(turns[0].timestamp?.startsWith('2026-'));
  assert.equal(turns[1].role, 'assistant');
  assert.equal(turns[1].content, 'kiro-ok');
});

test('parses the v3 messages.jsonl store shared with Amazon Quick', () => {
  const turns = parseKiroV3Transcript([
    '{"id":"n1","timestamp":"2026-11-26T03:52:22.971Z","payload":{"type":"agent_note","content":"<session_context>hidden</session_context>"}}',
    '{"id":"u1","timestamp":"2026-11-26T03:52:22.968Z","payload":{"type":"user","content":"check the factor code"}}',
    '{"id":"t1","timestamp":"2026-11-26T03:52:23.813Z","payload":{"type":"turn_start","executionId":"e1","turnId":"e1"}}',
    '{"id":"a1","timestamp":"2026-11-26T03:52:26.693Z","payload":{"type":"assistant","content":"I will scan the repo.","operationType":"Say"}}',
    '{"id":"c1","timestamp":"2026-11-26T03:52:27.086Z","payload":{"type":"tool_call","toolCallId":"call-1","toolName":"list_directory","args":{"path":"/tmp"},"status":"pending","title":"List Directory"}}',
    '{"id":"r1","timestamp":"2026-11-26T03:52:28.000Z","payload":{"type":"tool_result","toolCallId":"call-1","output":"src/ main.ts","status":"success"}}',
  ].join('\n'));

  assert.equal(turns.length, 2);
  assert.equal(turns[0].role, 'user');
  assert.equal(turns[0].content, 'check the factor code');
  assert.equal(turns[1].role, 'assistant');
  assert.equal(turns[1].content, 'I will scan the repo.');
  assert.equal(turns[1].tools?.[0]?.name, 'list_directory');
  assert.equal(turns[1].tools?.[0]?.output, 'src/ main.ts');
});

test('attaches CLI tool results to the tool call they belong to', () => {
  const turns = parseKiroCliTranscript([
    '{"version":"v1","kind":"Prompt","data":{"content":[{"kind":"text","data":"list files"}],"meta":{"timestamp":1}}}',
    '{"version":"v1","kind":"ToolUse","data":{"tool_use_id":"tu-1","name":"list_directory","input":{"path":"."}}}',
    '{"version":"v1","kind":"ToolResult","data":{"tool_use_id":"tu-1","content":[{"kind":"text","data":"a.txt"}],"status":"success"}}',
  ].join('\n'));

  assert.equal(turns.length, 2);
  assert.equal(turns[1].role, 'assistant');
  assert.equal(turns[1].tools?.[0]?.name, 'list_directory');
  assert.equal(turns[1].tools?.[0]?.output, 'a.txt');
});

test('reads nested text content shapes', () => {
  assert.equal(readKiroContentText({ Prompt: { prompt: 'hello' } }), 'hello');
  assert.equal(readKiroContentText([{ text: 'a' }, { Text: 'b' }]), 'a\nb');
  assert.equal(readKiroContentText(undefined), '');
});
