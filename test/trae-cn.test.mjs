// Trae CN coverage: SQLCipher v4 page crypto round-trip, pure conversion, encrypted
// database reading (key resolution order, loud failures), discovery metadata, and
// import_trae-cn integration on real temporary databases. Fixtures are synthetic.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync, rmSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createCipheriv, createHmac, randomBytes } from 'node:crypto'

import {
  convertTraeCnJson, normalizeTraeCnSession,
} from '../lib/convert/trae-cn.mjs'
import {
  deriveTraeCnHmacKey, TRAE_CN_PAGE_SIZE, TRAE_CN_RESERVED,
} from '../lib/convert/trae-cn-crypto.mjs'
import {
  readTraeCnDb, readTraeCnDbSummaries, resolveTraeCnKeys,
} from '../lib/sources/trae-cn.mjs'
import { writeTraeCnSnapshot } from '../lib/sources/trae-cn-snapshot.mjs'
import { discoverSessions } from '../lib/discovery.mjs'
import { apply } from '../lib/index.mjs'
import { hostAbs } from './_support/host-path.mjs'
import { makeCtx as makeHostCtx, chatDef } from './_support/fake-host.mjs'

// ── 夹具：合成 Trae CN 库（chat_session / chat_message / content 子表 / project）──

const ENC_KEY = Buffer.alloc(32, 0x42)
const USABLE_PAGE_SIZE = TRAE_CN_PAGE_SIZE - TRAE_CN_RESERVED
const COMMITTED_WAL_TEXT = '已提交的 WAL 消息：' + '追加页正文'.repeat(2000)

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

