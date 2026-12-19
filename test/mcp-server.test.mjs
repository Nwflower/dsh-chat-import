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

test('MCP_TOOLS exposes 8 bounded tools', () => {
  assert.deepEqual(
    MCP_TOOLS.map((t) => t.name),
    ['chat_import_scan', 'chat_import_read', 'chat_import_preview', 'chat_import_handoff', 'chat_import_codex', 'chat_import_panel', 'chat_import_projects', 'chat_import_history'],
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
  assert.equal(list.result.tools.length, 8)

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

test('chat_import_codex forwards only declared arguments', async () => {
  const dispatch = createMcpDispatcher({ importSessionToCodex: async opts => opts })
  const args = { path: 'demo', format: 'claude', sessionId: 'a', cwd: '.', registerIndex: false, dryRun: true }
  const response = await dispatch({ jsonrpc: '2.0', id: 1, method: 'tools/call',
    params: { name: 'chat_import_codex', arguments: { ...args, codexHome: 'ignored' } } })
  assert.deepEqual(JSON.parse(response.result.content[0].text), args)
})

test('embedded Chat Import advertises a sandboxed resource and serves history', async () => {
  const dispatch = createMcpDispatcher({ listCodexImports: async () => [{ title: 'Synthetic' }] })
  const call = async (method, params) => dispatch({ jsonrpc: '2.0', id: 1, method, params })
  assert.ok((await call('initialize')).result.capabilities.resources)
  const panel = MCP_TOOLS.find(t => t.name === 'chat_import_panel')
  assert.equal(panel.title, '导入会话')
  assert.deepEqual(panel._meta['openai/ui'].entrypoints, [{ type: 'thread' }])
  const uri = panel._meta.ui.resourceUri
  assert.equal((await call('resources/list')).result.resources[0].uri, uri)
  assert.equal((await call('resources/read', { uri: 'file:///demo' })).error.code, -32002)
  const { text, mimeType } = (await call('resources/read', { uri })).result.contents[0]
  assert.equal(mimeType, 'text/html;profile=mcp-app')
  assert.match(text, /Codex 原生会话/)
  assert.doesNotMatch(text, /window.fetch|AGY 左侧会话/)
  assert.equal((await call('tools/call', { name: panel.name })).result.structuredContent.target, 'codex')
  const history = await call('tools/call', { name: 'chat_import_history' })
  assert.equal(JSON.parse(history.result.content[0].text).items[0].title, 'Synthetic')
})

test('MCP Apps requests one Desktop follow-up with only the selected project and imported IDs', async () => {
  const { runInNewContext } = await import('node:vm')
  const dispatch = createMcpDispatcher({ listDesktopProjects: async () => [{ id: 'dest', name: 'Demo' }] })
  const call = async (method, params) => (await dispatch({ jsonrpc: '2.0', id: 1, method, params })).result
  const projects = await call('tools/call', { name: 'chat_import_projects' })
  assert.equal(projects.structuredContent.projects[0].id, 'dest')
  const resource = (await call('resources/list')).resources[0]
  const html = (await call('resources/read', { uri: resource.uri })).contents[0].text
  const script = html.split('<script>')[1].split('</script>')[0]
  const messages = []
  let receive
  const parent = {
    postMessage(msg) {
      messages.push(msg)
      if (msg.id) receive({ source: parent, data: { jsonrpc: '2.0', id: msg.id, result: {} } })
    },
  }
  const batch = { projectId: 'dest', threadIds: ['one', 'two'] }
  const context = { window: { parent, addEventListener: (_, fn) => { receive = fn } },
    setTimeout, clearTimeout: globalThis.clearTimeout, batch }
  await runInNewContext(script.slice(0, script.indexOf('const URL_TOKEN')) + 'ready.then(() => requestPlacement(batch))', context)
  const requests = messages.filter(m => m.method === 'ui/message')
  assert.equal(requests.length, 1)
  assert.equal(requests[0].params.role, 'user')
  assert.ok(requests[0].params.content[0].text.endsWith(JSON.stringify(batch)))
})
