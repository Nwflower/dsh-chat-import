// test/today-source.test.mjs — Today 来源的 host 面与工具层：库定位、摘要、发现扫描、导入编排
//
// 库同样是 LevelDB **目录**（Chromium IndexedDB），这里用合成字节造最小库（与
// test/doubao-indexeddb.test.mjs 同一套构造思路），fixtures 全合成、零真实正文。
// 覆盖：四种入口形态的库定位、摘要与导入口径一致、发现描述符、import_chat 集成
// （首导 / 幂等重导 / sessionIds 选择性补导 / 预览零副作用）与输出 schema 校验。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, statSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { validateJsonSchemaValue } from '@deepseek-ai/dsh-tools'
import {
  TODAY_APP_NAME,
  TODAY_CHAT_ORIGIN,
  TODAY_IDB_SUFFIX,
  findTodayDatabases,
  previewTodayDirectory,
  readTodayDb,
  readTodaySessionSummaries,
  todayFingerprint,
  todayIndexedDbDirs,
  todayUserDataDirs,
} from '../lib/sources/today.mjs'
import { todaySource } from '../lib/discovery/indexeddb.mjs'
import { apply } from '../lib/index.mjs'
import { makeCtx, chatDef } from './_support/fake-host.mjs'
import { freshDshHome } from './_support/tmp-db.mjs'

// ── 合成字节：V8 结构化序列化（只写夹具需要的类型）─────────────────────────────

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
function v8Value(value) {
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

function ssv(payload) {
  return Buffer.concat([Buffer.from([0xff, 0x15, 0xfe]), Buffer.alloc(12), payload])
}

// 数据记录键：前缀（db / os / index=1）+ IDB 键（这里用字符串键，转换器只认值形状）
function dataRecordKey(db, os, userKey) {
  const prefix = Buffer.from([0x00, db, os, 0x01])
  const body = Buffer.alloc(userKey.length * 2)
  for (let i = 0; i < userKey.length; i++) body.writeUInt16BE(userKey.charCodeAt(i), i * 2)
  return Buffer.concat([prefix, Buffer.from([1]), varintBytes(userKey.length), body])
}

function logFile(entries) {
  const parts = [Buffer.alloc(8), Buffer.alloc(4)]
  parts[1].writeUInt32LE(entries.length)
  for (const { key, value } of entries) {
    parts.push(Buffer.from([1]), varintBytes(key.length), key, varintBytes(value.length), value)
  }
  const batch = Buffer.concat(parts)
  const header = Buffer.alloc(7)
  header.writeUInt16LE(batch.length, 4)
  header[6] = 1
  return Buffer.concat([header, batch])
}

// ── 合成库：两个会话（一问一答 + 主动推送带工具轮）+ 一条分段元数据 ─────────────

const T0 = Date.parse('2026-12-01T10:00:00.000Z')
const iso = (offsetSeconds) => new Date(T0 + offsetSeconds * 1000).toISOString()

function message(overrides) {
  return {
    id: overrides.id,
    conversationId: overrides.conversationId,
    threadId: overrides.threadId || 'thread-synth-1',
    cursor: 'cur-' + overrides.order,
    role: overrides.role,
    state: 'completed',
    isFinal: true,
    originClientMessageId: 'tc:task:' + overrides.order,
    createdAt: iso(overrides.order),
    updatedAt: iso(overrides.order),
    scopeKey: 'https://api.example.test|user-synth',
    segmentId: 'seg-1',
    segmentOrder: overrides.order,
    body: { parts: overrides.parts },
  }
}

const FIXTURE_MESSAGES = [
  message({ id: 'msg_aw_u1', conversationId: 'conv-alpha', role: 'user', order: 0, parts: [{ messageType: 'text', content: { text: '合成提问一' } }] }),
  message({
    id: 'msg_aw_a1', conversationId: 'conv-alpha', role: 'assistant', order: 1,
    parts: [{
      messageType: 'turn',
      content: {
        text: ['合成过程摘要'],
        toolCalls: [{ toolCallId: 'call_synth_1', toolName: 'WebSearch', status: 'completed' }],
      },
    }, { messageType: 'text', content: { text: '合成回答一' } }],
  }),
  message({ id: 'msg_aw_a2', conversationId: 'conv-beta', role: 'assistant', order: 0, parts: [{ messageType: 'text', content: { text: '合成主动推送' } }] }),
]

const FIXTURE_SEGMENT = {
  scopeKey: 'https://api.example.test|user-synth',
  conversationId: 'conv-alpha',
  id: 'seg-1',
  oldestOrder: 0,
  newestOrder: 1,
  cachedOldestOrder: 0,
  cachedNewestOrder: 1,
  olderCursor: 'cursor-older',
  newerCursor: '',
  hasMoreOlder: true,
  hasMoreNewer: false,
  createdAt: iso(-3600),
  updatedAt: iso(1),
}

function writeFakeTodayDb(dir, { messages = FIXTURE_MESSAGES, segment = FIXTURE_SEGMENT } = {}) {
  mkdirSync(dir, { recursive: true })
  const entries = messages.map((value, i) => ({
    key: dataRecordKey(6, 1, 'msg-' + i),
    value: Buffer.from(ssv(v8Value(value))),
  }))
  if (segment) entries.push({ key: dataRecordKey(6, 6, 'seg-0'), value: Buffer.from(ssv(v8Value(segment))) })
  writeFileSync(join(dir, '000001.log'), logFile(entries))
}

function withTempDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-today-src-'))
  const result = fn(dir)
  if (result && typeof result.then === 'function') {
    return result.finally(() => rmSync(dir, { recursive: true, force: true }))
  }
  rmSync(dir, { recursive: true, force: true })
  return result
}

