import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { estimateTokens, sha256Canonical, sliceCodePoints } from '../core/constants.mjs';
import { assertProfileDataAccess, classifyLocalPrivacyFloor, computeDataAccessHash, isEntryAuthorizedForProfile, normalizeProfileDataAccess } from '../core/data-access.mjs';
import { statSafe } from '../core/fs-atomic.mjs';
import { buildLearnerToolSchemas } from '../contracts/schemas.mjs';
import { EXPERIENCE_OUTCOMES, RELATION_SPECS, RELATION_TYPES } from '../domain/types.mjs';
import { WorkHandlers } from '../mcp/work-handlers.mjs';
import { ProviderError, resolveStageModelConfig } from './providers.mjs';
import {
  buildSessionModelKey,
  evaluateSessionCachePreRollover,
  stripPriorTurnReasoningContent,
} from './session-pec.mjs';
import { buildFrozenLearnerPrefix, buildLearnerSystemPrompt, buildLearnerUnitUserPrompt, hasCurrentLearnerPrefixVersion } from './learner-prompts.mjs';
import {
  buildDomainKnowledgeOutline,
  buildHistoricalThreePerspectives,
  buildProjectTimelineOutline,
  buildProjectTimelineSummary,
  buildTemporalContext,
} from './learning-unit.mjs';

const VALID_OUTCOMES = new Set(['contributed', 'no_change', 'insufficient_evidence']);
const VALID_ACTIONS = new Set(['create', 'revise', 'patch_revise', 'reinforce', 'discard', 'alias_backfill', 'stage_draft']);
const VALID_PATCH_OPS = new Set(['append_section', 'insert_under_heading', 'replace_section', 'delete_section', 'replace_lead']);
const BARE_SHORT_REF_RE = /^(?:U\d+_)?[MCFNP]\d+$/;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

// String-literal-aware repair for LaTeX backslashes & trailing commas in LLM tool-call JSON arguments.
// Runs ONLY after strict JSON.parse fails; rethrows original error if still invalid.
function sanitizeMalformedToolJson(raw) {
  const s = String(raw ?? '');
  let out = '';
  let inString = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (!inString) {
      if (ch === '"') {
        inString = true;
        out += ch;
        continue;
      }
      if (ch === ',') {
        let j = i + 1;
        while (j < s.length && (s[j] === ' ' || s[j] === '\t' || s[j] === '\n' || s[j] === '\r')) j++;
        if (s[j] === '}' || s[j] === ']') continue; // Strip trailing comma outside strings
      }
      out += ch;
      continue;
    }

    if (ch === '"') {
      inString = false;
      out += ch;
      continue;
    }
    if (ch === '\\') {
      const next = s[i + 1];
      if (next === undefined) {
        out += '\\\\';
        continue;
      }
      if ('"\\/bfnrt'.includes(next)) {
        out += '\\' + next;
        i++;
        continue;
      }
      if (next === 'u' && /^[0-9a-fA-F]{4}$/.test(s.slice(i + 2, i + 6))) {
        out += s.slice(i, i + 6);
        i += 5;
        continue;
      }
      // Escape invalid backslash (e.g. \alpha, \mathbf, \_, \%, \left, invalid \u)
      out += '\\\\';
      continue;
    }
    out += ch;
  }
  return out;
}

export function parseToolArgumentsJson(rawArgs) {
  if (rawArgs && typeof rawArgs === 'object') return rawArgs;
  const text = String(rawArgs ?? '') || '{}';
  try {
    return JSON.parse(text);
  } catch (origErr) {
    if (!(origErr instanceof SyntaxError)) throw origErr;
    const repaired = sanitizeMalformedToolJson(text);
    try {
      return JSON.parse(repaired);
    } catch {
      throw origErr;
    }
  }
}

export function normalizeSubmissionBeforeValidation(submission, { lockedTargets = [], mode = 'formal_learning' } = {}) {
  if (!submission || typeof submission !== 'object' || Array.isArray(submission)) return submission;
  const targetByRef = new Map((lockedTargets ?? []).map((t) => [t.ref, t]));
  const allDates = (lockedTargets ?? [])
    .map((t) => (typeof t?.occurredAt === 'string' && ISO_DATE_RE.test(t.occurredAt.trim()) ? t.occurredAt.trim() : null))
    .filter(Boolean)
    .sort();
  const fallbackAnyDate = allDates.at(-1) ?? null;

  const out = { ...submission };
  if (mode === 'prelearning' && out.review_flags === undefined && out.escalations === undefined) {
    out.review_flags = [];
    out.escalations = [];
  }
  if (Array.isArray(out.operations)) {
    out.operations = out.operations.map((op) => {
      if (!op || typeof op !== 'object') return op;
      if (op.action === 'create' && op.type === 'experience') {
        const nextOp = { ...op };
        if (!nextOp.eventAt || !String(nextOp.eventAt).trim()) {
          const citedDates = (Array.isArray(nextOp.sourceIds) ? nextOp.sourceIds : [])
            .map((sr) => targetByRef.get(sr)?.occurredAt)
            .filter((d) => typeof d === 'string' && ISO_DATE_RE.test(d.trim()))
            .map((d) => d.trim())
            .sort();
          const chosen = citedDates.at(-1) ?? fallbackAnyDate;
          if (chosen) nextOp.eventAt = chosen;
        }
        if (!nextOp.outcome || !EXPERIENCE_OUTCOMES.includes(nextOp.outcome)) {
          nextOp.outcome = 'unknown';
        }
        return nextOp;
      }
      return op;
    });
  }
  return out;
}

