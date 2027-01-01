// test/today-cursor-audit.test.mjs — PR #144 游标续写与持久化原子性的深度审计回归（合成数据）
//
// 覆盖：DSH append 失败后的游标可恢复性、三次连续导入的完全幂等、
// 游标路径与全量路径的同口径计数、以及边界轮改写/窗口滑动/上翻补回/同时间戳等对抗形状。
// 全部走真实 import_chat 编排 + 持久化层（fake host 内存宿主 + 真实临时 LevelDB 目录）。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { validateJsonSchemaValue } from '@deepseek-ai/dsh-tools'
import { apply } from '../lib/index.mjs'
import { makeCtx, chatDef } from './_support/fake-host.mjs'
import { dataRecordKey, logFile, ssv, v8Value } from './_support/leveldb-fixture.mjs'
import { assertSeqContinuity } from './_support/session-invariants.mjs'

const T0 = Date.parse('2026-12-01T10:00:00.000Z')
const iso = (offsetSeconds) => new Date(T0 + offsetSeconds * 1000).toISOString()
const text = (s) => [{ messageType: 'text', content: { text: s } }]
const DB_DIRNAME = 'http_today-desktop.localhost_0.indexeddb.leveldb'
const SCOPE = 'https://api.example.test|acct-A'

function msg(overrides) {
  const order = overrides.order ?? 0
  return {
    id: overrides.id ?? 'msg_aw_' + (overrides.role || 'x') + '_' + order,
    conversationId: overrides.conversationId ?? 'conv-cursor',
    threadId: 'thread-synth',
    cursor: overrides.cursor ?? 'cur-' + order,
    role: overrides.role ?? 'user',
    state: overrides.state ?? 'completed',
    isFinal: true,
    originClientMessageId: 'tc:task:' + order,
    createdAt: overrides.createdAt ?? iso(order),
    updatedAt: overrides.updatedAt ?? overrides.createdAt ?? iso(order),
    scopeKey: overrides.scopeKey ?? SCOPE,
    segmentId: overrides.segmentId ?? 'seg-1',
    segmentOrder: order,
    body: { parts: overrides.parts ?? text(overrides.text ?? 'M' + order) },
  }
}

function writeDb(dir, messages, { file = '000001.log' } = {}) {
  mkdirSync(dir, { recursive: true })
  const entries = messages.map((value, i) => ({ key: dataRecordKey(6, 1, 'k-' + i), value: Buffer.from(ssv(v8Value(value))) }))
  writeFileSync(join(dir, file), logFile(entries))
}

function rewriteDb(dir, messages, opts) {
  mkdirSync(dir, { recursive: true })
  for (const name of readdirSync(dir)) rmSync(join(dir, name))
  writeDb(dir, messages, opts)
}

function setupWindow(messages, { injectPersistence = null } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'dsh-today-cursor-'))
  const dir = join(root, 'IndexedDB', DB_DIRNAME)
  writeDb(dir, messages)
  const prevHome = process.env.DSH_HOME
  process.env.DSH_HOME = mkdtempSync(join(tmpdir(), 'dsh-home-today-cursor-'))
  const { ctx, persistence } = makeCtx(null, { real: true })
  const { stat } = ctx.fs
  ctx.fs.stat = async (target) => {
    const info = await stat.call(ctx.fs, target)
    if (!info || info.type !== 'directory') return info
    const st = statSync(target.displayPath)
    return { ...info, size: st.size, version: String(st.mtimeMs) }
  }
  if (injectPersistence) injectPersistence(persistence)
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
  const promptsOf = (sess) => sess.events
    .filter((e) => e.type === 'user/message' && e.data.source.kind === 'user')
    .map((e) => e.data.content[0].text)
  const importsFile = () => join(process.env.DSH_HOME, 'dsh-chat-import', 'imports.json')
  const registry = () => JSON.parse(readFileSync(importsFile(), 'utf8'))
  const sub = (id = SCOPE + '/conv-cursor') => {
    const entry = Object.values(registry().imports)[0]
    return entry && entry.sessions && entry.sessions[id]
  }
  const cleanup = () => {
    process.env.DSH_HOME = prevHome
    rmSync(root, { recursive: true, force: true })
    rmSync(join(tmpdir(), 'unused'), { force: true })
  }
  return { root, dir, prevHome, run, prompts, promptsOf, assistantTexts, persistence, registry, sub, cleanup }
}

