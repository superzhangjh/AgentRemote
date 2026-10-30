import assert from 'node:assert/strict';
import fs from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { closeConnection, initializeDatabase } from '@/modules/database/index.js';
import { resolveOpenCodeServerConfigs } from '@/shared/utils.js';
import {
  OpenCodeProviderModels,
  OPENCODE_PREDEFINED_MODELS,
} from '@/modules/providers/list/opencode/opencode-models.provider.js';
import { listOpenCodeServers } from '@/modules/providers/list/opencode/opencode-server.js';
import { opencodeRuntime } from '@/modules/providers/list/opencode/opencode-runtime.provider.js';

/**
 * Runs one case with the SDK pointed at a closed port, so the catalog the
 * adapter reports depends on the fixture rather than on an OpenCode server the
 * developer running the suite happens to have listening on the default port.
 */
const withOpenCodeHome = async (
  runTest: (adapter: OpenCodeProviderModels) => Promise<void>,
): Promise<void> => {
  const homeDir = await mkdtemp(path.join(os.tmpdir(), 'opencode-catalog-'));
  const originalHomedir = os.homedir;
  const originalServerUrl = process.env.OPENCODE_SERVER_URL;

  (os as any).homedir = () => homeDir;
  process.env.OPENCODE_SERVER_URL = 'http://127.0.0.1:1';

  try {
    await runTest(new OpenCodeProviderModels());
  } finally {
    (os as any).homedir = originalHomedir;
    if (originalServerUrl === undefined) delete process.env.OPENCODE_SERVER_URL;
    else process.env.OPENCODE_SERVER_URL = originalServerUrl;
    await rm(homeDir, { recursive: true, force: true });
  }
};

