import { test } from 'node:test'
import assert from 'node:assert/strict'
import { dshEventsToIR, convertAntigravityJsonl } from '../lib/convert/index.mjs'
import { dshEventsToIR as dshEventsToIRDirect } from '../lib/convert/dsh-to-ir.mjs'

test('dshEventsToIR converts V3 wrapper + V4 tool + promptBlocks + reasoning + usage', () => {
  assert.equal(dshEventsToIR, dshEventsToIRDirect)

  const pngBase64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='
  const events = [
    { type: 'session/title', time: 990, data: { title: 'Title Event' } },
    {
      type: 'user/message',
      time: 1000,
      data: {
        role: 'user',
        content: [{ type: 'text', text: '[Imported from Codex]' }],
        source: { kind: 'env-injection' },
      },
    },
    {
      type: 'turn/start',
      time: 1005,
      data: {},
    },
    {
      type: 'user/message',
      time: 1010,
      data: {
        role: 'user',
        source: { kind: 'user' },
        content: [
          { type: 'text', text: 'Check image and edit file' },
          { type: 'image', mediaType: 'image/png', data: pngBase64 },
        ],
      },
    },
    {
      type: 'assistant/message',
      time: 1020,
      data: {
        message: {
          role: 'assistant',
          source: { provider: 'codex', model: 'gpt-5' },
          content: [
            { type: 'reasoning', text: 'Inspecting target first.' },
            { type: 'text', text: 'Reading the file.' },
            { type: 'tool-call', id: 'tc-1', name: 'read_file', arguments: { path: 'src/app.js' } },
          ],
        },
        usage: { inputTokens: 10, outputTokens: 20, cachedTokens: 2 },
      },
    },
    // V3 wrapper tool-result inside tool/result -> message.role:'user'
    {
      type: 'tool/result',
      time: 1030,
      data: {
        message: {
          role: 'user',
          content: [
            {
              type: 'tool-result',
              toolCallId: 'tc-1',
              toolName: 'read_file',
              content: [{ type: 'text', text: 'console.log(1)' }],
              isError: false,
            },
          ],
        },
      },
    },
    // Standalone tool/call + V4 top-level role:'tool'
    {
      type: 'tool/call',
      time: 1040,
      data: { callId: 'tc-2', name: 'write_file', arguments: { path: 'src/app.js' } },
    },
    {
      type: 'tool/result',
      time: 1050,
      data: {
        message: {
          role: 'tool',
          toolCallId: 'tc-2',
          toolName: 'write_file',
          content: [
            { type: 'text', text: 'ok' },
            { type: 'image', mediaType: 'image/png', data: pngBase64 },
          ],
          isError: false,
        },
      },
    },
    // Orphan tool-result (no matching toolCall) -> droppedToolResults++
    {
      type: 'tool/result',
      time: 1055,
      data: {
        message: {
          role: 'tool',
          toolCallId: 'tc-missing',
          toolName: 'read_file',
          content: [{ type: 'text', text: 'orphan' }],
        },
      },
    },
    {
      type: 'assistant/message',
      time: 1060,
      data: {
        message: {
          role: 'assistant',
          content: [
            { type: 'text', text: 'Updated src/app.js.' },
            { type: 'image', mediaType: 'image/png', data: pngBase64 },
          ],
        },
      },
    },
    { type: 'turn/end', time: 1070, data: { reason: { kind: 'done' } } },
  ]

  const ir = dshEventsToIR({
    meta: { id: 'sess-1', createdAt: 1000, cwd: '/tmp/proj', sourceId: 'codex:sess-1' },
    title: '  My Session\nTitle ',
    provider: 'codex',
    events,
  })

  assert.equal(ir.interchange, 'dsh-chat-import')
  assert.equal(ir.version, 1)
  assert.equal(ir.title, 'My Session Title')
  assert.equal(ir.provider, 'codex')
  assert.equal(ir.model, 'gpt-5')
  assert.equal(ir.meta.cwd, '/tmp/proj')
  assert.equal(ir.meta.sourceId, 'codex:sess-1')
  assert.equal(ir.turns.length, 1)
  assert.equal(ir.stats.skippedInjections, 1)
  assert.equal(ir.stats.droppedToolResults, 1)

  const t = ir.turns[0]
  assert.equal(t.prompt, 'Check image and edit file')
  assert.ok(Array.isArray(t.promptBlocks))
  assert.equal(t.promptBlocks.length, 2)
  assert.equal(t.steps.length, 2)
  assert.equal(t.steps[0].model, 'gpt-5')
  assert.deepEqual(t.steps[0].usage, { inputTokens: 10, outputTokens: 20 })
  assert.equal(t.steps[0].toolCalls.length, 2)
  assert.equal(t.steps[0].toolResults.length, 2)
  assert.equal(t.steps[0].toolResults[1].content.length, 2)
  assert.equal(t.steps[1].content.length, 2)
})