function conv(orders, id = 'conv-cursor') {
  return orders.flatMap((n) => [
    msg({ id: 'msg_aw_u' + n, conversationId: id, role: 'user', order: n * 2, text: 'Q' + n }),
    msg({ id: 'msg_aw_a' + n, conversationId: id, role: 'assistant', order: n * 2 + 1, text: 'A' + n }),
  ])
}

function hookAppendFailure(persistence) {
  const realAppend = persistence.append
  let failNext = false
  persistence.append = async (id, events) => {
    if (failNext) { failNext = false; throw new Error('INJECTED_APPEND_FAILURE') }
    return realAppend(id, events)
  }
  persistence.failNextAppend = () => { failNext = true }
}

// ── 1. 游标落盘顺序：append 失败后不能永久跳过增量 ──────────────────────────────

test('C1：DSH append 失败后游标不前进，重试补齐增量且不重复追加', async () => {
  let persistence
  const s = setupWindow(conv([1]), { injectPersistence: (p) => { persistence = p; hookAppendFailure(p) } })
  try {
    assert.equal((await s.run()).imported, 1)
    const before = JSON.stringify(s.sub().turnWindow)
    rewriteDb(s.dir, conv([1, 2]))
    persistence.failNextAppend()
    await assert.rejects(() => s.run(), /INJECTED_APPEND_FAILURE/)
    assert.equal(JSON.stringify(s.sub().turnWindow), before, 'append 失败时 registry 游标必须保持原样')
    assert.deepEqual(s.prompts()[0], ['Q1'], '失败时 DSH 侧没有半截增量')

    const retry = await s.run()
    assert.equal(retry.imported, 0)
    assert.equal(retry.appended, 1)
    assert.equal(retry.results[0].appendedTurns, 1)
    assert.deepEqual(s.prompts()[0], ['Q1', 'Q2'])
    assert.deepEqual(s.assistantTexts()[0], ['A1', 'A2'])
    assertSeqContinuity(persistence.sessions.get('import-conv-cursor').events)

    // 重试成功后源不变 → 完全幂等
    const again = await s.run()
    assert.equal(again.alreadyImported, 1)
    assert.equal(again.appended, 0)
    assert.deepEqual(s.prompts()[0], ['Q1', 'Q2'])
  } finally { s.cleanup() }
})

// ── 2. 三次连续导入：首导 → 源追加增量再导 → 源不变再导 ────────────────────────

test('C2：三次连续导入（首导 / 增量续写 / 源不变重导）第三次完全幂等且走 registry 短路径', async () => {
  let persistence
  const s = setupWindow(conv([1]), { injectPersistence: (p) => { persistence = p } })
  try {
    const first = await s.run()
    assert.equal(first.imported, 1)
    assert.equal(first.appended, 0)
    assert.deepEqual(s.prompts()[0], ['Q1'])
    assert.equal(persistence.sessions.size, 1)
    const firstEvents = [...persistence.sessions.values()][0].events.length
    const firstCwd = s.sub().turnWindow.messages.lastId
    assert.equal(firstCwd, 'msg_aw_a1')

    // 第二次：往已有 .log 原地追加第 2 轮（目录 stat 不变，只有内容签名能发现）
    rewriteDb(s.dir, conv([1, 2]))
    const second = await s.run()
    assert.equal(second.imported, 0)
    assert.equal(second.appended, 1)
    assert.equal(second.results[0].appendedTurns, 1)
    assert.deepEqual(s.prompts()[0], ['Q1', 'Q2'])
    assert.deepEqual(s.assistantTexts()[0], ['A1', 'A2'])
    assertSeqContinuity(persistence.sessions.get('import-conv-cursor').events)
    const secondEvents = [...persistence.sessions.values()][0].events.length
    assert.ok(secondEvents > firstEvents)
    // 追加后游标里的落盘基线必须跟着走：陈旧时 cursorEntryMatches 的 fromSeq === expected
    // 恒不成立，每次重扫都要整读整库（慢路径），补回旧轮的 olderTurnsSkipped 也不再上报。
    const tw2 = s.sub().turnWindow
    assert.equal(tw2.storedEvents, secondEvents, 'turnWindow.storedEvents = 追加后的实测日志长度')
    assert.equal(s.sub().storedEvents, secondEvents, '顶层基线同值')
    assert.equal(tw2.count, 2, 'turnWindow.count = DSH 会话里已写入的轮数')

    // 第三次：源完全不变（不改文件、不改 mtime、不改目录 stat）→ registry 短路径
    const third = await s.run()
    assert.equal(third.imported, 0)
    assert.equal(third.appended, 0)
    assert.equal(third.alreadyImported, 1)
    assert.equal(third.skipped, 0)
    assert.equal(third.results[0].status, 'already-imported')
    assert.equal(third.results[0].messages, 0)
    assert.equal([...persistence.sessions.values()][0].events.length, secondEvents, '0 新事件')
    assert.deepEqual(s.prompts()[0], ['Q1', 'Q2'], '0 append、提问不变')
    assert.equal(s.sub().turnWindow.messages.lastId, 'msg_aw_a2', '游标未漂移')
    assertSeqContinuity(persistence.sessions.get('import-conv-cursor').events)
  } finally { s.cleanup() }
})

