// test/officeace.test.mjs — OfficeAce（OfficeClaw）导入源：转换器 / 读取层 / 发现层 / 工具层
//
// 夹具按本机 OfficeAce 45.1.0 的真实存储形状合成（conversation-events 事件数组 +
// storage.sqlite 的 oc_kv_hash 线程行），全部文本为编造内容，不含任何真实转录。
import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { validateJsonSchemaValue } from '@deepseek-ai/dsh-tools'
import { mkdirSync, writeFileSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { convertOfficeaceJson } from '../lib/convert/officeace.mjs'
import { convertLocalJsonl } from '../lib/convert/local-jsonl.mjs'
import { validateSessionEvents } from '../lib/convert/validate.mjs'
import {
  officeaceRoots, officeaceThreadDirOf, officeaceIsSessionDir, readOfficeaceThreadSummaries,
  previewOfficeaceFile,
} from '../lib/sources/officeace.mjs'
import { officeaceSource } from '../lib/discovery/officeace.mjs'
import { discoverSessions, clearScanCache } from '../lib/discovery.mjs'
import { apply } from '../lib/index.mjs'
import { hostAbs } from './_support/host-path.mjs'
import { makeCtx, chatDef } from './_support/fake-host.mjs'
import { memoryHost, withDirs } from './_support/discovery-host.mjs'
import { freshDshHome, writeSqliteFixture } from './_support/tmp-db.mjs'

const THREAD = 'thread_testthread0001'
const DIRHASH = 'a'.repeat(64)
const CWD = hostAbs('C:/apps/OfficeAce/workspace/demo')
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

// 一次真实形状的回合：提问 → 思考增量 ×2 → 文本增量 ×2 → 并行两次调用 → 两条结果 → 收尾文本。
function fullTurnEvents(start = 1) {
  return [
    ev(start, 'turn.started', {
      invocationId: 'inv-1', userMessageId: 'msg-1', content: '把测试目录列一下',
      clientRequestId: 'req-1',
    }),
    ev(start + 1, 'agent.message', {
      type: 'session_init', agentId: 'office', invocationId: 'inv-1',
      sessionId: 'agent-session-1', timestamp: T0 + start + 1,
    }),
    thinking(start + 2, '先看'),
    thinking(start + 3, '看目录结构'),
    textDelta(start + 4, '我来'),
    textDelta(start + 5, '列目录。'),
    toolUse(start + 6, 'call_a', 'bash', { command: 'ls', description: '列出目录' }),
    toolUse(start + 7, 'call_b', 'bash', { command: 'pwd', description: '当前目录' }),
    toolResult(start + 8, 'call_a', 'bash', 'a.txt\nb.txt'),
    toolResult(start + 9, 'call_b', 'bash', '/tmp/demo'),
    textDelta(start + 10, '目录里有 a.txt 与 b.txt。'),
    done(start + 11),
    ev(start + 12, 'turn.finished', { status: 'completed' }),
  ]
}

const events = (list) => JSON.stringify(list)

// ── 转换器单测 ─────────────────────────────────────────────────────────────

test('convertOfficeaceJson: 增量文本/思考拼接、并行工具同 step 闭合、usage 落 assistant', () => {
  const out = convertOfficeaceJson(events(fullTurnEvents()), { officeaceId: THREAD })
  assert.ok(out.meta)
  assert.equal(out.meta.id, 'import-' + THREAD)
  assert.equal(out.meta.sourceId, THREAD)
  assert.equal(out.meta.createdAt, T0 + 1)
  assert.equal(out.turns.length, 1)
  const turn = out.turns[0]
  assert.equal(turn.prompt, '把测试目录列一下')

  // 第一步承载：reasoning(拼接) + text(拼接) + 两个并行 tool-call；结果闭合在同 step
  const step1 = turn.steps[0]
  assert.deepEqual(step1.content.map((b) => b.type), ['reasoning', 'text', 'tool-call', 'tool-call'])
  assert.equal(step1.content[0].text, '先看看目录结构')
  assert.equal(step1.content[1].text, '我来列目录。')
  assert.deepEqual(step1.toolCalls.map((c) => c.id), ['call_a', 'call_b'])
  assert.equal(step1.toolCalls[0].arguments, '{"command":"ls","description":"列出目录"}')
  assert.deepEqual(step1.toolResults.map((r) => r.toolCallId), ['call_a', 'call_b'])
  assert.equal(step1.toolResults[0].content[0].text, 'a.txt\nb.txt')

  // 工具批次闭合后，后续文本另起一步
  const step2 = turn.steps[1]
  assert.equal(step2.toolCalls.length, 0)
  assert.equal(step2.content[0].text, '目录里有 a.txt 与 b.txt。')
  // done 的 usage 挂在最后一个已产出的 step
  assert.deepEqual(step2.usage, { inputTokens: 1000, outputTokens: 40 })

  assert.equal(out.orphanResults, 0)
  assert.equal(out.duplicateToolResults, 0)
  assert.equal(out.unknownKinds, 0)
  assert.equal(out.unknownTypes, 0)
  assert.equal(out.unknownInnerTypes, 0)
  assert.equal(out.thinkingChunks, 2)
  assert.equal(out.records, 13)
  assert.equal(out.skipped, 0)

  // 事件日志通过合成校验（seq 连续、工具生命周期闭合、head 就位）
  assert.deepEqual(validateSessionEvents(out.events), { ok: true, problems: [] })
  const byType = {}
  for (const e of out.events) byType[e.type] = (byType[e.type] || 0) + 1
  assert.equal(byType['tool/call'], 2)
  assert.equal(byType['tool/result'], 2)
  assert.equal(byType['session/title'], undefined, '无显式标题时不钉 session/title')
})

test('convertOfficeaceJson: args 元数据覆盖（SQLite 线程行）——标题钉住、cwd/时间/模型生效', () => {
  const out = convertOfficeaceJson(events(fullTurnEvents()), {
    officeaceId: THREAD, title: '数据库里的标题', cwd: CWD, createdAt: 1795600000000, model: 'model-from-db',
  })
  assert.equal(out.title, '数据库里的标题')
  assert.equal(out.meta.cwd, CWD)
  assert.equal(out.meta.createdAt, 1795600000000)
  const titles = out.events.filter((e) => e.type === 'session/title')
  assert.equal(titles.length, 1)
  assert.equal(titles[0].data.title, '数据库里的标题')
  // 事件里的 metadata.model 优先于 args（偏好设置），用户改过偏好时记录的是实际使用的模型
  const first = out.events.find((e) => e.type === 'assistant/message')
  assert.equal(first.data.message.source.model, 'deepseek-test')
})

test('convertOfficeaceJson: 无 args.title 时标题回退首条提问', () => {
  const out = convertOfficeaceJson(events(fullTurnEvents()), { officeaceId: THREAD })
  assert.equal(out.title, '把测试目录列一下')
})

test('convertOfficeaceJson: 多分片按 seq 归并（乱序输入得到同一会话）', () => {
  const all = fullTurnEvents()
  const first = all.slice(0, 7)
  const rest = all.slice(7)
  const outA = convertOfficeaceJson(events(all), { officeaceId: THREAD })
  const outB = convertOfficeaceJson(events([...rest, ...first]), { officeaceId: THREAD })
  assert.equal(outB.turns.length, 1)
  assert.deepEqual(outB.turns[0].steps[0].toolCalls.map((c) => c.id), ['call_a', 'call_b'])
  assert.deepEqual(
    outB.events.map((e) => [e.type, e.seq]),
    outA.events.map((e) => [e.type, e.seq]),
    '乱序分片与整份输入产出一致',
  )
})

test('convertOfficeaceJson: 孤儿结果 / 重复结果 / 重复调用 / 缺 id 调用分别计数', () => {
  const list = [
    ev(1, 'turn.started', { invocationId: 'inv-1', userMessageId: 'msg-1', content: '问题' }),
    toolUse(2, 'call_x', 'bash', { command: 'ls' }),
    toolResult(3, 'call_x', 'bash', 'ok'),
    toolResult(4, 'call_x', 'bash', 'again'), // 重复结果 → 丢弃计数
    toolResult(5, 'call_ghost', 'bash', 'orphan'), // 孤儿结果 → 丢弃计数
    toolUse(6, 'call_x', 'bash', { command: 'ls' }), // 同 id 重复调用 → 丢弃计数
    toolUse(7, '', 'bash', { command: 'ls' }), // 无 id 调用 → 无法配对，丢弃计数
    done(8),
    ev(9, 'turn.finished', { status: 'completed' }),
  ]
  const out = convertOfficeaceJson(events(list), { officeaceId: THREAD })
  assert.equal(out.orphanResults, 1, '孤儿结果计数')
  assert.equal(out.duplicateToolResults, 1, '重复结果计数')
  assert.equal(out.duplicateCalls, 1)
  assert.equal(out.skipped, 4, '无 id 调用 + 孤儿结果 + 重复结果 + 重复调用都计入 skipped')
  const calls = out.turns[0].steps.flatMap((s) => s.toolCalls)
  assert.deepEqual(calls.map((c) => c.id), ['call_x'])
  const results = out.turns[0].steps.flatMap((s) => s.toolResults)
  assert.deepEqual(results.map((r) => r.toolCallId), ['call_x'])
})

test('convertOfficeaceJson: 缺结果的调用由合成补空结果（宿主不变量）', () => {
  const list = [
    ev(1, 'turn.started', { invocationId: 'inv-1', userMessageId: 'msg-1', content: '问题' }),
    toolUse(2, 'call_missing', 'bash', { command: 'ls' }),
    done(3),
    ev(4, 'turn.finished', { status: 'completed' }),
  ]
  const out = convertOfficeaceJson(events(list), { officeaceId: THREAD })
  assert.equal(out.turns[0].steps[0].toolResults.length, 0)
  const toolResults = out.events.filter((e) => e.type === 'tool/result')
  assert.equal(toolResults.length, 1, '合成的空结果仍在事件日志里（每个调用恰好一条结果）')
  assert.deepEqual(toolResults[0].data.message.content[0].content, [])
  assert.deepEqual(validateSessionEvents(out.events), { ok: true, problems: [] })
})

test('convertOfficeaceJson: 无 turn.started 的前缀内容补空轮保留并计数', () => {
  const list = [
    textDelta(1, '半截日志的开头'),
    ...fullTurnEvents(2),
  ]
  const out = convertOfficeaceJson(events(list), { officeaceId: THREAD })
  assert.equal(out.missingTurnStart, 1)
  assert.equal(out.turns.length, 2)
  assert.equal(out.turns[0].prompt, '')
  const firstText = out.turns[0].steps.flatMap((s) => s.content).find((b) => b.type === 'text')
  assert.equal(firstText.text, '半截日志的开头')
})

test('convertOfficeaceJson: 未知 kind / payload.type / 内层 system_info 类型只计数不致命', () => {
  const list = [
    ev(1, 'turn.started', { invocationId: 'inv-1', userMessageId: 'msg-1', content: '问题' }),
    ev(2, 'agent.message', { type: 'text', agentId: 'office', content: '正文' }),
    ev(3, 'agent.message', { type: 'brand_new_type', agentId: 'office' }),
    ev(4, 'agent.message', { type: 'system_info', agentId: 'office', content: JSON.stringify({ type: 'future_event', x: 1 }) }),
    ev(5, 'brand.new.kind', { anything: true }),
    ev(6, 'agent.message', { type: 'system_info', agentId: 'office', content: 'not-json' }),
    done(7),
    ev(8, 'turn.finished', { status: 'completed' }),
  ]
  const out = convertOfficeaceJson(events(list), { officeaceId: THREAD })
  assert.equal(out.unknownTypes, 1)
  assert.equal(out.unknownKinds, 1)
  assert.equal(out.unknownInnerTypes, 2) // future_event + 非 JSON 的内层
  assert.equal(out.turns[0].steps[0].content[0].text, '正文', '已知内容照常导出')
})

test('convertOfficeaceJson: 坏输入隔离（非 JSON / 顶层对象 / 空事件）→ skipResult', () => {
  for (const raw of ['', 'not json at all', JSON.stringify({ type: 'conversation.event' })]) {
    const out = convertOfficeaceJson(raw, {})
    assert.equal(out.meta, null)
    assert.ok(out.skipReason)
    assert.equal(out.skipped, 1)
  }
  const empty = convertOfficeaceJson('[]', {})
  assert.equal(empty.meta, null)
  assert.match(empty.skipReason, /no OfficeAce conversation content/)
  const onlyTelemetry = convertOfficeaceJson(events([
    ev(1, 'agent.message', { type: 'system_info', content: JSON.stringify({ type: 'invocation_created', invocationId: 'i' }) }),
  ]), {})
  assert.equal(onlyTelemetry.meta, null)
})

test('convertOfficeaceJson: 疑似 secret 按事件位置上报（不携带内容）', () => {
  const list = [
    ev(1, 'turn.started', { invocationId: 'inv-1', userMessageId: 'msg-1', content: '带 token 的提问 token=abcdefghijklmnop' }),
    done(2),
    ev(3, 'turn.finished', { status: 'completed' }),
  ]
  const out = convertOfficeaceJson(events(list), { officeaceId: THREAD })
  assert.equal(out.secrets.length, 1)
  assert.deepEqual(out.secrets[0], { line: 1, kind: 'token' })
})

test('convertOfficeaceJson: JSONL 形态的兜底解析（未来换行式落盘）', () => {
  const lines = fullTurnEvents().map((e) => JSON.stringify(e)).join('\n')
  const out = convertOfficeaceJson(lines, { officeaceId: THREAD })
  assert.equal(out.turns.length, 1)
  assert.equal(out.turns[0].steps[0].toolCalls.length, 2)
})

// ── 审查回归：invocation 分隔 / 事件去重 / 异常收尾 / 线程 id / JSONL 坏行 ─────────

test('convertOfficeaceJson: 不同 invocationId 的正文不混在一起（先后调用与交错到达）', () => {
  const sequential = [
    ev(1, 'turn.started', { content: '两次调用' }),
    textDelta(2, 'First ', { invocationId: 'inv-1' }),
    textDelta(3, 'answer.', { invocationId: 'inv-1' }),
    done(4, { invocationId: 'inv-1' }),
    textDelta(5, 'Second ', { invocationId: 'inv-2' }),
    textDelta(6, 'answer.', { invocationId: 'inv-2' }),
    done(7, { invocationId: 'inv-2' }),
    ev(8, 'turn.finished', { status: 'completed' }),
  ]
  const out = convertOfficeaceJson(events(sequential), { officeaceId: THREAD })
  const texts = out.turns[0].steps.flatMap((s) => s.content.filter((c) => c.type === 'text').map((c) => c.text))
  assert.deepEqual(texts, ['First answer.', 'Second answer.'])
  assert.deepEqual(validateSessionEvents(out.events), { ok: true, problems: [] })

  // 交错到达：A 与 B 的增量按源 seq 严格保序，不按 invocationId 延迟缓冲后重排
  const interleaved = [
    ev(1, 'turn.started', { content: '交错调用' }),
    textDelta(2, 'A', { invocationId: 'inv-A' }),
    textDelta(3, 'a', { invocationId: 'inv-B' }),
    textDelta(4, 'B', { invocationId: 'inv-A' }),
    textDelta(5, 'b', { invocationId: 'inv-B' }),
    done(6, { invocationId: 'inv-A' }),
    done(7, { invocationId: 'inv-B' }),
    ev(8, 'turn.finished', { status: 'completed' }),
  ]
  const mixed = convertOfficeaceJson(events(interleaved), { officeaceId: THREAD })
  const mixedTexts = mixed.turns[0].steps.flatMap((s) => s.content.filter((c) => c.type === 'text').map((c) => c.text))
  assert.deepEqual(mixedTexts, ['A', 'a', 'B', 'b'])
  assert.deepEqual(validateSessionEvents(mixed.events), { ok: true, problems: [] })
})

test('convertOfficeaceJson: 重复事件（相同 eventId / seq）去重并计数，不重复拼正文、不多出空轮', () => {
  const one = [
    ev(1, 'turn.started', { content: '去重' }),
    textDelta(2, 'Hel'),
    textDelta(3, 'lo'),
    done(4),
    ev(5, 'turn.finished', { status: 'completed' }),
  ]
  const dup = convertOfficeaceJson(events([...one, one[2], one[3]]), { officeaceId: THREAD })
  assert.equal(dup.turns.length, 1)
  assert.equal(dup.turns[0].steps[0].content[0].text, 'Hello')
  assert.equal(dup.duplicateEvents, 2)
  assert.equal(dup.skipped, 2)
  // 缺 eventId 时按 seq 去重
  const noId = one.map(({ eventId, ...rest }) => rest)
  const dupSeq = convertOfficeaceJson(events([...noId, noId[2]]), { officeaceId: THREAD })
  assert.equal(dupSeq.turns.length, 1)
  assert.equal(dupSeq.turns[0].steps[0].content[0].text, 'Hello')
  assert.equal(dupSeq.duplicateEvents, 1)
})

test('convertOfficeaceJson: turn.finished.status=canceled 的轮次标记为 aborted 并计数', () => {
  const out = convertOfficeaceJson(events([
    ev(1, 'turn.started', { content: '中止' }),
    textDelta(2, '部分回答'),
    done(3),
    ev(4, 'turn.finished', { status: 'canceled' }),
  ]), { officeaceId: THREAD })
  assert.equal(out.nonCompletedTurns, 1)
  assert.equal(out.turns[0].aborted, true)
  const end = out.events.find((e) => e.type === 'turn/end')
  assert.equal(end.data.reason.kind, 'aborted')
  assert.equal(out.turns[0].steps[0].content[0].text, '部分回答')
})

test('convertOfficeaceJson: JSONL 兜底路径解析失败的坏行计入 skipped（不静默）', () => {
  const lines = fullTurnEvents().map((e) => JSON.stringify(e)).join('\n') + '\n{broken json\n'
  const out = convertOfficeaceJson(lines, { officeaceId: THREAD })
  assert.equal(out.turns.length, 1)
  assert.equal(out.badLines, 1)
  assert.equal(out.skipped, 1)
})

// ── deja B 节同类项（2026-12-29 审计）：信封守卫 / 独立判重 / 失败状态词表 ──────

test('convertOfficeaceJson: 坏分片混入别线程事件/异版本被挡，不污染会话（foreignEvents 计数）', () => {
  const base = [
    ev(1, 'turn.started', { content: '本线程提问' }),
    textDelta(2, '本线程回答'),
    done(3),
    ev(4, 'turn.finished', { status: 'completed' }),
  ]
  // 别的 threadId 的事件（seq/eventId 全新，判重挡不住——只有信封校验能挡）
  const alien = { ...ev(5, 'agent.message', { type: 'text', origin: 'stream', content: '外来正文' }), threadId: 'thread_other999999' }
  // protocolVersion=2：语义未定，不折叠
  const future = { ...ev(6, 'agent.message', { type: 'text', origin: 'stream', content: '异版本正文' }), protocolVersion: 2 }
  const out = convertOfficeaceJson(events([...base, alien, future]), { officeaceId: THREAD })
  assert.equal(out.foreignEvents, 2, '跨线程 + 异版本各计一条')
  assert.equal(out.skipped, 2, 'foreign 计入 skipped（失败要大声）')
  const texts = out.turns[0].steps.flatMap((s) => s.content.filter((c) => c.type === 'text').map((c) => c.text))
  assert.deepEqual(texts, ['本线程回答'], '外来正文不进会话')
  assert.equal(out.meta.sourceId, THREAD)
  // 空信封字段放行：无 threadId / protocolVersion=0 的截断形态照常解析
  const sparse = [
    { ...ev(1, 'turn.started', { content: '稀疏' }), threadId: undefined },
    { ...ev(2, 'agent.message', { type: 'text', origin: 'stream', content: '正文' }), protocolVersion: 0 },
    { ...ev(3, 'turn.finished', { status: 'completed' }), eventId: '' },
  ]
  const kept = convertOfficeaceJson(events(sparse), { officeaceId: THREAD })
  assert.equal(kept.foreignEvents, 0)
  assert.equal(kept.turns.length, 1)
  assert.equal(kept.turns[0].steps[0].content[0].text, '正文')
  // 未给期望 id（裸文件自动识别）：不猜归属，异 threadId 事件照常解析（版本仍校验）
  const noExpect = convertOfficeaceJson(events([...base, alien]), {})
  assert.equal(noExpect.foreignEvents, 0)
  assert.equal(noExpect.turns[0].steps[0].content[0].text, '本线程回答')
  const noExpectVersion = convertOfficeaceJson(events([...base, future]), {})
  assert.equal(noExpectVersion.foreignEvents, 1, '版本校验不依赖归属 id')
})

test('convertOfficeaceJson: seq 与 eventId 独立判重；seq=0 不占 seq 判重', () => {
  const base = [
    ev(1, 'turn.started', { content: '独立判重' }),
    textDelta(2, 'Hel'),
    textDelta(3, 'lo'),
    done(4),
    ev(5, 'turn.finished', { status: 'completed' }),
  ]
  // 同 eventId、seq 不同（重写分片改了 seq）→ 按 eventId 判重
  const sameId = { ...base[2], seq: 99 }
  const byId = convertOfficeaceJson(events([...base, sameId]), { officeaceId: THREAD })
  assert.equal(byId.duplicateEvents, 1, 'eventId 相同即重复')
  assert.deepEqual(byId.turns[0].steps.flatMap((s) => s.content.filter((c) => c.type === 'text').map((c) => c.text)),
    ['Hello'], '重复的增量不再拼一遍')
  // 同 seq、eventId 不同（合并重写改了 id）→ 按 seq 判重（旧实现 eventId 优先，会漏这条）
  const sameSeq = { ...base[2], seq: 2, eventId: THREAD + ':renamed' }
  const bySeq = convertOfficeaceJson(events([...base, sameSeq]), { officeaceId: THREAD })
  assert.equal(bySeq.duplicateEvents, 1, 'seq 相同即重复')
  assert.equal(bySeq.turns[0].steps[0].content[0].text, 'Hello')
  // 两条 seq=0（未编号）且缺 eventId 的不同事件：旧实现把它们都折成 'seq:0' 一条；
  // 新实现 seq=0 不参与判重、又无 id 可判 → 原样保留（不误折）
  const started = (ts, content) => ({
    type: 'conversation.event', protocolVersion: 1, threadId: THREAD,
    turnId: 'turn-' + ts, seq: 0, timestamp: ts, kind: 'turn.started',
    payload: { invocationId: 'inv-' + ts, content },
  })
  const unnumbered = convertOfficeaceJson(events([
    started(T0 + 1, '第一问'), started(T0 + 2, '第二问'),
    ev(9, 'turn.finished', { status: 'completed' }),
  ]), { officeaceId: THREAD })
  assert.equal(unnumbered.duplicateEvents, 0, 'seq=0 不占 seq 判重')
  assert.equal(unnumbered.turns.length, 2, '两条未编号提问都在（旧实现只折出 1 轮）')
  assert.deepEqual(unnumbered.turns.map((t) => t.prompt), ['第一问', '第二问'])
})

test('convertOfficeaceJson: tool_result 的 status 失败词表判 isError（deja failedCall 同集合）', () => {
  const tr = (seq, callId, status) => ev(seq, 'agent.message', {
    type: 'tool_result', invocationId: 'inv-1', toolCallId: callId, toolName: 'bash', content: '输出', status,
  })
  const list = [
    ev(1, 'turn.started', { content: '失败词表' }),
    toolUse(2, 'call_1', 'bash', { command: 'a' }),
    toolUse(3, 'call_2', 'bash', { command: 'b' }),
    toolUse(4, 'call_3', 'bash', { command: 'c' }),
    tr(5, 'call_1', 'error'),
    tr(6, 'call_2', ' Refused '),
    tr(7, 'call_3', 'completed'),
    done(8),
    ev(9, 'turn.finished', { status: 'completed' }),
  ]
  const out = convertOfficeaceJson(events(list), { officeaceId: THREAD })
  const results = out.turns[0].steps[0].toolResults
  assert.deepEqual(results.map((r) => [r.toolCallId, r.isError]), [
    ['call_1', true], ['call_2', true], ['call_3', false],
  ], 'error/refused 判失败（大小写与空白不敏感），completed 不判')
  // 落盘事件同步带 isError（events.mjs 的 tool/result 投影）
  const toolEvents = out.events.filter((e) => e.type === 'tool/result')
  assert.deepEqual(
    toolEvents.map((e) => e.data.message.content[0].isError ?? false),
    [true, true, false],
  )
  // 未声明 status 的既有形态（本机样本 24/24 无该字段）行为不变
  const plain = convertOfficeaceJson(events([
    ev(1, 'turn.started', { content: '无 status' }),
    toolUse(2, 'call_1', 'bash', { command: 'a' }),
    toolResult(3, 'call_1', 'bash', '输出'),
    done(4),
    ev(5, 'turn.finished', { status: 'completed' }),
  ]), { officeaceId: THREAD })
  assert.equal(plain.turns[0].steps[0].toolResults[0].isError, false)
})

// ── 审查回归的 import_chat 集成面（必须修 1–3 走完整管线，而非只测转换函数）──────────
//
// 三条失效都要经过工具入口（假宿主 + 真实临时目录），断言的是**落盘会话与工具结果**，
// 不是转换器的返回值——转换函数正确不代表接线到工具面的落盘形状正确（见 review 07:20Z）。

// 写一个线程目录：可选按 seq 区间切成多份分片文件（模拟同线程多分片 / 重投的重复段）。
function writeOaThread(list, { shards = null } = {}) {
  const root = join(process.env.DSH_HOME, 'oa-int')
  const dir = join(root, 'conversation-events', DIRHASH)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'thread.json'), JSON.stringify({ threadId: THREAD, epoch: 0, headV: 1, updatedAt: T0 }), 'utf-8')
  if (shards) {
    shards.forEach(([lo, hi]) => {
      writeFileSync(join(dir, lo + '-' + hi + '.json'), events(list.slice(lo - 1, hi)), 'utf-8')
    })
  } else {
    writeFileSync(join(dir, '1-' + list.length + '.json'), events(list), 'utf-8')
  }
  return dir
}

