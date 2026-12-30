// test/qwen-agent-e.test.mjs — Agent E 复审（PR #148, ca47d208）新增回归：
// A 纯图片用户轮保留、B qwen:// 双默认库路由、C 有界图片读取、D 伪路径幂等/预览。
// 全合成夹具，不掺任何真实正文；两代 SQLite 库在临时目录里现造现毁。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import {
  qwenDefaultDbPaths, qwenImageResolver, previewQwenDbFile, importQwenDbFile,
} from '../lib/sources/qwen.mjs'
import { convertQwenChatJson, MAX_IMAGE_FILE_BYTES } from '../lib/convert/qwen.mjs'
import { validateSessionEvents } from '../lib/convert/index.mjs'
import { makeCtx } from './_support/fake-host.mjs'
import { freshDshHome } from './_support/tmp-db.mjs'
import { clearScanCache, clearInflightScans } from '../lib/discovery.mjs'

const DatabaseSync = createRequire(import.meta.url)('node:sqlite').DatabaseSync

const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex')

// 在指定路径建一个最小千问二代库（chats/sub_chats/messages，秒级时间、全合成正文）。
// 用 CREATE TABLE IF NOT EXISTS 仅在**同一夹具被重复 seed 同一路径**时避免撞车；
// 本套用例仍然依赖 qwenDefaultDbPaths() 在 POSIX 上把 APPDATA 当可注入根，
// 让 CN / intl 落到临时目录下两个不同文件，绝不把「两库并存」塌成单库。
function seedDb(dbPath, chatId, title, question) {
  mkdirSync(join(dbPath, '..'), { recursive: true })
  const db = new DatabaseSync(dbPath)
  try {
    db.exec('CREATE TABLE IF NOT EXISTS chats (id TEXT PRIMARY KEY, name TEXT, project_id TEXT, created_at INTEGER, updated_at INTEGER, archived_at INTEGER, worktree_path TEXT, additional_directories TEXT, output_directory TEXT, source TEXT, chat_type TEXT, ext TEXT, deleted_at INTEGER)')
    db.exec('CREATE TABLE IF NOT EXISTS sub_chats (id TEXT PRIMARY KEY, name TEXT, chat_id TEXT, session_id TEXT, mode TEXT, messages TEXT, created_at INTEGER, updated_at INTEGER, model_level TEXT, ext TEXT, message_feedbacks TEXT)')
    db.exec('CREATE TABLE IF NOT EXISTS messages (id TEXT PRIMARY KEY, message_id TEXT, chat_id TEXT, sub_chat_id TEXT, sequence INTEGER, role TEXT, parts TEXT, metadata TEXT, searchable_text TEXT, created_at INTEGER, updated_at INTEGER)')
    db.prepare('INSERT OR REPLACE INTO chats VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)')
      .run(chatId, title, null, 1000, 2000, null, null, null, null, null, 'task', null, null)
    db.prepare('INSERT OR REPLACE INTO sub_chats VALUES (?,?,?,?,?,?,?,?,?,?,?)')
      .run('sub-' + chatId, 'sub', chatId, 'runtime-' + chatId, 'agent', '[]', 0, 0, null, '{}', '{}')
    db.prepare('INSERT OR REPLACE INTO messages VALUES (?,?,?,?,?,?,?,?,?,?,?)')
      .run('m1-' + chatId, 'mid1', chatId, 'sub-' + chatId, 0, 'user', JSON.stringify([{ type: 'text', text: question }]), '{}', '', 1000, 1000)
    db.prepare('INSERT OR REPLACE INTO messages VALUES (?,?,?,?,?,?,?,?,?,?,?)')
      .run('m2-' + chatId, 'mid2', chatId, 'sub-' + chatId, 1, 'assistant', JSON.stringify([{ type: 'text', text: 'answer' }]), JSON.stringify({ modelId: 'qwen-synth' }), '', 2000, 2000)
  } finally { db.close() }
}

