import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import express, { type NextFunction, type Request, type Response } from 'express';

import { closeConnection, getConnection, initializeDatabase, sessionsDb, userDb } from '@/modules/database/index.js';
import providerRouter from '@/modules/providers/provider.routes.js';
import { AppError } from '@/shared/utils.js';

/**
 * Serves the provider router behind a stub auth middleware so the read route
 * can be exercised without the real token middleware. The middleware assigns
 * the id of the user created for the test.
 */
async function withProviderServer(
  run: (baseUrl: string) => Promise<void>,
): Promise<void> {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const tempDirectory = await mkdtemp(path.join(os.tmpdir(), 'session-read-routes-'));

  closeConnection();
  process.env.DATABASE_PATH = path.join(tempDirectory, 'auth.db');
  await writeFile(process.env.DATABASE_PATH, '');
  await initializeDatabase();
  const user = userDb.createUser('route-reader', 'hash');

  const app = express().use(express.json());
  app.use('/api/providers', (req: Request, _res: Response, next: NextFunction) => {
    (req as Request & { user?: { id: number } }).user = { id: Number(user.id) };
    next();
  }, providerRouter);
  app.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (error instanceof AppError) {
      res.status(error.statusCode).json({ success: false, error: { code: error.code, message: error.message } });
      return;
    }
    res.status(500).json({ success: false, error: { code: 'INTERNAL_ERROR' } });
  });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');

  try {
    const address = server.address() as AddressInfo;
    await run(`http://127.0.0.1:${address.port}`);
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

test('mark-read route stores a read marker for the authenticated user', async () => {
  await withProviderServer(async (baseUrl) => {
    sessionsDb.createAppSession('route-session', 'claude', '/tmp/route-read-project');

    const response = await fetch(`${baseUrl}/api/providers/sessions/route-session/read`, {
      method: 'POST',
    });

    assert.equal(response.status, 200);
    const rows = getConnection()
      .prepare('SELECT session_id FROM session_read_states')
      .all() as Array<{ session_id: string }>;
    assert.deepEqual(rows.map((row) => row.session_id), ['route-session']);
  });
});

test('running-sessions route rides unread sessions along with the activity poll', async () => {
  await withProviderServer(async (baseUrl) => {
    sessionsDb.createAppSession('unread-route-session', 'codex', '/tmp/route-unread-project');

    const response = await fetch(`${baseUrl}/api/providers/sessions/running`);

    assert.equal(response.status, 200);
    const body = (await response.json()) as {
      data: { sessions: unknown[]; unread: Array<{ sessionId: string; provider: string }> };
    };
    assert.deepEqual(body.data.unread, [{ sessionId: 'unread-route-session', provider: 'codex' }]);
  });
});
