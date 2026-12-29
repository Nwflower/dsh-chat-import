// lib/convert/autoclaw.mjs — AutoClaw（zwork 桌面端）neutral-session 会话 → DSH 会话（纯函数）
//
// 存储（host 面 lib/sources/autoclaw.mjs 从 runtime.sqlite 抽成下述中间 JSON 再调本函数，
// 因此本函数保持纯函数：零 IO、零宿主依赖、可单测）。AutoClaw 的会话正文落在
// neutral_session_entries 一张表，每行 payload 是 {schemaVersion:'neutral-session-entry-v2',
// producer, data}，按 (session_id, session_seq) 线性成链（parent_entry_id = 上一条，实测无分叉）。
// entry_type ∈ request / attachment / reasoning / assistant / resource / tool_call / tool_result /
// compaction / answer（SQLite CHECK 约束固定这九种）。一次 run = 一次用户提问（accept_order
// 排序、request 是该 run 首条、parent_entry_id 为空的根），run 内的 assistant 逐条 = agent 循环的
// 一步。中间会话 JSON 形状（reader 产出，按 session_seq 升序）：
// {
//   id, title, cwd, createdAt,
//   runs:   [{ runId, status }],            // run 终态 → 轮是否被中断
//   entries:[ { seq, entryId, runId, type, time, data } ]   // data = payload.data（坏载荷为 null）
// }
// 时间：reader 把 committed_at（RFC3339）折算成毫秒放 time，缺省 null（合成层沿用前一时钟）。
//
// 冗余还原（本机 runtime.sqlite 实测：2 会话 / 1189 条 / 0 坏载荷，见审计报告）——这是本源的
// 核心，逐条照搬会把同一步内容复制多份：
//   * assistant.data.content 是这一步的完整消息（reasoning 块 + text 块），data.toolCalls[] 是这一步
//     声明的调用。实测 198/198 条独立 reasoning 记录正文**逐字内嵌**在紧随 assistant 的 content
//     reasoning 块（0 条孤立），329/329 条 tool_call 与某 assistant 的 toolCalls 声明 id+input 深相等
//     （0 条未声明、0 条不同），3/3 条 answer 正文等于同 run 最后一条 assistant 的 text。
//   → 独立 reasoning / tool_call / answer 都是 assistant 的**物化投影**，但折叠必须**逐条
//     一对一确认**所属 assistant 真正含同文且对应槽位尚未被别的投影消费：reasoning 文本在该
//     assistant 的 reasoning 块里、tool_call id+name+arguments 与该 assistant 的 toolCalls 一致、
//     answer 文本等于该 run 最后一条 assistant 的 text）：确认一致才折叠不重发并计入
//     collapsedProjections（折叠条数）与 collapsedProjectionChars（折叠正文总字符）；确认不了
//     （中断轮 assistant 行未落盘、assistant 只有 reasoning 而 answer 是唯一正文、同一串/调用
//     出现多条投影）就按 reasoning 步骤 / 真实 tool_call / 正文 text 保留，绝不把多条独立记录
//     折进一个槽位、也不把丢失伪装成正常折叠计数。
//   * resource（host_context / revision / prelude_snapshot / prelude_note）是宿主注入上下文（系统提示 /
//     日期 / 协作模式回执），既非提问也非回复，DSH 自注入环境变更声明 → 跳过并计入 droppedInjected。
//   * attachment 是用户上传的文件引用（payload 只有 name/mediaType/byteLength + sourcePath/workspacePath，
//     **无内联字节**，实测 mediaType 为 zip/bat/txt 而非 image）。源端把它内联进 effectivePrompt。
//     → 提问正文取 data.text（人类原话），附件引用还原成一行文本追加进提问、计入 droppedAttachments；
//     绝不虚构文件内容/字节。
//   * tool_result 是工具输出**唯一**载体（assistant 不带结果），content 为字符串，status ∈
//     success/error，error{code,message,retryable}；按 toolCallId 挂回声明它的 step，isError 取
//     status==='error'。挂不到已声明调用的结果计 orphanResults。
//   * compaction：源用 firstKeptEntryId 标记保留窗口起点（本机样本未触发，schema 由应用代码证实）。
//     默认发射 DSH 原生压缩检查点（此前的轮 log-only、摘要进检查点、日志保全量）；只有边界没有
//     摘要正文时不猜、不静默，计 compactionSummaryMissing；fullHistory:true 时不发检查点。
// 未知 entry_type / 坏 payload（解析失败）→ unknownEvents 计数并跳过（失败要大声，不静默吞）。
//
// 标题：work_sessions.title（用户可见标题）优先，空则回退首条提问文本（normalizeTitle）。provider
// = 'autoclaw'；model 取首个 assistant 的 data.model.model。