const imgPart = { type: 'data-image', data: { url: 'E:/demo/only.png', mediaType: 'image/png' } }
const chatOf = (parts) => JSON.stringify({
  id: 'c1', title: '合成标题', createdAt: 1000,
  messages: [
    { id: 'u1', role: 'user', createdAt: 100, parts },
    { id: 'a1', role: 'assistant', createdAt: 110, parts: [{ type: 'text', text: '答' }] },
  ],
})

// ── A：纯图片用户轮的保留判定 ──────────────────────────────────────────────
//
// 修复前 convertQwenChatJson 用 `texts.length === 0 && !有 image 块` 判定用户轮是否
// 可导入：一条「只有 data-image」的提问，若图片字节读不到（缺文件 / 非图片 / 超限），
// image 块没建成、占位文本又不算 texts，于是整条 user 记录被跳过，只剩 assistant
// 兜底轮——imagesDegraded 计了 1，面板却看不到 [image] 占位，且当会话仅有这一条用户
// 消息时整个会话被 isEmptyConversion 当成「no user turns」跳过（把「降级要大声」吞掉）。
test('A：纯图片提问读图失败仍保留 user 轮，prompt 落 [image] 占位（修复前整轮被跳过）', () => {
  const degraded = convertQwenChatJson(chatOf([imgPart]), { imageResolver: () => null })
  assert.equal(degraded.turns.length, 1, 'user 轮必须保留')
  assert.equal(degraded.turns[0].prompt, '[image]')
  assert.equal(degraded.imagesDegraded, 1)
  const userEv = degraded.events.find((e) => e.type === 'user/message' && e.data.source && e.data.source.kind === 'user')
  assert.deepEqual(userEv.data.content, [{ type: 'text', text: '[image]' }])
  assert.equal(validateSessionEvents(degraded.events).ok, true)
})

test('A：纯图片读成功落 image 块；混合 text/image 读失败拼 [image]\\n文本；非法/空/超限字节一律降级不静默', () => {
  const good = convertQwenChatJson(chatOf([imgPart]), { imageResolver: () => PNG })
  assert.equal(good.turns.length, 1)
  assert.ok(good.turns[0].promptBlocks && good.turns[0].promptBlocks.some((b) => b.type === 'image'))
  assert.equal(good.imagesDegraded, undefined)

  const mixed = convertQwenChatJson(chatOf([imgPart, { type: 'text', text: '看图' }]), { imageResolver: () => null })
  assert.equal(mixed.turns[0].prompt, '[image]\n看图')
  assert.equal(mixed.imagesDegraded, 1)

  for (const bytes of [Buffer.from('not an image at all'), Buffer.alloc(0), Buffer.alloc(MAX_IMAGE_FILE_BYTES + 1)]) {
    const o = convertQwenChatJson(chatOf([imgPart]), { imageResolver: () => bytes })
    assert.equal(o.turns.length, 1)
    assert.equal(o.turns[0].prompt, '[image]')
    assert.equal(o.imagesDegraded, 1)
  }
})

test('A：纯注入文本 / 空 parts 仍不虚构 [image] 轮次（回归保护：不扩大导入面）', () => {
  const injected = convertQwenChatJson(chatOf([{ type: 'text', text: '<system-reminder>x</system-reminder>' }]))
  assert.equal(injected.imagesDegraded, undefined)
  assert.equal(injected.turns[0].prompt, '')
  const empty = convertQwenChatJson(chatOf([]))
  assert.equal(empty.imagesDegraded, undefined)
  assert.ok(!JSON.stringify(empty.events).includes('"[image]"'))
})

