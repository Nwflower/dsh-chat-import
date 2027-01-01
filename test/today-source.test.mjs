// test/today-source.test.mjs — Today 来源的 host 面与工具层：库定位、摘要、发现扫描、导入编排
//
// 库同样是 LevelDB **目录**（Chromium IndexedDB），这里用合成字节造最小库（与
// test/doubao-indexeddb.test.mjs 同一套构造思路），fixtures 全合成、零真实正文。
// 覆盖：四种入口形态的库定位、摘要与导入口径一致、发现描述符、import_chat 集成
// （首导 / 幂等重导 / sessionIds 选择性补导 / 预览零副作用）与输出 schema 校验。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, statSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { joinForPlatform } from '../lib/convert/util.mjs'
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
import { dataRecordKey, logFile, ssv, v8Value } from './_support/leveldb-fixture.mjs'
import { assertSeqContinuity } from './_support/session-invariants.mjs'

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
    createdAt: overrides.createdAt || iso(overrides.order),
    updatedAt: overrides.createdAt || iso(overrides.order),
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
  const roaming = 'C:/Users/tester/AppData/Roaming'
  const dirs = todayUserDataDirs('C:/Users/tester', { APPDATA: roaming }, 'win32')
  assert.deepEqual(dirs, [
    joinForPlatform('win32', roaming, TODAY_APP_NAME),
    joinForPlatform('win32', roaming, 'Today'),
  ])
})

test('todayUserDataDirs：APPDATA 缺席时回退 home 下 AppData\\Roaming；非 Windows 走 Electron 默认位', () => {
  assert.deepEqual(todayUserDataDirs('C:/Users/tester', {}, 'win32')[0], joinForPlatform('win32', 'C:/Users/tester', 'AppData', 'Roaming', TODAY_APP_NAME))
  assert.equal(todayUserDataDirs('/Users/t', {}, 'darwin')[0], joinForPlatform('darwin', '/Users/t', 'Library', 'Application Support', TODAY_APP_NAME))
  assert.equal(todayUserDataDirs('/home/t', {}, 'linux')[0], joinForPlatform('linux', '/home/t', '.config', TODAY_APP_NAME))
  assert.equal(todayUserDataDirs('/home/t', { XDG_CONFIG_HOME: '/xdg' }, 'linux')[0], joinForPlatform('linux', '/xdg', TODAY_APP_NAME))
  assert.equal(todayUserDataDirs('/home/t', { XDG_CONFIG_HOME: 'relative/cfg' }, 'linux')[0], joinForPlatform('linux', '/home/t', '.config', TODAY_APP_NAME))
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
    assert.equal(read.sessions[0].conversationId, 'conv-alpha', 'updatedAt 新的在前')
    const summaries = readTodaySessionSummaries(dbDir)
    assert.deepEqual(summaries.map((s) => s.id.slice(s.id.indexOf('|') + 1).split('/').pop()), ['conv-alpha', 'conv-beta'])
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
    assert.equal(got.sessions[0].conversationId, 'conv-ok')
  }))

test('readTodayDb：CRC 校验失败的日志帧计入 badFrames（不再被静默丢掉）', () =>
  withTempDir((root) => {
    const dir = join(root, 'db')
    mkdirSync(dir, { recursive: true })
    const entries = [{
      key: dataRecordKey(6, 1, 'msg'),
      value: Buffer.from(ssv(v8Value(message({ id: 'msg_aw_ok', conversationId: 'conv-ok', role: 'user', order: 0, parts: [{ messageType: 'text', content: { text: '还能读' } }] })))),
    }]
    const good = logFile(entries)
    // 篡改帧头 CRC 一个字节 → 载荷完整但 CRC 不再匹配（必须计 badFrames）
    const tampered = Buffer.from(good)
    tampered[0] ^= 0xff
    writeFileSync(join(dir, '000001.log'), tampered)
    const got = readTodayDb(dir)
    assert.ok(got)
    assert.equal(got.badFrames, 1, '坏帧计数可见')
  }))

