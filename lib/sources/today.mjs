// lib/sources/today.mjs — Today（Today CN 桌面版）会话库定位、读取与导入编排（host 面）
//
// 库是 Chromium IndexedDB 的 LevelDB **目录**：
//   Windows  %APPDATA%\Today CN\IndexedDB\http_today-desktop.localhost_0.indexeddb.leveldb\
//   macOS    ~/Library/Application Support/Today CN/IndexedDB/…（Linux 同 Electron 默认 appData）
//
// 应用是 Launcher 形态：桌面 `Today.lnk` → `<安装>/TodayCN.exe`（launcher），开始菜单
// `Today.lnk` → `<安装>/versions/<guid>/TodayCN.runtime.exe`（真实运行体）。**userData 与安装
// 代际无关**：数据恒在 Roaming 的 `Today CN`，跨自更新代际稳定，所以定位只看应用名，
// 不碰 versions 目录。
//
// 会话正文在 Dexie 库 `today:cache` 的 `canonicalMessages` 表（低层解码复用
// `chromium-indexeddb.mjs`；消息形状与取舍契约见 `lib/convert/today.mjs` 文件头）。目录名的
// `<origin>_0.indexeddb.leveldb` 由 Chromium origin 派生，本应用主窗口 origin 是
// `http_today-desktop.localhost`（实测），另有辅助窗口库；命名不写死，按 origin 前缀优先、
// 其余 IndexedDB 目录兜底（目录筛选、库查找与 host 适配的共用骨架在
// chromium-indexeddb-dirs.mjs，与豆包共用同一份）。
//
// 失败要大声（docs/architecture.md D4）：解不开的记录逐条计数并由结果携带；一个会话都没有
// 时抛带原因的错，不返回空成功。
import {
  extractTodaySessions, convertTodaySession, firstTodayUserPrompt,
  todayAppendTail, todayIncrementalMessages, todayMessagesCursor, turnsWithTodayCursor,
  todayMessageIdentity, todayMessageOrder,
} from '../convert/today.mjs'
import { mintSessionId } from '../convert/core.mjs'
import {
  importMultiSource, convertSessionItems, previewSessionSet, selectionSet,
  decisionOptions, runDecision,
} from '../import-core.mjs'
import { tailSessionEvents } from '../convert/index.mjs'
import { turnWindowOf, compareTurnWindow } from '../turn-window.mjs'
import { readSessionEvents, archivedSessionIds } from '../host-session.mjs'
import { loadKnownRecord, sessionSelection, multiShortPath } from '../import-state.mjs'
import { createBatchTally, tallyItem } from '../import-batch.mjs'
import { argsFingerprint, listPersistedIds, updateImport } from '../imports.mjs'
import { importDatabases, previewDatabases } from './multi-db.mjs'
import { createHash } from 'node:crypto'
import { readIndexedDb, levelDbFingerprint } from './chromium-indexeddb.mjs'
import {
  CHROMIUM_INDEXEDDB_SUFFIX,
  chromiumIndexedDbHostOf,
  findIndexedDbDatabases,
  indexedDbDirs,
} from './chromium-indexeddb-dirs.mjs'
import { normalizeTitle, isAbsoluteLike, joinForPlatform } from '../convert/util.mjs'

/** Chromium IndexedDB 目录名后缀（共用骨架 lib/sources/chromium-indexeddb-dirs.mjs）。 */
export const TODAY_IDB_SUFFIX = CHROMIUM_INDEXEDDB_SUFFIX

/** 主窗口的 IndexedDB origin 前缀（会话正文所在）。 */
export const TODAY_CHAT_ORIGIN = 'http_today-desktop.localhost'

/** 应用名（userData 目录名；Electron app.name）。 */
export const TODAY_APP_NAME = 'Today CN'

const TODAY_IDB_OPTIONS = {
  suffix: TODAY_IDB_SUFFIX,
  originPrefix: TODAY_CHAT_ORIGIN,
  preferredPrefix: TODAY_CHAT_ORIGIN,
}

/**
 * Today 的用户数据根候选（Electron userData 下直接是 IndexedDB，没有 profile 层）。
 * Windows：`%APPDATA%\Today CN`；macOS / Linux 按 Electron 默认 appData。
 * 兼容：也接受不带 CN 的 `Today`（海外版 / 历史命名），根下若无 IndexedDB 目录自会落空。
 */