function assistantTexts(stored) {
  return stored.events
    .filter((e) => e.type === 'assistant/message')
    .flatMap((e) => e.data.message.content.filter((b) => b.type === 'text').map((b) => b.text))
}

test('import_chat 集成（必须修 1）：不同 invocation 的正文各自成块，不拼成一串', async () => {
  // 两轮都在同一线程：先后两次调用（seq 1-8）与交错到达（seq 9-16，分两段写入模拟分片）
  const dir = writeOaThread([
    ev(1, 'turn.started', { content: '两次调用' }),
    textDelta(2, 'First ', { invocationId: 'inv-1' }),
    textDelta(3, 'answer.', { invocationId: 'inv-1' }),
    done(4, { invocationId: 'inv-1' }),
    textDelta(5, 'Second ', { invocationId: 'inv-2' }),
    textDelta(6, 'answer.', { invocationId: 'inv-2' }),
    done(7, { invocationId: 'inv-2' }),
    ev(8, 'turn.finished', { status: 'completed' }),
    ev(9, 'turn.started', { content: '交错调用' }),
    textDelta(10, 'A', { invocationId: 'inv-A' }),
    textDelta(11, 'a', { invocationId: 'inv-B' }),
    textDelta(12, 'B', { invocationId: 'inv-A' }),
    textDelta(13, 'b', { invocationId: 'inv-B' }),
    done(14, { invocationId: 'inv-A' }),
    done(15, { invocationId: 'inv-B' }),
    ev(16, 'turn.finished', { status: 'completed' }),
  ], { shards: [[1, 8], [9, 16]] })
  const { ctx, persistence } = makeCtx(null, { real: true })
  apply(ctx)
  const result = await chatDef(ctx, 'officeace').execute({ path: dir })
  assert.equal(result.status, 'imported')
  assert.equal(result.turns, 2)
  const texts = assistantTexts(persistence.sessions.get(result.sessionId))
  // 失效形态是 'First answer.Second answer.'（同 invocation 被拆开、跨 invocation 被拼一起）
  // 与交错的 'ABab' 串块——这里必须按源 seq 逐块保序落盘
  assert.deepEqual(texts.slice(0, 2), ['First answer.', 'Second answer.'])
  assert.deepEqual(texts.slice(2), ['A', 'a', 'B', 'b'], '失效形态是按 invocation 重排成 AABB / aabb')
})

