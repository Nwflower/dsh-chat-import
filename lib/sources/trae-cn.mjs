// lib/sources/trae-cn.mjs — Trae CN ModularData database.db 读取、发现路径与导入编排
//
// Trae CN（国内版）新版客户端的会话正文不再落 state.vscdb（旧版路径由 trae 来源
// 覆盖），而在 %APPDATA%/Trae CN/ModularData/ai-agent/database.db 的 SQLCipher v4
// 加密库（SOLO CN 同构独立库）。本模块：key 解析（参数 / 库旁 trae-keys.json /
// trae-chat-exporter 约定位置 / 环境变量）→ 全库解密到临时文件 → node:sqlite 只读
// → normalizeTraeCnSession 归一 → convertSessionItems + importMultiSource 的
// 逐库幂等/增量导入状态机（与 opencode/trae 同一状态机，readDb 异步所以 load
// 自定义，不走 importOpencodeFile 的同步 readDb 槽位）。
//
// key 的提取（进程内存 birth dump）是 Windows 专用逆向活，不进本插件——上游
// https://github.com/0xnolanyu/trae-chat-exporter 提供 extract-key。本模块只接受
// 现成 key，跨平台可用。

import { readFile, writeFile, rm, mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { withReadOnlyDb, columnsOf } from './sqlite.mjs'
import { convertTraeCnJson, normalizeTraeCnSession } from '../convert/trae-cn.mjs'
import { decryptTraeCnDb, isSqliteFile, looksTraeCnEncrypted, deriveTraeCnHmacKey } from '../convert/trae-cn-crypto.mjs'
import { importMultiSource, convertSessionItems, previewSessionSet, selectionSet } from '../import-core.mjs'
import { sessionSelection } from '../import-state.mjs'
import { beginRegistryBatch, endRegistryBatch, listPersistedIds } from '../imports.mjs'
import { createBatchTally, tallyBatch, batchSummary, failedItem } from '../import-batch.mjs'

export const TRAE_CN_DB_NAME = 'database.db'
export const TRAE_CN_KEY_FILES = ['trae-keys.json', 'keys.json']
export const TRAE_CN_NO_KEY = 'TRAE_CN_NO_KEY'
export const TRAE_CN_NO_SESSIONS = 'TRAE_CN_NO_SESSIONS'

export function isTraeCnNoKeyError(error) {
  return Boolean(error && error.code === TRAE_CN_NO_KEY)
}

export function isTraeCnNoSessionsError(error) {
  return Boolean(error && error.code === TRAE_CN_NO_SESSIONS)
}

function parseKeyText(text) {
  const value = String(text || '').trim()
  if (!/^[0-9a-fA-F]{64}$/.test(value)) return null
  return Buffer.from(value, 'hex')
}

async function readKeyFile(path) {
  try {
    const raw = await readFile(path, 'utf8')
    const value = JSON.parse(raw)
    const record = Array.isArray(value) ? value[0] : value
    const enc = record && (record.enc_key ?? record.encKey ?? record.enc ?? record.key)
    const hmac = record && (record.hmac_key ?? record.hmacKey ?? record.hmac)
    const encKey = parseKeyText(enc)
    const hmacKey = parseKeyText(hmac)
    return encKey ? { encKey, hmacKey } : null
  } catch {
    return null
  }
}

/**
 * key 解析顺序（先命中先用）：
 * 1. args.traeCnKeys：['<enc hex>', '<hmac hex>?'] 或单个 hex 字符串；
 * 2. 库同目录与 ~/.config/trae-chat-exporter/ 下的 trae-keys.json / keys.json；
 * 3. 环境变量 TRAE_CN_ENC_KEY（+ 可选 TRAE_CN_HMAC_KEY）。
 * hmac key 缺省由 enc key 派生（SQLCipher v4 常数），trae-chat-exporter 的输出两把都给。
 */
export async function resolveTraeCnKeys(dbPath, args = {}, env = process.env) {
  const fromArgs = args && (args.traeCnKeys || args.trae_cn_keys)
  if (Array.isArray(fromArgs) && fromArgs.length > 0) {
    const encKey = parseKeyText(fromArgs[0])
    if (encKey) return { encKey, hmacKey: parseKeyText(fromArgs[1]) }
  } else if (typeof fromArgs === 'string') {
    const encKey = parseKeyText(fromArgs)
    if (encKey) return { encKey, hmacKey: null }
  }
  const home = env.HOME || env.USERPROFILE || ''
  const candidates = []
  for (const name of TRAE_CN_KEY_FILES) {
    candidates.push(join(dirname(dbPath), name))
    if (home) candidates.push(join(home, '.config', 'trae-chat-exporter', name))
  }
  for (const path of candidates) {
    const found = await readKeyFile(path)
    if (found) return found
  }
  const envEnc = parseKeyText(env.TRAE_CN_ENC_KEY)
  if (envEnc) return { encKey: envEnc, hmacKey: parseKeyText(env.TRAE_CN_HMAC_KEY) }
  return null
}

async function decryptToTempFile(buffer, encKey, hmacKey) {
  const plain = decryptTraeCnDb(buffer, encKey, { hmacKey })
  const dir = await mkdtemp(join(tmpdir(), 'dci-trae-cn-'))
  const path = join(dir, 'decrypted.db')
  await writeFile(path, plain)
  return dir
}

/**
 * 读取库 → opencode 同构会话对象数组。明文库（trae-chat-exporter 的 decrypt 输出）
 * 直接读；加密库解密后经临时文件读，finally 整目录删除（Windows 上句柄未关会让
 * 目录删不掉，withReadOnlyDb 已保证先关）。软删除会话（deleted_at 非空）照常返回
 * ——Trae CN 的删除是云端同步语义，客户端库里的行是完整历史，导入就是为了救回。
 */
export async function readTraeCnDb(dbPath, options = {}) {
  const buffer = await readFile(dbPath)
  let plainPath = dbPath
  let tempDir = null
  if (!isSqliteFile(buffer)) {
    if (!looksTraeCnEncrypted(buffer)) {
      throw new Error('Trae CN database.db 既不是明文 SQLite 也不像 SQLCipher v4 库')
    }
    const keys = options.encKey
      ? { encKey: options.encKey, hmacKey: options.hmacKey || null }
      : await resolveTraeCnKeys(dbPath, options.args)
    if (!keys) {
      throw Object.assign(
        new Error('Trae CN database.db 已加密但没有 key：用 trae-chat-exporter 提取（trae-export extract-key），再以 --traeCnKeys / trae-keys.json / TRAE_CN_ENC_KEY 提供'),
        { code: TRAE_CN_NO_KEY },
      )
    }
    const effective = keys.hmacKey ? keys : { ...keys, hmacKey: deriveTraeCnHmacKey(keys.encKey, buffer.subarray(0, 16)) }
    tempDir = await decryptToTempFile(buffer, effective.encKey, effective.hmacKey)
    plainPath = join(tempDir, 'decrypted.db')
  }
  try {
    return withReadOnlyDb(plainPath, sessionRows)
  } finally {
    if (tempDir) await rm(tempDir, { recursive: true, force: true }).catch(() => {})
  }
}

function sessionRows(db) {
  if (!columnsOf(db, 'chat_session').has('session_id')) {
    throw new Error('Trae CN 数据库缺少 chat_session(session_id)')
  }
  const directories = new Map()
  if (columnsOf(db, 'project').has('project_id') && columnsOf(db, 'project').has('absolute_path')) {
    for (const row of db.prepare('SELECT project_id, absolute_path FROM project WHERE absolute_path IS NOT NULL').all()) {
      directories.set(row.project_id, row.absolute_path)
    }
  }
  const general = columnsOf(db, 'chat_message_general').has('content')
    ? db.prepare('SELECT content FROM chat_message_general WHERE id = ?')
    : null
  const task = columnsOf(db, 'chat_message_task').has('content')
    ? db.prepare('SELECT content FROM chat_message_task WHERE id = ?')
    : null
  const contentFor = (row) => {
    const statement = row.message_type === 'task' ? task : general
    if (!statement) return null
    const found = statement.get(row.id)
    return found ? found.content : null
  }
  const bySession = new Map()
  for (const row of db.prepare(
    'SELECT id, session_id, message_id, message_type, message_role, message_index, created_at FROM chat_message ORDER BY session_id, message_index, id',
  ).all()) {
    const list = bySession.get(row.session_id)
    if (list) list.push(row)
    else bySession.set(row.session_id, [row])
  }
  const sessions = []
  for (const row of db.prepare('SELECT * FROM chat_session ORDER BY created_at, session_id').all()) {
    const messages = (bySession.get(row.session_id) || []).map((message) => ({ ...message, content: contentFor(message) }))
    const normalized = normalizeTraeCnSession({ ...row, directory: directories.get(row.project_id) || '' }, messages)
    if (normalized) sessions.push(normalized)
  }
  if (sessions.length === 0) {
    throw Object.assign(new Error('Trae CN 数据库没有可识别会话'), { code: TRAE_CN_NO_SESSIONS })
  }
  return sessions
}

/**
 * 发现层摘要：复用 readTraeCnDb（加密库全量解密一次，scan-cache 书签按指纹缓存，
 * 库未变不重读）后投影成 discovery 需要的字段。lastActiveAt 取会话 updated_at。
 */
export async function readTraeCnDbSummaries(dbPath, options = {}) {
  return (await readTraeCnDb(dbPath, options)).map((session) => {
    const times = [session.createdAt, ...(session.messages || []).map((message) => message.createdAt)]
      .filter((value) => typeof value === 'number' && Number.isFinite(value))
    return {
      id: session.id,
      title: session.title,
      directory: session.directory,
      createdAt: session.createdAt,
      lastActiveAt: times.length ? Math.max(...times) : session.createdAt,
    }
  })
}

/**
 * Return only known Trae CN database layouts; this intentionally does not recursively
 * walk arbitrary user files.
 */
export async function listTraeCnDatabases(host, target) {
  const found = []
  const seen = new Set()
  const add = async (path) => {
    if (seen.has(path)) return
    const stat = await host.stat(path)
    if (stat && stat.type === 'file' && /(^|[\\/])database\.db$/i.test(path)) {
      seen.add(path)
      found.push(path)
    }
  }
  const targetStat = await host.stat(target)
  if (!targetStat) return found
  if (targetStat.type === 'file') {
    await add(target)
    return found
  }
  // 布局一：target 就是 ai-agent 层（发现层 roots 的口径），或平铺一层的产品目录。
  await add(join(target, TRAE_CN_DB_NAME))
  // 布局二：target 是应用数据根（如 %APPDATA%），其下 Trae CN / TRAE SOLO CN 各有
  // ModularData/ai-agent/database.db。只探测已知布局，不递归扫任意用户文件。
  const entries = await host.readDir(target)
  if (entries) {
    for (const entry of entries) {
      if (entry.type !== 'directory') continue
      const base = entry.path || entry.name
      await add(join(base, 'ModularData', 'ai-agent', TRAE_CN_DB_NAME))
      await add(join(base, TRAE_CN_DB_NAME))
    }
  }
  return found
}

export async function findTraeCnDatabases(ctx, target) {
  const path = target && typeof target === 'object'
    ? (target.displayPath || ctx.fs.processPath(target))
    : String(target)
  const host = {
    async stat(candidate) {
      try {
        const result = await ctx.fs.stat(await ctx.fs.resolve(candidate))
        return result ? { type: result.type } : null
      } catch { return null }
    },
    async readDir(candidate) {
      try {
        const entries = await ctx.fs.listDir(await ctx.fs.resolve(candidate))
        return entries.map((entry) => ({
          name: entry.name,
          type: entry.type,
          path: entry.target && (entry.target.displayPath || entry.target.targetKey),
        }))
      } catch { return null }
    },
  }
  return listTraeCnDatabases(host, path)
}

function sessionWanted(ctx, target, args, options, load) {
  const selection = sessionSelection(args)
  return importMultiSource(ctx, target, args, {
    registryDir: options.registryDir,
    persisted: options.persisted,
    sqlite: true,
    selection,
    importFormat: 'trae-cn',
    load,
  })
}

// Trae CN 单库导入：readDb 是异步的（解密 + 临时文件），opencode 的同步 readDb
// 槽位装不下，直接自定义 load（与 importOpencodeFile 同一状态机）。
export async function importTraeCnFile(ctx, target, args, options = {}) {
  return sessionWanted(ctx, target, args, options, async (dbPath) => {
    const sessions = await readTraeCnDb(dbPath, { encKey: options.encKey, hmacKey: options.hmacKey, args })
    return convertSessionItems(ctx, sessions, {
      path: dbPath,
      args,
      wanted: selectionSet(sessionSelection(args)),
      sourceLabel: 'Trae CN',
      convertOne: (s) => convertTraeCnJson(JSON.stringify(s), { ...args, sourcePath: dbPath }),
    })
  })
}

export async function importTraeCnDirectory(ctx, dirTarget, args, options = {}) {
  const paths = await findTraeCnDatabases(ctx, dirTarget)
  if (paths.length === 0) throw new Error('未找到 Trae CN database.db：' + (dirTarget.displayPath || ctx.fs.processPath(dirTarget)))
  const persisted = options.persisted ?? await listPersistedIds(ctx)
  const results = []
  const tally = createBatchTally()
  let total = 0
  let empty = 0
  beginRegistryBatch(options.registryDir)
  try {
    for (const path of paths) {
      try {
        const target = await ctx.fs.resolve(path)
        const result = await importTraeCnFile(ctx, target, args, { ...options, persisted })
        total += typeof result.total === 'number' ? result.total : 0
        tallyBatch(tally, result)
        results.push(...(result.results || []))
      } catch (error) {
        if (isTraeCnNoSessionsError(error)) { empty++; continue }
        tally.failed++
        results.push(failedItem(path, error))
      }
    }
  } finally {
    await endRegistryBatch()
  }
  if (empty === paths.length) throw new Error('未找到 Trae CN 会话：' + (dirTarget.displayPath || ctx.fs.processPath(dirTarget)))
  return batchSummary(tally, total, results)
}

// ── dry-run 预览（与正式导入同源的只读重演：绕开 registry / decideMulti / 落盘，零副作用）──

export async function previewTraeCnFile(ctx, target, args) {
  const path = target.displayPath || ctx.fs.processPath(target)
  const sessions = await readTraeCnDb(path, { args })
  // previewSessionSet 返回纯数组；包成与正式导入同骨架的 {total, results}
  const results = previewSessionSet(sessions, {
    path,
    args,
    wanted: selectionSet(sessionSelection(args)),
    convertOne: (s) => convertTraeCnJson(JSON.stringify(s), { ...args, sourcePath: path }),
  })
  return { total: results.length, results }
}

export async function previewTraeCnDirectory(ctx, dirTarget, args) {
  const paths = await findTraeCnDatabases(ctx, dirTarget)
  if (paths.length === 0) throw new Error('未找到 Trae CN database.db：' + (dirTarget.displayPath || ctx.fs.processPath(dirTarget)))
  const results = []
  let total = 0
  let empty = 0
  for (const path of paths) {
    try {
      const target = await ctx.fs.resolve(path)
      const preview = await previewTraeCnFile(ctx, target, args)
      total += preview.total
      results.push(...preview.results)
    } catch (error) {
      if (isTraeCnNoSessionsError(error)) { empty++; continue }
      results.push({ path, status: 'failed', error: String((error && error.message) || error) })
    }
  }
  if (empty === paths.length) throw new Error('未找到 Trae CN 会话：' + (dirTarget.displayPath || ctx.fs.processPath(dirTarget)))
  return { total, results }
}
