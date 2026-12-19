import { test } from 'node:test'
import assert from 'node:assert/strict'
import { PassThrough } from 'node:stream'
import { INTERCHANGE_MARKER } from '../lib/convert/generic.mjs'
import {
  MCP_PROTOCOL_VERSION,
  MCP_TOOLS,
  createMcpDispatcher,
  startStdioMcpServer,
} from '../lib/mcp-server/server.mjs'

function makeFakeDeps() {
  const ir = {
    interchange: INTERCHANGE_MARKER,
    version: 1,
    meta: { id: 'sess-1', createdAt: 1700000000000, cwd: '/repo/demo' },
    title: 'Sample Session',
    provider: 'codex',
    model: 'gpt-5',
    turns: [
      { prompt: 'Turn 0', steps: [{ content: [{ type: 'text', text: 'Ans 0' }], toolCalls: [], toolResults: [] }] },
      { prompt: 'Turn 1', steps: [{ content: [{ type: 'text', text: 'Ans 1' }], toolCalls: [], toolResults: [] }] },
      { prompt: 'Turn 2', steps: [{ content: [{ type: 'text', text: 'Ans 2' }], toolCalls: [], toolResults: [] }] },
    ],
  }
  return {
    version: '0.26.10-test',
    async discoverLocalSessions(opts) {
      return {
        sessions: [{ format: opts.format || 'codex', sessionId: 'sess-1', title: 'Sample Session', sourcePath: '/tmp/s1.jsonl' }],
        total: 1,
        returned: 1,
        warnings: [],
      }
    },
    async readSessionAsIR(opts) {
      if (opts.path === '/missing') throw new Error('路径不存在: /missing')
      return {
        format: opts.format || 'codex',
        sourcePath: opts.path,
        ir,
        stats: { turns: ir.turns.length, messages: 3, toolCalls: 0, skipped: 0, skippedInjections: 0, droppedToolResults: 0, compactions: 0 },
      }
    },
    async createAgyHandoff(opts) {
      return {
        mode: 'handoff',
        targetAgent: 'antigravity',
        dryRun: Boolean(opts.dryRun),
        sourceFormat: opts.format || 'codex',
        sourcePath: opts.path,
        outDir: opts.outDir || '/repo/demo/.agent/handoffs',
        markdownPath: '/repo/demo/.agent/handoffs/sample.handoff.md',
        interchangePath: '/repo/demo/.agent/handoffs/sample.interchange.json',
        summary: { turns: 3, totalTurns: 3, toolCalls: 0 },
        degradations: [],
        launchCommand: 'agy -i ...',
      }
    },
  }
}

test('MCP_TOOLS exposes 4 bounded tools', () => {
  assert.deepEqual(
    MCP_TOOLS.map((t) => t.name),
    ['chat_import_scan', 'chat_import_read', 'chat_import_preview', 'chat_import_handoff'],
  )
})

