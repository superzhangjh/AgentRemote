import type { TFunction } from 'i18next';
import type { CSSProperties } from 'react';
import type { NavigateFunction } from 'react-router-dom';

//----------------- LLM PROVIDER MODEL CATALOG ------------

/** Identifies which coding-agent CLI backs a session, project selection or model list. */
export type LLMProvider = 'claude' | 'cursor' | 'codex' | 'gemini' | 'antigravity' | 'opencode' | 'kiro' | 'geminiweb';

/** One selectable model in a provider's model menu, including its optional reasoning-effort choices. */
export type ProviderModelOption = {
  value: string;
  label: string;
  description?: string;
  recordId?: number;
  isCustom?: boolean;
  effort?: {
    default?: string;
    values: {
      value: string;
      description?: string;
    }[];
  };
};

/** The full model catalog for one provider: every option plus the value used when the user has not chosen one. */
export type ProviderModelsDefinition = {
  OPTIONS: ProviderModelOption[];
  DEFAULT: string;
};

/** User-supplied fields for creating or editing a custom provider model entry. */
export type CustomProviderModelInput = {
  model: string;
  id: string;
};

/** Mutation callbacks a model menu calls to persist custom provider models. */
export type ProviderModelActions = {
  create(provider: LLMProvider, input: CustomProviderModelInput): Promise<void>;
  update(
    provider: LLMProvider,
    existing: ProviderModelOption,
    input: CustomProviderModelInput,
  ): Promise<void>;
  remove(provider: LLMProvider, existing: ProviderModelOption): Promise<void>;
};

// ---------------------------

//----------------- PROJECTS AND SESSIONS ------------

/** Identifies the workspace pane the user is looking at; plugin panes are namespaced by plugin id. */
export type AppTab = 'chat' | 'files' | 'shell' | 'git' | 'tasks' | 'browser' | `plugin:${string}`;

/** A message queued to be sent to a session at a future time. */
export type ScheduledMessage = {
  id: string;
  sessionId: string;
  content: string;
  options: Record<string, unknown>;
  /** ISO instant, so the schedule does not move when the user changes time zone. */
  scheduledFor: string;
  status: 'pending' | 'sent' | 'failed' | 'cancelled';
  /** Why it did not go, when `status` is `failed`. */
  failureReason: string | null;
  createdAt: string;
};

/** A single conversation inside a project, as returned by the sessions API and rendered in the sidebar and chat. */
export type ProjectSession = {
  id: string;
  title?: string;
  summary?: string;
  name?: string;
  createdAt?: string;
  created_at?: string;
  updated_at?: string;
  lastActivity?: string;
  messageCount?: number;
  provider?: LLMProvider;
  __provider?: LLMProvider;
  // Tags the session with the owning project's DB `projectId` so UI handlers
  // (session switching, sidebar focus, etc.) can match against selectedProject.
  __projectId?: string;
  /**
   * Whether the server has activity newer than this user's read marker, so a
   * cold start can paint the green "finished unread" dot without a live event.
   * Absent on payloads that do not resolve read state.
   */
  hasUnread?: boolean;
  /**
   * Why the most recent run did not succeed. Combined with `hasUnread`, an
   * `error` turns the sidebar's completion dot red instead of green.
   */
  lastRunOutcome?: 'error' | 'interrupted' | null;
  /**
   * Whether the provider transcript is gone, so opening the session shows no
   * history. Drives the sidebar's "history missing" marker; absent on payloads
   * that do not resolve transcript availability.
   */
  transcriptMissing?: boolean;
  [key: string]: unknown;
};

/** Pagination metadata returned alongside a project's session page. */
type ProjectSessionMeta = {
  total?: number;
  hasMore?: boolean;
  [key: string]: unknown;
};

/** Task Master provisioning state for a project, used to decide whether the tasks tab is available. */
type ProjectTaskmasterInfo = {
  hasTaskmaster?: boolean;
  status?: string;
  metadata?: Record<string, unknown>;
  [key: string]: unknown;
};

// After the projectName → projectId migration the backend no longer returns a
// folder-derived `name` string. Projects are now addressed everywhere by the
// DB-assigned `projectId` (primary key in the `projects` table), and the UI
// uses the same identifier for routing, state keys and API calls.
/** A workspace project as the UI knows it: identity, path, star state and its loaded sessions. */
export type Project = {
  projectId: string;
  displayName: string;
  fullPath: string;
  provider?: LLMProvider | null;
  path?: string;
  isStarred?: boolean;
  sessions?: ProjectSession[];
  sessionMeta?: ProjectSessionMeta;
  taskmaster?: ProjectTaskmasterInfo;
  [key: string]: unknown;
};

/** Progress payload streamed while the backend enumerates projects, used to drive the sidebar loading bar. */
export type LoadingProgress = {
  kind?: 'loading_progress';
  phase?: string;
  current: number;
  total: number;
  currentProject?: string;
  [key: string]: unknown;
};

// ---------------------------

//----------------- SESSION PROCESSING STATE ------------

/** What a session that is currently producing a response is doing, as shown by the activity indicator. */
export type SessionActivity = {
  /** Provider-supplied status line; null renders the default activity label. */
  statusText: string | null;
  canInterrupt: boolean;
  /**
   * When this request was first marked as processing (client clock). Drives
   * the elapsed-time display and the stale `chat_subscribed` idle-ack guard.
   */
  startedAt: number;
  /**
   * Agent that owns the run when known. The periodic running-sessions poll
   * always supplies it; locally marked sends may omit it until the next poll.
   * Lets the sidebar's agent switcher show which agents are busy off-screen.
   */
  provider?: LLMProvider;
};

/** Every session currently producing a response, keyed by session id. Read it to tell whether a session is busy. */
export type SessionActivityMap = ReadonlyMap<string, SessionActivity>;

/** Marks a session as producing a response; call it as soon as a send is dispatched so the UI reacts immediately. */
export type MarkSessionProcessing = (
  sessionId?: string | null,
  activity?: { statusText?: string | null; canInterrupt?: boolean },
) => void;

/** Marks a session as finished; `ifStartedBefore` lets a late acknowledgement clear only a stale run. */
export type MarkSessionIdle = (
  sessionId?: string | null,
  opts?: { ifStartedBefore?: number },
) => void;

/** Replaces the whole processing map with the server's view, used by the periodic running-sessions poll. */
export type SyncProcessingSessions = (
  sessions: readonly SessionActivitySnapshot[],
) => void;

/** Reports whether one session is currently producing a response. */
export type IsSessionProcessing = (sessionId?: string | null) => boolean;

/** One running session as reported by the server, before it is folded into the client-side activity map. */
export type SessionActivitySnapshot = {
  sessionId: string;
  statusText?: string | null;
  canInterrupt?: boolean;
  startedAt?: number;
  /** Agent that owns the run; carried so the agent switcher can attribute it. */
  provider?: LLMProvider;
};

/**
 * Per-agent status the sidebar's agent switcher shows while its tab is not the
 * one open: work in flight, work waiting on the user, and completed runs whose
 * output has not been looked at yet.
 */
export type ProviderRunningSessionSummary = {
  /** Sessions of this agent currently producing a response. */
  runningCount: number;
  /** How many of `runningCount` are blocked on the user (approval or question): the blue state. */
  awaitingInputCount: number;
  /** Sessions of this agent that finished with output the user has not opened: the green state. */
  completedUnreadCount: number;
};

// ---------------------------

//----------------- REALTIME TRANSPORT ------------

/**
 * One frame received from the chat websocket. The server guarantees every
 * frame carries a `kind` (provider message kinds plus gateway kinds such as
 * `chat_subscribed`, `session_upserted`, `session_activity`, `loading_progress`,
 * `protocol_error`). The synthetic `websocket_reconnected` kind is injected
 * client-side when the socket re-opens after a drop.
 */
export type ServerEvent = {
  kind?: string;
  type?: string;
  sessionId?: string;
  seq?: number;
  [key: string]: unknown;
};

/**
 * The `token_usage` push: one session's newest live token usage, sent as a run
 * streams its budget. The office uses it to refresh a task's cost immediately
 * rather than waiting for its poll.
 */
export type TokenUsageEvent = ServerEvent & {
  kind: 'token_usage';
  sessionId: string;
  used: number;
  /** Latest request's context occupancy when cumulative usage is reported separately. */
  contextUsed?: number;
  total?: number | null;
};

/**
 * The `session_upserted` sidebar delta. It carries everything a sidebar needs
 * to upsert one session row in place — its summary plus the owning project's
 * metadata — so no full project-list snapshot is ever pushed. Consumed by the
 * project-workspace state hook and the sidebar's recent-conversations feed.
 *
 * Produced on the wire by exactly one builder,
 * `server/modules/websocket/services/session-upsert-broadcast.service.ts`.
 */
export type SessionUpsertedEvent = ServerEvent & {
  sessionId: string;
  providerSessionId?: string | null;
  provider: LLMProvider;
  session: ProjectSession;
  project: {
    projectId: string;
    path: string;
    fullPath: string;
    displayName: string;
    isStarred: boolean;
  } | null;
  reason?: 'rename' | 'external';
};


// ---------------------------

//----------------- SHARED UI PRIMITIVES ------------

/** Progress state of a single queue row, driving the indicator the Queue primitive renders. */
export type QueueItemStatus = 'completed' | 'in_progress' | 'pending';

// ---------------------------

//----------------- AUTH ------------


// ---------------------------

//----------------- PROVIDER QUOTA ------------

/**
 * A provider quota or usage-limit condition the chat composer shows above its
 * input. `source` says whether it was read from the account quota endpoint or
 * from a provider error row in the transcript.
 */
export type QuotaWarning = {
  /** Agent the warning applies to. */
  provider: LLMProvider;
  /** Whether the condition came from the account quota endpoint or a transcript row. */
  source: 'account' | 'message';
  /**
   * Reset time in epoch milliseconds, when the provider reports one. The
   * composer rechecks the account quota once this passes so the banner clears
   * without waiting for another turn.
   */
  resetsAt?: number | null;
  /** Raw provider error text, when `source` is 'message'. */
  message?: string;
};

