import { EXPERIENCE_OUTCOMES, RELATION_SPECS, RELATION_TYPES } from '../../domain/types.mjs';

export const VALID_OUTCOMES = new Set(['contributed', 'no_change', 'insufficient_evidence']);
export const VALID_ACTIONS = new Set(['create', 'revise', 'patch_revise', 'reinforce', 'discard', 'alias_backfill', 'stage_draft']);
export const VALID_PATCH_OPS = new Set(['append_section', 'insert_under_heading', 'replace_section', 'delete_section', 'replace_lead']);
export const BARE_SHORT_REF_RE = /^(?:U\d+_)?[MCFNP]\d+$/;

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
