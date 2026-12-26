// lib/discovery/officeace.mjs — OfficeAce（OfficeClaw）会话发现
//
// 会话单位 = conversation-events/<sha256(threadId)>/ 目录（thread.json + <lo>-<hi>.json 分片）。
// 标题 / cwd / 时间来自同级的 storage.sqlite（office-claw:thread:<threadId> 行）——经
// host.readSessions('officeace', dbPath) 取摘要（读取器在 lib/discovery-host.mjs，见
// DB_SUMMARY_FORMATS）；库缺失 / 读不了时降级：标题回退首个 turn.started 的提问，时间回退
// thread.json.updatedAt / 首事件时间戳。
//
// 目标形态：数据根（conversation-events / 其父 data / 安装目录）、单个线程目录、单个分片文件。

import { join } from 'node:path'
import { normalizeTitle } from '../convert/util.mjs'
import {
  OFFICEACE_THREAD_FILE, OFFICEACE_SHARD_RE, officeaceRoots,
  resolveOfficeaceTarget, listOfficeaceThreadDirs,
} from '../sources/officeace.mjs'
import {
  compositeFingerprint, HEAD_MAX_BYTES, basenameOf, dirnameOf, parseTimeValue, projectFromRecord, makeEntry, emitEach,
} from './common.mjs'
import { probeSource } from './scan-cache.mjs'

// 首分片头部（≤ HEAD_MAX_BYTES 时整读）：取首个 turn.started 的提问与首事件时间戳，
// 作为 storage.sqlite 缺失时的标题 / 创建时间兜底。
async function firstShardMeta(host, shardPath, st) {
  if (!st || st.type !== 'file' || typeof st.size !== 'number' || st.size > HEAD_MAX_BYTES) return null
  let arr
  try {
    arr = JSON.parse(await host.readText(shardPath))
  } catch {
    // 分片不可解析：无兜底标题（该会话仍按 thread.json 列出，转换时会大声报错）
    return null
  }
  if (!Array.isArray(arr)) return null
  let firstUser = null
  let firstTs = null
  for (const e of arr) {
    if (!e || typeof e !== 'object') continue
    if (firstTs === null && typeof e.timestamp === 'number' && Number.isFinite(e.timestamp)) firstTs = e.timestamp
    if (e.kind === 'turn.started' && e.payload && typeof e.payload.content === 'string' && e.payload.content.trim()) {
      firstUser = e.payload.content.trim()
      break
    }
  }
  return { firstUser, firstTs }
}

// 书签命中后的元数据补丁：storage.sqlite 的线程行不在事件分片的书签指纹里（改标题 / 换工作区
// 不会让分片变化），所以命中也要拿本次读到的线程元数据覆盖一遍标题 / cwd / 项目 / 时间。
// 与 scanCursor 的 patchCursorCacheEntries 同口径：只在值真的变了时回写 changed。
function patchThreadMeta(entries, byId) {
  if (!Array.isArray(entries) || entries.length === 0 || byId.size === 0) return { entries, changed: false }
  let changed = false
  const out = []
  for (const entry of entries) {
    if (!entry || entry.format !== 'officeace') { out.push(entry); continue }
    const summary = byId.get(entry.sessionId)
    if (!summary) { out.push(entry); continue }
    const next = { ...entry }
    const title = normalizeTitle(summary.title || '')
    if (title && next.title !== title) { next.title = title; changed = true }
    const cwd = summary.directory || null
    if (next.cwd !== cwd) {
      next.cwd = cwd
      next.project = projectFromRecord(cwd, () => null)
      changed = true
    }
    if (typeof summary.createdAt === 'number' && next.createdAt !== summary.createdAt) { next.createdAt = summary.createdAt; changed = true }
    if (typeof summary.lastActiveAt === 'number' && next.lastActiveAt !== summary.lastActiveAt) { next.lastActiveAt = summary.lastActiveAt; changed = true }
    out.push(next)
  }
  return { entries: out, changed }
}

