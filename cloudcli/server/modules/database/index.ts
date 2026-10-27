export { initializeDatabase } from '@/modules/database/init-db.js';
export { closeConnection, getConnection, getDatabasePath } from '@/modules/database/connection.js';
export { apiKeysDb } from '@/modules/database/repositories/api-keys.js';
export { appConfigDb } from '@/modules/database/repositories/app-config.js';
// chatRunsDb: used by the chat run registry to persist the in-flight turn so a
// restart can resume it, and by the startup recovery that reads those rows.
export { chatRunsDb } from '@/modules/database/repositories/chat-runs.db.js';
export type { ChatRunRow } from '@/modules/database/repositories/chat-runs.db.js';
export { credentialsDb } from '@/modules/database/repositories/credentials.js';
// credentialProfilesDb: Providers owns encryption and execution; this repository scopes profile rows to users.
export { credentialProfilesDb } from '@/modules/database/repositories/credential-profiles.db.js';
export { githubTokensDb } from '@/modules/database/repositories/github-tokens.js';
export { notificationChannelEndpointsDb } from '@/modules/database/repositories/notification-channel-endpoints.js';
export { notificationPreferencesDb } from '@/modules/database/repositories/notification-preferences.js';
// providerModelsDb: used by Providers to persist user-managed custom model rows.
export { providerModelsDb } from '@/modules/database/repositories/provider-models.js';
// projectsDb: used by Projects, Worktrees, Git, WebSocket, and notification modules to persist and resolve project records.
export { projectsDb } from '@/modules/database/repositories/projects.db.js';
export { pushSubscriptionsDb } from '@/modules/database/repositories/push-subscriptions.js';
export { scanStateDb } from '@/modules/database/repositories/scan-state.db.js';
// sessionDraftsDb: used by User for drafts and Scheduled Messages for server-owned queued turns.
export { sessionDraftsDb } from '@/modules/database/repositories/session-drafts.db.js';
export type {
  QueuedSessionMessageRecord,
  SessionDraftRecord,
} from '@/modules/database/repositories/session-drafts.db.js';
export { sessionsDb } from '@/modules/database/repositories/sessions.db.js';
// tasksDb: used by the Tasks module to persist task/execution layering, the
// unified timeline, and structured handoffs.
export { tasksDb } from '@/modules/database/repositories/tasks.db.js';
// taskRolesDb: used by Tasks to configure reusable project roles.
export { taskRolesDb } from '@/modules/database/repositories/task-roles.db.js';
export type { TaskRoleRow } from '@/modules/database/repositories/task-roles.db.js';
// taskRoleRequirementsDb: used by Tasks to persist per-agent requirements and resolve the ones that apply to a run.
export { taskRoleRequirementsDb } from '@/modules/database/repositories/task-role-requirements.db.js';
export type { TaskRoleRequirementRow } from '@/modules/database/repositories/task-role-requirements.db.js';
export type {
  TaskEventRow,
  TaskExecutionRow,
  TaskHandoffRow,
  TaskRow,
} from '@/modules/database/repositories/tasks.db.js';
// workItemsDb: used by the Tasks module to persist delegated work items and
// their execution runs for the boss/worker concurrency feature.
export { workItemsDb } from '@/modules/database/repositories/work-items.db.js';
export type {
  WorkItemRow,
  WorkItemRunRow,
} from '@/modules/database/repositories/work-items.db.js';
// workRecordsDb: used by the Tasks and office-memory modules to persist the
// employee work records that back the vault's tag-based 技术手册.
export { workRecordsDb } from '@/modules/database/repositories/work-records.db.js';
export type { WorkRecordRow } from '@/modules/database/repositories/work-records.db.js';
// sessionReadStatesDb: records per-user last-read instants so the Providers
// module can report whether a session finished with unread output, which the
// Projects payload exposes to the sidebar's green dot.
export { sessionReadStatesDb } from '@/modules/database/repositories/session-read-states.db.js';
export { userDb } from '@/modules/database/repositories/users.js';
// userPreferencesDb: used by the User module to persist the settings that used to live in browser localStorage.
export { userPreferencesDb } from '@/modules/database/repositories/user-preferences.db.js';
export { vapidKeysDb } from '@/modules/database/repositories/vapid-keys.js';
export { scheduledMessagesDb } from './repositories/scheduled-messages.db.js';
export type { ScheduledMessageRow, ScheduledMessageStatus } from './repositories/scheduled-messages.db.js';
