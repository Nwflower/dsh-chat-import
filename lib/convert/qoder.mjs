// lib/convert/qoder.mjs — Qoder CLI 会话 JSONL → DSH 会话（纯函数）
//
// Qoder CLI 把每会话 transcript 落盘为 ~/.qoder/projects/<encoded-project>/
// <sessionId>.jsonl（子代理 transcript 在 <sessionId>/subagents/*.jsonl）。Qoder CN
// （国内发行版）落在 ~/.qoder-cn/projects 下，格式逐字相同，两版共用本转换器。逐行 JSON，
// 结构与 Claude Code 高度一致：
//   {"type":"user","uuid":"…","sessionId":"…","timestamp":"…","cwd":"…",
//    "message":{"role":"user","content": "…" | [content blocks]}}
//   {"type":"assistant","message":{"role":"assistant","content":[blocks]}}
//   {"type":"ai-title","aiTitle":"…"}     —— 标题（重命名后到者胜）
//   {"type":"last-prompt","lastPrompt":"…"} —— 标题兜底（ai-title 缺省时）
// content block：text / thinking（→reasoning）/ tool_use（{name,input}）/ tool_result
// （{content,tool_use_id?}）。user 记录：字符串 content 或不含 tool_result 的块数组 =
// 直连提问（开新轮，text 块拼接为 prompt）；含 tool_result 的块数组 = 工具结果。tool_result 按 tool_use_id 挂回 call 所属 step（对齐
// claude.mjs 的并行工具后置结果语义）；缺 tool_use_id 时按未决调用顺序回退配对。
// 标题选取：ai-title > last-prompt > 首问兜底。cwd 取记录内 cwd（Qoder 每轮都记录）。
// 与 claude 同款「主 transcript」判定：fileStem != sessionId 的辅助/subagent 文件跳过。
//
// 上下文压缩：Qoder CLI 自动/手动压缩时落**两条**记录（与 Claude Code 同款）——
//   {"type":"system","subtype":"compact_boundary","isCompactSummary":true,
//    "compactMetadata":{"preTokens":…,"postTokens":…,"messagesSummarized":…}}
//   {"type":"user","isCompactSummary":true,"message":{"content":"This session is being
//    continued from a previous conversation that ran out of context. …"}}
// 即「边界标记 + 摘要正文」。此前本转换器两条都不认，摘要当普通 user 提问导入，
// 边界之前的全部历史原样留在 surface 上：Qoder 当初压掉的上下文全回来了，导入会话
// 直接堆到几百万 token，DSH 的自动压缩请求自己也超窗 → 每轮 400（CONTEXT_WINDOW_EXCEEDED），
// 会话永久不可用。本机实测两份真实转录：12 次压缩 / 47 次压缩，导入后各生效 0 次，
// 分别堆到 381 万与 850 万 token；修好后同一份源降到 57 万与 29 万。
// 处理方式对齐 claude.mjs：摘要进 DSH 原生压缩检查点（compaction 事务 + 带
// surfaceOp:replace 的检查点消息），边界之前的轮全部标 log-only（正文仍在日志里，
// 只是不进模型投影）。fullHistory: true 时退回旧行为，摘要按普通 user 记录导入。
//
// 活动分支：Qoder 的 JSONL 是带 uuid/parentUuid 的 DAG（与 Claude Code 同构），每条
// 记录后落一条 active-leaf 指明当前叶子；用户回退/编辑时写 rewound:true，回退到起点时
// leafUuid 为 null。线性读取会把被放弃的编辑/重试分支、并行工具调用中挂在兄弟节点上的
// tool_result 一起导入（或重复）。转换前按分段取最后一次 active-leaf 回溯父链，只保留
// 活动分支，并按 tool_use_id 补回不在父链上的并行工具结果；没有 uuid/active-leaf 的旧
// 格式日志原样通过。

import {
  SESSION_FORMAT_VERSION,
  finishSession,
  mapContentBlock,
  mintSessionId,
  parseJsonlLines,
  parseTime,
  parseTimeMs,
} from './core.mjs'
import { createTurns, shadowTurns } from './ir.mjs'
import { contentText, normalizeTitle, skipResult } from './util.mjs'
import { isInjectedTopic } from './inject.mjs'

