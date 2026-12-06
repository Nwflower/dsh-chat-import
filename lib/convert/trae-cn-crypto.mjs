// lib/convert/trae-cn-crypto.mjs — SQLCipher v4 页加密原语（纯函数，Buffer 级）
//
// Trae CN 的 ModularData database.db 用 SQLCipher 4 默认参数加密（SQLite3MultipleCiphers
// 的 sqlcipher 兼容 mirror）：
//   page 4096 / reserve 80（页尾 16B IV + 64B HMAC-SHA512）/ PBKDF2-HMAC-SHA512
//   256000 次迭代导出 32B enc_key；hmac_key = PBKDF2-SHA512(enc_key, salt^0x3a, 2, 32)
//   （SQLCIPHER_HMAC_SALT_MASK，sqlite3.c 343240）；HMAC 消息 = 密文+IV+页号 4B 小端
//   （页号在尾部，sqlite3.c 343705）；page1 前 16B 是 salt，明文恢复时补
//   "SQLite format 3\0"，其余页整页密文。
// 这些常数由 https://github.com/0xnolanyu/trae-chat-exporter 逆向实测验证
// （含本仓 test/ 的 round-trip 夹具）。本文件只做纯计算，不读盘；调用方
// （sources/trae-cn-snapshot.mjs）负责文件流与临时落盘。

import { createHmac, createDecipheriv, pbkdf2Sync, timingSafeEqual } from 'node:crypto'

export const TRAE_CN_PAGE_SIZE = 4096
export const TRAE_CN_PENDING_BYTE_PAGE = 0x40000000 / TRAE_CN_PAGE_SIZE + 1
export const TRAE_CN_RESERVED = 80
const TRAE_CN_FAST_KDF_ITER = 2
const HMAC_SALT_MASK = 0x3a
const SQLITE_HEADER = Buffer.from('SQLite format 3\0', 'latin1')

export function isSqliteFile(buffer) {
  return Boolean(buffer) && buffer.length >= SQLITE_HEADER.length
    && buffer.subarray(0, SQLITE_HEADER.length).equals(SQLITE_HEADER)
}

/** hmac_key = PBKDF2-HMAC-SHA512(enc_key, salt 每字节 ^0x3a, 2 iter, 32B)。 */
export function deriveTraeCnHmacKey(encKey, salt) {
  const masked = Buffer.from(salt.subarray(0, 16).map((byte) => byte ^ HMAC_SALT_MASK))
  return pbkdf2Sync(encKey, masked, TRAE_CN_FAST_KDF_ITER, 32, 'sha512')
}

/** HMAC 消息 = 密文 + IV + 页号 4B 小端；首页跳过 16B salt。 */
function verifyTraeCnPage(page, pageNo, hmacKey) {
  if (page.length !== TRAE_CN_PAGE_SIZE) return false
  const tagOffset = TRAE_CN_PAGE_SIZE - 64
  const number = Buffer.alloc(4)
  number.writeUInt32LE(pageNo)
  const expected = createHmac('sha512', hmacKey)
    .update(page.subarray(pageNo === 1 ? 16 : 0, tagOffset))
    .update(number)
    .digest()
  return timingSafeEqual(expected, page.subarray(tagOffset))
}

/** 解密单页（usable 区 AES-256-CBC），页号从 1 计。返回补齐 4096B 的明文页。 */
function decryptTraeCnPage(encKey, page, pageNo) {
  const iv = page.subarray(TRAE_CN_PAGE_SIZE - TRAE_CN_RESERVED, TRAE_CN_PAGE_SIZE - TRAE_CN_RESERVED + 16)
  const usable = TRAE_CN_PAGE_SIZE - TRAE_CN_RESERVED
  const offset = pageNo === 1 ? 16 : 0
  const length = usable - offset
  const header = pageNo === 1 ? SQLITE_HEADER : Buffer.alloc(0)
  const decipher = createDecipheriv('aes-256-cbc', encKey, iv)
  decipher.setAutoPadding(false)
  const plain = Buffer.concat([
    decipher.update(page.subarray(offset, usable)),
    decipher.final(),
  ])
  if (plain.length !== length) throw new Error(`SQLCipher 页 ${pageNo} 解密长度异常：${plain.length} != ${length}`)
  return Buffer.concat([
    header,
    plain,
    Buffer.alloc(TRAE_CN_RESERVED),
  ])
}

/** 先认证整页，再将密文交给 AES；WAL 同样按数据库页号认证。 */
export function decryptAuthenticatedTraeCnPage(encKey, hmacKey, page, pageNo, { wal = false } = {}) {
  // SQLite 的锁字节页没有数据库内容，位于稀疏文件中时为全零。
  if (!wal && pageNo === TRAE_CN_PENDING_BYTE_PAGE && page.length === TRAE_CN_PAGE_SIZE
    && page.every((byte) => byte === 0)) return page
  if (!verifyTraeCnPage(page, pageNo, hmacKey)) {
    const isFirstDbPage = pageNo === 1 && !wal
    const code = isFirstDbPage ? 'TRAE_CN_BAD_KEY' : 'TRAE_CN_PAGE_AUTH'
    const message = isFirstDbPage
      ? 'Trae CN 解密 key 校验失败（首页 HMAC 不匹配）'
      : `Trae CN ${wal ? 'WAL' : 'database.db'} 页 ${pageNo} HMAC 不匹配`
    throw Object.assign(new Error(message), { code })
  }
  return decryptTraeCnPage(encKey, page, pageNo)
}
