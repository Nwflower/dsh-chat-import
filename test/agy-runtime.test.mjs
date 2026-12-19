import { URLSearchParams } from 'node:url'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer, request as httpRequest } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { zstdCompressSync } from 'node:zlib'
import {
  makeNodeDiscoveryHost,
  discoverLocalSessions,
} from '../lib/runtime/node-host.mjs'
import { readSessionAsIR } from '../lib/runtime/session-reader.mjs'
import {
  buildImportedConversationPrompt,
  createAgyConversation,
  listAgyProjects,
  matchAgyProject,
} from '../lib/runtime/agy-conversations.mjs'
import { createAgyHandoff } from '../lib/runtime/agy-handoff.mjs'
import { startAgySidecar } from '../lib/runtime/agy-sidecar.mjs'
import { installAgyPlugin, renderAgyMcpConfig } from '../lib/runtime/install-agy.mjs'

function makeCodexRollout(id = 'codex-uuid-1', cwd = '/repo/demo') {
  return [
    JSON.stringify({
      timestamp: '2026-01-02T00:00:00.000Z',
      type: 'session_meta',
      payload: { id, cwd, timestamp: '2026-01-02T00:00:00.000Z', model_provider: 'openai' },
    }),
    JSON.stringify({
      timestamp: '2026-01-02T00:00:01.000Z',
      type: 'response_item',
      payload: {
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text: 'Inspect README and summarize' }],
      },
    }),
    JSON.stringify({
      timestamp: '2026-01-02T00:00:02.000Z',
      type: 'response_item',
      payload: {
        type: 'function_call',
        name: 'read_file',
        arguments: JSON.stringify({ path: 'README.md' }),
        call_id: 'call_1',
      },
    }),
    JSON.stringify({
      timestamp: '2026-01-02T00:00:03.000Z',
      type: 'response_item',
      payload: {
        type: 'function_call_output',
        call_id: 'call_1',
        output: '# Demo Project',
      },
    }),
    JSON.stringify({
      timestamp: '2026-01-02T00:00:04.000Z',
      type: 'response_item',
      payload: {
        type: 'message',
        role: 'assistant',
        content: [{ type: 'output_text', text: 'README reviewed.' }],
      },
    }),
  ].join('\n')
}

