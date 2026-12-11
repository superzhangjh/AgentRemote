import type { LLMProvider } from '@/shared/types.js';

/**
 * Static, backend-owned description of what one provider integration supports.
 *
 * The frontend renders its composer UI (permission mode picker, image upload,
 * abort button, ...) purely from this shape, which is what keeps the frontend
 * free of per-provider conditionals. New provider features should be exposed
 * here instead of branching on the provider id in React components.
 */
type ProviderCapabilities = {
  provider: LLMProvider;
  /** Permission modes the provider runtime understands, in cycle order. */
  permissionModes: string[];
  defaultPermissionMode: string;
  /** Whether image attachments can be included in a chat.send, natively or as paths. */
  supportsImages: boolean;
  /**
   * How image attachments reach the runtime. `native` sends image bytes as
   * provider content parts; `path` appends validated local paths to the prompt
   * (see appendImagesInputTag) so the CLI reads them with its own file tools.
   * A runtime may still choose `path` for one turn when its current server or
   * model cannot take bytes.
   */
  imageDelivery: 'native' | 'path';
  /** Whether general file attachments can be included in a chat.send. */
  supportsFiles: boolean;
  /**
   * How non-image attachments reach the runtime. `native` sends file content
   * through a provider API; `path` appends validated local paths to the prompt
   * (see appendFilesInputTag) so the CLI opens them with its own tools.
   */
  fileDelivery: 'native' | 'path';
  /** Whether an in-flight run can be cancelled via chat.abort. */
  supportsAbort: boolean;
  /** Whether interactive tool permission prompts can reach the UI. */
  supportsPermissionRequests: boolean;
  /** Whether the token-usage endpoint has data for this provider. */
  supportsTokenUsage: boolean;
  /** Whether the provider runtime can accept model-level reasoning effort. */
  supportsEffort: boolean;
  /**
   * Whether an already-sent message can be replaced, which requires the
   * provider to re-run a conversation truncated at a chosen point.
   */
  supportsMessageEditing: boolean;
  /**
   * Whether a session's transcript can be branched into an independent one.
   */
  supportsSessionForking: boolean;
};

/**
 * The capability matrix mirrors what each runtime actually implements today:
 * - permission modes match the option sets accepted by each CLI/SDK.
 * - only the Claude SDK integration surfaces interactive permission requests.
 * - Cursor has no token usage endpoint support (its store.db has no usage rows).
 * - image delivery is native where the runtime accepts bytes; Cursor uses
 *   prompt-local paths, and OpenCode can fall back to paths per turn when its
 *   current server or model cannot take image bytes.
 * - general files use prompt-local paths for every current provider; a future
 *   provider with a native file API can declare `fileDelivery: 'native'`.
 */
