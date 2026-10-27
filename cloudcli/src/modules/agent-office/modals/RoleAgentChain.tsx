import { useEffect, useMemo, useState } from 'react';
import { ArrowDown, ArrowRight, ArrowUp, Check, Plus, ShieldCheck, Trash2 } from 'lucide-react';

import { api, readApiJson } from '@/shared/api';
import type { CredentialProfile, LLMProvider, ProviderModelsDefinition } from '@/shared/types';
import { findModelOption } from '@/modules/agent-office/modals/AgentFields';
import { AgentIcon, agentKindFor } from '@/modules/agent-office/modals/AgentIcon';
import { WebChoicePicker } from '@/modules/agent-office/modals/WebChoicePicker';
import '@/modules/agent-office/modals/agent-config.css';

// One selectable Agent slot: the preferred entry first, then backups in failover order.
export type AgentChainDraft = {
  provider: LLMProvider | null;
  model: string;
  serverId: string;
  credentialId: string | null;
  effort: string | null;
  fastMode: boolean;
};

type ChainCandidate = { key: string; label: string; description: string; provider: LLMProvider | null; serverId: string; credentialId: string | null; saved?: boolean };

// Server metadata identifies the desktop connection without offering internal CLI runtimes.
type OpenCodeConnection = { id: string; label?: string; name?: string; url?: string; source?: string; isDefault?: boolean };

const ignoreReadiness = () => {};

// A chain entry is identified by provider, OpenCode instance and API profile; the same Agent cannot be selected twice.
const entryKey = (entry: { provider: LLMProvider | null; serverId: string; credentialId: string | null }) => `${entry.provider}|${entry.serverId}|${entry.credentialId ?? ''}`;

// Execution order beyond six Agents would be impossible to follow up on in practice.
const MAX_CHAIN = 6;