test('import_chat 集成（必须修 2）：分片重叠的重复事件去重，正文不拼两遍、不多出空轮', async () => {
  const base = [
    ev(1, 'turn.started', { content: '去重' }),
    textDelta(2, 'Hel'),
    textDelta(3, 'lo'),
    done(4),
    ev(5, 'turn.finished', { status: 'completed' }),
  ]
  // 真实形态：线程先是 1-2 / 3-5 两个分片，之后内核把全量重写成 1-5 一份，旧分片残留 ——
  // 同一批事件在合并后的记录里出现两次（同 seq / eventId）
  const dir = writeOaThread(base, { shards: [[1, 2], [3, 5], [1, 5]] })
  const { ctx, persistence } = makeCtx(null, { real: true })
  apply(ctx)
  const result = await chatDef(ctx, 'officeace').execute({ path: dir })
  assert.equal(result.status, 'imported')
  const stored = persistence.sessions.get(result.sessionId)
  // 失效形态是重复事件被再处理一遍（正文重复拼接、又开一轮）
  assert.deepEqual(assistantTexts(stored), ['Hello'])
  assert.equal(result.turns, 1, '重复的 turn.started 不得再开一轮')
  assert.equal(stored.events.filter((e) => e.type === 'turn/start').length, 1)
  assert.equal(result.skipped, 5, '五段重复事件计入 skipped：' + JSON.stringify(result))
  assert.equal(
    stored.events.filter((e) => e.type === 'user/message' && e.data.source.kind === 'user').length, 1,
    '提问只落一条（env 注入另有 plugin 来源，不计）')
})

