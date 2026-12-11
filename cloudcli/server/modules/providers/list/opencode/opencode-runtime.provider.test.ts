import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { closeConnection, initializeDatabase, sessionsDb, userDb } from '@/modules/database/index.js';
import { getGlobalImageAssetsDir } from '@/shared/image-attachments.js';
import { registerCredentialRuntimeServer, unregisterCredentialRuntimeServer } from '@/shared/utils.js';

import {
  isOpenCodeQuestionAllowed,
  isStoredOpenCodeModelRejectedByCatalog,
  opencodeRuntime,
  monitorOpenCodeDesktopTurn,
  resolveOpenCodeDesktopPermissionRuleset,
  resolveOpenCodeImageDelivery,
  resolveOpenCodePermissionRuleset,
} from './opencode-runtime.provider.js';
import { OpenCodeSessionsProvider } from './opencode-sessions.provider.js';

const sessionsProvider = new OpenCodeSessionsProvider();
const runtimeContext = {
  resolveProviderSessionId: (sessionId: string | null) => sessionId || null,
  resolveResumeModel: async (_sessionId: string | undefined, requestedModel?: string | null) =>
    requestedModel || undefined,
  getProviderModels: async () => ({ OPTIONS: [], DEFAULT: '' }),
  normalizeMessage: (raw: unknown, sessionId: string | null) =>
    sessionsProvider.normalizeMessage(raw, sessionId),
  isProviderInstalled: async () => true,
};

test('desktop monitoring reconnects transient reads without replaying a prompt', async () => {
  let reads = 0;
  let waits = 0;
  await monitorOpenCodeDesktopTurn({ signal: new AbortController().signal, awaitingApproval: () => false, wait: async () => { waits += 1; }, readMessages: async () => {
    reads += 1;
    if (reads < 3) throw new TypeError('fetch failed', { cause: { code: 'UND_ERR_SOCKET' } });
    return { data: [{ type: 'idle', outcome: 'succeeded' }] };
  }, inspect: (messages) => (messages.data as unknown[]).length > 0 });
  assert.equal(reads, 3);
  assert.equal(waits, 2);
});

test('desktop monitoring stops bounded failed reconnects and retains the network cause', async () => {
  let reads = 0;
  await assert.rejects(monitorOpenCodeDesktopTurn({ signal: new AbortController().signal, awaitingApproval: () => false, wait: async () => {}, readMessages: async () => {
    reads += 1;
    throw new TypeError('fetch failed', { cause: { code: 'ECONNRESET' } });
  }, inspect: () => false }), /monitoring disconnected: fetch failed \(ECONNRESET\)/);
  assert.equal(reads, 5);
});

test('desktop approval waits do not expire the active-execution deadline', async () => {
  let waiting = true;
  let clock = 0;
  let reads = 0;
  await monitorOpenCodeDesktopTurn({ signal: new AbortController().signal, awaitingApproval: () => waiting, now: () => clock, wait: async () => { clock += 2 * 60 * 60 * 1000; waiting = false; }, readMessages: async () => { reads += 1; return {}; }, inspect: () => reads === 2 });
  assert.equal(reads, 2);
  assert.ok(clock > 60 * 60 * 1000);
});

test('desktop monitor cancellation stops polling before a success can be inspected', async () => {
  const controller = new AbortController();
  let reads = 0;
  await monitorOpenCodeDesktopTurn({ signal: controller.signal, awaitingApproval: () => false, readMessages: async () => { reads += 1; return {}; }, inspect: () => false, wait: async () => { controller.abort(); } });
  assert.equal(reads, 1);
});

test('a lost prompt response requires acceptance evidence before observing a terminal reply', async () => {
  let reads = 0;
  let inspected = 0;
  await monitorOpenCodeDesktopTurn({ signal: new AbortController().signal, awaitingApproval: () => false, wait: async () => {}, readMessages: async () => ({ accepted: ++reads >= 2 }), confirmPrompt: (messages) => messages.accepted === true, inspect: () => { inspected += 1; return true; } });
  assert.equal(reads, 2);
  assert.equal(inspected, 1);
  let uncertainReads = 0;
  await assert.rejects(monitorOpenCodeDesktopTurn({ signal: new AbortController().signal, awaitingApproval: () => false, wait: async () => {}, readMessages: async () => { uncertainReads += 1; return {}; }, confirmPrompt: () => false, inspect: () => { throw new Error('unconfirmed replies must never be inspected'); } }), /acceptance could not be confirmed/);
  assert.equal(uncertainReads, 5);
});

function createWriter(messages: unknown[] = []) {
  const writer = {
    userId: null as string | number | null,
    sessionId: null as string | null,
    send(message: unknown) {
      messages.push(message);
    },
    setSessionId(sessionId: string) {
      writer.sessionId = sessionId;
    },
  };
  return writer;
}

type ServerStub = {
  url: string;
  requests: Array<{ method: string | undefined; path: string; body?: Record<string, unknown> }>;
  pushEvent(event: unknown): void;
  /** Resolves once a client has attached to `/event`, so events are not lost. */
  waitForEventStream(): Promise<void>;
  waitForPrompt(): Promise<void>;
  endEventStreams(): void;
  waitForEventStreamClosed(): Promise<void>;
  close(): Promise<void>;
};

/**
 * Minimal stand-in for the OpenCode HTTP server, covering the v2 session
 * endpoints the runtime drives plus a hand-driven `/event` SSE stream.
 */
