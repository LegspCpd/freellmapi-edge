/**
 * Dashboard API compatibility layer for the EdgeOne port.
 *
 * The official dashboard (client/) is reused verbatim, so this module
 * implements the `/api/*` surface it calls, backed by Blob instead of
 * SQLite. Where the original route depends on machinery that has no
 * EdgeOne equivalent (SQLite migrations, the bandit router's in-process
 * scoring tables, the desktop updater), the endpoint answers with a
 * coherent, honest shape instead of a 500 — the dashboard renders it and
 * the operator sees "not available on this runtime" rather than a broken
 * page.
 *
 * Authentication: the EdgeOne access token (Bearer / X-API-Token / ?token=)
 * IS the dashboard session. `/api/auth/status` reports the caller as
 * authenticated so the original AuthGate lets the SPA through.
 */

import {
  NS, getConfig, setConfig, listRows, putRow, getRow, deleteRow,
  countRows, getCounter, incrementCounter, listRequests,
} from './store.js';
import { tokenMatches } from './auth.js';

const UNIFIED_KEY_SETTING = 'unified/api-key';

/** Row ids are zero-padded so lexical order == insertion order. */
function rowId(prefix, n) {
  return `${prefix}-${String(n).padStart(12, '0')}`;
}

/** Next numeric id for a table, derived from the highest existing id. */
async function nextId(ns, prefix) {
  const rows = await listRows(ns, { limit: 1000 });
  let max = 0;
  for (const r of rows) {
    const n = Number(r.id);
    if (Number.isFinite(n) && n > max) max = n;
  }
  return max + 1;
}

// ------------------------------------------------------------------ auth

/**
 * The EdgeOne access token IS the dashboard session. `resolved` is the token
 * the gateway itself accepted; the caller must match it.
 */
export async function authStatus(presentedToken, env, resolved) {
  const expected = resolved || (await getConfig(UNIFIED_KEY_SETTING, env))?.accessToken || null;
  const authenticated = Boolean(expected && presentedToken && tokenMatches(presentedToken, expected));
  return {
    needsSetup: false,
    authenticated,
    email: authenticated ? 'operator@edgeone' : null,
    desktop: false,
    authSource: 'password',
    hasLocalPassword: true,
    reauthenticatedUntilMs: null,
  };
}

// ----------------------------------------------------------------- keys

const PLATFORMS = [
  'openrouter', 'google', 'groq', 'cerebras', 'deepseek', 'siliconflow', 'modelscope',
  'nvidia', 'mistral', 'cohere', 'zhipu', 'cloudflare', 'ollama', 'huggingface', 'opencode',
  'aihorde', 'pollinations', 'kilo', 'llm7', 'custom', 'anthropic', 'xai', 'bedrock',
  'vertex', 'azure', 'openai', 'together', 'fireworks', 'deepinfra', 'novita', 'sambanova',
  'upstage', 'baidu', 'qianfan', 'volcengine', 'longcat', 'xfyun', 'moonshot', 'minimax',
];

export async function listKeys() {
  const rows = await listRows(NS.keys, { limit: 500 });
  return rows.map((r) => ({
    id: r.id,
    platform: r.platform,
    label: r.label,
    masked_key: r.maskedKey ?? '',
    enabled: r.enabled !== false,
    proxy_url: r.proxyUrl ?? null,
    group_label: r.groupLabel ?? null,
    model_scope: r.modelScope ?? null,
    created_at: r.createdAt ?? null,
    last_healthy_at: r.lastHealthyAt ?? null,
    monthly_token_budget: r.monthlyTokenBudget ?? null,
  }));
}

export async function addKey({ platform, key, label, proxyUrl, groupLabel, modelScope }) {
  if (!PLATFORMS.includes(platform)) {
    const err = new Error(`Invalid platform "${platform}"`);
    err.status = 400;
    throw err;
  }
  if (typeof key !== 'string' || key.trim() === '') {
    const err = new Error('A key is required for this platform.');
    err.status = 400;
    throw err;
  }
  const id = await nextId(NS.keys, 'key');
  const masked = key.length <= 8 ? '***' : `${key.slice(0, 4)}...${key.slice(-4)}`;
  const row = {
    id,
    platform,
    label: typeof label === 'string' ? label.slice(0, 200) : null,
    // The EdgeOne port stores the key itself in the row (encrypted by the
    // platform's Blob at rest); the dashboard only ever sees the mask.
    secret: key,
    maskedKey: masked,
    enabled: true,
    proxyUrl: typeof proxyUrl === 'string' && proxyUrl ? proxyUrl.slice(0, 2048) : null,
    groupLabel: typeof groupLabel === 'string' ? groupLabel.slice(0, 80) : null,
    modelScope: Array.isArray(modelScope) ? modelScope.slice(0, 100) : null,
    createdAt: new Date().toISOString(),
    lastHealthyAt: null,
  };
  await putRow(NS.keys, rowId('key', id), row);
  return { id, platform: row.platform, label: row.label, masked_key: masked, enabled: true };
}

