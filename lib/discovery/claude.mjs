// lib/discovery/claude.mjs — Claude 同构 JSONL 族的发现：claude（含 Claude-3p 新端元数据）、
// qoder（含 Qoder CN）、workbuddy、codebuddy（CodeBuddy Code CLI）、qwen 一代 JSONL；
// 另含 qwen 二代 agents.db（SQLite，经 host.readSessions 取摘要）。
//
// 这几种来源的转录都是「每会话一个 .jsonl、记录带 sessionId/cwd/timestamp」的 Claude 形态，
// 纯内容难以区分——qoder / workbuddy / codebuddy / qwen 靠目录布局（路径签名）自拒，claude 靠
// 「文件名 stem == 记录 sessionId」区分主转录与辅助转录（fork 转录的父记录拷贝使这条判定
// 必须两端都看，见 scanClaude）。

import { join } from 'node:path'
import { homedir } from 'node:os'
import { realWorkspaceDir } from '../convert/qwen.mjs'
import { stripPastedWrapper } from '../convert/inject.mjs'
import { isAbsoluteLike, joinForPlatform, normalizeTitle } from '../convert/util.mjs'
import { extractWorkbuddyUserQuery } from '../convert/workbuddy.mjs'
import { codebuddyUserPrompt } from '../convert/codebuddy.mjs'
import {
  fileFingerprint, HEAD_MAX_BYTES, TAIL_MAX_BYTES, basenameOf, slashPath, parseJsonlHead, contentText,
  firstUserRawText, firstUserTitle, parseTimeValue, firstString, lastString, firstNumber, projectFromRecord, makeEntry,
  emitEach,
} from './common.mjs'
import { walkFiles } from './walk.mjs'
import { probeSource } from './scan-cache.mjs'
import { qwenDefaultDbPaths } from '../sources/qwen.mjs'
import { sqliteFingerprint } from './sqlite.mjs'

// Claude 尾部 → 最后一条 assistant 的 input_tokens（无则 null）。
function claudeContextTokens(tailText) {
  let last = null
  for (const line of String(tailText ?? '').split(/\r?\n/)) {
    const t = line.trim()
    if (!t) continue
    let r
    try { r = JSON.parse(t) } catch { continue }
    const u = r && r.message && r.message.usage
    if (u && typeof u.input_tokens === 'number' && Number.isFinite(u.input_tokens)) last = u.input_tokens
  }
  return last
}

// Claude 标题载体（权威度，对齐 convert/claude.mjs 与 Claude Code 自身的选法）：
// custom-title（/rename 自定义标题）> ai-title（生成标题）> 首个非注入 user 文本。
// 列表只读头+尾两段（HEAD_MAX_BYTES / TAIL_MAX_BYTES），两段各有一半载体落在外面，
// 所以两侧都要扫（实测 105 份主转录：25 份 custom-title 全部落在最后 64KB 内，62 份
// ai-title 里 53 份首个在头部、另 9 份只能从尾部看到）。custom-title 后到者胜（重命名
// 追加在尾部）；ai-title 取首个（逐轮改写，尾部可能被 worktree 名覆盖）。
function claudeTitle(headRecs, tailRecs) {
  const lastCustom = (list) => {
    let v = null
    for (const r of list) {
      if (r && r.type === 'custom-title' && typeof r.customTitle === 'string' && r.customTitle.trim()) v = r.customTitle
    }
    return v
  }
  const custom = lastCustom(tailRecs) || lastCustom(headRecs)
  if (custom) return normalizeTitle(custom)
  const ai = firstString([...headRecs, ...tailRecs], (r) =>
    r && r.type === 'ai-title' && typeof r.aiTitle === 'string' && r.aiTitle.trim() ? r.aiTitle : undefined
  )
  if (ai) return normalizeTitle(ai)
  const raw = firstUserRawText(headRecs, (r) =>
    r && r.type === 'user' && r.message && r.message.role === 'user' ? contentText(r.message.content) : ''
  )
  return raw ? normalizeTitle(stripPastedWrapper(raw)) : null
}

