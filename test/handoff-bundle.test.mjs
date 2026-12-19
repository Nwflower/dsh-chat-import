import { test } from 'node:test'
import assert from 'node:assert/strict'
import { serializeHandoffBundle, verifyHandoffBundle } from '../lib/export/index.mjs'
import { INTERCHANGE_MARKER } from '../lib/convert/generic.mjs'

function sampleIR() {
  return {
    interchange: INTERCHANGE_MARKER,
    version: 1,
    meta: { id: 'src-123', createdAt: 1700000000000, cwd: '/workspace/demo' },
    title: 'Fix parser bug',
    provider: 'codex',
    model: 'gpt-5',
    turns: [
      {
        prompt: 'Inspect parser.js',
        compaction: { summary: 'Earlier exploratory turns omitted.' },
        shadowed: true,
        steps: [
          {
            content: [
              { type: 'reasoning', text: 'Look at edge cases.' },
              { type: 'text', text: 'Checked parser.' },
            ],
            toolCalls: [{ id: 'c1', name: 'read_file', arguments: JSON.stringify({ path: 'src/parser.js' }) }],
            toolResults: [{ toolCallId: 'c1', toolName: 'read_file', content: [{ type: 'text', text: 'line1\nline2' }], isError: false }],
          },
        ],
      },
      {
        prompt: 'Update fix and verify',
        promptBlocks: [
          { type: 'text', text: 'Update fix and verify' },
          { type: 'image', mediaType: 'image/png', data: 'AAAA' },
        ],
        aborted: true,
        steps: [
          {
            content: [
              { type: 'text', text: 'Applied patch and checked tests.' },
              { type: 'image', mediaType: 'image/png', data: 'BBBB' },
            ],
            toolCalls: [{ id: 'c2', name: 'run_command', arguments: { command: 'npm test', AbsolutePath: '/workspace/demo/test/parser.test.js' } }],
            toolResults: [{ toolCallId: 'c2', toolName: 'run_command', content: [{ type: 'text', text: 'FAIL '.repeat(100) }], isError: true }],
          },
        ],
      },
    ],
  }
}

test('serializeHandoffBundle renders structured Markdown, valid IR JSON, and verifies cleanly', () => {
  const res = serializeHandoffBundle(sampleIR(), {
    targetAgent: 'antigravity',
    maxToolOutputChars: 50,
  })

  assert.equal(res.interchange.interchange, INTERCHANGE_MARKER)
  assert.equal(res.summary.title, 'Fix parser bug')
  assert.equal(res.summary.sourceAgent, 'codex')
  assert.equal(res.summary.sourceSessionId, 'src-123')
  assert.equal(res.summary.cwd, '/workspace/demo')
  assert.equal(res.summary.turns, 2)
  assert.equal(res.summary.totalTurns, 2)
  assert.equal(res.summary.toolCalls, 2)
  assert.equal(res.summary.toolResults, 2)
  assert.deepEqual(res.summary.touchedFiles, ['src/parser.js', '/workspace/demo/test/parser.test.js'])
  assert.equal(res.summary.lastUserPrompt, 'Update fix and verify\n[image: image]')
  assert.equal(res.summary.lastAssistantReply, 'Applied patch and checked tests.\n\n[image]')

  assert.match(res.markdown, /# Task Session Handoff \(codex → antigravity\)/)
  assert.match(res.markdown, /Source Compaction Summary/)
  assert.match(res.markdown, /\*\[Turn aborted]\*/)
  assert.match(res.markdown, /attachment-skipped/)
  assert.match(res.markdown, /native-db-unsupported/)
  assert.match(res.markdown, /tool-output-truncated/)

  const check = verifyHandoffBundle(res.markdown, res.interchangeJson)
  assert.deepEqual(check, { ok: true, turns: 2 })
})

test('serializeHandoffBundle supports DSH events input, maxTurns truncation, and includeToolOutputs=false', () => {
  const dshSession = {
    meta: { id: 'dsh-1', createdAt: 2000, cwd: '/app' },
    provider: 'claude',
    events: [
      { type: 'user/message', time: 2001, data: { role: 'user', source: { kind: 'user' }, content: 'Turn 1' } },
      { type: 'assistant/message', time: 2002, data: { message: { role: 'assistant', content: 'Reply 1' } } },
      { type: 'user/message', time: 2003, data: { role: 'user', source: { kind: 'user' }, content: 'Turn 2' } },
      {
        type: 'assistant/message',
        time: 2004,
        data: {
          message: {
            role: 'assistant',
            content: [
              { type: 'tool-call', id: 't1', name: 'bash', arguments: '{"cwd":"/app"}' },
              { type: 'text', text: 'Reply 2' },
            ],
          },
        },
      },
      {
        type: 'tool/result',
        time: 2005,
        data: { role: 'tool', toolCallId: 't1', toolName: 'bash', content: [{ type: 'text', text: 'secret-stdout' }] },
      },
    ],
  }

  const res = serializeHandoffBundle(dshSession, {
    maxTurns: 1,
    includeToolOutputs: false,
  })
  assert.equal(res.summary.turns, 1)
  assert.equal(res.summary.totalTurns, 2)
  assert.ok(res.degradations.some((d) => d.id === 'turns-truncated' && d.count === 1))
  assert.doesNotMatch(res.markdown, /secret-stdout/)
  assert.equal(verifyHandoffBundle(res.markdown, res.interchangeJson).ok, true)
})

test('serializeHandoffBundle throws on invalid input and verifyHandoffBundle catches bad bundles', () => {
  assert.throws(() => serializeHandoffBundle(null), /无效的会话输入/)
  assert.throws(() => serializeHandoffBundle({ foo: 'bar' }), /turns.*events/)

  const badEmpty = verifyHandoffBundle('', 'not-json')
  assert.equal(badEmpty.ok, false)
  assert.ok(badEmpty.errors.length >= 2)

  const badMarker = verifyHandoffBundle('# Task Session Handoff (a → b)', JSON.stringify({ interchange: 'wrong', version: 2, turns: 'nope' }))
  assert.equal(badMarker.ok, false)
  assert.ok(badMarker.errors.some((e) => e.includes('interchange')))
})