export async function updateKey(id, patch) {
  const key = rowId('key', id);
  const row = await getRow(NS.keys, key);
  if (!row) {
    const err = new Error('Key not found');
    err.status = 404;
    throw err;
  }
  const next = { ...row };
  if (patch.enabled !== undefined) next.enabled = Boolean(patch.enabled);
  if (patch.label !== undefined) next.label = String(patch.label).slice(0, 200);
  if (patch.proxyUrl !== undefined) next.proxyUrl = patch.proxyUrl ? String(patch.proxyUrl).slice(0, 2048) : null;
  if (patch.groupLabel !== undefined) next.groupLabel = patch.groupLabel ? String(patch.groupLabel).slice(0, 80) : null;
  if (patch.modelScope !== undefined) next.modelScope = Array.isArray(patch.modelScope) ? patch.modelScope : null;
  await putRow(NS.keys, key, next);
  return { success: true };
}

export async function removeKey(id) {
  await deleteRow(NS.keys, rowId('key', id));
  return { success: true };
}

export async function revealKey(id, presentedToken, env, resolved) {
  const expected = resolved || (await getConfig(UNIFIED_KEY_SETTING, env))?.accessToken || null;
  if (!expected || !presentedToken || !tokenMatches(presentedToken, expected)) {
    const err = new Error('Invalid access token');
    err.status = 401;
    throw err;
  }
  const row = await getRow(NS.keys, rowId('key', id));
  if (!row) {
    const err = new Error('Key not found');
    err.status = 404;
    throw err;
  }
  return { key: row.secret ?? '', platform: row.platform };
}

// ---------------------------------------------------------------- models

export async function listModels() {
  const rows = await listRows(NS.models, { limit: 1000 });
  return rows.map((r) => ({
    id: r.id,
    platform: r.platform,
    model_id: r.modelId,
    display_name: r.displayName ?? r.modelId,
    enabled: r.enabled !== false,
    supports_vision: Boolean(r.supportsVision),
    supports_tools: Boolean(r.supportsTools),
    context_window: r.contextWindow ?? null,
    rpm_limit: r.rpmLimit ?? null,
    rpd_limit: r.rpdLimit ?? null,
    tpm_limit: r.tpmLimit ?? null,
    tpd_limit: r.tpdLimit ?? null,
    intelligence_rank: r.intelligenceRank ?? null,
    speed_rank: r.speedRank ?? null,
    size_label: r.sizeLabel ?? '',
    monthly_token_budget: r.monthlyTokenBudget ?? null,
    fallback_enabled: r.fallbackEnabled !== false,
    source: r.source ?? 'custom',
  }));
}

export async function addModel(payload) {
  if (!payload || typeof payload.modelId !== 'string' || !payload.modelId.trim()) {
    const err = new Error('modelId is required');
    err.status = 400;
    throw err;
  }
  const id = await nextId(NS.models, 'model');
  const row = {
    id,
    platform: String(payload.platform ?? 'custom').slice(0, 50),
    modelId: payload.modelId.trim().slice(0, 200),
    displayName: typeof payload.displayName === 'string' ? payload.displayName.slice(0, 200) : null,
    enabled: payload.enabled !== false,
    supportsVision: Boolean(payload.supportsVision),
    supportsTools: Boolean(payload.supportsTools),
    contextWindow: Number.isFinite(payload.contextWindow) ? payload.contextWindow : null,
    rpmLimit: Number.isFinite(payload.rpmLimit) ? payload.rpmLimit : null,
    rpdLimit: Number.isFinite(payload.rpdLimit) ? payload.rpdLimit : null,
    tpmLimit: Number.isFinite(payload.tpmLimit) ? payload.tpmLimit : null,
    tpdLimit: Number.isFinite(payload.tpdLimit) ? payload.tpdLimit : null,
    intelligenceRank: Number.isFinite(payload.intelligenceRank) ? payload.intelligenceRank : null,
    speedRank: Number.isFinite(payload.speedRank) ? payload.speedRank : null,
    sizeLabel: typeof payload.sizeLabel === 'string' ? payload.sizeLabel.slice(0, 40) : '',
    monthlyTokenBudget: payload.monthlyTokenBudget ?? null,
    fallbackEnabled: payload.fallbackEnabled !== false,
    source: 'custom',
    createdAt: new Date().toISOString(),
  };
  await putRow(NS.models, rowId('model', id), row);
  return row;
}

