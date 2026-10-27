export { sessionSynchronizerService } from './services/session-synchronizer.service.js';
export { providerSkillsService } from './services/skills.service.js';
export { providerMcpService } from './services/mcp.service.js';
export { providerRuntimeService } from './services/provider-runtime.service.js';

// providerModelsService: used by Commands to list models and resolve the active session model.
export { providerModelsService } from './services/provider-models.service.js';

// sessionsService: used by the websocket module's chat gateway to resolve an
// edited message's resume point, which only the providers module can read.
export { sessionsService } from './services/sessions.service.js';

// sessionReadService: used by the Projects payload and the session routes to
// persist per-user read markers and expose the sidebar's unread state.
export { sessionReadService } from './services/session-read.service.js';

// sessionTranscriptService: Projects flags unavailable history; Tasks reconciles
// confirmed native successes at startup without replaying worker turns.
export { sessionTranscriptService } from './services/session-transcript.service.js';

// providerTokenUsageService: used by the Tasks work-item scheduler to attribute
// token usage to each delegated run and report per-task cost.
export { providerTokenUsageService } from './services/provider-token-usage.service.js';

// providerCapabilitiesService: used by the websocket gateway to tell each
// runtime whether attachments travel as native content or prompt-local paths,
// and by the providers routes to expose the same matrix to the frontend.
export { providerCapabilitiesService } from './services/provider-capabilities.service.js';
// providerCredentialsService: used by the server entrypoint to apply stored
// provider API keys to the runtime environment at startup.
export { providerCredentialsService } from './services/provider-credentials.service.js';
// credentialProfilesService: Tasks, Projects and WebSocket validate key ownership; Providers routes manage private profiles.
export { credentialProfilesService, resolveCredentialRuntime } from './services/credential-profiles.service.js';
// providerQuotaService: Tasks displays only available host account quota, never substituting it for user API-key quota.
export { providerQuotaService } from './services/provider-quota.service.js';

export { initializeSessionsWatcher } from './services/sessions-watcher.service.js';
export { closeSessionsWatcher } from './services/sessions-watcher.service.js';

// installOpenCodePermissionGateway: used by the server entrypoint to give the
// OpenCode runtime the bridge-backed interactive approval gateway.
export { installOpenCodePermissionGateway } from './list/opencode/opencode-runtime.provider.js';
