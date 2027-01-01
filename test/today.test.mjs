// test/today.test.mjs — Today（Today CN 桌面版）转换器：IndexedDB 缓存形状 → DSH 会话
//
// fixtures 全部合成（结构特征取自真实样本的字段形状，零真实正文）。覆盖：
//   • parts 抽取（text / turn+toolCalls / file / system_event / UI 装饰 / 未知类型计数）；
//   • 回合归属（user 开轮、assistant 并入当前轮、孤儿 assistant 兜底、system 角色并入）；
//   • 排序口径（segmentOrder 优先、缺失回退 createdAt+id、重复 order 计数）；
//   • 反面契约（源侧无标题/无工具参数结果/附件字节在服务端 → 计数上报、不伪造）；
//   • 畸形输入（null part、缺 id 的工具调用、空 parts、非对象值）计数不静默；
//   • 事件纪律（validateSessionEvents 全绿，工具调用同 step 闭合）。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { validateSessionEvents } from '../lib/convert/core.mjs'
import { decodeIdbValue, deserializeV8 } from '../lib/sources/chromium-indexeddb.mjs'
import { ssv, v8Value } from './_support/leveldb-fixture.mjs'
import {
  buildTodayTurns,
  convertTodayDb,
  convertTodaySession,
  createTodayStats,
  extractTodaySessions,
  firstTodayUserPrompt,
  looksLikeTodayMessage,
  readTodayParts,
} from '../lib/convert/today.mjs'

// ── 合成夹具：一条 canonicalMessages 形状的消息 ────────────────────────────────
const T0 = Date.parse('2026-12-01T10:00:00.000Z')

function textMessage(role, text, extra = {}) {
  return {
    id: extra.id || 'msg_aw_' + role + (extra.order ?? 0),
    conversationId: extra.conversationId || 'conv-synth-1',
    threadId: extra.threadId || 'thread-synth-1',
    cursor: 'cur-' + (extra.order ?? 0),
    role,
    state: extra.state || 'completed',
    isFinal: true,
    originClientMessageId: 'tc:task:' + (extra.order ?? 0),
    createdAt: new Date(T0 + (extra.order ?? 0) * 1000).toISOString(),
    updatedAt: new Date(T0 + (extra.order ?? 0) * 1000).toISOString(),
    scopeKey: 'https://api.example.test|user-synth',
    segmentId: extra.segmentId || 'seg-1',
    segmentOrder: extra.order,
    body: {
      parts: (Array.isArray(text) ? text : [{ messageType: 'text', content: { text } }]),
    },
  }
}

// ── readTodayParts ─────────────────────────────────────────────────────────────

test('readTodayParts：text / turn / file / system_event / UI 装饰各归其位', () => {
  const stats = createTodayStats()
  const message = {
    role: 'assistant',
    conversationId: 'c1',
    body: {
      parts: [
        { messageType: 'text', content: { text: '正文一' } },
        {
          messageType: 'turn',
          content: {
            text: ['检索了 3 个网页'],
            toolCalls: [
              { toolCallId: 'call_1', toolName: 'WebSearch', status: 'completed' },
              { toolCallId: 'call_2', toolName: 'WebFetch', status: 'error' },
            ],
          },
        },
        { messageType: 'file', content: { id: 'nd_1', filename: 'report.md', mimeType: 'text/markdown', size: 1234 } },
        { messageType: 'linkPreview', content: { url: 'https://example.test' } },
        { messageType: 'reaction', content: { reactionKey: 'thumbs_up' } },
      ],
    },
  }
  const got = readTodayParts(message, stats)
  assert.deepEqual(got.texts, ['正文一', '检索了 3 个网页'])
  assert.equal(got.toolCalls.length, 2)
  assert.deepEqual(got.files, ['report.md'])
  assert.equal(stats.uiParts, 2, 'linkPreview + reaction 都算 UI 装饰')
  assert.equal(stats.fileParts, 1)
  assert.equal(stats.droppedAttachments, 1, '附件字节在服务端 → 计数上报')
  assert.equal(stats.unknownParts, 0)
})

test('readTodayParts：畸形与缺字段都要计数', () => {
  const stats = createTodayStats()
  const message = {
    role: 'assistant',
    conversationId: 'c1',
    body: {
      parts: [
        null,
        'not-an-object',
        { messageType: 'text', content: { text: '' } },
        { messageType: 'text' },
        { messageType: 'turn', content: { toolCalls: [{ toolName: 'X' }, null, { toolCallId: 'ok1' }] } },
        { messageType: 'brand_new_widget', content: { text: 'x' } },
        { messageType: 'system_event', content: { eventType: 'system.notice', data: {} } },
      ],
    },
  }
  const got = readTodayParts(message, stats)
  assert.deepEqual(got.texts, [], '没有一块能提出正文')
  assert.deepEqual(got.toolCalls, [{ toolCallId: 'ok1' }], '缺 toolCallId 的调用无法配对，丢弃但计数')
  assert.equal(stats.skippedParts, 2, 'null + 字符串 part')
  assert.equal(stats.missingToolIds, 2, '{toolName} 与 null 两项')
  assert.ok(stats.emptyTextParts >= 3, '空串 text 块 / 缺 content / 无 data.text 的 system_event 都计空块')
  assert.equal(stats.unknownParts, 1)
  assert.deepEqual(stats.unknownMessageTypes, { brand_new_widget: 1 }, '未知类型按名字可诊断')
})