// claude：~/.claude/projects/<slug>/<sessionId>.jsonl，只取主 transcript（文件自己的
// sessionId；agent-* 子代理 / 辅助 transcript 跳过）。
//
// 主 transcript 判定 = 文件名 stem 必须出现在转录的**一端**：
//   * 普通转录：首条记录的 sessionId 就是文件自己的 id（头部即可见）；
//   * fork 转录：新版 Claude Code（桌面端与 CLI 的 fork）把父会话的记录**逐字拷贝**在前，
//     自己的记录从 fork 点起追加，于是首条记录的 sessionId 是**父**会话的 id，自己的 id
//     只在尾部出现（本机 4 份真实 fork：前缀与父文件逐字节相同、id 切换点唯一、其后全是
//     自己的 id）。只看头部的旧口径把整类 fork 会话判成辅助 transcript，一条都扫不到；
//   * 辅助 transcript（<sessionId>/subagents/agent-*.jsonl 等）：两端都不是本文件名。
// 目标为 Claude-3p 新端根（claude-code-sessions）时走 scanClaude3p。
async function scanClaude(host, target, { bm, emit }) {
  if (/claude-code-sessions/i.test(String(target))) return scanClaude3p(host, target, { bm, emit })
  const files = []
  await walkFiles(host, target, files, (name) => /\.jsonl$/i.test(name))
  const out = []
  for (const file of files) {
    const stem = basenameOf(file.name).replace(/\.jsonl$/i, '')
    if (stem.startsWith('agent-')) continue
    const st = await host.stat(file.path)
    if (!st) continue
    const fp = fileFingerprint(st)
    const entries = await probeSource(bm, 'claude', file.path, fp, async () => {
      const head = await host.readHead(file.path, HEAD_MAX_BYTES)
      if (head === null || head === '') return []
      const headRecs = parseJsonlHead(head)
      // 头/尾两段一次读齐：主 transcript 判定、标题载体与上下文 token 都从这两段取
      //（小文件头即全文，尾部与头同源，不额外多读一次）
      const whole = st.size <= HEAD_MAX_BYTES
      const tail = whole ? head : await host.readTail(file.path, TAIL_MAX_BYTES)
      const tailRecs = whole ? headRecs : parseJsonlHead(tail)
      const isMain = firstString(headRecs, (r) => r && r.sessionId) === stem
        || lastString(tailRecs, (r) => r && r.sessionId) === stem
      if (!isMain) return []
      const sessionId = stem
      const cwd = firstString(headRecs, (r) => r && r.cwd)
      const createdAt = firstNumber(headRecs, (r) => (r && r.timestamp !== undefined ? parseTimeValue(r.timestamp) : undefined))
      const title = claudeTitle(headRecs, tailRecs)
      const contextTokens = claudeContextTokens(tail)
      return [makeEntry({
        format: 'claude', sessionId, title,
        project: projectFromRecord(cwd, () => claudeLayoutProject(file.path)),
        createdAt, lastActiveAt: st.mtimeMs, contextTokens, sourcePath: file.path, cwd,
      })]
    })
    out.push(...entries)
    await emitEach(emit, entries)
  }
  return out
}

// Claude-3p 新端：claude-code-sessions/<account>/<org>/local_<id>.json 元数据
// （sessionId/cliSessionId/cwd/title/lastActivityAt）。cliSessionId → 反查
// ~/.claude/projects/<slug>/*.jsonl（文件名 stem + 首行 sessionId 校验，#63904 同款）；
// 命中 → 合并进 claude 会话（标题/cwd/lastActivityAt 取元数据，sourcePath = jsonl，
// 幂等同 cliSessionId）；未命中 → 降级为元数据会话（sourcePath = 元数据 json，
// 转写缺失的降级元数据会话——导入侧对该 json 无内容会 skipped，属边界文档化）。
async function scanClaude3p(host, target, { bm, emit }) {
  const files = []
  await walkFiles(host, target, files, (name) => /\.json$/i.test(name))
  const out = []
  for (const file of files) {
    const st = await host.stat(file.path)
    if (!st) continue
    const fp = fileFingerprint(st)
    const entries = await probeSource(bm, 'claude', file.path, fp, async () => {
      const raw = await host.readText(file.path)
      if (raw === null || raw === '') return []
      let meta
      try {
        meta = JSON.parse(raw)
      } catch {
        return []
      }
      if (!meta || typeof meta !== 'object') return []
      const sessionId = typeof meta.sessionId === 'string' && meta.sessionId
        ? meta.sessionId
        : basenameOf(file.name).replace(/\.json$/i, '')
      const cliId = typeof meta.cliSessionId === 'string' && meta.cliSessionId ? meta.cliSessionId : null
      const cwd = typeof meta.cwd === 'string' && meta.cwd ? meta.cwd : null
      const title = typeof meta.title === 'string' && meta.title.trim() ? normalizeTitle(meta.title) : null
      const lastActiveAt = parseTimeValue(meta.lastActivityAt)
      const createdAt = parseTimeValue(meta.createdAt)
      if (cliId) {
        const jsonlPath = await findJsonlBySessionId(host, cliId, join(homedir(), '.claude', 'projects'))
        if (jsonlPath) {
          return [makeEntry({
            format: 'claude', sessionId: cliId, title,
            project: cwd ? basenameOf(cwd) : claudeLayoutProject(jsonlPath),
            createdAt, lastActiveAt, sourcePath: jsonlPath, cwd,
          })]
        }
      }
      return [makeEntry({
        format: 'claude', sessionId, title,
        project: cwd ? basenameOf(cwd) : null,
        createdAt, lastActiveAt, sourcePath: file.path, cwd,
      })]
    })
    out.push(...entries)
    await emitEach(emit, entries)
  }
  return out
}

