// joyclaw.test.mjs — JoyClaw 源的转换 / 发现 / 工具层集成测试（全部合成，零真实会话正文）
//
// 结构特征来自对 JoyClaw 0.2.1 安装与本机实跑取证：内置 openclaw 2026.4.15 把会话持久化
// 交给 @mariozechner/pi-coding-agent@0.66.1 的 SessionManager（OPENCLAW_STATE_DIR 指到
// %APPDATA%/JoyClaw/state），因此转录是 **pi 家族 v3** 形态——首行 session 头带
// version/id/timestamp/cwd，其余 {type:"message",id,parentId,timestamp,message:{role,content}}，
// assistant 块用 toolCall（arguments 为对象），工具结果是独立 message（role:"toolResult"、
// toolCallId），另有 compaction(firstKeptEntryId)、session_info(name)、model_change(modelId)。
// 该形态由运行本机同一 SessionManager 写入临时目录后逐行取证，非猜测。
import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { validateJsonSchemaValue } from '@deepseek-ai/dsh-tools'
import { convertJoyclawJson } from '../lib/convert/joyclaw.mjs'
import { openclawDisplayNames, stripMessageIdSuffix } from '../lib/convert/openclaw.mjs'
import { convertLocalJsonl } from '../lib/convert/local-jsonl.mjs'
import { joyclawSource, openclawSource, joyclawStateDirs } from '../lib/discovery/jsonl.mjs'
import { FORMATS, defaultRoots, fileFormatsForPath, sourceOf } from '../lib/discovery/registry.mjs'
import { discoverSessions, clearScanCache } from '../lib/discovery.mjs'
import { apply } from '../lib/index.mjs'
import { assertEnvelopeHygiene } from './_support/envelope.mjs'
import { assertToolPairing, assertMessageOrderLegal, assertSeqContinuity } from './_support/session-invariants.mjs'
import { makeCtx, chatDef } from './_support/fake-host.mjs'
import { memoryHost, withDirs, j } from './_support/discovery-host.mjs'
import { join } from 'node:path'
import { joinForPlatform } from '../lib/convert/util.mjs'
import { hostAbs } from './_support/host-path.mjs'
import { freshDshHome } from './_support/tmp-db.mjs'

beforeEach(() => {
  process.env.DSH_HOME = freshDshHome('dsh-home-')
  clearScanCache()
})

const BSL = String.fromCharCode(92)
const ROOT = hostAbs('C:/Users/u/AppData/Roaming/JoyClaw/state/agents')
const SEP = ROOT.includes(BSL) ? BSL : '/'
const SESS_DIR = ROOT + SEP + 'main' + SEP + 'sessions'
const CWD = hostAbs('C:/Users/u/proj')
const SID = 'sess-joy-0001'
const TS = (n) => '2026-12-01T10:0' + n + ':00.000Z'

// pi-family v3 条目构造器（键与形状抄自本机 SessionManager 实跑输出，正文全合成）。
const H = (id = SID, cwd = CWD, extra = {}) =>
  j({ type: 'session', version: 3, id, timestamp: TS(0), cwd, ...extra })
const U = (id, parent, content) =>
  j({ type: 'message', id, parentId: parent, timestamp: TS(1), message: { role: 'user', content } })
const A = (id, parent, content, extra = {}) =>
  j({ type: 'message', id, parentId: parent, timestamp: TS(2), message: { role: 'assistant', content, ...extra } })
const R = (id, parent, toolCallId, content, isError = false) =>
  j({ type: 'message', id, parentId: parent, timestamp: TS(3), message: { role: 'toolResult', toolCallId, toolName: 'read_file', content, isError } })
const INFO = (id, parent, name) => j({ type: 'session_info', id, parentId: parent, timestamp: TS(4), name })
const MC = (id, parent, modelId) => j({ type: 'model_change', id, parentId: parent, timestamp: TS(4), provider: 'p', modelId })

// 简单问答：session 头 + user（根）+ assistant + session_info（pi 家族的标题载体）
const SIMPLE = [H(), U('u1', null, '请检查构建\n[message_id: msg_1]'), A('a1', 'u1', [{ type: 'text', text: '构建通过。' }], { model: 'gpt-x' }), INFO('info1', 'a1', '内置会话名')].join('\n') + '\n'