function diskHost() {
  return {
    async stat(path) {
      try {
        const st = statSync(path)
        return { type: st.isDirectory() ? 'directory' : 'file' }
      } catch {
        return null
      }
    },
    async readDir(path) {
      try {
        const names = readdirSync(path, { withFileTypes: true })
        return names.map((d) => ({ name: d.name, type: d.isDirectory() ? 'directory' : 'file', path: join(path, d.name) }))
      } catch {
        return null
      }
    },
  }
}

// ── 路径规则 ────────────────────────────────────────────────────────────────────

test('todayUserDataDirs：Windows 用 %APPDATA%\\Today CN（Launcher 自更新不动 userData）', () => {
  const dirs = todayUserDataDirs('C:/Users/tester', { APPDATA: 'C:/Users/tester/AppData/Roaming' }, 'win32')
  assert.deepEqual(dirs, [
    join('C:/Users/tester/AppData/Roaming', TODAY_APP_NAME),
    join('C:/Users/tester/AppData/Roaming', 'Today'),
  ])
})

test('todayUserDataDirs：APPDATA 缺席时回退 home 下 AppData\\Roaming；非 Windows 走 Electron 默认位', () => {
  assert.deepEqual(todayUserDataDirs('C:/Users/tester', {}, 'win32')[0], join('C:/Users/tester', 'AppData', 'Roaming', TODAY_APP_NAME))
  assert.equal(todayUserDataDirs('/Users/t', {}, 'darwin')[0], join('/Users/t', 'Library', 'Application Support', TODAY_APP_NAME))
  assert.equal(todayUserDataDirs('/home/t', {}, 'linux')[0], join('/home/t', '.config', TODAY_APP_NAME))
})

test('todayIndexedDbDirs：默认只留 today-desktop 主窗口库，前缀为空时全收（chat 优先）', () => {
  const entries = [
    { name: 'https_todayai.cn_0.indexeddb.leveldb', path: '/p/other' },
    { name: 'http_today-desktop.localhost_0.indexeddb.leveldb', path: '/p/main' },
    { name: 'Whatever', path: '/p/x' },
  ]
  assert.deepEqual(todayIndexedDbDirs(entries), ['/p/main'])
  assert.deepEqual(todayIndexedDbDirs(entries, ''), ['/p/main', '/p/other'])
})