test('import_chat 集成（必须修 3）：turn.finished.status=canceled 落盘为 aborted，计数进工具结果', async () => {
  const dir = writeOaThread([
    ev(1, 'turn.started', { content: '中止' }),
    textDelta(2, '部分回答'),
    done(3),
    ev(4, 'turn.finished', { status: 'canceled' }),
  ])
  const { ctx, persistence } = makeCtx(null, { real: true })
  apply(ctx)
  const tool = chatDef(ctx, 'officeace')
  const result = await tool.execute({ path: dir })
  assert.equal(result.status, 'imported')
  assert.equal(result.nonCompletedTurns, 1, '未正常收尾计数要进公开结果')
  const stored = persistence.sessions.get(result.sessionId)
  const ends = stored.events.filter((e) => e.type === 'turn/end')
  assert.deepEqual(ends.map((e) => e.data.reason.kind), ['aborted'], '失效形态是 reason.kind=completed')
  assert.deepEqual(assistantTexts(stored), ['部分回答'], '正文照常保留')
  // 单文件结果必须过输出 schema（未声明字段会被宿主丢弃）
  assert.deepEqual(validateJsonSchemaValue(tool.output.schema, result), [])
})

test('import_chat 集成：nonCompletedTurns / missingTurnStarts 抵达单文件、批量与渲染文案', async () => {
  const root = join(process.env.DSH_HOME, 'oa-report')
  const dir = join(root, 'conversation-events', DIRHASH)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'thread.json'), JSON.stringify({ threadId: THREAD, epoch: 0, headV: 1 }), 'utf-8')
  // 缺 turn.started 的前缀正文（补空轮）+ canceled 收尾（未正常完成）
  writeFileSync(join(dir, '1-5.json'), events([
    textDelta(1, '半截开头'),
    ev(2, 'turn.started', { content: '第二问' }),
    textDelta(3, '回答'),
    done(4),
    ev(5, 'turn.finished', { status: 'canceled' }),
  ]), 'utf-8')
  const { ctx } = makeCtx(null, { real: true })
  apply(ctx)
  const tool = chatDef(ctx, 'officeace')

  const single = await tool.execute({ path: dir })
  assert.equal(single.nonCompletedTurns, 1)
  assert.equal(single.missingTurnStarts, 1)
  assert.deepEqual(validateJsonSchemaValue(tool.output.schema, single), [])
  const rendered = tool.output.render({ path: dir }, single).map((b) => b.text).join('\n')
  assert.match(rendered, /未正常收尾轮次 1 轮/)
  assert.match(rendered, /缺轮次起始、补空轮承载 1 处/)

  const batch = await tool.execute({ path: root, force: true })
  assert.equal(batch.mode, 'batch')
  assert.equal(batch.results[0].nonCompletedTurns, 1, '批量条目要带过该计数（BATCH_ITEM_FIELDS）')
  assert.equal(batch.results[0].missingTurnStarts, 1)
  assert.deepEqual(validateJsonSchemaValue(tool.output.schema, batch), [])
})

