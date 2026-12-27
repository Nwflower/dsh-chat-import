// test/prompt-hint.test.mjs — REQ-53 新会话开始迁移提示
//
// mock ctx（真实 node:fs 包装供 discovery host）+ 模拟 0.4.0 的 agent/created：
// cwd 下存在可导入会话 → systemPrompt.context 注册提示 + hints.json 记忆；
// 同一 cwd 只提示一次；无历史 / 无 cwd / env 关闭时不提示。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, mkdirSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import { registerSessionHint } from '../lib/prompt-hint.mjs'
import { makeCtx as makeHostCtx } from './_support/fake-host.mjs'

// 最小 codex rollout（首记录 session_meta 带 payload 为格式签名；discovery 识别 + 找到即算可导入）
function codexRollout() {
  return [
    JSON.stringify({ type: 'session_meta', timestamp: '2026-08-14T00:00:00Z', payload: { id: 'rx-1', cwd: '/demo' } }),
    JSON.stringify({ type: 'response_item', timestamp: '2026-08-14T00:00:01Z', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hi' }] } }),
  ].join('\n') + '\n'
}

// 真实 node:fs 包装的 ctx（discovery host 读真实临时目录）；listeners 收集 ctx.on 注册的处理器。
function makeCtx() {
  const home = mkdtempSync(join(tmpdir(), 'dsh-hint-'))
  const registryDir = join(home, 'dsh-chat-import')
  const host = makeHostCtx(null, { real: true })
  return { ctx: host.ctx, registryDir, sessions: host.persistence.sessions, listeners: host.listeners }
}

// 触发一次 agent/created（0.4.0 的会话生命周期入口，payload.agent 同旧事件）；扫描在后台跑，
// 等 env.settled()（registerSessionHint 的返回值）后再断言。
async function fireSessionStart(env, cwd, contextSpy) {
  const agent = {
    session: { header: { cwd } },
    ctx: { systemPrompt: { context: contextSpy } },
  }
  for (const h of env.listeners.get('agent/created') || []) await h({ agent })
  await env.settled()
}

function readHints(env) {
  return JSON.parse(readFileSync(join(env.registryDir, 'hints.json'), 'utf8'))
}

function writeHints(env, hints) {
  mkdirSync(env.registryDir, { recursive: true })
  writeFileSync(join(env.registryDir, 'hints.json'), JSON.stringify(hints), 'utf8')
}

// 记录宿主 listDir 次数：断言「没有扫描」
function countListDir(env) {
  const { fs } = env.ctx
  const { listDir } = fs
  const calls = { count: 0 }
  fs.listDir = (...args) => { calls.count++; return listDir.apply(fs, args) }
  return calls
}

// 造一个 codex rollout 历史：cwd/.codex 布局——用 path=cwd 扫描时 buildTargets
// 把 cwd 作 codex 的 target，scanFormat 在 target 下找 YYYY/MM/DD/rollout-*.jsonl。
function seedCodexHistory(root) {
  const dir = join(root, '2026', '08', '14')
  mkdirSync(dir, { recursive: true })
  const file = join(dir, 'rollout-h1.jsonl')
  writeFileSync(file, codexRollout(), 'utf8')
  return file
}

test('REQ-53 迁移提示：cwd 有可导入历史 → 注入提示并记记忆', async () => {
  const env = makeCtx()
  const cwd = mkdtempSync(join(tmpdir(), 'dsh-hint-cwd-'))
  seedCodexHistory(cwd)
  env.settled = registerSessionHint(env.ctx, env.registryDir)
  const contexts = []
  await fireSessionStart(env, cwd, (def) => contexts.push(def))

  assert.equal(contexts.length, 1, '应注册一条 PromptContext')
  assert.equal(contexts[0].name, 'chat-import-migration-hint')
  assert.ok(contexts[0].text.includes('可导入'), '提示含可导入计数: ' + contexts[0].text)
  assert.ok(contexts[0].text.includes('/import'), '提示指引命令: ' + contexts[0].text)
  // per-project 记忆落盘：hints.json 记 cwd
  const hints = JSON.parse(readFileSync(join(env.registryDir, 'hints.json'), 'utf8'))
  assert.equal(typeof hints[cwd], 'number', 'hints.json 记 cwd')
  // 再次触发同一 cwd → 不再注入（记忆生效）
  await fireSessionStart(env, cwd, (def) => contexts.push(def))
  assert.equal(contexts.length, 1, '同一 cwd 只提示一次')
})

test('REQ-53 迁移提示：无历史的工作区不提示，记 checkedAt 后不再重扫', async () => {
  const env = makeCtx()
  const cwd = mkdtempSync(join(tmpdir(), 'dsh-hint-empty-'))
  env.settled = registerSessionHint(env.ctx, env.registryDir)
  const contexts = []
  await fireSessionStart(env, cwd, (def) => contexts.push(def))
  assert.equal(contexts.length, 0, '无历史不提示')
  assert.equal(typeof readHints(env)[cwd].checkedAt, 'number', '记下已检查且无结果')
  const lists = countListDir(env)
  await fireSessionStart(env, cwd, (def) => contexts.push(def))
  assert.equal(lists.count, 0, '有效期内不再列目录')
})

test('迁移提示：无历史记录过期后重扫，出现历史则提示并改记为已提示', async () => {
  const env = makeCtx()
  const cwd = mkdtempSync(join(tmpdir(), 'dsh-hint-recheck-'))
  seedCodexHistory(cwd)
  env.settled = registerSessionHint(env.ctx, env.registryDir)
  const contexts = []
  const hour = 60 * 60 * 1000
  writeHints(env, { [cwd]: { checkedAt: Date.now() - 23 * hour } })
  await fireSessionStart(env, cwd, (def) => contexts.push(def))
  assert.equal(contexts.length, 0, '24 小时内不重扫')
  writeHints(env, { [cwd]: { checkedAt: Date.now() - 25 * hour }, '/other': 1 })
  await fireSessionStart(env, cwd, (def) => contexts.push(def))
  assert.equal(contexts.length, 1, '过期后重扫并提示')
  const hints = readHints(env)
  assert.equal(typeof hints[cwd], 'number', '改记为已提示')
  assert.equal(hints['/other'], 1, '其它工作区的记忆保留')
})

test('迁移提示：手工预写任意数值的记录仍按已提示处理', async () => {
  const env = makeCtx()
  const cwd = mkdtempSync(join(tmpdir(), 'dsh-hint-manual-'))
  seedCodexHistory(cwd)
  writeHints(env, { [cwd]: 0 })
  env.settled = registerSessionHint(env.ctx, env.registryDir)
  const lists = countListDir(env)
  const contexts = []
  await fireSessionStart(env, cwd, (def) => contexts.push(def))
  assert.equal(contexts.length, 0)
  assert.equal(lists.count, 0, '不扫描')
})

test('迁移提示：扫描有失败目标时不记「无历史」', async () => {
  const env = makeCtx()
  const cwd = mkdtempSync(join(tmpdir(), 'dsh-hint-broken-'))
  writeFileSync(join(cwd, 'opencode.db'), 'not a sqlite database', 'utf8')
  env.settled = registerSessionHint(env.ctx, env.registryDir)
  const warn = console.warn
  const warnings = []
  console.warn = (...args) => warnings.push(args.join(' '))
  try {
    await fireSessionStart(env, cwd, () => assert.fail('不应提示'))
  } finally {
    console.warn = warn
  }
  assert.ok(warnings.some((w) => w.includes('扫描目标失败')), '夹具确实触发扫描失败')
  assert.throws(() => readHints(env), '不写记忆，下个会话重试')
})

// 宿主以 serial 派发 agent/created（逐个等待监听器）：监听器返回 Promise 会把会话挡在
// 非空闲状态直到扫描结束。
test('迁移提示：扫描未完成时监听器已同步返回，不挡会话启动', async () => {
  const env = makeCtx()
  const cwd = mkdtempSync(join(tmpdir(), 'dsh-hint-bg-'))
  seedCodexHistory(cwd)
  let release
  const gate = new Promise((resolve) => { release = resolve })
  const { fs } = env.ctx
  const { listDir } = fs
  fs.listDir = async (...args) => { await gate; return listDir.apply(fs, args) }
  env.settled = registerSessionHint(env.ctx, env.registryDir)
  const contexts = []
  const agent = {
    session: { header: { cwd } },
    ctx: { systemPrompt: { context: (def) => contexts.push(def) } },
  }
  const returned = env.listeners.get('agent/created').map((h) => h({ agent }))
  assert.deepEqual(returned, [undefined], '不向宿主返回 Promise')
  assert.equal(contexts.length, 0, '扫描仍在途')
  release()
  await env.settled()
  assert.equal(contexts.length, 1, '扫描完成后补上提示')
})

test('迁移提示：多个工作区的后台扫描同时完成，记忆互不覆盖', async () => {
  const env = makeCtx()
  env.settled = registerSessionHint(env.ctx, env.registryDir)
  const cwds = Array.from({ length: 5 }, (_, i) => mkdtempSync(join(tmpdir(), 'dsh-hint-par' + i + '-')))
  for (const cwd of cwds) seedCodexHistory(cwd)
  await Promise.all(cwds.map((cwd) => fireSessionStart(env, cwd, () => {})))
  assert.deepEqual(Object.keys(readHints(env)).sort(), [...cwds].sort())
})

test('REQ-53 迁移提示：无 cwd 的会话不提示', async () => {
  const env = makeCtx()
  const cwd = mkdtempSync(join(tmpdir(), 'dsh-hint-nocwd-'))
  seedCodexHistory(cwd)
  env.settled = registerSessionHint(env.ctx, env.registryDir)
  const contexts = []
  await fireSessionStart(env, undefined, (def) => contexts.push(def))
  assert.equal(contexts.length, 0, '无 cwd 不提示')
})

test('REQ-53 迁移提示：DSH_IMPORT_SESSION_HINT=0 关闭', async () => {
  const prev = process.env.DSH_IMPORT_SESSION_HINT
  process.env.DSH_IMPORT_SESSION_HINT = '0'
  try {
    const env = makeCtx()
    const cwd = mkdtempSync(join(tmpdir(), 'dsh-hint-off-'))
    seedCodexHistory(cwd)
    env.settled = registerSessionHint(env.ctx, env.registryDir)
    const contexts = []
    await fireSessionStart(env, cwd, (def) => contexts.push(def))
    assert.equal(contexts.length, 0, 'env 关闭时不提示')
  } finally {
    if (prev === undefined) delete process.env.DSH_IMPORT_SESSION_HINT
    else process.env.DSH_IMPORT_SESSION_HINT = prev
  }
})

// 短会话（headless 单轮）在发现跑完前就结束：agent scope 失活后读 agent.ctx 的服务会抛
// "cannot get required service … in inactive context"，注册效果会抛 CordisError INACTIVE_EFFECT。
// 服务在第一个 await 前取到；会话已结束则安静放弃（没有可提示的对象，不是故障），也不记
// 记忆——下一个会话照常提示。
test('迁移提示：会话在发现期间结束 → 不告警、不记记忆', async () => {
  const env = makeCtx()
  const cwd = mkdtempSync(join(tmpdir(), 'dsh-hint-ended-'))
  seedCodexHistory(cwd)
  env.settled = registerSessionHint(env.ctx, env.registryDir)
  let ended = false
  const inactive = Object.assign(new Error('cannot create effect on inactive context'), { code: 'INACTIVE_EFFECT' })
  const agent = {
    session: { header: { cwd } },
    ctx: {
      get systemPrompt() {
        if (ended) throw new Error('cannot get required service "systemPrompt" in inactive context')
        return { context() { if (ended) throw inactive } }
      },
    },
  }
  const warnings = []
  const warn = console.warn
  console.warn = (...args) => warnings.push(args.join(' '))
  try {
    for (const h of env.listeners.get('agent/created') || []) h({ agent })
    ended = true // handler 已同步跑到第一个 await：此后 agent 失活
    await env.settled()
  } finally {
    console.warn = warn
  }
  assert.deepEqual(warnings, [], '会话已结束不是故障：' + warnings.join(' | '))
  let hints = {}
  try { hints = JSON.parse(readFileSync(join(env.registryDir, 'hints.json'), 'utf8')) } catch { /* 未写记忆文件 */ }
  assert.equal(hints[cwd], undefined, '没提示出去就不记记忆')
})

test('迁移提示：cwd 是家目录或其上级 → 不扫描、不提示', async () => {
  const env = makeCtx()
  const above = mkdtempSync(join(tmpdir(), 'dsh-hint-above-'))
  const fakeHome = join(above, 'home')
  seedCodexHistory(fakeHome)
  const prev = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE }
  process.env.HOME = process.env.USERPROFILE = fakeHome
  try {
    env.settled = registerSessionHint(env.ctx, env.registryDir)
    const contexts = []
    await fireSessionStart(env, fakeHome, (def) => contexts.push(def))
    await fireSessionStart(env, fakeHome + sep, (def) => contexts.push(def))
    await fireSessionStart(env, above, (def) => contexts.push(def))
    assert.equal(contexts.length, 0, '家目录及其上级不提示')
    // 家目录之下的项目照常提示
    const project = join(fakeHome, 'project')
    seedCodexHistory(project)
    await fireSessionStart(env, project, (def) => contexts.push(def))
    assert.equal(contexts.length, 1, '家目录下的项目仍提示')
  } finally {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  }
})

test('迁移提示：目录项超过上限 → 不提示；依赖目录不计数', async () => {
  const env = makeCtx()
  const cwd = mkdtempSync(join(tmpdir(), 'dsh-hint-big-'))
  seedCodexHistory(cwd) // 2026 / 08 / 14 / 文件 = 4 个目录项
  mkdirSync(join(cwd, 'node_modules', 'a'), { recursive: true }) // +1（node_modules 本身）
  writeFileSync(join(cwd, 'node_modules', 'a', 'index.js'), '', 'utf8')
  const contexts = []
  env.settled = registerSessionHint(env.ctx, env.registryDir, { maxEntries: 4 })
  await fireSessionStart(env, cwd, (def) => contexts.push(def))
  assert.equal(contexts.length, 0, '超限不提示')
  assert.throws(() => readFileSync(join(env.registryDir, 'hints.json')), '超限不记记忆')

  const roomy = makeCtx()
  roomy.settled = registerSessionHint(roomy.ctx, roomy.registryDir, { maxEntries: 5 })
  await fireSessionStart(roomy, cwd, (def) => contexts.push(def))
  assert.equal(contexts.length, 1, '恰好等于上限仍提示')
})
