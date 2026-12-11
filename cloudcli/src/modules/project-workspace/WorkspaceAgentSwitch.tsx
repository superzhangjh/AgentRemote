import { useEffect, useMemo, useState } from 'react';
import { ChevronDown } from 'lucide-react';
import { useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';

import { LLMProviderLogo } from '@/shared/ui';
import { readEnabledProviders, readSelectedProvider, writeSelectedProvider } from '@/shared/selectedProvider';
import { subscribeToUserPreferences } from '@/shared/userSettings';
import type { ProjectSession, SessionWithProvider } from '@/shared/types';
import { HandoffSessionModal } from '@/modules/sidebar';

const PROVIDER_LABELS: Record<string, string> = {
  claude: 'Claude',
  cursor: 'Cursor',
  codex: 'Codex',
  gemini: 'Gemini',
  geminiweb: 'Gemini Web',
  antigravity: 'Antigravity',
  opencode: 'OpenCode',
};

/** Used by WorkspaceHeader to hand the open conversation to another enabled agent. */
export default function WorkspaceAgentSwitch({ selectedSession }: { selectedSession: ProjectSession | null }) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);
  // The agent that owns the open session, or the agent the next message runs on.
  const [activeProvider, setActiveProvider] = useState(readSelectedProvider);
  // Settings decides which other agents the handoff dialog offers.
  const [enabledProviders, setEnabledProviders] = useState(readEnabledProviders);

  useEffect(() => subscribeToUserPreferences(() => {
    setActiveProvider(readSelectedProvider());
    setEnabledProviders(readEnabledProviders());
  }), []);

  const sessionProvider = selectedSession?.__provider ?? selectedSession?.provider ?? activeProvider;
  const session = useMemo<SessionWithProvider | null>(() => selectedSession
    ? { ...selectedSession, __provider: sessionProvider }
    : null, [selectedSession, sessionProvider]);

  // A new conversation chooses its agent in the empty-state picker; this control
  // only appears once there is a transcript to carry over.
  if (!session) return null;

  const providerLabel = PROVIDER_LABELS[sessionProvider] ?? sessionProvider;
  const hasOtherAgents = enabledProviders.some((provider) => provider !== sessionProvider);

  const completeHandoff = (result: { sessionId: string; provider: SessionWithProvider['__provider'] }) => {
    writeSelectedProvider(result.provider);
    setOpen(false);
    navigate(`/session/${result.sessionId}`);
  };

  return <>
    <button
      type="button"
      onClick={() => setOpen(true)}
      disabled={!hasOtherAgents}
      className="flex h-7 shrink-0 items-center gap-1.5 rounded-lg border border-border/70 bg-background px-2 text-xs font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:cursor-not-allowed disabled:opacity-60"
      aria-label={t('agentSwitch.button', { defaultValue: '切换 Agent：当前 {{provider}}', provider: providerLabel })}
      title={hasOtherAgents
        ? t('agentSwitch.hint', { defaultValue: '把当前对话压缩后交接给另一个已启用的 Agent' })
        : t('agentSwitch.noTargets', { defaultValue: '请先在设置 · Agents 中启用其他 Agent' })}
    >
      <LLMProviderLogo provider={sessionProvider} className="h-3.5 w-3.5" />
      <span className="hidden sm:inline">{t('agentSwitch.label', { defaultValue: '切换 Agent' })}</span>
      <ChevronDown className="h-3 w-3" />
    </button>
    <HandoffSessionModal
      key={session.id}
      session={open ? session : null}
      onCancel={() => setOpen(false)}
      onCompleted={completeHandoff}
      allowTaskSwitch={false}
      t={t}
    />
  </>;
}