test('import today：读库丢帧（undecodable / 坏帧）随结果点名，不再藏成「全成功」', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-today-loss-'))
  const dbDir = join(root, 'IndexedDB', `http_today-desktop.localhost_0${TODAY_IDB_SUFFIX}`)
  mkdirSync(dbDir, { recursive: true })
  const entries = [{
    key: dataRecordKey(6, 1, 'msg-0'),
    value: Buffer.from(ssv(v8Value(message({ id: 'msg_aw_u1', conversationId: 'conv-loss', role: 'user', order: 0, parts: [{ messageType: 'text', content: { text: 'Q1' } }] })))),
  }]
  const good = logFile(entries)
  // 坏帧（帧头 CRC 被改，载荷仍可读）+ 解不开的记录（外置 blob）混在同一个库里
  const tampered = Buffer.from(good)
  tampered[0] ^= 0xff
  const extra = logFile([{ key: dataRecordKey(6, 1, 'bad'), value: Buffer.from([0xff, 0x11, 0x01, 0x00]) }])
  writeFileSync(join(dbDir, '000001.log'), Buffer.concat([tampered, extra]))
  const prevHome = process.env.DSH_HOME
  process.env.DSH_HOME = join(root, 'dsh-home')
  try {
    const { persistence, execute } = makeHost()
    const first = await execute({ path: dbDir })
    assert.equal(first.imported, 1)
    assert.ok(first.skipped >= 1, '丢帧必须以 skipped 条目点名')
    const reasons = first.results.map((r) => r.reason || '').join(' | ')
    assert.match(reasons, /undecodable/)
    assert.match(reasons, /badFrames/)
    assert.equal(persistence.sessions.size, 1)
    const preview = await execute({ path: dbDir, preview: true })
    const previewReasons = preview.results.map((r) => r.skipReason || '').join(' | ')
    assert.match(previewReasons, /undecodable/)
    assert.match(previewReasons, /badFrames/)
    assert.deepEqual(validateJsonSchemaValue(executeSchema(), first), [], '结果字段必须过 import_chat 输出 schema')
  } finally {
    process.env.DSH_HOME = prevHome
    rmSync(root, { recursive: true, force: true })
  }
})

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
    const selected = await fresh.execute({ path: dbDir, sessionIds: ['https://api.example.test|user-synth/conv-beta'] })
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

// 把库目录内容整体换成给定消息（换文件名模拟 LevelDB 轮换，也测试内容签名）
function writeTodayDbMessages(dir, messages, { file = '000001.log' } = {}) {
  mkdirSync(dir, { recursive: true })
  for (const name of readdirSync(dir)) rmSync(join(dir, name))
  writeFakeTodayDb(dir, { messages, segment: null })
  if (file !== '000001.log') {
    const body = readFileSync(join(dir, '000001.log'))
    rmSync(join(dir, '000001.log'))
    writeFileSync(join(dir, file), body)
  }
}

// 原地重写同一个 .log（不删除不新建）：追加内容只改文件大小/mtime，目录 mtime 不变
// （真实 LevelDB 往活跃 .log 追加就是这个形状）——与 test/moving-window.test.mjs 同法。
function appendTodayTurnsInPlace(dir, orders) {
  writeFakeTodayDb(dir, { messages: todayTurns(orders), segment: null })
}

// 每次改写库目录里的 .log（换文件名模拟 LevelDB 轮换，也测试内容签名）
function rewriteTodayDb(dir, orders, { file = '000001.log', extraMessages = [], messages = null } = {}) {
  writeTodayDbMessages(dir, messages ?? [...todayTurns(orders), ...extraMessages], { file })
}

function setupTodayWindow(orders, { messages = null } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'dsh-today-window-'))
  const dbDir = join(root, 'IndexedDB', `http_today-desktop.localhost_0${TODAY_IDB_SUFFIX}`)
  writeTodayDbMessages(dbDir, messages ?? todayTurns(orders))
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
    // 往上翻补回更早的轮 1、2：append-only 会话插不进去，只上报 olderTurnsSkipped。
    // 口径与共用状态机（D29）一致：只计**从未导入过**的轮（1、2），已导入的 3、4 不算补回。
    rewriteTodayDb(dbDir, [1, 2, 3, 4], { file: '000002.log' })
    const scrolled = await run()
    assert.equal(scrolled.alreadyImported, 1)
    assert.equal(scrolled.results[0].olderTurnsSkipped, 2, '补回的 2 轮早于已导入起点，逐个上报')
    assert.deepEqual(prompts(), ['Q3,Q4'])
    // 补回旧轮的同时又多了新轮：只续写新轮
    rewriteTodayDb(dbDir, [1, 2, 3, 4, 5], { file: '000003.log' })
    const both = await run()
    assert.equal(both.results[0].appendedTurns, 1)
    assert.equal(both.results[0].olderTurnsSkipped, 2)
    assert.deepEqual(prompts()[0], 'Q3,Q4,Q5')
    // force：另铸一份完整副本（含被跳过的更早轮），原会话保留
    const forced = await run({ force: true })
    assert.equal(forced.results[0].olderTurnsSkipped, undefined)
    assert.equal(prompts().includes('Q1,Q2,Q3,Q4,Q5'), true, 'force 副本包含完整轮次')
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

