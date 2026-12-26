// test/qwen-agent-db.test.mjs — Qwen Work 2.x 二代 SQLite agents.db 转换器 / 读取器 / 发现 /
// 导入编排回归测试（全合成夹具，不掺任何真实 transcript 正文）。
import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { convertQwenChatJson } from '../lib/convert/qwen.mjs'
import { validateSessionEvents } from '../lib/convert/index.mjs'
import { qwenDefaultDbPaths, readQwenDb, readQwenDbSummaries } from '../lib/sources/qwen.mjs'
import { makeDiscoveryHost } from '../lib/discovery-host.mjs'
import { SOURCES, defaultRoots, fileFormatsForPath } from '../lib/discovery/registry.mjs'
import { discoverSessions, clearScanCache, clearInflightScans } from '../lib/discovery.mjs'
import { memoryHost, withDirs } from './_support/discovery-host.mjs'
import { assertToolPairing } from './_support/session-invariants.mjs'
import { freshDshHome, tempDb } from './_support/tmp-db.mjs'
import { makeCtx, chatDef } from './_support/fake-host.mjs'
import { apply } from '../lib/index.mjs'
import { hostAbs } from './_support/host-path.mjs'

beforeEach(() => {
  clearScanCache()
  clearInflightScans()
  process.env.DSH_HOME = freshDshHome('dsh-home-qwen-')
})

// ── 合成 agents.db 夹具（字段名照 2.9.1 实测 schema，正文全合成）────────────

function makeAgentsDb(rows = {}) {
  const f = tempDb('dsh-qwen-', 'agents.db', (db) => {
    db.exec('CREATE TABLE chats (id TEXT PRIMARY KEY, name TEXT, project_id TEXT, created_at INTEGER, updated_at INTEGER, archived_at INTEGER, worktree_path TEXT, additional_directories TEXT, output_directory TEXT, source TEXT, chat_type TEXT, ext TEXT, deleted_at INTEGER)')
    db.exec('CREATE TABLE sub_chats (id TEXT PRIMARY KEY, name TEXT, chat_id TEXT, session_id TEXT, mode TEXT, messages TEXT, created_at INTEGER, updated_at INTEGER, model_level TEXT, ext TEXT, message_feedbacks TEXT)')
    db.exec('CREATE TABLE messages (id TEXT PRIMARY KEY, message_id TEXT, chat_id TEXT, sub_chat_id TEXT, sequence INTEGER, role TEXT, parts TEXT, metadata TEXT, searchable_text TEXT, created_at INTEGER, updated_at INTEGER)')
    const {
      chats = [{
        id: 'chat-a', name: '合成短标题', createdAt: 1798078964, updatedAt: 1798078994,
        worktreePath: hostAbs('E:/demo/qwen-workspace/chat-a'),
      }],
      subs = [{ id: 'sub-a', chatId: 'chat-a', sessionId: 'runtime-uuid-a', modelLevel: 'flash' }],
      msgs = [
        { id: 'm1', chatId: 'chat-a', subChatId: 'sub-a', sequence: 0, role: 'user', createdAt: 1798078964, parts: [{ type: 'text', text: '合成提问' }] },
        {
          id: 'm2', chatId: 'chat-a', subChatId: 'sub-a', sequence: 1, role: 'assistant', createdAt: 1798078994,
          modelId: 'qwen-synth',
          parts: [
            { type: 'tool-Thinking', toolCallId: 'thinking:1', toolName: 'Thinking', state: 'output-available', input: { text: '合成思考' }, output: { completed: true } },
            { type: 'text', id: 'msg_1', text: '合成回答' },
            {
              type: 'tool-mcp__qw-builtin__mcp__workspace__bash', toolCallId: 'call_1',
              toolName: 'mcp__qw-builtin__mcp__workspace__bash', state: 'output-available',
              input: { command: 'echo synth' }, output: { content: [{ type: 'text', text: 'synth' }], output: 'synth' },
            },
            { type: 'artifact', artifactId: 'call_1:artifact:0', sourceToolCallId: 'call_1', disposition: 'discovered', mediaType: 'file', fileName: 'out.txt', path: 'E:/demo/out.txt', state: 'output-available' },
          ],
        },
      ],
    } = rows
    const cStmt = db.prepare('INSERT INTO chats VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)')
    for (const c of chats) {
      cStmt.run(c.id, c.name, c.projectId ?? null, c.createdAt, c.updatedAt, c.archivedAt ?? null,
        c.worktreePath ?? null, c.additionalDirectories ?? null, c.outputDirectory ?? null,
        c.source ?? null, c.chatType ?? 'task', c.ext ?? null, c.deletedAt ?? null)
    }
    const sStmt = db.prepare('INSERT INTO sub_chats VALUES (?,?,?,?,?,?,?,?,?,?,?)')
    for (const s of subs) {
      sStmt.run(s.id, s.name ?? s.chatId, s.chatId, s.sessionId, s.mode ?? 'agent', '[]', s.createdAt ?? 0, s.updatedAt ?? 0, s.modelLevel ?? null, '{}', '{}')
    }
    const mStmt = db.prepare('INSERT INTO messages VALUES (?,?,?,?,?,?,?,?,?,?,?)')
    for (const m of msgs) {
      mStmt.run(m.id, m.messageId ?? 'mid-' + m.id, m.chatId, m.subChatId ?? null, m.sequence, m.role,
        typeof m.parts === 'string' ? m.parts : JSON.stringify(m.parts),
        JSON.stringify(m.metadata ?? (m.modelId ? { modelId: m.modelId, providerName: 'opencode' } : { source: 'sdk-projection' })),
        '', m.createdAt, m.updatedAt ?? m.createdAt)
    }
  })
  return f
}

