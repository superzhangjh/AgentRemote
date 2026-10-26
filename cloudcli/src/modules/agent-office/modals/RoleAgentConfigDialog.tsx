import { useEffect, useId, useState } from 'react';
import { Sliders, X } from 'lucide-react';

import { Dialog, DialogContent, DialogTitle } from '@/shared/ui';
import { api } from '@/shared/api';
import type { CredentialProfile, RoleAgentConfig, TaskDefaultAgent, TaskRoleTemplate } from '@/shared/types';
import { RoleAgentChain, type AgentChainDraft } from '@/modules/agent-office/modals/RoleAgentChain';
import { roleDisplayName } from '@/shared/utils';
import { AnimalAvatar } from '@/modules/agent-office/modals/AnimalAvatar';
import '@/modules/agent-office/modals/agent-config.css';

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

type RoleAgentConfigDialogProps = {
  open: boolean;
  role: TaskRoleTemplate;
  defaultAgent?: TaskDefaultAgent | null;
  credentials?: CredentialProfile[];
  onClose: () => void;
  onSaved?: () => void;
};

/** Used by the office participant workbench to configure a role's execution and backup Agents. */
export function RoleAgentConfigDialog({
  open,
  role,
  defaultAgent,
  credentials = [],
  onClose,
  onSaved,
}: RoleAgentConfigDialogProps) {
  const titleId = useId();
  const descriptionId = useId();
  // Built-in roles can follow the global chain instead of storing an override.
  const [useDefault, setUseDefault] = useState(!role.agentOverride && role.builtin);
  // The editable chain preserves order and tuning until the user saves.
  const [chain, setChain] = useState<AgentChainDraft[]>([]);
  // Saving locks the form while the existing role configuration is updated.
  const [saving, setSaving] = useState(false);
  // Request errors remain visible beside the draft so users can retry safely.
  const [error, setError] = useState<string | null>(null);
  // Model validation prevents saving an unavailable preferred Agent.
  const [ready, setReady] = useState(true);

  useEffect(() => {
    if (!open) return;
    const isInheriting = !role.agentOverride && role.builtin;
    setUseDefault(isInheriting);

    // Initial chain
    const initialConfigs: RoleAgentConfig[] =
      Array.isArray(role.agents) && role.agents.length > 0
        ? role.agents
        : role.provider
        ? [{
            provider: role.provider,
            model: role.model,
            credentialId: role.credentialId,
            openCodeServerId: role.openCodeServerId,
            effort: role.effort,
            fastMode: role.fastMode,
          }]
        : Array.isArray(defaultAgent?.agents) && defaultAgent.agents.length > 0
        ? defaultAgent.agents
        : defaultAgent?.provider
        ? [{
            provider: defaultAgent.provider,
            model: defaultAgent.model,
            credentialId: defaultAgent.credentialId,
            openCodeServerId: defaultAgent.openCodeServerId,
            effort: defaultAgent.effort,
            fastMode: defaultAgent.fastMode,
          }]
        : [];

    setChain(initialConfigs.map(toDraft));
    setError(null);
  }, [open, role, defaultAgent]);

  const handleToggleDefault = (inherit: boolean) => {
    setUseDefault(inherit);
    if (inherit && defaultAgent) {
      const defaultChain: RoleAgentConfig[] =
        Array.isArray(defaultAgent.agents) && defaultAgent.agents.length > 0
          ? defaultAgent.agents
          : defaultAgent.provider
          ? [{
              provider: defaultAgent.provider,
              model: defaultAgent.model,
              credentialId: defaultAgent.credentialId,
              openCodeServerId: defaultAgent.openCodeServerId,
              effort: defaultAgent.effort,
              fastMode: defaultAgent.fastMode,
            }]
          : [];
      setChain(defaultChain.map(toDraft));
    }
  };

  const handleSave = async () => {
    setSaving(true);
    setError(null);
    try {
      if (useDefault && role.builtin) {
        await api.tasks.updateRole(role.roleId, {
          useDefaultAgent: true,
        });
      } else {
        const validDrafts = chain.filter((entry) => Boolean(entry.provider));
        const targetAgents = validDrafts.map(toConfig);

        await api.tasks.updateRole(role.roleId, {
          agents: targetAgents,
          provider: targetAgents[0]?.provider ?? null,
          model: targetAgents[0]?.model ?? null,
          credentialId: targetAgents[0]?.credentialId ?? null,
          openCodeServerId: targetAgents[0]?.openCodeServerId ?? null,
          effort: targetAgents[0]?.effort ?? null,
          fastMode: targetAgents[0]?.fastMode ?? false,
        });
      }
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
      <DialogContent className="office-modal office-role-dialog office-agent-config-dialog" aria-labelledby={titleId} aria-describedby={descriptionId}>
        <header className="office-agent-config-header">
          <AnimalAvatar animalId={role.animalId} role={role} size={42} />
          <div>
            <span className="office-agent-config-eyebrow">{roleDisplayName(role)} · 角色配置</span>
            <DialogTitle id={titleId} className="office-agent-config-title">Agent 设置</DialogTitle>
          </div>
          <button type="button" className="office-agent-config-close" aria-label="关闭 Agent 设置" disabled={saving} onClick={onClose}><X size={19} /></button>
        </header>

        <div className="office-role-dialog-body">
          <p id={descriptionId} className="office-agent-config-description">为角色选择执行 Agent、调整模型，并安排备用顺序，让协作在额度不足或执行失败时继续。</p>
          {role.builtin && (
              <label className="office-agent-config-inherit">
                <input
                  type="checkbox"
                  checked={useDefault}
                  disabled={saving}
                  onChange={(e) => handleToggleDefault(e.target.checked)}
                />
                <span><strong>跟随全局 Agent 配置</strong><small>{useDefault ? '全局模型与备用顺序更新时，该角色自动跟随。' : '当前为独立配置，只影响这个角色。'}</small></span>
                <span className="office-agent-config-mode">{useDefault ? '已跟随' : '独立配置'}</span>
              </label>
          )}

          {useDefault && <p className="office-agent-config-follow-note"><Sliders size={14} aria-hidden="true" />下方为全局配置预览；关闭跟随后即可编辑。</p>}
          <RoleAgentChain
            chain={chain}
            followModel={null}
            credentials={credentials}
            disabled={Boolean(saving || useDefault)}
            onChange={setChain}
            onReady={setReady}
          />

          {error && <div className="office-error" role="alert">{error}</div>}
        </div>

        <footer className="office-dialog-footer">
          <button type="button" onClick={onClose} disabled={saving}>
            取消
          </button>
          <button
            type="button"
            className="primary"
            onClick={handleSave}
            disabled={saving || (!useDefault && chain.length > 0 && !ready)}
          >
            {saving ? '保存中…' : '保存角色配置'}
          </button>
        </footer>
      </DialogContent>
    </Dialog>
  );
}
