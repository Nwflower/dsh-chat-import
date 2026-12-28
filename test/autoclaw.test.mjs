// test/autoclaw.test.mjs — AutoClaw（zwork 桌面端）导入源的三层测试：
// 转换器单测 / SQLite 读取器与发现层单测 / import_chat 工具层集成（假宿主 + 真实临时库）。
// 所有夹具均为合成数据，字段形状来自本机 runtime.sqlite 实测（见 dev/ 审计报告），
// 不掺任何真实会话正文、文件名或凭据。
import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { DatabaseSync } from 'node:sqlite'
import { validateJsonSchemaValue } from '@deepseek-ai/dsh-tools'
import { convertAutoclawJson, autoclawUserDataDirs, AUTOCLAW_DB_NAME, AUTOCLAW_CHANNEL_DIRS } from '../lib/convert/autoclaw.mjs'
import { joinForPlatform } from '../lib/convert/util.mjs'
import { readAutoclawDb, readAutoclawDbSummaries, autoclawDbTargets } from '../lib/sources/autoclaw.mjs'
import { autoclawSource } from '../lib/discovery/sqlite.mjs'
import { discoverSessions, clearScanCache, clearInflightScans, defaultRoots, FORMATS } from '../lib/discovery.mjs'
import { DB_SUMMARY_FORMATS } from '../lib/discovery-host.mjs'
import { apply } from '../lib/index.mjs'
import { hostAbs } from './_support/host-path.mjs'
import { makeCtx, chatDef } from './_support/fake-host.mjs'
import { diskHost } from './_support/discovery-host.mjs'
import { assertEnvelopeHygiene } from './_support/envelope.mjs'
import { freshDshHome } from './_support/tmp-db.mjs'
import { DEGRADED_COUNT_FIELDS, BATCH_ITEM_FIELDS } from '../lib/import-batch.mjs'

beforeEach(() => {
  process.env.DSH_HOME = freshDshHome('dsh-home-')
  clearScanCache()
  clearInflightScans()
})

const SID = '11111111-2222-4333-8444-555555555555'
const SID2 = '66666666-7777-4888-8999-aaaaaaaaaaaa'
const RUN = 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff'
const RUN2 = '12345678-1234-4123-8123-123456789abc'
const CWD = hostAbs('D:/demo/synthetic-proj')
const T0 = 1790000000000
const ISO = (ms) => new Date(ms).toISOString()
const P = (schemaVersion, producer, data) => ({ schemaVersion, producer, data })

// 合成 neutral-session-entry-v2 行（形状照真实样本：payload 三键 + data 内字段）
function entry(seq, type, data, { runId = RUN, time = T0 + seq * 1000, entryId = `${runId}:${type}:${seq}` } = {}) {
  return {
    seq,
    entryId,
    runId,
    type,
    time,
    data,
  }
}

const V2 = 'neutral-session-entry-v2'
const PRODUCER = 'zwork:worker:zcode@0.1.0'

// 一条完整「人类提问 + 工具调用 + 最终答复」的会话，含源端三类物化投影与宿主注入。
function syntheticSession() {
  return {
    id: SID,
    title: '合成会话标题',
    cwd: CWD,
    createdAt: ISO(T0),
    runs: [{ runId: RUN, status: 'completed' }],
    entries: [
      entry(1, 'request', { text: '帮我检查合成项目', effectivePrompt: '帮我检查合成项目\n\nAttached files (use read when needed):\n- notes.txt (text/plain, 12 bytes): .zwork/attachments/a/notes.txt', model: { model: 'zai_glm-5.3-flash' }, thinkingLevel: 'high' }, { entryId: `${RUN}:request` }),
      entry(2, 'attachment', { attachment: { kind: 'staged', mediaType: 'text/plain', name: 'notes.txt', byteLength: 12, contentDigest: 'sha256:abcd', workspacePath: '.zwork/attachments/a/notes.txt', revision: 'r1' } }, { entryId: `${RUN}:attachment:0` }),
      entry(3, 'resource', { kind: 'host_context', content: 'Host context text (synthetic)' }, { entryId: `${RUN}:resource:host_context:1` }),
      entry(4, 'reasoning', { text: '先读文件', startedAt: ISO(T0 + 4000), model: { model: 'zai_glm-5.3-flash' } }, { entryId: `${RUN}:model:step-1:attempt:0:reasoning` }),
      entry(5, 'assistant', {
        text: '',
        content: [{ type: 'reasoning', text: '先读文件', signature: 'sig-1', signatureProducer: 'p' }, { type: 'text', text: '' }],
        toolCalls: [{ id: 'call_1', name: 'read', input: { path: 'notes.txt' } }],
        model: { model: 'zai_glm-5.3-flash' },
        finishReason: 'tool-calls',
        thinkingLevel: 'high',
        usage: { input: 100, output: 20, cacheRead: 10, cacheWrite: 0, contextTokens: 110, compactAtTokens: 900000, windowTokens: 1048576, llmMs: 320, decodeMs: 200, ttftMs: 90, ttftSteps: 1, toolMs: 0 },
        startedAt: ISO(T0 + 4500),
      }, { entryId: `${RUN}:model:step-1:attempt:0:assistant` }),
      entry(6, 'tool_call', { toolCallId: 'call_1', toolName: 'read', input: { path: 'notes.txt' } }, { entryId: `${RUN}:tool_call:call_1` }),
      entry(7, 'tool_result', { toolCallId: 'call_1', toolName: 'read', content: 'synthetic tool output', status: 'success', error: null, details: { status: 'success', presentation: 'Read notes.txt' } }, { entryId: `${RUN}:tool_result:call_1` }),
      entry(8, 'reasoning', { text: '已经读完', startedAt: ISO(T0 + 8000), model: { model: 'zai_glm-5.3-flash' } }, { entryId: `${RUN}:model:step-3:attempt:0:reasoning` }),
      entry(9, 'assistant', {
        text: '检查完成',
        content: [{ type: 'reasoning', text: '已经读完', signature: 'sig-2' }, { type: 'text', text: '检查完成' }],
        toolCalls: [],
        model: { model: 'zai_glm-5.3-flash' },
        finishReason: 'stop',
        thinkingLevel: 'high',
        usage: { input: 150, output: 30, cacheRead: 20, cacheWrite: 0 },
        startedAt: ISO(T0 + 8500),
      }, { entryId: `${RUN}:model:step-3:attempt:0:assistant` }),
      entry(10, 'answer', { text: '检查完成', finishReason: 'stop', model: { model: 'zai_glm-5.3-flash' }, usage: { inputTokens: 150, outputTokens: 30, totalTokens: 180 } }, { entryId: `${RUN}:answer` }),
    ],
  }
}

