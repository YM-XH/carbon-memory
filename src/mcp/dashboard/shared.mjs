import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { resolveLayout, sha256Canonical } from '../../core/constants.mjs';
import { readJsonSafe, statSafe, writeJsonAtomic } from '../../core/fs-atomic.mjs';
import { RELATION_SPECS, RELATION_TYPES } from '../../domain/types.mjs';
import { readRetrievalAliases } from '../../domain/retrieval-aliases.mjs';
import { resolveAllCorpusSources } from '../../corpus/source-resolver.mjs';
import { hasCredentialAsync, manageScheduledTaskAsync } from '../../platform/win-powershell.mjs';

import { classifyHoldBucket } from '../../governance/committer.mjs';

export const DASHBOARD_REVISION = 'dashboard-v5';
export const CORPUS_PLATFORMS = Object.freeze(['codex', 'antigravity']);
export const MEMORY_GROUPS = Object.freeze(['knowledge_network', 'rule_system', 'role_profile']);
export const UI_MEMORY_TYPES = Object.freeze(['knowledge', 'experience', 'project', 'decision', 'skill', 'preference', 'principle', 'role', 'idea']);
export const KNOWLEDGE_KINDS = Object.freeze(['theory', 'method', 'benchmark', 'engineering', 'fact', 'concept']);
export const PRINCIPLE_SCOPES = Object.freeze(['personal', 'work']);
export const EXPERIENCE_OUTCOMES = Object.freeze(['success', 'failure', 'partial', 'unknown']);
export const VERIFICATION_VALUES = Object.freeze(['verified', 'to_verify', 'not_applicable', 'unknown']);
export const ALLOWED_VERIFICATION_STATES = Object.freeze(['verified', 'to_verify', 'unknown']);
export const VERIFICATION_METHODS = Object.freeze(['user-review', 'experiment', 'proof', 'primary-source', 'work-result']);
export const REVIEW_ISSUE_TYPES = Object.freeze(['candidate', 'conflict', 'flagged', 'counterexample', 'v2_conflict']);
export const REVIEW_KINDS = Object.freeze(['knowledge_new', 'knowledge_revision', 'authorization_new', 'authorization_revision']);
export const CANDIDATE_REVIEW_FILTERS = Object.freeze(['pending', 'knowledge', 'authorization', ...REVIEW_KINDS]);
export const DASHBOARD_RELATION_TYPES = RELATION_TYPES;

export const MEMORY_TYPE_SPECS = Object.freeze({
  knowledge: { label: '知识网络', group: 'knowledge_network', authorizationRequired: false },
  experience: { label: '经历', group: 'knowledge_network', authorizationRequired: false },
  project: { label: '项目', group: 'knowledge_network', authorizationRequired: false },
  decision: { label: '决策', group: 'knowledge_network', authorizationRequired: true },
  skill: { label: '技能', group: 'rule_system', authorizationRequired: true },
  preference: { label: '偏好', group: 'rule_system', authorizationRequired: true },
  principle: { label: '原则', group: 'rule_system', authorizationRequired: true },
  role: { label: '角色', group: 'role_profile', authorizationRequired: true },
  idea: { label: '灵感脑暴', group: 'knowledge_network', authorizationRequired: false },
});

export function parseJsonSafe(val, fallback) {
  if (val == null) return fallback;
  if (typeof val !== 'string') return val;
  try { return JSON.parse(val); } catch { return fallback; }
}

export function hashObject(obj) {
  return sha256Canonical(obj ?? null).slice(0, 16);
}

export function microsToUsd(micros) {
  if (micros == null || !Number.isFinite(Number(micros))) return null;
  return Number((Number(micros) / 1_000_000).toFixed(6));
}

export function usdToMicros(value) {
  if (value === null || value === undefined || value === '') return null;
  const num = Number(String(value).trim());
  if (!Number.isFinite(num) || num < 0) return null;
  return Math.round(num * 1_000_000);
}

export function sanitizeError(err) {
  const msg = String(err?.message ?? err ?? '操作失败。');
  return msg.replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer [REDACTED]').slice(0, 500);
}

