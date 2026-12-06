// resume.test.mjs — 交接摘要纯函数（lib/handoff.mjs）+ 公共服务 chatImport.resumeSummary（含 Codex .jsonl.zst）
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { zstdCompressSync } from 'node:zlib'
import { summarizeClaudeJsonl, summarizeCodexJsonl } from '../lib/handoff.mjs'
import { registerChatImportService } from '../lib/chat-import-service.mjs'
import { makeCtx } from './_support/fake-host.mjs'

// 合成 Claude transcript（含 thinking 块——摘要必须排除它）。
function claudeTranscript(sessionId, ts, prompt, assistantText, filePath) {
  return [
    JSON.stringify({ type: 'mode', mode: 'normal', sessionId }),
    JSON.stringify({ sessionId, type: 'user', cwd: 'D:\\demo\\proj', message: { role: 'user', content: prompt }, timestamp: ts }),
    JSON.stringify({ sessionId, type: 'assistant', message: { role: 'assistant', content: [{ type: 'thinking', thinking: '内部推理，不得外泄', signature: 'x' }, { type: 'text', text: assistantText }, { type: 'tool_use', id: 'call1', name: 'Read', input: { file_path: filePath } }] }, timestamp: ts }),
    JSON.stringify({ sessionId, type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call1', content: '文件内容' }] }, timestamp: ts }),
  ].join('\n')
}

test('summarizeClaudeJsonl: 排除 thinking/system，含最后请求/最近回复/涉及文件/停止点', () => {
  const raw = claudeTranscript('sess-h1', '2026-08-01T10:00:00.000Z', '帮我重构 readme', '好的，我先读文件', 'D:\\demo\\proj\\README.md')
  const out = summarizeClaudeJsonl(raw, { sessionId: 'sess-h1' })
  assert.equal(out.lastUserPrompt, '帮我重构 readme')
  assert.equal(out.lastTool, 'Read')
  assert.ok(out.files.includes('D:\\demo\\proj\\README.md'))
  assert.match(out.summary, /# 交接摘要（Claude Code 会话 sess-h1）/)
  assert.match(out.summary, /最后用户请求：帮我重构 readme/)
  assert.match(out.summary, /最近工具调用：Read/)
  assert.match(out.summary, /精确停止点：user @ 2026-08-01T10:00:00/)
  // 安全：thinking 内容绝不出现在摘要里
  assert.ok(!out.summary.includes('内部推理'))
  // 最安全下一步提示存在
  assert.match(out.summary, /最安全下一步/)
})

test('summarizeClaudeJsonl: 畸形行计数、无用户回合返回空 lastUserPrompt', () => {
  const raw = '{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"hello"}]}}\nnot-json\n'
  const out = summarizeClaudeJsonl(raw)
  assert.equal(out.skipped, 1)
  assert.equal(out.lastUserPrompt, '')
  assert.match(out.summary, /解析跳过 1 行/)
})

test('summarizeClaudeJsonl: 会话标题取 custom-title（/rename，后到者胜）> ai-title', () => {
  const raw = [
    JSON.stringify({ sessionId: 'sess-h2', type: 'user', message: { role: 'user', content: '问' }, timestamp: '2026-08-01T10:00:00.000Z' }),
    JSON.stringify({ sessionId: 'sess-h2', type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: '答' }] }, timestamp: '2026-08-01T10:00:01.000Z' }),
    JSON.stringify({ sessionId: 'sess-h2', type: 'ai-title', aiTitle: '生成标题' }),
    JSON.stringify({ sessionId: 'sess-h2', type: 'custom-title', customTitle: '用户命名' }),
  ].join('\n')
  const out = summarizeClaudeJsonl(raw, { sessionId: 'sess-h2' })
  assert.equal(out.title, '用户命名')
  assert.match(out.summary, /会话标题：用户命名/)
  // 无 custom-title 时退回 ai-title
  const onlyAi = summarizeClaudeJsonl(raw.split('\n').slice(0, 3).join('\n'), { sessionId: 'sess-h2' })
  assert.equal(onlyAi.title, '生成标题')
})

test('summarizeCodexJsonl: response_item 消息 + function_call 解析', () => {
  const raw = [
    JSON.stringify({ type: 'session_meta', timestamp: '2026-08-01T10:00:00.000Z', payload: { id: 'codex-1' } }),
    JSON.stringify({ timestamp: '2026-08-01T10:00:01.000Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '修 bug' }] } }),
    JSON.stringify({ timestamp: '2026-08-01T10:00:02.000Z', type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '定位到了' }] } }),
    JSON.stringify({ timestamp: '2026-08-01T10:00:03.000Z', type: 'response_item', payload: { type: 'function_call', call_id: 'c1', name: 'edit', arguments: '{"file_path":"src/a.ts"}' } }),
  ].join('\n')
  const out = summarizeCodexJsonl(raw, { sessionId: 'codex-1' })
  assert.equal(out.lastUserPrompt, '修 bug')
  assert.equal(out.lastTool, 'edit')
  assert.ok(out.files.includes('src/a.ts'))
  assert.match(out.summary, /# 交接摘要（Codex 会话 codex-1）/)
  assert.ok(!out.summary.includes('output_text'))
})

test('chatImport.resumeSummary: 支持 Codex 0.167+ 压缩 rollout (.jsonl.zst)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-resume-zst-'))
  const zstPath = join(dir, 'rollout-2026-08-01T10-00-00-codex-zst.jsonl.zst')
  const jsonl = [
    JSON.stringify({ type: 'session_meta', timestamp: '2026-08-01T10:00:00.000Z', payload: { id: 'codex-zst' } }),
    JSON.stringify({ timestamp: '2026-08-01T10:00:01.000Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '验证压缩 rollout 交接摘要' }] } }),
    JSON.stringify({ timestamp: '2026-08-01T10:00:02.000Z', type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '已解压并解析' }] } }),
  ].join('\n') + '\n'
  writeFileSync(zstPath, zstdCompressSync(Buffer.from(jsonl, 'utf8')))

  let provided = null
  const { ctx } = makeCtx(null, { real: true })
  ctx.provide = (name, svc) => { if (name === 'chatImport') provided = svc }
  registerChatImportService(ctx)
  assert.ok(provided, 'chatImport 服务应注册')

  const res = await provided.resumeSummary({ format: 'codex', path: zstPath, sessionId: 'codex-zst' })
  assert.equal(res.lastUserPrompt, '验证压缩 rollout 交接摘要')
  assert.match(res.summary, /Codex 会话 codex-zst/)
})
