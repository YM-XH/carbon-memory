import { sha256Canonical } from '../core/constants.mjs';
import { assertProfileDataAccess, classifyLocalPrivacyFloor } from '../core/data-access.mjs';
import { loadCorpusSessionWindow } from '../corpus/session-window.mjs';
import { triageCorpusRecord } from './triage.mjs';

export const VALID_TARGET_ZONES = Object.freeze([
  'self',
  'project',
  'knowledge',
  'idea',
  'craft',
  'cold',
]);

export const VALID_MULTI_ZONES = Object.freeze([
  'self',
  'project',
  'knowledge',
  'idea',
  'craft',
  'noise',
]);

export const VALID_SENSITIVITIES = Object.freeze(['standard', 'sovereign']);

const VALID_VALUE_LEVELS = new Set(['high', 'normal', 'skip', 'cold_archive', 'low_noise']);
const SUBSTANTIVE_ZONE_SET = new Set(['self', 'project', 'knowledge', 'idea', 'craft']);

// Resilient JSON object extraction (strips markdown fences & recovers balanced top-level object)
export function extractJsonObject(rawText) {
  if (rawText && typeof rawText === 'object' && !Array.isArray(rawText)) {
    return { ok: true, value: rawText };
  }
  if (typeof rawText !== 'string' || !rawText.trim()) {
    return { ok: false, error: 'Empty classifier response.' };
  }
  let text = rawText.trim();
  // Strip ```json ... ``` or ``` ... ``` markdown code fences
  const fenced = text.match(/^```(?:json)?\s*\r?\n?([\s\S]*?)\r?\n?\s*```$/i);
  if (fenced) {
    text = fenced[1].trim();
  }
  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return { ok: true, value: parsed };
    }
    return { ok: false, error: 'Classifier JSON root must be an object.' };
  } catch (directErr) {
    // Attempt balanced outermost {...} extraction if surrounding prose leaked
    const start = text.indexOf('{');
    if (start >= 0) {
      let depth = 0;
      let inStr = false;
      let escaped = false;
      for (let i = start; i < text.length; i++) {
        const ch = text[i];
        if (inStr) {
          if (escaped) escaped = false;
          else if (ch === '\\') escaped = true;
          else if (ch === '"') inStr = false;
        } else {
          if (ch === '"') inStr = true;
          else if (ch === '{') depth++;
          else if (ch === '}') {
            depth--;
            if (depth === 0) {
              const candidate = text.slice(start, i + 1);
              try {
                const parsed = JSON.parse(candidate);
                if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                  return { ok: true, value: parsed };
                }
              } catch {
                break;
              }
            }
          }
        }
      }
    }
    return { ok: false, error: `Invalid JSON: ${directErr.message}` };
  }
}

export function resolveCanonicalProjectId(rawId, { activeProjects = [], projectTrackById = new Map(), fallbackProjectKey = null } = {}) {
  const trimmed = typeof rawId === 'string' ? rawId.trim() : '';
  if (trimmed) {
    if (projectTrackById.has(trimmed)) return trimmed;
    const rawLower = trimmed.toLowerCase();
    const exactMatch = activeProjects.find((p) => p && typeof p.id === 'string' && p.id.toLowerCase() === rawLower);
    if (exactMatch) return exactMatch.id;
    const prefixMatches = activeProjects.filter((p) => p && typeof p.id === 'string' && p.id.toLowerCase().startsWith(rawLower + '-'));
    if (prefixMatches.length === 1) return prefixMatches[0].id;
  }
  if (fallbackProjectKey && fallbackProjectKey !== 'unassigned' && projectTrackById.has(fallbackProjectKey)) {
    return fallbackProjectKey;
  }
  return null;
}

export function buildHeadTailPreview(text, headLen = 400, tailLen = 400) {
  const s = String(text ?? '').trim();
  if (!s) return '';
  if (s.length <= headLen + tailLen + 16) return s;
  return `${s.slice(0, headLen)}\n...\n${s.slice(-tailLen)}`;
}

