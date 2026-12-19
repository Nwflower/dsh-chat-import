// lib/runtime/node-host.mjs — 独立 Node 运行时发现宿主（零 DSH 依赖）
//
// 为 MCP Server、CLI（scan / read / handoff）与外部智能体插件提供与 DSH discovery-host
// 同构的文件系统与 SQLite 摘要发现能力，完全基于 node:fs/promises + node:sqlite。

import { createReadStream } from 'node:fs'
import { open, readdir, readFile, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { setImmediate as nextMacrotask } from 'node:timers/promises'
import { TextDecoder } from 'node:util'
import { discoverSessions } from '../discovery.mjs'
import { DB_SUMMARY_READERS } from '../sources/db-summaries.mjs'
import { decodeZstdTextSync, isZstdName, readZstdPrefix } from '../zstd.mjs'

function decodeUtf8Window(bytes, startsMidFile) {
  const buf = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)
  let start = 0
  if (startsMidFile) {
    while (start < buf.length && start < 3 && (buf[start] & 0xC0) === 0x80) start++
  }
  return new TextDecoder('utf-8').decode(buf.subarray(start))
}

/**
 * 构造基于纯 Node.js 的 discoverSessions host。
 * @param {object} [options] { home?, env? }
 */
export function makeNodeDiscoveryHost({ home = homedir(), env = process.env } = {}) {
  return {
    home,
    env,
    async stat(path) {
      try {
        const info = await stat(path)
        return {
          type: info.isDirectory() ? 'directory' : info.isFile() ? 'file' : 'other',
          size: info.size,
          mtimeMs: info.mtimeMs,
        }
      } catch {
        // 缺失或无权限按不存在处理，发现层跳过该路径
        return null
      }
    },
    async readHead(path, maxBytes) {
      const cap = Number.isFinite(maxBytes) && maxBytes > 0 ? maxBytes : 256 * 1024
      try {
        if (isZstdName(path)) return await readZstdPrefix(path, cap)
        const handle = await open(path, 'r')
        try {
          const buf = Buffer.allocUnsafe(cap)
          const { bytesRead } = await handle.read(buf, 0, cap, 0)
          return buf.subarray(0, bytesRead).toString('utf8')
        } finally {
          await handle.close()
        }
      } catch {
        return null
      }
    },
    async readTail(path, maxBytes) {
      const cap = Number.isFinite(maxBytes) && maxBytes > 0 ? maxBytes : 64 * 1024
      try {
        if (isZstdName(path)) return null
        const info = await stat(path)
        const offset = Math.max(0, info.size - cap)
        const len = Math.min(cap, info.size)
        const handle = await open(path, 'r')
        try {
          const buf = Buffer.allocUnsafe(len)
          const { bytesRead } = await handle.read(buf, 0, len, offset)
          return decodeUtf8Window(buf.subarray(0, bytesRead), offset > 0)
        } finally {
          await handle.close()
        }
      } catch {
        return null
      }
    },
    async readBytes(path, maxBytes) {
      const cap = Number.isFinite(maxBytes) && maxBytes > 0 ? maxBytes : 256 * 1024
      try {
        const info = await stat(path)
        if (!info.isFile() || !(info.size <= cap)) return null
        return await readFile(path)
      } catch {
        return null
      }
    },
    async *readLines(path) {
      const input = createReadStream(path, { encoding: 'utf8' })
      const lines = createInterface({ input, crlfDelay: Infinity })
      try {
        yield* lines
      } finally {
        lines.close()
        input.destroy()
      }
    },
    async readText(path) {
      try {
        if (isZstdName(path)) return decodeZstdTextSync(await readFile(path))
        return await readFile(path, 'utf8')
      } catch {
        return null
      }
    },
    async readDir(path) {
      try {
        const entries = await readdir(path, { withFileTypes: true })
        return entries.map((e) => ({
          name: e.name,
          type: e.isDirectory() ? 'directory' : e.isFile() ? 'file' : 'other',
          path: join(path, e.name),
        }))
      } catch {
        return null
      }
    },
    async readSessions(kind, dbPath) {
      const read = DB_SUMMARY_READERS[kind]
      if (!read) return null
      await nextMacrotask()
      return read(dbPath)
    },
    async listWorkspaces() {
      return []
    },
  }
}

/**
 * 脱离 DSH 扫描本地所有已支持的 AI 编程智能体会话。
 * @param {object} [options] { format?, path?, query?, limit?, home?, env?, cacheDir?, cache? }
 */
export async function discoverLocalSessions(options = {}) {
  const home = options.home || homedir()
  const env = options.env || process.env
  const host = makeNodeDiscoveryHost({ home, env })
  const res = await discoverSessions({
    path: options.path,
    format: options.format,
    query: options.query,
    home,
    host,
    imports: options.imports || {},
    cacheDir: options.cacheDir,
    cache: options.cache ?? new Map(),
  })
  const limit = Number.isFinite(options.limit) && options.limit > 0 ? Math.trunc(options.limit) : null
  const sessions = limit !== null ? res.sessions.slice(0, limit) : res.sessions
  return {
    sessions,
    total: res.total,
    returned: sessions.length,
    warnings: res.warnings,
  }
}
