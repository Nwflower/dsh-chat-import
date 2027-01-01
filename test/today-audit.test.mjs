// test/today-audit.test.mjs — PR #144 对抗性回归：统计聚合、scopeKey 隔离、移动窗口续写与稳定游标
//
// 全部夹具合成（字段形状取自真实样本的字段清单，零真实正文）。每条用例对应一个可复现的
// 失败条件，先红后绿。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { joinForPlatform } from '../lib/convert/util.mjs'
import { validateJsonSchemaValue } from '@deepseek-ai/dsh-tools'
import { apply } from '../lib/index.mjs'
import { convertTodayDb, convertTodaySession, extractTodaySessions } from '../lib/convert/today.mjs'
import { todayUserDataDirs } from '../lib/sources/today.mjs'
import { makeCtx, chatDef } from './_support/fake-host.mjs'
import { freshDshHome } from './_support/tmp-db.mjs'
import { dataRecordKey, logFile, ssv, v8Value } from './_support/leveldb-fixture.mjs'
import { assertSeqContinuity } from './_support/session-invariants.mjs'

const T0 = Date.parse('2026-12-01T10:00:00.000Z')
const iso = (offsetSeconds) => new Date(T0 + offsetSeconds * 1000).toISOString()
const text = (s) => [{ messageType: 'text', content: { text: s } }]

function msg(overrides) {
  const order = overrides.order ?? 0
  return {
    id: overrides.id ?? 'msg_aw_' + (overrides.role || 'x') + '_' + order,
    conversationId: overrides.conversationId ?? 'conv-synth',
    threadId: overrides.threadId ?? 'thread-synth',
    cursor: overrides.cursor ?? 'cur-' + order,
    role: overrides.role ?? 'user',
    state: overrides.state ?? 'completed',
    isFinal: overrides.isFinal ?? true,
    originClientMessageId: 'tc:task:' + order,
    createdAt: overrides.createdAt ?? iso(order),
    updatedAt: overrides.updatedAt ?? overrides.createdAt ?? iso(order),
    scopeKey: overrides.scopeKey ?? 'https://api.example.test|acct-A',
    segmentId: overrides.segmentId ?? 'seg-1',
    segmentOrder: order,
    body: { parts: overrides.parts ?? text(overrides.text ?? 'M' + order) },
  }
}

const rec = (value, key) => ({ key: key ?? dataRecordKey(6, 1, String(value.id)), value })
const segment = (conversationId, { id = 'seg-1', hasMoreOlder = true, scopeKey = 'https://api.example.test|acct-A' } = {}) => ({
  scopeKey, conversationId, id, oldestOrder: 0, newestOrder: 10,
  hasMoreOlder, hasMoreNewer: false, createdAt: iso(-3600), updatedAt: iso(10),
})

// ── E. 统计：unknownMessageTypes 聚合 + 重复分段计数 ───────────────────────────────

test('extractTodaySessions：unknownMessageTypes 在多个会话间累加，不被后一个会话覆盖', () => {
  const { sessions, stats } = extractTodaySessions({ records: [
    rec(msg({ id: 'u1', conversationId: 'convA', role: 'user', order: 0, parts: [
      text('Q1')[0], { messageType: 'widget_alpha', content: {} },
    ] })),
    rec(msg({ id: 'u2', conversationId: 'convB', role: 'user', order: 0, parts: [
      text('Q2')[0], { messageType: 'widget_alpha', content: {} }, { messageType: 'widget_beta', content: {} },
    ] })),
  ] })
  assert.equal(sessions.length, 2)
  assert.equal(stats.unknownParts, 3)
  assert.deepEqual(stats.unknownMessageTypes, { widget_alpha: 2, widget_beta: 1 }, '跨会话按类型累加')
})

test('extractTodaySessions：同一会话重复分段元数据只计一次 olderUncachedSegments', () => {
  const { sessions, stats } = extractTodaySessions({ records: [
    rec(msg({ id: 'u1', conversationId: 'convA', role: 'user', order: 0 })),
    rec(segment('convA', { id: 'seg-1' }), dataRecordKey(6, 6, 'seg-1')),
    // LevelDB 多版本 / 重复日志帧：同一 segment id 再次出现
    rec(segment('convA', { id: 'seg-1' }), dataRecordKey(6, 6, 'seg-1-v2')),
    rec(segment('convA', { id: 'seg-2' }), dataRecordKey(6, 6, 'seg-2')),
  ] })
  assert.equal(sessions[0].cachedSegments, 2, '分段按 id 去重')
  assert.equal(sessions[0].olderUncached, 2, 'seg-1 + seg-2')
  assert.equal(stats.olderUncachedSegments, 2, '同一分段重复记录不能重复计数')
})

