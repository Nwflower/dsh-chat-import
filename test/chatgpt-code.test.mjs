// chatgpt-code.test.mjs — ChatGPT 导出里的代码解释器消息（content_type: code / execution_output）
//
// 这两种消息没有 content.parts，正文在 content.text；代码的收件人写在 message.recipient。
// 此前只读 parts，代码和运行输出都会静默丢失。夹具全部合成。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { convertChatgptJson } from '../lib/convert/index.mjs'
import { serializeClaudeJsonl } from '../lib/export/index.mjs'

const SEC = 1767583930
const text = (role, value, extra = {}) => ({ author: { role }, content: { content_type: 'text', parts: [value] }, ...extra })
const code = (value, recipient, language = 'python') => ({ author: { role: 'assistant' }, recipient, content: { content_type: 'code', language, text: value } })
const output = (value, name = 'python') => ({ author: { role: 'tool', name }, content: { content_type: 'execution_output', text: value } })

// 消息列表 → 单链会话
function convert(messages) {
  const mapping = { root: { id: 'root', message: null, parent: null, children: ['n0'] } }
  messages.forEach((message, i) => {
    mapping['n' + i] = {
      id: 'n' + i,
      parent: i ? 'n' + (i - 1) : 'root',
      children: i + 1 < messages.length ? ['n' + (i + 1)] : [],
      message: { id: 'n' + i, create_time: SEC + i, ...message },
    }
  })
  return convertChatgptJson(JSON.stringify([{ id: 'conv-1', title: '算一下', create_time: SEC, mapping }])).conversations[0]
}

const callsOf = (conv) => conv.turns.flatMap((t) => t.steps.flatMap((s) => s.toolCalls))
const resultsOf = (conv) => conv.turns.flatMap((t) => t.steps.flatMap((s) => s.toolResults))
const proseOf = (conv) => conv.turns.flatMap((t) => t.steps.flatMap((s) => s.content.filter((c) => c.type === 'text').map((c) => c.text)))

test('代码与运行输出还原成配对的工具调用和结果', () => {
  const conv = convert([text('user', '算 41+1'), code('print(41+1)', 'python'), output('42'), text('assistant', '结果是 42。')])
  const [call] = callsOf(conv)
  assert.equal(call.name, 'python')
  assert.deepEqual(JSON.parse(call.arguments), { code: 'print(41+1)', language: 'python' })
  const [result] = resultsOf(conv)
  assert.equal(result.toolCallId, call.id)
  assert.deepEqual(result.content, [{ type: 'text', text: '42' }])
  assert.deepEqual(proseOf(conv), ['结果是 42。'])
})

test('多次运行各自配对，调用 id 不重复', () => {
  const conv = convert([text('user', '算两次'), code('print(1)', 'python'), output('1'), code('print(2)', 'python'), output('2')])
  const calls = callsOf(conv)
  assert.equal(new Set(calls.map((c) => c.id)).size, 2)
  assert.deepEqual(resultsOf(conv).map((r) => [r.toolCallId, r.content[0].text]), [[calls[0].id, '1'], [calls[1].id, '2']])
})

test('没有返回结果的其他工具调用不会抢走 python 的输出', () => {
  const conv = convert([text('user', '查完再算'), code('search("x")', 'browser', 'unknown'), code('print(42)', 'python'), output('42')])
  const [browser, python] = callsOf(conv)
  assert.deepEqual(JSON.parse(browser.arguments), { code: 'search("x")' })
  assert.equal(resultsOf(conv).find((r) => r.content.length > 0).toolCallId, python.id)
})

test('recipient 为 all 的 code 消息按文本保留，不当成工具调用', () => {
  const conv = convert([text('user', '给我代码'), code('print(1)', 'all')])
  assert.equal(callsOf(conv).length, 0)
  assert.deepEqual(proseOf(conv), ['print(1)'])
})

test('回合里先出现的孤儿输出按文本保留，不抛错', () => {
  const conv = convert([text('user', '继续'), output('42'), text('assistant', '好的。')])
  assert.deepEqual(proseOf(conv), ['42', '好的。'])
})

test('反向导出到 Claude Code 时代码和输出都在', () => {
  const conv = convert([text('user', '算 41+1'), code('print(41+1)', 'python'), output('42'), text('assistant', '结果是 42。')])
  const out = serializeClaudeJsonl({ meta: conv.meta, events: conv.events, sessionUuid: '00000000-0000-4000-8000-000000000000', cwd: '/tmp/p', version: '2.1.0' })
  assert.equal(out.toolCalls, 1)
  assert.equal(out.toolResults, 1)
  assert.equal(out.droppedToolResults, 0)
})
