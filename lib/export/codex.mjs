// lib/export/codex.mjs — DSH 会话事件 → Codex rollout JSONL（纯函数）
//
// 写出最小可被 convertCodexJsonl 再导入的子集：session_meta + response_item
//（user / assistant / function_call / function_call_output）。不做完整 Codex
// event_msg 镜像——目标是「Grok/Claude/DSH 续聊后，Codex 能看见同一段对话」。

import { randomUUID } from 'node:crypto'
import { dshEventsToIR } from '../convert/dsh-to-ir.mjs'
import { toolResultOf } from '../convert/shape.mjs'
import { imageBlockFromSource } from '../convert/image.mjs'
import { eventIso, hasSurfaceEvents, jsonlResult, verifyJsonlRecords } from './common.mjs'

// DSH 内容块 → Codex ContentItem 数组（文本 + 图片）。图片块（导出前已解引用成 base64）
// 写成 `{type:'input_image', image_url:'data:…'}`（源转录里的原生形态）；拿不到字节的
// 图片块计入 skipped。textType 决定文本项的类型名（user/output 两侧不同）。
function partsOf(blocks, textType) {
  if (typeof blocks === 'string') return { parts: [{ type: textType, text: blocks }], images: 0, skipped: 0 }
  if (!Array.isArray(blocks)) return { parts: [], images: 0, skipped: 0 }
  const parts = []
  let images = 0
  let skipped = 0
  for (const b of blocks) {
    if (b && b.type === 'text' && typeof b.text === 'string') {
      parts.push({ type: textType, text: b.text })
      continue
    }
    if (b && b.type === 'image') {
      const img = imageBlockFromSource(b)
      if (img && typeof img.data === 'string' && img.data) {
        const mediaType = typeof img.mediaType === 'string' && img.mediaType ? img.mediaType : 'image/png'
        parts.push({ type: 'input_image', image_url: 'data:' + mediaType + ';base64,' + img.data })
        images++
        continue
      }
      skipped++
      continue
    }
    skipped++
  }
  return { parts, images, skipped }
}

function envelope(type, payload, timestamp) {
  return { timestamp, type, payload }
}

export function serializeCodexRecords(events, { meta, sessionUuid, cwd, emitHeader = true }) {
  const list = Array.isArray(events) ? events : []
  const sessionId = String(sessionUuid)
  const records = []
  let skippedInjections = 0
  let skippedBlocks = 0
  let toolCalls = 0
  let toolResults = 0
  let droppedToolResults = 0
  const pendingCalls = new Set()

  if (emitHeader) {
    records.push(envelope('session_meta', {
      id: sessionId,
      session_id: sessionId,
      timestamp: eventIso({ time: meta && meta.createdAt }, meta),
      cwd: cwd || (meta && meta.cwd) || '',
      originator: 'dsh-chat-import',
      source: 'dsh',
    }, eventIso({ time: meta && meta.createdAt }, meta)))
  }

  for (const ev of list) {
    if (!ev) continue
    const ts = eventIso(ev, meta)
    const data = ev.data || {}
    if (ev.type === 'user/message') {
      if (!data.source || data.source.kind !== 'user') { skippedInjections++; continue }
      const { parts, images, skipped } = partsOf(data.content, 'input_text')
      skippedBlocks += skipped
      const text = parts.filter((p) => p.type === 'input_text').map((p) => p.text).join('\n')
      if (!text && images === 0) continue
      records.push(envelope('response_item', {
        type: 'message',
        role: 'user',
        // 无图时保持既有形状（单 input_text），有图才用 ContentItem 数组
        content: images > 0 ? parts : [{ type: 'input_text', text }],
      }, ts))
    } else if (ev.type === 'assistant/message') {
      const msg = data.message || {}
      const { parts, images, skipped } = partsOf(msg.content, 'output_text')
      skippedBlocks += skipped
      const text = parts.filter((p) => p.type === 'output_text').map((p) => p.text).join('\n')
      if (text || images > 0) {
        records.push(envelope('response_item', {
          type: 'message',
          role: 'assistant',
          content: images > 0 ? parts : [{ type: 'output_text', text }],
        }, ts))
      }
    } else if (ev.type === 'tool/call') {
      const callId = data.callId || randomUUID()
      records.push(envelope('response_item', {
        type: 'function_call',
        call_id: callId,
        name: data.name || 'unknown',
        arguments: typeof data.arguments === 'string' ? data.arguments : JSON.stringify(data.arguments ?? {}),
      }, ts))
      pendingCalls.add(callId)
      toolCalls++
    } else if (ev.type === 'tool/result') {
      // 形状无关读取（V3 wrapper / V4 一级 tool 消息），否则 V4 宿主上工具结果会整批丢
      const result = toolResultOf(ev)
      const callId = result && result.callId
      if (!callId) { droppedToolResults++; continue }
      const { parts, images, skipped } = partsOf(result.blocks, 'input_text')
      skippedBlocks += skipped
      // 有图：output 用 ContentItem 数组（源转录里的原生形态）；无图：既有纯字符串
      const output = images > 0 ? parts : parts.map((p) => p.text).join('\n')
      records.push(envelope('response_item', {
        type: 'function_call_output',
        call_id: callId,
        output,
      }, ts))
      pendingCalls.delete(callId)
      toolResults++
    }
  }

  for (const callId of pendingCalls) {
    records.push(envelope('response_item', {
      type: 'function_call_output',
      call_id: callId,
      output: '',
    }, eventIso({}, meta)))
    toolResults++
  }

  return { records, toolCalls, toolResults, droppedToolResults, skippedInjections, skippedBlocks }
}

