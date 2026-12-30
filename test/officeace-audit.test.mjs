// test/officeace-audit.test.mjs — OfficeAce PR #145 独立审计回归（A–E）
//
// 全部夹具为合成数据（编造的线程/事件/SQLite 行），不含任何真实转录或凭据。
// 覆盖：A 全局事件顺序 / B 元数据指纹 / C 排序比较器 / D 诊断计数 / E 多会话批量上报。
import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { validateJsonSchemaValue } from '@deepseek-ai/dsh-tools'
import { mkdirSync, writeFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { convertOfficeaceJson } from '../lib/convert/officeace.mjs'
import { validateSessionEvents } from '../lib/convert/validate.mjs'
import { officeaceStat } from '../lib/sources/officeace.mjs'
import { apply } from '../lib/index.mjs'
import { clearScanCache } from '../lib/discovery.mjs'
import { hostAbs } from './_support/host-path.mjs'
import { makeCtx, chatDef } from './_support/fake-host.mjs'
import { freshDshHome, writeSqliteFixture } from './_support/tmp-db.mjs'

const THREAD = 'thread_testthread0001'
const OTHER = 'thread_batch_other'
const DIRHASH = 'a'.repeat(64)
const T0 = 1795613074199

function ev(seq, kind, payload, extra = {}) {
  return {
    type: 'conversation.event', protocolVersion: 1, threadId: THREAD,
    turnId: extra.turnId || 'turn-1', seq, eventId: THREAD + ':' + seq,
    timestamp: T0 + seq, kind, payload,
  }
}

function thinking(seq, text, extra = {}) {
  return ev(seq, 'agent.message', {
    type: 'system_info', agentId: 'office', invocationId: extra.invocationId || 'inv-1',
    timestamp: T0 + seq, content: JSON.stringify({ type: 'thinking', agentId: 'office', mergeStrategy: 'append', text }),
  }, extra)
}

function textDelta(seq, text, extra = {}) {
  return ev(seq, 'agent.message', {
    type: 'text', agentId: 'office', invocationId: extra.invocationId || 'inv-1',
    origin: 'stream', timestamp: T0 + seq, content: text,
  }, extra)
}

function toolUse(seq, callId, name, input, extra = {}) {
  return ev(seq, 'agent.message', {
    type: 'tool_use', agentId: 'office', invocationId: extra.invocationId || 'inv-1',
    timestamp: T0 + seq, toolCallId: callId, toolName: name, toolInput: input,
  }, extra)
}

function toolResult(seq, callId, name, content, extra = {}) {
  return ev(seq, 'agent.message', {
    type: 'tool_result', agentId: 'office', invocationId: extra.invocationId || 'inv-1',
    timestamp: T0 + seq, toolCallId: callId, toolName: name, content,
  }, extra)
}

function done(seq, extra = {}) {
  return ev(seq, 'agent.message', {
    type: 'done', agentId: 'office', invocationId: extra.invocationId || 'inv-1',
    sessionId: 'agent-session-1', isFinal: true, timestamp: T0 + seq,
    metadata: { model: 'deepseek-test', provider: 'jiuwen', usage: { inputTokens: 1000, outputTokens: 40, totalTokens: 1040 } },
  }, extra)
}

const events = (list) => JSON.stringify(list)

function writeOaThread(list, { shards = null, dirHash = DIRHASH, threadId = THREAD } = {}) {
  const root = join(process.env.DSH_HOME, 'oa-audit')
  const dir = join(root, 'conversation-events', dirHash)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'thread.json'), JSON.stringify({ threadId, epoch: 0, headV: 1, updatedAt: T0 }), 'utf-8')
  const tagged = list.map((e) => ({ ...e, threadId, eventId: threadId + ':' + e.eventId }))
  if (shards) {
    shards.forEach(([lo, hi]) => {
      writeFileSync(join(dir, lo + '-' + hi + '.json'), events(tagged.slice(lo - 1, hi)), 'utf-8')
    })
  } else {
    writeFileSync(join(dir, '1-' + tagged.length + '.json'), events(tagged), 'utf-8')
  }
  return { root, dir }
}

function assistantTexts(stored) {
  return stored.events
    .filter((e) => e.type === 'assistant/message')
    .flatMap((e) => e.data.message.content.filter((b) => b.type === 'text').map((b) => b.text))
}