test('makeNodeDiscoveryHost covers stat, readHead, readTail, readBytes, readLines, readText, readDir, and readSessions', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-node-host-'))
  const txtPath = join(dir, 'sample.txt')
  const zstPath = join(dir, 'sample.jsonl.zst')
  writeFileSync(txtPath, 'line-1\nline-2\n你好世界\n')
  writeFileSync(zstPath, zstdCompressSync(Buffer.from('{"hello":"world"}\n')))

  // Synthetic opencode V2 sqlite DB for readSessions
  const dbPath = join(dir, 'opencode.db')
  const db = new DatabaseSync(dbPath)
  db.exec(`
    CREATE TABLE project (id TEXT PRIMARY KEY, worktree TEXT NOT NULL, name TEXT, time_created INTEGER, time_updated INTEGER);
    CREATE TABLE session (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, title TEXT, directory TEXT, time_created INTEGER, time_updated INTEGER);
    CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, time_created INTEGER, data TEXT NOT NULL);
    CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT NOT NULL, session_id TEXT NOT NULL, time_created INTEGER, data TEXT NOT NULL);
    INSERT INTO project (id, worktree, name, time_created, time_updated) VALUES ('p1', '/tmp/p1', 'p1', 1000, 2000);
    INSERT INTO session (id, project_id, title, directory, time_created, time_updated) VALUES ('ses_1', 'p1', 'OC Task', '/tmp/p1', 1000, 2000);
    INSERT INTO message (id, session_id, time_created, data) VALUES ('m1', 'ses_1', 1001, '{"role":"user"}');
    INSERT INTO part (id, message_id, session_id, time_created, data) VALUES ('pt1', 'm1', 'ses_1', 1001, '{"type":"text","text":"Hi OC"}');
  `)
  db.close()

  const host = makeNodeDiscoveryHost({ home: dir, env: {} })
  assert.equal((await host.stat(txtPath)).type, 'file')
  assert.equal((await host.stat(dir)).type, 'directory')
  assert.equal(await host.stat(join(dir, 'missing')), null)

  assert.match(await host.readHead(txtPath, 16), /^line-1/)
  assert.match(await host.readHead(zstPath, 128), /"hello":"world"/)
  assert.equal(await host.readHead(join(dir, 'missing')), null)

  assert.match(await host.readTail(txtPath, 8), /世界/)
  assert.equal(await host.readTail(zstPath, 64), null)
  assert.equal(await host.readTail(join(dir, 'missing')), null)

  assert.ok((await host.readBytes(txtPath, 1024)) instanceof Buffer)
  assert.equal(await host.readBytes(txtPath, 2), null)
  assert.equal(await host.readBytes(join(dir, 'missing')), null)

  const lines = []
  for await (const line of host.readLines(txtPath)) lines.push(line)
  assert.deepEqual(lines, ['line-1', 'line-2', '你好世界'])

  assert.equal(await host.readText(txtPath), 'line-1\nline-2\n你好世界\n')
  assert.equal(await host.readText(zstPath), '{"hello":"world"}\n')
  assert.equal(await host.readText(join(dir, 'missing')), null)

  const entries = await host.readDir(dir)
  assert.ok(entries.some((e) => e.name === 'sample.txt' && e.type === 'file'))
  assert.equal(await host.readDir(join(dir, 'missing-dir')), null)

  const summaries = await host.readSessions('opencode', dbPath)
  assert.ok(Array.isArray(summaries) && summaries.length === 1)
  assert.equal(summaries[0].title, 'OC Task')
  for (const kind of ['opencode', 'teleagent', 'mimocode', 'kilocode']) {
    const res = await host.readSessions(kind, dbPath)
    assert.ok(Array.isArray(res), kind)
  }
  await assert.rejects(() => host.readSessions('trae-cn', txtPath), { code: 'TRAE_CN_NO_KEY' })
  const traeDb = join(dir, 'state.vscdb')
  const tdb = new DatabaseSync(traeDb)
  tdb.exec('CREATE TABLE ItemTable (key TEXT PRIMARY KEY, value TEXT);')
  tdb.close()
  await assert.rejects(() => host.readSessions('trae', traeDb), { code: 'TRAE_NO_SESSIONS' })
  for (const kind of ['opencowork', 'hermes', 'cline', 'goose', 'zed', 'crush', 'doubao']) {
    const res = await host.readSessions(kind, join(dir, 'missing-' + kind + '.db'))
    assert.ok(res === null || Array.isArray(res), kind)
  }
  const hermesDb = join(dir, 'hermes.db')
  const hdb = new DatabaseSync(hermesDb)
  hdb.exec(`
    CREATE TABLE sessions (id TEXT PRIMARY KEY, title TEXT, cwd TEXT, started_at TEXT, ended_at TEXT);
    CREATE TABLE messages (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, created_at TEXT, content TEXT);
    INSERT INTO sessions VALUES ('h1', 'H Task', '/tmp/h', '2026-01-01T00:00:00Z', '2026-01-01T00:01:00Z');
  `)
  hdb.close()
  const hermesRows = await host.readSessions('hermes', hermesDb)
  assert.equal(hermesRows.length, 1)
  assert.equal(hermesRows[0].title, 'H Task')
  assert.equal(await host.readSessions('unknown-db-kind', dbPath), null)
  assert.deepEqual(await host.listWorkspaces(), [])
})