// ── 库定位（四种入口形态）──────────────────────────────────────────────────────

test('findTodayDatabases：直接给库目录 / IndexedDB 目录 / 用户数据根都能命中', () =>
  withTempDir(async (root) => {
    const dbDir = join(root, 'IndexedDB', `${TODAY_CHAT_ORIGIN}_0${TODAY_IDB_SUFFIX}`)
    writeFakeTodayDb(dbDir)
    assert.deepEqual(await findTodayDatabases(diskHost(), dbDir), [dbDir])
    assert.deepEqual(await findTodayDatabases(diskHost(), join(root, 'IndexedDB')), [dbDir])
    assert.deepEqual(await findTodayDatabases(diskHost(), root), [dbDir])
  }))

test('findTodayDatabases：不存在 / 是文件 / 空目录一律返回空', () =>
  withTempDir(async (root) => {
    const file = join(root, 'a.txt')
    writeFileSync(file, 'x')
    mkdirSync(join(root, 'IndexedDB', `http_today-desktop.localhost_0${TODAY_IDB_SUFFIX}`), { recursive: true })
    assert.deepEqual(await findTodayDatabases(diskHost(), join(root, 'missing')), [])
    assert.deepEqual(await findTodayDatabases(diskHost(), file), [])
    assert.deepEqual(await findTodayDatabases(diskHost(), root), [], '空的 IndexedDB 目录（没有 LevelDB 文件）不算库')
  }))

// ── 读取与摘要 ─────────────────────────────────────────────────────────────────

test('readTodayDb / 摘要：合成库解出两个会话，形状判别不依赖对象存储号', () =>
  withTempDir((root) => {
    const dbDir = join(root, 'IndexedDB', `http_today-desktop.localhost_0${TODAY_IDB_SUFFIX}`)
    writeFakeTodayDb(dbDir, { segment: null })
    const read = readTodayDb(dbDir)
    assert.ok(read, '能解出记录')
    assert.equal(read.sessions.length, 2)
    assert.equal(read.sessions[0].id, 'conv-alpha', 'updatedAt 新的在前')
    const summaries = readTodaySessionSummaries(dbDir)
    assert.deepEqual(summaries.map((s) => s.id), ['conv-alpha', 'conv-beta'])
    assert.equal(summaries[0].title, '合成提问一', '源侧无标题 → 首问兜底')
    assert.equal(summaries[0].directory, null)
  }))

test('readTodayDb：不是 Today 库（无记录）返回 null', () =>
  withTempDir((root) => {
    const empty = join(root, 'empty')
    mkdirSync(empty, { recursive: true })
    assert.equal(readTodayDb(empty), null)
    assert.equal(readTodaySessionSummaries(empty), null)
  }))

test('todayFingerprint：随 LevelDB 文件内容变化', () =>
  withTempDir((dir) => {
    writeFakeTodayDb(dir, { segment: null })
    const before = todayFingerprint(dir)
    writeFakeTodayDb(dir, { segment: FIXTURE_SEGMENT })
    const after = todayFingerprint(dir)
    assert.notEqual(before, after)
    assert.match(before, /^000001\.log:\d+:/)
  }))

test('readTodayDb：解不开的记录（外置 blob）计入 undecodable，不炸整库', () =>
  withTempDir((root) => {
    const dir = join(root, 'db')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, '000001.log'), logFile([
      { key: dataRecordKey(6, 1, 'bad'), value: Buffer.from([0xff, 0x11, 0x01, 0x00]) },
      { key: dataRecordKey(6, 1, 'msg'), value: Buffer.from(ssv(v8Value(message({ id: 'msg_aw_ok', conversationId: 'conv-ok', role: 'user', order: 0, parts: [{ messageType: 'text', content: { text: '还能读' } }] })))) },
    ]))
    const got = readTodayDb(dir)
    assert.ok(got)
    assert.equal(got.undecodable, 1, 'blob 包装解不开 → 计数')
    assert.equal(got.sessions.length, 1)
    assert.equal(got.sessions[0].id, 'conv-ok')
  }))