function writeThreadRoot() {
  const root = join(process.env.DSH_HOME, 'oa-meta')
  const dir = join(root, 'conversation-events', DIRHASH)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'thread.json'), JSON.stringify({ threadId: THREAD, epoch: 0, headV: 1, updatedAt: T0 + 50000 }), 'utf-8')
  const all = [
    ev(1, 'turn.started', { invocationId: 'inv-1', userMessageId: 'msg-1', content: '把测试目录列一下', clientRequestId: 'req-1' }),
    ev(2, 'agent.message', { type: 'session_init', agentId: 'office', invocationId: 'inv-1', sessionId: 'agent-session-1', timestamp: T0 + 2 }),
    thinking(3, '先看'),
    thinking(4, '看目录结构'),
    textDelta(5, '我来'),
    textDelta(6, '列目录。'),
    toolUse(7, 'call_a', 'bash', { command: 'ls', description: '列出目录' }),
    toolUse(8, 'call_b', 'bash', { command: 'pwd', description: '当前目录' }),
    toolResult(9, 'call_a', 'bash', 'a.txt\nb.txt'),
    toolResult(10, 'call_b', 'bash', '/tmp/demo'),
    textDelta(11, '目录里有 a.txt 与 b.txt。'),
    done(12),
    ev(13, 'turn.finished', { status: 'completed' }),
  ]
  writeFileSync(join(dir, '1-7.json'), events(all.slice(0, 7)), 'utf-8')
  writeFileSync(join(dir, '8-13.json'), events(all.slice(7)), 'utf-8')
  const dbPath = join(root, 'storage.sqlite')
  writeSqliteFixture(dbPath, {
    create: ['CREATE TABLE oc_kv_hash (key TEXT, field TEXT, value TEXT)'],
    rows: {
      oc_kv_hash: [
        { key: 'office-claw:thread:' + THREAD, field: 'id', value: THREAD },
        { key: 'office-claw:thread:' + THREAD, field: 'title', value: '集成标题' },
        { key: 'office-claw:thread:' + THREAD, field: 'projectPath', value: hostAbs('C:/apps/OfficeAce/workspace/demo') },
        { key: 'office-claw:thread:' + THREAD, field: 'createdAt', value: String(T0) },
        { key: 'office-claw:thread:' + THREAD, field: 'lastActiveAt', value: String(T0 + 9000) },
        { key: 'office-claw:thread:' + THREAD, field: 'preferredModel', value: 'deepseek-test' },
      ],
    },
  })
  return { root, dir, dbPath, all }
}

// ── A：全局事件顺序（invocation 缓冲不得重排源 chronology）─────────────────────

test('A: 无 invocationId 的事件插在 A 中间时不被挪到 A 之前', () => {
  const out = convertOfficeaceJson(events([
    ev(1, 'turn.started', { content: '无标记交错' }),
    textDelta(2, 'A1', { invocationId: 'inv-A' }),
    ev(3, 'agent.message', { type: 'text', origin: 'stream', content: 'UNTAGGED' }),
    textDelta(4, 'A2', { invocationId: 'inv-A' }),
    done(5, { invocationId: 'inv-A' }),
    ev(6, 'turn.finished', { status: 'completed' }),
  ]), { officeaceId: THREAD })
  const texts = out.turns[0].steps.flatMap((s) => s.content.filter((b) => b.type === 'text').map((b) => b.text))
  assert.deepEqual(texts, ['A1', 'UNTAGGED', 'A2'], '按 seq 顺序落盘，A 的后半块不得跨过无标记事件')
  assert.deepEqual(validateSessionEvents(out.events), { ok: true, problems: [] })
})

test('A: 交错 invocation 的完成顺序与首次出现顺序相反', () => {
  const out = convertOfficeaceJson(events([
    ev(1, 'turn.started', { content: '交错完成' }),
    textDelta(2, 'A1', { invocationId: 'inv-A' }),
    textDelta(3, 'B1', { invocationId: 'inv-B' }),
    textDelta(4, 'A2', { invocationId: 'inv-A' }),
    textDelta(5, 'B2', { invocationId: 'inv-B' }),
    done(6, { invocationId: 'inv-B' }),
    done(7, { invocationId: 'inv-A' }),
    ev(8, 'turn.finished', { status: 'completed' }),
  ]), { officeaceId: THREAD })
  const texts = out.turns[0].steps.flatMap((s) => s.content.filter((b) => b.type === 'text').map((b) => b.text))
  assert.deepEqual(texts, ['A1', 'B1', 'A2', 'B2'], 'B 先 done 也不得把 B1B2 提到 A2 之前')
  assert.deepEqual(validateSessionEvents(out.events), { ok: true, problems: [] })
})

test('A: 同一 invocation 内 reasoning/text 交替不按块类型重排', () => {
  const out = convertOfficeaceJson(events([
    ev(1, 'turn.started', { content: '块类型交替' }),
    thinking(2, 'R1', { invocationId: 'inv-A' }),
    textDelta(3, 'T1', { invocationId: 'inv-A' }),
    thinking(4, 'R2', { invocationId: 'inv-A' }),
    textDelta(5, 'T2', { invocationId: 'inv-A' }),
    done(6, { invocationId: 'inv-A' }),
    ev(7, 'turn.finished', { status: 'completed' }),
  ]), { officeaceId: THREAD })
  const blocks = out.turns[0].steps.flatMap((s) => s.content.map((b) => [b.type, b.text]))
  assert.deepEqual(blocks, [['reasoning', 'R1'], ['text', 'T1'], ['reasoning', 'R2'], ['text', 'T2']])
  assert.deepEqual(validateSessionEvents(out.events), { ok: true, problems: [] })
})

