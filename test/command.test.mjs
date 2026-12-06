// test/command.test.mjs — REQ-42 /import 命令面
//
// 用真实 registerTools（填充 IMPORT_SPECS）+ registerImportCommand + mock ctx 验证
// 命令 handler：解析（短名/全名/客户端 id 三态）、单文件导入、幂等重导、未知来源
// 与缺参错误路径。fixture 用真实临时目录（mkdtemp，跨平台安全，check:linux 规则）。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, statSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { registerTools } from '../lib/tools.mjs'
import { registerImportCommand } from '../lib/command.mjs'
import { CHAT_FORMAT_NAMES } from '../lib/toolkit.mjs'
import { rememberIgnore } from '../lib/ignore.mjs'
import { makeCtx as makeHostCtx, makeRegistrar } from './_support/fake-host.mjs'

// 最小 Claude transcript（user + assistant 两行；cwd 用不存在路径触发 REQ-39-lite
// 回退归组到源目录——mkdtemp 目录真实存在，attach 不落「未分组」）。
function simpleClaudeJsonl(sessionId) {
  return [
    JSON.stringify({ parentUuid: null, userType: 'user', cwd: 'D:\\no-such\\proj', sessionId, type: 'user', message: { role: 'user', content: '你好' }, uuid: 'u-1', timestamp: '2026-08-01T10:00:00.000Z' }),
    JSON.stringify({ parentUuid: null, userType: 'user', cwd: 'D:\\no-such\\proj', sessionId, type: 'assistant', message: { role: 'assistant', content: '好的' }, uuid: 'a-1', timestamp: '2026-08-01T10:00:01.000Z' }),
  ].join('\n') + '\n'
}

// 真实临时目录上的 ctx（fs 全部回退 node:fs）+ commands 服务（命令注册可观测）。
// workspaceRegistry 只接受磁盘上真实存在的目录（宿主 realpath 校验）：cwd 不存在 →
// 创建失败 → attachToWorkspace 触发 REQ-39-lite 回退。
function makeCtx() {
  const home = mkdtempSync(join(tmpdir(), 'dsh-cmd-'))
  const registryDir = join(home, 'dsh-chat-import')
  mkdirSync(registryDir, { recursive: true })
  const commands = makeRegistrar()
  const isDir = (p) => { try { return statSync(p).isDirectory() } catch { /* 不存在 → 非目录 */ return false } }
  const host = makeHostCtx(null, {
    real: true,
    services: { commands },
    rejectWorkspaceCreate: (p) => !isDir(p),
    // 会话库有读面但读不出事件：源增长时插件拿不到 DSH 侧日志长度（见「读不到日志」用例）
    persistenceOptions: { unreadable: true },
  })
  return {
    ...host,
    registryDir,
    sessions: host.persistence.sessions,
    getCommand: (name) => commands.find(name || 'import'),
    getAllCommands: () => commands.defs,
  }
}

function setup() {
  const env = makeCtx()
  registerTools(env.ctx, env.registryDir)
  registerImportCommand(env.ctx, env.registryDir)
  const cmd = env.getCommand()
  assert.ok(cmd, 'commands.register 应被调用（commands 服务在场）')
  return { ...env, cmd }
}

test('REQ-42 /import 命令注册契约（name/description/input.hint）', () => {
  const { cmd } = setup()
  assert.equal(cmd.name, 'import')
  assert.equal(cmd.input.hint, '[source] <path> [--force]')
  assert.ok(cmd.description.length > 0 && cmd.description.length <= 80, 'description 应简洁避免在斜杠菜单中被截断: ' + cmd.description)
  assert.equal(typeof cmd.handler, 'function')
})

