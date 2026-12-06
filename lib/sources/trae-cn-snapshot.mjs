// Trae CN SQLCipher 4 主库与 SQLite WAL 的只读快照。调用方负责临时目录及清理。
import { open, stat } from 'node:fs/promises'
import {
  TRAE_CN_PAGE_SIZE, TRAE_CN_PENDING_BYTE_PAGE, deriveTraeCnHmacKey, decryptAuthenticatedTraeCnPage,
} from '../convert/trae-cn-crypto.mjs'

const PAGES_PER_CHUNK = 64
const WAL_HEADER_SIZE = 32
const FRAME_HEADER_SIZE = 24
const FRAME_SIZE = FRAME_HEADER_SIZE + TRAE_CN_PAGE_SIZE
const WAL_MAGIC_LE = 0x377f0682
const WAL_MAGIC_BE = 0x377f0683
const WAL_FORMAT_VERSION = 3007000
const MAX_PAGE_NUMBER = 0xfffffffe

function sourceChanged(label) {
  return Object.assign(new Error(`Trae CN ${label} 在创建快照时发生变化，请重试`), { code: 'TRAE_CN_SOURCE_CHANGED' })
}

function invalidWal(reason) {
  return Object.assign(new Error(`Trae CN WAL 无效：${reason}`), { code: 'TRAE_CN_WAL_INVALID' })
}

async function sourceStat(path) {
  try {
    return await stat(path, { bigint: true })
  } catch (error) {
    if (error.code === 'ENOENT') return null
    throw error
  }
}

function sameSource(before, after) {
  if (!before || !after) return before === after
  return before.dev === after.dev && before.ino === after.ino && before.size === after.size
    && before.mtimeNs === after.mtimeNs && before.ctimeNs === after.ctimeNs
}

async function openSource(source) {
  if (!source.initial) return null
  if (!source.initial.isFile()) throw new Error(`Trae CN ${source.label} 必须是普通文件`)
  try {
    return await open(source.path, 'r')
  } catch (error) {
    if (error.code === 'ENOENT') throw sourceChanged(source.label)
    throw error
  }
}

async function assertSourcesUnchanged(sources) {
  const states = await Promise.all(sources.map(async ({ path, file }) => ({
    byPath: await sourceStat(path),
    byHandle: file ? await file.stat({ bigint: true }) : null,
  })))
  for (const [index, { initial, label }] of sources.entries()) {
    const { byPath, byHandle } = states[index]
    if (!sameSource(initial, byPath) || !sameSource(initial, byHandle)) throw sourceChanged(label)
  }
}

async function readFully(file, buffer, length, position) {
  let offset = 0
  while (offset < length) {
    const { bytesRead } = await file.read(buffer, offset, length - offset, position + offset)
    if (!bytesRead) break
    offset += bytesRead
  }
  return offset
}

async function readExact(source, buffer, length, position) {
  if (await readFully(source.file, buffer, length, position) !== length) throw sourceChanged(source.label)
}

async function writeExact(file, buffer, length, position) {
  let offset = 0
  while (offset < length) {
    const { bytesWritten } = await file.write(buffer, offset, length - offset, position + offset)
    if (!bytesWritten) throw new Error('Trae CN 无法写入临时数据库快照')
    offset += bytesWritten
  }
}

async function copyDatabase(source, output, length, keys) {
  const encrypted = Buffer.allocUnsafe(Math.min(length, PAGES_PER_CHUNK * TRAE_CN_PAGE_SIZE))
  const plain = Buffer.allocUnsafe(encrypted.length)
  const { encKey } = keys
  let { hmacKey } = keys
  for (let position = 0; position < length; position += encrypted.length) {
    const bytes = Math.min(length - position, encrypted.length)
    await readExact(source, encrypted, bytes, position)
    hmacKey ||= deriveTraeCnHmacKey(encKey, encrypted.subarray(0, 16))
    for (let offset = 0; offset < bytes; offset += TRAE_CN_PAGE_SIZE) {
      const pageNo = (position + offset) / TRAE_CN_PAGE_SIZE + 1
      const page = encrypted.subarray(offset, offset + TRAE_CN_PAGE_SIZE)
      decryptAuthenticatedTraeCnPage(encKey, hmacKey, page, pageNo).copy(plain, offset)
    }
    await writeExact(output, plain, bytes, position)
  }
  return hmacKey
}

