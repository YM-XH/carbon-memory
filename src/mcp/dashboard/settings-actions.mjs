import fs from 'node:fs';
import path from 'node:path';
import { resolveLayout } from '../../core/constants.mjs';
import { readJsonSafe, writeJsonAtomic } from '../../core/fs-atomic.mjs';
import { loadPolicy, savePolicy } from '../../core/policy.mjs';
import {
  defaultHttpTransport,
  listProviderProfiles,
  loadProviderProfile,
  resolveStageModelConfig,
  saveProviderProfile,
  STAGE_MODEL_DEFAULTS,
} from '../../learning/providers.mjs';
import { resolveDreamingScheduleSpec, resolveFinalLearningConfig } from '../../learning/dreaming.mjs';
import { resolveAllCorpusSources } from '../../corpus/source-resolver.mjs';
import { launchDreamingCycle } from './learning-actions.mjs';
import {
  deleteCredentialAsync,
  manageScheduledTaskAsync,
  readCredentialAsync,
  runPowerShellAsync,
  writeCredentialAsync,
} from '../../platform/win-powershell.mjs';
import { applySelfUpdate, checkForUpdates, readCachedUpdateStatus } from '../../platform/updater.mjs';
import {
  buildUsageTimeSeries,
  defaultHomes,
  getCredentialStatusCached,
  getDashCtx,
  getDreamTaskName,
  getScheduleStatusCached,
  hashObject,
  invalidateCredCache,
  microsToUsd,
  sanitizeError,
  summarizeUsageFromSqlite,
  usdToMicros,
} from './shared.mjs';

const DAILY_LIMIT_PREFIX = 'dailyCostLimit_';
const MAX_OUTPUT_PREFIX = 'maxOutputTokens_';
const THINKING_PREFIX = 'thinking_';
const EFFORT_PREFIX = 'reasoningEffort_';

const THINKING_TO_LABEL = { enabled: '启用', disabled: '关闭' };
const LABEL_TO_THINKING = { '服务默认': null, '启用': 'enabled', '关闭': 'disabled', '': null, enabled: 'enabled', disabled: 'disabled' };

const PROVIDER_TYPES = [
  {
    id: 'deepseek',
    label: 'DeepSeek (V4.1-Flash-1214)',
    defaultProfileId: 'ds',
    endpoint: 'https://api.deepseek.com/chat/completions',
    outputModes: ['json', 'text'],
    recommendedModels: ['deepseek-flash', 'deepseek-chat', 'deepseek-reasoner'],
    defaultTokens: { outputMode: 'json', maxInputTokens: 160_000, maxOutputTokens: 64_000, contextWindow: 1_048_576, timeoutMs: 240_000 },
    supportsThinking: true,
    supportedEffortLevels: ['low', 'high', 'max'],
    pricePresets: {
      'deepseek-flash': {
        id: 'deepseek-flash-official-peak',
        source: 'https://api-docs.deepseek.com/quick_start/pricing',
        sourceCheckedAt: '2026-12-15T00:00:00.000Z',
        effectiveFrom: '2026-10-17T00:00:00.000Z',
        inputPerMillion: '0.30',
        outputPerMillion: '1.20',
        cachedInputPerMillion: '0.006',
        note: 'DeepSeek-V4.1-Flash-1214 峰时官方价（非峰时半价）',
      },
    },
  },
  {
    id: 'gemini',
    label: 'Google Gemini (OpenAI Compatible)',
    defaultProfileId: 'gemini',
    endpoint: 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions',
    outputModes: ['json', 'text'],
    recommendedModels: ['gemini-4-neon', 'gemini-2.5-flash'],
    defaultTokens: { outputMode: 'json', maxInputTokens: 200_000, maxOutputTokens: 32_768, contextWindow: 1_048_576, timeoutMs: 240_000 },
    supportsThinking: false,
    pricePresets: {
      'gemini-4-neon': {
        id: 'gemini-4-neon',
        source: 'https://ai.google.dev/gemini-api/docs/pricing',
        sourceCheckedAt: '2026-12-12T00:00:00.000Z',
        effectiveFrom: '2026-12-04T00:00:00.000Z',
        inputPerMillion: '3.00',
        outputPerMillion: '15.00',
        cachedInputPerMillion: '0.15',
        note: 'Google Gemini 官网定价',
      },
    },
  },
  {
    id: 'openai',
    label: 'OpenAI',
    defaultProfileId: 'openai',
    endpoint: 'https://api.openai.com/v1/chat/completions',
    outputModes: ['json', 'text'],
    recommendedModels: ['gpt-4.1-mini', 'gpt-4.1'],
    defaultTokens: { outputMode: 'json', maxInputTokens: 128_000, maxOutputTokens: 16_384, contextWindow: 1_048_576, timeoutMs: 180_000 },
    supportsThinking: false,
    pricePresets: {},
  },
  {
    id: 'openai-compatible',
    label: 'OpenAI-Compatible (自定义 HTTPS)',
    defaultProfileId: 'custom',
    endpoint: '',
    outputModes: ['json', 'text'],
    recommendedModels: [],
    defaultTokens: { outputMode: 'json', maxInputTokens: 128_000, maxOutputTokens: 16_384, contextWindow: null, timeoutMs: 180_000 },
    supportsThinking: false,
    pricePresets: {},
  },
];

function profileLabel(p) {
  return `${p.id} · ${p.provider}/${p.model}`;
}

