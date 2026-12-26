// lib/discovery/sqlite.mjs — SQLite 库族的发现：opencode 系（opencode/mimocode/kilocode/teleagent）、
// zcode、goose、zed、crush、trae、hermes、autoclaw
//
// 一库多会话；会话摘要一律经 host.readSessions(format, dbPath) 取（读取器在 host 侧，
// 见 lib/discovery-host.mjs）——本模块不直接打开 SQLite。书签指纹含 WAL 边车（sqliteFingerprint）。

import { join } from 'node:path'
import { crushUserDataDir, crushProjectDbPath, parseCrushProjects } from '../convert/crush.mjs'
import { opencoworkDefaultDbPaths } from '../convert/opencowork.mjs'
import { gooseSessionsDir } from '../convert/goose.mjs'
import { zedThreadsDir } from '../convert/zed.mjs'
import { teleagentUsersDir } from '../convert/teleagent.mjs'
import {
  autoclawUserDataDirs,
  AUTOCLAW_DB_NAME,
  AUTOCLAW_RUNTIME_DIR,
  AUTOCLAW_ACCOUNTS_DIR,
} from '../convert/autoclaw.mjs'
import { normalizeTitle } from '../convert/util.mjs'
import {
  fileFingerprint, HEAD_MAX_BYTES, basenameOf, parseJsonlHead, contentText, firstUserTitle, parseTimeValue,
  firstNumber, projectFromRecord, makeEntry, emitEach,
} from './common.mjs'
import { walkFiles } from './walk.mjs'
import { probeSource } from './scan-cache.mjs'

// Trae Work / Trae CN use VS Code-style User roots. The SOLO variants are
// separate products but share the same workspaceStorage/globalStorage layout.
export function traeUserDataDirs(home, env = process.env) {
  const names = ['Trae', 'Trae CN', 'TRAE SOLO CN', 'TRAE SOLO']
  if (process.platform === 'win32') {
    if (!env.APPDATA) return []
    return names.map((name) => join(env.APPDATA, name, 'User'))
  }
  if (process.platform === 'darwin') {
    return names.map((name) => join(home, 'Library', 'Application Support', name, 'User'))
  }
  const configHome = env.XDG_CONFIG_HOME || join(home, '.config')
  return names.map((name) => join(configHome, name, 'User'))
}

// Trae CN / TRAE SOLO CN 新版客户端的会话正文库（SQLCipher v4 的
// ModularData/ai-agent/database.db）。与上面的 User 根并列，互不重叠。
export function traeCnModularDirs(home, env = process.env) {
  const names = ['Trae CN', 'TRAE SOLO CN']
  if (process.platform === 'win32') {
    if (!env.APPDATA) return []
    return names.map((name) => join(env.APPDATA, name, 'ModularData', 'ai-agent'))
  }
  if (process.platform === 'darwin') {
    return names.map((name) => join(home, 'Library', 'Application Support', name, 'ModularData', 'ai-agent'))
  }
  const configHome = env.XDG_CONFIG_HOME || join(home, '.config')
  return names.map((name) => join(configHome, name, 'ModularData', 'ai-agent'))
}

// SQLite 库的扫描指纹：主文件 mtime/size + WAL 边车（-wal / -shm）stat 签名。WAL
// 模式下新写入只落 -wal，主文件在 checkpoint 前 mtime/size 不变——只看主文件会让
// 持久化书签命中过期缓存（面板长期显示旧会话列表、新会话不可见）。边车缺失记 '-'
//（checkpoint 删除 -wal 也构成指纹变化）。host.stat 返回 null/undefined 均按缺失。
export async function sqliteFingerprint(host, dbStat, dbPath) {
  const side = []
  for (const sfx of ['-wal', '-shm']) {
    const st = await host.stat(dbPath + sfx)
    side.push(st && st.type === 'file'
      ? String(st.size ?? '') + ':' + String(st.mtimeMs ?? st.version ?? '')
      : '-')
  }
  return { mtimeMs: dbStat.mtimeMs, sizeBytes: dbStat.size, walSig: side.join('|') }
}

