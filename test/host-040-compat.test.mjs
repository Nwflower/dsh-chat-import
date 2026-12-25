// test/host-040-compat.test.mjs — DSH 0.4.0 host API compatibility contract
//
// Locks the 0.4.0 surfaces the plugin now consumes: SessionData-based creation
// (sessionData.create + agents.createFromData instead of agents.create({ seed })),
// handle-based incremental append (plus the live-Session owner of the write lease),
// workspace storage v3 environments (no Workspace.path), sessionProjections cache reads,
// and the agent/created successor of agent/session-start.
import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../lib/index.mjs'
import { hostNativeFormatVersion, appendHostEvents } from '../lib/host-session.mjs'
import { planWorkspaceGroup, attachPlannedWorkspace } from '../lib/workspace-group.mjs'
import { workspaceDirectory } from '../lib/workspace-ref.mjs'
import { resolveWorkspace } from '../lib/session-actions.mjs'
import { knownWorkspacePaths, clearWorkspacePathCache } from '../lib/cwd-map.mjs'
import { makeSessionHintProvider } from '../lib/session-hints.mjs'
import { onAgentSessionStart } from '../lib/agent-start.mjs'
import { makeCtx, makeHandlePersistence, chatDef } from './_support/fake-host.mjs'
import { freshDshHome } from './_support/tmp-db.mjs'
import { loadHostFixture } from './_support/fixtures.mjs'
import { clearScanCache } from '../lib/discovery.mjs'
import { hostAbs } from './_support/host-path.mjs'
import { registerIgnoreWatch } from '../lib/ignore-watch.mjs'
import { loadIgnores, findIgnore, findWorkspaceIgnore } from '../lib/ignore.mjs'
import { rememberImport } from '../lib/imports.mjs'

beforeEach(() => {
  process.env.DSH_HOME = freshDshHome('dsh-home-040-')
  clearScanCache()
})

const DEMO_DIR = hostAbs('D:/demo/proj')
const SIMPLE_PATH = join(DEMO_DIR, 'sess-simple-001.jsonl')
const simpleTree = () => ({ [SIMPLE_PATH]: loadHostFixture('sess-simple-001.jsonl') })
const headerOf = (id, over = {}) => ({ version: 4, id, createdAt: 1786000000000, cwd: hostAbs('C:/Users/tester/proj-a'), isSeeded: false, ...over })

// 0.4.0-style host: sessionData.create persists and returns writable data; createFromData
// takes it over; the legacy agents.create-with-seed path must not be touched.
function make040Host(sessionDataOverride) {
  const calls = { sessionData: [], fromData: [], legacy: [], mounts: [] }
  let persistence
  const services = {
    sessionData: {
      async create(id, meta, options) {
        if (sessionDataOverride) return sessionDataOverride(id, meta, options)
        calls.sessionData.push({ id, meta, options })
        await persistence.create(meta)
        await persistence.append(id, options.seed)
        return { header: meta, events: options.seed, marker: 'session-data' }
      },
    },
    agents: {
      async createFromData(data, options) {
        calls.fromData.push({ data, options })
        if (options && typeof options.setup === 'function') await options.setup({ fake: true })
      },
      async create() {
        calls.legacy.push(true)
        throw new Error('legacy agents.create must not be called on a sessionData host')
      },
    },
    agentPresets: {
      async resolve() { return { id: 'standard' } },
      async mount(_agentCtx, id) { calls.mounts.push(id) },
    },
    agentDefaultModel: { currentSelection() { return { provider: 'deepseek', model: 'deepseek-chat' } } },
    llm: { async resolveModelInfo() { return { context: { contextWindow: 131072 }, defaultMaxTokens: 8192 } } },
  }
  const host = makeCtx(simpleTree(), { services })
  persistence = host.persistence
  return { ...host, calls }
}

