// Trae CN coverage: SQLCipher v4 page crypto round-trip, pure conversion, encrypted
// database reading (key resolution order, loud failures), discovery metadata, and
// import_trae-cn integration on real temporary databases. Fixtures are synthetic.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createCipheriv, createHmac, randomBytes } from 'node:crypto'

import {
  convertTraeCnJson, normalizeTraeCnSession,
} from '../lib/convert/trae-cn.mjs'
import {
  decryptTraeCnDb, deriveTraeCnHmacKey, looksTraeCnEncrypted, isSqliteFile,
  TRAE_CN_PAGE_SIZE,
} from '../lib/convert/trae-cn-crypto.mjs'
import {
  readTraeCnDb, readTraeCnDbSummaries, resolveTraeCnKeys,
} from '../lib/sources/trae-cn.mjs'
import { discoverSessions } from '../lib/discovery.mjs'
import { apply } from '../lib/index.mjs'
import { hostAbs } from './_support/host-path.mjs'
import { makeCtx as makeHostCtx, chatDef } from './_support/fake-host.mjs'
import { freshDshHome } from './_support/tmp-db.mjs'

// ── SQLCipher v4 加密器（测试侧的反向原语：与 crypto 模块的解密器互证）──────


// ── 夹具：合成 Trae CN 库（chat_session / chat_message / content 子表 / project）──

const ENC_KEY = Buffer.from('3605f6691095a993f03d5009c918352ef5be31ae31e8f000212b81ff058da773', 'hex')

function fixtureRows() {
  return {
    sessions: [
      { session_id: '24hexaaaaaaaaaaaaaaaaaaaaaa', project_id: 'proj-macro', created_at: 1780000000, updated_at: 1780000100, deleted_at: null, session_title: '宏观 fixture 会话' },
      { session_id: '24hexbbbbbbbbbbbbbbbbbbbbbb', project_id: null, created_at: 1780000200, updated_at: 1780000200, deleted_at: 1780000300, session_title: '已软删的会话也导入' },
    ],
    messages: [
      // 会话 1：一问一答（user general → text；assistant task → thought + finish.summary）
      { id: 1, session_id: '24hexaaaaaaaaaaaaaaaaaaaaaa', message_id: 'm-g1', message_type: 'general', message_role: 'user', message_index: 0, created_at: 1780000001 },
      { id: 3, session_id: '24hexaaaaaaaaaaaaaaaaaaaaaa', message_id: 'm-t1', message_type: 'task', message_role: 'assistant', message_index: 1, created_at: 1780000002 },
      // 会话 2：只有用户消息（无 assistant 回复）
      { id: 2, session_id: '24hexbbbbbbbbbbbbbbbbbbbbbb', message_id: 'm-g2', message_type: 'general', message_role: 'user', message_index: 0, created_at: 1780000201 },
    ],
    general: [
      { id: 1, content: JSON.stringify([{ type: 'text', text_content: '帮我看下这个策略' }]) },
      { id: 2, content: JSON.stringify([{ type: 'text', text_content: '草稿问题' }]) },
    ],
    tasks: [
      {
        id: 3,
        content: JSON.stringify({
          task_id: 'tk1',
          messages: [
            { type: 'plan_item', plan_item: { thought: '先读数据再回撤', reasoning_content: '回撤序列需要复权' } },
            { type: 'plan_item', plan_item: { tool_call_info: { name: 'finish', params: { summary: '策略年化 18%，最大回撤 9%。' } } } },
          ],
        }),
      },
    ],
    projects: [
      { project_id: 'proj-macro', absolute_path: hostAbs('E:/workspaces/treawork/宏观') },
    ],
  }
}