const PROVIDER_CAPABILITIES: Record<LLMProvider, ProviderCapabilities> = {
  claude: {
    provider: 'claude',
    permissionModes: ['default', 'auto', 'acceptEdits', 'bypassPermissions', 'plan'],
    defaultPermissionMode: 'default',
    supportsImages: true,
    imageDelivery: 'native',
    supportsFiles: true,
    fileDelivery: 'path',
    supportsAbort: true,
    supportsPermissionRequests: true,
    supportsTokenUsage: true,
    supportsEffort: true,
    // `resumeSessionAt` re-runs a conversation truncated at a message, and
    // `forkSession` copies a transcript prefix into a new session file.
    supportsMessageEditing: true,
    supportsSessionForking: true,
  },
  cursor: {
    provider: 'cursor',
    permissionModes: ['default', 'acceptEdits', 'bypassPermissions', 'plan'],
    defaultPermissionMode: 'default',
    supportsImages: true,
    imageDelivery: 'path',
    supportsFiles: true,
    fileDelivery: 'path',
    supportsAbort: true,
    supportsPermissionRequests: false,
    supportsTokenUsage: false,
    supportsEffort: false,
    supportsMessageEditing: false,
    supportsSessionForking: false,
  },
  antigravity: {
    provider: 'antigravity',
    // Antigravity applies its own permission preset (Turbo by default) inside
    // the IDE; the Agent API has no per-run approval mode to forward.
    permissionModes: ['default', 'acceptEdits', 'bypassPermissions', 'plan'],
    defaultPermissionMode: 'default',
    supportsImages: true,
    imageDelivery: 'path',
    supportsFiles: true,
    fileDelivery: 'path',
    supportsAbort: true,
    supportsPermissionRequests: true,
    supportsTokenUsage: true,
    supportsEffort: false,
    supportsMessageEditing: false,
    supportsSessionForking: false,
  },
  gemini: {
    provider: 'gemini',
    // Gemini CLI's headless stream-json mode cannot answer confirmation
    // prompts, so "acceptEdits" (auto_edit) is the practical default; callers
    // that want fully autonomous runs choose bypassPermissions (yolo) and
    // read-only runs choose plan.
    permissionModes: ['acceptEdits', 'bypassPermissions', 'plan'],
    defaultPermissionMode: 'acceptEdits',
    supportsImages: true,
    imageDelivery: 'path',
    supportsFiles: true,
    fileDelivery: 'path',
    supportsAbort: true,
    supportsPermissionRequests: false,
    supportsTokenUsage: true,
    supportsEffort: false,
    supportsMessageEditing: false,
    supportsSessionForking: false,
  },
  geminiweb: {
    provider: 'geminiweb',
    // The web app has no per-tool approval dialogs for its bridge-driven
    // turns; the permission mode is accepted for composer compatibility but
    // does not change behavior.
    permissionModes: ['default'],
    defaultPermissionMode: 'default',
    supportsImages: false,
    imageDelivery: 'path',
    supportsFiles: false,
    fileDelivery: 'path',
    supportsAbort: true,
    supportsPermissionRequests: false,
    supportsTokenUsage: false,
    supportsEffort: false,
    supportsMessageEditing: false,
    supportsSessionForking: false,
  },
  codex: {
    provider: 'codex',
    permissionModes: ['default', 'acceptEdits', 'bypassPermissions'],
    defaultPermissionMode: 'default',
    supportsImages: true,
    imageDelivery: 'native',
    supportsFiles: true,
    fileDelivery: 'path',
    supportsAbort: true,
    supportsPermissionRequests: false,
    supportsTokenUsage: true,
    supportsEffort: true,
    // Not from the Codex SDK, which only starts and resumes threads: both ride
    // the same CLI's `app-server` protocol, whose `thread/fork` copies a
    // thread up to a chosen turn. Editing is that fork plus a new prompt,
    // which is how Codex's own IDE clients do it.
    supportsMessageEditing: true,
    supportsSessionForking: true,
  },
  opencode: {
    provider: 'opencode',
    // Mapped by the runtime onto the shared OpenCode server: the read-only
    // `plan` agent (plan) and session permission rulesets (bypassPermissions,
    // acceptEdits). See resolveOpenCodePermissionRuleset in the OpenCode runtime adapter.
    permissionModes: ['default', 'acceptEdits', 'bypassPermissions', 'plan'],
    defaultPermissionMode: 'default',
    supportsImages: true,
    imageDelivery: 'native',
    supportsFiles: true,
    fileDelivery: 'path',
    supportsAbort: true,
    // The bridge surfaces approvals raised on the shared OpenCode server and
    // posts decisions back through the SDK (see the OpenCode permission gateway).
    supportsPermissionRequests: true,
    supportsTokenUsage: true,
    supportsEffort: true,
    supportsMessageEditing: false,
    supportsSessionForking: false,
  },
  kiro: {
    provider: 'kiro',
    // Kiro has no per-run approval mode: it either trusts tools up front or
    // waits on a prompt headless runs cannot answer. The runtime maps these
    // presets onto `--trust-all-tools` / `--trust-tools`.
    permissionModes: ['acceptEdits', 'bypassPermissions', 'plan'],
    defaultPermissionMode: 'acceptEdits',
    supportsImages: true,
    imageDelivery: 'path',
    supportsFiles: true,
    fileDelivery: 'path',
    supportsAbort: true,
    supportsPermissionRequests: false,
    // `usage_update` ACP events carry per-run token counts.
    supportsTokenUsage: true,
    supportsEffort: true,
    supportsMessageEditing: false,
    supportsSessionForking: false,
  },
};

/**
 * Application service exposing the provider capability matrix.
 */
export const providerCapabilitiesService = {
  getProviderCapabilities(provider: LLMProvider): ProviderCapabilities {
    return PROVIDER_CAPABILITIES[provider];
  },

  listAllProviderCapabilities(): ProviderCapabilities[] {
    return Object.values(PROVIDER_CAPABILITIES);
  },
};
