import { clsx, type ClassValue } from 'clsx';
import { twMerge } from 'tailwind-merge';

import type { Project, ProjectSession } from '@/shared/types';

//----------------- DEPLOYMENT MODE ------------

/**
 * Indicates whether the app runs in Platform mode (hosted) or OSS mode (self-hosted).
 * Read it to hide or gate features that only exist in one of the two deployments.
 */
export const IS_PLATFORM = import.meta.env?.VITE_IS_PLATFORM === 'true';

// ---------------------------

//----------------- TAILWIND CLASS COMPOSITION ------------

/**
 * Merges conditional class names and resolves conflicting Tailwind utilities so the
 * last-specified utility wins. Use it for every className built from props or state.
 */
export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

// ---------------------------

//----------------- ANDROID PAGE BACK ------------

// Only mounted page layers participate; dialogs outrank the underlying workspace.
const nativeBackHandlers = new Set<{ handleBack: () => boolean; priority: number }>();
const nativeBackBridge = {
  handleBack(): boolean {
    const layers = [...nativeBackHandlers].reverse().sort((left, right) => right.priority - left.priority);
    return layers.some((layer) => layer.handleBack());
  },
};

/**
 * Used by project-workspace, code-editor and shared dialogs for page-level Android back.
 * Returning true consumes the gesture; false lets the shell exit at the list root.
 * Higher priorities close dialogs/settings/editors before the workspace. Removing
 * the last layer removes the bridge, so older or unloaded pages use shell fallback.
 */
export function registerNativeBackHandler(handleBack: () => boolean, priority = 0): () => void {
  const global = window as Window & { AgentRemoteBackBridge?: typeof nativeBackBridge };
  const layer = { handleBack, priority };
  nativeBackHandlers.add(layer);
  global.AgentRemoteBackBridge = nativeBackBridge;
  return () => {
    nativeBackHandlers.delete(layer);
    if (nativeBackHandlers.size === 0 && global.AgentRemoteBackBridge === nativeBackBridge) {
      delete global.AgentRemoteBackBridge;
    }
  };
}

// ---------------------------

//----------------- CLIPBOARD ------------

/**
 * Copies text with `document.execCommand`, the only path that works in browsers or
 * contexts where the async Clipboard API is unavailable. Private to `copyTextToClipboard`.
 */
function fallbackCopyToClipboard(text: string): boolean {
  if (!text || typeof document === 'undefined') {
    return false;
  }

  const textarea = document.createElement('textarea');
  textarea.value = text;
  textarea.setAttribute('readonly', '');
  textarea.style.position = 'fixed';
  textarea.style.opacity = '0';
  textarea.style.pointerEvents = 'none';

  document.body.appendChild(textarea);
  textarea.focus();
  textarea.select();

  let copied = false;
  try {
    copied = document.execCommand('copy');
  } catch {
    copied = false;
  } finally {
    document.body.removeChild(textarea);
  }

  return copied;
}

/**
 * Copies text to the clipboard, falling back to a hidden textarea when the Clipboard API
 * is blocked. Resolves to whether the copy succeeded so callers can show copied feedback.
 */
export async function copyTextToClipboard(text: string): Promise<boolean> {
  if (!text) {
    return false;
  }

  let copied = false;

  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      copied = true;
    }
  } catch {
    copied = false;
  }

  if (!copied) {
    copied = fallbackCopyToClipboard(text);
  }

  return copied;
}

// ---------------------------

//----------------- ANDROID DOWNLOAD ------------

/** Sends a same-origin file URL to the Android host for confirmation and background download. */
export function requestNativeDownload(
  url: string,
  fileName: string,
  mimeType?: string,
): boolean {
  if (typeof window === 'undefined') return false;

  const channel = (window as Window & {
    AgentRemoteDownload?: { postMessage: (message: string) => void };
  }).AgentRemoteDownload;
  if (!channel) return false;

  channel.postMessage(JSON.stringify({ url, fileName, mimeType }));
  return true;
}

// ---------------------------

//----------------- NOTIFICATION SOUND ------------

