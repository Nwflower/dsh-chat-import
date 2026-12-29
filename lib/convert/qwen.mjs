// lib/convert/qwen.mjs — 千问办公（Qwen Work CN）会话 → DSH 会话（纯函数）
//
// 同一个 format 覆盖两代存储，由调用方按输入形态选入口（不另立 parser）：
//
// 【一代 · Claude 同构 JSONL】~/.qwenworkcn/projects/<slug>/<session-uuid>.jsonl，明文
// JSON Lines，事件词汇与 Claude Code transcript 同构：user/assistant 记录带
// message.content 块（text / thinking / tool_use / tool_result）、uuid/parentUuid、
// cwd、timestamp、gitBranch。千问特有差异（2026-08-28 全量实扫取证，44 slug /
// 70 jsonl）：
//   user            人类真实原话在 `humanInput.text` 字段（message.content 的 text 块
//                   被注入 <system-reminder> 等系统上下文包裹，提取时跳过 <system 开头
//                   的块）；无 humanInput 的 user 记录多为 tool_result 载体
//   workspace-directories（通常首行）`directories[]` 是授权目录清单：第 0 个是千问
//                   临时工作区（.qwenworkcn 下），非 .qwenworkcn 的那个才是用户选的
//                   项目文件夹 → 作为会话 cwd/项目；slug 目录名只是存储混写，禁作项目
//   runtime-config  { model, reasoningEffort, contextWindow, generation } 运行期配置
//   active-leaf / last-prompt / file-history-snapshot / attachment  运行期元数据，跳过
//   双副本          同一会话会同时落在 `-sessions-<hash>-mnt` 与 workspace slug 两个
//                   slug 下（sessionId 相同），发现层（lib/discovery/claude.mjs 的 scanQwen）按
//                   sessionId 去重留最新；转换器只负责单文件
// 转换策略与 lib/convert/claude.mjs 同款（一条 assistant = 一步；tool_result 按
// tool_use_id 挂回 call 所属 step；同 step 多结果按 call 顺序对齐），千问差异部分
// 集中在「user 记录开新轮的判定」与「cwd/模型来源」。
//
// 【二代 · SQLite agents.db】Qwen Work 2.9.x 把新会话写进
// %APPDATA%/QwenWork(CN)/data/agents.db 的 chats / sub_chats / messages 三表（旧
// projects/*.jsonl 不再增长；2026-12-27 本机实扫 15 chats / 28 messages）。
// lib/sources/qwen.mjs 只读抽出下述中间会话 JSON 再交给 convertQwenChatJson：
// {
//   id, title, cwd, createdAt, updatedAt, model?,
//   messages: [{ id, role: 'user'|'assistant', createdAt, model?, parts: [ UIMessage part ] }]
// }
// messages.parts 是 AI SDK v5 UIMessage part 词汇，与一代完全不同：
//   text / data-image（url 指向本地图片文件）/ artifact（产物引用，非消息正文）
//   tool-<name>：每个 part 自带 toolCallId + input + output/result + state
//     （'output-available' / 'output-error'），即调用与结果同块，无独立 tool_result
//   工具名 'Thinking' 的 part 是 reasoning 载体（input.text 为思考正文，
//   output 仅 { completed: true }），不当工具调用，产出 reasoning 块
// 二代标题取 chats.name（UI 短标题，优于一代的首问兜底）；cwd 取 chats.worktree_path
// （千问临时工作区，与一代相同语义，由宿主归组处理）；模型优先消息级 metadata.modelId，
// 回退会话级 model。秒级 epoch 时间经 parseTimeMs 自动放大为毫秒。
// 转换器保持纯函数：图片字节由调用方（lib/sources/qwen.mjs）经 args.imageResolver 注入。

