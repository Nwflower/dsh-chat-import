// lib/convert/dsh-to-ir.mjs — DSH V3/V4 会话事件 → Interchange v1 IR（纯函数，零宿主依赖）
//
// 把任意版本的 DSH 事件日志（含本插件各源转换器产出的 { meta, events } 与原始 V3/V4 会话
// 日志）归一为与 docs/INTERCHANGE.md §1 同构的 Interchange v1 文档，供跨智能体导出与交接
// 序列化器（lib/export/*）统一消费，不再各写一份 DSH 事件解析。
//
// 形状兼容（D8）：使用 shape.mjs 的 toolResultOf(ev) 与 isEnvInjectionEvent(ev)，
// V3 wrapper（role:'user' + tool-result 块）与 V4 一级 tool 消息（role:'tool'）一视同仁。

import { INTERCHANGE_MARKER } from './generic.mjs'
import { sanitizeUsage } from './events.mjs'
import { imageBlockFromSource } from './image.mjs'
import { shadowTurns } from './ir.mjs'
import { isEnvInjectionEvent, toolResultOf } from './shape.mjs'
import { contentText, normalizeTitle } from './util.mjs'

function isCompactCheckpoint(data) {
  const src = data && data.source && typeof data.source === 'object' ? data.source : null
  if (!src) return false
  return src.kind === 'compact-checkpoint'
    || src.kind === 'plugin:compact'
    || (src.kind === 'plugin' && src.plugin === 'compact')
}

function normalizePromptBlocks(content) {
  if (typeof content === 'string') {
    return { text: content, blocks: content ? [{ type: 'text', text: content }] : [], hasNonText: false }
  }
  if (!Array.isArray(content)) return { text: '', blocks: [], hasNonText: false }
  const blocks = []
  const texts = []
  let hasNonText = false
  for (const b of content) {
    if (!b || typeof b !== 'object') continue
    if (b.type === 'text' && typeof b.text === 'string') {
      texts.push(b.text)
      blocks.push({ type: 'text', text: b.text })
    } else if (b.type === 'image') {
      const img = imageBlockFromSource(b)
      if (img) {
        blocks.push(img)
        hasNonText = true
      }
    }
  }
  return { text: texts.join('\n'), blocks, hasNonText }
}

function normalizeStepBlocks(content) {
  if (typeof content === 'string') {
    return content ? [{ type: 'text', text: content }] : []
  }
  if (!Array.isArray(content)) return []
  const out = []
  for (const b of content) {
    if (!b || typeof b !== 'object') continue
    if (b.type === 'text' && typeof b.text === 'string') {
      out.push({ type: 'text', text: b.text })
    } else if (b.type === 'reasoning' && typeof b.text === 'string') {
      out.push({ type: 'reasoning', text: b.text })
    } else if (b.type === 'image') {
      const img = imageBlockFromSource(b)
      if (img) out.push(img)
    } else if (b.type === 'tool-call' && typeof b.id === 'string' && b.id && typeof b.name === 'string' && b.name) {
      const args = typeof b.arguments === 'string'
        ? b.arguments
        : b.arguments === undefined || b.arguments === null
          ? '{}'
          : JSON.stringify(b.arguments)
      out.push({ type: 'tool-call', id: b.id, name: b.name, arguments: args })
    }
  }
  return out
}

function normalizeResultBlocks(content) {
  if (!Array.isArray(content)) return []
  const out = []
  for (const b of content) {
    if (!b || typeof b !== 'object') continue
    if (b.type === 'text' && typeof b.text === 'string') {
      out.push({ type: 'text', text: b.text })
    } else if (b.type === 'image') {
      const img = imageBlockFromSource(b)
      if (img) out.push(img)
    }
  }
  return out
}

function compactionSummaryText(raw) {
  if (typeof raw === 'string') return raw.trim()
  return contentText(raw).trim()
}

/**
 * 将 DSH 会话（meta + events）转为标准 Interchange v1 文档。
 * @param {object} input { meta?, events, title?, provider?, model? }
 * @returns {object} Interchange v1 IR 文档（含 stats 诊断计数）
 */