// A 端到端：仅有「一条读不到的图片」提问的会话，整会话不得按 no user turns 跳过。
test('A 端到端：纯图片会话（读失败）导入成功、不报 no user turns', async () => {
  const f = mkdtempSync(join(tmpdir(), 'dsh-qwen-a-e2e-'))
  const prevDSH = process.env.DSH_HOME
  process.env.DSH_HOME = freshDshHome('dsh-home-qwen-a-')
  try {
    const dbPath = join(f, 'agents.db')
    mkdirSync(f, { recursive: true })
    const db = new DatabaseSync(dbPath)
    db.exec('CREATE TABLE chats (id TEXT PRIMARY KEY, name TEXT, project_id TEXT, created_at INTEGER, updated_at INTEGER, archived_at INTEGER, worktree_path TEXT, additional_directories TEXT, output_directory TEXT, source TEXT, chat_type TEXT, ext TEXT, deleted_at INTEGER)')
    db.exec('CREATE TABLE sub_chats (id TEXT PRIMARY KEY, name TEXT, chat_id TEXT, session_id TEXT, mode TEXT, messages TEXT, created_at INTEGER, updated_at INTEGER, model_level TEXT, ext TEXT, message_feedbacks TEXT)')
    db.exec('CREATE TABLE messages (id TEXT PRIMARY KEY, message_id TEXT, chat_id TEXT, sub_chat_id TEXT, sequence INTEGER, role TEXT, parts TEXT, metadata TEXT, searchable_text TEXT, created_at INTEGER, updated_at INTEGER)')
    db.prepare('INSERT INTO chats VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)').run('c-img', '图片会话', null, 1000, 2000, null, null, null, null, null, 'task', null, null)
    db.prepare('INSERT INTO sub_chats VALUES (?,?,?,?,?,?,?,?,?,?,?)').run('s1', 's', 'c-img', 'r1', 'agent', '[]', 0, 0, null, '{}', '{}')
    db.prepare('INSERT INTO messages VALUES (?,?,?,?,?,?,?,?,?,?,?)')
      .run('m1', 'mid1', 'c-img', 's1', 0, 'user', JSON.stringify([imgPart]), '{}', '', 1000, 1000)
    db.prepare('INSERT INTO messages VALUES (?,?,?,?,?,?,?,?,?,?,?)')
      .run('m2', 'mid2', 'c-img', 's1', 1, 'assistant', JSON.stringify([{ type: 'text', text: '答' }]), JSON.stringify({ modelId: 'qwen-synth' }), '', 2000, 2000)
    db.close()
    const { ctx, persistence } = makeCtx({})
    const out = await importQwenDbFile(ctx, { displayPath: dbPath }, { path: dbPath }, { registryDir: process.env.DSH_HOME })
    assert.ok(!out.results.some((r) => r.skipReason && /no user turns/.test(r.skipReason)), JSON.stringify(out))
    assert.equal(out.results.filter((r) => r.status === 'imported').length, 1, JSON.stringify(out))
    const item = out.results.find((r) => r.status === 'imported')
    assert.equal(item.imagesDegraded, undefined, '转换器已把 [image] 写进 IR，宿主层 v3 落地降级另计：' + JSON.stringify(item))
    assert.equal(persistence.sessions.size, 1)
    const saved = persistence.sessions.get(item.sessionId)
    const userEv = saved.events.find((e) => e.type === 'user/message' && e.data.source && e.data.source.kind === 'user')
    assert.ok(userEv.data.content.some((b) => b.type === 'text' && b.text.includes('[image]')), JSON.stringify(userEv.data.content))
  } finally {
    if (prevDSH === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = prevDSH
    rmSync(f, { recursive: true, force: true })
  }
})

// ── B：qwen:// 伪路径的两个默认库路由 ────────────────────────────────────
//
// 修复前 qwenTarget 写死 qwenDefaultDbPaths()[0]（CN 库）：国际版 QwenWork 库独有的会话
// 走 qwen://<id> 时永远报「qwen 会话不存在」，面板列得出（发现层扫了两库）、按短链导入却
// 打不开。发现层（claude.mjs 的 roots / qwenRuntimeIds）本就并列两库，导入侧必须同源。
function withAppDataRoot(fn) {
  const appData = mkdtempSync(join(tmpdir(), 'dsh-qwen-b-'))
  const prevAppData = process.env.APPDATA
  const prevDSH = process.env.DSH_HOME
  process.env.APPDATA = appData
  process.env.DSH_HOME = freshDshHome('dsh-home-qwen-b-')
  try {
    return Promise.resolve(fn(appData, qwenDefaultDbPaths())).finally(() => {
      if (prevAppData === undefined) delete process.env.APPDATA; else process.env.APPDATA = prevAppData
      if (prevDSH === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = prevDSH
      rmSync(appData, { recursive: true, force: true })
    })
  } catch (err) {
    if (prevAppData === undefined) delete process.env.APPDATA; else process.env.APPDATA = prevAppData
    if (prevDSH === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = prevDSH
    rmSync(appData, { recursive: true, force: true })
    return Promise.reject(err)
  }
}

test('B：qwen:// 路由到 intl QwenWork 库（仅国际版有该会话）——修复前固定 CN 库、报不存在', async () => {
  await withAppDataRoot(async (_appData, [_cnPath, intlPath]) => {
    seedDb(intlPath, 'chat-intl', 'title-intl', 'q-intl')
    const { ctx, persistence } = makeCtx({})
    const pv = await previewQwenDbFile(ctx, { displayPath: 'qwen://chat-intl' }, { path: 'qwen://chat-intl' })
    assert.equal(pv.results.length, 1, JSON.stringify(pv))
    assert.equal(pv.results[0].skipped, 0, JSON.stringify(pv))
    assert.equal(pv.results[0].title, 'title-intl')
    const imp = await importQwenDbFile(ctx, { displayPath: 'qwen://chat-intl' }, { path: 'qwen://chat-intl' }, { registryDir: process.env.DSH_HOME })
    assert.equal(imp.results.filter((r) => r.status === 'imported').length, 1, JSON.stringify(imp))
    assert.equal(persistence.sessions.size, 1)
  })
})

test('B：仅 CN 库有会话 → 走 CN 库；两库都没有 → 大声报不存在（不静默错库）', async () => {
  await withAppDataRoot(async (_appData, [cnPath, _intlPath]) => {
    seedDb(cnPath, 'chat-cn', 'title-cn', 'q-cn')
    const { ctx } = makeCtx({})
    const pv = await previewQwenDbFile(ctx, { displayPath: 'qwen://chat-cn' }, { path: 'qwen://chat-cn' })
    assert.equal(pv.results.length, 1)
    assert.equal(pv.results[0].title, 'title-cn')
    const miss = await previewQwenDbFile(ctx, { displayPath: 'qwen://ghost' }, { path: 'qwen://ghost' })
    assert.ok(miss.results.some((r) => /qwen 会话不存在/.test(r.skipReason || '')), JSON.stringify(miss))
    assert.ok(!miss.results.some((r) => r.title === 'title-cn'), '不存在的 id 不得回退到别的会话：' + JSON.stringify(miss))
  })
})

test('B：两库同名 chat id → 按默认库顺序取首库（CN 优先），确定性、不随机', async () => {
  await withAppDataRoot(async (_appData, [cnPath, intlPath]) => {
    seedDb(cnPath, 'chat-dup', 'title-cn', 'q-cn')
    seedDb(intlPath, 'chat-dup', 'title-intl', 'q-intl')
    const { ctx } = makeCtx({})
    const pv = await previewQwenDbFile(ctx, { displayPath: 'qwen://chat-dup' }, { path: 'qwen://chat-dup' })
    assert.equal(pv.results.length, 1)
    assert.equal(pv.results[0].title, 'title-cn', '同名 id 取首库（CN）：' + JSON.stringify(pv))
  })
})

test('B：显式 .db 路径不受伪路径解析影响；qwen:// 短链与显式路径同会话幂等（同 dshId）', async () => {
  await withAppDataRoot(async (_appData, [cnPath, _intlPath]) => {
    seedDb(cnPath, 'chat-a', 'title-a', 'q-a')
    const { ctx, persistence } = makeCtx({})
    const reg = process.env.DSH_HOME
    const viaPseudo = await importQwenDbFile(ctx, { displayPath: 'qwen://chat-a' }, { path: 'qwen://chat-a' }, { registryDir: reg })
    assert.equal(viaPseudo.results.filter((r) => r.status === 'imported').length, 1, JSON.stringify(viaPseudo))
    const idA = viaPseudo.results.find((r) => r.status === 'imported').sessionId
    assert.equal(persistence.sessions.size, 1)
    const again = await importQwenDbFile(ctx, { displayPath: 'qwen://chat-a' }, { path: 'qwen://chat-a' }, { registryDir: reg })
    assert.equal(again.results[0].sessionId, idA, '重导同 id：' + JSON.stringify(again))
    assert.ok(again.alreadyImported >= 1 || again.results.every((r) => r.alreadyImported), JSON.stringify(again))
    assert.equal(persistence.sessions.size, 1, '伪路径重导不得落第二份')
  })
})

// ── C：有界图片读取（stat / read 竞态） ──────────────────────────────────
//
// 修复前 qwenImageResolver 用 statSync 判尺寸后 readFileSync 整读：stat 通过、读之前文件
// 被换成大文件（源数据里的路径可被外部进程改写），readFileSync 会把整个大文件读进内存。
// 注释自称「TOCTOU 在读后由长度再兜一次」，但 readFileSync 已经分配了那么大缓冲——兜底在
// 分配之后，防不住内存放大。修法：open 后对 fd fstat、按 min(size, cap) 分配、循环读到
// 上限、读满 cap 后再探一字节判超限。
test('C：qwenImageResolver 全程不请求超过上限的读，stat 谎报小尺寸仍拒绝超限文件', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-qwen-c-'))
  // 用 CJS 的 node:fs 导出对象（ESM namespace 是冻结的、写不进去）——qwenImageResolver
  // 内部 import 的是同一份 CJS 绑定，syncBuiltinESMExports 后 ESM 侧也跟着生效。
  const fsMod = createRequire(import.meta.url)('node:fs')
  const orig = {
    statSync: fsMod.statSync, openSync: fsMod.openSync, fstatSync: fsMod.fstatSync,
    readSync: fsMod.readSync, closeSync: fsMod.closeSync,
  }
  const { syncBuiltinESMExports } = await import('node:module')
  try {
    const big = join(dir, 'race.png')
    writeFileSync(big, Buffer.alloc(MAX_IMAGE_FILE_BYTES + 4096, 0x41))
    const good = join(dir, 'ok.png')
    writeFileSync(good, PNG)
    let maxReadLen = 0
    const fdPaths = new Map()
    fsMod.openSync = (p, ...rest) => {
      const fd = orig.openSync(p, ...rest)
      fdPaths.set(fd, String(p))
      return fd
    }
    fsMod.closeSync = (fd) => { fdPaths.delete(fd); return orig.closeSync(fd) }
    fsMod.statSync = (...a) => {
      const st = orig.statSync(...a)
      if (String(a[0]).endsWith('race.png')) return { ...st, size: 12, isFile: () => true }
      return st
    }
    fsMod.fstatSync = (fd) => {
      const st = orig.fstatSync(fd)
      // 只对谎报过的 race.png 继续谎报 fstat 也是 12 字节，模拟「stat/fstat 时小、
      // 真正读的时候文件已经变大」的竞态；正常文件按真实尺寸返回。
      if (String(fdPaths.get(fd) || '').endsWith('race.png')) return { ...st, size: 12, isFile: () => true }
      return st
    }
    fsMod.readSync = (fd, buf, offset, length, pos) => {
      maxReadLen = Math.max(maxReadLen, length)
      assert.ok(length <= MAX_IMAGE_FILE_BYTES, 'readSync 请求长度必须 ≤ 上限：' + length)
      if (String(fdPaths.get(fd) || '').endsWith('race.png')) {
        // race：真实文件巨大——按请求长度如数喂满，让探测逻辑命中「超限」
        return orig.readSync(fd, buf, offset, length, pos)
      }
      return orig.readSync(fd, buf, offset, length, pos)
    }
    syncBuiltinESMExports()
    const r = qwenImageResolver(dir)
    assert.equal(r(big), null, 'stat 谎报小、真实超限 → 拒绝（探测多出的字节）')
    const ok = r(good)
    assert.ok(ok && ok.length === 16, '正常尺寸读全：' + (ok && ok.length))
    assert.ok(maxReadLen <= MAX_IMAGE_FILE_BYTES, '从未请求超过上限的读：' + maxReadLen)
    const empty = join(dir, 'empty.png'); writeFileSync(empty, Buffer.alloc(0))
    assert.equal(r(empty), null, '空文件 null')
    assert.equal(r(join(dir, 'missing.png')), null, '缺失文件 null')
    assert.equal(r(dir), null, '目录 null')
  } finally {
    for (const k of Object.keys(orig)) fsMod[k] = orig[k]
    syncBuiltinESMExports()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('C：UNC 拒绝、绝对路径要求、魔数校验、24 MiB 上限仍生效（加固未回归）', () => {
  const seen = []
  const spy = (bytes) => () => { seen.push(bytes); return bytes }
  const unc = convertQwenChatJson(chatOf([{ type: 'data-image', data: { url: '\\\\server\\share\\p.png', mediaType: 'image/png' } }]), { imageResolver: spy(PNG) })
  assert.equal(seen.length, 0, 'UNC 路径不触发读取')
  assert.equal(unc.imagesDegraded, 1)
  const rel = convertQwenChatJson(chatOf([{ type: 'data-image', data: { url: 'rel/pic.png', mediaType: 'image/png' } }]), { imageResolver: spy(PNG) })
  assert.equal(rel.imagesDegraded, 1, '相对路径拒绝')
  const mismatch = convertQwenChatJson(chatOf([{ type: 'data-image', data: { url: 'E:/demo/x.png', mediaType: 'image/jpeg' } }]), { imageResolver: () => PNG })
  assert.equal(mismatch.imagesDegraded, 1, '声明与实际魔数不符拒绝')
  assert.equal(MAX_IMAGE_FILE_BYTES, 24 * 1024 * 1024, '上限仍是 24 MiB')
})

// ── D：WAL 变更 / 两库同名 id 的幂等保证 ────────────────────────────────
//
// 二代库开 WAL：未 checkpoint 的新写入在 -wal 边车里。幂等短路径比较主库 version/size +
// WAL 签名。qwen:// 伪路径的 registry 键是伪路径本身，但真正读的是解析出的库——WAL 签名
// 必须按解析后的库算，否则 intl 库追加消息（CN 库没变）被短路径误判 already-imported。
test('D：qwen:// 伪路径在解析库追加 WAL 变更后不被误判纯 already-imported', async () => {
  await withAppDataRoot(async (_appData, [cnPath, _intlPath]) => {
    // 只在 CN 库放会话，CN 库开 WAL，第一次导入后往 -wal 追加一条消息（不 checkpoint）。
    seedDb(cnPath, 'chat-wal', 'wal-title', 'q0')
    const { ctx, persistence } = makeCtx({})
    const reg = process.env.DSH_HOME
    const first = await importQwenDbFile(ctx, { displayPath: 'qwen://chat-wal' }, { path: 'qwen://chat-wal' }, { registryDir: reg })
    const sessionId = first.results.find((r) => r.status === 'imported').sessionId
    const turns0 = first.results.find((r) => r.sessionId === sessionId).turns
    // 原样重导（无变更）：伪路径恒重新读源，decideMulti 判 turns/events 相等 → already-imported，
    // 不落第二份。
    const idem = await importQwenDbFile(ctx, { displayPath: 'qwen://chat-wal' }, { path: 'qwen://chat-wal' }, { registryDir: reg })
    assert.ok(idem.results.every((r) => r.alreadyImported || r.status === 'already-imported'), '无变更应幂等：' + JSON.stringify(idem))
    assert.equal(idem.results[0].sessionId, sessionId)
    assert.equal(persistence.sessions.size, 1, '幂等重导不落第二份会话')
    // 往 CN 库（WAL 模式）追加一轮完整对话——伪路径每次重新读库，必须看到这轮，
    // 不能被「主库 size 没变」的短路径误判成纯 already-imported。
    const db = new DatabaseSync(cnPath)
    try {
      db.exec('PRAGMA journal_mode=WAL')
      db.prepare('INSERT INTO messages VALUES (?,?,?,?,?,?,?,?,?,?,?)')
        .run('m3', 'mid3', 'chat-wal', 'sub-chat-wal', 2, 'user', JSON.stringify([{ type: 'text', text: 'q1' }]), '{}', '', 3000, 3000)
      db.prepare('INSERT INTO messages VALUES (?,?,?,?,?,?,?,?,?,?,?)')
        .run('m4', 'mid4', 'chat-wal', 'sub-chat-wal', 3, 'assistant', JSON.stringify([{ type: 'text', text: 'a1' }]), JSON.stringify({ modelId: 'qwen-synth' }), '', 4000, 4000)
    } finally { db.close() }
    const second = await importQwenDbFile(ctx, { displayPath: 'qwen://chat-wal' }, { path: 'qwen://chat-wal' }, { registryDir: reg })
    const item = second.results.find((r) => r.sessionId === sessionId) || second.results[0]
    assert.ok(!(item.alreadyImported === true && item.turns === turns0), 'WAL 变更后不得报纯 already-imported：' + JSON.stringify(second))
    assert.ok(item.turns > turns0, 'WAL 追加后重新导入应看到更多轮：' + JSON.stringify(second))
    assert.equal(persistence.sessions.size, 1, '增量在原会话上，不另落会话')
  })
})

test('D：qwen:// 预览零副作用——preview 后 persistence 仍空、registry 无该键', async () => {
  await withAppDataRoot(async (_appData, [cnPath, _intlPath]) => {
    seedDb(cnPath, 'chat-pv', 'pv-title', 'q-pv')
    const { ctx, persistence } = makeCtx({})
    const { loadImports } = await import('../lib/imports.mjs')
    const before = await loadImports(process.env.DSH_HOME)
    const pv = await previewQwenDbFile(ctx, { displayPath: 'qwen://chat-pv' }, { path: 'qwen://chat-pv' })
    assert.equal(pv.results.length, 1)
    assert.equal(pv.results[0].turns, 1, '预览应给出转换结果：' + JSON.stringify(pv.results[0]))
    assert.equal(persistence.sessions.size, 0, 'preview 不得落盘会话')
    const after = await loadImports(process.env.DSH_HOME)
    assert.deepEqual(Object.keys(after.imports), Object.keys(before.imports), 'preview 不得写 registry')
  })
})

test('D：发现层双默认库 roots 与短链同源——intl 库独有会话 discoverSessions 可发现', async () => {
  await withAppDataRoot(async (_appData, [_cnPath, intlPath]) => {
    seedDb(intlPath, 'chat-intl', 'title-intl', 'q-intl')
    clearScanCache(); clearInflightScans()
    const { discoverSessions } = await import('../lib/discovery.mjs')
    const { makeDiscoveryHost } = await import('../lib/discovery-host.mjs')
    const { memoryHost, withDirs } = await import('./_support/discovery-host.mjs')
    const dh = makeDiscoveryHost({ fs: { resolve: async (p) => p, stat: async () => null } })
    const host = memoryHost(withDirs(join(intlPath, '..'), new Map([
      [intlPath, { type: 'file', text: 'SQLite format 3', mtimeMs: 1786000003000 }],
    ])))
    host.dbSessions = (kind, dbPath) => dh.readSessions(kind, dbPath)
    const out = await discoverSessions({ path: intlPath, format: 'qwen', host, imports: {}, cache: new Map() })
    assert.equal(out.total, 1)
    assert.equal(out.sessions[0].sessionId, 'chat-intl')
    assert.equal(out.sessions[0].sourcePath, intlPath)
  })
})