/** One rolling usage window in an account quota snapshot; epoch seconds for `resetsAt`. */
export type ProviderQuotaWindow = {
  usedPercent: number;
  windowDurationMins: number | null;
  resetsAt: number | null;
};

/**
 * One Codex "reset card": a credit the account can redeem to clear a reached
 * rate limit early. `status` reflects the backend's current state for the card.
 */
export type CodexResetCredit = {
  id: string;
  status: 'available' | 'redeeming' | 'redeemed' | 'unknown';
  /** Epoch seconds, or null when the card does not expire. */
  expiresAt: number | null;
  /** Backend display title, when provided. */
  title: string | null;
  /** Backend display description, when provided. */
  description: string | null;
};

/**
 * The Codex reset-card inventory. `credits` is null when the backend reported
 * only `availableCount`, so a null list is not the same as no cards.
 */
export type CodexResetCredits = {
  availableCount: number;
  credits: CodexResetCredit[] | null;
};

/** One Codex quota bucket (for example the `codex` limit id and any named sub-limit). */
export type CodexQuotaLimit = {
  id: string;
  name: string;
  primary: ProviderQuotaWindow | null;
  secondary: ProviderQuotaWindow | null;
};

/** One OpenCode Go quota window; the ids are fixed by the Go usage endpoint. */
export type OpenCodeGoQuotaWindow = {
  id: 'rolling' | 'weekly' | 'monthly';
  usedPercent: number;
  resetsAt: number | null;
};

/** One OpenCode Go account snapshot; `status` explains why windows may be empty. */
export type OpenCodeGoQuotaAccount = {
  label: string;
  status: 'available' | 'credentials_unavailable' | 'unauthorized' | 'no_subscription' | 'unavailable';
  windows: OpenCodeGoQuotaWindow[];
};

/**
 * Account quota snapshot returned by `/api/providers/quota`, shared by the
 * settings quota tab and the sidebar quota summary.
 */
export type AccountQuotaResponse = {
  codex: {
    available: boolean;
    planType?: string | null;
    limits: CodexQuotaLimit[];
    /** Reset-card inventory, absent/null when this account exposes none. */
    resetCredits?: CodexResetCredits | null;
  };
  opencode: {
    connected: boolean;
    providers: string[];
    goAccounts: OpenCodeGoQuotaAccount[];
  };
};

/** The outcome of redeeming a Codex reset card, mirroring the Codex app-server result. */
export type CodexResetCreditOutcome = 'reset' | 'nothingToReset' | 'noCredit' | 'alreadyRedeemed';

// ---------------------------

//----------------- CHAT MESSAGES AND PERMISSIONS ------------

/** Permission preset a provider runs a turn under ('default', 'acceptEdits', 'auto', 'bypassPermissions' or 'plan'), chosen in the composer and sent with each message; the backend capability matrix decides which values a given provider accepts. */
export type PermissionMode = 'default' | 'acceptEdits' | 'auto' | 'bypassPermissions' | 'plan';

/** A non-image file attached to a chat message, described by its path in the server-managed attachment store plus display metadata so it can be listed and downloaded. */
export type ChatAttachment = {
  /** Absolute path inside the server-managed chat attachment store. */
  path?: string;
  name?: string;
  mimeType?: string;
  size?: number;
};

/** A chat attachment that is an image, extending ChatAttachment with the inline base64 data URL that Claude history uses when no stored path is available. */
export type ChatImage = {
  /** Inline data URL (Claude history stores image attachments as base64). */
  data?: string;
} & ChatAttachment;

/** One stored memory an assistant reply drew on, naming the file and line range read plus what was taken from it, shown as a footnote under the reply so a memory-derived claim stays traceable. */
export type MemoryCitation = {
  /** File and line range that was read, e.g. `MEMORY.md:137-142`. */
  source: string;
  /** What the reply took from that range, when the provider states it. */
  note?: string;
};

/** One entry in a subagent's recorded timeline, normalized by the backend from either provider's transcript; `kind` decides whether the tool fields or `content` carry the entry, so read only the set that matches. */
export type SubagentActivity = {
  kind: 'tool' | 'text' | 'thinking';
  timestamp?: string;
  toolId?: string;
  toolName?: string;
  toolInput?: unknown;
  toolResult?: ToolResult | null;
  content?: string;
};

/** Identity and lifecycle of one spawned subagent as the backend reports it; present on the tool call that spawned the agent and used to draw its container header. */
export type SubagentInfo = {
  id: string;
  name?: string;
  type?: string;
  description?: string;
  status: 'running' | 'completed' | 'failed';
  model?: string;
  /** Total entries the agent recorded, which exceeds the received timeline when a long run was truncated for transport. */
  activityCount?: number;
};

/** One rendered entry in a chat transcript — user turn, assistant turn, tool call and result, local command output, or subagent container — and the shape the chat message list and message components consume. */
export type ChatMessage = {
  type: string;
  content?: string;
  /** Optional assistant questions answered through ordinary chat input, without a pending tool permission. */
  asyncQuestions?: Question[];
  displayText?: string;
  timestamp: string | number | Date;
  images?: ChatImage[];
  files?: ChatAttachment[];
  reasoning?: string;
  /**
   * The provider's identifier for the transcript row behind this message, when
   * the provider has stable per-row identity. Present on user turns from
   * Claude; it is the anchor "edit this message" and "fork from here" send back.
   */
  transcriptAnchorId?: string;
  /**
   * Set on the optimistic echo of a message being sent as a replacement for an
   * already-sent one, naming the anchor it replaces. Local to this client.
   */
  replacesAnchorId?: string;
  isThinking?: boolean;
  isStreaming?: boolean;
  isToolUse?: boolean;
  toolName?: string;
  toolInput?: unknown;
  toolResult?: ToolResult | null;
  toolId?: string;
  toolCallId?: string;
  commandName?: string;
  commandMessage?: string;
  commandArgs?: string;
  isLocalCommand?: boolean;
  isLocalCommandStdout?: boolean;
  isCompactSummary?: boolean;
  isSubagentContainer?: boolean;
  /** The agent this row spawned, when it spawned one. Its presence is what makes a row a subagent container. */
  subagent?: SubagentInfo;
  /** What that agent did, in order. Empty while the agent is still starting up. */
  subagentActivity?: SubagentActivity[];
  /** Stored memory this reply drew on, shown as a footnote beneath it. */
  memoryCitations?: MemoryCitation[];
  /** Lifecycle the provider reported for this tool call, when it reports one; otherwise the status is inferred from whether a result has arrived. */
  toolStatus?: string;
  [key: string]: unknown;
};

/**
 * Why a chat turn offers a resend, as tracked for the viewed session.
 *
 * - `error`        — the run started and failed (`complete.success === false`).
 * - `interrupted`  — the user stopped the run (`complete.aborted === true`).
 * - `send_failed`  — the request was refused (protocol error) before any
 *                    provider turn existed, so the on-screen optimistic echo is
 *                    re-dispatched rather than replaced.
 *
 * The server persists only `error` and `interrupted`; `send_failed` is live-only
 * because the refused message never left the client.
 */
export type RunFailure = 'error' | 'interrupted' | 'send_failed';

/** The user's locally persisted Claude preferences (allowed and disallowed tool lists, permission skipping and project sort order) read from and written back to browser storage. */
export type ClaudeSettings = {
  allowedTools: string[];
  disallowedTools: string[];
  skipPermissions: boolean;
  projectSortOrder: string;
  lastUpdated?: string;
  [key: string]: unknown;
};

/** A proposed Claude tool-permission rule derived from a denied tool call, offered to the user so that tool can be added to the stored allow list in one click. */
export type ClaudePermissionSuggestion = {
  toolName: string;
  entry: string;
  isAllowed: boolean;
};

/** Outcome of writing a tool-permission rule into the stored Claude settings, reporting whether it succeeded, whether the rule was already allowed, and the resulting settings. */
export type PermissionGrantResult = {
  success: boolean;
  alreadyAllowed?: boolean;
  updatedSettings?: ClaudeSettings;
};

/** A tool-permission request awaiting the user's decision, identified by its requestId and carrying the tool name, input and context needed to render the prompt and reply to the backend. */
export type PendingPermissionRequest = {
  requestId: string;
  toolName: string;
  input?: unknown;
  context?: unknown;
  sessionId?: string | null;
  receivedAt?: Date;
};

/** One question asked by the AskUserQuestion tool, with its answer options and whether more than one option may be selected. */
export type Question = {
  question: string;
  header?: string;
  options: QuestionOption[];
  multiSelect?: boolean;
};

/** Options for a programmatic session navigation, currently only whether the route change should replace the current history entry instead of pushing a new one. */
export type SessionNavigationOptions = {
  replace?: boolean;
};

/** Context handed to the workspace when a chat run creates a session, naming the provider that created it, the owning project and the session summary, so the session can be selected and labelled. */
export type SessionEstablishedContext = {
  provider: LLMProvider;
  project: Project;
  summary?: string | null;
};

/** The result returned for a tool call, carrying its content, error flag, timestamp and any provider-specific extras that the tool renderers read. */
export type ToolResult = {
  content?: unknown;
  isError?: boolean;
  timestamp?: string | number | Date;
  toolUseResult?: unknown;
  [key: string]: unknown;
};

/** One selectable answer for a Question, with the label shown to the user and an optional explanatory description. */
type QuestionOption = {
  label: string;
  description?: string;
};

// ---------------------------

//----------------- CHAT SESSION STORE ------------