// tool_result 块 → 配对 callId：优先显式 tool_use_id（Claude 同款），缺省返回 null
//（调用方按未决调用顺序回退配对）。
function toolResultCallId(block) {
  if (block && typeof block === 'object') {
    if (typeof block.tool_use_id === 'string' && block.tool_use_id) return block.tool_use_id
    if (typeof block.toolUseId === 'string' && block.toolUseId) return block.toolUseId
  }
  return null
}

// 活动分支重建（纯函数）：返回按活动分支排列的记录，元数据记录（标题/模型/cwd 等无
// uuid 的记录）保持原顺序放在最前。分段由 DAG 根节点划分；压缩边界开启的新分段按出现
// 顺序保留（摘要由下方转成原生检查点），rewind-to-null（leafUuid:null + rewound:true）
// 之前的分段全部视为被放弃。
function selectQoderActiveBranch(recs) {
  const nodes = new Map()
  const active = []
  const metadata = []
  recs.forEach((rec, index) => {
    if (!rec || typeof rec !== 'object') { metadata.push(rec); return }
    if (rec.type === 'active-leaf') {
      active.push({
        leaf: typeof rec.leafUuid === 'string' ? rec.leafUuid : null,
        rewound: rec.rewound === true,
        line: index,
      })
      return
    }
    if (typeof rec.uuid === 'string' && rec.uuid) {
      if (!nodes.has(rec.uuid)) nodes.set(rec.uuid, { rec, parent: rec.parentUuid, line: index })
      return
    }
    metadata.push(rec)
  })
  // 没有 active-leaf 的日志（旧格式或残缺转录）无从判断活动分支，保持原有线性读取，
  // 避免把无 uuid 的对话记录误当元数据重排。
  if (nodes.size === 0 || active.length === 0) return recs

  // 父节点通常先于子节点出现，但恢复/迁移日志可能先追加子节点；按完整节点表解析根。
  // 自引用节点（初始 /new 命令记录的 parentUuid === uuid）必须识别为根，避免遍历空转。
  const rootOf = new Map()
  const rootOfNode = (uuid) => {
    if (rootOf.has(uuid)) return rootOf.get(uuid)
    const path = []
    const local = new Set()
    let cur = uuid
    let root = uuid
    while (cur && nodes.has(cur) && !rootOf.has(cur)) {
      if (local.has(cur)) { root = cur; break }
      local.add(cur)
      path.push(cur)
      const parent = nodes.get(cur).parent
      if (typeof parent !== 'string' || !parent || !nodes.has(parent) || parent === cur) { root = cur; break }
      cur = parent
      root = cur
    }
    if (rootOf.has(cur)) root = rootOf.get(cur)
    for (const u of path) rootOf.set(u, root)
    return root
  }

  const segments = new Map()
  let order = 0
  for (const [uuid, node] of nodes) {
    const root = rootOfNode(uuid)
    let segment = segments.get(root)
    if (!segment) {
      segment = { root, order: order++, leaf: null, lastMain: null, maxLine: 0, nodes: [] }
      segments.set(root, segment)
    }
    segment.nodes.push(uuid)
    if (node.line > segment.maxLine) segment.maxLine = node.line
    const rec = node.rec
    if ((rec.type === 'user' || rec.type === 'assistant')
      && rec.isSidechain !== true && rec.isMeta !== true && rec.isCompactSummary !== true
      && rec.isApiErrorMessage !== true) {
      segment.lastMain = uuid
    }
  }

  let lastNullRewindLine = 0
  for (const leaf of active) {
    if (leaf.leaf === null) {
      if (leaf.rewound && leaf.line > lastNullRewindLine) lastNullRewindLine = leaf.line
      continue
    }
    const segment = segments.get(rootOfNode(leaf.leaf))
    if (segment) segment.leaf = leaf.leaf
  }

  const ordered = [...segments.values()]
    .filter((s) => s.maxLine >= lastNullRewindLine)
    .sort((a, b) => a.order - b.order)

  const out = []
  for (const segment of ordered) {
    const tip = segment.leaf || segment.lastMain
    if (!tip) continue
    const chain = []
    const seen = new Set()
    let cur = tip
    let guard = 0
    while (cur && nodes.has(cur) && !seen.has(cur) && guard++ < 1_000_000) {
      seen.add(cur)
      chain.push(nodes.get(cur).rec)
      cur = nodes.get(cur).parent
    }
    chain.reverse()

    // 并行工具调用扇出：第一个调用的结果节点是第二个 tool_use 节点的兄弟节点，
    // 不在最终 active-leaf 的祖先链上；按 tool_use_id 把链外结果补回声明它的节点之后。
    const callIds = new Set()
    const chainIndex = new Map()
    chain.forEach((rec, index) => {
      chainIndex.set(rec.uuid, index)
      if (rec.type !== 'assistant' || !Array.isArray(rec.message?.content)) return
      for (const block of rec.message.content) {
        if (block && block.type === 'tool_use' && typeof block.id === 'string' && block.id) callIds.add(block.id)
      }
    })
    if (callIds.size > 0) {
      const insertAfter = new Map()
      for (const uuid of segment.nodes) {
        if (chainIndex.has(uuid)) continue
        const node = nodes.get(uuid)
        const rec = node.rec
        if (rec.type !== 'user' || rec.isSidechain === true || rec.isMeta === true
          || rec.isCompactSummary === true || rec.isVisibleInTranscriptOnly === true) continue
        const content = rec.message?.content
        if (!Array.isArray(content)) continue
        if (!content.some((b) => b && b.type === 'tool_result' && callIds.has(b.tool_use_id))) continue
        let anchor = chainIndex.has(node.parent) ? chainIndex.get(node.parent) : -1
        if (anchor < 0) anchor = chain.length - 1
        if (anchor < 0) continue
        if (!insertAfter.has(anchor)) insertAfter.set(anchor, [])
        insertAfter.get(anchor).push(rec)
      }
      if (insertAfter.size > 0) {
        const augmented = []
        for (let i = 0; i < chain.length; i++) {
          augmented.push(chain[i])
          const extra = insertAfter.get(i)
          if (extra) augmented.push(...extra)
        }
        chain.length = 0
        chain.push(...augmented)
      }
    }
    out.push(...chain)
  }
  // 元数据记录（标题/模型/cwd/压缩边界提示等）不属于 DAG，保持在分支记录之前。
  return [...metadata, ...out]
}

