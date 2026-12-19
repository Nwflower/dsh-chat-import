// test/cli.test.mjs — 独立 CLI（bin/dsh-chat-import.mjs）：真实子进程 + 临时 DSH_HOME
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { zstdCompressSync } from 'node:zlib'

const CLI = join(dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'dsh-chat-import.mjs')

function run(args, home) {
  const res = spawnSync(process.execPath, [CLI, ...args], {
    encoding: 'utf8',
    env: { ...process.env, DSH_HOME: home || mkdtempSync(join(tmpdir(), 'dsh-cli-home-')) },
  })
  return { code: res.status, stdout: res.stdout, stderr: res.stderr }
}

const SESSION = [
  { type: 'session', version: 3, id: 'import-cli', createdAt: 1786000000000 },
  { type: 'session/title', seq: 0, data: { title: 'CLI 导出标题' } },
  { type: 'user/message', seq: 1, data: { role: 'user', content: [{ type: 'text', text: '压缩日志里的提问' }] }, surfaceOp: 'append' },
].map((r) => JSON.stringify(r)).join('\n') + '\n'

test('CLI export-md：直接读 .zstd 会话日志（宿主落盘的就是 zstd）', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-cli-zstd-'))
  const file = join(dir, 'session.v3.jsonl.zstd')
  writeFileSync(file, zstdCompressSync(Buffer.from(SESSION, 'utf8')))
  const out = run(['export-md', file])
  assert.equal(out.code, 0, out.stderr)
  assert.match(out.stdout, /# CLI 导出标题/)
  assert.match(out.stdout, /压缩日志里的提问/)
})

test('CLI export-md：给会话目录时取代次最高的日志（含 session.vN 命名），--out 写文件', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-cli-dir-'))
  writeFileSync(join(dir, 'session.jsonl'), SESSION.replace('CLI 导出标题', '旧代次'), 'utf8')
  writeFileSync(join(dir, 'session.v3.jsonl.zstd'), zstdCompressSync(Buffer.from(SESSION, 'utf8')))
  const outFile = join(dir, 'out', 'session.md')
  const out = run(['export-md', '--out', outFile, dir])
  assert.equal(out.code, 0, out.stderr)
  assert.match(readFileSync(outFile, 'utf8'), /# CLI 导出标题/)
})

test('CLI export-md：目录里没有会话日志时大声失败', () => {
  const out = run(['export-md', mkdtempSync(join(tmpdir(), 'dsh-cli-empty-'))])
  assert.equal(out.code, 1)
  assert.match(out.stderr, /没有找到会话日志/)
})

test('CLI doctor：按插件同一 registry 目录对账磁盘会话目录，点名缺失与残留', () => {
  const home = mkdtempSync(join(tmpdir(), 'dsh-cli-doctor-'))
  mkdirSync(join(home, 'dsh-chat-import'), { recursive: true })
  writeFileSync(join(home, 'dsh-chat-import', 'imports.json'), JSON.stringify({
    version: 1,
    imports: {
      'src-a.jsonl': { kind: 'single', dshId: 'import-a', turns: 1 },
      'src-b.jsonl': { kind: 'single', dshId: 'import-b', turns: 1 },
    },
  }), 'utf8')
  for (const id of ['import-a', 'import-stray', 'user-session']) mkdirSync(join(home, 'sessions', 'bucket', id), { recursive: true })
  const out = run(['doctor'], home)
  assert.equal(out.code, 0, out.stderr)
  assert.match(out.stdout, /registry 2 条记录（导入会话 2 个），sessions 3 个会话（其中导入 2 个）/)
  assert.match(out.stdout, /找不到会话目录：import-b/)
  assert.match(out.stdout, /不在 registry 里.*import-stray/)
})

function runWithEnv(args, extraEnv = {}) {
  const res = spawnSync(process.execPath, [CLI, ...args], {
    encoding: 'utf8',
    env: { ...process.env, ...extraEnv },
  })
  return { code: res.status, stdout: res.stdout, stderr: res.stderr }
}

