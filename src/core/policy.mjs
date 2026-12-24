import os from 'node:os';
import { getDeviceId, resolveLayout } from './constants.mjs';
import { readJsonSafe, writeJsonAtomic } from './fs-atomic.mjs';

export function defaultPolicy(host = os.hostname()) {
  return {
    schema: 'ym-policy-v1',
    activeWriterHost: getDeviceId(host),
    writerEpoch: 1,
    policyEpoch: 1,
    access: {
      defaultLimit: 10,
      maxTokensDefault: 2400,
      sessionContextMaxChars: 6000,
    },
    search: {
      rrfK: 60,
      recallWeights: {
        strong: { original: 1.0, short: 0.75, alias: 0.55, concept: 0.45 },
        weak: { original: 0.30, short: 1.0, alias: 0.90, concept: 0.85 },
        zero: { original: 0.0, short: 1.0, alias: 0.95, concept: 0.90 },
      },
      fieldWeights: {
        title: 6.0,
        alias: 4.5,
        concept: 3.2,
        param: 5.5,
        tag: 4.0,
        purpose: 2.6,
        body: 1.0,
      },
      paramExactBoost: 1.35,
      paramConflictPenalty: 0.72,
      crossDomainTopCutoff: 3,
    },
    models: {
      classification: { profile: 'ds' },
      prelearning: { profile: 'ds' },
      formalLearning: { profile: 'ds' },
      finalLearning: { backend: 'auto', profile: null, fallbackToWorkModelPack: false },
    },
    privacy: {
      sensitivePatterns: [],
      defaultCorpusPrivacy: 'private',
    },
    updates: {
      enabled: true,
      autoUpdate: true,
      channel: 'auto', // 'auto' | 'stable' | 'beta'
      repo: 'YM-XH/carbon-memory',
      checkIntervalHours: 24,
    },
    customTracks: [],
    dreaming: {
      enabled: true,
      profile: 'ds',
      sovereignProfile: null,
      stage2Backend: 'auto',
      allowRemote: true,
      includeMemoryContext: true,
      useFeedbackTriggers: true,
      useCollectedWork: true,
      singleStageDefault: true,
      workModes: ['incremental'],
      workPlatforms: ['codex', 'antigravity'],
      finalLearning: {
        enabled: false,
        periodicMode: 'vault_atlas',
        autoAdjudication: true,
        autoDistillation: true,
        autoSynthesis: true,
        autoRelearnAudit: true,
        scheduleMode: 'daily',
        dailyAt: '03:30',
        intervalHours: 24,
        cooldownHours: 168,
        maxIntervalDays: 14,
        adjudicationCooldownMinutes: 15,
        minChangedEntries: 8,
        minPressureScore: 30,
        maxRunsPerDay: 1,
        maxRunsPerMonth: 4,
        monthlyBudgetSoftUsd: 10,
        maxTargetsPerRun: 25,
        maxReadEntriesPerRun: 15,
      },
      trigger: {
        thresholdEnabled: true,
        scheduleEnabled: true,
        retryEnabled: true,
        scheduleMode: 'interval',
        workItems: 3,
        feedbackItems: 5,
        idleMinutes: 20,
        checkMinutes: 15,
        dailyAt: '03:00',
        maxRunsPerDay: 100,
        cooldownMinutes: 60,
        maxMaterials: 50,
        intervalMinutes: 360,
        intervalHours: 6,
      },
      collection: {
        enabled: true,
        checkMinutes: 15,
        maxFilesPerRun: 500,
        sources: {
          codex: { enabled: true, home: null },
          antigravity: { enabled: true, home: null },
        },
      },
    },
    learning: {
      triageRuleVer: 3,
      classifierBatchSize: 10,
      usePrelearningThreshold: 30,
      autoPrelearningMinItems: 30,
      autoPrelearningLargeVolume: 50,
      sessionQuiescenceMinutes: 45,
      maxActiveSessionPendingTurns: 15,
      sessionConsolidationMaxTurns: 8,
      sessionConsolidationMaxTokens: 16000,
      draftTtlHours: 720,
      reviseMaxShrinkRatio: 0.25,
      peerSelectionLimit: 10,
      peerSelectionBudgetTokens: 1200,
      apecTriggerRatio: 0.55,
      pecTriggerRatio: 0.79,
      sessionIdleRolloverMinTurnsTokens: 4000,
      providerCacheTtlMs: {
        gemini: 5 * 60_000,
        anthropic: 5 * 60_000,
        openai: 10 * 60_000,
        deepseek: 15 * 60_000,
        default: 10 * 60_000,
      },
      maxRepeatedFailFingerprint: 3,
      stallTurnLimit: 2,
      maxValidationErrors: 3,
      maxToolTurns: 12,
      stageConfig: {
        classification: { thinking: 'disabled', reasoningEffort: 'none', maxOutputTokens: 2048, batchSize: 10 },
        prelearning: { thinking: 'enabled', reasoningEffort: 'low', maxOutputTokens: 16384, multiTargetMaxOutputTokens: 24576, batchSize: 3 },
        alias_backfill: { thinking: 'disabled', reasoningEffort: 'none', maxOutputTokens: 4096, batchSize: 10 },
        formal_learning: { thinking: 'enabled', reasoningEffort: 'high', maxOutputTokens: 16384, multiTargetMaxOutputTokens: 24576, batchSize: 2 },
        feedback_learning: { thinking: 'enabled', reasoningEffort: 'high', maxOutputTokens: 16384, batchSize: 2 },
        sovereign_synthesis: { thinking: 'enabled', reasoningEffort: 'high', maxOutputTokens: 16384, batchSize: 1 },
        timeline_consolidation: { thinking: 'enabled', reasoningEffort: 'high', maxOutputTokens: 32768, batchSize: 4 },
        knowledge_distillation: { thinking: 'enabled', reasoningEffort: 'high', maxOutputTokens: 32768, batchSize: 4 },
        final_learning: { thinking: 'enabled', reasoningEffort: 'high', maxOutputTokens: 32768, batchSize: 1 },
        session_compaction: { thinking: 'enabled', reasoningEffort: 'low', maxOutputTokens: 8192 },
      },
    },
  };
}

