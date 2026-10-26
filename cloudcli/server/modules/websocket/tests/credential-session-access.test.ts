import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { closeConnection, initializeDatabase, sessionsDb, userDb } from '@/modules/database/index.js';
import { getProjectsWithSessions } from '@/modules/projects/index.js';
import { credentialProfilesService } from '@/modules/providers/index.js';
import { chatRunRegistry } from '@/modules/websocket/services/chat-run-registry.service.js';
import { handleChatConnection } from '@/modules/websocket/services/chat-websocket.service.js';
import { broadcastSessionUpsertedBatch } from '@/modules/websocket/services/session-upsert-broadcast.service.js';
import { connectedClients } from '@/modules/websocket/services/websocket-state.service.js';

function socket() {
  const result = new EventEmitter() as EventEmitter & { readyState: number; frames: Array<Record<string, unknown>>; send(data: string): void; userId?: number };
  result.readyState = 1;
  result.frames = [];
  result.send = (data: string) => result.frames.push(JSON.parse(data));
  return result;
}

test('private API sessions are hidden before pagination and cannot be subscribed, aborted, approved or broadcast to another user', async () => {
  const previousPath = process.env.DATABASE_PATH;
  const directory = await mkdtemp(path.join(os.tmpdir(), 'credential-session-access-'));
  closeConnection();
  process.env.DATABASE_PATH = path.join(directory, 'auth.db');
  try {
    await initializeDatabase();
    const owner = Number(userDb.createUser('profile-owner', 'hash').id);
    const other = Number(userDb.createUser('profile-other', 'hash').id);
    const profile = credentialProfilesService.create(owner, { name: 'private', kind: 'openai-compatible', models: ['test-model'], defaultModel: 'test-model', apiKey: 'isolated-test-key' });
    sessionsDb.createAppSession('private-chat', 'opencode', directory, 'Private title', `credential:${profile.credentialId}`);
    sessionsDb.createAppSession('legacy-chat', 'claude', directory, 'Legacy title');
    const ownerPage = (await getProjectsWithSessions({ skipSynchronization: true, userId: owner, sessionsLimit: 1 })).find((project) => project.fullPath === directory)!;
    const otherPage = (await getProjectsWithSessions({ skipSynchronization: true, userId: other, sessionsLimit: 1 })).find((project) => project.fullPath === directory)!;
    assert.equal(ownerPage.sessionMeta.total, 2);
    assert.equal(otherPage.sessionMeta.total, 1);
    assert.deepEqual(otherPage.sessions.map((row) => row.id), ['legacy-chat']);
    assert.equal(otherPage.sessionMeta.hasMore, false);

    const ownerSocket = socket();
    const otherSocket = socket();
    ownerSocket.userId = owner;
    let aborts = 0;
    let approvals = 0;
    const runtime = {
      hasRuntime: () => true,
      run: async () => {},
      abort: async () => { aborts += 1; return true; },
      getPendingApprovalsForSession: (id: string) => id === 'private-chat' ? [{ requestId: 'private-approval' }] : [],
      resolveToolApproval: () => { approvals += 1; },
    };
    connectedClients.add(ownerSocket);
    handleChatConnection(otherSocket as never, { user: { id: other } } as never, { runtime });
    await broadcastSessionUpsertedBatch(['private-chat', 'legacy-chat']);
    assert.equal(ownerSocket.frames.length, 2);
    assert.deepEqual(otherSocket.frames.map((frame) => frame.sessionId), ['legacy-chat']);
    otherSocket.frames = [];
    for (const frame of [
      { type: 'chat.subscribe', sessions: [{ sessionId: 'private-chat' }] },
      { type: 'chat.abort', sessionId: 'private-chat' },
      { type: 'chat.permission-response', requestId: 'private-approval', allow: true },
    ]) otherSocket.emit('message', JSON.stringify(frame));
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(aborts, 0);
    assert.equal(approvals, 0);
    assert.equal(otherSocket.frames.length, 3);
    assert.ok(otherSocket.frames.every((frame) => frame.kind === 'protocol_error' && frame.code === 'SESSION_ACCESS_DENIED'));
  } finally {
    connectedClients.clear();
    chatRunRegistry.clearAll();
    closeConnection();
    if (previousPath === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = previousPath;
    await rm(directory, { recursive: true, force: true });
  }
});
