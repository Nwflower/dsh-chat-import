// lib/command.mjs — /import、/import-all、/import-doctor 命令面
//
// 斜杠命令作为侧栏面板的轻量键盘入口与 CLI/headless 通道，全部采用 import* 前缀避免污染全局命令空间：
//   - /import [source] <path> [--force]   Web GUI 中裸执行由客户端 commandUi.decorate 直接打开侧栏面板；
//                                         带参执行走宿主导入管线（省略 source 自动探测，支持 --force 与引号路径）
//   - /import-all [source] [path] [--force] 扫描默认数据根或指定路径批量导入（复用 runChatImportAll，透传取消信号）
//   - /import-doctor                      只读健康检查（无 input，菜单点选/回车即刻执行）
//
// commands 是可选 host 服务（headless / CLI 会话可能不挂载），经 ctx.inject(['commands']) 延迟注册。

import { resolveImportBudget } from './budget.mjs'
import { CHAT_FORMAT_NAMES, IMPORT_SPECS, importDiscoveryItem } from './toolkit.mjs'
import { renderImportText } from './tools/import-render.mjs'
import { importFileTarget } from './file-import.mjs'
import { readImportPrefs } from './import-prefs.mjs'
import { runChatImportAll } from './chat-import-service.mjs'
import { runDoctor } from './doctor.mjs'

// 发现层支持的来源短名（不含 local-jsonl：local-jsonl 是任意文件兜底解析器，无发现层扫描器）
const DISCOVERY_FORMATS = CHAT_FORMAT_NAMES.filter((f) => f !== 'local-jsonl')

// 发现层来源名 → format（供 /import-all 使用）
const DISCOVERY_TOOL_FORMAT = Object.fromEntries([
  ...DISCOVERY_FORMATS.flatMap((f) => [[f, f], ['import_' + f.replace(/-/g, '_'), f]]),
  ['claude-code', 'claude'],
])

// /import 接受的全部来源名 → format（额外含 auto / local-jsonl）
const IMPORT_TOOL_FORMAT = {
  ...DISCOVERY_TOOL_FORMAT,
  'local-jsonl': 'local-jsonl',
  import_local_jsonl: 'local-jsonl',
  auto: 'local-jsonl',
}

const AUTO_ONLY_ALIASES = new Set(['auto', 'local-jsonl', 'import_local_jsonl'])

const IMPORT_USAGE = '用法：/import [source] <path> [--force]（省略 source 自动探测；在 Web GUI 中直接执行 /import 可打开侧栏面板）'
const ALL_USAGE = '用法：/import-all [source] [path] [--force]（留空 source 扫描全部已知来源）'

function stripQuotes(value) {
  const trimmed = String(value || '').trim()
  if (trimmed.length >= 2) {
    const first = trimmed[0]
    const last = trimmed[trimmed.length - 1]
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
      return trimmed.slice(1, -1).trim()
    }
  }
  return trimmed
}

function extractForce(raw) {
  const force = /(^|\s)--force(?=\s|$)/.test(raw)
  const rest = raw.replace(/(^|\s)--force(?=\s|$)/g, ' ').trim()
  return { force, rest }
}

async function pathExists(ctx, candidate) {
  if (!candidate || !ctx || !ctx.fs) return false
  try {
    const target = await ctx.fs.resolve(candidate)
    const info = await ctx.fs.stat(target)
    return Boolean(info)
  } catch {
    // 路径非法或无权限访问时按不存在处理，交给后续解析/报错路径统一说明
    return false
  }
}

function isPlainToken(token) {
  return /^[a-z][a-z0-9_-]*$/i.test(token)
}

function isAbortError(err, signal) {
  return Boolean((signal && signal.aborted) || (err && err.name === 'AbortError'))
}

/**
 * /import-all 的结果文案：计数（扫描/新增/续写/跳过/忽略/失败）+ 扫描失败的来源 + 逐条失败明细。
 * 纯函数（无副作用、不读盘），由测试直接覆盖。
 * @param {object} out runChatImportAll 的结果
 */