function chatJson(over = {}) {
  return JSON.stringify({
    id: 'chat-a', title: '合成短标题', createdAt: 1798078964, updatedAt: 1798078994,
    cwd: hostAbs('C:/Users/tester/.qwenworkcn/workspace/chat-a'),
    model: 'synth-flash',
    messages: [
      { id: 'm1', role: 'user', createdAt: 1798078964, parts: [{ type: 'text', text: '合成提问' }] },
      {
        id: 'm2', role: 'assistant', createdAt: 1798078994, model: 'qwen-synth',
        parts: [
          { type: 'tool-Thinking', toolCallId: 'thinking:1', toolName: 'Thinking', state: 'output-available', input: { text: '合成思考' }, output: { completed: true } },
          { type: 'text', id: 'msg_1', text: '合成回答' },
          { type: 'tool-Bash', toolCallId: 'call_1', toolName: 'Bash', state: 'output-available', input: { command: 'echo hi' }, output: { output: 'hi' } },
          { type: 'tool-Read', toolCallId: 'call_2', toolName: 'Read', state: 'output-error', input: { path: 'x' }, output: { isError: true, error: 'missing' } },
          { type: 'artifact', artifactId: 'a1', fileName: 'out.txt' },
        ],
      },
    ],
    ...over,
  })
}

// ── 转换器 ──────────────────────────────────────────────────────────────────

test('convertQwenChatJson：UI 短标题、cwd、秒级时间、thinking→reasoning、工具调用/结果同块配对', () => {
  const out = convertQwenChatJson(chatJson())
  assert.equal(validateSessionEvents(out.events).ok, true)
  assert.equal(out.title, '合成短标题')
  assert.equal(out.meta.sourceId, 'chat-a')
  assert.equal(out.meta.createdAt, 1798078964000)
  assert.equal(out.meta.cwd, hostAbs('C:/Users/tester/.qwenworkcn/workspace/chat-a'))
  assert.equal(out.turns.length, 1)
  assert.equal(out.toolCalls, 2) // Thinking 不是工具调用
  const step = out.turns[0].steps[0]
  assert.equal(step.model, 'qwen-synth') // 消息级模型优先
  assert.deepEqual(step.content.filter((c) => c.type === 'reasoning').map((c) => c.text), ['合成思考'])
  assert.deepEqual(step.content.filter((c) => c.type === 'text').map((c) => c.text), ['合成回答'])
  assert.equal(step.content.at(-1).type, 'tool-call') // toolCallsLast 收尾
  assertToolPairing(out.events)
  const results = out.events.filter((e) => e.type === 'tool/result')
  assert.equal(results.length, 2)
  assert.equal(results[1].data.message.content[0].isError, true) // output-error 标错
})

