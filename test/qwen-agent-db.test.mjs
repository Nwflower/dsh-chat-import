// test/qwen-agent-db.test.mjs — Qwen Work 2.x 二代 SQLite agents.db 转换器 / 读取器 / 发现 /
// 导入编排回归测试（全合成夹具，不掺任何真实 transcript 正文）。
import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { validateJsonSchemaValue } from '@deepseek-ai/dsh-tools'
import { join } from 'node:path'
import { mkdtempSync, mkdirSync, writeFileSync, copyFileSync, rmSync, truncateSync, openSync, closeSync } from 'node:fs'
import { tmpdir, homedir } from 'node:os'
import { convertQwenChatJson, MAX_IMAGE_FILE_BYTES } from '../lib/convert/qwen.mjs'
import { validateSessionEvents } from '../lib/convert/index.mjs'
import {
  qwenDefaultDbPaths, readQwenDb, readQwenDbSummaries, qwenImageResolver, importQwenDbDirectory,
} from '../lib/sources/qwen.mjs'
import { makeDiscoveryHost } from '../lib/discovery-host.mjs'
import { SOURCES, defaultRoots, fileFormatsForPath } from '../lib/discovery/registry.mjs'
import { discoverSessions, clearScanCache, clearInflightScans } from '../lib/discovery.mjs'
import { memoryHost, withDirs } from './_support/discovery-host.mjs'
import { assertToolPairing } from './_support/session-invariants.mjs'
import { freshDshHome, tempDb } from './_support/tmp-db.mjs'
import { makeCtx, chatDef } from './_support/fake-host.mjs'
import { apply } from '../lib/index.mjs'
import { hostAbs } from './_support/host-path.mjs'
import { isMultiSessionFormat } from '../lib/toolkit.mjs'
import { loadImports, resolveRegistryDir } from '../lib/imports.mjs'
import { loadIgnores } from '../lib/ignore.mjs'
import { renderImportText } from '../lib/tools/import-render.mjs'
import { invokeImportRoute } from './_support/index-fixtures.mjs'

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
  assert.deepEqual(qwenDefaultDbPaths('/home/u', { XDG_CONFIG_HOME: '/tmp/xdg' }, 'linux'), [
    '/tmp/xdg/QwenWorkCN/data/agents.db',
    '/tmp/xdg/QwenWork/data/agents.db',
  ])
})

// 失效族（S2）：POSIX 上 APPDATA 被当成数据根。Wine / 兼容层的 Linux 环境带着 APPDATA，
// 于是发现层去一个不存在（或不属于本产品）的根下找库，会话一条也列不出来，用户显式设的
// XDG_CONFIG_HOME 反而被忽略。修复：APPDATA 只在 win32 分支求值，隔离根改用专用变量
// QWENWORK_APPDATA。撤掉修复（POSIX 分支写回 env.APPDATA 优先）时前两条断言必须变红。
test('qwenDefaultDbPaths：POSIX 默认根是 XDG，泄漏进来的 APPDATA 不改写它', () => {
  assert.deepEqual(qwenDefaultDbPaths('/home/u', { APPDATA: '/tmp/isolated-appdata' }, 'linux'), [
    '/home/u/.config/QwenWorkCN/data/agents.db',
    '/home/u/.config/QwenWork/data/agents.db',
  ])
  assert.deepEqual(qwenDefaultDbPaths('/home/u', { APPDATA: '/tmp/isolated-appdata', XDG_CONFIG_HOME: '/tmp/xdg' }, 'linux'), [
    '/tmp/xdg/QwenWorkCN/data/agents.db',
    '/tmp/xdg/QwenWork/data/agents.db',
  ])
})