async function scanOfficeace(host, target, { bm, emit, warn }) {
  const layout = await resolveOfficeaceTarget(host, target)
  if (!layout) return []
  const threadDirs = layout.single ? [layout.single] : await listOfficeaceThreadDirs(host, layout.eventsRoot)
  if (threadDirs.length === 0) return []

  // 线程元数据（title / projectPath / 时间）：storage.sqlite 与 conversation-events 同级
  const dbPath = join(dirnameOf(layout.eventsRoot), 'storage.sqlite')
  let summaries = null
  try {
    if (typeof host.readSessions === 'function') summaries = await host.readSessions('officeace', dbPath)
  } catch (err) {
    // 库打不开 / 锁定：降级为无元数据（仍按事件日志列出会话），并上报警告
    if (typeof warn === 'function') warn(err)
  }
  const byId = new Map((Array.isArray(summaries) ? summaries : []).map((s) => [s.id, s]))

  const out = []
  for (const dir of threadDirs) {
    const threadPath = join(dir, OFFICEACE_THREAD_FILE)
    const tjSt = await host.stat(threadPath)
    if (!tjSt || tjSt.type !== 'file') continue
    let thread = null
    try {
      thread = JSON.parse(await host.readText(threadPath))
    } catch {
      // thread.json 损坏：threadId 回退目录名（sha256），时间回退 mtime
    }
    const entries = await host.readDir(dir)
    const shardEntries = (entries || []).filter((e) => e.type === 'file' && OFFICEACE_SHARD_RE.test(e.name))
    if (shardEntries.length === 0) continue
    const shardPaths = shardEntries.map((e) => e.path || join(dir, e.name)).sort((a, b) => {
      const na = Number(basenameOf(a).split('-')[0]) || 0
      const nb = Number(basenameOf(b).split('-')[0]) || 0
      return na - nb
    })
    const shardStats = []
    for (const p of shardPaths) shardStats.push(await host.stat(p))
    const fp = compositeFingerprint(tjSt, ...shardStats)

    const listed = await probeSource(bm, 'officeace', dir, fp, async () => {
      const threadId = thread && typeof thread.threadId === 'string' && thread.threadId
        ? thread.threadId
        : basenameOf(dir)
      const summary = byId.get(threadId) || null
      let title = normalizeTitle(summary && summary.title ? summary.title : '')
      let firstTs = null
      if (!title) {
        const meta = await firstShardMeta(host, shardPaths[0], shardStats[0])
        if (meta) {
          if (meta.firstUser) title = normalizeTitle(meta.firstUser)
          firstTs = meta.firstTs
        }
      }
      const cwd = summary && summary.directory ? summary.directory : null
      const createdAt = (summary && summary.createdAt) ?? firstTs ?? parseTimeValue(thread && thread.lastTurnStartedAt) ?? undefined
      const lastActiveAt = (summary && summary.lastActiveAt) ?? parseTimeValue(thread && thread.updatedAt) ?? (typeof tjSt.mtimeMs === 'number' ? tjSt.mtimeMs : undefined)
      return [makeEntry({
        format: 'officeace',
        sessionId: threadId,
        title: title || null,
        project: projectFromRecord(cwd, () => null),
        createdAt,
        lastActiveAt,
        sourcePath: dir,
        cwd,
      })]
    }, (hit) => patchThreadMeta(hit, byId))
    out.push(...listed)
    await emitEach(emit, listed)
  }
  return out
}

// ── 来源描述符（注册见 ./registry.mjs；字段契约见该文件头）──────────────────────

export const officeaceSource = {
  format: 'officeace',
  // 线程元数据经 host.readSessions('officeace', storage.sqlite) 取（读取器登记在
  // lib/discovery-host.mjs 的 DB_SUMMARY_READERS，两侧由 test/discovery-registry 对账）
  sessionsFromHost: true,
  roots: (home, env) => officeaceRoots(home, env),
  scan: scanOfficeace,
  // 单文件路径特征：<...>/conversation-events/<64hex>/<lo>-<hi>.json（或 thread.json）
  matchFile: (lower) => /[\\/]conversation-events[\\/][0-9a-f]{64}[\\/][^\\/]+\.json$/.test(lower),
}