test('extractTodaySessions：单会话/批量导入时 olderUncachedSegments 语义稳定', () => {
  const db = { records: [
    rec(msg({ id: 'u1', conversationId: 'convA', role: 'user', order: 0 })),
    rec(msg({ id: 'u2', conversationId: 'convB', role: 'user', order: 0 })),
    rec(segment('convA', { id: 'seg-1' }), dataRecordKey(6, 6, 'seg-1')),
    rec(segment('convB', { id: 'seg-2' }), dataRecordKey(6, 6, 'seg-2')),
    rec(segment('convB', { id: 'seg-2' }), dataRecordKey(6, 6, 'seg-2-dup')),
  ] }
  const { sessions, stats } = extractTodaySessions(db)
  assert.equal(stats.olderUncachedSegments, 2, 'convA 1 段 + convB 1 段（重复记录只算一次）')
  const a = sessions.find((s) => s.conversationId === 'convA')
  const b = sessions.find((s) => s.conversationId === 'convB')
  assert.equal(convertTodaySession(a).olderUncachedSegments, 1)
  assert.equal(convertTodaySession(b).olderUncachedSegments, 1)
  const { items } = convertTodayDb(db)
  assert.equal(items.length, 2)
  assert.equal(items.reduce((n, it) => n + (it.converted.olderUncachedSegments || 0), 0), stats.olderUncachedSegments,
    '批量导入各会话计数之和 = 汇总计数')
})

// ── C. scopeKey 隔离：账号身份 ─────────────────────────────────────────────────────

test('extractTodaySessions：不同 scopeKey 用相同 conversationId 时不能合并（独立账号）', () => {
  const { sessions, stats } = extractTodaySessions({ records: [
    rec(msg({ id: 'msg_aw_u1', conversationId: 'conv-shared', role: 'user', order: 0, text: '账号 A 提问', scopeKey: 'https://api.example.test|acct-A' })),
    rec(msg({ id: 'msg_aw_a1', conversationId: 'conv-shared', role: 'assistant', order: 1, text: '账号 A 回答', scopeKey: 'https://api.example.test|acct-A' })),
    rec(msg({ id: 'msg_aw_u1', conversationId: 'conv-shared', role: 'user', order: 0, text: '账号 B 提问', scopeKey: 'https://api.example.test|acct-B' })),
    rec(msg({ id: 'msg_aw_a1', conversationId: 'conv-shared', role: 'assistant', order: 1, text: '账号 B 回答', scopeKey: 'https://api.example.test|acct-B' })),
  ] })
  assert.equal(sessions.length, 2, '两个账号的独立会话不能合并')
  assert.equal(stats.duplicateMessages, 0, '不同账号的同 id 消息不是重复缓存，而是两份不同内容')
  const texts = sessions.map((s) => s.messages.map((m) => m.body.parts[0].content.text).join('/')).sort()
  assert.deepEqual(texts, ['账号 A 提问/账号 A 回答', '账号 B 提问/账号 B 回答'])
  assert.equal(new Set(sessions.map((s) => s.id)).size, 2, 'DSH sourceId 必须可区分两个账号')
})

test('extractTodaySessions：同 scopeKey 同 conversationId 下相同消息 id 仍按 id 去重', () => {
  const { sessions, stats } = extractTodaySessions({ records: [
    rec(msg({ id: 'msg_aw_u1', conversationId: 'conv-same', role: 'user', order: 0, text: 'Q1' })),
    rec(msg({ id: 'msg_aw_u1', conversationId: 'conv-same', role: 'user', order: 0, text: 'Q1' }), dataRecordKey(6, 1, 'dup-key')),
  ] })
  assert.equal(sessions.length, 1)
  assert.equal(sessions[0].messages.length, 1)
  assert.equal(stats.duplicateMessages, 1)
})

