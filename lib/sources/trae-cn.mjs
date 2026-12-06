// lib/sources/trae-cn.mjs — Trae CN ModularData database.db 读取、发现路径与导入编排
//
// Trae CN（国内版）新版客户端的会话正文不再落 state.vscdb（旧版路径由 trae 来源
// 覆盖），而在 %APPDATA%/Trae CN/ModularData/ai-agent/database.db 的 SQLCipher v4
// 加密库（SOLO CN 的目录结构相同）。密钥来自本地文件或环境变量。加密库逐批
// 解密到临时快照，合并已提交的 WAL 后以 node:sqlite 只读打开。导入沿用
// convertSessionItems 和 importMultiSource 的逐库幂等与增量状态机。

import { readFile, open, rm, mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { withReadOnlyDb, columnsOf } from './sqlite.mjs'
import { convertTraeCnJson, normalizeTraeCnSession, normalizeTraeCnSummary } from '../convert/trae-cn.mjs'
import { isSqliteFile } from '../convert/trae-cn-crypto.mjs'
import { writeTraeCnSnapshot } from './trae-cn-snapshot.mjs'
import { importMultiSource, convertSessionItems, previewSessionSet, selectionSet } from '../import-core.mjs'
import { sessionSelection } from '../import-state.mjs'
import { beginRegistryBatch, endRegistryBatch, listPersistedIds } from '../imports.mjs'
import { createBatchTally, tallyBatch, batchSummary, failedItem } from '../import-batch.mjs'

export const TRAE_CN_DB_NAME = 'database.db'
const TRAE_CN_KEY_FILES = ['trae-keys.json', 'keys.json']
export const TRAE_CN_NO_KEY = 'TRAE_CN_NO_KEY'
export const TRAE_CN_NO_SESSIONS = 'TRAE_CN_NO_SESSIONS'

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

// 先查库旁的密钥文件，再查用户配置目录，最后读取环境变量。
// 未提供 HMAC 密钥时，快照读取器会按 SQLCipher v4 规则派生。
export async function resolveTraeCnKeys(dbPath, env = process.env) {
  const home = env.HOME || env.USERPROFILE
  const candidates = TRAE_CN_KEY_FILES.map((name) => join(dirname(dbPath), name))
  if (home) candidates.push(...TRAE_CN_KEY_FILES.map((name) => join(home, '.config', 'trae-chat-exporter', name)))
  for (const path of candidates) {
    const found = await readKeyFile(path)
    if (found) return found
  }
  const envEnc = parseKeyText(env.TRAE_CN_ENC_KEY)
  if (envEnc) return { encKey: envEnc, hmacKey: parseKeyText(env.TRAE_CN_HMAC_KEY) }
  return null
}

async function hasSqliteHeader(dbPath) {
  const file = await open(dbPath, 'r')
  try {
    const header = Buffer.alloc(16)
    const { bytesRead } = await file.read(header)
    return isSqliteFile(header.subarray(0, bytesRead))
  } finally {
    await file.close()
  }
}

// 软删除会话仍保存在源库中，导入时一并读取。加密库的明文快照只在本次读取期间存在。
export async function readTraeCnDb(dbPath, { keys, includeMessages = true } = {}) {
  const read = (path) => withReadOnlyDb(path, (db) => sessionRows(db, includeMessages))
  if (await hasSqliteHeader(dbPath)) return read(dbPath)
  const effectiveKeys = keys ?? await resolveTraeCnKeys(dbPath)
  if (!effectiveKeys) {
    throw Object.assign(
      new Error('Trae CN database.db 已加密，请通过 trae-keys.json 或 TRAE_CN_ENC_KEY 提供密钥'),
      { code: TRAE_CN_NO_KEY },
    )
  }
  const tempDir = await mkdtemp(join(tmpdir(), 'dci-trae-cn-'))
  let readError
  try {
    const plainPath = join(tempDir, 'decrypted.db')
    await writeTraeCnSnapshot(dbPath, plainPath, effectiveKeys)
    return read(plainPath)
  } catch (error) {
    readError = error
    throw error
  } finally {
    try {
      await rm(tempDir, { recursive: true, force: true, maxRetries: 3 })
    } catch (error) {
      const errors = readError ? [readError, error] : [error]
      throw new AggregateError(errors, `无法清理 Trae CN 明文快照目录 ${tempDir}`, { cause: error })
    }
  }
}

function sessionRows(db, includeMessages) {
  if (!columnsOf(db, 'chat_session').has('session_id')) {
    throw new Error('Trae CN 数据库缺少 chat_session(session_id)')
  }
  const directories = new Map()
  if (columnsOf(db, 'project').has('project_id') && columnsOf(db, 'project').has('absolute_path')) {
    for (const row of db.prepare('SELECT project_id, absolute_path FROM project WHERE absolute_path IS NOT NULL').all()) {
      directories.set(row.project_id, row.absolute_path)
    }
  }
  const sessionRecords = db.prepare('SELECT * FROM chat_session ORDER BY created_at, session_id').all()
    .map((row) => ({ ...row, directory: directories.get(row.project_id) }))
  const sessions = includeMessages ? sessionsWithMessages(db, sessionRecords) : sessionRecords.map(normalizeTraeCnSummary).filter(Boolean)
  if (sessions.length === 0) {
    throw Object.assign(new Error('Trae CN 数据库没有可识别会话'), { code: TRAE_CN_NO_SESSIONS })
  }
  return sessions
}

function sessionsWithMessages(db, sessionRecords) {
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
  return sessionRecords.map((row) => {
    const messages = (bySession.get(row.session_id) || []).map((message) => ({ ...message, content: contentFor(message) }))
    return normalizeTraeCnSession(row, messages)
  }).filter(Boolean)
}

// 发现只查会话和项目元数据，消息正文在预览或导入时才读取。
export async function readTraeCnDbSummaries(dbPath, options) {
  return readTraeCnDb(dbPath, { ...options, includeMessages: false })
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
    const sessions = await readTraeCnDb(dbPath, { keys: options.keys })
    return convertSessionItems(ctx, sessions, {
      path: dbPath,
      args,
      wanted: selectionSet(sessionSelection(args)),
      sourceLabel: 'Trae CN',
      convertOne: (s) => convertTraeCnJson(s, { ...args, sourcePath: dbPath }),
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
  const sessions = await readTraeCnDb(path)
  // previewSessionSet 返回纯数组；包成与正式导入同骨架的 {total, results}
  const results = previewSessionSet(sessions, {
    path,
    args,
    wanted: selectionSet(sessionSelection(args)),
    convertOne: (s) => convertTraeCnJson(s, { ...args, sourcePath: path }),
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
