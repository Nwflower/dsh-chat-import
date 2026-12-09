// cherrystudio.test.mjs — Cherry Studio 源的流式快照折叠与导入核心测试。
// 自包含合成数据（形状按本机 27 份真实转录归纳，不掺真实内容）。
import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { validateJsonSchemaValue } from '@deepseek-ai/dsh-tools'
import { convertCherrystudioJsonl, collapseCherryStudioSnapshots } from '../lib/convert/cherrystudio.mjs'
import { convertClaudeJsonl } from '../lib/convert/claude.mjs'
import { convertLocalJsonl } from '../lib/convert/local-jsonl.mjs'
import { joinForPlatform } from '../lib/convert/util.mjs'
import { cherrystudioSource, cherryStudioRoots } from '../lib/discovery/claude.mjs'
import { apply } from '../lib/index.mjs'
import { hostAbs } from './_support/host-path.mjs'
import { makeCtx, chatDef } from './_support/fake-host.mjs'
import { clearScanCache } from '../lib/discovery.mjs'
import { freshDshHome } from './_support/tmp-db.mjs'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

beforeEach(() => {
  process.env.DSH_HOME = freshDshHome('dsh-home-')
  clearScanCache()
})

const SID = '04750e66-d455-4057-bd2f-c3d12a24f8f4'
const CWD = hostAbs('S:/apps/llm/agentwork')
const TS = 1789757934255

// 真实形状：user 的 message.content 是字符串；assistant 是内容块数组。
function rec(extra) {
  return {
    type: 'user', sessionId: SID, timestamp: new Date(TS).toISOString(), cwd: CWD,
    uuid: 'u-' + Math.random().toString(36).slice(2), parentUuid: null,
    message: { role: 'user', content: '问题' },
    ...extra,
  }
}

// 流式快照：同一 message.id，逐次增长的正文（Cherry Studio 的 3–4 份前缀）。
function snapshots(id, texts) {
  return texts.map((text, i) => rec({
    type: 'assistant',
    message: { id, type: 'message', role: 'assistant', content: [{ type: 'text', text }] },
    uuid: 'a-' + i,
  }))
}

function jsonl(recs) {
  return recs.map((r) => JSON.stringify(r)).join('\n') + '\n'
}

test('折叠：同一 message.id 的 4 份前缀快照只留最长的正文', () => {
  const raw = jsonl([
    rec({ type: 'queue-operation', message: undefined }),
    rec({ message: { role: 'user', content: '问题' } }),
    ...snapshots('msg_1', ['前缀', '前缀变长', '前缀变长完整回复', '前缀变长完整回复。']),
    rec({ type: 'last-prompt', message: undefined }),
  ])
  const collapsed = collapseCherryStudioSnapshots(raw)
  const lines = collapsed.trim().split('\n')
  assert.equal(lines.length, 4, '4 份快照 + 1 条提问 + 2 条元数据 → 折叠后 4 行')
  const texts = lines.map((l) => JSON.parse(l).message?.content?.[0]?.text).filter(Boolean)
  assert.deepEqual(texts, ['前缀变长完整回复。'], '保留最长快照，无前缀重复')

  const out = convertCherrystudioJsonl(raw, { fileStem: SID })
  const assistantTexts = (out.events || [])
    .filter((e) => e.type === 'assistant/message')
    .flatMap((e) => (e.data?.message?.content || []).map((c) => c.text || '').filter(Boolean))
  assert.equal(assistantTexts.length, 1, '导入后只有一条助手回复')
  assert.match(assistantTexts[0], /完整回复。$/)
})

test('折叠：不同 message.id 的快照互不干扰；requestId 优先于 message.id', () => {
  const a = snapshots('msg_a', ['A1', 'A1A2'])
  const b = snapshots('msg_b', ['B1', 'B1B2', 'B1B2B3'])
  // requestId 相同但 message.id 不同 → 按 requestId 折叠成一组
  const c = snapshots('msg_c1', ['C1']).map((r) => ({ ...r, requestId: 'req-shared' }))
  const d = snapshots('msg_c2', ['C1C2']).map((r) => ({ ...r, requestId: 'req-shared' }))
  const lines = collapseCherryStudioSnapshots(jsonl([...a, ...b, ...c, ...d])).trim().split('\n')
  const texts = lines.map((l) => JSON.parse(l).message?.content?.[0]?.text).filter(Boolean)
  assert.deepEqual(texts, ['A1A2', 'B1B2B3', 'C1C2'], '两组独立 + requestId 合并组取最长')
})