export function serializeCodexJsonl({ meta, events, sessionUuid, cwd }) {
  if (!hasSurfaceEvents(events)) throw new Error('无可导出内容')
  return jsonlResult(serializeCodexRecords(events, { meta, sessionUuid, cwd, emitHeader: true }))
}

export function verifyCodexJsonl(jsonl) {
  return verifyJsonlRecords(jsonl, {
    isHeader: (rec) => !!rec && rec.type === 'session_meta',
    headerMissing: '缺少 session_meta',
  })
}

// IR mirrors tool calls in content and toolCalls. Emit each call only once.
export function serializeCodexFromIR(input, opts = {}) {
  const ir = input.turns ? input : dshEventsToIR(input)
  if (!ir.turns.length) throw new Error('无可导出内容')
  const id = opts.sessionUuid || randomUUID()
  const cwd = opts.cwd || ir.meta?.cwd || '.'
  const timestamp = new Date(opts.timestamp ?? ir.meta?.createdAt ?? Date.now()).toISOString()
  const sourceAgent = opts.sourceAgent || ir.provider || 'dsh'
  const records = []
  const stats = { ...ir.stats, turns: ir.turns.length, toolCalls: 0, toolResults: 0, missingOutputs: 0, skippedBlocks: 0 }
  const push = (type, payload) => records.push({ ordinal: records.length, ...envelope(type, payload, timestamp) })
  const item = payload => push('response_item', payload)
  const parts = (blocks, type) => {
    const result = partsOf(blocks, type)
    stats.skippedBlocks += result.skipped
    return result.parts
  }
  push('session_meta', { id, session_id: id, timestamp, cwd, cli_version: opts.cliVersion || '0.162.1', originator: 'dsh-chat-import',
    source: 'cli', model_provider: opts.modelProvider || 'openai' })
  item({ type: 'message', role: 'user', content: [{ type: 'input_text',
    text: '[Environment migration: ' + sourceAgent + ' -> codex] Imported history. Verify paths and tools before continuing.' }] })
  const ids = new Set()
  for (const turn of ir.turns) {
    if (turn.compaction) push('compacted', { message: turn.compaction.summary })
    const turnId = randomUUID()
    push('event_msg', { type: 'task_started', turn_id: turnId })
    push('turn_context', { turn_id: turnId, cwd, model: opts.model || turn.steps?.[0]?.model || ir.model || 'gpt-5',
      approval_policy: 'on-request', sandbox_policy: { type: 'workspace-write' } })
    const prompt = parts(turn.promptBlocks?.length ? turn.promptBlocks : turn.prompt, 'input_text')
    if (prompt.length) item({ type: 'message', role: 'user', content: prompt })
    if (prompt.length) push('event_msg', { type: 'user_message', message: turn.prompt || '',
      images: prompt.filter(b => b.type === 'input_image').map(b => b.image_url) })
    for (const step of turn.steps || []) {
      const content = step.content || []
      for (const block of content) {
        if (block.type === 'reasoning') {
          item({ type: 'reasoning', summary: [{ type: 'summary_text', text: block.text }] })
        } else if (block.type !== 'tool-call') {
          if (block.type === 'text') push('event_msg', { type: 'agent_message', message: block.text })
          const body = parts([block], 'output_text')
          if (body.length) item({ type: 'message', role: 'assistant', content: body })
        }
      }
      const results = new Map((step.toolResults || []).map(r => [r.toolCallId, r]))
      const calls = step.toolCalls?.length ? step.toolCalls : content.filter(b => b.type === 'tool-call')
      for (const call of calls) {
        const callId = call.id && !ids.has(call.id) ? call.id : randomUUID()
        ids.add(callId)
        item({ type: 'function_call', name: call.name, call_id: callId,
          arguments: typeof call.arguments === 'string' ? call.arguments : JSON.stringify(call.arguments ?? {}) })
        stats.toolCalls++
        const result = results.get(call.id)
        results.delete(call.id)
        if (!result) stats.missingOutputs++
        const body = parts(result?.content, 'input_text')
        const output = body.some(b => b.type === 'input_image') ? body : body.map(b => b.text).join('\n')
        item({ type: 'function_call_output', call_id: callId, output })
        stats.toolResults++
      }
      stats.droppedToolResults = (stats.droppedToolResults || 0) + results.size
    }
    push('event_msg', { type: 'task_complete', turn_id: turnId })
  }
  const degradations = ['missingOutputs', 'skippedBlocks', 'droppedToolResults', 'skippedInjections']
    .filter(code => stats[code]).map(code => ({ code, count: stats[code] }))
  const summary = { id, sourceAgent, title: ir.title || ir.turns[0].prompt || 'Imported session', turns: stats.turns }
  return { jsonl: records.map(r => JSON.stringify(r)).join('\n') + '\n', records, summary, degradations, stats }
}