test('A: 工具边界与中断流（无 done / turn.finished）保留原文先后', () => {
  const out = convertOfficeaceJson(events([
    ev(1, 'turn.started', { content: '中断流' }),
    textDelta(2, 'A1', { invocationId: 'inv-A' }),
    toolUse(3, 'call_1', 'bash', { command: 'x' }, { invocationId: 'inv-A' }),
    toolResult(4, 'call_1', 'bash', 'ok', { invocationId: 'inv-A' }),
    textDelta(5, 'A2', { invocationId: 'inv-A' }),
    textDelta(6, 'B1', { invocationId: 'inv-B' }),
    thinking(7, 'R-B', { invocationId: 'inv-B' }),
    textDelta(8, 'B2', { invocationId: 'inv-B' }),
  ]), { officeaceId: THREAD })
  assert.equal(out.turns[0].steps.length, 2)
  assert.deepEqual(out.turns[0].steps[0].content.map((b) => [b.type, b.text || b.id]),
    [['text', 'A1'], ['tool-call', 'call_1']])
  assert.deepEqual(out.turns[0].steps[1].content.map((b) => [b.type, b.text]),
    [['text', 'A2'], ['text', 'B1'], ['reasoning', 'R-B'], ['text', 'B2']])
  assert.deepEqual(validateSessionEvents(out.events), { ok: true, problems: [] })
})

test('A: turn.finished / turn.started 边界隔断同 invocationId 的正文', () => {
  const out = convertOfficeaceJson(events([
    ev(1, 'turn.started', { content: '第一问' }),
    textDelta(2, 'Turn1 ', { invocationId: 'inv-shared' }),
    ev(3, 'turn.finished', { status: 'completed' }),
    ev(4, 'turn.started', { content: '第二问' }),
    textDelta(5, 'Turn2', { invocationId: 'inv-shared' }),
    ev(6, 'turn.finished', { status: 'completed' }),
  ]), { officeaceId: THREAD })
  assert.equal(out.turns.length, 2)
  assert.deepEqual(out.turns.map((t) => t.steps[0].content[0].text), ['Turn1 ', 'Turn2'])
})

test('A: import_chat 集成——无标记事件与交错调用在落盘会话中保持源 seq 顺序', async () => {
  const { dir } = writeOaThread([
    ev(1, 'turn.started', { content: '全局顺序' }),
    textDelta(2, 'A1', { invocationId: 'inv-A' }),
    ev(3, 'agent.message', { type: 'text', origin: 'stream', content: 'UNTAGGED' }),
    textDelta(4, 'A2', { invocationId: 'inv-A' }),
    textDelta(5, 'B1', { invocationId: 'inv-B' }),
    done(6, { invocationId: 'inv-B' }),
    done(7, { invocationId: 'inv-A' }),
    ev(8, 'turn.finished', { status: 'completed' }),
  ])
  const { ctx, persistence } = makeCtx(null, { real: true })
  apply(ctx)
  const result = await chatDef(ctx, 'officeace').execute({ path: dir })
  assert.equal(result.status, 'imported')
  assert.deepEqual(assistantTexts(persistence.sessions.get(result.sessionId)), ['A1', 'UNTAGGED', 'A2', 'B1'])
  assert.deepEqual(validateSessionEvents(persistence.sessions.get(result.sessionId).events), { ok: true, problems: [] })
})

// ── B：元数据指纹（storage.sqlite + WAL 边车）─────────────────────────────────

test('B: officeaceStat：SQLite 与其 WAL/shm 边车的变化都进复合指纹', async () => {
  const root = join(process.env.DSH_HOME, 'oa-stat')
  const dir = join(root, 'conversation-events', DIRHASH)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'thread.json'), '{}')
  writeFileSync(join(dir, '1-1.json'), '[]')
  const dbPath = join(root, 'storage.sqlite')
  writeFileSync(dbPath, 'sqlite-header')
  const { ctx } = makeCtx(null, { real: true })
  const s1 = await officeaceStat(ctx, dir)
  assert.equal(s1.size, '{}'.length + '[]'.length + 'sqlite-header'.length)
  writeFileSync(dbPath, 'sqlite-header-changed')
  const s2 = await officeaceStat(ctx, dir)
  assert.notEqual(s2.version, s1.version, '主库变化进 version')
  writeFileSync(dbPath + '-wal', 'wal-payload')
  const s3 = await officeaceStat(ctx, dir)
  assert.equal(s3.size, s2.size + 11, 'WAL 边车大小计入复合 size')
  assert.notEqual(s3.version, s2.version)
  writeFileSync(dbPath + '-shm', 'shm-payload')
  const s4 = await officeaceStat(ctx, dir)
  assert.equal(s4.size, s3.size + 11, 'shm 边车大小计入复合 size')
  assert.notEqual(s4.version, s3.version)
})