// Pre-commit structural validator returning actionable field-level error diagnostics (Eval §3.1 & §4 P2-4)
export function validateLearnerSubmission(submission, { lockedTargets = [], deliveredRefs = new Map() } = {}) {
  if (!submission || typeof submission !== 'object' || Array.isArray(submission)) {
    return {
      ok: false,
      code: 'INVALID_SUBMISSION_ROOT',
      expectedFields: ['target_results', 'operations', 'review_flags'],
      message: 'submit_learning_result 参数必须是包含 target_results、operations、review_flags 的 JSON 对象。',
    };
  }
  if (!Array.isArray(submission.target_results)) {
    return {
      ok: false,
      code: 'MISSING_TARGET_RESULTS',
      expectedFields: ['target_results'],
      message: '缺少 target_results 数组；必须为每个锁定目标提供 {"ref":"C#","outcome":"contributed|no_change|insufficient_evidence"}。',
    };
  }
  if (!Array.isArray(submission.operations)) {
    return {
      ok: false,
      code: 'INVALID_OPERATIONS',
      expectedFields: ['operations'],
      message: '缺少 operations 数组（无记忆变更时传空数组 []）。',
    };
  }
  if (submission.review_flags !== undefined && !Array.isArray(submission.review_flags)) {
    return {
      ok: false,
      code: 'INVALID_REVIEW_FLAGS',
      expectedFields: ['review_flags'],
      message: 'review_flags 必须是数组（无审查标记时传空数组 []）。',
    };
  }
  if (submission.escalations !== undefined && !Array.isArray(submission.escalations)) {
    return {
      ok: false,
      code: 'INVALID_ESCALATIONS',
      expectedFields: ['escalations'],
      message: 'escalations 必须是数组（无移交事项时传空数组 []）。',
    };
  }
  if (submission.review_flags === undefined && submission.escalations === undefined) {
    return {
      ok: false,
      code: 'INVALID_REVIEW_FLAGS',
      expectedFields: ['escalations', 'review_flags'],
      message: '缺少 escalations 或 review_flags 数组（无移交时传空数组 []）。',
    };
  }

  const seenTargetRefs = new Set();
  const lockedRefSet = new Set(lockedTargets.map((t) => t.ref));
  const outcomeByRef = new Map();
  for (let i = 0; i < submission.target_results.length; i++) {
    const tr = submission.target_results[i];
    if (!tr || typeof tr.ref !== 'string' || !VALID_OUTCOMES.has(tr.outcome)) {
      return {
        ok: false,
        code: 'INVALID_TARGET_RESULT',
        index: i,
        expectedFields: ['target_results[].ref', 'target_results[].outcome'],
        message: `target_results[${i}] 格式无效：ref 须为锁定目标短引用（如 "C1"），outcome 须为 contributed | no_change | insufficient_evidence。`,
      };
    }
    if (seenTargetRefs.has(tr.ref)) {
      return {
        ok: false,
        code: 'DUPLICATE_TARGET_RESULT',
        index: i,
        expectedFields: ['target_results'],
        message: `target_results 中重复出现目标 "${tr.ref}"；每个锁定目标必须且只能提交一条结果。`,
      };
    }
    if (lockedRefSet.size > 0 && !lockedRefSet.has(tr.ref)) {
      return {
        ok: false,
        code: 'UNKNOWN_TARGET_RESULT',
        index: i,
        expectedFields: ['target_results'],
        message: `target_results[${i}].ref="${tr.ref}" 不在锁定目标集合 [${[...lockedRefSet].join(', ')}] 中。`,
      };
    }
    seenTargetRefs.add(tr.ref);
    outcomeByRef.set(tr.ref, tr.outcome);
  }
  if (lockedRefSet.size > 0) {
    const missingLocked = [...lockedRefSet].filter((r) => !seenTargetRefs.has(r));
    if (missingLocked.length > 0) {
      return {
        ok: false,
        code: 'MISSING_TARGET_RESULTS',
        missingTargets: missingLocked,
        expectedFields: ['target_results'],
        message: `target_results 缺少锁定目标 [${missingLocked.join(', ')}]，严禁漏答或自动补齐。`,
      };
    }
  }

  for (let i = 0; i < submission.operations.length; i++) {
    const op = submission.operations[i];
    if (!op || !VALID_ACTIONS.has(op.action)) {
      return {
        ok: false,
        code: 'INVALID_OPERATION_ACTION',
        index: i,
        expectedFields: ['action'],
        message: `operations[${i}] 缺少合法 action（允许：create | revise | patch_revise | reinforce | discard | alias_backfill | stage_draft）。`,
      };
    }

    if (op.sourceIds !== undefined) {
      if (!Array.isArray(op.sourceIds)) {
        return {
          ok: false,
          code: 'INVALID_SOURCE_IDS',
          index: i,
          expectedFields: ['sourceIds'],
          message: `operations[${i}].sourceIds 必须是短引用字符串数组（如 ["C1"]）。`,
        };
      }
      for (const sRef of op.sourceIds) {
        if (typeof sRef !== 'string' || sRef.includes('/')) {
          return {
            ok: false,
            code: 'INVALID_SOURCE_REF_FORMAT',
            index: i,
            expectedFields: ['sourceIds'],
            message: `operations[${i}].sourceIds 包含非法引用 "${sRef}"：必须填写裸短引用（如 "C1" 或 "F1"），严禁附带 "/message:..." 后缀。`,
          };
        }
      }
    }

    if (typeof op.authorityRef === 'string' && op.authorityRef.trim()) {
      const aRef = op.authorityRef.trim();
      if (aRef.includes('/') || !BARE_SHORT_REF_RE.test(aRef)) {
        return {
          ok: false,
          code: 'AUTHORITY_REF_NOT_IN_SOURCES',
          index: i,
          expectedFields: ['authorityRef', 'sourceIds'],
          message: `operations[${i}].authorityRef="${aRef}" 格式无效：必须是 sourceIds 中的裸短引用（如 "C1"），严禁附带 "/message:..." 后缀。`,
        };
      }
      if (Array.isArray(op.sourceIds) && op.sourceIds.length > 0 && !op.sourceIds.includes(aRef)) {
        return {
          ok: false,
          code: 'AUTHORITY_REF_NOT_IN_SOURCES',
          index: i,
          expectedFields: ['authorityRef', 'sourceIds'],
          message: `operations[${i}].authorityRef="${aRef}" 不在 sourceIds=[${op.sourceIds.join(', ')}] 中。请确保 authorityRef 与 sourceIds 中的裸短引用一致。`,
        };
      }
    }

    if (op.claims !== undefined) {
      if (!Array.isArray(op.claims)) {
        return {
          ok: false,
          code: 'INVALID_CLAIMS',
          index: i,
          expectedFields: ['claims'],
          message: `operations[${i}].claims 必须是对象数组。`,
        };
      }
      for (let cIdx = 0; cIdx < op.claims.length; cIdx++) {
        const cl = op.claims[cIdx];
        if (!cl || typeof cl !== 'object' || !String(cl.statement ?? '').trim()) {
          return {
            ok: false,
            code: 'MISSING_CLAIM_STATEMENT',
            index: i,
            claimIndex: cIdx,
            expectedFields: ['claims[].statement'],
            message: `operations[${i}].claims[${cIdx}] 缺少必填的非空 statement 字段（请勿仅填 subject/metric/result 而省略 statement）。`,
          };
        }
      }
    }

    if (op.action === 'create') {
      if (!op.title || !String(op.title).trim()) {
        return {
          ok: false,
          code: 'MISSING_TITLE',
          index: i,
          expectedFields: ['title'],
          message: `operations[${i}] (create) 缺少 title（请提供 <=32 字的精简标题）。`,
        };
      }
      const isNavCognition = op.form === 'cognition' && op.content === null;
      if (!isNavCognition && (!op.content || !String(op.content).trim())) {
        return {
          ok: false,
          code: 'MISSING_CONTENT',
          index: i,
          expectedFields: ['content'],
          message: `operations[${i}] (create) 缺少完整 Markdown 正文 content。`,
        };
      }
      if (!Array.isArray(op.sourceIds) || op.sourceIds.length === 0) {
        return {
          ok: false,
          code: 'MISSING_SOURCE_IDS',
          index: i,
          expectedFields: ['sourceIds'],
          message: `operations[${i}] (create) 缺少 sourceIds（须包含至少一个已读锁定目标裸短引用，如 ["${[...lockedRefSet][0] || 'C1'}"]）。`,
        };
      }
      if (op.type === 'experience' && (!op.eventAt || !EXPERIENCE_OUTCOMES.includes(op.outcome))) {
        return {
          ok: false,
          code: 'EXPERIENCE_MISSING_FIELDS',
          index: i,
          expectedFields: ['eventAt', 'outcome'],
          message: `operations[${i}] (type="experience") 必须填写 eventAt（日期字符串）与 outcome（success|failure|partial|unknown）。`,
        };
      }
    }

    if (op.action === 'revise') {
      if (!op.targetRef && !op.id) {
        return {
          ok: false,
          code: 'MISSING_TARGET_REF',
          index: i,
          expectedFields: ['targetRef'],
          message: `operations[${i}] (revise) 缺少 targetRef（已有条目的 M# 短引用）。`,
        };
      }
      if (op.targetRef && !deliveredRefs.has(op.targetRef)) {
        return {
          ok: false,
          code: 'UNKNOWN_TARGET_REF',
          index: i,
          expectedFields: ['targetRef'],
          message: `operations[${i}].targetRef="${op.targetRef}" 未在本会话绑定；请先通过 memory_read / memory_search 获取该条目的 M# 短引用。`,
        };
      }
      const touchesProjectDynSurface =
        (op.currentStage !== undefined || op.openQuestions !== undefined || op.nextStep !== undefined) &&
        op.title === undefined &&
        op.purpose === undefined &&
        op.projectStatus === undefined &&
        op.claims === undefined &&
        op.relations === undefined;
      const contentMissing = op.content === undefined || op.content === null || !String(op.content).trim();
      if (contentMissing && !touchesProjectDynSurface) {
        return {
          ok: false,
          code: 'MISSING_CONTENT',
          index: i,
          expectedFields: ['content'],
          message: `operations[${i}] (revise) 缺少完整修订后的 Markdown 正文 content（如仅追加/局部修补，请改用 patch_revise）。`,
        };
      }
    }

    if (op.action === 'patch_revise') {
      if (!op.targetRef && !op.id) {
        return {
          ok: false,
          code: 'MISSING_TARGET_REF',
          index: i,
          expectedFields: ['targetRef'],
          message: `operations[${i}] (patch_revise) 缺少 targetRef（已有条目的 M# 短引用）。`,
        };
      }
      if (op.targetRef && !deliveredRefs.has(op.targetRef)) {
        return {
          ok: false,
          code: 'UNKNOWN_TARGET_REF',
          index: i,
          expectedFields: ['targetRef'],
          message: `operations[${i}].targetRef="${op.targetRef}" 未在本会话绑定；请先通过 memory_read / memory_search 获取该条目的 M# 短引用。`,
        };
      }
      if (!Array.isArray(op.patchOps) || op.patchOps.length === 0) {
        return {
          ok: false,
          code: 'INVALID_PATCH_OPS',
          index: i,
          expectedFields: ['patchOps'],
          message: `operations[${i}] (patch_revise) 必须提供非空 patchOps 数组。`,
        };
      }
      for (let pIdx = 0; pIdx < op.patchOps.length; pIdx++) {
        const po = op.patchOps[pIdx];
        if (!po || typeof po !== 'object' || !VALID_PATCH_OPS.has(po.op)) {
          return {
            ok: false,
            code: 'INVALID_PATCH_OP',
            index: i,
            expectedFields: ['patchOps[].op'],
            message: `operations[${i}].patchOps[${pIdx}].op 无效（允许：append_section | insert_under_heading | replace_section | delete_section | replace_lead）。`,
          };
        }
        if (po.op !== 'replace_lead' && (!po.heading || !String(po.heading).trim())) {
          return {
            ok: false,
            code: 'MISSING_PATCH_HEADING',
            index: i,
            expectedFields: ['patchOps[].heading'],
            message: `operations[${i}].patchOps[${pIdx}] 缺少目标二级标题 heading。`,
          };
        }
        if (po.op !== 'delete_section' && (!po.body || !String(po.body).trim())) {
          return {
            ok: false,
            code: 'MISSING_PATCH_BODY',
            index: i,
            expectedFields: ['patchOps[].body'],
            message: `operations[${i}].patchOps[${pIdx}] (${po.op}) 缺少非空 body（字段名固定为 body，勿写成 content）。`,
          };
        }
        if (po.op === 'delete_section' && (po.confirmDelete !== true || !String(po.reason ?? '').trim())) {
          return {
            ok: false,
            code: 'PATCH_DELETE_UNCONFIRMED',
            index: i,
            expectedFields: ['patchOps[].confirmDelete', 'patchOps[].reason'],
            message: `operations[${i}].patchOps[${pIdx}] (delete_section) 必须显式传 confirmDelete: true 并填写 reason。`,
          };
        }
      }
    }

    if (op.action === 'stage_draft') {
      if (!op.title || !String(op.title).trim()) {
        return {
          ok: false,
          code: 'MISSING_TITLE',
          index: i,
          expectedFields: ['title'],
          message: `operations[${i}] (stage_draft) 缺少 title。`,
        };
      }
      const draftSummary = String(op.summary ?? op.content ?? '').trim();
      if (!draftSummary) {
        return {
          ok: false,
          code: 'MISSING_DRAFT_SUMMARY',
          index: i,
          expectedFields: ['summary', 'content'],
          message: `operations[${i}] (stage_draft) 缺少 summary 或 content。`,
        };
      }
      if (!Array.isArray(op.sourceIds) || op.sourceIds.length === 0) {
        return {
          ok: false,
          code: 'MISSING_SOURCE_IDS',
          index: i,
          expectedFields: ['sourceIds'],
          message: `operations[${i}] (stage_draft) 缺少 sourceIds。`,
        };
      }
    }

    if (op.action === 'reinforce') {
      if (!op.targetRef && !op.id) {
        return {
          ok: false,
          code: 'MISSING_TARGET_REF',
          index: i,
          expectedFields: ['targetRef'],
          message: `operations[${i}] (reinforce) 缺少 targetRef（已有条目的 M# 短引用）。`,
        };
      }
      const evText = String(op.evidence ?? op.reason ?? '').trim();
      if (!evText || !Array.isArray(op.sourceIds) || op.sourceIds.length === 0) {
        return {
          ok: false,
          code: 'MISSING_REINFORCE_EVIDENCE',
          index: i,
          expectedFields: ['evidence', 'sourceIds'],
          message: `operations[${i}] (reinforce) 必须填写 evidence（说明新增独立支持证据，也可填 reason）与 sourceIds（已读短引用如 ["C1"]）。`,
        };
      }
    }

    if (op.action === 'alias_backfill') {
      const phrases = [...(op.searchAliases ?? []), ...(op.aliases ?? [])].filter((s) => typeof s === 'string' && s.trim());
      if ((!op.targetRef && !op.id) || phrases.length === 0) {
        return {
          ok: false,
          code: 'INVALID_ALIAS_BACKFILL',
          index: i,
          expectedFields: ['targetRef', 'searchAliases'],
          message: `operations[${i}] (alias_backfill) 必须提供 targetRef（或 id）以及非空 searchAliases 数组。`,
        };
      }
    }

    if (Array.isArray(op.relations)) {
      for (let rIdx = 0; rIdx < op.relations.length; rIdx++) {
        const rel = op.relations[rIdx];
        if (!rel || !RELATION_TYPES.includes(rel.type)) {
          return {
            ok: false,
            code: 'INVALID_RELATION_TYPE',
            index: i,
            expectedFields: ['relations[].type'],
            message: `operations[${i}].relations[${rIdx}] 关系类型 "${rel?.type}" 无效（允许：${RELATION_TYPES.join('|')}）。`,
          };
        }
        if (!rel.target && !rel.targetRef && !rel.targetId) {
          return {
            ok: false,
            code: 'MISSING_RELATION_TARGET',
            index: i,
            expectedFields: ['relations[].target'],
            message: `operations[${i}].relations[${rIdx}] 缺少目标：请用 target 填永久 ID 或 targetRef 填 M#/N#（勿省略）。`,
          };
        }
        if (RELATION_SPECS[rel.type]?.requiresReason && !String(rel.reason ?? '').trim()) {
          return {
            ok: false,
            code: 'MISSING_RELATION_REASON',
            index: i,
            expectedFields: ['relations[].reason'],
            message: `operations[${i}].relations[${rIdx}] 关系 "${rel.type}" 必须提供 reason 说明。`,
          };
        }
      }
    }
  }

  // Enforce strict consistency between target_results and operations / review_flags / escalations (P1 #1 + Audit #4)
  const reviewFlags = Array.isArray(submission.review_flags) ? submission.review_flags : [];
  const escalations = Array.isArray(submission.escalations) ? submission.escalations : [];
  const citedSources = new Set();
  for (let i = 0; i < submission.operations.length; i++) {
    const op = submission.operations[i];
    for (const sRef of op.sourceIds ?? []) {
      citedSources.add(sRef);
      const outcome = outcomeByRef.get(sRef);
      if (outcome && outcome !== 'contributed') {
        return {
          ok: false,
          code: 'INVALID_NO_CHANGE_SOURCE',
          index: i,
          expectedFields: ['target_results', 'operations'],
          message: `operations[${i}] 引用了标记为 "${outcome}" 的锁定目标 "${sRef}"；no_change 或 insufficient_evidence 不得作为知识写入/增强来源。`,
        };
      }
    }
  }
  for (const rf of reviewFlags) {
    for (const sRef of rf?.sourceIds ?? []) {
      citedSources.add(sRef);
    }
  }
  for (let i = 0; i < escalations.length; i++) {
    const esc = escalations[i];
    if (!esc || typeof esc !== 'object' || !Array.isArray(esc.sourceIds) || esc.sourceIds.length === 0) {
      return {
        ok: false,
        code: 'ESCALATION_MISSING_SOURCES',
        index: i,
        expectedFields: ['escalations[].sourceIds'],
        message: `escalations[${i}] 必须包含非空 sourceIds 裸短引用数组（如 ["C1"]）；空来源移交将被拒绝。`,
      };
    }
    for (const sRef of esc.sourceIds) {
      if (typeof sRef !== 'string' || !sRef.trim() || sRef.includes('/')) {
        return {
          ok: false,
          code: 'INVALID_SOURCE_REF_FORMAT',
          index: i,
          expectedFields: ['escalations[].sourceIds'],
          message: `escalations[${i}].sourceIds 包含非法引用 "${sRef}"：须为裸短引用（如 "C1"）。`,
        };
      }
      citedSources.add(sRef);
      const outcome = outcomeByRef.get(sRef);
      if (outcome && outcome !== 'contributed') {
        return {
          ok: false,
          code: 'INVALID_NO_CHANGE_SOURCE',
          index: i,
          expectedFields: ['target_results', 'escalations'],
          message: `escalations[${i}] 引用了标记为 "${outcome}" 的锁定目标 "${sRef}"；no_change 或 insufficient_evidence 不得作为移交来源。`,
        };
      }
    }
  }

  const contributedRefs = [...outcomeByRef.entries()].filter(([, o]) => o === 'contributed').map(([r]) => r);
  const nonContributedOnly = outcomeByRef.size > 0 && contributedRefs.length === 0;
  if (nonContributedOnly && (submission.operations.length > 0 || escalations.length > 0)) {
    return {
      ok: false,
      code: 'NO_CHANGE_WITH_OPERATIONS',
      expectedFields: ['target_results', 'operations'],
      message: '所有锁定目标均标记为 no_change / insufficient_evidence 时，禁止附带任何 operations 或 escalations。',
    };
  }
  if (contributedRefs.length > 0) {
    if (submission.operations.length === 0 && reviewFlags.length === 0 && escalations.length === 0) {
      return {
        ok: false,
        code: 'FALSE_CONTRIBUTION',
        expectedFields: ['target_results', 'operations', 'escalations'],
        message: `锁定目标 [${contributedRefs.join(', ')}] 标记为 contributed，但 operations、review_flags 与 escalations 均为空；无实际操作请改为 no_change 或 insufficient_evidence。`,
      };
    }
    const uncited = contributedRefs.filter((ref) => !citedSources.has(ref));
    // Allow operations without explicit sourceIds (e.g. discard/alias_backfill) ONLY when there is a single contributed target and operations exist
    const hasUnsourcedOp = submission.operations.some((op) => !Array.isArray(op.sourceIds) || op.sourceIds.length === 0);
    if (uncited.length > 0 && !(contributedRefs.length === 1 && hasUnsourcedOp)) {
      return {
        ok: false,
        code: 'FALSE_CONTRIBUTION',
        missingTargets: uncited,
        expectedFields: ['target_results', 'operations', 'escalations'],
        message: `锁定目标 [${uncited.join(', ')}] 标记为 contributed，但没有任何 operation、review_flag 或 escalation 在 sourceIds 中引用它。`,
      };
    }
  }

  return { ok: true };
}