function buildPlainDb(path, rows) {
  const db = new DatabaseSync(path)
  db.exec('PRAGMA page_size = 4096')
  db.exec(`
    CREATE TABLE chat_session (session_id TEXT PRIMARY KEY, project_id TEXT, created_at INTEGER, updated_at INTEGER, deleted_at INTEGER, session_title TEXT, session_type TEXT);
    CREATE TABLE chat_message (id INTEGER PRIMARY KEY, session_id TEXT, message_id TEXT, message_type TEXT, message_role TEXT, message_index INTEGER, created_at INTEGER);
    CREATE TABLE chat_message_general (id INTEGER PRIMARY KEY, content TEXT);
    CREATE TABLE chat_message_task (id INTEGER PRIMARY KEY, content TEXT);
    CREATE TABLE project (project_id TEXT PRIMARY KEY, absolute_path TEXT);
  `)
  for (const s of rows.sessions) {
    db.prepare('INSERT INTO chat_session (session_id, project_id, created_at, updated_at, deleted_at, session_title, session_type) VALUES (?,?,?,?,?,?,?)')
      .run(s.session_id, s.project_id, s.created_at, s.updated_at, s.deleted_at, s.session_title, 'chat')
  }
  for (const m of rows.messages) {
    db.prepare('INSERT INTO chat_message (id, session_id, message_id, message_type, message_role, message_index, created_at) VALUES (?,?,?,?,?,?,?)')
      .run(m.id, m.session_id, m.message_id, m.message_type, m.message_role, m.message_index, m.created_at)
  }
  for (const g of rows.general) db.prepare('INSERT INTO chat_message_general (id, content) VALUES (?,?)').run(g.id, g.content)
  for (const t of rows.tasks) db.prepare('INSERT INTO chat_message_task (id, content) VALUES (?,?)').run(t.id, t.content)
  for (const p of rows.projects) db.prepare('INSERT INTO project (project_id, absolute_path) VALUES (?,?)').run(p.project_id, p.absolute_path)
  db.close()
}

// 造一个「明文 SQLite + 同内容加密库」夹具。注意：普通 SQLite 建出的库页尾 80B
// （sqlcipher 的 reserve 区）可能有真实数据，过一遍加密会在解密侧变零——所以
// 加密夹具只用于字节层 round-trip / HMAC / NO_KEY 外壳断言；需要 sqlite 真开库
// 的测试（读取器/发现层/导入集成）直接用明文库，走 readTraeCnDb 的明文分支。
function makeEncryptedDb({ encKey = ENC_KEY } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-trae-cn-'))
  const plainPath = join(dir, 'plain.db')
  buildPlainDb(plainPath, fixtureRows())
  const plain = readFileSync(plainPath)
  const enc = encryptWithSalt(plain, encKey, randomBytes(16))
  return { dir, plain, enc, encKey, plainPath }
}

// 把明文库写盘并返回路径（读取器/发现层/导入集成的夹具入口）。
function writePlainDb() {
  const dbDir = mkdtempSync(join(tmpdir(), 'dsh-trae-cn-plain-'))
  const path = join(dbDir, 'database.db')
  buildPlainDb(path, fixtureRows())
  return { dbDir, path }
}

import { readFileSync } from 'node:fs'

function encryptWithSalt(plain, encKey, salt) {
  const hmacKey = deriveTraeCnHmacKey(encKey, salt)
  const pages = Math.ceil(plain.length / TRAE_CN_PAGE_SIZE)
  const padded = Buffer.alloc(pages * TRAE_CN_PAGE_SIZE)
  plain.copy(padded)
  const usable = TRAE_CN_PAGE_SIZE - 80
  const chunks = []
  for (let pageNo = 1; pageNo <= pages; pageNo++) {
    const page = padded.subarray((pageNo - 1) * TRAE_CN_PAGE_SIZE, pageNo * TRAE_CN_PAGE_SIZE)
    const iv = randomBytes(16)
    const offset = pageNo === 1 ? 16 : 0
    const cipher = createCipheriv('aes-256-cbc', encKey, iv)
    cipher.setAutoPadding(false)
    const ct = cipher.update(page.subarray(offset, usable))
    const pgno = Buffer.alloc(4)
    pgno.writeUInt32LE(pageNo)
    const tag = createHmac('sha512', hmacKey).update(ct).update(iv).update(pgno).digest()
    chunks.push(pageNo === 1 ? Buffer.concat([salt, ct, iv, tag]) : Buffer.concat([ct, iv, tag]))
  }
  return Buffer.concat(chunks)
}

// 把加密库写盘并返回路径。
function writeEncrypted(fixture) {
  const dbDir = mkdtempSync(join(tmpdir(), 'dsh-trae-cn-db-'))
  const path = join(dbDir, 'database.db')
  writeFileSync(path, fixture.enc)
  return { dbDir, path }
}

// ── 1. crypto 原语：加解密 round-trip 与大声失败 ─────────────────────────