// SQLite WAL 校验和按 magic 指定的字节序读取 32 位字，结果总是大端存储。
function updateChecksum(sum, bytes, length, readWord) {
  let { first, second } = sum
  for (let offset = 0; offset < length; offset += 8) {
    first = (first + readWord.call(bytes, offset) + second) >>> 0
    second = (second + readWord.call(bytes, offset + 4) + first) >>> 0
  }
  sum.first = first
  sum.second = second
}

function checksumMatches(sum, bytes, offset) {
  return sum.first === bytes.readUInt32BE(offset) && sum.second === bytes.readUInt32BE(offset + 4)
}

async function readWalHeader(source) {
  if (!source.file || source.initial.size < BigInt(WAL_HEADER_SIZE)) return null
  if (source.initial.size > BigInt(Number.MAX_SAFE_INTEGER)) throw invalidWal('文件过大')
  const header = Buffer.allocUnsafe(WAL_HEADER_SIZE)
  await readExact(source, header, header.length, 0)
  const magic = header.readUInt32BE(0)
  if (magic !== WAL_MAGIC_BE && magic !== WAL_MAGIC_LE) throw invalidWal('文件头 magic 不匹配')
  if (header.readUInt32BE(4) !== WAL_FORMAT_VERSION) throw invalidWal('不支持的 WAL 版本')
  if (header.readUInt32BE(8) !== TRAE_CN_PAGE_SIZE) throw invalidWal('页长度不匹配')
  const readWord = magic === WAL_MAGIC_LE ? Buffer.prototype.readUInt32LE : Buffer.prototype.readUInt32BE
  const checksum = { first: 0, second: 0 }
  updateChecksum(checksum, header, 24, readWord)
  if (!checksumMatches(checksum, header, 24)) throw invalidWal('文件头校验和不匹配')
  return {
    checksum, readWord, salts: header.subarray(16, 24),
    frames: Math.floor((Number(source.initial.size) - WAL_HEADER_SIZE) / FRAME_SIZE),
  }
}

async function walkWal(source, header, frameLimit, onFrame) {
  const buffer = Buffer.allocUnsafe(PAGES_PER_CHUNK * FRAME_SIZE)
  const checksum = { ...header.checksum }
  let lastCommit = null
  for (let start = 0; start < frameLimit; start += PAGES_PER_CHUNK) {
    const frames = Math.min(PAGES_PER_CHUNK, frameLimit - start)
    await readExact(source, buffer, frames * FRAME_SIZE, WAL_HEADER_SIZE + start * FRAME_SIZE)
    for (let idx = 0; idx < frames; idx++) {
      const offset = idx * FRAME_SIZE
      const frame = buffer.subarray(offset, offset + FRAME_SIZE)
      const pageNo = frame.readUInt32BE(0)
      const dbPages = frame.readUInt32BE(4)
      // SQLite 的有效前缀在首个无效、撕裂或旧世代帧处结束。
      if (!pageNo || !header.salts.equals(frame.subarray(8, 16))) return lastCommit
      const page = frame.subarray(FRAME_HEADER_SIZE)
      updateChecksum(checksum, frame, 8, header.readWord)
      updateChecksum(checksum, page, TRAE_CN_PAGE_SIZE, header.readWord)
      if (!checksumMatches(checksum, frame, 16)) return lastCommit
      if (pageNo > MAX_PAGE_NUMBER || dbPages > MAX_PAGE_NUMBER) throw invalidWal('页号或提交页数超出范围')
      if (pageNo === TRAE_CN_PENDING_BYTE_PAGE) throw invalidWal('帧引用 SQLite 锁字节页')
      if (onFrame) await onFrame(page, pageNo)
      if (dbPages) {
        lastCommit = { dbPages, frameCount: start + idx + 1, ...checksum }
      }
    }
  }
  return lastCommit
}

