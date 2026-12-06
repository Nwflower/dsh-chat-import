// test/ignore-command.test.mjs — /import-ignore 忽略表命令面单测
//
// 覆盖注册契约、list（含 hidden 原因文案）、add（按 dshId / 单会话路径 / 多会话子键 / 正反斜杠与引号）、
// remove（已撤回不在 imports.json 里的会话 id、归档会话 id、路径正反斜杠、工作区、all / clear）、
// 以及未知子命令报错。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { registerIgnoreCommand } from '../lib/ignore-command.mjs'
import { loadIgnores, rememberIgnore, rememberWorkspaceIgnore, sourceIgnoreKey } from '../lib/ignore.mjs'
import { rememberImport } from '../lib/imports.mjs'
import { makeCtx as makeHostCtx, makeRegistrar } from './_support/fake-host.mjs'

function setup() {
  const home = mkdtempSync(join(tmpdir(), 'dsh-ign-cmd-'))
  const registryDir = join(home, 'dsh-chat-import')
  mkdirSync(registryDir, { recursive: true })
  const commands = makeRegistrar()
  const host = makeHostCtx(null, { real: true, services: { commands } })
  registerIgnoreCommand(host.ctx, registryDir)
  const cmd = commands.find('import-ignore')
  assert.ok(cmd, 'import-ignore 命令应注册')
  return { registryDir, commands, cmd }
}

test('/import-ignore：注册契约（单命令、import- 前缀、简洁描述、非空 hint）', () => {
  const { commands, cmd } = setup()
  assert.deepEqual(commands.defs.map((c) => c.name), ['import-ignore'])
  assert.ok(cmd.description.length > 0 && cmd.description.length <= 80, cmd.description)
  assert.ok(cmd.input && typeof cmd.input.hint === 'string' && cmd.input.hint.trim().length > 0)
})

test('/import-ignore：空表与 list / ls，以及 hidden 原因中文标注', async () => {
  const { registryDir, cmd } = setup()
  for (const rawInput of ['', 'list', 'ls']) {
    const out = await cmd.handler({ rawInput })
    assert.equal(out.kind, 'success')
    assert.ok(out.text.includes('忽略表为空'), rawInput + ': ' + out.text)
  }

  const src = join(tmpdir(), 'hidden-demo', 'a.jsonl')
  await rememberIgnore(registryDir, { key: src, reason: 'hidden', sourcePath: src })
  const listed = await cmd.handler({ rawInput: '' })
  assert.equal(listed.kind, 'success')
  assert.ok(listed.text.includes('已隐藏'), listed.text)
  assert.ok(listed.text.includes('/import-ignore remove'), listed.text)
})

test('/import-ignore remove <sessionId>：已撤回不在 imports.json 中的会话也能正确解除', async () => {
  const { registryDir, cmd } = setup()
  // 模拟 retract/purge 后的真实状态：imports.json 无该会话，只有 ignores.json 记录了 dshId
  const src = join(tmpdir(), 'retracted-demo', 'chat.jsonl')
  await rememberIgnore(registryDir, {
    key: src,
    reason: 'retracted',
    dshId: 'import-claude-retracted-1',
    sourcePath: src,
  })

  const out = await cmd.handler({ rawInput: 'remove import-claude-retracted-1' })
  assert.equal(out.kind, 'success', out.text)
  assert.ok(out.text.includes('已解除忽略'), out.text)

  const after = await loadIgnores(registryDir)
  assert.equal(Object.keys(after.sources).length, 0)
})