test('createMcpDispatcher handles lifecycle, tools, read modes, and JSON-RPC error cases', async () => {
  const dispatch = createMcpDispatcher(makeFakeDeps())

  const init = await dispatch({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })
  assert.equal(init.result.protocolVersion, MCP_PROTOCOL_VERSION)
  assert.equal(init.result.serverInfo.version, '0.26.10-test')

  assert.equal(await dispatch({ jsonrpc: '2.0', method: 'notifications/initialized' }), null)
  assert.equal(await dispatch({ jsonrpc: '2.0', method: 'custom/no-id' }), null)
  assert.deepEqual((await dispatch({ jsonrpc: '2.0', id: 2, method: 'ping' })).result, {})

  const list = await dispatch({ jsonrpc: '2.0', id: 3, method: 'tools/list' })
  assert.equal(list.result.tools.length, 4)

  const scan = await dispatch({
    jsonrpc: '2.0',
    id: 4,
    method: 'tools/call',
    params: { name: 'chat_import_scan', arguments: { format: 'codex', limit: 10 } },
  })
  assert.equal(scan.result.isError, false)
  assert.equal(JSON.parse(scan.result.content[0].text).returned, 1)

  const readSummary = await dispatch({
    jsonrpc: '2.0',
    id: 5,
    method: 'tools/call',
    params: { name: 'chat_import_read', arguments: { path: '/tmp/s1.jsonl', mode: 'summary' } },
  })
  const summaryBody = JSON.parse(readSummary.result.content[0].text)
  assert.equal(summaryBody.summary.totalTurns, 3)
  assert.match(summaryBody.markdownPreview, /Sample Session/)

  const readTurns = await dispatch({
    jsonrpc: '2.0',
    id: 6,
    method: 'tools/call',
    params: { name: 'chat_import_read', arguments: { path: '/tmp/s1.jsonl', mode: 'turns', turnOffset: 1, turnLimit: 1 } },
  })
  const turnsBody = JSON.parse(readTurns.result.content[0].text)
  assert.equal(turnsBody.turns.length, 1)
  assert.equal(turnsBody.turns[0].prompt, 'Turn 1')

  const readFull = await dispatch({
    jsonrpc: '2.0',
    id: 7,
    method: 'tools/call',
    params: { name: 'chat_import_read', arguments: { path: '/tmp/s1.jsonl', mode: 'full' } },
  })
  assert.equal(JSON.parse(readFull.result.content[0].text).interchange.turns.length, 3)

  const preview = await dispatch({
    jsonrpc: '2.0',
    id: 8,
    method: 'tools/call',
    params: { name: 'chat_import_preview', arguments: { path: '/tmp/s1.jsonl', cwd: '/repo/demo' } },
  })
  assert.equal(JSON.parse(preview.result.content[0].text).dryRun, true)

  const handoff = await dispatch({
    jsonrpc: '2.0',
    id: 9,
    method: 'tools/call',
    params: { name: 'chat_import_handoff', arguments: { path: '/tmp/s1.jsonl', cwd: '/repo/demo', force: true } },
  })
  assert.equal(JSON.parse(handoff.result.content[0].text).dryRun, false)

  // Tool exception surfaces as isError: true rather than JSON-RPC crash
  const toolErr = await dispatch({
    jsonrpc: '2.0',
    id: 10,
    method: 'tools/call',
    params: { name: 'chat_import_read', arguments: { path: '/missing' } },
  })
  assert.equal(toolErr.result.isError, true)
  assert.match(toolErr.result.content[0].text, /路径不存在/)

  // Protocol errors
  assert.equal((await dispatch({ id: 11, method: 'ping' })).error.code, -32600)
  assert.equal((await dispatch({ jsonrpc: '2.0', id: 12, method: 'unknown/method' })).error.code, -32601)
  assert.equal((await dispatch({ jsonrpc: '2.0', id: 13, method: 'tools/call', params: {} })).error.code, -32602)
  assert.equal((await dispatch({ jsonrpc: '2.0', id: 14, method: 'tools/call', params: { name: 'no_such_tool' } })).error.code, -32602)
})

test('startStdioMcpServer processes newline-delimited JSON-RPC over streams and emits -32700 on bad JSON', async () => {
  const input = new PassThrough()
  const output = new PassThrough()
  const chunks = []
  output.on('data', (c) => chunks.push(c.toString('utf8')))

  const serverDone = startStdioMcpServer({ input, output, deps: makeFakeDeps() })
  input.write('\n')
  input.write('not valid json\n')
  input.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }) + '\n')
  input.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n')
  input.end()

  await serverDone
  const lines = chunks.join('').trim().split('\n').map((l) => JSON.parse(l))
  assert.equal(lines.length, 2)
  assert.equal(lines[0].error.code, -32700)
  assert.equal(lines[1].id, 1)
  assert.deepEqual(lines[1].result, {})
})