export function todayUserDataDirs(home, env = process.env, platform = process.platform) {
  const names = [TODAY_APP_NAME, 'Today']
  if (platform === 'win32') {
    const roaming = env.APPDATA || (home ? joinForPlatform(platform, home, 'AppData', 'Roaming') : null)
    if (!roaming) return []
    return names.map((name) => joinForPlatform(platform, roaming, name))
  }
  if (platform === 'darwin') {
    return home ? names.map((name) => joinForPlatform(platform, home, 'Library', 'Application Support', name)) : []
  }
  // Linux / 其它 POSIX：Electron app.getPath('userData') 走 $XDG_CONFIG_HOME/<appName>，
  // 只认绝对路径；其余与 `~/.config` 兜底并列（兼容环境变量未设置的默认路径）。
  const configHome = isAbsoluteLike(env.XDG_CONFIG_HOME || '') ? env.XDG_CONFIG_HOME : null
  const bases = []
  if (configHome) bases.push(configHome)
  if (home) bases.push(joinForPlatform(platform, home, '.config'))
  return [...new Set(bases)].flatMap((base) => names.map((name) => joinForPlatform(platform, base, name)))
}

/**
 * 在 IndexedDB 目录下枚举候选库目录（按 today-desktop origin 优先）。
 * 结构：`<userData>/IndexedDB/<origin>_0.indexeddb.leveldb/`（无 profile 层）。
 * `originPrefix` 为空时匹配全部 IndexedDB 目录。
 */
export function todayIndexedDbDirs(entries, originPrefix = TODAY_CHAT_ORIGIN) {
  return indexedDbDirs(entries, { ...TODAY_IDB_OPTIONS, originPrefix })
}

/**
 * 从一个目标路径（用户数据根 / IndexedDB 目录 / 具体库目录）解析出库目录。
 * host = { stat, readDir }（与发现层同形）。Today 的 userData 下没有 profile 层，
 * 但为兼容用户手工指到更深/更浅的目录，向下找 IndexedDB 仍留两层余量。
 */
export function findTodayDatabases(host, target) {
  return findIndexedDbDatabases(host, target, TODAY_IDB_OPTIONS)
}

/** 把 ctx.fs 适配成 findTodayDatabases 需要的 host 形状。 */
export function todayHostOf(ctx) {
  return chromiumIndexedDbHostOf(ctx)
}

/** 读一个 Today 库目录 → 中间会话数组（读不到 / 不是这个库 → null）。 */
export function readTodayDb(dir) {
  let db
  try {
    db = readIndexedDb(dir)
  } catch {
    return null
  }
  if (!db || db.rawCount === 0) return null
  const { sessions, stats } = extractTodaySessions(db)
  return { sessions, stats, undecodable: db.undecodable, badFrames: db.badFrames, rawCount: db.rawCount }
}

const NOT_TODAY_DB = '不是 Today 会话库（没有可解码的 IndexedDB 消息记录）: '

function readTodayDbOrThrow(dir) {
  const read = readTodayDb(dir)
  if (!read) throw new Error(NOT_TODAY_DB + dir)
  return read
}

// 读库时丢掉的记录要在结果里点名（失败要大声）：解不开的值与 CRC 校验失败的日志帧
// 原先只在「0 会话」的报错里出现过，有会话时就被静默藏掉。
export function readTodayLossNotes(read) {
  const notes = []
  if (read.undecodable > 0) notes.push(`解不开的 IndexedDB 记录 ${read.undecodable} 条（undecodable）`)
  if (read.badFrames > 0) notes.push(`CRC 校验失败的日志帧 ${read.badFrames} 个（badFrames）`)
  return notes
}

function assertHasSessions(read, dir) {
  if (read.sessions.length > 0) return
  const details = readTodayLossNotes(read)
  const suffix = details.length > 0 ? '，' + details.join('；') : ''
  throw new Error(
    `Today 库里没有可导入的会话正文（会话列表在云端，本地只缓存最近打开过的对话）: ${dir}${suffix}`,
  )
}

/** 会话摘要（发现层用）：与导入口径一致，只列本地有正文的会话。 */
export function readTodaySessionSummaries(dir) {
  const read = readTodayDb(dir)
  if (!read) return null
  return read.sessions.map((session) => ({
    id: session.id,
    // 与转换器同口径：用首条用户提问兜底（缓存从回答中间开始时首轮是空提问）
    title: normalizeTitle(session.title || firstTodayUserPrompt(session.messages) || ''),
    directory: null,
    createdAt: session.createdAt ?? undefined,
    lastActiveAt: session.updatedAt ?? session.createdAt ?? undefined,
  }))
}

