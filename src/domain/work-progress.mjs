import fs from 'node:fs';
import path from 'node:path';
import { resolveLayout, sha256Text } from '../core/constants.mjs';
import { ensureDir, readJsonSafe, readTextUtf8, statSafe, writeJsonAtomic } from '../core/fs-atomic.mjs';
import { validEntryId } from './types.mjs';

export const WORK_PROGRESS_SCHEMA = 'ym-work-progress-v1';
export const WORK_STATUSES = Object.freeze(['in_progress', 'paused', 'blocked', 'completed']);

function workFilePath(root, projectId, opts = {}) {
  if (!validEntryId(projectId)) {
    throw new Error(`Invalid projectId for work progress: '${projectId}'`);
  }
  const layout = resolveLayout(root, opts);
  return path.join(layout.workDir, `${projectId}.json`);
}

function cleanStringList(list, maxItems = 40) {
  if (!Array.isArray(list)) return [];
  return [...new Set(list.map((s) => String(s ?? '').trim()).filter(Boolean))].slice(0, maxItems);
}

// Enforce strictly repo-relative POSIX paths for Tier-1 dual-sync safety (NEVER absolute paths, NEVER '..' traversal!)
function normalizeRepoRelPath(raw) {
  if (typeof raw !== 'string') return null;
  const cleaned = raw.trim().replace(/\\/g, '/').replace(/^\.\//, '');
  if (!cleaned) return null;
  if (/^[A-Za-z]:\//.test(cleaned) || cleaned.startsWith('/') || cleaned.startsWith('~')) return null;
  const parts = cleaned.split('/').filter(Boolean);
  if (parts.length === 0 || parts.some((p) => p === '..' || p === '.')) return null;
  return parts.join('/');
}

// Normalize optional rejectedPaths with mandatory `unverified_working_note` epistemic tag
function normalizeRejectedPaths(list, nowIso) {
  if (!Array.isArray(list)) return [];
  const out = [];
  const seen = new Set();
  for (const item of list) {
    if (out.length >= 20) break;
    const rawPath = typeof item === 'string' ? item.trim() : String(item?.path ?? '').trim();
    if (!rawPath) continue;
    const key = rawPath.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      path: rawPath.slice(0, 240),
      reason: typeof item === 'object' && item?.reason ? String(item.reason).trim().slice(0, 320) : '',
      ...(typeof item === 'object' && item?.evidenceRef ? { evidenceRef: String(item.evidenceRef).trim().slice(0, 120) } : {}),
      noteKind: 'unverified_working_note', // Hard anti-distortion boundary: never an authoritative verified claim!
      recordedAt: typeof item === 'object' && item?.recordedAt ? String(item.recordedAt) : nowIso,
    });
  }
  return out;
}

