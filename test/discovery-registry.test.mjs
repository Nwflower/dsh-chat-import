// test/discovery-registry.test.mjs — 来源描述符表（lib/discovery/registry.mjs）的派生契约
//
// FORMATS / defaultRoots / 扫描器 / 布局项目名 / 单文件路径判格式都从同一张描述符表派生；
// 这里锁住「派生结果与各来源描述一致」，以及此前几张平行清单漂移留下的缺口（单文件
// db.sqlite 判不出 zcode 等）。
import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { discoverSessions, clearScanCache, clearInflightScans, FORMATS, defaultRoots, layoutProject } from '../lib/discovery.mjs'
import { SOURCES, fileFormatsForPath } from '../lib/discovery/registry.mjs'
import { joinForPlatform } from '../lib/convert/util.mjs'
import { DB_SUMMARY_FORMATS } from '../lib/discovery-host.mjs'
import { memoryHost, withDirs } from './_support/discovery-host.mjs'

beforeEach(() => {
  clearScanCache()
  clearInflightScans()
})

const HOME = join('C:', 'Users', 'tester')

test('单文件路径：zcode 的 db.sqlite 不给 format 也能判格式并发现', async () => {
  const dbPath = join(HOME, '.zcode', 'cli', 'db', 'db.sqlite')
  const host = memoryHost(new Map([[dbPath, { type: 'file', text: 'SQLite format 3', mtimeMs: 1786000000000 }]]))
  host.dbSessions = (kind) => (kind === 'zcode'
    ? [{ id: 'zcs-1', title: 'Z 会话', directory: join(HOME, 'proj'), createdAt: 1, lastActiveAt: 2 }]
    : null)
  const { sessions } = await discoverSessions({ path: dbPath, host, imports: {}, cache: new Map() })
  assert.deepEqual(sessions.map((s) => [s.format, s.sessionId]), [['zcode', 'zcs-1']])
})

test('defaultRoots：键集合与 FORMATS 一致（每个来源恰有一个描述符），chatgpt 无默认根', () => {
  const roots = defaultRoots({ home: HOME, env: {} })
  assert.deepEqual(Object.keys(roots).sort(), [...FORMATS].sort())
  assert.equal(roots.chatgpt, null)
  assert.equal(new Set(FORMATS).size, FORMATS.length)
})

// Qoder CN 与 intl 是同产品两版发行（各自独立安装与数据根），transcript 同格式：共用一个
// format、两个根并列，不另立来源（对齐 trae 一并覆盖 Trae CN 的做法）。
test('defaultRoots：qoder 并列 intl 与 CN 两个数据根', () => {
  const roots = defaultRoots({ home: HOME, env: {} })
  assert.deepEqual(roots.qoder, [join(HOME, '.qoder', 'projects'), join(HOME, '.qoder-cn', 'projects')])
})

test('defaultRoots：env 注入（不读 process.env）——DSH_HOME / GROK_HOME / CONTINUE_GLOBAL_DIR / CLINE_*', () => {
  const env = {
    DSH_HOME: join(HOME, 'harness'),
    GROK_HOME: join(HOME, 'grok-data'),
    CONTINUE_GLOBAL_DIR: join(HOME, 'cont'),
    CLINE_SESSION_DATA_DIR: join(HOME, 'cline-sessions'),
    CLINE_LEGACY_GLOBAL_STORAGE_DIR: join(HOME, 'cline-legacy'),
  }
  const roots = defaultRoots({ home: HOME, env })
  assert.equal(roots.dsh, join(HOME, 'harness', 'sessions'))
  assert.equal(roots.dsh4, join(HOME, 'harness', 'sessions'))
  assert.deepEqual(roots.grokbuild, [join(HOME, 'grok-data', 'sessions'), join(HOME, 'grok-data', 'archived_sessions')])
  assert.equal(roots.continue, join(HOME, 'cont', 'sessions'))
  assert.deepEqual(roots.cline, [join(HOME, 'cline-sessions'), join(HOME, 'cline-legacy')])
})