test('discoverLocalSessions filters ANTIGRAVITY_HOME and panel imports a selected session into Codex', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dsh-agy-discover-'))
  const agyHome = join(home, 'custom-agy-home')
  const convId = '11111111-1111-4111-8111-111111111111'
  const convDir = join(agyHome, 'conversations')
  const logDir = join(agyHome, 'brain', convId, '.system_generated', 'logs')
  const annDir = join(agyHome, 'annotations')
  mkdirSync(convDir, { recursive: true })
  mkdirSync(logDir, { recursive: true })
  mkdirSync(annDir, { recursive: true })
  writeFileSync(join(convDir, `${convId}.pb`), 'stub')
  writeFileSync(join(annDir, `${convId}.pbtxt`), 'title: "Custom AGY Alpha Task"\n')
  writeFileSync(
    join(logDir, 'transcript.jsonl'),
    [
      JSON.stringify({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: '2026-01-01T00:00:00Z', content: 'Run check' }),
      JSON.stringify({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-01-01T00:00:01Z', content: 'Done check' }),
    ].join('\n'),
  )

  const codexDir = join(home, '.codex', 'sessions', '2026', '01', '02')
  mkdirSync(codexDir, { recursive: true })
  writeFileSync(join(codexDir, 'rollout-2026-01-02T00-00-00-demo.jsonl'), makeCodexRollout())

  const all = await discoverLocalSessions({
    home,
    env: { ANTIGRAVITY_HOME: agyHome },
  })
  assert.ok(all.sessions.some((s) => s.format === 'antigravity'))
  assert.ok(all.sessions.some((s) => s.format === 'codex'))

  const filtered = await discoverLocalSessions({
    home,
    env: { ANTIGRAVITY_HOME: agyHome },
    format: 'antigravity',
    query: 'Alpha',
    limit: 1,
  })
  assert.equal(filtered.returned, 1)
  assert.equal(filtered.sessions[0].format, 'antigravity')
  const options = { home, env: { ANTIGRAVITY_HOME: agyHome }, target: 'codex', port: 0, token: 'panel-test' }
  const db = new DatabaseSync(join(home, '.codex', 'state_5.sqlite'))
  db.exec('CREATE TABLE threads(id TEXT PRIMARY KEY, title TEXT, rollout_path TEXT, originator TEXT, archived INTEGER, updated_at INTEGER)')
  db.close()
  const server = await startAgySidecar(options)
  const headers = { 'x-sidecar-token': options.token }
  try {
    const { port } = server.address()
    const html = await httpCall(port, '/')
    assert.match(html.text, /value="codex" selected>Codex 原生会话/)
    assert.equal((await httpCall(port, '/api/scan')).status, 401)
    const scan = await httpCall(port, '/api/scan?format=antigravity&query=Alpha', { headers })
    const [entry] = JSON.parse(scan.text).sessions
    const body = { path: entry.sourcePath, sessionId: entry.sessionId, format: entry.format, cwd: home }
    const preview = await httpCall(port, '/api/read?' + new URLSearchParams({ ...body, target: 'codex' }), { headers })
    assert.match(preview.text, /Run check/)
    const result = await httpCall(port, '/api/codex', { method: 'POST', headers, body })
    assert.equal(result.status, 200, result.text)
    const out = JSON.parse(result.text)
    assert.deepEqual(out.warnings, [])
    assert.match(readFileSync(out.rolloutPath, 'utf8'), /Done check/)
    const history = await httpCall(port, '/api/history', { headers })
    assert.equal(JSON.parse(history.text).items[0].resumeCommand, out.resumeCommand)
  } finally {
    await new Promise(resolve => server.close(resolve))
  }
  const restarted = await startAgySidecar(options)
  try {
    const history = await httpCall(restarted.address().port, '/api/history', { headers })
    assert.equal(JSON.parse(history.text).items[0].projectName, 'Codex')
  } finally {
    await new Promise(resolve => restarted.close(resolve))
  }
})

test('readSessionAsIR reads Codex (.jsonl & .jsonl.zst), Claude, Grok Build, Antigravity, opencode V2 DB, DSH v4, and generic IR', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-reader-'))

  // 1. Codex .jsonl & .jsonl.zst
  const codexDir = join(dir, 'codex', 'sessions', '2026', '01', '02')
  mkdirSync(codexDir, { recursive: true })
  const codexPath = join(codexDir, 'rollout-2026-01-02-abc.jsonl')
  const codexZstPath = join(codexDir, 'rollout-2026-01-02-abc.jsonl.zst')
  const codexRaw = makeCodexRollout()
  writeFileSync(codexPath, codexRaw)
  writeFileSync(codexZstPath, zstdCompressSync(Buffer.from(codexRaw)))

  const codexRes = await readSessionAsIR({ path: codexPath, format: 'codex' })
  assert.equal(codexRes.format, 'codex')
  assert.equal(codexRes.ir.turns.length, 1)
  const codexZstRes = await readSessionAsIR({ path: codexZstPath, format: 'codex' })
  assert.equal(codexZstRes.ir.turns.length, 1)

  // 2. Claude .jsonl (filename stem must match sessionId)
  const claudePath = join(dir, 'cl-1.jsonl')
  writeFileSync(claudePath, [
    JSON.stringify({
      type: 'user',
      uuid: 'u1',
      parentUuid: null,
      timestamp: '2026-01-01T00:00:00Z',
      cwd: '/repo/demo',
      sessionId: 'cl-1',
      message: { role: 'user', content: 'Hello Claude' },
    }),
    JSON.stringify({
      type: 'assistant',
      uuid: 'a1',
      parentUuid: 'u1',
      timestamp: '2026-01-01T00:00:01Z',
      sessionId: 'cl-1',
      message: { role: 'assistant', model: 'claude-sonnet', content: [{ type: 'text', text: 'Hi from Claude' }] },
    }),
  ].join('\n'))
  const claudeRes = await readSessionAsIR({ path: claudePath, format: 'claude' })
  assert.equal(claudeRes.format, 'claude')
  assert.equal(claudeRes.ir.turns[0].prompt, 'Hello Claude')

  // 3. Grok Build dir
  const grokDir = join(dir, 'grok-sess-1')
  mkdirSync(grokDir, { recursive: true })
  writeFileSync(join(grokDir, 'summary.json'), JSON.stringify({
    chat_format_version: 1,
    info: { id: 'grok-1', cwd: '/repo/grok', create_time: 1700000000 },
    generated_title: 'Grok Session',
    current_model_id: 'grok-code',
  }))
  writeFileSync(join(grokDir, 'chat_history.jsonl'), [
    JSON.stringify({ type: 'user', content: [{ type: 'text', text: '<user_query>Build test</user_query>' }] }),
    JSON.stringify({ type: 'assistant', content: 'Built successfully.' }),
  ].join('\n'))
  const grokRes = await readSessionAsIR({ path: grokDir })
  assert.equal(grokRes.format, 'grokbuild')
  assert.equal(grokRes.ir.title, 'Grok Session')

  // 4. Antigravity bundle with annotations/*.pbtxt & messages/*.json
  const convId = '22222222-2222-4222-8222-222222222222'
  const agyRoot = join(dir, 'agy')
  const agyBrain = join(agyRoot, 'brain', convId)
  mkdirSync(join(agyBrain, '.system_generated', 'logs'), { recursive: true })
  mkdirSync(join(agyBrain, '.system_generated', 'messages'), { recursive: true })
  mkdirSync(join(agyRoot, 'annotations'), { recursive: true })
  writeFileSync(join(agyRoot, 'annotations', `${convId}.pbtxt`), 'title: "AGY Annotation Title"\n')
  writeFileSync(join(agyBrain, '.system_generated', 'messages', '1.json'), JSON.stringify({ timestamp: '2026-01-01T00:00:01Z', text: 'Async ping' }))
  const agyTranscript = join(agyBrain, '.system_generated', 'logs', 'transcript.jsonl')
  writeFileSync(agyTranscript, [
    JSON.stringify({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: '2026-01-01T00:00:00Z', content: '<USER_REQUEST>Review AGY</USER_REQUEST>' }),
    JSON.stringify({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-01-01T00:00:02Z', content: 'AGY OK' }),
  ].join('\n'))
  const agyRes = await readSessionAsIR({ path: agyTranscript })
  assert.equal(agyRes.format, 'antigravity')
  assert.equal(agyRes.ir.title, 'AGY Annotation Title')

  // 5. opencode V2 SQLite DB (auto-detect dir + sessionId selection)
  const ocDir = join(dir, 'oc')
  mkdirSync(ocDir, { recursive: true })
  const ocDb = join(ocDir, 'opencode.db')
  const db = new DatabaseSync(ocDb)
  db.exec(`
    CREATE TABLE project (id TEXT PRIMARY KEY, worktree TEXT NOT NULL, name TEXT, time_created INTEGER, time_updated INTEGER);
    CREATE TABLE session_v2 (
      id TEXT PRIMARY KEY, project_id TEXT NOT NULL, directory TEXT NOT NULL, title TEXT NOT NULL,
      version TEXT NOT NULL, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL
    );
    CREATE TABLE session_message (
      id TEXT PRIMARY KEY, session_id TEXT NOT NULL, seq INTEGER NOT NULL, type TEXT NOT NULL,
      time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL
    );
    INSERT INTO project (id, worktree, name, time_created, time_updated) VALUES ('p1', '/repo/oc', 'oc', 1000, 2000);
    INSERT INTO session_v2 (id, project_id, directory, title, version, time_created, time_updated)
      VALUES ('ses_v2_a', 'p1', '/repo/oc', 'First V2', '2', 1000, 1500),
             ('ses_v2_b', 'p1', '/repo/oc', 'Second V2', '2', 2000, 2500);
    INSERT INTO session_message (id, session_id, seq, type, time_created, time_updated, data)
      VALUES ('m1', 'ses_v2_a', 1, 'user', 1001, 1001, '{"text":"Prompt A"}'),
             ('m2', 'ses_v2_a', 2, 'assistant', 1002, 1002, '{"content":[{"type":"text","text":"Reply A"}]}'),
             ('m3', 'ses_v2_b', 1, 'user', 2001, 2001, '{"text":"Prompt B"}'),
             ('m4', 'ses_v2_b', 2, 'assistant', 2002, 2002, '{"content":[{"type":"text","text":"Reply B"}]}');
  `)
  db.close()
  await assert.rejects(() => readSessionAsIR({ path: ocDir, sessionId: 'no-such-session' }), /sessionId/)
  const ocRes = await readSessionAsIR({ path: ocDir, sessionId: 'ses_v2_b' })
  assert.equal(ocRes.format, 'opencode')
  assert.equal(ocRes.ir.turns[0].prompt, 'Prompt B')

  // 6. DSH v4 compressed session directory
  const dshDir = join(dir, 'dsh-sess')
  mkdirSync(dshDir, { recursive: true })
  const dshLines = [
    JSON.stringify({ type: 'session', id: 'dsh-sess-1', createdAt: 1000 }),
    JSON.stringify({ type: 'turn/start', seq: 0, time: 1000, data: { turn: 1 } }),
    JSON.stringify({ type: 'user/message', seq: 1, time: 1001, data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'DSH question' }] } }),
    JSON.stringify({ type: 'step/start', seq: 2, time: 1002, data: { turn: 1, step: 1 } }),
    JSON.stringify({ type: 'assistant/message', seq: 3, time: 1010, data: { stream: [], message: { role: 'assistant', content: [{ type: 'text', text: 'DSH answer' }] } } }),
  ].join('\n')
  writeFileSync(join(dshDir, 'session.v4.jsonl.zstd'), zstdCompressSync(Buffer.from(dshLines)))
  const dshRes = await readSessionAsIR({ path: dshDir })
  assert.equal(dshRes.format, 'dsh4')
  assert.equal(dshRes.ir.turns[0].prompt, 'DSH question')

  // 7. Generic interchange JSON
  const genericPath = join(dir, 'portable.json')
  writeFileSync(genericPath, JSON.stringify({
    interchange: 'dsh-chat-import',
    version: 1,
    meta: { id: 'gen-1', createdAt: 1700000000000 },
    provider: 'custom',
    turns: [{ prompt: 'Generic Q', steps: [{ content: [{ type: 'text', text: 'Generic A' }], toolCalls: [], toolResults: [] }] }],
  }))
  const genRes = await readSessionAsIR({ path: genericPath })
  assert.equal(genRes.format, 'generic')
  assert.equal(genRes.ir.turns[0].prompt, 'Generic Q')

  // 8. Error paths
  await assert.rejects(() => readSessionAsIR({}), /path 参数必填/)
  await assert.rejects(() => readSessionAsIR({ path: join(dir, 'nope') }), /路径不存在/)
  const emptyDir = join(dir, 'empty')
  mkdirSync(emptyDir, { recursive: true })
  await assert.rejects(() => readSessionAsIR({ path: emptyDir }), /无法从目录推断/)
  await assert.rejects(() => readSessionAsIR({ path: genericPath, format: 'no-such-fmt' }), /不支持的来源格式/)
})