export const todayConvertOne = (args, path) => (session) => {
  const converted = convertTodaySession(session, { ...args, sourcePath: path })
  if (converted && converted.meta) {
    converted.todayCursor = {
      messages: todayMessagesCursor(session.messages),
      turns: turnsWithTodayCursor(session.turns),
      contentHash: todayContentHash(session.messages),
    }
  }
  return converted
}

function tailFromLastUser(messages) {
  const at = Array.isArray(messages) ? messages.findLastIndex((m) => m.role === 'user') : -1
  return at < 0 ? (messages || []) : messages.slice(at)
}

/** 把 Today 游标补进共用状态机写出的 registry 子记录（串行读-改-写，绝不整表覆盖）。 */
async function stampTodayCursors(registryDir, basePath, cursors) {
  await updateImport(registryDir, basePath, (current) => {
    if (!current || !current.sessions) return undefined
    for (const [key, cursor] of Object.entries(cursors)) {
      if (current.sessions[key]) current.sessions[key].turnWindow = {
        ...current.sessions[key].turnWindow, ...cursor,
      }
    }
    return current
  })
}

/** 会话全部消息的稳定内容签名（正文 + 身份 + 顺序 + state），判断既有轮是否被原地改写。
 * updatedAt 不进签名：它只表示「何时同步过」，流式快照的每次落盘都会刷新它，而不改变
 * 任何模型可见内容——把它计入会让每次重导都误判「边界轮被改写」，触发无谓的整轮重放。 */
function todayContentHash(messages) {
  const parts = (Array.isArray(messages) ? messages : []).map((m) => {
    const body = Array.isArray(m.body && m.body.parts) ? m.body.parts : []
    return [m.id, m.role, m.scopeKey, m.conversationId, m.segmentOrder, m.createdAt, m.state,
      body.map((p) => [p && p.messageType, p && p.content])]
  })
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex')
}

/**
 * 稳定游标下的游标形记录：记录里 `turnWindow.cursor` 含
 *   { messages: 当前窗口末尾消息身份, contentHash: 上次导入时整窗内容签名,
 *     tailHash: 已续写尾段内容签名, tailCount: 已续写尾段消息数, tailTurns: 已续写尾段轮数,
 *     floorOrder: 会话里已写入内容的最早源顺序（更早的才是「补回的旧轮」）,
 *     turns: 已续写尾段的轮游标 }
 * 没有游标 / 没有 floorOrder 基线的旧记录交回共用状态机按「无基线」保守另铸副本，
 * 绝不默默当成已完整导入。
 */
function todayCursorOf(known) {
  const w = known && known.turnWindow
  return w && w.messages && w.contentHash && typeof w.floorOrder === 'number' ? w : null
}

function cursorEntryMatches(sourceMessages, cursor, fromSeq, baselineEvents) {
  if (!cursor) return false
  const boundary = cursor.messages
  if (!boundary || !boundary.lastId) return false
  const expected = typeof baselineEvents === 'number' ? baselineEvents : cursor.storedEvents
  if (typeof expected !== 'number' || fromSeq !== expected) return false
  const at = sourceMessages.findIndex((m) => todayMessageIdentity(m) === boundary.lastId)
  if (at < 0) {
    // 边界消息被淘汰：只有严格晚于边界顺序的消息才可能是新内容
    const lastOrder = typeof boundary.lastOrder === 'number' ? boundary.lastOrder : null
    if (lastOrder === null) return false
    const newer = sourceMessages.filter((m) => {
      const o = todayMessageOrder(m)
      return o !== null && o > lastOrder
    })
    return newer.length === 0
  }
  // 边界消息仍在源里：比较「边界所在轮及其后」的内容签名，可同时识别
  // 同 id 改写 / in_progress → completed / 轮内新到的 assistant step；
  // 边界前补回更早消息（上翻）只报 olderTurnsSkipped，不触发重放。
  const fromTurnStart = sourceMessages.findLastIndex((m, i) => i <= at && m.role === 'user')
  const tail = sourceMessages.slice(fromTurnStart < 0 ? at : fromTurnStart)
  return todayContentHash(tail) === cursor.tailHash
}

