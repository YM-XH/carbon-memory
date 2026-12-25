// Single Source of Truth (SSOT) for ALL 8 Core Work MCP Tools + Dashboard/Settings App Tools
// + OpenAI / DeepSeek / Gemini Learner Tool Schemas (Spec §3.3 & Phase 2.2)

export const DASHBOARD_URI = 'ui://ym-memory/dashboard';
export const DASHBOARD_MIME = 'text/html;profile=mcp-app';
export const DASHBOARD_ENTRYPOINTS = ['global', 'thread'];
export const ANTIGRAVITY_DASHBOARD_UI = {
  entrypoints: [
    { type: 'aux_pane', title: 'YM-memory' },
    { type: 'global', title: 'YM-memory' },
  ],
};

const localRead = { readOnlyHint: true, openWorldHint: false };
const localWrite = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };
const appOnlyMeta = { ui: { visibility: ['app'] } };

const locatorSchema = {
  type: 'object',
  properties: {
    ref: {
      type: 'string',
      maxLength: 64,
      description: '仅填本会话已返回的短引用（M#/C#/F#），切勿填永久条目 ID；按永久 ID 读取请改填 space + id。',
    },
    space: { type: 'string', maxLength: 64, description: '目标空间（默认 main；语料为 corpus，反馈为 feedback）。' },
    id: { type: 'string', maxLength: 160, description: '永久条目 ID（如 demo-project、@core、@workspace 或 @zone:project；@workspace 仅在宿主支持 MCP roots 时自动解析当前工作区项目）。' },
    version: { type: 'string', maxLength: 128, description: '可选精确版本 SHA-256。' },
  },
  additionalProperties: false,
};

const filterSchema = {
  type: 'object',
  properties: {
    spaces: { type: 'array', items: { type: 'string', maxLength: 64 }, maxItems: 8 },
    forms: { type: 'array', items: { type: 'string', enum: ['cognition', 'memory', 'skill'] }, maxItems: 3 },
    types: {
      type: 'array',
      items: {
        type: 'string',
        enum: ['knowledge', 'experience', 'decision', 'rule', 'idea', 'preference', 'principle', 'role', 'constraint', 'core', 'domain', 'project', 'skill'],
      },
      maxItems: 16,
    },
    knowledgeKinds: {
      type: 'array',
      items: { type: 'string', enum: ['theory', 'method', 'benchmark', 'engineering', 'fact', 'concept'] },
      maxItems: 6,
    },
    zones: {
      type: 'array',
      items: { type: 'string', enum: ['self', 'project', 'knowledge', 'idea', 'craft'] },
      maxItems: 5,
    },
    tracks: {
      type: 'array',
      items: { type: 'string', maxLength: 48 },
      maxItems: 8,
    },
    projectStatuses: {
      type: 'array',
      items: { type: 'string', enum: ['active', 'parked', 'planned', 'done'] },
      maxItems: 4,
    },
    publication: { type: 'array', items: { type: 'string', enum: ['published', 'candidate', 'archived'] }, maxItems: 3 },
    verification: { type: 'array', items: { type: 'string', enum: ['verified', 'to_verify', 'not_applicable', 'unknown'] }, maxItems: 4 },
    within: { oneOf: [{ type: 'string', maxLength: 160 }, { type: 'array', items: { type: 'string', maxLength: 160 }, maxItems: 8 }] },
    includeHistory: { type: 'boolean' },
    includeHistorical: { type: 'boolean' },
  },
  additionalProperties: false,
};

