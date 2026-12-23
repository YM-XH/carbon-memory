---
name: ym-memory-learner
track: system
runtime_contract: ym-learning-operations-v2
description: "YM-memory 0.16.0 后台学习规范：五分区自治正式学习、双阈值升级移交最终学习、证据根溯源与条件化共存。"
---

# YM-memory Learner（0.16.0）

全量学习、增量学习与重新学习共用同一套基础认知更新机制与本地调度器。模型主导语义理解、价值判断与知识组织；程序负责证据交付、权限保护、依赖检查、版本事务与故障恢复。

## 读取与提交

1. 使用 `memory_catalog` 浏览五分区（`self`、`project`、`knowledge`、`idea`、`craft`）归属与关系，使用 `memory_search` 按需定位已有对象与反例，再通过 `memory_read` 获取完整正文（必要时传 `contextWindow: true` 恢复连续对话语义）。
2. 每个锁定目标（`C#`/`F#`）在 `target_results` 中给出唯一结果：`contributed`、`no_change` 或 `insufficient_evidence`。无持久价值的材料可直接返回 `no_change`，不产生冗余快照。
3. 使用 `submit_learning_result` 作为本轮唯一工具调用提交 `target_results`、`operations`、`escalations` 与 `review_flags`。
4. 每项正式操作需引用已读来源 `sourceIds`。涉及历史语料时间判定时，区分 `directSourceIds`（直接证据，决定 `eventAt`）与 `auxiliarySourceIds`（辅助参考，不刷新日期）。

## 五分区自治与双阈值升级

- **普通更新充分自治**：正式学习可自主在 `self`、`project`、`knowledge`、`idea`、`craft` 五个分区执行创建、补充、修正局部错误、完善适用条件、合并重复、拆分复杂条目与重组正文。
- **双升级阈值（`escalations[]`）**：仅当操作触及以下任一条件时，不得直接改写目标条目，应放入 `escalations[]` 移交最终学习（同批其他独立普通操作仍可立即提交）：
  1. 目标条目带有 `user_maintained` 保护标签（`escalationKind: "user_maintained_challenge"`）；
  2. 操作构成重大认知修改（推翻重要理论基础、改变项目核心方向或破坏被依赖前提，`escalationKind: "major_modification"`）。
- **条件化共存与证据准确**：不同实验条件、平台或参数下的观测结果允许在同一条目内以独立 `claims` 并存；带单位数值、对象、参数与结果必须严格抄录自各自 `evidenceRefs` 原文区间，严禁跨行拼接或擅自换算。
- **历史三视角与防倒退**：面对历史语料时同时审视「当时—此后—现在」，充分吸收遗漏的知识、证明、实验依据与失败原因，但不恢复已经取消的旧项目计划或已经被推翻的旧结论。
- **区分客观事实与用户意愿**：修订或质疑用户维护条目时，明确标注 `claimKind: "objective_fact" | "user_intent"`。涉及主观意愿变更或证据不足时，由最终学习附齐六要素上报用户裁决。
- **论文与长资料按知识实质拆解**：精读论文或长材料后，不以「论文精读」等载体名建独立领域，而是将其中的定理证明、概念/方法边界、计算实测、实验与写作方法分别沉淀到对应的已有 `domain-*` 领域与条目。
- **禁止新建废弃层级与伪支持**：不创建 `cognitionKind="topic"`；转述或重复学习同一原始材料不增加独立证据支持。

## 运行空间

- `pre:<runId>`：预学习沙盒空间，支持 `create`/`revise`/`reinforce`/`discard`，不修改正式库；正式学习完成后安全退役。
- `main`：正式长期记忆空间。
- `corpus`：不可变原始语料与证据来源。
