import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import express, { type NextFunction, type Request, type Response } from 'express';

import { closeConnection, initializeDatabase, sessionsDb } from '@/modules/database/index.js';
import providerRouter from '@/modules/providers/provider.routes.js';
import { providerQuotaService } from '@/modules/providers/services/provider-quota.service.js';
import { connectedClients } from '@/modules/websocket/index.js';
import { AppError } from '@/shared/utils.js';

class FakeConnection {
  readyState = 1;
  frames: Array<Record<string, unknown>> = [];

  send(data: string): void {
    this.frames.push(JSON.parse(data) as Record<string, unknown>);
  }
}

async function withProviderServer(
  run: (baseUrl: string, workspacePath: string) => Promise<void>,
): Promise<void> {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const tempDirectory = await mkdtemp(path.join(os.tmpdir(), 'provider-routes-'));

  closeConnection();
  process.env.DATABASE_PATH = path.join(tempDirectory, 'auth.db');
  await writeFile(process.env.DATABASE_PATH, '');
  await initializeDatabase();

  const app = express().use(express.json()).use('/api/providers', providerRouter);
  app.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (error instanceof AppError) {
      res.status(error.statusCode).json({
        success: false,
        error: { code: error.code, message: error.message },
      });
      return;
    }
    res.status(500).json({ success: false, error: { code: 'INTERNAL_ERROR' } });
  });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');

  try {
    const address = server.address() as AddressInfo;
    await run(`http://127.0.0.1:${address.port}`, path.join(tempDirectory, 'workspace'));
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    });
    closeConnection();
    if (previousDatabasePath === undefined) {
      delete process.env.DATABASE_PATH;
    } else {
      process.env.DATABASE_PATH = previousDatabasePath;
    }
    await rm(tempDirectory, { recursive: true, force: true });
  }
}