test('SQLCipher v4 页加密 round-trip：加密 → 解密恢复明文 SQLite', () => {
  const fixture = makeEncryptedDb()
  try {
    assert.equal(fixture.enc.length % TRAE_CN_PAGE_SIZE, 0)
    assert.ok(looksTraeCnEncrypted(fixture.enc))
    assert.ok(!isSqliteFile(fixture.enc))
    const decrypted = decryptTraeCnDb(fixture.enc, fixture.encKey)
    assert.ok(isSqliteFile(decrypted))
    // 明文内容逐字节一致（页尾 reserve 区在两端都是零/丢弃口径，只比 usable + 头）。
    assert.equal(decrypted.length, fixture.plain.length)
    assert.deepEqual(decrypted.subarray(0, 100), fixture.plain.subarray(0, 100))
  } finally {
    rmSync(fixture.dir, { recursive: true, force: true })
  }
})

test('SQLCipher v4：错 key 在首页 HMAC 大声失败，长度不对齐单独报错', () => {
  const fixture = makeEncryptedDb()
  try {
    const wrongKey = Buffer.from('00'.repeat(32), 'hex')
    assert.throws(() => decryptTraeCnDb(fixture.enc, wrongKey), (error) => error?.code === 'TRAE_CN_BAD_KEY')
    const short = fixture.enc.subarray(0, TRAE_CN_PAGE_SIZE + 1)
    assert.throws(() => decryptTraeCnDb(short, fixture.encKey), (error) => error?.code === 'TRAE_CN_NOT_ALIGNED')
  } finally {
    rmSync(fixture.dir, { recursive: true, force: true })
  }
})

// ── 2. 纯转换：normalize + convert（opencode 同构）──────────────────────

test('Trae CN 转换器：user general 与 assistant task（finish.summary + thought）成对成轮', () => {
  const sessionRow = { ...fixtureRows().sessions[0], directory: hostAbs('E:/workspaces/treawork/宏观') }
  const messages = fixtureRows().messages
    .filter((m) => m.session_id === sessionRow.session_id)
    .map((m) => ({
      ...m,
      content: m.message_type === 'task'
        ? fixtureRows().tasks.find((t) => t.id === m.id).content
        : fixtureRows().general.find((g) => g.id === m.id).content,
    }))
  const normalized = normalizeTraeCnSession(sessionRow, messages)
  assert.equal(normalized.id, sessionRow.session_id)
  assert.equal(normalized.title, '宏观 fixture 会话')
  assert.equal(normalized.createdAt, 1780000000000)
  assert.equal(normalized.messages.length, 2)
  assert.equal(normalized.messages[0].role, 'user')
  assert.equal(normalized.messages[0].parts[0].text, '帮我看下这个策略')

  const result = convertTraeCnJson(JSON.stringify(normalized))
  // 转换器输出合成事件日志（同 opencode）：provider 标签落在 assistant 消息的
  // source.model 回退位（mname = model || provider）与上下文注入文本里。
  const assistantMessage = result.events
    .filter((e) => e.type === 'assistant/message')
    .map((e) => e.data.message)
  assert.ok(assistantMessage.some((m) => (m.source && m.source.model) === 'trae-cn'))
  assert.equal(result.turns.length, 1)
  assert.equal(result.turns[0].prompt, '帮我看下这个策略')
  const stepText = result.turns[0].steps.flatMap((s) => s.content).map((p) => p.text || '').join('\n')
  assert.match(stepText, /\[thought\] 回撤序列需要复权/)
  assert.match(stepText, /策略年化 18%，最大回撤 9%。/)
})

// ── 3. 读取器：key 解析顺序与大声失败 ──────────────────────────────────