test('convertJoyclawJson: pi 形态基本问答——provider 身份、cwd、标题、model、事件卫生', () => {
  const out = convertJoyclawJson(SIMPLE, { sourcePath: SESS_DIR + SEP + SID + '.jsonl' })
  assert.equal(out.meta.id, 'import-' + SID)
  assert.equal(out.meta.sourceId, SID)
  assert.equal(out.meta.cwd, CWD)
  assert.equal(out.title, '内置会话名', 'session_info.name 是 pi 家族的标题载体（无索引时的来源）')
  assert.equal(out.skipped, 0)
  const a = out.events.find((e) => e.type === 'assistant/message' && e.data?.message?.source?.provider)
  assert.equal(a.data.message.source.provider, 'joyclaw')
  assert.equal(a.data.message.source.model, 'gpt-x', '会话级 model 取 message.model')
  assert.equal(a.data.message.content[0].text, '构建通过。')
  assertEnvelopeHygiene(out.events)
  assertToolPairing(out.events)
  assertMessageOrderLegal(out.events)
  assertSeqContinuity(out.events)
})

test('convertJoyclawJson: toolCall(arguments 对象)+toolResult 配对、thinking→reasoning、孤儿计数', () => {
  const raw = [
    H('sess-joy-0002'),
    U('u1', null, '读两个文件'),
    A('a1', 'u1', [
      { type: 'thinking', thinking: '先读文件' },
      { type: 'toolCall', id: 'call_1', name: 'read_file', arguments: { path: 'a.txt' } },
      { type: 'toolCall', id: 'call_2', name: 'read_file', arguments: { path: 'b.txt' } },
    ]),
    R('r1', 'a1', 'call_1', [{ type: 'text', text: 'a 内容' }], false),
    R('r2', 'r1', 'call_2', [{ type: 'text', text: 'b 内容' }], true),
    R('r3', 'r2', 'no-such', [{ type: 'text', text: '孤立' }], false),
  ].join('\n') + '\n'
  const out = convertJoyclawJson(raw, {})

  assert.equal(out.droppedToolResults, 1, '找不到声明调用的孤儿结果计数上报')
  const calls = out.events.filter((e) => e.type === 'tool/call')
  assert.deepEqual(calls.map((e) => e.data.callId), ['call_1', 'call_2'])
  assert.deepEqual(calls.map((e) => e.data.arguments), ['{"path":"a.txt"}', '{"path":"b.txt"}'], 'arguments 对象序列化为 JSON 字符串')
  const results = out.events.filter((e) => e.type === 'tool/result')
  assert.equal(results.length, 2)
  const byCall = new Map(results.map((r) => [r.data.message.content[0].toolCallId, r.data.message.content[0]]))
  assert.notEqual(byCall.get('call_1').isError, true, '成功结果不带 isError 标记')
  assert.equal(byCall.get('call_2').isError, true, 'isError 透传')
  assert.ok(out.events.some((e) => e.type === 'assistant/message'
    && e.data?.message?.content?.some((c) => c.type === 'reasoning')), 'thinking → reasoning 块')
  assertToolPairing(out.events)
  assertMessageOrderLegal(out.events)
  assertSeqContinuity(out.events)
  assertEnvelopeHygiene(out.events)
})

test('convertJoyclawJson: 树结构——只重建活动分支、session_info 标题、model_change 模型', () => {
  // 活动路径 u1 → a1 → info → mc → u2 → a2；旁支 side 挂在 u1 下但非叶（被丢弃）
  const raw = [
    H('sess-joy-0003'),
    U('u1', null, '第一问'),
    A('a1', 'u1', [{ type: 'text', text: '主干回答' }]),
    A('side', 'u1', [{ type: 'text', text: '旁支不应出现' }]),
    INFO('info1', 'a1', '权威会话名'),
    MC('mc1', 'info1', 'model-z'),
    U('u2', 'mc1', '第二问'),
    A('a2', 'u2', [{ type: 'text', text: '压缩点前主干' }]),
  ].join('\n') + '\n'
  const out = convertJoyclawJson(raw, {})
  const texts = out.events.filter((e) => e.type === 'assistant/message')
    .flatMap((e) => (e.data?.message?.content || []).map((c) => c.text).filter(Boolean))
  assert.ok(!texts.some((t) => t.includes('旁支')), '非活动分支条目不进入对话')
  assert.ok(texts.some((t) => t.includes('主干回答')))
  assert.equal(out.title, '权威会话名', 'session_info.name → 标题')
  const a = out.events.find((e) => e.type === 'assistant/message' && e.data?.message?.source?.provider === 'joyclaw')
  assert.equal(a.data.message.source.model, 'model-z', 'model_change.modelId 覆盖会话模型')
  assertToolPairing(out.events)
  assertMessageOrderLegal(out.events)
})

