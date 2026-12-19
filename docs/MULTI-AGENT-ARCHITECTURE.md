# 多智能体支持与跨智能体会话互导扩展架构方案

> 本文记录 `dsh-chat-import` 从「DeepSeek Harness（DSH）专用导入插件」演进为「支持 Codex、AGY（Antigravity）、GROK Build、opencode 及任意智能体的通用会话互导与多宿主安装底座」的完整调研结论、架构方案与分阶段实施路径。
> 相关参考：[architecture.md](architecture.md)、[INTERCHANGE.md](INTERCHANGE.md)、[ROADMAP.md](ROADMAP.md)。

---

## 一、定位结果与现有实现现状

### 1. 代码与数据定位

- **包形态与运行时基线**（见 [package.json](../package.json)）：纯 ESM、零构建产物（客户端侧栏面板 `lib/client.js` 除外），唯一运行时三方依赖为 `fzstd`，要求 Node `>=22.13`（SQLite 读取复用内置 `node:sqlite`）。
- **本地运行数据目录**：
  - `~/.dsh/dsh-chat-import/`：`imports.json`（已导入记录台账）、`ignores.json`（忽略/墓碑记录）、`scan-cache.json`（发现层扫描书签缓存）。
  - `~/.dsh/dsh-chat-import-workspace`：缺省或主目录 `cwd` 会话的兜底专用工作区（见 [architecture.md](architecture.md) D16）。

### 2. 现有架构拆解与核心瓶颈

```text
现有结构（以 DSH 存储为中心）：
Source A..Z ─(lib/convert/*.mjs)─▶ turns IR ─(finishSession)─▶ DSH V3/V4 事件日志 ─▶ DSH sessionPersistence
                                                                        │
导出目标 (claude/codex/kimi/opencode V1) ◀─(lib/export/*.mjs)───────────┘ (强依赖读取 DSH 会话日志)
```

对照两大核心目标——**（1）支持在任意智能体中安装/使用**、**（2）支持跨智能体双向/多向会话迁移与导入**——现有架构存在 4 个核心结构性缺口：

1. **宿主强耦合（阻断目标 1：任意智能体安装使用）**
   - 入口 [lib/index.mjs](../lib/index.mjs) 是 DeepSeek Harness 的 Cordis 插件，硬注入 `['sessionPersistence', 'fs', 'tools']`。
   - 独立 CLI [bin/dsh-chat-import.mjs](../bin/dsh-chat-import.mjs) 原先仅提供只读子命令 `export-md` 与 `doctor`。
   - 缺乏独立的 stdio MCP Server、跨 Agent Skill 包以及面向 Codex / AGY / GROK Build / opencode 的宿主适配包。
2. **转换流水线非对称（阻断目标 2：任意 A → B 互导）**
   - [lib/convert/core.mjs](../lib/convert/core.mjs) 中所有输入转换器在解析出 `turns` IR 后立即调用 `finishSession` 合成为 DSH 事件流；而 [lib/export/index.mjs](../lib/export/index.mjs) 中的导出器直接解析 DSH 事件流，[lib/export-tool.mjs](../lib/export-tool.mjs) 硬编码从 DSH `sessionPersistence` 取数。因此无法绕过 DSH 直接将源 A 导入目标 B。
   - **可复用基座**：[lib/convert/](../lib/convert/index.mjs) 与 [lib/export/](../lib/export/index.mjs) 严格保持**零 DSH 依赖纯函数**（D3），[lib/discovery/discover.mjs](../lib/discovery/discover.mjs) 也已通过 `host` 接口与 DSH `ctx.fs` 解耦，只需抽出通用 IR 枢纽即可打通 N×M。
3. **写侧（Exporter）对四家目标覆盖不全**
   - **Codex**：[lib/export/codex.mjs](../lib/export/codex.mjs) 只生成最小 `rollout.jsonl`（缺新版 `ordinal`、`state_5.sqlite` `threads` 索引与 `session_index.jsonl`），默认落 `~/.dsh/exports/`，不会自动注册进 `~/.codex/` 供桌面端/CLI 直接续聊。
   - **opencode**：[lib/sources/opencode.mjs](../lib/sources/opencode.mjs) 已支持读 V1 与 V2，但 [lib/export/opencode.mjs](../lib/export/opencode.mjs) 仅输出 **V1** `opencode import` JSON（[ROADMAP.md](ROADMAP.md) 已注明 V2 导出尚未验证），而新版 `~/.local/share/opencode/opencode.db` 为纯 V2（仅存在 `session_v2`/`session_message`，无 V1 三表）。
   - **GROK Build**：旧版 `lib/export/grokbuild.mjs` 已在 `v0.20.0` 连同双向写回一起删除（[architecture.md](architecture.md) D12），当前无 Grok 导出能力。
   - **AGY（Antigravity）**：无任何导出/写入适配器。