// Plugin settings contract compatible with Codex Desktop & Antigravity settings drawer + DeepSeek-1214 reasoning_effort!
export function buildPluginSettings(root, opts = {}) {
  const profiles = listProviderProfiles(root, opts);
  const policy = loadPolicy(root, opts);
  const activeId = policy.dreaming?.profile ?? profiles[0]?.id ?? null;
  const current = profiles.find((p) => p.id === activeId) ?? null;
  const placeholder = profiles.length ? '未选择' : '暂无模型档案';

  const properties = {
    learningModel: {
      type: 'string',
      title: '自动学习模型',
      enum: [...(!current ? [placeholder] : []), ...profiles.map(profileLabel)],
      description: profiles.length
        ? '选择 Dreaming 与默认学习使用的模型档案。'
        : '请在管理面板的「设置 → 模型」页保存档案。',
    },
    sovereignProfile: {
      type: 'string',
      title: '高能力最终学习模型（可选覆盖）',
      enum: ['仅工作模型写入（禁用后台批处理学习）', ...profiles.map(profileLabel)],
      description: '配置用于最终学习（models.finalLearning / dreaming.sovereignProfile）的外部强模型档案；留空时可通过任务包交由工作模型执行。',
    },
    stage2Backend: {
      type: 'string',
      title: '阶段④强模型后端路由',
      enum: ['auto', 'deepseek_max', 'external_profile', 'work_model'],
      description: 'auto=有 sovereignProfile 则用外部强档案否则导出给工作模型；deepseek_max=DSH 最高推理档 (effort=max)；external_profile=指定强档案；work_model=仅导出任务包给工作模型。',
    },
  };
  const sovProfile = policy.dreaming?.sovereignProfile
    ? profiles.find((p) => p.id === policy.dreaming.sovereignProfile) ?? null
    : null;
  const values = {
    learningModel: current ? profileLabel(current) : placeholder,
    sovereignProfile: sovProfile ? profileLabel(sovProfile) : '仅工作模型写入（禁用后台批处理学习）',
    stage2Backend: ['auto', 'deepseek_max', 'external_profile', 'work_model'].includes(policy.dreaming?.stage2Backend)
      ? policy.dreaming.stage2Backend
      : 'auto',
  };

  if (current) {
    const dailyKey = DAILY_LIMIT_PREFIX + current.id;
    properties[dailyKey] = {
      type: 'string',
      title: '每日费用上限（美元，留空表示不限）',
      maxLength: 32,
      description: '按 UTC 日统计（含 dispatched_unconfirmed 冻结预算）。',
    };
    const dailyUsd = microsToUsd(current.limits?.dayMicros);
    values[dailyKey] = dailyUsd != null ? String(dailyUsd) : '';

    const outKey = MAX_OUTPUT_PREFIX + current.id;
    properties[outKey] = {
      type: 'string',
      title: '输出 Token 上限（档案天花板）',
      maxLength: 16,
      description: 'DeepSeek-V4.1-Flash-1214 建议保留 64000，由分阶段矩阵自动分配（分类 2048 / 正式学习 16384 / 整理 32768）。',
    };
    values[outKey] = String(current.maxOutputTokens ?? 64000);

    if (current.provider === 'deepseek') {
      const thinkKey = THINKING_PREFIX + current.id;
      properties[thinkKey] = {
        type: 'string',
        title: 'DeepSeek 思考模式',
        enum: ['服务默认', '启用', '关闭'],
        description: '分类阶段会自动强制关闭思考；此处控制正式/反馈/整理阶段的默认开关。',
      };
      values[thinkKey] = THINKING_TO_LABEL[current.thinking] ?? '服务默认';

      const effortKey = EFFORT_PREFIX + current.id;
      properties[effortKey] = {
        type: 'string',
        title: 'DeepSeek-1214 推理力度 (reasoning_effort)',
        enum: ['low', 'high', 'max'],
        description: 'formal_learning 默认推荐 high（>=16384 上限零截断），省钱档可选 low。',
      };
      values[effortKey] = current.reasoningEffort ?? policy.learning?.stageConfig?.formal_learning?.reasoningEffort ?? 'high';
    }
  }

  return {
    schema: { type: 'object', properties },
    values,
    layout: [
      { kind: 'group', title: '学习设置', items: Object.keys(properties).map((property) => ({ kind: 'property', property })) },
    ],
  };
}