import {
  SESSION_FORMAT_VERSION,
  finishSession,
  mapContentBlock,
  mintSessionId,
  parseJsonlLines,
  parseTime,
  parseTimeMs,
} from './core.mjs'
import { normalizeTitle, skipResult } from './util.mjs'
import { alignStepResults, blocksToolCallsLast } from './ir.mjs'
import { isSystemContextBlock } from './inject.mjs'
import { IMAGE_PLACEHOLDER, imageBlockFromBytes, normalizeImageMediaType, sniffImageMediaType } from './image.mjs'

// 千问 cwd 的权威判定：workspace-directories 里第一个非 .qwenworkcn 目录是用户选的
// 项目文件夹；全是 .qwenworkcn（纯聊天）时返回 null（发现层归「无项目」桶）。
export function realWorkspaceDir(directories) {
  if (!Array.isArray(directories)) return null
  for (const d of directories) {
    if (typeof d === 'string' && d && !/[\\/]\.qwenworkcn([\\/]|$)/i.test(d)) return d
  }
  return null
}

export function convertQwenJsonl(raw, args = {}) {
  // 逐行解析带行号明细 + secrets 位置
  let { recs, skipped, skippedLines, secrets } = parseJsonlLines(raw)

  let sourceId = null
  let cwd = null
  let createdAt = null
  let model = null

  const turns = []
  let cur = null
  // callId → 它所属的 step：tool_result 后置到达，按 callId 挂回 call 所在 step
  //（与 claude.mjs 同款：挂最近一步会让带 tool_calls 的 assistant 后紧跟另一条
  // assistant，投影出的 LLM 消息违反 wire 规则）
  const callSteps = new Map()
  let droppedToolResults = 0
  let droppedUserPrompts = 0
  // 注入型 user 记录（去掉 <system 包裹块后无人类文本且非 tool_result）：千问的
  // awareness/环境上下文载体，正常现象，单独计数不标丢失
  let skippedSystemUsers = 0

  for (const rec of recs) {
    if (rec && typeof rec.sessionId === 'string' && !sourceId) sourceId = rec.sessionId
    if (rec && typeof rec.timestamp === 'string' && createdAt === null) createdAt = parseTime(rec.timestamp)
    const recTime = parseTimeMs(rec && rec.timestamp)
    // runtime-config：{ model, ... }（模型名不在 assistant message 里）
    if (rec && rec.type === 'runtime-config' && typeof rec.model === 'string' && !model) model = rec.model
    // workspace-directories：用户选的真实项目文件夹（首行权威，后到者不覆盖）
    if (rec && rec.type === 'workspace-directories') {
      const real = realWorkspaceDir(rec.directories)
      if (real && !cwd) cwd = real
    }

    if (rec && rec.type === 'user' && rec.message) {
      const content = rec.message.content
      const blocks = Array.isArray(content) ? content : null
      const hasToolResult = blocks !== null && blocks.some((b) => b && b.type === 'tool_result')
      if (blocks !== null && hasToolResult) {
        // 工具结果：按 tool_use_id 挂到 call 所属 step（同 claude.mjs）
        for (const block of blocks) {
          if (block && block.type === 'tool_result') {
            const step = callSteps.get(block.tool_use_id)
            if (!step) { droppedToolResults++; continue }
            const inner = (Array.isArray(block.content) ? block.content : [])
              .map(mapContentBlock)
              .filter(Boolean)
            step.toolResults.push({
              toolCallId: block.tool_use_id,
              ...(recTime !== null ? { time: recTime } : {}),
              content: inner,
              isError: block.is_error === true,
            })
          }
        }
      } else {
        // 人类提问判定：humanInput.text 权威（千问真实原话）；缺失时回退 content
        // text 块拼接，但跳过 <system 开头的注入块（system-reminder/环境上下文）。
        // humanInput 存在时也以它为准——content 里常混注入块，拼接会污染提问。
        let prompt = null
        const hi = rec.humanInput
        if (hi && typeof hi === 'object' && typeof hi.text === 'string' && hi.text.trim()) {
          prompt = hi.text
        } else if (typeof content === 'string') {
          prompt = isSystemContextBlock(content) ? null : content
        } else if (blocks !== null) {
          const texts = blocks
            .filter((b) => b && b.type === 'text' && typeof b.text === 'string'
              && b.text.trim() && !isSystemContextBlock(b.text))
            .map((b) => b.text)
          if (texts.length > 0) prompt = texts.join('\n')
        }
        if (prompt !== null && prompt.trim()) {
          cur = { prompt, steps: [] }
          if (recTime !== null) cur.time = recTime
          turns.push(cur)
        } else if (blocks !== null || typeof content === 'string') {
          skippedSystemUsers++
        } else {
          droppedUserPrompts++
        }
      }
    } else if (rec && rec.type === 'assistant' && cur) {
      // 一条 assistant 消息 = 一步（text / thinking / tool_use 同 Claude 词汇）
      const step = { content: [], toolCalls: [], toolResults: [] }
      if (recTime !== null) step.time = recTime
      if (Array.isArray(rec.message?.content)) {
        for (const block of rec.message.content) {
          const mapped = mapContentBlock(block)
          if (!mapped) continue
          if (mapped.type === 'tool-call') {
            step.content.push(mapped)
            step.toolCalls.push(mapped)
          } else {
            step.content.push(mapped)
          }
        }
      } else if (typeof rec.message?.content === 'string') {
        step.content.push({ type: 'text', text: rec.message.content })
      }
      cur.steps.push(step)
      for (const tc of step.toolCalls) callSteps.set(tc.id, step)
    }
  }

  alignStepResults(turns)

  // 主 transcript 判定：千问转写文件名 = <session-uuid>.jsonl 且记录 sessionId 与之一致；
  // 不一致的是异 slug 副本/辅助转写，跳过（与 claude.mjs 同款防撞 id）
  const fileStem = typeof args.fileStem === 'string' ? args.fileStem : null
  if (fileStem && sourceId && fileStem !== sourceId) {
    return skipResult('auxiliary transcript (file "' + fileStem + '" does not match sessionId "' + sourceId + '"); only the main <sessionId>.jsonl becomes a session', { records: recs.length })
  }

  const sessionId = args.sessionId || mintSessionId(sourceId)
  const meta = { version: SESSION_FORMAT_VERSION, id: sessionId, createdAt: createdAt ?? Date.now() }
  if (sourceId) meta.sourceId = sourceId
  // cwd = workspace-directories 里的真实项目文件夹（记录内 cwd 是千问临时工作区，
  // 不能当项目；无授权目录的纯聊天会话不落 meta.cwd）
  if (cwd) meta.cwd = cwd

  // 标题选取：千问本地无 UI 短标题（不在本地数据中），首问即最近似物。
  // 标题 = 首轮提问兜底（humanInput 已作 prompt，语义吻合）。
  const finalTitle = normalizeTitle(turns.length > 0 ? turns[0].prompt : '')
  const zeroTurnLoss = turns.length === 0 && droppedUserPrompts > 0
  return finishSession(turns, args.budget, { meta, provider: 'qwen-work', model, skipped, records: recs.length, skippedLines, secrets }, {
    title: finalTitle,
    droppedToolResults,
    droppedUserPrompts,
    skippedSystemUsers,
    ...(zeroTurnLoss ? { skipReason: '0 轮导入：' + droppedUserPrompts + ' 条 user 消息内容无法解析（content 非字符串/数组），对话内容丢失' } : {}),
  })
}

