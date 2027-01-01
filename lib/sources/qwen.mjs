// lib/sources/qwen.mjs — 千问办公（Qwen Work CN）二代 SQLite 会话库读取与导入编排
//
// Qwen Work 2.9.x 把会话从一代 ~/.qwenworkcn/projects/<slug>/<session-uuid>.jsonl
// 迁移进 %APPDATA%/QwenWork(CN)/data/agents.db（SQLite，WAL 模式下 -wal/-shm 边车承载
// 未 checkpoint 的新写入；node:sqlite readOnly 打开即可读）。一代 JSONL 保留只读兼容，
// 由 lib/discovery/claude.mjs 的 scanQwen 与默认单会话编排消费，本文件只管二代库。
//
// 三表结构（字段名来自本机 2.9.1-26122201 实扫，不抄任何正文值）：
//   chats(id, name, project_id, created_at, updated_at, archived_at, worktree_path,
//         additional_directories, output_directory, source, chat_type, ext, deleted_at, …)
//   sub_chats(id, name, chat_id, session_id, mode, messages, created_at, updated_at, …)
//   messages(id, message_id, chat_id, sub_chat_id, sequence, role, parts, metadata,
//            searchable_text, created_at, updated_at)
//     —— parts 是 JSON 文本数组（AI SDK v5 UIMessage part 词汇，见 convert/qwen.mjs），
//        metadata 是 JSON 对象文本（assistant 带 modelId / providerName / status），
//        created_at 是 Unix 秒。
// 会话 id 用 chats.id（UI 侧稳定 id）；sub_chats.session_id 是运行期 SDK 会话 uuid，
// 与一代 JSONL 文件名同口径，三代同一会话的_uuid 在升级时由 data_import_records 记录
// （runtime_session 映射）——发现层对两代同 id 会话去重，见 lib/discovery/claude.mjs。
// 读取器只读打开、按表/列存在性自适应，签名不符返回 null（与 hermes / zcode 同款）。