// cliSessionId → ~/.claude/projects/<slug>/<cliSessionId>.jsonl（文件名精确匹配 +
// 首行 sessionId 校验）；找不到返回 null（调用方降级元数据会话）。
async function findJsonlBySessionId(host, cliSessionId, projectsRoot) {
  const files = []
  await walkFiles(host, projectsRoot, files, (name) => name === cliSessionId + '.jsonl')
  for (const file of files) {
    const head = await host.readHead(file.path, 4096)
    if (parseJsonlHead(head).some((r) => r && r.sessionId === cliSessionId)) return file.path
  }
  return null
}

// qoder：~/.qoder/projects/<encoded-project>/<sessionId>.jsonl。结构同 Claude（type
// user/assistant + content block），子代理 transcript（<sessionId>/subagents/*.jsonl）
// 跳过；标题 ai-title > last-prompt > 首问；cwd 取记录内 cwd。
// Qoder CN 是同产品的国内发行版（独立安装与数据根 ~/.qoder-cn），transcript 逐字同格式，
// 因此不另立 format，只在 roots 里多扫一个根（对齐 trae 一并覆盖 Trae CN 的做法）。
async function scanQoder(host, target, { bm, emit }) {
  // 路径签名自拒：Qoder JSONL 与 Claude 结构高度一致，纯内容无法区分，只能靠
  // 目录布局（~/.qoder/projects/ 与 ~/.qoder-cn/projects/）区分——非 qoder 根直接
  // 返回空，避免误扫 claude 等。
  if (!/\.qoder(?:-cn)?[\\/]projects([\\/]|$)/i.test(String(target))) return []
  const files = []
  await walkFiles(host, target, files, (name) => /\.jsonl$/i.test(name))
  const out = []
  for (const file of files) {
    if (/\bsubagents[\\/]/.test(file.path)) continue
    const stem = basenameOf(file.name).replace(/\.jsonl$/i, '')
    const st = await host.stat(file.path)
    if (!st) continue
    const fp = fileFingerprint(st)
    const entries = await probeSource(bm, 'qoder', file.path, fp, async () => {
      const head = await host.readHead(file.path, HEAD_MAX_BYTES)
      if (head === null || head === '') return []
      const recs = parseJsonlHead(head)
      const sessionId = firstString(recs, (r) => r && r.sessionId)
      if (!sessionId || sessionId !== stem) return []
      const cwd = firstString(recs, (r) => r && r.cwd)
      const createdAt = firstNumber(recs, (r) => (r && r.timestamp !== undefined ? parseTimeValue(r.timestamp) : undefined))
      // 标题载体（ai-title / last-prompt）可能只落在尾部：last-prompt 是每轮追加的，长会话的唯一
      // 载体就在文件末尾（本机 842KB 的会话：第 399/402 行，头窗 256KB 之外；只读头只能给 null →
      // 面板显示无标题）。头/尾两段拼成文件序后取首个，与导入侧「ai-title > last-prompt，先到者胜」
      // 同口径；首问兜底仍只看头段（从中间某轮提问起标题更易误导）。小文件头即全文，不重复读。
      const whole = st.size <= HEAD_MAX_BYTES
      const carriers = whole ? recs : [...recs, ...parseJsonlHead(await host.readTail(file.path, TAIL_MAX_BYTES))]
      const aiTitle = firstString(carriers, (r) => (r && r.type === 'ai-title' ? r.aiTitle : undefined))
      const lastPrompt = firstString(carriers, (r) => (r && r.type === 'last-prompt' ? r.lastPrompt : undefined))
      const title = normalizeTitle(aiTitle || lastPrompt)
        || firstUserTitle(recs, (r) => (r && r.type === 'user' && r.message && r.message.role === 'user' ? contentText(r.message.content) : ''))
      return [makeEntry({
        format: 'qoder', sessionId, title,
        project: projectFromRecord(cwd, () => qoderLayoutProject(file.path)),
        createdAt, lastActiveAt: st.mtimeMs, sourcePath: file.path, cwd,
      })]
    })
    out.push(...entries)
    await emitEach(emit, entries)
  }
  return out
}