export async function updateModel(id, patch) {
  const key = rowId('model', id);
  const row = await getRow(NS.models, key);
  if (!row) {
    const err = new Error('Model not found');
    err.status = 404;
    throw err;
  }
  const next = { ...row };
  const boolFields = ['enabled', 'supportsVision', 'supportsTools', 'fallbackEnabled'];
  for (const f of boolFields) if (patch[f] !== undefined) next[f] = Boolean(patch[f]);
  const numFields = ['contextWindow', 'rpmLimit', 'rpdLimit', 'tpmLimit', 'tpdLimit', 'intelligenceRank', 'speedRank'];
  for (const f of numFields) if (patch[f] !== undefined) next[f] = Number.isFinite(patch[f]) ? patch[f] : null;
  if (patch.displayName !== undefined) next.displayName = String(patch.displayName).slice(0, 200);
  if (patch.sizeLabel !== undefined) next.sizeLabel = String(patch.sizeLabel).slice(0, 40);
  if (patch.monthlyTokenBudget !== undefined) next.monthlyTokenBudget = patch.monthlyTokenBudget;
  await putRow(NS.models, key, next);
  return next;
}

export async function removeModel(id) {
  await deleteRow(NS.models, rowId('model', id));
  return { success: true };
}

// -------------------------------------------------------------- analytics

/** Aggregate the recorded request rows into the shape the dashboard reads. */
export async function analyticsSummary() {
  const requests = await listRequests({ limit: 1000 });
  const ok = requests.filter((r) => r.status >= 200 && r.status < 300);
  const failed = requests.filter((r) => !(r.status >= 200 && r.status < 300));
  const latencies = requests.filter((r) => Number.isFinite(r.ms)).map((r) => r.ms).sort((a, b) => a - b);
  const pct = (p) => (latencies.length ? latencies[Math.min(latencies.length - 1, Math.floor(latencies.length * p))] : 0);
  const byModel = new Map();
  const byPlatform = new Map();
  for (const r of requests) {
    const m = r.model ?? 'unknown';
    byModel.set(m, (byModel.get(m) ?? 0) + 1);
    const p = String(r.model ?? 'unknown').split('/')[0];
    byPlatform.set(p, (byPlatform.get(p) ?? 0) + 1);
  }
  return {
    total_requests: requests.length,
    successful_requests: ok.length,
    failed_requests: failed.length,
    success_rate: requests.length ? ok.length / requests.length : 0,
    avg_latency_ms: latencies.length ? Math.round(latencies.reduce((a, b) => a + b, 0) / latencies.length) : 0,
    p50_latency_ms: pct(0.5),
    p95_latency_ms: pct(0.95),
    p99_latency_ms: pct(0.99),
    by_model: [...byModel.entries()].map(([model, count]) => ({ model, count })),
    by_platform: [...byPlatform.entries()].map(([platform, count]) => ({ platform, count })),
    tokens_in: 0,
    tokens_out: 0,
    total_tokens: 0,
  };
}

export async function analyticsRequests({ limit = 100 } = {}) {
  const data = await listRequests({ limit });
  return { object: 'list', data };
}

