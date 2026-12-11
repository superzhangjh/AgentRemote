import { useEffect, useState } from 'react';
import { KeyRound, LogIn } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { Badge, Button, LLMProviderLogo } from '@/shared/ui';
import { api } from '@/shared/api';
import { readEnabledProviders, writeEnabledProviders } from '@/shared/selectedProvider';
import { subscribeToUserPreferences } from '@/shared/userSettings';
import SettingsToggle from '@/modules/settings/SettingsToggle';
import type { AgentProvider, ProviderAuthStatus, ProviderCredentials } from '@/shared/types';

type AccountContentProps = {
  agent: AgentProvider;
  authStatus: ProviderAuthStatus;
  onLogin: () => void;
};

type AgentVisualConfig = {
  name: string;
  bgClass: string;
  borderClass: string;
  textClass: string;
  subtextClass: string;
  buttonClass: string;
  description?: string;
};

const agentConfig: Record<AgentProvider, AgentVisualConfig> = {
  claude: {
    name: 'Claude',
    bgClass: 'bg-blue-50 dark:bg-blue-900/20',
    borderClass: 'border-blue-200 dark:border-blue-800',
    textClass: 'text-blue-900 dark:text-blue-100',
    subtextClass: 'text-blue-700 dark:text-blue-300',
    buttonClass: 'bg-blue-600 hover:bg-blue-700 active:bg-blue-800',
  },
  cursor: {
    name: 'Cursor',
    bgClass: 'bg-purple-50 dark:bg-purple-900/20',
    borderClass: 'border-purple-200 dark:border-purple-800',
    textClass: 'text-purple-900 dark:text-purple-100',
    subtextClass: 'text-purple-700 dark:text-purple-300',
    buttonClass: 'bg-purple-600 hover:bg-purple-700 active:bg-purple-800',
  },
  codex: {
    name: 'Codex',
    bgClass: 'bg-muted/50',
    borderClass: 'border-gray-300 dark:border-gray-600',
    textClass: 'text-gray-900 dark:text-gray-100',
    subtextClass: 'text-gray-700 dark:text-gray-300',
    buttonClass: 'bg-gray-800 hover:bg-gray-900 active:bg-gray-950 dark:bg-gray-700 dark:hover:bg-gray-600 dark:active:bg-gray-500',
  },
  gemini: {
    name: 'Gemini',
    description: 'Gemini CLI coding assistant',
    bgClass: 'bg-sky-50 dark:bg-sky-900/20',
    borderClass: 'border-sky-200 dark:border-sky-800',
    textClass: 'text-sky-900 dark:text-sky-100',
    subtextClass: 'text-sky-700 dark:text-sky-300',
    buttonClass: 'bg-sky-600 hover:bg-sky-700 active:bg-sky-800',
  },
  antigravity: {
    name: 'Antigravity',
    description: 'Google Antigravity 桌面 Agent',
    bgClass: 'bg-gradient-to-br from-blue-50 to-red-50 dark:from-blue-950/20 dark:to-red-950/20',
    borderClass: 'border-blue-200 dark:border-blue-900',
    textClass: 'text-blue-950 dark:text-blue-50',
    subtextClass: 'text-blue-800/80 dark:text-blue-200/80',
    buttonClass: 'bg-gradient-to-r from-blue-600 to-red-500 hover:from-blue-700 hover:to-red-600 active:from-blue-800 active:to-red-700',
  },
  opencode: {
    name: 'OpenCode',
    description: 'OpenCode CLI assistant',
    bgClass: 'bg-zinc-50 dark:bg-zinc-900/20',
    borderClass: 'border-zinc-200 dark:border-zinc-700',
    textClass: 'text-zinc-900 dark:text-zinc-100',
    subtextClass: 'text-zinc-700 dark:text-zinc-300',
    buttonClass: 'bg-zinc-900 hover:bg-zinc-800 active:bg-zinc-950 dark:bg-zinc-700 dark:hover:bg-zinc-600',
  },
  kiro: {
    name: 'Kiro',
    description: 'Kiro CLI (formerly Amazon Q Developer CLI)',
    bgClass: 'bg-emerald-50 dark:bg-emerald-900/20',
    borderClass: 'border-emerald-200 dark:border-emerald-800',
    textClass: 'text-emerald-900 dark:text-emerald-100',
    subtextClass: 'text-emerald-700 dark:text-emerald-300',
    buttonClass: 'bg-emerald-600 hover:bg-emerald-700 active:bg-emerald-800',
  },
  geminiweb: {
    name: 'Gemini Web',
    description: 'Gemini 网页版（浏览器桥，走订阅额度，无需本地 CLI）',
    bgClass: 'bg-sky-50 dark:bg-sky-900/20',
    borderClass: 'border-sky-200 dark:border-sky-800',
    textClass: 'text-sky-900 dark:text-sky-100',
    subtextClass: 'text-sky-700 dark:text-sky-300',
    buttonClass: 'bg-sky-600 hover:bg-sky-700 active:bg-sky-800',
  },
};