test('convertQwenChatJson：多轮 + 多 assistant 消息 + <system-reminder> 注入过滤', () => {
  const out = convertQwenChatJson(chatJson({
    title: '',
    messages: [
      { id: 'u1', role: 'user', createdAt: 100, parts: [{ type: 'text', text: '<system-reminder>注入</system-reminder>' }, { type: 'text', text: '第一问' }] },
      { id: 'a1', role: 'assistant', createdAt: 110, parts: [{ type: 'text', text: '第一答' }] },
      { id: 'a2', role: 'assistant', createdAt: 120, parts: [{ type: 'text', text: '补充' }] },
      { id: 'u2', role: 'user', createdAt: 200, parts: [{ type: 'text', text: '<system-reminder>注入2</system-reminder>' }] },
      { id: 'u3', role: 'user', createdAt: 210, parts: [{ type: 'text', text: '第二问' }] },
      { id: 'a3', role: 'assistant', createdAt: 220, parts: [{ type: 'text', text: '第二答' }] },
    ],
  }))
  assert.equal(out.title, '第一问') // 无短标题时回退首问
  assert.equal(out.turns.length, 2) // 纯注入 user 不开轮；连续两条 assistant 分别承载各自步骤
  assert.deepEqual(out.turns.map((t) => t.prompt), ['第一问', '第二问'])
  assert.equal(validateSessionEvents(out.events).ok, true)
})

test('convertQwenChatJson：data-image 有字节→IR image 块；无字节→[image] 占位 + imagesDegraded', () => {
  const png = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex')
  const withImg = { type: 'data-image', data: { url: 'E:/demo/pic.png', mediaType: 'image/png', filename: 'pic.png' } }
  const chat = chatJson({ messages: [
    { id: 'u1', role: 'user', createdAt: 100, parts: [withImg, { type: 'text', text: '看图' }] },
    { id: 'a1', role: 'assistant', createdAt: 110, parts: [{ type: 'text', text: '看到了' }] },
  ] })
  const ok = convertQwenChatJson(chat, { imageResolver: () => png })
  assert.equal(ok.imagesDegraded, undefined)
  assert.ok(ok.turns[0].promptBlocks.some((b) => b.type === 'image'))
  // 转换器输出 IR「待落地」图片块，落地由宿主 attachments 完成（校验器禁止内联 data 进最终日志）
  assert.equal(validateSessionEvents(ok.events).ok, false)

  const bad = convertQwenChatJson(chat, { imageResolver: () => { throw new Error('missing') } })
  assert.equal(bad.imagesDegraded, 1)
  assert.ok(!JSON.stringify(bad.events).includes('"type":"image"'))
  assert.equal(validateSessionEvents(bad.events).ok, true)
  assert.ok(bad.events.some((e) => e.type === 'user/message'
    && e.data.content.some((b) => b.type === 'text' && b.text === '[image]\n看图')))
  assert.ok(bad.turns[0].prompt.includes('看图'))
})

test('convertQwenChatJson：非法 JSON / 缺 messages / 未知 part 计数', () => {
  assert.ok(convertQwenChatJson('{oops').meta === null) // 非法 JSON → 跳过结果
  assert.ok(convertQwenChatJson('{}').meta === null)
  const out = convertQwenChatJson(chatJson({
    messages: [
      { id: 'u1', role: 'user', createdAt: 100, parts: [{ type: 'text', text: '问' }] },
      { id: 'a1', role: 'assistant', createdAt: 110, parts: [{ type: 'mystery' }, { type: 'tool-Bash', state: 'output-available' }, { type: 'text', text: '答' }] },
    ],
  }))
  assert.equal(out.unknownParts, 2)
  assert.equal(out.toolCalls, 0)
})