test('readOfficeaceThreadSummaries: 带连字符/下划线的 thread id 也能读到元数据', () => {
  const dbPath = join(freshDshHome('oa-db-hyphen-'), 'storage.sqlite')
  const id = 'thread_b-2'
  writeSqliteFixture(dbPath, {
    create: ['CREATE TABLE oc_kv_hash (key TEXT, field TEXT, value TEXT)'],
    rows: {
      oc_kv_hash: [
        { key: 'office-claw:thread:' + id, field: 'id', value: id },
        { key: 'office-claw:thread:' + id, field: 'title', value: '线程标题' },
        { key: 'office-claw:thread:' + id, field: 'projectPath', value: CWD },
        { key: 'office-claw:thread:' + id, field: 'createdAt', value: String(T0) },
        { key: 'office-claw:thread:' + id, field: 'lastActiveAt', value: String(T0 + 9000) },
        { key: 'office-claw:thread:' + id + ':activity', field: 'office:messageCount', value: '1' },
      ],
    },
  })
  const summaries = readOfficeaceThreadSummaries(dbPath)
  assert.equal(summaries.length, 1)
  assert.equal(summaries[0].id, id)
  assert.equal(summaries[0].title, '线程标题')
  assert.equal(summaries[0].directory, CWD)
})

// ── 读取层（SQLite 元数据 + 路径形态）───────────────────────────────────────

test('readOfficeaceThreadSummaries: 合成 oc_kv_hash 库 → 线程摘要；非该库 → null', () => {
  const dbPath = join(freshDshHome('oa-db-'), 'storage.sqlite')
  writeSqliteFixture(dbPath, {
    create: ['CREATE TABLE oc_kv_hash (key TEXT, field TEXT, value TEXT)'],
    rows: {
      oc_kv_hash: [
        { key: 'office-claw:thread:' + THREAD, field: 'id', value: THREAD },
        { key: 'office-claw:thread:' + THREAD, field: 'title', value: '线程标题' },
        { key: 'office-claw:thread:' + THREAD, field: 'projectPath', value: CWD },
        { key: 'office-claw:thread:' + THREAD, field: 'createdAt', value: String(T0) },
        { key: 'office-claw:thread:' + THREAD, field: 'lastActiveAt', value: String(T0 + 9000) },
        { key: 'office-claw:thread:' + THREAD, field: 'preferredModel', value: 'deepseek-test' },
        // activity 行不是会话，不进摘要；default 是非线程键（不以 thread_ 开头），也不进摘要
        { key: 'office-claw:thread:' + THREAD + ':activity', field: 'office:messageCount', value: '1' },
        { key: 'office-claw:thread:default', field: 'id', value: 'default' },
      ],
    },
  })
  const summaries = readOfficeaceThreadSummaries(dbPath)
  assert.equal(summaries.length, 1)
  assert.deepEqual(summaries[0], {
    id: THREAD, title: '线程标题', directory: CWD, createdAt: T0, lastActiveAt: T0 + 9000, model: 'deepseek-test',
  })
  // 非该来源的库（无 oc_kv_hash 表）与不存在的文件 → null
  const otherDb = join(process.env.DSH_HOME, 'other.sqlite')
  writeSqliteFixture(otherDb, { create: ['CREATE TABLE unrelated (id TEXT)'] })
  assert.equal(readOfficeaceThreadSummaries(otherDb), null)
  assert.equal(readOfficeaceThreadSummaries(join(process.env.DSH_HOME, 'missing.sqlite')), null)
})

