import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import test from 'node:test';

import express, { type NextFunction, type Request, type Response } from 'express';

import { chatRunsDb, closeConnection, credentialsDb, getConnection, initializeDatabase, sessionsDb } from '@/modules/database/index.js';
import { findOpenCodeServerConfig, listOpenCodeServers } from '@/modules/providers/list/opencode/opencode-server.js';
import providerRouter from '@/modules/providers/provider.routes.js';
import { credentialProfilesService, resolveCredentialRuntime } from '@/modules/providers/services/credential-profiles.service.js';
import { AppError } from '@/shared/utils.js';

async function withDatabase(run: (directory: string) => Promise<void>): Promise<void> {
  const previous = process.env.DATABASE_PATH;
  const directory = await mkdtemp(path.join(os.tmpdir(), 'credential-profile-test-'));
  closeConnection();
  process.env.DATABASE_PATH = path.join(directory, 'auth.db');
  await writeFile(process.env.DATABASE_PATH, '');
  await initializeDatabase();
  getConnection().prepare('INSERT INTO users (id, username, password_hash) VALUES (?, ?, ?)').run(1, 'owner', 'test-hash');
  getConnection().prepare('INSERT INTO users (id, username, password_hash) VALUES (?, ?, ?)').run(2, 'other-owner', 'test-hash');
  try { await run(directory); } finally {
    credentialProfilesService.stopRuntimes();
    closeConnection();
    if (previous === undefined) delete process.env.DATABASE_PATH; else process.env.DATABASE_PATH = previous;
    await rm(directory, { recursive: true, force: true });
  }
}

test('profiles are encrypted, user-owned and masked; deletion retains only historical ownership', async () => {
  await withDatabase(async () => {
    const previousKey = process.env.OPENAI_API_KEY;
    const profile = credentialProfilesService.create(1, { name: 'Private API', kind: 'openai-compatible', apiKey: 'test-only-profile-secret-1234', baseUrl: 'https://example.test', models: ['model-a'], defaultModel: 'model-a' });
    assert.equal(profile.baseUrl, 'https://example.test/v1');
    assert.equal(profile.maskedKey, '••••1234');
    assert.equal(process.env.OPENAI_API_KEY, previousKey);
    assert.ok(!JSON.stringify(profile).includes('test-only-profile-secret'));
    const row = getConnection().prepare('SELECT credential_value FROM user_credentials WHERE id = ?').get(Number(profile.credentialId.slice(11))) as { credential_value: string };
    assert.ok(!row.credential_value.includes('test-only-profile-secret'));
    assert.deepEqual(credentialProfilesService.list(2), []);
    assert.throws(() => credentialProfilesService.get(2, profile.credentialId), { code: 'CREDENTIAL_PROFILE_NOT_FOUND' });
    await assert.rejects(resolveCredentialRuntime(2, profile.credentialId), { code: 'CREDENTIAL_PROFILE_NOT_FOUND' });
    assert.deepEqual(credentialsDb.getCredentials(1), []);
    assert.equal(credentialsDb.getActiveCredential(1, 'agentremote_api_profile'), null);
    assert.equal(credentialsDb.deleteCredential(1, Number(profile.credentialId.slice(11))), false);

    sessionsDb.createAppSession('private-history', 'opencode', '/tmp/credential-history', 'Private', `credential:${profile.credentialId}`);
    sessionsDb.assignProviderSessionId('private-history', 'private-native-history');
    assert.equal(credentialProfilesService.canAccessSession(1, 'private-history'), true);
    assert.equal(credentialProfilesService.canAccessSession(2, 'private-native-history'), false);
    assert.equal(credentialProfilesService.canAccessSession(null, 'private-history'), false);
    assert.throws(() => credentialProfilesService.assertInstanceAccess(2, `credential:${profile.credentialId}`), { code: 'CREDENTIAL_INSTANCE_FORBIDDEN' });
    assert.equal(credentialProfilesService.canAccessSession(null, 'legacy-session'), true);
    const updated = await credentialProfilesService.update(1, profile.credentialId, { name: 'Renamed API' });
    assert.equal(updated.maskedKey, profile.maskedKey);
    assert.equal(credentialProfilesService.sanitizeRuntimeError(1, profile.credentialId, 'Failed with test-only-profile-secret-1234 and Bearer another-secret'), 'Failed with [API Key 已隐藏] and Bearer [已隐藏]');
    await credentialProfilesService.delete(1, profile.credentialId);
    assert.deepEqual(credentialProfilesService.list(1), []);
    assert.equal(credentialProfilesService.canAccessSession(1, 'private-history'), true);
    assert.equal(credentialProfilesService.canAccessSession(2, 'private-history'), false);
    assert.equal((getConnection().prepare('SELECT credential_value FROM user_credentials WHERE id = ?').get(Number(profile.credentialId.slice(11))) as { credential_value: string }).credential_value, '');
    await assert.rejects(resolveCredentialRuntime(1, profile.credentialId), { code: 'CREDENTIAL_PROFILE_NOT_FOUND' });
  });
});

