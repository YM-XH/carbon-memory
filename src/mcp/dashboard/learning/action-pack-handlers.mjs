import crypto from 'node:crypto';
import path from 'node:path';
import { resolveLayout } from '../../../core/constants.mjs';
import { ensureDir, readJsonSafe, writeJsonAtomic } from '../../../core/fs-atomic.mjs';
import { resolveRoleModelConfig } from '../../../core/policy.mjs';
import { loadProviderProfile } from '../../../learning/providers.mjs';
import { evaluateFinalLearningSchedule, resolveStage2Backend } from '../../../learning/dreaming.mjs';
import {
  exportFinalLearningPack,
  listFinalLearningPacks,
  recordPackDeliveredEvidence,
  rematerializeStaleCase,
  settleFinalLearningPack,
} from '../../../learning/final-learning.mjs';
import { scanVaultStructuralAnomalies, seedFinalLearningBaseline } from '../../../learning/final-radar.mjs';
import { MEMORY_TARGET_MODES, selectLearningTargets, selectMemoryLearningTargets } from './target-selection.mjs';
import { runAutomaticFinalLearningStage } from './auto-final-stage.mjs';

export async function handleFinalLearningPackAction(args, { root, stateDb, indexDb, host, runtimeDir, deps, policy, ctx }) {
  if (args.action === 'list_packs') {
    return { packs: listFinalLearningPacks(stateDb) };
  }
  if (args.action === 'radar') {
    return { radar: scanVaultStructuralAnomalies(stateDb, indexDb) };
  }
  if (args.action === 'seed_baseline') {
    if (!args.confirmed) throw new Error('标定强模型学习基线需要 confirmed=true。');
    return { baseline: seedFinalLearningBaseline({ stateDb, indexDb }) };
  }
  if (args.action === 'check_schedule') {
    return {
      schedule: evaluateFinalLearningSchedule({
        root,
        stateDb,
        indexDb,
        policy,
        forceRun: Boolean(args.force),
        host,
        runtimeDir,
      }),
    };
  }
  if (args.action === 'run_auto') {
    if (!args.confirmed) throw new Error('启动强模型自动学习需要 confirmed=true。');
    const s2 = resolveStage2Backend(policy, { explicitProfileId: args.recipientProfile || null });
    if (!s2.autoDispatch || !s2.profileId) {
      return {
        ok: false,
        started: false,
        status: 'unavailable',
        reason: s2.reason || 'final_learning_unavailable',
        stage2Backend: s2.backend,
      };
    }
    const flProfile = loadProviderProfile(root, s2.profileId, { host, runtimeDir });
    if (!flProfile) {
      return {
        ok: false,
        started: false,
        status: 'unavailable',
        reason: 'profile_missing',
        profile: s2.profileId,
        stage2Backend: s2.backend,
      };
    }
    const runningFl = [...ctx.learningTasks.values()].find((t) => t && t.mode === 'final_learning' && t.status === 'running');
    if (runningFl) {
      return { ok: false, started: false, status: 'already_running', taskId: runningFl.taskId };
    }
    const sched = evaluateFinalLearningSchedule({
      root, stateDb, indexDb, policy, forceRun: Boolean(args.force), host, runtimeDir,
    });
    const effSubtask = args.subtask || sched.dueStage?.subtask || (policy.dreaming?.finalLearning?.periodicMode === 'scope_rotation' ? 'domain_distillation' : 'vault_atlas_synthesis');
    const effDomain = args.domain ?? (args.subtask ? null : (sched.dueStage?.domain ?? null));
    const effProject = args.project ?? (args.subtask ? null : (sched.dueStage?.project ?? null));
    const effRunId = args.runId ?? (args.subtask ? null : (sched.dueStage?.runId ?? null));
    const effMaxTargets = Number(args.maxTargets) || policy.dreaming?.finalLearning?.maxTargetsPerRun || 25;
    const callOpts = {
      root,
      stateDb,
      indexDb,
      profile: flProfile,
      subtask: effSubtask,
      domain: effDomain,
      project: effProject,
      entryIds: Array.isArray(args.entryIds) ? args.entryIds : null,
      runId: effRunId,
      since: args.since ?? null,
      until: args.until ?? null,
      maxTargets: effMaxTargets,
      force: Boolean(args.force),
      stageOverride: s2.stageOverride ?? null,
      origin: 'manual',
      policy,
      host,
      runtimeDir,
      deps,
    };
    if (args.wait === true) {
      const result = await runAutomaticFinalLearningStage(callOpts);
      return { ok: Boolean(result.ok), started: true, mode: 'final_learning', subtask: effSubtask, profile: flProfile.id, stage2Backend: s2.backend, result };
    }
    runAutomaticFinalLearningStage(callOpts).catch(() => {});
    return {
      ok: true,
      started: true,
      status: 'running',
      mode: 'final_learning',
      subtask: effSubtask,
      domain: effDomain,
      project: effProject,
      profile: flProfile.id,
      stage2Backend: s2.backend,
    };
  }
  const resolveFlRecipient = () => {
    const pid = args.recipientProfile || resolveRoleModelConfig(policy, 'finalLearning')?.profile || policy.dreaming?.sovereignProfile || null;
    return pid ? loadProviderProfile(root, pid, { host, runtimeDir }) : null;
  };
  if (args.action === 'read_evidence') {
    if (!args.packId) throw new Error('缺少 packId。');
    const recipientProfile = resolveFlRecipient();
    return recordPackDeliveredEvidence({
      root, stateDb, indexDb,
      packId: args.packId,
      items: Array.isArray(args.evidenceRefs) ? args.evidenceRefs : [],
      recipientProfile,
      policy, host, runtimeDir,
    });
  }
  if (args.action === 'rematerialize_stale') {
    if (!args.escalationId) throw new Error('缺少 escalationId。');
    return rematerializeStaleCase({
      root, stateDb, indexDb,
      escalationId: args.escalationId,
      host, runtimeDir,
    });
  }
  if (args.action === 'export_pack') {
    const recipientProfile = resolveFlRecipient();
    const res = exportFinalLearningPack({
      root, stateDb, indexDb,
      subtask: args.subtask || 'adjudication',
      caseIds: Array.isArray(args.caseIds) ? args.caseIds : null,
      domain: args.domain ?? null,
      project: args.project ?? null,
      entryIds: Array.isArray(args.entryIds) ? args.entryIds : null,
      runId: args.runId ?? null,
      since: args.since ?? null,
      until: args.until ?? null,
      maxTargets: Number(args.maxTargets) || 40,
      force: Boolean(args.force),
      recipientProfile,
      policy, host, runtimeDir,
    });
    return res;
  }
  if (args.action === 'settle_pack') {
    if (!args.confirmed) throw new Error('结算最终学习任务包需要 confirmed=true。');
    if (!args.packId) throw new Error('缺少 packId。');
    const recipientProfile = resolveFlRecipient();
    const res = settleFinalLearningPack({
      root, stateDb, indexDb,
      packId: args.packId,
      requestId: args.requestId ?? null,
      submission: args.submissionJson,
      recipientProfile,
      allowPartial: Boolean(args.allowPartial),
      policy, host, runtimeDir,
    });
    return res;
  }
  throw new Error(`未知最终学习任务包操作：${args.action}`);
}