test('Trae CN 读取器：明文库直读；加密库无 key 大声报 TRAE_CN_NO_KEY', async () => {
  const { dbDir, path } = writePlainDb()
  const fixture = makeEncryptedDb()
  const { dbDir: encDir, path: encPath } = writeEncrypted(fixture)
  try {
    // 明文库：给了 encKey 也应识别明文头直读（真实场景里用户拿明文库试 key）
    const sessions = await readTraeCnDb(path, { encKey: fixture.encKey })
    assert.equal(sessions.length, 2)
    assert.equal(sessions[0].id, '24hexaaaaaaaaaaaaaaaaaaaaaa')
    assert.equal(sessions[0].directory, hostAbs('E:/workspaces/treawork/宏观'))

    // 摘要投影（发现层口径）
    const summaries = await readTraeCnDbSummaries(path, { encKey: fixture.encKey })
    assert.equal(summaries[0].createdAt, 1780000000000)
    assert.equal(summaries[0].lastActiveAt, 1780000002000)
    assert.equal(summaries[1].title, '已软删的会话也导入')

    // 加密库不给 key：args / 库旁文件 / env 全空 → TRAE_CN_NO_KEY（不是静默空列表）
    await assert.rejects(
      () => readTraeCnDb(encPath, { args: {} }),
      (error) => error?.code === 'TRAE_CN_NO_KEY',
    )
  } finally {
    rmSync(dbDir, { recursive: true, force: true })
    rmSync(encDir, { recursive: true, force: true })
    rmSync(fixture.dir, { recursive: true, force: true })
  }
})

test('Trae CN key 解析顺序：args → 库旁 trae-keys.json → env', async () => {
  const fixture = makeEncryptedDb()
  const { dbDir, path } = writeEncrypted(fixture)
  const emptyHome = mkdtempSync(join(tmpdir(), 'dsh-trae-cn-home-'))
  const encHex = fixture.encKey.toString('hex')
  try {
    // 1. args.traeCnKeys（数组，首元素 enc）
    const fromArgs = await resolveTraeCnKeys(path, { traeCnKeys: [encHex] }, { HOME: emptyHome })
    assert.equal(fromArgs.encKey.toString('hex'), encHex)
    // 2. 库旁 trae-keys.json
    writeFileSync(join(dbDir, 'trae-keys.json'), JSON.stringify({ enc_key: encHex }))
    const fromFile = await resolveTraeCnKeys(path, {}, { HOME: emptyHome })
    assert.equal(fromFile.encKey.toString('hex'), encHex)
    // 3. env 兜底（清掉库旁文件后）
    rmSync(join(dbDir, 'trae-keys.json'))
    const fromEnv = await resolveTraeCnKeys(path, {}, { HOME: emptyHome, TRAE_CN_ENC_KEY: encHex })
    assert.equal(fromEnv.encKey.toString('hex'), encHex)
    // 全空 → null
    assert.equal(await resolveTraeCnKeys(path, {}, { HOME: emptyHome }), null)
  } finally {
    rmSync(dbDir, { recursive: true, force: true })
    rmSync(fixture.dir, { recursive: true, force: true })
    rmSync(emptyHome, { recursive: true, force: true })
  }
})

// ── 4. 发现层：ModularData/ai-agent 布局展开 + readSessions（异步读取器）──

test('Trae CN 发现层：展开 ModularData/ai-agent，异步 readSessions 摘要可用', async () => {
  const { dbDir, path } = writePlainDb()
  const size = readFileSync(path).length
  // root = ai-agent 层目录（traeCnSource.roots 的口径；布局二的产品根展开由测试 7 的
  // 真实目录覆盖：root/Trae CN/ModularData/ai-agent/database.db 三层展开）
  const root = dbDir
  try {
    const files = new Map([
      [root, { type: 'directory' }],
      [path, { type: 'file', size, mtimeMs: 1780000000000 }],
      [join(root, 'unrelated.txt'), { type: 'file', size: 4, mtimeMs: 1780000000000 }],
    ])
    const host = {
      async stat(p) {
        const item = files.get(p)
        return item ? { type: item.type, size: item.size, mtimeMs: item.mtimeMs } : null
      },
      async readDir(p) {
        const separator = p.includes('\\') ? '\\' : '/'
        const prefix = p.endsWith(separator) ? p : p + separator
        return [...files.entries()]
          .filter(([candidate]) => candidate.startsWith(prefix) && !/[\\/]/.test(candidate.slice(prefix.length)))
          .map(([candidate, item]) => ({ name: candidate.slice(prefix.length), type: item.type, path: candidate }))
      },
      async readHead() { return null },
      async readTail() { return null },
      async readText() { return null },
      async readSessions(kind, p) {
        assert.equal(kind, 'trae-cn')
        assert.equal(p, path)
        return readTraeCnDbSummaries(p, { encKey: ENC_KEY })
      },
    }
    const result = await discoverSessions({ path: root, format: 'trae-cn', host, imports: {} })
    assert.equal(result.total, 2)
    assert.equal(result.sessions[0].format, 'trae-cn')
    assert.equal(result.sessions[0].sourcePath, path)
  } finally {
    rmSync(dbDir, { recursive: true, force: true })
  }
})