async function startServerStub(options: {
  createdSessionId?: string;
  existingSession?: Record<string, unknown> | null;
  imageCapability?: boolean;
  nativeMessages?: Array<Record<string, unknown>>;
  nativeStatus?: Record<string, unknown>;
  /** Chronological desktop v2 transcript; responses mimic the server's newest-first order. */
  desktopMessages?: Array<Record<string, unknown>>;
  acceptPrompt?: boolean;
  promptStatus?: number;
} = {}): Promise<ServerStub> {
  const createdSessionId = options.createdSessionId ?? 'ses_live';
  const requests: ServerStub['requests'] = [];
  const eventStreams = new Set<http.ServerResponse>();
  const connections = new Set<import('node:net').Socket>();
  const nativeMessages = options.nativeMessages ?? [];
  const desktopMessages = options.desktopMessages ?? [];
  let markPrompt: () => void = () => {};
  const promptReceived = new Promise<void>((resolve) => { markPrompt = resolve; });
  let markEventStreamConnected: (() => void) | null = null;
  const eventStreamConnected = new Promise<void>((resolve) => {
    markEventStreamConnected = resolve;
  });
  let markEventStreamClosed: () => void = () => {};
  const eventStreamClosed = new Promise<void>((resolve) => { markEventStreamClosed = resolve; });

  const writeEvent = (response: http.ServerResponse, event: unknown): void => {
    response.write(`data: ${JSON.stringify(event)}\n\n`);
  };

  const server = http.createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1');
    const captured: ServerStub['requests'][number] = { method: request.method, path: url.pathname };
    requests.push(captured);

    if (request.method === 'GET' && url.pathname === '/event') {
      response.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
      });
      response.write(': connected\n\n');
      eventStreams.add(response);
      markEventStreamConnected?.();
      response.on('close', () => { eventStreams.delete(response); markEventStreamClosed(); });
      return;
    }

    let rawBody = '';
    request.on('data', (chunk) => { rawBody += chunk; });
    request.on('end', () => {
      const body = rawBody ? JSON.parse(rawBody) as Record<string, unknown> : {};
      captured.body = body;
      const sendJson = (status: number, payload: unknown) => {
        response.writeHead(status, { 'content-type': 'application/json' });
        response.end(JSON.stringify(payload));
      };

      if (request.method === 'GET' && url.pathname === '/config/providers') {
        sendJson(200, { providers: [{ id: 'test', models: { vision: { name: 'Vision', capabilities: { input: { image: options.imageCapability === true } } } } }], default: { test: 'vision' } });
        return;
      }

      if (request.method === 'POST' && url.pathname === '/session') {
        const directory = body.directory ?? '/tmp';
        // The native SDK reads the top level; the desktop v2 route wraps it.
        sendJson(200, { id: createdSessionId, directory, data: { id: createdSessionId, directory } });
        return;
      }
      if (request.method === 'GET' && /^\/api\/session\/[^/]+\/message$/.test(url.pathname)) {
        sendJson(200, { data: [...desktopMessages].reverse() });
        return;
      }
      if (request.method === 'POST' && /^\/api\/session\/[^/]+\/prompt$/.test(url.pathname)) {
        const text = String(body.text ?? '');
        if (text) desktopMessages.push({ id: 'msg_desktop_prompt', type: 'user', time: { created: Date.now() }, text });
        markPrompt();
        sendJson(200, { data: {} });
        return;
      }
      if (request.method === 'GET' && url.pathname === '/session/status') {
        sendJson(200, options.nativeStatus ?? {});
        return;
      }
      if (request.method === 'GET' && /^\/session\/[^/]+\/message$/.test(url.pathname)) {
        sendJson(200, nativeMessages);
        return;
      }
      if (request.method === 'GET' && /^\/session\/[^/]+$/.test(url.pathname)) {
        sendJson(200, options.existingSession ?? { id: createdSessionId, directory: '/tmp', permission: [] });
        return;
      }
      if (request.method === 'GET' && /^\/api\/session\/[^/]+$/.test(url.pathname)) {
        sendJson(options.existingSession ? 200 : 404, options.existingSession ? { data: options.existingSession } : {});
        return;
      }
      if (request.method === 'PATCH' && /^\/session\/[^/]+$/.test(url.pathname)) {
        sendJson(200, { id: createdSessionId, permission: body.permission ?? [] });
        return;
      }
      if (request.method === 'POST' && /\/session\/[^/]+\/prompt_async$/.test(url.pathname)) {
        if (options.promptStatus) {
          markPrompt();
          sendJson(options.promptStatus, { name: 'UnknownError', data: { message: 'prompt rejected' } });
          return;
        }
        if (options.acceptPrompt !== false) nativeMessages.push({
          info: { id: 'msg_prompt', role: 'user' },
          parts: body.parts,
        });
        markPrompt();
        response.writeHead(204);
        response.end();
        return;
      }
      if (request.method === 'POST' && /\/session\/[^/]+\/abort$/.test(url.pathname)) {
        sendJson(200, true);
        return;
      }

      sendJson(404, {});
    });
  });

  server.on('connection', (socket) => {
    connections.add(socket);
    socket.on('close', () => connections.delete(socket));
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const { port } = server.address() as AddressInfo;

  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    pushEvent(event: unknown) {
      for (const stream of eventStreams) {
        writeEvent(stream, event);
      }
    },
    waitForEventStream: () => eventStreamConnected,
    waitForPrompt: () => promptReceived,
    endEventStreams: () => { for (const stream of eventStreams) stream.end(); },
    waitForEventStreamClosed: () => eventStreamClosed,
    close: () => new Promise<void>((resolve) => {
      for (const socket of connections) {
        socket.destroy();
      }
      server.close(() => resolve());
    }),
  };
}