import {
  SESSION_FORMAT_VERSION,
  finishSession,
  mintSessionId,
  parseTime,
} from './core.mjs'
import { isAbsoluteLike, joinForPlatform as joinFor, normalizeTitle, skipResult } from './util.mjs'
import { alignStepResults, createTurns } from './ir.mjs'

// ── 路径解析（纯函数；发现层 defaultRoots 与 lib/sources/autoclaw.mjs 共用同一份）──────
// 库文件名与目录段（应用代码可证）：<userData>/accounts/<账户 key>/runtime/runtime.sqlite，
// 旧布局回退 <userData>/runtime/runtime.sqlite。userData 目录名按发行通道派生
// （bootstrap 的 `<product>[-<channel>]`，海外版再加 `oversea-` 段）：
// AutoClaw（本地/开发构建）/ AutoClaw-official / AutoClaw-oversea-official 三个并列——同产品
// 不同发行，格式相同（对齐 qoder 一并覆盖 intl 与 CN 的做法）。
// 应用自己的 userData 覆盖变量 ZWORK_USER_DATA 存在（见 deja 侧 AutoClawRoots 的取证）：
// 非空且为绝对路径时替换整个通道列表为单一 userData 根，因此默认发现也照此口径；
// 不设该变量时按下列三通道默认根。显式 path 指到任意库/目录仍可覆盖（导入枚举与发现
// 共用 listAutoclawDbPaths）。

export const AUTOCLAW_DB_NAME = 'runtime.sqlite'
/** 库所在目录（账户数据根下固定叫 runtime）。 */
export const AUTOCLAW_RUNTIME_DIR = 'runtime'
/** 账户目录容器（userData 下固定叫 accounts）。 */
export const AUTOCLAW_ACCOUNTS_DIR = 'accounts'
/** 三个发行通道的 userData 目录名（并列默认根）。 */
export const AUTOCLAW_CHANNEL_DIRS = ['AutoClaw', 'AutoClaw-official', 'AutoClaw-oversea-official']

/**
 * AutoClaw 的 Electron userData 候选目录（按**目标**平台拼，测试跨平台可断言）：
 * win32 → %APPDATA%/<channel>（缺 APPDATA 返回 []）；darwin → ~/Library/Application Support/…；
 * linux → ($XDG_CONFIG_HOME || ~/.config)/…（Linux 发行未实测，按 Electron 惯例给出）。
 */
export function autoclawUserDataDirs(home, env = process.env, platform = process.platform) {
  const override = typeof env.ZWORK_USER_DATA === 'string' ? env.ZWORK_USER_DATA.trim() : ''
  if (override && isAbsoluteLike(override)) return [override]
  let appData
  if (platform === 'win32') {
    appData = env.APPDATA
  } else if (platform === 'darwin') {
    appData = joinFor(platform, String(home), 'Library', 'Application Support')
  } else {
    const xdg = env.XDG_CONFIG_HOME
    appData = xdg && isAbsoluteLike(xdg) ? xdg : joinFor(platform, String(home), '.config')
  }
  if (!appData) return []
  return AUTOCLAW_CHANNEL_DIRS.map((dir) => joinFor(platform, String(appData), dir))
}

// DSH content 块：text / reasoning（AutoClaw 的 reasoning 块正文键是 text，非 thinking）。
function mapBlock(block) {
  if (!block || typeof block !== 'object') return null
  if (block.type === 'text' && typeof block.text === 'string') return { type: 'text', text: block.text }
  if (block.type === 'reasoning' && typeof block.text === 'string') return { type: 'reasoning', text: block.text }
  return null
}