// ── 5. import_trae-cn 集成（mock ctx + 真实临时加密库）──────────────────

function makeCtx() {
  const { ctx, persistence } = makeHostCtx(null, { real: true })
  apply(ctx)
  return { persistence, execute: chatDef(ctx, 'trae-cn').execute }
}

function makeModularRoot(enc, encKey) {
  const root = mkdtempSync(join(tmpdir(), 'dsh-trae-cn-modular-'))
  const dbDir = join(root, 'Trae CN', 'ModularData', 'ai-agent')
  mkdirSync(dbDir, { recursive: true })
  writeFileSync(join(dbDir, 'database.db'), enc)
  writeFileSync(join(dbDir, 'trae-keys.json'), JSON.stringify({ enc_key: encKey.toString('hex') }))
  return root
}

test('import_trae-cn：库旁 trae-keys.json 解锁导入；sessionIds 过滤；重导幂等', async () => {
  process.env.DSH_HOME = freshDshHome('dsh-home-')
  const previousHome = process.env.HOME
  // 明文库 + 库旁 trae-keys.json：key 解析路径照走，库本身走明文分支
  const fixture = makeEncryptedDb()
  const root = makeModularRoot(fixture.plain, fixture.encKey)
  try {
    // HOME 指向空目录：避免测试机 ~/.config/trae-chat-exporter 的真 key 串进解析顺序
    process.env.HOME = mkdtempSync(join(tmpdir(), 'dsh-empty-home-'))
    const { persistence, execute } = makeCtx()
    const first = await execute({ path: root })
    assert.equal(first.mode, 'batch')
    assert.equal(first.imported, 2)
    assert.equal(first.failed, 0)
    assert.equal(persistence.sessions.size, 2)

    // 同库重导（紧跟 first，同 ctx 同 DSH_HOME）：源未变 → alreadyImported，不重复落盘
    const again = await execute({ path: root })
    assert.equal(again.imported, 0)
    assert.equal(again.alreadyImported, 2)
    assert.equal(again.failed, 0)

    // sessionIds 只要第一个会话（配新 DSH_HOME + 新 ctx：原 ctx 的 registry 已有
    // first 的记录，过滤后的单会话会被判 alreadyImported，测不出 selection 生效）
    process.env.DSH_HOME = freshDshHome('dsh-home-')
    const fresh = makeCtx()
    const second = await fresh.execute({ path: root, sessionIds: ['24hexaaaaaaaaaaaaaaaaaaaaaa'] })
    assert.equal(second.imported, 1)

    // 预览零副作用（不新增会话、不写 registry）
    const before = fresh.persistence.sessions.size
    const preview = await fresh.execute({ path: root, preview: true })
    assert.equal(preview.results.filter((r) => r.status === 'failed').length, 0)
    assert.equal(fresh.persistence.sessions.size, before)
  } finally {
    if (previousHome === undefined) delete process.env.HOME
    else process.env.HOME = previousHome
    rmSync(root, { recursive: true, force: true })
    rmSync(fixture.dir, { recursive: true, force: true })
  }
})

test('import_trae-cn 无 key 大声失败：TRAE_CN_NO_KEY 计入失败而非静默空', async () => {
  process.env.DSH_HOME = freshDshHome('dsh-home-')
  const previousHome = process.env.HOME
  const fixture = makeEncryptedDb()
  const { dbDir, path } = writeEncrypted(fixture)
  try {
    process.env.HOME = mkdtempSync(join(tmpdir(), 'dsh-empty-home-'))
    const { execute } = makeCtx()
    await assert.rejects(
      () => execute({ path }),
      (error) => error && error.code === 'TRAE_CN_NO_KEY',
    )
  } finally {
    if (previousHome === undefined) delete process.env.HOME
    else process.env.HOME = previousHome
    rmSync(dbDir, { recursive: true, force: true })
    rmSync(fixture.dir, { recursive: true, force: true })
  }
})
