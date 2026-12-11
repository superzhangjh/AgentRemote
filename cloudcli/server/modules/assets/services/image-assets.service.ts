import fsSync, { promises as fs } from 'node:fs';
import path from 'node:path';
import os from 'node:os';

import mime from 'mime-types';
import { projectsDb, tasksDb, workItemsDb } from '@/modules/database/index.js';

import { getGlobalImageAssetsDir, toPosixPath } from '@/shared/image-attachments.js';

/**
 * Image mime types accepted for chat attachment uploads. SVG is allowed for
 * storage/preview even though some providers (Claude API) skip it at send time.
 */
const ALLOWED_IMAGE_MIME_TYPES = new Set([
  'image/jpeg',
  'image/png',
  'image/gif',
  'image/webp',
  'image/svg+xml',
]);

// Used only by this service and the assets routes via the barrel file.
type StoredImageAsset = {
  /** Original upload filename, for display. */
  name: string;
  /** Absolute posix-normalized path inside the global assets folder. */
  path: string;
  size: number;
  mimeType: string;
};

// Shape of one multer-stored file; kept local because only this module reads it.
type UploadedImageFile = {
  originalname: string;
  filename: string;
  size: number;
  mimetype: string;
};

type UploadedAttachmentFile = UploadedImageFile;

/** Returns whether one uploaded mime type may be stored as a chat image asset. */
export function isAllowedImageMimeType(mimeType: string): boolean {
  return ALLOWED_IMAGE_MIME_TYPES.has(mimeType);
}

/** Creates the global `~/.cloudcli/assets` folder if needed and returns it. */
export async function ensureImageAssetsDir(): Promise<string> {
  const assetsDir = getGlobalImageAssetsDir();
  await fs.mkdir(assetsDir, { recursive: true });
  return assetsDir;
}

/**
 * Maps multer-stored upload files to the attachment records returned to the
 * chat composer. The absolute path is what providers receive and what session
 * history carries back to the UI.
 */
export function buildStoredImageRecords(files: UploadedImageFile[]): StoredImageAsset[] {
  const assetsDir = getGlobalImageAssetsDir();
  return files.map((file) => ({
    name: file.originalname,
    path: toPosixPath(path.join(assetsDir, file.filename)),
    size: file.size,
    mimeType: file.mimetype,
  }));
}

/**
 * Maps multer-stored files to provider-neutral attachment records for the
 * assets route. The shared storage format intentionally matches image records
 * so one uploaded file can move through queueing and provider dispatch.
 */
export function buildStoredAttachmentRecords(files: UploadedAttachmentFile[]): StoredImageAsset[] {
  return buildStoredImageRecords(files);
}

/**
 * Resolves one asset filename to its absolute path inside the global assets
 * folder, or null when the name is empty, contains path separators/traversal,
 * or would escape the folder. This is the only lookup the serving route uses,
 * so nothing outside `~/.cloudcli/assets` can ever be read through it.
 */
export function resolveImageAssetFile(filename: string): string | null {
  const trimmed = typeof filename === 'string' ? filename.trim() : '';
  if (!trimmed || trimmed.includes('/') || trimmed.includes('\\') || trimmed.includes('..')) {
    return null;
  }

  const assetsDir = path.resolve(getGlobalImageAssetsDir());
  const resolved = path.resolve(assetsDir, trimmed);
  if (!resolved.startsWith(assetsDir + path.sep)) {
    return null;
  }

  return resolved;
}

/**
 * Resolves a general chat attachment for the assets serving route. It shares
 * the image resolver's strict direct-child containment boundary.
 */
export function resolveAttachmentAssetFile(filename: string): string | null {
  return resolveImageAssetFile(filename);
}

/**
 * Opens one stored chat asset for the assets route without exposing arbitrary
 * filesystem reads. The route translates the lookup status and streams the
 * returned direct-child file to the authenticated client.
 */