// REQ-42 精简后的命令面契约：只注册 import / import-all / import-doctor 3 条带 import* 前缀的命令；
// 无参命令（/import-doctor）必须省略 input 以便 Web GUI 菜单点选或回车即刻执行；
// 凡带 input 的命令，hint 必须是含非空白字符的字符串（空 hint 会致插件加载失败回滚）。
test('REQ-42 全部命令注册契约（前缀统一、无参不带 input、有参 hint 非空）', () => {
  const { getAllCommands } = setup()
  const commands = getAllCommands()
  assert.deepEqual(commands.map((c) => c.name), ['import', 'import-all', 'import-doctor'])
  for (const c of commands) {
    assert.ok(c.name.startsWith('import'), `命令名应带 import 前缀避免全局命名冲突: ${c.name}`)
    assert.ok(c.description.length > 0 && c.description.length <= 80, `命令 ${c.name} 描述过长: ${c.description}`)
    if (c.input) {
      assert.equal(typeof c.input.hint, 'string', `命令 ${c.name} 的 input.hint 应为字符串`)
      assert.ok(c.input.hint.trim().length > 0, `命令 ${c.name} 的 input.hint 不能为空（''）`)
    }
  }
  const doctor = commands.find((c) => c.name === 'import-doctor')
  assert.equal(doctor.input, undefined, '/import-doctor 无参数，应省略 input 以支持一键执行')
})

test('REQ-42 /import claude <path>：单文件导入成功并落盘会话', async () => {
  const { cmd, sessions, attached, workspaces } = setup()
  const file = join(mkdtempSync(join(tmpdir(), 'dsh-cmd-src-')), 'cmd-sess.jsonl')
  writeFileSync(file, simpleClaudeJsonl('cmd-sess'), 'utf8')

  const out = await cmd.handler({ rawInput: 'claude ' + file })
  assert.equal(out.kind, 'success')
  assert.ok(out.text.includes('已导入'), 'text: ' + out.text)
  assert.ok(out.text.includes('cmd-sess'), 'text 含会话 id: ' + out.text)
  assert.ok([...sessions.keys()].some((id) => id.includes('cmd-sess')),
    '会话已落盘（import-<src> 前缀）: ' + [...sessions.keys()].join(','))
  // cwd 不可解析（跨机器路径）→ 落点是专用导入工作区；源文件目录**不**被建成工作区
  // （宿主只接受 cwd 与原工作区路径相等的挂接，源目录回退只会留下空工作区 + 未分组）
  assert.ok(attached.length > 0, '已归组到工作区')
  assert.ok(attached[0].ws.includes('dsh-chat-import-workspace'),
    '落点为专用导入工作区: ' + attached[0].ws)
  assert.ok(![...workspaces.keys()].some((p) => p.includes('cmd-src-')),
    '不得为源文件目录建工作区: ' + [...workspaces.keys()].join(','))
})

test('REQ-42 /import：幂等重导跳过（源未变）', async () => {
  const { cmd } = setup()
  const file = join(mkdtempSync(join(tmpdir(), 'dsh-cmd-src2-')), 'cmd-sess.jsonl')
  writeFileSync(file, simpleClaudeJsonl('cmd-sess'), 'utf8')

  const first = await cmd.handler({ rawInput: 'claude ' + file })
  assert.equal(first.kind, 'success')
  const second = await cmd.handler({ rawInput: 'claude ' + file })
  assert.equal(second.kind, 'success')
  assert.ok(second.text.includes('已存在'), '重导应幂等跳过: ' + second.text)
})