test('折叠：无 key 的记录原样保留，畸形行不吞', () => {
  const raw = jsonl([rec({ type: 'attachment', message: undefined })]) + '{bad json\n' + jsonl([rec({ type: 'mode', message: undefined })])
  const lines = collapseCherryStudioSnapshots(raw).trim().split('\n')
  assert.equal(lines.length, 2, '畸形行不计入，两条元数据保留')
})

test('发现层：路径签名自拒（非 CherryStudio 根返回空）', async () => {
  const fakeHost = { readDir: async () => [], stat: async () => null, readHead: async () => '', readTail: async () => '' }
  const out = await cherrystudioSource.scan(fakeHost, hostAbs('C:/Users/u/.claude/projects'), { bm: null, emit: null })
  assert.deepEqual(out, [])
  const outs = await cherrystudioSource.scan(fakeHost, hostAbs('C:/Users/u/AppData/Roaming/CherryStudio/.claude/projects'), { bm: null, emit: null })
  assert.deepEqual(outs, [])
})

test('import_chat 集成：cherrystudio format 能导入折叠后的会话', async () => {
  const root = join(process.env.DSH_HOME, 'CherryStudio', 'Data', 'Agents', '.claude', 'projects', 'S--apps-llm-agentwork')
  mkdirSync(root, { recursive: true })
  const file = join(root, SID + '.jsonl')
  writeFileSync(file, jsonl([
    rec({ type: 'queue-operation', message: undefined }),
    rec({ message: { role: 'user', content: '复旦微 FPAI 的资料哪里找' } }),
    ...snapshots('msg_1', ['正在', '正在查，', '正在查，看 www.fmsh.com']),
  ]), 'utf-8')

  const { ctx } = makeCtx(null, { real: true })
  apply(ctx)
  const importTool = chatDef(ctx, 'cherrystudio')
  assert.ok(importTool, 'import_chat 工具已注册')
  const result = await importTool.execute({ path: file })
  assert.equal(result.status, 'imported')
})

// 同一条回复的流式快照：message.id 各不相同，只有 requestId 相同。
function requestSnapshots(requestId, texts) {
  return texts.map((text, i) => rec({
    type: 'assistant',
    requestId,
    message: { id: 'msg_' + i, type: 'message', role: 'assistant', content: [{ type: 'text', text }] },
    uuid: 'a-' + i,
  }))
}

test('local-jsonl：Cherry Studio 路径按 path-hint 只试 cherrystudio，同回复快照折叠成 1 条', () => {
  const texts = ['正在查', '正在查，看官方', '正在查，看官方资料']
  const raw = jsonl([
    rec({ message: { role: 'user', content: '资料哪里找' } }),
    ...requestSnapshots('req-1', texts),
  ])
  const cherryPath = hostAbs('C:/Users/u/AppData/Roaming/CherryStudio/Data/Agents/.claude/projects/S--apps-llm-agentwork/' + SID + '.jsonl')
  const out = convertLocalJsonl(raw, { sourcePath: cherryPath })
  assert.equal(out.detectedFormat, 'cherrystudio', 'Cherry Studio 路径不被通用 .claude 规则先截走')
  assert.equal(out.detectedBy, 'path-hint', '路径特征唯一 → path-hint')
  const assistantTexts = (out.events || [])
    .filter((e) => e.type === 'assistant/message')
    .flatMap((e) => (e.data?.message?.content || []).map((c) => c.text || '').filter(Boolean))
  assert.equal(assistantTexts.length, 1, '同一条回复只有一条 assistant/message')
  assert.deepEqual(assistantTexts, [texts[texts.length - 1]], '正文是最长那份快照')

  // 同一份内容放在用户自己的 ~/.claude/projects 下仍判 claude：新规则没有放宽口径。
  const plain = convertLocalJsonl(raw, { sourcePath: hostAbs('/home/u/.claude/projects/x.jsonl') })
  assert.equal(plain.detectedFormat, 'claude', '普通 Claude Code 转录的识别不变')
})