/** A provider-agnostic transcript event as normalized by the backend adapters, with all kind-specific fields kept flat; it is the shape the session store holds and that chat converts into ChatMessage for rendering, so treat it as the wire contract rather than a view model. */
export type NormalizedMessage = {
  id: string;
  /**
   * The provider's own id for the transcript row behind this message, when the
   * provider has stable per-row identity (today: Claude). Sent back as the
   * anchor for "edit this message" and "fork from here".
   */
  transcriptAnchorId?: string;
  /**
   * Set only on the client-side optimistic echo of an edited message, naming
   * the anchor that echo replaces. Never sent by the backend.
   *
   * The truncation that follows an edit clears every live row, because they
   * belonged to the turn being replaced. This tag is what tells the store the
   * replacement itself is not one of them.
   */
  replacesAnchorId?: string;
  /**
   * How many persisted rows survived the cut this echo was sent for, stamped
   * when the truncation is applied.
   *
   * The echo is retired once the provider persists it, and that is decided by
   * matching text and attachments inside a time window. That is enough until a
   * rewind re-stamps the surviving turns — a provider that has to branch
   * writes the copy with the timestamps of the copy — because an earlier turn
   * with the same words then sits inside the window and retires the message
   * the user just sent. The replacement can only be a row that was not there
   * when the cut was made, so this is where those rows begin.
   */
  replacesAfterRowCount?: number;
  sessionId: string;
  timestamp: string;
  provider: LLMProvider;
  kind: MessageKind;
  /**
   * Per-run monotonic sequence number assigned by the backend to live
   * websocket events. Used to compute `lastSeq` for `chat.subscribe` replay;
   * REST history messages do not carry it.
   */
  seq?: number;

  // kind-specific fields (flat for simplicity)
  role?: 'user' | 'assistant';
  content?: string;
  /** Optional assistant questions that remain selectable after the turn ends. */
  asyncQuestions?: Question[];
  /**
   * Mirrors optional transcript metadata from the server.
   *
   * These fields are currently used by Claude history normalization so local
   * slash commands, local stdout, and compact summaries do not disappear when
   * the session store hydrates from REST history.
   */
  displayText?: string;
  commandName?: string;
  commandMessage?: string;
  commandArgs?: string;
  isLocalCommand?: boolean;
  isLocalCommandStdout?: boolean;
  isCompactSummary?: boolean;
  images?: Array<{ path?: string; data?: string; name?: string }>;
  files?: Array<{ path?: string; name?: string; mimeType?: string; size?: number }>;
  toolName?: string;
  toolInput?: unknown;
  toolId?: string;
  toolResult?: { content: string; isError: boolean; toolUseResult?: unknown } | null;
  isError?: boolean;
  text?: string;
  tokens?: number;
  canInterrupt?: boolean;
  tokenBudget?: unknown;
  requestId?: string;
  input?: unknown;
  context?: unknown;
  newSessionId?: string;
  status?: string;
  summary?: string;
  exitCode?: number;
  actualSessionId?: string;
  parentToolUseId?: string;
  /** Timeline of a spawned subagent's work, attached by the backend to the tool call that spawned it. */
  subagentTools?: SubagentActivity[];
  /** Identity and lifecycle of that subagent. */
  subagent?: SubagentInfo;
  /** Stored memory this reply drew on, when the provider reports it. */
  memoryCitations?: MemoryCitation[];
  isFinal?: boolean;
  // Cursor-specific ordering
  sequence?: number;
  rowid?: number;
};

/** Discriminator on NormalizedMessage naming which kind of transcript event it carries — plain text, tool use or result, thinking, stream delta or end, error, completion, status, permission request/resolution/cancellation, session creation, interactive prompt, or task notification. */
type MessageKind =
  | 'text'
  | 'tool_use'
  | 'tool_result'
  | 'thinking'
  | 'stream_delta'
  | 'stream_end'
  | 'error'
  | 'complete'
  | 'status'
  | 'permission_request'
  | 'permission_resolved'
  | 'permission_cancelled'
  | 'session_created'
  | 'history_truncated'
  | 'task_notification';

// ---------------------------

//----------------- CHAT COMPOSER ------------

/** Result payload of the chat `/model` slash command, describing the session's current provider and model plus the model catalog it may switch to, used to populate the command modal's model picker. */
export type ModelCommandData = {
  current?: {
    provider?: string;
    providerLabel?: string;
    model?: string;
  };
  available?: Partial<Record<LLMProvider, string[]>>;
  availableModels?: string[];
  availableOptions?: ProviderModelOption[];
  defaultModel?: string;
};

/** Result payload of the chat `/cost` slash command, carrying the session's token usage totals and input/output breakdown for the command modal's usage view. */
export type CostCommandData = {
  tokenUsage?: {
    used?: number;
    total?: number;
  };
  tokenBreakdown?: {
    input?: number;
    output?: number;
  };
  provider?: string;
  model?: string;
};

/** Result payload of the chat `/status` slash command, carrying server version, uptime, provider/model and process telemetry for the command modal's status view. */
export type StatusCommandData = {
  version?: string;
  packageName?: string;
  uptime?: string;
  model?: string;
  provider?: string;
  nodeVersion?: string;
  platform?: string;
  pid?: number;
  memoryUsage?: {
    rssMb?: number;
    heapUsedMb?: number;
    heapTotalMb?: number;
  };
};

/** Result payload of the chat `/help` slash command, carrying either pre-rendered help content or the list of available commands for the command modal's help view. */
export type HelpCommandData = {
  content?: string;
  format?: string;
  commands?: Array<{
    name: string;
    description?: string;
    namespace?: string;
  }>;
};

/** Wrapper pairing a CommandModalKind with its matching command result data; pass it as the single payload prop that tells the chat command modal which slash-command result to render, or null to close it. */
export type CommandModalPayload = {
  kind: CommandModalKind;
  data: HelpCommandData | ModelCommandData | CostCommandData | StatusCommandData;
};

/** A composer message queued while its session is still busy, holding the text, the in-memory and already-uploaded attachments and the send options snapshotted at queue time so it can be auto-sent unchanged once the session goes idle. */
export type QueuedDraft = {
  content: string;
  /** Browser files retained while this composer stays mounted, for editing. */
  attachments: File[];
  /** JSON-safe descriptors uploaded when the message is queued. */
  uploadedAttachments?: unknown[];
  /**
   * Send options snapshotted at queue time. Persisted with the draft so the
   * app-level auto-send can dispatch the message with the right model and
   * permission settings while another session is being viewed.
   */
  options?: QueuedSendOptions;
};

/** Viewport-relative placement box (right/bottom offsets plus max height and width) computed for an anchored popover so the chat model/permission menus and the sidebar quota popover stay inside the window. */
export type PopoverMenuAnchor = {
  right: number;
  bottom: number;
  maxHeight: number;
  maxWidth: number;
};

/** One selectable slash command — built-in, user-defined or skill-backed — as listed in the chat composer's command menu and executed when the user picks it. */
export type SlashCommand = {
  name: string;
  description?: string;
  namespace?: string;
  path?: string;
  type?: 'built-in' | 'custom' | 'skill' | string;
  metadata?: Record<string, unknown>;
  [key: string]: unknown;
};

/** Discriminator naming which slash-command result the chat command modal is showing: 'help', 'models', 'cost' or 'status'. */
type CommandModalKind = 'help' | 'models' | 'cost' | 'status';

// ---------------------------

//----------------- CHAT VOICE ------------

/** Lifecycle state of the composer's push-to-talk microphone: 'idle', 'recording' or 'transcribing'. */
export type VoiceInputState = 'idle' | 'recording' | 'transcribing';

/** Immutable snapshot of the app-level text-to-speech player for one utterance — its play state plus any error message — read by components so read-aloud state survives re-renders and chat switches. */
export type VoiceSnapshot = { state: VoicePlayState; error: string | null };

/** Playback state of a text-to-speech utterance: 'idle', 'loading' or 'playing'. */
export type VoicePlayState = 'idle' | 'loading' | 'playing';

// ---------------------------

//----------------- CHAT STORAGE ------------

/**
 * Composer options captured when a message is queued, so the message can be
 * sent later with the exact settings (model, permission mode, tools) the
 * session's composer had at queue time — even from outside the composer,
 * e.g. the app-level auto-send that fires while another session is viewed.
 */
export type QueuedSendOptions = Record<string, unknown>;

// ---------------------------

//----------------- CHAT MESSAGE RENDERING ------------

/** Function that turns an old/new string pair into rendered diff lines; the chat session state supplies one memoized, caching instance so each file diff is computed only once. */
export type DiffCalculator = (oldStr: string, newStr: string) => DiffLine[];

/** A synthetic transcript entry for consecutive tool calls, optionally mixing tool names on mobile, produced by the message grouping pass and identified by its _isGroup flag so the list can collapse them into one expandable block. */
export type ToolGroupItem = {
  _isGroup: true;
  toolName: string;
  messages: ChatMessage[];
  timestamp: ChatMessage['timestamp'];
  /**
   * Summary line for the collapsed group, built while grouping so the tool-input
   * JSON parsing it needs never runs during render.
   */
  preview: string;
};

/** One line of a rendered file diff, marked 'added' or 'removed', with its text and line number. */
export type DiffLine = {
  type: 'added' | 'removed';
  content: string;
  lineNum: number;
};

/** How many lines one file edit added and removed, for the `+12 -3` badge on a diff's header. */
export type DiffStats = {
  added: number;
  removed: number;
};

// ---------------------------

//----------------- CHAT TOOL RENDERING ------------

/** One entry of an agent todo list as produced by the TodoWrite/TodoRead tools, rendered as a single status row in the tool todo-list view. */
export type TodoItem = {
  id?: string;
  content: string;
  status: string;
  priority?: string;
  activeForm?: string;
};

/** Display state of a tool call — 'running', 'completed', 'error' or 'denied' — used to choose the status badge and styling shown beside it in the transcript. */
export type ToolStatus = 'running' | 'completed' | 'error' | 'denied';