test('dshEventsToIR handles compactions, shadowing, aborted turns, and compact checkpoints', () => {
  const events = [
    { type: 'session/title', time: 90, data: { title: 'Compacted Chat' } },
    { type: 'user/message', time: 100, data: { role: 'user', content: 'Turn 1', source: { kind: 'user' } } },
    { type: 'assistant/message', time: 110, data: { message: { role: 'assistant', source: { provider: 'openai', model: 'o3' }, content: 'Ans 1' } } },
    { type: 'compaction/summary', time: 200, data: { summary: 'Summary after turn 1', model: 'o3' } },
    // Compact checkpoint user injection should be skipped (without counting as skippedInjections)
    {
      type: 'user/message',
      time: 210,
      data: { role: 'user', content: 'Compacted checkpoint', source: { kind: 'compact-checkpoint' } },
    },
    { type: 'user/message', time: 300, data: { role: 'user', content: 'Turn 2', source: { kind: 'user' } } },
    { type: 'assistant/message', time: 310, data: { message: { role: 'assistant', content: 'Partial 2' } } },
    { type: 'turn/end', time: 320, data: { reason: { kind: 'aborted' } } },
    // Pending compaction right before EOF
    { type: 'compaction/summary', time: 400, data: { summary: [{ type: 'text', text: 'EOF summary' }] } },
  ]

  const ir = dshEventsToIR({ meta: { id: 'compact-1' }, events })
  assert.equal(ir.title, 'Compacted Chat')
  assert.equal(ir.provider, 'openai')
  assert.equal(ir.model, 'o3')
  assert.equal(ir.stats.compactions, 2)
  assert.equal(ir.stats.skippedInjections, 0)
  assert.equal(ir.turns.length, 3)
  assert.equal(ir.turns[0].shadowed, true)
  assert.equal(ir.turns[1].compaction.summary, 'Summary after turn 1')
  assert.equal(ir.turns[1].aborted, true)
  assert.equal(ir.turns[2].compaction.summary, 'EOF summary')
})

test('dshEventsToIR creates synthetic turn when assistant arrives without preceding user turn', () => {
  const ir = dshEventsToIR({
    meta: { id: 'no-user' },
    events: [
      { type: 'assistant/message', time: 50, data: { message: { role: 'assistant', content: [{ type: 'text', text: 'Hello' }] } } },
      // Non-user source ignored and counted as skippedInjections
      { type: 'user/message', time: 60, data: { role: 'user', content: 'ignored', source: { kind: 'system' } } },
    ],
  })
  assert.equal(ir.turns.length, 1)
  assert.equal(ir.turns[0].prompt, '')
  assert.equal(ir.turns[0].steps[0].content[0].text, 'Hello')
  assert.equal(ir.stats.skippedInjections, 1)
})

test('convertAntigravityJsonl round-trips through dshEventsToIR cleanly', () => {
  const transcript = [
    JSON.stringify({
      step_index: 0,
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      status: 'DONE',
      created_at: '2026-01-01T00:00:00Z',
      content: '<USER_REQUEST>Audit module X</USER_REQUEST>',
    }),
    JSON.stringify({
      step_index: 1,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-01-01T00:00:02Z',
      thinking: 'Checking X',
      content: '',
      tool_calls: [{ id: 'call-1', name: 'view_file', args: { AbsolutePath: '"/repo/x.js"' } }],
    }),
    JSON.stringify({
      step_index: 2,
      source: 'MODEL',
      type: 'GENERIC',
      status: 'DONE',
      created_at: '2026-01-01T00:00:03Z',
      content: 'file body',
    }),
    JSON.stringify({
      step_index: 3,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-01-01T00:00:05Z',
      content: 'Done auditing module X.',
    }),
  ].join('\n')

  const dshSession = convertAntigravityJsonl(transcript, { antigravityId: 'agy-1', cwd: '/repo', annotationTitle: 'AGY audit' })
  const ir = dshEventsToIR({ ...dshSession, provider: 'antigravity' })
  assert.equal(ir.provider, 'antigravity')
  assert.equal(ir.title, 'AGY audit')
  assert.equal(ir.turns.length, 1)
  assert.equal(ir.turns[0].prompt, 'Audit module X')
  assert.equal(ir.turns[0].steps[0].toolCalls[0].name, 'view_file')
  assert.equal(ir.turns[0].steps[1].content[0].text, 'Done auditing module X.')
})
