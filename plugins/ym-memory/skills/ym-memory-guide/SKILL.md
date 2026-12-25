---
name: ym-memory-guide
description: Local guide for YM-memory in Codex and Antigravity — 1.0.0-beta.4 (Pure 5+1, user_maintained protection, autonomous 5-zone formal learning with stage_draft & patch_revise, Scheme C strong-model final learning, deep-learning hygiene with historical retirement & silent stale flagging, built-in update checker & auto-updater, and offline Dashboard v5).
---

# YM-memory 使用指南（1.0.0-beta.4）

YM-memory 是独立于具体大语言模型与 AI 平台的本地长期记忆系统（Windows-first），统一服务于 **Codex** 与 **Antigravity**。单文件入口 `ym-memory.mjs` 同时提供 stdio MCP、会话 Hook、CLI 与 `control-worker`；个人记忆库永远留存本地，公开版本仅通过白名单脚本 `npm run export:public` 发布纯框架（源码级零隐私泄露）。

---

## 外部模型怎样使用记忆 · ym-memory/1.0.0-beta.4

工作模型专注于完成当前任务、按需自主检索已有记忆，并仅在**用户明确要求**时执行记忆维护操作。日常学习与记忆积累由后台流水线持续完成，无须工作模型每轮主动提取知识或汇报进度。

### 接续项目与上下文恢复

打开已关联项目目录时，`SessionStart` Hook 会在全局冻结前缀末尾按需注入精简的基础认知与当前项目速览。知道项目 ID 时，直接调用 `memory_read` 并传 `section: "task_context"` 获取项目名片、当前决定、约束与活跃焦点：

```json
{"items":[{"target":{"space":"main","id":"my-project"},"section":"task_context"}],"workspaceRoot":"<YOUR_WORKSPACE_DIR>"}
```

- **自然使用记忆**：已发布且无冲突的记忆直接作为已知事实使用；遇到明确反例、参数冲突（`conditionMatch: "conflict"`）或已停用（`useState: "inactive"`）时直接避开或指错；按条件区分的实验结论会以 `parallelConditions` 并列返回，避免跨行拼接。
- **连续语料上下文**：查阅原始语料时可传 `contextWindow: true` 获取同分支同会话相邻轮次（严格隔离分支并按 `dataAccess` 过滤敏感邻轮）。

### 5+1 分区与知识分型检索

- `memory_catalog` 顶层使用纯净 `@zone:self|project|knowledge|idea|craft` 虚拟目录。
- `memory_search` 输出 `zone`、`knowledgeKind`、`track`、`projectStatus`、`eventAt`、`timelineModule`、`ideaStatus`、`userMaintained` 与 `claimMatches` / `parallelConditions`；支持 `filter.knowledgeKinds` 按 `theory` / `method` / `benchmark` / `engineering` / `fact` / `concept` 过滤。已退隐的历史条目默认折叠至 `historicalItems`（不混入普通当前 Top-K；追溯演变时传 `includeHistorical: true`）。
- 当 `source: "memory"` 召回为 `zero | weak` 时，自动探测 `corpus_fts` 返回 `coldFallbackItems`。
- 检索质量反馈使用 `memory_retrieval_feedback`（与知识正确性反馈 `memory_feedback` 严格分离）；发现记忆疑似过时可提交 `issue: "stale"` 静默标记（零 Markdown / 索引抖动，交由最终学习统一裁决）。

---

## 1. 本地架构（1.0.0-beta.4）

- **三类存储空间**：
  - `main`：长期正式记忆（Tier 0 权威源 `memory/verified/`、`memory/candidate/`、`memory/archive/`、`memory/snapshots/`、`memory/manifest.json`）及 Tier 1 设备账本 `memory/ledger/`；
  - `pre:<runId>`：临时沙盒预知识空间，正式学习完成后安全退役；
  - `corpus`：完整原始语料与可追溯证据基础。
- **双 SQLite 引擎（Tier 2 本地运行时）**：
  - `.ym-runtime/state.<HOSTNAME>.sqlite`（28 张表，含 `learning_receipts`、`maintenance_audits`、`session_drafts`，`synchronous = FULL`）；
  - `.ym-runtime/index.<HOSTNAME>.sqlite`（15 张表，`index_schema_version = 3`，`synchronous = NORMAL`）。