export function dshEventsToIR({ meta = {}, events = [], title, provider, model } = {}) {
  const list = Array.isArray(events) ? events : []
  const turns = []
  let currentTurn = null
  let currentStep = null
  let pendingCompaction = null
  let shadowedThrough = 0
  let skippedInjections = 0
  let droppedToolResults = 0
  let compactions = 0

  const callSteps = new Map()
  const settledCalls = new Set()

  let inferredTitle = typeof title === 'string' && title.trim() ? title.trim() : undefined
  let inferredProvider = typeof provider === 'string' && provider.trim() ? provider.trim() : undefined
  let inferredModel = typeof model === 'string' && model.trim() ? model.trim() : undefined
  let lastStepModel

  const openTurn = (time) => {
    const t = { prompt: '', steps: [] }
    if (Number.isFinite(time)) t.time = time
    if (pendingCompaction) {
      t.compaction = pendingCompaction
      pendingCompaction = null
    }
    turns.push(t)
    currentTurn = t
    currentStep = null
    return t
  }

  for (const ev of list) {
    if (!ev || typeof ev !== 'object') continue
    const data = ev.data && typeof ev.data === 'object' ? ev.data : {}
    const evTime = Number.isFinite(ev.time) ? ev.time : undefined

    if (ev.type === 'session/title') {
      if (!inferredTitle && typeof data.title === 'string' && data.title.trim()) {
        inferredTitle = data.title.trim()
      }
      continue
    }

    if (ev.type === 'compaction/summary') {
      shadowedThrough = shadowTurns(turns, shadowedThrough)
      const summary = compactionSummaryText(data.summary)
      if (summary) {
        compactions += 1
        pendingCompaction = {
          summary,
          provider: typeof data.provider === 'string' && data.provider ? data.provider : (inferredProvider || 'dsh'),
          ...(typeof data.model === 'string' && data.model ? { model: data.model } : {}),
          ...(evTime !== undefined ? { time: evTime } : {}),
        }
      }
      currentTurn = null
      currentStep = null
      continue
    }

    if (ev.type === 'turn/start') {
      if (!currentTurn || currentTurn.prompt || currentTurn.steps.length > 0 || currentTurn.compaction) {
        openTurn(evTime)
      }
      continue
    }

    if (ev.type === 'user/message') {
      if (isCompactCheckpoint(data)) continue
      const src = data.source && typeof data.source === 'object' ? data.source : null
      if (isEnvInjectionEvent(ev) || !src || src.kind !== 'user') {
        skippedInjections += 1
        continue
      }
      const { text, blocks, hasNonText } = normalizePromptBlocks(data.content)
      if (!currentTurn || currentTurn.prompt || currentTurn.steps.length > 0) {
        openTurn(evTime)
      }
      currentTurn.prompt = text
      if (hasNonText && blocks.length > 0) currentTurn.promptBlocks = blocks
      if (currentTurn.time === undefined && evTime !== undefined) currentTurn.time = evTime
      continue
    }

    if (ev.type === 'assistant/message') {
      const msg = data.message && typeof data.message === 'object' ? data.message : {}
      const msgSource = msg.source && typeof msg.source === 'object' ? msg.source : null
      if (!inferredProvider && typeof msgSource?.provider === 'string' && msgSource.provider) {
        inferredProvider = msgSource.provider
      }
      const stepModel = typeof msgSource?.model === 'string' && msgSource.model ? msgSource.model : undefined
      if (stepModel) lastStepModel = stepModel

      if (!currentTurn) openTurn(evTime)
      const step = { content: normalizeStepBlocks(msg.content), toolCalls: [], toolResults: [] }
      if (evTime !== undefined) step.time = evTime
      if (stepModel) step.model = stepModel
      const usage = sanitizeUsage(data.usage)
      if (usage) step.usage = usage

      for (const b of step.content) {
        if (b.type === 'tool-call' && !callSteps.has(b.id)) {
          const tc = { id: b.id, name: b.name, arguments: b.arguments }
          step.toolCalls.push(tc)
          callSteps.set(b.id, step)
        }
      }
      currentTurn.steps.push(step)
      currentStep = step
      continue
    }

    if (ev.type === 'tool/call') {
      const callId = typeof data.callId === 'string' && data.callId ? data.callId : null
      if (!callId) continue
      if (callSteps.has(callId)) continue
      if (!currentTurn) openTurn(evTime)
      if (!currentStep) {
        currentStep = { content: [], toolCalls: [], toolResults: [] }
        if (evTime !== undefined) currentStep.time = evTime
        currentTurn.steps.push(currentStep)
      }
      const args = typeof data.arguments === 'string'
        ? data.arguments
        : data.arguments === undefined || data.arguments === null
          ? '{}'
          : JSON.stringify(data.arguments)
      const tc = { id: callId, name: String(data.name || 'unknown'), arguments: args }
      currentStep.content.push({ type: 'tool-call', id: tc.id, name: tc.name, arguments: tc.arguments })
      currentStep.toolCalls.push(tc)
      callSteps.set(callId, currentStep)
      continue
    }

    if (ev.type === 'tool/result') {
      const res = toolResultOf(ev)
      if (!res) {
        droppedToolResults += 1
        continue
      }
      const step = callSteps.get(res.callId)
      if (!step) {
        droppedToolResults += 1
        continue
      }
      if (settledCalls.has(res.callId)) continue
      settledCalls.add(res.callId)
      step.toolResults.push({
        toolCallId: res.callId,
        content: normalizeResultBlocks(res.blocks),
        isError: res.isError === true,
        ...(evTime !== undefined ? { time: evTime } : {}),
      })
      continue
    }

    if (ev.type === 'turn/end') {
      if (currentTurn && data.reason && data.reason.kind === 'aborted') {
        currentTurn.aborted = true
      }
      currentTurn = null
      currentStep = null
    }
  }

  if (pendingCompaction) {
    openTurn(pendingCompaction.time)
  }

  const nonEmptyTurns = turns.filter((t) => t.prompt.trim() || t.steps.length > 0 || t.compaction)
  const firstEventTime = list.find((e) => e && Number.isFinite(e.time))?.time
  const createdAt = Number.isFinite(meta.createdAt) ? meta.createdAt : (firstEventTime ?? Date.now())
  const outMeta = {
    id: typeof meta.id === 'string' && meta.id ? meta.id : 'dsh-session',
    createdAt,
  }
  if (typeof meta.cwd === 'string' && meta.cwd) outMeta.cwd = meta.cwd
  if (typeof meta.sourceId === 'string' && meta.sourceId) outMeta.sourceId = meta.sourceId

  const finalTitle = normalizeTitle(inferredTitle || (nonEmptyTurns[0] && nonEmptyTurns[0].prompt) || '')
  const resolvedModel = inferredModel || lastStepModel

  return {
    interchange: INTERCHANGE_MARKER,
    version: 1,
    meta: outMeta,
    ...(finalTitle ? { title: finalTitle } : {}),
    provider: inferredProvider || 'dsh',
    ...(resolvedModel ? { model: resolvedModel } : {}),
    turns: nonEmptyTurns,
    stats: {
      skippedInjections,
      droppedToolResults,
      compactions,
    },
  }
}