/** Props contract that every interactive permission panel implements, giving the panel the pending request and the callback it calls to allow or deny that request; use it when registering a panel in the permission panel registry. */
export type PermissionPanelProps = {
  request: PendingPermissionRequest;
  onDecision: (
    requestIds: string | string[],
    decision: { allow?: boolean; message?: string; updatedInput?: unknown },
  ) => void;
};

// ---------------------------

//----------------- CODE EDITOR ------------

/** The before/after strings of a pending edit attached to a file opened in the code editor, used to drive the editor's inline merge/diff view; extra keys are tolerated because it comes straight from tool payloads. */
export type CodeEditorDiffInfo = {
  old_string?: string;
  new_string?: string;
  [key: string]: unknown;
};

/** A file handed to the code editor for viewing or editing, carrying its display name, workspace-relative path, owning DB projectId for read/save requests and any diff to highlight. */
export type CodeEditorFile = {
  name: string;
  path: string;
  // DB projectId; used by the editor to build `/api/file-tree/projects/:projectId/file`
  // URLs for reading and saving content.
  projectId?: string;
  // Byte size from the file tree, shown on binary/large files that are not
  // loaded into the editor.
  size?: number;
  diffInfo?: CodeEditorDiffInfo | null;
  [key: string]: unknown;
};

/** The category of browser-renderable media a file maps to, used by the code editor to decide whether to show an inline image, PDF, video or audio preview instead of a text buffer. */
export type PreviewKind = 'image' | 'pdf' | 'video' | 'audio';

// ---------------------------

//----------------- FILE TREE ------------

/** Progress, completion or failure state of one in-flight file-tree upload, produced by the upload hook and rendered by the file tree's progress banner. */
export type FileTreeUploadProgressState = {
  status: 'uploading' | 'complete' | 'error';
  progress: number;
  fileCount: number;
  uploadedCount?: number;
  fileName?: string;
  targetPath?: string;
  error?: string;
};

/** Which density the file tree renders its rows at (simple, compact or detailed), chosen in the file tree header and persisted in local storage. */
export type FileTreeViewMode = 'simple' | 'compact' | 'detailed';

/** One file or directory entry in a project's file listing, with directories carrying their loaded `children`; used across the file tree for rendering, searching and filtering. */
export type FileTreeNode = {
  name: string;
  type: FileTreeItemType;
  path: string;
  size?: number;
  modified?: string;
  permissionsRwx?: string;
  children?: FileTreeNode[];
  [key: string]: unknown;
};

/** The image the file tree asked to preview, carrying the path plus the DB `projectId` the image viewer needs to build its raw content URL. */
export type FileTreeImageSelection = {
  name: string;
  path: string;
  projectPath?: string;
  // DB projectId; used by ImageViewer to build the raw content URL.
  projectId: string;
};


/** Whether a file tree entry is a file or a directory; use it instead of repeating the string union wherever `FileTreeNode`-shaped data is handled. */
type FileTreeItemType = 'file' | 'directory';

// ---------------------------

//----------------- GIT PANEL ------------

/** The old/new text of a single edit, handed to the code editor so it can open a file focused on that change. */
type FileDiffInfo = {
  old_string: string;
  new_string: string;
};

/** Callback the git panel calls to open a file in the code editor, optionally focused on one edit. */
export type FileOpenHandler = (filePath: string, diffInfo?: FileDiffInfo) => void;


/** Which tab the git panel is showing (changes, history, branches or worktrees), driving both the tab bar and which data its controller loads. */
export type GitPanelView = 'changes' | 'history' | 'branches' | 'worktrees';

/** Single-letter git status of a changed file (M, A, D or U), used to pick its label, badge styling and change group. */
export type FileStatusCode = 'M' | 'A' | 'D' | 'U';

/** The git action a confirmation dialog is guarding, selecting that dialog's title, action label and colour scheme. */
export type ConfirmActionType = 'discard' | 'delete' | 'commit' | 'pull' | 'push' | 'publish' | 'revertLocalCommit' | 'deleteBranch';

/** Payload of the git status endpoint: the current branch plus working-tree paths grouped by status, or the error and `notGitRepository` fields when the project has no usable repository. */
export type GitStatusResponse = {
  branch?: string;
  hasCommits?: boolean;
  modified?: string[];
  added?: string[];
  deleted?: string[];
  untracked?: string[];
  /** Paths with index-side changes — mirrors the real git index. */
  staged?: string[];
  error?: string;
  details?: string;
  /** True when the project directory is not a git repository — the UI offers `git init`. */
  notGitRepository?: boolean;
};

/** Upstream state of the current branch (remote name, ahead/behind counts, up-to-date flag) that the git panel header and branches view use to enable fetch, pull, push and publish. */
export type GitRemoteStatus = {
  hasRemote?: boolean;
  hasUpstream?: boolean;
  branch?: string;
  remoteBranch?: string;
  remoteName?: string | null;
  ahead?: number;
  behind?: number;
  isUpToDate?: boolean;
  message?: string;
  error?: string;
};

/** One commit in the history list, including the parent hashes and ref decorations the commit graph needs to lay out lanes. */
export type GitCommitSummary = {
  hash: string;
  author: string;
  email?: string;
  date: string;
  message: string;
  stats?: string;
  /** Parent commit hashes — drives the History view commit graph. */
  parents?: string[];
  /** Ref decorations, e.g. "HEAD -> main", "origin/main", "tag: v1.0". */
  refs?: string[];
};

/** Unified diff text keyed by file path, used both for working-tree diffs and for the per-file diffs of an expanded commit. */
export type GitDiffMap = Record<string, string>;

/** A pending confirmation dialog — its message, confirm handler and optional escalated alternative — raised by git panel actions and rendered by the shared Confirmation UI. */
export type ConfirmationRequest = {
  type: ConfirmActionType;
  message: string;
  onConfirm: () => Promise<void> | void;
  alternateConfirmation?: {
    label: string;
    description: string;
    actionLabel: string;
    onConfirm: () => Promise<void> | void;
  };
};

/** The `error` and `details` fields any git API response may carry; intersect it with a route's own payload type instead of redeclaring them. */
export type GitApiErrorResponse = {
  error?: string;
  details?: string;
};

/** Response of a git write endpoint such as commit, pull, push or revert: the shared error fields plus `success` and the raw git `output`. */
export type GitOperationResponse = GitApiErrorResponse & {
  success?: boolean;
  output?: string;
};

/** One git worktree as reported by the worktrees API, including its branch, ahead/behind counts and the linked project used to open it. */
export type WorktreeInfo = {
  path: string;
  branch: string | null;
  headSha: string | null;
  isMain: boolean;
  isCurrent: boolean;
  isLocked: boolean;
  isDetached: boolean;
  changedFileCount: number;
  ahead: number;
  behind: number;
  lastCommitSubject: string | null;
  lastCommitDate: string | null;
  linkedProjectId: string | null;
  linkedProjectArchived: boolean;
};

/** Choices made in the merge-worktree dialog (squash, commit message and whether to remove the worktree afterwards), passed straight to the merge request. */
export type MergeWorktreeOptions = {
  squash: boolean;
  message: string;
  removeAfterMerge: boolean;
};

/** Choices made in the remove-worktree dialog (force removal and whether to delete the worktree's branch), passed straight to the remove request. */
export type RemoveWorktreeOptions = {
  force: boolean;
  deleteBranch: boolean;
};

/** Pre-computed lane geometry for one row of the history commit graph, telling the graph strip which rails to draw above, through and below that commit's dot. */
export type CommitGraphRow = {
  /** Lane the commit dot sits in. */
  nodeLane: number;
  /** Total lanes visible in this row — determines the strip width. */
  laneCount: number;
  /** A line arrives at the node from the row above (some child expects this commit). */
  hasTopContinuation: boolean;
  /** The node's own lane continues below toward its first parent. */
  hasParentContinuation: boolean;
  /** Extra top lanes that merge into the node (multiple children / branch tips joining). */
  inbound: number[];
  /** Bottom lanes branching out of the node toward its extra parents (merge commits). */
  outbound: number[];
  /** Lanes whose lines pass straight through this row untouched. */
  passThrough: number[];
  /** Every lane still active below this row — rails continue through expanded content. */
  bottomLanes: number[];
};

// ---------------------------

//----------------- MCP SERVERS ------------

/** The LLM provider whose MCP server configuration is being read or written; use it to key provider-specific MCP capabilities such as supported scopes and transports. */
export type McpProvider = LLMProvider;

/** Where an MCP server definition is stored - the user's global provider config, Claude's project-local config, or a project workspace config - and therefore which config file a read or write targets. */
export type McpScope = 'user' | 'local' | 'project';

/** How a client connects to an MCP server (a stdio subprocess, streamable HTTP, or SSE); use it to decide which connection fields of a server or form apply. */
export type McpTransport = 'stdio' | 'http' | 'sse';

/** A plain string-to-string map used for the MCP environment variables and HTTP headers that are edited as `KEY=value` lines and sent as objects. */
export type KeyValueMap = Record<string, string>;

// Internal MCP shape; `projectId` replaces the legacy `name` field from the
// projectName → projectId migration.
export type McpProject = {
  projectId: string;
  displayName?: string;
  fullPath?: string;
  path?: string;
};

/** One MCP server as it is currently configured for a provider, as returned by the MCP API and rendered in the settings server list. */
export type ProviderMcpServer = {
  provider: McpProvider;
  name: string;
  scope: McpScope;
  transport: McpTransport;
  command?: string;
  args?: string[];
  env?: KeyValueMap;
  cwd?: string;
  url?: string;
  headers?: KeyValueMap;
  envVars?: string[];
  bearerTokenEnvVar?: string;
  envHttpHeaders?: KeyValueMap;
  workspacePath?: string;
  projectName?: string;
  projectDisplayName?: string;
};

/** The complete editable state of the MCP server form, covering the structured connection fields and the raw JSON import text; convert it with createMcpPayloadFromForm before sending it to the API. */
export type McpFormState = {
  name: string;
  scope: McpScope;
  workspacePath: string;
  transport: McpTransport;
  command: string;
  args: string[];
  env: KeyValueMap;
  cwd: string;
  url: string;
  headers: KeyValueMap;
  envVars: string[];
  bearerTokenEnvVar: string;
  envHttpHeaders: KeyValueMap;
  importMode: McpImportMode;
  jsonInput: string;
};