test('previewTodayDirectory：库无可导入正文时大声失败并点名路径', () =>
  withTempDir((root) => {
    const dir = join(root, 'db')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, '000001.log'), logFile([
      { key: dataRecordKey(6, 1, 'unrelated'), value: Buffer.from(ssv(v8Value({ some: 'thing' }))) },
    ]))
    const ctx = { fs: { processPath: (t) => t } }
    return assert.rejects(
      () => previewTodayDirectory(ctx, { displayPath: dir }, {}),
      (err) => {
        assert.match(err.message, /没有可导入的会话正文/)
        assert.ok(err.message.includes(dir))
        return true
      },
    )
  }))

// ── 发现层描述符 ────────────────────────────────────────────────────────────────

test('todaySource：描述符字段齐全；不给 matchFile / fileFallback（库是目录）', () => {
  assert.equal(todaySource.format, 'today')
  assert.equal(todaySource.sessionsFromHost, true)
  assert.equal(typeof todaySource.scan, 'function')
  assert.equal(typeof todaySource.roots, 'function')
  assert.equal(todaySource.matchFile, undefined)
  assert.equal(todaySource.fileFallback, undefined)
})

test('todaySource.scan：库目录 → 经 readSessions 产出条目并流入 emit', async () =>
  withTempDir(async (root) => {
    const dbDir = join(root, 'IndexedDB', `http_today-desktop.localhost_0${TODAY_IDB_SUFFIX}`)
    writeFakeTodayDb(dbDir, { segment: null })
    const emitted = []
    const host = {
      ...diskHost(),
      async readSessions(format) {
        assert.equal(format, 'today')
        return [{ id: 'conv-1', title: '标题', createdAt: 1000, lastActiveAt: 2000 }]
      },
    }
    const got = await todaySource.scan(host, dbDir, { bm: null, emit: async (e) => emitted.push(e) })
    assert.equal(got.length, 1)
    assert.equal(got[0].format, 'today')
    assert.equal(got[0].sessionId, 'conv-1')
    assert.equal(got[0].sourcePath, dbDir)
    assert.equal(emitted.length, 1)
  }))

test('todaySource.scan：目标不是库目录 / readSessions 返回 null → 自拒不抛', async () =>
  withTempDir(async (root) => {
    const dbDir = join(root, 'IndexedDB', `http_today-desktop.localhost_0${TODAY_IDB_SUFFIX}`)
    writeFakeTodayDb(dbDir, { segment: null })
    const nullHost = { ...diskHost(), async readSessions() { return null } }
    assert.deepEqual(await todaySource.scan(nullHost, dbDir, { bm: null, emit: null }), [])
    const file = join(root, 'a.txt')
    writeFileSync(file, 'x')
    assert.deepEqual(await todaySource.scan(nullHost, file, { bm: null, emit: null }), [])
  }))

// ── import_chat 集成（假宿主 + 真实临时库目录）─────────────────────────────────

function makeHost() {
  const { ctx, persistence } = makeCtx(null, { real: true })
  apply(ctx)
  return { ctx, persistence, execute: chatDef(ctx, 'today').execute }
}

function makeTodayRoot() {
  const root = mkdtempSync(join(tmpdir(), 'dsh-today-import-'))
  const dbDir = join(root, 'IndexedDB', `http_today-desktop.localhost_0${TODAY_IDB_SUFFIX}`)
  writeFakeTodayDb(dbDir)
  return { root, dbDir }
}