// workbuddy：~/.workbuddy/projects/<project-hash>/<session-uuid>.jsonl。逐行事件 JSON
//（message / reasoning / function_call / function_call_result / file-history-snapshot）；
// 标题 = 首条真实提问（提取口径与导入同一份：extractWorkbuddyUserQuery）；cwd 取记录内 cwd。
function workbuddyUserQuery(recs) {
  for (const r of recs) {
    if (!r || typeof r !== 'object') continue
    if (r.type === 'message' && r.role === 'user' && Array.isArray(r.content)) {
      const text = extractWorkbuddyUserQuery(r.content)
      if (text) return text
    }
  }
  return ''
}

async function scanWorkbuddy(host, target, { bm, emit }) {
  // 路径签名自拒：WorkBuddy 事件 JSON 与其它 JSONL 均不同，但用目录布局
  //（~/.workbuddy/projects/ 或 ~/.workbuddy-ai/projects/）区分最稳——非 workbuddy 根直接返回空。
  // Desktop 5.9.x 把数据根改名为 .workbuddy-ai（.workbuddy 只剩 logs），两种都认。
  if (!/\.workbuddy(?:-ai)?[\\/]projects([\\/]|$)/i.test(String(target))) return []
  const files = []
  await walkFiles(host, target, files, (name) => /\.jsonl$/i.test(name))
  const out = []
  for (const file of files) {
    const stem = basenameOf(file.name).replace(/\.jsonl$/i, '')
    const st = await host.stat(file.path)
    if (!st) continue
    const fp = fileFingerprint(st)
    const entries = await probeSource(bm, 'workbuddy', file.path, fp, async () => {
      const head = await host.readHead(file.path, HEAD_MAX_BYTES)
      if (head === null || head === '') return []
      const recs = parseJsonlHead(head)
      const sessionId = firstString(recs, (r) => r && r.sessionId) || stem
      if (!sessionId) return []
      const cwd = firstString(recs, (r) => r && r.cwd)
      const createdAt = firstNumber(recs, (r) => (r && r.timestamp !== undefined ? parseTimeValue(r.timestamp) : undefined))
      const title = normalizeTitle(workbuddyUserQuery(recs))
      return [makeEntry({
        format: 'workbuddy', sessionId, title,
        project: projectFromRecord(cwd, () => workbuddyLayoutProject(file.path)),
        createdAt, lastActiveAt: st.mtimeMs, sourcePath: file.path, cwd,
      })]
    })
    out.push(...entries)
    await emitEach(emit, entries)
  }
  return out
}

// qwen（千问办公）：~/.qwenworkcn/projects/<slug>/<session-uuid>.jsonl。转写明文、
// 事件词汇与 Claude 同构（convert/qwen.mjs）。标题 = 首问（humanInput.text 权威，
// 回退 text 块并跳过 <system 注入块）；项目 = 首行 workspace-directories 里非
// .qwenworkcn 的真实工作文件夹（slug 目录名是存储层混写，禁作项目；记录内 cwd 是
// 千问临时工作区，同禁）。同会话双 slug 副本（-sessions-<hash>-mnt 与 workspace
// slug 并存）按 sessionId 去重留 mtime 最新的副本。
function qwenUserQuery(recs) {
  for (const r of recs) {
    if (!r || typeof r !== 'object' || r.type !== 'user' || !r.message) continue
    const hi = r.humanInput
    if (hi && typeof hi === 'object' && typeof hi.text === 'string' && hi.text.trim()) return hi.text
    const blocks = Array.isArray(r.message.content) ? r.message.content : null
    if (blocks !== null) {
      const texts = blocks
        .filter((b) => b && b.type === 'text' && typeof b.text === 'string'
          && b.text.trim() && !/^<system/.test(b.text.trim()))
        .map((b) => b.text)
      if (texts.length > 0) return texts.join('\n')
    } else if (typeof r.message.content === 'string' && r.message.content.trim()
      && !/^<system/.test(r.message.content.trim())) {
      return r.message.content
    }
  }
  return ''
}

