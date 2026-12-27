// lib/prompt-hint.mjs — 新会话开始迁移提示
//
// 监听会话启动（旧 agent/session-start / 0.4 agent/created，见 lib/agent-start.mjs）：取
// agent 的 cwd，若该工作区
// 存在可导入/已导入的外部聊天历史 → 在 agent 的 scoped systemPrompt 注册一条
// PromptContext（durable user-role snapshot：模型可见且进入会话日志，满足「模型可见
// ⟺ 落盘」），提示可用 /import 命令或侧边栏「导入会话」面板继续。per-project 记忆
// （registry 目录 hints.json，按 cwd）保证同一 cwd 只提示一次；扫过但没有历史的 cwd 记
// { checkedAt }，HINT_RECHECK_MS 内不再重扫。env 开关 DSH_IMPORT_SESSION_HINT=0 关闭（默认开）。
//
// 会话启动路径上不做无界扫描：cwd 是家目录或其上级、或目录项超过 HINT_MAX_ENTRIES 时
// 不扫描也不提示（/import 与面板不受影响）。扫描在后台跑，监听器同步返回：宿主逐个等待
// agent/created 监听器，等扫描完成会让会话一直停在非空闲状态。提示因此可能晚于首轮，从注册
// 之后的下一次提示组装起生效。
//
// 不改变任何导入行为：提示注入是唯一的副作用；任何失败只记警告，不打断会话启动
//（失败要大声）。

import { homedir } from 'node:os'
import { isAbsolute, join, relative, sep } from 'node:path'
import { mkdir, readFile } from 'node:fs/promises'
import { writeAtomic } from './atomic-write.mjs'
import { loadImports, listPersistedHeaders, persistedIdSet } from './imports.mjs'
import { discoverSessions } from './discovery.mjs'
import { makeDiscoveryHost } from './discovery-host.mjs'
import { makeSessionHintProvider } from './session-hints.mjs'
import { onAgentSessionStart } from './agent-start.mjs'
import { exceedsEntryLimit } from './discovery/walk.mjs'

const HINTS_FILE = 'hints.json'
const HINT_CONTEXT_NAME = 'chat-import-migration-hint'
const HINT_MAX_ENTRIES = 10_000
const HINT_RECHECK_MS = 24 * 60 * 60 * 1000

// cwd 是否为家目录本身或其上级（含文件系统根）。
function coversHome(cwd) {
  const rel = relative(cwd, homedir())
  return rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel)
}

// 读取 per-project 提示记忆（{ [cwd]: lastShownAt | { checkedAt } }，数字 = 已提示，对象 =
// 扫过但没有历史）；缺失/损坏 → 空（不阻断）。
async function loadHints(registryDir) {
  try {
    const parsed = JSON.parse(await readFile(join(registryDir, HINTS_FILE), 'utf8'))
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed
  } catch {
    // 缺失/损坏按空处理（首次运行 / 手工删除均不报错）
  }
  return {}
}

// 进程内读-改-写串行链：多个会话的后台扫描先后完成时不互相覆盖。
let hintsWriteChain = Promise.resolve()

function rememberHint(registryDir, cwd, value) {
  const run = hintsWriteChain.then(async () => {
    const hints = await loadHints(registryDir)
    hints[cwd] = value
    await mkdir(registryDir, { recursive: true })
    await writeAtomic(join(registryDir, HINTS_FILE), JSON.stringify(hints, null, 2) + '\n')
  })
  hintsWriteChain = run.catch(() => {})
  return run
}

function isRemembered(value) {
  if (value === undefined) return false
  if (value === null || typeof value !== 'object') return true
  return Date.now() - value.checkedAt < HINT_RECHECK_MS
}

