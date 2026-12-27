// lib/convert/today.mjs — Today（Today CN 桌面版）会话缓存 → DSH 会话（纯函数）
//
// 存储：Chromium IndexedDB = `%APPDATA%\Today CN\IndexedDB\http_today-desktop.localhost_0
// .indexeddb.leveldb`（LevelDB 目录）。读取在 `lib/sources/today.mjs`（host 面），本文件只做
// 「已解码的 JS 值 → turns IR」的纯变换；低层解码复用豆包那一套
// （`lib/sources/chromium-indexeddb.mjs`，见该文件头的三层编码）。
//
// ── 数据形状（实测 Today CN 1.24.0 / todayDesktopBuild 2000164，992 条记录）────────────
//
// 正文在 Dexie 库 `today:cache` 的 `canonicalMessages` 表（schema 定义见应用侧
// `.version(n).stores({canonicalMessages:"[scopeKey+conversationId+id], …"})`）。记录键是
// `[scopeKey, conversationId, id]`（id 形如 `msg_aw_<hex>`），值是流式消息的最终快照：
//   { id, conversationId, threadId, cursor, role: 'user'|'assistant'|'system',
//     state: 'completed'|'in_progress', isFinal, originClientMessageId: 'tc:task:<uuid>',
//     originTriggerType?: 'asst_response'|'asst_proactive'|'automation'|'task',
//     createdAt, updatedAt, body: { parts: [...] }, scopeKey, segmentId, segmentOrder }
// 排序用 `segmentOrder`（会话内唯一、与 createdAt 同序，实测 0 违例）；老代次没有该字段时
// 回退 createdAt + id。Dexie v2 索引提到 `sequence`，本代消息不再携带（实测 0/992）。
//
// `body.parts[]` 按 `messageType` 分类（本机出现的全部 9 类）：
//   text         `{text}`                     正文（提问 / 回答）
//   turn         `{text?: string[], toolCallIcon, toolCallStatus,
//                 toolCalls: [{toolCallId, toolName, status}]}`
//                                            agent 工作回合：过程摘要 + 工具调用清单
//   file         `{id, filename, mimeType, size, url, …}`  附件引用
//   system_event `{version, eventType, data:{text,…}}`    运行期系统通知（套餐/模型切换等）
//   linkPreview / tail_bubble / idea_recommendation_card / message_actions / reaction
//                                            UI 装饰（链接预览卡、记忆气泡、灵感卡、动作按钮、表情）
//
// ── 本地缓存的边界（反面契约，与豆包同款取舍）────────────────────────────────────
// * **会话列表与标题在服务端**：本地没有任何标题字段（IndexedDB 与 Local Storage 全量核查过）。
//   会话按 conversationId 从消息缓存重建，标题用首条用户提问兜底（与豆包同口径），
//   并如实报 `titlesMissingFromSource`。
// * **更早的历史不在本地**：`messageSegments` 记录带 `hasMoreOlder`（本机 79 个会话里 76 个
//   有未缓存分段）→ 计 `olderUncachedSegments` 上报，不伪造缺失轮次。
// * **工具参数与结果内容不缓存**：`toolCalls[]` 只有 `{toolCallId, toolName, status}`。
//   为满足宿主「每个调用恰好一条结果、在同一 step 内闭合」的硬不变量，按 status 合成
//   结果占位（error → isError，completed → 空内容，宿主 wire 层归一为 "(no output)"），
//   并计 `missingToolInputs` / `missingToolOutputs`（内部另记 `synthesizedToolResults`）。
//   这些是**源本来就没有**的字段，不是解析丢失。
// * reasoning（思考内容）、token 用量、模型名同样不在本地记录里（源侧即无），不伪造。
// * 附件字节只在服务端（`storagePath` 是服务端相对路径，本机不存在对应文件），
//   因此转成一行占位文本并计 `droppedAttachments`——不伪造附件本体。
//
// 失败要大声（docs/architecture.md D4）：解不开的记录、认不出的 part 类型、缺正文的文本块
// 都计数并随结果携带；一个会话都没有时由调用方抛带原因的错。
import { SESSION_FORMAT_VERSION, finishSession, mintSessionId, parseTimeMs } from './core.mjs'
import { normalizeTitle, skipResult } from './util.mjs'
import { createTurns, dropDuplicateCalls } from './ir.mjs'