test('发现层：cherryStudioRoots 按平台取 app data（win32 / darwin / linux）', () => {
  const rootsFor = (platform, base) => {
    const app = joinForPlatform(platform, base, 'CherryStudio')
    return [
      joinForPlatform(platform, app, 'Data', 'Agents', '.claude', 'projects'),
      joinForPlatform(platform, app, '.claude', 'projects'),
    ]
  }
  assert.deepEqual(
    cherryStudioRoots('C:/Users/u', { APPDATA: 'C:/Users/u/AppData/Roaming' }, 'win32'),
    rootsFor('win32', 'C:/Users/u/AppData/Roaming'),
    'win32 认 %APPDATA%',
  )
  assert.deepEqual(
    cherryStudioRoots('C:/Users/u', {}, 'win32'),
    rootsFor('win32', joinForPlatform('win32', 'C:/Users/u', 'AppData', 'Roaming')),
    'win32 缺 %APPDATA% 回落 ~/AppData/Roaming',
  )
  assert.deepEqual(
    cherryStudioRoots('/Users/u', {}, 'darwin'),
    rootsFor('darwin', joinForPlatform('darwin', '/Users/u', 'Library', 'Application Support')),
    'darwin 走 Library/Application Support',
  )
  assert.deepEqual(
    cherryStudioRoots('/home/u', { XDG_CONFIG_HOME: '/cfg' }, 'linux'),
    rootsFor('linux', '/cfg'),
    'linux 认 XDG_CONFIG_HOME',
  )
  assert.deepEqual(
    cherryStudioRoots('/home/u', {}, 'linux'),
    rootsFor('linux', joinForPlatform('linux', '/home/u', '.config')),
    'linux 缺 XDG_CONFIG_HOME 回落 ~/.config',
  )
  assert.deepEqual(
    cherryStudioRoots('/home/u', { XDG_CONFIG_HOME: 'relative/cfg' }, 'linux'),
    rootsFor('linux', joinForPlatform('linux', '/home/u', '.config')),
    '相对路径的 XDG_CONFIG_HOME 不认',
  )
})

function assistantStats(out) {
  const msgs = (out.events || []).filter((e) => e.type === 'assistant/message')
  const texts = msgs.flatMap((e) => (e.data?.message?.content || []).filter((b) => b.type === 'text').map((b) => b.text))
  const reasonings = msgs.flatMap((e) => (e.data?.message?.content || []).filter((b) => b.type === 'reasoning').map((b) => b.text))
  const toolCalls = (out.events || []).filter((e) => e.type === 'tool/call')
  return {
    steps: msgs.length,
    textBlocks: texts.length,
    textChars: texts.reduce((a, s) => a + s.length, 0),
    texts,
    reasonings,
    toolCalls: toolCalls.length,
  }
}

test('按块分片（apiBlockIndex）：thinking 权重更大时仍保留正文与全部并行 tool_use，与 claude 基准一致', () => {
  const longThinking = '深度分析'.repeat(120)
  const raw = jsonl([
    rec({ message: { role: 'user', content: '查一下两个文件并总结' } }),
    rec({
      type: 'assistant', requestId: 'req-b1', apiBlockIndex: 0,
      timestamp: new Date(TS + 1000).toISOString(),
      message: {
        id: 'msg-b1', type: 'message', role: 'assistant', model: 'claude-sonnet-4',
        content: [{ type: 'thinking', thinking: longThinking }],
        usage: { input_tokens: 100, output_tokens: 10 },
      },
    }),
    rec({
      type: 'assistant', requestId: 'req-b1', apiBlockIndex: 1,
      timestamp: new Date(TS + 2000).toISOString(),
      message: {
        id: 'msg-b1', type: 'message', role: 'assistant', model: 'claude-sonnet-4',
        content: [{ type: 'text', text: '我来并行读取这两个文件。' }],
        usage: { input_tokens: 100, output_tokens: 25 },
      },
    }),
    rec({
      type: 'assistant', requestId: 'req-b1', apiBlockIndex: 2,
      timestamp: new Date(TS + 3000).toISOString(),
      message: {
        id: 'msg-b1', type: 'message', role: 'assistant', model: 'claude-sonnet-4',
        content: [{ type: 'tool_use', id: 'toolu_1', name: 'Read', input: { file_path: '/a.js' } }],
        usage: { input_tokens: 100, output_tokens: 40 },
      },
    }),
    rec({
      type: 'assistant', requestId: 'req-b1', apiBlockIndex: 3,
      timestamp: new Date(TS + 4000).toISOString(),
      message: {
        id: 'msg-b1', type: 'message', role: 'assistant', model: 'claude-sonnet-4',
        content: [{ type: 'tool_use', id: 'toolu_2', name: 'Read', input: { file_path: '/b.js' } }],
        stop_reason: 'tool_use',
        usage: { input_tokens: 100, output_tokens: 60 },
      },
    }),
    rec({
      message: {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 'toolu_1', content: 'A 内容' },
          { type: 'tool_result', tool_use_id: 'toolu_2', content: 'B 内容' },
        ],
      },
    }),
    rec({
      type: 'assistant', requestId: 'req-b2', apiBlockIndex: 0,
      message: {
        id: 'msg-b2', type: 'message', role: 'assistant', model: 'claude-sonnet-4',
        content: [{ type: 'thinking', thinking: '汇总一下'.repeat(80) }],
      },
    }),
    rec({
      type: 'assistant', requestId: 'req-b2', apiBlockIndex: 1,
      message: {
        id: 'msg-b2', type: 'message', role: 'assistant', model: 'claude-sonnet-4',
        content: [{ type: 'text', text: '总结完成。' }],
        stop_reason: 'end_turn',
      },
    }),
  ])

  const base = convertClaudeJsonl(raw, { fileStem: SID })
  const out = convertCherrystudioJsonl(raw, { fileStem: SID })
  assert.deepEqual(assistantStats(out), assistantStats(base), '步骤数、正文块数、正文字符与工具调用数与 claude 基准完全一致')
  assert.equal(out.droppedToolResults, 0)
  assert.equal(out.collapsedSnapshots, undefined, '纯分片无冗余快照时不报折叠计数')
  assert.equal(out.collapsedChars, undefined)

  // 验证合并记录保留末条 usage 与首条时间戳
  const firstStep = out.events.find((e) => e.type === 'assistant/message')
  assert.equal(firstStep.data.usage.outputTokens, 60, '取末条完整 usage')
  assert.equal(firstStep.time, TS + 1000, '沿用首条记录时间')
})