/** Parses an API response, turning the SPA fallback's HTML into a clear error. */
async function readJsonResponse(response: Response): Promise<unknown> {
  const contentType = response.headers.get('content-type') ?? '';
  if (!contentType.includes('application/json')) {
    throw new Error('服务端没有返回 JSON，可能是后台服务尚未重新构建并重启（路由不存在）。');
  }
  return response.json();
}

/** Rendered by AgentCategoryContentSection for the "account" category to show sign-in state for one provider. */
export default function AccountContent({ agent, authStatus, onLogin }: AccountContentProps) {
  const { t } = useTranslation('settings');
  const config = agentConfig[agent];

  // The server-stored API keys for this provider (masked); null until loaded.
  const [credentials, setCredentials] = useState<ProviderCredentials | null>(null);
  // The API key the user is typing; cleared after a successful save.
  const [apiKey, setApiKey] = useState('');
  // In-flight flags so the key form cannot be submitted twice.
  const [isSaving, setIsSaving] = useState(false);
  const [isClearing, setIsClearing] = useState(false);
  // Inline result of the last key action.
  const [keyError, setKeyError] = useState<string | null>(null);
  const [keyNotice, setKeyNotice] = useState<string | null>(null);
  // Whether chat may offer this agent; follows the shared preference so the
  // toggle and every other picker stay in sync.
  const [agentEnabled, setAgentEnabled] = useState(() => readEnabledProviders().includes(agent));

  useEffect(() => subscribeToUserPreferences(() => {
    setAgentEnabled(readEnabledProviders().includes(agent));
  }), [agent]);

  const enabledProviders = readEnabledProviders();
  const canDisable = !agentEnabled || enabledProviders.length > 1;
  const toggleAgentEnabled = (next: boolean) => {
    const enabled = readEnabledProviders();
    if (next) {
      writeEnabledProviders([...enabled, agent]);
      return;
    }
    // Keep one agent available so new conversations always have a runtime.
    if (enabled.length <= 1) return;
    writeEnabledProviders(enabled.filter((provider) => provider !== agent));
  };

  useEffect(() => {
    let cancelled = false;
    setKeyError(null);
    setKeyNotice(null);
    void (async () => {
      try {
        const response = await api.providers.credentials();
        const payload = await readJsonResponse(response) as { data?: ProviderCredentials[] };
        if (cancelled) {
          return;
        }
        setCredentials(payload.data?.find((entry) => entry.provider === agent) ?? null);
      } catch {
        if (!cancelled) {
          setCredentials(null);
        }
      }
    })();
    return () => { cancelled = true; };
  }, [agent]);

  const saveApiKey = async () => {
    if (!apiKey.trim()) {
      return;
    }
    setIsSaving(true);
    setKeyError(null);
    setKeyNotice(null);
    try {
      const response = await api.providers.setProviderCredentials(agent, { apiKey: apiKey.trim() });
      const payload = await readJsonResponse(response) as { data?: ProviderCredentials[] };
      if (!response.ok) {
        throw new Error('保存失败');
      }
      setCredentials(payload.data?.find((entry) => entry.provider === agent) ?? null);
      setApiKey('');
      setKeyNotice('已保存，运行时将自动注入该密钥。');
    } catch (error) {
      setKeyError(error instanceof Error ? error.message : String(error));
    } finally {
      setIsSaving(false);
    }
  };

  const clearApiKey = async () => {
    setIsClearing(true);
    setKeyError(null);
    setKeyNotice(null);
    try {
      const response = await api.providers.clearProviderCredentials(agent);
      const payload = await readJsonResponse(response) as { data?: ProviderCredentials[] };
      if (!response.ok) {
        throw new Error('清除失败');
      }
      setCredentials(payload.data?.find((entry) => entry.provider === agent) ?? null);
      setKeyNotice('已清除。');
    } catch (error) {
      setKeyError(error instanceof Error ? error.message : String(error));
    } finally {
      setIsClearing(false);
    }
  };

  return (
    <div className="space-y-6">
      <div className="mb-4 flex items-center gap-3">
        <LLMProviderLogo provider={agent} className="h-6 w-6" />
        <div>
          <h3 className="text-lg font-medium text-foreground">{config.name}</h3>
          <p className="text-sm text-muted-foreground">
            {t(`agents.account.${agent}.description`, {
              defaultValue: config.description || `${config.name} CLI assistant`,
            })}
          </p>
        </div>
      </div>

      <div className="flex items-start justify-between gap-4 rounded-lg border border-border p-4">
        <div className="min-w-0">
          <div className="font-medium text-foreground">在对话中使用此 Agent</div>
          <p className="mt-1 text-sm text-muted-foreground">
            启用后会出现在新建对话和对话内的 Agent 切换中；已有关联会话仍保留在项目下。
          </p>
          {!canDisable && <p className="mt-1 text-xs text-muted-foreground">至少保留一个已启用的 Agent。</p>}
        </div>
        <SettingsToggle
          checked={agentEnabled}
          onChange={toggleAgentEnabled}
          ariaLabel={`启用 ${config.name}`}
          disabled={!canDisable}
        />
      </div>

      <div className={`${config.bgClass} border ${config.borderClass} rounded-lg p-4`}>
        <div className="space-y-4">
          <div className="flex items-center gap-3">
            <div className="flex-1">
              <div className={`font-medium ${config.textClass}`}>
                {t('agents.connectionStatus')}
              </div>
              <div className={`text-sm ${config.subtextClass}`}>
                {authStatus.loading ? (
                  t('agents.authStatus.checkingAuth')
                ) : authStatus.authenticated ? (
                  t('agents.authStatus.loggedInAs', {
                    email: authStatus.email || t('agents.authStatus.authenticatedUser'),
                  })
                ) : (
                  t('agents.authStatus.notConnected')
                )}
              </div>
            </div>
            <div>
              {authStatus.loading ? (
                <Badge variant="secondary" className="bg-muted">
                  {t('agents.authStatus.checking')}
                </Badge>
              ) : authStatus.authenticated ? (
                <Badge variant="secondary" className="bg-green-100 text-green-800 dark:bg-green-900/30 dark:text-green-300">
                  {t('agents.authStatus.connected')}
                </Badge>
              ) : (
                <Badge variant="secondary" className="bg-gray-100 text-gray-800 dark:bg-gray-800 dark:text-gray-300">
                  {t('agents.authStatus.disconnected')}
                </Badge>
              )}
            </div>
          </div>

          {authStatus.method !== 'api_key' && (
            <div className="border-t border-border/50 pt-4">
              <div className="flex items-center justify-between">
                <div>
                  <div className={`font-medium ${config.textClass}`}>
                    {authStatus.authenticated ? t('agents.login.reAuthenticate') : t('agents.login.title')}
                  </div>
                  <div className={`text-sm ${config.subtextClass}`}>
                    {authStatus.authenticated
                      ? t('agents.login.reAuthDescription')
                      : t('agents.login.description', { agent: config.name })}
                  </div>
                </div>
                <Button
                  onClick={onLogin}
                  className={`${config.buttonClass} text-white`}
                  size="sm"
                >
                  <LogIn className="mr-2 h-4 w-4" />
                  {authStatus.authenticated ? t('agents.login.reLoginButton') : t('agents.login.button')}
                </Button>
              </div>
            </div>
          )}

          {authStatus.error && (
            <div className="border-t border-border/50 pt-4">
              <div className="text-sm text-red-600 dark:text-red-400">
                {t('agents.error', { error: authStatus.error })}
              </div>
            </div>
          )}
        </div>
      </div>

      {/* Server-stored API key: lets this provider run headless without a
          desktop login. Antigravity has no API-key mode, so it only shows the
          app's own sign-in state above. */}
      {agent !== 'antigravity' && (
      <div className="rounded-lg border border-border p-4">
        <div className="flex items-center gap-2">
          <KeyRound className="h-4 w-4 text-muted-foreground" />
          <span className="font-medium text-foreground">API Key（无头运行）</span>
        </div>
        <p className="mt-1 text-sm text-muted-foreground">
          保存在当前服务器上，运行 {config.name} 时自动注入
          {' '}
          <code className="rounded bg-muted px-1 py-0.5 text-xs">
            {credentials?.defaultEnvVar ?? 'API_KEY'}
          </code>
          ，无需登录桌面端或 CLI。
        </p>

        {credentials?.configured && (
          <p className="mt-2 text-xs text-muted-foreground">
            已配置：
            {credentials.entries.map((entry) => `${entry.envVar} ${entry.masked}`).join(' · ')}
          </p>
        )}

        <div className="mt-3 flex gap-2">
          <input
            type="password"
            value={apiKey}
            onChange={(event) => setApiKey(event.target.value)}
            placeholder={`粘贴 ${credentials?.defaultEnvVar ?? 'API Key'}`}
            autoComplete="off"
            className="min-w-0 flex-1 rounded-md border border-border bg-background px-3 py-2 text-sm"
          />
          <Button size="sm" onClick={() => { void saveApiKey(); }} disabled={isSaving || isClearing || !apiKey.trim()}>
            {isSaving ? '保存中…' : '保存'}
          </Button>
          {credentials?.configured && (
            <Button size="sm" variant="outline" onClick={() => { void clearApiKey(); }} disabled={isSaving || isClearing}>
              {isClearing ? '清除中…' : '清除'}
            </Button>
          )}
        </div>

        {keyError && <p className="mt-2 text-xs text-red-600 dark:text-red-400">{keyError}</p>}
        {keyNotice && <p className="mt-2 text-xs text-emerald-600 dark:text-emerald-400">{keyNotice}</p>}
      </div>
      )}
    </div>
  );
}