export function countBy(items) {
  const out = {};
  for (const x of items ?? []) {
    if (x == null) continue;
    out[x] = (out[x] ?? 0) + 1;
  }
  return out;
}

export function pageOf(items, offset = 0, limit = 20, maxLimit = 200) {
  const off = Math.max(0, Number(offset) || 0);
  const cap = Math.max(1, Number(maxLimit) || 200);
  const lim = Math.max(1, Math.min(cap, Number(limit) || 20));
  const slice = items.slice(off, off + lim);
  const nextOffset = off + slice.length < items.length ? off + slice.length : null;
  const previous = off > 0 ? Math.max(0, off - lim) : null;
  return {
    items: slice,
    total: items.length,
    offset: off,
    limit: lim,
    hasMore: nextOffset !== null,
    nextOffset,
    next: nextOffset,
    previous,
  };
}

export function memoryGroup(uiType) {
  return MEMORY_TYPE_SPECS[uiType]?.group ?? 'knowledge_network';
}

// Map Carbon single-track DB row -> Dashboard v4 8-type classification
export function deriveUiType(row) {
  if (!row) return 'knowledge';
  if (row.form === 'skill') return 'skill';
  if (row.form === 'cognition') {
    if (row.cognition_kind === 'project') return 'project';
    return 'knowledge';
  }
  const mt = row.mem_type ?? 'knowledge';
  if (mt === 'rule') {
    if (row.rule_kind === 'preference') return 'preference';
    if (row.rule_kind === 'role') return 'role';
    return 'principle';
  }
  return UI_MEMORY_TYPES.includes(mt) ? mt : 'knowledge';
}

export function deriveCandidateKind(row, hasPublishedPeer) {
  if (row.publication !== 'candidate') return null;
  const uiType = deriveUiType(row);
  const needsAuth = Boolean(MEMORY_TYPE_SPECS[uiType]?.authorizationRequired) || (row.form === 'cognition' && row.cognition_kind === 'core');
  if (needsAuth) return hasPublishedPeer ? 'authorization_revision' : 'authorization_new';
  return hasPublishedPeer ? 'knowledge_revision' : 'knowledge_new';
}

