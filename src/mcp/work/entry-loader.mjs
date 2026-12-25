import fs from 'node:fs';
import path from 'node:path';
import { statSafe } from '../../core/fs-atomic.mjs';
import { parseFrontmatterDocument } from '../../domain/markdown.mjs';
import { readImmutableArchiveBlob } from '../../domain/snapshot-committer.mjs';

export const PENDING_SESSION_OPS = Symbol('ym.pendingSessionOps');

export function parseJson(val, fallback) {
  if (val == null) return fallback;
  if (typeof val !== 'string') return val;
  try { return JSON.parse(val); } catch { return fallback; }
}

export function formatEntryState(entry, restr, paramEval = null) {
  const paramBlocks = Boolean(paramEval?.paramBlocksApply);
  const candidateBlocked = entry.publication === 'candidate';
  return {
    publication: entry.publication,
    verification: entry.verification,
    lifecycle: entry.lifecycle,
    useState: restr.useState,
    canApply: !candidateBlocked && Boolean(restr.canApply) && !paramBlocks,
    restrictions: restr.restrictions,
    claimRestrictions: restr.claimRestrictions,
  };
}

export function readCorpusRecordById(root, indexDb, corpusId) {
  const row = indexDb.prepare('SELECT * FROM corpus_records WHERE corpus_id = ?').get(corpusId);
  if (!row) return null;
  const fullPath = path.join(root, row.part_rel_path);
  if (!statSafe(fullPath)?.isFile()) return null;
  const fd = fs.openSync(fullPath, 'r');
  try {
    const buf = Buffer.alloc(row.byte_length);
    fs.readSync(fd, buf, 0, row.byte_length, row.byte_offset);
    return { row, record: JSON.parse(buf.toString('utf8').trim()) };
  } finally {
    fs.closeSync(fd);
  }
}

export function resolveTargetLocator(indexDb, session, taskId, target, overlay) {
  if (!target || typeof target !== 'object') throw new Error('Missing target locator.');
  if (target.ref) {
    const resolved = session?.resolveRef(taskId, target.ref);
    if (!resolved) {
      const looksLikePermanentId = !/^(?:U\d+_)?[MCF]\d+$/.test(String(target.ref));
      const hint = looksLikePermanentId
        ? ` 'ref' 仅接受本会话返回的短引用（M#/C#/F#）；按永久条目 ID 读取请改传 { space: "main", id: "${target.ref}" }。`
        : '';
      throw new Error(`Unknown short ref '${target.ref}' in task '${taskId}'.${hint}`);
    }
    return resolved;
  }
  const space = target.space || 'main';
  const id = target.id === '@core' ? 'core' : target.id;
  if (!id) throw new Error('Locator requires either ref or id.');
  if (space === 'main' && !target.version) {
    const hasOvPub = overlay?.overriddenEntries?.has(`published:${id}`);
    const ovPub = hasOvPub ? overlay.overriddenEntries.get(`published:${id}`) : undefined;
    if (ovPub) return { space, id, version: ovPub.version, shortRef: null };
    const hasOvCand = overlay?.overriddenEntries?.has(`candidate:${id}`);
    const ovCand = hasOvCand ? overlay.overriddenEntries.get(`candidate:${id}`) : undefined;
    if (hasOvPub && ovPub === null) {
      if (ovCand) return { space, id, version: ovCand.version, shortRef: null };
      if (!hasOvCand) {
        const candRow = indexDb
          .prepare("SELECT version FROM entries WHERE space = 'main' AND id = ? AND publication = 'candidate' AND lifecycle = 'active' LIMIT 1")
          .get(id);
        if (candRow) return { space, id, version: candRow.version, shortRef: null };
      }
      return { space, id, version: null, shortRef: null };
    }
    const row = indexDb
      .prepare("SELECT version FROM entries WHERE space = 'main' AND id = ? AND lifecycle = 'active' ORDER BY publication = 'published' DESC LIMIT 1")
      .get(id);
    if (row) {
      if (hasOvCand && ovCand === null && row.version) {
        const pubCheck = indexDb
          .prepare("SELECT version FROM entries WHERE space = 'main' AND id = ? AND publication = 'published' AND lifecycle = 'active' LIMIT 1")
          .get(id);
        return { space, id, version: pubCheck?.version ?? null, shortRef: null };
      }
      return { space, id, version: row.version, shortRef: null };
    }
    if (ovCand) return { space, id, version: ovCand.version, shortRef: null };
  }
  if (space === 'corpus' && !target.version) {
    const row = indexDb.prepare('SELECT content_hash FROM corpus_records WHERE corpus_id = ?').get(id);
    if (row) return { space, id, version: row.content_hash, shortRef: null };
  }
  return { space, id, version: target.version ?? null, shortRef: null };
}