/**
 * 游标续写（`planTodayCursorContinuation`）：返回可直接合并进 `decideMulti` 决策的
 * { results, newSubs, appends }，或在遇到无游标 / DSH 日志与上次落盘基线不符 / 既有轮被改写等
 * 需要交回共用状态机或保守跳过的情况时返回 null。
 * 只写 DSH 日志，写盘与 registry 合并仍走共用的 runDecision / rememberImport。
 *
 * 三种源变化的分派（D13 + D29，append-only 日志一次写过就不能再改）：
 *   • 已导入轮里已有消息的身份消失或内容变化（同 id 改正文 / in_progress→completed）→
 *     **already-imported + changedInPlace:true**，不追加、不替换、不铸副本；
 *   • 已导入轮内新增消息（后到的 assistant step）或末尾新开一轮 → 截出新增部分 **append**，
 *     提问事件按「这段是否自带用户提问」取舍，绝不造空提问轮或把孤儿段计成新轮；
 *   • DSH 侧日志长度与落盘基线不等（用户在 DSH 续聊 / 日志被截短 / 无基线）→ 返回 null
 *     交回共用状态机：另铸副本（continued-in-dsh / baseline-missing）或跳过上报（storedShrunk）。
 */
async function planTodayCursorContinuation(ctx, { knownSubs, sessions, path, args, wanted, persisted, archived }) {
  const results = []
  const newSubs = {}
  const appends = []
  let appended = 0
  let alreadyImported = 0

  for (const session of sessions) {
    if (wanted && !wanted.has(session.id)) continue
    const known = knownSubs[session.id] || null
    const cursor = todayCursorOf(known)
    if (!known || typeof known.dshId !== 'string' || typeof known.turns !== 'number'
      || !persisted.has(known.dshId) || archived.has(known.dshId)) {
      return null // 陈旧记录 → 共用状态机的保守分支
    }
    // 没有新游标的旧记录：只有当共用时间窗口确实检测到新内容时才交回状态机
    // 保守另铸副本；源未变时正常幂等跳过，不制造无谓副本。
    if (!cursor) {
      const w = known.turnWindow
      const converted = todayConvertOne(args, path)(session)
      const current = turnWindowOf(converted)
      if (w && current) {
        const cmp = compareTurnWindow(converted.turns, w)
        if (cmp.newTurns === 0 && cmp.olderTurns === 0 && converted.turns.length === known.turns
          && converted.events.length === known.events) {
          results.push({
            path, status: 'already-imported', sessionId: known.dshId,
            turns: known.turns, messages: 0, toolCalls: 0, skipped: 0, alreadyImported: true,
          })
          continue
        }
      }
      return null
    }
    if (args.replace === true || args.force === true) return null

    const events = await readSessionEvents(ctx, known.dshId)
    if (events === null) return null
    // 续聊 / 截短守卫（D13，与 lib/imports.mjs 增长分支同一条不变量）：游标续写只能镜像
    // 「上次由我们写完的那份日志」。DSH 侧长度与落盘基线不等时，追加会把源的新内容插进
    // 用户自己的对话后面（> 基线），或接在残缺日志尾部造出断轮（< 基线）——两种都交回共用
    // 状态机：> 另铸副本（continued-in-dsh）、< 跳过并上报 storedShrunk、无基线保守副本。
    const baseline = typeof cursor.storedEvents === 'number' ? cursor.storedEvents
      : (typeof known.storedEvents === 'number' ? known.storedEvents : null)
    if (baseline === null || events.length !== baseline) return null
    const olderTurns = todayOlderTurnsSkipped(session.messages, cursor.floorOrder)
    if (cursorEntryMatches(session.messages, cursor, events.length, baseline)) {
      alreadyImported++
      results.push({
        path, status: 'already-imported', sessionId: known.dshId,
        turns: known.turns, messages: 0, toolCalls: 0, skipped: 0, alreadyImported: true,
        ...(olderTurns > 0 ? { olderTurnsSkipped: olderTurns } : {}),
      })
      continue
    }
    // 源窗口有变化 → 先按稳定边界截出「新增尾部」：
    //   边界消息仍在源里 → 尾部从边界之后起算；
    //   边界消息已被淘汰 → 只取严格晚于边界顺序的消息。
    const boundaryPresent = session.messages.some((m) => todayMessageIdentity(m) === cursor.messages.lastId)
    const atBoundary = boundaryPresent
      ? session.messages.findIndex((m) => todayMessageIdentity(m) === cursor.messages.lastId)
      : -1
    // 已导入轮内**已有消息**的内容 / 身份 / 顺序变化（in_progress→completed、同 id 改正文）：
    // append-only 日志改不了已写轮，按 D29「同一轮内的改写仍只能报 changedInPlace」不写盘。
    // 判据取「上次导入时已存在的边界轮」的内容签名：它与 cursor.boundaryTailHash 口径一致，
    // 且只看这批已导入消息，不含轮内后到的新消息，以免把纯新增误判成改写。
    const importedIds = new Set(cursor.turns ? cursor.turns.flatMap((t) => t.ids || []) : [])
    const importedInBoundary = (list) => (Array.isArray(list) ? list : [])
      .filter((m) => importedIds.has(todayMessageIdentity(m)))
    const changedInPlace = atBoundary >= 0 && (
      cursor.turns && cursor.turns.length > 0
        ? todayContentHash(importedInBoundary(tailFromLastUser(session.messages.slice(0, atBoundary + 1))))
          !== (cursor.boundaryTailHash || cursor.contentHash)
        : todayContentHash(tailFromLastUser(session.messages.slice(0, atBoundary + 1)))
          !== (cursor.boundaryTailHash || cursor.contentHash)
    )
    if (changedInPlace) {
      alreadyImported++
      results.push({
        path, status: 'already-imported', sessionId: known.dshId,
        turns: known.turns, messages: 0, toolCalls: 0, skipped: 0, alreadyImported: true,
        changedInPlace: true,
        ...(olderTurns > 0 ? { olderTurnsSkipped: olderTurns } : {}),
      })
      continue
    }
    const { messages: changed, cursor: freshMessagesCursor } = todayIncrementalMessages(
      session.messages,
      boundaryPresent ? cursor.messages : { lastId: null, lastOrder: cursor.messages.lastOrder },
    )
    const tailConverted = todayAppendTail(changed, { args, boundary: null })
    const rawTail = tailSessionEvents(tailConverted, {
      fromTurn: 1, fromSeq: events.length, turnOffset: known.turns,
      dropSessionEvents: true,
    })
    // 尾片从第 1 轮切出，但 protected system head、环境变更声明在首导时已写过，绝不重复追加
    //（宿主 v3→v4 迁移对重复的 system head 会拒载整份日志）。
    // 提问事件（source.kind='user'）的取舍：只保留「自带用户提问的新轮」的提问事件；
    // 尾片开头的孤儿 assistant 段（已导入轮里后到的步骤）没有对应提问，其空提问事件必须
    // 剥掉，否则会话中段会凭空多出一条空 user/message 并虚增轮数。
    const promptTurns = new Set(tailConverted.turns
      .filter((t) => String(t.prompt ?? '').trim() !== '')
      .map((t) => t.time))
    const kept = rawTail.events.filter((ev) => {
      if (ev.type === 'system/message') return false
      if (ev.type === 'user/message' && ev.data && ev.data.source) {
        const kind = ev.data.source.kind
        if (kind === 'plugin') return false
        if (kind === 'user' && !promptTurns.has(ev.time)) return false
      }
      return true
    })
    const tailEvents = kept.map((ev, i) => ({ ...ev, seq: events.length + i }))
    if (tailEvents.length === 0) {
      alreadyImported++
      results.push({
        path, status: 'already-imported', sessionId: known.dshId,
        turns: known.turns, messages: 0, toolCalls: 0, skipped: 0, alreadyImported: true,
        ...(olderTurns > 0 ? { olderTurnsSkipped: olderTurns } : {}),
      })
      continue
    }
    const tail = { events: tailEvents, droppedBoundaryResults: rawTail.droppedBoundaryResults }
    // 游标签名口径与首导 / cursorEntryMatches 完全一致：取「更新后边界所在轮的首条 user 及其后」
    // 的消息签名（cursorEntryMatches 在 sourceMessages 上算的正是这一段）。assistant-only 增量
    // 时该轮开轮 user 在 changed 之前，故从 session.messages 上取，不因截尾而漏掉开轮 user。
    const boundaryAt = session.messages.findIndex((m) => todayMessageIdentity(m) === freshMessagesCursor.lastId)
    const boundarySignature = boundaryAt >= 0
      ? todayContentHash(tailFromLastUser(session.messages.slice(0, boundaryAt + 1)))
      : todayContentHash(tailFromLastUser(changed))
    const storedEvents = events.length + tail.events.length
    const newCursor = {
      ...cursor,
      messages: freshMessagesCursor,
      contentHash: todayContentHash(session.messages),
      tailHash: boundarySignature,
      boundaryTailHash: boundarySignature,
      importedImprints: importedInBoundary(session.messages).map((m) => todayContentHash([m])).join('|'),
      // 落盘基线必须跟着游标走：它陈旧时 cursorEntryMatches 的 fromSeq === expected 恒不成立，
      // 每次重扫都要整读整库 + 整读日志（慢路径），且补回旧轮的 olderTurnsSkipped 不再上报。
      storedEvents,
      tailCount: changed.length,
      tailTurns: appendedTurnsOf(tailConverted),
      turns: turnsWithTodayCursor(tailConverted.turns),
    }
    // 新增轮数只数带用户提问的轮：assistant-only 尾部并入已写入的轮，不另起新轮。
    const appendedTurns = newCursor.tailTurns
    newSubs[session.id] = {
      ...known,
      turns: known.turns + appendedTurns,
      // 与共用状态机 decideItem 同口径：events 是转换口径的累计事件数（首导全量 + 本次尾），
      // storedEvents 是实测 DSH 日志长度；此前误填 tailConverted.events.length 会让回退到共用
      // 状态机时因事件数不等误判 changedInPlace。
      events: known.events + tail.events.length,
      storedEvents,
      turnWindow: {
        ...known.turnWindow,
        // newCursor 由 `{ ...cursor }` 派生，而 cursor 就是上一份 turnWindow——必须先展开、
        // 再覆盖窗口件（last / count / storedEvents），否则它们被游标里的陈旧值原样盖回
        // （此前 `last` 恒停在首导值，回退共用状态机时 compareTurnWindow 会误判新轮）。
        ...newCursor,
        last: Math.max(known.turnWindow.last, ...tailConverted.turns.map((t) => t.time ?? -Infinity).filter(Number.isFinite)),
        // count = DSH 会话里已写入的轮数（共用状态机续写时按它接编轮号，lib/imports.mjs:624）：
        // 无提问的孤儿段并入既有轮，故只按带提问的轮数递增，不虚增也不漏计。
        count: (typeof known.turnWindow.count === 'number' ? known.turnWindow.count : known.turns) + appendedTurns,
        storedEvents,
      },
    }
    appends.push({ targetId: known.dshId, events: tail.events })
    appended++
    results.push({
      path, status: 'appended', sessionId: known.dshId,
      turns: known.turns + appendedTurns,
      messages: tailConverted.messages, toolCalls: tailConverted.toolCalls,
      skipped: 0, alreadyImported: false,
      appendedTurns, appendedEvents: tail.events.length,
      ...(olderTurns > 0 ? { olderTurnsSkipped: olderTurns } : {}),
      ...(tail.droppedBoundaryResults > 0 ? { droppedBoundaryResults: tail.droppedBoundaryResults } : {}),
    })
  }
  return { results, newSubs, appends, appended, alreadyImported, skipped: results.length }
}