import { homedir } from 'node:os'
import { closeSync, fstatSync, openSync, readSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { convertQwenChatJson, convertQwenJsonl } from '../convert/index.mjs'
import { MAX_IMAGE_FILE_BYTES } from '../convert/qwen.mjs'
import { isAbsoluteLike, joinForPlatform } from '../convert/util.mjs'
import { hasTable, columnsOf, readOptionalDb } from './sqlite.mjs'
import { sessionSelection } from '../import-state.mjs'
import {
  importDirectory, importMultiSource, convertSessionItems, previewDirectory, previewSessionSet, selectionSet,
} from '../import-core.mjs'

/** 二代默认库路径（QwenWorkCN 与 intl QwenWork 并列）：Windows 用 %APPDATA%，macOS 用
 *  ~/Library/Application Support（固定，不接受任何环境变量改址），其余平台用
 *  $XDG_CONFIG_HOME 或 ~/.config。
 *  QWENWORK_APPDATA 是**该 XDG 分支**的整根覆盖（测试/隔离数据根用，命名与 deja 侧
 *  DEJA_QWENWORK_APPDATA 同口径）：只认绝对路径，空值/相对路径忽略；win32 与 darwin 上
 *  都不求值（不得劫持真实 APPDATA 根，也不给 macOS 开出第二条根）。APPDATA 只在 win32
 *  分支求值——Wine / 兼容层的 Linux 环境里带着 APPDATA 也不会把默认根挪走，否则发现层会
 *  去不存在的根下找库、静默列不出任何会话。 */
export function qwenDefaultDbPaths(home = homedir(), env = process.env, platform = process.platform) {
  const appData = platform === 'win32'
    ? (env.APPDATA || joinForPlatform(platform, home, 'AppData', 'Roaming'))
    : platform === 'darwin'
      ? joinForPlatform(platform, home, 'Library', 'Application Support')
      : (isAbsoluteLike(env.QWENWORK_APPDATA || '')
        ? env.QWENWORK_APPDATA
        : (env.XDG_CONFIG_HOME || joinForPlatform(platform, home, '.config')))
  return [
    joinForPlatform(platform, appData, 'QwenWorkCN', 'data', 'agents.db'),
    joinForPlatform(platform, appData, 'QwenWork', 'data', 'agents.db'),
  ]
}

/**
 * 二代库路径判定（.db 文件或 qwen://<id> 伪路径）：io 分派、批量判定与会话级作用域判定
 * 共用这一条。一代转写是 .jsonl（每文件一个会话），不是一库多会话。
 */
export function qwenIsDbPath(p) {
  const s = String(p || '')
  if (s.startsWith('qwen://')) return true
  return /\.db$/i.test(s)
}

/** 库签名：有 chats + messages 两张表且有 parts / role 列才是千问二代库。 */
function isQwenDb(db) {
  return hasTable(db, 'chats') && hasTable(db, 'messages')
    && columnsOf(db, 'messages').has('parts') && columnsOf(db, 'messages').has('role')
}

/** 毫秒时间：Unix 秒（或毫秒）→ ms；其它原样交给 parseTimeMs。 */
function epochMs(v) {
  return typeof v === 'number' && Number.isFinite(v) ? (v < 1e11 ? v * 1000 : v) : v
}

function parseJson(v) {
  if (typeof v !== 'string' || !v) return null
  try { return JSON.parse(v) } catch { return null }
}

/**
 * 二代库 → 轻量摘要（发现层用；不读 messages.parts 正文）。
 * 只列确有可导入消息的会话（chats 里可能有无消息的空壳；计数与 readQwenDb 严格同口径，
 * 只数 user/assistant 行——否则「只有系统行」的幽灵会话会进面板并吞掉其一代转写），
 * deleted_at / archived_at 非空跳过。
 * createdAt / lastActiveAt 取 chats 行秒级时间放大为毫秒。
 * runtimeIds 是该 chat 全部 sub_chats.session_id（运行期 SDK 会话 uuid）——发现层用它们
 * 过滤一代里已升级进库的同一段对话（一代文件名就是该 uuid）。一个 chat 可含多个 sub_chat，
 * 所以是清单而不是单个值（只留最后一个会让其余一代转写照旧重复列出）。
 */
export function readQwenDbSummaries(dbPath) {
  return readOptionalDb(dbPath, isQwenDb, (db) => {
    const chatsCols = columnsOf(db, 'chats')
    const subCols = hasTable(db, 'sub_chats') ? columnsOf(db, 'sub_chats') : new Set()
    const select = (cols) => 'SELECT ' + cols.join(', ') + ' FROM chats'
    const rows = db.prepare(select([
      'id', 'name',
      chatsCols.has('created_at') ? 'created_at' : 'NULL AS created_at',
      chatsCols.has('updated_at') ? 'updated_at' : 'NULL AS updated_at',
      chatsCols.has('worktree_path') ? 'worktree_path' : 'NULL AS worktree_path',
      chatsCols.has('deleted_at') ? 'deleted_at' : 'NULL AS deleted_at',
      chatsCols.has('archived_at') ? 'archived_at' : 'NULL AS archived_at',
    ])).all()
    // 计数口径与 readQwenDb 的角色过滤严格一致：只数 user/assistant 行。用 COUNT(*)（全
    // 角色）会把「只有 system/tool 等不可导入行」的 chat 列进面板——摘要还是代际去重的
    // covered 集来源，这类幽灵会话的 sub_chats.session_id 会吞掉真实存在的一代同名转写，
    // 净效果「面板列一条导 0 轮的、真身一代反被隐藏」。role 列存在性由 isQwenDb 签名保证。
    const msgCount = db.prepare("SELECT chat_id, COUNT(*) AS n FROM messages WHERE role IN ('user', 'assistant') GROUP BY chat_id")
    const counts = new Map(msgCount.all().map((r) => [r.chat_id, r.n]))
    const runtime = new Map()
    if (subCols.has('chat_id') && subCols.has('session_id')) {
      for (const r of db.prepare('SELECT chat_id, session_id FROM sub_chats ORDER BY created_at, id').all()) {
        if (typeof r.session_id !== 'string' || !r.session_id) continue
        const list = runtime.get(r.chat_id) || []
        if (!list.includes(r.session_id)) list.push(r.session_id)
        runtime.set(r.chat_id, list)
      }
    }
    return rows
      .filter((r) => r.deleted_at === null && r.archived_at === null && (counts.get(r.id) ?? 0) > 0)
      .map((r) => ({
        id: r.id,
        runtimeIds: runtime.get(r.id) || [],
        title: r.name || '',
        directory: r.worktree_path || null,
        createdAt: epochMs(r.created_at),
        lastActiveAt: epochMs(r.updated_at ?? r.created_at),
      }))
  })
}

/** 库文件是否是千问二代库（缺失 / 打不开 / 非 SQLite / schema 不符 → false）。 */
export function isQwenDbFile(dbPath) {
  return readOptionalDb(dbPath, isQwenDb) === true
}

/**
 * 二代库 → 中间会话 JSON 数组（与 convertQwenChatJson 契约对齐）。
 * 消息先按 sub_chat 分组（子会话顺序 = created_at, id），组内按 (sequence, created_at, id)
 * 升序——多个 sub_chat 的 sequence 可能各自从 0 重数，只按 sequence 排会交错。
 * metadata.modelId 作为消息级模型；parts 非 JSON 数组的行跳过并按会话计数
 * （unparsableParts 随会话 JSON 交给转换器，再透出到公开结果，不静默吞畸形）。
 */
export function readQwenDb(dbPath) {
  return readOptionalDb(dbPath, isQwenDb, (db) => {
    const chatsCols = columnsOf(db, 'chats')
    const subCols = hasTable(db, 'sub_chats') ? columnsOf(db, 'sub_chats') : new Set()
    const chats = db.prepare('SELECT * FROM chats').all()
    const subStmt = subCols.has('chat_id') && subCols.has('session_id')
      ? db.prepare('SELECT * FROM sub_chats WHERE chat_id = ? ORDER BY created_at, id')
      : null
    const msgStmt = db.prepare('SELECT * FROM messages WHERE chat_id = ? ORDER BY sequence, created_at, id')
    const out = []
    for (const c of chats) {
      if (chatsCols.has('deleted_at') && c.deleted_at !== null) continue
      if (chatsCols.has('archived_at') && c.archived_at !== null) continue
      const msgs = msgStmt.all(c.id).filter((m) => m.role === 'user' || m.role === 'assistant')
      if (msgs.length === 0) continue
      const sub = subStmt ? subStmt.all(c.id) : []
      const sessionId = sub.length > 0 && typeof sub[0].session_id === 'string' ? sub[0].session_id : c.id
      const subOrder = new Map(sub.map((s, i) => [s.id, i]))
      const orderOf = (m) => (subOrder.has(m.sub_chat_id) ? subOrder.get(m.sub_chat_id) : Number.MAX_SAFE_INTEGER)
      const ordered = [...msgs].sort((a, b) => {
        const oa = orderOf(a)
        const ob = orderOf(b)
        if (oa !== ob) return oa - ob
        const sa = a.sequence ?? 0
        const sb = b.sequence ?? 0
        if (sa !== sb) return sa - sb
        return (a.created_at ?? 0) - (b.created_at ?? 0)
      })
      const messages = []
      let unparsableParts = 0
      for (const m of ordered) {
        const parts = parseJson(m.parts)
        if (!Array.isArray(parts)) { unparsableParts++; continue }
        const meta = parseJson(m.metadata)
        messages.push({
          id: m.id,
          role: m.role,
          createdAt: epochMs(m.created_at),
          model: meta && typeof meta.modelId === 'string' && meta.modelId ? meta.modelId : undefined,
          parts,
        })
      }
      // 会话级模型：取最后一条 assistant 的 modelId（若消息级都缺，留空由 provider 兜底）
      const sessionModel = subCols.has('model_level') && sub.length > 0 && typeof sub[0].model_level === 'string'
        ? sub[0].model_level : undefined
      out.push({
        id: c.id,
        runtimeSessionId: sessionId,
        title: c.name || '',
        cwd: chatsCols.has('worktree_path') ? (c.worktree_path || undefined) : undefined,
        createdAt: epochMs(c.created_at),
        updatedAt: epochMs(c.updated_at),
        model: sessionModel,
        ...(unparsableParts > 0 ? { unparsableParts } : {}),
        messages,
      })
    }
    return out
  })
}

/** 是否为 data-image part 引用的本地文件（只读读字节，交给转换器注入）。 */
export function qwenImageResolver(_dbPath) {
  const cache = new Map()
  return (p) => {
    if (cache.has(p)) return cache.get(p)
    let bytes = null
    let fd
    try {
      // 先 stat 再看大小：路径来自源数据，超限文件不读进内存。stat 与实际打开之间可能
      // 被替换成大文件（TOCTOU），因此打开后对 fd 再 fstat，并以 <= 上限的字节数有界读，
      // 读满上限仍未 EOF 就判超限、不分配更大缓冲。
      const st = statSync(p)
      if (!st.isFile() || st.size <= 0 || st.size > MAX_IMAGE_FILE_BYTES) return null
      fd = openSync(p, 'r')
      const fst = fstatSync(fd)
      if (!fst.isFile() || fst.size <= 0 || fst.size > MAX_IMAGE_FILE_BYTES) return null
      const cap = Math.min(Math.max(Number(fst.size), 0), MAX_IMAGE_FILE_BYTES)
      const buf = Buffer.allocUnsafe(cap)
      let got = 0
      while (got < cap) {
        const n = readSync(fd, buf, got, cap - got, got)
        if (n <= 0) break
        got += n
      }
      // 文件在 fstat 后长大：多读一个字节探测是否还有内容（不超过上限即可判定超限）
      if (got === cap && got < MAX_IMAGE_FILE_BYTES) {
        const extra = Buffer.allocUnsafe(1)
        const n = readSync(fd, extra, 0, 1, got)
        if (n > 0) return null
      }
      if (got > 0 && got <= MAX_IMAGE_FILE_BYTES) bytes = buf.subarray(0, got)
    } catch {
      bytes = null
    } finally {
      if (fd !== undefined) { try { closeSync(fd) } catch {} }
    }
    // 未命中的路径记住 null，避免同一图片重复探测
    if (bytes === null && cache.size > 64) cache.clear()
    cache.set(p, bytes)
    return bytes
  }
}

/** 一代 JSONL 目录批量的参数派生：文件名 stem 作 fileStem（与 spec 的文件分支同口径）。 */
function qwenJsonlDeriveArgs(ctx) {
  return (target) => {
    const p = target.displayPath || ctx.fs.processPath(target)
    const base = String(p).split(/[\\/]/).pop() || ''
    return { fileStem: base.replace(/\.jsonl$/i, '') }
  }
}

/**
 * qwen:// 伪路径解析：两个默认库（QwenWorkCN / intl QwenWork）并列，按会话 id 定位
 * 真正含该会话的库；两库同名 id 时按默认库顺序取首个命中，不静默把 intl 会话路由到 CN。
 * 显式 .db 路径不受影响；缺失/非千问库跳过，都不可用时回退默认首库，由调用方大声报错。
 */
export function qwenResolvePseudoDb(id, dbPaths = qwenDefaultDbPaths()) {
  for (const dbPath of dbPaths) {
    // 用轻量摘要判存在性（只查元数据、不解析 parts 正文）：与 readQwenDb 的
    // 「有 user/assistant 行且非删除/归档」同口径（见 ca47d20 的角色计数对齐），
    // 命中后 load() 再按选中库 readQwenDb 全读——避免为选库把每个库整份解析两遍。
    const sessions = readQwenDbSummaries(dbPath)
    if (sessions && sessions.some((s) => s.id === id)) return dbPath
  }
  return dbPaths[0] || null
}

function qwenTarget(ctx, target, args, dbPaths) {
  const rawPath = typeof args.path === 'string' ? args.path : ''
  const isPseudo = rawPath.startsWith('qwen://')
  const path = isPseudo ? rawPath : (target.displayPath || ctx.fs.processPath(target))
  const qwenId = typeof args.qwenId === 'string' && args.qwenId
    ? args.qwenId
    : isPseudo ? rawPath.slice('qwen://'.length) : undefined
  const readPath = isPseudo ? qwenResolvePseudoDb(qwenId, dbPaths) : path
  return { path, qwenId, readPath }
}

function qwenConvertOne(args, path, imageResolver) {
  return (s) => convertQwenChatJson(JSON.stringify(s), {
    ...args, sourcePath: path, imageResolver,
  })
}

/** 二代单库导入：一库多会话恒批量，支持 qwen://<id> 伪路径与 sessionIds 过滤。 */
export async function importQwenDbFile(ctx, target, args, { registryDir, persisted, fingerprintKeys = [], dbPaths } = {}) {
  const { path, qwenId, readPath } = qwenTarget(ctx, target, args, dbPaths)
  const selection = qwenId ? [qwenId] : sessionSelection(args)
  return importMultiSource(ctx, target, args, {
    sourcePath: path, registryDir, persisted, fingerprintKeys, sqlite: true, selection, importFormat: 'qwen',
    load: async () => {
      const sessions = readQwenDb(readPath)
      if (sessions === null) throw new Error('qwen db 不可用（非 agents.db 或缺少 chats/messages 表）: ' + readPath)
      const converted = await convertSessionItems(ctx, sessions, {
        path, args, wanted: selectionSet(selection), sourceLabel: 'Qwen Work',
        convertOne: qwenConvertOne(args, path, qwenImageResolver(readPath)),
      })
      if (qwenId && !sessions.some((s) => s.id === qwenId)) {
        converted.preSkipped.unshift({ path, status: 'skipped', reason: 'qwen 会话不存在: ' + qwenId })
      }
      return converted
    },
  })
}

/** 二代目录导入：目录里有 agents.db 时它就是该目录的权威库（读不出来要大声报错，不能
 *  悄悄退到一代 JSONL、把「库坏了」说成「0 个会话」）；只有根本没有 agents.db 时才回退
 *  一代 JSONL 目录批量（~/.qwenworkcn/projects 布局如旧）。 */
export async function importQwenDbDirectory(ctx, dirTarget, args, options = {}) {
  const dirPath = dirTarget.displayPath || ctx.fs.processPath(dirTarget)
  const dbPath = join(dirPath, 'agents.db')
  const dbTarget = await ctx.fs.resolve(dbPath)
  const info = await ctx.fs.stat(dbTarget)
  if (info && info.type === 'file') {
    if (!isQwenDbFile(dbPath)) throw new Error('qwen db 不可用（非 agents.db 或缺少 chats/messages 表）: ' + dbPath)
    return importQwenDbFile(ctx, dbTarget, args, options)
  }
  return importDirectory(ctx, dirTarget, args, {
    convert: convertQwenJsonl, sourceLabel: 'Qwen Work', importFormat: 'qwen',
    deriveArgs: qwenJsonlDeriveArgs(ctx), registryDir: options.registryDir,
    fingerprintKeys: options.fingerprintKeys ?? [],
  })
}

/** 二代 dry-run 预览（与正式导入同源，零副作用）。 */
export async function previewQwenDbFile(ctx, target, args, { dbPaths } = {}) {
  const { path, qwenId, readPath } = qwenTarget(ctx, target, args, dbPaths)
  const sessions = readQwenDb(readPath)
  if (sessions === null) throw new Error('qwen db 不可用（非 agents.db 或缺少 chats/messages 表）: ' + readPath)
  const results = previewSessionSet(sessions, {
    path, args, wanted: selectionSet(qwenId ? [qwenId] : sessionSelection(args)),
    convertOne: qwenConvertOne(args, path, qwenImageResolver(readPath)),
  })
  if (qwenId && !sessions.some((s) => s.id === qwenId)) {
    results.unshift({ path, skipped: 1, skipReason: 'qwen 会话不存在: ' + qwenId })
  }
  return { total: sessions.length, results }
}

export async function previewQwenDbDirectory(ctx, dirTarget, args) {
  const dirPath = dirTarget.displayPath || ctx.fs.processPath(dirTarget)
  const dbPath = join(dirPath, 'agents.db')
  const dbTarget = await ctx.fs.resolve(dbPath)
  const info = await ctx.fs.stat(dbTarget)
  // 与导入同口径：agents.db 存在但不是千问库 → 大声报错，不静默退到一代 JSONL。
  if (info && info.type === 'file') {
    if (!isQwenDbFile(dbPath)) throw new Error('qwen db 不可用（非 agents.db 或缺少 chats/messages 表）: ' + dbPath)
    return previewQwenDbFile(ctx, dbTarget, args)
  }
  return previewDirectory(ctx, dirTarget, args, {
    convert: convertQwenJsonl, deriveArgs: qwenJsonlDeriveArgs(ctx),
  })
}
