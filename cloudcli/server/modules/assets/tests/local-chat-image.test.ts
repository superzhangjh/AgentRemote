import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, symlink, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { projectsDb, tasksDb, workItemsDb } from '@/modules/database/index.js';
import { openLocalChatImage } from '@/modules/assets/services/image-assets.service.js';

test('local images stay within real approved directories, including symlink checks', async () => {
  const temp = await mkdtemp(path.join(os.tmpdir(), 'chat-image-'));
  const root = path.join(temp, 'images');
  await mkdir(root);
  try {
    await writeFile(path.join(root, 'design.png'), 'image');
    const asset = await openLocalChatImage(path.join(root, 'design.png'), [root]);
    assert.equal(asset.status, 'found');
    if (asset.status === 'found') asset.stream.destroy();
    await writeFile(path.join(temp, 'outside.png'), 'private');
    await symlink(path.join(temp, 'outside.png'), path.join(root, 'escape.png'));
    assert.equal((await openLocalChatImage(path.join(root, 'escape.png'), [root])).status, 'invalid');
    await writeFile(path.join(root, 'secret.txt'), 'private');
    assert.equal((await openLocalChatImage(path.join(root, 'secret.txt'), [root])).status, 'invalid');
    assert.equal((await openLocalChatImage('../design.png', [root])).status, 'invalid');
    assert.equal((await openLocalChatImage(path.join(root, 'missing.png'), [root])).status, 'missing');
  } finally { await rm(temp, { recursive: true, force: true }); }
});


test('owned archived task worktrees remain viewable without exposing other users', async (t) => {  const temp = await mkdtemp(path.join(os.tmpdir(), 'task-image-'));
  const owned = path.join(temp, 'owned');
  const other = path.join(temp, 'other');
  await mkdir(owned); await mkdir(other);
  t.mock.method(projectsDb, 'getProjectPaths', () => []);
  t.mock.method(tasksDb, 'listTasks', (options: { userId?: number; status?: string }) => {
    assert.equal(options.status, 'all');
    return [{ task_id: options.userId === 1 ? 'owned' : 'other', project_path: temp + '/project' }];
  });
  t.mock.method(workItemsDb, 'listWorkItems', (id: string) => [{ worktree_path: id === 'owned' ? owned : other }]);
  try {
    await writeFile(path.join(owned, 'delivery.png'), 'image');
    await writeFile(path.join(other, 'delivery.png'), 'image');
    const asset = await openLocalChatImage(path.join(owned, 'delivery.png'), undefined, 1);
    assert.equal(asset.status, 'found');
    if (asset.status === 'found') asset.stream.destroy();
    assert.equal((await openLocalChatImage(path.join(other, 'delivery.png'), undefined, 1)).status, 'invalid');
  } finally { await rm(temp, { recursive: true, force: true }); }
});


test('chat preview can opt into temp and home-relative files without widening office roots', async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), 'chat-user-image-'));
  const image = path.join(temp, 'screenshot.png');
  await writeFile(image, 'image');
  t.mock.method(projectsDb, 'getProjectPaths', () => []);
  t.mock.method(tasksDb, 'listTasks', () => []);
  try {
    // Office lookups keep the narrow worktree roots.
    assert.equal((await openLocalChatImage(image, undefined, 1)).status, 'invalid');
    const preview = await openLocalChatImage(image, undefined, 1, { includeUserFiles: true });
    assert.equal(preview.status, 'found');
    if (preview.status === 'found') preview.stream.destroy();
    // A home-relative path is expanded before the containment check.
    assert.equal((await openLocalChatImage('~/missing-preview.png', undefined, 1, { includeUserFiles: true })).status, 'missing');
  } finally { await rm(temp, { recursive: true, force: true }); }
});