for (const scenario of [
  { name: 'reports a failed idle event instead of waiting forever',
    entries: [{ id: 'msg_idle', type: 'idle', outcome: 'failed' }], expected: /OpenCode execution failed/ },
  { name: 'preserves the native quota error from a failed idle event',
    entries: [{ id: 'msg_idle', type: 'idle', outcome: 'failed', error: { type: 'provider.quota', status: 402, message: 'Upstream request failed: Insufficient account funds' } }], expected: /Insufficient account funds/ },
  { name: 'preserves an assistant error when idle has no details',
    // The desktop API returns newest first; the runtime inspects chronologically.
    entries: [{ id: 'msg_idle', type: 'idle', outcome: 'failed' }, { id: 'msg_assistant', type: 'assistant', finish: 'error', error: { message: 'Insufficient account funds' } }], expected: /Insufficient account funds/ },
  { name: 'preserves the compaction quota error when idle has no details',
    entries: [{ id: 'msg_idle', type: 'idle', outcome: 'failed' }, { id: 'msg_compaction', type: 'compaction', error: { type: 'provider.quota', status: 429, message: 'Free usage limit reached. Subscribe to OpenCode Go to keep going.' } }], expected: /Free usage limit reached.*OpenCode Go/ },
  { name: 'preserves the native transport failure from idle',
    entries: [{ id: 'msg_idle', type: 'idle', outcome: 'failed', error: { type: 'provider.transport', message: 'ECONNRESET: The socket connection was closed unexpectedly.' } }], expected: /ECONNRESET/ },
  { name: 'confirms a lost prompt response from native user text without replaying it',
    lostPromptResponse: true,
    entries: [{ id: 'msg_idle', type: 'idle', outcome: 'failed', error: { type: 'provider.quota', message: 'Insufficient account funds' } }, { id: 'msg_user', type: 'user', text: 'Hello' }], expected: /Insufficient account funds/ },
]) {
test(`OpenCode desktop runtime ${scenario.name}`, async () => {
  await withOpenCodeHome(async () => {
    const descriptor = path.join(os.homedir(), '.local', 'state', 'opencode', 'service.json');
    fs.mkdirSync(path.dirname(descriptor), { recursive: true });
    fs.writeFileSync(descriptor, JSON.stringify({ url: 'http://127.0.0.1:4102', password: '' }));
    delete process.env.OPENCODE_SERVER_URL;
    const config = resolveOpenCodeServerConfigs().find((item) => item.url.endsWith(':4102'))!;
    const previousFetch = globalThis.fetch;
    let admitted = false;
    let promptPosts = 0;
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0], options?: RequestInit) => {
      const url = String(input);
      let payload: unknown;
      if (url.endsWith('/api/model')) payload = { data: [{ id: 'live', providerID: 'test', variants: [] }] };
      else if (url.endsWith('/api/session')) payload = { data: { id: 'ses_test' } };
      else if (url.endsWith('/prompt')) {
        promptPosts += 1;
        assert.equal(JSON.parse(String(options?.body)).text, 'Hello');
        admitted = true;
        if ('lostPromptResponse' in scenario && scenario.lostPromptResponse) throw new TypeError('fetch failed');
        payload = { data: {} };
      } else if (url.includes('/message?')) {
        payload = { data: admitted ? scenario.entries : [] };
      } else throw new Error(`Unexpected request: ${url}`);
      return new Response(JSON.stringify(payload), { headers: { 'content-type': 'application/json' } });
    }) as typeof fetch;
    const messages: Array<Record<string, unknown>> = [];
    try {
      await assert.rejects(opencodeRuntime.run('Hello', { openCodeServerId: config.id }, {
        userId: null,
        send(message: Record<string, unknown>) { messages.push(message); },
      } as never, {
        resolveProviderSessionId: () => null,
        resolveResumeModel: async () => undefined,
        getProviderModels: async () => ({ OPTIONS: [], DEFAULT: '' }),
      } as never), scenario.expected);
      assert.ok(messages.some((message) => message.kind === 'error'));
      assert.match(String(messages.find((message) => message.kind === 'error')?.content), scenario.expected);
      assert.ok(messages.some((message) => message.kind === 'complete' && message.exitCode === 1));
      assert.equal(promptPosts, 1);
      const statuses = messages.filter((message) => message.kind === 'status').map((message) => message.text);
      assert.ok(statuses.includes('正在向 OpenCode 提交消息，尚未确认开始执行'));
      assert.ok(statuses.includes('lostPromptResponse' in scenario && scenario.lostPromptResponse
        ? 'OpenCode 提交响应丢失，正在核对消息是否已接收'
        : '消息已提交，等待 OpenCode 响应'));
    } finally {
      globalThis.fetch = previousFetch;
    }
  });
});
}

