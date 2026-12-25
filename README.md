# Carbon Memory (YM-memory) v1.0.0-beta.4

**本地优先、零运行期第三方依赖**的 AI 长期记忆与持续学习系统，原生支持 **Antigravity** 与 **Codex** 双端 MCP、会话 Hook 与离线管理面板。

> **当前发布定位**：`v1.0.0-beta.4` 面向 **Windows 10/11（Windows-first）** 公开测试。依赖 **Node.js `>= 22.15.0`**（内置 `node:sqlite`）；API Key 仅保存在 Windows Credential Manager，自动后台学习使用 Windows Task Scheduler。macOS / Linux 支持计划在后续版本补充。

## 核心特性

- **4-in-1 单文件零依赖产物**：根目录 [ym-memory.mjs](ym-memory.mjs) 集成 `mcp`（默认 / `--dashboard-only` / `--settings-only`）、`hook`（Codex `SessionStart` + Antigravity `SessionStart` / `PreInvocation CHECKPOINT`）、`cli` 与 `control-worker`。
- **Pure 5+1 认知架构**：按生命周期与更新规则正交划分 `self` / `project` / `knowledge` / `idea` / `craft` + 冷层 `corpus`（无历史 `topic` 层级）。
- **双 SQLite 并发 WAL 与强一致性读路径**：
  - `.ym-runtime/state.<HOSTNAME>.sqlite`（28 表，`synchronous = FULL`）：租约、6 态付费安全账本、`session_drafts`、`maintenance_audits`、学习调度；
  - `.ym-runtime/index.<HOSTNAME>.sqlite`（15 表，`index_schema_version = 3`）：`entries`、`entry_claims`、`graph_edges`、`passages_fts`、`corpus_fts`、`review_cases`；
  - 主线程只读快路径 + `control-worker` 唯一写线程 + Read-Bracket 零陈旧读叠加层。
- **v0.17 增量学习流水线**：`Triage v3`（显式用户指令永远旁路放行）→ 轻量分类（`thinking=disabled`）→ 会话静默收口（45 min / 15 轮）+ 交错感知切块（8 轮 / 16,000 tokens）+ Idle-TTL 冷段与跨模型 0-LLM 预切段（保留字节冻结前缀与连续性锚点）→ `stage_draft`（30 天 TTL 暂存未确认提议）→ `patch_revise` 局部修补 + 反破坏 / `FactVerifier` / 结构一致性硬门禁 → 双阈值升级与统一 `final_learning`。
- **强模型深度学习（Scheme C）与认知卫生**：内置 `$0` 确定性 L0 结构与卫生雷达（漂移/孤岛/重复候选/缺口/过时标记/退隐候选/覆盖度审计）+ 冻结全库 5+1 图谱前缀缓存（Map-Reduce）+ 原子 `merge_into`（自动剥离源 H1、降级源 H2、过滤过期 `belongs_to`、继承源标题与检索别名并全图重定向引用）+ `retire_to_historical` / `dismiss_stale`（证据版本乐观锁 + 100% 正文范围与精确版本核验门禁 + 写不变量闭环）+ `link_relations` / `patch_meta` / `escalations[]` + 定量事实核验与月预算软上限门控。
- **插件新版本检测与安全自动更新**：后台每 24 小时静默检测官方 GitHub Releases / Tags（完整 SemVer 2.0.0 预发布排序 + 2h 失败退避），Dashboard 顶部自动弹出新版横幅；更新严格走代码白名单原子覆盖 + 预检/握手验活 + 失败自动回滚，绝不触碰 `memory/`、`corpus/`、`config/` 与 `.ym-runtime/`（私有开发仓自动禁用后台覆盖）。
- **Dashboard v5 离线 MCP App**：Brotli-11 内嵌、`connect-src 'none'`、全离线 Markdown + KaTeX MathML、MCP Apps 协议握手（对话侧栏直接附加 / 全局视图复制引用）、右侧抽屉内 Markdown 编辑器（`<= 32,000` 字符原子保存）、空闲自动热重载 Worker 与 UI 热更新。
- **三层存储与零版本抖动别名**：Tier 0 可同步真相源（`memory/archive/`、`manifest.json`、`snapshots/`、`retrieval/aliases.json`）+ Tier 1 设备隔离账本（`memory/ledger/events.<device>.jsonl`）+ Tier 2 本机派生运行时（`.ym-runtime/`，可随时删除重建）。