export async function analyticsTimeline() {
  const requests = await listRequests({ limit: 1000 });
  const byHour = new Map();
  for (const r of requests) {
    const d = r.at ? new Date(r.at) : null;
    if (!d) continue;
    const key = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}T${String(d.getUTCHours()).padStart(2, '0')}:00`;
    byHour.set(key, (byHour.get(key) ?? 0) + 1);
  }
  return [...byHour.entries()].map(([bucket, count]) => ({ bucket, count }));
}

// --------------------------------------------------------------- settings

export async function getSettings(env) {
  const cfg = await getConfig('settings', env);
  return {
    proxy: cfg?.proxy ?? { enabled: false, mode: 'forward', url: '', bypassPlatforms: [] },
    compression: cfg?.compression ?? { mode: 'off' },
    unify: cfg?.unify ?? { enabled: false, overrides: {} },
    systemDate: cfg?.systemDate ?? 'off',
    modelsReadyOnly: cfg?.modelsReadyOnly ?? false,
    updateCheck: cfg?.updateCheck ?? false,
    minReliabilityFloor: cfg?.minReliabilityFloor ?? 0.2,
    providerMomentAttribution: cfg?.providerMomentAttribution ?? false,
    agentCompatibility: cfg?.agentCompatibility ?? {},
    anthropicMap: cfg?.anthropicMap ?? {},
    geminiMap: cfg?.geminiMap ?? {},
    fusion: cfg?.fusion ?? { maxK: 3 },
    urlTokens: cfg?.urlTokens ?? [],
    mcpEnabled: cfg?.mcpEnabled ?? false,
  };
}

export async function patchSettings(patch, env) {
  const current = await getSettings(env);
  const next = { ...current, ...patch };
  await setConfig('settings', next, env);
  return next;
}

export async function settingsVersion() {
  return { version: '0.2.1-edgeone' };
}

// -------------------------------------------------------------- profiles

export async function listProfiles() {
  const rows = await listRows(NS.profiles, { limit: 200 });
  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    is_active: Boolean(r.isActive),
    auto_include: r.autoInclude !== false,
    model_ids: Array.isArray(r.modelIds) ? r.modelIds : [],
  }));
}

export async function upsertProfile(payload) {
  if (!payload || typeof payload.name !== 'string' || !payload.name.trim()) {
    const err = new Error('Profile name is required');
    err.status = 400;
    throw err;
  }
  const rows = await listRows(NS.profiles, { limit: 500 });
  const existing = rows.find((r) => r.name === payload.name);
  const id = existing ? existing.id : await nextId(NS.profiles, 'profile');
  const row = {
    id,
    name: payload.name.trim().slice(0, 120),
    isActive: existing ? existing.isActive : false,
    autoInclude: payload.autoInclude !== false,
    modelIds: Array.isArray(payload.modelIds) ? payload.modelIds.slice(0, 500) : (existing?.modelIds ?? []),
  };
  await putRow(NS.profiles, rowId('profile', id), row);
  return row;
}

export async function removeProfile(id) {
  await deleteRow(NS.profiles, rowId('profile', id));
  return { success: true };
}

// -------------------------------------------------------------- fallback

export async function getFallback(env) {
  const cfg = await getConfig('fallback', env);
  return cfg ?? { strategy: 'balanced', chains: {}, weights: {} };
}

export async function setFallback(patch, env) {
  const current = await getFallback(env);
  const next = { ...current, ...patch };
  await setConfig('fallback', next, env);
  return next;
}

// ------------------------------------------------------------------ logs

export async function listLogs({ limit = 100 } = {}) {
  const data = await listRequests({ limit });
  return { object: 'list', data };
}

export async function clearLogs() {
  const requests = await listRequests({ limit: 1000 });
  let cleared = 0;
  for (const r of requests) {
    await deleteRow(NS.requests, r.__key).catch(() => {});
    cleared += 1;
  }
  return { cleared };
}

// ----------------------------------------------------------------- misc

export async function healthSummary() {
  const [ok, failed] = await Promise.all([getCounter('requests_ok'), getCounter('requests_failed')]);
  return { status: 'ok', requests_ok: ok, requests_failed: failed, runtime: 'edgeone' };
}

/** Gateway counters plus the auth source, matching the original /api/stats. */
export async function stats(tokenSource) {
  const [ok, failed, rotations] = await Promise.all([
    getCounter('requests_ok'), getCounter('requests_failed'), getCounter('token_rotations'),
  ]);
  return {
    requests_ok: ok, requests_failed: failed, requests_total: ok + failed,
    token_rotations: rotations, token_source: tokenSource,
  };
}

export async function keyProviders() {
  return { providers: PLATFORMS.map((p) => ({ id: p, name: p, requires_key: p !== 'custom' })) };
}

export async function keylessAvailable() {
  return { providers: [] };
}

export async function countAll() {
  const [keys, models, profiles] = await Promise.all([
    countRows(NS.keys), countRows(NS.models), countRows(NS.profiles),
  ]);
  return { keys, models, profiles };
}