export function savePluginSetting(root, stateDb, set, opts = {}) {
  if (!set || typeof set !== 'object' || Array.isArray(set)) throw new Error('设置参数必须是对象。');
  const entries = Object.entries(set);
  if (entries.length !== 1) throw new Error('请一次修改一项设置。');
  const [[key, value]] = entries;
  if (['__proto__', 'constructor', 'prototype'].includes(key)) throw new Error('无效的设置字段。');

  const before = buildPluginSettings(root, opts);
  if (key === 'learningModel') {
    const id = String(value).includes(' · ') ? String(value).split(' · ', 1)[0] : String(value);
    const prof = loadProviderProfile(root, id, opts);
    if (!prof) throw new Error(`找不到模型档案 ${id}。`);
    const next = savePolicy(root, { dreaming: { profile: prof.id } }, opts);
    stateDb?.prepare('UPDATE visibility_state SET policy_epoch = ?, updated_at = ? WHERE singleton_id = 1').run(next.policyEpoch, Date.now());
  } else if (key === 'sovereignProfile') {
    const raw = String(value ?? '').trim();
    if (!raw || raw === '仅工作模型写入（禁用后台批处理学习）') {
      const next = savePolicy(root, { dreaming: { sovereignProfile: null }, models: { finalLearning: { profile: null } } }, opts);
      stateDb?.prepare('UPDATE visibility_state SET policy_epoch = ?, updated_at = ? WHERE singleton_id = 1').run(next.policyEpoch, Date.now());
    } else {
      const id = raw.includes(' · ') ? raw.split(' · ', 1)[0] : raw;
      const prof = loadProviderProfile(root, id, opts);
      if (!prof) throw new Error(`找不到模型档案 ${id}。`);
      const next = savePolicy(root, { dreaming: { sovereignProfile: prof.id }, models: { finalLearning: { profile: prof.id } } }, opts);
      stateDb?.prepare('UPDATE visibility_state SET policy_epoch = ?, updated_at = ? WHERE singleton_id = 1').run(next.policyEpoch, Date.now());
    }
  } else if (key === 'stage2Backend' && ['auto', 'deepseek_max', 'external_profile', 'work_model'].includes(value)) {
    const roleBackend = value === 'work_model' ? 'work_model_pack' : value;
    const next = savePolicy(root, { dreaming: { stage2Backend: value }, models: { finalLearning: { backend: roleBackend } } }, opts);
    stateDb?.prepare('UPDATE visibility_state SET policy_epoch = ?, updated_at = ? WHERE singleton_id = 1').run(next.policyEpoch, Date.now());
  } else if (key === 'dreamingEnabled' && typeof value === 'boolean') {
    const next = savePolicy(root, { dreaming: { enabled: value } }, opts);
    stateDb?.prepare('UPDATE visibility_state SET policy_epoch = ?, updated_at = ? WHERE singleton_id = 1').run(next.policyEpoch, Date.now());
  } else if (key === 'formalReasoningEffort' && ['low', 'high', 'max'].includes(value)) {
    const next = savePolicy(root, { learning: { stageConfig: { formal_learning: { reasoningEffort: value } } } }, opts);
    stateDb?.prepare('UPDATE visibility_state SET policy_epoch = ?, updated_at = ? WHERE singleton_id = 1').run(next.policyEpoch, Date.now());
  } else if (key.startsWith(MAX_OUTPUT_PREFIX)) {
    const pid = key.slice(MAX_OUTPUT_PREFIX.length);
    const prof = loadProviderProfile(root, pid, opts);
    if (!prof) throw new Error(`找不到模型档案 ${pid}。`);
    const parsed = Number(String(value).trim());
    if (!Number.isSafeInteger(parsed) || parsed < 256 || parsed > 500_000) throw new Error('输出 Token 上限须为 256 至 500000 的整数。');
    saveProviderProfile(root, { ...prof, maxOutputTokens: parsed }, opts);
  } else if (key.startsWith(THINKING_PREFIX)) {
    const pid = key.slice(THINKING_PREFIX.length);
    const prof = loadProviderProfile(root, pid, opts);
    if (!prof) throw new Error(`找不到模型档案 ${pid}。`);
    if (!Object.hasOwn(LABEL_TO_THINKING, String(value))) throw new Error('DeepSeek 思考模式仅支持 服务默认、启用 或 关闭。');
    saveProviderProfile(root, { ...prof, thinking: LABEL_TO_THINKING[String(value)] }, opts);
  } else if (key.startsWith(EFFORT_PREFIX)) {
    const pid = key.slice(EFFORT_PREFIX.length);
    const prof = loadProviderProfile(root, pid, opts);
    if (!prof) throw new Error(`找不到模型档案 ${pid}。`);
    if (!['low', 'high', 'max'].includes(String(value))) throw new Error('reasoning_effort 仅支持 low / high / max。');
    saveProviderProfile(root, { ...prof, reasoningEffort: String(value) }, opts);
    savePolicy(root, { learning: { stageConfig: { formal_learning: { reasoningEffort: String(value) } } } }, opts);
  } else if (key.startsWith(DAILY_LIMIT_PREFIX)) {
    const pid = key.slice(DAILY_LIMIT_PREFIX.length);
    const prof = loadProviderProfile(root, pid, opts);
    if (!prof) throw new Error(`找不到模型档案 ${pid}。`);
    const micros = usdToMicros(value);
    if (String(value).trim() !== '' && micros === null) throw new Error('请输入有效的非负美元金额，或留空表示不限。');
    saveProviderProfile(root, { ...prof, limits: { ...(prof.limits ?? {}), dayMicros: micros } }, opts);
  } else if (!Object.hasOwn(before.schema.properties, key)) {
    throw new Error('设置项不存在或已变更，请刷新后重试。');
  }
  return { values: buildPluginSettings(root, opts).values };
}

function balanceBaselinesPath(root, opts = {}) {
  const layout = resolveLayout(root, opts);
  return path.join(layout.runtimeDir, 'provider-balance-baselines.json');
}

function readBalanceBaselines(root, opts = {}) {
  return readJsonSafe(balanceBaselinesPath(root, opts), {});
}

function saveBalanceBaseline(root, profileId, entry, opts = {}) {
  const cur = readBalanceBaselines(root, opts);
  const next = { ...(cur && typeof cur === 'object' ? cur : {}) };
  if (entry === null) delete next[profileId];
  else next[profileId] = entry;
  writeJsonAtomic(balanceBaselinesPath(root, opts), next);
  return next;
}

async function fetchDeepSeekBalance(profile, apiKey) {
  const origin = new URL(profile.endpoint || 'https://api.deepseek.com/chat/completions').origin;
  const url = `${origin}/user/balance`;
  const resp = await fetch(url, {
    method: 'GET',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      Accept: 'application/json',
    },
    signal: AbortSignal.timeout(8000),
  });
  if (!resp.ok) {
    const errText = await resp.text().catch(() => '');
    throw new Error(`HTTP ${resp.status}: ${errText.slice(0, 160)}`);
  }
  const data = await resp.json();
  const infos = Array.isArray(data?.balance_infos) ? data.balance_infos : [];
  const primary = infos.find((b) => b.currency === 'CNY') || infos.find((b) => b.currency === 'USD') || infos[0] || {};
  return {
    ok: true,
    available: Boolean(data?.is_available),
    currency: String(primary.currency || 'CNY'),
    totalBalance: primary.total_balance != null ? String(primary.total_balance) : null,
    grantedBalance: primary.granted_balance != null ? String(primary.granted_balance) : null,
    toppedUpBalance: primary.topped_up_balance != null ? String(primary.topped_up_balance) : null,
    balances: infos,
    billingUrl: 'https://platform.deepseek.com/top_up',
  };
}