test('extractTodaySessions：D. Linux 按 XDG_CONFIG_HOME 定位应用 userData（绝对路径）', () => {
  const dirs = todayUserDataDirs('/home/tester', { XDG_CONFIG_HOME: '/custom/xdg' }, 'linux')
  assert.equal(dirs[0], joinForPlatform('linux', '/custom/xdg', 'Today CN'), 'Electron 默认 Linux appData 遵循 XDG_CONFIG_HOME')
  const rel = todayUserDataDirs('/home/tester', { XDG_CONFIG_HOME: 'relative/cfg' }, 'linux')
  const fallback = joinForPlatform('linux', '/home/tester', '.config', 'Today CN')
  assert.equal(rel[0], fallback, '相对路径的 XDG_CONFIG_HOME 不当作绝对路径')
})

// ── A. 移动窗口增量：稳定续写边界，不因未完成轮/同事件数改写而永久漏导 ────────────────

const DB_DIRNAME = 'http_today-desktop.localhost_0.indexeddb.leveldb'

function writeDb(dir, messages, { file = '000001.log', segments = [] } = {}) {
  mkdirSync(dir, { recursive: true })
  const entries = messages.map((value, i) => ({ key: dataRecordKey(6, 1, 'k-' + i), value: Buffer.from(ssv(v8Value(value))) }))
  segments.forEach((value, i) => entries.push({ key: dataRecordKey(6, 6, 'sk-' + i), value: Buffer.from(ssv(v8Value(value))) }))
  writeFileSync(join(dir, file), logFile(entries))
}

function rewriteDb(dir, messages, { file = '000001.log', segments = [] } = {}) {
  mkdirSync(dir, { recursive: true })
  for (const name of readdirSync(dir)) rmSync(join(dir, name))
  writeDb(dir, messages, { file, segments })
}

function setupWindow(messages, { segments = [] } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'dsh-today-audit-'))
  const dir = join(root, 'IndexedDB', DB_DIRNAME)
  writeDb(dir, messages, { segments })
  const prevHome = process.env.DSH_HOME
  process.env.DSH_HOME = freshDshHome('dsh-home-today-audit-')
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
    const value = await def.execute({ path: dir, ...args })
    assert.deepEqual(validateJsonSchemaValue(def.output.schema, value), [])
    return value
  }
  const prompts = () => [...persistence.sessions.values()].map((s) => s.events
    .filter((e) => e.type === 'user/message' && e.data.source.kind === 'user')
    .map((e) => e.data.content[0].text))
  const assistantTexts = () => [...persistence.sessions.values()].map((s) => s.events
    .filter((e) => e.type === 'assistant/message')
    .map((e) => e.data.message.content.map((c) => c.text).join('|')))
  const importsFile = () => join(process.env.DSH_HOME, 'dsh-chat-import', 'imports.json')
  const subOf = (conversationId) => {
    const data = JSON.parse(readFileSync(importsFile(), 'utf8'))
    const entry = Object.values(data.imports)[0]
    return entry && entry.sessions && entry.sessions['https://api.example.test|acct-A/' + conversationId]
  }
  const sessionsOf = (store) => [...store.sessions.keys()]
  return { root, dir, prevHome, run, prompts, assistantTexts, persistence, importsFile, subOf, sessionsOf }
}

function conv(orders, id = 'conv-win') {
  return orders.flatMap((n) => [
    msg({ id: 'msg_aw_u' + n, conversationId: id, role: 'user', order: n * 2, text: 'Q' + n }),
    msg({ id: 'msg_aw_a' + n, conversationId: id, role: 'assistant', order: n * 2 + 1, text: 'A' + n }),
  ])
}

test('A1：用户消息先导入，assistant 回复后出现（同轮内补全）→ 追加进既有轮，不造空提问轮', async () => {
  const initial = [msg({ id: 'msg_aw_u1', conversationId: 'conv-win', role: 'user', order: 0, text: 'Q1' })]
  const { root, dir, prevHome, run, prompts, assistantTexts, persistence, subOf } = setupWindow(initial)
  try {
    assert.equal((await run()).imported, 1)
    assert.deepEqual(prompts(), [['Q1']])
    assert.deepEqual(assistantTexts(), [[]])
    const firstEvents = persistence.sessions.get('import-conv-win').events.length
    rewriteDb(dir, [...initial, msg({ id: 'msg_aw_a1', conversationId: 'conv-win', role: 'assistant', order: 1, text: 'A1' })])
    const next = await run()
    // 轮内新增 assistant 消息（身份不在已导入集合里）：只追加新增部分，不写重复提问、
    // 不造空提问轮，也不计新轮；后到的回复必须进来（不能永久漏导）。
    assert.equal(next.results[0].status, 'appended', '同轮后到的 assistant 走增量追加')
    assert.equal(next.appended, 1)
    assert.deepEqual(prompts(), [['Q1']], '提问仍只有一条，没有被复制成第二轮或空提问轮')
    assert.deepEqual(assistantTexts(), [['A1']], '后到的回复内容确实写进会话')
    assert.equal(subOf('conv-win').turns, 1, 'registry 轮数 = 源轮数，不虚增')
    assert.equal(persistence.sessions.get('import-conv-win').events.length > firstEvents, true, '确实追加了事件')
    assertSeqContinuity(persistence.sessions.get('import-conv-win').events)
  } finally {
    process.env.DSH_HOME = prevHome
    rmSync(root, { recursive: true, force: true })
  }
})

