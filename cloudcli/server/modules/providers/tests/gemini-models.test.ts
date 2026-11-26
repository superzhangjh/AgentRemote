import assert from 'node:assert/strict';
import test from 'node:test';

import {
  GEMINI_PREDEFINED_MODELS,
  parseGeminiCliModelsOutput,
} from '@/modules/providers/list/gemini/gemini-models.provider.js';

test('parseGeminiCliModelsOutput merges live CLI models with built-in aliases', () => {
  const stdout = JSON.stringify([
    {
      modelId: 'auto',
      displayName: 'Auto',
      description: 'Let Gemini CLI decide: gemini-2.5-pro, gemini-3.5-flash',
    },
    {
      modelId: 'gemini-2.5-pro',
      displayName: 'gemini-2.5-pro',
      description: '',
    },
    {
      modelId: 'gemini-3.5-flash',
      displayName: 'gemini-3.5-flash',
      description: '',
    },
    {
      modelId: 'gemini-3.1-flash-lite',
      displayName: 'gemini-3.1-flash-lite',
      description: '',
    },
  ]);

  const parsed = parseGeminiCliModelsOutput(stdout);
  assert.ok(parsed);
  assert.equal(parsed.DEFAULT, 'auto');
  assert.deepEqual(
    parsed.OPTIONS.map((option) => option.value),
    [
      'auto',
      'pro',
      'flash',
      'flash-lite',
      'gemini-2.5-pro',
      'gemini-3.5-flash',
      'gemini-3.1-flash-lite',
    ],
  );
  assert.equal(
    parsed.OPTIONS[0].description,
    'Let Gemini CLI decide: gemini-2.5-pro, gemini-3.5-flash',
  );
  assert.equal(parsed.OPTIONS[5].label, 'Gemini 3.5 Flash');
  assert.equal(parsed.OPTIONS[6].label, 'Gemini 3.1 Flash Lite');
});

test('parseGeminiCliModelsOutput tolerates diagnostic text surrounding JSON output', () => {
  const stdout = `Loaded cached credentials.\n[{"id":"gemini-3-pro-preview","name":"Gemini 3 Pro Preview"}]\n`;
  const parsed = parseGeminiCliModelsOutput(stdout);
  assert.ok(parsed);
  assert.equal(parsed.DEFAULT, 'auto');
  assert.ok(parsed.OPTIONS.some((option) => option.value === 'gemini-3-pro-preview' && option.label === 'Gemini 3 Pro Preview'));
});

test('parseGeminiCliModelsOutput returns null for empty or invalid output', () => {
  assert.equal(parseGeminiCliModelsOutput(''), null);
  assert.equal(parseGeminiCliModelsOutput('not json'), null);
  assert.equal(parseGeminiCliModelsOutput('[]'), null);
  assert.ok(GEMINI_PREDEFINED_MODELS.OPTIONS.some((option) => option.value === 'gemini-3.5-flash'));
});