// ── 2b. 「源未变」短路径：不改源的重导整库都不读 ───────────────────────────────

test('C2b：源完全不动的重导走 multiShortPath（整库不读、日志不读）', async () => {
  let persistence
  const s = setupWindow(conv([1]), { injectPersistence: (p) => { persistence = p } })
  try {
    assert.equal((await s.run()).imported, 1)
    // 短路径的判据是「这次连源都不必读」：readFrom / inspect 一次都不该发生。
    // 反向对照在下面 C2c——源内容变了时同一批读调用必须出现，否则这条否定式断言
    // 只是「读面根本没被用到」的空断言。
    const before = persistence.calls.length
    const again = await s.run()
    assert.equal(again.total, 1, 'multiShortPath 返回的是批量跳过形态')
    assert.equal(again.alreadyImported, 1)
    assert.equal(again.appended, 0)
    assert.deepEqual(persistence.calls.slice(before).filter((c) => c === 'readFrom' || c === 'inspect'), [],
      '源未变时不读任何会话日志（multiShortPath 生效）')
    assert.deepEqual(s.prompts()[0], ['Q1'])
  } finally { s.cleanup() }
})

test('C2c：源变化时短路径必须放行（读日志并续写）——C2b 的肯定式差分对照', async () => {
  let persistence
  const s = setupWindow(conv([1]), { injectPersistence: (p) => { persistence = p } })
  try {
    assert.equal((await s.run()).imported, 1)
    const before = persistence.calls.length
    rewriteDb(s.dir, conv([1, 2]), { file: '000002.log' })
    const grew = await s.run()
    assert.equal(grew.appended, 1, '源变了就必须离开短路径')
    assert.ok(persistence.calls.slice(before).includes('readFrom'),
      '变化路径确实读了目标日志（证明 C2b 里读不到 readFrom 是短路径生效，不是从没读面）')
    assert.deepEqual(s.prompts()[0], ['Q1', 'Q2'])
  } finally { s.cleanup() }
})

// ── 3. tailHash / boundaryTailHash 同口径 + assistant-only 增量归属 ──────────────