// ── 二代：SQLite agents.db 抽出的中间会话 JSON（AI SDK v5 UIMessage parts）──────
//
// 与一代的差异：工具调用与结果同在一个 `tool-<name>` part 内（state 区分
// output-available / output-error），无独立 tool_result 记录；thinking 藏在
// `tool-Thinking` 的 input.text；图片是本地路径引用（data-image），需按路径读字节才能
// 落成宿主附件，拿不到字节时降级 [image] 占位并计入 imagesDegraded。
// 转换器保持纯函数语义：文件读取仅限 args.imageResolver 注入的回调（调用方提供），
// 磁盘路径来自源数据，绝不写盘。

export const MAX_IMAGE_FILE_BYTES = 24 * 1024 * 1024

/** UIMessage part 的结果文本：字符串原样；对象/数组序列化；缺失返回空串。 */
function qwenResultText(v) {
  if (typeof v === 'string') return v
  if (v === undefined || v === null) return ''
  return JSON.stringify(v)
}

/** 把 data-image 的本地路径引用解析为 IR 图片块（读不到字节/非图片返回 null）。 */
function qwenLocalImageBlock(part, args) {
  const data = part.data && typeof part.data === 'object' ? part.data : null
  if (!data) return null
  const declared = normalizeImageMediaType(data.mediaType)
  const name = typeof data.filename === 'string' && data.filename ? data.filename : undefined
  const candidate = typeof data.url === 'string' ? data.url
    : typeof data.filePath === 'string' ? data.filePath : null
  if (!candidate || !declared) return null
  // 拒绝 UNC 路径（\\server\share 或 //server/share）：Windows 上读它会发起出网 SMB 访问
  if (/^[\\/]{2}/.test(candidate)) return null
  // 只接受绝对路径，避免把源里的相对 URI 当成当前工作目录文件去读
  if (!/^(?:[a-zA-Z]:[\\/]|\/)/.test(candidate)) return null
  try {
    const bytes = typeof args.imageResolver === 'function'
      ? args.imageResolver(candidate)
      : args.imageBytes && typeof args.imageBytes === 'object' ? args.imageBytes[candidate] : null
    if (!bytes || bytes.length === 0 || bytes.length > MAX_IMAGE_FILE_BYTES) return null
    // 声明类型不可信（数据库数据）：以魔数为准；非图片内容一律拒绝，声明与实际不符也拒绝
    const sniffed = sniffImageMediaType(bytes)
    if (!sniffed) return null
    if (declared && declared !== sniffed) return null
    return imageBlockFromBytes(bytes, sniffed, name)
  } catch {
    return null
  }
}