test('import today：首导落盘（计数透出 olderUncachedSegments），重导幂等，sessionIds 选择性补导，预览零副作用', async () => {
  const { root, dbDir } = makeTodayRoot()
  const prevHome = process.env.DSH_HOME
  process.env.DSH_HOME = join(root, 'dsh-home')
  try {
    const { persistence, execute } = makeHost()
    const first = await execute({ path: dbDir })
    assert.equal(first.mode, 'batch')
    assert.equal(first.imported, 2)
    assert.equal(first.failed, 0)
    assert.equal(persistence.sessions.size, 2)
    const alpha = first.results.find((r) => r.sessionId === 'import-conv-alpha')
    assert.ok(alpha, '按源会话 id 找到对应条目')
    assert.equal(alpha.olderUncachedSegments, 1, '分段元数据 hasMoreOlder 透出')
    assert.equal(alpha.missingToolInputs, 1)
    assert.equal(alpha.missingToolOutputs, 1)
    const events = [...persistence.sessions.values()].flatMap((session) => session.events)
    assert.match(JSON.stringify(events.filter((e) => e.type === 'user/message')), /合成提问一/)
    assert.match(JSON.stringify(events.filter((e) => e.type === 'assistant/message')), /合成回答一/)
    assert.deepEqual(validateJsonSchemaValue(executeSchema(), first), [], '结果字段必须过 import_chat 输出 schema')

    const again = await execute({ path: dbDir })
    assert.equal(again.imported, 0)
    assert.equal(again.alreadyImported, 2)

    // 选择性补导（新 registry：证明 sessionIds 过滤生效而不是撞幂等）
    process.env.DSH_HOME = join(root, 'dsh-home-fresh')
    const fresh = makeHost()
    const selected = await fresh.execute({ path: dbDir, sessionIds: ['conv-beta'] })
    assert.equal(selected.imported, 1)
    assert.equal(fresh.persistence.sessions.size, 1)

    const before = fresh.persistence.sessions.size
    const preview = await fresh.execute({ path: dbDir, preview: true })
    assert.equal(preview.preview, true)
    assert.equal(preview.total, 2)
    assert.equal(fresh.persistence.sessions.size, before)
    assert.deepEqual(validateJsonSchemaValue(executeSchema(), preview), [], '预览条目同样要过输出 schema')
  } finally {
    process.env.DSH_HOME = prevHome
    rmSync(root, { recursive: true, force: true })
  }
})

// ── 移动窗口重导（走 import_chat，与 D29 / test/moving-window.test.mjs 同口径）──────

function todayTurns(orders) {
  return orders.map((n) => [
    message({
      id: 'msg_aw_u' + n, conversationId: 'conv-alpha', role: 'user', order: n,
      parts: [{ messageType: 'text', content: { text: 'Q' + n } }],
    }),
    message({
      id: 'msg_aw_a' + n, conversationId: 'conv-alpha', role: 'assistant', order: n + 0.5,
      parts: [{ messageType: 'text', content: { text: 'A' + n } }],
    }),
  ]).flat()
}

// 每次改写库目录里的 .log（换文件名模拟 LevelDB 轮换，也测试内容签名）
function rewriteTodayDb(dir, orders, { file = '000001.log', extraMessages = [], appendToLog = false } = {}) {
  mkdirSync(dir, { recursive: true })
  if (appendToLog && existsSync(join(dir, file))) {
    const body = readFileSync(join(dir, file))
    const batch = Buffer.concat([
      Buffer.alloc(8),
      (() => { const b = Buffer.alloc(4); b.writeUInt32LE(1); return b })(),
      Buffer.from([1]),
      dataRecordKey(6, 1, 'msg-extra-' + Date.now()),
      Buffer.from([0x30]), // V8 null（追加一条无害记录，只为让 .log 文件与被追加的内容签名变化）
    ])
    writeFileSync(join(dir, file), Buffer.concat([body, Buffer.from([1]), batch.subarray(11)]))
    return
  }
  for (const name of readdirSync(dir)) rmSync(join(dir, name))
  writeFakeTodayDb(dir, { messages: [...todayTurns(orders), ...extraMessages], segment: null })
  if (file !== '000001.log') {
    const body = readFileSync(join(dir, '000001.log'))
    rmSync(join(dir, '000001.log'))
    writeFileSync(join(dir, file), body)
  }
}