test('B: import_chat——仅改 SQLite 元数据（标题/cwd/模型）也能触发同 id 刷新', async () => {
  const { dir, dbPath } = writeThreadRoot()
  const { ctx, persistence } = makeCtx(null, { real: true })
  apply(ctx)
  const tool = chatDef(ctx, 'officeace')
  const first = await tool.execute({ path: dir })
  assert.equal(first.status, 'imported')
  const before = persistence.sessions.get(first.sessionId)
  assert.equal(before.events.find((e) => e.type === 'session/title').data.title, 'OfficeAce · 集成标题')

  // 只改 storage.sqlite 的线程行；thread.json 与全部分片一字不动
  const statShards = () => ['thread.json', '1-7.json', '8-13.json'].map((f) => statSync(join(dir, f)).mtimeMs)
  const beforeStats = statShards()
  const moved = hostAbs('C:/apps/OfficeAce/workspace/moved')
  const db = new DatabaseSync(dbPath)
  db.exec("UPDATE oc_kv_hash SET value = '改过的标题' WHERE key = 'office-claw:thread:" + THREAD + "' AND field = 'title'")
  db.exec("UPDATE oc_kv_hash SET value = '" + moved + "' WHERE key = 'office-claw:thread:" + THREAD + "' AND field = 'projectPath'")
  db.exec("UPDATE oc_kv_hash SET value = 'new-model' WHERE key = 'office-claw:thread:" + THREAD + "' AND field = 'preferredModel'")
  db.close()
  assert.deepEqual(statShards(), beforeStats, '分片和线程头均未变动')

  const second = await tool.execute({ path: dir })
  assert.equal(second.alreadyImported, false, '仅 SQLite 元数据变化不能被 already-imported 短路径吞掉')
  assert.equal(second.status, 'replaced', '元数据变化走同 id 刷新，不另铸副本')
  assert.equal(second.sessionId, first.sessionId)
  const after = persistence.sessions.get(second.sessionId)
  assert.equal(after.events.find((e) => e.type === 'session/title').data.title, 'OfficeAce · 改过的标题')
  assert.equal(after.meta.cwd, moved)
  const third = await tool.execute({ path: dir })
  assert.equal(third.alreadyImported, true, '刷新后元数据未再变 → already-imported')
})

test('B: DSH 侧已续聊时，SQLite 元数据变化不得用 replace 覆盖用户对话', async () => {
  const { dir, dbPath } = writeThreadRoot()
  const { ctx, persistence } = makeCtx(null, { real: true })
  apply(ctx)
  const tool = chatDef(ctx, 'officeace')
  const first = await tool.execute({ path: dir })
  const session = persistence.sessions.get(first.sessionId)
  // 模拟用户在 DSH 里续聊：追加一条自有事件
  const lastSeq = session.events[session.events.length - 1].seq
  session.events.push({ type: 'user/message', seq: lastSeq + 1, time: Date.now(), surfaceOp: 'append', data: { source: { kind: 'user' }, content: [{ type: 'text', text: '用户在 DSH 自己续聊的内容' }] } })
  const db = new DatabaseSync(dbPath)
  db.exec("UPDATE oc_kv_hash SET value = '改过的标题' WHERE key = 'office-claw:thread:" + THREAD + "' AND field = 'title'")
  db.close()
  const second = await tool.execute({ path: dir })
  assert.notEqual(second.status, 'replaced', '不得同 id 覆盖用户续聊')
  const kept = persistence.sessions.get(first.sessionId)
  assert.ok(kept.events.some((e) => e.type === 'user/message' && e.data.content[0].text === '用户在 DSH 自己续聊的内容'))
})

test('B: import_chat——仅改 SQLite 的 createdAt / preferredModel 也触发同 id 刷新', async () => {
  const { dir, dbPath } = writeThreadRoot()
  const { ctx, persistence } = makeCtx(null, { real: true })
  apply(ctx)
  const tool = chatDef(ctx, 'officeace')
  const first = await tool.execute({ path: dir })
  assert.equal(first.status, 'imported')
  const db = new DatabaseSync(dbPath)
  db.exec("UPDATE oc_kv_hash SET value = '" + (T0 - 5000) + "' WHERE key = 'office-claw:thread:" + THREAD + "' AND field = 'createdAt'")
  db.exec("UPDATE oc_kv_hash SET value = 'model-new' WHERE key = 'office-claw:thread:" + THREAD + "' AND field = 'preferredModel'")
  db.close()
  const second = await tool.execute({ path: dir })
  assert.equal(second.status, 'replaced', '仅 createdAt/model 变化也刷新')
  assert.equal(second.sessionId, first.sessionId)
  assert.equal(persistence.sessions.get(second.sessionId).meta.createdAt, T0 - 5000)
  // 事件里的 metadata.model 优先于偏好设置，落盘 assistant 消息仍是事件的 deepseek-test
  const assistant = persistence.sessions.get(second.sessionId).events.find((e) => e.type === 'assistant/message')
  assert.equal(assistant.data.message.source.model, 'deepseek-test')
})

// ── C：排序比较器（确定且传递）────────────────────────────────────────────────

