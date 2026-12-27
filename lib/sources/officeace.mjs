// lib/sources/officeace.mjs — OfficeAce（OfficeClaw）会话读取与导入编排（host 面，非纯函数）
//
// 存储布局（本机 OfficeAce 45.1.0 / 内核 1.7.0 实测；格式契约见 convert/officeace.mjs）：
//   <数据根>/conversation-events/<sha256(threadId)>/
//     thread.json           线程头（threadId / epoch / headV / updatedAt / lastTurnStartedAt …）
//     <lo>-<hi>.json        事件分片（JSON 数组；文件名即 seq 区间，同一线程可有多个分片）
//   <数据根>/storage.sqlite  KV 库（oc_kv_hash 表）：office-claw:thread:<threadId> 行是
//                            线程元数据（title / projectPath / createdAt / lastActiveAt /
//                            preferredModel）——**会话元数据的唯一来源**（事件日志里没有）。
//
// 数据根有两处（应用自己的解析逻辑，见 vvr()/wvr()）：
//   - 用户目录：<OFFICE_CLAW_DATA_DIR 或 ~/.office-claw>/runtime/data/conversation-events
//   - 安装目录（便携安装）：<安装目录>/data/conversation-events（如 S:\apps\llm\app\OfficeAce\data）
// 默认根只覆盖用户目录（可从 home/env 推导）；安装目录无法从 home/env 推导，需显式 path。
// 三种目标形态都收：数据根（conversation-events / 其父 data / 安装目录）、单个线程目录、
// 单个分片文件（thread.json 或 <lo>-<hi>.json）。
//
// 本模块负责：会话列表/摘要（发现层与目录批量共用）、线程元数据（storage.sqlite）、
// 复合 stat 指纹（thread.json + 全部分片）、单会话导入状态机与只读预览。

import { dirname, join } from 'node:path'
import { convertOfficeaceJson } from '../convert/officeace.mjs'
import { isAbsoluteLike } from '../convert/util.mjs'
import { previewConverted, previewEach, runImportBatch, finishConversion, commitSingle } from '../import-core.mjs'
import { listPersistedIds, argsFingerprint } from '../imports.mjs'
import { loadKnownRecord, singleShortPathChecked, compositeStat } from '../import-state.mjs'
import { collectSessionDirs } from '../import-batch.mjs'
import { readOptionalDb, columnsOf, hasTable } from './sqlite.mjs'

export const OFFICEACE_THREAD_FILE = 'thread.json'
export const OFFICEACE_SHARD_RE = /^\d+-\d+\.json$/
export const OFFICEACE_EVENTS_DIR = 'conversation-events'

/**
 * 默认数据根（conversation-events 目录）。与应用的用户目录口径一致：
 * 基准目录 = OFFICE_CLAW_DATA_DIR（绝对路径）或 ~/.office-claw，其下 runtime/data/conversation-events。
 * 便携安装的 <安装目录>/data/conversation-events 无法从 home/env 推导，由显式 path 覆盖。
 */
export function officeaceRoots(home, env = process.env) {
  const envBase = typeof env.OFFICE_CLAW_DATA_DIR === 'string' ? env.OFFICE_CLAW_DATA_DIR.trim() : ''
  const base = envBase && isAbsoluteLike(envBase) ? envBase : (home ? join(home, '.office-claw') : '')
  if (!base) return []
  return [join(base, 'runtime', 'data', OFFICEACE_EVENTS_DIR)]
}

/** 路径 → 线程目录（分片文件 / thread.json 取其父目录；目录原样返回）。 */
export function officeaceThreadDirOf(sourcePath) {
  const p = String(sourcePath ?? '').replace(/[\\/]+$/, '')
  const base = p.split(/[\\/]/).pop() || ''
  if (base === OFFICEACE_THREAD_FILE || OFFICEACE_SHARD_RE.test(base)) return dirname(p)
  return p
}

/** 会话目录判定：目录含 thread.json（发现层与 dirSingle 共用同一口径）。 */
export async function officeaceIsSessionDir(hostOrCtx, dir) {
  const dirPath = typeof dir === 'string' ? dir : (dir.displayPath || hostOrCtx.fs?.processPath(dir))
  const p = join(dirPath, OFFICEACE_THREAD_FILE)
  const st = hostOrCtx.stat ? await hostOrCtx.stat(p) : await hostOrCtx.fs.stat(await hostOrCtx.fs.resolve(p))
  return Boolean(st && st.type === 'file')
}

// ── storage.sqlite（线程元数据）──────────────────────────────────────────────

/**
 * storage.sqlite → 线程摘要数组 [{ id, title, directory, createdAt, lastActiveAt, model }]。
 * 只读打开（sources/sqlite.mjs 的 readOptionalDb）：文件不存在 / 非 SQLite / 无 oc_kv_hash 表
 * → null（发现层按「无元数据」降级）；表在但无线程行 → []。线程行 = oc_kv_hash 里
 * key 形如 office-claw:thread:<threadId> 的 hash（排除 :activity 活动行）。
 */