export function entryToUiSummary(row, { root, aliasesMap = {}, hasPublishedPeer = false } = {}) {
  const uiType = deriveUiType(row);
  const memberships = parseJsonSafe(row.memberships_json, []);
  const tags = parseJsonSafe(row.tags_json, []);
  const frontAliases = parseJsonSafe(row.aliases_json, []);
  const sidecarAliases = aliasesMap[row.id] ?? [];
  const projectIds = parseJsonSafe(row.project_ids_json, []);
  const basis = parseJsonSafe(row.basis_json, []);
  const provenance = parseJsonSafe(row.provenance_json, {});
  const holdReasons = parseJsonSafe(row.hold_reasons_json, []);
  let relFile = row.rel_path || null;
  let skillFileCount = 0;
  if (row.form === 'skill') {
    const workSkillRel = `skills/${row.id}/SKILL.md`;
    if (root && statSafe(path.join(root, workSkillRel))?.isFile()) {
      relFile = workSkillRel;
    }
    const sm = parseJsonSafe(row.skill_manifest_json, null);
    skillFileCount = Array.isArray(sm?.files) ? sm.files.length : 0;
  }
  return {
    id: row.id,
    version: row.version,
    title: row.title || row.id,
    purpose: row.purpose || '',
    form: row.form || 'memory',
    cognitionKind: row.cognition_kind ?? null,
    type: uiType,
    memType: row.mem_type ?? null,
    typeLabel: MEMORY_TYPE_SPECS[uiType]?.label ?? uiType,
    group: memoryGroup(uiType),
    knowledgeKind: row.knowledge_kind ?? null,
    ruleKind: row.rule_kind ?? null,
    strength: row.strength ?? null,
    principleScope: row.principle_scope ?? (uiType === 'principle' ? 'unclassified' : null),
    publication: row.publication || 'published',
    scope: row.publication === 'candidate' ? 'candidate' : 'verified',
    verification: row.verification || 'unknown',
    lifecycle: row.lifecycle || 'active',
    userMaintained: Boolean(row.user_maintained),
    ...(row.form === 'skill' ? { skillFileCount } : {}),
    eventAt: row.event_at ?? null,
    displayDate: row.event_at || (row.updated_at ? new Date(row.updated_at).toISOString().slice(0, 10) : null),
    outcome: row.outcome ?? null,
    date: row.updated_at ? new Date(row.updated_at).toISOString() : null,
    updatedAt: row.updated_at ?? null,
    tags,
    aliases: frontAliases,
    searchAliases: [...new Set([...frontAliases, ...sidecarAliases])],
    sidecarAliases,
    projectIds,
    memberships,
    basis,
    provenance,
    holdReasons: Array.isArray(holdReasons) ? holdReasons : [],
    holdBucket: row.publication === 'candidate' ? classifyHoldBucket(holdReasons) : null,
    baseVersion: row.base_version ?? null,
    previous: row.previous_version ?? null,
    authorityQuote: row.authority_quote ?? null,
    sessionInjection: Boolean(row.session_injection),
    candidateKind: deriveCandidateKind(row, hasPublishedPeer),
    zone: row.zone || (row.form === 'skill' || row.mem_type === 'rule' ? 'craft' : row.mem_type === 'idea' ? 'idea' : row.knowledge_kind ? 'knowledge' : row.cognition_kind === 'project' || row.mem_type === 'experience' ? 'project' : null),
    track: row.track ?? null,
    projectStatus: row.project_status ?? null,
    timelineModule: row.timeline_module ?? null,
    ideaStatus: row.idea_status ?? null,
    privacy: row.privacy || 'private',
    currentStage: row.current_stage ?? null,
    nextStep: row.next_step ?? null,
    openQuestions: parseJsonSafe(row.open_questions_json, []),
    historical: Boolean(row.historical),
    file: relFile,
    fullPath: relFile && root ? path.resolve(root, relFile) : null,
    fileUri: relFile && root ? pathToFileURL(path.resolve(root, relFile)).href : null,
  };
}

export function compareRevisions(beforeText, afterText) {
  const aLines = String(beforeText ?? '').split(/\r?\n/);
  const bLines = String(afterText ?? '').split(/\r?\n/);
  const aSet = new Set(aLines);
  const bSet = new Set(bLines);
  const addedLines = [];
  const removedLines = [];
  const hunks = [];
  for (const line of aLines) {
    if (!bSet.has(line)) {
      removedLines.push(line);
      if (hunks.length < 120) hunks.push({ type: 'removed', text: line });
    }
  }
  for (const line of bLines) {
    if (!aSet.has(line)) {
      addedLines.push(line);
      if (hunks.length < 120) hunks.push({ type: 'added', text: line });
    }
  }
  return {
    bodyChanged: addedLines.length > 0 || removedLines.length > 0,
    added: { total: addedLines.length, lines: addedLines.slice(0, 80) },
    removed: { total: removedLines.length, lines: removedLines.slice(0, 80) },
    unchanged: Math.max(0, bLines.length - addedLines.length),
    hunks,
  };
}

export function defaultHomes({ root = null, host, runtimeDir } = {}) {
  const resolved = resolveAllCorpusSources({ root, host, runtimeDir });
  return {
    codex: resolved.codex.home,
    antigravity: resolved.antigravity.home,
  };
}

// Per-root in-memory runtime context (credential cache, schedule cache, balance cache, previews, active manual tasks)
const FAST_CACHE_MEM_TTL_MS = 300_000;      // 5 min in-memory fresh TTL
const FAST_CACHE_DISK_TTL_MS = 900_000;     // 15 min stale-while-revalidate disk TTL
const FAST_CACHE_BG_REFRESH_MS = 60_000;    // trigger async refresh if disk cache > 60s old

function fastCachePath(root, opts = {}) {
  const layout = resolveLayout(root, opts);
  return path.join(layout.runtimeDir, 'dashboard-fast-cache.json');
}