test('C: 混合 seq 与无 seq 事件排序确定、传递，且无 seq 事件不跨轮次边界', () => {
  // A(seq=1, ts=300) / B(无 seq, ts=200) / C(seq=2, ts=100)：
  // 旧比较器在「一方有 seq 一方无 seq」时退回时间戳，形成 A>B>C>A 的循环（非传递）。
  const mk = (seq, ts, text) => ({
    type: 'conversation.event', protocolVersion: 1, threadId: THREAD, turnId: 'turn-1',
    ...(seq !== null ? { seq } : {}), eventId: 'e' + text,
    timestamp: ts, kind: 'agent.message',
    payload: { type: 'text', origin: 'stream', invocationId: 'inv-' + text, content: text },
  })
  const started = { type: 'conversation.event', protocolVersion: 1, threadId: THREAD, turnId: 'turn-1',
    seq: 0, eventId: 'e-start', timestamp: 1, kind: 'turn.started', payload: { content: '排序' } }
  const finished = { type: 'conversation.event', protocolVersion: 1, threadId: THREAD, turnId: 'turn-1',
    seq: 3, eventId: 'e-end', timestamp: 400, kind: 'turn.finished', payload: { status: 'completed' } }
  const a = mk(1, 300, 'A')
  const b = mk(null, 200, 'B')
  const c = mk(2, 100, 'C')
  const out = convertOfficeaceJson(events([started, a, b, c, finished]), { officeaceId: THREAD })
  const texts = out.turns[0].steps[0].content.filter((x) => x.type === 'text').map((x) => x.text)
  assert.deepEqual(texts, ['A', 'B', 'C'], '按锚定全序排列，无 seq 事件不跨轮次边界')
  assert.equal(out.turns.length, 1, '未编号事件不落进空 prompt 轮')
  assert.deepEqual(validateSessionEvents(out.events), { ok: true, problems: [] })
  const again = convertOfficeaceJson(events([started, a, b, c, finished]), { officeaceId: THREAD })
  assert.deepEqual(again.turns[0].steps[0].content, out.turns[0].steps[0].content)
  const seqOnly = [[a, c], [c, a]].map((p) => {
    const r = convertOfficeaceJson(events([started, ...p, finished]), { officeaceId: THREAD })
    return r.turns[0].steps[0].content.filter((x) => x.type === 'text').map((x) => x.text).join('')
  })
  assert.equal(new Set(seqOnly).size, 1, '编号事件严格按 seq 排序，不受输入排列影响')
})

test('C: 缺时间戳与字符串 seq 的混合信封有确定次序（非乱序/非丢事件）', () => {
  const mk = (seq, ts, text) => ({
    type: 'conversation.event', protocolVersion: 1, threadId: THREAD, turnId: 'turn-1',
    ...(seq !== undefined ? { seq } : {}), eventId: 'e-' + text,
    ...(ts !== undefined ? { timestamp: ts } : {}),
    kind: 'agent.message', payload: { type: 'text', origin: 'stream', content: text },
  })
  const started = { type: 'conversation.event', protocolVersion: 1, threadId: THREAD, turnId: 'turn-1',
    seq: 1, eventId: 'e-start', kind: 'turn.started', payload: { content: '混合信封' } }
  const finished = { type: 'conversation.event', protocolVersion: 1, threadId: THREAD, turnId: 'turn-1',
    seq: 4, eventId: 'e-end', kind: 'turn.finished', payload: { status: 'completed' } }
  const list = [
    started,
    mk(undefined, undefined, 'NO_SEQ_NO_TS'),
    mk('2', undefined, 'STR_SEQ'),
    mk(3, T0 + 3, 'WITH_TS'),
    mk(null, T0 + 2, 'NO_SEQ_TS'),
    finished,
  ]
  const out = convertOfficeaceJson(events(list), { officeaceId: THREAD })
  const texts = out.turns[0].steps.flatMap((s) => s.content.filter((x) => x.type === 'text').map((x) => x.text)).join('')
  assert.equal(texts, 'NO_SEQ_NO_TSSTR_SEQWITH_TSNO_SEQ_TS', '编号事件按 seq 升序，未编号事件按分片位置与时间戳确定落位')
  assert.equal(out.turns.length, 1, '混合信封不把正文挤进空轮')
  assert.equal(out.missingTurnStarts, 0)
  assert.equal(convertOfficeaceJson(events(list), { officeaceId: THREAD }).turns[0].steps[0].content[0].text, texts)
})

// ── D：诊断计数（空会话 skipped 不得漏计 unknownInnerTypes 等）─────────────────

test('D: 全为未知/畸形事件时 skipped 涵盖 unknownInnerTypes 与 payload 缺失', () => {
  const list = [
    ev(1, 'agent.message', { type: 'system_info', content: JSON.stringify({ type: 'future_event', x: 1 }) }),
    ev(2, 'agent.message', { type: 'system_info', content: 'not-json-inner' }),
    ev(3, 'agent.message', { type: 'future_type' }),
    ev(4, 'brand.new.kind', { x: 1 }),
    ev(5, 'agent.message', null),
    ev(6, 'agent.message', { type: 'text', origin: 'stream', content: '' }),
  ]
  const out = convertOfficeaceJson(events(list), { officeaceId: THREAD })
  assert.equal(out.meta, null)
  assert.ok(out.skipReason)
  assert.equal(out.unknownKinds, 1)
  assert.equal(out.unknownTypes, 1)
  assert.equal(out.unknownInnerTypes, 2, '内层未知类型与非 JSON 内层都计数')
  assert.equal(out.badEvents, 1, 'payload 缺失计数')
  assert.equal(out.skipped, 5)
  assert.equal(out.unknownEvents, 4)
})

