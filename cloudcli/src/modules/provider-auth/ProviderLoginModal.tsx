import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { X } from 'lucide-react';

import { StandaloneShell } from '@/modules/standalone-shell';
import { api } from '@/shared/api';
import { IS_PLATFORM } from '@/shared/utils';
import type { LLMProvider } from '@/shared/types';

/**
 * For empty shell instances where no project is provided,
 * we use a default project object to ensure the shell can still function.
 * This prevents errors related to missing project data.
 *
 * `projectId` is set to a well-known sentinel ('default') because the empty
 * shell doesn't correspond to any real project row in the database; any API
 * call that routes through this placeholder must tolerate a missing match.
 */
const DEFAULT_PROJECT_FOR_EMPTY_SHELL = {
  projectId: 'default',
  displayName: 'default',
  fullPath: IS_PLATFORM ? '/workspace' : '',
  path: IS_PLATFORM ? '/workspace' : '',
};

type ProviderLoginModalProps = {
  isOpen: boolean;
  onClose: () => void;
  provider?: LLMProvider;
  onComplete?: (exitCode: number) => void;
  customCommand?: string;
  isAuthenticated?: boolean;
};

const getProviderCommand = ({
  provider,
  customCommand,
  isAuthenticated: _isAuthenticated,
}: {
  provider: LLMProvider;
  customCommand?: string;
  isAuthenticated: boolean;
}) => {
  if (customCommand) {
    return customCommand;
  }

  if (provider === 'claude') {
    return 'claude --dangerously-skip-permissions /login';
  }

  if (provider === 'cursor') {
    return 'cursor-agent login';
  }

  if (provider === 'codex') {
    return IS_PLATFORM ? 'codex login --device-auth' : 'codex login';
  }

  if (provider === 'gemini') {
    return 'gemini';
  }

  if (provider === 'antigravity') {
    return 'open -a Antigravity';
  }

  if (provider === 'opencode') {
    return 'opencode auth login';
  }

  return 'claude --dangerously-skip-permissions /login';
};

const getProviderTitle = (provider: LLMProvider) => {
  if (provider === 'claude') return 'Claude CLI Login';
  if (provider === 'cursor') return 'Cursor CLI Login';
  if (provider === 'codex') return 'Codex CLI Login';
  if (provider === 'gemini') return 'Gemini CLI Login';
  if (provider === 'antigravity') return 'Antigravity Login';
  if (provider === 'opencode') return 'OpenCode CLI Login';
  return 'Claude CLI Login';
};

/**
 * Gemini 网页版没有 CLI 登录命令：登录发生在被桥拉起的真实浏览器窗口里。
 * 这里轮询桥的登录态，提供「打开登录窗口」按钮，登录成功后通知调用方。
 */
