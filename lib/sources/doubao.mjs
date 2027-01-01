// lib/sources/doubao.mjs — 豆包桌面版（Doubao Desktop）会话库定位、读取与导入编排（host 面）
//
// 库不是单一文件，而是 Chromium IndexedDB 的一个 LevelDB **目录**：
//   %LOCALAPPDATA%\Doubao\User Data\<profile>\IndexedDB\chrome_doubao-chat_0.indexeddb
//     .leveldb\          （Windows；macOS / Linux 见 doubaoUserDataDirs）
//
// 目录名的 `<origin>_0.indexeddb.leveldb` 由 Chromium 的 origin 标识派生：豆包主聊天窗口
// 是 `chrome_doubao-chat`，另有 `chrome_doubao-background` / `-launcher` / `-text-picker`
// 等辅助窗口。会话正文只在 **chat** 那个库里（实测：background 库只有权限/配置缓存），
// 因此定位时认 chat 库，但名字不写死——见 `doubaoIndexedDbDirs`。
//
// `%APPDATA%\Doubao` 只放 public_config.json 一类的启动配置，没有会话数据。
//
// 读取（lib/sources/chromium-indexeddb.mjs）做了三层解码；本模块负责：
//   • 定位数据根（目录筛选、库查找与 host 适配的共用骨架在 chromium-indexeddb-dirs.mjs）；
//   • 拼接会话摘要（发现层用，便宜路径只解协议存储）；
//   • 逐会话导入（沿用 importMultiSource 的状态机：库指纹短路径、增量续写、另存副本）
//     与 dry-run 预览。
//
// 失败要大声（docs/architecture.md D4）：解不开的记录逐条计数并由结果携带；一个会话都没有
// 时抛带原因的错，不返回空成功。
import { join } from 'node:path'
import { readIndexedDb, levelDbFingerprint } from './chromium-indexeddb.mjs'
import {
  CHROMIUM_INDEXEDDB_SUFFIX,
  chromiumIndexedDbHostOf,
  findIndexedDbDatabases,
  indexedDbDirs,
} from './chromium-indexeddb-dirs.mjs'
import { extractDoubaoSessions, convertDoubaoSession } from '../convert/doubao.mjs'
import { importMultiSource, convertSessionItems, previewSessionSet, selectionSet } from '../import-core.mjs'
import { sessionSelection } from '../import-state.mjs'
import { importDatabases, previewDatabases } from './multi-db.mjs'
import { normalizeTitle } from '../convert/util.mjs'

/** Chromium IndexedDB 目录名后缀（共用骨架 lib/sources/chromium-indexeddb-dirs.mjs）。 */
export const DOUBAO_IDB_SUFFIX = CHROMIUM_INDEXEDDB_SUFFIX

/** 主聊天窗口的 IndexedDB 前缀（会话正文所在）。 */
export const DOUBAO_CHAT_ORIGIN = 'chrome_doubao-chat'

const DOUBAO_IDB_OPTIONS = {
  suffix: DOUBAO_IDB_SUFFIX,
  originPrefix: DOUBAO_CHAT_ORIGIN,
  preferredPrefix: DOUBAO_CHAT_ORIGIN,
}

/**
 * 豆包的用户数据根候选（每个根下还有 profile 目录）。
 * Windows：`%LOCALAPPDATA%\Doubao\User Data`；macOS / Linux 按 Electron 的默认 appData 位置。
 */
export function doubaoUserDataDirs(home, env = process.env, platform = process.platform) {
  if (platform === 'win32') {
    const local = env.LOCALAPPDATA || (home ? join(home, 'AppData', 'Local') : null)
    if (!local) return []
    return [join(local, 'Doubao', 'User Data')]
  }
  if (platform === 'darwin') {
    return home ? [join(home, 'Library', 'Application Support', 'Doubao')] : []
  }
  return home ? [join(home, '.config', 'Doubao')] : []
}

/**
 * 在用户数据根下枚举候选 IndexedDB 目录（按 chat 优先）。
 * 结构：`<root>/<profile>/IndexedDB/<origin>_0.indexeddb.leveldb/`。
 * profile 名不定（`Default`、`aha/users/<id>/profile_explorer` …），所以按目录名匹配，
 * 不写死 profile。`originPrefix` 为空时匹配全部 IndexedDB 目录。
 */
export function doubaoIndexedDbDirs(entries, originPrefix = DOUBAO_CHAT_ORIGIN) {
  return indexedDbDirs(entries, { ...DOUBAO_IDB_OPTIONS, originPrefix })
}

/**
 * 从一个目标路径（用户数据根 / profile / IndexedDB 目录 / 具体库目录）解析出库目录。
 * host = { stat, readDir }（与发现层同形）。
 */
export function findDoubaoDatabases(host, target) {
  return findIndexedDbDatabases(host, target, DOUBAO_IDB_OPTIONS)
}

/** 把 ctx.fs 适配成 findDoubaoDatabases 需要的 host 形状。 */
export function doubaoHostOf(ctx) {
  return chromiumIndexedDbHostOf(ctx)
}