test('D: import_chat——全未知事件空会话的 skipped 与 unknownEvents 都抵达工具结果', async () => {
  const { dir } = writeOaThread([
    ev(1, 'agent.message', { type: 'system_info', content: JSON.stringify({ type: 'future_event' }) }),
    ev(2, 'agent.message', { type: 'system_info', content: 'not-json-inner' }),
    ev(3, 'future.kind', { x: 1 }),
    ev(4, 'agent.message', { type: 'future_type' }),
  ], { dirHash: 'e'.repeat(64) })
  const { ctx } = makeCtx(null, { real: true })
  apply(ctx)
  const tool = chatDef(ctx, 'officeace')
  const out = await tool.execute({ path: dir })
  assert.equal(out.status, 'skipped')
  assert.equal(out.skipped, 1)
  assert.equal(out.unknownEvents, 4, 'unknownInnerTypes ×2 + unknownKinds + unknownTypes 都上报')
  assert.deepEqual(validateJsonSchemaValue(tool.output.schema, out), [])
})

// ── E：多会话目录批量中的 missingTurnStarts / nonCompletedTurns ───────────────

test('E: import_chat——多会话目录批量中 missingTurnStarts / nonCompletedTurns 逐条抵达批量条目', async () => {
  const root = join(process.env.DSH_HOME, 'oa-batch-diag')
  const dirA = join(root, 'conversation-events', '1'.repeat(64))
  const dirB = join(root, 'conversation-events', '2'.repeat(64))
  for (const [dir, id] of [[dirA, THREAD], [dirB, OTHER]]) {
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'thread.json'), JSON.stringify({ threadId: id, headV: 1, epoch: 0 }), 'utf-8')
  }
  const withThread = (id, list) => list.map((e) => ({ ...e, threadId: id, eventId: id + ':' + e.eventId }))
  writeFileSync(join(dirA, '1-5.json'), events(withThread(THREAD, [
    textDelta(1, '无起始前缀', { invocationId: 'inv-A' }),
    ev(2, 'turn.started', { content: '第二问' }),
    textDelta(3, '回答', { invocationId: 'inv-B' }),
    done(4, { invocationId: 'inv-B' }),
    ev(5, 'turn.finished', { status: 'canceled' }),
  ])), 'utf-8')
  writeFileSync(join(dirB, '1-4.json'), events(withThread(OTHER, [
    ev(1, 'turn.started', { content: '正常问' }),
    textDelta(2, '正常答', { invocationId: 'inv-C' }),
    done(3, { invocationId: 'inv-C' }),
    ev(4, 'turn.finished', { status: 'completed' }),
  ])), 'utf-8')
  const { ctx } = makeCtx(null, { real: true })
  apply(ctx)
  const tool = chatDef(ctx, 'officeace')
  const batch = await tool.execute({ path: root, force: true })
  assert.equal(batch.mode, 'batch')
  assert.equal(batch.imported, 2)
  const a = batch.results.find((r) => r.path === dirA)
  const b = batch.results.find((r) => r.path === dirB)
  assert.equal(a.missingTurnStarts, 1)
  assert.equal(a.nonCompletedTurns, 1)
  assert.equal(b.missingTurnStarts, undefined)
  assert.equal(b.nonCompletedTurns, undefined)
  assert.deepEqual(validateJsonSchemaValue(tool.output.schema, batch), [])
})

beforeEach(() => {
  process.env.DSH_HOME = freshDshHome('dsh-home-audit-')
  clearScanCache()
})

// ── F：EOF 截断轮次（无 turn.finished）——复审 2026-12-30 ─────────────────────
//
// 流结束时最后一个轮次（或中段丢写 turn.finished 的轮次）没有结束事件：不能默认标
// completed。必须 turn/end=aborted，且计入独立诊断计数 truncatedTurns（隐式截断），
// 与 status=canceled/failed 的显式未完成（nonCompletedTurns）区分开。

test('F: EOF 截断的轮次（无 turn.finished）标 aborted 并计 truncatedTurns', () => {
  const out = convertOfficeaceJson(events([
    ev(1, 'turn.started', { content: 'EOF 截断' }),
    textDelta(2, '半截回答'),
  ]), { officeaceId: THREAD })
  const ends = out.events.filter((e) => e.type === 'turn/end').map((e) => e.data.reason.kind)
  assert.deepEqual(ends, ['aborted'], '失效形态：无结束事件默认 completed')
  assert.equal(out.truncatedTurns, 1, '隐式截断计数（区别于显式 status 未完成）')
  assert.equal(out.nonCompletedTurns, 0, '截断不进 nonCompletedTurns（两类未完成要能分开）')
  // 有 done 但缺 turn.finished 同样算截断（done 只闭合调用，不闭合轮次）
  const withDone = convertOfficeaceJson(events([
    ev(1, 'turn.started', { content: '有done无finish' }),
    textDelta(2, '回答'),
    done(3),
  ]), { officeaceId: THREAD })
  assert.equal(withDone.turns[0].aborted, true)
  assert.equal(withDone.truncatedTurns, 1)
})