// /import 与 import_chat 工具共用同一份结果文案：跳过原因要说全。命令面曾自带一份
// 简化文案，漏掉 appendedSkipped / backfilled——源文件长了却读不到 DSH 侧日志长度时，
// 只会说「源文件未变化」。本 mock 的 sessionPersistence 没有可读事件面，正好落进该分支。
test('REQ-42 /import：源增长但读不到 DSH 侧日志长度 → 如实说明跳过原因（与工具文案同源）', async () => {
  const { cmd } = setup()
  const file = join(mkdtempSync(join(tmpdir(), 'dsh-cmd-grow-')), 'cmd-sess.jsonl')
  writeFileSync(file, simpleClaudeJsonl('cmd-sess'), 'utf8')

  const first = await cmd.handler({ rawInput: 'claude ' + file })
  assert.equal(first.kind, 'success', first.text)
  writeFileSync(file, simpleClaudeJsonl('cmd-sess') + [
    JSON.stringify({ parentUuid: 'a-1', userType: 'user', cwd: 'D:\\no-such\\proj', sessionId: 'cmd-sess', type: 'user', message: { role: 'user', content: '再问一句' }, uuid: 'u-2', timestamp: '2026-08-01T10:00:02.000Z' }),
    JSON.stringify({ parentUuid: 'u-2', userType: 'user', cwd: 'D:\\no-such\\proj', sessionId: 'cmd-sess', type: 'assistant', message: { role: 'assistant', content: '再答一句' }, uuid: 'a-2', timestamp: '2026-08-01T10:00:03.000Z' }),
  ].join('\n') + '\n', 'utf8')
  const again = await cmd.handler({ rawInput: 'claude ' + file })
  assert.equal(again.kind, 'success', again.text)
  assert.ok(again.text.includes('读不到 DSH 侧日志长度'), again.text)
})

test('REQ-42 /import：工具全名 import_claude 与客户端来源 id claude-code 均接受', async () => {
  const { cmd } = setup()
  const file = join(mkdtempSync(join(tmpdir(), 'dsh-cmd-src3-')), 'cmd-sess.jsonl')
  writeFileSync(file, simpleClaudeJsonl('cmd-sess'), 'utf8')

  const a = await cmd.handler({ rawInput: 'import_claude ' + file })
  assert.equal(a.kind, 'success', a.text)
  const b = await cmd.handler({ rawInput: 'claude-code ' + file })
  assert.equal(b.kind, 'success', b.text)
})

test('REQ-42 /import：qoder 短名与工具全名 import_qoder 均接受', async () => {
  const { cmd } = setup()
  const file = join(mkdtempSync(join(tmpdir(), 'dsh-cmd-src4-')), 'qoder-sess.jsonl')
  writeFileSync(file, [
    JSON.stringify({ sessionId: 'qoder-sess', type: 'user', cwd: 'D:\\no-such\\proj', message: { role: 'user', content: '你好' }, timestamp: '2026-08-01T10:00:00.000Z' }),
    JSON.stringify({ sessionId: 'qoder-sess', type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: '好的' }] }, timestamp: '2026-08-01T10:00:01.000Z' }),
  ].join('\n') + '\n', 'utf8')

  const a = await cmd.handler({ rawInput: 'qoder ' + file })
  assert.equal(a.kind, 'success', a.text)
  const b = await cmd.handler({ rawInput: 'import_qoder ' + file })
  assert.equal(b.kind, 'success', b.text)
})

test('REQ-42 /import：未知来源报错', async () => {
  const { cmd } = setup()
  const out = await cmd.handler({ rawInput: 'foobar C:\\x.jsonl' })
  assert.equal(out.kind, 'error')
  assert.ok(out.text.includes('未知来源'), out.text)
})

test('/import：import_chat 的每个 format 都是合法来源名（别名表由 CHAT_FORMAT_NAMES 派生）', async () => {
  const { cmd } = setup()
  for (const f of CHAT_FORMAT_NAMES) {
    const out = await cmd.handler({ rawInput: f + ' ' + join(tmpdir(), 'dsh-missing-' + f) })
    assert.ok(!String(out.text).includes('未知来源'), f + ' 被当成未知来源：' + out.text)
  }
})