// 一代：~/.qwenworkcn/projects/<slug>/<session-uuid>.jsonl。双 slug 副本按 sessionId 去重留最新。
// 二代库已收录的会话（sub_chats.session_id == 转写文件名 stem）不再作一代条目产出：升级后
// 同一段对话同时存在旧 JSONL 与新库行，两者会话 id 不同（chats.id ≠ 运行期 uuid），不做这层
// 过滤面板就会显示两份、用户会导入两次。
async function qwenRuntimeIds(host) {
  const ids = new Set()
  for (const dbPath of qwenDefaultDbPaths(homedir(), process.env)) {
    const st = await host.stat(dbPath)
    if (!st || st.type !== 'file') continue
    // 未走书签：只有存在二代库时才会执行到这里，摘要只查三表元数据，成本可忽略；
    // 且必须与 scanQwenDb 的条目形状解耦（共用 key 会让两侧互相污染缓存）。
    let sessions
    try {
      sessions = await host.readSessions('qwen', dbPath)
    } catch {
      continue // 库打不开：一代条目照常产出（不静默丢会话）
    }
    // 一个 chat 可含多个 sub_chat（各自一个 session_id / 一代转写）；全部收下，
    // 只留最后一个会让其余一代转写照旧重复列出。
    for (const s of sessions || []) {
      for (const id of (Array.isArray(s.runtimeIds) ? s.runtimeIds : s.runtimeId ? [s.runtimeId] : [])) {
        if (typeof id === 'string' && id) ids.add(id)
      }
    }
  }
  return ids
}

async function scanQwenJsonl(host, target, { bm }) {
  if (!/\.qwenworkcn[\\/]projects([\\/]|$)/i.test(String(target))) return []
  const covered = await qwenRuntimeIds(host)
  const files = []
  await walkFiles(host, target, files, (name) => /\.jsonl$/i.test(name))
  const bySession = new Map()
  for (const file of files) {
    const stem = basenameOf(file.name).replace(/\.jsonl$/i, '')
    if (covered.has(stem)) continue
    const st = await host.stat(file.path)
    if (!st) continue
    const fp = fileFingerprint(st)
    const entries = await probeSource(bm, 'qwen', file.path, fp, async () => {
      const head = await host.readHead(file.path, HEAD_MAX_BYTES)
      if (head === null || head === '') return []
      const recs = parseJsonlHead(head)
      const sessionId = firstString(recs, (r) => r && r.sessionId) || stem
      // 文件名 ≠ 记录 sessionId 的是辅助/异构转写，不建会话（双 slug 副本两者一致）
      if (!sessionId || sessionId !== stem) return []
      const wsDir = firstString(recs, (r) => (r && r.type === 'workspace-directories'
        ? realWorkspaceDir(r.directories)
        : undefined))
      const createdAt = firstNumber(recs, (r) => (r && r.timestamp !== undefined ? parseTimeValue(r.timestamp) : undefined))
      const title = normalizeTitle(qwenUserQuery(recs))
      return [makeEntry({
        format: 'qwen', sessionId, title,
        project: wsDir ? basenameOf(wsDir) : null,
        createdAt, lastActiveAt: st.mtimeMs, sourcePath: file.path, cwd: wsDir,
      })]
    })
    for (const e of entries) {
      const prev = bySession.get(e.sessionId)
      if (!prev || (e.lastActiveAt ?? 0) > (prev.lastActiveAt ?? 0)) bySession.set(e.sessionId, e)
    }
  }
  return [...bySession.values()]
}

// 二代：%APPDATA%/QwenWork(CN)/data/agents.db（Qwen Work 2.9.x 起）。库名 + schema 自拒
// （读取器对非千问库返回 null），因此用户手工拷贝出来的库也能按显式 path 扫；目录目标
// 直接找其中的 agents.db（同样 schema 自拒），不要求目录名带 qwenwork——显式扫描
// QwenWorkCN/data 与拷贝出来的任意数据目录都成立。
async function scanQwenDb(host, target, { bm }) {
  const st = await host.stat(target)
  if (!st) return []
  let dbPath = target
  if (st.type === 'directory') {
    const candidate = join(target, 'agents.db')
    const cst = await host.stat(candidate)
    if (!cst || cst.type !== 'file') return []
    dbPath = candidate
  } else if (!/agents\.db$/i.test(String(target))) {
    return []
  }
  const dbStat = await host.stat(dbPath)
  if (!dbStat) return []
  const fp = await sqliteFingerprint(host, dbStat, dbPath)
  return probeSource(bm, 'qwen', dbPath, fp, async () => {
    const sessions = await host.readSessions('qwen', dbPath)
    if (!sessions) return []
    return sessions.map((s) => makeEntry({
      format: 'qwen', sessionId: s.id, title: normalizeTitle(s.title),
      project: s.directory ? basenameOf(s.directory) : null,
      createdAt: s.createdAt, lastActiveAt: s.lastActiveAt ?? s.createdAt,
      sourcePath: dbPath, cwd: s.directory || null,
    }))
  })
}