test('按块分片（apiBlockIndex）：桶内流式前缀去重、乱序索引重排并准确上报折叠计数', () => {
  const raw = jsonl([
    rec({ message: { role: 'user', content: '分步回答' } }),
    // 故意乱序写入 apiBlockIndex: 2, 0, 1，且桶 0 与桶 1 各自有流式前缀
    rec({
      type: 'assistant', requestId: 'req-mix', apiBlockIndex: 2,
      message: { id: 'm1', role: 'assistant', content: [{ type: 'text', text: '第二段正文' }] },
    }),
    rec({
      type: 'assistant', requestId: 'req-mix', apiBlockIndex: 0,
      message: { id: 'm1', role: 'assistant', content: [{ type: 'text', text: '第一' }] },
    }),
    rec({
      type: 'assistant', requestId: 'req-mix', apiBlockIndex: 0,
      message: { id: 'm1', role: 'assistant', content: [{ type: 'text', text: '第一段正文' }] },
    }),
    rec({
      type: 'assistant', requestId: 'req-mix', apiBlockIndex: 1,
      message: { id: 'm1', role: 'assistant', content: [{ type: 'tool_use', id: 'tu_1', name: 'Bash', input: {} }] },
    }),
    rec({
      type: 'assistant', requestId: 'req-mix', apiBlockIndex: 1,
      message: { id: 'm1', role: 'assistant', content: [{ type: 'tool_use', id: 'tu_1', name: 'Bash', input: { command: 'ls' } }] },
    }),
  ])

  const out = convertCherrystudioJsonl(raw, { fileStem: SID })
  const stats = assistantStats(out)
  assert.deepEqual(stats.texts, ['第一段正文', '第二段正文'], '两段正文按 apiBlockIndex 升序保留')
  assert.equal(stats.toolCalls, 1)
  assert.equal(out.collapsedSnapshots, 2, '桶 0 丢 1 条 + 桶 1 丢 1 条')
  assert.equal(out.collapsedChars, '第一'.length + '{}'.length, '精确统计被折叠快照的载荷字符数')
})