// 测试/隔离根注入走专用变量（与 deja 侧 DEJA_QWENWORK_APPDATA 同口径），只认绝对路径。
// 肯定式差分：注入生效时两库换到隔离根；不注入、给相对路径或空串时逐字回到默认根。
// win32 的真根仍是 APPDATA（专用变量不得越权），darwin 两个变量都不参与。
test('qwenDefaultDbPaths：QWENWORK_APPDATA 覆盖 POSIX 隔离根，只认绝对路径且不越平台', () => {
  assert.deepEqual(qwenDefaultDbPaths('/home/u', { QWENWORK_APPDATA: '/tmp/isolated-appdata' }, 'linux'), [
    '/tmp/isolated-appdata/QwenWorkCN/data/agents.db',
    '/tmp/isolated-appdata/QwenWork/data/agents.db',
  ])
  assert.deepEqual(qwenDefaultDbPaths('/home/u', { QWENWORK_APPDATA: '/tmp/isolated-appdata', XDG_CONFIG_HOME: '/tmp/xdg' }, 'linux'), [
    '/tmp/isolated-appdata/QwenWorkCN/data/agents.db',
    '/tmp/isolated-appdata/QwenWork/data/agents.db',
  ])
  assert.deepEqual(qwenDefaultDbPaths('/home/u', { QWENWORK_APPDATA: 'isolated-appdata', XDG_CONFIG_HOME: '/tmp/xdg' }, 'linux'), [
    '/tmp/xdg/QwenWorkCN/data/agents.db',
    '/tmp/xdg/QwenWork/data/agents.db',
  ])
  assert.deepEqual(qwenDefaultDbPaths('/home/u', { QWENWORK_APPDATA: '' }, 'linux'), [
    '/home/u/.config/QwenWorkCN/data/agents.db',
    '/home/u/.config/QwenWork/data/agents.db',
  ])
  assert.deepEqual(qwenDefaultDbPaths('C:\\Users\\u', {
    APPDATA: 'C:\\Users\\u\\AppData\\Roaming',
    QWENWORK_APPDATA: '/tmp/isolated-appdata',
  }, 'win32'), [
    'C:\\Users\\u\\AppData\\Roaming\\QwenWorkCN\\data\\agents.db',
    'C:\\Users\\u\\AppData\\Roaming\\QwenWork\\data\\agents.db',
  ])
  assert.deepEqual(qwenDefaultDbPaths('/Users/u', {
    APPDATA: '/tmp/isolated-appdata',
    QWENWORK_APPDATA: '/tmp/other',
  }, 'darwin'), [
    '/Users/u/Library/Application Support/QwenWorkCN/data/agents.db',
    '/Users/u/Library/Application Support/QwenWork/data/agents.db',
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

// 发现层净效果（S2）：Wine / 兼容层的 Linux 环境带着 APPDATA，二代默认根仍须落在 XDG 根——
// 修复前 defaultRoots 会跟随 APPDATA（posix 拼接出 'C:\\wine\\...QwenWorkCN/...' 这种本机不存在的
// 路径），面板一条二代会话都列不出来。撤掉修复时本用例的断言①必须变红。
test('qwen 双代根（Linux + Wine 泄漏 APPDATA）：默认根仍走 XDG，QWENWORK_APPDATA 才换址', () => {
  const descriptor = Object.getOwnPropertyDescriptor(process, 'platform')
  Object.defineProperty(process, 'platform', { value: 'linux' })
  try {
    const home = '/home/tester'
    const env = {
      HOME: home,
      APPDATA: 'C:\\wine\\drive_c\\users\\tester\\AppData\\Roaming',
      XDG_CONFIG_HOME: '/home/tester/.config',
    }
    const roots = defaultRoots({ home, env }).qwen
    assert.equal(roots.length, 3, JSON.stringify(roots))
    // ① 一代 projects 根不变，二代两库并列且都在 XDG 根下（绝不跟随 APPDATA）
    assert.equal(roots[0], join(home, '.qwenworkcn', 'projects'))
    assert.deepEqual(roots.slice(1), [
      '/home/tester/.config/QwenWorkCN/data/agents.db',
      '/home/tester/.config/QwenWork/data/agents.db',
    ], 'Linux 默认根不得跟随泄漏的 APPDATA：' + JSON.stringify(roots))
    // ② 肯定式差分：注入专用变量时 roots 同步移到隔离根（发现层确实透传 env）
    const injected = defaultRoots({ home, env: Object.assign({}, env, { QWENWORK_APPDATA: '/srv/qwen-iso' }) }).qwen
    assert.deepEqual(injected.slice(1), [
      '/srv/qwen-iso/QwenWorkCN/data/agents.db',
      '/srv/qwen-iso/QwenWork/data/agents.db',
    ])
  } finally {
    Object.defineProperty(process, 'platform', descriptor)
  }
})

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

// ── 一代回归（评审 CHANGES_REQUESTED #1 ~ #9）──────────────────────────────────

// 一代转写夹具：~/.qwenworkcn/projects/<slug>/<uuid>.jsonl（Claude 同构）。
function gen1Jsonl(sid, text = 'hello') {
  return [
    JSON.stringify({ type: 'workspace-directories', sessionId: sid, directories: [hostAbs('C:/Users/u/.qwenworkcn/workspace/ws'), hostAbs('E:/demo/proj')] }),
    JSON.stringify({
      type: 'user', sessionId: sid, timestamp: '2026-08-28T08:09:41.457Z', uuid: 'u1', parentUuid: null, isSidechain: false,
      cwd: hostAbs('C:/Users/u/.qwenworkcn/workspace/ws'), humanInput: { text, mode: 'prompt' },
      message: { role: 'user', content: [{ type: 'text', text: '<system-reminder>env</system-reminder>' }] },
    }),
    JSON.stringify({
      type: 'assistant', sessionId: sid, timestamp: '2026-08-28T08:09:50.000Z', uuid: 'a1', parentUuid: 'u1', isSidechain: false,
      cwd: hostAbs('C:/Users/u/.qwenworkcn/workspace/ws'), message: { role: 'assistant', content: [{ type: 'text', text: '好的' }] },
    }),
  ].join('\n') + '\n'
}

test('回归 #1：import_chat qwen 目录没有 agents.db → 回退一代 JSONL 目录批量（2 会话来）且预览同样可用', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-qwen-gen1-dir-'))
  try {
    const p1 = join(root, 'slug-a'); const p2 = join(root, 'slug-b')
    mkdirSync(p1, { recursive: true }); mkdirSync(p2, { recursive: true })
    writeFileSync(join(p1, 'sid-1.jsonl'), gen1Jsonl('sid-1', 'hello'))
    writeFileSync(join(p2, 'sid-2.jsonl'), gen1Jsonl('sid-2', 'world'))
    assert.equal(isMultiSessionFormat('qwen', join(p1, 'sid-1.jsonl')), false)
    const { ctx, persistence } = makeCtx(null, { real: true })
    apply(ctx)
    const def = chatDef(ctx, 'qwen')

    const preview = await def.execute({ path: root, preview: true })
    assert.equal(preview.mode, 'batch')
    assert.equal(preview.total, 2)

    const out = await def.execute({ path: root })
    assert.equal(out.mode, 'batch')
    assert.equal(out.failed, 0)
    assert.equal(persistence.sessions.size, 2, JSON.stringify(out))
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('回归 #2：一代单文件保留「Qwen Work · 话题」标题、导入记录的 format 与落点参数指纹', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-qwen-gen1-file-'))
  try {
    const file = join(root, 'sid-single.jsonl')
    writeFileSync(file, gen1Jsonl('sid-single', 'hello'))
    const { ctx, persistence } = makeCtx(null, { real: true })
    apply(ctx)
    const def = chatDef(ctx, 'qwen')
    const out = await def.execute({ path: file, restamp: true })
    assert.equal(out.status, 'imported', JSON.stringify(out))
    const saved = persistence.sessions.get(out.sessionId)
    const titleEv = saved.events.find((e) => e.type === 'session/title')
    assert.ok(titleEv, '钉了 session/title')
    assert.equal(titleEv.data.title, 'Qwen Work · hello')
    const registry = (await loadImports(resolveRegistryDir())).imports
    const rec = registry[file]
    assert.equal(rec.format, 'qwen', '导入记录保留 format 字段')
    assert.ok(rec.args.includes('"restamp"'), '投放参数（restamp）进参数指纹：record.args=' + rec.args)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('回归 #3：multiSession 按路径区分 .db 与 .jsonl —— 一代会话按整文件隐藏、可删源；二代库仍按会话作用域', async () => {
  const f = makeAgentsDb({
    chats: [{ id: 'chat-a', name: '甲', createdAt: 1000, updatedAt: 2000 }],
    subs: [{ id: 'sub-a', chatId: 'chat-a', sessionId: 'runtime-uuid-a' }],
    msgs: [
      { id: 'm1', chatId: 'chat-a', sequence: 0, role: 'user', createdAt: 1000, parts: [{ type: 'text', text: '问' }] },
      { id: 'm2', chatId: 'chat-a', sequence: 1, role: 'assistant', createdAt: 2000, parts: [{ type: 'text', text: '答' }] },
    ],
  })
  const root = mkdtempSync(join(tmpdir(), 'dsh-qwen-gen1-panel-'))
  try {
    const projects = join(root, '.qwenworkcn', 'projects')
    mkdirSync(join(projects, 'slug'), { recursive: true })
    const file = join(projects, 'slug', 'gen1-sid.jsonl')
    writeFileSync(file, gen1Jsonl('gen1-sid', 'hi'))
    assert.equal(isMultiSessionFormat('qwen', file), false, '一代 .jsonl 不是一库多会话')
    assert.equal(isMultiSessionFormat('qwen', f.path), true, '二代 agents.db 是一库多会话')

    const { ctx, webRoutes } = makeCtx(null, { real: true })
    apply(ctx)
    const call = (path, body) => invokeImportRoute(webRoutes.find((r) => r.path === path), body)
    const scan = async (path) => {
      const out = []
      for (let after = 0, i = 0; i < 100; i++) {
        const { data } = await call('/api-import/sessions', { source: 'qwen', query: '', path, epoch: 0, after })
        out.push(...data.sessions)
        after = data.cursor
        if (data.done) return out
        await new Promise((r) => setTimeout(r, 5))
      }
      throw new Error('scan did not finish')
    }

    const rows = await scan(projects)
    assert.equal(rows.length, 1)
    assert.equal(rows[0].sourcePath, file)

    // (a) 隐藏一代会话：整文件键（不是 <path>#sessions:<id>）→ 复扫不回来
    const hidden = await call('/api-import/hide', { items: [{ source: 'qwen', sourcePath: file, sessionId: 'gen1-sid' }] })
    assert.equal(hidden.data.hidden, 1, JSON.stringify(hidden.data))
    const ignores = await loadIgnores(resolveRegistryDir())
    assert.ok(ignores.sources[file], '整文件键：' + JSON.stringify(Object.keys(ignores.sources)))
    for (const k of Object.keys(ignores.sources)) assert.ok(!k.includes('#sessions:'), '一代不该写会话级键：' + k)
    clearScanCache()
    assert.equal((await scan(projects)).length, 0, '隐藏后复扫不再出现')
    const back = await call('/api-import/unhide', { items: [{ source: 'qwen', sourcePath: file, sessionId: 'gen1-sid' }] })
    assert.equal(back.data.unhidden, 1)

    // (b) 删源：一代文件进到「仅默认数据根可删」这层（不是被当一库多会话拒绝）
    const del = await call('/api-import/delete-source', { confirm: true, items: [{ source: 'qwen', sourcePath: file, sessionId: 'gen1-sid' }] })
    assert.equal(del.data.results[0].status, 'refused')
    assert.match(del.data.results[0].error, /default data location/)
    assert.doesNotMatch(del.data.results[0].error, /many sessions/)

    // 二代库行仍按会话作用域：整库删除被拒
    const dbRows = await scan(f.path)
    assert.equal(dbRows.length, 1)
    const delDb = await call('/api-import/delete-source', { confirm: true, items: [{ source: 'qwen', sourcePath: f.path, sessionId: 'chat-a' }] })
    assert.equal(delDb.data.results[0].status, 'refused')
    assert.match(delDb.data.results[0].error, /many sessions/)
  } finally {
    f.cleanup()
    rmSync(root, { recursive: true, force: true })
  }
})

// ── 建议项（#4 ~ #9）──────────────────────────────────────────────────────────

test('#4 图片读取加固：UNC 拒绝、按魔数校验（声明不符/非图片拒绝）、stat 先行上限', async () => {
  const png = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex')
  const mk = (data) => chatJson({ messages: [
    { id: 'u1', role: 'user', createdAt: 100, parts: [{ type: 'data-image', data }, { type: 'text', text: '看图' }] },
    { id: 'a1', role: 'assistant', createdAt: 110, parts: [{ type: 'text', text: '好' }] },
  ] })
  let calls = 0
  const spy = (bytes) => () => { calls++; return bytes }

  const unc = convertQwenChatJson(mk({ url: '\\\\server\\share\\pic.png', mediaType: 'image/png' }), { imageResolver: spy(png) })
  assert.equal(calls, 0, 'UNC 路径不调用读取')
  assert.equal(unc.imagesDegraded, 1)

  const fake = convertQwenChatJson(mk({ url: 'E:/demo/fake.png', mediaType: 'image/png' }), { imageResolver: spy(Buffer.from('not an image at all')) })
  assert.equal(fake.imagesDegraded, 1, '声明 image/png 但魔数不符 → 拒绝')

  const mismatch = convertQwenChatJson(mk({ url: 'E:/demo/mis.png', mediaType: 'image/jpeg' }), { imageResolver: spy(png) })
  assert.equal(mismatch.imagesDegraded, 1, '声明 jpeg 但魔数是 png → 拒绝')
  assert.ok(!JSON.stringify(mismatch.events).includes('"type":"image"'))

  const good = convertQwenChatJson(mk({ url: 'E:/demo/ok.png', mediaType: 'image/png' }), { imageResolver: spy(png) })
  assert.equal(good.imagesDegraded, undefined)

  // stat 先行：超过上限的文件不读
  const dir = mkdtempSync(join(tmpdir(), 'dsh-qwen-img-'))
  try {
    const big = join(dir, 'big.png')
    const fd = openSync(big, 'w'); truncateSync(big, MAX_IMAGE_FILE_BYTES + 1); closeSync(fd)
    assert.equal(qwenImageResolver(dir)(big), null, '超限文件 stat 阶段就拒绝')
    assert.equal(qwenImageResolver(dir)(join(dir, 'missing.png')), null)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('#5 丢失信息上报：parts 解析失败计数（unparsableParts）与 unknownParts 进公开结果', async () => {
  const f = makeAgentsDb({
    chats: [{ id: 'chat-a', name: '甲', createdAt: 1000, updatedAt: 2000 }],
    subs: [{ id: 'sub-a', chatId: 'chat-a', sessionId: 'uuid-a' }],
    msgs: [
      { id: 'm1', chatId: 'chat-a', sequence: 0, role: 'user', createdAt: 1000, parts: [{ type: 'text', text: '问' }] },
      { id: 'm2', chatId: 'chat-a', sequence: 1, role: 'assistant', createdAt: 2000, parts: 'not-json' },
      { id: 'm3', chatId: 'chat-a', sequence: 2, role: 'assistant', createdAt: 3000, parts: [{ type: 'text', text: '答' }, { type: 'mystery' }] },
    ],
  })
  try {
    assert.equal(readQwenDb(f.path)[0].unparsableParts, 1)
    const { ctx } = makeCtx({})
    apply(ctx)
    const def = chatDef(ctx, 'qwen')
    const out = await def.execute({ path: f.path })
    const item = out.results[0]
    assert.equal(item.unparsableParts, 1, JSON.stringify(item))
    assert.equal(item.unknownParts, 1, JSON.stringify(item))
    assert.deepEqual(validateJsonSchemaValue(def.output.schema, out), [], '计数已进输出 schema')
    const preview = await def.execute({ path: f.path, preview: true })
    assert.match(JSON.stringify(preview.results[0]), /unparsableParts/)
  } finally { f.cleanup() }
})

test('#6 工具报错：AI SDK v5 output-error 只给 errorText → 结果文本取 errorText', () => {
  const out = convertQwenChatJson(chatJson({
    messages: [
      { id: 'u1', role: 'user', createdAt: 100, parts: [{ type: 'text', text: '跑一下' }] },
      { id: 'a1', role: 'assistant', createdAt: 110, parts: [
        { type: 'tool-Bash', toolCallId: 'call-e', toolName: 'Bash', state: 'output-error', input: { command: 'false' }, errorText: 'command failed: exit 1' },
      ] },
    ],
  }))
  const results = out.events.filter((e) => e.type === 'tool/result')
  assert.equal(results.length, 1)
  assert.equal(results[0].data.message.content[0].content[0].text, 'command failed: exit 1')
  assert.equal(results[0].data.message.content[0].isError, true)
})

test('#7 一个 chat 多个 sub_chats：summary runtimeIds 全列出、消息按 sub_chat 分组排序', () => {
  const f = makeAgentsDb({
    chats: [{ id: 'chat-a', name: '甲', createdAt: 1000, updatedAt: 2000 }],
    subs: [
      { id: 'sub-a', chatId: 'chat-a', sessionId: 'runtime-a', createdAt: 1 },
      { id: 'sub-b', chatId: 'chat-a', sessionId: 'runtime-b', createdAt: 2 },
    ],
    msgs: [
      { id: 'a1', chatId: 'chat-a', subChatId: 'sub-a', sequence: 0, role: 'user', createdAt: 1000, parts: [{ type: 'text', text: 'A 问' }] },
      { id: 'a2', chatId: 'chat-a', subChatId: 'sub-a', sequence: 1, role: 'assistant', createdAt: 1002, parts: [{ type: 'text', text: 'A 答' }] },
      { id: 'b1', chatId: 'chat-a', subChatId: 'sub-b', sequence: 0, role: 'user', createdAt: 1001, parts: [{ type: 'text', text: 'B 问' }] },
      { id: 'b2', chatId: 'chat-a', subChatId: 'sub-b', sequence: 1, role: 'assistant', createdAt: 1003, parts: [{ type: 'text', text: 'B 答' }] },
    ],
  })
  try {
    assert.deepEqual(readQwenDbSummaries(f.path)[0].runtimeIds, ['runtime-a', 'runtime-b'])
    const msgs = readQwenDb(f.path)[0].messages
    assert.deepEqual(msgs.map((m) => m.id), ['a1', 'a2', 'b1', 'b2'], '按 sub_chat 分组，不让重数的 sequence 交错')
  } finally { f.cleanup() }
})

test('#8 显式扫描目录有效：discoverSessions 指向含 agents.db 的数据目录（如 QwenWorkCN/data）', async () => {
  const f = makeAgentsDb()
  try {
    const dh = makeDiscoveryHost({ fs: { resolve: async (p) => p, stat: async () => null } })
    const host = memoryHost(withDirs(f.dir, new Map([
      [f.path, { type: 'file', text: 'SQLite format 3', mtimeMs: 1786000003000 }],
    ])))
    host.dbSessions = (kind, dbPath) => dh.readSessions(kind, dbPath)
    const out = await discoverSessions({ path: f.dir, format: 'qwen', host, imports: {}, cache: new Map() })
    assert.equal(out.total, 1, '显式扫描目录应发现 agents.db 的会话')
    assert.equal(out.sessions[0].sessionId, 'chat-a')
  } finally { f.cleanup() }
})

test('#9 代际去重：两代共存时库已收录的每个 sub_chat 一代转写都不再重复列出', async () => {
  const f = makeAgentsDb({
    chats: [{ id: 'chat-a', name: '甲', createdAt: 1000, updatedAt: 2000 }],
    subs: [
      { id: 'sub-a', chatId: 'chat-a', sessionId: 'runtime-a', createdAt: 1 },
      { id: 'sub-b', chatId: 'chat-a', sessionId: 'runtime-b', createdAt: 2 },
    ],
    msgs: [
      { id: 'm1', chatId: 'chat-a', sequence: 0, role: 'user', createdAt: 1000, parts: [{ type: 'text', text: '问' }] },
      { id: 'm2', chatId: 'chat-a', sequence: 1, role: 'assistant', createdAt: 2000, parts: [{ type: 'text', text: '答' }] },
    ],
  })
  const root = mkdtempSync(join(tmpdir(), 'dsh-qwen-dedupe-'))
  try {
    const projects = join(root, '.qwenworkcn', 'projects')
    mkdirSync(join(projects, 'slug'), { recursive: true })
    for (const sid of ['runtime-a', 'runtime-b', 'only-gen1']) {
      writeFileSync(join(projects, 'slug', sid + '.jsonl'), gen1Jsonl(sid, 'q-' + sid))
    }
    const dbPath = qwenDefaultDbPaths()[0]
    const files = new Map([[dbPath, { type: 'file', text: 'SQLite format 3', mtimeMs: 1786000003000 }]])
    for (const sid of ['runtime-a', 'runtime-b', 'only-gen1']) {
      files.set(join(projects, 'slug', sid + '.jsonl'), { type: 'file', text: gen1Jsonl(sid, 'q-' + sid), mtimeMs: 1786000002000 })
    }
    const host = memoryHost(withDirs(projects, files))
    const summaries = readQwenDbSummaries(f.path).map((s) => ({
      id: s.id, title: s.title, directory: s.directory, runtimeIds: s.runtimeIds,
      createdAt: s.createdAt, lastActiveAt: s.lastActiveAt,
    }))
    host.dbSessions = (kind) => (kind === 'qwen' ? summaries : null)

    const out = await discoverSessions({ path: projects, format: 'qwen', host, imports: {}, cache: new Map() })
    assert.equal(out.total, 1, JSON.stringify(out.sessions.map((s) => s.sessionId)))
    assert.equal(out.sessions[0].sessionId, 'only-gen1')
  } finally {
    f.cleanup()
    rmSync(root, { recursive: true, force: true })
  }
})


// ── 审计回归：降级计数进人类可读文案 / 坏库大声报错 / 指纹键不重复 ──────────────

test('审计回归：unknownParts / unparsableParts 进 import 结果的可读文案', async () => {
  const f = makeAgentsDb({
    chats: [{ id: 'chat-a', name: '甲', createdAt: 1000, updatedAt: 2000 }],
    subs: [{ id: 'sub-a', chatId: 'chat-a', sessionId: 'uuid-a' }],
    msgs: [
      { id: 'm1', chatId: 'chat-a', sequence: 0, role: 'user', createdAt: 1000, parts: [{ type: 'text', text: '问' }] },
      { id: 'm2', chatId: 'chat-a', sequence: 1, role: 'assistant', createdAt: 2000, parts: 'not-json' },
      { id: 'm3', chatId: 'chat-a', sequence: 2, role: 'assistant', createdAt: 3000, parts: [{ type: 'text', text: '答' }, { type: 'mystery' }] },
    ],
  })
  try {
    const { ctx } = makeCtx({})
    apply(ctx)
    const def = chatDef(ctx, 'qwen')
    // 预览路径：逐条明细带 detailsNote → 两个计数必须出现在人话里
    const preview = await def.execute({ path: f.path, preview: true })
    const previewText = renderImportText(preview, { sourceLabel: 'Qwen Work' })
    assert.match(previewText, /未知 part/, '未知 part 计数要在文案里说出来')
    assert.match(previewText, /parts 解析失败/, 'parts 解析失败计数要在文案里说出来')
    // 单文件（.jsonl）路径：detailsNote 直接进结果文案
    const single = renderImportText({ mode: 'single', status: 'imported', sessionId: 'x', unknownParts: 2, unparsableParts: 1 }, { sourceLabel: 'Qwen Work' })
    assert.match(single, /未知 part 2 个/)
    assert.match(single, /parts 解析失败的消息 1 条/)
  } finally { f.cleanup() }
})

test('审计回归：目录里的 agents.db 存在但不是千问库 → 大声报错，不静默退到一代 JSONL', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-qwen-baddb-'))
  const dbPath = join(root, 'agents.db')
  // 不是 SQLite、也不是千问 schema：必须报错，不能当成「0 个会话」
  writeFileSync(dbPath, 'not a sqlite file')
  try {
    const { ctx } = makeCtx({})
    apply(ctx)
    await assert.rejects(
      () => importQwenDbDirectory(ctx, { displayPath: root }, {}),
      (err) => /qwen db 不可用/.test(err.message),
      '坏库必须大声报错',
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('B1 计数口径一致：只含非 user/assistant 行的 chat 既不进摘要也不进会话（与 readQwenDb 同角色过滤）', () => {
  // 千问库里一条会话的消息行都是非导入角色（如 system / 内部事件行）：
  // readQwenDb 只保留 user/assistant → 该 chat 无可导入正文。
  // 摘要口径若用 COUNT(*)（全角色）就会把它列进面板（计入 total），并且它的
  // sub_chats.session_id 进入代际去重的 covered 集，反而把真实存在的一代同名转写
  // 误过滤掉——净效果是「面板有这条、导入出 0 轮、真身一代还被吞」。
  // deja B 节 storeNeedsSQLite3+SkipReason 双缺同族：列出口径必须与解析口径一致。
  const f = makeAgentsDb({
    chats: [
      { id: 'chat-real', name: '真会话', createdAt: 1000, updatedAt: 2000 },
      { id: 'chat-sys', name: '纯系统行', createdAt: 1000, updatedAt: 2000 },
    ],
    subs: [
      { id: 'sub-real', chatId: 'chat-real', sessionId: 'uuid-real' },
      { id: 'sub-sys', chatId: 'chat-sys', sessionId: 'uuid-sys' },
    ],
    msgs: [
      { id: 'r1', chatId: 'chat-real', subChatId: 'sub-real', sequence: 0, role: 'user', createdAt: 1000, parts: [{ type: 'text', text: '问' }] },
      { id: 'r2', chatId: 'chat-real', subChatId: 'sub-real', sequence: 1, role: 'assistant', createdAt: 2000, parts: [{ type: 'text', text: '答' }] },
      // chat-sys 只有非导入角色的行（system / 内部事件），readQwenDb 会全部滤掉
      { id: 's1', chatId: 'chat-sys', subChatId: 'sub-sys', sequence: 0, role: 'system', createdAt: 1000, parts: [{ type: 'text', text: 'sys' }] },
      { id: 's2', chatId: 'chat-sys', subChatId: 'sub-sys', sequence: 1, role: 'tool', createdAt: 2000, parts: [{ type: 'text', text: 'tool' }] },
    ],
  })
  try {
    const sessions = readQwenDb(f.path)
    // 解析侧：chat-sys 无 user/assistant 行 → 不产出会话
    assert.deepEqual(sessions.map((s) => s.id), ['chat-real'], 'readQwenDb 只收有 user/assistant 行的会话')
    // 摘要侧必须与解析侧同口径：不得把 chat-sys 列进面板
    const sum = readQwenDbSummaries(f.path)
    assert.deepEqual(sum.map((s) => s.id), ['chat-real'], '摘要计数口径必须与导入解析同角色过滤，否则面板列出导不出的幽灵会话并吞掉其一代转写')
  } finally { f.cleanup() }
})

test('B1 代际去重连锁：纯系统行 chat 的 session_id 不得进入 covered 集吞掉一代转写', async () => {
  // 与 #9 同骨架,但二代库里那条会话只有非导入角色行:它不该被摘要列出,
  // 于是它的 sub_chats.session_id 也不该被 qwenRuntimeIds 收进 covered 集,
  // 否则同名的一代真实转写会被误过滤。
  const f = makeAgentsDb({
    chats: [{ id: 'chat-sys', name: '纯系统行', createdAt: 1000, updatedAt: 2000 }],
    subs: [{ id: 'sub-sys', chatId: 'chat-sys', sessionId: 'uuid-sys' }],
    msgs: [
      { id: 's1', chatId: 'chat-sys', subChatId: 'sub-sys', sequence: 0, role: 'system', createdAt: 1000, parts: [{ type: 'text', text: 'sys' }] },
    ],
  })
  const root = mkdtempSync(join(tmpdir(), 'dsh-qwen-sysdedupe-'))
  try {
    const projects = join(root, '.qwenworkcn', 'projects')
    mkdirSync(join(projects, 'slug'), { recursive: true })
    // 一代存在与二代 session_id 同名的真实转写
    const sid = 'uuid-sys'
    writeFileSync(join(projects, 'slug', sid + '.jsonl'), gen1Jsonl(sid, 'q-' + sid))
    const dbPath = qwenDefaultDbPaths()[0]
    const files = new Map([[dbPath, { type: 'file', text: 'SQLite format 3', mtimeMs: 1786000003000 }]])
    files.set(join(projects, 'slug', sid + '.jsonl'), { type: 'file', text: gen1Jsonl(sid, 'q-' + sid), mtimeMs: 1786000002000 })
    const host = memoryHost(withDirs(projects, files))
    const summaries = readQwenDbSummaries(f.path).map((s) => ({
      id: s.id, title: s.title, directory: s.directory, runtimeIds: s.runtimeIds,
      createdAt: s.createdAt, lastActiveAt: s.lastActiveAt,
    }))
    host.dbSessions = (kind) => (kind === 'qwen' ? summaries : null)

    const out = await discoverSessions({ path: projects, format: 'qwen', host, imports: {}, cache: new Map() })
    // 修复后:二代无正文会话不进摘要 → 它的一代转写正常作为一代条目产出(1 条)
    assert.deepEqual(out.sessions.map((s) => s.sessionId), [sid],
      '纯系统行的二代会话不得进摘要,也不得用其 session_id 吞掉一代同名转写')
  } finally {
    f.cleanup()
    rmSync(root, { recursive: true, force: true })
  }
})

// ── 两代并存矩阵 / 深度审计回归（全合成）──────────────────────────────────────

// 矩阵夹具：一代 projects/<slug>/<uuid>.jsonl 与二代 agents.db 同根目录（分处 projects/ 与 data/）。
// 只写结构/合成正文，不读用户真实库。
function gen1DirWithDb(f, root, sids) {
  const projects = join(root, '.qwenworkcn', 'projects')
  mkdirSync(join(projects, 'slug'), { recursive: true })
  mkdirSync(join(root, 'data'), { recursive: true })
  for (const sid of sids) writeFileSync(join(projects, 'slug', sid + '.jsonl'), gen1Jsonl(sid, 'q-' + sid))
  const dbPath = join(root, 'data', 'agents.db')
  copyFileSync(f.path, dbPath)
  return { projects, dbPath }
}

function qwenDiscoveryHost(projects, files, summaries) {
  // 让 qwenRuntimeIds 的双默认库与夹具同址：与 import 侧一样注入隔离根——Windows 走 APPDATA
  // （win32 分支只认它），POSIX 走 QWENWORK_APPDATA（那里 APPDATA 不再参与默认根）。两库都
  // 落在临时根，绝不会读到用户真实库。
  const root = join(projects, '..', 'appdata')
  const prev = { APPDATA: process.env.APPDATA, QWENWORK_APPDATA: process.env.QWENWORK_APPDATA }
  process.env.APPDATA = root
  process.env.QWENWORK_APPDATA = root
  const [cnPath, intlPath] = qwenDefaultDbPaths(homedir(), process.env)
  files.set(cnPath, { type: 'file', text: 'SQLite format 3', mtimeMs: 1786000003000 })
  files.set(intlPath, { type: 'file', text: 'SQLite format 3', mtimeMs: 1786000003000 })
  const host = memoryHost(withDirs(projects, files))
  host.dbSessions = (kind) => (kind === 'qwen' ? summaries : null)
  return { host, restoreEnv: () => {
    for (const key of ['APPDATA', 'QWENWORK_APPDATA']) {
      if (prev[key] === undefined) delete process.env[key]; else process.env[key] = prev[key]
    }
  } }
}

test('矩阵 1：一代 jsonl + 二代 db 同根目录 → 未迁移一代与二代并存、已迁移 runtimeIds 不重复', async () => {
  const f = makeAgentsDb({
    chats: [{ id: 'chat-a', name: '甲', createdAt: 1000, updatedAt: 2000 }],
    subs: [
      { id: 'sub-a', chatId: 'chat-a', sessionId: 'runtime-a', createdAt: 1 },
      { id: 'sub-b', chatId: 'chat-a', sessionId: 'runtime-b', createdAt: 2 },
    ],
    msgs: [
      { id: 'm1', chatId: 'chat-a', sequence: 0, role: 'user', createdAt: 1000, parts: [{ type: 'text', text: '问' }] },
      { id: 'm2', chatId: 'chat-a', sequence: 1, role: 'assistant', createdAt: 2000, parts: [{ type: 'text', text: '答' }] },
    ],
  })
  const root = mkdtempSync(join(tmpdir(), 'dsh-qwen-matrix-'))
  try {
    const { projects, dbPath } = gen1DirWithDb(f, root, ['runtime-a', 'runtime-b', 'only-gen1'])
    const files = new Map([
      [dbPath, { type: 'file', text: 'SQLite format 3', mtimeMs: 1786000003000 }],
      // data/ 是 dbPath 所在目录，与 projects/ 的祖先不同，需各自补目录节点
      [join(root, 'data'), { type: 'dir' }],
      [join(projects, 'slug', 'runtime-a.jsonl'), { type: 'file', text: gen1Jsonl('runtime-a', 'q-runtime-a'), mtimeMs: 1786000002000 }],
      [join(projects, 'slug', 'runtime-b.jsonl'), { type: 'file', text: gen1Jsonl('runtime-b', 'q-runtime-b'), mtimeMs: 1786000002000 }],
      [join(projects, 'slug', 'only-gen1.jsonl'), { type: 'file', text: gen1Jsonl('only-gen1', 'q-only-gen1'), mtimeMs: 1786000002000 }],
    ])
    const { host, restoreEnv } = qwenDiscoveryHost(projects, files, readQwenDbSummaries(dbPath))
    try {
      // 显式扫二代数据目录：得到 chat-a
      const g2 = await discoverSessions({ path: join(root, 'data'), format: 'qwen', host, imports: {}, cache: new Map() })
      assert.deepEqual(g2.sessions.map((s) => s.sessionId), ['chat-a'])
      assert.equal(g2.sessions[0].sourcePath, dbPath)
      // 显式扫一代 projects 根：runtimeIds 两个都覆盖，只留 only-gen1
      const g1 = await discoverSessions({ path: projects, format: 'qwen', host, imports: {}, cache: new Map() })
      assert.deepEqual(g1.sessions.map((s) => s.sessionId), ['only-gen1'], JSON.stringify(g1.sessions))
    } finally { restoreEnv() }
    // 面板 multiSession 按路径区分两代
    assert.equal(isMultiSessionFormat('qwen', dbPath), true)
    assert.equal(isMultiSessionFormat('qwen', join(projects, 'slug', 'only-gen1.jsonl')), false)
  } finally {
    f.cleanup(); rmSync(root, { recursive: true, force: true })
  }
})

test('矩阵 2：同会话两代都有（runtimeIds 覆盖）→ 一代转写被过滤，不重复列出', async () => {
  const f = makeAgentsDb({
    chats: [{ id: 'chat-a', name: '甲', createdAt: 1000, updatedAt: 2000 }],
    subs: [{ id: 'sub-a', chatId: 'chat-a', sessionId: 'runtime-a' }],
    msgs: [
      { id: 'm1', chatId: 'chat-a', sequence: 0, role: 'user', createdAt: 1000, parts: [{ type: 'text', text: '问' }] },
      { id: 'm2', chatId: 'chat-a', sequence: 1, role: 'assistant', createdAt: 2000, parts: [{ type: 'text', text: '答' }] },
    ],
  })
  const root = mkdtempSync(join(tmpdir(), 'dsh-qwen-matrix2-'))
  try {
    const { projects, dbPath } = gen1DirWithDb(f, root, ['runtime-a'])
    const files = new Map([
      [dbPath, { type: 'file', text: 'SQLite format 3', mtimeMs: 1786000003000 }],
      [join(projects, 'slug', 'runtime-a.jsonl'), { type: 'file', text: gen1Jsonl('runtime-a', 'q-runtime-a'), mtimeMs: 1786000002000 }],
    ])
    const { host, restoreEnv } = qwenDiscoveryHost(projects, files, readQwenDbSummaries(dbPath))
    try {
      const out = await discoverSessions({ path: projects, format: 'qwen', host, imports: {}, cache: new Map() })
      assert.equal(out.total, 0, '已迁移进二代的一代转写必须被过滤掉')
    } finally { restoreEnv() }
  } finally {
    f.cleanup(); rmSync(root, { recursive: true, force: true })
  }
})

test('矩阵 3：只有二代 db（无一代目录）→ 真实编排导入逐会话落盘、预览 0 副作用、重导幂等', async () => {
  const f = makeAgentsDb()
  try {
    const { ctx, persistence } = makeCtx({})
    apply(ctx)
    const def = chatDef(ctx, 'qwen')
    const pv = await def.execute({ path: f.path, preview: true })
    assert.equal(pv.results.length, 1)
    assert.equal(pv.results[0].turns, 1)
    assert.equal(persistence.sessions.size, 0)
    const out = await def.execute({ path: f.path })
    assert.equal(out.results.filter((r) => r.status === 'imported').length, 1, JSON.stringify(out))
    assert.equal(persistence.sessions.size, 1)
    const again = await def.execute({ path: f.path })
    assert.equal(again.alreadyImported, 1, '重导幂等')
    assert.equal(persistence.sessions.size, 1)
  } finally { f.cleanup() }
})

test('深度审计：sequence 两种归属假设在合成样本上均不交错（per-chat 与 per-sub_chat）', () => {
  // 假设 A（per-sub_chat，各自从 0 起）：#7 已覆盖；此处覆盖 B（per-chat 全局递增，
  // 但两个 sub_chat 的消息交错写入）——两种假设下都应组按 (created_at,id)、组内按 (sequence,created_at)。
  const f = makeAgentsDb({
    chats: [{ id: 'chat-a', name: '甲', createdAt: 1000, updatedAt: 2000 }],
    subs: [
      { id: 'sub-a', chatId: 'chat-a', sessionId: 'runtime-a', createdAt: 1 },
      { id: 'sub-b', chatId: 'chat-a', sessionId: 'runtime-b', createdAt: 2 },
    ],
    msgs: [
      { id: 'a1', chatId: 'chat-a', subChatId: 'sub-a', sequence: 0, role: 'user', createdAt: 1000, parts: [{ type: 'text', text: 'A0' }] },
      { id: 'b1', chatId: 'chat-a', subChatId: 'sub-b', sequence: 1, role: 'user', createdAt: 1001, parts: [{ type: 'text', text: 'B1' }] },
      { id: 'a2', chatId: 'chat-a', subChatId: 'sub-a', sequence: 2, role: 'assistant', createdAt: 1002, parts: [{ type: 'text', text: 'A2' }] },
      { id: 'b2', chatId: 'chat-a', subChatId: 'sub-b', sequence: 3, role: 'assistant', createdAt: 1003, parts: [{ type: 'text', text: 'B3' }] },
    ],
  })
  try {
    const runtimeIds = readQwenDbSummaries(f.path)[0].runtimeIds
    const msgs = readQwenDb(f.path)[0].messages
    assert.deepEqual(runtimeIds, ['runtime-a', 'runtime-b'])
    assert.deepEqual(msgs.map((m) => m.id), ['a1', 'a2', 'b1', 'b2'])
    const subOf = new Map([['a1', 'runtime-a'], ['a2', 'runtime-a'], ['b1', 'runtime-b'], ['b2', 'runtime-b']])
    assert.equal(subOf.get(msgs[0].id), runtimeIds[0], '消息分组顺序与 runtimeIds 排序同源')
  } finally { f.cleanup() }
})

test('深度审计：qwenImageResolver 先 stat 拒超限、真 PNG 按字节读全', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-qwen-fd-'))
  try {
    const big = join(dir, 'grow.png')
    const fd0 = openSync(big, 'w'); truncateSync(big, MAX_IMAGE_FILE_BYTES + 1); closeSync(fd0)
    assert.equal(qwenImageResolver(dir)(big), null, '超限文件 stat 阶段就拒，不分配缓冲')
    const png = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex')
    const ok = join(dir, 'ok.png'); writeFileSync(ok, png)
    assert.deepEqual(qwenImageResolver(dir)(ok), png)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('深度审计：output-error 优先取 output/result，仅缺失时取 errorText，isError 保持', () => {
  const run = (part) => convertQwenChatJson(chatJson({ messages: [
    { id: 'u1', role: 'user', createdAt: 100, parts: [{ type: 'text', text: '问' }] },
    { id: 'a1', role: 'assistant', createdAt: 110, parts: [part] },
  ] }))
  const resultOf = (out) => out.events.find((e) => e.type === 'tool/result').data.message.content[0]
  const both = run({ type: 'tool-Bash', toolCallId: 'c1', toolName: 'Bash', state: 'output-error', input: {}, output: { isError: true, error: 'output-wins' }, errorText: 'fallback' })
  assert.equal(resultOf(both).content[0].text, JSON.stringify({ isError: true, error: 'output-wins' }))
  assert.equal(resultOf(both).isError, true)
  const resultField = run({ type: 'tool-Bash', toolCallId: 'c1', toolName: 'Bash', state: 'output-error', input: {}, result: 'result-wins', errorText: 'fallback' })
  assert.equal(resultOf(resultField).content[0].text, 'result-wins')
  const fallback = run({ type: 'tool-Bash', toolCallId: 'c1', toolName: 'Bash', state: 'output-error', input: {}, errorText: 'only-errorText' })
  assert.equal(resultOf(fallback).content[0].text, 'only-errorText')
  assert.equal(resultOf(fallback).isError, true)
})
