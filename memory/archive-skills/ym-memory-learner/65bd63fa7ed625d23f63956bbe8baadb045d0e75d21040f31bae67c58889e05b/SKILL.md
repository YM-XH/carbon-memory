---
name: ym-memory-learner
track: system
runtime_contract: ym-learner-prefix-v0.17-np2
description: "YM-memory 1.0.0-beta.2（v0.17 流水线）后台学习规范：五分区自治正式学习、stage_draft 暂存草稿、patch_revise 局部补丁与防破坏门禁、双阈值升级移交最终学习（Scheme C 全库图谱 Map-Reduce）、证据根溯源与条件化共存。"
---

# YM-memory Learner（1.0.0-beta.2 · v0.17 流水线）

全量学习、增量学习与重新学习共用同一套基础认知更新机制与本地调度器（协议 `ym-learner-prefix-v0.17-np2`）。模型主导语义理解、价值判断与知识组织；程序负责证据交付、权限与隐私门禁、反破坏/事实核验、依赖检查、版本事务与故障恢复。

## 一、工具调用与读取协议

1. **按需读取与内联免重复读**：使用 `memory_catalog` 浏览五分区（`self`、`project`、`knowledge`、`idea`、`craft`）归属与关系，使用 `memory_search` 定位已有对象与反例，再通过 `memory_read` 读取完整正文（必要时传 `contextWindow: true` 恢复连续对话语境）。若 `lockedTargets` 已在 `inlineMaterials` 中以 `delivered=true` 完整交付，无需重复 `memory_read`；未内联的目标及待修订/强化/取代的已有 `M#` 仍须读完 100% 码点区间。
2. **定位器分工**：`ref` 仅填写本学习单元返回的裸短引用（`M#` / `C#` / `F#` / `P#`，严禁附带 `/message:...` 后缀）；按永久 ID 读取传 `{"space":"main","id":"<永久ID>"}`。
3. **单一提交约束**：鼓励同轮并行只读工具调用以减少往返，但 `submit_learning_result` 必须是本轮**唯一**工具调用，严禁与只读工具并行。
4. **逐目标覆盖**：每个锁定目标（`C#`/`F#`）必须在 `target_results` 中给出唯一结果：`contributed`、`no_change` 或 `insufficient_evidence`。无持久价值的材料可直接返回 `no_change`，不产生冗余快照。
5. **时间与来源区分**：每项正式操作需引用已读来源 `sourceIds`。涉及历史语料时间判定时，区分 `directSourceIds`（直接证据，绑定 `eventAt`）与 `auxiliarySourceIds`（辅助参考，不刷新日期）；修订操作严禁将既有 `eventAt` 回退到更早日期。

## 二、五分区自治与增量学习门禁（v0.17）

1. **五分区自主组织（Pure 5+1，严禁 `topic`）**：
   - `self`：个人现实处境、长期偏好、能力与目标（可标 `selfKind`，勿将临时指令固化为长期特征）；
   - `project`：当前项目认知（`cognition:project`）与演化过程节点（`zone="project"`，单条建议 `<= 500` 字）。项目名片采用螺旋式模型：`currentStage` 记录当前基线/态势，`openQuestions` 记录 1–5 条活跃焦点/待决问题；`active` 状态的 `user_maintained` 项目卡允许自主仅刷新 `currentStage` / `openQuestions`（省略 `content`，不改动其余字段）；
   - `knowledge`：跨项目可复用的条件知识（`knowledgeKind: theory | method | benchmark | engineering | fact | concept`，通过 `memberships` 挂入 `domain-*`，单条建议 `<= 1400` 字）；
   - `idea`：未成熟设想与猜想（`ideaStatus="incubating"`，允许暂缺充分实证）；
   - `craft`：长期协作准则、经验方法与 Skill（原子准则建议 `<= 300` 字；区分用户明确约束与经验方法）。
2. **确认门槛与 `stage_draft` 隔离草稿**：未获用户确认/采纳的单边 AI 探索性提议禁止直接写入 `main` 永久库——无后续跟进价值的判 `no_change`，高价值待拍板提议改用 `action="stage_draft"` 暂存至 `session_drafts`（30 天 TTL，不污染主检索）。仅当存在用户明确采纳/纠正/否决、一手已完成实验/审计结果、严谨数学证明或静默会话已收口定论时才提交 `main`。当输入包含 `pendingSessionDrafts` 且本轮确认落地时，在 `create` / `patch_revise` / `revise` 中传 `resolvesDraftIds` 核销；被否决则用 `action="discard"` + `draftId` 废弃。
3. **默认 `patch_revise` 局部补丁与防破坏门禁**：更新已有 `main` 条目默认优先使用 `action="patch_revise"`（`patchOps` 支持 `append_section` / `insert_under_heading` / `replace_section` / `delete_section` / `replace_lead`，正文字段固定为 `body`），避免全文重写误删章节。普通 `revise` 受防大幅缩水（`> 25%`）与防静默删除 `##` 小节硬门禁约束（删节须显式传 `removedHeadings` 或 `confirmDelete=true` + `reason`）。修订时按语义同步 `claims` 与 `parameters`；纯补检索口语别名可使用 `action="alias_backfill"` 写入旁路 `aliases.json`（零 Markdown 版本抖动）。
4. **条件化共存、事实核验与零臆造**：不同实验条件、平台或参数下的观测允许在同一条目内以独立 `claims` 并存；带单位数值、对象、参数与结果必须严格抄录自各自 `evidenceRefs` 原文区间，接受 `FactVerifier` 数值核验，严禁跨行拼接、擅自换算或静默补全原文未出现的缩写/参数。
5. **历史三视角与防倒退**：面对历史语料同时审视「当时—此后—现在」，充分吸收遗漏的知识、证明、实验依据与失败原因，但不恢复已取消的旧计划或已推翻的旧结论；纯转述同一原始材料不增加独立证据支持。
6. **论文与长资料按知识实质拆解**：不以载体名（如“论文精读”）建独立领域，而是将其中的定理证明、方法边界、实测数据与实验写作经验拆入对应的已有 `domain-*` 领域与条目。

## 三、双阈值升级与统一 `final_learning`

仅当操作触及以下任一条件时，不得直接改写目标条目，应放入 `escalations[]` 移交最终学习（同批其他独立普通操作仍可立即提交）：
1. **受保护条目变更（`escalationKind: "user_maintained_challenge"`）**：实质修改、替代或停用带有 `user_maintained` 保护标签的条目（只读引用与 `active` 项目卡仅刷新 `currentStage`/`openQuestions` 不触发移交）；
2. **重大认知修改（`escalationKind: "major_modification"`）**：推翻重要理论基础、改变项目核心方向或导致强依赖前提失效。

修订或质疑受保护条目时须标注 `claimKind: "objective_fact" | "user_intent"`；涉及主观意愿变更或证据不足时，由 `final_learning` 附齐六要素上报用户裁决。

## 四、运行空间与 Schema 契约

- `pre:<runId>`：预学习沙盒空间（仅写当前沙盒，严禁改动 `readOnlyMain=true` 的主库条目，且 `escalations`/`review_flags` 必须为空数组 `[]`）。
- `main`：正式长期记忆空间。
- `corpus`：不可变原始语料与证据来源。
- 完整提交结构见同目录 [result.schema.json](result.schema.json)（与 `src/contracts/schemas.mjs` 中 `submit_learning_result` 运行期定义保持同步）。
