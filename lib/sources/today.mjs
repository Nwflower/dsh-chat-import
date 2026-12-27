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
// 其余 IndexedDB 目录兜底（与豆包同策略）。
//
// 失败要大声（docs/architecture.md D4）：解不开的记录逐条计数并由结果携带；一个会话都没有
// 时抛带原因的错，不返回空成功。
import { join } from 'node:path'
import { readIndexedDb, levelDbFingerprint, levelDbFiles } from './chromium-indexeddb.mjs'
import { extractTodaySessions, convertTodaySession, firstTodayUserPrompt } from '../convert/today.mjs'
import { importMultiSource, convertSessionItems, previewSessionSet, selectionSet } from '../import-core.mjs'
import { sessionSelection } from '../import-state.mjs'
import { importDatabases, previewDatabases } from './multi-db.mjs'
import { normalizeTitle } from '../convert/util.mjs'

/** Chromium IndexedDB 目录名后缀（与豆包共用同一定义口径）。 */
export const TODAY_IDB_SUFFIX = '.indexeddb.leveldb'

/** 主窗口的 IndexedDB origin 前缀（会话正文所在）。 */
export const TODAY_CHAT_ORIGIN = 'http_today-desktop.localhost'

/** 应用名（userData 目录名；Electron app.name）。 */
export const TODAY_APP_NAME = 'Today CN'

/**
 * Today 的用户数据根候选（Electron userData 下直接是 IndexedDB，没有 profile 层）。
 * Windows：`%APPDATA%\Today CN`；macOS / Linux 按 Electron 默认 appData。
 * 兼容：也接受不带 CN 的 `Today`（海外版 / 历史命名），根下若无 IndexedDB 目录自会落空。
 */
export function todayUserDataDirs(home, env = process.env, platform = process.platform) {
  const names = [TODAY_APP_NAME, 'Today']
  if (platform === 'win32') {
    const roaming = env.APPDATA || (home ? join(home, 'AppData', 'Roaming') : null)
    if (!roaming) return []
    return names.map((name) => join(roaming, name))
  }
  if (platform === 'darwin') {
    return home ? names.map((name) => join(home, 'Library', 'Application Support', name)) : []
  }
  return home ? names.map((name) => join(home, '.config', name)) : []
}

/**
 * 在 IndexedDB 目录下枚举候选库目录（按 today-desktop origin 优先）。
 * 结构：`<userData>/IndexedDB/<origin>_0.indexeddb.leveldb/`（无 profile 层）。
 * `originPrefix` 为空时匹配全部 IndexedDB 目录。
 */
export function todayIndexedDbDirs(entries, originPrefix = TODAY_CHAT_ORIGIN) {
  const dirs = []
  for (const entry of Array.isArray(entries) ? entries : []) {
    const path = entry && (entry.path || entry.name)
    if (!path) continue
    const base = String(entry.name ?? String(path).split(/[\\/]/).pop())
    if (!base.endsWith(TODAY_IDB_SUFFIX)) continue
    if (originPrefix && !base.startsWith(originPrefix)) continue
    dirs.push({ path, name: base })
  }
  dirs.sort((a, b) => Number(!a.name.startsWith(TODAY_CHAT_ORIGIN)) - Number(!b.name.startsWith(TODAY_CHAT_ORIGIN)))
  return dirs.map((d) => d.path)
}

/**
 * 从一个目标路径（用户数据根 / IndexedDB 目录 / 具体库目录）解析出库目录。
 * host = { stat, readDir }（与发现层同形）。Today 的 userData 下没有 profile 层，
 * 但为兼容用户手工指到更深/更浅的目录，向下找 IndexedDB 仍留两层余量。
 */