// 双代统一扫描：文件 target 以 basename 分派（agents.db → 二代库摘要，其余按一代 projects
// 根）；目录 target 两代都试（显式扫描 `%APPDATA%/QwenWorkCN/data` 这类数据根目录时，
// 里面的 agents.db 是一代 projects 布局之外的另一处入口——两条扫描器都做结构自拒，不会
// 误收别的库）。
async function scanQwen(host, target, ctx) {
  const st = await host.stat(target)
  let found
  if (st && st.type === 'directory') {
    found = [...await scanQwenDb(host, target, ctx), ...await scanQwenJsonl(host, target, ctx)]
  } else if (basenameOf(target).toLowerCase() === 'agents.db') {
    found = await scanQwenDb(host, target, ctx)
  } else {
    found = await scanQwenJsonl(host, target, ctx)
  }
  const out = [...found]
  await emitEach(ctx.emit, out)
  return out
}

// 项目名布局：~/.claude/projects/<slug>/<sessionId>.jsonl → slug。
function claudeLayoutProject(sourcePath) {
  const m = slashPath(sourcePath).match(/\/projects\/([^/]+)\/[^/]+\.jsonl$/i)
  return m ? m[1] : null
}

// <qoder 根>/projects/<encoded-project>/<sessionId>.jsonl（intl 与 CN 同布局；项目目录名 =
// cwd 的 '/'→'-' 编码，best-effort 解码后取 basename 作项目名；记录内 cwd 优先）。
function qoderLayoutProject(sourcePath) {
  const m = slashPath(sourcePath).match(/\/projects\/([^/]+)\/[^/]+\.jsonl$/i)
  if (!m) return null
  const decoded = m[1].replace(/-/g, '/')
  return decoded.split('/').filter(Boolean).pop() || m[1]
}

// ~/.workbuddy/projects/<project-hash>/<session-uuid>.jsonl（5.9.x 起根名是 .workbuddy-ai）。
// project-hash 是 cwd 的编码（不可逆），只能作标签；记录内 cwd 由 projectFromRecord 优先。
function workbuddyLayoutProject(sourcePath) {
  const m = slashPath(sourcePath).match(/\/\.workbuddy(?:-ai)?\/projects\/([^/]+)\/[^/]+\.jsonl$/i)
  return m ? m[1] : null
}

// codebuddy（CodeBuddy Code CLI）：~/.codebuddy/projects/<projectKey>/<sessionId>.jsonl。
// projectKey 是 cwd 的压缩形式（把 / \ : 换成 - 再折叠，见 convert/codebuddy.mjs 文件头），
// 不可逆——只作标签；记录内 cwd 由 projectFromRecord 优先。
function codebuddyLayoutProject(sourcePath) {
  const m = slashPath(sourcePath).match(/\/\.codebuddy\/projects\/([^/]+)\/[^/]+\.jsonl$/i)
  return m ? m[1] : null
}

// CodeBuddy 的标题载体（权威度与 claude 同口径，事件词汇同源）：
// custom-title（/rename 自定义标题）> ai-title（生成标题）> 首条真人提问。
// 头尾两段都扫：custom-title 后到者胜（重命名追加在尾部）。
function codebuddyTitle(headRecs, tailRecs) {
  const lastCustom = (list) => {
    let v = null
    for (const r of list) {
      if (r && r.type === 'custom-title' && typeof r.customTitle === 'string' && r.customTitle.trim()) v = r.customTitle
    }
    return v
  }
  const custom = lastCustom(tailRecs) || lastCustom(headRecs)
  if (custom) return normalizeTitle(custom)
  const ai = firstString([...headRecs, ...tailRecs], (r) =>
    r && r.type === 'ai-title' && typeof r.aiTitle === 'string' && r.aiTitle.trim() ? r.aiTitle : undefined
  )
  if (ai) return normalizeTitle(ai)
  return null
}

// codebuddy：标题兜底 = 首条真人提问（提取口径与导入同一份：codebuddyUserPrompt）。
function codebuddyFirstPrompt(recs) {
  for (const r of recs) {
    if (!r || typeof r !== 'object') continue
    if (r.type === 'message' && r.role === 'user') {
      const text = codebuddyUserPrompt(r)
      if (text) return text
    }
  }
  return ''
}

