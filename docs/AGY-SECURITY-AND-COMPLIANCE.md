# Antigravity (AGY) Plugin Security, Permissions & Compliance

本文档面向 **Google Antigravity (AGY)** 生态合作审核与安全合规评审，说明 `dsh-chat-import` 插件（`integrations/antigravity/`）的本地可执行组件、权限边界、网络监听策略与用户数据保护机制。

---

## 1. 插件清单与组件声明

- **插件标识**：`dsh-chat-import`（版本 `0.26.10`）
- **源码仓库**：`https://github.com/ai-workspace-lab/dsh-chat-import`
- **插件目录**：`integrations/antigravity/`
- **包含组件**：
  - `skills/dsh-chat-import/SKILL.md`：指导智能体按需发现、分页读取与生成交接包。
  - `rules/chat-import-handoff.md`：`trigger: model_decision`，约束智能体不直接修改源智能体会话目录，并显式报告降级项。
  - `mcp_config.json`：本地 stdio MCP Server（server key: `import`）。
  - `sidecars/chat-import/sidecar.json`：辅助边栏 Web UI（`SIDECAR_UI_ENTRYPOINT_AUX_PANE`）。

---

## 2. 本地可执行组件安全边界

### 2.1 `mcpServers`（`npx -y dsh-chat-import mcp`）

- **传输协议**：纯本地 `stdin` / `stdout` newline-delimited JSON-RPC 2.0（`MCP_PROTOCOL_VERSION = "2024-11-05"`），无外部网络请求、无远程上报、无遥测。
- **暴露工具（仅 4 个有界工具，无任意 Shell 执行工具）**：
  1. `chat_import_scan`：只读扫描本机已支持的智能体会话元数据。
  2. `chat_import_read`：只读解析会话，支持 `summary` / `turns`（分页）/ `full` 三种有界输出。
  3. `chat_import_preview`：纯内存 dry-run 预览交接包，零磁盘写入。
  4. `chat_import_handoff`：将交接包（`.handoff.md` + `.interchange.json`）原子写入目标工作区 `<cwd>/.agent/handoffs/` 或 `~/.gemini/antigravity/scratch/dsh-chat-import-handoffs/`。

### 2.2 `sidecars`（`npx -y dsh-chat-import ui`）

- **回环绑定（Loopback-Only）**：仅绑定 `127.0.0.1` 与 Antigravity 注入的 `ANTIGRAVITY_SIDECAR_WEB_PORT`（未设置时回退 `PORT` 或临时端口 `0`），绝不监听 `0.0.0.0` 或可路由网卡。
- **写操作令牌校验**：当宿主注入 `ANTIGRAVITY_SIDECAR_UI_TOKEN` 时，所有 `POST` 请求（如 `POST /api/handoff`）强制校验请求头 `x-sidecar-token` 或查询参数 `?token=`，未通过返回 `HTTP 401`。
- **缓存与路径安全**：HTML 与 JSON API 均设置 `Cache-Control: no-store`；前端仅使用相对路径 `./api/*`；所有动态文本均通过 `textContent` 渲染，避免 XSS。
- **进程生命周期**：监听 `SIGINT` / `SIGTERM` 优雅关闭 HTTP 服务并退出。

### 2.3 `ConversationService` 调用（创建左侧边栏会话）

- 当用户在边栏选择「AGY 左侧会话 + 交接包」时，Sidecar 读取宿主环境变量 `ANTIGRAVITY_LS_ADDRESS` 与 `ANTIGRAVITY_CSRF_TOKEN`，仅向本机 Language Server 发送 `POST /product.v1.ConversationService/CreateConversation`（携带 `Connect-Protocol-Version: 1` 与 `x-antigravity-csrf-token`）。
- CSRF Token 仅在内存中使用，不落盘、不写入交接文件、不打印至日志。
- 若 Language Server 返回异常，Sidecar 仍保留已生成的本地交接包并向前端显式返回 `conversationError`，不静默吞错。

---

## 3. 数据隐私与只读保护

1. **绝不原地修改源会话**：对 `~/.codex/`、`~/.grok/`、`~/.local/share/opencode/`、`~/.dsh/`、`~/.claude/` 及 `~/.gemini/` 下的原始会话与数据库**严格只读**（SQLite 统一以只读方式打开）。
2. **不伪造闭源库**：不向 Antigravity 的闭源 protobuf `conversations/*.db` 或 `conversation_summaries.db` 直接写库。
3. **零外联与零遥测**：除用户显式配置 `npx` 从 npm 下载包外，运行时本身不发起任何外部 HTTP/HTTPS 请求，不收集或上传任何对话内容。
4. **显式降级报告**：当遇到上下文截断（`turns-truncated`）、工具输出截断（`tool-output-truncated`）或未内联附件（`attachment-skipped`）时，均在交接文档与返回值中如实列出。

---

## 4. 自建分发（GitHub + `marketplace.json` + npm）与上架前清单

- **npm 包发布**：
  - `package.json` 已声明 `"bin": { "dsh-chat-import": "bin/dsh-chat-import.mjs" }`，运行时仅依赖内置 `node:sqlite` 与 `fzstd`（Node `>=22.13`）。
  - 执行 `npm publish` 后，用户无需克隆仓库即可通过 `npx -y dsh-chat-import mcp/ui` 运行。
- **GitHub + `marketplace.json` 分发**：
  - 发布方可在生成 GitHub Release 压缩包后，配置包含该产物 URL 和 SHA-256 的 marketplace.json。
  - 使用 `agy plugin validate --strict integrations/antigravity` 校验：0 error、0 warning、0 note。
