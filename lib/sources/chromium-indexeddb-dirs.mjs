// lib/sources/chromium-indexeddb-dirs.mjs — Chromium IndexedDB 库目录定位的两来源共用骨架
//
// 豆包（lib/sources/doubao.mjs）与 Today（lib/sources/today.mjs）的库都是 Chromium
// IndexedDB 的 LevelDB **目录**（`<origin>_0.indexeddb.leveldb/`），定位逻辑只差三样：
// 目录名后缀、主窗口 origin 前缀、以及 userData 下 profile 层的深浅（都靠向下最多两层兜住）。
// 因此目录筛选（按 origin 前缀优先排序）、目标路径解析（库目录 / IndexedDB / 数据根或
// profile）、`filterExisting`、`idbDirsUnder` 与 ctx.fs → host 适配都只留这一份。
//
// 失败要大声（docs/architecture.md D4）：调用方所需的报错路径完全一致——定位不到库时返回
// 空数组，由来源层按原目标路径大声报错，不返回空成功。

import { join } from 'node:path'
import { levelDbFiles } from './chromium-indexeddb.mjs'

/** Chromium IndexedDB 库目录名后缀。 */
export const CHROMIUM_INDEXEDDB_SUFFIX = '.indexeddb.leveldb'

/**
 * 在 IndexedDB 目录下枚举候选库目录（按 `preferredPrefix` 优先排序）。
 * 结构：`<...>/IndexedDB/<origin>_0.indexeddb.leveldb/`。
 * `originPrefix` 为空时匹配全部 IndexedDB 目录；`preferredPrefix` 缺省与它相同。
 */
export function indexedDbDirs(entries, { suffix = CHROMIUM_INDEXEDDB_SUFFIX, originPrefix = '', preferredPrefix = originPrefix } = {}) {
  const dirs = []
  for (const entry of Array.isArray(entries) ? entries : []) {
    const path = entry && (entry.path || entry.name)
    if (!path) continue
    const base = String(entry.name ?? String(path).split(/[\\/]/).pop())
    if (!base.endsWith(suffix)) continue
    if (originPrefix && !base.startsWith(originPrefix)) continue
    dirs.push({ path, name: base })
  }
  // 主窗口库排最前：它才是会话正文所在，别的窗口库只在主库缺席时兜底。
  // 按**目录名**排，不看路径（路径只有末段是库名，其余部分与窗口无关）。
  if (preferredPrefix) {
    dirs.sort((a, b) => Number(!a.name.startsWith(preferredPrefix)) - Number(!b.name.startsWith(preferredPrefix)))
  }
  return dirs.map((d) => d.path)
}

/**
 * 从一个目标路径（用户数据根 / profile / IndexedDB 目录 / 具体库目录）解析出库目录。
 * host = { stat, readDir }（与发现层同形）。
 */
export async function findIndexedDbDatabases(host, target, options = {}) {
  const { suffix = CHROMIUM_INDEXEDDB_SUFFIX } = options
  const st = await host.stat(target)
  if (!st) return []
  if (st.type === 'file') return []
  const base = String(target).split(/[\\/]/).filter(Boolean).pop() || ''
  // 直接给了某个库目录
  if (base.endsWith(suffix)) {
    const files = levelDbFiles(target)
    return files.length > 0 ? [target] : []
  }
  // 给了 IndexedDB 目录：枚举其中的库
  if (base === 'IndexedDB') {
    const entries = await host.readDir(target)
    return filterExisting(host, indexedDbDirs(entries, options))
  }
  // 给了 profile 或用户数据根：向下最多两层找 IndexedDB（兼容无 profile 层的 Today）
  const found = []
  const seen = new Set()
  for (const dir of await filterExisting(host, await idbDirsUnder(host, target, 0, options))) {
    if (!seen.has(dir)) {
      seen.add(dir)
      found.push(dir)
    }
  }
  return found
}

// 向下找 IndexedDB 目录（最多两层：<root>/<profile>/IndexedDB），返回扁平路径清单。
async function idbDirsUnder(host, dir, depth, options) {
  if (depth > 2) return []
  const entries = await host.readDir(dir)
  if (!entries) return []
  const out = []
  for (const entry of entries) {
    if (entry.type !== 'directory') continue
    const path = entry.path || join(dir, entry.name)
    if (entry.name === 'IndexedDB') {
      out.push(...indexedDbDirs(await host.readDir(path) ?? [], options))
      continue
    }
    out.push(...await idbDirsUnder(host, path, depth + 1, options))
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

/** 把 ctx.fs 适配成 findIndexedDbDatabases 需要的 host 形状。 */
export function chromiumIndexedDbHostOf(ctx) {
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