function loadCorpusUserMessagesFromDisk(root, indexDb, corpusId) {
  const row = indexDb?.prepare('SELECT * FROM corpus_records WHERE corpus_id = ?').get(corpusId);
  if (!row) return [];
  const fullPath = path.join(root, row.part_rel_path);
  if (!statSafe(fullPath)?.isFile()) return [];
  const fd = fs.openSync(fullPath, 'r');
  try {
    const buf = Buffer.alloc(row.byte_length);
    fs.readSync(fd, buf, 0, row.byte_length, row.byte_offset);
    const rec = JSON.parse(buf.toString('utf8').trim());
    return (rec.messages ?? [])
      .filter((m) => m.role === 'user' && (m.kind === 'text' || !m.kind) && typeof m.content === 'string')
      .map((m) => ({ content: m.content, turnKind: row.turn_kind ?? 'dialogue' }));
  } catch {
    return [];
  } finally {
    fs.closeSync(fd);
  }
}

// v0.15 G1: Hydrate backing corpus text & userMessages whenever a prelearning fragment (`pre:*`) is read
function hydratePreknowledgeBackingEvidence(root, indexDb, unit, ref, space, id, version) {
  if (!String(space || '').startsWith('pre:') || !indexDb || !ref) return;
  try {
    const pRow = indexDb.prepare('SELECT basis_json FROM entries WHERE space = ? AND id = ? AND version = ? LIMIT 1')
      .get(space, id, version);
    const basisList = pRow?.basis_json ? JSON.parse(pRow.basis_json) : [];
    const extraTexts = [];
    const prevAll = unit.deliveredTexts.get(ref) ?? '';
    for (const b of basisList) {
      if (b?.space !== 'corpus' || !b?.id) continue;
      const uMsgs = loadCorpusUserMessagesFromDisk(root, indexDb, b.id);
      for (const um of uMsgs) {
        if (!unit.deliveredUserMessages.some((x) => x.ref === ref && x.text === um.content)) {
          unit.deliveredUserMessages.push({ ref, text: um.content, turnKind: um.turnKind });
        }
      }
      const cRow = indexDb.prepare('SELECT part_rel_path, byte_offset, byte_length FROM corpus_records WHERE corpus_id = ?').get(b.id);
      if (cRow && statSafe(path.join(root, cRow.part_rel_path))?.isFile()) {
        const fd = fs.openSync(path.join(root, cRow.part_rel_path), 'r');
        try {
          const buf = Buffer.alloc(cRow.byte_length);
          fs.readSync(fd, buf, 0, cRow.byte_length, cRow.byte_offset);
          const rec = JSON.parse(buf.toString('utf8').trim());
          const cText = (rec.messages ?? []).map((m) => `[${m.role}] ${m.content ?? ''}`).join('\n');
          if (cText && !prevAll.includes(cText) && !extraTexts.includes(cText)) {
            extraTexts.push(cText);
          }
        } finally {
          fs.closeSync(fd);
        }
      }
    }
    if (extraTexts.length > 0) {
      unit.deliveredTexts.set(ref, prevAll ? `${prevAll}\n${extraTexts.join('\n')}` : extraTexts.join('\n'));
    }
  } catch {}
}

function buildMaterialCheckItem({ id, text = '', privacy = null, sensitivity = null, tags = [], policy = null }) {
  return {
    id,
    privacyFloor: classifyLocalPrivacyFloor({
      text,
      privacy,
      sensitivity,
      tags,
      policy,
    }),
  };
}

function collectTargetAccessMaterials(unit, { policy = null } = {}) {
  const mats = [];
  for (const t of unit.boundTargets ?? []) {
    const winText = t.sessionWindow?.formattedView ?? '';
    const fullText = [t.text ?? '', winText].filter(Boolean).join('\n');
    mats.push(buildMaterialCheckItem({
      id: `${t.space}:${t.id}`,
      text: fullText,
      privacy: t.privacy ?? (t.space === 'corpus' ? null : 'private'),
      sensitivity: t.sensitivity ?? null,
      tags: t.tags ?? [],
      policy,
    }));
  }
  return mats;
}