// Normalize content-hashed artifact digests (relative paths + LF-normalized sha256 prefix, ZERO mtime!).
// Precedence: 1) explicitDigests passed in THIS call; 2) freshly hashed repo-relative files in workspaceRoot;
// 3) fallbackDigests from prior record ONLY for files still present in artifacts that couldn't be freshly hashed.
function normalizeArtifactDigests(explicitDigests, artifacts = [], workspaceRoot = null, fallbackDigests = null, { artifactsExplicit = false } = {}) {
  const byRel = new Map();
  if (Array.isArray(explicitDigests)) {
    for (const d of explicitDigests) {
      const rel = normalizeRepoRelPath(d?.relPath ?? d?.path);
      const sha = typeof d?.sha256 === 'string' && /^[0-9a-f]{8,64}$/i.test(d.sha256.trim())
        ? d.sha256.trim().toLowerCase().slice(0, 16)
        : null;
      if (!rel || !sha) continue;
      byRel.set(rel, {
        relPath: rel,
        sha256: sha,
        ...(typeof d?.gitHead === 'string' && d.gitHead.trim() ? { gitHead: d.gitHead.trim().slice(0, 16) } : {}),
      });
    }
  }
  const normalizedArtifacts = new Set();
  for (const art of artifacts ?? []) {
    const rel = normalizeRepoRelPath(art);
    if (rel) normalizedArtifacts.add(rel);
  }
  // Auto-hash existing repo-relative artifacts when workspaceRoot is explicitly provided (always refreshes stale hashes!)
  if (typeof workspaceRoot === 'string' && workspaceRoot.trim() && statSafe(workspaceRoot)?.isDirectory()) {
    const absRoot = path.resolve(workspaceRoot);
    for (const rel of normalizedArtifacts) {
      if (byRel.has(rel)) continue; // Explicit digest in THIS call wins
      const full = path.resolve(absRoot, rel);
      if (!full.startsWith(absRoot + path.sep) && full !== absRoot) continue;
      const info = statSafe(full);
      if (!info?.isFile() || info.size > 4 * 1024 * 1024) continue;
      const text = readTextUtf8(full, null);
      if (text !== null) {
        byRel.set(rel, { relPath: rel, sha256: sha256Text(text).slice(0, 16) });
      }
    }
  }
  // Carry over prior digests ONLY when explicitDigests wasn't passed and the file is still in artifacts (no zombie digests!)
  if (explicitDigests === undefined && Array.isArray(fallbackDigests)) {
    if (!(artifactsExplicit && normalizedArtifacts.size === 0)) {
      for (const d of fallbackDigests) {
        const rel = normalizeRepoRelPath(d?.relPath ?? d?.path);
        const sha = typeof d?.sha256 === 'string' && /^[0-9a-f]{8,64}$/i.test(d.sha256.trim())
          ? d.sha256.trim().toLowerCase().slice(0, 16)
          : null;
        if (!rel || !sha || byRel.has(rel)) continue;
        if (normalizedArtifacts.size > 0 && !normalizedArtifacts.has(rel)) continue;
        byRel.set(rel, {
          relPath: rel,
          sha256: sha,
          ...(typeof d?.gitHead === 'string' && d.gitHead.trim() ? { gitHead: d.gitHead.trim().slice(0, 16) } : {}),
        });
      }
    }
  }
  return [...byRel.values()].slice(0, 30);
}

// Pure read-only drift verification against workspace files using content sha256 (immune to WPS mtime shifts!)
export function verifyWorkArtifactDigests(work, workspaceRoot) {
  const digests = Array.isArray(work?.artifactDigests) ? work.artifactDigests : [];
  if (digests.length === 0 || typeof workspaceRoot !== 'string' || !workspaceRoot.trim()) {
    return null;
  }
  const absRoot = path.resolve(workspaceRoot);
  if (!statSafe(absRoot)?.isDirectory()) return null;

  const items = [];
  let driftedCount = 0;
  let missingCount = 0;
  for (const d of digests) {
    const rel = normalizeRepoRelPath(d?.relPath);
    if (!rel || !d?.sha256) continue;
    const full = path.resolve(absRoot, rel);
    if (!full.startsWith(absRoot + path.sep) && full !== absRoot) continue;
    const info = statSafe(full);
    if (!info?.isFile()) {
      missingCount++;
      items.push({ relPath: rel, status: 'missing', recordedSha: d.sha256, currentSha: null });
      continue;
    }
    const text = readTextUtf8(full, null);
    const currentSha = text !== null ? sha256Text(text).slice(0, 16) : null;
    const unchanged = Boolean(currentSha && currentSha.startsWith(d.sha256.slice(0, 16)));
    if (!unchanged) driftedCount++;
    items.push({
      relPath: rel,
      status: unchanged ? 'unchanged' : 'drifted',
      recordedSha: d.sha256,
      currentSha,
    });
  }
  return {
    checked: items.length,
    driftedCount,
    missingCount,
    allUnchanged: driftedCount === 0 && missingCount === 0,
    items,
  };
}