// ── 读取器 ──────────────────────────────────────────────────────────────────

test('qwenDefaultDbPaths：Windows / POSIX 双发行根并列', () => {
  assert.deepEqual(qwenDefaultDbPaths('C:\\Users\\u', { APPDATA: 'C:\\Users\\u\\AppData\\Roaming' }, 'win32'), [
    'C:\\Users\\u\\AppData\\Roaming\\QwenWorkCN\\data\\agents.db',
    'C:\\Users\\u\\AppData\\Roaming\\QwenWork\\data\\agents.db',
  ])
  assert.deepEqual(qwenDefaultDbPaths('/home/u', {}, 'linux'), [
    '/home/u/.config/QwenWorkCN/data/agents.db',
    '/home/u/.config/QwenWork/data/agents.db',
  ])
})

test('readQwenDbSummaries / readQwenDb：只列有正文的会话、过滤删除/归档、秒→毫秒、非该库返回 null', () => {
  const f = makeAgentsDb({
    chats: [
      { id: 'chat-a', name: '甲', createdAt: 1000, updatedAt: 2000, worktreePath: 'E:/demo/a' },
      { id: 'chat-empty', name: '空壳', createdAt: 1000, updatedAt: 2000 },
      { id: 'chat-deleted', name: '已删', createdAt: 1000, updatedAt: 2000, deletedAt: 3000 },
      { id: 'chat-archived', name: '归档', createdAt: 1000, updatedAt: 2000, archivedAt: 3000 },
    ],
    subs: [{ id: 'sub-a', chatId: 'chat-a', sessionId: 'uuid-a', modelLevel: 'flash' }],
    msgs: [
      { id: 'm2', chatId: 'chat-a', sequence: 1, role: 'assistant', createdAt: 2000, parts: [{ type: 'text', text: '答' }] },
      { id: 'm1', chatId: 'chat-a', sequence: 0, role: 'user', createdAt: 1000, parts: [{ type: 'text', text: '问' }] },
      { id: 'm3', chatId: 'chat-deleted', sequence: 0, role: 'user', createdAt: 1000, parts: [] },
    ],
  })
  try {
    const sum = readQwenDbSummaries(f.path)
    assert.deepEqual(sum.map((s) => s.id), ['chat-a'])
    assert.equal(sum[0].createdAt, 1000000)
    assert.equal(sum[0].lastActiveAt, 2000000)
    assert.ok(!('messageCount' in sum[0]))
    const sessions = readQwenDb(f.path)
    assert.equal(sessions.length, 1)
    assert.equal(sessions[0].runtimeSessionId, 'uuid-a')
    assert.deepEqual(sessions[0].messages.map((m) => m.id), ['m1', 'm2']) // 按 sequence 排序
    assert.equal(convertQwenChatJson(JSON.stringify(sessions[0])).toolCalls, 0)
  } finally { f.cleanup() }

  const other = tempDb('dsh-qwen-other-', 'agents.db', (db) => db.exec('CREATE TABLE foo (x)'))
  try {
    assert.equal(readQwenDb(other.path), null)
    assert.equal(readQwenDbSummaries(other.path), null)
  } finally { other.cleanup() }
})

// ── 发现层 ──────────────────────────────────────────────────────────────────

test('qwen 双代根：defaultRoots / matchFile 同时认一代 projects 与二代 agents.db', () => {
  const home = 'C:\\Users\\tester'
  const env = { APPDATA: 'C:\\Users\\tester\\AppData\\Roaming' }
  const roots = defaultRoots({ home, env }).qwen
  assert.equal(roots.length, 3)
  assert.equal(roots[0], join(home, '.qwenworkcn', 'projects'))
  assert.ok(roots[1].endsWith(join('QwenWorkCN', 'data', 'agents.db')))
  assert.ok(roots[2].endsWith(join('QwenWork', 'data', 'agents.db')))
  assert.ok(fileFormatsForPath(roots[1]).includes('qwen'))
  assert.ok(fileFormatsForPath(join(roots[0], 'slug', 'sid.jsonl')).includes('qwen'))
  assert.ok(SOURCES.some((s) => s.format === 'qwen' && s.sessionsFromHost))
})