/** The request body sent when creating or updating a provider's MCP server, built from McpFormState so only the fields valid for the chosen transport are included. */
export type UpsertProviderMcpServerPayload = {
  name: string;
  scope: McpScope;
  transport: McpTransport;
  workspacePath?: string;
  command?: string;
  args?: string[];
  env?: KeyValueMap;
  cwd?: string;
  url?: string;
  headers?: KeyValueMap;
  envVars?: string[];
  bearerTokenEnvVar?: string;
  envHttpHeaders?: KeyValueMap;
};

/** Whether the MCP server form is being filled in field by field or pasted in as raw JSON, which selects the form's input mode. */
type McpImportMode = 'form' | 'json';

// ---------------------------

//----------------- PLUGINS ------------

/** An installed CloudCLI plugin's manifest and runtime status (entry point, slot, permissions, enabled and server-running flags); always import this type explicitly from `@/shared/types`, because `Plugin` is also a DOM global and an unimported reference silently resolves to that instead. */
export type Plugin = {
  name: string;
  displayName: string;
  version: string;
  description: string;
  author: string;
  icon: string;
  type: 'react' | 'module';
  slot: 'tab';
  entry: string;
  server: string | null;
  permissions: string[];
  enabled: boolean;
  serverRunning: boolean;
  dirName: string;
  repoUrl: string | null;
};

// ---------------------------

//----------------- PRD EDITOR ------------

/** The PRD document the PRD editor should open, describing either an existing file to load (by path or inline content) or a blank draft to start from. */
export type PrdEditorFile = {
  name?: string;
  path?: string;
  // DB projectId used to resolve the project path when fetching file content.
  projectId?: string;
  content?: string;
  isExisting?: boolean;
};

/** A PRD already stored in a project's TaskMaster docs folder, used to detect filename collisions before saving and to load a previously written PRD. */
export type ExistingPrdFile = {
  name: string;
  content?: string;
  isExisting?: boolean;
  [key: string]: unknown;
};

// ---------------------------

//----------------- PROJECT CREATION WIZARD ------------

/** The one-based index of the step currently shown by the project-creation wizard: 1 configures the workspace, 2 reviews it before creation. */
export type WizardStep = 1 | 2;

/** How the project-creation wizard authenticates a GitHub clone: reuse a 'stored' credential, enter a 'new' token, or use 'none' and rely on public access or an SSH key. */
export type TokenMode = 'stored' | 'new' | 'none';

/** One filesystem directory returned by the browse-filesystem endpoint, used to populate workspace-path autocomplete and the folder browser. */
export type FolderSuggestion = {
  name: string;
  path: string;
  type?: string;
};

/** A stored GitHub token credential as returned by the credentials endpoint, listed so the user can pick which token authenticates a clone. */
export type GithubTokenCredential = {
  id: number;
  credential_name: string;
  is_active: boolean;
};

/** The full set of user-entered values carried across the project-creation wizard's steps, owned by ProjectCreationWizard and passed down to each step. */
export type WizardFormState = {
  workspacePath: string;
  customName: string;
  provider: LLMProvider | '';
  githubUrl: string;
  tokenMode: TokenMode;
  selectedGithubToken: string;
  newGithubToken: string;
};

// ---------------------------

//----------------- PROJECT WORKSPACE ------------

/** The shared WebSocket connection and its send function, threaded through the workspace tree so descendants can exchange live session messages. */
export type RealtimeProps = {
  ws: WebSocket | null;
  sendMessage: (message: unknown) => void;
};

/** Everything the project workspace shell and its regions need from the route: the realtime connection plus the current viewport mode and the router's navigate function. */
export type ProjectWorkspaceShellProps = RealtimeProps & {
  isMobile: boolean;
  navigate: NavigateFunction;
};

// ---------------------------

//----------------- PROVIDER AUTHENTICATION ------------

/** Sign-in state of one LLM provider CLI - whether it is authenticated, the account email and method, plus in-flight loading and error state - polled by the provider-auth module and rendered by the settings and onboarding account views. */
export type ProviderAuthStatus = {
  authenticated: boolean;
  email: string | null;
  method: string | null;
  error: string | null;
  loading: boolean;
};

/** The authentication state of every CLI provider at once, keyed by LLMProvider, so onboarding and settings can render each provider's connected, loading and error state from one object returned by useProviderAuthStatus. */
export type ProviderAuthStatusMap = Record<LLMProvider, ProviderAuthStatus>;

/** One server-stored provider API key as the settings UI shows it; the secret itself is never returned, only its last characters. */
export type ProviderCredentialEntry = {
  envVar: string;
  /** True when this is the provider's standard variable, so the UI can label the key field. */
  isDefault: boolean;
  /** Last four characters, or a bullet placeholder for short values. */
  masked: string;
};

/** The API keys configured for one provider on the server. */
export type ProviderCredentials = {
  provider: LLMProvider;
  /** The environment variable a plain "API Key" input maps to. */
  defaultEnvVar: string;
  configured: boolean;
  entries: ProviderCredentialEntry[];
};

// ---------------------------

//----------------- QUICK SETTINGS PANEL ------------

/** Identifier of a boolean user preference exposed in the quick settings panel; use it as the key when reading or writing one preference. */
export type PreferenceToggleKey =
  | 'showRawParameters'
  | 'showThinking'
  | 'sendByCtrlEnter'
  | 'voiceEnabled';

/** The full set of quick settings booleans keyed by PreferenceToggleKey, held together so the panel can read every toggle from one object. */
export type QuickSettingsPreferences = Record<PreferenceToggleKey, boolean>;

/**
 * The chat composer's session tools republished for the quick settings panel:
 * token usage and scheduled sending plus the callbacks that drive them.
 * Published by ChatInterface through ComposerToolsContext and read by the
 * quick settings drawer.
 */
export type ComposerToolsSnapshot = {
  tokenBudget: Record<string, unknown> | null;
  onShowTokenUsage: () => void;
  scheduledMessages: ScheduledMessage[];
  onScheduleMessage: (scheduledFor: Date) => void;
  onCancelScheduledMessage: (id: string) => void;
  /**
   * Reads the composer's live input at call time so the schedule control can
   * reflect an empty box without republishing the snapshot on every keystroke.
   */
  isScheduleDisabled: () => boolean;
};


/** Inline style for the quick settings drag handle, produced by the drag hook from the stored handle position and applied by the handle component. */
export type QuickSettingsHandleStyle = CSSProperties;

// ---------------------------

//----------------- SETTINGS ------------

/** The per-provider agent context the agents settings tab builds once and hands to each of its sections. */
export type AgentContextByProvider = Record<AgentProvider, AgentContext>;

/** The per-provider data the agents settings tab hands to its sections: that provider's auth status and the callback that starts its login flow. */
export type AgentContext = {
  authStatus: ProviderAuthStatus;
  onLogin: () => void;
};

/** Identifier of a top-level section in the settings dialog; use it whenever a tab is stored, compared or requested so deep links, the sidebar and the command palette all agree on the same set of names. */
export type SettingsMainTab = 'agents' | 'appearance' | 'git' | 'api' | 'voice' | 'tasks' | 'browser' | 'notifications' | 'plugins' | 'about' | 'quota';

/** The coding-agent CLI a settings screen is configuring, aliasing LLMProvider so agent-scoped settings read as being about an agent rather than a chat model. */
export type AgentProvider = LLMProvider;

/** One category of per-agent configuration in the agents settings tab (account, permissions, MCP servers or skills); use it to key which panel the tab renders. */
export type AgentCategory = 'account' | 'permissions' | 'mcp' | 'skills';

/** How much Codex may do without asking, from prompting on every edit to bypassing permission checks entirely; persisted as the Codex agent's permission setting. */
export type CodexPermissionMode = 'default' | 'acceptEdits' | 'bypassPermissions';

/** A project as the settings dialog needs it - a required identifier in `name` plus optional display name and paths - passed down to the MCP and skills panels so they can scope configuration to a project. */
export type AgentSettingsProject = {
  name: string;
  displayName?: string;
  fullPath?: string;
  path?: string;
};

/** Claude's persisted permission settings: the allowed and disallowed tool patterns and whether permission prompts are skipped; read and written as one unit by the settings controller. */
export type ClaudePermissionsState = {
  allowedTools: string[];
  disallowedTools: string[];
  skipPermissions: boolean;
};

/** The user's notification settings, grouped into delivery channels (in-app, web push, desktop, sound) and the events that trigger them; mirrors the payload of the notification preferences API. */
export type NotificationPreferencesState = {
  channels: {
    inApp: boolean;
    webPush: boolean;
    desktop: boolean;
    sound: boolean;
  };
  events: {
    actionRequired: boolean;
    stop: boolean;
    error: boolean;
  };
};

/** Cursor's persisted permission settings: the allowed and disallowed command patterns and whether permission prompts are skipped; read and written as one unit by the settings controller. */
export type CursorPermissionsState = {
  allowedCommands: string[];
  disallowedCommands: string[];
  skipPermissions: boolean;
};

/** The code editor display preferences shown in the appearance tab (word wrap, minimap, line numbers and font size), stored together as one server-backed `codeEditorSettings` preference. */
export type CodeEditorSettingsState = {
  wordWrap: boolean;
  showMinimap: boolean;
  lineNumbers: boolean;
  fontSize: string;
};

// ---------------------------

//----------------- SETTINGS CREDENTIALS ------------

/** One stored CloudCLI API key as the server returns it, in snake_case, including its masked key, creation and last-used timestamps and active flag; render it, do not rebuild it. */
export type ApiKeyItem = {
  id: string;
  key_name: string;
  api_key: string;
  created_at: string;
  last_used?: string | null;
  is_active: boolean;
};