/** Used by role management and global/participant settings to select Agents and edit one model at a time. */
export function RoleAgentChain({ chain, followModel, credentials, disabled, onChange, onReady }: { chain: AgentChainDraft[]; followModel: string | null; credentials: CredentialProfile[]; disabled: boolean; onChange: (chain: AgentChainDraft[]) => void; onReady: (ready: boolean) => void }) {
  // Saved API profiles appear alongside the installed coding Agents.
  const [profiles, setProfiles] = useState<CredentialProfile[]>([]);
  // Fetch failures retain the current draft and offer a local retry.
  const [profilesError, setProfilesError] = useState<string | null>(null);
  // Retrying a catalog fetch never resets configured models.
  const [profilesAttempt, setProfilesAttempt] = useState(0);
  // Only the current desktop connection is offered for new OpenCode selections.
  const [servers, setServers] = useState<OpenCodeConnection[]>([]);
  // Discovery is best effort and must not remove saved connections.
  const [serversError, setServersError] = useState<string | null>(null);
  // Retry discovery independently of API profiles.
  const [serversAttempt, setServersAttempt] = useState(0);
  // Directory selection controls the single visible editor; execution order remains in the draft.
  const [selectedKey, setSelectedKey] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setProfilesError(null);
    void api.providers.credentialProfiles().then(readApiJson<{ data: CredentialProfile[] }>).then((result) => { if (!cancelled) setProfiles(result.data); }).catch((caught: unknown) => { if (!cancelled) setProfilesError(caught instanceof Error ? caught.message : String(caught)); });
    return () => { cancelled = true; };
  }, [profilesAttempt]);

  useEffect(() => {
    let cancelled = false;
    setServersError(null);
    void api.providers.openCodeServers().then(readApiJson<{ data: OpenCodeConnection[] }>).then((result) => { if (!cancelled) setServers(result.data); }).catch((caught: unknown) => { if (!cancelled) setServersError(caught instanceof Error ? caught.message : String(caught)); });
    return () => { cancelled = true; };
  }, [serversAttempt]);

  const desktop = servers.find((server) => server.source === 'desktop' && server.isDefault)
    ?? servers.find((server) => server.source === 'desktop')
    ?? servers.find((server) => !server.source && server.id.startsWith('service:'));
  const candidates = useMemo<ChainCandidate[]>(() => [
    { key: 'codex||', label: 'Codex', description: '本机 Agent', provider: 'codex', serverId: '', credentialId: null },
    { key: 'opencode-desktop', label: 'OpenCode', description: desktop ? '桌面连接' : '桌面未连接', provider: 'opencode', serverId: desktop?.id ?? '', credentialId: null },
    { key: 'claude||', label: 'Claude', description: '本机 Agent', provider: 'claude', serverId: '', credentialId: null },
    { key: 'cursor||', label: 'Cursor', description: '本机 Agent', provider: 'cursor', serverId: '', credentialId: null },
    { key: 'gemini||', label: 'Gemini', description: '本机 Agent', provider: 'gemini', serverId: '', credentialId: null },
    { key: 'antigravity||', label: 'Antigravity', description: '本机 Agent', provider: 'antigravity', serverId: '', credentialId: null },
    ...profiles.map((profile) => ({ key: `opencode||${profile.credentialId}`, label: profile.name, description: 'API Key', provider: 'opencode' as const, serverId: '', credentialId: profile.credentialId })),
  ], [desktop, profiles]);
  const desktopEntry = chain.find((entry) => entry.provider === 'opencode' && !entry.credentialId && entry.serverId === desktop?.id)
    ?? chain.find((entry) => entry.provider === 'opencode' && !entry.credentialId && !entry.serverId);
  const matches = (candidate: ChainCandidate, entry: AgentChainDraft) => candidate.key === 'opencode-desktop'
    ? (desktopEntry ? entryKey(entry) === entryKey(desktopEntry) : entry.provider === 'opencode' && !entry.credentialId && entry.serverId === candidate.serverId)
    : candidate.key === entryKey(entry);
  // Saved connections remain editable even when discovery no longer offers them for new roles.
  const savedCandidates = chain.filter((entry) => !candidates.some((candidate) => matches(candidate, entry))).map((entry) => ({
    key: entryKey(entry), label: entry.credentialId ? credentials.find((profile) => profile.credentialId === entry.credentialId)?.name ?? '已保存 API Key' : `OpenCode · ${servers.find((server) => server.id === entry.serverId)?.label ?? (entry.serverId ? entry.serverId : '跟随默认')}`,
    description: entry.credentialId ? '已保存 API Key' : '已保存连接', provider: entry.provider, serverId: entry.serverId, credentialId: entry.credentialId, saved: true,
  }));
  const catalogDirectory = [...candidates, ...savedCandidates];
  const candidateFor = (entry: AgentChainDraft) => catalogDirectory.find((candidate) => matches(candidate, entry))!;
  // The directory shows the actual execution priority before Agents that have not been enabled.
  const directory = [...chain.map(candidateFor), ...catalogDirectory.filter((candidate) => !chain.some((entry) => matches(candidate, entry)))];
  const selected = directory.find((candidate) => candidate.key === selectedKey) ?? (chain[0] ? candidateFor(chain[0]) : directory[0]);
  const selectedIndex = chain.findIndex((entry) => matches(selected, entry));
  const selectedEntry = chain[selectedIndex];
  const desktopUnavailable = selected.key === 'opencode-desktop' && !desktop;
  const allCredentials = [...credentials, ...profiles];
  const add = () => onChange([...chain, { provider: selected.provider, model: '', serverId: selected.serverId, credentialId: selected.credentialId, effort: null, fastMode: false }]);
  const promote = () => onChange([selectedEntry, ...chain.filter((_, index) => index !== selectedIndex)]);
  const moveBackup = (direction: number) => {
    const next = [...chain];
    [next[selectedIndex], next[selectedIndex + direction]] = [next[selectedIndex + direction], next[selectedIndex]];
    onChange(next);
  };

  return <section className="office-agent-chain office-agent-settings-chain" aria-label="执行 Agent">
    <div className="office-agent-policy" aria-label="执行策略">
      <div className="office-agent-primary-summary"><ShieldCheck size={18} aria-hidden="true" /><span><small>主用 Agent</small><strong>{chain[0] ? candidateFor(chain[0]).label : '尚未选择'}</strong></span></div>
      <ArrowRight className="office-agent-policy-arrow" size={18} aria-hidden="true" />
      <div className="office-agent-backup-summary"><span>备用接力</span><div>{chain.length > 1 ? chain.slice(1).map((entry, index) => <button type="button" key={`${entryKey(entry)}-${index}`} onClick={() => setSelectedKey(candidateFor(entry).key)} aria-label={`编辑备用 ${index + 1} ${candidateFor(entry).label}`}><small>{index + 1}</small>{candidateFor(entry).label}</button>) : <small>从目录中选择 Agent，加入备用</small>}</div></div>
    </div>
    <p className="office-agent-chain-description">主用负责执行；额度不足或失败时，备用按顺序接力。点击 Agent 单独设置模型。</p>
    <div className="office-agent-workbench">
      <nav className="office-agent-directory" aria-label="Agent 目录">
        <div className="office-agent-directory-heading"><strong>执行优先级</strong><small>{chain.length} / {MAX_CHAIN}</small></div>
        <div className="office-agent-directory-items">{directory.map((candidate) => {
          const index = chain.findIndex((entry) => matches(candidate, entry));
          return <button key={candidate.key} type="button" aria-label={`配置 ${candidate.label}${candidate.saved ? '（已保存）' : ''}`} aria-pressed={selected.key === candidate.key} onClick={() => setSelectedKey(candidate.key)}><span className="office-agent-priority" aria-label={index >= 0 ? `优先级 ${index + 1}` : '未启用'} data-primary={index === 0}>{index >= 0 ? String(index + 1).padStart(2, '0') : <Plus size={12} aria-hidden="true" />}</span><AgentIcon agent={agentKindFor({ provider: candidate.provider, credentialId: candidate.credentialId, credentials: allCredentials })} size={22} /><span className="office-agent-directory-name"><strong>{candidate.label}</strong><small>{index >= 0 ? index === 0 ? '主用 Agent' : `备用 ${index}` : candidate.description}</small></span></button>;
        })}</div>
      </nav>
      {/* Retain each configured form and catalog while only its selected panel is visible. */}
      {chain.map((entry, index) => {
        const candidate = candidateFor(entry);
        return <section key={entryKey(entry)} className="office-agent-editor" hidden={selected.key !== candidate.key} aria-label={`${candidate.label} 设置`}>
          <header className="office-agent-editor-heading"><AgentIcon agent={agentKindFor({ provider: candidate.provider, credentialId: candidate.credentialId, credentials: allCredentials })} size={32} /><span><h3>{candidate.label}</h3><p>{candidate.saved ? '已保存的连接与模型将继续保留' : candidate.description}</p></span><span className="office-agent-editor-status" data-primary={index === 0}>{index === 0 ? <><Check size={12} />主用执行</> : `备用 ${index}`}</span></header>
          <div className="office-agent-editor-actions">{index > 0 && <button type="button" disabled={disabled} onClick={promote}><ShieldCheck size={14} aria-hidden="true" />设为主用</button>}<button type="button" aria-label={`移除 ${candidate.label}`} disabled={disabled} onClick={() => onChange(chain.filter((_, entryIndex) => entryIndex !== index))}><Trash2 size={14} aria-hidden="true" />移出配置</button></div>
          {index > 0 && <div className="office-agent-backup-order"><span>接力顺位 <strong>{index}</strong></span><button type="button" aria-label="备用提前" disabled={disabled || index === 1} onClick={() => moveBackup(-1)}><ArrowUp size={13} aria-hidden="true" /></button><button type="button" aria-label="备用后移" disabled={disabled || index === chain.length - 1} onClick={() => moveBackup(1)}><ArrowDown size={13} aria-hidden="true" /></button></div>}
          <div className="office-fields-row office-agent-chain-tuning"><ChainAgentTuning entry={entry} followModel={followModel} disabled={disabled} onChange={(next) => onChange(chain.map((current, entryIndex) => entryIndex === index ? next : current))} onReady={index === 0 ? onReady : ignoreReadiness} /></div>
        </section>;
      })}
      {!selectedEntry && <section className="office-agent-editor" aria-label={`${selected.label} 设置`}>
        <header className="office-agent-editor-heading"><AgentIcon agent={agentKindFor({ provider: selected.provider, credentialId: selected.credentialId, credentials: allCredentials })} size={32} /><span><h3>{selected.label}</h3><p>{selected.description}</p></span></header>
        <div className="office-agent-editor-empty"><strong>{chain.length ? '为协作准备一个备用 Agent' : '选择第一个执行 Agent'}</strong><p>{desktopUnavailable ? '请先在电脑上打开 OpenCode 桌面应用，再刷新连接。' : '加入后，可以设置这个 Agent 的模型与运行偏好。'}</p>{desktopUnavailable ? <button type="button" disabled={disabled} onClick={() => setServersAttempt((value) => value + 1)}>刷新桌面连接</button> : <button type="button" className="primary" disabled={disabled || chain.length >= MAX_CHAIN} onClick={add}><Plus size={15} aria-hidden="true" />{chain.length ? '加入备用' : '设为主用'}</button>}{chain.length >= MAX_CHAIN && <small>已启用 {MAX_CHAIN} 个 Agent，移出已有项后可继续添加。</small>}</div>
      </section>}
    </div>
    {profilesError && <div role="alert" className="office-error">API 配置读取失败：{profilesError}<button type="button" disabled={disabled} onClick={() => setProfilesAttempt((value) => value + 1)}>重试 API 配置</button></div>}
    {serversError && <div className="office-agent-field-status">桌面连接读取失败：{serversError}<button type="button" disabled={disabled} onClick={() => setServersAttempt((value) => value + 1)}>重试桌面连接</button></div>}
  </section>;
}