// assistant / answer 的 usage → DSH TokenUsage 形状（源键 input/output/cacheRead/cacheWrite）。
// 字段守卫交给 events.mjs 的 sanitizeUsage，这里只做原名映射。
function stepUsage(usage) {
  if (!usage || typeof usage !== 'object') return undefined
  const u = { inputTokens: usage.input, outputTokens: usage.output }
  if (Number.isFinite(usage.cacheRead)) u.cacheReadTokens = usage.cacheRead
  if (Number.isFinite(usage.cacheWrite)) u.cacheWriteTokens = usage.cacheWrite
  return u
}

// 工具声明 → tool-call 块：arguments 序列化为标准 JSON 字符串；id/name 缺失给稳定兜底
//（同一会话重复转换结果一致）。
function toolCallBlock(call, n) {
  const id = typeof call.id === 'string' && call.id ? call.id : 'autoclaw-' + n
  return {
    id,
    name: typeof call.name === 'string' && call.name ? call.name : 'unknown',
    arguments: typeof call.input === 'string' ? call.input : JSON.stringify(call.input ?? {}),
  }
}

// 附件引用 → 一行文本（源端把文件清单内联进 effectivePrompt；这里还原引用本身，不读盘取字节）。
// payload 无内联字节，即便 mediaType 是 image/* 也无法落成宿主附件 → 一律降级为文本引用。
function attachmentLine(att) {
  const name = typeof att.name === 'string' && att.name ? att.name : 'file'
  const mime = typeof att.mediaType === 'string' ? att.mediaType : 'application/octet-stream'
  const bytes = Number.isFinite(att.byteLength) ? ', ' + att.byteLength + ' bytes' : ''
  const where = typeof att.workspacePath === 'string' && att.workspacePath
    ? att.workspacePath
    : (typeof att.sourcePath === 'string' ? att.sourcePath : '')
  return '[附件] ' + name + ' (' + mime + bytes + ')' + (where ? ': ' + where : '')
}

// run 终态是否表示「未跑完」→ 轮标 aborted（如实反映，与 codex turn_aborted 同口径）。
// 词表来自应用 runtime.sqlite 的 work_runs.status CHECK 约束（dev/schema-key.txt 实测）：
//   'queued', 'running', 'waiting_approval', 'completed', 'failed', 'interrupted',
//   'stopping', 'stopped', 'cancelled', 'merged'
// 只有 'completed' 与 'merged' 是正常收尾；'error' 不在 CHECK 词表内（tool_result.status 才
// 用 error），保留仅为防御性兼容。
const ABORTED_RUN_STATUSES = new Set(['queued', 'running', 'waiting_approval', 'failed', 'interrupted', 'stopping', 'stopped', 'cancelled', 'error'])
function runAborted(status) {
  return ABORTED_RUN_STATUSES.has(String(status || ''))
}