async function queryAllProviderBalances({ root, stateDb, host, runtimeDir, deps = {}, force = false }) {
  const opts = { host, runtimeDir };
  const ctx = getDashCtx(root);
  const now = Date.now();
  const iso = new Date(now).toISOString();
  const monthPrefix = iso.slice(0, 7);
  const profiles = listProviderProfiles(root, opts);
  const baselines = readBalanceBaselines(root, opts);

  const items = await Promise.all(profiles.map(async (p) => {
    const todaySum = summarizeUsageFromSqlite(stateDb, { period: iso.slice(0, 10), profileId: p.id });
    const monthSum = summarizeUsageFromSqlite(stateDb, { period: monthPrefix, profileId: p.id });
    const todayUsedUsd = Number(((todaySum?.costMicros?.knownTotal || 0) / 1_000_000).toFixed(4));
    const monthUsedUsd = Number(((monthSum?.costMicros?.knownTotal || 0) / 1_000_000).toFixed(4));
    const base = baselines[p.id] ?? null;
    let spentSinceBaselineUsd = 0;
    if (base?.baselineAt && Number.isFinite(Date.parse(base.baselineAt))) {
      const baseMs = Date.parse(base.baselineAt);
      const sinceSum = summarizeUsageFromSqlite(stateDb, { sinceMs: baseMs, profileId: p.id });
      spentSinceBaselineUsd = Number(((sinceSum?.costMicros?.knownTotal || 0) / 1_000_000).toFixed(4));
    }
    const baselineUsd = base && base.baselineUsd != null && Number.isFinite(Number(base.baselineUsd))
      ? Number(base.baselineUsd)
      : null;

    if (p.provider === 'deepseek') {
      const cached = ctx.balanceCache.get(p.id);
      if (!force && cached && now - cached.at < 60_000 && !deps.fetchBalance) {
        return {
          ...cached.value,
          todayUsedUsd,
          monthUsedUsd,
          baselineUsd,
          baselineAt: base?.baselineAt ?? null,
          spentSinceBaselineUsd,
        };
      }
      const cred = await getCredentialStatusCached(root, p.credentialRef ?? p.id, { deps, host, runtimeDir });
      if (!cred?.configured && typeof deps.fetchBalance !== 'function') {
        return {
          profileId: p.id,
          provider: p.provider,
          model: p.model,
          mode: 'live_api',
          ok: false,
          error: '未配置 API Key',
          billingUrl: 'https://platform.deepseek.com/top_up',
          todayUsedUsd,
          monthUsedUsd,
          checkedAt: iso,
        };
      }
      try {
        const live = typeof deps.fetchBalance === 'function'
          ? await deps.fetchBalance(p)
          : await fetchDeepSeekBalance(p, await readCredentialAsync(p.credentialRef ?? p.id));
        const val = {
          profileId: p.id,
          provider: p.provider,
          model: p.model,
          mode: 'live_api',
          ...live,
          todayUsedUsd,
          monthUsedUsd,
          checkedAt: iso,
        };
        if (!deps.fetchBalance) ctx.balanceCache.set(p.id, { value: val, at: now });
        return val;
      } catch (err) {
        return {
          profileId: p.id,
          provider: p.provider,
          model: p.model,
          mode: 'live_api',
          ok: false,
          error: sanitizeError(err),
          billingUrl: 'https://platform.deepseek.com/top_up',
          todayUsedUsd,
          monthUsedUsd,
          checkedAt: iso,
        };
      }
    }

    const billingUrl = p.provider === 'gemini' ? 'https://aistudio.google.com/billing' : '';
    const estimatedRemainingUsd = baselineUsd != null
      ? Number(Math.max(0, baselineUsd - spentSinceBaselineUsd).toFixed(4))
      : null;
    return {
      profileId: p.id,
      provider: p.provider,
      model: p.model,
      mode: 'prepay_ledger',
      ok: true,
      currency: base?.currency || 'USD',
      baselineUsd,
      baselineAt: base?.baselineAt ?? null,
      note: base?.note || (p.provider === 'gemini'
        ? 'Google Gemini API 暂不开放 API Key 直查余额；录入一次 AI Studio 预充基准后自动按本地账本扣减。'
        : '支持录入预充基准按本地账本自动扣减。'),
      spentSinceBaselineUsd,
      estimatedRemainingUsd,
      todayUsedUsd,
      monthUsedUsd,
      billingUrl,
      checkedAt: iso,
    };
  }));

  return { checkedAt: iso, items };
}

