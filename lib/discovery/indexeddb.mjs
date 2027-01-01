// lib/discovery/indexeddb.mjs — Chromium IndexedDB 族的发现：豆包桌面版、Today（Today CN）
//
// 账号级来源里唯一不落在单个文件上的族：库是 `<User Data>/<profile>/IndexedDB/
// <origin>_0.indexeddb.leveldb/` 这个 **LevelDB 目录**（一堆 .ldb/.log 文件）。
// 因此扫描单位是「目录」，指纹取目录内全部文件的 size+mtime 复合签名（LevelDB 会轮换
// 文件名，只 stat 目录看不出内容变化），命中的会话摘要经 host.readSessions 取（读取器在
// lib/sources/doubao.mjs / lib/sources/today.mjs，摘要与导入口径一致：只列本地确实有正文的会话）。

import { join } from 'node:path'
import { doubaoUserDataDirs, findDoubaoDatabases } from '../sources/doubao.mjs'
import { todayUserDataDirs, findTodayDatabases } from '../sources/today.mjs'
import { normalizeTitle } from '../convert/util.mjs'
import { makeEntry, emitEach } from './common.mjs'
import { probeSource } from './scan-cache.mjs'

// 库目录指纹：目录内每个 LevelDB 文件的 name:size:mtime，用 | 连接（与 compositeFingerprint
// 同思路，但文件名清单本身就是签名的一部分）。读不到目录返回空串——空签名与「库被删」等价，
// 书签失效后重扫。
async function indexedDbFingerprint(host, dir) {
  const entries = await host.readDir(dir)
  if (!entries) return ''
  const parts = []
  for (const entry of entries) {
    if (entry.type !== 'file') continue
    const name = entry.name
    if (!name.endsWith('.ldb') && !name.endsWith('.log')) continue
    const path = entry.path || join(dir, name)
    const st = await host.stat(path)
    parts.push(name + ':' + (st ? String(st.size ?? '') + ':' + String(st.mtimeMs ?? '') : '?'))
  }
  return parts.sort().join('|')
}

const doubaoDbDirs = (host, target) => findDoubaoDatabases(host, target)
const todayDbDirs = (host, target) => findTodayDatabases(host, target)

// 族共用扫描骨架：库目录 → 指纹 → host.readSessions(format) → 条目。
async function scanIndexedDbSource(host, target, { bm, emit, format, dirsOf }) {
  const dirs = await dirsOf(host, target)
  const out = []
  for (const dir of dirs) {
    const dirStat = await host.stat(dir)
    if (!dirStat) continue
    const fp = { mtimeMs: await indexedDbFingerprint(host, dir), sizeBytes: 0 }
    const entries = await probeSource(bm, format, dir, fp, async () => {
      const sessions = await host.readSessions(format, dir)
      if (!sessions) return []
      return sessions.map((s) => makeEntry({
        format,
        sessionId: s.id,
        title: normalizeTitle(s.title),
        project: null,
        createdAt: s.createdAt,
        lastActiveAt: s.lastActiveAt,
        sourcePath: dir,
        cwd: null,
      }))
    })
    out.push(...entries)
    await emitEach(emit, entries)
  }
  return out
}

async function scanDoubao(host, target, ctx) {
  return scanIndexedDbSource(host, target, { ...ctx, format: 'doubao', dirsOf: doubaoDbDirs })
}

async function scanToday(host, target, ctx) {
  return scanIndexedDbSource(host, target, { ...ctx, format: 'today', dirsOf: todayDbDirs })
}

// ── 来源描述符（注册与顺序见 ./registry.mjs；字段契约见该文件头）──────────────

export const doubaoSource = {
  format: 'doubao',
  // 摘要读取器在 host 侧（lib/discovery-host.mjs 的 DB_SUMMARY_FORMATS）
  sessionsFromHost: true,
  // 默认根：Windows %LOCALAPPDATA%\Doubao\User Data；macOS/Linux 按 Electron 默认 appData
  roots: (home, env) => doubaoUserDataDirs(home, env),
  scan: scanDoubao,
  // 单文件形态不存在（库是目录），所以不给 matchFile / fileFallback：显式传某库目录或
  // IndexedDB 目录即可发现。
}

export const todaySource = {
  format: 'today',
  // 摘要读取器在 host 侧（lib/discovery-host.mjs 的 DB_SUMMARY_FORMATS）
  sessionsFromHost: true,
  // 默认根：Windows %APPDATA%\Today CN（Launcher 自更新换 versions 目录，userData 不变）；
  // macOS/Linux 按 Electron 默认 appData
  roots: (home, env) => todayUserDataDirs(home, env),
  scan: scanToday,
  // 同豆包：库是目录，无 matchFile / fileFallback，显式传库目录 / IndexedDB 目录 / 应用数据根即可发现。
}
