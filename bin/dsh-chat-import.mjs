#!/usr/bin/env node
// bin/dsh-chat-import.mjs — 独立 CLI（无 DSH host 可用：跨智能体发现 / 读取 / 交接 / MCP / 安装）
//
// 子命令：
//   export-md <session log | session-dir> [--out file]   DSH 会话日志 → Markdown
//   doctor                                               离线体检：registry ↔ 磁盘会话目录对账
//   scan [--from <fmt>] [--path <p>] [--query <q>]       扫描本地多智能体会话
//   read <path> [--from <fmt>] [--session <id>]          读取并归一化任意来源会话
//   handoff <path> [--from <fmt>] [--cwd <dir>]          生成 AGY 交接包（.handoff.md + .interchange.json）
//   mcp                                                  启动 stdio MCP Server
//   install --target agy [--dry-run]                     安装 AGY 原生插件包
//   help                                                 打印帮助

import { randomUUID } from 'node:crypto'
import { mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { runOfflineDoctor } from '../lib/doctor.mjs'
import { serializeHandoffBundle } from '../lib/export/handoff-bundle.mjs'
import { resolveRegistryDir } from '../lib/imports.mjs'
import { sessionJsonlToMarkdown } from '../lib/markdown.mjs'
import { startStdioMcpServer } from '../lib/mcp-server/server.mjs'
import { createAgyHandoff } from '../lib/runtime/agy-handoff.mjs'
import { startAgySidecar } from '../lib/runtime/agy-sidecar.mjs'
import { importSessionToCodex } from '../lib/runtime/commit-codex.mjs'
import { installCodexPlugin } from '../lib/runtime/install-codex.mjs'
import { installAgyPlugin } from '../lib/runtime/install-agy.mjs'
import { discoverLocalSessions } from '../lib/runtime/node-host.mjs'
import { readSessionAsIR } from '../lib/runtime/session-reader.mjs'
import { decodeZstdText, dshSessionLogVersion } from '../lib/sources/dsh.mjs'

async function sessionLogIn(dir) {
  const logs = (await readdir(dir))
    .map((name) => ({ name, version: dshSessionLogVersion(name) }))
    .filter((e) => e.version !== undefined)
    .sort((a, b) => (b.version - a.version) || (Number(/\.zstd$/i.test(a.name)) - Number(/\.zstd$/i.test(b.name))))
  if (logs.length === 0) throw new Error('目录中没有找到会话日志（session[.vN].jsonl[.zstd]）：' + dir)
  return join(dir, logs[0].name)
}

async function readSessionText(path) {
  const file = (await stat(path)).isDirectory() ? await sessionLogIn(path) : path
  if (/\.zstd$/i.test(file)) return decodeZstdText(await readFile(file))
  return readFile(file, 'utf8')
}

function parseFlags(args, valueFlags = new Set()) {
  const flags = {}
  const positional = []
  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    if (a.startsWith('--')) {
      const eq = a.indexOf('=')
      if (eq >= 0) {
        flags[a.slice(2, eq)] = a.slice(eq + 1)
      } else {
        const key = a.slice(2)
        if (valueFlags.has(key)) {
          if (i + 1 >= args.length) throw new Error(`参数 --${key} 缺少值`)
          flags[key] = args[++i]
        } else {
          flags[key] = true
        }
      }
    } else {
      positional.push(a)
    }
  }
  return { flags, positional }
}

function positiveInt(val, name) {
  if (val === undefined) return undefined
  const n = Number(val)
  if (!Number.isInteger(n) || n <= 0) throw new Error(`参数 --${name} 必须是正整数`)
  return n
}

function nonNegativeInt(val, name) {
  if (val === undefined) return undefined
  const n = Number(val)
  if (!Number.isInteger(n) || n < 0) throw new Error(`参数 --${name} 必须是非负整数`)
  return n
}

async function cmdExportMd(args) {
  const { flags, positional } = parseFlags(args, new Set(['out']))
  const outPath = flags.out || null
  const source = positional[0]
  if (!source) throw new Error('用法：dsh-chat-import export-md <session log | session-dir> [--out file]')
  const md = sessionJsonlToMarkdown(await readSessionText(source))
  if (outPath) {
    await mkdir(dirname(outPath), { recursive: true })
    await writeFile(outPath, md, 'utf8')
    return `已写入 ${outPath}`
  }
  return md
}