export function readOfficeaceThreadSummaries(dbPath) {
  return readOptionalDb(dbPath, (db) => {
    if (!hasTable(db, 'oc_kv_hash')) return null
    const cols = columnsOf(db, 'oc_kv_hash')
    if (!cols.has('key') || !cols.has('field') || !cols.has('value')) return null
    let rows
    try {
      rows = db.prepare("SELECT key, field, value FROM oc_kv_hash WHERE key LIKE 'office-claw:thread:%'").all()
    } catch {
      // 表存在但 schema 漂移（列类型/约束不符）：按「不是该库」处理
      return null
    }
    const byId = new Map()
    for (const r of rows) {
      // 线程 id 只要以 thread_ 开头且不匹配 :activity 这类子键就收；连字符、下划线都可能出现在真实 id 中
      const m = /^office-claw:thread:(thread_[^:]+)$/.exec(String(r.key))
      if (!m) continue
      let fields = byId.get(m[1])
      if (!fields) { fields = {}; byId.set(m[1], fields) }
      fields[String(r.field)] = r.value
    }
    const num = (v) => {
      const n = Number(v)
      return Number.isFinite(n) && n > 0 ? n : undefined
    }
    return [...byId.entries()].map(([id, f]) => ({
      id,
      title: typeof f.title === 'string' ? f.title : '',
      directory: typeof f.projectPath === 'string' && f.projectPath ? f.projectPath : null,
      createdAt: num(f.createdAt),
      lastActiveAt: num(f.lastActiveAt),
      model: typeof f.preferredModel === 'string' && f.preferredModel ? f.preferredModel : null,
    }))
  })
}

// ── 目录 / 文件列举（host 面：发现层与目录批量共用）──────────────────────────

async function hostIsDir(host, p) {
  const st = await host.stat(p)
  return Boolean(st && st.type === 'directory')
}

/**
 * 把目标解析成「conversation-events 根」与（可选）单个线程目录。
 * 目标可为：数据根 / 数据根的父目录（data）/ 安装目录 / 单个线程目录 / 单个分片文件。
 */
export async function resolveOfficeaceTarget(host, target) {
  const st = await host.stat(target)
  if (!st) return null
  if (st.type === 'file') {
    const base = String(target).split(/[\\/]/).pop() || ''
    if (base === OFFICEACE_THREAD_FILE || OFFICEACE_SHARD_RE.test(base)) {
      const dir = officeaceThreadDirOf(target)
      return { eventsRoot: dirname(dir), single: dir }
    }
    return null
  }
  if (await host.stat(join(target, OFFICEACE_THREAD_FILE))) {
    return { eventsRoot: dirname(target), single: target }
  }
  if (await hostIsDir(host, join(target, OFFICEACE_EVENTS_DIR))) {
    return { eventsRoot: join(target, OFFICEACE_EVENTS_DIR) }
  }
  if (await hostIsDir(host, join(target, 'data', OFFICEACE_EVENTS_DIR))) {
    return { eventsRoot: join(target, 'data', OFFICEACE_EVENTS_DIR) }
  }
  return { eventsRoot: target }
}

/** 事件根下的线程目录（含 thread.json 的子目录）。 */
export async function listOfficeaceThreadDirs(host, eventsRoot) {
  const entries = await host.readDir(eventsRoot)
  if (!entries) return []
  const out = []
  for (const e of entries) {
    if (e.type !== 'directory') continue
    const dir = e.path || join(eventsRoot, e.name)
    const st = await host.stat(join(dir, OFFICEACE_THREAD_FILE))
    if (st && st.type === 'file') out.push(dir)
  }
  return out
}

// ── 线程读取（host 面：导入与预览）──────────────────────────────────────────

async function readThreadJsonCtx(ctx, dir) {
  try {
    return JSON.parse(await ctx.fs.readText(await ctx.fs.resolve(join(dir, OFFICEACE_THREAD_FILE))))
  } catch {
    // thread.json 缺失 / 损坏：无线程头，标题与 id 回退到目录名 / storage.sqlite
    return null
  }
}

/** 线程目录内的分片文件名（按首 seq 升序）。 */
function shardOrder(a, b) {
  const na = Number(String(a).split('-')[0]) || 0
  const nb = Number(String(b).split('-')[0]) || 0
  return na - nb
}

async function listShardEntries(ctx, dir) {
  let entries
  try {
    entries = await ctx.fs.listDir(await ctx.fs.resolve(dir))
  } catch {
    // 目录不存在 / 不可读：无分片，转换器会按空会话处理
    return []
  }
  return entries
    .filter((e) => e.type === 'file' && OFFICEACE_SHARD_RE.test(e.name))
    .sort((a, b) => shardOrder(a.name, b.name))
}

