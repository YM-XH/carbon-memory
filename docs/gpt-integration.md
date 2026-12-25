# 本地 AI 客户端接入指南 · v1.0.0-beta.4

各客户端在本机通过单文件入口 [ym-memory.mjs](../ym-memory.mjs) 启动 stdio MCP 与会话生命周期 Hook，共享同一份 Tier 0/1 权威 Markdown 记忆库（`memory/`、`skills/`、`config/`）与本机 `.ym-runtime/` 双 SQLite 运行时。

> **环境要求**：Windows 10/11，Node.js `>= 22.15.0`。

## 一键双端安装与更新（推荐）

在你的 YM-memory 目录根目录运行 Windows 启动器：

```powershell
Set-Location '<YOUR_YM_MEMORY_DIR>'
.\ym.cmd install --client all --dry-run
.\ym.cmd install --client all
```

- `--client all` 同时配置 **Codex** 与 **Antigravity**（也可单独传 `codex` 或 `antigravity`）。
- **Codex**：更新 `%USERPROFILE%\.codex\config.toml`（`[mcp_servers.ym_memory]`）、`%USERPROFILE%\.codex\hooks.json`（`SessionStart`），以及仓库内本地插件配置 `plugins/ym-memory/.mcp.json`（`--dashboard-only` 与 `--settings-only`）。
- **Antigravity**：自动创建或更新 `%USERPROFILE%\.gemini\config\mcp_config.json`（或 `.gemini\antigravity\mcp_config.json`，支持 `--antigravity-config` 指定），并在 `%USERPROFILE%\.gemini\config\plugins\ym-memory\` 下安装 `plugin.json`、`hooks.json` 与 `skills/ym-memory-guide/SKILL.md`（含空格路径自动加引号）。
- 安装/更新前自动执行严格握手校验：验证 `initialize` 版本与协议、**8 个工作端核心工具**、`memory_status` 与双端 Hook 协议输出；修改已有文件前会在同级 `.ym-memory-install/` 创建备份，异常自动回滚。

## 会话基础记忆注入（SessionStart / CHECKPOINT）

Hook 统一调用 `node ym-memory.mjs hook <root>`（Antigravity 传 `--antigravity`）：

- **Codex**：在 `startup` / `resume` / `clear` / `compact` 时注入全局冻结前缀（`core` + `role` + `sessionInjection: true` 原则）与工作区项目态势尾注（总上限 `6000` 字符）。首次安装后请在 Codex 的 Hooks 界面审查并信任该 Hook。
- **Antigravity**：在 `SessionStart` 以及 `PreInvocation` 检测到新的 `/compact` `CHECKPOINT` 边界时自动注入，普通轮次零冗余注入。

## 桌面插件与离线管理面板（Dashboard v5）

`ym-memory.mjs mcp` 原生支持 MCP Apps UI（`ui://ym-memory/dashboard`，Brotli-11 内嵌、`connect-src 'none'`）：

- **Antigravity**：可在左侧栏或对话侧栏 `+` 菜单直接打开 **YM-memory**，或在任意对话中调用 `ym_open_dashboard`。
- **Codex**：注册本地 Marketplace（`.agents/plugins/marketplace.json` -> `./plugins/ym-memory`）：
  ```powershell
  Set-Location '<YOUR_YM_MEMORY_DIR>'
  .\ym.cmd install --client codex
  codex plugin marketplace add .
  codex plugin add ym-memory-guide@ym-memory-local
  ```
- **其他 stdio MCP 客户端示例**（将 `<YOUR_YM_MEMORY_DIR>` 替换为实际目录，路径使用 `/`）：
  ```json
  {
    "mcpServers": {
      "ym_memory": {
        "command": "C:/Program Files/nodejs/node.exe",
        "args": ["<YOUR_YM_MEMORY_DIR>/ym-memory.mjs", "mcp"],
        "cwd": "<YOUR_YM_MEMORY_DIR>",
        "env": {
          "YM_MEMORY_ROOT": "<YOUR_YM_MEMORY_DIR>",
          "YM_MEMORY_RUNTIME": "<YOUR_YM_MEMORY_DIR>/.ym-runtime"
        }
      }
    }
  }
  ```

## 卸载与重装

```powershell
.\ym.cmd uninstall --client all --dry-run
.\ym.cmd uninstall --client all
```

卸载仅移除客户端配置中的 YM-memory 条目，不会删除本地记忆库 `memory/`、语料 `corpus/` 或数据库 `.ym-runtime/`。

## 凭据与隐私边界

- API 学习密钥仅保存在本机 Windows Credential Manager（`YM-memory/learner/<ref>`），绝不写入仓库、配置或日志。
- `.ym-runtime/`、`corpus/`、`*.sqlite*` 与 `/plugins/ym-memory/.mcp.json` 均被 `.gitignore` 默认忽略。