function GeminiWebLoginPanel({
  onClose,
  onComplete,
  isAuthenticated,
}: {
  onClose: () => void;
  onComplete?: (exitCode: number) => void;
  isAuthenticated: boolean;
}) {
  const { t } = useTranslation();
  const [loggedIn, setLoggedIn] = useState(isAuthenticated);
  const [running, setRunning] = useState<boolean | null>(null);
  const [opening, setOpening] = useState(false);

  useEffect(() => {
    if (loggedIn) return undefined;
    let disposed = false;
    const poll = async () => {
      try {
        const response = await api.providers.geminiWebBridgeHealth();
        const body = (await response.json()) as { success?: boolean; data?: { running?: boolean; loggedIn?: boolean } };
        if (disposed) return;
        setRunning(Boolean(body.data?.running));
        if (body.data?.loggedIn) {
          setLoggedIn(true);
          onComplete?.(0);
        }
      } catch {
        // 桥未就绪时保持轮询。
      }
    };
    void poll();
    const timer = setInterval(poll, 2000);
    return () => {
      disposed = true;
      clearInterval(timer);
    };
  }, [loggedIn, onComplete]);

  const openWindow = async () => {
    setOpening(true);
    try {
      await api.providers.openGeminiWebLogin();
    } catch {
      // 状态轮询会继续反映桥的真实状态。
    } finally {
      setOpening(false);
    }
  };

  return (
    <div className="flex h-3/4 w-full max-w-md flex-col rounded-lg bg-white shadow-xl dark:bg-gray-800 md:m-4">
      <div className="flex items-center justify-between border-b border-gray-200 p-4 dark:border-gray-700">
        <h3 className="text-lg font-semibold text-gray-900 dark:text-white">Gemini Web Login</h3>
        <button
          onClick={onClose}
          className="text-gray-400 transition-colors hover:text-gray-600 dark:hover:text-gray-300"
          aria-label={t('common:misc.closeLoginModal')}
        >
          <X className="h-6 w-6" />
        </button>
      </div>
      <div className="flex flex-1 flex-col gap-4 p-6">
        <p className="text-sm text-gray-600 dark:text-gray-300">
          {t('providerAuth.geminiWeb.description', {
            defaultValue: 'Gemini Web 在 gemini.google.com 上运行。点击下方按钮会在屏幕上打开浏览器窗口：在该窗口完成 Google 登录后，这里会自动检测到登录状态。锁屏或无人值守期间会话依然有效。',
          })}
        </p>
        <div className="flex items-center gap-2 text-sm">
          <span
            className={`inline-block h-2.5 w-2.5 rounded-full ${
              loggedIn ? 'bg-green-500' : running ? 'bg-amber-500' : 'bg-gray-400'
            }`}
            aria-hidden="true"
          />
          <span className="text-gray-700 dark:text-gray-200">
            {loggedIn
              ? t('providerAuth.geminiWeb.loggedIn', { defaultValue: '已登录 Gemini 网页会话' })
              : running
                ? t('providerAuth.geminiWeb.waiting', { defaultValue: '等待在浏览器窗口中完成 Google 登录…' })
                : t('providerAuth.geminiWeb.notRunning', { defaultValue: '桥未运行：点击下方按钮启动并打开登录窗口' })}
          </span>
        </div>
        {!loggedIn && (
          <button
            onClick={() => void openWindow()}
            disabled={opening}
            className="rounded-md bg-blue-600 px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-blue-700 disabled:opacity-60"
          >
            {opening
              ? t('providerAuth.geminiWeb.opening', { defaultValue: '正在打开…' })
              : t('providerAuth.geminiWeb.openButton', { defaultValue: '打开登录窗口' })}
          </button>
        )}
      </div>
    </div>
  );
}

/** Used by the onboarding and settings modules to run a provider's CLI login command in an embedded shell. */
export default function ProviderLoginModal({
  isOpen,
  onClose,
  provider = 'claude',
  onComplete,
  customCommand,
  isAuthenticated = false,
}: ProviderLoginModalProps) {
  const { t } = useTranslation();
  if (!isOpen) {
    return null;
  }

  if (provider === 'geminiweb') {
    return (
      <div className="fixed inset-0 z-[9999] flex items-center justify-center bg-black bg-opacity-50 max-md:items-stretch max-md:justify-stretch">
        <GeminiWebLoginPanel onClose={onClose} onComplete={onComplete} isAuthenticated={isAuthenticated} />
      </div>
    );
  }

  const command = getProviderCommand({ provider, customCommand, isAuthenticated });
  const title = getProviderTitle(provider);

  const handleComplete = (exitCode: number) => {
    onComplete?.(exitCode);
    // Keep the modal open so users can read terminal output before closing.
  };

  return (
    <div className="fixed inset-0 z-[9999] flex items-center justify-center bg-black bg-opacity-50 max-md:items-stretch max-md:justify-stretch">
      <div className="flex h-3/4 w-full max-w-4xl flex-col rounded-lg bg-white shadow-xl dark:bg-gray-800 max-md:m-0 max-md:h-full max-md:max-w-none max-md:rounded-none md:m-4 md:h-3/4 md:max-w-4xl md:rounded-lg">
        <div className="flex items-center justify-between border-b border-gray-200 p-4 dark:border-gray-700">
          <h3 className="text-lg font-semibold text-gray-900 dark:text-white">{title}</h3>
          <button
            onClick={onClose}
            className="text-gray-400 transition-colors hover:text-gray-600 dark:hover:text-gray-300"
            aria-label={t('common:misc.closeLoginModal')}
          >
            <X className="h-6 w-6" />
          </button>
        </div>

        <div className="flex-1 overflow-hidden">
          <StandaloneShell project={DEFAULT_PROJECT_FOR_EMPTY_SHELL} command={command} onComplete={handleComplete} minimal={true} />
        </div>
      </div>
    </div>
  );
}