test('/import：省略 source 自动探测 + 带空格引号路径 + --force 开关', async () => {
  const { cmd, sessions } = setup()
  const spacedDir = join(mkdtempSync(join(tmpdir(), 'dsh-cmd-space-')), 'my chats')
  mkdirSync(spacedDir, { recursive: true })
  const file = join(spacedDir, 'spaced-sess.jsonl')
  writeFileSync(file, simpleClaudeJsonl('spaced-sess'), 'utf8')

  // 省略 source + 双引号包裹含空格路径
  const first = await cmd.handler({ rawInput: '"' + file + '"' })
  assert.equal(first.kind, 'success', first.text)
  assert.ok(first.text.includes('已导入'), first.text)
  assert.equal([...sessions.keys()].filter((id) => id.includes('spaced-sess')).length, 1)

  // 带 --force + 显式 source + 单引号包裹含空格路径 → 另铸副本
  const forced = await cmd.handler({ rawInput: "--force claude '" + file + "'" })
  assert.equal(forced.kind, 'success', forced.text)
  assert.equal([...sessions.keys()].filter((id) => id.includes('spaced-sess')).length, 2)
})

test('/import：预算被钳制时透传 budgetClampedFrom 并展示钳制提示（显式来源与自动探测路径均生效）', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dsh-cmd-clamp-env-'))
  const registryDir = join(home, 'dsh-chat-import')
  mkdirSync(registryDir, { recursive: true })
  const commands = makeRegistrar()
  const isDir = (p) => { try { return statSync(p).isDirectory() } catch { return false } }
  const host = makeHostCtx(null, {
    real: true,
    services: {
      commands,
      agentDefaultModel: { currentSelection: () => ({ provider: 'demo', model: 'small-win' }) },
      llm: { resolveModelInfo: async () => ({ context: { contextWindow: 128000 }, defaultMaxTokens: 8000 }) },
    },
    rejectWorkspaceCreate: (p) => !isDir(p),
    persistenceOptions: { unreadable: true },
  })
  registerTools(host.ctx, registryDir)
  registerImportCommand(host.ctx, registryDir)
  const cmd = commands.find('import')

  const dir = mkdtempSync(join(tmpdir(), 'dsh-cmd-clamp-'))
  const file1 = join(dir, 'clamp-claude.jsonl')
  const file2 = join(dir, 'clamp-auto.jsonl')
  writeFileSync(file1, simpleClaudeJsonl('clamp-claude'), 'utf8')
  writeFileSync(file2, simpleClaudeJsonl('clamp-auto'), 'utf8')

  const prev = process.env.DSH_IMPORT_CONTEXT_BUDGET
  process.env.DSH_IMPORT_CONTEXT_BUDGET = '500000'
  try {
    const out1 = await cmd.handler({ rawInput: 'claude ' + file1 })
    assert.equal(out1.kind, 'success', out1.text)
    assert.ok(out1.text.includes('500000') && out1.text.includes('钳制'), '显式来源应提示预算钳制: ' + out1.text)

    const out2 = await cmd.handler({ rawInput: file2 })
    assert.equal(out2.kind, 'success', out2.text)
    assert.ok(out2.text.includes('500000') && out2.text.includes('钳制'), '自动探测路径应提示预算钳制: ' + out2.text)
  } finally {
    if (prev === undefined) delete process.env.DSH_IMPORT_CONTEXT_BUDGET
    else process.env.DSH_IMPORT_CONTEXT_BUDGET = prev
  }
})

test('REQ-42 /import：缺 path 报用法', async () => {
  const { cmd } = setup()
  const out = await cmd.handler({ rawInput: 'claude' })
  assert.equal(out.kind, 'error')
  assert.ok(out.text.includes('用法'), out.text)
  const empty = await cmd.handler({ rawInput: '' })
  assert.equal(empty.kind, 'error')
  assert.ok(empty.text.includes('用法'), empty.text)
})

// ── REQ-29 /import-all 批量命令 ───────────────────────────────────────────