export function defaultConceptLexicon() {
  return {
    schema: 'ym-concept-lexicon-v1',
    updatedAt: new Date().toISOString(),
    concepts: [
      {
        id: 'gpu-oom-tiling',
        colloquial: ['显存爆了', '显存不够', '爆显存', '内存溢出', '显卡扛不住', '跑着跑着炸了', '卡死崩了'],
        terms: ['OOM', 'VRAM', '8GB', 'tiling', '分块', '显存驻留', 'sample block', 'center block', 'batch'],
      },
      {
        id: 'gpu-slow-speed',
        colloquial: ['越跑越慢', '突然变慢', '比以前慢', '比CPU还慢', '速度慢', '加速没用', '没变快', '耗时暴涨'],
        terms: ['CUDA', 'bottleneck', 'latency', 'throughput', 'kernel', 'GPU', 'CPU'],
      },
      {
        id: 'latex-figures-paper',
        colloquial: ['图太丑', '坐标轴歪了', '纵轴文字', '论文排版', '审稿意见', '公式编号', '编译报错'],
        terms: ['LaTeX', 'ylabel', 'subfigure', 'caption', '审稿', 'proof', 'convergence'],
      },
      {
        id: 'memory-retrieval-failure',
        colloquial: ['搜不到', '记不住', '老毛病又犯了', '说过不要了还推荐', '乱推荐', '答非所问', '忘了进度'],
        terms: ['memory_search', 'memory_feedback', 'revoked', 'refutes', 'aliases', 'task_context', 'useState', 'Recall@3'],
      },
      {
        id: 'sync-conflict-crash',
        colloquial: ['云盘冲突', '同步乱了', '断电丢数据', '重发扣双倍钱', '重复扣费', '数据库锁死'],
        terms: ['quarantine', 'WAL', 'dispatched_unconfirmed', 'version_conflict', 'SQLite', 'snapshot', 'lease'],
      },
      {
        id: 'git-push-sync',
        colloquial: ['推不上去', '同步失败', '合并冲突', '提交乱了', '别强推'],
        terms: ['git push', 'ff-only', 'no-force', 'commit', 'branch', 'worktree', 'gitignore'],
      },
    ],
  };
}

function deepMerge(base, patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return base;
  const out = { ...base };
  for (const [k, v] of Object.entries(patch)) {
    if (v && typeof v === 'object' && !Array.isArray(v) && base[k] && typeof base[k] === 'object' && !Array.isArray(base[k])) {
      out[k] = deepMerge(base[k], v);
    } else if (v !== undefined) {
      out[k] = v;
    }
  }
  return out;
}

export function loadPolicy(root, opts = {}) {
  const layout = resolveLayout(root, opts);
  const base = defaultPolicy(opts.host);
  const existing = readJsonSafe(layout.policyFile, null);
  return existing ? deepMerge(base, existing) : base;
}