test('按块分片（apiBlockIndex）：流式穿插 tool_result 时合并记录留在首位，不产生孤儿工具结果', () => {
  const raw = jsonl([
    rec({ message: { role: 'user', content: '执行工具' } }),
    rec({
      type: 'assistant', requestId: 'req-stream', apiBlockIndex: 0,
      message: { id: 'ms', role: 'assistant', content: [{ type: 'tool_use', id: 'tu_early', name: 'Read', input: { path: 'x' } }] },
    }),
    // 早期 tool_result 穿插在 apiBlockIndex: 1 之前
    rec({
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_early', content: 'ok' }] },
    }),
    rec({
      type: 'assistant', requestId: 'req-stream', apiBlockIndex: 1,
      message: { id: 'ms', role: 'assistant', content: [{ type: 'text', text: '已发起读取。' }] },
    }),
  ])

  const out = convertCherrystudioJsonl(raw, { fileStem: SID })
  assert.equal(out.droppedToolResults, 0, '合并后的 tool_use 仍在 tool_result 之前')
  assert.equal(assistantStats(out).toolCalls, 1)
  assert.deepEqual(assistantStats(out).texts, ['已发起读取。'])
})

test('按块分片混合组：同组夹杂无 apiBlockIndex 记录时不重复也不丢新块', () => {
  const raw = jsonl([
    rec({ message: { role: 'user', content: '混合测试' } }),
    rec({
      type: 'assistant', requestId: 'req-hyb', apiBlockIndex: 0,
      message: { id: 'mh', role: 'assistant', content: [{ type: 'text', text: '主回复正文' }] },
    }),
    // 已覆盖的前缀（应计为折叠、不重复拼入）
    rec({
      type: 'assistant', requestId: 'req-hyb',
      message: { id: 'mh', role: 'assistant', content: [{ type: 'text', text: '主回复' }] },
    }),
    // 同组另一条带新工具调用的无索引记录（权重更高、不被已有正文覆盖，应保留该工具调用）
    rec({
      type: 'assistant', requestId: 'req-hyb',
      message: {
        id: 'mh', role: 'assistant',
        content: [
          { type: 'text', text: '主回复' },
          { type: 'tool_use', id: 'tu_extra', name: 'Grep', input: { pattern: 'hello' } },
        ],
      },
    }),
  ])

  const out = convertCherrystudioJsonl(raw, { fileStem: SID })
  const stats = assistantStats(out)
  assert.deepEqual(stats.texts, ['主回复正文'], '重复前缀不二次拼入')
  assert.equal(stats.toolCalls, 1, '未被覆盖的新块得以保留')
  assert.equal(out.collapsedSnapshots, 1, '较短的无索引前缀被计入折叠')
})

test('无 apiBlockIndex 的按块分片（Claude 原生形态）：互异单块保留且同块前缀折叠', () => {
  const raw = jsonl([
    rec({ message: { role: 'user', content: '帮我查代码' } }),
    rec({
      type: 'assistant', requestId: 'req-c1',
      message: { id: 'mc1', role: 'assistant', content: [{ type: 'thinking', thinking: '先想一下'.repeat(50) }] },
    }),
    rec({
      type: 'assistant', requestId: 'req-c1',
      message: { id: 'mc1', role: 'assistant', content: [{ type: 'text', text: '正在' }] },
    }),
    rec({
      type: 'assistant', requestId: 'req-c1',
      message: { id: 'mc1', role: 'assistant', content: [{ type: 'text', text: '正在查代码' }] },
    }),
    rec({
      type: 'assistant', requestId: 'req-c1',
      message: { id: 'mc1', role: 'assistant', content: [{ type: 'tool_use', id: 'tu_a', name: 'Read', input: { path: 'a' } }] },
    }),
    rec({
      type: 'assistant', requestId: 'req-c1',
      message: { id: 'mc1', role: 'assistant', content: [{ type: 'tool_use', id: 'tu_b', name: 'Read', input: { path: 'b' } }] },
    }),
  ])

  const out = convertCherrystudioJsonl(raw, { fileStem: SID })
  const stats = assistantStats(out)
  assert.equal(stats.reasonings.length, 1)
  assert.deepEqual(stats.texts, ['正在查代码'])
  assert.equal(stats.toolCalls, 2)
  assert.equal(out.collapsedSnapshots, 1, '同块前缀「正在」被折叠')
  assert.equal(out.collapsedChars, 2)
})

