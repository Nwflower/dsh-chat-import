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
// （sources/trae-cn.mjs）负责文件流与临时落盘。

import { createHmac, createDecipheriv, pbkdf2Sync } from 'node:crypto'

export const TRAE_CN_PAGE_SIZE = 4096
export const TRAE_CN_RESERVED = 80
export const TRAE_CN_KDF_ITER = 256000
export const TRAE_CN_FAST_KDF_ITER = 2
const HMAC_SALT_MASK = 0x3a
const SQLITE_HEADER = 'SQLite format 3\0'

export function isSqliteFile(buffer) {
  return Boolean(buffer) && buffer.length >= 16
    && buffer.subarray(0, 15).toString('latin1') === 'SQLite format 3'
}

/**
 * SQLCipher 库特征：文件头 16B 是随机 salt（非明文 SQLite 头），长度是页的整数倍，
 * 且首页 usable 区结尾跟着非零 tag。普通文件按此探测会给出否定的答案。
 */
export function looksTraeCnEncrypted(buffer) {
  if (!buffer || buffer.length < TRAE_CN_PAGE_SIZE) return false
  if (buffer.subarray(0, 15).toString('latin1') === 'SQLite format 3') return false
  if (buffer.length % TRAE_CN_PAGE_SIZE !== 0) return false
  const tag = buffer.subarray(TRAE_CN_PAGE_SIZE - TRAE_CN_RESERVED, TRAE_CN_PAGE_SIZE)
  return tag.some((byte) => byte !== 0)
}

/** hmac_key = PBKDF2-HMAC-SHA512(enc_key, salt 每字节 ^0x3a, 2 iter, 32B)。 */
export function deriveTraeCnHmacKey(encKey, salt) {
  const masked = Buffer.from(salt.subarray(0, 16).map((byte) => byte ^ HMAC_SALT_MASK))
  return pbkdf2Sync(encKey, masked, TRAE_CN_FAST_KDF_ITER, 32, 'sha512')
}

/**
 * 校验 enc_key：重算首页 HMAC-SHA512 tag 并比对。
 * 消息 = page[16 : 4016]（跳过 salt 的密文）+ IV page[4016:4032] + 页号 1 小端。
 */
export function verifyTraeCnKey(encKey, firstPage, hmacKey) {
  if (!firstPage || firstPage.length < TRAE_CN_PAGE_SIZE) return false
  const salt = firstPage.subarray(0, 16)
  const key = hmacKey || deriveTraeCnHmacKey(encKey, salt)
  const message = Buffer.concat([
    firstPage.subarray(16, TRAE_CN_PAGE_SIZE - TRAE_CN_RESERVED),
    firstPage.subarray(TRAE_CN_PAGE_SIZE - TRAE_CN_RESERVED, TRAE_CN_PAGE_SIZE - 64),
  ])
  const expected = createHmac('sha512', key).update(message).update(
    Buffer.from([1, 0, 0, 0]),
  ).digest()
  const stored = firstPage.subarray(TRAE_CN_PAGE_SIZE - 64, TRAE_CN_PAGE_SIZE)
  return expected.equals(stored)
}

/** 解密单页（usable 区 AES-256-CBC），页号从 1 计。返回补齐 4096B 的明文页。 */
export function decryptTraeCnPage(encKey, page, pageNo) {
  const iv = page.subarray(TRAE_CN_PAGE_SIZE - TRAE_CN_RESERVED, TRAE_CN_PAGE_SIZE - TRAE_CN_RESERVED + 16)
  const usable = TRAE_CN_PAGE_SIZE - TRAE_CN_RESERVED
  const offset = pageNo === 1 ? 16 : 0
  const length = usable - offset
  const tail = pageNo === 1
    ? Buffer.concat([Buffer.from(SQLITE_HEADER, 'latin1')])
    : Buffer.alloc(0)
  const decipher = createDecipheriv('aes-256-cbc', encKey, iv)
  decipher.setAutoPadding(false)
  const plain = Buffer.concat([
    decipher.update(page.subarray(offset, usable)),
    decipher.final(),
  ])
  if (plain.length !== length) throw new Error(`SQLCipher 页 ${pageNo} 解密长度异常：${plain.length} != ${length}`)
  return Buffer.concat([
    tail,
    plain,
    Buffer.alloc(TRAE_CN_RESERVED),
  ])
}

/**
 * 全库解密（纯函数）：输入加密库 Buffer 与 enc_key，输出明文 SQLite 库 Buffer。
 * 只校验首页 tag（key 错误在这里大声失败），其余页跳过 HMAC 只解密——导入器
 * 对损坏页没有恢复手段，逐页校验只把同样的失败推迟 26 万次。
 */
export function decryptTraeCnDb(buffer, encKey, { hmacKey } = {}) {
  if (buffer.length % TRAE_CN_PAGE_SIZE !== 0) {
    throw Object.assign(new Error('Trae CN database.db 页长度不对齐，不是 SQLCipher 4 库'), { code: 'TRAE_CN_NOT_ALIGNED' })
  }
  const first = buffer.subarray(0, TRAE_CN_PAGE_SIZE)
  if (!verifyTraeCnKey(encKey, first, hmacKey)) {
    throw Object.assign(new Error('Trae CN 解密 key 校验失败（首页 HMAC 不匹配）'), { code: 'TRAE_CN_BAD_KEY' })
  }
  const pages = buffer.length / TRAE_CN_PAGE_SIZE
  const out = Buffer.allocUnsafe(buffer.length)
  for (let pageNo = 1; pageNo <= pages; pageNo++) {
    const start = (pageNo - 1) * TRAE_CN_PAGE_SIZE
    decryptTraeCnPage(encKey, buffer.subarray(start, start + TRAE_CN_PAGE_SIZE), pageNo)
      .copy(out, start)
  }
  return out
}