4. **硬编码 DSH 提示词与图片存储耦合**
   - [lib/convert/events.mjs](../lib/convert/events.mjs) 的 `contextInjectionText` 将迁移环境声明写死为 `"migrated from ... to DeepSeek Harness (DSH)"`。
   - [lib/attachments.mjs](../lib/attachments.mjs) 依赖 DSH 的 `ctx.attachments`，脱离 DSH 宿主后无法直接读取 `$DSH_HOME/attachments` 或跨目标内联图片。

---

## 二、四家目标智能体的契约调研矩阵

| 维度 | Codex (`codex-cli`) | AGY (`agy` / Antigravity) | GROK Build (`grok`) | opencode (V1 / V2) |
|---|---|---|---|---|
| **目标 1：原生插件/扩展接入机制** | • 插件清单：`.codex-plugin/plugin.json` 或 `plugin.json`（`agent-plugins.org` 1.0 schema）+ `skills/` + `mcp.json`<br>• `codex plugin add` / `codex mcp add`<br>• `~/.codex/config.toml` `[mcp_servers.*]` | • 插件目录：`~/.gemini/config/plugins/<name>/`，含 `plugin.json`、`mcp_config.json`、`skills/`、`rules/`、`agents/`<br>• `agy plugin validate --strict` / `agy plugin install`、`agy mcp add` | • 原生支持 `~/.grok/skills/`、`~/.grok/plugins/`（`grok plugin install/validate`）及 `[mcp_servers.*]`<br>• **兼容 Claude Code 布局**：自动拾取 `~/.claude/skills/`、`~/.claude/plugins/`、`~/.claude.json` / `.mcp.json` | • 原生 ESM 插件：`~/.config/opencode/opencode.json` 的 `plugin` 数组，遵循 `@opencode-ai/plugin`（导出 `{ id, server }`，可挂 `tool` 与 `chat.message` / `experimental.chat.messages.transform` / `event` hooks）<br>• 原生 `mcp` 配置 + `skill/` |
| **读侧（作为源）现状** | 完善：支持分页 rollout、`.jsonl.zst`、`compacted` 检查点、`input_image`、桌面端 `[external_agent_tool_call]` 展平信封 | 已支持读 `brain/<id>/.system_generated/logs/transcript.jsonl` + `annotations/*.pbtxt` + `messages/*.json`（见 [antigravity.mjs](../lib/convert/antigravity.mjs)）；需支持 `ANTIGRAVITY_HOME` 多根覆盖 | 已支持读 `summary.json` + `chat_history.jsonl`（见 [grokbuild.mjs](../lib/convert/grokbuild.mjs)）；可补充读取 `updates.jsonl` 中的微秒时间戳 `timestamp_us` 与工具元信息 | 完善：已自动探测 V1/V2 schema 并产出统一中间 JSON（[opencode.mjs](../lib/sources/opencode.mjs)） |
| **写侧（作为导入目标）关键存储契约** | 1. `~/.codex/sessions/YYYY/MM/DD/rollout-<ts>-<uuid>.jsonl`（含 `ordinal`、`session_meta`、`response_item`、`turn_context`）<br>2. `~/.codex/state_5.sqlite` `threads` 表（`id, rollout_path, cwd, title, preview, history_mode, source, originator, created_at, updated_at`）<br>3. `~/.codex/session_index.jsonl`（`{id, thread_name, updated_at}`） | • `conversations/<id>.db`（SQLite 存二进制 protobuf `step_payload`）<br>• `conversation_summaries.db`（含 `raw_summary` blob 与 `conversations_fts`）<br>• **无 `agy conversations import` CLI，且 protobuf schema 未公开** | `~/.grok/sessions/<encodeURIComponent(cwd)>/<uuid>/`：<br>1. `summary.json`（`chat_format_version: 1`, `info:{id,cwd}`, `generated_title`）<br>2. `chat_history.jsonl`（模型上下文）<br>3. **`updates.jsonl`**（驱动 `/load` 与 `--resume` 的权威 UI 日志，ACP `SessionUpdateEnvelope` 格式）<br>4. 可选更新 `~/.grok/sessions/session_search.sqlite`（`session_docs`） | • V1：`opencode import <file>.opencode.json`<br>• **V2**：`~/.local/share/opencode/opencode.db`（WAL 模式）：需确保 `project` 表有对应 `worktree = cwd` 行（外键约束），再写入 `session_v2` + `session_message`（`seq` 唯一递增，`type` 为 `user`/`assistant`/`compaction`/`synthetic`） |
| **目标导入可行性与策略** | **原生可写入（高保真）**：生成合法 rollout JSONL + 幂等注册 `state_5.sqlite` & `session_index.jsonl`（使用原生 `function_call`，避免外部导入展平丢失结构） | **禁止盲目伪造 `.db` protobuf**；采用**二层策略**：<br>1. **MCP 即时读取 + 交接包生成 + `agy -i` / `agy acp` 注入启动新会话**<br>2. 等待官方 `conversations import` API 后再补原生写盘 | **原生可写入（高保真）**：创建全新 UUID 会话目录，同时写入 `summary.json` + `chat_history.jsonl` + `updates.jsonl`（绝不修改既有会话目录，遵守 D12），`grok -r <id>` 即刻续聊 | **原生可写入（V1+V2 双代支持）**：保留 V1 JSON 导出；新增 V2 事务写入器（或 V2 import JSON），自动匹配/创建 `project` 并原子插入新 `ses_...` 会话 |

