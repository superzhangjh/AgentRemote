import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { AntigravityProviderModels, parseAntigravityCliModelsOutput } from '@/modules/providers/list/antigravity/antigravity-models.provider.js';
import { resolveAntigravityModelId, startAntigravityConversation } from '@/modules/providers/list/antigravity/antigravity-client.js';

const CLI_OUTPUT = 'Fetching available models...\n'
  + 'gemini-4-neon-high\tGemini 4 Neon (High)\n'
  + 'claude-opus-5-5-high\tClaude Opus 5.5 (High)\n';

test('catalog parses CLI IDs and names without adding obsolete models', () => {
  assert.deepEqual(parseAntigravityCliModelsOutput(CLI_OUTPUT), {
    OPTIONS: [
      { value: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)' },
      { value: 'claude-opus-5-5-high', label: 'Claude Opus 5.5 (High)' },
    ],
    DEFAULT: 'gemini-4-neon-high',
  });
  assert.throws(() => parseAntigravityCliModelsOutput('Fetching available models...\n'));
  assert.throws(() => parseAntigravityCliModelsOutput(''));
});

test('catalog loads CLI, shares concurrent loads, caches success and retries failures', async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'antigravity-models-'));
  const oldPath = process.env.PATH;
  t.after(async () => {
    process.env.PATH = oldPath;
    await rm(directory, { recursive: true, force: true });
  });
  process.env.PATH = directory;
  const executable = path.join(directory, 'agy');
  const calls = path.join(directory, 'calls');
  await writeFile(executable, `#!${process.execPath}\nprocess.exit(1);\n`, { mode: 0o755 });
  const provider = new AntigravityProviderModels();
  await assert.rejects(provider.getSupportedModels(), { code: 'ANTIGRAVITY_MODELS_CLI_FAILED' });
  await writeFile(executable, `#!${process.execPath}
const fs = require('node:fs');
fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify(process.argv.slice(2)) + '\\n');
process.stdout.write(${JSON.stringify(CLI_OUTPUT)});
`);
  const results = await Promise.all([provider.getSupportedModels(), provider.getSupportedModels()]);
  assert.equal(results[0].DEFAULT, 'gemini-4-neon-high');
  assert.strictEqual(results[0], results[1]);
  assert.strictEqual(await provider.getSupportedModels(), results[0]);
  assert.equal((await readFile(calls, 'utf8')).trim(), '["models"]');
});

test('new-conversation receives the selected CLI model ID unchanged', async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'antigravity-model-id-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  t.mock.method(os, 'homedir', () => directory);
  const bin = path.join(directory, '.gemini', 'antigravity', 'bin');
  await mkdir(bin, { recursive: true });
  const calls = path.join(directory, 'args.json');
  await writeFile(path.join(bin, 'agentapi'), `#!${process.execPath}
require('node:fs').writeFileSync(${JSON.stringify(calls)}, JSON.stringify(process.argv.slice(2)));
console.log(JSON.stringify({ response: { newConversation: { conversationId: 'test-id' } } }));
`, { mode: 0o755 });
  assert.equal(await startAntigravityConversation({
    prompt: 'test', model: 'gemini-4-neon-high', title: 'test', projectId: 'test',
    workspacePath: directory, connection: { address: '127.0.0.1:1', csrfToken: 'test', pid: 0 },
  }), 'test-id');
  assert.ok(JSON.parse(await readFile(calls, 'utf8')).includes('--model=gemini-4-neon-high'));
  assert.equal(resolveAntigravityModelId('Gemini 3.8 Flash (High)'), 'gemini-3.8-flash-high');
  assert.equal(resolveAntigravityModelId('pro'), 'pro');
});