/** 尾片里真正开了新轮的轮数：孤儿 assistant 段（无提问）并入既有轮，不计新轮。 */
function appendedTurnsOf(tailConverted) {
  const turns = Array.isArray(tailConverted && tailConverted.turns) ? tailConverted.turns : []
  return turns.filter((t) => String(t.prompt ?? '').trim() !== '').length
}

/** 会话消息里最小的源顺序（无有效顺序 → null）；首导时即已导入内容的下界。 */
function todayFloorOrder(messages) {
  let floor = null
  for (const m of Array.isArray(messages) ? messages : []) {
    const o = todayMessageOrder(m)
    if (o === null || !Number.isFinite(o)) continue
    if (floor === null || o < floor) floor = o
  }
  return floor
}

/**
 * 整窗落盘（首导 / 整份替换）后的游标：与 importTodayDb 首导的 pendingCursors 同口径，
 * 两处共用一份才不会漂。tailHash / boundaryTailHash 都取「末轮首条 user 及其后」的签名
 * （cursorEntryMatches 比对的正是这一段）。
 */
function todayFullCursor(session, converted, storedEvents) {
  const messages = session.messages
  return {
    conversationId: session.conversationId,
    messages: todayMessagesCursor(messages),
    contentHash: todayContentHash(messages),
    floorOrder: todayFloorOrder(messages),
    tailHash: todayContentHash(tailFromLastUser(messages)),
    boundaryTailHash: todayContentHash(tailFromLastUser(messages)),
    importedImprints: messages.map((m) => todayContentHash([m])).join('|'),
    olderImportedTurns: 0,
    tailCount: messages.length,
    tailTurns: turnsWithTodayCursor(converted.turns).length,
    turns: turnsWithTodayCursor(converted.turns),
    storedEvents,
  }
}