test('defaultRoots：platform 可注入，三平台同一套语义（不读宿主 process.platform）', () => {
  // 回归：原先 joyclaw / trae / trae-cn / cline / cherrystudio 的 roots
  // 读 process.platform，Windows 上构造的 win32 形态默认根在 Linux CI 上变 null 或 posix 形态。
  const env = { APPDATA: 'C:/Users/u/AppData/Roaming', LOCALAPPDATA: 'C:/Users/u/AppData/Local', XDG_CONFIG_HOME: '/cfg' }
  const win = defaultRoots({ home: 'C:/Users/u', env, platform: 'win32' })
  const mac = defaultRoots({ home: '/Users/u', env: {}, platform: 'darwin' })
  const lin = defaultRoots({ home: '/home/u', env, platform: 'linux' })

  assert.equal(win.joyclaw, joinForPlatform('win32', env.APPDATA, 'JoyClaw', 'state', 'agents'))
  assert.equal(mac.joyclaw, joinForPlatform('darwin', '/Users/u', 'Library', 'Application Support', 'JoyClaw', 'state', 'agents'))
  assert.equal(lin.joyclaw, null)

  assert.equal(win.trae[0], joinForPlatform('win32', env.APPDATA, 'Trae', 'User'))
  assert.equal(mac.trae[0], joinForPlatform('darwin', '/Users/u', 'Library', 'Application Support', 'Trae', 'User'))
  assert.equal(lin.trae[0], joinForPlatform('linux', '/cfg', 'Trae', 'User'))

  assert.equal(win['trae-cn'][0], joinForPlatform('win32', env.APPDATA, 'Trae CN', 'ModularData', 'ai-agent'))
  assert.equal(mac['trae-cn'][0], joinForPlatform('darwin', '/Users/u', 'Library', 'Application Support', 'Trae CN', 'ModularData', 'ai-agent'))
  assert.equal(lin['trae-cn'][0], joinForPlatform('linux', '/cfg', 'Trae CN', 'ModularData', 'ai-agent'))

  assert.ok(win.cline.includes(joinForPlatform('win32', env.APPDATA, 'Code', 'User', 'globalStorage', 'saoudrizwan.claude-dev')))
  assert.ok(mac.cline.includes(joinForPlatform('darwin', '/Users/u', 'Library', 'Application Support', 'Code', 'User', 'globalStorage', 'saoudrizwan.claude-dev')))
  assert.ok(lin.cline.includes(joinForPlatform('linux', '/cfg', 'Code', 'User', 'globalStorage', 'saoudrizwan.claude-dev')))


  assert.ok(win.cherrystudio.includes(joinForPlatform('win32', env.APPDATA, 'CherryStudio', 'Data', 'Agents', '.claude', 'projects')))
  assert.ok(mac.cherrystudio.includes(joinForPlatform('darwin', '/Users/u', 'Library', 'Application Support', 'CherryStudio', 'Data', 'Agents', '.claude', 'projects')))
  assert.ok(lin.cherrystudio.includes(joinForPlatform('linux', '/cfg', 'CherryStudio', 'Data', 'Agents', '.claude', 'projects')))
})

test('FORMATS 顺序固定（工具 schema enum 与默认扫描 / 流式产出顺序）', () => {
  assert.deepEqual(FORMATS, [
    'claude', 'codex', 'cursor', 'gemini', 'antigravity', 'reasonix', 'opencode', 'opencowork', 'mimocode',
    'zcode', 'grokbuild', 'openclaw', 'joyclaw', 'pi', 'omp', 'hermes', 'kimi', 'kilocode', 'qoder', 'chatgpt', 'workbuddy', 'qwen', 'codebuddy',
    'continue', 'cline', 'goose', 'dsh4', 'zed', 'crush', 'teleagent', 'trae', 'trae-cn', 'doubao', 'vibe', 'codearts', 'dsh', 'copilot-vscode', 'copilot-cli', 'cherrystudio', 'jcode',
  ])
})

test('sessionsFromHost 的来源与 host.readSessions 读取器表一一对应（新增 SQLite 来源两侧都要登记）', () => {
  const needed = SOURCES.filter((s) => s.sessionsFromHost).map((s) => s.format).sort()
  assert.deepEqual([...DB_SUMMARY_FORMATS].sort(), needed)
})

// dsh 与 dsh4 是同一目录布局的两个代次桶：布局项目名（记录无 cwd、大 .zstd 快路径时的回退）
// 两者同口径。此前 layoutProject 的 switch 只登记了 dsh，dsh4 条目的项目恒为 null。
test('layoutProject / 扫描：dsh4 与 dsh 同用 workspace 键解码出项目名', async () => {
  const p4 = '/h/sessions/--a~002Eb--/sid/session.v4.jsonl'
  assert.equal(layoutProject(p4, 'dsh4'), '--a.b--')
  const root = join(HOME, 'dsh-home-layout', 'sessions')
  const file = join(root, '--proj~0020x--', 'session-v4', 'session.v4.jsonl')
  const body = [
    JSON.stringify({ type: 'session', id: 'session-v4', createdAt: 1700000000000 }),
    JSON.stringify({ type: 'user/message', seq: 1, data: { content: [{ type: 'text', text: '无 cwd 的 V4 日志' }] } }),
  ].join('\n')
  const host = memoryHost(withDirs(root, new Map([[file, { type: 'file', mtimeMs: 1786000002000, text: body }]])))
  const { sessions } = await discoverSessions({ path: root, format: 'dsh4', host, imports: {}, cache: new Map() })
  assert.equal(sessions.length, 1)
  assert.equal(sessions[0].project, '--proj x--')
})

