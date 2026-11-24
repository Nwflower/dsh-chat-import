// lib/ignore-command.mjs — 忽略表命令面：/import-ignore（查看 / 新增 / 解除）。
//
// 忽略由 ignore-watch 自动登记（归档 / 删工作区）、retract/purge 自动登记（撤回 / 删除）
// 以及侧栏面板隐藏登记（hidden）；命令面负责查看与手动增删。commands 是可选 host 服务，
// 无命令服务的 profile 下回调不执行，插件照常激活（与其他命令模块同一模式）。
import { findSourceEntryByDshId, loadImports, registryEntries } from './imports.mjs'
import {
  findWorkspaceIgnore, forgetIgnore, forgetWorkspaceIgnore,
  listIgnores, loadIgnores, rememberIgnore, sourceIgnoreKey,
} from './ignore.mjs'

const REASON_LABEL = {
  archived: '已归档',
  retracted: '已删除/撤回',
  'workspace-deleted': '工作区已删',
  hidden: '已隐藏',
}

const USAGE = '用法：/import-ignore [list | add <sessionId|sourcePath> | remove <sessionId|sourcePath|all>]'

function stripQuotes(token) {
  const s = String(token || '').trim()
  if (s.length >= 2 && ((s[0] === '"' && s[s.length - 1] === '"') || (s[0] === "'" && s[s.length - 1] === "'"))) {
    return s.slice(1, -1).trim()
  }
  return s
}