- **8 个工作端核心 MCP 工具**：`memory_catalog`、`memory_search`、`memory_read`、`memory_remember`、`memory_feedback`、`memory_retrieval_feedback`、`memory_status`、`ym_open_dashboard`。
- **原生 Dashboard v5**：严格 CSP（`connect-src 'none'`），全站离线 Markdown + KaTeX MathML，支持 MCP Apps 握手（对话侧栏附加 / 全局视图复制）、抽屉内直接编辑与原子保存（`<= 32,000` 字符）、`user_maintained` 保护切换、按 `opId` 选择性回退、`awaiting_user` 六要素裁决、`pending_final` 裁决包导出、`ym_relearn` 独立重学预览/启动，以及四角色模型与 `dataAccess` 权限总览。

---

## 2. 用户明确维护与 `user_maintained` 保护

### 即时维护（`memory_remember` — 仅在用户明确要求时调用）

统一使用 `action`（已废除旧 `recordKind`）：

- `action: "create"`：创建新记忆并立即生效；
- `action: "update"`：修订指定 ID（推荐传 `expectedVersion`；活跃项目卡仅刷新动态面可传 `preserveProtection: true`；支持可选 `historical: true | false` 退隐至历史层或恢复为当前记忆）；
- `action: "deactivate"`：停用指定条目或指定 `claimId` / `scope`；
- `action: "release_protection"`：解除条目的 `user_maintained` 保护标签。

所有用户明确维护操作自动标记 `user_maintained`、留存不可变快照并写入 `maintenance_audits` 事后审计记录（可按 `opId` 选择性回退）。

### 实证反馈（`memory_feedback`）

对实际影响决策的精确版本或判断（可选 `claimId`）提交反馈（`adopted` / `supports` / `refutes` / `rolled_back` / `inconclusive` / `withdrawn` / `revoked`）。

---

## 3. 四能力持续学习与独立重新学习

所有外部模型调用统一经 `ModelGateway` 六态状态机调度，并严格执行按档案配置的 `dataAccess`（`allowedPrivacy` / `allowSensitive`）数据访问鉴权：

- **分流与分类（`Triage v3` + `classification`）**：确定性降噪分流（用户指令永远旁路放行）+ 多标签识别 `zones[]`、`targetProjectIds[]`、`domainHints[]`、`needsPrelearning` 与 `valueSignal`。
- **预学习（`prelearning`）**：写入 `pre:<runId>` 沙盒建立复杂历史整体认识，不直接修改正式库。
- **正式学习（`formal_learning`）**：会话静默收口（45 分钟 / 15 轮）+ 交错感知切块（8 轮 / 16,000 tokens）+ 0-RTT 内联预投递 + Idle-TTL 冷段与跨模型 0-LLM 预切段；未确认提议写入 `stage_draft`（30 天 TTL），长文更新默认走 `patch_revise` 并通过反破坏与 `FactVerifier` 门禁。仅触及 `user_maintained` 保护记忆或重大修改时移交最终学习。
- **最终学习（`final_learning`）**：统一承担跨期归纳、整体精炼、重大修改裁决、受保护记忆审查与认知卫生维护（L0 过时标记 / 退隐候选 / 覆盖度雷达；L2 `retire_to_historical` / `dismiss_stale`，受证据版本锁与全文核验门禁约束）；支持通过 `ym_final_learning_pack` 导出含服务端清单与权限校验的任务包并结算回填。`ym doctor` 附带只读 `freshnessAudit` 分母透明审计。

```powershell
Set-Location '<YOUR_YM_MEMORY_DIR>'

# 版本、健康自检与模型档案
.\ym.cmd version
.\ym.cmd doctor
.\ym.cmd profile

# 检索、读取、重建索引与独立重新学习
.\ym.cmd status
.\ym.cmd search "<关键词>" --project <projectId>
.\ym.cmd read <id> --task-context
.\ym.cmd materialize
.\ym.cmd relearn preview --project <projectId>
.\ym.cmd relearn start --project <projectId> --scope-hash <hash>
.\ym.cmd dream check
.\ym.cmd final radar
.\ym.cmd final seed-baseline
.\ym.cmd final check

# 版本检测与安全无损自动更新（绝不覆盖 memory/、corpus/、config/ 与 .ym-runtime/）
.\ym.cmd self-update status
.\ym.cmd self-update check --force
.\ym.cmd self-update apply

# 公开框架白名单导出与源码隐私门禁
npm run export:public

# 双端 MCP + Hook + 插件幂等安装与更新
.\ym.cmd install --client all
```

---

## 4. 本地插件与凭据安全

- **Codex 本地插件**：来自 `.agents/plugins/marketplace.json` -> `./plugins/ym-memory`（`1.0.0-beta.4`）。
- **Antigravity 本地插件**：安装至 `%USERPROFILE%\.gemini\config\plugins\ym-memory\`。
- **凭据安全**：API Key 仅保存在本机 Windows Credential Manager，绝不写入配置文件或 Git。
