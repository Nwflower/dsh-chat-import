// lib/sources/autoclaw.mjs — AutoClaw（zwork 桌面端）runtime.sqlite 读取与导入编排（host 面）
//
// AutoClaw 把会话正文写进 Electron userData 的按账户库：
//   <userData>/accounts/<sha256(账户id)>/runtime/runtime.sqlite（WAL，必须带 -wal 边车一起读）
//   旧布局回退 <userData>/runtime/runtime.sqlite（应用自己的扫描器同款两路，main.cjs 可证）
// userData 名按发行通道派生：AutoClaw / AutoClaw-official / AutoClaw-oversea-official（bootstrap
// 里 `<product>[-<channel>]`、海外再加 `oversea-` 前缀的规则），三个都进默认根，重复导入由
// imports registry 按源路径幂等挡住。应用自己的 ZWORK_USER_DATA（非空绝对路径）替换三通道默认根；
// 显式 path 即可指到任意库/目录/数据根。
//
// 库内 schema（实测 runtime.sqlite 106 表，会话相关见 lib/convert/autoclaw.mjs 文件头）：
//   work_sessions（title/created_at/updated_at/deleted_at/workspace_id）
//   neutral_session_entries（entry_type CHECK 九种 + payload JSON + session_seq + run_id）
//   work_runs（accept_order/status/workspace_root）· work_workspace_folders（folder_path is_primary）
// 列自适应统一走 sources/sqlite.mjs：签名不符 / 文件读不到 → null（发现层按「无此库」处理）；
// 读一半抛错照常上抛（导入路径大声报错）。deleted_at 非空的会话是回收站墓碑，不列不导。
//
// 中间会话 JSON（转换器消费）由 readAutoclawDb 逐会话组装：entries 按 session_seq 升序、
// committed_at 折算毫秒、payload 解析失败保留 data:null（转换器计入 unknownEvents）。
import { join } from 'node:path'
import {
  convertAutoclawJson,
  AUTOCLAW_DB_NAME,
  AUTOCLAW_RUNTIME_DIR,
  AUTOCLAW_ACCOUNTS_DIR,
} from '../convert/index.mjs'
import { sessionSelection } from '../import-state.mjs'
import { importMultiSource, convertSessionItems, previewSessionSet, selectionSet } from '../import-core.mjs'
import { readOptionalDb, openReadOnly, closeQuietly, columnsOf, tableNames } from './sqlite.mjs'
import { beginRegistryBatch, endRegistryBatch, listPersistedIds } from '../imports.mjs'
import { createBatchTally, tallyBatch, batchSummary, failedItem } from '../import-batch.mjs'

// 路径常量与 userData 解析住在 lib/convert/autoclaw.mjs（纯函数，发现层 defaultRoots 与这里
// 共用同一份）；re-export 保持本文件既有导出面（测试 / 调用方经这里取）。
export { AUTOCLAW_DB_NAME, AUTOCLAW_RUNTIME_DIR, AUTOCLAW_ACCOUNTS_DIR }

// ── 库定位（发现层与导入层共用的唯一枚举）──────────────────────────────────
// 库文件本身 + 三种目录形态：
//   ① <userData> 根：legacy <userData>/runtime/runtime.sqlite 与
//      accounts/<账户>/runtime/runtime.sqlite **并列枚举**（旧布局存在不代表没有账户库）；
//   ② 账户目录：<账户>/runtime/runtime.sqlite；
//   ③ runtime 目录 / 库直接放在目标目录（拷出的单库）。
// 返回去重保序的库路径字符串数组（runtime / 单库在前，账户库按目录名升序）。
// host = { stat, readDir }（与发现层同形）；导入侧经 autoclawFsHost 适配 ctx.fs。
export async function listAutoclawDbPaths(host, target) {
  const out = []
  const seen = new Set()
  const add = async (p) => {
    if (seen.has(p)) return
    const st = await host.stat(p)
    if (st && st.type === 'file') { seen.add(p); out.push(p) }
  }
  const st = await host.stat(target)
  if (!st) return out
  if (st.type === 'file') {
    await add(target)
    return out
  }
  await add(join(target, AUTOCLAW_RUNTIME_DIR, AUTOCLAW_DB_NAME))
  await add(join(target, AUTOCLAW_DB_NAME))
  const accountsPath = join(target, AUTOCLAW_ACCOUNTS_DIR)
  const accounts = await host.readDir(accountsPath)
  if (accounts) {
    const dirs = accounts
      .filter((e) => e.type === 'directory')
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    for (const entry of dirs) {
      const accPath = entry.path || join(accountsPath, entry.name)
      await add(join(accPath, AUTOCLAW_RUNTIME_DIR, AUTOCLAW_DB_NAME))
    }
  }
  return out
}