test('discoverSessions：单文件 agents.db 与一代 JSONL 根均发现，按 sessionId 去重，非千问库自拒', async () => {
  const f = makeAgentsDb()
  try {
    const dh = makeDiscoveryHost({ fs: { resolve: async (p) => p, stat: async () => null } })
    const host = memoryHost(withDirs(f.dir, new Map([
      [f.path, { type: 'file', text: 'SQLite format 3', mtimeMs: 1786000003000 }],
    ])))
    host.dbSessions = (kind, dbPath) => dh.readSessions(kind, dbPath)
    const dbEntries = await discoverSessions({ path: f.path, format: 'qwen', host, imports: {}, cache: new Map() })
    assert.equal(dbEntries.total, 1)
    assert.equal(dbEntries.sessions[0].sessionId, 'chat-a')
    assert.equal(dbEntries.sessions[0].title, '合成短标题')
    assert.equal(dbEntries.sessions[0].sourcePath, f.path)
    assert.equal((await dh.readSessions('qwen', f.path))[0].id, 'chat-a')

    // 一代 JSONL 路径自拒仍生效
    const elsewhere = await discoverSessions({ path: 'C:\\Users\\tester\\elsewhere', format: 'qwen', host, imports: {}, cache: new Map() })
    assert.equal(elsewhere.total, 0)
  } finally { f.cleanup() }
})

// ── 工具编排（真实临时库 + 假宿主）─────────────────────────────────────────

test('import_chat qwen：agents.db 恒批量、逐会话落盘、sessionIds 过滤与 dry-run 预览幂等', async () => {
  const f = makeAgentsDb({
    chats: [
      { id: 'chat-a', name: '会话甲', createdAt: 1000, updatedAt: 2000, worktreePath: hostAbs('E:/demo/a') },
      { id: 'chat-b', name: '会话乙', createdAt: 1000, updatedAt: 2000, worktreePath: hostAbs('E:/demo/b') },
    ],
    subs: [
      { id: 'sub-a', chatId: 'chat-a', sessionId: 'uuid-a', modelLevel: 'flash' },
      { id: 'sub-b', chatId: 'chat-b', sessionId: 'uuid-b', modelLevel: 'flash' },
    ],
    msgs: [
      { id: 'a1', chatId: 'chat-a', sequence: 0, role: 'user', createdAt: 1000, parts: [{ type: 'text', text: '合成提问甲' }] },
      { id: 'a2', chatId: 'chat-a', sequence: 1, role: 'assistant', createdAt: 2000, parts: [{ type: 'text', text: '合成回答甲' }] },
      { id: 'b1', chatId: 'chat-b', sequence: 0, role: 'user', createdAt: 1000, parts: [{ type: 'text', text: '合成提问乙' }] },
      { id: 'b2', chatId: 'chat-b', sequence: 1, role: 'assistant', createdAt: 2000, parts: [{ type: 'text', text: '合成回答乙' }] },
    ],
  })
  try {
    const { ctx, persistence } = makeCtx({})
    apply(ctx)
    const def = chatDef(ctx, 'qwen')
    const preview = await def.execute({ preview: true, path: f.path })
    assert.equal(preview.total, 2)
    assert.equal(preview.results.length, 2)
    assert.equal(persistence.sessions.size, 0)

    const first = await def.execute({ path: f.path })
    assert.equal(first.total, 2)
    assert.equal(persistence.sessions.size, 2)
    const second = await def.execute({ path: f.path })
    assert.equal(second.alreadyImported, 2)
    assert.equal(persistence.sessions.size, 2) // 重复导入幂等

    // sessionIds 过滤
    const one = await def.execute({ path: f.path, sessionIds: ['chat-b'], force: true })
    assert.equal(one.total, 2)
    assert.equal(one.imported ?? one.results.filter((r) => r.status === 'imported').length, 1)
  } finally { f.cleanup() }
})