// EXACT 8 Core Work MCP Tools per Spec §3.3
export const CORE_WORK_TOOL_SCHEMAS = [
  {
    name: 'memory_catalog',
    title: '浏览记忆目录与关系',
    description: '浏览纯 5+1 顶层分区目录（@zone:self|project|knowledge|idea|craft）、按轨道与状态分组的项目清单、项目时间轴节点与双向有向图关系（view="relations"）。',
    annotations: localRead,
    inputSchema: {
      type: 'object',
      properties: {
        task: { type: 'string', maxLength: 160 },
        nodes: { type: 'array', items: locatorSchema, maxItems: 20 },
        view: { type: 'string', enum: ['children', 'relations'] },
        filter: filterSchema,
        conditions: { type: 'object' },
        limit: { type: 'integer', minimum: 1, maximum: 50 },
        maxTokens: { type: 'integer', minimum: 100, maximum: 32000 },
        cursor: { type: 'string', maxLength: 128 },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'memory_search',
    title: '检索长期记忆与语料',
    description: '参数与平台条件感知检索 + 纯 5+1 分层返回（layers + coldFallbackItems 自动冷层探测），支持单查或工作端分组查询（queries + merge），返回精确版本短引用、5+1 字段、useState 与冲突明细。',
    annotations: localRead,
    inputSchema: {
      type: 'object',
      properties: {
        task: { type: 'string', maxLength: 160 },
        query: { type: 'string', maxLength: 600 },
        source: { type: 'string', enum: ['memory', 'corpus', 'all'] },
        filter: filterSchema,
        corpusFilters: {
          type: 'object',
          properties: {
            projectKeys: { type: 'array', items: { type: 'string', maxLength: 128 }, maxItems: 16 },
            categoryIds: { type: 'array', items: { type: 'string', maxLength: 128 }, maxItems: 16 },
            tags: { type: 'array', items: { type: 'string', maxLength: 64 }, maxItems: 16 },
            after: { type: 'string', maxLength: 64 },
            before: { type: 'string', maxLength: 64 },
          },
          additionalProperties: false,
        },
        queries: {
          type: 'array',
          minItems: 1,
          maxItems: 6,
          items: {
            type: 'object',
            properties: {
              key: { type: 'string', maxLength: 64 },
              query: { type: 'string', maxLength: 600 },
              filter: filterSchema,
              limit: { type: 'integer', minimum: 1, maximum: 50 },
            },
            required: ['key', 'query'],
            additionalProperties: false,
          },
        },
        merge: {
          type: 'array',
          minItems: 1,
          maxItems: 3,
          items: {
            type: 'object',
            properties: {
              keys: { type: 'array', items: { type: 'string', maxLength: 64 }, minItems: 2, maxItems: 2 },
              limit: { type: 'integer', minimum: 1, maximum: 50 },
            },
            required: ['keys'],
            additionalProperties: false,
          },
        },
        conditions: { type: 'object' },
        limit: { type: 'integer', minimum: 1, maximum: 50 },
        maxTokens: { type: 'integer', minimum: 100, maximum: 32000 },
        cursor: { type: 'string', maxLength: 128 },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'memory_read',
    title: '精确读取记忆、任务进度与历史',
    description: '按码点区间读取正文或 Skill 部件；支持 section="task_context" 一键聚合项目最新工作进度+有效决策+反例避坑清单+待补证缺口，支持 claim O(1) 定位语料区间，以及 provenance/updates/history。',
    annotations: localRead,
    inputSchema: {
      type: 'object',
      properties: {
        task: { type: 'string', maxLength: 160 },
        conditions: { type: 'object' },
        maxTokens: { type: 'integer', minimum: 100, maximum: 32000 },
        cursor: { type: 'string', maxLength: 128 },
        workspaceRoot: { type: 'string', maxLength: 400, description: '可选本地工作区根路径，用于 task_context 只读核对 artifactDigests 内容哈希是否漂移。' },
        includeCompleted: { type: 'boolean', description: 'task_context 是否同时展开历史已完成工作项（默认 false 仅返回活跃项与完成计数）。' },
        items: {
          type: 'array',
          minItems: 1,
          maxItems: 20,
          items: {
            type: 'object',
            properties: {
              target: locatorSchema,
              section: { type: 'string', enum: ['body', 'task_context', 'provenance', 'updates', 'history'] },
              view: { type: 'string', enum: ['learning', 'raw'] },
              part: { type: 'string', maxLength: 256 },
              range: {
                type: 'object',
                properties: {
                  start: { type: 'integer', minimum: 0 },
                  end: { type: 'integer', minimum: 0 },
                },
                required: ['start', 'end'],
                additionalProperties: false,
              },
              claim: { type: 'string', minLength: 2, maxLength: 240 },
              sourceOffset: { type: 'integer', minimum: 0 },
              contextWindow: { type: 'boolean', description: '语料读取时是否附带同会话相邻轮次只读上下文（不计入目标覆盖码点）。' },
              beforeTurns: { type: 'integer', minimum: 0, maximum: 10 },
              afterTurns: { type: 'integer', minimum: 0, maximum: 10 },
              maxContextChars: { type: 'integer', minimum: 200, maximum: 24000 },
            },
            required: ['target'],
            additionalProperties: false,
          },
        },
      },
      required: ['items'],
      additionalProperties: false,
    },
  },
  {
    name: 'memory_remember',
    title: '用户明确维护记忆（即时生效）',
    description: '仅在用户明确要求创建、修改、停用或解除保护时调用。action 必填：create | update | deactivate | release_protection。即时写入正式库并自动标记 user_maintained、留不可变快照与事后审计记录；不再接受旧 recordKind（如 candidate_memory / work_progress）。',
    annotations: localWrite,
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['create', 'update', 'deactivate', 'release_protection'],
          description: '明确维护动作：create（新建）/ update（修订）/ deactivate（停用指定范围）/ release_protection（解除 user_maintained 保护）。',
        },
        requestId: { type: 'string', maxLength: 160, description: '可选幂等请求号；重复提交返回原回执。' },
        id: { type: 'string', maxLength: 120 },
        expectedVersion: { type: 'string', maxLength: 128, description: 'update/deactivate/release_protection 推荐绑定当前版本 SHA-256 防并发覆盖。' },
        text: { type: 'string', maxLength: 20000 },
        title: { type: 'string', maxLength: 160 },
        purpose: { type: 'string', maxLength: 500 },
        form: { type: 'string', enum: ['memory', 'cognition'] },
        cognitionKind: { type: 'string', enum: ['core', 'domain', 'project'] },
        type: { type: 'string', enum: ['knowledge', 'experience', 'decision', 'rule', 'idea', 'preference', 'principle', 'role', 'constraint'] },
        knowledgeKind: { type: 'string', enum: ['theory', 'method', 'benchmark', 'engineering', 'fact', 'concept'] },
        ruleKind: { type: 'string', enum: ['preference', 'principle', 'role', 'constraint'] },
        strength: { type: 'string', enum: ['default', 'requirement'] },
        principleScope: { type: 'string', enum: ['personal', 'work'] },
        selfKind: { type: 'string', enum: ['user_stated_fact', 'stable_preference', 'contextual_preference', 'model_inferred', 'user_long_term_mandate'] },
        craftKind: { type: 'string', enum: ['rule', 'method', 'skill'] },
        zone: { type: 'string', enum: ['self', 'project', 'knowledge', 'idea', 'craft'] },
        track: { type: 'string', maxLength: 48 },
        projectStatus: { type: 'string', enum: ['active', 'parked', 'planned', 'done'] },
        timelineModule: { type: 'string', maxLength: 48 },
        ideaStatus: { type: 'string', enum: ['incubating', 'promoted', 'falsified', 'parked'] },
        falsifiedReason: { type: 'string', maxLength: 800 },
        openQuestions: { type: 'array', items: { type: 'string', maxLength: 400 }, maxItems: 20, description: '活跃焦点 / 待决问题列表（字符串数组，支持并行耦合点与螺旋回访；cognition:project 名片优先使用此字段）。' },
        privacy: { type: 'string', enum: ['private', 'framework', 'dual'] },
        eventAt: { type: 'string', maxLength: 64 },
        historical: { type: 'boolean', description: '可选：标记为历史追溯态（仅 form="memory" 允许，cognition 禁止）。' },
        outcome: { type: 'string', enum: ['success', 'failure', 'partial', 'unknown'] },
        currentStage: { type: 'string', maxLength: 400, description: 'cognition:project 的当前基线 / 态势摘要（已立住的成果与整体水位，非单向线性阶段）。' },
        nextStep: { type: 'string', maxLength: 400, description: '兼容旧字段（已由 openQuestions 活跃焦点替代；传空字符串可清空历史残留）。' },
        preserveProtection: { type: 'boolean', description: '仅 action="update" 时有效：为 true 时保持原条目 user_maintained 保护状态不变，避免仅刷新项目动态基线/活跃焦点时锁死整张名片。' },
        parameters: { type: 'object' },
        applicability: { type: 'array', items: { type: 'string', maxLength: 240 }, maxItems: 20 },
        claims: { type: 'array', maxItems: 64, items: { type: 'object' } },
        memberships: {
          type: 'array',
          maxItems: 16,
          items: {
            oneOf: [
              { type: 'string', maxLength: 120 },
              {
                type: 'object',
                properties: {
                  space: { type: 'string', maxLength: 64 },
                  id: { type: 'string', maxLength: 120 },
                },
                required: ['id'],
                additionalProperties: false,
              },
            ],
          },
        },
        relations: { type: 'array', maxItems: 32, items: { type: 'object' } },
        tags: { type: 'array', items: { type: 'string', maxLength: 64 }, maxItems: 20 },
        aliases: { type: 'array', items: { type: 'string', maxLength: 120 }, maxItems: 20 },
        append: { type: 'boolean' },
        userDirective: { type: 'string', maxLength: 600, description: '展示用：用户维护指令摘要（不单独作为授权依据）。' },
        userQuote: { type: 'string', maxLength: 1500, description: '展示用：用户原话摘录。' },
        reason: { type: 'string', maxLength: 1000 },
        scope: { type: 'object', description: 'deactivate 时可选限定停用范围。' },
        claimId: { type: 'string', maxLength: 96, description: 'deactivate 时可选限定停用的 claimId。' },
        task: { type: 'string', maxLength: 160, description: '可选关联任务 ID。' },
      },
      required: ['action'],
      additionalProperties: false,
    },
  },
  {
    name: 'memory_feedback',
    title: '提交采用记录与验证/反驳/停用反馈',
    description: '对精确版本或判断（claimId）提交采用（unobserved）或实证结果反馈（supports/refutes/rolled_back/inconclusive/withdrawn/revoked）；负面反馈立即递增 feedbackEpoch 并返回失效引用。',
    annotations: localWrite,
    inputSchema: {
      type: 'object',
      properties: {
        task: { type: 'string', maxLength: 160 },
        ref: { type: 'string', maxLength: 64 },
        id: { type: 'string', maxLength: 160 },
        version: { type: 'string', maxLength: 128 },
        claimId: { type: 'string', maxLength: 96 },
        verdict: { type: 'string', enum: ['adopted', 'supports', 'refutes', 'rolled_back', 'inconclusive', 'withdrawn', 'revoked'] },
        adoptedFor: { type: 'string', maxLength: 500 },
        scope: { type: 'object' },
        parameters: { type: 'object' },
        method: { type: 'string', enum: ['experiment', 'proof', 'primary-source', 'work-result'] },
        evidence: { type: 'string', maxLength: 3000 },
        userQuote: { type: 'string', maxLength: 1500 },
        source: {
          type: 'object',
          properties: {
            record: { type: 'string', maxLength: 256 },
            revision: { type: 'string', maxLength: 128 },
          },
          required: ['record', 'revision'],
          additionalProperties: false,
        },
        corrects: {
          type: 'object',
          properties: {
            eventId: { type: 'string', maxLength: 128 },
            feedbackId: { type: 'string', maxLength: 128 },
            revision: { type: 'integer', minimum: 1 },
          },
          additionalProperties: false,
        },
      },
      required: ['task', 'verdict'],
      additionalProperties: false,
    },
  },
  {
    name: 'memory_retrieval_feedback',
    title: '提交检索质量与漏召回反馈',
    description: '记录检索偏题、漏召回、摘录不佳或轻量过时线索（与知识正确性反馈严格分离；不改正式库、不封禁条目）。issue="stale" 支持直接传永久条目 id（无需先搜索拿 lookupId）静默举旗并汇入最终学习统一核查；issue="missing" 附目标 ref 将进入旁路口语别名晋升队列。',
    annotations: localWrite,
    inputSchema: {
      type: 'object',
      properties: {
        task: { type: 'string', maxLength: 160 },
        lookupId: { type: 'string', maxLength: 128 },
        ref: { type: 'string', maxLength: 64 },
        id: { type: 'string', maxLength: 160, description: '目标永久条目 ID（issue="stale" 时可直接传，无需先搜索拿 lookupId）。' },
        query: { type: 'string', maxLength: 600 },
        issue: { type: 'string', enum: ['irrelevant', 'missing', 'poor_excerpt', 'wrong_scope', 'stale', 'helpful'] },
        detail: { type: 'string', maxLength: 2000 },
      },
      required: ['task', 'issue', 'detail'],
      additionalProperties: false,
    },
  },
  {
    name: 'memory_status',
    title: '查看记忆系统健康与可见性状态',
    description: '返回当前 VisibilityVector、双 SQLite 健康与内核准入状态、队列积压与最老等待时间、活跃任务进度概览、quarantine/syncConflicts 告警与 Dreaming 状态。',
    annotations: localRead,
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: 'ym_open_dashboard',
    title: 'YM-memory',
    description: '打开 YM-memory 本地离线管理面板（按需 Brotli 解压）；若宿主不支持 MCP UI 则返回 CLI 状态指引。',
    _meta: {
      ui: { resourceUri: DASHBOARD_URI },
      'openai/ui': { entrypoints: DASHBOARD_ENTRYPOINTS.map((type) => ({ type })) },
      'com.google.antigravity/ui': ANTIGRAVITY_DASHBOARD_UI,
    },
    annotations: localRead,
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
];

// App-only dashboard & settings tools (Dashboard v4 full surface + Carbon 0.12.0 native extensions)
const appDef = (name, description, properties = {}, required = [], annotations = localRead) => ({
  name,
  description,
  _meta: appOnlyMeta,
  annotations,
  inputSchema: { type: 'object', properties, required, additionalProperties: false },
});
const dInput = { type: 'string', maxLength: 512 };
const dObj = { type: 'object' };
const dFlag = { type: 'boolean' };
const dChoice = (...values) => ({ type: 'string', enum: values });
const dCursor = { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER };
const dVersioned = { id: dInput, version: dInput };
const dPlatforms = ['codex', 'antigravity'];
const dMemoryGroups = ['knowledge_network', 'rule_system', 'role_profile'];
const dUiTypes = ['knowledge', 'experience', 'project', 'decision', 'skill', 'preference', 'principle', 'role', 'idea'];
const dVerifications = ['verified', 'to_verify', 'not_applicable', 'unknown'];
const dRelationTypes = ['belongs_to', 'depends_on', 'supports', 'supported_by', 'contradicts', 'extends', 'applicable_to', 'supersedes', 'related_to'];
const dLearningModes = ['classification', 'prelearning', 'formal_learning', 'feedback_learning', 'alias_backfill', 'sovereign_synthesis', 'timeline_consolidation', 'knowledge_distillation'];
const dManualLearningFields = {
  profile: dInput,
  mode: dChoice(...dLearningModes),
  rounds: { type: 'integer', minimum: 1, maximum: 100 },
  targetCount: { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER },
  all: dFlag,
  drain: dFlag,
  usePrelearning: dFlag,
  source: dChoice(...dPlatforms),
  corpusId: dInput,
  projectKey: dInput,
  categoryId: dInput,
  explicitConversationId: dInput,
  includeMemoryContext: dFlag,
  includePrelearned: dFlag,
};

export const SETTINGS_ONLY_TOOLS = [
  {
    ...appDef('ym_plugin_settings_read', '读取本机学习模型、DeepSeek-1214 推理力度、费用上限和管理面板入口。'),
    outputSchema: {
      type: 'object',
      properties: {
        schema: { type: 'object' },
        values: { type: 'object' },
        layout: { type: 'array', items: { type: 'object' } },
      },
      required: ['schema', 'values'],
      additionalProperties: false,
    },
  },
  {
    ...appDef(
      'ym_plugin_settings_update',
      '保存用户修改的学习模型、输出上限、思考模式、DeepSeek-1214 推理力度或当前档案的每日费用上限。',
      {
        set: {
          type: 'object',
          minProperties: 1,
          maxProperties: 1,
          properties: {
            learningModel: dInput,
            sovereignProfile: dInput,
            stage2Backend: dChoice('auto', 'deepseek_max', 'external_profile', 'work_model'),
            dreamingEnabled: dFlag,
            formalReasoningEffort: dChoice('low', 'high', 'max'),
          },
          patternProperties: {
            '^dailyCostLimit_[a-z0-9-]+$': { oneOf: [{ type: 'string', maxLength: 32 }, { type: 'number', minimum: 0, maximum: 10_000_000 }] },
            '^maxOutputTokens_[a-z0-9-]+$': { oneOf: [{ type: 'string', maxLength: 16 }, { type: 'integer', minimum: 256, maximum: 500_000 }] },
            '^thinking_[a-z0-9-]+$': { type: 'string', enum: ['服务默认', '启用', '关闭', '', 'enabled', 'disabled'] },
            '^reasoningEffort_[a-z0-9-]+$': { type: 'string', enum: ['low', 'high', 'max'] },
          },
          additionalProperties: false,
        },
      },
      ['set'],
      localWrite,
    ),
    outputSchema: { type: 'object', properties: { values: { type: 'object' } }, required: ['values'], additionalProperties: false },
  },
];

export const DASHBOARD_APP_TOOLS = [
  ...SETTINGS_ONLY_TOOLS,
  appDef('ym_dashboard_snapshot', '刷新本地状态汇总（支持 full、轻量 pulse 与热更新 ui_bundle）。', { mode: dChoice('full', 'pulse', 'ui_bundle') }),
  appDef('ym_dashboard_ui_state', '读取或保存管理面板的界面状态（当前工作区、筛选与展开节点）。', { action: dChoice('get', 'set'), state: dObj }, ['action'], localWrite),
  appDef('ym_corpus_pause', '按界面操作暂停或恢复本地语料与学习队列领取。', { paused: dFlag }, ['paused'], { ...localWrite, idempotentHint: true }),
  appDef('ym_corpus_discover', '在本机预览 Codex 或 Antigravity 待扫描文件。', { source: dChoice(...dPlatforms), home: dInput, mode: dChoice('backfill', 'incremental') }, ['mode']),
  appDef('ym_corpus_import', '根据刚确认的预览启动本地导入。', { previewId: dInput, confirmed: dFlag }, ['previewId', 'confirmed'], localWrite),
  appDef('ym_collection_update', '保存独立于自动学习的本机自动采集策略（仅本地扫描，不发送 API）。', { config: dObj, expectedVersion: dInput }, ['config'], localWrite),
  appDef('ym_collection_run', '立即执行一次本机自动采集扫描（不发送 API）。', { source: dChoice(...dPlatforms) }, [], localWrite),
  appDef('ym_collection_diagnostics', '读取本机采集错误和恢复记录。', { source: dChoice(...dPlatforms), resolved: dFlag, offset: dCursor }),
  appDef('ym_corpus_queue', '按模式、状态、项目类别与平台筛选本地队列。', {
    mode: dChoice('backfill', 'incremental', 'feedback'),
    status: dChoice('actionable', 'all', 'pending', 'retry_wait', 'blocked', 'leased', 'prepared', 'learned', 'no_change', 'done'),
    offset: dCursor,
    projectKey: dInput,
    source: dChoice(...dPlatforms),
  }, ['mode']),
  appDef('ym_corpus_requeue', '将受阻或等待重试的本地语料或反馈任务重新排队。', { id: dInput, jobType: dChoice('corpus', 'feedback'), allowCompleted: dFlag, confirmed: dFlag }, ['id'], localWrite),
  appDef('ym_corpus_requeue_bulk', '把学习队列中受阻或等待重试的任务批量重新排队。', { mode: dChoice('all', 'corpus', 'feedback'), projectKey: dInput, confirmed: dFlag }, ['confirmed'], localWrite),
  appDef('ym_corpus_recover', '预览或重建本地 Corpus 索引与 FTS5。', { confirmed: dFlag }, [], localWrite),
  appDef('ym_dashboard_memories', '按分组、八类、5+1区域、项目状态、主题与关键词浏览本地记忆条目。', {
    group: dChoice('all', ...dMemoryGroups),
    type: dChoice('all', ...dUiTypes),
    zone: dChoice('all', 'self', 'project', 'knowledge', 'idea', 'craft'),
    track: dChoice('all', 'research', 'tool', 'teaching', 'investing', 'life'),
    projectStatus: dChoice('all', 'active', 'parked', 'planned', 'done'),
    privacy: dChoice('all', 'private', 'framework', 'dual'),
    includeHistorical: dFlag,
    sort: dChoice('updated', 'timeline'),
    status: dChoice('all', 'candidate', 'published', 'review', 'conflict', 'flagged'),
    verification: dChoice('all', ...dVerifications),
    review: dChoice('all', 'any', 'manual', 'pending', 'knowledge', 'authorization', 'knowledge_new', 'knowledge_revision', 'authorization_new', 'authorization_revision', 'conflict', 'flagged'),
    principleScope: dChoice('all', 'personal', 'work', 'unclassified'),
    knowledgeKind: dChoice('all', 'theory', 'method', 'benchmark', 'engineering', 'fact', 'concept', 'unclassified'),
    cognitionKind: dChoice('all', 'cognition', 'core', 'domain', 'project', 'memory'),
    projectId: dInput,
    topicId: dInput,
    outcome: dChoice('all', 'success', 'failure', 'partial', 'unknown'),
    query: dInput,
    offset: dCursor,
    limit: { type: 'integer', minimum: 1, maximum: 2000 },
  }),
  appDef('ym_dashboard_graph', '查询知识网络与跨类型关联子图。', {
    query: dInput,
    centerId: dInput,
    depth: { type: 'integer', minimum: 1, maximum: 2 },
    includeContextTypes: dFlag,
    relationType: dChoice('all', ...dRelationTypes),
    direction: dChoice('both', 'outgoing', 'incoming'),
    verification: dChoice('all', ...dVerifications),
    publication: dChoice('all', 'published', 'candidate'),
    knowledgeKind: dChoice('all', 'theory', 'method', 'benchmark', 'engineering', 'fact', 'concept', 'unclassified'),
    limit: { type: 'integer', minimum: 1, maximum: 120 },
  }),
  appDef('ym_dashboard_memory', '查看选中记忆的指定版本、分页全文、判断级 claims、旁路别名、版本对照与反馈证据。', {
    ...dVersioned,
    bodyOffset: dCursor,
    bodyLimit: { type: 'integer', minimum: 500, maximum: 32_000 },
  }, ['id']),
  appDef('ym_dashboard_source', '按选中条目的精确版本浏览 Corpus 或反馈来源。', {
    ...dVersioned,
    corpusId: dInput,
    feedbackJobId: dInput,
    start: dCursor,
    characterOffset: dCursor,
  }, ['id', 'version']),
  appDef('ym_dashboard_review', '按界面确认发布候选、更新基准或归档候选。', {
    ...dVersioned,
    action: dChoice('promote', 'rebase', 'archive'),
    reason: { ...dInput, maxLength: 2000 },
    confirmed: dFlag,
  }, ['id', 'version', 'action', 'reason', 'confirmed'], { ...localWrite, destructiveHint: true }),
  appDef('ym_dashboard_review_issues', '查看按精确版本归集的记忆复核问题。', {
    issue: dChoice('all', 'candidate', 'conflict', 'flagged', 'counterexample', 'v2_conflict', 'duplicate', 'outdated', 'verification'),
    offset: dCursor,
  }),
  appDef('ym_dashboard_verification', '按界面确认单条条目的独立验证状态（不修改正文与版本哈希）。', {
    ...dVersioned,
    state: dChoice('verified', 'to_verify', 'unknown'),
    method: dChoice('user-review', 'experiment', 'proof', 'primary-source', 'work-result'),
    evidence: { type: 'string', maxLength: 3000 },
    confirmed: dFlag,
  }, ['id', 'version', 'state', 'method', 'evidence', 'confirmed'], localWrite),
  appDef('ym_memory_save', '保存用户在面板中明确提交的记忆修改，修订绑定所选版本。', {
    text: { type: 'string', maxLength: 32_000 },
    title: { type: 'string', maxLength: 160 },
    purpose: { type: 'string', maxLength: 500 },
    id: dInput,
    type: dChoice(...dUiTypes),
    principleScope: dChoice('personal', 'work'),
    knowledgeKind: dChoice('theory', 'method', 'benchmark', 'engineering', 'fact', 'concept'),
    zone: dChoice('self', 'project', 'knowledge', 'idea', 'craft'),
    track: dChoice('research', 'tool', 'general', 'other'),
    projectStatus: dChoice('active', 'parked', 'planned', 'done'),
    timelineModule: dInput,
    ideaStatus: dChoice('incubating', 'promoted', 'falsified', 'parked'),
    privacy: dChoice('private', 'framework', 'dual'),
    currentStage: dInput,
    nextStep: dInput,
    openQuestions: { type: 'array', items: dInput, maxItems: 20 },
    eventAt: dInput,
    outcome: dChoice('success', 'failure', 'partial', 'unknown'),
    projectIds: { type: 'array', items: dInput, maxItems: 10 },
    memberships: {
      type: 'array',
      maxItems: 16,
      items: {
        oneOf: [
          dInput,
          {
            type: 'object',
            properties: { space: dInput, id: dInput },
            required: ['id'],
            additionalProperties: false,
          },
        ],
      },
    },
    allowTypeChange: dFlag,
    tags: { type: 'array', items: dInput, maxItems: 15 },
    skill: dInput,
    related: { type: 'array', items: dInput, maxItems: 32 },
    relations: { type: 'array', maxItems: 32, items: { type: 'object' } },
    append: dFlag,
    confirmed: dFlag,
    apply: dFlag,
    expectedVersion: dInput,
    reason: dInput,
  }, ['text', 'confirmed'], localWrite),
  appDef('ym_memory_archive', '按精确版本归档用户选择的记忆，保留归档原文。', { ...dVersioned, reason: dInput }, ['id', 'version', 'reason'], { ...localWrite, destructiveHint: true }),
  appDef('ym_memory_protection', '设置或解除指定记忆版本的 user_maintained 保护标签。', {
    id: dInput,
    expectedVersion: dInput,
    action: dChoice('set_protected', 'release_protection'),
    reason: { ...dInput, maxLength: 1000 },
    confirmed: dFlag,
  }, ['id', 'action', 'confirmed'], localWrite),
  appDef('ym_memory_rollback_op', '按维护操作号（opId）选择性回退变更；遇后续同段落修改时返回冲突供用户确认。', {
    opId: dInput,
    reason: { ...dInput, maxLength: 1000 },
    confirmed: dFlag,
  }, ['opId', 'confirmed'], { ...localWrite, destructiveHint: true }),
  appDef('ym_settings_read', '读取无密钥的模型档案、分阶段推理矩阵、凭据状态和调度设置。'),
  appDef('ym_profile_save', '保存模型档案、可选本机 API Key 与美元/微美元费用设置。', {
    config: dObj,
    expectedVersion: dInput,
    apiKey: { type: 'string', maxLength: 1024 },
  }, ['config', 'expectedVersion'], localWrite),
  appDef('ym_profile_delete', '删除不再使用的模型档案，并按需清理未共享的本机 API Key。', {
    profile: dInput,
    expectedVersion: dInput,
    deleteCredential: dFlag,
    confirmed: dFlag,
  }, ['profile', 'confirmed'], { ...localWrite, destructiveHint: true }),
  appDef('ym_credential_status', '检查本机凭据配置状态（不读取或返回密钥）。', { profile: dInput, credentialRef: dInput }),
  appDef('ym_credential_set', '将 API Key 直接加密写入本机 Windows 凭据管理器（不回显密钥）。', {
    profile: dInput,
    credentialRef: dInput,
    apiKey: { type: 'string', maxLength: 1024 },
  }, ['apiKey'], localWrite),
  appDef('ym_credential_delete', '从本机 Windows 凭据管理器清除已存 API Key。', { profile: dInput, credentialRef: dInput, confirmed: dFlag }, ['confirmed'], { ...localWrite, destructiveHint: true }),
  appDef('ym_credential_prompt', '在本机打开系统输入弹窗录入 API Key。', { profile: dInput, credentialRef: dInput, confirmed: dFlag }, ['confirmed'], localWrite),
  appDef('ym_provider_test', '在确认后发送一次最小合成 JSON 请求测试模型连接。', { profile: dInput, confirmed: dFlag, expectedVersion: dInput }, ['profile', 'confirmed'], localWrite),
  appDef('ym_learning_preview', '预览手动学习范围与队列，不调用模型。', dManualLearningFields, ['profile', 'mode']),
  appDef('ym_learning_start', '在确认范围及条数后异步启动手动学习。', {
    ...dManualLearningFields,
    confirmed: dFlag,
    expectedPlanVersion: dInput,
    expectedProfileVersion: dInput,
    expectedMode: dChoice(...dLearningModes),
  }, ['profile', 'mode', 'confirmed'], localWrite),
  appDef('ym_learning_status', '读取当前手动学习与持久化运行状态（不发送 API）。', { id: dInput, origin: dChoice('all', 'manual', 'automatic', 'unknown') }),
  appDef('ym_learning_resume', '在确认后继续执行未完成或中断的持久化学习任务。', { taskId: dInput, confirmed: dFlag }, ['taskId', 'confirmed'], localWrite),
  appDef('ym_learning_cancel', '取消当前运行中的手动学习并说明在途请求风险。', { id: dInput }, [], localWrite),
  appDef('ym_v2_corpus', '按项目、语义类别、平台与学习状态浏览语料库，或按 corpusId 读取完整对话内容。', {
    corpusId: dInput,
    maxChars: { type: 'integer', minimum: 500, maximum: 40_000 },
    query: dInput,
    projectKey: dInput,
    categoryId: dInput,
    source: dChoice(...dPlatforms),
    status: dChoice('all', 'unclassified', 'ready_to_learn', 'ready_to_prelearn', 'prelearned', 'learned', 'no_change', 'insufficient_evidence', 'blocked', 'skipped', 'retry_wait', 'relearn', 'failed_classification'),
    offset: dCursor,
    limit: { type: 'integer', minimum: 1, maximum: 50 },
  }),
  appDef('ym_v2_categories', '管理语料类别与标签词典。', {
    action: dChoice('list', 'create', 'rename', 'disable', 'enable'),
    id: dInput,
    name: dInput,
    description: dInput,
    includeDisabled: dFlag,
  }, ['action'], localWrite),
  appDef('ym_v2_classify', '查询分类失败队列、配置分类模型、手动指定语料类别、规则净化低价值噪音或启动自动分类。', {
    action: dChoice('list_failures', 'set', 'run', 'get_config', 'set_config', 'skip', 'restore', 'triage'),
    corpusId: dInput,
    corpusIds: { type: 'array', items: dInput, maxItems: 500 },
    category: dInput,
    value: dChoice('high', 'normal', 'skip'),
    reason: dInput,
    apply: dFlag,
    tags: { type: 'array', items: dInput, maxItems: 12 },
    profile: dInput,
    count: { type: 'integer', minimum: 1, maximum: 500 },
    projectKey: dInput,
    source: dChoice(...dPlatforms),
    confirmed: dFlag,
  }, ['action'], localWrite),
  appDef('ym_v2_sessions', '查看或管理逻辑学习会话、PEC 摘要与自动学习授权。', {
    action: dChoice('list', 'detail', 'create', 'pause', 'resume', 'archive', 'set_auto'),
    convId: dInput,
    categoryId: dInput,
    projectKey: dInput,
    title: dInput,
    topicKeywords: { type: 'array', items: dInput, maxItems: 20 },
    allowAutoLearning: dFlag,
  }, ['action'], localWrite),
  appDef('ym_v2_conflicts', '查看或裁决正式区冲突与审查记录（review_cases）。', {
    action: dChoice('list', 'resolve'),
    status: dChoice('open', 'pending_final', 'awaiting_user', 'needs_rematerialize', 'resolved', 'all'),
    conflictId: dInput,
    resolution: dChoice('keep_verified', 'discard_conflict', 'apply_proposed', 'uphold_original', 'narrow_conditions', 'correct_objective'),
    expectedCaseVersion: { type: 'integer', minimum: 1 },
    selectedOpIds: { type: 'array', items: dInput, maxItems: 50 },
    operations: { type: 'array', items: dObj, maxItems: 50 },
    editedContent: { type: 'string', maxLength: 500_000 },
    applicability: { type: 'array', items: dInput, maxItems: 50 },
    reason: { ...dInput, maxLength: 1000 },
  }, ['action'], localWrite),
  appDef('ym_v2_prelearn', '预览、查看历史碎片运行、启动沙盒预学习或退役运行。', {
    action: dChoice('preview', 'start', 'list_runs', 'list_fragments', 'retire'),
    runId: dInput,
    profile: dInput,
    projectKey: dInput,
    categoryId: dInput,
    source: dChoice(...dPlatforms),
    count: { type: 'integer', minimum: 1, maximum: 500 },
    includePrelearned: dFlag,
    confirmed: dFlag,
  }, ['action'], localWrite),
  appDef('ym_relearn', '按项目/领域/时间范围/历史模型/条目溯源预览或启动独立重新学习运行（保留旧进度与证据去重）。', {
    action: dChoice('preview', 'start', 'summary'),
    runId: dInput,
    project: dInput,
    domain: dInput,
    since: dInput,
    until: dInput,
    previousModel: dInput,
    entry: dInput,
    includeSkipped: dFlag,
    all: dFlag,
    freshPrelearning: { type: ['boolean', 'string'] },
    scopeHash: dInput,
    profile: dInput,
    confirmed: dFlag,
  }, ['action'], localWrite),
  appDef('ym_final_learning_pack', '导出统一最终学习任务包（全库冻结图谱 / 裁决 / 跨期综合 / 领域精炼 / 重学审查，含服务端材料清单与数据访问鉴权）、L0 结构雷达、基线标定、检查周期排期、自动执行强模型学习、受控补读证据、重取材过期案或通过统一结算路径回填结果。', {
    action: dChoice('export_pack', 'settle_pack', 'list_packs', 'read_evidence', 'rematerialize_stale', 'check_schedule', 'run_auto', 'radar', 'seed_baseline'),
    subtask: dChoice('adjudication', 'cross_period_synthesis', 'domain_distillation', 'relearn_audit', 'vault_atlas_synthesis'),
    packId: dInput,
    escalationId: dInput,
    recipientProfile: dInput,
    caseIds: { type: 'array', items: dInput, maxItems: 50 },
    domain: dInput,
    project: dInput,
    entryIds: { type: 'array', items: dInput, maxItems: 100 },
    runId: dInput,
    since: dInput,
    until: dInput,
    maxTargets: { type: 'integer', minimum: 1, maximum: 200 },
    force: dFlag,
    wait: dFlag,
    allowPartial: dFlag,
    evidenceRefs: { type: 'array', items: dObj, maxItems: 50 },
    requestId: dInput,
    submissionJson: { type: 'string', maxLength: 500_000 },
    confirmed: dFlag,
  }, ['action'], localWrite),
  appDef('ym_v2_stage4_pack', '导出阶段④强模型任务包（供工作模型执行）或回填其结构化提交结果。', {
    action: dChoice('export_pack', 'settle_pack'),
    mode: dChoice('sovereign_synthesis', 'timeline_consolidation', 'knowledge_distillation'),
    packId: dInput,
    projectKey: dInput,
    categoryId: dInput,
    submissionJson: { type: 'string', maxLength: 500_000 },
    confirmed: dFlag,
  }, ['action'], localWrite),
  appDef('ym_v2_migrate', '只读检查 Carbon 0.12.0 双 SQLite 迁移就绪与冻结备份状态。', { rebuild: dFlag }),
  appDef('ym_dreaming_update', '保存或暂停自动学习调度策略。', { action: dChoice('save', 'disable'), config: dObj, expectedVersion: dInput }, ['action', 'expectedVersion'], localWrite),
  appDef('ym_dreaming_run', '跳过设备空闲等待，立即检查可执行自动学习阶段。', { confirmed: dFlag }, ['confirmed'], localWrite),
  appDef('ym_dreaming_schedule', '查看、安装或卸载 Windows 计划任务。', { action: dChoice('status', 'install', 'uninstall'), expectedVersion: dInput, confirmed: dFlag }, ['action'], localWrite),
  appDef('ym_usage_report', '按精确归属档案或模型在界面统计用量、按日趋势与活跃度热力图。', { period: dChoice('today', '7d', '30d', 'month', 'all'), profile: dInput, provider: dInput, model: dInput }, ['period']),
  // Carbon 0.12.0 native dashboard tools
  appDef('ym_dashboard_reconcile_hold', '人工核对并处置处于 dispatched_unconfirmed / unconfirmed_hold 的外部付费请求。', {
    attemptId: { type: 'string', maxLength: 128 },
    resolution: dChoice('confirmed_unexecuted', 'confirmed_billed_discard'),
    confirmed: dFlag,
  }, ['attemptId', 'resolution', 'confirmed'], localWrite),
  appDef('ym_dashboard_aliases', '查看或编辑旁路口语检索别名（memory/retrieval/aliases.json，不改动正式 Markdown 版本）。', {
    action: dChoice('list', 'upsert'),
    entryId: { type: 'string', maxLength: 160 },
    phrases: { type: 'array', items: { type: 'string', maxLength: 160 } },
  }, ['action'], localWrite),
  appDef('ym_dashboard_work_progress', '查看或更新项目的时效工作进度（memory/work/*.json）。', {
    action: dChoice('list', 'upsert'),
    projectId: { type: 'string', maxLength: 120 },
    workId: { type: 'string', maxLength: 120 },
    goal: { type: 'string', maxLength: 1000 },
    status: dChoice('in_progress', 'paused', 'blocked', 'completed'),
    completed: { type: 'array', items: dInput },
    pending: { type: 'array', items: dInput },
    blockedBy: { type: 'array', items: dInput },
    nextAction: { type: 'string', maxLength: 600 },
  }),
  appDef('ym_mcp_restart', '热重载 MCP 后台引擎、SQLite 连接与面板缓存，或在确认后安全退出当前 MCP 进程以供宿主重新拉起最新程序。', {
    scope: dChoice('worker', 'process'),
    confirmed: dFlag,
  }, [], { ...localWrite, destructiveHint: true }),
  appDef('ym_dashboard_export_public', '执行公开框架白名单导出与源码级隐私零泄露门禁体检。', {
    dryRun: dFlag,
  }, [], localRead),
  appDef('ym_web_import', '预览或导入网页端聊天导出（ChatGPT / Claude / Gemini Takeout / DeepSeek / chat.html / ZIP / 解压目录 / Markdown）到语料库。', {
    action: dChoice('preview', 'import'),
    filePath: { type: 'string', maxLength: 1200 },
    rawText: { type: 'string', maxLength: 2_000_000 },
    format: dChoice('auto', 'chatgpt', 'claude', 'gemini_web', 'deepseek_web', 'markdown'),
    query: { type: 'string', maxLength: 200 },
    sessionIds: { type: 'array', items: { type: 'string', maxLength: 200 }, maxItems: 5000 },
    targetProjectId: { type: 'string', maxLength: 120 },
    autoTriage: dFlag,
  }, ['action'], localWrite),
  appDef('ym_provider_balance', '查询模型账户实时余额（DeepSeek）或基于本地账本维护预充基准（Gemini 等）。', {
    action: dChoice('query', 'set_baseline'),
    force: dFlag,
    profileId: { type: 'string', maxLength: 120 },
    baselineUsd: { type: ['number', 'null'] },
    currency: { type: 'string', maxLength: 16 },
    note: { type: 'string', maxLength: 300 },
  }, [], localRead),
  appDef('ym_plugin_update', '检测 GitHub 新版本、配置自动更新策略，或在确认后执行无损代码自动更新（绝不覆盖个人记忆与配置）。', {
    action: dChoice('status', 'check', 'apply', 'config'),
    force: dFlag,
    confirmed: dFlag,
    dryRun: dFlag,
    enabled: dFlag,
    autoUpdate: dFlag,
    channel: dChoice('auto', 'stable', 'beta'),
  }, ['action'], localWrite),
];

export function listToolsForMcpMode(mode = 'default') {
  if (mode === 'settings-only') return [...SETTINGS_ONLY_TOOLS];
  if (mode === 'dashboard-only') {
    const openDash = CORE_WORK_TOOL_SCHEMAS.find((t) => t.name === 'ym_open_dashboard');
    // Codex plugin detail uses a settings entrypoint. The main server owns global/thread.
    const panel = {
      ...openDash,
      title: '管理面板',
      _meta: {
        ui: { resourceUri: DASHBOARD_URI, visibility: ['app'] },
        'openai/ui': { entrypoints: [{ type: 'settings' }] },
      },
    };
    return [panel, ...DASHBOARD_APP_TOOLS.filter((tool) => !SETTINGS_ONLY_TOOLS.includes(tool))];
  }
  return [...CORE_WORK_TOOL_SCHEMAS, ...DASHBOARD_APP_TOOLS];
}

// Learner tool schema derivator for OpenAI, DeepSeek, and Gemini (Spec §3.3 & Eval §4 P2-1/P2-2)
const LEARNER_SUBMIT_SCHEMA = {
  type: 'object',
  properties: {
    target_results: {
      type: 'array',
      description: '必须覆盖全部锁定目标（如 C1/C2/F1），每个锁定目标恰好一项。',
      items: {
        type: 'object',
        properties: {
          ref: { type: 'string', description: '锁定目标的裸短引用（如 "C1"、"F1"）。' },
          outcome: { type: 'string', enum: ['contributed', 'no_change', 'insufficient_evidence'] },
          noChangeReason: { type: 'string', description: 'outcome="no_change" 时填写原因（如 "no_durable_value"）。' },
          missingCondition: { type: 'string', description: 'outcome="insufficient_evidence" 时填写缺失的实验/前提条件。' },
          relatedEntryId: { type: 'string', description: '关联的已有永久条目 ID（可选）。' },
          wakeTerms: { type: 'array', items: { type: 'string' }, description: '后续新语料命中时可唤醒该缺口的关键词。' },
        },
        required: ['ref', 'outcome'],
      },
    },
    operations: {
      type: 'array',
      description: '长期记忆变更提案列表（可为空数组）。',
      items: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['create', 'revise', 'patch_revise', 'reinforce', 'discard', 'alias_backfill', 'stage_draft'] },
          tempRef: { type: 'string', description: 'create 时可分配本批临时引用（如 "N1"），供同批 memberships/relations 引用。' },
          targetRef: { type: 'string', description: 'revise/patch_revise/reinforce/discard/alias_backfill 目标的 M# 短引用（如 "M1"）。' },
          id: { type: 'string', description: '永久条目 ID（kebab-case，如 "demo-solver-boundary"）。' },
          form: { type: 'string', enum: ['cognition', 'memory', 'skill'] },
          type: { type: 'string', enum: ['knowledge', 'experience', 'decision', 'rule', 'idea'] },
          zone: { type: 'string', enum: ['self', 'project', 'knowledge', 'idea', 'craft'] },
          track: { type: 'string', maxLength: 48 },
          projectStatus: { type: 'string', enum: ['active', 'parked', 'planned', 'done'] },
          currentStage: { type: 'string', maxLength: 400, description: '修订 cognition:project 名片时的当前基线 / 态势摘要（已立住的成果与整体水位，避免写成单向线性阶段）。' },
          nextStep: { type: 'string', maxLength: 400, description: '兼容旧字段（推荐优先使用 openQuestions 记录并行活跃焦点/待决问题；不再强求唯一单线计划）。' },
          timelineModule: { type: 'string', maxLength: 48 },
          ideaStatus: { type: 'string', enum: ['incubating', 'promoted', 'falsified', 'parked'] },
          cognitionKind: { type: 'string', enum: ['core', 'domain', 'project'] },
          knowledgeKind: { type: 'string', enum: ['theory', 'method', 'benchmark', 'engineering', 'fact', 'concept'] },
          ruleKind: { type: 'string', enum: ['preference', 'principle', 'role', 'constraint'] },
          strength: { type: 'string', enum: ['default', 'requirement'] },
          principleScope: { type: 'string', enum: ['personal', 'work'] },
          title: { type: 'string', description: '精简标题（<=32字，直奔对象+核心结论，禁止行号/提交哈希/测试项数）。' },
          purpose: { type: 'string', description: '一句话摘要与适用场景。' },
          content: { type: 'string', description: '完整 Markdown 正文（create 与普通 revise 必填；仅刷新活跃项目卡 currentStage/openQuestions 时可省略；所有带单位数值严格抄录原文，不自行换算）。' },
          summary: { type: 'string', description: 'stage_draft 时的一句话摘要，供跨会话召回待拍板草稿。' },
          draftId: { type: 'string', description: 'discard 显式废弃单条 session_drafts 草稿时使用。' },
          resolvesDraftIds: { type: 'array', items: { type: 'string' }, description: 'create/revise/patch_revise 晋升或 discard 核销的 draft_id 列表。' },
          removedHeadings: { type: 'array', items: { type: 'string' }, description: 'revise 显式移除某个旧 ## 二级标题时必填，防止静默删节。' },
          patchOps: {
            type: 'array',
            description: 'patch_revise 必填：按章节机械修补既有 Markdown 正文（正文字段固定叫 body，勿写成 content）。',
            items: {
              type: 'object',
              properties: {
                op: { type: 'string', enum: ['append_section', 'insert_under_heading', 'replace_section', 'delete_section', 'replace_lead'] },
                heading: { type: 'string', description: '目标二级标题文本（不含或含 ## 前缀均可；replace_lead 可省略）。' },
                body: { type: 'string', description: '追加或替换的正文内容（键名固定为 body；delete_section 可省略）。' },
                confirmDelete: { type: 'boolean', description: 'delete_section 必须显式传 true。' },
                reason: { type: 'string', description: 'delete_section 必填删除原因。' },
              },
              required: ['op'],
            },
          },
          tags: { type: 'array', items: { type: 'string' } },
          aliases: {
            type: 'array',
            items: { type: 'string' },
            description: '可选正式同义词/缩写（仅用于 knowledge/experience/decision/cognition；rule 与 reinforce 勿填）。',
          },
          searchAliases: {
            type: 'array',
            items: { type: 'string' },
            description: '旁路口语检索别名，写入 memory/retrieval/aliases.json（用于 knowledge/experience/decision/craft/cognition 的 create/revise/patch_revise/alias_backfill；reinforce 勿填）。',
          },
          parameters: { type: 'object', description: '绑定参数键值对（如 {"K": 500, "precision": "FP64"}）。' },
          claims: {
            type: 'array',
            description: '可选：独立判断单元列表（支持判断级版本延续与精准反例挂载）。',
            items: {
              type: 'object',
              properties: {
                claimId: { type: 'string', description: '纯小写字母/数字/连字符 kebab-case（勿含小数点或下划线，如 "spmm-csr2-density-0005"）。' },
                claimKind: { type: 'string', enum: ['objective_fact', 'user_intent'], description: '可选：明确区分客观事实与用户意愿；假设或未拆分旧结论留空。' },
                statement: { type: 'string', description: '独立可核查的核心陈述。' },
                subject: { type: 'string', description: '可选：研究对象或算法名。' },
                metric: { type: 'string', description: '可选：指标名。' },
                result: { type: 'string', description: '可选：结果数值或字符串。' },
                unit: { type: 'string', description: '可选：结果单位。' },
                validFrom: { type: 'string', description: '可选：生效起始时间。' },
                validTo: { type: 'string', description: '可选：生效截止时间。' },
                conditions: { type: 'object', description: '适用条件键值对象。' },
                parameters: { type: 'object', description: '该判断绑定的参数键值对象。' },
                evidenceRefs: {
                  type: 'array',
                  items: {
                    type: 'object',
                    properties: {
                      space: { type: 'string' },
                      id: { type: 'string' },
                      version: { type: 'string' },
                      ref: { type: 'string' },
                      part: { type: 'string' },
                      start: { type: 'integer' },
                      end: { type: 'integer' },
                    },
                  },
                },
              },
              required: ['claimId', 'statement'],
            },
          },
          claimLineage: {
            type: 'array',
            description: '存在活跃反例且删并/拆分旧判断时必填，声明每个旧 claimId 的演化去向。',
            items: {
              type: 'object',
              properties: {
                op: { type: 'string', enum: ['split', 'merge', 'retire'], description: '演化操作类型。' },
                fromClaimId: { type: 'string', description: '旧版判断 ID。' },
                toClaimIds: { type: 'array', items: { type: 'string' }, description: '新判断 ID 列表。' },
                reason: { type: 'string', description: '演化原因说明。' },
              },
              required: ['op', 'fromClaimId'],
            },
          },
          memberships: {
            type: 'array',
            description: '所属已有正式项目或主题认知（元素必须是对象 {"space":"main","id":"<已有ID>"} 或 {"ref":"M#"}，勿传裸字符串）。',
            items: {
              type: 'object',
              properties: {
                space: { type: 'string', description: '默认 "main"。' },
                id: { type: 'string', description: '已有认知的永久 ID（如 "demo-project" 或 "domain-core"）。' },
                ref: { type: 'string', description: '或本会话已返回的 M#/N# 短引用。' },
              },
            },
          },
          relations: {
            type: 'array',
            description: '语义关系边列表（键名必须用 target 填永久 ID，勿写成 targetId；supports/contradicts/supersedes 必填 reason）。',
            items: {
              type: 'object',
              properties: {
                type: {
                  type: 'string',
                  enum: ['belongs_to', 'depends_on', 'supports', 'supported_by', 'contradicts', 'extends', 'applicable_to', 'supersedes', 'related_to'],
                },
                target: { type: 'string', description: '目标永久条目 ID（勿写 targetId）。' },
                targetRef: { type: 'string', description: '可选：本会话已返回的 M#/N# 短引用。' },
                targetVersion: { type: 'string', description: '可选：目标精确版本哈希。' },
                reason: { type: 'string', description: '关系说明（supports/supported_by/contradicts/supersedes 必填）。' },
              },
              required: ['type'],
            },
          },
          sourceIds: {
            type: 'array',
            items: { type: 'string' },
            description: '已完整读取的来源裸短引用列表（如 ["C1"] 或 ["C1","F1"]，严禁附带 "/message:..." 后缀）。',
          },
          directSourceIds: { type: 'array', items: { type: 'string' }, description: '可选：本项断言的直接来源引用（用于严格绑定 eventAt）。' },
          auxiliarySourceIds: { type: 'array', items: { type: 'string' }, description: '可选：辅助参考引用（不刷新 eventAt）。' },
          dependsOnOpIds: { type: 'array', items: { type: 'string' }, description: '可选：同批前置操作 opId 依赖。' },
          opId: { type: 'string' },
          majorModification: { type: 'boolean' },
          breaksPremise: { type: 'boolean' },
          changesCoreDirection: { type: 'boolean' },
          reversesConclusion: { type: 'boolean' },
          invalidatesClaims: { type: 'array', items: { type: 'string' } },
          impactAnalysis: { type: 'string' },
          selfKind: { type: 'string', enum: ['user_stated_fact', 'stable_preference', 'contextual_preference', 'model_inferred', 'user_long_term_mandate'] },
          craftKind: { type: 'string', enum: ['rule', 'method', 'skill'] },
          openQuestions: { type: 'array', items: { type: 'string' }, description: '活跃焦点 / 待决问题列表（cognition:project 推荐记录 1–5 条并行耦合点或可回访议题；知识条目记录待证开放问题）。' },
          falsifiedReason: { type: 'string' },
          addresses: {
            type: 'array',
            description: '修订存在活跃反例的条目时必填，逐项说明如何处置已读 F# 反例。',
            items: {
              type: 'object',
              properties: {
                ref: { type: 'string', description: '已读反例裸短引用（如 "F1"）。' },
                eventId: { type: 'string' },
                feedbackId: { type: 'string' },
                claimId: { type: 'string' },
                reason: { type: 'string', description: '说明修订正文如何实质回应并收窄该反例。' },
              },
              required: ['reason'],
            },
          },
          authorityQuote: {
            type: 'string',
            description: 'rule/decision/skill/core/supersedes 必填：逐字抄录用户原文中的明确偏好/祈使/决策子句，勿带入旁边的"先试试/也许/可以吗"。',
          },
          authorityRef: {
            type: 'string',
            description: '一手用户授权所在的裸短引用（必须是 sourceIds 内的裸短引用如 "C1"，严禁附带 "/message:..." 后缀）。',
          },
          claimId: { type: 'string', description: 'reinforce 时可选指定的目标 claimId。' },
          eventAt: { type: 'string', description: 'type="experience" 时必填事件日期/时间（如 "2026-12-15"）。' },
          outcome: { type: 'string', enum: ['success', 'failure', 'partial', 'unknown'], description: 'type="experience" 时必填结果状态。' },
          publishRequested: { type: 'boolean', description: '是否请求自动发布到正式库。' },
          evidence: { type: 'string', description: 'reinforce 推荐字段：说明新增独立支持证据（与 reason 至少填其一）。' },
          reason: { type: 'string', description: 'discard/revise/reinforce 操作说明（reinforce 时可与 evidence 互换，推荐用 evidence）。' },
        },
        required: ['action'],
      },
    },
    escalations: {
      type: 'array',
      description: '触及 user_maintained 保护条目或重大修改时移交最终学习的案件列表（无则传空数组 []）。',
      items: {
        type: 'object',
        properties: {
          escalationKind: { type: 'string', enum: ['user_maintained_challenge', 'major_modification'] },
          sourceIds: { type: 'array', items: { type: 'string' } },
          targetIds: { type: 'array', items: { type: 'string' } },
          impactSummary: { type: 'string' },
          proposedOps: { type: 'array', items: { type: 'object' } },
          dependencyImpact: { type: 'object' },
        },
      },
    },
    review_flags: {
      type: 'array',
      description: '发现既有记忆冲突、重复或过时时提交审查标记（无则传空数组 []）。',
      items: {
        type: 'object',
        properties: {
          targetRef: { type: 'string', description: '既有目标的 M# 短引用。' },
          flagType: { type: 'string', enum: ['refutes', 'rolled_back', 'inconclusive', 'version_conflict', 'duplicate', 'outdated'] },
          evidence: { type: 'string' },
          direction: { type: 'string' },
          sourceIds: { type: 'array', items: { type: 'string' } },
        },
        required: ['targetRef', 'flagType', 'evidence'],
      },
    },
  },
  required: ['target_results', 'operations'],
};