// 发现层不直接打开 SQLite（摘要经 host.readSessions，读取器在 lib/discovery-host.mjs）：import
// lib/discovery.mjs 不应把 node:sqlite 带进进程（否则每个只用发现层的入口都会打印 SQLite 的
// ExperimentalWarning）。在干净子进程里验证模块加载清单。
test('import lib/discovery.mjs 不加载 node:sqlite', () => {
  const url = new URL('../lib/discovery.mjs', import.meta.url).href
  const code = `await import(${JSON.stringify(url)}); process.stdout.write(JSON.stringify(process.moduleLoadList.filter((m) => /sqlite/i.test(m))))`
  const res = spawnSync(process.execPath, ['--input-type=module', '-e', code], { encoding: 'utf8' })
  assert.equal(res.status, 0, res.stderr)
  assert.deepEqual(JSON.parse(res.stdout), [])
  assert.ok(!/SQLite is an experimental feature/.test(res.stderr), res.stderr)
})

// 单文件判格式由描述符的 matchFile / fileFallback 派生：独占特征直接定格式，普通特征可多选，
// 全不命中按扩展名组兜底。两种分隔符都认。
test('fileFormatsForPath：独占 / 多候选 / 扩展名兜底', () => {
  const cases = [
    ['/h/.dsh/sessions/--w--/s1/session.v3.jsonl', ['dsh']],
    ['D:\\h\\.dsh\\sessions\\--w--\\s1\\session.v4.jsonl.zstd', ['dsh4']],
    ['/h/.continue/sessions/abc.json', ['continue']],
    ['/h/.cline/data/sessions/s1/s1.messages.json', ['cline']],
    ['C:\\Users\\u\\AppData\\Roaming\\Code\\User\\globalStorage\\saoudrizwan.claude-dev\\tasks\\t1\\api_conversation_history.json', ['cline']],
    ['C:\\Users\\u\\AppData\\Roaming\\Trae CN\\User\\workspaceStorage\\abc\\state.vscdb', ['trae']],
    ['/h/.local/share/goose/sessions/sessions.db', ['cline', 'goose']],
    ['/h/.local/share/kilo/kilo.db', ['kilocode']],
    ['/h/.zcode/cli/db/db.sqlite', ['zcode']],
    ['/h/.hermes/state.db', ['hermes']],
    ['/h/.codex/sessions/2026/09/14/rollout-2026-09-14T10-54-33-x.jsonl', ['codex']],
    ['/h/.qoder/projects/p/s.jsonl', ['qoder']],
    ['/h/.qoder-cn/projects/p/s.jsonl', ['qoder']],
    ['/tmp/random/export.jsonl', ['claude', 'codex', 'cursor', 'reasonix', 'openclaw', 'hermes', 'copilot-cli']],
    ['/h/.copilot/session-state/abc/events.jsonl', ['copilot-cli']],
    ['C:\\cop\\session-state\\abc\\events.jsonl', ['copilot-cli']],
    ['/tmp/random/export.json', ['gemini', 'chatgpt', 'copilot-vscode', 'jcode']],
    ['/vscode/one/chatSessions/session.json', ['copilot-vscode']],
    ['C:\\Code\\one\\chatSessions\\session.json', ['copilot-vscode']],
    ['/tmp/random/other.db', ['opencode', 'opencowork', 'zcode', 'hermes']],
    ['/tmp/random/notes.txt', []],
    // codearts：只认 .codearts 目录段，不靠裸文件名（否则同族 grokbuild 的
    // chat_history.jsonl 会被 codearts 抢走）。chat_history.jsonl 本身走扩展名兜底候选。
    ['/h/.codearts/kernel/sessions/b1/s1/history.jsonl', ['codearts']],
    ['/h/.grok/sessions/p/x/chat_history.jsonl', ['claude', 'codex', 'cursor', 'reasonix', 'openclaw', 'hermes', 'copilot-cli']],
  ]
  for (const [path, want] of cases) assert.deepEqual(fileFormatsForPath(path), want, path)
})
