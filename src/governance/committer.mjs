import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { getDeviceId, resolveLayout, sha256Canonical } from '../core/constants.mjs';
import { ensureDir, writeTextAtomic } from '../core/fs-atomic.mjs';
import { evaluateClaimContinuation, normalizeClaims } from '../domain/claims.mjs';
import { parseFrontmatterDocument, renderCanonicalMarkdown } from '../domain/markdown.mjs';
import { applyMarkdownPatchOps, evaluateAntiDestructionGuards } from '../domain/markdown-patch.mjs';
import { appendLedgerEvent, computeEventId, computeEvidenceKey, INDEPENDENT_METHODS, NEGATIVE_VERDICTS } from '../domain/observations.mjs';
import { batchUpsertAliases } from '../domain/retrieval-aliases.mjs';
import { commitSnapshot, recoverCommitFromJournal } from '../domain/snapshot-committer.mjs';
import { materializeIndex, refreshAliasIndex } from '../domain/materializer.mjs';
import { inferDefaultZone, isUserProtectedEntry, normalizeSingleTrackMeta, slugifyId, validClaimId, validEntryId } from '../domain/types.mjs';
import { verifyUserAuthorization } from './authorization.mjs';
import { applyDependencyClosureDowngrade, checkOrphanedBasisOnDiscard } from './basis-guard.mjs';
import { verifyQuantitativeFacts, verifyRevisionStructuredConsistency } from './fact-verifier.mjs';
import { enqueueDownstreamRecheck, findDirectPremiseDependents } from './downstream-recheck.mjs';
import { canonicalParamKey, normalizeParamValue } from '../search/tokenizer.mjs';
import { classifyDerivedEcho, expandRootEvidenceKeys, listPriorSessionDeliveries } from './evidence-lineage.mjs';
import { formatCorpusRecordText, readCorpusRecordAt } from '../corpus/session-window.mjs';

const FINAL_OR_STAGE2_TX_KINDS = new Set([
  'final_learning',
  'sovereign_synthesis',
  'timeline_consolidation',
  'knowledge_distillation',
]);

// Sanitize LLM-supplied claims (e.g. uppercase/dotted claimId like "orthogonal-to-W" or "density-0.005" -> kebab-case,
// deduplicate IDs within the entry, and resolve short refs in evidenceRefs).
function sanitizeCommitClaims(rawClaims, deliveredRefs) {
  if (!Array.isArray(rawClaims) || rawClaims.length === 0) return [];
  const usedClaimIds = new Set();
  return rawClaims
    .filter((c) => c && typeof c === 'object' && String(c.statement ?? '').trim())
    .map((c, cIdx) => {
      const rawCid = String(c.claimId ?? '').trim();
      let cid = rawCid && validClaimId(rawCid) ? rawCid : slugifyId(rawCid || c.statement, `claim-${cIdx + 1}`);
      if (usedClaimIds.has(cid)) {
        let n = 2;
        while (usedClaimIds.has(`${cid}-${n}`)) n++;
        cid = `${cid}-${n}`;
      }
      usedClaimIds.add(cid);
      const evRefs = Array.isArray(c.evidenceRefs)
        ? c.evidenceRefs
            .map((er) => {
              if (typeof er === 'string') {
                const b = deliveredRefs?.get(er);
                return b ? { space: b.space, id: b.id, version: b.version } : null;
              }
              if (er && typeof er === 'object' && er.ref && !er.id) {
                const b = deliveredRefs?.get(er.ref);
                return b ? { ...er, space: er.space || b.space, id: b.id, version: er.version || b.version } : er;
              }
              return er;
            })
            .filter(Boolean)
        : [];
      return { ...c, claimId: cid, evidenceRefs: evRefs };
    });
}

// Split protection granularity for active cognition:project cards:
// allow autonomous refresh of ONLY the dynamic surface (currentStage / openQuestions / nextStep)
// while strictly preserving protected identity, status, body, claims, relations, and provenance.
export function isProjectDynamicSurfaceOnlyRevise(op, existingRow) {
  if (!op || op.action !== 'revise' || !existingRow) return false;
  if (existingRow.form !== 'cognition' || existingRow.cognition_kind !== 'project') return false;
  if ((existingRow.project_status || 'active') !== 'active') return false;
  const touchesDynamic = op.currentStage !== undefined || op.openQuestions !== undefined || op.nextStep !== undefined;
  if (!touchesDynamic) return false;
  if (op.content !== undefined && op.content !== null && normalizeBodyForDiff(op.content) !== normalizeBodyForDiff(existingRow.body ?? '')) return false;
  if (op.title !== undefined && String(op.title).trim() !== String(existingRow.title ?? '').trim()) return false;
  if (op.purpose !== undefined && String(op.purpose).trim() !== String(existingRow.purpose ?? '').trim()) return false;
  if (op.projectStatus !== undefined && op.projectStatus !== existingRow.project_status) return false;
  if (op.track !== undefined && op.track !== existingRow.track) return false;
  if (op.privacy !== undefined && op.privacy !== existingRow.privacy) return false;
  if (op.form !== undefined && op.form !== 'cognition') return false;
  if (op.cognitionKind !== undefined && op.cognitionKind !== 'project') return false;
  if (op.zone !== undefined && op.zone !== (existingRow.zone || 'project')) return false;
  if (
    op.claims !== undefined ||
    op.relations !== undefined ||
    op.memberships !== undefined ||
    op.applicability !== undefined ||
    op.parameters !== undefined ||
    op.userMaintained !== undefined
  ) {
    return false;
  }
  if (
    op.breaksPremise ||
    op.reversesConclusion ||
    op.majorModification ||
    op.changesCoreDirection ||
    (Array.isArray(op.invalidatesClaims) && op.invalidatesClaims.length > 0)
  ) {
    return false;
  }
  return true;
}

// Dual Escalation Thresholds & Read/Write Dependency Grouping (v0.16 §6.2, T05, T13)
// Threshold 1: user_maintained_challenge (mutating or superseding a user-protected entry; read-only citations NEVER trigger)
// Threshold 2: major_modification (explicit flag OR breaking premise with strong dependents; NEVER triggered purely by citation count!)
export function evaluateDualEscalationThresholds({
  indexDb = null,
  operations = [],
  existingRowsById = new Map(),
  txKind = 'formal_learning',
  writeSpace = 'main',
} = {}) {
  const ops = Array.isArray(operations) ? operations : [];
  if (
    writeSpace !== 'main' ||
    FINAL_OR_STAGE2_TX_KINDS.has(txKind) ||
    txKind === 'remember' ||
    txKind === 'remember_direct' ||
    ops.length === 0
  ) {
    return { ok: true, independentOps: ops, escalationGroups: [] };
  }

  const findStrongDependents = (entryId) => {
    if (!indexDb || !entryId) return [];
    const deps = new Set();
    try {
      const edges = indexDb.prepare(`
        SELECT from_id FROM graph_edges
        WHERE space = 'main' AND to_id = ? AND rel_type IN ('depends_on', 'supported_by', 'extends')
      `).all(entryId);
      for (const e of edges) {
        if (e.from_id && e.from_id !== entryId) deps.add(e.from_id);
      }
    } catch {}
    try {
      const rows = indexDb.prepare(`
        SELECT id, basis_json FROM entries
        WHERE space = 'main' AND lifecycle = 'active' AND publication = 'published'
      `).all();
      for (const r of rows) {
        if (r.id === entryId) continue;
        const basis = parseJson(r.basis_json, []);
        if (Array.isArray(basis) && basis.some((b) => (b?.space || 'main') === 'main' && b?.id === entryId)) {
          deps.add(r.id);
        }
      }
    } catch {}
    return [...deps].sort();
  };

  // Pre-evaluate per-op escalation triggers
  const triggerByIdx = new Map();
  const idByIdx = new Map();
  const tempRefToIdx = new Map();

  for (let i = 0; i < ops.length; i++) {
    const op = ops[i];
    if (!op || op.action === 'alias_backfill' || op.action === 'reinforce' || op.action === 'stage_draft') continue;
    if (op.action === 'discard' && !op.targetRef && !op.id && (op.draftId || (Array.isArray(op.resolvesDraftIds) && op.resolvesDraftIds.length > 0))) continue;
    const entryId = op.id ?? existingRowsById.get(i)?.id ?? null;
    if (entryId) idByIdx.set(i, entryId);
    if (op.tempRef) tempRefToIdx.set(String(op.tempRef), i);
    if (op.opId) tempRefToIdx.set(String(op.opId), i);
  }

  for (let i = 0; i < ops.length; i++) {
    const op = ops[i];
    if (!op || op.action === 'alias_backfill' || op.action === 'reinforce' || op.action === 'stage_draft') continue;
    if (op.action === 'discard' && !op.targetRef && !op.id && (op.draftId || (Array.isArray(op.resolvesDraftIds) && op.resolvesDraftIds.length > 0))) continue;
    const entryId = idByIdx.get(i);
    const existingRow = existingRowsById.get(i) ?? (entryId && indexDb
      ? indexDb.prepare("SELECT * FROM entries WHERE space = 'main' AND id = ? AND lifecycle = 'active' ORDER BY publication = 'published' DESC LIMIT 1").get(entryId)
      : null);

    const reasons = [];
    const targetIds = new Set();
    let strongDependents = [];

    // Threshold 1: user_maintained_challenge
    if (
      existingRow &&
      isUserProtectedEntry(existingRow) &&
      (op.action === 'revise' || op.action === 'patch_revise' || op.action === 'discard') &&
      !isProjectDynamicSurfaceOnlyRevise(op, existingRow)
    ) {
      reasons.push('user_maintained_challenge');
      targetIds.add(existingRow.id);
    }
    if (Array.isArray(op.relations) && indexDb) {
      for (const rel of op.relations) {
        if (rel?.type !== 'supersedes' && rel?.type !== 'contradicts') continue;
        const tId = rel.target ?? rel.targetId;
        if (!tId) continue;
        const tRow = indexDb.prepare("SELECT id, user_maintained FROM entries WHERE space = 'main' AND id = ? AND lifecycle = 'active' LIMIT 1").get(tId);
        if (tRow && isUserProtectedEntry(tRow)) {
          if (!reasons.includes('user_maintained_challenge')) reasons.push('user_maintained_challenge');
          targetIds.add(tRow.id);
        }
      }
    }

    // Threshold 2: major_modification (NEVER purely by citation count!)
    const isBreakingSignal = Boolean(
      op.breaksPremise ||
      op.reversesConclusion ||
      (Array.isArray(op.invalidatesClaims) && op.invalidatesClaims.length > 0) ||
      op.action === 'discard',
    );
    const isExplicitMajor = Boolean(op.majorModification === true || op.changesCoreDirection === true);

    if (entryId && existingRow && (isExplicitMajor || isBreakingSignal)) {
      strongDependents = findStrongDependents(entryId);
      // Reject unilateral "no major impact" waiver when breaking >= 1 strong dependent without impactAnalysis!
      if (op.majorModification === false && isBreakingSignal && strongDependents.length >= 1 && !String(op.impactAnalysis ?? '').trim()) {
        return {
          ok: false,
          code: 'IMPACT_ANALYSIS_REQUIRED',
          index: i,
          id: entryId,
          dependents: strongDependents,
          message: `operations[${i}] (${entryId}) 声明 majorModification=false，但破坏了强依赖对象 [${strongDependents.join(', ')}]；必须提供 impactAnalysis 或移交最终学习。`,
        };
      }
      if (isExplicitMajor || (isBreakingSignal && strongDependents.length >= 1)) {
        reasons.push('major_modification');
        targetIds.add(entryId);
      }
    }

    if (reasons.length > 0) {
      triggerByIdx.set(i, { reasons, targetIds: [...targetIds], strongDependents });
    }
  }

  if (triggerByIdx.size === 0) {
    return { ok: true, independentOps: ops, escalationGroups: [] };
  }

  // Union-Find connected components across read/write dependencies & shared supersede targets!
  const parent = ops.map((_, i) => i);
  const find = (x) => (parent[x] === x ? x : (parent[x] = find(parent[x])));
  const union = (a, b) => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent[ra] = rb;
  };

  const supersedeOwners = new Map();
  const opByEntryId = new Map();
  for (let i = 0; i < ops.length; i++) {
    const eid = idByIdx.get(i);
    if (eid) opByEntryId.set(eid, i);
  }

  for (let i = 0; i < ops.length; i++) {
    const op = ops[i];
    if (!op) continue;
    const refs = [
      ...(Array.isArray(op.dependsOnOpIds) ? op.dependsOnOpIds : []),
      ...(Array.isArray(op.memberships) ? op.memberships.map((m) => m?.ref ?? m?.id ?? m) : []),
      ...(Array.isArray(op.relations) ? op.relations.map((r) => r?.targetRef ?? r?.target ?? r?.targetId) : []),
      ...(Array.isArray(op.basis) ? op.basis.filter((b) => (b?.space || 'main') === 'main').map((b) => b?.id) : []),
    ].filter(Boolean);

    for (const r of refs) {
      const key = String(r);
      if (tempRefToIdx.has(key)) union(i, tempRefToIdx.get(key));
      else if (opByEntryId.has(key)) union(i, opByEntryId.get(key));
    }
    if (Array.isArray(op.relations)) {
      for (const rel of op.relations) {
        if (rel?.type === 'supersedes' && (rel.target || rel.targetId)) {
          const tId = String(rel.target ?? rel.targetId);
          if (supersedeOwners.has(tId)) union(i, supersedeOwners.get(tId));
          else supersedeOwners.set(tId, i);
        }
      }
    }
  }

  const comps = new Map();
  for (let i = 0; i < ops.length; i++) {
    const root = find(i);
    if (!comps.has(root)) comps.set(root, []);
    comps.get(root).push(i);
  }

  const independentOps = [];
  const escalationGroups = [];
  for (const idxs of comps.values()) {
    const triggered = idxs.filter((idx) => triggerByIdx.has(idx));
    if (triggered.length === 0) {
      for (const idx of idxs) independentOps.push(ops[idx]);
      continue;
    }
    const reasonSet = new Set();
    const targetIdSet = new Set();
    const depSet = new Set();
    const sourceIdSet = new Set();
    const groupOps = [];
    for (const idx of idxs) {
      const op = ops[idx];
      groupOps.push(op);
      const tId = idByIdx.get(idx);
      if (tId) targetIdSet.add(tId);
      for (const s of op?.sourceIds ?? []) sourceIdSet.add(s);
      const trig = triggerByIdx.get(idx);
      if (trig) {
        for (const r of trig.reasons) reasonSet.add(r);
        for (const ti of trig.targetIds) targetIdSet.add(ti);
        for (const d of trig.strongDependents) depSet.add(d);
      }
    }
    const reasons = [...reasonSet];
    escalationGroups.push({
      escalationKind: reasons.includes('user_maintained_challenge') ? 'user_maintained_challenge' : reasons[0],
      reasons,
      targetIds: [...targetIdSet],
      sourceIds: [...sourceIdSet],
      strongDependents: [...depSet],
      proposedOps: groupOps,
      impactSummary: `Auto-escalated (${reasons.join('+')}) affecting [${[...targetIdSet].join(', ')}]${depSet.size ? `; strong dependents: [${[...depSet].join(', ')}]` : ''}.`,
    });
  }

  return { ok: true, independentOps, escalationGroups };
}

function parseJson(val, fallback) {
  if (val == null) return fallback;
  if (typeof val !== 'string') return val;
  try { return JSON.parse(val); } catch { return fallback; }
}