test('officeaceThreadDirOf / officeaceIsSessionDir: 分片文件归一到线程目录', async () => {
  assert.equal(officeaceThreadDirOf('root/conversation-events/' + DIRHASH + '/1-132.json'),
    'root/conversation-events/' + DIRHASH)
  assert.equal(officeaceThreadDirOf('root/conversation-events/' + DIRHASH + '/thread.json'),
    'root/conversation-events/' + DIRHASH)
  assert.equal(officeaceThreadDirOf('root/conversation-events/' + DIRHASH),
    'root/conversation-events/' + DIRHASH)
  const fake = {
    fs: {
      processPath: (d) => d,
      resolve: async (p) => p,
      stat: async (p) => (p.endsWith('thread.json') ? { type: 'file' } : null),
    },
  }
  assert.equal(await officeaceIsSessionDir(fake, 'a/b/' + DIRHASH), true)
  assert.equal(await officeaceIsSessionDir({ fs: { processPath: (d) => d, resolve: async (p) => p, stat: async () => null } }, 'a/b/c'), false)
})

test('officeaceRoots: 默认根 = base 下三候选（conversation-events / data / runtime/data）；OFFICE_CLAW_DATA_DIR 换 base', () => {
  const home = hostAbs('C:/Users/tester')
  const base = join(home, '.office-claw')
  const expected = [
    join(base, 'conversation-events'),
    join(base, 'data', 'conversation-events'),
    join(base, 'runtime', 'data', 'conversation-events'),
  ]
  assert.deepEqual(officeaceRoots(home, {}), expected)
  const envOverride = hostAbs('D:/office-data')
  assert.deepEqual(officeaceRoots(home, { OFFICE_CLAW_DATA_DIR: envOverride }), [
    join(envOverride, 'conversation-events'),
    join(envOverride, 'data', 'conversation-events'),
    join(envOverride, 'runtime', 'data', 'conversation-events'),
  ])
  // 相对路径 / 空白串忽略（不产出指向工作目录的假根）
  assert.deepEqual(officeaceRoots(home, { OFFICE_CLAW_DATA_DIR: '  ' }), expected)
  assert.deepEqual(officeaceRoots(home, { OFFICE_CLAW_DATA_DIR: 'relative/path' }), expected)
  // 无 home 无 env → 空数组（不产出相对假根）
  assert.deepEqual(officeaceRoots('', {}), [])
})

// 默认发现根候选夹具：在任意 eventsRoot 下摆一个线程目录（thread.json + 单分片）。
function threadTree(eventsRoot, threadId = THREAD, dirHash = DIRHASH) {
  const dir = join(eventsRoot, dirHash)
  return new Map([
    [join(dir, 'thread.json'), { type: 'file', text: JSON.stringify({ threadId, epoch: 0, headV: 1, updatedAt: T0 + 50000, lastTurnStartedAt: T0 }), mtimeMs: T0 + 50000 }],
    [join(dir, '1-13.json'), { type: 'file', text: events(fullTurnEvents()), mtimeMs: T0 + 40000 }],
  ])
}

test('发现层：老布局 ~/.office-claw/data/conversation-events 不传 path 也能发现（默认根候选）', async (t) => {
  // discoverSessions → defaultRoots 读 process.env（无 env 注入面），仿 hermes-roots 的 save/restore
  const prev = process.env.OFFICE_CLAW_DATA_DIR
  delete process.env.OFFICE_CLAW_DATA_DIR
  t.after(() => { if (prev !== undefined) process.env.OFFICE_CLAW_DATA_DIR = prev })
  const home = hostAbs('C:/Users/tester')
  const clawBase = join(home, '.office-claw')
  // 老布局与现行 runtime/data 布局各放一个线程：两候选都要命中，且各算一次不重不漏
  const files = new Map([
    ...threadTree(join(clawBase, 'data', 'conversation-events'), 'thread_legacy00000000001', 'b'.repeat(64)),
    ...threadTree(join(clawBase, 'runtime', 'data', 'conversation-events')),
  ])
  const host = memoryHost(withDirs(clawBase, files))
  const { sessions } = await discoverSessions({ format: 'officeace', home, host, imports: {}, cache: new Map() })
  assert.deepEqual(sessions.map((s) => s.sessionId).sort(), ['thread_legacy00000000001', THREAD],
    '老布局线程必须进默认根发现（撤掉 roots 三候选修复时此断言红）')
  assert.equal(sessions.length, 2, '两布局各一次，不重复')
})

test('发现层：OFFICE_CLAW_DATA_DIR 直接指到数据根（便携 <安装>/data 同款）不传 path 也能发现', async (t) => {
  const prev = process.env.OFFICE_CLAW_DATA_DIR
  process.env.OFFICE_CLAW_DATA_DIR = hostAbs('D:/portable-data')
  t.after(() => { if (prev === undefined) delete process.env.OFFICE_CLAW_DATA_DIR; else process.env.OFFICE_CLAW_DATA_DIR = prev })
  const envBase = hostAbs('D:/portable-data')
  const host = memoryHost(withDirs(envBase, threadTree(join(envBase, 'conversation-events'))))
  const home = hostAbs('C:/Users/nobody')
  const { sessions } = await discoverSessions({ format: 'officeace', home, host, imports: {}, cache: new Map() })
  assert.equal(sessions.length, 1, 'env 直指数据根时第三候选 <base>/conversation-events 要命中')
  assert.equal(sessions[0].sessionId, THREAD)
  assert.equal(sessions[0].sourcePath, join(envBase, 'conversation-events', DIRHASH))
})

// ── 注释守卫 ───────────────────────────────────────────────────────────────
test('officeace 源注释无「……」省略号占位残留（guard：故意把注释改回占位时此断言红）', () => {
  // 8c38d3b 曾在 convert/officeace.mjs:480 留下「轮次……仍打开」的没写完句子。
  // 单一 U+2026 作枚举省略（sources 头的「lastTurnStartedAt …」）是合法的，双连才是占位残留形状。
  for (const rel of ['../lib/convert/officeace.mjs', '../lib/sources/officeace.mjs', '../lib/discovery/officeace.mjs']) {
    const text = readFileSync(new URL(rel, import.meta.url), 'utf8')
    assert.ok(!text.includes('……'), rel + ' 含「……」省略号占位残留')
  }
})

// ── 发现层 ─────────────────────────────────────────────────────────────────

function discoveryFixture({ dbSessions = null } = {}) {
  const root = join(hostAbs('C:/Users/tester'), '.office-claw', 'runtime', 'data', 'conversation-events')
  const dir = join(root, DIRHASH)
  const eventsText = events(fullTurnEvents())
  const files = new Map([
    [join(dir, 'thread.json'), { type: 'file', text: JSON.stringify({ threadId: THREAD, epoch: 0, headV: 1, updatedAt: T0 + 50000, lastTurnStartedAt: T0 }), mtimeMs: T0 + 50000 }],
    [join(dir, '1-13.json'), { type: 'file', text: eventsText, mtimeMs: T0 + 40000 }],
  ])
  const host = memoryHost(withDirs(root, files))
  if (dbSessions) host.dbSessions = dbSessions
  return { root, dir, host }
}

test('发现层：线程目录 → 条目（元数据来自 readSessions 摘要）', async () => {
  const { root, host } = discoveryFixture({
    dbSessions: (kind) => (kind === 'officeace'
      ? [{ id: THREAD, title: '面板标题', directory: CWD, createdAt: T0 - 1000, lastActiveAt: T0 + 9000 }]
      : null),
  })
  const { sessions } = await discoverSessions({ path: root, format: 'officeace', host, imports: {}, cache: new Map() })
  assert.equal(sessions.length, 1)
  const s = sessions[0]
  assert.equal(s.format, 'officeace')
  assert.equal(s.sessionId, THREAD)
  assert.equal(s.title, '面板标题')
  assert.equal(s.cwd, CWD)
  assert.equal(s.project, 'demo')
  assert.equal(s.createdAt, T0 - 1000)
  assert.equal(s.lastActiveAt, T0 + 9000)
})