/** 读一个豆包库目录 → 中间会话数组（读不到 / 不是这个库 → null，由调用方决定怎么报）。 */
export function readDoubaoDb(dir) {
  let db
  try {
    db = readIndexedDb(dir)
  } catch {
    return null
  }
  if (!db || db.rawCount === 0) return null
  const { sessions, stats } = extractDoubaoSessions(db)
  return { sessions, stats, undecodable: db.undecodable, rawCount: db.rawCount }
}

const NOT_DOUBAO_DB = '不是豆包会话库（没有可解码的 IndexedDB 记录）: '

function readDoubaoDbOrThrow(dir) {
  const read = readDoubaoDb(dir)
  if (!read) throw new Error(NOT_DOUBAO_DB + dir)
  return read
}

/** 会话摘要（发现层用）：只有本地确实有正文的会话才列出，与导入口径一致。 */
export function readDoubaoSessionSummaries(dir) {
  const read = readDoubaoDb(dir)
  if (!read) return null
  return read.sessions.map((session) => ({
    id: session.id,
    title: normalizeTitle(session.title),
    directory: null,
    createdAt: session.createdAt ?? undefined,
    lastActiveAt: session.updatedAt ?? session.createdAt ?? undefined,
  }))
}

const doubaoConvertOne = (args, path) => (session) => convertDoubaoSession(session, { ...args, sourcePath: path })

// 一个会话都没有时点名原因：解不开的记录数 + 库路径，别让用户对着一句「成功了但 0 条」猜。
function assertHasSessions(read, dir) {
  if (read.sessions.length > 0) return
  const details = read.undecodable > 0 ? `，${read.undecodable} 条记录解不开` : ''
  throw new Error(
    `豆包库里没有可导入的会话正文（本地只缓存最近打开过的对话）: ${dir}${details}`,
  )
}

// 目标目录（用户数据根 / profile / IndexedDB / 库目录）→ 库目录 target；一个都没找到时退回
// 目标自身，由读取层按路径大声报错。
async function resolveDoubaoTargets(ctx, dirTarget) {
  const dirs = await findDoubaoDatabases(doubaoHostOf(ctx), dirTarget.displayPath || ctx.fs.processPath(dirTarget))
  return dirs.length > 0 ? Promise.all(dirs.map((dir) => ctx.fs.resolve(dir))) : [dirTarget]
}

/** 导入豆包目录：定位库目录后逐库导入（多个 profile 各有一个库）。 */
export async function importDoubaoDirectory(ctx, dirTarget, args, options = {}) {
  const targets = await resolveDoubaoTargets(ctx, dirTarget)
  if (targets.length === 1) return importDoubaoDb(ctx, targets[0], args, options)
  return importDatabases(ctx, targets, (db, opts) => importDoubaoDb(ctx, db, args, opts), options)
}

// 单个库目录：每个会话独立落盘（一库多会话，恒批量形态）。
async function importDoubaoDb(ctx, dirTarget, args, { registryDir, persisted, fingerprintKeys = [] } = {}) {
  const selection = sessionSelection(args)
  return importMultiSource(ctx, dirTarget, args, {
    registryDir,
    persisted,
    fingerprintKeys,
    selection,
    importFormat: 'doubao',
    contentSignature: doubaoFingerprint,
    load: (path) => {
      const read = readDoubaoDbOrThrow(path)
      assertHasSessions(read, path)
      return convertSessionItems(ctx, read.sessions, {
        path,
        args,
        wanted: selectionSet(selection),
        sourceLabel: 'Doubao',
        convertOne: doubaoConvertOne(args, path),
      })
    },
  })
}

// ── dry-run 预览（与正式导入同源的只读重演：绕开 registry / decideMulti / 落盘，零副作用）──

export async function previewDoubaoDirectory(ctx, dirTarget, args) {
  const targets = await resolveDoubaoTargets(ctx, dirTarget)
  if (targets.length === 1) return previewDoubaoDb(ctx, targets[0], args)
  return previewDatabases(ctx, targets, (db) => previewDoubaoDb(ctx, db, args))
}

async function previewDoubaoDb(ctx, dirTarget, args) {
  const path = dirTarget.displayPath || ctx.fs.processPath(dirTarget)
  const read = readDoubaoDbOrThrow(path)
  assertHasSessions(read, path)
  const results = previewSessionSet(read.sessions, {
    path,
    args,
    wanted: selectionSet(sessionSelection(args)),
    sourceLabel: 'Doubao',
    convertOne: doubaoConvertOne(args, path),
  })
  return { total: read.sessions.length, results }
}

/**
 * 库指纹（导入层用）：LevelDB 会轮换文件名，只 stat 目录看不出内容变化 →
 * 逐文件 size + mtime。写进 registry 的 `walSig` 位（与 SQLite 源的 WAL 同位）。
 */
export function doubaoFingerprint(dir) {
  return levelDbFingerprint(dir)
}