// 组装提示文本：已导入 / 可导入计数（只提示有东西的工作区）。
function hintText(cwd, sessions) {
  const imported = sessions.filter((s) => s.importStatus === 'imported').length
  const pending = sessions.length - imported
  const bits = []
  if (imported) bits.push(imported + ' 个已导入会话')
  if (pending) bits.push(pending + ' 个可导入会话')
  return '此工作区（' + cwd + '）有 ' + bits.join('、') + '（来自外部聊天记录）。'
    + '可用 /import 命令打开侧边栏「导入会话」面板，或 /import [source] <path> 直接导入。'
}

/** 注册迁移提示监听。返回 settled()：等待当前在途的后台扫描全部结束（永不 reject）。 */
export function registerSessionHint(ctx, registryDir, { maxEntries = HINT_MAX_ENTRIES } = {}) {
  // env 开关：DSH_IMPORT_SESSION_HINT=0 关闭（默认开）；提示是增强，开关缺席按开处理
  const enabled = () => process.env.DSH_IMPORT_SESSION_HINT !== '0'
  const running = new Set()
  const scanAndHint = async (payload) => {
    try {
      if (!enabled()) return
      const agent = payload && payload.agent
      const header = agent && agent.session && agent.session.header
      const cwd = header && typeof header.cwd === 'string' && header.cwd ? header.cwd : undefined
      if (!cwd) return // 无 cwd 的会话（headless / 无工作区）不提示
      if (coversHome(cwd)) return
      // agent.ctx 是 agent-scoped context：注册只对该 agent 生效，agent 销毁自动撤销。服务必须在
      // 第一个 await 之前取——发现要跑一阵，短会话（如 headless 单轮）结束后 scope 已失活，
      // 届时再读 agent.ctx.systemPrompt 会抛 "cannot get required service … in inactive context"。
      const sp = agent.ctx && agent.ctx.systemPrompt
      if (!sp || typeof sp.context !== 'function') return
      const hints = await loadHints(registryDir)
      if (isRemembered(hints[cwd])) return // per-project 记忆：同一 cwd 只提示一次
      const host = makeDiscoveryHost(ctx)
      if (await exceedsEntryLimit(host, cwd, maxEntries)) return
      // 发现该 cwd 下可导入 / 已导入的会话（30s TTL 缓存 + 持久化书签，零副作用）
      const registry = await loadImports(registryDir)
      // headers 只取一趟：原生会话过滤与标题提示共用（大 .zstd 兜底条目的标题，见
      // lib/session-hints.mjs）；提示文本里这些会话不再显示成无标题
      const headers = await listPersistedHeaders(ctx)
      const found = await discoverSessions({
        path: cwd,
        host,
        imports: registry.imports,
        cacheDir: registryDir,
        persistedIds: persistedIdSet(headers),
        sessionHints: makeSessionHintProvider(ctx, headers),
      })
      if (!found.sessions || found.sessions.length === 0) {
        // 有目标扫描失败时「没有历史」不可信：不记，下个会话重试
        if (found.warnings.length === 0) await rememberHint(registryDir, cwd, { checkedAt: Date.now() })
        return
      }
      sp.context({
        name: HINT_CONTEXT_NAME,
        order: 500, // 动态上下文：persona 之后、工具引导之前
        text: hintText(cwd, found.sessions),
      })
      await rememberHint(registryDir, cwd, Date.now())
    } catch (err) {
      // 会话在发现期间已结束（agent scope 失活，Cordis INACTIVE_EFFECT）：没有可提示的对象，
      // 不是故障，也不记记忆——下一个会话照常提示。
      if (err && err.code === 'INACTIVE_EFFECT') return
      // 提示是增强功能：其余失败不打断会话启动（失败要大声——记警告不静默吞）
      console.warn('[dsh-chat-import] 迁移提示注入失败（不影响会话）：' + String((err && err.message) || err))
    }
  }
  onAgentSessionStart(ctx, (payload) => {
    const run = scanAndHint(payload).finally(() => running.delete(run))
    running.add(run)
  })
  return async () => { await Promise.all(running) }
}