test('createAgyHandoff writes workspace bundles, handles fallback scratch dir, collision suffix, and force', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-handoff-'))
  const workDir = join(dir, 'repo')
  const agyHome = join(dir, 'agy-home')
  mkdirSync(workDir, { recursive: true })

  const srcPath = join(dir, 'codex.jsonl')
  writeFileSync(srcPath, makeCodexRollout('codex-handoff-1', workDir))

  const preview = await createAgyHandoff({ path: srcPath, format: 'codex', dryRun: true })
  assert.equal(preview.dryRun, true)
  assert.equal(existsSync(preview.markdownPath), false)
  assert.match(preview.launchCommand, /agy -i/)

  const first = await createAgyHandoff({ path: srcPath, format: 'codex', cwd: workDir })
  assert.equal(first.dryRun, false)
  assert.ok(first.markdownPath.startsWith(join(workDir, '.agent', 'handoffs')))
  assert.ok(existsSync(first.markdownPath))
  assert.ok(existsSync(first.interchangePath))

  // Collision appends -2
  const second = await createAgyHandoff({ path: srcPath, format: 'codex', cwd: workDir })
  assert.match(second.markdownPath, /-2\.handoff\.md$/)
  assert.match(second.interchangePath, /-2\.interchange\.json$/)

  // Force reuses base slug
  const forced = await createAgyHandoff({ path: srcPath, format: 'codex', cwd: workDir, force: true })
  assert.equal(forced.markdownPath, first.markdownPath)

  // Missing cwd falls back to ANTIGRAVITY_HOME/scratch/dsh-chat-import-handoffs
  const noCwdPath = join(dir, 'codex-nocwd.jsonl')
  writeFileSync(noCwdPath, makeCodexRollout('codex-nocwd', '/nonexistent/workspace/xyz'))
  const fallback = await createAgyHandoff({
    path: noCwdPath,
    format: 'codex',
    home: dir,
    env: { ANTIGRAVITY_HOME: agyHome },
  })
  assert.ok(fallback.outDir.startsWith(join(agyHome, 'scratch', 'dsh-chat-import-handoffs')))
  assert.ok(existsSync(fallback.markdownPath))
})