function readFastCache(root, opts = {}) {
  return readJsonSafe(fastCachePath(root, opts), { credentials: {}, schedule: null });
}

function writeFastCache(root, patchFn, opts = {}) {
  try {
    const file = fastCachePath(root, opts);
    const cur = readJsonSafe(file, { credentials: {}, schedule: null });
    const next = patchFn(cur && typeof cur === 'object' ? cur : { credentials: {}, schedule: null });
    writeJsonAtomic(file, next);
  } catch {}
}

const CONTEXTS = new Map();
export function getDashCtx(root) {
  const key = path.resolve(root);
  if (!CONTEXTS.has(key)) {
    CONTEXTS.set(key, {
      credCache: new Map(), // ref -> { value, at }
      credInflight: new Map(), // ref -> Promise
      schedCache: null,
      schedInflight: null,
      balanceCache: new Map(), // profileId -> { value, at }
      previews: new Map(), // previewId -> preview
      importJob: null,
      learningTasks: new Map(), // taskId -> { status, abort, startedAt, ... }
    });
  }
  return CONTEXTS.get(key);
}

export function invalidateCredCache(root, ref = null, opts = {}) {
  const ctx = getDashCtx(root);
  if (ref) ctx.credCache.delete(ref);
  else ctx.credCache.clear();
  writeFastCache(root, (cur) => {
    const creds = { ...(cur.credentials ?? {}) };
    if (ref) delete creds[ref];
    else return { ...cur, credentials: {} };
    return { ...cur, credentials: creds };
  }, opts);
}

export async function getCredentialStatusCached(root, ref, { force = false, deps = {}, host, runtimeDir } = {}) {
  const safeRef = String(ref || '').trim();
  if (!safeRef) return { credentialRef: '', status: 'missing', configured: false, command: 'ym learner credential set' };
  const ctx = getDashCtx(root);
  const hasMock = typeof deps.hasCredential === 'function';
  const now = Date.now();

  if (!force && !hasMock) {
    const mem = ctx.credCache.get(safeRef);
    if (mem && now - mem.at < FAST_CACHE_MEM_TTL_MS) return mem.value;
    const disk = readFastCache(root, { host, runtimeDir })?.credentials?.[safeRef];
    if (disk?.value && Number.isFinite(disk.at) && now - disk.at < FAST_CACHE_DISK_TTL_MS) {
      ctx.credCache.set(safeRef, { value: disk.value, at: disk.at });
      if (now - disk.at > FAST_CACHE_BG_REFRESH_MS && !ctx.credInflight.has(safeRef)) {
        // Stale-while-revalidate in background without blocking caller
        getCredentialStatusCached(root, safeRef, { force: true, deps, host, runtimeDir }).catch(() => {});
      }
      return disk.value;
    }
  } else if (!force && hasMock) {
    const mem = ctx.credCache.get(safeRef);
    if (mem && now - mem.at < 30_000) return mem.value;
  }

  if (!hasMock && ctx.credInflight.has(safeRef)) {
    return ctx.credInflight.get(safeRef);
  }

  const compute = (async () => {
    let value;
    if (hasMock) {
      const ok = await deps.hasCredential(safeRef);
      value = { credentialRef: safeRef, status: ok ? 'configured' : 'missing', configured: Boolean(ok), command: `ym.cmd profile` };
    } else if (process.platform !== 'win32') {
      value = { credentialRef: safeRef, status: 'unavailable', configured: false, command: 'Windows Credential Manager only' };
    } else {
      try {
        const ok = await hasCredentialAsync(safeRef);
        value = { credentialRef: safeRef, status: ok ? 'configured' : 'missing', configured: Boolean(ok), command: `Windows Credential Manager: YM-memory/learner/${safeRef}` };
      } catch (err) {
        value = { credentialRef: safeRef, status: 'error', configured: false, error: sanitizeError(err) };
      }
    }
    const stampedAt = Date.now();
    ctx.credCache.set(safeRef, { value, at: stampedAt });
    if (!hasMock) {
      writeFastCache(root, (cur) => ({
        ...cur,
        credentials: { ...(cur.credentials ?? {}), [safeRef]: { value, at: stampedAt } },
      }), { host, runtimeDir });
    }
    return value;
  })();

  if (!hasMock) {
    ctx.credInflight.set(safeRef, compute);
    try {
      return await compute;
    } finally {
      ctx.credInflight.delete(safeRef);
    }
  }
  return compute;
}