// 单库扫描：SQLite 一库多会话，经 host.readSessions 复用 lib/sources 的读取器（不重写 SQL）；
// 目标为目录时定位固定库文件名（无递归，对齐 import 目录模式）。导出给双代来源（qwen）
// 的扫描器组合一代 JSONL 与二代 SQLite 根。
export async function scanSqlite(host, format, target, dbName, { bm, emit }) {
  const st = await host.stat(target)
  if (!st) return []
  let dbPath = target
  if (st.type === 'directory') {
    const candidate = join(target, dbName)
    const cst = await host.stat(candidate)
    if (!cst || cst.type !== 'file') return []
    dbPath = candidate
  } else if (!new RegExp(dbName.replace(/\./g, '\\.') + '$', 'i').test(target)) {
    return []
  }
  const dbStat = await host.stat(dbPath)
  if (!dbStat) return []
  const fp = await sqliteFingerprint(host, dbStat, dbPath)
  const entries = await probeSource(bm, format, dbPath, fp, async () => {
    const sessions = await host.readSessions(format, dbPath)
    if (!sessions) return []
    return sessions.map((s) => makeEntry({
      format, sessionId: s.id, title: normalizeTitle(s.title),
      project: s.directory ? basenameOf(s.directory) : null,
      createdAt: s.createdAt, lastActiveAt: s.lastActiveAt, sourcePath: dbPath,
      cwd: s.directory || null,
    }))
  })
  await emitEach(emit, entries)
  return entries
}

// 固定库文件名的单库来源：目标为该库文件或其所在目录。
const fixedDbScanner = (format, dbName) => (host, target, ctx) => scanSqlite(host, format, target, dbName, ctx)

// openCoWork / NextCoWork：同一 format 两个默认根。显式目录可以是 .open-cowork、
// .next-cowork 或其 data 子目录；目录里同时有两种库时逐库扫描，摘要读取器按 schema 自拒。
async function scanOpencowork(host, target, { bm, emit }) {
  const st = await host.stat(target)
  if (!st) return []
  if (st.type === 'file' && !/\.db$/i.test(String(target))) return []
  const candidates = st.type === 'file'
    ? [target]
    : [join(target, 'data.db'), join(target, 'data', 'nextcowork.db'), join(target, 'nextcowork.db')]
  const out = []
  for (const dbPath of candidates) {
    const dbStat = await host.stat(dbPath)
    if (!dbStat || dbStat.type !== 'file') continue
    const fp = await sqliteFingerprint(host, dbStat, dbPath)
    const entries = await probeSource(bm, 'opencowork', dbPath, fp, async () => {
      const sessions = await host.readSessions('opencowork', dbPath)
      if (!sessions) return []
      return sessions.map((s) => makeEntry({
        format: 'opencowork', sessionId: s.id, title: normalizeTitle(s.title),
        project: s.directory ? basenameOf(s.directory) : null,
        createdAt: s.createdAt, lastActiveAt: s.lastActiveAt ?? s.updatedAt,
        sourcePath: dbPath, cwd: s.directory || null,
      }))
    })
    out.push(...entries)
    await emitEach(emit, entries)
  }
  return out
}

// teleagent：opencode 派生（schema 同构），但落点是**多账户目录**
// ~/.local/share/TeleAgent/users/<账户ID>/teleagent.db（Windows 上同样在 ~/.local/share）。三种目标形态：
//   账户目录（内含 teleagent.db）/ 库文件 → 标准 scanSqlite；
//   users/ 目录 → 枚举账户子目录逐库扫描；
//   TeleAgent/ 数据根 → 下钻一层 users/ 再枚举。
// （crush 的「枚举目录 → 候选 DB」是同一形态的先例。）
//
// 枚举账户时的**单账户失败隔离**（对齐 deja-vu #6128 的 LoadTeleAgent 行为）：一个账户的库
// 损坏 / 读取器抛错只让该账户跳过并记入 ctx.warn，**不拖垮其余账户**——否则 scanFormat 在外层
// catch 到异常后整个 teleagent 格式返回 []，A/C 两个正常账户的会话也全丢。显式指向单账户
// （账户目录 / 库文件）时保持原样大声报错：那是用户指名要扫的目标，静默成「无会话」反而误导。
async function scanTeleagent(host, target, ctx) {
  const st = await host.stat(target)
  if (!st) return []
  if (st.type !== 'directory') return scanSqlite(host, 'teleagent', target, 'teleagent.db', ctx)
  const dbDirect = await host.stat(join(target, 'teleagent.db'))
  if (dbDirect && dbDirect.type === 'file') return scanSqlite(host, 'teleagent', target, 'teleagent.db', ctx)
  const usersDir = basenameOf(target).toLowerCase() === 'users' ? target : join(target, 'users')
  const accounts = await host.readDir(usersDir)
  if (!accounts) return []
  const out = []
  for (const e of accounts) {
    if (e.type !== 'directory') continue
    try {
      out.push(...await scanSqlite(host, 'teleagent', e.path, 'teleagent.db', ctx))
    } catch (err) {
      // 单账户失败：跳过该账户、上报警告，继续扫剩余账户（deja-vu #6128 的 dbRead 同款口径）。
      // ctx.warn 的 target 固定为整个扫描目标（数据根），这里把账户路径并进错误正文，让警告能
      // 看出具体是哪个账户的库坏了（保留原 code，errorMessage 的 code 前缀口径不变）。
      const account = e.path || String(e)
      const wrapped = err && typeof err === 'object' && typeof err.message === 'string'
        ? Object.assign(new Error('account ' + account + ': ' + err.message), { code: err.code })
        : new Error('account ' + account + ': ' + String(err))
      if (typeof ctx.warn === 'function') ctx.warn(wrapped)
    }
  }
  return out
}

