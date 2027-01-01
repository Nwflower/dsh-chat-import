# 使用详解

> 从 README 迁出的完整工具与命令用法。想快速上手，看 README 的「使用」一节。

## 🛠 使用

> **首次迁移分三步**（叙事与 [dsh-movein 的首次迁移指南](https://github.com/sjh9714/dsh-movein/blob/main/docs/first-migration.zh.md) 对齐：它管配置，本插件管会话历史，两者可以只用其一）：
> ① **预览** —— 用 `scan_discover()` 或侧边栏面板查看可导入的会话与导入状态徽标；或者给 `import_chat` 传 `preview: true` 零副作用试跑一次。
> ② **导入** —— 去掉 `preview` 正式导入，再按来源、按工作区核对每个会话的 `status`。重复导入会怎样，见下文「重导同一源」。
> ③ **体检与撤回** —— `doctor()` 做只读体检；`retract_import` 撤回 registry 记录，或者在面板「历史」页删除本插件创建的会话（需要确认）。

> **注意**：导入会即时落盘。如果目标代次就是宿主原生代次（面板「导入到」的默认项），新会话立刻出现在会话列表里，不用刷新。只有显式选了非原生代次时（比如在 V4 宿主上产出 V3 日志），这个代次不是宿主当前的内存形状，要刷新页面才看得到。

### 供第三方插件调用

插件入口会注册一个可选的 `chatImport` Host Service。第三方插件可以调用 `scanDiscover()`、
`importPath()`、`importAll()` 和 `resumeSummary()`，复用与工具、命令相同的发现、解析、幂等、
压缩、批量导入与交接摘要管线。`importPath()` 的返回值与 `import_chat` 相同：单会话结果带
`sessionId`，批量结果带 `results`。服务缺席时，调用方要自己降级。

```js
const service = ctx.get('chatImport')
const found = await service.scanDiscover({ format: 'codex', query: '修复' })
const selected = found.sessions[0]
const imported = await service.importPath({
  format: selected.format,
  path: selected.sourcePath,
  sessionIds: [selected.sessionId],
})
const handoff = await service.resumeSummary({
  format: selected.format,
  path: selected.sourcePath,
  sessionId: selected.sessionId,
})
```

`importAll()` 接受与 `scanDiscover()` 相同的筛选参数，返回批量计数、逐会话结果和扫描警告。
`resumeSummary()` 目前支持 Claude Code 与 Codex，它只生成一段可注入当前会话的交接摘要，
不创建也不打开新的 DSH 会话。要打开导入后的会话，由调用方拿返回的 `sessionId` 去做。

**导入——单个文件或目录。** 全部来源都收敛成一个工具：`import_chat` 接受 `format` 与 `path`；目录会递归扫描，每个文件、每段对话各自成为独立会话：

```
import_chat({ format: "claude", path: "C:\Users\<you>\.claude\projects\<slug>\<sessionId>.jsonl" })
import_chat({ format: "codex", path: "C:\Users\<you>\.codex\sessions\2026\05\18\rollout-2026-05-18T21-14-16-xxxx.jsonl" })
import_chat({ format: "chatgpt", path: "C:\Users\<you>\Downloads\chatgpt-export\conversations.json" })
import_chat({ format: "opencode", path: "C:\Users\<you>\.local\share\opencode\opencode.db" })
import_chat({ format: "kilocode", path: "C:\Users\<you>\.local\share\kilo\kilo.db" })
import_chat({ format: "teleagent", path: "C:\Users\<you>\.local\share\TeleAgent\users\<account>\teleagent.db" })
import_chat({ format: "trae", path: "C:\Users\<you>\AppData\Roaming\Trae\User\workspaceStorage" })
import_chat({ format: "doubao", path: "C:\Users\<you>\AppData\Local\Doubao\User Data" })
import_chat({ format: "today", path: "C:\Users\<you>\AppData\Roaming\Today CN\IndexedDB" })
import_chat({ format: "vibe", path: "C:\Users\<you>\.vibe\logs\session" })
import_chat({ format: "codearts", path: "C:\Users\<you>\.codearts\kernel\sessions" })
import_chat({ format: "copilot-vscode", path: "C:\Users\<you>\AppData\Roaming\Code\User\workspaceStorage" })
import_chat({ format: "copilot-cli", path: "C:\Users\<you>\.copilot\session-state" })
import_chat({ format: "local-jsonl", path: "D:\downloads\session.jsonl" })
```

`format: "local-jsonl"` 接受本地会话文件或 JSONL 目录。它会自动识别 `dsh` / `claude` / `codex` / `cursor` / `reasonix` / `pi` / `openclaw` / `jcode` / `hermes` / `qoder` / `vibe` / `codearts` / `codebuddy` / `generic` / `copilot-vscode` / `copilot-cli`；识别不准时用 `parseFormat` 强制指定：

```
import_chat({ format: "local-jsonl", path: "D:\downloads\session.jsonl" })
import_chat({ format: "local-jsonl", path: "D:\downloads\unknown.jsonl", parseFormat: "claude" })
```

`format: "chatgpt"` / `"opencode"` / `"kilocode"` / `"teleagent"` / `"trae"` / `"zcode"` / `"hermes"` 以及其余一库多会话的来源，恒返回批量结果：一个文件或数据库里装着全部会话，一次调用就能让每段对话各自成为独立会话。

`format: "opencode"` 认 opencode 的两个存储世代并自动分派：V1 是 `session` / `message` / `part`，V2 是 opencode 2.x 的 `session_v2` / `session_message`。两代共用同一个 `opencode.db`；V1 那三张表只是 V1→V2 迁移的来源，迁移之后旧行仍留在库里。插件只读命中的那一代，所以同一个会话不会被导入两次；两代都没有的库会直接报错，而不是显示成「没有会话」。

`format: "teleagent"` 也接受 `users/` 多账户目录（逐个账户枚举 `<账户>/teleagent.db`），或 `TeleAgent/` 数据根。`format: "trae"` 接受 Trae 的 `User` 根、`workspaceStorage`、`globalStorage`，也可以直接给 `state.vscdb` 的路径。`format: "doubao"` 接受豆包的 `User Data` 根、某个 profile 目录、`IndexedDB` 目录，或直接给某个 `chrome_doubao-chat_0.indexeddb.leveldb` 库目录。`format: "today"` 接受 Today / Today CN 桌面版的数据根（`%APPDATA%/Today CN`）、其 `IndexedDB` 目录，或直接给某个 `http_today-desktop.localhost_0.indexeddb.leveldb` 库目录。

豆包的会话列表在服务端，本地只为**最近打开过**的对话保留正文。所以它只列出并导入本地确实有正文的会话；没有正文的会话不会出现在列表里，也没法导入（不拿标题凑空壳）。一个都读不到时会直接报错，并点名库路径与解不开的记录数。

Today（Today CN 桌面版）有同样的服务端边界：会话标题在服务端，导入出来的会话用首条用户提问兜底标题；客户端没缓存的更早历史分段按会话如实报 `olderUncachedSegments`。工具调用只缓存了名称与状态（没有参数、没有结果正文）：缺失项计入 `missingToolInputs` / `missingToolOutputs`，每个调用以合成的空结果闭合。附件只是服务端文件引用——保留一行占位文本并计入 `droppedAttachments`。

`format: "copilot-vscode"` 导入 VS Code Copilot 的 version 3 `chatSessions/*.json`，
可传 `workspaceStorage` 根、`chatSessions` 目录或单个 JSON 文件。面板自动发现
Windows、macOS 和 Linux 下 Code、Code - Insiders、VSCodium 的存储，便携安装可设
`COPILOT_VSCODE_STORAGE_DIR`。导入保留已保存的标题、源时间、推理和工具；
VS Code 未保存的工具参数及结果分别通过 `missingToolInputs`、`missingToolOutputs`
计数上报。详见 [IMPORT-GUIDE.zh-CN.md](IMPORT-GUIDE.zh-CN.md#copilot-vs-code)。

`format: "copilot-cli"` 导入 Copilot CLI 的逐会话事件流
（`~/.copilot/session-state/<id>/events.jsonl`）：可传 `session-state` 根、单个
会话目录或单个 `events.jsonl` 文件；`.copilot` 根被迁移过时设 `COPILOT_HOME`。
按顺序还原提问、回复、推理与工具执行；源侧压缩默认写为 DSH 原生压缩检查点，
`fullHistory: true` 保留全量。详见
[IMPORT-GUIDE.zh-CN.md](IMPORT-GUIDE.zh-CN.md#copilot-cli)。

<details>
<summary><b>导入参数与行为</b></summary>

- `preview: true`（别名 `dryRun: true`）—— **只读**运行：照常解析、读取、转换，但**零副作用**、不落盘。去掉这个参数再调一次，就是正式导入。
- **Kimi Code 的宿主注入不再冒充用户提问，并行工具结果保持源顺序** —— 新 Kimi Code 的 `context.append_message` 带 `message.origin`：真人输入是 `kind:"user"`，日期 / 权限 / AGENTS.md / todo 提醒、后台任务完成通知、子代理事件分别是 `injection` / `task` / `system_trigger`。此前只按 `role:"user"` 建轮，导入后这些工具通知和提醒会以用户气泡出现；现在它们按 `source.kind:"plugin"` 的上下文注入导入，UI 折叠显示，正文与顺序不变，不计入消息数、也不作标题回退。连续同文注入保留为独立消息；同一步的并行工具结果按源里的完成顺序发射，不重排成调用声明顺序。除 DSH 自己注入的系统头与环境变更声明外，导入的历史消息序列与源转录一致；预算裁剪保留开头锚点，因此后续对话的缓存前缀不会被导入环节额外改写。
- **图片落成宿主附件** —— 源转录里的图片不再只留一个 `[image]` 文本占位。转换层把图片字节放进中间结构，落盘前经宿主附件服务（`ctx.attachments`）存成不可变对象，会话日志里只留 `attachmentId` 引用（**base64 永远不会进日志**）。结果里 `images: <N>` 是落成附件的张数；`imagesDegraded: <M>` 是拿不到字节、仍以 `[image]` 占位导入的张数，下列情况都会计入：宿主没有附件服务、类型不收（只收 PNG / JPEG / WebP / GIF）、单会话超过 500 张、源只给了引用（例如 Kimi 的 `blobref:`）、**落点是 V3 代次**。导出方向是对称的：`export_chat({ format: "claude" })` 与 `export_chat({ format: "codex" })` 会把引用读回 base64 写进目标格式，读不回时计入 `degradations` 的 `attachment-skipped`。`storeImages: false`（或环境变量 `DSH_IMPORT_STORE_IMAGES=0`）只留占位、不写附件存储——图片是唯一会明显撑大宿主持久存储的导入面。**注意：删除或撤回导入的会话不会回收这些图片字节**，宿主附件服务第一版没有删除、回收的 API，图片对象会一直留在附件存储里。
- **耗时与 token 用量如实导入** —— 源转录里逐记录的时间戳会透传成会话事件时间，宿主据此折出真实的逐步模型耗时与工具耗时（模型耗时 = 步骤开始→助手消息，工具耗时 = 调用→结果）。源没有逐记录时间的会话，这些耗时就是 0，不伪造。provider 回报的 token 用量（Claude Code 的 `message.usage`、opencode / kilocode / mimocode 的 `message.data.tokens`、Reasonix v2 的行级 `usage`）写入 `assistant/message.data.usage`，宿主的 token 统计能看到；input / output 不是非负整数时整份丢弃，不污染统计。逐源的支持情况见 [INTERCHANGE.md](INTERCHANGE.md) 能力矩阵的 `timestamps` / `usage` 两列。**首 token 延迟与输出速度任何源都导不了**：外部转录只记录完成态的消息，没有流块时间戳（`stream` 恒为 `[]`）。导出 opencode 方向是对称的：事件带 usage 时 `tokens` 如实回填，没有才写 0 并计入 `usage-unknown`。
- `force: true` —— 即使已经导入过，也以新 id（`import-<sessionId>-<n>`）另存一份**完整副本**，旧会话绝不修改。重导语义的完整说明见下文「重导同一源」。
- `sessionId`（可选）—— 覆盖目标 DSH 会话 id，默认是 `import-<源 sessionId>`。
- `import_chat({ format: 'chatgpt', branch: 'all' })` —— 把对话 DAG 的**每条 root→leaf 分支**还原成独立会话：主线程仍是最后一条 child 链，分支会话带后缀源 id 和标记分支的标题。导出里的工具消息会还原成真正的 `tool/call` + `tool/result`（结构化 JSON 参数、FIFO 配对），不再是纯文本。
- **上下文压缩 → DSH 原生压缩事件** —— 源工具的上下文压缩会被导入为 **DSH 原生压缩检查点**。涉及的源包括：Claude Code 的 `compact_boundary` / `isCompactSummary` user 记录与旧格式 `summary` 记录，Codex 的 `compacted` 信封，Pi 的 `compaction` 条目，opencode 的 `compaction` part 加摘要消息（V2 是 `compaction` 行，检查点正文取 `summary` + `recent`），Kimi 的 `context.apply_compaction`，Zed 的 `Compaction` 消息，Crush 的 `is_summary_message`，Continue 的 `conversationSummary`，zcode 的 `compaction` part 加 `compactBoundary`，Cline 的 `<id>.compaction.json` 压缩侧车，Grok Build 的 `compaction_meta` 交接摘要，以及 Mistral Vibe 的 `context_boundary = "compaction"`。
  日志照常保留**全量历史**，可以回溯、可以导出；同时每到一个压缩边界，就发射一次原生事务 `compaction/start → compaction/summary → 检查点 user/message → compaction/end`。模型看到的因此是「摘要检查点 + 压缩点之后的对话」，与源工具压缩后的真实上下文一致；压缩前的对话不再进模型上下文，也不会被预算裁剪吃掉（受遮蔽的轮不计预算、不裁剪、不丢弃）。一次会话压缩几次，就发几个检查点，链式遮蔽。导入结果带 `compacted: true` 和 `compactions: <N>`（检查点数）。
  **重导 DSH 会话时也会原样保留**源日志里的压缩事务：`import_chat({ format: 'dsh' | 'dsh4' })` 往返不丢检查点，V3/V4 的 `plugin:compact` 生产者标记双向归一。
  压缩点之前没有可遮蔽的内容，或者源只有边界、没有摘要正文（Kimi 旧格式 wire）时，检查点发不出来。这时摘要退回原有的形态（reasoning 块或可见文本），或者按切窗口处理，并显式上报 `compactionSummaryMissing: true`，绝不虚构摘要。
  `fullHistory: true` 时不发检查点，模型看到的是全量历史。这个开关进参数指纹，换值要重导。oh-my-pi 的 `reset_boundary`（`/clear` 留下的纯标记，没有摘要载荷）按 Kimi「只有边界、没有摘要」的同一口径处理：最后一次清空点之前的内容不进日志，结果里上报 `resetBoundaries: <N>`；`fullHistory: true` 时保留全量。
- `import_chat({ format: 'claude', compacted: true })` —— 历史参数，作为兼容别名保留。Claude 的压缩导入自本版本起**默认就是原生压缩检查点**，不需要传这个参数。
- `import_chat({ format: 'claude', includeToolUseResult: true })` —— 额外并入 Claude 的**富结果 sidecar**（`toolUseResult`）：编辑补丁（`structuredPatch` / `bashEditDiff`）渲染成 diff 文本，交互问答渲染成问答对，其余标量（退出码、耗时、持久化输出路径等）渲染成一行紧凑 JSON，统一追加在该条工具结果之后。默认关闭，因为全量并入会明显增大日志。这个开关进参数指纹，换值要用 `force` 重导。结果里的 `toolUseResultsMerged` 是实际并入的条数。整份文件快照（`originalFile`）以及可见正文里已有的内容，不重复搬。
- `import_chat({ format: 'codex', fullHistory: true })` —— Codex rollout 的上下文压缩默认导入为原生压缩检查点：`compacted` 信封里的交接摘要进检查点，跨压缩点的那一轮一分为二，边界前 log-only、边界后可见。`fullHistory: true` 导全量、不发检查点。Codex 子代理的 rollout 不是独立会话，始终跳过，并给出原因。
- **Codex 压缩 rollout** —— Codex 0.167+ 把已结束的历史会话存成 `rollout-*.jsonl.zst`，只有少数进行中的会话仍是明文 `.jsonl`。`codex` 来源两种形态都能发现与导入，`.zst` 先解压再转换。同一页两种形态并存时保留较新的文件；rollout 之后改存为 `.zst` 时沿用既有导入记录，归档不会产生重复会话。
- **Codex Desktop「导入外部 agent 会话」的 rollout：展平的工具调用还原为真正的工具消息** —— Codex Desktop 做会话导入时，把外部 agent（实测是 Claude Code）的 transcript 写进 rollout，但工具调用**没有** `function_call` 记录，而是展平成 assistant 正文里的文本信封：`[external_agent_tool_call: Bash]…[/external_agent_tool_call]`、`[external_agent_tool_result]…[/external_agent_tool_result]`，信封还可以与正文混排在同一个文本块里。以前导入这类 rollout，工具调用全变成散文（python 命令里的 `# 注释` 行会被 markdown 渲染成巨型标题，Edit 也看不出是编辑）。现在转换层按段切分，还原成 `tool/call` + `tool/result`：结果按出现顺序 FIFO 配对，`: error` 标记还原为 `isError`。
  **还原不虚构**：载荷的键名与内容照抄信封。Codex 自己把 `file_path` 写成 `file`，并且**丢掉**了 Edit / Write 的正文（只留文件路径）；这部分在 rollout 里已经不存在，插件不补。结果里的 `externalAgent: { calls, results, orphanResults, malformed }` 上报还原情况。其中 `orphanResults`（找不到调用的结果，原样保留为正文）和 `malformed`（未闭合的信封、认不出的载荷）是降级项。想要 Edit 的 `old_string` / `new_string`，请导**原始的 Claude Code transcript**，而不是这份派生出来的 rollout。
- `import_chat({ format: 'hermes', lineage: 'tail' })` —— 只导**叶子链尾**，也就是不作为任何其他会话父会话的那些会话；压缩分叉出来的父会话会跳过并标注。
- `import_chat({ format: 'reasonix', path: '<sessions 目录>' })` —— 目录导入默认用 `lineageMode: 'canonical'`。只有同时满足下面几条，才会折叠恢复出来的祖先：现代 sidecar 把两个文件归入同一个逻辑话题，无歧义的 `parent_id` 链明确证明了祖先关系，并且祖先的完整语义消息序列确实是更长后代的真前缀。畸形输入、带 WAL 的检查点、完全相同的副本、谱系链缺失以及真实分叉的叶，全都保留。这个模式不会替 Reasonix catalog 挑出唯一的活动叶，真实的分支继续独立存在。用 `lineageMode: 'physical'` 可以恢复成每个 JSONL 一条会话。
- **归档 / 删除 / 删除工作区 → 自动忽略（不再重导）** —— 归档会话时会写入忽略墓碑，取消归档自动解除。撤回、删除（retract / 清理）写入的是**永久**墓碑，重扫与 `/import-all` 一律跳过它。DSH 的归档仍保留会话与 id，但被忽略的源不再被当作「可重导」。删除工作区会忽略**删除那一刻**它名下已导入的会话，并登记工作区忽略；该工作区里出现**新会话**、或其中会话**取消归档**时，工作区会自动恢复（更早的墓碑照旧保留）。查看与解除用 `/import-ignore`、`/import-ignore remove <sessionId|sourcePath|all>`；`force: true` 可以越权导入一次，但不解除墓碑。被墓碑拦下的导入会单列为 `ignored` 结果：面板与 `import_chat` 都会点名墓碑原因（`archived` / `retracted` / `workspace-deleted`），不会并进「跳过」计数；面板另外给了一个「仍然导入」的动作出口（一次性 `force`）。
- **重导同一源** —— 绝不改写已导入的历史，判断依据是「DSH 侧这条会话还是不是导入时写下的样子」，分三种情形：
  - 源文件没变 → 跳过（`already-imported`），不重读；
  - 源文件增长了，而且你**没有**在 DSH 里聊过这条会话 → 只把**新增的轮次** append 进同一个会话（`appended`）；
  - 源文件增长了，但你**已经**在 DSH 里聊过它 → 另建一份**新副本**（`reimported.reason: 'continued-in-dsh'`），不往你自己的对话里追加，两条会话都保留。
  
  被截断的文件会被检测出来，上报后跳过（`sourceShrunk` / `storedShrunk`）；出现在基线字段之前的旧记录无法判断，保守地另建一次副本（`reason: 'baseline-missing'`）。`force: true` 恒以新 id 另存完整副本。

  豆包与 Today 只在本地缓存每段对话最近的一部分，所以按时间而不是轮数判断：只续写比上次最后一轮更新的轮，已被清出缓存的旧轮仍留在 DSH 会话里。如果缓存里补回了更早的轮（你在应用里往上翻过），它们插不进已有会话，结果用 `olderTurnsSkipped` 上报数量；需要完整副本请用 `force: true`。

  Today 缓存把**已导入的轮**原地改写时（回复从 `in_progress` 变 `completed`，或同一 id 改了正文），返回 `already-imported` + `changedInPlace: true` 且不写盘：日志是 append-only 的，重放该轮会把同一个提问写成两份（要按最新源重建请用显式 `replace: true` / `force: true`）。只改同步时间戳、不动正文的变化按「源没变」跳过；已导入轮内后到的新消息只追加新增部分（不造空提问轮、不虚增轮数），末尾新开一轮则照常追加；已经聊过的会话仍按上一条另建副本。

```
import_chat({ format: "claude", path: "C:\Users\<you>\.claude\projects\<slug>\<sessionId>.jsonl" })
// 未变化 → "already-imported" · 增长且未续聊 → "appended"（只追加新轮次）
// 增长且你已在 DSH 续聊 → 新建副本，原会话一字不改
```

</details>

每次导入都会在结果里上报 `status` 和任何异常——畸形行、疑似敏感信息、逐源丢弃——绝不静默吞掉。

Hermes 在 Windows 上默认扫描 `%LOCALAPPDATA%\hermes` 与 `~/.hermes`（`LOCALAPPDATA` 没有设置时回退到 `~/AppData/Local/hermes`），macOS 与 Linux 用 `~/.hermes`。每个根都优先读 `state.db`，数据库不可用时回退 JSONL；放在别处的话可以显式传 `path`。

### import_agents —— 把 pi / opencode / Claude / Codex 的 agent、prompt、skill、指令与配置参考转成 DSH skills

`import_agents` 把下面这些自定义资产转成**持久化的 DSH skill 资产**：**pi**（`~/.pi/agent/{agents,prompts}/*.md`）、**opencode**（`~/.config/opencode/{agents,skill}/*.md`）、**Claude**（`~/.claude/memory/<group>/*.md`、`~/.claude/skills/<skill>/SKILL.md`，或者经 `claudeProjectRoot` 显式指定的项目根 `CLAUDE.md`）、**Codex**（`~/.codex/skills/<skill>/SKILL.md`、`~/.codex/instructions.md`、`~/.codex/AGENTS.md`、`~/.codex/config.toml`）。转换结果写到 `$DSH_AGENTS_HOME/skills/<name>/SKILL.md`（`$DSH_AGENTS_HOME` 默认是 `~/.agents`），于是任何会话里都能发现这些技能。

它和运行时只读的 Claude 桥（`context-bridge`，默认关）互补：桥把 Claude 的 memory / CLAUDE.md / skills 临时注入，本工具则把 pi / opencode / Claude / Codex 的资产持久落盘。

默认是 **dry-run**：只返回 write / complete / skip 的规划清单，零副作用。传 `apply: true` 才真正写盘：

```
import_agents()                    // dry-run：仅规划
import_agents({ apply: true })     // 写入 $DSH_AGENTS_HOME/skills/<name>/SKILL.md
import_agents({ codexRoot: "~/.codex", apply: true })  // 显式包含 Codex 资产
```

几条语义：跨源同名冲突会加 `-<source>` 后缀消歧（例如 `-pi` / `-opencode` / `-codex`）；内容相同的幂等跳过；已经带 `kind: dsh` 或 `kind: skill` frontmatter 的源不重复导入；bundle 目录缺 `SKILL.md` 时就地补全，同时保留原有的 `scripts/` 等目录；嵌套 YAML（例如 `permission:`）原样保留。

另外说明一下定位：`import_agents` 只做轻量资产落盘，不覆盖 hooks、权限规则、settings 这类完整配置迁移，那些交给 [dsh-movein](https://github.com/sjh9714/dsh-movein)。两者分工互补，但组合流程没有联合验证过。

### scan_discover —— 只读会话发现

`scan_discover` 会扫描全部已支持格式的已知数据根（包括 Cline 新版 sessions、VS Code globalStorage 里的旧版任务，以及 Windows 上的 Reasonix 桌面版与 Claude-3p 根），返回结构化的会话索引——标题、项目、cwd、路径、导入状态，源目录是 git 仓库时还附分支与 dirty 状态——供批量导入前预览。

扫描失败的目标（无权限、库损坏、读取器异常）不会让整份列表落空：结果里的 `warnings: [{ format, target, error }]` 逐个点名失败目标，空数组表示全部扫描成功；面板也会在会话列表上方同样点名。VS Code 用非标准 globalStorage 路径时可以设置 `CLINE_LEGACY_GLOBAL_STORAGE_DIR`；Grok Build 的默认根 `~/.grok` 可以用 `GROK_HOME` 覆盖。整个过程零副作用：

DSH 来源（`dsh` / `dsh4`）里压缩后超过 256KB 的会话日志不会被整份解压。这类条目的标题、工作区与创建时间改由宿主的会话 header 与持久投影缓存补齐，和宿主侧栏显示的是同一个标题。来源日志里已经读到的标题（包括改名）优先；宿主没挂投影缓存，或者该会话没有缓存行时，条目照常列出，只是标题留空。

```
scan_discover()
scan_discover({ path: "~/.codex/sessions", format: "codex", query: "import" })
```

### list_imported_sessions & retract_import —— 识别与撤回

`list_imported_sessions()` 列出本插件已导入的全部 DSH 会话。`retract_import({ sessionId })`（也可以传 `sourcePath`）移除它的 registry 记录，并返回手动删除的引导。**它只做识别、只引导你手动删，绝不执行任何删除**：

```
list_imported_sessions()
retract_import({ sessionId: "import-019f5f27-…" })
```

> **撤回后留下的幽灵会话** —— DSH 宿主没有 delete / forget 接口。`retract_import` 之后你再手动删掉工件，会话 id 仍可能占着宿主的内存索引：列表里还看得见，要重启 dsh 才消失。同源重导以前会因此报 `session "…" already exists in this backend`。现在这种情况能自愈：重导时检测到陈旧条目（list 仍暴露、但日志读不出来，或者 create 拒绝了这个 id），插件会**自动另铸一个带后缀的新 id**（`import-<id>-1`）完整重导，并报告 `staleGhost: { previous, current }`，不再失败。`retract_import` 的 `manualDelete` 引导里也写明了：幽灵会话要重启 dsh 才会彻底消失。

### export_chat —— DSH → Claude / Codex / Kimi / opencode（矩阵导出）

`export_chat({ format: "claude", sessionId })` 把一条现有的 DSH 会话（导入的或原生的）序列化成 Claude Code JSONL transcript，可以直接 `--resume`。文件写到 `<outputDir>/<slug>/<uuid>.jsonl`（默认 `~/.claude/projects`），文件名是全新的 UUID v4，绝不覆盖已有文件。

`format: "codex"` 与 `format: "kimi"` 分别写 Codex rollout JSONL 和 Kimi `wire.jsonl`。`format: "opencode"` 写一份 `opencode import <文件>` 能吃下的 JSON 文档（会话 info + messages + parts；id 前缀 `ses` / `msg` / `prt` 是 opencode 解码器的硬要求）。后三者默认写到 `~/.dsh/exports`，也可以用 `path: …` 指定目标。到这里，DSH↔Claude↔Codex↔Kimi↔opencode 的矩阵就补齐了（导入方向本来就有）。

每次导出都会在 `degradations` 字段里逐条列出**有损项**：孤儿工具结果、注入跳过、附件跳过；opencode 还多一项 `usage-unknown`——它要求 `cost` / `tokens`，而 DSH 会话日志不记录用量，所以只能写 0 并上报。绝不静默丢弃：

```
export_chat({ format: "claude", sessionId: "import-019f5f27-…" })
export_chat({ format: "codex", sessionId: "…", dryRun: true })
export_chat({ format: "kimi", sessionId: "…", outputDir: "D:\backup\kimi" })
export_chat({ format: "opencode", sessionId: "…" })   // → ~/.dsh/exports/<id>.opencode.json，随后：opencode import <文件>
```

### export_bundle / restore_bundle —— 便携 interchange bundle

`export_bundle({ sessionId })` 写出一份 **`.dshbundle.json`**，即事件级无损的 interchange bundle（协议见 [INTERCHANGE.md](INTERCHANGE.md)）。它带双重 SHA-256 指纹（会话级与文件级），以及和机器无关的落点信息（`originalCwd` + `landingHint`）。

`restore_bundle({ path })` 先校验指纹（文件损坏就大声报告，绝不静默还原），再走同一套幂等状态机导入：重复还原会跳过，`force: true` 另存副本，目录模式下逐个还原里面的 `.dshbundle.json`：

```
export_bundle({ sessionId: "import-019f5f27-…" })                    // → ~/.dsh/exports/<id>.dshbundle.json
restore_bundle({ path: "D:\backup\sess.dshbundle.json" })            // A 机导出 → B 机还原
restore_bundle({ path: "D:\backup\bundle-dir", preview: true })      // dry-run
```

**跨机器**：在 A 机导出，把 bundle 拷到 B 机还原。如果原来的 `cwd` 在 B 机上不存在，会话会退回到 bundle 文件所在的目录，结果里报告 `cwdAvailable: false` / `groupedTo` / `restoreNote`，不静默处理。

### verify_session —— 只读结构审计

`verify_session({ sessionId })` 对任意 DSH 会话做一次只读的结构校验：seq 是否连续、事件类型是否在白名单内、surface 事件是否带 `surfaceOp`、`sourceEventSeqs` 是否指向真实的 `tool/call`、surface 事件是否早于首个 `step/start`、turn 与 step 是否平衡、工具调用与结果是否配对，以及单条 assistant 消息内部的块序。最后这条只在投影期才炸：`tool-call` 之后又跟着 `text` 或 `reasoning`，浏览历史时看不出问题，但宿主把内容块摊成 provider 消息后，`tool_use` 与它的 `tool_result` 中间就隔了一段正文，你在这种会话里发的第一条新消息会被接口以 `400 INVALID_REQUEST` 拒收。这类形状报作 `text-after-tool-call`；日志 append-only，修复路径是用 `force: true` 重导（写入侧把正文排在工具调用之前）。发现的问题逐条定位（kind + seq + message），并按 kind 给出 `repairHints`（`force` 重导、闭合半开轮，或者说明源转录本身从中途开始）：

```
verify_session({ sessionId: "import-019f5f27-…" })
```

> 环境变更提示注入在首个 `step/start` 之后（`turn/start → step/start → 提示 → 该轮提问`）。它仍是模型看到的第一条消息，但日志里不能有任何 surface 事件早于第一个 step。旧格式（v0–v2）的日志如果把提示写在首个 step 之前，宿主做 v2→v3 格式迁移时会 fail-closed 拒载整份日志（`surface before first step cannot acquire a system head`）：会话打不开，导出、校验也读不到。`verify_session` 会用 `surface-before-first-step` 点名这类存量会话，用 `force: true` 重导（或面板「刷新已导入」）即可按新的注入位置重写。
>
> 导入会话的日志以一条**空的 `system/message` head** 开头，位置在第一个 `step/start` 之后、任何其他 surface 事件之前。宿主的 v3→v4 迁移要求 surface 的第一个事件是 `system/message`（protected head）。否则，宿主续聊、要写自己的系统提示词时，整份日志会被拒载（`system/message requires a protected first surface head`），由它 seed 出来的续聊会话同样打不开。`verify_session` 会用 `system-head-missing` 点名这类存量会话（0.20.0 之前导入的），用 `force: true` 重导就能拿到带 head 的新会话。head 必须是 surface 的首事件，旧日志没法原地补写。

### doctor —— 只读迁移健康检查

`doctor()` 做一次只读的迁移后体检，看这几件事：imports registry 是否可读；每个已导入会话是否仍存在于 `sessionPersistence`；`import_agents` 写出的 skills 是否真的落盘；`workspaceRegistry` 是否可用；宿主会话目录里是否残留着宿主已经读不出的 `import-*` 目录（它们仍占着会话 id，重导只能另建带后缀的副本）。它不写文件，不导入，不同步，也不删除：

```
doctor()
```

返回 `{ ok, checks, issues, totals }`。适合在批量导入之后，或者 DSH 数据跨机器搬运前后跑一次。

### 独立 CLI —— export-md / doctor

npm 包里还附带一个小 CLI，不需要启动 DSH：

```
npx dsh-chat-import export-md ~/.dsh/sessions/<workspace>/<session>/session.jsonl
npx dsh-chat-import export-md <会话目录> --out session.md
npx dsh-chat-import doctor
```

`export-md` 把 DSH 会话日志渲染成可读的 Markdown，包括会话头、标题、user / assistant 文本、thinking、工具调用与结果。会话根跟随宿主的 `DSH_HOME`：桌面端是 `%APPDATA%\dsh-desktop\harness`，没有设置时用 `~/.dsh`（独立 CLI 就是这种情况）。`doctor` 读取 `$DSH_HOME/dsh-chat-import/imports.json` 与本地的 `sessions` 树，做一份轻量的健康汇总。

### import_mcp —— MCP 镜像计划

`import_mcp` 从 **Claude**（`~/.claude.json` / `.mcp.json`）和 **Codex**（`~/.codex/config.toml`）读取 MCP server，生成一份可以人工审阅的 **DSH MCP client YAML 片段**。默认 dry-run；`apply: true` 时把片段写到 `$DSH_HOME/dsh-chat-import/mcp-mirror.cordis.yml`（或者 `outPath` 指定的位置）。它绝不自动改 profile：

```
import_mcp()                                  // dry-run：列出 server + YAML 片段
import_mcp({ apply: true })                   // 写盘生成片段
```

### import_settings —— settings / config 翻译建议

`import_settings` 读取 **Claude 的 `~/.claude/settings.json`** 和 **Codex 的 `~/.codex/config.toml`**，返回迁移到 DSH 的建议，涵盖模型绑定、权限规则、hooks、环境变量与模型 provider。它只读，绝不自动应用：

```
import_settings()                             // 列出建议
```

### 浏览器面板 —— 侧边栏发现与导入

dsh web 的左侧栏底部只有一个「导入会话」入口：**导入会话**按钮。它的样式对齐「设置」入口，图标用插件 logo，作为 `sidebar.footer.action` 槽的条目，与同槽的其他条目共用那条 footer 行。同槽出现整宽条目（插件徽标、费用卡之类）时，整行改为换行堆叠，每个条目各占一整行；只是和更窄的入口抢同一行、放不下文字时，入口缩成 36×36 的圆钮，文字保留在 tooltip 和 aria-label 里。两种情况下都不会被截断或遮挡。

插件**要求 dsh ≥ 0.1.5-rc.1**（`peerDependencies` 已经抬高门槛）。导入窗口**停靠进官方原生右侧栏**：插件在右侧栏注册「导入会话」这个 tab 类型（guide 页有一个带图标、标题和一行描述的胶囊），点按钮就通过 `sidebarRight.openTab('chat-import')` 打开这个 tab，中间的对话区照常保留。这里没有回落链：没有官方右侧栏的老版本，客户端不再支持。

窗口里按工作区文件夹分组列出发现的会话（用各来源记录里的 `cwd` 或项目名，都没有就归入「(未分组)」），并支持按来源过滤：「全部来源」会扫描所有格式的默认数据根，单选某个来源就只看该格式。每行显示来源工具标、标题和相对时间；悬停或键盘聚焦时，时间的位置换成三个行工具（预览、隐藏、删除源文件，见下文「会话行工具」），上下文、分支、导入状态放在悬停提示里。**点这一行的任意位置就勾选**（键盘聚焦后用 Enter 或空格），行首的工具标只负责标识来源与指示选中态（选中时叠一层遮罩加一个勾），不用再瞄准 22px 的小方块。行内那几个按钮（导入、预览、隐藏、删除）都是例外：点哪个只做哪个动作，不会连带勾选。它们默认隐藏，悬停或键盘聚焦到该行时，出现在时间的位置。

搜索框按标题、工作区、路径过滤。列表**分页**展示，每页 500 / 2000 / **全部** 可选，默认 500；列表只挂载可视区那十几行，所以档位大小不影响渲染开销，选「全部」就是不分页。跨页选择会保留，方便批量操作。扫描进度与分页信息合并在列表下方的同一条状态栏里：扫描中显示「已发现 N 个」，完成后显示页码与总数。

每行支持**单选导入**，复选框支持**多选导入**（按钮写作「导入所选 (N)」）。面板调用的是与 `import_*` 工具完全相同的 host 导入管线，所以重导语义（未变跳过、未续聊续写、已续聊新建副本）、force、上下文预算都完全一致；导入后列表会自动刷新，展示最新状态。多会话源（例如 `conversations.json`，或 opencode / zcode / hermes 的库）按整源导入，其中 opencode 与 zcode 只导所选的那些 `sessionId`。

面板顶部那一行读作「**从** <来源> **导入到** <落点>」：左边选来源，右边选落点。品牌标只在下拉弹层里出现，触发器上只留文本；来源行会直接画出该工具的品牌锁标（品牌标加字标，取自 @lobehub/icons），没有官方标的来源退回白卡标加文本。工具栏末位是**两个筛选按钮**：「筛选：路径」（按工作区目录过滤，下拉带检索和路径副标题）和「筛选：时间」（24 小时 / 7 天 / 30 天 / 不筛选，四项短菜单不带检索框）。两者都保持文字，窄面板下整体换行。已选条数只显示在底部主按钮「导入所选 (N)」上。列表下方是同一条状态栏：翻页只留左右图标，不套框；页码是「第 x / y 页」控件，点开会在栏上方弹出**页码网格**，点数字直接跳页。只有一页时（总数不足一档，默认档是 500）整组不显示；总数不足 500 时，「每页」选择器也一起隐藏，只剩总数。右侧是每页 500 / 2000 / 全部。

| 选择 | 行为 |
| --- | --- |
| **DSH（V3 会话格式）** | 建一条可继续的 DSH 会话，会话日志按 **V3 代次**落盘（`session.v3.jsonl.zstd`）；header 的 `version` 与事件形状一起按 V3 产出，所以 V4 宿主上也能真写出 V3 日志。 |
| **DSH（V4 会话格式）** | 同上，按 **V4 代次**落盘。**默认项跟随探测到的宿主版本**（V4 宿主默认选它）。 |
| Claude Code | 转换后写进 `~/.claude/projects/<slug>/<uuid>.jsonl`；Claude Code 直接读该目录（`claude --resume` 打开）。 |
| Codex / Kimi Code | 分别写成 Codex rollout JSONL / Kimi `wire.jsonl` 落到 `~/.dsh/exports/`，由你放进对应工具的 sessions 目录。 |
| opencode | 写成 opencode JSON 落到 `~/.dsh/exports/`，随后用 `opencode import <文件>` 导入。 |

来源与落点**都是 DSH、但代次不同**（V3 ↔ V4）时，底部会多出一个主按钮「**导入所选并归档旧会话 (N)**」：所选会话按目标代次导入，**导入成功**之后，才把对应的**源会话**在宿主里归档，作为迁移的收尾。归档是不可逆的隐藏动作（宿主没有取消归档的接口），所以**只有导入成功的条目才归档**：跳过和失败的条目原样保留，面板会点名「N 个旧会话未归档」。

非 DSH 目标是**转投，不是导入**：插件用同一套转换器读取源会话，再序列化成目标工具自己的格式（就是 `export_chat` 用的那些序列化器），以 `createIfAbsent` 落盘，绝不覆盖。为这次转换临时建的 DSH 会话，会在**导出成功后立刻撤回**，DSH 侧不留副本。但如果会话在你决定转投之前就已经存在（already-imported 或 appended），**绝不删除**——只导出，并在结果里标为保留。撤回失败时（会话正在运行、工件被占用），原因会写进结果，而不是被吞掉。结果行会显示落盘路径，以及该工具接下来的操作步骤；条目级失败和常规的 `degradations` 清单照常列出。

> **转投与图片**：目标工具能承载图片时（Claude Code、Codex），图片会先按常规路径落进中间会话的附件存储，导出时读回字节写进目标格式。但中间会话随后会被撤回，而宿主附件服务没有删除接口，所以这些图片字节会**留在附件存储里，无法回收**。结果里 `attachmentsOrphaned: <N>` 会点名这个张数。目标工具导不出图片时（Kimi 的 wire 只认自有 blob，opencode 的 file part 还需要外部文件），插件**不会落**这些字节，而是把图片降级为占位并在结果里计数，免得白白留下回收不掉的数据。

> 数据来自与 `scan_discover` 同一套只读发现（30s TTL 缓存，加上持久化的 mtime 书签）。面板不会自己写盘：写入只来自你主动触发的动作——导入、隐藏（在忽略表里记一条）、删除（把源文件移出原目录）。

> **导入的会话落在哪个工作区**（细节见 `architecture.md` D16）：宿主只接受「会话 cwd 与工作区路径相等」的挂接，所以插件在创建会话之前先把落点定下来。cwd 命中已有工作区，就沿用它；cwd 是本机目录，就在该目录建一个工作区（会话与原生会话同区，侧栏会多出这个分组）；cwd 不在本机、或者拿不到（包括主目录，沙箱 ACL 不允许），就落到**专用导入工作区** `$DSH_HOME/dsh-chat-import-workspace`，cwd 也随之改写。`workspaceMode` 可以选 `auto`（默认，就是上面这套规则）、`per-project`（不改写 cwd，宁可「未分组」）、`dedicated`（一律落专用工作区，目录可用 `workspaceDir` 覆盖）。归组结果一律写进导入结果：`workspace` / `workspaceCreated` 表示侧栏多出的分组，`ungrouped` + `ungroupedReason` 表示会话已导入但停在侧栏最底部的「未分组」（找不到时先滚到列表末尾）。旧版本曾经为源 transcript 目录误建过空工作区，可以用「导入历史」页的「**清理空工作区**」按钮移除；它只删成员为 0 的工作区登记，目录与会话日志都保留。

> **导入完成会弹一条落点提示**，用的是官方 `shell.overlay` 的 Toast：顶部居中，约 6 秒后自动消失。内容是「导入完成 → <工作区路径>（本次新建该工作区）；另有 N 个未归组」。面板结果栏里仍有完整计数，这条 Toast 只是保证你切走 tab 或收起右栏之后，也知道**这次落到了哪**。转投（导入到 DSH 之外）弹的是写出的文件路径。**被幂等跳过的会话也用同一条 Toast 提示**：「已跳过 N 个未变化 / 无法安全续写的对话」，外加一个「重新导入为新会话」按钮（等于用 force 另铸新会话，按钮停留 15 秒）。面板里原来那条底部黄条已经并进 Toast。宿主没有官方 `Toast` 组件的旧版本上，插件退化为位置相同、同样带动作按钮的自绘横幅（见 `architecture.md` D17）。

### 会话行工具 —— 预览、正文搜索、隐藏、删除源文件

悬停或键盘聚焦到某一行时，时间的位置会换成三个行工具；**双击会话行**打开同一张预览卡。和行内导入按钮一样，它们都不会连带勾选。

- **预览**复用导入的只读 dry-run（零副作用）：标题、cwd、轮 / 消息 / 工具调用计数，以及按顺序排列的提问与回复。插件注入的消息不出现，连续的工具调用折成一行（`Bash ×2, Read`），每条消息都会截断，贴一大段内容也不会把卡片淹掉。
- **搜内容**把搜索框从标题 / 路径匹配切到正文检索。只索引提问与回复的文本——工具入参与结果不计。空白分隔的每个词都必须出现在同一条消息里；命中的行带命中数，关键词在行标题与预览里高亮。转录是数据库或「一个文件装多条会话」的 JSON（`conversations.json`、opencode / zcode / hermes 的库）的来源会被跳过并计数，因为它们没法逐行读。换词、换来源或换 epoch 会取消上一次检索；进度与命中来自对已扫描列表的轮询，检索本身不重新扫盘。
- **隐藏**把该行移出列表，并在忽略表里登记一条可撤销的 `hidden` 记录：重扫不再出现，`/import-ignore` 能看到它，提示条上的**撤销**会删掉这条记录。已经带着归档 / 撤回记录的行不会被改写——对这类行会跳过隐藏。
- **删除文件…**在明确确认之后把源文件移进系统回收站。只对单会话来源、且只对**按默认根扫描**出来的行开放；用自定义路径扫出来的行仍可预览、搜索与导入，但面板不提供删除。DSH 侧已导入的副本保留；一个文件装多条会话的来源（数据库、`conversations.json`）一律拒绝——删它等于删掉里面的每一条会话。
- **拖到侧栏工作区**：把行拖到左侧栏的工作区分组上，导入的落点就钉在该工作区，副本时间轴平移到「最后一个事件是现在」：它会排在该工作区最上面，而不是落回原来的日期。只对 DSH 落点成立——转投到别的工具没有工作区可落。

### 从文件导入 —— 任意本地文件与长尾工具

发现列表只覆盖插件内置的来源。如果手上的文件来自别的工具（网页版导出、自己写的脚本、长尾工具的原生存储），就用「**从文件导入**」：

- **面板**：导入 tab 顶部的「从文件导入」折叠区。给文件有两种方式。一种是**填本机路径后回车**，桌面端由 host 直读，没有大小限制；路径是目录时会弹窗问「是否搜索子文件夹」，弹窗用的是宿主内置预设样式的 Modal。另一种是点「**选择…**」用系统文件框挑文件，这时浏览器手上只有 `File` 对象，会走上**上传通道**分片传到 `$DSH_HOME/dsh-chat-import/uploads/`。面板**不注册拖放**：会话文件拖进 DSH 窗口会被宿主当成「给当前对话加附件」抢走，这里不去和宿主抢手势。
- **命令**：`/import <路径>`（或 `/import auto <路径>` / `/import local-jsonl <路径>`）。工具面是 `import_chat({ format: "local-jsonl", path })`，`parseFormat` 可以强制指定解析器。

**识别（三级探测）**：先看显式 `format`；没有就看**内容标记**（interchange 文档或 `.dshbundle` 便携包，只扫文件头）；再没有，就按路径特征给候选排序，逐个解析器试跑。命中的格式和判据（`detectedFormat` / `detectedBy`）会显示在预览里。面板只走自动识别与 DSH 落点，不摆格式和目标下拉；要强制指定解析器、或者转投到别的工具，用 `import_chat` 的 `parseFormat` / `target`（面板的发现列表另有「导入到」）。

**预览先行**：路径填好回车（或点「预览」）就会先做一次只读预览，零副作用，告诉你识别成哪种格式、标题、轮 / 消息 / 工具调用计数、cwd、时间与降级计数。目录会先按**当前层**扫一遍，然后弹出「是否搜索子文件夹」：选「仅当前目录」就用这份结果，选「包含子文件夹」再按递归重扫（目录树可能很大，不做无谓的下钻）。目录结果会展开成可勾选的条目列表（已识别的默认勾选），点「导入所选」逐条导入。

**识别失败不是死胡同**：卡片会先给一句结论「所有对话格式解析器全部解析失败（N 个）」。**失败清单默认收起**，点「展开失败清单（N）」可以逐条看「解析器：原因」。下面一行提示「请复制失败摘要给 Agent」，复制出来的是一份可以直接发给 Agent 的任务模板：任务说明、指南链接、源路径、产出要求，以及逐个解析器的失败原因。转换指南本身（[interchange 转换指南](INTERCHANGE-GUIDE.zh-CN.md)，靠 `"interchange": "dsh-chat-import"` 标记识别，任何工具或脚本都能产出）同时注册为宿主运行时 skill `dsh-chat-import-convert`，DSH 里的 Agent 可以直接调用它拿到指令，GitHub 链接只是兜底。未识别时，卡片不再显示恒为 0 的轮 / 消息 / 工具调用计数，也不重复一遍「未能识别」：0 轮或无法识别的文件会禁用导入按钮，**绝不产出打不开的空壳会话**。

**便携包**：`.dshbundle.json` 在文件导入里会被识别为备份包，导入时走 `restore_bundle`（双层指纹校验，再还原成可继续的会话），不会当成普通转录处理。

**上传暂存**：分片上传按 (sha256, size) 幂等，所以页面刷新或断线后能从已收字节续传，同一个文件重复上传不会重传；整文件指纹校验通过之后，才产出可导入的文件。配额是单文件 256MiB、暂存总量 2GiB、未完成的上传 24 小时后回收。导入后的暂存文件**会保留**（重导语义以它为源键），没被引用的件可以在面板的暂存清理入口删掉。

### 斜杠命令（`/import*`）

插件在挂载了 dsh `commands` 服务的环境里注册 4 条精简后的 `/import*` 命令，与右侧栏「导入会话」面板互补，不占用过多斜杠菜单位：

- **`/import [source] <path> [--force]`** —— 在桌面端 / Web 界面直接执行裸 `/import` 会经客户端 `commandUi` 装饰直接打开右侧栏「导入会话」面板；传入路径则在当前会话直接导入，不占模型轮次，与 `import_chat` 共用同一管线（幂等 / 增量续写 / `--force` / 上下文预算）。省略 `<source>` 时自动探测格式（等同 `auto` / `local-jsonl`），也可显式传入短名（`claude`、`codex` 等）、客户端 id（`claude-code`）或旧别名（`import_claude`）；含空格路径可用引号包裹。
- **`/import-all [source] [path] [--force]`** —— 扫描默认数据根（或单一来源 / 显式路径）批量导入所有尚未导入的会话：未变跳过、未续聊续写、已续聊另建副本；归档与已忽略的源自动跳过并单独计数，扫描失败的来源与逐条失败都会点名上报。`--force` 会为已导入/已归档会话另铸副本，**必须带 `path` 限定范围**。批量编排与第三方插件的 `chatImport.importAll`（`lib/chat-import-service.mjs` 中的 `runChatImportAll`）共用同一实现。
- **`/import-ignore [list | add <id|path> | remove <id|path|all>]`** —— 管理忽略表（归档、删除、面板隐藏、删工作区时自动登记）。无参或 `list` 查看忽略记录；`add <sessionId|sourcePath>` 手动忽略已导入源；`remove <sessionId|sourcePath|all>` 解除忽略（支持已撤回/已删除的 `sessionId`，`all` 清空整表）。被忽略的源在重扫与 `/import-all` 中一律跳过；`--force` / `force: true` 可越权导入一次且不解除墓碑。
- **`/import-doctor`** —— 无参即刻执行，运行与 `doctor` 工具相同的只读健康检查并输出简洁报告。

### 会话启动上下文增强

两个可选钩子在 DSH 会话启动时运行（host 的 `agent/created` 事件，较早的宿主为 `agent/session-start`），作用域都是 agent 级，绝不碰你的 transcript：

- **迁移提示（默认开）** —— 如果会话工作区里有可发现的外部聊天历史（已导入的或可导入的），就注入一行 `PromptContext`，告诉模型怎么继续（`/import` 打开侧边栏面板，或 `/import [source] <path>` 直接导入）。扫描在后台进行，不会拖住会话，因此提示可能在首轮之后才进入模型上下文。per-project 记忆保证同一个工作区只提示一次，没有历史的工作区 24 小时内不再重扫；设 `DSH_IMPORT_SESSION_HINT=0` 可以关闭。工作区是家目录或其上级、或其中文件与目录超过 10,000 个（依赖 / 构建目录不计）时，不做扫描也不提示；`/import` 与面板不受影响。
- **Claude 上下文桥接（默认关）** —— 设 `DSH_IMPORT_CONTEXT_BRIDGE=1`，把 Claude Code 的上下文资产桥进会话：`~/.claude/memory/*.md`（按 `feedback` > `project` > `reference` > `user` 分组，8 KiB 上限，按 mtime 缓存重读）、项目根的 `CLAUDE.md` **与全局 `~/.claude/CLAUDE.md`**，以及 `~/.claude/skills/*/SKILL.md`（注册成该 agent 独有的 `claude-<name>` 技能）。

### 设置页（会话导入）

设置页的「会话导入」分区提供两个开关，经面板的 fenced 路由读写（与 settingsScope 白名单无关）：

- **导入系统提示词（默认开）** —— 把源会话的 system / developer 提示词作为「上下文注入」保留；关闭后只保留环境变更声明。
- **将本插件工具显式注入对话上下文（默认开）** —— 关闭后不再向对话内的 Agent 注入本插件的 12 个工具（约省 2.8k 上下文）。导入、导出、发现、撤回这些操作仍可通过 GUI 的「导入会话」面板与斜杠命令完成。

**工具常驻成本**：`import_chat` 的 schema 只带一次调用需要的东西——format 枚举、必填的 `path`，以及「默认值会改变结果」的那几个参数各一行说明。这部分约 0.7k tokens，此前约 1.6k；技能目录自己多出一行，约 46 tokens，所以精简档每轮净省约 0.9k。29 个来源的 path 形状表、完整参数详解与重导规则都在 [IMPORT-GUIDE.zh-CN.md](IMPORT-GUIDE.zh-CN.md)，并注册为宿主运行时 skill **`dsh-chat-import-usage`**：Agent 在真要导入之前加载一次，而不是每轮请求都为它付费。其余 11 个工具在「全量」档是同一笔账。schema 与指南的一致性有两道测试守着：`test/import-guide.test.mjs` 要求指南的来源表与代码逐字一致；`test/tools-injection.test.mjs` 设了常驻 payload 上限，挡住说明重新长回 schema。