// ctx.fs → { stat, readDir } 适配（与 lib/sources/trae.mjs 的 findTraeDatabases 同形）。
function autoclawFsHost(ctx) {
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
          path: entry.target && (entry.target.displayPath || ctx.fs.processPath(entry.target)),
        }))
      } catch {
        return null
      }
    },
  }
}

async function statFile(ctx, path) {
  try {
    const target = await ctx.fs.resolve(path)
    const st = await ctx.fs.stat(target)
    return st && st.type === 'file' ? target : null
  } catch {
    // 无权限 / 不存在：探测性枚举按缺失处理（显式指到坏库的导入路径另有大声报错）
    return null
  }
}

/** 目录目标 → 目标库 target 数组（枚举本体与发现层 scanAutoclaw 共用 listAutoclawDbPaths）。 */
export async function autoclawDbTargets(ctx, dirTarget) {
  const dirPath = dirTarget.displayPath || ctx.fs.processPath(dirTarget)
  const paths = await listAutoclawDbPaths(autoclawFsHost(ctx), dirPath)
  const out = []
  const seen = new Set()
  for (const p of paths) {
    const t = await statFile(ctx, p)
    if (!t) continue
    const key = t.displayPath || ctx.fs.processPath(t)
    if (!seen.has(key)) { seen.add(key); out.push(t) }
  }
  return out
}

// ── SQLite 读取 ─────────────────────────────────────────────────────────────

function isoMs(value) {
  if (typeof value !== 'string') return null
  const n = Date.parse(value)
  return Number.isFinite(n) ? n : null
}

/** 会话库签名：两张必需表 + 关键列齐全（列自适应，缺列按旧版/异形库拒绝）。 */
function layoutOf(db) {
  const tables = tableNames(db)
  if (!tables.has('neutral_session_entries') || !tables.has('work_sessions')) return null
  const ecols = columnsOf(db, 'neutral_session_entries')
  if (!['session_id', 'entry_id', 'session_seq', 'entry_type', 'payload', 'committed_at'].every((c) => ecols.has(c))) return null
  const scols = columnsOf(db, 'work_sessions')
  if (!scols.has('session_id')) return null
  return {
    ecols, scols,
    hasRuns: tables.has('work_runs') && columnsOf(db, 'work_runs').has('run_id'),
    rcols: tables.has('work_runs') ? columnsOf(db, 'work_runs') : new Set(),
    hasFolders: tables.has('work_workspace_folders'),
  }
}

// 会话行（按更新时间**数值**升序）。deleted_at 非空的回收站墓碑不列不导；缺 deleted_at 列的旧库
// 无法判定 → 照列（宁可多列不误删）。
// 定序在 JS 侧用 isoMs 折算毫秒比较，不在 SQL 里 ORDER BY updated_at：updated_at 是无格式约束的
// TEXT 列，SQL 按文本字典序排——实测真库两副本 100% 定宽 UTC `...Z` 串（文本序=时间序），但列
// 契约不排除带偏移 / 空格分隔的异体写法，那些形态下文本序与真实时间错位（deja autoclaw B 节同源
// 毛病的 JS 对应形状）。不可折算 / 缺列的行按 0（最早）计，同刻并列按 session_id 定序，可复现。
function sessionRows(db, sig) {
  const cols = ['session_id']
  if (sig.scols.has('title')) cols.push('title')
  if (sig.scols.has('created_at')) cols.push('created_at')
  if (sig.scols.has('updated_at')) cols.push('updated_at')
  if (sig.scols.has('deleted_at')) cols.push('deleted_at')
  if (sig.scols.has('workspace_id')) cols.push('workspace_id')
  return db.prepare('SELECT ' + cols.join(', ') + ' FROM work_sessions').all()
    .filter((r) => typeof r.session_id === 'string' && r.session_id && !r.deleted_at)
    .sort((a, b) => ((isoMs(a.updated_at) ?? 0) - (isoMs(b.updated_at) ?? 0))
      || (a.session_id < b.session_id ? -1 : a.session_id > b.session_id ? 1 : 0))
}

function entriesOf(db, sig, sessionId) {
  const runCol = sig.ecols.has('run_id') ? 'run_id' : 'NULL AS run_id'
  const parentCol = sig.ecols.has('parent_entry_id') ? 'parent_entry_id' : 'NULL AS parent_entry_id'
  return db.prepare('SELECT entry_id, session_seq, entry_type, payload, committed_at, ' + runCol + ', ' + parentCol
    + ' FROM neutral_session_entries WHERE session_id = ? ORDER BY session_seq').all(sessionId)
}