export function getDreamTaskName(root) {
  const hash = crypto.createHash('sha256').update(path.resolve(root).toLowerCase()).digest('hex').slice(0, 16);
  return `YM-memory-Dreaming-${hash}`;
}

export async function getScheduleStatusCached(root, { force = false, deps = {}, host, runtimeDir } = {}) {
  const ctx = getDashCtx(root);
  const hasMock = typeof deps.runScheduler === 'function';
  const now = Date.now();

  if (!force && !hasMock) {
    if (ctx.schedCache && now - ctx.schedCache.at < FAST_CACHE_MEM_TTL_MS) return ctx.schedCache.value;
    const disk = readFastCache(root, { host, runtimeDir })?.schedule;
    if (disk?.value && Number.isFinite(disk.at) && now - disk.at < FAST_CACHE_DISK_TTL_MS) {
      ctx.schedCache = { value: disk.value, at: disk.at };
      if (now - disk.at > FAST_CACHE_BG_REFRESH_MS && !ctx.schedInflight) {
        getScheduleStatusCached(root, { force: true, deps, host, runtimeDir }).catch(() => {});
      }
      return disk.value;
    }
  } else if (!force && hasMock && ctx.schedCache && now - ctx.schedCache.at < 30_000) {
    return ctx.schedCache.value;
  }

  if (!hasMock && ctx.schedInflight) {
    return ctx.schedInflight;
  }

  const taskName = getDreamTaskName(root);
  const compute = (async () => {
    let value;
    if (hasMock) {
      value = await deps.runScheduler('Status', { name: taskName });
    } else if (process.platform !== 'win32') {
      value = { supported: false, installed: false, owned: false, enabled: false, name: taskName };
    } else {
      try {
        const raw = await manageScheduledTaskAsync('Status', { name: taskName });
        value = {
          supported: true,
          owned: Boolean(raw?.installed),
          installed: Boolean(raw?.installed),
          enabled: Boolean(raw?.enabled),
          consistent: true,
          state: raw?.state ?? null,
          name: taskName,
        };
      } catch (err) {
        value = { supported: true, owned: false, installed: false, enabled: false, name: taskName, error: sanitizeError(err) };
      }
    }
    const stampedAt = Date.now();
    ctx.schedCache = { value, at: stampedAt };
    if (!hasMock) {
      writeFastCache(root, (cur) => ({
        ...cur,
        schedule: { value, at: stampedAt },
      }), { host, runtimeDir });
    }
    return value;
  })();

  if (!hasMock) {
    ctx.schedInflight = compute;
    try {
      return await compute;
    } finally {
      ctx.schedInflight = null;
    }
  }
  return compute;
}

export function readDashboardUiState(root, opts = {}) {
  const layout = resolveLayout(root, opts);
  return readJsonSafe(path.join(layout.runtimeDir, 'dashboard-ui-state.json'), {});
}

export function saveDashboardUiState(root, incoming, opts = {}) {
  const layout = resolveLayout(root, opts);
  const current = readDashboardUiState(root, opts);
  const next = { ...current, ...(incoming && typeof incoming === 'object' ? incoming : {}), updatedAt: new Date().toISOString() };
  writeJsonAtomic(path.join(layout.runtimeDir, 'dashboard-ui-state.json'), next);
  return next;
}