const SUBMIT_ONE_LINE_EXAMPLE =
  '{"target_results":[{"ref":"C1","outcome":"contributed"}],"operations":[{"action":"create","id":"demo-boundary","form":"memory","type":"knowledge","zone":"knowledge","knowledgeKind":"benchmark","title":"示例核心结论","purpose":"一句话说明适用条件","content":"# 示例核心结论\\n## 一、核心定论与可执行清单\\n原文数据与机理","searchAliases":["口语痛点问法"],"memberships":[{"space":"main","id":"domain-demo-platform"}],"sourceIds":["C1"],"publishRequested":true}],"review_flags":[]}';

function stripUnsupportedGeminiKeys(schema) {
  if (!schema || typeof schema !== 'object') return schema;
  if (Array.isArray(schema)) return schema.map(stripUnsupportedGeminiKeys);
  const out = {};
  for (const [k, v] of Object.entries(schema)) {
    if (k === 'additionalProperties' || k === 'oneOf') continue;
    out[k] = stripUnsupportedGeminiKeys(v);
  }
  if (!out.type && Array.isArray(schema.oneOf) && schema.oneOf.length > 0) {
    const picked = schema.oneOf.find((b) => b && b.type === 'array')
      ?? schema.oneOf.find((b) => b && typeof b.type === 'string')
      ?? null;
    if (picked) {
      const cleaned = stripUnsupportedGeminiKeys(picked);
      for (const [k, v] of Object.entries(cleaned)) {
        if (out[k] === undefined) out[k] = v;
      }
      if (picked.type === 'array' && !out.description) {
        out.description = '按域或项目 ID 数组筛选（单个请放单元素数组）。';
      }
    }
  }
  if (out.type === 'object' && (!out.properties || typeof out.properties !== 'object' || Object.keys(out.properties).length === 0)) {
    out.properties = {
      platform: { type: 'string' },
      scale: { type: 'string' },
      version: { type: 'string' },
      env: { type: 'string' },
    };
  }
  if (Object.keys(out).length === 0) {
    return { type: 'string' };
  }
  return out;
}