test('session creation route names a CloudCLI session from the initial message', async () => {
  await withProviderServer(async (baseUrl, workspacePath) => {
    const client = new FakeConnection();
    connectedClients.add(client as never);
    try {
      const response = await fetch(`${baseUrl}/api/providers/sessions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          provider: 'codex',
          projectPath: workspacePath,
          initialMessage: 'abcd  efg\nhij klm nop',
        }),
      });
      const payload = await response.json() as {
        data: { sessionId: string; sessionName: string };
      };

      assert.equal(response.status, 201);
      assert.equal(payload.data.sessionName, 'abcd efg hij klm');
      assert.equal(
        sessionsDb.getSessionById(payload.data.sessionId)?.custom_name,
        'abcd efg hij klm',
      );
      const upsert = client.frames[0];
      assert.equal(upsert?.kind, 'session_upserted');
      assert.equal(upsert?.sessionId, payload.data.sessionId);
      assert.equal(upsert?.providerSessionId, null);
      assert.equal(upsert?.provider, 'codex');
      // A content-driven delta carries no `reason`; only a rename labels itself.
      assert.equal('reason' in (upsert ?? {}), false);
      const session = upsert?.session as Record<string, unknown>;
      assert.equal(session.id, payload.data.sessionId);
      assert.equal(session.summary, 'abcd efg hij klm');
      assert.equal(session.messageCount, 0);
      assert.equal(session.lastActivity, sessionsDb.getSessionById(payload.data.sessionId)?.updated_at);
      const project = upsert?.project as Record<string, unknown>;
      assert.equal(typeof project.projectId, 'string');
      assert.equal(project.path, workspacePath);
      assert.equal(project.fullPath, workspacePath);
      assert.equal(project.displayName, path.basename(workspacePath));
      assert.match(String(upsert?.timestamp), /^\d{4}-\d{2}-\d{2}T/);
    } finally {
      connectedClients.delete(client as never);
    }
  });
});

test('session rename broadcasts a session_upserted delta to every client', async () => {
  await withProviderServer(async (baseUrl, workspacePath) => {
    sessionsDb.createAppSession('rename-me', 'codex', workspacePath, 'Old title');

    const client = new FakeConnection();
    connectedClients.add(client as never);
    try {
      const response = await fetch(`${baseUrl}/api/providers/sessions/rename-me`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ summary: '  Renamed title  ' }),
      });
      const payload = await response.json() as {
        data: { sessionId: string; summary: string };
      };

      assert.equal(response.status, 200);
      assert.equal(payload.data.sessionId, 'rename-me');
      assert.equal(payload.data.summary, 'Renamed title');
      assert.equal(sessionsDb.getSessionById('rename-me')?.custom_name, 'Renamed title');

      // The client that did not issue the rename still receives the new title,
      // which is what keeps the sidebar in sync across devices.
      const upsert = client.frames[0];
      assert.equal(upsert?.kind, 'session_upserted');
      assert.equal(upsert?.sessionId, 'rename-me');
      assert.equal(upsert?.provider, 'codex');
      // A rename is a title-only change: clients must not flag the row unread.
      assert.equal(upsert?.reason, 'rename');
      const session = upsert?.session as Record<string, unknown>;
      assert.equal(session.id, 'rename-me');
      assert.equal(session.summary, 'Renamed title');
    } finally {
      connectedClients.delete(client as never);
    }
  });
});

test('conversation search streams title matches before transcript results', async () => {
  await withProviderServer(async (baseUrl, workspacePath) => {
    sessionsDb.createAppSession(
      'title-only-session',
      'codex',
      workspacePath,
      'Release planning notes',
    );
    const transcriptPath = path.join(path.dirname(workspacePath), 'codex-search.jsonl');
    await writeFile(transcriptPath, `${JSON.stringify({
      type: 'event_msg',
      timestamp: '2026-08-12T09:00:00.000Z',
      payload: {
        type: 'user_message',
        kind: 'plain',
        message: 'Release planning also appears in this conversation.',
      },
    })}\n`);
    sessionsDb.createSession(
      'transcript-session',
      'codex',
      workspacePath,
      'Unrelated session',
      undefined,
      undefined,
      transcriptPath,
    );

    const response = await fetch(
      `${baseUrl}/api/providers/search/sessions?q=release%20planning&limit=50`,
    );
    const eventStream = await response.text();
    const titleEventIndex = eventStream.indexOf('event: title-results');
    const conversationEventIndex = eventStream.indexOf('event: result');
    const doneEventIndex = eventStream.indexOf('event: done');

    assert.equal(response.status, 200);
    assert.ok(titleEventIndex >= 0);
    assert.ok(conversationEventIndex > titleEventIndex);
    assert.ok(doneEventIndex > titleEventIndex);

    const titleDataLine = eventStream
      .slice(titleEventIndex, conversationEventIndex)
      .split('\n')
      .find((line) => line.startsWith('data: '));
    assert.ok(titleDataLine);

    const titlePayload = JSON.parse(titleDataLine.slice('data: '.length)) as {
      titleResults: Array<{
        sessionId: string;
        sessionTitle: string;
        provider: string;
      }>;
    };
    assert.equal(titlePayload.titleResults.length, 1);
    assert.equal(titlePayload.titleResults[0]?.sessionId, 'title-only-session');
    assert.equal(titlePayload.titleResults[0]?.sessionTitle, 'Release planning notes');
    assert.equal(titlePayload.titleResults[0]?.provider, 'codex');
  });
});

test('reasoning effort is persisted and returned with the active session model', async () => {
  await withProviderServer(async (baseUrl, workspacePath) => {
    sessionsDb.createAppSession('effort-session', 'codex', workspacePath);

    const updateResponse = await fetch(
      `${baseUrl}/api/providers/codex/sessions/effort-session/active-effort`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ effort: 'ultra' }),
      },
    );
    const updatePayload = await updateResponse.json() as {
      data: { effort: string; sessionId: string };
    };

    assert.equal(updateResponse.status, 200);
    assert.equal(updatePayload.data.effort, 'ultra');
    assert.equal(sessionsDb.getSessionById('effort-session')?.effort, 'ultra');

    const readResponse = await fetch(
      `${baseUrl}/api/providers/codex/sessions/effort-session/active-model`,
    );
    const readPayload = await readResponse.json() as {
      data: { effort: string | null; sessionId: string };
    };

    assert.equal(readResponse.status, 200);
    assert.equal(readPayload.data.sessionId, 'effort-session');
    assert.equal(readPayload.data.effort, 'ultra');
  });
});

test('model routes expose immutable defaults and full custom model CRUD', async () => {
  await withProviderServer(async (baseUrl) => {
    const initialResponse = await fetch(`${baseUrl}/api/providers/codex/models`);
    const initialPayload = await initialResponse.json() as {
      data: {
        cache?: unknown;
        models: {
          OPTIONS: Array<{ recordId?: number; value: string; isCustom: boolean }>;
        };
      };
    };
    assert.equal(initialResponse.status, 200);
    assert.equal('cache' in initialPayload.data, false);
    const predefined = initialPayload.data.models.OPTIONS[0];
    assert.equal(predefined.isCustom, false);
    assert.equal(predefined.recordId, undefined);

    const createResponse = await fetch(`${baseUrl}/api/providers/codex/models`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'Gateway GPT', id: 'gateway/gpt' }),
    });
    const createPayload = await createResponse.json() as {
      data: { model: { recordId: number; value: string; label: string; isCustom: boolean } };
    };
    assert.equal(createResponse.status, 201);
    assert.equal(createPayload.data.model.isCustom, true);
    const customRecordId = createPayload.data.model.recordId;

    const updateResponse = await fetch(
      `${baseUrl}/api/providers/codex/models/${customRecordId}`,
      {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'Gateway GPT Updated', id: 'gateway/gpt-v2' }),
      },
    );
    const updatePayload = await updateResponse.json() as {
      data: { model: { value: string; label: string } };
    };
    assert.equal(updateResponse.status, 200);
    assert.equal(updatePayload.data.model.value, 'gateway/gpt-v2');
    assert.equal(updatePayload.data.model.label, 'Gateway GPT Updated');

    const immutableResponse = await fetch(
      `${baseUrl}/api/providers/codex/models/999999`,
      {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'Changed', id: 'changed' }),
      },
    );
    const immutablePayload = await immutableResponse.json() as { error: { code: string } };
    assert.equal(immutableResponse.status, 404);
    assert.equal(immutablePayload.error.code, 'MODEL_NOT_FOUND');

    const deleteResponse = await fetch(
      `${baseUrl}/api/providers/codex/models/${customRecordId}`,
      { method: 'DELETE' },
    );
    const deletePayload = await deleteResponse.json() as {
      data: { models: { OPTIONS: Array<{ recordId: number }> } };
    };
    assert.equal(deleteResponse.status, 200);
    assert.equal(
      deletePayload.data.models.OPTIONS.some((option) => option.recordId === customRecordId),
      false,
    );
  });
});

test('batch session deletion archives by default, force-deletes on request and reports skipped ids', async () => {
  await withProviderServer(async (baseUrl, workspacePath) => {
    sessionsDb.createSession('batch-route-archive', 'claude', workspacePath, 'Archive me');
    sessionsDb.createSession('batch-route-force', 'claude', workspacePath, 'Delete me');

    const archiveResponse = await fetch(`${baseUrl}/api/providers/sessions/batch-delete`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionIds: ['batch-route-archive', 'batch-route-missing'] }),
    });
    const archivePayload = await archiveResponse.json() as {
      data: {
        results: Array<{ sessionId: string; action: string; deletedFromDisk: boolean }>;
        failures: Array<{ sessionId: string; message: string }>;
      };
    };

    assert.equal(archiveResponse.status, 200);
    assert.deepEqual(archivePayload.data.results, [
      { sessionId: 'batch-route-archive', action: 'archived', deletedFromDisk: false },
      { sessionId: 'batch-route-missing', action: 'skipped', deletedFromDisk: false },
    ]);
    assert.deepEqual(archivePayload.data.failures, []);
    assert.equal(sessionsDb.getSessionById('batch-route-archive')?.isArchived, 1);

    const forceResponse = await fetch(`${baseUrl}/api/providers/sessions/batch-delete`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionIds: ['batch-route-force'], force: true }),
    });
    const forcePayload = await forceResponse.json() as {
      data: { results: Array<{ sessionId: string; action: string }> };
    };

    assert.equal(forceResponse.status, 200);
    assert.deepEqual(forcePayload.data.results, [
      { sessionId: 'batch-route-force', action: 'deleted', deletedFromDisk: false },
    ]);
    assert.equal(sessionsDb.getSessionById('batch-route-force'), null);
  });
});

test('batch session deletion rejects an empty or malformed id list', async () => {
  await withProviderServer(async (baseUrl) => {
    const emptyResponse = await fetch(`${baseUrl}/api/providers/sessions/batch-delete`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionIds: [] }),
    });
    const emptyPayload = await emptyResponse.json() as { error: { code: string } };
    assert.equal(emptyResponse.status, 400);
    assert.equal(emptyPayload.error.code, 'INVALID_SESSION_IDS');

    const malformedResponse = await fetch(`${baseUrl}/api/providers/sessions/batch-delete`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionIds: ['valid-id', 'bad id!'] }),
    });
    const malformedPayload = await malformedResponse.json() as { error: { code: string } };
    assert.equal(malformedResponse.status, 400);
    assert.equal(malformedPayload.error.code, 'INVALID_SESSION_ID');
  });
});

test('reset-card route forwards the idempotency key and returns the outcome', async (t) => {
  const consume = t.mock.method(
    providerQuotaService,
    'consumeCodexResetCredit',
    async () => ({ outcome: 'reset' as const }),
  );

  await withProviderServer(async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/providers/quota/codex/reset-credit`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ idempotencyKey: 'attempt-1', creditId: 'card-1' }),
    });
    const payload = await response.json() as { data: { outcome: string } };

    assert.equal(response.status, 200);
    assert.equal(payload.data.outcome, 'reset');
    assert.deepEqual(consume.mock.calls[0].arguments[0], {
      idempotencyKey: 'attempt-1',
      creditId: 'card-1',
    });
  });
});

test('reset-card route rejects a request without an idempotency key', async () => {
  await withProviderServer(async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/providers/quota/codex/reset-credit`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ creditId: 'card-1' }),
    });
    const payload = await response.json() as { error: { code: string } };

    assert.equal(response.status, 400);
    assert.equal(payload.error.code, 'CODEX_RESET_CREDIT_IDEMPOTENCY_KEY_REQUIRED');
  });
});