function pathVariants(token) {
  return new Set([token, token.replace(/\\/g, '/'), token.replace(/\//g, '\\')])
}

function describe(entry) {
  const reason = REASON_LABEL[entry.reason] || entry.reason || '未知'
  if (entry.kind === 'workspace') return '工作区 ' + entry.key + '（' + reason + '，恢复条件：新会话或取消归档）'
  return entry.key + '（' + reason + (entry.dshId ? '，会话 ' + entry.dshId : '') + '）'
}

async function handleList(registryDir) {
  const ignores = await loadIgnores(registryDir)
  const items = listIgnores(ignores)
  if (items.length === 0) return { kind: 'success', text: '忽略表为空：没有会被跳过的导入源。' }
  return {
    kind: 'success',
    text: '已忽略 ' + items.length + ' 条：\n- ' + items.map(describe).join('\n- ') +
      '\n\n解除：/import-ignore remove <sessionId|sourcePath|all>',
  }
}

async function handleRemove(registryDir, rawTarget) {
  const target = stripQuotes(rawTarget)
  if (!target) return { kind: 'error', text: '用法：/import-ignore remove <sessionId|sourcePath|all>' }
  const ignores = await loadIgnores(registryDir)
  if (target.toLowerCase() === 'all') {
    const sourceKeys = Object.keys(ignores.sources)
    const workspaceKeys = Object.keys(ignores.workspaces)
    const total = sourceKeys.length + workspaceKeys.length
    if (total === 0) return { kind: 'success', text: '忽略表本就为空。' }
    for (const key of sourceKeys) await forgetIgnore(registryDir, key)
    for (const cwd of workspaceKeys) await forgetWorkspaceIgnore(registryDir, cwd)
    return { kind: 'success', text: '已清空忽略表（移除 ' + total + ' 条）。' }
  }

  const matchedKeys = new Set()
  const variants = pathVariants(target)
  for (const [key, entry] of Object.entries(ignores.sources)) {
    if (variants.has(key)) matchedKeys.add(key)
    else if (entry && entry.dshId === target) matchedKeys.add(key)
  }

  // 会话仍在 imports.json 里（如归档/手动忽略）：补充反查对应的 sourceIgnoreKey
  const registry = await loadImports(registryDir)
  const byId = findSourceEntryByDshId(registry.imports, target)
  if (byId) {
    const scoped = sourceIgnoreKey(byId.sourcePath, byId.subTable, byId.subKey)
    for (const v of pathVariants(scoped)) {
      if (Object.prototype.hasOwnProperty.call(ignores.sources, v)) matchedKeys.add(v)
    }
    for (const v of pathVariants(byId.sourcePath)) {
      if (Object.prototype.hasOwnProperty.call(ignores.sources, v)) matchedKeys.add(v)
    }
  }

  let removed = 0
  for (const key of matchedKeys) {
    await forgetIgnore(registryDir, key)
    removed++
  }
  if (findWorkspaceIgnore(ignores, target)) {
    await forgetWorkspaceIgnore(registryDir, target)
    removed++
  }
  if (removed === 0) {
    return { kind: 'error', text: '忽略表中未找到匹配记录：' + target }
  }
  return { kind: 'success', text: '已解除忽略（' + removed + ' 条）：' + target }
}

async function handleAdd(registryDir, rawTarget) {
  const target = stripQuotes(rawTarget)
  if (!target) return { kind: 'error', text: '用法：/import-ignore add <sessionId|sourcePath>' }
  const registry = await loadImports(registryDir)
  const entries = registryEntries(registry.imports)

  const byId = entries.find((e) => e.dshId === target)
  if (byId) {
    await rememberIgnore(registryDir, {
      key: sourceIgnoreKey(byId.sourcePath, byId.subTable, byId.subKey),
      reason: 'retracted',
      dshId: target,
      ...(byId.subTable ? { subTable: byId.subTable } : {}),
      ...(byId.subKey ? { subKey: byId.subKey } : {}),
      sourcePath: byId.sourcePath,
    })
    return { kind: 'success', text: '已忽略：' + target }
  }

  const variants = pathVariants(target)
  // 先匹配多会话精确键（sourcePath#subTable:subKey）
  const byScoped = entries.find((e) => e.subKey && variants.has(sourceIgnoreKey(e.sourcePath, e.subTable, e.subKey)))
  if (byScoped) {
    await rememberIgnore(registryDir, {
      key: sourceIgnoreKey(byScoped.sourcePath, byScoped.subTable, byScoped.subKey),
      reason: 'retracted',
      ...(byScoped.dshId ? { dshId: byScoped.dshId } : {}),
      ...(byScoped.subTable ? { subTable: byScoped.subTable } : {}),
      ...(byScoped.subKey ? { subKey: byScoped.subKey } : {}),
      sourcePath: byScoped.sourcePath,
    })
    return { kind: 'success', text: '已忽略：' + target }
  }

  // 再匹配导入源路径（兼容正反斜杠）
  const matchedPath = Object.keys(registry.imports).find((k) => variants.has(k))
  if (matchedPath) {
    const pathEntries = entries.filter((e) => e.sourcePath === matchedPath && !e.copy && !e.subKey)
    const dshId = pathEntries.length === 1 ? pathEntries[0].dshId : undefined
    await rememberIgnore(registryDir, {
      key: matchedPath,
      reason: 'retracted',
      ...(dshId ? { dshId } : {}),
      sourcePath: matchedPath,
    })
    return { kind: 'success', text: '已忽略：' + matchedPath }
  }

  return {
    kind: 'error',
    text: '不是本插件导入的源或会话：' + target + '（若要隐藏未导入的会话，可在侧边栏导入面板中隐藏）',
  }
}

export function registerIgnoreCommand(ctx, registryDir) {
  ctx.inject(['commands'], (cmdCtx) => {
    cmdCtx.commands.register({
      name: 'import-ignore',
      description: '查看、新增或解除忽略的导入源（list / add / remove）。',
      input: { hint: '[list | add <id|path> | remove <id|path|all>]' },
      async handler(invocation) {
        const raw = String(invocation.rawInput || '').trim()
        try {
          if (!raw) return await handleList(registryDir)
          const m = raw.match(/^(\S+)(?:\s+([\s\S]*))?$/)
          const sub = m[1].toLowerCase()
          const rest = (m[2] || '').trim()
          if (sub === 'list' || sub === 'ls') return await handleList(registryDir)
          if (sub === 'clear' && !rest) return await handleRemove(registryDir, 'all')
          if (sub === 'remove' || sub === 'rm' || sub === 'del' || sub === 'delete' || sub === 'unignore') {
            return await handleRemove(registryDir, rest)
          }
          if (sub === 'add') return await handleAdd(registryDir, rest)
          return { kind: 'error', text: '未知子命令：' + m[1] + '。' + USAGE }
        } catch (err) {
          return { kind: 'error', text: '操作忽略表失败：' + String((err && err.message) || err) }
        }
      },
    })
  })
}