test('renderAgyMcpConfig and installAgyPlugin handle dryRun, conflict/force, and strict AGY validation', async () => {
  const localCfg = renderAgyMcpConfig({ nodePath: '/usr/bin/node', cliPath: '/repo/bin/dsh-chat-import.mjs' })
  assert.deepEqual(localCfg.mcpServers.import, {
    command: '/usr/bin/node',
    args: ['/repo/bin/dsh-chat-import.mjs', 'mcp'],
  })
  const npxCfg = renderAgyMcpConfig({ useNpx: true })
  assert.deepEqual(npxCfg.mcpServers.import, {
    command: 'npx',
    args: ['-y', '@ai-workspace-lab/dsh-chat-import', 'mcp'],
  })

  const home = mkdtempSync(join(tmpdir(), 'dsh-agy-install-'))
  const dry = await installAgyPlugin({ home, dryRun: true })
  assert.equal(dry.dryRun, true)
  assert.equal(existsSync(dry.pluginDir), false)

  const installed = await installAgyPlugin({ home })
  assert.equal(installed.dryRun, false)
  assert.ok(existsSync(join(installed.pluginDir, 'plugin.json')))
  const writtenMcp = JSON.parse(readFileSync(join(installed.pluginDir, 'mcp_config.json'), 'utf8'))
  assert.ok(writtenMcp.mcpServers.import)
  assert.equal(existsSync(join(installed.pluginDir, 'skills', 'dsh-chat-import', 'SKILL.md')), true)
  assert.equal(existsSync(join(installed.pluginDir, 'rules', 'chat-import-handoff.md')), true)
  const sidecarPath = join(installed.pluginDir, 'sidecars', 'chat-import', 'sidecar.json')
  assert.ok(installed.files.includes(sidecarPath))
  assert.equal(existsSync(sidecarPath), true)
  assert.equal(JSON.parse(readFileSync(sidecarPath, 'utf8')).args.at(-1), 'ui')

  await assert.rejects(() => installAgyPlugin({ home }), /已存在/)
  const overwritten = await installAgyPlugin({ home, force: true, useNpx: true })
  assert.equal(overwritten.mcpConfig.mcpServers.import.command, 'npx')

  // If `agy` CLI exists in PATH, validate the installed directory with --strict
  const agyCheck = spawnSync('agy', ['plugin', 'validate', '--strict', '--json', installed.pluginDir], { encoding: 'utf8' })
  if (!agyCheck.error) {
    assert.equal(agyCheck.status, 0, agyCheck.stdout + '\n' + agyCheck.stderr)
  }

  await assert.rejects(() => installAgyPlugin({ sourceDir: join(home, 'no-such-source') }), /找不到 AGY 插件模板目录/)
})

