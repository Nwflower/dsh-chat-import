// lib/convert/officeace.mjs — OfficeAce（OfficeClaw）会话事件 → DSH 会话（纯函数）
//
// 存储（本机实测 OfficeAce 45.1.0 / 内核 1.7.0，schemaVersion 1）：
//   <数据根>/conversation-events/<sha256(threadId)>/<首seq>-<末seq>.json
//     单个 JSON **数组**（不是 JSONL），一项一条事件：
//     { type:'conversation.event', protocolVersion:1, threadId, turnId, seq, eventId,
//       timestamp(毫秒), kind, payload }
//     kind ∈ turn.started / agent.message / turn.finished；seq 从 1 连续递增，文件名
//     <lo>-<hi> 即该分片的 seq 区间（同一线程可能多个分片文件，按 seq 合并）。
//   正文只在这份事件日志里：用户提问在 turn.started.payload.content，助手回复、思考、
//   工具调用与结果都在 agent.message 的 payload 里（见下）。
//
// payload 按 kind=agent.message 的 payload.type 分派（本机计数）：
//   text         助手正文**增量**（origin:'stream'）：同一 invocationId 的块按 seq 串起来
//                才是完整回复（本机 91 块 / 4 次调用，串接后与 SQLite 行的 content 逐字相等，
//                只差首尾空白）。整块原样保留，不按前缀折叠。
//   tool_use     toolCallId + toolName + toolInput（对象）——**唯一**带完整入参的记录：
//                SQLite 侧 toolEvents[].detail 是它的 JSON 序列化，本机 24/24 逐字相等。
//   tool_result  toolCallId + toolName + content（字符串）——**唯一**带完整结果正文的记录：
//                SQLite 把 detail 截到 221 字符（本机 24 条里 19 条被截，最长原文 43743 字符），
//                所以结果正文必须从这里取。
//   system_info  content 是**内层 JSON 字符串**，按 inner.type 再分派：
//                thinking → 思考**增量**（inner.text，mergeStrategy 本机恒 'append'）；
//                invocation_created / invocation_metrics / invocation_usage / recoverable_pause
//                → 遥测，不占对话位置，分别计数（unknownInnerTypes 兜住未来新增的内层类型）。
//   session_init 上游会话 id 声明（sessionId）：只计数，不虚构对话内容。
//   done         一次调用的收尾：metadata.usage → step.usage（DSH TokenUsage 口径），
//                metadata.model/provider → 会话级模型；isFinal:false 的中途收尾也照常取用量。
//
// 与 SQLite 的分工（决定本模块只吃事件日志、不并行读库）：
//   storage.sqlite 的 oc_kv_hash('office-claw:msg:<id>') 是同一批消息的**物化视图**，
//   thinking / toolEvents / extra 都能在事件日志里重建（本机实测 4/4 会话 thinking 逐字相等），
//   而 tool_result 正文只有事件日志是全的。因此正文一律以事件日志为准；SQLite 独有的
//   只有**会话元数据**（title / projectPath / createdAt / preferredModel），由发现层与导入侧
//   经 args 传进来（title / cwd / createdAt / model），转换器自己不读库。
//
// 轮次与步骤映射：
//   turn.started → 新轮（prompt = 用户提问）。同一轮内，thinking 与 text 增量按「块类型」
//   归并：同类连续增量拼进同一个块（reasoning 后再 text 仍留在同一步，不会被拆成几百步），
//   与 SQLite 物化视图的一条 assistant 消息（thinking + content 两字段）语义一致。
//   tool_use → 追加 tool-call 并登记未闭合；该批未闭合调用全部收到 tool_result 后，
//   下一条内容开新 step。这样并行调用（本机实测同批 2 个 tool_use 先于 2 个 tool_result）
//   闭合在同一 step 内，满足宿主的「调用在被广告的同一 step 闭合、每调用恰好一条结果」
//   不变量（见 events.mjs 文件头）。
//   孤儿 tool_result（toolCallId 没有对应 tool_use）与重复结果丢弃并计入 droppedToolResults，
//   不静默吞掉；缺结果的调用由 synthesizeSession 补空结果。内容事件先于 turn.started 的
//   片段补空 prompt 轮承载正文，计入 missingTurnStart。
//
// 损坏隔离：整文件非 JSON / 顶层非数组 / 无任何 turn.started → skipResult（带 reason），
//   由批量层按会话跳过，不让一份坏事件文件带走整批。单条事件缺字段只计数（badEvents /
//   unknownKinds），不中断整会话。
// 信封守卫：事件按分片落盘，坏分片可能混进**别的线程**的事件或不同 protocolVersion 的记录——
//   这类事件不折叠进本会话，跳过并计 foreignEvents（并入 skipped 上报）。期望 threadId 取
//   args.officeaceId（thread.json，导入侧注入）；缺省（裸文件自动识别）只校验版本，不猜归属。
// tool_result 失败判定：isError === true、error 字段存在、或 payload.status ∈ 失败词表
//   （error / failed / cancelled / canceled / refused / denied，大小写与空白不敏感）三者之一。
// args：sourcePath（幂等键，事件文件或会话目录）/ threadId / officeaceId / title / cwd /
//   createdAt / model / budget 透传；title 缺省回退首条提问。

