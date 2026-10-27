import { useEffect, useState } from 'react';

import { api, readApiJson } from '@/shared/api';
import type { CredentialProfileQuota, LLMProvider } from '@/shared/types';

type UsageWindow = { usedPercent: number; windowDurationMins?: number | null; id?: string };
type Quota = {
  codex?: { available: boolean; limits: Array<{ primary: UsageWindow | null; secondary: UsageWindow | null }> };
  opencode?: { goAccounts: Array<{ status: string; windows: UsageWindow[] }> };
};

/** One role's finest-grained remaining quota, with the window and account it came from. */
type QuotaReading = { remaining: number; label: string; origin: 'host' | 'api_key' };

// Window ids are ordered from finest to coarsest; the finest available window is shown.
const WINDOW_RANK: Record<string, number> = { rolling: 0, weekly: 1, monthly: 2 };
const WINDOW_LABELS: Record<string, string> = { rolling: '滚动', weekly: '周', monthly: '月' };
/** Which account a reading belongs to, so a host login is never mistaken for an API key. */
const ORIGIN_LABELS: Record<QuotaReading['origin'], string> = { host: '电脑账号', api_key: 'API Key' };
const ORIGIN_TITLES: Record<QuotaReading['origin'], string> = {
  host: '电脑账号：本机 Agent 登录共用的额度',
  api_key: 'API Key：角色绑定的接口配置额度',
};

/** Human label for a window duration in minutes (Codex reports durations, not ids). */
function durationLabel(minutes: number | null): string {
  if (!minutes || !Number.isFinite(minutes)) return '额度';
  if (minutes < 60) return `${Math.round(minutes)} 分钟`;
  if (minutes < 1440) return `${Math.round(minutes / 60)} 小时`;
  if (minutes < 10080) return `${Math.round(minutes / 1440)} 天`;
  return `${Math.round(minutes / 10080)} 周`;
}

/** Picks the finest id-ranked window from a list and returns its remaining percentage. */
function finestWindowReading(windows: Array<{ id?: string; usedPercent: number; windowDurationMins?: number | null }>, origin: QuotaReading['origin']): QuotaReading | null {
  const usable = windows.filter((window) => Number.isFinite(window.usedPercent));
  if (!usable.length) return null;
  const finest = usable.reduce((best, window) => {
    const rank = (candidate: typeof window) => candidate.windowDurationMins != null ? candidate.windowDurationMins : WINDOW_RANK[candidate.id ?? ''] ?? 99;
    return rank(window) < rank(best) ? window : best;
  });
  const label = finest.windowDurationMins != null ? durationLabel(finest.windowDurationMins) : WINDOW_LABELS[finest.id ?? ''] ?? '额度';
  return { remaining: Math.round(Math.max(0, Math.min(100, 100 - finest.usedPercent))), label, origin };
}

let quotaSnapshot: { at: number; value: Quota } | null = null;
let pendingQuota: Promise<Quota> | null = null;
const profileQuotas = new Map<string, { at: number; value: CredentialProfileQuota }>();
const pendingProfileQuotas = new Map<string, Promise<CredentialProfileQuota>>();

function readQuota(): Promise<Quota> {
  if (quotaSnapshot && Date.now() - quotaSnapshot.at < 30_000) return Promise.resolve(quotaSnapshot.value);
  pendingQuota ??= api.providers.accountQuota().then(readApiJson<{ data: Quota }>).then((result) => {
    quotaSnapshot = { at: Date.now(), value: result.data };
    return result.data;
  }).finally(() => { pendingQuota = null; });
  return pendingQuota;
}

function readProfileQuota(credentialId: string): Promise<CredentialProfileQuota> {
  const cached = profileQuotas.get(credentialId);
  if (cached && Date.now() - cached.at < 30_000) return Promise.resolve(cached.value);
  const pending = pendingProfileQuotas.get(credentialId);
  if (pending) return pending;
  const request = api.providers.credentialProfileQuota(credentialId).then(readApiJson<{ data: CredentialProfileQuota }>).then((result) => {
    profileQuotas.set(credentialId, { at: Date.now(), value: result.data });
    return result.data;
  }).finally(() => { pendingProfileQuotas.delete(credentialId); });
  pendingProfileQuotas.set(credentialId, request);
  return request;
}