test('F: 中段丢写 turn.finished 的轮次同样标 aborted；显式未完成与截断分开计数', () => {
  const out = convertOfficeaceJson(events([
    ev(1, 'turn.started', { content: '第一问' }),
    textDelta(2, '答一'),
    ev(3, 'turn.started', { content: '第二问' }),  // 第一轮的 turn.finished 丢写
    textDelta(4, '答二'),
    ev(5, 'turn.finished', { status: 'failed' }),
  ]), { officeaceId: THREAD })
  assert.deepEqual(out.turns.map((t) => !!t.aborted), [true, true])
  const ends = out.events.filter((e) => e.type === 'turn/end').map((e) => e.data.reason.kind)
  assert.deepEqual(ends, ['aborted', 'aborted'], '失效形态：两轮都是 completed')
  assert.equal(out.truncatedTurns, 1, '第一轮 = 隐式截断')
  assert.equal(out.nonCompletedTurns, 1, '第二轮 = 显式 status 未完成')
  // 正常 completed 的轮不占任何计数
  const ok = convertOfficeaceJson(events([
    ev(1, 'turn.started', { content: '正常' }), textDelta(2, '答'), done(3),
    ev(4, 'turn.finished', { status: 'completed' }),
  ]), { officeaceId: THREAD })
  assert.equal(ok.truncatedTurns, 0)
  assert.equal(ok.nonCompletedTurns, 0)
  assert.equal(ok.events.find((e) => e.type === 'turn/end').data.reason.kind, 'completed')
})

test('F: import_chat 集成——truncatedTurns 抵达单文件/批量/预览三条路径并渲染点名', async () => {
  const root = join(process.env.DSH_HOME, 'oa-eof')
  const dir = join(root, 'conversation-events', DIRHASH)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'thread.json'), JSON.stringify({ threadId: THREAD, epoch: 0, headV: 1 }), 'utf-8')
  writeFileSync(join(dir, '1-2.json'), events([
    ev(1, 'turn.started', { content: '写到一半断电' }),
    textDelta(2, '半截正文'),
  ]), 'utf-8')
  const { ctx, persistence } = makeCtx(null, { real: true })
  apply(ctx)
  const tool = chatDef(ctx, 'officeace')

  const single = await tool.execute({ path: dir })
  assert.equal(single.status, 'imported')
  assert.equal(single.truncatedTurns, 1, '失效形态：字段没接进公开结果')
  assert.deepEqual(validateJsonSchemaValue(tool.output.schema, single), [])
  const stored = persistence.sessions.get(single.sessionId)
  assert.deepEqual(stored.events.filter((e) => e.type === 'turn/end').map((e) => e.data.reason.kind), ['aborted'])
  const rendered = tool.output.render({ path: dir }, single).map((b) => b.text).join('\n')
  assert.match(rendered, /截断未收尾轮次 1 轮/)

  const preview = await tool.execute({ path: dir, preview: true, force: true })
  assert.equal(preview.truncatedTurns, 1, '预览路径同口径（失败要大声在导入之前）')
  assert.deepEqual(validateJsonSchemaValue(tool.output.schema, preview), [])

  const batch = await tool.execute({ path: root, force: true })
  assert.equal(batch.mode, 'batch')
  const item = batch.results.find((r) => r.path === dir)
  assert.ok(item.truncatedTurns >= 1, '批量条目要带过该计数：' + JSON.stringify(item))
  assert.deepEqual(validateJsonSchemaValue(tool.output.schema, batch), [])
})

// ── G：done 边界 = invocation 边界（模型/用量按步归属，不被后续 done 覆盖）──────

test('G: 不同调用的模型各自归属；未声明模型的轮次回退首个事件模型而非最后一个', () => {
  const doneEv = (seq, model, inv, usage) => ev(seq, 'agent.message', {
    type: 'done', invocationId: inv, isFinal: true, metadata: { model, usage },
  })
  const out = convertOfficeaceJson(events([
    ev(1, 'turn.started', { content: '第一问' }),
    textDelta(2, '答一', { invocationId: 'inv-1' }),
    doneEv(3, 'model-A', 'inv-1', { inputTokens: 10, outputTokens: 1 }),
    ev(4, 'turn.finished', { status: 'completed' }),
    ev(5, 'turn.started', { content: '第二问' }),
    textDelta(6, '答二', { invocationId: 'inv-2' }),
    doneEv(7, 'model-B', 'inv-2', { inputTokens: 20, outputTokens: 2 }),
    ev(8, 'turn.finished', { status: 'completed' }),
    // 第三问没有任何模型声明：回退会话级 = 首个声明（model-A），不是最后声明（model-B）
    ev(9, 'turn.started', { content: '第三问' }),
    textDelta(10, '答三', { invocationId: 'inv-3' }),
    ev(11, 'turn.finished', { status: 'completed' }),
  ]), { officeaceId: THREAD })
  const assistants = out.events.filter((e) => e.type === 'assistant/message')
  assert.deepEqual(assistants.map((e) => e.data.message.source.model), ['model-A', 'model-B', 'model-A'],
    '失效形态：后写的 done.model 覆盖全局，三条 assistant 全记 model-B')
  assert.deepEqual(assistants.map((e) => e.data.usage), [
    { inputTokens: 10, outputTokens: 1 }, { inputTokens: 20, outputTokens: 2 }, undefined,
  ], '失效形态：usage 被后续 done 静默覆盖')
  assert.deepEqual(validateSessionEvents(out.events), { ok: true, problems: [] })
})