test('A2：assistant 从 in_progress 变为 completed（同 id、同事件数、同 createdAt）→ 报 changedInPlace，不写盘', async () => {
  const inProgress = msg({ id: 'msg_aw_a1', conversationId: 'conv-win', role: 'assistant', order: 1, state: 'in_progress', text: '部分回答' })
  const completed = msg({
    id: inProgress.id, conversationId: inProgress.conversationId, role: 'assistant', order: 1,
    state: 'completed', text: '完整回答',
  })
  const initial = [msg({ id: 'msg_aw_u1', conversationId: 'conv-win', role: 'user', order: 0, text: 'Q1' }), inProgress]
  const { root, dir, prevHome, run, prompts, assistantTexts, persistence, subOf } = setupWindow(initial)
  try {
    assert.equal((await run()).imported, 1)
    assert.deepEqual(assistantTexts(), [['部分回答']])
    const beforeEvents = persistence.sessions.get('import-conv-win').events.length
    rewriteDb(dir, [initial[0], completed])
    const next = await run()
    // append-only 日志改不了已写轮：按 D29「同一轮内的改写仍只能报 changedInPlace」，
    // 不写盘、不替换、不另铸副本（用户要最新内容用显式 replace:true / force:true）。
    assert.equal(next.results[0].status, 'already-imported')
    assert.equal(next.results[0].changedInPlace, true, '既有轮原地改写按唯一口径报 changedInPlace')
    assert.equal(next.appended, 0)
    assert.equal(next.imported, 0)
    assert.equal(next.results[0].replaced, undefined)
    assert.deepEqual(prompts(), [['Q1']], '提问不重复')
    assert.deepEqual(assistantTexts(), [['部分回答']], '已写日志未被改写')
    assert.equal(persistence.sessions.get('import-conv-win').events.length, beforeEvents, 'DSH 日志长度不变')
    assert.equal(subOf('conv-win').turns, 1)
    assert.equal(persistence.sessions.size, 1, '不另铸副本')
  } finally {
    process.env.DSH_HOME = prevHome
    rmSync(root, { recursive: true, force: true })
  }
})

test('A3：同一消息 id 收到更新内容（事件数不变）→ 报 changedInPlace，不写盘', async () => {
  const u1 = msg({ id: 'msg_aw_u1', conversationId: 'conv-win', role: 'user', order: 0, text: 'Q1-v1' })
  const a1 = msg({ id: 'msg_aw_a1', conversationId: 'conv-win', role: 'assistant', order: 1, text: 'A1' })
  const { root, dir, prevHome, run, prompts, persistence, subOf } = setupWindow([u1, a1])
  try {
    assert.equal((await run()).imported, 1)
    const beforeEvents = persistence.sessions.get('import-conv-win').events.length
    rewriteDb(dir, [msg({ id: u1.id, conversationId: u1.conversationId, role: 'user', order: 0, text: 'Q1-v2' }), a1])
    const next = await run()
    assert.equal(next.results[0].status, 'already-imported')
    assert.equal(next.results[0].changedInPlace, true, '同 id 正文改写不能静默丢失，也不能重放成两条提问')
    assert.equal(next.appended, 0)
    assert.deepEqual(prompts()[0], ['Q1-v1'], '提问只有一份、保持已写内容')
    assert.equal(persistence.sessions.get('import-conv-win').events.length, beforeEvents, '日志长度不变')
    assert.equal(subOf('conv-win').turns, 1)
    assert.equal(persistence.sessions.size, 1)
  } finally {
    process.env.DSH_HOME = prevHome
    rmSync(root, { recursive: true, force: true })
  }
})