test('GLM presets distinguish domestic/global API and each Coding tier; endpoints remain editable', async () => {
  await withDatabase(async () => {
    const presets = credentialProfilesService.presets().filter((preset) => preset.kind === 'glm');
    assert.equal(presets.length, 8);
    assert.deepEqual(presets.map((preset) => preset.plan).sort(), ['cn-api', 'cn-coding-lite', 'cn-coding-pro', 'cn-coding-max', 'global-api', 'global-coding-lite', 'global-coding-pro', 'global-coding-max'].sort());
    for (const preset of presets) {
      const profile = credentialProfilesService.create(1, { name: preset.name, kind: preset.kind, plan: preset.plan, apiKey: 'dummy-glm-key' });
      assert.equal(profile.baseUrl, preset.baseUrl);
      assert.equal(profile.baseUrl.includes('/api/coding/paas/v4'), preset.plan!.includes('coding'));
    }
    const custom = credentialProfilesService.create(1, { name: 'Custom GLM endpoint', kind: 'glm', plan: 'global-coding-max', apiKey: 'dummy-key', baseUrl: 'https://custom.example.test/coding/v4' });
    assert.equal(custom.baseUrl, 'https://custom.example.test/coding/v4');
    assert.throws(() => credentialProfilesService.create(1, { name: 'Invalid', kind: 'glm', plan: 'unknown', apiKey: 'dummy-key' }), { code: 'INVALID_CREDENTIAL_PLAN' });
    assert.throws(() => credentialProfilesService.create(1, { name: 'Invalid URL', kind: 'deepseek', apiKey: 'dummy-key', baseUrl: 'https://host.test/v1?key=secret' }), { code: 'INVALID_CREDENTIAL_BASE_URL' });
  });
});