export function convertQwenChatJson(raw, args = {}) {
  let chat
  try {
    chat = JSON.parse(raw)
  } catch {
    return skipResult(null, { skipped: 1 })
  }
  if (!chat || typeof chat !== 'object' || !Array.isArray(chat.messages)) return skipResult(null, { skipped: 1 })

  const turns = []
  let cur = null
  let model = typeof chat.model === 'string' && chat.model ? chat.model : null
  let imagesDegraded = 0
  let unknownParts = 0
  const unparsableParts = typeof chat.unparsableParts === 'number' && chat.unparsableParts > 0
    ? Math.trunc(chat.unparsableParts) : 0

  const ensureTurn = (prompt, time) => {
    if (!cur) {
      cur = { prompt, steps: [] }
      if (time !== null) cur.time = time
      turns.push(cur)
    }
  }

  for (const msg of chat.messages) {
    if (!msg || typeof msg !== 'object') continue
    const msgTime = parseTimeMs(msg.createdAt)
    if (typeof msg.model === 'string' && msg.model && !model) model = msg.model
    if (!Array.isArray(msg.parts)) continue

    if (msg.role === 'user') {
      const blocks = []
      for (const p of msg.parts) {
        if (!p || typeof p !== 'object') continue
        if (p.type === 'text' && typeof p.text === 'string' && p.text.trim()) {
          // 与一代同口径：跳过 <system-reminder> 等注入块（不开启新轮）
          if (isSystemContextBlock(p.text)) continue
          blocks.push({ type: 'text', text: p.text })
        } else if (p.type === 'data-image') {
          const img = qwenLocalImageBlock(p, args)
          if (img) blocks.push(img)
          else { imagesDegraded++; blocks.push({ type: 'text', text: IMAGE_PLACEHOLDER }) }
        } else if (p.type !== 'artifact') {
          unknownParts++
        }
      }
      // 用户轮是否可导入看最终保留的内容块：非注入文本、成功读字节的 image 块、
      // 以及读图失败后降级成的 IMAGE_PLACEHOLDER 文本块都算内容。按 texts.length
      // 判定会把「纯图片提问 + 读图失败」的 user 轮整条跳过，只剩空 prompt 的
      // assistant 兜底轮，[image] 占位与 imagesDegraded 计数对不上。
      if (blocks.length === 0) continue
      cur = { prompt: blocks.filter((b) => b.type === 'text').map((b) => b.text).join('\n'), steps: [] }
      if (msgTime !== null) cur.time = msgTime
      if (blocks.some((b) => b.type === 'image')) cur.promptBlocks = blocks
      turns.push(cur)
    } else if (msg.role === 'assistant') {
      ensureTurn('', msgTime)
      const step = { content: [], toolCalls: [], toolResults: [] }
      if (msgTime !== null) step.time = msgTime
      if (typeof msg.model === 'string' && msg.model) step.model = msg.model
      for (const p of msg.parts) {
        if (!p || typeof p !== 'object') continue
        if (p.type === 'text' && typeof p.text === 'string' && p.text) {
          step.content.push({ type: 'text', text: p.text })
        } else if (typeof p.type === 'string' && p.type.startsWith('tool-')) {
          const callId = typeof p.toolCallId === 'string' && p.toolCallId ? p.toolCallId : null
          const name = typeof p.toolName === 'string' && p.toolName ? p.toolName : p.type.slice(5)
          // Thinking 是推理载体（input.text），不是真实工具调用
          if (name === 'Thinking') {
            const text = qwenResultText(p.input && typeof p.input === 'object' ? p.input.text : p.input)
            if (text) step.content.push({ type: 'reasoning', text })
            continue
          }
          if (!callId) { unknownParts++; continue }
          const mapped = {
            id: callId,
            name,
            arguments: qwenResultText(p.input ?? {}),
          }
          step.content.push({ type: 'tool-call', ...mapped })
          step.toolCalls.push(mapped)
          let output = p.output !== undefined ? p.output : p.result
          // AI SDK v5 的 output-error 常把失败原因放在 errorText（没有 output/result）
          if ((output === undefined || output === null || output === '')
            && typeof p.errorText === 'string' && p.errorText) output = p.errorText
          step.toolResults.push({
            toolCallId: callId,
            content: [{ type: 'text', text: qwenResultText(output) }],
            isError: p.state === 'output-error' || p.state === 'error' || p.output?.isError === true,
          })
          // 工具结果在 assistant/message 之后由 events.mjs 发；content 里只留 tool-call 块
        } else if (p.type === 'artifact') {
          // 产物引用（路径 / 文件名）非对话正文，结果文本已随工具 output 保留
          continue
        } else {
          unknownParts++
        }
      }
      step.content = blocksToolCallsLast(step.content)
      cur.steps.push(step)
    }
  }

  alignStepResults(turns)

  const sessionId = args.sessionId || mintSessionId(chat.id)
  const meta = { version: SESSION_FORMAT_VERSION, id: sessionId, createdAt: parseTime(chat.createdAt) }
  if (chat.id) meta.sourceId = chat.id
  if (typeof chat.cwd === 'string' && chat.cwd) meta.cwd = chat.cwd
  const title = normalizeTitle(typeof chat.title === 'string' && chat.title.trim() ? chat.title : (turns[0]?.prompt || ''))
  return finishSession(turns, args.budget, {
    meta, title, provider: 'qwen-work', model,
    skipped: 0, records: chat.messages.length,
  }, {
    ...(imagesDegraded > 0 ? { imagesDegraded } : {}),
    ...(unknownParts > 0 ? { unknownParts } : {}),
    ...(unparsableParts > 0 ? { unparsableParts } : {}),
  })
}