export function loadEntryWithClaims(root, indexDb, overlay, space, id, version) {
  // Check Read-Bracket overlay first (distinguishing explicit deletion null from absent!)
  let deletedPublished = false;
  let deletedCandidate = false;
  for (const pub of ['published', 'candidate']) {
    const key = `${pub}:${id}`;
    if (overlay?.overriddenEntries?.has(key)) {
      const ov = overlay.overriddenEntries.get(key);
      if (ov === null) {
        if (pub === 'published') deletedPublished = true;
        else deletedCandidate = true;
        continue;
      }
      if (ov && (!version || ov.version === version)) {
        return { entry: ov, claims: ov.claims ?? [] };
      }
    }
  }
  const row = version
    ? indexDb.prepare('SELECT * FROM entries WHERE space = ? AND id = ? AND version = ?').get(space, id, version)
    : indexDb.prepare("SELECT * FROM entries WHERE space = ? AND id = ? AND lifecycle = 'active' ORDER BY publication = 'published' DESC LIMIT 1").get(space, id);
  if (row) {
    if (!version && ((row.publication === 'published' && deletedPublished) || (row.publication === 'candidate' && deletedCandidate))) {
      return null;
    }
    const claims = indexDb
      .prepare('SELECT * FROM entry_claims WHERE space = ? AND entry_id = ? AND entry_version = ?')
      .all(row.space, row.id, row.version)
      .map((c) => ({
        claimId: c.claim_id,
        claimVersion: c.claim_version,
        claimKind: c.claim_kind ?? null,
        subject: c.subject ?? null,
        metric: c.metric ?? null,
        result: c.result ?? null,
        unit: c.unit ?? null,
        validFrom: c.valid_from ?? null,
        validTo: c.valid_to ?? null,
        statement: c.statement,
        conditions: parseJson(c.conditions_json, {}),
        parameters: parseJson(c.parameters_json, {}),
        evidenceRefs: parseJson(c.evidence_refs_json, []),
      }));
    return {
      entry: {
        space: row.space,
        id: row.id,
        version: row.version,
        publication: row.publication,
        form: row.form,
        memType: row.mem_type,
        cognitionKind: row.cognition_kind,
        knowledgeKind: row.knowledge_kind,
        ruleKind: row.rule_kind,
        strength: row.strength,
        principleScope: row.principle_scope,
        verification: row.verification,
        lifecycle: row.lifecycle,
        title: row.title,
        purpose: row.purpose,
        body: row.body,
        tags: parseJson(row.tags_json, []),
        aliases: parseJson(row.aliases_json, []),
        applicability: parseJson(row.applicability_json, []),
        parameters: parseJson(row.parameters_json, {}),
        projectIds: parseJson(row.project_ids_json, []),
        memberships: parseJson(row.memberships_json, []),
        basis: parseJson(row.basis_json, []),
        provenance: parseJson(row.provenance_json, {}),
        skillManifest: parseJson(row.skill_manifest_json, null),
        eventAt: row.event_at,
        outcome: row.outcome,
        zone: row.zone ?? null,
        track: row.track ?? null,
        projectStatus: row.project_status ?? null,
        timelineModule: row.timeline_module ?? null,
        ideaStatus: row.idea_status ?? null,
        privacy: row.privacy ?? 'private',
        currentStage: row.current_stage ?? null,
        nextStep: row.next_step ?? null,
        userMaintained: Boolean(row.user_maintained),
        selfKind: row.self_kind ?? null,
        craftKind: row.craft_kind ?? null,
        openQuestions: parseJson(row.open_questions_json, []),
        falsifiedReason: row.falsified_reason ?? null,
        historical: Boolean(row.historical),
        relPath: row.rel_path,
      },
      claims,
    };
  }
  // Historical archive fallback when exact version requested
  if (version) {
    const blob = readImmutableArchiveBlob(root, id, version);
    if (blob !== null) {
      let parsed = null;
      try {
        parsed = parseFrontmatterDocument(blob, { id });
      } catch {}
      const meta = parsed?.meta ?? {};
      return {
        entry: {
          space,
          id,
          version,
          publication: 'archived',
          form: meta.form ?? 'memory',
          memType: meta.type ?? meta.memType ?? 'knowledge',
          cognitionKind: meta.cognitionKind ?? null,
          knowledgeKind: meta.knowledgeKind ?? null,
          zone: meta.zone ?? null,
          privacy: meta.privacy ?? 'private',
          verification: 'unknown',
          lifecycle: 'archived',
          title: meta.title ?? id,
          purpose: meta.purpose ?? '',
          body: parsed ? parsed.body : blob,
          tags: meta.tags ?? [],
          aliases: meta.aliases ?? [],
          memberships: meta.memberships ?? [],
          basis: meta.basis ?? [],
          provenance: meta.provenance ?? {},
        },
        claims: parsed?.claims ?? [],
      };
    }
  }
  return null;
}