test('convertJoyclawJson: compaction → 原生检查点；fullHistory 保留全量', () => {
  const comp = j({
    type: 'compaction', id: 'c1', parentId: 'a1', timestamp: TS(4),
    summary: '前文已压缩：处理了构建问题。', firstKeptEntryId: 'u2', tokensBefore: 9000,
  })
  const raw = [
    H('sess-joy-0004'),
    U('u1', null, '早期提问'),
    A('a1', 'u1', [{ type: 'text', text: '早期回答' }]),
    comp,
    U('u2', 'c1', '压缩后提问'),
    A('a2', 'u2', [{ type: 'text', text: '压缩后回答' }]),
  ].join('\n') + '\n'

  const compacted = convertJoyclawJson(raw, {})
  assert.equal(compacted.compacted, true, '发压缩检查点')
  const check = compacted.events.find((e) => e.type === 'compaction/summary')
  assert.ok(check, 'compaction/summary 事件存在')
  assert.equal(check.data.provider, 'joyclaw')

  const full = convertJoyclawJson(raw, { fullHistory: true })
  assert.notEqual(full.compacted, true, 'fullHistory 不发检查点')
  const early = full.events.filter((e) => e.type === 'assistant/message')
    .flatMap((e) => (e.data?.message?.content || []).map((c) => c.text).filter(Boolean))
  assert.ok(early.some((t) => t.includes('早期回答')), 'fullHistory 保留压缩点之前的正文')
})

test('convertJoyclawJson: displayName 权威、无头行跳过、空输入与畸形行大声计数', () => {
  const byName = convertJoyclawJson(SIMPLE, { displayName: '  来自索引的标题  ' })
  assert.equal(byName.title, '来自索引的标题')
  assert.equal(byName.events.at(-1).type, 'session/title')

  const noHeader = convertJoyclawJson([U('u1', null, '无头')].join('\n') + '\n', { joyclawId: 'stem-id' })
  assert.equal(noHeader.turns.length, 0, '缺 session 头 → 整份跳过（不是该格式）')
  assert.match(noHeader.skipReason, /JoyClaw/)

  const malformed = convertJoyclawJson(H('sess-joy-0005') + '\n{bad json\n' + U('u1', null, 'q') + '\n' + A('a1', 'u1', 'r') + '\n', {})
  assert.equal(malformed.skipped, 1, '畸形行计入 skipped')
  assert.equal(malformed.skippedLines.length, 1)

  const empty = convertJoyclawJson('', {})
  assert.equal(empty.events.length, 0)
  const onlyHead = convertJoyclawJson(H() + '\n', {})
  assert.equal(onlyHead.events.length, 0, '只有头行、零轮次 → 无可导入事件')
  assert.equal(onlyHead.meta, null, 'pi-family 零轮次走 skipResult（无 meta）')
})

test('openclawDisplayNames: sessions.json 索引（JoyClaw 与 openclaw 共用同一索引形态）', () => {
  const map = openclawDisplayNames(j({
    [SID]: { sessionId: SID, displayName: '索引标题' },
    bad: { sessionId: 'bad', displayName: '   ' },
  }))
  assert.equal(map.get(SID), '索引标题')
  assert.equal(map.size, 1)
  assert.equal(openclawDisplayNames('{bad').size, 0)
})