export async function findTodayDatabases(host, target) {
  const st = await host.stat(target)
  if (!st) return []
  if (st.type === 'file') return []
  const base = String(target).split(/[\\/]/).filter(Boolean).pop() || ''
  if (base.endsWith(TODAY_IDB_SUFFIX)) {
    const files = levelDbFiles(target)
    return files.length > 0 ? [target] : []
  }
  if (base === 'IndexedDB') {
    const entries = await host.readDir(target)
    return filterExisting(host, todayIndexedDbDirs(entries))
  }
  // 用户数据根：向下找 IndexedDB 目录（含兼容的 profile 层），库目录按 origin 前缀优先
  return filterExisting(host, await idbDirsUnder(host, target, 0))
}

// 向下收集 IndexedDB 目录里的库目录（最多两层：<userData>/IndexedDB；兼容 profile 层则
// <root>/<profile>/IndexedDB），返回扁平路径清单（与豆包同口径）。
async function idbDirsUnder(host, dir, depth) {
  if (depth > 2) return []
  const entries = await host.readDir(dir)
  if (!entries) return []
  const out = []
  for (const entry of entries) {
    if (entry.type !== 'directory') continue
    const path = entry.path || join(dir, entry.name)
    if (entry.name === 'IndexedDB') {
      out.push(...todayIndexedDbDirs(await host.readDir(path) ?? []))
      continue
    }
    out.push(...await idbDirsUnder(host, path, depth + 1))
  }
  return out
}

async function filterExisting(host, dirs) {
  const out = []
  for (const dir of dirs) {
    const st = await host.stat(dir)
    if (st && st.type === 'directory' && levelDbFiles(dir).length > 0) out.push(dir)
  }
  return out
}

/** 把 ctx.fs 适配成 findTodayDatabases 需要的 host 形状。 */
export function todayHostOf(ctx) {
  return {
    async stat(candidate) {
      try {
        const result = await ctx.fs.stat(await ctx.fs.resolve(candidate))
        return result ? { type: result.type } : null
      } catch {
        return null
      }
    },
    async readDir(candidate) {
      try {
        const entries = await ctx.fs.listDir(await ctx.fs.resolve(candidate))
        return entries.map((entry) => ({
          name: entry.name,
          type: entry.type,
          path: entry.target && (entry.target.displayPath || entry.target.targetKey),
        }))
      } catch {
        return null
      }
    },
  }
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
  return { sessions, stats, undecodable: db.undecodable, rawCount: db.rawCount }
}

const NOT_TODAY_DB = '不是 Today 会话库（没有可解码的 IndexedDB 消息记录）: '

function readTodayDbOrThrow(dir) {
  const read = readTodayDb(dir)
  if (!read) throw new Error(NOT_TODAY_DB + dir)
  return read
}

function assertHasSessions(read, dir) {
  if (read.sessions.length > 0) return
  const details = read.undecodable > 0 ? `，${read.undecodable} 条记录解不开` : ''
  throw new Error(
    `Today 库里没有可导入的会话正文（会话列表在云端，本地只缓存最近打开过的对话）: ${dir}${details}`,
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

const todayConvertOne = (args, path) => (session) => convertTodaySession(session, { ...args, sourcePath: path })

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
  const selection = sessionSelection(args)
  return importMultiSource(ctx, dirTarget, args, {
    registryDir,
    persisted,
    fingerprintKeys,
    selection,
    importFormat: 'today',
    contentSignature: todayFingerprint,
    load: (path) => {
      const read = readTodayDbOrThrow(path)
      assertHasSessions(read, path)
      return convertSessionItems(ctx, read.sessions, {
        path,
        args,
        wanted: selectionSet(selection),
        sourceLabel: 'Today',
        convertOne: todayConvertOne(args, path),
      })
    },
  })
}

// ── dry-run 预览（绕开 registry / decideMulti / 落盘，零副作用）──────────────────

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
  return { total: read.sessions.length, results }
}

/** 库指纹（导入层用）：逐 LevelDB 文件 name + size + mtime。 */
export function todayFingerprint(dir) {
  return levelDbFingerprint(dir)
}
