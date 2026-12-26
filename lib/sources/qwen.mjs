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
import { readFileSync } from 'node:fs'
import { convertQwenChatJson } from '../convert/index.mjs'
import { joinForPlatform } from '../convert/util.mjs'
import { withReadOnlyDb, hasTable, columnsOf, resolveDbInDirectory } from './sqlite.mjs'
import { sessionSelection } from '../import-state.mjs'
import { importMultiSource, convertSessionItems, previewSessionSet, selectionSet } from '../import-core.mjs'

/** 二代默认库路径（QwenWorkCN 与 intl QwenWork 并列，程序按平台选 APPDATA 根）。 */
export function qwenDefaultDbPaths(home = homedir(), env = process.env, platform = process.platform) {
  const appData = platform === 'win32'
    ? (env.APPDATA || joinForPlatform(platform, home, 'AppData', 'Roaming'))
    : platform === 'darwin'
      ? joinForPlatform(platform, home, 'Library', 'Application Support')
      : (env.XDG_CONFIG_HOME || joinForPlatform(platform, home, '.config'))
  return [
    joinForPlatform(platform, appData, 'QwenWorkCN', 'data', 'agents.db'),
    joinForPlatform(platform, appData, 'QwenWork', 'data', 'agents.db'),
  ]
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
 * 只列确有消息的会话（chats 里可能有无消息的空壳），deleted_at / archived_at 非空跳过。
 * createdAt / lastActiveAt 取 chats 行秒级时间放大为毫秒。
 * runtimeId 是 sub_chats.session_id（运行期 SDK 会话 uuid）——发现层用它过滤一代里
 * 已升级进库的同一段对话（一代文件名就是该 uuid）。
 */
export function readQwenDbSummaries(dbPath) {
  return withReadOnlyDb(dbPath, (db) => {
    if (!isQwenDb(db)) return null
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
    const msgCount = db.prepare('SELECT chat_id, COUNT(*) AS n FROM messages GROUP BY chat_id')
    const counts = new Map(msgCount.all().map((r) => [r.chat_id, r.n]))
    let runtime = new Map()
    if (subCols.has('chat_id') && subCols.has('session_id')) {
      runtime = new Map(db.prepare('SELECT chat_id, session_id FROM sub_chats ORDER BY created_at, id')
        .all().map((r) => [r.chat_id, r.session_id]))
    }
    return rows
      .filter((r) => r.deleted_at === null && r.archived_at === null && (counts.get(r.id) ?? 0) > 0)
      .map((r) => ({
        id: r.id,
        runtimeId: (typeof runtime.get(r.id) === 'string' && runtime.get(r.id)) || null,
        title: r.name || '',
        directory: r.worktree_path || null,
        createdAt: epochMs(r.created_at),
        lastActiveAt: epochMs(r.updated_at ?? r.created_at),
      }))
  })
}

/**
 * 二代库 → 中间会话 JSON 数组（与 convertQwenChatJson 契约对齐）。
 * 消息按 (sequence, created_at, id) 升序；metadata.modelId 作为消息级模型；
 * parts 非 JSON 数组的行跳过并计数（不静默吞畸形）。
 */
export function readQwenDb(dbPath) {
  return withReadOnlyDb(dbPath, (db) => {
    if (!isQwenDb(db)) return null
    const chatsCols = columnsOf(db, 'chats')
    const subCols = hasTable(db, 'sub_chats') ? columnsOf(db, 'sub_chats') : new Set()
    const chats = db.prepare('SELECT * FROM chats').all()
    const subStmt = subCols.has('chat_id') && subCols.has('session_id')
      ? db.prepare('SELECT * FROM sub_chats WHERE chat_id = ?')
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
      const messages = []
      for (const m of msgs) {
        const parts = parseJson(m.parts)
        if (!Array.isArray(parts)) continue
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
        messages,
      })
    }
    return out
  })
}

/** 是否为 data-image part 引用的本地文件（只读读字节，交给转换器注入）。 */
function qwenImageResolver(_dbPath) {
  const cache = new Map()
  return (p) => {
    if (cache.has(p)) return cache.get(p)
    let bytes = null
    try {
      // 生成器进程可能用 POSIX 路径（如 /Users/... 迁移前路径）→ 只在本机路径存在时读
      bytes = readFileSync(p)
    } catch {
      bytes = null
    }
    // 未命中的路径记住 null，避免同一图片重复探测
    if (bytes === null && cache.size > 64) cache.clear()
    cache.set(p, bytes)
    return bytes
  }
}

function qwenTarget(ctx, target, args) {
  const rawPath = typeof args.path === 'string' ? args.path : ''
  const isPseudo = rawPath.startsWith('qwen://')
  const path = isPseudo ? rawPath : (target.displayPath || ctx.fs.processPath(target))
  const qwenId = typeof args.qwenId === 'string' && args.qwenId
    ? args.qwenId
    : isPseudo ? rawPath.slice('qwen://'.length) : undefined
  return { path, qwenId, readPath: isPseudo ? qwenDefaultDbPaths()[0] : path }
}

function qwenConvertOne(args, path, imageResolver) {
  return (s) => convertQwenChatJson(JSON.stringify(s), {
    ...args, sourcePath: path, imageResolver,
  })
}

/** 二代单库导入：一库多会话恒批量，支持 qwen://<id> 伪路径与 sessionIds 过滤。 */
export async function importQwenDbFile(ctx, target, args, { registryDir, persisted, fingerprintKeys = [] } = {}) {
  const { path, qwenId, readPath } = qwenTarget(ctx, target, args)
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

/** 二代目录导入：定位 agents.db 后走单库导入。 */
export async function importQwenDbDirectory(ctx, dirTarget, args, options = {}) {
  return importQwenDbFile(ctx, await resolveDbInDirectory(ctx, dirTarget, 'agents.db'), args, options)
}

/** 二代 dry-run 预览（与正式导入同源，零副作用）。 */
export async function previewQwenDbFile(ctx, target, args) {
  const { path, qwenId, readPath } = qwenTarget(ctx, target, args)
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
  return previewQwenDbFile(ctx, await resolveDbInDirectory(ctx, dirTarget, 'agents.db'), args)
}