export function buildLearnerToolSchemas(provider = 'openai', { mode = null } = {}) {
  const prelearningWarning = mode === 'prelearning'
    ? ' 【沙盒红线】仅允许写入当前 pre:<runId> 沙盒；严禁对 memoryComparison 中 readOnlyMain=true 的 main 条目执行 revise/reinforce/discard，且 review_flags 与 escalations 必须为 []。'
    : '';
  const baseTools = [
    ...CORE_WORK_TOOL_SCHEMAS.filter((t) => ['memory_catalog', 'memory_search', 'memory_read'].includes(t.name)),
    {
      name: 'submit_learning_result',
      description: `提交本学习单元的逐目标结论、长期知识变更提案或旁路别名提案（必须是本轮唯一工具调用，禁止与读取/检索并行）。${prelearningWarning}最小合法示例：${SUBMIT_ONE_LINE_EXAMPLE}`,
      inputSchema: LEARNER_SUBMIT_SCHEMA,
    },
  ];
  if (provider === 'gemini') {
    // OpenAI-compatible Gemini endpoint (/v1beta/openai/chat/completions) requires type:'function' envelope
    // while stripping unsupported JSON Schema keywords (additionalProperties / oneOf)
    return baseTools.map((t) => ({
      type: 'function',
      function: {
        name: t.name,
        description: t.description,
        parameters: stripUnsupportedGeminiKeys(t.inputSchema),
      },
    }));
  }
  // OpenAI & DeepSeek compatible function-calling envelope
  return baseTools.map((t) => ({
    type: 'function',
    function: {
      name: t.name,
      description: t.description,
      parameters: t.inputSchema,
    },
  }));
}
