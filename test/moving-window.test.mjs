// test/moving-window.test.mjs — 只缓存最近一段的来源（豆包）重导：窗口移动、目录入口、源变化判定
//
// 走 import_chat + 真实临时 LevelDB 目录。假宿主的目录 stat 不带 version，这里补成真实宿主的
// 口径（目录自身的 mtime）：往目录里已有的 .log 追加不会改变它。
import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { validateJsonSchemaValue } from '@deepseek-ai/dsh-tools'
import { apply } from '../lib/index.mjs'
import { loadImports } from '../lib/imports.mjs'
import { turnWindowOf, compareTurnWindow } from '../lib/turn-window.mjs'
import { makeCtx, chatDef } from './_support/fake-host.mjs'
import { dataRecordKey, logFile, ssv, v8Value } from './_support/leveldb-fixture.mjs'
import { assertSeqContinuity } from './_support/session-invariants.mjs'
import { freshDshHome } from './_support/tmp-db.mjs'

beforeEach(() => { process.env.DSH_HOME = freshDshHome('dsh-home-window-') })

const T0 = 1790000000000
const block = (text) => ({ block_type: 10000, content: { text_block: { text } } })
const task = (n, conversation) => ['t-' + conversation + n, {
  requestQuery: { syncTask: {
    client_meta: { conversation_id: conversation },
    messages: [{ content_block: [block('Q' + n)] }],
    option: { create_time_ms: String(T0 + n * 60000) },
  } },
  receivedMessages: { m: { extra: { create_time: String(T0 + n * 60000 + 1000), content_blocks_v2: [block('A' + n)] } } },
}]

// 把库目录的内容换成给定轮次；file 不同 = LevelDB 轮换了文件（目录 mtime 随之变化）
function writeDb(dir, turns, { file = '000001.log', conversation = 'c1' } = {}) {
  mkdirSync(dir, { recursive: true })
  for (const name of readdirSync(dir)) if (name !== file) rmSync(join(dir, name))
  writeFileSync(join(dir, file), logFile([{
    key: dataRecordKey(1, 1, 'default-chat-im-protocol-store'),
    value: Buffer.from(ssv(v8Value({ state: { mainTaskDataMap: Object.fromEntries(turns.map((n) => task(n, conversation))) } }))),
  }]))
}

const dbDirOf = (root, profile = 'Default') => join(root, profile, 'IndexedDB', 'chrome_doubao-chat_0.indexeddb.leveldb')

function setup(turns) {
  const root = mkdtempSync(join(tmpdir(), 'dsh-window-'))
  const dir = dbDirOf(root)
  writeDb(dir, turns)
  const { ctx, persistence } = makeCtx(null, { real: true })
  const { stat } = ctx.fs
  ctx.fs.stat = async (target) => {
    const info = await stat.call(ctx.fs, target)
    if (!info || info.type !== 'directory') return info
    const st = statSync(target.displayPath)
    return { ...info, size: st.size, version: String(st.mtimeMs) }
  }
  apply(ctx)
  const def = chatDef(ctx, 'doubao')
  const run = async (args = {}) => {
    const value = await def.execute({ path: dir, ...args })
    assert.deepEqual(validateJsonSchemaValue(def.output.schema, value), [])
    return value
  }
  const sessions = () => Object.fromEntries([...persistence.sessions].map(([id, s]) => [id, s.events
    .filter((e) => e.type === 'user/message' && e.data.source.kind === 'user').map((e) => e.data.content[0].text).join(',')]))
  return { root, dir, run, sessions, persistence }
}

test('窗口向前滑动：只续写更新的轮，已淘汰的旧轮保留，轮号与 seq 连续', async () => {
  const { dir, run, sessions, persistence } = setup([1, 2])
  await run()
  writeDb(dir, [2, 3], { file: '000002.log' })
  const slid = await run()
  assert.equal(slid.appended, 1)
  assert.equal(slid.results[0].appendedTurns, 1)
  assert.deepEqual(sessions(), { 'import-c1': 'Q1,Q2,Q3' })
  // 与已写入部分完全不重叠时，新的三轮一轮不少
  writeDb(dir, [5, 6, 7], { file: '000003.log' })
  assert.equal((await run()).results[0].appendedTurns, 3)
  assert.deepEqual(sessions(), { 'import-c1': 'Q1,Q2,Q3,Q5,Q6,Q7' })
  const { events } = persistence.sessions.get('import-c1')
  assertSeqContinuity(events)
  assert.deepEqual(events.filter((e) => e.type === 'turn/start').map((e) => e.data.turn), [1, 2, 3, 4, 5, 6])
  assert.deepEqual(events.filter((e) => e.type === 'turn/end').map((e) => e.data.turn), [1, 2, 3, 4, 5, 6])
})

test('窗口向后扩展：更早的轮不写进会话、不重复旧轮，上报数量；force 得到完整副本', async () => {
  const { dir, run, sessions } = setup([3, 4])
  await run()
  writeDb(dir, [1, 2, 3, 4], { file: '000002.log' })
  const older = await run()
  assert.equal(older.alreadyImported, 1)
  assert.equal(older.results[0].olderTurnsSkipped, 2)
  assert.deepEqual(sessions(), { 'import-c1': 'Q3,Q4' })
  // 更早的与更新的同时出现：只续写更新的
  writeDb(dir, [1, 2, 3, 4, 5], { file: '000003.log' })
  const both = await run()
  assert.equal(both.results[0].appendedTurns, 1)
  assert.equal(both.results[0].olderTurnsSkipped, 2)
  assert.deepEqual(sessions(), { 'import-c1': 'Q3,Q4,Q5' })
  const forced = await run({ force: true })
  assert.equal(forced.results[0].olderTurnsSkipped, undefined)
  assert.equal(sessions()['import-c1-1'], 'Q1,Q2,Q3,Q4,Q5')
})