function httpCall(port, path, { method = 'GET', body, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        hostname: '127.0.0.1',
        port,
        path,
        method,
        headers: body ? { 'content-type': 'application/json', ...headers } : headers,
      },
      (res) => {
        const chunks = []
        res.on('data', (c) => chunks.push(c))
        res.on('end', () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString('utf8') }))
      },
    )
    req.on('error', reject)
    if (body) req.write(JSON.stringify(body))
    req.end()
  })
}

test('startAgySidecar honors ANTIGRAVITY_SIDECAR_WEB_PORT, token guard, /health, /api/scan, /api/read, /api/handoff, /api/history, 404, and 500', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-sidecar-'))
  const workDir = join(dir, 'work')
  mkdirSync(workDir, { recursive: true })
  const codexPath = join(dir, 'codex.jsonl')
  writeFileSync(codexPath, makeCodexRollout('codex-sidecar-1', workDir))

  const prevPort = process.env.ANTIGRAVITY_SIDECAR_WEB_PORT
  const prevToken = process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN
  process.env.ANTIGRAVITY_SIDECAR_WEB_PORT = '0'
  process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN = 'secret-token-123'

  const server = await startAgySidecar({ home: dir, projectsDir: join(dir, 'no-projects'), lsAddress: '', csrfToken: '' })
  try {
    const { port } = server.address()

    const health = await httpCall(port, '/health')
    assert.equal(health.status, 200)
    assert.deepEqual(JSON.parse(health.text), { ok: true })

    const htmlRes = await httpCall(port, '/')
    assert.equal(htmlRes.status, 200)
    assert.match(htmlRes.text, /导入所选/)

    const scanRes = await httpCall(port, '/api/scan?limit=1&refresh=1')
    assert.equal(scanRes.status, 200)
    assert.ok(Array.isArray(JSON.parse(scanRes.text).sessions))

    const readRes = await httpCall(port, '/api/read?format=codex&path=' + encodeURIComponent(codexPath))
    assert.equal(readRes.status, 200)
    const readBody = JSON.parse(readRes.text)
    assert.equal(readBody.summary.sourceSessionId, 'codex-sidecar-1')
    assert.match(readBody.markdown, /# Task Session Handoff/)

    const unauth = await httpCall(port, '/api/handoff', {
      method: 'POST',
      body: { path: codexPath, format: 'codex' },
    })
    assert.equal(unauth.status, 401)

    const handoffRes = await httpCall(port, '/api/handoff', {
      method: 'POST',
      headers: { 'x-sidecar-token': 'secret-token-123' },
      body: { path: codexPath, format: 'codex' },
    })
    assert.equal(handoffRes.status, 200)
    const handoffBody = JSON.parse(handoffRes.text)
    assert.equal(existsSync(handoffBody.markdownPath), true)
    assert.equal(handoffBody.conversation, null)
    assert.match(handoffBody.conversationWarning, /Language Server/)

    const projRes = await httpCall(port, '/api/projects')
    assert.equal(projRes.status, 200)
    assert.equal(JSON.parse(projRes.text).connected, false)

    const histRes = await httpCall(port, '/api/history')
    assert.equal(histRes.status, 200)
    const histBody = JSON.parse(histRes.text)
    assert.equal(histBody.items.length, 1)
    assert.equal(histBody.items[0].markdownPath, handoffBody.markdownPath)

    const notFound = await httpCall(port, '/api/nope')
    assert.equal(notFound.status, 404)
    assert.equal(JSON.parse(notFound.text).error, 'Not found')

    const readErr = await httpCall(port, '/api/read?path=' + encodeURIComponent(join(dir, 'missing.jsonl')))
    assert.equal(readErr.status, 500)
    assert.ok(JSON.parse(readErr.text).error)
  } finally {
    if (prevPort === undefined) delete process.env.ANTIGRAVITY_SIDECAR_WEB_PORT
    else process.env.ANTIGRAVITY_SIDECAR_WEB_PORT = prevPort
    if (prevToken === undefined) delete process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN
    else process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN = prevToken
    await new Promise((resolve) => server.close(resolve))
  }
})