/** Dexie 库名（元数据里可核对；识别只按消息形状，不依赖库名——库名随版本可能改）。 */
export const TODAY_CACHE_DB_MARKER = 'today:cache'

/** UI 装饰类 part：无正文语义，跳过并计数（不静默，见 `uiParts`）。 */
const TODAY_UI_PART_TYPES = new Set(['linkPreview', 'tail_bubble', 'idea_recommendation_card', 'message_actions', 'reaction'])

/** 每次解析新建一份计数集，避免跨调用累积。 */
export function createTodayStats() {
  return {
    rawRecords: 0,
    shapeRejected: 0,
    skippedRecords: 0,
    skippedParts: 0,
    emptyTextParts: 0,
    fileParts: 0,
    droppedAttachments: 0,
    systemEventParts: 0,
    uiParts: 0,
    unknownParts: 0,
    unknownMessageTypes: {},
    missingToolIds: 0,
    missingToolNames: 0,
    missingToolStatus: 0,
    missingToolInputs: 0,
    missingToolOutputs: 0,
    synthesizedToolResults: 0,
    emptyUserMessages: 0,
    emptyAssistantMessages: 0,
    inProgressMessages: 0,
    otherRoleMessages: 0,
    duplicateOrder: 0,
    duplicateMessages: 0,
    titlesMissingFromSource: 0,
    olderUncachedSegments: 0,
    emptyConversations: 0,
  }
}

/**
 * 一条解码后的 IndexedDB 值是否长得像 canonicalMessages 消息。
 *
 * 按**值形状**判别（与 chromium-indexeddb 文件头的约定同口径）：对象存储号会随 Dexie
 * schema 迁移漂移，而消息形状是本来源的稳定契约。
 */
export function looksLikeTodayMessage(value) {
  return !!value && typeof value === 'object'
    && typeof value.conversationId === 'string' && value.conversationId !== ''
    && typeof value.role === 'string'
    && Array.isArray(value.body && value.body.parts)
}

/** messageSegments 记录的形状：有 conversationId/id 与分页游标字段，但没有 role/body。 */
function looksLikeTodaySegment(value) {
  return !!value && typeof value === 'object' && !looksLikeTodayMessage(value)
    && typeof value.conversationId === 'string' && typeof value.id === 'string'
    && typeof value.hasMoreOlder === 'boolean' && typeof value.hasMoreNewer === 'boolean'
}

/** text 载荷（string | string[]）→ 非空字符串数组；提不出正文时由调用方计空块。 */
function collectTexts(value) {
  const items = typeof value === 'string' ? [value] : Array.isArray(value) ? value : []
  return items.filter((item) => typeof item === 'string' && item !== '')
}

/** 附件占位行：字节只在服务端（见文件头反面契约），不伪造附件本体。 */
function filePlaceholder(name) {
  return '[Today 附件（服务端文件，本地未缓存字节）：' + name + ']'
}

/**
 * 一条消息的 parts → `{ texts, toolCalls, files }`（纯抽取，不做回合归属）。
 * 工具调用只收带 `toolCallId` 的项；缺 id 无法配对，丢弃但计入 `missingToolIds`。
 */
export function readTodayParts(message, stats) {
  const texts = []
  const toolCalls = []
  const files = []
  const parts = Array.isArray(message.body && message.body.parts) ? message.body.parts : []
  for (const part of parts) {
    if (!part || typeof part !== 'object') {
      stats.skippedParts++
      continue
    }
    const content = part.content && typeof part.content === 'object' ? part.content : null
    switch (part.messageType) {
      case 'text': {
        const got = collectTexts(content && content.text)
        if (got.length > 0) texts.push(...got)
        // text 块提不出正文 = 异常（源里 text 块总该有正文），计入空块
        else stats.emptyTextParts++
        break
      }
      case 'turn': {
        // turn 块的 text 是可选的过程摘要（纯工具调用轮就没有），缺省不算异常
        if (content) texts.push(...collectTexts(content.text))
        const declared = content && Array.isArray(content.toolCalls) ? content.toolCalls : []
        for (const call of declared) {
          if (!call || typeof call !== 'object' || typeof call.toolCallId !== 'string' || !call.toolCallId) {
            stats.missingToolIds++
            continue
          }
          toolCalls.push(call)
        }
        break
      }
      case 'file': {
        stats.fileParts++
        stats.droppedAttachments++
        const name = content && typeof content.filename === 'string' && content.filename ? content.filename : 'unnamed'
        files.push(name)
        break
      }
      case 'system_event': {
        stats.systemEventParts++
        const text = content && content.data && content.data.text
        if (typeof text === 'string' && text) texts.push(text)
        else stats.emptyTextParts++
        break
      }
      default: {
        if (TODAY_UI_PART_TYPES.has(part.messageType)) stats.uiParts++
        else {
          stats.unknownParts++
          const tag = String(part.messageType ?? '<none>')
          stats.unknownMessageTypes[tag] = (stats.unknownMessageTypes[tag] || 0) + 1
        }
        break
      }
    }
  }
  return { texts, toolCalls, files }
}