test('OpenCode uses the curated catalog when no server is reachable', async () => {
  await withOpenCodeHome(async (adapter) => {
    // Nothing readable from a server, so the picker keeps every option rather
    // than coming up empty.
    assert.deepEqual(await adapter.getSupportedModels(), OPENCODE_PREDEFINED_MODELS);
    assert.equal(
      (await adapter.getCurrentActiveModel()).model,
      OPENCODE_PREDEFINED_MODELS.DEFAULT,
    );
  });
  // OpenCode routes by `<providerID>/<modelID>`, so every option has to carry a
  // provider prefix the server reports.
  const providerIds = new Set(
    OPENCODE_PREDEFINED_MODELS.OPTIONS.map((option) => option.value.split('/')[0]),
  );
  assert.deepEqual([...providerIds].sort(), ['anthropic', 'opencode', 'opencode-go', 'openai'].sort());
  assert.equal(
    OPENCODE_PREDEFINED_MODELS.OPTIONS.every((option) => /^[a-z0-9-]+\/.+/.test(option.value)),
    true,
  );
  assert.equal(
    new Set(OPENCODE_PREDEFINED_MODELS.OPTIONS.map((option) => option.value)).size,
    OPENCODE_PREDEFINED_MODELS.OPTIONS.length,
  );
  assert.equal(OPENCODE_PREDEFINED_MODELS.DEFAULT, 'opencode/gpt-5.6-terra');
  assert.ok(
    OPENCODE_PREDEFINED_MODELS.OPTIONS.some((option) => option.value === 'opencode/claude-opus-5'),
  );
  assert.ok(
    OPENCODE_PREDEFINED_MODELS.OPTIONS.some((option) => option.value === 'anthropic/claude-opus-5'),
  );
  assert.ok(
    OPENCODE_PREDEFINED_MODELS.OPTIONS.some((option) => option.value === 'openai/gpt-5.6'),
  );
  // The Go gateway carries its own provider id, so its models must be curated
  // too - a Go subscriber otherwise authenticates while the picker offers
  // nothing they can run.
  const opencodeGoOptions = OPENCODE_PREDEFINED_MODELS.OPTIONS.filter(
    (option) => option.value.startsWith('opencode-go/'),
  );
  assert.equal(opencodeGoOptions.length, 28);
  assert.ok(opencodeGoOptions.every((option) => option.description === 'OpenCode Go'));
  assert.ok(opencodeGoOptions.every((option) => option.label.endsWith(' · Go')));
  assert.ok(OPENCODE_PREDEFINED_MODELS.OPTIONS
    .filter((option) => option.value.startsWith('opencode/'))
    .every((option) => option.label.endsWith(' · Zen') && option.description?.startsWith('OpenCode Zen')));
  assert.equal(OPENCODE_PREDEFINED_MODELS.OPTIONS.find(
    (option) => option.value === 'openai/gpt-5.6',
  )?.label, 'GPT-5.6');
  // Models released after the curated list was written still have to resolve
  // when a desktop service cannot answer in time, otherwise a stored selection
  // is rejected as unavailable on the next resume.
  assert.ok(
    opencodeGoOptions.some((option) => option.value === 'opencode-go/deepseek-v4.1-flash'),
  );
  const glmFlash = opencodeGoOptions.find(
    (option) => option.value === 'opencode-go/glm-5.3-flash',
  );
  assert.ok(glmFlash);
  // Effort choices come from the server's model variants; the runtime turns a
  // selected value into `--variant`, so the values have to match exactly.
  assert.deepEqual(
    glmFlash?.effort?.values.map((value) => value.value),
    ['low', 'high', 'max'],
  );
  assert.ok(
    opencodeGoOptions
      .filter((option) => !option.effort)
      .every((option) =>
        ['glm-5.1', 'kimi-k2.6', 'kimi-k2.7-code', 'mimo-v2.5', 'mimo-v2.5-pro',
          'minimax-m2.7', 'qwen3.6-plus', 'qwen3.7-max', 'qwen3.7-plus']
          .includes(option.value.slice('opencode-go/'.length)),
      ),
  );
});

