import { providerRuntimeService } from '@/modules/providers/index.js';
import { createTasksRouter } from '@/modules/tasks/tasks.routes.js';
import { tasksService } from '@/modules/tasks/tasks.service.js';
import { workItemsService } from '@/modules/tasks/work-items.module.js';

/**
 * Tasks router mounted by the server entrypoint at `/api/tasks`.
 *
 * The composition root combines the task application service, the work-item
 * scheduler, and the provider runtime a switch or worker needs to dispatch, so
 * route and service files never resolve any one of them themselves.
 */
export const tasksRoutes = createTasksRouter({
  service: tasksService,
  workItems: workItemsService,
  runtime: providerRuntimeService,
});

let maintenanceTimer: ReturnType<typeof setInterval> | null = null;

/** Server startup calls this after recovery; tasks keep durable queues and monitor managed workers. */
export function initializeTaskMaintenance(): void {
  if (maintenanceTimer) return;
  let running = false;
  const tick = () => {
    if (running) return;
    running = true;
    void workItemsService.checkStalledWorkers()
      .then(() => tasksService.autoRecoverFailedTasks(providerRuntimeService))
      .then(() => tasksService.dispatchQueuedMessages(providerRuntimeService))
      .catch((error: unknown) => console.error('[Tasks] Maintenance failed', error))
      .finally(() => { running = false; });
  };
  maintenanceTimer = setInterval(tick, 5000);
  maintenanceTimer.unref?.();
  tick();
}