export async function handleSettingsAction(name, args, { root, stateDb, indexDb, host, runtimeDir, deps = {} }) {
  const opts = { host, runtimeDir };
  const layout = resolveLayout(root, opts);

  switch (name) {
    case 'ym_settings_read': {
      const policy = loadPolicy(root, opts);
      const list = listProviderProfiles(root, opts);
      const profilesOut = [];
      for (const p of list) {
        const limits = p.limits ?? {};
        const limitsUsd = Object.fromEntries(Object.entries(limits).map(([k, v]) => [k, microsToUsd(v)]));
        const cred = await getCredentialStatusCached(root, p.credentialRef ?? p.id, { deps });
        profilesOut.push({
          config: { ...p, limitsUsd },
          version: hashObject(p),
          credential: cred,
          stageMatrix: Object.fromEntries(
            Object.keys(STAGE_MODEL_DEFAULTS).map((st) => [
              st,
              resolveStageModelConfig(p, st, { policyStageConfig: policy.learning?.stageConfig }),
            ]),
          ),
        });
      }
      const detectedSources = resolveAllCorpusSources({ root, host, runtimeDir });
      return {
        settings: {
          providers: PROVIDER_TYPES,
          defaults: { maxInputTokens: 160_000, maxOutputTokens: 64_000, timeoutMs: 240_000, reasoningEffort: 'high' },
          profiles: profilesOut,
          emptyVersion: hashObject(null),
          policy: policy.dreaming,
          collection: policy.dreaming?.collection,
          policyVersion: hashObject(policy),
          profileChanged: false,
          triggerDefaults: policy.dreaming?.trigger,
          scheduleSupported: process.platform === 'win32' || Boolean(deps.runScheduler),
          credentialPromptSupported: process.platform === 'win32' || Boolean(deps.promptCredential),
          ymCmdPath: path.join(root, 'ym.cmd'),
          defaultHomes: { codex: detectedSources.codex.home, antigravity: detectedSources.antigravity.home },
          detectedSources,
          classifierConfig: {
            profileId: policy.learning?.classifierProfileId ?? policy.dreaming?.profile ?? 'ds',
            batchSize: policy.learning?.classifierBatchSize ?? 10,
          },
          stageConfig: policy.learning?.stageConfig ?? STAGE_MODEL_DEFAULTS,
          models: policy.models ?? null,
          privacy: policy.privacy ?? null,
        },
      };
    }

    case 'ym_profile_save': {
      const raw = args.config;
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('模型档案配置必须是对象。');
      const id = String(raw.id ?? '').trim();
      if (!id || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(id)) throw new Error('档案 ID 须为小写字母/数字/连字符（如 ds、gemini）。');
      const { limitsUsd, apiKey: _drop, ...rest } = raw;
      const limits = { ...(rest.limits ?? {}) };
      if (limitsUsd && typeof limitsUsd === 'object') {
        for (const [k, v] of Object.entries(limitsUsd)) {
          if (v === '' || v === null || v === undefined) {
            limits[k] = null;
          } else {
            const parsed = usdToMicros(v);
            if (parsed === null) throw new Error(`无效费用上限数值（${k}）：${v}`);
            limits[k] = parsed;
          }
        }
      }
      const providerDef = PROVIDER_TYPES.find((p) => p.id === rest.provider);
      const endpoint = typeof rest.endpoint === 'string' && rest.endpoint.trim()
        ? rest.endpoint.trim()
        : (providerDef?.endpoint || '');
      if (!endpoint) throw new Error('模型档案必须配置有效的 HTTPS 接口地址（endpoint）。');
      const nextProfile = {
        ...rest,
        id,
        endpoint,
        credentialRef: rest.credentialRef || id,
        limits,
      };
      saveProviderProfile(root, nextProfile, opts);
      let credentialSaved = false;
      const inlineKey = typeof args.apiKey === 'string' ? args.apiKey.trim() : '';
      if (inlineKey) {
        if (typeof deps.writeCredential === 'function') await deps.writeCredential(nextProfile.credentialRef, inlineKey);
        else await writeCredentialAsync(nextProfile.credentialRef, inlineKey);
        credentialSaved = true;
      }
      invalidateCredCache(root, nextProfile.credentialRef);
      return { result: { id: nextProfile.id, version: hashObject(nextProfile), credentialSaved } };
    }

    case 'ym_profile_delete': {
      if (!args.confirmed) throw new Error('删除模型档案需要 confirmed=true。');
      const id = String(args.profile ?? '').trim();
      const existing = loadProviderProfile(root, id, opts);
      if (!existing) throw new Error(`找不到模型档案 ${id}。`);
      fs.rmSync(path.join(layout.providersDir, `${id}.json`), { force: true });
      let credentialDeleted = false;
      if (args.deleteCredential) {
        if (typeof deps.deleteCredential === 'function') credentialDeleted = await deps.deleteCredential(existing.credentialRef ?? id);
        else credentialDeleted = await deleteCredentialAsync(existing.credentialRef ?? id);
        invalidateCredCache(root, existing.credentialRef ?? id);
      }
      return { result: { id, deleted: true, credentialDeleted } };
    }

    case 'ym_credential_status': {
      const prof = args.profile ? loadProviderProfile(root, args.profile, opts) : null;
      const ref = args.credentialRef || prof?.credentialRef || args.profile || '';
      const credential = await getCredentialStatusCached(root, ref, { force: true, deps });
      return { credential };
    }

    case 'ym_credential_set': {
      const prof = args.profile ? loadProviderProfile(root, args.profile, opts) : null;
      const ref = args.credentialRef || prof?.credentialRef || args.profile;
      if (!ref) throw new Error('保存凭据需要提供 profile 或 credentialRef。');
      if (typeof deps.writeCredential === 'function') await deps.writeCredential(ref, args.apiKey);
      else await writeCredentialAsync(ref, args.apiKey);
      invalidateCredCache(root, ref);
      const credential = await getCredentialStatusCached(root, ref, { force: true, deps });
      return { credential };
    }

    case 'ym_credential_delete': {
      if (!args.confirmed) throw new Error('清除凭据需要 confirmed=true。');
      const prof = args.profile ? loadProviderProfile(root, args.profile, opts) : null;
      const ref = args.credentialRef || prof?.credentialRef || args.profile;
      if (!ref) throw new Error('清除凭据需要提供 profile 或 credentialRef。');
      if (typeof deps.deleteCredential === 'function') await deps.deleteCredential(ref);
      else await deleteCredentialAsync(ref);
      invalidateCredCache(root, ref);
      const credential = await getCredentialStatusCached(root, ref, { force: true, deps });
      return { credential };
    }

    case 'ym_credential_prompt': {
      if (!args.confirmed) throw new Error('弹出凭据录入框需要 confirmed=true。');
      const prof = args.profile ? loadProviderProfile(root, args.profile, opts) : null;
      const ref = String(args.credentialRef || prof?.credentialRef || args.profile || '').trim();
      if (!ref || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(ref)) {
        throw new Error('凭据名称仅允许小写字母、数字和连字符（1–64 字符）。');
      }
      let cancelled = false;
      if (typeof deps.promptCredential === 'function') {
        const pr = await deps.promptCredential(ref);
        if (pr?.cancelled) cancelled = true;
      } else {
        const script = `
Add-Type -AssemblyName Microsoft.VisualBasic
$val = [Microsoft.VisualBasic.Interaction]::InputBox("请输入 ${ref} 的 API Key（将直接加密存入 Windows 凭据管理器）：", "YM-memory 凭据录入", "")
if ([string]::IsNullOrWhiteSpace($val)) { exit 2 }
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
[Console]::Write($val.Trim())
`;
        const res = await runPowerShellAsync(script, { timeoutMs: 120_000 });
        if (res.status === 0 && res.stdout.trim()) {
          await writeCredentialAsync(ref, res.stdout.trim());
        } else {
          cancelled = true;
        }
      }
      invalidateCredCache(root, ref);
      const credential = await getCredentialStatusCached(root, ref, { force: true, deps });
      return { credential, cancelled };
    }

    case 'ym_provider_test': {
      if (!args.confirmed) throw new Error('测试模型连接需要 confirmed=true。');
      const profile = loadProviderProfile(root, args.profile, opts);
      if (!profile) throw new Error(`找不到模型档案 ${args.profile}。`);
      const apiKey = typeof deps.readCredential === 'function'
        ? await deps.readCredential(profile.credentialRef ?? profile.id)
        : await readCredentialAsync(profile.credentialRef ?? profile.id);
      const transport = deps.transport ?? defaultHttpTransport;
      const t0 = Date.now();
      // Full explicit Chinese system prompt + example so DeepSeek-1214 thinking:disabled returns 100% clean JSON!
      const resp = await transport({
        profile,
        apiKey,
        messages: [
          {
            role: 'system',
            content: '你是连通性探测助手。请仅返回一个严格合法的 JSON 对象，不要附加解释或代码围栏。示例：{"ok":true,"status":"ready"}',
          },
          { role: 'user', content: '请回复 {"ok":true,"status":"ready"}' },
        ],
        maxOutputTokens: 128,
        thinking: 'disabled',
        reasoningEffort: 'none',
        responseFormat: 'json_object',
        timeoutMs: 30_000,
      });
      return {
        test: {
          ok: true,
          profile: profile.id,
          model: resp.model ?? profile.model,
          systemFingerprint: resp.systemFingerprint ?? null,
          latencyMs: Date.now() - t0,
          finishReason: resp.finishReason ?? null,
          usage: resp.usage ?? null,
          preview: String(resp.content ?? '').slice(0, 120),
        },
      };
    }

    case 'ym_dreaming_update': {
      let next;
      if (args.action === 'disable') {
        next = savePolicy(root, { dreaming: { enabled: false } }, opts);
      } else {
        const incoming = args.config && typeof args.config === 'object' ? { ...args.config } : {};
        if (incoming.trigger && typeof incoming.trigger === 'object') {
          const trig = { ...incoming.trigger };
          const spec = resolveDreamingScheduleSpec(trig);
          trig.scheduleMode = spec.mode;
          if (spec.mode === 'interval') {
            trig.intervalMinutes = spec.intervalMinutes;
            trig.intervalHours = Number((spec.intervalMinutes / 60).toFixed(4));
            const curCheck = Number(trig.checkMinutes);
            if (!Number.isFinite(curCheck) || curCheck < 1) {
              trig.checkMinutes = Math.max(1, Math.min(15, spec.intervalMinutes));
            } else if (spec.intervalMinutes < curCheck) {
              trig.checkMinutes = Math.max(1, spec.intervalMinutes);
            }
          } else {
            trig.dailyAt = spec.dailyAt;
            trig.intervalMinutes = null;
            trig.intervalHours = null;
          }
          if (trig.idleMinutes !== undefined) {
            trig.idleMinutes = Math.max(0, Math.min(1440, Math.round(Number(trig.idleMinutes) || 0)));
          }
          if (trig.cooldownMinutes !== undefined) {
            trig.cooldownMinutes = Math.max(0, Math.min(1440, Math.round(Number(trig.cooldownMinutes) || 0)));
          }
          incoming.trigger = trig;
        }
        if (incoming.finalLearning && typeof incoming.finalLearning === 'object') {
          const curPolicy = loadPolicy(root, opts);
          const mergedFl = { ...(curPolicy.dreaming?.finalLearning ?? {}), ...incoming.finalLearning };
          const normFl = resolveFinalLearningConfig({ dreaming: { finalLearning: mergedFl } });
          incoming.finalLearning = {
            enabled: normFl.enabled,
            periodicMode: normFl.periodicMode,
            autoAdjudication: normFl.autoAdjudication,
            autoDistillation: normFl.autoDistillation,
            autoSynthesis: normFl.autoSynthesis,
            autoRelearnAudit: normFl.autoRelearnAudit,
            scheduleMode: normFl.scheduleMode,
            dailyAt: normFl.dailyAt,
            intervalHours: normFl.intervalHours,
            cooldownHours: normFl.cooldownHours,
            maxIntervalDays: normFl.maxIntervalDays,
            adjudicationCooldownMinutes: normFl.adjudicationCooldownMinutes,
            minChangedEntries: normFl.minChangedEntries,
            minPressureScore: normFl.minPressureScore,
            maxRunsPerDay: normFl.maxRunsPerDay,
            maxRunsPerMonth: normFl.maxRunsPerMonth,
            monthlyBudgetSoftUsd: normFl.monthlyBudgetSoftUsd,
            maxTargetsPerRun: normFl.maxTargetsPerRun,
            maxReadEntriesPerRun: normFl.maxReadEntriesPerRun,
          };
        }
        const modelsFinalPatch = {};
        if (Object.hasOwn(incoming, 'sovereignProfile')) {
          modelsFinalPatch.profile = incoming.sovereignProfile || null;
        }
        if (incoming.stage2Backend && ['auto', 'deepseek_max', 'external_profile', 'work_model'].includes(incoming.stage2Backend)) {
          modelsFinalPatch.backend = incoming.stage2Backend === 'work_model' ? 'work_model_pack' : incoming.stage2Backend;
        }
        const modelsPatch = Object.keys(modelsFinalPatch).length > 0 ? { finalLearning: modelsFinalPatch } : null;
        next = savePolicy(root, { dreaming: incoming, ...(modelsPatch ? { models: modelsPatch } : {}) }, opts);
      }
      stateDb.prepare('UPDATE visibility_state SET policy_epoch = ?, updated_at = ? WHERE singleton_id = 1').run(next.policyEpoch, Date.now());
      let schedule = await getScheduleStatusCached(root, { force: true, deps });
      // Auto-sync Windows Scheduled Task interval when already installed & owned
      if (args.action !== 'disable' && schedule?.supported && schedule?.installed && schedule?.owned) {
        const spec = resolveDreamingScheduleSpec(next.dreaming?.trigger ?? {});
        const effectiveCheck = spec.mode === 'interval'
          ? Math.max(1, Math.min(Number(next.dreaming?.trigger?.checkMinutes ?? 15), spec.intervalMinutes))
          : Math.max(1, Number(next.dreaming?.trigger?.checkMinutes ?? 15));
        const plan = {
          name: getDreamTaskName(root),
          checkMinutes: effectiveCheck,
          idleMinutes: Math.max(1, Number(next.dreaming?.trigger?.idleMinutes ?? 20)),
          command: process.execPath,
          arguments: `"${path.join(root, 'ym-memory.mjs')}" cli dream run`,
          workingDirectory: root,
        };
        try {
          if (typeof deps.runScheduler === 'function') await deps.runScheduler('Install', plan);
          else await manageScheduledTaskAsync('Install', plan);
          const ctx = getDashCtx(root);
          ctx.schedCache = null;
          schedule = await getScheduleStatusCached(root, { force: true, deps });
        } catch {}
      }
      return { result: next.dreaming, policyVersion: hashObject(next), schedule };
    }

    case 'ym_dreaming_run': {
      if (!args.confirmed) throw new Error('手动触发 Dreaming 需要 confirmed=true。');
      return await launchDreamingCycle({
        root,
        stateDb,
        indexDb,
        idleMs: 999_999_999,
        wait: Boolean(args.wait),
        forceRun: true,
        source: 'manual',
        host,
        runtimeDir,
        deps,
      });
    }

    case 'ym_dreaming_schedule': {
      const taskName = getDreamTaskName(root);
      const policy = loadPolicy(root, opts);
      const spec = resolveDreamingScheduleSpec(policy.dreaming?.trigger ?? {});
      const effectiveCheck = spec.mode === 'interval'
        ? Math.max(1, Math.min(Number(policy.dreaming?.trigger?.checkMinutes ?? 15), spec.intervalMinutes))
        : Math.max(1, Number(policy.dreaming?.trigger?.checkMinutes ?? 15));
      const plan = {
        name: taskName,
        checkMinutes: effectiveCheck,
        idleMinutes: Math.max(1, Number(policy.dreaming?.trigger?.idleMinutes ?? 20)),
        command: process.execPath,
        arguments: `"${path.join(root, 'ym-memory.mjs')}" cli dream run`,
        workingDirectory: root,
      };
      if (args.action === 'status') {
        return { schedule: await getScheduleStatusCached(root, { force: true, deps }) };
      }
      if (!args.confirmed) throw new Error('安装或卸载 Windows 计划任务需要 confirmed=true。');
      const psAction = args.action === 'install' ? 'Install' : 'Uninstall';
      const raw = typeof deps.runScheduler === 'function'
        ? await deps.runScheduler(psAction, plan)
        : await manageScheduledTaskAsync(psAction, plan);
      const ctx = getDashCtx(root);
      ctx.schedCache = null;
      return { schedule: { supported: true, ...raw } };
    }

    case 'ym_provider_balance': {
      const action = args.action || 'query';
      if (action === 'set_baseline') {
        const pid = String(args.profileId || '').trim();
        if (!pid) throw new Error('set_baseline 需要提供 profileId。');
        if (args.baselineUsd === null || args.baselineUsd === undefined || args.baselineUsd === '') {
          saveBalanceBaseline(root, pid, null, opts);
        } else {
          const val = Number(args.baselineUsd);
          if (!Number.isFinite(val) || val < 0) throw new Error('baselineUsd 必须为非负数字。');
          saveBalanceBaseline(root, pid, {
            baselineUsd: Number(val.toFixed(4)),
            currency: String(args.currency || 'USD').trim().toUpperCase(),
            baselineAt: new Date().toISOString(),
            note: String(args.note || '').trim(),
          }, opts);
        }
        const balances = await queryAllProviderBalances({ root, stateDb, host, runtimeDir, deps, force: false });
        return { balances };
      }
      const balances = await queryAllProviderBalances({ root, stateDb, host, runtimeDir, deps, force: Boolean(args.force) });
      return { balances };
    }

    case 'ym_usage_report': {
      const now = Date.now();
      const iso = new Date(now).toISOString();
      const todayStart = new Date(now);
      todayStart.setHours(0, 0, 0, 0);
      let period = null;
      let sinceMs = null;
      let untilMs = null;
      let chartDays = 7;
      if (args.period === 'today') {
        period = iso.slice(0, 10);
        chartDays = 7;
      } else if (args.period === '7d') {
        sinceMs = todayStart.getTime() - 6 * 86_400_000;
        chartDays = 7;
      } else if (args.period === '30d') {
        sinceMs = todayStart.getTime() - 29 * 86_400_000;
        chartDays = 14;
      } else if (args.period === 'month') {
        period = iso.slice(0, 7);
        chartDays = 14;
      } else {
        chartDays = 14;
      }
      const summary = summarizeUsageFromSqlite(stateDb, {
        period,
        sinceMs,
        untilMs,
        profileId: args.profile ?? null,
        provider: args.provider ?? null,
        model: args.model ?? null,
      });
      const series = buildUsageTimeSeries(stateDb, {
        chartDays,
        heatmapWeeks: 10,
        profileId: args.profile ?? null,
        provider: args.provider ?? null,
        model: args.model ?? null,
        now,
      });

      // Breakdown by profile & provider/model
      const allProfiles = listProviderProfiles(root, opts);
      const profileBreakdown = allProfiles.map((p) => ({
        profileId: p.id,
        provider: p.provider,
        model: p.model,
        ...summarizeUsageFromSqlite(stateDb, { period, sinceMs, untilMs, profileId: p.id }),
      }));
      const distinctModels = stateDb.prepare('SELECT DISTINCT provider, model FROM usage_attempts').all();
      const models = distinctModels.map((m) => ({
        provider: m.provider,
        model: m.model,
        ...summarizeUsageFromSqlite(stateDb, { period, sinceMs, untilMs, provider: m.provider, model: m.model }),
      }));
      const rangeEnd = series.dailySeries.at(-1)?.date ?? iso.slice(0, 10);
      const rangeStart = args.period === 'today'
        ? rangeEnd
        : args.period === '7d'
          ? series.dailySeries[0]?.date
          : args.period === '30d'
            ? new Date(sinceMs).toISOString().slice(0, 10)
            : args.period === 'month'
              ? `${iso.slice(0, 7)}-01`
              : (series.heatmap[0]?.date ?? rangeEnd);

      return {
        usage: {
          ...summary,
          period: args.period,
          dateRange: { start: rangeStart, end: rangeEnd },
          chartDays,
          dailySeries: series.dailySeries,
          heatmap: series.heatmap,
          timezone: 'UTC',
          filterScope: args.profile ? 'profile' : (args.provider || args.model) ? 'provider-model' : 'all',
          filterLabel: args.profile || [args.provider, args.model].filter(Boolean).join(' · ') || '全部记录',
          unattributedModelRequests: 0,
          models,
          profiles: profileBreakdown,
        },
      };
    }

    case 'ym_plugin_update': {
      const action = args.action || 'status';
      const policy = loadPolicy(root, opts);
      const updaterDeps = deps?.updater ?? {};
      if (action === 'status') {
        return { update: readCachedUpdateStatus(root, { policy, host: opts.host, runtimeDir: opts.runtimeDir, deps: updaterDeps }) };
      }
      if (action === 'check') {
        const update = await checkForUpdates({
          root,
          policy,
          host: opts.host,
          runtimeDir: opts.runtimeDir,
          force: Boolean(args.force),
          channel: args.channel ?? null,
          deps: updaterDeps,
        });
        return { update };
      }
      if (action === 'config') {
        const patchUpdates = {};
        if (typeof args.enabled === 'boolean') patchUpdates.enabled = args.enabled;
        if (typeof args.autoUpdate === 'boolean') patchUpdates.autoUpdate = args.autoUpdate;
        if (args.channel && ['auto', 'stable', 'beta'].includes(args.channel)) patchUpdates.channel = args.channel;
        const nextPolicy = savePolicy(root, { updates: patchUpdates }, opts);
        const update = readCachedUpdateStatus(root, { policy: nextPolicy, host: opts.host, runtimeDir: opts.runtimeDir, deps: updaterDeps });
        return { ok: true, update };
      }
      if (action === 'apply') {
        if (!args.dryRun && args.confirmed !== true) {
          throw Object.assign(new Error('执行自动更新需要显式确认（confirmed=true）。'), { code: 'CONFIRMATION_REQUIRED' });
        }
        const updateResult = await applySelfUpdate({
          root,
          policy,
          host: opts.host,
          runtimeDir: opts.runtimeDir,
          force: Boolean(args.force),
          dryRun: Boolean(args.dryRun),
          channel: args.channel ?? null,
          deps: updaterDeps,
        });
        const update = readCachedUpdateStatus(root, { policy, host: opts.host, runtimeDir: opts.runtimeDir, deps: updaterDeps });
        return { ok: Boolean(updateResult.ok), updateResult, update };
      }
      throw new Error(`未知的更新操作：${action}`);
    }

    default:
      return undefined;
  }
}