test('C3：首次导入与游标续写写出同口径 tailHash/boundaryTailHash；assistant-only 增量只追加不造空提问轮', async () => {
  const initial = [msg({ id: 'u1', role: 'user', order: 0, text: 'Q1' })]
  const grown = [...initial, msg({ id: 'a1', role: 'assistant', order: 1, text: 'A1' })]
  const s = setupWindow(initial)
  try {
    assert.equal((await s.run()).imported, 1)
    const w0 = s.sub().turnWindow
    assert.equal(w0.tailHash, w0.boundaryTailHash, '首次导入两条 hash 同口径')
    assert.equal(w0.tailCount, 1)

    rewriteDb(s.dir, grown)
    const next = await s.run()
    assert.equal(next.results[0].status, 'appended', '同轮后到的 assistant 是新增消息，走追加')
    assert.equal(next.appended, 1)
    assert.deepEqual(s.prompts()[0], ['Q1'], '增量没有 user 消息 → 并入既有轮，不造空提问轮')
    assert.deepEqual(s.assistantTexts()[0], ['A1'], '后到的 assistant 确实落盘')
    assert.equal(s.sub().turns, 1, 'registry 轮数 = 源轮数，不虚增')
    assert.equal(s.sub().turnWindow.count, 1, '窗口轮数同样不虚增')
    assertSeqContinuity(s.persistence.sessions.get('import-conv-cursor').events)
    const w1 = s.sub().turnWindow
    assert.equal(w1.tailHash, w1.boundaryTailHash, '游标续写两条 hash 仍同口径')
    assert.equal(w1.messages.lastId, 'a1')
    assert.equal(w1.storedEvents, s.persistence.sessions.get('import-conv-cursor').events.length, '落盘基线跟着游标走')
    assert.equal((await s.run()).alreadyImported, 1, 'hash 口径一致 → 下次幂等')
  } finally { s.cleanup() }
})

// ── 4. 边界轮原地改写 → changedInPlace（不写盘、提问不重复）───────────────────────

test('C4：边界轮提问被原地改写 → changedInPlace 不写盘，提问不重复、轮数不虚增', async () => {
  const s = setupWindow(conv([1, 2]))
  try {
    assert.equal((await s.run()).imported, 1)
    const beforeEvents = s.persistence.sessions.get('import-conv-cursor').events.length
    const beforeSub = JSON.stringify(s.sub())
    rewriteDb(s.dir, [
      msg({ id: 'msg_aw_u1', role: 'user', order: 2, text: 'Q1' }),
      msg({ id: 'msg_aw_a1', role: 'assistant', order: 3, text: 'A1' }),
      msg({ id: 'msg_aw_u2', role: 'user', order: 4, text: 'Q2-v2' }),
      msg({ id: 'msg_aw_a2', role: 'assistant', order: 5, text: 'A2' }),
    ])
    const next = await s.run()
    assert.equal(next.results[0].status, 'already-imported', '既有轮被改写 → 不写盘（重放会把 Q2 写成两份）')
    assert.equal(next.results[0].changedInPlace, true, '按 D29 报 changedInPlace')
    assert.equal(next.appended, 0)
    assert.equal(next.imported, 0)
    assert.equal(next.results[0].turns, 2, '轮数不变（重放会虚增成 3）')
    assert.deepEqual(s.prompts()[0], ['Q1', 'Q2'], '提问各一条，且改写后内容不进日志')
    assert.deepEqual(s.assistantTexts()[0], ['A1', 'A2'])
    assert.equal(s.persistence.sessions.get('import-conv-cursor').events.length, beforeEvents, 'DSH 日志长度不变')
    assert.equal(s.persistence.sessions.size, 1, '不另铸副本')
    assert.equal(JSON.stringify(s.sub()), beforeSub, 'registry 游标不动')
    assertSeqContinuity(s.persistence.sessions.get('import-conv-cursor').events)
  } finally { s.cleanup() }
})

// ── 4b. 混合增量：边界轮后到 assistant + 新开一轮 ────────────────────────────