test('local-jsonl 路径提示：JoyClaw 与 OpenClaw 是不同产品，按路径区分', () => {
  const jc = convertLocalJsonl(SIMPLE, { sourcePath: SESS_DIR + SEP + SID + '.jsonl' })
  assert.equal(jc.detectedFormat, 'joyclaw')
  assert.equal(jc.detectedBy, 'path-hint')
  assert.equal(jc.events.find((e) => e.type === 'assistant/message' && e.data?.message?.source?.provider)?.data?.message?.source?.provider, 'joyclaw')
  const toolRaw = [
    H('sess-joy-tool'),
    U('u1', null, '读文件'),
    A('a1', 'u1', [{ type: 'toolCall', id: 'c1', name: 'f', arguments: { x: 1 } }]),
    R('r1', 'a1', 'c1', [{ type: 'text', text: 'ok' }], false),
  ].join('\n') + '\n'
  const jcTool = convertLocalJsonl(toolRaw, { sourcePath: SESS_DIR + SEP + 'x.jsonl' })
  assert.equal(jcTool.events.filter((e) => e.type === 'tool/call').length, 1, 'joyclaw 解析出工具调用')
  assert.deepEqual(fileFormatsForPath(SESS_DIR + SEP + SID + '.jsonl'), ['joyclaw'])
  assert.deepEqual(fileFormatsForPath(hostAbs('C:/Users/u/.openclaw/agents/main/sessions/' + SID + '.jsonl')), ['openclaw'])
})

// stripMessageIdSuffix 是公共导出（openclaw 转换器、pi-family 钩子、发现层首问兜底标题都走它）。
// 只应剥离「末尾那一整行、严格完整的 gateway 元数据」，不得吞掉正文中间或尾随正文。
test('stripMessageIdSuffix：只剥末尾完整元数据行，不截断正文（对抗样本）', () => {
  const keep = [
    ['正文中间出现', 'line1\n[message_id: x]\nline2'],
    ['末尾不完整（无闭合]）', 'body\n[message_id: abc'],
    ['末尾不完整（只有前缀）', 'body\n[message_id:'],
    ['元数据行后有尾随正文', 'body\n[message_id: x]\nmore body'],
    ['元数据行后只有空白与尾随正文', 'body\n[message_id: x]  \nmore body'],
    ['无冒号后空格', 'body\n[message_id:x]'],
    ['元数据行首无换行（仅内容）', '[message_id: x]'],
    ['id 为空', 'body\n[message_id: ]'],
  ]
  for (const [label, text] of keep) {
    assert.equal(stripMessageIdSuffix(text), text, label)
  }
  const strip = [
    ['多行里仅末行是元数据（只剥那一行）', 'body\n[message_id: a]\n[message_id: b]', 'body\n[message_id: a]'],
    ['多行正文只剥最后一行', 'line1\nline2\n[message_id: x]', 'line1\nline2'],
    ['元数据行带前后空白与尾随空行', 'body  \n[message_id: x]  \n', 'body'],
    ['CRLF 行尾', 'body\r\n[message_id: x]\r\n', 'body'],
    ['仅元数据行且前有换行：剥后轮次变空', '\n[message_id: x]', ''],
    ['仅元数据行且前有 CRLF：剥后轮次变空', '\r\n[message_id: x]', ''],
    ['合法正文讨论该文本且带真实尾缀', '请在文档解释 [message_id: x] 字段\n[message_id: msg_1]', '请在文档解释 [message_id: x] 字段'],
  ]
  for (const [label, text, expected] of strip) {
    assert.equal(stripMessageIdSuffix(text), expected, label)
  }
})

test('convertJoyclawJson / 发现层：正文里的 [message_id: ...] 不被截断（对抗样本）', async () => {
  const mid = '第一行\n[message_id: x]\n尾行\n[message_id: msg_1]'
  const raw = [H(), U('u1', null, mid), A('a1', 'u1', [{ type: 'text', text: 'ok' }])].join('\n') + '\n'
  const out = convertJoyclawJson(raw, {})
  const user = out.events.find((e) => e.type === 'user/message' && e.data.source.kind === 'user')
  assert.equal(user.data.content[0].text, '第一行\n[message_id: x]\n尾行')
  const host = memoryHost(withDirs(ROOT, new Map([
    [SESS_DIR + SEP + SID + '.jsonl', { type: 'file', text: raw }],
    [SESS_DIR + SEP + 'sessions.json', { type: 'file', text: '{}' }],
  ])))
  clearScanCache()
  const found = await discoverSessions({ path: ROOT, format: 'joyclaw', host })
  assert.equal(found.sessions[0].title, '第一行 [message_id: x] 尾行', '面板回退标题同样不截断正文')

  // 末尾是不完整/无闭合元数据行时，同样不得截断正文；合规尾缀仍只剥最后一行
  const bad = '第一行\n[message_id: abc'
  const badRaw = [H(), U('u1', null, bad), A('a1', 'u1', [{ type: 'text', text: 'ok' }])].join('\n') + '\n'
  const badOut = convertJoyclawJson(badRaw, {})
  assert.equal(badOut.turns[0].prompt, bad, '不完整元数据行不截断真实正文')
  const badHost = memoryHost(withDirs(ROOT, new Map([
    [SESS_DIR + SEP + SID + '.jsonl', { type: 'file', text: badRaw }],
    [SESS_DIR + SEP + 'sessions.json', { type: 'file', text: '{}' }],
  ])))
  clearScanCache()
  assert.equal((await discoverSessions({ path: ROOT, format: 'joyclaw', host: badHost })).sessions[0].title,
    '第一行 [message_id: abc', '发现层同样不截不完整元数据行')
})

