// test/_support/leveldb-fixture.mjs — 合成 Chromium IndexedDB（LevelDB .log）字节
//
// 只写夹具需要的类型：V8 结构化序列化的 string / number / boolean / null / array / plain object，
// 外加 Blink SSV 包装、IndexedDB 数据键与单批次 .log 文件。全部合成，不含真实正文。

function varintBytes(value) {
  const out = []
  let n = value
  do {
    let byte = n & 0x7f
    n = Math.floor(n / 128)
    if (n > 0) byte |= 0x80
    out.push(byte)
  } while (n > 0)
  return Buffer.from(out)
}

function v8String(text) {
  // 含非 latin1 字符（夹具里的中文）→ kTwoByteString（utf16le，长度按字节数），与 V8 的编码选择同形
  if (/[^\x00-\xff]/.test(text)) {
    const body = Buffer.from(text, 'utf16le')
    return Buffer.concat([Buffer.from([0x63]), varintBytes(body.length), body])
  }
  const body = Buffer.from(text, 'latin1')
  return Buffer.concat([Buffer.from([0x22, body.length]), body])
}

function v8Int(value) {
  return Buffer.concat([Buffer.from([0x49]), varintBytes((value << 1) ^ (value >> 31))])
}

function v8Bool(value) {
  return Buffer.from([value ? 0x54 : 0x46])
}

function v8Null() {
  return Buffer.from([0x30])
}

/** 递归编码：仅支持夹具用到的 string / number / boolean / null / array / plain object。 */
export function v8Value(value) {
  if (value === null || value === undefined) return v8Null()
  if (typeof value === 'string') return v8String(value)
  if (typeof value === 'boolean') return v8Bool(value)
  if (typeof value === 'number') return v8Int(value)
  if (Array.isArray(value)) {
    return Buffer.concat([
      Buffer.from([0x41]),
      varintBytes(value.length),
      ...value.map(v8Value),
      Buffer.from([0x24]),
      varintBytes(0),
      varintBytes(value.length),
    ])
  }
  const entries = Object.entries(value)
  const parts = [Buffer.from([0x6f])]
  for (const [key, item] of entries) {
    parts.push(v8String(key))
    parts.push(v8Value(item))
  }
  parts.push(Buffer.from([0x7b]))
  parts.push(varintBytes(entries.length * 2))
  return Buffer.concat(parts)
}

export function ssv(payload) {
  return Buffer.concat([Buffer.from([0xff, 0x15, 0xfe]), Buffer.alloc(12), payload])
}

// 数据记录键：前缀（db / os / index=1）+ IDB 键（这里用字符串键，转换器只认值形状）
export function dataRecordKey(db, os, userKey) {
  const prefix = Buffer.from([0x00, db, os, 0x01])
  const body = Buffer.alloc(userKey.length * 2)
  for (let i = 0; i < userKey.length; i++) body.writeUInt16BE(userKey.charCodeAt(i), i * 2)
  return Buffer.concat([prefix, Buffer.from([1]), varintBytes(userKey.length), body])
}

export function logFile(entries) {
  const parts = [Buffer.alloc(8), Buffer.alloc(4)]
  parts[1].writeUInt32LE(entries.length)
  for (const { key, value } of entries) {
    parts.push(Buffer.from([1]), varintBytes(key.length), key, varintBytes(value.length), value)
  }
  const batch = Buffer.concat(parts)
  const header = Buffer.alloc(7)
  // 帧头 CRC：masked = ((crc >> 15) | (crc << 17)) + 0xa282ead8（覆盖 type 字节 + 载荷）。
  // 夹具原先写 0（每个夹具帧都会被真实读取器记为 badFrames），现按 LevelDB 的掩码算法写对。
  const crcInput = Buffer.concat([Buffer.from([1]), batch])
  const crc = crc32c(crcInput)
  const masked = ((((crc >>> 15) | (crc << 17)) >>> 0) + 0xa282ead8) >>> 0
  header.writeUInt32LE(masked, 0)
  header.writeUInt16LE(batch.length, 4)
  header[6] = 1
  return Buffer.concat([header, batch])
}

const FIXTURE_CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let i = 0; i < 256; i++) {
    let c = i
    for (let k = 0; k < 8; k++) c = c & 1 ? 0x82f63b78 ^ (c >>> 1) : c >>> 1
    table[i] = c >>> 0
  }
  return table
})()

function crc32c(buf) {
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i++) c = FIXTURE_CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}