test('边界保护：非 assistant 记录不参与折叠；跨轮复用 message.id 不互相覆盖', () => {
  const raw = jsonl([
    rec({ requestId: 'req-shared', message: { role: 'user', content: '第一问' } }),
    rec({
      type: 'assistant', requestId: 'req-shared',
      message: { id: 'reused-id', role: 'assistant', content: [{ type: 'text', text: '第一答' }] },
    }),
    rec({ message: { role: 'user', content: '第二问' } }),
    rec({
      type: 'assistant',
      message: { id: 'reused-id', role: 'assistant', content: [{ type: 'text', text: '第二答明显比第一答长很多' }] },
    }),
  ])

  const out = convertCherrystudioJsonl(raw, { fileStem: SID })
  assert.equal(out.turns.length, 2, '两轮提问都在')
  assert.deepEqual(assistantStats(out).texts, ['第一答', '第二答明显比第一答长很多'])
})

test('权重边界：tool_use input:null 不压过空对象；同权重优先末条；畸形行与 secrets 保留原行号', () => {
  const raw = [
    JSON.stringify(rec({ message: { role: 'user', content: '测试权重与错误行' } })),
    '{malformed json line',
    JSON.stringify(rec({
      type: 'assistant', requestId: 'req-w',
      message: { id: 'mw', role: 'assistant', content: [{ type: 'tool_use', id: 'tu_n', name: 'Ping', input: null }] },
    })),
    JSON.stringify(rec({
      type: 'assistant', requestId: 'req-w',
      message: {
        id: 'mw', role: 'assistant',
        content: [{ type: 'tool_use', id: 'tu_n', name: 'Ping', input: {} }],
        usage: { input_tokens: 10, output_tokens: 5 },
      },
    })),
    JSON.stringify(rec({
      type: 'assistant', requestId: 'req-w',
      message: {
        id: 'mw', role: 'assistant',
        content: [{ type: 'tool_use', id: 'tu_n', name: 'Ping', input: {} }],
        usage: { input_tokens: 10, output_tokens: 9 },
      },
    })),
    JSON.stringify(rec({
      type: 'assistant', requestId: 'req-s',
      message: { id: 'ms', role: 'assistant', content: [{ type: 'text', text: 'token=ghp_1234567890123456789012345' }] },
    })),
  ].join('\n') + '\n'

  const out = convertCherrystudioJsonl(raw, { fileStem: SID })
  assert.equal(out.skipped, 1, '畸形行不被折叠层吞掉')
  assert.deepEqual(out.skippedLines.map((x) => x.line), [2], '保留原始 1-based 行号')
  assert.deepEqual(out.secrets.map((x) => x.line), [6], '保留原始 secrets 行号')
  assert.equal(out.collapsedSnapshots, 2)
  const firstAssistant = out.events.find((e) => e.type === 'assistant/message')
  assert.equal(firstAssistant.data.usage.outputTokens, 9, '同权重取末条以保留完整 usage')
})

test('import_chat 集成：collapsedSnapshots / collapsedChars 透出到单文件、批量、预览与渲染文案且符合输出 schema', async () => {
  const root = join(process.env.DSH_HOME, 'CherryStudio', 'Data', 'Agents', '.claude', 'projects', 'S--apps-llm-agentwork')
  mkdirSync(root, { recursive: true })
  const file = join(root, SID + '.jsonl')
  writeFileSync(file, jsonl([
    rec({ message: { role: 'user', content: '查资料' } }),
    ...snapshots('msg_rep', ['正在', '正在查，', '正在查，看官方文档']),
  ]), 'utf-8')

  const { ctx } = makeCtx(null, { real: true })
  apply(ctx)
  const importTool = chatDef(ctx, 'cherrystudio')

  const preview = await importTool.execute({ path: file, preview: true })
  assert.equal(preview.collapsedSnapshots, 2)
  assert.equal(preview.collapsedChars, '正在'.length + '正在查，'.length)
  assert.deepEqual(validateJsonSchemaValue(importTool.output.schema, preview), [])

  const result = await importTool.execute({ path: file })
  assert.equal(result.status, 'imported')
  assert.equal(result.collapsedSnapshots, 2)
  assert.equal(result.collapsedChars, 6)
  assert.deepEqual(validateJsonSchemaValue(importTool.output.schema, result), [])
  const rendered = importTool.output.render({ path: file }, result).map((b) => b.text).join('\n')
  assert.match(rendered, /折叠流式快照 2 条（6 字符）/)

  // 目录批量同样透出并过 schema 校验
  const batch = await importTool.execute({ path: root, force: true })
  assert.equal(batch.mode, 'batch')
  assert.equal(batch.results[0].collapsedSnapshots, 2)
  assert.equal(batch.results[0].collapsedChars, 6)
  assert.deepEqual(validateJsonSchemaValue(importTool.output.schema, batch), [])
})