test('宿主代次：0.4.0 空库的 sessions.prepare 不再接受 id → 以 sessionData 世代兜底为 4', async () => {
  const services = {
    sessionPersistence: { list: async () => [] },
    sessions: { prepare() { throw new Error('prepare now takes SessionData, not an id') } },
    sessionData: {},
  }
  assert.equal(await hostNativeFormatVersion({ get: (name) => services[name] }), 4)
  // 没有 sessionData 的旧世代仍保持 3 的兜底，不能被这次兼容改坏。
  assert.equal(await hostNativeFormatVersion({ get: (name) => (name === 'sessionPersistence' ? { list: async () => [] } : undefined) }), 3)
})

test('0.4.0 新建：sessionData.create(id, meta, { seed }) → agents.createFromData(data)', async () => {
  const { ctx, persistence, calls, attached } = make040Host()
  apply(ctx)
  const value = await chatDef(ctx, 'claude').execute({ path: SIMPLE_PATH })
  assert.equal(value.status, 'imported')
  assert.equal(calls.legacy.length, 0, '不得走只收空会话的旧 agents.create({ seed })')
  assert.equal(calls.sessionData.length, 1)
  const created = calls.sessionData[0]
  assert.equal(created.id, 'import-sess-simple-001')
  assert.equal(created.meta.version, 4)
  assert.equal(created.meta.agentPreset, 'standard')
  assert.ok(Array.isArray(created.options.seed) && created.options.seed.length > 0)
  assert.ok(created.options.seed.every((e, i) => e.seq === i))
  assert.equal(calls.fromData.length, 1)
  assert.equal(calls.fromData[0].data.marker, 'session-data')
  assert.equal(calls.fromData[0].data.events.length, created.options.seed.length)
  assert.deepEqual(calls.fromData[0].options.agentOptions, { provider: 'deepseek', model: 'deepseek-chat', maxTokens: 8192 })
  assert.deepEqual(calls.mounts, ['standard'], 'createFromData 的 setup 仍挂载默认 preset scope')
  assert.ok(persistence.sessions.has('import-sess-simple-001'))
  assert.equal(attached.length, 1)
})

test('0.4.0 新建：sessionData.create 失败时仍回退旧写入面（保留既有容错）', async () => {
  const host = make040Host(async () => { throw new Error('sessionData unavailable') })
  const { ctx, persistence, calls } = host
  let legacy = 0
  ctx.get('agents').create = async ({ sessionId, meta, seed }) => {
    legacy++
    await persistence.create(meta)
    await persistence.append(sessionId, seed)
  }
  apply(ctx)
  const value = await chatDef(ctx, 'claude').execute({ path: SIMPLE_PATH })
  assert.equal(value.status, 'imported')
  assert.equal(legacy, 1, 'sessionData.create 失败后回退 agents.create(seed)')
  assert.equal(calls.fromData.length, 0)
  assert.ok(persistence.sessions.has('import-sess-simple-001'))
})

function seededHandleHost(events = [{ seq: 0, type: 'turn/start', time: 1000, data: { turn: 1 } }]) {
  const store = { sessions: new Map([['import-a', { meta: headerOf('import-a'), events }]]) }
  const sp = makeHandlePersistence(store)
  let writeOpens = 0
  const rawOpen = sp.open
  sp.open = async (id, access) => {
    if (access === 'write') writeOpens++
    return rawOpen(id, access)
  }
  return { store, sp, writeOpens: () => writeOpens }
}

test('0.4.0 增量续写：无活 Session 时走持久化写句柄，写后 flush + close', async () => {
  const { store, sp, writeOpens } = seededHandleHost()
  const ctx = { get: (name) => (name === 'sessionPersistence' ? sp : undefined) }
  await appendHostEvents(ctx, 'import-a', [{ seq: 1, type: 'turn/start', time: 2000, data: { turn: 2 } }])
  assert.equal(writeOpens(), 1)
  assert.equal(store.sessions.get('import-a').events.length, 2)
  assert.equal(store.sessions.get('import-a').events[1].seq, 1)
})