test('A4：一轮收到多个 assistant step（后续 assistant 消息追加，轮时间不变）→ 只追加新增 step，不计新轮', async () => {
  const initial = [
    msg({ id: 'msg_aw_u1', conversationId: 'conv-win', role: 'user', order: 0, text: 'Q1' }),
    msg({ id: 'msg_aw_a1', conversationId: 'conv-win', role: 'assistant', order: 1, text: 'A1-step1' }),
  ]
  const { root, dir, prevHome, run, prompts, assistantTexts, persistence, subOf } = setupWindow(initial)
  try {
    assert.equal((await run()).imported, 1)
    const beforeEvents = persistence.sessions.get('import-conv-win').events.length
    rewriteDb(dir, [...initial, msg({ id: 'msg_aw_a2', conversationId: 'conv-win', role: 'assistant', order: 2, text: 'A1-step2' })])
    const next = await run()
    assert.equal(next.results[0].status, 'appended', '同轮新增 assistant step 是新增消息，追加即可')
    assert.equal(next.appended, 1)
    assert.deepEqual(prompts()[0], ['Q1'], '不产出空提问轮')
    assert.deepEqual(assistantTexts()[0], ['A1-step1', 'A1-step2'], '两步内容都在同一轮里')
    assert.equal(subOf('conv-win').turns, 1, 'registry 轮数 = 源轮数')
    assert.equal(subOf('conv-win').turnWindow.count, 1, '窗口轮数不虚增')
    assert.equal(persistence.sessions.get('import-conv-win').events.length > beforeEvents, true)
    assertSeqContinuity(persistence.sessions.get('import-conv-win').events)
  } finally {
    process.env.DSH_HOME = prevHome
    rmSync(root, { recursive: true, force: true })
  }
})

test('A5：新轮出现时缓存窗口正在移动（旧轮淘汰 + 新轮追加）', async () => {
  const { root, dir, prevHome, run, prompts } = setupWindow(conv([1, 2]))
  try {
    assert.equal((await run()).imported, 1)
    assert.deepEqual(prompts()[0].filter(Boolean), ['Q1', 'Q2'])
    rewriteDb(dir, conv([2, 3]))
    const next = await run()
    assert.equal(next.appended, 1)
    assert.deepEqual(prompts()[0].filter(Boolean), ['Q1', 'Q2', 'Q3'])
  } finally {
    process.env.DSH_HOME = prevHome
    rmSync(root, { recursive: true, force: true })
  }
})

// ── B. 相等时间戳 / 稳定游标 ────────────────────────────────────────────────────────

test('B1：多个轮共享同一时间戳，且撞在上一窗口边界 → 稳定游标保证只续写新增轮', async () => {
  const sameTime = iso(100)
  const at = (role, id, order, textValue) => msg({
    id, conversationId: 'conv-tie', role, order,
    createdAt: sameTime, updatedAt: sameTime, text: textValue,
    cursor: 'cursor-' + id,
  })
  const initial = [
    at('user', 'msg_aw_u1', 0, 'Q1'), at('assistant', 'msg_aw_a1', 1, 'A1'),
    at('user', 'msg_aw_u2', 2, 'Q2'), at('assistant', 'msg_aw_a2', 3, 'A2'),
  ]
  const { root, dir, prevHome, run, prompts, persistence } = setupWindow(initial)
  try {
    assert.equal((await run()).imported, 1)
    assert.deepEqual(prompts()[0].filter(Boolean), ['Q1', 'Q2'])
    // 窗口移动：Q1/A1 淘汰；Q2/A2 留在边界；新增 Q3/A3 与 Q2 完全同一时间戳
    rewriteDb(dir, [
      at('user', 'msg_aw_u2', 2, 'Q2'), at('assistant', 'msg_aw_a2', 3, 'A2'),
      at('user', 'msg_aw_u3', 4, 'Q3'), at('assistant', 'msg_aw_a3', 5, 'A3'),
    ])
    const next = await run()
    assert.equal(next.appended, 1, '同时间戳的新轮必须靠稳定游标识别')
    assert.deepEqual(prompts()[0].filter(Boolean), ['Q1', 'Q2', 'Q3'])
    assertSeqContinuity(persistence.sessions.get('import-conv-tie').events)
  } finally {
    process.env.DSH_HOME = prevHome
    rmSync(root, { recursive: true, force: true })
  }
})