test('REQ-29 /import-all：命令注册 + 指定路径批量导入 + 幂等重导跳过', async () => {
  const env = makeCtx()
  registerTools(env.ctx, env.registryDir)
  registerImportCommand(env.ctx, env.registryDir)
  const cmd = env.getCommand('import-all')
  assert.ok(cmd, 'import-all 命令应注册')
  assert.equal(cmd.input.hint, '[source] [path] [--force]')
  assert.ok(cmd.description.length > 0 && cmd.description.length <= 80, cmd.description)

  const srcDir = mkdtempSync(join(tmpdir(), 'dsh-importall-src-'))
  const file = join(srcDir, 'all-sess.jsonl')
  writeFileSync(file, simpleClaudeJsonl('all-sess'), 'utf8')

  // 指定来源 + 路径：扫描 → 导入
  const first = await cmd.handler({ rawInput: 'claude ' + srcDir })
  assert.equal(first.kind, 'success', first.text)
  assert.ok(first.text.includes('扫描 1 个会话'), first.text)
  assert.ok(first.text.includes('新增 1'), first.text)
  assert.ok([...env.sessions.keys()].some((id) => id.includes('all-sess')))

  // 幂等：已导入 → 跳过（不再出现「新增」）
  const second = await cmd.handler({ rawInput: 'claude ' + srcDir })
  assert.equal(second.kind, 'success', second.text)
  assert.ok(!second.text.includes('新增 1'), second.text)
  assert.ok(second.text.includes('跳过'), second.text)
})

test('REQ-29 /import-all：仅路径（全部格式探测）+ 未知来源提示', async () => {
  const env = makeCtx()
  registerTools(env.ctx, env.registryDir)
  registerImportCommand(env.ctx, env.registryDir)
  const cmd = env.getCommand('import-all')

  // 首 token 不是来源名 → 整体按路径（无 format 时逐格式探测同一目录）
  const srcDir = mkdtempSync(join(tmpdir(), 'dsh-importall-src2-'))
  writeFileSync(join(srcDir, 'sess.jsonl'), simpleClaudeJsonl('sess'), 'utf8')
  const byPath = await cmd.handler({ rawInput: srcDir })
  assert.equal(byPath.kind, 'success', byPath.text)
  assert.ok(byPath.text.includes('新增 1'), byPath.text)

  // 来源名 typo（claude 前缀命中）→ 报未知来源而非静默当路径
  const typo = await cmd.handler({ rawInput: 'claud' })
  assert.equal(typo.kind, 'error')
  assert.ok(typo.text.includes('未知来源'), typo.text)
})

test('REQ-29 /import-all --force：带 path 时重导已导入会话（另铸副本）；不带 path 时拒绝', async () => {
  const env = makeCtx()
  registerTools(env.ctx, env.registryDir)
  registerImportCommand(env.ctx, env.registryDir)
  const cmd = env.getCommand('import-all')

  const srcDir = mkdtempSync(join(tmpdir(), 'dsh-importall-force-'))
  writeFileSync(join(srcDir, 'forced.jsonl'), simpleClaudeJsonl('forced'), 'utf8')

  const first = await cmd.handler({ rawInput: 'claude ' + srcDir })
  assert.equal(first.kind, 'success', first.text)
  assert.ok(first.text.includes('新增 1'), first.text)

  // --force 摘成开关：不参与路径解析（此前会被当成路径去扫一个不存在的目录）
  const forced = await cmd.handler({ rawInput: '--force claude ' + srcDir })
  assert.equal(forced.kind, 'success', forced.text)
  assert.ok(forced.text.includes('新增 1'), forced.text)
  assert.equal([...env.sessions.keys()].filter((id) => id.includes('forced')).length, 2, '应另铸一份副本')

  // 不限定范围的全量 --force 会重导每一个已导入会话 → 拒绝并说明用法
  const unbounded = await cmd.handler({ rawInput: '--force' })
  assert.equal(unbounded.kind, 'error')
  assert.ok(unbounded.text.includes('必须带 path'), unbounded.text)
})