function collectInitialOutboundMaterials(unit, { pecSummary = null, policy = null } = {}) {
  const mats = [...collectTargetAccessMaterials(unit, { policy })];
  for (const p of unit.peers ?? []) {
    mats.push(buildMaterialCheckItem({
      id: `peer:${p.id}`,
      text: `${p.title ?? ''}\n${p.purpose ?? ''}`,
      privacy: p.privacy ?? 'private',
      tags: p.tags ?? [],
      policy,
    }));
  }
  for (const pk of unit.preknowledgePacks ?? []) {
    mats.push(buildMaterialCheckItem({
      id: `pre:${pk.id}`,
      text: `${pk.title ?? ''}`,
      privacy: pk.privacy ?? 'private',
      policy,
    }));
  }
  if (pecSummary) {
    mats.push(buildMaterialCheckItem({
      id: 'pec_summary',
      text: JSON.stringify(pecSummary),
      privacy: 'framework',
      policy,
    }));
  }
  return mats;
}

function checkItemDataAccess(profile, item, { policy = null, recipient = 'learner' } = {}) {
  try {
    assertProfileDataAccess(profile, [item], { recipient, policy });
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err };
  }
}

function lookupEntryPrivacy(indexDb, id, space = 'main') {
  if (!indexDb || !id) return { privacy: 'private', tags: [] };
  try {
    const row = indexDb.prepare(
      "SELECT privacy, tags_json FROM entries WHERE space = ? AND id = ? AND lifecycle = 'active' ORDER BY publication = 'published' DESC LIMIT 1",
    ).get(space, id);
    if (!row) return { privacy: 'private', tags: [] };
    let tags = [];
    try { tags = JSON.parse(row.tags_json || '[]'); } catch {}
    return { privacy: row.privacy ?? 'private', tags: Array.isArray(tags) ? tags : [] };
  } catch {
    return { privacy: 'private', tags: [] };
  }
}

function filterCatalogByProfile(res, indexDb, profile, { policy = null, recipient = 'learner' } = {}) {
  if (!profile || !res || typeof res !== 'object') return res;
  const out = { ...res };
  for (const key of ['domains', 'projects', 'entries', 'items', 'recent', 'nodes', 'skills', 'rules']) {
    if (!Array.isArray(out[key])) continue;
    out[key] = out[key].filter((it) => {
      if (!it || typeof it !== 'object') return true;
      const meta = (it.privacy && Array.isArray(it.tags))
        ? { privacy: it.privacy, tags: it.tags }
        : (it.id ? lookupEntryPrivacy(indexDb, it.id, it.space || 'main') : { privacy: it.privacy ?? 'framework', tags: it.tags ?? [] });
      return isEntryAuthorizedForProfile(profile, {
        text: `${it.title ?? ''}\n${it.purpose ?? ''}\n${it.snippet ?? ''}`,
        privacy: meta.privacy,
        tags: meta.tags,
      }, { policy, recipient });
    });
  }
  return out;
}

// Execute a single read-only learner tool call with targetOnly enforcement, dataAccess screening & token budget cap
function executeLearnerReadTool({
  name,
  args,
  perCallBudget,
  unit,
  unitRunner,
  workHandlers,
  root,
  indexDb,
  profile = null,
  policy = null,
  recipient = 'learner',
  outboundMaterials = null,
}) {
  if (!unit.includeMemoryContext && (name === 'memory_catalog' || name === 'memory_search')) {
    return {
      ok: false,
      code: 'TARGET_ONLY_SCOPE_VIOLATION',
      message: '当前处于 targetOnly 隔离模式，禁止访问主记忆库目录或检索；仅允许 memory_read 读取本单元锁定目标。',
    };
  }

  const searchMaxTokens = Math.max(200, Math.min(Number(args?.maxTokens) || 3200, 4000));
  const catalogMaxTokens = Math.max(200, Math.min(Number(args?.maxTokens) || 2400, 3200));
  const readMaxTokens = Math.max(400, Math.min(Number(args?.maxTokens) || perCallBudget, Math.min(perCallBudget, 12000)));
  if (!unit.deliveredFullKeys) unit.deliveredFullKeys = new Set();

  if (name === 'memory_catalog') {
    const rawRes = workHandlers.handleCatalog({
      ...(args ?? {}),
      task: unit.unitTaskId,
      maxTokens: catalogMaxTokens,
    });
    const res = profile ? filterCatalogByProfile(rawRes, indexDb, profile, { policy, recipient }) : rawRes;
    if (profile && res && typeof res === 'object') {
      const catMat = buildMaterialCheckItem({
        id: 'memory_catalog',
        text: JSON.stringify(res),
        privacy: 'framework',
        policy,
      });
      const chk = checkItemDataAccess(profile, catMat, { policy, recipient });
      if (!chk.ok) {
        return {
          ok: false,
          code: 'DATA_ACCESS_NOT_AUTHORIZED',
          restrictedCategories: chk.error.restrictedCategories ?? [],
          message: '目录内容含未授权敏感材料，已阻止外发。',
        };
      }
      outboundMaterials?.push(catMat);
    }
    return res;
  }

  if (name === 'memory_search') {
    const boundedLimit = Math.max(1, Math.min(Number(args?.limit) || 8, 12));
    const res = workHandlers.handleSearch({
      ...(args ?? {}),
      limit: boundedLimit,
      task: unit.unitTaskId,
      maxTokens: searchMaxTokens,
      _searchProfile: 'learning',
    });
    if (unit.comparisonIncomplete) {
      unit.supplementarySearchDone = true;
    }
    if (profile && Array.isArray(res?.items)) {
      const allowedItems = [];
      let omittedUnauthorized = 0;
      for (const it of res.items) {
        const meta = (it.privacy && Array.isArray(it.tags))
          ? { privacy: it.privacy, tags: it.tags }
          : ((it.space ?? 'main') !== 'corpus' && it.id ? lookupEntryPrivacy(indexDb, it.id, it.space ?? 'main') : { privacy: it.privacy ?? null, tags: it.tags ?? [] });
        const itMat = buildMaterialCheckItem({
          id: `search:${it.space ?? 'main'}:${it.id}`,
          text: `${it.title ?? ''}\n${it.snippet ?? ''}`,
          privacy: meta.privacy,
          sensitivity: it.sensitivity ?? null,
          tags: meta.tags,
          policy,
        });
        const chk = checkItemDataAccess(profile, itMat, { policy, recipient });
        if (!chk.ok) {
          omittedUnauthorized++;
          continue;
        }
        outboundMaterials?.push(itMat);
        allowedItems.push(it);
      }
      return {
        ...res,
        items: allowedItems,
        ...(omittedUnauthorized > 0 ? { omittedUnauthorized } : {}),
      };
    }
    return res;
  }

  if (name === 'memory_read') {
    const reqItems = Array.isArray(args?.items) ? args.items : [];
    if (reqItems.length === 0) {
      return {
        ok: false,
        code: 'MISSING_READ_ITEMS',
        expectedFields: ['items'],
        message: 'memory_read 需要非空 items 数组，如 {"items":[{"target":{"ref":"C1"}}]}。',
      };
    }

    const boundByRef = new Map(unit.boundTargets.map((t) => [t.ref, t]));
    const boundById = new Map(unit.boundTargets.map((t) => [`${t.space}:${t.id}`, t]));
    const allowedIds = new Set(unit.boundTargets.map((t) => t.id));
    const diskItems = [];
    const resultsByIdx = new Array(reqItems.length);

    for (let i = 0; i < reqItems.length; i++) {
      const reqItem = reqItems[i];
      const tgt = reqItem?.target ?? {};
      const inMem = (tgt.ref && boundByRef.get(tgt.ref))
        || (tgt.id && boundById.get(`${tgt.space || 'corpus'}:${tgt.id}`));

      if (!unit.includeMemoryContext) {
        const resolvedRef = tgt.ref ? unitRunner.sessionMgr.resolveRef(unit.unitTaskId, tgt.ref) : null;
        const targetId = inMem?.id ?? resolvedRef?.id ?? tgt.id;
        if (!targetId || !allowedIds.has(targetId)) {
          resultsByIdx[i] = {
            target: tgt,
            error: 'TARGET_ONLY_SCOPE_VIOLATION',
            message: `targetOnly 隔离模式禁止读取非锁定目标 '${targetId ?? tgt.ref}'。`,
          };
          continue;
        }
      }

      // Serve in-memory locked target directly when text was injected on unit creation
      if (inMem && typeof inMem.text === 'string' && inMem.text.length > 0 && (!reqItem.section || reqItem.section === 'body')) {
        const sliced = sliceCodePoints(inMem.text, reqItem.range?.start ?? 0, reqItem.range?.end);
        const sec = reqItem.section || 'body';
        const fullKey = `${inMem.space}:${inMem.id}:${inMem.version ?? ''}:${sec}:${sliced.start}:${sliced.end}`;
        if (!reqItem.range && !sliced.truncated && unit.deliveredFullKeys.has(fullKey)) {
          resultsByIdx[i] = {
            ref: inMem.ref,
            space: inMem.space,
            id: inMem.id,
            version: inMem.version,
            status: 'already_delivered',
            note: '全文已在前文 inlineMaterials 或本单元前序轮次完整交付，请直接使用前文内容。',
            range: { start: sliced.start, end: sliced.end, total: sliced.total },
            truncated: false,
          };
          continue;
        }
        const winText = inMem.sessionWindow?.formattedView ?? '';
        if (profile) {
          const tMat = buildMaterialCheckItem({
            id: `${inMem.space}:${inMem.id}`,
            text: [sliced.text, winText].filter(Boolean).join('\n'),
            privacy: inMem.privacy ?? (inMem.space === 'corpus' ? null : 'private'),
            sensitivity: inMem.sensitivity ?? null,
            tags: inMem.tags ?? [],
            policy,
          });
          const chk = checkItemDataAccess(profile, tMat, { policy, recipient });
          if (!chk.ok) {
            throw chk.error;
          }
          outboundMaterials?.push(tMat);
        }
        unitRunner.recordUnitRead(unit, {
          ref: inMem.ref,
          space: inMem.space,
          id: inMem.id,
          version: inMem.version,
          part: reqItem.part ?? 'body',
          startCp: sliced.start,
          endCp: sliced.end,
          totalCp: sliced.total,
          text: sliced.text,
          userMessages: inMem.userMessages ?? [],
        });
        hydratePreknowledgeBackingEvidence(root, indexDb, unit, inMem.ref, inMem.space, inMem.id, inMem.version);
        if (!sliced.truncated) unit.deliveredFullKeys.add(fullKey);
        resultsByIdx[i] = {
          ref: inMem.ref,
          space: inMem.space,
          id: inMem.id,
          version: inMem.version,
          content: sliced.text,
          range: { start: sliced.start, end: sliced.end, total: sliced.total },
          truncated: sliced.truncated,
          ...(inMem.sessionWindow ? { sessionWindow: inMem.sessionWindow } : {}),
        };
      } else {
        // Check duplicate full-body disk read before calling handleRead
        const isFullBodyReq = !reqItem.range && (!reqItem.section || reqItem.section === 'body');
        if (isFullBodyReq) {
          const resolved = tgt.ref
            ? unitRunner.sessionMgr.resolveRef(unit.unitTaskId, tgt.ref)
            : (tgt.id ? { space: tgt.space || 'main', id: tgt.id, version: tgt.version ?? null } : null);
          if (resolved?.id) {
            const prefixKey = `${resolved.space || 'main'}:${resolved.id}:${resolved.version ?? ''}:body:0:`;
            const dupKey = [...unit.deliveredFullKeys].find((k) => k.startsWith(prefixKey));
            if (dupKey) {
              const total = Number(dupKey.slice(prefixKey.length));
              resultsByIdx[i] = {
                ref: tgt.ref ?? null,
                space: resolved.space || 'main',
                id: resolved.id,
                version: resolved.version ?? null,
                status: 'already_delivered',
                note: '全文已在前文 inlineMaterials 或本单元前序轮次完整交付，请直接使用前文内容。',
                range: { start: 0, end: Number.isFinite(total) ? total : 0, total: Number.isFinite(total) ? total : 0 },
                truncated: false,
              };
              continue;
            }
          }
        }
        diskItems.push({ origIdx: i, reqItem });
      }
    }

    if (diskItems.length > 0) {
      let diskRes;
      try {
        diskRes = workHandlers.handleRead({
          task: unit.unitTaskId,
          conditions: args?.conditions ?? {},
          maxTokens: readMaxTokens,
          items: diskItems.map((d) => d.reqItem),
        });
      } catch (err) {
        return {
          ok: false,
          code: 'MEMORY_READ_ERROR',
          message: err.message,
        };
      }
      const returned = diskRes.items ?? [];
      for (let k = 0; k < diskItems.length; k++) {
        const item = returned[k] ?? { error: 'read_failed' };
        if (!item.error && profile) {
          const itemMat = buildMaterialCheckItem({
            id: `${item.space ?? 'main'}:${item.id ?? k}`,
            text: `${item.title ?? ''}\n${typeof item.content === 'string' ? item.content : ''}\n${item.sessionWindow?.formattedView ?? ''}`,
            privacy: item.privacy ?? (item.space === 'corpus' ? null : 'private'),
            sensitivity: item.sensitivity ?? null,
            tags: item.tags ?? [],
            policy,
          });
          const chk = checkItemDataAccess(profile, itemMat, { policy, recipient });
          if (!chk.ok) {
            resultsByIdx[diskItems[k].origIdx] = {
              ref: item.ref,
              space: item.space,
              id: item.id,
              error: 'DATA_ACCESS_NOT_AUTHORIZED',
              restrictedCategories: chk.error.restrictedCategories ?? [],
              message: '该条目包含未授权敏感/私有材料，已阻止向当前模型返回正文。',
            };
            continue;
          }
          outboundMaterials?.push(itemMat);
        }
        resultsByIdx[diskItems[k].origIdx] = item;
        if (!item.error && item.ref && typeof item.content === 'string') {
          const reqItem = diskItems[k].reqItem;
          const sec = reqItem.section || 'body';
          if (!item.truncated && sec === 'body' && (item.range?.start ?? 0) === 0 && item.id) {
            const totalLen = item.range?.total ?? item.range?.end ?? Array.from(item.content).length;
            unit.deliveredFullKeys.add(`${item.space ?? 'main'}:${item.id}:${item.version ?? ''}:body:0:${totalLen}`);
          }
          const prevText = unit.deliveredTexts.get(item.ref) ?? '';
          if (!prevText.includes(item.content)) {
            unit.deliveredTexts.set(item.ref, prevText ? `${prevText}\n${item.content}` : item.content);
          }
          if (item.space === 'corpus') {
            const uMsgs = loadCorpusUserMessagesFromDisk(root, indexDb, item.id);
            for (const um of uMsgs) {
              if (!unit.deliveredUserMessages.some((x) => x.ref === item.ref && x.text === um.content)) {
                unit.deliveredUserMessages.push({ ref: item.ref, text: um.content, turnKind: um.turnKind });
              }
            }
          } else if (String(item.space || '').startsWith('pre:')) {
            hydratePreknowledgeBackingEvidence(root, indexDb, unit, item.ref, item.space, item.id, item.version);
          }
        }
      }
    }

    return { task: unit.unitTaskId, items: resultsByIdx };
  }

  return {
    ok: false,
    code: 'UNKNOWN_TOOL',
    message: `不支持的工具 '${name}'，仅支持 memory_catalog / memory_search / memory_read / submit_learning_result。`,
  };
}