async function cmdDoctor() {
  const out = await runOfflineDoctor(resolveRegistryDir())
  return `doctor: registry ${out.records} 条记录（导入会话 ${out.importedIds.length} 个），`
    + `sessions ${out.sessionDirs} 个会话（其中导入 ${out.importDirs.length} 个）`
    + (out.issues.length ? '\n' + out.issues.map((i) => '  - ' + i).join('\n') : '')
}

async function cmdScan(args) {
  const { flags } = parseFlags(args, new Set(['from', 'path', 'query', 'limit']))
  const limit = positiveInt(flags.limit, 'limit') ?? 30
  const res = await discoverLocalSessions({
    format: flags.from,
    path: flags.path,
    query: flags.query,
    limit,
  })
  if (flags.json) return JSON.stringify(res, null, 2)
  const lines = [`扫描到 ${res.total} 个会话（展示 ${res.returned} 个）：`]
  for (const s of res.sessions) {
    lines.push(`- [${s.format}] ${s.sessionId} | ${s.title || '(untitled)'} | ${s.cwd || '-'} | ${s.sourcePath}`)
  }
  if (res.warnings.length > 0) {
    lines.push(`警告（${res.warnings.length}）：` + res.warnings.map((w) => `${w.format}: ${w.error}`).join('；'))
  }
  return lines.join('\n')
}

async function cmdRead(args) {
  const { flags, positional } = parseFlags(args, new Set(['from', 'session', 'mode', 'offset', 'limit']))
  const target = positional[0]
  if (!target) throw new Error('用法：dsh-chat-import read <path> [--from <fmt>] [--session <id>] [--mode summary|turns|full]')
  const mode = flags.mode || 'summary'
  const res = await readSessionAsIR({
    format: flags.from,
    path: target,
    sessionId: flags.session,
    fullHistory: Boolean(flags['full-history']),
  })
  if (mode === 'full') {
    return JSON.stringify(res.ir, null, 2)
  }
  if (mode === 'turns') {
    const offset = nonNegativeInt(flags.offset, 'offset') ?? 0
    const limit = positiveInt(flags.limit, 'limit') ?? 10
    return JSON.stringify({
      format: res.format,
      sourcePath: res.sourcePath,
      totalTurns: res.ir.turns.length,
      offset,
      limit,
      turns: res.ir.turns.slice(offset, offset + limit),
    }, null, 2)
  }
  const bundle = serializeHandoffBundle(res.ir, { targetAgent: 'antigravity' })
  if (flags.json) {
    return JSON.stringify({ format: res.format, sourcePath: res.sourcePath, summary: bundle.summary, degradations: bundle.degradations }, null, 2)
  }
  return bundle.markdown
}

async function cmdHandoff(args, command) {
  const { flags, positional } = parseFlags(args, new Set(['to', 'codex-home', 'from', 'session', 'out-dir', 'cwd', 'max-turns']))
  const target = positional[0]
  if (command === 'migrate' && !flags.to) throw new Error('Expected --to codex|handoff|agy')
  if (!target) throw new Error('用法：dsh-chat-import handoff <path> [--from <fmt>] [--cwd <dir>] [--dry-run]')
  if (flags.to === 'codex') {
    const result = await importSessionToCodex({
      path: target, format: flags.from, sessionId: flags.session, cwd: flags.cwd,
      codexHome: flags['codex-home'], registerIndex: !flags['no-register-index'], dryRun: Boolean(flags['dry-run']),
    })
    return JSON.stringify(result, null, 2)
  }
  if (flags.to && !['handoff', 'agy'].includes(flags.to)) throw new Error('Expected --to codex|handoff|agy')
  const res = await createAgyHandoff({
    format: flags.from,
    path: target,
    sessionId: flags.session,
    outDir: flags['out-dir'],
    targetCwd: flags.cwd,
    maxTurns: positiveInt(flags['max-turns'], 'max-turns'),
    includeToolOutputs: !flags['no-tool-outputs'],
    dryRun: Boolean(flags['dry-run']),
    force: Boolean(flags.force),
  })
  if (flags.json) return JSON.stringify(res, null, 2)
  return [
    res.dryRun ? 'AGY 交接预览（dry-run，未写盘）：' : '已生成 AGY 交接包：',
    `- 来源：${res.sourceFormat} (${res.sourcePath})`,
    `- 交接文档：${res.markdownPath}`,
    `- Interchange JSON：${res.interchangePath}`,
    `- 轮次：${res.summary.turns}/${res.summary.totalTurns}，工具调用：${res.summary.toolCalls}`,
    `- 启动命令：${res.launchCommand}`,
  ].join('\n')
}