test('G: done 闭合当前 step——同轮两次调用的正文各成 assistant 消息（对齐 SQLite 一条调用一条消息）', () => {
  const out = convertOfficeaceJson(events([
    ev(1, 'turn.started', { content: '同轮两次调用' }),
    textDelta(2, 'first', { invocationId: 'inv-1' }),
    ev(3, 'agent.message', { type: 'done', invocationId: 'inv-1', metadata: { model: 'm1', usage: { inputTokens: 1, outputTokens: 1 } } }),
    textDelta(4, 'second', { invocationId: 'inv-2' }),
    ev(5, 'agent.message', { type: 'done', invocationId: 'inv-2', metadata: { model: 'm2', usage: { inputTokens: 2, outputTokens: 2 } } }),
    ev(6, 'turn.finished', { status: 'completed' }),
  ]), { officeaceId: THREAD })
  assert.equal(out.turns[0].steps.length, 2, 'done 之后下一条内容另起一步')
  assert.deepEqual(out.turns[0].steps.map((s) => s.model), ['m1', 'm2'])
  const assistants = out.events.filter((e) => e.type === 'assistant/message')
  assert.deepEqual(assistants.map((e) => e.data.message.source.model), ['m1', 'm2'])
  assert.deepEqual(assistants.map((e) => e.data.usage), [
    { inputTokens: 1, outputTokens: 1 }, { inputTokens: 2, outputTokens: 2 },
  ], '失效形态：第二个 done 的 usage 覆盖第一个（或挂错步）')
  assert.deepEqual(validateSessionEvents(out.events), { ok: true, problems: [] })
  // 收尾 done 不额外开步（done 是步尾，不是步首）
  const tail = convertOfficeaceJson(events([
    ev(1, 'turn.started', { content: '收尾 done' }),
    textDelta(2, '正文'),
    done(3),
    ev(4, 'turn.finished', { status: 'completed' }),
  ]), { officeaceId: THREAD })
  assert.equal(tail.turns[0].steps.length, 1)
  assert.equal(tail.turns[0].steps[0].usage.inputTokens, 1000)
  assert.equal(tail.turns[0].steps[0].model, 'deepseek-test')
  // isFinal:false 是中途用量结算：同一次调用不拆步，后续同 invocation 增量仍留在同一步
  const mid = convertOfficeaceJson(events([
    ev(1, 'turn.started', { content: '中途结算' }),
    textDelta(2, 'Hel', { invocationId: 'inv-1' }),
    ev(3, 'agent.message', { type: 'done', invocationId: 'inv-1', isFinal: false,
      metadata: { model: 'mid-model', usage: { inputTokens: 7, outputTokens: 3 } } }),
    textDelta(4, 'lo', { invocationId: 'inv-1' }),
    ev(5, 'agent.message', { type: 'done', invocationId: 'inv-1', isFinal: true,
      metadata: { model: 'mid-model', usage: { inputTokens: 9, outputTokens: 5 } } }),
    ev(6, 'turn.finished', { status: 'completed' }),
  ]), { officeaceId: THREAD })
  assert.equal(mid.turns[0].steps.length, 1, '中途 done 不拆步')
  assert.equal(mid.turns[0].steps[0].content[0].text, 'Hello')
  assert.deepEqual(mid.turns[0].steps[0].usage, { inputTokens: 9, outputTokens: 5 })
})

// ── H：缺结果的调用（EOF 未收到 tool_result）不再静默补空 ─────────────────────

test('H: 未收到 tool_result 的调用计 missingToolOutputs 并抵达公开结果', () => {
  const out = convertOfficeaceJson(events([
    ev(1, 'turn.started', { content: '工具未回' }),
    textDelta(2, '我要调用'),
    toolUse(3, 'call_open', 'bash', { command: 'ls' }),
  ]), { officeaceId: THREAD })
  assert.equal(out.missingToolOutputs, 1, '失效形态：补的空结果无任何计数，导入结果看不出臆造')
  // 正常配对不计
  const paired = convertOfficeaceJson(events([
    ev(1, 'turn.started', { content: '正常配对' }),
    toolUse(2, 'call_1', 'bash', { command: 'ls' }),
    toolResult(3, 'call_1', 'bash', 'ok'),
    done(4),
    ev(5, 'turn.finished', { status: 'completed' }),
  ]), { officeaceId: THREAD })
  assert.equal(paired.missingToolOutputs, 0)
  assert.equal(paired.turns[0].steps[0].toolResults.length, 1)
})

test('H: import_chat 集成——missingToolOutputs 进单文件结果与渲染', async () => {
  const { dir } = writeOaThread([
    ev(1, 'turn.started', { content: '工具没回就断' }),
    toolUse(2, 'call_open', 'bash', { command: 'ls' }),
  ])
  const { ctx, persistence } = makeCtx(null, { real: true })
  apply(ctx)
  const tool = chatDef(ctx, 'officeace')
  const single = await tool.execute({ path: dir })
  assert.equal(single.status, 'imported')
  assert.equal(single.missingToolOutputs, 1)
  assert.deepEqual(validateJsonSchemaValue(tool.output.schema, single), [])
  const rendered = tool.output.render({ path: dir }, single).map((b) => b.text).join('\n')
  assert.match(rendered, /源未保存工具结果 1 条/)
  // 空结果仍在日志里（宿主配对不变量），但只此一条且带空 content
  const toolResults = persistence.sessions.get(single.sessionId).events.filter((e) => e.type === 'tool/result')
  assert.equal(toolResults.length, 1)
  assert.deepEqual(toolResults[0].data.message.content[0].content, [])
})