---

## 三、完整扩展架构方案

核心设计原则：沿用 [architecture.md](architecture.md) **D1（纯 ESM 零构建）、D3（纯函数转换层与宿主层分离）、D4（失败要大声、显式报告降级）、D12（只新建副本、绝不原地篡改外部工具既有会话）、D21（同口径逻辑只留一份）**，将架构从「以 DSH 为中心」重构为「以 Universal IR 为中心的 N × M 四层可插拔总线」。

### 1. 总体分层架构

```mermaid
flowchart TB
    subgraph L4["Layer 4: 智能体分发与宿主适配层 (目标 1)"]
        DSH["DSH Cordis 插件\nlib/index.mjs + Web 面板"]
        MCP["通用 MCP Server (stdio)\nbin/dsh-chat-import.mjs mcp"]
        OC_PLG["opencode 原生插件\n@opencode-ai/plugin"]
        SKILLS["跨 Agent Skill + Manifest 包\nCodex / AGY / Grok / Claude"]
    end

    subgraph L3["Layer 3: 宿主无关运行引擎 (Pure Node >=22.13)"]
        HOST["NodeDiscoveryHost / DshDiscoveryHost\n(统一 stat / readHead / readSessions 契约)"]
        COMMIT["Target Committers (仅新建会话)\nDSH / Codex / Grok / opencode V2 / Claude / AGY Handoff"]
        LEDGER["跨端迁移账本\n(sourceAgent, sourceId, targetAgent) -> 幂等与重导"]
    end

    subgraph L2["Layer 2: 共享转换管道 & 附件桥"]
        ATT["Portable Attachment Bridge\n(inline base64 <-> DSH sha256 store)"]
        NORM["Tool Taxonomy & Notice\n工具名映射 + 目标侧 system-reminder 参数化"]
        COMP["Compaction Strategy\n原生检查点 / 保留窗口+摘要 / 全量"]
    end

    subgraph L1["Layer 1: 纯函数 IR 核心 (Zero Host Deps)"]
        READ["30+ Readers: parseSrcToIR()\n含 dshEventsToIR()"]
        IR["Canonical IR (Interchange v1)"]
        WRITE["Writers: serializeTargetFromIR()\nDSH / Codex / Grok / opencode / Claude / Kimi / Handoff"]
    end

    L4 --> L3 --> L2 --> L1
```

### 2. Layer 1：IR 枢纽解耦（解锁 N × M 互导）