/**
 * 稳定边界之前、**从未导入过**的旧轮数（append-only 日志插不进去，只上报）。
 *
 * 口径与共用状态机（lib/turn-window.mjs / D29）一致：早于「会话里已写入内容的最早顺序」
 * 的轮才算补回——已导入过的旧轮留在会话里，不是被跳过的内容，不能重复上报。
 */
function todayOlderTurnsSkipped(messages, floorOrder) {
  if (typeof floorOrder !== 'number') return 0
  // 旧轮数直接按「该段消息里 user 消息数（无 user 时按孤儿 assistant 段数）」算，
  // 与 buildTodayTurns 的开轮口径一致。
  const countTurns = (list) => {
    let n = 0
    let hasUser = false
    for (const m of list) {
      if (m.role === 'user') { n++; hasUser = true }
      else if (m.role === 'assistant' && !hasUser) { n++; hasUser = true }
    }
    return n
  }
  const older = (Array.isArray(messages) ? messages : []).filter((m) => {
    const o = todayMessageOrder(m)
    return o !== null && o < floorOrder
  })
  return countTurns(older)
}

// 目标目录（用户数据根 / IndexedDB / 库目录）→ 库目录 target；一个都没找到时退回目标自身，
// 由读取层按路径大声报错（与豆包同口径）。
async function resolveTodayTargets(ctx, dirTarget) {
  const dirs = await findTodayDatabases(todayHostOf(ctx), dirTarget.displayPath || ctx.fs.processPath(dirTarget))
  return dirs.length > 0 ? Promise.all(dirs.map((dir) => ctx.fs.resolve(dir))) : [dirTarget]
}