// Trae Work 和 Trae CN 共用摘要与书签逻辑；各自的路径探测留在来源适配器。
async function scanTraeDatabase(host, format, dbPath, { bm, emit }) {
  const dbStat = await host.stat(dbPath)
  if (!dbStat) return []
  const fp = await sqliteFingerprint(host, dbStat, dbPath)
  const entries = await probeSource(bm, format, dbPath, fp, async () => {
    const sessions = await host.readSessions(format, dbPath)
    if (!sessions) return []
    return sessions.map((session) => makeEntry({
      format,
      sessionId: session.id,
      title: normalizeTitle(session.title),
      project: projectFromRecord(session.directory, () => null),
      createdAt: session.createdAt,
      lastActiveAt: session.lastActiveAt,
      sourcePath: dbPath,
      cwd: session.directory || null,
    }))
  })
  await emitEach(emit, entries)
  return entries
}

async function scanTrae(host, target, ctx) {
  const { listTraeDatabases } = await import('../sources/trae.mjs')
  const out = []
  for (const dbPath of await listTraeDatabases(host, target)) {
    out.push(...await scanTraeDatabase(host, 'trae', dbPath, ctx))
  }
  return out
}

async function scanTraeCn(host, target, ctx) {
  const { listTraeCnDatabases } = await import('../sources/trae-cn.mjs')
  const dbPaths = await listTraeCnDatabases(host, target)
  const out = []
  for (const dbPath of dbPaths) {
    try {
      out.push(...await scanTraeDatabase(host, 'trae-cn', dbPath, ctx))
    } catch (error) {
      if (dbPaths.length === 1 || !ctx.warn) throw error
      ctx.warn(Object.assign(new Error(`${dbPath}: ${error?.message ?? error}`, { cause: error }), { code: error?.code }))
    }
  }
  return out
}

// goose：<dataDir>/sessions/sessions.db（SQLite 一库多会话，经 host.readSessions 复用
// lib/sources/goose.mjs）。旧版 sessions/*.jsonl **不扫**：上游只在首次建库时全量迁移且不删旧文件，
// 扫它们会与库里的同一批会话重复导入。
const scanGoose = fixedDbScanner('goose', 'sessions.db')

// zed：<data_dir>/threads/threads.db（单表 threads + zstd blob，经 host.readSessions 复用
// lib/sources/zed.mjs）。子代理线程（parent_id 非空）由读取层过滤。
const scanZed = fixedDbScanner('zed', 'threads.db')