test('发现层：无 SQLite 摘要时标题回退首条提问、时间取首事件', async () => {
  const { root, host } = discoveryFixture()
  const { sessions } = await discoverSessions({ path: root, format: 'officeace', host, imports: {}, cache: new Map() })
  assert.equal(sessions.length, 1)
  const s = sessions[0]
  assert.equal(s.title, '把测试目录列一下')
  assert.equal(s.project, null)
  assert.equal(s.createdAt, T0 + 1)
})

test('发现层：readSessions 抛错 → 该目标记 warning 且降级列出会话（不吞成空）', async () => {
  const { root, host } = discoveryFixture({
    dbSessions: () => { throw Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY' }) },
  })
  const { sessions, warnings } = await discoverSessions({ path: root, format: 'officeace', host, imports: {}, cache: new Map() })
  assert.equal(sessions.length, 1, '库打不开不吞会话')
  assert.equal(sessions[0].title, '把测试目录列一下')
  assert.equal(warnings.length, 1)
  assert.match(warnings[0].error, /database is locked/)
})

test('发现层：目标自拒（非 OfficeAce 路径 / 空目录 / 无关文件）', async () => {
  const fake = { stat: async () => null, readDir: async () => null, readText: async () => null, readHead: async () => null }
  assert.deepEqual(await officeaceSource.scan(fake, hostAbs('C:/Users/u/.claude/projects'), { bm: null, emit: null }), [])
  const emptyRoot = join(hostAbs('C:/Users/tester'), 'empty-events')
  const host = memoryHost(new Map([[emptyRoot, { type: 'dir' }]]))
  assert.deepEqual(await officeaceSource.scan(host, emptyRoot, { bm: null, emit: null }), [])
})

test('发现层：matchFile 认事件分片与 thread.json，不认无关 json', () => {
  const lower = (hostAbs('C:/data/conversation-events') + '/' + DIRHASH + '/1-132.json').toLowerCase()
  assert.equal(officeaceSource.matchFile(lower, '1-132.json'), true)
  const t = (hostAbs('C:/data/conversation-events') + '/' + DIRHASH + '/thread.json').toLowerCase()
  assert.equal(officeaceSource.matchFile(t, 'thread.json'), true)
  assert.equal(officeaceSource.matchFile('c:/x/other/1-132.json', '1-132.json'), false)
})

// ── 工具层集成（假宿主 + 真实临时目录）─────────────────────────────────────

function writeThreadRoot() {
  const root = join(process.env.DSH_HOME, 'oa-data')
  const dir = join(root, 'conversation-events', DIRHASH)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'thread.json'), JSON.stringify({ threadId: THREAD, epoch: 0, headV: 1, updatedAt: T0 + 50000 }), 'utf-8')
  const all = fullTurnEvents()
  // 两个分片：同一次导入要归并（模拟 coalesce 后的分段）
  writeFileSync(join(dir, '1-7.json'), events(all.slice(0, 7)), 'utf-8')
  writeFileSync(join(dir, '8-13.json'), events(all.slice(7)), 'utf-8')
  const dbPath = join(root, 'storage.sqlite')
  writeSqliteFixture(dbPath, {
    create: ['CREATE TABLE oc_kv_hash (key TEXT, field TEXT, value TEXT)'],
    rows: {
      oc_kv_hash: [
        { key: 'office-claw:thread:' + THREAD, field: 'id', value: THREAD },
        { key: 'office-claw:thread:' + THREAD, field: 'title', value: '集成标题' },
        { key: 'office-claw:thread:' + THREAD, field: 'projectPath', value: CWD },
        { key: 'office-claw:thread:' + THREAD, field: 'createdAt', value: String(T0) },
        { key: 'office-claw:thread:' + THREAD, field: 'lastActiveAt', value: String(T0 + 9000) },
        { key: 'office-claw:thread:' + THREAD, field: 'preferredModel', value: 'deepseek-test' },
      ],
    },
  })
  return { root, dir, dbPath }
}

test('import_chat officeace：目录线程导入（标题/cwd 来自 SQLite）+ 幂等重导', async () => {
  const { dir } = writeThreadRoot()
  const { ctx, persistence } = makeCtx(null, { real: true })
  apply(ctx)
  const tool = chatDef(ctx, 'officeace')
  const result = await tool.execute({ path: dir })
  assert.equal(result.status, 'imported')
  assert.equal(result.turns, 1)
  assert.equal(result.toolCalls, 2)
  assert.equal(result.alreadyImported, false)
  assert.equal(result.skipped, 0)

  // 落盘会话：id 派生自 threadId，事件里钉了 SQLite 的线程标题与 cwd
  const stored = persistence.sessions.get(result.sessionId)
  assert.ok(stored, '会话已落假宿主')
  assert.equal(result.sessionId, 'import-' + THREAD)
  assert.equal(stored.meta.cwd, CWD)
  const titled = stored.events.find((e) => e.type === 'session/title')
  assert.ok(titled, 'session/title 已钉（标题来自 storage.sqlite 线程行）')

  // 重导：源未变 → already-imported 短路径
  const again = await tool.execute({ path: dir })
  assert.equal(again.alreadyImported, true)
  assert.equal(again.status, 'already-imported')
})

test('import_chat officeace：数据根目录批量（递归收集线程目录）', async () => {
  const { root } = writeThreadRoot()
  const { ctx } = makeCtx(null, { real: true })
  apply(ctx)
  const tool = chatDef(ctx, 'officeace')
  const out = await tool.execute({ path: root })
  assert.equal(out.mode, 'batch')
  assert.equal(out.total, 1)
  assert.equal(out.imported, 1)
})

test('预览 officeace：零副作用带出回合与工具计数', async () => {
  const { dir } = writeThreadRoot()
  const { ctx, persistence } = makeCtx(null, { real: true })
  apply(ctx)
  const preview = await previewOfficeaceFile(ctx, await ctx.fs.resolve(dir), {})
  assert.equal(preview.turns, 1, '预览字段：' + JSON.stringify(Object.keys(preview)))
  assert.equal(preview.toolCalls, 2)
  assert.equal(preview.messages >= 5, true, '消息计数含提问/回复/工具结果：' + preview.messages)
  assert.equal(persistence.sessions.size, 0, '预览不建会话')
})

test('officeace 单分片文件直传：解析该线程（导入编排归一到目录）', async () => {
  const { dir } = writeThreadRoot()
  const shard = join(dir, '1-7.json')
  const { ctx } = makeCtx(null, { real: true })
  apply(ctx)
  const tool = chatDef(ctx, 'officeace')
  const result = await tool.execute({ path: shard })
  // 只给分片 1-7 时线程仍然成会话（提问 + 工具批次）；结果按目录幂等
  assert.ok(['imported', 'already-imported'].includes(result.status), result.status)
})

test('local-jsonl 兜底：officeace 路径按 path-hint 命中；parseFormat 可强制', () => {
  const raw = events(fullTurnEvents())
  const hinted = convertLocalJsonl(raw, { sourcePath: 'C:/data/conversation-events/' + DIRHASH + '/1-132.json' })
  assert.equal(hinted.detectedFormat, 'officeace')
  assert.equal(hinted.detectedBy, 'path-hint')
  const forced = convertLocalJsonl(raw, { sourcePath: 'C:/downloads/random.json', format: 'officeace' })
  assert.equal(forced.detectedFormat, 'officeace')
  assert.equal(forced.detectedBy, 'override')
})