export function convertQoderJsonl(raw, args = {}) {
  // 逐行解析带行号明细（畸形行计数不设限，明细封顶 200）+ secrets 位置
  const { recs, skipped, skippedLines, secrets } = parseJsonlLines(raw)
  const records = selectQoderActiveBranch(recs)

  let sourceId = null
  let title = null
  let lastPrompt = null
  let cwd = null
  let createdAt = null
  let model = null

  let cur = null
  // Qoder 把同一条模型响应的 thinking / text / tool_use 落成多条 assistant 记录，
  // 共享 message.id；记录同 id 的当前步，连续记录并回同一步而不是拆成多条消息。
  let openMessageId = null
  let openStep = null
  // 轮队列与待落压缩检查点由 ir.mjs 统一维护（本转换器原先是手写 turns/cur，
  // 补压缩时一并收口到共用骨架，避免与 claude.mjs 再漂移）。
  // 压缩次数由合成层（events.mjs）按实际发射的检查点上报，这里不单独计数。
  let shadowedTurns = 0
  const turnQueue = createTurns()
  const turns = turnQueue.turns
  // callId → 它所属的 step：tool_result 按 id 挂回 call 所在 step（并行工具结果
  // 可能乱序/后置）；查不到显式 id 时按未决调用顺序回退配对。
  const callSteps = new Map()
  const unresolved = []
  let droppedToolResults = 0

  // 记下待落压缩检查点：边界之前的轮标 log-only，摘要由 createTurns 挂到下一个开出的轮上。
  const setCompaction = (summary, time) => {
    shadowedTurns = shadowTurns(turns, shadowedTurns)
    cur = null
    turnQueue.setCompaction({
      summary,
      provider: 'qoder',
      ...(model ? { model } : {}),
      ...(time !== undefined && time !== null ? { time } : {}),
    })
  }

  for (const rec of records) {
    if (rec && typeof rec.sessionId === 'string' && !sourceId) sourceId = rec.sessionId
    if (rec && typeof rec.cwd === 'string' && !cwd) cwd = rec.cwd
    if (rec && rec.timestamp !== undefined && createdAt === null) createdAt = parseTime(rec.timestamp)
    const recTime = parseTimeMs(rec && rec.timestamp)
    if (rec && rec.type === 'ai-title' && typeof rec.aiTitle === 'string' && !title) title = rec.aiTitle
    if (rec && rec.type === 'last-prompt' && typeof rec.lastPrompt === 'string' && !lastPrompt) lastPrompt = rec.lastPrompt
    const recModel = rec ? (rec.message?.model ?? rec.model) : undefined
    if (typeof recModel === 'string' && !model) model = recModel

    // 压缩边界标记：摘要正文在紧随其后的 isCompactSummary user 记录里；边界记录
    // 本身不带对话正文，直接跳过（不能当提问开轮）。
    if (rec && rec.type === 'system' && rec.subtype === 'compact_boundary') {
      const ownText = contentText(rec.message?.content, { trim: true })
      if (ownText) setCompaction(ownText, recTime)
      continue
    }

    // 压缩摘要正文（不是人类提问）：进检查点，此前的轮全部标 log-only。
    // fullHistory 时退回旧行为——按普通 user 记录导入，摘要正文不丢。
    if (rec && rec.type === 'user' && rec.isCompactSummary === true && args.fullHistory !== true) {
      const text = contentText(rec.message?.content, { trim: true })
      if (text) setCompaction(text, recTime)
      continue
    }

    const userBlocks = rec && rec.type === 'user' && Array.isArray(rec.message?.content) ? rec.message.content : null
    const isToolResultRec = userBlocks !== null && userBlocks.some((b) => b && b.type === 'tool_result')
    // 结构化非人类记录：侧链与仅转录可见的 user 记录整条跳过；isMeta 仅在不携带
    // tool_result 时跳过（携带结果的仍按 tool_use_id 配对，不丢结果）。它们不开轮、
    // 不参与标题。
    if (rec && rec.type === 'user') {
      if (rec.isSidechain === true) continue
      // 压缩摘要在 fullHistory 模式下要按普通 user 记录导入，不能因仅转录可见被跳过。
      if (rec.isVisibleInTranscriptOnly === true && rec.isCompactSummary !== true) continue
      if (rec.isMeta === true && !isToolResultRec) continue
    }
    if (rec && rec.type === 'assistant' && rec.isSidechain === true) continue
    if (rec && rec.type === 'user' && rec.message && (typeof rec.message.content === 'string' || (userBlocks !== null && !isToolResultRec))) {
      // 直连人类提问 → 新轮。新版 Qoder 与新版 Claude Code 同款，直接提问也写数组
      // content（[{type:'text',...}]）；此前只认字符串，数组提问落进下方 tool_result
      // 分支被静默丢弃、整段对话 0 轮导入。纯文本块数组按 text 拼接作为 prompt；
      // 含 tool_result 块的数组只走下方配对分支，绝不在此开新轮（对齐 claude.mjs）。
      const prompt = contentText(rec.message.content)
      // 宿主注入的上下文/命令日志（<system-reminder>、<command-name> 等）不是人类提问：
      // 走全源共用的注入判定，不开轮、不参与标题。
      if (isInjectedTopic(prompt)) continue
      cur = turnQueue.open(prompt, recTime)
      openMessageId = null
      openStep = null
    } else if (rec && rec.type === 'assistant' && (cur || turnQueue.hasCompaction())) {
      // 自动压缩发生在轮中间：Qoder 写完摘要后直接续跑原任务，之后可能再也没有人类提问。
      // 续跑的 assistant 记录归入一个空 prompt 的压缩边界轮（检查点就是它的 user 侧消息）。
      if (!cur) {
        // 用检查点自己的 time（边界轮的 user 侧就是压缩摘要）
        cur = turnQueue.flush()
        openMessageId = null
        openStep = null
      }
      // 同一条模型响应（同一 message.id）的多条 assistant 记录并回同一步；
      // 没有 message.id 的旧格式记录保持「一条记录 = 一步」。
      const msgId = typeof rec.message?.id === 'string' && rec.message.id ? rec.message.id : null
      const continues = msgId !== null && msgId === openMessageId && openStep !== null
        && openStep === cur.steps[cur.steps.length - 1]
      let step = continues ? openStep : { content: [], toolCalls: [], toolResults: [] }
      if (!continues) {
        if (recTime !== null) step.time = recTime
        cur.steps.push(step)
        openMessageId = msgId
        openStep = step
      }
      if (Array.isArray(rec.message?.content)) {
        for (const block of rec.message.content) {
          const mapped = mapContentBlock(block)
          if (!mapped) continue
          if (mapped.type === 'tool-call') {
            step.content.push(mapped)   // 助手内容里的 tool-call block
            step.toolCalls.push(mapped) // 同时作为 tool/call 事件
            callSteps.set(mapped.id, step)
            unresolved.push(mapped.id)
          } else {
            step.content.push(mapped)   // text / reasoning block
          }
        }
      } else if (typeof rec.message?.content === 'string') {
        step.content.push({ type: 'text', text: rec.message.content })
      }
    } else if (isToolResultRec) {
      // 工具结果关闭当前 assistant 消息组：同一 message.id 的后续记录也不跨结果合并。
      openMessageId = null
      openStep = null
      // 工具结果：优先按 tool_use_id 挂到 call 所属 step，否则按未决调用顺序回退。
      for (const block of rec.message.content) {
        if (!(block && block.type === 'tool_result')) continue
        let callId = toolResultCallId(block)
        let step = callId ? callSteps.get(callId) : undefined
        if (!step && unresolved.length > 0) {
          // 顺序回退：取最早未决调用（Qoder 个别版本 tool_result 不带 tool_use_id）
          callId = unresolved.shift()
          step = callSteps.get(callId)
        }
        if (!step) { droppedToolResults++; continue }
        if (callId && unresolved.includes(callId)) unresolved.splice(unresolved.indexOf(callId), 1)
        const inner = (Array.isArray(block.content) ? block.content : [])
          .map(mapContentBlock)
          .filter(Boolean)
        step.toolResults.push({
          toolCallId: callId,
          ...(recTime !== null ? { time: recTime } : {}),
          content: inner,
          isError: block.is_error === true,
        })
      }
    }
    // 其余记录类型（mode / summary / subagent 元数据等）不产生对话内容，跳过
  }

  // 待落检查点若没等到新轮（会话正好停在压缩点）：用空 prompt 轮兜住，
  // 否则这次压缩的摘要无处发射、边界之前的轮仍留在 surface 上。
  turnQueue.flush()

  // 只有主 transcript（文件名 = <sessionId>.jsonl）是独立会话。Qoder 的子代理
  // transcript 在 <sessionId>/subagents/*.jsonl，记录携带父 sessionId，若按它建会话
  // 会与主 transcript 撞 id：先扫描到的文件占会话、主内容被幂等跳过而丢失。
  // 文件名与记录 sessionId 不一致的一律跳过并给原因（对齐 claude 语义）。
  const fileStem = typeof args.fileStem === 'string' ? args.fileStem : null
  if (fileStem && sourceId && fileStem !== sourceId) {
    return skipResult('auxiliary/subagent transcript (file "' + fileStem + '" does not match sessionId "' + sourceId + '"); only the main <sessionId>.jsonl becomes a session', { records: recs.length })
  }

  const sessionId = args.sessionId || mintSessionId(sourceId)
  const meta = { version: SESSION_FORMAT_VERSION, id: sessionId, createdAt: createdAt ?? Date.now() }
  if (sourceId) meta.sourceId = sourceId
  if (cwd) meta.cwd = cwd

  // 标题选取：ai-title > last-prompt > 首问兜底。显式标题（归一后非空）钉
  // session/title 事件；纯首问兜底只回填 out.title（DSH 自动回退首条 user 文本）。
  const explicitTitle = (title && title.trim()) || (lastPrompt && lastPrompt.trim()) || null
  const finalTitle = normalizeTitle(explicitTitle || (turns.length > 0 ? turns[0].prompt : ''))
  return finishSession(turns, args.budget, {
    meta,
    title: explicitTitle ? finalTitle : undefined,
    provider: 'qoder',
    model,
    skipped,
    records: recs.length,
    skippedLines,
    secrets,
  }, { title: finalTitle, droppedToolResults })
}
