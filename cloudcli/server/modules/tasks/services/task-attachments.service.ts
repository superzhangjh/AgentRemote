import { lstatSync, realpathSync } from 'node:fs';
import path from 'node:path';

import { tasksDb } from '@/modules/database/index.js';
import { getGlobalImageAssetsDir, normalizeAttachmentDescriptors } from '@/shared/image-attachments.js';
import type { ChatAttachmentDescriptor } from '@/shared/image-attachments.js';
import { AppError } from '@/shared/utils.js';

/** Tasks routes and executors accept only existing direct uploads, never arbitrary filesystem paths. */
export function validateTaskAttachments(value: unknown): ChatAttachmentDescriptor[] {
  if (value === undefined) return [];
  const descriptors = normalizeAttachmentDescriptors(value);
  if (!Array.isArray(value) || value.length > 10 || descriptors.length !== value.length) throw new AppError('附件格式无效，每条消息最多 10 个附件。', { code: 'INVALID_TASK_ATTACHMENTS', statusCode: 400 });
  if (!descriptors.length) return [];
  const root = path.resolve(getGlobalImageAssetsDir());
  let canonicalRoot: string;
  try { canonicalRoot = realpathSync(root); } catch { throw new AppError('附件不存在，请重新上传。', { code: 'INVALID_TASK_ATTACHMENTS', statusCode: 400 }); }
  return descriptors.map((descriptor) => {
    const resolved = path.resolve(root, descriptor.path);
    try {
      const info = lstatSync(resolved);
      if (path.dirname(resolved) !== root || !info.isFile() || info.size > 10 * 1024 * 1024 || path.dirname(realpathSync(resolved)) !== canonicalRoot || descriptor.path.includes('\0')) throw new Error('Invalid upload');
    } catch { throw new AppError('附件不存在或不是有效上传，请重新选择。', { code: 'INVALID_TASK_ATTACHMENTS', statusCode: 400 }); }
    return { ...descriptor, path: resolved, ...(descriptor.name ? { name: descriptor.name.slice(0, 255) } : {}), ...(descriptor.mimeType ? { mimeType: descriptor.mimeType.slice(0, 100) } : {}) };
  }).filter((descriptor, index, all) => all.findIndex((entry) => entry.path === descriptor.path) === index);
}

/** Scheduler and handoff turns restore persisted uploads after planning, retry, or provider switches. */
export function readTaskAttachments(taskId: string, workItemId?: string, includeMessages = false): ChatAttachmentDescriptor[] {
  const attachments = tasksDb.listEvents(taskId).flatMap((event) => {
    if (event.type !== 'task_created' && !(includeMessages && event.type === 'user_message') && !(workItemId && ['work_item_retried', 'work_item_attachments'].includes(event.type) && event.work_item_id === workItemId)) return [];
    const payload = JSON.parse(event.payload) as { attachments?: unknown };
    return validateTaskAttachments(payload.attachments);
  });
  return attachments.filter((descriptor, index, all) => all.findIndex((entry) => entry.path === descriptor.path) === index);
}