/** A freshly issued API key in camelCase, the only time the full secret is available; show it once and then fall back to the stored ApiKeyItem. */
export type CreatedApiKey = {
  id: string;
  keyName: string;
  apiKey: string;
  createdAt?: string;
};

/** One stored GitHub credential as the server returns it, in snake_case, carrying its name, optional description, creation timestamp and active flag - never the token itself. */
export type GithubCredentialItem = {
  id: string;
  credential_name: string;
  description?: string | null;
  created_at: string;
  is_active: boolean;
};

// ---------------------------

//----------------- SHELL ------------

/** Handle returned when touch text-selection is installed on an xterm terminal; call updateHandles after the terminal reflows and dispose when tearing the terminal down. */
export type MobileTerminalSelectionManager = {
  dispose: () => void;
  updateHandles: () => void;
};

// ---------------------------

//----------------- SIDEBAR ------------

/** The complete project-list state and callback bundle the sidebar assembles once and threads down through its project list, project rows and session rows. */
/**
 * What a session row needs to draw its state and act on the session, named once
 * so the two lists that render a row — Projects and Conversations — cannot fall
 * out of step, and so a call site passes one prop instead of nine.
 *
 * SidebarProjectListProps composes it rather than restating it; it was already
 * carrying every member.
 */
export type SessionRowActions = {
  /** The rename currently open anywhere in the sidebar, or null. */
  activeRename: ActiveSidebarRename | null;
  /** Sessions with a run in flight: they show the amber dot and hide destructive actions. */
  activeSessions: ReadonlySet<string>;
  /** Sessions that finished with unread output, which show the green dot. */
  attentionSessionIds: ReadonlySet<string>;
  /** Sessions blocked on a tool approval or a question, which show the blue dot. */
  awaitingInputSessionIds: ReadonlySet<string>;
  onRenameDraftChange: (draft: string) => void;
  onStartEditingSession: (projectId: string, sessionId: string, initialName: string) => void;
  onCancelEditingSession: () => void;
  onSaveEditingSession: (projectId: string, sessionId: string, summary: string, provider: LLMProvider) => void;
  onDeleteSession: (sessionId: string, sessionTitle: string) => void;
  /** Branches a session into an independent one. Rows hide it for providers that cannot. */
  onForkSession?: (session: SessionWithProvider) => void;
  /** Opens the picker that continues this conversation in a different agent. */
  onHandoffSession?: (session: SessionWithProvider) => void;
};

export type SidebarProjectListProps = SessionRowActions & {
  projects: Project[];
  filteredProjects: Project[];
  selectedProject: Project | null;
  selectedSession: ProjectSession | null;
  isLoading: boolean;
  loadingProgress: LoadingProgress | null;
  expandedProjects: Set<string>;
  initialSessionsLoaded: Set<string>;
  currentTime: Date;
  deletingProjects: Set<string>;
  tasksEnabled: boolean;
  mcpServerStatus: MCPServerStatus;
  getProjectSessions: (project: Project) => SessionWithProvider[];
  onLoadMoreSessions: (projectId: string) => void;
  loadingMoreProjects: Set<string>;
  forceExpanded?: boolean;
  isProjectStarred: (projectName: string) => boolean;
  onToggleProject: (projectName: string) => void;
  onProjectSelect: (project: Project) => void;
  onToggleStarProject: (projectName: string) => void;
  onStartEditingProject: (project: Project) => void;
  onCancelEditingProject: () => void;
  onSaveProjectName: (projectId: string, nextName: string) => void;
  onDeleteProject: (project: Project) => void;
  /** Opens the project's multi-select dialog for deleting several sessions at once. */
  onBatchDeleteSessions: (project: Project) => void;
  onSessionSelect: (session: SessionWithProvider, projectName: string) => void;
  onNewSession: (project: Project) => void;
  /** Clears every session's unread marker in one project. */
  onMarkProjectRead?: (project: Project) => void;
  t: TFunction;
};

/** The ordering applied to the project list, either alphabetically by name or by most recent activity, persisted alongside the user's appearance settings. */
export type ProjectSortOrder = 'name' | 'date';

/** Which list the sidebar is currently showing: projects, conversation search results, running sessions or archived items. */
export type SidebarSearchMode = 'projects' | 'conversations' | 'running' | 'archived';

/** A Project narrowed to the archived state so archived entries can be listed and restored without being mistaken for active projects. */
export type ArchivedProjectListItem = Project & { isArchived: true };

/** A ProjectSession whose LLM provider has been resolved into the required __provider field, so list rendering never has to re-derive it. */
export type SessionWithProvider = ProjectSession & {
  __provider: LLMProvider;
};

//----------------- TASK / EXECUTION LAYERING ------------

/** One execution session inside a task: a provider session that has worked on it. */
export type TaskExecution = {
  sessionId: string;
  provider: LLMProvider;
  title: string;
  model: string | null;
  effort: string | null;
  /** Actual execution speed setting; null means older runs did not record it. */
  fastMode?: boolean | null;
  /** Actual isolated API credential bound to this execution, after handoffs. */
  credentialId?: string | null;
  /** This session's role in the task: 'main' | 'execution' and, later, boss/worker. */
  role: string | null;
  /** Whether this execution session is the task's current main agent. */
  isPrimary: boolean;
  /** Latest authoritative runtime state; absent on older task API versions. */
  status?: string;
  /** Server-recorded run timing used for live employee elapsed time. */
  startedAt?: string | null;
  finishedAt?: string | null;
  elapsedMs?: number;
  createdAt: string | null;
  updatedAt: string | null;
};

/** One entry in a task's unified timeline; the `payload` shape depends on `type`. */
export type TaskTimelineEntry = {
  eventId: number;
  /** Monotonic persisted event order used when reconciling task snapshots. */
  sequence?: number;
  type: string;
  executionId: string | null;
  /** Work item this event concerns, including earlier worker executions and rework. */
  workItemId?: string | null;
  createdAt: string;
  payload: Record<string, unknown>;
};

/** The task view returned by the task API: metadata, execution sessions and timeline. */
export type TaskView = {
  taskId: string;
  title: string;
  goal: string | null;
  projectPath: string | null;
  projectPaths?: string[];
  /** Stable database identity for project filtering, including similarly named projects. */
  projectId?: string | null;
  /** User-facing project label; falls back to projectPath when unavailable. */
  projectName?: string | null;
  provider: LLMProvider | null;
  status: string;
  /** Effective permission mode for boss and writable worker turns; defaults to acceptEdits. */
  permissionMode?: PermissionMode;
  /** Actual Boss state reported by the server, never inferred from message age. */
  bossStatus?: 'idle' | 'running' | 'waiting_approval';
  /** Live task activity, including scheduler planning/merging; historical phases cannot mark it busy. */
  isRunning?: boolean;
  /** Persisted maximum simultaneous workers for this task. */
  maxConcurrency?: number;
  /** Last persisted event sequence and task revision for snapshot reconciliation. */
  sequence?: number;
  revision?: number;
  primarySessionId: string | null;
  createdAt: string | null;
  updatedAt: string | null;
  executions: TaskExecution[];
  timeline: TaskTimelineEntry[];
  /** Delegated work items (milestone 3+). */
  workItems: WorkItemView[];
  /** Aggregated delegated token usage for the task. */
  cost: TaskCostView;
  latestHandoff: {
    summary: string;
    fromProvider: LLMProvider | null;
    toProvider: LLMProvider;
    createdAt: string | null;
  } | null;
  /** Role snapshots selected when the task was created; legacy tasks omit this field. */
  selectedRoles?: TaskRoleTemplate[];
  /** Server-owned automatic planning and execution state for tasks created from a goal. */
  autoConfiguration?: {
    status: 'planning' | 'running' | 'failed' | 'paused' | 'completed' | 'needs_configuration';
    /** Roles chosen by the planner that must be manually configured before execution. */
    requiredRoleIds?: string[];
    mode: 'solo' | 'team' | null;
    error: string | null;
  } | null;
};

//----------------- PROJECT OFFICE ROLES ------------
/** A reusable role profile that can join tasks in any project. */
/** Standardized work discipline a role can claim; ordered priorities decide who does what first. */
export type TaskDiscipline = 'design' | 'implement' | 'diagnose' | 'verify' | 'review' | 'document' | 'research' | 'operate';

/** Reusable role template: identity, ordered disciplines and Agent fallback chain. */
export type TaskRoleTemplate = {
  /** Preferred parallel workers and hard role-wide limit (also constrained globally). */
  workCoreCount?: number;
  maxConcurrency?: number;
  roleId: string;
  /** Built-in jobs always exist and inherit the global agent unless explicitly overridden. */
  builtin?: boolean;
  /** Whether this role has an explicit execution configuration instead of inheriting the default. */
  agentOverride?: boolean;
  /** Kept for compatibility with role profiles created before global roles. */
  projectId?: string | null;
  presetId?: string | null;
  animalId?: string;
  /** Optional pixel outfit; auto follows the role's job, while none removes accessories. */
  accessory?: 'auto' | 'none' | 'leader' | 'engineer' | 'designer' | 'reviewer';
  /** User-selected visual rank; absent uses the job's default background. */
  level?: 1 | 2 | 3;
  name: string;
  responsibility: string;
  kind: 'boss' | 'worker' | 'solo';
  provider: LLMProvider | null;
  /** Null follows the matching default agent or this agent's own model default. */
  model: string | null;
  /** Current effective preference, without changing the persisted model override. */
  effectiveModel?: string | null;
  /** Optional memo displayed wherever this role appears. */
  note?: string;
  /** Saved API credential profile, independent of existing client accounts. */
  credentialId?: string | null;
  effort?: string | null;
  fastMode?: boolean;
  openCodeServerId: string | null;
  /** Ordered Agent fallback chain; the first entry mirrors the scalar provider fields. */
  agents?: RoleAgentConfig[];
  /** Ordered work disciplines, highest priority first; empty means no preference. */
  disciplines?: TaskDiscipline[];
  createdAt: string;
  updatedAt: string;
};

