// test/reimport-baseline.test.mjs — 「源变了但会话没变」的重扫不能丢掉落盘基线（storedEvents）与副本账
//
// 丢了基线，下次源增长会被当成「无基线」误铸一份副本；丢了 copies，历史副本无法撤回 / 清理。
import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { appendFileSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { apply } from '../lib/index.mjs'
import { makeCtx, chatDef } from './_support/fake-host.mjs'
import { freshDshHome, tempDb } from './_support/tmp-db.mjs'

beforeEach(() => { process.env.DSH_HOME = freshDshHome('dsh-home-baseline-') })

function host(format) {
  const { ctx, persistence } = makeCtx(null, { real: true })
  apply(ctx)
  return { run: (args) => chatDef(ctx, format).execute(args), persistence }
}

test('单会话源（claude）：只多了畸形行的重扫之后，新轮次仍续写进原会话', async () => {
  const sid = '11111111-2222-4333-8444-555555555555'
  const path = join(mkdtempSync(join(tmpdir(), 'dsh-baseline-')), sid + '.jsonl')
  const turn = (n) => ['user', 'assistant'].map((role) => JSON.stringify({
    type: role, sessionId: sid, uuid: role + n, timestamp: '2026-12-01T10:0' + n + ':00Z', cwd: '/w',
    message: { role, content: role + n },
  })).join('\n') + '\n'
  writeFileSync(path, turn(1))
  const { run, persistence } = host('claude')
  assert.equal((await run({ path })).status, 'imported')
  appendFileSync(path, '{broken\n')
  assert.equal((await run({ path })).status, 'already-imported')
  appendFileSync(path, turn(2))
  assert.equal((await run({ path })).status, 'appended')
  assert.equal(persistence.sessions.size, 1)
})

test('多会话源（opencode）：别的会话更新过库之后，没变的会话再增长仍续写', async () => {
  const db = tempDb('dsh-baseline-', 'opencode.db', (d) => {
    d.exec('CREATE TABLE session (id TEXT PRIMARY KEY, parent_id TEXT, title TEXT, directory TEXT, time_created INTEGER, time_updated INTEGER)')
    d.exec('CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, data TEXT)')
    d.exec('CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, time_created INTEGER, data TEXT)')
    for (const id of ['a', 'b']) d.prepare('INSERT INTO session VALUES (?,?,?,?,?,?)').run(id, null, id, '/w', 1, 1)
  })
  const addTurn = (session, n) => {
    const d = new DatabaseSync(db.path)
    for (const [i, role] of ['user', 'assistant'].entries()) {
      const id = session + n + role
      const time = 1790000000000 + n * 10000 + i
      d.prepare('INSERT INTO message VALUES (?,?,?,?)').run(id, session, time, JSON.stringify({ role }))
      d.prepare('INSERT INTO part VALUES (?,?,?,?,?)').run('p' + id, id, session, time, JSON.stringify({ type: 'text', text: role + n }))
    }
    d.close()
  }
  try {
    addTurn('a', 1)
    addTurn('b', 1)
    const { run, persistence } = host('opencode')
    assert.equal((await run({ path: db.path })).imported, 2)
    addTurn('b', 2) // 库变了，会话 a 没变
    const second = await run({ path: db.path })
    assert.deepEqual([second.appended, second.alreadyImported], [1, 1])
    addTurn('a', 2)
    const third = await run({ path: db.path })
    assert.deepEqual([third.appended, third.imported], [1, 0])
    assert.equal(persistence.sessions.size, 2)
  } finally { db.cleanup() }
})