## 3 分钟快速上手（Windows · 双端接入）

```powershell
# 1. 克隆仓库、初始化本地索引并验证运行环境
git clone https://github.com/YM-XH/carbon-memory.git
Set-Location carbon-memory
.\ym.cmd version
.\ym.cmd materialize
.\ym.cmd doctor

# 2. 预览并一键安装到 Antigravity 与 Codex（含 MCP、Hooks 与插件引导，内置握手自检）
.\ym.cmd install --client all --dry-run
.\ym.cmd install --client all

# 3.（可选）注册 Codex 本地插件市场以在 Codex UI 中打开面板与设置
codex plugin marketplace add .
codex plugin add ym-memory-guide@ym-memory-local
```

安装完成后重启对应客户端即可生效。打开面板可在 Antigravity 左侧栏 / 对话侧栏 `+` 菜单选择 **YM-memory**，或在任意对话调用 `ym_open_dashboard`，在「设置」中配置学习模型档案与 API Key（密钥仅存入 Windows Credential Manager）。

## 8 个工作端核心 MCP 工具

| 工具名 | 用途 |
|---|---|
| `memory_catalog` | 浏览纯净 5+1 分区目录（`@zone:self\|project\|knowledge\|idea\|craft`）、项目清单与双向语义关系 |
| `memory_search` | 参数语义感知检索与二维正交融合，支持分组查询、冷层 `corpus_fts` 自动探测，并默认将历史退隐条目折叠至 `historicalItems`（支持 `includeHistorical: true`） |
| `memory_read` | 按码点区间读取正文/Skill，`section="task_context"` 一键恢复项目态势/决策/反例避坑 |
| `memory_remember` | 用户明确维护即时生效（`action: create \| update \| deactivate \| release_protection`，支持可选 `historical: true \| false` 退隐或恢复），自动标记 `user_maintained` 并记入审计 |
| `memory_feedback` | 提交采用与实证反馈（`adopted` / `supports` / `refutes` / `rolled_back` / `inconclusive` / `withdrawn` / `revoked`） |
| `memory_retrieval_feedback` | 独立反馈检索漏召回/偏题/过时（`issue="missing"` 写入旁路 `aliases.json`；`issue="stale"` 静默标记交由最终学习裁决，零 Markdown 版本抖动） |
| `memory_status` | 查看 `VisibilityVector`、双 SQLite 健康、队列积压与待裁决升级事项 |
| `ym_open_dashboard` | 打开离线 Dashboard v5 管理面板 |

## 常用命令行

```powershell
.\ym.cmd status
.\ym.cmd search "<关键词>"
.\ym.cmd read <id> --task-context
.\ym.cmd materialize
.\ym.cmd profile
.\ym.cmd relearn preview --project <projectId>
.\ym.cmd dream check
.\ym.cmd final radar
.\ym.cmd final seed-baseline
.\ym.cmd final check
.\ym.cmd self-update check --force
.\ym.cmd self-update apply
```

## 开发、测试与公开导出

```powershell
npm run build           # 构建根目录单文件 ym-memory.mjs（含 Brotli-11 离线 UI）
npm test                # 离线环境自检（materialize + doctor 完整性校验）
npm run export:public   # 白名单导出纯框架至 dist/public-release/（强制全文本隐私门禁扫描）
```

## 隐私与安全边界

- 个人记忆库（`memory/`）、原始对话语料（`corpus/`）、本机数据库与日志（`.ym-runtime/`）均仅存留本地。
- API 学习密钥仅保存在本机 Windows Credential Manager（`YM-memory/learner/<ref>`），绝不写入配置文件、仓库或日志。
- 详见 [双端客户端接入指南](docs/gpt-integration.md) 与 [架构说明](ARCHITECTURE.md)。

## License

[MIT](LICENSE)
