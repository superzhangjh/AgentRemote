import { agentKindFor } from '@/modules/agent-office/modals/AgentIcon';
import type { CredentialProfile, LLMProvider } from '@/shared/types';
import { getAgentDisplayName } from '@/shared/utils';
import '@/modules/agent-office/modals/agent-config.css';

/** Used by role cards, role settings and task workbenches to show the complete execution configuration. */
export function RoleAgentInfo({ provider, model, effectiveModel, credentialId, effort, fastMode, credentials = [], execution = false }: { provider?: LLMProvider | null; model?: string | null; effectiveModel?: string | null; credentialId?: string | null; effort?: string | null; fastMode?: boolean; credentials?: CredentialProfile[]; execution?: boolean }) {
  const brand = agentKindFor({ provider, credentialId, credentials });
  const modelLabel = model?.replace(/^agentremote-api\//, '') ?? (execution ? '模型未记录' : `跟随模型 · ${effectiveModel?.replace(/^agentremote-api\//, '') ?? 'Agent 默认'}`);
  return <div className="office-role-agent-info office-agent-info">
    <small className="office-agent-info-model">{provider ? `${getAgentDisplayName(brand)} · ${modelLabel}` : execution ? 'Agent 未记录' : '未配置 Agent · 使用前手动选择'}</small>
    {provider && <div className="office-role-tuning office-agent-info-tuning"><span>强度：{effort ?? (execution && effort === undefined ? '未记录' : '默认')}</span><span data-active={fastMode === true}>快速模式：{execution && fastMode === undefined ? '未记录' : fastMode ? '开启' : '关闭'}</span></div>}
  </div>;
}