/** Reads shared account windows only when the selected instance can spend them. */
function remainingQuota(provider: LLMProvider | null, quota: Quota | null): QuotaReading | null {
  if (!quota) return null;
  // The Go windows belong to the host OpenCode login and cover every local
  // instance, so any role shows them whatever model or local service it pins.
  // Two distinct connected accounts stay unknown because the snapshot cannot
  // say which instance spends which, and API-key roles read their own profile.
  const windows: Array<{ id?: string; usedPercent: number; windowDurationMins?: number | null }> = provider === 'codex' && quota.codex?.available
    ? quota.codex.limits.flatMap((limit) => [limit.primary, limit.secondary]).filter((entry): entry is UsageWindow => entry !== null)
    : provider === 'opencode' && quota.opencode?.goAccounts.length === 1 && quota.opencode.goAccounts[0].status === 'available'
      ? quota.opencode.goAccounts[0].windows
      : [];
  return finestWindowReading(windows, 'host');
}

/** Used by office roles, forms and scenes to show quota only for a matching execution target. */
export function RoleFatigueBadge({ provider, serverId, credentialId, quota }: { provider: LLMProvider | null; serverId?: string | null; credentialId?: string | null; quota?: Quota | null }) {
  // A real execution can explicitly clear its key; only missing metadata may infer its bound server id.
  const profileId = credentialId === undefined && serverId?.startsWith('credential:') ? serverId.slice('credential:'.length) : credentialId;
  // Profile quota retains its identity so a key change never displays another account's windows.
  const [profileQuota, setProfileQuota] = useState<{ credentialId: string; value: CredentialProfileQuota } | null>(null);
  // Standalone task badges share one cached quota request; lists pass their loaded snapshot.
  const [loaded, setLoaded] = useState<Quota | null>(null);
  useEffect(() => {
    if (quota !== undefined || !provider || profileId) return;
    let cancelled = false;
    const refresh = () => { void readQuota().then((value) => { if (!cancelled) setLoaded(value); }).catch(() => { if (!cancelled) setLoaded(null); }); };
    refresh();
    const timer = window.setInterval(refresh, 30_000);
    return () => { cancelled = true; window.clearInterval(timer); };
  }, [quota, provider, profileId]);
  useEffect(() => {
    if (!provider || !profileId) return;
    let cancelled = false;
    const refresh = () => { void readProfileQuota(profileId).then((value) => { if (!cancelled) setProfileQuota({ credentialId: profileId, value }); }).catch(() => { if (!cancelled) setProfileQuota(null); }); };
    refresh();
    const timer = window.setInterval(refresh, 30_000);
    return () => { cancelled = true; window.clearInterval(timer); };
  }, [provider, profileId]);
  const matchingProfileQuota = profileQuota && profileQuota.credentialId === profileId ? profileQuota.value : null;
  // Each role shows its finest-grained remaining window (rolling/5-hour) rather than a coarse minimum.
  // A role explicitly cleared of its key but still bound to a key runtime keeps
  // its own unknown balance instead of borrowing the host account.
  const reading = profileId
    ? matchingProfileQuota?.status === 'available' ? finestWindowReading(matchingProfileQuota.windows, 'api_key') : null
    : serverId?.startsWith('credential:')
      ? null
      : remainingQuota(provider, quota === undefined ? loaded : quota);
  const remaining = reading?.remaining ?? null;
  const state = remaining === null ? 'unknown' : remaining <= 10 ? 'exhausted' : remaining <= 30 ? 'tired' : remaining <= 60 ? 'working' : 'energetic';
  if (!provider) return <span className="office-fatigue office-fatigue-unknown">未配置 Agent · 使用前选择</span>;
  // Name the account behind the window: the host login and an API key profile
  // are different balances and must never look interchangeable.
  return <span className={`office-fatigue office-fatigue-${state}`} title={reading ? ORIGIN_TITLES[reading.origin] : undefined}>{reading === null ? '额度未知' : `剩余 ${reading.remaining}% · ${reading.label} · ${ORIGIN_LABELS[reading.origin]}`}</span>;
}

/** Used by the role manager to fetch one shared quota snapshot for its role list. */
export function useRoleQuota(): Quota | null {
  // One account snapshot covers every visible role and avoids a request per card.
  const [quota, setQuota] = useState<Quota | null>(null);
  useEffect(() => {
    let cancelled = false;
    const refresh = () => { void readQuota().then((value) => { if (!cancelled) setQuota(value); }).catch(() => { if (!cancelled) setQuota(null); }); };
    refresh();
    const timer = window.setInterval(refresh, 30_000);
    return () => { cancelled = true; window.clearInterval(timer); };
  }, []);
  return quota;
}
