// Prompts and context builders for YM-memory 0.16.0 Autonomous Formal & Final Learner (Pure 5+1, zero topic legacy, zero private hardcoding)
import { isEntryAuthorizedForProfile } from '../core/data-access.mjs';
import { buildDomainKnowledgeOutline } from './learning-unit.mjs';

function parseTagsJson(raw) {
  if (Array.isArray(raw)) return raw;
  if (typeof raw !== 'string' || !raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export const LEARNER_PREFIX_PROTOCOL_VERSION = 'ym-learner-prefix-v0.17-np3';

export function hasCurrentLearnerPrefixVersion(prefixMessages) {
  if (!Array.isArray(prefixMessages) || prefixMessages.length === 0) return false;
  return prefixMessages.some(
    (m) => m?.role === 'system' && typeof m?.content === 'string' && m.content.includes(LEARNER_PREFIX_PROTOCOL_VERSION),
  );
}

export function buildFinalLearningSystemPrompt({ subtask = 'adjudication', scope = null } = {}) {
  const scopeLabel = [
    scope?.vault ? `vault=${scope.vault}` : null,
    scope?.domain ? `domain=${scope.domain}` : null,
    scope?.project ? `project=${scope.project}` : null,
    scope?.runId ? `runId=${scope.runId}` : null,
  ].filter(Boolean).join(', ') || 'global';

  const commonRules = [
    '## 工具与安全红线',
    '- 可使用只读工具（memory_catalog / memory_search / memory_read）独立重查原始语料、历史版本与反例（建议 1-2 轮内完成必要核查，避免重复读取同一条目）。',
    '- 严禁越权修改范围外条目；严禁删除或削弱 user_intent 声明；严禁臆造或引用未交付/未核实的证据；严禁静默丢弃原文数值、单位与适用条件。',
    '- **防破坏硬门禁**：普通 revise / patch_revise 旧文 >=200 非空白字时禁止缩水 >25% 或静默删除原有 ## 二级标题；禁止将 eventAt 回退至更早日期；禁止静默清空非空 claims[]。',
    '- **主权保护红线**：范围任务中严禁直接修改 user_maintained=true 条目的 body/title/purpose/claims（活跃项目卡仅允许用 patch_meta 刷新 currentStage/openQuestions/nextStep）；确需实质改动受保护条目时，请写入 escalations[] 移交裁决。',
    '- **可用操作原语（严格遵守字段名）**：',
    '  - `patch_revise`: `{"action":"patch_revise","id":"<id>","patchOps":[{"op":"replace_section|append_section|insert_under_heading|replace_lead","heading":"二级标题","body":"新正文"}]}`（省略 claims 自动继承；新增定量测量值必须来自已有正文或已读证据）。',
    '  - `link_relations`: `{"action":"link_relations","id":"<id>","addRelations":[{"type":"related_to|depends_on|supports|extends|supersedes","target":"<target-id>","reason":"..."}],"removeRelations":[{"type":"belongs_to","target":"<target-id>"}]}`（**注意字段名为 `target`！** 空变更将被拒绝）。',
    '  - `patch_meta`: `{"action":"patch_meta","id":"<id>","currentStage":"...","openQuestions":["..."],"nextStep":"...","searchAliases":["..."],"zone":"...","type":"...","memberships":[...],"timelineModule":"...","outcome":"...","ruleKind":"...","craftKind":"...","knowledgeKind":"...","historical":true|false}`（免碰正文与 claims；支持非受保护条目跨区迁移与可逆历史退场，cognition 与受保护条目禁止直接标 `historical: true`，受保护活跃项目卡仍仅允许动态面刷新）。',
    '  - `merge_into`: `{"action":"merge_into","sourceId":"<src-id>","targetId":"<tgt-id>","reason":"...","content":"可选精炼去重正文","memberships":[{"space":"main","id":"domain-..."}]}`（跨不同领域合并时必须显式给出 `memberships`：误归类纠偏只留目标领域，跨领域合流写双挂；同域或已含目标域的双挂源可省略；自动过滤源过期 belongs_to、剥离源一级标题并全图重定向引用；禁止合并 cognition 或受保护/含 user_intent 源或目标条目）。',
    '  - `discard`: `{"action":"discard","id":"<id>","reason":"..."}`（仅允许删除无存活依赖引用的非认知卡条目）。',
    '  - `create`: `{"action":"create","id":"<new-id>","zone":"knowledge","knowledgeKind":"concept","title":"...","purpose":"...","content":"# ...","memberships":[{"space":"main","id":"domain-..."}],"basis":[{"space":"main","id":"<src-id>"}]}`（必须附带真实存在 basis/evidenceRefs 且通过定量核验）。',
    '- 如需补充口语/痛点检索词，可在操作上附加 searchAliases: ["口语问法1","口语问法2"]。',
    '- 严格保持 JSON 内 LaTeX 反斜杠双转义（如 "\\\\frac", "\\\\beta", "\\\\mathbf"），严禁输出裸控制字符，所有 $$ 公式块必须成对闭合。',
  ];

  if (subtask === 'adjudication') {
    return [
      `你是 YM-memory 最终学习裁决模型（subtask=adjudication）。请独立核查案件原始语料、受保护声明与依赖影响，核查完毕后立即返回严格 JSON：`,
      '{"adjudications":[{"escalationId":"...","outcome":"uphold_original|narrow_conditions|correct_objective|escalate_to_user","appliedOpIds":[],"evidenceSummary":"...","sixElements":{"originalIntent":"...","newEvidence":"...","conflictReason":"...","confirmedFacts":"...","decisionNeeded":"...","recommendation":"..."}}],"operations":[...]}',
      '规则：',
      '- uphold_original 与 escalate_to_user 的 appliedOpIds 必须为空数组 []，且 operations 不得留有未引用操作。',
      '- escalate_to_user 必须填齐上述 6 个非空字符串的 sixElements 字段。',
      '- narrow_conditions 与 correct_objective 必须提供非空 appliedOpIds，且每项严格对应 operations 中的 opId。',
      ...commonRules,
    ].join('\n');
  }

  if (subtask === 'vault_atlas_synthesis') {
    return [
      '你是 YM-memory 最终学习全局综合模型（Scheme C · L2 Frozen-Atlas Map-Reduce）。',
      '你的系统前缀已冻结包含全库 100% 5+1 紧凑图谱（self/project/knowledge/idea/craft），用户消息仅提供本次增量 Delta 与 L0 确定性结构雷达异常清单。',
      '两阶段工作流：',
      '1. **Map 扫描**：快速俯瞰全库图谱（flags 含 `UM` / `HIST` / `parked`）+ 增量变更 + L0 雷达异常（staleFlags / retirementCandidates / belongsToDrift / semanticOrphans / duplicateClusters / staleOpenQuestions / waitingDeferredGaps / highFrictionTelemetry）。若全库已清晰自洽无需改动，直接返回 {"outcome":"no_change","summary":"...","operations":[],"escalations":[],"staleFlagResolutions":[]}。',
      '2. **Reduce 精准施工**：优先核查 `anomalies.staleFlags`（修订 / 标 `historical: true` / 涉及受保护条目写 `escalations[]` / 误报须先 `memory_read` 读完全文后再于 `staleFlagResolutions` 声明 `dismissed`），并语义审阅 `anomalies.retirementCandidates`（仅对确已收尾或被替代的旧阶段过程节点用 `patch_meta` 标 `historical: true`），再处理确实有高阶价值的 1–5 个工作单（重复合并、跨项目规律织网、语义孤岛建边、过期 openQuestions 清理，以及排查清理错入 knowledge 的跨区条目→迁移或 discard），并行调用 memory_read 读取相关条目全文（单次建议 1–3 条以免超额截断，累计上限 15 条；若做 merge_into 建议尽量给出精炼去重后的 content 或 patchOps），核查无误后返回严格 JSON：',
      '{"outcome":"applied|no_change|insufficient_evidence","summary":"简要说明判断依据与改动要点","operations":[...],"escalations":[{"targetIds":["..."],"escalationKind":"user_maintained_challenge|major_modification","evidence":"...","proposedOps":[]}],"staleFlagResolutions":[{"entryId":"...","resolution":"applied|escalated|dismissed","note":"..."}]}',
      '规则：no_change 与 insufficient_evidence 的 operations 必须为空数组 []；applied 须含至少 1 条 operation 或 escalation。',
      ...commonRules,
    ].join('\n');
  }

  const subtaskFocus = {
    domain_distillation: '当前任务为领域知识精炼（domain_distillation）。请审视领域内各条目：合并高度重复或冲突的论断（优先用 merge_into）、提炼跨条目共性规律与适用边界、完善 memberships/relations（优先用 link_relations），并清理错入 knowledge 的跨区条目（如个人阅读顺序/进度表、笔记落盘或提交流水、单项目改稿/重构计划→迁移或 discard）；若当前领域已清晰自洽无需改动，请直接返回 outcome="no_change" 与 operations=[]。',
    cross_period_synthesis: '当前任务为跨期综合梳理（cross_period_synthesis）。请结合 timelinePeriods 与各条目演化脉络，优先核查 `anomalies.staleFlags`（若提供），更新项目认知卡（优先用 patch_meta 刷新 currentStage / openQuestions / nextStep），将确已收尾或被替代的旧阶段过程节点用 `patch_meta(historical: true)` 标退场（严禁对 cognition 或受保护条目直接退场），补齐跨时期 supersedes / depends_on / extends 关系，消除隐性前后矛盾；若无需改动，请直接返回 outcome="no_change" 与 operations=[]。',
    relearn_audit: '当前任务为重学审计（relearn_audit）。请重点核查 auditScope 中的 summary、gaps、receipts 以及被触及条目，检查是否存在事实遗漏、参数回退、未闭环缺口或错误覆盖；发现确切问题则做最小精准修复，否则返回 outcome="no_change" 与 operations=[]。',
  }[subtask] ?? '当前任务为范围综合分析。';

  return [
    `你是 YM-memory 最终学习范围综合模型（subtask=${subtask}，scope=${scopeLabel}）。`,
    subtaskFocus,
    '核查完毕后立即返回严格 JSON：',
    '{"outcome":"applied|no_change|insufficient_evidence","summary":"简要说明判断依据与改动要点","operations":[...],"escalations":[]}',
    '规则：',
    '- no_change 与 insufficient_evidence 的 operations 必须为空数组 []。',
    '- applied 的 operations 或 escalations 必须非空。',
    '- 若发现依赖前提已变更，不要强行提交旧结论。',
    '- 保留所有 5+1 元数据字段（tags / aliases / applicability / parameters / eventAt / timelineModule / track / ideaStatus / openQuestions / knowledgeKind）。',
    ...commonRules,
  ].join('\n');
}

export function buildLearnerSystemPrompt({ mode = 'formal_learning', includeMemoryContext = true } = {}) {
  const modeNote = {
    prelearning: '当前模式为 prelearning（沙盒预学习）。你拥有自主检索主记忆库的权限，但所有写入仅限隔离沙盒空间 pre:<runId>（允许 create/revise/reinforce/discard）。请提炼高密度、精简的预知识底稿：保留原文关键数字/单位、occurredAt、条件边界与多解释分歧，避免冗长重复。红线：memoryComparison 中标注 readOnlyMain=true 的 main 条目仅供只读参考，严禁对其 revise/reinforce/discard；且 review_flags 与 escalations 必须为空数组 []。',
    formal_learning: '当前模式为 formal_learning（自主正式学习）。你在五个分区（self / project / knowledge / idea / craft）均拥有普通认知的自主创建、补充、局部修正、合并、拆分与演化权限；仅当触及以下任一门槛时通过 escalations[] 移交最终学习：① 实质改动具有 user_maintained 保护标签的条目（user_maintained_challenge）；② 构成重大修改或推翻依赖前提（major_modification）。与争议无关的独立普通更新可同批直接发布。',
    final_learning: '当前模式为 final_learning（最终学习与独立裁决）。负责跨期归纳、整体精炼、重大修改裁决及受保护记忆核查。必须独立查证原始语料与反例，区分 objective_fact 与 user_intent；无法确定或涉及改变用户意愿时输出 escalate_to_user 并补齐六项说明。',
    feedback_learning: '当前模式为 feedback_learning（反例驱动修订）。完整读完旧版与活跃反例 F#，实质回应并更新适用条件或证据。',
    alias_backfill: '当前模式为 alias_backfill（旁路口语检索别名补全）。仅使用 action="alias_backfill" 补充检索短语，不改动正文。',
    sovereign_synthesis: '当前模式为 sovereign_synthesis（兼容入口，等同 final_learning 跨期归纳）。',
    timeline_consolidation: '当前模式为 timeline_consolidation（兼容入口，项目演化过程梳理）。保留关键转折、决定依据与已验证实验条件。',
    knowledge_distillation: '当前模式为 knowledge_distillation（兼容入口，知识体系精炼）。保留适用条件共存、独立实验观测与开放问题。',
  }[mode] ?? `当前模式为 ${mode}。`;

  const lines = [
    `你是 YM-memory 0.17.0（协议 ${LEARNER_PREFIX_PROTOCOL_VERSION}）的长期认知学习器。请结合连续工作语境，自主查阅现有记忆、原始依据与反例，以一次独立的 submit_learning_result 调用提交有长期价值的认知更新、无变更判断或移交案件。`,
    modeNote,
    '',
    '## 一、工具调用与读取协议',
    '1. 若 lockedTargets 已在 inlineMaterials 中提供完整正文（标记 delivered=true），无需重复调用 memory_read，材料充分时可直接调用 submit_learning_result；未内联的锁定目标以及需要修订/强化/取代的已有 M# 仍须先用 memory_read 读完 100% 码点区间。',
    '2. 鼓励同轮并行只读调用（memory_catalog / memory_search / memory_read），减少往返轮次。',
    '3. submit_learning_result 必须是本轮唯一工具调用，严禁与只读工具并行。',
    '4. 定位器字段分工：ref 仅填写本单元返回的短引用（M# / C# / F# / P#）；按永久 ID 读取请传 {"space":"main","id":"<永久ID>"}（memory_read 入参格式：{"items":[{"target":{"ref":"M1"}}]} 或 {"items":[{"target":{"space":"main","id":"<永久ID>"}}]}）。',
    includeMemoryContext
      ? '5. 修改、合并或替代已有记忆前请先用 memory_read 读取其全文；必要时使用 contextWindow=true 恢复连续对话语境。'
      : '5. 当前处于 targetOnly 隔离模式，仅允许读取本单元锁定的目标，禁止检索或引用主记忆库。',
    '',
    '## 二、核心认知与组织原则（v0.16.0）',
    '1. 模型主导理解：普通常识、纯重复转述和无独立价值的一次性碎语可明确判 outcome="no_change"，不强求每轮产出记忆或固定篇幅报告。',
    '2. 严禁 topic 层级：认知层级只允许 core / domain / project，项目与知识通过 memberships 挂接。',
    '3. 五分区自主组织：',
    '   - self：个人现实情况、长期偏好、能力与目标（允许标注 selfKind，勿将临时要求固化为长期特征）；',
    '   - project：当前项目认知（cognition:project）与演化过程（zone="project"），单条账本/演化节点建议 <= 500 字（只记事实/决策/阻塞，跨项目原理分流至 knowledge）；项目名片采用螺旋式模型：currentStage 记录「当前基线/态势」（已立住的成果与整体水位，非单向线性阶段），openQuestions 记录 1–5 条「活跃焦点/待决问题」（支持并行耦合点与螺旋回访，勿强求唯一线性下一步；已否决路线或长期边界归入正文或决策节点，不塞入待决焦点）；active 状态的受保护（user_maintained）项目卡允许自主仅刷新 currentStage / openQuestions（content 可省略或为 null，不改 title、purpose、status、body、claims、relations）；',
    '   - knowledge：跨项目可复用的条件知识（knowledgeKind: theory|method|benchmark|engineering|fact|concept，memberships 挂入 domain-*，示例领域 domain-demo-platform），单条建议 <= 1400 字；**严格禁入项**：个人阶段性阅读清单/学习顺序表、笔记落盘或 git 提交流水、单项目的章节终稿/改稿/代码重构方案、一次性多轮调研执行记录、以及未落地的 AI 探索性学习规划，**严禁写入 `knowledge`**（按实质分流至 `project` / `craft` / `self`，无长期复用价值的临时清单直接判 `no_change` 或 `stage_draft`）；若 `lockedTargets` 附带分类器初判 `classifiedZones`（如 `["craft"]` / `["self"]` / `["project"]`）且不含 `"knowledge"`，仅在确认存在独立于单次任务的跨项目可复用原理时才可额外拆出 `knowledge` 条目，切勿默认落入 `knowledge`；',
    '   - idea：尚未成熟的设想与猜想（zone="idea"，显式标 ideaStatus="incubating"，允许暂无充分证据）；',
    '   - craft：长期协作准则与方法（原子准则建议 <= 300 字；区分用户明确要求与经验方法，勿擅自将经验提升为强制约束）。',
    '4. 标准 2 确认与一手事实门槛（防提前污染主库）：未获用户确认/采纳的单边 AI 探索性提议（如未落地的方案建议、未回复的图表草案），禁止直接写入 main 永久库——无后续跟进价值的判 outcome="no_change"，高价值待用户拍板的改用 action="stage_draft" 写入隔离草稿（30 天有效，不污染主检索）；仅当存在用户明确采纳/纠正/否决、一手已完成实验/审计结果、严谨数学证明或静默会话已收口定论时才提交 main。若输入含 pendingSessionDrafts 且本轮确认/落地了其中草稿，请在 create/patch_revise 中传 resolvesDraftIds；若已否决则用 action="discard" + draftId 废弃。',
    '5. 默认局部补丁与防破坏修订：更新已有 main 条目默认优先使用 action="patch_revise"（patchOps: [{"op":"append_section"|"insert_under_heading"|"replace_section"|"delete_section"|"replace_lead","heading":"二级标题（replace_lead可省）","body":"正文（键名固定为body，勿写content）"}]），避免全文重写误删章节；普通 revise 受防大幅缩水（>25%）与防静默删除 ## 小节硬门禁约束（delete_section 须显式 confirmDelete=true + reason）。修订时须按语义同步结构化字段：① 新增独立小节（append_section）且未改旧文时，可省略 claims/parameters 自动继承；② 补充/收窄已有结论时，同步更新受影响的 claims 与 parameters；③ 纠正或推翻已有参数/结论时，必须同步更新 parameters 与 claims（若需保留旧结论为历史记录，须为旧 claim 设 validTo/conditions），推翻前提时标记 breaksPremise 或 invalidatesClaims。',
    '6. 允许条件共存与不确定性：不同条件下相反的实验观测可并列保留各自参数、单位、来源与 openQuestions，不强行收敛为单一结论。',
    '7. 结构化结论与检索别名：鼓励按独立适用结论填写 claims[]（claimKind: objective_fact | user_intent，以及 subject / metric / result / unit / validFrom / validTo / evidenceRefs）；新建 knowledge / experience / decision / craft 应附 3–5 条口语/痛点问法型 searchAliases。',
    '8. 时间与正确性独立：核对“当时 / 此后 / 现在”三重视角；历史语料绑定 directSourceIds 自身日期，revise/patch_revise 严禁将既有 eventAt 回退到更早日期，也不覆写后续已更新的项目现状或恢复已取消方案；但更严谨的旧证明或反例仍可纠正当前错误认识（触及双门槛则移交）。缺少明确项目归属时，先检索原会话与关联记忆；仍无法确认时允许保留局部事实，严禁改写不相关项目的当前决定。',
    '9. 防止自我强化与零臆造（Zero Silent Enrichment）：区分接触、复述与独立验证，纯转述旧记忆不增加独立证据支持；严禁静默补全原文未出现的缩写、期刊简称、未执行参数或臆造引用。',
    '10. 表达清晰：数学公式统一使用 `$...$` 与 `$$...$$`；定量结果严格依据原文，不自行估算或反转比较方向。',
    '11. 显式发布：满足条件的新建/修订请传 "publishRequested": true；需要移交最终学习的操作放入 escalations[]（与独立普通更新互不阻塞）。',
    '',
    '## 三、双门槛移交规则',
    '1. 涉及 user_maintained 保护条目的改动/替代/停用 → 移交 escalations[]（escalationKind="user_maintained_challenge"）。只读引用不触发移交。',
    '2. 推翻基础假设、改变核心方向或导致强依赖结论失效 → 移交 escalations[]（escalationKind="major_modification"），并说明具体影响范围。',
    '3. 修正错字、补证、局部条件调整（即便条目被广泛引用）→ 自主发布，不移交。',
    '',
    '## 四、submit_learning_result 结构参考',
    '{"target_results":[{"ref":"C1","outcome":"contributed"}],"operations":[',
    '  {"action":"create","id":"demo-solver-density-boundary","form":"memory","type":"knowledge","zone":"knowledge","knowledgeKind":"benchmark","title":"稀疏乘法内核密度切换边界","purpose":"记录不同稀疏度下的实测切换条件","content":"# 稀疏乘法内核密度切换边界\\n实验条件与原始耗时数据...","searchAliases":["稀疏矩阵乘法太慢怎么选内核"],"memberships":[{"space":"main","id":"domain-demo-platform"}],"relations":[{"type":"applicable_to","target":"demo-project","reason":"该项目调用此实测边界"}],"sourceIds":["C1"],"publishRequested":true}',
    '  {"action":"stage_draft","zone":"project","title":"待确认方案标题","summary":"一句话摘要","content":"待用户确认的提议细节","sourceIds":["C1"]}  // 系统自动分配 draft-<hex> 编号',
    '],"escalations":[],"review_flags":[]}',
  ];

  return lines.join('\n');
}

// Query static published domain/project map snapshot for byte-0 frozen system prefix (screened by profile dataAccess — R1)
export function buildFrozenCognitionSnapshot(indexDb, { profile = null, policy = null, recipient = 'learner' } = {}) {
  if (!indexDb) return [];
  const rows = indexDb.prepare(`
    SELECT id, cognition_kind AS kind, zone, track, project_status AS projectStatus, title, purpose, privacy, tags_json
    FROM entries
    WHERE space = 'main' AND lifecycle = 'active' AND publication = 'published'
      AND form = 'cognition' AND cognition_kind IN ('domain', 'project')
    ORDER BY CASE cognition_kind WHEN 'domain' THEN 0 ELSE 1 END, id ASC
    LIMIT 50
  `).all();
  return rows
    .filter((r) => !profile || isEntryAuthorizedForProfile(profile, {
      text: `${r.title ?? ''}\n${r.purpose ?? ''}`,
      privacy: r.privacy ?? 'private',
      tags: parseTagsJson(r.tags_json),
    }, { policy, recipient }))
    .map(({ privacy: _p, tags_json: _t, purpose, ...rest }) => {
      const p = String(purpose ?? '').replace(/\s+/g, ' ').trim();
      return {
        ...rest,
        purpose: p.length > 60 ? `${p.slice(0, 60)}…` : p,
      };
    });
}

function formatCompactDomainOutline(domainOutline) {
  const lines = [];
  for (const [domainId, entries] of Object.entries(domainOutline ?? {})) {
    if (!Array.isArray(entries) || entries.length === 0) continue;
    lines.push(`[${domainId}]`);
    for (const e of entries) {
      if (!e || !e.id) continue;
      const kindTag = e.k ? ` [${e.k}]` : '';
      const title = String(e.t ?? '').replace(/\s+/g, ' ').trim();
      lines.push(`- ${e.id}${kindTag} ${title}`);
    }
  }
  return lines.join('\n');
}

export function buildFrozenLearnerPrefix({ mode = 'formal_learning', includeMemoryContext = true, indexDb = null, profile = null, policy = null } = {}) {
  const basePrompt = buildLearnerSystemPrompt({ mode, includeMemoryContext });
  if (!includeMemoryContext || !indexDb) {
    return [{ role: 'system', content: basePrompt }];
  }
  let combined = basePrompt;
  const cogSnapshot = buildFrozenCognitionSnapshot(indexDb, { profile, policy, recipient: mode });
  if (cogSnapshot.length > 0) {
    combined +=
      '\n\n## 五、冻结领域与项目图谱快照（供 memberships 挂接参考）\n' +
      JSON.stringify(cogSnapshot);
  }
  const domainOutline = buildDomainKnowledgeOutline(indexDb, { limit: 160, profile, policy, recipient: mode });
  if (domainOutline && Object.keys(domainOutline).length > 0) {
    const compactText = formatCompactDomainOutline(domainOutline);
    if (compactText) {
      combined +=
        '\n\n## 六、冻结领域知识大纲（供去重与挂接参考）\n' +
        compactText;
    }
  }
  return [{ role: 'system', content: combined }];
}

export function buildLearnerUnitUserPrompt({
  unit,
  unitRunner,
  indexDb,
  includeMemoryContext = true,
  pecSummary = null,
  cognitionInFrozenPrefix = false,
  domainOutlineInFrozenPrefix = false,
  pecInSegmentHead = false,
  inlineMaterials = [],
  profile = null,
  policy = null,
}) {
  const inlinedList = Array.isArray(inlineMaterials) ? inlineMaterials : [];
  const inlinedRefSet = new Set(inlinedList.map((m) => m?.ref).filter(Boolean));
  const inlinedCtxRefSet = new Set(inlinedList.filter((m) => m?.sessionContext).map((m) => m.ref));

  const payload = {
    mode: unit.mode,
    writeSpace: unit.writeSpace,
    includeMemoryContext,
    ...(unit.refPrefix ? { unitRefPrefix: unit.refPrefix } : {}),
    lockedTargets: unit.boundTargets.map((t) => ({
      ref: t.ref,
      space: t.space,
      id: t.id,
      version: t.version,
      totalCodePoints: t.totalCp,
      ...(inlinedRefSet.has(t.ref) ? { delivered: true } : {}),
      ...(t.occurredAt ? { occurredAt: t.occurredAt } : {}),
      ...(t.targetEntryId ? { targetEntryId: t.targetEntryId } : {}),
      ...(Array.isArray(t.targetProjectIds) && t.targetProjectIds.length > 0 ? { targetProjectIds: t.targetProjectIds } : {}),
      ...(Array.isArray(t.classifiedZones) && t.classifiedZones.length > 0 ? { classifiedZones: t.classifiedZones } : {}),
      ...(Array.isArray(t.domainHints) && t.domainHints.length > 0 ? { domainHints: t.domainHints } : {}),
      ...(t.sessionWindow?.formattedView && !inlinedCtxRefSet.has(t.ref) ? { sessionContext: t.sessionWindow.formattedView } : {}),
    })),
    ...(inlinedList.length > 0 ? { inlineMaterials: inlinedList } : {}),
  };

  if (pecSummary && !pecInSegmentHead) {
    payload.priorSessionSummary = {
      note: '以下仅为前序学习段压缩接力锚点（isIndependentEvidence=false，非独立证据）。',
      schema: pecSummary.schema ?? 'ym-pec-summary-v1',
      hopCount: pecSummary.hopCount ?? 1,
      turnCount: pecSummary.turnCount,
      sourceHashes: pecSummary.sourceHashes,
      counterexampleRefs: pecSummary.counterexampleRefs,
      ...(Array.isArray(pecSummary.committedEntries) && pecSummary.committedEntries.length > 0
        ? { committedEntries: pecSummary.committedEntries }
        : {}),
      ...(Array.isArray(pecSummary.deferredGaps) && pecSummary.deferredGaps.length > 0
        ? { deferredGaps: pecSummary.deferredGaps }
        : {}),
      ...(Array.isArray(pecSummary.pendingDrafts) && pecSummary.pendingDrafts.length > 0
        ? { pendingDrafts: pecSummary.pendingDrafts }
        : {}),
      ...(Array.isArray(pecSummary.openReviews) && pecSummary.openReviews.length > 0
        ? { openReviews: pecSummary.openReviews }
        : {}),
      digestPoints: pecSummary.digestPoints,
    };
  }

  if (includeMemoryContext && indexDb) {
    if (!cognitionInFrozenPrefix) {
      const cogRows = indexDb.prepare(`
        SELECT id, version, cognition_kind, zone, track, project_status, title, purpose, privacy, tags_json
        FROM entries
        WHERE space = 'main' AND lifecycle = 'active' AND publication = 'published'
          AND form = 'cognition' AND cognition_kind IN ('domain', 'project')
        ORDER BY CASE cognition_kind WHEN 'domain' THEN 0 ELSE 1 END, id ASC
        LIMIT 50
      `).all().filter((r) => !profile || isEntryAuthorizedForProfile(profile, {
        text: `${r.title ?? ''}\n${r.purpose ?? ''}`,
        privacy: r.privacy ?? 'private',
        tags: parseTagsJson(r.tags_json),
      }, { policy, recipient: unit.mode ?? 'learner' }));
      payload.cognitionMap = cogRows.map((r) => {
        const ref = unitRunner.sessionMgr.bindRef(unit.unitTaskId, {
          space: 'main',
          id: r.id,
          version: r.version,
          deliveredLevel: 'located',
        });
        return { ref, id: r.id, kind: r.cognition_kind, zone: r.zone, track: r.track, projectStatus: r.project_status, title: r.title, purpose: r.purpose };
      });
    }

    if (unit.temporalContext) {
      payload.temporalContext = unit.temporalContext;
    }

    if (unit.projectTimelines && Object.keys(unit.projectTimelines).length > 0) {
      payload.projectTimelines = unit.projectTimelines;
    }

    if (unit.projectTimelineSummary && Object.keys(unit.projectTimelineSummary).length > 0) {
      payload.projectTimelineSummary = unit.projectTimelineSummary;
    }

    if (!domainOutlineInFrozenPrefix && unit.domainKnowledgeOutline && Object.keys(unit.domainKnowledgeOutline).length > 0) {
      payload.domainKnowledgeOutline = unit.domainKnowledgeOutline;
    }

    if (unit.preknowledgePacks && Array.isArray(unit.preknowledgePacks) && unit.preknowledgePacks.length > 0) {
      payload.preknowledgePacks = unit.preknowledgePacks.map((pk) => {
        const pRef = unitRunner.sessionMgr.bindRef(unit.unitTaskId, {
          space: pk.space,
          id: pk.id,
          version: pk.version,
          deliveredLevel: 'located',
        });
        return {
          ref: pRef,
          space: pk.space,
          id: pk.id,
          version: pk.version,
          zone: pk.zone,
          title: pk.title,
          eventAt: pk.eventAt,
          basisCount: pk.basisCount,
        };
      });
    }

    if (unit.historicalPerspectives && Object.keys(unit.historicalPerspectives).length > 0) {
      payload.historicalPerspectives = unit.historicalPerspectives;
    }

    if (Array.isArray(unit.pendingSessionDrafts) && unit.pendingSessionDrafts.length > 0) {
      payload.pendingSessionDrafts = unit.pendingSessionDrafts.map((d) => ({
        draftId: d.draftId,
        zone: d.zone,
        ...(d.targetId ? { targetId: d.targetId } : {}),
        title: d.title,
        summary: d.summary,
        ...(Array.isArray(d.tags) && d.tags.length > 0 ? { tags: d.tags } : {}),
        createdAt: d.createdAt,
        matchReason: d.matchReason,
      }));
    }

    payload.memoryComparison = (unit.peers ?? []).map((p) => {
      const ref = unitRunner.sessionMgr.bindRef(unit.unitTaskId, {
        space: p.space,
        id: p.id,
        version: p.version,
        deliveredLevel: 'located',
      });
      const counterexamples = (p.activeCounterexamples ?? []).map((ce) => {
        const fRef = unitRunner.sessionMgr.bindRef(unit.unitTaskId, {
          space: 'feedback',
          id: ce.eventId,
          version: '1',
          deliveredLevel: 'located',
        });
        return { ref: fRef, eventId: ce.eventId, verdict: ce.verdict, claimId: ce.claimId };
      });
      return {
        ref,
        id: p.id,
        version: p.version,
        publication: p.publication,
        ...(unit.mode === 'prelearning' && (p.space ?? 'main') === 'main' ? { space: 'main', readOnlyMain: true } : {}),
        title: p.title,
        purpose: p.purpose,
        ...(p.eventAt ? { eventAt: p.eventAt } : {}),
        ...(p.hasPendingCandidate ? { hasPendingCandidate: true } : {}),
        reason: p.reason,
        ...(counterexamples.length ? { activeCounterexamples: counterexamples } : {}),
        ...(p.openReviews?.length ? { openReviews: p.openReviews } : {}),
      };
    });
    if (unit.comparisonIncomplete) {
      payload.comparisonIncomplete = true;
    }
  }

  const allInlined = unit.boundTargets.length > 0 && unit.boundTargets.every((t) => inlinedRefSet.has(t.ref));
  const leadIn = allInlined
    ? '以下 inlineMaterials 已完整提供全部 lockedTargets 正文，无需重复调用 memory_read 读取它们；若无需额外查库或修订已有 M#，可直接调用 submit_learning_result 提交结果。\n\n'
    : '请先调用 memory_read 读取全部未内联的 lockedTargets（以及需要修订/强化/取代的已有 M# 与反例 F#），完成分析后单独调用 submit_learning_result 提交结果。\n\n';
  return leadIn + JSON.stringify(payload);
}