function buildPlainDb(path, rows, { reserve = false } = {}) {
  if (reserve) {
    // node:sqlite 没有暴露 SQLITE_FCNTL_RESERVE_BYTES。只修改空库首页的保留字节
    // 和空 B-tree 的单元区起点，再让 SQLite 按新的页可用空间建表并写入数据。
    const empty = new DatabaseSync(path)
    empty.exec('PRAGMA page_size = 4096; VACUUM')
    empty.close()
    const page = readFileSync(path)
    assert.equal(page.length, TRAE_CN_PAGE_SIZE)
    assert.equal(page[100], 13)
    assert.equal(page.readUInt16BE(103), 0)
    page[20] = TRAE_CN_RESERVED
    page.writeUInt16BE(USABLE_PAGE_SIZE, 105)
    writeFileSync(path, page)
  }
  const db = new DatabaseSync(path)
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

// 明文库按 SQLCipher 页布局创建，解密后的页可直接交给 SQLite。
function makeEncryptedDb({ wal = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-trae-cn-'))
  const plainPath = join(dir, 'plain.db')
  buildPlainDb(plainPath, fixtureRows(), { reserve: true })
  const salt = randomBytes(16)
  const hmacKey = deriveTraeCnHmacKey(ENC_KEY, salt)
  const images = wal ? makeWalImages(plainPath, salt, hmacKey) : { plain: readFileSync(plainPath) }
  const enc = encryptDb(images.plain, salt, hmacKey)
  return { dir, ...images, enc, encKey: ENC_KEY }
}

// 把明文库写盘并返回路径（读取器/发现层/导入集成的夹具入口）。
function writePlainDb() {
  const dbDir = mkdtempSync(join(tmpdir(), 'dsh-trae-cn-plain-'))
  const path = join(dbDir, 'database.db')
  buildPlainDb(path, fixtureRows())
  return { dbDir, path }
}

function encryptPage(page, pageNo, salt, hmacKey) {
  const iv = randomBytes(16)
  const offset = pageNo === 1 ? 16 : 0
  const cipher = createCipheriv('aes-256-cbc', ENC_KEY, iv)
  cipher.setAutoPadding(false)
  const ciphertext = Buffer.concat([cipher.update(page.subarray(offset, USABLE_PAGE_SIZE)), cipher.final()])
  const pageNumber = Buffer.alloc(4)
  pageNumber.writeUInt32LE(pageNo)
  const tag = createHmac('sha512', hmacKey).update(ciphertext).update(iv).update(pageNumber).digest()
  return Buffer.concat([salt.subarray(0, offset), ciphertext, iv, tag])
}

function encryptDb(plain, salt, hmacKey) {
  const pages = []
  for (let offset = 0; offset < plain.length; offset += TRAE_CN_PAGE_SIZE) {
    const page = plain.subarray(offset, offset + TRAE_CN_PAGE_SIZE)
    pages.push(encryptPage(page, offset / TRAE_CN_PAGE_SIZE + 1, salt, hmacKey))
  }
  return Buffer.concat(pages)
}

function makeWalImages(path, salt, hmacKey) {
  const db = new DatabaseSync(path)
  try {
    db.exec('PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0')
    const plain = readFileSync(path)
    const update = db.prepare('UPDATE chat_message_general SET content = ? WHERE id = 1')
    const content = (text) => JSON.stringify([{ type: 'text', text_content: text }])
    db.exec('BEGIN; PRAGMA user_version = 42')
    update.run(content(COMMITTED_WAL_TEXT))
    db.exec('COMMIT')
    const walPath = path + '-wal'
    const committedLength = readFileSync(walPath).length
    update.run(content(COMMITTED_WAL_TEXT.replace('已提交', '未提交')))
    const wal = readFileSync(walPath)
    assert.ok(wal.length > committedLength)
    const basePages = plain.length / TRAE_CN_PAGE_SIZE
    return { plain, wal: encryptWal(wal, committedLength, basePages, salt, hmacKey) }
  } finally {
    db.close()
  }
}

function encryptWal(wal, committedLength, basePages, salt, hmacKey) {
  const headerLength = 32
  const frameHeaderLength = 24
  const frameLength = frameHeaderLength + TRAE_CN_PAGE_SIZE
  const littleEndian = wal.readUInt32BE(0) === 0x377f0682
  const readWord = (bytes, offset) => littleEndian ? bytes.readUInt32LE(offset) : bytes.readUInt32BE(offset)
  let checksum1 = wal.readUInt32BE(24)
  let checksum2 = wal.readUInt32BE(28)
  const checksum = (bytes) => {
    for (let offset = 0; offset < bytes.length; offset += 8) {
      checksum1 = (checksum1 + readWord(bytes, offset) + checksum2) >>> 0
      checksum2 = (checksum2 + readWord(bytes, offset + 4) + checksum1) >>> 0
    }
  }
  const out = Buffer.from(wal)
  const committedPages = []
  for (let offset = headerLength; offset < out.length; offset += frameLength) {
    const pageNo = wal.readUInt32BE(offset)
    const pageOffset = offset + frameHeaderLength
    const page = encryptPage(wal.subarray(pageOffset, pageOffset + TRAE_CN_PAGE_SIZE), pageNo, salt, hmacKey)
    // 用 SQLite 生成真实的后续页内容，再移除其提交标记，模拟已写盘的未提交尾部。
    if (offset >= committedLength) out.writeUInt32BE(0, offset + 4)
    else committedPages.push(pageNo)
    checksum(out.subarray(offset, offset + 8))
    checksum(page)
    out.writeUInt32BE(checksum1, offset + 16)
    out.writeUInt32BE(checksum2, offset + 20)
    page.copy(out, pageOffset)
  }
  assert.ok(committedPages.includes(1))
  const committedDbPages = out.readUInt32BE(committedLength - frameLength + 4)
  assert.ok(committedDbPages > basePages)
  assert.ok(committedPages.includes(committedDbPages))
  return out
}

// 把加密库写盘并返回路径。
function writeEncrypted(fixture) {
  const dbDir = mkdtempSync(join(tmpdir(), 'dsh-trae-cn-db-'))
  const path = join(dbDir, 'database.db')
  writeFileSync(path, fixture.enc)
  if (fixture.wal) writeFileSync(path + '-wal', fixture.wal)
  return { dbDir, path }
}

// ── 1. SQLCipher 快照：恢复明文 SQLite 与报告认证失败 ─────────────────────

test('SQLCipher v4 快照逐字节恢复明文 SQLite', async () => {
  const fixture = makeEncryptedDb()
  const path = join(fixture.dir, 'database.db')
  const snapshotPath = join(fixture.dir, 'snapshot.db')
  try {
    writeFileSync(path, fixture.enc)
    await writeTraeCnSnapshot(path, snapshotPath, { encKey: fixture.encKey })
    assert.deepEqual(readFileSync(snapshotPath), fixture.plain)
  } finally {
    rmSync(fixture.dir, { recursive: true, force: true })
  }
})

test('SQLCipher v4：错 key 在首页 HMAC 大声失败，长度不对齐单独报错', async () => {
  const fixture = makeEncryptedDb()
  const path = join(fixture.dir, 'database.db')
  const snapshotPath = join(fixture.dir, 'snapshot.db')
  try {
    writeFileSync(path, fixture.enc)
    await assert.rejects(
      () => writeTraeCnSnapshot(path, snapshotPath, { encKey: Buffer.alloc(32) }),
      { code: 'TRAE_CN_BAD_KEY' },
    )
    writeFileSync(path, fixture.enc.subarray(0, TRAE_CN_PAGE_SIZE + 1))
    await assert.rejects(
      () => writeTraeCnSnapshot(path, snapshotPath, { encKey: fixture.encKey }),
      { code: 'TRAE_CN_NOT_ALIGNED' },
    )
  } finally {
    rmSync(fixture.dir, { recursive: true, force: true })
  }
})

test('Trae CN 读取器拒绝认证标签损坏的后续页', async () => {
  const fixture = makeEncryptedDb()
  const { dbDir, path } = writeEncrypted(fixture)
  try {
    const keys = { encKey: fixture.encKey }
    const sessions = await readTraeCnDb(path, { keys })
    assert.equal(sessions.length, 2)

    // 只改第 2 页的 HMAC，保证 SQLite 内容仍可解密，只有逐页认证能发现。
    fixture.enc[2 * TRAE_CN_PAGE_SIZE - 1] ^= 1
    writeFileSync(path, fixture.enc)
    await assert.rejects(() => readTraeCnDb(path, { keys }), { code: 'TRAE_CN_PAGE_AUTH' })
  } finally {
    rmSync(dbDir, { recursive: true, force: true })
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

test('Trae CN 读取器：明文库直读；加密库无 key 大声报 TRAE_CN_NO_KEY', async (t) => {
  const { dbDir, path } = writePlainDb()
  const fixture = makeEncryptedDb()
  const { dbDir: encDir, path: encPath } = writeEncrypted(fixture)
  try {
    // 明文库：给了 encKey 也应识别明文头直读（真实场景里用户拿明文库试 key）
    const keys = { encKey: fixture.encKey }
    const sessions = await readTraeCnDb(path, { keys })
    assert.equal(sessions.length, 2)
    assert.equal(sessions[0].id, '24hexaaaaaaaaaaaaaaaaaaaaaa')
    assert.equal(sessions[0].directory, hostAbs('E:/workspaces/treawork/宏观'))

    // 摘要投影（发现层口径）
    const summaries = await readTraeCnDbSummaries(path, { keys })
    assert.equal(summaries[0].createdAt, 1780000000000)
    assert.equal(summaries[0].lastActiveAt, 1780000100000)
    assert.equal(summaries[1].title, '已软删的会话也导入')

    setTestEnvironment(t, { HOME: encDir, TRAE_CN_ENC_KEY: undefined, TRAE_CN_HMAC_KEY: undefined })
    await assert.rejects(() => readTraeCnDb(encPath), { code: 'TRAE_CN_NO_KEY' })
  } finally {
    rmSync(dbDir, { recursive: true, force: true })
    rmSync(encDir, { recursive: true, force: true })
    rmSync(fixture.dir, { recursive: true, force: true })
  }
})

test('Trae CN key 解析顺序：库旁文件 → 用户配置 → 环境变量', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dsh-trae-cn-home-'))
  const dbDir = join(home, 'db')
  const configDir = join(home, '.config', 'trae-chat-exporter')
  const path = join(dbDir, 'database.db')
  const siblingKeyFile = join(dbDir, 'keys.json')
  const configKeyFile = join(configDir, 'trae-keys.json')
  const envEncKey = Buffer.alloc(32, 0x51)
  const envHmacKey = Buffer.alloc(32, 0x52)
  const env = { HOME: home, TRAE_CN_ENC_KEY: envEncKey.toString('hex'), TRAE_CN_HMAC_KEY: envHmacKey.toString('hex') }
  const configKey = Buffer.alloc(32, 0x53)
  try {
    mkdirSync(dbDir)
    mkdirSync(configDir, { recursive: true })
    writeFileSync(siblingKeyFile, JSON.stringify({ enc_key: ENC_KEY.toString('hex') }))
    writeFileSync(configKeyFile, JSON.stringify([{ enc_key: configKey.toString('hex') }]))
    assert.deepEqual(await resolveTraeCnKeys(path, env), { encKey: ENC_KEY, hmacKey: null })

    rmSync(siblingKeyFile)
    assert.deepEqual(await resolveTraeCnKeys(path, env), { encKey: configKey, hmacKey: null })

    rmSync(configKeyFile)
    assert.deepEqual(await resolveTraeCnKeys(path, env), { encKey: envEncKey, hmacKey: envHmacKey })
    const legacyKey = ENC_KEY.toString('hex')
    assert.equal(await resolveTraeCnKeys(path, { HOME: home, traeCnKeys: [legacyKey], trae_cn_keys: legacyKey }), null)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

function setTestEnvironment(t, values) {
  for (const [name, value] of Object.entries(values)) {
    const previous = process.env[name]
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
    t.after(() => {
      if (previous === undefined) delete process.env[name]
      else process.env[name] = previous
    })
  }
}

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
        return readTraeCnDbSummaries(p)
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

test('import_trae-cn：库旁 trae-keys.json 解锁导入；sessionIds 过滤；重导幂等', async (t) => {
  const fixture = makeEncryptedDb()
  const root = makeModularRoot(fixture.enc, fixture.encKey)
  setTestEnvironment(t, { DSH_HOME: join(root, 'dsh-home') })
  try {
    const { persistence, execute } = makeCtx()
    const first = await execute({ path: root })
    assert.equal(first.mode, 'batch')
    assert.equal(first.imported, 2)
    assert.equal(first.failed, 0)
    assert.equal(persistence.sessions.size, 2)
    const events = [...persistence.sessions.values()].flatMap((session) => session.events)
    assert.match(JSON.stringify(events.filter((event) => event.type === 'user/message')), /帮我看下这个策略/)
    assert.match(JSON.stringify(events.filter((event) => event.type === 'assistant/message')), /策略年化 18%，最大回撤 9%。/)

    // 同库重导（紧跟 first，同 ctx 同 DSH_HOME）：源未变 → alreadyImported，不重复落盘
    const again = await execute({ path: root })
    assert.equal(again.imported, 0)
    assert.equal(again.alreadyImported, 2)
    assert.equal(again.failed, 0)

    // sessionIds 只要第一个会话（配新 DSH_HOME + 新 ctx：原 ctx 的 registry 已有
    // first 的记录，过滤后的单会话会被判 alreadyImported，测不出 selection 生效）
    process.env.DSH_HOME = join(root, 'dsh-home-fresh')
    const fresh = makeCtx()
    const second = await fresh.execute({ path: root, sessionIds: ['24hexaaaaaaaaaaaaaaaaaaaaaa'] })
    assert.equal(second.imported, 1)

    // 预览零副作用（不新增会话、不写 registry）
    const before = fresh.persistence.sessions.size
    const preview = await fresh.execute({ path: root, preview: true })
    assert.equal(preview.results.filter((r) => r.status === 'failed').length, 0)
    assert.equal(fresh.persistence.sessions.size, before)
  } finally {
    rmSync(root, { recursive: true, force: true })
    rmSync(fixture.dir, { recursive: true, force: true })
  }
})

test('Trae CN 加密 WAL：读取已提交的追加页并忽略未提交的尾部', async () => {
  const fixture = makeEncryptedDb({ wal: true })
  const { dbDir, path } = writeEncrypted(fixture)
  try {
    const keys = { encKey: fixture.encKey }
    const sessions = await readTraeCnDb(path, { keys })
    assert.equal(sessions[0].messages[0].parts[0].text, COMMITTED_WAL_TEXT)
    assert.deepEqual(readFileSync(path + '-wal'), fixture.wal)
    assert.deepEqual(readFileSync(path), fixture.enc)
  } finally {
    rmSync(dbDir, { recursive: true, force: true })
    rmSync(fixture.dir, { recursive: true, force: true })
  }
})

test('import_trae-cn 无 key 大声失败：TRAE_CN_NO_KEY 计入失败而非静默空', async (t) => {
  const fixture = makeEncryptedDb()
  const { dbDir, path } = writeEncrypted(fixture)
  setTestEnvironment(t, {
    DSH_HOME: join(dbDir, 'dsh-home'),
    HOME: dbDir,
    TRAE_CN_ENC_KEY: undefined,
    TRAE_CN_HMAC_KEY: undefined,
  })
  try {
    const { execute } = makeCtx()
    await assert.rejects(() => execute({ path }), { code: 'TRAE_CN_NO_KEY' })
  } finally {
    rmSync(dbDir, { recursive: true, force: true })
    rmSync(fixture.dir, { recursive: true, force: true })
  }
})