export function readProjectWorkProgress(root, projectId, opts = {}) {
  const file = workFilePath(root, projectId, opts);
  const doc = readJsonSafe(file, null);
  if (!doc || doc.schema !== WORK_PROGRESS_SCHEMA || !Array.isArray(doc.works)) {
    return {
      schema: WORK_PROGRESS_SCHEMA,
      projectId,
      activeWorkId: null,
      works: [],
    };
  }
  return doc;
}

export function upsertProjectWorkProgress(root, stateDb, input, opts = {}) {
  const {
    projectId,
    workId: rawWorkId = 'current',
    status = 'in_progress',
    stage = undefined,
    goal,
    completed = undefined,
    pending = undefined,
    blockedBy = undefined,
    openIssues = undefined,
    artifacts = undefined,
    relatedRefs = undefined,
    nextAction = undefined,
    rejectedPaths = undefined,
    artifactDigests = undefined,
    workspaceRoot = null,
    now = Date.now(),
  } = input ?? {};

  const workId = typeof rawWorkId === 'string' && rawWorkId.trim() ? rawWorkId.trim() : 'current';
  if (!validEntryId(projectId)) throw new Error(`Invalid projectId: '${projectId}'`);
  if (!validEntryId(workId)) throw new Error(`Invalid workId: '${workId}'`);
  if (!WORK_STATUSES.includes(status)) {
    throw new Error(`Invalid work progress status '${status}'. Must be one of: ${WORK_STATUSES.join(', ')}`);
  }
  if (typeof goal !== 'string' || !goal.trim()) {
    throw new Error('Work progress requires a non-empty goal.');
  }

  const doc = readProjectWorkProgress(root, projectId, opts);
  const existing = doc.works.find((w) => w.workId === workId) ?? null;
  const nowIso = new Date(now).toISOString();
  const cleanStage = stage !== undefined ? String(stage ?? '').trim().slice(0, 200) : (existing?.stage ?? '');
  const cleanCompleted = completed !== undefined ? cleanStringList(completed) : (existing?.completed ?? []);
  const cleanPending = pending !== undefined ? cleanStringList(pending) : (existing?.pending ?? []);
  const cleanBlockedBy = blockedBy !== undefined ? cleanStringList(blockedBy) : (existing?.blockedBy ?? []);
  const cleanOpenIssues = openIssues !== undefined ? cleanStringList(openIssues) : (existing?.openIssues ?? []);
  const cleanArtifacts = artifacts !== undefined ? cleanStringList(artifacts) : (existing?.artifacts ?? []);
  const cleanRelatedRefs = relatedRefs !== undefined ? cleanStringList(relatedRefs) : (existing?.relatedRefs ?? []);
  const cleanNextAction = nextAction !== undefined ? String(nextAction ?? '').trim() : (existing?.nextAction ?? '');
  const normRejected = rejectedPaths !== undefined
    ? normalizeRejectedPaths(rejectedPaths, nowIso)
    : (existing?.rejectedPaths ?? []);
  const normDigests = normalizeArtifactDigests(
    artifactDigests,
    cleanArtifacts,
    workspaceRoot,
    existing?.artifactDigests,
    { artifactsExplicit: artifacts !== undefined },
  );

  const record = {
    workId,
    status,
    ...(cleanStage ? { stage: cleanStage } : {}),
    goal: goal.trim(),
    completed: cleanCompleted,
    pending: cleanPending,
    blockedBy: cleanBlockedBy,
    ...(cleanOpenIssues.length > 0 ? { openIssues: cleanOpenIssues } : {}),
    artifacts: cleanArtifacts,
    relatedRefs: cleanRelatedRefs,
    nextAction: cleanNextAction,
    ...(normRejected.length > 0 ? { rejectedPaths: normRejected } : {}),
    ...(normDigests.length > 0 ? { artifactDigests: normDigests } : {}),
    lastConfirmedAt: nowIso,
  };

  const idx = doc.works.findIndex((w) => w.workId === workId);
  if (idx >= 0) doc.works[idx] = record;
  else doc.works.push(record);

  if (status !== 'completed') {
    doc.activeWorkId = workId;
  } else if (doc.activeWorkId === workId) {
    const anotherActive = doc.works.find((w) => w.status !== 'completed');
    doc.activeWorkId = anotherActive ? anotherActive.workId : workId;
  }

  const file = workFilePath(root, projectId, opts);
  ensureDir(path.dirname(file));
  writeJsonAtomic(file, doc);

  if (stateDb) {
    syncProjectWorkToStateDb(stateDb, doc, now);
  }

  return { file, doc, work: record };
}