export function buildClassifierSystemPrompt({ activeProjects = [], activeDomains = [] } = {}) {
  const projLines = activeProjects.length > 0
    ? ['当前活跃项目列表（targetProjectId 只能取其中之一或 null，严禁自造缩写或新项目 ID）：', ...activeProjects.map((p) => {
        const desc = p.purpose ? ` — ${String(p.purpose).replace(/\s+/g, ' ').slice(0, 80)}` : '';
        return `- ${p.id} (track=${p.track || 'research'}, status=${p.projectStatus || 'active'}): ${p.title}${desc}`;
      }), '']
    : [];
  const domainLines = activeDomains.length > 0
    ? ['当前知识领域列表（供识别跨项目纯知识 zone="knowledge" 参考；targetProjectId 仅填上方项目 ID 或 null）：', ...activeDomains.map((d) => `- ${d.id}: ${d.title}`), '']
    : [];
  return [
    '你是 YM-memory 0.16.0 多标签语料微批分类器。你的唯一任务是逐条评估输入工作会话片段，输出严格合法的单个 JSON 对象，不要输出任何解释文字或 Markdown 代码围栏。',
    '',
    '输出 Schema：',
    '{"items":[{"corpusId":"<原样返回>","zones":["project","knowledge"],"targetProjectIds":["<项目ID>"],"domainHints":["domain-<领域>"],"tags":["<最多6个简短关键词>"],"sensitivity":"standard|sovereign","needsPrelearning":false,"valueSignal":"high|normal|low_noise"}]}',
    '',
    '完整输出示例：',
    '{"items":[{"corpusId":"corp-demo-1","zones":["project","knowledge"],"targetProjectIds":["demo-project"],"domainHints":["domain-optimization"],"tags":["sparse-matrix","boundary"],"sensitivity":"standard","needsPrelearning":false,"valueSignal":"high"},{"corpusId":"corp-demo-2","zones":["noise"],"targetProjectIds":[],"domainHints":[],"tags":["heartbeat"],"sensitivity":"standard","needsPrelearning":false,"valueSignal":"low_noise"},{"corpusId":"corp-demo-3","zones":["self"],"targetProjectIds":[],"domainHints":[],"tags":["goal","direction"],"sensitivity":"standard","needsPrelearning":false,"valueSignal":"high"}]}',
    '',
    ...projLines,
    ...domainLines,
    '严格判定准则：',
    '1. 必须按输入列表 1-to-1 覆盖每一个 corpusId，不得遗漏、重复、新增或篡改 corpusId。',
    '2. zones（多标签数组，允许同时标多个实质分区）：',
    '   - self：个人现实处境、长期偏好、能力与发展目标；',
    '   - project：具体项目的发展节点（理论/算法/实验/论文/架构/工程进展）；尚未列入列表的新课题仍标 "project"，targetProjectIds=[]、valueSignal="high"；',
    '   - knowledge：跨项目可复用的条件知识（理论、方法、实验边界、工程经验、事实、概念；不含个人阶段阅读顺序/学习进度表、笔记落盘流水、单项目改稿或代码重构计划等过程记录）；',
    '   - idea：未验证的设想、猜想与待孵化方向；',
    '   - craft：长期协作准则、工作原则与可执行技能；',
    '   - noise：仅当明确为纯噪声/无决策价值的一次性日志时单独返回 ["noise"]，严禁与任何实质分区混用。',
    '3. 若输入含 priorTurnPreview，请结合前文解析“选第二个”“可以”“不要了”等短句指代；仍不明确时保留实质分区供正式学习核查。',
    '4. sensitivity（资料敏感度标记，仅用于 dataAccess 权限核验，不阻断正式学习）：凡涉及用户配置的敏感类别或隐私信息标为 "sovereign"，其余标 "standard"。',
    '5. needsPrelearning：复杂跨期历史或需要提前建立全局认识时为 true，日常增量通常为 false。',
    '6. 即使 hasAssistantReply 为 false，只要用户内容含明确纠错、反例、决策或工具结果，严禁判 ["noise"]。',
    '7. turnKind 为 user_abort 时，不得默认视为负面反馈或禁令规则。',
    '8. domainHints 必须优先从上方「当前知识领域列表」中选取精确 ID（如 domain-compute-efficiency-perf），严禁臆造新前缀。',
    '9. 纯过程 WIP 汇报（如“正在构建/先别改代码/进度汇报”）、无真实指令的系统/Guardian 镜像包裹或无结论的寒暄轮次标 zones: ["noise"]、valueSignal: "low_noise"。',
    '10. 含工具审批双通道包装的语料，仅关注实际执行的命令与 exit_code=0 实测结果，忽略未执行的环境变量模板或审批外壳文本。',
  ].join('\n');
}