test('profile CRUD routes validate input and forbid cross-owner session/model access', async () => {
  await withDatabase(async () => {
    const app = express().use(express.json()).use((req, _res, next) => {
      Object.assign(req, { user: { id: Number(req.headers['x-test-user'] ?? 1) } }); next();
    }).use('/api/providers', providerRouter);
    app.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
      res.status(error instanceof AppError ? error.statusCode : 500).json({ error: { code: error instanceof AppError ? error.code : 'INTERNAL_ERROR' } });
    });
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/providers`;
    const request = (route: string, method = 'GET', body?: unknown, user = 1) => fetch(base + route, { method, headers: { 'Content-Type': 'application/json', 'x-test-user': String(user) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    try {
      assert.equal((await request('/credential-profiles/presets')).status, 200);
      assert.equal((await request('/credential-profiles', 'POST', { name: 'missing', kind: 'deepseek' })).status, 400);
      assert.equal((await request('/credential-profiles', 'POST', { name: 'bad key', kind: 'deepseek', apiKey: ['bad'] })).status, 400);
      const created = await request('/credential-profiles', 'POST', { name: 'Route API', kind: 'deepseek', apiKey: 'route-dummy-key-9876' });
      assert.equal(created.status, 201);
      const profile = (await created.json() as { data: { credentialId: string; maskedKey: string } }).data;
      assert.equal(profile.maskedKey, '••••9876');
      assert.deepEqual((await (await request('/credential-profiles', 'GET', undefined, 2)).json() as { data: unknown }).data, []);
      assert.equal((await request(`/credential-profiles/${profile.credentialId}`, 'PATCH', { name: 'stolen' }, 2)).status, 404);
      assert.equal((await request(`/credential-profiles/${profile.credentialId}/models`, 'GET', undefined, 2)).status, 404);
      sessionsDb.createAppSession('route-private-session', 'opencode', '/tmp/route-profile-project', 'Private', `credential:${profile.credentialId}`);
      assert.equal((await request('/sessions/route-private-session', 'GET', undefined, 2)).status, 403);
      assert.equal((await request(`/opencode/models?instanceId=credential:${profile.credentialId}`, 'GET', undefined, 2)).status, 403);
      assert.equal((await request('/sessions', 'POST', { provider: 'opencode', projectPath: '/tmp/untrusted', openCodeServerId: `credential:${profile.credentialId}` }, 2)).status, 403);
      const page = (await (await request('/sessions/recent?limit=1', 'GET', undefined, 2)).json() as { data: { total: number } }).data;
      assert.equal(page.total, 0);
      assert.equal((await request(`/credential-profiles/${profile.credentialId}`, 'PATCH', { name: 'Edited' })).status, 200);
      assert.equal((await request(`/credential-profiles/${profile.credentialId}`, 'DELETE')).status, 200);
    } finally { await new Promise<void>((resolve) => server.close(() => resolve())); }
  });
});

test('isolated runtimes preserve native gateway adapters, hide servers, and reject rotating a running profile', async () => {
  await withDatabase(async (directory) => {
    const previousBinary = process.env.AGENTREMOTE_OPENCODE_BIN;
    const executable = path.join(directory, 'fake-opencode.cjs');
    await writeFile(executable, `#!/usr/bin/env node
const http=require('node:http');
const crypto=require('node:crypto');
const config=JSON.parse(process.env.OPENCODE_CONFIG_CONTENT);
const providers=Object.entries(config.provider).map(([id,p])=>({id,name:p.name,models:p.models}));
const server=http.createServer((req,res)=>{
  if(req.headers.authorization!=='Basic '+Buffer.from('opencode:'+process.env.OPENCODE_SERVER_PASSWORD).toString('base64')){res.statusCode=401;res.end('{}');return;}
  res.setHeader('Content-Type','application/json');
  if(req.url==='/probe'){const [id,p]=Object.entries(config.provider)[0];res.end(JSON.stringify({id,npm:p.npm??null,modelKeys:Object.keys(Object.values(p.models)[0]),models:p.models,keyHash:crypto.createHash('sha256').update(p.options.apiKey).digest('hex'),enabled:config.enabled_providers,globalOpenAIKey:process.env.OPENAI_API_KEY??null,dataHome:process.env.XDG_DATA_HOME}));}
  else if(req.url.startsWith('/config/providers'))res.end(JSON.stringify({providers,default:{}}));
  else if(req.url==='/api/session/active')res.end(JSON.stringify({data:{}}));
  else res.end('{}');
});
server.listen(0,'127.0.0.1',()=>process.stdout.write('opencode server listening on http://127.0.0.1:'+server.address().port+'\\n'));
process.on('SIGTERM',()=>server.close(()=>process.exit(0)));
`, { mode: 0o700 });
    process.env.AGENTREMOTE_OPENCODE_BIN = executable;
    try {
      for (const [kind, expectedId, expectedNpm] of [['opencode-go', 'opencode-go', null], ['opencode-zen', 'opencode', null], ['glm', 'agentremote-api', '@ai-sdk/openai-compatible'], ['openai-compatible', 'agentremote-api', '@ai-sdk/openai-compatible']] as const) {
        const profile = credentialProfilesService.create(1, { name: kind, kind, apiKey: 'isolated-dummy-key' });
        const target = await resolveCredentialRuntime(1, profile.credentialId);
        assert.equal(target.openCodeServerId, `credential:${profile.credentialId}`);
        const config = findOpenCodeServerConfig(target.openCodeServerId)!;
        const probe = await (await fetch(config.url + '/probe', { headers: config.headers })).json() as { id: string; npm: string | null; enabled: string[]; globalOpenAIKey: string | null; dataHome: string; modelKeys: string[]; models: Record<string, { attachment?: boolean; modalities?: { input: string[] } }> };
        assert.equal(probe.id, expectedId);
        assert.equal(probe.npm, expectedNpm);
        assert.deepEqual(probe.enabled, [expectedId]);
        assert.equal(probe.globalOpenAIKey, null);
        assert.ok(probe.dataHome.includes(profile.credentialId));
        if (kind === 'opencode-go' || kind === 'opencode-zen') assert.deepEqual(probe.modelKeys, ['name']); // Do not replace native per-model protocol/SDK metadata.
        else {
          assert.equal(probe.models[profile.defaultModel].attachment, kind === 'openai-compatible');
          assert.deepEqual(probe.models[profile.defaultModel].modalities?.input, kind === 'openai-compatible' ? ['text', 'image'] : ['text']);
        }
        const catalog = await credentialProfilesService.models(1, profile.credentialId);
        assert.ok(catalog.OPTIONS.some((model) => model.value === target.model));
        assert.equal((await listOpenCodeServers('')).some((server) => server.id === target.openCodeServerId), false);
        sessionsDb.createAppSession(`running-${profile.credentialId}`, 'opencode', directory, 'Run', target.openCodeServerId);
        chatRunsDb.upsertRunning({ sessionId: `running-${profile.credentialId}`, userId: 1, provider: 'opencode', content: 'Test', options: { openCodeServerId: target.openCodeServerId } });
        await assert.rejects(credentialProfilesService.update(1, profile.credentialId, { apiKey: 'replacement-dummy-key' }), { code: 'CREDENTIAL_PROFILE_BUSY' });
        await assert.rejects(credentialProfilesService.delete(1, profile.credentialId), { code: 'CREDENTIAL_PROFILE_BUSY' });
        chatRunsDb.delete(`running-${profile.credentialId}`);
        await credentialProfilesService.update(1, profile.credentialId, { apiKey: 'replacement-dummy-key' });
        assert.equal(findOpenCodeServerConfig(target.openCodeServerId), undefined);
        const rotated = await resolveCredentialRuntime(1, profile.credentialId);
        assert.equal(rotated.openCodeServerId, target.openCodeServerId);
      }
    } finally {
      if (previousBinary === undefined) delete process.env.AGENTREMOTE_OPENCODE_BIN; else process.env.AGENTREMOTE_OPENCODE_BIN = previousBinary;
    }
  });
});

test('official Go quota uses the selected profile key; other gateways do not receive quota requests', async () => {
  await withDatabase(async () => {
    const official = credentialProfilesService.create(1, { name: 'Own Go key', kind: 'opencode-go', apiKey: 'own-go-key-dummy' });
    const custom = credentialProfilesService.create(1, { name: 'Custom Go gateway', kind: 'opencode-go', apiKey: 'private-custom-dummy', baseUrl: 'https://custom.example.test/v1' });
    const previousFetch = globalThis.fetch;
    let requests = 0;
    globalThis.fetch = async (url, init) => {
      requests += 1;
      assert.equal(String(url), 'https://opencode.ai/zen/go/v1/usage');
      assert.equal(new Headers(init?.headers).get('Authorization'), 'Bearer own-go-key-dummy');
      return new Response(JSON.stringify({ usage: { rolling: { percent: 25, resetsAt: '2026-10-11T00:00:00Z' } } }), { status: 200 });
    };
    try {
      assert.deepEqual(await credentialProfilesService.quota(1, official.credentialId), { status: 'available', windows: [{ id: 'rolling', usedPercent: 25, resetsAt: Math.floor(Date.parse('2026-10-11T00:00:00Z') / 1000) }] });
      assert.deepEqual(await credentialProfilesService.quota(1, custom.credentialId), { status: 'unavailable', windows: [], reason: '自定义地址不查询 OpenCode Go 官方额度。' });
      await assert.rejects(credentialProfilesService.quota(2, official.credentialId), { code: 'CREDENTIAL_PROFILE_NOT_FOUND' });
      assert.equal(requests, 1);
    } finally { globalThis.fetch = previousFetch; }
  });
});

test('discoverModels reads the real provider endpoint and parses model ids', async () => {
  await withDatabase(async () => {
    const previousFetch = globalThis.fetch;
    const calls: Array<{ url: string; authorization: string | null; accept: string | null }> = [];
    globalThis.fetch = async (url, init) => {
      const headers = new Headers(init?.headers);
      calls.push({ url: String(url), authorization: headers.get('Authorization'), accept: headers.get('Accept') });
      return new Response(JSON.stringify({ data: [{ id: 'model-b' }, { id: 'model-a' }] }), { status: 200 });
    };
    try {
      const result = await credentialProfilesService.discoverModels({ kind: 'openai-compatible', baseUrl: 'https://provider.example.test', apiKey: 'discover-secret' });
      assert.deepEqual(result.models, ['model-b', 'model-a']);
      assert.equal(calls.length, 1);
      assert.equal(calls[0].url, 'https://provider.example.test/v1/models');
      assert.equal(calls[0].authorization, 'Bearer discover-secret');
      assert.equal(calls[0].accept, 'application/json');
    } finally { globalThis.fetch = previousFetch; }
  });
});

test('discoverModels maps auth and network failures to specific error codes', async () => {
  await withDatabase(async () => {
    const previousFetch = globalThis.fetch;
    try {
      globalThis.fetch = async () => new Response('{}', { status: 401 });
      await assert.rejects(
        credentialProfilesService.discoverModels({ kind: 'deepseek', apiKey: 'bad-key' }),
        (error: unknown) => error instanceof AppError && error.code === 'CREDENTIAL_KEY_REJECTED',
      );
      globalThis.fetch = async () => { throw new TypeError('network down'); };
      await assert.rejects(
        credentialProfilesService.discoverModels({ kind: 'deepseek', apiKey: 'any-key' }),
        (error: unknown) => error instanceof AppError && error.code === 'CREDENTIAL_UNREACHABLE',
      );
    } finally { globalThis.fetch = previousFetch; }
  });
});

test('verify records connectivity and default-model availability on the profile', async () => {
  await withDatabase(async () => {
    const profile = credentialProfilesService.create(1, { name: 'Verify API', kind: 'openai-compatible', apiKey: 'verify-secret-key', baseUrl: 'https://verify.example.test', models: ['model-a'], defaultModel: 'model-a' });
    assert.deepEqual(profile.verification, { status: 'unknown', message: null, checkedAt: null });
    const previousFetch = globalThis.fetch;
    try {
      globalThis.fetch = async () => new Response(JSON.stringify({ data: [{ id: 'model-a' }, { id: 'model-b' }] }), { status: 200 });
      const ok = await credentialProfilesService.verify(1, profile.credentialId);
      assert.equal(ok.verification.status, 'ok');
      assert.equal(ok.verification.message, null);
      assert.ok(ok.verification.checkedAt);
      assert.equal(credentialProfilesService.get(1, profile.credentialId).verification.status, 'ok');

      globalThis.fetch = async () => new Response(JSON.stringify({ data: [{ id: 'model-b' }] }), { status: 200 });
      const missing = await credentialProfilesService.verify(1, profile.credentialId);
      assert.equal(missing.verification.status, 'error');
      assert.equal(missing.verification.message, '默认模型 model-a 不在该账号可用模型列表中。');

      globalThis.fetch = async () => new Response('{}', { status: 401 });
      const rejected = await credentialProfilesService.verify(1, profile.credentialId);
      assert.equal(rejected.verification.status, 'error');
      assert.equal(rejected.verification.message, '（401）API Key 无效或已过期。');

      globalThis.fetch = async () => { throw new TypeError('offline'); };
      const offline = await credentialProfilesService.verify(1, profile.credentialId);
      assert.equal(offline.verification.status, 'error');
      assert.equal(offline.verification.message, '无法连接到 API 地址，请检查地址或网络。');

      assert.throws(() => credentialProfilesService.get(2, profile.credentialId), { code: 'CREDENTIAL_PROFILE_NOT_FOUND' });
      await assert.rejects(credentialProfilesService.verify(2, profile.credentialId), { code: 'CREDENTIAL_PROFILE_NOT_FOUND' });
    } finally { globalThis.fetch = previousFetch; }
  });
});

test('discover-models route returns parsed models and rejects malformed bodies', async () => {
  await withDatabase(async () => {
    const app = express().use(express.json()).use((req, _res, next) => {
      Object.assign(req, { user: { id: 1 } }); next();
    }).use('/api/providers', providerRouter);
    app.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
      res.status(error instanceof AppError ? error.statusCode : 500).json({ error: { code: error instanceof AppError ? error.code : 'INTERNAL_ERROR' } });
    });
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/providers`;
    const previousFetch = globalThis.fetch;
    // The provider call is stubbed while the route-test client request still uses the real transport.
    globalThis.fetch = async (url, init) => {
      if (String(url).includes('127.0.0.1')) return previousFetch(url, init);
      return new Response(JSON.stringify({ models: [{ id: 'claude-x' }, 'claude-y'] }), { status: 200 });
    };
    const request = (body: unknown) => fetch(`${base}/credential-profiles/discover-models`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    try {
      const success = await request({ kind: 'glm', apiKey: 'route-discover-key' });
      assert.equal(success.status, 200);
      assert.deepEqual((await success.json() as { data: { models: string[] } }).data.models, ['claude-x', 'claude-y']);
      const bad = await request({ kind: 'glm', apiKey: ['bad'] });
      assert.equal(bad.status, 400);
      assert.equal((await request({ apiKey: 'missing-kind' })).status, 400);
    } finally {
      globalThis.fetch = previousFetch;
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});



test('DeepSeek reads a real account balance; OpenCode Zen reports no usage API', async () => {
  await withDatabase(async () => {
    const deepseek = credentialProfilesService.create(1, { name: 'DS', kind: 'deepseek', apiKey: 'ds-dummy-key' });
    const zen = credentialProfilesService.create(1, { name: 'Zen', kind: 'opencode-zen', apiKey: 'zen-dummy-key' });
    const customDs = credentialProfilesService.create(1, { name: 'DS custom', kind: 'deepseek', apiKey: 'ds-custom-key', baseUrl: 'https://ds.example.test/v1' });
    const previousFetch = globalThis.fetch;
    let requests = 0;
    globalThis.fetch = async (url, init) => {
      requests += 1;
      assert.equal(String(url), 'https://api.deepseek.com/user/balance');
      assert.equal(new Headers(init?.headers).get('Authorization'), 'Bearer ds-dummy-key');
      return new Response(JSON.stringify({ is_available: true, balance_infos: [{ currency: 'CNY', total_balance: '110.00' }] }), { status: 200 });
    };
    try {
      assert.deepEqual(
        await credentialProfilesService.quota(1, deepseek.credentialId),
        { status: 'available', windows: [], balance: { currency: 'CNY', total: '110.00' } },
      );
      // A custom endpoint's key is never sent to the official DeepSeek host.
      assert.deepEqual(await credentialProfilesService.quota(1, customDs.credentialId), { status: 'unavailable', windows: [], reason: '自定义地址不查询 DeepSeek 官方余额。' });
      assert.deepEqual(await credentialProfilesService.quota(1, zen.credentialId), { status: 'unavailable', windows: [], reason: 'OpenCode Zen 未提供额度查询接口。' });
      assert.equal(requests, 1);
    } finally { globalThis.fetch = previousFetch; }
  });
});

test('DeepSeek maps a rejected key to a short reason without throwing', async () => {
  await withDatabase(async () => {
    const deepseek = credentialProfilesService.create(1, { name: 'DS', kind: 'deepseek', apiKey: 'ds-bad-key' });
    const previousFetch = globalThis.fetch;
    globalThis.fetch = async () => new Response('{}', { status: 401 });
    try {
      assert.deepEqual(await credentialProfilesService.quota(1, deepseek.credentialId), { status: 'unauthorized', windows: [], reason: '（401）API Key 无效或已过期。' });
    } finally { globalThis.fetch = previousFetch; }
  });
});

test('GLM Coding Plan quota reads its 5-hour and weekly windows from the official endpoint', async () => {
  await withDatabase(async () => {
    const glm = credentialProfilesService.create(1, { name: 'GLM key', kind: 'glm', plan: 'cn-coding-max', apiKey: 'glm-real-dummy-key' });
    const custom = credentialProfilesService.create(1, { name: 'GLM custom', kind: 'glm', plan: 'cn-coding-max', apiKey: 'glm-custom-dummy', baseUrl: 'https://glm.example.test/api/coding/paas/v4' });
    const previousFetch = globalThis.fetch;
    let requests = 0;
    globalThis.fetch = async (url, init) => {
      requests += 1;
      assert.equal(String(url), 'https://open.bigmodel.cn/api/monitor/usage/quota/limit');
      const headers = new Headers(init?.headers);
      // Zhipu sends the raw key with no Bearer prefix.
      assert.equal(headers.get('Authorization'), 'glm-real-dummy-key');
      return new Response(JSON.stringify({
        success: true,
        data: { level: 'max', limits: [
          { type: 'TOKENS_LIMIT', unit: 3, number: 5, percentage: 12.5, nextResetTime: 1_791_705_927_000 },
          { type: 'TOKENS_LIMIT', unit: 6, number: 7, percentage: 80, nextResetTime: 1_791_763_200_000 },
        ] },
      }), { status: 200 });
    };
    try {
      assert.deepEqual(await credentialProfilesService.quota(1, glm.credentialId), {
        status: 'available',
        windows: [
          { id: 'rolling', usedPercent: 12.5, resetsAt: 1_791_705_927 },
          { id: 'weekly', usedPercent: 80, resetsAt: 1_791_763_200 },
        ],
      });
      // A custom GLM host is never sent to the official quota service.
      assert.deepEqual(await credentialProfilesService.quota(1, custom.credentialId), { status: 'unavailable', windows: [], reason: '自定义地址不查询 GLM 官方额度。' });
      assert.equal(requests, 1);
    } finally { globalThis.fetch = previousFetch; }
  });
});

test('GLM quota maps a rejected key and an empty plan to short reasons', async () => {
  await withDatabase(async () => {
    const glm = credentialProfilesService.create(1, { name: 'GLM key', kind: 'glm', plan: 'cn-coding-max', apiKey: 'glm-dummy' });
    const previousFetch = globalThis.fetch;
    try {
      globalThis.fetch = async () => new Response('{}', { status: 401 });
      assert.deepEqual(await credentialProfilesService.quota(1, glm.credentialId), { status: 'unauthorized', windows: [], reason: '（401）API Key 无效或已过期。' });
      globalThis.fetch = async () => new Response(JSON.stringify({ success: true, data: { limits: [] } }), { status: 200 });
      assert.deepEqual(await credentialProfilesService.quota(1, glm.credentialId), { status: 'unavailable', windows: [], reason: 'GLM 未返回额度窗口（可能不是 Coding 套餐）。' });
    } finally { globalThis.fetch = previousFetch; }
  });
});

test('the role model list refreshes from the live provider catalog and merges it into the profile', async () => {
  await withDatabase(async () => {
    const profile = credentialProfilesService.create(1, { name: 'GLM', kind: 'glm', plan: 'cn-coding-max', apiKey: 'glm-dummy', models: ['glm-5'], defaultModel: 'glm-5' });
    const previousFetch = globalThis.fetch;
    let requests = 0;
    globalThis.fetch = async (url, init) => {
      requests += 1;
      assert.equal(String(url), 'https://open.bigmodel.cn/api/coding/paas/v4/models');
      assert.equal(new Headers(init?.headers).get('Authorization'), 'Bearer glm-dummy');
      return new Response(JSON.stringify({ data: [{ id: 'glm-5' }, { id: 'glm-5.3' }, { id: 'glm-5.3-flash' }] }), { status: 200 });
    };
    try {
      const catalog = await credentialProfilesService.models(1, profile.credentialId, { refresh: true });
      const values = catalog.OPTIONS.map((option) => option.value);
      assert.ok(values.includes('agentremote-api/glm-5.3'));
      assert.ok(values.includes('agentremote-api/glm-5.3-flash'));
      assert.equal(requests, 1);
      // The merged list is persisted so the execution runtime accepts the new models.
      assert.ok(credentialProfilesService.get(1, profile.credentialId).models.includes('glm-5.3'));
    } finally { globalThis.fetch = previousFetch; }
  });
});

test('the role model list falls back to the saved catalog when the live refresh fails', async () => {
  await withDatabase(async () => {
    const profile = credentialProfilesService.create(1, { name: 'DS', kind: 'deepseek', apiKey: 'ds-dummy', models: ['deepseek-chat'], defaultModel: 'deepseek-chat' });
    const previousFetch = globalThis.fetch;
    globalThis.fetch = async () => { throw new Error('offline'); };
    try {
      const catalog = await credentialProfilesService.models(1, profile.credentialId, { refresh: true });
      assert.equal(catalog.OPTIONS[0].value, 'agentremote-api/deepseek-chat');
      assert.equal(catalog.DEFAULT, 'agentremote-api/deepseek-chat');
    } finally { globalThis.fetch = previousFetch; }
  });
});
