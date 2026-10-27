import { useEffect, useId, useState } from 'react';
import { SlidersHorizontal, X } from 'lucide-react';

import { Dialog, DialogContent, DialogTitle } from '@/shared/ui';
import { api, readApiJson } from '@/shared/api';
import type { CredentialProfile, RoleAgentConfig, TaskDefaultAgent, TaskRoleTemplate } from '@/shared/types';
import { AgentConcurrencyFields } from '@/modules/agent-office/modals/AgentFields';
import { RoleAgentChain, type AgentChainDraft } from '@/modules/agent-office/modals/RoleAgentChain';

function toDraft(config: RoleAgentConfig): AgentChainDraft {
  return {
    provider: config.provider,
    model: config.model ?? '',
    serverId: config.openCodeServerId ?? '',
    credentialId: config.credentialId ?? null,
    effort: config.effort ?? null,
    fastMode: config.fastMode === true,
  };
}

function toConfig(draft: AgentChainDraft): RoleAgentConfig {
  return {
    provider: draft.provider!,
    model: draft.model || null,
    openCodeServerId: draft.serverId || null,
    credentialId: draft.credentialId ?? null,
    effort: draft.effort ?? null,
    fastMode: draft.fastMode === true,
  };
}

type GlobalModelConfigDialogProps = {
  open: boolean;
  credentials?: CredentialProfile[];
  onClose: () => void;
  onSaved?: () => void;
}

/** Used by the office header to configure the shared preferred and backup Agents. */
export function GlobalModelConfigDialog({
  open,
  credentials = [],
  onClose,
  onSaved,
}: GlobalModelConfigDialogProps) {
  const titleId = useId();
  const descriptionId = useId();
  // Keep all Agent models and fallback order in one unsaved draft.
  const [chain, setChain] = useState<AgentChainDraft[]>([]);
  // Loading prevents edits until the saved global configuration arrives.
  const [loading, setLoading] = useState(false);
  // A failed fetch must not allow an empty draft to replace the saved Agent chain.
  const [loaded, setLoaded] = useState(false);
  // Lock the draft while its save request is pending.
  const [saving, setSaving] = useState(false);
  // Request failures remain visible without discarding changes.
  const [error, setError] = useState<string | null>(null);
  // A valid preferred Agent is required before a nonempty configuration can save.
  const [ready, setReady] = useState(false);
  // Preserve parallel worker edits independently of model and backup selection.
  const [limits, setLimits] = useState({ core: 1, maximum: 3 });
  // Track numeric validation before permitting a save.
  const [limitsReady, setLimitsReady] = useState(true);
  // Older backends omit global limits; do not pretend those drafts can persist.
  const [limitsSupported, setLimitsSupported] = useState(false);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setLoading(true);
    setLoaded(false);
    setReady(false);
    setError(null);

    void api.tasks
      .defaultAgent()
      .then(readApiJson<{ data: TaskDefaultAgent & Partial<Pick<TaskRoleTemplate, 'workCoreCount' | 'maxConcurrency'>> }>)
      .then((res) => {
        if (cancelled) return;
        const agent = res.data;
        setLimitsSupported(typeof agent.workCoreCount === 'number' && typeof agent.maxConcurrency === 'number');
        setLimits({ core: agent.workCoreCount ?? 1, maximum: agent.maxConcurrency ?? 3 });
        const rawAgents = Array.isArray(agent?.agents) && agent.agents.length > 0
          ? agent.agents
          : agent?.provider
          ? [{
              provider: agent.provider,
              model: agent.model,
              credentialId: agent.credentialId,
              openCodeServerId: agent.openCodeServerId,
              effort: agent.effort,
              fastMode: agent.fastMode,
            }]
          : [];
        setChain(rawAgents.map(toDraft));
        setLoaded(true);
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : String(err));
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [open]);

  const handleSave = async () => {
    if (saving || loading || !loaded || !limitsReady || (chain.length > 0 && !ready)) return;
    if (!limitsSupported && (limits.core !== 1 || limits.maximum !== 3)) {
      setError('当前服务尚不支持保存全局并发配置，请等待接口更新；草稿已保留。');
      return;
    }
    setSaving(true);
    setError(null);
    try {
      const validDrafts = chain.filter((entry) => Boolean(entry.provider));
      const targetAgents = validDrafts.map(toConfig);

      const payload = {
        ...(limitsSupported ? { workCoreCount: limits.core, maxConcurrency: limits.maximum } : {}),
        agents: targetAgents,
        provider: targetAgents[0]?.provider ?? null,
        model: targetAgents[0]?.model ?? null,
        credentialId: targetAgents[0]?.credentialId ?? null,
        openCodeServerId: targetAgents[0]?.openCodeServerId ?? null,
        effort: targetAgents[0]?.effort ?? null,
        fastMode: targetAgents[0]?.fastMode ?? false,
      };

      await api.tasks.updateDefaultAgent(payload).then(readApiJson);
      onSaved?.();
      onClose();
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  if (!open) return null;

  return (
    <Dialog open={open} onOpenChange={(isOpen) => !isOpen && onClose()}>
      <DialogContent className="office-modal office-role-dialog office-agent-config-dialog office-agent-global-dialog" aria-labelledby={titleId} aria-describedby={descriptionId}>
        <header className="office-agent-config-header">
          <span className="office-dialog-icon"><SlidersHorizontal size={22} aria-hidden="true" /></span>
          <div>
            <span className="office-agent-config-eyebrow">协作办公室 · 全局配置</span>
            <DialogTitle id={titleId} className="office-agent-config-title">模型与 Agent</DialogTitle>
          </div>
          <button type="button" className="office-agent-config-close" aria-label="关闭全局配置" disabled={saving} onClick={onClose}><X size={19} /></button>
        </header>

        <div className="office-role-dialog-body">
          <p id={descriptionId} className="office-agent-config-description">为团队选择主用 Agent，并设置接力备用。角色可以跟随这套配置，也可以单独设置。</p>
          {loading ? (
            <div className="office-loading-state">正在加载全局 Agent 配置…</div>
          ) : (
            <>
              <RoleAgentChain
                chain={chain}
                followModel={null}
                credentials={credentials}
                disabled={saving}
                onChange={setChain}
                onReady={setReady}
              />
              <AgentConcurrencyFields core={limits.core} maximum={limits.maximum} disabled={saving} onChange={(core, maximum) => setLimits({ core, maximum })} onReady={setLimitsReady} />
              {!limitsSupported && <p className="office-agent-config-follow-note">当前服务未提供全局并发保存与继承；显示调度默认值，修改后暂不能保存。</p>}
              {error && <div className="office-error" role="alert">{error}</div>}
            </>
          )}
        </div>

        <footer className="office-dialog-footer">
          <button type="button" onClick={onClose} disabled={saving}>
            取消
          </button>
          <button
            type="button"
            className="primary"
            onClick={handleSave}
            disabled={saving || loading || !loaded || !limitsReady || (chain.length > 0 && !ready)}
          >
            {saving ? '保存中…' : '保存全局配置'}
          </button>
        </footer>
      </DialogContent>
    </Dialog>
  );
}