test('旧轮被淘汰、没有新内容：不算变化，之后仍能正常续写', async () => {
  const { dir, run, sessions } = setup([1, 2, 3])
  await run()
  writeDb(dir, [3], { file: '000002.log' })
  const evicted = await run()
  assert.equal(evicted.alreadyImported, 1)
  assert.equal(evicted.results[0].sourceShrunk, undefined)
  writeDb(dir, [3, 4], { file: '000003.log' })
  assert.equal((await run()).appended, 1)
  assert.deepEqual(sessions(), { 'import-c1': 'Q1,Q2,Q3,Q4' })
})

test('往目录里已有的 .log 追加：目录 stat 不变也能发现；内容没变仍走短路径', async () => {
  const { dir, run, sessions } = setup([1])
  await run()
  assert.equal((await run()).alreadyImported, 1)
  const before = statSync(dir).mtimeMs
  writeDb(dir, [1, 2])
  assert.equal(statSync(dir).mtimeMs, before, '夹具前提：目录 mtime 没变')
  assert.equal((await run()).appended, 1)
  assert.deepEqual(sessions(), { 'import-c1': 'Q1,Q2' })
})

test('重扫时没变化的会话保留落盘基线与副本账：之后增长仍续写，不误铸副本', async () => {
  const { dir, run, sessions } = setup([1, 2])
  await run()
  await run({ force: true })
  writeDb(dir, [1, 2], { file: '000002.log' })
  assert.equal((await run()).alreadyImported, 1)
  const { imports } = await loadImports(join(process.env.DSH_HOME, 'dsh-chat-import'))
  const record = Object.values(imports)[0].sessions.c1
  assert.equal(typeof record.storedEvents, 'number')
  assert.deepEqual(record.copies.map((c) => c.dshId), ['import-c1'])
  writeDb(dir, [1, 2, 3], { file: '000003.log' })
  assert.equal((await run()).appended, 1)
  assert.deepEqual(sessions(), { 'import-c1': 'Q1,Q2', 'import-c1-1': 'Q1,Q2,Q3' })
})

test('没有窗口记录的旧条目：源没变照常跳过，变了保守另铸一份完整副本', async () => {
  const { dir, run, sessions } = setup([1, 2])
  await run()
  const file = join(process.env.DSH_HOME, 'dsh-chat-import')
  const { imports } = await loadImports(file)
  for (const parent of Object.values(imports)) delete parent.sessions.c1.turnWindow
  writeFileSync(join(file, 'imports.json'), JSON.stringify({ version: 1, imports }), 'utf8')
  writeDb(dir, [1, 2], { file: '000002.log' })
  assert.equal((await run()).alreadyImported, 1)
  writeDb(dir, [2, 3, 4], { file: '000003.log' })
  const changed = await run()
  assert.equal(changed.results[0].reimported.reason, 'baseline-missing')
  assert.deepEqual(sessions(), { 'import-c1': 'Q1,Q2', 'import-c1-1': 'Q2,Q3,Q4' })
})

test('用户数据根 / profile / IndexedDB / 库目录都能导入与预览，多个 profile 逐库汇总且共用幂等键', async () => {
  const { root, dir, run } = setup([1])
  for (const path of [root, join(root, 'Default'), join(root, 'Default', 'IndexedDB'), dir]) {
    assert.equal((await run({ path, preview: true })).total, 1, path)
  }
  assert.equal((await run({ path: root })).imported, 1)
  assert.equal((await run({ path: dir })).alreadyImported, 1)
  writeDb(dbDirOf(root, 'Profile 2'), [7], { conversation: 'c2' })
  assert.equal((await run({ path: root, preview: true })).total, 2)
  const both = await run({ path: root })
  assert.deepEqual([both.total, both.imported, both.alreadyImported], [2, 1, 1])
})

test('多个 profile：一个库读不出时单独记失败；目录下没有库时按路径报错', async () => {
  const { root, run } = setup([1])
  const bad = dbDirOf(root, 'Broken')
  mkdirSync(bad, { recursive: true })
  writeFileSync(join(bad, '000001.log'), '')
  const mixed = await run({ path: root })
  assert.deepEqual([mixed.imported, mixed.failed], [1, 1])
  assert.ok(mixed.results.some((r) => r.status === 'failed' && r.path === bad))
  const empty = mkdtempSync(join(tmpdir(), 'dsh-window-empty-'))
  await assert.rejects(() => run({ path: empty }), (err) => err.message.includes(empty))
})

test('turnWindowOf / compareTurnWindow：只对声明了 movingWindow 且每轮有时间的结果生效', () => {
  const turns = [{ time: 10 }, { time: 20 }]
  assert.deepEqual(turnWindowOf({ movingWindow: true, turns }), { first: 10, last: 20, count: 2 })
  assert.equal(turnWindowOf({ turns }), null)
  assert.equal(turnWindowOf({ movingWindow: true, turns: [...turns, {}] }), null)
  assert.equal(turnWindowOf({ movingWindow: true, turns: [] }), null)
  assert.deepEqual(compareTurnWindow([{ time: 5 }, ...turns, { time: 30 }], { first: 10, last: 20 }), { newTurns: 1, olderTurns: 1 })
})