test('import today：往已有 .log 追加新轮时目录 stat 不变也能续写（contentSignature 生效）', async () => {
  const { root, prevHome, dbDir, run, prompts } = setupTodayWindow([1])
  try {
    assert.equal((await run()).imported, 1)
    assert.equal((await run()).alreadyImported, 1)
    const before = statSync(dbDir).mtimeMs
    // 原地重写同一个 000001.log 追加第 2 轮：目录 mtime 不变（真实 LevelDB 往活跃 .log
    // 追加就是这个形状），只有文件签名能看出变化——与 test/moving-window.test.mjs 同口径
    appendTodayTurnsInPlace(dbDir, [1, 2])
    assert.equal(statSync(dbDir).mtimeMs, before, '夹具前提：目录 mtime 没变')
    const grew = await run()
    assert.equal(grew.appended, 1, '追加的新轮必须被发现并续写（不是短路径跳过）')
    assert.equal(grew.results[0].appendedTurns, 1)
    assert.deepEqual(prompts(), ['Q1,Q2'])
    // 内容没变时仍走短路径
    assert.equal((await run()).alreadyImported, 1)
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
    const summary = readTodaySessionSummaries(dbDir).find((s) => s.id === 'https://api.example.test|user-synth/conv-orphan')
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

// 缓存从回答中间开始：第一轮是孤儿 assistant（空提问），之后才是完整的 Q1/A1。
function orphanFirstTurn({ a0Time, q1Time, a1Time }) {
  const text = (value) => [{ messageType: 'text', content: { text: value } }]
  return [
    message({ id: 'msg_aw_a0', conversationId: 'conv-orphan', role: 'assistant', order: 10, createdAt: iso(a0Time), parts: text('合成回答零') }),
    message({ id: 'msg_aw_u1', conversationId: 'conv-orphan', role: 'user', order: 20, createdAt: iso(q1Time), parts: text('Q1') }),
    message({ id: 'msg_aw_a1', conversationId: 'conv-orphan', role: 'assistant', order: 30, createdAt: iso(a1Time), parts: text('合成回答一') }),
  ]
}

function orphanPrompt(q0Time) {
  return message({
    id: 'msg_aw_u0', conversationId: 'conv-orphan', role: 'user', order: 5, createdAt: iso(q0Time),
    parts: [{ messageType: 'text', content: { text: 'Q0' } }],
  })
}

test('import today：首轮从回答中间开始（空提问），往上翻补全开头不把已导入的轮当成新轮', async () => {
  const initial = orphanFirstTurn({ a0Time: 10, q1Time: 20, a1Time: 30 })
  const { root, prevHome, dbDir, run, prompts, persistence } = setupTodayWindow(null, { messages: initial })
  try {
    assert.equal((await run()).imported, 1)
    assert.deepEqual(prompts(), [',Q1'], '首轮空提问 + 第二轮 Q1')
    // 往上翻：同一轮的开头 Q0 补全（比已缓存的 A0 更早），按源序排在 A0 之前
    rewriteTodayDb(dbDir, [], { file: '000002.log', messages: [orphanPrompt(5), ...initial] })
    const scrolled = await run()
    assert.equal(scrolled.imported, 0)
    assert.equal(scrolled.alreadyImported, 1)
    assert.equal(scrolled.results[0].appendedTurns, undefined, '补全的同一轮不能当成新轮追加')
    assert.deepEqual(prompts(), [',Q1'], '已导入的轮不重复')
    // 之后又出现新轮：仍能正常续写，轮号与 seq 连续
    const later = [
      orphanPrompt(5), ...initial,
      message({ id: 'msg_aw_u2', conversationId: 'conv-orphan', role: 'user', order: 40, createdAt: iso(40), parts: [{ messageType: 'text', content: { text: 'Q2' } }] }),
      message({ id: 'msg_aw_a2', conversationId: 'conv-orphan', role: 'assistant', order: 50, createdAt: iso(50), parts: [{ messageType: 'text', content: { text: '合成回答二' } }] }),
    ]
    rewriteTodayDb(dbDir, [], { file: '000003.log', messages: later })
    const appended = await run()
    assert.equal(appended.results[0].appendedTurns, 1)
    assert.deepEqual(prompts(), [',Q1,Q2'])
    assertSeqContinuity(persistence.sessions.get('import-conv-orphan').events)
  } finally {
    process.env.DSH_HOME = prevHome
    rmSync(root, { recursive: true, force: true })
  }
})

test('import today：补全的提问时间戳比已缓存消息还晚时，轮时间取该轮最早消息，不把已导入的轮当成新轮', async () => {
  // 首轮孤儿 assistant 的 createdAt 是 10；第二轮提问 Q1 是 30（上次导入的末轮）
  const initial = orphanFirstTurn({ a0Time: 10, q1Time: 30, a1Time: 40 })
  const { root, prevHome, dbDir, run, prompts } = setupTodayWindow(null, { messages: initial })
  try {
    assert.equal((await run()).imported, 1)
    assert.deepEqual(prompts(), [',Q1'])
    // 往上翻补回 Q0，它的 createdAt（35）比已缓存的 A0 还晚（时钟偏差/回填），也晚于上次末轮 Q1（30）。
    // 轮时间必须取该轮最早消息的时间（10），不能被补回的消息拉后成「新轮」而重复追加。
    rewriteTodayDb(dbDir, [], { file: '000002.log', messages: [orphanPrompt(35), ...initial] })
    const scrolled = await run()
    assert.equal(scrolled.imported, 0)
    assert.equal(scrolled.results[0].appendedTurns, undefined)
    assert.deepEqual(prompts(), [',Q1'], '已导入的 Q1 不被重复追加')
    assert.equal(readTodayDb(dbDir).sessions[0].turns[0].time, T0 + 10 * 1000, '首轮时间仍是该轮最早消息的 createdAt')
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