export function syncProjectWorkToStateDb(stateDb, doc, now = Date.now()) {
  stateDb.exec('BEGIN IMMEDIATE');
  try {
    stateDb.prepare('DELETE FROM work_checkpoints WHERE project_id = ?').run(doc.projectId);
    const ins = stateDb.prepare(`
      INSERT INTO work_checkpoints (
        project_id, work_id, is_active, status, goal,
        completed_json, pending_json, blocked_by_json,
        artifacts_json, related_refs_json, next_action, last_confirmed_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (const w of doc.works) {
      const isActive = w.workId === doc.activeWorkId && w.status !== 'completed' ? 1 : 0;
      const confirmedMs = Number.isFinite(Date.parse(w.lastConfirmedAt)) ? Date.parse(w.lastConfirmedAt) : now;
      ins.run(
        doc.projectId,
        w.workId,
        isActive,
        w.status,
        w.goal,
        JSON.stringify(w.completed ?? []),
        JSON.stringify(w.pending ?? []),
        JSON.stringify(w.blockedBy ?? []),
        JSON.stringify(w.artifacts ?? []),
        JSON.stringify(w.relatedRefs ?? []),
        w.nextAction ?? '',
        confirmedMs,
      );
    }
    stateDb.prepare('UPDATE visibility_state SET work_epoch = work_epoch + 1, updated_at = ? WHERE singleton_id = 1').run(now);
    stateDb.exec('COMMIT');
  } catch (err) {
    try { stateDb.exec('ROLLBACK'); } catch {}
    throw err;
  }
}

export function syncAllWorkFilesToStateDb(root, stateDb, opts = {}) {
  const layout = resolveLayout(root, opts);
  if (!statSafe(layout.workDir)?.isDirectory()) return 0;
  let count = 0;
  for (const name of fs.readdirSync(layout.workDir).filter((f) => f.endsWith('.json')).sort()) {
    const doc = readJsonSafe(path.join(layout.workDir, name), null);
    if (doc && doc.schema === WORK_PROGRESS_SCHEMA && doc.projectId) {
      syncProjectWorkToStateDb(stateDb, doc);
      count++;
    }
  }
  return count;
}

export function queryActiveWorkCheckpoints(stateDb, projectId = null) {
  const rows = projectId
    ? stateDb.prepare('SELECT * FROM work_checkpoints WHERE project_id = ? ORDER BY is_active DESC, last_confirmed_at DESC').all(projectId)
    : stateDb.prepare('SELECT * FROM work_checkpoints WHERE is_active = 1 ORDER BY last_confirmed_at DESC LIMIT 20').all();
  return rows.map((r) => ({
    projectId: r.project_id,
    workId: r.work_id,
    isActive: Boolean(r.is_active),
    status: r.status,
    goal: r.goal,
    completed: JSON.parse(r.completed_json || '[]'),
    pending: JSON.parse(r.pending_json || '[]'),
    blockedBy: JSON.parse(r.blocked_by_json || '[]'),
    artifacts: JSON.parse(r.artifacts_json || '[]'),
    relatedRefs: JSON.parse(r.related_refs_json || '[]'),
    nextAction: r.next_action || '',
    lastConfirmedAt: new Date(r.last_confirmed_at).toISOString(),
  }));
}
