import { providerRuntimeService } from '@/modules/providers/index.js';
import { createWorkItemsService } from '@/modules/tasks/services/work-items.service.js';

/**
 * Production work-item scheduler.
 *
 * The service's default dependencies already read sessions, transcripts, token
 * usage and worktrees; this composition root injects the live provider runtime
 * (dispatch + abort), which is the one capability that must not be stubbed.
 */
export const workItemsService = createWorkItemsService({
  runtime: providerRuntimeService,
  abortSession: (provider, sessionId) => providerRuntimeService.abort(provider, sessionId),
});
