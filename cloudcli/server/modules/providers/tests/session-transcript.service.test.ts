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

test('native v2 completion requires the latest idle success after this attempt started', async () => {
  await withTempDataHome(async () => {
    const directory = path.join(process.env.XDG_DATA_HOME!, 'opencode');
    await mkdir(directory, { recursive: true });
    const { default: Database } = await import('better-sqlite3');
    const db = new Database(path.join(directory, 'opencode.db'));
    db.exec('CREATE TABLE session_message (id text, session_id text, seq integer, type text, data text)');
    const insert = db.prepare('INSERT INTO session_message VALUES (?, ?, ?, ?, ?)');
    const candidate = { sessionId: 'app-worker', provider: 'opencode', providerSessionId: 'native-worker', jsonlPath: null };
    insert.run('assistant', 'native-worker', 1, 'assistant', JSON.stringify({ finish: 'stop', time: { completed: 2000 } }));
    assert.equal(await sessionTranscriptService.hasSuccessfulTurn(candidate, 1000), false, 'text alone cannot prove the turn settled');
    insert.run('idle', 'native-worker', 2, 'idle', JSON.stringify({ outcome: 'succeeded', time: { created: 2001 } }));
    assert.equal(await sessionTranscriptService.hasSuccessfulTurn(candidate, 1000), true);
    assert.equal(await sessionTranscriptService.hasSuccessfulTurn(candidate, 3000), false, 'an old success cannot finish a newer attempt');
    db.prepare('UPDATE session_message SET data = ? WHERE id = ?').run(JSON.stringify({ outcome: 'failed', time: { created: 2001 } }), 'idle');
    assert.equal(await sessionTranscriptService.hasSuccessfulTurn(candidate, 1000), false);
    db.prepare('UPDATE session_message SET data = ? WHERE id = ?').run(JSON.stringify({ outcome: 'succeeded', time: { created: 2001 } }), 'idle');
    insert.run('user', 'native-worker', 3, 'user', JSON.stringify({ text: 'new turn', time: { created: 2002 } }));
    assert.equal(await sessionTranscriptService.hasSuccessfulTurn(candidate, 1000), false, 'a later turn supersedes the old success');
    assert.equal(await sessionTranscriptService.hasSuccessfulTurn({ ...candidate, provider: 'codex' }, 1000), false);
    db.close();
  });
});

test('legacy native completion rejects tool steps, errors and unavailable stores', async () => {
  await withTempDataHome(async () => {
    const directory = path.join(process.env.XDG_DATA_HOME!, 'opencode');
    await mkdir(directory, { recursive: true });
    const { default: Database } = await import('better-sqlite3');
    const db = new Database(path.join(directory, 'opencode.db'));
    db.exec('CREATE TABLE message (id text, session_id text, time_created integer, data text)');
    const insert = db.prepare('INSERT INTO message VALUES (?, ?, ?, ?)');
    const candidate = { sessionId: 'app-worker', provider: 'opencode', providerSessionId: 'native-worker', jsonlPath: null };
    insert.run('final', 'native-worker', 1500, JSON.stringify({ role: 'assistant', finish: 'stop', time: { completed: 2000 } }));
    assert.equal(await sessionTranscriptService.hasSuccessfulTurn(candidate, 1000), true);
    assert.equal(await sessionTranscriptService.hasSuccessfulTurn(candidate, 3000), false);
    db.prepare('UPDATE message SET data = ?').run(JSON.stringify({ role: 'assistant', finish: 'tool-calls', time: { completed: 2000 } }));
    assert.equal(await sessionTranscriptService.hasSuccessfulTurn(candidate, 1000), false);
    db.prepare('UPDATE message SET data = ?').run(JSON.stringify({ role: 'assistant', finish: 'stop', error: { message: 'failed' }, time: { completed: 2000 } }));
    assert.equal(await sessionTranscriptService.hasSuccessfulTurn(candidate, 1000), false);
    assert.equal(await sessionTranscriptService.hasSuccessfulTurn({ ...candidate, providerSessionId: 'missing' }, 1000), false);
    db.close();
  });
});