// ── 审查回归：message_id 尾缀与标题口径一致 ──────────────────────────────────

test('convertJoyclawJson: 剥离 gateway 注入的 [message_id: ...] 尾缀', () => {
  const out = convertJoyclawJson(SIMPLE, {})
  const user = out.events.find((e) => e.type === 'user/message' && e.data.source.kind === 'user')
  assert.equal(user.data.content[0].text, '请检查构建')
})

test('convertJoyclawJson: sessionIndex 命中钉索引标题；未命中不钉（交给首问回退）；未传索引保留 session_info.name', () => {
  // 有索引且按会话头 id 命中：钉索引标题，session_info.name 不再覆盖
  const hit = convertJoyclawJson(SIMPLE, { sessionIndex: new Map([[SID, '索引标题']]) })
  assert.equal(hit.title, '索引标题')
  assert.ok(hit.events.some((e) => e.type === 'session/title'), '索引标题钉在 session/title')
  // 有索引但没命中（空表）：不钉任何标题，交给 DSH 首问回退（面板同口径）
  const miss = convertJoyclawJson(SIMPLE, { sessionIndex: new Map() })
  assert.equal(miss.title, undefined, '索引未命中不把 session_info.name 钉成标题')
  assert.ok(!miss.events.some((e) => e.type === 'session/title'))
  // 未传索引（直接调用 / local-jsonl）：保留 pi 原生口径，session_info.name 作标题
  const baseline = convertJoyclawJson(SIMPLE, {})
  assert.equal(baseline.title, '内置会话名')
  assert.ok(baseline.events.some((e) => e.type === 'session/title'))
  // displayName 显式给出（无索引）仍权威
  assert.equal(convertJoyclawJson(SIMPLE, { displayName: '来自派生' }).title, '来自派生')
})

test('import_chat joyclaw：stem 与会话头 id 不同时标题按头 id 查索引，与发现层一致', async () => {
  const tree = {
    [SESS_DIR]: 'dir',
    [SESS_DIR + SEP + 'sessions.json']: j({ [SID]: { sessionId: SID, displayName: '索引标题' } }),
    [SESS_DIR + SEP + 'different-stem.jsonl']: SIMPLE,
  }
  const { ctx, persistence } = makeCtx(tree)
  apply(ctx)
  const result = await chatDef(ctx, 'joyclaw').execute({ path: SESS_DIR + SEP + 'different-stem.jsonl' })
  assert.equal(result.status, 'imported')
  const pinned = persistence.sessions.get(result.sessionId).events.find((e) => e.type === 'session/title')
  assert.match(pinned && pinned.data.title, /索引标题/)
})

test('import_chat joyclaw：索引无标题但 session_info.name 有值时与发现层口径一致（首条提问）', async () => {
  const tree = {
    [SESS_DIR]: 'dir',
    [SESS_DIR + SEP + 'sessions.json']: '{}',
    [SESS_DIR + SEP + SID + '.jsonl']: SIMPLE,
  }
  const { ctx, persistence } = makeCtx(tree)
  apply(ctx)
  const result = await chatDef(ctx, 'joyclaw').execute({ path: SESS_DIR + SEP + SID + '.jsonl' })
  assert.equal(result.status, 'imported')
  const pinned = persistence.sessions.get(result.sessionId).events.find((e) => e.type === 'session/title')
  assert.match(pinned && pinned.data.title, /请检查构建/)
  assert.doesNotMatch(pinned && pinned.data.title, /内置会话名/, '内部 session_info.name 不钉标题')
})