test('0.4.0 增量续写：活 Session 持有写租约时走 Session.append，保留 surfaceOp / sourceEventSeqs', async () => {
  const { sp, store } = seededHandleHost()
  let seenInputs
  const flushed = []
  const live = { seq: 1, append(inputs) { seenInputs = inputs } }
  const ctx = {
    get: (name) => {
      if (name === 'sessionPersistence') return { ...sp, open: async () => { throw new Error('write open must not run for a live Session') } }
      if (name === 'sessions') return { get: (id) => (id === 'import-a' ? live : undefined), async flush(s) { flushed.push(s) } }
      return undefined
    },
  }
  const ev = { seq: 1, type: 'turn/start', time: 2000, data: { turn: 2 }, surfaceOp: 'append', sourceEventSeqs: [0] }
  await appendHostEvents(ctx, 'import-a', [ev])
  assert.equal(seenInputs.length, 1)
  assert.equal(seenInputs[0][0], 'turn/start')
  assert.deepEqual(seenInputs[0][1], { turn: 2 })
  assert.deepEqual(seenInputs[0][2], { surfaceOp: 'append', sourceEventSeqs: [0] })
  assert.equal(flushed.length, 1)
  assert.equal(store.sessions.get('import-a').events.length, 1, '活 Session 路径不直接 open 持久化写句柄')
})

test('0.4.0 增量续写：活 Session seq 不一致时大声拒绝，不写入', async () => {
  const { sp } = seededHandleHost()
  const live = { seq: 99, append() { throw new Error('must not append') } }
  const ctx = {
    get: (name) => {
      if (name === 'sessionPersistence') return sp
      if (name === 'sessions') return { get: () => live, async flush() {} }
      return undefined
    },
  }
  await assert.rejects(() => appendHostEvents(ctx, 'import-a', [{ seq: 1, type: 'turn/start', time: 2000, data: { turn: 2 } }]), /seq/)
})

function v3Registry() {
  const workspaces = new Map()
  const environments = new Map()
  const attached = []
  const add = (id, title, envId, directory) => {
    environments.set(envId, { resources: [{ kind: 'dir', path: directory }] })
    const ws = {
      id, title, defaultEnvironmentId: envId, sessionIds: [],
      async attachSession(sessionId) { attached.push({ ws: directory, id: sessionId, workspaceId: id }) },
    }
    workspaces.set(id, ws)
    return ws
  }
  add('w-alpha', 'Alpha', 'env-alpha', hostAbs('D:/proj/alpha'))
  const registry = {
    environments: { mainDirectory(id) { return environments.get(id).resources[0].path } },
    list: () => [...workspaces.values()],
    async resolveByPath(p) {
      for (const ws of workspaces.values()) {
        if (registry.environments.mainDirectory(ws.defaultEnvironmentId) === p) return ws
      }
      return undefined
    },
    async create(p) {
      const id = 'w-' + workspaces.size
      return add(id, p.split(/[\\/]/).pop(), 'env-' + workspaces.size, p)
    },
    archivedSessionIds: [],
  }
  return { registry, attached }
}

test('workspace 存储 v3：无 Workspace.path，主目录取自 environments.mainDirectory', async () => {
  const { registry, attached } = v3Registry()
  const { ctx } = makeCtx({}, { workspaceRegistry: registry })
  const existing = registry.list()[0]
  assert.equal(workspaceDirectory(registry, existing), hostAbs('D:/proj/alpha'))
  assert.equal(existing.path, undefined)
  assert.deepEqual(resolveWorkspace(ctx, 'w-alpha'), { id: 'w-alpha', path: hostAbs('D:/proj/alpha'), name: 'Alpha' })
  const plan = await planWorkspaceGroup(ctx, { cwd: hostAbs('D:/proj/alpha') }, 'D:\\src\\a.jsonl')
  assert.equal(plan.path, hostAbs('D:/proj/alpha'))
  assert.equal(plan.mode, 'workspace')
  const created = await planWorkspaceGroup(ctx, { cwd: hostAbs('D:/proj/beta') }, 'D:\\src\\b.jsonl')
  assert.equal(created.path, hostAbs('D:/proj/beta'))
  assert.equal(created.created, true)
  const attachedRes = await attachPlannedWorkspace(ctx, created, 'import-x')
  assert.equal(attachedRes.ok, true)
  assert.deepEqual(attached, [{ ws: hostAbs('D:/proj/beta'), id: 'import-x', workspaceId: 'w-' + 1 }])
})