// crush：库是**项目内**的 <数据目录>/crush.db（默认 <项目>/.crush）。发现依赖三条线索：
//   ① 用户级 projects.json（`{"projects":[{path,data_dir,last_accessed}]}`）——每个 data_dir
//      指向一个绝对库路径；② 宿主工作区列表（host.listWorkspaces）→ 逐个探测
//      <工作区>/.crush/crush.db；③ 显式 path（项目目录 / 数据目录 / crush.db 本身）。
// DB 里**没有 cwd** → 会话项目取注册表里的项目路径，回退「库目录以 .crush 结尾 → 父目录」。
async function scanCrush(host, target, { bm, emit }) {
  const st = await host.stat(target)
  if (!st) return []
  const dbPaths = []
  const seen = new Set()
  const pushDb = async (p) => {
    const s = await host.stat(p)
    if (s && s.type === 'file' && !seen.has(p)) { seen.add(p); dbPaths.push(p) }
  }
  const projects = new Map() // dbDir(归一) → 项目路径
  const norm = (p) => String(p ?? '').replace(/[\\/]+$/, '').replace(/\\/g, '/').toLowerCase()
  if (st.type === 'file') {
    if (!/crush\.db$/i.test(String(target))) return []
    await pushDb(target)
  } else {
    // 目标自己就是项目目录 / 数据目录 / 用户级目录
    await pushDb(join(target, '.crush', 'crush.db'))
    await pushDb(join(target, 'crush.db'))
    const registryRaw = await host.readText(join(target, 'projects.json'))
    for (const entry of parseCrushProjects(registryRaw)) {
      const dbPath = entry.dataDir ? join(entry.dataDir, 'crush.db') : crushProjectDbPath(entry.path)
      await pushDb(dbPath)
      projects.set(norm(entry.dataDir || join(entry.path, '.crush')), entry.path)
    }
    // 宿主已知工作区（DSH 里注册/打开过的项目）→ 项目内探测。**只在目标是用户级数据目录时**
    // 才做：用户显式指定某个项目目录时，不该顺带把别的项目也扫进来。
    const isUserDataDir = /[\\/]crush$/i.test(String(target))
      || (await host.stat(join(target, 'projects.json'))) !== null
    if (isUserDataDir && typeof host.listWorkspaces === 'function') {
      for (const ws of await host.listWorkspaces()) await pushDb(crushProjectDbPath(ws))
    }
  }
  const out = []
  for (const dbPath of dbPaths) {
    const dbStat = await host.stat(dbPath)
    if (!dbStat) continue
    const fp = await sqliteFingerprint(host, dbStat, dbPath)
    const dir = dbPath.replace(/[\\/][^\\/]*$/, '')
    const projectPath = projects.get(norm(dir)) || (/[\\/]\.crush$/i.test(dir) ? dir.replace(/[\\/]\.crush$/i, '') : null)
    const entries = await probeSource(bm, 'crush', dbPath, fp, async () => {
      const sessions = await host.readSessions('crush', dbPath)
      if (!sessions) return []
      return sessions.map((s) => makeEntry({
        format: 'crush', sessionId: s.id, title: normalizeTitle(s.title),
        project: projectFromRecord(projectPath, () => null),
        createdAt: s.createdAt ?? undefined, lastActiveAt: s.updatedAt ?? dbStat.mtimeMs,
        sourcePath: dbPath, cwd: projectPath,
      }))
    })
    out.push(...entries)
    await emitEach(emit, entries)
  }
  return out
}

// hermes：~/.hermes/state.db（复用 readHermesDb，权威索引）→ 恒批量；db 不可用时回退
// 递归扫 sessions/*.jsonl（flat {role,content,ts} / nested {type:"session"|"message"}）。
function hermesUserText(r) {
  if (!r || typeof r !== 'object') return ''
  if (r.type === 'message' && r.message && typeof r.message === 'object' && r.message.role === 'user') return contentText(r.message.content)
  if (r.role === 'user') return contentText(r.content)
  return ''
}