function resolveSegmentLastActivityAt(stateDb, sess, seg, accessState) {
  const fromAccess = Number(accessState?.lastLlmAt);
  if (Number.isFinite(fromAccess) && fromAccess > 0) return fromAccess;
  if (stateDb && sess?.conv_id && seg?.seg_id) {
    try {
      const row = stateDb
        .prepare('SELECT MAX(updated_at) AS ts FROM learning_units WHERE conv_id = ? AND seg_id = ? AND settled = 1')
        .get(sess.conv_id, seg.seg_id);
      const fromUnit = Number(row?.ts);
      if (Number.isFinite(fromUnit) && fromUnit > 0) return fromUnit;
    } catch {}
  }
  const fromSess = Number(sess?.updated_at);
  if (Number.isFinite(fromSess) && fromSess > 0) return fromSess;
  const fromSeg = Number(seg?.created_at);
  if (Number.isFinite(fromSeg) && fromSeg > 0) return fromSeg;
  return null;
}

// Live LLM Tool-Calling Loop adapted for DeepSeek-V4.1-Flash-1214 (Eval §4 P0-4):
// 1. Native parallel tool_calls execution with per-call token budget splitting
// 2. Rejects mixed submit_learning_result + read tools while answering EVERY tool_call_id (0 HTTP 400s)
// 3. Preserves same-turn `reasoning_content` on assistant messages, strips prior-turn `reasoning_content`
// 4. Escalates `maxOutputTokens` on `finish_reason === 'length'` BEFORE triggering SPLIT_TARGETS
// 5. Preserves atomic tool groups across PEC/APEC sessions
// 6. Actionable field-level validation retries capped at `maxValidationErrors` (default 3)
export async function executeLearnerUnitLoop({
  root,
  stateDb,
  indexDb,
  gateway,
  profile,
  unitRunner,
  unit,
  workHandlers = null,
  sessionManager = null,
  scheduler = null,
  convId = null,
  policy = null,
  mode = unit.mode ?? 'formal_learning',
  maxToolTurns = 12,
  maxValidationErrors = 3,
  maxOutputTokens = null,
  thinking = null,
  reasoningEffort = null,
  isCancelled = null,
  host,
  runtimeDir,
  now = Date.now(),
}) {
  const wh = workHandlers ?? new WorkHandlers({ root, stateDb, indexDb, host, runtimeDir });
  const stageCfg = resolveStageModelConfig(profile, mode, {
    policyStageConfig: policy?.learning?.stageConfig ?? null,
    targetCount: unit.boundTargets.length,
    thinking,
    reasoningEffort,
    maxOutputTokens,
  });

  let currentMaxOut = stageCfg.maxOutputTokens;
  const profileCap = stageCfg.profileMaxOutputTokens;
  const tools = buildLearnerToolSchemas(profile.provider, { mode });

  const loopWallStart = Date.now();
  const currentModelKey = buildSessionModelKey(profile);
  const effectiveNow = () => (Number.isFinite(now) ? now + Math.max(0, Date.now() - loopWallStart) : Date.now());

  // Build initial conversation messages with byte-0 frozen prefix & append-only active segment turns
  // (NEVER head-drop committed turns inside an active segment — segment bounds are governed by Dynamic EOQ PEC switch!)
  // R1: For explicit restricted profiles, NEVER reuse a cached frozen prefix / prior turns / PEC summary that differs from the profile-filtered prefix!
  const isRestrictedProfile = normalizeProfileDataAccess(profile).explicit;
  const profileAccessHash = isRestrictedProfile ? computeDataAccessHash(profile) : 'default';
  let accessScopeMismatch = false;
  let pecSummary = null;
  let priorTurns = [];
  let frozenPrefixMessages = null;
  let cognitionInFrozenPrefix = false;
  let domainOutlineInFrozenPrefix = false;
  let preRolloverInfo = null;
  if (sessionManager && convId && unit.includeMemoryContext) {
    const sess = stateDb.prepare('SELECT conv_id, active_seg_id, access_state_json, updated_at FROM learning_sessions WHERE conv_id = ?').get(convId);
    const seg = sess ? stateDb.prepare('SELECT seg_id, frozen_prefix_json, pec_summary_json, committed_turns_json, created_at FROM conversation_segments WHERE seg_id = ?').get(sess.active_seg_id) : null;
    if (seg) {
      let accessState = {};
      try { accessState = JSON.parse(sess.access_state_json || '{}') ?? {}; } catch {}
      const storedScope = accessState.prefixAccessHash ?? (accessState.authScopeKey && accessState.authScopeKey !== 'default' ? accessState.authScopeKey : null);
      let storedPrefix = [];
      let storedTurns = [];
      try { storedPrefix = JSON.parse(seg.frozen_prefix_json || '[]'); } catch {}
      try { storedTurns = JSON.parse(seg.committed_turns_json || '[]'); } catch {}
      if (!Array.isArray(storedPrefix)) storedPrefix = [];
      if (!Array.isArray(storedTurns)) storedTurns = [];
      const hasStoredPrefix = storedPrefix.length > 0;
      const hasStoredTurns = storedTurns.length > 0;
      const candidatePrefix = buildFrozenLearnerPrefix({ mode, includeMemoryContext: true, indexDb, profile, policy });

      const tryCachePreRollover = () => {
        if (!hasStoredTurns || typeof sessionManager.rolloverSegmentForCacheInvalidation !== 'function') return false;
        const lastActivityAt = resolveSegmentLastActivityAt(stateDb, sess, seg, accessState);
        const preEval = evaluateSessionCachePreRollover({
          storedTurns,
          storedTurnsRaw: seg.committed_turns_json,
          storedModelKey: accessState.lastModelKey ?? null,
          currentModelKey,
          lastActivityAt,
          profile,
          policy,
          now,
        });
        if (!preEval.shouldRollover) return false;
        const rollRes = sessionManager.rolloverSegmentForCacheInvalidation({
          convId,
          reason: preEval.reason,
          modelKey: currentModelKey,
          accessScopeHash: !storedScope ? profileAccessHash : null,
          indexDb,
          now,
        });
        if (rollRes?.action !== 'cache_pre_rolled_over') return false;
        pecSummary = rollRes.pecSummary ?? null;
        priorTurns = [];
        if (rollRes.segId && rollRes.segId !== unit.segId) {
          unit.segId = rollRes.segId;
          try {
            stateDb.prepare('UPDATE learning_units SET seg_id = ? WHERE unit_id = ?').run(rollRes.segId, unit.unitId);
          } catch {}
        }
        preRolloverInfo = {
          reason: preEval.reason,
          fromSegId: rollRes.fromSegId,
          toSegId: rollRes.toSegId,
          droppedTurnsCount: rollRes.droppedTurnsCount,
          droppedTurnsTokens: rollRes.droppedTurnsTokens,
          idleMs: preEval.idleMs,
          ttlMs: preEval.ttlMs,
          previousModelKey: preEval.previousModelKey,
          currentModelKey: preEval.currentModelKey,
        };
        return true;
      };

      if (isRestrictedProfile && (hasStoredPrefix || hasStoredTurns) && storedScope !== profileAccessHash) {
        // Incompatible permission view: do NOT leak prior turns / PEC summary or mutate the stored segment!
        accessScopeMismatch = true;
        frozenPrefixMessages = candidatePrefix;
        priorTurns = [];
        pecSummary = null;
      } else if (!hasStoredPrefix) {
        frozenPrefixMessages = sessionManager.ensureSegmentFrozenPrefix(seg.seg_id, candidatePrefix);
        sessionManager.stampSessionPrefixAccessHash?.(convId, profileAccessHash, { now });
        if (!tryCachePreRollover()) {
          if (seg.pec_summary_json) {
            try { pecSummary = JSON.parse(seg.pec_summary_json); } catch {}
          }
          priorTurns = stripPriorTurnReasoningContent(storedTurns);
        }
      } else if (!hasCurrentLearnerPrefixVersion(storedPrefix)) {
        // P1-1: Existing segment holds an outdated frozen protocol prefix -> upgrade segment cleanly while preserving history!
        const upRes = sessionManager.rolloverSegmentForPrefixUpgrade({
          convId,
          newFrozenPrefix: candidatePrefix,
          accessScopeHash: profileAccessHash,
          modelKey: currentModelKey,
          indexDb,
          now,
        });
        frozenPrefixMessages = candidatePrefix;
        pecSummary = upRes?.pecSummary ?? null;
        priorTurns = [];
        if (upRes?.segId && upRes.segId !== unit.segId) {
          unit.segId = upRes.segId;
          try {
            stateDb.prepare('UPDATE learning_units SET seg_id = ? WHERE unit_id = ?').run(upRes.segId, unit.unitId);
          } catch {}
        }
        if (upRes?.action === 'prefix_upgraded_segment') {
          preRolloverInfo = {
            reason: 'prefix_upgrade',
            fromSegId: seg.seg_id,
            toSegId: upRes?.segId ?? seg.seg_id,
            droppedTurnsCount: storedTurns.length,
            droppedTurnsTokens: estimateTokens(seg.committed_turns_json || '[]'),
            previousModelKey: accessState.lastModelKey ?? null,
            currentModelKey,
          };
        }
      } else {
        frozenPrefixMessages = storedPrefix;
        if (!storedScope) {
          sessionManager.stampSessionPrefixAccessHash?.(convId, profileAccessHash, { now });
        }
        if (!tryCachePreRollover()) {
          if (seg.pec_summary_json) {
            try { pecSummary = JSON.parse(seg.pec_summary_json); } catch {}
          }
          priorTurns = stripPriorTurnReasoningContent(storedTurns);
        }
      }
      cognitionInFrozenPrefix = frozenPrefixMessages.some(
        (m) => typeof m?.content === 'string' && m.content.includes('冻结领域与项目图谱快照'),
      );
      domainOutlineInFrozenPrefix = frozenPrefixMessages.some(
        (m) => typeof m?.content === 'string' && m.content.includes('冻结领域知识大纲'),
      );
    }
  }

  const metrics = {
    mode,
    effectiveThinking: stageCfg.thinking,
    effectiveReasoningEffort: stageCfg.reasoningEffort,
    initialMaxOutputTokens: currentMaxOut,
    finalMaxOutputTokens: currentMaxOut,
    requests: 0,
    settledMicros: 0,
    inputTokens: 0,
    cachedInputTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
    truncations: 0,
    escalations: 0,
    totalToolTurns: 0,
    parallelToolTurns: 0,
    validationErrors: 0,
    preRollover: preRolloverInfo,
  };

  const targetMaterials = collectTargetAccessMaterials(unit, { policy });
  try {
    if (targetMaterials.length > 0) {
      assertProfileDataAccess(profile, targetMaterials, { recipient: mode, policy });
    }
  } catch (daErr) {
    return {
      status: 'blocked',
      code: daErr.code || 'DATA_ACCESS_NOT_AUTHORIZED',
      unitId: unit.unitId,
      restrictedCategories: daErr.restrictedCategories ?? [],
      blockedIds: daErr.blockedIds ?? [],
      metrics,
    };
  }
    // R1: Filter out unauthorized peers/preknowledge AND recompute outlines/timelines/perspectives with profile dataAccess
    // so restricted profiles NEVER see private project names, knowledge titles, or timeline headers even if createUnit() omitted profile!
    const lookupPriv = (space, id, fallbackPrivacy, fallbackTags) => {
      if (fallbackPrivacy) return { privacy: fallbackPrivacy, tags: Array.isArray(fallbackTags) ? fallbackTags : [] };
      if (!indexDb || !id) return { privacy: 'private', tags: [] };
      try {
        const r = indexDb.prepare(
          "SELECT privacy, tags_json FROM entries WHERE space = ? AND id = ? AND lifecycle = 'active' ORDER BY publication = 'published' DESC LIMIT 1",
        ).get(space || 'main', id);
        if (!r) return { privacy: 'private', tags: [] };
        let parsedTags = [];
        try { parsedTags = JSON.parse(r.tags_json || '[]'); } catch {}
        return { privacy: r.privacy ?? 'private', tags: Array.isArray(parsedTags) ? parsedTags : [] };
      } catch {
        return { privacy: 'private', tags: [] };
      }
    };
    const safePeers = (unit.peers ?? []).filter((p) => {
      const meta = lookupPriv(p.space || 'main', p.id, p.privacy, p.tags);
      const pm = buildMaterialCheckItem({
        id: `peer:${p.id}`,
        text: `${p.title ?? ''}\n${p.purpose ?? ''}`,
        privacy: meta.privacy,
        tags: meta.tags,
        policy,
      });
      return checkItemDataAccess(profile, pm, { policy, recipient: mode }).ok;
    }).map((p) => {
      const meta = lookupPriv(p.space || 'main', p.id, p.privacy, p.tags);
      return p.privacy ? p : { ...p, privacy: meta.privacy, tags: meta.tags };
    });
    const safePreknowledge = (unit.preknowledgePacks ?? []).filter((pk) => {
      const meta = lookupPriv(pk.space, pk.id, pk.privacy, pk.tags);
      const pm = buildMaterialCheckItem({
        id: `pre:${pk.id}`,
        text: `${pk.title ?? ''}`,
        privacy: meta.privacy,
        tags: meta.tags,
        policy,
      });
      return checkItemDataAccess(profile, pm, { policy, recipient: mode }).ok;
    }).map((pk) => {
      const meta = lookupPriv(pk.space, pk.id, pk.privacy, pk.tags);
      return pk.privacy ? pk : { ...pk, privacy: meta.privacy, tags: meta.tags };
    });

    let safeDomainOutline = unit.domainKnowledgeOutline;
    let safeProjectTimelines = unit.projectTimelines;
    let safeProjectTimelineSummary = unit.projectTimelineSummary;
    let safeHistoricalPerspectives = unit.historicalPerspectives;
    let safeTemporalContext = unit.temporalContext;
    if (isRestrictedProfile && unit.includeMemoryContext && indexDb) {
      const accessOpts = { profile, policy, recipient: mode };
      safeDomainOutline = buildDomainKnowledgeOutline(indexDb, { limit: 160, ...accessOpts });
      safeTemporalContext = buildTemporalContext(indexDb, unit.boundTargets ?? [], { now, ...accessOpts });
      const pKeys = new Set(
        (unit.boundTargets ?? []).flatMap((t) => [t.targetProjectId, t.projectKey]).filter((k) => k && k !== 'unassigned'),
      );
      const earliestOccurredAt = (unit.boundTargets ?? [])
        .map((t) => (typeof t.occurredAt === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(t.occurredAt.trim()) ? t.occurredAt.trim() : null))
        .filter(Boolean)
        .sort()[0] ?? null;
      safeProjectTimelines = {};
      safeProjectTimelineSummary = {};
      safeHistoricalPerspectives = {};
      for (const pk of pKeys) {
        const outline = buildProjectTimelineOutline(indexDb, pk, {
          anchorDate: safeTemporalContext.anchorDate,
          frontierLimit: 12,
          historicalLimit: 24,
          windowDays: 21,
          limit: 36,
          ...accessOpts,
        });
        if (outline.length > 0) safeProjectTimelines[pk] = outline;
        const summary = buildProjectTimelineSummary(indexDb, pk, accessOpts);
        if (summary.totalNodes > 0) safeProjectTimelineSummary[pk] = summary;
        if (earliestOccurredAt) {
          try {
            const p3 = buildHistoricalThreePerspectives(indexDb, { eventAt: earliestOccurredAt, projectId: pk, budget: 16, now, ...accessOpts });
            if (p3?.activated) safeHistoricalPerspectives[pk] = p3;
          } catch {}
        }
      }
    }
    const safeDrafts = (Array.isArray(unit.pendingSessionDrafts) ? unit.pendingSessionDrafts : []).filter((d) => {
      const dm = buildMaterialCheckItem({
        id: `draft:${d.draftId}`,
        text: `${d.title ?? ''}\n${d.summary ?? ''}\n${JSON.stringify(d.payload ?? {})}`,
        privacy: d.privacy ?? 'private',
        tags: d.tags ?? [],
        policy,
      });
      return checkItemDataAccess(profile, dm, { policy, recipient: mode }).ok;
    });
    const safeUnit = {
      ...unit,
      peers: safePeers,
      preknowledgePacks: safePreknowledge,
      pendingSessionDrafts: safeDrafts,
      domainKnowledgeOutline: safeDomainOutline,
      projectTimelines: safeProjectTimelines,
      projectTimelineSummary: safeProjectTimelineSummary,
      historicalPerspectives: safeHistoricalPerspectives,
      temporalContext: safeTemporalContext,
    };
    const outboundMaterials = collectInitialOutboundMaterials(safeUnit, { pecSummary, policy });
    for (const d of safeDrafts) {
      outboundMaterials.push(buildMaterialCheckItem({
        id: `draft:${d.draftId}`,
        text: `${d.title ?? ''}\n${d.summary ?? ''}`,
        privacy: d.privacy ?? 'private',
        tags: d.tags ?? [],
        policy,
      }));
    }

    const prefixMessages = Array.isArray(frozenPrefixMessages) && frozenPrefixMessages.length > 0
      ? frozenPrefixMessages
      : [{ role: 'system', content: buildLearnerSystemPrompt({ mode, includeMemoryContext: unit.includeMemoryContext }) }];

    // 0-RTT inline pre-delivery: inject authorized lockedTarget bodies directly into userBrief
    // so simple units & settled session bundles (up to 12 turns / 24k tok) can complete in 1 turn.
    const inlineBudgetTokens = Math.min(28_000, Math.floor((profile.maxInputTokens ?? 160_000) * 0.22));
    const inlineMaterials = [];
    let usedInlineTokens = 0;
    if (!unit.deliveredFullKeys) unit.deliveredFullKeys = new Set();
    for (const t of safeUnit.boundTargets ?? []) {
      if (typeof t.text !== 'string' || t.text.length === 0) continue;
      const tok = estimateTokens(t.text);
      if (usedInlineTokens + tok <= inlineBudgetTokens || (inlineMaterials.length === 0 && tok <= 24_000)) {
        const totalCp = Array.from(t.text).length;
        unitRunner.recordUnitRead(unit, {
          ref: t.ref,
          space: t.space,
          id: t.id,
          version: t.version,
          part: 'body',
          startCp: 0,
          endCp: totalCp,
          totalCp,
          text: t.text,
          userMessages: t.userMessages ?? [],
        });
        hydratePreknowledgeBackingEvidence(root, indexDb, unit, t.ref, t.space, t.id, t.version);
        unit.deliveredFullKeys.add(`${t.space}:${t.id}:${t.version ?? ''}:body:0:${totalCp}`);
        inlineMaterials.push({
          ref: t.ref,
          space: t.space,
          id: t.id,
          version: t.version,
          ...(t.occurredAt ? { occurredAt: t.occurredAt } : {}),
          content: t.text,
          ...(t.sessionWindow?.formattedView ? { sessionContext: t.sessionWindow.formattedView } : {}),
        });
        usedInlineTokens += tok;
      }
    }

    const userBrief = buildLearnerUnitUserPrompt({
      unit: safeUnit,
      unitRunner,
      indexDb,
      includeMemoryContext: unit.includeMemoryContext,
      pecSummary,
      cognitionInFrozenPrefix,
      domainOutlineInFrozenPrefix,
      pecInSegmentHead: priorTurns.length > 0,
      inlineMaterials,
      profile,
      policy,
    });

  const messages = [
    ...prefixMessages,
    ...priorTurns,
    { role: 'user', content: userBrief },
  ];
  const unitTurnStartIdx = messages.length - 1;

  let validationErrors = 0;
  let lastError = null;
  let turnSeq = 0;

  const checkCancelled = () => {
    if (typeof isCancelled === 'function' && isCancelled()) return true;
    const parentId = unit.parentTaskId ?? null;
    if (parentId && stateDb) {
      try {
        const row = stateDb.prepare('SELECT status FROM learning_tasks WHERE task_id = ?').get(parentId);
        if (row?.status === 'cancelled') return true;
      } catch {}
    }
    return false;
  };

  const checkStaleCorpusTargets = () => {
    if (!stateDb) return null;
    for (const bt of unit.boundTargets ?? []) {
      if (bt.space !== 'corpus' || !bt.version) continue;
      const cur = stateDb.prepare('SELECT content_hash FROM corpus_progress WHERE corpus_id = ?').get(bt.id);
      if (cur && cur.content_hash && cur.content_hash !== bt.version) {
        return { corpusId: bt.id, expectedHash: bt.version, actualHash: cur.content_hash };
      }
    }
    return null;
  };

  while (turnSeq < maxToolTurns) {
    if (checkCancelled()) {
      return { status: 'cancelled', code: 'CANCELLED', unitId: unit.unitId, metrics };
    }
    const stalePre = checkStaleCorpusTargets();
    if (stalePre) {
      return {
        status: 'failed',
        code: 'SOURCE_VERSION_STALE',
        lastError: { code: 'SOURCE_VERSION_STALE', message: `源语料 ${stalePre.corpusId} 版本已变更，中止旧学习单元。`, ...stalePre },
        unitId: unit.unitId,
        metrics,
      };
    }

    turnSeq++;
    // Deterministic operationId (P0 #4): resume hits exact prior usage_operations row -> zero blind resend on dispatched_unconfirmed!
    const turnOpId = `unit-${unit.unitId}-t${turnSeq}-m${currentMaxOut}`;
    const fingerprint = sha256Canonical({
      unitId: unit.unitId,
      turnSeq,
      maxOut: currentMaxOut,
      msgCount: messages.length,
    });

    let gwRes;
    try {
      gwRes = await gateway.executeOperation({
        operationId: turnOpId,
        fingerprint,
        taskId: unit.parentTaskId ?? unit.unitTaskId,
        batchId: unit.unitId,
        stage: mode,
        profile,
        messages,
        tools,
        maxOutputTokens: currentMaxOut,
        thinking: stageCfg.thinking,
        reasoningEffort: stageCfg.reasoningEffort,
        targetCount: unit.boundTargets.length,
        policyStageConfig: policy?.learning?.stageConfig ?? null,
        dataAccessMaterials: outboundMaterials,
        policy,
        recipient: mode,
        now: Date.now(),
      });
    } catch (gwErr) {
      if (gwErr?.code === 'DATA_ACCESS_NOT_AUTHORIZED') {
        return {
          status: 'blocked',
          code: 'DATA_ACCESS_NOT_AUTHORIZED',
          unitId: unit.unitId,
          restrictedCategories: gwErr.restrictedCategories ?? [],
          blockedIds: gwErr.blockedIds ?? [],
          metrics,
        };
      }
      throw gwErr;
    }

    metrics.requests += gwRes.externalCalls ?? 0;
    metrics.settledMicros += gwRes.settledMicros ?? 0;
    metrics.finalMaxOutputTokens = currentMaxOut;

    if (gwRes.status === 'unconfirmed_hold') {
      return {
        status: 'unconfirmed_hold',
        unitId: unit.unitId,
        operationId: gwRes.operationId,
        frozenMicros: gwRes.frozenMicros,
        metrics,
      };
    }
    if (
      gwRes.status === 'blocked' ||
      gwRes.errorCode === 'HTTP_402_INSUFFICIENT_BALANCE' ||
      gwRes.errorCode === 'HTTP_401' ||
      gwRes.errorCode === 'HTTP_403'
    ) {
      return {
        status: 'blocked',
        code: gwRes.errorCode || 'PROVIDER_BLOCKED',
        unitId: unit.unitId,
        operationId: gwRes.operationId,
        metrics,
      };
    }
    if (gwRes.status !== 'committed') {
      throw new ProviderError(gwRes.errorCode || 'LEARNER_GATEWAY_ERROR', `ModelGateway returned ${gwRes.status}: ${gwRes.errorCode ?? ''}`);
    }

    const resp = gwRes.response ?? {};
    const usage = resp.usage ?? {};
    metrics.inputTokens += Number(usage.inputTokens ?? 0);
    metrics.cachedInputTokens += Number(usage.cachedInputTokens ?? 0);
    metrics.outputTokens += Number(usage.outputTokens ?? 0);
    metrics.reasoningTokens += Number(usage.reasoningTokens ?? 0);

    // P0-4.4: Handle finish_reason === 'length' by escalating maxOutputTokens FIRST before SPLIT_TARGETS!
    if (resp.finishReason === 'length') {
      metrics.truncations++;
      const nextCap = Math.min(profileCap, Math.max(currentMaxOut * 2, 32768));
      if (nextCap > currentMaxOut) {
        currentMaxOut = nextCap;
        metrics.escalations++;
        metrics.finalMaxOutputTokens = currentMaxOut;
        continue; // Retry same messages with higher max_tokens (do NOT append truncated assistant frame!)
      }
      throw Object.assign(
        new Error(`Model output truncated (finish_reason=length) even at maxOutputTokens=${currentMaxOut}; SPLIT_TARGETS required.`),
        { code: 'OUTPUT_TRUNCATED_SPLIT_REQUIRED', finishReason: 'length', maxOutputTokens: currentMaxOut, metrics },
      );
    }

    const toolCalls = Array.isArray(resp.toolCalls) ? resp.toolCalls : [];

    // P0-4.3: Preserve same-turn `reasoning_content` (DeepSeek) and `extra_content`/`thought_signature` (Gemini 3/4)
    const assistantMsg = {
      role: 'assistant',
      content: resp.content ?? '',
      ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
      ...(typeof resp.reasoningContent === 'string' && resp.reasoningContent.length > 0
        ? { reasoning_content: resp.reasoningContent }
        : {}),
      ...(resp.extraContent && typeof resp.extraContent === 'object'
        ? { extra_content: resp.extraContent }
        : typeof resp.thoughtSignature === 'string' && resp.thoughtSignature.length > 0
          ? { thought_signature: resp.thoughtSignature }
          : {}),
    };
    messages.push(assistantMsg);

    if (toolCalls.length === 0) {
      validationErrors++;
      metrics.validationErrors = validationErrors;
      lastError = { code: 'NO_TOOL_CALL', message: '模型未调用任何工具。请先用 memory_read 读完锁定目标，再调用 submit_learning_result。' };
      if (validationErrors > maxValidationErrors) {
        return { status: 'failed', code: 'INVALID_OUTPUT', lastError, unitId: unit.unitId, metrics };
      }
      messages.push({ role: 'user', content: lastError.message });
      continue;
    }

    metrics.totalToolTurns++;
    if (toolCalls.length > 1) metrics.parallelToolTurns++;

    const getCallName = (c) => c.function?.name ?? c.name ?? '';
    const hasSubmit = toolCalls.some((c) => getCallName(c) === 'submit_learning_result');
    const mixedSubmit = hasSubmit && toolCalls.length > 1;
    const readCallsCount = toolCalls.filter((c) => getCallName(c) !== 'submit_learning_result').length;

    const remainingInputBudget = Math.max(1600, Math.floor((profile.maxInputTokens ?? 160_000) * 0.25));
    const perCallBudget = readCallsCount > 0
      ? Math.max(400, Math.min(16000, Math.floor(remainingInputBudget / readCallsCount)))
      : 4000;

    let committedResult = null;
    let committedSubmission = null;

    // P0-4.1 & P0-4.2: Execute EVERY tool_call in order and guarantee a `role: "tool"` reply for EVERY `call.id`!
    for (const call of toolCalls) {
      const name = getCallName(call);
      const callId = call.id || `call_${turnSeq}_${crypto.randomBytes(3).toString('hex')}`;

      let parsedArgs;
      const rawArgs = call.function?.arguments ?? call.arguments ?? '{}';
      try {
        parsedArgs = parseToolArgumentsJson(rawArgs);
      } catch (parseErr) {
        validationErrors++;
        metrics.validationErrors = validationErrors;
        lastError = {
          code: 'TOOL_ARGS_INVALID_JSON',
          tool: name,
          message: `工具 ${name} 的 JSON 参数解析失败：${parseErr.message}。请重新生成合法 JSON 参数。`,
        };
        messages.push({ role: 'tool', tool_call_id: callId, name, content: JSON.stringify({ ok: false, ...lastError }) });
        continue;
      }

      if (name === 'submit_learning_result') {
        if (checkCancelled()) {
          return { status: 'cancelled', code: 'CANCELLED', unitId: unit.unitId, metrics };
        }
        const staleBeforeCommit = checkStaleCorpusTargets();
        if (staleBeforeCommit) {
          return {
            status: 'failed',
            code: 'SOURCE_VERSION_STALE',
            lastError: { code: 'SOURCE_VERSION_STALE', message: `提交前检测到源语料 ${staleBeforeCommit.corpusId} 版本已变更，拒绝落库。`, ...staleBeforeCommit },
            unitId: unit.unitId,
            metrics,
          };
        }
        if (mixedSubmit) {
          validationErrors++;
          metrics.validationErrors = validationErrors;
          lastError = {
            code: 'MIXED_SUBMIT_TOOL_CALL',
            message: 'submit_learning_result 必须是本轮唯一工具调用，不得与读取/检索工具并行发出。本轮只读工具结果已返回，请在下一轮单独调用 submit_learning_result。',
          };
          messages.push({ role: 'tool', tool_call_id: callId, name, content: JSON.stringify({ ok: false, ...lastError }) });
          continue;
        }

        const normalizedArgs = normalizeSubmissionBeforeValidation(parsedArgs, { lockedTargets: unit.boundTargets, mode });
        const refsList = unitRunner.sessionMgr.listRefs(unit.unitTaskId);
        const deliveredRefs = new Map(refsList.map((r) => [r.shortRef, r]));
        const preCheck = validateLearnerSubmission(normalizedArgs, { lockedTargets: unit.boundTargets, deliveredRefs });
        if (!preCheck.ok) {
          validationErrors++;
          metrics.validationErrors = validationErrors;
          lastError = preCheck;
          messages.push({ role: 'tool', tool_call_id: callId, name, content: JSON.stringify(preCheck) });
          continue;
        }

        const reqId = `submit-${unit.unitId}-${turnSeq}`;
        const normalizedSubmission = {
          ...normalizedArgs,
          review_flags: Array.isArray(normalizedArgs.review_flags) ? normalizedArgs.review_flags : [],
          escalations: Array.isArray(normalizedArgs.escalations) ? normalizedArgs.escalations : [],
        };
        let commitRes;
        try {
          commitRes = unitRunner.submitUnitResult(unit, {
            requestId: reqId,
            submission: normalizedSubmission,
            modelVersion: profile?.model ?? null,
            now: Date.now(),
          });
        } catch (commitErr) {
          commitRes = {
            ok: false,
            code: commitErr.code || 'COMMIT_VALIDATION_ERROR',
            message: `提交校验失败：${commitErr.message}`,
          };
        }

        if (!commitRes.ok) {
          validationErrors++;
          metrics.validationErrors = validationErrors;
          lastError = commitRes;
          messages.push({ role: 'tool', tool_call_id: callId, name, content: JSON.stringify(commitRes) });
          continue;
        }

        committedResult = commitRes;
        committedSubmission = normalizedSubmission;
        messages.push({
          role: 'tool',
          tool_call_id: callId,
          name,
          content: JSON.stringify({
            ok: true,
            snapshotId: commitRes.snapshotId,
            committed: commitRes.committed,
            aliasResult: commitRes.aliasResult ? { changedCount: commitRes.aliasResult.changedCount } : null,
          }),
        });
        continue;
      }

      // Read-only tool: memory_catalog / memory_search / memory_read
      let toolOut;
      try {
        toolOut = executeLearnerReadTool({
          name,
          args: parsedArgs,
          perCallBudget,
          unit,
          unitRunner,
          workHandlers: wh,
          root,
          indexDb,
          profile,
          policy,
          recipient: mode,
          outboundMaterials,
        });
      } catch (err) {
        if (err?.code === 'DATA_ACCESS_NOT_AUTHORIZED') {
          return {
            status: 'blocked',
            code: 'DATA_ACCESS_NOT_AUTHORIZED',
            unitId: unit.unitId,
            restrictedCategories: err.restrictedCategories ?? [],
            blockedIds: err.blockedIds ?? [],
            metrics,
          };
        }
        toolOut = { ok: false, code: err.code || 'TOOL_EXEC_ERROR', message: err.message };
      }
      messages.push({ role: 'tool', tool_call_id: callId, name, content: JSON.stringify(toolOut) });
    }

    if (committedResult) {
      // Record deferred_gaps for any insufficient_evidence target outcomes
      if (scheduler) {
        for (const tr of committedSubmission.target_results ?? []) {
          if (tr.outcome === 'insufficient_evidence' && tr.missingCondition) {
            const bt = unit.boundTargets.find((x) => x.ref === tr.ref);
            if (bt) {
              scheduler.recordDeferredGap({
                projectKey: tr.relatedEntryId ?? 'unassigned',
                targetKind: bt.space === 'feedback' ? 'feedback' : 'corpus',
                targetId: bt.id,
                targetVersion: bt.version ?? '',
                relatedEntryId: tr.relatedEntryId ?? null,
                missingCondition: tr.missingCondition,
                wakeTerms: tr.wakeTerms ?? [],
                now: Date.now(),
              });
            }
          }
        }
      }

      // Persist committed turns into continuous Dynamic-EOQ PEC/APEC session & Brotli audit archive
      let compressionResult = null;
      if (sessionManager && convId && !accessScopeMismatch) {
        const commitNow = effectiveNow();
        const unitTurns = messages.slice(unitTurnStartIdx);
        sessionManager.appendCommittedTurns(convId, unitTurns, { now: commitNow, modelKey: currentModelKey });
        const committedAnchors = (committedResult.committed ?? []).map((c) => ({
          id: c.id,
          action: c.action,
          publication: c.publication,
          version: c.version ?? null,
          title: c.title ?? null,
        }));
        const deferredGapAnchors = (committedSubmission.target_results ?? [])
          .filter((tr) => tr.outcome === 'insufficient_evidence' && tr.missingCondition)
          .map((tr) => ({ relatedEntryId: tr.relatedEntryId ?? null, missingCondition: tr.missingCondition }));
        const counterexampleRefs = (unit.peers ?? [])
          .flatMap((p) => (p.activeCounterexamples ?? []).map((ce) => `${p.id}:${ce.eventId}`))
          .filter(Boolean);
        compressionResult = sessionManager.checkAndApplyCompression({
          convId,
          profile,
          indexDb,
          maxInputTokens: profile.maxInputTokens ?? 160_000,
          apecRatio: policy?.learning?.apecTriggerRatio ?? 0.55,
          pecRatio: policy?.learning?.pecTriggerRatio ?? 0.79,
          qualityCapTokens: policy?.learning?.pecQualityCapTokens ?? null,
          sourceHashes: unit.boundTargets.map((t) => t.version).filter(Boolean),
          counterexampleRefs,
          committedEntries: committedAnchors,
          deferredGaps: deferredGapAnchors,
          now: commitNow,
        });
        sessionManager.compactAndArchiveUnit(unit.unitId, {
          convId,
          segId: unit.segId ?? null,
          taskId: unit.unitTaskId,
          mode,
          turns: unitTurns,
          finalSummary: { committed: committedResult.committed, metrics, compression: compressionResult?.action ?? 'none' },
        });
      }

      return {
        status: 'completed',
        unitId: unit.unitId,
        submission: committedSubmission,
        commitResult: committedResult,
        compression: compressionResult,
        metrics,
        messages,
      };
    }

    if (validationErrors > maxValidationErrors) {
      return {
        status: 'failed',
        code: 'INVALID_OUTPUT',
        lastError,
        unitId: unit.unitId,
        metrics,
        messages,
      };
    }
  }

  return {
    status: 'failed',
    code: 'MAX_TURNS_EXCEEDED',
    lastError,
    unitId: unit.unitId,
    metrics,
    messages,
  };
}