// ── buildTodayTurns：回合归属与工具合成 ────────────────────────────────────────

test('buildTodayTurns：user 开轮、assistant 并入；工具调用带合成结果且同 step 闭合', () => {
  const stats = createTodayStats()
  const turns = buildTodayTurns([
    textMessage('user', '问题一', { order: 0 }),
    textMessage('assistant', '回答一', { order: 1 }),
    textMessage('assistant', [
      { messageType: 'turn', content: { text: ['我先查一下'], toolCalls: [{ toolCallId: 'c1', toolName: 'WebSearch', status: 'error' }] } },
    ], { order: 2 }),
  ], stats)
  assert.equal(turns.length, 1, '同轮内的多条 assistant 不再另开轮')
  assert.equal(turns[0].prompt, '问题一')
  assert.equal(turns[0].steps.length, 2, '回答一 + turn 回合各一个 step')
  const step = turns[0].steps[1]
  assert.equal(step.toolCalls.length, 1)
  assert.equal(step.toolCalls[0].arguments, '{}', '源不缓存参数 → 空对象是唯一不伪造的取值')
  assert.equal(step.toolResults.length, 1, '宿主不变量：每个调用恰好一条结果')
  assert.equal(step.toolResults[0].isError, true, 'status=error → isError')
  assert.match(step.content[0].text, /我先查一下/)
  assert.equal(stats.missingToolInputs, 1)
  assert.equal(stats.missingToolOutputs, 1)
  assert.equal(stats.synthesizedToolResults, 1)
})

test('buildTodayTurns：孤儿 assistant（没有提问在前）用空 prompt 轮承载，不静默丢弃', () => {
  const stats = createTodayStats()
  const turns = buildTodayTurns([
    textMessage('assistant', '主动推送的内容', { order: 3, id: 'msg_aw_proactive' }),
    textMessage('user', '随后有人提问', { order: 4, id: 'msg_aw_u2' }),
  ], stats)
  assert.equal(turns.length, 2)
  assert.equal(turns[0].prompt, '')
  assert.equal(turns[0].steps[0].content[0].text, '主动推送的内容')
  assert.equal(turns[1].prompt, '随后有人提问')
  assert.equal(stats.otherRoleMessages, 0)
})

test('buildTodayTurns：system 角色并入当前轮（计数、不丢正文）；空 assistant 消息计数', () => {
  const stats = createTodayStats()
  const turns = buildTodayTurns([
    textMessage('user', '问题', { order: 0 }),
    textMessage('system', [{ messageType: 'system_event', content: { eventType: 'system.notice', data: { text: '套餐用量已耗尽，模型切换' } } }], { order: 1, id: 'msg_sys1' }),
    textMessage('assistant', [{ messageType: 'reaction', content: { reactionKey: 'x' } }], { order: 2, id: 'msg_empty' }),
  ], stats)
  assert.equal(turns.length, 1)
  assert.equal(turns[0].steps.length, 1, '空正文的 assistant 不开 step')
  assert.match(turns[0].steps[0].content[0].text, /套餐用量已耗尽/)
  assert.equal(stats.otherRoleMessages, 1)
  assert.equal(stats.emptyAssistantMessages, 1)
  assert.equal(stats.systemEventParts, 1)
})

// ── extractTodaySessions：分组、排序、分段元数据 ───────────────────────────────

test('extractTodaySessions：按 conversationId 分组、segmentOrder 排序、时间字段齐全', () => {
  const db = {
    records: [
      { key: ['scope', 'convA', 'm2'], value: textMessage('assistant', '答A', { conversationId: 'convA', order: 1, id: 'm2' }) },
      { key: ['scope', 'convA', 'm1'], value: textMessage('user', '问A', { conversationId: 'convA', order: 0, id: 'm1' }) },
      { key: ['scope', 'convB', 'm1'], value: textMessage('user', '问B', { conversationId: 'convB', order: 0, id: 'm1' }) },
      { key: ['scope', 'other', 'x'], value: { schema: 'whatever' } },
    ],
  }
  const { sessions, stats } = extractTodaySessions(db)
  assert.equal(sessions.length, 2)
  assert.equal(sessions[0].conversationId, 'convA', 'updatedAt 更新（T0+1s）的会话排前')
  assert.equal(sessions[0].turns[0].prompt, '问A', '顺序按 segmentOrder，不是记录顺序')
  assert.equal(stats.rawRecords, 4)
  assert.equal(stats.shapeRejected, 1, '不像消息也不像分段的记录计数（不静默）')
  assert.equal(stats.titlesMissingFromSource, 2, '源侧没有本地标题字段')
})