test('C4b：混合增量（边界轮后到 assistant step + 新一轮）不留空提问轮、不虚增轮数', async () => {
  const s = setupWindow(conv([1, 2]))
  try {
    assert.equal((await s.run()).imported, 1)
    const beforeEvents = s.persistence.sessions.get('import-conv-cursor').events.length
    rewriteDb(s.dir, [
      ...conv([1, 2]),
      msg({ id: 'msg_aw_a2b', role: 'assistant', order: 6, text: 'A2b' }),
      msg({ id: 'msg_aw_u3', role: 'user', order: 7, text: 'Q3' }),
      msg({ id: 'msg_aw_a3', role: 'assistant', order: 8, text: 'A3' }),
    ], { file: '000002.log' })
    const next = await s.run()
    const sess = s.persistence.sessions.get('import-conv-cursor')
    assert.equal(next.results[0].status, 'appended')
    assert.equal(next.appended, 1)
    assert.deepEqual(s.prompts()[0], ['Q1', 'Q2', 'Q3'], '提问里没有空串（孤儿 assistant 段不被写成空提问轮）')
    assert.equal(s.prompts()[0].filter((p) => p === '').length, 0)
    assert.deepEqual(s.assistantTexts()[0], ['A1', 'A2', 'A2b', 'A3'], '后到的 assistant step 与新一轮回复都续写进来了')
    assert.equal(s.sub().turns, 3, 'registry 轮数 = 源轮数 3（空提问轮路径会算成 4）')
    assert.equal(s.sub().turnWindow.count, 3)
    assert.equal(s.sub().turnWindow.storedEvents, sess.events.length, '落盘基线同步')
    assert.ok(sess.events.length > beforeEvents, '确实追加了事件')
    assertSeqContinuity(sess.events)
    // 幂等
    assert.equal((await s.run()).alreadyImported, 1)
  } finally { s.cleanup() }
})

test('C7：用户已在 DSH 续聊后源新增一轮 → 另铸副本（continued-in-dsh），原会话不被写脏', async () => {
  let persistence
  const s = setupWindow(conv([1]), { injectPersistence: (p) => { persistence = p } })
  try {
    assert.equal((await s.run()).imported, 1)
    const original = persistence.sessions.get('import-conv-cursor')
    const baseline = s.sub().turnWindow.storedEvents
    assert.equal(baseline, original.events.length, '夹具前提：游标基线 = 首导后的实测日志长度')
    // 用户在 DSH 里自己续聊一条（日志长度超过落盘基线）
    original.events.push({
      type: 'user/message', seq: original.events.length, time: Date.now(), surfaceOp: 'append',
      data: { id: 'u-mine', role: 'user', content: [{ type: 'text', text: 'MINE' }], source: { kind: 'user' } },
    })
    const userEvents = original.events.length
    rewriteDb(s.dir, conv([1, 2]), { file: '000002.log' })
    const next = await s.run()
    assert.equal(next.results[0].status, 'imported', '续聊过的会话不能被追加——另铸完整副本')
    assert.equal(next.imported, 1)
    assert.equal(next.appended, 0)
    assert.equal(next.results[0].reimported.reason, 'continued-in-dsh')
    assert.notEqual(next.results[0].sessionId, 'import-conv-cursor', '副本是新 id')
    assert.equal(persistence.sessions.size, 2)
    // 原会话一字未动（否定式断言 + 下面这条肯定式差分：新内容只出现在副本里）
    assert.equal(persistence.sessions.get('import-conv-cursor').events.length, userEvents, '原会话日志长度不变')
    assert.deepEqual(s.promptsOf(persistence.sessions.get('import-conv-cursor')), ['Q1', 'MINE'], '原会话仍是用户自己的对话')
    const copy = next.results[0].sessionId
    assert.deepEqual(s.promptsOf(persistence.sessions.get(copy)), ['Q1', 'Q2'], '源的新内容进的是副本')
  } finally { s.cleanup() }
})

test('C8：DSH 日志被截短（长度 < 落盘基线）→ 跳过并上报 storedShrunk，日志不再被写', async () => {
  let persistence
  const s = setupWindow(conv([1, 2]), { injectPersistence: (p) => { persistence = p } })
  try {
    assert.equal((await s.run()).imported, 1)
    const sess = persistence.sessions.get('import-conv-cursor')
    const baseline = s.sub().turnWindow.storedEvents
    // 外部把日志截短（丢掉末轮收尾几条）
    sess.events.splice(sess.events.length - 3, 3)
    const truncated = sess.events.length
    assert.ok(truncated < baseline, '夹具前提：日志确实比基线短')
    rewriteDb(s.dir, conv([1, 2, 3]), { file: '000002.log' })
    const next = await s.run()
    assert.equal(next.results[0].status, 'already-imported')
    assert.equal(next.results[0].storedShrunk, true, '截短要如实上报（共用状态机同口径）')
    assert.equal(next.appended, 0)
    assert.equal(next.imported, 0)
    // 肯定式差分：截短后的日志内容确实是残缺的原样，且新轮 Q3 没被接上去
    assert.equal(persistence.sessions.get('import-conv-cursor').events.length, truncated, '日志长度停在截短值')
    assert.deepEqual(s.prompts()[0], ['Q1', 'Q2'])
    assert.equal(s.prompts()[0].includes('Q3'), false)
    assert.equal(persistence.sessions.size, 1, '既不追加也不另铸副本')
  } finally { s.cleanup() }
})