test('REQ-29 /import-all：扫描失败的来源如实点名（不再读成「扫描 0 个会话」）', async () => {
  const env = makeCtx()
  registerTools(env.ctx, env.registryDir)
  registerImportCommand(env.ctx, env.registryDir)
  const cmd = env.getCommand('import-all')

  // trae 的库读取对「存在但不是 SQLite」的文件大声抛错（见 trae 用例）→ 该目标进 scan
  // warnings；命令面必须点名这个来源，而不是报「扫描 0 个会话」了事。
  const dir = mkdtempSync(join(tmpdir(), 'dsh-importall-warn-'))
  writeFileSync(join(dir, 'state.vscdb'), 'not a sqlite database\n', 'utf8')
  const out = await cmd.handler({ rawInput: 'trae ' + dir })
  assert.ok(out.text.includes('/import-all 完成：扫描 0 个会话'), out.text)
  assert.ok(out.text.includes('! trae 扫描失败（' + dir + '）'), out.text)
  assert.ok(out.text.includes('file is not a database'), out.text)
})

test('/import-all：拒绝 auto / local-jsonl（引导改用 /import <path>）', async () => {
  const env = makeCtx()
  registerTools(env.ctx, env.registryDir)
  registerImportCommand(env.ctx, env.registryDir)
  const cmd = env.getCommand('import-all')

  for (const bad of ['auto', 'local-jsonl', 'auto ' + join(tmpdir(), 'foo')]) {
    const out = await cmd.handler({ rawInput: bad })
    assert.equal(out.kind, 'error', bad)
    assert.ok(out.text.includes('/import <path>'), bad + ': ' + out.text)
  }
})

test('/import-all：支持引号含空格路径 + 透传取消信号 + 汇总被忽略条目', async () => {
  const env = makeCtx()
  registerTools(env.ctx, env.registryDir)
  registerImportCommand(env.ctx, env.registryDir)
  const cmd = env.getCommand('import-all')

  const spacedDir = join(mkdtempSync(join(tmpdir(), 'dsh-importall-space-')), 'my folder')
  mkdirSync(spacedDir, { recursive: true })
  const file = join(spacedDir, 'ign-sess.jsonl')
  writeFileSync(file, simpleClaudeJsonl('ign-sess'), 'utf8')

  // 已中止的 AbortSignal → 直接返回取消，不继续导入
  const ac = new globalThis.AbortController()
  ac.abort()
  const aborted = await cmd.handler({ rawInput: 'claude "' + spacedDir + '"', signal: ac.signal })
  assert.equal(aborted.kind, 'error')
  assert.ok(aborted.text.includes('取消'), aborted.text)
  assert.equal(env.sessions.size, 0)

  // 把该文件写入忽略表后执行 /import-all → 汇总「忽略 1」并提示 /import-ignore remove
  await rememberIgnore(env.registryDir, { key: file, reason: 'retracted', dshId: 'import-claude-ign', sourcePath: file })
  const out = await cmd.handler({ rawInput: 'claude "' + spacedDir + '"' })
  assert.equal(out.kind, 'success', out.text)
  assert.ok(out.text.includes('忽略 1'), out.text)
  assert.ok(out.text.includes('/import-ignore remove'), out.text)
  assert.equal(env.sessions.size, 0)
})

// ── /import-doctor ───────────────────────────────────────────────────

test('/import-doctor：命令注册（无 input）+ 导入后健康检查通过', async () => {
  const env = makeCtx()
  registerTools(env.ctx, env.registryDir)
  registerImportCommand(env.ctx, env.registryDir)
  const cmd = env.getCommand('import-doctor')
  assert.ok(cmd, 'import-doctor 命令应注册')
  assert.equal(cmd.input, undefined, '无参命令应省略 input')
  assert.ok(cmd.description.includes('健康'))

  // 未导入时 registry 为空：会报 issue，但命令仍可执行
  const empty = await cmd.handler({ rawInput: '' })
  assert.equal(empty.kind, 'error', empty.text)
  assert.ok(empty.text.includes('registry 为空'), empty.text)

  // 导入一个会话后：registry 有记录、会话存在、workspaceRegistry 可用 → 健康
  const file = join(mkdtempSync(join(tmpdir(), 'dsh-doctor-src-')), 'doctor-sess.jsonl')
  writeFileSync(file, simpleClaudeJsonl('doctor-sess'), 'utf8')
  const importCmd = env.getCommand('import')
  const imported = await importCmd.handler({ rawInput: 'claude ' + file })
  assert.equal(imported.kind, 'success', imported.text)

  const out = await cmd.handler({ rawInput: '' })
  assert.equal(out.kind, 'success', out.text)
  assert.ok(out.text.includes('会话 1 个'), out.text)
})