export function normalizeLatexDelimiters(md) {
  const input = String(md ?? '');
  if (!input.includes('\\(') && !input.includes('\\[')) return input;
  // Split out fenced code blocks first so code examples remain untouched
  const fenceParts = input.split(/(```[\s\S]*?```)/g);
  return fenceParts
    .map((part, idx) => {
      if (idx % 2 === 1) return part;
      // Split out inline code spans
      const codeParts = part.split(/(`[^`\n]*`)/g);
      return codeParts
        .map((seg, sIdx) => {
          if (sIdx % 2 === 1) return seg;
          return seg
            .replace(/\\\[([\s\S]*?)\\\]/g, (_m, inner) => `$$${inner}$$`)
            .replace(/\\\(([\s\S]*?)\\\)/g, (_m, inner) => `$${inner.trim()}$`);
        })
        .join('');
    })
    .join('');
}

function normalizeBodyForDiff(text) {
  return String(text ?? '')
    .replace(/^#\s+.*$/m, '') // Strip title line so title-only edits have zero body diff!
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

function isoWeekKey(dateStr) {
  if (typeof dateStr !== 'string' || !/^\d{4}-\d{2}-\d{2}/.test(dateStr.trim())) return null;
  const d = new Date(`${dateStr.trim().slice(0, 10)}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) return null;
  const day = d.getUTCDay() || 7;
  d.setUTCDate(d.getUTCDate() + 4 - day);
  const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
  const weekNo = Math.ceil((((d - yearStart) / 86400000) + 1) / 7);
  return `${d.getUTCFullYear()}-W${String(weekNo).padStart(2, '0')}`;
}

export function classifyHoldBucket(holdReasons = []) {
  const list = Array.isArray(holdReasons) ? holdReasons : [];
  if (list.some((r) => String(r).startsWith('SOVEREIGN_'))) return 'sovereign_gate';
  if (list.some((r) => String(r).startsWith('AUTH_REQUIRED') || String(r).startsWith('NEW_PROJECT_') || String(r).startsWith('NEW_DOMAIN_'))) return 'auth_approval';
  if (list.some((r) => String(r).startsWith('FACT_') || String(r).includes('CONFLICT') || String(r).includes('EVIDENCE'))) return 'fact_review';
  return 'general_draft';
}

const STAGE2_TX_KINDS = new Set(['sovereign_synthesis', 'timeline_consolidation', 'knowledge_distillation']);

// Full Programmatic Governance & Commit Gate (v0.14 Pure 5+1)
export class GovernanceCommitter {
  constructor({ root, stateDb, indexDb, host, runtimeDir } = {}) {
    this.root = root;
    this.stateDb = stateDb;
    this.indexDb = indexDb;
    this.host = host;
    this.runtimeDir = runtimeDir;
  }

  _validateTaskAndTargetLinks({ taskId, effReceiptId, perTargetResults }) {
    if (!this.stateDb || !Array.isArray(perTargetResults) || perTargetResults.length === 0) {
      return { ok: true };
    }
    const hasRegisteredTask = Boolean(
      taskId && this.stateDb.prepare('SELECT 1 FROM learning_tasks WHERE task_id = ?').get(taskId),
    );
    for (const res of perTargetResults) {
      if (hasRegisteredTask && res.targetId) {
        const tgtRow = this.stateDb.prepare(`
          SELECT target_id, target_version, status, receipt_id
          FROM learning_targets
          WHERE task_id = ? AND target_id = ?
          LIMIT 1
        `).get(taskId, res.targetId);
        if (!tgtRow) {
          return {
            ok: false,
            code: 'LEARNING_TARGET_LINK_MISMATCH',
            taskId,
            targetId: res.targetId,
            expectedVersion: null,
            targetVersion: res.targetVersion ?? null,
          };
        }
        if (tgtRow.target_version && tgtRow.target_version !== (res.targetVersion ?? '')) {
          return {
            ok: false,
            code: 'LEARNING_TARGET_LINK_MISMATCH',
            taskId,
            targetId: res.targetId,
            expectedVersion: tgtRow.target_version,
            targetVersion: res.targetVersion ?? null,
          };
        }
        if (tgtRow.receipt_id && tgtRow.receipt_id !== effReceiptId) {
          return {
            ok: false,
            code: 'TARGET_ALREADY_LINKED_TO_OTHER_RECEIPT',
            taskId,
            targetId: res.targetId,
            existingReceiptId: tgtRow.receipt_id,
          };
        }
      }
      if (res.targetId && res.targetVersion && (!res.space || res.space === 'corpus')) {
        const cp = this.stateDb.prepare('SELECT content_hash FROM corpus_progress WHERE corpus_id = ?').get(res.targetId);
        if (cp && cp.content_hash && cp.content_hash !== res.targetVersion) {
          return {
            ok: false,
            code: 'CORPUS_VERSION_STALE',
            taskId,
            targetId: res.targetId,
            expectedVersion: res.targetVersion,
            actualVersion: cp.content_hash,
          };
        }
      }
    }
    return { ok: true };
  }

  _persistReceiptAndTargets({
    requestId,
    effReceiptId,
    effPayloadHash,
    runId,
    taskId,
    unitId,
    modelVersion,
    commitId,
    perTargetResults,
    writeSpace,
    stagedDraftPlans = [],
    draftResolutions = [],
    draftTtlHours = 720,
    now,
  }) {
    if (!this.stateDb || !requestId) return { ok: true, persistedDrafts: [], resolvedDraftIds: [] };
    let receiptCols = null;
    try {
      receiptCols = new Set(this.stateDb.prepare('PRAGMA table_info(learning_receipts)').all().map((c) => c.name));
    } catch {}
    const hasModelVerCol = Boolean(receiptCols?.has('model_version'));
    const hasRegisteredTask = Boolean(
      taskId && this.stateDb.prepare('SELECT 1 FROM learning_tasks WHERE task_id = ?').get(taskId),
    );
    const isPreSpace = typeof writeSpace === 'string' && writeSpace.startsWith('pre:');

    try {
      this.stateDb.exec('BEGIN IMMEDIATE');
      if (hasModelVerCol) {
        this.stateDb.prepare(`
          INSERT OR IGNORE INTO learning_receipts (
            receipt_id, request_id, payload_hash, run_id, task_id, unit_id, model_version, commit_id, results_json, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          effReceiptId,
          requestId,
          effPayloadHash,
          runId,
          taskId ?? 'adhoc',
          unitId,
          modelVersion,
          commitId ?? null,
          JSON.stringify(perTargetResults),
          now,
        );
      } else {
        this.stateDb.prepare(`
          INSERT OR IGNORE INTO learning_receipts (
            receipt_id, request_id, payload_hash, run_id, task_id, unit_id, commit_id, results_json, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          effReceiptId,
          requestId,
          effPayloadHash,
          runId,
          taskId ?? 'adhoc',
          unitId,
          commitId ?? null,
          JSON.stringify(perTargetResults),
          now,
        );
      }
      for (const res of perTargetResults) {
        if (hasRegisteredTask && res.targetId) {
          const existingTgt = this.stateDb.prepare(`
            SELECT receipt_id FROM learning_targets
            WHERE task_id = ? AND target_id = ? AND (target_version IS NULL OR target_version = ?)
            LIMIT 1
          `).get(taskId, res.targetId, res.targetVersion ?? '');
          if (existingTgt?.receipt_id && existingTgt.receipt_id !== effReceiptId) {
            this.stateDb.exec('ROLLBACK');
            return {
              ok: false,
              code: 'TARGET_ALREADY_LINKED_TO_OTHER_RECEIPT',
              taskId,
              targetId: res.targetId,
              existingReceiptId: existingTgt.receipt_id,
            };
          }
          const upd = this.stateDb.prepare(`
            UPDATE learning_targets
            SET status = 'completed', outcome = ?, receipt_id = ?, updated_at = ?
            WHERE task_id = ? AND target_id = ? AND (target_version IS NULL OR target_version = ?)
              AND (receipt_id IS NULL OR receipt_id = ?)
          `).run(res.outcome, effReceiptId, now, taskId, res.targetId, res.targetVersion ?? '', effReceiptId);
          if (upd.changes !== 1) {
            this.stateDb.exec('ROLLBACK');
            return {
              ok: false,
              code: 'LEARNING_TARGET_LINK_MISMATCH',
              taskId,
              targetId: res.targetId,
              targetVersion: res.targetVersion ?? null,
            };
          }
        }
        if (!isPreSpace && res.targetId && res.targetVersion && (!res.space || res.space === 'corpus')) {
          const cpStatus = res.outcome === 'contributed'
            ? 'learned'
            : res.outcome === 'insufficient_evidence'
              ? 'insufficient_evidence'
              : 'no_change';
          this.stateDb.prepare(`
            UPDATE corpus_progress
            SET learn_status = ?, learn_outcome = ?, learned_hash = ?, learned_at = ?, updated_at = ?
            WHERE corpus_id = ? AND content_hash = ?
          `).run(cpStatus, res.outcome, res.targetVersion, now, now, res.targetId, res.targetVersion);
        }
      }
      const persistedDrafts = [];
      const resolvedDraftIds = [];
      if (stagedDraftPlans.length > 0 || draftResolutions.length > 0) {
        const effTtlHours = Math.max(1, Number(draftTtlHours ?? 720));
        const expiresAt = now + effTtlHours * 3_600_000;
        const insDraft = this.stateDb.prepare(`
          INSERT OR REPLACE INTO session_drafts (
            draft_id, platform, session_id, project_key, zone, target_id,
            title, summary, tags_json, payload_json, source_corpus_ids_json,
            status, promoted_entry_id, created_at, expires_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', NULL, ?, ?, ?)
        `);
        for (const d of stagedDraftPlans) {
          insDraft.run(
            d.draftId,
            d.platform ?? null,
            d.sessionId ?? null,
            d.projectKey ?? 'unassigned',
            d.zone ?? 'knowledge',
            d.targetId ?? null,
            d.title,
            d.summary,
            JSON.stringify(d.tags ?? []),
            JSON.stringify(d.payload ?? {}),
            JSON.stringify(d.sourceCorpusIds ?? []),
            now,
            expiresAt,
            now,
          );
          persistedDrafts.push({
            draftId: d.draftId,
            projectKey: d.projectKey,
            zone: d.zone,
            title: d.title,
            expiresAt,
            status: 'pending',
          });
        }
        const updDraft = this.stateDb.prepare(`
          UPDATE session_drafts
          SET status = ?, promoted_entry_id = COALESCE(?, promoted_entry_id), updated_at = ?
          WHERE draft_id = ? AND status = 'pending'
        `);
        for (const resGroup of draftResolutions) {
          for (const dId of resGroup.draftIds) {
            const info = updDraft.run(resGroup.status, resGroup.promotedEntryId ?? null, now, dId);
            if (info.changes > 0) resolvedDraftIds.push(dId);
          }
        }
      }
      this.stateDb.exec('COMMIT');
      return { ok: true, persistedDrafts, resolvedDraftIds };
    } catch (e) {
      try { this.stateDb.exec('ROLLBACK'); } catch {}
      throw e;
    }
  }

  // Evaluate and commit a learning submission atomically
  evaluateAndCommit({
    requestId,
    taskId,
    runId = null,
    unitId = null,
    modelVersion = null,
    payloadHash = null,
    receiptId = null,
    txKind = 'formal_learning',
    submission, // { target_results, operations, review_flags?, escalations? }
    context = {}, // { lockedTargets, deliveredRefs, deliveredSourceTexts, deliveredUserMessages, comparisonIncomplete, supplementarySearchDone, indexIncomplete, budgetExceeded, writeSpace, expectedVersions, expectedAbsentIds }
    now = Date.now(),
  }) {
    const {
      lockedTargets = [], // [{ ref, id, version, totalCp, coveredComplete }]
      deliveredRefs = new Map(), // shortRef -> { space, id, version, deliveredLevel }
      deliveredSourceTexts = new Map(), // shortRef -> string
      deliveredUserMessages = [], // [{ ref, text, turnKind }]
      comparisonIncomplete = false,
      supplementarySearchDone = false,
      indexIncomplete = false,
      budgetExceeded = false,
      writeSpace = 'main',
      expectedVersions = null,
      expectedAbsentIds = [],
    } = context;

    const effPayloadHash = payloadHash ?? sha256Canonical({ submission, writeSpace, taskId: taskId ?? null });
    const effReceiptId = receiptId ?? `rcpt-${sha256Canonical([String(requestId ?? ''), effPayloadHash]).slice(0, 16)}`;

    // v0.16 §6.4: Idempotency & payload-hash conflict guard via state.learning_receipts BEFORE any mutation!
    if (this.stateDb && requestId) {
      try {
        const priorRcpt = this.stateDb.prepare('SELECT * FROM learning_receipts WHERE request_id = ?').get(requestId);
        if (priorRcpt) {
          if (priorRcpt.payload_hash !== effPayloadHash) {
            return {
              ok: false,
              code: 'REQUEST_PAYLOAD_CONFLICT',
              requestId,
              expectedFields: ['requestId'],
              message: `requestId "${requestId}" 已被不同内容摘要使用，拒绝重复提交。`,
            };
          }
          const savedResults = JSON.parse(priorRcpt.results_json || '[]');
          return {
            ok: true,
            idempotentReplay: true,
            requestId,
            receiptId: priorRcpt.receipt_id,
            payloadHash: priorRcpt.payload_hash,
            commitId: priorRcpt.commit_id ?? null,
            snapshotId: null,
            results: savedResults,
            committed: [],
            cascadedDowngrades: [],
            aliasResult: null,
            reviewCases: [],
            escalations: [],
            rejectedOps: [],
          };
        }
      } catch {}
      // Crash-recovery check against tx_journal BEFORE any new mutation (R8)
      let txRow = null;
      try {
        txRow = this.stateDb.prepare('SELECT * FROM tx_journal WHERE request_id = ?').get(requestId);
      } catch {}
      if (txRow) {
        let plan = {};
        let summary = {};
        try { plan = JSON.parse(txRow.plan_json || '{}') ?? {}; } catch {}
        try { summary = JSON.parse(txRow.summary_json || '{}') ?? {}; } catch {}
        const storedHash = plan?.payloadHash ?? summary?.payloadHash ?? null;
        if (storedHash && storedHash !== effPayloadHash) {
          return {
            ok: false,
            code: 'REQUEST_PAYLOAD_CONFLICT',
            requestId,
            expectedFields: ['requestId'],
            message: `requestId "${requestId}" 已被不同内容摘要使用，拒绝重复提交。`,
          };
        }
        if (txRow.phase !== 'COMMITTED') {
          try {
            recoverCommitFromJournal({ root: this.root, stateDb: this.stateDb, requestId, expectedPayloadHash: effPayloadHash, host: this.host, runtimeDir: this.runtimeDir, now });
            txRow = this.stateDb.prepare('SELECT * FROM tx_journal WHERE request_id = ?').get(requestId);
          } catch {}
        }
        if (txRow?.phase === 'COMMITTED') {
          materializeIndex(this.root, this.stateDb, this.indexDb, { includeCorpus: false, host: this.host, runtimeDir: this.runtimeDir, now });
          const rm = plan?.receiptMeta ?? summary?.receiptMeta ?? {};
          const recId = rm.receiptId ?? effReceiptId;
          const savedResults = Array.isArray(rm.results) ? rm.results : [];
          const persistRes = this._persistReceiptAndTargets({
            requestId,
            effReceiptId: recId,
            effPayloadHash: storedHash ?? effPayloadHash,
            runId: rm.runId ?? runId,
            taskId: rm.taskId ?? taskId,
            unitId: rm.unitId ?? unitId,
            modelVersion,
            commitId: txRow.commit_id,
            perTargetResults: savedResults,
            writeSpace,
            stagedDraftPlans: Array.isArray(rm.stagedDraftPlans) ? rm.stagedDraftPlans : [],
            draftResolutions: Array.isArray(rm.draftResolutions) ? rm.draftResolutions : [],
            draftTtlHours: rm.draftTtlHours ?? context.draftTtlHours ?? 720,
            now,
          });
          if (!persistRes?.ok) {
            return persistRes ?? {
              ok: false,
              code: 'TX_JOURNAL_RECOVERY_PERSIST_FAILED',
              requestId,
              receiptId: recId,
            };
          }
          return {
            ok: true,
            idempotentReplay: true,
            recoveredFromJournal: true,
            requestId,
            receiptId: recId,
            payloadHash: storedHash ?? effPayloadHash,
            commitId: txRow.commit_id ?? null,
            snapshotId: txRow.target_snapshot_id ?? null,
            results: savedResults,
            committed: [],
            cascadedDowngrades: [],
            aliasResult: null,
            reviewCases: [],
            escalations: [],
            stagedDrafts: persistRes?.persistedDrafts ?? [],
            resolvedDraftIds: persistRes?.resolvedDraftIds ?? [],
            rejectedOps: [],
          };
        }
      }
    }

    // Rule 3: Locked target 100% codepoint coverage check + no missing target_results!
    const missingReads = lockedTargets.filter((t) => !t.coveredComplete);
    if (missingReads.length > 0) {
      return {
        ok: false,
        code: 'NEEDS_MATERIAL',
        missingTargets: missingReads.map((t) => t.ref),
        expectedFields: ['memory_read'],
        message: `锁定目标 [${missingReads.map((t) => t.ref).join(', ')}] 尚未 100% 读完码点区间，拒绝提交。请先调用 memory_read 完整读取全部目标后再提交。`,
      };
    }
    const targetResults = Array.isArray(submission?.target_results) ? submission.target_results : [];
    const targetResultMap = new Map();
    const lockedRefSet = new Set(lockedTargets.map((t) => t.ref));
    for (let i = 0; i < targetResults.length; i++) {
      const tr = targetResults[i];
      if (!tr || typeof tr.ref !== 'string') continue;
      if (targetResultMap.has(tr.ref)) {
        return {
          ok: false,
          code: 'DUPLICATE_TARGET_RESULT',
          index: i,
          expectedFields: ['target_results'],
          message: `target_results 重复包含目标 "${tr.ref}"。`,
        };
      }
      if (lockedRefSet.size > 0 && !lockedRefSet.has(tr.ref)) {
        return {
          ok: false,
          code: 'UNKNOWN_TARGET_RESULT',
          index: i,
          expectedFields: ['target_results'],
          message: `target_results[${i}].ref="${tr.ref}" 不在锁定目标集合中。`,
        };
      }
      targetResultMap.set(tr.ref, tr);
    }
    const missingAnswers = lockedTargets.filter((t) => !targetResultMap.has(t.ref));
    if (missingAnswers.length > 0) {
      return {
        ok: false,
        code: 'MISSING_TARGET_RESULTS',
        missingTargets: missingAnswers.map((t) => t.ref),
        expectedFields: ['target_results'],
        message: `target_results 缺少锁定目标 [${missingAnswers.map((t) => t.ref).join(', ')}]，严禁自动补成 no_change。请为每个锁定目标提供 {"ref":"C#","outcome":"contributed|no_change|insufficient_evidence"}。`,
      };
    }

    let operations = Array.isArray(submission?.operations) ? submission.operations : [];
    const reviewFlags = Array.isArray(submission?.review_flags) ? submission.review_flags : [];
    let escalations = Array.isArray(submission?.escalations) ? submission.escalations : [];

    // Enforce strict 1-to-1 consistency between target_results and operations/escalations/review_flags
    if (targetResultMap.size > 0) {
      const citedSources = new Set();
      for (let idx = 0; idx < operations.length; idx++) {
        const op = operations[idx];
        for (const sRef of op?.sourceIds ?? []) {
          citedSources.add(sRef);
          const tr = targetResultMap.get(sRef);
          if (tr && tr.outcome !== 'contributed') {
            return {
              ok: false,
              code: 'INVALID_NO_CHANGE_SOURCE',
              index: idx,
              expectedFields: ['target_results', 'operations'],
              message: `operations[${idx}] 引用了 "${tr.outcome}" 目标 "${sRef}"；no_change / insufficient_evidence 不得作为知识操作来源。`,
            };
          }
        }
      }
      for (let idx = 0; idx < escalations.length; idx++) {
        const esc = escalations[idx];
        for (const sRef of esc?.sourceIds ?? []) {
          citedSources.add(sRef);
          const tr = targetResultMap.get(sRef);
          if (tr && tr.outcome !== 'contributed') {
            return {
              ok: false,
              code: 'INVALID_NON_CONTRIB_SOURCE',
              index: idx,
              expectedFields: ['target_results', 'escalations'],
              message: `escalations[${idx}] 引用了 "${tr.outcome}" 目标 "${sRef}"；no_change / insufficient_evidence 不得作为移交来源。`,
            };
          }
        }
      }
      for (let idx = 0; idx < reviewFlags.length; idx++) {
        const rf = reviewFlags[idx];
        for (const sRef of rf?.sourceIds ?? []) {
          citedSources.add(sRef);
          const tr = targetResultMap.get(sRef);
          if (tr && tr.outcome !== 'contributed') {
            return {
              ok: false,
              code: 'INVALID_NON_CONTRIB_SOURCE',
              index: idx,
              expectedFields: ['target_results', 'review_flags'],
              message: `review_flags[${idx}] 引用了 "${tr.outcome}" 目标 "${sRef}"；no_change / insufficient_evidence 不得作为审查来源。`,
            };
          }
        }
      }
      const contributedRefs = [...targetResultMap.entries()].filter(([, tr]) => tr.outcome === 'contributed').map(([r]) => r);
      if (contributedRefs.length === 0 && (operations.length > 0 || escalations.length > 0)) {
        return {
          ok: false,
          code: 'NO_CHANGE_WITH_OPERATIONS',
          expectedFields: ['target_results', 'operations'],
          message: '全部锁定目标为 no_change / insufficient_evidence 时严禁写入或移交（operations 与 escalations 必须为空）。',
        };
      }
      if (contributedRefs.length > 0) {
        if (operations.length === 0 && reviewFlags.length === 0 && escalations.length === 0) {
          return {
            ok: false,
            code: 'FALSE_CONTRIBUTION',
            expectedFields: ['target_results', 'operations'],
            message: `目标 [${contributedRefs.join(', ')}] 标为 contributed，但 operations、escalations 与 review_flags 均为空。`,
          };
        }
        const uncited = contributedRefs.filter((r) => !citedSources.has(r));
        const hasUnsourcedOp = operations.some((op) => !Array.isArray(op?.sourceIds) || op.sourceIds.length === 0);
        if (uncited.length > 0 && !(contributedRefs.length === 1 && hasUnsourcedOp)) {
          return {
            ok: false,
            code: 'FALSE_CONTRIBUTION',
            missingTargets: uncited,
            expectedFields: ['target_results', 'operations'],
            message: `目标 [${uncited.join(', ')}] 标为 contributed，但没有任何 operation、escalation 或 review_flag 引用它。`,
          };
        }
      }
    }

    // Strict writeSpace isolation for prelearning (`pre:*` MUST NEVER mutate main, aliases, or ledger!)
    // v0.16 §7.1.2 / G8: Allows create, revise, reinforce, discard INSIDE the same unsealed pre:<runId> sandbox.
    const isPrelearningSpace = typeof writeSpace === 'string' && writeSpace !== 'main';
    if (isPrelearningSpace) {
      if (reviewFlags.length > 0 || escalations.length > 0) {
        return {
          ok: false,
          code: 'PRELEARNING_WRITE_SCOPE_VIOLATION',
          expectedFields: ['review_flags', 'escalations'],
          message: `预学习空间 (${writeSpace}) 禁止向主库写入 review_flags 或 escalations。`,
        };
      }
      const preRunId = writeSpace.startsWith('pre:') ? writeSpace.slice(4) : writeSpace;
      if (this.stateDb) {
        try {
          const runRow = this.stateDb.prepare('SELECT status, sealed_at FROM preknowledge_runs WHERE run_id = ?').get(preRunId);
          if (runRow && (runRow.sealed_at || runRow.status === 'retired' || runRow.status === 'purged')) {
            return {
              ok: false,
              code: 'PRELEARNING_SANDBOX_SEALED',
              writeSpace,
              message: `预学习沙盒 (${writeSpace}) 已封存或退役，禁止继续改写。`,
            };
          }
        } catch {}
      }
      const preCommitted = [];
      const seenPreIds = new Set();
      const safeSpaceDir = writeSpace.replace(/[^A-Za-z0-9._-]+/g, '_');
      const layout = resolveLayout(this.root, { host: this.host, runtimeDir: this.runtimeDir });
      const spaceDir = path.join(layout.preknowledgeDir, safeSpaceDir);

      // Validate ALL ops first before writing anything (whole-batch rejection!)
      const prePlans = [];
      const ALLOWED_PRE_ACTIONS = new Set(['create', 'revise', 'reinforce', 'discard']);
      for (let idx = 0; idx < operations.length; idx++) {
        const op = operations[idx];
        if (!op || !ALLOWED_PRE_ACTIONS.has(op.action)) {
          return {
            ok: false,
            code: 'PRELEARNING_WRITE_SCOPE_VIOLATION',
            index: idx,
            expectedFields: ['operations'],
            message: `预学习空间 (${writeSpace}) 仅允许 create/revise/reinforce/discard，严禁执行 ${op?.action ?? 'unknown'} 操作。`,
          };
        }
        // Check targetRef space if provided — NEVER allow touching main or another pre:* run!
        if (op.targetRef) {
          const boundTarget = deliveredRefs.get(op.targetRef);
          if (boundTarget && boundTarget.space !== writeSpace) {
            return {
              ok: false,
              code: 'PRELEARNING_WRITE_SCOPE_VIOLATION',
              index: idx,
              expectedFields: ['targetRef'],
              message: `预学习空间 (${writeSpace}) 禁止修改其他空间 (${boundTarget.space}) 的对象 "${boundTarget.id}"。`,
            };
          }
        }
        const boundTarget = op.targetRef ? deliveredRefs.get(op.targetRef) : null;
        const cid = op.id && validEntryId(op.id)
          ? op.id
          : (boundTarget?.id && validEntryId(boundTarget.id) ? boundTarget.id : slugifyId(op.title || `pre-${idx}`, `pre-${idx}`));
        if (op.action === 'create' && seenPreIds.has(cid)) {
          return {
            ok: false,
            code: 'ID_COLLISION',
            index: idx,
            id: cid,
            expectedFields: ['id'],
            message: `预学习批次内重复创建相同 ID "${cid}"。`,
          };
        }
        seenPreIds.add(cid);

        const targetFile = path.join(spaceDir, `${cid}.md`);
        if (op.action === 'discard') {
          prePlans.push({ action: 'discard', id: cid, targetFile });
          continue;
        }
        let existingPreDoc = null;
        if (op.action === 'revise' || op.action === 'reinforce') {
          if (fs.existsSync(targetFile)) {
            existingPreDoc = parseFrontmatterDocument(fs.readFileSync(targetFile, 'utf8'), { id: cid });
          } else {
            return {
              ok: false,
              code: 'PRELEARNING_WRITE_SCOPE_VIOLATION',
              index: idx,
              id: cid,
              expectedFields: ['id'],
              message: `预学习空间 (${writeSpace}) 中不存在待 ${op.action} 的碎片 "${cid}"。`,
            };
          }
        }

        const dedupBasis = [...(existingPreDoc?.meta?.basis ?? [])];
        const seenKeys = new Set(dedupBasis.map((b) => computeEvidenceKey({ space: b.space, id: b.id, version: b.version })));
        for (const sRef of op.sourceIds ?? []) {
          const bound = deliveredRefs.get(sRef);
          if (!bound) continue;
          const evKey = computeEvidenceKey({ space: bound.space, id: bound.id, version: bound.version, source: bound.source });
          if (seenKeys.has(evKey)) continue;
          seenKeys.add(evKey);
          dedupBasis.push({ space: bound.space, id: bound.id, version: bound.version });
        }
        const preDates = lockedTargets
          .filter((t) => t && t.space !== 'main' && t.occurredAt && /^\d{4}-\d{2}-\d{2}$/.test(t.occurredAt))
          .map((t) => t.occurredAt)
          .sort();
        const preAnchoredEventAt = op.eventAt || existingPreDoc?.meta?.eventAt || preDates.at(-1) || null;
        const preContent = typeof op.content === 'string'
          ? normalizeLatexDelimiters(op.content)
          : (existingPreDoc?.body ?? '');
        const meta = normalizeSingleTrackMeta({
          ...(existingPreDoc?.meta ?? {}),
          form: op.form ?? existingPreDoc?.meta?.form ?? 'memory',
          type: op.type ?? existingPreDoc?.meta?.memType ?? 'knowledge',
          cognitionKind: op.cognitionKind ?? existingPreDoc?.meta?.cognitionKind,
          knowledgeKind: op.knowledgeKind ?? existingPreDoc?.meta?.knowledgeKind,
          ruleKind: op.ruleKind ?? existingPreDoc?.meta?.ruleKind,
          strength: op.strength ?? existingPreDoc?.meta?.strength,
          principleScope: op.principleScope ?? existingPreDoc?.meta?.principleScope,
          zone: op.zone ?? existingPreDoc?.meta?.zone ?? null,
          track: op.track ?? existingPreDoc?.meta?.track ?? null,
          projectStatus: op.projectStatus ?? existingPreDoc?.meta?.projectStatus ?? null,
          timelineModule: op.timelineModule ?? existingPreDoc?.meta?.timelineModule ?? null,
          ideaStatus: op.ideaStatus ?? existingPreDoc?.meta?.ideaStatus ?? null,
          privacy: op.privacy ?? existingPreDoc?.meta?.privacy ?? null,
          currentStage: op.currentStage ?? existingPreDoc?.meta?.currentStage ?? null,
          nextStep: op.nextStep !== undefined ? op.nextStep : (existingPreDoc?.meta?.nextStep ?? null),
          openQuestions: Array.isArray(op.openQuestions) ? op.openQuestions : (existingPreDoc?.meta?.openQuestions ?? []),
          title: op.title ?? existingPreDoc?.title ?? cid,
          purpose: op.purpose ?? existingPreDoc?.meta?.purpose ?? '',
          tags: op.tags ?? existingPreDoc?.meta?.tags ?? [],
          aliases: op.aliases ?? existingPreDoc?.meta?.aliases ?? [],
          parameters: op.parameters ?? existingPreDoc?.meta?.parameters ?? {},
          memberships: Array.isArray(op.memberships) ? op.memberships : (existingPreDoc?.meta?.memberships ?? []),
          relations: Array.isArray(op.relations) ? op.relations : (existingPreDoc?.meta?.relations ?? []),
          claims: Array.isArray(op.claims)
            ? sanitizeCommitClaims(op.claims, deliveredRefs)
            : (existingPreDoc?.claims ?? []),
          eventAt: preAnchoredEventAt,
          outcome: op.outcome ?? existingPreDoc?.meta?.outcome,
          authorityQuote: op.authorityQuote ?? existingPreDoc?.meta?.authorityQuote,
          basis: dedupBasis,
          previousVersion: existingPreDoc?.version ?? null,
          provenance: { requestId, taskId, operation: op.action, writeSpace },
        }, { id: cid });
        const normalizedClaims = normalizeClaims(meta.claims, 'pending');
        const rendered = renderCanonicalMarkdown(meta, preContent, { claims: normalizedClaims });
        prePlans.push({ action: op.action, id: cid, meta, claims: normalizedClaims, body: preContent, rendered, targetFile });
      }

      if (prePlans.length > 0) {
        ensureDir(spaceDir);
        const insPreEntry = this.indexDb?.prepare(`
          INSERT OR REPLACE INTO entries (
            space, id, version, publication, form, mem_type, cognition_kind, knowledge_kind,
            rule_kind, strength, principle_scope, verification, lifecycle, title, purpose, body,
            tags_json, aliases_json, applicability_json, parameters_json, project_ids_json,
            memberships_json, basis_json, claim_lineage_json, provenance_json, skill_manifest_json,
            base_version, previous_version, historical, current_id, session_injection,
            event_at, outcome, authority_quote, hold_reasons_json,
            zone, track, project_status, timeline_module, idea_status, privacy, current_stage, next_step, open_questions_json,
            rel_path, updated_at
          ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
        `);
        const insPreClaim = this.indexDb?.prepare(`
          INSERT OR REPLACE INTO entry_claims (
            space, entry_id, entry_version, claim_id, claim_version, claim_kind, statement,
            subject, metric, result, unit, valid_from, valid_to,
            conditions_json, parameters_json, evidence_refs_json
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `);
        for (const plan of prePlans) {
          if (plan.action === 'discard') {
            try { fs.rmSync(plan.targetFile, { force: true }); } catch {}
            if (this.indexDb) {
              this.indexDb.prepare("DELETE FROM entries WHERE space = ? AND id = ? AND publication = 'preknowledge'").run(writeSpace, plan.id);
              this.indexDb.prepare('DELETE FROM entry_claims WHERE space = ? AND entry_id = ?').run(writeSpace, plan.id);
            }
            preCommitted.push({
              id: plan.id,
              space: writeSpace,
              version: null,
              action: 'discard',
              publication: 'preknowledge',
              holdReasons: ['PRELEARNING_SPACE'],
            });
            continue;
          }
          if (this.indexDb && (plan.action === 'revise' || plan.action === 'reinforce')) {
            this.indexDb.prepare("DELETE FROM entries WHERE space = ? AND id = ? AND publication = 'preknowledge'").run(writeSpace, plan.id);
            this.indexDb.prepare('DELETE FROM entry_claims WHERE space = ? AND entry_id = ?').run(writeSpace, plan.id);
          }
          writeTextAtomic(plan.targetFile, plan.rendered.content, { allowInPlaceFallback: true });
          const relPath = path.relative(this.root, plan.targetFile).replace(/\\/g, '/');
          const m = plan.meta;
          if (insPreEntry) {
            insPreEntry.run(
              writeSpace, plan.id, plan.rendered.version, 'preknowledge',
              m.form ?? 'memory', m.memType ?? null, m.cognitionKind ?? null, m.knowledgeKind ?? null,
              m.ruleKind ?? null, m.strength ?? null, m.principleScope ?? null,
              'to_verify', 'active', m.title ?? plan.id, m.purpose ?? '', plan.body ?? '',
              JSON.stringify(m.tags ?? []), JSON.stringify(m.aliases ?? []), JSON.stringify(m.applicability ?? []),
              JSON.stringify(m.parameters ?? {}), JSON.stringify(m.projectIds ?? []),
              JSON.stringify(m.memberships ?? []), JSON.stringify(m.basis ?? []),
              m.claimLineage ? JSON.stringify(m.claimLineage) : null,
              JSON.stringify(m.provenance ?? {}), null,
              null, m.previousVersion ?? null, 0, null, 0,
              m.eventAt ?? null, m.outcome ?? null, m.authorityQuote ?? null,
              JSON.stringify(['PRELEARNING_SPACE']),
              m.zone ?? inferDefaultZone({ form: m.form, cognitionKind: m.cognitionKind, memType: m.memType, id: plan.id, memberships: m.memberships, timelineModule: m.timelineModule }),
              m.track ?? null, m.projectStatus ?? null, m.timelineModule ?? null, m.ideaStatus ?? null,
              m.privacy ?? 'private', m.currentStage ?? null, m.nextStep ?? null,
              JSON.stringify(m.openQuestions ?? []),
              relPath, now,
            );
          }
          if (insPreClaim) {
            for (const c of plan.claims) {
              insPreClaim.run(
                writeSpace, plan.id, plan.rendered.version, c.claimId, c.claimVersion,
                c.claimKind ?? null, c.statement,
                c.subject ?? null, c.metric ?? null, c.result ?? null, c.unit ?? null,
                c.validFrom ?? null, c.validTo ?? null,
                JSON.stringify(c.conditions ?? {}), JSON.stringify(c.parameters ?? {}), JSON.stringify(c.evidenceRefs ?? []),
              );
            }
          }
          preCommitted.push({
            id: plan.id,
            space: writeSpace,
            version: plan.rendered.version,
            action: plan.action,
            publication: 'preknowledge',
            holdReasons: ['PRELEARNING_SPACE'],
          });
        }
      }

      return {
        ok: true,
        requestId,
        receiptId: effReceiptId,
        payloadHash: effPayloadHash,
        writeSpace,
        snapshotId: null,
        commitId: null,
        committed: preCommitted,
        cascadedDowngrades: [],
        aliasResult: null,
        reviewCases: [],
        escalations: [],
        rejectedOps: [],
      };
    }

    // v0.16 §6.2: Dual Escalation Thresholds & Read/Write Dependency Grouping for ordinary formal learning
    // Resolve target IDs from deliveredRefs BEFORE evaluating so targetRef-only ops are covered accurately!
    const existingRowsByIdx = new Map();
    const resolvedOpsForEsc = operations.map((op, i) => {
      if (!op || typeof op !== 'object') return op;
      const bound = op.targetRef ? deliveredRefs.get(op.targetRef) : null;
      const resolvedId = op.id ?? bound?.id ?? null;
      if (resolvedId && this.indexDb && op.action !== 'create') {
        const row = this.indexDb
          .prepare("SELECT * FROM entries WHERE space = 'main' AND id = ? AND lifecycle = 'active' ORDER BY publication = 'published' DESC LIMIT 1")
          .get(resolvedId);
        if (row) existingRowsByIdx.set(i, row);
      }
      return resolvedId && !op.id ? { ...op, id: resolvedId } : op;
    });
    const dualGate = evaluateDualEscalationThresholds({
      indexDb: this.indexDb,
      operations: resolvedOpsForEsc,
      existingRowsById: existingRowsByIdx,
      txKind,
      writeSpace,
    });
    if (!dualGate.ok) {
      return dualGate;
    }
    const effectiveOperations = dualGate.escalationGroups.length > 0 ? dualGate.independentOps : operations;
    const effectiveEscalations = dualGate.escalationGroups.length > 0
      ? [...escalations, ...dualGate.escalationGroups]
      : escalations;
    // Remap local variables cleanly for the rest of evaluateAndCommit
    operations = effectiveOperations;
    escalations = effectiveEscalations;

    // Pre-pass: assign canonical IDs for `create` ops, reject ID collisions against active main entries or intra-batch duplicates
    const tempRefMap = new Map();
    const preResolvedIds = new Map();
    const batchCreateIds = new Set();
    const isStage1Tx = !STAGE2_TX_KINDS.has(txKind) && txKind !== 'remember' && txKind !== 'remember_direct';
    for (let idx = 0; idx < operations.length; idx++) {
      const op = operations[idx];
      if (op?.action === 'create') {
        if (isStage1Tx) {
          const rawId = typeof op.id === 'string' ? op.id.trim() : '';
          if (rawId && (!validEntryId(rawId) || /^(?:entry|note|item|temp)-\d+$/i.test(rawId))) {
            return {
              ok: false,
              code: 'INVALID_OR_PLACEHOLDER_ID',
              index: idx,
              id: rawId,
              expectedFields: ['id'],
              message: `operations[${idx}] (create) 使用了无效或占位 ID "${rawId}"；请使用有语义的 lowercase-kebab-case 英文 ID（如 "demo-solver-timeline-20261201-benchmark"）。`,
            };
          }
          if (!rawId) {
            const candidateSlug = slugifyId(op.title || '', '');
            if (!candidateSlug || /^(?:entry|note|item|temp)-\d+$/i.test(candidateSlug)) {
              return {
                ok: false,
                code: 'INVALID_OR_PLACEHOLDER_ID',
                index: idx,
                expectedFields: ['id'],
                message: `operations[${idx}] (create) 缺少语义英文 ID（中文标题无法自动生成有效 slug）；请显式提供 lowercase-kebab-case ID。`,
              };
            }
          }
        }
        const cid = op.id && validEntryId(op.id) ? op.id : slugifyId(op.title || `entry-${idx}`, `entry-${idx}`);
        if (batchCreateIds.has(cid)) {
          return {
            ok: false,
            code: 'ID_COLLISION',
            index: idx,
            id: cid,
            expectedFields: ['id'],
            message: `operations[${idx}] (create) 与同批前面操作 ID "${cid}" 冲突，整批拒绝。`,
          };
        }
        const collisionRow = this.indexDb
          ?.prepare("SELECT id, version, publication FROM entries WHERE space = 'main' AND id = ? AND lifecycle = 'active' LIMIT 1")
          .get(cid);
        if (collisionRow) {
          return {
            ok: false,
            code: 'ID_COLLISION',
            index: idx,
            id: cid,
            existingVersion: collisionRow.version,
            existingPublication: collisionRow.publication,
            expectedFields: ['action', 'id', 'targetRef'],
            message: `operations[${idx}] (create) 目标 ID "${cid}" 已存在于主库（${collisionRow.publication}），严禁用 create 覆盖既有条目；如需更新请先读取该条目并改用 revise。`,
          };
        }
        batchCreateIds.add(cid);
        preResolvedIds.set(idx, cid);
        if (op.tempRef) tempRefMap.set(String(op.tempRef), cid);
      }
    }

    const resolveRefOrId = (rawRef, rawId) => {
      if (rawRef && tempRefMap.has(String(rawRef))) return { space: 'main', id: tempRefMap.get(String(rawRef)) };
      if (rawRef && deliveredRefs.has(String(rawRef))) {
        const b = deliveredRefs.get(String(rawRef));
        return { space: b.space || 'main', id: b.id };
      }
      if (rawId && tempRefMap.has(String(rawId))) return { space: 'main', id: tempRefMap.get(String(rawId)) };
      if (rawId && deliveredRefs.has(String(rawId))) {
        const b = deliveredRefs.get(String(rawId));
        return { space: b.space || 'main', id: b.id };
      }
      return rawId ? { space: 'main', id: String(rawId) } : null;
    };

    const batchDiscardIds = new Set(
      operations
        .filter((op) => op?.action === 'discard')
        .map((op) => op.id ?? deliveredRefs.get(op.targetRef)?.id)
        .filter(Boolean),
    );

    const plannedNodes = [];
    const reinforcedNodes = [];
    const stagedDraftPlans = [];
    const draftResolutions = [];
    const aliasBackfillMap = {};
    const rejectedOps = [];
    const companionEvents = [];
    const batchTimelineClusterNodes = [];
    const advisories = [];
    const recheckTriggers = [];

    for (let idx = 0; idx < operations.length; idx++) {
      const op = operations[idx];

      // Sidecar alias_backfill NEVER touches Markdown versions!
      if (op.action === 'alias_backfill') {
        const entryId = op.id ?? deliveredRefs.get(op.targetRef)?.id;
        const phrases = [...(op.searchAliases ?? []), ...(op.aliases ?? [])];
        if (entryId && phrases.length > 0) {
          aliasBackfillMap[entryId] = [...(aliasBackfillMap[entryId] ?? []), ...phrases];
        }
        continue;
      }

      // Isolated cross-session draft buffer (zero main snapshot mutation)
      if (op.action === 'stage_draft') {
        const srcList = Array.isArray(op.sourceIds) ? op.sourceIds.filter(Boolean) : [];
        const srcCorpusIds = [];
        let draftPlatform = context.platform ?? null;
        let draftSessionId = context.sessionId ?? null;
        let draftProjectKey = typeof op.projectKey === 'string' && op.projectKey.trim() ? op.projectKey.trim() : null;
        for (const sRef of srcList) {
          const bound = deliveredRefs.get(sRef);
          if (bound?.space === 'corpus' && bound.id) {
            srcCorpusIds.push(bound.id);
            if ((!draftPlatform || !draftSessionId || !draftProjectKey) && this.indexDb) {
              try {
                const cRec = this.indexDb
                  .prepare('SELECT platform, session_id, project_key FROM corpus_records WHERE corpus_id = ? LIMIT 1')
                  .get(bound.id);
                if (cRec) {
                  if (!draftPlatform && cRec.platform) draftPlatform = cRec.platform;
                  if (!draftSessionId && cRec.session_id) draftSessionId = cRec.session_id;
                  if (!draftProjectKey && cRec.project_key && cRec.project_key !== 'unassigned') draftProjectKey = cRec.project_key;
                }
              } catch {}
            }
          }
          if (!draftProjectKey) {
            const lt = lockedTargets.find((t) => t.ref === sRef);
            const ltProj = lt?.targetProjectId || lt?.projectKey || null;
            if (ltProj && ltProj !== 'unassigned') draftProjectKey = ltProj;
          }
        }
        if (!draftProjectKey) {
          const fallbackProj = lockedTargets.map((t) => t.targetProjectId || t.projectKey).find((p) => p && p !== 'unassigned');
          draftProjectKey = fallbackProj || 'unassigned';
        }
        const draftId = `draft-${sha256Canonical([requestId, idx, op.title, srcCorpusIds]).slice(0, 16)}`;
        const draftSummary = String(op.summary ?? op.content ?? '').trim().slice(0, 600);
        const draftZone = op.zone || 'knowledge';
        const draftTags = Array.isArray(op.tags) ? op.tags.map((t) => String(t).trim()).filter(Boolean).slice(0, 12) : [];
        const draftPayload = {
          title: String(op.title).trim(),
          summary: draftSummary,
          content: op.content ? String(op.content) : draftSummary,
          zone: draftZone,
          form: op.form ?? 'memory',
          type: op.type ?? 'knowledge',
          targetId: op.targetId ?? op.id ?? null,
          sourceRefs: srcList,
          sourceCorpusIds: srcCorpusIds,
          tags: draftTags,
          privacy: op.privacy ?? 'private',
        };
        stagedDraftPlans.push({
          draftId,
          platform: draftPlatform,
          sessionId: draftSessionId,
          projectKey: draftProjectKey,
          zone: draftZone,
          targetId: op.targetId ?? op.id ?? null,
          title: String(op.title).trim(),
          summary: draftSummary,
          tags: draftTags,
          payload: draftPayload,
          sourceCorpusIds: srcCorpusIds,
          sourceRefs: srcList,
        });
        continue;
      }

      // Pure session_drafts discard without touching main entries
      if (
        op.action === 'discard' &&
        !op.targetRef &&
        !op.id &&
        (op.draftId || (Array.isArray(op.resolvesDraftIds) && op.resolvesDraftIds.length > 0))
      ) {
        const ids = [
          ...(op.draftId ? [String(op.draftId).trim()] : []),
          ...(Array.isArray(op.resolvesDraftIds) ? op.resolvesDraftIds.map((d) => String(d).trim()) : []),
        ].filter(Boolean);
        if (ids.length > 0) {
          draftResolutions.push({
            draftIds: [...new Set(ids)],
            status: 'discarded',
            promotedEntryId: null,
            sourceRefs: Array.isArray(op.sourceIds) ? [...op.sourceIds] : [],
          });
        }
        continue;
      }

      // Resolve target existing entry strictly bound to deliveredRefs for revise / reinforce / discard
      let targetBound = null;
      if (op.action !== 'create') {
        if (op.targetRef) {
          targetBound = deliveredRefs.get(op.targetRef) ?? null;
          if (!targetBound) {
            return {
              ok: false,
              code: 'TARGET_NOT_READ',
              index: idx,
              id: op.id ?? null,
              expectedFields: ['targetRef'],
              message: `operations[${idx}] (${op.action}) 的 targetRef="${op.targetRef}" 未在本会话读取绑定，整批拒绝。`,
            };
          }
        } else if (op.id) {
          const matches = [...deliveredRefs.values()].filter((b) => (b.space ?? 'main') === 'main' && b.id === op.id);
          targetBound = matches.find((b) => b.deliveredLevel === 'full_body') ?? matches[0] ?? null;
          if (!targetBound) {
            return {
              ok: false,
              code: 'TARGET_NOT_READ',
              index: idx,
              id: op.id,
              expectedFields: ['targetRef'],
              message: `operations[${idx}] (${op.action} ${op.id}) 目标未在本学习单元内读取，严禁按裸 ID 修改或归档未读条目。`,
            };
          }
        } else {
          return {
            ok: false,
            code: 'TARGET_NOT_READ',
            index: idx,
            expectedFields: ['targetRef'],
            message: `operations[${idx}] (${op.action}) 缺少已读目标引用 targetRef。`,
          };
        }
        if ((targetBound.space ?? 'main') !== 'main') {
          return {
            ok: false,
            code: 'CROSS_SPACE_TARGET_FORBIDDEN',
            index: idx,
            id: targetBound.id,
            expectedFields: ['targetRef'],
            message: `operations[${idx}] (${op.action}) 目标位于空间 "${targetBound.space}"，不允许跨空间修改主库。`,
          };
        }
        if ((op.action === 'revise' || op.action === 'patch_revise' || op.action === 'discard') && targetBound.deliveredLevel !== 'full_body') {
          return {
            ok: false,
            code: 'TARGET_NOT_READ',
            index: idx,
            id: targetBound.id,
            expectedFields: ['memory_read', 'targetRef'],
            message: `operations[${idx}] (${op.action} ${targetBound.id}) 仅处于 "${targetBound.deliveredLevel ?? 'unread'}"，必须先通过 memory_read 读完正文（full_body）后才允许修订或归档。`,
          };
        }
      }

      const entryId = op.action === 'create'
        ? preResolvedIds.get(idx)
        : targetBound.id;

      let existingRow = null;
      if (op.action !== 'create') {
        const boundVersion = targetBound?.version ?? null;
        if (boundVersion) {
          existingRow = this.indexDb
            .prepare("SELECT * FROM entries WHERE space = 'main' AND id = ? AND version = ? AND lifecycle = 'active' ORDER BY publication = 'published' DESC LIMIT 1")
            .get(entryId, boundVersion);
        }
        if (!existingRow) {
          return {
            ok: false,
            code: 'TARGET_VERSION_MISMATCH',
            index: idx,
            id: entryId,
            expectedVersion: boundVersion,
            expectedFields: ['memory_read', 'targetRef'],
            message: `operations[${idx}] (${op.action} ${entryId}) 已读版本 ${boundVersion ?? '空'} 与当前活跃版本不匹配或条目不存在，整批拒绝。`,
          };
        }
      }

      // Action: reinforce -> append commit-bound `supports` evidence WITHOUT mutating Markdown version!
      if (op.action === 'reinforce') {
        if (!entryId || !existingRow) {
          return {
            ok: false,
            code: 'TARGET_NOT_FOUND',
            index: idx,
            id: entryId ?? null,
            expectedFields: ['targetRef', 'id'],
            message: `operations[${idx}] (reinforce) 未找到目标条目（targetRef=${op.targetRef ?? '空'}, id=${op.id ?? '空'}）。请提供已读条目的 M# 短引用（targetRef）或有效永久 id。`,
          };
        }
        const reinforceEvidence = String(op.evidence ?? op.reason ?? '').trim();
        const srcList = Array.isArray(op.sourceIds) ? op.sourceIds.filter(Boolean) : [];
        if (!reinforceEvidence || srcList.length === 0) {
          return {
            ok: false,
            code: 'MISSING_REINFORCE_EVIDENCE',
            index: idx,
            id: entryId,
            expectedFields: ['evidence', 'sourceIds'],
            message: `operations[${idx}] (reinforce ${entryId}) 缺少必填字段：请用 evidence（或 reason）说明新增独立证据，并在 sourceIds 填入已读裸短引用（如 ["C1"]）。`,
          };
        }
        const firstSrc = deliveredRefs.get(srcList[0]);
        const evKey = computeEvidenceKey({
          space: firstSrc?.space ?? 'corpus',
          id: firstSrc?.id ?? srcList[0],
          version: firstSrc?.version ?? requestId,
        });
        // Check derived echo lineage so echoed summaries NEVER inflate independent support (Audit #9)
        let derivedEchoInfo = null;
        if (this.stateDb && firstSrc?.space === 'corpus' && firstSrc?.id) {
          try {
            const expanded = expandRootEvidenceKeys(this.indexDb, [{ space: 'corpus', id: firstSrc.id, version: firstSrc.version ?? '' }]);
            let priorDeliveries = [];
            let turnStartedAt = now + 1;
            const cRec = this.indexDb
              ? this.indexDb.prepare('SELECT platform, session_id, started_at FROM corpus_records WHERE corpus_id = ? LIMIT 1').get(firstSrc.id)
              : null;
            if (cRec?.session_id) {
              if (Number.isFinite(cRec.started_at)) turnStartedAt = Number(cRec.started_at);
              priorDeliveries = listPriorSessionDeliveries(this.stateDb, {
                platform: cRec.platform || 'unknown',
                sessionId: cRec.session_id,
                beforeTimestamp: turnStartedAt,
              });
            } else if (context.sessionId) {
              priorDeliveries = listPriorSessionDeliveries(this.stateDb, {
                platform: context.platform || 'unknown',
                sessionId: context.sessionId,
                beforeTimestamp: context.turnStartedAt ?? turnStartedAt,
              });
              if (Number.isFinite(context.turnStartedAt)) turnStartedAt = context.turnStartedAt;
            }
            const existingBasis = parseJson(existingRow?.basis_json, []);
            const priorRoot = expandRootEvidenceKeys(this.indexDb, existingBasis);
            const echoRes = classifyDerivedEcho({
              deliveredEvents: priorDeliveries,
              turnStartedAt,
              newRootEvidenceKeys: expanded.rootEvidenceKeys,
              priorRootEvidenceKeys: priorRoot.rootEvidenceKeys,
              sessionStatus: priorDeliveries.length > 0 ? 'linked' : 'session_unknown',
            });
            derivedEchoInfo = echoRes;
            if (echoRes.isDerivedEcho && echoRes.independentEvidenceDelta === 0) {
              reinforcedNodes.push({
                id: entryId,
                version: existingRow.version,
                action: 'reinforce',
                claimId: op.claimId ?? '',
                evidenceKey: evKey,
                derivedEcho: true,
                independentEvidenceDelta: 0,
                sourceIds: [...srcList],
              });
              continue;
            }
          } catch {}
        }
        const fbId = `reinforce-${sha256Canonical([requestId, idx, entryId, existingRow.version]).slice(0, 16)}`;
        companionEvents.push({
          kind: 'feedback',
          feedbackId: fbId,
          parentEventIds: [],
          feedbackRevision: 1,
          id: entryId,
          version: existingRow.version,
          claimId: op.claimId ?? '',
          claimVersion: existingRow.version,
          taskId,
          shortRef: op.targetRef ?? null,
          verdict: 'supports',
          method: 'primary-source',
          scope: {},
          parameters: op.parameters ?? {},
          evidence: reinforceEvidence,
          evidenceKey: evKey,
          source: firstSrc ? { record: `${firstSrc.space}:${firstSrc.id}`, revision: firstSrc.version ?? '' } : null,
          signature: sha256Canonical([fbId, entryId, existingRow.version, reinforceEvidence]),
          observedAt: now,
        });
        reinforcedNodes.push({
          id: entryId,
          version: existingRow.version,
          action: 'reinforce',
          publication: existingRow.publication,
          holdReasons: [],
          sourceIds: [...srcList],
        });
        continue;
      }

      // Rule 8a: orphanedBasis discard guard
      if (op.action === 'discard') {
        if (!entryId || !existingRow) {
          rejectedOps.push({ index: idx, code: 'TARGET_NOT_FOUND', id: entryId });
          continue;
        }
        const guard = checkOrphanedBasisOnDiscard(this.indexDb, entryId, { batchDiscardIds });
        if (guard.blocked) {
          return {
            ok: false,
            code: 'ORPHANED_BASIS',
            index: idx,
            id: entryId,
            dependents: guard.dependents,
            expectedFields: ['operations'],
            message: `operations[${idx}] 归档 ${entryId} 将破坏存活对象的引用关系（dependents: ${guard.dependents.map((d) => d.id ?? d).join(', ')}），已拦截。`,
          };
        }
        if (op.breaksPremise || (Array.isArray(op.invalidatesClaims) && op.invalidatesClaims.length > 0)) {
        recheckTriggers.push({
          sourceId: entryId,
          prevVersion: existingRow?.version ?? null,
          affectedClaims: op.invalidatesClaims ?? [],
        });
      }

      plannedNodes.push({
          key: `op-${idx}`,
          action: 'discard',
          id: entryId,
          version: existingRow.version,
          discardPublication: existingRow.publication,
          targetPublication: 'archived',
          dependsOn: [],
          holdReasons: [],
          sourceIds: Array.isArray(op.sourceIds) && op.sourceIds.length > 0 ? [...op.sourceIds] : null,
        });
        continue;
      }

      // Find active unresolved negative observations & open review cases on targetId (or overlapping existing entry on create)
      const activeNegatives = existingRow
        ? this.indexDb
            .prepare("SELECT * FROM observation_events WHERE id = ? AND is_leaf = 1 AND is_resolved = 0 AND verdict IN ('refutes', 'rolled_back', 'revoked')")
            .all(entryId)
        : [];
      const openReviews = existingRow
        ? this.indexDb.prepare("SELECT * FROM review_cases WHERE id = ? AND status = 'open'").all(entryId)
        : [];

      // Rule 1: NEEDS_COUNTEREXAMPLE_READ hard stop!
      if (op.publishRequested && (activeNegatives.length > 0 || openReviews.length > 0)) {
        const oldReadFull = targetBound && targetBound.deliveredLevel === 'full_body';
        const unreadNegs = activeNegatives.filter((neg) => {
          for (const [, bound] of deliveredRefs) {
            if (bound.space === 'feedback' && (bound.id === neg.event_id || bound.id === neg.feedback_id) && bound.deliveredLevel === 'full_body') {
              return false;
            }
          }
          return true;
        });
        if (!oldReadFull || unreadNegs.length > 0 || (comparisonIncomplete && !supplementarySearchDone)) {
          return {
            ok: false,
            code: 'NEEDS_COUNTEREXAMPLE_READ',
            index: idx,
            id: entryId,
            unreadCounterexampleIds: unreadNegs.map((n) => n.event_id),
            oldVersionReadFull: Boolean(oldReadFull),
            expectedFields: ['memory_read', 'addresses'],
            message: `operations[${idx}] 目标 ${entryId} 存在活跃反例或未决审查，尚未完整读取旧版及全部活跃反例，硬阻断自动发布。请先 memory_read 读完旧版与反例后再提交。`,
          };
        }
      }

      const holdReasons = [];
      let wantsPublish = Boolean(op.publishRequested) && writeSpace === 'main';

      // Rule 2: Incomplete retrieval forbids auto-publishing creates!
      if (op.action === 'create' && (indexIncomplete || budgetExceeded)) {
        wantsPublish = false;
        holdReasons.push(indexIncomplete ? 'INDEX_INCOMPLETE_HOLD' : 'BUDGET_EXCEEDED_HOLD');
      }

      // Resolve M#/N# short refs inside memberships & relations (handles DeepSeek targetId / bare string friction)
      const normalizedMemberships = Array.isArray(op.memberships)
        ? op.memberships
            .map((m) => {
              if (typeof m === 'string') return resolveRefOrId(m, m);
              if (m && typeof m === 'object') {
                const resolved = resolveRefOrId(m.ref, m.id);
                return resolved ? { space: m.space || resolved.space || 'main', id: resolved.id } : null;
              }
              return null;
            })
            .filter(Boolean)
        : undefined;

      const normalizedRelations = Array.isArray(op.relations)
        ? op.relations
            .map((r) => {
              if (!r || typeof r !== 'object') return null;
              const rawTarget = r.target ?? r.targetId ?? null;
              const resolved = resolveRefOrId(r.targetRef, rawTarget);
              if (!resolved) return null;
              return {
                type: r.type,
                target: resolved.id,
                ...(r.targetVersion ? { targetVersion: r.targetVersion } : {}),
                ...(r.reason ? { reason: r.reason } : {}),
              };
            })
            .filter(Boolean)
        : undefined;

      // Sanitize LLM-supplied claims (e.g. decimal dots in claimId like "density-0.005" -> "density-0-005" & resolve short refs in evidenceRefs)
      const sanitizedClaims = sanitizeCommitClaims(op.claims, deliveredRefs);

      let existingClaimRowsMapped = [];
      if (existingRow && this.indexDb) {
        try {
          existingClaimRowsMapped = this.indexDb
            .prepare("SELECT * FROM entry_claims WHERE space = 'main' AND entry_id = ? AND entry_version = ?")
            .all(existingRow.id, existingRow.version)
            .map((c) => ({
              claimId: c.claim_id,
              claimVersion: c.claim_version,
              claimKind: c.claim_kind ?? null,
              statement: c.statement,
              subject: c.subject ?? null,
              metric: c.metric ?? null,
              result: c.result ?? null,
              unit: c.unit ?? null,
              validFrom: c.valid_from ?? null,
              validTo: c.valid_to ?? null,
              conditions: parseJson(c.conditions_json, {}),
              parameters: parseJson(c.parameters_json, {}),
              evidenceRefs: parseJson(c.evidence_refs_json, []),
            }));
        } catch {}
      }

      const isDynProjectRefresh = isProjectDynamicSurfaceOnlyRevise(op, existingRow);
      const shouldPreserveExistingStructure = (isDynProjectRefresh || op.action === 'patch_revise') && this.indexDb && existingRow;
      let preservedRelations = normalizedRelations ?? [];
      let preservedClaims = sanitizedClaims;
      const existingProv = isDynProjectRefresh ? parseJson(existingRow?.provenance_json, {}) : null;
      if (shouldPreserveExistingStructure) {
        if (op.relations === undefined) {
          try {
            const edgeRows = this.indexDb
              .prepare("SELECT rel_type, to_id, to_version, reason FROM graph_edges WHERE space = 'main' AND from_id = ? AND from_version = ?")
              .all(existingRow.id, existingRow.version);
            preservedRelations = edgeRows.map((e) => ({
              type: e.rel_type,
              target: e.to_id,
              ...(e.to_version ? { targetVersion: e.to_version } : {}),
              ...(e.reason ? { reason: e.reason } : {}),
            }));
          } catch {}
        }
        if (op.claims === undefined) {
          preservedClaims = existingClaimRowsMapped;
        }
      }

      // Normalize metadata
      const meta = normalizeSingleTrackMeta({
        form: op.form ?? existingRow?.form ?? 'memory',
        type: op.type ?? existingRow?.mem_type ?? 'knowledge',
        cognitionKind: op.cognitionKind ?? existingRow?.cognition_kind,
        knowledgeKind: op.knowledgeKind ?? existingRow?.knowledge_kind,
        ruleKind: op.ruleKind ?? existingRow?.rule_kind,
        strength: op.strength ?? existingRow?.strength,
        principleScope: op.principleScope ?? existingRow?.principle_scope,
        title: op.title ?? existingRow?.title ?? entryId,
        purpose: op.purpose ?? existingRow?.purpose ?? '',
        tags: op.tags ?? parseJson(existingRow?.tags_json, []),
        aliases: (op.type === 'rule' || existingRow?.mem_type === 'rule')
          ? parseJson(existingRow?.aliases_json, [])
          : (op.aliases ?? parseJson(existingRow?.aliases_json, [])),
        applicability: op.applicability ?? parseJson(existingRow?.applicability_json, []),
        parameters: op.parameters ?? parseJson(existingRow?.parameters_json, {}),
        memberships: normalizedMemberships ?? parseJson(existingRow?.memberships_json, []),
        relations: preservedRelations,
        claims: preservedClaims,
        claimLineage: op.claimLineage ?? null,
        eventAt: op.eventAt ?? existingRow?.event_at,
        outcome: op.outcome ?? existingRow?.outcome,
        zone: op.zone ?? existingRow?.zone ?? null,
        track: op.track ?? existingRow?.track ?? null,
        projectStatus: op.projectStatus ?? existingRow?.project_status ?? null,
        timelineModule: op.timelineModule ?? existingRow?.timeline_module ?? null,
        ideaStatus: op.ideaStatus ?? existingRow?.idea_status ?? null,
        privacy: op.privacy ?? existingRow?.privacy ?? null,
        currentStage: op.currentStage ?? existingRow?.current_stage ?? null,
        nextStep: op.nextStep !== undefined ? op.nextStep : (existingRow?.next_step ?? null),
        openQuestions: Array.isArray(op.openQuestions) ? op.openQuestions : parseJson(existingRow?.open_questions_json, []),
        ...(isDynProjectRefresh ? {
          userMaintained: Boolean(existingRow?.user_maintained),
          provenance: existingProv,
        } : {}),
        authorityQuote: op.authorityQuote ?? existingRow?.authority_quote,
        previous: existingRow?.version ?? null,
        baseVersion: existingRow?.version ?? null,
      }, { id: entryId });
      if (!meta.zone) {
        meta.zone = inferDefaultZone({ form: meta.form, cognitionKind: meta.cognitionKind, memType: meta.memType, id: entryId, memberships: meta.memberships, timelineModule: meta.timelineModule });
      }

      // v0.14 Gate A: `topic` cognition tier is permanently removed across ALL channels
      if (meta.form === 'cognition' && (op.cognitionKind === 'topic' || meta.cognitionKind === 'topic')) {
        return {
          ok: false,
          code: 'TOPIC_REMOVED_IN_V014',
          index: idx,
          id: entryId,
          expectedFields: ['memberships'],
          message: `operations[${idx}] (${entryId}) 在 v0.14.0 中已彻底移除 topic 层级；请直接通过 memberships 挂入正式 project/domain 或写入 zone="knowledge"。`,
        };
      }

      // v0.16 §6.1: Open 5-zone ordinary formal learning autonomy!
      // Protected & major-impact ops are already routed to escalations[] by evaluateDualEscalationThresholds above.
      if (!STAGE2_TX_KINDS.has(txKind) && txKind !== 'remember' && txKind !== 'remember_direct') {
        if (op.action === 'create' && meta.form === 'cognition' && meta.cognitionKind === 'domain') {
          if (!entryId.startsWith('domain-')) {
            return {
              ok: false,
              code: 'INVALID_DOMAIN_ID',
              index: idx,
              id: entryId,
              expectedFields: ['id'],
              message: `operations[${idx}] (${entryId}) 新建知识领域 ID 必须以 "domain-" 开头。`,
            };
          }
          meta.zone = 'knowledge';
        }
      }

      // v0.16 §6.1: Remove mechanical uncertainty-phrase ban & 12 KB hard reject / 8 KB draft demotion!
      const isDirectWrite = txKind === 'remember' || txKind === 'remember_direct';
      const isStage1Learning = !STAGE2_TX_KINDS.has(txKind) && !isDirectWrite;
      const isRevisionAction = op.action === 'revise' || op.action === 'patch_revise';
      let rawProposedBody = op.content;
      const explicitRemovedHeadings = Array.isArray(op.removedHeadings) ? [...op.removedHeadings] : [];
      if (op.action === 'patch_revise') {
        const patchRes = applyMarkdownPatchOps(existingRow?.body ?? '', op.patchOps);
        if (!patchRes.ok) {
          return {
            ok: false,
            code: patchRes.code,
            index: idx,
            id: entryId,
            heading: patchRes.heading ?? null,
            availableHeadings: patchRes.availableHeadings ?? [],
            expectedFields: ['patchOps'],
            message: `operations[${idx}] (${entryId}) ${patchRes.message}`,
          };
        }
        rawProposedBody = patchRes.body;
        for (const po of op.patchOps ?? []) {
          if (po?.op === 'delete_section' && po?.confirmDelete === true && po?.heading) {
            explicitRemovedHeadings.push(po.heading);
          }
        }
      } else if (isDynProjectRefresh && (rawProposedBody === undefined || rawProposedBody === null)) {
        rawProposedBody = existingRow?.body ?? '';
      }
      const normalizedOpContent = (!isDirectWrite && (op.action === 'create' || isRevisionAction) && typeof rawProposedBody === 'string')
        ? normalizeLatexDelimiters(rawProposedBody)
        : rawProposedBody;
      const candidateBodyText = String(normalizedOpContent ?? existingRow?.body ?? '');
      if (isStage1Learning && isRevisionAction && !isDynProjectRefresh && activeNegatives.length === 0) {
        const maxShrinkRatio = Number(context.reviseMaxShrinkRatio ?? 0.25);
        const guardRes = evaluateAntiDestructionGuards(existingRow?.body ?? '', candidateBodyText, {
          maxShrinkRatio,
          removedHeadings: explicitRemovedHeadings,
          allowShrinkage: false,
        });
        if (!guardRes.ok) {
          return {
            ok: false,
            code: guardRes.code,
            index: idx,
            id: entryId,
            oldLength: guardRes.oldLength,
            newLength: guardRes.newLength,
            shrinkRatio: guardRes.shrinkRatio,
            maxShrinkRatio: guardRes.maxShrinkRatio,
            missingHeadings: guardRes.missingHeadings,
            expectedFields: [op.action === 'patch_revise' ? 'patchOps' : 'content', 'removedHeadings'],
            message: `operations[${idx}] (${entryId}) ${guardRes.message}`,
          };
        }
      }
      if (isStage1Learning && (op.action === 'create' || isRevisionAction)) {
        const contentBytes = Buffer.byteLength(candidateBodyText, 'utf8');
        if (contentBytes > 8192) {
          advisories.push({
            code: 'LARGE_CONTENT_ADVISORY',
            id: entryId,
            contentBytes,
            message: '正文较大，完整推导与条件表可分段读取。',
          });
        }
      }

      // Auto-anchor eventAt strictly from direct assertion sources + Temporal Awareness Gates T1/T2/T3 (v0.16 §8.2, T09)
      let latestOccurredAt = null;
      if (!isDirectWrite && (op.action === 'create' || isRevisionAction)) {
        const directRefList = Array.isArray(op.directSourceIds) && op.directSourceIds.length > 0
          ? op.directSourceIds
          : (Array.isArray(op.sourceIds) ? op.sourceIds : []);
        const auxRefSet = new Set(Array.isArray(op.auxiliarySourceIds) ? op.auxiliarySourceIds : []);
        const srcRefSet = new Set(directRefList.filter((r) => !auxRefSet.has(r)));
        const matchedDates = lockedTargets
          .filter((t) => t && t.space !== 'main' && t.occurredAt && /^\d{4}-\d{2}-\d{2}$/.test(t.occurredAt) && (srcRefSet.size === 0 ? false : srcRefSet.has(t.ref)))
          .map((t) => t.occurredAt)
          .sort();
        // Only fall back to all corpus lockedTargets when caller omitted sourceIds entirely
        const fallbackDates = matchedDates.length > 0
          ? matchedDates
          : (!Array.isArray(op.sourceIds) || op.sourceIds.length === 0
              ? lockedTargets
                  .filter((t) => t && t.space !== 'main' && t.occurredAt && /^\d{4}-\d{2}-\d{2}$/.test(t.occurredAt) && !auxRefSet.has(t.ref))
                  .map((t) => t.occurredAt)
                  .sort()
              : []);
        latestOccurredAt = fallbackDates.at(-1) ?? null;

        const existingEventAt = existingRow?.event_at && /^\d{4}-\d{2}-\d{2}/.test(String(existingRow.event_at))
          ? String(existingRow.event_at).slice(0, 10)
          : null;
        const occMs = latestOccurredAt ? Date.parse(`${latestOccurredAt}T00:00:00Z`) : NaN;
        const existMs = existingEventAt ? Date.parse(`${existingEventAt}T00:00:00Z`) : NaN;

        // Compute latest known project timeline date for monotonic cognition:project card & Gate T1
        let latestKnownEventAt = existingEventAt;
        if (meta.form === 'cognition' && meta.cognitionKind === 'project' && this.indexDb) {
          try {
            const pNodes = this.indexDb.prepare(`
              SELECT event_at, memberships_json FROM entries
              WHERE space = 'main' AND lifecycle = 'active' AND publication = 'published'
                AND form = 'memory' AND event_at IS NOT NULL AND event_at != ''
            `).all();
            for (const pn of pNodes) {
              let pMems = [];
              try { pMems = JSON.parse(pn.memberships_json || '[]'); } catch {}
              if (!pMems.some((m) => String(m?.id ?? m ?? '') === entryId)) continue;
              const dStr = String(pn.event_at).slice(0, 10);
              if (/^\d{4}-\d{2}-\d{2}$/.test(dStr) && (!latestKnownEventAt || dStr > latestKnownEventAt)) {
                latestKnownEventAt = dStr;
              }
            }
          } catch {}
        }
        const latestKnownMs = latestKnownEventAt ? Date.parse(`${latestKnownEventAt}T00:00:00Z`) : NaN;

        // Gate T1: Forbid historical backfill from overwriting a newer cognition:project card
        if (
          isStage1Learning &&
          isRevisionAction &&
          meta.form === 'cognition' &&
          meta.cognitionKind === 'project' &&
          Number.isFinite(latestKnownMs) &&
          Number.isFinite(occMs) &&
          occMs < latestKnownMs
        ) {
          const mutatesCardState = op.currentStage !== undefined || op.nextStep !== undefined || op.openQuestions !== undefined || op.projectStatus !== undefined || op.content !== undefined || op.action === 'patch_revise';
          if (mutatesCardState) {
            return {
              ok: false,
              code: 'HISTORICAL_CARD_OVERWRITE_FORBIDDEN',
              index: idx,
              id: entryId,
              existingEventAt: latestKnownEventAt,
              sourceOccurredAt: latestOccurredAt,
              expectedFields: ['operations'],
              message: `operations[${idx}] (${entryId}) 源语料日期 (${latestOccurredAt}) 早于项目最新已知时间 (${latestKnownEventAt})，禁止用历史语料覆写当前项目名片状态；请改写为带 eventAt="${latestOccurredAt}" 的独立历史时间轴节点（historical: true）。`,
            };
          }
        }

        // v0.16 §6.1: Mechanical Gate T2 (>7-day downgrade) & Gate T3 (weekly force-merge) removed!
        // Gate T1 above still prevents older historical sources from overwriting current cognition:project state.
        if (op.action === 'create') {
          if (latestOccurredAt && !meta.eventAt) {
            meta.eventAt = latestOccurredAt;
          }
        } else if (isRevisionAction) {
          // NEVER roll back existing event_at on revise/patch_revise (monotonic lock across project cards & evergreen entries!)
          const evDateStr = typeof meta.eventAt === 'string' && /^\d{4}-\d{2}-\d{2}/.test(meta.eventAt)
            ? meta.eventAt.slice(0, 10)
            : null;
          const evMs = evDateStr ? Date.parse(`${evDateStr}T00:00:00Z`) : NaN;
          if (meta.form === 'cognition' && meta.cognitionKind === 'project' && Number.isFinite(latestKnownMs)) {
            if (!Number.isFinite(evMs) || evMs < latestKnownMs) {
              meta.eventAt = latestKnownEventAt;
            }
          } else if (Number.isFinite(existMs) && (!Number.isFinite(evMs) || evMs < existMs)) {
            meta.eventAt = existingEventAt;
          } else if (!meta.eventAt && latestOccurredAt) {
            meta.eventAt = latestOccurredAt;
          }
        }
      }

      // v0.16 §6.1 & G12 #4: Keep structural ID/membership guards; remove private MATLAB regex & mechanical holds!
      if (isStage1Learning && (op.action === 'create' || isRevisionAction)) {
        const isSlugLike = (s) => {
          const t = String(s ?? '').trim();
          if (!t) return true;
          if (t.toLowerCase() === String(entryId).toLowerCase()) return true;
          if (/^[a-z0-9]+(?:-[a-z0-9]+){2,}$/i.test(t) && !/\s/.test(t)) return true;
          return false;
        };
        if (op.action === 'create' && isSlugLike(meta.title)) {
          const h1Match = candidateBodyText.match(/^\s*#\s+([^\r\n]+)/);
          const h1Title = h1Match ? h1Match[1].trim() : '';
          if (h1Title && !isSlugLike(h1Title)) {
            meta.title = h1Title;
          } else {
            return {
              ok: false,
              code: 'SLUG_TITLE_FORBIDDEN',
              index: idx,
              id: entryId,
              expectedFields: ['title'],
              message: `operations[${idx}] (${entryId}) 的标题缺失或为英文 slug，请提供清晰可读的标题。`,
            };
          }
        }
        if (meta.zone === 'idea' && meta.form === 'memory' && !meta.track) {
          meta.track = 'general';
        }
        if (meta.zone === 'knowledge' && meta.form === 'memory' && (meta.memType === 'decision' || meta.timelineModule || /-timeline-\d{6,8}/i.test(entryId))) {
          return {
            ok: false,
            code: 'TIMELINE_OR_DECISION_FORBIDDEN_IN_KNOWLEDGE',
            index: idx,
            id: entryId,
            expectedFields: ['zone', 'type', 'timelineModule'],
            message: `operations[${idx}] (${entryId}) 含时间轴标记或为 decision 类型，禁止写入 zone="knowledge"，请改写入 zone="project"。`,
          };
        }
      }

      // Structural knowledge membership guard (keep project/domain separation clean; zero private regexes!)
      if (isStage1Learning && (op.action === 'create' || isRevisionAction) && meta.zone === 'knowledge' && meta.form === 'memory') {
        let activeProjectIds = [];
        if (this.indexDb) {
          try {
            activeProjectIds = this.indexDb.prepare(`
              SELECT id FROM entries
              WHERE space = 'main' AND lifecycle = 'active' AND publication = 'published'
                AND form = 'cognition' AND cognition_kind = 'project'
            `).all().map((r) => String(r.id || '').toLowerCase()).filter(Boolean);
          } catch {}
        }
        const activeProjSet = new Set(activeProjectIds);
        const badProjMem = (meta.memberships ?? []).find((m) => m && m.id && !String(m.id).startsWith('domain-') && !String(m.id).startsWith('topic-') && activeProjSet.has(String(m.id).toLowerCase()));
        if (badProjMem) {
          return {
            ok: false,
            code: 'PROJECT_ID_IN_KNOWLEDGE_MEMBERSHIPS',
            index: idx,
            id: entryId,
            expectedFields: ['zone', 'memberships'],
            message: `operations[${idx}] (${entryId}) 为 zone="knowledge" 却挂入具体项目 "${badProjMem.id}"；纯知识应挂入 "domain-*" 或改为 zone="project"。`,
          };
        }
      }

      // Route sidecar `searchAliases` on create/revise/patch_revise (including craft/rule) straight to memory/retrieval/aliases.json
      if (Array.isArray(op.searchAliases) && op.searchAliases.length > 0) {
        aliasBackfillMap[entryId] = [...(aliasBackfillMap[entryId] ?? []), ...op.searchAliases];
      }

      // Rule 5: First-party user authorization check
      const authCheck = verifyUserAuthorization({
        object: { ...meta, title: op.title ?? existingRow?.title ?? entryId },
        operation: op,
        deliveredUserMessages,
        existing: existingRow ? { id: existingRow.id, title: existingRow.title } : null,
      });
      if (!authCheck.ok) {
        // If model supplied a malformed subpath authorityRef (e.g. "C1/message:...") while requesting publish, return retriable field error!
        if (op.publishRequested && authCheck.reason === 'AUTHORITY_REF_NOT_IN_SOURCES') {
          return {
            ok: false,
            code: 'AUTHORITY_REF_NOT_IN_SOURCES',
            index: idx,
            id: entryId,
            expectedFields: ['authorityRef', 'sourceIds'],
            message: `operations[${idx}] 的 authorityRef="${op.authorityRef ?? ''}" 不在 sourceIds 中。authorityRef 必须是 sourceIds 中的裸短引用（如 "C1"），严禁附带 "/message:..." 等子路径后缀。`,
          };
        }
        wantsPublish = false;
        holdReasons.push(`AUTH_REQUIRED:${authCheck.reason}`);
      }

      // Rule 6: Quantitative FactVerifier (tri-state + v0.16 §6.3 per-claim span verification)
      const sourceTexts = (op.sourceIds ?? []).map((sRef) => deliveredSourceTexts.get(sRef)).filter(Boolean);
      const sourceByRef = new Map();
      for (const sRef of op.sourceIds ?? []) {
        const txt = deliveredSourceTexts.get(sRef);
        if (!txt) continue;
        sourceByRef.set(sRef, txt);
        const dr = deliveredRefs.get(sRef);
        if (dr?.id) {
          sourceByRef.set(dr.id, txt);
          sourceByRef.set(`${dr.space ?? 'corpus'}:${dr.id}`, txt);
        }
      }
      const deliveredMainSourceTexts = (op.sourceIds ?? [])
        .filter((sRef) => deliveredRefs.get(sRef)?.space === 'main')
        .map((sRef) => deliveredSourceTexts.get(sRef))
        .filter(Boolean);
      const preservedSourceTexts = isRevisionAction && activeNegatives.length === 0
        ? [...(existingRow?.body ? [existingRow.body] : []), ...deliveredMainSourceTexts]
        : [];
      if (Array.isArray(op.resolvesDraftIds) && op.resolvesDraftIds.length > 0 && this.stateDb) {
        const seenBasisKeys = new Set(
          (Array.isArray(meta.basis) ? meta.basis : []).map((b) => `${b?.space ?? 'corpus'}:${b?.id ?? ''}`),
        );
        const draftIdsToInherit = [...new Set(op.resolvesDraftIds.map((d) => String(d ?? '').trim()).filter(Boolean))];
        for (const draftId of draftIdsToInherit) {
          let draftRow = null;
          try {
            draftRow = this.stateDb
              .prepare('SELECT draft_id, title, summary, payload_json, source_corpus_ids_json FROM session_drafts WHERE draft_id = ?')
              .get(draftId);
          } catch {}
          if (!draftRow) continue;
          if (draftRow.title && String(draftRow.title).trim()) preservedSourceTexts.push(String(draftRow.title));
          if (draftRow.summary && String(draftRow.summary).trim()) preservedSourceTexts.push(String(draftRow.summary));
          const draftPayload = parseJson(draftRow.payload_json, {});
          if (draftPayload?.content && String(draftPayload.content).trim()) {
            preservedSourceTexts.push(String(draftPayload.content));
          }
          const draftSrcIds = parseJson(draftRow.source_corpus_ids_json, []);
          if (Array.isArray(draftSrcIds) && this.indexDb) {
            for (const rawCid of draftSrcIds) {
              const cid = String(rawCid ?? '').trim();
              if (!cid) continue;
              let cRow = null;
              try {
                cRow = this.indexDb
                  .prepare('SELECT corpus_id, content_hash, part_rel_path, byte_offset, byte_length FROM corpus_records WHERE corpus_id = ? LIMIT 1')
                  .get(cid);
              } catch {}
              if (!cRow) continue;
              const rec = readCorpusRecordAt(this.root, cRow);
              const recText = rec ? formatCorpusRecordText(rec) : '';
              if (recText && recText.trim()) {
                preservedSourceTexts.push(recText);
                if (!sourceByRef.has(cid)) sourceByRef.set(cid, recText);
                if (!sourceByRef.has(`corpus:${cid}`)) sourceByRef.set(`corpus:${cid}`, recText);
              }
              const bKey = `corpus:${cid}`;
              if (!seenBasisKeys.has(bKey)) {
                seenBasisKeys.add(bKey);
                if (!Array.isArray(meta.basis)) meta.basis = [];
                meta.basis.push({ space: 'corpus', id: cid, version: cRow.content_hash });
              }
            }
          }
        }
      }
      const proposedContent = normalizedOpContent ?? existingRow?.body ?? '';
      if (!isDirectWrite && isRevisionAction && existingRow && !isDynProjectRefresh) {
        const consRes = verifyRevisionStructuredConsistency({
          oldBody: existingRow.body ?? '',
          newBody: proposedContent,
          oldParameters: parseJson(existingRow.parameters_json, {}),
          proposedParameters: meta.parameters ?? {},
          parametersExplicitlyProvided: op.parameters !== undefined,
          oldClaims: existingClaimRowsMapped,
          proposedClaims: meta.claims ?? [],
          claimsExplicitlyProvided: op.claims !== undefined,
        });
        if (!consRes.ok) {
          return {
            ok: false,
            code: 'STRUCTURED_BODY_CONFLICT',
            index: idx,
            id: entryId,
            conflicts: consRes.conflicts.slice(0, 12),
            expectedFields: ['parameters', 'claims'],
            message: `operations[${idx}] (${entryId}) 正文修订与既有结构化参数或 claims 不一致（${JSON.stringify(consRes.conflicts.slice(0, 4))}）。请区分三种情况：① 新增独立小节可省略并保留旧结构；② 补充/收窄请同步更新受影响的 parameters/claims；③ 纠正或推翻旧结论必须同步更新 parameters 与 claims（若保留历史结论，请给旧 claim 设 validTo/conditions）。`,
          };
        }
      }
      const normParamSig = (v) => {
        if (Array.isArray(v)) return JSON.stringify(v.map((x) => normalizeParamValue(x)).sort());
        if (v === undefined || v === null || v === '') return '';
        return normalizeParamValue(v);
      };
      const oldEntryParams = existingRow ? parseJson(existingRow.parameters_json, {}) : {};
      const explicitUpdatedParamKeys = new Set();
      if (isRevisionAction && existingRow) {
        const oldTopByCanon = new Map();
        for (const [okKey, okVal] of Object.entries(oldEntryParams && typeof oldEntryParams === 'object' && !Array.isArray(oldEntryParams) ? oldEntryParams : {})) {
          oldTopByCanon.set(canonicalParamKey(okKey), normParamSig(okVal));
        }
        if (op.parameters !== undefined && op.parameters && typeof op.parameters === 'object' && !Array.isArray(op.parameters)) {
          for (const [nk, nv] of Object.entries(op.parameters)) {
            const ck = canonicalParamKey(nk);
            const oldSig = oldTopByCanon.get(ck);
            if (oldSig !== undefined && oldSig !== normParamSig(nv)) {
              explicitUpdatedParamKeys.add(ck);
            }
          }
        }
        if (op.claims !== undefined) {
          const oldClaimById = new Map(existingClaimRowsMapped.map((c) => [c.claimId, c]));
          for (const nc of meta.claims ?? []) {
            const oc = oldClaimById.get(nc.claimId);
            const ocParams = oc?.parameters && typeof oc.parameters === 'object' ? oc.parameters : {};
            const oldByCanon = new Map();
            for (const [okKey, okVal] of Object.entries(ocParams)) {
              oldByCanon.set(canonicalParamKey(okKey), normParamSig(okVal));
            }
            const ncParams = nc?.parameters && typeof nc.parameters === 'object' ? nc.parameters : {};
            for (const [nk, nv] of Object.entries(ncParams)) {
              const ck = canonicalParamKey(nk);
              const oldSig = oldByCanon.get(ck);
              if (oldSig !== undefined && oldSig !== normParamSig(nv)) {
                explicitUpdatedParamKeys.add(ck);
              }
            }
          }
        }
      }
      const preservedParameters = {};
      if (isRevisionAction && activeNegatives.length === 0 && existingRow) {
        if (oldEntryParams && typeof oldEntryParams === 'object' && !Array.isArray(oldEntryParams)) {
          for (const [pk, pv] of Object.entries(oldEntryParams)) {
            if (explicitUpdatedParamKeys.has(canonicalParamKey(pk))) continue;
            preservedParameters[pk] = pv;
          }
        }
        for (const cr of existingClaimRowsMapped) {
          if (cr.statement && explicitUpdatedParamKeys.size === 0) preservedSourceTexts.push(cr.statement);
          const cp = cr.parameters;
          if (cp && typeof cp === 'object' && !Array.isArray(cp)) {
            for (const [pk, pv] of Object.entries(cp)) {
              if (explicitUpdatedParamKeys.has(canonicalParamKey(pk))) continue;
              if (!Object.hasOwn(preservedParameters, pk)) preservedParameters[pk] = pv;
            }
          }
        }
      }
      if (sourceTexts.length > 0 && proposedContent) {
        const fv = verifyQuantitativeFacts({
          proposedContent,
          proposedParameters: meta.parameters,
          proposedClaims: meta.claims,
          sourceByRef,
          sourceTexts,
          preservedSourceTexts,
          preservedParameters,
          updatedParamKeys: explicitUpdatedParamKeys.size > 0 ? explicitUpdatedParamKeys : null,
        });
        if (fv.status === 'contradicted') {
          return {
            ok: false,
            code: 'FACT_CONTRADICTED',
            index: idx,
            id: entryId,
            contradictions: fv.contradictions,
            expectedFields: ['content', 'parameters'],
            message: `operations[${idx}] 定量事实核查发现字面矛盾（${entryId}）：${JSON.stringify(fv.contradictions)}。请严格抄录原文原始数字、单位与比较方向，勿自行换算或反转。`,
          };
        }
        if (fv.status === 'insufficient_evidence' && meta.memType !== 'idea') {
          wantsPublish = false;
          holdReasons.push('FACT_INSUFFICIENT_EVIDENCE');
          advisories.push({
            code: 'FACT_INSUFFICIENT_EVIDENCE',
            id: entryId,
            missingEvidence: (fv.missingEvidence ?? []).slice(0, 12),
          });
        }
      }

      // Rule 7: Substantive counterexample rewrite + addresses + claimLineage conservation!
      if (isRevisionAction && activeNegatives.length > 0) {
        const addresses = Array.isArray(op.addresses) ? op.addresses : [];
        const addressedIds = new Set(addresses.flatMap((a) => [a.eventId, a.feedbackId, deliveredRefs.get(a.ref)?.id].filter(Boolean)));
        const unaddressed = activeNegatives.filter((neg) => !addressedIds.has(neg.event_id) && !addressedIds.has(neg.feedback_id));

        if (wantsPublish && unaddressed.length > 0) {
          wantsPublish = false;
          holdReasons.push('UNADDRESSED_COUNTEREXAMPLES');
        }

        // Reject title-only edit when active counterexamples exist!
        const oldNormBody = normalizeBodyForDiff(existingRow?.body ?? '');
        const newNormBody = normalizeBodyForDiff(proposedContent);
        if (oldNormBody === newNormBody) {
          return {
            ok: false,
            code: 'TITLE_ONLY_REVISION_REJECTED',
            index: idx,
            id: entryId,
            expectedFields: ['content', 'addresses'],
            message: `operations[${idx}] 存在活跃反例时仅修改标题/空白不能消除争议，必须在 content 中实质重写适用条件与结论，并在 addresses 中逐项说明处置方式。`,
          };
        }

        // Check claimLineage conservation on multi-claim entries
        const prevClaims = this.indexDb
          .prepare('SELECT * FROM entry_claims WHERE space = ? AND entry_id = ? AND entry_version = ?')
          .all('main', entryId, existingRow.version)
          .map((c) => ({
            claimId: c.claim_id,
            claimVersion: c.claim_version,
            statement: c.statement,
            conditions: parseJson(c.conditions_json, {}),
            parameters: parseJson(c.parameters_json, {}),
            evidenceRefs: parseJson(c.evidence_refs_json, []),
          }));
        const nextClaims = normalizeClaims(meta.claims, 'pending');
        if (prevClaims.length > 0) {
          const cont = evaluateClaimContinuation({
            prevClaims,
            nextClaims,
            activeNegativeEvents: activeNegatives,
            addresses: addresses.map((a) => ({
              ...a,
              eventId: a.eventId ?? deliveredRefs.get(a.ref)?.id,
            })),
            claimLineage: meta.claimLineage ?? [],
          });
          if (!cont.ok) {
            wantsPublish = false;
            holdReasons.push(...cont.conservationViolations.map((v) => v.code));
          }
        }
      }

      // Rule 4: Cross-channel evidenceKey dedup when building basis (+ unwrap pre:* fragments into underlying corpus refs!)
      const dedupBasis = [];
      const seenEvKeys = new Set();
      const pushBasisRef = (entry) => {
        if (!entry || !entry.id) return;
        const evKey = computeEvidenceKey({ space: entry.space, id: entry.id, version: entry.version, source: entry.source });
        if (seenEvKeys.has(evKey)) return;
        seenEvKeys.add(evKey);
        dedupBasis.push({ space: entry.space, id: entry.id, version: entry.version });
      };
      for (const sRef of op.sourceIds ?? []) {
        const bound = deliveredRefs.get(sRef);
        if (!bound) continue;
        if (String(bound.space || '').startsWith('pre:') && this.indexDb) {
          let unwrapped = false;
          try {
            const pRow = this.indexDb
              .prepare('SELECT basis_json FROM entries WHERE space = ? AND id = ? AND version = ? LIMIT 1')
              .get(bound.space, bound.id, bound.version);
            const pBasis = pRow?.basis_json ? JSON.parse(pRow.basis_json) : [];
            for (const pb of pBasis) {
              if (pb?.id) {
                pushBasisRef({ space: pb.space || 'corpus', id: pb.id, version: pb.version ?? '1' });
                unwrapped = true;
              }
            }
          } catch {}
          if (unwrapped) continue;
        }
        pushBasisRef(bound);
      }
      // Resolve & validate addresses against indexDb.observation_events (+ unmaterialized recent_feedback_buffer)
      let resolvedAddresses = null;
      if (Array.isArray(op.addresses) && op.addresses.length > 0) {
        const bufferEvents = [];
        if (this.stateDb) {
          try {
            const bufRows = this.stateDb.prepare('SELECT event_json FROM recent_feedback_buffer').all();
            for (const br of bufRows) {
              try { bufferEvents.push(JSON.parse(br.event_json)); } catch {}
            }
          } catch {}
        }
        resolvedAddresses = [];
        for (let aIdx = 0; aIdx < op.addresses.length; aIdx++) {
          const a = op.addresses[aIdx];
          const resolvedEvId = a.eventId ?? deliveredRefs.get(a.ref)?.id ?? null;
          let evMeta = null;
          if (resolvedEvId && this.indexDb) {
            evMeta = this.indexDb
              .prepare('SELECT event_id, id, version, feedback_id, feedback_revision, claim_id FROM observation_events WHERE event_id = ?')
              .get(resolvedEvId);
          } else if (a.feedbackId && this.indexDb) {
            evMeta = this.indexDb
              .prepare('SELECT event_id, id, version, feedback_id, feedback_revision, claim_id FROM observation_events WHERE feedback_id = ? ORDER BY feedback_revision DESC, observed_at DESC LIMIT 1')
              .get(a.feedbackId);
          }
          if (!evMeta && bufferEvents.length > 0) {
            const foundBuf = bufferEvents.find((ev) =>
              (resolvedEvId && ev.eventId === resolvedEvId) ||
              (a.feedbackId && ev.feedbackId === a.feedbackId),
            );
            if (foundBuf) {
              evMeta = {
                event_id: foundBuf.eventId,
                id: foundBuf.id,
                version: foundBuf.version,
                feedback_id: foundBuf.feedbackId,
                feedback_revision: foundBuf.feedbackRevision,
                claim_id: foundBuf.claimId ?? '',
              };
            }
          }
          if ((resolvedEvId || a.feedbackId) && (!evMeta || evMeta.id !== entryId)) {
            return {
              ok: false,
              code: 'INVALID_ADDRESS_EVENT',
              index: idx,
              id: entryId,
              addressIndex: aIdx,
              expectedFields: ['addresses'],
              message: `operations[${idx}].addresses[${aIdx}] 指定的反例事件 (${resolvedEvId ?? a.feedbackId}) 不存在或不属于条目 "${entryId}"。`,
            };
          }
          resolvedAddresses.push({
            ...a,
            eventId: resolvedEvId ?? evMeta?.event_id ?? null,
            feedbackId: a.feedbackId ?? evMeta?.feedback_id ?? null,
            revision: a.revision ?? evMeta?.feedback_revision ?? null,
            ...(a.claimId == null && evMeta?.claim_id ? { claimId: evMeta.claim_id } : {}),
          });
        }
      }

      meta.basis = [...(meta.basis ?? []), ...dedupBasis];
      meta.provenance = {
        ...(isDynProjectRefresh && existingProv ? existingProv : {}),
        ...(meta.provenance ?? {}),
        requestId,
        taskId,
        operation: op.action,
        ...(resolvedAddresses?.length ? { addresses: resolvedAddresses } : {}),
      };
      if (holdReasons.length > 0) meta.holdReasons = holdReasons;

      const normalizedClaims = normalizeClaims(meta.claims, 'pending');

      // Collect intra-batch STRONG dependencies for Rule 8b connected-subgraph cascade downgrade (exclude weak `related_to`!)
      const STRONG_REL_DEPS = new Set(['belongs_to', 'depends_on', 'supports', 'supported_by', 'extends', 'applicable_to']);
      const dependsOn = [
        ...(meta.memberships ?? []).map((m) => m.id),
        ...(meta.relations ?? []).filter((r) => STRONG_REL_DEPS.has(r.type)).map((r) => r.target),
        ...(meta.basis ?? []).filter((b) => b.space === 'main').map((b) => b.id),
      ];

      if (op.breaksPremise || (Array.isArray(op.invalidatesClaims) && op.invalidatesClaims.length > 0)) {
        recheckTriggers.push({
          sourceId: entryId,
          prevVersion: existingRow?.version ?? null,
          affectedClaims: op.invalidatesClaims ?? [],
        });
      } else if (isRevisionAction && existingRow && this.indexDb && !recheckTriggers.some((rt) => rt.sourceId === entryId)) {
        const autoChangedClaimIds = [];
        const nextClaimMap = new Map(normalizedClaims.map((c) => [c.claimId, c]));
        for (const oc of existingClaimRowsMapped) {
          const nc = nextClaimMap.get(oc.claimId);
          if (!nc) {
            autoChangedClaimIds.push(oc.claimId);
            continue;
          }
          const changed = String(oc.result ?? '') !== String(nc.result ?? '')
            || JSON.stringify(oc.parameters ?? {}) !== JSON.stringify(nc.parameters ?? {})
            || JSON.stringify(oc.conditions ?? {}) !== JSON.stringify(nc.conditions ?? {});
          if (changed) autoChangedClaimIds.push(oc.claimId);
        }
        const nextParamsObj = meta.parameters && typeof meta.parameters === 'object' && !Array.isArray(meta.parameters) ? meta.parameters : {};
        const oldParamsObj = oldEntryParams && typeof oldEntryParams === 'object' && !Array.isArray(oldEntryParams) ? oldEntryParams : {};
        const nextCanonMap = new Map();
        for (const [nk, nv] of Object.entries(nextParamsObj)) nextCanonMap.set(canonicalParamKey(nk), normParamSig(nv));
        let topParamsChanged = false;
        for (const [okKey, okVal] of Object.entries(oldParamsObj)) {
          const ck = canonicalParamKey(okKey);
          if (!nextCanonMap.has(ck) || nextCanonMap.get(ck) !== normParamSig(okVal)) {
            topParamsChanged = true;
            break;
          }
        }
        if (autoChangedClaimIds.length > 0 || topParamsChanged) {
          const depScan = findDirectPremiseDependents(this.indexDb, entryId);
          if (depScan.premiseDependents.length > 0 || depScan.rawObservations.length > 0) {
            recheckTriggers.push({
              sourceId: entryId,
              prevVersion: existingRow.version,
              affectedClaims: [...new Set([...(op.invalidatesClaims ?? []), ...autoChangedClaimIds])],
            });
          }
        }
      }

      if (Array.isArray(op.resolvesDraftIds) && op.resolvesDraftIds.length > 0) {
        const cleanIds = [...new Set(op.resolvesDraftIds.map((d) => String(d ?? '').trim()).filter(Boolean))];
        if (cleanIds.length > 0) {
          draftResolutions.push({ draftIds: cleanIds, status: 'promoted', promotedEntryId: entryId });
        }
      }

      plannedNodes.push({
        key: `op-${idx}`,
        action: op.action,
        id: entryId,
        tempRef: op.tempRef ?? null,
        meta,
        proposedContent,
        normalizedClaims,
        version: null,
        content: null,
        targetPublication: wantsPublish ? 'published' : 'candidate',
        dependsOn,
        holdReasons,
        sourceIds: Array.isArray(op.sourceIds) && op.sourceIds.length > 0 ? [...op.sourceIds] : null,
      });
    }

    // Rule 8b: Connected dependency subgraph cascade downgrade!
    const { nodes: finalNodes, cascaded } = applyDependencyClosureDowngrade(plannedNodes);

    // Render canonical Markdown AFTER dependency closure downgrade so `DEPENDENCY_DOWNGRADED:<id>` & `MODEL_REQUESTED_DRAFT` persist in frontmatter!
    for (const node of finalNodes) {
      if (node.action === 'discard') continue;
      if (node.targetPublication === 'candidate' && (!Array.isArray(node.holdReasons) || node.holdReasons.length === 0)) {
        node.holdReasons = ['MODEL_REQUESTED_DRAFT'];
      }
      if (Array.isArray(node.holdReasons) && node.holdReasons.length > 0) {
        node.meta.holdReasons = [...new Set(node.holdReasons)];
      }
      const rendered = renderCanonicalMarkdown(node.meta, node.proposedContent, { claims: node.normalizedClaims });
      node.version = rendered.version;
      node.content = rendered.content;
    }

    // Build snapshot operations
    const snapshotOps = [];
    for (const node of finalNodes) {
      if (node.action === 'discard') {
        if (node.discardPublication === 'published') {
          snapshotOps.push({ kind: 'delete_verified', id: node.id });
        } else {
          snapshotOps.push({ kind: 'delete_candidate', id: node.id });
        }
      } else if (node.targetPublication === 'published') {
        snapshotOps.push({ kind: 'verified', id: node.id, content: node.content });
        snapshotOps.push({ kind: 'delete_candidate', id: node.id });
      } else {
        snapshotOps.push({ kind: 'candidate', id: node.id, content: node.content });
      }
    }

    // Build durable ledger events for review_flags (deduplicated by (id, flag_type) for status='open'!)
    const deviceId = getDeviceId(this.host);
    const preparedReviewEvents = [];
    const seenReviewKeys = new Set();
    for (let rIdx = 0; rIdx < reviewFlags.length; rIdx++) {
      const rf = reviewFlags[rIdx];
      const resolved = deliveredRefs.get(rf.targetRef);
      const targetId = resolved?.id ?? rf.targetRef;
      if (!targetId) continue;
      const revKey = `${targetId}::${rf.flagType}`;
      if (seenReviewKeys.has(revKey)) continue;
      if (this.indexDb) {
        const existingOpen = this.indexDb
          .prepare("SELECT review_id FROM review_cases WHERE id = ? AND flag_type = ? AND status = 'open' LIMIT 1")
          .get(targetId, rf.flagType);
        if (existingOpen) continue;
      }
      seenReviewKeys.add(revKey);
      let existingVersion = resolved?.version ?? '';
      if (!existingVersion && this.indexDb) {
        const row = this.indexDb
          .prepare("SELECT version FROM entries WHERE space = 'main' AND id = ? AND lifecycle = 'active' ORDER BY publication = 'published' DESC LIMIT 1")
          .get(targetId);
        existingVersion = row?.version ?? '';
      }
      const reviewId = `rev-${sha256Canonical([requestId, rIdx, targetId, rf.flagType]).slice(0, 16)}`;
      const direction = String(rf.direction ?? '').trim() || String(rf.flagType || 'review');
      const evidence = String(rf.evidence ?? '');
      const sources = Array.isArray(rf.sourceIds) ? rf.sourceIds : [];
      const signature = sha256Canonical({
        kind: 'review',
        reviewId,
        id: targetId,
        existingVersion,
        flagType: rf.flagType,
        direction,
        evidence,
        sources,
      });
      const eventId = computeEventId({
        deviceId,
        feedbackId: reviewId,
        parentEventIds: [],
        signature,
        observedAt: now,
      });
      preparedReviewEvents.push({
        schema: 'ym-ledger-event-v1',
        kind: 'review',
        eventId,
        feedbackId: reviewId,
        parentEventIds: [],
        feedbackRevision: 1,
        boundCommitId: null,
        deviceId,
        reviewId,
        requestId,
        taskId,
        id: targetId,
        existingVersion,
        claimId: rf.claimId ?? '',
        claimVersion: rf.claimVersion ?? null,
        flagType: rf.flagType,
        evidence,
        direction,
        sources,
        status: 'open',
        createdAt: now,
        signature,
        observedAt: now,
      });
    }

    // Build durable ledger events for v0.16 escalations (status='pending_final')
    const preparedEscalationEvents = [];
    for (let eIdx = 0; eIdx < escalations.length; eIdx++) {
      const esc = escalations[eIdx];
      if (!esc || typeof esc !== 'object') continue;
      const targetIds = Array.isArray(esc.targetIds)
        ? [...new Set(esc.targetIds.map((t) => String(t ?? '').trim()).filter(Boolean))]
        : (esc.targetId ? [String(esc.targetId)] : []);
      const existingVersions = {};
      if (this.indexDb) {
        for (const tid of targetIds) {
          const row = this.indexDb
            .prepare("SELECT version FROM entries WHERE space = 'main' AND id = ? AND lifecycle = 'active' ORDER BY publication = 'published' DESC LIMIT 1")
            .get(tid);
          if (row?.version) existingVersions[tid] = row.version;
        }
      }
      const escKind = esc.kind ?? esc.escalationKind ?? 'major_modification';
      const escalationId = esc.escalationId
        ? String(esc.escalationId)
        : `esc-${sha256Canonical([requestId, eIdx, escKind, targetIds]).slice(0, 16)}`;
      const sourceIds = Array.isArray(esc.sourceIds) ? esc.sourceIds : [];
      const resolvedSources = sourceIds.map((s) => {
        if (s && typeof s === 'object' && s.id) return s;
        const bound = typeof s === 'string' ? deliveredRefs.get(s) : null;
        if (bound?.id) {
          return { space: bound.space ?? 'corpus', id: bound.id, version: bound.version ?? null };
        }
        return s;
      });
      const impactSummary = String(esc.impactSummary ?? esc.evidence ?? '').trim();
      const proposedOps = Array.isArray(esc.proposedOps) ? esc.proposedOps : [];
      const dependencyImpact = esc.dependencyImpact && typeof esc.dependencyImpact === 'object' ? esc.dependencyImpact : {};
      const signature = sha256Canonical({
        kind: 'escalation',
        escalationId,
        escKind,
        targetIds,
        existingVersions,
        sourceIds,
        resolvedSources,
        impactSummary,
        proposedOps,
      });
      const eventId = computeEventId({
        deviceId,
        feedbackId: escalationId,
        parentEventIds: [],
        signature,
        observedAt: now,
      });
      preparedEscalationEvents.push({
        schema: 'ym-ledger-event-v1',
        kind: 'escalation',
        eventId,
        feedbackId: escalationId,
        parentEventIds: [],
        feedbackRevision: 1,
        boundCommitId: null,
        deviceId,
        reviewId: escalationId,
        escalationId,
        requestId,
        taskId,
        id: targetIds[0] ?? null,
        existingVersion: targetIds[0] ? (existingVersions[targetIds[0]] ?? null) : null,
        targetIds,
        existingVersions,
        escalationKind: escKind,
        flagType: escKind,
        evidence: impactSummary,
        impactSummary,
        direction: 'final_learning',
        sources: resolvedSources,
        sourceIds,
        proposedOps,
        dependencyImpact,
        sixElements: esc.sixElements ?? null,
        status: 'pending_final',
        caseVersion: 1,
        createdAt: now,
        signature,
        observedAt: now,
      });
    }

    // Build per-target receipt results summary
    const escalationIdsBySourceRef = new Map();
    for (const ev of preparedEscalationEvents) {
      for (const sRef of ev.sourceIds ?? []) {
        if (!escalationIdsBySourceRef.has(sRef)) escalationIdsBySourceRef.set(sRef, []);
        escalationIdsBySourceRef.get(sRef).push(ev.escalationId);
      }
    }
    const perTargetResults = lockedTargets.map((t) => {
      const tr = targetResultMap.get(t.ref);
      const outcome = tr?.outcome ?? 'contributed';
      const matchesTarget = (refs) => (Array.isArray(refs) && refs.length > 0 ? refs.includes(t.ref) : lockedTargets.length === 1);
      const applied = outcome === 'contributed'
        ? [
            ...finalNodes
              .filter((n) => matchesTarget(n.sourceIds))
              .map((n) => ({ id: n.id, version: n.version ?? null, action: n.action ?? 'create' })),
            ...reinforcedNodes
              .filter((r) => matchesTarget(r.sourceIds))
              .map((r) => ({ id: r.id, version: r.version ?? null, action: 'reinforce' })),
            ...stagedDraftPlans
              .filter((d) => matchesTarget(d.sourceRefs))
              .map((d) => ({ id: d.draftId, version: null, action: 'stage_draft', publication: 'draft' })),
            ...draftResolutions
              .filter((dr) => dr.status === 'discarded' && matchesTarget(dr.sourceRefs))
              .flatMap((dr) => dr.draftIds.map((dId) => ({ id: dId, version: null, action: 'discard_draft', publication: 'draft' }))),
          ]
        : [];
      return {
        ref: t.ref,
        space: t.space ?? 'corpus',
        targetId: t.id,
        targetVersion: t.version ?? null,
        outcome,
        applied,
        escalationIds: escalationIdsBySourceRef.get(t.ref) ?? [],
      };
    });

    // R8: Validate task/target/version/receipt links STRICTLY BEFORE alias_backfill or commitSnapshot!
    const preLinkCheck = this._validateTaskAndTargetLinks({ taskId, effReceiptId, perTargetResults });
    if (!preLinkCheck.ok) {
      return preLinkCheck;
    }

    // Execute sidecar alias_backfill without altering Markdown versions
    let aliasResult = null;
    if (Object.keys(aliasBackfillMap).length > 0) {
      aliasResult = batchUpsertAliases(this.root, this.stateDb, aliasBackfillMap, { now, host: this.host, runtimeDir: this.runtimeDir });
      if (snapshotOps.length === 0 && companionEvents.length === 0 && preparedReviewEvents.length === 0 && preparedEscalationEvents.length === 0) {
        refreshAliasIndex(this.root, this.stateDb, this.indexDb, { now, host: this.host, runtimeDir: this.runtimeDir });
      }
    }

    let commitResult = null;
    const allCompanionEvents = [...companionEvents, ...preparedReviewEvents, ...preparedEscalationEvents];
    if (snapshotOps.length > 0 || allCompanionEvents.length > 0) {
      // Path A (§6.4 / R8): Re-validate task/target/version links INSIDE snapshot commit lock BEFORE writing anything!
      try {
        commitResult = commitSnapshot({
          root: this.root,
          stateDb: this.stateDb,
          requestId,
          taskId,
          txKind,
          operations: snapshotOps,
          companionEvents: allCompanionEvents,
          expectedVersions,
          expectedAbsentIds,
          payloadHash: effPayloadHash,
          receiptMeta: {
            receiptId: effReceiptId,
            runId,
            taskId,
            unitId,
            results: perTargetResults,
            stagedDraftPlans,
            draftResolutions,
            draftTtlHours: context.draftTtlHours ?? 720,
          },
          beforeCommitValidate: () => this._validateTaskAndTargetLinks({ taskId, effReceiptId, perTargetResults }),
          host: this.host,
          runtimeDir: this.runtimeDir,
          now,
        });
      } catch (err) {
        if (err?.validationResult && err.validationResult.ok === false) {
          return err.validationResult;
        }
        throw err;
      }
      materializeIndex(this.root, this.stateDb, this.indexDb, { includeCorpus: false, host: this.host, runtimeDir: this.runtimeDir, now });
    }

    // Persist durable learning_receipts + learning_targets + corpus_progress + session_drafts in ONE atomic SQLite transaction!
    // Path B (§6.4 / T14): For pure no_change / insufficient_evidence / stage_draft, commit_id is NULL and ZERO snapshots/tx_journal rows are created.
    let persistedDrafts = [];
    let resolvedDraftIds = [];
    if (this.stateDb && requestId) {
      const persistRes = this._persistReceiptAndTargets({
        requestId,
        effReceiptId,
        effPayloadHash,
        runId,
        taskId,
        unitId,
        modelVersion,
        commitId: commitResult?.commitId ?? null,
        perTargetResults,
        writeSpace,
        stagedDraftPlans,
        draftResolutions,
        draftTtlHours: context.draftTtlHours ?? 720,
        now,
      });
      if (!persistRes.ok) {
        return persistRes;
      }
      persistedDrafts = persistRes.persistedDrafts ?? [];
      resolvedDraftIds = persistRes.resolvedDraftIds ?? [];
    }

    // Verify actually persisted review_cases in indexDb (never falsely report success if 0 rows persisted!)
    const createdReviews = [];
    if (preparedReviewEvents.length > 0 && this.indexDb) {
      const selRev = this.indexDb.prepare('SELECT review_id, id, flag_type, direction FROM review_cases WHERE review_id = ?');
      for (const revEv of preparedReviewEvents) {
        const persisted = selRev.get(revEv.reviewId);
        if (persisted) {
          createdReviews.push({
            reviewId: persisted.review_id,
            id: persisted.id,
            flagType: persisted.flag_type,
            direction: persisted.direction,
          });
        }
      }
    }
    const createdEscalations = [];
    if (preparedEscalationEvents.length > 0 && this.indexDb) {
      const selEsc = this.indexDb.prepare('SELECT review_id, id, escalation_kind, status, case_version FROM review_cases WHERE review_id = ?');
      for (const escEv of preparedEscalationEvents) {
        const persisted = selEsc.get(escEv.escalationId);
        if (persisted) {
          createdEscalations.push({
            escalationId: persisted.review_id,
            id: persisted.id,
            kind: persisted.escalation_kind,
            status: persisted.status,
            caseVersion: persisted.case_version,
          });
        }
      }
    }

    const recheckQueues = [];
    if (commitResult?.commitId && recheckTriggers.length > 0) {
      for (const rt of recheckTriggers) {
        const node = finalNodes.find((n) => n.id === rt.sourceId);
        recheckQueues.push(enqueueDownstreamRecheck(this.stateDb, this.indexDb, {
          originCommitId: commitResult.commitId,
          sourceId: rt.sourceId,
          prevVersion: rt.prevVersion,
          nextVersion: node?.version ?? null,
          affectedClaims: rt.affectedClaims,
          now,
        }));
      }
    }

    return {
      ok: true,
      requestId,
      receiptId: effReceiptId,
      payloadHash: effPayloadHash,
      snapshotId: commitResult?.snapshotId ?? null,
      commitId: commitResult?.commitId ?? null,
      results: perTargetResults,
      committed: [
        ...finalNodes.map((n) => ({
          id: n.id,
          version: n.version ?? null,
          action: n.action,
          publication: n.targetPublication,
          holdReasons: n.holdReasons,
        })),
        ...reinforcedNodes,
      ],
      cascadedDowngrades: cascaded,
      aliasResult: aliasResult ? { changedCount: aliasResult.changedCount ?? 0, aliasEpoch: aliasResult.aliasEpoch ?? null } : null,
      reviewCases: createdReviews,
      escalations: createdEscalations,
      stagedDrafts: persistedDrafts,
      resolvedDraftIds,
      advisories,
      recheckQueues,
      rejectedOps,
    };
  }

  // Rule 4 verification promotion check: requires cross-task independent (experiment|proof|primary-source) support distinct from original basis
  canPromoteVerification(entryId, claimId = '', claimVersion) {
    const basisKeys = new Set(
      this.indexDb
        .prepare('SELECT evidence_key FROM claim_evidence_links WHERE entry_id = ? AND (claim_id = ? OR claim_id = "")')
        .all(entryId, claimId)
        .map((r) => r.evidence_key),
    );
    const supportEvents = this.indexDb
      .prepare("SELECT * FROM observation_events WHERE id = ? AND claim_id = ? AND claim_version = ? AND is_leaf = 1 AND verdict = 'supports'")
      .all(entryId, claimId, claimVersion);

    const independentTasks = new Set();
    const independentKeys = new Set();
    for (const ev of supportEvents) {
      if (!INDEPENDENT_METHODS.has(ev.method)) continue;
      if (basisKeys.has(ev.evidence_key)) continue; // Same-source dedup!
      independentKeys.add(ev.evidence_key);
      if (ev.task_id) independentTasks.add(ev.task_id);
    }
    return {
      eligible: independentKeys.size >= 1 && independentTasks.size >= 1,
      independentEvidenceCount: independentKeys.size,
      independentTaskCount: independentTasks.size,
    };
  }
}
