import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { sessionTranscriptService } from '@/modules/providers/services/session-transcript.service.js';

/**
 * Runs one case with the OpenCode default data directory pointed at a temp
 * home, so the availability check reads only the databases the case writes.
 */
async function withTempDataHome<T>(run: (dataHome: string) => Promise<T>): Promise<T> {
  const home = await mkdtemp(path.join(os.tmpdir(), 'opencode-transcript-'));
  const originalHomedir = os.homedir;
  const originalDataHome = process.env.XDG_DATA_HOME;
  (os as any).homedir = () => home;
  process.env.XDG_DATA_HOME = path.join(home, '.local', 'share');

  try {
    return await run(home);
  } finally {
    (os as any).homedir = originalHomedir;
    if (originalDataHome === undefined) delete process.env.XDG_DATA_HOME;
    else process.env.XDG_DATA_HOME = originalDataHome;
    await rm(home, { recursive: true, force: true });
  }
}

test('session transcript service flags a file-backed session whose transcript is gone', async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'claude-transcript-'));
  const presentPath = path.join(home, 'present.jsonl');
  await writeFile(presentPath, '{}\n', 'utf8');

  try {
    const missing = await sessionTranscriptService.findMissingTranscripts([
      { sessionId: 'claude-present', provider: 'claude', providerSessionId: 'native-present', jsonlPath: presentPath },
      { sessionId: 'claude-gone', provider: 'claude', providerSessionId: 'native-gone', jsonlPath: path.join(home, 'gone.jsonl') },
      // No native id yet: still pending its first run, never marked.
      { sessionId: 'claude-pending', provider: 'claude', providerSessionId: null, jsonlPath: null },
    ]);

    assert.deepEqual([...missing], ['claude-gone']);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test('session transcript service resolves OpenCode sessions from the SQLite store', async () => {
  await withTempDataHome(async () => {
    const opencodeDirectory = path.join(process.env.XDG_DATA_HOME!, 'opencode');
    await mkdir(opencodeDirectory, { recursive: true });
    const { default: Database } = await import('better-sqlite3');
    const db = new Database(path.join(opencodeDirectory, 'opencode.db'));
    db.exec('CREATE TABLE session_v2 (id text PRIMARY KEY)');
    db.prepare('INSERT INTO session_v2 (id) VALUES (?)').run('opencode-stored');
    db.close();

    const missing = await sessionTranscriptService.findMissingTranscripts([
      { sessionId: 'app-stored', provider: 'opencode', providerSessionId: 'opencode-stored', jsonlPath: null },
      { sessionId: 'app-gone', provider: 'opencode', providerSessionId: 'opencode-gone', jsonlPath: null },
    ]);

    assert.deepEqual([...missing], ['app-gone']);
  });
});