// Each configured Agent loads once; browsing or reprioritizing never restarts its model request.
function ChainAgentTuning({ entry, followModel, disabled, onChange, onReady }: { entry: AgentChainDraft; followModel: string | null; disabled: boolean; onChange: (next: AgentChainDraft) => void; onReady: (ready: boolean) => void }) {
  // Catalog comes from the selected provider/instance, never from design examples.
  const [catalog, setCatalog] = useState<ProviderModelsDefinition | null>(null);
  // Catalog failures stay beside the model picker without losing the chain draft.
  const [error, setError] = useState<string | null>(null);
  // Loading locks stale model choices while the catalog is refreshed.
  const [loading, setLoading] = useState(false);
  // The retry counter reloads models without changing the selected Agent.
  const [attempt, setAttempt] = useState(0);
  const { provider, serverId, credentialId: credential } = entry;

  useEffect(() => {
    let cancelled = false;
    if (!provider) { setCatalog(null); setError(null); setLoading(false); return; }
    setLoading(true);
    setError(null);
    setCatalog(null);
    void (async () => {
      try {
        if (provider === 'opencode' && !credential && serverId) {
          const payload = await readApiJson<{ data: Array<{ id: string }> }>(await api.providers.openCodeServers());
          if (cancelled) return;
          if (!payload.data.some((server) => server.id === serverId)) throw new Error('已配置的 OpenCode 实例不可用，请选择其他实例。');
        }
        const payload = await readApiJson<{ data: { models: ProviderModelsDefinition } }>(await (credential ? api.providers.credentialProfileModels(credential) : api.providers.models(provider, serverId || undefined)));
        if (cancelled) return;
        setCatalog(payload.data.models);
        if (!payload.data.models.OPTIONS.length) throw new Error('这个实例没有可用模型，请在设置中检查模型配置。');
      } catch (caught) {
        if (!cancelled) setError(caught instanceof Error ? caught.message : String(caught));
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => { cancelled = true; };
  }, [provider, serverId, credential, attempt]);

  const following = followModel || catalog?.DEFAULT;
  const modelOption = catalog ? findModelOption(catalog, entry.model || (following ?? ''), entry.credentialId) : undefined;
  const followingLabel = catalog ? findModelOption(catalog, following ?? '', entry.credentialId)?.label : undefined;
  const ready = Boolean(!loading && !error && modelOption);
  // A new preferred Agent reports its existing validation without refetching its catalog.
  useEffect(() => { onReady(ready); }, [ready, onReady]);
  const modelError = catalog && !loading && !modelOption ? '当前模型不可用，请选择其他模型或修改默认配置。' : null;
  const efforts = modelOption?.effort?.values ?? [];
  const pickModel = (value: string) => {
    onChange({ ...entry, model: value, effort: null, fastMode: Boolean(entry.fastMode) && entry.provider === 'codex' });
  };
  return <>
    <WebChoicePicker className="office-field-wide" label="模型" value={entry.model ? modelOption?.value ?? entry.model : ''} disabled={disabled || loading || !catalog} options={[{ value: '', label: `跟随模型 · ${followingLabel || following || 'Agent 默认'}`, description: '同一 Agent 的默认模型更新时自动跟随；其他 Agent 使用自己的默认模型。' }, ...(entry.model && catalog && !modelOption ? [{ value: entry.model, label: `${entry.model}（不可用）` }] : []), ...(catalog?.OPTIONS.map((option) => ({ value: option.value, label: option.label, description: option.description })) ?? [])]} onChange={pickModel} />
    {efforts.length > 0 && <WebChoicePicker label="模型强度" value={entry.effort ?? ''} disabled={disabled} options={[{ value: '', label: '默认强度' }, ...efforts.map((option) => ({ value: option.value, label: option.value, description: option.description }))]} onChange={(value) => onChange({ ...entry, effort: value || null })} />}
    {efforts.length > 0 && <small className="office-muted office-agent-field-hint">较低强度响应更快；较高强度投入更多思考。默认沿用模型设置。</small>}
    {entry.provider === 'codex' && <label className="office-fast-toggle office-agent-fast-toggle"><input type="checkbox" checked={entry.fastMode} disabled={disabled} onChange={(event) => onChange({ ...entry, fastMode: event.target.checked })} /><span><strong>Fast mode</strong><small>Codex 加速模式，可能增加额度消耗</small></span></label>}
    {loading && <small className="office-agent-field-status" role="status">正在读取可用模型…</small>}
    {(error || modelError) && <div role="alert" className="office-error">{error || modelError}<button type="button" disabled={disabled} onClick={() => setAttempt((previous) => previous + 1)}>重试模型与实例</button></div>}
  </>;
}