// ── 合成 SQLite 库（按真实库关键表与列建；字段形状来自 .schema 实测）────────────
function makeAutoclawDb(dir, sessions, { folders = [], extraAccounts = 0 } = {}) {
  const dbPath = join(dir, AUTOCLAW_DB_NAME)
  const db = new DatabaseSync(dbPath)
  db.exec(`
    CREATE TABLE work_sessions (
      session_id TEXT PRIMARY KEY NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
      title TEXT NOT NULL DEFAULT '', deleted_at TEXT, workspace_id TEXT
    );
    CREATE TABLE work_runs (
      run_id TEXT PRIMARY KEY NOT NULL, session_id TEXT NOT NULL, status TEXT NOT NULL,
      accept_order INTEGER NOT NULL, workspace_root TEXT
    );
    CREATE TABLE neutral_session_entries (
      session_id TEXT NOT NULL, entry_id TEXT NOT NULL, parent_entry_id TEXT,
      session_seq INTEGER NOT NULL, run_id TEXT NOT NULL, entry_type TEXT NOT NULL,
      payload TEXT NOT NULL CHECK(json_valid(payload)), committed_at TEXT NOT NULL,
      PRIMARY KEY (session_id, entry_id), UNIQUE (session_id, session_seq)
    );
    CREATE TABLE work_workspace_folders (
      workspace_id TEXT NOT NULL, folder_path TEXT NOT NULL, is_primary INTEGER NOT NULL,
      PRIMARY KEY (workspace_id, folder_path)
    );
  `)
  for (const s of sessions) {
    db.prepare('INSERT INTO work_sessions (session_id, created_at, updated_at, title, deleted_at, workspace_id) VALUES (?, ?, ?, ?, ?, ?)')
      .run(s.id, s.createdAt || ISO(T0), s.updatedAt || ISO(T0 + 10000), s.title || '', s.deletedAt || null, s.workspaceId || null)
  }
  for (const s of sessions) {
    for (const [i, r] of (s.runs || []).entries()) {
      db.prepare('INSERT INTO work_runs (run_id, session_id, status, accept_order, workspace_root) VALUES (?, ?, ?, ?, ?)')
        .run(r.runId, s.id, r.status || 'completed', (s.runOrder || 0) + i, r.workspaceRoot || s.cwd || null)
    }
    let prev = null
    for (const e of s.entries) {
      db.prepare(`INSERT INTO neutral_session_entries (session_id, entry_id, parent_entry_id, session_seq, run_id, entry_type, payload, committed_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(s.id, e.entryId, prev, e.seq, e.runId, e.type, JSON.stringify(P(V2, PRODUCER, e.data)), ISO(e.time))
      prev = e.entryId
    }
  }
  for (const f of folders) {
    db.prepare('INSERT INTO work_workspace_folders (workspace_id, folder_path, is_primary) VALUES (?, ?, ?)')
      .run(f.workspaceId, f.folderPath, f.isPrimary ? 1 : 0)
  }
  db.close()
  // 可选：在同级目录造若干额外账户库（验证根枚举）
  for (let i = 0; i < extraAccounts; i++) {
    const adir = join(dir, 'accounts', 'acc' + i, 'runtime')
    mkdirSync(adir, { recursive: true })
    makeAutoclawDb(adir, [])
  }
  return dbPath
}

// 极简合成会话：只放要验证的条目（entry 默认 runId=RUN）。
function minimalSession(entries, { status = 'completed', id = SID, runId = RUN, title = '合成极简会话' } = {}) {
  return { id, title, cwd: CWD, createdAt: ISO(T0), runs: [{ runId, status }], entries }
}

// 把 syntheticSession 换一套 id/runId（一库多会话 / 双库夹具用；entryId 带 run 前缀）。
function secondSession(id = SID2, runId = RUN2) {
  const s = syntheticSession()
  s.id = id
  s.title = '账户库合成会话'
  s.runs = [{ runId, status: 'completed' }]
  s.entries = s.entries.map((e) => ({
    ...e,
    runId,
    entryId: typeof e.entryId === 'string' ? e.entryId.replace(RUN, runId) : e.entryId,
  }))
  return s
}

// import_chat 工具入口导入单个合成会话库（假宿主 + 真实临时库），返回结果与落盘会话。
async function importMinimalSession(session) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-autoclaw-import-'))
  const dbPath = makeAutoclawDb(dir, [session])
  const { ctx, persistence } = makeCtx({}, { real: true })
  apply(ctx)
  const def = chatDef(ctx, 'autoclaw')
  const value = await def.execute({ path: dbPath })
  return { value, def, persistence, saved: persistence.sessions.get('import-' + session.id) }
}

// ── 1. 转换器单测 ──────────────────────────────────────────────────────────

test('convertAutoclawJson：折叠三类物化投影，正文/思考/工具调用与结果/用量/时间不重不漏', () => {
  const s = syntheticSession()
  const out = convertAutoclawJson(JSON.stringify(s))
  assert.equal(out.turns.length, 1, '一个 run = 一轮')
  assert.equal(out.turns[0].steps.length, 2, '两条 assistant 记录 = 两步（折叠后不增步）')
  assert.equal(out.toolCalls, 1)
  // 3 条投影（reasoning ×2 + answer ×1）+ 1 条 tool_call 投影 = 4 条折叠，正文字符数 = 4+4+4 = 12
  assert.equal(out.collapsedProjections, 4)
  assert.equal(out.collapsedProjectionChars, 12)
  assert.equal(out.droppedInjected, 1)
  assert.equal(out.droppedAttachments, 1)
  assert.equal(out.orphanResults, 0)
  assert.equal(out.unknownEvents, 0)
  assert.equal(out.title, '合成会话标题')
  assert.equal(out.meta.cwd, CWD)
  assert.equal(out.meta.sourceId, SID)

  const step1 = out.turns[0].steps[0], step2 = out.turns[0].steps[1]
  assert.deepEqual(step1.content.map((b) => b.type), ['reasoning', 'text', 'tool-call'])
  assert.equal(step1.content[0].text, '先读文件')
  assert.equal(step1.content[1].text, '')
  assert.equal(step1.toolCalls[0].id, 'call_1')
  assert.equal(step1.toolCalls[0].arguments, JSON.stringify({ path: 'notes.txt' }))
  assert.equal(step1.toolResults.length, 1)
  assert.equal(step1.toolResults[0].content[0].text, 'synthetic tool output')
  assert.equal(step1.toolResults[0].isError, false)
  assert.equal(step1.usage.inputTokens, 100)
  assert.equal(step1.usage.cacheReadTokens, 10)
  assert.equal(step1.time, T0 + 5000)
  assert.equal(step2.content[1].text, '检查完成')
  assert.equal(step2.usage.outputTokens, 30)
  assert.equal(out.events.find((e) => e.type === 'assistant/message').data.message.source.model, 'zai_glm-5.3-flash')
  assertEnvelopeHygiene(out.events)
})

test('convertAutoclawJson：附件引用还原为提问文本（无内联字节不落地附件）；无标题回退首问', () => {
  const s = syntheticSession()
  s.title = ''
  const out = convertAutoclawJson(JSON.stringify(s))
  assert.equal(out.title, '帮我检查合成项目')
  const user = out.events.find((e) => e.type === 'user/message' && e.data.source.kind === 'user')
  assert.match(user.data.content[0].text, /帮我检查合成项目/)
  assert.match(user.data.content[0].text, /notes\.txt/)
  assert.match(user.data.content[0].text, /text\/plain/)
  assert.equal(out.droppedAttachments, 1)
})

test('convertAutoclawJson：边界 — 坏 payload / 未知 entry_type / 孤立 tool_result / 缺字段均计数不静默', () => {
  const s = syntheticSession()
  s.entries.push(
    entry(11, 'tool_result', { toolCallId: 'call_orphan', toolName: 'exec', content: 'orphan output', status: 'success', error: null }),
    entry(12, 'future_type', { foo: 'bar' }),
    { ...entry(13, 'assistant', null), data: null },
  )
  const out = convertAutoclawJson(JSON.stringify(s))
  assert.equal(out.orphanResults, 1)
  assert.equal(out.unknownEvents, 2, '未知类型 + 坏 payload 各计 1')
  assert.equal(out.toolCalls, 1, '孤立结果不产生额外 tool/call')
  assert.equal(out.events.filter((e) => e.type === 'tool/result').length, 1)
  assertEnvelopeHygiene(out.events)
})

test('convertAutoclawJson：工具状态 error → isError；input 非对象 / 缺 id 时稳定兜底', () => {
  const s = syntheticSession()
  s.entries[6].data.status = 'error'
  s.entries[6].data.error = { code: 'E_FAIL', message: 'synthetic failure', retryable: true }
  const out = convertAutoclawJson(JSON.stringify(s))
  const res = out.events.find((e) => e.type === 'tool/result')
  assert.equal(res.data.message.content[0].isError, true)
  assertEnvelopeHygiene(out.events)

  // 缺 id 的调用给稳定兜底 id；空 id 的 tool_result 配不上任何调用 → 计 orphanResults（不挂错步）；
  // 缺 id 的 tool_call 投影无法确认与 assistant 调用同内容 → 按逐条匹配口径保留为独立调用
  const s2 = syntheticSession()
  s2.entries[4].data.toolCalls[0].id = ''
  s2.entries[4].data.toolCalls[0].input = 'raw-arg'
  s2.entries[5].data.toolCallId = ''
  s2.entries[5].data.toolName = 'read'
  s2.entries[6].data.toolCallId = ''
  const out2 = convertAutoclawJson(JSON.stringify(s2))
  const call = out2.events.find((e) => e.type === 'tool/call')
  assert.equal(call.data.callId, 'autoclaw-1')
  assert.equal(call.data.arguments, 'raw-arg')
  assert.equal(out2.orphanResults, 1, '空 toolCallId 配不上 → 计孤儿，不静默挂最近步')
  assert.equal(out2.toolCalls, 2, '缺 id 的 tool_call 投影无法确认同内容 → 不折叠、保留为独立调用')
  assert.equal(out2.events.filter((e) => e.type === 'tool/result').length, 2)
  assertEnvelopeHygiene(out2.events)
})

test('convertAutoclawJson：run 终态 failed/stopped → 末轮标 aborted；compaction 默认检查点 / 缺摘要计数 / fullHistory', () => {
  // 1) run 被停 → 末轮 aborted
  const aborted = syntheticSession()
  aborted.runs[0].status = 'stopped'
  const outA = convertAutoclawJson(JSON.stringify(aborted))
  assert.deepEqual(outA.events.find((e) => e.type === 'turn/end').data.reason, { kind: 'aborted', reason: { kind: 'legacy' } })

  // 2) 压缩边界：第一轮的保留点之后有第二轮 → 发原生检查点，第一轮 log-only
  const comp = syntheticSession()
  const run2 = 'cccccccc-dddd-4eee-8fff-000000000000'
  comp.runs.push({ runId: run2, status: 'completed' })
  comp.entries.push(
    entry(11, 'compaction', { compactId: `${RUN}:compact:1`, summary: '合成压缩摘要', firstKeptEntryId: `${run2}:request`, tokensBefore: 50000, estimatedTokensAfter: 5000 }, { runId: RUN2, entryId: `${RUN}:compact:1` }),
    entry(12, 'request', { text: '第二轮提问', effectivePrompt: '第二轮提问' }, { runId: run2, entryId: `${run2}:request` }),
    entry(13, 'assistant', { text: '第二轮答复', content: [{ type: 'text', text: '第二轮答复' }], toolCalls: [], model: { model: 'zai_glm-5.3-flash' }, usage: { input: 10, output: 5 } }, { runId: run2, entryId: `${run2}:model:s2:attempt:0:assistant` }),
  )
  const withComp = convertAutoclawJson(JSON.stringify(comp))
  assert.equal(withComp.compacted, true)
  assert.equal(withComp.compactions, 1)
  assert.equal(withComp.turns[0].shadowed, true)
  assert.equal(withComp.turns[1].shadowed, undefined)
  const summary = withComp.events.find((e) => e.type === 'compaction/summary')
  assert.equal(summary.data.summary[0].text, '合成压缩摘要')
  assertEnvelopeHygiene(withComp.events)

  // 3) 只有边界没有摘要 → 不猜、计 compactionSummaryMissing
  const missing = syntheticSession()
  missing.entries.push(entry(11, 'compaction', { compactId: 'c1' }, { entryId: `${RUN}:compact:1` }))
  const outM = convertAutoclawJson(JSON.stringify(missing))
  assert.equal(outM.compacted, undefined)
  assert.equal(outM.compactionSummaryMissing, true)

  // 4) fullHistory:true → 不发检查点，摘要作 reasoning 块保留
  const outF = convertAutoclawJson(JSON.stringify(comp), { fullHistory: true })
  assert.equal(outF.compacted, undefined)
  assert.ok(outF.events.some((e) => e.type === 'compaction/summary') === false)
  assert.ok(outF.events.some((e) => e.type === 'assistant/message'
    && e.data.message.content.some((b) => b.type === 'reasoning' && b.text === '合成压缩摘要')))
})

test('convertAutoclawJson：非 AutoClaw 输入 / 0 轮会话 → skipResult，不产出事件', () => {
  assert.equal(convertAutoclawJson('{bad').meta, null)
  assert.equal(convertAutoclawJson('{"messages":[]}').meta, null)
  const empty = { ...syntheticSession(), entries: [entry(1, 'resource', { kind: 'host_context', content: 'x' })] }
  const out = convertAutoclawJson(JSON.stringify(empty))
  assert.equal(out.meta, null)
  assert.equal(out.skipped, 1)
  assert.equal(out.droppedInjected, 1)
})

// ── 2. 路径辅助 / SQLite 读取器 / 发现层单测 ───────────────────────────────

test('autoclawUserDataDirs：三平台路径与主渠道目录（不读 process.env，可按目标平台断言）', () => {
  const win = autoclawUserDataDirs('C:\\Users\\u', { APPDATA: 'C:\\Users\\u\\AppData\\Roaming' }, 'win32')
  assert.deepEqual(win, AUTOCLAW_CHANNEL_DIRS.map((d) => joinForPlatform('win32', 'C:\\Users\\u\\AppData\\Roaming', d)))
  assert.equal(autoclawUserDataDirs('C:\\Users\\u', {}, 'win32').length, 0, '缺 APPDATA 不拼相对路径')
  const mac = autoclawUserDataDirs('/Users/u', {}, 'darwin')
  assert.equal(mac[0], joinForPlatform('darwin', '/Users/u', 'Library', 'Application Support', 'AutoClaw'))
  const linux = autoclawUserDataDirs('/home/u', {}, 'linux')
  assert.equal(linux[0], joinForPlatform('linux', '/home/u', '.config', 'AutoClaw'))
  assert.equal(autoclawUserDataDirs('/home/u', { XDG_CONFIG_HOME: '/opt/cfg' }, 'linux')[0], joinForPlatform('linux', '/opt/cfg', 'AutoClaw'))
  assert.equal(defaultRoots({ home: 'C:\\Users\\u', env: { APPDATA: 'C:\\Users\\u\\AppData\\Roaming' } }).autoclaw.length, 3)
})

test('readAutoclawDb / Summaries：列自适应、墓碑过滤、cwd 回退、坏 payload 计数', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-autoclaw-db-'))
  const good = syntheticSession()
  good.workspaceId = 'ws-1'
  const deleted = { ...syntheticSession(), id: SID2, title: '回收站墓碑', deletedAt: ISO(T0 + 5000), runs: [] }
  deleted.entries = good.entries.map((e) => ({ ...e, runId: RUN2, entryId: e.entryId.replace(RUN, RUN2) }))
  const dbPath = makeAutoclawDb(dir, [good, deleted], {
    folders: [{ workspaceId: 'ws-1', folderPath: hostAbs('D:/demo/folder-fallback'), isPrimary: 1 }],
  })
  // 墓碑会话的 workspaceId 设到 folders 里验证列读取
  const db = new DatabaseSync(dbPath)
  db.prepare('UPDATE work_sessions SET workspace_id = ? WHERE session_id = ?').run('ws-1', SID2)
  db.close()

  const sessions = readAutoclawDb(dbPath)
  assert.equal(sessions.length, 1, 'deleted_at 非空的墓碑会话不列不导')
  assert.equal(sessions[0].id, SID)
  assert.equal(sessions[0].title, '合成会话标题')
  assert.equal(sessions[0].runs.length, 1)
  assert.equal(sessions[0].entries.length, 10)
  assert.equal(sessions[0].entries[0].time, T0 + 1000)

  // 无 workspace_root 时回退 work_workspace_folders 主目录
  const db1 = new DatabaseSync(dbPath)
  db1.prepare('UPDATE work_runs SET workspace_root = NULL WHERE session_id = ?').run(SID)
  db1.close()
  assert.equal(readAutoclawDb(dbPath)[0].cwd, hostAbs('D:/demo/folder-fallback'))
  assert.equal(readAutoclawDbSummaries(dbPath)[0].directory, hostAbs('D:/demo/folder-fallback'))

  // 合法 JSON 但缺 payload.data  envelope → data:null（转换器计入 unknownEvents，不抛）
  const db2 = new DatabaseSync(dbPath)
  db2.prepare('UPDATE neutral_session_entries SET payload = ? WHERE session_id = ? AND session_seq = 1').run('{"schemaVersion":"neutral-session-entry-v2"}', SID)
  db2.close()
  assert.equal(readAutoclawDb(dbPath)[0].entries[0].data, null)
  // 非目标库（合法的空 SQLite）→ null；损坏库 → 摘要读取器上抛（发现层记 warning，不静默）
  const bogus = join(dir, 'bogus.db')
  const another = new DatabaseSync(bogus)
  another.exec('CREATE TABLE unrelated (id INT)')
  another.close()
  assert.equal(readAutoclawDb(bogus), null)
  assert.equal(readAutoclawDbSummaries(bogus), null)
  writeFileSync(bogus, 'not a sqlite database')
  assert.throws(() => readAutoclawDbSummaries(bogus), /not a database/i)
})

test('autoclaw 发现层：defaultRoots / sessionsFromHost 对账 / 路径签名自拒 / 多账户枚举与失败隔离', async () => {
  assert.ok(FORMATS.includes('autoclaw'))
  assert.ok(DB_SUMMARY_FORMATS.includes('autoclaw'))
  const dbPath = join('C:\\Users\\u', 'AppData', 'Roaming', 'AutoClaw-official', 'accounts', 'acc1', 'runtime', AUTOCLAW_DB_NAME)
  assert.deepEqual(autoclawSource.matchFile(dbPath.toLowerCase(), AUTOCLAW_DB_NAME), true)
  assert.equal(autoclawSource.matchFile('C:\\other\\runtime\\runtime.sqlite', AUTOCLAW_DB_NAME), false, '同名无关库不误吞')

  const root = mkdtempSync(join(tmpdir(), 'dsh-autoclaw-root-'))
  const accA = join(root, 'accounts', 'accA', 'runtime')
  const accBad = join(root, 'accounts', 'accB', 'runtime')
  mkdirSync(accA, { recursive: true })
  mkdirSync(accBad, { recursive: true })
  makeAutoclawDb(accA, [syntheticSession()])
  writeFileSync(join(accBad, AUTOCLAW_DB_NAME), 'definitely not sqlite')
  const host = diskHost({ readSessions: (kind, p) => kind === 'autoclaw' ? readAutoclawDbSummaries(p) : null })

  const { sessions, total, warnings } = await discoverSessions({ path: root, format: 'autoclaw', host, imports: {} })
  assert.equal(total, 1)
  assert.equal(sessions[0].sessionId, SID)
  assert.equal(sessions[0].title, '合成会话标题')
  assert.ok(sessions[0].sourcePath.endsWith(join('accA', 'runtime', AUTOCLAW_DB_NAME)))
  assert.equal(warnings.length, 1, '损坏账户记警告，但不拖垮正常账户')
  assert.match(String(warnings[0].error), /accB/)

  // 直接指到单库文件（路径特征命中，不给 format 也能判格式）
  const byFile = await discoverSessions({ path: join(accA, AUTOCLAW_DB_NAME), host, imports: {} })
  assert.equal(byFile.total, 1)
  assert.equal(byFile.sessions[0].format, 'autoclaw')
  assert.equal(byFile.warnings.length, 0)
})

// ── 3. import_chat 工具层集成（假宿主 + 真实临时库）──────────────────────────

test('import_chat autoclaw：单库恒批量、落盘、来源标题、降级计数上报、schema 校验', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-autoclaw-import-'))
  const dbPath = makeAutoclawDb(dir, [syntheticSession()])
  const { ctx, persistence } = makeCtx({}, { real: true })
  apply(ctx)
  const def = chatDef(ctx, 'autoclaw')
  const value = await def.execute({ path: dbPath })

  assert.equal(value.mode, 'batch')
  assert.equal(value.total, 1)
  assert.equal(value.imported, 1)
  assert.deepEqual(validateJsonSchemaValue(def.output.schema, value), [])
  const saved = persistence.sessions.get('import-' + SID)
  assert.ok(saved, '源 id 决定 DSH 会话 id')
  assert.equal(saved.meta.cwd, CWD)
  assert.equal(saved.events.find((e) => e.type === 'session/title').data.title, 'AutoClaw · 合成会话标题')
  assert.equal(saved.events.find((e) => e.type === 'assistant/message').data.message.source.provider, 'autoclaw')
  // 折叠/跳过/附件计数全部透到公开结果（多会话源过去只透 2 项，这里回归）
  assert.equal(value.results[0].collapsedProjections, 4)
  assert.equal(value.results[0].collapsedProjectionChars, 12)
  assert.equal(value.results[0].droppedInjected, 1)
  assert.equal(value.results[0].droppedAttachments, 1)
  assert.equal(value.results[0].unknownEvents === undefined || value.results[0].unknownEvents === 0, true)
  // 渲染文案把折叠与降级计数点名（不只停留在转换层返回值里）
  const rendered = def.output.render({ format: 'autoclaw' }, value).map((b) => b.text).join('\n')
  assert.match(rendered, /折叠物化投影记录 4/)
  assert.match(rendered, /未导入附件 1/)
})

test('autoclaw 降级计数漏斗：DEGRADED_COUNT_FIELDS 在落盘结果、预览、批量与 schema 四处同源', () => {
  const { ctx } = makeCtx()
  apply(ctx)
  const def = chatDef(ctx, 'autoclaw')
  const props = def.output.schema.oneOf.flatMap((b) => [
    ...Object.keys(b.properties || {}),
    ...Object.keys(b.properties?.results?.items?.properties || {}),
  ])
  for (const key of DEGRADED_COUNT_FIELDS) {
    assert.ok(props.includes(key), '输出 schema 缺降级计数 ' + key)
    assert.ok(BATCH_ITEM_FIELDS.includes(key), 'BATCH_ITEM_FIELDS 缺降级计数 ' + key)
  }
})

test('import_chat autoclaw：preview 零副作用；sessionIds 过滤；重导幂等；fullHistory 换值 argsChanged', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-autoclaw-import-'))
  const s1 = syntheticSession()
  const s2 = { ...syntheticSession(), id: SID2, title: '第二个合成会话' }
  // s2 的 entry/entryId 与 runId 换一套（work_runs.run_id 是主键，不能与 s1 撞）
  s2.entries = s1.entries.map((e) => ({
    ...e,
    runId: RUN2,
    entryId: e.entryId.replace(RUN, RUN2),
    seq: e.seq + 100,
  }))
  s2.runs = [{ runId: RUN2, status: 'completed' }]
  const dbPath = makeAutoclawDb(dir, [s1, s2])
  const { ctx, persistence } = makeCtx({}, { real: true })
  apply(ctx)
  const def = chatDef(ctx, 'autoclaw')

  const preview = await def.execute({ path: dbPath, preview: true })
  assert.equal(preview.preview, true)
  assert.equal(preview.total, 2)
  assert.equal(persistence.sessions.size, 0, '预览零落盘')
  assert.equal(preview.results[0].collapsedProjections, 4, '预览也透出降级计数')
  assert.deepEqual(validateJsonSchemaValue(def.output.schema, preview), [])
  // 预览验证完后重设 DSH_HOME：下面用干净 registry 验证导入幂等与参数指纹
  process.env.DSH_HOME = freshDshHome('dsh-home-')

  const only = await def.execute({ path: dbPath, sessionIds: [SID] })
  assert.equal(only.imported, 1)
  assert.equal(persistence.sessions.size, 1)
  const again = await def.execute({ path: dbPath, sessionIds: [SID] })
  assert.equal(again.alreadyImported, 1)
  const flipped = await def.execute({ path: dbPath, sessionIds: [SID], fullHistory: true })
  assert.equal(flipped.results[0].argsChanged, true, 'fullHistory 进参数指纹（多会话源按结果条目上报）')
})

test('import_chat autoclaw：目录模式枚举账户库并隔离坏库；无库目录大声报错', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-autoclaw-root-'))
  const accA = join(root, 'accounts', 'accA', 'runtime')
  const accBad = join(root, 'accounts', 'accB', 'runtime')
  mkdirSync(accA, { recursive: true })
  mkdirSync(accBad, { recursive: true })
  makeAutoclawDb(accA, [syntheticSession()])
  writeFileSync(join(accBad, AUTOCLAW_DB_NAME), 'broken sqlite bytes')
  const { ctx, persistence } = makeCtx({}, { real: true })
  apply(ctx)
  const def = chatDef(ctx, 'autoclaw')

  const out = await def.execute({ path: root })
  assert.equal(out.mode, 'batch')
  assert.equal(out.imported, 1)
  assert.equal(out.failed, 1, '坏账户单独记 failed，不拖垮正常账户')
  assert.equal(persistence.sessions.size, 1)

  const emptyRoot = join(root, 'empty')
  mkdirSync(emptyRoot)
  await assert.rejects(() => def.execute({ path: emptyRoot }), /不是 AutoClaw 会话库/)
  // 非目标库文件大声报错
  await assert.rejects(() => def.execute({ path: join(accBad, AUTOCLAW_DB_NAME) }), /不是 AutoClaw 会话库/)
})

test('autoclawDbTargets：userData 根下 legacy 与多账户库一并枚举（去重保序）', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-autoclaw-targets-'))
  const legacy = join(dir, 'runtime')
  const acc = join(dir, 'accounts', 'acc1', 'runtime')
  mkdirSync(legacy, { recursive: true })
  mkdirSync(acc, { recursive: true })
  makeAutoclawDb(legacy, [])
  makeAutoclawDb(acc, [])
  const { ctx } = makeCtx({}, { real: true })
  const targets = await autoclawDbTargets(ctx, { displayPath: dir, targetKey: dir })
  assert.equal(targets.length, 2)
  assert.ok(targets[0].displayPath.startsWith(legacy))
  assert.ok(targets[1].displayPath.startsWith(acc))
})

// ── 4. 审查回归：投影逐条确认才折叠 / 中断不丢内容 / 只写 data.text 的 assistant / 共存布局发现 ──

test('import_chat autoclaw：中断轮只有 reasoning 投影（assistant 未落盘）→ 保留思考正文，不计折叠', async () => {
  const s = minimalSession([
    entry(1, 'request', { text: '帮我分析合成项目', effectivePrompt: '帮我分析合成项目' }, { entryId: `${RUN}:request` }),
    entry(2, 'reasoning', { text: '这一轮的思考正文不能丢', startedAt: ISO(T0 + 2000) }, { entryId: `${RUN}:reasoning:1` }),
  ], { status: 'stopped' })
  const { value, saved } = await importMinimalSession(s)
  assert.equal(value.imported, 1)
  const assistant = saved.events.find((e) => e.type === 'assistant/message')
  assert.ok(assistant, '未折叠的 reasoning 投影仍产出 assistant 消息')
  assert.ok(
    assistant.data.message.content.some((b) => b.type === 'reasoning' && b.text === '这一轮的思考正文不能丢'),
    'reasoning 正文保留在事件里',
  )
  const res = value.results[0]
  assert.equal(res.collapsedProjections === undefined || res.collapsedProjections === 0, true, '未折叠不得计入 collapsedProjections')
  assertEnvelopeHygiene(saved.events)
})

test('import_chat autoclaw：中断轮只有 tool_call + tool_result（assistant 未落盘）→ 命令与输出都保留', async () => {
  const s = minimalSession([
    entry(1, 'request', { text: '跑个合成命令', effectivePrompt: '跑个合成命令' }, { entryId: `${RUN}:request` }),
    entry(2, 'tool_call', { toolCallId: 'call_stop_1', toolName: 'exec', input: { command: 'echo synthetic-output' } }, { entryId: `${RUN}:tool_call:call_stop_1` }),
    entry(3, 'tool_result', { toolCallId: 'call_stop_1', toolName: 'exec', content: 'synthetic-output', status: 'success', error: null }, { entryId: `${RUN}:tool_result:call_stop_1` }),
  ], { status: 'stopped' })
  const { value, saved } = await importMinimalSession(s)
  assert.equal(value.imported, 1)
  const call = saved.events.find((e) => e.type === 'tool/call')
  assert.equal(call.data.callId, 'call_stop_1')
  assert.equal(call.data.name, 'exec')
  assert.equal(call.data.arguments, JSON.stringify({ command: 'echo synthetic-output' }))
  const result = saved.events.find((e) => e.type === 'tool/result')
  assert.equal(result.data.message.content[0].toolCallId, 'call_stop_1')
  assert.equal(result.data.message.content[0].content[0].text, 'synthetic-output')
  const res = value.results[0]
  assert.equal(res.collapsedProjections === undefined || res.collapsedProjections === 0, true, '未折叠不得计入 collapsedProjections')
  assert.equal(res.orphanResults === undefined || res.orphanResults === 0, true, '保留调用后结果应配对成功，不计 orphanResults')
  assertEnvelopeHygiene(saved.events)
})

test('import_chat autoclaw：assistant 只有 reasoning 后接 answer → 答复正文补回，不计折叠', async () => {
  const s = minimalSession([
    entry(1, 'request', { text: '给个结论', effectivePrompt: '给个结论' }, { entryId: `${RUN}:request` }),
    entry(2, 'assistant', {
      text: '',
      content: [{ type: 'reasoning', text: '先推理一下', signature: 'sig-a' }],
      toolCalls: [], model: { model: 'zai_glm-5.3-flash' }, finishReason: 'stop',
    }, { entryId: `${RUN}:model:step-1:attempt:0:assistant` }),
    entry(3, 'answer', { text: '这是唯一出现在 answer 里的答复正文', finishReason: 'stop', model: { model: 'zai_glm-5.3-flash' } }, { entryId: `${RUN}:answer` }),
  ])
  const { value, saved } = await importMinimalSession(s)
  assert.equal(value.imported, 1)
  const assistant = saved.events.find((e) => e.type === 'assistant/message')
  assert.ok(assistant.data.message.content.some((b) => b.type === 'reasoning' && b.text === '先推理一下'))
  assert.ok(
    assistant.data.message.content.some((b) => b.type === 'text' && b.text === '这是唯一出现在 answer 里的答复正文'),
    'answer 正文补回',
  )
  const res = value.results[0]
  assert.equal(res.collapsedProjections === undefined || res.collapsedProjections === 0, true, '未折叠不得计入 collapsedProjections')
  assertEnvelopeHygiene(saved.events)
})

test('import_chat autoclaw：assistant 只有 data.text（无 content）→ 正文回退，不落空步骤', async () => {
  const s = minimalSession([
    entry(1, 'request', { text: '纯文本提问', effectivePrompt: '纯文本提问' }, { entryId: `${RUN}:request` }),
    entry(2, 'assistant', { text: '只有 data.text 的答复正文', toolCalls: [], model: { model: 'zai_glm-5.3-flash' }, finishReason: 'stop' }, { entryId: `${RUN}:model:step-1:attempt:0:assistant` }),
  ])
  const { value, saved } = await importMinimalSession(s)
  assert.equal(value.imported, 1)
  const assistant = saved.events.find((e) => e.type === 'assistant/message')
  assert.ok(
    assistant.data.message.content.some((b) => b.type === 'text' && b.text === '只有 data.text 的答复正文'),
    'data.text 回退成正文块',
  )
  assertEnvelopeHygiene(saved.events)
})

test('autoclaw 发现层：旧布局 runtime 与 accounts 并存时两边会话都列出，与导入同一枚举', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-autoclaw-coexist-'))
  const legacy = join(root, 'runtime')
  const acc = join(root, 'accounts', 'acc1', 'runtime')
  mkdirSync(legacy, { recursive: true })
  mkdirSync(acc, { recursive: true })
  makeAutoclawDb(legacy, [syntheticSession()])
  makeAutoclawDb(acc, [secondSession()])
  const host = diskHost({ readSessions: (kind, p) => kind === 'autoclaw' ? readAutoclawDbSummaries(p) : null })

  const { sessions, total, warnings } = await discoverSessions({ path: root, format: 'autoclaw', host, imports: {} })
  assert.equal(warnings.length, 0)
  assert.equal(total, 2, '旧布局与账户库并存时两边都发现')
  assert.deepEqual(sessions.map((s) => s.sessionId).sort(), [SID, SID2].sort())
  assert.ok(sessions.some((s) => s.sourcePath.endsWith(join('runtime', AUTOCLAW_DB_NAME)) && !s.sourcePath.includes('accounts')))
  assert.ok(sessions.some((s) => s.sourcePath.endsWith(join('accounts', 'acc1', 'runtime', AUTOCLAW_DB_NAME))))
  // 同一目录走 import_chat 也导入两个会话（发现层与导入层共用 listAutoclawDbPaths）
  const { ctx, persistence } = makeCtx({}, { real: true })
  apply(ctx)
  const def = chatDef(ctx, 'autoclaw')
  const out = await def.execute({ path: root })
  assert.equal(out.imported, 2)
  assert.equal(persistence.sessions.size, 2)
})

test('readAutoclawDb / Summaries：会话按更新时间数值序，不按文本序（混格式判别，deja B 节同源）', () => {
  // 真库两副本 committed_at/updated_at 100% 定宽 ...Z（文本序=时间序，见 rig 采证）；但
  // schema 只声明 TEXT、无格式约束，旧库/异体写入可能混入带偏移或空格分隔形态。此时
  // SQL 对 TEXT 列的 ORDER BY updated_at 走文本字典序，与真实时间错位。修成数值序后，
  // 带 +08:00 的行（同一时刻的更早 UTC 瞬间）排在定宽 Z 行的晚时刻之前——文本序恰相反。
  const dir = mkdtempSync(join(tmpdir(), 'dci-ac-time-'))
  const A = minimalSession([], { id: 'aaaa', runId: 'r-aaaa' }) // 2026-01-01T09:00:00Z → 1767258000000（最晚瞬间）
  const B = minimalSession([], { id: 'bbbb', runId: 'r-bbbb' }) // 2026-01-01T10:00:00+08:00 → 02:00Z 1767232800000（最早）
  const C = minimalSession([], { id: 'cccc', runId: 'r-cccc' }) // 2026-01-01T08:00:00Z → 1767254400000
  const dbPath = makeAutoclawDb(dir, [A, B, C])
  const db = new DatabaseSync(dbPath)
  db.prepare('UPDATE work_sessions SET updated_at = ? WHERE session_id = ?').run('2026-01-01T09:00:00.000Z', 'aaaa')
  db.prepare('UPDATE work_sessions SET updated_at = ? WHERE session_id = ?').run('2026-01-01T10:00:00+08:00', 'bbbb')
  db.prepare('UPDATE work_sessions SET updated_at = ? WHERE session_id = ?').run('2026-01-01T08:00:00.000Z', 'cccc')
  db.close()

  // 文本序（修复前 SQL ORDER BY updated_at）：'…08Z'(C) < '…09Z'(A) < '…10+08'(B) → ['cccc','aaaa','bbbb']
  // 数值/时间序（修后）：B(02:00Z) < C(08:00Z) < A(09:00Z) → ['bbbb','cccc','aaaa']
  const ids = readAutoclawDb(dbPath).map((s) => s.id)
  assert.deepEqual(ids, ['bbbb', 'cccc', 'aaaa'], '会话按更新时间数值序，混格式不串位')
  const summaryIds = readAutoclawDbSummaries(dbPath).map((s) => s.id)
  assert.deepEqual(summaryIds, ids, '摘要路径与全量路径同口径（共用 sessionRows）')
  const byId = readAutoclawDb(dbPath).reduce((acc, s) => ({ ...acc, [s.id]: s }), {})
  assert.equal(byId.bbbb.updatedAt, Date.parse('2026-01-01T10:00:00+08:00'), '带偏移形态折算为同一瞬间')
  assert.ok(byId.aaaa.updatedAt > byId.cccc.updatedAt && byId.cccc.updatedAt > byId.bbbb.updatedAt)
})