// One-shot legacy policy mapper (v0.15 -> v0.16 unified `models.*`).
// Never expands uncertain data authorizations automatically.
export function migrateLegacyPolicy(rawPolicy = {}, host = os.hostname()) {
  const src = rawPolicy && typeof rawPolicy === 'object' ? JSON.parse(JSON.stringify(rawPolicy)) : {};
  const base = defaultPolicy(host);
  const legacyDream = src.dreaming ?? {};
  const defaultProfile = legacyDream.profile ?? src.profile ?? base.models.formalLearning.profile;
  const classProf = legacyDream.classificationProfile ?? src.classificationProfile ?? defaultProfile;
  const preProf = legacyDream.prelearningProfile ?? src.prelearningProfile ?? defaultProfile;
  const finalProf = legacyDream.sovereignProfile ?? src.sovereignProfile ?? null;
  const rawBackend = legacyDream.stage2Backend ?? src.stage2Backend ?? 'auto';
  const mappedBackend = rawBackend === 'work_model'
    ? 'work_model_pack'
    : (['auto', 'external_profile', 'work_model_pack'].includes(rawBackend) ? rawBackend : 'auto');

  const next = deepMerge(base, src);
  next.models = {
    classification: { profile: src.models?.classification?.profile ?? classProf },
    prelearning: { profile: src.models?.prelearning?.profile ?? preProf },
    formalLearning: { profile: src.models?.formalLearning?.profile ?? defaultProfile },
    finalLearning: {
      backend: src.models?.finalLearning?.backend ?? mappedBackend,
      profile: src.models?.finalLearning?.profile ?? finalProf,
      fallbackToWorkModelPack: Boolean(src.models?.finalLearning?.fallbackToWorkModelPack ?? false),
    },
  };
  next.privacy = {
    sensitivePatterns: Array.isArray(src.privacy?.sensitivePatterns) ? [...src.privacy.sensitivePatterns] : [],
    defaultCorpusPrivacy: src.privacy?.defaultCorpusPrivacy ?? 'private',
  };
  next.customTracks = Array.isArray(src.customTracks) ? [...src.customTracks] : [];
  next.policyEpoch = (Number(src.policyEpoch) || 1) + 1;

  const mappings = [
    { from: 'dreaming.profile', to: 'models.formalLearning.profile', value: next.models.formalLearning.profile },
    { from: 'classificationProfile', to: 'models.classification.profile', value: next.models.classification.profile },
    { from: 'prelearningProfile', to: 'models.prelearning.profile', value: next.models.prelearning.profile },
    { from: 'dreaming.sovereignProfile', to: 'models.finalLearning.profile', value: next.models.finalLearning.profile },
    { from: 'dreaming.stage2Backend', to: 'models.finalLearning.backend', value: next.models.finalLearning.backend },
  ];
  return {
    snapshotBefore: src,
    policy: next,
    mappings,
  };
}

export function resolveRoleModelConfig(policy = {}, role = 'formalLearning') {
  const m = policy?.models ?? {};
  const dream = policy?.dreaming ?? {};
  if (role === 'classification') {
    return { role, profile: m.classification?.profile ?? dream.classificationProfile ?? dream.profile ?? 'ds' };
  }
  if (role === 'prelearning') {
    return { role, profile: m.prelearning?.profile ?? dream.prelearningProfile ?? dream.profile ?? 'ds' };
  }
  if (role === 'finalLearning') {
    return {
      role,
      backend: m.finalLearning?.backend ?? dream.stage2Backend ?? 'auto',
      profile: m.finalLearning?.profile ?? dream.sovereignProfile ?? null,
      fallbackToWorkModelPack: Boolean(m.finalLearning?.fallbackToWorkModelPack ?? false),
    };
  }
  return { role: 'formalLearning', profile: m.formalLearning?.profile ?? dream.profile ?? 'ds' };
}

export function savePolicy(root, patch, opts = {}) {
  const layout = resolveLayout(root, opts);
  const current = loadPolicy(root, opts);
  const next = deepMerge(current, patch);
  next.policyEpoch = (Number(current.policyEpoch) || 1) + 1;
  writeJsonAtomic(layout.policyFile, next);
  return next;
}

export function switchActiveWriterHost(root, newHost, opts = {}) {
  const current = loadPolicy(root, opts);
  return savePolicy(root, {
    activeWriterHost: getDeviceId(newHost),
    writerEpoch: (Number(current.writerEpoch) || 1) + 1,
  }, opts);
}

export function loadConceptLexicon(root, opts = {}) {
  const layout = resolveLayout(root, opts);
  const existing = readJsonSafe(layout.conceptLexiconFile, null);
  if (existing && Array.isArray(existing.concepts)) return existing;
  return defaultConceptLexicon();
}

export function ensureDefaultConfigs(root, opts = {}) {
  const layout = resolveLayout(root, opts);
  const policy = loadPolicy(root, opts);
  if (!readJsonSafe(layout.policyFile, null)) {
    writeJsonAtomic(layout.policyFile, policy);
  }
  const lexicon = loadConceptLexicon(root, opts);
  if (!readJsonSafe(layout.conceptLexiconFile, null)) {
    writeJsonAtomic(layout.conceptLexiconFile, lexicon);
  }
  return { policy, lexicon };
}