async function scanCodebuddy(host, target, { bm, emit }) {
  // 路径签名自拒：CodeBuddy 事件 JSONL 与其它 JSONL 均不同，但用目录布局
  // （~/.codebuddy/projects/）区分最稳——非 CodeBuddy 根直接返回空。
  if (!/\.codebuddy[\\/]projects([\\/]|$)/i.test(String(target))) return []
  const files = []
  await walkFiles(host, target, files, (name) => /\.jsonl$/i.test(name))
  const out = []
  for (const file of files) {
    const stem = basenameOf(file.name).replace(/\.jsonl$/i, '')
    // 子代理会话（<parentSessionId>/subagents/agent-*.jsonl）不是主会话，跳过
    if (stem.startsWith('agent-')) continue
    const st = await host.stat(file.path)
    if (!st) continue
    const fp = fileFingerprint(st)
    const entries = await probeSource(bm, 'codebuddy', file.path, fp, async () => {
      const head = await host.readHead(file.path, HEAD_MAX_BYTES)
      if (head === null || head === '') return []
      const headRecs = parseJsonlHead(head)
      const whole = st.size <= HEAD_MAX_BYTES
      const tail = whole ? head : await host.readTail(file.path, TAIL_MAX_BYTES)
      const tailRecs = whole ? headRecs : parseJsonlHead(tail)
      const sessionId = firstString(headRecs, (r) => r && r.sessionId) || stem
      if (!sessionId) return []
      const cwd = firstString(headRecs, (r) => r && r.cwd)
      const createdAt = firstNumber(headRecs, (r) => (r && r.timestamp !== undefined ? parseTimeValue(r.timestamp) : undefined))
      const title = codebuddyTitle(headRecs, tailRecs) || normalizeTitle(codebuddyFirstPrompt(headRecs))
      return [makeEntry({
        format: 'codebuddy', sessionId, title,
        project: projectFromRecord(cwd, () => codebuddyLayoutProject(file.path)),
        createdAt, lastActiveAt: st.mtimeMs, sourcePath: file.path, cwd,
      })]
    })
    out.push(...entries)
    await emitEach(emit, entries)
  }
  return out
}

// ── 来源描述符（注册与顺序见 ./registry.mjs；字段契约见该文件头）──────────────────

const isJsonl = (lower) => lower.endsWith('.jsonl')

export const claudeSource = {
  format: 'claude',
  // Claude-3p 新端（Windows LOCALAPPDATA）元数据根与 ~/.claude/projects 并列
  roots: (home, env) => {
    const projects = join(home, '.claude', 'projects')
    return env.LOCALAPPDATA ? [projects, join(env.LOCALAPPDATA, 'Claude-3p', 'claude-code-sessions')] : projects
  },
  scan: scanClaude,
  layoutProject: claudeLayoutProject,
  matchFile: (lower) => isJsonl(lower) && /\.claude[\\/]/.test(lower),
  fileFallback: ['jsonl'],
}

export const qoderSource = {
  format: 'qoder',
  // Qoder CN 的根与 intl 根并列（缺失的根由 walkFiles 静默落空）：两版安装可并存，
  // 会话各自落在自己的根下，一并扫才对得齐用户侧看到的「Qoder 会话」。
  roots: (home) => [join(home, '.qoder', 'projects'), join(home, '.qoder-cn', 'projects')],
  scan: scanQoder,
  layoutProject: qoderLayoutProject,
  matchFile: (lower) => isJsonl(lower) && /\.qoder(?:-cn)?[\\/]projects[\\/]/.test(lower),
}

export const workbuddySource = {
  format: 'workbuddy',
  // 双根：老布局 ~/.workbuddy/projects；Desktop 5.9.x 起数据根改名为 ~/.workbuddy-ai
  //（~/.workbuddy 只剩 logs）。两个都返回，存在哪个就用哪个。
  roots: (home) => [join(home, '.workbuddy', 'projects'), join(home, '.workbuddy-ai', 'projects')],
  scan: scanWorkbuddy,
  layoutProject: workbuddyLayoutProject,
  matchFile: (lower) => isJsonl(lower) && /\.workbuddy(?:-ai)?[\\/]projects[\\/]/.test(lower),
}

export const qwenSource = {
  format: 'qwen',
  sessionsFromHost: true,
  // 两代根并列（学 workbuddy 双根）：一代 ~/.qwenworkcn/projects/<slug>/<session>.jsonl；
  // 二代 Qwen Work 2.9.x 的 %APPDATA%/QwenWork(CN)/data/agents.db（旧 JSONL 仍在、不再增长）。
  roots: (home, env = process.env) => [join(home, '.qwenworkcn', 'projects'), ...qwenDefaultDbPaths(home, env)],
  scan: scanQwen,
  matchFile: (lower) => isJsonl(lower) && /\.qwenworkcn[\\/]projects[\\/]/.test(lower)
    || basenameOf(lower) === 'agents.db',
}

export const codebuddySource = {
  format: 'codebuddy',
  // CodeBuddy Code CLI：~/.codebuddy/projects/<projectKey>/<sessionId>.jsonl
  roots: (home) => join(home, '.codebuddy', 'projects'),
  scan: scanCodebuddy,
  layoutProject: codebuddyLayoutProject,
  matchFile: (lower) => isJsonl(lower) && /\.codebuddy[\\/]projects[\\/]/.test(lower),
}