// ── 4d. 追加后补回更早的轮：olderTurnsSkipped 仍如实上报（游标基线不陈旧）──────

test('C9：appended 之后再补回更早一轮 → olderTurnsSkipped 仍上报', async () => {
  const s = setupWindow(conv([1, 2]))
  try {
    assert.equal((await s.run()).imported, 1)
    rewriteDb(s.dir, conv([1, 2, 3]), { file: '000002.log' })
    assert.equal((await s.run()).results[0].status, 'appended')
    rewriteDb(s.dir, [
      msg({ id: 'msg_aw_u0', role: 'user', order: 0, text: 'Q0' }),
      msg({ id: 'msg_aw_a0', role: 'assistant', order: 1, text: 'A0' }),
      ...conv([1, 2, 3]),
    ], { file: '000003.log' })
    const back = await s.run()
    assert.equal(back.results[0].status, 'already-imported')
    assert.equal(back.results[0].olderTurnsSkipped, 1, '补回的旧轮数要报得出来（游标 storedEvents 陈旧时这里会静默丢字段）')
    assert.deepEqual(s.prompts()[0], ['Q1', 'Q2', 'Q3'])
  } finally { s.cleanup() }
})

// ── 5. 窗口滑动 / 历史补回 / 相同时间戳 ──────────────────────────────────────────

test('C5：窗口滑动 [1,2]→[2,3] 与历史补回 [3,4]→[1,2,3,4] 均不误判、不重复', async () => {
  const s = setupWindow(conv([1, 2]))
  try {
    assert.equal((await s.run()).imported, 1)
    rewriteDb(s.dir, conv([2, 3]), { file: '000002.log' })
    const slid = await s.run()
    assert.equal(slid.appended, 1)
    assert.deepEqual(s.prompts()[0], ['Q1', 'Q2', 'Q3'])

    const s2 = setupWindow(conv([3, 4]))
    try {
      assert.equal((await s2.run()).imported, 1)
      rewriteDb(s2.dir, conv([1, 2, 3, 4]), { file: '000002.log' })
      const scrolled = await s2.run()
      assert.equal(scrolled.alreadyImported, 1)
      assert.equal(scrolled.appended, 0)
      assert.equal(scrolled.results[0].olderTurnsSkipped, 2)
      assert.deepEqual(s2.prompts()[0], ['Q3', 'Q4'])
    } finally { s2.cleanup() }
  } finally { s.cleanup() }
})

test('C6：相同时间戳 + 首轮空提问补回同时间戳，已导入轮不被当新轮重复追加', async () => {
  const sameT = iso(100)
  const at = (id, role, order, textValue) => msg({ id, role, order, text: textValue, createdAt: sameT, updatedAt: sameT })
  const initial = [at('a0', 'assistant', 10, 'A0'), at('u1', 'user', 20, 'Q1'), at('a1', 'assistant', 30, 'A1')]
  const s = setupWindow(initial)
  try {
    assert.equal((await s.run()).imported, 1)
    assert.deepEqual(s.prompts()[0], ['', 'Q1'])
    rewriteDb(s.dir, [at('u0', 'user', 5, 'Q0'), ...initial])
    const backfilled = await s.run()
    assert.equal(backfilled.alreadyImported, 1)
    assert.equal(backfilled.appended, 0)
    assert.deepEqual(s.prompts()[0], ['', 'Q1'])
    assert.equal(s.sub().turnWindow.tailHash, s.sub().turnWindow.boundaryTailHash,
      '首轮补回同时间戳消息后两条游标 hash 仍同口径')
    assert.equal(s.sub().turnWindow.messages.lastId, 'a1')
  } finally { s.cleanup() }
})