function setupTodayWindow(orders) {
  const root = mkdtempSync(join(tmpdir(), 'dsh-today-window-'))
  const dbDir = join(root, 'IndexedDB', `http_today-desktop.localhost_0${TODAY_IDB_SUFFIX}`)
  rewriteTodayDb(dbDir, orders)
  const prevHome = process.env.DSH_HOME
  process.env.DSH_HOME = freshDshHome('dsh-home-today-window-')
  const { ctx, persistence } = makeCtx(null, { real: true })
  const { stat } = ctx.fs
  ctx.fs.stat = async (target) => {
    const info = await stat.call(ctx.fs, target)
    if (!info || info.type !== 'directory') return info
    const st = statSync(target.displayPath)
    return { ...info, size: st.size, version: String(st.mtimeMs) }
  }
  apply(ctx)
  const def = chatDef(ctx, 'today')
  const run = async (args = {}) => {
    const value = await def.execute({ path: dbDir, ...args })
    assert.deepEqual(validateJsonSchemaValue(def.output.schema, value), [])
    return value
  }
  const prompts = () => [...persistence.sessions.values()].map((s) => s.events
    .filter((e) => e.type === 'user/message' && e.data.source.kind === 'user').map((e) => e.data.content[0].text).join(','))
  return { root, dbDir, prevHome, run, prompts, persistence }
}

test('import today：往上翻补回更早的轮不重复追加，上报 olderTurnsSkipped；force 得完整副本', async () => {
  const { root, prevHome, dbDir, run, prompts } = setupTodayWindow([3, 4])
  try {
    assert.equal((await run()).imported, 1)
    assert.deepEqual(prompts(), ['Q3,Q4'])
    // 首轮从回答中间开始（空提问），往上翻后补回 Q1：时间不变，轮数从 2 变 4
    rewriteTodayDb(dbDir, [1, 2, 3, 4], { file: '000002.log' })
    const scrolled = await run()
    assert.equal(scrolled.alreadyImported, 1)
    assert.equal(scrolled.results[0].olderTurnsSkipped, 2)
    assert.deepEqual(prompts(), ['Q3,Q4'])
    // 补回旧轮的同时又多了新轮：只续写新轮
    rewriteTodayDb(dbDir, [1, 2, 3, 4, 5], { file: '000003.log' })
    const both = await run()
    assert.equal(both.results[0].appendedTurns, 1)
    assert.equal(both.results[0].olderTurnsSkipped, 2)
    assert.deepEqual(prompts()[0], 'Q3,Q4,Q5')
  } finally {
    process.env.DSH_HOME = prevHome
    rmSync(root, { recursive: true, force: true })
  }
})

test('import today：缓存窗口滑动后轮数不变也能续写新轮；旧轮被淘汰不误判变化', async () => {
  const { root, prevHome, dbDir, run, prompts } = setupTodayWindow([1, 2])
  try {
    assert.equal((await run()).imported, 1)
    rewriteTodayDb(dbDir, [2, 3], { file: '000002.log' })
    assert.equal((await run()).results[0].appendedTurns, 1)
    assert.equal(prompts()[0], 'Q1,Q2,Q3')
    rewriteTodayDb(dbDir, [3], { file: '000003.log' })
    assert.equal((await run()).alreadyImported, 1)
    rewriteTodayDb(dbDir, [3, 4], { file: '000004.log' })
    assert.equal((await run()).results[0].appendedTurns, 1)
    assert.equal(prompts()[0], 'Q1,Q2,Q3,Q4')
  } finally {
    process.env.DSH_HOME = prevHome
    rmSync(root, { recursive: true, force: true })
  }
})