export function resolveEffectiveSensitivity({ zone, targetProjectId = null, rawSensitivity = 'standard', textPreview = '', policy = null, localFloor = null } = {}) {
  if (localFloor?.isSensitive) return 'sovereign';
  if (rawSensitivity === 'sovereign') return 'sovereign';
  const floor = classifyLocalPrivacyFloor({
    text: textPreview,
    sensitivity: rawSensitivity,
    policy,
  });
  if (floor.isSensitive) return 'sovereign';
  return 'standard';
}

// Micro-batch Classifier (8–12 items/batch) strictly routed through ModelGateway (v0.16 M3 §5.3)
export async function classifyCorpusBatch({
  root = null,
  stateDb,
  indexDb = null,
  gateway,
  profile,
  records, // [{ corpusId, contentHash, projectKey, projectConfidence, turnKind, messages }]
  triageRuleVer = 3,
  batchSize = 10,
  maxOutputTokens = 2048,
  maxParseRetries = 0,
  taskId = null,
  origin = 'manual',
  policy = null,
  isCancelled = null,
  onBatchDone = null,
  now = Date.now(),
}) {
  const activeProjects = [];
  const activeDomains = [];
  const projectTrackById = new Map();
  if (indexDb) {
    try {
      const rows = indexDb.prepare(`
        SELECT id, title, purpose, cognition_kind AS cognitionKind, track, project_status AS projectStatus
        FROM entries
        WHERE space = 'main' AND lifecycle = 'active' AND publication = 'published'
          AND form = 'cognition' AND cognition_kind IN ('project', 'domain')
        ORDER BY cognition_kind ASC, id ASC
      `).all();
      for (const r of rows) {
        if (r.cognitionKind === 'domain') {
          activeDomains.push({ id: r.id, title: r.title });
        } else {
          activeProjects.push(r);
          projectTrackById.set(r.id, r.track || 'research');
        }
      }
    } catch {}
  }

  const clampedBatchSize = Math.max(8, Math.min(12, Number(batchSize) || 10));
  const triagedToClassify = [];
  const skipped = [];
  const contextOnly = [];

  const customNoisePatterns = policy?.learning?.customNoisePatterns ?? [];
  for (const rec of records) {
    const existing = stateDb.prepare('SELECT classified_hash, triage_rule_ver FROM corpus_progress WHERE corpus_id = ?').get(rec.corpusId);
    if (existing && existing.classified_hash === rec.contentHash && existing.triage_rule_ver === triageRuleVer) {
      continue;
    }
    const tr = triageCorpusRecord(rec, { triageRuleVer, hasPriorTurn: Boolean(rec.hasPriorTurn), customNoisePatterns });
    if (tr.decision === 'skip') {
      stateDb.prepare(`
        UPDATE corpus_progress
        SET triage_reason = ?, triage_rule_ver = ?, target_zone = 'cold', category_id = 'cold', value_level = 'skip',
            classified_hash = content_hash, classified_at = ?, learn_status = 'skipped', updated_at = ?
        WHERE corpus_id = ?
      `).run(tr.reason, triageRuleVer, now, now, rec.corpusId);
      skipped.push({ corpusId: rec.corpusId, reason: tr.reason });
    } else if (tr.decision === 'cold_archive') {
      stateDb.prepare(`
        UPDATE corpus_progress
        SET triage_reason = ?, triage_rule_ver = ?, target_zone = 'cold', category_id = 'cold', value_level = 'cold_archive',
            sensitivity = 'standard', classified_hash = content_hash, classified_at = ?, learn_status = 'skipped', updated_at = ?
        WHERE corpus_id = ?
      `).run(tr.reason, triageRuleVer, now, now, rec.corpusId);
      skipped.push({ corpusId: rec.corpusId, reason: tr.reason, coldArchive: true });
    } else if (tr.decision === 'context_only' && !tr.canGenerateNegativeFeedback) {
      stateDb.prepare(`
        UPDATE corpus_progress
        SET triage_reason = ?, triage_rule_ver = ?, target_zone = 'cold', category_id = 'cold', value_level = 'skip',
            classified_hash = content_hash, classified_at = ?, learn_status = 'skipped', updated_at = ?
        WHERE corpus_id = ?
      `).run(tr.reason, triageRuleVer, now, now, rec.corpusId);
      contextOnly.push({ corpusId: rec.corpusId, reason: tr.reason });
    } else {
      const fullText = (rec.messages ?? []).map((m) => String(m?.content ?? '')).join('\n');
      const privacyFloor = classifyLocalPrivacyFloor({
        text: fullText,
        privacy: rec.privacy ?? null,
        sensitivity: rec.sensitivity ?? null,
        tags: rec.tags ?? [],
        sourcePath: rec.partRelPath ?? rec.sourcePath ?? null,
        policy,
      });
      triagedToClassify.push({ rec, triage: tr, privacyFloor });
    }
  }

  const classified = [];
  const holds = [];
  const failed = [];
  // Pre-send local privacy & dataAccess gate BEFORE building itemsPrompt or invoking any external model!
  const authorizedToClassify = [];
  for (const entry of triagedToClassify) {
    try {
      assertProfileDataAccess(profile, [{ id: entry.rec.corpusId, privacyFloor: entry.privacyFloor }], {
        recipient: 'classification',
        policy,
      });
      authorizedToClassify.push(entry);
    } catch (authErr) {
      if (authErr?.code === 'DATA_ACCESS_NOT_AUTHORIZED') {
        const cats = (authErr.restrictedCategories ?? []).join(',');
        stateDb.prepare(`
          UPDATE corpus_progress
          SET sensitivity = CASE WHEN ? THEN 'sovereign' ELSE sensitivity END,
              learn_status = 'blocked',
              last_error = ?,
              updated_at = ?
          WHERE corpus_id = ?
        `).run(entry.privacyFloor.isSensitive ? 1 : 0, `DATA_ACCESS_NOT_AUTHORIZED:${cats}`, now, entry.rec.corpusId);
        failed.push({ corpusId: entry.rec.corpusId, errorCode: 'DATA_ACCESS_NOT_AUTHORIZED', restrictedCategories: authErr.restrictedCategories ?? [] });
      } else {
        throw authErr;
      }
    }
  }
  if ((skipped.length > 0 || contextOnly.length > 0) && typeof onBatchDone === 'function') {
    try {
      onBatchDone({
        doneIds: [...skipped.map((x) => x.corpusId), ...contextOnly.map((x) => x.corpusId)],
        holdIds: [],
        failedItems: [],
      });
    } catch {}
  }
  const metrics = {
    requests: 0,
    settledMicros: 0,
    reasoningTokens: 0,
    truncations: 0,
    parseFailures: 0,
  };

  const systemPrompt = buildClassifierSystemPrompt({ activeProjects, activeDomains });

  let cancelled = false;
  let budgetExceeded = false;
  let unconfirmedHold = false;
  let blockedError = null;
  for (let i = 0; i < authorizedToClassify.length; i += clampedBatchSize) {
    if (budgetExceeded || unconfirmedHold || cancelled || blockedError) break;
    if (typeof isCancelled === 'function' && isCancelled()) {
      cancelled = true;
      break;
    }
    let pendingSlice = authorizedToClassify.slice(i, i + clampedBatchSize);

    for (let attemptIdx = 0; attemptIdx <= maxParseRetries && pendingSlice.length > 0; attemptIdx++) {
      if (typeof isCancelled === 'function' && isCancelled()) {
        cancelled = true;
        break;
      }
      const itemsPrompt = pendingSlice.map(({ rec, triage }) => {
        const userText = (rec.messages ?? []).filter((m) => m.role === 'user').map((m) => m.content).join('\n').trim();
        const assistantText = (rec.messages ?? []).filter((m) => m.role === 'assistant').map((m) => m.content).join('\n').trim();
        const toolText = (rec.messages ?? []).filter((m) => m.role === 'tool').map((m) => m.content).join('\n').trim();
        let priorTurnPreview = null;
        if (triage.needsSessionContext && root && indexDb) {
          try {
            const win = loadCorpusSessionWindow(root, indexDb, rec.corpusId, {
              beforeTurns: 1,
              afterTurns: 0,
              maxContextChars: 400,
              profile,
              policy,
              recipient: 'classification',
            });
            if (win?.contextBefore?.length > 0) {
              priorTurnPreview = String(win.contextBefore[0].text ?? '').slice(0, 400);
            }
          } catch {}
        }
        return {
          corpusId: rec.corpusId,
          turnKind: rec.turnKind ?? 'dialogue',
          triageReason: triage.reason,
          needsSessionContext: Boolean(triage.needsSessionContext),
          hasAssistantReply: assistantText.length > 0,
          userPreview: userText.slice(0, 700),
          ...(assistantText ? { assistantPreview: buildHeadTailPreview(assistantText, 400, 400) } : {}),
          ...(toolText ? { toolResultPreview: toolText.slice(0, 300) } : {}),
          ...(priorTurnPreview ? { priorTurnPreview } : {}),
        };
      });

      const fingerprint = sha256Canonical({
        stage: 'classification',
        triageRuleVer,
        attemptIdx,
        items: pendingSlice.map(({ rec }) => [rec.corpusId, rec.contentHash]),
      });
      const opId = `cls-${taskId || 'adhoc'}-${fingerprint.slice(0, 16)}`;

      const messages = [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: JSON.stringify({ items: itemsPrompt }) },
      ];

      const gwRes = await gateway.executeOperation({
        operationId: opId,
        fingerprint,
        taskId,
        origin,
        stage: 'classification',
        profile,
        messages,
        dataAccessMaterials: pendingSlice.map(({ rec, privacyFloor }) => ({ id: rec.corpusId, privacyFloor })),
        policy,
        recipient: 'classification',
        // CRITICAL for DeepSeek-V4.1-Flash-1214 (Eval §4 P0-3): force thinking disabled + tight output budget!
        thinking: 'disabled',
        reasoningEffort: 'none',
        maxOutputTokens,
        responseFormat: 'json_object',
        onCommitLocal: (resp) => {
          const extracted = resp?.parsed
            ? { ok: true, value: resp.parsed }
            : extractJsonObject(resp?.content);
          if (!extracted.ok || !Array.isArray(extracted.value?.items)) {
            const errorCode = resp?.finishReason === 'length' ? 'CLASSIFIER_TRUNCATED' : 'CLASSIFIER_INVALID_JSON';
            return {
              parseOk: false,
              errorCode,
              detail: extracted.ok ? 'Missing items array in classifier JSON.' : extracted.error,
              committedIds: [],
              missingIds: pendingSlice.map(({ rec }) => rec.corpusId),
            };
          }

          const expectedIds = new Set(pendingSlice.map(({ rec }) => rec.corpusId));
          const byId = new Map();
          const duplicateIds = [];
          const unknownIds = [];
          for (const rawItem of extracted.value.items) {
            if (!rawItem || typeof rawItem !== 'object' || typeof rawItem.corpusId !== 'string') continue;
            if (!expectedIds.has(rawItem.corpusId)) {
              unknownIds.push(rawItem.corpusId);
              continue;
            }
            if (byId.has(rawItem.corpusId)) {
              duplicateIds.push(rawItem.corpusId);
              continue;
            }
            byId.set(rawItem.corpusId, rawItem);
          }

          if (duplicateIds.length > 0) {
            return {
              parseOk: false,
              errorCode: 'CLASSIFIER_DUPLICATE_ID',
              detail: `Duplicate corpusId(s) in classifier output: ${duplicateIds.join(', ')}`,
              committedIds: [],
              missingIds: pendingSlice.map(({ rec }) => rec.corpusId),
            };
          }
          if (unknownIds.length > 0) {
            return {
              parseOk: false,
              errorCode: 'CLASSIFIER_UNKNOWN_ID',
              detail: `Unknown corpusId(s) in classifier output: ${unknownIds.join(', ')}`,
              committedIds: [],
              missingIds: pendingSlice.map(({ rec }) => rec.corpusId),
            };
          }

          const committedIds = [];
          const missingIds = [];
          const invalidZoneIds = [];
          for (const { rec, triage, privacyFloor: entryFloor } of pendingSlice) {
            const item = byId.get(rec.corpusId);
            if (!item) {
              // Never silently fall back missing items to general/normal!
              missingIds.push(rec.corpusId);
              continue;
            }
            // Accept both v0.16 multi-label (`zones[]`) and legacy single-label (`zone`)
            let zones = [];
            if (Array.isArray(item.zones)) {
              zones = [...new Set(item.zones.map((z) => String(z ?? '').trim()).filter((z) => VALID_MULTI_ZONES.includes(z) || z === 'cold'))]
                .map((z) => (z === 'cold' ? 'noise' : z));
            } else if (typeof item.zone === 'string' && VALID_TARGET_ZONES.includes(item.zone)) {
              zones = [item.zone === 'cold' ? 'noise' : item.zone];
            } else if (item.valueLevel === 'cold_archive' || item.valueSignal === 'low_noise') {
              zones = ['noise'];
            } else if ((typeof item.categoryId === 'string' && item.categoryId.trim()) || (typeof item.category === 'string' && item.category.trim())) {
              zones = ['knowledge'];
            } else {
              zones = [];
            }

            // Strict validation: `noise` MUST NOT coexist with substantive zones!
            if (zones.includes('noise') && zones.some((z) => SUBSTANTIVE_ZONE_SET.has(z))) {
              invalidZoneIds.push(rec.corpusId);
              missingIds.push(rec.corpusId);
              continue;
            }
            if (zones.length === 0) {
              invalidZoneIds.push(rec.corpusId);
              missingIds.push(rec.corpusId);
              continue;
            }

            const isNoise = zones.length === 1 && zones[0] === 'noise';
            const primaryZone = isNoise ? 'cold' : zones[0];

            // Multi-target project IDs (backward-compatible with single targetProjectId)
            const rawProjIds = Array.isArray(item.targetProjectIds)
              ? item.targetProjectIds
              : (item.targetProjectId ? [item.targetProjectId] : []);
            const targetProjectIds = [...new Set(
              rawProjIds
                .map((pid) => resolveCanonicalProjectId(pid, {
                  activeProjects,
                  projectTrackById,
                  fallbackProjectKey: null,
                }))
                .filter(Boolean),
            )];
            const fallbackProjId = targetProjectIds[0] ?? resolveCanonicalProjectId(null, {
              activeProjects,
              projectTrackById,
              fallbackProjectKey: rec.projectKey,
            });
            const domainHints = Array.isArray(item.domainHints)
              ? [...new Set(item.domainHints.map((d) => String(d ?? '').trim()).filter(Boolean))].slice(0, 10)
              : [];
            const needsPrelearning = Boolean(item.needsPrelearning);
            const rawVal = item.valueSignal ?? item.valueLevel ?? (isNoise ? 'low_noise' : 'normal');
            const valLevel = VALID_VALUE_LEVELS.has(rawVal)
              ? (rawVal === 'low_noise' ? 'cold_archive' : rawVal)
              : (isNoise ? 'cold_archive' : 'normal');
            const isCold = valLevel === 'cold_archive' || isNoise;
            // v0.16: Cancel forced sovereign bypass — ALL substantive items (incl. self/craft) enter formal learning!
            const learnStatus = (valLevel === 'skip' || isCold) ? 'skipped' : 'pending';
            const effectiveTriageReason = isCold ? 'one_off_cold_corpus' : triage.reason;
            const userPreview = (rec.messages ?? []).filter((m) => m.role === 'user').map((m) => m.content).join('\n').slice(0, 700);
            const sensitivity = isCold && !entryFloor?.isSensitive
              ? 'standard'
              : resolveEffectiveSensitivity({
                  zone: primaryZone,
                  targetProjectId: fallbackProjId,
                  rawSensitivity: VALID_SENSITIVITIES.includes(item.sensitivity) ? item.sensitivity : 'standard',
                  textPreview: userPreview,
                  policy,
                  localFloor: entryFloor,
                });
            const tagsJson = JSON.stringify(Array.isArray(item.tags) ? item.tags.map((t) => String(t).trim()).filter(Boolean).slice(0, 10) : []);
            try {
              stateDb.prepare(`
                UPDATE corpus_progress
                SET triage_reason = ?, triage_rule_ver = ?, category_id = ?, target_zone = ?, sensitivity = ?,
                    target_project_id = ?, zones_json = ?, target_project_ids_json = ?, domain_hints_json = ?,
                    needs_prelearning = ?, needs_session_context = ?, tags_json = ?,
                    value_level = ?, classified_hash = ?, classified_at = ?,
                    learn_status = CASE WHEN learned_hash = ? THEN learn_status ELSE ? END,
                    last_error = NULL,
                    updated_at = ?
                WHERE corpus_id = ?
              `).run(
                effectiveTriageReason,
                triageRuleVer,
                primaryZone,
                primaryZone,
                sensitivity,
                fallbackProjId,
                JSON.stringify(zones),
                JSON.stringify(targetProjectIds),
                JSON.stringify(domainHints),
                needsPrelearning ? 1 : 0,
                triage.needsSessionContext ? 1 : 0,
                tagsJson,
                valLevel,
                rec.contentHash,
                now,
                rec.contentHash,
                learnStatus,
                now,
                rec.corpusId,
              );
            } catch {
              stateDb.prepare(`
                UPDATE corpus_progress
                SET triage_reason = ?, triage_rule_ver = ?, category_id = ?, target_zone = ?, sensitivity = ?,
                    target_project_id = ?, tags_json = ?,
                    value_level = ?, classified_hash = ?, classified_at = ?,
                    learn_status = CASE WHEN learned_hash = ? THEN learn_status ELSE ? END,
                    last_error = NULL,
                    updated_at = ?
                WHERE corpus_id = ?
              `).run(
                effectiveTriageReason,
                triageRuleVer,
                primaryZone,
                primaryZone,
                sensitivity,
                fallbackProjId,
                tagsJson,
                valLevel,
                rec.contentHash,
                now,
                rec.contentHash,
                learnStatus,
                now,
                rec.corpusId,
              );
            }
            classified.push({
              corpusId: rec.corpusId,
              zone: primaryZone,
              zones,
              sensitivity,
              targetProjectId: fallbackProjId,
              targetProjectIds,
              domainHints,
              needsPrelearning,
              needsSessionContext: Boolean(triage.needsSessionContext),
              valueLevel: valLevel,
            });
            committedIds.push(rec.corpusId);
          }

          const hasInvalidZones = invalidZoneIds.length > 0;
          return {
            parseOk: missingIds.length === 0,
            errorCode: hasInvalidZones ? 'CLASSIFIER_INVALID_ZONES' : (missingIds.length > 0 ? 'CLASSIFIER_PARTIAL_ITEMS' : null),
            detail: hasInvalidZones
              ? `Invalid zones (noise mixed with substantive or empty) for: ${invalidZoneIds.join(', ')}`
              : (missingIds.length > 0 ? `Missing ${missingIds.length} corpusId(s) in classifier output.` : null),
            committedIds,
            missingIds,
          };
        },
        now,
      });

      metrics.requests += gwRes.externalCalls ?? 0;
      metrics.settledMicros += gwRes.settledMicros ?? 0;
      metrics.reasoningTokens += Number(gwRes.reasoningTokens ?? 0);
      if (gwRes.finishReason === 'length') metrics.truncations++;

      if (gwRes.status === 'unconfirmed_hold') {
        const heldSliceIds = [];
        for (const { rec } of pendingSlice) {
          stateDb.prepare("UPDATE corpus_progress SET learn_status = 'unconfirmed_hold', last_error = ?, updated_at = ? WHERE corpus_id = ?")
            .run(gwRes.errorCode ?? 'DISPATCHED_UNCONFIRMED', now, rec.corpusId);
          holds.push(rec.corpusId);
          heldSliceIds.push(rec.corpusId);
        }
        unconfirmedHold = true;
        if (typeof onBatchDone === 'function') {
          try { onBatchDone({ doneIds: [], holdIds: heldSliceIds, failedItems: [] }); } catch {}
        }
        pendingSlice = [];
        break;
      }

      if (gwRes.status !== 'committed') {
        const errCode = gwRes.errorCode ?? 'CLASSIFIER_GATEWAY_ERROR';
        const batchFailed = [];
        for (const { rec } of pendingSlice) {
          stateDb.prepare('UPDATE corpus_progress SET last_error = ?, updated_at = ? WHERE corpus_id = ?')
            .run(`${errCode}`, now, rec.corpusId);
          const fObj = { corpusId: rec.corpusId, retryable: gwRes.status === 'retry_wait', errorCode: errCode };
          failed.push(fObj);
          batchFailed.push(fObj);
        }
        if (
          errCode === 'BUDGET_EXCEEDED' ||
          errCode === 'HTTP_402_INSUFFICIENT_BALANCE' ||
          errCode === 'HTTP_401' ||
          errCode === 'HTTP_403' ||
          gwRes.status === 'blocked'
        ) {
          if (errCode === 'BUDGET_EXCEEDED') budgetExceeded = true;
          blockedError = errCode;
        }
        if (typeof onBatchDone === 'function') {
          try { onBatchDone({ doneIds: [], holdIds: [], failedItems: batchFailed }); } catch {}
        }
        pendingSlice = [];
        break;
      }

      const summary = gwRes.commitSummary ?? { parseOk: false, errorCode: 'CLASSIFIER_INVALID_JSON', missingIds: pendingSlice.map((x) => x.rec.corpusId) };
      if (summary.parseOk) {
        if (typeof onBatchDone === 'function') {
          try { onBatchDone({ doneIds: summary.committedIds ?? [], holdIds: [], failedItems: [] }); } catch {}
        }
        pendingSlice = [];
        break;
      }

      metrics.parseFailures++;
      const missingSet = new Set(summary.missingIds ?? []);
      const remaining = pendingSlice.filter(({ rec }) => missingSet.has(rec.corpusId));
      if (attemptIdx < maxParseRetries && remaining.length > 0) {
        pendingSlice = remaining;
        continue;
      }

      // Final parse failure: record last_error ONLY, NEVER pollute classified_hash or category_id!
      const batchFailed = [];
      for (const { rec } of remaining) {
        const errText = `${summary.errorCode ?? 'CLASSIFIER_INVALID_JSON'}: ${summary.detail ?? 'parse failed'}`.slice(0, 400);
        stateDb.prepare('UPDATE corpus_progress SET last_error = ?, updated_at = ? WHERE corpus_id = ?')
          .run(errText, now, rec.corpusId);
        const fObj = {
          corpusId: rec.corpusId,
          retryable: true,
          errorCode: summary.errorCode ?? 'CLASSIFIER_INVALID_JSON',
          detail: summary.detail ?? 'Classifier JSON parse failed.',
        };
        failed.push(fObj);
        batchFailed.push(fObj);
      }
      if (typeof onBatchDone === 'function') {
        try {
          onBatchDone({
            doneIds: summary.committedIds ?? [],
            holdIds: [],
            failedItems: batchFailed,
          });
        } catch {}
      }
      pendingSlice = [];
    }
  }

  return { classified, skipped, contextOnly, holds, failed, cancelled, budgetExceeded, unconfirmedHold, blockedError, metrics };
}