/** 会话内排序：segmentOrder 优先（源索引），缺失或全等时回退 createdAt + id。 */
export function byTodaySourceOrder(a, b) {
  const oa = typeof a.segmentOrder === 'number' ? a.segmentOrder : null
  const ob = typeof b.segmentOrder === 'number' ? b.segmentOrder : null
  if (oa !== null && ob !== null && oa !== ob) return oa - ob
  const ta = parseTimeMs(a.createdAt) ?? Number.MAX_SAFE_INTEGER
  const tb = parseTimeMs(b.createdAt) ?? Number.MAX_SAFE_INTEGER
  if (ta !== tb) return ta - tb
  return String(a.id || '').localeCompare(String(b.id || ''))
}

/**
 * 一个会话的消息数组（已按源序排好）→ turns IR（`[{ prompt, time, steps }]`）。
 *
 * 回合归属口径（实测 455 个 thread 的形状：`user:text | assistant:…` 为主）：
 * 一条 user 消息开一轮；assistant 消息并入当前轮的新 step（正文 + 工具调用与其合成结果）；
 * `system` 等其它角色的消息把正文并入当前轮的独立 step（不静默丢弃，计 `otherRoleMessages`），
 * 轮尚未打开时用空 prompt 轮承载。
 *
 * 轮的时间取该轮**所有已缓存消息里最早的 `createdAt`**（不是只取开轮那条）：缓存从回答
 * 中间开始时第一轮是孤儿 assistant（空提问），往上翻补回更早的 user 提问后时间只会前移或
 * 不变，不会后移成「比上次末轮还新」而被移动窗口（lib/turn-window.mjs / D29）当成新轮追加。
 */
export function buildTodayTurns(messages, stats) {
  const queue = createTurns()
  const turns = queue.turns
  let cur = null
  // 轮时间一律取该轮已见消息的最早 createdAt；开轮后最先看到的往往是孤儿 assistant，
  // 后续补全的提问/前段若时间更早，只能把轮时间往前拉，绝不往后推。
  const noteTurnTime = (turn, time) => {
    if (time === null) return
    if (turn.time === undefined || time < turn.time) turn.time = time
  }
  for (const message of messages) {
    const { texts, toolCalls, files } = readTodayParts(message, stats)
    const body = [...texts]
    if (files.length > 0) body.push(...files.map(filePlaceholder))
    const irCalls = []
    for (const call of toolCalls) {
      const name = typeof call.toolName === 'string' && call.toolName ? call.toolName : 'unknown_tool'
      if (name === 'unknown_tool') stats.missingToolNames++
      irCalls.push({ id: call.toolCallId, name, arguments: '{}' })
      stats.missingToolInputs++
      stats.missingToolOutputs++
      if (typeof call.status !== 'string') stats.missingToolStatus++
    }
    if (irCalls.length > 0) stats.synthesizedToolResults += irCalls.length
    const time = parseTimeMs(message.createdAt)
    const stepContent = []
    if (body.length > 0) stepContent.push({ type: 'text', text: body.join('\n') })
    for (const c of irCalls) stepContent.push({ type: 'tool-call', id: c.id, name: c.name, arguments: c.arguments })

    if (message.role === 'user') {
      // 用户消息的正文就是提问本身（events 合成的 prompt 侧），不再复制成 assistant step；
      // 异常带工具调用时只让工具块另起 step，正文不重复进日志
      if (body.length === 0 && irCalls.length === 0) {
        stats.emptyUserMessages++
        continue
      }
      cur = queue.open(body.join('\n'), time ?? undefined)
      noteTurnTime(cur, time)
      if (irCalls.length > 0) {
        cur.steps.push({
          content: irCalls.map((c) => ({ type: 'tool-call', id: c.id, name: c.name, arguments: c.arguments })),
          toolCalls: irCalls,
          toolResults: irCalls.map((c) => ({ toolCallId: c.id, content: [] })),
          ...(time !== null ? { time } : {}),
        })
      }
      continue
    }
    if (message.role !== 'assistant') stats.otherRoleMessages++
    if (stepContent.length === 0) {
      // 只有 UI 装饰 / 空正文的消息：计数上报，不开空壳轮（也不为它补一个空 prompt 轮）
      stats.emptyAssistantMessages++
      continue
    }
    if (message.state === 'in_progress') stats.inProgressMessages++
    // 孤儿 assistant / system（会话从回答中段开始缓存）：用空 prompt 轮承载，不静默丢
    if (!cur) cur = queue.open('', time ?? undefined)
    noteTurnTime(cur, time)
    cur.steps.push({
      content: stepContent,
      toolCalls: irCalls,
      toolResults: irCalls.map((c) => ({
        toolCallId: c.id,
        content: [],
        isError: (toolCalls.find((t) => t.toolCallId === c.id) || {}).status === 'error',
      })),
      ...(time !== null ? { time } : {}),
    })
  }
  return turns
}