test('OpenCode reads models and reasoning variants from a running server', async () => {
  await withOpenCodeHome(async (adapter) => {
    const originalFetch = globalThis.fetch;
    let requestedUrl = '';
    process.env.OPENCODE_SERVER_URL = 'http://127.0.0.1:4096';
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0]) => {
      requestedUrl = input instanceof Request ? input.url : String(input);
      return new Response(JSON.stringify({
        providers: [
          {
            id: 'opencode-go',
            name: 'OpenCode Go',
            models: {
              'deepseek-v4.1-flash': {
                id: 'deepseek-v4.1-flash',
                name: 'DeepSeek V4.1 Flash',
                variants: {
                  low: { reasoningEffort: 'low' },
                  high: { reasoningEffort: 'high' },
                  max: { reasoningEffort: 'max' },
                },
              },
              'mimo-v2.5': { id: 'mimo-v2.5', name: 'MiMo V2.5', variants: {} },
            },
          },
          {
            id: 'opencode',
            name: 'OpenCode',
            models: { 'deepseek-v4.1-flash': { name: 'DeepSeek V4.1 Flash' } },
          },
        ],
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as typeof fetch;

    try {
      const models = await adapter.getSupportedModels();
      assert.equal(requestedUrl, 'http://127.0.0.1:4096/config/providers');
      assert.deepEqual(
        models.OPTIONS.map((option) => option.value),
        ['opencode-go/deepseek-v4.1-flash', 'opencode-go/mimo-v2.5', 'opencode/deepseek-v4.1-flash'],
      );
      assert.equal(models.OPTIONS[0].label, 'DeepSeek V4.1 Flash · Go');
      assert.equal(models.OPTIONS[2].label, 'DeepSeek V4.1 Flash · Zen');
      assert.equal(models.OPTIONS[2].description, 'OpenCode Zen');
      // The server's variants become the effort choices the composer offers.
      assert.deepEqual(
        models.OPTIONS[0].effort?.values.map((value) => value.value),
        ['low', 'high', 'max'],
      );
      // A model without variants exposes no effort section.
      assert.equal(models.OPTIONS[1].effort, undefined);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

test('OpenCode desktop catalog distinguishes identical Go and Zen model names', async () => {
  await withOpenCodeHome(async (adapter) => {
    const descriptor = path.join(os.homedir(), '.local', 'state', 'opencode', 'service.json');
    fs.mkdirSync(path.dirname(descriptor), { recursive: true });
    fs.writeFileSync(descriptor, JSON.stringify({ url: 'http://127.0.0.1:4102' }));
    delete process.env.OPENCODE_SERVER_URL;
    const config = resolveOpenCodeServerConfigs().find((item) => item.url.endsWith(':4102'))!;
    const previousFetch = globalThis.fetch;
    globalThis.fetch = (async () => new Response(JSON.stringify({ data: [
      { id: 'deepseek-v4.1-flash', providerID: 'opencode-go', name: 'DeepSeek V4.1 Flash' },
      { id: 'deepseek-v4.1-flash', providerID: 'opencode', name: 'DeepSeek V4.1 Flash' },
    ] }), { headers: { 'content-type': 'application/json' } })) as typeof fetch;
    try {
      const models = await adapter.getSupportedModels(config.id);
      assert.deepEqual(models.OPTIONS.map(({ value, label, description }) => ({ value, label, description })), [
        { value: 'opencode-go/deepseek-v4.1-flash', label: 'DeepSeek V4.1 Flash · Go', description: 'OpenCode Go' },
        { value: 'opencode/deepseek-v4.1-flash', label: 'DeepSeek V4.1 Flash · Zen', description: 'OpenCode Zen' },
      ]);
    } finally {
      globalThis.fetch = previousFetch;
    }
  });
});

test('OpenCode reports the server catalog separately from the curated fallback', async () => {
  await withOpenCodeHome(async (adapter) => {
    const originalFetch = globalThis.fetch;
    process.env.OPENCODE_SERVER_URL = 'http://127.0.0.1:4096';
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0]) => {
      const url = input instanceof Request ? input.url : String(input);
      assert.ok(url.endsWith('/config/providers'));
      return new Response(JSON.stringify({
        providers: [
          {
            id: 'opencode-go',
            name: 'OpenCode Go',
            models: { 'newly-released': { id: 'newly-released' } },
          },
          {
            id: 'opencode',
            name: 'OpenCode',
            models: { 'zen-model': { id: 'zen-model' } },
          },
        ],
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as typeof fetch;
    try {
      // The runtime validates a stored model against this set, so it must come
      // from the live server rather than the smaller curated fallback.
      assert.deepEqual(
        [...(await adapter.getServerModelValues()) ?? []].sort(),
        ['opencode-go/newly-released', 'opencode/zen-model'],
      );
    } finally {
      globalThis.fetch = originalFetch;
    }

    globalThis.fetch = (async () => {
      throw new Error('offline');
    }) as typeof fetch;
    try {
      // Unreadable catalog is not proof the model is gone: the caller skips the
      // hard failure and lets the prompt request report the real error.
      assert.equal(await adapter.getServerModelValues(), null);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

test('OpenCode restores a remote gateway the live catalog dropped', async () => {
  await withOpenCodeHome(async (adapter) => {
    const originalFetch = globalThis.fetch;
    process.env.OPENCODE_SERVER_URL = 'http://127.0.0.1:4096';
    // The shape OpenCode returns while opencode.ai is unreachable: the built-in
    // Zen gateway answers, the remote-backed Go gateway is gone.
    globalThis.fetch = (async () => new Response(JSON.stringify({
      providers: [{
        id: 'opencode',
        name: 'OpenCode',
        models: { 'deepseek-v4.1-flash-free': { id: 'deepseek-v4.1-flash-free' } },
      }],
    }), { status: 200, headers: { 'content-type': 'application/json' } })) as typeof fetch;
    try {
      const models = await adapter.getSupportedModels();
      // Live entries keep their order and variants; the curated Go catalog is
      // appended so a stored Go session is still selectable.
      assert.equal(models.OPTIONS[0].value, 'opencode/deepseek-v4.1-flash-free');
      assert.ok(models.OPTIONS.some((option) => option.value === 'opencode-go/deepseek-v4.1-flash'));
      assert.ok(models.OPTIONS.some((option) => option.value === 'opencode-go/deepseek-v4-pro'));
      // A partial catalog cannot prove a stored model was removed.
      assert.equal(await adapter.getServerModelValues(), null);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

test('OpenCode model catalog follows the selected desktop instance', async () => {
  await withOpenCodeHome(async (adapter) => {
    const previousFetch = globalThis.fetch;
    const previousDescriptor = process.env.AGENT_REMOTE_OPENCODE_STATE_FILE;
    const profileRoot = path.join(os.homedir(), '.opencode-profiles');
    for (const [name, port] of [['account-a', 4101], ['account-b', 4102]] as const) {
      const descriptor = path.join(profileRoot, name, 'state', 'opencode', 'service.json');
      fs.mkdirSync(path.dirname(descriptor), { recursive: true });
      fs.writeFileSync(descriptor, JSON.stringify({ url: `http://127.0.0.1:${port}`, password: '' }));
    }
    delete process.env.OPENCODE_SERVER_URL;
    const managedDescriptor = path.join(os.homedir(), 'agentremote.json');
    fs.writeFileSync(managedDescriptor, JSON.stringify({ url: 'http://127.0.0.1:4100' }));
    process.env.AGENT_REMOTE_OPENCODE_STATE_FILE = managedDescriptor;
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0]) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url.endsWith('/api/session/active')) {
        return new Response(JSON.stringify({ data: {} }), {
          status: 200, headers: { 'content-type': 'application/json' },
        });
      }
      const model = url.includes(':4102') ? 'account-b-model' : 'account-a-model';
      assert.ok(url.endsWith('/api/model'));
      return new Response(JSON.stringify({ data: [{ providerID: 'test', id: model, name: model, variants: [{ id: 'high' }] }] }), {
        status: 200, headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;
    try {
      const selected = resolveOpenCodeServerConfigs().find((config) => config.url.endsWith(':4102'));
      assert.ok(selected?.id);
      const models = await adapter.getSupportedModels(selected.id);
      assert.deepEqual(models.OPTIONS.map((option) => option.value), ['test/account-b-model']);
      assert.deepEqual(models.OPTIONS[0].effort?.values, [{ value: 'high' }]);
      const processTable = [
        '/Applications/OpenCode.app/Contents/MacOS/OpenCode',
        `/Applications/OpenCode 2.app/Contents/MacOS/OpenCode XDG_STATE_HOME=${path.join(profileRoot, 'account-a', 'state')}`,
        `/Applications/OpenCode 3.app/Contents/MacOS/OpenCode XDG_STATE_HOME=${path.join(profileRoot, 'account-b', 'state')}`,
      ].join('\n');
      const choices = await listOpenCodeServers(processTable);
      assert.ok(choices[0]?.id.startsWith('service:'));
      assert.ok(choices[1]?.id.startsWith('service:'));
      assert.deepEqual(choices.slice(0, 2).map(({ source, isDefault }) => ({ source, isDefault })), [
        { source: 'desktop', isDefault: true },
        { source: 'desktop', isDefault: false },
      ]);
      assert.deepEqual(choices.find((choice) => choice.id === 'agentremote'), {
        id: 'agentremote', label: 'OpenCode · AgentRemote CLI', url: 'http://127.0.0.1:4100',
        source: 'configured', isDefault: false,
      });
      const afterClosingSecondApp = await listOpenCodeServers(processTable.split('\n').slice(0, 2).join('\n'));
      assert.equal(afterClosingSecondApp.filter((choice) => choice.id.startsWith('service:')).length, 1);
    } finally {
      globalThis.fetch = previousFetch;
      if (previousDescriptor === undefined) delete process.env.AGENT_REMOTE_OPENCODE_STATE_FILE;
      else process.env.AGENT_REMOTE_OPENCODE_STATE_FILE = previousDescriptor;
    }
  });
});

test('OpenCode choices deduplicate a desktop URL and keep configured services available after the app closes', async () => {
  await withOpenCodeHome(async () => {
    const previousFetch = globalThis.fetch;
    const previousDescriptor = process.env.AGENT_REMOTE_OPENCODE_STATE_FILE;
    const descriptor = path.join(os.homedir(), '.local', 'state', 'opencode', 'service.json');
    fs.mkdirSync(path.dirname(descriptor), { recursive: true });
    fs.writeFileSync(descriptor, JSON.stringify({ url: 'http://127.0.0.1:4101/' }));
    const managedDescriptor = path.join(os.homedir(), 'agentremote.json');
    fs.writeFileSync(managedDescriptor, JSON.stringify({ url: 'http://127.0.0.1:4101' }));
    process.env.AGENT_REMOTE_OPENCODE_STATE_FILE = managedDescriptor;
    delete process.env.OPENCODE_SERVER_URL;
    let probes = 0;
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0]) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url !== 'http://127.0.0.1:4101/api/session/active') throw new Error('offline');
      probes += 1;
      return new Response(JSON.stringify({ data: {} }), {
        status: 200, headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;
    try {
      const choices = await listOpenCodeServers('/Applications/OpenCode.app/Contents/MacOS/OpenCode');
      assert.equal(choices.length, 1);
      assert.deepEqual(choices.map(({ source, isDefault }) => ({ source, isDefault })), [
        { source: 'desktop', isDefault: true },
      ]);
      assert.match(choices[0].id, /^service:/);
      assert.equal(probes, 1);
      // Listing choices does not discard discovery aliases used by existing chats.
      assert.equal(resolveOpenCodeServerConfigs().some((config) => config.id === 'agentremote'), true);
      assert.deepEqual(await listOpenCodeServers('unrelated-process'), [{
        id: 'agentremote', label: 'OpenCode · AgentRemote CLI', url: 'http://127.0.0.1:4101',
        source: 'configured', isDefault: true,
      }]);
    } finally {
      globalThis.fetch = previousFetch;
      if (previousDescriptor === undefined) delete process.env.AGENT_REMOTE_OPENCODE_STATE_FILE;
      else process.env.AGENT_REMOTE_OPENCODE_STATE_FILE = previousDescriptor;
    }
  });
});

test('OpenCode session model keeps its provider prefix', async () => {
  await withOpenCodeHome(async (adapter) => {
    const previousDatabasePath = process.env.DATABASE_PATH;
    const originalFetch = globalThis.fetch;
    closeConnection();
    process.env.DATABASE_PATH = path.join(os.homedir(), 'cloudcli.db');
    process.env.OPENCODE_SERVER_URL = 'http://127.0.0.1:4096';
    // The session's active model comes from the server's session record; the
    // SDK turns its `{ providerID, id }` pair into a `provider/model` route.
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0]) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url.includes('/session/ses_model')) {
        return new Response(JSON.stringify({
          id: 'ses_model',
          model: { id: 'deepseek-v4.1-flash', providerID: 'opencode-go', variant: 'high' },
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response('{}', { status: 404, headers: { 'content-type': 'application/json' } });
    }) as typeof fetch;

    try {
      await initializeDatabase();
      assert.deepEqual(await adapter.getCurrentActiveModel('ses_model'), {
        model: 'opencode-go/deepseek-v4.1-flash', source: 'provider',
      });
    } finally {
      globalThis.fetch = originalFetch;
      closeConnection();
      if (previousDatabasePath === undefined) delete process.env.DATABASE_PATH;
      else process.env.DATABASE_PATH = previousDatabasePath;
    }
  });
});