function runsOf(db, sig, sessionId) {
  if (!sig.hasRuns) return []
  const cols = ['run_id']
  if (sig.rcols.has('status')) cols.push('status')
  if (sig.rcols.has('workspace_root')) cols.push('workspace_root')
  const order = sig.rcols.has('accept_order') ? 'accept_order, run_id' : 'run_id'
  return db.prepare('SELECT ' + cols.join(', ') + ' FROM work_runs WHERE session_id = ? ORDER BY ' + order).all(sessionId)
}

// 会话 cwd：run.workspace_root 首个非空 → work_workspace_folders 主目录 → null。
function sessionCwd(db, sig, runRows, workspaceId) {
  for (const r of runRows) {
    if (typeof r.workspace_root === 'string' && r.workspace_root) return r.workspace_root
  }
  return primaryFolder(db, sig, workspaceId)
}

function primaryFolder(db, sig, workspaceId) {
  if (!sig.hasFolders || typeof workspaceId !== 'string' || !workspaceId) return null
  try {
    const row = db.prepare('SELECT folder_path FROM work_workspace_folders WHERE workspace_id = ? ORDER BY is_primary DESC, folder_path LIMIT 1').get(workspaceId)
    return row && typeof row.folder_path === 'string' && row.folder_path ? row.folder_path : null
  } catch {
    // 列集超预期（旧库无 is_primary 等）：目录留空，不影响发现/导入
    return null
  }
}

function mapEntry(row) {
  let data = null
  try {
    const payload = JSON.parse(row.payload)
    if (payload && typeof payload === 'object' && payload.data && typeof payload.data === 'object') data = payload.data
  } catch {
    // payload 非 JSON（坏行）：data 留 null，转换器计入 unknownEvents，不静默
  }
  return {
    seq: Number.isFinite(row.session_seq) ? row.session_seq : null,
    entryId: typeof row.entry_id === 'string' ? row.entry_id : null,
    runId: typeof row.run_id === 'string' ? row.run_id : null,
    type: typeof row.entry_type === 'string' ? row.entry_type : null,
    time: isoMs(row.committed_at),
    data,
  }
}

/** 会话库 → 完整中间会话数组（导入/预览用）。非目标库 / 读不到 → null。 */
export function readAutoclawDb(dbPath) {
  return readOptionalDb(dbPath, layoutOf, (db, sig) => sessionRows(db, sig).map((row) => {
    const runRows = runsOf(db, sig, row.session_id)
    return {
      id: row.session_id,
      title: typeof row.title === 'string' ? row.title : '',
      cwd: sessionCwd(db, sig, runRows, row.workspace_id),
      createdAt: isoMs(row.created_at),
      updatedAt: isoMs(row.updated_at),
      runs: runRows.map((r) => ({ runId: r.run_id, status: typeof r.status === 'string' ? r.status : null })),
      entries: entriesOf(db, sig, row.session_id).map(mapEntry),
    }
  }))
}

/** 会话库 → 顶层摘要（发现层用；不读 payload 正文）。非目标库 → null；损坏库 → 抛错。 */
export function readAutoclawDbSummaries(dbPath) {
  // readOptionalDb 会把「非 SQLite / 损坏」的 probe 异常一并吞成 null；而 discovery 的
  // probeSource 会把 null 写进书签，导致损坏账户被当成「不是本源」长期静默跳过、无法告警。
  // 因此这里自己管句柄：文件打不开 / 非 SQLite → null（无此库）；文件是 SQLite 但页损坏 →
  // 上抛，交给 scanAutoclaw 的单账户失败隔离报 warning。
  let db
  try {
    db = openReadOnly(dbPath)
  } catch {
    return null
  }
  try {
    const sig = layoutOf(db)
    if (!sig) return null
    return sessionRows(db, sig).map((row) => {
      let directory = null
      if (sig.hasRuns) {
        try {
          const order = sig.rcols.has('accept_order') ? 'accept_order' : 'run_id'
          const r = db.prepare("SELECT workspace_root FROM work_runs WHERE session_id = ? AND workspace_root IS NOT NULL AND workspace_root <> '' ORDER BY " + order + ' LIMIT 1').get(row.session_id)
          if (r && typeof r.workspace_root === 'string') directory = r.workspace_root
        } catch {
          // 旧库无 workspace_root 列：回退 folders（下方）
        }
      }
      if (!directory) directory = primaryFolder(db, sig, row.workspace_id)
      return {
        id: row.session_id,
        title: typeof row.title === 'string' ? row.title : '',
        directory,
        createdAt: isoMs(row.created_at),
        lastActiveAt: isoMs(row.updated_at),
      }
    })
  } finally {
    closeQuietly(db)
  }
}