export async function openStoredAttachmentAsset(filename: string) {
  const resolved = resolveAttachmentAssetFile(filename);
  if (!resolved) {
    return { status: 'invalid' as const };
  }

  try {
    await fs.access(resolved);
  } catch {
    return { status: 'missing' as const };
  }

  return {
    status: 'found' as const,
    contentType: mime.lookup(resolved) || 'application/octet-stream',
    stream: fsSync.createReadStream(resolved),
  };
}

/** Options for local chat image lookups. */
type LocalChatImageOptions = {
  /**
   * Also allow images inside the signed-in user's common folders, OS temp
   * locations and agent data directories. Chat messages written on the Mac
   * routinely reference screenshots from Desktop/Downloads and generated
   * images in temp, which are otherwise outside the office worktree roots.
   * Office task ownership checks keep their narrow roots when this is off.
   */
  includeUserFiles?: boolean;
};

/** Expands a leading `~` so chat can reference files with a home-relative path. */
function expandHomePath(filePath: string): string {
  if (filePath === '~') return os.homedir();
  if (filePath.startsWith('~/')) return path.join(os.homedir(), filePath.slice(2));
  return filePath;
}

/**
 * Folders a desktop user or agent commonly references in chat. The
 * authenticated local-image route is the only consumer; it still validates the
 * real path and image MIME type before streaming anything.
 */
function getUserFileImageRoots(): string[] {
  const home = os.homedir();
  const configuredRoots = (process.env.CLOUDCLI_IMAGE_ROOTS || '')
    .split(path.delimiter)
    .map((entry) => entry.trim())
    .filter(Boolean);
  return [
    path.join(home, 'Desktop'),
    path.join(home, 'Downloads'),
    path.join(home, 'Pictures'),
    path.join(home, 'Documents'),
    path.join(home, 'Movies'),
    os.tmpdir(),
    '/tmp',
    '/private/tmp',
    path.join(home, '.codex'),
    path.join(home, '.claude'),
    path.join(home, '.gemini'),
    path.join(home, '.kiro'),
    path.join(home, '.cursor'),
    path.join(home, '.local', 'share', 'opencode'),
    path.join(home, '.playwright-mcp'),
    ...configuredRoots,
  ];
}

/** Used by assets routes to preview generated and workspace images for remote clients. */
export async function openLocalChatImage(
  filePath: string,
  roots?: string[],
  userId?: number,
  options: LocalChatImageOptions = {},
) {
  const expandedPath = expandHomePath(filePath);
  if (!path.isAbsolute(expandedPath) || expandedPath.includes('\0')) return { status: 'invalid' as const };
  const tasks = roots ? [] : tasksDb.listTasks({ userId, status: 'all' });
  const allowedRoots = roots ?? [
    path.join(process.env.CODEX_HOME || path.join(os.homedir(), '.codex'), 'generated_images'),
    getGlobalImageAssetsDir(),
    ...projectsDb.getProjectPaths().map((project) => project.project_path),
    ...tasks.flatMap((task) => [...(task.project_path ? [task.project_path] : []), ...workItemsDb.listWorkItems(task.task_id).flatMap((item) => item.worktree_path ? [item.worktree_path] : [])]),
    ...(options.includeUserFiles ? getUserFileImageRoots() : []),
  ];
  try {
    const resolved = await fs.realpath(expandedPath);
    const contained = await Promise.all(allowedRoots.map(async (root) => {
      try {
        const relative = path.relative(await fs.realpath(root), resolved);
        return relative !== '' && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
      } catch { return false; }
    }));
    const contentType = mime.lookup(resolved);
    if (!contained.some(Boolean) || !contentType || !ALLOWED_IMAGE_MIME_TYPES.has(contentType)) {
      return { status: 'invalid' as const };
    }
    const stat = await fs.stat(resolved);
    if (!stat.isFile() || stat.size > 30 * 1024 * 1024) return { status: 'invalid' as const };
    return { status: 'found' as const, contentType, stream: fsSync.createReadStream(resolved) };
  } catch { return { status: 'missing' as const }; }
}