- **抽离 `parse<Src>ToIR(raw, args)` 与新增 `dshEventsToIR`**：
  - 将现有 `lib/convert/*.mjs` 中「解析出 `turns`」与「调用 `finishSession` 合成 DSH 事件」解耦，保持 `convert<Src>` 对外签名 100% 兼容。
  - 新增 `lib/convert/dsh-to-ir.mjs`（`dshEventsToIR`），利用 `lib/convert/shape.mjs` 的 `toolResultOf(ev)` 与 `isEnvInjectionEvent(ev)` 无差别还原 DSH V3/V4 日志为标准 Interchange v1 文档（保留 `promptBlocks`、步骤 `model`/`usage`/`time`、工具调用配对、`compaction` 摘要与 `shadowed` 标记、`aborted` 状态）。
- **Exporter 面向 IR 重构**：
  - 新增 `lib/export/handoff-bundle.mjs`（`serializeHandoffBundle`、`verifyHandoffBundle`），直接接收 Interchange v1 IR 或 DSH 事件流，输出：
    - 结构化交接 Markdown（任务元数据、涉及文件列表 `touchedFiles`、压缩上下文、按轮次展开的对话与有界工具输出、显式降级与历史证据复核声明）；
    - 标准 Interchange v1 JSON（供任意支持导入的智能体二次无损导入）；
    - 统计摘要与结构化 `degradations` 清单。
  - 其余目标导出器（`claude`、`codex`、`kimi`、`opencode`、`grokbuild`）逐步统一以 IR 为输入，通过 `dshEventsToIR` 保持 `export_chat` 现有契约不变。
- **参数化环境声明与工具映射**：
  - 抽象 `contextInjectionText(sourceAgent, targetAgent, systemPrompt)`，取代写死的 `"to DeepSeek Harness (DSH)"`。
  - 新增 `lib/convert/tool-taxonomy.mjs`，统一跨端工具名称映射与不可映射工具的降级提示。

### 3. Layer 2 & 3：宿主无关运行时与四家写入器

- **共用 SQLite 摘要抽取（D21）**：
  - 将 `DB_SUMMARY_READERS` 与 `DB_SUMMARY_FORMATS` 抽入 `lib/sources/db-summaries.mjs`，由 [lib/discovery-host.mjs](../lib/discovery-host.mjs) 与独立 Node 运行时 `lib/runtime/node-host.mjs` 共同引用。
- **独立运行引擎（`lib/runtime/`，零 DSH 依赖）**：
  - `node-host.mjs`：基于 `node:fs/promises` + `node:sqlite` + `lib/zstd.mjs` 实现 `discoverLocalSessions()`，支持在任意智能体进程外独立扫描全部 30+ 来源。
  - `session-reader.mjs`：统一 `readSessionAsIR({ format, path, sessionId, fullHistory })`，自动识别并读取单文件/目录/SQLite/zstd 会话并输出标准 IR。
  - `agy-handoff.mjs`：`createAgyHandoff()` 将任意来源会话转为 AGY 交接包（`<cwd>/.agent/handoffs/` 或 `~/.gemini/antigravity/scratch/dsh-chat-import-handoffs/`），严格防覆盖（`force: false` 自动后缀去重，原子写入），并返回 `agy -i` 启动指令。
  - **四家目标写入策略（严格仅新建会话，绝不篡改源会话）**：
    - **AGY（Antigravity）**：MCP 即时读取（`chat_import_read` 分页按需注入）+ 交接包落盘（`.handoff.md` + `.interchange.json`）+ `agy -i` / `agy acp` 唤醒新会话。
    - **Codex**：生成带 `ordinal` / `turn_context` / `function_call` 的 `rollout-*.jsonl`，并用 `PRAGMA busy_timeout=5000` + `BEGIN IMMEDIATE` 幂等注册 `~/.codex/state_5.sqlite` `threads` 与 `~/.codex/session_index.jsonl`（失败时保留 rollout 并大声告警）。
    - **GROK Build**：新建 UUID 会话目录，原子写入 `summary.json`、`chat_history.jsonl` 与 ACP 权威 UI 日志 `updates.jsonl`，可选更新 `session_search.sqlite`。
    - **opencode**：探测 `opencodeSchemaGeneration(db)`，V1 走 `.opencode.json`，V2 在事务内校验并确保 `project` 外键后写入 `session_v2` + `session_message`。

### 4. Layer 4：通用 MCP Server、CLI 与四家原生插件包