// ── 描述符接线 ─────────────────────────────────────────────────────────────

test('officeaceSource：描述符字段齐全（format / roots / scan / sessionsFromHost / matchFile）', () => {
  assert.equal(officeaceSource.format, 'officeace')
  assert.equal(officeaceSource.sessionsFromHost, true)
  assert.equal(typeof officeaceSource.roots, 'function')
  assert.equal(typeof officeaceSource.scan, 'function')
  assert.equal(typeof officeaceSource.matchFile, 'function')
})

test('import_chat officeace：未知事件 / 孤儿结果计数抵达工具结果（失败大声）', async () => {
  const root = join(process.env.DSH_HOME, 'oa-diag')
  const dir = join(root, 'conversation-events', 'd'.repeat(64))
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'thread.json'), JSON.stringify({ threadId: THREAD, headV: 1, epoch: 0 }), 'utf-8')
  writeFileSync(join(dir, '1-7.json'), events([
    ev(1, 'turn.started', { invocationId: 'inv-1', userMessageId: 'msg-1', content: '诊断测试' }),
    ev(2, 'future.kind', { x: 1 }),
    ev(3, 'agent.message', { type: 'future_type', agentId: 'office' }),
    toolResult(4, 'call_orphan', 'bash', '孤儿输出'),
    textDelta(5, '正文照常导出'),
    done(6),
    ev(7, 'turn.finished', { status: 'completed' }),
  ]), 'utf-8')
  const { ctx } = makeCtx(null, { real: true })
  apply(ctx)
  const tool = chatDef(ctx, 'officeace')
  const out = await tool.execute({ path: dir })
  assert.equal(out.status, 'imported')
  assert.equal(out.unknownEvents, 2, '未知 kind + 未知 payload.type 上报')
  assert.equal(out.orphanResults, 1, '孤儿 tool_result 上报')
})

test('损坏的 officeace 目录不影响批量其它会话（坏会话隔离）', async () => {
  const root = join(process.env.DSH_HOME, 'oa-mixed')
  const goodDir = join(root, 'conversation-events', 'b'.repeat(64))
  const badDir = join(root, 'conversation-events', 'c'.repeat(64))
  mkdirSync(goodDir, { recursive: true })
  mkdirSync(badDir, { recursive: true })
  writeFileSync(join(goodDir, 'thread.json'), JSON.stringify({ threadId: THREAD, headV: 1, epoch: 0 }), 'utf-8')
  writeFileSync(join(goodDir, '1-13.json'), events(fullTurnEvents()), 'utf-8')
  writeFileSync(join(badDir, 'thread.json'), JSON.stringify({ threadId: 'thread_broken', headV: 1, epoch: 0 }), 'utf-8')
  writeFileSync(join(badDir, '1-2.json'), events([
    ev(1, 'agent.message', { type: 'system_info', content: JSON.stringify({ type: 'invocation_created', invocationId: 'i' }) }),
  ]), 'utf-8')
  const { ctx } = makeCtx(null, { real: true })
  apply(ctx)
  const tool = chatDef(ctx, 'officeace')
  const out = await tool.execute({ path: root })
  assert.equal(out.total, 2)
  assert.equal(out.imported, 1)
  assert.equal(out.skipped, 1)
  const skipped = out.results.find((r) => r.status === 'skipped')
  assert.ok(skipped.skipReason || skipped.reason, '坏会话点名跳过原因：' + JSON.stringify(skipped))
  assert.match(String(skipped.skipReason || skipped.reason), /no OfficeAce conversation content/)
})

beforeEach(() => {
  process.env.DSH_HOME = freshDshHome('dsh-home-')
  clearScanCache()
})

// 真宿主（Cordis 代理）的 ctx 只对 inject 过的服务放行属性读取，读未声明属性直接抛
// `cannot get property "<prop>" without inject`（见 @deepseek-ai/cordis/lib/index.js:675）。
// 假宿主 makeCtx 是普通对象，读不到只返回 undefined，所以「探测 ctx.stat」这种写法在
// 假宿主下一直绿、真宿主下目录导入必挂（只有分片文件分支不走 dirSingle 才侥幸成功）。
// 用 Proxy 钉住这条宿主差异：只放行 fs / tools / sessionPersistence / get / inject / on / effect，
// 其余属性读取抛错，与真宿主同形。
function cordisLikeCtx(baseCtx) {
  const allowed = new Set(['fs', 'tools', 'sessionPersistence', 'get', 'inject', 'on', 'effect'])
  return new Proxy(baseCtx, {
    get(target, prop, receiver) {
      if (!allowed.has(prop)) throw new Error(`cannot get property "${String(prop)}" without inject`)
      return Reflect.get(target, prop, receiver)
    },
    has(target, prop) {
      return allowed.has(prop) && Reflect.has(target, prop)
    },
  })
}

test('officeaceIsSessionDir / 目录导入：Cordis 代理 ctx（未 inject 属性即抛）下识别线程目录', async () => {
  const root = join(process.env.DSH_HOME, 'oa-cordis')
  const dir = join(root, 'conversation-events', 'e'.repeat(64))
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'thread.json'), JSON.stringify({ threadId: THREAD, headV: 1, epoch: 0 }), 'utf-8')
  writeFileSync(join(dir, '1-13.json'), events(fullTurnEvents()), 'utf-8')
  const { ctx } = makeCtx(null, { real: true })
  apply(ctx)
  const proxyCtx = cordisLikeCtx(ctx)
  assert.equal(await officeaceIsSessionDir(proxyCtx, dir), true)
  assert.equal(await officeaceIsSessionDir(proxyCtx, root), false)
  const tool = chatDef(proxyCtx, 'officeace')
  const single = await tool.execute({ path: dir })
  assert.equal(single.status, 'imported', 'Cordis 代理下线程目录导入成功：' + JSON.stringify(single))
  // 另起宿主避免registry 已导入短路径干扰批量计数
  const { ctx: ctx2 } = makeCtx(null, { real: true })
  apply(ctx2)
  const tool2 = chatDef(cordisLikeCtx(ctx2), 'officeace')
  const batch = await tool2.execute({ path: root })
  assert.equal(batch.total, 1, 'Cordis 代理下数据根目录批量发现 1 个线程')
  assert.equal(batch.imported, 1, 'Cordis 代理下批量成功导入 1 个线程：' + JSON.stringify(batch))
  const batch2 = await tool2.execute({ path: join(root, 'conversation-events') })
  assert.equal(batch2.alreadyImported, 1, 'Cordis 代理下 conversation-events 目录亦可达（幂等命中）')
  const preview = await tool.execute({ path: dir, preview: true })
  assert.equal(preview.mode, 'single', 'Cordis 代理下线程目录预览走单会话分支')
  assert.equal(preview.preview, true)
  assert.ok(preview.turns >= 1 && preview.messages >= 1 && preview.skipped === 0,
    'Cordis 代理下目录预览产出轮次与消息：' + JSON.stringify(preview))
  const previewBatch = await tool2.execute({ path: root, preview: true })
  assert.equal(previewBatch.total, 1, 'Cordis 代理下数据根批量预览识别 1 个线程')
  assert.notEqual(previewBatch.results[0].status, 'failed',
    'Cordis 代理下批量预览无失败条目：' + JSON.stringify(previewBatch.results[0]))
  assert.ok(previewBatch.results[0].turns >= 1, 'Cordis 代理下批量预览产出轮次')
})
