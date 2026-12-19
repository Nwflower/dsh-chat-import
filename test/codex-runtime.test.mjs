import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { installCodexPlugin } from '../lib/runtime/install-codex.mjs'
import { importSessionToCodex } from '../lib/runtime/commit-codex.mjs'
import { writeAtomic } from '../lib/atomic-write.mjs'

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'codex-import-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const path = join(root, 'demo.jsonl')
  await writeFile(path, JSON.stringify({ type: 'user', uuid: 'u1', sessionId: 'demo', timestamp: '2026-01-01T00:00:00Z',
    message: { role: 'user', content: 'Inspect example' } }) + '\n')
  return { path, format: 'claude', codexHome: join(root, 'home'), cwd: root }
}

test('new rollout, interactive SQLite thread and name index agree', async t => {
  const opts = await fixture(t)
  const home = opts.codexHome
  const preview = await importSessionToCodex({ ...opts, dryRun: true })
  assert.equal(preview.dryRun, true)
  await assert.rejects(readdir(home), { code: 'ENOENT' })
  await mkdir(home)
  const db = new DatabaseSync(join(home, 'state_5.sqlite'))
  t.after(() => db.close())
  db.exec('CREATE TABLE projects(id TEXT PRIMARY KEY); CREATE TABLE thread_sections(id TEXT PRIMARY KEY)')
  db.exec(await readFile(new URL('./fixtures/codex-threads.sql', import.meta.url), 'utf8'))
  const res = await importSessionToCodex(opts)
  assert.deepEqual(res.warnings, [])
  const row = db.prepare("SELECT * FROM threads WHERE archived=0 AND preview<>'' AND attached_thread_parent_id IS NULL AND source='cli'").get()
  assert.equal(row.id, res.sessionId)
  assert.equal(row.originator, 'dsh-chat-import')
  assert.equal(row.history_mode, 'legacy')
  assert.equal(row.recency_at, Math.floor(row.updated_at_ms / 1000))
  assert.equal(row.rollout_path, res.rolloutPath)
  const original = await readFile(res.rolloutPath, 'utf8')
  assert.equal(JSON.parse(original.split('\n')[0]).payload.id, row.id)
  await assert.rejects(writeAtomic(res.rolloutPath, 'replace', { createOnly: true }), { code: 'EEXIST' })
  const second = await importSessionToCodex({ ...opts, registerIndex: false })
  assert.notEqual(second.rolloutPath, res.rolloutPath)
  assert.equal(await readFile(res.rolloutPath, 'utf8'), original)
  assert.equal(JSON.parse(await readFile(join(home, 'session_index.jsonl'), 'utf8')).id, row.id)
})

test('missing or corrupt state database leaves a resumable rollout', async t => {
  const opts = await fixture(t)
  for (const corrupt of [false, true]) {
    if (corrupt) await writeFile(join(opts.codexHome, 'state_5.sqlite'), 'bad database')
    const res = await importSessionToCodex(opts)
    assert.equal(res.warnings[0].code, 'codex-index-skipped')
    assert.ok(res.warnings[0].reason)
    assert.equal(res.resumeCommand, 'codex resume ' + res.sessionId)
    assert.match(await readFile(res.rolloutPath, 'utf8'), /Inspect example/)
  }
})

test('installer previews, preserves TOML, repeats and repairs managed files', async t => {
  const opts = await fixture(t)
  const { configPath, pluginDir } = await installCodexPlugin({ ...opts, dryRun: true })
  await assert.rejects(readdir(opts.codexHome), { code: 'ENOENT' })
  await mkdir(opts.codexHome)
  const example = 'instructions = """\n[mcp_servers.dsh-chat-import]\ncommand = "example"\n"""\n'
  const original = example + '# header\nmodel = "demo"\n[mcp_servers.other]\ncommand = "other" # keep\n'
  await writeFile(configPath, original)
  await installCodexPlugin(opts)
  const config = await readFile(configPath, 'utf8')
  assert.ok(config.startsWith(original))
  await installCodexPlugin(opts)
  assert.equal(await readFile(configPath, 'utf8'), config)
  const file = join(pluginDir, '.mcp.json')
  await writeFile(file, 'custom')
  await assert.rejects(installCodexPlugin(opts), /force/)
  await installCodexPlugin({ ...opts, useNpx: true, force: true })
  assert.match(await readFile(configPath, 'utf8'), /command = "npx"/)
  assert.match(await readFile(file, 'utf8'), /npx/)
})

test('read-only SQLite reports index failure after saving the rollout', async t => {
  const opts = await fixture(t)
  await mkdir(opts.codexHome)
  const path = join(opts.codexHome, 'state_5.sqlite')
  const db = new DatabaseSync(path)
  db.exec('CREATE TABLE threads(id TEXT PRIMARY KEY)')
  db.close()
  await chmod(path, 0o444)
  try {
    const res = await importSessionToCodex(opts)
    assert.equal(res.warnings[0].code, 'codex-index-skipped')
    assert.match(await readFile(res.rolloutPath, 'utf8'), /Inspect example/)
  } finally {
    await chmod(path, 0o600)
  }
})

test('Desktop project selection validates local IDs and rejects stale mappings before import', async t => {
  const opts = await fixture(t)
  const home = opts.codexHome
  await mkdir(home)
  const projectId = '11111111-1111-4111-8111-111111111111'
  const db = new DatabaseSync(join(home, 'state_5.sqlite'))
  db.exec('CREATE TABLE project_roots(project_id TEXT, position INTEGER, path TEXT)')
  db.prepare('INSERT INTO project_roots VALUES (?,0,?)').run('native', home)
  db.close()
  await writeFile(join(home, '.codex-global-state.json'), JSON.stringify({
    'app-server-project-id-by-legacy-project-id-by-host': { ['local:' + home]: { [projectId]: 'native' } },
    'local-projects': { [projectId]: { name: 'Demo', rootPaths: [home] } },
  }))
  await assert.rejects(importSessionToCodex({ ...opts, projectId: 'stale' }), /重新选择/)
  await assert.rejects(readdir(join(home, 'sessions')), { code: 'ENOENT' })
  const result = await importSessionToCodex({ ...opts, projectId, registerIndex: false })
  assert.equal(result.projectId, projectId)
  assert.equal(JSON.parse((await readFile(result.rolloutPath, 'utf8')).split('\n')[0]).payload.cwd, home)
})
