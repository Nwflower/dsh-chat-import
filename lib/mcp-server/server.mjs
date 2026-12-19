// lib/mcp-server/server.mjs — 零三方依赖 stdio MCP Server（JSON-RPC 2.0）
//
// 让 Codex / AGY / GROK Build / opencode / Claude Code 通过标准 MCP stdio 协议直接
// 扫描、分页读取与导出任意智能体的历史任务会话，无需启动 DSH 宿主。
// 严格遵守 stdio 协议纪律：stdout 只写 JSON-RPC 行；诊断日志只允许写 stderr。

import { readFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { serializeHandoffBundle } from '../export/handoff-bundle.mjs'
import { panelResource, readPanel } from './panel.mjs'
import { importSessionToCodex, listCodexImports, listDesktopProjects } from '../runtime/commit-codex.mjs'
import { createAgyHandoff } from '../runtime/agy-handoff.mjs'
import { discoverLocalSessions } from '../runtime/node-host.mjs'
import { readSessionAsIR } from '../runtime/session-reader.mjs'

const PKG_VERSION = (() => {
  try {
    const pkg = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'))
    return typeof pkg.version === 'string' ? pkg.version : '0.0.0'
  } catch {
    return '0.0.0'
  }
})()

export const MCP_PROTOCOL_VERSION = '2024-11-05'

export const MCP_TOOLS = Object.freeze([
  {
    name: 'chat_import_scan',
    description: 'Scan local sessions across installed coding agents (Codex, Antigravity, Grok Build, opencode, Claude Code, DSH, and more).',
    inputSchema: {
      type: 'object',
      properties: {
        format: { type: 'string', description: 'Optional source agent format filter (e.g. codex, antigravity, grokbuild, opencode, claude, dsh4).' },
        path: { type: 'string', description: 'Optional explicit root directory or file path to scan.' },
        query: { type: 'string', description: 'Optional case-insensitive substring filter on title, project, or path.' },
        limit: { type: 'integer', description: 'Maximum sessions to return (default 30).' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'chat_import_read',
    description: 'Read a session from any supported coding agent as normalized summary, paginated turns, or full Interchange v1 IR.',
    inputSchema: {
      type: 'object',
      required: ['path'],
      properties: {
        path: { type: 'string', description: 'Path to session file, session directory, or SQLite database.' },
        format: { type: 'string', description: 'Optional source format (auto-detected if omitted).' },
        sessionId: { type: 'string', description: 'Session ID for multi-session databases (opencode, chatgpt, zcode, etc.).' },
        target: { type: 'string', enum: ['codex', 'antigravity'] },
        mode: { type: 'string', enum: ['summary', 'turns', 'full'], description: 'Return mode: summary (default), turns (paginated), or full (complete Interchange v1 IR).' },
        turnOffset: { type: 'integer', description: '0-based turn offset when mode=turns (default 0).' },
        turnLimit: { type: 'integer', description: 'Max turns to return when mode=turns (default 10).' },
        fullHistory: { type: 'boolean', description: 'Include turns prior to source compaction boundaries.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'chat_import_preview',
    description: 'Dry-run preview of an AGY handoff bundle for an external agent session (zero disk writes).',
    inputSchema: {
      type: 'object',
      required: ['path'],
      properties: {
        path: { type: 'string', description: 'Source session path.' },
        format: { type: 'string', description: 'Optional source format (auto-detected if omitted).' },
        sessionId: { type: 'string', description: 'Session ID for multi-session databases.' },
        cwd: { type: 'string', description: 'Target workspace directory for handoff placement.' },
        maxTurns: { type: 'integer', description: 'Keep only the last N turns in the rendered markdown.' },
        includeToolOutputs: { type: 'boolean', description: 'Include bounded tool outputs in markdown (default true).' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'chat_import_handoff',
    description: 'Generate and write a structured AGY handoff bundle (.handoff.md + .interchange.json) from any coding agent session.',
    inputSchema: {
      type: 'object',
      required: ['path'],
      properties: {
        path: { type: 'string', description: 'Source session path.' },
        format: { type: 'string', description: 'Optional source format (auto-detected if omitted).' },
        sessionId: { type: 'string', description: 'Session ID for multi-session databases.' },
        cwd: { type: 'string', description: 'Target workspace directory (<cwd>/.agent/handoffs).' },
        outDir: { type: 'string', description: 'Explicit output directory override.' },
        maxTurns: { type: 'integer', description: 'Keep only the last N turns in the rendered markdown.' },
        includeToolOutputs: { type: 'boolean', description: 'Include bounded tool outputs in markdown (default true).' },
        force: { type: 'boolean', description: 'Overwrite existing handoff files with the same slug.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'chat_import_codex',
    description: 'Import local history into a new Codex thread. Use dryRun for preview.',
    inputSchema: {
      type: 'object', required: ['path'], additionalProperties: false,
      properties: {
        path: { type: 'string' }, format: { type: 'string' }, sessionId: { type: 'string' },
        cwd: { type: 'string' }, projectId: { type: 'string' }, registerIndex: { type: 'boolean' }, dryRun: { type: 'boolean' },
      },
    },
  },
  {
    name: 'chat_import_panel',
    title: '导入会话',
    description: 'Open the embedded Chat Import panel to select local sessions and batch import into Codex.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true },
    _meta: {
      ui: { resourceUri: panelResource.uri },
      'openai/ui': { entrypoints: [{ type: 'thread' }] },
      'openai/outputTemplate': panelResource.uri,
    },
  },
  {
    name: 'chat_import_projects',
    description: 'List local Codex Desktop destinations for the import panel.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'chat_import_history',
    description: 'List recent Codex imports for the panel.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true },
    _meta: { ui: { visibility: ['app'] } },
  },
])

function okResult(payload) {
  return {
    content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
    isError: false,
  }
}

function formatReadPayload(read, args) {
  const mode = args.mode || 'summary'
  const bundle = serializeHandoffBundle(read.ir, {
    targetAgent: args.target === 'codex' ? 'codex' : 'antigravity',
    includeToolOutputs: true,
    maxTurns: mode === 'summary' ? 3 : undefined,
  })
  if (mode === 'full') {
    return {
      format: read.format,
      sourcePath: read.sourcePath,
      stats: read.stats,
      summary: bundle.summary,
      degradations: bundle.degradations,
      interchange: read.ir,
    }
  }
  if (mode === 'turns') {
    const offset = Number.isInteger(args.turnOffset) && args.turnOffset >= 0 ? args.turnOffset : 0
    const limit = Number.isInteger(args.turnLimit) && args.turnLimit > 0 ? args.turnLimit : 10
    const slice = read.ir.turns.slice(offset, offset + limit)
    return {
      format: read.format,
      sourcePath: read.sourcePath,
      title: read.ir.title || '',
      meta: read.ir.meta,
      totalTurns: read.ir.turns.length,
      turnOffset: offset,
      turnLimit: limit,
      turns: slice,
      stats: read.stats,
    }
  }
  return {
    format: read.format,
    sourcePath: read.sourcePath,
    stats: read.stats,
    summary: bundle.summary,
    degradations: bundle.degradations,
    markdownPreview: bundle.markdown,
  }
}

function rpcResult(id, result) {
  return { jsonrpc: '2.0', id, result }
}

function rpcError(id, code, message) {
  return { jsonrpc: '2.0', id: id ?? null, error: { code, message } }
}

/**
 * 构建无 I/O 绑定的 MCP JSON-RPC 请求分发器，便于直接单测协议与工具调度。
 */
export function createMcpDispatcher(deps = {}) {
  const scan = deps.discoverLocalSessions || discoverLocalSessions
  const read = deps.readSessionAsIR || readSessionAsIR
  const handoff = deps.createAgyHandoff || createAgyHandoff
  const version = deps.version || PKG_VERSION

  async function callTool(name, rawArgs) {
    const args = rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs) ? rawArgs : {}
    if (name === 'chat_import_panel') {
      return { content: [{ type: 'text', text: 'Chat Import · 选择来源和会话，点击「导入所选」写入 Codex。' }],
        structuredContent: { target: 'codex' } }
    }
    if (name === 'chat_import_projects') {
      const projects = await (deps.listDesktopProjects || listDesktopProjects)()
      return { content: [], structuredContent: { projects } }
    }
    if (name === 'chat_import_history') {
      try {
        return okResult({ items: await (deps.listCodexImports || listCodexImports)() })
      } catch (err) {
        return okResult({ items: [], warning: err.message })
      }
    }
    if (name === 'chat_import_scan') {
      const limit = Number.isInteger(args.limit) && args.limit > 0 ? args.limit : 30
      const out = await scan({ format: args.format, path: args.path, query: args.query, limit })
      return okResult(out)
    }
    if (name === 'chat_import_read') {
      const res = await read({
        format: args.format,
        path: args.path,
        sessionId: args.sessionId,
        fullHistory: args.fullHistory === true,
      })
      return okResult(formatReadPayload(res, args))
    }
    if (name === 'chat_import_preview') {
      const res = await handoff({
        format: args.format,
        path: args.path,
        sessionId: args.sessionId,
        targetCwd: args.cwd,
        maxTurns: args.maxTurns,
        includeToolOutputs: args.includeToolOutputs !== false,
        dryRun: true,
      })
      return okResult(res)
    }
    if (name === 'chat_import_codex') {
      const { path, format, sessionId, cwd, projectId, registerIndex, dryRun } = args
      if (dryRun !== undefined && typeof dryRun !== 'boolean') throw new Error('Expected boolean dryRun')
      const migrate = deps.importSessionToCodex || importSessionToCodex
      return okResult(await migrate({ path, format, sessionId, cwd, projectId, registerIndex, dryRun }))
    }
    if (name === 'chat_import_handoff') {
      const res = await handoff({
        format: args.format,
        path: args.path,
        sessionId: args.sessionId,
        targetCwd: args.cwd,
        outDir: args.outDir,
        maxTurns: args.maxTurns,
        includeToolOutputs: args.includeToolOutputs !== false,
        force: args.force === true,
        dryRun: false,
      })
      return okResult(res)
    }
    return null
  }

  return async function dispatch(msg) {
    if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
      return rpcError(msg && msg.id, -32600, 'Invalid JSON-RPC 2.0 Request')
    }
    const hasId = Object.hasOwn(msg, 'id')
    if (msg.method === 'notifications/initialized' || msg.method === 'notifications/cancelled') {
      return null
    }
    if (!hasId) {
      return null
    }
    const id = msg.id
    if (msg.method === 'initialize') {
      return rpcResult(id, {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: { tools: {}, resources: {} },
        serverInfo: { name: 'dsh-chat-import', version },
      })
    }
    if (msg.method === 'ping') {
      return rpcResult(id, {})
    }
    if (msg.method === 'resources/list') return rpcResult(id, { resources: [panelResource] })
    if (msg.method === 'resources/templates/list') return rpcResult(id, { resourceTemplates: [] })
    if (msg.method === 'resources/read') {
      if (msg.params?.uri !== panelResource.uri) return rpcError(id, -32002, 'Unknown resource')
      return rpcResult(id, { contents: [readPanel()] })
    }
    if (msg.method === 'tools/list') {
      return rpcResult(id, { tools: MCP_TOOLS })
    }
    if (msg.method === 'tools/call') {
      const params = msg.params && typeof msg.params === 'object' ? msg.params : {}
      const toolName = params.name
      if (typeof toolName !== 'string' || !toolName) {
        return rpcError(id, -32602, 'tools/call requires params.name')
      }
      if (!MCP_TOOLS.some((t) => t.name === toolName)) {
        return rpcError(id, -32602, 'Unknown tool: ' + toolName)
      }
      try {
        const result = await callTool(toolName, params.arguments)
        return rpcResult(id, result)
      } catch (err) {
        return rpcResult(id, {
          content: [{ type: 'text', text: String((err && err.message) || err) }],
          isError: true,
        })
      }
    }
    return rpcError(id, -32601, 'Method not found: ' + msg.method)
  }
}

/**
 * 在给定输入输出流上启动 newline-delimited JSON-RPC stdio MCP 服务。
 */
export function startStdioMcpServer({ input = process.stdin, output = process.stdout, deps = {} } = {}) {
  const dispatch = createMcpDispatcher(deps)
  const rl = createInterface({ input, crlfDelay: Infinity })
  let chain = Promise.resolve()

  const writeLine = (obj) => {
    if (obj) output.write(JSON.stringify(obj) + '\n')
  }

  rl.on('line', (line) => {
    const trimmed = line.trim()
    if (!trimmed) return
    chain = chain.then(async () => {
      let msg
      try {
        msg = JSON.parse(trimmed)
      } catch {
        writeLine(rpcError(null, -32700, 'Parse error'))
        return
      }
      const res = await dispatch(msg)
      writeLine(res)
    })
  })

  return new Promise((resolve) => {
    rl.on('close', () => {
      chain.then(resolve)
    })
  })
}