// ── Cherry Studio（github.com/CherryHQ/cherry-studio）────────────────────────
//
// 桌面端把 Claude Code 会话写进自己的 app data：
//   <app data>/CherryStudio/Data/Agents/.claude/projects/<workspace>/<sessionId>.jsonl
// 升级前的旧布局直接在 <app data>/CherryStudio/.claude/projects/…。两者并列扫，
// 旧安装不因升级丢会话。app data 口径与 copilot-vscode 同：win32 认 %APPDATA%，
// macOS 是 ~/Library/Application Support，其余是 $XDG_CONFIG_HOME（只认绝对路径）或 ~/.config。
// 记录形状与 Claude Code 同构（复用 scan 的标题/主转录判定），差异只有流式快照
// 重复，由 convert/cherrystudio.mjs 在转换前折叠。

function cherryStudioAppDirs(home, env = {}, platform = process.platform) {
  const path = (...parts) => joinForPlatform(platform, ...parts)
  let base
  if (platform === 'win32') base = env.APPDATA || path(home, 'AppData', 'Roaming')
  else if (platform === 'darwin') base = path(home, 'Library', 'Application Support')
  else base = isAbsoluteLike(env.XDG_CONFIG_HOME || '') ? env.XDG_CONFIG_HOME : path(home, '.config')
  return [path(base, 'CherryStudio')]
}

// 两条根并列：Data/Agents 新布局与升级前直接落在应用目录下的旧布局。
export function cherryStudioRoots(home, env = {}, platform = process.platform) {
  const out = []
  for (const base of cherryStudioAppDirs(home, env, platform)) {
    out.push(joinForPlatform(platform, base, 'Data', 'Agents', '.claude', 'projects'))
    out.push(joinForPlatform(platform, base, '.claude', 'projects'))
  }
  return out
}

// 路径签名自拒：只在 CherryStudio 自己的 .claude/projects 下认；避免把用户
// 真正的 ~/.claude/projects 误标成 Cherry Studio 会话。
function isCherryStudioRoot(target) {
  return /CherryStudio[\\/].*?\.claude[\\/]projects([\\/]|$)/i.test(String(target))
}

async function scanCherrystudio(host, target, { bm, emit }) {
  if (!isCherryStudioRoot(target)) return []
  const files = []
  await walkFiles(host, target, files, (name) => /\.jsonl$/i.test(name))
  const out = []
  for (const file of files) {
    const stem = basenameOf(file.name).replace(/\.jsonl$/i, '')
    // <sessionId>/subagents/agent-*.jsonl 是子代理辅助转录，不单独导入。
    if (stem.startsWith('agent-')) continue
    const st = await host.stat(file.path)
    if (!st) continue
    const fp = fileFingerprint(st)
    const entries = await probeSource(bm, 'cherrystudio', file.path, fp, async () => {
      const head = await host.readHead(file.path, HEAD_MAX_BYTES)
      if (head === null || head === '') return []
      const headRecs = parseJsonlHead(head)
      const whole = st.size <= HEAD_MAX_BYTES
      const tail = whole ? head : await host.readTail(file.path, TAIL_MAX_BYTES)
      const tailRecs = whole ? headRecs : parseJsonlHead(tail)
      // 与 scanClaude 同口径：文件名 stem 必须出现在转录的一端（fork 转录的
      // 父记录拷贝使尾部也要看）。
      const isMain = firstString(headRecs, (r) => r && r.sessionId) === stem
        || lastString(tailRecs, (r) => r && r.sessionId) === stem
      if (!isMain) return []
      const sessionId = stem
      const cwd = firstString(headRecs, (r) => r && r.cwd)
      const createdAt = firstNumber(headRecs, (r) => (r && r.timestamp !== undefined ? parseTimeValue(r.timestamp) : undefined))
      const title = claudeTitle(headRecs, tailRecs)
      return [makeEntry({
        format: 'cherrystudio', sessionId, title,
        project: projectFromRecord(cwd, () => claudeLayoutProject(file.path)),
        createdAt, lastActiveAt: st.mtimeMs, sourcePath: file.path, cwd,
      })]
    })
    out.push(...entries)
    await emitEach(emit, entries)
  }
  return out
}

export const cherrystudioSource = {
  format: 'cherrystudio',
  // 默认根只覆盖未移动数据的安装；~/.cherrystudio/boot-config.json 里
  // app.user_data_path 的移动目录待真出现该配置时再补。
  roots: (home, env) => cherryStudioRoots(home, env),
  scan: scanCherrystudio,
  layoutProject: claudeLayoutProject,
  matchFile: (lower) => isJsonl(lower) && /CherryStudio[\\/].*?\.claude[\\/]projects[\\/]/i.test(lower),
}