/** One Agent in a role's ordered fallback chain, used in order when the current Agent is exhausted. */
export type RoleAgentConfig = {
  provider: LLMProvider;
  model: string | null;
  credentialId?: string | null;
  openCodeServerId?: string | null;
  effort?: string | null;
  fastMode?: boolean;
};

/** Server-defined job and default animal used when creating a reusable role. */
export type TaskRolePreset = {
  id: string;
  name: string;
  kind: TaskRoleTemplate['kind'];
  responsibility: string;
  animalId: string;
};

/** A selectable animal identity from the server's role catalog. */
export type TaskRoleAnimal = { id: string; name: string };

/** Default execution settings inherited by built-in roles across every project. */
export type TaskDefaultAgent = {
  provider: LLMProvider | null;
  /** Saved API credential profile; null uses an existing Agent account. */
  credentialId?: string | null;
  model: string | null;
  openCodeServerId: string | null;
  effort: string | null;
  fastMode: boolean;
  /** Preferred parallel workers inherited by built-in roles that follow the global config. */
  workCoreCount: number;
  /** Hard per-role concurrency inherited by built-in roles that follow the global config. */
  maxConcurrency: number;
  /** Ordered Agent fallback chain for global office roles. */
  agents?: RoleAgentConfig[];
};

/** Quota and actual execution usage for the reusable role detail view. */
export type TaskRoleDetail = {
  role: TaskRoleTemplate;
  quota: { state: 'ready' | 'tired' | 'exhausted' | 'unknown'; fatiguePercent: number | null; resetsAt: number | null; recoveryAt: number | null; source: string };
  projects: Array<{ projectId: string | null; projectName: string | null; projectPath?: string | null; taskIds: string[]; tokensUsed: number; usageUnknown: boolean }>;
  totalTokensUsed: number;
  usageUnknown: boolean;
};

/**
 * A user requirement for one role/agent, scoped globally (`projectId` null) or to a single
 * project. `trigger` is an optional free-text condition; empty means it always applies.
 */
export type AgentRequirement = {
  requirementId: string;
  roleId: string;
  projectId: string | null;
  trigger: string;
  content: string;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
};

/** Reusable skill Markdown generated from a task; path is supplied only after saving. */
export type TaskSkillView = { name: string; relativePath: string; content: string; path?: string };

/** Lifecycle state of one delegated work item. */
export type WorkItemStatus =
  | 'pending'
  | 'running'
  | 'delivered'
  | 'accepted'
  | 'failed'
  | 'cancelled'
  | 'interrupted';

/** The worker's returned result for one work item. */
export type WorkItemDelivery = {
  summary: string | null;
  files: string | null;
  tests: string | null;
  risks: string | null;
  blockers: string | null;
};

/** One delegated work item as the collaboration panel renders it. */
export type WorkItemView = {
  workItemId: string;
  taskId: string;
  /** Stable selected role identity supplied by newer task APIs. */
  roleId?: string | null;
  title: string;
  goal: string | null;
  acceptance: string | null;
  scope: string | null;
  dependencies: string[];
  resultFormat: string | null;
  canModifyRepo: boolean;
  status: WorkItemStatus;
  /** Planned work discipline; absent on work items created before priorities existed. */
  discipline?: TaskDiscipline | null;
  assigneeSessionId: string | null;
  provider: LLMProvider | null;
  model: string | null;
  /** Pinned OpenCode instance; absent means the execution target cannot be verified. */
  openCodeServerId?: string | null;
  /** Active isolated API profile after handoffs; null uses the existing Agent account. */
  credentialId?: string | null;
  worktreePath: string | null;
  branch: string | null;
  delivery: WorkItemDelivery | null;
  runAttempts: number;
  /** True while the assigned provider run is actually live. */
  isRunning: boolean;
  /** Server-recorded attempt timing used for live employee elapsed time. */
  startedAt?: string | null;
  finishedAt?: string | null;
  elapsedMs?: number;
  createdAt: string;
  updatedAt: string;
};

/** Aggregated delegated token usage for a task. */
export type TaskCostView = {
  taskId: string;
  tokensUsed: number;
  /** True when at least one provider in the task cannot report exact usage. */
  anyUsageUnknown: boolean;
};

//----------------- DELIVERY SUMMARY ------------

/** One command executed during final integration validation, with its raw pass/fail result. */
export type OfficeDeliveryGate = {
  command: string;
  result: string;
};

/** One delivered work item inside the final report card: who delivered what, plus its changed files and tests. */
export type OfficeDeliveryMember = {
  workItemId: string | null;
  roleId: string | null;
  roleName: string | null;
  title: string;
  goal: string | null;
  status: string;
  summary: string | null;
  /** Delivery file rows split one per line, in the same format the worker reported them. */
  files: string[];
  tests: string | null;
};

/** Structured final delivery report rendered as a scannable card; markdown content stays as the export fallback. */
export type OfficeDeliverySummary = {
  goal: string | null;
  validation: {
    status: string;
    summary: string;
    gates: OfficeDeliveryGate[];
  };
  members: OfficeDeliveryMember[];
};

// ---------------------------

/** Persisted history row retaining the execution and role that originally authored it. */
export type TaskHistoryMessage = NormalizedMessage & { executionId: string; roleInTask: string; authorName?: string; authorRoleId?: string | null; authorAnimalId?: string | null; authorNote?: string; workItemId?: string | null;
  /** Model and reasoning settings recorded for the original turn, independent of current role edits. */
  model?: string | null;
  effort?: string | null;
  fastMode?: boolean | null;
  /** Actual credential brand of the original execution, independent of its runtime protocol. */
  credentialKind?: CredentialProfileKind | null;
  /** Real delegated work from planning output or persisted work items; never inferred reasoning. */
  delegations?: Array<{ roleId: string | null; animalId: string | null; name: string; note: string; workItemId: string | null; goal: string }>;
  /** Structured final report attached to the boss delivery row, so the office can render result modules instead of a wall of markdown. */
  deliverySummary?: OfficeDeliverySummary;
};

/** Unified history response; unavailable executions are reported without losing loaded history. */
export type TaskHistoryView = { messages: TaskHistoryMessage[]; errors: Array<{ executionId: string; message: string }> };

/** Tool request routed only to its originating execution session. */
export type TaskApproval = { requestId: string; executionId: string; workItemId: string | null; provider: LLMProvider; toolName: string; input?: unknown; /** Resource patterns requested by the native runtime, even when tool input is empty. */ context?: unknown; receivedAt: string; runId: string | null };

/** One recorded attempt, used in worker details and logs. */
export type WorkItemRunView = { runId: string; status: string; provider: LLMProvider | null; tokensUsed: number; usageUnknown: boolean; error: string | null; startedAt: string; finishedAt: string | null };

/** A worktree's actual changed files and unified patch for delivery inspection. */
export type WorkItemChangesView = { files: Array<{ path: string; status: string }>; diff: string };

/** One persisted 员工工作志 record: a delivered work item with its auto-derived tags. */
export type WorkRecordView = {
  recordId: string;
  taskId: string;
  workItemId: string | null;
  /** Employee display name captured at delivery time. */
  employeeName: string | null;
  provider: LLMProvider | null;
  title: string;
  summary: string | null;
  files: string | null;
  tests: string | null;
  tags: string[];
  projectPath: string | null;
  /** Obsidian note path; null when the vault write failed or the vault is unset. */
  vaultPath: string | null;
  /** null | stored | unavailable | failed — outcome of the ai-memory mirror. */
  aiMemoryMirror: string | null;
  tokensUsed: number;
  createdAt: string;
};

/** One tag aggregated across work records, with its use count. */
export type WorkRecordTagView = {
  tag: string;
  count: number;
  /** Vault path of the tag's 技术手册 page; null when the vault write is pending or failed. */
  manualPath?: string | null;
};

/** Resolved Obsidian vault/ai-memory configuration shown in the office UI. */
export type OfficeMemorySettings = {
  /** Effective Obsidian vault directory; null when none is configured. */
  vaultPath: string | null;
  /** True when the path came from an explicit user preference rather than the default. */
  vaultConfigured: boolean;
  vaultWritable: boolean;
  aiMemory: {
    /** Server URL that would be used, or null when detection is unavailable. */
    serverUrl: string | null;
    /** True when the last probe reached the ai-memory server. */
    reachable: boolean;
  };
};

/** The execution session a task switch moved the task's main agent onto. */
export type TaskSwitchResult = {
  taskId: string;
  sessionId: string;
  provider: LLMProvider;
  projectPath: string;
  sessionName: string;
  /** True when an existing execution session for the target agent was resumed. */
  reused: boolean;
};

/** One archived session as returned by the archive API, carrying its own project identity because the owning project may itself be archived. */
export type ArchivedSessionListItem = {
  sessionId: string;
  provider: LLMProvider;
  projectId: string | null;
  projectPath: string | null;
  projectDisplayName: string;
  sessionTitle: string;
  createdAt: string | null;
  updatedAt: string | null;
  lastActivity: string | null;
  isProjectArchived: boolean;
};

/** The subset of archived-session fields needed to render a recent-conversations row and reopen the session it points at. */
export type RecentConversationListItem = Pick<
  ArchivedSessionListItem,
  'sessionId' | 'provider' | 'projectId' | 'projectDisplayName' | 'sessionTitle' | 'lastActivity'
> & {
  /** Whether the provider transcript is gone, so the row can be marked as unopenable. */
  transcriptMissing?: boolean;
  /** Why the most recent run did not succeed; an unread `error` turns the row's completion dot red. */
  lastRunOutcome?: 'error' | 'interrupted' | null;
};

