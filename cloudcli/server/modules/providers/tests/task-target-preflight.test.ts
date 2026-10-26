import assert from 'node:assert/strict';
import test from 'node:test';

import { providerRegistry } from '@/modules/providers/provider.registry.js';
import { providerModelsService } from '@/modules/providers/services/provider-models.service.js';
import { sessionsService } from '@/modules/providers/services/sessions.service.js';

test('target preflight rejects unavailable credentials before creating or dispatching a session', async (t) => {
  t.mock.method(providerRegistry, 'resolveProvider', () => ({ auth: { getStatus: async () => ({ installed: true, authenticated: false, error: '请先登录' }) } }));
  await assert.rejects(() => sessionsService.prepareTaskExecutionTarget({ provider: 'codex' }), /请先登录/);
});

test('target preflight validates selected model using the target catalog', async (t) => {
  t.mock.method(providerRegistry, 'resolveProvider', () => ({ auth: { getStatus: async () => ({ installed: true, authenticated: true }) } }));
  t.mock.method(providerModelsService, 'getProviderModels', async () => ({ OPTIONS: [{ value: 'available-model', label: 'Available' }] }));
  await assert.rejects(() => sessionsService.prepareTaskExecutionTarget({ provider: 'codex', model: 'unavailable' }), /所选模型不可用/);
  assert.deepEqual(await sessionsService.prepareTaskExecutionTarget({ provider: 'codex', model: 'available-model' }), { provider: 'codex', model: 'available-model' });
});