/**
 * readIndexedDb 的产物 → 会话数组（发现 / 导入 / 预览共用同一次解析）。
 *
 * 一个「会话」= 一个 conversationId；源侧没有本地会话元数据（列表与标题在服务端），
 * 会话的时间与标题都从消息缓存推。没有任何可读内容的会话不进结果并计 `emptyConversations`。
 * @param {{records: Array<object>}} db
 * @returns {{sessions: Array<object>, stats: object}}
 */
export function extractTodaySessions(db) {
  const stats = createTodayStats()
  const records = Array.isArray(db && db.records) ? db.records : []
  const byConversation = new Map()
  const segmentMeta = new Map()
  for (const record of records) {
    const value = record && record.value
    stats.rawRecords++
    if (looksLikeTodayMessage(value)) {
      if (!value.body.parts.length) stats.skippedRecords++
      const list = byConversation.get(value.conversationId) || []
      list.push(value)
      byConversation.set(value.conversationId, list)
      continue
    }
    if (looksLikeTodaySegment(value)) {
      const entry = segmentMeta.get(value.conversationId) || { segments: new Set(), moreOlder: 0 }
      entry.segments.add(value.id)
      if (value.hasMoreOlder === true) entry.moreOlder++
      segmentMeta.set(value.conversationId, entry)
      continue
    }
    stats.shapeRejected++
  }

  const sessions = []
  for (const [conversationId, list] of byConversation) {
    // 同一条消息可能出现在多个 scopeKey 下（多账号缓存共用 conversationId）：按消息 id 去重，
    // 避免提问/回答在转换结果里重复；计数如实上报。
    const seenIds = new Set()
    const deduped = []
    for (const message of list) {
      if (typeof message.id === 'string' && message.id) {
        if (seenIds.has(message.id)) {
          stats.duplicateMessages++
          continue
        }
        seenIds.add(message.id)
      }
      deduped.push(message)
    }
    if (deduped.length !== list.length) list.splice(0, list.length, ...deduped)
    const seenOrder = new Set()
    for (const message of list) {
      if (typeof message.segmentOrder === 'number') {
        if (seenOrder.has(message.segmentOrder)) stats.duplicateOrder++
        seenOrder.add(message.segmentOrder)
      }
    }
    list.sort(byTodaySourceOrder)
    const turnStats = createTodayStats()
    const turns = buildTodayTurns(list, turnStats)
    for (const [key, value] of Object.entries(turnStats)) {
      if (typeof value === 'number') stats[key] += value
      else if (key === 'unknownMessageTypes') Object.assign(stats.unknownMessageTypes, value)
    }
    if (turns.length === 0) {
      stats.emptyConversations++
      continue
    }
    const meta = segmentMeta.get(conversationId)
    if (meta) stats.olderUncachedSegments += meta.moreOlder
    const createdAt = parseTimeMs(list[0] && list[0].createdAt)
    const last = list[list.length - 1] || {}
    const updatedAt = parseTimeMs(last.updatedAt || last.createdAt)
    // 源侧无本地标题：标题一律由首条用户提问兜底（见文件头），计数上报
    stats.titlesMissingFromSource++
    sessions.push({
      id: conversationId,
      title: '',
      createdAt,
      updatedAt: updatedAt !== null ? updatedAt : createdAt,
      messages: list,
      turns,
      stats: turnStats,
      cachedSegments: meta ? meta.segments.size : 0,
      olderUncached: meta ? meta.moreOlder : 0,
    })
  }
  sessions.sort((a, b) => (b.updatedAt ?? b.createdAt ?? 0) - (a.updatedAt ?? a.createdAt ?? 0))
  return { sessions, stats }
}