/** 导入 Today 目录：定位库目录后逐库导入（多个库逐库汇总且共用幂等键）。 */
export async function importTodayDirectory(ctx, dirTarget, args, options = {}) {
  const targets = await resolveTodayTargets(ctx, dirTarget)
  if (targets.length === 1) return importTodayDb(ctx, targets[0], args, options)
  return importDatabases(ctx, targets, (db, opts) => importTodayDb(ctx, db, args, opts), options)
}

// 单个库目录：每个会话独立落盘（一库多会话，恒批量形态）。
async function importTodayDb(ctx, dirTarget, args, { registryDir, persisted, fingerprintKeys = [] } = {}) {
  const basePath = dirTarget.displayPath || ctx.fs.processPath(dirTarget)
  const selection = sessionSelection(args)
  const wanted = selectionSet(selection)
  const fingerprint = argsFingerprint(args, fingerprintKeys)
  const stat = await ctx.fs.stat(dirTarget)
  const walSig = todayFingerprint(basePath)
  const allPersisted = persisted || await listPersistedIds(ctx)
  // multiShortPath 吃的是 { known, persisted, archivedIds, ... }（lib/import-state.mjs:121）：
  // 此前把记录本体 spread 进去，known 恒 undefined → 函数第一行即 return null，Today 的
  // 「源未变」短路径从未生效过（每次重扫都整读整库 + 整读每条 DSH 日志）。
  const { known, archivedIds } = await loadKnownRecord(ctx, basePath, {
    registryDir, persisted: allPersisted, kind: 'multi', subTable: 'sessions',
  })
  const skip = multiShortPath({
    known, persisted: allPersisted, archivedIds,
    subTable: 'sessions', path: basePath, args, fingerprint, stat, walSig, selection,
  })
  if (skip) return skip
  const read = readTodayDbOrThrow(basePath)
  assertHasSessions(read, basePath)
  const cursorPlan = await planTodayCursorContinuation(ctx, {
    knownSubs: known && known.sessions ? known.sessions : {},
    sessions: read.sessions,
    path: basePath,
    args, wanted, persisted: allPersisted, archived: archivedSessionIds(ctx),
  })
  if (cursorPlan) {
    const parentRecord = {
      ...known,
      kind: 'multi',
      sessions: { ...(known && known.sessions ? known.sessions : {}), ...cursorPlan.newSubs },
      budget: args.budget,
      sizeBytes: stat && typeof stat.size === 'number' ? stat.size : undefined,
      mtimeMs: stat && typeof stat.mtimeMs === 'number' ? stat.mtimeMs : undefined,
      version: stat && typeof stat.version === 'string' ? stat.version : undefined,
      walSig: todayFingerprint(basePath),
      args: fingerprint,
      importedAt: Date.now(),
    }
    const decision = {
      __action: 'multi',
      __creates: [], __replaces: [],
      __appends: cursorPlan.appends,
      __record: parentRecord,
      results: cursorPlan.results,
      total: read.sessions.length,
      ...createBatchTally(),
    }
    for (const r of cursorPlan.results) tallyItem(decision, r)
    // 游标与 DSH append 必须同一次落盘：parentRecord 已含 cursorPlan.newSubs，
    // runDecision 在所有 append 成功后才经 rememberImport 写回。此前在 runDecision
    // 之前先 updateImport 写游标，append 失败会把游标推到未落盘的内容之后，
    // 下次重导误判 already-imported 而永久跳过增量。
    const result = await runDecision(ctx, decision, registryDir, basePath, allPersisted, decisionOptions(args))
    for (const reason of readTodayLossNotes(read)) {
      result.skipped++
      result.results.push({ path: basePath, status: 'skipped', reason })
    }
    return result
  }
  const pendingCursors = new Map()
  const convertedByKey = new Map()
  const result = await importMultiSource(ctx, dirTarget, args, {
    registryDir,
    persisted: allPersisted,
    fingerprintKeys,
    selection,
    importFormat: 'today',
    contentSignature: todayFingerprint,
    load: async (path) => {
      const current = readTodayDbOrThrow(path)
      assertHasSessions(current, path)
      const converted = await convertSessionItems(ctx, current.sessions, {
        path,
        args,
        wanted: selectionSet(selection),
        sourceLabel: 'Today',
        convertOne: todayConvertOne(args, path),
      })
      for (const session of current.sessions) {
        if (wanted && !wanted.has(session.id)) continue
        const item = converted.items.find((it) => it.key === session.id)
        if (!item) continue
        convertedByKey.set(session.id, item.converted)
        // storedEvents 在这里还拿不到（要等落盘后实测），先占 0 位，下面按 converted 事件数回填。
        pendingCursors.set(session.id, todayFullCursor(session, item.converted, 0))
      }
      // 读库丢掉的记录（解不开的 / 坏帧）随结果点名（跳过条目，reason 写明计数）
      for (const reason of readTodayLossNotes(current)) {
        converted.preSkipped.push({ path, status: 'skipped', reason })
      }
      return converted
    },
  })
  if (result.imported > 0 || result.replaced > 0 || result.appended > 0 || result.reimported > 0) {
    const cursors = {}
    for (const [key, cursor] of pendingCursors) {
      const converted = convertedByKey.get(key)
      const dshId = mintSessionId(cursor.conversationId)
      const found = result.results.find((r) => r.sessionId && (r.sessionId === dshId || r.sessionId.startsWith(dshId + '-')))
      if (found && (found.status === 'imported' || found.status === 'appended' || found.status === 'replaced')) {
        cursors[key] = { ...cursor, dshId: found.sessionId, storedEvents: converted ? converted.events.length : 0 }
      }
    }
    if (Object.keys(cursors).length > 0) await stampTodayCursors(registryDir, basePath, cursors)
  }
  return result
}

export async function previewTodayDirectory(ctx, dirTarget, args) {
  const targets = await resolveTodayTargets(ctx, dirTarget)
  if (targets.length === 1) return previewTodayDb(ctx, targets[0], args)
  return previewDatabases(ctx, targets, (db) => previewTodayDb(ctx, db, args))
}

async function previewTodayDb(ctx, dirTarget, args) {
  const path = dirTarget.displayPath || ctx.fs.processPath(dirTarget)
  const read = readTodayDbOrThrow(path)
  assertHasSessions(read, path)
  const results = previewSessionSet(read.sessions, {
    path,
    args,
    wanted: selectionSet(sessionSelection(args)),
    sourceLabel: 'Today',
    convertOne: todayConvertOne(args, path),
  })
  for (const reason of readTodayLossNotes(read)) {
    results.push({ path, skipped: 1, skipReason: reason })
  }
  return { total: read.sessions.length, results }
}

/** 库指纹（导入层用）：逐 LevelDB 文件 name + size + mtime。 */
export function todayFingerprint(dir) {
  return levelDbFingerprint(dir)
}