export function handleV2Stage4PackAction(args, { root, stateDb, indexDb, host, runtimeDir }) {
  const packMode = args.mode || 'sovereign_synthesis';
  const layout = resolveLayout(root, { host, runtimeDir });
  const plansDir = path.join(layout.runtimeDir, 'plans');
  if (args.action === 'export_pack') {
    const isMemoryMode = MEMORY_TARGET_MODES.has(packMode);
    const targets = isMemoryMode
      ? selectMemoryLearningTargets(root, indexDb, { mode: packMode, projectKey: args.projectKey, categoryId: args.categoryId, all: false, targetCount: 20, host, runtimeDir })
      : selectLearningTargets(stateDb, indexDb, { mode: packMode, projectKey: args.projectKey, categoryId: args.categoryId, targetCount: 20 });
    const packId = `s4pack-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
    const pack = {
      schema: 'ym-stage4-pack-v1',
      packId,
      mode: packMode,
      status: 'exported',
      createdAt: new Date().toISOString(),
      prompt: `请按 YM-memory ARCHITECTURE.md 第 ④ 级 ${packMode} 模式审阅以下 ${targets.length} 条目标，产出合法 target_results / operations / review_flags JSON 后调用 ym_v2_stage4_pack(action="settle_pack") 回填。`,
      targetCount: targets.length,
      targets: targets.map((t) => ({
        id: t.corpusId ?? t.entryId,
        version: t.contentHash ?? t.version,
        space: t.targetKind === 'memory' ? 'main' : 'corpus',
        projectKey: t.projectKey ?? null,
        title: t.title ?? t.previewText ?? t.corpusId,
        ...(t.targetKind === 'memory' ? { body: t.body ?? '' } : {}),
      })),
    };
    ensureDir(plansDir);
    const packPath = path.join(plansDir, `stage4-pack-${packId}.json`);
    writeJsonAtomic(packPath, pack);
    return { pack, packPath };
  }
  if (args.action === 'settle_pack') {
    if (!args.confirmed) throw new Error('回填阶段④任务包结果需要 confirmed=true。');
    const parsed = typeof args.submissionJson === 'string' ? JSON.parse(args.submissionJson) : args.submissionJson;
    if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.operations)) {
      throw new Error('submissionJson 必须包含合法的 target_results / operations / review_flags JSON 对象。');
    }
    const safePackId = args.packId ? String(args.packId).replace(/[^A-Za-z0-9._-]+/g, '_') : null;
    const packPath = safePackId ? path.join(plansDir, `stage4-pack-${safePackId}.json`) : null;
    const existingPack = packPath ? readJsonSafe(packPath, null) : null;
    let settledTargetsCount = 0;
    const nowTs = Date.now();
    if (existingPack && Array.isArray(existingPack.targets) && Array.isArray(parsed.target_results)) {
      const outcomeById = new Map();
      for (const tr of parsed.target_results) {
        if (tr && typeof tr.id === 'string' && ['contributed', 'no_change', 'insufficient_evidence'].includes(tr.outcome)) {
          outcomeById.set(tr.id, tr.outcome);
        }
      }
      for (const t of existingPack.targets) {
        if (t?.space === 'corpus' && t.id && t.version && outcomeById.has(t.id)) {
          const raw = outcomeById.get(t.id);
          const nextSt = raw === 'contributed' ? 'learned' : raw;
          const u = stateDb.prepare(
            'UPDATE corpus_progress SET learn_status = ?, learn_outcome = ?, learned_hash = ?, next_retry_at = NULL, last_error = NULL, updated_at = ? WHERE corpus_id = ? AND content_hash = ?',
          ).run(nextSt, nextSt, t.version, nowTs, t.id, t.version);
          if (u.changes > 0) settledTargetsCount += 1;
        }
      }
    }
    if (packPath && existingPack) {
      writeJsonAtomic(packPath, {
        ...existingPack,
        status: 'settled',
        settledAt: new Date(nowTs).toISOString(),
        settledTargetsCount,
        operationsCount: parsed.operations.length,
        reviewFlagsCount: Array.isArray(parsed.review_flags) ? parsed.review_flags.length : 0,
      });
    }
    return {
      settled: true,
      packId: args.packId ?? null,
      packPath,
      mode: existingPack?.mode ?? packMode,
      settledTargetsCount,
      operationsCount: parsed.operations.length,
      reviewFlagsCount: Array.isArray(parsed.review_flags) ? parsed.review_flags.length : 0,
    };
  }
  throw new Error(`未知阶段④任务包操作：${args.action}`);
}