test('import today：往已有 .log 追加内容时目录 stat 不变仍可发现内容变化', async () => {
  const { root, prevHome, dbDir, run, prompts } = setupTodayWindow([1])
  try {
    assert.equal((await run()).imported, 1)
    assert.equal((await run()).alreadyImported, 1)
    const before = statSync(dbDir).mtimeMs
    rewriteTodayDb(dbDir, [1, 2], { file: '000001.log', appendToLog: true })
    assert.equal(statSync(dbDir).mtimeMs, before, '夹具前提：目录 mtime 没变')
    // 目录 stat 不变，但 .log 内追加了记录 → 内容签名变化，触发重新读取（而不是短路径跳过）
    assert.equal((await run()).alreadyImported, 1)
    assert.deepEqual(prompts(), ['Q1'])
  } finally {
    process.env.DSH_HOME = prevHome
    rmSync(root, { recursive: true, force: true })
  }
})

test('import today：用户数据根 / IndexedDB / 库目录都能导入与预览，多个库逐库汇总', async () => {
  const { root, prevHome, dbDir, run } = setupTodayWindow([1])
  try {
    for (const path of [root, join(root, 'IndexedDB'), dbDir]) {
      assert.equal((await run({ path, preview: true })).total, 1, path)
    }
    assert.equal((await run({ path: root })).imported, 1)
    assert.equal((await run({ path: dbDir })).alreadyImported, 1)
    const second = join(root, 'IndexedDB', 'http_today-desktop.localhost_1.indexeddb.leveldb')
    rewriteTodayDb(second, [7])
    assert.equal((await run({ path: root, preview: true })).total, 2)
    const both = await run({ path: root })
    assert.deepEqual([both.total, both.imported, both.alreadyImported], [2, 1, 1])
  } finally {
    process.env.DSH_HOME = prevHome
    rmSync(root, { recursive: true, force: true })
  }
})

test('import today：首轮是空提问时面板标题与导入后标题一致（取首条用户提问）', async () => {
  const orphan = message({
    id: 'msg_aw_a0', conversationId: 'conv-orphan', role: 'assistant', order: 0,
    parts: [{ messageType: 'text', content: { text: '合成主动推送' } }],
  })
  const earlyUser = message({
    id: 'msg_aw_u_early', conversationId: 'conv-orphan', role: 'user', order: 1,
    parts: [{ messageType: 'text', content: { text: 'Q1' } }],
  })
  const { root, prevHome, dbDir, run, persistence } = setupTodayWindow([1])
  try {
    // 首轮是孤儿 assistant（空提问），往上翻才补回 Q1：面板标题取首条用户提问
    rewriteTodayDb(dbDir, [1], { extraMessages: [orphan, earlyUser] })
    const summary = readTodaySessionSummaries(dbDir).find((s) => s.id === 'conv-orphan')
    await run()
    const target = persistence.sessions.get('import-conv-orphan')
    const pinned = target.events.find((e) => e.type === 'session/title')
    assert.equal(summary.title, 'Q1')
    assert.match(pinned && pinned.data.title, /Q1/)
  } finally {
    process.env.DSH_HOME = prevHome
    rmSync(root, { recursive: true, force: true })
  }
})

test('import today：同一消息出现在两个 scopeKey 下时按 id 去重，提问不重复', async () => {
  const duplicate = message({
    id: 'msg_aw_u1', conversationId: 'conv-alpha', role: 'user', order: 1,
    parts: [{ messageType: 'text', content: { text: 'Q1' } }],
    scopeKey: 'https://api.example.test|user-other',
  })
  const { root, prevHome, dbDir, run, prompts } = setupTodayWindow([1])
  try {
    rewriteTodayDb(dbDir, [1], { extraMessages: [duplicate] })
    assert.equal((await run()).imported, 1)
    assert.deepEqual(prompts(), ['Q1'])
  } finally {
    process.env.DSH_HOME = prevHome
    rmSync(root, { recursive: true, force: true })
  }
})

// 工具定义的输出 schema（execute 之后才注册完毕，按需现取）
let cachedSchema = null
function executeSchema() {
  if (cachedSchema) return cachedSchema
  const { ctx } = makeCtx(null, { real: true })
  apply(ctx)
  cachedSchema = chatDef(ctx, 'today').output.schema
  return cachedSchema
}