import {
  SESSION_FORMAT_VERSION,
  detectSecretKinds,
  finishSession,
  mintSessionId,
  parseTime,
  parseTimeMs,
} from './core.mjs'
import { normalizeTitle, skipResult } from './util.mjs'
import { alignStepResults, createTurns } from './ir.mjs'

// 已知的 agent.message payload.type 与内层 system_info 类型；不在表内的进 unknown 计数。
const KNOWN_PAYLOAD_TYPES = new Set(['text', 'tool_use', 'tool_result', 'system_info', 'session_init', 'done'])
const KNOWN_INNER_TYPES = new Set(['thinking', 'invocation_created', 'invocation_metrics', 'invocation_usage', 'recoverable_pause'])
const KNOWN_KINDS = new Set(['turn.started', 'agent.message', 'turn.finished'])
// 事件信封契约（本机 378/378 实测恒为此值）：protocolVersion 非 1（且非缺省）即不同版本、
// 可能语义漂移，不折叠进本会话。0/缺省放行（截断或合成的分片没有该字段仍要能解析）。
const OFFICEACE_PROTOCOL_VERSION = 1
// tool_result 失败状态词表（deja failedCall 同集合，changes_generic.go）：OfficeAce 用
// payload.status 标失败的调用。本机样本 24/24 无该字段（全部成功），但未来/其它构建以 status
// 标失败时，只认 isError/error 的旧判定会把失败当成功落盘。空/缺省不算失败。
const FAILED_TOOL_STATUS = new Set(['error', 'failed', 'cancelled', 'canceled', 'refused', 'denied'])

// 事件原文 → 记录数组。顶层是数组（本机形态）或 JSONL 逐行对象（兜住未来换行式落盘）都收；
// 整体不可解析返回 null（调用方 skipResult）。
function parseRecords(raw, { onBadLine } = {}) {
  const text = String(raw ?? '').trim()
  if (!text) return null
  if (text[0] === '[') {
    let arr
    try {
      arr = JSON.parse(text)
    } catch {
      return null
    }
    return Array.isArray(arr) ? arr : null
  }
  const recs = []
  for (const line of text.split(/\r?\n/)) {
    const t = line.trim()
    if (!t) continue
    try {
      const rec = JSON.parse(t)
      if (rec && typeof rec === 'object') recs.push(rec)
    } catch {
      // 单行畸形：跳过该行（整份会话仍可用），由调用方按 badEvents / badLines 计数
      if (onBadLine) onBadLine()
    }
  }
  return recs.length ? recs : null
}

// turn.finished 的 status / recoverable_pause 的 interruptReason 都只作诊断值。
function pickNumber(v) {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined
}

// 源 usage → DSH TokenUsage 的原名映射；字段守卫在 events.mjs 的 sanitizeUsage
//（input/output 必须是非负安全整数，坏值整份丢弃；totalTokens 由宿主按桶自算，不透传）。
function mapUsage(usage) {
  if (!usage || typeof usage !== 'object') return null
  return { inputTokens: usage.inputTokens, outputTokens: usage.outputTokens }
}

