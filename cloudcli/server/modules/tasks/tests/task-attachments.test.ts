import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';

import { validateTaskAttachments } from '@/modules/tasks/services/task-attachments.service.js';
import { getGlobalImageAssetsDir } from '@/shared/image-attachments.js';
import { AppError } from '@/shared/utils.js';

test('task attachments accept real uploads and reject traversal, missing files, directories, symlinks and malformed lists', async () => {
  const root = getGlobalImageAssetsDir();
  await mkdir(root, { recursive: true });
  const asset = path.join(root, `attachment-test-${randomUUID()}.png`);
  const link = `${asset}.link`;
  await writeFile(asset, 'image fixture');
  await symlink(asset, link);
  const invalid = (value: unknown) => assert.throws(() => validateTaskAttachments(value), (error) => error instanceof AppError && error.code === 'INVALID_TASK_ATTACHMENTS');
  try {
    assert.deepEqual(validateTaskAttachments([{ path: asset, name: '截图.png', mimeType: 'image/png' }]), [{ path: asset, name: '截图.png', mimeType: 'image/png' }]);
    assert.deepEqual(validateTaskAttachments(undefined), []);
    assert.equal(validateTaskAttachments([{ path: path.basename(asset) }, { path: asset }]).length, 1);
    invalid([{ path: '/etc/passwd' }]);
    invalid([{ path: '../outside.txt' }]);
    invalid([{ path: root }]);
    invalid([{ path: `${asset}.missing` }]);
    invalid([{ path: link }]);
    invalid([{}]);
    invalid(null);
    invalid(Array.from({ length: 11 }, () => ({ path: asset })));
  } finally { await rm(link, { force: true }); await rm(asset, { force: true }); }
});