test('B3：边界轮提问被原地改写 → 报 changedInPlace，不写盘、提问不重复', async () => {
  const { root, dir, prevHome, run, prompts, assistantTexts, persistence, subOf } = setupWindow(conv([1, 2]))
  try {
    assert.equal((await run()).imported, 1)
    assert.deepEqual(prompts()[0].filter(Boolean), ['Q1', 'Q2'])
    const beforeEvents = persistence.sessions.get('import-conv-win').events.length
    const beforeSub = JSON.stringify(subOf('conv-win'))
    // 第二轮的提问被原地改写（同 id、同事件数）
    rewriteDb(dir, [
      msg({ id: 'msg_aw_u1', conversationId: 'conv-win', role: 'user', order: 2, text: 'Q1' }),
      msg({ id: 'msg_aw_a1', conversationId: 'conv-win', role: 'assistant', order: 3, text: 'A1' }),
      msg({ id: 'msg_aw_u2', conversationId: 'conv-win', role: 'user', order: 4, text: 'Q2-v2' }),
      msg({ id: 'msg_aw_a2', conversationId: 'conv-win', role: 'assistant', order: 5, text: 'A2' }),
    ])
    const next = await run()
    assert.equal(next.results[0].status, 'already-imported', '既有轮被改写 → 不写盘、不另铸副本')
    assert.equal(next.results[0].changedInPlace, true, '按 D29 报 changedInPlace')
    assert.equal(next.appended, 0)
    assert.equal(next.imported, 0)
    assert.equal(next.results[0].turns, 2, '轮数不变（重放会虚增成 3）')
    assert.deepEqual(prompts()[0].filter(Boolean), ['Q1', 'Q2'], '提问各一条，没有被复制')
    assert.deepEqual(assistantTexts()[0], ['A1', 'A2'])
    assert.equal(persistence.sessions.get('import-conv-win').events.length, beforeEvents, 'DSH 日志长度不变')
    assert.equal(persistence.sessions.size, 1)
    assert.equal(JSON.stringify(subOf('conv-win')), beforeSub, 'registry 游标不动')
    assertSeqContinuity(persistence.sessions.get('import-conv-win').events)
  } finally {
    process.env.DSH_HOME = prevHome
    rmSync(root, { recursive: true, force: true })
  }
})

test('B5：只有 updatedAt 变化（同步时间戳）→ 幂等跳过，不写盘也不报 changedInPlace', async () => {
  // 真实库里 updatedAt ≠ createdAt 是常态（流式快照每次落盘都会刷新它），它不改变任何
  // 模型可见内容。把它计入内容签名会让每次重扫都误判「边界轮被改写」。
  const same = (m) => ({ ...m, updatedAt: iso(m.segmentOrder + 500) })
  const { root, dir, prevHome, run, prompts, assistantTexts, persistence, subOf } = setupWindow(conv([1, 2]))
  try {
    assert.equal((await run()).imported, 1)
    const before = JSON.stringify(subOf('conv-win'))
    const firstEvents = persistence.sessions.get('import-conv-win').events.length
    rewriteDb(dir, conv([1, 2]).map(same), { file: '000002.log' })
    const next = await run()
    assert.equal(next.results[0].status, 'already-imported', '正文/状态/顺序全同，仅 updatedAt 变 → 不落盘')
    assert.equal(next.results[0].changedInPlace, undefined, '纯同步时间戳变化不算内容改写')
    assert.equal(next.appended, 0)
    assert.equal(next.imported, 0)
    assert.deepEqual(prompts()[0], ['Q1', 'Q2'], '提问没有被复制')
    assert.deepEqual(assistantTexts()[0], ['A1', 'A2'])
    assert.equal(persistence.sessions.get('import-conv-win').events.length, firstEvents, '日志长度不变')
    assert.equal(JSON.stringify(subOf('conv-win')), before, 'registry 游标未被动过')
  } finally {
    process.env.DSH_HOME = prevHome
    rmSync(root, { recursive: true, force: true })
  }
})