// 新增页暂用输出库的保留字节记录覆盖情况。逐块检查并清零，避免大 WAL 的页号索引。
async function clearGrowthMarkers(output, basePages, dbPages) {
  const buffer = Buffer.allocUnsafe(PAGES_PER_CHUNK * TRAE_CN_PAGE_SIZE)
  for (let start = basePages; start < dbPages; start += PAGES_PER_CHUNK) {
    const pages = Math.min(PAGES_PER_CHUNK, dbPages - start)
    const length = pages * TRAE_CN_PAGE_SIZE
    const position = start * TRAE_CN_PAGE_SIZE
    const bytes = await readFully(output, buffer, length, position)
    if (bytes !== length) throw invalidWal('提交末页缺失')
    for (let idx = 0; idx < pages; idx++) {
      const pageNo = start + idx + 1
      const marker = (idx + 1) * TRAE_CN_PAGE_SIZE - 1
      if (pageNo !== TRAE_CN_PENDING_BYTE_PAGE && buffer[marker] !== 1) {
        throw invalidWal(`提交缺少新增页 ${pageNo}`)
      }
      buffer[marker] = 0
    }
    await writeExact(output, buffer, length, position)
  }
}

async function applyWal(source, header, output, basePages, encKey, hmacKey) {
  const commit = await walkWal(source, header, header.frames)
  if (!commit) return
  const { dbPages, frameCount } = commit
  const growthSkipsLockPage = basePages < TRAE_CN_PENDING_BYTE_PAGE && dbPages >= TRAE_CN_PENDING_BYTE_PAGE
  if (dbPages > basePages + frameCount + Number(growthSkipsLockPage)) {
    throw invalidWal('提交页数超过主库和 WAL 可提供的页数')
  }
  const replay = await walkWal(source, header, frameCount, async (page, pageNo) => {
    const decrypted = decryptAuthenticatedTraeCnPage(encKey, hmacKey, page, pageNo, { wal: true })
    if (pageNo <= dbPages) {
      if (pageNo > basePages) decrypted[TRAE_CN_PAGE_SIZE - 1] = 1
      await writeExact(output, decrypted, decrypted.length, (pageNo - 1) * TRAE_CN_PAGE_SIZE)
    }
  })
  if (!replay || replay.frameCount !== commit.frameCount || replay.first !== commit.first || replay.second !== commit.second) {
    throw sourceChanged(source.label)
  }
  await output.truncate(dbPages * TRAE_CN_PAGE_SIZE)
  if (dbPages > basePages) await clearGrowthMarkers(output, basePages, dbPages)
}

/** 将主库与最后一个有效 WAL 提交合并到新文件；调用方负责失败时清理该文件。 */
export async function writeTraeCnSnapshot(dbPath, outputPath, { encKey, hmacKey }) {
  const walPath = `${dbPath}-wal`
  const [dbStat, walStat] = await Promise.all([sourceStat(dbPath), sourceStat(walPath)])
  if (!dbStat) throw Object.assign(new Error('Trae CN database.db 不存在'), { code: 'ENOENT' })
  const db = { path: dbPath, initial: dbStat, label: 'database.db', file: null }
  const wal = { path: walPath, initial: walStat, label: 'WAL', file: null }
  let output
  try {
    db.file = await openSource(db)
    wal.file = await openSource(wal)
    await assertSourcesUnchanged([db, wal])
    const size = Number(dbStat.size)
    const basePages = size / TRAE_CN_PAGE_SIZE
    if (!Number.isInteger(basePages) || basePages === 0 || basePages > MAX_PAGE_NUMBER) {
      throw Object.assign(new Error('Trae CN database.db 页长度不对齐，不是 SQLCipher 4 库'), { code: 'TRAE_CN_NOT_ALIGNED' })
    }
    try {
      const header = await readWalHeader(wal)
      output = await open(outputPath, 'wx+', 0o600)
      const key = await copyDatabase(db, output, size, { encKey, hmacKey })
      if (header) await applyWal(wal, header, output, basePages, encKey, key)
    } catch (error) {
      await assertSourcesUnchanged([db, wal])
      throw error
    }
    await assertSourcesUnchanged([db, wal])
  } finally {
    try {
      await output?.close()
    } finally {
      await Promise.all([wal.file?.close(), db.file?.close()])
    }
  }
}
