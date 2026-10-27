import { useEffect, useId, useRef, useState } from 'react';

import { api, readApiJson } from '@/shared/api';
import type { CredentialProfile, LLMProvider, ProviderModelsDefinition, TaskView } from '@/shared/types';
import { WebChoicePicker } from '@/modules/agent-office/modals/WebChoicePicker';
import '@/modules/agent-office/modals/agent-config.css';

// API runtimes accept saved bare model names while their catalogs use a provider prefix.
/** Used by the agent fields and the role agent chain to resolve catalog entries for saved values. */
export function findModelOption(catalog: ProviderModelsDefinition, value: string, credentialId?: string | null) {
  const prefix = catalog.DEFAULT.split('/')[0];
  return catalog.OPTIONS.find((entry) => entry.value === value || (credentialId && entry.value === `${prefix}/${value}`));
}

/** Used by office task forms to select an execution Agent, instance and live provider model. */
export function AgentFields({ provider, model, serverId, credentialId, effort, fastMode, allowModelFollow = false, followModel, onChange, onTuningChange, onReady, disabled }: { provider: LLMProvider | null; model: string; serverId: string; credentialId?: string | null; effort?: string | null; fastMode?: boolean; allowModelFollow?: boolean; followModel?: string | null; onChange: (value: { provider: LLMProvider | null; model: string; serverId: string; credentialId?: string | null }) => void; onTuningChange?: (value: { effort: string | null; fastMode: boolean }) => void; onReady: (ready: boolean) => void; disabled: boolean }) {
  // Catalog comes from the selected provider/instance, never from design examples.
  const [catalog, setCatalog] = useState<ProviderModelsDefinition | null>(null);
  // OpenCode instances are actual configured servers, retaining their stable ids.
  const [servers, setServers] = useState<Array<{ id: string; name?: string; label?: string; url?: string }>>([]);
  // Saved API profiles can execute independently of the installed client accounts.
  const [profiles, setProfiles] = useState<CredentialProfile[]>([]);
  // Profile fetch failures stay visible without blocking the existing Agent catalog.
  const [profilesError, setProfilesError] = useState<string | null>(null);
  // Retrying the API profile catalog does not reset the selected existing Agent.
  const [profilesAttempt, setProfilesAttempt] = useState(0);
  // Catalog errors remain visible without erasing user-entered responsibility fields.
  const [error, setError] = useState<string | null>(null);
  // Loading prevents selecting a stale model from the previous provider.
  const [loading, setLoading] = useState(false);
  // Explicit retry recovers a failed catalog load while preserving the rest of the form.
  const [catalogAttempt, setCatalogAttempt] = useState(0);
  const onChangeRef = useRef(onChange);
  const modelRef = useRef(model);
  useEffect(() => { onChangeRef.current = onChange; modelRef.current = model; }, [onChange, model]);

  useEffect(() => {
    let cancelled = false;
    setProfilesError(null);
    void api.providers.credentialProfiles().then(readApiJson<{ data: CredentialProfile[] }>).then((result) => { if (!cancelled) setProfiles(result.data); }).catch((caught: unknown) => { if (!cancelled) setProfilesError(caught instanceof Error ? caught.message : String(caught)); });
    return () => { cancelled = true; };
  }, [profilesAttempt]);

  useEffect(() => {
    let cancelled = false;
    if (!provider) { setCatalog(null); setError(null); setLoading(false); onReady(false); return; }
    setLoading(true);
    setError(null);
    setCatalog(null);
    onReady(false);
    void (async () => {
      try {
        if (provider === 'opencode' && !credentialId) {
          const payload = await readApiJson<{ data: Array<{ id: string; name?: string; label?: string; url?: string }> }>(await api.providers.openCodeServers());
          if (cancelled) return;
          setServers(payload.data);
          if (!payload.data.length) throw new Error('没有 OpenCode 实例，请先在设置中连接服务。');
          if (!serverId && !allowModelFollow) {
            const preferred = localStorage.getItem('preferred-open-code-server');
            const selected = payload.data.find((entry) => entry.id === preferred) ?? payload.data[0];
            onChangeRef.current({ provider, model: '', serverId: selected.id });
            return;
          }
          if (serverId && !payload.data.some((entry) => entry.id === serverId)) throw new Error('已配置的 OpenCode 实例不可用，请选择其他实例。');
        }
        const payload = await readApiJson<{ data: { models: ProviderModelsDefinition } }>(await (credentialId ? api.providers.credentialProfileModels(credentialId) : api.providers.models(provider, serverId || undefined)));
        if (cancelled) return;
        setCatalog(payload.data.models);
        const options = payload.data.models.OPTIONS;
        if (!options.length) throw new Error('这个实例没有可用模型，请在设置中检查模型配置。');
        const currentModel = modelRef.current;
        if (allowModelFollow) {
          const effective = currentModel || followModel || payload.data.models.DEFAULT;
          if (!findModelOption(payload.data.models, effective, credentialId)) throw new Error('当前模型不可用，请选择其他模型或修改默认配置。');
          onReady(true);
          return;
        }
        if (!findModelOption(payload.data.models, currentModel, credentialId)) {
          const saved = localStorage.getItem(`${provider}-model`);
          const chosen = options.find((entry) => entry.value === saved)?.value ?? options.find((entry) => entry.value === payload.data.models.DEFAULT)?.value ?? options[0].value;
          onChangeRef.current({ provider, model: chosen, serverId, ...(credentialId ? { credentialId } : {}) });
        }
        onReady(true);
      } catch (caught) {
        if (!cancelled) setError(caught instanceof Error ? caught.message : String(caught));
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => { cancelled = true; };
  }, [provider, serverId, credentialId, catalogAttempt, onReady, allowModelFollow, followModel]);

  const following = followModel || catalog?.DEFAULT;
  const modelOption = catalog ? findModelOption(catalog, model || (allowModelFollow ? following ?? '' : ''), credentialId) : undefined;
  const followingLabel = catalog ? findModelOption(catalog, following ?? '', credentialId)?.label : undefined;
  const efforts = modelOption?.effort?.values ?? [];
  return <div className="office-fields-row office-agent-fields">
    <WebChoicePicker label="执行 Agent" value={credentialId ? `apikey:${credentialId}` : provider ?? ''} disabled={disabled} options={[{ value: '', label: '未选择 · 使用前手动选择' },{ value: 'codex', label: 'Codex', agent: 'codex' }, { value: 'opencode', label: 'OpenCode', agent: 'opencode' }, { value: 'claude', label: 'Claude', agent: 'claude' }, { value: 'cursor', label: 'Cursor', agent: 'cursor' }, { value: 'gemini', label: 'Gemini', agent: 'gemini' }, { value: 'antigravity', label: 'Antigravity', agent: 'antigravity' }, ...profiles.map((profile) => ({ value: `apikey:${profile.credentialId}`, label: `API Key · ${profile.name}`, agent: profile.kind, description: `${profile.kind}${profile.plan ? ` · ${profile.plan}` : ''} · ${profile.maskedKey}` }))]} onChange={(value) => { onChange({ provider: value.startsWith('apikey:') ? 'opencode' : value ? value as LLMProvider : null, model: '', serverId: '', credentialId: value.startsWith('apikey:') ? value.slice(7) : null }); onTuningChange?.({ effort: null, fastMode: false }); }} />
    {provider === 'opencode' && !credentialId && <WebChoicePicker label="OpenCode 实例" value={serverId} disabled={disabled} options={[...(allowModelFollow ? [{ value: '', label: 'Agent 默认实例' }] : []), ...servers.map((entry) => ({ value: entry.id, label: entry.name ?? entry.label ?? entry.url ?? entry.id }))]} onChange={(value) => { onChange({ provider, model: '', serverId: value }); onTuningChange?.({ effort: null, fastMode: false }); }} />}
    {provider && <WebChoicePicker className="office-field-wide" label="模型" value={model ? modelOption?.value ?? model : ''} disabled={disabled || loading || !catalog} options={[...(allowModelFollow ? [{ value: '', label: `跟随模型 · ${followingLabel || following || 'Agent 默认'}`, description: '同一 Agent 的默认模型更新时自动跟随；其他 Agent 使用自己的默认模型。' }] : []), ...(allowModelFollow && model && catalog && !modelOption ? [{ value: model, label: `${model}（不可用）` }] : []), ...(catalog?.OPTIONS.map((entry) => ({ value: entry.value, label: entry.label, description: entry.description })) ?? [])]} onChange={(value) => { onChange({ provider, model: value, serverId, ...(credentialId ? { credentialId } : {}) }); if (allowModelFollow) { const ready = Boolean(catalog && findModelOption(catalog, value || following || '', credentialId)); onReady(ready); setError(ready ? null : '当前默认模型不可用，请选择其他模型或修改默认配置。'); } onTuningChange?.({ effort: null, fastMode: Boolean(fastMode) && provider === 'codex' }); }} />}
    {onTuningChange && efforts.length > 0 && <WebChoicePicker label="模型强度" value={effort ?? ''} disabled={disabled} options={[{ value: '', label: '默认强度' }, ...efforts.map((entry) => ({ value: entry.value, label: entry.value, description: entry.description }))]} onChange={(value) => onTuningChange({ effort: value || null, fastMode: Boolean(fastMode) })} />}
    {onTuningChange && efforts.length > 0 && <small className="office-muted office-agent-field-hint">较低强度响应更快；较高强度投入更多思考。默认沿用模型设置。</small>}
    {onTuningChange && provider === 'codex' && <label className="office-fast-toggle office-agent-fast-toggle"><input type="checkbox" checked={Boolean(fastMode)} disabled={disabled} onChange={(event) => onTuningChange({ effort: effort ?? null, fastMode: event.target.checked })} /><span><strong>Fast mode</strong><small>Codex 加速模式，可能增加额度消耗</small></span></label>}
    {!provider && <p className="office-muted">尚未选择 Agent。角色可先保存昵称和形象，使用前请手动配置执行 Agent。</p>}
    {profilesError && <div role="alert" className="office-error">API 配置读取失败：{profilesError}<button type="button" disabled={disabled} onClick={() => setProfilesAttempt((value) => value + 1)}>重试 API 配置</button></div>}
    {!profilesError && profiles.length === 0 && <small className="office-muted">可在角色管理的「API Key」中添加独立模型配置。</small>}
    {loading && <small className="office-agent-field-status" role="status">正在读取可用模型…</small>}
    {error && <div role="alert" className="office-error">{error}<button type="button" disabled={disabled} onClick={() => setCatalogAttempt((previous) => previous + 1)}>重试模型与实例</button></div>}
  </div>;
}


/** Used by role and global settings to edit the scheduler's parallel worker limits. */
export function AgentConcurrencyFields({ core, maximum, disabled, roleId, inherited = false, onChange, onReady }: {
  roleId?: string;
  core: number; maximum: number; disabled: boolean;
  /** True when the displayed role values come from the global default rather than an override. */
  inherited?: boolean;
  onChange: (core: number, maximum: number) => void;
  onReady: (ready: boolean) => void;
}) {
  const hintId = useId();
  // Refresh only while a settings dialog is mounted; failed requests never imply zero usage.
  const [running, setRunning] = useState<number | null>(null);
  useEffect(() => {
    let cancelled = false;
    const refresh = async () => {
      try {
        const result = await readApiJson<{ data: TaskView[] }>(await api.tasks.list({ status: 'all' }));
        const items = result.data.flatMap((task) => task.workItems);
        if (!items.every((item) => item && typeof item.isRunning === 'boolean')) throw new Error('Missing usage');
        if (!cancelled) setRunning(items.filter((item) => item.isRunning && (!roleId || item.roleId === roleId)).length);
      } catch {
        if (!cancelled) setRunning(null);
      }
    };
    void refresh();
    const timer = window.setInterval(() => { void refresh(); }, 10000);
    return () => { cancelled = true; window.clearInterval(timer); };
  }, [roleId]);
  const valid = [core, maximum].every((value) => Number.isInteger(value) && value >= 1 && value <= 64) && core <= maximum;
  useEffect(() => { onReady(valid); }, [valid, onReady]);
  const upperBound = Number.isInteger(maximum) && maximum >= 1 && maximum <= 64 ? maximum : '待设置';
  return <fieldset className="office-agent-concurrency" disabled={disabled} data-inherited={inherited || undefined}>
    <legend>{inherited ? '工作并发 · 跟随全局' : '工作并发'}</legend>
    <div className="office-agent-concurrency-inputs">
      <label>工作核心数量<input type="number" min={1} max={64} step={1} value={Number.isNaN(core) ? '' : core} aria-describedby={hintId} aria-invalid={!valid} onChange={(event) => onChange(event.target.valueAsNumber, maximum)} /></label>
      <label>最大并发数量<input type="number" min={1} max={64} step={1} value={Number.isNaN(maximum) ? '' : maximum} aria-describedby={hintId} aria-invalid={!valid} onChange={(event) => onChange(core, event.target.valueAsNumber)} /></label>
    </div>
    <p id={hintId} role={valid ? undefined : 'alert'}> {valid ? '优先安排工作核心，繁忙时可扩展至最大并发；仍受全局调度上限约束。' : '请输入 1–64 的整数，工作核心数量不能超过最大并发数量。'}</p>
    <p>{roleId
      ? `角色当前运行数：${running ?? '暂不可用'} / ${inherited ? '继承全局上限' : '角色上限'} ${upperBound}`
      : `团队当前运行数：${running ?? '暂不可用'} / 单角色默认上限 ${upperBound}`}</p>
  </fieldset>;
}