export function convertAutoclawJson(raw, args = {}) {
  let session
  try {
    session = JSON.parse(raw)
  } catch {
    return skipResult('不是 AutoClaw 会话（JSON 无法解析）', { skipped: 1 })
  }
  if (!session || typeof session !== 'object' || !Array.isArray(session.entries)) {
    return skipResult('不是 AutoClaw 会话（没有 entries 数组）', { skipped: 1 })
  }

  // runId → 终态（轮是否被中断）。
  const runStatus = new Map()
  for (const r of Array.isArray(session.runs) ? session.runs : []) {
    if (r && typeof r.runId === 'string') runStatus.set(r.runId, r.status)
  }

  const turnQueue = createTurns()
  const turns = turnQueue.turns
  // 已标 log-only 的轮数（多次压缩只走新增的轮）
  let shadowedTurns = 0
  let cur = null
  let curRunId = null
  // toolCallId → 声明它的 step：tool_result 晚于声明到达，挂回声明 step
  const callSteps = new Map()
  // 保留下来的投影调用若因 id 撞车改名，tool_result 仍按源 callId 找到这里并改挂新 id
  const callAlias = new Map()
  const usedCallIds = new Set()
  // entryId → 所属轮下标：compaction 的 firstKeptEntryId 用它定位保留窗口起点
  const turnOfEntry = new Map()
  // 待定 reasoning 记录：紧随其后的 assistant 才决定折不折（真正包含才折，否则保留）
  let pendingReasoning = []
  // 最近一条 assistant 步骤：后续的 tool_call / answer 投影与它逐条比对内容
  let lastAssistant = null

  let model = null
  let firstPrompt = null
  let firstTime = null
  let collapsedProjections = 0
  let collapsedProjectionChars = 0
  let droppedInjected = 0
  let droppedAttachments = 0
  let orphanResults = 0
  let droppedToolResultBlocks = 0
  let unknownEvents = 0
  let compactionSummaryMissing = 0
  let callSeq = 0

  const fold = (text) => {
    collapsedProjections++
    collapsedProjectionChars += typeof text === 'string' ? text.length : 0
  }
  const timeOf = (e) => (Number.isFinite(e.time) ? e.time : null)
  const noteEntry = (e) => {
    if (cur && typeof e.entryId === 'string' && e.entryId) turnOfEntry.set(e.entryId, turns.length - 1)
  }
  // 开新轮 / 落压缩边界前结算上一轮的 run 终态（run 被停 / 失败 → 该轮如实标 aborted）。
  const settleCurRun = () => {
    if (cur && curRunId && runAborted(runStatus.get(curRunId))) cur.aborted = true
  }
  // 压缩边界：把 [shadowedTurns, stop) 的轮标 log-only。stop = firstKeptEntryId 命中的轮下标
  //（保留窗口起点之后的轮不遮蔽）；缺字段 / 命中不了 → 遮蔽到当前末尾（源上下文全量折成摘要）。
  const markShadowed = (keptIdx) => {
    const stop = keptIdx === undefined ? turns.length : Math.max(shadowedTurns, keptIdx)
    for (let i = shadowedTurns; i < stop; i++) turns[i].shadowed = true
    shadowedTurns = stop
  }
  // fullHistory 兜底：确保有一个可挂摘要正文的当前步（不产生独立消息，搭 assistant content）。
  const ensureStep = () => {
    if (!cur) cur = turnQueue.open('', undefined)
    if (cur.steps.length > 0) return cur.steps[cur.steps.length - 1]
    const step = { content: [], toolCalls: [], toolResults: [] }
    cur.steps.push(step)
    return step
  }
  const newStep = (time) => {
    const step = { content: [], toolCalls: [], toolResults: [] }
    if (time !== null && time !== undefined) step.time = time
    return step
  }
  const ensureTurn = (time, runId) => {
    if (!cur) {
      cur = turnQueue.flush() || turnQueue.open('', time === null ? undefined : time)
      if (typeof runId === 'string') curRunId = runId
    }
  }
  // 未被 assistant 确认包含的 reasoning 投影：保留为独立 reasoning 步骤（不丢内容、不虚报折叠）。
  const emitKeptReasoning = (items) => {
    if (items.length === 0) return
    ensureTurn(items[0].time, items[0].runId)
    const step = newStep(items[0].time)
    for (const r of items) step.content.push({ type: 'reasoning', text: r.text })
    cur.steps.push(step)
  }
  const flushPendingReasoning = () => {
    if (pendingReasoning.length === 0) return
    const items = pendingReasoning
    pendingReasoning = []
    emitKeptReasoning(items)
  }

  for (const e of session.entries) {
    if (!e || typeof e !== 'object') { unknownEvents++; continue }
    const type = typeof e.type === 'string' ? e.type : null
    const time = timeOf(e)
    if (time !== null && firstTime === null) firstTime = time
    // 坏载荷（reader 解析 payload 失败留 data:null）或缺 type：计入 unknownEvents，跳过，不静默
    const d = e.data && typeof e.data === 'object' ? e.data : null
    if (type === null || d === null) { unknownEvents++; continue }
    // 非 reasoning / assistant 的记录到达 = 前一批待定 reasoning 等不到能确认它的 assistant
    // → 保留为独立 reasoning 步骤（绝不静默丢内容）。
    if (type !== 'reasoning' && type !== 'assistant') flushPendingReasoning()

    if (type === 'request') {
      // 新 run 首条 = 新轮。提问正文取 data.text（人类原话）；effectivePrompt 是宿主把附件清单
      // 内联后的增强串，不直接取（附件由本 run 的 attachment 记录还原，避免绝对路径重复）。
      settleCurRun()
      const text = typeof d.text === 'string' ? d.text : ''
      cur = turnQueue.open(text, time === null ? undefined : time)
      curRunId = typeof e.runId === 'string' ? e.runId : null
      lastAssistant = null
      noteEntry(e)
      if (text.trim() && firstPrompt === null) firstPrompt = text.trim()
      continue
    }

    if (type === 'attachment') {
      // 无内联字节的文件引用：追加进当前轮提问（源端同样内联进 effectivePrompt），并计入
      // droppedAttachments。没有当前轮（异常形状）→ 计入 unknownEvents。
      const att = d.attachment && typeof d.attachment === 'object' ? d.attachment : null
      if (!cur || !att) { unknownEvents++; continue }
      const line = attachmentLine(att)
      cur.prompt = cur.prompt ? cur.prompt + '\n' + line : line
      droppedAttachments++
      noteEntry(e)
      continue
    }

    if (type === 'resource') {
      // 宿主注入上下文（host_context / revision / prelude_*）：不是对话消息 → 跳过并计数。
      droppedInjected++
      noteEntry(e)
      continue
    }

    if (type === 'reasoning') {
      // 独立 reasoning 记录是紧随 assistant 的 reasoning 块投影：先挂起，等 assistant 到达时
      // 逐条比对——只有 assistant 的 content 真正含同文才折叠；否则保留为独立 reasoning
      // 步骤（中断轮 assistant 行未落盘时内容不丢，也不虚报 collapsedProjections）。
      pendingReasoning.push({ text: typeof d.text === 'string' ? d.text : '', time, runId: e.runId })
      noteEntry(e)
      continue
    }

    if (type === 'tool_call') {
      // 独立 tool_call 记录是对某条 assistant 声明调用的物化投影：与最近一条 assistant 声明的
      // 调用逐字段比对（id + name + 序列化 arguments），一致才折叠；否则保留为真实调用，后续
      // tool_result 仍能配对（中断轮 assistant 行未落盘时命令与输出不丢、不虚报折叠/孤儿）。
      const rawId = typeof d.toolCallId === 'string' && d.toolCallId ? d.toolCallId : null
      let block
      if (rawId) {
        block = toolCallBlock({ id: rawId, name: d.toolName, input: d.input }, 0)
      } else {
        callSeq++
        block = toolCallBlock({ id: undefined, name: d.toolName, input: d.input }, callSeq)
      }
      const declared = lastAssistant ? lastAssistant.calls.get(block.id) : null
      // 一对一消费：一条 assistant 声明的调用最多被一条 tool_call 投影折叠，重复投影不得共用槽位
      if (rawId && declared && !declared.consumed && declared.name === block.name && declared.arguments === block.arguments) {
        declared.consumed = true
        fold(null)
        noteEntry(e)
        continue
      }
      ensureTurn(time, e.runId)
      // 同 id 但内容不同（或 id 缺失）：保留但避免与已声明调用撞 id（DSH 折叠器对同 callId
      // 二次 start 会硬异常）。
      let emitId = block.id
      if (usedCallIds.has(emitId)) {
        let n = 2
        while (usedCallIds.has(block.id + '-projection-' + n)) n++
        emitId = block.id + '-projection-' + n
      }
      const kept = { ...block, id: emitId }
      let step = lastAssistant && cur.steps.includes(lastAssistant.step) ? lastAssistant.step : null
      if (!step && cur.steps.length > 0) step = cur.steps[cur.steps.length - 1]
      if (!step) {
        step = newStep(time)
        cur.steps.push(step)
      }
      step.content.push({ type: 'tool-call', ...kept })
      step.toolCalls.push(kept)
      usedCallIds.add(emitId)
      if (rawId) {
        callSteps.set(rawId, step)
        if (emitId !== rawId) {
          callAlias.set(rawId, emitId)
          callSteps.set(emitId, step)
        }
      } else {
        callSteps.set(emitId, step)
      }
      noteEntry(e)
      continue
    }

    if (type === 'answer') {
      // run 的最终答复 = 同 run 最后一条 assistant 的正文投影：确认该 assistant 的 text 真正
      // 含同文且该正文槽位尚未被别的 answer 投影消费才折叠；否则把正文补回（assistant 只有
      // reasoning 时 answer 才是唯一正文；同一答复出现多条 answer 时只折首条、其余保留）。
      const text = typeof d.text === 'string' ? d.text : ''
      if (lastAssistant && !lastAssistant.answerConsumed && lastAssistant.texts.includes(text)) {
        lastAssistant.answerConsumed = true
        fold(text)
        noteEntry(e)
        continue
      }
      if (text) {
        ensureTurn(time, e.runId)
        let step = lastAssistant && cur.steps.includes(lastAssistant.step) ? lastAssistant.step : null
        if (!step && cur.steps.length > 0) step = cur.steps[cur.steps.length - 1]
        if (!step) {
          step = newStep(time)
          cur.steps.push(step)
        }
        step.content.push({ type: 'text', text })
      }
      noteEntry(e)
      continue
    }

    if (type === 'compaction') {
      noteEntry(e)
      const summary = typeof d.summary === 'string' ? d.summary.trim() : ''
      if (args.fullHistory === true) {
        // 全量导入：不发检查点；有摘要正文时作为该步前置 reasoning 块保留（不丢正文）。
        if (summary) ensureStep().content.unshift({ type: 'reasoning', text: summary })
        else compactionSummaryMissing++
        continue
      }
      if (!summary) {
        // 只有边界没有正文：无法构造合法检查点（宿主要求摘要非空）。不猜、不静默 → 计数。
        compactionSummaryMissing++
        continue
      }
      const keptIdx = typeof d.firstKeptEntryId === 'string' && d.firstKeptEntryId
        ? turnOfEntry.get(d.firstKeptEntryId)
        : undefined
      settleCurRun()
      markShadowed(keptIdx)
      cur = null
      lastAssistant = null
      curRunId = typeof e.runId === 'string' ? e.runId : null
      turnQueue.setCompaction({
        summary,
        provider: 'autoclaw',
        model: model || undefined,
        ...(time !== null ? { time } : {}),
      })
      continue
    }

    if (type === 'assistant') {
      // 边界后 / 异常起手的 assistant：用检查点轮兜住（有 pending），否则空 prompt 轮兜底。
      ensureTurn(time, e.runId)
      const step = newStep(time)
      const usage = stepUsage(d.usage)
      if (usage) step.usage = usage
      const m = d.model && typeof d.model === 'object' ? d.model.model : undefined
      if (typeof m === 'string' && m) {
        step.model = m
        if (!model) model = m
      }
      // 正文来源：content（字符串或块数组）；没有可用正文块时回退 data.text（部分记录只写
      // data.text 或 content 里全是不支持的块，此前会产出空步骤）。content 已含同文时不重复追加。
      let rawBlocks
      if (typeof d.content === 'string') rawBlocks = [{ type: 'text', text: d.content }]
      else if (Array.isArray(d.content)) rawBlocks = d.content
      else rawBlocks = []
      const reasoningTexts = []
      // 只把实际落进 step.content 的正文块计入 textTexts：data.text 可能是与 content
      // 块重复的整段答复串，不能提前入表（会让 answer 折叠时对着不存在的正文槽位误折）。
      const textTexts = []
      for (const block of rawBlocks) {
        const mapped = mapBlock(block)
        if (mapped) {
          step.content.push(mapped)
          if (mapped.type === 'reasoning') reasoningTexts.push(mapped.text)
          else if (mapped.type === 'text') textTexts.push(mapped.text)
        } else if (block && block.type !== 'tool-call') droppedToolResultBlocks++
      }
      if (textTexts.length === 0 && typeof d.text === 'string' && d.text) {
        step.content.push({ type: 'text', text: d.text })
        textTexts.push(d.text)
      }
      // 待定 reasoning 投影逐条与 assistant 的 reasoning 块一对一比对：每个 reasoning 块最多
      // 被一条投影消费，真正包含才折叠，否则保留（绝不把多条投影折进同一块、也不丢内容）。
      if (pendingReasoning.length > 0) {
        const pending = pendingReasoning
        pendingReasoning = []
        const unmatched = []
        for (const r of pending) {
          const idx = reasoningTexts.indexOf(r.text)
          if (idx !== -1) {
            reasoningTexts.splice(idx, 1)
            fold(r.text)
          } else unmatched.push(r)
        }
        emitKeptReasoning(unmatched)
      }
      const calls = new Map()
      for (const call of Array.isArray(d.toolCalls) ? d.toolCalls : []) {
        if (!call || typeof call !== 'object') { unknownEvents++; continue }
        callSeq++
        const block = toolCallBlock(call, callSeq)
        step.content.push({ type: 'tool-call', ...block })
        step.toolCalls.push(block)
        usedCallIds.add(block.id)
        callSteps.set(block.id, step)
        calls.set(block.id, { name: block.name, arguments: block.arguments, consumed: false })
      }
      cur.steps.push(step)
      lastAssistant = { step, texts: textTexts, calls, answerConsumed: false }
      noteEntry(e)
      continue
    }

    if (type === 'tool_result') {
      const callId = typeof d.toolCallId === 'string' ? d.toolCallId : null
      const step = callId ? callSteps.get(callId) : null
      if (!step) {
        // 结果找不到声明它的调用：不挂最近一步（会投影出无 call 的孤儿 tool 消息被 API 拒收）。
        orphanResults++
        continue
      }
      const inner = []
      if (typeof d.content === 'string') {
        if (d.content) inner.push({ type: 'text', text: d.content })
      } else if (Array.isArray(d.content)) {
        for (const block of d.content) {
          const mapped = mapBlock(block)
          if (mapped) inner.push(mapped)
          else droppedToolResultBlocks++
        }
      }
      const resultCallId = callId && callAlias.has(callId) ? callAlias.get(callId) : callId
      step.toolResults.push({
        toolCallId: resultCallId,
        ...(time !== null ? { time } : {}),
        content: inner,
        isError: d.status === 'error' || Boolean(d.error && typeof d.error === 'object'),
      })
      noteEntry(e)
      continue
    }

    // 九种之外的 entry_type（CHECK 约束下不应出现，防御性计数）
    unknownEvents++
  }

  // 末轮还没等到 assistant 的 reasoning 投影：保留为 reasoning 步骤（中断轮不丢思考内容）
  flushPendingReasoning()
  // 末轮按所属 run 的终态标 aborted（run 未跑完 → 该轮被中断，如实反映）。
  settleCurRun()
  // 待落检查点没等到新轮（会话正好停在压缩点）：空 prompt 轮兜住，否则边界无处发射
  turnQueue.flush()

  const sourceId = typeof session.id === 'string' && session.id ? session.id : null
  const sessionId = args.sessionId || mintSessionId(sourceId)
  const meta = {
    version: SESSION_FORMAT_VERSION,
    id: sessionId,
    createdAt: parseTime(session.createdAt ?? firstTime),
  }
  if (sourceId) meta.sourceId = sourceId
  if (typeof session.cwd === 'string' && session.cwd) meta.cwd = session.cwd

  const explicit = typeof session.title === 'string' ? session.title.trim() : ''
  const finalTitle = normalizeTitle(explicit || firstPrompt || '')

  if (turns.length === 0) {
    return skipResult('0 轮（没有用户提问与回复）: ' + (sourceId || 'unknown'), {
      skipped: 1, records: session.entries.length,
      collapsedProjections, collapsedProjectionChars, droppedInjected, droppedAttachments,
      orphanResults, unknownEvents,
    })
  }

  alignStepResults(turns)
  return finishSession(turns, args.budget, {
    meta,
    title: explicit ? finalTitle : undefined,
    provider: 'autoclaw',
    model: model || undefined,
    skipped: 0,
    records: session.entries.length,
  }, {
    title: finalTitle,
    collapsedProjections,
    collapsedProjectionChars,
    droppedInjected,
    droppedAttachments,
    orphanResults,
    droppedToolResultBlocks,
    unknownEvents,
    ...(compactionSummaryMissing > 0 ? { compactionSummaryMissing: true } : {}),
  })
}