async function scanHermes(host, target, { bm, emit, warn }) {
  const st = await host.stat(target)
  if (!st) return []
  let dbPath = null
  if (st.type === 'file') {
    if (!/state\.db$/i.test(target)) return []
    dbPath = target
  } else {
    const candidate = join(target, 'state.db')
    const cst = await host.stat(candidate)
    if (cst && cst.type === 'file') dbPath = candidate
  }
  if (dbPath) {
    const dbStat = await host.stat(dbPath)
    if (!dbStat) return []
    const fp = await sqliteFingerprint(host, dbStat, dbPath)
    // probe 返回 null = 非 hermes 库（无 sessions 表）→ 也入书签，回退扫 jsonl；库打不开 /
    // 锁定 → 上报（warn）后同样回退扫 jsonl
    let dbEntries = null
    try {
      dbEntries = await probeSource(bm, 'hermes', dbPath, fp, async () => {
        const sessions = await host.readSessions('hermes', dbPath)
        if (sessions === null) return null
        return sessions.map((s) => makeEntry({
          format: 'hermes', sessionId: s.id, title: normalizeTitle(s.title),
          project: s.directory ? basenameOf(s.directory) : null,
          createdAt: s.createdAt, lastActiveAt: s.lastActiveAt, sourcePath: dbPath,
        }))
      })
    } catch (err) {
      if (typeof warn === 'function') warn(err)
    }
    if (dbEntries !== null) {
      await emitEach(emit, dbEntries)
      return dbEntries
    }
  }
  const files = []
  await walkFiles(host, target, files, (name) => /\.jsonl$/i.test(name))
  const out = []
  for (const file of files) {
    const fst = await host.stat(file.path)
    if (!fst) continue
    const fp = fileFingerprint(fst)
    const entries = await probeSource(bm, 'hermes', file.path, fp, async () => {
      const head = await host.readHead(file.path, HEAD_MAX_BYTES)
      if (head === null || head === '') return []
      const recs = parseJsonlHead(head)
      if (!recs.some((r) => r && typeof r === 'object' && (r.role === 'user' || r.type === 'session' || r.type === 'message'))) return []
      const sessRec = recs.find((r) => r && r.type === 'session')
      const sessionId = sessRec && typeof sessRec.id === 'string' && sessRec.id
        ? sessRec.id
        : basenameOf(file.name).replace(/\.jsonl$/i, '')
      const explicitTitle = sessRec && typeof sessRec.title === 'string' && sessRec.title.trim() ? sessRec.title : ''
      const title = explicitTitle || firstUserTitle(recs, hermesUserText)
      const cwd = sessRec && typeof sessRec.cwd === 'string' ? sessRec.cwd : undefined
      const createdAt = firstNumber(recs, (r) => {
        if (!r || typeof r !== 'object') return undefined
        const v = r.timestamp ?? r.ts ?? (r.message && typeof r.message === 'object' ? r.message.ts : undefined)
        return v !== undefined ? parseTimeValue(v) : undefined
      })
      return [makeEntry({
        format: 'hermes', sessionId, title: normalizeTitle(title),
        project: projectFromRecord(cwd, () => null),
        createdAt, lastActiveAt: fst.mtimeMs, sourcePath: file.path,
      })]
    })
    out.push(...entries)
    await emitEach(emit, entries)
  }
  return out
}

// ── 来源描述符（注册与顺序见 ./registry.mjs；字段契约见该文件头）──────────────────

const isDb = (lower) => lower.endsWith('.db')

export const opencodeSource = {
  format: 'opencode',
  sessionsFromHost: true,
  roots: (home) => join(home, '.local', 'share', 'opencode', 'opencode.db'),
  scan: fixedDbScanner('opencode', 'opencode.db'),
  matchFile: (lower) => /opencode\.db$/.test(lower),
  fileFallback: ['db'],
}

export const opencoworkSource = {
  format: 'opencowork',
  sessionsFromHost: true,
  roots: (home) => opencoworkDefaultDbPaths(home),
  scan: scanOpencowork,
  matchFile: (lower) => /nextcowork\.db$/.test(lower) || /\.open-cowork[\\/]data\.db$/.test(lower) ? 'only' : false,
  fileFallback: ['db'],
}

export const mimocodeSource = {
  format: 'mimocode',
  sessionsFromHost: true,
  roots: (home) => join(home, '.local', 'share', 'mimocode', 'mimocode.db'),
  scan: fixedDbScanner('mimocode', 'mimocode.db'),
  matchFile: (lower) => /mimocode\.db$/.test(lower),
}

export const kilocodeSource = {
  format: 'kilocode',
  sessionsFromHost: true,
  roots: (home) => join(home, '.local', 'share', 'kilo', 'kilo.db'),
  scan: fixedDbScanner('kilocode', 'kilo.db'),
  matchFile: (lower) => /kilo\.db$/.test(lower),
}

export const zcodeSource = {
  format: 'zcode',
  sessionsFromHost: true,
  roots: (home) => join(home, '.zcode', 'cli', 'db', 'db.sqlite'),
  scan: fixedDbScanner('zcode', 'db.sqlite'),
  matchFile: (lower) => /db\.sqlite$/.test(lower),
  fileFallback: ['db'],
}

