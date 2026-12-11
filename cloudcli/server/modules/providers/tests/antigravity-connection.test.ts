import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { discoverAntigravityConnection, invalidateAntigravityConnectionCache } from '@/modules/providers/list/antigravity/antigravity-client.js';

test('connection discovery reads the live daemon registry and retains legacy discovery', { skip: process.platform !== 'darwin' }, async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'antigravity-connection-'));
  const daemon = path.join(directory, '.gemini', 'antigravity', 'daemon');
  await mkdir(daemon, { recursive: true });
  const server = createServer((_req, res) => {
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ status: 'ok' }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const port = address.port;
  const oldPath = process.env.PATH;
  const oldAddress = process.env.ANTIGRAVITY_LS_ADDRESS;
  const oldToken = process.env.ANTIGRAVITY_CSRF_TOKEN;
  t.mock.method(os, 'homedir', () => directory);
  process.env.PATH = `${directory}:${oldPath}`;
  delete process.env.ANTIGRAVITY_LS_ADDRESS;
  delete process.env.ANTIGRAVITY_CSRF_TOKEN;
  t.after(async () => {
    if (oldPath === undefined) delete process.env.PATH; else process.env.PATH = oldPath;
    if (oldAddress === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS; else process.env.ANTIGRAVITY_LS_ADDRESS = oldAddress;
    if (oldToken === undefined) delete process.env.ANTIGRAVITY_CSRF_TOKEN; else process.env.ANTIGRAVITY_CSRF_TOKEN = oldToken;
    invalidateAntigravityConnectionCache();
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    await rm(directory, { recursive: true, force: true });
  });
  async function executable(name: string, output: string) {
    const file = path.join(directory, name);
    await writeFile(file, `#!/bin/sh\nprintf '%s\\n' '${output}'\n`);
    await chmod(file, 0o755);
  }
  await executable('ps', `${process.pid} /Applications/Antigravity.app/Contents/Resources/bin/language_server --standalone`);
  await writeFile(path.join(daemon, 'hub_1.json'), '{');
  await writeFile(path.join(daemon, 'hub_2.json'), JSON.stringify({ pid: process.pid + 1, httpPort: port, csrfToken: 'stale' }));
  const recordPath = path.join(daemon, `hub_${port}.json`);
  await writeFile(recordPath, JSON.stringify({ pid: process.pid, httpPort: port, csrfToken: 'registry-token' }));
  invalidateAntigravityConnectionCache();
  assert.deepEqual(await discoverAntigravityConnection(), { address: `127.0.0.1:${port}`, pid: process.pid, csrfToken: 'registry-token' });

  await rm(recordPath);
  invalidateAntigravityConnectionCache();
  assert.equal(await discoverAntigravityConnection(), null);

  await executable('ps', `${process.pid} /Applications/Antigravity.app/Contents/Resources/bin/language_server --standalone --csrf_token legacy-token`);
  await executable('lsof', `language_server ${process.pid} TCP 127.0.0.1:${port} (LISTEN)`);
  invalidateAntigravityConnectionCache();
  assert.deepEqual(await discoverAntigravityConnection(), { address: `127.0.0.1:${port}`, pid: process.pid, csrfToken: 'legacy-token' });
});