const waitFor = async (fn, ms = 2000) => {
  const end = Date.now() + ms
  while (Date.now() < end) {
    const value = await fn()
    if (value) return value
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  throw new Error('timed out')
}

test('ignore-watch：v3 工作区删除用 environments 主目录记 workspace 墓碑', async () => {
  const { registry } = v3Registry()
  const registryDir = process.env.DSH_HOME
  const sourcePath = hostAbs('D:/src/opencode.db')
  await rememberImport(registryDir, sourcePath, { kind: 'multi', sessions: { s1: { dshId: 'import-1', turns: 1, events: 3 } } })
  registry.list()[0].sessionIds.push('import-1')
  const host = makeCtx({}, { workspaceRegistry: registry })
  registerIgnoreWatch(host.ctx, registryDir)
  for (const h of host.listeners.get('domain/changed') || []) h({ domain: 'workspace', table: 'workspaces', key: 'w-alpha', operation: 'deleted' })
  await waitFor(async () => {
    const ignores = await loadIgnores(registryDir)
    return findIgnore(ignores, sourcePath, 'sessions', 's1') && findWorkspaceIgnore(ignores, hostAbs('D:/proj/alpha'))
  })
})

test('workspace.json v3：knownWorkspacePaths 读 $DSH_HOME/storages 的环境 resources', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dsh-ws-v3-'))
  const old = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    mkdirSync(join(home, 'storages'), { recursive: true })
    writeFileSync(join(home, 'storages', 'workspace.json'), JSON.stringify({
      unit: { name: 'workspace', version: 3 },
      global: { initialized: true, workspaceIds: ['w'], archivedSessionIds: [], pinnedSessionIds: [] },
      tables: {
        workspaces: { w: { title: 'Alpha', defaultEnvironmentId: 'e', sessionIds: [] } },
        environments: { e: { resources: [{ kind: 'dir', path: hostAbs('D:/proj/alpha') }] } },
      },
    }))
    clearWorkspacePathCache()
    const paths = await knownWorkspacePaths({ get: () => undefined })
    assert.ok(paths.has(hostAbs('D:/proj/alpha')), JSON.stringify([...paths]))
  } finally {
    if (old === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = old
    clearWorkspacePathCache()
  }
})

test('列表标题提示：0.4.0 sessionProjections 接口，当前代次空块再按 acceptLowerFormatVersion 重读', () => {
  const calls = []
  const service = {
    getProjectionsFromCache(header, keys, options) {
      calls.push([...keys, !!(options && options.acceptLowerFormatVersion === true)])
      if (calls.length === 1) return undefined
      return { asOfSeq: 1, values: { title: 'v4.0 宿主标题' } }
    },
  }
  const ctx = { get: (name) => (name === 'sessionProjections' ? service : undefined) }
  const provider = makeSessionHintProvider(ctx, [headerOf('session-a')])
  assert.equal(provider({ format: 'dsh4', sessionId: 'session-a' }).title, 'v4.0 宿主标题')
  assert.deepEqual(calls, [['title', false], ['title', true]])
})

test('会话启动事件：0.4.0 的 agent/created 与旧的 agent/session-start 都接收，同一 Agent 只处理一次', async () => {
  const handlers = new Map()
  const ctx = { on(name, fn) { (handlers.get(name) || handlers.set(name, []).get(name)).push(fn); return () => {} } }
  const runs = []
  onAgentSessionStart(ctx, ({ agent }) => { runs.push(agent) })
  assert.ok(handlers.has('agent/created'), '订阅 0.4.0 的 agent/created')
  assert.ok(handlers.has('agent/session-start'), '兼容旧宿主的 agent/session-start')
  const agent = { id: 'a' }
  for (const fn of handlers.get('agent/created')) await fn({ agent })
  for (const fn of handlers.get('agent/session-start')) await fn({ agent })
  assert.equal(runs.length, 1, '旧宿主两个事件都发时不得重复处理')
  const another = { id: 'b' }
  for (const fn of handlers.get('agent/created')) await fn({ agent: another })
  assert.equal(runs.length, 2)
})