test('B6：同一轮连续两次原地改写 → 均报 changedInPlace，提问副本数恒为 1、日志长度不变', async () => {
  const { root, dir, prevHome, run, prompts, assistantTexts, persistence, subOf } = setupWindow(conv([1, 2]))
  try {
    assert.equal((await run()).imported, 1)
    const firstEvents = persistence.sessions.get('import-conv-win').events.length
    const edit = (v) => [
      msg({ id: 'msg_aw_u1', conversationId: 'conv-win', role: 'user', order: 2, text: 'Q1' }),
      msg({ id: 'msg_aw_a1', conversationId: 'conv-win', role: 'assistant', order: 3, text: 'A1' }),
      msg({ id: 'msg_aw_u2', conversationId: 'conv-win', role: 'user', order: 4, text: 'Q2' }),
      msg({ id: 'msg_aw_a2', conversationId: 'conv-win', role: 'assistant', order: 5, text: 'A2-' + v }),
    ]
    rewriteDb(dir, edit('v2'), { file: '000002.log' })
    const r2 = await run()
    assert.equal(r2.results[0].status, 'already-imported')
    assert.equal(r2.results[0].changedInPlace, true)
    rewriteDb(dir, edit('v3'), { file: '000003.log' })
    const r3 = await run()
    assert.equal(r3.results[0].status, 'already-imported')
    assert.equal(r3.results[0].changedInPlace, true)
    const sess = persistence.sessions.get('import-conv-win')
    assert.equal(prompts()[0].filter((p) => p === 'Q2').length, 1, '两次改写后 Q2 仍只有一条')
    assert.deepEqual(assistantTexts()[0], ['A1', 'A2'], '已写回答未被改写或复制')
    assert.equal(sess.events.length, firstEvents, '两次改写都不写盘')
    assert.equal(subOf('conv-win').turns, 2, '轮数不随改写次数累积')
    assert.equal(sess.events.every((e, i) => e.seq === i), true, '日志 seq 连续')
  } finally {
    process.env.DSH_HOME = prevHome
    rmSync(root, { recursive: true, force: true })
  }
})

test('B4：源未变的二次导入不虚报 olderTurnsSkipped；真正补回的旧轮只计未导入过的', async () => {
  const { root, dir, prevHome, run } = setupWindow(conv([3, 4]))
  try {
    assert.equal((await run()).imported, 1)
    // 同内容换文件重写（模拟 LevelDB 轮换）：源没变，3、4 轮早已导入，不能再报「补回旧轮」
    rewriteDb(dir, conv([3, 4]), { file: '000002.log' })
    const again = await run()
    assert.equal(again.alreadyImported, 1)
    assert.equal(again.results[0].olderTurnsSkipped, undefined, '已导入过的旧轮不是补回，不能重复上报')
    // 真正往上翻补回 1、2 轮：只有这两轮没进过会话，如实上报 2
    rewriteDb(dir, conv([1, 2, 3, 4]), { file: '000003.log' })
    const scrolled = await run()
    assert.equal(scrolled.results[0].alreadyImported, true)
    assert.equal(scrolled.results[0].olderTurnsSkipped, 2, '补回的 1、2 轮早于已导入起点')
    // 再导一次（源仍没变）：2 轮依旧早于已导入起点，与共用状态机同口径持续上报
    rewriteDb(dir, conv([1, 2, 3, 4]), { file: '000004.log' })
    const third = await run()
    assert.equal(third.results[0].olderTurnsSkipped, 2)
  } finally {
    process.env.DSH_HOME = prevHome
    rmSync(root, { recursive: true, force: true })
  }
})

test('B2：没有新游标的旧 registry 记录遇到变更时保守另铸副本，不误追加也不丢数据', async () => {
  const { root, dir, prevHome, run, prompts, importsFile } = setupWindow(conv([1, 2]))
  try {
    assert.equal((await run()).imported, 1)
    const data = JSON.parse(readFileSync(importsFile(), 'utf8'))
    delete data.imports[Object.keys(data.imports)[0]].sessions['https://api.example.test|acct-A/conv-win'].turnWindow.messages
    writeFileSync(importsFile(), JSON.stringify(data), 'utf8')
    rewriteDb(dir, conv([2, 3]))
    const next = await run()
    assert.equal(next.results[0].status, 'appended', '旧记录无游标但时间窗口仍可安全续写时不误铸副本')
    assert.equal(next.results[0].appendedTurns, 1)
    assert.equal(prompts()[0].filter(Boolean).join(','), 'Q1,Q2,Q3')
  } finally {
    process.env.DSH_HOME = prevHome
    rmSync(root, { recursive: true, force: true })
  }
})