test('import_chat joyclaw：sessions.json 缺失时标题同口径回退首条提问（不钉 session_info.name）', async () => {
  const tree = {
    [SESS_DIR]: 'dir',
    [SESS_DIR + SEP + SID + '.jsonl']: SIMPLE,
  }
  const { ctx, persistence } = makeCtx(tree)
  apply(ctx)
  const result = await chatDef(ctx, 'joyclaw').execute({ path: SESS_DIR + SEP + SID + '.jsonl' })
  assert.equal(result.status, 'imported')
  const pinned = persistence.sessions.get(result.sessionId).events.find((e) => e.type === 'session/title')
  assert.match(pinned && pinned.data.title, /请检查构建/)
  assert.doesNotMatch(pinned && pinned.data.title, /内置会话名/)
})

// 两侧都注入 platform，验证同一套语义：Windows 默认根 = %APPDATA% 派生路径、macOS = ~/Library/...、
// Linux 无官方安装包不给默认根；不依赖 runner 的 process.platform（本机 Windows 绿、Linux CI 红的根因）。
const WIN_APPDATA = 'C:/Users/u/AppData/Roaming'
const WIN_ROOT = joinForPlatform('win32', WIN_APPDATA, 'JoyClaw', 'state', 'agents')
const WIN_HOME = 'C:/Users/u'
const MAC_HOME = '/Users/u'
const MAC_ROOT = '/Users/u/Library/Application Support/JoyClaw/state/agents'
const LINUX_HOME = '/home/u'

// 6b52355 新增的 macOS 默认根含空格目录「Application Support」：扫描器既要认出该根下的
// JoyClaw 转录，也不得与 openclaw 互相误吞；标题取 sessions.json，与导入侧同口径。
test('发现层：macOS 含空格默认根（~/Library/Application Support/JoyClaw/state/agents）可正常扫描', async () => {
  const macDir = joinForPlatform('darwin', MAC_HOME, 'Library', 'Application Support', 'JoyClaw', 'state', 'agents')
  const sessDir = joinForPlatform('darwin', macDir, 'main', 'sessions')
  const host = memoryHost(withDirs(macDir, new Map([
    [joinForPlatform('darwin', sessDir, SID + '.jsonl'), { type: 'file', text: SIMPLE }],
    [joinForPlatform('darwin', sessDir, 'sessions.json'), { type: 'file', text: j({ [SID]: { sessionId: SID, displayName: 'macOS 权威标题' } }) }],
  ])))
  const found = await discoverSessions({ path: macDir, format: 'joyclaw', host })
  assert.equal(found.sessions.length, 1, '空格目录里的 JoyClaw 转录被正常发现')
  assert.equal(found.sessions[0].title, 'macOS 权威标题')
  assert.equal(found.sessions[0].sessionId, SID)
  // 同一路径 OpenClaw 扫描器按路径签名自拒（含空格路径也做大小写/分隔符归一）
  const ocFound = await discoverSessions({ path: macDir, format: 'openclaw', host })
  assert.equal(ocFound.sessions.length, 0)
})

test('发现层：JoyClaw 官方 macOS 版（~/Library/Application Support/JoyClaw/state/agents）也在默认根内', () => {
  // 证据：JoyClaw 0.2.1 安装包自带 darwin-locale-sync / 卸载 .command（~/Library/Application Support/
  // JoyClaw/state）与 auto-updater 的 darwin 分支 —— macOS 是第一方发布平台。
  const macDirs = joyclawStateDirs(MAC_HOME, {}, 'darwin')
  assert.deepEqual(macDirs, [MAC_ROOT])
  assert.equal(joyclawStateDirs(MAC_HOME, { APPDATA: 'C:/elsewhere' }, 'darwin')[0],
    MAC_ROOT, 'darwin 不用 APPDATA')
  assert.deepEqual(joyclawStateDirs(LINUX_HOME, { XDG_CONFIG_HOME: '/cfg' }, 'linux'), [], 'Linux 无官方安装包，不给默认根')
  // Windows 行为不变；三平台都经 defaultRoots({ platform }) 走同一条注入链
  assert.equal(defaultRoots({ home: WIN_HOME, env: { APPDATA: WIN_APPDATA }, platform: 'win32' }).joyclaw, WIN_ROOT)
  assert.equal(defaultRoots({ home: MAC_HOME, env: { APPDATA: 'C:/elsewhere' }, platform: 'darwin' }).joyclaw, MAC_ROOT)
  assert.equal(defaultRoots({ home: LINUX_HOME, env: { APPDATA: WIN_APPDATA }, platform: 'linux' }).joyclaw, null)
})

