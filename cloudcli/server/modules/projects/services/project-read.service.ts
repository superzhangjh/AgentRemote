import { projectsDb, sessionsDb } from '@/modules/database/index.js';
import { sessionReadService } from '@/modules/providers/index.js';
import { AppError } from '@/shared/utils.js';

/**
 * Marks every active session in one project read for the caller.
 *
 * The sidebar only pages sessions in, so the project's full session set is
 * resolved here instead of from whatever rows the client has loaded. Archived
 * sessions are excluded, matching the project list the action appears in.
 *
 * Used by the Projects routes for the sidebar's project-wide "mark all read"
 * action.
 */
export function markProjectSessionsRead(projectId: string, userId: number): string[] {
  const project = projectsDb.getProjectById(projectId);
  if (!project) {
    throw new AppError(`Unknown projectId: ${projectId}`, {
      code: 'PROJECT_NOT_FOUND',
      statusCode: 404,
    });
  }

  const sessionIds = sessionsDb
    .getSessionsByProjectPath(project.project_path)
    .map((session) => session.session_id);

  sessionReadService.markSessionsRead(userId, sessionIds);
  return sessionIds;
}