- **零依赖 stdio MCP Server（`lib/mcp-server/server.mjs`）**：
  - 实现标准 JSON-RPC 2.0 换行分隔 MCP stdio 协议（`initialize` / `notifications/initialized` / `ping` / `tools/list` / `tools/call`），不引入额外 npm 依赖，所有诊断日志只写 `stderr`。
  - 暴露 8 个低上下文开销工具：`chat_import_scan`、`chat_import_read`（支持 `summary | turns | full` 与 `turnOffset`/`turnLimit` 分页）、`chat_import_preview`、`chat_import_handoff`、`chat_import_codex`、`chat_import_panel` 和仅面板使用的 `chat_import_projects`、`chat_import_history`（后续阶段扩展 `chat_import_migrate` 与 `chat_import_bundle`）。
- **CLI 扩展（[bin/dsh-chat-import.mjs](../bin/dsh-chat-import.mjs)）**：
  - 保留 `export-md`、`doctor`、`help` 向后兼容；
  - 新增 `scan`、`read`、`handoff`、`mcp`、`migrate --to codex|handoff|agy`、`install --target agy|codex`。
- **原生插件集成目录（`integrations/`）**：
  - `integrations/antigravity/`：`plugin.json`、`mcp_config.json`、`skills/dsh-chat-import/SKILL.md`、`rules/chat-import-handoff.md`（通过 `agy plugin validate --strict` 校验）。
  - 后续依次补齐 `integrations/codex/`、`integrations/grok/`、`integrations/opencode/`。

---

## 四、分阶段实施路径（Roadmap）

1. **Phase 1（先行落地：架构文档 + 纯函数 IR 双向层 + AGY 完整适配）**
   - 交付 `docs/MULTI-AGENT-ARCHITECTURE.md`、`lib/convert/dsh-to-ir.mjs`、`lib/export/handoff-bundle.mjs`、`lib/sources/db-summaries.mjs`、`lib/runtime/{node-host,session-reader,agy-handoff,install-agy}.mjs`、`lib/mcp-server/server.mjs`、`bin/dsh-chat-import.mjs` 扩展命令与 `integrations/antigravity/` 原生插件包；
   - 验收：`npm run check:coverage` / `lint` / `check:linux` / `check:leaks` / `check:links` / `check:tests` / `build` 全绿，且 `agy plugin validate --strict --json integrations/antigravity` 零错误零警告。
2. **Phase 2（补齐其余三家目标写入器）**
   - 升级 `lib/export/codex.mjs`（+ `state_5.sqlite` 注册）、新增 `lib/export/grokbuild.mjs`（三文件写入 + FTS 索引）、升级 `lib/export/opencode.mjs` 支持 V2 `session_v2`/`session_message`。
   - 验收：隔离临时目录内 `codex resume`、`grok -r`、`opencode` 均可直接识别并续聊迁移后的会话。
3. **Phase 3（跨端账本与全量 `migrate` 编排）**
   - 增加 `(sourceAgent, sourceId, targetAgent, targetRoot)` 跨端幂等迁移账本；MCP 与 CLI 增加 `chat_import_migrate` 与 `chat_import_bundle`。
4. **Phase 4（Codex / GROK Build / opencode 原生插件包与一键安装）**
   - 交付 `integrations/{codex,grok,opencode}/`，完善 `dsh-chat-import install --target all|codex|agy|grok|opencode|dsh`。
   - 验收：`grok plugin validate`、`codex mcp`、`opencode` 插件加载与端到端跨智能体互导验证通过。
5. **Phase 5（DSH Web 面板反哺）**
   - DSH 侧栏「导入到」扩展支持 `Codex` / `Grok Build` / `opencode` / `AGY Handoff`，允许不经过 DSH 会话存储直接互导。

---

## 五、已确认的架构决策

1. **演进方式**：直接在 `ai-workspace-lab/dsh-chat-import` fork（与上游 `Nwflower/dsh-chat-import` 保持向后兼容）上迭代，复用现有 30+ 解析器、测试夹具与质量门禁，不拆新仓。
2. **AGY（Antigravity）写入策略**：近期采用 **MCP 即时拉取 + Handoff 交接包 + `agy -i` / `agy acp` 注入**（100% 稳定且不触碰未公开 protobuf `.db`），待上游提供官方 `agy conversations import` 后再补原生库写入。