async function cmdInstall(args) {
  const { flags } = parseFlags(args, new Set(['target', 'plugin-dir', 'codex-home']))
  const target = flags.target || 'agy'
  if (target === 'codex') {
    return JSON.stringify(await installCodexPlugin({
      codexHome: flags['codex-home'], pluginDir: flags['plugin-dir'], useNpx: Boolean(flags.npx),
      dryRun: Boolean(flags['dry-run']), force: Boolean(flags.force),
    }), null, 2)
  }
  if (target !== 'agy' && target !== 'antigravity') {
    throw new Error(`当前仅支持 --target agy|codex（收到：${target}）`)
  }
  const res = await installAgyPlugin({
    pluginDir: flags['plugin-dir'],
    useNpx: Boolean(flags.npx),
    dryRun: Boolean(flags['dry-run']),
    force: Boolean(flags.force),
  })
  if (flags.json) return JSON.stringify(res, null, 2)
  return [
    res.dryRun ? 'AGY 插件安装预览（dry-run，未写盘）：' : '已安装 AGY 插件：',
    `- 插件目录：${res.pluginDir}`,
    `- 文件：\n${res.files.map((f) => '    ' + f).join('\n')}`,
    `- 校验命令：${res.nextStep}`,
  ].join('\n')
}

const HELP = `dsh-chat-import — standalone CLI & MCP server

用法：
  dsh-chat-import export-md <session log | session-dir> [--out file]
      DSH 会话日志（session[.vN].jsonl[.zstd]）导出为 Markdown
  dsh-chat-import doctor
      离线体检：registry 与磁盘会话目录对账
  dsh-chat-import scan [--from <fmt>] [--path <p>] [--query <q>] [--limit <n>] [--json]
      扫描本地受支持智能体的会话列表
  dsh-chat-import read <path> [--from <fmt>] [--session <id>] [--mode summary|turns|full] [--offset <n>] [--limit <n>] [--json]
      读取并归一化任意来源会话
  dsh-chat-import handoff <path> [--from <fmt>] [--session <id>] [--cwd <dir>] [--out-dir <dir>] [--max-turns <n>] [--dry-run] [--force] [--json]
      生成 AGY（Antigravity）交接包（.handoff.md + .interchange.json）
  dsh-chat-import ui --target codex [--codex-home <dir>]
      启动本机 Chat Import 批量导入面板
  dsh-chat-import mcp
      启动 stdio MCP Server（供 AGY / Codex / Grok / opencode / Claude 挂载）
  dsh-chat-import migrate --to codex|handoff|agy <path> [--from <fmt>] [--session <id>] [--cwd <dir>] [--codex-home <dir>] [--no-register-index] [--dry-run] [--json]
  dsh-chat-import install --target agy|codex [--codex-home <dir>] [--plugin-dir <dir>] [--npx] [--dry-run] [--force] [--json]
      安装 AGY 原生插件包（skills + rules + mcp_config.json）
  dsh-chat-import help
`

async function main() {
  const [cmd, ...args] = process.argv.slice(2)
  try {
    if (cmd === 'mcp') {
      await startStdioMcpServer()
      return
    }
    if (cmd === 'ui') {
      const { flags } = parseFlags(args, new Set(['target', 'codex-home']))
      const token = flags.target === 'codex' ? randomUUID() : undefined
      const onPlacement = flags['desktop-bridge'] && token
        ? batch => console.log('CHAT_IMPORT_PLACEMENT ' + JSON.stringify(batch))
        : undefined
      const server = await startAgySidecar({ target: flags.target, codexHome: flags['codex-home'], token, onPlacement })
      if (token) console.log('Chat Import http://127.0.0.1:' + server.address().port + '/#' + token)
      const shutdown = () => {
        server.close(() => process.exit(0))
      }
      process.on('SIGINT', shutdown)
      process.on('SIGTERM', shutdown)
      return
    }
    let output
    if (cmd === 'export-md') output = await cmdExportMd(args)
    else if (cmd === 'doctor') output = await cmdDoctor()
    else if (cmd === 'scan') output = await cmdScan(args)
    else if (cmd === 'read') output = await cmdRead(args)
    else if (cmd === 'handoff' || cmd === 'migrate') output = await cmdHandoff(args, cmd)
    else if (cmd === 'install') output = await cmdInstall(args)
    else output = HELP
    process.stdout.write(output.endsWith('\n') ? output : output + '\n')
  } catch (err) {
    process.stderr.write(String((err && err.message) || err) + '\n')
    process.exitCode = 1
  }
}

main()