// 事件文件原文（+ 会话元数据）→ DSH 会话。
export function convertOfficeaceJson(raw, args = {}) {
  let badLines = 0
  const recs = parseRecords(raw, { onBadLine: () => { badLines++ } })
  if (!recs) {
    // 整文件形态不符（非 JSON / 顶层非数组）：按「一份畸形输入」计 skipped
    return skipResult('not an OfficeAce conversation event log (no JSON array of conversation.event)', {
      records: 0, skipped: 1,
    })
  }

  // 同一线程可能被拆成多个分片（文件名 = seq 区间）：按 (seq, timestamp) 稳定排序，
  // 让「先投文件再投分片」与「一次性给全」得到同一会话。
  // 分片去重：seq 与 eventId 各自独立标识一条事件（重投 / 合并重写分片会让同一批事件出现两次）。
  // 任一非空标识已见即视为重复，跳过并计数——避免增量块拼两遍、空轮次多出一个。eventId 与 seq
  // 不再二选一等价：只有 seq 而缺 eventId 的、或只有 eventId 而 seq=0（未编号）的，都按各自
  // 存在的那一项判重（seq=0 不参与 seq 判重，否则会把所有未编号事件误折成一条）。
  const seenSeq = new Set()
  const seenEventId = new Set()
  const deduped = []
  let duplicateEvents = 0
  let foreignEvents = 0
  // 信封契约校验（deja officeAceEnvelopeReject 同形）：坏分片混入的**别线程**事件、或不同
  // protocolVersion 的事件不属于本会话——跳过并计数（foreignEvents，经 notEvents 进 skipped），
  // 不折叠进正文。空字段放行（无可否定，截断/合成的分片缺信封字段仍要能解析）；期望 threadId
  // 来自 thread.json（导入侧经 args.officeaceId 传入，裸文件路径可经 args.threadId 显式给），
  // 缺省时（自动识别路径两者都不带）无从比对，只校验版本。protocolVersion 非 1 即语义可能漂移；
  // 0/缺省放行（本机 378/378 恒为 1）。
  const expectedThreadId = (typeof args.officeaceId === 'string' && args.officeaceId)
    || (typeof args.threadId === 'string' && args.threadId) || null
  for (const r of recs) {
    if (!r || typeof r !== 'object' || r.type !== 'conversation.event' || !r.kind || typeof r.kind !== 'string') continue
    const pv = pickNumber(r.protocolVersion)
    if (pv !== undefined && pv !== 0 && pv !== OFFICEACE_PROTOCOL_VERSION) { foreignEvents++; continue }
    if (expectedThreadId && typeof r.threadId === 'string' && r.threadId && r.threadId !== expectedThreadId) {
      foreignEvents++
      continue
    }
    const eid = typeof r.eventId === 'string' && r.eventId ? r.eventId : null
    const sq = typeof r.seq === 'number' && Number.isFinite(r.seq) && r.seq > 0 ? r.seq : null
    if ((eid !== null && seenEventId.has(eid)) || (sq !== null && seenSeq.has(sq))) { duplicateEvents++; continue }
    if (eid !== null) seenEventId.add(eid)
    if (sq !== null) seenSeq.add(sq)
    deduped.push(r)
  }
  // 严格全序比较器（PR #145 / C）：以「最近前驱的数字 seq」锚定未编号事件，
  // 再按 (是否未编号, timestamp, 去重后输入下标) 排序。
  // 旧比较器在「一方有 seq、一方无 seq」时退回时间戳，形成
  // A(seq=1,ts=300) > B(无seq,ts=200) > C(seq=2,ts=100) > A 的循环（不满足传递性），
  // 同一组事件换个输入排列就产出不同正文顺序；把未编号事件一律排到队尾又会跨过
  // turn.finished / done 边界，把正文挤进空 prompt 轮。锚定前驱 seq 让未编号事件
  // 留在所在分片位置、且全序键严格确定且传递。
  let lastSeq = 0
  const events = deduped
    .map((r, index) => {
      const sq = pickNumber(r.seq)
      if (sq !== undefined && sq > 0) lastSeq = sq
      return { r, index, anchorSeq: sq !== undefined && sq > 0 ? sq : lastSeq, numbered: sq !== undefined && sq > 0, ts: pickNumber(r.timestamp) }
    })
    .sort((a, b) => {
      if (a.anchorSeq !== b.anchorSeq) return a.anchorSeq - b.anchorSeq
      if (a.numbered !== b.numbered) return a.numbered ? -1 : 1
      if (a.ts !== undefined && b.ts !== undefined) {
        if (a.ts !== b.ts) return a.ts - b.ts
      } else if (a.ts !== undefined) return -1
      else if (b.ts !== undefined) return 1
      return a.index - b.index
    })
    .map((x) => x.r)
  const notEvents = recs.length - deduped.length - duplicateEvents

  const turnQueue = createTurns()
  const turns = turnQueue.turns
  let cur = null          // 当前轮
  let step = null         // 当前 step（未闭合）
  const callSteps = new Map()  // toolCallId → 声明它的 step
  const openCalls = new Map()  // step → 未拿到结果的 callId 集合
  // 自上一个非内容边界（done / tool_use / turn.started / turn.finished）以来产出的 step。
  // 源 done 的 metadata.model/usage 归属这段（一次 invocation 的收尾），不是简单挂「最后一步」
  // ——后者会把晚到的 done 错挂到下一段，或覆盖已归属前一个 done 的 step。
  let segmentSteps = []
  const markSegment = () => { segmentSteps = [] }
  let threadId = null
  let sourceId = null
  let createdAt = null
  let firstUserText = null
  let model = typeof args.model === 'string' && args.model.trim() ? args.model.trim() : null
  // 会话级模型 = 事件里**首个**声明的真实模型（first-wins）；args.model（SQLite preferredModel）
  // 只作兜底。旧实现每见 metadata.model 就覆盖，一轮换一次模型时整会话都记成最后那个。
  let eventModel = null
  let sessionCount = 0
  let unknownKinds = 0
  let unknownTypes = 0
  let unknownInnerTypes = 0
  let badEvents = 0
  let orphanResults = 0
  let duplicateResults = 0
  let duplicateCalls = 0
  let unexpectedTextOrigin = 0
  let pauseStatuses = 0
  let truncatedTurns = 0
  let thinkingChunks = 0
  let missingTurnStart = 0
  let doneWithoutStep = 0
  let missingToolOutputs = 0
  const secrets = []
  const typeCounts = new Map()

  const bump = (key) => typeCounts.set(key, (typeCounts.get(key) || 0) + 1)
  // 内容事件缺 turn.started 前置（分片日志只截到中段 / 首事件丢写）：为其补一个空 prompt 轮
  // 承载内容并计数，不静默丢正文。正常情况下 OfficeAce 恒有 turn.started，此分支只在损坏形态触发。
  const openTurn = (time) => {
    if (!cur) {
      cur = turnQueue.open('', time)
      missingTurnStart++
      step = null
    }
  }
  // 内容块写进 step：先确保有一个可写的 step
  const ensureStep = (time) => {
    openTurn(time)
    if (!step) {
      step = { content: [], toolCalls: [], toolResults: [] }
      if (time !== null && time !== undefined) step.time = time
      if (cur) cur.steps.push(step)
      openCalls.set(step, new Set())
      segmentSteps.push(step)
    } else if (time !== null && time !== undefined && step.time === undefined) {
      step.time = time
    }
    return step
  }
  // 关闭当前 step，下一条内容另起一步（仅在工具调用已闭合时由调用方触发）
  const closeStep = () => {
    if (closed()) step = null
  }
  // 把增量块（text / reasoning）写进当前 step：同类型连续增量拼进同一块，
  // 不同类型（reasoning→text）各占一块但共享同一步；遇到 tool-call 后新块排在调用之后。
  // 全局事件顺序审计（PR #145 / A）：增量按源 seq 逐条即时落盘，绝不按 invocationId 或
  // blockType 延迟缓冲——任何「先缓冲、done 时再 flush」都会把晚到的块挪到后续事件之前，
  // 破坏源 chronology（无标记事件、交错的另一 invocation、done/turn 边界都会被跨过）。
  // 块边界只由相邻的增量类型/invocationId 与显式边界（done / tool_use / turn）决定。
  let preventMerge = false
  const appendDelta = (blockType, text, time) => {
    closeStep()
    const s = ensureStep(time)
    const last = s.content[s.content.length - 1]
    const hasOpenCalls = (openCalls.get(s) || new Set()).size > 0
    if (!hasOpenCalls && !preventMerge && last && last.type === blockType) last.text += text
    else s.content.push({ type: blockType, text })
    preventMerge = false
  }
  // invocationId 可在 payload 或事件信封上；仅用于判定相邻增量是否属于同一块
  const invocationOf = (ev, pl) => {
    if (typeof pl.invocationId === 'string' && pl.invocationId) return pl.invocationId
    if (typeof ev.invocationId === 'string' && ev.invocationId) return ev.invocationId
    return null
  }
  // 非增量边界（done / tool_use / turn 边界）：下一条增量必须另起块，即使 invocationId 相同
  let activeInvocation = null
  const markBoundary = () => { activeInvocation = null; preventMerge = true; markSegment() }
  // 相邻增量 invocationId 不同（含无 id ↔ 有 id）时强制新块；同一 id 连续增量按原序拼接。
  const prepareDelta = (invId) => {
    if (activeInvocation !== invId) markBoundary()
    activeInvocation = invId
  }
  // 该 step 声明过工具调用且已全部收到结果 → 是「工具批次边界」，下一条内容必须另起一步
  // （宿主把 step 投影成 provider 消息时 tool_use 必须排在步内内容末尾，见 ir.mjs 的
  // toolCallsLast：调用之后再放文本会让 tool_use 与 tool_result 落到不相邻的两条消息）。
  // 从未声明调用的 step 持续累积增量，不被拆碎。
  const closed = () => step && step.toolCalls.length > 0 && (openCalls.get(step) || new Set()).size === 0

  for (const [i, ev] of events.entries()) {
    const time = parseTimeMs(ev.timestamp)
    // 疑似 secret 上报（失败要大声）：整份事件文件是单行 JSON，逐行探测定位不到，
    // 改按事件探测——secrets 位置用该事件的 seq（缺序时用数组下标），只含 line+kind。
    const kinds = detectSecretKinds(JSON.stringify(ev))
    if (kinds.length > 0) secrets.push({ line: pickNumber(ev.seq) ?? i + 1, kind: kinds[0] })
    if (typeof ev.threadId === 'string' && ev.threadId && threadId === null) threadId = ev.threadId
    if (createdAt === null && time !== null) createdAt = time

    if (!KNOWN_KINDS.has(ev.kind)) {
      unknownKinds++
      bump('kind:' + ev.kind)
      continue
    }
    const pl = ev.payload
    if (!pl || typeof pl !== 'object') {
      badEvents++
      bump('payload:missing')
      continue
    }

    if (ev.kind === 'turn.started') {
      markBoundary()
      // 上一轮没等到 turn.finished 就来了新轮头（结束事件丢写 / 崩溃截断在轮中）：隐式未完成——
      // 标 aborted 并计 truncatedTurns，与显式 status≠completed（nonCompletedTurns）分开计数。
      if (cur) {
        cur.aborted = true
        truncatedTurns++
      }
      const prompt = typeof pl.content === 'string' ? pl.content : ''
      cur = turnQueue.open(prompt.trim() ? prompt : '', time)
      if (firstUserText === null && prompt.trim()) firstUserText = prompt.trim()
      step = null
      bump('kind:turn.started')
      continue
    }
    if (ev.kind === 'turn.finished') {
      markBoundary()
      // status 非 completed 的轮次是未正常完成的（canceled / aborted 等）：标记为 aborted
      // 并计数，不冒充 completed。
      if (typeof pl.status === 'string' && pl.status !== 'completed') {
        pauseStatuses++
        if (cur) cur.aborted = true
      }
      bump('kind:turn.finished')
      cur = null
      step = null
      continue
    }

    const type = pl.type
    if (typeof type !== 'string' || !KNOWN_PAYLOAD_TYPES.has(type)) {
      unknownTypes++
      bump('type:' + String(type ?? 'missing'))
      continue
    }
    bump('type:' + type)
    const md = pl.metadata && typeof pl.metadata === 'object' ? pl.metadata : null
    // 事件里的真实模型优先于偏好设置（用户后来改过偏好时，偏好不再是本轮实际使用的模型）。
    // 会话级取**首个**声明（first-wins）：后续换模型时逐 step 各自记，不让最后一条覆盖全局。
    const declaredModel = md && typeof md.model === 'string' && md.model ? md.model : null
    if (declaredModel && eventModel === null) eventModel = declaredModel
    const invId = invocationOf(ev, pl)

    if (type === 'text') {
      if (typeof pl.origin === 'string' && pl.origin !== 'stream') unexpectedTextOrigin++
      const text = typeof pl.content === 'string' ? pl.content : ''
      if (!text) continue
      prepareDelta(invId)
      appendDelta('text', text, time)
      continue
    }

    if (type === 'system_info') {
      let inner = null
      try {
        inner = JSON.parse(String(pl.content ?? ''))
      } catch {
        unknownInnerTypes++
        continue
      }
      const it = inner && typeof inner === 'object' ? inner.type : null
      if (it === 'thinking') {
        const text = typeof inner.text === 'string' ? inner.text : ''
        if (!text) continue
        if (inner.mergeStrategy && inner.mergeStrategy !== 'append') {
          // 非 append 的合并策略（replace 等）本机样本没有：按原文追加并计数，等样本再定
          unknownInnerTypes++
        }
        thinkingChunks++
        prepareDelta(invId)
        appendDelta('reasoning', text, time)
        continue
      }
      if (!KNOWN_INNER_TYPES.has(it)) {
        unknownInnerTypes++
        bump('system_info:' + String(it ?? 'missing'))
      }
      continue
    }

    if (type === 'session_init') {
      sessionCount++
      if (typeof pl.sessionId === 'string' && pl.sessionId && sourceId === null) sourceId = pl.sessionId
      continue
    }

    if (type === 'done') {
      // 一次调用的收尾边界：先归属本段 step 的 model/usage，再关闭这段并把 step 置空
      // ——下一条内容必须另起新步，绝不能让后续 done 覆盖已有 step（多 invocation / 交错调用
      // 时「最后一步」口径会把晚到的 done 错挂到下一段或串改上一段的用量与模型）。
      const usage = md ? mapUsage(md.usage) : null
      for (const s of segmentSteps) {
        if (declaredModel) s.model = declaredModel
        if (usage) s.usage = usage
      }
      if (segmentSteps.length === 0) doneWithoutStep++
      // isFinal:false 是同一调用的中途用量结算：归属本段，但不关闭 step（否则一次调用被
      // 拆成两条 assistant 消息）；只有收尾 done 才真正结束本段。
      if (pl.isFinal !== false) {
        markBoundary()
        step = null
      }
      continue
    }

    if (type === 'tool_use') {
      // 工具边界：工具调用声明之前的内容先落盘，之后内容与调用同 step（调用归在步末）
      markBoundary()
      const callId = typeof pl.toolCallId === 'string' && pl.toolCallId ? pl.toolCallId : null
      const name = typeof pl.toolName === 'string' ? pl.toolName : ''
      if (!callId || !name) {
        // 无 id 的调用无法与结果配对（投影出的 assistant 会缺 tool 消息）→ 整块丢弃并计数
        badEvents++
        continue
      }
      if (callSteps.has(callId)) {
        duplicateCalls++
        continue
      }
      closeStep()
      const s = ensureStep(time)
      const block = {
        type: 'tool-call',
        id: callId,
        name,
        arguments: JSON.stringify(pl.toolInput ?? {}),
      }
      s.content.push(block)
      s.toolCalls.push(block)
      callSteps.set(callId, s)
      openCalls.get(s).add(callId)
      continue
    }

    // tool_result
    const callId = typeof pl.toolCallId === 'string' ? pl.toolCallId : null
    const target = callId ? callSteps.get(callId) : null
    if (!callId || !target) {
      // 孤儿结果（没有对应 tool_use）：宿主投影会造出不配对的结果，丢弃并计数
      orphanResults++
      continue
    }
    const pending = openCalls.get(target)
    if (pending && !pending.has(callId)) {
      // 同一调用的第二条结果：DSH 只接受恰好一条，丢弃并计数
      duplicateResults++
      continue
    }
    if (pending) pending.delete(callId)
    const text = typeof pl.content === 'string' ? pl.content
      : pl.content === undefined || pl.content === null ? '' : JSON.stringify(pl.content)
    target.toolResults.push({
      toolCallId: callId,
      ...(time !== null ? { time } : {}),
      content: text ? [{ type: 'text', text }] : [],
      // 失败判定三信号（deja failedCall 同词表）：isError 布尔、error 字段、payload.status
      // ∈ 失败词表（大小写/空白不敏感）。本机样本 tool_result 无 status（全成功），词表兜未来形态。
      isError: pl.isError === true || pl.error !== undefined
        || FAILED_TOOL_STATUS.has(String(pl.status ?? '').trim().toLowerCase()),
    })
  }

  // 日志末尾的隐式未完成（崩溃 / 断电 / 追加中断，没有 turn.finished）：
  // 1) 轮次到日志末尾仍未等到 turn.finished（仍打开）→ 不是正常 completed，标 aborted 并计
  //    truncatedTurns，与显式 status≠completed 的 nonCompletedTurns 分开（用户能区分显式取消和 EOF 截断）。
  // 2) 声明过却始终没收到 tool_result 的调用：宿主 synthesizeSession 会补空结果维持
  //    配对不变量，但绝不能静默伪造——计 missingToolOutputs 上报。
  if (cur) {
    cur.aborted = true
    truncatedTurns++
  }
  for (const pending of openCalls.values()) {
    missingToolOutputs += pending.size
  }

  // 诊断计数总账（PR #145 / D）：所有「被丢弃/不认识」的事件都计入 skipped，失败要大声。
  // notEvents 已含 foreignEvents（信封被拒），不再重复加；unexpectedTextOrigin /
  // doneWithoutStep / missingToolOutputs 是对保留事件的告警而非丢弃，不进 skipped。
  const diagnosticSkipped = badEvents + notEvents + badLines + duplicateEvents
    + unknownKinds + unknownTypes + unknownInnerTypes
    + orphanResults + duplicateResults + duplicateCalls

  // 没有任何轮次（缺 turn.started / 全是不认识的事件）：坏会话隔离，交批量层按会话跳过
  if (turns.length === 0) {
    return skipResult('no OfficeAce conversation content (only telemetry / unknown events)', {
      records: recs.length,
      skipped: diagnosticSkipped,
      unknownEvents: unknownKinds + unknownTypes + unknownInnerTypes,
      unknownKinds,
      unknownTypes,
      unknownInnerTypes,
      badEvents,
      duplicateEvents,
      foreignEvents,
      badLines,
      orphanResults,
      duplicateResults,
      duplicateCalls,
      unexpectedTextOrigin,
      doneWithoutStep,
      secrets,
    })
  }

  alignStepResults(turns)

  const srcId = typeof args.officeaceId === 'string' && args.officeaceId
    ? args.officeaceId
    : threadId || sourceId || null
  const meta = {
    version: SESSION_FORMAT_VERSION,
    id: args.sessionId || mintSessionId(srcId),
    createdAt: parseTime(args.createdAt ?? createdAt ?? (events[0] && events[0].timestamp)),
  }
  if (srcId) meta.sourceId = srcId
  const cwd = typeof args.cwd === 'string' && args.cwd.trim() ? args.cwd.trim() : null
  if (cwd) meta.cwd = cwd

  // 标题：SQLite 线程行的 title（发现层/导入侧经 args.title 传入）钉 session/title；
  // 缺失才回退首条提问（DSH 侧同样会回退，这里显式给列表用）
  const explicit = typeof args.title === 'string' && args.title.trim() ? args.title.trim() : null
  const finalTitle = normalizeTitle(explicit || firstUserText || srcId || '')

  const out = finishSession(turns, args.budget, {
    meta,
    title: explicit ? finalTitle : undefined,
    provider: 'officeace',
    model: eventModel || model || 'officeace',
    skipped: diagnosticSkipped,
    records: recs.length,
    skippedLines: [],
    secrets,
  }, {
    title: finalTitle,
    // 上报口径（copilot-cli 同例）：聚合与保真计数经 import-core.attachConversionDetails 进工具结果
    //（unknownEvents / orphanResults / missingTurnStarts / nonCompletedTurns），逐项细分计数
    //（unknownKinds / unknownTypes / duplicateEvents / badLines 等）只留在转换器返回值，
    // 供测试与诊断，不占工具 schema。
    unknownEvents: unknownKinds + unknownTypes + unknownInnerTypes,
    orphanResults,
    duplicateToolResults: duplicateResults,
    missingTurnStarts: missingTurnStart,
    duplicateEvents,
    foreignEvents,
    badLines,
    unknownKinds,
    unknownTypes,
    unknownInnerTypes,
    duplicateCalls,
    unexpectedTextOrigin,
    nonCompletedTurns: pauseStatuses,
    truncatedTurns,
    missingToolOutputs,
    sessionInitCount: sessionCount,
    thinkingChunks,
    missingTurnStart,
    doneWithoutStep,
  })
  return out
}