/** Runs one case against a throwaway database so notification writes stay local. */
async function withIsolatedDatabase<T>(body: () => Promise<T>): Promise<T> {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const tempDirectory = await mkdtemp(path.join(os.tmpdir(), 'opencode-runtime-db-'));
  closeConnection();
  process.env.DATABASE_PATH = path.join(tempDirectory, 'auth.db');
  await initializeDatabase();
  try {
    return await body();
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

async function withServerEnv<T>(url: string, body: () => Promise<T>): Promise<T> {
  const previousUrl = process.env.OPENCODE_SERVER_URL;
  const previousPassword = process.env.OPENCODE_SERVER_PASSWORD;
  process.env.OPENCODE_SERVER_URL = url;
  delete process.env.OPENCODE_SERVER_PASSWORD;
  try {
    return await body();
  } finally {
    if (previousUrl === undefined) delete process.env.OPENCODE_SERVER_URL;
    else process.env.OPENCODE_SERVER_URL = previousUrl;
    if (previousPassword === undefined) delete process.env.OPENCODE_SERVER_PASSWORD;
    else process.env.OPENCODE_SERVER_PASSWORD = previousPassword;
  }
}

function emitSuccessfulTurn(stub: ServerStub, sessionId = 'ses_live'): void {
  stub.pushEvent({
    type: 'message.part.updated',
    properties: {
      sessionID: sessionId,
      time: Date.now(),
      part: { id: 'part-text', sessionID: sessionId, messageID: 'msg-1', type: 'text', text: 'assistant response' },
    },
  });
  stub.pushEvent({
    type: 'message.updated',
    properties: {
      sessionID: sessionId,
      info: {
        id: 'msg-1',
        sessionID: sessionId,
        role: 'assistant',
        tokens: { input: 10, output: 5, reasoning: 0, cache: { read: 2, write: 0 } },
      },
    },
  });
  stub.pushEvent({
    type: 'message.part.updated',
    properties: {
      sessionID: sessionId,
      time: Date.now(),
      part: { id: 'part-step', sessionID: sessionId, messageID: 'msg-1', type: 'step-finish' },
    },
  });
  stub.pushEvent({ type: 'session.idle', properties: { sessionID: sessionId } });
}

function terminalNativeAssistant(text = 'complete reply'): Record<string, unknown> {
  return {
    info: { id: 'msg_final', role: 'assistant', parentID: 'msg_prompt', time: { created: Date.now(), completed: Date.now() }, finish: 'stop' },
    parts: [{ id: 'part-final', type: 'text', text }],
  };
}

async function waitForNativeReads(stub: ServerStub, count: number): Promise<void> {
  for (let attempt = 0; attempt < 500; attempt++) {
    if (stub.requests.filter((request) => /\/session\/[^/]+\/message$/.test(request.path)).length >= count) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail(`expected ${count} native transcript reads`);
}

test('native monitoring recovers missed idle and truncated SSE, drains final text, and closes the subscription', { timeout: 10_000 }, async () => {
  for (const truncate of [false, true]) {
    const nativeMessages: Array<Record<string, unknown>> = [];
    const stub = await startServerStub({ nativeMessages });
    const messages: Array<Record<string, unknown>> = [];
    try {
      await withServerEnv(stub.url, async () => {
        const run = opencodeRuntime.run('Hi', { cwd: '/tmp' }, createWriter(messages), runtimeContext);
        await stub.waitForPrompt();
        stub.pushEvent({ type: 'message.part.updated', properties: { sessionID: 'ses_live', part: { id: 'part-final', messageID: 'msg_final', type: 'text', text: 'complete ' } } });
        if (truncate) stub.endEventStreams();
        await waitForNativeReads(stub, 3);
        assert.equal(messages.some((message) => message.kind === 'complete'), false, 'EOF or initial idle status cannot complete an unproven turn');
        nativeMessages.push(terminalNativeAssistant());
        await run;
        await stub.waitForEventStreamClosed();
        assert.equal(messages.filter((message) => message.kind === 'stream_delta').map((message) => message.content).join(''), 'complete reply');
        assert.deepEqual(messages.filter((message) => message.kind === 'complete').map((message) => message.exitCode), [0]);
        assert.equal(stub.requests.filter((request) => request.path.endsWith('/prompt_async')).length, 1);
      });
    } finally { await stub.close(); }
  }
});

test('native fallback requires this accepted turn, a completed terminal assistant, and authoritative idle', { timeout: 10_000 }, async () => {
  const nativeMessages: Array<Record<string, unknown>> = [
    { info: { id: 'old_user', role: 'user' }, parts: [{ type: 'text', text: 'Hi' }] },
    { ...terminalNativeAssistant('old reply'), info: { id: 'old_assistant', role: 'assistant', parentID: 'old_user', finish: 'stop', time: { completed: 1 } } },
  ];
  const nativeStatus: Record<string, unknown> = {};
  const stub = await startServerStub({ nativeMessages, nativeStatus, acceptPrompt: false });
  const messages: Array<Record<string, unknown>> = [];
  try {
    await withServerEnv(stub.url, async () => {
      const run = opencodeRuntime.run('Hi', { cwd: '/tmp' }, createWriter(messages), runtimeContext);
      await stub.waitForPrompt();
      const assistant = terminalNativeAssistant();
      const info = assistant.info as Record<string, unknown>;
      nativeMessages.push(assistant);
      await waitForNativeReads(stub, 3);
      assert.equal(messages.some((message) => message.kind === 'complete'), false, 'a reply without prompt acceptance is insufficient');
      nativeMessages.push({ info: { id: 'msg_prompt', role: 'user' }, parts: [{ type: 'text', text: 'Hi' }] });
      // The server may return newest first: an older completed step must not
      // outrank the active assistant just because it occurs later in the array.
      nativeMessages.push({ info: { id: 'earlier_step', role: 'assistant', parentID: 'msg_prompt', finish: 'stop', time: { created: 1, completed: 2 } }, parts: [] });
      let expectedReads = 3;
      for (const finish of ['tool-calls', 'unknown', 'other', undefined]) {
        info.finish = finish;
        await waitForNativeReads(stub, expectedReads += 2);
        assert.equal(messages.some((message) => message.kind === 'complete'), false, `finish ${finish} is not terminal evidence`);
      }
      info.finish = 'stop';
      info.time = { created: Date.now() };
      await waitForNativeReads(stub, expectedReads += 2);
      assert.equal(messages.some((message) => message.kind === 'complete'), false, 'unfinished assistant cannot settle the turn');
      info.time = { created: Date.now(), completed: Date.now() };
      nativeStatus.ses_live = { type: 'busy' };
      await waitForNativeReads(stub, expectedReads += 2);
      assert.equal(messages.some((message) => message.kind === 'complete'), false, 'busy native run still owns the turn');
      nativeStatus.ses_live = { type: 'idle' };
      await run;
      assert.deepEqual(messages.filter((message) => message.kind === 'complete').map((message) => message.exitCode), [0]);
      assert.equal(messages.some((message) => message.kind === 'stream_delta' && message.content === 'old reply'), false);
    });
  } finally { await stub.close(); }
});

test('desktop v2 runs close each assistant message instead of joining the turn into one live text row', { timeout: 15_000 }, async () => {
  await withIsolatedDatabase(async () => {
    const userId = Number(userDb.createUser('desktop-test', 'unused').id);
    sessionsDb.createAppSession('ses_live', 'opencode', '/tmp');
    sessionsDb.assignProviderSessionId('ses_live', 'ses_live');
    const desktopMessages: Array<Record<string, unknown>> = [];
    const stub = await startServerStub({
      existingSession: { id: 'ses_live', directory: '/tmp' },
      desktopMessages,
    });
    registerCredentialRuntimeServer({
      id: 'service:test',
      url: stub.url,
      headers: {},
      credentialId: 'test-credential',
      credentialOwnerId: userId,
    });
    const messages: Array<Record<string, unknown>> = [];
    try {
      const run = opencodeRuntime.run(
        'Hi',
        { cwd: '/tmp', sessionId: 'ses_live', openCodeServerId: 'service:test' },
        { ...createWriter(messages), userId },
        runtimeContext,
      );
      await stub.waitForPrompt();
      desktopMessages.push(
        {
          id: 'msg_a1',
          type: 'assistant',
          finish: 'tool-calls',
          time: { created: 1, completed: 2 },
          content: [
            { type: 'text', text: 'First part. ' },
            { type: 'tool', id: 'call_1', name: 'shell', state: { status: 'completed', input: {}, content: [{ type: 'text', text: 'ok' }] } },
          ],
        },
        {
          id: 'msg_a2',
          type: 'assistant',
          finish: 'stop',
          time: { created: 3, completed: 4 },
          content: [{ type: 'text', text: 'Second part.' }],
        },
        { id: 'msg_idle', type: 'idle', time: { created: 5 }, outcome: 'succeeded' },
      );

      await run;

      assert.equal(
        messages.filter((message) => message.kind === 'stream_delta').map((message) => message.content).join(''),
        'First part. Second part.',
      );
      // One boundary per completed assistant message, so the live rows map
      // one-to-one onto the persisted transcript instead of one joined blob.
      assert.equal(messages.filter((message) => message.kind === 'stream_end').length, 2);
      assert.deepEqual(messages.filter((message) => message.kind === 'complete').map((message) => message.exitCode), [0]);
    } finally {
      unregisterCredentialRuntimeServer('service:test');
      await stub.close();
    }
  });
});

test('native final transcript preserves assistant errors even when idle arrives first', { timeout: 5_000 }, async () => {
  const nativeMessages: Array<Record<string, unknown>> = [];
  const stub = await startServerStub({ nativeMessages });
  const messages: Array<Record<string, unknown>> = [];
  try {
    await withServerEnv(stub.url, async () => {
      const run = opencodeRuntime.run('Hi', { cwd: '/tmp' }, createWriter(messages), runtimeContext);
      await stub.waitForPrompt();
      const assistant = terminalNativeAssistant('last partial reply');
      (assistant.info as Record<string, unknown>).error = { data: { message: 'provider failed after streaming' } };
      nativeMessages.push(assistant);
      stub.pushEvent({ type: 'session.idle', properties: { sessionID: 'ses_live' } });
      await assert.rejects(run, /provider failed after streaming/);
      await stub.waitForEventStreamClosed();
      assert.equal(messages.filter((message) => message.kind === 'stream_delta').map((message) => message.content).join(''), 'last partial reply');
      assert.deepEqual(messages.filter((message) => message.kind === 'complete').map((message) => message.exitCode), [1]);
    });
  } finally { await stub.close(); }
});

test('native prompt HTTP errors fail once and cancel the event subscription without starting a poller', { timeout: 5_000 }, async () => {
  const stub = await startServerStub({ promptStatus: 400 });
  const messages: Array<Record<string, unknown>> = [];
  try {
    await withServerEnv(stub.url, async () => {
      await assert.rejects(opencodeRuntime.run('Hi', { cwd: '/tmp' }, createWriter(messages), runtimeContext), /prompt rejected/);
      await stub.waitForEventStreamClosed();
      assert.deepEqual(messages.filter((message) => message.kind === 'complete').map((message) => message.exitCode), [1]);
      assert.equal(stub.requests.filter((request) => request.path.endsWith('/prompt_async')).length, 1);
      assert.equal(stub.requests.filter((request) => request.path.endsWith('/message')).length, 1, 'only the baseline was read');
      assert.equal(stub.requests.some((request) => request.path === '/session/status'), false);
    });
  } finally { await stub.close(); }
});

test('opencode runtime streams a new session through the server SDK', async () => {
  const stub = await startServerStub();
  const messages: Array<Record<string, unknown>> = [];
  const writer = createWriter(messages);

  try {
    await withServerEnv(stub.url, async () => {
      const runPromise = opencodeRuntime.run('Hi', { cwd: '/tmp', openCodeServerId: 'configured' }, writer, runtimeContext);
      // Wait for the runtime to subscribe to /event before emitting the turn.
      await stub.waitForEventStream();
      emitSuccessfulTurn(stub);
      await runPromise;

      const sessionCreated = messages.find((message) => message.kind === 'session_created');
      const deltas = messages.filter((message) => message.kind === 'stream_delta');
      const streamEnd = messages.find((message) => message.kind === 'stream_end');
      const tokenStatus = messages.find(
        (message) => message.kind === 'status' && message.text === 'token_budget',
      );
      const complete = messages.find((message) => message.kind === 'complete');

      assert.equal(sessionCreated?.newSessionId, 'ses_live');
      assert.equal(writer.sessionId, 'ses_live');
      assert.equal(deltas.length, 1);
      assert.equal(deltas[0]?.content, 'assistant response');
      assert.ok(streamEnd);
      assert.deepEqual(tokenStatus?.tokenBudget, {
        used: 17,
        contextUsed: 17,
        inputTokens: 12,
        outputTokens: 5,
        breakdown: { input: 12, output: 5 },
      });
      assert.equal(complete?.exitCode, 0);
      assert.equal(messages.some((message) => message.kind === 'error'), false);
      assert.ok(
        stub.requests.some((request) => request.method === 'POST' && request.path === '/session'),
        `expected a POST /session, saw ${JSON.stringify(stub.requests)}`,
      );
    });
  } finally {
    await stub.close();
  }
});

test('OpenCode reports actual model, retry and tool progress through status events', async () => {
  const stub = await startServerStub();
  const messages: Array<Record<string, unknown>> = [];
  try {
    await withServerEnv(stub.url, async () => {
      const run = opencodeRuntime.run('Hi', { cwd: '/tmp', openCodeServerId: 'configured' }, createWriter(messages), runtimeContext);
      await stub.waitForPrompt();
      assert.equal(messages.some((message) => message.kind === 'status' && /正在思考|正在执行/.test(String(message.text))), false);
      const pushStatus = (status: Record<string, unknown>) => stub.pushEvent({ type: 'session.status', properties: { sessionID: 'ses_live', status } });
      pushStatus({ type: 'retry', attempt: 2, message: 'Rate limit exceeded', next: Date.now() + 1000 });
      pushStatus({ type: 'busy' });
      stub.pushEvent({ type: 'message.part.updated', properties: { sessionID: 'ses_live', part: { id: 'part-reasoning', sessionID: 'ses_live', messageID: 'msg-1', type: 'reasoning', text: 'Thinking' } } });
      for (const status of ['running', 'completed']) {
        stub.pushEvent({ type: 'message.part.updated', properties: { sessionID: 'ses_live', part: { id: 'part-tool', sessionID: 'ses_live', messageID: 'msg-1', type: 'tool', tool: 'shell', state: { status } } } });
      }
      pushStatus({ type: 'idle' });
      await run;
      const statuses = messages.filter((message) => message.kind === 'status').map((message) => String(message.text));
      for (const text of [
        '正在向 OpenCode 提交消息，尚未确认开始执行',
        '消息已提交，等待 OpenCode 响应',
        'OpenCode 模型请求重试（第 2 次）：Rate limit exceeded',
        'OpenCode 正在等待模型响应',
        'OpenCode 正在思考',
        'OpenCode 正在执行 shell',
        '工具已结束，等待 OpenCode 下一步响应',
      ]) assert.ok(statuses.includes(text), `missing status ${text}: ${JSON.stringify(statuses)}`);
      assert.ok(messages.some((message) => message.kind === 'complete' && message.exitCode === 0));
    });
  } finally { await stub.close(); }
});

test('standard OpenCode reads actual context capacity and forwards selected effort variants', async () => {
  for (const effort of [undefined, 'low']) {
    const stub = await startServerStub();
    let catalogReads = 0;
    try {
      await withServerEnv(stub.url, async () => {
        const run = opencodeRuntime.run('Hi', { cwd: '/tmp', model: 'test/model', effort }, createWriter(), {
          ...runtimeContext,
          getProviderModels: async () => {
            catalogReads++;
            return { OPTIONS: [{ value: 'test/model', label: 'Test', effort: { values: [{ value: 'low' }] } }], DEFAULT: 'test/model' };
          },
        });
        await stub.waitForPrompt();
        assert.equal(catalogReads, 1);
        const prompt = stub.requests.find((request) => request.path.endsWith('/prompt_async'));
        assert.equal(prompt?.body?.variant, effort);
        emitSuccessfulTurn(stub);
        await run;
      });
    } finally { await stub.close(); }
  }
});

test('OpenCode pushes context while running without replacing cumulative cost or counting duplicate snapshots', async () => {
  const session: Record<string, unknown> = { id: 'ses_live', tokens: { input: 10_000, output: 0 } };
  const stub = await startServerStub({ existingSession: session });
  const messages: Array<Record<string, unknown>> = [];
  try {
    await withServerEnv(stub.url, async () => {
      const run = opencodeRuntime.run('Hi', { cwd: '/tmp', sessionId: 'ses_live', model: 'test/model' }, createWriter(messages), {
        ...runtimeContext,
        getProviderModels: async () => ({ OPTIONS: [{ value: 'test/model', label: 'Test', contextWindow: 1_000 }], DEFAULT: 'test/model' }),
      });
      await stub.waitForPrompt();
      const update = { type: 'message.updated', properties: { sessionID: 'ses_live', info: { id: 'msg-1', role: 'assistant', tokens: { input: 10, output: 5, cache: { read: 2 } } } } };
      stub.pushEvent(update);
      stub.pushEvent(update);
      await new Promise((resolve) => setTimeout(resolve, 30));
      const live = messages.filter((message) => message.text === 'token_budget');
      assert.equal(live.length, 1);
      assert.deepEqual(live[0].tokenBudget, { used: 10_017, contextUsed: 17, total: 1_000, inputTokens: 12, outputTokens: 5, breakdown: { input: 12, output: 5 } });
      assert.equal(messages.some((message) => message.kind === 'complete'), false, 'budget arrives before completion');
      session.tokens = { input: 10_010, output: 5, cache: { read: 2 } };
      emitSuccessfulTurn(stub);
      await run;
      const final = messages.filter((message) => message.text === 'token_budget').at(-1)?.tokenBudget as Record<string, unknown>;
      assert.equal(final.used, 10_017);
      assert.equal(final.contextUsed, 17);
      assert.equal(final.total, 1_000);
    });
  } finally { await stub.close(); }
});

test('opencode runtime skips the prompt part OpenCode echoes back', async () => {
  // The server emits message/part updates for the user's own prompt. They must
  // not stream as assistant text, or the reply starts by repeating the user's
  // message (the duplicate-content bug reported from the phone).
  const stub = await startServerStub();
  const messages: Array<Record<string, unknown>> = [];
  const writer = createWriter(messages);

  try {
    await withServerEnv(stub.url, async () => {
      const runPromise = opencodeRuntime.run('Hi', { cwd: '/tmp' }, writer, runtimeContext);
      await stub.waitForEventStream();
      stub.pushEvent({
        type: 'message.updated',
        properties: {
          sessionID: 'ses_live',
          info: { id: 'msg-user', sessionID: 'ses_live', role: 'user' },
        },
      });
      stub.pushEvent({
        type: 'message.part.updated',
        properties: {
          sessionID: 'ses_live',
          part: {
            id: 'part-user-text',
            sessionID: 'ses_live',
            messageID: 'msg-user',
            type: 'text',
            text: 'Hi',
          },
        },
      });
      emitSuccessfulTurn(stub);
      await runPromise;

      const deltas = messages.filter((message) => message.kind === 'stream_delta');
      assert.equal(deltas.length, 1);
      assert.equal(deltas[0]?.content, 'assistant response');
    });
  } finally {
    await stub.close();
  }
});

test('opencode runtime keeps the text position when a stale empty part update arrives', async () => {
  // Text parts grow, but a trailing empty update must not reset the recorded
  // length; otherwise the next full update re-sends the whole part as a delta.
  const stub = await startServerStub();
  const messages: Array<Record<string, unknown>> = [];
  const writer = createWriter(messages);

  try {
    await withServerEnv(stub.url, async () => {
      const runPromise = opencodeRuntime.run('Hi', { cwd: '/tmp' }, writer, runtimeContext);
      await stub.waitForEventStream();
      const part = {
        id: 'part-text',
        sessionID: 'ses_live',
        messageID: 'msg-1',
        type: 'text',
        text: 'assistant response',
      };
      stub.pushEvent({ type: 'message.part.updated', properties: { sessionID: 'ses_live', part } });
      stub.pushEvent({
        type: 'message.part.updated',
        properties: { sessionID: 'ses_live', part: { ...part, text: '' } },
      });
      stub.pushEvent({ type: 'message.part.updated', properties: { sessionID: 'ses_live', part } });
      stub.pushEvent({
        type: 'message.part.updated',
        properties: {
          sessionID: 'ses_live',
          part: { id: 'part-step', sessionID: 'ses_live', messageID: 'msg-1', type: 'step-finish' },
        },
      });
      stub.pushEvent({ type: 'session.idle', properties: { sessionID: 'ses_live' } });
      await runPromise;

      const deltas = messages.filter((message) => message.kind === 'stream_delta');
      assert.equal(deltas.length, 1);
      assert.equal(deltas[0]?.content, 'assistant response');
    });
  } finally {
    await stub.close();
  }
});

test('opencode runtime refuses an instance that is no longer available', async () => {
  const stub = await startServerStub();
  try {
    await withServerEnv(stub.url, async () => {
      await assert.rejects(
        opencodeRuntime.run('Hi', { cwd: '/tmp', openCodeServerId: 'missing' }, createWriter(), runtimeContext),
        /instance is unavailable/,
      );
      assert.equal(stub.requests.length, 0);
    });
  } finally {
    await stub.close();
  }
});

test('stored OpenCode model survives a partial catalog that lost its whole provider', () => {
  // When opencode.ai is unreachable OpenCode still answers /api/model, but only
  // with the built-in `opencode` models. A stored Go model must not be rejected.
  const partial = new Set(['opencode/big-pickle', 'opencode/deepseek-v4.1-flash-free']);
  assert.equal(isStoredOpenCodeModelRejectedByCatalog(partial, 'opencode-go/deepseek-v4.1-flash'), false);
  assert.equal(isStoredOpenCodeModelRejectedByCatalog(partial, 'opencode-go/nemotron-3.5-super-vl-free'), false);
});

test('stored OpenCode model is rejected only when the catalog knows its provider', () => {
  const complete = new Set(['anthropic/claude-opus-5', 'opencode/big-pickle']);
  assert.equal(isStoredOpenCodeModelRejectedByCatalog(complete, 'anthropic/claude-opus-6'), true);
  assert.equal(isStoredOpenCodeModelRejectedByCatalog(complete, 'anthropic/claude-opus-5'), false);
  // An unreadable catalog (null) never rejects; the prompt call reports the real failure.
  assert.equal(isStoredOpenCodeModelRejectedByCatalog(null, 'anthropic/claude-opus-6'), false);
});

test('stored remote-gateway model is never rejected by a possibly partial catalog', () => {
  // The console-config fetch that fills the gateways can keep `opencode-go`
  // while dropping its newest models, so the catalog cannot prove removal.
  const gateway = new Set(['opencode-go/deepseek-v4-pro', 'opencode/big-pickle']);
  assert.equal(isStoredOpenCodeModelRejectedByCatalog(gateway, 'opencode-go/deepseek-v4.1-flash'), false);
  assert.equal(isStoredOpenCodeModelRejectedByCatalog(gateway, 'opencode/claude-opus-5'), false);
});

test('opencode runtime resumes an imported session on its owning server', async () => {
  const stub = await startServerStub({ existingSession: { id: 'ses_imported', directory: '/tmp', permission: [] } });
  try {
    await withServerEnv(stub.url, async () => {
      const runPromise = opencodeRuntime.run('Continue', { cwd: '/tmp', sessionId: 'ses_imported' }, createWriter(), runtimeContext);
      await stub.waitForEventStream();
      emitSuccessfulTurn(stub, 'ses_imported');
      await runPromise;
      assert.ok(stub.requests.some((request) => request.path === '/api/session/ses_imported'));
      assert.ok(stub.requests.some((request) => request.path === '/session/ses_imported/prompt_async'));
    });
  } finally {
    await stub.close();
  }
});

test('opencode runtime creates the session on the server so questions are allowed', async () => {
  const stub = await startServerStub({ createdSessionId: 'ses_stubbed' });
  const messages: Array<Record<string, unknown>> = [];
  const writer = createWriter(messages);

  try {
    await withServerEnv(stub.url, async () => {
      const runPromise = opencodeRuntime.run('Hi', { cwd: '/tmp' }, writer, runtimeContext);
      await stub.waitForEventStream();
      emitSuccessfulTurn(stub, 'ses_stubbed');
      await runPromise;

      const created = messages.find((message) => message.kind === 'session_created');
      assert.equal(created?.newSessionId, 'ses_stubbed');
      assert.equal(writer.sessionId, 'ses_stubbed');
      assert.equal(messages.find((message) => message.kind === 'complete')?.sessionId, 'ses_stubbed');
    });
  } finally {
    await stub.close();
  }
});

test('opencode runtime repairs a resumed session whose question permission is denied', async () => {
  const providerSessionId = 'ses_existing_provider';
  const stub = await startServerStub({
    createdSessionId: providerSessionId,
    existingSession: {
      id: providerSessionId,
      directory: '/tmp',
      permission: [{ permission: 'question', pattern: '*', action: 'deny' }],
    },
  });
  const messages: Array<Record<string, unknown>> = [];
  const writer = createWriter(messages);
  const resumeContext = {
    ...runtimeContext,
    resolveProviderSessionId: () => providerSessionId,
  };

  try {
    await withServerEnv(stub.url, async () => {
      const runPromise = opencodeRuntime.run('Hi', { cwd: '/tmp' }, writer, resumeContext);
      await stub.waitForEventStream();
      emitSuccessfulTurn(stub, providerSessionId);
      await runPromise;

      assert.ok(
        stub.requests.some(
          (request) => request.method === 'PATCH' && request.path === `/session/${providerSessionId}`,
        ),
        `expected a PATCH /session/{id}, saw ${JSON.stringify(stub.requests)}`,
      );
      // A resumed session never emits session_created.
      assert.equal(messages.some((message) => message.kind === 'session_created'), false);
    });
  } finally {
    await stub.close();
  }
});

test('opencode runtime surfaces a server session error and fails the run', async () => {
  const stub = await startServerStub();
  const messages: Array<Record<string, unknown>> = [];
  const writer = createWriter(messages);

  try {
    await withServerEnv(stub.url, async () => {
      const runPromise = opencodeRuntime.run('Hi', { cwd: '/tmp' }, writer, runtimeContext);
      await stub.waitForEventStream();
      stub.pushEvent({
        type: 'session.error',
        properties: { sessionID: 'ses_live', error: { message: 'model unavailable' } },
      });
      await assert.rejects(runPromise, /model unavailable/);

      const complete = messages.find((message) => message.kind === 'complete');
      assert.equal(complete?.exitCode, 1);
    });
  } finally {
    await stub.close();
  }
});

test('opencode runtime explains a certificate error instead of displaying JSON', async () => {
  const stub = await startServerStub();
  const messages: Array<Record<string, unknown>> = [];
  try {
    await withServerEnv(stub.url, async () => {
      const runPromise = opencodeRuntime.run('Hi', { cwd: '/tmp' }, createWriter(messages), runtimeContext);
      await stub.waitForEventStream();
      stub.pushEvent({
        type: 'session.error',
        properties: {
          sessionID: 'ses_live',
          error: { name: 'UnknownError', data: { message: 'self signed certificate' } },
        },
      });
      await assert.rejects(runPromise, /cannot verify its model provider certificate/);
      const error = messages.find((message) => message.kind === 'error');
      assert.match(String(error?.content), /self signed certificate/);
      assert.doesNotMatch(String(error?.content), /"name":/);
    });
  } finally {
    await stub.close();
  }
});

test('opencode runtime abort reports false for an unknown session', async () => {
  assert.equal(await opencodeRuntime.abort('missing-session'), false);
});

test('resolveOpenCodePermissionRuleset maps UI permission modes onto session rulesets', () => {
  const bypass = resolveOpenCodePermissionRuleset('bypassPermissions');
  assert.ok(bypass?.some((rule) => rule.permission === 'edit' && rule.action === 'allow'));
  assert.ok(bypass?.some((rule) => rule.permission === 'bash' && rule.action === 'allow'));

  assert.deepEqual(resolveOpenCodePermissionRuleset('acceptEdits'), [
    { permission: 'edit', pattern: '*', action: 'allow' },
  ]);
  // default and plan leave the user's own config in charge.
  assert.equal(resolveOpenCodePermissionRuleset('plan'), undefined);
  assert.equal(resolveOpenCodePermissionRuleset('default'), undefined);
  assert.equal(resolveOpenCodePermissionRuleset(undefined), undefined);
});

test('resolveOpenCodeDesktopPermissionRuleset maps UI permission modes onto v2 rulesets', () => {
  const bypass = resolveOpenCodeDesktopPermissionRuleset('bypassPermissions');
  assert.ok(bypass?.some((rule) => rule.action === '*' && rule.resource === '*' && rule.effect === 'allow'));
  // The desktop defaults ask for these, so a bypass ruleset must allow them explicitly.
  assert.ok(bypass?.some((rule) => rule.action === 'external_directory' && rule.effect === 'allow'));
  assert.ok(bypass?.some((rule) => rule.action === 'read' && rule.resource === '*.env' && rule.effect === 'allow'));

  assert.deepEqual(resolveOpenCodeDesktopPermissionRuleset('acceptEdits'), [
    { action: 'edit', resource: '*', effect: 'allow' },
  ]);
  assert.equal(resolveOpenCodeDesktopPermissionRuleset('plan'), undefined);
  assert.equal(resolveOpenCodeDesktopPermissionRuleset('default'), undefined);
  assert.equal(resolveOpenCodeDesktopPermissionRuleset(undefined), undefined);
});

test('isOpenCodeQuestionAllowed reads the last matching question rule', () => {
  assert.equal(isOpenCodeQuestionAllowed(undefined), true);
  assert.equal(isOpenCodeQuestionAllowed([]), true);
  assert.equal(
    isOpenCodeQuestionAllowed([{ permission: 'question', pattern: '*', action: 'deny' }]),
    false,
  );
  assert.equal(
    isOpenCodeQuestionAllowed([
      { permission: 'question', pattern: '*', action: 'deny' },
      { permission: 'edit', pattern: '*', action: 'allow' },
      { permission: 'question', pattern: '*', action: 'allow' },
    ]),
    true,
  );
  assert.equal(
    isOpenCodeQuestionAllowed([
      { permission: 'question', pattern: '*', action: 'allow' },
      { permission: 'question', pattern: '*', action: 'deny' },
    ]),
    false,
  );
});

test('OpenCode SDK sends validated image bytes as native file parts and retains history references', async () => {
  const root = getGlobalImageAssetsDir();
  await mkdir(root, { recursive: true });
  const asset = path.join(root, `opencode-vision-${randomUUID()}.png`);
  await writeFile(asset, 'image-bytes');
  const stub = await startServerStub({ imageCapability: true });
  try {
    await withServerEnv(stub.url, async () => {
      const run = opencodeRuntime.run('查看截图', { cwd: '/tmp', model: 'test/vision', images: [{ path: asset, name: '截图.png', mimeType: 'image/png' }] }, createWriter(), runtimeContext);
      await stub.waitForPrompt();
      const prompt = stub.requests.find((request) => request.path.endsWith('/prompt_async'))?.body;
      const parts = prompt?.parts as Array<Record<string, unknown>>;
      assert.deepEqual(parts.find((part) => part.type === 'file'), { type: 'file', mime: 'image/png', filename: '截图.png', url: `data:image/png;base64,${Buffer.from('image-bytes').toString('base64')}` });
      assert.match(String(parts.find((part) => part.type === 'text')?.text), /<images_input>/);
      emitSuccessfulTurn(stub);
      await run;
    });
  } finally { await stub.close(); await rm(asset, { force: true }); }
});

test('OpenCode falls back to prompt-local image paths for non-vision models', async () => {
  const root = getGlobalImageAssetsDir();
  await mkdir(root, { recursive: true });
  const asset = path.join(root, `opencode-no-vision-${randomUUID()}.png`);
  await writeFile(asset, 'image-bytes');
  const stub = await startServerStub({ imageCapability: false });
  try {
    await withServerEnv(stub.url, async () => {
      const run = opencodeRuntime.run('看图', {
        cwd: '/tmp',
        model: 'test/vision',
        images: [{ path: asset, name: '截图.png', mimeType: 'image/png' }],
      }, createWriter(), runtimeContext);
      await stub.waitForPrompt();
      const prompt = stub.requests.find((request) => request.path.endsWith('/prompt_async'))?.body;
      const parts = prompt?.parts as Array<Record<string, unknown>>;
      assert.equal(parts.some((part) => part.type === 'file'), false);
      const promptText = String(parts.find((part) => part.type === 'text')?.text);
      assert.match(promptText, /<images_input>/);
      assert.ok(promptText.includes(asset));
      emitSuccessfulTurn(stub);
      await run;

      await assert.rejects(
        opencodeRuntime.run('拒绝读取', { cwd: '/tmp', model: 'test/vision', images: [{ path: '/etc/passwd', mimeType: 'image/png' }] }, createWriter(), runtimeContext),
        /不在允许/,
      );
    });
  } finally { await stub.close(); await rm(asset, { force: true }); }
});

test('OpenCode image delivery uses prompts for desktop services and native bytes otherwise', () => {
  const desktop = { id: 'service:test', url: 'http://127.0.0.1:1', headers: {} };
  const cli = { id: 'configured', url: 'http://127.0.0.1:1', headers: {} };
  assert.equal(resolveOpenCodeImageDelivery(desktop, true), 'path');
  assert.equal(resolveOpenCodeImageDelivery(cli, false), 'path');
  assert.equal(resolveOpenCodeImageDelivery(cli, true), 'native');
  assert.equal(resolveOpenCodeImageDelivery(cli, true, 'path'), 'path');
});

test('opencode runtime emits exactly one terminal completion when the server repeats terminal events', async () => {
  const stub = await startServerStub();
  const messages: Array<Record<string, unknown>> = [];
  try {
    await withServerEnv(stub.url, async () => {
      const runPromise = opencodeRuntime.run('Hi', { cwd: '/tmp' }, createWriter(messages), runtimeContext);
      await stub.waitForEventStream();
      // The first terminal event settles the turn; a repeated idle and a late
      // error must not add a second completion or turn the success into a failure.
      stub.pushEvent({ type: 'session.idle', properties: { sessionID: 'ses_live' } });
      stub.pushEvent({ type: 'session.idle', properties: { sessionID: 'ses_live' } });
      stub.pushEvent({ type: 'session.error', properties: { sessionID: 'ses_live', error: { message: 'late failure' } } });
      await runPromise;

      const completes = messages.filter((message) => message.kind === 'complete');
      assert.equal(completes.length, 1);
      assert.equal(completes[0]?.exitCode, 0);
      assert.equal(messages.some((message) => message.kind === 'error'), false);
    });
  } finally {
    await stub.close();
  }
});

test('opencode runtime reports one failed terminal completion when the server repeats an error', async () => {
  const stub = await startServerStub();
  const messages: Array<Record<string, unknown>> = [];
  try {
    await withServerEnv(stub.url, async () => {
      const runPromise = opencodeRuntime.run('Hi', { cwd: '/tmp' }, createWriter(messages), runtimeContext);
      await stub.waitForEventStream();
      stub.pushEvent({ type: 'session.error', properties: { sessionID: 'ses_live', error: { message: 'model unavailable' } } });
      stub.pushEvent({ type: 'session.error', properties: { sessionID: 'ses_live', error: { message: 'model unavailable' } } });
      await assert.rejects(runPromise, /model unavailable/);

      const completes = messages.filter((message) => message.kind === 'complete');
      assert.equal(completes.length, 1);
      assert.equal(completes[0]?.exitCode, 1);
      assert.equal(messages.filter((message) => message.kind === 'error').length, 1);
    });
  } finally {
    await stub.close();
  }
});

test('steering an untracked OpenCode session posts to the native prompt endpoint', async () => {
  const stub = await startServerStub({ existingSession: { id: 'ses_steer', directory: '/tmp', permission: [] } });
  try {
    await withServerEnv(stub.url, async () => {
      await withIsolatedDatabase(async () => {
        sessionsDb.createAppSession('ses_steer', 'opencode', '/tmp');
        sessionsDb.assignProviderSessionId('ses_steer', 'ses_steer');

        const steered = await opencodeRuntime.steer?.('ses_steer', '先检查现有状态');

        assert.equal(steered, true);
        const prompt = stub.requests.find((request) => request.method === 'POST' && request.path.endsWith('/prompt_async'));
        assert.ok(prompt, 'steer should submit a prompt');
        const parts = prompt.body?.parts as Array<{ type: string; text: string }>;
        assert.equal(parts[0]?.type, 'text');
        assert.equal(parts[0]?.text, '先检查现有状态');
      });
    });
  } finally {
    await stub.close();
  }
});