test('CLI scan / read / handoff / install --target agy work end-to-end', () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-cli-agy-'))
  const scanDir = join(root, 'scan-root')
  mkdirSync(scanDir, { recursive: true })
  const claudePath = join(scanDir, 'cl-cli-1.jsonl')
  writeFileSync(claudePath, [
    JSON.stringify({
      type: 'user',
      uuid: 'u1',
      parentUuid: null,
      timestamp: '2026-01-01T00:00:00Z',
      cwd: root,
      sessionId: 'cl-cli-1',
      message: { role: 'user', content: 'Run CLI check' },
    }),
    JSON.stringify({
      type: 'assistant',
      uuid: 'a1',
      parentUuid: 'u1',
      timestamp: '2026-01-01T00:00:01Z',
      sessionId: 'cl-cli-1',
      message: { role: 'assistant', content: [{ type: 'text', text: 'CLI check ok' }] },
    }),
  ].join('\n'))

  const scanRes = runWithEnv(['scan', '--from', 'claude', '--path', claudePath, '--json'], { HOME: root, USERPROFILE: root })
  assert.equal(scanRes.code, 0, scanRes.stderr)
  const scanJson = JSON.parse(scanRes.stdout)
  assert.equal(scanJson.returned, 1)
  assert.equal(scanJson.sessions[0].format, 'claude')

  const readSummary = runWithEnv(['read', claudePath, '--from', 'claude', '--mode', 'summary', '--json'])
  assert.equal(readSummary.code, 0, readSummary.stderr)
  assert.equal(JSON.parse(readSummary.stdout).summary.turns, 1)

  const readTurns = runWithEnv(['read', claudePath, '--from', 'claude', '--mode', 'turns', '--offset', '0', '--limit', '1'])
  assert.equal(readTurns.code, 0, readTurns.stderr)
  assert.equal(JSON.parse(readTurns.stdout).turns.length, 1)

  const readFull = runWithEnv(['read', claudePath, '--from', 'claude', '--mode', 'full'])
  assert.equal(readFull.code, 0, readFull.stderr)
  assert.equal(JSON.parse(readFull.stdout).interchange, 'dsh-chat-import')

  for (const args of [['migrate', '--to', 'codex', claudePath, '--from', 'claude'], ['install', '--target', 'codex']]) {
    const result = runWithEnv([...args, '--codex-home', root, '--dry-run', '--json'])
    assert.equal(result.code, 0, result.stderr)
    assert.equal(JSON.parse(result.stdout).dryRun, true)
  }
  const handoffDry = runWithEnv(['handoff', claudePath, '--from', 'claude', '--cwd', root, '--dry-run', '--json'])
  assert.equal(handoffDry.code, 0, handoffDry.stderr)
  const handoffJson = JSON.parse(handoffDry.stdout)
  assert.equal(handoffDry.code, 0)
  assert.equal(handoffJson.dryRun, true)
  assert.equal(handoffJson.targetAgent, 'antigravity')

  const installDry = runWithEnv(['install', '--target', 'agy', '--plugin-dir', join(root, 'agy-plugin'), '--dry-run', '--json'])
  assert.equal(installDry.code, 0, installDry.stderr)
  const installJson = JSON.parse(installDry.stdout)
  assert.equal(installJson.target, 'antigravity')
  assert.equal(installJson.dryRun, true)
  assert.ok(installJson.mcpConfig.mcpServers.import)

  const badInstall = runWithEnv(['install', '--target', 'unknown-agent'])
  assert.equal(badInstall.code, 1)
  assert.match(badInstall.stderr, /--target agy/)

  const badRead = runWithEnv(['read'])
  assert.equal(badRead.code, 1)
  assert.match(badRead.stderr, /用法/)
})