test('/import-ignore add & remove：支持 sessionId、多会话子键、单会话路径、引号与斜杠归一', async () => {
  const { registryDir, cmd } = setup()
  const singlePath = join(tmpdir(), 'ign-add', 'my folder', 'single.jsonl')
  const dbPath = join(tmpdir(), 'ign-add', 'opencode.db')
  const scopedKey = sourceIgnoreKey(dbPath, 'sessions', 'oc-42')

  await rememberImport(registryDir, singlePath, { dshId: 'import-claude-single', turns: 1, events: 2 })
  await rememberImport(registryDir, dbPath, {
    kind: 'multi',
    sessions: {
      'oc-42': { dshId: 'import-opencode-42', turns: 1, events: 2 },
    },
  })

  // 按带引号、斜杠反转的单会话路径 add（应自动带上 dshId）
  const altSlash = singlePath.includes('\\') ? singlePath.replace(/\\/g, '/') : singlePath.replace(/\//g, '\\')
  const addSingle = await cmd.handler({ rawInput: 'add "' + altSlash + '"' })
  assert.equal(addSingle.kind, 'success', addSingle.text)
  let ignores = await loadIgnores(registryDir)
  assert.equal(ignores.sources[singlePath]?.dshId, 'import-claude-single')

  // 按多会话子键 add
  const addScoped = await cmd.handler({ rawInput: 'add ' + scopedKey })
  assert.equal(addScoped.kind, 'success', addScoped.text)
  ignores = await loadIgnores(registryDir)
  assert.equal(ignores.sources[scopedKey]?.dshId, 'import-opencode-42')

  // 未知路径 add 报错并提示面板隐藏入口
  const unknown = await cmd.handler({ rawInput: 'add ' + join(tmpdir(), 'not-imported.jsonl') })
  assert.equal(unknown.kind, 'error')
  assert.ok(unknown.text.includes('不是本插件导入'), unknown.text)

  // 用反转斜杠 + 引号 remove 单会话路径
  const rmPath = await cmd.handler({ rawInput: 'remove "' + altSlash + '"' })
  assert.equal(rmPath.kind, 'success', rmPath.text)
  ignores = await loadIgnores(registryDir)
  assert.equal(ignores.sources[singlePath], undefined)

  // 按 sessionId remove 仍在 imports.json 中的多会话条目
  const rmId = await cmd.handler({ rawInput: 'remove import-opencode-42' })
  assert.equal(rmId.kind, 'success', rmId.text)
  ignores = await loadIgnores(registryDir)
  assert.equal(ignores.sources[scopedKey], undefined)
})

test('/import-ignore remove <workspace> / all / clear 与未知子命令', async () => {
  const { registryDir, cmd } = setup()
  const wsPath = join(tmpdir(), 'ws-deleted-demo')
  const src = join(wsPath, 's1.jsonl')
  await rememberIgnore(registryDir, { key: src, reason: 'workspace-deleted', sourcePath: src })
  await rememberWorkspaceIgnore(registryDir, wsPath, [src])

  // 单独解除工作区
  const rmWs = await cmd.handler({ rawInput: 'remove ' + wsPath })
  assert.equal(rmWs.kind, 'success', rmWs.text)
  let ignores = await loadIgnores(registryDir)
  assert.equal(Object.keys(ignores.workspaces).length, 0)
  assert.equal(Object.keys(ignores.sources).length, 1)

  // clear 清空剩余记录
  const cleared = await cmd.handler({ rawInput: 'clear' })
  assert.equal(cleared.kind, 'success', cleared.text)
  ignores = await loadIgnores(registryDir)
  assert.equal(Object.keys(ignores.sources).length, 0)

  // 再次 remove all 报告本就为空
  const alreadyEmpty = await cmd.handler({ rawInput: 'remove all' })
  assert.equal(alreadyEmpty.kind, 'success', alreadyEmpty.text)
  assert.ok(alreadyEmpty.text.includes('本就为空'), alreadyEmpty.text)

  // 未找到目标与未知子命令报错
  const miss = await cmd.handler({ rawInput: 'remove nonexistent-id' })
  assert.equal(miss.kind, 'error')
  const badSub = await cmd.handler({ rawInput: 'foobar' })
  assert.equal(badSub.kind, 'error')
  assert.ok(badSub.text.includes('未知子命令'), badSub.text)
})