test('issue #41 /import-doctor：报告磁盘上既不在 registry 也不在宿主的残留导入会话目录', async () => {
  const env = makeCtx()
  registerTools(env.ctx, env.registryDir)
  registerImportCommand(env.ctx, env.registryDir)
  const cmd = env.getCommand('import-doctor')
  // 宿主读不出的旧格式/半成品导入会话目录：sessionPersistence.list() 不暴露、
  // registry 也无记录，但目录仍占用会话 id
  mkdirSync(join(dirname(env.registryDir), 'sessions', 'bucket-a', 'import-ghost-1'), { recursive: true })

  const out = await cmd.handler({ rawInput: '' })
  assert.equal(out.kind, 'error')
  assert.ok(out.text.includes('import-ghost-1'), out.text)
  assert.ok(out.text.includes('既不在 imports registry 也不在 sessionPersistence'), out.text)

  // 正常导入的会话（registry 有记录、宿主列出）不被误报为残留
  const file = join(mkdtempSync(join(tmpdir(), 'dsh-doctor-src-')), 'doctor-stray.jsonl')
  writeFileSync(file, simpleClaudeJsonl('doctor-stray'), 'utf8')
  const importCmd = env.getCommand('import')
  assert.equal((await importCmd.handler({ rawInput: 'claude ' + file })).kind, 'success')
  const after = await cmd.handler({ rawInput: '' })
  assert.ok(!after.text.includes('import-doctor-stray'), after.text)
})

// REQ-42 /import auto：任意本地文件（三级探测）——generic 文档与未知格式各走各的
test('REQ-42 /import auto：generic 文档直接导入（内容标记命中）', async () => {
  const { cmd, sessions } = setup()
  const file = join(mkdtempSync(join(tmpdir(), 'dsh-cmd-auto-')), 'long-tail.json')
  writeFileSync(file, JSON.stringify({
    interchange: 'dsh-chat-import',
    version: 1,
    meta: { id: 'auto-generic', createdAt: 1700000000000 },
    title: '长尾会话',
    provider: 'demo-tool',
    turns: [{ prompt: '问一句', steps: [{ content: [{ type: 'text', text: '答一句' }] }] }],
  }), 'utf8')

  const out = await cmd.handler({ rawInput: 'auto ' + file })
  assert.equal(out.kind, 'success', out.text)
  assert.ok(out.text.includes('已导入'), 'text: ' + out.text)
  assert.ok([...sessions.keys()].some((id) => id.includes('auto-generic')), [...sessions.keys()].join(','))
})

test('REQ-42 /import auto：未识别文件如实报跳过（不产出空壳会话）', async () => {
  const { cmd, sessions } = setup()
  const file = join(mkdtempSync(join(tmpdir(), 'dsh-cmd-junk-')), 'junk.jsonl')
  writeFileSync(file, '{"foo":1}\n{"bar":2}\n', 'utf8')

  const out = await cmd.handler({ rawInput: 'auto ' + file })
  assert.equal(out.kind, 'success', out.text)
  assert.ok(out.text.includes('跳过'), 'text: ' + out.text)
  assert.equal(sessions.size, 0)
})

test('REQ-42 /import local-jsonl 与 auto 同义（强制解析器留给工具面 parseFormat）', async () => {
  const { cmd } = setup()
  const file = join(mkdtempSync(join(tmpdir(), 'dsh-cmd-lj-')), 'cmd-sess.jsonl')
  writeFileSync(file, simpleClaudeJsonl('cmd-sess-lj'), 'utf8')

  const out = await cmd.handler({ rawInput: 'local-jsonl ' + file })
  assert.equal(out.kind, 'success', out.text)
  assert.ok(out.text.includes('已导入'), 'text: ' + out.text)
})
