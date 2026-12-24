import fs from 'node:fs';
import path from 'node:path';
import { resolveLayout } from '../../core/constants.mjs';
import { ensureDir, writeTextAtomic } from '../../core/fs-atomic.mjs';
import { normalizeClaims } from '../../domain/claims.mjs';
import { parseFrontmatterDocument, renderCanonicalMarkdown } from '../../domain/markdown.mjs';
import { computeEvidenceKey } from '../../domain/observations.mjs';
import { inferDefaultZone, normalizeSingleTrackMeta, slugifyId, validEntryId } from '../../domain/types.mjs';
import { normalizeLatexDelimiters, sanitizeCommitClaims } from './helpers.mjs';

const ALLOWED_PRE_ACTIONS = new Set(['create', 'revise', 'reinforce', 'discard']);

// Strict writeSpace isolation for prelearning (`pre:*` MUST NEVER mutate main, aliases, or ledger!)
// v0.16 §7.1.2 / G8: Allows create, revise, reinforce, discard INSIDE the same unsealed pre:<runId> sandbox.
export function commitPrelearningSandbox({
  root,
  stateDb,
  indexDb,
  host,
  runtimeDir,
  writeSpace,
  requestId,
  taskId,
  effReceiptId,
  effPayloadHash,
  operations,
  reviewFlags,
  escalations,
  deliveredRefs,
  lockedTargets,
  now,
}) {
  if (reviewFlags.length > 0 || escalations.length > 0) {
    return {
      ok: false,
      code: 'PRELEARNING_WRITE_SCOPE_VIOLATION',
      expectedFields: ['review_flags', 'escalations'],
      message: `预学习空间 (${writeSpace}) 禁止向主库写入 review_flags 或 escalations。`,
    };
  }
  const preRunId = writeSpace.startsWith('pre:') ? writeSpace.slice(4) : writeSpace;
  if (stateDb) {
    try {
      const runRow = stateDb.prepare('SELECT status, sealed_at FROM preknowledge_runs WHERE run_id = ?').get(preRunId);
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
  const layout = resolveLayout(root, { host, runtimeDir });
  const spaceDir = path.join(layout.preknowledgeDir, safeSpaceDir);

  // Validate ALL ops first before writing anything (whole-batch rejection!)
  const prePlans = [];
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
    const insPreEntry = indexDb?.prepare(`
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
    const insPreClaim = indexDb?.prepare(`
      INSERT OR REPLACE INTO entry_claims (
        space, entry_id, entry_version, claim_id, claim_version, claim_kind, statement,
        subject, metric, result, unit, valid_from, valid_to,
        conditions_json, parameters_json, evidence_refs_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (const plan of prePlans) {
      if (plan.action === 'discard') {
        try { fs.rmSync(plan.targetFile, { force: true }); } catch {}
        if (indexDb) {
          indexDb.prepare("DELETE FROM entries WHERE space = ? AND id = ? AND publication = 'preknowledge'").run(writeSpace, plan.id);
          indexDb.prepare('DELETE FROM entry_claims WHERE space = ? AND entry_id = ?').run(writeSpace, plan.id);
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
      if (indexDb && (plan.action === 'revise' || plan.action === 'reinforce')) {
        indexDb.prepare("DELETE FROM entries WHERE space = ? AND id = ? AND publication = 'preknowledge'").run(writeSpace, plan.id);
        indexDb.prepare('DELETE FROM entry_claims WHERE space = ? AND entry_id = ?').run(writeSpace, plan.id);
      }
      writeTextAtomic(plan.targetFile, plan.rendered.content, { allowInPlaceFallback: true });
      const relPath = path.relative(root, plan.targetFile).replace(/\\/g, '/');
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