/** localStorage key holding the user's completion-sound preference. Private to the sound helpers. */
const NOTIFICATION_SOUND_ENABLED_STORAGE_KEY = 'notificationSoundEnabled';

/** The browser's AudioContext constructor, including the webkit-prefixed fallback; undefined outside a browser. */
const AudioContextConstructor =
  typeof window !== 'undefined'
    ? window.AudioContext || (window as typeof window & { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
    : undefined;

/** Lazily created and reused, because browsers cap how many AudioContexts a page may open. */
let audioContext: AudioContext | null = null;

/** Reports whether the user has left completion sounds on; defaults to on when unset. */
export const isNotificationSoundEnabled = (): boolean => {
  if (typeof localStorage === 'undefined') {
    return true;
  }

  return localStorage.getItem(NOTIFICATION_SOUND_ENABLED_STORAGE_KEY) !== 'false';
};

/** Persists the user's completion-sound preference; call it from settings toggles. */
export const setNotificationSoundEnabled = (enabled: boolean): void => {
  if (typeof localStorage === 'undefined') {
    return;
  }

  localStorage.setItem(NOTIFICATION_SOUND_ENABLED_STORAGE_KEY, String(enabled));
};

/** Returns the shared AudioContext, creating it on first use. Private to the sound helpers. */
const getAudioContext = (): AudioContext | null => {
  if (!AudioContextConstructor) {
    return null;
  }

  if (!audioContext) {
    audioContext = new AudioContextConstructor();
  }

  return audioContext;
};

/** Schedules one synthesized sine tone on the shared context. Private to `playNotificationSound`. */
const playTone = (
  context: AudioContext,
  frequency: number,
  startsAt: number,
  duration: number,
  peakVolume: number,
): void => {
  const oscillator = context.createOscillator();
  const gain = context.createGain();

  oscillator.type = 'sine';
  oscillator.frequency.setValueAtTime(frequency, startsAt);

  // Shape the volume so the synthesized tone starts and stops cleanly.
  gain.gain.setValueAtTime(0.0001, startsAt);
  gain.gain.exponentialRampToValueAtTime(peakVolume, startsAt + 0.015);
  gain.gain.exponentialRampToValueAtTime(0.0001, startsAt + duration);

  oscillator.connect(gain);
  gain.connect(context.destination);
  oscillator.start(startsAt);
  oscillator.stop(startsAt + duration + 0.02);
};

/**
 * Plays the two-tone notification chime, honouring the user's preference unless `force`
 * is set (settings previews pass `force` so the user can hear the sound while it is off).
 */
export const playNotificationSound = async ({ force = false } = {}): Promise<void> => {
  if (!force && !isNotificationSoundEnabled()) {
    return;
  }

  const context = getAudioContext();
  if (!context) {
    return;
  }

  try {
    if (context.state === 'suspended') {
      await context.resume();
    }

    const now = context.currentTime;
    playTone(context, 740, now, 0.12, 0.075);
    playTone(context, 988, now + 0.11, 0.16, 0.06);
  } catch (error) {
    // Browsers may block audio until the page receives a user gesture.
    console.warn('Unable to play notification sound:', error);
  }
};

/** Plays the chime for a finished assistant turn; named for the chat call site it serves. */
export const playChatCompletionSound = (options = {}): Promise<void> => playNotificationSound(options);

// ---------------------------

//----------------- DOCUMENT TITLE ------------

/** Browser tab title shown when no project or session is selected. Private to the title helpers. */
const DEFAULT_PAGE_TITLE = 'CloudCLI UI';

/**
 * Resolves the human-readable label for a session, accounting for Cursor sessions that
 * carry a `name` instead of the summary the other providers return.
 */
export const getSessionTitle = (session: ProjectSession): string => {
  if (session.__provider === 'cursor') {
    return (session.name as string) || 'Untitled Session';
  }

  return (session.summary as string) || 'New Session';
};

/**
 * Builds the browser tab title for the current selection: the session title when one is
 * open, otherwise the project name, otherwise the app name.
 */
export const getPageTitle = (
  selectedProject: Project | null,
  selectedSession: ProjectSession | null,
): string => {
  if (selectedSession) {
    return getSessionTitle(selectedSession);
  }

  const displayName = selectedProject?.displayName?.trim();
  return displayName ? `${displayName} - ${DEFAULT_PAGE_TITLE}` : DEFAULT_PAGE_TITLE;
};


//----------------- TOKEN COUNT DISPLAY ------------

/**
 * Formats a token count compactly for chip-sized UI (1.2K, 35K, 1.4M). Use it for
 * context-window and token-usage labels so every surface shortens numbers the same way.
 */
export function formatTokenCount(value: number): string {
  if (!Number.isFinite(value) || value <= 0) {
    return '0';
  }

  if (value >= 1_000_000) {
    return `${(value / 1_000_000).toFixed(value >= 10_000_000 ? 0 : 1)}M`;
  }

  if (value >= 10_000) {
    return `${Math.round(value / 1_000)}K`;
  }

  if (value >= 1_000) {
    return `${(value / 1_000).toFixed(1)}K`;
  }

  return value.toLocaleString();
}

// ---------------------------

//----------------- AGENT PRESENTATION ------------
/** Names an actual agent or credential brand without exposing its internal runtime channel. */
export function getAgentDisplayName(kind: string | null | undefined): string {
  const names: Record<string, string> = { codex: 'Codex', opencode: 'OpenCode', claude: 'Claude', cursor: 'Cursor', gemini: 'Gemini', antigravity: 'Antigravity', kiro: 'Kiro', 'opencode-go': 'OpenCode Go', 'opencode-zen': 'OpenCode Zen', deepseek: 'DeepSeek', glm: 'GLM', 'openai-compatible': '自定义 API' };
  return kind ? names[kind] ?? kind : '未配置 Agent';
}

/**
 * Drops the first path segment from a model id so the UI never shows the runtime
 * channel, e.g. `opencode-go/glm-5.3-flash` becomes `glm-5.3-flash`. A model
 * without a prefix is returned unchanged. Private to `formatAgentTuning`.
 */
function shortModelName(model: string | null | undefined): string {
  if (!model) return '';
  const separator = model.indexOf('/');
  return separator === -1 ? model : model.slice(separator + 1);
}

/**
 * Builds the compact execution summary shown beside an office message or a live
 * execution row: the short model name, the effort level, and a `Fast` tag only
 * when fast mode is on. Returns an empty string when no tuning is known. Use it
 * instead of hand-joining model, effort and fast pieces at display sites.
 */
export function formatAgentTuning(model?: string | null, effort?: string | null, fastMode?: boolean | null): string {
  return [shortModelName(model), effort ? `强度 ${effort}` : null, fastMode === true ? 'Fast' : null].filter(Boolean).join(' · ');
}

// ---------------------------

//----------------- OFFICE ROLE PRESENTATION ------------
/**
 * Resolves the label shown for an office role: the user's nickname (stored in the role's
 * `note`) when set, otherwise the role name, otherwise the fallback. Use it wherever a role
 * name is displayed so nicknames stay consistent and are never repeated as a sub-line.
 */
export function roleDisplayName(role: { name?: string | null; note?: string | null } | null | undefined, fallback = ''): string {
  const nickname = role?.note?.trim();
  if (nickname) return nickname;
  return role?.name?.trim() || fallback;
}

// ---------------------------

//----------------- MODEL PICKER GROUPS ------------

/** Groups OpenCode billing channels for chat and office pickers without changing routing values. */
export function groupOpenCodeModels<T extends { value: string }>(options: T[]) {
  const go = options.filter((option) => option.value.startsWith('opencode-go/'));
  const zen = options.filter((option) => option.value.startsWith('opencode/'));
  const other = options.filter((option) => !option.value.startsWith('opencode-go/') && !option.value.startsWith('opencode/'));
  return [
    { key: 'other', label: go.length || zen.length ? '其他模型' : null, options: other },
    { key: 'go', label: 'OpenCode Go', options: go },
    { key: 'zen', label: 'OpenCode Zen', options: zen },
  ].filter((group) => group.options.length > 0);
}