export const teleagentSource = {
  format: 'teleagent',
  sessionsFromHost: true,
  // 根给到 users/ 层，扫描器枚举账户目录取各库（<账户>/teleagent.db）。路径解析与导入层共用
  // lib/convert/teleagent.mjs 的 teleagentUsersDir（$TELEAGENT_HOME > $XDG_DATA_HOME/TeleAgent >
  // ~/.local/share/TeleAgent，绝对路径才认），默认自动发现因此跟随环境变量。
  roots: (home, env) => teleagentUsersDir(home, env),
  scan: scanTeleagent,
  matchFile: (lower) => /teleagent\.db$/.test(lower),
}

export const gooseSource = {
  format: 'goose',
  sessionsFromHost: true,
  // <dataDir>/sessions/sessions.db（路径规则与导入层共用 lib/convert/goose.mjs）
  roots: (home) => gooseSessionsDir(home),
  scan: scanGoose,
  // sessions.db 是 Cline 与 Goose 共用的库文件名 → 两个候选都试，扫描器按表结构自拒
  matchFile: (lower) => /sessions\.db$/.test(lower),
}

export const zedSource = {
  format: 'zed',
  sessionsFromHost: true,
  // <data_dir>/threads/threads.db（路径规则见 lib/convert/zed.mjs；--user-data-dir 会整体
  // 改写 data_dir，那种安装需显式传 path）
  roots: (home) => zedThreadsDir(home),
  scan: scanZed,
  matchFile: (lower) => /threads\.db$/.test(lower),
}

export const crushSource = {
  format: 'crush',
  sessionsFromHost: true,
  // 库在项目里（<项目>/.crush/crush.db），用户级目录只有 JSON 状态 → 默认根取用户级目录，
  // 扫描器再用其 projects.json 与宿主工作区列表逐个探测项目库
  roots: (home) => crushUserDataDir(home),
  scan: scanCrush,
  matchFile: (lower) => /crush\.db$/.test(lower),
}

export const traeSource = {
  format: 'trae',
  sessionsFromHost: true,
  roots: (home, env) => traeUserDataDirs(home, env),
  scan: scanTrae,
  matchFile: (lower) => /state\.vscdb$/.test(lower) && /[\\/]((workspace|global)storage)[\\/]/.test(lower)
    && /[\\/]trae(?: cn| solo(?: cn)?)?[\\/]/.test(lower) ? 'only' : false,
}

// Trae CN：ModularData/ai-agent/database.db 的 SQLCipher v4 库（与 trae 的 vscdb 路径
// 互不重叠）。摘要读取是异步的（解密走临时文件）——DB_SUMMARY_READERS 支持返回
// Promise，readSessions 本就是 async。无 key 的库在扫描里记 warning 而不是失败。
export const traeCnSource = {
  format: 'trae-cn',
  sessionsFromHost: true,
  roots: (home, env) => traeCnModularDirs(home, env),
  scan: scanTraeCn,
  matchFile: (lower) => basenameOf(lower) === 'database.db' && /[\\/]modulardata[\\/]ai-agent[\\/]/i.test(lower)
    && /[\\/]trae(?: cn| solo cn)[\\/]/i.test(lower) ? 'only' : false,
}

export const hermesSource = {
  format: 'hermes',
  sessionsFromHost: true,
  roots: (home, env = process.env) => process.platform === 'win32'
    ? [join(env.LOCALAPPDATA || join(home, 'AppData', 'Local'), 'hermes'), join(home, '.hermes')]
    : join(home, '.hermes'),
  scan: scanHermes,
  matchFile: (lower) => (lower.endsWith('.jsonl') && /\.hermes[\\/]/.test(lower)) || (isDb(lower) && /state\.db$/.test(lower)),
  fileFallback: ['jsonl', 'db'],
}