/** 首条用户消息的提问正文（标题兜底用）；没有用户消息时返回 ''。 */
export function firstTodayUserPrompt(messages) {
  for (const message of Array.isArray(messages) ? messages : []) {
    if (message.role !== 'user') continue
    const stats = createTodayStats()
    const { texts } = readTodayParts(message, stats)
    if (texts.length > 0 && texts.join('').trim()) return texts.join('\n')
  }
  return ''
}

/**
 * 一个 Today 会话（`extractTodaySessions` 的产物之一）→ DSH 会话。
 *
 * 回合已由分组阶段建好；这里只做重复 callId 清洗与收尾合成（`finishSession`）。
 */
export function convertTodaySession(session, args = {}) {
  if (!session || typeof session !== 'object' || !Array.isArray(session.turns) || !Array.isArray(session.messages)) {
    return skipResult('not a Today session (no turns)', { skipped: 1 })
  }
  const sourceId = typeof session.id === 'string' && session.id ? session.id : null
  if (!sourceId) return skipResult('Today session without conversation id', { skipped: 1 })

  const turns = session.turns
  dropDuplicateCalls(turns)
  if (turns.length === 0) {
    return skipResult('Today session has no readable content (' + sourceId + ')', { skipped: 1 })
  }

  const sessionId = args.sessionId || mintSessionId(sourceId)
  const createdAt = session.createdAt ?? session.updatedAt ?? (turns[0].time ?? Date.now())
  const meta = { version: SESSION_FORMAT_VERSION, id: sessionId, createdAt }
  meta.sourceId = sourceId
  if (typeof args.cwd === 'string' && args.cwd) meta.cwd = args.cwd

  const finalTitle = normalizeTitle(firstTodayUserPrompt(session.messages) || turns[0].prompt)
  const st = session.stats || createTodayStats()
  const unknownEvents = (st.unknownParts || 0) + (st.skippedParts || 0)
  return finishSession(turns, args.budget, {
    meta,
    // 源侧没有会话标题（列表在服务端）→ 不发 session/title 钉住，用兜底标题作展示名
    provider: 'today',
    model: null,
    skipped: 0,
    records: session.messages.length,
  }, {
    title: finalTitle,
    movingWindow: true, // 本地缓存是会移动的窗口，见 lib/turn-window.mjs
    ...(st.missingToolInputs > 0 ? { missingToolInputs: st.missingToolInputs } : {}),
    ...(st.missingToolOutputs > 0 ? { missingToolOutputs: st.missingToolOutputs } : {}),
    ...(st.droppedAttachments > 0 ? { droppedAttachments: st.droppedAttachments } : {}),
    ...(unknownEvents > 0 ? { unknownEvents } : {}),
    ...(session.olderUncached > 0 ? { olderUncachedSegments: session.olderUncached } : {}),
  })
}

/**
 * 全部会话 → 逐个转换（导入编排用）。没有可读内容的会话不进结果。
 * @returns {{sessions: Array<object>, items: Array<{session: object, converted: object}>, stats: object}}
 */
export function convertTodayDb(db, args = {}) {
  const { sessions, stats } = extractTodaySessions(db)
  const items = []
  for (const session of sessions) {
    const converted = convertTodaySession(session, args)
    if (converted && converted.skipped === 1) {
      stats.emptyConversations++
      continue
    }
    items.push({ session, converted })
  }
  return { sessions, items, stats }
}