/**
 * The rename the sidebar currently has open, if any.
 *
 * One value rather than two id/draft pairs, so a project and a session cannot
 * both be mid-rename, and rows can be handed a resolved `isEditing` instead of
 * the raw id — a keystroke then only invalidates the row being renamed.
 *
 * A session rename carries the project that owns it so SidebarProjectList can
 * decide in O(1) which project row the draft belongs to. Without it every row
 * has to be handed the whole value and a keystroke invalidates all of them.
 */
export type ActiveSidebarRename =
  | { target: 'project'; id: string; draft: string }
  | { target: 'session'; id: string; projectId: string; draft: string };

/**
 * The sidebar's pending delete confirmation. One value rather than a pair of
 * nullable states, so a project dialog and a session dialog cannot both be
 * open — they are portalled at the same z-index and would stack. The project
 * variant carries the session count the dialog warns with; the batch variant
 * carries the project whose sessions are being multi-selected.
 */
export type PendingSidebarDeletion =
  | { kind: 'project'; project: Project; sessionCount: number }
  | { kind: 'session'; sessionId: string; sessionTitle: string; isArchived: boolean }
  | { kind: 'batch-sessions'; project: Project }
  | { kind: 'batch-projects' };

/** Whether a TaskMaster MCP server is present and configured for a project, or null while that status is still unknown. */
export type MCPServerStatus = {
  hasMCPServer?: boolean;
  isConfigured?: boolean;
} | null;

// Retained as `name` for backwards compatibility with existing settings
// consumers; the value is populated from `projectId` by normalizeProjectForSettings.
export type SettingsProject = {
  name: string;
  displayName: string;
  fullPath: string;
  path?: string;
};

// ---------------------------

//----------------- SIDEBAR SEARCH ------------

/** Full result set of a conversation search, combining per-project message matches, session-title matches, the total match count and the query that produced them. */
export type ConversationSearchResults = {
  results: ConversationProjectResult[];
  titleResults: SessionTitleSearchResult[];
  totalMatches: number;
  query: string;
};

/** Progress of an in-flight conversation search, reported as the number of projects scanned out of the total so the UI can show how far the scan has got. */
export type SearchProgress = {
  scannedProjects: number;
  totalProjects: number;
};

/** One session whose title matched a conversation search, carrying enough project and session identity to open that session directly. */
export type SessionTitleSearchResult = {
  sessionId: string;
  provider: string;
  projectId: string | null;
  projectDisplayName: string;
  sessionTitle: string;
  lastActivity: string | null;
};

/** All conversation matches found inside a single project during a search, grouped so the results can be rendered under one project heading. */
export type ConversationProjectResult = {
  // Emitted by the provider search service so the sidebar can map a
  // match back to the Project in its current state by projectId.
  projectId: string | null;
  projectName: string;
  projectDisplayName: string;
  sessions: ConversationSession[];
};

/** One session within a ConversationProjectResult, pairing the session's summary with the individual message matches found in it. */
type ConversationSession = {
  sessionId: string;
  sessionSummary: string;
  provider?: string;
  matches: ConversationMatch[];
};

/** A single matching message from a conversation search, holding the author role, the surrounding snippet and the ranges to highlight inside that snippet. */
type ConversationMatch = {
  role: string;
  snippet: string;
  highlights: SnippetHighlight[];
  timestamp: string | null;
  provider?: string;
  messageUuid?: string | null;
};

/** A start/end character range within a search-result snippet that should be visually marked as the matched text. */
type SnippetHighlight = {
  start: number;
  end: number;
};

// ---------------------------

//----------------- PROVIDER SKILLS ------------

/** The LLM provider whose skills are being listed, uploaded or deleted; use it to target the provider-specific skills endpoints. */
export type SkillsProvider = LLMProvider;

/** Where a skill was discovered - the user's home directory, a project, a plugin, the repository, an admin location, or the built-in system set - used to group, order and label skills and to decide whether one can be deleted. */
export type SkillsScope = 'user' | 'project' | 'plugin' | 'repo' | 'admin' | 'system';

/** A project workspace whose skills can be listed or added to, identified by `projectId` with optional display name and path; passed into the skills settings UI as the list of selectable project scopes. */
export type SkillsProject = {
  projectId: string;
  displayName?: string;
  fullPath?: string;
  path?: string;
};

/** One skill available to a provider, carrying its slash command, description, originating scope and source path plus the owning plugin or project when it came from one. */
export type ProviderSkill = {
  provider: SkillsProvider;
  name: string;
  description: string;
  command: string;
  scope: SkillsScope;
  sourcePath: string;
  pluginName?: string;
  pluginId?: string;
  projectDisplayName?: string;
  projectPath?: string;
};

/** One skill to upload, holding its SKILL.md content, the directory and file names to write it under, and any accompanying base64-encoded support files. */
export type ProviderSkillCreateEntryPayload = {
  content: string;
  directoryName?: string;
  fileName?: string;
  files?: Array<{
    relativePath: string;
    content: string;
    encoding: 'base64';
  }>;
};

// ---------------------------

//----------------- TASK MASTER ------------

/** Identifier of a TaskMaster task or subtask, which TaskMaster may emit as either a number or a string. */
export type TaskId = string | number;

/** One task as returned by TaskMaster, including its status, priority, dependencies, implementation details and nested subtasks. */
export type TaskMasterTask = {
  id: TaskId;
  title: string;
  description?: string;
  status?: TaskStatus;
  priority?: TaskPriority;
  details?: string;
  testStrategy?: string;
  parentId?: TaskId;
  dependencies?: TaskId[];
  subtasks?: TaskMasterTask[];
  createdAt?: string;
  updatedAt?: string;
  [key: string]: unknown;
};

/** A minimal pointer to a task, used by callbacks that only need its id and title rather than the full task record. */
export type TaskReference = {
  id: TaskId;
  title?: string;
  [key: string]: unknown;
};

/** A task handed to a click handler, which may be either a complete TaskMasterTask or a lightweight TaskReference. */
export type TaskSelection = TaskMasterTask | TaskReference;

/** A product-requirements document in a project's TaskMaster directory, used both for listing PRDs and for editing their content. */
export type PrdFile = {
  name: string;
  content?: string;
  isExisting?: boolean;
  modified?: string;
  created?: string;
  path?: string;
  size?: number;
  [key: string]: unknown;
};

/** The TaskMaster section of a project record, describing whether the project has been initialised and the status metadata TaskMaster reports for it. */
export type TaskMasterProjectInfo = {
  hasTaskmaster?: boolean;
  status?: string;
  metadata?: Record<string, unknown>;
  [key: string]: unknown;
};

/** A Project augmented with the flattened TaskMaster fields (configured flag, status and task counts) that the task board and its callers read directly. */
export type TaskMasterProject = Project & {
  taskMasterConfigured?: boolean;
  taskMasterStatus?: string;
  taskCount?: number;
  completedCount?: number;
  taskmaster?: TaskMasterProjectInfo;
};




/** The layout the task board is currently rendering: kanban columns, a flat list, or a grid. */
export type TaskBoardView = 'kanban' | 'list' | 'grid';

/** The task field the board is currently sorted by. */
export type TaskBoardSortField = 'id' | 'title' | 'status' | 'priority' | 'updated';

/** The direction of the task board's current sort, ascending or descending. */
export type TaskBoardSortOrder = 'asc' | 'desc';

/** One column of the kanban board, pairing its status and display colours with the tasks that belong to it. */
export type TaskKanbanColumn = {
  id: string;
  title: string;
  status: string;
  color: string;
  headerColor: string;
  tasks: TaskMasterTask[];
};

/** A TaskMaster task's lifecycle state; the known values are enumerated and the string fallback tolerates statuses added by newer TaskMaster releases. */
type TaskStatus =
  | 'pending'
  | 'in-progress'
  | 'done'
  | 'review'
  | 'blocked'
  | 'deferred'
  | 'cancelled'
  | string;

/** A TaskMaster task's priority; high, medium and low are the known values and the string fallback tolerates anything else TaskMaster emits. */
type TaskPriority = 'high' | 'medium' | 'low' | string;

//----------------- ROLE API KEY CONFIGURATION ------------
/** API endpoint families supported by isolated role execution profiles. */
export type CredentialProfileKind = 'opencode-go' | 'opencode-zen' | 'deepseek' | 'glm' | 'openai-compatible';

/** Result of the last real connectivity check of an API profile's key and default model. */
export type CredentialProfileVerification = {
  status: 'ok' | 'error' | 'unknown';
  message: string | null;
  checkedAt: string | null;
};

/** User-owned API configuration metadata; secrets are never returned to the browser. */
export type CredentialProfile = {
  credentialId: string;
  name: string;
  kind: CredentialProfileKind;
  plan: string | null;
  baseUrl: string;
  models: string[];
  defaultModel: string;
  maskedKey: string;
  configured: boolean;
  createdAt: string;
  updatedAt: string;
  verification: CredentialProfileVerification;
};

/** Authoritative quota windows (or a monetary balance) for a saved API profile; providers without an API return unavailable with a short reason. */
export type CredentialProfileQuota = {
  status: 'available' | 'credentials_unavailable' | 'unauthorized' | 'no_subscription' | 'unavailable';
  windows: Array<{ id: 'rolling' | 'weekly' | 'monthly'; usedPercent: number; resetsAt: number | null }>;
  /** Short provider-specific explanation shown when quota cannot be read. */
  reason?: string | null;
  /** Monetary account balance for providers that expose one instead of usage windows, e.g. DeepSeek. */
  balance?: { currency: string; total: string } | null;
};

/** A new API profile; updates omit apiKey to retain the encrypted existing key. */
export type CredentialProfileInput = {
  name: string;
  kind: CredentialProfileKind;
  plan?: string | null;
  baseUrl?: string;
  models?: string[];
  defaultModel?: string;
  apiKey?: string;
};

/** Server-maintained endpoint and model defaults for a provider and subscription plan. */
export type CredentialProfilePreset = {
  id: string;
  name: string;
  kind: CredentialProfileKind;
  plan: string | null;
  baseUrl: string;
  models: string[];
  defaultModel: string;
};