export function formatAllImport(out) {
  const bits = ['扫描 ' + out.scanned + ' 个会话']
  if (out.imported) bits.push('新增 ' + out.imported)
  if (out.appended) bits.push('续写 ' + out.appended)
  if (out.skipped) bits.push('跳过 ' + out.skipped)
  if (out.ignored) bits.push('忽略 ' + out.ignored)
  if (out.failed) bits.push('失败 ' + out.failed)
  const lines = ['/import-all 完成：' + bits.join('，')]
  for (const w of out.warnings || []) {
    lines.push('  ! ' + (w.format || '?') + ' 扫描失败（' + (w.target || '?') + '）：' + w.error)
  }
  for (const e of (out.errors || []).slice(0, 5)) lines.push('  - ' + e.sourcePath + '：' + e.error)
  if ((out.errors || []).length > 5) lines.push('  … 另有 ' + (out.errors.length - 5) + ' 条失败明细未列出')
  if (out.ignored) lines.push('解除忽略：/import-ignore remove <sessionId|sourcePath>（或带 --force 越权导入一次）')
  // 无会话可扫且没有任何计数时，返回 error 而不是读起来像「处理完了」
  const nothing = out.scanned === 0 && !out.imported && !out.appended && !out.skipped && !out.ignored && !out.failed
  return { kind: nothing ? 'error' : 'success', text: lines.join('\n') }
}