// AutoClaw（智谱 zwork 桌面端）：会话库是**按账户**的 runtime.sqlite，落点
// <userData>/accounts/<账户 key>/runtime/runtime.sqlite（旧布局 <userData>/runtime/runtime.sqlite
// 并列），userData 目录名按发行通道有三个（AutoClaw / AutoClaw-official /
// AutoClaw-oversea-official）。四种目标形态（与 lib/sources/autoclaw.mjs 的 autoclawDbTargets 同口径）：
//   ① 库文件 / runtime 目录 → 标准 scanSqlite
//   ② 账户目录（内含 runtime/runtime.sqlite）→ 同上
//   ③ userData 根（内含 accounts/）→ 枚举账户逐库扫描
// 一账户一库，读到的条目 sourcePath 指向各账户库，互不覆盖。
//
// 单账户失败隔离（对齐 scanTeleagent）：某账户库损坏 / 读取抛错只跳过该账户并记入 ctx.warn，
// 不拖垮其余账户与旧布局库。显式指向单库 / 单账户时保持大声报错（那是用户指名要扫的目标）。
async function scanAutoclaw(host, target, ctx) {
  const st = await host.stat(target)
  if (!st) return []
  if (st.type !== 'directory') return scanSqlite(host, 'autoclaw', target, AUTOCLAW_DB_NAME, ctx)
  // ①/②：目标自己就是 runtime 目录或账户目录（内含 runtime/runtime.sqlite），或拷出的单库目录
  const direct = await host.stat(join(target, AUTOCLAW_RUNTIME_DIR, AUTOCLAW_DB_NAME))
  if (direct && direct.type === 'file') return scanSqlite(host, 'autoclaw', join(target, AUTOCLAW_RUNTIME_DIR), AUTOCLAW_DB_NAME, ctx)
  const single = await host.stat(join(target, AUTOCLAW_DB_NAME))
  if (single && single.type === 'file') return scanSqlite(host, 'autoclaw', target, AUTOCLAW_DB_NAME, ctx)
  // ③：userData 根 —— 旧布局 runtime/ 与 accounts/<账户>/runtime/ 逐库扫
  const out = []
  const legacy = await host.stat(join(target, AUTOCLAW_RUNTIME_DIR))
  if (legacy && legacy.type === 'directory') {
    try {
      out.push(...await scanSqlite(host, 'autoclaw', join(target, AUTOCLAW_RUNTIME_DIR), AUTOCLAW_DB_NAME, ctx))
    } catch (err) {
      // 单账户失败：跳过该账户并记警告，不拖垮其余账户（对齐 scanTeleagent）
      if (typeof ctx.warn === 'function') ctx.warn(wrappedAccountError(join(target, AUTOCLAW_RUNTIME_DIR), err))
    }
  }
  const accounts = await host.readDir(join(target, AUTOCLAW_ACCOUNTS_DIR))
  if (!accounts) return out
  const dirs = accounts.filter((e) => e.type === 'directory').sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
  for (const e of dirs) {
    const accPath = e.path || join(target, AUTOCLAW_ACCOUNTS_DIR, e.name)
    const dbDir = join(accPath, AUTOCLAW_RUNTIME_DIR)
    const dbStat = await host.stat(join(dbDir, AUTOCLAW_DB_NAME))
    if (!dbStat || dbStat.type !== 'file') continue
    try {
      out.push(...await scanSqlite(host, 'autoclaw', dbDir, AUTOCLAW_DB_NAME, ctx))
    } catch (err) {
      // 无 warn 的调用方（单测直接调 scan）：跳过该账户（单库损坏不该吞掉整根结果）
      if (typeof ctx.warn === 'function') ctx.warn(wrappedAccountError(dbDir, err))
    }
  }
  return out
}

// 账户级失败的错误正文带上库目录（否则只看到「数据根扫描失败」，认不出是哪个账户坏了）；
// 保留原 code（errorMessage 的 code 前缀口径不变）。
function wrappedAccountError(dir, err) {
  return err && typeof err === 'object' && typeof err.message === 'string'
    ? Object.assign(new Error('account ' + dir + ': ' + err.message), { code: err.code })
    : new Error('account ' + dir + ': ' + String(err))
}

export const autoclawSource = {
  format: 'autoclaw',
  sessionsFromHost: true,
  // 三个通道目录并列（同产品不同发行，格式相同）；缺 APPDATA 的 win32 返回 []（无根可扫）。
  roots: (home, env = process.env) => autoclawUserDataDirs(home, env),
  scan: scanAutoclaw,
  // 库文件名 runtime.sqlite 太通用（任何 Electron 产品都可能叫这个）→ 必须带路径签名
  // （accounts/<key>/runtime/ 或 <channel>/runtime/）才认，避免误吞同名无关库。
  matchFile: (lower) => AUTOCLAW_DB_NAME === basenameOf(lower)
    && (/[\\/]autoclaw[^\\/]*[\\/]/.test(lower) || /[\\/]accounts[\\/][^\\/]+[\\/]runtime[\\/]/.test(lower)),
}