test('listAgyProjects, matchAgyProject, createAgyConversation, and sidecar ConversationService integration', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-agy-conv-'))
  const projectsDir = join(dir, 'projects')
  const workDir = join(dir, 'workspaces', 'xconnect-app')
  mkdirSync(projectsDir, { recursive: true })
  mkdirSync(workDir, { recursive: true })

  writeFileSync(join(projectsDir, 'ws.json'), JSON.stringify({
    id: 'proj-ws',
    name: 'workspaces',
    projectResources: { resources: [{ folderUri: `file://${join(dir, 'workspaces')}` }] },
  }))
  writeFileSync(join(projectsDir, 'xc.json'), JSON.stringify({
    id: 'proj-xc',
    name: 'xconnect-app',
    projectResources: { resources: [{ gitFolder: { folderUri: `file://${workDir}` } }] },
  }))
  writeFileSync(join(projectsDir, 'sc.json'), JSON.stringify({
    id: 'proj-sc',
    name: 'dsh-chat-import/chat-import',
    sidecar: { sidecarId: 'dsh-chat-import/chat-import' },
  }))
  writeFileSync(join(projectsDir, 'outside-of-project.json'), JSON.stringify({
    id: 'outside-of-project',
    name: 'Outside of Project',
    projectResources: {},
  }))

  const projects = await listAgyProjects({ projectsDir })
  assert.deepEqual(projects.map((p) => p.id), ['proj-ws', 'proj-xc', 'outside-of-project'])
  assert.deepEqual(matchAgyProject(join(workDir, 'sub'), projects), { id: 'proj-xc', name: 'xconnect-app' })
  assert.deepEqual(matchAgyProject('/unrelated/dir', projects), { id: 'outside-of-project', name: 'Outside of Project' })

  const prompt = buildImportedConversationPrompt({
    sourceFormat: 'codex',
    markdownPath: '/tmp/a.handoff.md',
    interchangePath: '/tmp/a.interchange.json',
    summary: { title: 'Test Task', cwd: workDir, turns: 2, totalTurns: 2, toolCalls: 1, touchedFiles: ['a.js'], lastUserPrompt: 'Do it', lastAssistantReply: 'Done' },
  })
  assert.match(prompt, /请先阅读上述交接文件/)

  let failMode = false
  const calls = []
  const mockLs = createServer((req, res) => {
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      calls.push({ url: req.url, headers: req.headers, body })
      if (failMode) {
        res.writeHead(500, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ message: 'ls down' }))
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        conversation: { id: 'conv-created-1', metadata: { projectId: body.projectId || 'outside-of-project' } },
      }))
    })
  })
  await new Promise((r) => mockLs.listen(0, '127.0.0.1', r))
  const lsAddress = `127.0.0.1:${mockLs.address().port}`

  const codexPath = join(dir, 'codex.jsonl')
  writeFileSync(codexPath, makeCodexRollout('codex-conv-1', workDir))

  const server = await startAgySidecar({
    port: 0,
    home: dir,
    projectsDir,
    lsAddress,
    csrfToken: 'csrf-xyz',
    token: '',
  })
  try {
    const { port } = server.address()

    const projRes = await httpCall(port, '/api/projects')
    assert.equal(projRes.status, 200)
    assert.equal(JSON.parse(projRes.text).connected, true)

    const okRes = await httpCall(port, '/api/handoff', {
      method: 'POST',
      body: { path: codexPath, format: 'codex', mode: 'conversation', projectId: 'auto' },
    })
    assert.equal(okRes.status, 200)
    const okBody = JSON.parse(okRes.text)
    assert.equal(okBody.conversation.id, 'conv-created-1')
    assert.equal(okBody.conversation.projectId, 'proj-xc')
    assert.equal(okBody.conversation.projectName, 'xconnect-app')
    assert.equal(calls[0].url, '/product.v1.ConversationService/CreateConversation')
    assert.equal(calls[0].headers['connect-protocol-version'], '1')
    assert.equal(calls[0].headers['x-antigravity-csrf-token'], 'csrf-xyz')
    assert.ok(calls[0].body.tags.includes('dsh-chat-import'))

    // When Language Server returns 500, handoff bundle still succeeds and reports conversationError loudly
    failMode = true
    const errRes = await httpCall(port, '/api/handoff', {
      method: 'POST',
      body: { path: codexPath, format: 'codex', mode: 'conversation', projectId: 'proj-ws' },
    })
    assert.equal(errRes.status, 200)
    const errBody = JSON.parse(errRes.text)
    assert.equal(errBody.conversation, null)
    assert.match(errBody.conversationError, /ls down/)

    await assert.rejects(() => createAgyConversation({ lsAddress, csrfToken: '' }), /ANTIGRAVITY_CSRF_TOKEN/)
    await assert.rejects(() => createAgyConversation({ lsAddress: '', csrfToken: 't' }), /ANTIGRAVITY_LS_ADDRESS/)
  } finally {
    await new Promise((r) => server.close(r))
    await new Promise((r) => mockLs.close(r))
  }
})