/** 分片内容合并成一份事件数组文本（converter 的输入）。 */
export async function readOfficeaceEventsText(ctx, dir) {
  const shards = await listShardEntries(ctx, dir)
  const all = []
  for (const s of shards) {
    const text = await ctx.fs.readText(s.target)
    let arr
    try {
      arr = JSON.parse(text)
    } catch (err) {
      throw new Error('OfficeAce 事件分片不是合法 JSON：' + s.name + '（' + String((err && err.message) || err) + '）')
    }
    if (!Array.isArray(arr)) throw new Error('OfficeAce 事件分片顶层不是数组：' + s.name)
    all.push(...arr)
  }
  return JSON.stringify(all)
}

/** 会话复合 stat：thread.json + 全部分片（任一变化都要触发重读）。 */
export async function officeaceStat(ctx, dir) {
  const targets = [await ctx.fs.resolve(join(dir, OFFICEACE_THREAD_FILE))]
  for (const s of await listShardEntries(ctx, dir)) targets.push(s.target)
  return compositeStat(ctx, targets)
}

/** 导入参数派生：thread.json 的 threadId + storage.sqlite 的线程元数据（标题 / cwd / 时间 / 模型）。 */
export async function officeaceDeriveArgs(ctx, target) {
  const sourcePath = target.displayPath || ctx.fs.processPath(target)
  const dir = officeaceThreadDirOf(sourcePath)
  const thread = await readThreadJsonCtx(ctx, dir)
  const threadId = thread && typeof thread.threadId === 'string' && thread.threadId ? thread.threadId : null
  let summary = null
  if (threadId) {
    // storage.sqlite 与 conversation-events 同级（<数据根>/storage.sqlite）
    const dbPath = join(dirname(dirname(dir)), 'storage.sqlite')
    const summaries = readOfficeaceThreadSummaries(dbPath)
    if (Array.isArray(summaries)) summary = summaries.find((s) => s.id === threadId) || null
  }
  return {
    officeaceId: threadId || undefined,
    title: summary && summary.title ? summary.title : undefined,
    cwd: summary && summary.directory ? summary.directory : undefined,
    createdAt: summary ? summary.createdAt : undefined,
    model: summary && summary.model ? summary.model : undefined,
  }
}

// ── 导入状态机 / 预览 ───────────────────────────────────────────────────────

export async function importOfficeaceSession(ctx, target, args, { registryDir, persisted, fingerprintKeys = [] } = {}) {
  const sourcePath = target.displayPath || ctx.fs.processPath(target)
  const dir = officeaceThreadDirOf(sourcePath)
  const merged = { ...args, ...(await officeaceDeriveArgs(ctx, target)) }
  const stat = await officeaceStat(ctx, dir)
  const state = await loadKnownRecord(ctx, dir, { registryDir, persisted })
  const fingerprint = argsFingerprint(args, fingerprintKeys)
  const skip = await singleShortPathChecked(ctx, state.known, merged, fingerprint, stat, { registryDir, sourcePath: dir })
  if (skip) return skip

  const raw = await readOfficeaceEventsText(ctx, dir)
  const out = await finishConversion(ctx, convertOfficeaceJson(raw, { ...merged, sourcePath: dir }), merged, { sourcePath: dir, sourceLabel: 'OfficeAce' })
  return commitSingle(ctx, out, { ...state, stat, args: merged, fingerprint, sourcePath: dir, importFormat: 'officeace', registryDir })
}

export function importOfficeaceFile(ctx, target, args, options = {}) {
  return importOfficeaceSession(ctx, target, args, options)
}

export async function importOfficeaceDirectory(ctx, dirTarget, args, options = {}) {
  const sessions = []
  if (await officeaceIsSessionDir(ctx, dirTarget)) sessions.push(dirTarget)
  else await collectSessionDirs(ctx, dirTarget, sessions, args.recursive !== false, (sub) => officeaceIsSessionDir(ctx, sub))
  const persisted = options.persisted ?? await listPersistedIds(ctx)
  return runImportBatch(ctx, sessions,
    (target) => importOfficeaceSession(ctx, target, args, { ...options, persisted }),
    { registryDir: options.registryDir, skipReason: () => 'not an OfficeAce session (no user turns)' })
}

export async function previewOfficeaceSession(ctx, target, args) {
  const sourcePath = target.displayPath || ctx.fs.processPath(target)
  const dir = officeaceThreadDirOf(sourcePath)
  const derived = await officeaceDeriveArgs(ctx, target)
  const raw = await readOfficeaceEventsText(ctx, dir)
  return previewConverted(convertOfficeaceJson(raw, { ...args, ...derived, sourcePath: dir }), args)
}

export function previewOfficeaceFile(ctx, target, args) {
  return previewOfficeaceSession(ctx, target, args)
}

export async function previewOfficeaceDirectory(ctx, dirTarget, args) {
  const sessions = []
  if (await officeaceIsSessionDir(ctx, dirTarget)) sessions.push(dirTarget)
  else await collectSessionDirs(ctx, dirTarget, sessions, args.recursive !== false, (sub) => officeaceIsSessionDir(ctx, sub))
  return previewEach(ctx, sessions, (target) => previewOfficeaceSession(ctx, target, args))
}