test('extractTodaySessions：segmentOrder 缺失时按 createdAt+id 兜底；重复 order 计数', () => {
  const noOrder = [
    textMessage('user', '第二问', { order: undefined, id: 'msg_aw_z', conversationId: 'convN' }),
    textMessage('user', '第一问', { order: undefined, id: 'msg_aw_a', conversationId: 'convN' }),
  ]
  noOrder[0].createdAt = new Date(T0 + 60000).toISOString()
  const dup = [
    textMessage('user', '重复一', { order: 5, id: 'msg_aw_d1', conversationId: 'convD' }),
    textMessage('assistant', '重复二', { order: 5, id: 'msg_aw_d2', conversationId: 'convD' }),
  ]
  const { sessions, stats } = extractTodaySessions({ records: [
    ...noOrder.map((value) => ({ key: ['s', 'convN', value.id], value })),
    ...dup.map((value) => ({ key: ['s', 'convD', value.id], value })),
  ] })
  const convN = sessions.find((s) => s.conversationId === 'convN')
  assert.equal(convN.turns[0].prompt, '第一问', '同缺 order 时按时间排序')
  assert.equal(stats.duplicateOrder, 1)
  const convD = sessions.find((s) => s.conversationId === 'convD')
  assert.equal(convD.turns.length, 1, '重复 order 不拆轮：user 开轮、assistant 并入')
})

test('extractTodaySessions：messageSegments 的 hasMoreOlder 计入 olderUncachedSegments', () => {
  const records = [
    { key: ['s', 'convA', 'm1'], value: textMessage('user', '问', { order: 0, id: 'm1', conversationId: 'convA' }) },
    {
      key: ['s', 'convA', 'seg1'],
      value: {
        scopeKey: 'https://api.example.test|user-synth',
        conversationId: 'convA',
        id: 'seg-1',
        oldestOrder: 0,
        newestOrder: 9,
        hasMoreOlder: true,
        hasMoreNewer: false,
        createdAt: '2026-12-01T09:00:00.000Z',
        updatedAt: '2026-12-01T10:00:00.000Z',
      },
    },
  ]
  const { sessions, stats } = extractTodaySessions({ records })
  assert.equal(sessions[0].olderUncached, 1)
  assert.equal(sessions[0].cachedSegments, 1)
  assert.equal(stats.olderUncachedSegments, 1)
})

test('extractTodaySessions：空 parts / 无可读内容的会话不进结果并计数', () => {
  const records = [
    { key: ['s', 'convE', 'm1'], value: { id: 'm1', conversationId: 'convE', role: 'assistant', body: { parts: [] } } },
    { key: ['s', 'convU', 'm1'], value: { id: 'm1', conversationId: 'convU', role: 'unknown_role', body: { parts: [] } } },
  ]
  const { sessions, stats } = extractTodaySessions({ records })
  assert.equal(sessions.length, 0)
  assert.equal(stats.skippedRecords, 2, '两条都是空 parts 的消息记录')
  assert.equal(stats.emptyConversations, 2, '各自成会话但无轮次 → 隔离，不转成空壳')
})

// ── convertTodaySession：落成 DSH 会话 + 事件纪律 ──────────────────────────────

test('convertTodaySession：一问一答+工具轮 → 事件全过校验，计数透出', () => {
  const { sessions } = extractTodaySessions({ records: [
    { key: ['s', 'convA', 'u1'], value: textMessage('user', '帮我查一下天气', { order: 0, id: 'u1', conversationId: 'convA' }) },
    {
      key: ['s', 'convA', 'a1'],
      value: textMessage('assistant', [
        { messageType: 'turn', content: { text: ['正在检索'], toolCalls: [{ toolCallId: 'call_w1', toolName: 'WebSearch', status: 'completed' }] } },
        { messageType: 'text', content: { text: '晴天' } },
      ], { order: 1, id: 'a1', conversationId: 'convA' }),
    },
    {
      key: ['s', 'convA', 'a2'],
      value: textMessage('assistant', [{ messageType: 'file', content: { id: 'nd_f1', filename: '天气报告.md', size: 10 } }], { order: 2, id: 'a2', conversationId: 'convA' }),
    },
  ] })
  const converted = convertTodaySession(sessions[0])
  assert.equal(converted.meta.id, 'import-convA')
  assert.equal(converted.meta.sourceId, 'convA')
  assert.equal(converted.title, '帮我查一下天气', '源侧无标题 → 首问兜底')
  assert.equal(converted.messages, 4, 'user + assistant×2 + 工具结果')
  assert.equal(converted.toolCalls, 1)
  assert.equal(converted.missingToolInputs, 1)
  assert.equal(converted.missingToolOutputs, 1)
  assert.equal(converted.droppedAttachments, 1)
  const check = validateSessionEvents(converted.events)
  assert.equal(check.ok, true, JSON.stringify(check.problems))
})