test('发现层：默认根、路径独占、目录扫描只读 JoyClaw 转录且标题取 sessions.json', async () => {
  assert.ok(FORMATS.includes('joyclaw'))
  assert.equal(sourceOf('joyclaw'), joyclawSource)
  const roots = defaultRoots({ home: WIN_HOME, env: { APPDATA: WIN_APPDATA }, platform: 'win32' })
  assert.equal(roots.joyclaw, WIN_ROOT)
  assert.equal(roots.openclaw, join('C:/Users/u', '.openclaw', 'agents'))
  // macOS 默认根在注入 platform 后同样进入 defaultRoots（空格目录按 posix 口径拼）
  assert.equal(defaultRoots({ home: MAC_HOME, env: {}, platform: 'darwin' }).joyclaw, MAC_ROOT)

  const ocDir = hostAbs('C:/Users/u/.openclaw/agents/main/sessions')
  const OCSEP = ocDir.includes(BSL) ? BSL : '/'
  const raw = new Map([
    [SESS_DIR + SEP + SID + '.jsonl', { type: 'file', text: SIMPLE }],
    [SESS_DIR + SEP + 'sessions.json', { type: 'file', text: j({ [SID]: { sessionId: SID, displayName: 'JoyClaw 权威标题' } }) }],
    [SESS_DIR + SEP + 'bad.jsonl', { type: 'file', text: '{not json' + String.fromCharCode(10) }],
    [ocDir + OCSEP + 'oc-1.jsonl', { type: 'file', text: SIMPLE }],
  ])
  const files = withDirs(hostAbs('C:/Users/u/.openclaw/agents'), withDirs(ROOT, raw))
  const host = memoryHost(files)

  const found = await discoverSessions({ path: ROOT, format: 'joyclaw', host })
  assert.equal(found.sessions.length, 1, '仅 JoyClaw 根下的可解析转录被列出')
  assert.equal(found.sessions[0].title, 'JoyClaw 权威标题')
  assert.equal(found.sessions[0].format, 'joyclaw')
  assert.equal(found.sessions[0].sessionId, SID)
  assert.equal(found.sessions[0].cwd, CWD)
  const ocFound = await discoverSessions({ path: hostAbs('C:/Users/u/.openclaw/agents'), format: 'openclaw', host })
  assert.equal(ocFound.sessions.length, 1, 'openclaw 扫描器只认非 JoyClaw 根（互不误吞）')
})

// 归属互斥的判别用例：各扫各自的默认根不足以钉住 guard——错配格式直接扫对方的根，守卫
// （扫描器 pathGuard / 单文件 matchFile）任一被拆，就会把对方的转录认领走。
test('发现层：归属互斥——OpenClaw 扫描器不认领 JoyClaw 转录，JoyClaw 扫描器不认领 OpenClaw 转录', async () => {
  const ocRoot = hostAbs('C:/Users/u/.openclaw/agents')
  const OCSEP = ocRoot.includes(BSL) ? BSL : '/'
  const ocDir = ocRoot + OCSEP + 'main' + OCSEP + 'sessions'
  const raw = new Map([
    [SESS_DIR + SEP + SID + '.jsonl', { type: 'file', text: SIMPLE }],
    [SESS_DIR + SEP + 'sessions.json', { type: 'file', text: '{}' }],
    [ocDir + OCSEP + 'oc-1.jsonl', { type: 'file', text: SIMPLE }],
  ])
  const host = memoryHost(withDirs(ocRoot, withDirs(ROOT, raw)))

  const ocOnJoy = await discoverSessions({ path: ROOT, format: 'openclaw', host })
  assert.equal(ocOnJoy.sessions.length, 0, 'OpenClaw 扫描器不得认领 JoyClaw 根下的转录')
  const joyOnOc = await discoverSessions({ path: ocRoot, format: 'joyclaw', host })
  assert.equal(joyOnOc.sessions.length, 0, 'JoyClaw 扫描器不得认领 OpenClaw 根下的转录')

  const joyPath = (SESS_DIR + SEP + SID + '.jsonl').toLowerCase()
  const ocPath = (ocDir + OCSEP + 'oc-1.jsonl').toLowerCase()
  assert.equal(openclawSource.matchFile(joyPath), false, 'OpenClaw 单文件认领拒绝 JoyClaw 路径')
  assert.equal(joyclawSource.matchFile(joyPath), 'only', 'JoyClaw 路径由 joyclaw 独占')
  assert.equal(joyclawSource.matchFile(ocPath), false, 'JoyClaw 单文件认领拒绝 OpenClaw 路径')
  assert.equal(openclawSource.matchFile(ocPath), true)
})