const NOT_AUTOCALW_MSG = '不是 AutoClaw 会话库（缺 neutral_session_entries / work_sessions 或关键列不齐）: '

function readOrThrow(path) {
  const sessions = readAutoclawDb(path)
  if (!sessions) throw new Error(NOT_AUTOCALW_MSG + path)
  return sessions
}

const convertOne = (args, path) => (session) => convertAutoclawJson(JSON.stringify(session), { ...args, sourcePath: path })

// ── 导入编排（单库多会话恒批量；短路径 / WAL / 选择性补导走 importMultiSource）──

export async function importAutoclawFile(ctx, target, args, { registryDir, persisted, fingerprintKeys = [] } = {}) {
  const selection = sessionSelection(args)
  // 参数指纹键由 spec 给（autoclaw 走 fullHistoryOpts，fullHistory 已在其中，见
  // lib/tools/import-sources.mjs）：这里不再自行叠加，避免与通用逻辑重复。
  return importMultiSource(ctx, target, args, {
    registryDir, persisted, fingerprintKeys, sqlite: true, selection, importFormat: 'autoclaw',
    load: (path) => convertSessionItems(ctx, readOrThrow(path), {
      path, args, wanted: selectionSet(selection), sourceLabel: 'autoclaw', convertOne: convertOne(args, path),
    }),
  })
}

// 目录导入：枚举候选库逐库导入；单库读失败隔离为该库的 failed 条目，不拖垮其余库
//（对齐 teleagent 多账户失败隔离）。目标里一个库都没有 → 大声报缺库（不静默空批）。
export async function importAutoclawDirectory(ctx, dirTarget, args, options = {}) {
  const opts = { ...options }
  const targets = await autoclawDbTargets(ctx, dirTarget)
  if (targets.length === 0) {
    const dirPath = dirTarget.displayPath || ctx.fs.processPath(dirTarget)
    throw new Error(NOT_AUTOCALW_MSG + dirPath + '（目录下没有 accounts/<账户>/runtime/' + AUTOCLAW_DB_NAME + '）')
  }
  if (targets.length === 1) return importAutoclawFile(ctx, targets[0], args, opts)
  const persisted = opts.persisted ?? await listPersistedIds(ctx)
  const results = []
  const tally = createBatchTally()
  let total = 0
  beginRegistryBatch(opts.registryDir)
  try {
    for (const dbTarget of targets) {
      const dbPath = dbTarget.displayPath || ctx.fs.processPath(dbTarget)
      try {
        const result = await importAutoclawFile(ctx, dbTarget, args, { ...opts, persisted })
        total += typeof result.total === 'number' ? result.total : 0
        tallyBatch(tally, result)
        results.push(...(result.results || []))
      } catch (error) {
        tally.failed++
        results.push(failedItem(dbPath, error))
      }
    }
  } finally {
    await endRegistryBatch()
  }
  return batchSummary(tally, total, results)
}

// ── dry-run 预览（与正式导入同源的只读重演，零副作用）────────────────────────

export async function previewAutoclawFile(ctx, target, args) {
  const path = target.displayPath || ctx.fs.processPath(target)
  const sessions = readOrThrow(path)
  const results = previewSessionSet(sessions, {
    path, args, wanted: selectionSet(sessionSelection(args)), sourceLabel: 'autoclaw',
    convertOne: convertOne(args, path),
  })
  return { total: sessions.length, results }
}

export async function previewAutoclawDirectory(ctx, dirTarget, args) {
  const targets = await autoclawDbTargets(ctx, dirTarget)
  if (targets.length === 0) {
    const dirPath = dirTarget.displayPath || ctx.fs.processPath(dirTarget)
    throw new Error(NOT_AUTOCALW_MSG + dirPath + '（目录下没有 accounts/<账户>/runtime/' + AUTOCLAW_DB_NAME + '）')
  }
  if (targets.length === 1) return previewAutoclawFile(ctx, targets[0], args)
  const results = []
  let total = 0
  for (const dbTarget of targets) {
    const dbPath = dbTarget.displayPath || ctx.fs.processPath(dbTarget)
    try {
      const preview = await previewAutoclawFile(ctx, dbTarget, args)
      total += preview.total
      results.push(...preview.results)
    } catch (error) {
      results.push(failedItem(dbPath, error))
    }
  }
  return { total, results }
}
