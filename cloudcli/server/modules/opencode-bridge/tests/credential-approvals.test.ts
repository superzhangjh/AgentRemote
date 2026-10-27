import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { closeConnection, getConnection, initializeDatabase, sessionsDb } from '@/modules/database/index.js';
import { handleOpenCodeEvent, startOpenCodeBridge, stopOpenCodeBridge } from '@/modules/opencode-bridge/opencode-bridge.service.js';
import { credentialProfilesService } from '@/modules/providers/index.js';
import { connectedClients } from '@/modules/websocket/index.js';

test('private approval broadcasts reach only the owner and ignore unmapped internal sessions', async () => {
  const previous = process.env.DATABASE_PATH;
  const directory = await mkdtemp(path.join(os.tmpdir(), 'credential-approval-test-'));
  closeConnection();
  process.env.DATABASE_PATH = path.join(directory, 'auth.db');
  await writeFile(process.env.DATABASE_PATH, '');
  await initializeDatabase();
  getConnection().prepare('INSERT INTO users (id, username, password_hash) VALUES (?, ?, ?)').run(1, 'first-user', 'test-hash');
  getConnection().prepare('INSERT INTO users (id, username, password_hash) VALUES (?, ?, ?)').run(2, 'profile-owner', 'test-hash');
  const clients = [
    { userId: 1, readyState: 1, frames: [] as unknown[], send(value: string) { this.frames.push(JSON.parse(value)); } },
    { userId: 2, readyState: 1, frames: [] as unknown[], send(value: string) { this.frames.push(JSON.parse(value)); } },
  ];
  try {
    const profile = credentialProfilesService.create(2, { name: 'Other owner API', kind: 'deepseek', apiKey: 'dummy-approval-key' });
    sessionsDb.createAppSession('approval-private', 'opencode', directory, 'Approval', `credential:${profile.credentialId}`);
    sessionsDb.assignProviderSessionId('approval-private', 'native-private-approval');
    clients.forEach((client) => connectedClients.add(client));
    const server = { config: { id: `credential:${profile.credentialId}`, credentialId: profile.credentialId, credentialOwnerId: 2, url: 'http://127.0.0.1:1', headers: {} }, client: {} };
    handleOpenCodeEvent({ type: 'permission.asked', properties: { id: 'private-permission', sessionID: 'native-private-approval', permission: 'bash', patterns: ['git status'], metadata: { command: 'git status' } } }, server as never);
    assert.equal(clients[0].frames.length, 0);
    assert.ok(clients[1].frames.some((frame) => (frame as { kind?: string }).kind === 'permission_request'));
    const count = clients[1].frames.length;
    handleOpenCodeEvent({ type: 'permission.asked', properties: { id: 'internal-private-permission', sessionID: 'unmapped-subagent-session', permission: 'bash', patterns: ['git status'] } }, server as never);
    assert.equal(clients[1].frames.length, count);
  } finally {
    stopOpenCodeBridge();
    clients.forEach((client) => connectedClients.delete(client));
    closeConnection();
    if (previous === undefined) delete process.env.DATABASE_PATH; else process.env.DATABASE_PATH = previous;
    await rm(directory, { recursive: true, force: true });
  }
});

test('stopping the bridge while its startup snapshot awaits does not dereference a cleared controller', async () => {
  const previousUrl = process.env.OPENCODE_SERVER_URL;
  const previousDisabled = process.env.OPENCODE_BRIDGE_DISABLED;
  const server = http.createServer((_req, res) => { res.setHeader('Content-Type', 'application/json'); res.end('{"data":{}}'); });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  process.env.OPENCODE_SERVER_URL = `http://127.0.0.1:${address.port}`;
  delete process.env.OPENCODE_BRIDGE_DISABLED;
  try {
    const starting = startOpenCodeBridge();
    stopOpenCodeBridge();
    await assert.doesNotReject(starting);
  } finally {
    stopOpenCodeBridge();
    if (previousUrl === undefined) delete process.env.OPENCODE_SERVER_URL; else process.env.OPENCODE_SERVER_URL = previousUrl;
    if (previousDisabled === undefined) delete process.env.OPENCODE_BRIDGE_DISABLED; else process.env.OPENCODE_BRIDGE_DISABLED = previousDisabled;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