// Compute exact usage summary directly from Carbon stateDb (usage_attempts + usage_operations)
function localDayKey(ms) {
  const d = new Date(ms);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

export function summarizeUsageFromSqlite(stateDb, { period = null, sinceMs = null, untilMs = null, profileId = null, provider = null, model = null } = {}) {
  const clauses = [];
  const params = [];
  if (sinceMs != null) {
    clauses.push('a.created_at >= ?');
    params.push(sinceMs);
  }
  if (untilMs != null) {
    clauses.push('a.created_at < ?');
    params.push(untilMs);
  }
  if (sinceMs == null && untilMs == null && period) {
    // period is 'YYYY-MM-DD' or 'YYYY-MM'
    if (period.length === 10) {
      const start = Date.parse(`${period}T00:00:00.000Z`);
      const end = start + 86_400_000;
      clauses.push('a.created_at >= ? AND a.created_at < ?');
      params.push(start, end);
    } else if (period.length === 7) {
      const [y, m] = period.split('-').map(Number);
      const start = Date.UTC(y, m - 1, 1);
      const end = Date.UTC(y, m, 1);
      clauses.push('a.created_at >= ? AND a.created_at < ?');
      params.push(start, end);
    }
  }
  if (profileId) { clauses.push('a.profile_id = ?'); params.push(profileId); }
  if (provider) { clauses.push('a.provider = ?'); params.push(provider); }
  if (model) { clauses.push('a.model = ?'); params.push(model); }
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';

  const rows = stateDb.prepare(`
    SELECT a.*, o.stage, o.origin
    FROM usage_attempts a
    LEFT JOIN usage_operations o ON o.operation_id = a.operation_id
    ${where}
  `).all(...params);

  let requests = 0;
  let pricedRequests = 0;
  let inputTokens = 0;
  let cachedInputTokens = 0;
  let outputTokens = 0;
  let knownTotal = 0;
  let unknown = 0;
  let frozenMicros = 0;
  const byMode = {};

  for (const r of rows) {
    requests++;
    inputTokens += Number(r.input_tokens ?? 0);
    cachedInputTokens += Number(r.cached_input_tokens ?? 0);
    outputTokens += Number(r.output_tokens ?? 0);

    const modeKey = r.stage || 'formal_learning';
    if (!byMode[modeKey]) {
      byMode[modeKey] = { requests: 0, inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, costMicros: 0, unknown: 0 };
    }
    byMode[modeKey].requests++;
    byMode[modeKey].inputTokens += Number(r.input_tokens ?? 0);
    byMode[modeKey].cachedInputTokens += Number(r.cached_input_tokens ?? 0);
    byMode[modeKey].outputTokens += Number(r.output_tokens ?? 0);

    if (r.lifecycle_state === 'dispatched_unconfirmed' || r.lifecycle_state === 'created_not_sent' || r.lifecycle_state === 'response_persisted') {
      frozenMicros += Number(r.reserved_micros ?? 0);
      unknown++;
      byMode[modeKey].unknown++;
    } else if (r.settled_micros != null) {
      pricedRequests++;
      knownTotal += Number(r.settled_micros);
      byMode[modeKey].costMicros += Number(r.settled_micros);
    } else {
      unknown++;
      byMode[modeKey].unknown++;
    }
  }

  const byModeFormatted = {};
  for (const [k, m] of Object.entries(byMode)) {
    byModeFormatted[k] = {
      requests: m.requests,
      inputTokens: m.inputTokens,
      cachedInputTokens: m.cachedInputTokens,
      outputTokens: m.outputTokens,
      costMicros: { knownTotal: m.costMicros, unknown: m.unknown },
      cacheHitRate: m.inputTokens > 0 ? Number((m.cachedInputTokens / m.inputTokens).toFixed(4)) : null,
    };
  }

  const totalTokens = inputTokens + outputTokens;
  const cacheHitRate = inputTokens > 0 ? Number((cachedInputTokens / inputTokens).toFixed(4)) : null;
  return {
    requests,
    pricedRequests,
    usage: {
      inputTokens: { knownTotal: inputTokens },
      cachedInputTokens: { knownTotal: cachedInputTokens },
      outputTokens: { knownTotal: outputTokens },
      totalTokens: { knownTotal: totalTokens },
    },
    tokens: { input: inputTokens, cachedInput: cachedInputTokens, output: outputTokens, total: totalTokens },
    costMicros: { knownTotal, unknown, frozenMicros },
    budgetMicros: knownTotal + frozenMicros,
    cacheHitRate,
    byMode: byModeFormatted,
  };
}

export function buildUsageTimeSeries(stateDb, { chartDays = 7, heatmapWeeks = 10, profileId = null, provider = null, model = null, now = Date.now() } = {}) {
  const todayStart = new Date(now);
  todayStart.setHours(0, 0, 0, 0);
  const todayDow = (todayStart.getDay() + 6) % 7; // Mon=0 .. Sun=6
  const totalHeatmapDays = Math.max(heatmapWeeks * 7, chartDays) + todayDow;
  const startMs = todayStart.getTime() - (totalHeatmapDays - 1) * 86_400_000;

  const clauses = ['a.created_at >= ?'];
  const params = [startMs];
  if (profileId) { clauses.push('a.profile_id = ?'); params.push(profileId); }
  if (provider) { clauses.push('a.provider = ?'); params.push(provider); }
  if (model) { clauses.push('a.model = ?'); params.push(model); }

  const rows = stateDb.prepare(`
    SELECT a.created_at, a.input_tokens, a.cached_input_tokens, a.output_tokens, a.settled_micros, a.lifecycle_state
    FROM usage_attempts a
    WHERE ${clauses.join(' AND ')}
  `).all(...params);

  const byDay = new Map();
  for (const r of rows) {
    const key = localDayKey(Number(r.created_at));
    let bucket = byDay.get(key);
    if (!bucket) {
      bucket = { date: key, requests: 0, inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, totalTokens: 0, costMicros: 0 };
      byDay.set(key, bucket);
    }
    bucket.requests++;
    const inT = Number(r.input_tokens ?? 0);
    const outT = Number(r.output_tokens ?? 0);
    bucket.inputTokens += inT;
    bucket.cachedInputTokens += Number(r.cached_input_tokens ?? 0);
    bucket.outputTokens += outT;
    bucket.totalTokens += inT + outT;
    if (r.settled_micros != null && !['dispatched_unconfirmed', 'created_not_sent', 'response_persisted'].includes(r.lifecycle_state)) {
      bucket.costMicros += Number(r.settled_micros);
    }
  }

  // Daily bar chart series (ending today)
  const dailySeries = [];
  for (let i = chartDays - 1; i >= 0; i--) {
    const dMs = todayStart.getTime() - i * 86_400_000;
    const key = localDayKey(dMs);
    const b = byDay.get(key);
    dailySeries.push({
      date: key,
      label: key.slice(5),
      requests: b?.requests ?? 0,
      inputTokens: b?.inputTokens ?? 0,
      cachedInputTokens: b?.cachedInputTokens ?? 0,
      outputTokens: b?.outputTokens ?? 0,
      totalTokens: b?.totalTokens ?? 0,
      costMicros: b?.costMicros ?? 0,
      costUsd: (b?.costMicros ?? 0) / 1_000_000,
    });
  }

  // Contribution heatmap grid (heatmapWeeks full columns Mon..Sun ending in current week)
  const mondayOfThisWeek = todayStart.getTime() - todayDow * 86_400_000;
  const gridStart = mondayOfThisWeek - (heatmapWeeks - 1) * 7 * 86_400_000;
  const heatmap = [];
  for (let w = 0; w < heatmapWeeks; w++) {
    for (let dow = 0; dow < 7; dow++) {
      const dMs = gridStart + (w * 7 + dow) * 86_400_000;
      const key = localDayKey(dMs);
      const isFuture = dMs > todayStart.getTime();
      const b = isFuture ? null : byDay.get(key);
      heatmap.push({
        date: key,
        week: w,
        dow,
        future: isFuture,
        requests: b?.requests ?? 0,
        totalTokens: b?.totalTokens ?? 0,
        costMicros: b?.costMicros ?? 0,
        costUsd: (b?.costMicros ?? 0) / 1_000_000,
      });
    }
  }

  return { dailySeries, heatmap };
}

export function loadAliasesMap(root, opts = {}) {
  return readRetrievalAliases(root, opts).entries ?? {};
}

export { RELATION_SPECS };