test('convertTodaySession：畸形输入按 skipResult 隔离（坏会话不拖垮整库）', () => {
  const badShape = convertTodaySession({ id: 'x' })
  assert.equal(badShape.meta, null)
  assert.match(badShape.skipReason, /not a Today session/)
  const noId = convertTodaySession({ id: '', turns: [{ prompt: 'a', steps: [] }], messages: [] })
  assert.equal(noId.meta, null)
  assert.match(noId.skipReason, /without conversation id/)
  const empty = convertTodaySession({ id: 'c', turns: [], messages: [] })
  assert.equal(empty.meta, null)
  assert.match(empty.skipReason, /no readable content/)
})

test('convertTodayDb：端到端（含坏记录混入），items 只含有正文的会话', () => {
  const db = { records: [
    { key: ['s', 'convA', 'u1'], value: textMessage('user', '问题', { conversationId: 'convA', order: 0, id: 'u1' }) },
    { key: ['s', 'convA', 'a1'], value: textMessage('assistant', '回答', { conversationId: 'convA', order: 1, id: 'a1' }) },
    { key: ['s', 'convBad', 'x'], value: 42 },
    { key: ['s', 'convE', 'e1'], value: { id: 'e1', conversationId: 'convE', role: 'assistant', body: { parts: [{ messageType: 'reaction', content: {} }] } } },
  ] }
  const { sessions, items, stats } = convertTodayDb(db)
  assert.equal(sessions.length, 1)
  assert.equal(items.length, 1)
  assert.equal(items[0].converted.meta.id, 'import-convA')
  assert.equal(stats.shapeRejected, 1, '数字值不像消息也不像分段')
  assert.equal(stats.emptyConversations, 1, '只有 reaction 的会话被隔离')
})

// ── looksLikeTodayMessage / firstTodayUserPrompt 边界 ──────────────────────────

test('looksLikeTodayMessage：认形状，不认对象存储号', () => {
  assert.equal(looksLikeTodayMessage(textMessage('user', 'x')), true)
  assert.equal(looksLikeTodayMessage({ conversationId: 'c', role: 'user', body: { parts: {} } }), false, 'parts 必须是数组')
  assert.equal(looksLikeTodayMessage({ role: 'user', body: { parts: [] } }), false, '缺 conversationId')
  assert.equal(looksLikeTodayMessage(null), false)
  assert.equal(looksLikeTodayMessage('str'), false)
})

test('firstTodayUserPrompt：跳过空正文的用户消息', () => {
  const messages = [
    textMessage('user', '', { order: 0, id: 'u0' }),
    textMessage('user', '真问题', { order: 1, id: 'u1' }),
  ]
  assert.equal(firstTodayUserPrompt(messages), '真问题')
  assert.equal(firstTodayUserPrompt([]), '')
})

// ── IndexedDB 共享解码层 ─────────────────────────────────────────────────────

test('decodeIdbValue：载荷尾部有 trailing 字节时不接受这次解析（不吃掉多余字节）', () => {
  const payload = v8Value({ a: 'b' })
  const exact = Buffer.from(ssv(payload))
  assert.deepEqual(decodeIdbValue(exact), { a: 'b' }, '整段消费的值照常解出')
  const padded = Buffer.concat([exact, Buffer.from([0x30])])
  assert.equal(decodeIdbValue(padded), undefined, '载荷后面还有字节 → 解不开，交调用方计入 undecodable')
})

test('deserializeV8：BigInt 位域（bitfield）跳过量越界抛错（不做 32 位截断后继续读）', () => {
  // kBigInt 0x5a + varint(bitfield = 2^33)：旧实现 `bitfield >>> 2` 先被 ToUint32 截成 0
  // → ||1 只跳 8 字节就返回 null（越界解析被当成成功）；收紧后按全值算跳过量并在越界处抛错。
  const bitfield = 2 ** 33
  const varint = []
  let n = bitfield
  do {
    let b = n % 128
    n = Math.floor(n / 128)
    if (n > 0) b |= 0x80
    varint.push(b)
  } while (n > 0)
  const buf = Buffer.from([0x5a, ...varint])
  assert.throws(() => deserializeV8(buf, 0), /BigInt 越界/)
})