export function registerImportCommand(ctx, registryDir) {
  // commands 是可选 host 服务：headless / 无命令服务的 profile 下回调不执行，插件照常激活。
  ctx.inject(['commands'], (cmdCtx) => {
    cmdCtx.commands.register({
      name: 'import',
      description: '打开导入会话侧栏面板，或直接导入指定文件/目录。',
      input: { hint: '[source] <path> [--force]' },
      async handler(invocation) {
        const raw = String((invocation && invocation.rawInput) || '').trim()
        const { force, rest } = extractForce(raw)
        if (!rest) return { kind: 'error', text: IMPORT_USAGE }

        let format = 'local-jsonl'
        let path = ''
        const quotedWhole = (rest.startsWith('"') && rest.endsWith('"')) || (rest.startsWith("'") && rest.endsWith("'"))
        if (quotedWhole) {
          path = stripQuotes(rest)
        } else {
          const m = rest.match(/^(\S+)(?:\s+([\s\S]+))?$/)
          const first = m ? m[1] : rest
          const tail = m && m[2] ? m[2] : ''
          const lower = first.toLowerCase()
          const matchedFormat = IMPORT_TOOL_FORMAT[lower]
          if (matchedFormat && tail) {
            format = matchedFormat
            path = stripQuotes(tail)
          } else if (matchedFormat && !tail) {
            if (await pathExists(ctx, stripQuotes(rest))) {
              path = stripQuotes(rest)
            } else {
              return { kind: 'error', text: '缺少路径。' + IMPORT_USAGE }
            }
          } else if (tail && isPlainToken(first) && !(await pathExists(ctx, stripQuotes(rest)))) {
            return { kind: 'error', text: '未知来源: ' + first + '（省略 source 可自动探测本地文件，或传入已知来源短名如 claude / codex）' }
          } else {
            path = stripQuotes(rest)
          }
        }
        if (!path) return { kind: 'error', text: '缺少路径。' + IMPORT_USAGE }

        try {
          const budgetInfo = await resolveImportBudget(ctx, {})
          const clamped = budgetInfo.clampedFrom !== undefined ? { budgetClampedFrom: budgetInfo.clampedFrom } : {}
          // auto / local-jsonl（含省略 source）：任意本地文件、目录或 .dshbundle.json 便携包
          if (format === 'local-jsonl') {
            const out = await importFileTarget(ctx, {
              registryDir,
              path,
              force,
              budget: budgetInfo.budget,
              budgetSource: budgetInfo.source,
              ...clamped,
              importSystemPrompt: readImportPrefs(ctx).importSystemPrompt === true,
            })
            if (out.ok === false) return { kind: 'error', text: '导入失败：' + out.error }
            return { kind: 'success', text: renderImportText(out, IMPORT_SPECS.get(format)) }
          }
          const out = await importDiscoveryItem(ctx, format, path, [], {
            force,
            budget: budgetInfo.budget,
            budgetSource: budgetInfo.source,
            ...clamped,
          })
          return { kind: 'success', text: renderImportText(out, IMPORT_SPECS.get(format)) }
        } catch (err) {
          return { kind: 'error', text: '导入失败：' + String((err && err.message) || err) }
        }
      },
    })

    // /import-all：扫描默认数据根（或单来源 / 显式路径）并批量导入未导入/部分导入会话
    cmdCtx.commands.register({
      name: 'import-all',
      description: '扫描默认数据根或指定路径，批量导入未导入的外部会话。',
      input: { hint: '[source] [path] [--force]' },
      async handler(invocation) {
        const raw = String((invocation && invocation.rawInput) || '').trim()
        const { force, rest } = extractForce(raw)
        let format
        let path
        if (rest) {
          const quotedWhole = (rest.startsWith('"') && rest.endsWith('"')) || (rest.startsWith("'") && rest.endsWith("'"))
          if (quotedWhole) {
            path = stripQuotes(rest)
          } else {
            const m = rest.match(/^(\S+)(?:\s+([\s\S]+))?$/)
            const first = m ? m[1] : rest
            const tail = m && m[2] ? m[2] : ''
            const lower = first.toLowerCase()
            if (AUTO_ONLY_ALIASES.has(lower)) {
              return {
                kind: 'error',
                text: 'auto / local-jsonl 用于任意本地文件探测，请改用 /import <path>（/import-all 仅扫描已知来源，或留空扫描全部来源）',
              }
            }
            if (DISCOVERY_TOOL_FORMAT[lower]) {
              format = DISCOVERY_TOOL_FORMAT[lower]
              if (tail) path = stripQuotes(tail)
            } else {
              const candidate = stripQuotes(rest)
              const looksLikeTypo = isPlainToken(first)
                && DISCOVERY_FORMATS.some((n) => n.startsWith(lower) || lower.startsWith(n))
              if (looksLikeTypo && !(await pathExists(ctx, candidate))) {
                return { kind: 'error', text: '未知来源: ' + first + '（留空扫描全部已知来源，或传入已知来源短名如 claude / codex）' }
              }
              path = candidate
            }
          }
        }
        // force 会重导每一个已导入会话（另铸副本），不做「不限定范围的全量重导」
        if (force && !path) {
          return { kind: 'error', text: '--force 必须带 path 限定范围（避免把所有已导入会话都重导一份）。' + ALL_USAGE }
        }
        const signal = invocation && invocation.signal
        try {
          const out = await runChatImportAll(ctx, registryDir, { format, path, force }, signal)
          return formatAllImport(out)
        } catch (err) {
          if (isAbortError(err, signal)) return { kind: 'error', text: '批量导入已取消' }
          return { kind: 'error', text: '批量导入失败：' + String((err && err.message) || err) }
        }
      },
    })

    // /import-doctor：只读健康检查（无参数，省略 input 以便 Web GUI 菜单点选/回车直接执行）
    cmdCtx.commands.register({
      name: 'import-doctor',
      description: '只读检查导入记录、会话文件、工作区与 skills 的健康状态。',
      async handler() {
        try {
          const out = await runDoctor(ctx, registryDir)
          const bits = ['registry ' + out.totals.records + ' 条', '会话 ' + out.totals.sessions + ' 个', '缺失 ' + out.totals.missingSessions, 'skills ' + out.totals.skills]
          const shown = out.issues.slice(0, 8).map((i) => '  - ' + i)
          if (out.issues.length > 8) shown.push('  … 另有 ' + (out.issues.length - 8) + ' 个问题未列出')
          const text = '/import-doctor：' + (out.ok ? '健康' : '发现 ' + out.issues.length + ' 个问题') + '（' + bits.join('，') + '）'
            + (shown.length ? '\n' + shown.join('\n') : '')
          return { kind: out.ok ? 'success' : 'error', text }
        } catch (err) {
          return { kind: 'error', text: '/import-doctor 失败：' + String((err && err.message) || err) }
        }
      },
    })
  })
}