// Windows 文件系统大小写不敏感：APPDATA 可能以不同拼写（大小写 / 正反斜杠）到达；根判定
// 必须先折叠大小写，否则 guard 会把 JoyClaw 自己的转录拒之门外，或反过来让 openclaw 吞走。
test('发现层：JoyClaw 根判定大小写不敏感（Windows 路径拼写变体仍归 joyclaw）', async () => {
  const mixed = hostAbs('C:/Users/u/AppData/Roaming/JOYCLAW/State/AGENTS')
  const MSEP = mixed.includes(BSL) ? BSL : '/'
  const mdir = mixed + MSEP + 'main' + MSEP + 'Sessions'
  const host = memoryHost(withDirs(mixed, new Map([[mdir + MSEP + SID + '.jsonl', { type: 'file', text: SIMPLE }]])))

  const found = await discoverSessions({ path: mixed, format: 'joyclaw', host })
  assert.equal(found.sessions.length, 1, '混合大小写的 JoyClaw 根仍被 joyclaw 认领')
  assert.equal(found.sessions[0].format, 'joyclaw')
  const ocFound = await discoverSessions({ path: mixed, format: 'openclaw', host })
  assert.equal(ocFound.sessions.length, 0, '同一路径不被 openclaw 认领')
})

test('发现层：索引无标题时首问回退标题与导入同口径（剥离 [message_id: ...] 尾缀）', async () => {
  const raw = new Map([
    [SESS_DIR + SEP + SID + '.jsonl', { type: 'file', text: SIMPLE }],
    [SESS_DIR + SEP + 'sessions.json', { type: 'file', text: '{}' }],
  ])
  const host = memoryHost(withDirs(ROOT, raw))
  const found = await discoverSessions({ path: ROOT, format: 'joyclaw', host })
  assert.equal(found.sessions.length, 1)
  assert.equal(found.sessions[0].title, '请检查构建', '面板回退标题剥掉 gateway 尾缀，与导入侧一致')
})

test('import_chat 工具层集成：joyclaw 单文件与目录批量导入、schema 校验、displayName 派生', async () => {
  const tree = {
    [SESS_DIR]: 'dir',
    [SESS_DIR + SEP + 'sessions.json']: j({ [SID]: { sessionId: SID, displayName: '会话标题' } }),
    [SESS_DIR + SEP + SID + '.jsonl']: SIMPLE,
  }
  const { ctx, persistence } = makeCtx(tree)
  apply(ctx)
  const def = chatDef(ctx, 'joyclaw')
  assert.ok(def, 'import_chat 已注册 joyclaw 格式')
  const single = await def.execute({ path: SESS_DIR + SEP + SID + '.jsonl' })
  assert.equal(single.status, 'imported')
  assert.equal(single.sessionId, 'import-' + SID)
  assert.deepEqual(validateJsonSchemaValue(def.output.schema, single), [])
  assert.equal(persistence.sessions.get('import-' + SID).events.at(-1).type, 'session/title')

  const tree2 = {
    [SESS_DIR]: 'dir',
    [SESS_DIR + SEP + 'a.jsonl']: [H('sess-a'), U('u1', null, '问题 A'), A('a1', 'u1', [{ type: 'text', text: '答案 A' }])].join('\n'),
    [SESS_DIR + SEP + 'b.jsonl']: [H('sess-b'), U('u1', null, '问题 B'), A('a1', 'u1', [{ type: 'text', text: '答案 B' }])].join('\n'),
  }
  const { ctx: ctx2 } = makeCtx(tree2)
  apply(ctx2)
  const batch = await chatDef(ctx2, 'joyclaw').execute({ path: SESS_DIR })
  assert.equal(batch.mode, 'batch')
  assert.equal(batch.total, 2)
  assert.equal(batch.imported, 2)
  assert.equal(batch.failed, 0)
})
